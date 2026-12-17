const { createHash, randomBytes, randomUUID, createCipheriv, createDecipheriv } = require('node:crypto')
const { ProxyError } = require('./approval-proxy/validation')
const { readBody } = require('./approval-proxy/transport')
const { TenantRegistry, connectionIsValid, validOffboardingFence } = require('./tenant-registry')
const { validMigration } = require('./database/markers')
const { UUID } = require('./workfront-proxy/storage')

const TYPES = ['DOCU', 'DOCV']
const DEFAULT_HEALTH_MAX_AGE_MS = 86400000
const HEALTH_STATUSES = ['healthy', 'unknown', 'missing', 'disabled', 'frozen', 'mismatch', 'unavailable', 'not_configured']
const DIAGNOSTIC_STAGES = ['lookup', 'list', 'verification', 'create', 'upgrade']
const DIAGNOSTIC_CODES = ['SUBSCRIPTION_REQUEST_REJECTED', 'SUBSCRIPTION_RESPONSE_INVALID', 'SUBSCRIPTION_READ_FAILED',
  'SUBSCRIPTION_OUTCOME_UNKNOWN', 'SUBSCRIPTION_SCAN_LIMIT', 'SUBSCRIPTION_CONFIGURATION_MISMATCH',
  'SUBSCRIPTION_MISSING', 'SUBSCRIPTION_RECOVERY_LIMIT']
const DIAGNOSTIC_REASONS = ['http_error', 'non_json', 'invalid_json', 'error_response', 'unrecognized_list',
  'inconsistent_pagination', 'transport', 'verification', 'scan_limit']
