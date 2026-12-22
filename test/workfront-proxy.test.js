const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createAction } = require('../actions/workfront-proxy')
const { ProxyError, validateConfig } = require('../actions/workfront-proxy/validation')

const ORIGIN = 'https://localhost:5241'
const config = {
  host: 'tenant.my.workfront.adobe.com', version: '21.0', origins: [ORIGIN],
  timeout: 100, imsOrg: '000000000000000000000001@AdobeOrg', ownerNamespace: 'synthetic-runtime-namespace'
}
const search = { operation: 'apiRequest', tokenType: 'sessionID', method: 'GET', path: 'PROJ/search' }

function params (input = search, headers = {}, extra = {}) {
  return {
    __ow_method: 'post',
    __ow_headers: {
      origin: ORIGIN, authorization: 'Bearer ims-sensitive-token',
      'x-gw-ims-org-id': config.imsOrg, 'x-workfront-access-token': 'wf-sensitive-token',
      'content-type': 'application/json', cookie: 'do-not-forward', ...headers
    },
    __ow_body: Buffer.from(JSON.stringify(input)).toString('base64'), ...extra
  }
}

function json (data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } })
}

function harness (responses = [], validateIMS) {
  const calls = []
  const authCalls = []
  const logs = []
  const errors = []
  const fetch = async (url, options) => {
    calls.push({ url: String(url), ...options })
    assert.ok(responses.length, 'Unexpected upstream request or retry')
    const next = responses.shift()
    return typeof next === 'function' ? next(url, options) : next
  }
  const logger = { info: value => logs.push(value), error: value => { logs.push(value); errors.push(JSON.parse(value)) } }
  const authenticate = async headers => {
    authCalls.push(headers)
    if (validateIMS) await validateIMS(headers)
  }
  return { calls, authCalls, logs, errors, action: createAction(config, { fetch, logger, validateIMS: authenticate }) }
}

test('pins project searches and encodes decoded filters exactly once without forwarding IMS or cookies', async () => {
  const h = harness([json({ data: [{ ID: 'proj-1', name: 'Example' }], totalCount: 3 })])
  const result = await h.action(params({ ...search, query: {
    name: 'A&B + %2F', name_Mod: 'cicontains', fields: 'ID,name,status',
    'DE:CustomText': 'x/y', 'OR:1:owner:name': 'someone',
    filters: { username: 'business-filter', password: 'business-value' },
    '$$FIRST': 0, '$$LIMIT': 2000, ID_Sort: 'asc'
  } }))
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.body.data, [{ ID: 'proj-1', name: 'Example' }])
  assert.deepEqual(result.body.meta, { totalCount: 3 })
  assert.equal(result.body.delivery, 'inline')
  assert.match(result.body.requestId, /^[0-9a-f-]{36}$/)
  const url = new URL(h.calls[0].url)
  assert.equal(url.origin, `https://${config.host}`)
  assert.equal(url.pathname, '/attask/api/v21.0/PROJ/search')
  assert.equal(url.searchParams.get('name'), 'A&B + %2F')
  assert.equal(url.searchParams.get('DE:CustomText'), 'x/y')
  assert.equal(url.searchParams.get('filters'), '{"username":"business-filter","password":"business-value"}')
  assert.equal(url.searchParams.get('$$LIMIT'), '2000')
  assert.deepEqual(h.calls[0].headers, { Accept: 'application/json', SessionID: 'wf-sensitive-token' })
  assert.equal(h.calls[0].redirect, 'manual')
  assert.equal(h.calls[0].credentials, 'omit')
  assert.equal(h.calls.length, 1)
  assert.equal(h.authCalls.length, 1)
  assert.equal(result.headers['Access-Control-Allow-Origin'], ORIGIN)
  assert.equal(result.headers.Vary, 'Origin')
  assert.ok(!JSON.stringify(h.logs).includes('someone'))
  assert.ok(!JSON.stringify(h.logs).includes('sensitive-token'))
})

