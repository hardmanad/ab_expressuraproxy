const { ProxyError, MAX_REQUEST_BYTES } = require('../approval-proxy/validation')

const MAX_URI_BYTES = 8892
const UPLOAD_OPERATIONS = ['prepareUpload', 'refreshUpload', 'finishUpload', 'getUploadStatus', 'deleteUpload']
const BLOCKED_PARAMETERS = new Set([
  'apikey', 'sessionid', 'username', 'password', 'cookie', 'authorization',
  'access_token', 'refresh_token', 'method', 'umethod'
])

function invalid (message) {
  throw new ProxyError(400, 'INVALID_INPUT', message)
}

function object (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateIdentityConfig (config) {
  if (!/^[A-Fa-f0-9]{24}@AdobeOrg$/.test(config?.imsOrg ?? '') ||
      typeof config.ownerNamespace !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(config.ownerNamespace)) {
    throw new ProxyError(500, 'CONFIGURATION_ERROR', 'A configured IMS organization and stable ownership namespace are required.')
  }
}

function validateConfig (config) {
  validateIdentityConfig(config)
  if (!config || typeof config.host !== 'string' || config.host.length > 253 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i.test(config.host) ||
      config.host.split('.').some(label => label.length > 63) ||
      typeof config.version !== 'string' || !/^[1-9]\d{0,2}\.0$/.test(config.version) ||
      !Number.isInteger(config.timeout) || config.timeout < 100 || config.timeout > 8000) {
    throw new ProxyError(500, 'CONFIGURATION_ERROR', 'The Workfront proxy requires a DNS host, API version, IMS organization and timeout from 100 to 8000 ms.')
  }
  if (!Array.isArray(config.origins) || config.origins.length === 0 || config.origins.some(origin => {
    if (typeof origin !== 'string' || origin.includes('*')) return true
    try {
      const url = new URL(origin)
      return url.protocol !== 'https:' || url.origin !== origin || Boolean(url.username || url.password)
    } catch {
      return true
    }
  })) {
    throw new ProxyError(500, 'CONFIGURATION_ERROR', 'Workfront proxy origins must be complete, exact HTTPS origins without wildcards.')
  }
}

function parseBody (encoded) {
  if (typeof encoded !== 'string') invalid('A raw JSON body is required.')
  if (encoded.length > Math.ceil(MAX_REQUEST_BYTES / 3) * 4) {
    throw new ProxyError(413, 'REQUEST_TOO_LARGE', 'The JSON request body exceeds 64 KiB.')
  }
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    invalid('The Runtime body must be base64-encoded JSON.')
  }
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length > MAX_REQUEST_BYTES) throw new ProxyError(413, 'REQUEST_TOO_LARGE', 'The JSON request body exceeds 64 KiB.')
  try {
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (!object(body)) invalid('The JSON body must be an object.')
    return body
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof TypeError)) throw error
    invalid('The request must contain valid UTF-8 JSON.')
  }
}

function safeRoute (segment) {
  const name = segment.toLowerCase().replace(/[-_]/g, '')
  if (['batch', 'batchrequest', 'batchrequests', 'requests'].includes(name)) {
    throw new ProxyError(400, 'UNSUPPORTED_OPERATION', 'Nested request transports are not supported.')
  }
  if (/^(?:login|logout|internal|unsupported|oauth\d*|token|tokens|accessToken|refreshToken|apiKey|apiKeys|session|sessions|sessionID|credentials?|password|authentication|authorization|attask|api|unifiedapprovalsconnector|v\d+(?:\.\d+)?)$/i.test(name) ||
      /(?:oauth|apikey|accesstoken|refreshtoken|sessionid|credential)/i.test(name) ||
      /^(?:get|set|create|update|delete|reset|generate|revoke|refresh|change)(?:token|session|password)$/i.test(name)) {
    throw new ProxyError(400, 'UNSAFE_DESTINATION', 'Credential, internal and alternate API routes are not supported.')
  }
  if (['upload', 'download', 'downloadfile'].includes(name)) {
    throw new ProxyError(400, 'UNSUPPORTED_OPERATION', 'Binary upload and download transports are not enabled.')
  }
}

