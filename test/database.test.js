const assert = require('node:assert/strict')
const { test } = require('node:test')
const { randomUUID } = require('node:crypto')
const { Long } = require('bson')
const { prepareConfiguration } = require('../scripts/configure-action')
const { prepareDatabaseConfiguration } = require('../actions/database/configuration')
const { withDatabase } = require('../actions/database/connection')
const { COLLECTIONS, ensureIndexes, inspectIndexes } = require('../actions/database/schema')
const { TenantMetadataRepository, decodeDatabaseRecord } = require('../actions/database/repository')
const { createAction } = require('../actions/database')

const environment = {
  SERVICE_MODE: 'multiTenant', WORKFRONT_OWNER_NAMESPACE: 'synthetic-database-workspace',
  WORKFRONT_HOST: 'legacy.my.workfront.adobe.com',
  AIO_runtime_namespace: 'synthetic-database-workspace',
  IMS_ORG_ID: '0'.repeat(24) + '@AdobeOrg',
  OAUTH_SPA_CLIENT_ID: 'synthetic-spa', OAUTH_WEB_CLIENT_ID: 'synthetic-web',
  ADOBE_S2S_CLIENT_ID: 'synthetic-publisher-client',
  ADOBE_S2S_CLIENT_SECRET: 'synthetic-secret-never-return',
  ADOBE_S2S_SCOPES: 'openid,AdobeID,read_organizations',
  AIO_DB_REGION: 'amer'
}
const config = prepareDatabaseConfiguration(environment)
const owner = 'a'.repeat(64)
const otherOwner = 'b'.repeat(64)
const now = 1800000000000
const context = (number = 1) => ({
  tenantId: `tenant-${String(number).padStart(16, '0')}`,
  connectionId: `connection-${String(number).padStart(16, '0')}`,
  organizationId: number.toString(16).padStart(24, '0') + '@AdobeOrg',
  customerId: number.toString(16).padStart(32, '0'),
  host: `customer${number}.my.workfront.adobe.com`
})
const deployment = { ...config, ownerNamespace: environment.WORKFRONT_OWNER_NAMESPACE }
const failure = () => Object.assign(new Error('synthetic-secret-never-return'), { name: 'DbError', httpStatusCode: 503 })

function harness () {
  const collections = new Map()
  const calls = []
  const hooks = {}
  let active = true
  const registry = {
    async assertActiveConnection () {
      if (!active) throw Object.assign(new Error('fenced'), { code: 'TENANT_CONNECTION_SUSPENDED' })
    }
  }
  function matches (record, filter) {
    return Object.entries(filter).every(([key, value]) => value && typeof value === 'object'
      ? Object.keys(value).length === 1 && Object.hasOwn(value, '$gt') && record[key] > value.$gt
      : record[key] === value)
  }
  const client = {
    async close () { calls.push('close') },
    collection (name) {
      if (!collections.has(name)) collections.set(name, { records: new Map(), indexes: [] })
      const state = collections.get(name)
      return {
        async getIndexes () { return structuredClone(state.indexes) },
        async createIndex (key, options) {
          state.indexes.push({ key, ...options })
          calls.push({ method: 'createIndex', name, key, options })
        },
        async findOne (filter) {
          calls.push({ method: 'findOne', name, filter })
          if (hooks.beforeRead) await hooks.beforeRead()
          return structuredClone([...state.records.values()].find(record => matches(record, filter)) ?? null)
        },
        async insertOne (record) {
          calls.push({ method: 'insertOne', name, record })
          if (hooks.beforeInsert) await hooks.beforeInsert()
          if (state.records.has(record._id)) throw failure()
          if (name === COLLECTIONS.intents && [...state.records.values()].some(existing =>
            existing.environment === record.environment && existing.tenantId === record.tenantId &&
            existing.connectionId === record.connectionId && existing.owner === record.owner &&
            existing.submissionId === record.submissionId)) throw failure()
          state.records.set(record._id, structuredClone(record))
          if (hooks.afterInsert) await hooks.afterInsert()
          return { acknowledged: true, insertedId: record._id }
        },
        async findOneAndUpdate (filter, update, options) {
          calls.push({ method: 'findOneAndUpdate', name, filter, options })
          if (hooks.beforeUpdate) await hooks.beforeUpdate()
          const previous = [...state.records.values()].find(record => matches(record, filter))
          if (!previous) return null
          const next = { ...previous, ...structuredClone(update.$set) }
          for (const field of Object.keys(update.$unset)) delete next[field]
          state.records.set(next._id, next)
          if (hooks.afterUpdate) await hooks.afterUpdate()
          return structuredClone(next)
        },
        find (filter) {
          calls.push({ method: 'find', name, filter })
          let sort
          let limit
          const cursor = {
            sort (value) { sort = value; return this },
            limit (value) { limit = value; return this },
            async toArray () {
              if (sort) assert.deepEqual(sort, { key: 1 })
              assert.ok(limit <= 100)
              return structuredClone([...state.records.values()].filter(record => matches(record, filter))
                .sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0).slice(0, limit))
            },
            async close () { calls.push('cursor-close') }
          }
          return cursor
        }
      }
    }
  }
  const repo = (ctx = context()) => new TenantMetadataRepository(client, deployment, ctx, registry)
  return { client, repo, calls, collections, hooks, suspend: () => { active = false } }
}

