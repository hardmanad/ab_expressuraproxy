const { createHash, randomUUID } = require('node:crypto')
const { ProxyError } = require('./approval-proxy/validation')
const { createTenantRegistry, connectionRevision, connectionBindingHash, ORGANIZATION } = require('./tenant-registry')
const { UUID } = require('./workfront-proxy/storage')
const { TenantUploadStore } = require('./workfront-proxy/tenant-storage')
const { TenantSubscriptionStore, subscriptionCounts } = require('./tenant-subscriptions')
const { drainSessionPage } = require('./oauth-session/drain')

const ID = /^[A-Za-z0-9_-]{16,128}$/
const HASH = /^[a-f0-9]{64}$/
const hash = value => createHash('sha256').update(value).digest('hex')
const invalid = () => new ProxyError(400, 'INVALID_INPUT', 'Supply only the exact organization, tenant, connection and documented lifecycle identifiers.')
const changed = () => new ProxyError(409, 'OFFBOARDING_SELECTION_CHANGED', 'The selected connection or revision changed. Refresh and explicitly confirm the current connection.')

function validateTarget (input, operation) {
  const start = operation === 'start'
  const stateChange = ['disable', 'enable'].includes(operation)
  const fields = ['imsOrgId', 'tenantId', 'connectionId',
    ...(start ? ['revision', 'idempotencyKey'] : stateChange ? ['revision'] : ['jobId', ...(operation !== 'get' ? ['revision'] : [])])]
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).length !== fields.length || Object.keys(input).some(key => !fields.includes(key)) ||
      typeof input.imsOrgId !== 'string' || !ORGANIZATION.test(input.imsOrgId) ||
      typeof input.tenantId !== 'string' || !ID.test(input.tenantId) ||
      typeof input.connectionId !== 'string' || !ID.test(input.connectionId) ||
      (operation !== 'get' && (typeof input.revision !== 'string' || !HASH.test(input.revision))) ||
      (start ? typeof input.idempotencyKey !== 'string' || !UUID.test(input.idempotencyKey)
        : !stateChange && (typeof input.jobId !== 'string' || !UUID.test(input.jobId)))) throw invalid()
}

function drainAssessment (uploads, registration, inbox, checkedAt, sessionsScanned, subscriptionsDrained) {
  const pendingVersions = new Set((uploads.versioning?.operation ?? [])
    .filter(item => ['writing', 'confirmed', 'outcomeUnknown'].includes(item.value.state)).map(item => `${item.owner}:${item.id}`))
  for (const item of uploads.versioning?.target ?? []) {
    if (item.value.state === 'writing') pendingVersions.add(`${item.owner}:${item.value.operationId}`)
  }
  const counts = {
    queuedUploads: uploads.uploads.filter(item => item.state === 'queued').length,
    cancelledUploads: uploads.uploads.filter(item => item.state === 'failed' && item.error.code === 'TENANT_OFFBOARDING_CANCELLED').length,
    runningUploads: uploads.uploads.filter(item => item.state === 'uploading').length,
    uncertainUploads: uploads.intents.filter(item => item.phase === 'uploadUnknown').length,
    pendingAttachments: uploads.intents.filter(item => ['attaching', 'attachmentUnknown'].includes(item.phase)).length,
    pendingApprovals: uploads.intents.filter(item => ['creating', 'unknown'].includes(item.approval?.phase)).length,
    pendingVersions: pendingVersions.size,
    ...subscriptionCounts(registration),
    pendingEvents: inbox.events.length, retainedIntents: uploads.intents.length
  }
  const capabilityExpiresAt = Math.max(0, ...uploads.uploads.map(item => item.capabilityExpiresAt ?? 0)) || null
  const blockers = ['REMOTE_CLEANUP_AUTHORIZATION_REQUIRED', 'RETENTION_POLICY_REQUIRED']
  if (!sessionsScanned) blockers.push('SESSION_DRAIN_UNVERIFIED')
  if (!subscriptionsDrained) blockers.push('SUBSCRIPTION_DRAIN_UNVERIFIED')
  if (['queuedUploads', 'runningUploads', 'uncertainUploads', 'pendingAttachments', 'pendingApprovals',
    'pendingVersions', 'subscriptionOperations', 'uncertainSubscriptions'].some(key => counts[key] > 0)) blockers.push('WORK_PENDING')
  if (capabilityExpiresAt > checkedAt) blockers.push('CAPABILITIES_OUTSTANDING')
  if (counts.pendingEvents) blockers.push('EVENTS_PENDING')
  return { version: 1, checkedAt, counts, capabilityExpiresAt, blockers }
}

