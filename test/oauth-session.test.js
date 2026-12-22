const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const { createAction, validateConfig } = require('../actions/oauth-session')
const { SessionStore } = require('../actions/oauth-session/storage')
const { createCleanup } = require('../actions/oauth-session/cleanup')
const { SCOPES, MAX_AGE, hash } = require('../actions/oauth-session/session')
const { prepareConfiguration } = require('../scripts/configure-action')

const ORIGIN = 'https://iframe.example'
const ORG = '000000000000000000000001@AdobeOrg'
const config = {
  origins: [ORIGIN, 'https://second.example'], timeout: 100, host: 'tenant.my.workfront.adobe.com',
  imsOrg: ORG, clientId: 'synthetic-web-client', ownerNamespace: 'synthetic-runtime-namespace'
}
// Synthetic test-only credentials, never obtained from a real environment.
const defaults = { OAUTH_WEB_CLIENT_SECRET: 'synthetic-client-secret', OAUTH_TOKEN_ENCRYPTION_KEY: 'ab'.repeat(32) }
const exchange = { operation: 'exchange', code: 'synthetic-code', codeVerifier: 'v'.repeat(43), redirectUri: 'https://express.adobe.com/static/oauth-redirect.html' }
const token = { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', token_type: 'Bearer', expires_in: 3600, scope: SCOPES.join(' ') }
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const copy = value => JSON.parse(JSON.stringify(value))
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function params (input, headers = {}, extra = {}) {
  return {
    ...defaults, __ow_method: 'post', __ow_path: '', __ow_query: '',
    __ow_headers: { origin: ORIGIN, 'content-type': 'application/json', ...headers },
    __ow_body: Buffer.from(JSON.stringify(input)).toString('base64'), ...extra
  }
}

class MemoryStore {
  constructor () { this.records = new Map(); this.version = 0 }
  async get (id) { return this.records.has(id) ? copy(this.records.get(id)) : null }
  async put (id, data, etag) {
    const current = this.records.get(id)
    if ((current?.etag ?? null) !== etag) return null
    const result = { data: copy(data), etag: String(++this.version) }
    this.records.set(id, result)
    return copy(result)
  }
  async remove (id, etag) { if (this.records.get(id)?.etag === etag) this.records.delete(id) }
}

function harness (options = {}) {
  const store = options.store ?? new MemoryStore()
  let timestamp = 1800000000000
  const calls = []
  const logs = []
  const errors = []
  const authCalls = []
  const action = createAction(options.config ?? config, {
    ...options.dependencies,
    store, now: () => timestamp,
    validateInvocation: async headers => { authCalls.push(headers); await options.authenticate?.(headers) },
    verifiedOwner: async headers => headers.authorization === 'Bearer express-user-b' || headers.authorization === 'Bearer wrong-user-token' ? 'user-b' : 'user-a',
    logger: { info: value => logs.push(value), error: value => { logs.push(value); errors.push(JSON.parse(value)) } },
    timingLogger: { debug: value => logs.push(value) },
    fetch: async (url, request) => {
      calls.push({ url, request })
      return options.reply ? options.reply(url, request, calls.length) : json(token)
    }
  })
  return { store, calls, logs, errors, authCalls, action, advance: ms => { timestamp += ms }, now: () => timestamp,
    start: async () => {
      const response = await action(params(exchange))
      assert.equal(response.statusCode, 200, JSON.stringify(response.body))
      return response.body.data
    } }
}

function tenantHarness (options = {}) {
    const connection = {
      tenantId: 'tenant-synthetic-aaaaaaaa', connectionId: 'connection-synthetic-aaaaaaaa',
      organizationId: ORG, customerId: 'c'.repeat(32), host: config.host, state: 'active'
    }
    const checks = []
    const h = harness({
      ...options, config: { ...config, serviceMode: 'multiTenant', ...options.config },
      dependencies: {
        findActiveConnection: async () => connection,
        identityServices: headers => ({
          verifyIndividual: async () => {
            checks.push(headers.authorization)
            return { subject: headers.authorization === 'Bearer wrong-user-token' ? 'user-b' : 'user-a' }
          },
          readCurrentCustomer: async () => [{ ID: connection.customerId, imsOrgID: ORG }],
          readWorkfrontSession: async () => ({ customerID: connection.customerId, userID: 'd'.repeat(32), isAdmin: false })
        }),
        ...options.dependencies
      }
    })
    return {
      ...h, connection, checks,
      start: async () => {
        const response = await h.action(params({ ...exchange, operation: 'exchangeTenant', host: config.host }))
        assert.equal(response.statusCode, 200, JSON.stringify(response.body))
        return response.body.data
      }
    }
}

test('tenant exchange binds an ordinary user to the registered customer and revalidates even a cached access token', async () => {
    const h = tenantHarness()
    const first = await h.start()
    assert.equal(first.connection.imsOrgId, ORG)
    assert.equal(first.connection.workfrontHost, config.host)
    assert.equal(first.connection.submission.allowed, false)
    const record = h.store.records.get(hash(first.sessionId)).data
    assert.equal(record.version, 2)
    assert.equal(record.tenant.connectionId, h.connection.connectionId)
    assert.match(record.keyId, /^[a-f0-9]{16}$/)
    assert.ok(!JSON.stringify(record).includes(token.refresh_token))
    const resumed = await h.action(params({ operation: 'resumeTenant', sessionId: first.sessionId, host: config.host }))
    assert.deepEqual(resumed.body.data, first)
    assert.equal(h.checks.length, 2)
    assert.equal(h.calls.length, 1)
    h.connection.state = 'suspended'
    assert.equal((await h.action(params({ operation: 'resumeTenant', sessionId: first.sessionId, host: config.host }))).body.error.code,
      'TENANT_CONNECTION_INVALID')
    assert.equal(h.calls.length, 1)
    assert.deepEqual((await h.action(params({ operation: 'disconnectTenant', sessionId: first.sessionId, host: config.host }))).body.data,
      { disconnected: true })
})

test('unregistered sign-in distinguishes administrators from ordinary users without registering or saving a grant', async () => {
  for (const isAdmin of [false, true]) {
    const h = tenantHarness({ dependencies: {
      findActiveConnection: async () => null,
      identityServices: () => ({
        verifyIndividual: async () => ({ subject: 'user-a' }),
        readCurrentCustomer: async () => [{ ID: 'c'.repeat(32), imsOrgID: ORG }],
        readWorkfrontSession: async () => ({ customerID: 'c'.repeat(32), userID: 'd'.repeat(32), isAdmin })
      })
    } })
    const result = await h.action(params({ ...exchange, operation: 'exchangeTenant', host: config.host }))
    assert.equal(result.body.error.code, isAdmin ? 'TENANT_NOT_CONFIGURED' : 'TENANT_SETUP_ADMIN_REQUIRED')
    assert.equal(h.store.records.size, 0)
    assert.equal(h.calls.length, 1)
    assert.ok(!JSON.stringify(result).includes(token.access_token))
    assert.ok(!JSON.stringify(result).includes(token.refresh_token))
  }
})

test('explicit organization setup verifies the current administrator, enrolls, provisions and saves one remembered session only after success', async () => {
  for (const outcome of ['success', 'ordinary-user', 'partial']) {
    let h
    let active = false
    let provisionAttempts = 0
    const writes = []
    h = tenantHarness({
      config: { tenantSetup: { ...config, serviceMode: 'multiTenant', tenantIdentity: { clientIds: [config.clientId] } } },
      dependencies: {
        identityServices: () => ({
          session: { sessionID: 'synthetic-workfront-session' },
          verifyIndividual: async () => ({ subject: 'user-a' }),
          readCurrentCustomer: async () => [{ ID: 'c'.repeat(32), imsOrgID: ORG }],
          readWorkfrontSession: async () => ({
            customerID: 'c'.repeat(32), userID: 'd'.repeat(32), isAdmin: outcome !== 'ordinary-user'
          })
        }),
        tenantRegistry: {
          beginConnection: async binding => {
            writes.push(['reserve', binding])
            return { ...h.connection, state: active ? 'active' : 'pending' }
          },
          activateConnection: async () => { writes.push(['activate']); active = true; return h.connection }
        },
        initializeDatabaseEnrollment: async () => { writes.push(['enroll']) },
        subscriptionStore: {},
        provisionSubscriptions: async (configuration, connection, sessionId, options) => {
          provisionAttempts++
          writes.push(['provision'])
          assert.equal(configuration.ownerNamespace, config.ownerNamespace)
          assert.equal(connection.connectionId, h.connection.connectionId)
          assert.equal(sessionId, 'synthetic-workfront-session')
          assert.equal(options.key, defaults.OAUTH_TOKEN_ENCRYPTION_KEY)
          if (outcome === 'partial' && provisionAttempts === 1) {
            throw new (require('../actions/approval-proxy/validation').ProxyError)(
              409, 'SUBSCRIPTION_OUTCOME_UNKNOWN', 'Reconcile the existing subscription attempt.',
              { reconciliationRequired: true })
          }
        }
      }
    })
    const input = { ...exchange, operation: 'setupTenant', host: config.host }
    let result = await h.action(params(input))
    assert.equal(h.calls.length, 1)
    if (outcome === 'ordinary-user') {
      assert.equal(result.body.error.code, 'WORKFRONT_ADMIN_REQUIRED')
      assert.equal(writes.length, 0)
      assert.equal(h.store.records.size, 0)
      continue
    }
    assert.deepEqual(writes.map(item => item[0]), ['reserve', 'enroll', 'activate', 'provision'])
    assert.deepEqual(writes[0][1], { organizationId: ORG, customerId: h.connection.customerId, host: config.host })
    if (outcome === 'partial') {
      assert.equal(result.body.error.code, 'SUBSCRIPTION_OUTCOME_UNKNOWN')
      assert.equal(result.body.error.reconciliationRequired, true)
      assert.equal(h.store.records.size, 0)
      assert.equal(provisionAttempts, 1)
      result = await h.action(params({ ...input, code: 'fresh-sign-in-after-partial-setup' }))
      assert.equal(provisionAttempts, 2)
      assert.equal(writes.filter(item => item[0] === 'enroll').length, 1)
    }
    assert.equal(result.statusCode, 200, JSON.stringify(result.body))
    assert.equal(result.body.data.connection.connectionId, h.connection.connectionId)
    assert.equal(h.store.records.size, 1)
    assert.ok(!JSON.stringify([...h.store.records.values()]).includes(token.refresh_token))
  }
})

test('a suspended tenant cannot return a cached grant or persist a completed refresh as an active session', async () => {
  const cached = tenantHarness()
  const original = await cached.start()
  cached.connection.state = 'suspended'
  const denied = await cached.action(params({ operation: 'resumeTenant', sessionId: original.sessionId, host: config.host }))
  assert.ok(denied.statusCode >= 400)
  assert.equal(denied.body.data, undefined)
  assert.equal(cached.calls.length, 1)

  const sent = deferred()
  const finish = deferred()
  const refreshing = tenantHarness({ reply: async (url, request, count) => {
    if (count === 1) return json(token)
    sent.resolve()
    await finish.promise
    return json({ ...token, access_token: 'fresh-after-fence', refresh_token: 'rotated-after-fence' })
  } })
  const first = await refreshing.start()
  refreshing.advance(3600 * 1000)
  const pending = refreshing.action(params({ operation: 'resumeTenant', sessionId: first.sessionId, host: config.host }))
  await sent.promise
  refreshing.connection.state = 'suspended'
  finish.resolve()
  const result = await pending
  assert.ok(result.statusCode >= 400)
  assert.equal(result.body.data, undefined)
  assert.equal(refreshing.store.records.get(hash(first.sessionId)).data.state, 'revoked')
  assert.equal(refreshing.calls.length, 2)
})

test('one publisher keeps two customer sessions independent without a configured-host or administrator fallback', async () => {
  const secondHost = 'second.my.workfront.adobe.com'
  const otherOrg = '000000000000000000000002@AdobeOrg'
  const connections = new Map([
      [ORG, { organizationId: ORG, customerId: 'c'.repeat(32), host: config.host,
        tenantId: 'tenant-synthetic-aaaaaaaa', connectionId: 'connection-synthetic-aaaaaaaa', state: 'active' }],
      [otherOrg, { organizationId: otherOrg, customerId: 'e'.repeat(32), host: secondHost,
        tenantId: 'tenant-synthetic-bbbbbbbb', connectionId: 'connection-synthetic-bbbbbbbb', state: 'active' }]
  ])
  const h = tenantHarness({
      reply: (url, request) => json({ ...token, access_token:
        new URLSearchParams(request.body).get('code') === 'other-code' ? 'other-user-access' : token.access_token }),
      dependencies: {
        findActiveConnection: async org => connections.get(org),
        identityServices: headers => {
          const other = headers.authorization === 'Bearer other-user-access'
          const connection = connections.get(other ? otherOrg : ORG)
          return {
            verifyIndividual: async () => ({ subject: other ? 'user-b' : 'user-a' }),
            readCurrentCustomer: async host => {
              assert.equal(host, connection.host)
              return [{ ID: connection.customerId, imsOrgID: connection.organizationId }]
            },
            readWorkfrontSession: async () => ({ customerID: connection.customerId, userID: 'd'.repeat(32), isAdmin: false })
          }
        }
      }
  })
  const first = await h.start()
  const second = await h.action(params({ ...exchange, code: 'other-code', operation: 'exchangeTenant', host: secondHost }))
  assert.equal(second.statusCode, 200)
  assert.equal(second.body.data.connection.imsOrgId, otherOrg)
  assert.notEqual(h.store.records.get(hash(first.sessionId)).data.owner,
      h.store.records.get(hash(second.body.data.sessionId)).data.owner)
  assert.equal((await h.action(params({ operation: 'resumeTenant', sessionId: first.sessionId, host: secondHost }))).body.error.code,
      'SESSION_BINDING_MISMATCH')
  await h.action(params({ operation: 'disconnectTenant', sessionId: first.sessionId, host: config.host }))
  assert.equal((await h.action(params({ operation: 'resumeTenant', sessionId: second.body.data.sessionId, host: secondHost }))).statusCode, 200)
  assert.equal(h.calls.length, 2)
})

test('tenant sessions reject host, origin, environment, client, key, legacy-record and ciphertext-binding substitution', async () => {
    for (const change of ['host', 'origin', 'environment', 'client', 'key', 'legacy', 'tenant', 'keyId']) {
      const h = tenantHarness()
      const first = await h.start()
      const input = { operation: 'resumeTenant', sessionId: first.sessionId, host: config.host }
      let action = h.action
      const headers = {}
      const extra = {}
      if (change === 'host') input.host = 'other.my.workfront.adobe.com'
      if (change === 'origin') headers.origin = config.origins[1]
      if (change === 'environment' || change === 'client') {
        action = tenantHarness({ store: h.store, config: change === 'environment'
          ? { ownerNamespace: 'other-environment' } : { clientId: 'another-web-client' } }).action
      }
      if (change === 'key') extra.OAUTH_TOKEN_ENCRYPTION_KEY = 'cd'.repeat(32)
      const record = h.store.records.get(hash(first.sessionId)).data
      if (change === 'legacy') delete record.version
      if (change === 'tenant') record.tenant.tenantId = 'another-tenant-aaaaaaaa'
      if (change === 'keyId') record.keyId = '0'.repeat(16)
      const denied = await action(params(input, headers, extra))
      assert.ok([401, 403].includes(denied.statusCode), change)
      assert.ok(!JSON.stringify(denied.body).includes(token.access_token))
      assert.equal(h.calls.length, 1)
    }
})

test('replaced tenant connections cannot spend a refresh grant or return cached access', async () => {
    for (const expired of [false, true]) {
      const h = tenantHarness()
      const first = await h.start()
      if (expired) h.advance(3600 * 1000)
      h.connection.connectionId = 'replacement-connection-aaaa'
      const result = await h.action(params({ operation: 'resumeTenant', sessionId: first.sessionId, host: config.host }))
      assert.equal(result.statusCode, 403)
      assert.equal(h.calls.length, 1)
    }
})

test('tenant refresh preserves the immutable binding and is terminal on an identity change or unknown grant outcome', async () => {
    for (const outcome of ['success', 'wrong-user', 'unknown']) {
      const h = tenantHarness({ reply: (url, request, count) => {
        if (count === 1) return json(token)
        if (outcome === 'unknown') throw new TypeError('synthetic transport loss')
        return json({ ...token, access_token: outcome === 'wrong-user' ? 'wrong-user-token' : 'fresh-user-token' })
      } })
      const first = await h.start()
      h.advance(3600 * 1000)
      const input = params({ operation: 'resumeTenant', sessionId: first.sessionId, host: config.host })
      const result = await h.action(input)
      if (outcome === 'success') {
        assert.equal(result.body.data.access_token, 'fresh-user-token')
        assert.deepEqual(result.body.data.connection, first.connection)
      } else {
        assert.equal(result.body.error.code, outcome === 'unknown' ? 'OAUTH_OUTCOME_UNKNOWN' : 'SESSION_IDENTITY_MISMATCH')
        assert.equal((await h.action(input)).body.error.code, 'SESSION_INVALID')
      }
      assert.equal(h.calls.length, 2)
    }
})

test('tenant refresh claims exclude another action and disconnect wins over a rotating grant', async () => {
    const sent = deferred()
    const finish = deferred()
    const h = tenantHarness({ reply: async (url, request, count) => {
      if (count === 1) return json(token)
      sent.resolve()
      await finish.promise
      return json(token)
    } })
    const first = await h.start()
    h.advance(3600 * 1000)
    const input = { operation: 'resumeTenant', sessionId: first.sessionId, host: config.host }
    const refreshing = h.action(params(input))
    await sent.promise
    assert.equal((await h.action(params(input))).body.error.code, 'SESSION_BUSY')
    assert.equal(h.store.records.get(hash(first.sessionId)).data.version, 2)
    assert.ok(!JSON.stringify([...h.store.records]).includes(token.refresh_token))
    assert.equal((await h.action(params({ ...input, operation: 'disconnectTenant' }))).statusCode, 200)
    finish.resolve()
    assert.equal((await refreshing).body.error.code, 'SESSION_INVALID')
    assert.equal(h.calls.length, 2)
})

test('tenant session input cannot override the registered organization, client, user or destination', async () => {
    const h = tenantHarness()
    for (const extra of [{ organizationId: ORG }, { tenantId: 'another-tenant' }, { userId: 'someone' },
      { clientId: 'different-client' }, { host: 'https://other.example' }, { host: 'localhost' }]) {
      const result = await h.action(params({ ...exchange, operation: 'exchangeTenant', host: config.host, ...extra }))
      assert.equal(result.body.error.code, 'INVALID_INPUT')
    }
    assert.equal((await h.action(params(exchange))).body.error.code, 'TENANT_SESSION_UNAVAILABLE')
    assert.equal((await harness().action(params({ ...exchange, operation: 'exchangeTenant', host: config.host }))).body.error.code,
      'TENANT_SESSION_UNAVAILABLE')
    assert.equal(h.calls.length, 0)
})

test('default tenant session verification validates the Web App grant and uses only fixed same-grant Workfront reads', async () => {
    const accessToken = 'header.' + Buffer.from(JSON.stringify({
      client_id: config.clientId, type: 'access_token', scope: SCOPES.join(',')
    })).toString('base64url') + '.signature'
    const h = tenantHarness({
      dependencies: { identityServices: undefined },
      reply: (url, request) => {
        const parsed = new URL(url)
        if (parsed.pathname === '/ims/token/v3') return json({ ...token, access_token: accessToken })
        assert.equal(request.headers.Authorization, `Bearer ${accessToken}`)
        assert.equal(request.redirect, 'manual')
        assert.equal(request.credentials, 'omit')
        if (parsed.pathname === '/ims/validate_token/v1') {
          assert.equal(new URLSearchParams(request.body).get('client_id'), config.clientId)
          return json({ valid: true })
        }
        if (parsed.pathname === '/ims/userinfo/v2') return json({ sub: 'synthetic-user' })
        assert.equal(parsed.hostname, config.host)
        if (parsed.pathname === '/attask/api/unsupported/cust/currentCustomer') return json({ data: [{ ID: 'c'.repeat(32), imsOrgID: ORG }] })
        assert.equal(parsed.pathname, '/attask/api/v21.0/session')
        return json({ data: { customerID: 'c'.repeat(32), userID: 'd'.repeat(32), isAdmin: false } })
      }
    })
    await h.start()
    assert.equal(h.calls.length, 5)
    for (const privateValue of [accessToken, token.refresh_token, 'synthetic-user']) {
      assert.ok(!JSON.stringify(h.logs).includes(privateValue))
    }
})

test('tenant DNS failures log the displayed request ID at error level and correlate nested identity reads without credentials', async () => {
  const accessToken = 'header.' + Buffer.from(JSON.stringify({
    client_id: config.clientId, type: 'access_token', scope: SCOPES.join(',')
  })).toString('base64url') + '.signature'
  const h = tenantHarness({
    dependencies: { identityServices: undefined },
    reply: (url, request) => {
      const parsed = new URL(url)
      if (parsed.pathname === '/ims/token/v3') return json({ ...token, access_token: accessToken })
      if (parsed.pathname === '/ims/validate_token/v1') return json({ valid: true })
      if (parsed.pathname === '/ims/userinfo/v2') return json({ sub: 'private-subject' })
      throw new TypeError(`getaddrinfo ENOTFOUND ${config.host} ${request.headers.Authorization}`, {
        cause: Object.assign(new Error('private network details'), { code: 'ENOTFOUND' })
      })
    }
  })
  const result = await h.action(params({ ...exchange, operation: 'exchangeTenant', host: config.host }))
  assert.equal(result.statusCode, 502)
  assert.equal(result.body.error.code, 'WORKFRONT_HOST_NOT_FOUND')
  assert.equal(result.body.error.setupStage, 'current-customer lookup')
  assert.match(result.body.error.message, /customer subdomain/)
  assert.equal(h.errors.length, 1)
  assert.deepEqual(h.errors[0], {
    event: 'request.failed', action: 'oauth-session', requestId: result.body.requestId,
    operation: 'exchangeTenant', status: 502, durationMs: h.errors[0].durationMs,
    code: 'WORKFRONT_HOST_NOT_FOUND', setupStage: 'current-customer lookup'
  })
  const timings = h.logs.map(line => JSON.parse(line)).filter(log => log.event === 'performance.timing')
  assert.ok(timings.some(log => log.stage === 'identity.workfront-customer' && log.outcome === 'error'))
  assert.ok(timings.some(log => log.stage === 'workfront.rest'))
  assert.ok(timings.every(log => log.requestId === result.body.requestId && log.operation === 'exchangeTenant'))
  assert.equal(h.calls.length, 5)
  assert.equal(h.store.records.size, 0)
  for (const secret of [accessToken, token.refresh_token, exchange.code, exchange.codeVerifier,
    defaults.OAUTH_WEB_CLIENT_SECRET, defaults.OAUTH_TOKEN_ENCRYPTION_KEY, 'private-subject', 'private network details']) {
    assert.ok(!JSON.stringify(h.logs).includes(secret))
    assert.ok(!JSON.stringify(result).includes(secret))
  }
})

test('fresh remembered tenant sign-in accepts either Express redirect without changing registration or reusing the previous grant', async () => {
  const h = tenantHarness()
  const first = await h.start()
  const result = await h.action(params({
    ...exchange, operation: 'exchangeTenant', host: config.host,
    redirectUri: 'https://new.express.adobe.com/static/oauth-redirect.html'
  }))
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.body.data.connection, first.connection)
  assert.notEqual(result.body.data.sessionId, first.sessionId)
  assert.equal(new URLSearchParams(h.calls[1].request.body).get('redirect_uri'),
    'https://new.express.adobe.com/static/oauth-redirect.html')
  assert.equal(h.errors.length, 0)
})

