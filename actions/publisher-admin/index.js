const { randomUUID } = require('node:crypto')
const createLogger = require('@adobe/aio-lib-core-logging')
const { ProxyError } = require('../approval-proxy/validation')
const { validateInvocation } = require('../approval-proxy/authentication')
const { verifiedSubject } = require('../workfront-proxy/identity')
const { validatePublisherConfiguration } = require('./configuration')
const { listCustomers, customerQuery } = require('./customers')
const { createOffboardingService } = require('../tenant-offboarding')
const { parseBody } = require('../workfront-proxy/validation')

const HEADERS = ['authorization', 'x-gw-ims-org-id']

function lifecycleInput (params, method) {
  const fields = Object.fromEntries(Object.entries(params).filter(([key]) => !key.startsWith('__ow_')))
  if (method === 'post') {
    if (params.__ow_query || (params.__ow_body !== undefined && Object.keys(fields).length)) {
      throw new ProxyError(400, 'INVALID_INPUT', 'Customer lifecycle changes require one unambiguous JSON body without query parameters.')
    }
    const body = params.__ow_body !== undefined ? parseBody(params.__ow_body) : fields
    if (Buffer.byteLength(JSON.stringify(body)) > 2048) throw new ProxyError(413, 'REQUEST_TOO_LARGE', 'Customer lifecycle input exceeds 2 KiB.')
    return body
  }
  if (params.__ow_query !== undefined) {
    if (typeof params.__ow_query !== 'string' || params.__ow_query.length > 2048) {
      throw new ProxyError(400, 'INVALID_INPUT', 'Offboarding status requires bounded query parameters.')
    }
    const query = new URLSearchParams(params.__ow_query)
    for (const [key, value] of query) {
      if (query.getAll(key).length !== 1 || (fields[key] !== undefined && fields[key] !== value)) {
        throw new ProxyError(400, 'INVALID_INPUT', 'Offboarding status parameters are ambiguous.')
      }
      fields[key] = value
    }
  }
  return fields
}

