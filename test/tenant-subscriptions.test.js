const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createHash } = require('node:crypto')
const { TenantRegistry, connectionRevision } = require('../actions/tenant-registry')
const { createOffboardingService } = require('../actions/tenant-offboarding')
const { randomUUID } = require('node:crypto')
const { TenantSubscriptionStore, provisionSubscriptions, DEFAULT_HEALTH_MAX_AGE_MS } = require('../actions/tenant-subscriptions')
const { createAction } = require('../actions/workfront-proxy')
const { createWebhook } = require('../actions/workfront-deletions')
const { DeletionStore } = require('../actions/workfront-deletions/storage')
const { prepareConfiguration } = require('../scripts/configure-action')
const { tenantReadiness, POLICY } = require('../actions/tenant-readiness')

const ORG = '000000000000000000000001@AdobeOrg'
const ORG_B = '000000000000000000000002@AdobeOrg'
const KEY = 'f'.repeat(64)
const CLIENT = 'synthetic-spa-client'
const SESSION = 'synthetic-private-workfront-session'
const config = prepareConfiguration({
  WORKFRONT_HOST: 'legacy.my.workfront.adobe.com', IMS_ORG_ID: ORG,
  OAUTH_WEB_CLIENT_ID: 'synthetic-web-client', OAUTH_SPA_CLIENT_ID: CLIENT,
  WORKFRONT_OWNER_NAMESPACE: 'synthetic-runtime-namespace', SERVICE_MODE: 'multiTenant'
})['workfront-proxy']
const host = 'alpha.my.workfront.adobe.com'
const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64')
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const grant = `header.${Buffer.from(JSON.stringify({ client_id: CLIENT, type: 'access_token', scope: 'openid profile' })).toString('base64url')}.signature`
const params = (body = { operation: 'provisionTenantSubscriptions', host }) => ({
  __ow_method: 'post', __ow_headers: { origin: config.origins[0], authorization: `Bearer ${grant}`, 'content-type': 'application/json' },
  __ow_body: encoded(body)
})
const logger = { info () {}, error () {} }

function harness () {
  const records = new Map()
  const subscriptions = new Map()
  const remoteTokens = new Map()
  const calls = []
  const logs = []
  const hooks = {}
  let revision = 0
  let counter = 0
  const files = { generatePresignURL: async (key, options) => {
    assert.equal(options.urlType, 'internal')
    return `https://storage.example/${key}?sp=${options.permissions}&sr=b&se=${encodeURIComponent(new Date(Date.now() + 60000).toISOString())}`
  } }
  const storageFetch = async (url, options) => {
    options.signal?.throwIfAborted()
    const key = new URL(url).pathname.slice(1)
    if (hooks.storage) {
      const result = await hooks.storage(key, options)
      if (result) return result
    }
    const previous = records.get(key)
    if (options.method !== 'PUT') {
      return previous ? new Response(previous.body, { headers: { etag: previous.etag } }) : new Response(null, { status: 404 })
    }
    if ((options.headers['If-None-Match'] === '*' && previous) ||
        (options.headers['If-Match'] && previous?.etag !== options.headers['If-Match'])) return new Response(null, { status: 412 })
    const saved = { body: options.body, etag: `"${++revision}"` }
    records.set(key, saved)
    if (hooks.afterPut) await hooks.afterPut(key, options)
    return new Response(null, { status: 201, headers: { etag: saved.etag } })
  }
  const registry = new TenantRegistry(config, files, storageFetch)
  const store = () => new TenantSubscriptionStore(config, files, storageFetch)
  const fetch = async (url, options) => {
    calls.push({ url: String(url), ...options })
    assert.equal(options.redirect, 'manual')
    assert.equal(options.credentials, 'omit')
    const target = new URL(url)
    if (target.pathname === '/ims/validate_token/v1') return json({ valid: true })
    if (target.pathname === '/ims/userinfo/v2') return json({ sub: 'synthetic-individual' })
    const other = target.hostname.startsWith('beta.')
    const customerId = (other ? 'b' : 'a').repeat(32)
    if (target.pathname.endsWith('/cust/currentCustomer')) return json({ data: [{ ID: customerId, imsOrgID: other ? ORG_B : ORG, ...hooks.customer }] })
    if (target.pathname.endsWith('/session')) {
      if (hooks.sessionStatus) return json({}, hooks.sessionStatus)
      return json({ data: { userID: 'c'.repeat(32), customerID: customerId, isAdmin: hooks.isAdmin ?? true,
        sessionID: Object.hasOwn(hooks, 'sessionId') ? hooks.sessionId : SESSION, ...hooks.session } })
    }
    assert.equal(options.headers.sessionID, SESSION)
    assert.equal(options.headers.Authorization, undefined)
    assert.equal(target.hostname, other ? 'beta.my.workfront.com' : host)
    if (hooks.remote) {
      const result = await hooks.remote(target, options)
      if (result) return result
    }
    if (options.method === 'POST') {
      const body = JSON.parse(options.body)
      const id = `subscription-${++counter}`
      remoteTokens.set(id, body.authToken)
      subscriptions.set(id, {
        id, version: hooks.version ?? 'v2', customerId, objId: null, objCode: body.objCode,
        url: body.url, eventType: body.eventType, authToken: '****' + body.authToken.slice(-4),
        subscription_url: { url: body.url, disabled_at: null, frozen_at: null, successes: 0, failures: 0 }
      })
      if (hooks.afterCreate) await hooks.afterCreate(id, options)
      return json({ id, version: hooks.version ?? 'v2' }, 201)
    }
    const id = target.pathname.split('/')[6]
    if (options.method === 'PUT') {
      assert.equal(target.pathname, `/attask/eventsubscription/api/v1/subscriptions/${id}/version`)
      assert.deepEqual(JSON.parse(options.body), { version: 'v2' })
      subscriptions.get(id).version = 'v2'
      return json({ id, version: 'v2' })
    }
    if (id) return json(subscriptions.get(id) ?? {}, subscriptions.has(id) ? 200 : 404)
    const values = [...subscriptions.values()].filter(item => item.customerId === customerId)
    const page = Number(target.searchParams.get('page'))
    return json(values.slice((page - 1) * 100, page * 100))
  }
  const actionWith = overrides => createAction(config, {
    fetch, subscriptionFiles: files, subscriptionFetch: storageFetch, subscriptionKey: KEY,
    findActiveConnection: id => registry.findActiveConnection(id),
    logger: { info: value => logs.push(value), error: value => logs.push(value) }, ...overrides
  })
  const action = actionWith()
  const activate = async (organizationId = ORG, customerId = 'a'.repeat(32), target = host) => {
    const pending = await registry.beginConnection({ organizationId, customerId, host: target })
    return registry.activateConnection(organizationId, pending.connectionId)
  }
  const provision = connection => provisionSubscriptions(config, connection, SESSION, { store: store(), key: KEY, fetch })
  return { records, subscriptions, remoteTokens, calls, logs, hooks, files, storageFetch, registry, store, action, actionWith, activate, provision }
}

function event (subscription, overrides = {}) {
  return {
    eventType: 'DELETE', customerId: subscription.customerId, subscriptionId: subscription.id,
    eventVersion: 'v2', subscriptionVersion: 'v2', newState: {},
    oldState: { ID: 'd'.repeat(32), objCode: subscription.objCode, customerID: subscription.customerId },
    eventTime: { epochSecond: 1700000000, nano: 0 }, ...overrides
  }
}

function healthParams (operation, connection) {
  const ownGrant = ['getTenantSubscriptionHealth', 'getTenantSubscriptionStatus'].includes(operation)
  const request = params(ownGrant ? { operation } : {
    operation, host: connection.host, tenantId: connection.tenantId, connectionId: connection.connectionId
  })
  if (ownGrant) request.__ow_headers['x-gw-ims-org-id'] = connection.organizationId
  return request
}

test('detailed own-grant health requires admin and stale verified setup still admits ordinary users silently', async () => {
  const h = harness()
  const connection = await h.activate()
  const read = () => h.action(healthParams('getTenantSubscriptionHealth', connection))
  assert.equal((await read()).body.data.status, 'not_configured')
  await h.provision(connection)
  const store = h.store()
  const saved = await store.get(store.route(connection))
  const old = Date.now() - DEFAULT_HEALTH_MAX_AGE_MS * 2
  for (const type of ['DOCU', 'DOCV']) {
    saved.data.subscriptions[type].checkedAt = old
    delete saved.data.subscriptions[type].health // Read the original deployed schema without forging fresh timestamps.
  }
  await store.save(saved.data, saved.etag)
  const remoteBefore = h.calls.filter(call => call.headers.sessionID).length
  const response = await read()
  assert.equal(response.statusCode, 200)
  const data = response.body.data
  assert.deepEqual(Object.keys(data).sort(), [
    'tenantId', 'connectionId', 'imsOrgId', 'workfrontHost', 'monitoringMode', 'maxAgeMs',
    'status', 'submissionAllowed', 'possibleGapSince', 'subscriptions'
  ].sort())
  assert.equal(data.status, 'stale')
  assert.equal(data.submissionAllowed, true)
  assert.equal(data.maxAgeMs, 86400000)
  assert.equal(data.possibleGapSince, old + DEFAULT_HEALTH_MAX_AGE_MS)
  assert.ok(data.subscriptions.every(item => item.checkedAt === old && item.lastHealthyAt === old))
  assert.deepEqual(Object.keys(data.subscriptions[0]).sort(), [
    'objCode', 'eventType', 'status', 'checkedAt', 'lastHealthyAt', 'message',
    'firstObservedAt', 'lastObservedAt', 'repairStatus'
  ].sort())
  assert.equal(h.calls.filter(call => call.headers.sessionID).length, remoteBefore)
  h.hooks.isAdmin = false
  assert.equal((await read()).body.error.code, 'WORKFRONT_ADMIN_REQUIRED')
  const status = await h.action(healthParams('getTenantSubscriptionStatus', connection))
  assert.deepEqual(status.body.data, {
    tenantId: connection.tenantId, connectionId: connection.connectionId,
    imsOrgId: ORG, workfrontHost: host, isAdmin: false, submissionAllowed: true
  })
  assert.equal(h.calls.filter(call => call.headers.sessionID).length, remoteBefore)
  await tenantReadiness(config, connection, { subscriptionStore: store })
  const submission = healthParams('getTenantSubscriptionHealth', connection)
  submission.__ow_body = encoded({ operation: 'getTenantSubmissionContext' })
  assert.equal((await h.action(submission)).body.data.submission.allowed, true)
  for (const field of ['host', 'connectionId', 'tenantId', 'sessionID']) {
    const request = healthParams('getTenantSubscriptionHealth', connection)
    request.__ow_body = encoded({ operation: 'getTenantSubscriptionHealth', [field]: 'untrusted' })
    assert.equal((await h.action(request)).statusCode, 400)
  }
  const foreign = healthParams('getTenantSubscriptionHealth', connection)
  foreign.__ow_headers['x-gw-ims-org-id'] = ORG_B
  assert.notEqual((await h.action(foreign)).statusCode, 200)
  h.hooks.isAdmin = true
  h.hooks.remote = async () => json({}, 403)
  const staleAdmin = await h.action(healthParams('getTenantSubscriptionStatus', connection))
  assert.equal(staleAdmin.body.data.submissionAllowed, true)
  assert.equal(staleAdmin.body.data.health.status, 'unavailable')
})

