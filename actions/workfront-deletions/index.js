const { createHash, randomUUID, timingSafeEqual } = require('node:crypto')
const createLogger = require('@adobe/aio-lib-core-logging')
const { ProxyError } = require('../approval-proxy/validation')
const { validateConfig } = require('../workfront-proxy/validation')
const { enabled, parseEvents } = require('./validation')
const { DeletionStore } = require('./storage')

const FIELDS = new Set(['__ow_method', '__ow_headers', '__ow_body', '__ow_path', '__ow_query', 'WORKFRONT_DELETE_WEBHOOK_TOKEN'])

function createWebhook (config, secret, dependencies = {}) {
  const logger = dependencies.logger ?? createLogger('workfront-delete-events', { level: 'info' })
  return async params => {
    const requestId = randomUUID()
    let result
    try {
      validateConfig(config)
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
      result = { statusCode: failure.status, body: { requestId, error: { code: failure.code, message: failure.message } } }
      if (!(error instanceof ProxyError)) logger.error(JSON.stringify({ requestId, code: failure.code }))
    }
    logger.info(JSON.stringify({ requestId, status: result.statusCode, code: result.body.error?.code }))
    return { ...result, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
  }
}

exports.main = params => createWebhook(require('./config.json'), params.WORKFRONT_DELETE_WEBHOOK_TOKEN)(params)
exports.createWebhook = createWebhook
