const { randomUUID } = require('node:crypto')
const { ProxyError } = require('./approval-proxy/validation')
const { connectionRevision } = require('./tenant-registry')
const { createOffboardingService } = require('./tenant-offboarding')
const { TenantSubscriptionStore, createSubscriptionApi, assertProviderSubscription, receiverUrl, TYPES } = require('./tenant-subscriptions')
const { TenantUploadStore, scopeOf } = require('./workfront-proxy/tenant-storage')
const { drainSessionPage } = require('./oauth-session/drain')
const { selection, withSelectedRepository } = require('./database/routing')
const { eraseDatabasePage, KINDS } = require('./database/erasure')
const {
  DeletionStore, eraseFile, receiptBinding, hash, RETENTION_DAYS, EXECUTION_DRAIN_MS,
  REMOVAL_WINDOW_MS, sealDeletionGrant
} = require('./tenant-deletion-storage')

const changed = () => new ProxyError(409, 'OFFBOARDING_SELECTION_CHANGED', 'The exact connection or deletion revision changed. Refresh before explicitly continuing.')
const mismatch = () => new ProxyError(403, 'TENANT_CONNECTION_MISMATCH', 'The verified Workfront customer does not match this registered connection.')
function deletionWaitUntil (record, connection) {
  const executionStartedAt = record.phase === 'fencing'
    ? connection?.offboarding?.erasureFencedAt : connection?.offboarding?.createdAt
  return Math.max(record.lease ? record.lease.startedAt + EXECUTION_DRAIN_MS : 0,
    record.blockers?.includes('EXECUTIONS_DRAINING') && executionStartedAt ? executionStartedAt + EXECUTION_DRAIN_MS : 0)
}
const summary = (record, now, connection) => {
  const waitUntil = deletionWaitUntil(record, connection)
  let message = 'Cleanup progress is saved. Continue this same request with fresh administrator authorization to process the next batch.'
  if (record.phase === 'draining_work' && !record.blockers.length) {
    message = `Checking existing activity. Session records checked: ${connection.offboarding.sessionDrain?.scanned ?? 0}. Continue removal to process the next batch; no new deletion confirmation is needed.`
  }
  if (record.phase === 'removing_remote_subscriptions' && record.remote) {
    const items = [...record.remote.DOCU, ...record.remote.DOCV]
    message = `Managed subscriptions removed: ${items.filter(item => item.state === 'removed').length} of ${items.length}. Continue removal to process the next batch.`
  }
  if (record.blockers?.length) {
    message = 'Removal is blocked by the outstanding work listed below. Resolve it, refresh status and explicitly continue the same request.'
  }
  if (record.blockers?.length === 1 && record.blockers[0] === 'EXECUTIONS_DRAINING' && waitUntil <= now) {
    message = 'The execution safety wait has ended. Continue removal to process the next batch.'
  }
  if (waitUntil > now) {
    message = `Removal is waiting for earlier executions to drain until ${new Date(waitUntil).toISOString()} (12-minute safety window). Repeated sign-ins do not shorten this wait. Refresh removal status after that time, then continue the same request.`
  } else if (record.phase === 'completed') {
    message = 'Publisher-held integration data and verified managed subscriptions were removed. Customer documents, approvals and assets were not deleted.'
  }
  if (record.automation) {
    message = record.automation.removeBy > now
      ? "Your organization's add-on account has been deleted. Its stored integration data is scheduled for removal within 24 hours. You can close the add-on; no further sign-in or confirmation is needed."
      : "Your organization's add-on account remains deleted. Data removal is delayed and requires publisher attention. You do not need to sign in or confirm again."
  }
  return {
    jobId: record.jobId, status: record.phase === 'completed' ? 'complete'
      : record.blockers.length || record.lease ? 'blocked' : 'running',
    phase: record.phase, blockers: record.lease ? [...new Set([...record.blockers, 'CONTINUATION_IN_PROGRESS'])] : record.blockers ?? [],
    retryAllowed: record.phase !== 'completed' && waitUntil <= now,
    message,
    ...(record.automation ? { automatic: true, removeBy: new Date(record.automation.removeBy).toISOString() } : {})
  }
}

