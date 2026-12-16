const { randomUUID } = require('node:crypto')
const createLogger = require('@adobe/aio-lib-core-logging')
const { validateInvocation } = require('../approval-proxy/authentication')
const { readBody } = require('../approval-proxy/transport')
const { ProxyError, UPLOAD_OPERATIONS, validateConfig, parseBody, validateInput, validateToken } = require('./validation')
const { verifiedOwner } = require('./identity')
const { createUploadService } = require('./uploads')

const ALLOWED_HEADERS = ['content-type', 'authorization', 'x-gw-ims-org-id', 'x-workfront-access-token']
const PLATFORM_FIELDS = new Set(['__ow_method', '__ow_headers', '__ow_body', '__ow_path', '__ow_query'])
const DOCUMENT_CREATE_TIMEOUT_MS = 30000

function headersOf (params) {
  if (!params.__ow_headers || typeof params.__ow_headers !== 'object' || Array.isArray(params.__ow_headers)) return {}
  return Object.fromEntries(Object.entries(params.__ow_headers).map(([key, value]) => [key.toLowerCase(), value]))
}

function response (statusCode, body, origin, config) {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Vary: 'Origin' }
  if (typeof origin === 'string' && origin !== 'null' && config.origins?.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS'
    headers['Access-Control-Allow-Headers'] = ALLOWED_HEADERS.join(', ')
  }
  return { statusCode, headers, body }
}

function checkRequest (params, config) {
  validateConfig(config)
  const headers = headersOf(params)
  if (headers.origin !== undefined && (typeof headers.origin !== 'string' || headers.origin === 'null' || !config.origins.includes(headers.origin))) {
    throw new ProxyError(403, 'ORIGIN_NOT_ALLOWED', 'The caller origin is not allowed.')
  }
  if (Object.keys(params).some(key => !PLATFORM_FIELDS.has(key)) || params.__ow_path || params.__ow_query) {
    throw new ProxyError(400, 'INVALID_INPUT', 'Only the raw web-action JSON interface is supported; configuration and platform overrides are forbidden.')
  }
  const method = typeof params.__ow_method === 'string' ? params.__ow_method.toLowerCase() : ''
  if (method === 'options') {
    const requested = headers['access-control-request-headers']
    if (!headers.origin || headers['access-control-request-method']?.toUpperCase() !== 'POST' ||
        (requested !== undefined && (typeof requested !== 'string' ||
          requested.split(',').some(value => !ALLOWED_HEADERS.includes(value.trim().toLowerCase()))))) {
      throw new ProxyError(400, 'INVALID_PREFLIGHT', 'Preflight requires an allowed origin, POST and supported request headers.')
    }
    return null
  }
  if (method !== 'post') throw new ProxyError(405, 'METHOD_NOT_ALLOWED', 'Only POST and OPTIONS are supported.')
  if (typeof headers.authorization !== 'string' || !/^Bearer [^\s\u0000-\u001f\u007f]{1,8185}$/i.test(headers.authorization)) {
    throw new ProxyError(401, 'INVOCATION_AUTH_REQUIRED', 'An Adobe IMS bearer token is required.')
  }
  if (headers['x-gw-ims-org-id'] !== config.imsOrg) {
    throw new ProxyError(403, 'INVOCATION_PERMISSION_DENIED', 'The configured IMS organization is required.')
  }
  if (typeof headers['content-type'] !== 'string' || !/^application\/json(?:\s*;.*)?$/i.test(headers['content-type'])) {
    throw new ProxyError(415, 'JSON_REQUIRED', 'Content-Type must be application/json.')
  }
  return validateInput(parseBody(params.__ow_body), config)
}

function uncertain (upstreamStatus) {
  return new ProxyError(502, 'WORKFRONT_OUTCOME_UNKNOWN',
    'The operation may have changed Workfront. Reconcile using resource identifiers before repeating it; do not automatically retry.',
    { upstreamStatus, reconciliationRequired: true })
}

