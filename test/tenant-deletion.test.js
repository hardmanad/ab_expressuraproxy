const assert = require('node:assert/strict')
const { test } = require('node:test')
const { randomUUID, createHash } = require('node:crypto')
const { Long } = require('bson')
const { deletionHarness, TOKEN, json } = require('./helpers/tenant-deletion')
const { TenantUploadStore } = require('../actions/workfront-proxy/tenant-storage')
const { SessionStore, TenantSessionStore } = require('../actions/oauth-session/storage')
const { TenantMetadataRepository } = require('../actions/database/repository')
const { COLLECTIONS } = require('../actions/database/schema')
const { eraseDatabasePage, KINDS } = require('../actions/database/erasure')
const { cleanupReceipts } = require('../actions/tenant-deletion-cleanup')
const { RETENTION_DAYS, EXECUTION_DRAIN_MS } = require('../actions/tenant-deletion-storage')

const session = connection => ({
  version: 2, state: 'active', expiresAt: Date.now() + 3600000, binding: 'b'.repeat(64), owner: 'c'.repeat(64),
  tenant: Object.fromEntries(['organizationId', 'tenantId', 'connectionId', 'customerId', 'host'].map(key => [key, connection[key]])),
  keyId: 'd'.repeat(16), iv: Buffer.alloc(12).toString('base64'), tag: Buffer.alloc(16).toString('base64'),
  ciphertext: Buffer.from('private-encrypted-grant').toString('base64')
})
const phase = data => data.deletion.job.phase
async function until (h, target) {
  let data = await h.context()
  for (let count = 0; count < 100 && phase(data) !== target; count++) data = await h.advance(data)
  assert.equal(phase(data), target)
  return data
}

test('host-only cleanup discovery rechecks the same grant and returns a strict role-filtered DTO while normal routes remain blocked', async () => {
  const h = await deletionHarness()
  const body = { operation: 'getTenantDeletionContext', host: h.ctx.host }
  assert.deepEqual((await h.action(h.params(body))).body.data, { disabled: false })
  await h.disable()
  h.isAdmin = false
  const regular = await h.action(h.params(body))
  assert.deepEqual(regular.body.data, { disabled: true, systemAdmin: false, workfrontHost: h.ctx.host, imsOrgId: h.ctx.organizationId })
  const start = { operation: 'startTenantDeletion', ...await h.startInput() }
  assert.equal((await h.action(h.params(start))).body.error.code, 'WORKFRONT_ADMIN_REQUIRED')
  h.isAdmin = true
  const admin = await h.action(h.params(body))
  assert.equal(admin.body.data.deletion.supported, true)
  assert.equal(admin.body.data.deletion.consentRequired, true)
  assert.equal(admin.body.data.deletion.job, null)
  assert.ok(h.identityCalls.filter(path => path.endsWith('/session')).length >= 4)
  assert.ok(!h.identityCalls.some(path => path.includes('organizations')))
  for (const operation of ['connectTenant', 'registerTenantConnection']) {
    assert.equal((await h.action(h.params({ operation, host: h.ctx.host }))).body.error.code, 'TENANT_CONNECTION_SUSPENDED')
  }
  for (const secret of [TOKEN, 'private-cleanup-session', 'private-cleanup-subject', 'never-used-private-other-grant']) {
    assert.ok(!JSON.stringify([admin, regular]).includes(secret))
  }
})

test('wrong host/customer/organization, role revocation, expired grant, origin and DTO spoofing never authorize deletion', async () => {
  const h = await deletionHarness()
  await h.disable()
  const context = { operation: 'getTenantDeletionContext', host: h.ctx.host }
  h.sessionCustomer = 'd'.repeat(32)
  assert.equal((await h.action(h.params(context))).body.error.code, 'WORKFRONT_CUSTOMER_MISMATCH')
  h.sessionCustomer = h.ctx.customerId
  assert.equal((await h.action(h.params({ ...context, host: 'different.my.workfront.com' }))).body.error.code, 'TENANT_CONNECTION_MISMATCH')
  for (const extra of [{ organizationId: h.ctx.organizationId }, { isAdmin: true }, { host: `https://${h.ctx.host}` }, { consent: true }]) {
    assert.equal((await h.action(h.params({ ...context, ...extra }))).body.error.code, 'INVALID_INPUT')
  }
  const start = { operation: 'startTenantDeletion', ...await h.startInput() }
  assert.equal((await h.action(h.params({ ...start, imsOrgId: 'e'.repeat(24) + '@AdobeOrg' }))).body.error.code, 'TENANT_CONNECTION_MISMATCH')
  const wrongOrigin = h.params(start)
  wrongOrigin.__ow_headers.origin = 'https://untrusted.example'
  assert.equal((await h.action(wrongOrigin)).body.error.code, 'ORIGIN_NOT_ALLOWED')
  let data = (await h.action(h.params(start))).body.data
  h.isAdmin = false
  const continuation = { operation: 'continueTenantDeletion', host: h.ctx.host, imsOrgId: h.ctx.organizationId,
    tenantId: data.tenantId, connectionId: data.connectionId, jobId: data.deletion.job.jobId, revision: data.revision }
  assert.equal((await h.action(h.params(continuation))).body.error.code, 'WORKFRONT_ADMIN_REQUIRED')
  h.isAdmin = true
  h.authExpired = true
  assert.equal((await h.action(h.params(continuation))).body.error.code, 'WORKFRONT_TOKEN_INVALID')
  data = await h.context()
  assert.equal(phase(data), 'draining_work')
})

