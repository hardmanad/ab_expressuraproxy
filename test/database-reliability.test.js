const assert = require('node:assert/strict')
const { test } = require('node:test')
const { readFileSync } = require('node:fs')
const { randomUUID } = require('node:crypto')
const { integration } = require('./helpers/database-integration')
const { metadata } = require('./helpers/database-workflows')
const { createAction, runSweep } = require('../actions/database/background')
const { admitEvents, processEvent, jobKey, wakeAttachment, disposeUnrelated } = require('../actions/database/events')
const { withSelectedRepository } = require('../actions/database/routing')
const { TenantMetadataRepository } = require('../actions/database/repository')
const { TenantUploadStore } = require('../actions/workfront-proxy/tenant-storage')
const { COLLECTIONS } = require('../actions/database/schema')
const { ProxyError } = require('../actions/approval-proxy/validation')
const hash = value => require('node:crypto').createHash('sha256').update(value).digest('hex')

async function attached (h, at = Date.now()) {
  const id = randomUUID()
  return h.repository.insert('intents', id, { uploadId: id, owner: h.ctx.owner, submissionId: randomUUID(),
    metadataDigest: 'a'.repeat(64), phase: 'attached', createdAt: at, attachmentAt: at,
    projectId: 'c'.repeat(32), documentId: 'd'.repeat(32), documentVersionId: 'e'.repeat(32),
    reservation: { phase: 'released' }, filesRemoved: true }, { owner: h.ctx.owner })
}

async function staging (h, context = h.ctx, sealed = false) {
  return withSelectedRepository(h.config, context, h.deps, async repository => {
    const store = new (require('../actions/database/workflows').DatabaseTenantWorkflowStore)(
      h.config, context, repository, h.files, h.fetch)
    const input = metadata()
    const allocation = await store.allocateUpload(context.owner, input, { revision: 'synthetic' })
    for (const kind of sealed ? ['staging', 'sealed'] : ['staging']) h.blobs.set(store.objectKey(allocation.record.uploadId, kind),
      { bytes: Buffer.from('abc'), etag: '"synthetic"' })
    return { store, upload: allocation.record, input }
  })
}

async function cleanupConnection (h, number) {
  const pending = await h.registry.beginConnection({ organizationId: number.toString(16).padStart(24, '0') + '@AdobeOrg',
    customerId: number.toString(16).padStart(32, '0'), host: `customer${number}.my.workfront.adobe.com` })
  const context = { ...await h.registry.activateConnection(pending.organizationId, pending.connectionId), owner: hash(`owner-${number}`) }
  const ledger = new TenantUploadStore(h.config, context, h.files, h.fetch)
  const id = randomUUID()
  await ledger.fenceMigration(id, Date.now() - 720001)
  await new TenantMetadataRepository(h.client, h.config, context, h.registry).insert('controls', 'authority', {
    authority: 'database', state: 'active', migrationId: id, verified: true, schemaVerified: 1, reservations: [], writers: []
  })
  await ledger.completeMigration(id)
  return context
}

test('the action accepts the exact manifest alarm payload, rejects overrides, and keeps secured admin sequence annotations', async () => {
  const text = readFileSync('app.config.yaml', 'utf8')
  const alarm = /database-recovery-timer:\s+feed:[^\n]+\s+inputs:\s+minutes: (\d+)\s+trigger_payload: '([^']*)'/.exec(text)
  assert.ok(alarm)
  const payload = { minutes: Number(alarm[1]), trigger_payload: alarm[2] }
  const h = await integration()
  const action = createAction(h.config, h.deps)
  assert.equal((await action(payload)).pending, 0)
  const failedClose = createAction(h.config, { ...h.deps, databaseSession: async work => {
    await work(h.client)
    throw new ProxyError(503, 'DATABASE_CLOSE_UNCONFIRMED', 'Database connection cleanup could not be confirmed.')
  } })
  assert.equal((await failedClose(payload)).error.code, 'DATABASE_CLOSE_UNCONFIRMED')
  for (const input of [{ ...payload, minutes: 15 }, { ...payload, trigger_payload: '{"operation":"process"}' },
    { ...payload, operation: 'sweep' }, { ...payload, tenantId: h.ctx.tenantId }]) {
    assert.equal((await action(input)).error.code, 'DATABASE_SWEEP_UNAVAILABLE')
  }
  const admin = text.slice(text.indexOf('publisher-admin:', text.indexOf('extensions:')))
  assert.match(admin, /require-adobe-auth: true/)
  assert.doesNotMatch(admin, /^\s+final: true$/m)
})

