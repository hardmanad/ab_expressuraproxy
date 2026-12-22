const { randomUUID } = require('node:crypto')
const createLogger = require('@adobe/aio-lib-core-logging')
const { validateInvocation } = require('../approval-proxy/authentication')
const { readBody } = require('../approval-proxy/transport')
const { ProxyError, UPLOAD_OPERATIONS, validateConfig, parseBody, validateInput, validateToken } = require('./validation')
const { verifiedOwner } = require('./identity')
const { createUploadService } = require('./uploads')
const { serviceMode } = require('../approval-proxy/validation')
const { verifiedTenantPrincipal, tenantDescriptor, tenantToken, assertTenantOperation, findTenantConnection } = require('../tenancy')
const { diagnoseSignIn } = require('./diagnostics')
const { checkTenantSetup, verifyWorkfrontIdentity, assertRegisteredBinding, resolveWorkfrontTenant,
  registerWorkfrontConnection, provisionWorkfrontConnection } = require('./tenant-setup')
const { createTenantRegistry } = require('../tenant-registry')
const { createIndividualPrincipalVerifier } = require('../tenant-identity')
const { TenantSubscriptionStore, provisionSubscriptions, subscriptionHealth, healthNeedsAttention } = require('../tenant-subscriptions')
const { time, withTimingContext, setTimingContext } = require('../timing')
const { withStorageCapabilityCache } = require('./storage')

const ALLOWED_HEADERS = ['content-type', 'authorization', 'x-gw-ims-org-id', 'x-workfront-access-token']
const PLATFORM_FIELDS = new Set(['__ow_method', '__ow_headers', '__ow_body', '__ow_path', '__ow_query', 'OAUTH_TOKEN_ENCRYPTION_KEY'])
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
  if (typeof headers['content-type'] !== 'string' || !/^application\/json(?:\s*;.*)?$/i.test(headers['content-type'])) {
    checkOrganization(headers, config)
    throw new ProxyError(415, 'JSON_REQUIRED', 'Content-Type must be application/json.')
  }
  let body
  try {
    body = parseBody(params.__ow_body)
  } catch (error) {
    if (!(error instanceof ProxyError)) throw error
    // Preserve organization-error precedence for malformed ordinary requests.
    checkOrganization(headers, config)
    throw error
  }
  if (!['setupFixed', 'connectFixed', 'getFixedSetupStatus', 'getFixedCleanup', 'startFixedCleanup', 'continueFixedCleanup', 'diagnoseSignIn', 'listTenantOrganizations', 'checkTenantSetup', 'registerTenantConnection', 'connectTenantOrganization', 'connectTenant', 'provisionTenantSubscriptions', 'checkTenantSubscriptionHealth', 'repairTenantSubscriptions',
    'getTenantDeletionContext', 'startTenantDeletion', 'continueTenantDeletion'].includes(body.operation)) checkOrganization(headers, config)
  return validateInput(body, config)
}

function checkOrganization (headers, config) {
  if (serviceMode(config) === 'multiTenant' &&
      (typeof headers['x-gw-ims-org-id'] !== 'string' || !/^[a-fA-F0-9]{24}@AdobeOrg$/.test(headers['x-gw-ims-org-id']))) {
    throw new ProxyError(401, 'INVOCATION_AUTH_REQUIRED', 'An Adobe IMS organization is required.')
  }
  if (serviceMode(config) === 'singleTenant' && headers['x-gw-ims-org-id'] !== config.imsOrg) {
    throw new ProxyError(403, 'INVOCATION_PERMISSION_DENIED', 'The configured IMS organization is required.')
  }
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
    422: [422, 'WORKFRONT_INVALID_REQUEST', 'Workfront could not process the request parameters.'],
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
  return input.method === 'GET' && (['search', 'count', 'report', 'metadata'].includes(input.segments.at(-1).toLowerCase()) ||
    (input.segments.length === 1 && input.segments[0] === 'session') ||
    (input.segments.length === 2 && (/^[a-fA-F0-9]{32}$/.test(input.segments[1]) ||
      (input.segments[0].toLowerCase() === 'cust' && input.segments[1] === 'currentCustomer')))) &&
    ![...input.url.searchParams.keys()].some(key => key.toLowerCase() === 'action')
}