test('enabled connections, stale revisions, mismatched immutable selection and missing consent cannot start; original starts are idempotent', async () => {
  const h = await deletionHarness()
  await assert.rejects(h.start(), { code: 'TENANT_DELETION_DISABLED_REQUIRED' })
  await h.disable()
  const input = await h.startInput()
  for (const changed of [{ revision: 'f'.repeat(64) }, { tenantId: 'wrong-tenant-identity' }, { confirmedHost: 'foreign.my.workfront.com' }, { consent: false }]) {
    await assert.rejects(h.service.start(h.binding, { ...input, ...changed }), { code: 'OFFBOARDING_SELECTION_CHANGED' })
  }
  const first = await h.service.start(h.binding, input)
  assert.equal(first.deletion.consentRequired, false)
  const retry = await h.service.start(h.binding, input)
  assert.equal(first.deletion.job.jobId, retry.deletion.job.jobId)
  await assert.rejects(h.service.start(h.binding, { ...input, idempotencyKey: randomUUID() }), { code: 'OFFBOARDING_SELECTION_CHANGED' })
  await h.advance(first)
  await assert.rejects(h.advance(first), { code: 'OFFBOARDING_SELECTION_CHANGED' })
})

test('one continuation drains multiple session pages and subscription preparation before reporting the actual safety wait', async () => {
  const h = await deletionHarness()
  const sessions = new SessionStore(h.files, h.storageFetch, `oauth-session/v2/${h.registry.environment}/`)
  for (let index = 0; index < 43; index++) {
    await sessions.put(createHash('sha256').update(String(index)).digest('hex'), session(h.ctx))
  }
  await h.disable()
  const started = await h.start()
  const paused = await h.advance(started, { wait: false })
  const current = await h.registry.organization(h.ctx.organizationId)
  assert.equal(current.data.offboarding.sessionDrain.scanned, 43)
  assert.equal(current.data.offboarding.sessionDrain.state, 'scanned')
  assert.equal(current.data.offboarding.subscriptionDrain.state, 'not_configured')
  assert.equal(paused.deletion.job.jobId, started.deletion.job.jobId)
  assert.deepEqual(paused.deletion.job.blockers, ['EXECUTIONS_DRAINING'])
  assert.equal(paused.deletion.job.retryAllowed, false)
  assert.ok(paused.deletion.job.message.includes(new Date(h.time + EXECUTION_DRAIN_MS).toISOString()))
  assert.ok(paused.deletion.job.message.includes('Repeated sign-ins do not shorten this wait'))
  assert.equal(h.remoteCalls.length, 0)
  assert.equal((await h.journal.read(h.ctx.organizationId)).data.lease, null)
  h.time += EXECUTION_DRAIN_MS - 1
  assert.equal((await h.context()).deletion.job.retryAllowed, false)
  h.time++
  assert.equal((await h.context()).deletion.job.retryAllowed, true)
  assert.ok((await h.context()).deletion.job.message.includes('safety wait has ended'))
  assert.equal(phase(await h.advance(await h.context(), { wait: false })), 'removing_remote_subscriptions')
})

test('continuations cap each batch at 20 steps and report session progress before resuming the same job', async () => {
  const h = await deletionHarness()
  const sessions = new SessionStore(h.files, h.storageFetch, `oauth-session/v2/${h.registry.environment}/`)
  for (let index = 0; index < 401; index++) {
    await sessions.put(createHash('sha256').update(String(index)).digest('hex'), session(h.ctx))
  }
  await h.disable()
  const started = await h.start()
  const partial = await h.advance(started, { wait: false })
  const current = await h.registry.organization(h.ctx.organizationId)
  assert.equal(current.data.offboarding.sessionDrain.scanned, 400)
  assert.equal(current.data.offboarding.sessionDrain.state, 'scanning')
  assert.equal(partial.deletion.job.jobId, started.deletion.job.jobId)
  assert.ok(partial.deletion.job.message.includes('Session records checked: 400'))
  assert.deepEqual(partial.deletion.job.blockers, [])
  assert.equal(partial.deletion.job.retryAllowed, true)
  const paused = await h.advance(partial, { wait: false })
  assert.deepEqual(paused.deletion.job.blockers, ['EXECUTIONS_DRAINING'])
  assert.equal((await h.registry.organization(h.ctx.organizationId)).data.offboarding.sessionDrain.scanned, 401)
})

test('continuations checkpoint and release the lease when the batch time budget is exhausted', async t => {
  const h = await deletionHarness()
  const sessions = new SessionStore(h.files, h.storageFetch, `oauth-session/v2/${h.registry.environment}/`)
  for (let index = 0; index < 21; index++) {
    await sessions.put(createHash('sha256').update(String(index)).digest('hex'), session(h.ctx))
  }
  await h.disable()
  const started = await h.start()
  let elapsed = 0
  const clock = t.mock.method(performance, 'now', () => elapsed)
  const list = h.files.list
  h.files.list = async prefix => {
    const result = await list(prefix)
    if (prefix.startsWith(sessions.prefix)) elapsed = 5000
    return result
  }
  const partial = await h.advance(started, { wait: false })
  clock.mock.restore()
  assert.equal((await h.registry.organization(h.ctx.organizationId)).data.offboarding.sessionDrain.scanned, 20)
  assert.equal((await h.journal.read(h.ctx.organizationId)).data.lease, null)
  assert.equal(partial.deletion.job.retryAllowed, true)
  assert.deepEqual((await h.advance(partial, { wait: false })).deletion.job.blockers, ['EXECUTIONS_DRAINING'])
})

