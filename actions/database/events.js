const { createHash, randomUUID } = require('node:crypto')
const { ProxyError } = require('../approval-proxy/validation')
const { readOne, decodeDatabaseRecord } = require('./repository')

const hash = value => createHash('sha256').update(value).digest('hex')
const newer = (left, right) => !right || left.seconds > right.seconds ||
  (left.seconds === right.seconds && left.nano > right.nano)
const jobKey = event => hash(JSON.stringify([event.type, event.digest, event.seconds, event.nano]))
const stamp = event => ({ seconds: event.seconds, nano: event.nano })
const afterAttachment = (event, at) => event.seconds > Math.floor(at / 1000) ||
  (event.seconds === Math.floor(at / 1000) && event.nano >= (at % 1000) * 1000000)

async function bounded (cursor) {
  try {
    const records = await cursor.toArray()
    if (!Array.isArray(records) || records.length > 100) throw new ProxyError(503, 'DATABASE_PAGE_INVALID', 'Database returned an invalid bounded page.')
    return records.map(decodeDatabaseRecord)
  } finally { await cursor.close() }
}

async function admitEvents (repository, events, now = Date.now(), checkpoint = false) {
  if (events.length > 1) {
    const normalized = events.map(input => ({ type: input.type, digest: input.digest ?? hash(input.id.toLowerCase()),
      seconds: input.seconds, nano: input.nano })).sort((a, b) => jobKey(a).localeCompare(jobKey(b)))
    const key = hash(JSON.stringify(['batch', normalized]))
    if (!await repository.read('events', key)) await repository.insert('events', key, {
      events: normalized, state: 'pending', availableAt: now, acceptedAt: now, attempts: 0, after: ''
    }, { checkpoint })
    return { accepted: events.length }
  }
  return admitJobs(repository, events, now, checkpoint)
}

async function admitJobs (repository, events, now, checkpoint = false) {
  for (const input of events) {
    const event = { type: input.type, digest: input.digest ?? hash(input.id.toLowerCase()), seconds: input.seconds, nano: input.nano }
    const key = jobKey(event)
    const previous = await repository.read('events', key)
    if (previous) continue
    const value = { ...event, state: 'pending', availableAt: now, acceptedAt: now, attempts: 0, after: '' }
    try { await repository.insert('events', key, value, { checkpoint }) } catch (error) {
      const retained = await repository.read('events', key)
      if (!retained || jobKey(retained.value) !== key) throw error
    }
  }
  return { accepted: events.length }
}

async function checkpointProof (repository, record, event, key) {
  const intent = record.value
  const reason = event.type === 'DOCU' ? 'document' : 'version'
  const evidence = {
    submissionId: intent.submissionId, documentId: intent.documentId, documentVersionId: intent.documentVersionId,
    reason, seconds: event.seconds, nano: event.nano, eventKey: key
  }
  const evidenceKey = hash(JSON.stringify([key, record.owner, intent.submissionId]))
  const prior = await repository.read('evidence', evidenceKey, { owner: record.owner })
  if (!prior) await repository.insert('evidence', evidenceKey, evidence, { owner: record.owner, checkpoint: true })
  else if (prior.digest !== repository.record('evidence', evidenceKey, record.owner, evidence, 1).digest) {
    throw new ProxyError(409, 'DELETION_MATCH_CHANGED', 'Retained matching evidence changed.')
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await repository.read('intents', record.key, { owner: record.owner })
    if (!current || current.value.phase !== 'attached' || current.value.documentId !== intent.documentId ||
        current.value.documentVersionId !== intent.documentVersionId) throw new ProxyError(409, 'DELETION_MATCH_CHANGED', 'The tracked attachment changed.')
    if (!newer(event, current.value.deletionEvents?.[reason])) return
    try {
      await repository.compareAndSwap('intents', current.key, current.revision, {
        ...current.value, deletionEvents: { ...current.value.deletionEvents, [reason]: stamp(event) }
      }, { owner: record.owner, checkpoint: true })
      return
    } catch (error) {
      if (error.code !== 'DATABASE_REVISION_CONFLICT') throw error
    }
  }
  throw new ProxyError(409, 'DELETION_MATCH_BUSY', 'Deletion matching changed concurrently.')
}