test('classified unrelated disposal is bounded, rechecks enrollment, and preserves concurrent reclassification and durable work', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 })
  const h = await integration()
  await h.cutover()
  await withSelectedRepository(h.config, h.ctx, h.deps, async repository => {
    const event = { type: 'DOCV', id: 'e'.repeat(32), seconds: Math.floor(Date.now() / 1000), nano: 0 }
    const key = jobKey({ ...event, digest: hash(event.id) })
    await admitEvents(repository, [event])
    assert.equal((await processEvent(repository, key, { matchGraceMs: 0 })).state, 'unrelated')
    assert.equal((await runSweep(h.config, h.client, h.deps)).disposed, 0)
    t.mock.timers.tick(86400001)
    await attached(h, 1800000000000)
    assert.equal((await runSweep(h.config, h.client, h.deps)).disposed, 0)
    assert.equal((await repository.read('events', key)).value.state, 'pending')
    assert.equal((await runSweep(h.config, h.client, h.deps)).matched, 1)
    const irrelevant = { ...event, id: 'f'.repeat(32), nano: 1 }
    const other = jobKey({ ...irrelevant, digest: hash(irrelevant.id) })
    await admitEvents(repository, [irrelevant])
    await processEvent(repository, other, { matchGraceMs: 0 })
    t.mock.timers.tick(86400001)
    let reclassify = true
    h.hooks.beforeDelete = async (name, filter) => {
      if (name === COLLECTIONS.events && reclassify) {
        reclassify = false
        const row = await repository.read('events', other)
        const next = repository.record('events', other, undefined, { ...row.value, state: 'pending', disposeAt: 0,
          availableAt: Date.now() + 86400000 }, row.revision + 1)
        await (await h.client.collection(name)).findOneAndUpdate(filter, { $set: next, $unset: {} })
      }
    }
    assert.equal((await runSweep(h.config, h.client, h.deps)).disposed, 0)
    assert.equal((await repository.read('events', other)).value.state, 'pending')
    h.hooks.beforeDelete = null
    const removable = { ...event, id: 'a'.repeat(32), nano: 2 }
    const removedKey = jobKey({ ...removable, digest: hash(removable.id) })
    await admitEvents(repository, [removable])
    await processEvent(repository, removedKey, { matchGraceMs: 0 })
    t.mock.timers.tick(86400001)
    assert.equal((await runSweep(h.config, h.client, h.deps)).disposed, 1)
    assert.equal(await repository.read('events', removedKey), null)
    assert.equal((await repository.read('events', key)).value.state, 'matched')
    assert.equal(h.collections.get(COLLECTIONS.evidence).records.size, 1)
    assert.equal(h.collections.get(COLLECTIONS.intents).records.size, 1)
    assert.ok([...h.collections.get(COLLECTIONS.journals).records.values()]
      .filter(row => row.value.kind === 'events').every(row => row.value.payload === undefined))
  })
})

test('unknown disposal retains admission fencing until recovery invalidates a late delete revision', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 })
  const h = await integration()
  await h.cutover()
  await withSelectedRepository(h.config, h.ctx, h.deps, async repository => {
    const event = { type: 'DOCV', id: 'e'.repeat(32), seconds: Math.floor(Date.now() / 1000), nano: 0 }
    const key = jobKey({ ...event, digest: hash(event.id) })
    await admitEvents(repository, [event])
    await processEvent(repository, key, { matchGraceMs: 0 })
    t.mock.timers.tick(86400001)
    let filter
    h.hooks.beforeDelete = async (name, input) => { filter = input; throw new Error('delete acknowledgement unavailable') }
    await assert.rejects(disposeUnrelated(repository, await repository.read('events', key)))
    await assert.rejects(repository.insert('intents', randomUUID(), {
      submissionId: randomUUID(), phase: 'attached', documentId: 'd'.repeat(32), documentVersionId: 'e'.repeat(32)
    }, { owner: h.ctx.owner }), { code: 'DATABASE_DISPOSAL_BUSY' })
    t.mock.timers.tick(720001)
    assert.equal((await repository.registry.recoverWriters()).outstanding, 0)
    h.hooks.beforeDelete = null
    assert.equal((await (await repository.collection('events')).deleteOne(filter)).deletedCount, 0)
    assert.ok(await repository.read('events', key))
  })
})