test('read-only DNS failures are actionable and logged at error level without raw network details', async () => {
  const h = harness([() => {
    throw new TypeError('private-network-details wf-sensitive-token', {
      cause: Object.assign(new Error('private cause'), { code: 'ENOTFOUND' })
    })
  }])
  const result = await h.action(params())
  assert.equal(result.statusCode, 502)
  assert.equal(result.body.error.code, 'WORKFRONT_HOST_NOT_FOUND')
  assert.equal(result.body.error.reconciliationRequired, false)
  const logs = h.logs.map(line => JSON.parse(line))
  assert.equal(logs.length, 1)
  assert.deepEqual(h.errors, logs)
  assert.equal(logs[0].event, 'request.failed')
  assert.equal(logs[0].requestId, result.body.requestId)
  assert.equal(logs[0].code, result.body.error.code)
  assert.equal(h.calls.length, 1)
  assert.ok(!JSON.stringify(h.logs).includes('private'))
  assert.ok(!JSON.stringify(h.logs).includes('sensitive-token'))
})

test('DNS failure for a write preserves uncertain-outcome reconciliation instead of suggesting safe retry', async () => {
  const h = harness([() => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('DNS failure'), { code: 'ENOTFOUND' }) })
  }])
  const result = await h.action(params({ ...search, path: 'TASK', method: 'POST', body: { name: 'Example' } }))
  assert.equal(result.body.error.code, 'WORKFRONT_OUTCOME_UNKNOWN')
  assert.equal(result.body.error.reconciliationRequired, true)
  assert.equal(h.calls.length, 1)
  assert.equal(h.errors[0].requestId, result.body.requestId)
})

test('generic aliases, two unrelated resources, CRUD and business actions share form transport', async () => {
  const requests = [
    { ...search, path: 'task/task-1', method: 'PUT', tokenType: 'Bearer', body: { updates: { name: 'Task', password: 'business-data' } } },
    { ...search, path: 'project/proj-1/calculateTimeline', method: 'PUT', body: { force: true } },
    { ...search, path: 'DOCU', method: 'POST', query: { fields: 'ID,currentVersionID' }, body: { updates: '{"name":"Export","handle":"h-1"}' } },
    { ...search, path: 'TASK/task-1', method: 'DELETE', body: { force: true } },
    { ...search, path: 'portfolio/portfolio-1', method: 'GET' },
    { ...search, path: 'project/proj-1', method: 'PUT', body: { action: 'calculateFinance' } }
  ]
  const h = harness(requests.map(() => json({ data: { ID: 'result' } }, 201)))
  for (const request of requests) {
    const result = await h.action(params(request))
    assert.equal(result.statusCode, 200)
    assert.equal(result.body.upstreamStatus, 201)
  }
  assert.equal(h.calls[0].headers.Authorization, 'Bearer wf-sensitive-token')
  assert.equal(h.calls[0].headers.SessionID, undefined)
  assert.equal(h.calls[0].headers['Content-Type'], 'application/x-www-form-urlencoded')
  assert.deepEqual(JSON.parse(new URLSearchParams(h.calls[0].body).get('updates')), { name: 'Task', password: 'business-data' })
  assert.equal(new URLSearchParams(h.calls[2].body).get('updates'), requests[2].body.updates)
  assert.equal(h.calls[4].body, undefined)
  assert.equal(h.calls.length, requests.length)
})

