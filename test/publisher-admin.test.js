const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createAction } = require('../actions/publisher-admin')
const { preparePublisherConfiguration } = require('../actions/publisher-admin/configuration')
const { ProxyError } = require('../actions/approval-proxy/validation')

const orgId = '000000000000000000000001@AdobeOrg'
const subject = 'verified-operator@publisher'
const origin = 'https://admin.example.com'
const environment = {
  WORKFRONT_OWNER_NAMESPACE: 'synthetic-service-environment',
  PUBLISHER_ADMIN_IMS_ORG_ID: orgId,
  PUBLISHER_ADMIN_ENVIRONMENT: 'Stage',
  PUBLISHER_ADMIN_ALLOWED_ORIGINS: origin,
  PUBLISHER_ADMIN_USERS: JSON.stringify([{ subject, permissions: ['customers:read'] }])
}
const config = () => preparePublisherConfiguration(environment)
function request (path = '/access', headers = {}) {
  return {
    __ow_method: 'get', __ow_path: path,
    __ow_headers: { origin, authorization: 'Bearer sensitive-token', 'x-gw-ims-org-id': orgId, ...headers }
  }
}
function harness (options = {}) {
  const calls = []
  const logs = []
  const policy = config()
  if (options.permissions) policy.users[0].permissions = options.permissions
  const action = createAction(policy, {
    logger: { info: value => logs.push(value) },
    validateIMS: async () => { calls.push('platform'); if (options.denied) throw options.denied },
    listCustomers: async (configuration, query) => {
      calls.push('customers')
      assert.equal(configuration.ownerNamespace, environment.WORKFRONT_OWNER_NAMESPACE)
      return { environment: configuration.environment, customers: [], nextCursor: null, ...options.page }
    },
    offboarding: {
      disable: async input => { calls.push('customer-disable'); return { ...input, connectionStatus: 'suspended' } },
      enable: async input => { calls.push('customer-enable'); return { ...input, connectionStatus: 'active' } },
      start: async input => { calls.push('offboarding-start'); return { jobId: 'safe-job', status: 'blocked', input } },
      get: async input => { calls.push('offboarding-status'); return { jobId: input.jobId, status: 'blocked' } },
      reconcile: async input => { calls.push('offboarding-reconcile'); return { jobId: input.jobId, status: 'blocked' } },
      drainSubscriptions: async input => { calls.push('offboarding-subscriptions'); return { jobId: input.jobId, status: 'blocked' } }
    },
    fetch: async (url, input) => {
      calls.push('userinfo')
      assert.equal(url, 'https://ims-na1.adobelogin.com/ims/userinfo/v2')
      assert.equal(input.headers.Authorization, 'Bearer sensitive-token')
      return Response.json({ sub: options.subject ?? subject, name: 'Never return profile payloads' })
    }
  })
  return { action, calls, logs }
}

for (const operation of ['disable', 'enable']) test(`${operation} requires renewed publisher authority and an unambiguous JSON POST; preflight never mutates`, async () => {
  const target = { imsOrgId: orgId, tenantId: 'synthetic-tenant-identity',
    connectionId: 'synthetic-connection-identity', revision: 'a'.repeat(64) }
  const post = { ...request(`/customers/${operation}`, { 'content-type': 'application/json' }), __ow_method: 'post', ...target }
  for (const options of [{}, { subject: 'unlisted-user' }, { denied: new ProxyError(401, 'EXPIRED', 'Sign in again.') }]) {
    const h = harness(options)
    assert.ok((await h.action(post)).statusCode >= 400)
    assert.ok(!h.calls.includes(`customer-${operation}`))
  }
  const h = harness({ permissions: ['customers:read', 'customers:offboard'] })
  for (const patch of [{ __ow_method: 'get' }, { __ow_query: 'revision=override' },
    { __ow_body: '{}' },
    { __ow_headers: { ...post.__ow_headers, origin: 'https://untrusted.example.com' } },
    { __ow_headers: { ...post.__ow_headers, 'x-gw-ims-org-id': '000000000000000000000002@AdobeOrg' } },
    { __ow_headers: { ...post.__ow_headers, 'content-type': 'text/plain' } }]) {
    assert.ok((await h.action({ ...post, ...patch })).statusCode >= 400)
    assert.ok(!h.calls.includes(`customer-${operation}`))
  }
  assert.equal((await h.action({ __ow_method: 'options', __ow_path: `/customers/${operation}`,
    __ow_headers: { origin, 'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,x-gw-ims-org-id,content-type' } })).statusCode, 200)
  assert.ok(!h.calls.includes(`customer-${operation}`))
  const response = await h.action(post)
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.data.connectionStatus, operation === 'enable' ? 'active' : 'suspended')
  assert.equal(h.calls.filter(call => call === `customer-${operation}`).length, 1)
  assert.ok(!h.logs.join().includes('sensitive-token'))
})

