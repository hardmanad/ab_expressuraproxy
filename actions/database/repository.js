const { createHash } = require('node:crypto')
const { Long } = require('bson')
const { ProxyError } = require('../approval-proxy/validation')
const { scopeOf } = require('../workfront-proxy/tenant-storage')
const { UUID } = require('../workfront-proxy/storage')
const { COLLECTIONS } = require('./schema')

const HASH = /^[a-f0-9]{64}$/
const KEY = /^[A-Za-z0-9:_-]{1,256}$/
const SHARED = new Set(['targets', 'events', 'controls', 'journals'])
const operationTransitions = {
  writing: ['confirmed', 'rejected', 'outcomeUnknown'],
  confirmed: ['completed'],
  completed: [], rejected: [], outcomeUnknown: []
}
const hash = value => createHash('sha256').update(value).digest('hex')
const FIELDS = ['submissionId', 'documentId', 'documentVersionId', 'state', 'availableAt', 'jobId',
  'phase', 'attachmentAt', 'documentDigest', 'versionDigest', 'matchPending', 'matchAvailableAt', 'uploadState',
  'writersPending', 'writerRecoveryAt', 'disposeAt', 'cleanupPending', 'cleanupAvailableAt']
const SCHEDULING = ['sweepAfter', 'sweepFailures', 'sweepQuarantined', 'cleanupAfter', 'cleanupFailures']
const invalid = field => new ProxyError(503, 'DATABASE_RECORD_INVALID',
  `Database metadata validation failed${field ? ` (${field})` : ''}. Existing records were kept.`)
const conflict = () => new ProxyError(409, 'DATABASE_REVISION_CONFLICT', 'Database metadata changed. Read the retained outcome before retrying.')
const unknown = () => new ProxyError(503, 'DATABASE_WRITE_UNCONFIRMED',
  'The metadata write outcome is unconfirmed. Reconcile the original identity; do not replay external writes.',
  { reconciliationRequired: true })

function canonical (value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))) return value
  if (typeof value !== 'object' ||
      (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype)) throw invalid()
  if (Array.isArray(value)) return value.map(canonical)
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
}

function snapshot (value, maxBytes = 65536) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  let encoded
  try { encoded = JSON.stringify(canonical(value)) } catch { throw invalid() }
  if (!encoded || Buffer.byteLength(encoded) > maxBytes) throw invalid()
  return { value: JSON.parse(encoded), digest: hash(encoded) }
}

async function readOne (collection, filter) {
  const cursor = collection.find(filter).limit(1)
  try {
    const records = await cursor.toArray()
    if (!Array.isArray(records) || records.length > 1 ||
        (records.length === 1 && (!records[0] || typeof records[0] !== 'object' || Array.isArray(records[0])))) throw invalid()
    return records.length ? decodeDatabaseRecord(records[0]) : null
  } finally { await cursor.close() }
}

function decodeDatabaseValue (value) {
  if (value === null || typeof value !== 'object') return value
  // The SDK leaves BSON Long instances intact when parsing millisecond timestamps.
  if (Long.isLong(value) && typeof value.toBigInt === 'function') {
    const number = Number(value.toBigInt())
    if (!Number.isSafeInteger(number)) throw invalid()
    return number
  }
  if (Array.isArray(value)) return value.map(decodeDatabaseValue)
  if (Object.getPrototypeOf(value) !== Object.prototype) throw invalid()
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decodeDatabaseValue(item)]))
}

function decodeDatabaseRecord (record) {
  if (record === null) return null
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw invalid()
  return decodeDatabaseValue(record)
}

class TenantMetadataRepository {
  constructor (client, config, context, registry, signal) {
    if (!require('../service-profile').sharedEngine(config) || typeof registry?.assertActiveConnection !== 'function') throw invalid()
    this.client = client
    this.serviceMode = config.serviceMode
    this.scope = Object.freeze(scopeOf(config, context))
    this.registry = registry
    this.signal = signal
  }

  identity (kind, key, owner) {
    if (!Object.hasOwn(COLLECTIONS, kind) || typeof key !== 'string' || !KEY.test(key) ||
        (SHARED.has(kind) ? owner !== undefined : typeof owner !== 'string' || !HASH.test(owner))) throw invalid()
    const identity = { ...this.scope, owner: SHARED.has(kind) ? '' : owner, key }
    return { _id: hash(JSON.stringify([kind, identity])), ...identity }
  }

