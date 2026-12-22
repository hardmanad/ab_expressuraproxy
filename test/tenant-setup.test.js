const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createAction } = require('../actions/workfront-proxy')
const { prepareConfiguration } = require('../scripts/configure-action')
const { ProxyError } = require('../actions/workfront-proxy/validation')

const A = '000000000000000000000001@AdobeOrg'
const B = '000000000000000000000002@AdobeOrg'
const CLIENT = 'synthetic-spa-client'
const customerId = 'a'.repeat(32)
const session = { userID: 'c'.repeat(32), customerID: customerId, isAdmin: true, sessionID: 'private-workfront-session' }
const config = prepareConfiguration({
  WORKFRONT_HOST: 'legacy.my.workfront.adobe.com', IMS_ORG_ID: A,
  OAUTH_WEB_CLIENT_ID: 'synthetic-web-client', OAUTH_SPA_CLIENT_ID: CLIENT,
  WORKFRONT_OWNER_NAMESPACE: 'synthetic-environment', SERVICE_MODE: 'multiTenant',
  ADOBE_S2S_CLIENT_ID: 'synthetic-db-client', ADOBE_S2S_CLIENT_SECRET: 'synthetic-db-secret',
  ADOBE_S2S_SCOPES: 'openid,AdobeID', AIO_DB_REGION: 'amer'
})['workfront-proxy']
const token = (claims = {}) => ['synthetic-header', Buffer.from(JSON.stringify({
  type: 'access_token', client_id: CLIENT, scope: 'openid profile', ...claims
})).toString('base64url'), 'synthetic-signature'].join('.')
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
const identityResponses = (orgs = [A, B]) => [
  json({ valid: true }), json({ sub: 'synthetic-individual', name: 'Private identity' }),
  json({ orgs: orgs.map(orgRef => ({ orgRef, orgName: 'Private organization name' })) })
]
const setupIdentityResponses = () => [
  json({ valid: true }), json({ sub: 'synthetic-individual' }),
  json({ data: [{ ID: customerId, imsOrgID: B, name: 'Private customer name', objCode: 'CUST' }] })
]
const params = (body = { operation: 'listTenantOrganizations' }, overrides = {}) => ({
  __ow_method: 'post', __ow_headers: {
    origin: config.origins[0], authorization: `Bearer ${token()}`, 'content-type': 'application/json',
    'x-gw-ims-org-id': B, 'x-workfront-access-token': 'different-private-token', ...overrides
  }, __ow_body: Buffer.from(JSON.stringify(body)).toString('base64')
})
const setup = { operation: 'checkTenantSetup', host: 'customer.my.workfront.com' }
function harness (responses = [], configuration = config, dependencies = {}) {
  const calls = []
  const logs = []
  const action = createAction(configuration, {
    logger: { info: value => logs.push(value), error: value => logs.push(value) },
    validateIMS: async () => assert.fail('No fixed-organization validator'),
    findActiveConnection: async () => assert.fail('No registry lookup or activation during preflight'),
    fetch: async (url, options) => {
      calls.push({ url: String(url), ...options })
      assert.ok(responses.length, 'Unexpected network request')
      const next = responses.shift()
      return typeof next === 'function' ? next(url, options) : next
    },
    ...dependencies
  })
  return { action, calls, logs }
}

test('the default Runtime provider validates the configured client, subject and IMS organizations without a selected org or registry', async () => {
  const h = harness(identityResponses([A, B, A]))
  const result = await h.action(params(undefined, { 'x-gw-ims-org-id': undefined }))
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.body.data, {
    verificationOnly: true, serviceMode: 'multiTenant', organizations: [{ organizationId: A }, { organizationId: B }]
  })
  assert.deepEqual(h.calls.map(call => new URL(call.url).pathname),
    ['/ims/validate_token/v1', '/ims/userinfo/v2', '/ims/organizations/v6'])
  assert.equal(new URL(h.calls[1].url).searchParams.get('client_id'), CLIENT)
  assert.deepEqual(Object.fromEntries(new URLSearchParams(h.calls[0].body)), { type: 'access_token', client_id: CLIENT })
  assert.ok(h.calls.every(call => new URL(call.url).hostname === 'ims-na1.adobelogin.com' &&
    call.redirect === 'manual' && call.credentials === 'omit' && call.headers.Authorization === `Bearer ${token()}`))
  for (const secret of [token(), 'synthetic-individual', 'Private identity', 'Private organization name', 'different-private-token']) {
    assert.ok(!JSON.stringify(result).includes(secret))
    assert.ok(!JSON.stringify(h.logs).includes(secret))
  }
})