function httpError (status, retryAfter) {
  const mappings = {
    400: [400, 'WORKFRONT_INVALID_REQUEST', 'Workfront rejected the request.'],
    401: [401, 'WORKFRONT_TOKEN_INVALID', 'Workfront rejected the token or it has expired.'],
    403: [403, 'WORKFRONT_PERMISSION_DENIED', 'Workfront denied access to this operation.'],
    404: [404, 'WORKFRONT_NOT_FOUND', 'The Workfront resource was not found.'],
    409: [409, 'WORKFRONT_CONFLICT', 'Workfront reported a resource conflict.'],
    429: [429, 'WORKFRONT_RATE_LIMITED', 'Workfront rate-limited the request.']
  }
  const [outer, code, message] = mappings[status] ?? [502, 'WORKFRONT_UNAVAILABLE', 'Workfront could not complete the operation.']
  const error = new ProxyError(outer, code, message, { upstreamStatus: status })
  if (status === 429 && typeof retryAfter === 'string') {
    let seconds
    if (/^\d{1,10}$/.test(retryAfter)) seconds = Number(retryAfter)
    else if (/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(retryAfter)) {
      const date = Date.parse(retryAfter)
      if (Number.isFinite(date)) seconds = Math.max(0, Math.ceil((date - Date.now()) / 1000))
    }
    if (Number.isSafeInteger(seconds) && seconds <= 86400) error.retryAfterSeconds = seconds
  }
  return error
}

function businessError (value, status) {
  const name = typeof value?.class === 'string' ? value.class.split('.').at(-1) : value?.code
  const mapped = {
    AccessDeniedException: 403, PermissionDeniedException: 403,
    AuthenticationException: 401, InvalidSessionException: 401,
    ObjectNotFoundException: 404, IllegalArgumentException: 400
  }
  const error = httpError(mapped[name] ?? 400)
  error.upstreamStatus = status
  return error
}