function connectionHarness (client = harness().client) {
  const calls = []
  const dependencies = {
    runtime: { __OW_NAMESPACE: config.namespace, __OW_ACTIVATION_ID: 'synthetic-activation' },
    generateAccessToken: async (...args) => { calls.push({ auth: args }); return { access_token: 'synthetic-ims-token' } },
    libDb: {
      async init (options) {
        calls.push({ init: options })
        return { region: options.region, runtimeNamespace: options.ow.namespace, connect: async () => client }
      }
    }
  }
  return { dependencies, calls }
}

test('database aliases produce only non-secret workspace binding and never select a new authoritative store', () => {
  const prepared = prepareConfiguration(environment)
  assert.equal(prepared.database.authority, 'files')
  assert.equal(prepared.database.region, 'amer')
  assert.equal(prepared.database.namespace, environment.AIO_runtime_namespace)
  assert.ok(!JSON.stringify(prepared).includes(environment.ADOBE_S2S_CLIENT_SECRET))
  assert.ok(!JSON.stringify(prepared['workfront-proxy']).includes(environment.ADOBE_S2S_CLIENT_ID))
  assert.deepEqual(prepareDatabaseConfiguration({ ...environment, SERVICE_MODE: 'singleTenant' }), {
    serviceMode: 'singleTenant', configured: false, authority: 'files', region: 'amer'
  })
  for (const region of ['emea', 'aus', '', undefined]) {
    assert.throws(() => prepareDatabaseConfiguration({ ...environment, AIO_DB_REGION: region }), { code: 'DATABASE_CONFIGURATION_INVALID' })
  }
  for (const key of ['ADOBE_S2S_CLIENT_SECRET', 'ADOBE_S2S_CLIENT_ID', 'ADOBE_S2S_SCOPES', 'IMS_ORG_ID']) {
    assert.throws(() => prepareDatabaseConfiguration({ ...environment, [key]: '' }), { code: 'DATABASE_CONFIGURATION_INVALID' })
  }
})

test('repository reads use bounded cursors for present and absent records without the SDK findOne endpoint', async () => {
  const h = harness()
  const original = h.client.collection.bind(h.client)
  h.client.collection = name => ({
    ...original(name),
    findOne: async () => { throw failure() }
  })
  const repo = h.repo()
  assert.equal(await repo.read('controls', 'authority'), null)
  await repo.insert('controls', 'authority', { state: 'active', verified: true })
  assert.equal((await repo.read('controls', 'authority')).value.verified, true)
  const submissionId = randomUUID()
  assert.equal(await repo.findIntent(owner, { submissionId }), null)
  const uploadId = randomUUID()
  await repo.insert('intents', uploadId, { submissionId, phase: 'prepared' }, { owner })
  assert.equal((await repo.findIntent(owner, { submissionId })).key, uploadId)
})

