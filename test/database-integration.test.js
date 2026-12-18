const assert = require('node:assert/strict')
const { test } = require('node:test')
const { randomUUID, createHash } = require('node:crypto')
const { integration } = require('./helpers/database-integration')
const { metadata } = require('./helpers/database-workflows')
const { createMigrationService } = require('../actions/database/migration')
const { withSelectedUploads, withSelectedRepository, runtimeInputs } = require('../actions/database/routing')
const { admitEvents, processEvent, wakeAttachment, jobKey } = require('../actions/database/events')
const { createAction } = require('../actions/workfront-proxy')
const { createAction: approvalAction } = require('../actions/approval-proxy')
const { createWebhook } = require('../actions/workfront-deletions')
const { createMaintenance } = require('../actions/database/maintenance')
const { initializeDatabaseEnrollment } = require('../actions/database/enrollment')
const { runSweep } = require('../actions/database/background')
const { COLLECTIONS } = require('../actions/database/schema')
const { createOffboardingService } = require('../actions/tenant-offboarding')
const { connectionRevision } = require('../actions/tenant-registry')
const { UploadStore } = require('../actions/workfront-proxy/storage')
const hash = value => createHash('sha256').update(value).digest('hex')

async function reserveNew (h, number = 2) {
  return h.registry.beginConnection({
    organizationId: String(number).padStart(24, '0') + '@AdobeOrg',
    customerId: String(number).padStart(32, '0'), host: `new${number}.my.workfront.adobe.com`
  })
}

test('public group checkpoints reuse internal signatures while preserving fresh storage requests and revisions', async t => {
  const h = await integration()
  await h.cutover()
  const signatures = t.mock.method(h.files, 'generatePresignURL')
  const requests = t.mock.method(UploadStore.prototype, 'request')
  const action = createAction(h.config, { ...h.deps, fetch: async (url, options) => {
    if (new URL(url).hostname === h.ctx.host) return new Response(JSON.stringify({
      data: { ID: 'c'.repeat(32), name: 'Synthetic', esmID: 'synthetic-esm' }
    }), { headers: { 'Content-Type': 'application/json' } })
    return h.fetch(url, options)
  } })
  const groupId = randomUUID()
  const first = await action(h.params({
    operation: 'saveSubmissionGroup', tokenType: 'Bearer', groupId, expectedRevision: 0,
    group: { id: groupId, revision: 0, projectId: 'c'.repeat(32), projectName: 'Synthetic',
      sourceDocumentId: 'source', scope: 'currentPage', pageCount: 1, format: 'png', files: [] }
  }))
  assert.equal(first.statusCode, 200)
  signatures.mock.resetCalls()
  requests.mock.resetCalls()
  const saved = await action(h.params({
    operation: 'saveSubmissionGroup', tokenType: 'Bearer', groupId, expectedRevision: 1,
    group: { ...first.body.data.result, projectName: 'Updated' }
  }))
  assert.equal(saved.statusCode, 200)
  assert.equal(saved.body.data.result.revision, 2)
  assert.equal(saved.body.data.result.projectName, 'Updated')
  assert.equal(signatures.mock.callCount(), 3)
  assert.ok(requests.mock.callCount() > signatures.mock.callCount(), 'Metadata requests must not be cached')
})

test('publisher disabling pauses Database workers and customer requests without deleting work, subscriptions or authority', async () => {
  const h = await integration()
  await h.cutover()
  const provider = await h.provision()
  const s = await h.queue(await h.prepare(await h.service(h.ctx)))
  await withSelectedRepository(h.config, h.ctx, h.deps, repository => admitEvents(repository, [{
    type: 'DOCV', id: 'd'.repeat(32), seconds: Math.floor(Date.now() / 1000), nano: 0
  }]))
  const authority = await h.repository.read('controls', 'authority')
  const subscription = await h.subscriptions.get(h.subscriptions.route(h.ctx))
  const remote = new Map(provider.remote)
  const service = createOffboardingService(h.config, { ...h.deps, registryFiles: h.files })
  const result = await service.disable({ imsOrgId: h.ctx.organizationId, tenantId: h.ctx.tenantId,
    connectionId: h.ctx.connectionId, revision: connectionRevision(await h.registry.organization(h.ctx.organizationId),
      await h.registry.customer(h.ctx.customerId)) })
  assert.equal(result.connectionStatus, 'suspended')
  assert.deepEqual(await h.repository.read('controls', 'authority'), authority)
  assert.deepEqual(await h.subscriptions.get(h.subscriptions.route(h.ctx)), subscription)
  assert.deepEqual(provider.remote, remote)
  assert.equal((await h.registry.organization(h.ctx.organizationId)).data.offboarding, undefined)
  assert.equal((await createAction(h.config, h.deps)(h.params(metadata()))).body.error.code, 'TENANT_CONNECTION_SUSPENDED')
  const sweep = await runSweep(h.config, h.client, h.deps)
  assert.ok(sweep.paused > 0)
  assert.equal(h.providerWrites.length, 0)
  assert.equal((await s.repository.read('intents', s.prepared.data.uploadId, { owner: h.ctx.owner })).value.upload.state, 'queued')
})

test('publisher enabling restores Database admission with the same authority, subscriptions and retained workflow history', async () => {
  const h = await integration()
  await h.cutover()
  await h.provision()
  const s = await h.queue(await h.prepare(await h.service(h.ctx)))
  const service = createOffboardingService(h.config, { ...h.deps, registryFiles: h.files })
  const target = async () => ({ imsOrgId: h.ctx.organizationId, tenantId: h.ctx.tenantId,
    connectionId: h.ctx.connectionId, revision: connectionRevision(await h.registry.organization(h.ctx.organizationId),
      await h.registry.customer(h.ctx.customerId)) })
  await service.disable(await target())
  const authority = await h.repository.read('controls', 'authority')
  const subscription = await h.subscriptions.get(h.subscriptions.route(h.ctx))
  const intent = await s.repository.read('intents', s.prepared.data.uploadId, { owner: h.ctx.owner })
  assert.equal((await service.enable(await target())).connectionStatus, 'active')
  assert.deepEqual(await h.repository.read('controls', 'authority'), authority)
  assert.deepEqual(await h.subscriptions.get(h.subscriptions.route(h.ctx)), subscription)
  assert.deepEqual(await s.repository.read('intents', s.prepared.data.uploadId, { owner: h.ctx.owner }), intent)
  await withSelectedUploads(h.config, h.ctx, h.deps, service => service.assertActiveConnection())
  assert.equal(h.providerWrites.length, 0)
})