  async collection (kind) {
    this.signal?.throwIfAborted()
    if (!Object.hasOwn(COLLECTIONS, kind)) throw invalid()
    const collection = await this.client.collection(COLLECTIONS[kind])
    this.signal?.throwIfAborted()
    return collection
  }

  validateValue (kind, value, owner) {
    const saved = snapshot(value, kind === 'journals' ? 131072 : 65536)
    if ((saved.value.submissionId !== undefined && !UUID.test(saved.value.submissionId)) ||
        ['documentId', 'documentVersionId'].some(field => saved.value[field] !== undefined &&
          (typeof saved.value[field] !== 'string' || !/^[a-fA-F0-9]{32}$/.test(saved.value[field]))) ||
        (saved.value.state !== undefined && (typeof saved.value.state !== 'string' || !/^[A-Za-z]{1,32}$/.test(saved.value.state))) ||
        (saved.value.availableAt !== undefined && (!Number.isSafeInteger(saved.value.availableAt) || saved.value.availableAt < 0))) throw invalid()
    if (kind === 'intents' && !UUID.test(saved.value.submissionId ?? '')) throw invalid()
    if (kind === 'operations' && (!Object.hasOwn(operationTransitions, saved.value.state) ||
        !HASH.test(saved.value.fingerprint ?? '') || saved.value.owner !== owner)) throw invalid()
    if (kind === 'targets' && !HASH.test(saved.value.owner ?? '')) throw invalid()
    if (kind === 'controls' && saved.value.writers !== undefined &&
        (!Array.isArray(saved.value.writers) || saved.value.writers.length > 32 ||
          new Set(saved.value.writers.map(writer => writer?.id)).size !== saved.value.writers.length ||
          saved.value.writers.some(writer => !UUID.test(writer?.id ?? '') || !KEY.test(writer.key ?? '') ||
            !Object.hasOwn(COLLECTIONS, writer.kind) || ['controls', 'journals'].includes(writer.kind) ||
            (writer.owner !== undefined && !HASH.test(writer.owner)) || !HASH.test(writer.digest ?? '') ||
            !Number.isSafeInteger(writer.revision) || writer.revision < 1 ||
            !Number.isSafeInteger(writer.startedAt) || writer.startedAt < 0 ||
            !['preparing', 'ready'].includes(writer.phase)))) throw invalid()
    if (kind === 'controls' && saved.value.disposal !== undefined) {
      const lease = saved.value.disposal
      if (!lease || typeof lease !== 'object' || Array.isArray(lease) ||
          Object.keys(lease).length !== 4 || !UUID.test(lease.id ?? '') || !HASH.test(lease.eventKey ?? '') ||
          !Number.isSafeInteger(lease.eventRevision) || lease.eventRevision < 1 ||
          !Number.isSafeInteger(lease.startedAt) || lease.startedAt < 0) throw invalid()
    }
    if (kind === 'controls' && saved.value.reservations !== undefined &&
        (!Array.isArray(saved.value.reservations) || saved.value.reservations.length > 50 ||
          new Set(saved.value.reservations.map(slot => slot?.uploadId)).size !== saved.value.reservations.length ||
          saved.value.reservations.some(slot => !UUID.test(slot?.uploadId ?? '') || !HASH.test(slot.owner ?? '') ||
            !Number.isSafeInteger(slot.sizeBytes) || slot.sizeBytes < 1 ||
            (slot.jobId !== undefined && !UUID.test(slot.jobId))))) throw invalid()
    if (kind === 'controls' && ((saved.value.nextCleanupAt !== undefined &&
        (!Number.isSafeInteger(saved.value.nextCleanupAt) || saved.value.nextCleanupAt < 0)) ||
        (saved.value.cleanupCursor !== undefined && !UUID.test(saved.value.cleanupCursor)))) throw invalid()
    if (['events', 'evidence'].includes(kind) && saved.value.expiresAt !== undefined) throw invalid()
    return saved
  }