const validDiagnostic = value => object(value) &&
  Object.keys(value).length === 4 && Object.keys(value).every(key => ['stage', 'code', 'httpStatus', 'reason'].includes(key)) &&
  DIAGNOSTIC_STAGES.includes(value.stage) && DIAGNOSTIC_CODES.includes(value.code) &&
  DIAGNOSTIC_REASONS.includes(value.reason) &&
  (value.httpStatus === null || (Number.isInteger(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599))
const timestamp = value => value === null || (Number.isSafeInteger(value) && value > 0)
const validHealth = value => object(value) && HEALTH_STATUSES.includes(value.status) &&
  timestamp(value.checkedAt) && timestamp(value.lastHealthyAt) &&
  (value.lastHealthyAt === null || (value.checkedAt !== null && value.lastHealthyAt <= value.checkedAt)) &&
  (value.condition === undefined || HEALTH_STATUSES.includes(value.condition)) &&
  (value.diagnostic === undefined || validDiagnostic(value.diagnostic))
const SUBSCRIPTION_ID = /^[a-zA-Z0-9-]{1,128}$/
const DIGEST = /^[a-f0-9]{64}$/
const hash = value => createHash('sha256').update(value).digest('hex')
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const invalid = () => new ProxyError(503, 'TENANT_SUBSCRIPTIONS_INVALID', 'The managed subscription record is inconsistent. Existing subscriptions were kept.')
const unknown = () => new ProxyError(409, 'SUBSCRIPTION_OUTCOME_UNKNOWN',
  'Subscription creation may still be in progress or its acknowledgement was lost. Recheck with a fresh administrator sign-in; creation will not be blindly repeated.',
  { reconciliationRequired: true })

class TenantSubscriptionStore extends TenantRegistry {
  constructor (config, files, fetch, signal) {
    super(config, files, fetch)
    this.signal = signal
    this.prefix = `tenant-subscriptions/v1/${this.environment}/`
  }

  route (connection) {
    if (!connectionIsValid(connection, connection?.organizationId)) throw invalid()
    return hash(JSON.stringify([this.environment, connection.organizationId, connection.tenantId, connection.connectionId]))
  }

  key (route) {
    if (typeof route !== 'string' || !DIGEST.test(route)) throw invalid()
    return `${this.prefix}connections/${route}.json`
  }

  async request (key, permissions, options) {
    this.signal?.throwIfAborted()
    return super.request(key, permissions, { ...options, signal: this.signal })
  }

  async get (route) {
    return this.read(this.key(route), value => {
      if (!object(value) || value.version !== 1 || value.environment !== this.environment ||
          (value.offboarding !== undefined && !validOffboardingFence(value.offboarding)) ||
          value.route !== route || !connectionIsValid(value.connection, value.connection?.organizationId) ||
          value.connection.environment !== this.environment || value.connection.state !== 'active' ||
          this.route(value.connection) !== route || !object(value.subscriptions) ||
          Object.keys(value.subscriptions).length !== 2 || typeof value.receiver !== 'string' ||
          (value.possibleGapSince !== undefined && !timestamp(value.possibleGapSince)) ||
          (value.lastCheckAttemptAt !== undefined && !timestamp(value.lastCheckAttemptAt)) ||
          (value.claim != null && (!object(value.claim) || typeof value.claim.id !== 'string' ||
            !timestamp(value.claim.expiresAt) || value.claim.expiresAt === null ||
            (value.claim.writerId !== undefined && (typeof value.claim.writerId !== 'string' || !UUID.test(value.claim.writerId)))))) return false
      return TYPES.every(type => {
        const item = value.subscriptions[type]
        return object(item) && ['new', 'creating', 'identified', 'registered'].includes(item.phase) &&
          typeof item.tokenDigest === 'string' && DIGEST.test(item.tokenDigest) &&
          typeof item.tokenSuffix === 'string' && /^[a-f0-9]{4}$/.test(item.tokenSuffix) &&
          object(item.secret) && typeof item.secret.iv === 'string' && typeof item.secret.tag === 'string' &&
          typeof item.secret.ciphertext === 'string' &&
          /^[A-Za-z0-9+/]{16}$/.test(item.secret.iv) && /^[A-Za-z0-9+/]{22}==$/.test(item.secret.tag) &&
          /^[A-Za-z0-9+/]{86}==$/.test(item.secret.ciphertext) &&
          (['new', 'creating'].includes(item.phase) ? item.id === null : typeof item.id === 'string' && SUBSCRIPTION_ID.test(item.id)) &&
          (item.checkedAt === null || (Number.isSafeInteger(item.checkedAt) && item.checkedAt > 0)) &&
          (item.phase !== 'registered' || item.checkedAt !== null) &&
          (item.health === undefined || validHealth(item.health)) &&
          (item.previousIds === undefined || (Array.isArray(item.previousIds) && item.previousIds.length <= 16 &&
            item.previousIds.every(id => typeof id === 'string' && SUBSCRIPTION_ID.test(id))))
      })
    })
  }

  async save (record, etag) {
    try {
      await this.put(this.key(record.route), record, etag)
    } catch (error) {
      if (!(error instanceof ProxyError) || error.code !== 'TENANT_REGISTRY_BUSY') this.unconfirmedWrite = true
      throw error
    }
    const saved = await this.get(record.route)
    if (!saved) throw invalid()
    return saved
  }

  async fenceOffboarding (connection, jobId, fencedAt) {
    const fence = { jobId, fencedAt }
    if (!validOffboardingFence(fence)) throw invalid()
    const selected = await this.assertOffboardingConnection(connection, jobId)
    const route = this.route(connection)
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await this.get(route)
      if (!current) return null
      if (!this.matches(current.data.connection, connection)) throw invalid()
      if (selected.data.subscriptionWriters?.length || (current.data.claim && !current.data.claim.writerId)) return current
      if (current.data.offboarding) {
        if (current.data.offboarding.jobId !== jobId) throw invalid()
        if (!current.data.claim) return current
      }
      try {
        return await this.save({ ...current.data, claim: null, offboarding: current.data.offboarding || fence }, current.etag)
      } catch (error) {
        if (!(error instanceof ProxyError) || error.code !== 'TENANT_REGISTRY_BUSY' || attempt === 2) throw error
      }
    }
  }

  inboxKey (route) {
    this.key(route)
    return `${this.prefix}inbox/${route}.json`
  }

  async inbox (route) {
    const response = await this.request(this.inboxKey(route), 'r', { headers: { 'Cache-Control': 'no-cache' } })
    if (response.status === 404) {
      await response.body?.cancel()
      return { data: { version: 1, events: [], delivery: { DOCU: null, DOCV: null } }, etag: null }
    }
    if (response.status !== 200) {
      await response.body?.cancel()
      throw new ProxyError(503, 'TENANT_EVENT_INBOX_UNAVAILABLE', 'The durable tenant event inbox could not be read.')
    }
    let data
    try {
      data = JSON.parse(await readBody(response, 128 * 1024))
    } catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof ProxyError)) throw error
      throw invalid()
    }
    const etag = response.headers.get('etag')
    if (!etag || !object(data) || Object.keys(data).some(key => !['version', 'events', 'delivery', 'offboarding', 'migration'].includes(key)) ||
        (data.migration !== undefined && !validMigration(data.migration)) ||
        (data.offboarding !== undefined && !validOffboardingFence(data.offboarding)) ||
        data.version !== 1 || !Array.isArray(data.events) || data.events.length > 256 ||
        !object(data.delivery) || Object.keys(data.delivery).length !== 2 || TYPES.some(type => {
          const observed = data.delivery[type]
          return !timestamp(observed) && !(object(observed) && Object.keys(observed).length === 2 &&
            timestamp(observed.firstObservedAt) && timestamp(observed.lastObservedAt) &&
            observed.firstObservedAt !== null && (observed.lastObservedAt === null || observed.lastObservedAt >= observed.firstObservedAt))
        }) ||
        data.events.some(event => !object(event) ||
          Object.keys(event).some(key => !['type', 'digest', 'seconds', 'nano', 'expiresAt'].includes(key)) ||
          !TYPES.includes(event.type) ||
          typeof event.digest !== 'string' || !DIGEST.test(event.digest) ||
          !Number.isSafeInteger(event.seconds) || event.seconds < 1 ||
          !Number.isInteger(event.nano) || event.nano < 0 || event.nano > 999999999 ||
          !Number.isSafeInteger(event.expiresAt) || event.expiresAt <= 0) ||
        new Set(data.events.map(event => `${event.type}/${event.digest}`)).size !== data.events.length) throw invalid()
    return { data, etag }
  }

  async putInbox (route, data, etag, connection) {
    const body = JSON.stringify(data)
    if (Buffer.byteLength(body) > 128 * 1024) throw invalid()
    connection ??= (await this.get(route))?.data.connection
    if (!connection || this.route(connection) !== route) throw invalid()
    const permit = await this.claimMetadataWrite(connection)
    let response
    response = await this.request(this.inboxKey(route), 'w', {
      method: 'PUT', headers: {
        'Content-Type': 'application/json', 'x-ms-blob-type': 'BlockBlob',
        ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' })
      }, body
    })
    await response.body?.cancel()
    if (![201, 409, 412].includes(response.status)) {
      throw new ProxyError(503, 'TENANT_EVENT_INBOX_UNAVAILABLE', 'The event batch was not confirmed durable. Workfront should retry.')
    }
    await this.releaseMetadataWrite(connection, permit)
    return response.status === 201
  }

  async fenceInbox (connection, jobId, fencedAt) {
    const fence = { jobId, fencedAt }
    if (!validOffboardingFence(fence)) throw invalid()
    await this.assertOffboardingConnection(connection, jobId)
    const route = this.route(connection)
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await this.inbox(route)
      if (current.data.offboarding) {
        if (current.data.offboarding.jobId !== jobId) throw invalid()
        return
      }
      if (await this.putInbox(route, { ...current.data, offboarding: fence }, current.etag, connection)) return
    }
    throw new ProxyError(503, 'TENANT_EVENT_INBOX_BUSY', 'The tenant event inbox changed concurrently. Explicitly reassess this job.')
  }

  async recordEvents (route, type, events, now = Date.now(), consumed = []) {
    if (type !== null && !TYPES.includes(type)) throw invalid()
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await this.inbox(route)
      if (current.data.migration) {
        throw new ProxyError(503, 'TENANT_STORAGE_MIGRATING', 'The Files inbox is frozen for Database migration. Workfront should retry.')
      }
      if (type !== null && current.data.offboarding) {
        throw new ProxyError(403, 'TENANT_CONNECTION_SUSPENDED', 'The event inbox is fenced for offboarding. New notifications are not admitted.')
      }
      const retained = new Map(current.data.events.filter(event => event.expiresAt > now &&
        !consumed.some(item => item.type === event.type && item.digest === event.digest &&
          item.seconds === event.seconds && item.nano === event.nano))
        .map(event => [`${event.type}/${event.digest}`, event]))
      for (const event of events) {
        if (event.type !== type) throw invalid()
        const digest = hash(event.id)
        const key = `${type}/${digest}`
        const previous = retained.get(key)
        if (!previous || previous.seconds < event.seconds || (previous.seconds === event.seconds && previous.nano < event.nano)) {
          retained.set(key, { type, digest, seconds: event.seconds, nano: event.nano, expiresAt: now + 86400000 })
        }

      }
      if (retained.size > 256) {
        throw new ProxyError(503, 'TENANT_EVENT_INBOX_FULL', 'The bounded tenant event inbox is full. Workfront should retry; no complete-coverage claim is available.')
      }
      const data = { ...current.data, events: [...retained.values()], delivery: { ...current.data.delivery } }
      if (type !== null && events.length) {
        const previous = observation(data.delivery[type])
        data.delivery[type] = {
          firstObservedAt: previous.firstObservedAt === null ? now : Math.min(now, previous.firstObservedAt),
          lastObservedAt: Math.max(now, previous.lastObservedAt ?? now)
        }
      }
      if (JSON.stringify(data) === JSON.stringify(current.data)) return data
      if (type !== null) {
        const registration = await this.get(route)
        if (!registration) throw invalid()
        await this.assertActiveConnection(registration.data.connection)
      }
      if (await this.putInbox(route, data, current.etag)) return data
    }
    throw new ProxyError(503, 'TENANT_EVENT_INBOX_BUSY', 'The tenant event inbox changed concurrently. Workfront should retry.')
  }

  async fenceMigration (route, migration, connection) {
    if (!validMigration(migration)) throw invalid()
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await this.inbox(route)
      if (current.data.offboarding || (current.data.migration && current.data.migration.id !== migration.id)) throw invalid()
      if (current.data.migration?.phase === 'database') return
      if (await this.putInbox(route, { ...current.data, migration }, current.etag, connection)) return
    }
    throw new ProxyError(503, 'TENANT_EVENT_INBOX_BUSY', 'Migration inbox fencing changed concurrently.')
  }
}