test('new pending connections initialize Database before activation and use real workflow and subscription routing', async () => {
  const h = await integration()
  const pending = await reserveNew(h)
  await initializeDatabaseEnrollment(h.config, pending, h.deps)
  assert.equal((await h.registry.connection(pending.organizationId, pending.connectionId)).data.state, 'pending')
  const connection = await h.registry.activateConnection(pending.organizationId, pending.connectionId)
  const context = { ...connection, owner: h.ctx.owner }
  const store = await withSelectedUploads(h.config, context, h.deps, store => store)
  const input = metadata()
  const prepared = await store.handle(input, context.owner, 'synthetic-token')
  assert.equal(prepared.data.uploadId.length, 36)
  const repository = new (require('../actions/database/repository').TenantMetadataRepository)(h.client, h.config, connection, h.registry)
  assert.equal((await repository.findIntent(context.owner, { submissionId: input.submissionId })).key, prepared.data.uploadId)
  const { TenantUploadStore } = require('../actions/workfront-proxy/tenant-storage')
  const { TenantSubscriptionStore } = require('../actions/tenant-subscriptions')
  const ledger = new TenantUploadStore(h.config, connection, h.files, h.fetch)
  assert.equal((await ledger.read()).data.intents.length, 0)
  assert.equal((await ledger.read()).data.migration.phase, 'database')
  const subscriptions = new TenantSubscriptionStore(h.config, h.files, h.fetch)
  const route = subscriptions.route(connection)
  const inboxBefore = await subscriptions.inbox(route)
  const provider = await h.provision(connection, subscriptions)
  const registration = await subscriptions.get(route)
  assert.equal(provider.remote.size, 2)
  assert.equal(registration.data.connection.connectionId, connection.connectionId)
  const subscription = [...provider.remote.values()].find(item => item.objCode === 'DOCU')
  const event = { __ow_method: 'post', __ow_path: `/${route}/DOCU`,
    __ow_headers: { authorization: provider.tokens.get(subscription.id), 'content-type': 'application/json' },
    __ow_body: Buffer.from(JSON.stringify({
      eventType: 'DELETE', customerId: connection.customerId, subscriptionId: subscription.id,
      eventVersion: 'v2', subscriptionVersion: 'v2', newState: {},
      oldState: { ID: 'a'.repeat(32), objCode: 'DOCU' },
      eventTime: { epochSecond: Math.floor(Date.now() / 1000), nano: 0 }
    })).toString('base64') }
  assert.equal((await createWebhook(h.config, '', h.deps)(event)).statusCode, 200)
  assert.equal(await (await repository.collection('events')).countDocuments(repository.scope), 1)
  assert.equal((await subscriptions.inbox(route)).etag, inboxBefore.etag)
  assert.equal((await subscriptions.inbox(route)).data.events.length, 0)
})

test('competing and interrupted enrollment resumes one identity without activating or selecting Files', async () => {
  const h = await integration()
  const pending = await reserveNew(h)
  const results = await Promise.allSettled([1, 2].map(() => initializeDatabaseEnrollment(h.config, pending, h.deps)))
  assert.ok(results.every(result => result.status === 'fulfilled'))
  const repository = new (require('../actions/database/repository').TenantMetadataRepository)(h.client, h.config, pending, h.registry)
  const identity = (await repository.read('controls', 'authority')).value.migrationId
  await initializeDatabaseEnrollment(h.config, pending, h.deps)
  assert.equal((await repository.read('controls', 'authority')).value.migrationId, identity)
  assert.equal((await h.registry.connection(pending.organizationId, pending.connectionId)).data.state, 'pending')
  const another = await reserveNew(h, 3)
  let fail = true
  h.hooks.afterFilePut = async key => {
    if (key.includes('tenant-uploads/') && fail) { fail = false; throw new Error('lost marker acknowledgement') }
  }
  await assert.rejects(initializeDatabaseEnrollment(h.config, another, h.deps), /lost marker acknowledgement/)
  assert.equal((await h.registry.connection(another.organizationId, another.connectionId)).data.state, 'pending')
  const anotherRepo = new (require('../actions/database/repository').TenantMetadataRepository)(h.client, h.config, another, h.registry)
  const initial = (await anotherRepo.read('controls', 'authority')).value.migrationId
  await initializeDatabaseEnrollment(h.config, another, h.deps)
  assert.equal((await anotherRepo.read('controls', 'authority')).value.migrationId, initial)
})

test('enrollment fails closed for unavailable Database, missing indexes, existing history and suspended connections', async () => {
  const h = await integration()
  const pending = await reserveNew(h)
  await assert.rejects(initializeDatabaseEnrollment(h.config, pending, { ...h.deps, databaseSession: undefined }),
    { code: 'DATABASE_CONFIGURATION_INVALID' })
  await assert.rejects(initializeDatabaseEnrollment(h.config, pending, {
    ...h.deps, databaseSession: async () => { throw new Error('database unavailable') }
  }), /database unavailable/)
  const indexes = h.collections.get(COLLECTIONS.intents).indexes
  h.collections.get(COLLECTIONS.intents).indexes = []
  await assert.rejects(initializeDatabaseEnrollment(h.config, pending, h.deps), { code: 'DATABASE_INDEXES_REQUIRED' })
  h.collections.get(COLLECTIONS.intents).indexes = indexes
  const { TenantUploadStore } = require('../actions/workfront-proxy/tenant-storage')
  const ledger = new TenantUploadStore(h.config, pending, h.files, h.fetch)
  await ledger.edit(data => data.intents.push({
    uploadId: randomUUID(), owner: h.ctx.owner, submissionId: randomUUID(),
    metadataDigest: 'a'.repeat(64), phase: 'prepared', createdAt: Date.now()
  }))
  await assert.rejects(initializeDatabaseEnrollment(h.config, pending, h.deps), { code: 'DATABASE_ENROLLMENT_CHANGED' })
  await h.registry.suspendConnection(pending.organizationId, pending.connectionId)
  await assert.rejects(initializeDatabaseEnrollment(h.config, pending, h.deps), { code: 'DATABASE_ENROLLMENT_CHANGED' })
  assert.equal((await ledger.read()).data.migration, undefined)
})