test('publisher policy is default-deny and rejects partial, broad or ambiguous policies', () => {
  assert.deepEqual(preparePublisherConfiguration({}), { enabled: false, users: [], origins: [] })
  for (const patch of [
    { PUBLISHER_ADMIN_USERS: '' },
    { PUBLISHER_ADMIN_IMS_ORG_ID: 'not-an-org' },
    { PUBLISHER_ADMIN_ALLOWED_ORIGINS: '*' },
    { PUBLISHER_ADMIN_ALLOWED_ORIGINS: 'https://admin.example.com/path' },
    { PUBLISHER_ADMIN_USERS: JSON.stringify([{ subject, permissions: ['customers:offboard'] }]) },
    { PUBLISHER_ADMIN_USERS: JSON.stringify([{ subject, permissions: ['customers:read'], email: 'not-authority' }]) },
    { PUBLISHER_ADMIN_USERS: JSON.stringify([{ subject, permissions: ['customers:read'] }, { subject, permissions: ['customers:read'] }]) }
  ]) assert.throws(() => preparePublisherConfiguration({ ...environment, ...patch }), { code: 'CONFIGURATION_ERROR' })
})

test('access requires platform authentication and verified exact subject plus configured organization', async () => {
  const h = harness()
  const result = await h.action(request())
  assert.equal(result.statusCode, 200)
  assert.deepEqual(h.calls, ['platform', 'userinfo'])
  assert.deepEqual(result.body.data, {
    authenticated: true, authorized: true, orgId, environment: 'Stage',
    permissions: ['customers:read'], capabilities: { customerListing: true, customerDisabling: true, customerEnabling: true, offboarding: false }
  })
  assert.equal(result.headers['Cache-Control'], 'no-store')
  assert.equal(result.headers['Access-Control-Allow-Origin'], undefined)
  assert.ok(!JSON.stringify(result).includes(subject))
  assert.ok(!JSON.stringify(result).includes('profile payloads'))
  assert.ok(!h.logs.join().includes('sensitive-token'))

  for (const setup of [{ subject: 'unlisted-user' }, { denied: new ProxyError(401, 'EXPIRED', 'Sign in again.') }]) {
    const denied = harness(setup)
    const res = await denied.action({ ...request(), subject, permissions: ['customers:read'], config: config() })
    assert.equal(res.statusCode, setup.denied ? 401 : 403)
    assert.equal(res.body.data, undefined)
    if (setup.denied) assert.deepEqual(denied.calls, ['platform'])
  }
  const wrongOrg = harness()
  assert.equal((await wrongOrg.action(request('/access', {
    'x-gw-ims-org-id': '000000000000000000000002@AdobeOrg'
  }))).statusCode, 403)
})

test('identity-only setup returns only the caller verified subject without granting access', async () => {
  const policy = preparePublisherConfiguration({ ...environment, PUBLISHER_ADMIN_USERS: '[]' })
  const logs = []
  const action = createAction(policy, {
    logger: { info: value => logs.push(value) },
    validateIMS: async () => {},
    fetch: async () => Response.json({ sub: subject, email: 'private-profile@example.com' })
  })
  const result = await action({ ...request('/identity'), subject: 'caller-selected-victim', users: ['victim'] })
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.body.data, { subject, orgId })
  assert.equal(result.headers['Cache-Control'], 'no-store')
  assert.equal(result.headers['Access-Control-Allow-Origin'], undefined)
  assert.ok(!JSON.stringify(result).includes('private-profile'))
  assert.ok(!logs.join().includes(subject))
  assert.ok(!logs.join().includes('sensitive-token'))
  for (const path of ['/access', '/customers']) {
    const denied = await action(request(path))
    assert.equal(denied.statusCode, 403)
    assert.equal(denied.body.data, undefined)
  }
})

