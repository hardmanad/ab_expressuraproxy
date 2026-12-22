const { ProxyError } = require('./approval-proxy/validation')
const { TYPES, assertProviderSubscription, receiverUrl } = require('./tenant-subscriptions')
const { EXECUTION_DRAIN_MS } = require('./tenant-deletion-storage')

async function remoteSubscriptionStep (config, registry, subscriptions, record, api, persist, now, noReplay = false) {
  const changed = () => new ProxyError(409, 'SUBSCRIPTION_CONFIGURATION_MISMATCH',
    'The exact managed subscription binding or cleanup inventory changed. No unrelated subscriptions were removed.')
  const registration = await subscriptions.get(subscriptions.route(record.connection))
  if (registration && (!registry.matches(registration.data.connection, record.connection) ||
      registration.data.offboarding?.jobId !== record.jobId || registration.data.claim)) throw changed()
  async function verifyUnconfigured () {
    for (const type of TYPES) {
      const callback = `${receiverUrl(config)}/${subscriptions.route(record.connection)}/${type}`
      if ((await api.find(callback)).length) throw changed()
    }
  }
  if (record.remote === null) {
    record.remote = { DOCU: [], DOCV: [] }
    if (registration) {
      for (const type of TYPES) {
        const item = registration.data.subscriptions[type]
        const discovered = await api.find(`${registration.data.receiver}/${registration.data.route}/${type}`)
        for (const provider of discovered) assertProviderSubscription(provider, registration.data, type, provider.id, true, true)
        const ids = [...new Set([item.id, ...(item.previousIds ?? []), ...discovered.map(provider => provider.id)].filter(Boolean))]
        if (ids.length > 64) throw new ProxyError(409, 'SUBSCRIPTION_SCAN_LIMIT', 'Managed subscription inventory exceeds the bounded recovery limit.')
        record.remote[type] = ids.map(id => ({ id, state: 'pending', attemptedAt: null }))
      }
    } else await verifyUnconfigured()
    return
  }
  for (const type of TYPES) {
    const item = record.remote[type].find(item => item.state !== 'removed')
    if (!item) continue
    let provider
    try { provider = await api.get(item.id) } catch (error) {
      if (error.upstreamStatus !== 404) throw error
      item.state = 'removed'
      return
    }
    if (!registration) throw changed()
    assertProviderSubscription(provider, registration.data, type, item.id, true, true)
    if (item.state === 'intent' && (noReplay || item.attemptedAt + EXECUTION_DRAIN_MS > now())) {
      record.blockers = ['SUBSCRIPTION_OUTCOME_UNKNOWN']
      return
    }
    item.state = 'intent'
    item.attemptedAt = now()
    await persist()
    await api.remove(item.id)
    try { await api.get(item.id) } catch (error) {
      if (error.upstreamStatus !== 404) throw error
      item.state = 'removed'
      return
    }
    record.blockers = ['SUBSCRIPTION_OUTCOME_UNKNOWN']
    return
  }
  if (registration) {
    for (const type of TYPES) {
      const remaining = await api.find(`${registration.data.receiver}/${registration.data.route}/${type}`)
      if (remaining.length) {
        for (const provider of remaining) assertProviderSubscription(provider, registration.data, type, provider.id, true, true)
        record.remote = null
        return
      }
    }
  } else await verifyUnconfigured()
  record.phase = 'fencing'
}

module.exports = { remoteSubscriptionStep }