test('invalid disposal metadata fails recovery closed without releasing an uncertain deletion fence', async () => {
  const h = await integration()
  await h.cutover()
  await withSelectedRepository(h.config, h.ctx, h.deps, async repository => {
    const control = await repository.read('controls', 'authority')
    const row = repository.record('controls', control.key, undefined, { ...control.value,
      disposal: { id: randomUUID(), eventKey: hash('event'), eventRevision: 1, startedAt: 0 }
    }, control.revision + 1)
    row.value.disposal.eventRevision = 0
    row.digest = hash(JSON.stringify(row.value, (key, value) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))) : value))
    h.collections.get(COLLECTIONS.controls).records.set(row._id, row)
    await assert.rejects(repository.registry.recoverWriters(), { code: 'DATABASE_RECORD_INVALID' })
    assert.equal(h.collections.get(COLLECTIONS.controls).records.get(row._id).value.disposal.id, row.value.disposal.id)
  })
})

test('orphaned completed event journal payloads are recovered without losing the durable event', async () => {
  const h = await integration()
  await h.cutover()
  await withSelectedRepository(h.config, h.ctx, h.deps, async repository => {
    const event = { type: 'DOCV', id: 'e'.repeat(32), seconds: Math.floor(Date.now() / 1000), nano: 0 }
    const key = jobKey({ ...event, digest: hash(event.id) })
    h.hooks.beforeUpdate = async name => {
      if (name === COLLECTIONS.journals) throw new Error('journal redaction acknowledgement unavailable')
    }
    assert.equal((await admitEvents(repository, [event])).accepted, 1)
    assert.ok(await repository.read('events', key))
    assert.equal((await repository.read('controls', 'authority')).value.writers.length, 0)
    assert.ok([...h.collections.get(COLLECTIONS.journals).records.values()].some(row => row.value.payload))
    h.hooks.beforeUpdate = null
    assert.equal((await runSweep(h.config, h.client, h.deps)).journalPayloadsRedacted, 1)
    assert.ok([...h.collections.get(COLLECTIONS.journals).records.values()]
      .filter(row => row.value.kind === 'events').every(row => row.value.payload === undefined))
    assert.ok(await repository.read('events', key))
  })
})