test('role-aware status checks current admin grant read-only, stays silent when healthy and bounds attempts across callers', async () => {
  const h = harness()
  const connection = await h.activate()
  await h.provision(connection)
  const request = healthParams('getTenantSubscriptionStatus', connection)
  const before = h.calls.length
  const response = await h.action(request)
  assert.equal(response.statusCode, 200)
  assert.deepEqual(response.body.data, {
    tenantId: connection.tenantId, connectionId: connection.connectionId,
    imsOrgId: ORG, workfrontHost: host, isAdmin: true, submissionAllowed: true
  })
  const checks = h.calls.slice(before).filter(call => call.headers.sessionID)
  assert.equal(checks.length, 2)
  assert.ok(checks.every(call => call.method === 'GET' && call.headers.sessionID === SESSION))
  assert.ok(h.calls.slice(before).filter(call => new URL(call.url).hostname === host && !call.headers.sessionID)
    .every(call => call.headers.Authorization === `Bearer ${grant}`))
  const attempts = h.calls.filter(call => call.headers.sessionID).length
  assert.equal((await h.action(request)).body.data.health, undefined)
  assert.equal(h.calls.filter(call => call.headers.sessionID).length, attempts)
  const store = h.store()
  const saved = await store.get(store.route(connection))
  saved.data.lastCheckAttemptAt = Date.now() - 60001
  await store.save(saved.data, saved.etag)
  h.hooks.remote = async () => json({}, 403)
  const unavailable = await h.action(request)
  assert.equal(unavailable.body.data.submissionAllowed, true)
  assert.equal(unavailable.body.data.health.status, 'unavailable')
  assert.deepEqual(unavailable.body.data.health.subscriptions[1].diagnostic, {
    stage: 'lookup', code: 'SUBSCRIPTION_REQUEST_REJECTED', httpStatus: 403, reason: 'http_error'
  })
  const failedAttempts = h.calls.filter(call => call.headers.sessionID).length
  assert.equal((await h.action(request)).statusCode, 200)
  assert.equal(h.calls.filter(call => call.headers.sessionID).length, failedAttempts)
  assert.equal(h.calls.filter(call => call.headers.sessionID && call.method !== 'GET').length, 2)
  assert.equal(JSON.stringify([...h.records.values(), ...h.logs, response.body]).includes(SESSION), false)
})

test('role-aware status reveals actionable missing or disabled health only to current administrators', async () => {
  for (const problem of ['missing', 'disabled']) {
    const h = harness()
    const connection = await h.activate()
    await h.provision(connection)
    if (problem === 'missing') h.subscriptions.delete('subscription-1')
    else h.subscriptions.get('subscription-1').subscription_url.disabled_at = '2026-01-01'
    const request = healthParams('getTenantSubscriptionStatus', connection)
    const response = await h.action(request)
    assert.equal(response.statusCode, 200)
    assert.equal(response.body.data.isAdmin, true)
    assert.equal(response.body.data.submissionAllowed, false)
    assert.equal(response.body.data.health.subscriptions[0].status, problem)
    assert.ok(response.body.data.health.subscriptions[0].message.includes('administrator') ||
      response.body.data.health.subscriptions[0].message.includes('Administrator'))
    h.hooks.isAdmin = false
    const attempts = h.calls.filter(call => call.headers.sessionID).length
    const ordinary = await h.action(request)
    assert.deepEqual(Object.keys(ordinary.body.data).sort(),
      ['tenantId', 'connectionId', 'imsOrgId', 'workfrontHost', 'isAdmin', 'submissionAllowed'].sort())
    assert.equal(ordinary.body.data.submissionAllowed, false)
    assert.equal(h.calls.filter(call => call.headers.sessionID).length, attempts)
    h.hooks.remote = async () => json({}, 403)
    h.hooks.isAdmin = true
    await h.action(healthParams('checkTenantSubscriptionHealth', connection))
    h.hooks.isAdmin = false
    assert.equal((await h.action(request)).body.data.submissionAllowed, false)
    await assert.rejects(tenantReadiness(config, connection, { subscriptionStore: h.store() }),
      { code: 'TENANT_SUBMISSION_NOT_READY' })
    assert.equal(h.calls.filter(call => call.headers.sessionID && call.method !== 'GET').length, 2)
  }
})

test('administrator verification failures expose safe lookup/list diagnostics without blocking ordinary users or leaking provider content', async () => {
  const cases = [
    { name: 'lookup status', stage: 'lookup', reason: 'http_error', httpStatus: 400,
      response: () => json({ error: `private-provider-${SESSION}` }, 400) },
    { name: 'lookup body error', stage: 'lookup', reason: 'error_response', httpStatus: 200,
      response: () => json({ error: `private-provider-${SESSION}` }) },
    { name: 'lookup non-JSON', stage: 'lookup', reason: 'non_json', httpStatus: 200,
      response: () => new Response(`private-provider-${SESSION}`) },
    { name: 'lookup invalid JSON', stage: 'lookup', reason: 'invalid_json', httpStatus: 200,
      response: () => new Response(`private-provider-${SESSION}`, { headers: { 'Content-Type': 'application/json' } }) },
    { name: 'lookup transport', stage: 'lookup', reason: 'transport', httpStatus: null,
      response: () => { throw new TypeError(`private-provider-${SESSION}`) } },
    { name: 'list status', stage: 'list', reason: 'http_error', httpStatus: 403,
      response: () => json({ error: `private-provider-${SESSION}` }, 403) },
    { name: 'list format', stage: 'list', reason: 'unrecognized_list', httpStatus: 200,
      response: () => json({ private: `private-provider-${SESSION}` }) },
    { name: 'list pagination', stage: 'list', reason: 'inconsistent_pagination', httpStatus: 200,
      response: () => json({ data: [], page: 1, limit: 100, page_count: 2, total_count: 101 }) }
  ]
  for (const scenario of cases) {
    const h = harness()
    const connection = await h.activate()
    await h.provision(connection)
    const original = structuredClone(h.subscriptions.get('subscription-2'))
    if (scenario.stage === 'list') h.subscriptions.delete('subscription-2')
    h.hooks.remote = async url =>
      (scenario.stage === 'list' ? url.search : url.pathname.endsWith('/subscription-2')) ? scenario.response() : undefined
    const response = await h.action(healthParams('getTenantSubscriptionStatus', connection))
    assert.equal(response.statusCode, 200, scenario.name)
    assert.equal(response.body.data.isAdmin, true)
    assert.equal(response.body.data.submissionAllowed, true)
    assert.equal(response.body.data.health.subscriptions[0].status, 'healthy')
    const problem = response.body.data.health.subscriptions[1]
    assert.equal(problem.status, 'unavailable')
    assert.equal(problem.diagnostic.stage, scenario.stage)
    assert.equal(problem.diagnostic.reason, scenario.reason)
    assert.equal(problem.diagnostic.httpStatus, scenario.httpStatus)
    assert.match(problem.diagnostic.code, /^SUBSCRIPTION_/)
    const saved = (await h.store().get(h.store().route(connection))).data
    assert.deepEqual(saved.subscriptions.DOCV.health.diagnostic, problem.diagnostic)
    assert.equal(JSON.stringify([response.body, ...h.records.values(), ...h.logs]).includes('private-provider-'), false)
    assert.equal(JSON.stringify(response.body).includes(SESSION), false)
    h.hooks.isAdmin = false
    const ordinary = await h.action(healthParams('getTenantSubscriptionStatus', connection))
    assert.equal(ordinary.body.data.submissionAllowed, true)
    assert.equal(ordinary.body.data.health, undefined)
    assert.equal(JSON.stringify(ordinary.body).includes('diagnostic'), false)
    assert.equal(h.calls.filter(call => call.headers.sessionID && call.method === 'POST').length, 2)
    await tenantReadiness(config, connection, { subscriptionStore: h.store() })
    delete h.hooks.remote
    h.subscriptions.set('subscription-2', original)
    h.hooks.isAdmin = true
    const recovered = await h.action(healthParams('checkTenantSubscriptionHealth', connection))
    assert.equal(recovered.body.data.subscriptions[1].status, 'healthy')
    assert.equal(recovered.body.data.subscriptions[1].diagnostic, undefined)
    const quiet = await h.action(healthParams('getTenantSubscriptionStatus', connection))
    assert.equal(quiet.body.data.health, undefined)
  }
})

test('a missing subscription is confirmed across complete paginated results before a repair can create its replacement', async () => {
  const h = harness()
  const connection = await h.activate()
  await h.provision(connection)
  h.subscriptions.delete('subscription-2')
  const rows = [...h.subscriptions.values(), ...Array.from({ length: 100 }, (_, index) => ({
    id: `unrelated-${index}`, url: `https://unrelated.example/${index}`
  }))]
  h.hooks.remote = async url => {
    if (!url.search) return undefined
    const page = Number(url.searchParams.get('page'))
    return json({ data: rows.slice((page - 1) * 100, page * 100), page, limit: 100, page_count: 2, total_count: rows.length })
  }
  const checked = await h.action(healthParams('getTenantSubscriptionStatus', connection))
  assert.equal(checked.body.data.submissionAllowed, false)
  assert.equal(checked.body.data.health.subscriptions[1].status, 'missing')
  assert.equal(h.calls.filter(call => call.headers.sessionID && call.method === 'POST').length, 2)
  const repaired = await h.action(healthParams('repairTenantSubscriptions', connection))
  assert.equal(repaired.body.data.status, 'healthy')
  assert.equal(h.calls.filter(call => call.headers.sessionID && call.method === 'POST').length, 3)
})

test('observed subscriptions/meta envelopes confirm absence only after all pages, including a full final page', async () => {
  for (const count of [0, 100, 101]) {
    const h = harness()
    const connection = await h.activate()
    await h.provision(connection)
    h.subscriptions.delete('subscription-2')
    const rows = Array.from({ length: count }, (_, index) => ({
      id: `unrelated-${index}`, url: `https://unrelated.example/${index}`
    }))
    const requested = []
    h.hooks.remote = async url => {
      if (!url.search) return undefined
      const page = Number(url.searchParams.get('page'))
      requested.push(page)
      return json({ subscriptions: rows.slice((page - 1) * 100, page * 100),
        meta: { page, limit: 100, page_count: Math.ceil(count / 100), total_count: count } })
    }
    const checked = await h.action(healthParams('getTenantSubscriptionStatus', connection))
    assert.equal(checked.body.data.submissionAllowed, false)
    assert.equal(checked.body.data.health.subscriptions[1].status, 'missing')
    assert.deepEqual(requested, count > 100 ? [1, 2] : [1])
    assert.equal(h.calls.filter(call => call.headers.sessionID && call.method === 'POST').length, 2)
    requested.length = 0
    const repaired = await h.action(healthParams('repairTenantSubscriptions', connection))
    assert.equal(repaired.body.data.status, 'healthy')
    assert.equal(h.calls.filter(call => call.headers.sessionID && call.method === 'POST').length, 3)
    assert.deepEqual(requested, count > 100 ? [1, 2] : [1])
  }
})