test('Files removal spans all session owners, orphan binaries, history and inbox while preserving another connection and customer content', async () => {
  const h = await deletionHarness()
  await h.provisionManaged()
  const otherPending = await h.registry.beginConnection({
    organizationId: 'f'.repeat(24) + '@AdobeOrg', customerId: 'e'.repeat(32), host: 'other.my.workfront.com'
  })
  const other = await h.registry.activateConnection(otherPending.organizationId, otherPending.connectionId)
  const sessions = new SessionStore(h.files, h.storageFetch, `oauth-session/v2/${h.registry.environment}/`)
  await sessions.put('a'.repeat(64), session(h.ctx))
  await sessions.put('b'.repeat(64), { ...session(h.ctx), owner: 'd'.repeat(64) })
  await sessions.put('c'.repeat(64), session(other))
  const otherStore = new TenantUploadStore(h.config, other, h.files, h.storageFetch)
  await otherStore.edit(data => {
    data.intents.push({
      uploadId: randomUUID(), owner: 'e'.repeat(64), submissionId: randomUUID(),
      metadataDigest: 'f'.repeat(64), phase: 'prepared', createdAt: Date.now()
    })
  })
  const otherTracking = (await otherStore.read()).data
  const retainedExport = otherStore.objectKey(otherTracking.intents[0].uploadId, 'sealed')
  const retainedBytes = { bytes: Buffer.from('other-connection-export'), etag: '"other-export"' }
  h.blobs.set(retainedExport, retainedBytes)
  const ownedExports = []
  await h.ledger.edit(data => {
    for (const owner of ['a'.repeat(64), 'b'.repeat(64)]) {
      const uploadId = randomUUID()
      data.intents.push({
        uploadId, owner, submissionId: randomUUID(), metadataDigest: 'f'.repeat(64), phase: 'prepared', createdAt: Date.now()
      })
      for (const kind of ['staging', 'sealed']) {
        const key = h.ledger.objectKey(uploadId, kind)
        ownedExports.push(key)
        h.blobs.set(key, { bytes: Buffer.from(`synthetic-${kind}-export`), etag: `"${owner[0]}-${kind}"` })
      }
    }
  })
  const orphan = h.ledger.objectKey(randomUUID(), 'staging')
  h.blobs.set(orphan, { bytes: Buffer.from('private-export'), etag: '"orphan"' })
  const unrelated = { id: 'unrelated', url: 'https://unrelated.example/callback' }
  h.remote.set(unrelated.id, unrelated)
  await h.disable()
  await h.start()
  const completed = await h.finish()
  assert.equal(completed.removed, true)
  assert.equal(completed.reconnectAllowed, true)
  assert.equal(completed.deletion.job.status, 'complete')
  assert.equal(await h.registry.organization(h.ctx.organizationId), null)
  assert.equal(await h.registry.customer(h.ctx.customerId), null)
  assert.equal(await sessions.get('a'.repeat(64)), null)
  assert.equal(await sessions.get('b'.repeat(64)), null)
  assert.ok(await sessions.get('c'.repeat(64)))
  assert.ok(await h.registry.findActiveConnection(other.organizationId))
  assert.deepEqual((await otherStore.read()).data, otherTracking)
  assert.deepEqual(h.blobs.get(retainedExport), retainedBytes)
  for (const key of ownedExports) assert.equal(h.blobs.has(key), false)
  assert.equal(h.metadata.has(h.ledger.prefix + 'control.json'), false)
  assert.equal(h.blobs.has(orphan), false)
  assert.deepEqual([...h.remote.keys()], ['unrelated'])
  assert.ok(h.remoteCalls.every(call => new URL(call.url).pathname.startsWith('/attask/eventsubscription/api/v1/subscriptions')))
  const receipt = await h.journal.read(h.ctx.organizationId)
  assert.deepEqual(Object.keys(receipt.data).sort(), ['bindingDigest', 'completedAt', 'environment', 'expiresAt', 'host', 'jobId', 'organizationId', 'phase', 'version'].sort())
  assert.equal(receipt.data.expiresAt - receipt.data.completedAt, RETENTION_DAYS * 86400000)
  assert.ok(!JSON.stringify(receipt.data).includes('secret'))
  assert.deepEqual(await h.context(), completed)
})

test('current, previous and discovered uncertain subscription IDs require exact owned binding; disabled/frozen registrations can be removed', async () => {
  const h = await deletionHarness()
  await h.provisionManaged()
  const current = await h.subscriptions.get(h.subscriptions.route(h.ctx))
  const original = current.data.subscriptions.DOCU.id
  h.remote.set('retired', { ...h.remote.get(original), id: 'retired' })
  h.remote.set('uncertain', { ...h.remote.get(original), id: 'uncertain' })
  h.remote.get(original).subscription_url.frozen_at = Date.now()
  await h.subscriptions.save({
    ...current.data, subscriptions: { ...current.data.subscriptions,
      DOCU: { ...current.data.subscriptions.DOCU, previousIds: ['retired'] } }
  }, current.etag)
  await h.disable()
  await h.start()
  assert.equal((await h.finish()).removed, true)
  assert.equal(h.remote.size, 0)
  assert.deepEqual(new Set(h.remoteCalls.filter(call => call.method === 'DELETE').map(call => new URL(call.url).pathname.split('/').at(-1))),
    new Set([original, 'subscription-2', 'retired', 'uncertain']))
})

test('subscription identity mismatches are retained rather than deleted, including callbacks adopted by another customer', async () => {
  const h = await deletionHarness()
  await h.provisionManaged()
  h.remote.get('subscription-1').customerId = 'e'.repeat(32)
  await h.disable()
  await h.start()
  const data = await until(h, 'removing_remote_subscriptions')
  await assert.rejects(h.advance(data), { code: 'SUBSCRIPTION_CONFIGURATION_MISMATCH' })
  assert.equal(h.remoteCalls.filter(call => call.method === 'DELETE').length, 0)
  assert.ok(await h.registry.customer(h.ctx.customerId))
})

test('lost DELETE acknowledgement journals intent, requires read-before-retry and never blindly repeats a remote deletion', async () => {
  const h = await deletionHarness()
  await h.provisionManaged()
  await h.disable()
  await h.start()
  let data = await until(h, 'removing_remote_subscriptions')
  let interrupted = false
  h.remoteHook = async (url, options) => {
    if (!interrupted && options.method === 'DELETE') {
      interrupted = true
      h.remote.delete(new URL(url).pathname.split('/').at(-1))
      throw new TypeError('synthetic lost acknowledgement')
    }
  }
  await assert.rejects(h.advance(data), { code: 'SUBSCRIPTION_OUTCOME_UNKNOWN' })
  const saved = await h.journal.read(h.ctx.organizationId)
  assert.equal(saved.data.remote.DOCU[0].state, 'intent')
  await assert.rejects(h.advance(await h.context(), { wait: false }), { code: 'TENANT_DELETION_BUSY' })
  assert.equal((await h.finish()).removed, true)
  assert.equal(h.remoteCalls.filter(call => call.method === 'DELETE' && call.url.endsWith('/subscription-1')).length, 1)
})