test('twenty-five failed bindings cannot starve a later healthy tenant and are durably quarantined without event loss', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 })
  const h = await integration()
  await h.cutover()
  await attached(h)
  const pending = await h.registry.beginConnection({ organizationId: 'a'.repeat(24) + '@AdobeOrg',
    customerId: 'a'.repeat(32), host: 'unavailable.my.workfront.adobe.com' })
  const bad = await h.registry.activateConnection(pending.organizationId, pending.connectionId)
  const repository = new TenantMetadataRepository(h.client, h.config, bad, h.registry)
  const id = randomUUID()
  const ledger = new TenantUploadStore(h.config, bad, h.files, h.fetch)
  await ledger.fenceMigration(id, Date.now() - 720001)
  await repository.insert('controls', 'authority', { authority: 'database', state: 'active',
    migrationId: id, verified: true, schemaVerified: 1, reservations: [], writers: [] })
  await ledger.completeMigration(id)
  for (let index = 0; index < 25; index++) await repository.insert('events', hash(String(index)), {
    state: 'pending', availableAt: Date.now() - 1000, acceptedAt: Date.now() - 1000,
    type: 'DOCV', digest: 'f'.repeat(64), seconds: 1800000000, nano: index, attempts: 0, after: ''
  })
  await admitEvents(h.repository, [{ type: 'DOCV', id: 'e'.repeat(32), seconds: 1800000000, nano: 0 }])
  const original = h.registry.connection.bind(h.registry)
  h.registry.connection = async (organization, connection) => {
    if (organization === bad.organizationId) throw new ProxyError(503, 'TENANT_REGISTRY_UNAVAILABLE', 'Registry verification failed.')
    return original(organization, connection)
  }
  const first = await runSweep(h.config, h.client, h.deps)
  assert.equal(first.failed, 25)
  assert.equal(first.schedulingFailed, 0)
  t.mock.timers.tick(60000)
  assert.equal((await runSweep(h.config, h.client, h.deps)).matched, 1)
  for (let attempt = 0; attempt < 10; attempt++) {
    t.mock.timers.tick(3600001)
    await runSweep(h.config, h.client, h.deps)
  }
  const result = await runSweep(h.config, h.client, h.deps)
  assert.equal(result.admissionQuarantined, 25)
  assert.equal(result.pending, 25)
  assert.equal(h.collections.get(COLLECTIONS.events).records.size, 26)
  h.registry.connection = original
  const key = hash('0')
  const acceptedAt = (await repository.read('events', key)).value.acceptedAt
  await require('../actions/database/maintenance').createMaintenance(h.config, h.client, h.deps)({
    operation: 'retry', organizationId: bad.organizationId, tenantId: bad.tenantId, connectionId: bad.connectionId, jobKey: key
  })
  const retried = await repository.read('events', key)
  assert.equal(retried.sweepQuarantined, false)
  assert.equal(retried.value.acceptedAt, acceptedAt)
  assert.equal((await runSweep(h.config, h.client, h.deps)).processed, 1)
})

test('the private timer reclaims abandoned mixed-owner allocations and safely resumes partial binary deletion', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 })
  const h = await integration()
  await h.cutover()
  const first = await staging(h)
  const second = await staging(h, { ...h.ctx, owner: hash('second-owner') }, true)
  await first.store.updateUpload(h.ctx.owner, first.upload.uploadId, upload => {
    upload.capabilityExpiresAt = upload.expiresAt + 120000
  }, { admission: true })
  let fail = true
  const logs = []
  const action = createAction(h.config, { ...h.deps,
    logger: Object.fromEntries(['info', 'debug', 'error'].map(level => [
      level, value => logs.push({ level, ...JSON.parse(value) })
    ])),
    authorize: async () => assert.fail('Scheduled cleanup must not require a user grant'),
    verifyTenantPrincipal: async () => assert.fail('Scheduled cleanup must not require a user principal'),
    storageFetch: async (url, options) => {
      if (fail && options.method === 'DELETE' && new URL(url).pathname.endsWith(`${second.upload.uploadId}/sealed`)) {
        return new Response(null, { status: 503 })
      }
      return h.fetch(url, options)
    } })
  const alarm = { minutes: 1, trigger_payload: '{}' }
  assert.equal((await action(alarm)).stagingDeleted, 0)
  t.mock.timers.tick(h.config.upload.allocationSeconds * 1000 + 1)
  const partial = await action(alarm)
  assert.equal(partial.stagingFailed, 1)
  assert.ok(logs.some(log => log.level === 'error' && log.event === 'database.recovery.staging_failed'))
  assert.ok(logs.some(log => log.level === 'error' && log.event === 'scheduled_job.partial_failure' && log.stagingFailed === 1))
  assert.equal(partial.stagingDeleted, 0)
  assert.equal(h.blobs.has(second.store.objectKey(second.upload.uploadId, 'staging')), false)
  assert.equal(h.blobs.has(second.store.objectKey(second.upload.uploadId, 'sealed')), true)
  assert.equal(h.blobs.has(first.store.objectKey(first.upload.uploadId, 'staging')), true)
  assert.equal((await h.repository.read('controls', 'authority')).value.reservations.length, 2)
  fail = false
  t.mock.timers.tick(60001)
  const resumed = await action(alarm)
  assert.equal(resumed.stagingDeleted, 1)
  assert.equal(resumed.reservationsReleased, 1)
  assert.equal(resumed.reservedBytesReleased, 3)
  t.mock.timers.tick(60001)
  assert.equal((await action(alarm)).stagingDeleted, 1)
  assert.equal(h.blobs.size, 0)
  assert.equal((await h.repository.read('controls', 'authority')).value.reservations.length, 0)
  assert.equal(h.collections.get(COLLECTIONS.intents).records.size, 2)
  const retained = await second.store.getIntentBySubmission(second.input.submissionId, second.store.owner)
  assert.equal(retained.filesRemoved, true)
  assert.equal(retained.reservation.phase, 'released')
  await assert.rejects(second.store.allocateUpload(second.store.owner, second.input, { revision: 'synthetic' }),
    { code: 'TENANT_SUBMISSION_REPLAY_BLOCKED' })
  assert.equal(h.providerWrites.length, 0)
})