function receiverUrl (config) {
  const receiver = config.deletions?.receiverUrl
  if (typeof receiver !== 'string' ||
      !/^https:\/\/[a-z0-9-]{1,63}\.adobeioruntime\.net\/api\/v1\/web\/expressuraproxy\/workfront-delete-events$/.test(receiver)) {
    throw new ProxyError(503, 'SUBSCRIPTION_RECEIVER_UNAVAILABLE', 'The publisher must configure and deploy the tenant webhook receiver before provisioning subscriptions.')
  }
  return receiver
}

function encryptionKey (key) {
  if (typeof key !== 'string' || !DIGEST.test(key.toLowerCase())) {
    throw new ProxyError(503, 'SUBSCRIPTION_KEY_UNAVAILABLE', 'The publisher webhook encryption key is not configured.')
  }
  return Buffer.from(key, 'hex')
}

function sealToken (token, key, environment, route, type) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(JSON.stringify(['tenant-deletion-webhook/v1', environment, route, type])))
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
  return { iv: iv.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64') }
}

function openToken (item, key, environment, route, type) {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(item.secret.iv, 'base64'))
    decipher.setAAD(Buffer.from(JSON.stringify(['tenant-deletion-webhook/v1', environment, route, type])))
    decipher.setAuthTag(Buffer.from(item.secret.tag, 'base64'))
    const token = Buffer.concat([decipher.update(Buffer.from(item.secret.ciphertext, 'base64')), decipher.final()]).toString('utf8')
    if (!DIGEST.test(token) || hash(token) !== item.tokenDigest || token.slice(-4) !== item.tokenSuffix) throw invalid()
    return token
  } catch {
    throw new ProxyError(409, 'SUBSCRIPTION_BINDING_CHANGED', 'The saved webhook secret could not be decrypted and verified. Existing subscriptions were kept; publisher recovery is required.')
  }
}