test('observed list envelopes cannot hide an existing managed callback on a later page', async () => {
  const h = harness()
  const connection = await h.activate()
  await h.provision(connection)
  const original = h.subscriptions.get('subscription-2')
  h.subscriptions.delete('subscription-2')
  const rows = [...Array.from({ length: 100 }, (_, index) => ({
    id: `unrelated-${index}`, url: `https://unrelated.example/${index}`
  })), { ...original, id: 'different-provider-id' }]
  h.hooks.remote = async url => {
    if (!url.search) return undefined
    const page = Number(url.searchParams.get('page'))
    return json({ subscriptions: rows.slice((page - 1) * 100, page * 100),
      meta: { page, limit: 100, page_count: 2, total_count: rows.length } })
  }
  const repaired = await h.action(healthParams('repairTenantSubscriptions', connection))
  assert.equal(repaired.body.data.subscriptions[1].status, 'mismatch')
  assert.equal(repaired.body.data.submissionAllowed, false)
  assert.equal(h.calls.filter(call => call.headers.sessionID && call.method === 'POST').length, 2)
})

test('invalid or changing subscriptions/meta pagination never authorizes replacement', async () => {
  for (const scenario of ['no-meta', 'no-rows', 'wrong-page', 'short-page', 'changing-total']) {
    const h = harness()
    const connection = await h.activate()
    await h.provision(connection)
    h.subscriptions.delete('subscription-2')
    h.hooks.remote = async url => {
      if (!url.search) return undefined
      const page = Number(url.searchParams.get('page'))
      const meta = { page, limit: 100, page_count: 2, total_count: scenario === 'changing-total' && page === 2 ? 102 : 101 }
      const subscriptions = Array.from({ length: page === 1 ? 100 : meta.total_count - 100 }, (_, index) => ({
        id: `unrelated-${page}-${index}`, url: `https://unrelated.example/${page}/${index}`
      }))
      if (scenario === 'no-meta') return json({ subscriptions })
      if (scenario === 'no-rows') return json({ subscriptions: null, meta })
      if (scenario === 'wrong-page') meta.page = 3
      if (scenario === 'short-page') subscriptions.pop()
      return json({ subscriptions, meta })
    }
    const repaired = await h.action(healthParams('repairTenantSubscriptions', connection))
    assert.equal(repaired.body.data.subscriptions[1].status, 'unavailable', scenario)
    assert.equal(repaired.body.data.submissionAllowed, true)
    assert.equal(h.calls.filter(call => call.headers.sessionID && call.method === 'POST').length, 2)
  }
})

test('an exhaustively empty first page accepts zero or one total pages without turning malformed metadata into absence', async () => {
  for (const pageCount of [0, 1, -1, 2]) {
    const h = harness()
    const connection = await h.activate()
    await h.provision(connection)
    h.subscriptions.clear()
    h.hooks.remote = async url => url.search ? json({
      data: [], page: 1, limit: 100, page_count: pageCount, total_count: 0
    }) : undefined
    const checked = await h.action(healthParams('getTenantSubscriptionStatus', connection))
    const valid = pageCount === 0 || pageCount === 1
    assert.equal(checked.body.data.submissionAllowed, !valid)
    assert.ok(checked.body.data.health.subscriptions.every(item => item.status === (valid ? 'missing' : 'unavailable')))
    assert.equal(h.calls.filter(call => call.headers.sessionID && call.method === 'POST').length, 2)
  }
})

test('status without subscription setup never creates records or provider registrations for either role', async () => {
  const h = harness()
  const connection = await h.activate()
  const before = [...h.records.entries()]
  for (const isAdmin of [false, true]) {
    h.hooks.isAdmin = isAdmin
    const response = await h.action(healthParams('getTenantSubscriptionStatus', connection))
    assert.equal(response.statusCode, 200)
    assert.equal(response.body.data.isAdmin, isAdmin)
    assert.equal(response.body.data.submissionAllowed, false)
    assert.equal(response.body.data.health?.status, isAdmin ? 'not_configured' : undefined)
    assert.deepEqual([...h.records.entries()], before)
    assert.equal(h.calls.some(call => call.headers.sessionID), false)
  }
})

test('status rejects role, identity and tenant spoofing, including injected principal shortcuts and malformed sessions', async () => {
  const h = harness()
  const connection = await h.activate()
  const request = healthParams('getTenantSubscriptionStatus', connection)
  for (const field of ['host', 'tenantId', 'connectionId', 'isAdmin', 'sessionID', 'health']) {
    assert.equal((await h.action({ ...request,
      __ow_body: encoded({ operation: 'getTenantSubscriptionStatus', [field]: true }) })).statusCode, 400)
  }
  const injected = h.actionWith({
    verifyTenantPrincipal: async () => ({ subject: 'spoofed-admin', organizationIds: [ORG] })
  })
  for (const isAdmin of [undefined, 'true', 1]) {
    h.hooks.session = { isAdmin }
    assert.equal((await injected(request)).body.error.code, 'WORKFRONT_SETUP_RESPONSE_INVALID')
  }
  h.hooks.session = { customerID: 'b'.repeat(32) }
  assert.equal((await injected(request)).body.error.code, 'WORKFRONT_CUSTOMER_MISMATCH')
  h.hooks.session = { customerID: 'b'.repeat(32) }
  h.hooks.customer = { ID: 'b'.repeat(32) }
  assert.equal((await injected(request)).body.error.code, 'TENANT_CONNECTION_MISMATCH')
  delete h.hooks.session
  delete h.hooks.customer
  h.hooks.isAdmin = false
  assert.equal((await injected(request)).body.data.isAdmin, false)
  assert.equal((await injected(healthParams('getTenantSubscriptionHealth', connection))).body.error.code, 'WORKFRONT_ADMIN_REQUIRED')
  const foreign = healthParams('getTenantSubscriptionStatus', connection)
  foreign.__ow_headers['x-gw-ims-org-id'] = ORG_B
  assert.notEqual((await h.action(foreign)).statusCode, 200)
  h.hooks.isAdmin = true
  h.hooks.sessionStatus = 401
  assert.equal((await h.action(request)).body.error.code, 'WORKFRONT_TOKEN_INVALID')
  delete h.hooks.sessionStatus
  h.hooks.sessionId = undefined
  assert.equal((await h.action(request)).body.error.code, 'SUBSCRIPTION_SESSION_UNAVAILABLE')
  assert.equal(h.calls.some(call => call.headers.sessionID), false)
})

test('status during a concurrent admin check returns a safe snapshot without hiding unrelated failures', async () => {
  const h = harness()
  const connection = await h.activate()
  await h.provision(connection)
  let release
  let entered
  const waiting = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { entered = resolve })
  h.hooks.remote = async () => { entered(); await waiting }
  const checking = h.action(healthParams('checkTenantSubscriptionHealth', connection))
  await started
  const status = await h.action(healthParams('getTenantSubscriptionStatus', connection))
  assert.equal(status.statusCode, 200)
  assert.equal(status.body.data.submissionAllowed, true)
  assert.equal(status.body.data.health, undefined)
  release()
  await checking
  const store = h.store()
  const repairing = await store.get(store.route(connection))
  repairing.data.claim = { id: 'ongoing-repair', expiresAt: Date.now() + 60000 }
  repairing.data.subscriptions.DOCU = {
    ...repairing.data.subscriptions.DOCU, phase: 'creating', id: null,
    health: { ...repairing.data.subscriptions.DOCU.health, status: 'unknown', condition: 'unknown' }
  }
  await store.save(repairing.data, repairing.etag)
  const uncertain = await h.action(healthParams('getTenantSubscriptionStatus', connection))
  assert.equal(uncertain.statusCode, 200)
  assert.equal(uncertain.body.data.submissionAllowed, false)
  assert.equal(uncertain.body.data.health.subscriptions[0].repairStatus, 'unknown')
  h.hooks.storage = async () => json({}, 503)
  assert.equal((await h.action(healthParams('getTenantSubscriptionStatus', connection))).statusCode, 503)
})

test('provider inability warns but preserves last authoritative admission, and cannot erase known disabled or frozen state', async () => {
  const h = harness()
  const connection = await h.activate()
  await h.provision(connection)
  const check = () => h.action(healthParams('checkTenantSubscriptionHealth', connection))
  const initial = (await h.action(healthParams('getTenantSubscriptionHealth', connection))).body.data
  const admission = await tenantReadiness(config, connection, { subscriptionStore: h.store() })
  for (const failure of [
    () => json({}, 403),
    () => json({ error: { code: 'AccessDeniedException', message: 'private permission diagnostic' } }),
    () => { throw new TypeError('private timeout diagnostic') }
  ]) {
    h.hooks.remote = async () => failure()
    const response = await check()
    assert.equal(response.statusCode, 200)
    assert.equal(response.body.data.status, 'unavailable')
    assert.equal(response.body.data.submissionAllowed, true)
    assert.ok(response.body.data.subscriptions.every(item => item.repairStatus === 'idle'))
    assert.deepEqual(response.body.data.subscriptions.map(item => item.lastHealthyAt),
      initial.subscriptions.map(item => item.lastHealthyAt))
    await tenantReadiness(config, connection, { subscriptionStore: h.store() })
  }
  delete h.hooks.remote
  h.subscriptions.get('subscription-1').subscription_url.disabled_at = '2026-01-01'
  h.subscriptions.get('subscription-2').subscription_url.frozen_at = '2026-01-01'
  const bad = await check()
  assert.equal(bad.body.data.status, 'attention_required')
  assert.deepEqual(bad.body.data.subscriptions.map(item => item.status), ['disabled', 'frozen'])
  assert.equal(bad.body.data.submissionAllowed, false)
  const gap = bad.body.data.possibleGapSince
  h.hooks.remote = async () => json({}, 403)
  const unreadable = await check()
  assert.equal(unreadable.body.data.status, 'unavailable')
  assert.equal(unreadable.body.data.submissionAllowed, false)
  assert.equal(unreadable.body.data.possibleGapSince, gap)
  await assert.rejects(tenantReadiness(config, connection, { subscriptionStore: h.store() }),
    { code: 'TENANT_SUBMISSION_NOT_READY' })
  delete h.hooks.remote
  const repair = await h.action(healthParams('repairTenantSubscriptions', connection))
  assert.equal(repair.body.data.submissionAllowed, false)
  assert.ok(repair.body.data.subscriptions.every(item => item.repairStatus === 'required' && item.message.includes('Manual')))
  assert.equal(h.calls.filter(call => call.headers.sessionID && call.method !== 'GET').length, 2)
  h.subscriptions.get('subscription-1').subscription_url.disabled_at = null
  h.subscriptions.get('subscription-2').subscription_url.frozen_at = null
  const recovered = await check()
  assert.equal(recovered.body.data.submissionAllowed, true)
  assert.equal(recovered.body.data.possibleGapSince, gap)
  assert.equal((await tenantReadiness(config, connection, { subscriptionStore: h.store() })).revision, admission.revision)
})

