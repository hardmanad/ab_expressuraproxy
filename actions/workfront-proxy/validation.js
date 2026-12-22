const { ProxyError, MAX_REQUEST_BYTES, serviceMode } = require('../approval-proxy/validation')

const MAX_URI_BYTES = 8892
const ESM_API_VERSION = '22.0'
const UPLOAD_OPERATIONS = ['prepareUpload', 'refreshUpload', 'finishUpload', 'getUploadStatus', 'deleteUpload', 'uploadInline']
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

function validWorkerAttachment (value) {
  const id = item => typeof item === 'string' && /^[a-fA-F0-9]{32}$/.test(item)
  return object(value) && Object.keys(value).every(key => ['projectId', 'documentId', 'expectedVersionId'].includes(key)) &&
    id(value.projectId) && ((value.documentId === undefined && value.expectedVersionId === undefined) ||
      (id(value.documentId) && id(value.expectedVersionId)))
}

function validateIdentityConfig (config) {
  if (!/^[A-Fa-f0-9]{24}@AdobeOrg$/.test(config?.imsOrg ?? '') ||
      typeof config.ownerNamespace !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(config.ownerNamespace)) {
    throw new ProxyError(500, 'CONFIGURATION_ERROR', 'A configured IMS organization and stable ownership namespace are required.')
  }
}