function assertProviderSubscription (value, record, type, id, allowV1 = false, removal = false) {
  const url = `${record.receiver}/${record.route}/${type}`
  const expected = record.subscriptions[type]
  const failures = []
  function check (source, key, valid, field = key, reason) {
    if (valid) return
    const state = !object(source) || !Object.hasOwn(source, key) ? 'missing'
      : source[key] === null ? 'null' : Array.isArray(source[key]) ? 'unexpected array'
        : reason ?? `unexpected ${typeof source[key]}`
    failures.push(`${field}: ${state}`)
  }
  if (!object(value)) {
    failures.push('response: expected an object')
  } else {
    check(value, 'id', typeof id === 'string' && value.id === id && SUBSCRIPTION_ID.test(id))
    check(value, 'customerId', typeof value.customerId === 'string' &&
      value.customerId.toLowerCase() === record.connection.customerId)
    check(value, 'objCode', value.objCode === type)
    check(value, 'eventType', value.eventType === 'DELETE')
    check(value, 'objId', value.objId === null || value.objId === '')
    check(value, 'url', value.url === url)
    check(value, 'version', value.version === 'v2' || (allowV1 && value.version === 'v1'))
    check(value, 'filters', value.filters == null || (Array.isArray(value.filters) && value.filters.length === 0))
    check(value, 'base64Encoding', !Object.hasOwn(value, 'base64Encoding') || value.base64Encoding === false)
    check(value, 'ownerType', !Object.hasOwn(value, 'ownerType') || value.ownerType === 'ADMIN')
    check(value, 'userId', !Object.hasOwn(value, 'userId') || value.userId === null)
    const masked = typeof value.authToken === 'string' && /^\*+[a-f0-9]{4}$/.test(value.authToken)
    check(value, 'authToken', masked && value.authToken.endsWith(expected.tokenSuffix), 'authToken',
      masked ? 'masked-token suffix mismatch' : 'unrecognized masked-token format')
    const healthFields = ['subscriptionUrl', 'subscription_url'].filter(key => Object.hasOwn(value, key))
    if (!healthFields.length) check(value, 'subscriptionUrl', false)
    for (const field of healthFields) {
      const health = value[field]
      if (!object(health)) {
        check(value, field, false)
        continue
      }
      check(health, 'url', health.url === url, `${field}.url`)
      for (const aliases of [['disabledAt', 'disabled_at'], ['frozenAt', 'frozen_at']]) {
        const present = aliases.filter(key => Object.hasOwn(health, key))
        if (!present.length) {
          const key = field === 'subscriptionUrl' ? aliases[0] : aliases[1]
          check(health, key, false, `${field}.${key}`)
        }
        for (const key of present) check(health, key, removal || health[key] === null, `${field}.${key}`)
      }
    }
  }
  if (failures.length) {
    throw new ProxyError(409, 'SUBSCRIPTION_CONFIGURATION_MISMATCH',
      `Workfront could not confirm ${type}/DELETE registration. Failed checks: ${failures.join('; ')}. Existing subscriptions were kept; recheck the same connection.`,
      { setupStage: `${type} subscription verification`, subscriptionChecks: failures, reconciliationRequired: true })
  }
}

function assertSubscriptionSession (sessionId) {
  if (typeof sessionId !== 'string' || !/^[^\s\u0000-\u001f\u007f]{1,8192}$/.test(sessionId)) {
    throw new ProxyError(409, 'SUBSCRIPTION_SESSION_UNAVAILABLE',
      'The authenticated Workfront session did not supply a usable sessionID for subscription management. No subscriptions were created.')
  }
}

