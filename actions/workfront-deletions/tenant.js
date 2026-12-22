const { createHash, timingSafeEqual } = require('node:crypto')
const { ProxyError } = require('../approval-proxy/validation')
const { TenantRegistry } = require('../tenant-registry')
const { TenantSubscriptionStore, receiverUrl } = require('../tenant-subscriptions')
const { assertRegisteredBinding } = require('../workfront-proxy/tenant-setup')
const { parseEvents } = require('./validation')

async function receiveTenantEvents (config, params, dependencies = {}) {
  const signal = dependencies.signal ?? AbortSignal.timeout(3500)
  const fields = ['__ow_method', '__ow_headers', '__ow_body', '__ow_path', '__ow_query', 'WORKFRONT_DELETE_WEBHOOK_TOKEN']
  const route = typeof params.__ow_path === 'string' && /^\/([a-f0-9]{64})\/(DOCU|DOCV)$/.exec(params.__ow_path)
  if (params.__ow_method?.toLowerCase() !== 'post') throw new ProxyError(405, 'METHOD_NOT_ALLOWED', 'Only POST notifications are accepted.')
  if (!route || params.__ow_query || Object.keys(params).some(key => !fields.includes(key))) {
    throw new ProxyError(400, 'INVALID_INPUT', 'A tenant-bound raw webhook route without query parameters is required.')
  }
  const headers = Object.fromEntries(Object.entries(params.__ow_headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]))
  const incoming = typeof headers.authorization === 'string' ? headers.authorization.replace(/^Bearer /i, '') : ''
  if (!/^[a-f0-9]{64}$/.test(incoming)) throw new ProxyError(401, 'WEBHOOK_AUTH_FAILED', 'The webhook authentication token is invalid.')
  if (typeof headers['content-type'] !== 'string' || !/^application\/json(?:\s*;.*)?$/i.test(headers['content-type'])) {
    throw new ProxyError(415, 'JSON_REQUIRED', 'Content-Type must be application/json.')
  }
  const files = dependencies.files ?? await require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } })
  signal.throwIfAborted()
  const subscriptions = new TenantSubscriptionStore(config, files, dependencies.fetch, signal)
  const current = await subscriptions.get(route[1])
  const type = route[2]
  if (!current || !timingSafeEqual(createHash('sha256').update(incoming).digest(),
    Buffer.from(current.data.subscriptions[type].tokenDigest, 'hex'))) {
    throw new ProxyError(401, 'WEBHOOK_AUTH_FAILED', 'The webhook authentication token is invalid.')
  }
  const record = current.data
  if (record.receiver !== receiverUrl(config)) {
    throw new ProxyError(503, 'TENANT_EVENT_BINDING_CHANGED', 'The tenant receiver binding requires administrator reconciliation.')
  }
  const registry = new TenantRegistry(config, files, dependencies.fetch)
  registry.signal = signal
  const fixed = require('../service-profile').fixed(config)
  if (fixed || dependencies.enforceInstallation) {
    await require('../fixed-installation').assertInstallation(config, { ...dependencies, files },
      { allowIncomplete: true, connection: record.connection })
  }
  let connection
  if (fixed) {
    require('../service-profile').assertFixedBinding(config, record.connection)
    connection = (await registry.connection(record.connection.organizationId, record.connection.connectionId)).data
    const claim = await registry.customer(connection.customerId)
    if (!claim || !registry.matches(connection, claim.data)) throw new ProxyError(403, 'TENANT_EVENT_BINDING_CHANGED', 'Notification binding changed.')
    assertRegisteredBinding({ ...connection, state: 'active' }, record.connection)
  } else {
    connection = await registry.findActiveConnection(record.connection.organizationId)
    assertRegisteredBinding(connection, record.connection)
  }
  if (!subscriptions.matches(connection, record.connection)) {
    throw new ProxyError(403, 'TENANT_EVENT_BINDING_CHANGED', 'The notification does not match the active connection identity.')
  }
  const subscription = record.subscriptions[type]
  const admittedIds = [...(subscription.phase === 'registered' ? [subscription.id] : []), ...(subscription.previousIds ?? [])]
  if (!admittedIds.length) {
    throw new ProxyError(503, 'SUBSCRIPTION_REGISTRATION_PENDING', 'Subscription registration has not yet been confirmed. Workfront should retry.')
  }
  const events = parseEvents(params.__ow_body, { deletions: { customerId: connection.customerId } }, Date.now(), {
    type, subscriptionIds: admittedIds
  })
  await require('../database/routing').withSelectedRepository(config, connection, {
    ...dependencies, files, registry, signal, storageFetch: dependencies.fetch
  }, repository => require('../database/events').admitEvents(repository, events, Date.now(), fixed))
  signal.throwIfAborted()
  return { accepted: events.length }
}

module.exports = { receiveTenantEvents }
