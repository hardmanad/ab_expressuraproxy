const { randomBytes, createHash, createCipheriv, createDecipheriv } = require('node:crypto')
const { ProxyError, serviceMode } = require('../approval-proxy/validation')
const { readBody } = require('../approval-proxy/transport')
const { verifiedOwner } = require('../workfront-proxy/identity')
const { validateInvocation } = require('../approval-proxy/authentication')
const { SessionStore, TenantSessionStore, unavailable } = require('./storage')
const { findTenantConnection, tenantDescriptor } = require('../tenancy')
const { connectionIsValid, WORKFRONT_HOST } = require('../tenant-registry')
const { verifyWorkfrontIdentity, assertRegisteredBinding,
  registerWorkfrontConnection, provisionWorkfrontConnection } = require('../workfront-proxy/tenant-setup')

const SCOPES = ['additional_info.roles', 'offline_access', 'additional_info.projectedProductContext', 'profile', 'openid']
const IMS_PLATFORM_SCOPES = new Set(['AdobeID'])
const TOKEN_URL = 'https://ims-na1.adobelogin.com/ims/token/v3'
const MAX_AGE = 30 * 24 * 60 * 60 * 1000
const hash = value => createHash('sha256').update(value).digest('hex')
const error = (status, code, message) => new ProxyError(status, code, message)
const invalidSession = () => error(401, 'SESSION_INVALID', 'The session is unavailable or expired. Start a new sign-in.')
const busy = () => error(409, 'SESSION_BUSY', 'Another tab is refreshing this session. Wait, then explicitly resume; do not exchange the code again.')

function secrets (params) {
  if (typeof params.OAUTH_WEB_CLIENT_SECRET !== 'string' || !params.OAUTH_WEB_CLIENT_SECRET.length ||
      params.OAUTH_WEB_CLIENT_SECRET.length > 4096 ||
      /[\s\u0000-\u001f\u007f]/.test(params.OAUTH_WEB_CLIENT_SECRET) ||
      params.OAUTH_WEB_CLIENT_SECRET === '$OAUTH_WEB_CLIENT_SECRET' ||
      typeof params.OAUTH_TOKEN_ENCRYPTION_KEY !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(params.OAUTH_TOKEN_ENCRYPTION_KEY ?? '') ||
      params.OAUTH_WEB_CLIENT_SECRET.toLowerCase() === params.OAUTH_TOKEN_ENCRYPTION_KEY.toLowerCase()) {
    throw error(500, 'CONFIGURATION_ERROR', 'The OAuth Web App secret and separate 64-hex-character encryption key must be configured as final Runtime defaults.')
  }
  return { clientSecret: params.OAUTH_WEB_CLIENT_SECRET, key: Buffer.from(params.OAUTH_TOKEN_ENCRYPTION_KEY, 'hex') }
}

function aad (id, record) {
  if (record.version === 2) {
    return Buffer.from(JSON.stringify(['oauth-session', 2, id, record.state, record.expiresAt,
      record.binding, record.owner, record.tenant, record.keyId]))
  }
  return Buffer.from(JSON.stringify([1, id, record.state, record.expiresAt, record.binding, record.owner]))
}

function seal (id, record, tokens, key) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad(id, record))
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(tokens), 'utf8'), cipher.final()])
  return { ...record, iv: iv.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64') }
}

function open (id, record, key) {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(record.iv, 'base64'))
    decipher.setAAD(aad(id, record))
    decipher.setAuthTag(Buffer.from(record.tag, 'base64'))
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(record.ciphertext, 'base64')), decipher.final()]).toString('utf8'))
  } catch {
    throw invalidSession()
  }
}

function validateToken (token, previousScope) {
  const safe = value => typeof value === 'string' && /^[^\s\u0000-\u001f\u007f]{1,8185}$/.test(value)
  if (!token || !safe(token.access_token) ||
      typeof token.token_type !== 'string' || !/^bearer$/i.test(token.token_type) ||
      !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0 ||
      token.expires_in > 365 * 86400) {
    throw error(502, 'OAUTH_RESPONSE_INVALID', 'Adobe returned an unusable access token response. Start a new sign-in.')
  }
  if (!safe(token.refresh_token)) {
    throw error(502, 'OAUTH_REFRESH_TOKEN_MISSING',
      'Adobe did not return a usable refresh token. Verify the OAuth Web App credential and offline_access request and consent, then start a new sign-in.')
  }
  // Adobe's documented responses omit scope; RFC 6749 §5.1 means the requested set is unchanged.
  const scope = token.scope === undefined ? previousScope ?? SCOPES.join(' ') : token.scope
  if (typeof scope !== 'string') {
    throw error(502, 'OAUTH_SCOPE_UNSUPPORTED', 'Adobe returned malformed or unsupported token scopes. Verify the Web App scope configuration, then start a new sign-in.')
  }
  const granted = new Set(scope.split(/[\s,]+/).filter(Boolean))
  const missing = SCOPES.filter(value => !granted.has(value))
  if (missing.length) {
    throw error(502, 'OAUTH_SCOPE_MISSING',
      `Adobe did not grant required scopes: ${missing.join(', ')}. Verify the Web App scopes and user consent, then start a new sign-in.`)
  }
  if ([...granted].some(value => !SCOPES.includes(value) && !IMS_PLATFORM_SCOPES.has(value))) {
    throw error(502, 'OAUTH_SCOPE_UNSUPPORTED', 'Adobe returned malformed or unsupported token scopes. Verify the Web App scope configuration, then start a new sign-in.')
  }
  return { accessToken: token.access_token, refreshToken: token.refresh_token, scope: SCOPES.join(' '), expiresIn: token.expires_in }
}

