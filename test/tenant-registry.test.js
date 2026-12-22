const assert = require('node:assert/strict')
const { test } = require('node:test')
const { TenantRegistry, connectionRevision } = require('../actions/tenant-registry')
const { createOffboardingService } = require('../actions/tenant-offboarding')
const { randomUUID, createHash } = require('node:crypto')
const { SessionStore, TenantSessionStore } = require('../actions/oauth-session/storage')
const { TenantUploadStore } = require('../actions/workfront-proxy/tenant-storage')
const { TenantSubscriptionStore } = require('../actions/tenant-subscriptions')
const { createAction } = require('../actions/workfront-proxy')
const { listCustomers, customerQuery } = require('../actions/publisher-admin/customers')
const { createTenantDeletionService } = require('../actions/tenant-deletion')
const { DeletionStore, receiptBinding, EXECUTION_DRAIN_MS } = require('../actions/tenant-deletion-storage')
const { databaseHarness, initializeAuthority } = require('./helpers/database-workflows')
const { TenantMetadataRepository } = require('../actions/database/repository')

const ORG_A = '000000000000000000000001@AdobeOrg'
const ORG_B = '000000000000000000000002@AdobeOrg'
const config = {
  ownerNamespace: 'synthetic-service-environment', serviceMode: 'multiTenant',
  host: 'legacy.my.workfront.adobe.com', imsOrg: ORG_A, version: '21.0',
  timeout: 100, origins: ['https://localhost:5241']
}
const input = (organizationId = ORG_A, customerId = 'a'.repeat(32)) =>
  ({ organizationId, customerId, host: 'example.my.workfront.adobe.com' })

function storage ({ databaseReady = false } = {}) {
  const records = new Map()
  const calls = []
  let revision = 0
  const hooks = {}
  const database = databaseHarness()
  const files = {
    list: async () => assert.fail('Point registry operations must not use a listing/global index'),
    generatePresignURL: async (key, options) => {
      assert.equal(options.urlType, 'internal')
      return `https://storage.example/${key}?sp=${options.permissions}&sr=b&se=${encodeURIComponent(new Date(Date.now() + 60000).toISOString())}`
    }
  }
  const fetch = async (url, options) => {
    const key = new URL(url).pathname.slice(1)
    calls.push({ key, ...options })
    assert.equal(options.redirect, 'manual')
    assert.equal(options.credentials, 'omit')
    if (hooks.beforeRequest) {
      const result = await hooks.beforeRequest(key, options)
      if (result) return result
    }
    const current = records.get(key)
    if (options.method !== 'PUT') {
      return current ? new Response(current.body, { headers: { etag: current.etag } }) : new Response(null, { status: 404 })
    }
    assert.equal(options.headers['x-ms-blob-type'], 'BlockBlob')
    if ((options.headers['If-None-Match'] === '*' && current) ||
        (options.headers['If-Match'] && options.headers['If-Match'] !== current?.etag)) {
      return new Response(null, { status: 412 })
    }
    const value = { body: options.body, etag: `"${++revision}"` }
    records.set(key, value)
    if (hooks.afterPut) await hooks.afterPut(key, options)
    return new Response(null, { status: 201, headers: { etag: value.etag } })
  }
  const registry = new TenantRegistry(config, files, fetch)
  const activate = registry.activateConnection.bind(registry)
  registry.activateConnection = async (...args) => {
    const connection = await activate(...args)
    if (databaseReady) await initializeAuthority(database.client, config, connection, registry, files, fetch)
    return connection
  }
  return { records, calls, files, fetch, hooks, registry, database, databaseSession: work => work(database.client) }
}

function syntheticSession (connection) {
  return {
    version: 2, state: 'active', expiresAt: Date.now() + 3600000, binding: 'b'.repeat(64), owner: 'c'.repeat(64),
    tenant: Object.fromEntries(['organizationId', 'tenantId', 'connectionId', 'customerId', 'host'].map(key => [key, connection[key]])),
    keyId: 'd'.repeat(16), iv: Buffer.alloc(12).toString('base64'), tag: Buffer.alloc(16).toString('base64'),
    ciphertext: Buffer.from('synthetic-encrypted-grant').toString('base64')
  }
}

function sessionListing (h) {
  h.files.list = async prefix => [...h.records.keys()].filter(key => key.startsWith(prefix)).sort().slice(0, 1000)
}

function lifecycle (h) {
  return createOffboardingService(config, {
    registry: h.registry, registryFiles: h.files, registryFetch: h.fetch, databaseSession: h.databaseSession
  })
}

const sessionJobTarget = job => ({
  imsOrgId: job.imsOrgId, tenantId: job.tenantId, connectionId: job.connectionId, jobId: job.jobId, revision: job.revision
})

test('session write permits survive suspension and prevent scanning until a late acknowledged write has finished', async () => {
  const h = storage({ databaseReady: true })
  const pending = await h.registry.beginConnection(input())
  const connection = await h.registry.activateConnection(ORG_A, pending.connectionId)
  const sessions = new TenantSessionStore(config, h.files, h.fetch)
  const id = 'a'.repeat(64)
  let job
  let intercepted = false
  h.hooks.beforeRequest = async (key, options) => {
    if (!intercepted && key === sessions.key(id) && options.method === 'PUT') {
      intercepted = true
      job = await lifecycle(h).start(await offboardingTarget(h.registry, connection))
      const blocked = await lifecycle(h).drainSessions(sessionJobTarget(job))
      assert.equal(blocked.sessions.state, 'writers_pending')
      assert.equal(blocked.sessions.writersPending, 1)
      assert.equal((await h.registry.organization(ORG_A)).data.offboarding.sessionDrain, undefined)
    }
  }
  const written = await sessions.put(id, syntheticSession(connection), null)
  assert.ok(written)
  assert.deepEqual((await h.registry.organization(ORG_A)).data.sessionWriters, [])
  sessionListing(h)
  const statusTarget = { ...sessionJobTarget(job) }
  delete statusTarget.revision
  const current = await lifecycle(h).get(statusTarget)
  const drained = await lifecycle(h).drainSessions(sessionJobTarget(current))
  assert.equal(drained.sessions.state, 'scanned')
  assert.equal(drained.sessions.revoked, 1)
  const revoked = await sessions.get(id)
  assert.equal(revoked.data.state, 'revoked')
  assert.equal(revoked.data.ciphertext, undefined)
  await assert.rejects(sessions.put(id, syntheticSession(connection), written.etag), { code: 'TENANT_CONNECTION_SUSPENDED' })
  await assert.rejects(sessions.put('f'.repeat(64), syntheticSession(connection), null), { code: 'TENANT_CONNECTION_SUSPENDED' })
})

test('uncertain session writes retain nonexpiring permits and a bounded writer capacity rather than falsely draining', async () => {
  const h = storage({ databaseReady: true })
  const pending = await h.registry.beginConnection(input())
  const connection = await h.registry.activateConnection(ORG_A, pending.connectionId)
  const sessions = new TenantSessionStore(config, h.files, h.fetch)
  h.hooks.afterPut = async key => {
    if (key === sessions.key('a'.repeat(64))) throw new TypeError('Lost session write acknowledgement')
  }
  await assert.rejects(sessions.put('a'.repeat(64), syntheticSession(connection), null), { code: 'SESSION_STORAGE_UNAVAILABLE' })
  assert.equal((await h.registry.organization(ORG_A)).data.sessionWriters.length, 1)
  for (let index = 0; index < 7; index++) await h.registry.claimSessionWrite(connection, String(index).repeat(64))
  await assert.rejects(h.registry.claimSessionWrite(connection, 'e'.repeat(64)), { code: 'SESSION_WRITERS_BUSY' })
  const job = await lifecycle(h).start(await offboardingTarget(h.registry, connection))
  const blocked = await lifecycle(h).drainSessions(sessionJobTarget(job))
  assert.equal(blocked.sessions.state, 'writers_pending')
  assert.equal(blocked.sessions.writersPending, 8)
  const assessed = await lifecycle(h).reconcile(sessionJobTarget(blocked))
  assert.ok(assessed.drain.blockers.includes('SESSION_DRAIN_UNVERIFIED'))
  assert.ok(Buffer.byteLength(h.records.get(h.registry.organizationKey(ORG_A)).body) <= 4096)
  const canonical = await h.registry.organization(ORG_A)
  canonical.data.sessionWriters.forEach(writer => { writer.startedAt = 1 })
  await h.registry.put(h.registry.organizationKey(ORG_A), canonical.data, canonical.etag)
  const status = await lifecycle(h).start(await offboardingTarget(h.registry, connection)).catch(error => {
    assert.equal(error.code, 'OFFBOARDING_ALREADY_STARTED')
    return null
  })
  assert.equal(status, null)
  assert.equal((await h.registry.organization(ORG_A)).data.sessionWriters.length, 8)
  assert.ok(!JSON.stringify(blocked).includes('sessionHash'))
})