test('rejects wrong-client, malformed, invalid and missing-openid tokens before organization discovery', async () => {
  for (const [value, responses, code, count] of [
    [token({ client_id: 'other-client' }), [], 'IMS_CLIENT_NOT_ALLOWED', 0],
    ['opaque-token', [], 'IMS_TOKEN_INVALID', 0],
    [token(), [json({ valid: false })], 'IMS_TOKEN_INVALID', 1],
    [token(), [json({}, 401)], 'IMS_TOKEN_INVALID', 1],
    [token({ scope: 'profile' }), [json({ valid: true })], 'IMS_OPENID_REQUIRED', 1]
  ]) {
    const h = harness(responses)
    assert.equal((await h.action(params(undefined, { authorization: `Bearer ${value}` }))).body.error.code, code)
    assert.equal(h.calls.length, count)
  }
})

test('forged decoded membership and headers cannot bypass authenticated Workfront customer checks', async () => {
  const h = harness([...setupIdentityResponses(), json({ data: { ...session, customerID: 'd'.repeat(32) } })])
  const result = await h.action(params(setup, {
    authorization: `Bearer ${token({ organizationIds: [B], org: B })}`, 'x-gw-ims-org-id': A
  }))
  assert.equal(result.statusCode, 403)
  assert.equal(result.body.error.code, 'WORKFRONT_CUSTOMER_MISMATCH')
  assert.equal(h.calls.length, 4)
})

test('reports the failing IMS stage, HTTP status and safe OAuth error without exposing response details', async () => {
  for (const [stage, error, expectedCode, count] of [
    ['validation', 'invalid_client', 'IMS_TOKEN_VALIDATION_UNAVAILABLE', 1],
    ['organizations', 'invalid_scope', 'IMS_ORGANIZATIONS_FORBIDDEN', 3],
    ['organizations', 'private-sensitive-error', 'IMS_ORGANIZATIONS_UNAVAILABLE', 3]
  ]) {
    const rejected = json({ error, error_description: `Private provider details ${token()}` }, 400)
    const responses = stage === 'validation' ? [rejected] : identityResponses()
    if (stage === 'organizations') responses[2] = rejected
    const h = harness(responses)
    const result = await h.action(params())
    assert.equal(result.body.error.code, expectedCode)
    assert.equal(result.body.error.upstreamStatus, 400)
    assert.match(result.body.error.message, /HTTP 400/)
    assert.ok(result.body.error.message.includes(stage === 'validation' ? 'token validation' : 'organization discovery'))
    assert.equal(h.calls.length, count)
    assert.ok(h.logs.some(value => value.includes('"upstreamStatus":400')))
    for (const secret of [token(), 'Private provider details', 'private-sensitive-error']) {
      assert.ok(!JSON.stringify(result).includes(secret))
      assert.ok(!JSON.stringify(h.logs).includes(secret))
    }
  }
})

test('denied, redirected, malformed, oversized and unrecognized organization responses grant no membership', async () => {
  for (const [response, code] of [
    [json({}, 403), 'IMS_ORGANIZATIONS_FORBIDDEN'],
    [json({}, 302), 'IMS_ORGANIZATIONS_UNAVAILABLE'],
    [json({ orgs: [{ orgId: B }] }), 'IMS_ORGANIZATIONS_RESPONSE_INVALID'],
    [json({ orgs: [{ orgRef: B }, { orgRef: 'invalid' }] }), 'IMS_ORGANIZATIONS_RESPONSE_INVALID'],
    [json({ orgs: Array.from({ length: 1001 }, () => ({ orgRef: B })) }), 'IMS_ORGANIZATIONS_RESPONSE_INVALID'],
    [json({ padding: 'x'.repeat(512 * 1024 + 1) }), 'UPSTREAM_RESPONSE_INVALID'],
    [new Response('{', { headers: { 'Content-Type': 'application/json' } }), 'IMS_ORGANIZATIONS_UNAVAILABLE']
  ]) {
    const responses = identityResponses()
    responses[2] = response
    const h = harness(responses)
    assert.equal((await h.action(params())).body.error.code, code)
    assert.equal(h.calls.length, 3)
  }
})