test('BSON Long wire timestamps round-trip through reads, pages and revision claims without rounding or changing verified literal JSON', async () => {
  const h = harness()
  const wire = value => {
    if (Number.isSafeInteger(value) && (value > 2147483647 || value < -2147483648)) return Long.fromNumber(value)
    if (Array.isArray(value)) return value.map(wire)
    return value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, wire(item)])) : value
  }
  const original = h.client.collection.bind(h.client)
  h.client.collection = name => {
    const collection = original(name)
    return {
      ...collection,
      find: filter => {
        const cursor = collection.find(filter)
        const toArray = cursor.toArray.bind(cursor)
        cursor.toArray = async () => wire(await toArray())
        return cursor
      },
      findOneAndUpdate: async (...args) => wire(await collection.findOneAndUpdate(...args))
    }
  }
  const repo = h.repo()
  const literal = { low: 23, high: 0, unsigned: false }
  await repo.insert('controls', 'migration', { state: 'importing', fencedAt: now, literal })
  const first = await repo.read('controls', 'migration')
  assert.equal(first.value.fencedAt, now)
  assert.deepEqual(first.value.literal, literal)
  assert.equal((await repo.page('controls', { limit: 10 })).records[0].value.fencedAt, now)
  const next = await repo.compareAndSwap('controls', 'migration', first.revision,
    { state: 'complete', fencedAt: now + 1000, literal })
  assert.equal(next.value.fencedAt, now + 1000)
  assert.deepEqual(next.value.literal, literal)
  await repo.insert('controls', 'literal', { state: 'active', literal })
  assert.deepEqual((await repo.read('controls', 'literal')).value.literal, literal)
  assert.throws(() => decodeDatabaseRecord({ value: { timestamp: Long.MAX_VALUE } }),
    { code: 'DATABASE_RECORD_INVALID' })
})

test('database connection binds trusted aliases to the publisher, pins amer, closes clients and redacts SDK failures', async () => {
  const h = harness()
  const auth = connectionHarness(h.client)
  assert.equal(await withDatabase(config, environment, async () => 'ok', auth.dependencies), 'ok')
  assert.deepEqual(auth.calls[0].auth, [{
    clientId: environment.ADOBE_S2S_CLIENT_ID, clientSecret: environment.ADOBE_S2S_CLIENT_SECRET,
    orgId: environment.IMS_ORG_ID, scopes: config.scopes
  }, 'prod'])
  assert.deepEqual(auth.calls[1].init, {
    token: 'synthetic-ims-token', region: 'amer', ow: { namespace: config.namespace }
  })

  assert.equal(h.calls.at(-1), 'close')
  await assert.rejects(withDatabase(config, environment, async () => { throw failure() }, auth.dependencies), error =>
    error.code === 'DATABASE_UNAVAILABLE' && !JSON.stringify(error).includes(environment.ADOBE_S2S_CLIENT_SECRET))
  for (const [runtime, bindingCheck] of [
    [{ __OW_NAMESPACE: 'another-workspace' }, 'runtime.namespace'], [{ __OW_ACTIVATION_ID: '' }, 'runtime.activation'],
    [{ AIO_DEV: 'true' }, 'runtime.local-development'],
    [{ AIO_DB_ENDPOINT: 'https://unexpected.example.com' }, 'runtime.endpoint-override'],
    [{ AIO_DB_ENVIRONMENT: 'stage' }, 'runtime.environment']
  ]) {
    await assert.rejects(withDatabase(config, environment, assert.fail, {
      ...auth.dependencies, runtime: { ...auth.dependencies.runtime, ...runtime }
    }), { code: 'DATABASE_BINDING_INVALID', bindingCheck })
  }
  for (const [changed, bindingCheck] of [
    [{ ADOBE_S2S_CLIENT_ID: 'other' }, 'credentials.client'],
    [{ IMS_ORG_ID: context(2).organizationId }, 'credentials.organization'],
    [{ ADOBE_S2S_CLIENT_SECRET: '' }, 'credentials.secret'],
    [{ ADOBE_S2S_SCOPES: 'openid' }, 'credentials.scopes']
  ]) {
    await assert.rejects(withDatabase(config, { ...environment, ...changed }, assert.fail, auth.dependencies),
      { code: 'DATABASE_BINDING_INVALID', bindingCheck })
  }
  await assert.rejects(withDatabase(config, environment, assert.fail, {
    ...auth.dependencies,
    libDb: { init: async () => ({ region: 'emea', runtimeNamespace: config.namespace }) }
  }), { code: 'DATABASE_BINDING_INVALID', bindingCheck: 'database.region' })
  await assert.rejects(withDatabase(config, environment, assert.fail, {
    ...auth.dependencies,
    libDb: { init: async () => ({ region: config.region, runtimeNamespace: 'another-workspace' }) }
  }), { code: 'DATABASE_BINDING_INVALID', bindingCheck: 'database.namespace' })
})