test('scheduled reservation cleanup rotates bounded slots across owners and preserves worker uncertainty windows', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 })
  const h = await integration()
  await h.cutover()
  const allocations = []
  for (let index = 0; index < 12; index++) allocations.push(await staging(h, { ...h.ctx, owner: hash(`owner-${index}`) }))
  const active = allocations[0]
  await active.store.queueUpload(active.store.owner, { uploadId: active.upload.uploadId, transferId: randomUUID() },
    { etag: '"synthetic"' }, randomUUID(), { revision: 'synthetic' })
  await active.store.updateUpload(active.store.owner, active.upload.uploadId, upload => {
    upload.state = 'uploading'; upload.startedAt = Date.now(); upload.retainUntil = Date.now() + 1
  })
  const durable = allocations[1]
  await durable.store.queueUpload(durable.store.owner, { uploadId: durable.upload.uploadId, transferId: randomUUID() },
    { etag: '"synthetic"' }, randomUUID(), { revision: 'synthetic' })
  await durable.store.updateUpload(durable.store.owner, durable.upload.uploadId, upload => {
    upload.state = 'completed'; upload.handle = 'synthetic-handle'
  })
  await durable.store.updateIntent(durable.upload.uploadId, durable.store.owner, intent => {
    intent.phase = 'attached'; intent.attachmentAt = Date.now()
    intent.projectId = 'c'.repeat(32); intent.documentId = 'd'.repeat(32); intent.documentVersionId = 'e'.repeat(32)
  })
  await admitEvents(h.repository, [{ type: 'DOCV', id: 'e'.repeat(32), seconds: Math.floor(Date.now() / 1000), nano: 0 }])
  const action = createAction(h.config, h.deps)
  const alarm = { minutes: 1, trigger_payload: '{}' }
  const { WORKER_LIMIT_MS } = require('../actions/workfront-proxy/uploads')
  t.mock.timers.tick(WORKER_LIMIT_MS + 1)
  const beforeWorkerExpiry = await action(alarm)
  assert.equal(beforeWorkerExpiry.cleanupInspected, 10)
  assert.equal(beforeWorkerExpiry.matched, 1)
  assert.equal(h.blobs.has(active.store.objectKey(active.upload.uploadId, 'staging')), true)
  t.mock.timers.tick(120001)
  await action(alarm)
  t.mock.timers.tick(h.config.upload.retentionSeconds * 1000 + 60001)
  for (let turn = 0; turn < 2; turn++) {
    assert.ok((await action(alarm)).cleanupInspected <= 10)
    t.mock.timers.tick(60001)
  }
  assert.equal(h.blobs.size, 0)
  assert.equal((await h.repository.read('controls', 'authority')).value.reservations.length, 0)
  const retained = await active.store.getIntent(active.upload.uploadId, active.store.owner)
  assert.equal(retained.phase, 'uploadUnknown')
  assert.equal(retained.execution.jobId.length, 36)
  const proof = await durable.store.getIntent(durable.upload.uploadId, durable.store.owner)
  assert.equal(proof.phase, 'attached')
  assert.equal(proof.documentVersionId, 'e'.repeat(32))
  assert.equal(proof.deletionEvents.version.nano, 0)
  assert.equal(h.collections.get(COLLECTIONS.evidence).records.size, 1)
  assert.equal([...h.collections.get(COLLECTIONS.events).records.values()][0].value.state, 'matched')
  assert.equal(h.providerWrites.length, 0)
})

