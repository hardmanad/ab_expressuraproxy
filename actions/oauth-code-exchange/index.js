const { randomUUID } = require('node:crypto')
const createLogger = require('@adobe/aio-lib-core-logging')
const { ProxyError } = require('../approval-proxy/validation')
const { readBody } = require('../approval-proxy/transport')
const { parseBody } = require('../workfront-proxy/validation')

const TOKEN_URL = 'https://ims-na1.adobelogin.com/ims/token/v3'
const REDIRECTS = new Set([
  'https://express.adobe.com/static/oauth-redirect.html',
  'https://new.express.adobe.com/static/oauth-redirect.html'
])
const PLATFORM_FIELDS = new Set(['__ow_method', '__ow_headers', '__ow_body', '__ow_path', '__ow_query'])
const MAX_REQUEST_BYTES = 8192

function validateConfig (config) {
  if (!config || typeof config.clientId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(config.clientId) ||
      !Number.isInteger(config.timeout) || config.timeout < 100 || config.timeout > 8000 ||
      !Array.isArray(config.origins) || !config.origins.length || config.origins.some(origin => {
        if (typeof origin !== 'string' || origin.includes('*')) return true
        try {
          const url = new URL(origin)
          return url.protocol !== 'https:' || url.origin !== origin || Boolean(url.username || url.password)
        } catch {
          return true
        }
      })) {
    throw new ProxyError(500, 'CONFIGURATION_ERROR', 'OAuth requires a configured client ID, exact HTTPS origins and a timeout from 100 to 8000 ms.')
  }
}

function response (statusCode, body, origin, config) {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Pragma: 'no-cache', Vary: 'Origin' }
  if (typeof origin === 'string' && config?.origins?.includes(origin) && origin !== 'null') {
    headers['Access-Control-Allow-Origin'] = origin
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS'
    headers['Access-Control-Allow-Headers'] = 'content-type'
  }
  return { statusCode, headers, body }
}

function checkRequest (params, config, headers) {
  validateConfig(config)
  if (typeof headers.origin !== 'string' || headers.origin === 'null' || !config.origins.includes(headers.origin)) {
    throw new ProxyError(403, 'ORIGIN_NOT_ALLOWED', 'An allowed add-on origin is required.')
  }
  if (Object.keys(params).some(key => !PLATFORM_FIELDS.has(key)) || params.__ow_path || params.__ow_query) {
    throw new ProxyError(400, 'INVALID_INPUT', 'Only the raw OAuth exchange JSON interface is supported.')
  }
  const method = typeof params.__ow_method === 'string' ? params.__ow_method.toLowerCase() : ''
  if (method === 'options') {
    const requested = headers['access-control-request-headers']
    if (headers['access-control-request-method']?.toUpperCase() !== 'POST' ||
        (requested !== undefined && (typeof requested !== 'string' ||
          requested.split(',').some(value => value.trim().toLowerCase() !== 'content-type')))) {
      throw new ProxyError(400, 'INVALID_PREFLIGHT', 'OAuth preflight permits POST with Content-Type only.')
    }
    return null
  }
  if (method !== 'post') throw new ProxyError(405, 'METHOD_NOT_ALLOWED', 'Only POST and OPTIONS are supported.')
  if (typeof headers['content-type'] !== 'string' || !/^application\/json(?:\s*;.*)?$/i.test(headers['content-type'])) {
    throw new ProxyError(415, 'JSON_REQUIRED', 'Content-Type must be application/json.')
  }
  const encoded = params.__ow_body
  if (typeof encoded === 'string' && (encoded.length > Math.ceil(MAX_REQUEST_BYTES / 3) * 4 ||
      Buffer.from(encoded, 'base64').length > MAX_REQUEST_BYTES)) {
    throw new ProxyError(413, 'REQUEST_TOO_LARGE', 'The OAuth request exceeds 8 KiB.')
  }
  const input = parseBody(encoded)
  if (Object.keys(input).some(key => !['code', 'codeVerifier', 'redirectUri'].includes(key)) ||
      typeof input.code !== 'string' || !input.code.length || input.code.length > 4096 ||
      /[\s\u0000-\u001f\u007f]/.test(input.code) ||
      typeof input.codeVerifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(input.codeVerifier) ||
      !REDIRECTS.has(input.redirectUri)) {
    throw new ProxyError(400, 'INVALID_INPUT', 'Supply an authorization code, a 43-128 character PKCE verifier and an exact Express OAuth redirect URI.')
  }
  return input
}