function createService (config, dependencies = {}) {
  const multiTenant = require('../service-profile').sharedEngine(config)
  const fixed = require('../service-profile').fixed(config)
  const profileConfig = config.tenantSetup ?? config
  const fetch = dependencies.fetch ?? globalThis.fetch
  const now = dependencies.now ?? Date.now
  const ownerOf = dependencies.verifiedOwner ?? (headers => verifiedOwner(headers, config, fetch))
  const authenticate = dependencies.validateInvocation ?? (headers => validateInvocation(headers, fetch))
  let initialized
  async function storage () {
    initialized ??= dependencies.store ? Promise.resolve(dependencies.store)
      : require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } }).then(files =>
        multiTenant ? new TenantSessionStore(config, files, fetch) : new SessionStore(files, fetch))
    return initialized
  }
  async function tokenRequest (fields, credentials, previousScope) {
    let response
    const requestedAt = now()
    try {
      response = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ client_id: config.clientId, client_secret: credentials.clientSecret, ...fields }).toString(),
        signal: AbortSignal.timeout(config.timeout), redirect: 'manual', credentials: 'omit'
      })
      if (response.status !== 200) {
        await response.body?.cancel()
        throw error(response.status >= 400 && response.status < 500 ? 401 : 502,
          'OAUTH_TOKEN_REJECTED', 'Adobe rejected the token operation. Start a new sign-in; do not retry the code or refresh token.')
      }
      const token = validateToken(JSON.parse(await readBody(response, 32 * 1024)), previousScope)
      return { ...token, accessExpiresAt: requestedAt + token.expiresIn * 1000 }
    } catch (failure) {
      if (failure instanceof ProxyError && ['OAUTH_TOKEN_REJECTED', 'OAUTH_RESPONSE_INVALID',
        'OAUTH_REFRESH_TOKEN_MISSING', 'OAUTH_SCOPE_MISSING', 'OAUTH_SCOPE_UNSUPPORTED'].includes(failure.code)) throw failure
      throw error(503, 'OAUTH_OUTCOME_UNKNOWN', 'The token operation could not be confirmed. Start a new sign-in; never retry the code or refresh token.')
    }
  }
  function binding (owner, origin, tenant) {
    if (multiTenant) return hash(JSON.stringify([2, config.ownerNamespace, config.clientId, owner, origin, tenant]))
    return hash(JSON.stringify([owner, config.imsOrg, origin, config.host, config.clientId]))
  }
  async function currentTenant (tenant) {
    if (fixed) {
      await require('../fixed-installation').assertInstallation(profileConfig, dependencies, { connection: tenant })
      await require('../database/routing').withSelectedRepository(profileConfig, tenant, { ...dependencies, store: undefined }, () => {})
    }
    const connection = await findTenantConnection(tenant.organizationId, config, dependencies)
    assertRegisteredBinding(connection, tenant)
    if (connection.tenantId !== tenant.tenantId || connection.connectionId !== tenant.connectionId) {
      throw error(403, 'SESSION_BINDING_MISMATCH', 'The saved Workfront connection was replaced. Start a new sign-in.')
    }
  }
  async function verifyTokenOwner (token, owner, host, expectedTenant, requestId) {
    if (multiTenant) {
      if (fixed) await require('../fixed-installation').assertInstallation(profileConfig, dependencies)
      const headers = { authorization: `Bearer ${token.accessToken}` }
      const services = dependencies.identityServices?.(headers) ??
        require('../workfront-proxy').createIdentityServices(headers, {
          ...config, tenantIdentity: { clientIds: [config.clientId] }
        }, fetch, requestId)
      const verified = await verifyWorkfrontIdentity(headers, host, config, services)
      if (fixed) require('../service-profile').assertFixedBinding(config, verified)
      const connection = await findTenantConnection(verified.organizationId, config, dependencies)
      assertRegisteredBinding(connection, verified)
      const tenant = {
        tenantId: connection.tenantId, connectionId: connection.connectionId,
        organizationId: verified.organizationId, customerId: verified.customerId, host
      }
      const actualOwner = hash(JSON.stringify([2, config.ownerNamespace, tenant, verified.subject]))
      if (owner !== undefined && actualOwner !== owner) {
        throw error(403, 'SESSION_IDENTITY_MISMATCH', 'The saved user or Workfront connection no longer matches. Start a new sign-in.')
      }
      if (expectedTenant && JSON.stringify(tenant) !== JSON.stringify(expectedTenant)) {
        throw error(403, 'SESSION_BINDING_MISMATCH', 'The saved Workfront connection no longer matches. Start a new sign-in.')
      }
      return { owner: actualOwner, tenant }
    }
    const headers = { authorization: `Bearer ${token.accessToken}`, 'x-gw-ims-org-id': config.imsOrg }
    await authenticate(headers)
    const verified = await ownerOf(headers)
    if (owner !== undefined && verified !== owner) {
      throw error(403, 'SESSION_IDENTITY_MISMATCH', 'Adobe returned a different user identity. Start a new sign-in.')
    }
    return { owner: verified }
  }
  function result (sessionId, record, token) {
    const remaining = Math.floor((Math.min(record.expiresAt, token.accessExpiresAt) - now()) / 1000)
    if (remaining <= 0) throw invalidSession()
    return { sessionId, sessionExpiresAt: record.expiresAt,
      access_token: token.accessToken, token_type: 'Bearer', expires_in: remaining,
      ...(multiTenant ? { connection: {
        serviceMode: serviceMode(config), registered: true, ...tenantDescriptor(record.tenant)
      } } : {}) }
  }
  const metadata = record => multiTenant ? { version: 2, tenant: record.tenant, keyId: record.keyId } : {}
  function tombstone (record) {
    return { ...metadata(record), state: 'revoked', expiresAt: record.expiresAt, binding: record.binding, owner: record.owner }
  }
  return {
    async execute (input, headers, credentials, requestId) {
      if (!fixed && dependencies.enforceInstallation) await require('../fixed-installation').assertInstallation(profileConfig, dependencies)
      const fixedOperation = input.operation.endsWith('Fixed')
      if (fixed !== fixedOperation) throw error(503, 'TENANT_SESSION_UNAVAILABLE', 'Use the session operations for this configured service profile.')
      const tenantOperation = input.operation.endsWith('Tenant') || fixedOperation
      if (multiTenant !== tenantOperation) throw error(503, 'TENANT_SESSION_UNAVAILABLE', 'Legacy sessions and tenant sessions are separate.')
      if (fixedOperation) {
        if (Object.hasOwn(input, 'host')) throw error(400, 'INVALID_INPUT', 'Fixed session requests do not accept a host.')
        input = { ...input, host: config.host }
        await require('../fixed-installation').assertInstallation(profileConfig, dependencies, {
          allowIncomplete: input.operation === 'setupFixed' || input.operation === 'disconnectFixed'
        })
      }
      if (multiTenant && (typeof input.host !== 'string' || !WORKFRONT_HOST.test(input.host))) {
        throw error(400, 'INVALID_INPUT', 'A canonical registered Workfront hostname is required.')
      }
      const operation = fixedOperation ? input.operation.slice(0, -5) : tenantOperation ? input.operation.slice(0, -6) : input.operation
      const store = await storage()
      if (operation === 'exchange' || operation === 'setup') {
        const token = await tokenRequest({
          grant_type: 'authorization_code', code: input.code, code_verifier: input.codeVerifier,
          redirect_uri: input.redirectUri, scope: SCOPES.join(',')
        }, credentials)
        if (operation === 'setup') {
          const setupConfig = config.tenantSetup
          if (!setupConfig || setupConfig.serviceMode !== serviceMode(config) ||
              setupConfig.ownerNamespace !== config.ownerNamespace ||
              !setupConfig.tenantIdentity?.clientIds?.includes(config.clientId)) {
            throw error(503, 'TENANT_SETUP_UNAVAILABLE', 'Organization setup is not configured for this service workspace.')
          }
          const setupHeaders = { authorization: `Bearer ${token.accessToken}` }
          const services = dependencies.identityServices?.(setupHeaders) ??
            require('../workfront-proxy').createIdentityServices(setupHeaders, setupConfig, fetch, requestId)
          const verified = await verifyWorkfrontIdentity(setupHeaders, input.host, setupConfig, services, true)
          const connection = fixed
            ? await require('../fixed-installation').setupFixed(setupConfig, verified, services.session?.sessionID,
              credentials.key.toString('hex'), { ...dependencies, fetch, store: undefined })
            : await registerWorkfrontConnection(setupConfig, verified, dependencies)
          assertRegisteredBinding(connection, verified)
          if (!fixed) await provisionWorkfrontConnection(setupConfig, connection, services.session?.sessionID,
            credentials.key.toString('hex'), { ...dependencies, fetch })
        }
        const { owner, tenant } = await verifyTokenOwner(token, undefined, input.host, undefined, requestId)
        const bound = binding(owner, headers.origin, tenant)
        const sessionId = randomBytes(32).toString('base64url')
        const id = hash(sessionId)
        const timestamp = now()
        const record = { state: 'active', expiresAt: timestamp + MAX_AGE, binding: bound, owner,
          ...(multiTenant ? { version: 2, tenant, keyId: hash(credentials.key).slice(0, 16) } : {}) }
        if (multiTenant) await currentTenant(tenant)
        if (!await store.put(id, seal(id, record, token, credentials.key), null)) throw unavailable()
        if (multiTenant) await currentTenant(tenant)
        return result(sessionId, record, token)
      }
      const id = hash(input.sessionId)
      for (let attempt = 0; attempt < 4; attempt++) {
        const current = await store.get(id)
        if (!current) {
          if (operation === 'disconnect') return { disconnected: true }
          throw invalidSession()
        }
        const { data: record, etag } = current
        if (multiTenant ? record.version !== 2 || !connectionIsValid(record.tenant, record.tenant?.organizationId)
          : record.version !== undefined) throw invalidSession()
        if (multiTenant && input.host !== record.tenant.host) {
          throw error(403, 'SESSION_BINDING_MISMATCH', 'The saved session belongs to another Workfront instance.')
        }
        const bound = binding(record.owner, headers.origin, record.tenant)
        if (record.binding !== bound) throw error(403, 'SESSION_BINDING_MISMATCH', 'The session belongs to another Adobe user, organization, host or origin.')
        if (record.expiresAt <= now()) {
          await store.remove(id, etag)
          if (operation === 'disconnect') return { disconnected: true }
          throw invalidSession()
        }
        if (operation === 'disconnect') {
          if (record.state === 'revoked' || await store.put(id, tombstone(record), etag)) return { disconnected: true }
          continue
        }
        if (record.state === 'revoked') throw invalidSession()
        if (record.state === 'refreshing') {
          if (record.refreshDeadline > now()) throw busy()
          await store.remove(id, etag)
          throw invalidSession()
        }
        const token = open(id, record, credentials.key)
        if (token.accessExpiresAt > now() + 60000) {
          if (multiTenant) await verifyTokenOwner(token, record.owner, input.host, record.tenant, requestId)
          if (multiTenant) await currentTenant(record.tenant)
          return result(input.sessionId, record, token)
        }
        if (multiTenant) await currentTenant(record.tenant)
        // Remove persisted tokens before any rotating grant is sent. Never reclaim a refresh marker.
        const marker = {
          ...metadata(record), state: 'refreshing', expiresAt: record.expiresAt, binding: bound, owner: record.owner,
          refreshDeadline: now() + 30000
        }
        const locked = await store.put(id, marker, etag)
        if (!locked) continue
        let fresh
        try {
          if (multiTenant) await currentTenant(record.tenant)
          fresh = await tokenRequest({ grant_type: 'refresh_token', refresh_token: token.refreshToken,
            scope: SCOPES.join(',') }, credentials, token.scope)
          await verifyTokenOwner(fresh, record.owner, input.host, record.tenant, requestId)
          if (record.expiresAt <= now()) throw invalidSession()
        } catch (failure) {
          // A failed/uncertain grant is terminal, even if this conditional cleanup itself fails.
          try { await store.put(id, tombstone(record), locked.etag) } catch {}
          throw failure
        }
        const active = { ...metadata(record), state: 'active', expiresAt: record.expiresAt, binding: bound, owner: record.owner }
        let committed
        try {
          if (multiTenant) await currentTenant(record.tenant)
          committed = await store.put(id, seal(id, active, fresh, credentials.key), locked.etag)
        } catch {
          throw error(503, 'SESSION_COMMIT_FAILED', 'The rotated token could not be durably confirmed. Start a new sign-in; do not retry the refresh.')
        }
        if (!committed) throw invalidSession()
        if (multiTenant) await currentTenant(record.tenant)
        return result(input.sessionId, active, fresh)
      }
      throw busy()
    },
    async cleanup () {
      return (await storage()).cleanup(now())
    }
  }
}

module.exports = { SCOPES, MAX_AGE, secrets, createService, hash }