test('version status uses v22 for esmVersionID even when the configured API version is v21', async () => {
  const documentId = 'a'.repeat(32)
  const versionId = 'b'.repeat(32)
  const calls = []
  const action = createAction(config, {
    validateIMS: async () => {},
    verifiedOwner: async () => 'verified-owner',
    uploads: {},
    versions: { read: async () => ({ value: null, etag: null }) },
    fetch: async (url, options) => {
      const target = new URL(url)
      calls.push({ target, method: options.method })
      if (target.pathname.includes('/attask/api/')) {
        assert.equal(target.searchParams.get('fields'), 'ID,name,currentVersionID,projectID,currentVersion:esmVersionID')
        if (target.pathname !== `/attask/api/v22.0/DOCU/${documentId}`) return json({ error: 'Invalid field selector' }, 422)
        return json({ data: { ID: documentId, currentVersionID: versionId, name: 'Image',
          projectID: 'c'.repeat(32), currentVersion: { esmVersionID: '1' } } })
      }
      assert.equal(target.pathname, `/unified-approvals-connector/api/v1/approvals/DOCV/${versionId}`)
      return json({ isApprovalActive: true })
    }
  })
  const result = await action(params({ operation: 'getVersionContext', tokenType: 'Bearer', documentId }))
  assert.equal(result.statusCode, 200, JSON.stringify(result.body))
  assert.equal(result.body.data.version, '2')
  assert.equal(calls.length, 2)
  assert.ok(calls.every(call => call.method === 'GET'))
})

test('ESM search pins v22 and a non-null esmID filter while preserving partial-name matching', async () => {
  const eligible = [{ ID: 'esm-1', name: 'Art ESM 1' }, { ID: 'esm-2', name: 'Art ESM 2' }]
  const h = harness([json({ data: eligible })])
  const result = await h.action(params({ operation: 'searchEsmProjects', tokenType: 'Bearer', query: '  aRt &  ' }))
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.body.data, eligible)
  assert.equal(h.calls.length, 1)
  const url = new URL(h.calls[0].url)
  assert.equal(url.origin, `https://${config.host}`)
  assert.equal(url.pathname, '/attask/api/v22.0/PROJ/search')
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    name: 'aRt &', name_Mod: 'cicontains', name_Sort: 'asc',
    esmID_Mod: 'notnull', fields: 'ID,name', $$LIMIT: '20', $$FIRST: '0'
  })
  assert.deepEqual(h.calls[0].headers, { Accept: 'application/json', Authorization: 'Bearer wf-sensitive-token' })
  assert.equal(config.version, '21.0')
})

test('ESM search accepts empty results and reports failures without retrying an unrestricted query', async () => {
  const h = harness([json({ data: [] }), json({ error: 'unavailable' }, 503)])
  const input = { operation: 'searchEsmProjects', tokenType: 'sessionID', query: 'Art' }
  const result = await h.action(params(input))
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.body.data, [])
  assert.deepEqual(h.calls[0].headers, { Accept: 'application/json', SessionID: 'wf-sensitive-token' })
  const failure = await h.action(params(input))
  assert.equal(failure.statusCode, 502)
  assert.equal(failure.body.error.code, 'WORKFRONT_UNAVAILABLE')
  assert.equal(failure.body.data, undefined)
  assert.equal(h.calls.length, 2)
  assert.ok(h.calls.every(call => new URL(call.url).searchParams.get('esmID_Mod') === 'notnull'))
})

test('ESM search rejects invalid names, auth types and caller-controlled destinations or filters', async () => {
  const input = { operation: 'searchEsmProjects', tokenType: 'Bearer', query: 'Art' }
  const h = harness()
  for (const query of [undefined, '', ' a ', {}, 'x'.repeat(257)]) {
    assert.equal((await h.action(params({ ...input, query }))).statusCode, 400)
  }
  for (const extra of [
    { tokenType: undefined }, { version: '21.0' }, { path: 'TASK/search' }, { method: 'POST' },
    { host: 'evil.example' }, { storageMode: 'LEGACY' }, { body: {} }
  ]) assert.equal((await h.action(params({ ...input, ...extra }))).statusCode, 400)
  assert.equal(h.calls.length, 0)
})