function invalidUpstream (status) {
  return new ProxyError(502, 'OAUTH_RESPONSE_INVALID', 'Adobe returned an invalid token response. Start a new sign-in.',
    { upstreamStatus: status })
}

function createAction (config, dependencies = {}) {
  const fetch = dependencies.fetch ?? globalThis.fetch
  const logger = dependencies.logger ?? createLogger('expressuraproxy/oauth-code-exchange', { level: 'debug' })
  return async function main (params) {
    const requestId = randomUUID()
    const started = Date.now()
    const suppliedHeaders = params.__ow_headers
    const headers = suppliedHeaders && typeof suppliedHeaders === 'object' && !Array.isArray(suppliedHeaders)
      ? Object.fromEntries(Object.entries(suppliedHeaders).map(([key, value]) => [key.toLowerCase(), value])) : {}
    let result
    try {
      const input = checkRequest(params, config, headers)
      if (!input) {
        result = response(200, { requestId, data: { preflight: true } }, headers.origin, config)
      } else {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), config.timeout)
        try {
          const upstream = await fetch(TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body: new URLSearchParams({
              client_id: config.clientId, grant_type: 'authorization_code', code: input.code,
              code_verifier: input.codeVerifier, redirect_uri: input.redirectUri
            }).toString(),
            signal: controller.signal, redirect: 'manual', credentials: 'omit'
          })
          if (upstream.status !== 200) {
            await upstream.body?.cancel()
            throw new ProxyError(upstream.status >= 400 && upstream.status < 500 ? 400 : 502,
              'OAUTH_EXCHANGE_REJECTED', 'Adobe rejected the token exchange. Check the client registration, scopes and redirects, then start a new sign-in.',
              { upstreamStatus: upstream.status })
          }
          let token
          try {
            token = JSON.parse(await readBody(upstream, 32 * 1024))
          } catch (error) {
            if (error instanceof SyntaxError || error instanceof ProxyError) throw invalidUpstream(upstream.status)
            throw error
          }
          if (!token || typeof token !== 'object' || Array.isArray(token) ||
              typeof token.access_token !== 'string' || !token.access_token.length || token.access_token.length > 8185 ||
              /[\s\u0000-\u001f\u007f]/.test(token.access_token) ||
              typeof token.token_type !== 'string' || !/^bearer$/i.test(token.token_type) ||
              !Number.isSafeInteger(token.expires_in) || token.expires_in <= 0 ||
              !Number.isSafeInteger(Date.now() + token.expires_in * 1000)) {
            throw invalidUpstream(upstream.status)
          }
          result = response(200, { requestId, data: {
            access_token: token.access_token, token_type: 'Bearer', expires_in: token.expires_in
          } }, headers.origin, config)
        } catch (error) {
          if (error instanceof ProxyError) throw error
          throw new ProxyError(503, 'OAUTH_EXCHANGE_UNCONFIRMED',
            'The token exchange could not be confirmed. Start a new sign-in; do not retry this authorization code.')
        } finally {
          clearTimeout(timer)
        }
      }
    } catch (error) {
      if (!(error instanceof ProxyError)) {
        error = new ProxyError(500, 'INTERNAL_ERROR', 'The OAuth exchange could not complete.')
      }
      result = response(error.status, { requestId, error: {
        code: error.code, message: error.message, retryable: false, reconciliationRequired: false,
        ...(error.upstreamStatus !== undefined ? { upstreamStatus: error.upstreamStatus } : {})
      } }, headers.origin, config)
    }
    const log = JSON.stringify({
      event: result.body.error ? 'request.failed' : 'request.completed', action: 'oauth-code-exchange',
      activationId: process.env.__OW_ACTIVATION_ID,
      requestId, status: result.statusCode, durationMs: Date.now() - started,
      code: result.body.error?.code, upstreamStatus: result.body.error?.upstreamStatus
    })
    if (result.body.error) logger.error(log)
    else logger.info(log)
    return result
  }
}

exports.createAction = createAction
exports.validateConfig = validateConfig
exports.main = params => createAction(require('./config.json'))(params)