function pathSegments (path) {
  if (typeof path !== 'string' || !path.length || path.length > 2048) invalid('path must be a relative resource path of at most 2048 characters.')
  const segments = path.split('/')
  if (segments.length > 16 || segments.some(segment => !/^[A-Za-z0-9_-]+(?:,[A-Za-z0-9_-]+)*$/.test(segment) || segment.length > 256)) {
    throw new ProxyError(400, 'UNSAFE_DESTINATION', 'Use decoded resource path segments without URLs, escapes, traversal or separators.')
  }
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(segments[0])) {
    throw new ProxyError(400, 'UNSAFE_DESTINATION', 'The first path segment must be a resource name or ObjCode.')
  }
  segments.forEach(segment => segment.split(',').forEach(safeRoute))
  return segments
}

function parameters (value, label) {
  if (value === undefined) return new URLSearchParams()
  if (!object(value)) invalid(`${label} must be an object of decoded parameter names and values.`)
  const result = new URLSearchParams()
  const seen = new Set()
  for (const [key, item] of Object.entries(value)) {
    const lower = key.toLowerCase()
    if (!key.length || key.length > 256 || /[\u0000-\u001f\u007f]/.test(key) ||
        lower.startsWith('__ow_') || BLOCKED_PARAMETERS.has(lower)) {
      invalid('Credential, platform and HTTP override parameters are not allowed.')
    }
    if (['requests', 'batch', 'batchrequests'].includes(lower)) {
      throw new ProxyError(400, 'UNSUPPORTED_OPERATION', 'Nested request transports are not supported.')
    }
    if (seen.has(lower)) invalid('Parameter names must be unique ignoring case.')
    seen.add(lower)
    if (item === null || (!['string', 'number', 'boolean'].includes(typeof item) && !object(item) && !Array.isArray(item)) ||
        (typeof item === 'number' && !Number.isFinite(item))) {
      invalid('Parameter values must be strings, finite numbers, booleans or JSON objects/arrays.')
    }
    if (lower === '$$limit' || lower === '$$first') {
      const number = typeof item === 'string' && /^\d+$/.test(item) ? Number(item) : item
      if (!Number.isSafeInteger(number) || number < 0 || (lower === '$$limit' && number > 2000)) {
        invalid('Pagination requires nonnegative integers and $$LIMIT at most 2000.')
      }
    }
    if (lower === 'updates') {
      let updates = item
      if (typeof item === 'string') {
        try {
          updates = JSON.parse(item)
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error
          invalid('updates must contain valid JSON.')
        }
      }
      if (Array.isArray(updates) && updates.length > 100) invalid('Bulk creates/updates are limited to 100 objects.')
    }
    if (lower === 'action') {
      if (typeof item !== 'string' || !/^[A-Za-z0-9_-]+$/.test(item)) invalid('action must be a decoded business-action name.')
      safeRoute(item)
    }
    result.append(key, typeof item === 'object' ? JSON.stringify(item) : String(item))
  }
  return result
}