test('resumable session traversal covers over 1000 records and revokes only the immutable selected connection', async () => {
  const h = storage({ databaseReady: true })
  const first = await h.registry.beginConnection(input())
  const connection = await h.registry.activateConnection(ORG_A, first.connectionId)
  const other = await h.registry.beginConnection(input(ORG_B, 'b'.repeat(32)))
  await h.registry.activateConnection(ORG_B, other.connectionId)
  const sessions = new SessionStore(h.files, h.fetch, `oauth-session/v2/${h.registry.environment}/`)
  const fixtures = []
  for (let index = 0; index < 1106; index++) {
    const id = createHash('sha256').update('synthetic-session-' + index).digest('hex')
    const selected = index % 5 === 0
    const tenant = selected ? connection : index % 2 ? other : { ...connection, connectionId: 'replacement-connection-identity' }
    const value = { body: JSON.stringify(syntheticSession(tenant)), etag: `"seed-${index}"` }
    const key = sessions.key(id)
    h.records.set(key, value)
    fixtures.push({ key, value, selected })
  }
  const legacyKey = new SessionStore(h.files, h.fetch).key('f'.repeat(64))
  const foreignKey = new SessionStore(h.files, h.fetch, `oauth-session/v2/${'f'.repeat(64)}/`).key('e'.repeat(64))
  h.records.set(legacyKey, { body: 'legacy-untouched', etag: '"legacy"' })
  h.records.set(foreignKey, { body: 'foreign-untouched', etag: '"foreign"' })
  sessionListing(h)
  let job = await lifecycle(h).start(await offboardingTarget(h.registry, connection))
  const originalRevision = job.revision
  for (let step = 0; step < 200 && job.sessions.state !== 'scanned'; step++) {
    const before = job.sessions.scanned
    job = await lifecycle(h).drainSessions(sessionJobTarget(job))
    assert.ok(job.sessions.scanned - before <= 20)
  }
  assert.equal(job.sessions.state, 'scanned')
  assert.equal(job.sessions.scanned, 1106)
  assert.equal(job.sessions.revoked, fixtures.filter(item => item.selected).length)
  for (const fixture of fixtures) {
    if (!fixture.selected) assert.deepEqual(h.records.get(fixture.key), fixture.value)
    else {
      const record = JSON.parse(h.records.get(fixture.key).body)
      assert.equal(record.state, 'revoked')
      assert.equal(record.ciphertext, undefined)
      assert.equal(record.iv, undefined)
      assert.equal(record.tag, undefined)
    }
  }
  assert.equal(h.records.get(legacyKey).body, 'legacy-untouched')
  assert.equal(h.records.get(foreignKey).body, 'foreign-untouched')
  await assert.rejects(lifecycle(h).drainSessions({ ...sessionJobTarget(job), revision: originalRevision }),
    { code: 'OFFBOARDING_SELECTION_CHANGED' })
  const assessed = await lifecycle(h).reconcile(sessionJobTarget(job))
  assert.ok(!assessed.drain.blockers.includes('SESSION_DRAIN_UNVERIFIED'))
  assert.ok(assessed.drain.blockers.includes('SUBSCRIPTION_DRAIN_UNVERIFIED'))
  assert.equal(assessed.drain.readyForRemoval, false)
  assert.ok(!JSON.stringify(job).includes('digits'))
  assert.ok(!JSON.stringify(job).includes('ciphertext'))
})

test('session traversal rejects corrupt listings and recovers revoked records after uncertain progress commits without double counting', async () => {
  const h = storage({ databaseReady: true })
  const pending = await h.registry.beginConnection(input())
  const connection = await h.registry.activateConnection(ORG_A, pending.connectionId)
  const sessions = new SessionStore(h.files, h.fetch, `oauth-session/v2/${h.registry.environment}/`)
  await sessions.put('a'.repeat(64), syntheticSession(connection), null)
  const job = await lifecycle(h).start(await offboardingTarget(h.registry, connection))
  h.files.list = async () => [sessions.prefix + 'unexpected.json']
  await assert.rejects(lifecycle(h).drainSessions(sessionJobTarget(job)), { code: 'SESSION_DRAIN_INCONSISTENT' })
  await assert.rejects(lifecycle(h).drainSessions({ ...sessionJobTarget(job), prefix: 'other' }), { code: 'INVALID_INPUT' })
  assert.equal((await h.registry.organization(ORG_A)).data.offboarding.sessionDrain, undefined)
  sessionListing(h)
  h.hooks.beforeRequest = async (key, options) => {
    if (key === h.registry.organizationKey(ORG_A) && options.method === 'PUT' && JSON.parse(options.body).offboarding?.sessionDrain) {
      throw new TypeError('Interrupted before progress commit')
    }
  }
  await assert.rejects(lifecycle(h).drainSessions(sessionJobTarget(job)), { code: 'TENANT_REGISTRY_UNAVAILABLE' })
  assert.equal((await sessions.get('a'.repeat(64))).data.state, 'revoked')
  delete h.hooks.beforeRequest
  h.hooks.afterPut = async (key, options) => {
    if (key === h.registry.organizationKey(ORG_A) && JSON.parse(options.body).offboarding?.sessionDrain) {
      throw new TypeError('Lost progress acknowledgement')
    }
  }
  await assert.rejects(lifecycle(h).drainSessions(sessionJobTarget(job)), { code: 'TENANT_REGISTRY_UNAVAILABLE' })
  const target = sessionJobTarget(job)
  delete target.revision
  const recovered = await lifecycle(h).get(target)
  assert.equal(recovered.sessions.state, 'scanned')
  assert.equal(recovered.sessions.revoked, 1)
  assert.equal(recovered.sessions.scanned, 1)
})

test('persists a reserved immutable identity and activates only after its matching customer claim', async () => {
  const h = storage()
  const reserved = await h.registry.beginConnection(input())
  assert.equal(reserved.state, 'pending')
  assert.equal(await h.registry.findActiveConnection(ORG_A), null)
  const secondInstance = new TenantRegistry(config, h.files, h.fetch)
  const repeated = await secondInstance.beginConnection(input())
  assert.equal(repeated.connectionId, reserved.connectionId)
  assert.equal(repeated.tenantId, reserved.tenantId)
  const active = await secondInstance.activateConnection(ORG_A, reserved.connectionId)
  assert.equal(active.state, 'active')
  assert.deepEqual(await h.registry.findActiveConnection(ORG_A), active)
  assert.equal((await h.registry.activateConnection(ORG_A, reserved.connectionId)).connectionId, reserved.connectionId)
  assert.equal(h.records.size, 2)
  assert.ok(h.calls.every(call => !call.key.includes('workfront-proxy/control/uploads.json')))
})

test('concurrent setup retains one identity and a customer cannot be activated by two organizations', async () => {
  const h = storage()
  const results = await Promise.allSettled([h.registry.beginConnection(input()), h.registry.beginConnection(input())])
  const successes = results.filter(result => result.status === 'fulfilled').map(result => result.value)
  assert.ok(successes.length >= 1)
  assert.equal(new Set(successes.map(record => record.connectionId)).size, 1)
  for (const result of results.filter(result => result.status === 'rejected')) {
    assert.equal(result.reason.code, 'TENANT_REGISTRY_BUSY')
  }
  const first = await h.registry.beginConnection(input())
  const other = await h.registry.beginConnection(input(ORG_B))
  const activated = await Promise.allSettled([
    h.registry.activateConnection(ORG_A, first.connectionId),
    h.registry.activateConnection(ORG_B, other.connectionId)
  ])
  assert.equal(activated.filter(result => result.status === 'fulfilled').length, 1)
  const winner = activated.find(result => result.status === 'fulfilled').value
  const loser = winner.organizationId === ORG_A ? other : first
  await assert.rejects(h.registry.activateConnection(loser.organizationId, loser.connectionId),
    { code: 'WORKFRONT_CUSTOMER_ALREADY_CONNECTED' })
  assert.equal(await h.registry.findActiveConnection(loser.organizationId), null)
})

