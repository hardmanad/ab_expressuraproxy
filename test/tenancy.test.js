const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createAction: createWorkfrontAction } = require('../actions/workfront-proxy')
const { createAction: createApprovalAction } = require('../actions/approval-proxy')
const { createAction: createSessionAction } = require('../actions/oauth-session')
const { createCleanup } = require('../actions/oauth-session/cleanup')
const { createWebhook } = require('../actions/workfront-deletions')
const { createUploadService } = require('../actions/workfront-proxy/uploads')
const { resolveTenantContext } = require('../actions/tenancy')
const { prepareConfiguration } = require('../scripts/configure-action')

const ORIGIN = 'https://localhost:5241'
const ORG_A = '000000000000000000000001@AdobeOrg'
const ORG_B = '000000000000000000000002@AdobeOrg'
const environment = {
  WORKFRONT_HOST: 'legacy.my.workfront.adobe.com', IMS_ORG_ID: ORG_A,
  OAUTH_WEB_CLIENT_ID: 'synthetic-web-client', OAUTH_SPA_CLIENT_ID: 'synthetic-spa-client',
  WORKFRONT_OWNER_NAMESPACE: 'synthetic-service-environment', SERVICE_MODE: 'multiTenant',
  ADOBE_S2S_CLIENT_ID: 'synthetic-db-client', ADOBE_S2S_CLIENT_SECRET: 'synthetic-db-secret',
  ADOBE_S2S_SCOPES: 'openid,AdobeID', AIO_DB_REGION: 'amer'
}
const configs = prepareConfiguration(environment)
const connections = new Map([
  [ORG_A, { organizationId: ORG_A, tenantId: 'tenant-aaaaaaaaaaaaaaaa', connectionId: 'connection-aaaaaaaaaaaaaaaa',
    customerId: 'a'.repeat(32), host: 'alpha.my.workfront.adobe.com', state: 'active' }],
  [ORG_B, { organizationId: ORG_B, tenantId: 'tenant-bbbbbbbbbbbbbbbb', connectionId: 'connection-bbbbbbbbbbbbbbbb',
    customerId: 'b'.repeat(32), host: 'beta.my.workfront.com', state: 'active' }]
])
const search = { operation: 'searchEsmProjects', tokenType: 'Bearer', query: 'Design' }
const uuid = '550e8400-e29b-41d4-a716-446655440000'
const logger = { info () {}, debug () {}, error () {} }

function params (body = search, organizationId = ORG_A, headers = {}, extra = {}) {
  return {
    __ow_method: 'post', __ow_headers: {
      origin: ORIGIN, authorization: 'Bearer synthetic-user-token',
      'x-gw-ims-org-id': organizationId, 'x-workfront-access-token': 'synthetic-user-token',
      'content-type': 'application/json', ...headers
    },
    __ow_body: Buffer.from(JSON.stringify(body)).toString('base64'), ...extra
  }
}

function harness (overrides = {}) {
  const calls = []
  const lookups = []
  let legacyAuthCalls = 0
  const dependencies = {
    logger,
    subscriptionStore: {
      route: () => 'synthetic-route', get: async () => null,
      assertActiveConnection: async context => assert.equal(connections.get(context.organizationId)?.state, 'active')
    },
    validateIMS: async () => { legacyAuthCalls++ },
    verifyTenantPrincipal: async () => ({ subject: 'synthetic-individual', organizationIds: [ORG_A, ORG_B] }),
    findActiveConnection: async id => { lookups.push(id); return connections.get(id) ?? null },
    fetch: async (url, options) => {
      calls.push({ url: String(url), ...options })
      return new Response(JSON.stringify({ data: [{ ID: new URL(url).hostname, name: 'Synthetic project' }] }),
        { headers: { 'Content-Type': 'application/json' } })
    },
    ...overrides
  }
  return {
    dependencies, calls, lookups, legacyAuthCalls: () => legacyAuthCalls,
    action: createWorkfrontAction(configs['workfront-proxy'], dependencies)
  }
}