test('private connection inspection returns only the verified matching binding without fencing or changing records', async () => {
  const h = await integration()
  const maintenance = createMaintenance(h.config, h.client, h.deps)
  const result = await maintenance({ operation: 'connection', organizationId: h.ctx.organizationId, host: h.ctx.host })
  assert.equal(result.connectionId, h.ctx.connectionId)
  assert.equal(result.tenantId, h.ctx.tenantId)
  assert.equal(result.workfrontHost, h.ctx.host)
  assert.equal(result.migration, null)
  assert.equal(result.inFlight, 0)
  assert.equal((await h.ledger.read()).data.migration, undefined)
  await assert.rejects(maintenance({ operation: 'connection', organizationId: h.ctx.organizationId, host: 'other.my.workfront.adobe.com' }),
    { code: 'TENANT_CONNECTION_CHANGED' })
  await assert.rejects(maintenance({ operation: 'connection', organizationId: h.ctx.organizationId, host: h.ctx.host, tenantId: h.ctx.tenantId }),
    { code: 'INVALID_INPUT' })
  assert.equal(h.providerWrites.length, 0)
})

function probeCollision (h) {
  h.hooks.beforeInsert = async (name, record) => {
    if (name === 'express_ura_sdk_probe_v1' && [...h.collections.get(name).records.values()]
      .some(value => value.probe === record.probe && value.key === record.key)) {
      throw Object.assign(new Error('duplicate key'), { code: 11000 })
    }
  }
}

test('private SDK probe verifies competing claims and bounded reads, then removes only its temporary records', async () => {
  const h = await integration()
  probeCollision(h)
  const result = await createMaintenance(h.config, h.client, h.deps)({ operation: 'probe' })
  assert.equal(result.verified, true)
  assert.equal(h.collections.get('express_ura_sdk_probe_v1').records.size, 0)
  assert.equal(h.providerWrites.length, 0)
  assert.equal((await h.ledger.read()).data.migration, undefined)
})

test('private SDK probe rejects incompatible return shapes and still cleans its temporary records', async () => {
  const h = await integration()
  probeCollision(h)
  const original = h.client.collection.bind(h.client)
  h.client.collection = name => {
    const collection = original(name)
    return name === 'express_ura_sdk_probe_v1'
      ? { ...collection, findOneAndUpdate: async () => ({ value: null }) } : collection
  }
  await assert.rejects(createMaintenance(h.config, h.client, h.deps)({ operation: 'probe' }),
    { code: 'DATABASE_PROBE_FAILED', message: /conditional claims/ })
  assert.equal(h.collections.get('express_ura_sdk_probe_v1').records.size, 0)
})

test('private SDK probe requires a null missing read and still cleans its temporary records on a service failure', async () => {
  for (const missing of [undefined, Object.assign(new Error('synthetic-private-sdk-detail'), { httpStatusCode: 404 })]) {
    const h = await integration()
    probeCollision(h)
    const original = h.client.collection.bind(h.client)
    h.client.collection = name => {
      const collection = original(name)
      return name === 'express_ura_sdk_probe_v1' ? {
        ...collection,
        find: filter => {
          const cursor = collection.find(filter)
          const toArray = cursor.toArray.bind(cursor)
          cursor.toArray = async () => {
            const rows = await toArray()
            if (rows.length) return rows
            if (missing instanceof Error) throw missing
            return missing
          }
          return cursor
        }
      } : collection
    }
    await assert.rejects(createMaintenance(h.config, h.client, h.deps)({ operation: 'probe' }), error => {
      assert.equal(error.code, 'DATABASE_PROBE_FAILED')
      assert.match(error.message, /missing read/)
      assert.ok(!error.message.includes('synthetic-private'))
      if (missing instanceof Error) assert.match(error.message, /HTTP 404/)
      return true
    })
    assert.equal(h.collections.get('express_ura_sdk_probe_v1').records.size, 0)
  }
})

test('private SDK probe surfaces unconfirmed cleanup without exposing SDK error details', async () => {
  const h = await integration()
  probeCollision(h)
  h.hooks.beforeDelete = async name => {
    if (name === 'express_ura_sdk_probe_v1') throw new Error('synthetic-private-sdk-detail')
  }
  await assert.rejects(createMaintenance(h.config, h.client, h.deps)({ operation: 'probe' }), error => {
    assert.equal(error.code, 'DATABASE_PROBE_CLEANUP_UNCONFIRMED')
    assert.ok(!error.message.includes('synthetic-private'))
    return true
  })
  assert.equal((await h.ledger.read()).data.migration, undefined)
})

test('fenced migration resumes partial independent imports, retains physically present expired events, and never falls back', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 })
  const h = await integration()
  const id = randomUUID()
  const intent = { uploadId: randomUUID(), owner: h.ctx.owner, submissionId: randomUUID(),
    metadataDigest: 'a'.repeat(64), phase: 'prepared', createdAt: Date.now(), filesRemoved: true }
  await h.ledger.edit(data => { data.intents.push(intent) })
  const route = h.subscriptions.route(h.ctx)
  const inbox = (await h.subscriptions.inbox(route)).data
  await h.subscriptions.putInbox(route, { ...inbox, events: [{
    type: 'DOCV', digest: 'b'.repeat(64), seconds: 1700000000, nano: 0, expiresAt: 1700000000000
  }] }, null, h.ctx)
  const service = createMigrationService(h.config, h.ctx, h.client, { ...h.deps, legacyStore: h.ledger })
  await service.begin(id)
  for (const limit of [0, 101, '50', null]) {
    await assert.rejects(service.step(id, limit), { code: 'INVALID_INPUT' })
  }
  await assert.rejects(withSelectedUploads(h.config, h.ctx, h.deps, () => assert.fail()), { code: 'TENANT_STORAGE_MIGRATING' })
  await assert.rejects(service.step(id), { code: 'MIGRATION_DRAIN_PENDING' })
  await assert.rejects(h.subscriptions.recordEvents(route, 'DOCV', []), { code: 'TENANT_STORAGE_MIGRATING' })
  t.mock.timers.tick(720001)
  let fail = true
  h.hooks.afterInsert = async name => { if (name === COLLECTIONS.events && fail) { fail = false; throw new Error('lost acknowledgement') } }
  const first = await service.step(id, 1)
  assert.equal(first.imported, 1)
  assert.equal(first.state, 'importing')
  const complete = await service.step(id, 1)
  assert.equal(complete.state, 'complete')
  assert.equal(complete.authority, 'database-verified')
  const imported = await h.repository.read('intents', intent.uploadId, { owner: intent.owner })
  assert.equal(imported.value.submissionId, intent.submissionId)
  assert.equal(h.collections.get(COLLECTIONS.events).records.size, 1)
  assert.equal([...h.collections.get(COLLECTIONS.events).records.values()][0].value.expiresAt, undefined)
  await assert.rejects(h.ledger.edit(data => { data.intents = [] }), { code: 'TENANT_STORAGE_MIGRATING' })
  await assert.rejects(withSelectedUploads(h.config, h.ctx, { ...h.deps, databaseSession: undefined }, () => assert.fail()), { code: 'DATABASE_UNAVAILABLE' })
  assert.equal((await service.step(id)).state, 'complete')
})