function createTenantDeletionService (config, registry, dependencies = {}) {
  const journal = new DeletionStore(registry)
  const files = dependencies.files ?? dependencies.registryFiles ?? registry.transport.files
  const storageFetch = dependencies.storageFetch ?? dependencies.registryFetch ?? registry.transport.fetch
  const deps = { ...dependencies, registry, files, registryFiles: files, registryFetch: storageFetch, storageFetch }
  const lifecycle = createOffboardingService(config, deps)
  const subscriptions = new TenantSubscriptionStore(config, files, storageFetch)
  const now = dependencies.now ?? Date.now

  async function selected (binding) {
    const current = await registry.organization(binding.organizationId)
    let saved = await journal.read(binding.organizationId)
    if (saved?.data.phase === 'completed' && saved.data.expiresAt <= now()) {
      await eraseFile(registry, journal.key(binding.organizationId), saved.etag)
      saved = null
    }
    if (current) {
      if (current.data.environment !== registry.environment ||
          ['organizationId', 'customerId', 'host'].some(key => current.data[key] !== binding[key])) throw mismatch()
      const claim = await registry.customer(binding.customerId)
      if ((!claim || !registry.matches(current.data, claim.data)) && saved?.data.phase !== 'finalizing') throw mismatch()
      if (saved && saved.data.phase !== 'completed' &&
          (!registry.matches(current.data, saved.data.connection) || current.data.offboarding?.jobId !== saved.data.jobId)) throw changed()
      return { current, saved, claim }
    }
    if (!saved) throw new ProxyError(409, 'TENANT_NOT_CONFIGURED', 'No registered connection or retained completion receipt exists for this verified customer.')
    if (saved.data.phase === 'completed') {
      if (saved.data.bindingDigest !== receiptBinding(registry.environment, binding) || saved.data.host !== binding.host) throw mismatch()
    } else if (saved.data.phase !== 'finalizing' ||
        ['organizationId', 'customerId', 'host'].some(key => saved.data.connection[key] !== binding[key])) throw mismatch()
    return { current: null, saved, claim: null }
  }

  function revision ({ current, saved, claim }) {
    const base = current ? connectionRevision(current, claim) : ''
    return saved && saved.data.phase !== 'completed' ? hash(JSON.stringify([base, saved.etag])) : base
  }

  async function context (binding, admin) {
    const selectedState = await selected(binding)
    const { current, saved } = selectedState
    if (current && current.data.state !== 'suspended') return { disabled: false }
    const base = { disabled: true, systemAdmin: admin, workfrontHost: binding.host, imsOrgId: binding.organizationId }
    if (!admin) return base
    if (!current && saved.data.phase === 'completed') {
      return { ...base, removed: true, reconnectAllowed: true,
        deletion: { supported: true, consentRequired: false, job: summary(saved.data, now()), retentionDays: RETENTION_DAYS } }
    }
    const connection = current?.data ?? saved.data.connection
    const job = saved?.data.phase !== 'completed' ? saved?.data : null
    return { ...base, tenantId: connection.tenantId, connectionId: connection.connectionId,
      revision: revision(selectedState),
      deletion: { supported: true, consentRequired: !job, job: job ? summary(job, now(), current?.data) : current?.data.offboarding ? {
        jobId: current.data.offboarding.jobId, status: 'blocked', phase: 'draining_work',
        blockers: [], retryAllowed: true,
        message: 'A prior offboarding job exists. Confirm deletion and retention consent to continue this same job.'
      } : null, retentionDays: RETENTION_DAYS } }
  }

  const target = current => ({
    imsOrgId: current.data.organizationId, tenantId: current.data.tenantId, connectionId: current.data.connectionId,
    jobId: current.data.offboarding.jobId
  })
  async function lifecycleStep (current, operation) {
    return lifecycle[operation]({ ...target(current),
      revision: connectionRevision(current, await registry.customer(current.data.customerId)) })
  }
  async function reread (connection) { return registry.connection(connection.organizationId, connection.connectionId) }

  async function start (binding, input) {
    let state = await selected(binding)
    if (!state.current || state.current.data.state !== 'suspended') {
      throw new ProxyError(409, 'TENANT_DELETION_DISABLED_REQUIRED', 'Only a publisher-disabled organization can start deletion.')
    }
    const connection = state.current.data
    if (input.tenantId !== connection.tenantId || input.connectionId !== connection.connectionId ||
        input.confirmedHost !== connection.host || input.consent !== true) throw changed()
    if (state.saved && state.saved.data.phase !== 'completed') {
      if (state.saved.data.requestKeyHash !== hash(input.idempotencyKey) ||
          state.saved.data.selectionRevision !== input.revision) throw changed()
      await require('./database/offboarding').fenceDatabase(config, connection, deps, state.saved.data.jobId)
      return context(binding, true)
    }
    const originalRetry = connection.offboarding?.requestKeyHash === hash(input.idempotencyKey) &&
      connection.offboarding.selectionRevision === input.revision
    if (revision(state) !== input.revision && !originalRetry) throw changed()
    if (!connection.offboarding) {
      await lifecycle.start({
        imsOrgId: binding.organizationId, tenantId: connection.tenantId, connectionId: connection.connectionId,
        revision: input.revision, idempotencyKey: input.idempotencyKey
      })
    } else {
      await require('./database/offboarding').fenceDatabase(config, connection, deps, connection.offboarding.jobId)
    }
    state = await selected(binding)
    await journal.save({
      version: 1, environment: registry.environment, organizationId: binding.organizationId,
      connection: scopeOf(config, state.current.data), jobId: state.current.data.offboarding.jobId,
      requestKeyHash: hash(input.idempotencyKey), selectionRevision: input.revision, consentedAt: now(),
      phase: 'draining_work', blockers: [], lease: null, remote: null, sessionErase: null, storage: null, databaseKind: 0
    }, state.saved?.etag)
    return context(binding, true)
  }

  async function drain (record) {
    let current = await reread(record.connection)
    if (current.data.sessionWriters?.length) return ['SESSION_WRITERS_PENDING']
    if (current.data.subscriptionWriters?.length) return ['SUBSCRIPTION_WRITERS_PENDING']
    if (current.data.metadataWriters?.length) return ['METADATA_WRITERS_PENDING']
    if (current.data.offboarding.sessionDrain?.state !== 'scanned') {
      await lifecycleStep(current, 'drainSessions')
      return []
    }
    if (!['fenced', 'not_configured'].includes(current.data.offboarding.subscriptionDrain?.state)) {
      const result = await lifecycleStep(current, 'drainSubscriptions')
      return result.subscriptions.state === 'operation_pending' ? ['SUBSCRIPTION_OPERATION_PENDING'] : []
    }
    const assessed = await lifecycleStep(current, 'reconcile')
    const counts = assessed.drain.counts
    const blockers = []
    if (['queuedUploads', 'runningUploads', 'uncertainUploads', 'pendingAttachments', 'pendingApprovals',
      'pendingVersions', 'subscriptionOperations'].some(key => counts[key])) blockers.push('WORK_PENDING')
    if (assessed.drain.capabilityExpiresAt > now()) blockers.push('CAPABILITIES_OUTSTANDING')
    current = await reread(record.connection)
    if (current.data.metadataWriters?.length) blockers.push('METADATA_WRITERS_PENDING')
    if (current.data.offboarding.createdAt + EXECUTION_DRAIN_MS > now()) blockers.push('EXECUTIONS_DRAINING')
    if (!blockers.length) record.phase = 'removing_remote_subscriptions'
    return blockers
  }

  async function remoteStep (record, api, persist) {
    const registration = await subscriptions.get(subscriptions.route(record.connection))
    if (registration && (!registry.matches(registration.data.connection, record.connection) ||
        registration.data.offboarding?.jobId !== record.jobId || registration.data.claim)) throw changed()
    if (record.remote === null) {
      record.remote = { DOCU: [], DOCV: [] }
      if (registration) {
        for (const type of TYPES) {
          const item = registration.data.subscriptions[type]
          const discovered = await api.find(`${registration.data.receiver}/${registration.data.route}/${type}`)
          for (const provider of discovered) assertProviderSubscription(provider, registration.data, type, provider.id, true, true)
          const ids = [...new Set([item.id, ...(item.previousIds ?? []), ...discovered.map(provider => provider.id)].filter(Boolean))]
          if (ids.length > 64) throw new ProxyError(409, 'SUBSCRIPTION_SCAN_LIMIT', 'Managed subscription inventory exceeds the bounded recovery limit. No subscriptions were removed.')
          record.remote[type] = ids.map(id => ({ id, state: 'pending', attemptedAt: null }))
        }
      } else {
        await verifyUnconfiguredSubscriptions(record, api)
      }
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
      if (item.state === 'intent' && item.attemptedAt + EXECUTION_DRAIN_MS > now()) {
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
          // A changed inventory is not proof of absence, and never authorizes adopting another callback.
          for (const provider of remaining) assertProviderSubscription(provider, registration.data, type, provider.id, true, true)
          record.remote = null
          return
        }
      }
    } else await verifyUnconfiguredSubscriptions(record, api)
    record.phase = 'fencing'
  }

  async function verifyUnconfiguredSubscriptions (record, api) {
    for (const type of TYPES) {
      const callback = `${receiverUrl(config)}/${subscriptions.route(record.connection)}/${type}`
      if ((await api.find(callback)).length) {
        throw new ProxyError(409, 'SUBSCRIPTION_CONFIGURATION_MISMATCH',
          'A managed callback still exists but its private ownership configuration is missing. Publisher recovery is required; no subscriptions were deleted.')
      }
    }
  }

  async function fence (record) {
    let current = await reread(record.connection)
    if (!current.data.offboarding.erasureFencedAt) {
      const selectedStore = await selection(config, record.connection, deps)
      record.storage = selectedStore.marker ? 'database' : 'files'
      await withSelectedRepository(config, record.connection, deps, async repository => {
        if (!repository) return
        const control = await repository.read('controls', 'authority')
        if (control.value.writers?.length || control.value.disposal) throw changed()
      })
      current = await reread(record.connection)
      if (current.data.sessionWriters?.length || current.data.subscriptionWriters?.length ||
          current.data.metadataWriters?.length) throw changed()
      await registry.put(registry.organizationKey(record.organizationId), {
        ...current.data, offboarding: { ...current.data.offboarding, erasureFencedAt: now() }
      }, current.etag)
      current = await reread(record.connection)
    } else if (record.storage === null) {
      const selectedStore = await selection(config, record.connection, deps)
      record.storage = selectedStore.marker ? 'database' : 'files'
    }
    if (current.data.offboarding.erasureFencedAt + EXECUTION_DRAIN_MS > now()) {
      record.blockers = ['EXECUTIONS_DRAINING']
      return
    }
    record.phase = 'removing_sessions'
  }

  async function step (record, sessionId, persist) {
    const ledger = new TenantUploadStore(config, record.connection, files, storageFetch)
    switch (record.phase) {
      case 'draining_work':
        record.blockers = await drain(record)
        break
      case 'removing_remote_subscriptions':
        await remoteStep(record, createSubscriptionApi(record.connection.host, sessionId,
          dependencies.fetch ?? globalThis.fetch, config.timeout, AbortSignal.timeout(25000)), persist)
        break
      case 'fencing':
        await fence(record)
        break
      case 'removing_sessions':
        record.sessionErase = await drainSessionPage(record.connection, record.sessionErase, files, storageFetch, true)
        if (record.sessionErase.state === 'scanned') record.phase = 'removing_files'
        break
      case 'removing_files': {
        const prefix = ledger.prefix + 'objects/'
        const listed = await files.list(prefix)
        if (!Array.isArray(listed) || listed.length > 1000) throw changed()
        const keys = listed.map(file => typeof file === 'string' ? file : file?.name)
        if (new Set(keys).size !== keys.length || keys.some(key => typeof key !== 'string' || !key.startsWith(prefix) ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/(?:staging|sealed)$/i.test(key.slice(prefix.length)))) throw changed()
        for (const key of keys.slice(0, 20)) await eraseFile(ledger, key)
        // Deleting bounded pages from the exact connection prefix drains even truncated SDK listings.
        if (!keys.length) record.phase = record.storage === 'database' ? 'removing_database' : 'removing_configuration'
        break
      }
      case 'removing_database':
        record.databaseKind = await eraseDatabasePage(config, record.connection, deps, record.jobId, record.databaseKind)
        if (record.databaseKind === KINDS.length) record.phase = 'removing_configuration'
        break
      case 'removing_configuration': {
        const route = subscriptions.route(record.connection)
        await eraseFile(subscriptions, subscriptions.inboxKey(route))
        await eraseFile(subscriptions, subscriptions.key(route))
        await eraseFile(ledger, ledger.prefix + 'control.json')
        record.phase = 'finalizing'
        break
      }
      case 'finalizing': {
        const current = await registry.organization(record.organizationId)
        const claim = await registry.customer(record.connection.customerId)
        if (current) {
          if (!registry.matches(current.data, record.connection) || current.data.offboarding?.jobId !== record.jobId ||
              !current.data.offboarding.erasureFencedAt) throw changed()
          await eraseFile(registry, registry.organizationKey(record.organizationId), current.etag)
        }
        if (claim && registry.matches(claim.data, record.connection)) {
          await eraseFile(registry, registry.customerKey(record.connection.customerId), claim.etag)
        }
        const completedAt = now()
        return {
          version: 1, environment: registry.environment, organizationId: record.organizationId,
          host: record.connection.host, bindingDigest: receiptBinding(registry.environment, record.connection),
          jobId: record.jobId, phase: 'completed', completedAt, expiresAt: completedAt + RETENTION_DAYS * 86400000
        }
      }
    }
    return record
  }

  async function continueDeletion (binding, input, sessionId) {
    const state = await selected(binding)
    const { saved } = state
    if (!saved || saved.data.phase === 'completed' || saved.data.jobId !== input.jobId ||
        saved.data.connection.tenantId !== input.tenantId || saved.data.connection.connectionId !== input.connectionId ||
        revision(state) !== input.revision) throw changed()
    if (state.current && state.current.data.state !== 'suspended') throw changed()
    if (saved.data.lease && saved.data.lease.startedAt + EXECUTION_DRAIN_MS > now()) {
      throw new ProxyError(409, 'TENANT_DELETION_BUSY', 'A deletion continuation is running or its acknowledgement is uncertain. Refresh and wait for its execution drain before continuing.')
    }
    let committed = await journal.save({ ...saved.data, blockers: [], lease: { id: randomUUID(), startedAt: now() } }, saved.etag)
    let record = structuredClone(committed.data)
    const persist = async () => { committed = await journal.save(record, committed.etag) }
    // A failed call retains its bounded execution lease and any pre-write intent. Nothing is blindly replayed.
    const phase = record.phase
    const databaseBatch = Boolean(record.automation) && phase === 'removing_database'
    const stepLimit = databaseBatch ? 100 : 20
    const budgetMs = databaseBatch ? 45000 : 5000
    const started = performance.now()
    for (let count = 0; count < stepLimit; count++) {
      record = await step(record, sessionId, persist) ?? record
      if (record.phase !== phase || record.blockers.length || count === stepLimit - 1 || performance.now() - started >= budgetMs) break
      await persist()
    }
    if (record.automation && !['draining_work', 'removing_remote_subscriptions'].includes(record.phase)) {
      record.automation.grant = null
    }
    if (record.phase !== 'completed') record.lease = null
    await journal.save(record, committed.etag)
    return context(binding, true)
  }

  async function schedule (binding, input, sessionId, key) {
    const state = await selected(binding)
    if (!state.saved || state.saved.data.phase === 'completed' ||
        state.saved.data.jobId !== input.jobId || state.saved.data.connection.tenantId !== input.tenantId ||
        state.saved.data.connection.connectionId !== input.connectionId) throw changed()
    if (state.saved.data.automation) return context(binding, true)
    if (revision(state) !== input.revision) throw changed()
    const record = structuredClone(state.saved.data)
    const acceptedAt = now()
    record.automation = { acceptedAt, removeBy: acceptedAt + REMOVAL_WINDOW_MS, grant: null }
    record.automation.grant = sealDeletionGrant(record, sessionId, key)
    await journal.save(record, state.saved.etag)
    return context(binding, true)
  }

  return { context, start, continueDeletion, schedule }
}

module.exports = { createTenantDeletionService, deletionSummary: summary, deletionWaitUntil }