test('explicitly reconciles a lost claim acknowledgement without replaying or changing the reserved identity', async () => {
  const h = storage()
  const reserved = await h.registry.beginConnection(input())
  let lost = false
  h.hooks.afterPut = async key => {
    if (!lost && key.includes('/customers/')) {
      lost = true
      throw new TypeError('Synthetic connection lost after commit')
    }
  }
  await assert.rejects(h.registry.activateConnection(ORG_A, reserved.connectionId),
    { code: 'TENANT_REGISTRY_UNAVAILABLE', reconciliationRequired: true })
  assert.equal(await h.registry.findActiveConnection(ORG_A), null)
  assert.equal(h.calls.filter(call => call.method === 'PUT' && call.key.includes('/customers/')).length, 1)
  const recovered = await new TenantRegistry(config, h.files, h.fetch).activateConnection(ORG_A, reserved.connectionId)
  assert.equal(recovered.connectionId, reserved.connectionId)
  assert.equal(h.calls.filter(call => call.method === 'PUT' && call.key.includes('/customers/')).length, 1)
})

test('lost reservation or activation acknowledgements reconcile durable state without creating new identities', async () => {
  for (const phase of ['pending', 'active']) {
    const h = storage()
    const reserved = phase === 'active' ? await h.registry.beginConnection(input()) : null
    let lost = false
    h.hooks.afterPut = async (key, options) => {
      if (!lost && key.includes('/organizations/') && JSON.parse(options.body).state === phase) {
        lost = true
        throw new TypeError('Synthetic acknowledgement lost')
      }
    }
    await assert.rejects(phase === 'pending' ? h.registry.beginConnection(input())
      : h.registry.activateConnection(ORG_A, reserved.connectionId),
    { code: 'TENANT_REGISTRY_UNAVAILABLE', reconciliationRequired: true })
    const durable = (await h.registry.organization(ORG_A)).data
    const writes = h.calls.filter(call => call.method === 'PUT').length
    const reconciled = phase === 'pending' ? await h.registry.beginConnection(input())
      : await h.registry.activateConnection(ORG_A, reserved.connectionId)
    assert.equal(reconciled.connectionId, durable.connectionId)
    assert.equal(reconciled.tenantId, durable.tenantId)
    assert.equal(h.calls.filter(call => call.method === 'PUT').length, writes)
    assert.equal((await h.registry.activateConnection(ORG_A, durable.connectionId)).state, 'active')
  }
})

test('suspension wins a concurrent activation and retains claims instead of enabling setup replay', async () => {
  const h = storage()
  const reserved = await h.registry.beginConnection(input())
  let release
  let claimed
  const paused = new Promise(resolve => { release = resolve })
  const ready = new Promise(resolve => { claimed = resolve })
  h.hooks.afterPut = async key => {
    if (key.includes('/customers/')) {
      claimed()
      await paused
    }
  }
  const activating = h.registry.activateConnection(ORG_A, reserved.connectionId)
  await ready
  const suspended = await h.registry.suspendConnection(ORG_A, reserved.connectionId)
  release()
  await assert.rejects(activating, { code: 'TENANT_REGISTRY_BUSY' })
  assert.equal(suspended.state, 'suspended')
  await assert.rejects(h.registry.activateConnection(ORG_A, reserved.connectionId), { code: 'TENANT_CONNECTION_SUSPENDED' })
  await assert.rejects(h.registry.findActiveConnection(ORG_A), { code: 'TENANT_CONNECTION_SUSPENDED' })
  assert.equal(h.records.size, 2)
})

test('cannot repoint an existing connection or write secrets and caller-supplied identities', async () => {
  const h = storage()
  const reserved = await h.registry.beginConnection(input())
  await h.registry.activateConnection(ORG_A, reserved.connectionId)
  for (const changed of [{ ...input(), customerId: 'b'.repeat(32) }, { ...input(), host: 'another.my.workfront.com' }]) {
    await assert.rejects(h.registry.beginConnection(changed), { code: 'TENANT_CONNECTION_REPLACEMENT_REQUIRED' })
  }
  for (const fields of [{ accessToken: 'synthetic-token' }, { connectionId: reserved.connectionId }, { tenantId: reserved.tenantId }]) {
    await assert.rejects(h.registry.beginConnection({ ...input(), ...fields }), { code: 'INVALID_INPUT' })
  }
  for (const host of ['localhost', '127.0.0.1', 'https://example.my.workfront.com', 'example.my.workfront.com.evil.example']) {
    await assert.rejects(h.registry.beginConnection({ ...input(), host }), { code: 'INVALID_INPUT' })
  }
  await assert.rejects(h.registry.suspendConnection(ORG_A, 'different-connection-identity'), { code: 'TENANT_CONNECTION_CHANGED' })
  assert.equal((await h.registry.findActiveConnection(ORG_A)).connectionId, reserved.connectionId)
  assert.ok(!JSON.stringify([...h.records.values()]).includes('synthetic-token'))
})

test('corrupt, missing or foreign claims and unavailable storage never become an active or missing connection', async () => {
  const h = storage()
  const reserved = await h.registry.beginConnection(input())
  await h.registry.activateConnection(ORG_A, reserved.connectionId)
  const key = h.registry.customerKey(reserved.customerId)
  const claim = h.records.get(key)
  for (const body of [
    '{',
    JSON.stringify({ ...JSON.parse(claim.body), organizationId: ORG_B }),
    JSON.stringify({ ...JSON.parse(claim.body), accessToken: 'synthetic-token' }),
    JSON.stringify({ ...JSON.parse(claim.body), environment: 'f'.repeat(64) }),
    JSON.stringify({ ...JSON.parse(claim.body), host: 'another.my.workfront.com' }),
    'x'.repeat(5000)
  ]) {
    h.records.set(key, { ...claim, body })
    await assert.rejects(h.registry.findActiveConnection(ORG_A), { code: 'TENANT_REGISTRY_INVALID' })
  }
  h.records.delete(key)
  await assert.rejects(h.registry.findActiveConnection(ORG_A), { code: 'TENANT_REGISTRY_INVALID' })
  h.hooks.beforeRequest = async () => new Response(null, { status: 503 })
  await assert.rejects(h.registry.findActiveConnection(ORG_A),
    { code: 'TENANT_REGISTRY_UNAVAILABLE', reconciliationRequired: false })
})

test('isolates service environments and supports more than fifty independent organizations without listing', async () => {
  const h = storage()
  for (let index = 1; index <= 60; index++) {
    const organizationId = `${index.toString(16).padStart(24, '0')}@AdobeOrg`
    const customerId = index.toString(16).padStart(32, '0')
    const reserved = await h.registry.beginConnection(input(organizationId, customerId))
    await h.registry.activateConnection(organizationId, reserved.connectionId)
  }
  assert.equal(h.records.size, 120)
  assert.notEqual(await h.registry.findActiveConnection(ORG_A), null)
  assert.equal(await new TenantRegistry({ ...config, ownerNamespace: 'another-environment' }, h.files, h.fetch)
    .findActiveConnection(ORG_A), null)
  assert.ok(h.calls.every(call => Buffer.byteLength(call.body ?? '') <= 4096))
})

function listing (h, options = {}) {
  const calls = []
  const container = {
    getBlobClient: name => ({
      download: async (offset, count, { abortSignal }) => {
        assert.equal(abortSignal.aborted, false)
        const record = h.records.get(name)
        if (!record) throw Object.assign(new Error('Removed session'), { statusCode: 404 })
        return { readableStreamBody: require('node:stream').Readable.from([Buffer.from(record.body)]) }
      }
    }),
    listBlobsFlat: ({ prefix, abortSignal }) => ({
      byPage: ({ maxPageSize, continuationToken }) => ({
        next: async () => {
          assert.equal(abortSignal.aborted, false)
          calls.push({ prefix, maxPageSize, continuationToken })
          if (prefix.startsWith('oauth-session/') && options.failSessions?.()) throw new Error('Private session storage error')
          if (options.fail?.()) throw new Error('SDK error with private storage credentials')
          const names = [...h.records.keys()].filter(name => name.startsWith(prefix)).sort()
          const offset = continuationToken ? Number(continuationToken.slice('private-provider-marker-'.length)) : 0
          const end = offset + maxPageSize
          return { value: {
            segment: { blobItems: names.slice(offset, end).map(name => ({ name })) },
            continuationToken: end < names.length ? `private-provider-marker-${end}` : undefined
          } }
        }
      })
    })
  }
  const dependencies = { container, registry: h.registry, runtimeAuth: 'private-runtime-credential', ...options.dependencies }
  const read = query => listCustomers({ ...config, environment: 'Stage' }, customerQuery(query ?? {}), dependencies)
  return { read, calls, dependencies }
}