test('session validation and unexpected failures emit safe error records with the returned code', async () => {
  for (const unexpected of [false, true]) {
    const h = harness(unexpected ? { store: { get: async () => { throw new Error('private-storage-details') } } } : {})
    const result = await h.action(params(unexpected ? { operation: 'resume', sessionId: 's'.repeat(43) } : { operation: 'unknown' }))
    assert.equal(h.errors.length, 1)
    assert.equal(h.errors[0].event, 'request.failed')
    assert.equal(h.errors[0].requestId, result.body.requestId)
    assert.equal(h.errors[0].code, unexpected ? 'SESSION_UNAVAILABLE' : 'INVALID_INPUT')
    assert.ok(!JSON.stringify(h.logs).includes('private-storage-details'))
  }
})

test('exchange encrypts all credentials at rest and returns only the stable opaque session plus access token', async () => {
  const h = harness()
  const first = await h.start()
  assert.match(first.sessionId, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(first.sessionExpiresAt, h.now() + MAX_AGE)
  assert.deepEqual(Object.keys(first).sort(), ['sessionId', 'sessionExpiresAt', 'access_token', 'token_type', 'expires_in'].sort())
  assert.equal(h.store.records.size, 1)
  const stored = JSON.stringify([...h.store.records])
  for (const secret of [token.access_token, token.refresh_token, first.sessionId, defaults.OAUTH_WEB_CLIENT_SECRET, defaults.OAUTH_TOKEN_ENCRYPTION_KEY]) {
    assert.ok(!stored.includes(secret))
    assert.ok(!JSON.stringify(h.logs).includes(secret))
  }
  const form = Object.fromEntries(new URLSearchParams(h.calls[0].request.body))
  assert.equal(form.client_id, 'synthetic-web-client')
  assert.equal(form.client_secret, defaults.OAUTH_WEB_CLIENT_SECRET)
  assert.equal(form.code_verifier, exchange.codeVerifier)
  assert.equal(form.scope, SCOPES.join(','))
  assert.equal(h.calls[0].url, 'https://ims-na1.adobelogin.com/ims/token/v3')
  assert.deepEqual(h.authCalls, [{ authorization: `Bearer ${token.access_token}`, 'x-gw-ims-org-id': ORG }])
  const resumed = await h.action(params({ operation: 'resume', sessionId: first.sessionId }))
  assert.deepEqual(resumed.body.data, first)
  assert.equal(h.calls.length, 1)
  assert.equal(resumed.headers['Cache-Control'], 'no-store')
  assert.ok(!Object.hasOwn(resumed.headers, 'Access-Control-Allow-Credentials'))
})

test('refresh rotates once, persists before responding, and keeps absolute expiry and session id', async () => {
  const h = harness({ reply: (url, request, count) => json(count === 1 ? token : {
    ...token, access_token: 'rotated-access', refresh_token: 'rotated-refresh', scope: undefined
  }) })
  const first = await h.start()
  const before = copy(h.store.records.get(hash(first.sessionId)))
  h.advance(3540 * 1000)
  const response = await h.action(params({ operation: 'resume', sessionId: first.sessionId }))
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.data.access_token, 'rotated-access')
  assert.equal(response.body.data.sessionId, first.sessionId)
  assert.equal(response.body.data.sessionExpiresAt, first.sessionExpiresAt)
  const after = h.store.records.get(hash(first.sessionId))
  assert.notEqual(after.data.iv, before.data.iv)
  assert.equal(after.data.state, 'active')
  const form = Object.fromEntries(new URLSearchParams(h.calls[1].request.body))
  assert.equal(form.grant_type, 'refresh_token')
  assert.equal(form.refresh_token, token.refresh_token)
  assert.ok(!JSON.stringify(after).includes('rotated-refresh'))
  const again = await h.action(params({ operation: 'resume', sessionId: first.sessionId }))
  assert.equal(again.body.data.access_token, 'rotated-access')
  assert.equal(h.calls.length, 2)
})

