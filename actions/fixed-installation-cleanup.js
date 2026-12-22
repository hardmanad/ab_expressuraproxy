const { ProxyError } = require('./approval-proxy/validation')
const { randomUUID } = require('node:crypto')
const { assertInstallation, hash } = require('./fixed-installation')
const { assertFixedBinding, fixed } = require('./service-profile')
const { createTenantRegistry, connectionRevision } = require('./tenant-registry')
const { createOffboardingService } = require('./tenant-offboarding')
const { TenantSubscriptionStore, createSubscriptionApi } = require('./tenant-subscriptions')
const { EXECUTION_DRAIN_MS } = require('./tenant-deletion-storage')

const changed = () => new ProxyError(409, 'FIXED_CLEANUP_CHANGED', 'Cleanup identity or revision changed. Refresh and continue the same job.')

async function execute (config, binding, input, sessionId, dependencies = {}) {
  if (!fixed(config) || binding.isAdmin !== true) throw new ProxyError(403, 'WORKFRONT_ADMIN_REQUIRED', 'A current Workfront system administrator must authorize subscription cleanup.')
  assertFixedBinding(config, binding)
  const { store } = await assertInstallation(config, dependencies, { allowIncomplete: true })
  let saved = await store.read()
  if (!saved?.data.connectionId || saved.data.customerId !== binding.customerId) {
    throw new ProxyError(409, 'FIXED_SETUP_REQUIRED', 'There is no established fixed connection to clean up.')
  }
  const registry = dependencies.registry ?? dependencies.tenantRegistry ?? await createTenantRegistry(config, {
    files: store.files, fetch: dependencies.registryFetch
  })
  const deps = { ...dependencies, registry, registryFiles: store.files, files: store.files }
  const lifecycle = createOffboardingService(config, deps)
  const subscriptions = dependencies.subscriptionStore ?? new TenantSubscriptionStore(config, store.files, dependencies.storageFetch ?? dependencies.registryFetch)
  const now = dependencies.now ?? Date.now
  async function current () {
    const selected = await registry.connection(config.imsOrg, saved.data.connectionId)
    if (selected.data.customerId !== binding.customerId || selected.data.host !== config.host ||
        selected.data.tenantId !== saved.data.tenantId) throw changed()
    return selected
  }
  const revision = () => hash([saved.data, saved.etag])
  function response () {
    const job = saved.data.cleanup
    const complete = saved.data.state === 'subscriptionsRemoved'
    return { serviceMode: 'singleTenant', workfrontHost: config.host, imsOrgId: config.imsOrg,
      jobId: job?.jobId ?? null, phase: complete ? 'completed' : job?.phase === 'removing_remote_subscriptions' ? 'removing'
        : job ? 'draining' : 'idle', blockers: job?.blockers ?? [], subscriptionsRemoved: complete }
  }
  async function persist (data) {
    await store.put(data, saved.etag)
    saved = await store.read()
  }
  if (input.operation === 'getFixedCleanup') return response()
  if (input.operation === 'startFixedCleanup') {
    if (saved.data.cleanup) {
      if (saved.data.cleanup.requestKeyHash !== hash(input.idempotencyKey)) throw changed()
      return response()
    }
    const selected = await current()
    const selectionRevision = connectionRevision(selected, await registry.customer(binding.customerId))
    // The installation fence is durable before registry fencing or any remote mutation.
    await persist({ ...saved.data, state: 'uninstalling', cleanup: {
      jobId: randomUUID(), requestKey: input.idempotencyKey, requestKeyHash: hash(input.idempotencyKey), selectionRevision: revision(),
      registryRevision: selectionRevision, createdAt: now(), phase: 'draining_work', blockers: [], remote: null
    } })
  } else if (input.operation !== 'continueFixedCleanup' || input.jobId !== saved.data.cleanup?.jobId) throw changed()
  if (saved.data.state === 'subscriptionsRemoved') return response()
  const job = saved.data.cleanup
  let selected = await current()
  const target = { imsOrgId: config.imsOrg, tenantId: selected.data.tenantId, connectionId: selected.data.connectionId }
  if (!selected.data.offboarding) {
    await lifecycle.start({ ...target, revision: job.registryRevision, idempotencyKey: job.requestKey })
    selected = await current()
  }
  if (job.registryJobId && selected.data.offboarding.jobId !== job.registryJobId) throw changed()
  job.registryJobId = selected.data.offboarding.jobId
  await persist({ ...saved.data, cleanup: job })
  async function step (operation) {
    selected = await current()
    return lifecycle[operation]({ ...target, jobId: job.registryJobId,
      revision: connectionRevision(selected, await registry.customer(binding.customerId)) })
  }
  job.blockers = []
  if (job.phase === 'draining_work') {
    selected = await current()
    if (selected.data.sessionWriters?.length || selected.data.subscriptionWriters?.length ||
        selected.data.metadataWriters?.length) job.blockers = ['WRITERS_PENDING']
    else if (selected.data.offboarding.sessionDrain?.state !== 'scanned') await step('drainSessions')
    else if (!['fenced', 'not_configured'].includes(selected.data.offboarding.subscriptionDrain?.state)) await step('drainSubscriptions')
    else {
      const assessment = await step('reconcile')
      job.blockers = assessment.drain.blockers.filter(code =>
        !['REMOTE_CLEANUP_AUTHORIZATION_REQUIRED', 'RETENTION_POLICY_REQUIRED'].includes(code))
      if (job.createdAt + EXECUTION_DRAIN_MS > now()) job.blockers.push('EXECUTIONS_DRAINING')
      if (!job.blockers.length) job.phase = 'removing_remote_subscriptions'
    }
  } else if (job.phase === 'removing_remote_subscriptions') {
    if (typeof sessionId !== 'string' || !sessionId) throw new ProxyError(401, 'WORKFRONT_ADMIN_REQUIRED', 'Fresh individual Workfront authorization is required for each removal continuation.')
    const record = { ...job, jobId: job.registryJobId, connection: selected.data }
    const api = dependencies.subscriptionApi ?? createSubscriptionApi(config.host, sessionId,
      dependencies.fetch ?? globalThis.fetch, config.timeout, AbortSignal.timeout(6000))
    try {
      await require('./managed-subscription-cleanup').remoteSubscriptionStep(config, registry, subscriptions,
        record, api, async () => persist({ ...saved.data, cleanup: { ...job, remote: record.remote } }), now, true)
      job.remote = record.remote
      job.blockers = record.blockers
      if (record.phase === 'fencing') {
        const assessment = await step('reconcile')
        job.blockers = assessment.drain.blockers.filter(code =>
          !['REMOTE_CLEANUP_AUTHORIZATION_REQUIRED', 'RETENTION_POLICY_REQUIRED'].includes(code))
        if (!job.blockers.length) {
          job.phase = 'completed'
          await persist({ ...saved.data, cleanup: job, state: 'subscriptionsRemoved' })
          return response()
        }
      }
    } catch (error) {
      if (!(error instanceof ProxyError)) throw error
      job.remote = record.remote
      job.blockers = [error.code]
    }
  }
  await persist({ ...saved.data, cleanup: job })
  return response()
}

module.exports = { execute }