test('self-identity never bypasses platform authentication, configured org or origin', async () => {
  const h = harness()
  assert.equal((await h.action(request('/identity', { authorization: undefined }))).statusCode, 401)
  assert.equal((await h.action(request('/identity', { origin: 'https://unapproved.example.com' }))).statusCode, 403)
  assert.deepEqual(h.calls, [])
  const denied = harness({ denied: new ProxyError(401, 'EXPIRED', 'Sign in again.') })
  assert.equal((await denied.action(request('/identity'))).statusCode, 401)
  assert.deepEqual(denied.calls, ['platform'])
  const wrongOrg = await h.action(request('/identity', { 'x-gw-ims-org-id': '000000000000000000000002@AdobeOrg' }))
  assert.equal(wrongOrg.statusCode, 403)
  assert.equal(wrongOrg.body.data, undefined)
})

test('direct unauthorized collection calls cannot reach metadata and authorized calls receive a bounded page', async () => {
  for (const path of ['/access', '/customers']) {
    const h = harness()
    const result = await h.action(request(path, { authorization: undefined }))
    assert.equal(result.statusCode, 401)
    assert.equal(result.body.data, undefined)
    assert.deepEqual(h.calls, [])
    const unlisted = harness({ subject: 'customer-admin-not-publisher' })
    assert.equal((await unlisted.action(request(path))).statusCode, 403)
    assert.ok(!unlisted.calls.includes('customers'))
  }
  const h = harness()
  const result = await h.action(request('/customers'))
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.body.data, { environment: 'Stage', customers: [], nextCursor: null })
  assert.deepEqual(h.calls, ['platform', 'userinfo', 'customers'])
  assert.equal(result.headers['Cache-Control'], 'no-store')
  const before = h.calls.filter(call => call === 'customers').length
  for (const query of ['limit=0', 'limit=51', 'cursor=bad', 'prefix=other', 'limit=2&limit=3']) {
    assert.equal((await h.action({ ...request('/customers'), __ow_query: query })).statusCode, 400)
  }
  for (const fields of [{ limit: [25] }, { limit: true }, { prefix: 'other' }, { __ow_query: { limit: 25 } }]) {
    assert.equal((await h.action({ ...request('/customers'), ...fields })).statusCode, 400)
  }
  assert.equal(h.calls.filter(call => call === 'customers').length, before)
  assert.equal((await h.action({ ...request(), __ow_method: 'delete' })).statusCode, 405)
})

test('policy revocation takes effect on the next request without a separate publisher session', async () => {
  const policy = config()
  const action = createAction(policy, {
    logger: { info () {} }, validateIMS: async () => {},
    fetch: async () => Response.json({ sub: subject })
  })
  assert.equal((await action(request())).statusCode, 200)
  policy.users = [{ subject: 'replacement-operator', permissions: ['customers:read'] }]
  assert.equal((await action(request())).statusCode, 403)
})

test('strict CORS and preflight do not authenticate or disclose environment', async () => {
  const h = harness()
  const result = await h.action({
    __ow_method: 'options', __ow_path: '/access',
    __ow_headers: {
      origin, 'access-control-request-method': 'GET',
      'access-control-request-headers': 'Authorization, X-Gw-Ims-Org-Id'
    }
  })
  assert.equal(result.statusCode, 200)
  assert.deepEqual(h.calls, [])
  assert.deepEqual(result.body.data, { preflight: true })
  for (const badOrigin of ['https://evil.example.com', 'https://admin.example.com.evil.example']) {
    const denied = await h.action(request('/access', { origin: badOrigin }))
    assert.equal(denied.statusCode, 403)
    assert.equal(denied.headers['Access-Control-Allow-Origin'], undefined)
  }
  assert.deepEqual(h.calls, [])
})