function object (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeData (data, input, status) {
  if (!object(data)) throw new ProxyError(502, 'WORKFRONT_RESPONSE_INVALID', 'Workfront returned an unrecognized JSON envelope.', { upstreamStatus: status })
  if (Object.hasOwn(data, 'error')) throw businessError(data.error, status)
  if (Object.hasOwn(data, 'data')) {
    const result = { data: data.data }
    const meta = {}
    for (const key of ['totalCount', 'count', '$$FIRST', '$$LIMIT']) {
      if (Object.hasOwn(data, key) && Number.isSafeInteger(data[key]) && data[key] >= 0) meta[key] = data[key]
    }
    if (Array.isArray(result.data) && result.data.some(item => object(item) && Object.hasOwn(item, 'error'))) {
      meta.partial = true
      result.data = result.data.map(item => object(item) && Object.hasOwn(item, 'error')
        ? { error: { code: businessError(item.error, status).code, message: 'Workfront rejected this bulk item.', retryable: false } }
        : item)
    }
    if (Object.keys(meta).length) result.meta = meta
    return result
  }
  // Workfront documents bare count/report results and bare single-object GETs.
  const last = input.segments.at(-1).toLowerCase()
  if ((last === 'count' && Object.keys(data).length === 1 && Number.isSafeInteger(data.count) && data.count >= 0) ||
      (last === 'report' && Object.values(data).every(object)) ||
      (input.method === 'GET' && input.segments.length === 2 && typeof data.ID === 'string' && data.ID === input.segments[1])) {
    return { data }
  }
  throw new ProxyError(502, 'WORKFRONT_RESPONSE_INVALID', 'Workfront returned an unrecognized JSON envelope.', { upstreamStatus: status })
}

function readOnly (input) {
  return input.method === 'GET' && ['search', 'count', 'report', 'metadata'].includes(input.segments.at(-1).toLowerCase()) &&
    ![...input.url.searchParams.keys()].some(key => key.toLowerCase() === 'action')
}

async function apiRequest (input, token, fetch, timeout, requestId) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeout)
  let status
  try {
    const headers = {
      Accept: 'application/json',
      ...(input.tokenType === 'Bearer' ? { Authorization: `Bearer ${token}` } : { SessionID: token })
    }
    if (input.body !== undefined) headers['Content-Type'] = 'application/x-www-form-urlencoded'
    const upstream = await fetch(input.url, {
      method: input.method, headers, body: input.body, signal: controller.signal,
      redirect: 'manual', credentials: 'omit'
    })
    status = upstream.status
    if (status >= 300 && status < 400) {
      await upstream.body?.cancel()
      throw new ProxyError(502, 'WORKFRONT_REDIRECT_REJECTED', 'Workfront redirects are not followed.', { upstreamStatus: status, reconciliationRequired: true })
    }
    if (status < 200 || status >= 300) {
      await upstream.body?.cancel()
      if ((status >= 500 || status === 408) && !readOnly(input)) throw uncertain(status)
      throw httpError(status, upstream.headers.get('retry-after'))
    }
    if (status === 204) {
      await upstream.body?.cancel()
      return { requestId, upstreamStatus: status, delivery: 'inline', data: null }
    }
    const type = upstream.headers.get('content-type') ?? ''
    if (!/^application\/(?:json|[a-z0-9.+-]+\+json)(?:\s*;|$)/i.test(type)) {
      await upstream.body?.cancel()
      throw new ProxyError(502, 'WORKFRONT_RESPONSE_INVALID', 'Workfront did not return JSON.', { upstreamStatus: status })
    }
    let text
    try {
      text = await readBody(upstream)
    } catch (error) {
      if (!(error instanceof ProxyError) || error.code !== 'UPSTREAM_RESPONSE_INVALID') throw error
      throw new ProxyError(502, 'RESPONSE_TOO_LARGE', 'The Workfront result exceeds 512 KiB. Request fewer fields or a smaller page; file delivery is not enabled.',
        { upstreamStatus: status, reconciliationRequired: !readOnly(input) })
    }
    if (!text.length) return { requestId, upstreamStatus: status, delivery: 'inline', data: null }
    const result = normalizeData(JSON.parse(text), input, status)
    return { requestId, upstreamStatus: status, delivery: 'inline', ...result }
  } catch (error) {
    if (error instanceof ProxyError) {
      if (error.code === 'WORKFRONT_RESPONSE_INVALID' && !readOnly(input)) throw uncertain(status)
      throw error
    }
    if (error instanceof SyntaxError || controller.signal.aborted || error instanceof TypeError || error?.code === 'ECONNRESET') {
      if (!readOnly(input)) throw uncertain(status)
      const code = error instanceof SyntaxError ? 'WORKFRONT_RESPONSE_INVALID' : controller.signal.aborted ? 'WORKFRONT_TIMEOUT' : 'WORKFRONT_UNAVAILABLE'
      const message = error instanceof SyntaxError ? 'Workfront returned malformed JSON.' : controller.signal.aborted ? 'The Workfront request timed out.' : 'The Workfront connection failed.'
      throw new ProxyError(code === 'WORKFRONT_TIMEOUT' ? 504 : 502, code, message, { upstreamStatus: status })
    }
    if (!readOnly(input)) throw uncertain(status)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

function redact (body, headers) {
  const secrets = [headers.authorization, headers.authorization?.replace(/^Bearer /i, ''), headers['x-workfront-access-token']]
    .filter(value => typeof value === 'string' && value.length)
  function clean (value) {
    if (typeof value === 'string') {
      for (const secret of secrets) value = value.split(secret).join('[REDACTED]')
      return value
    }
    if (Array.isArray(value)) return value.map(clean)
    if (object(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [clean(key), clean(item)]))
    return value
  }
  const result = { ...body }
  if (Object.hasOwn(body, 'data')) result.data = clean(body.data)
  if (Object.hasOwn(body, 'meta')) result.meta = clean(body.meta)
  return result
}

function createAction (config, dependencies = {}) {
  const fetch = dependencies.fetch ?? globalThis.fetch
  const validateIMS = dependencies.validateIMS ?? (headers => validateInvocation(headers, fetch))
  const logger = dependencies.logger ?? createLogger('workfront-proxy', { level: 'info' })
  return async params => {
    const requestId = randomUUID()
    const started = Date.now()
    const headers = headersOf(params)
    let input
    let result
    try {
      input = checkRequest(params, config)
      if (input === null) {
        result = response(200, { requestId }, headers.origin, config)
      } else {
        await validateIMS(headers)
        if (require('./versioning').OPERATIONS.includes(input.operation)) {
          const token = validateToken(headers['x-workfront-access-token'])
          const owner = await (dependencies.verifiedOwner ?? (headers => verifiedOwner(headers, config, fetch)))(headers)
          const uploads = dependencies.uploads ?? createUploadService(config, { fetch })
          const service = require('./versioning').createVersioningService(config, {
            fetch, owner, uploads, token, store: dependencies.versions,
            rest: async (method, path, query, body, timeout = config.timeout) => {
              const request = validateInput({ operation: 'apiRequest', tokenType: 'Bearer', method, path, query,
                ...(body ? { body } : {}) }, config, true)
              return (await apiRequest(request, token, fetch, timeout, requestId)).data
            }
          })
          result = response(200, { requestId, data: await service.handle(input) }, headers.origin, config)
        } else if (input.operation === 'getDeletionStatus') {
          const { deletionStatus } = require('../workfront-deletions/storage')
          const data = await deletionStatus(config, input.receipts, { store: dependencies.deletions, fetch })
          result = response(200, { requestId, data }, headers.origin, config)
        } else if (UPLOAD_OPERATIONS.includes(input.operation)) {
          const token = input.operation === 'finishUpload' ? validateToken(headers['x-workfront-access-token']) : undefined
          const owner = await (dependencies.verifiedOwner ?? (headers => verifiedOwner(headers, config, fetch)))(headers)
          const service = dependencies.uploads ?? createUploadService(config, { fetch })
          const upload = await service.handle(input, owner, token)
          result = response(upload.statusCode, { requestId, data: upload.data }, headers.origin, config)
        } else {
          const createsDocument = input.method === 'POST' && input.segments.length === 1 &&
            ['docu', 'document'].includes(input.segments[0].toLowerCase())
          const timeout = createsDocument ? DOCUMENT_CREATE_TIMEOUT_MS : config.timeout
          result = response(200, await apiRequest(input, validateToken(headers['x-workfront-access-token']), fetch, timeout, requestId), headers.origin, config)
        }
      }
    } catch (error) {
      const failure = error instanceof ProxyError ? error : new ProxyError(500, 'INTERNAL_ERROR', 'The Workfront proxy could not complete the request.')
      if (!(error instanceof ProxyError)) logger.error(JSON.stringify({ requestId, code: 'INTERNAL_ERROR' }))
      const body = { requestId, error: {
        code: failure.code, message: failure.message, retryable: failure.retryable,
        reconciliationRequired: failure.reconciliationRequired
      } }
      for (const key of ['upstreamStatus', 'retryAfterSeconds', 'jobId']) {
        if (failure[key] !== undefined) body.error[key] = failure[key]
      }
      result = response(failure.status, body, headers.origin, config)
    }
    result.body = redact(result.body, headers)
    if (Buffer.byteLength(JSON.stringify(result)) > 768 * 1024) {
      result = response(502, {
        requestId,
        error: {
          code: 'RESPONSE_TOO_LARGE',
          message: 'The normalized result exceeds the Runtime-safe delivery limit. Request fewer fields or a smaller page.',
          upstreamStatus: result.body.upstreamStatus,
          retryable: false,
          reconciliationRequired: Boolean(input && input.operation === 'apiRequest' && !readOnly(input))
        }
      }, headers.origin, config)
    }
    logger.info(JSON.stringify({
      requestId, operation: input?.operation ?? 'invalid', durationMs: Date.now() - started,
      status: result.statusCode, code: result.body.error?.code
    }))
    return result
  }
}

exports.main = params => createAction(require('./config.json'))(params)
exports.createAction = createAction