test('documented IMS responses may omit scope on exchange and rotation without trusting sub or id_token', async () => {
  // Adobe's User Authentication Credentials API Reference omits scope on both responses.
  const documented = {
    access_token: 'documented-synthetic-access', refresh_token: 'documented-synthetic-refresh',
    sub: 'untrusted-response-subject', id_token: 'unverified-response-id-token',
    token_type: 'bearer', expires_in: 86399
  }
  const h = harness({ reply: (url, request, count) => json(count === 1 ? documented : {
    access_token: `documented-rotated-access-${count}`, refresh_token: `documented-rotated-refresh-${count}`,
    token_type: 'bearer', expires_in: 86399
  }) })
  const first = await h.start()
  h.advance((86399 - 60) * 1000)
  const request = params({ operation: 'resume', sessionId: first.sessionId })
  const resumed = await h.action(request)
  assert.equal(resumed.statusCode, 200)
  assert.equal(resumed.body.data.access_token, 'documented-rotated-access-2')
  assert.equal(resumed.body.data.sessionId, first.sessionId)
  assert.equal(resumed.body.data.sessionExpiresAt, first.sessionExpiresAt)
  assert.equal(h.authCalls.length, 2)
  assert.equal(new URLSearchParams(h.calls[1].request.body).get('refresh_token'), documented.refresh_token)
  h.advance((86399 - 60) * 1000)
  assert.equal((await h.action(request)).statusCode, 200)
  assert.equal(new URLSearchParams(h.calls[2].request.body).get('refresh_token'), 'documented-rotated-refresh-2')
  for (const secret of [documented.refresh_token, documented.sub, documented.id_token]) {
    assert.ok(!JSON.stringify(resumed.body).includes(secret))
    assert.ok(!JSON.stringify(h.logs).includes(secret))
  }
})