function createAction (config, dependencies = {}) {
  const fetch = dependencies.fetch ?? globalThis.fetch
  const validateIMS = dependencies.validateIMS ?? validateInvocation
  const logger = dependencies.logger ?? createLogger('expressuraproxy/publisher-admin', { level: 'debug' })
  const offboarding = dependencies.offboarding ?? createOffboardingService(config, dependencies)
  return async params => {
    const requestId = randomUUID()
    const incoming = params.__ow_headers
    const headers = incoming && typeof incoming === 'object' && !Array.isArray(incoming)
      ? Object.fromEntries(Object.entries(incoming).map(([key, value]) => [key.toLowerCase(), value])) : {}
    const origin = headers.origin
    // The secured Runtime sequence supplies CORS headers; adding another origin makes browsers reject the response.
    const responseHeaders = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Vary: 'Origin' }
    let statusCode = 200
    let body
    try {
      validatePublisherConfiguration(config)
      if (!config.enabled) throw new ProxyError(503, 'ADMIN_NOT_CONFIGURED', 'Publisher administration is disabled until its access policy is configured.')
      if (origin !== undefined && (typeof origin !== 'string' || !config.origins.includes(origin))) {
        throw new ProxyError(403, 'ORIGIN_NOT_ALLOWED', 'The caller origin is not allowed.')
      }
      const method = params.__ow_method?.toLowerCase()
      const path = params.__ow_path || '/access'
      const lifecycle = ['/offboarding', '/offboarding/reconcile', '/offboarding/sessions', '/offboarding/subscriptions'].includes(path)
      const disable = path === '/customers/disable'
      const enable = path === '/customers/enable'
      const mutation = lifecycle || disable || enable
      if (!['/access', '/identity', '/customers'].includes(path) && !mutation ||
          (!['/customers', '/offboarding'].includes(path) && (params.__ow_query || params.cursor !== undefined || params.limit !== undefined))) {
        throw new ProxyError(400, 'INVALID_INPUT', 'Only publisher access, self-identity, customer listing and documented lifecycle routes are supported.')
      }
      if (method === 'options') {
        const requested = headers['access-control-request-headers']
        const methods = mutation && path !== '/offboarding' ? ['POST'] : path === '/offboarding' ? ['GET', 'POST'] : ['GET']
        const allowedHeaders = mutation ? [...HEADERS, 'content-type'] : HEADERS
        if (!origin || !methods.includes(headers['access-control-request-method']?.toUpperCase()) ||
            (requested !== undefined && (typeof requested !== 'string' ||
              requested.split(',').some(value => !allowedHeaders.includes(value.trim().toLowerCase()))))) {
          throw new ProxyError(400, 'INVALID_PREFLIGHT', 'Preflight requires an approved origin, method and supported headers.')
        }
        body = { requestId, data: { preflight: true } }
      } else {
        if ((method !== 'get' && !(mutation && method === 'post')) || (mutation && path !== '/offboarding' && method !== 'post')) {
          throw new ProxyError(405, 'METHOD_NOT_ALLOWED', 'Only GET, OPTIONS and an explicit customer lifecycle POST are supported.')
        }
        if (typeof headers.authorization !== 'string' || headers.authorization.length > 8192 ||
            !/^Bearer [A-Za-z0-9._~+/-]+={0,2}$/i.test(headers.authorization) ||
            typeof headers['x-gw-ims-org-id'] !== 'string') {
          throw new ProxyError(401, 'INVOCATION_AUTH_REQUIRED', 'An Adobe IMS bearer token and organization are required.')
        }
        await validateIMS(headers, fetch)
        const subject = await verifiedSubject(headers, fetch)
        if (headers['x-gw-ims-org-id'] !== config.orgId) {
          throw new ProxyError(403, 'ADMIN_ACCESS_DENIED', 'Your Adobe account is not authorized for publisher administration in this organization.')
        }
        if (path === '/identity') {
          body = { requestId, data: { subject, orgId: config.orgId } }
        } else {
          const member = config.users.find(user => user.subject === subject)
          if (!member) throw new ProxyError(403, 'ADMIN_ACCESS_DENIED', 'Your Adobe account is not authorized for publisher administration in this organization.')
          if (!member.permissions.includes('customers:read')) {
            throw new ProxyError(403, 'ADMIN_PERMISSION_DENIED', 'Your Adobe account does not have customer read permission.')
          }
          if (mutation) {
            if (method === 'post' && !member.permissions.includes('customers:offboard')) {
              throw new ProxyError(403, 'ADMIN_PERMISSION_DENIED', 'Your Adobe account does not have customer lifecycle permission.')
            }
            if (method === 'post' && (typeof headers['content-type'] !== 'string' ||
                !/^application\/json(?:\s*;.*)?$/i.test(headers['content-type']))) {
              throw new ProxyError(415, 'JSON_REQUIRED', 'Content-Type must be application/json.')
            }
            const input = lifecycleInput(params, method)
            const operation = enable ? 'enable' : disable ? 'disable' : path === '/offboarding/subscriptions' ? 'drainSubscriptions' : path === '/offboarding/sessions' ? 'drainSessions'
              : path === '/offboarding/reconcile' ? 'reconcile' : method === 'post' ? 'start' : 'get'
            body = { requestId, data: await offboarding[operation](input) }
            if (lifecycle && method === 'post') statusCode = 202
          } else if (path === '/customers') {
            body = { requestId, data: await (dependencies.listCustomers ?? listCustomers)(config, customerQuery(params)) }
          } else body = {
            requestId,
            data: {
              authenticated: true, authorized: true, orgId: config.orgId,
              environment: config.environment, permissions: [...member.permissions],
              capabilities: { customerListing: true, customerDisabling: true, customerEnabling: true, offboarding: false }
            }
          }
        }
      }
    } catch (error) {
      if (error instanceof ProxyError) {
        statusCode = error.status
        body = { requestId, error: { code: error.code, message: error.message } }
      } else {
        statusCode = 500
        body = { requestId, error: { code: 'INTERNAL_ERROR', message: 'Publisher administration could not complete the request.' } }
      }
    }
    logger.info(JSON.stringify({ requestId, status: statusCode, code: body.error?.code }))
    return { statusCode, headers: responseHeaders, body }
  }
}

async function main (params) {
  const backend = require('../workfront-proxy/config.json')
  const { clean, databaseSession } = require('../database/routing').runtimeInputs(params, backend)
  return createAction(require('./config.json'), {
    offboarding: createOffboardingService(backend, { databaseSession })
  })(clean)
}

module.exports = { main, createAction }