test('unacknowledged remote deletion that still exists waits then verifies ownership again before an explicit retry', async () => {
  const h = await deletionHarness()
  await h.provisionManaged()
  await h.disable()
  await h.start()
  await until(h, 'removing_remote_subscriptions')
  let failed = false
  h.remoteHook = async (url, options) => {
    if (!failed && options.method === 'DELETE') { failed = true; throw new TypeError('synthetic timeout') }
  }
  await assert.rejects(h.advance(), { code: 'SUBSCRIPTION_OUTCOME_UNKNOWN' })
  h.remote.get('subscription-1').url = 'https://different.example/callback'
  await assert.rejects(h.advance(), { code: 'SUBSCRIPTION_CONFIGURATION_MISMATCH' })
  assert.equal(h.remoteCalls.filter(call => call.method === 'DELETE').length, 1)
  assert.ok(await h.registry.organization(h.ctx.organizationId))
})

test('writer permits, unknown work and capabilities retain the registry and customer claim', async () => {
  const h = await deletionHarness()
  const permit = await h.registry.claimSessionWrite(h.ctx, 'd'.repeat(64))
  await h.disable()
  await h.start()
  let data = await h.advance()
  assert.deepEqual(data.deletion.job.blockers, ['SESSION_WRITERS_PENDING'])
  await h.registry.releaseSessionWrite(h.ctx, permit)
  const ledger = new TenantUploadStore(h.config, h.ctx, h.files, h.storageFetch)
  await ledger.edit(value => {
    value.intents.push({ uploadId: randomUUID(), owner: 'd'.repeat(64), submissionId: randomUUID(),
      metadataDigest: 'f'.repeat(64), phase: 'uploadUnknown', createdAt: Date.now() })
  })
  for (let count = 0; count < 6; count++) data = await h.advance()
  assert.deepEqual(data.deletion.job.blockers, ['WORK_PENDING'])
  assert.equal(phase(data), 'draining_work')
  assert.ok(await h.registry.customer(h.ctx.customerId))
})

test('post-drain erasure fencing prevents stale Files/Database/session checkpoints and waits a full execution drain', async () => {
  const h = await deletionHarness()
  const sessions = new TenantSessionStore(h.config, h.files, h.storageFetch)
  await h.disable()
  await h.start()
  let data = await until(h, 'fencing')
  data = await h.advance(data, { wait: false })
  assert.deepEqual(data.deletion.job.blockers, ['EXECUTIONS_DRAINING'])
  assert.equal(phase(data), 'fencing')
  const fencedAt = (await h.registry.organization(h.ctx.organizationId)).data.offboarding.erasureFencedAt
  assert.equal(data.deletion.job.retryAllowed, false)
  assert.ok(data.deletion.job.message.includes(new Date(fencedAt + EXECUTION_DRAIN_MS).toISOString()))
  h.time = fencedAt + EXECUTION_DRAIN_MS - 1
  assert.equal((await h.context()).deletion.job.retryAllowed, false)
  h.time++
  assert.equal((await h.context()).deletion.job.retryAllowed, true)
  const ledger = new TenantUploadStore(h.config, h.ctx, h.files, h.storageFetch)
  await assert.rejects(ledger.edit(() => {}), { code: 'TENANT_CONNECTION_SUSPENDED' })
  await assert.rejects(h.registry.assertCheckpointConnection(h.ctx), { code: 'TENANT_CONNECTION_SUSPENDED' })
  await assert.rejects(sessions.put('c'.repeat(64), { ...session(h.ctx), state: 'revoked', iv: undefined, tag: undefined, ciphertext: undefined }),
    { code: 'SESSION_STORAGE_UNAVAILABLE' })
  assert.ok(await h.registry.customer(h.ctx.customerId))
  data = await h.advance(data)
  assert.equal(phase(data), 'removing_sessions')
})

test('Database erasure is all-owner and exact scope across every collection, with marker/control retained until their safe turn', async () => {
  const h = await deletionHarness()
  await h.cutover()
  const other = { ...h.ctx, tenantId: 'different-tenant-identity', connectionId: 'different-connection-identity' }
  const otherRepo = new TenantMetadataRepository(h.client, h.config, other, { assertActiveConnection: async () => {} })
  for (let index = 0; index < 47; index++) {
    const owner = createHash('sha256').update(String(index)).digest('hex')
    await h.repository.insert('intents', randomUUID(), { submissionId: randomUUID(), phase: 'prepared' }, { owner })
  }
  for (const [kind, name] of Object.entries(COLLECTIONS)) {
    const owner = ['controls', 'journals', 'events', 'targets'].includes(kind) ? undefined : 'a'.repeat(64)
    const value = kind === 'intents' ? { submissionId: randomUUID() }
      : kind === 'operations' ? { state: 'completed', fingerprint: 'f'.repeat(64), owner }
        : kind === 'targets' ? { owner: 'a'.repeat(64) } : {}
    await otherRepo.insert(kind, 'retained', value, { owner })
    if (!['controls', 'intents'].includes(kind)) await h.repository.insert(kind, 'erase', value, { owner })
    assert.ok(h.collections.get(name).records.size)
  }
  await h.disable()
  await h.start()
  await until(h, 'removing_database')
  assert.equal((await h.ledger.read()).data.migration.phase, 'database')
  assert.ok(await h.repository.read('controls', 'authority'))
  assert.equal((await h.finish()).removed, true)
  for (const name of Object.values(COLLECTIONS)) {
    const rows = [...h.collections.get(name).records.values()]
    assert.equal(rows.length, 1)
    assert.equal(rows[0].connectionId, other.connectionId)
  }
  assert.ok(!h.metadata.has(h.ledger.prefix + 'control.json'))
})

