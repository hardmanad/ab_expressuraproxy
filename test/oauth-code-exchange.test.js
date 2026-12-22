const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createAction, validateConfig } = require('../actions/oauth-code-exchange')

const ORIGIN = 'https://localhost:5241'
const config = { origins: [ORIGIN], timeout: 100, clientId: 'synthetic-spa-client' }
const input = {
  code: 'synthetic-one-time-code',
  codeVerifier: 'v'.repeat(43),
  redirectUri: 'https://express.adobe.com/static/oauth-redirect.html'
}
const token = { access_token: 'synthetic-access-token', token_type: 'bearer', expires_in: 3600 }
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' }
})
function params (body = input, headers = {}, extra = {}) {
  return {
    __ow_method: 'post',
    __ow_headers: { origin: ORIGIN, 'content-type': 'application/json', ...headers },
    __ow_body: Buffer.from(JSON.stringify(body)).toString('base64'),
    ...extra
  }
}
function harness (reply = () => json(token), configuration = config) {
  const calls = []
  const logs = []
  const errors = []
  return {
    calls, logs, errors,
    action: createAction(configuration, {
      fetch: async (...args) => { calls.push(args); return reply(...args) },
      logger: { info: value => logs.push(value), error: value => { logs.push(value); errors.push(JSON.parse(value)) } }
    })
  }
}

