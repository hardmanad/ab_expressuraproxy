const { createHash } = require('node:crypto')
const { ProxyError, serviceMode } = require('../approval-proxy/validation')
const { TenantSubscriptionStore, receiverUrl } = require('../tenant-subscriptions')
const { TenantUploadStore } = require('../workfront-proxy/tenant-storage')

const hash = id => createHash('sha256').update(id.toLowerCase()).digest('hex')

async function tenantDeletionEvidence (config, context, receipts, dependencies = {}) {
  if (serviceMode(config) !== 'multiTenant') {
    throw new ProxyError(409, 'MULTITENANT_MODE_REQUIRED', 'Tenant deletion evidence requires a registered connection.')
  }
  const files = dependencies.store && dependencies.subscriptionStore ? undefined :
    dependencies.files ?? await require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } })
  const uploads = dependencies.store ?? new TenantUploadStore(config, context, files, dependencies.storageFetch ?? dependencies.fetch)
  const subscriptions = dependencies.subscriptionStore ??
    new TenantSubscriptionStore(config, files, dependencies.subscriptionFetch ?? dependencies.fetch)
  await subscriptions.assertActiveConnection(context)
  const route = subscriptions.route(context)
  const registration = await subscriptions.get(route)
  if (!registration || registration.data.receiver !== receiverUrl(config) ||
      ['tenantId', 'connectionId', 'organizationId', 'customerId', 'host'].some(key =>
        registration.data.connection[key] !== context[key])) {
    throw new ProxyError(503, 'TENANT_EVENT_BINDING_CHANGED',
      'Deletion evidence could not be bound to this registered connection. Saved links were kept.')
  }
  const now = Date.now()
  const inbox = await subscriptions.inbox(route)
  const events = inbox.data.events.filter(event => event.expiresAt > now)
  const match = (intent, event) => intent.phase === 'attached' &&
    event.seconds >= Math.floor(intent.attachmentAt / 1000) &&
    event.digest === hash(event.type === 'DOCU' ? intent.documentId : intent.documentVersionId)
  let ledger = (await uploads.read()).data
  let consumed = []
  if (events.some(event => ledger.intents.some(intent => match(intent, event)))) {
    consumed = await uploads.edit(data => {
      const matched = []
      for (const event of events) {
        let found = false
        for (const intent of data.intents) {
          if (!match(intent, event)) continue
          const kind = event.type === 'DOCU' ? 'document' : 'version'
          const previous = intent.deletionEvents?.[kind]
          if (!previous || previous.seconds < event.seconds ||
              (previous.seconds === event.seconds && previous.nano < event.nano)) {
            intent.deletionEvents ??= {}
            intent.deletionEvents[kind] = { seconds: event.seconds, nano: event.nano }
          }
          found = true
        }
        if (found) matched.push(event)
      }
      return matched
    }, { admission: true })
    ledger = (await uploads.read()).data
  }
  await subscriptions.recordEvents(route, null, [], now, consumed)
  const evidence = []
  for (const receipt of receipts) {
    const intent = ledger.intents.find(item => item.phase === 'attached' && item.owner === context.owner &&
      item.submissionId === receipt.submissionId && item.documentId.toLowerCase() === receipt.documentId.toLowerCase() &&
      item.documentVersionId.toLowerCase() === receipt.documentVersionId.toLowerCase())
    const event = intent?.deletionEvents?.document ?? intent?.deletionEvents?.version
    if (event) evidence.push({
      ...receipt, reason: intent.deletionEvents.document ? 'document' : 'version',
      eventTime: { epochSecond: event.seconds, nano: event.nano }
    })
  }
  return {
    tenantId: context.tenantId, connectionId: context.connectionId,
    imsOrgId: context.organizationId, workfrontHost: context.host,
    automaticCleanup: false, restorationStatus: 'unverified', evidence
  }
}

module.exports = { tenantDeletionEvidence }