function validateConfig (config) {
  serviceMode(config)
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
  if (config.serviceMode === 'singleTenant' && input.tokenType !== undefined && input.tokenType !== 'Bearer') {
    throw new ProxyError(400, 'UNSUPPORTED_OPERATION', 'Fixed installations support individual OAuth Bearer grants only.')
  }
  if (['setupFixed', 'connectFixed', 'getFixedSetupStatus', 'getFixedCleanup', 'startFixedCleanup', 'continueFixedCleanup'].includes(input.operation)) {
    if (serviceMode(config) !== 'singleTenant') invalid('Fixed installation operations require the self-hosted profile.')
    const fields = ['operation', ...(input.operation === 'startFixedCleanup' ? ['idempotencyKey']
      : input.operation === 'continueFixedCleanup' ? ['jobId'] : [])]
    if (Object.keys(input).length !== fields.length || Object.keys(input).some(key => !fields.includes(key)) ||
        (fields.includes('revision') && !/^[a-f0-9]{64}$/.test(input.revision ?? '')) ||
        (fields.includes('idempotencyKey') && !require('./storage').UUID.test(input.idempotencyKey ?? '')) ||
        (fields.includes('jobId') && !require('./storage').UUID.test(input.jobId ?? ''))) {
      invalid('Supply only the documented fixed operation and cleanup job fields; host and binding overrides are forbidden.')
    }
    return input
  }
  if (['getTenantDeletionContext', 'startTenantDeletion', 'continueTenantDeletion'].includes(input.operation)) {
    if (serviceMode(config) !== 'multiTenant') throw new ProxyError(409, 'MULTITENANT_MODE_REQUIRED', 'Organization deletion requires multiTenant mode.')
    const fields = ['operation', 'host', ...(input.operation === 'startTenantDeletion'
      ? ['imsOrgId', 'tenantId', 'connectionId', 'revision', 'idempotencyKey', 'confirmedHost', 'consent']
      : input.operation === 'continueTenantDeletion' ? ['imsOrgId', 'tenantId', 'connectionId', 'jobId', 'revision'] : [])]
    if (Object.keys(input).length !== fields.length || Object.keys(input).some(key => !fields.includes(key)) ||
        typeof input.host !== 'string' || !require('../tenant-registry').WORKFRONT_HOST.test(input.host) ||
        (input.operation !== 'getTenantDeletionContext' &&
          (typeof input.imsOrgId !== 'string' || !require('../tenant-registry').ORGANIZATION.test(input.imsOrgId) ||
            ['tenantId', 'connectionId'].some(key => typeof input[key] !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(input[key])) ||
            typeof input.revision !== 'string' || !/^[a-f0-9]{64}$/.test(input.revision))) ||
        (input.operation === 'startTenantDeletion' && (input.consent !== true || input.confirmedHost !== input.host ||
          typeof input.idempotencyKey !== 'string' || !require('./storage').UUID.test(input.idempotencyKey))) ||
        (input.operation === 'continueTenantDeletion' && (typeof input.jobId !== 'string' || !require('./storage').UUID.test(input.jobId)))) {
      invalid('Organization deletion requires only the exact documented host, immutable selection, revision and explicit confirmation fields.')
    }
    return input
  }
  if (['checkTenantSubscriptionHealth', 'repairTenantSubscriptions'].includes(input.operation)) {
    if (serviceMode(config) === 'singleTenant') {
      if (Object.keys(input).length !== 1) invalid('Fixed subscription management accepts only operation.')
      return input
    }
    if (serviceMode(config) !== 'multiTenant') throw new ProxyError(409, 'MULTITENANT_MODE_REQUIRED', 'Tenant subscription health requires multiTenant mode.')
    if (Object.keys(input).some(key => !['operation', 'host', 'tenantId', 'connectionId'].includes(key)) ||
        !require('../tenant-registry').WORKFRONT_HOST.test(input.host ?? '') ||
        ['tenantId', 'connectionId'].some(key => typeof input[key] !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(input[key]))) {
      invalid('Administrator health checks and repair require only a canonical host and exact tenantId and connectionId.')
    }
    return input
  }
  if (['listTenantOrganizations', 'checkTenantSetup', 'registerTenantConnection', 'connectTenantOrganization', 'connectTenant', 'provisionTenantSubscriptions'].includes(input.operation)) {
    if (serviceMode(config) !== 'multiTenant') {
      throw new ProxyError(409, 'MULTITENANT_MODE_REQUIRED', 'This deployment still uses singleTenant. The publisher must deploy the experimental multiTenant profile before organization setup checks.')
    }
    const needsHost = input.operation !== 'listTenantOrganizations'
    const allowed = needsHost ? ['operation', 'host'] : ['operation']
    if (Object.keys(input).some(key => !allowed.includes(key))) invalid('Tenant setup checks do not accept identities, credentials, customer IDs or control-plane overrides.')
    if (needsHost &&
        (typeof input.host !== 'string' || !require('../tenant-registry').WORKFRONT_HOST.test(input.host))) {
      invalid('Enter only a canonical hostname such as company.my.workfront.adobe.com or company.my.workfront.com, without a URL, port or path.')
    }
    return input
  }
  if (input.operation === 'diagnoseSignIn') {
    if (Object.keys(input).some(key => key !== 'operation')) invalid('Sign-in diagnostics accept only the operation field, not destinations or credentials.')
    return input
  }
  if (['inspectDocumentAssociation', 'reconnectDocumentAssociation'].includes(input.operation)) {
    if (serviceMode(config) !== 'multiTenant') invalid('Reconnection is available only for registered tenant connections.')
    return require('./reconnection').validate(input)
  }
  if (['getTenantContext', 'getTenantSubmissionContext', 'getTenantSubscriptionHealth', 'getTenantSubscriptionStatus'].includes(input.operation) && require('../service-profile').sharedEngine(config)) {
    const concurrency = ['getTenantContext', 'getTenantSubmissionContext'].includes(input.operation) && input.includeUploadConcurrency !== undefined
    const attachment = input.operation === 'getTenantSubmissionContext' && input.includeWorkerAttachment !== undefined
    const inline = input.operation === 'getTenantSubmissionContext' && input.includeInlineUpload !== undefined
    if (Object.keys(input).some(key => key !== 'operation' && !(concurrency && key === 'includeUploadConcurrency') &&
        !(attachment && key === 'includeWorkerAttachment') && !(inline && key === 'includeInlineUpload')) ||
        (concurrency && typeof input.includeUploadConcurrency !== 'boolean') ||
        (attachment && typeof input.includeWorkerAttachment !== 'boolean') ||
        (inline && typeof input.includeInlineUpload !== 'boolean')) {
      invalid('Tenant submission discovery accepts only the operation and optional boolean capability requests.')
    }
    return input
  }
  if (input.operation === 'getTenantDeletionEvidence' && require('../service-profile').sharedEngine(config)) {
    if (Object.keys(input).some(key => !['operation', 'receipts'].includes(key)) ||
        !Array.isArray(input.receipts) || !input.receipts.length || input.receipts.length > 20 ||
        input.receipts.some(item => !object(item) ||
          Object.keys(item).length !== 3 ||
          Object.keys(item).some(key => !['submissionId', 'documentId', 'documentVersionId'].includes(key)) ||
          !require('./storage').UUID.test(item.submissionId ?? '') ||
          !/^[a-fA-F0-9]{32}$/.test(item.documentId ?? '') || !/^[a-fA-F0-9]{32}$/.test(item.documentVersionId ?? ''))) {
      invalid('Deletion evidence requires 1 to 20 exact submission UUID and document/version ID triples.')
    }
    return input
  }
  if (input.operation === 'attachTenantDocument' && require('../service-profile').sharedEngine(config)) {
    if (Object.keys(input).some(key => !['operation', 'uploadId', 'projectId'].includes(key)) ||
        !require('./storage').UUID.test(input.uploadId ?? '') || !/^[a-fA-F0-9]{32}$/.test(input.projectId ?? '')) {
      invalid('Attachment requires only the tenant upload UUID and Workfront project ID.')
    }
    return input
  }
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
    }, { ...config, version: ESM_API_VERSION })
  }
  if (require('./versioning').OPERATIONS.includes(input.operation)) {
    return require('../service-profile').sharedEngine(config) && require('../tenant-readiness').enabled(config)
      ? require('./tenant-versioning').validateTenantInput(input)
      : require('./versioning').validate(input)
  }
  if (input.operation === 'getDeletionStatus') return require('../workfront-deletions/validation').validateLookup(input)
  if (input.operation === 'uploadInline' && !require('../service-profile').sharedEngine(config)) {
    throw new ProxyError(400, 'UNSUPPORTED_OPERATION', 'Inline uploads require the tenant-scoped submission service.')
  }
  if (UPLOAD_OPERATIONS.includes(input.operation)) {
    const allowed = {
      prepareUpload: ['operation', 'fileName', 'contentType', 'sizeBytes', 'submissionId',
        ...(require('../service-profile').sharedEngine(config) ? ['attachment'] : [])],
      refreshUpload: ['operation', 'uploadId'],
      finishUpload: ['operation', 'tokenType', 'uploadId', 'transferId'],
      getUploadStatus: ['operation', 'jobId'],
      deleteUpload: ['operation', 'uploadId'],
      uploadInline: ['operation', 'tokenType', 'fileName', 'contentType', 'sizeBytes', 'submissionId', 'attachment', 'contentBase64']
    }
    if (Object.keys(input).some(key => !allowed[input.operation].includes(key))) invalid('The operation contains unsupported control-plane fields.')
    const { settings } = require('./uploads')
    const limits = settings(config)
    const { UUID } = require('./storage')
    if (['prepareUpload', 'uploadInline'].includes(input.operation)) {
      if (input.attachment !== undefined && !validWorkerAttachment(input.attachment)) {
        invalid('Worker attachment requires an exact project ID and an optional matching document/version target.')
      }
      if (typeof input.fileName !== 'string' || !input.fileName.trim() || Buffer.byteLength(input.fileName) > 255 ||
          /[\u0000-\u001f\u007f"\\/]/.test(input.fileName) ||
          !limits.contentTypes.includes(input.contentType) || !Number.isSafeInteger(input.sizeBytes) ||
          input.sizeBytes < 1 || input.sizeBytes > limits.maxBytes || !UUID.test(input.submissionId ?? '')) {
        invalid('Upload metadata requires a safe filename, supported contentType, sizeBytes within the deployment limit and UUID submissionId.')
      }
      if (input.operation === 'uploadInline') {
        if (Buffer.byteLength(JSON.stringify(input)) > MAX_REQUEST_BYTES) {
          throw new ProxyError(413, 'REQUEST_TOO_LARGE', 'The complete inline JSON request exceeds 64 KiB.')
        }
        if (input.tokenType !== 'Bearer' || !validWorkerAttachment(input.attachment) ||
            typeof input.contentBase64 !== 'string' || !input.contentBase64.length ||
            input.contentBase64.length > Math.ceil(MAX_REQUEST_BYTES / 3) * 4 ||
            !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input.contentBase64)) {
          invalid('Inline uploads require an individual Bearer grant, attachment target and canonical base64 file bytes.')
        }
        const bytes = Buffer.from(input.contentBase64, 'base64')
        if (bytes.length !== input.sizeBytes || bytes.toString('base64') !== input.contentBase64) {
          invalid('Inline file bytes must be canonical base64 and match sizeBytes exactly.')
        }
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

module.exports = { ProxyError, UPLOAD_OPERATIONS, ESM_API_VERSION, validateConfig, validateIdentityConfig, parseBody, validateInput, validateToken, validWorkerAttachment }