test('a failing first page of cleanup connections cannot starve a later abandoned allocation', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 })
  const h = await integration()
  await h.cutover()
  const failed = new Set()
  for (let index = 10; index < 35; index++) {
    const context = await cleanupConnection(h, index)
    failed.add(context.organizationId)
    await staging(h, context)
  }
  const healthy = await cleanupConnection(h, 35)
  const allocation = await staging(h, healthy)
  const connection = h.registry.connection.bind(h.registry)
  h.registry.connection = async (organization, id) => {
    if (failed.has(organization)) throw new ProxyError(503, 'TENANT_REGISTRY_UNAVAILABLE', 'Registry verification failed.')
    return connection(organization, id)
  }
  const action = createAction(h.config, h.deps)
  t.mock.timers.tick(h.config.upload.allocationSeconds * 1000 + 1)
  const first = await action({ minutes: 1, trigger_payload: '{}' })
  assert.equal(first.failed, 25)
  assert.equal(first.stagingDeleted, 0)
  assert.equal(first.schedulingFailed, 0)
  t.mock.timers.tick(60000)
  const next = await action({ minutes: 1, trigger_payload: '{}' })
  assert.equal(next.stagingDeleted, 1)
  assert.equal(h.blobs.has(allocation.store.objectKey(allocation.upload.uploadId, 'staging')), false)
  assert.equal(next.cleanupConnectionsPending, 25)
  assert.equal(h.collections.get(COLLECTIONS.intents).records.size, 26)
  assert.equal(h.providerWrites.length, 0)
})

test('scheduled deletion cannot race a refreshed staging capability', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 })
  const h = await integration()
  await h.cutover()
  const allocation = await staging(h)
  t.mock.timers.tick(h.config.upload.allocationSeconds * 1000 + 1)
  let refresh = true
  h.hooks.beforeUpdate = async (name, row) => {
    if (name === COLLECTIONS.intents && row.value.upload?.state === 'deleting' && refresh) {
      refresh = false
      await allocation.store.updateUpload(h.ctx.owner, allocation.upload.uploadId, upload => {
        upload.capabilityExpiresAt = Date.now() + 120000
      }, { admission: true })
    }
  }
  const result = await createAction(h.config, h.deps)({ minutes: 1, trigger_payload: '{}' })
  assert.equal(result.stagingDeleted, 0)
  assert.equal(h.blobs.size, 1)
  assert.equal((await allocation.store.getIntent(allocation.upload.uploadId, h.ctx.owner)).upload.state, 'open')
  assert.equal((await h.repository.read('controls', 'authority')).value.reservations.length, 1)
})

