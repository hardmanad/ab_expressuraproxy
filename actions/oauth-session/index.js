const { randomUUID } = require('node:crypto')
const createLogger = require('@adobe/aio-lib-core-logging')
const { ProxyError, serviceMode, validateConfig: validateHost } = require('../approval-proxy/validation')
const { parseBody, validateIdentityConfig } = require('../workfront-proxy/validation')
const { validateConfig: validateOrigins } = require('../oauth-code-exchange')
const { secrets, createService } = require('./session')
const { WORKFRONT_HOST } = require('../tenant-registry')
const { withTimingContext, setTimingContext } = require('../timing')

const HEADERS = ['content-type']
const FIELDS = new Set(['__ow_method', '__ow_headers', '__ow_body', '__ow_path', '__ow_query',
  'OAUTH_WEB_CLIENT_SECRET', 'OAUTH_TOKEN_ENCRYPTION_KEY'])
const REDIRECTS = new Set(['https://express.adobe.com/static/oauth-redirect.html', 'https://new.express.adobe.com/static/oauth-redirect.html'])

function validateConfig (config) {
  validateOrigins(config)
  validateHost(config)
  validateIdentityConfig(config)
}

function checkRequest (params, config, headers) {
  validateConfig(config)
  if (typeof headers.origin !== 'string' || !config.origins.includes(headers.origin)) {
    throw new ProxyError(403, 'ORIGIN_NOT_ALLOWED', 'An exact allowed HTTPS iframe origin is required.')
  }
  if (Object.keys(params).some(key => !FIELDS.has(key)) || params.__ow_path || params.__ow_query) {
    throw new ProxyError(400, 'INVALID_INPUT', 'Only raw session JSON is accepted; query, path and configuration overrides are forbidden.')
  }
  const method = typeof params.__ow_method === 'string' ? params.__ow_method.toLowerCase() : ''
  if (method === 'options') {
    const requested = headers['access-control-request-headers']
    if (headers['access-control-request-method']?.toUpperCase() !== 'POST' ||
        (requested !== undefined && (typeof requested !== 'string' ||
          requested.split(',').some(value => !HEADERS.includes(value.trim().toLowerCase()))))) {
      throw new ProxyError(400, 'INVALID_PREFLIGHT', 'Preflight permits POST with the documented session headers only.')
    }
    return null
  }
  if (method !== 'post') throw new ProxyError(405, 'METHOD_NOT_ALLOWED', 'Only POST and OPTIONS are supported.')
  if (typeof headers['content-type'] !== 'string' || !/^application\/json(?:\s*;.*)?$/i.test(headers['content-type'])) {
    throw new ProxyError(415, 'JSON_REQUIRED', 'Content-Type must be application/json.')
  }
  if (typeof params.__ow_body === 'string' &&
      (params.__ow_body.length > Math.ceil(8192 / 3) * 4 || Buffer.from(params.__ow_body, 'base64').length > 8192)) {
    throw new ProxyError(413, 'REQUEST_TOO_LARGE', 'The session request exceeds 8 KiB.')
  }
  const input = parseBody(params.__ow_body)
  const fields = {
    exchange: ['operation', 'code', 'codeVerifier', 'redirectUri'],
    resume: ['operation', 'sessionId'],
    disconnect: ['operation', 'sessionId'],
    exchangeTenant: ['operation', 'host', 'code', 'codeVerifier', 'redirectUri'],
    setupTenant: ['operation', 'host', 'code', 'codeVerifier', 'redirectUri'],
    resumeTenant: ['operation', 'host', 'sessionId'],
    disconnectTenant: ['operation', 'host', 'sessionId']
  }
  Object.assign(fields, {
    setupFixed: ['operation', 'code', 'codeVerifier', 'redirectUri'],
    exchangeFixed: ['operation', 'code', 'codeVerifier', 'redirectUri'],
    resumeFixed: ['operation', 'sessionId'],
    disconnectFixed: ['operation', 'sessionId']
  })
  if (typeof input.operation !== 'string' || !Object.hasOwn(fields, input.operation) ||
      Object.keys(input).some(key => !fields[input.operation].includes(key)) ||
      (['exchange', 'exchangeTenant', 'setupTenant', 'exchangeFixed', 'setupFixed'].includes(input.operation)
        ? typeof input.code !== 'string' || !/^[^\s\u0000-\u001f\u007f]{1,4096}$/.test(input.code) ||
          typeof input.codeVerifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(input.codeVerifier) || !REDIRECTS.has(input.redirectUri)
        : typeof input.sessionId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.sessionId))) {
    throw new ProxyError(400, 'INVALID_INPUT', 'Supply exactly the documented exchange, resume or disconnect fields.')
  }
  const tenant = input.operation.endsWith('Tenant')
  const fixed = input.operation.endsWith('Fixed')
  if ((serviceMode(config) === 'multiTenant' && !tenant) || (config.serviceMode === 'singleTenant' && !fixed) ||
      (config.serviceMode === undefined && (tenant || fixed))) {
    throw new ProxyError(503, 'TENANT_SESSION_UNAVAILABLE', 'Use the session operations for this service profile. Legacy sessions cannot be used as tenant sessions.')
  }
  if (fixed) require('../service-profile').validateFixedConfiguration(config.tenantSetup ?? config)
  if (tenant && (typeof input.host !== 'string' || !WORKFRONT_HOST.test(input.host))) {
    throw new ProxyError(400, 'INVALID_INPUT', 'Supply the canonical registered Workfront hostname, without a URL, port or path.')
  }
  return input
}