test('Runtime owns CORS on allowed-origin errors while server origin and user checks still deny access', async () => {
  for (const options of [
    { subject: 'unlisted-publisher' },
    { denied: new ProxyError(401, 'EXPIRED', 'Sign in again.') }
  ]) {
    const h = harness(options)
    const result = await h.action(request())
    assert.equal(result.statusCode, options.denied ? 401 : 403)
    assert.equal(result.body.data, undefined)
    assert.equal(result.headers['Access-Control-Allow-Origin'], undefined)
    assert.equal(result.headers['Access-Control-Allow-Credentials'], undefined)
    assert.equal(result.headers['Cache-Control'], 'no-store')
  }
  const h = harness()
  const result = await h.action(request('/access', { origin: 'https://unapproved.example.com' }))
  assert.equal(result.statusCode, 403)
  assert.equal(result.body.error.code, 'ORIGIN_NOT_ALLOWED')
  assert.deepEqual(h.calls, [])
})

test('disabled policy and identity-provider failure fail closed with no customer payload', async () => {
  const disabled = createAction(preparePublisherConfiguration({}), { logger: { info () {} } })
  assert.equal((await disabled(request())).statusCode, 503)
  const action = createAction(config(), {
    logger: { info () {} }, validateIMS: async () => {},
    fetch: async () => new Response('unavailable', { status: 503 })
  })
  const result = await action(request())
  assert.equal(result.statusCode, 503)
  assert.equal(result.body.data, undefined)
  const identity = await action(request('/identity'))
  assert.equal(identity.statusCode, 503)
  assert.equal(identity.body.data, undefined)
})

test('offboarding start requires explicit publisher permission, valid origin, platform auth and JSON before storage access', async () => {
  const selection = {
    imsOrgId: orgId, tenantId: 'synthetic-tenant-identity', connectionId: 'synthetic-connection-identity',
    revision: 'a'.repeat(64), idempotencyKey: '00000000-0000-4000-8000-000000000001'
  }
  const post = () => ({
    ...request('/offboarding', { 'content-type': 'application/json' }), __ow_method: 'post',
    __ow_body: Buffer.from(JSON.stringify(selection)).toString('base64')
  })
  for (const options of [{}, { subject: 'unlisted-user' }, { denied: new ProxyError(401, 'EXPIRED', 'Sign in again.') }]) {
    const h = harness(options)
    const result = await h.action(post())
    assert.equal(result.statusCode, options.denied ? 401 : 403)
    assert.ok(!h.calls.includes('offboarding-start'))
  }
  const h = harness({ permissions: ['customers:read', 'customers:offboard'] })
  for (const patch of [
    { __ow_headers: { ...post().__ow_headers, authorization: undefined } },
    { __ow_headers: { ...post().__ow_headers, origin: 'https://evil.example.com' } },
    { __ow_headers: { ...post().__ow_headers, 'content-type': 'text/plain' } },
    { __ow_query: 'revision=override' },
    { __ow_body: 'not-base64' },
    { revision: 'ambiguous-merged-parameter' }
  ]) {
    assert.ok((await h.action({ ...post(), ...patch })).statusCode >= 400)
    assert.ok(!h.calls.includes('offboarding-start'))
  }
  const result = await h.action(post())
  assert.equal(result.statusCode, 202)
  assert.equal(result.body.data.status, 'blocked')
  assert.deepEqual(result.body.data.input, selection)
  assert.equal(result.headers['Cache-Control'], 'no-store')
  assert.equal(result.headers['Access-Control-Allow-Origin'], undefined)
  assert.ok(!h.logs.join().includes('sensitive-token'))
  const parsed = { ...post(), __ow_body: undefined, ...selection }
  assert.equal((await h.action(parsed)).statusCode, 202)
})