test('rejects unsafe routes, credential endpoints, nested requests and control-plane overrides without fetch', async () => {
  const h = harness()
  for (const path of [
    '', '../PROJ', '/PROJ', 'PROJ//search', 'https://evil.example/PROJ', '//evil.example/PROJ',
    'PROJ/%2fsearch', 'PROJ/%252e%252e', 'PROJ\\search', 'PROJ/./search', 'PROJ/a?name=x',
    'PROJ/a#fragment', 'user@evil.example', 'PROJ/a\nb', 'internal/proj', 'unsupported/PROJ',
    'attask/api/v20.0/PROJ', 'Login', 'LoGoUt', 'getApiKey', 'USER/u/resetPassword',
    'oauth2/token', 'unified-approvals-connector', 'batch', 'PROJ/batch', 'upload', 'DOCU/d/download',
    'login,PROJ', 'PROJ/p,password', 'USER/u/changePassword', 'OAuth2Client', 'USER/u/getSessionID'
  ]) {
    assert.ok((await h.action(params({ ...search, path }))).statusCode >= 400, path)
  }
  for (const extra of [
    { url: 'https://evil.example' }, { host: 'evil.example' }, { baseUrl: 'https://evil.example' },
    { headers: { Authorization: 'wrong-token' } }, { WORKFRONT_HOST: 'evil.example' },
    { __ow_headers: {} }, { __OW_API_KEY: 'caller-key' }, { requestId: 'caller-id' }
  ]) {
    assert.equal((await h.action(params({ ...search, ...extra }))).statusCode, 400)
  }
  for (const extra of [
    { __OW_API_KEY: 'caller-key' }, { __ow_api_key: 'caller-key' }, { host: 'evil.example' },
    { __ow_query: 'method=delete' }, { __ow_path: '/other' }
  ]) assert.equal((await h.action(params(search, {}, extra))).statusCode, 400)
  assert.equal((await h.action(params({ ...search, query: { requests: [{ path: 'login', method: 'POST' }] } }))).body.error.code, 'UNSUPPORTED_OPERATION')
  assert.equal(h.calls.length, 0)
})

test('restricts transport parameters but preserves nested business data and JSON strings', async () => {
  const h = harness([json({ data: [] })])
  for (const key of [
    'apiKey', 'SESSIONID', 'username', 'PASSWORD', 'cookie', 'Authorization', 'access_token',
    'refresh_token', 'method', 'Umethod', '__ow_api_key'
  ]) {
    for (const input of [
      { ...search, query: { [key]: 'x' } },
      { ...search, method: 'PUT', body: { [key]: 'x' } }
    ]) assert.equal((await h.action(params(input))).statusCode, 400, key)
  }
  for (const input of [
    { ...search, body: {} }, { ...search, method: 'PATCH' }, { ...search, tokenType: undefined },
    { ...search, tokenType: 'bearer' }, { ...search, query: { fields: 'ID', FIELDS: 'name' } },
    { ...search, method: 'PUT', query: { fields: 'ID' }, body: { FIELDS: 'name' } },
    { ...search, query: { name: null } }, { ...search, query: { '$$LIMIT': 2001 } },
    { ...search, query: { '$$FIRST': -1 } }, { ...search, query: { '$$LIMIT': 2.5 } },
    { ...search, method: 'POST', body: { updates: Array.from({ length: 101 }, () => ({ name: 'x' })) } },
    { ...search, method: 'POST', body: { updates: '[' } },
    { ...search, query: { action: 'getApiKey' } }
  ]) assert.equal((await h.action(params(input))).statusCode, 400)
  const filters = '{"password":"business","username":"test","nested":{"access_token":"business"}}'
  const result = await h.action(params({ ...search, query: { filters } }))
  assert.equal(result.statusCode, 200)
  assert.equal(new URL(h.calls[0].url).searchParams.get('filters'), filters)
})