test('migration activation acknowledgement loss repairs the pointer, while a changed source refuses cutover', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 })
  const h = await integration()
  const service = createMigrationService(h.config, h.ctx, h.client, h.deps)
  const id = randomUUID()
  await service.begin(id)
  t.mock.timers.tick(720001)
  let lost = true
  h.hooks.afterUpdate = async (name, row) => {
    if (name === COLLECTIONS.controls && row.key === 'authority' && row.value.state === 'active' && lost) {
      lost = false
      throw new Error('lost activation')
    }
  }
  await assert.rejects(service.step(id), { code: 'DATABASE_WRITE_UNCONFIRMED' })
  assert.equal((await h.ledger.read()).data.migration.phase, 'fenced')
  assert.equal((await service.step(id)).state, 'complete')
  const other = await integration()
  const migration = createMigrationService(other.config, other.ctx, other.client, other.deps)
  const next = randomUUID()
  await other.ledger.edit(data => {
    for (let index = 0; index < 2; index++) data.intents.push({ uploadId: randomUUID(), owner: other.ctx.owner,
      submissionId: randomUUID(), metadataDigest: 'a'.repeat(64), phase: 'prepared', createdAt: Date.now() })
  })
  await migration.begin(next)
  t.mock.timers.tick(720001)
  await migration.step(next, 1)
  const [key, saved] = [...other.metadata.entries()].find(([key]) => key.endsWith('/control.json'))
  const source = JSON.parse(saved.body)
  source.intents[1].createdAt++
  other.metadata.set(key, { body: JSON.stringify(source), etag: '"changed-source"' })
  await assert.rejects(migration.step(next), { code: 'MIGRATION_SNAPSHOT_CHANGED' })
  assert.equal((await other.ledger.read()).data.migration.phase, 'fenced')
  const late = await integration()
  await late.ledger.edit(data => { data.intents.push({ uploadId: randomUUID(), owner: late.ctx.owner,
    submissionId: randomUUID(), metadataDigest: 'a'.repeat(64), phase: 'prepared', createdAt: Date.now() }) })
  const lateMigration = createMigrationService(late.config, late.ctx, late.client, late.deps)
  const lateId = randomUUID()
  await lateMigration.begin(lateId)
  t.mock.timers.tick(720001)
  late.hooks.afterUpdate = async (name, row) => {
    if (name === COLLECTIONS.controls && row.key === 'migration' && row.value.state === 'verified') {
      const [key, saved] = [...late.metadata.entries()].find(([key]) => key.endsWith('/control.json'))
      const source = JSON.parse(saved.body)
      source.intents[0].createdAt++
      late.metadata.set(key, { body: JSON.stringify(source), etag: '"late-checkpoint"' })
    }
  }
  await assert.rejects(lateMigration.step(lateId), { code: 'MIGRATION_SNAPSHOT_CHANGED' })
  assert.equal((await late.ledger.read()).data.migration.phase, 'fenced')
})

test('actual public routes exceed lifetime intent/group ceilings after cutover and use the same durable approval/evidence records', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const h = await integration()
  await h.cutover()
  const action = createAction(h.config, { ...h.deps, fetch: async (url, options) => {
    if (new URL(url).hostname === h.ctx.host) return new Response(JSON.stringify({
      data: { ID: 'c'.repeat(32), name: 'Synthetic', esmID: 'synthetic-esm' }
    }), { headers: { 'Content-Type': 'application/json' } })
    return h.fetch(url, options)
  } })
  for (let index = 0; index < 260; index++) {
    const prepared = await action(h.params(metadata()))
    assert.equal(prepared.statusCode, 201, JSON.stringify(prepared.body))
    t.mock.timers.tick(100000)
    const cleanup = await action(h.params({ operation: 'deleteUpload', uploadId: prepared.body.data.uploadId }))
    assert.equal(cleanup.statusCode, 200, JSON.stringify(cleanup.body))
  }
  for (let index = 0; index < 55; index++) {
    const groupId = randomUUID()
    const created = await action(h.params({ operation: 'saveSubmissionGroup', tokenType: 'Bearer', groupId, expectedRevision: 0,
      group: { id: groupId, revision: 0, projectId: 'c'.repeat(32), projectName: 'Synthetic', sourceDocumentId: 'source',
        scope: 'currentPage', pageCount: 1, format: 'png', files: [] } }))
    assert.equal(created.statusCode, 200, JSON.stringify(created.body))
  }
  const s = await h.service(h.ctx)
  const attached = await h.attach(await h.complete(await h.queue(await h.prepare(s))))
  const input = { operation: 'createApproval', documentVersionId: attached.attached.currentVersionID,
    submissionId: attached.input.submissionId, templateId: 'template-1',
    paths: [{ pathId: 'path-1', stages: [{ stageId: 'stage-1', parentIds: [],
      participants: [{ participantId: 'user-1', participantType: 'USER', participantRole: 'approver' }] }] }] }
  let writes = 0
  let identityChecks = 0
  const approval = approvalAction(h.config, { ...h.deps,
    verifyTenantPrincipal: async (...args) => {
      identityChecks++
      return h.deps.verifyTenantPrincipal(...args)
    },
    fetch: async (url, options) => {
    if (options.method === 'POST') { writes++; return new Response(JSON.stringify({ approvalGuid: 'approval-1' }), { status: 201, headers: { 'Content-Type': 'application/json' } }) }
    return new Response(JSON.stringify(writes ? { approvalGuid: 'approval-1', status: 'pending review', templateId: 'template-1' }
      : { isApprovalActive: true, isEsmAsset: true, frameSyncStatus: false, userInfo: { isEditable: true, hasLicenseAccess: true } }),
    { headers: { 'Content-Type': 'application/json' } })
  } })
  const result = await approval(h.params(input))
  assert.equal(result.statusCode, 201, JSON.stringify(result.body))
  assert.equal(writes, 1)
  assert.equal(identityChecks, 1)
  assert.equal((await approval(h.params({ operation: 'getApproval', documentVersionId: input.documentVersionId }))).statusCode, 200)
  assert.equal(identityChecks, 2)
  assert.equal((await h.repository.findIntent(h.ctx.owner, { submissionId: attached.input.submissionId })).value.approval.phase, 'confirmed')
  const event = { type: 'DOCV', id: attached.attached.currentVersionID, seconds: Math.floor(Date.now() / 1000), nano: (Date.now() % 1000) * 1000000 }
  await withSelectedRepository(h.config, h.ctx, h.deps, async repository => {
    await admitEvents(repository, [event])
    await processEvent(repository, jobKey({ ...event, digest: hash(event.id) }))
  })
  const receipts = [{ submissionId: attached.input.submissionId,
    documentId: attached.attached.ID, documentVersionId: attached.attached.currentVersionID }]
  const evidence = await action(h.params({ operation: 'getTenantDeletionEvidence', receipts }))
  assert.equal(evidence.statusCode, 200, JSON.stringify(evidence.body))
  assert.equal(evidence.body.data.evidence.length, 1)
  assert.equal(evidence.body.data.automaticCleanup, false)
  assert.equal((await h.ledger.read()).data.intents.length, 0)
})