function createAction (config, dependencies = {}) {
  const service = createService(config, dependencies)
  const logger = dependencies.logger ?? createLogger('expressuraproxy/oauth-session', { level: 'debug' })
  return params => withTimingContext({ action: 'oauth-session' }, async () => {
    const requestId = randomUUID()
    setTimingContext({ requestId })
    const started = Date.now()
    const headers = params.__ow_headers && typeof params.__ow_headers === 'object' && !Array.isArray(params.__ow_headers)
      ? Object.fromEntries(Object.entries(params.__ow_headers).map(([key, value]) => [key.toLowerCase(), value])) : {}
    let statusCode = 200
    let body
    let operation = 'invalid'
    try {
      const input = checkRequest(params, config, headers)
      if (!input) body = { requestId, data: { preflight: true } }
      else {
        operation = input.operation
        setTimingContext({ operation })
        const credentials = secrets(params)
        const data = await service.execute(input, headers, credentials, requestId)
        body = { requestId, data }
      }
    } catch (failure) {
      const error = failure instanceof ProxyError ? failure
        : new ProxyError(503, 'SESSION_UNAVAILABLE', 'The session operation could not be confirmed. Start a new sign-in.')
      statusCode = error.status
      body = { requestId, error: {
        code: error.code, message: error.message, retryable: false, reconciliationRequired: error.reconciliationRequired === true,
        ...(error.upstreamStatus !== undefined ? { upstreamStatus: error.upstreamStatus } : {}),
        ...(error.setupStage !== undefined ? { setupStage: error.setupStage } : {})
      } }
    }
    const responseHeaders = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Pragma: 'no-cache', Vary: 'Origin' }
    if (typeof headers.origin === 'string' && config?.origins?.includes(headers.origin)) {
      Object.assign(responseHeaders, {
        'Access-Control-Allow-Origin': headers.origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': HEADERS.join(', ')
      })
    }
    const log = JSON.stringify({
      event: body.error ? 'request.failed' : 'request.completed', action: 'oauth-session',
      activationId: process.env.__OW_ACTIVATION_ID,
      requestId, operation, status: statusCode, durationMs: Date.now() - started,
      code: body.error?.code, upstreamStatus: body.error?.upstreamStatus, setupStage: body.error?.setupStage
    })
    if (body.error) logger.error(log)
    else logger.info(log)
    return { statusCode, headers: responseHeaders, body }
  }, dependencies.timingLogger)
}

exports.validateConfig = validateConfig
exports.createAction = createAction
exports.main = params => {
  const config = require('./config.json')
  config.serviceMode ??= 'singleTenant'
  const { clean, databaseSession } = require('../database/routing').runtimeInputs(params, config.tenantSetup ?? config)
  return createAction(config, { databaseSession, enforceInstallation: true })(clean)
}