test('explicit IMS scopes accept documented delimiters and additive AdobeID without expanding requested scopes', async () => {
  for (const separator of [',', ' ', ', \t']) {
    for (const platform of [[], ['AdobeID']]) {
      const h = harness({ reply: () => json({ ...token, scope: [...platform, ...SCOPES].join(separator) }) })
      const first = await h.start()
      h.advance(3540 * 1000)
      assert.equal((await h.action(params({ operation: 'resume', sessionId: first.sessionId }))).statusCode, 200)
      for (const call of h.calls) {
        assert.equal(new URLSearchParams(call.request.body).get('scope'), SCOPES.join(','))
      }
      assert.equal(h.authCalls.length, 2)
    }
  }
})

test('missing refresh token, explicitly reduced scopes and unsupported scopes have distinct sanitized errors', async () => {
  const cases = [
    [{ refresh_token: undefined, scope: undefined }, 'OAUTH_REFRESH_TOKEN_MISSING'],
    [{ refresh_token: '' }, 'OAUTH_REFRESH_TOKEN_MISSING'],
    [{ scope: SCOPES.filter(scope => scope !== 'offline_access').join(',') }, 'OAUTH_SCOPE_MISSING'],
    [{ scope: 'openid,AdobeID' }, 'OAUTH_SCOPE_MISSING'],
    [{ scope: '' }, 'OAUTH_SCOPE_MISSING'],
    [{ scope: `${SCOPES.join(',')},unapproved-sensitive-value` }, 'OAUTH_SCOPE_UNSUPPORTED'],
    [{ scope: null }, 'OAUTH_SCOPE_UNSUPPORTED'],
    [{ scope: [SCOPES.join(',')] }, 'OAUTH_SCOPE_UNSUPPORTED']
  ]
  for (const [changed, expected] of cases) {
    const h = harness({ reply: () => json({ ...token, ...changed }) })
    const rejected = await h.action(params(exchange))
    assert.equal(rejected.statusCode, 502)
    assert.equal(rejected.body.error.code, expected)
    assert.equal(rejected.body.error.retryable, false)
    assert.equal(h.store.records.size, 0)
    assert.equal(h.authCalls.length, 0)
    assert.equal(h.calls.length, 1)
    for (const privateValue of [token.access_token, token.refresh_token, 'unapproved-sensitive-value']) {
      assert.ok(!JSON.stringify(rejected.body).includes(privateValue))
      assert.ok(!JSON.stringify(h.logs).includes(privateValue))
    }
  }
})