test('Database erasure uses one exact conditional bulk request per 100-record page and never deletes another connection', async () => {
  const h = await deletionHarness()
  await h.cutover()
  await h.repository.insert('journals', 'backlog-0', {})
  const records = h.collections.get(COLLECTIONS.journals).records
  for (let index = 1; index < 205; index++) {
    const record = h.repository.record('journals', `backlog-${index}`, undefined, {}, 1)
    records.set(record._id, record)
  }
  const other = new TenantMetadataRepository(h.client, h.config,
    { ...h.ctx, connectionId: 'other-connection-identity' }, h.registry)
  const retained = other.record('journals', 'retained', undefined, {}, 1)
  records.set(retained._id, retained)
  await h.disable()
  const started = await h.start()
  await until(h, 'removing_database')
  const collection = h.client.collection.bind(h.client)
  h.client.collection = async name => ({
    ...await collection(name), deleteOne: async () => assert.fail('Erasure must use bulk deletion')
  })
  const index = KINDS.indexOf('journals')
  for (const expected of [106, 6, 1]) {
    assert.equal(await eraseDatabasePage(h.config, h.ctx, h.dependencies, started.deletion.job.jobId, index), index)
    assert.equal(records.size, expected)
    assert.deepEqual(records.get(retained._id), retained)
  }
  assert.equal(await eraseDatabasePage(h.config, h.ctx, h.dependencies, started.deletion.job.jobId, index), index + 1)
  const deletes = h.calls.filter(call => call.method === 'deleteMany' && call.name === COLLECTIONS.journals)
  assert.deepEqual(deletes.map(call => call.filter.$or.length), [100, 100, 5])
  assert.ok(deletes.every(call => call.filter.connectionId === h.ctx.connectionId &&
    call.filter.$or.every(row => row._id && row.key && row.owner === '' && row.revision === 1 && row.digest)))
})

test('bulk erasure retains a concurrently changed record, its ownership claim and resumable job', async () => {
  const h = await deletionHarness()
  await h.cutover()
  await h.repository.insert('journals', 'backlog-0', {})
  const records = h.collections.get(COLLECTIONS.journals).records
  for (let index = 1; index < 100; index++) {
    const record = h.repository.record('journals', `backlog-${index}`, undefined, {}, 1)
    records.set(record._id, record)
  }
  await h.disable()
  await h.start()
  await until(h, 'removing_database')
  let changed = false
  h.hooks.beforeDelete = (name, filter) => {
    if (name !== COLLECTIONS.journals || changed) return
    changed = true
    const record = records.get(filter.$or[0]._id)
    records.set(record._id, h.repository.record('journals', record.key, undefined, { changed: true }, record.revision + 1))
  }
  await assert.rejects(h.advance(), {
    code: 'DATABASE_ERASURE_UNCONFIRMED', erasureReason: 'RECORD_STILL_PRESENT', erasureDeletedCount: 99,
    erasureIdentityMatched: true, erasureRevisionMatched: false, erasureDigestMatched: false
  })
  assert.equal(records.size, 1)
  assert.ok(await h.registry.customer(h.ctx.customerId))
  assert.equal((await h.context()).deletion.job.retryAllowed, false)
  assert.equal((await h.finish()).removed, true)
})

test('bulk erasure validates the whole selected page before deleting any of its records', async () => {
  const h = await deletionHarness()
  await h.cutover()
  await h.repository.insert('journals', 'valid', {})
  const corrupted = h.repository.record('journals', 'corrupted', undefined, {}, 1)
  corrupted.digest = '0'.repeat(64)
  h.collections.get(COLLECTIONS.journals).records.set(corrupted._id, corrupted)
  await h.disable()
  await h.start()
  await until(h, 'removing_database')
  await assert.rejects(h.advance(), { code: 'DATABASE_RECORD_INVALID' })
  assert.equal(h.collections.get(COLLECTIONS.journals).records.size, 2)
  assert.equal(h.calls.filter(call => call.method === 'deleteMany' && call.name === COLLECTIONS.journals).length, 0)
  assert.ok(await h.registry.customer(h.ctx.customerId))
})

test('Database erasure accepts BSON Long delete counts while retaining acknowledgement and absence checks', async () => {
  for (const count of [0, 1]) {
    const h = await deletionHarness()
    await h.cutover()
    await h.repository.insert('intents', randomUUID(), { submissionId: randomUUID(), phase: 'prepared' }, { owner: 'f'.repeat(64) })
    await h.disable()
    await h.start()
    await until(h, 'removing_database')
    const collection = h.client.collection.bind(h.client)
    h.client.collection = async name => {
      const selected = await collection(name)
      return { ...selected, deleteMany: async filter => {
        const result = await selected.deleteMany(filter)
        return { ...result, deletedCount: Long.fromNumber(count) }
      } }
    }
    assert.equal((await h.finish()).removed, true)
    assert.equal(await h.registry.customer(h.ctx.customerId), null)
  }
})