  record (kind, key, owner, value, revision) {
    const saved = this.validateValue(kind, value, owner)
    const record = { ...this.identity(kind, key, owner), schemaVersion: 1, revision, ...saved,
      sweepAfter: 0, sweepFailures: 0, sweepQuarantined: false, cleanupAfter: 0, cleanupFailures: 0 }
    for (const field of FIELDS) {
      if (saved.value[field] !== undefined) record[field] = saved.value[field]
    }
    if (kind === 'intents') {
      if (saved.value.documentId) record.documentDigest = hash(saved.value.documentId.toLowerCase())
      if (saved.value.documentVersionId) record.versionDigest = hash(saved.value.documentVersionId.toLowerCase())
      if (saved.value.upload) record.uploadState = saved.value.upload.state
      if (saved.value.matchPending) record.matchAvailableAt = saved.value.matchAvailableAt ?? 0
    }
    if (kind === 'controls' && key === 'authority') {
      record.cleanupPending = Boolean(saved.value.reservations?.length)
      record.cleanupAvailableAt = record.cleanupPending ? saved.value.nextCleanupAt ?? 0 : 0
      record.writersPending = Boolean(saved.value.writers?.length || saved.value.disposal)
      record.writerRecoveryAt = record.writersPending
        ? Math.max(Math.min(...(saved.value.writers ?? []).map(writer => writer.startedAt + 720000),
          saved.value.disposal ? saved.value.disposal.startedAt + 720000 : Infinity), saved.value.nextWriterRecoveryAt ?? 0) : 0
    }
    return record
  }

  validate (kind, record, identity) {
    if (record === null) return null
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw invalid('shape')
    for (const [field, value] of Object.entries(identity)) {
      if (record[field] !== value) throw invalid(`identity ${field}`)
    }
    if (Object.keys(record).some(field => ![...Object.keys(identity), 'schemaVersion', 'revision', 'value', 'digest',
      ...FIELDS, ...SCHEDULING].includes(field))) throw invalid('fields')
    for (const field of ['sweepAfter', 'sweepFailures', 'cleanupAfter', 'cleanupFailures']) {
      if (!Number.isSafeInteger(record[field]) || record[field] < 0) throw invalid(field)
    }
    if (typeof record.sweepQuarantined !== 'boolean') throw invalid('sweepQuarantined')
    if (record.schemaVersion !== 1 || !Number.isSafeInteger(record.revision) || record.revision < 1) throw invalid('revision')
    if (this.validateValue(kind, record.value, record.owner).digest !== record.digest) throw invalid('digest')
    const expected = this.record(kind, record.key, record.owner || undefined, record.value, record.revision)
    for (const field of FIELDS) {
      if (record[field] !== expected[field]) throw invalid(`projection ${field}`)
    }
    return record
  }

  async read (kind, key, { owner } = {}) {
    const identity = this.identity(kind, key, owner)
    const record = await readOne(await this.collection(kind), identity)
    this.signal?.throwIfAborted()
    return this.validate(kind, record, identity)
  }

  async findIntent (owner, fields) {
    if (typeof owner !== 'string' || !HASH.test(owner) || !fields || !Object.keys(fields).length ||
        Object.entries(fields).some(([field, value]) => !['submissionId', 'documentId', 'documentVersionId', 'jobId'].includes(field) ||
          typeof value !== 'string' || !(['submissionId', 'jobId'].includes(field)
            ? UUID.test(value) : /^[a-fA-F0-9]{32}$/.test(value)))) throw invalid()
    const record = await readOne(await this.collection('intents'), { ...this.scope, owner, ...fields })
    this.signal?.throwIfAborted()
    return record === null ? null : this.validate('intents', record, this.identity('intents', record.key, owner))
  }

  async insert (kind, key, value, { owner, checkpoint = false } = {}) {
    const record = this.record(kind, key, owner, value, 1)
    if (checkpoint && this.registry.assertCheckpointConnection) await this.registry.assertCheckpointConnection(this.scope)
    else await this.registry.assertActiveConnection(this.scope)
    const permit = !['controls', 'journals'].includes(kind) && this.registry.claimDatabaseWrite
      ? await this.registry.claimDatabaseWrite({ kind, key, owner, digest: record.digest, revision: 1, checkpoint, payload: record.value }) : null
    const collection = await this.collection(kind)
    this.signal?.throwIfAborted()
    try {
      const result = await collection.insertOne(record)
      this.signal?.throwIfAborted()
      if (result?.acknowledged !== true) throw unknown()
      if (permit) await this.registry.finishDatabaseWrite(permit)
      return { record, created: true }
    } catch {
      // Do not infer duplicate-key codes from a MongoDB-shaped SDK error.
      // A lost insert acknowledgement must never authorize external work.
      let existing
      try { existing = await this.read(kind, key, { owner }) } catch { throw unknown() }
      if (!existing) throw unknown()
      if (permit) await this.registry.finishDatabaseWrite(permit)
      if (existing.digest !== record.digest) throw conflict()
      return { record: existing, created: false }
    }
  }