test('a rotated response missing refresh token or required scopes invalidates the session without retry', async () => {
  for (const [changed, expected] of [
    [{ refresh_token: undefined }, 'OAUTH_REFRESH_TOKEN_MISSING'],
    [{ scope: 'openid,AdobeID' }, 'OAUTH_SCOPE_MISSING'],
    [{ scope: `${token.scope},unapproved` }, 'OAUTH_SCOPE_UNSUPPORTED']
  ]) {
    const h = harness({ reply: (url, request, count) => json(count === 1 ? token : { ...token, ...changed }) })
    const first = await h.start()
    h.advance(3540 * 1000)
    const request = params({ operation: 'resume', sessionId: first.sessionId })
    assert.equal((await h.action(request)).body.error.code, expected)
    assert.equal(h.store.records.get(hash(first.sessionId)).data.state, 'revoked')
    assert.equal((await h.action(request)).body.error.code, 'SESSION_INVALID')
    assert.equal(h.calls.length, 2)
  }
})

test('single persisted writer excludes simultaneous refresh across separate action instances', async () => {
  const sent = deferred()
  const finish = deferred()
  const h = harness({ reply: async (url, request, count) => {
    if (count === 1) return json(token)
    sent.resolve()
    await finish.promise
    return json({ ...token, access_token: 'rotated-access', refresh_token: 'rotated-refresh' })
  } })
  const first = await h.start()
  h.advance(3600 * 1000)
  const other = harness({ store: h.store })
  other.advance(3600 * 1000)
  const resuming = h.action(params({ operation: 'resume', sessionId: first.sessionId }))
  const competing = other.action(params({ operation: 'resume', sessionId: first.sessionId }))
  await sent.promise
  assert.equal(h.store.records.get(hash(first.sessionId)).data.state, 'refreshing')
  assert.ok(!JSON.stringify([...h.store.records]).includes(token.refresh_token))
  const conflict = await competing
  assert.equal(conflict.body.error.code, 'SESSION_BUSY')
  assert.equal(conflict.body.error.retryable, false)
  assert.equal(other.calls.length, 0)
  finish.resolve()
  assert.equal((await resuming).statusCode, 200)
  assert.equal(h.calls.length, 2)
})