test('Database erasure verifies absence after transient stale journal reads without replaying the acknowledged delete', async () => {
  const h = await deletionHarness()
  await h.cutover()
  const key = 'stale-journal-verification'
  await h.repository.insert('journals', key, {})
  const identity = h.repository.identity('journals', key)
  await h.disable()
  await h.start()
  await until(h, 'removing_database')
  let retained
  let deletes = 0
  let verificationReads = 0
  h.hooks.beforeDelete = (name, filter) => {
    if (name === COLLECTIONS.journals && filter.$or.some(row => row._id === identity._id)) {
      retained = structuredClone(h.collections.get(name).records.get(identity._id))
      deletes++
    }
  }
  const collection = h.client.collection.bind(h.client)
  h.client.collection = async name => {
    const selected = await collection(name)
    if (name !== COLLECTIONS.journals) return selected
    return { ...selected, find: filter => {
      const cursor = selected.find(filter)
      return { ...cursor, toArray: async () => {
        if (retained && filter._id?.$in?.includes(identity._id)) {
          verificationReads++
          if (verificationReads <= 2) return [structuredClone(retained)]
        }
        return cursor.toArray()
      } }
    } }
  }
  assert.equal((await h.finish()).removed, true)
  assert.equal(deletes, 1)
  assert.equal(verificationReads, 3)
})

test('Database erasure retains claims and reports the exact blocker for invalid results or records still present', async () => {
  for (const [response, erasureReason] of [
    [{ acknowledged: false, deletedCount: 1 }, 'DELETE_NOT_ACKNOWLEDGED'],
    [{ acknowledged: true, deletedCount: 2 }, 'DELETE_COUNT_INVALID'],
    [{ acknowledged: true, deletedCount: Long.fromString('9007199254740993') }, 'DELETE_RESULT_INVALID'],
    [{ acknowledged: true, deletedCount: Long.ZERO }, 'RECORD_STILL_PRESENT']
  ]) {
    const h = await deletionHarness()
    await h.cutover()
    const id = randomUUID()
    await h.repository.insert('intents', id, { submissionId: randomUUID(), phase: 'prepared' }, { owner: 'f'.repeat(64) })
    await h.disable()
    await h.start()
    await until(h, 'removing_database')
    const collection = h.client.collection.bind(h.client)
    h.client.collection = async name => ({ ...await collection(name), deleteMany: async () => response })
    await assert.rejects(h.advance(), { code: 'DATABASE_ERASURE_UNCONFIRMED', erasureReason, erasureCollection: 'intents' })
    assert.ok(await h.registry.customer(h.ctx.customerId))
    assert.ok(await h.repository.read('intents', id, { owner: 'f'.repeat(64) }))
  }
})

test('uncertain Files and Database erasure acknowledgements resume the same identity without releasing claims early', async () => {
  for (const database of [false, true]) {
    const h = await deletionHarness()
    if (database) {
      await h.cutover()
      await h.repository.insert('intents', randomUUID(), { submissionId: randomUUID(), phase: 'prepared' }, { owner: 'f'.repeat(64) })
    }
    await h.disable()
    await h.start()
    await until(h, database ? 'removing_database' : 'removing_configuration')
    let failed = false
    if (database) h.hooks.afterDelete = () => { if (!failed) { failed = true; throw new TypeError('lost Database delete acknowledgement') } }
    else h.storageHooks.after = (key, options) => {
      if (!failed && options.method === 'DELETE') { failed = true; throw new TypeError('lost Files delete acknowledgement') }
    }
    await assert.rejects(h.advance())
    assert.ok(await h.registry.customer(h.ctx.customerId))
    assert.equal((await h.finish()).removed, true)
  }
})

test('terminal receipts survive interrupted registry removal; replacement registration has new identities and old jobs cannot retarget it', async () => {
  const h = await deletionHarness()
  await h.disable()
  await h.start()
  const data = await until(h, 'finalizing')
  let failed = false
  h.storageHooks.after = (key, options) => {
    if (!failed && key === h.registry.organizationKey(h.ctx.organizationId) && options.method === 'DELETE') {
      failed = true
      throw new TypeError('lost final registry removal acknowledgement')
    }
  }
  await assert.rejects(h.advance(data))
  const reopened = await h.context()
  assert.equal(phase(reopened), 'finalizing')
  const terminal = await h.advance(reopened)
  assert.equal(terminal.removed, true)
  const replacement = await h.registry.beginConnection({
    organizationId: h.ctx.organizationId, customerId: h.ctx.customerId, host: h.ctx.host
  })
  assert.notEqual(replacement.connectionId, h.ctx.connectionId)
  assert.notEqual(replacement.tenantId, h.ctx.tenantId)
  await h.registry.activateConnection(replacement.organizationId, replacement.connectionId)
  assert.deepEqual(await h.context(), { disabled: false })
  await assert.rejects(h.advance(data), { code: 'OFFBOARDING_SELECTION_CHANGED' })
})

test('completion receipts expire after the disclosed finite retention period and the bounded private sweep physically removes only expired receipts', async () => {
  const h = await deletionHarness()
  await h.disable()
  await h.start()
  await h.finish()
  const receipt = await h.journal.read(h.ctx.organizationId)
  const wrongBinding = { ...h.binding, customerId: 'd'.repeat(32) }
  await assert.rejects(h.service.context(wrongBinding, true), { code: 'TENANT_CONNECTION_MISMATCH' })
  h.time = receipt.data.expiresAt - 1
  assert.deepEqual(await cleanupReceipts(h.config, h.dependencies), { removed: 0 })
  h.time++
  assert.deepEqual(await cleanupReceipts(h.config, h.dependencies), { removed: 1 })
  assert.equal(await h.journal.read(h.ctx.organizationId), null)
  await assert.rejects(h.context(), { code: 'TENANT_NOT_CONFIGURED' })
})

test('more than 1000 session records and truncated orphan-object listings are completely drained, not mistaken for one complete page', async () => {
  const h = await deletionHarness()
  const sessions = new SessionStore(h.files, h.storageFetch, `oauth-session/v2/${h.registry.environment}/`)
  for (let index = 0; index < 1007; index++) {
    const id = createHash('sha256').update(String(index)).digest('hex')
    await sessions.put(id, session(h.ctx))
    h.blobs.set(h.ledger.objectKey(randomUUID(), 'staging'), { bytes: Buffer.from('export'), etag: `"${index}"` })
  }
  const list = h.files.list
  const pages = []
  h.files.list = async prefix => {
    const rows = await list(prefix)
    pages.push({ prefix, length: rows.length })
    return rows
  }
  await h.disable()
  await h.start()
  assert.equal((await h.finish(250)).removed, true)
  assert.equal(h.blobs.size, 0)
  assert.ok(pages.some(page => page.prefix.startsWith(sessions.prefix) && page.length === 1000))
  assert.ok(pages.some(page => page.prefix === h.ledger.prefix + 'objects/' && page.length === 1000))
  assert.ok(![...h.metadata.keys()].some(key => key.startsWith(sessions.prefix)))
})