test('a durable Database approval claim prevents another provider POST without any browser group checkpoint', async () => {
  const h = await integration()
  await h.cutover()
  const attached = await h.attach(await h.complete(await h.queue(await h.prepare(await h.service(h.ctx)))))
  const input = {
    operation: 'createApproval', documentVersionId: attached.attached.currentVersionID,
    submissionId: attached.input.submissionId, templateId: 'template-1',
    paths: [{ pathId: 'path-1', stages: [{ stageId: 'stage-1', parentIds: [],
      participants: [{ participantId: 'user-1', participantType: 'USER', participantRole: 'approver' }] }] }]
  }
  let posts = 0
  const action = approvalAction(h.config, { ...h.deps, fetch: async (url, options) => {
    assert.ok(new URL(url).pathname.startsWith('/unified-approvals-connector/api/v1/'))
    if (options.method === 'POST') {
      posts++
      throw new TypeError('Provider response lost')
    }
    return new Response(JSON.stringify({
      isApprovalActive: true, isEsmAsset: true, frameSyncStatus: true, userInfo: { isEditable: true, hasLicenseAccess: true }
    }), { headers: { 'Content-Type': 'application/json' } })
  } })
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await action(h.params(input))
    assert.equal(result.body.error.code, 'APPROVAL_OUTCOME_UNKNOWN')
    assert.equal(result.body.error.reconciliationRequired, true)
    assert.equal(posts, 1)
    const intent = await h.repository.findIntent(h.ctx.owner, { submissionId: input.submissionId })
    assert.equal(intent.value.approval.phase, 'unknown')
  }
})

test('authenticated Database webhook survives a 366-day outage and unattended sweep commits matching proof before completion', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 })
  const h = await integration()
  await h.cutover()
  const provider = await h.provision()
  const s = await h.attach(await h.complete(await h.queue(await h.prepare(await h.service(h.ctx)))))
  const subscription = [...provider.remote.values()].find(item => item.objCode === 'DOCV')
  const params = { __ow_method: 'post', __ow_path: `/${h.subscriptions.route(h.ctx)}/DOCV`,
    __ow_headers: { authorization: provider.tokens.get(subscription.id), 'content-type': 'application/json' },
    __ow_body: Buffer.from(JSON.stringify({ eventType: 'DELETE', customerId: h.ctx.customerId,
      subscriptionId: subscription.id, eventVersion: 'v2', subscriptionVersion: 'v2', newState: {},
      oldState: { ID: s.attached.currentVersionID, objCode: 'DOCV' },
      eventTime: { epochSecond: Math.floor(Date.now() / 1000), nano: 0 } })).toString('base64') }
  const webhook = createWebhook(h.config, '', h.deps)
  assert.equal((await webhook({ ...params, __ow_headers: { ...params.__ow_headers, authorization: '0'.repeat(64) } })).statusCode, 401)
  assert.equal((await webhook(params)).statusCode, 200)
  assert.equal((await webhook(params)).statusCode, 200)
  assert.equal(h.collections.get(COLLECTIONS.events).records.size, 1)
  t.mock.timers.tick(366 * 86400000)
  h.hooks.beforeUpdate = async (name, row) => {
    if (name === COLLECTIONS.events && row.value.state === 'matched') {
      assert.equal(h.collections.get(COLLECTIONS.evidence).records.size, 1)
      assert.ok((await h.repository.findIntent(h.ctx.owner, { submissionId: s.input.submissionId })).value.deletionEvents.version)
    }
  }
  const sweep = await runSweep(h.config, h.client, h.deps)
  assert.equal(sweep.failed, 0)
  assert.equal(sweep.matched, 1)
  assert.equal(sweep.pending, 0)
  assert.equal([...h.collections.get(COLLECTIONS.events).records.values()][0].value.state, 'matched')
})