test('paged listing exhausts more than 1000 pre-existing canonical connections and includes new, suspended and incomplete registrations', async () => {
  const h = storage()
  for (let index = 1; index <= 1105; index++) {
    const record = {
      version: 1, environment: h.registry.environment,
      organizationId: `${index.toString(16).padStart(24, '0')}@AdobeOrg`,
      tenantId: `tenant_${String(index).padStart(16, '0')}`,
      connectionId: `connection_${String(index).padStart(16, '0')}`,
      customerId: index.toString(16).padStart(32, '0'), host: 'registered.my.workfront.com',
      state: ['active', 'suspended', 'pending'][index % 3]
    }
    h.records.set(h.registry.organizationKey(record.organizationId), { body: JSON.stringify(record), etag: `"org-${index}"` })
    if (record.state !== 'pending') {
      const { state, ...claim } = record
      h.records.set(h.registry.customerKey(record.customerId), { body: JSON.stringify(claim), etag: `"claim-${index}"` })
    }
  }
  const fresh = await h.registry.beginConnection(input('ffffffffffffffffffffffff@AdobeOrg', 'f'.repeat(32)))
  await h.registry.activateConnection(fresh.organizationId, fresh.connectionId)
  const listed = listing(h)
  const rows = []
  let cursor
  do {
    const page = await listed.read({ limit: '37', ...(cursor ? { cursor } : {}) })
    assert.equal(page.environment, 'Stage')
    assert.ok(page.customers.length <= 37)
    rows.push(...page.customers)
    cursor = page.nextCursor
    if (cursor) {
      assert.ok(!cursor.includes('private-provider-marker'))
      assert.ok(!Buffer.from(cursor, 'base64url').toString().includes('private-provider-marker'))
    }
  } while (cursor)
  assert.equal(rows.length, 1106)
  assert.equal(new Set(rows.map(row => row.connectionId)).size, 1106)
  assert.ok(rows.some(row => row.connectionId === fresh.connectionId))
  assert.deepEqual(new Set(rows.map(row => row.connectionStatus)), new Set(['active', 'suspended', 'pending']))
  const registryPages = listed.calls.filter(call => call.prefix === `${h.registry.prefix}organizations/`)
  assert.ok(registryPages.length > 29)
  assert.ok(registryPages.slice(1).every(call => call.continuationToken))
  assert.ok(registryPages.every(call => call.maxPageSize === 37))
  assert.ok(rows.every(row => !Object.hasOwn(row, 'imsOrgName') && row.offboarding === null && /^[a-f0-9]{64}$/.test(row.revision)))
  assert.deepEqual(Object.keys(rows[0]).sort(), [
    'tenantId', 'connectionId', 'imsOrgId', 'workfrontCustomerId', 'workfrontHost',
    'connectionStatus', 'revision', 'offboarding', 'deletion', 'existingSessions'
  ].sort())
  for (const secret of ['private-runtime-credential', 'private-provider-marker', 'tenant-registry/', 'etag']) {
    assert.ok(!JSON.stringify(rows).includes(secret))
  }
})

test('publisher listing reads current background deletion phases, deadlines and overdue state without exposing authority or mutating records', async () => {
  const h = storage({ databaseReady: true })
  let now = Date.now()
  const pending = await h.registry.beginConnection(input())
  const active = await h.registry.activateConnection(ORG_A, pending.connectionId)
  await h.registry.suspendConnection(ORG_A, active.connectionId)
  const service = createTenantDeletionService(config, h.registry, {
    files: h.files, registryFetch: h.fetch, databaseSession: h.databaseSession, now: () => now
  })
  const context = await service.context(active, true)
  let accepted = await service.start(active, {
    tenantId: active.tenantId, connectionId: active.connectionId, confirmedHost: active.host, consent: true,
    revision: context.revision, idempotencyKey: randomUUID()
  })
  accepted = await service.schedule(active, {
    tenantId: active.tenantId, connectionId: active.connectionId, jobId: accepted.deletion.job.jobId, revision: accepted.revision
  }, 'private-cleanup-authority', 'a'.repeat(64))
  const listed = listing(h, { dependencies: { now: () => now } })
  const first = (await listed.read()).customers[0]
  assert.equal(first.deletion.automatic, true)
  assert.equal(first.deletion.jobId, accepted.deletion.job.jobId)
  assert.equal(first.deletion.phase, 'draining_work')
  assert.equal(first.deletion.overdue, false)
  assert.equal(first.deletion.resumeAfter, null)
  const current = await h.registry.organization(ORG_A)
  await h.registry.put(h.registry.organizationKey(ORG_A), {
    ...current.data, offboarding: { ...current.data.offboarding, erasureFencedAt: now }
  }, current.etag)
  const journal = new DeletionStore(h.registry)
  const saved = await journal.read(ORG_A)
  await journal.save({ ...saved.data, phase: 'fencing', blockers: ['EXECUTIONS_DRAINING'] }, saved.etag)
  const before = new Map(h.records)
  const paused = (await listed.read()).customers[0]
  assert.equal(paused.offboarding.phase, 'draining_work')
  assert.equal(paused.deletion.phase, 'fencing')
  assert.equal(paused.deletion.status, 'blocked')
  assert.equal(paused.deletion.resumeAfter, new Date(now + EXECUTION_DRAIN_MS).toISOString())
  assert.deepEqual(h.records, before)
  for (const secret of ['private-cleanup-authority', 'ciphertext', 'requestKeyHash', 'bindingDigest']) {
    assert.ok(!JSON.stringify(paused).includes(secret))
  }
  now += 86400000
  assert.equal((await listed.read()).customers[0].deletion.overdue, true)
  for (const update of [
    { connection: { ...saved.data.connection, tenantId: 'foreign-tenant-identity' } },
    { jobId: randomUUID() }
  ]) {
    const stored = h.records.get(journal.key(ORG_A))
    h.records.set(journal.key(ORG_A), { ...stored, body: JSON.stringify({ ...saved.data, ...update }) })
    await assert.rejects(listed.read(), { code: 'CUSTOMER_LIST_INCONSISTENT' })
  }
})

test('completed removal drops the old customer row and its retained receipt cannot mark a new registration as deleting', async () => {
  const h = storage()
  const pending = await h.registry.beginConnection(input())
  const active = await h.registry.activateConnection(ORG_A, pending.connectionId)
  const completedAt = Date.now()
  await new DeletionStore(h.registry).save({
    version: 1, environment: h.registry.environment, organizationId: ORG_A,
    host: active.host, bindingDigest: receiptBinding(h.registry.environment, active),
    jobId: randomUUID(), phase: 'completed', completedAt, expiresAt: completedAt + 30 * 86400000
  })
  h.records.delete(h.registry.organizationKey(ORG_A))
  h.records.delete(h.registry.customerKey(active.customerId))
  const listed = listing(h)
  assert.deepEqual((await listed.read()).customers, [])
  const replacement = await h.registry.beginConnection(input())
  await h.registry.activateConnection(ORG_A, replacement.connectionId)
  const row = (await listed.read()).customers[0]
  assert.notEqual(row.connectionId, active.connectionId)
  assert.equal(row.connectionStatus, 'active')
  assert.equal(row.offboarding, null)
  assert.equal(row.deletion, null)
})

test('customer listing counts unexpired stored sessions, not unique users, and isolates full connection bindings', async () => {
  const h = storage()
  const first = await h.registry.beginConnection(input())
  const second = await h.registry.beginConnection(input(ORG_B, 'b'.repeat(32)))
  const sessions = new SessionStore(h.files, h.fetch, `oauth-session/v2/${h.registry.environment}/`)
  const active = syntheticSession(first)
  const { iv, tag, ciphertext, ...metadata } = active
  const records = [
    active, active, { ...metadata, state: 'refreshing', refreshDeadline: Date.now() + 60000 },
    { ...active, expiresAt: Date.now() - 1 }, { ...metadata, state: 'revoked' },
    { ...metadata, state: 'refreshing', refreshDeadline: Date.now() - 1 },
    { ...active, tenant: { ...active.tenant, connectionId: 'previous-connection-identity' } },
    { ...active, tenant: { ...active.tenant, host: 'different.my.workfront.com' } },
    syntheticSession(second)
  ]
  for (let index = 0; index < records.length; index++) {
    await sessions.put(index.toString(16).padStart(64, '0'), records[index], null)
  }
  const writes = h.calls.filter(call => call.method === 'PUT').length
  const page = await listing(h).read()
  assert.deepEqual(page.customers.find(row => row.imsOrgId === ORG_A).existingSessions, { count: 3, state: 'complete' })
  assert.deepEqual(page.customers.find(row => row.imsOrgId === ORG_B).existingSessions, { count: 1, state: 'complete' })
  assert.equal(h.calls.filter(call => call.method === 'PUT').length, writes)
  for (const secret of [active.owner, active.binding, active.ciphertext, 'oauth-session/', 'imsOrgName']) {
    assert.ok(!JSON.stringify(page).includes(secret))
  }
})