  async compareAndSwap (kind, key, revision, value, { owner, checkpoint = false } = {}) {
    if (!Number.isSafeInteger(revision) || revision < 1 || revision >= Number.MAX_SAFE_INTEGER ||
        kind === 'evidence') throw invalid()
    const next = this.record(kind, key, owner, value, revision + 1)
    const previous = await this.read(kind, key, { owner })
    if (!previous || previous.revision !== revision) throw conflict()
    const confirmedRecall = kind === 'operations' && previous.value.state === 'writing' && next.value.state === 'completed' &&
      previous.value.kind === 'recallApproval' && next.value.result?.recalled === true &&
      next.value.result.documentId === previous.value.documentId &&
      next.value.result.documentVersionId === previous.value.expectedVersionId
    const confirmedAttachment = kind === 'operations' && previous.value.state === 'writing' && next.value.state === 'completed' &&
      previous.value.kind === 'attachVersion' && next.value.kind === 'attachVersion' &&
      next.value.expectedVersionId === previous.value.expectedVersionId &&
      (!previous.value.documentId || previous.value.documentId === next.value.documentId) &&
      require('../workfront-proxy/tenant-versioning').validRecords({
        group: [], target: [], operation: [{ id: key, owner, value: next.value }]
      })
    if (kind === 'operations' && (next.value.fingerprint !== previous.value.fingerprint ||
        (!confirmedRecall && !confirmedAttachment && !operationTransitions[previous.value.state].includes(next.value.state)))) throw conflict()
    if (kind === 'targets' && next.value.owner !== previous.value.owner) throw conflict()
    if (checkpoint && this.registry.assertCheckpointConnection) await this.registry.assertCheckpointConnection(this.scope)
    else await this.registry.assertActiveConnection(this.scope)
    const permit = !['controls', 'journals'].includes(kind) && this.registry.claimDatabaseWrite
      ? await this.registry.claimDatabaseWrite({ kind, key, owner, digest: next.digest, revision: next.revision, checkpoint, payload: next.value }) : null
    let updated
    try {
      const collection = await this.collection(kind)
      this.signal?.throwIfAborted()
      updated = await collection.findOneAndUpdate(
        { ...this.identity(kind, key, owner), revision },
        {
          $set: Object.fromEntries(Object.entries(next).filter(([field]) => field !== '_id')),
          $unset: Object.fromEntries(FIELDS
            .filter(field => next[field] === undefined).map(field => [field, '']))
        },
        { returnDocument: 'after', includeResultMetadata: false }
      )
      updated = decodeDatabaseRecord(updated)
      this.signal?.throwIfAborted()
    } catch { throw unknown() }
    if (updated === null) {
      if (permit) await this.registry.finishDatabaseWrite(permit)
      throw conflict()
    }
    let confirmed
    try { confirmed = this.validate(kind, updated, this.identity(kind, key, owner)) } catch { throw unknown() }
    if (confirmed.revision !== next.revision || confirmed.digest !== next.digest) throw unknown()
    if (permit) await this.registry.finishDatabaseWrite(permit)
    return confirmed
  }

  async page (kind, { owner, after, limit = 100 } = {}) {
    // Keyset pagination, not skip or an unbounded customer's history.
    const identity = this.identity(kind, 'page', owner)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
        (after !== undefined && (typeof after !== 'string' || !KEY.test(after)))) throw invalid()
    const filter = { ...this.scope, owner: identity.owner, ...(after ? { key: { $gt: after } } : {}) }
    const cursor = (await this.collection(kind)).find(filter).sort({ key: 1 }).limit(limit)
    try {
      const records = await cursor.toArray()
      if (!Array.isArray(records) || records.length > limit) throw invalid()
      const decoded = records.map(decodeDatabaseRecord)
      let last = after ?? ''
      for (const record of decoded) {
        this.validate(kind, record, this.identity(kind, record.key, owner))
        if (record.key <= last) throw invalid()
        last = record.key
      }
      return { records: decoded, after: decoded.length === limit ? last : null }
    } finally { await cursor.close() }
  }
}

module.exports = { TenantMetadataRepository, readOne, decodeDatabaseRecord }