test('verifies the authenticated Workfront administrator and customer IMS binding using only fixed GETs and the individual grant', async () => {
  const h = harness([...setupIdentityResponses(), json({ data: session })])
  const result = await h.action(params(setup, { 'x-gw-ims-org-id': undefined }))
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.body.data, {
    verificationOnly: true, serviceMode: 'multiTenant', organizationId: B, workfrontHost: setup.host,
    customerId, workfrontAccess: 'verified', administratorAccess: 'verified', customerBinding: 'verified',
    connectionActivated: false, submissionAllowed: false, deliveryStatus: 'unverified'
  })
  assert.deepEqual(h.calls.slice(0, 2).map(call => new URL(call.url).pathname), ['/ims/validate_token/v1', '/ims/userinfo/v2'])
  const workfront = h.calls.slice(2)
  assert.deepEqual(workfront.map(call => new URL(call.url).pathname), [
    '/attask/api/unsupported/cust/currentCustomer',
    '/attask/api/v21.0/session'
  ])
  assert.ok(workfront.every(call => call.method === 'GET' && call.body === undefined &&
    new URL(call.url).hostname === setup.host && call.headers.Authorization === `Bearer ${token()}`))
  assert.equal(new URL(workfront[0].url).search, '?fields=imsOrgID')
  assert.equal(new URL(workfront[1].url).search, '')
  for (const secret of [session.userID, session.sessionID, token(), 'different-private-token', 'Private customer name']) {
    assert.ok(!JSON.stringify(result).includes(secret))
    assert.ok(!JSON.stringify(h.logs).includes(secret))
  }
})

test('malformed sessions cannot establish an authenticated administrator', async () => {
  for (const data of [
    null, [], [session], {}, { ...session, userID: [session.userID] },
    { ...session, userID: undefined }, { ...session, customerID: undefined },
    { ...session, customerID: 'invalid' }, { ...session, isAdmin: 'true' },
    { ...session, isAdmin: undefined }
  ]) {
    const h = harness([...setupIdentityResponses(), json({ data })])
    assert.equal((await h.action(params(setup))).body.error.code, 'WORKFRONT_SETUP_RESPONSE_INVALID')
    assert.equal(h.calls.length, 4)
  }
})

test('customer and session reads overlap after IMS verification and both must finish before setup succeeds', async () => {
  for (const first of ['customer', 'session']) {
    const customerRead = Promise.withResolvers()
    const sessionRead = Promise.withResolvers()
    const h = harness([
      ...setupIdentityResponses().slice(0, 2),
      () => customerRead.promise, () => sessionRead.promise
    ])
    let completed = false
    const pending = h.action(params(setup)).then(result => { completed = true; return result })
    try {
      await new Promise(setImmediate)
      assert.equal(h.calls.length, 4)
      assert.deepEqual(h.calls.slice(0, 2).map(call => new URL(call.url).pathname),
        ['/ims/validate_token/v1', '/ims/userinfo/v2'])
      if (first === 'customer') customerRead.resolve(json({ data: [{ ID: customerId, imsOrgID: B }] }))
      else sessionRead.resolve(json({ data: session }))
      await new Promise(setImmediate)
      assert.equal(completed, false)
    } finally {
      customerRead.resolve(json({ data: [{ ID: customerId, imsOrgID: B }] }))
      sessionRead.resolve(json({ data: session }))
    }
    assert.equal((await pending).statusCode, 200)
  }
})

test('parallel read failures are drained and keep customer-first diagnostics even when the session fails first', async () => {
  const customerRead = Promise.withResolvers()
  const sessionRead = Promise.withResolvers()
  const h = harness([
    ...setupIdentityResponses().slice(0, 2),
    () => customerRead.promise, () => sessionRead.promise
  ])
  let completed = false
  const pending = h.action(params(setup)).then(result => { completed = true; return result })
  try {
    await new Promise(setImmediate)
    assert.equal(h.calls.length, 4)
    sessionRead.resolve(json({}, 403))
    await new Promise(setImmediate)
    assert.equal(completed, false)
  } finally {
    customerRead.resolve(json({}, 503))
    sessionRead.resolve(json({}, 403))
  }
  const result = await pending
  assert.equal(result.body.error.code, 'WORKFRONT_UNAVAILABLE')
  assert.equal(result.body.error.setupStage, 'current-customer lookup')
  assert.equal(result.body.error.upstreamStatus, 503)
  assert.equal(result.body.error.reconciliationRequired, false)
})