test('processing crash, early enrollment, exact DOCV matching and explicit quarantine retry retain durable jobs', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 })
  const h = await integration()
  await h.cutover()
  const first = await h.attach(await h.complete(await h.queue(await h.prepare(await h.service(h.ctx)))))
  const second = (await first.repository.read('intents', first.prepared.data.uploadId, { owner: h.ctx.owner })).value
  const id = randomUUID()
  await h.repository.insert('intents', id, { ...second, uploadId: id, submissionId: randomUUID(),
    documentVersionId: 'f'.repeat(32), matchPending: true }, { owner: h.ctx.owner })
  const event = { type: 'DOCU', id: first.attached.ID, seconds: Math.floor(Date.now() / 1000), nano: 1 }
  const key = jobKey({ ...event, digest: hash(event.id) })
  await withSelectedRepository(h.config, h.ctx, h.deps, async repository => {
    await admitEvents(repository, [event])
    let crash = true
    h.hooks.afterUpdate = async (name, row) => {
      if (name === COLLECTIONS.events && row.value.state === 'processing' && crash) { crash = false; throw new Error('lost claim') }
    }
    await assert.rejects(processEvent(repository, key), { code: 'DATABASE_WRITE_UNCONFIRMED' })
    const late = await repository.read('intents', id, { owner: h.ctx.owner })
    await wakeAttachment(repository, late)
    assert.equal((await repository.read('intents', id, { owner: h.ctx.owner })).value.matchPending, true)
    t.mock.timers.tick(720001)
    assert.equal((await repository.registry.recoverWriters()).outstanding, 0)
    assert.equal((await processEvent(repository, key)).matched, 2)
    const exact = { type: 'DOCV', id: second.documentVersionId, seconds: event.seconds, nano: 2 }
    await admitEvents(repository, [exact])
    assert.equal((await processEvent(repository, jobKey({ ...exact, digest: hash(exact.id) }))).matched, 1)
    const pending = { type: 'DOCV', id: 'e'.repeat(32), seconds: event.seconds, nano: 3 }
    const pendingKey = jobKey({ ...pending, digest: hash(pending.id) })
    await admitEvents(repository, [pending])
    let current = await repository.read('events', pendingKey)
    current = await repository.compareAndSwap('events', pendingKey, current.revision, { ...current.value, state: 'quarantined', failures: 10 })
    const maintenance = createMaintenance(h.config, h.client, h.deps)
    assert.deepEqual(await maintenance({ operation: 'retry', organizationId: h.ctx.organizationId,
      tenantId: h.ctx.tenantId, connectionId: h.ctx.connectionId, jobKey: pendingKey }), { requeued: true })
    assert.equal((await repository.read('events', pendingKey)).value.acceptedAt, current.value.acceptedAt)
  })
})

test('Database offboarding cancels only queued work, fences active writers, retains uncertain outcomes and accepted events', async () => {
  const h = await integration()
  await h.cutover()
  const s = await h.queue(await h.prepare(await h.service(h.ctx)))
  await withSelectedRepository(h.config, h.ctx, h.deps, repository => admitEvents(repository, [{
    type: 'DOCV', id: 'd'.repeat(32), seconds: Math.floor(Date.now() / 1000), nano: 0
  }]))
  const current = await h.registry.organization(h.ctx.organizationId)
  const claim = await h.registry.customer(h.ctx.customerId)
  const service = createOffboardingService(h.config, { ...h.deps, registryFiles: h.files })
  const job = await service.start({ imsOrgId: h.ctx.organizationId, tenantId: h.ctx.tenantId, connectionId: h.ctx.connectionId,
    revision: connectionRevision(current, claim), idempotencyKey: randomUUID() })
  assert.equal((await h.repository.read('controls', 'authority')).value.state, 'draining')
  const assessment = await service.reconcile({ imsOrgId: h.ctx.organizationId, tenantId: h.ctx.tenantId,
    connectionId: h.ctx.connectionId, jobId: job.jobId, revision: job.revision })
  assert.equal(assessment.drain.counts.cancelledUploads, 1)
  assert.equal(assessment.drain.counts.pendingEvents, 1)
  assert.equal(assessment.drain.readyForRemoval, false)
  const target = { imsOrgId: h.ctx.organizationId, tenantId: h.ctx.tenantId, connectionId: h.ctx.connectionId, jobId: job.jobId }
  const prepared = await service.drainSubscriptions({ ...target, revision: assessment.revision })
  assert.equal(prepared.subscriptions.state, 'not_configured')
  const refreshed = await service.reconcile({ ...target, revision: prepared.revision })
  assert.ok(!refreshed.drain.blockers.includes('SUBSCRIPTION_DRAIN_UNVERIFIED'))
  assert.equal(refreshed.drain.counts.pendingEvents, 1)
  assert.equal(refreshed.drain.readyForRemoval, false)
  await assert.rejects(createAction(h.config, h.deps)(h.params(metadata())).then(result => {
    if (result.statusCode >= 400) throw Object.assign(new Error(), { code: result.body.error.code })
  }), { code: 'TENANT_CONNECTION_SUSPENDED' })
  const sweep = await runSweep(h.config, h.client, h.deps)
  assert.equal(sweep.paused, 1)
  assert.equal(sweep.pending, 1)
  assert.equal(h.providerWrites.length, 0)
  assert.equal((await s.repository.read('intents', s.prepared.data.uploadId, { owner: h.ctx.owner })).value.upload.state, 'failed')
})

test('Database subscription preparation fences Files configuration while retaining accepted events and remote registrations', async () => {
  const h = await integration()
  await h.cutover()
  const provider = await h.provision()
  const route = h.subscriptions.route(h.ctx)
  const original = await h.subscriptions.get(route)
  const remote = new Map(provider.remote)
  await withSelectedRepository(h.config, h.ctx, h.deps, repository => admitEvents(repository, [{
    type: 'DOCV', id: 'd'.repeat(32), seconds: Math.floor(Date.now() / 1000), nano: 0
  }]))
  const service = createOffboardingService(h.config, { ...h.deps, registryFiles: h.files })
  const job = await service.start({ imsOrgId: h.ctx.organizationId, tenantId: h.ctx.tenantId,
    connectionId: h.ctx.connectionId, revision: connectionRevision(await h.registry.organization(h.ctx.organizationId),
      await h.registry.customer(h.ctx.customerId)), idempotencyKey: randomUUID() })
  const target = { imsOrgId: job.imsOrgId, tenantId: job.tenantId, connectionId: job.connectionId, jobId: job.jobId }
  const prepared = await service.drainSubscriptions({ ...target, revision: job.revision })
  assert.deepEqual(prepared.subscriptions, { state: 'fenced', writersPending: 0, managedSubscriptions: 2, uncertainSubscriptions: 0 })
  const { offboarding: fence, ...retained } = (await h.subscriptions.get(route)).data
  assert.equal(fence.jobId, job.jobId)
  assert.deepEqual(retained, original.data)
  assert.deepEqual(provider.remote, remote)
  const assessed = await service.reconcile({ ...target, revision: prepared.revision })
  assert.ok(!assessed.drain.blockers.includes('SUBSCRIPTION_DRAIN_UNVERIFIED'))
  assert.ok(assessed.drain.blockers.includes('REMOTE_CLEANUP_AUTHORIZATION_REQUIRED'))
  assert.ok(assessed.drain.blockers.includes('RETENTION_POLICY_REQUIRED'))
  assert.equal(assessed.drain.counts.pendingEvents, 1)
  assert.equal(assessed.drain.readyForRemoval, false)
})