test('matching and wake use exact seconds/nanoseconds against millisecond attachment order', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000900 })
  const h = await integration()
  await h.cutover()
  const record = (await attached(h, 1800000000500)).record
  await withSelectedRepository(h.config, h.ctx, h.deps, async repository => {
    const early = { type: 'DOCV', id: 'e'.repeat(32), seconds: 1800000000, nano: 499999999 }
    const exact = { ...early, nano: 500000000 }
    await admitEvents(repository, [early])
    const key = jobKey({ ...early, digest: hash(early.id) })
    assert.equal((await processEvent(repository, key, { matchGraceMs: 0 })).state, 'unrelated')
    await repository.compareAndSwap('intents', record.key, record.revision, { ...record.value, matchPending: true }, { owner: record.owner })
    await wakeAttachment(repository, await repository.read('intents', record.key, { owner: record.owner }))
    assert.equal((await repository.read('events', key)).value.state, 'unrelated')
    await admitEvents(repository, [exact])
    assert.equal((await processEvent(repository, jobKey({ ...exact, digest: hash(exact.id) }))).state, 'matched')
    assert.equal(h.collections.get(COLLECTIONS.evidence).records.size, 1)
  })
})

  async function notification (h) {
    const provider = await h.provision()
    const subscription = [...provider.remote.values()].find(item => item.objCode === 'DOCV')
    return { __ow_method: 'post', __ow_path: `/${h.subscriptions.route(h.ctx)}/DOCV`,
      __ow_headers: { authorization: provider.tokens.get(subscription.id), 'content-type': 'application/json' },
      __ow_body: Buffer.from(JSON.stringify({ eventType: 'DELETE', customerId: h.ctx.customerId,
        subscriptionId: subscription.id, eventVersion: 'v2', subscriptionVersion: 'v2', newState: {},
        oldState: { ID: 'e'.repeat(32), objCode: 'DOCV' },
        eventTime: { epochSecond: Math.floor(Date.now() / 1000), nano: 0 } })).toString('base64') }
  }

  function sdkSession (h, close) {
    const credentials = { SERVICE_MODE: 'multiTenant', ADOBE_S2S_CLIENT_ID: 'synthetic-client',
      ADOBE_S2S_CLIENT_SECRET: 'synthetic-private-secret', ADOBE_S2S_SCOPES: 'openid',
      IMS_ORG_ID: '0'.repeat(24) + '@AdobeOrg', AIO_DB_REGION: 'amer', AIO_runtime_namespace: h.config.ownerNamespace }
    const config = require('../actions/database/configuration').prepareDatabaseConfiguration(credentials)
    return (work, options) => require('../actions/database/connection').withDatabase(config, credentials, work, {
      signal: options.signal, runtime: { __OW_NAMESPACE: config.namespace, __OW_ACTIVATION_ID: 'synthetic' },
      generateAccessToken: async () => ({ access_token: 'synthetic-token' }),
      libDb: { init: async () => ({ region: config.region, runtimeNamespace: config.namespace,
        connect: async () => ({ ...h.client, close }) }) }
    })
  }

  test('cold-token timeout bounds webhook failure and prevents a delayed token callback from initializing Database', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1800000000000 })
    const h = await integration()
    await h.cutover()
    const input = await notification(h)
    const { withDatabase } = require('../actions/database/connection')
    const { prepareDatabaseConfiguration } = require('../actions/database/configuration')
    const credentials = { SERVICE_MODE: 'multiTenant', ADOBE_S2S_CLIENT_ID: 'synthetic-client',
      ADOBE_S2S_CLIENT_SECRET: 'synthetic-private-secret', ADOBE_S2S_SCOPES: 'openid',
      IMS_ORG_ID: '0'.repeat(24) + '@AdobeOrg', AIO_DB_REGION: 'amer', AIO_runtime_namespace: h.config.ownerNamespace }
    const config = prepareDatabaseConfiguration(credentials)
    let release
    let started
    let session
    let initialized = 0
    const ready = new Promise(resolve => { started = resolve })
    const token = new Promise(resolve => { release = resolve })
    const databaseSession = (work, options) => {
      session = withDatabase(config, credentials, work, {
        signal: options.signal, runtime: { __OW_NAMESPACE: config.namespace, __OW_ACTIVATION_ID: 'synthetic' },
        generateAccessToken: async () => { started(); return token },
        libDb: { init: async () => { initialized++; throw new Error('must not initialize after timeout') } }
      })
      return session
    }
    const pending = require('../actions/workfront-deletions').createWebhook(h.config, '', { ...h.deps, databaseSession })(input)
    await ready
    t.mock.timers.tick(3500)
    const result = await pending
    assert.equal(result.statusCode, 503)
    assert.equal(result.body.error.retryable, true)
    assert.equal(h.collections.get(COLLECTIONS.events).records.size, 0)
    release({ access_token: 'synthetic-token' })
    await assert.rejects(session)
    assert.equal(initialized, 0)
    assert.equal(h.collections.get(COLLECTIONS.events).records.size, 0)
  })

  test('supported Files cancellation bounds ingress without starting Database work', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1800000000000 })
    const h = await integration()
    await h.cutover()
    const input = await notification(h)
    let started
    const ready = new Promise(resolve => { started = resolve })
    let database = 0
    const fetch = async (url, options) => {
      if (String(url).includes('tenant-subscriptions/')) {
        started()
        return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
      }
      return h.fetch(url, options)
    }
    const pending = require('../actions/workfront-deletions').createWebhook(h.config, '', {
      ...h.deps, fetch, databaseSession: async () => { database++; throw new Error('must not run') }
    })(input)
    await ready
    t.mock.timers.tick(3500)
    const result = await pending
    assert.equal(result.statusCode, 503)
    assert.equal(result.body.error.retryable, true)
    assert.equal(database, 0)
    assert.equal(h.collections.get(COLLECTIONS.events).records.size, 0)
  })

  test('a late commit and duplicate retry converge without premature ACK or delayed application writes, even with stalled close', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1800000000000 })
    const h = await integration()
    await h.cutover()
    await attached(h)
    const input = await notification(h)
    let started
    let release
    let session
    const ready = new Promise(resolve => { started = resolve })
    const blocked = new Promise(resolve => { release = resolve })
    let closing
    let releaseClose
    const closeReady = new Promise(resolve => { closing = resolve })
    const closeBlocked = new Promise(resolve => { releaseClose = resolve })
    const connect = sdkSession(h, async () => { closing(); await closeBlocked })
    h.hooks.beforeInsert = async name => {
      if (name === COLLECTIONS.events) { started(); await blocked }
    }
    const pending = require('../actions/workfront-deletions').createWebhook(h.config, '', {
      ...h.deps, databaseSession: (work, options) => { session = connect(work, options); return session }
    })(input)
    await ready
    t.mock.timers.tick(3500)
    const result = await pending
    assert.equal(result.statusCode, 503)
    assert.equal(result.body.error.retryable, true)
    assert.equal(h.collections.get(COLLECTIONS.events).records.size, 0)
    const calls = h.calls.length
    release()
    await closeReady
    assert.equal(h.calls.length, calls)
    assert.equal(h.collections.get(COLLECTIONS.events).records.size, 1)
    const original = [...h.collections.get(COLLECTIONS.events).records.values()][0]
    assert.equal(original.value.state, 'pending')
    assert.equal(original.value.attempts, 0)
    const retry = require('../actions/workfront-deletions').createWebhook(h.config, '', h.deps)
    assert.equal((await retry(input)).statusCode, 200)
    assert.equal(h.collections.get(COLLECTIONS.events).records.size, 1)
    assert.equal(h.collections.get(COLLECTIONS.events).records.get(original._id).revision, original.revision)
    assert.equal((await runSweep(h.config, h.client, h.deps)).matched, 1)
    assert.equal(h.collections.get(COLLECTIONS.evidence).records.size, 1)
    const matched = h.collections.get(COLLECTIONS.events).records.get(original._id)
    assert.equal(matched.value.acceptedAt, original.value.acceptedAt)
    assert.equal((await h.repository.read('controls', 'authority')).value.writers.length, 0)
    assert.ok([...h.collections.get(COLLECTIONS.journals).records.values()]
      .filter(row => row.value.kind === 'events').every(row => row.value.payload === undefined))
    assert.equal((await retry(input)).statusCode, 200)
    assert.equal(h.collections.get(COLLECTIONS.events).records.get(original._id).revision, matched.revision)
    assert.equal(h.collections.get(COLLECTIONS.evidence).records.size, 1)
    const beforeClose = h.calls.length
    releaseClose()
    await assert.rejects(session)
    assert.equal(h.calls.length, beforeClose)
  })

  test('a stalled SDK close cannot hold ingress past its deadline after an already durable commit', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1800000000000 })
    const h = await integration()
    await h.cutover()
    const input = await notification(h)
    let closing
    let releaseClose
    let session
    const ready = new Promise(resolve => { closing = resolve })
    const blocked = new Promise(resolve => { releaseClose = resolve })
    const connect = sdkSession(h, async () => { closing(); await blocked })
    const pending = require('../actions/workfront-deletions').createWebhook(h.config, '', {
      ...h.deps, databaseSession: (work, options) => { session = connect(work, options); return session }
    })(input)
    await ready
    assert.equal(h.collections.get(COLLECTIONS.events).records.size, 1)
    t.mock.timers.tick(3500)
    const result = await pending
    assert.equal(result.statusCode, 503)
    assert.equal(result.body.error.retryable, true)
    assert.equal((await require('../actions/workfront-deletions').createWebhook(h.config, '', h.deps)(input)).statusCode, 200)
    const calls = h.calls.length
    releaseClose()
    await session
    assert.equal(h.calls.length, calls)
    assert.equal(h.collections.get(COLLECTIONS.events).records.size, 1)
  })