test('a concurrent recheck does not conceal the last failed administrator verification', async () => {
  const h = harness()
  const connection = await h.activate()
  await h.provision(connection)
  h.hooks.remote = async () => json({}, 500)
  await h.action(healthParams('checkTenantSubscriptionHealth', connection))
  let release
  let entered
  const waiting = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { entered = resolve })
  h.hooks.remote = async () => { entered(); await waiting }
  const checking = h.action(healthParams('checkTenantSubscriptionHealth', connection))
  await started
  const during = await h.action(healthParams('getTenantSubscriptionStatus', connection))
  release()
  await checking
  assert.equal(during.body.data.submissionAllowed, true)
  assert.equal(during.body.data.health.status, 'unavailable')
  assert.equal(during.body.data.health.subscriptions[1].diagnostic.httpStatus, 500)
  assert.equal((await h.action(healthParams('getTenantSubscriptionStatus', connection))).body.data.health, undefined)
})

test('missing replacement requires 404 plus exhaustive scan, journals intent and retains old authenticated receiver IDs and gaps', async () => {
  const h = harness()
  const connection = await h.activate()
  await h.provision(connection)
  const oldDelivery = webhookParams(h, 'subscription-1')
  const original = structuredClone(h.subscriptions.get('subscription-1'))
  h.subscriptions.delete('subscription-1')
  h.hooks.remote = async url => url.search ? json({}, 403) : undefined
  const unavailable = await h.action(healthParams('repairTenantSubscriptions', connection))
  assert.equal(unavailable.body.data.status, 'unavailable')
  assert.equal(unavailable.body.data.submissionAllowed, true)
  assert.equal(h.calls.filter(call => call.headers.sessionID && call.method === 'POST').length, 2)
  delete h.hooks.remote
  const missing = await h.action(healthParams('checkTenantSubscriptionHealth', connection))
  assert.equal(missing.body.data.subscriptions[0].status, 'missing')
  assert.equal(missing.body.data.submissionAllowed, false)
  const gap = missing.body.data.possibleGapSince
  h.hooks.afterCreate = async () => {
    const saved = (await h.store().get(h.store().route(connection))).data
    assert.equal(saved.subscriptions.DOCU.phase, 'creating')
    assert.equal(saved.subscriptions.DOCU.health.condition, 'unknown')
    assert.deepEqual(saved.subscriptions.DOCU.previousIds, ['subscription-1'])
    await assert.rejects(tenantReadiness(config, connection, { subscriptionStore: h.store() }),
      { code: 'TENANT_SUBMISSION_NOT_READY' })
  }
  const repaired = await h.action(healthParams('repairTenantSubscriptions', connection))
  assert.equal(repaired.statusCode, 200)
  assert.equal(repaired.body.data.status, 'healthy')
  assert.equal(repaired.body.data.submissionAllowed, true)
  assert.equal(repaired.body.data.possibleGapSince, gap)
  assert.equal(h.calls.filter(call => call.headers.sessionID && call.method === 'POST').length, 3)
  assert.equal(h.calls.some(call => call.method === 'DELETE'), false)
  assert.equal(h.subscriptions.get('subscription-3').url, original.url)
  const receiver = createWebhook(config, undefined, { files: h.files, fetch: h.storageFetch, logger })
  assert.equal((await receiver(oldDelivery)).statusCode, 200)
  const observed = (await h.action(healthParams('getTenantSubscriptionHealth', connection))).body.data
  assert.ok(observed.subscriptions[0].firstObservedAt > 0)
  assert.ok(observed.subscriptions[0].lastObservedAt >= observed.subscriptions[0].firstObservedAt)
})

test('repair cannot adopt unrelated exact-URL bindings or recreate on ambiguous lists and uncertain replacement creates', async () => {
  for (const mode of ['foreign', 'duplicate', 'malformed', 'unknown-create']) {
    const h = harness()
    const connection = await h.activate()
    await h.provision(connection)
    const original = structuredClone(h.subscriptions.get('subscription-1'))
    h.subscriptions.delete('subscription-1')
    if (mode === 'foreign') h.subscriptions.set('foreign', { ...original, id: 'foreign', customerId: 'b'.repeat(32) })
    if (mode === 'duplicate') {
      h.subscriptions.set('duplicate-1', { ...original, id: 'duplicate-1' })
      h.subscriptions.set('duplicate-2', { ...original, id: 'duplicate-2' })
    }
    if (mode === 'foreign') h.hooks.remote = async url => url.search ? json([...h.subscriptions.values()]) : undefined
    if (mode === 'malformed') h.hooks.remote = async url => url.search ? json({ unexpected: [] }) : undefined
    if (mode === 'unknown-create') h.hooks.afterCreate = async () => { throw new TypeError('Lost acknowledgement') }
    const first = await h.action(healthParams('repairTenantSubscriptions', connection))
    assert.equal(first.statusCode, 200)
    assert.equal(first.body.data.submissionAllowed, mode === 'malformed', mode)
    assert.equal(h.calls.filter(call => call.headers.sessionID && call.method === 'POST').length,
      mode === 'unknown-create' ? 3 : 2)
    if (mode === 'unknown-create') {
      assert.equal(first.body.data.subscriptions[0].status, 'unknown')
      delete h.hooks.afterCreate
      const recovered = await h.action(healthParams('repairTenantSubscriptions', connection))
      assert.equal(recovered.body.data.submissionAllowed, true)
      assert.ok(recovered.body.data.possibleGapSince > 0)
      assert.equal(h.calls.filter(call => call.headers.sessionID && call.method === 'POST').length, 3)
    }
  }
})

test('admin health operations require fresh admin identity and exact immutable IDs before reads or writes', async () => {
  const h = harness()
  const connection = await h.activate()
  await h.provision(connection)
  for (const operation of ['checkTenantSubscriptionHealth', 'repairTenantSubscriptions']) {
    const before = h.calls.filter(call => call.headers.sessionID).length
    const wrong = healthParams(operation, { ...connection, connectionId: 'different-connection-identity' })
    assert.equal((await h.action(wrong)).body.error.code, 'TENANT_CONNECTION_CHANGED')
    const extra = healthParams(operation, connection)
    extra.__ow_body = encoded({ ...JSON.parse(Buffer.from(extra.__ow_body, 'base64')), url: 'https://unrelated.example' })
    assert.equal((await h.action(extra)).statusCode, 400)
    h.hooks.isAdmin = false
    assert.equal((await h.action(healthParams(operation, connection))).body.error.code, 'WORKFRONT_ADMIN_REQUIRED')
    h.hooks.isAdmin = true
    assert.equal(h.calls.filter(call => call.headers.sessionID).length, before)
  }
})

test('check-only reconciles uncertain owned IDs without provider writes, while repair completes partial setup and supported v2 upgrade', async () => {
  const h = harness()
  const connection = await h.activate()
  h.hooks.afterCreate = async () => { throw new TypeError('Lost acknowledgement') }
  await assert.rejects(h.provision(connection), { code: 'SUBSCRIPTION_OUTCOME_UNKNOWN' })
  delete h.hooks.afterCreate
  const checked = await h.action(healthParams('checkTenantSubscriptionHealth', connection))
  assert.equal(checked.statusCode, 200)
  assert.deepEqual(checked.body.data.subscriptions.map(item => item.status), ['healthy', 'not_configured'])
  assert.equal(checked.body.data.submissionAllowed, false)
  assert.equal(h.calls.filter(call => call.headers.sessionID && call.method !== 'GET').length, 1)
  const partial = await h.action(healthParams('repairTenantSubscriptions', connection))
  assert.equal(partial.body.data.submissionAllowed, true)
  assert.equal(h.subscriptions.size, 2)
  h.subscriptions.get('subscription-1').version = 'v1'
  const outdated = await h.action(healthParams('checkTenantSubscriptionHealth', connection))
  assert.equal(outdated.body.data.subscriptions[0].status, 'mismatch')
  assert.equal(outdated.body.data.submissionAllowed, false)
  assert.equal(h.calls.filter(call => call.headers.sessionID && call.method === 'PUT').length, 0)
  const repaired = await h.action(healthParams('repairTenantSubscriptions', connection))
  assert.equal(repaired.body.data.submissionAllowed, true)
  assert.equal(h.calls.filter(call => call.headers.sessionID && call.method === 'PUT').length, 1)
})

test('connection claims exclude concurrent checks and repairs without stale health overwrites', async () => {
  const h = harness()
  const connection = await h.activate()
  await h.provision(connection)
  let release
  let entered
  const waiting = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { entered = resolve })
  h.hooks.remote = async (url, options) => {
    if (url.pathname.endsWith('/subscription-1') && options.method === 'GET') {
      entered()
      await waiting
    }
  }
  const checking = h.action(healthParams('checkTenantSubscriptionHealth', connection))
  await started
  const competing = await h.action(healthParams('repairTenantSubscriptions', connection))
  assert.equal(competing.body.error.code, 'TENANT_SUBSCRIPTIONS_BUSY')
  release()
  assert.equal((await checking).body.data.status, 'healthy')
  assert.equal((await h.action(healthParams('getTenantSubscriptionHealth', connection))).body.data.status, 'healthy')
  assert.equal(h.calls.filter(call => call.headers.sessionID && call.method === 'POST').length, 2)
})

test('an expired check claim is fenced from overwriting a subsequent completed missing-registration repair', async () => {
  const h = harness()
  const connection = await h.activate()
  await h.provision(connection)
  let release
  let entered
  let pause = true
  const waiting = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { entered = resolve })
  h.hooks.remote = async (url, options) => {
    if (pause && url.pathname.endsWith('/subscription-1') && options.method === 'GET') {
      pause = false
      const staleResponse = json(h.subscriptions.get('subscription-1'))
      entered()
      await waiting
      return staleResponse
    }
  }
  const checking = h.action(healthParams('checkTenantSubscriptionHealth', connection))
  await started
  const store = h.store()
  const claimed = await store.get(store.route(connection))
  claimed.data.claim.expiresAt = Date.now() - 1
  await store.save(claimed.data, claimed.etag)
  h.subscriptions.delete('subscription-1')
  const repaired = await h.action(healthParams('repairTenantSubscriptions', connection))
  assert.equal(repaired.body.data.submissionAllowed, true)
  release()
  assert.equal((await checking).body.error.code, 'TENANT_REGISTRY_BUSY')
  const final = await store.get(store.route(connection))
  assert.equal(final.data.claim, null)
  assert.equal(final.data.subscriptions.DOCU.id, 'subscription-3')
  assert.equal(final.data.subscriptions.DOCU.health.condition, 'healthy')
  assert.ok(final.data.possibleGapSince > 0)
})