test('bounded session counts are visibly partial and session storage failures never report zero or hide customers', async () => {
  const h = storage()
  const connection = await h.registry.beginConnection(input())
  const sessions = new SessionStore(h.files, h.fetch, `oauth-session/v2/${h.registry.environment}/`)
  const record = syntheticSession(connection)
  for (let index = 0; index < 251; index++) await sessions.put(index.toString(16).padStart(64, '0'), record, null)
  assert.deepEqual((await listing(h).read()).customers[0].existingSessions, { count: 250, state: 'partial' })
  const listed = listing(h, { failSessions: () => true })
  const failed = await listed.read()
  assert.equal(failed.customers.length, 1)
  assert.deepEqual(failed.customers[0].existingSessions, { count: null, state: 'unavailable' })
  const key = sessions.key('0'.repeat(64))
  h.records.set(key, { ...h.records.get(key), body: '{"private-corrupt-token":true}' })
  const corrupt = await listing(h).read()
  assert.deepEqual(corrupt.customers[0].existingSessions, { count: null, state: 'unavailable' })
  assert.ok(!JSON.stringify(corrupt).includes('private-corrupt-token'))
})

test('listing is read-only, canonical revisions change on suspension, and inconsistent ownership remains visibly degraded', async () => {
  const h = storage()
  const reserved = await h.registry.beginConnection(input())
  await h.registry.activateConnection(ORG_A, reserved.connectionId)
  const listed = listing(h)
  const initial = (await listed.read()).customers[0]
  const writes = h.calls.filter(call => call.method === 'PUT').length
  assert.equal(initial.connectionStatus, 'active')
  h.records.delete(h.registry.customerKey(reserved.customerId))
  const degraded = (await listed.read()).customers[0]
  assert.equal(degraded.connectionStatus, 'degraded')
  assert.notEqual(degraded.revision, initial.revision)
  assert.equal(h.calls.filter(call => call.method === 'PUT').length, writes)
  await h.registry.suspendConnection(ORG_A, reserved.connectionId)
  const suspended = (await listed.read()).customers[0]
  assert.equal(suspended.connectionStatus, 'suspended')
  assert.notEqual(suspended.revision, degraded.revision)
  assert.equal(suspended.connectionId, initial.connectionId)
})

test('continuation failures never report an empty list and encrypted cursors reject tampering, expiry, environment and page-size changes', async () => {
  const h = storage()
  for (const organization of [ORG_A, ORG_B]) await h.registry.beginConnection(input(organization))
  let failed = false
  let clock = Date.now()
  const listed = listing(h, { fail: () => failed, dependencies: { now: () => clock } })
  const first = await listed.read({ limit: '1' })
  assert.ok(first.nextCursor)
  const reads = h.calls.length
  failed = true
  await assert.rejects(listed.read({ limit: '1', cursor: first.nextCursor }), { code: 'CUSTOMER_LIST_UNAVAILABLE' })
  assert.equal(h.calls.length, reads)
  failed = false
  assert.equal((await listed.read({ limit: '1', cursor: first.nextCursor })).customers.length, 1)
  const tampered = Buffer.from(first.nextCursor, 'base64url')
  tampered[15] ^= 1
  for (const query of [
    { limit: '2', cursor: first.nextCursor },
    { limit: '1', cursor: tampered.toString('base64url') },
    { cursor: '../../another-prefix' },
    { limit: '1000' }
  ]) await assert.rejects(async () => listed.read(query), error => error.status === 400)
  const other = new TenantRegistry({ ...config, ownerNamespace: 'other-environment' }, h.files, h.fetch)
  await assert.rejects(listCustomers({ ...config, ownerNamespace: 'other-environment', environment: 'Other' },
    { limit: 1, cursor: first.nextCursor }, { ...listed.dependencies, registry: other }), { code: 'INVALID_CUSTOMER_CURSOR' })
  assert.deepEqual((await listCustomers({ ...config, ownerNamespace: 'other-environment', environment: 'Other' },
    { limit: 1 }, { ...listed.dependencies, registry: other })).customers, [])
  clock += 16 * 60 * 1000
  const before = listed.calls.length
  await assert.rejects(listed.read({ limit: '1', cursor: first.nextCursor }), { code: 'INVALID_CUSTOMER_CURSOR' })
  assert.equal(listed.calls.length, before)
})

test('malformed or disappeared canonical rows and invalid provider pages fail explicitly instead of disappearing', async () => {
  const h = storage()
  const reserved = await h.registry.beginConnection(input())
  const key = h.registry.organizationKey(ORG_A)
  const original = h.records.get(key)
  const listed = listing(h)
  h.records.set(key, { ...original, body: JSON.stringify({ ...reserved, privateToken: 'must-not-leak' }) })
  await assert.rejects(listed.read(), { code: 'TENANT_REGISTRY_INVALID' })
  h.records.set(key, original)
  const rawRead = h.registry.read.bind(h.registry)
  h.registry.read = async () => null
  await assert.rejects(listed.read(), { code: 'CUSTOMER_LIST_INCONSISTENT' })
  h.registry.read = rawRead
  for (const page of [
    { segment: { blobItems: [{ name: 'other-environment/private.json' }] } },
    { segment: { blobItems: [{ name: key }, { name: key }] } },
    { segment: { blobItems: [] }, continuationToken: false }
  ]) {
    const container = { listBlobsFlat: () => ({ byPage: () => ({ next: async () => ({ value: page }) }) }) }
    await assert.rejects(listCustomers({ ...config, environment: 'Stage' }, { limit: 25 },
      { ...listed.dependencies, container }), { code: 'CUSTOMER_LIST_INCONSISTENT' })
  }
})

test('empty provider pages preserve continuation rather than claiming the registry is empty', async () => {
  const h = storage()
  await h.registry.beginConnection(input())
  const key = h.registry.organizationKey(ORG_A)
  const seen = []
  const container = {
    listBlobsFlat: ({ prefix }) => ({
      byPage: ({ continuationToken }) => ({
        next: async () => {
          if (prefix.startsWith('oauth-session/')) return { value: { segment: { blobItems: [] } } }
          seen.push(continuationToken)
          return { value: continuationToken
            ? { segment: { blobItems: [{ name: key }] } }
            : { segment: { blobItems: [] }, continuationToken: 'empty-provider-page' } }
        }
      })
    })
  }
  const listed = listing(h, { dependencies: { container } })
  const first = await listed.read()
  assert.deepEqual(first.customers, [])
  assert.ok(first.nextCursor)
  assert.equal((await listed.read({ cursor: first.nextCursor })).customers.length, 1)
  assert.deepEqual(seen, [undefined, 'empty-provider-page'])
})

test('native Azure SDK contract honors page size and continuation across real HTTP responses', async t => {
  const { createServer } = require('node:http')
  const { ContainerClient, AnonymousCredential } = require('@azure/storage-blob')
  const h = storage()
  await h.registry.beginConnection(input())
  await h.registry.beginConnection(input(ORG_B))
  const names = [...h.records.keys()].sort()
  const connection = (await h.registry.organization(ORG_A)).data
  const sessions = new SessionStore(h.files, h.fetch, `oauth-session/v2/${h.registry.environment}/`)
  const sessionName = sessions.key('0'.repeat(64))
  h.records.set(sessionName, { body: JSON.stringify(syntheticSession(connection)), etag: '"session"' })
  const queries = []
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    if (url.pathname === '/private/' + sessionName) {
      const record = h.records.get(sessionName)
      response.writeHead(200, { 'Content-Type': 'application/json', 'x-ms-version': '2025-11-05',
        'Content-Length': Buffer.byteLength(record.body), Etag: record.etag })
      response.end(record.body)
      return
    }
    queries.push(url.searchParams)
    const second = url.searchParams.has('marker')
    const sessionPage = url.searchParams.get('prefix') === sessions.prefix
    response.writeHead(200, { 'Content-Type': 'application/xml', 'x-ms-version': '2025-11-05' })
    response.end(`<?xml version="1.0" encoding="utf-8"?>
      <EnumerationResults><Blobs><Blob><Name>${sessionPage ? sessionName : names[second ? 1 : 0]}</Name><Properties>
      <Last-Modified>Wed, 16 Dec 2026 00:00:00 GMT</Last-Modified><Etag>"synthetic"</Etag>
      <Content-Length>512</Content-Length><Content-Type>application/json</Content-Type><BlobType>BlockBlob</BlobType>
      </Properties></Blob></Blobs><NextMarker>${sessionPage || second ? '' : 'private-azure-marker'}</NextMarker></EnumerationResults>`)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const container = new ContainerClient(`http://127.0.0.1:${server.address().port}/private`, new AnonymousCredential(), {
    allowInsecureConnection: true, retryOptions: { maxTries: 1 }
  })
  const listed = listing(h, { dependencies: { container } })
  const first = await listed.read({ limit: '1' })
  assert.equal(first.customers.length, 1)
  assert.ok(first.nextCursor)
  const second = await listed.read({ limit: '1', cursor: first.nextCursor })
  assert.equal(second.customers.length, 1)
  assert.equal(second.nextCursor, null)
  assert.notEqual(first.customers[0].connectionId, second.customers[0].connectionId)
  const rows = [...first.customers, ...second.customers]
  assert.deepEqual(rows.find(row => row.imsOrgId === ORG_A).existingSessions, { count: 1, state: 'complete' })
  assert.deepEqual(rows.find(row => row.imsOrgId === ORG_B).existingSessions, { count: 0, state: 'complete' })
  const registryQueries = queries.filter(query => query.get('prefix') === `${h.registry.prefix}organizations/`)
  assert.deepEqual(registryQueries.map(query => query.get('maxresults')), ['1', '1'])
  assert.deepEqual(registryQueries.map(query => query.get('marker')), [null, 'private-azure-marker'])
})