test('successful session access without administrator authority cannot pass setup', async () => {
  const h = harness([...setupIdentityResponses(), json({ data: { ...session, isAdmin: false } })])
  assert.equal((await h.action(params(setup))).body.error.code, 'WORKFRONT_ADMIN_REQUIRED')
  assert.equal(h.calls.length, 4)
})

test('session denial, redirects and error envelopes cannot authorize setup or expose credentials', async () => {
  for (const [response, code] of [
    [json({ error: session.sessionID }, 401), 'WORKFRONT_TOKEN_INVALID'],
    [json({ error: session.sessionID }, 403), 'WORKFRONT_PERMISSION_DENIED'],
    [json({ data: session }, 302), 'WORKFRONT_REDIRECT_REJECTED'],
    [json({ error: { class: 'InvalidSessionException', message: session.sessionID }, data: session }), 'WORKFRONT_TOKEN_INVALID']
  ]) {
    const h = harness([...setupIdentityResponses(), response])
    const result = await h.action(params(setup))
    assert.equal(result.body.error.code, code)
    assert.equal(result.body.error.setupStage, 'authenticated-session lookup')
    assert.equal(result.body.error.reconciliationRequired, false)
    assert.equal(h.calls.length, 4)
    assert.ok(!JSON.stringify(result).includes(session.sessionID))
    assert.ok(!JSON.stringify(h.logs).includes(session.sessionID))
  }
})

test('the setup-only session read does not enable caller-controlled session routes', async () => {
  const h = harness()
  for (const path of ['session', 'session/search', 'SESSION']) {
    const result = await h.action(params({ operation: 'apiRequest', tokenType: 'Bearer', method: 'GET', path }))
    assert.equal(result.body.error.code, 'UNSAFE_DESTINATION')
  }
  assert.equal(h.calls.length, 0)
})

test('setup rejects arbitrary destinations and supplied control-plane identities before any network request', async () => {
  const h = harness()
  for (const host of ['localhost', '127.0.0.1', 'https://customer.my.workfront.com', 'customer.my.workfront.com:443',
    'customer.my.workfront.com.attacker.example', 'other.customer.my.workfront.com']) {
    assert.equal((await h.action(params({ ...setup, host }))).statusCode, 400)
  }
  for (const field of ['subject', 'userId', 'customerId', 'organizationId', 'isAdmin', 'token', 'connectionId', 'path', 'version', 'query']) {
    assert.equal((await h.action(params({ ...setup, [field]: 'untrusted' }))).statusCode, 400)
    assert.equal((await h.action(params({ operation: 'listTenantOrganizations', [field]: 'untrusted' }))).statusCode, 400)
  }
  assert.equal(h.calls.length, 0)
})

test('ordinary single-tenant configuration is unchanged and explicitly rejects tenant setup', async () => {
  const h = harness([], { ...config, serviceMode: 'singleTenant' })
  assert.equal((await h.action(params(undefined, { 'x-gw-ims-org-id': undefined }))).body.error.code, 'MULTITENANT_MODE_REQUIRED')
  assert.equal((await h.action(params(setup, { 'x-gw-ims-org-id': A }))).body.error.code, 'MULTITENANT_MODE_REQUIRED')
  assert.equal(h.calls.length, 0)
})

test('session GET failures are read failures, not success or uncertain customer writes', async () => {
  for (const response of [
    () => { throw new TypeError('Synthetic network failure') },
    new Response('{', { headers: { 'Content-Type': 'application/json' } })
  ]) {
    const h = harness([...setupIdentityResponses(), response])
    const result = await h.action(params(setup))
    assert.ok(['WORKFRONT_UNAVAILABLE', 'WORKFRONT_RESPONSE_INVALID'].includes(result.body.error.code))
    assert.equal(result.body.error.reconciliationRequired, false)
    assert.equal(h.calls.length, 4)
  }
})