test('exchanges PKCE codes for the fixed Adobe client and projects only access-token fields', async () => {
  for (const redirectUri of [input.redirectUri, 'https://new.express.adobe.com/static/oauth-redirect.html']) {
    const h = harness(() => json({ ...token, refresh_token: 'not-for-browser', id_token: 'not-for-browser', profile: 'private' }))
    const result = await h.action(params({ ...input, redirectUri }, {
      authorization: 'Bearer do-not-forward', cookie: 'do-not-forward'
    }))
    assert.equal(result.statusCode, 200)
    assert.deepEqual(result.body.data, { ...token, token_type: 'Bearer' })
    assert.equal(result.headers['Access-Control-Allow-Origin'], ORIGIN)
    assert.equal(result.headers['Cache-Control'], 'no-store')
    assert.ok(!Object.hasOwn(result.headers, 'Access-Control-Allow-Credentials'))
    assert.equal(h.calls.length, 1)
    const [url, options] = h.calls[0]
    assert.equal(url, 'https://ims-na1.adobelogin.com/ims/token/v3')
    assert.equal(options.method, 'POST')
    assert.equal(options.redirect, 'manual')
    assert.equal(options.credentials, 'omit')
    assert.deepEqual(options.headers, { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' })
    assert.deepEqual(Object.fromEntries(new URLSearchParams(options.body)), {
      client_id: 'synthetic-spa-client', grant_type: 'authorization_code',
      code: input.code, code_verifier: input.codeVerifier, redirect_uri: redirectUri
    })
    for (const secret of [input.code, input.codeVerifier, token.access_token, 'not-for-browser', 'do-not-forward']) {
      assert.ok(!JSON.stringify(h.logs).includes(secret))
    }
    assert.ok(!JSON.stringify(result.body).includes('not-for-browser'))
  }
})

test('rejected exchanges log a safe failure event with the displayed request ID and upstream status', async () => {
  const h = harness(() => json({ error: `private-provider-details ${input.code}` }, 403))
  const result = await h.action(params())
  const failures = h.logs.map(line => JSON.parse(line)).filter(log => log.event === 'request.failed')
  assert.equal(failures.length, 1)
  assert.deepEqual(h.errors, failures)
  assert.equal(failures[0].requestId, result.body.requestId)
  assert.equal(failures[0].code, 'OAUTH_EXCHANGE_REJECTED')
  assert.equal(failures[0].status, 400)
  assert.equal(failures[0].upstreamStatus, 403)
  for (const secret of [input.code, input.codeVerifier, 'private-provider-details']) {
    assert.ok(!JSON.stringify(h.logs).includes(secret))
  }
})

test('supports credential-free exact-origin preflight but rejects unrelated origins and extra headers', async () => {
  const h = harness()
  const preflight = params(undefined, {
    'access-control-request-method': 'POST', 'access-control-request-headers': 'Content-Type'
  }, { __ow_method: 'options' })
  assert.equal((await h.action(preflight)).statusCode, 200)
  for (const origin of [undefined, 'null', 'https://express.adobe.com', 'https://localhost:5241.attacker.example']) {
    const result = await h.action(params(input, { origin }))
    assert.equal(result.statusCode, 403)
    assert.ok(!Object.hasOwn(result.headers, 'Access-Control-Allow-Origin'))
  }
  preflight.__ow_headers['access-control-request-headers'] = 'content-type, authorization'
  assert.equal((await h.action(preflight)).body.error.code, 'INVALID_PREFLIGHT')
  assert.equal(h.calls.length, 0)
})

test('rejects alternate destinations, clients, grants, redirects, verifiers and platform overrides before exchange', async () => {
  const h = harness()
  for (const mutation of [
    { url: 'https://attacker.example' }, { clientId: 'other-client' }, { client_id: 'other-client' },
    { grant_type: 'refresh_token' }, { refresh_token: 'secret' }, { scope: 'different' },
    { redirectUri: 'https://express.adobe.com/static/oauth-redirect.html?extra=true' },
    { redirectUri: 'https://attacker.example/callback' }, { code: '' }, { code: 'line\nbreak' },
    { code: 'c'.repeat(4097) }, { codeVerifier: 'v'.repeat(42) }, { codeVerifier: 'v'.repeat(129) },
    { codeVerifier: '!'.repeat(43) }
  ]) {
    assert.equal((await h.action(params({ ...input, ...mutation }))).body.error.code, 'INVALID_INPUT')
  }
  assert.equal((await h.action(params(input, {}, { config: { origins: ['https://attacker.example'] } }))).statusCode, 400)
  assert.equal((await h.action(params(input, {}, { __ow_query: 'url=override' }))).statusCode, 400)
  assert.equal((await h.action(params(input, {}, { __ow_method: 'get' }))).statusCode, 405)
  assert.equal((await h.action(params(input, { 'content-type': 'text/plain' }))).statusCode, 415)
  assert.equal((await h.action(params(input, {}, { __ow_body: 'not base64' }))).statusCode, 400)
  const atLimit = JSON.stringify({ ...input, padding: '' })
  for (const [bytes, status] of [[8192, 400], [8193, 413]]) {
    const body = JSON.stringify({ ...input, padding: 'x'.repeat(bytes - Buffer.byteLength(atLimit)) })
    assert.equal(Buffer.byteLength(body), bytes)
    assert.equal((await h.action(params(input, {}, { __ow_body: Buffer.from(body).toString('base64') }))).statusCode, status)
  }
  assert.equal(h.calls.length, 0)
})

test('never returns or logs raw provider errors and never retries rejected exchanges or redirects', async () => {
  for (const status of [302, 400, 401, 403, 429, 500]) {
    const h = harness(() => json({ error_description: input.code + input.codeVerifier + token.access_token }, status))
    const result = await h.action(params())
    assert.equal(result.statusCode, status >= 400 && status < 500 ? 400 : 502)
    assert.equal(result.body.error.upstreamStatus, status)
    assert.equal(result.body.error.retryable, false)
    assert.equal(result.body.error.code, 'OAUTH_EXCHANGE_REJECTED')
    assert.equal(result.headers['Access-Control-Allow-Origin'], ORIGIN)
    assert.equal(h.calls.length, 1)
    for (const secret of [input.code, input.codeVerifier, token.access_token]) {
      assert.ok(!JSON.stringify([result, h.logs]).includes(secret))
    }
  }
})

test('rejects malformed, oversized and unusable successful token responses without returning their contents', async () => {
  for (const reply of [
    () => new Response('not json'),
    () => json({ ...token, token_type: 'invalid' }),
    () => json({ ...token, access_token: 'bad token' }),
    () => json({ ...token, expires_in: 0 }),
    () => json({ ...token, expires_in: Number.MAX_SAFE_INTEGER }),
    () => json({ ...token, padding: 'x'.repeat(32 * 1024) })
  ]) {
    const h = harness(reply)
    const result = await h.action(params())
    assert.equal(result.body.error.code, 'OAUTH_RESPONSE_INVALID')
    assert.equal(result.body.error.retryable, false)
    assert.ok(!JSON.stringify(result.body).includes(token.access_token))
    assert.equal(h.calls.length, 1)
  }
})

test('connection loss and timeouts require a fresh sign-in, never retrying the same code', async () => {
  for (const reply of [
    async () => { throw new Error('do-not-log-' + input.code) },
    async (url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('do-not-log-' + input.code)), { once: true })
    })
  ]) {
    const h = harness(reply)
    const result = await h.action(params())
    assert.equal(result.statusCode, 503)
    assert.equal(result.body.error.code, 'OAUTH_EXCHANGE_UNCONFIRMED')
    assert.equal(result.body.error.retryable, false)
    assert.equal(h.calls.length, 1)
    assert.ok(!JSON.stringify([result, h.logs]).includes(input.code))
  }
})

test('configuration fails closed for wildcard, non-HTTPS and non-origin URLs', () => {
  for (const origin of ['*', 'https://*.wxp.adobe-addons.com', 'null', 'http://localhost:5241', ORIGIN + '/', 'https://u:p@example.com']) {
    assert.throws(() => validateConfig({ ...config, origins: [origin] }), { code: 'CONFIGURATION_ERROR' })
  }
})

test('uses the deployed OAuth registration and rejects missing or malformed client configuration', async () => {
  const h = harness(() => json(token), { ...config, clientId: 'another-registered-client' })
  assert.equal((await h.action(params())).statusCode, 200)
  assert.equal(new URLSearchParams(h.calls[0][1].body).get('client_id'), 'another-registered-client')
  for (const clientId of [undefined, '', '$OAUTH_SPA_CLIENT_ID', 'invalid client', 'x'.repeat(129)]) {
    const invalid = harness(() => json(token), { ...config, clientId })
    assert.equal((await invalid.action(params())).body.error.code, 'CONFIGURATION_ERROR')
    assert.equal(invalid.calls.length, 0)
  }
})