test('connection cleanup failure never reports success and preserves a sanitized primary failure', async () => {
  const h = harness()
  h.client.close = async () => { throw new Error(environment.ADOBE_S2S_CLIENT_SECRET) }
  const deps = connectionHarness(h.client).dependencies
  await assert.rejects(withDatabase(config, environment, async () => 'completed', deps), error =>
    error.code === 'DATABASE_CLOSE_UNCONFIRMED' && !JSON.stringify(error).includes(environment.ADOBE_S2S_CLIENT_SECRET))
  const { ProxyError } = require('../actions/approval-proxy/validation')
  await assert.rejects(withDatabase(config, environment, async () => {
    throw new ProxyError(409, 'PRIMARY_FAILURE', 'Keep the original outcome.')
  }, deps), error => error.code === 'PRIMARY_FAILURE' && error.status === 409 &&
    error.message.startsWith('Keep the original outcome.') && error.cleanupFailure.code === 'DATABASE_CLOSE_UNCONFIRMED' &&
    !JSON.stringify(error).includes(environment.ADOBE_S2S_CLIENT_SECRET))
})

test('index setup is explicit, independently scoped, non-TTL and read-only status never provisions or permits cutover', async () => {
  const h = harness()
  const initial = await inspectIndexes(h.client)
  assert.equal(initial.indexesReady, false)
  assert.equal(h.calls.length, 0)
  assert.equal((await ensureIndexes(h.client)).indexesReady, true)
  assert.ok(h.calls.every(call => !Object.hasOwn(call.options, 'expireAfterSeconds')))
  const before = h.calls.length
  const status = await createAction(config, connectionHarness(h.client).dependencies)({ ...environment, operation: 'status' })
  assert.equal(status.indexesReady, true)
  assert.equal(status.authority, 'files')
  assert.equal(status.cutoverReady, false)
  assert.deepEqual(h.calls.slice(before), ['close'])
  await assert.rejects(createAction(config)({ operation: 'provision' }), { code: 'DATABASE_OPERATION_NOT_ALLOWED' })
  h.collections.get(COLLECTIONS.evidence).indexes.push({ name: 'unexpected', key: { updatedAt: 1 }, expireAfterSeconds: 86400 })
  assert.equal((await inspectIndexes(h.client)).indexesReady, false)
})

test('durable independent records isolate environments, customers, connections and owners with bounded keyset pages', async () => {
  const h = harness()
  const first = h.repo()
  for (let index = 0; index < 270; index++) {
    await first.insert('intents', String(index).padStart(4, '0'), {
      submissionId: randomUUID(), phase: 'attached', documentId: 'd'.repeat(32), documentVersionId: 'e'.repeat(32)
    }, { owner })
  }
  const key = '0000'
  assert.equal(await first.read('intents', key, { owner: otherOwner }), null)
  assert.equal(await h.repo(context(2)).read('intents', key, { owner }), null)
  assert.equal(await h.repo({ ...context(), connectionId: context(2).connectionId }).read('intents', key, { owner }), null)
  assert.equal(await new TenantMetadataRepository(h.client, {
    ...deployment, ownerNamespace: 'another-workspace'
  }, context(), { assertActiveConnection: async () => {} }).read('intents', key, { owner }), null)
  let after
  const found = []
  do {
    const page = await first.page('intents', { owner, after, limit: 37 })
    found.push(...page.records)
    after = page.after
  } while (after)
  assert.equal(found.length, 270)
  assert.equal(new Set(found.map(record => record.key)).size, 270)
  assert.equal(h.collections.get(COLLECTIONS.intents).records.size, 270)
  for (const options of [{ limit: 101 }, { limit: 0 }, { after: { $gt: '' } }, { owner: {} }]) {
    await assert.rejects(first.page('intents', { owner, ...options }), { code: 'DATABASE_RECORD_INVALID' })
  }
  for (const call of h.calls.filter(call => ['find', 'findOne', 'findOneAndUpdate'].includes(call.method))) {
    for (const field of ['environment', 'tenantId', 'connectionId', 'organizationId', 'customerId', 'host', 'owner']) {
      assert.equal(typeof call.filter[field], 'string')
    }
  }
})