test('a stalled IMS response is cancelled at five seconds without membership, Workfront access or retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(AbortSignal, 'timeout', milliseconds => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), milliseconds)
    return controller.signal
  })
  const h = harness([(url, options) => new Response(new ReadableStream({
    start (controller) {
      options.signal.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true })
    }
  }), { headers: { 'Content-Type': 'application/json' } })])
  let completed = false
  const pending = h.action(params()).then(result => { completed = true; return result })
  await new Promise(setImmediate)
  t.mock.timers.tick(4999)
  await new Promise(setImmediate)
  assert.equal(completed, false)
  t.mock.timers.tick(1)
  const result = await pending
  assert.equal(result.body.error.code, 'IMS_TOKEN_VALIDATION_UNAVAILABLE')
  assert.equal(h.calls.length, 1)
})

test('a stalled session GET is cancelled at five seconds without uncertain writes or retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stalled = (url, options) => new Response(new ReadableStream({
    start (controller) {
      options.signal.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true })
    }
  }), { headers: { 'Content-Type': 'application/json' } })
  const h = harness([...setupIdentityResponses(), stalled], { ...config, timeout: 8000 })
  let completed = false
  const pending = h.action(params(setup)).then(result => { completed = true; return result })
  await new Promise(setImmediate)
  assert.equal(h.calls.length, 4)
  t.mock.timers.tick(4999)
  await new Promise(setImmediate)
  assert.equal(completed, false)
  t.mock.timers.tick(1)
  const result = await pending
  assert.equal(result.body.error.code, 'WORKFRONT_TIMEOUT')
  assert.equal(result.body.error.reconciliationRequired, false)
  assert.equal(h.calls.length, 4)
})

test('currentCustomer requires one canonical customer and organization and does not trust publisher defaults', async () => {
  for (const data of [[], [{ ID: customerId, imsOrgID: B }, { ID: customerId, imsOrgID: B }],
    { ID: customerId, imsOrgID: B }, [{ ID: 'invalid', imsOrgID: B }],
    [{ ID: customerId }], [{ ID: customerId, imsOrgID: 'invalid' }]]) {
    const responses = setupIdentityResponses()
    responses[2] = json({ data })
    responses.push(json({ data: session }))
    const h = harness(responses)
    const result = await h.action(params(setup))
    assert.equal(result.body.error.code, 'WORKFRONT_SETUP_RESPONSE_INVALID')
    assert.equal(h.calls.length, 4)
  }
  const h = harness([...setupIdentityResponses(), json({ data: session })])
  assert.equal((await h.action(params(setup, { 'x-gw-ims-org-id': A }))).body.data.organizationId, B)
})

test('currentCustomer denial, redirects, malformed JSON and outages stop setup without retries or uncertain writes', async () => {
  for (const [response, code] of [
    [json({}, 401), 'WORKFRONT_TOKEN_INVALID'], [json({}, 403), 'WORKFRONT_PERMISSION_DENIED'],
    [json({}, 302), 'WORKFRONT_REDIRECT_REJECTED'], [json({}, 503), 'WORKFRONT_UNAVAILABLE'],
    [new Response('{', { headers: { 'Content-Type': 'application/json' } }), 'WORKFRONT_RESPONSE_INVALID'],
    [json({ error: { class: 'AccessDeniedException' } }), 'WORKFRONT_PERMISSION_DENIED']
  ]) {
    const responses = setupIdentityResponses()
    responses[2] = response
    responses.push(json({ data: session }))
    const h = harness(responses)
    const result = await h.action(params(setup))
    assert.equal(result.body.error.code, code)
    assert.equal(result.body.error.reconciliationRequired, false)
    assert.equal(h.calls.length, 4)
  }
})

test('an invalid individual token cannot reach the supplied Workfront hostname', async () => {
  const h = harness([json({ valid: false })])
  assert.equal((await h.action(params(setup))).body.error.code, 'IMS_TOKEN_INVALID')
  assert.equal(h.calls.length, 1)
})