test('unknown ledger and inbox write acknowledgements leave nonexpiring metadata permits and prevent final erasure', async () => {
  for (const kind of ['ledger', 'inbox']) {
    const h = await deletionHarness()
    await h.provisionManaged()
    let failed = false
    h.storageHooks.after = (key, options) => {
      if (!failed && options.method === 'PUT' && (kind === 'ledger' ? key === h.ledger.prefix + 'control.json' : key.includes('/inbox/'))) {
        failed = true
        throw new TypeError('synthetic unknown metadata acknowledgement')
      }
    }
    if (kind === 'ledger') {
      const ledger = new TenantUploadStore(h.config, h.ctx, h.files, h.storageFetch)
      await assert.rejects(ledger.edit(() => {}))
    } else {
      const { TenantSubscriptionStore } = require('../actions/tenant-subscriptions')
      const store = new TenantSubscriptionStore(h.config, h.files, h.storageFetch)
      const route = store.route(h.ctx)
      const inbox = await store.inbox(route)
      await assert.rejects(store.putInbox(route, inbox.data, inbox.etag, h.ctx))
    }
    await h.disable()
    await h.start()
    h.time += 365 * 86400000
    const blocked = await h.advance()
    assert.deepEqual(blocked.deletion.job.blockers, ['METADATA_WRITERS_PENDING'])
    assert.ok((await h.registry.organization(h.ctx.organizationId)).data.metadataWriters.length)
    assert.ok(await h.registry.customer(h.ctx.customerId))
  }
})

test('outstanding write capabilities and Database outages keep fences, routing markers and claims intact', async () => {
  const h = await deletionHarness()
  await h.cutover()
  const future = h.time + 86400000
  await h.repository.insert('intents', randomUUID(), {
    submissionId: randomUUID(), phase: 'prepared', upload: { state: 'open', capabilityExpiresAt: future }
  }, { owner: 'a'.repeat(64) })
  await h.disable()
  await h.start()
  let data
  for (let count = 0; count < 4; count++) data = await h.advance()
  assert.ok(data.deletion.job.blockers.includes('CAPABILITIES_OUTSTANDING'))
  assert.equal(phase(data), 'draining_work')
  h.time = future + 1
  await until(h, 'removing_database')
  const unavailable = require('../actions/tenant-deletion').createTenantDeletionService(h.config, h.registry, {
    ...h.dependencies, databaseSession: undefined
  })
  data = await h.context()
  await assert.rejects(unavailable.continueDeletion(h.binding, {
    tenantId: data.tenantId, connectionId: data.connectionId, jobId: data.deletion.job.jobId, revision: data.revision
  }, 'private-cleanup-session'), { code: 'DATABASE_UNAVAILABLE' })
  assert.equal((await h.ledger.read()).data.migration.phase, 'database')
  assert.ok(await h.registry.customer(h.ctx.customerId))
})

test('a missing subscription record requires verified remote absence and cannot adopt an existing callback', async () => {
  const h = await deletionHarness()
  const { TenantSubscriptionStore } = require('../actions/tenant-subscriptions')
  const store = new TenantSubscriptionStore(h.config, h.files, h.storageFetch)
  h.remote.set('unowned', {
    id: 'unowned', url: `${h.config.deletions.receiverUrl}/${store.route(h.ctx)}/DOCU`
  })
  await h.disable()
  await h.start()
  const data = await until(h, 'removing_remote_subscriptions')
  await assert.rejects(h.advance(data), { code: 'SUBSCRIPTION_CONFIGURATION_MISMATCH' })
  assert.ok(h.remote.has('unowned'))
  assert.ok(!h.remoteCalls.some(call => call.method === 'DELETE'))
})

test('new enrollment stays fenced while final claim/receipt acknowledgement is incomplete', async () => {
  const h = await deletionHarness()
  await h.disable()
  await h.start()
  await until(h, 'finalizing')
  let failed = false
  h.storageHooks.after = (key, options) => {
    if (!failed && options.method === 'DELETE' && key === h.registry.organizationKey(h.ctx.organizationId)) {
      failed = true
      throw new TypeError('synthetic finalization interruption')
    }
  }
  await assert.rejects(h.advance())
  await assert.rejects(h.registry.beginConnection({
    organizationId: h.ctx.organizationId, customerId: h.ctx.customerId, host: h.ctx.host
  }), { code: 'TENANT_DELETION_IN_PROGRESS' })
  assert.equal((await h.advance()).removed, true)
})

test('empty provider DELETE acknowledgements require verified absence; accepted-but-present responses never advance to local erasure', async () => {
  for (const status of [200, 202, 204, 404]) {
    const h = await deletionHarness()
    await h.provisionManaged()
    h.remoteHook = async (url, options) => {
      if (options.method === 'DELETE') {
        h.remote.delete(new URL(url).pathname.split('/').at(-1))
        return new Response(null, { status })
      }
    }
    await h.disable()
    await h.start()
    assert.equal((await h.finish()).removed, true)
  }
  const h = await deletionHarness()
  await h.provisionManaged()
  h.remoteHook = async (url, options) => options.method === 'DELETE' ? new Response(null, { status: 202 }) : undefined
  await h.disable()
  await h.start()
  await until(h, 'removing_remote_subscriptions')
  const pending = await h.advance()
  assert.deepEqual(pending.deletion.job.blockers, ['SUBSCRIPTION_OUTCOME_UNKNOWN'])
  assert.equal(phase(pending), 'removing_remote_subscriptions')
  assert.ok(await h.registry.customer(h.ctx.customerId))
})