test('single-document insert and revision claims exclude competing writers and retain terminal unknown outcomes', async () => {
  const h = harness()
  const repo = h.repo()
  const value = { owner, fingerprint: 'f'.repeat(64), state: 'writing' }
  const created = await Promise.all([repo.insert('operations', 'operation', value, { owner }),
    repo.insert('operations', 'operation', value, { owner })])
  assert.equal(created.filter(result => result.created).length, 1)
  const changes = await Promise.allSettled([
    repo.compareAndSwap('operations', 'operation', 1, { ...value, state: 'outcomeUnknown' }, { owner }),
    repo.compareAndSwap('operations', 'operation', 1, { ...value, state: 'confirmed' }, { owner })
  ])
  assert.equal(changes.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(changes.find(result => result.status === 'rejected').reason.code, 'DATABASE_REVISION_CONFLICT')
  assert.equal((await repo.read('operations', 'operation', { owner })).value.state, 'outcomeUnknown')
  await assert.rejects(repo.compareAndSwap('operations', 'operation', 2, { ...value, state: 'confirmed' }, { owner }),
    { code: 'DATABASE_REVISION_CONFLICT' })
  await repo.insert('targets', 'document', { owner, operationId: 'operation' })
  await assert.rejects(repo.insert('targets', 'document', { owner: otherOwner, operationId: 'other' }),
    { code: 'DATABASE_REVISION_CONFLICT' })
  await assert.rejects(repo.compareAndSwap('targets', 'document', 1, { owner: otherOwner }),
    { code: 'DATABASE_REVISION_CONFLICT' })
})

test('lost insert acknowledgements do not grant work, lost updates require reconciliation, and suspension blocks new writes', async () => {
  const h = harness()
  const repo = h.repo()
  const value = { owner, fingerprint: 'f'.repeat(64), state: 'writing' }
  h.hooks.afterInsert = async () => { throw failure() }
  assert.equal((await repo.insert('operations', 'operation', value, { owner })).created, false)
  delete h.hooks.afterInsert
  h.hooks.afterUpdate = async () => { throw failure() }
  await assert.rejects(repo.compareAndSwap('operations', 'operation', 1, { ...value, state: 'outcomeUnknown' }, { owner }),
    { code: 'DATABASE_WRITE_UNCONFIRMED', reconciliationRequired: true })
  assert.equal((await repo.read('operations', 'operation', { owner })).revision, 2)
  h.suspend()
  await assert.rejects(repo.insert('groups', 'new', {}, { owner }), { code: 'TENANT_CONNECTION_SUSPENDED' })
  assert.equal(h.collections.has(COLLECTIONS.groups), false)
})

test('events and immutable evidence survive arbitrary age without TTL or implicit deletion', async t => {
  t.mock.timers.enable({ apis: ['Date'], now })
  const h = harness()
  const repo = h.repo()
  const event = { type: 'DOCV', digest: 'c'.repeat(64), seconds: now / 1000, nano: 0, state: 'pending', availableAt: now }
  await repo.insert('events', 'event', event)
  const evidence = { submissionId: randomUUID(), documentId: 'd'.repeat(32), documentVersionId: 'e'.repeat(32),
    seconds: event.seconds, nano: event.nano }
  await repo.insert('evidence', 'event-submission', evidence, { owner })
  t.mock.timers.tick(366 * 86400000)
  assert.deepEqual((await repo.read('events', 'event')).value, event)
  assert.deepEqual((await repo.read('evidence', 'event-submission', { owner })).value, evidence)
  await assert.rejects(repo.compareAndSwap('evidence', 'event-submission', 1, evidence, { owner }), { code: 'DATABASE_RECORD_INVALID' })
  await assert.rejects(repo.insert('events', 'expiring-event', { ...event, expiresAt: now + 86400000 }), { code: 'DATABASE_RECORD_INVALID' })
  await assert.rejects(repo.insert('evidence', 'expiring-evidence', { ...evidence, expiresAt: now }, { owner }), { code: 'DATABASE_RECORD_INVALID' })
})