async function offboardingTarget (registry, connection) {
  const current = await registry.organization(connection.organizationId)
  const claim = await registry.customer(connection.customerId)
  return {
    imsOrgId: connection.organizationId, tenantId: connection.tenantId, connectionId: connection.connectionId,
    revision: connectionRevision(current, claim), idempotencyKey: randomUUID()
  }
}

async function disableTarget (registry, connection) {
  const target = await offboardingTarget(registry, connection)
  delete target.idempotencyKey
  return target
}

test('publisher disabling retains all integration records and claims, blocks session writes and setup replay, and does not start offboarding', async () => {
  const h = storage()
  const pending = await h.registry.beginConnection(input())
  const active = await h.registry.activateConnection(ORG_A, pending.connectionId)
  await h.registry.beginConnection(input(ORG_B, 'b'.repeat(32)))
  const sessions = new TenantSessionStore(config, h.files, h.fetch)
  const sessionId = 'a'.repeat(64)
  await sessions.put(sessionId, syntheticSession(active), null)
  const before = new Map(h.records)
  const service = createOffboardingService(config, { registry: h.registry,
    databaseSession: () => assert.fail('Disabling must not fence Database authority or begin erasure') })
  const result = await service.disable(await disableTarget(h.registry, active))
  assert.equal(result.connectionStatus, 'suspended')
  const current = await h.registry.organization(ORG_A)
  assert.deepEqual(current.data, { ...JSON.parse(before.get(h.registry.organizationKey(ORG_A)).body), state: 'suspended' })
  assert.equal(current.data.offboarding, undefined)
  for (const [key, record] of before) {
    if (key !== h.registry.organizationKey(ORG_A)) assert.deepEqual(h.records.get(key), record)
  }
  assert.equal(h.records.size, before.size)
  await assert.rejects(h.registry.findActiveConnection(ORG_A), { code: 'TENANT_CONNECTION_SUSPENDED' })
  await assert.rejects(h.registry.assertActiveConnection(active), { code: 'TENANT_CONNECTION_SUSPENDED' })
  await assert.rejects(h.registry.beginConnection(input()), { code: 'TENANT_CONNECTION_SUSPENDED' })
  await assert.rejects(h.registry.activateConnection(ORG_A, active.connectionId), { code: 'TENANT_CONNECTION_SUSPENDED' })
  await assert.rejects(sessions.put(sessionId, syntheticSession(active), null), { code: 'TENANT_CONNECTION_SUSPENDED' })
  assert.ok((await h.registry.customer(active.customerId)).data)
  const puts = h.calls.filter(call => call.method === 'PUT').length
  await service.disable(await disableTarget(h.registry, active))
  assert.equal(h.calls.filter(call => call.method === 'PUT').length, puts)
})

test('publisher enabling restores the same retained connection without touching other data or issuing customer setup', async () => {
  const h = storage()
  const pending = await h.registry.beginConnection(input())
  const active = await h.registry.activateConnection(ORG_A, pending.connectionId)
  await h.registry.beginConnection(input(ORG_B, 'b'.repeat(32)))
  const sessions = new TenantSessionStore(config, h.files, h.fetch)
  await sessions.put('a'.repeat(64), syntheticSession(active), null)
  const service = lifecycle(h)
  await service.disable(await disableTarget(h.registry, active))
  const before = new Map(h.records)
  const result = await service.enable(await disableTarget(h.registry, active))
  assert.equal(result.connectionStatus, 'active')
  assert.deepEqual(await h.registry.findActiveConnection(ORG_A),
    { ...JSON.parse(before.get(h.registry.organizationKey(ORG_A)).body), state: 'active' })
  assert.equal(result.revision, (await disableTarget(h.registry, active)).revision)
  assert.equal((await h.registry.beginConnection(input())).connectionId, active.connectionId)
  for (const [key, record] of before) {
    if (key !== h.registry.organizationKey(ORG_A)) assert.deepEqual(h.records.get(key), record)
  }
  assert.equal(h.records.size, before.size)
  const puts = h.calls.filter(call => call.method === 'PUT').length
  await service.enable(await disableTarget(h.registry, active))
  assert.equal(h.calls.filter(call => call.method === 'PUT').length, puts)
})

test('enabling rejects incomplete bindings, stale selections and deletion jobs and cannot win a concurrent offboarding start', async () => {
  const h = storage({ databaseReady: true })
  const pending = await h.registry.beginConnection(input())
  const service = lifecycle(h)
  await assert.rejects(service.enable(await disableTarget(h.registry, pending)), { code: 'CUSTOMER_ENABLE_BLOCKED' })
  const active = await h.registry.activateConnection(ORG_A, pending.connectionId)
  await service.disable(await disableTarget(h.registry, active))
  const target = await disableTarget(h.registry, active)
  for (const patch of [{ revision: 'f'.repeat(64) }, { tenantId: 'foreign_tenant_123' }]) {
    await assert.rejects(service.enable({ ...target, ...patch }), { code: 'OFFBOARDING_SELECTION_CHANGED' })
  }
  for (const patch of [{ jobId: randomUUID() }, { state: 'active' }, { revision: null }]) {
    await assert.rejects(service.enable({ ...target, ...patch }), { code: 'INVALID_INPUT' })
  }
  const claimKey = h.registry.customerKey(active.customerId)
  const claim = h.records.get(claimKey)
  h.records.delete(claimKey)
  await assert.rejects(service.enable(await disableTarget(h.registry, active)), { code: 'CUSTOMER_ENABLE_BLOCKED' })
  h.records.set(claimKey, claim)
  let raced = false
  h.hooks.beforeRequest = async (key, options) => {
    if (!raced && key === h.registry.organizationKey(ORG_A) && options.method === 'PUT') {
      raced = true
      await service.start(await offboardingTarget(h.registry, active))
    }
  }
  await assert.rejects(service.enable(target), { code: 'OFFBOARDING_SELECTION_CHANGED' })
  const before = new Map(h.records)
  await assert.rejects(service.enable(await disableTarget(h.registry, active)), { code: 'CUSTOMER_ENABLE_BLOCKED' })
  assert.deepEqual(h.records, before)
  assert.equal((await h.registry.organization(ORG_A)).data.state, 'suspended')
})

test('lost enable acknowledgement remains explicit and status refresh can verify the persisted activation', async () => {
  const h = storage()
  const pending = await h.registry.beginConnection(input())
  const active = await h.registry.activateConnection(ORG_A, pending.connectionId)
  const service = lifecycle(h)
  await service.disable(await disableTarget(h.registry, active))
  const target = await disableTarget(h.registry, active)
  h.hooks.afterPut = async () => { throw new TypeError('Lost acknowledgement') }
  await assert.rejects(service.enable(target), { code: 'TENANT_REGISTRY_UNAVAILABLE' })
  assert.equal((await h.registry.findActiveConnection(ORG_A)).connectionId, active.connectionId)
  await assert.rejects(service.enable(target), { code: 'OFFBOARDING_SELECTION_CHANGED' })
  assert.equal((await service.enable(await disableTarget(h.registry, active))).connectionStatus, 'active')
})

