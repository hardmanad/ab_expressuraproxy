const { createHash, randomUUID, timingSafeEqual } = require('node:crypto')
const createLogger = require('@adobe/aio-lib-core-logging')
const { ProxyError } = require('../approval-proxy/validation')
const { validateConfig } = require('../workfront-proxy/validation')
const { enabled, parseEvents } = require('./validation')
const { DeletionStore } = require('./storage')
const { requireSingleTenant } = require('../tenancy')
const { serviceMode } = require('../approval-proxy/validation')
const { receiveTenantEvents } = require('./tenant')

const FIELDS = new Set(['__ow_method', '__ow_headers', '__ow_body', '__ow_path', '__ow_query', 'WORKFRONT_DELETE_WEBHOOK_TOKEN'])

function createWebhook (config, secret, dependencies = {}) {
  const logger = dependencies.logger ?? createLogger('workfront-delete-events', { level: 'debug' })
  return async params => {
    const requestId = randomUUID()
    let result
    try {
      validateConfig(config)
      if (require('../service-profile').sharedEngine(config)) {
        let timer
        const controller = new AbortController()
        const data = await Promise.race([
          receiveTenantEvents(config, params, { ...dependencies, signal: controller.signal }),
          new Promise((resolve, reject) => {
            timer = setTimeout(() => {
              const error = new ProxyError(503, 'DELETION_RECORDING_DEADLINE',
                'The notification was not acknowledged durable before its deadline. Workfront should retry.')
              controller.abort(error)
              reject(error)
            }, 3500)
          })
        ]).finally(() => clearTimeout(timer))
        result = { statusCode: 200, body: { requestId, data } }
        logger.info(JSON.stringify({ requestId, status: 200 }))
        return { ...result, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
      }
      requireSingleTenant(config, 'TENANT_EVENT_INGRESS_UNAVAILABLE', 'Per-connection authenticated durable event ingress is not configured.')
      if (!enabled(config) || typeof secret !== 'string' || !/^[a-f0-9]{64}$/i.test(secret)) {
        throw new ProxyError(503, 'DELETION_TRACKING_NOT_CONFIGURED', 'Configure the Workfront customer ID and a private 64-hex-character webhook token before registering subscriptions.')
      }
      const headers = Object.fromEntries(Object.entries(params.__ow_headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]))
      if (params.__ow_method?.toLowerCase() !== 'post') throw new ProxyError(405, 'METHOD_NOT_ALLOWED', 'Only POST notifications are accepted.')
      if (Object.keys(params).some(key => !FIELDS.has(key)) || params.__ow_path || params.__ow_query) {
        throw new ProxyError(400, 'INVALID_INPUT', 'Only the raw webhook interface is supported.')
      }
      const authorization = typeof headers.authorization === 'string' ? headers.authorization : ''
      const incoming = authorization.replace(/^Bearer /i, '')
      if (incoming.length > 256 || !timingSafeEqual(
        createHash('sha256').update(incoming).digest(), createHash('sha256').update(secret).digest()
      )) throw new ProxyError(401, 'WEBHOOK_AUTH_FAILED', 'The webhook authentication token is invalid.')
      if (typeof headers['content-type'] !== 'string' || !/^application\/json(?:\s*;.*)?$/i.test(headers['content-type'])) {
        throw new ProxyError(415, 'JSON_REQUIRED', 'Content-Type must be application/json.')
      }
      const events = parseEvents(params.__ow_body, config)
      const signal = AbortSignal.timeout(3500)
      const store = dependencies.store ?? new DeletionStore(config,
        await require('@adobe/aio-lib-files').init(), dependencies.fetch)
      await Promise.all(events.map(event => store.record(event, signal)))
      result = { statusCode: 200, body: { requestId, data: { accepted: events.length } } }
    } catch (error) {
      const failure = error instanceof ProxyError ? error :
        new ProxyError(503, 'DELETION_RECORDING_FAILED', 'The notification was not confirmed durable. Workfront should retry.')
      result = { statusCode: failure.status, body: { requestId, error: { code: failure.code, message: failure.message,
        retryable: failure.status >= 500 } } }
      if (!(error instanceof ProxyError)) logger.error(JSON.stringify({ requestId, code: failure.code }))
    }
    logger.info(JSON.stringify({ requestId, status: result.statusCode, code: result.body.error?.code }))
    return { ...result, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
  }
}

exports.main = params => {
  const config = require('./config.json')
  config.serviceMode ??= 'singleTenant'
  const { clean, databaseSession } = require('../database/routing').runtimeInputs(params, config)
  return createWebhook(config, clean.WORKFRONT_DELETE_WEBHOOK_TOKEN, { databaseSession, enforceInstallation: true })(clean)
}
exports.createWebhook = createWebhook
