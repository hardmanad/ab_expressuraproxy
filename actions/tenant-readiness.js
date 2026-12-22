const { createHash } = require('node:crypto')
const { ProxyError, serviceMode } = require('./approval-proxy/validation')
const { TenantSubscriptionStore, receiverUrl, healthSnapshot, TYPES } = require('./tenant-subscriptions')
const { time } = require('./timing')

const POLICY = 'experimental-registration-v1'
const enabled = config => ['singleTenant', 'multiTenant'].includes(serviceMode(config)) && config.tenantSubmissions === POLICY
const blocked = () => new ProxyError(409, 'TENANT_SUBMISSION_NOT_READY',
  'Experimental submissions require both confirmed managed deletion registrations for this connection. Ask a Workfront administrator to complete subscription setup.')

async function tenantReadiness (config, context, dependencies = {}) {
  return time('tenant.readiness', () => checkReadiness(config, context, dependencies))
}

async function checkReadiness (config, context, dependencies) {
  if (!enabled(config)) throw blocked()
  const files = dependencies.subscriptionStore ? undefined : dependencies.subscriptionFiles ?? dependencies.files ?? dependencies.registryFiles ??
    await require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } })
  const store = dependencies.subscriptionStore ??
    new TenantSubscriptionStore(config, files, dependencies.subscriptionFetch ?? dependencies.storageFetch ?? dependencies.registryFetch)
  await store.assertActiveConnection(context)
  const saved = await store.get(store.route(context))
  const record = saved?.data
  const receiver = receiverUrl(config)
  if (!healthSnapshot(config, context, record).submissionAllowed) throw blocked()
  const registrationCheckedAt = Object.fromEntries(TYPES.map(type => [type, record.subscriptions[type].checkedAt]))
  const revision = createHash('sha256').update(JSON.stringify([
    POLICY, store.environment, context.tenantId, context.connectionId, context.organizationId,
    context.customerId, context.host, receiver, config.upload,
    TYPES.map(type => [type, record.subscriptions[type].id,
      record.subscriptions[type].tokenDigest])
  ])).digest('hex')
  return { revision, expiresAt: Date.now() + 60000, policy: POLICY, registrationCheckedAt }
}

module.exports = { POLICY, enabled, tenantReadiness }