test('disabling validates exact identities and revisions and rejects a competing canonical write without retrying it', async () => {
  const h = storage()
  const pending = await h.registry.beginConnection(input())
  const target = await disableTarget(h.registry, pending)
  const service = lifecycle(h)
  for (const patch of [{ revision: 'f'.repeat(64) }, { connectionId: 'foreign_connection_123' }]) {
    await assert.rejects(service.disable({ ...target, ...patch }), { code: 'OFFBOARDING_SELECTION_CHANGED' })
  }
  for (const patch of [{ jobId: randomUUID() }, { state: 'active' }, { revision: null }]) {
    await assert.rejects(service.disable({ ...target, ...patch }), { code: 'INVALID_INPUT' })
  }
  h.hooks.beforeRequest = async (key, options) => {
    if (key === h.registry.organizationKey(ORG_A) && options.method === 'PUT') return new Response(null, { status: 412 })
  }
  await assert.rejects(service.disable(target), { code: 'OFFBOARDING_SELECTION_CHANGED' })
  assert.equal((await h.registry.organization(ORG_A)).data.state, 'pending')
})

test('lost disable acknowledgement is reported explicitly and refresh confirms the durable disabled state', async () => {
  const h = storage()
  const pending = await h.registry.beginConnection(input())
  const service = lifecycle(h)
  const target = await disableTarget(h.registry, pending)
  h.hooks.afterPut = async () => { throw new TypeError('Lost acknowledgement') }
  await assert.rejects(service.disable(target), { code: 'TENANT_REGISTRY_UNAVAILABLE' })
  assert.equal((await h.registry.organization(ORG_A)).data.state, 'suspended')
  await assert.rejects(service.disable(target), { code: 'OFFBOARDING_SELECTION_CHANGED' })
  assert.equal((await service.disable(await disableTarget(h.registry, pending))).connectionStatus, 'suspended')
})

test('offboarding atomically persists one immutable job and admission fence, retaining claims, unselected customers and discoverability', async () => {
  const h = storage({ databaseReady: true })
  const reserved = await h.registry.beginConnection(input())
  const active = await h.registry.activateConnection(ORG_A, reserved.connectionId)
  const other = await h.registry.beginConnection(input(ORG_B, 'b'.repeat(32)))
  await h.registry.activateConnection(ORG_B, other.connectionId)
  const before = new Map(h.records)
  const target = await offboardingTarget(h.registry, active)
  const service = lifecycle(h)
  const result = await service.start(target)
  assert.equal(result.phase, 'draining_work')
  assert.equal(result.status, 'blocked')
  assert.equal(result.retryAllowed, false)
  assert.ok(result.message.includes('No configuration has been removed'))
  assert.equal(h.records.size, before.size)
  for (const [key, value] of before) {
    if (key !== h.registry.organizationKey(ORG_A)) assert.deepEqual(h.records.get(key), value)
  }
  await assert.rejects(h.registry.findActiveConnection(ORG_A), { code: 'TENANT_CONNECTION_SUSPENDED' })
  await assert.rejects(h.registry.assertActiveConnection(active), { code: 'TENANT_CONNECTION_SUSPENDED' })
  await assert.rejects(h.registry.activateConnection(ORG_A, active.connectionId), { code: 'TENANT_CONNECTION_SUSPENDED' })
  await assert.rejects(h.registry.beginConnection(input()), { code: 'TENANT_CONNECTION_SUSPENDED' })
  assert.equal((await h.registry.findActiveConnection(ORG_B)).connectionId, other.connectionId)
  const page = await listing(h).read()
  const row = page.customers.find(customer => customer.connectionId === active.connectionId)
  assert.equal(row.connectionStatus, 'suspended')
  assert.equal(row.offboarding.jobId, result.jobId)
  assert.notEqual(row.revision, target.revision)
  assert.ok(!JSON.stringify(page).includes('requestKeyHash'))
  assert.ok(!JSON.stringify(page).includes(target.idempotencyKey))
  const restarted = createOffboardingService(config, {
    registry: new TenantRegistry(config, h.files, h.fetch), databaseSession: h.databaseSession
  })
  const statusTarget = { imsOrgId: ORG_A, tenantId: active.tenantId, connectionId: active.connectionId, jobId: result.jobId }
  assert.deepEqual(await restarted.get(statusTarget), result)
  const writes = h.calls.filter(call => call.method === 'PUT').length
  assert.deepEqual(await restarted.start(target), result)
  assert.equal(h.calls.filter(call => call.method === 'PUT').length, writes)
})

test('drain checkpoints recover interrupted fences and lost assessment acknowledgements while rejecting stale retries', async () => {
  const h = storage({ databaseReady: true })
  const pending = await h.registry.beginConnection(input())
  const connection = await h.registry.activateConnection(ORG_A, pending.connectionId)
  const lifecycle = () => createOffboardingService(config, {
    registry: h.registry, registryFiles: h.files, registryFetch: h.fetch, databaseSession: h.databaseSession
  })
  const job = await lifecycle().start(await offboardingTarget(h.registry, connection))
  const target = { imsOrgId: ORG_A, tenantId: connection.tenantId, connectionId: connection.connectionId, jobId: job.jobId }
  let interrupted = false
  h.hooks.afterPut = async (key, options) => {
    if (!interrupted && key === h.registry.organizationKey(ORG_A) && JSON.parse(options.body).offboarding?.assessment) {
      interrupted = true
      throw new TypeError('Lost inbox fence acknowledgement')
    }
  }
  await assert.rejects(lifecycle().reconcile({ ...target, revision: job.revision }), { code: 'TENANT_REGISTRY_UNAVAILABLE' })
  assert.ok((await lifecycle().get(target)).drain)
  const repository = new TenantMetadataRepository(h.database.client, config, connection, h.registry)
  const fence = (await repository.read('controls', 'authority')).value.state
  const observed = await lifecycle().reconcile({ ...target, revision: (await lifecycle().get(target)).revision })
  assert.equal(observed.drain.readyForRemoval, false)
  assert.ok(observed.drain.blockers.includes('SESSION_DRAIN_UNVERIFIED'))
  assert.ok(observed.drain.blockers.includes('SUBSCRIPTION_DRAIN_UNVERIFIED'))
  h.hooks.afterPut = async (key, options) => {
    if (key === h.registry.organizationKey(ORG_A) && JSON.parse(options.body).offboarding?.assessment) {
      throw new TypeError('Lost assessment acknowledgement')
    }
  }
  await assert.rejects(lifecycle().reconcile({ ...target, revision: observed.revision }), { code: 'TENANT_REGISTRY_UNAVAILABLE' })
  const recovered = await lifecycle().get(target)
  assert.ok(recovered.drain)
  assert.equal((await repository.read('controls', 'authority')).value.state, fence)
  const writes = h.calls.filter(call => call.method === 'PUT').length
  await assert.rejects(lifecycle().reconcile({ ...target, revision: job.revision }), { code: 'OFFBOARDING_SELECTION_CHANGED' })
  assert.equal(h.calls.filter(call => call.method === 'PUT').length, writes)
  const page = await listing(h).read()
  assert.match(page.customers[0].offboarding.message, /Last local drain check/)
  assert.ok(!JSON.stringify(page).includes('requestKeyHash'))
  const key = h.registry.organizationKey(ORG_A)
  const canonical = h.records.get(key)
  const invalid = JSON.parse(canonical.body)
  invalid.offboarding.assessment.blockers = []
  h.records.set(key, { ...canonical, body: JSON.stringify(invalid) })
  await assert.rejects(lifecycle().get(target), { code: 'TENANT_REGISTRY_INVALID' })
})

test('corrupt local state fails drain assessment explicitly without deleting records or recording an empty success', async () => {
  const h = storage({ databaseReady: true })
  const pending = await h.registry.beginConnection(input())
  const connection = await h.registry.activateConnection(ORG_A, pending.connectionId)
  const lifecycle = createOffboardingService(config, {
    registry: h.registry, registryFiles: h.files, registryFetch: h.fetch, databaseSession: h.databaseSession
  })
  const job = await lifecycle.start(await offboardingTarget(h.registry, connection))
  const target = { imsOrgId: ORG_A, tenantId: connection.tenantId, connectionId: connection.connectionId,
    jobId: job.jobId, revision: job.revision }
  const subscriptions = new TenantSubscriptionStore(config, h.files, h.fetch)
  const key = subscriptions.key(subscriptions.route(connection))
  const bad = { body: JSON.stringify({ secret: 'private-corrupt-data' }), etag: '"corrupt"' }
  h.records.set(key, bad)
  await assert.rejects(lifecycle.reconcile(target), { code: 'TENANT_REGISTRY_INVALID' })
  assert.deepEqual(h.records.get(key), bad)
  assert.equal((await h.registry.organization(ORG_A)).data.offboarding.assessment, undefined)
  assert.ok(h.calls.every(call => call.method !== 'DELETE'))
  assert.equal((await h.registry.organization(ORG_A)).data.state, 'suspended')
})