function offboardingSummary (connection) {
  const job = connection.offboarding
  if (!job) return null
  return {
    jobId: job.jobId, status: job.status, phase: job.phase, retryAllowed: false,
    message: job.assessment
      ? `Last local drain check ${new Date(job.assessment.checkedAt).toISOString()}: ${job.assessment.counts.cancelledUploads} queued uploads cancelled, ${job.assessment.counts.runningUploads} running, ${job.assessment.counts.uncertainUploads} uncertain uploads. Session drain: ${job.sessionDrain?.state === 'scanned' ? 'scanned' : 'pending'}; subscription drain: ${['fenced', 'not_configured'].includes(job.subscriptionDrain?.state) ? 'locally fenced' : 'pending'}. Activity remains blocked. No configuration has been removed; authorized remote cleanup and approved erasure are still required.`
      : 'New activity is blocked. Existing work has not been drained or reconciled. No configuration has been removed; authorized remote cleanup and approved erasure are still required.'
  }
}

function createOffboardingService (config, dependencies = {}) {
  let initialized
  let drainFiles
  const registry = () => {
    initialized ??= dependencies.registry ? Promise.resolve(dependencies.registry) : createTenantRegistry(config, {
      files: dependencies.registryFiles, fetch: dependencies.registryFetch
    })
    return initialized
  }
  const filesForDrain = () => {
    const files = dependencies.registryFiles ?? dependencies.files
    drainFiles ??= files ? Promise.resolve(files) : registry().then(store => store.transport.files)
    return drainFiles
  }
  async function selected (store, input) {
    const current = await store.organization(input.imsOrgId)
    if (!current || current.data.tenantId !== input.tenantId || current.data.connectionId !== input.connectionId) throw changed()
    return current
  }
  async function selectedJob (store, input) {
    const current = await selected(store, input)
    if (current.data.offboarding?.jobId !== input.jobId) {
      throw new ProxyError(404, 'OFFBOARDING_JOB_NOT_FOUND', 'No offboarding job matches this exact connection and job identity.')
    }
    return current
  }
  async function describe (store, current) {
    const connection = current.data
    const claim = await store.customer(connection.customerId)
    return {
      ...offboardingSummary(connection),
      imsOrgId: connection.organizationId, tenantId: connection.tenantId,
      connectionId: connection.connectionId, workfrontHost: connection.host,
      revision: connectionRevision(current, claim),
      sessions: {
        state: connection.sessionWriters?.length ? 'writers_pending' : connection.offboarding.sessionDrain?.state ?? 'not_started',
        writersPending: connection.sessionWriters?.length ?? 0,
        scanned: connection.offboarding.sessionDrain?.scanned ?? 0,
        revoked: connection.offboarding.sessionDrain?.revoked ?? 0
      },
      subscriptions: {
        state: connection.subscriptionWriters?.length ? 'writers_pending' : connection.offboarding.subscriptionDrain?.state ?? 'not_started',
        writersPending: connection.subscriptionWriters?.length ?? 0,
        managedSubscriptions: connection.offboarding.subscriptionDrain?.managedSubscriptions ?? null,
        uncertainSubscriptions: connection.offboarding.subscriptionDrain?.uncertainSubscriptions ?? null
      },
      ...(connection.offboarding.assessment
        ? { drain: { ...connection.offboarding.assessment, readyForRemoval: false } } : {})
    }
  }
  function existing (current, input) {
    const job = current.data.offboarding
    if (job.requestKeyHash === hash(input.idempotencyKey) && job.selectionRevision !== input.revision) {
      throw new ProxyError(409, 'OFFBOARDING_IDEMPOTENCY_CONFLICT', 'This connection-scoped request key was already used with a different selected revision.')
    }
    if (job.selectionRevision !== input.revision) {
      throw new ProxyError(409, 'OFFBOARDING_ALREADY_STARTED', 'This connection already has a durable offboarding job. Read its status; do not start a replacement.')
    }
  }
  async function fenceAndDescribe (store, current) {
    await require('./database/offboarding').fenceDatabase(config, current.data, {
      ...dependencies, registry: store, files: await filesForDrain(),
      storageFetch: dependencies.registryFetch ?? dependencies.storageFetch ?? store.transport.fetch
    }, current.data.offboarding.jobId)
    return describe(store, current)
  }
  return {
    async enable (input) {
      validateTarget(input, 'enable')
      const store = await registry()
      let current = await selected(store, input)
      const claim = await store.customer(current.data.customerId)
      if (connectionRevision(current, claim) !== input.revision) throw changed()
      const deletion = await new (require('./tenant-deletion-storage').DeletionStore)(store).read(input.imsOrgId)
      if (current.data.offboarding || (deletion && deletion.data.phase !== 'completed')) {
        throw new ProxyError(409, 'CUSTOMER_ENABLE_BLOCKED', 'Deletion or offboarding has started. This organization cannot be re-enabled.')
      }
      if (!['active', 'suspended'].includes(current.data.state) || !claim || !store.matches(current.data, claim.data)) {
        throw new ProxyError(409, 'CUSTOMER_ENABLE_BLOCKED', 'The retained customer connection is incomplete or inconsistent. Administrator reconciliation is required before enabling.')
      }
      if (current.data.state !== 'active') {
        try {
          await store.put(store.organizationKey(input.imsOrgId), { ...current.data, state: 'active' }, current.etag)
        } catch (error) {
          if (error instanceof ProxyError && error.code === 'TENANT_REGISTRY_BUSY') throw changed()
          throw error
        }
      }
      current = await selected(store, input)
      if (current.data.state !== 'active' || current.data.offboarding) throw changed()
      await store.assertActiveConnection(current.data)
      return {
        imsOrgId: current.data.organizationId, tenantId: current.data.tenantId, connectionId: current.data.connectionId,
        connectionStatus: 'active', revision: connectionRevision(current, await store.customer(current.data.customerId))
      }
    },
    async disable (input) {
      validateTarget(input, 'disable')
      const store = await registry()
      let current = await selected(store, input)
      const claim = await store.customer(current.data.customerId)
      if (connectionRevision(current, claim) !== input.revision) throw changed()
      if (current.data.state !== 'suspended') {
        try {
          await store.put(store.organizationKey(input.imsOrgId), { ...current.data, state: 'suspended' }, current.etag)
        } catch (error) {
          if (error instanceof ProxyError && error.code === 'TENANT_REGISTRY_BUSY') throw changed()
          throw error
        }
      }
      current = await selected(store, input)
      if (current.data.state !== 'suspended') throw changed()
      return {
        imsOrgId: current.data.organizationId, tenantId: current.data.tenantId, connectionId: current.data.connectionId,
        connectionStatus: 'suspended', revision: connectionRevision(current, await store.customer(current.data.customerId))
      }
    },
    async start (input) {
      validateTarget(input, 'start')
      const store = await registry()
      let current = await selected(store, input)
      if (current.data.offboarding) {
        existing(current, input)
        return fenceAndDescribe(store, current)
      }
      const claim = await store.customer(current.data.customerId)
      if (connectionRevision(current, claim) !== input.revision) throw changed()
      const job = {
        version: 1, jobId: randomUUID(), requestKeyHash: hash(input.idempotencyKey),
        bindingHash: connectionBindingHash(current.data),
        selectionRevision: input.revision, createdAt: (dependencies.now ?? Date.now)(),
        status: 'blocked', phase: 'draining_work'
      }
      // One conditional commit persists the job and admission fence together; neither can exist alone.
      try {
        await store.put(store.organizationKey(input.imsOrgId),
          { ...current.data, state: 'suspended', offboarding: job }, current.etag)
      } catch (error) {
        if (!(error instanceof ProxyError) || error.code !== 'TENANT_REGISTRY_BUSY') throw error
        current = await selected(store, input)
        if (!current.data.offboarding) throw changed()
        existing(current, input)
        return fenceAndDescribe(store, current)
      }
      current = await selected(store, input)
      if (current.data.offboarding?.jobId !== job.jobId) throw changed()
      return fenceAndDescribe(store, current)
    },
    async get (input) {
      validateTarget(input, 'get')
      const store = await registry()
      const current = await selectedJob(store, input)
      return describe(store, current)
    },
    async reconcile (input) {
      validateTarget(input, 'reconcile')
      const store = await registry()
      const current = await selectedJob(store, input)
      const claim = await store.customer(current.data.customerId)
      if (connectionRevision(current, claim) !== input.revision) throw changed()
      const files = await filesForDrain()
      const fetch = dependencies.registryFetch ?? store.transport.fetch
      const uploads = new TenantUploadStore(config, current.data, files, fetch)
      const subscriptions = new TenantSubscriptionStore(config, files, fetch)
      const now = dependencies.now ?? Date.now
      const registration = await subscriptions.get(subscriptions.route(current.data))
      let inbox = await subscriptions.inbox(subscriptions.route(current.data))
      if (registration && !store.matches(current.data, registration.data.connection)) {
        throw new ProxyError(503, 'TENANT_SUBSCRIPTIONS_INVALID', 'The managed subscription binding does not match the offboarding connection. Existing records were kept.')
      }
      const progress = current.data.offboarding.subscriptionDrain
      const subscriptionsDrained = !current.data.subscriptionWriters?.length &&
        (progress?.state === 'not_configured' ? !registration
          : progress?.state === 'fenced' && registration?.data.offboarding?.jobId === input.jobId && !registration.data.claim)
      const database = await require('./database/offboarding').databaseAssessment(config, current.data, {
        ...dependencies, files, registry: store, storageFetch: fetch
      }, input.jobId, registration?.data, inbox.data, now(),
      current.data.offboarding.sessionDrain?.state === 'scanned' && !current.data.sessionWriters?.length, subscriptionsDrained)
      if (database) {
        await store.put(store.organizationKey(input.imsOrgId), {
          ...current.data, offboarding: { ...current.data.offboarding, assessment: database }
        }, current.etag)
        return describe(store, await selectedJob(store, input))
      }
      // These CAS fences close stale-reader admission races in each local record, not across all stores.
      await uploads.fenceOffboarding(input.jobId, now())
      await subscriptions.fenceInbox(current.data, input.jobId, now())
      const uploadState = await uploads.read()
      inbox = await subscriptions.inbox(subscriptions.route(current.data))
      const assessment = drainAssessment(uploadState.data, registration?.data, inbox.data, now(),
        current.data.offboarding.sessionDrain?.state === 'scanned' && !current.data.sessionWriters?.length, subscriptionsDrained)
      const latest = await selectedJob(store, input)
      if (latest.data.metadataWriters?.length && !assessment.blockers.includes('WORK_PENDING')) assessment.blockers.push('WORK_PENDING')
      await store.put(store.organizationKey(input.imsOrgId), {
        ...latest.data, offboarding: { ...latest.data.offboarding, assessment }
      }, latest.etag)
      return describe(store, await selectedJob(store, input))
    },
    async drainSubscriptions (input) {
      validateTarget(input, 'drainSubscriptions')
      const store = await registry()
      const current = await selectedJob(store, input)
      const claim = await store.customer(current.data.customerId)
      if (connectionRevision(current, claim) !== input.revision) throw changed()
      const subscriptions = new TenantSubscriptionStore(config, await filesForDrain(),
        dependencies.registryFetch ?? store.transport.fetch)
      const registration = current.data.subscriptionWriters?.length
        ? await subscriptions.get(subscriptions.route(current.data))
        : await subscriptions.fenceOffboarding(current.data, input.jobId, (dependencies.now ?? Date.now)())
      if (registration && !store.matches(current.data, registration.data.connection)) {
        throw new ProxyError(503, 'TENANT_SUBSCRIPTIONS_INVALID', 'The managed subscription binding does not match the offboarding connection. Existing records were kept.')
      }
      const counts = subscriptionCounts(registration?.data)
      const subscriptionDrain = {
        version: 1,
        state: current.data.subscriptionWriters?.length ? 'writers_pending'
          : registration?.data.claim ? 'operation_pending' : registration ? 'fenced' : 'not_configured',
        checkedAt: (dependencies.now ?? Date.now)(),
        managedSubscriptions: counts.managedSubscriptions, uncertainSubscriptions: counts.uncertainSubscriptions
      }
      await store.put(store.organizationKey(input.imsOrgId), {
        ...current.data, offboarding: { ...current.data.offboarding, subscriptionDrain }
      }, current.etag)
      return describe(store, await selectedJob(store, input))
    },
    async drainSessions (input) {
      validateTarget(input, 'drainSessions')
      const store = await registry()
      const current = await selectedJob(store, input)
      const claim = await store.customer(current.data.customerId)
      if (connectionRevision(current, claim) !== input.revision) throw changed()
      if (current.data.sessionWriters?.length || current.data.offboarding.sessionDrain?.state === 'scanned') {
        return describe(store, current)
      }
      const sessionDrain = await drainSessionPage(current.data, current.data.offboarding.sessionDrain,
        await filesForDrain(), dependencies.registryFetch ?? store.transport.fetch)
      await store.put(store.organizationKey(input.imsOrgId), {
        ...current.data, offboarding: { ...current.data.offboarding, sessionDrain }
      }, current.etag)
      return describe(store, await selectedJob(store, input))
    }
  }
}

module.exports = { createOffboardingService, offboardingSummary }