test('multi-tenant requests cannot use the legacy IMS hook as organization membership evidence', async () => {
  const h = harness({ verifyTenantPrincipal: undefined })
  const result = await h.action(params())
  assert.equal(result.statusCode, 503)
  assert.equal(result.body.error.code, 'TENANT_SERVICES_UNAVAILABLE')
  assert.equal(h.legacyAuthCalls(), 0)
  assert.deepEqual(h.lookups, [])
  assert.deepEqual(h.calls, [])
  assert.equal(result.headers['Access-Control-Allow-Origin'], ORIGIN)
})

test('rejects asserted organizations and incomplete principal evidence before tenant lookup', async () => {
  for (const [principal, code] of [
    [{ subject: 'synthetic-individual', organizationIds: [ORG_A] }, 'TENANT_PERMISSION_DENIED'],
    [{ sub: 'synthetic-individual', organizationId: ORG_B }, 'TENANT_PRINCIPAL_UNAVAILABLE'],
    [{ subject: 'synthetic-individual', organizationIds: [ORG_B, 'invalid'] }, 'TENANT_PRINCIPAL_UNAVAILABLE']
  ]) {
    const h = harness({ verifyTenantPrincipal: async () => principal })
    const result = await h.action(params(search, ORG_B))
    assert.equal(result.body.error.code, code)
    assert.deepEqual(h.lookups, [])
    assert.deepEqual(h.calls, [])
  }
})

test('routes interleaved organizations to immutable registry connections without a legacy-host fallback', async () => {
  const h = harness()
  for (const id of [ORG_A, ORG_B, ORG_A]) {
    const result = await h.action(params(search, id))
    assert.equal(result.statusCode, 200)
    assert.equal(result.body.data[0].ID, connections.get(id).host)
  }
  assert.deepEqual(h.lookups, [ORG_A, ORG_B, ORG_A])
  assert.equal(h.legacyAuthCalls(), 0)
  assert.equal(configs['workfront-proxy'].host, environment.WORKFRONT_HOST)
  for (const call of h.calls) {
    assert.notEqual(new URL(call.url).hostname, environment.WORKFRONT_HOST)
    assert.equal(new URL(call.url).pathname, '/attask/api/v22.0/PROJ/search')
    assert.equal(new URL(call.url).searchParams.get('esmID_Mod'), 'notnull')
    assert.deepEqual(call.headers, { Accept: 'application/json', Authorization: 'Bearer synthetic-user-token' })
  }
})

test('reports missing connections and rejects mismatched, suspended or unsafe registry records', async () => {
  const record = connections.get(ORG_A)
  const cases = [
    [null, 'TENANT_NOT_CONFIGURED'],
    [undefined, 'TENANT_CONNECTION_INVALID'],
    [{ ...record, organizationId: ORG_B }, 'TENANT_CONNECTION_INVALID'],
    [{ ...record, state: 'suspended' }, 'TENANT_CONNECTION_INVALID'],
    [{ ...record, customerId: undefined }, 'TENANT_CONNECTION_INVALID'],
    ...['localhost', '127.0.0.1', 'attacker.example', 'alpha.my.workfront.com:443',
      'https://alpha.my.workfront.com', 'alpha.my.workfront.com.attacker.example']
      .map(host => [{ ...record, host }, 'TENANT_CONNECTION_INVALID'])
  ]
  for (const [connection, code] of cases) {
    const h = harness({ findActiveConnection: async () => connection })
    assert.equal((await h.action(params())).body.error.code, code)
    assert.deepEqual(h.calls, [])
  }
})

test('discovery exposes only the selected connection and never claims submission health', async () => {
  const h = harness()
  const result = await h.action(params({ operation: 'getTenantContext' }, ORG_B,
    { 'x-workfront-access-token': undefined }))
  assert.equal(result.statusCode, 200)
  assert.deepEqual(Object.keys(result.body.data).sort(),
    ['connectionId', 'imsOrgId', 'submission', 'tenantId', 'workfrontHost'].sort())
  assert.equal(result.body.data.connectionId, connections.get(ORG_B).connectionId)
  assert.equal(result.body.data.imsOrgId, ORG_B)
  assert.equal(result.body.data.submission.allowed, false)
  assert.equal(result.body.data.submission.code, 'TENANT_SUBMISSION_NOT_READY')
  assert.equal(result.body.data.submission.deliveryStatus, 'unverified')
  assert.deepEqual(h.calls, [])
  assert.equal((await h.action(params({ operation: 'getTenantContext', host: environment.WORKFRONT_HOST }))).statusCode, 400)
  assert.equal((await h.action(params(search, ORG_A, {}, { serviceMode: 'singleTenant' }))).statusCode, 400)
})