test('legacy numeric delivery is first-only until a genuine new event supplies the last timestamp', async () => {
  const h = harness()
  const connection = await h.activate()
  await h.provision(connection)
  const store = h.store()
  const route = store.route(connection)
  const first = Date.now() - 86400000
  h.records.set(store.inboxKey(route), {
    body: JSON.stringify({ version: 1, events: [], delivery: { DOCU: first, DOCV: null } }), etag: '"legacy-inbox"'
  })
  const read = () => h.action(healthParams('getTenantSubscriptionHealth', connection))
  const initial = (await read()).body.data.subscriptions[0]
  assert.equal(initial.firstObservedAt, first)
  assert.equal(initial.lastObservedAt, null)
  await h.action(healthParams('checkTenantSubscriptionHealth', connection))
  assert.equal((await read()).body.data.subscriptions[0].lastObservedAt, null)
  const receiver = createWebhook(config, undefined, { files: h.files, fetch: h.storageFetch, logger })
  assert.equal((await receiver(webhookParams(h, 'subscription-1'))).statusCode, 200)
  const observed = (await read()).body.data.subscriptions[0]
  assert.equal(observed.firstObservedAt, first)
  assert.ok(observed.lastObservedAt > first)
})

test('experimental admission uses both saved registrations, not observed delivery, and exposes only bound capabilities', async () => {
    const h = harness()
    const connection = await h.activate()
    await h.provision(connection)
    const store = h.store()
    const first = await tenantReadiness(config, connection, { subscriptionStore: store })
    assert.equal(first.policy, POLICY)
    assert.equal(first.revision, (await tenantReadiness(config, connection, { subscriptionStore: store })).revision)
    assert.ok(first.expiresAt > Date.now() && first.expiresAt <= Date.now() + 60000)
    assert.deepEqual((await store.inbox(store.route(connection))).data.delivery, { DOCU: null, DOCV: null })
    const request = params({ operation: 'getTenantSubmissionContext' })
    request.__ow_headers['x-gw-ims-org-id'] = ORG
    const response = await h.action(request)
    assert.equal(response.statusCode, 200)
    assert.equal(response.body.data.tenantId, connection.tenantId)
    assert.equal(response.body.data.connectionId, connection.connectionId)
    assert.equal(response.body.data.workfrontHost, host)
    assert.equal(response.body.data.submission.allowed, true)
    assert.equal(response.body.data.submission.policy, POLICY)
    assert.deepEqual(response.body.data.upload, {
      maxBytes: config.upload.maxBytes, contentTypes: config.upload.contentTypes
    })
    request.__ow_body = encoded({ operation: 'getTenantSubmissionContext', includeUploadConcurrency: true })
    const concurrencyOnly = (await h.action(request)).body.data.upload
    assert.deepEqual(concurrencyOnly.concurrency, { perUser: 3, perTenant: 6 })
    assert.equal(concurrencyOnly.workerAttachment, undefined)
    assert.equal(concurrencyOnly.inlineMaxRequestBytes, undefined)
    request.__ow_body = encoded({ operation: 'getTenantSubmissionContext', includeUploadConcurrency: true, includeWorkerAttachment: true })
    assert.equal((await h.action(request)).body.data.upload.workerAttachment, true)
    request.__ow_body = encoded({ operation: 'getTenantSubmissionContext', includeInlineUpload: true })
    assert.equal((await h.action(request)).body.data.upload.inlineMaxRequestBytes, 65536)
    request.__ow_body = encoded({ operation: 'getTenantContext', includeUploadConcurrency: true })
    const contextResponse = await h.action(request)
    assert.equal(contextResponse.statusCode, 200)
    assert.equal(contextResponse.body.data.connectionId, connection.connectionId)
    assert.deepEqual(contextResponse.body.data.upload, {
      concurrency: { perUser: 3, perTenant: 6 }
    })
    assert.equal(contextResponse.body.data.submission.allowed, false)
    assert.equal(contextResponse.body.data.submission.code, 'TENANT_SUBMISSION_NOT_READY')
    for (const input of [
      { operation: 'getTenantSubmissionContext', includeUploadConcurrency: 'true' },
      { operation: 'getTenantContext', includeUploadConcurrency: 'true' },
      { operation: 'getTenantSubmissionContext', includeWorkerAttachment: 'true' },
      { operation: 'getTenantContext', includeWorkerAttachment: true },
      { operation: 'getTenantSubmissionContext', includeInlineUpload: 'true' },
      { operation: 'getTenantContext', includeInlineUpload: true },
      { operation: 'getTenantSubmissionContext', maxConcurrentPerUser: 50 }
    ]) {
      request.__ow_body = encoded(input)
      assert.equal((await h.action(request)).statusCode, 400)
    }
    assert.ok(!JSON.stringify(response).includes('tokenDigest'))
    assert.ok(!JSON.stringify(response).includes('ciphertext'))
    const changed = await tenantReadiness({ ...config, upload: { ...config.upload, maxBytes: config.upload.maxBytes - 1 } },
      connection, { subscriptionStore: store })
    assert.notEqual(changed.revision, first.revision)
    const tuned = await tenantReadiness({ ...config, upload: { ...config.upload, maxConcurrentPerUser: 2 } },
      connection, { subscriptionStore: store })
    assert.notEqual(tuned.revision, first.revision)
  })

  test('experimental admission rejects absent, partial, future and mismatched registrations and disabled policy', async () => {
    const h = harness()
    const connection = await h.activate()
    const store = h.store()
    const admit = () => tenantReadiness(config, connection, { subscriptionStore: store })
    await assert.rejects(admit(), { code: 'TENANT_SUBMISSION_NOT_READY' })
    await h.provision(connection)
    const saved = await store.get(store.route(connection))
    for (const change of [
      record => { record.subscriptions.DOCV.phase = 'identified'; record.subscriptions.DOCV.checkedAt = null },
      record => { record.subscriptions.DOCU.checkedAt = Date.now() + 600000 },
      record => { record.receiver = 'https://other.example/receiver' },
      record => { record.connection.customerId = 'b'.repeat(32) },
      record => { record.connection.host = 'other.my.workfront.adobe.com' }
    ]) {
      const record = structuredClone(saved.data)
      change(record)
      await store.save(record, (await store.get(record.route)).etag)
      await assert.rejects(admit(), { code: 'TENANT_SUBMISSION_NOT_READY' })
    }
    await store.save(saved.data, (await store.get(saved.data.route)).etag)
    await assert.rejects(tenantReadiness({ ...config, tenantSubmissions: undefined }, connection),
      { code: 'TENANT_SUBMISSION_NOT_READY' })
    await assert.rejects(tenantReadiness(config, { ...connection, connectionId: 'connection-replaced-aaaaaaaa' },
      { subscriptionStore: store }), { code: 'TENANT_CONNECTION_CHANGED' })
    const initial = await admit()
    const record = structuredClone(saved.data)
    record.subscriptions.DOCV.tokenDigest = 'a'.repeat(64)
    await store.save(record, (await store.get(record.route)).etag)
    assert.notEqual((await admit()).revision, initial.revision)
  })

function webhookParams (h, id, value) {
  const subscription = h.subscriptions.get(id)
  return {
    __ow_method: 'post',
    __ow_path: new URL(subscription.url).pathname.split('/workfront-delete-events')[1],
    __ow_headers: { authorization: `Bearer ${h.remoteTokens.get(id)}`, 'content-type': 'application/json' },
    __ow_body: encoded(value ?? event(subscription))
  }
}

function liveSubscriptionShape (value) {
  const health = value.subscription_url
  value.objId = ''
  value.base64Encoding = false
  value.ownerType = 'ADMIN'
  value.userId = null
  value.subscriptionUrl = {
    url: health.url, successes: health.successes, failures: health.failures,
    disabledAt: health.disabled_at, frozenAt: health.frozen_at
  }
  delete value.subscription_url
}

test('fresh administrator setup provisions only the managed pair with ephemeral session authorization and authoritative GETs', async () => {
  const h = harness()
  await h.activate()
  const result = await h.action(params())
  assert.equal(result.statusCode, 200)
  assert.equal(result.body.data.registrationStatus, 'registered')
  assert.equal(result.body.data.submissionAllowed, false)
  assert.deepEqual(result.body.data.subscriptions.map(item => [item.objCode, item.deliveryStatus, item.firstObservedAt]),
    [['DOCU', 'unverified', null], ['DOCV', 'unverified', null]])
  const remote = h.calls.filter(call => new URL(call.url).pathname.includes('/eventsubscription/'))
  assert.deepEqual(remote.map(call => call.method), ['POST', 'GET', 'POST', 'GET'])
  for (const call of remote.filter(call => call.method === 'POST')) {
    const body = JSON.parse(call.body)
    assert.deepEqual(Object.keys(body), ['objCode', 'eventType', 'url', 'authToken'])
    assert.equal(body.eventType, 'DELETE')
    assert.match(body.url, /^https:\/\/synthetic-runtime-namespace\.adobeioruntime\.net\/api\/v1\/web\/expressuraproxy\/workfront-delete-events\/[a-f0-9]{64}\/DOC[UV]$/)
    assert.match(body.authToken, /^[a-f0-9]{64}$/)
  }
  const stored = JSON.stringify([...h.records])
  for (const secret of [grant, SESSION, KEY, ...h.remoteTokens.values()]) {
    assert.ok(!JSON.stringify(result).includes(secret))
    assert.ok(!JSON.stringify(h.logs).includes(secret))
    assert.ok(!stored.includes(secret))
  }
  const repeated = await h.action(params())
  assert.equal(repeated.statusCode, 200)
  assert.equal(h.calls.filter(call => call.method === 'POST' && call.headers.sessionID).length, 2)
})

test('denies ordinary users, missing session credentials, unregistered instances and browser overrides before subscription changes', async () => {
  for (const [hook, code] of [
    [{ isAdmin: false }, 'WORKFRONT_ADMIN_REQUIRED'],
    [{ sessionId: undefined }, 'SUBSCRIPTION_SESSION_UNAVAILABLE'],
    [{ sessionId: 'private\r\nheader' }, 'SUBSCRIPTION_SESSION_UNAVAILABLE']
  ]) {
    const h = harness()
    await h.activate()
    Object.assign(h.hooks, hook)
    assert.equal((await h.action(params())).body.error.code, code)
    assert.equal(h.subscriptions.size, 0)
    assert.equal([...h.records.keys()].filter(key => key.includes('tenant-subscriptions')).length, 0)
  }
  const h = harness()
  assert.equal((await h.action(params())).body.error.code, 'TENANT_NOT_CONFIGURED')
  for (const field of ['url', 'customerId', 'organizationId', 'connectionId', 'authToken', 'sessionID']) {
    assert.equal((await h.action(params({ operation: 'provisionTenantSubscriptions', host, [field]: 'untrusted' }))).statusCode, 400)
  }
  assert.equal(h.subscriptions.size, 0)
})