test('validates inclusive request, encoded URI, pagination and bulk boundaries', async () => {
  const h = harness([json({ data: [] }), json({ data: [] }), json({ data: [] })])
  const input = { ...search, method: 'POST', body: { name: '' } }
  const padding = 64 * 1024 - Buffer.byteLength(JSON.stringify(input))
  input.body.name = 'x'.repeat(padding)
  assert.equal((await h.action(params(input))).statusCode, 200)
  input.body.name += 'x'
  assert.equal((await h.action(params(input))).body.error.code, 'REQUEST_TOO_LARGE')
  const uriInput = { ...search, query: { name: '' } }
  const prefix = '/attask/api/v21.0/PROJ/search?name='
  uriInput.query.name = 'x'.repeat(8892 - prefix.length)
  assert.equal((await h.action(params(uriInput))).statusCode, 200)
  uriInput.query.name += 'x'
  assert.equal((await h.action(params(uriInput))).body.error.code, 'URI_TOO_LONG')
  assert.equal((await h.action(params({ ...search, method: 'POST', body: { updates: Array.from({ length: 100 }, () => ({ name: 'x' })) } }))).statusCode, 200)
  for (const raw of ['not-base64', Buffer.from('{broken').toString('base64'), Buffer.from([0xff]).toString('base64')]) {
    assert.equal((await h.action(params(search, {}, { __ow_body: raw }))).statusCode, 400)
  }
})

test('credential-free preflight and errors use exact origins only', async () => {
  const h = harness()
  const preflight = params(undefined, {
    authorization: undefined, 'x-gw-ims-org-id': undefined, 'x-workfront-access-token': undefined,
    'access-control-request-method': 'POST',
    'access-control-request-headers': 'Content-Type, Authorization, x-gw-ims-org-id, X-Workfront-Access-Token'
  }, { __ow_method: 'options', __ow_body: undefined })
  assert.equal((await h.action(preflight)).statusCode, 200)
  assert.equal(h.authCalls.length, 0)
  for (const origin of ['null', 'https://other.wxp.adobe-addons.com', 'https://localhost:5241.evil.example', ORIGIN + '/', 'https://express.adobe.com']) {
    const result = await h.action(params(search, { origin }))
    assert.equal(result.statusCode, 403)
    assert.equal(result.headers['Access-Control-Allow-Origin'], undefined)
    assert.equal(result.headers.Vary, 'Origin')
  }
  for (const key of ['authorization', 'x-gw-ims-org-id']) {
    const result = await h.action(params(search, { [key]: undefined }))
    assert.ok(result.statusCode >= 400)
    assert.equal(result.headers['Access-Control-Allow-Origin'], ORIGIN)
  }
  assert.equal((await h.action({ ...preflight, __ow_headers: { ...preflight.__ow_headers, 'access-control-request-headers': 'X-Other' } })).statusCode, 400)
  assert.equal(h.calls.length, 0)
})

test('authenticates server callers and fails closed on IMS denial before Workfront', async () => {
  const h = harness([json({ data: [] })])
  assert.equal((await h.action(params(search, { origin: undefined }))).statusCode, 200)
  assert.equal(h.authCalls.length, 1)
  const denied = harness([], async () => { throw new ProxyError(401, 'INVOCATION_AUTH_FAILED', 'Adobe IMS rejected the invocation token.') })
  const result = await denied.action(params())
  assert.equal(result.statusCode, 401)
  assert.equal(result.headers['Access-Control-Allow-Origin'], ORIGIN)
  assert.equal(result.body.error.code, 'INVOCATION_AUTH_FAILED')
  assert.equal(denied.calls.length, 0)
  for (const token of [undefined, '', 'Bearer token', 'token\r\ninjection', 'x'.repeat(8193)]) {
    assert.equal((await h.action(params(search, { 'x-workfront-access-token': token }))).body.error.code, 'WORKFRONT_TOKEN_REQUIRED')
  }
})