async function apiRequest (input, token, fetch, timeout, requestId) {
  return time('workfront.rest', () => performApiRequest(input, token, fetch, timeout, requestId),
    { method: input.method, resource: input.segments[0] })
}

async function performApiRequest (input, token, fetch, timeout, requestId) {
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
      throw new ProxyError(502, 'WORKFRONT_REDIRECT_REJECTED', 'Workfront redirects are not followed.', { upstreamStatus: status, reconciliationRequired: !readOnly(input) })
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
    if (error instanceof SyntaxError || controller.signal.aborted || error instanceof TypeError ||
        ['ECONNRESET', 'ENOTFOUND'].includes(error?.code)) {
      if (!readOnly(input)) throw uncertain(status)
      if (!controller.signal.aborted && (error.code === 'ENOTFOUND' || error.cause?.code === 'ENOTFOUND')) {
        throw new ProxyError(502, 'WORKFRONT_HOST_NOT_FOUND',
          'The Workfront hostname could not be resolved. Check your customer subdomain for spelling errors and sign in again.',
          { upstreamStatus: status })
      }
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

function createIdentityServices (headers, config, fetch, requestId) {
    let individual
    let workfrontSession
    return {
      fetch,
      get session () { return workfrontSession },
      verifyIndividual: async () => {
        if (individual) return individual
        const verify = createIndividualPrincipalVerifier(config, fetch)
        if (!verify) throw new ProxyError(503, 'TENANT_SERVICES_UNAVAILABLE', 'Individual Adobe identity verification is not configured.')
        individual = await verify(headers)
        return individual
      },
      readCurrentCustomer: async host => {
        const request = validateInput({
          operation: 'apiRequest', tokenType: 'Bearer', method: 'GET',
          path: 'cust/currentCustomer', query: { fields: 'imsOrgID' }
        }, { ...config, host, version: '21.0' })
        request.url.pathname = '/attask/api/unsupported/cust/currentCustomer'
        return (await apiRequest(request, validateToken(headers.authorization.replace(/^Bearer /i, '')),
          fetch, Math.min(config.timeout, 5000), requestId)).data
      },
      readWorkfrontSession: async host => {
        // Session routes remain forbidden in caller-controlled REST requests.
        const request = {
          method: 'GET', tokenType: 'Bearer', segments: ['session'],
          url: new URL(`https://${host}/attask/api/v21.0/session`)
        }
        workfrontSession = (await apiRequest(request, validateToken(headers.authorization.replace(/^Bearer /i, '')),
          fetch, Math.min(config.timeout, 5000), requestId)).data
        return workfrontSession
      }
    }
}

function createAction (config, dependencies = {}) {
  const fetch = dependencies.fetch ?? globalThis.fetch
  const validateIMS = dependencies.validateIMS ?? (headers => validateInvocation(headers, fetch))
  const logger = dependencies.logger ?? createLogger('workfront-proxy', { level: 'debug' })
  return params => withStorageCapabilityCache(() => withTimingContext({ action: 'workfront-proxy' }, () => time('action.total', async () => {
    const requestId = randomUUID()
    setTimingContext({ requestId })
    const started = Date.now()
    const headers = headersOf(params)
    const setupServices = createIdentityServices(headers, config, fetch, requestId)
    let input
    let result
    try {
      input = await time('request.validate', () => checkRequest(params, config))
      setTimingContext({ requestId, ...input })
      if (input && dependencies.enforceInstallation && serviceMode(config) === 'multiTenant') {
        await require('../fixed-installation').assertInstallation(config, dependencies)
      }
      if (input === null) {
        result = response(200, { requestId }, headers.origin, config)
      } else if (require('../service-profile').fixed(config) &&
          ['setupFixed', 'connectFixed', 'getFixedSetupStatus', 'getFixedCleanup', 'startFixedCleanup', 'continueFixedCleanup'].includes(input.operation)) {
        const installation = require('../fixed-installation')
        await installation.assertInstallation(config, dependencies, { allowIncomplete: true })
        if (headers['x-gw-ims-org-id'] !== undefined && headers['x-gw-ims-org-id'] !== config.imsOrg) {
          throw new ProxyError(403, 'FIXED_BINDING_MISMATCH', 'The selected organization does not match this installation.')
        }
        const binding = await verifyWorkfrontIdentity(headers, config.host, config, setupServices,
          input.operation === 'setupFixed' || input.operation.endsWith('Cleanup'))
        require('../service-profile').assertFixedBinding(config, binding)
        let data
        if (input.operation === 'getFixedSetupStatus') {
          const { saved } = await installation.assertInstallation(config, dependencies, { allowIncomplete: true })
          data = { serviceMode: 'singleTenant', workfrontHost: config.host, imsOrgId: config.imsOrg,
            ready: saved?.data.state === 'ready', isAdmin: binding.isAdmin }
        } else if (input.operation.endsWith('Cleanup')) {
          data = await require('../fixed-installation-cleanup').execute(config, binding, input,
            setupServices.session?.sessionID, { ...dependencies, fetch })
        } else {
          if (input.operation === 'connectFixed') await installation.assertInstallation(config, dependencies)
          const connection = input.operation === 'setupFixed'
            ? await installation.setupFixed(config, binding, setupServices.session?.sessionID,
              dependencies.subscriptionKey ?? params.OAUTH_TOKEN_ENCRYPTION_KEY, { ...dependencies, fetch })
            : await findTenantConnection(binding.organizationId, config, dependencies)
          assertRegisteredBinding(connection, binding)
          await installation.assertInstallation(config, dependencies, { connection })
          await require('../database/routing').withSelectedRepository(config, connection, dependencies, () => {})
          data = { serviceMode: 'singleTenant', registered: true, ...tenantDescriptor(connection) }
        }
        result = response(200, { requestId, data }, headers.origin, config)
      } else if (['getTenantDeletionContext', 'startTenantDeletion', 'continueTenantDeletion'].includes(input.operation)) {
        const destructive = input.operation !== 'getTenantDeletionContext'
        const binding = await verifyWorkfrontIdentity(headers, input.host, config, setupServices, destructive)
        if (destructive && input.imsOrgId !== binding.organizationId) {
          throw new ProxyError(403, 'TENANT_CONNECTION_MISMATCH', 'The selected organization does not match the freshly verified Workfront customer.')
        }
        const registry = dependencies.tenantRegistry ?? dependencies.registry ?? await createTenantRegistry(config, {
          files: dependencies.registryFiles, fetch: dependencies.registryFetch
        })
        const service = require('../tenant-deletion').createTenantDeletionService(config, registry, { ...dependencies, fetch })
        let data
        if (!destructive) data = await service.context(binding, setupServices.session.isAdmin)
        else {
          const key = dependencies.deletionKey ?? params.OAUTH_TOKEN_ENCRYPTION_KEY
          require('../tenant-deletion-storage').deletionKey(key)
          if (input.operation === 'startTenantDeletion') {
            const started = await service.start(binding, input)
            data = await service.schedule(binding, {
              tenantId: started.tenantId, connectionId: started.connectionId,
              jobId: started.deletion.job.jobId, revision: started.revision
            }, setupServices.session.sessionID, key)
          } else data = await service.schedule(binding, input, setupServices.session.sessionID, key)
        }
        result = response(200, { requestId, data }, headers.origin, config)
      } else if (input.operation === 'listTenantOrganizations') {
        const principal = await verifiedTenantPrincipal(headers, config, dependencies)
        result = response(200, { requestId, data: {
          verificationOnly: true, serviceMode: 'multiTenant',
          organizations: principal.organizationIds.map(organizationId => ({ organizationId }))
        } }, headers.origin, config)
      } else if (input.operation === 'checkTenantSetup') {
        const data = await checkTenantSetup(headers, input.host, config, setupServices)
        result = response(200, { requestId, data }, headers.origin, config)
      } else if (['provisionTenantSubscriptions', 'checkTenantSubscriptionHealth', 'repairTenantSubscriptions'].includes(input.operation)) {
        const fixed = serviceMode(config) === 'singleTenant'
        if (fixed) await require('../fixed-installation').assertInstallation(config, dependencies)
        const binding = await verifyWorkfrontIdentity(headers, fixed ? config.host : input.host, config, setupServices, true)
        if (fixed) require('../service-profile').assertFixedBinding(config, binding)
        const connection = await findTenantConnection(binding.organizationId, config, dependencies)
        assertRegisteredBinding(connection, binding)
        if (!fixed && input.operation !== 'provisionTenantSubscriptions' &&
            (input.tenantId !== connection.tenantId || input.connectionId !== connection.connectionId)) {
          throw new ProxyError(409, 'TENANT_CONNECTION_CHANGED', 'The administrator operation does not match the current tenant connection. Refresh the connected account.')
        }
        const data = await provisionWorkfrontConnection(config, connection, setupServices.session?.sessionID,
          dependencies.subscriptionKey ?? params.OAUTH_TOKEN_ENCRYPTION_KEY, { ...dependencies, fetch },
          input.operation === 'checkTenantSubscriptionHealth' ? 'check' : input.operation === 'repairTenantSubscriptions' ? 'repair' : 'provision')
        result = response(200, { requestId, data }, headers.origin, config)
      } else if (['registerTenantConnection', 'connectTenantOrganization', 'connectTenant'].includes(input.operation)) {
        const registering = input.operation !== 'connectTenant'
        const binding = await verifyWorkfrontIdentity(headers, input.host, config, setupServices, registering)
        let connection
        if (registering) {
          connection = await registerWorkfrontConnection(config, binding, dependencies)
        } else {
          connection = await findTenantConnection(binding.organizationId, config, dependencies)
        }
        assertRegisteredBinding(connection, binding)
        if (input.operation === 'connectTenantOrganization') {
          await provisionWorkfrontConnection(config, connection, setupServices.session?.sessionID,
            dependencies.subscriptionKey ?? params.OAUTH_TOKEN_ENCRYPTION_KEY, { ...dependencies, fetch })
        }
        result = response(200, { requestId, data: {
          serviceMode: 'multiTenant', registered: true, ...tenantDescriptor({
            ...connection, organizationId: binding.organizationId
          })
        } }, headers.origin, config)
      } else if (input.operation === 'diagnoseSignIn') {
        const data = await diagnoseSignIn(headers, config, {
          ...dependencies, fetch, validateIMS,
          readWorkfront: async host => {
            const request = validateInput({
              operation: 'apiRequest', tokenType: 'Bearer', method: 'GET', path: 'PROJ/search',
              query: { fields: 'ID', $$LIMIT: 1, $$FIRST: 0 }
            }, { ...config, host })
            const data = (await apiRequest(request, validateToken(headers.authorization.replace(/^Bearer /i, '')),
              fetch, Math.min(config.timeout, 5000), requestId)).data
            if (!Array.isArray(data) || data.some(item => !object(item) || typeof item.ID !== 'string' || !item.ID)) {
              throw new ProxyError(502, 'WORKFRONT_RESPONSE_INVALID', 'Workfront returned an invalid project-query result.')
            }
          }
        })
        logger.info(JSON.stringify({
          requestId, operation: 'diagnoseSignIn', adobeIdentity: data.adobeIdentity.status,
          organizationAccess: data.organizationAccess.status, workfrontAccess: data.workfrontAccess.status
        }))
        result = response(200, { requestId, data }, headers.origin, config)
      } else if (require('../service-profile').sharedEngine(config)) {
        if (serviceMode(config) === 'singleTenant') {
          await require('../fixed-installation').assertInstallation(config, dependencies)
          tenantToken(headers)
          if (require('./reconnection').OPERATIONS.includes(input.operation)) {
            throw new ProxyError(403, 'PUBLISHER_OPERATION_NOT_ALLOWED', 'Organization reconnection is not supported by fixed installations.')
          }
        }
        const roleAware = ['getTenantSubscriptionStatus', 'getTenantSubscriptionHealth'].includes(input.operation)
        const context = await resolveWorkfrontTenant(headers, config, dependencies, setupServices, roleAware)
        if (input.operation === 'getTenantContext') {
          const limits = input.includeUploadConcurrency ? require('./uploads').settings(config) : undefined
          result = response(200, { requestId, data: {
            ...tenantDescriptor(context),
            ...(limits ? { upload: { concurrency: {
              perUser: limits.maxConcurrentPerUser, perTenant: limits.maxConcurrentPerTenant
            } } } : {})
          } }, headers.origin, config)
        } else if (roleAware) {
          const isAdmin = setupServices.session?.isAdmin
          if (typeof isAdmin !== 'boolean') {
            throw new ProxyError(502, 'WORKFRONT_SETUP_RESPONSE_INVALID', 'Workfront did not return an authoritative authenticated session role.')
          }
          if (input.operation === 'getTenantSubscriptionHealth' && !isAdmin) {
            throw new ProxyError(403, 'WORKFRONT_ADMIN_REQUIRED', 'A Workfront system administrator is required to read subscription health.')
          }
          if (input.operation === 'getTenantSubscriptionStatus') {
            const files = dependencies.subscriptionStore ? undefined : dependencies.subscriptionFiles ?? dependencies.files ?? dependencies.registryFiles ??
              await require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } })
            const store = dependencies.subscriptionStore ??
              new TenantSubscriptionStore(config, files, dependencies.subscriptionFetch ?? dependencies.storageFetch ?? dependencies.registryFetch)
            let health
            if (isAdmin) {
              try {
                health = await provisionSubscriptions(config, context.connection, setupServices.session.sessionID, {
                  store, fetch, minCheckIntervalMs: 60000
                }, 'check')
              } catch (error) {
                if (!(error instanceof ProxyError) ||
                    !['TENANT_SUBSCRIPTIONS_BUSY', 'TENANT_REGISTRY_BUSY'].includes(error.code)) throw error
              }
            }
            health ??= await subscriptionHealth(config, context, { subscriptionStore: store })
            const data = {
              tenantId: context.tenantId, connectionId: context.connectionId,
              imsOrgId: context.organizationId, workfrontHost: context.host,
              isAdmin, submissionAllowed: health.submissionAllowed,
              ...(isAdmin && healthNeedsAttention(health) ? { health } : {})
            }
            result = response(200, { requestId, data }, headers.origin, config)
          } else {
            const data = await subscriptionHealth(config, context, dependencies)
            result = response(200, { requestId, data }, headers.origin, config)
          }
        } else if (input.operation === 'getTenantDeletionEvidence') {
          const data = await require('../database/routing').withSelectedStore(config, context, dependencies, store =>
            require('../database/events').deletionEvidence(store.repository, context, input.receipts))
          result = response(200, { requestId, data }, headers.origin, config)
        } else if (input.operation === 'getTenantSubmissionContext') {
          const readiness = await require('../tenant-readiness').tenantReadiness(config, context, dependencies)
          const limits = require('./uploads').settings(config)
          result = response(200, { requestId, data: {
            ...tenantDescriptor(context), submission: {
              allowed: true, policy: readiness.policy, registrationCheckedAt: readiness.registrationCheckedAt
            }, upload: { maxBytes: limits.maxBytes, contentTypes: limits.contentTypes,
              ...(input.includeWorkerAttachment ? { workerAttachment: true } : {}),
              ...(input.includeInlineUpload ? { inlineMaxRequestBytes: require('../approval-proxy/validation').MAX_REQUEST_BYTES } : {}),
              ...(input.includeUploadConcurrency ? { concurrency: {
                perUser: limits.maxConcurrentPerUser, perTenant: limits.maxConcurrentPerTenant
              } } : {})
            }
          } }, headers.origin, config)
        } else if (require('./reconnection').OPERATIONS.includes(input.operation) ||
            (require('./versioning').OPERATIONS.includes(input.operation) && require('../tenant-readiness').enabled(config))) {
          const token = tenantToken(headers)
          const tenantConfig = { ...config, host: context.host, imsOrg: context.organizationId }
          const versionResult = await require('../database/routing').withSelectedUploads(config, context, { ...dependencies, fetch }, async uploads => {
            const versioningDependencies = {
              fetch, token, uploads,
              rest: async (method, path, query, body, timeout = config.timeout, version = config.version) => {
                const request = validateInput({ operation: 'apiRequest', tokenType: 'Bearer', method, path, query,
                  ...(body ? { body } : {}) }, { ...tenantConfig, version }, true)
                return (await apiRequest(request, token, fetch, timeout, requestId)).data
              }
            }
            if (require('./reconnection').OPERATIONS.includes(input.operation)) {
              return require('./reconnection').reconnect(config, context, input, versioningDependencies)
            }
            return require('./tenant-versioning').createTenantVersioningService(config, context, versioningDependencies).handle(input)
          })
          result = response(200, { requestId, data: {
            tenantId: context.tenantId, connectionId: context.connectionId,
            imsOrgId: context.organizationId, workfrontHost: context.host, result: versionResult
          } }, headers.origin, config)
        } else if ([...UPLOAD_OPERATIONS, 'attachTenantDocument'].includes(input.operation)) {
          const initialReadiness = !dependencies.tenantUploads && !['getUploadStatus', 'deleteUpload'].includes(input.operation)
            ? await require('../database/routing').submissionReadiness(config, context, dependencies) : undefined
          if (!['getUploadStatus', 'deleteUpload'].includes(input.operation) && !require('../tenant-readiness').enabled(config)) {
            assertTenantOperation(input, 'workfront')
          }
          result = await require('../database/routing').withSelectedUploads(config, context, {
            ...dependencies, fetch, ...(initialReadiness ? { initialReadiness } : {})
          }, async service => {
            if (input.operation === 'attachTenantDocument') {
              const attached = await service.attachDocument({ uploadId: input.uploadId, projectId: input.projectId }, tenantToken(headers))
              return response(200, { requestId, data: {
                ID: attached.documentId, currentVersionID: attached.documentVersionId
              } }, headers.origin, config)
            } else {
              const upload = await service.handle(input, context.owner,
                ['finishUpload', 'uploadInline'].includes(input.operation) ? tenantToken(headers) : undefined)
              return response(upload.statusCode, { requestId, data: upload.data }, headers.origin, config)
            }
          })
        } else {
          const tenantConfig = { ...config, host: context.host, imsOrg: context.organizationId }
          input = validateInput(parseBody(params.__ow_body), tenantConfig)
          assertTenantOperation(input, 'workfront')
          result = response(200, await apiRequest(input, tenantToken(headers), fetch, tenantConfig.timeout, requestId), headers.origin, config)
        }
      } else {
        await validateIMS(headers)
        if (require('./versioning').OPERATIONS.includes(input.operation)) {
          const token = validateToken(headers['x-workfront-access-token'])
          const owner = await (dependencies.verifiedOwner ?? (headers => verifiedOwner(headers, config, fetch)))(headers)
          const uploads = dependencies.uploads ?? createUploadService(config, { fetch })
          const service = require('./versioning').createVersioningService(config, {
            fetch, owner, uploads, token, store: dependencies.versions,
            rest: async (method, path, query, body, timeout = config.timeout, version = config.version) => {
              const request = validateInput({ operation: 'apiRequest', tokenType: 'Bearer', method, path, query,
                ...(body ? { body } : {}) }, { ...config, version }, true)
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
      const body = { requestId, error: {
        code: failure.code, message: failure.message, retryable: failure.retryable,
        reconciliationRequired: failure.reconciliationRequired
      } }
      for (const key of ['upstreamStatus', 'retryAfterSeconds', 'jobId', 'setupStage', 'subscriptionChecks']) {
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
    const log = JSON.stringify({
      event: result.body.error ? 'request.failed' : 'request.completed', action: 'workfront-proxy',
      activationId: process.env.__OW_ACTIVATION_ID,
      requestId, operation: input?.operation ?? 'invalid', durationMs: Date.now() - started,
      status: result.statusCode, code: result.body.error?.code, upstreamStatus: result.body.error?.upstreamStatus,
      setupStage: result.body.error?.setupStage, subscriptionChecks: result.body.error?.subscriptionChecks
    })
    if (result.body.error) logger.error(log)
    else logger.info(log)
    return result
  })))
}

exports.main = params => {
  const config = require('./config.json')
  config.serviceMode ??= 'singleTenant'
  const { clean, databaseSession } = require('../database/routing').runtimeInputs(params, config)
  return createAction(config, { databaseSession, enforceInstallation: true })(clean)
}
exports.createAction = createAction
exports.createIdentityServices = createIdentityServices
exports.apiRequest = apiRequest