test('setup failures identify the exact Workfront read and upstream status without exposing response bodies', async () => {
  for (const [index, stage] of [
    [2, 'current-customer lookup'], [3, 'authenticated-session lookup']
  ]) {
    for (const status of [422, 500, undefined]) {
      const responses = [...setupIdentityResponses(), json({ data: session })]
      responses[index] = status === undefined
        ? () => { throw new TypeError(`Private network details ${token()}`) }
        : json({ error: `Private provider details ${token()}` }, status)
      const h = harness(responses)
      const result = await h.action(params(setup))
      assert.equal(result.body.error.code, status === 422 ? 'WORKFRONT_INVALID_REQUEST' : 'WORKFRONT_UNAVAILABLE')
      assert.equal(result.statusCode, status === 422 ? 422 : 502)
      assert.ok(result.body.error.message.includes(`during ${stage}`))
      assert.equal(result.body.error.setupStage, stage)
      assert.equal(result.body.error.message.includes('HTTP'), status !== undefined)
      if (status !== undefined) assert.ok(result.body.error.message.includes(`HTTP ${status}`))
      assert.equal(result.body.error.upstreamStatus, status)
      assert.equal(result.body.error.reconciliationRequired, false)
      assert.equal(h.calls.length, 4)
      assert.ok(h.logs.some(line => line.includes(`"setupStage":"${stage}"`)))
      for (const secret of [token(), 'Private provider details', 'Private network details']) {
        assert.ok(!JSON.stringify(result).includes(secret))
        assert.ok(!JSON.stringify(h.logs).includes(secret))
      }
    }
  }
})

const registered = {
  organizationId: B, customerId, host: setup.host, state: 'active',
  tenantId: 'tenant-synthetic-aaaaaaaa', connectionId: 'connection-synthetic-aaaaaaaa'
}

test('registration reauthenticates administrator access and derives all stored binding fields on the server', async () => {
  const writes = []
  const tenantRegistry = {
    beginConnection: async binding => { writes.push(binding); return { ...registered, state: 'pending' } },
    activateConnection: async (organizationId, connectionId) => {
      writes.push({ organizationId, connectionId })
      return registered
    }
  }
  const body = { operation: 'registerTenantConnection', host: setup.host }
  const denied = harness([...setupIdentityResponses(), json({ data: { ...session, isAdmin: false } })], config, { tenantRegistry })
  assert.equal((await denied.action(params(body))).body.error.code, 'WORKFRONT_ADMIN_REQUIRED')
  assert.equal(writes.length, 0)
  const h = harness([...setupIdentityResponses(), json({ data: session })], config, {
    tenantRegistry,
    initializeDatabaseEnrollment: async (configuration, reserved) => {
      assert.equal(configuration.serviceMode, 'multiTenant')
      assert.equal(reserved.state, 'pending')
      writes.push({ initialized: reserved.connectionId })
    }
  })
  const result = await h.action(params(body, { 'x-gw-ims-org-id': A }))
  assert.equal(result.statusCode, 200)
  assert.deepEqual(writes, [
    { organizationId: B, customerId, host: setup.host },
    { initialized: registered.connectionId },
    { organizationId: B, connectionId: registered.connectionId }
  ])
  assert.equal(result.body.data.registered, true)
  assert.equal(result.body.data.imsOrgId, B)
  assert.equal(result.body.data.submission.allowed, false)
  assert.equal(result.body.data.submission.deliveryStatus, 'unverified')
  assert.ok(!JSON.stringify(writes).includes(token()))
  assert.ok(!JSON.stringify(result).includes(session.sessionID))
})

test('one panel-only organization action requires admin and completes enrollment and subscriptions before returning a connection', async () => {
  for (const outcome of ['success', 'ordinary-user', 'partial']) {
    const writes = []
    const h = harness([...setupIdentityResponses(), json({ data: {
      ...session, isAdmin: outcome !== 'ordinary-user'
    } })], config, {
      tenantRegistry: {
        beginConnection: async () => { writes.push('reserve'); return { ...registered, state: 'pending' } },
        activateConnection: async () => { writes.push('activate'); return registered }
      },
      initializeDatabaseEnrollment: async () => { writes.push('enroll') },
      subscriptionStore: {},
      subscriptionKey: 'ab'.repeat(32),
      provisionSubscriptions: async (configuration, connection, sessionId) => {
        writes.push('provision')
        assert.equal(configuration.ownerNamespace, config.ownerNamespace)
        assert.equal(connection.connectionId, registered.connectionId)
        assert.equal(sessionId, session.sessionID)
        if (outcome === 'partial') throw new ProxyError(409, 'SUBSCRIPTION_OUTCOME_UNKNOWN', 'Reconcile setup.')
      }
    })
    const result = await h.action(params({ operation: 'connectTenantOrganization', host: setup.host }))
    if (outcome === 'ordinary-user') {
      assert.equal(result.body.error.code, 'WORKFRONT_ADMIN_REQUIRED')
      assert.deepEqual(writes, [])
    } else {
      assert.deepEqual(writes, ['reserve', 'enroll', 'activate', 'provision'])
      if (outcome === 'partial') {
        assert.equal(result.body.error.code, 'SUBSCRIPTION_OUTCOME_UNKNOWN')
        assert.equal(result.body.data, undefined)
      } else {
        assert.equal(result.statusCode, 200)
        assert.equal(result.body.data.connectionId, registered.connectionId)
        assert.ok(!JSON.stringify(result).includes(session.sessionID))
      }
    }
  }
})