test('normalizes Workfront 204, count/report/single objects and preserves data types', async () => {
  const cases = [
    [search, new Response(null, { status: 204 }), null],
    [search, new Response('', { status: 200, headers: { 'Content-Type': 'application/json' } }), null],
    [{ ...search, path: 'project/count' }, json({ count: 3 }), { count: 3 }],
    [{ ...search, path: 'hour/report' }, json({ Example: { sum_hours: 15 } }), { Example: { sum_hours: 15 } }],
    [{ ...search, path: 'project/p-1' }, json({ ID: 'p-1', name: 'Example' }), { ID: 'p-1', name: 'Example' }],
    [search, json({ data: false }), false],
    [search, json({ data: 0 }), 0],
    [search, json({ data: null }), null],
    [search, json({ data: { 'p-1': { ID: 'p-1' } } }), { 'p-1': { ID: 'p-1' } }]
  ]
  for (const [input, upstream, data] of cases) {
    const h = harness([upstream])
    const result = await h.action(params(input))
    assert.equal(result.statusCode, 200)
    assert.deepEqual(result.body.data, data)
    assert.equal(result.body.upstreamStatus, upstream.status)
  }
})

test('HTTP and HTTP-200 business errors are sanitized, retain CORS, and never fall back or retry', async () => {
  for (const [status, code] of [[401, 'WORKFRONT_TOKEN_INVALID'], [403, 'WORKFRONT_PERMISSION_DENIED'], [404, 'WORKFRONT_NOT_FOUND'], [422, 'WORKFRONT_INVALID_REQUEST'], [429, 'WORKFRONT_RATE_LIMITED']]) {
    const h = harness([json({ error: { message: 'wf-sensitive-token secret details' } }, status, { 'Retry-After': '60', 'Set-Cookie': 'secret-cookie' })])
    const result = await h.action(params())
    assert.equal(result.statusCode, status)
    assert.equal(result.body.error.code, code)
    assert.equal(result.body.error.upstreamStatus, status)
    assert.equal(result.body.error.retryable, false)
    assert.equal(result.headers['Access-Control-Allow-Origin'], ORIGIN)
    assert.equal(result.headers['Set-Cookie'], undefined)
    assert.equal(result.body.error.retryAfterSeconds, status === 429 ? 60 : undefined)
    assert.equal(h.calls.length, 1)
    assert.ok(!JSON.stringify(result).includes('sensitive-token'))
  }
  const h = harness([json({ error: { class: 'com.attask.common.AccessDeniedException', message: 'private upstream message' } })])
  const result = await h.action(params())
  assert.equal(result.statusCode, 403)
  assert.equal(result.body.error.upstreamStatus, 200)
  assert.equal(result.body.error.code, 'WORKFRONT_PERMISSION_DENIED')
  assert.ok(!JSON.stringify(result).includes('private upstream'))
  const invalidDelay = harness([json({}, 429, { 'Retry-After': 'secret-token' })])
  assert.equal((await invalidDelay.action(params())).body.error.retryAfterSeconds, undefined)
})

test('partial bulk responses retain successes and explicitly mark sanitized failures', async () => {
  const h = harness([json({ data: [{ ID: 'p-1' }, { error: { class: 'IllegalArgumentException', message: 'secret details' } }] })])
  const result = await h.action(params({ ...search, method: 'POST', body: { updates: [{ name: 'one' }, { name: 'two' }] } }))
  assert.equal(result.statusCode, 200)
  assert.equal(result.body.meta.partial, true)
  assert.deepEqual(result.body.data[0], { ID: 'p-1' })
  assert.equal(result.body.data[1].error.code, 'WORKFRONT_INVALID_REQUEST')
  assert.ok(!JSON.stringify(result).includes('secret details'))
})