test('job status reauthorizes read access and preflight cannot start an offboarding job', async () => {
  const h = harness()
  const result = await h.action({ ...request('/offboarding'), __ow_query: 'jobId=existing-job' })
  assert.equal(result.statusCode, 200)
  assert.deepEqual(h.calls, ['platform', 'userinfo', 'offboarding-status'])
  const denied = harness({ subject: 'unlisted-user' })
  assert.equal((await denied.action({ ...request('/offboarding'), jobId: 'existing-job' })).statusCode, 403)
  assert.ok(!denied.calls.includes('offboarding-status'))
  const preflight = harness()
  const options = {
    __ow_method: 'options', __ow_path: '/offboarding',
    __ow_headers: { origin, 'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,x-gw-ims-org-id,content-type' }
  }
  assert.equal((await preflight.action(options)).statusCode, 200)
  assert.deepEqual(preflight.calls, [])
})

test('reconciliation requires publisher offboarding permission on every call and accepts only an explicit JSON POST', async () => {
  const selection = {
    imsOrgId: orgId, tenantId: 'synthetic-tenant-identity', connectionId: 'synthetic-connection-identity',
    revision: 'a'.repeat(64), jobId: '00000000-0000-4000-8000-000000000001'
  }
  const post = { ...request('/offboarding/reconcile', { 'content-type': 'application/json' }),
    __ow_method: 'post', ...selection }
  for (const options of [{}, { subject: 'unlisted-user' },
    { denied: new ProxyError(401, 'EXPIRED', 'Sign in again.') }]) {
    const h = harness(options)
    assert.ok((await h.action(post)).statusCode >= 400)
    assert.ok(!h.calls.includes('offboarding-reconcile'))
  }
  const h = harness({ permissions: ['customers:read', 'customers:offboard'] })
  assert.equal((await h.action({ ...post, __ow_method: 'get' })).statusCode, 405)
  assert.equal((await h.action({ ...post, __ow_query: 'revision=override' })).statusCode, 400)
  assert.ok(!h.calls.includes('offboarding-reconcile'))
  const response = await h.action(post)
  assert.equal(response.statusCode, 202)
  assert.equal(response.body.data.status, 'blocked')
  assert.equal(response.headers['Cache-Control'], 'no-store')
  assert.equal(h.calls.filter(call => call === 'offboarding-reconcile').length, 1)
  const preflight = await h.action({
    __ow_method: 'options', __ow_path: '/offboarding/reconcile',
    __ow_headers: { origin, 'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,x-gw-ims-org-id,content-type' }
  })
  assert.equal(preflight.statusCode, 200)
  assert.equal(h.calls.filter(call => call === 'offboarding-reconcile').length, 1)
})

test('subscription preparation reauthorizes publisher mutations and preflight never starts draining', async () => {
  const input = { imsOrgId: orgId, tenantId: 'synthetic-tenant-identity', connectionId: 'synthetic-connection-identity',
    jobId: '00000000-0000-4000-8000-000000000001', revision: 'a'.repeat(64) }
  const post = { ...request('/offboarding/subscriptions', { 'content-type': 'application/json' }), __ow_method: 'post', ...input }
  for (const options of [{}, { subject: 'unlisted-user' }, { denied: new ProxyError(401, 'EXPIRED', 'Sign in again.') }]) {
    const h = harness(options)
    assert.ok((await h.action(post)).statusCode >= 400)
    assert.ok(!h.calls.includes('offboarding-subscriptions'))
  }
  const h = harness({ permissions: ['customers:read', 'customers:offboard'] })
  for (const patch of [{ __ow_method: 'get' }, { __ow_query: 'revision=override' },
    { __ow_headers: { ...post.__ow_headers, origin: 'https://untrusted.example.com' } },
    { __ow_headers: { ...post.__ow_headers, 'content-type': 'text/plain' } }]) {
    assert.ok((await h.action({ ...post, ...patch })).statusCode >= 400)
    assert.ok(!h.calls.includes('offboarding-subscriptions'))
  }
  assert.equal((await h.action({ __ow_method: 'options', __ow_path: '/offboarding/subscriptions',
    __ow_headers: { origin, 'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,x-gw-ims-org-id,content-type' } })).statusCode, 200)
  assert.ok(!h.calls.includes('offboarding-subscriptions'))
  const result = await h.action(post)
  assert.equal(result.statusCode, 202)
  assert.equal(result.headers['Cache-Control'], 'no-store')
  assert.equal(h.calls.filter(call => call === 'offboarding-subscriptions').length, 1)
})