test('read-only tenant discovery advertises configured upload concurrency without submission readiness', async () => {
  const selected = prepareConfiguration({ ...environment,
    WORKFRONT_UPLOAD_CONCURRENCY_PER_USER: '2', WORKFRONT_UPLOAD_CONCURRENCY_PER_TENANT: '5'
  })['workfront-proxy']
  const h = harness()
  const action = createWorkfrontAction(selected, h.dependencies)
  const result = await action(params({ operation: 'getTenantContext', includeUploadConcurrency: true }, ORG_B))
  assert.equal(result.statusCode, 200, JSON.stringify(result.body))
  assert.deepEqual(result.body.data.upload.concurrency, { perUser: 2, perTenant: 5 })
  assert.equal(result.body.data.submission.allowed, false)
  assert.equal(result.body.data.imsOrgId, ORG_B)
  assert.deepEqual(h.calls, [])
  const plain = await action(params({ operation: 'getTenantContext', includeUploadConcurrency: false }))
  assert.equal(plain.body.data.upload, undefined)
  for (const extra of [{ includeUploadConcurrency: 3 }, { includeUploadConcurrency: true, perUser: 10 },
    { includeUploadConcurrency: true, includeWorkerAttachment: true }]) {
    assert.equal((await action(params({ operation: 'getTenantContext', ...extra }))).statusCode, 400)
  }
})

test('scopes resource ownership to environment, tenant, connection and verified individual', async () => {
  const h = harness()
  const config = configs['workfront-proxy']
  const headers = params().__ow_headers
  const original = await resolveTenantContext(headers, config, h.dependencies)
  assert.equal(original.owner, (await resolveTenantContext(headers, config, h.dependencies)).owner)
  for (const [configuration, dependencies, selected] of [
    [{ ...config, ownerNamespace: 'another-environment' }, h.dependencies, headers],
    [config, { ...h.dependencies, verifyTenantPrincipal: async () =>
      ({ subject: 'another-individual', organizationIds: [ORG_A] }) }, headers],
    [config, { ...h.dependencies, findActiveConnection: async () =>
      ({ ...connections.get(ORG_A), connectionId: 'replacement-connection-aaaa' }) }, headers],
    [config, { ...h.dependencies, findActiveConnection: async () =>
      ({ ...connections.get(ORG_A), tenantId: 'another-tenant-aaaaaaaa' }) }, headers],
    [config, h.dependencies, { ...headers, 'x-gw-ims-org-id': ORG_B }]
  ]) {
    assert.notEqual((await resolveTenantContext(selected, configuration, dependencies)).owner, original.owner)
  }
})

test('blocks submission paths without saved registrations before uploads, stores, workers or upstream mutations', async () => {
  const h = harness({
    uploads: { handle: async () => assert.fail('Legacy upload service must not run') },
    findActiveConnection: async id => ({ ...connections.get(id), healthy: true, submissionAllowed: true })
  })
  for (const input of [
    { operation: 'apiRequest', tokenType: 'Bearer', method: 'POST', path: 'DOCU', body: { name: 'Synthetic export' } },
    { operation: 'apiRequest', tokenType: 'Bearer', method: 'PUT', path: 'TASK/task-1', body: { name: 'Synthetic task' } },
    { operation: 'prepareUpload', fileName: 'export.png', contentType: 'image/png', sizeBytes: 10, submissionId: uuid },
    { operation: 'finishUpload', uploadId: uuid, transferId: uuid, tokenType: 'Bearer' }
  ]) {
    const result = await h.action(params(input))
    assert.equal(result.statusCode, 409)
    assert.equal(result.body.error.code, 'TENANT_SUBMISSION_NOT_READY')
    assert.equal(result.body.error.reconciliationRequired, false)
  }
  assert.deepEqual(h.calls, [])
})

