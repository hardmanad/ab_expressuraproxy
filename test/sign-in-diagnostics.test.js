const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createAction } = require('../actions/workfront-proxy')
const { ProxyError } = require('../actions/approval-proxy/validation')

const ORG = '000000000000000000000001@AdobeOrg'
const OTHER = '000000000000000000000002@AdobeOrg'
const config = {
  host: 'configured.my.workfront.adobe.com', version: '21.0', timeout: 100,
  imsOrg: ORG, ownerNamespace: 'synthetic-environment', origins: ['https://localhost:5241']
}
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' }
})
const identity = () => json({ sub: 'synthetic-individual', email: 'private@example.test', name: 'Private identity' })
const params = (body = { operation: 'diagnoseSignIn' }, headers = {}, extra = {}) => ({
  __ow_method: 'post', __ow_headers: {
    origin: config.origins[0], authorization: 'Bearer synthetic-ims-token',
    'x-gw-ims-org-id': ORG, 'content-type': 'application/json',
    'x-workfront-access-token': 'different-token-must-not-be-used', ...headers
  },
  __ow_body: Buffer.from(JSON.stringify(body)).toString('base64'), ...extra
})

function harness (responses = [], overrides = {}, configuration = config) {
  const calls = []
  const logs = []
  let authorizations = 0
  const action = createAction(configuration, {
    logger: { info: value => logs.push(value), error: value => logs.push(value) },
    fetch: async (url, options) => {
      calls.push({ url: String(url), ...options })
      assert.ok(responses.length, 'Unexpected network request')
      const next = responses.shift()
      return typeof next === 'function' ? next(url, options) : next
    },
    validateIMS: async () => { authorizations++ },
    ...overrides
  })
  return { action, calls, logs, authorizations: () => authorizations }
}

test('diagnoses sign-in with fixed read-only endpoints and returns no identity, token or project data', async () => {
  const h = harness([identity(), json({ data: [{ ID: 'private-project-id' }] })])
  const result = await h.action(params())
  assert.equal(result.statusCode, 200)
  assert.equal(result.body.data.diagnosticOnly, true)
  assert.equal(result.body.data.organizationScope, 'configuredBackend')
  for (const stage of ['adobeIdentity', 'organizationAccess', 'workfrontAccess']) {
    assert.equal(result.body.data[stage].status, 'verified')
  }
  assert.deepEqual(h.calls.map(call => new URL(call.url).pathname), ['/ims/userinfo/v2', '/attask/api/v21.0/PROJ/search'])
  assert.ok(h.calls.every(call => call.method === undefined || call.method === 'GET'))
  assert.ok(h.calls.every(call => call.redirect === 'manual' && call.credentials === 'omit'))
  assert.equal(h.calls[1].headers.Authorization, 'Bearer synthetic-ims-token')
  assert.equal(new URL(h.calls[1].url).hostname, config.host)
  assert.deepEqual(Object.fromEntries(new URL(h.calls[1].url).searchParams), { fields: 'ID', $$LIMIT: '1', $$FIRST: '0' })
  for (const value of ['synthetic-individual', 'private@example.test', 'Private identity', 'private-project-id',
    'synthetic-ims-token', 'different-token-must-not-be-used']) {
    assert.ok(!JSON.stringify(result).includes(value))
    assert.ok(!JSON.stringify(h.logs).includes(value))
  }
})

test('reports identity and backend authorization failures separately without advancing or retrying', async () => {
  const invalid = harness([json({}, 401)])
  const rejected = (await invalid.action(params())).body.data
  assert.equal(rejected.adobeIdentity.status, 'failed')
  assert.equal(rejected.organizationAccess.status, 'notChecked')
  assert.equal(rejected.workfrontAccess.status, 'notChecked')
  assert.equal(invalid.calls.length, 1)
  assert.equal(invalid.authorizations(), 0)

  const denied = harness([identity()], { validateIMS: async () => {
    throw new ProxyError(403, 'INVOCATION_PERMISSION_DENIED', 'Denied')
  } })
  const report = (await denied.action(params())).body.data
  assert.equal(report.adobeIdentity.status, 'verified')
  assert.equal(report.organizationAccess.status, 'failed')
  assert.equal(report.workfrontAccess.status, 'notChecked')
  assert.equal(denied.calls.length, 1)
  assert.ok(denied.logs.some(value => value.includes('"organizationAccess":"failed"')))
})

test('the diagnostic can verify identity without a configured org header but ordinary operations remain protected', async () => {
  const h = harness([identity(), identity()])
  for (const organization of [OTHER, undefined]) {
    const report = (await h.action(params(undefined, { 'x-gw-ims-org-id': organization }))).body.data
    assert.equal(report.adobeIdentity.status, 'verified')
    assert.equal(report.organizationAccess.status, 'unverified')
    assert.equal(report.workfrontAccess.status, 'notChecked')
  }
  const normal = await h.action(params({ operation: 'apiRequest', tokenType: 'Bearer', method: 'GET', path: 'PROJ/search' },
    { 'x-gw-ims-org-id': OTHER }))
  assert.equal(normal.statusCode, 403)
  assert.equal((await h.action(params({ operation: 'unknown' }, { 'x-gw-ims-org-id': OTHER }))).statusCode, 403)
  assert.equal((await h.action(params(undefined, {
    'x-gw-ims-org-id': OTHER, 'content-type': 'text/plain'
  }))).statusCode, 403)
  assert.equal((await h.action(params(undefined, { 'x-gw-ims-org-id': OTHER },
    { __ow_body: 'invalid-json' }))).statusCode, 403)
  assert.equal(h.authorizations(), 0)
  assert.equal(h.calls.length, 2)
})