test('cross-job, cross-connection and cross-environment substitutions cannot continue a selected deletion', async () => {
  const h = await deletionHarness()
  await h.disable()
  const data = await h.start()
  const input = {
    tenantId: data.tenantId, connectionId: data.connectionId, jobId: data.deletion.job.jobId, revision: data.revision
  }
  for (const change of [{ jobId: randomUUID() }, { tenantId: 'foreign-tenant-identity' }, { connectionId: 'foreign-connection-identity' }]) {
    await assert.rejects(h.service.continueDeletion(h.binding, { ...input, ...change }, 'private-cleanup-session'),
      { code: 'OFFBOARDING_SELECTION_CHANGED' })
  }
  const { TenantRegistry } = require('../actions/tenant-registry')
  const { createTenantDeletionService } = require('../actions/tenant-deletion')
  const foreignConfig = { ...h.config, ownerNamespace: 'different-service-environment' }
  const foreignRegistry = new TenantRegistry(foreignConfig, h.files, h.storageFetch)
  const foreign = createTenantDeletionService(foreignConfig, foreignRegistry, h.dependencies)
  await assert.rejects(foreign.context(h.binding, true), { code: 'TENANT_NOT_CONFIGURED' })
  assert.equal(h.remoteCalls.length, 0)
})

test('terminal HTTP context needs no saved connection and corrupt private job fields fail closed without leaking secrets', async () => {
  const h = await deletionHarness()
  await h.disable()
  await h.start()
  const key = h.journal.key(h.ctx.organizationId)
  const original = h.metadata.get(key)
  h.metadata.set(key, { ...original, body: JSON.stringify({ ...JSON.parse(original.body), credential: 'private-test-secret' }) })
  const invalid = await h.action(h.params({ operation: 'getTenantDeletionContext', host: h.ctx.host }))
  assert.equal(invalid.body.error.code, 'TENANT_DELETION_RECORD_INVALID')
  assert.ok(!JSON.stringify(invalid).includes('private-test-secret'))
  h.metadata.set(key, original)
  await h.finish()
  const terminal = await h.action(h.params({ operation: 'getTenantDeletionContext', host: h.ctx.host }))
  assert.equal(terminal.statusCode, 200)
  assert.equal(terminal.body.data.removed, true)
  assert.equal(terminal.body.data.deletion.job.status, 'complete')
  assert.equal(terminal.body.data.deletion.consentRequired, false)
  assert.equal(terminal.body.data.tenantId, undefined)
  assert.equal(terminal.body.data.connectionId, undefined)
  assert.equal(terminal.body.data.revision, undefined)
  for (const secret of ['private-cleanup-session', 'private-cleanup-subject', TOKEN]) assert.ok(!JSON.stringify(terminal).includes(secret))
})

test('a publisher-created job remains unclaimed until explicit customer consent adopts that exact job', async () => {
  const h = await deletionHarness()
  await h.disable()
  const { connectionRevision } = require('../actions/tenant-registry')
  const current = await h.registry.organization(h.ctx.organizationId)
  const existing = await require('../actions/tenant-offboarding').createOffboardingService(h.config, h.dependencies).start({
    imsOrgId: h.ctx.organizationId, tenantId: h.ctx.tenantId, connectionId: h.ctx.connectionId,
    revision: connectionRevision(current, await h.registry.customer(h.ctx.customerId)), idempotencyKey: randomUUID()
  })
  const unclaimed = await h.context()
  assert.equal(unclaimed.deletion.consentRequired, true)
  assert.equal(unclaimed.deletion.job.jobId, existing.jobId)
  await assert.rejects(h.advance(unclaimed), { code: 'OFFBOARDING_SELECTION_CHANGED' })
  const claimed = await h.start()
  assert.equal(claimed.deletion.consentRequired, false)
  assert.equal(claimed.deletion.job.jobId, existing.jobId)
})

test('fresh public administrator registration after Files or Database removal enrolls a new isolated Database connection', async () => {
  for (const database of [false, true]) {
    const h = await deletionHarness()
    if (database) await h.cutover()
    await h.disable()
    const started = await h.start()
    assert.equal((await h.finish()).removed, true)
    const registration = { operation: 'registerTenantConnection', host: h.ctx.host }
    h.isAdmin = false
    assert.equal((await h.action(h.params(registration))).body.error.code, 'WORKFRONT_ADMIN_REQUIRED')
    assert.equal(await h.registry.organization(h.ctx.organizationId), null)
    h.isAdmin = true
    const registered = await h.action(h.params(registration))
    assert.equal(registered.statusCode, 200)
    assert.equal(registered.body.data.registered, true)
    const replacement = await h.registry.findActiveConnection(h.ctx.organizationId)
    assert.notEqual(replacement.tenantId, h.ctx.tenantId)
    assert.notEqual(replacement.connectionId, h.ctx.connectionId)
    const ledger = new TenantUploadStore(h.config, replacement, h.files, h.storageFetch)
    const tracking = (await ledger.read()).data
    assert.deepEqual(tracking.uploads, [])
    assert.deepEqual(tracking.intents, [])
    assert.equal(tracking.migration.phase, 'database')
    const repository = new TenantMetadataRepository(h.client, h.config, replacement, h.registry)
    const authority = await repository.read('controls', 'authority')
    assert.equal(authority.value.migrationId, tracking.migration.id)
    assert.equal(authority.value.verified, true)
    assert.deepEqual(await h.context(), { disabled: false })
    await assert.rejects(h.advance(started), { code: 'OFFBOARDING_SELECTION_CHANGED' })
    assert.ok(h.remoteCalls.every(call =>
      new URL(call.url).pathname.startsWith('/attask/eventsubscription/api/v1/subscriptions')))
  }
})