test('blocks legacy storage lookups, broad REST actions, sessionID reads and mixed individual grants', async () => {
  const uploadCalls = []
  const h = harness({ tenantUploads: { handle: async (input, owner) => {
    uploadCalls.push({ input, owner })
    return { statusCode: 200, data: input.operation === 'deleteUpload'
      ? { deleted: true, uploadId: input.uploadId } : { jobId: input.jobId, state: 'queued' } }
  } } })
  assert.equal((await h.action(params({ operation: 'getUploadStatus', jobId: uuid }))).statusCode, 200)
  assert.equal(uploadCalls.length, 1)
  assert.match(uploadCalls[0].owner, /^[a-f0-9]{64}$/)
  assert.equal((await h.action(params({ operation: 'deleteUpload', uploadId: uuid }))).body.data.deleted, true)
  assert.equal(uploadCalls.length, 2)
  assert.equal(uploadCalls[1].owner, uploadCalls[0].owner)
  assert.equal((await h.action(params({ operation: 'getDeletionStatus',
    receipts: [{ documentId: 'd'.repeat(32), documentVersionId: 'e'.repeat(32) }] }))).body.error.code, 'TENANT_STORAGE_UNAVAILABLE')
  for (const input of [
    { operation: 'apiRequest', tokenType: 'Bearer', method: 'GET', path: 'TASK/search' },
    { operation: 'apiRequest', tokenType: 'Bearer', method: 'GET', path: 'PROJ/search', query: { action: 'calculateTimeline' } },
    { operation: 'apiRequest', tokenType: 'sessionID', method: 'GET', path: 'PROJ/search' }
  ]) {
    assert.equal((await h.action(params(input))).body.error.code, 'TENANT_OPERATION_NOT_ALLOWED')
  }
  assert.equal((await h.action(params(search, ORG_A, { 'x-workfront-access-token': 'another-user-token' }))).body.error.code,
    'WORKFRONT_IDENTITY_MISMATCH')
  assert.deepEqual(h.calls, [])
})

test('reuses connector reads on each verified tenant host without a legacy-host or credential fallback', async () => {
  const h = harness({ fetch: async (url, options) => {
    h.calls.push({ url: String(url), ...options })
    const path = new URL(url).pathname
    const data = path.endsWith('/templates')
      ? { templates: [{ templateId: 'template-1', name: 'Design', privateField: 'not-returned' }] }
      : path.endsWith('/templates/template-1')
        ? { templateId: 'template-1', name: 'Design', stages: [] }
        : { isApprovalActive: true, isEsmAsset: true, frameSyncStatus: null,
            userInfo: { isEditable: false, hasLicenseAccess: true } }
    return new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } })
  } })
  const action = createApprovalAction(configs['approval-proxy'], h.dependencies)
  for (const org of [ORG_A, ORG_B, ORG_A]) {
    for (const input of [
      { operation: 'listTemplates' }, { operation: 'getTemplate', templateId: 'template-1' },
      { operation: 'getApproval', documentVersionId: 'version-1' }
    ]) {
      const result = await action(params(input, org))
      assert.equal(result.statusCode, 200)
      const call = h.calls.at(-1)
      assert.equal(new URL(call.url).hostname, connections.get(org).host)
      assert.ok(new URL(call.url).pathname.startsWith('/unified-approvals-connector/api/v1/'))
      assert.equal(call.method, 'GET')
      assert.equal(call.headers.Authorization, 'Bearer synthetic-user-token')
      assert.deepEqual(Object.keys(call.headers).sort(), ['Accept', 'Authorization', 'x-request-id'])
      assert.equal(call.redirect, 'manual')
      assert.equal(call.credentials, 'omit')
      assert.ok(!JSON.stringify(result).includes('not-returned'))
    }
  }
  assert.equal(configs['approval-proxy'].host, environment.WORKFRONT_HOST)
  assert.equal(h.legacyAuthCalls(), 0)
})

test('approval reads reject mixed grants, forged membership and inactive registrations before connector access', async () => {
  for (const [dependencies, headers, code] of [
    [{}, { 'x-workfront-access-token': 'other-user-token' }, 'WORKFRONT_IDENTITY_MISMATCH'],
    [{ verifyTenantPrincipal: async () => ({ subject: 'user', organizationIds: [ORG_B] }) }, {}, 'TENANT_PERMISSION_DENIED'],
    [{ findActiveConnection: async () => ({ ...connections.get(ORG_A), state: 'suspended' }) }, {}, 'TENANT_CONNECTION_INVALID'],
    [{ findActiveConnection: async () => null }, {}, 'TENANT_NOT_CONFIGURED'],
    [{ verifyTenantPrincipal: undefined }, {}, 'TENANT_SERVICES_UNAVAILABLE']
  ]) {
    const h = harness(dependencies)
    const result = await createApprovalAction(configs['approval-proxy'], h.dependencies)(params({ operation: 'listTemplates' }, ORG_A, headers))
    assert.equal(result.body.error.code, code)
    assert.deepEqual(h.calls, [])
  }
})