test('Workfront denial or malformed results do not erase verified Adobe identity or imply administrator access', async () => {
  for (const response of [json({}, 403), json({ data: [{ name: 'Missing ID' }] })]) {
    const h = harness([identity(), response])
    const report = (await h.action(params())).body.data
    assert.equal(report.adobeIdentity.status, 'verified')
    assert.equal(report.organizationAccess.status, 'verified')
    assert.equal(report.workfrontAccess.status, 'failed')
    assert.equal(h.calls.length, 2)
  }
})

test('multi-tenant identity success never substitutes for missing membership verification or mismatched subjects', async () => {
  const h = harness([identity()], {}, { ...config, serviceMode: 'multiTenant' })
  const report = (await h.action(params())).body.data
  assert.equal(report.organizationScope, 'tenantMembership')
  assert.equal(report.adobeIdentity.status, 'verified')
  assert.equal(report.organizationAccess.status, 'unverified')
  assert.equal(report.workfrontAccess.status, 'notChecked')
  assert.equal(h.authorizations(), 0)
  assert.equal(h.calls.length, 1)

  const mismatch = harness([identity()], {
    verifyTenantPrincipal: async () => ({ subject: 'another-person', organizationIds: [ORG] }),
    findActiveConnection: async () => assert.fail('No lookup before matching identity')
  }, { ...config, serviceMode: 'multiTenant' })
  assert.equal((await mismatch.action(params())).body.data.organizationAccess.code, 'IMS_IDENTITY_MISMATCH')
  const unauthorized = harness([identity()], {
    verifyTenantPrincipal: async () => ({ subject: 'synthetic-individual', organizationIds: [OTHER] }),
    findActiveConnection: async () => assert.fail('No lookup for an unauthorized organization')
  }, { ...config, serviceMode: 'multiTenant' })
  const refused = (await unauthorized.action(params())).body.data
  assert.equal(refused.organizationAccess.status, 'failed')
  assert.equal(refused.workfrontAccess.status, 'notChecked')
  assert.equal(unauthorized.calls.length, 1)
})

test('multi-tenant diagnosis checks only the resolved connection and separates missing connections from membership', async () => {
  const services = {
    verifyTenantPrincipal: async () => ({ subject: 'synthetic-individual', organizationIds: [OTHER] }),
    findActiveConnection: async () => null
  }
  const missing = harness([identity()], services, { ...config, serviceMode: 'multiTenant' })
  const report = (await missing.action(params(undefined, { 'x-gw-ims-org-id': OTHER }))).body.data
  assert.equal(report.organizationAccess.status, 'verified')
  assert.equal(report.workfrontAccess.status, 'notChecked')
  assert.equal(report.workfrontAccess.code, 'TENANT_NOT_CONFIGURED')

  const h = harness([identity(), json({ data: [] })], {
    ...services, findActiveConnection: async () => ({
      organizationId: OTHER, tenantId: 'tenant-aaaaaaaaaaaaaaaa', connectionId: 'connection-aaaaaaaaaaaa',
      host: 'resolved.my.workfront.com', customerId: 'a'.repeat(32), state: 'active'
    })
  }, { ...config, serviceMode: 'multiTenant' })
  const verified = await h.action(params(undefined, { 'x-gw-ims-org-id': OTHER }))
  assert.equal(verified.body.data.workfrontAccess.status, 'verified')
  assert.equal(new URL(h.calls[1].url).hostname, 'resolved.my.workfront.com')
  const blocked = await h.action(params({ operation: 'apiRequest', tokenType: 'Bearer', method: 'POST',
    path: 'DOCU', body: { name: 'Cannot submit' } }, { 'x-gw-ims-org-id': OTHER }))
  assert.equal(blocked.statusCode, 409)
  assert.equal(h.calls.length, 2)
})

test('rejects diagnostic destinations, credentials and transport overrides before any identity request', async () => {
  const h = harness()
  for (const field of ['host', 'url', 'token', 'organizationId', 'path', 'method']) {
    assert.equal((await h.action(params({ operation: 'diagnoseSignIn', [field]: 'untrusted' }))).statusCode, 400)
  }
  assert.equal((await h.action(params(undefined, { authorization: undefined }))).statusCode, 401)
  assert.equal((await h.action(params(undefined, {}, { __ow_path: '/other' }))).statusCode, 400)
  assert.equal((await h.action(params(undefined, { origin: 'https://untrusted.example' }))).statusCode, 403)
  assert.equal(h.calls.length, 0)
})

test('bounds a stalled Workfront probe to five seconds without repeating it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stalled = (url, options) => new Response(new ReadableStream({
    start (controller) {
      options.signal.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true })
    }
  }), { headers: { 'Content-Type': 'application/json' } })
  const h = harness([identity(), stalled], {}, { ...config, timeout: 8000 })
  let completed = false
  const pending = h.action(params()).then(result => { completed = true; return result })
  await new Promise(setImmediate)
  assert.equal(h.calls.length, 2)
  t.mock.timers.tick(4999)
  await new Promise(setImmediate)
  assert.equal(completed, false)
  t.mock.timers.tick(1)
  const report = (await pending).body.data
  assert.equal(report.adobeIdentity.status, 'verified')
  assert.equal(report.workfrontAccess.status, 'failed')
  assert.equal(report.workfrontAccess.code, 'WORKFRONT_TIMEOUT')
  assert.equal(h.calls.length, 2)
})