function createSubscriptionApi (host, sessionId, fetch, timeout, signal) {
  assertSubscriptionSession(sessionId)
  const base = `https://${host}/attask/eventsubscription/api/v1/subscriptions`
  async function request (method, path = '', body) {
    let response
    try {
      response = await fetch(base + path, {
        method, headers: { Accept: 'application/json', 'Content-Type': 'application/json', sessionID: sessionId },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(Math.min(timeout, 5000))]), redirect: 'manual', credentials: 'omit'
      })
      if (method === 'DELETE' && [200, 202, 204, 404].includes(response.status)) {
        await response.body?.cancel()
        return null
      }
      if (response.status !== (method === 'POST' ? 201 : 200)) {
        await response.body?.cancel()
        const uncertain = method !== 'GET' && ![400, 401, 403].includes(response.status)
        throw new ProxyError([401, 403, 429].includes(response.status) ? response.status : 502,
          'SUBSCRIPTION_REQUEST_REJECTED', uncertain
            ? `Workfront did not confirm the subscription change (HTTP ${response.status}). Recheck the same connection; do not create a replacement.`
            : `Workfront rejected the subscription-management request (HTTP ${response.status}).`,
          { upstreamStatus: response.status, reconciliationRequired: uncertain, subscriptionReason: 'http_error' })
      }
      if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel()
        throw new ProxyError(502, 'SUBSCRIPTION_RESPONSE_INVALID', 'Workfront did not return subscription JSON.',
          { reconciliationRequired: method !== 'GET', upstreamStatus: response.status, subscriptionReason: 'non_json' })
      }
      const data = JSON.parse(await readBody(response, 512 * 1024))
      if (object(data) && Object.hasOwn(data, 'error')) {
        throw new ProxyError(502, 'SUBSCRIPTION_REQUEST_REJECTED', 'Workfront reported a subscription-management error.',
          { reconciliationRequired: method !== 'GET', upstreamStatus: response.status, subscriptionReason: 'error_response' })
      }
      return data
    } catch (error) {
      if (error instanceof ProxyError && error.code.startsWith('SUBSCRIPTION_')) throw error
      if (!(error instanceof SyntaxError) && !(error instanceof TypeError) && !(error instanceof ProxyError) &&
          !['AbortError', 'TimeoutError'].includes(error?.name) && !['ECONNRESET', 'ETIMEDOUT'].includes(error?.code)) {
        if (method !== 'GET') throw unknown()
        throw error
      }
      throw new ProxyError(502, method !== 'GET' ? 'SUBSCRIPTION_OUTCOME_UNKNOWN' : 'SUBSCRIPTION_READ_FAILED',
        method !== 'GET' ? unknown().message : 'The subscription state could not be read from Workfront.',
        { reconciliationRequired: method !== 'GET', upstreamStatus: response?.status,
          subscriptionReason: error instanceof SyntaxError ? 'invalid_json' : response ? 'non_json' : 'transport' })
    }
  }
  return {
    create: body => request('POST', '', body),
    get: id => {
      if (typeof id !== 'string' || !SUBSCRIPTION_ID.test(id) || id === sessionId) throw invalid()
      return request('GET', '/' + id)
    },
    remove: id => {
      if (typeof id !== 'string' || !SUBSCRIPTION_ID.test(id) || id === sessionId) throw invalid()
      return request('DELETE', '/' + id)
    },
    upgrade: id => {
      if (typeof id !== 'string' || !SUBSCRIPTION_ID.test(id) || id === sessionId) throw invalid()
      return request('PUT', '/' + id + '/version', { version: 'v2' })
    },
    async find (url) {
      const matches = []
      let total
      for (let page = 1; page <= 10; page++) {
        const result = await request('GET', `?page=${page}&limit=100`)
        const bare = Array.isArray(result)
        const subscriptionEnvelope = object(result) && Object.hasOwn(result, 'subscriptions')
        const rows = bare ? result : subscriptionEnvelope ? result.subscriptions : result?.data
        const meta = subscriptionEnvelope ? result.meta : result
        if (!Array.isArray(rows) || rows.length > 100 || rows.some(item => !object(item) || typeof item.url !== 'string')) {
          throw new ProxyError(502, 'SUBSCRIPTION_RESPONSE_INVALID', 'Workfront returned an unrecognized subscription list. No create was retried.',
            { upstreamStatus: 200, subscriptionReason: 'unrecognized_list' })
        }
        const emptyPage = page === 1 && meta?.total_count === 0 && rows.length === 0 &&
          [0, 1].includes(meta.page_count)
        if (!bare && (!object(meta) || meta.page !== page || meta.limit !== 100 ||
            !Number.isSafeInteger(meta.page_count) || (meta.page_count < page && !emptyPage) ||
            !Number.isSafeInteger(meta.total_count) || meta.total_count < rows.length ||
            (total !== undefined && meta.total_count !== total) ||
            (meta.page_count !== Math.max(1, Math.ceil(meta.total_count / 100)) && !emptyPage) ||
            rows.length !== Math.max(0, Math.min(100, meta.total_count - (page - 1) * 100)))) {
          throw new ProxyError(502, 'SUBSCRIPTION_RESPONSE_INVALID', 'Workfront returned inconsistent subscription pagination. No create was retried.',
            { upstreamStatus: 200, subscriptionReason: 'inconsistent_pagination' })
        }
        if (!bare) total = meta.total_count
        matches.push(...rows.filter(item => item.url === url))
        if (bare ? rows.length < 100 : page >= meta.page_count) return matches
      }
      throw new ProxyError(409, 'SUBSCRIPTION_SCAN_LIMIT', 'The subscription reconciliation scan exceeded its safe limit. No create was retried.',
        { upstreamStatus: 200, subscriptionReason: 'scan_limit' })
    }
  }
}

function observation (value) {
  // The legacy number recorded only the first delivery, not the most recent one.
  return object(value) ? value : { firstObservedAt: value ?? null, lastObservedAt: null }
}

function subscriptionCounts (record) {
  const subscriptions = record ? TYPES.map(type => record.subscriptions[type]) : []
  return {
    subscriptionOperations: record?.claim ? 1 : 0,
    uncertainSubscriptions: subscriptions.filter(item => ['creating', 'identified'].includes(item.phase)).length,
    managedSubscriptions: new Set(subscriptions.flatMap(item => [item.id, ...(item.previousIds ?? [])])
      .filter(id => id !== null)).size
  }
}

function storedHealth (item) {
  return item.health ?? {
    status: item.phase === 'registered' ? 'healthy' : 'unknown',
    condition: item.phase === 'registered' ? 'healthy' : 'unknown',
    checkedAt: item.checkedAt, lastHealthyAt: item.phase === 'registered' ? item.checkedAt : null
  }
}