function validateInput (input, config, internal = false) {
  if (input.operation === 'searchEsmProjects') {
    if (Object.keys(input).some(key => !['operation', 'tokenType', 'query'].includes(key))) {
      invalid('The project search contains unsupported control-plane fields.')
    }
    if (typeof input.query !== 'string' || input.query.trim().length < 2 || input.query.trim().length > 256) {
      invalid('Project search requires between 2 and 256 characters.')
    }
    return validateInput({
      operation: 'apiRequest', tokenType: input.tokenType, method: 'GET', path: 'PROJ/search',
      query: {
        name: input.query.trim(), name_Mod: 'cicontains', name_Sort: 'asc',
        esmID_Mod: 'notnull', fields: 'ID,name', $$LIMIT: 20, $$FIRST: 0
      }
    }, { ...config, version: '22.0' })
  }
  if (require('./versioning').OPERATIONS.includes(input.operation)) return require('./versioning').validate(input)
  if (input.operation === 'getDeletionStatus') return require('../workfront-deletions/validation').validateLookup(input)
  if (UPLOAD_OPERATIONS.includes(input.operation)) {
    const allowed = {
      prepareUpload: ['operation', 'fileName', 'contentType', 'sizeBytes', 'submissionId'],
      refreshUpload: ['operation', 'uploadId'],
      finishUpload: ['operation', 'tokenType', 'uploadId', 'transferId'],
      getUploadStatus: ['operation', 'jobId'],
      deleteUpload: ['operation', 'uploadId']
    }
    if (Object.keys(input).some(key => !allowed[input.operation].includes(key))) invalid('The operation contains unsupported control-plane fields.')
    const { settings } = require('./uploads')
    const limits = settings(config)
    const { UUID } = require('./storage')
    if (input.operation === 'prepareUpload') {
      if (typeof input.fileName !== 'string' || !input.fileName.trim() || Buffer.byteLength(input.fileName) > 255 ||
          /[\u0000-\u001f\u007f"\\/]/.test(input.fileName) ||
          !limits.contentTypes.includes(input.contentType) || !Number.isSafeInteger(input.sizeBytes) ||
          input.sizeBytes < 1 || input.sizeBytes > limits.maxBytes || !UUID.test(input.submissionId ?? '')) {
        invalid('Upload metadata requires a safe filename, supported contentType, sizeBytes within the deployment limit and UUID submissionId.')
      }
    } else if (!UUID.test((input.operation === 'getUploadStatus' ? input.jobId : input.uploadId) ?? '')) {
      invalid('The upload or job identifier must be a UUID.')
    }
    if (input.operation === 'finishUpload' && (!UUID.test(input.transferId ?? '') || !['Bearer', 'sessionID'].includes(input.tokenType))) {
      invalid('finishUpload requires UUID transferId and explicit Bearer/sessionID tokenType.')
    }
    return input
  }
  if (input.operation !== 'apiRequest') throw new ProxyError(400, 'UNSUPPORTED_OPERATION', 'Use apiRequest for public Workfront REST operations.')
  if (Object.keys(input).some(key => !['operation', 'tokenType', 'method', 'path', 'query', 'body'].includes(key))) {
    invalid('The request contains unsupported control-plane fields.')
  }
  if (!['Bearer', 'sessionID'].includes(input.tokenType)) invalid('tokenType must be explicitly Bearer or sessionID.')
  if (!['GET', 'POST', 'PUT', 'DELETE'].includes(input.method)) invalid('method must be GET, POST, PUT or DELETE.')
  if (input.method === 'GET' && Object.hasOwn(input, 'body')) invalid('GET requests cannot carry a body.')
  const segments = pathSegments(input.path)
  if (!internal && input.method !== 'GET' && ['docv', 'documentversion'].includes(segments[0].toLowerCase())) {
    throw new ProxyError(400, 'GUARDED_VERSION_REQUIRED', 'Use the guarded version operation to modify document versions.')
  }
  const query = parameters(input.query, 'query')
  const body = parameters(input.body, 'body')
  const names = new Set([...query.keys()].map(key => key.toLowerCase()))
  if ([...body.keys()].some(key => names.has(key.toLowerCase()))) invalid('query and body must not contain conflicting parameters.')
  const base = new URL(`https://${config.host}/attask/api/v${config.version}/`)
  const url = new URL(segments.map(encodeURIComponent).join('/'), base)
  url.search = query.toString()
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) {
    throw new ProxyError(400, 'UNSAFE_DESTINATION', 'The destination must remain within the configured REST API.')
  }
  if (Buffer.byteLength(url.pathname + url.search, 'utf8') > MAX_URI_BYTES) {
    throw new ProxyError(400, 'URI_TOO_LONG', 'The encoded request URI exceeds Workfront\'s 8892-byte CDN limit. Use a parameter body where supported.')
  }
  return { operation: input.operation, method: input.method, tokenType: input.tokenType, url, body: input.body === undefined ? undefined : body.toString(), segments }
}

function validateToken (token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+={0,2}$/.test(token) || token.length > 8192) {
    throw new ProxyError(401, 'WORKFRONT_TOKEN_REQUIRED', 'X-Workfront-Access-Token must contain a raw Workfront token, without a Bearer prefix.')
  }
  return token
}

module.exports = { ProxyError, UPLOAD_OPERATIONS, validateConfig, validateIdentityConfig, parseBody, validateInput, validateToken }