test('ordinary users connect only to matching registered bindings, without admin grants or writes', async () => {
  const body = { operation: 'connectTenant', host: setup.host }
  for (const [connection, code] of [
    [registered, undefined], [null, 'TENANT_SETUP_ADMIN_REQUIRED'],
    [{ ...registered, host: 'different.my.workfront.com' }, 'TENANT_CONNECTION_MISMATCH'],
    [{ ...registered, customerId: 'd'.repeat(32) }, 'TENANT_CONNECTION_MISMATCH'],
    [{ ...registered, state: 'suspended' }, 'TENANT_CONNECTION_INVALID']
  ]) {
    const h = harness([...setupIdentityResponses(), json({ data: { ...session, isAdmin: false } })], config, {
      findActiveConnection: async org => { assert.equal(org, B); return connection }
    })
    const result = await h.action(params(body, { 'x-gw-ims-org-id': undefined }))
    assert.equal(result.body.error?.code, code)
    if (!code) {
      assert.equal(result.body.data.connectionId, registered.connectionId)
      assert.equal(result.body.data.submission.allowed, false)
    }
    assert.equal(h.calls.length, 4)
  }
})

test('new registration never activates or reports success when Database initialization fails', async () => {
  for (const initializeDatabaseEnrollment of [
    undefined,
    async () => { throw new ProxyError(503, 'DATABASE_INDEXES_REQUIRED', 'Publisher indexes are required.') }
  ]) {
    let activations = 0
    const h = harness([...setupIdentityResponses(), json({ data: session })], config, {
      tenantRegistry: {
        beginConnection: async () => ({ ...registered, state: 'pending' }),
        activateConnection: async () => { activations++; return registered }
      },
      ...(initializeDatabaseEnrollment ? { initializeDatabaseEnrollment } : {})
    })
    const result = await h.action(params({ operation: 'registerTenantConnection', host: setup.host }))
    assert.equal(result.statusCode, 503)
    assert.equal(result.body.data, undefined)
    assert.equal(activations, 0)
    assert.ok(['DATABASE_CONFIGURATION_INVALID', 'DATABASE_INDEXES_REQUIRED'].includes(result.body.error.code))
  }
})

test('re-registering an already active legacy connection does not silently initialize or migrate its storage', async () => {
  const h = harness([...setupIdentityResponses(), json({ data: session })], config, {
    tenantRegistry: {
      beginConnection: async () => registered,
      activateConnection: async () => registered
    },
    initializeDatabaseEnrollment: async () => assert.fail('Existing active connection must preserve its storage')
  })
  assert.equal((await h.action(params({ operation: 'registerTenantConnection', host: setup.host }))).statusCode, 200)
})

test('registered reads revalidate the individual session and route only to the immutable registered host', async () => {
  const h = harness([...setupIdentityResponses(), json({ data: { ...session, isAdmin: false } }),
    json({ data: [{ ID: 'project', name: 'Synthetic project' }] })], config, {
    findActiveConnection: async org => { assert.equal(org, B); return registered }
  })
  const result = await h.action(params({ operation: 'searchEsmProjects', tokenType: 'Bearer', query: 'Design' }, {
    'x-workfront-access-token': token()
  }))
  assert.equal(result.statusCode, 200)
  assert.equal(result.body.data[0].ID, 'project')
  assert.equal(h.calls.length, 5)
  assert.equal(new URL(h.calls[4].url).hostname, registered.host)
  assert.equal(new URL(h.calls[4].url).pathname, '/attask/api/v22.0/PROJ/search')
  assert.ok(h.calls.every(call => call.headers.Authorization === `Bearer ${token()}`))
  assert.ok(!h.calls.some(call => call.url.includes('organizations/v6')))
})