test('Database offboarding persists exact large-history counts without poisoning registry status or reading stale Files history', async () => {
  const h = await integration()
  await h.cutover()
  const owner = 'b'.repeat(64)
  for (let index = 0; index < 257; index++) {
    await h.repository.insert('intents', randomUUID(), {
      submissionId: randomUUID(), phase: 'uploadUnknown', createdAt: Date.now(), metadataDigest: 'a'.repeat(64)
    }, { owner: index % 2 ? owner : h.ctx.owner })
    await h.repository.insert('events', `retained-${index}`, { state: 'quarantined' })
  }
  for (let index = 0; index < 513; index++) {
    await h.repository.insert('operations', randomUUID(), {
      owner, fingerprint: 'c'.repeat(64), state: 'outcomeUnknown', kind: 'attachVersion'
    }, { owner })
  }
  const other = await reserveNew(h)
  const connection = await h.registry.activateConnection(other.organizationId, other.connectionId)
  const foreign = new (require('../actions/database/repository').TenantMetadataRepository)(h.client, h.config, connection, h.registry)
  await foreign.insert('intents', randomUUID(), { submissionId: randomUUID(), phase: 'uploadUnknown' }, { owner })
  await foreign.insert('events', 'foreign-event', { state: 'pending' })
  await foreign.insert('operations', randomUUID(), { owner, fingerprint: 'c'.repeat(64), state: 'writing' }, { owner })
  const legacy = await h.ledger.read()
  const current = await h.registry.organization(h.ctx.organizationId)
  const claim = await h.registry.customer(h.ctx.customerId)
  const service = createOffboardingService(h.config, { ...h.deps, registryFiles: h.files })
  const job = await service.start({ imsOrgId: h.ctx.organizationId, tenantId: h.ctx.tenantId,
    connectionId: h.ctx.connectionId, revision: connectionRevision(current, claim), idempotencyKey: randomUUID() })
  const target = { imsOrgId: h.ctx.organizationId, tenantId: h.ctx.tenantId, connectionId: h.ctx.connectionId, jobId: job.jobId }
  const result = await service.reconcile({ ...target, revision: job.revision })
  assert.equal(result.drain.counts.retainedIntents, 257)
  assert.equal(result.drain.counts.uncertainUploads, 257)
  assert.equal(result.drain.counts.pendingEvents, 257)
  assert.equal(result.drain.counts.pendingVersions, 513)
  assert.ok(result.drain.blockers.includes('WORK_PENDING'))
  assert.ok(result.drain.blockers.includes('EVENTS_PENDING'))
  assert.equal(result.drain.readyForRemoval, false)
  assert.deepEqual((await service.get(target)).drain, result.drain)
  assert.deepEqual(await h.ledger.read(), legacy)
  assert.equal(await (await h.repository.collection('intents')).countDocuments(h.repository.scope), 257)
  assert.equal(await (await h.repository.collection('events')).countDocuments(h.repository.scope), 257)
  assert.equal((await h.registry.findActiveConnection(connection.organizationId)).connectionId, connection.connectionId)
  assert.equal(h.providerWrites.length, 0)
})

test('offboarding never selects Files when Database credentials disappear and identical start resumes the same database fence', async () => {
  const h = await integration()
  await h.cutover()
  const current = await h.registry.organization(h.ctx.organizationId)
  const claim = await h.registry.customer(h.ctx.customerId)
  const input = { imsOrgId: h.ctx.organizationId, tenantId: h.ctx.tenantId, connectionId: h.ctx.connectionId,
    revision: connectionRevision(current, claim), idempotencyKey: randomUUID() }
  const service = createOffboardingService({ ...h.config, database: { configured: false } },
    { ...h.deps, registryFiles: h.files, databaseSession: undefined })
  const legacy = await h.ledger.read()
  await assert.rejects(service.start(input), { code: 'DATABASE_UNAVAILABLE' })
  const saved = (await h.registry.organization(h.ctx.organizationId)).data.offboarding
  const target = { imsOrgId: input.imsOrgId, tenantId: input.tenantId, connectionId: input.connectionId, jobId: saved.jobId }
  const status = await service.get(target)
  await assert.rejects(service.start(input), { code: 'DATABASE_UNAVAILABLE' })
  await assert.rejects(service.reconcile({ ...target, revision: status.revision }), { code: 'DATABASE_UNAVAILABLE' })
  assert.equal((await h.repository.read('controls', 'authority')).value.state, 'active')
  assert.deepEqual(await h.ledger.read(), legacy)
  assert.equal((await service.get(target)).drain, undefined)
  const restored = createOffboardingService(h.config, { ...h.deps, registryFiles: h.files })
  const resumed = await restored.start(input)
  assert.equal(resumed.jobId, saved.jobId)
  assert.equal(resumed.revision, status.revision)
  assert.equal((await h.repository.read('controls', 'authority')).value.offboardingJobId, saved.jobId)
  assert.equal((await h.repository.read('controls', 'authority')).value.state, 'draining')
})

test('Database assessment rejects invalid aggregate counts before committing an unreadable canonical job', async () => {
  const h = await integration()
  await h.cutover()
  const current = await h.registry.organization(h.ctx.organizationId)
  const claim = await h.registry.customer(h.ctx.customerId)
  const service = createOffboardingService(h.config, { ...h.deps, registryFiles: h.files })
  const job = await service.start({ imsOrgId: h.ctx.organizationId, tenantId: h.ctx.tenantId, connectionId: h.ctx.connectionId,
    revision: connectionRevision(current, claim), idempotencyKey: randomUUID() })
  const target = { imsOrgId: job.imsOrgId, tenantId: job.tenantId, connectionId: job.connectionId, jobId: job.jobId }
  const collection = h.client.collection.bind(h.client)
  for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '257', null]) {
    h.client.collection = async name => {
      const selected = await collection(name)
      if (name === COLLECTIONS.intents) selected.countDocuments = async () => value
      return selected
    }
    await assert.rejects(service.reconcile({ ...target, revision: job.revision }), { code: 'DATABASE_RECORD_INVALID' })
    const status = await service.get(target)
    assert.equal(status.drain, undefined)
    assert.equal(status.revision, job.revision)
  }
  h.client.collection = collection
  const result = await service.reconcile({ ...target, revision: job.revision })
  assert.equal(result.drain.counts.retainedIntents, 0)
  assert.equal(result.drain.readyForRemoval, false)
})