test('default approval verification uses the individual own-grant customer/session flow, not organization discovery or admin access', async () => {
  const grant = ['synthetic-header', Buffer.from(JSON.stringify({
    type: 'access_token', client_id: environment.OAUTH_SPA_CLIENT_ID, scope: 'openid profile'
  })).toString('base64url'), 'synthetic-signature'].join('.')
  const calls = []
  const events = []
  const action = createApprovalAction(configs['approval-proxy'], {
    logger,
    validateIMS: async () => assert.fail('No legacy invocation fallback'),
    findActiveConnection: async org => {
      events.push('registry')
      assert.equal(events[0], '/ims/validate_token/v1')
      return connections.get(org)
    },
    fetch: async (url, options) => {
      const parsed = new URL(url)
      calls.push({ url: String(url), ...options })
      events.push(parsed.pathname)
      assert.equal(options.headers.Authorization, `Bearer ${grant}`)
      const data = parsed.pathname === '/ims/validate_token/v1' ? { valid: true }
        : parsed.pathname === '/ims/userinfo/v2' ? { sub: 'synthetic-individual' }
          : parsed.pathname.endsWith('/cust/currentCustomer') ? { data: [{ ID: 'a'.repeat(32), imsOrgID: ORG_A }] }
            : parsed.pathname.endsWith('/session') ? { data: {
              userID: 'c'.repeat(32), customerID: 'a'.repeat(32), isAdmin: false, sessionID: 'private-session'
            } }
              : { templates: [{ templateId: 'template-1', name: 'Design' }] }
      return new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } })
    }
  })
  const result = await action(params({ operation: 'listTemplates' }, ORG_A, {
    authorization: `Bearer ${grant}`, 'x-workfront-access-token': grant
  }))
  assert.equal(result.statusCode, 200)
  assert.deepEqual(calls.map(call => new URL(call.url).pathname), [
    '/ims/validate_token/v1', '/ims/userinfo/v2',
    '/attask/api/unsupported/cust/currentCustomer', '/attask/api/v21.0/session',
    '/unified-approvals-connector/api/v1/templates'
  ])
  assert.equal(events.filter(value => value === 'registry').length, 1)
  assert.equal(new URL(calls.at(-1).url).hostname, connections.get(ORG_A).host)
  assert.ok(!JSON.stringify(result).includes('private-session'))
  assert.ok(!JSON.stringify(calls.at(-1)).includes('private-session'))
})