test('registered reads fail closed for revoked access, mismatched customers and mixed grants', async () => {
  for (const [response, workfrontToken, code] of [
    [json({}, 401), token(), 'WORKFRONT_TOKEN_INVALID'],
    [json({ data: { ...session, customerID: 'd'.repeat(32) } }), token(), 'WORKFRONT_CUSTOMER_MISMATCH'],
    [json({ data: session }), 'other-user-token', 'WORKFRONT_IDENTITY_MISMATCH']
  ]) {
    const h = harness([...setupIdentityResponses(), response], config, { findActiveConnection: async () => registered })
    const result = await h.action(params({ operation: 'searchEsmProjects', tokenType: 'Bearer', query: 'Design' },
      { 'x-workfront-access-token': workfrontToken }))
    assert.equal(result.body.error.code, code)
    assert.equal(h.calls.length, 4)
  }
  const h = harness([json({ valid: false })])
  assert.equal((await h.action(params({ operation: 'getTenantContext' }))).body.error.code, 'IMS_TOKEN_INVALID')
  assert.equal(h.calls.length, 1)
})

test('onboarding operations reject supplied identities and unsafe hosts and remain disabled in singleTenant', async () => {
  for (const operation of ['registerTenantConnection', 'connectTenant']) {
    const h = harness()
    for (const body of [
      { operation, host: 'attacker.example' },
      { operation, host: setup.host, organizationId: A },
      { operation, host: setup.host, customerId },
      { operation, host: setup.host, isAdmin: true },
      { operation, host: setup.host, connectionId: registered.connectionId }
    ]) assert.equal((await h.action(params(body))).statusCode, 400)
    assert.equal(h.calls.length, 0)
    const single = harness([], { ...config, serviceMode: 'singleTenant' })
    assert.equal((await single.action(params({ operation, host: setup.host }))).body.error.code, 'MULTITENANT_MODE_REQUIRED')
  }
})

test('uncertain registration activation is reported without retry, rollback or false success', async () => {
  let reservations = 0
  let activations = 0
  const h = harness([...setupIdentityResponses(), json({ data: session })], config, {
    tenantRegistry: {
      beginConnection: async () => { reservations++; return { ...registered, state: 'pending' } },
      activateConnection: async () => {
        activations++
        throw new ProxyError(503, 'TENANT_REGISTRY_UNAVAILABLE', 'Reconcile the same connection.', { reconciliationRequired: true })
      }
    },
    initializeDatabaseEnrollment: async () => ({ initialized: true })
  })
  const result = await h.action(params({ operation: 'registerTenantConnection', host: setup.host }))
  assert.equal(result.body.error.code, 'TENANT_REGISTRY_UNAVAILABLE')
  assert.equal(result.body.error.reconciliationRequired, true)
  assert.equal(result.body.data, undefined)
  assert.equal(reservations, 1)
  assert.equal(activations, 1)
})

test('a registered binding never enables mutations or grants access to a different organization', async () => {
  for (const [body, connection, code] of [
    [{ operation: 'apiRequest', tokenType: 'Bearer', method: 'POST', path: 'DOCU', body: { name: 'No write' } },
      registered, 'TENANT_SUBMISSION_NOT_READY'],
    [{ operation: 'searchEsmProjects', tokenType: 'Bearer', query: 'Design' },
      { ...registered, organizationId: A }, 'TENANT_CONNECTION_INVALID']
  ]) {
    const h = harness([...setupIdentityResponses(), json({ data: session })], config, {
      findActiveConnection: async () => connection
    })
    const result = await h.action(params(body, { 'x-workfront-access-token': token() }))
    assert.equal(result.body.error.code, code)
    assert.ok(h.calls.every(call => (call.method ?? 'GET') === 'GET' || new URL(call.url).pathname === '/ims/validate_token/v1'))
    assert.ok(!h.calls.some(call => new URL(call.url).pathname.endsWith('/DOCU')))
  }
})