function healthSnapshot (config, connection, record, delivery = {}, now = Date.now()) {
  const bound = record && record.receiver === receiverUrl(config) &&
    ['organizationId', 'tenantId', 'connectionId', 'customerId', 'host'].every(key => record.connection[key] === connection[key])
  let possibleGapSince = record?.possibleGapSince ?? null
  const gap = time => {
    if (time > 0) possibleGapSince = possibleGapSince === null ? time : Math.min(time, possibleGapSince)
  }
  const subscriptions = TYPES.map(objCode => {
    const item = record?.subscriptions[objCode]
    let health = item ? storedHealth(item) : { status: 'not_configured', checkedAt: null, lastHealthyAt: null }
    if (record?.claim?.expiresAt > now && health.status === 'unavailable' && health.condition === 'healthy' &&
        health.checkedAt === record.lastCheckAttemptAt && !health.diagnostic) {
      health = { ...health, status: 'healthy', checkedAt: item.checkedAt }
    }
    let status = health.status
    if (record && !bound) status = 'mismatch'
    else if (status === 'healthy') {
      if (item.phase !== 'registered' || !health.checkedAt || health.checkedAt > now ||
          item.checkedAt !== health.checkedAt) status = 'unknown'
      else if (now >= health.checkedAt + DEFAULT_HEALTH_MAX_AGE_MS) status = 'stale'
    }
    if (status === 'stale') gap(health.checkedAt + DEFAULT_HEALTH_MAX_AGE_MS)
    else if (!['healthy', 'not_configured'].includes(status)) gap(health.checkedAt)
    const messages = {
      healthy: 'Workfront verified this registration. Delivery and continuous coverage are not guaranteed.',
      stale: 'Verification is older than 24 hours. An administrator check is recommended; age alone does not block submissions.',
      not_configured: 'Managed deletion registration has not been configured.',
      unknown: 'Registration state is uncertain. An administrator must reconcile this connection.',
      missing: 'An exhaustive Workfront scan did not find the managed registration. Administrator repair is required.',
      disabled: 'Workfront disabled this registration. Manual administrator recovery is required before rechecking.',
      frozen: 'Workfront froze this registration. Manual administrator recovery is required before rechecking.',
      mismatch: 'Workfront could not confirm the exact managed binding. Manual administrator recovery is required.',
      unavailable: 'The latest check was unavailable or permission was denied. The last confirmed registration condition is retained.'
    }
    return {
      objCode, eventType: 'DELETE', status, checkedAt: health.checkedAt, lastHealthyAt: health.lastHealthyAt,
      message: messages[status], ...observation(delivery[objCode]),
      ...(health.diagnostic ? { diagnostic: health.diagnostic } : {}),
      repairStatus: (bound && item?.phase === 'registered' && (health.condition ?? health.status) === 'healthy' &&
        health.lastHealthyAt === item.checkedAt && item.checkedAt > 0 && item.checkedAt <= now &&
        ['healthy', 'stale', 'unavailable'].includes(status)) || status === 'not_configured' ? 'idle'
        : ['unknown', 'unavailable'].includes(status) ? 'unknown' : 'required'
    }
  })
  const statuses = subscriptions.map(item => item.status)
  const status = statuses.every(value => value === 'healthy') ? 'healthy'
    : statuses.some(value => ['missing', 'disabled', 'frozen', 'mismatch'].includes(value)) ? 'attention_required'
      : statuses.includes('unavailable') ? 'unavailable' : statuses.includes('unknown') ? 'unknown'
        : statuses.includes('not_configured') ? 'not_configured' : 'stale'
  return {
    tenantId: connection.tenantId, connectionId: connection.connectionId,
    imsOrgId: connection.organizationId, workfrontHost: connection.host,
    monitoringMode: 'authenticated', maxAgeMs: DEFAULT_HEALTH_MAX_AGE_MS, status,
    submissionAllowed: Boolean(bound) && TYPES.every((type, index) => {
      const item = record.subscriptions[type]
      const health = storedHealth(item)
      return ['healthy', 'stale', 'unavailable'].includes(subscriptions[index].status) &&
        item.phase === 'registered' && (health.condition ?? health.status) === 'healthy' &&
        health.lastHealthyAt === item.checkedAt && health.lastHealthyAt > 0 && health.lastHealthyAt <= now &&
        item.checkedAt > 0 && item.checkedAt <= now
    }) && config.serviceMode === 'multiTenant' && config.tenantSubmissions === 'experimental-registration-v1',
    possibleGapSince, subscriptions
  }
}

function healthNeedsAttention (health) {
  return !health.submissionAllowed || health.subscriptions.some(item =>
    !['healthy', 'stale'].includes(item.status) || item.repairStatus !== 'idle')
}

async function subscriptionHealth (config, connection, dependencies = {}) {
  const store = dependencies.subscriptionStore ?? new TenantSubscriptionStore(config,
    dependencies.subscriptionFiles ?? await require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } }),
    dependencies.subscriptionFetch)
  const route = store.route(connection)
  const saved = await store.get(route)
  const inbox = await store.inbox(route)
  return healthSnapshot(config, connection, saved?.data, inbox.data.delivery)
}

function providerFailureStatus (error, provider) {
  if (error.code === 'SUBSCRIPTION_CONFIGURATION_MISMATCH') {
    for (const [status, aliases] of [['disabled', ['disabledAt', 'disabled_at']], ['frozen', ['frozenAt', 'frozen_at']]]) {
      if (['subscriptionUrl', 'subscription_url'].some(field => object(provider?.[field]) &&
          aliases.some(key => provider[field][key] != null))) return status
    }
    return 'mismatch'
  }
  return error.code === 'SUBSCRIPTION_OUTCOME_UNKNOWN' ? 'unknown' : 'unavailable'
}

async function provisionSubscriptions (config, connection, sessionId, dependencies, mode = 'provision') {
  const store = dependencies.store
  if (mode === 'check') {
    await store.assertActiveConnection(connection)
    assertSubscriptionSession(sessionId)
    if (!await store.get(store.route(connection))) return subscriptionHealth(config, connection, { subscriptionStore: store })
  }
  const writer = await store.claimSubscriptionWrite(connection)
  try {
    return await runProvisionSubscriptions(config, connection, sessionId, { ...dependencies, writer }, mode)
  } finally {
    // An unconfirmed Files write may still arrive; retain its permit rather than claim a completed drain.
    if (!store.unconfirmedWrite) await store.releaseSubscriptionWrite(connection, writer)
  }
}