test('offboarding rejects stale selection, foreign binding and conflicting request-key reuse without retargeting a connection', async () => {
  const h = storage({ databaseReady: true })
  const pending = await h.registry.beginConnection(input())
  const service = lifecycle(h)
  const selected = await offboardingTarget(h.registry, pending)
  const active = await h.registry.activateConnection(ORG_A, pending.connectionId)
  await assert.rejects(service.start(selected), { code: 'OFFBOARDING_SELECTION_CHANGED' })
  assert.equal((await h.registry.organization(ORG_A)).data.offboarding, undefined)
  const target = await offboardingTarget(h.registry, active)
  const reads = h.calls.length
  for (const invalid of [null, [], { ...target, unknown: true }, { ...target, revision: 'stale' },
    { ...target, idempotencyKey: 'not-a-request-key' }, { ...target, connectionId: undefined }]) {
    await assert.rejects(service.start(invalid), { code: 'INVALID_INPUT' })
  }
  assert.equal(h.calls.length, reads)
  for (const patch of [{ tenantId: 'foreign-tenant-identity' }, { connectionId: 'replacement-connection-id' }, { imsOrgId: ORG_B }]) {
    await assert.rejects(service.start({ ...target, ...patch }), { code: 'OFFBOARDING_SELECTION_CHANGED' })
  }
  const job = await service.start(target)
  await assert.rejects(service.start({ ...target, revision: job.revision }), { code: 'OFFBOARDING_IDEMPOTENCY_CONFLICT' })
  await assert.rejects(service.start({ ...target, revision: job.revision, idempotencyKey: randomUUID() }),
    { code: 'OFFBOARDING_ALREADY_STARTED' })
  await assert.rejects(service.get({
    imsOrgId: ORG_A, tenantId: active.tenantId, connectionId: active.connectionId, jobId: randomUUID()
  }), { code: 'OFFBOARDING_JOB_NOT_FOUND' })
  const key = h.registry.organizationKey(ORG_A)
  const saved = h.records.get(key)
  const savedData = JSON.parse(saved.body)
  for (const patch of [{ status: 'completed' }, { phase: 'purging' }, { requestKeyHash: 'invalid' }, { unknown: true }]) {
    h.records.set(key, { ...saved, body: JSON.stringify({ ...savedData, offboarding: { ...savedData.offboarding, ...patch } }) })
    await assert.rejects(service.start(target), { code: 'TENANT_REGISTRY_INVALID' })
  }
  h.records.set(key, { ...saved, body: JSON.stringify({ ...JSON.parse(saved.body), host: 'replacement.my.workfront.com' }) })
  await assert.rejects(service.start(target), { code: 'TENANT_REGISTRY_INVALID' })
})

test('competing offboarding starts share one job and uncertain commits recover without another fence or losing the job', async () => {
  const h = storage({ databaseReady: true })
  const pending = await h.registry.beginConnection(input())
  const connection = await h.registry.activateConnection(ORG_A, pending.connectionId)
  const target = await offboardingTarget(h.registry, connection)
  const first = lifecycle(h)
  const second = createOffboardingService(config, {
    registry: new TenantRegistry(config, h.files, h.fetch), databaseSession: h.databaseSession
  })
  const results = await Promise.all([first.start(target), second.start({ ...target, idempotencyKey: randomUUID() })])
  assert.equal(results[0].jobId, results[1].jobId)
  assert.equal(h.records.size, 3)
  const otherPending = await h.registry.beginConnection(input(ORG_B, 'b'.repeat(32)))
  const other = await h.registry.activateConnection(ORG_B, otherPending.connectionId)
  const otherTarget = await offboardingTarget(h.registry, other)
  h.hooks.afterPut = async (key, options) => {
    if (JSON.parse(options.body).offboarding) throw new TypeError('Lost commit acknowledgement')
  }
  await assert.rejects(first.start(otherTarget), { code: 'TENANT_REGISTRY_UNAVAILABLE' })
  const persisted = (await h.registry.organization(ORG_B)).data
  assert.ok(persisted.offboarding.jobId)
  assert.equal(persisted.state, 'suspended')
  const writes = h.calls.filter(call => call.method === 'PUT').length
  const recovered = await second.start(otherTarget)
  assert.equal(recovered.jobId, persisted.offboarding.jobId)
  assert.equal(h.calls.filter(call => call.method === 'PUT').length, writes)
})

test('proxy resolves the private registry only after verified membership and exposes no storage metadata', async () => {
  const h = storage()
  const reserved = await h.registry.beginConnection(input())
  await h.registry.activateConnection(ORG_A, reserved.connectionId)
  const action = createAction(config, {
    logger: { info () {}, error () {} },
    verifyTenantPrincipal: async () => ({ subject: 'synthetic-individual', organizationIds: [ORG_A] }),
    registryFiles: h.files, registryFetch: h.fetch,
    fetch: async () => assert.fail('Discovery must not invoke Workfront')
  })
  const request = organizationId => ({
    __ow_method: 'post', __ow_headers: {
      origin: config.origins[0], authorization: 'Bearer synthetic-user-token',
      'x-gw-ims-org-id': organizationId, 'content-type': 'application/json'
    },
    __ow_body: Buffer.from(JSON.stringify({ operation: 'getTenantContext' })).toString('base64')
  })
  const result = await action(request(ORG_A))
  assert.equal(result.statusCode, 200)
  assert.equal(result.body.data.connectionId, reserved.connectionId)
  assert.equal(result.body.data.submission.allowed, false)
  for (const field of ['environment', 'customerId', 'etag']) assert.equal(result.body.data[field], undefined)
  const before = h.calls.length
  assert.equal((await action(request(ORG_B))).body.error.code, 'TENANT_PERMISSION_DENIED')
  assert.equal(h.calls.length, before)
})

test('administrator registration persists across action instances and retries keep immutable identities', async () => {
  const h = storage()
  const customerId = 'a'.repeat(32)
  const clientId = 'synthetic-spa-client'
  const token = ['header', Buffer.from(JSON.stringify({
    client_id: clientId, type: 'access_token', scope: 'openid profile'
  })).toString('base64url'), 'signature'].join('.')
  const configuration = { ...config, tenantIdentity: { clientIds: [clientId] } }
  const request = operation => ({
    __ow_method: 'post',
    __ow_headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    __ow_body: Buffer.from(JSON.stringify({ operation, host: input().host })).toString('base64')
  })
  let initialized = 0
  const create = (admin = true) => createAction(configuration, {
    logger: { info () {}, error () {} }, registryFiles: h.files, registryFetch: h.fetch,
    initializeDatabaseEnrollment: async (selected, pending) => {
      initialized++
      assert.equal((await h.registry.connection(pending.organizationId, pending.connectionId)).data.state, 'pending')
    },
    fetch: async url => {
      const path = new URL(url).pathname
      const data = path === '/ims/validate_token/v1' ? { valid: true }
        : path === '/ims/userinfo/v2' ? { sub: 'synthetic-user' }
          : path.endsWith('/cust/currentCustomer') ? { data: [{ ID: customerId, imsOrgID: ORG_A }] }
            : path === '/attask/api/v21.0/session' ? { data: { userID: 'c'.repeat(32), customerID: customerId, isAdmin: admin } }
              : assert.fail(`Unexpected endpoint: ${path}`)
      return new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } })
    }
  })
  const first = await create()(request('registerTenantConnection'))
  assert.equal(first.statusCode, 200)
  const puts = h.calls.filter(call => call.method === 'PUT').length
  const second = await create()(request('registerTenantConnection'))
  assert.equal(second.statusCode, 200)
  assert.equal(second.body.data.connectionId, first.body.data.connectionId)
  assert.equal(second.body.data.tenantId, first.body.data.tenantId)
  assert.equal(initialized, 1)
  assert.equal(h.calls.filter(call => call.method === 'PUT').length, puts)
  const connected = await create(false)(request('connectTenant'))
  assert.equal(connected.statusCode, 200)
  assert.equal(connected.body.data.connectionId, first.body.data.connectionId)
  assert.equal(connected.body.data.submission.allowed, false)
  assert.equal(h.records.size, 2)
  assert.ok([...h.records.values()].every(item => !item.body.includes(token) && !item.body.includes('synthetic-user')))
  await h.registry.suspendConnection(ORG_A, first.body.data.connectionId)
  assert.equal((await create(false)(request('connectTenant'))).body.error.code, 'TENANT_CONNECTION_SUSPENDED')
  assert.equal((await create()(request('registerTenantConnection'))).body.error.code, 'TENANT_CONNECTION_SUSPENDED')
})