test('Runtime credential extraction never accepts public alias defaults or returns publisher secrets', async () => {
  const params = { __ow_method: 'post', __ims_oauth_s2s: { client_id: 'synthetic-id',
    client_secret: 'synthetic-secret', org_id: 'a'.repeat(24) + '@AdobeOrg', scopes: ['openid'] } }
  const { clean } = runtimeInputs(params, { database: { configured: true } })
  assert.deepEqual(clean, { __ow_method: 'post' })
  const h = await integration()
  const rejected = await createAction(h.config, h.deps)({ ...h.params(metadata()), ADOBE_S2S_CLIENT_SECRET: 'caller-secret' })
  assert.equal(rejected.statusCode, 400)
  assert.ok(!JSON.stringify(rejected).includes('caller-secret'))
})

test('ready metadata journals recover an absent write without provider dispatch; preparing permits are fenced before replay', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 })
  const h = await integration()
  await h.cutover()
  await withSelectedRepository(h.config, h.ctx, h.deps, async repository => {
    const event = { type: 'DOCV', id: 'd'.repeat(32), seconds: Math.floor(Date.now() / 1000), nano: 0 }
    let fail = true
    h.hooks.beforeInsert = async name => {
      if (name === COLLECTIONS.events && fail) { fail = false; throw new Error('write never arrived') }
    }
    await assert.rejects(admitEvents(repository, [event]), { code: 'DATABASE_WRITE_UNCONFIRMED' })
    assert.equal(h.collections.get(COLLECTIONS.events).records.size, 0)
    assert.equal((await repository.registry.recoverWriters()).recovered, 1)
    assert.equal(h.collections.get(COLLECTIONS.events).records.size, 1)
    h.hooks.beforeInsert = async name => { if (name === COLLECTIONS.journals) throw new Error('preparation lost') }
    await assert.rejects(admitEvents(repository, [{ ...event, nano: 1 }]), { code: 'DATABASE_WRITE_UNCONFIRMED' })
    assert.equal((await repository.registry.recoverWriters()).outstanding, 1)
    t.mock.timers.tick(720001)
    h.hooks.beforeInsert = null
    const sweep = await runSweep(h.config, h.client, h.deps)
    assert.equal(sweep.writerClaimsRecovered, 1)
    assert.equal(sweep.writerConnectionsPending, 0)
    assert.equal(h.collections.get(COLLECTIONS.events).records.size, 1)
    assert.equal(h.providerWrites.length, 0)
  })
})

test('late enrollment wakes retained unrelated jobs and a fifty-event delivery expands durably outside ingress', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 })
  const h = await integration()
  await h.cutover()
  const event = { type: 'DOCV', id: 'd'.repeat(32), seconds: Math.floor(Date.now() / 1000), nano: 0 }
  const key = jobKey({ ...event, digest: hash(event.id) })
  await withSelectedRepository(h.config, h.ctx, h.deps, async repository => {
    await admitEvents(repository, [event])
    assert.equal((await processEvent(repository, key)).state, 'pending')
    t.mock.timers.tick(2 * 86400000)
    assert.equal((await processEvent(repository, key)).state, 'unrelated')
    assert.ok(await repository.read('events', key))
    const id = randomUUID()
    await repository.insert('intents', id, { uploadId: id, owner: h.ctx.owner, submissionId: randomUUID(),
      metadataDigest: 'a'.repeat(64), phase: 'attached', createdAt: 1800000000000, attachmentAt: 1800000000000,
      projectId: 'c'.repeat(32), documentId: 'e'.repeat(32), documentVersionId: event.id,
      reservation: { phase: 'released' }, filesRemoved: true, matchPending: true }, { owner: h.ctx.owner })
    const wake = await runSweep(h.config, h.client, h.deps)
    assert.equal(wake.enrollmentRecovered, 1)
    assert.equal((await runSweep(h.config, h.client, h.deps)).matched, 1)
    const before = h.collections.get(COLLECTIONS.events).records.size
    await admitEvents(repository, Array.from({ length: 50 }, (_, nano) => ({ ...event, nano: nano + 1 })))
    assert.equal(h.collections.get(COLLECTIONS.events).records.size, before + 1)
    assert.equal((await runSweep(h.config, h.client, h.deps)).pending, 50)
    assert.equal((await runSweep(h.config, h.client, h.deps)).matched, 25)
    const complete = await runSweep(h.config, h.client, h.deps)
    assert.equal(complete.matched, 25)
    assert.equal(complete.pending, 0)
    assert.equal(h.collections.get(COLLECTIONS.evidence).records.size, 51)
  })
})

test('unattended processing failures quarantine without expiration and explicitly retry the same proof identity', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 })
  const h = await integration()
  await h.cutover()
  const s = await h.attach(await h.complete(await h.queue(await h.prepare(await h.service(h.ctx)))))
  const event = { type: 'DOCV', id: s.attached.currentVersionID, seconds: Math.floor(Date.now() / 1000), nano: 0 }
  await withSelectedRepository(h.config, h.ctx, h.deps, repository => admitEvents(repository, [event]))
  h.hooks.beforeInsert = async name => { if (name === COLLECTIONS.evidence) throw new Error('proof write unavailable') }
  for (let attempt = 0; attempt < 10; attempt++) {
    t.mock.timers.tick(4 * 3600000)
    const result = await runSweep(h.config, h.client, h.deps)
    assert.equal(result.failed, 1, JSON.stringify(result))
  }
  const key = jobKey({ ...event, digest: hash(event.id) })
  const retained = await h.repository.read('events', key)
  assert.equal(retained.value.state, 'quarantined')
  assert.equal(retained.value.failures, 10)
  h.hooks.beforeInsert = null
  await createMaintenance(h.config, h.client, h.deps)({ operation: 'retry', organizationId: h.ctx.organizationId,
    tenantId: h.ctx.tenantId, connectionId: h.ctx.connectionId, jobKey: key })
  const result = await runSweep(h.config, h.client, h.deps)
  assert.equal(result.matched, 1)
  assert.equal(result.pending, 0)
  assert.equal(result.quarantined, 0)
  assert.equal(result.writerConnectionsPending, 0)
  assert.equal(h.collections.get(COLLECTIONS.evidence).records.size, 1)
  assert.equal((await h.repository.read('events', key)).value.acceptedAt, retained.value.acceptedAt)
})