async function runProvisionSubscriptions (config, connection, sessionId, dependencies, mode) {
  const { store, key } = dependencies
  await store.assertActiveConnection(connection)
  const receiver = receiverUrl(config)
  const credentials = mode === 'check' ? null : encryptionKey(key)
  const signal = AbortSignal.timeout(25000)
  store.signal = signal
  const api = createSubscriptionApi(connection.host, sessionId, dependencies.fetch ?? globalThis.fetch, config.timeout, signal)
  const route = store.route(connection)
  let current = await store.get(route)
  if (!current) {
    if (mode === 'check') {
      // Checking an unconfigured connection never creates provider subscriptions or secrets.
      return subscriptionHealth(config, connection, { subscriptionStore: store })
    }
    const tokens = Object.fromEntries(TYPES.map(type => [type, randomBytes(32).toString('hex')]))
    current = await store.save({
      version: 1, environment: store.environment, route, receiver, connection,
      subscriptions: Object.fromEntries(TYPES.map(type => [type, {
        phase: 'new', id: null, checkedAt: null, tokenDigest: hash(tokens[type]), tokenSuffix: tokens[type].slice(-4),
        secret: sealToken(tokens[type], credentials, store.environment, route, type)
      }]))
    })
  }
  if (current.data.receiver !== receiver || !store.matches(current.data.connection, connection)) {
    throw new ProxyError(409, 'SUBSCRIPTION_BINDING_CHANGED', 'The managed receiver or connection changed. Automatic replacement is not supported; existing subscriptions were kept.')
  }
  const tokens = mode === 'check' ? {} : Object.fromEntries(TYPES.map(type =>
    [type, openToken(current.data.subscriptions[type], credentials, store.environment, route, type)]))
  const now = Date.now()
  if (current.data.claim && current.data.claim.expiresAt > now) {
    throw new ProxyError(409, 'TENANT_SUBSCRIPTIONS_BUSY', 'An administrator check or repair is already in progress. Read the stored health before explicitly retrying.')
  }
  if (mode === 'check' && dependencies.minCheckIntervalMs &&
      current.data.lastCheckAttemptAt > now - dependencies.minCheckIntervalMs &&
      current.data.lastCheckAttemptAt <= now) {
    return subscriptionHealth(config, connection, { subscriptionStore: store })
  }
  const prior = healthSnapshot(config, connection, current.data, {}, now)
  const claim = { id: randomUUID(), expiresAt: now + 60000, writerId: dependencies.writer.id }
  current = await store.save({
    ...current.data, claim, possibleGapSince: prior.possibleGapSince,
    ...(mode !== 'provision' ? { lastCheckAttemptAt: now } : {}),
    subscriptions: Object.fromEntries(TYPES.map(type => {
      const item = current.data.subscriptions[type]
      const previous = storedHealth(item)
      return [type, { ...item, health: {
        status: 'unavailable', condition: previous.condition ?? previous.status,
        checkedAt: now, lastHealthyAt: previous.lastHealthyAt,
        ...(previous.diagnostic ? { diagnostic: previous.diagnostic } : {})
      } }]
    }))
  }, current.etag)
  const save = async data => {
    if (current.data.claim?.id !== claim.id) throw new ProxyError(409, 'TENANT_SUBSCRIPTIONS_BUSY', 'The subscription operation claim changed. Read the current health.')
    current = await store.save(data, current.etag)
    if (current.data.claim?.id !== claim.id && data.claim !== null) throw invalid()
  }
  const update = async (type, changes) => {
    const data = current.data
    await save({
      ...data, subscriptions: { ...data.subscriptions, [type]: { ...data.subscriptions[type], ...changes } }
    })
  }
  let failure
  let interrupted = false
  try {
    for (const type of TYPES) {
      await store.assertActiveConnection(connection)
      let provider
      let stage = 'lookup'
      try {
        let item = current.data.subscriptions[type]
        const url = `${receiver}/${route}/${type}`
        if (mode === 'check' && item.phase === 'new') {
          await update(type, { health: { ...item.health, status: 'not_configured', checkedAt: Date.now() } })
          continue
        }
        if (item.phase === 'new') {
          // Commit the intent before the only permitted POST, including across concurrent administrators.
          await update(type, { phase: 'creating', health: { ...item.health, status: 'unknown', condition: 'unknown' } })
          let created
          try {
            stage = 'create'
            await store.assertActiveConnection(connection)
            created = await api.create({ objCode: type, eventType: 'DELETE', url, authToken: tokens[type] })
          } catch (error) {
            if (error instanceof ProxyError && error.code === 'SUBSCRIPTION_REQUEST_REJECTED' && !error.reconciliationRequired) {
              await update(type, { phase: 'new' })
            }
            throw error
          }
          if (!object(created) || typeof created.id !== 'string' || !SUBSCRIPTION_ID.test(created.id) || created.id === sessionId) throw unknown()
          await update(type, { phase: 'identified', id: created.id })
        } else if (item.phase === 'creating') {
          stage = 'list'
          const matches = await api.find(url)
          if (matches.length !== 1 || matches[0].id === sessionId) throw unknown()
          provider = matches[0]
          stage = 'verification'
          assertProviderSubscription(provider, current.data, type, provider.id, true)
          await update(type, { phase: 'identified', id: provider.id })
        }
        item = current.data.subscriptions[type]
        // Never use a create response, a saved readiness flag or successful delivery as current provider health.
        try {
          stage = 'lookup'
          provider = await api.get(item.id)
        } catch (error) {
          if (error?.upstreamStatus !== 404) throw error
          stage = 'list'
          const matches = await api.find(url)
          if (matches.length > 1) {
            throw new ProxyError(409, 'SUBSCRIPTION_CONFIGURATION_MISMATCH', 'Multiple subscriptions use the managed callback. Manual administrator recovery is required.')
          }
          if (matches.length === 1) {
            provider = matches[0]
            stage = 'verification'
            assertProviderSubscription(provider, current.data, type, provider.id, true)
            if (provider.id === sessionId) throw invalid()
            if (provider.id !== item.id) {
              // A different provider ID cannot silently replace an established binding.
              throw new ProxyError(409, 'SUBSCRIPTION_CONFIGURATION_MISMATCH', 'The managed subscription identity changed. Manual administrator recovery is required.')
            }
            stage = 'lookup'
            provider = await api.get(item.id)
          } else {
            const checkedAt = Date.now()
            const gap = current.data.possibleGapSince
            await save({ ...current.data, possibleGapSince: gap === null ? checkedAt : Math.min(gap, checkedAt) })
            await update(type, { health: { ...item.health, status: 'missing', condition: 'missing', checkedAt, diagnostic: undefined } })
            if (mode !== 'repair') {
              if (mode === 'provision') throw new ProxyError(409, 'SUBSCRIPTION_MISSING', 'The managed registration is missing. Use explicit administrator repair.')
              continue
            }
            const previousIds = [...new Set([...(item.previousIds ?? []), item.id])]
            if (previousIds.length > 16) throw new ProxyError(409, 'SUBSCRIPTION_RECOVERY_LIMIT', 'Retained subscription identities reached the safe limit. Publisher recovery is required.')
            // This durable transition retains old receiver admissions and precedes the only replacement POST.
            await update(type, { phase: 'creating', id: null, previousIds,
              health: { ...item.health, status: 'unknown', condition: 'unknown', checkedAt } })
            let created
            try {
              stage = 'create'
              await store.assertActiveConnection(connection)
              created = await api.create({ objCode: type, eventType: 'DELETE', url, authToken: tokens[type] })
            } catch (error) {
              if (error instanceof ProxyError && error.code === 'SUBSCRIPTION_REQUEST_REJECTED' && !error.reconciliationRequired) {
                await update(type, { phase: item.phase, id: item.id,
                  health: { ...item.health, status: 'missing', condition: 'missing', checkedAt } })
              }
              throw error
            }
            if (!object(created) || typeof created.id !== 'string' || !SUBSCRIPTION_ID.test(created.id) || created.id === sessionId) throw unknown()
            await update(type, { phase: 'identified', id: created.id })
            item = current.data.subscriptions[type]
            stage = 'lookup'
            provider = await api.get(item.id)
          }
        }
        stage = 'verification'
        assertProviderSubscription(provider, current.data, type, item.id, mode !== 'check')
        if (provider.version === 'v1') {
          await update(type, { health: { ...current.data.subscriptions[type].health, status: 'unknown', condition: 'unknown' } })
          stage = 'upgrade'
          await store.assertActiveConnection(connection)
          await api.upgrade(item.id)
          stage = 'lookup'
          provider = await api.get(item.id)
        }
        stage = 'verification'
        assertProviderSubscription(provider, current.data, type, item.id)
        const checkedAt = Date.now()
        await update(type, { phase: 'registered', checkedAt,
          health: { status: 'healthy', condition: 'healthy', checkedAt, lastHealthyAt: checkedAt } })
      } catch (error) {
        if (!(error instanceof ProxyError) || !error.code.startsWith('SUBSCRIPTION_')) throw error
        const item = current.data.subscriptions[type]
        const checkedAt = Date.now()
        const status = error.code === 'SUBSCRIPTION_MISSING' ? 'missing' : providerFailureStatus(error, provider)
        const condition = ['unknown', 'unavailable'].includes(status) ? item.health.condition : status
        if (condition !== 'healthy') {
          const gap = current.data.possibleGapSince
          await save({ ...current.data, possibleGapSince: gap === null ? checkedAt : Math.min(gap, checkedAt) })
        }
        const diagnostic = {
          stage, code: error.code,
          httpStatus: error.upstreamStatus ?? (stage === 'verification' && provider ? 200 : null),
          reason: error.subscriptionReason ?? 'verification'
        }
        if (!validDiagnostic(diagnostic)) throw invalid()
        await update(type, { health: { status, condition, checkedAt, lastHealthyAt: item.health.lastHealthyAt, diagnostic } })
        if (mode === 'provision') { failure = error; break }
      }
    }
  } catch (error) {
    interrupted = true
    throw error
  } finally {
    // Failed persistence must remain an explicit error, not a purported health report.
    if (!interrupted) await save({ ...current.data, claim: null })
  }
  if (failure) throw failure
  if (mode !== 'provision') return subscriptionHealth(config, connection, { subscriptionStore: store })
  const snapshot = await store.inbox(route)
  const inbox = snapshot.data.migration ? snapshot.data : await store.recordEvents(route, null, [])
  const subscriptions = TYPES.map(type => {
    const observed = observation(inbox.delivery[type])
    return {
      objCode: type, eventType: 'DELETE', registrationStatus: 'registered',
      checkedAt: current.data.subscriptions[type].checkedAt,
      deliveryStatus: observed.firstObservedAt ? 'observed' : 'unverified',
      ...observed
    }
  })
  return {
    serviceMode: 'multiTenant', workfrontHost: connection.host, imsOrgId: connection.organizationId,
    registrationStatus: 'registered', subscriptions, submissionAllowed: false
  }
}

module.exports = {
  TenantSubscriptionStore, provisionSubscriptions, subscriptionHealth, healthSnapshot,
  DEFAULT_HEALTH_MAX_AGE_MS, TYPES, receiverUrl, assertProviderSubscription, healthNeedsAttention, subscriptionCounts,
  createSubscriptionApi
}