test('disconnect wins over an in-flight refresh and cannot resurrect tokens', async () => {
  const sent = deferred()
  const finish = deferred()
  const h = harness({ reply: async (url, request, count) => {
    if (count === 1) return json(token)
    sent.resolve()
    await finish.promise
    return json(token)
  } })
  const first = await h.start()
  h.advance(3600 * 1000)
  const refreshing = h.action(params({ operation: 'resume', sessionId: first.sessionId }))
  await sent.promise
  const disconnected = await h.action(params({ operation: 'disconnect', sessionId: first.sessionId }))
  assert.deepEqual(disconnected.body.data, { disconnected: true })
  finish.resolve()
  assert.equal((await refreshing).body.error.code, 'SESSION_INVALID')
  assert.equal(h.store.records.get(hash(first.sessionId)).data.state, 'revoked')
  assert.equal((await h.action(params({ operation: 'resume', sessionId: first.sessionId }))).body.error.code, 'SESSION_INVALID')
  assert.deepEqual((await h.action(params({ operation: 'disconnect', sessionId: first.sessionId }))).body.data, { disconnected: true })
})

test('expired sessions are deleted and never refreshed, even with a long-lived access token', async () => {
  const h = harness({ reply: () => json({ ...token, expires_in: 60 * 86400 }) })
  const first = await h.start()
  assert.equal(first.expires_in, MAX_AGE / 1000)
  h.advance(MAX_AGE)
  assert.equal((await h.action(params({ operation: 'resume', sessionId: first.sessionId }))).body.error.code, 'SESSION_INVALID')
  assert.equal(h.store.records.size, 0)
  assert.equal(h.calls.length, 1)
})

test('origin, user, org, host and authenticated ciphertext cannot be substituted', async () => {
  const h = harness()
  const first = await h.start()
  for (const headers of [{ origin: config.origins[1] }]) {
    for (const operation of ['resume', 'disconnect']) {
      assert.equal((await h.action(params({ operation, sessionId: first.sessionId }, headers))).body.error.code, 'SESSION_BINDING_MISMATCH')
    }
  }
  for (const changed of [{ host: 'another.my.workfront.adobe.com' }, { imsOrg: '000000000000000000000002@AdobeOrg' },
    { clientId: 'different-web-client' }]) {
    const other = harness({ store: h.store, config: { ...config, ...changed } })
    assert.equal((await other.action(params({ operation: 'resume', sessionId: first.sessionId }))).body.error.code, 'SESSION_BINDING_MISMATCH')
  }
  const id = hash(first.sessionId)
  h.store.records.get(id).data.expiresAt++
  assert.equal((await h.action(params({ operation: 'resume', sessionId: first.sessionId }))).body.error.code, 'SESSION_INVALID')
  const wrong = harness({ reply: (url, request, count) => json(count === 1 ? token : { ...token, access_token: 'wrong-user-token' }) })
  const original = await wrong.start()
  wrong.advance(3600 * 1000)
  assert.equal((await wrong.action(params({ operation: 'resume', sessionId: original.sessionId }))).body.error.code, 'SESSION_IDENTITY_MISMATCH')
  assert.equal(wrong.store.records.get(hash(original.sessionId)).data.state, 'revoked')
})