test('concurrent administrators create one pair and uncertain creates reconcile by exact managed URL without POST replay', async () => {
  const h = harness()
  const connection = await h.activate()
  await Promise.allSettled([h.provision(connection), h.provision(connection)])
  await h.provision(connection)
  assert.equal(h.subscriptions.size, 2)
  const uncertain = harness()
  const binding = await uncertain.activate()
  uncertain.hooks.afterCreate = async () => { throw new TypeError('Private network diagnostic') }
  await assert.rejects(uncertain.provision(binding), { code: 'SUBSCRIPTION_OUTCOME_UNKNOWN', reconciliationRequired: true })
  assert.equal(uncertain.subscriptions.size, 1)
  delete uncertain.hooks.afterCreate
  assert.equal((await uncertain.provision(binding)).registrationStatus, 'registered')
  assert.equal(uncertain.subscriptions.size, 2)
  assert.equal(uncertain.calls.filter(call => call.method === 'POST' && call.headers.sessionID).length, 2)
})

test('a lost storage acknowledgement before POST is never converted into permission to repeat a create', async () => {
  const h = harness()
  const connection = await h.activate()
  h.hooks.afterPut = async (key, options) => {
    if (key.includes('tenant-subscriptions') && JSON.parse(options.body).subscriptions?.DOCU.phase === 'creating') {
      throw new TypeError('Synthetic lost conditional-write acknowledgement')
    }
  }
  await assert.rejects(h.provision(connection), { code: 'TENANT_REGISTRY_UNAVAILABLE', reconciliationRequired: true })
  delete h.hooks.afterPut
  await assert.rejects(h.provision(connection), { code: 'TENANT_SUBSCRIPTIONS_BUSY' })
  const store = h.store()
  const saved = await store.get(store.route(connection))
  saved.data.claim.expiresAt = Date.now() - 1
  await store.save(saved.data, saved.etag)
  await assert.rejects(h.provision(connection), { code: 'SUBSCRIPTION_OUTCOME_UNKNOWN', reconciliationRequired: true })
  assert.equal(h.subscriptions.size, 0)
})

test('a partial pair resumes only the missing definite-rejection slot, never accepts a create acknowledgement as health', async () => {
  const h = harness()
  const connection = await h.activate()
  h.hooks.remote = async (url, options) => options.method === 'POST' && JSON.parse(options.body).objCode === 'DOCV' ? json({}, 403) : undefined
  await assert.rejects(h.provision(connection), { code: 'SUBSCRIPTION_REQUEST_REJECTED', upstreamStatus: 403 })
  assert.equal(h.subscriptions.size, 1)
  const state = (await h.store().get(h.store().route(connection))).data
  assert.equal(state.subscriptions.DOCU.phase, 'registered')
  assert.equal(state.subscriptions.DOCV.phase, 'new')
  delete h.hooks.remote
  await h.provision(connection)
  assert.equal(h.subscriptions.size, 2)
  h.subscriptions.get('subscription-1').subscription_url.disabled_at = '2026-01-01'
  await assert.rejects(h.provision(connection), { code: 'SUBSCRIPTION_CONFIGURATION_MISMATCH' })
  assert.equal(h.subscriptions.size, 2)
})

test('rejects mismatched provider customer, receiver, token suffix, narrowed coverage and missing/frozen health', async () => {
  for (const change of [
    value => { value.customerId = 'b'.repeat(32) },
    value => { value.url += '/wrong' },
    value => { value.authToken = '****zzzz' },
    value => { value.objId = 'd'.repeat(32) },
    value => { value.filters = [{ fieldName: 'ID', fieldValue: 'd'.repeat(32) }] },
    value => { delete value.subscription_url },
    value => { delete value.subscription_url.disabled_at },
    value => { value.subscription_url.frozen_at = '2026-01-01' },
    value => { value.objCode = 'TASK' }
  ]) {
    const h = harness()
    const connection = await h.activate()
    h.hooks.afterCreate = id => change(h.subscriptions.get(id))
    await assert.rejects(h.provision(connection), { code: 'SUBSCRIPTION_CONFIGURATION_MISMATCH' })
    assert.equal(h.subscriptions.size, 1)
  }
})

test('accepts the observed camelCase Workfront GET shape and empty object scope without recreating a saved subscription', async () => {
  const h = harness()
  const connection = await h.activate()
  h.hooks.afterCreate = id => {
    liveSubscriptionShape(h.subscriptions.get(id))
    if (id === 'subscription-1') h.subscriptions.get(id).subscriptionUrl.disabledAt = '2026-01-01'
  }
  await assert.rejects(h.provision(connection), { code: 'SUBSCRIPTION_CONFIGURATION_MISMATCH' })
  h.subscriptions.get('subscription-1').subscriptionUrl.disabledAt = null
  const result = await h.provision(connection)
  assert.equal(result.registrationStatus, 'registered')
  assert.deepEqual(result.subscriptions.map(item => item.deliveryStatus), ['unverified', 'unverified'])
  assert.equal(h.subscriptions.size, 2)
  assert.equal(h.calls.filter(call => call.method === 'POST' && call.headers.sessionID).length, 2)
  await h.provision(connection)
  assert.equal(h.calls.filter(call => call.method === 'POST' && call.headers.sessionID).length, 2)
})

test('camelCase subscription verification still rejects restricted coverage, encoded payloads and disabled, frozen or missing health', async () => {
  for (const [change, check] of [
    [value => { value.objId = 'd'.repeat(32) }, 'objId'],
    [value => { value.objId = '*' }, 'objId'],
    [value => { value.objId = ' ' }, 'objId'],
    [value => { value.filters = [{ fieldName: 'lastUpdatedByID', fieldValue: 'c'.repeat(32), comparison: 'ne' }] }, 'filters'],
    [value => { value.subscriptionUrl.disabledAt = '2026-01-01' }, 'subscriptionUrl.disabledAt'],
    [value => { value.subscriptionUrl.frozenAt = '2026-01-01' }, 'subscriptionUrl.frozenAt'],
    [value => { delete value.subscriptionUrl.disabledAt }, 'subscriptionUrl.disabledAt'],
    [value => { value.subscriptionUrl = null }, 'subscriptionUrl'],
    [value => { value.base64Encoding = true }, 'base64Encoding'],
    [value => { value.ownerType = 'USER' }, 'ownerType'],
    [value => { value.userId = 'c'.repeat(32) }, 'userId']
  ]) {
    const h = harness()
    const connection = await h.activate()
    h.hooks.afterCreate = id => {
      const value = h.subscriptions.get(id)
      liveSubscriptionShape(value)
      change(value)
    }
    await assert.rejects(h.provision(connection), error => {
      assert.equal(error.code, 'SUBSCRIPTION_CONFIGURATION_MISMATCH')
      assert.equal(error.subscriptionChecks.length, 1)
      assert.ok(error.subscriptionChecks[0].startsWith(check + ':'))
      return true
    })
    assert.equal(h.subscriptions.size, 1)
  }
})

test('neither camelCase nor documented snake_case health can hide a disabled alias', async () => {
  for (const nested of [false, true]) {
    const h = harness()
    const connection = await h.activate()
    h.hooks.afterCreate = id => {
      const value = h.subscriptions.get(id)
      liveSubscriptionShape(value)
      if (nested) value.subscriptionUrl.disabled_at = '2026-01-01'
      else value.subscription_url = { url: value.url, disabled_at: '2026-01-01', frozen_at: null }
    }
    await assert.rejects(h.provision(connection), error => {
      assert.equal(error.code, 'SUBSCRIPTION_CONFIGURATION_MISMATCH')
      assert.deepEqual(error.subscriptionChecks, [
        nested ? 'subscriptionUrl.disabled_at: unexpected string' : 'subscription_url.disabled_at: unexpected string'
      ])
      return true
    })
    assert.equal(h.subscriptions.size, 1)
  }
})

test('reports only fixed field names and safe failure categories for provider verification mismatches, including in Runtime logs', async () => {
  const h = harness()
  await h.activate()
  h.hooks.afterCreate = id => {
    const value = h.subscriptions.get(id)
    value.authToken = 'private-unmasked-webhook-token'
    value.url = `https://private.example/${SESSION}`
    delete value.objId
    delete value.subscription_url.disabled_at
    value.subscription_url.frozen_at = 'private-provider-diagnostic'
  }
  const result = await h.action(params())
  assert.equal(result.statusCode, 409)
  assert.equal(result.body.error.code, 'SUBSCRIPTION_CONFIGURATION_MISMATCH')
  assert.equal(result.body.error.reconciliationRequired, true)
  assert.equal(result.body.error.setupStage, 'DOCU subscription verification')
  const checks = [
    'objId: missing', 'url: unexpected string', 'authToken: unrecognized masked-token format',
    'subscription_url.disabled_at: missing', 'subscription_url.frozen_at: unexpected string'
  ]
  assert.deepEqual(result.body.error.subscriptionChecks, checks)
  for (const check of checks) {
    assert.ok(result.body.error.message.includes(check))
    assert.ok(h.logs.some(line => line.includes(check)))
  }
  const exposed = JSON.stringify([result, h.logs])
  for (const secret of [grant, SESSION, KEY, ...h.remoteTokens.values(),
    'private-unmasked-webhook-token', 'private.example', 'private-provider-diagnostic']) {
    assert.ok(!exposed.includes(secret))
  }
  const posts = h.calls.filter(call => call.method === 'POST' && call.headers.sessionID).length
  await h.action(params())
  assert.equal(h.calls.filter(call => call.method === 'POST' && call.headers.sessionID).length, posts)
})

test('distinguishes missing and null provider fields from mismatched masked-token suffixes without weakening verification', async () => {
  for (const [change, check] of [
    [value => { delete value.authToken }, 'authToken: missing'],
    [value => { value.authToken = null }, 'authToken: null'],
    [value => { value.authToken = '****' + (value.authToken.endsWith('0000') ? '1111' : '0000') }, 'authToken: masked-token suffix mismatch'],
    [value => { value.subscription_url = null }, 'subscription_url: null']
  ]) {
    const h = harness()
    const connection = await h.activate()
    h.hooks.afterCreate = id => change(h.subscriptions.get(id))
    await assert.rejects(h.provision(connection), error => {
      assert.equal(error.code, 'SUBSCRIPTION_CONFIGURATION_MISMATCH')
      assert.deepEqual(error.subscriptionChecks, [check])
      return true
    })
    assert.equal(h.subscriptions.size, 1)
  }
})