test('default approval verification never reaches the connector after invalid individual or customer/session evidence', async () => {
  const grant = ['synthetic-header', Buffer.from(JSON.stringify({
    type: 'access_token', client_id: environment.OAUTH_SPA_CLIENT_ID, scope: 'openid profile'
  })).toString('base64url'), 'synthetic-signature'].join('.')
  for (const failure of ['individual', 'session', 'customer', 'organization']) {
    const calls = []
    let lookups = 0
    const action = createApprovalAction(configs['approval-proxy'], {
      logger,
      findActiveConnection: async org => { lookups++; return connections.get(org) },
      fetch: async (url) => {
        const path = new URL(url).pathname
        calls.push(path)
        assert.ok(!path.includes('unified-approvals-connector'), 'Unverified access reached the approval connector')
        const data = path === '/ims/validate_token/v1' ? { valid: failure !== 'individual' }
          : path === '/ims/userinfo/v2' ? { sub: 'synthetic-individual' }
            : path.endsWith('/cust/currentCustomer') ? { data: [{
              ID: failure === 'customer' ? 'b'.repeat(32) : 'a'.repeat(32),
              imsOrgID: failure === 'organization' ? ORG_B : ORG_A
            }] }
              : { data: { userID: 'c'.repeat(32), customerID: 'a'.repeat(32), isAdmin: false } }
        return new Response(JSON.stringify(data), {
          status: failure === 'session' && path.endsWith('/session') ? 401 : 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
    })
    const result = await action(params({ operation: 'listTemplates' }, ORG_A, {
      authorization: `Bearer ${grant}`, 'x-workfront-access-token': grant
    }))
    assert.ok(result.statusCode >= 400)
    assert.equal(result.body.data, undefined)
    if (failure === 'individual') assert.equal(lookups, 0)
  }
})

test('experimental connector reads do not authorize writes without saved registrations', async () => {
  const h = harness()
  const action = createApprovalAction(configs['approval-proxy'], h.dependencies)
  const result = await action(params({
    operation: 'createApproval', documentVersionId: 'version-1', templateId: 'template-1', submissionId: uuid,
    paths: [{ pathId: 'path-1', stages: [{ stageId: 'stage-1', parentIds: [],
      participants: [{ participantId: 'user-1', participantType: 'USER', participantRole: 'approver' }] }] }]
  }))
  assert.equal(result.statusCode, 409)
  assert.equal(result.body.error.code, 'TENANT_SUBMISSION_NOT_READY')
  assert.deepEqual(h.calls, [])
})

test('a tenant connector denial remains an explicit error without another host, token or retry', async () => {
  const h = harness({ fetch: async (url, options) => {
    h.calls.push({ url: String(url), ...options })
    return new Response(JSON.stringify({ message: 'Access denied' }), {
      status: 403, headers: { 'Content-Type': 'application/json' }
    })
  } })
  const result = await createApprovalAction(configs['approval-proxy'], h.dependencies)(params({ operation: 'listTemplates' }))
  assert.equal(result.statusCode, 403)
  assert.equal(result.body.error.code, 'UPSTREAM_PERMISSION_DENIED')
  assert.equal(result.body.data, undefined)
  assert.equal(h.calls.length, 1)
  assert.equal(new URL(h.calls[0].url).hostname, connections.get(ORG_A).host)
})

test('does not access legacy remembered sessions, retention, staging or deletion stores', async () => {
  const h = harness({ store: {
    read: async () => assert.fail('Legacy store must not be read'),
    record: async () => assert.fail('Legacy deletion proof must not be written')
  } })
  const session = createSessionAction(configs['oauth-session'], h.dependencies)
  const resumed = await session(params({ operation: 'resume', sessionId: 'a'.repeat(43) }))
  assert.equal(resumed.statusCode, 503)
  assert.equal(resumed.body.error.code, 'TENANT_SESSION_UNAVAILABLE')
  assert.equal((await createCleanup(configs['oauth-session'], {
    ...h.dependencies, store: { cleanup: async () => 0 }
  })()).data.removed, 0)
  assert.throws(() => createUploadService(configs['workfront-proxy'], h.dependencies), { code: 'TENANT_UPLOADS_UNAVAILABLE' })
  const webhook = createWebhook({
    ...configs['workfront-deletions'], deletions: { customerId: 'c'.repeat(32) }
  }, 'a'.repeat(64), h.dependencies)
  const result = await webhook(params({ eventType: 'DELETE' }))
  assert.equal(result.statusCode, 400)
  assert.equal(result.body.error.code, 'INVALID_INPUT')
  assert.deepEqual(h.calls, [])
})

test('build configuration rejects misspelled profiles and propagates the opt-in mode to customer actions', () => {
  for (const value of ['', null, 'multitenant', true]) {
    assert.throws(() => prepareConfiguration({ ...environment, SERVICE_MODE: value }), { code: 'CONFIGURATION_ERROR' })
  }
  for (const [action, config] of Object.entries(configs)) {
    if (action !== 'publisher-admin') assert.equal(config.serviceMode, 'multiTenant')
  }
  const fixed = prepareConfiguration({ ...environment, SERVICE_MODE: 'singleTenant',
    ADOBE_S2S_CLIENT_ID: 'synthetic-database-client', ADOBE_S2S_CLIENT_SECRET: 'synthetic-private-secret',
    ADOBE_S2S_SCOPES: 'openid,AdobeID', AIO_DB_REGION: 'amer' })
  for (const [action, config] of Object.entries(fixed)) {
    if (action === 'publisher-admin') continue
    assert.equal(config.serviceMode, 'singleTenant')
  }
})