test('strict raw input rejects caller overrides and missing secrets before any provider request', async () => {
  const h = harness()
  for (const override of [{ clientId: 'other' }, { scope: 'offline_access' }, { client_secret: 'x' },
    { OAUTH_WEB_CLIENT_SECRET: 'override' }, { url: 'https://bad.example' }, { sessionId: 'x'.repeat(43) },
    { redirectUri: `${exchange.redirectUri}?q=x` }, { codeVerifier: 'v'.repeat(42) }]) {
    assert.equal((await h.action(params({ ...exchange, ...override }))).body.error.code, 'INVALID_INPUT')
  }
  for (const extra of [{ __ow_query: 'OAUTH_WEB_CLIENT_SECRET=override' }, { __ow_path: '/override' },
    { arbitraryConfig: true }]) assert.equal((await h.action(params(exchange, {}, extra))).body.error.code, 'INVALID_INPUT')
  for (const missing of [{ OAUTH_WEB_CLIENT_SECRET: undefined }, { OAUTH_TOKEN_ENCRYPTION_KEY: undefined },
    { OAUTH_TOKEN_ENCRYPTION_KEY: 'invalid' }, { OAUTH_WEB_CLIENT_SECRET: '$OAUTH_WEB_CLIENT_SECRET' },
    { OAUTH_WEB_CLIENT_SECRET: defaults.OAUTH_TOKEN_ENCRYPTION_KEY }]) {
    assert.equal((await h.action(params(exchange, {}, missing))).body.error.code, 'CONFIGURATION_ERROR')
  }
  assert.equal((await h.action(params(exchange, { origin: 'https://bad.example' }))).statusCode, 403)
  assert.equal((await h.action(params(exchange, {}, { __ow_method: 'get' }))).statusCode, 405)
  assert.equal((await h.action(params(exchange, { 'content-type': 'text/plain' }))).statusCode, 415)
  assert.equal(h.calls.length, 0)
  assert.throws(() => validateConfig({ ...config, origins: ['https://*.example'] }))
})

test('preflight is credential-free but requires exact origin, method and headers', async () => {
  const h = harness()
  const preflight = params(exchange, { 'access-control-request-method': 'POST',
    'access-control-request-headers': 'content-type' },
  { __ow_method: 'options', OAUTH_WEB_CLIENT_SECRET: undefined, OAUTH_TOKEN_ENCRYPTION_KEY: undefined })
  assert.equal((await h.action(preflight)).statusCode, 200)
  preflight.__ow_headers['access-control-request-headers'] = 'cookie'
  assert.equal((await h.action(preflight)).body.error.code, 'INVALID_PREFLIGHT')
  assert.equal(h.calls.length, 0)
})

test('uncertain refresh is terminal and never sent again, including failed revocation cleanup', async () => {
  const h = harness({ reply: (url, request, count) => {
    if (count === 1) return json(token)
    throw new Error('synthetic transport loss')
  } })
  const first = await h.start()
  h.advance(3600 * 1000)
  const originalPut = h.store.put.bind(h.store)
  h.store.put = (id, data, etag) => {
    if (data.state === 'revoked') throw new Error('storage offline')
    return originalPut(id, data, etag)
  }
  const request = params({ operation: 'resume', sessionId: first.sessionId })
  assert.equal((await h.action(request)).body.error.code, 'OAUTH_OUTCOME_UNKNOWN')
  assert.equal((await h.action(request)).body.error.code, 'SESSION_BUSY')
  h.advance(31000)
  assert.equal((await h.action(request)).body.error.code, 'SESSION_INVALID')
  assert.equal((await h.action(request)).body.error.code, 'SESSION_INVALID')
  assert.equal(h.calls.length, 2)
  assert.equal(h.store.records.size, 0)
})

test('a persisted refresh marker with lost acknowledgment never sends or retries a grant', async () => {
  const h = harness()
  const first = await h.start()
  h.advance(3600 * 1000)
  const put = h.store.put.bind(h.store)
  h.store.put = async (id, data, etag) => {
    const written = await put(id, data, etag)
    if (data.state === 'refreshing') throw new Error('acknowledgment lost')
    return written
  }
  const request = params({ operation: 'resume', sessionId: first.sessionId })
  assert.equal((await h.action(request)).body.error.code, 'SESSION_UNAVAILABLE')
  assert.equal((await h.action(request)).body.error.code, 'SESSION_BUSY')
  assert.equal(h.calls.length, 1)
  assert.ok(!JSON.stringify([...h.store.records]).includes(token.refresh_token))
})

test('rotated tokens must be committed and invalid access token metadata fails closed', async () => {
  const h = harness()
  const first = await h.start()
  h.advance(3600 * 1000)
  const put = h.store.put.bind(h.store)
  h.store.put = (id, data, etag) => {
    if (data.state === 'active') throw new Error('commit failed')
    return put(id, data, etag)
  }
  assert.equal((await h.action(params({ operation: 'resume', sessionId: first.sessionId }))).body.error.code, 'SESSION_COMMIT_FAILED')
  assert.equal(h.store.records.get(hash(first.sessionId)).data.state, 'refreshing')
  for (const changed of [{ token_type: 'not-bearer' }, { expires_in: 0 }, { access_token: '' }]) {
    const bad = harness({ reply: () => json({ ...token, ...changed }) })
    assert.equal((await bad.action(params(exchange))).body.error.code, 'OAUTH_RESPONSE_INVALID')
    assert.equal(bad.store.records.size, 0)
  }
})