test('upgrades only an authoritatively matched owned v1 subscription and confirms v2 by rereading', async () => {
  const h = harness()
  const connection = await h.activate()
  h.hooks.version = 'v1'
  await h.provision(connection)
  assert.ok([...h.subscriptions.values()].every(item => item.version === 'v2'))
  assert.equal(h.calls.filter(call => call.method === 'PUT').length, 2)
})

test('ambiguous and malformed reconciliation lists, duplicate owned URLs and missing remote objects never trigger replacement creates', async () => {
  for (const mode of ['unrecognized', 'duplicate', 'missing', 'pagination']) {
    const h = harness()
    const connection = await h.activate()
    h.hooks.afterCreate = async () => { throw new TypeError('Acknowledgement lost') }
    await assert.rejects(h.provision(connection))
    delete h.hooks.afterCreate
    if (mode === 'duplicate') {
      const first = h.subscriptions.get('subscription-1')
      h.subscriptions.set('duplicate', { ...first, id: 'duplicate' })
    }
    if (mode === 'missing') h.subscriptions.clear()
    if (['unrecognized', 'pagination'].includes(mode)) h.hooks.remote = async (url, options) =>
      url.search ? json(mode === 'unrecognized' ? { unexpected: [] } : {
        data: [...h.subscriptions.values()], page: 1, limit: 100, page_count: 2, total_count: 101
      }) : undefined
    await assert.rejects(h.provision(connection))
    assert.equal(h.calls.filter(call => call.method === 'POST' && call.headers.sessionID).length, 1)
  }
})

test('two tenant receivers enforce route/token/customer/subscription isolation and persist actual delivery by subscription', async () => {
  const h = harness()
  const alpha = await h.activate()
  const beta = await h.activate(ORG_B, 'b'.repeat(32), 'beta.my.workfront.com')
  await h.provision(alpha)
  await h.provision(beta)
  const receiver = createWebhook(config, undefined, { files: h.files, fetch: h.storageFetch, logger })
  const good = webhookParams(h, 'subscription-1')
  assert.equal((await receiver(good)).statusCode, 200)
  assert.equal((await receiver(good)).statusCode, 200)
  const status = await h.provision(alpha)
  assert.deepEqual(status.subscriptions.map(item => item.deliveryStatus), ['observed', 'unverified'])
  assert.deepEqual((await h.provision(beta)).subscriptions.map(item => item.deliveryStatus), ['unverified', 'unverified'])
  const receipt = { documentId: 'd'.repeat(32), documentVersionId: 'e'.repeat(32) }
  const a = await h.store().inbox(h.store().route(alpha))
  const b = await h.store().inbox(h.store().route(beta))
  assert.equal(a.data.events.length, 1)
  assert.equal(a.data.events[0].digest, createHash('sha256').update(receipt.documentId).digest('hex'))
  assert.equal(b.data.events.length, 0)
  const legacy = new DeletionStore({ ...config, imsOrg: alpha.organizationId, host: alpha.host,
    deletions: { customerId: alpha.customerId } }, h.files, h.storageFetch)
  assert.equal((await legacy.lookup([receipt])).deleted.length, 0)
  const before = JSON.stringify([...h.records])
  for (const input of [
    { ...good, __ow_path: webhookParams(h, 'subscription-3').__ow_path },
    { ...good, __ow_headers: { ...good.__ow_headers, authorization: h.remoteTokens.get('subscription-2') } },
    { ...good, __ow_body: encoded(event(h.subscriptions.get('subscription-1'), { customerId: beta.customerId })) },
    { ...good, __ow_body: encoded(event(h.subscriptions.get('subscription-1'), { subscriptionId: 'subscription-2' })) },
    { ...good, __ow_body: encoded(event(h.subscriptions.get('subscription-1'), { eventVersion: undefined })) },
    { ...good, __ow_body: encoded({ ping: true }) },
    { ...good, __ow_query: 'token=untrusted' }
  ]) assert.notEqual((await receiver(input)).statusCode, 200)
  assert.equal(JSON.stringify([...h.records]), before)
  assert.ok(!before.includes('d'.repeat(32)))
})

test('rejects suspended bindings and mixed batches before writes; never acknowledges failed or uncommitted durability', async () => {
  const h = harness()
  const connection = await h.activate()
  await h.provision(connection)
  const receiver = createWebhook(config, undefined, { files: h.files, fetch: h.storageFetch, logger })
  const payload = event(h.subscriptions.get('subscription-1'))
  const mixed = webhookParams(h, 'subscription-1', [payload, { ...payload, subscriptionId: 'foreign' }])
  assert.equal((await receiver(mixed)).statusCode, 400)
  assert.equal([...h.records.keys()].some(key => key.includes('/inbox/')), false)
  let release
  const durable = new Promise(resolve => { release = resolve })
  let finished = false
  h.hooks.storage = async (key, options) => {
    if (key.includes('/inbox/') && options.method === 'PUT') await durable
  }
  const pending = receiver(webhookParams(h, 'subscription-1')).then(result => { finished = true; return result })
  await new Promise(setImmediate)
  assert.equal(finished, false)
  release()
  assert.equal((await pending).statusCode, 200)
  h.hooks.storage = async key => key.includes('/inbox/') ? new Response(null, { status: 500 }) : undefined
  assert.equal((await receiver(webhookParams(h, 'subscription-2'))).statusCode, 503)
  delete h.hooks.storage
  await h.registry.suspendConnection(ORG, connection.connectionId)
  assert.equal((await receiver(webhookParams(h, 'subscription-1'))).statusCode, 403)
})

test('encryption-key or destination changes require explicit recovery without rewriting or deleting subscriptions', async () => {
  const h = harness()
  const connection = await h.activate()
  await h.provision(connection)
  for (const changes of [{ key: 'e'.repeat(64) }, { receiver: config.deletions.receiverUrl.replace('synthetic-runtime', 'different-runtime') }]) {
    await assert.rejects(provisionSubscriptions(changes.receiver
      ? { ...config, deletions: { ...config.deletions, receiverUrl: changes.receiver } } : config,
    connection, SESSION, { store: h.store(), key: changes.key ?? KEY, fetch: async () => assert.fail('No remote mutation') }),
    { code: 'SUBSCRIPTION_BINDING_CHANGED' })
  }
  assert.equal(h.subscriptions.size, 2)
})

test('minimal unmatched buffering deduplicates replay, preserves ordering, enforces capacity and prunes expiry without losing observation', async () => {
  const h = harness()
  const connection = await h.activate()
  await h.provision(connection)
  const route = h.store().route(connection)
  const store = h.store()
  const now = 1700000000000
  const events = Array.from({ length: 256 }, (_, index) => ({
    type: 'DOCU', id: index.toString(16).padStart(32, '0'), seconds: 1600000000, nano: 0
  }))
  await store.recordEvents(route, 'DOCU', events, now)
  await store.recordEvents(route, 'DOCU', [events[0]], now + 1)
  await store.recordEvents(route, 'DOCU', [{ ...events[0], nano: 2 }], now + 2)
  await store.recordEvents(route, 'DOCU', [{ ...events[0], nano: 1 }], now + 3)
  const full = (await store.inbox(route)).data
  assert.equal(full.events.length, 256)
  assert.equal(full.events[0].nano, 2)
  assert.deepEqual(full.delivery.DOCU, { firstObservedAt: now, lastObservedAt: now + 3 })
  const before = JSON.stringify([...h.records])
  await assert.rejects(store.recordEvents(route, 'DOCV', [{ ...events[0], type: 'DOCV' }], now + 4), { code: 'TENANT_EVENT_INBOX_FULL' })
  assert.equal(JSON.stringify([...h.records]), before)
  await store.recordEvents(route, null, [], now + 86400003)
  const expired = (await store.inbox(route)).data
  assert.equal(expired.events.length, 0)
  assert.deepEqual(expired.delivery.DOCU, full.delivery.DOCU)
})

test('encrypted webhook secrets are bound to their connection and subscription type', async () => {
  const h = harness()
  const connection = await h.activate()
  await h.provision(connection)
  const store = h.store()
  const record = await store.get(store.route(connection))
  record.data.subscriptions.DOCU.secret = record.data.subscriptions.DOCV.secret
  await store.save(record.data, record.etag)
  const count = h.calls.length
  await assert.rejects(h.provision(connection), { code: 'SUBSCRIPTION_BINDING_CHANGED' })
  assert.equal(h.calls.length, count)
})

test('held subscription and inbox contexts cannot create new provider work or admit notifications after suspension', async () => {
  const h = harness()
  const connection = await h.activate()
  await h.provision(connection)
  const store = h.store()
  const route = store.route(connection)
  const before = await store.inbox(route)
  await h.registry.suspendConnection(ORG, connection.connectionId)
  const calls = h.calls.length
  await assert.rejects(h.provision(connection), { code: 'TENANT_CONNECTION_SUSPENDED' })
  await assert.rejects(store.recordEvents(route, 'DOCU',
    [{ type: 'DOCU', id: 'd'.repeat(32), seconds: 1700000000, nano: 0 }]), { code: 'TENANT_CONNECTION_SUSPENDED' })
  await assert.rejects(tenantReadiness(config, connection, { subscriptionStore: store }), { code: 'TENANT_CONNECTION_SUSPENDED' })
  assert.equal(h.calls.length, calls)
  assert.deepEqual(await store.inbox(route), before)
  assert.equal(h.subscriptions.size, 2)
})

test('suspension during a provider create preserves its checkpoint and prevents creation of the second subscription', async () => {
  const h = harness()
  const connection = await h.activate()
  h.hooks.afterCreate = async () => h.registry.suspendConnection(ORG, connection.connectionId)
  await assert.rejects(h.provision(connection), { code: 'TENANT_CONNECTION_SUSPENDED' })
  assert.equal(h.subscriptions.size, 1)
  const store = h.store()
  const saved = await store.get(store.route(connection))
  assert.equal(saved.data.subscriptions.DOCU.id, 'subscription-1')
  assert.equal(saved.data.subscriptions.DOCV.phase, 'new')
  assert.ok(saved.data.claim)
})

test('local drain fences retain an acknowledged subscription creation without admitting the second provider mutation', async () => {
  const h = harness()
  const connection = await h.activate()
  const lifecycle = createOffboardingService(config, {
    registry: h.registry, registryFiles: h.files, registryFetch: h.storageFetch
  })
  let observed
  h.hooks.afterCreate = async () => {
    const current = await h.registry.organization(ORG)
    const claim = await h.registry.customer(connection.customerId)
    const job = await lifecycle.start({
      imsOrgId: ORG, tenantId: connection.tenantId, connectionId: connection.connectionId,
      revision: connectionRevision(current, claim), idempotencyKey: randomUUID()
    })
    observed = await lifecycle.reconcile({
      imsOrgId: ORG, tenantId: connection.tenantId, connectionId: connection.connectionId,
      jobId: job.jobId, revision: job.revision
    })
  }
  await assert.rejects(h.provision(connection), { code: 'TENANT_CONNECTION_SUSPENDED' })
  assert.equal(observed.drain.counts.uncertainSubscriptions, 1)
  assert.equal(observed.drain.readyForRemoval, false)
  const store = h.store()
  const saved = await store.get(store.route(connection))
  assert.equal(saved.data.subscriptions.DOCU.id, 'subscription-1')
  assert.equal(h.subscriptions.size, 1)
  assert.ok((await store.inbox(store.route(connection))).data.offboarding)
})