test('rejects redirects, malformed or unknown envelopes, and oversized results without truncation', async () => {
  const cases = [
    [new Response(null, { status: 302, headers: { Location: 'https://evil.example' } }), 'WORKFRONT_REDIRECT_REJECTED'],
    [new Response('<html>login secret</html>', { headers: { 'Content-Type': 'text/html' } }), 'WORKFRONT_RESPONSE_INVALID'],
    [new Response('{broken', { headers: { 'Content-Type': 'application/json' } }), 'WORKFRONT_RESPONSE_INVALID'],
    [json({ unexpected: 'not-data' }), 'WORKFRONT_RESPONSE_INVALID'],
    [json({ data: 'x'.repeat(512 * 1024) }), 'RESPONSE_TOO_LARGE']
  ]
  for (const [upstream, code] of cases) {
    const h = harness([upstream])
    const result = await h.action(params())
    assert.equal(result.statusCode, 502)
    assert.equal(result.body.error.code, code)
    assert.equal(result.body.data, undefined)
    assert.equal(h.calls.length, 1)
    assert.ok(!JSON.stringify(result).includes('login secret'))
  }
})

test('mutations, bulk writes and named GET actions require reconciliation on uncertain failures with one attempt', async () => {
  const failures = [
    async () => { throw new TypeError('connection lost wf-sensitive-token') },
    async () => { throw new Error('unexpected transport failure') },
    () => new Promise((resolve, reject) => setTimeout(() => reject(new TypeError('late connection failure')), 110)),
    () => json({}, 503),
    () => new Response('{bad', { headers: { 'Content-Type': 'application/json' } })
  ]
  for (const request of [
    { ...search, method: 'POST', path: 'DOCU', body: { updates: { name: 'Export' } } },
    { ...search, method: 'PUT', path: 'task/t-1/move', body: { projectID: 'p-1' } },
    { ...search, method: 'DELETE', path: 'PROJ/p-1' },
    { ...search, path: 'PROJ/p-1/calculateTimeline' },
    { ...search, query: { action: 'calculateTimeline' } }
  ]) {
    for (const failure of failures) {
      const h = harness([failure])
      const result = await h.action(params(request))
      assert.equal(result.body.error.code, 'WORKFRONT_OUTCOME_UNKNOWN')
      assert.equal(result.body.error.reconciliationRequired, true)
      assert.equal(result.body.error.retryable, false)
      assert.equal(h.calls.length, 1)
    }
  }
  const h = harness([async () => { throw new TypeError('connection lost') }])
  assert.equal((await h.action(params())).body.error.code, 'WORKFRONT_UNAVAILABLE')
})

test('cancels while reading a stalled response and never retries', async () => {
  const h = harness([(url, options) => {
    const stream = new ReadableStream({
      start (controller) {
        options.signal.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true })
      }
    })
    return new Response(stream, { headers: { 'Content-Type': 'application/json' } })
  }])
  const result = await h.action(params())
  assert.equal(result.body.error.code, 'WORKFRONT_TIMEOUT')
  assert.equal(h.calls.length, 1)
})

test('document creation can finish after eight seconds without aborting or repeating the write', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const path of ['DOCU', 'document']) {
    let started
    const upstreamStarted = new Promise(resolve => { started = resolve })
    const h = harness([(url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      setTimeout(() => resolve(json({ data: { ID: 'document-1' } }, 201)), 9000)
      started()
    })])
    const pending = h.action(params({ ...search, method: 'POST', path, body: { updates: { name: 'Video' } } }))
    await upstreamStarted
    t.mock.timers.tick(8000)
    assert.equal(h.calls[0].signal.aborted, false)
    t.mock.timers.tick(1000)
    const result = await pending
    assert.equal(result.statusCode, 200)
    assert.equal(result.body.data.ID, 'document-1')
    assert.equal(h.calls.length, 1)
  }
})