test('direct internal Files storage uses conditional writes/deletes and bounded fresh reads', async () => {
  const calls = []
  const files = { generatePresignURL: async (key, options) => {
    assert.equal(options.urlType, 'internal')
    return `https://account.blob.core.windows.net/container/${key}?sp=${options.permissions}&sr=b&se=${encodeURIComponent(new Date(Date.now() + 60000).toISOString())}`
  } }
  const store = new SessionStore(files, async (url, options) => {
    calls.push({ url, options })
    if (options.method === 'PUT') return new Response(null, { status: 201, headers: { etag: '"2"' } })
    if (options.method === 'DELETE') return new Response(null, { status: 202 })
    return json({ state: 'active', expiresAt: 1800000000000, binding: 'b'.repeat(64) })
  })
  const id = 'a'.repeat(64)
  const record = { state: 'revoked', binding: 'b'.repeat(64), expiresAt: 1800000000000 }
  await store.put(id, record, null)
  await store.put(id, record, '"1"')
  await store.remove(id, '"2"')
  assert.equal(calls[0].options.headers['If-None-Match'], '*')
  assert.equal(calls[1].options.headers['If-Match'], '"1"')
  assert.equal(calls[2].options.headers['If-Match'], '"2"')
  assert.ok(calls.every(call => call.options.redirect === 'manual' && call.options.credentials === 'omit'))
})

test('retention cleanup deletes only expired sessions and abandoned markers conditionally', async () => {
  const removed = []
  const key = digit => `oauth-session/v1/${digit.repeat(64).split('').join('/')}.json`
  const store = new SessionStore({ list: async () => [
    { name: key('a') },
    { name: key('b') },
    { name: key('c') },
    { name: 'workfront-proxy/unrelated' }
  ] })
  store.get = async id => ({
    data: { expiresAt: id.startsWith('a') ? 50 : 200, state: id.startsWith('b') ? 'refreshing' : 'active', refreshDeadline: 90 }, etag: id
  })
  store.remove = async (id, etag) => removed.push([id, etag])
  const result = await createCleanup(config, { store, now: () => 100 })()
  assert.equal(result.data.removed, 2)
  assert.deepEqual(removed, [['a'.repeat(64), 'a'.repeat(64)], ['b'.repeat(64), 'b'.repeat(64)]])
})

test('cleanup subdivides full SDK listing pages instead of silently abandoning later objects', async () => {
  const prefixes = []
  const store = new SessionStore({ list: async prefix => {
    prefixes.push(prefix)
    if (prefix === 'oauth-session/v1/') return Array.from({ length: 1000 }, () => ({ name: 'not-used' }))
    if (prefix === 'oauth-session/v1/a/') return [{ name: store.key('a'.repeat(64)) }]
    return []
  } })
  const deleted = []
  store.get = async () => ({ data: { state: 'active', expiresAt: 50 }, etag: '"1"' })
  store.remove = async (id, etag) => deleted.push([id, etag])
  assert.equal(await store.cleanup(100), 1)
  assert.equal(prefixes.length, 17)
  assert.deepEqual(deleted, [['a'.repeat(64), '"1"']])
})

test('tenant storage and retention use only the selected environment v2 prefix, never legacy or another environment', async () => {
  const prefix = `oauth-session/v2/${hash(config.ownerNamespace)}/`
  const listed = []
  const store = new SessionStore({ list: async value => {
    listed.push(value)
    return [
      { name: store.key('a'.repeat(64)) },
      { name: new SessionStore({}).key('b'.repeat(64)) },
      { name: `oauth-session/v2/${'c'.repeat(64)}/${'d/'.repeat(63)}d.json` }
    ]
  } }, undefined, prefix)
  const removed = []
  store.get = async () => ({ data: { expiresAt: 50, state: 'active' }, etag: '"1"' })
  store.remove = async id => { removed.push(id) }
  const result = await createCleanup({ ...config, serviceMode: 'multiTenant' }, { store, now: () => 100 })()
  assert.equal(result.data.removed, 1)
  assert.deepEqual(listed, [prefix])
  assert.deepEqual(removed, ['a'.repeat(64)])
})

test('deployment protects environment-referenced secret defaults and never bundles them in public config', () => {
  const manifest = fs.readFileSync(path.join(__dirname, '../app.config.yaml'), 'utf8')
  const action = manifest.split('          oauth-session:\n')[1].split('          oauth-session-cleanup:\n')[0]
  assert.match(action, /runtime: nodejs:22/)
  assert.match(action, /final: true/)
  assert.match(action, /logs: 10/)
  assert.match(action, /OAUTH_WEB_CLIENT_SECRET: \$OAUTH_WEB_CLIENT_SECRET/)
  assert.match(action, /OAUTH_TOKEN_ENCRYPTION_KEY: \$OAUTH_TOKEN_ENCRYPTION_KEY/)
  for (const serviceMode of ['singleTenant', 'multiTenant']) {
    const privateValues = {
      ...defaults,
      ADOBE_S2S_CLIENT_SECRET: 'synthetic-s2s-private-secret',
      AIO_runtime_auth: 'synthetic-runtime-private-auth'
    }
    const configurations = prepareConfiguration({
      WORKFRONT_HOST: config.host,
      IMS_ORG_ID: config.imsOrg,
      OAUTH_WEB_CLIENT_ID: config.clientId,
      OAUTH_SPA_CLIENT_ID: 'synthetic-spa-client',
      WORKFRONT_OWNER_NAMESPACE: config.ownerNamespace,
      SERVICE_MODE: serviceMode,
      ADOBE_S2S_CLIENT_ID: 'synthetic-s2s-client',
      ADOBE_S2S_SCOPES: 'openid,AdobeID',
      AIO_DB_REGION: 'amer',
      ...privateValues
    })
    const generated = configurations['oauth-session']
    assert.deepEqual(Object.keys(generated).sort(),
      ['clientId', 'host', 'imsOrg', 'origins', 'ownerNamespace', 'serviceMode',
        ...(serviceMode === 'multiTenant' ? ['tenantSetup'] : []), 'timeout'])
    if (serviceMode === 'multiTenant') {
      assert.deepEqual(generated.tenantSetup, configurations['workfront-proxy'])
    }
    const bundled = JSON.stringify(generated)
    for (const secret of Object.values(privateValues)) {
      assert.ok(!bundled.includes(secret), 'Session configuration must not contain secrets')
    }
  }
})