async function offboarding (h, connection) {
  const service = createOffboardingService(config, { registry: h.registry, registryFiles: h.files, registryFetch: h.storageFetch })
  const current = await h.registry.organization(connection.organizationId)
  const claim = await h.registry.customer(connection.customerId)
  const job = await service.start({ imsOrgId: connection.organizationId, tenantId: connection.tenantId,
    connectionId: connection.connectionId, revision: connectionRevision(current, claim), idempotencyKey: randomUUID() })
  const target = { imsOrgId: job.imsOrgId, tenantId: job.tenantId, connectionId: job.connectionId, jobId: job.jobId }
  return { service, job, target }
}

test('subscription preparation resumes a lost fence acknowledgement, retains retired IDs and leaves other customers and remote subscriptions intact', async () => {
  const h = harness()
  const connection = await h.activate()
  const other = await h.activate(ORG_B, 'b'.repeat(32), 'beta.my.workfront.com')
  await h.provision(connection)
  await h.provision(other)
  const store = h.store()
  const saved = await store.get(store.route(connection))
  saved.data.subscriptions.DOCU.previousIds = [saved.data.subscriptions.DOCU.id, 'retired-managed-id']
  await store.save(saved.data, saved.etag)
  const unselected = await store.get(store.route(other))
  const remote = new Map(h.subscriptions)
  const managementCalls = h.calls.filter(call => call.headers.sessionID).length
  const { service, job, target } = await offboarding(h, connection)
  let interrupted = false
  h.hooks.afterPut = async (key, options) => {
    if (!interrupted && key === store.key(store.route(connection)) && JSON.parse(options.body).offboarding) {
      interrupted = true
      throw new TypeError('Lost subscription fence acknowledgement')
    }
  }
  await assert.rejects(service.drainSubscriptions({ ...target, revision: job.revision }), { code: 'TENANT_REGISTRY_UNAVAILABLE' })
  assert.equal((await service.get(target)).subscriptions.state, 'not_started')
  delete h.hooks.afterPut
  const prepared = await service.drainSubscriptions({ ...target, revision: job.revision })
  assert.deepEqual(prepared.subscriptions, { state: 'fenced', writersPending: 0, managedSubscriptions: 3, uncertainSubscriptions: 0 })
  const { offboarding: fence, ...retained } = (await store.get(store.route(connection))).data
  assert.equal(fence.jobId, job.jobId)
  assert.deepEqual(retained, saved.data)
  assert.deepEqual(await store.get(store.route(other)), unselected)
  assert.deepEqual(h.subscriptions, remote)
  const checkpoint = await store.get(store.route(connection))
  await store.save({ ...checkpoint.data, claim: { id: randomUUID(), writerId: randomUUID(), expiresAt: Date.now() - 1 } }, checkpoint.etag)
  const resumed = await service.drainSubscriptions({ ...target, revision: prepared.revision })
  const fenced = await store.get(store.route(connection))
  assert.equal(fenced.data.claim, null)
  assert.deepEqual(fenced.data.offboarding, fence)
  const assessment = await service.reconcile({ ...target, revision: resumed.revision })
  assert.ok(!assessment.drain.blockers.includes('SUBSCRIPTION_DRAIN_UNVERIFIED'))
  assert.ok(assessment.drain.blockers.includes('REMOTE_CLEANUP_AUTHORIZATION_REQUIRED'))
  assert.ok(assessment.drain.blockers.includes('RETENTION_POLICY_REQUIRED'))
  assert.equal(assessment.drain.readyForRemoval, false)
  assert.equal(h.calls.filter(call => call.headers.sessionID).length, managementCalls)
  await assert.rejects(service.drainSubscriptions({ ...target, revision: job.revision }), { code: 'OFFBOARDING_SELECTION_CHANGED' })
  for (const secret of [SESSION, KEY, 'subscription-1', 'retired-managed-id', ...h.remoteTokens.values()]) {
    assert.ok(!JSON.stringify(assessment).includes(secret))
  }
})

test('a tracked first subscription write blocks absent-registration claims until its acknowledged producer finishes', async () => {
  const h = harness()
  const connection = await h.activate()
  let release
  let entered
  const paused = new Promise(resolve => { entered = resolve })
  const wait = new Promise(resolve => { release = resolve })
  let first = true
  h.hooks.storage = async (key, options) => {
    if (first && key.includes('tenant-subscriptions/') && key.includes('/connections/') && options.method === 'PUT') {
      first = false
      entered()
      await wait
    }
  }
  const provisioning = h.provision(connection)
  const rejected = assert.rejects(provisioning, { code: 'TENANT_CONNECTION_SUSPENDED' })
  await paused
  const { service, job, target } = await offboarding(h, connection)
  const waiting = await service.drainSubscriptions({ ...target, revision: job.revision })
  assert.equal(waiting.subscriptions.state, 'writers_pending')
  assert.equal(waiting.subscriptions.writersPending, 1)
  release()
  await rejected
  const status = await service.get(target)
  const prepared = await service.drainSubscriptions({ ...target, revision: status.revision })
  assert.equal(prepared.subscriptions.state, 'fenced')
  assert.equal(prepared.subscriptions.writersPending, 0)
  const saved = await h.store().get(h.store().route(connection))
  assert.equal(saved.data.claim, null)
  assert.equal(h.subscriptions.size, 0)
  assert.equal(h.calls.filter(call => call.headers.sessionID).length, 0)
})

test('unconfirmed subscription writes keep nonexpiring permits and cannot be relabeled as drained', async () => {
  const h = harness()
  const connection = await h.activate()
  h.hooks.afterPut = async key => {
    if (key.includes('tenant-subscriptions/') && key.includes('/connections/')) throw new TypeError('Unknown subscription write acknowledgement')
  }
  await assert.rejects(h.provision(connection), { code: 'TENANT_REGISTRY_UNAVAILABLE' })
  delete h.hooks.afterPut
  const current = await h.registry.organization(ORG)
  current.data.subscriptionWriters[0].startedAt = Date.now() - 365 * 86400000
  await h.registry.put(h.registry.organizationKey(ORG), current.data, current.etag)
  const { service, job, target } = await offboarding(h, connection)
  const prepared = await service.drainSubscriptions({ ...target, revision: job.revision })
  assert.equal(prepared.subscriptions.state, 'writers_pending')
  assert.equal(prepared.subscriptions.writersPending, 1)
  const assessment = await service.reconcile({ ...target, revision: prepared.revision })
  assert.ok(assessment.drain.blockers.includes('SUBSCRIPTION_DRAIN_UNVERIFIED'))
  assert.equal(assessment.drain.readyForRemoval, false)
  await assert.rejects(h.provision(connection), { code: 'TENANT_CONNECTION_SUSPENDED' })
  assert.equal(h.subscriptions.size, 0)
})

test('legacy subscription claims remain pending even after expiry and missing configuration is separately verified', async () => {
  const h = harness()
  const connection = await h.activate()
  await h.provision(connection)
  const store = h.store()
  const saved = await store.get(store.route(connection))
  const claim = { id: 'legacy-untracked-operation', expiresAt: Date.now() - 1 }
  await store.save({ ...saved.data, claim }, saved.etag)
  const { service, job, target } = await offboarding(h, connection)
  const prepared = await service.drainSubscriptions({ ...target, revision: job.revision })
  assert.equal(prepared.subscriptions.state, 'operation_pending')
  assert.deepEqual((await store.get(store.route(connection))).data.claim, claim)
  const assessment = await service.reconcile({ ...target, revision: prepared.revision })
  assert.ok(assessment.drain.blockers.includes('SUBSCRIPTION_DRAIN_UNVERIFIED'))
  const other = await h.activate(ORG_B, 'b'.repeat(32), 'beta.my.workfront.com')
  const absent = await offboarding(h, other)
  const result = await absent.service.drainSubscriptions({ ...absent.target, revision: absent.job.revision })
  assert.equal(result.subscriptions.state, 'not_configured')
  assert.equal(result.subscriptions.managedSubscriptions, 0)
  assert.equal(await store.get(store.route(other)), null)
})

test('a stalled durable write aborts at the 3500 ms ingress budget without success or an observed-delivery flag', async t => {
  const h = harness()
  const connection = await h.activate()
  await h.provision(connection)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(AbortSignal, 'timeout', milliseconds => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException('Aborted', 'AbortError')), milliseconds)
    return controller.signal
  })
  h.hooks.storage = async (key, options) => {
    if (key.includes('/inbox/') && options.method === 'PUT') {
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
      })
    }
  }
  const receiver = createWebhook(config, undefined, { files: h.files, fetch: h.storageFetch, logger })
  let finished = false
  const pending = receiver(webhookParams(h, 'subscription-1')).then(result => { finished = true; return result })
  await new Promise(setImmediate)
  t.mock.timers.tick(3499)
  await new Promise(setImmediate)
  assert.equal(finished, false)
  t.mock.timers.tick(1)
  assert.equal((await pending).statusCode, 503)
  delete h.hooks.storage
  const inbox = await h.store().inbox(h.store().route(connection))
  assert.equal(inbox.data.events.length, 0)
  assert.equal(inbox.data.delivery.DOCU, null)
})

test('uncertain creation scans all supported pages and cannot adopt an echoed administrator credential as a subscription ID', async () => {
  const h = harness()
  const connection = await h.activate()
  h.hooks.afterCreate = async () => { throw new Error('Synthetic unknown write outcome') }
  await assert.rejects(h.provision(connection), { code: 'SUBSCRIPTION_OUTCOME_UNKNOWN', reconciliationRequired: true })
  delete h.hooks.afterCreate
  const unrelated = Array.from({ length: 100 }, (_, index) => ({ id: `other-${index}`, url: `https://unrelated.example/${index}` }))
  h.hooks.remote = async url => {
    if (!url.search) return
    const page = Number(url.searchParams.get('page'))
    return json({
      data: page === 1 ? unrelated : [h.subscriptions.get('subscription-1')],
      page, limit: 100, page_count: 2, total_count: 101
    })
  }
  await h.provision(connection)
  assert.equal(h.subscriptions.size, 2)
  assert.equal(h.calls.filter(call => new URL(call.url).search.includes('page=')).length, 2)
  const echo = harness()
  const binding = await echo.activate()
  echo.hooks.remote = async (url, options) => options.method === 'POST' ? json({ id: SESSION }, 201) : undefined
  await assert.rejects(echo.provision(binding), { code: 'SUBSCRIPTION_OUTCOME_UNKNOWN' })
  assert.ok(!JSON.stringify([...echo.records]).includes(SESSION))
})