test('document creation still stops at thirty seconds with an unknown outcome and no retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let started
  const upstreamStarted = new Promise(resolve => { started = resolve })
  const h = harness([(url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    started()
  })])
  const pending = h.action(params({ ...search, method: 'POST', path: 'DOCU', body: { updates: { name: 'Video' } } }))
  await upstreamStarted
  t.mock.timers.tick(29999)
  assert.equal(h.calls[0].signal.aborted, false)
  t.mock.timers.tick(1)
  const result = await pending
  assert.equal(result.statusCode, 502)
  assert.equal(result.body.error.code, 'WORKFRONT_OUTCOME_UNKNOWN')
  assert.equal(result.body.error.reconciliationRequired, true)
  assert.equal(result.body.error.retryable, false)
  assert.equal(h.calls.length, 1)
})

test('redacts echoed tokens in returned data and keys, and logs categories only', async () => {
  const h = harness([json({ data: { 'wf-sensitive-token': 'ims-sensitive-token', nested: ['Bearer ims-sensitive-token', 'wf-sensitive-token'] } })])
  const result = await h.action(params())
  assert.ok(!JSON.stringify(result).includes('sensitive-token'))
  assert.ok(!JSON.stringify(h.logs).includes('sensitive-token'))
  assert.equal(result.body.data['[REDACTED]'], '[REDACTED]')
  assert.equal(JSON.parse(h.logs[0]).operation, 'apiRequest')
  const short = harness([json({ data: 'a' })])
  const shortResult = await short.action(params(search, { 'x-workfront-access-token': 'a' }))
  assert.equal(shortResult.body.data, '[REDACTED]')
  assert.match(shortResult.body.requestId, /^[0-9a-f-]{36}$/)
  const growing = harness([json({ data: 'a'.repeat(100 * 1024) })])
  const bounded = await growing.action(params(search, { 'x-workfront-access-token': 'a' }))
  assert.equal(bounded.body.error.code, 'RESPONSE_TOO_LARGE')
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) < 1024 * 1024)
})

test('configuration rejects wildcard origins, URL host injection, invalid versions and caller-selected organization', () => {
  for (const host of ['https://evil.example', 'evil.example/path', 'evil.example:443', 'user@evil.example', '127.0.0.1']) {
    assert.throws(() => validateConfig({ ...config, host }), { code: 'CONFIGURATION_ERROR' })
  }
  for (const origins of [[], ['*'], ['https://*.wxp.adobe-addons.com'], ['null'], [ORIGIN + '/'], ['https://user:password@example.com']]) {
    assert.throws(() => validateConfig({ ...config, origins }), { code: 'CONFIGURATION_ERROR' })
  }
  for (const version of ['v21.0', '21.0/../20.0', '21.0?x=1']) assert.throws(() => validateConfig({ ...config, version }))
  assert.throws(() => validateConfig({ ...config, imsOrg: 'caller-org' }))
  for (const ownerNamespace of [undefined, '', 'namespace/path', 'namespace\0suffix']) {
    assert.throws(() => validateConfig({ ...config, ownerNamespace }), { code: 'CONFIGURATION_ERROR' })
  }
  validateConfig({ ...config, origins: [ORIGIN, 'https://my-id.wxp.adobe-addons.com'] })
})

test('accepts a configured organization but rejects another valid organization at request time', async () => {
  const configured = { ...config, imsOrg: '000000000000000000000002@AdobeOrg' }
  validateConfig(configured)
  let upstreamCalls = 0
  const action = createAction(configured, {
    validateIMS: async () => {},
    fetch: async () => { upstreamCalls++; return json({ data: [] }) },
    logger: { info () {}, error () {} }
  })
  const rejected = await action(params())
  assert.equal(rejected.statusCode, 403)
  assert.equal(rejected.body.error.code, 'INVOCATION_PERMISSION_DENIED')
  assert.equal(upstreamCalls, 0)
  assert.equal((await action(params(search, { 'x-gw-ims-org-id': configured.imsOrg }))).statusCode, 200)
  assert.equal(upstreamCalls, 1)
})