async function processEvent (repository, key, options = {}) {
  const now = options.now ?? Date.now()
  const control = await repository.read('controls', 'authority')
  const draining = repository.serviceMode === 'singleTenant' && control?.value.state === 'draining'
  if ((!draining && control?.value.state !== 'active') || control.value.verified !== true) return { paused: true }
  const current = await repository.read('events', key)
  if (!current || !['pending', 'processing'].includes(current.value.state) || current.value.availableAt > now) return { claimed: false }
  const lease = randomUUID()
  let claimed
  try {
    claimed = await repository.compareAndSwap('events', key, current.revision, {
      ...current.value, state: 'processing', lease, availableAt: now + 720000, attempts: current.value.attempts + 1
    }, { checkpoint: draining })
  } catch (error) {
    if (error.code === 'DATABASE_REVISION_CONFLICT') return { claimed: false }
    throw error
  }
  const event = claimed.value
  try {
    if (event.events) {
      await admitJobs(repository, event.events, event.acceptedAt, draining)
      const { lease: ignored, ...rest } = event
      await repository.compareAndSwap('events', key, claimed.revision, { ...rest, state: 'expanded', failures: 0, availableAt: now }, { checkpoint: true })
      return { claimed: true, state: 'expanded', matched: 0 }
    }
    const field = event.type === 'DOCU' ? 'documentDigest' : 'versionDigest'
    const records = await bounded((await repository.collection('intents')).find({
      ...repository.scope, phase: 'attached', [field]: event.digest,
      ...(event.after ? { key: { $gt: event.after } } : {})
    }).sort({ key: 1 }).limit(100))
    let matched = event.matched ?? 0
    for (const record of records) {
      repository.validate('intents', record, repository.identity('intents', record.key, record.owner))
      if (!afterAttachment(event, record.value.attachmentAt)) continue
      await checkpointProof(repository, record, event, key)
      matched++
    }
    const more = records.length === 100
    const firstScannedAt = event.firstScannedAt ?? now
    const grace = options.matchGraceMs ?? 86400000
    const state = more ? 'pending' : matched ? 'matched' : now - firstScannedAt >= grace ? 'unrelated' : 'pending'
    const { lease: ignored, ...rest } = event
    await repository.compareAndSwap('events', key, claimed.revision, {
      ...rest, state, matched, firstScannedAt,
      failures: 0,
      ...(state === 'unrelated' ? { disposeAt: now + 86400000 } : {}),
      after: more ? records.at(-1).key : '',
      availableAt: more ? now : state === 'pending' ? now + 60000 : now
    }, { checkpoint: true })
    return { claimed: true, state, matched }
  } catch (error) {
    const retained = await repository.read('events', key)
    if (retained?.value.lease !== lease) throw error
    const { lease: ignored, ...rest } = retained.value
    const failures = (rest.failures ?? 0) + 1
    await repository.compareAndSwap('events', key, retained.revision, {
      ...rest, failures, state: failures >= 10 ? 'quarantined' : 'pending',
      availableAt: now + Math.min(3600000, 60000 * 2 ** Math.min(rest.attempts, 6)),
      failure: 'DELETION_PROCESSING_UNCONFIRMED'
    }, { checkpoint: true })
    throw error
  }
}

async function wakeAttachment (repository, record) {
  const intent = record.value
  const events = await bounded((await repository.collection('events')).find({
    ...repository.scope, 'value.digest': { $in: [hash(intent.documentId.toLowerCase()), hash(intent.documentVersionId.toLowerCase())] },
    ...(intent.matchAfter ? { key: { $gt: intent.matchAfter } } : {})
  }).sort({ key: 1 }).limit(100))
  let processing = false
  for (const event of events) {
    if (!afterAttachment(event.value, intent.attachmentAt)) continue
    if (event.value.state === 'processing') { processing = true; continue }
    if (['matched', 'unrelated'].includes(event.value.state)) {
      await repository.compareAndSwap('events', event.key, event.revision, {
        ...event.value, state: 'pending', availableAt: Date.now(), after: '', matched: 0, disposeAt: 0
      }, { checkpoint: true })
    }
  }
  const latest = await repository.read('intents', record.key, { owner: record.owner })
  if (latest?.value.matchPending) {
    await repository.compareAndSwap('intents', record.key, latest.revision, { ...latest.value,
      matchPending: processing || events.length === 100,
      matchAvailableAt: processing ? Date.now() + 60000 : 0,
      matchAfter: processing ? intent.matchAfter ?? '' : events.length === 100 ? events.at(-1).key : '' },
      { owner: record.owner, checkpoint: true })
  }
}

async function disposeUnrelated (repository, record) {
  return repository.registry.disposeUnrelated(record, async (raw, assertLease) => {
    const current = await raw.read('events', record.key)
    if (!current || current.revision !== record.revision || current.value.state !== 'unrelated' ||
        !current.value.disposeAt || current.value.disposeAt > Date.now()) return { disposed: false }
    const field = current.value.type === 'DOCU' ? 'documentDigest' : 'versionDigest'
    const enrolled = await readOne(await raw.collection('intents'), {
      ...raw.scope, phase: 'attached', [field]: current.value.digest,
      attachmentAt: { $lte: current.value.seconds * 1000 + Math.floor(current.value.nano / 1000000) }
    })
    if (enrolled) {
      raw.validate('intents', enrolled, raw.identity('intents', enrolled.key, enrolled.owner))
      await raw.compareAndSwap('events', current.key, current.revision, {
        ...current.value, state: 'pending', disposeAt: 0, availableAt: Date.now(), after: '', matched: 0
      }, { checkpoint: true })
      return { disposed: false, reclassified: true }
    }
    await assertLease()
    const result = await (await raw.collection('events')).deleteOne({
      ...raw.identity('events', current.key), revision: current.revision, digest: current.digest, state: 'unrelated'
    })
    if (result?.acknowledged !== true || ![0, 1].includes(result.deletedCount)) {
      throw new ProxyError(503, 'DATABASE_DISPOSAL_UNCONFIRMED', 'Classified-event deletion was not confirmed. Its admission fence is retained.')
    }
    return { disposed: result.deletedCount === 1 }
  })
}

async function deletionEvidence (repository, context, receipts) {
  const evidence = []
  for (const receipt of receipts) {
    const record = await repository.findIntent(context.owner, { submissionId: receipt.submissionId })
    const intent = record?.value
    if (!intent || intent.phase !== 'attached' || intent.documentId.toLowerCase() !== receipt.documentId.toLowerCase() ||
        intent.documentVersionId.toLowerCase() !== receipt.documentVersionId.toLowerCase()) continue
    const proof = intent.deletionEvents?.document ?? intent.deletionEvents?.version
    if (proof) evidence.push({ ...receipt, reason: intent.deletionEvents.document ? 'document' : 'version',
      eventTime: { epochSecond: proof.seconds, nano: proof.nano } })
  }
  return { tenantId: context.tenantId, connectionId: context.connectionId, imsOrgId: context.organizationId,
    workfrontHost: context.host, automaticCleanup: false, restorationStatus: 'unverified', evidence }
}

module.exports = { admitEvents, processEvent, wakeAttachment, deletionEvidence, jobKey, bounded, disposeUnrelated }
