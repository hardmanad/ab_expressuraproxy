const { createHash, randomBytes, randomUUID } = require('node:crypto')
const { ProxyError } = require('./approval-proxy/validation')
const { readBody } = require('./approval-proxy/transport')
const { UploadStore, UUID } = require('./workfront-proxy/storage')

const ORGANIZATION = /^[a-fA-F0-9]{24}@AdobeOrg$/
const RECORD_ID = /^[A-Za-z0-9_-]{16,128}$/
const CUSTOMER = /^[a-fA-F0-9]{32}$/
const WORKFRONT_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.my\.workfront\.(?:adobe\.com|com)$/
const BINDING_FIELDS = ['environment', 'organizationId', 'tenantId', 'connectionId', 'customerId', 'host']
const MAX_CONNECTION_WRITERS = 8
const METADATA_WRITE_ATTEMPTS = MAX_CONNECTION_WRITERS * 2
const hash = value => createHash('sha256').update(value).digest('hex')
const connectionRevision = (current, claim) => hash(JSON.stringify([current.data, current.etag, claim?.etag ?? null]))
const connectionBindingHash = connection => hash(JSON.stringify(BINDING_FIELDS.map(key => connection[key])))
const invalidRecord = () => new ProxyError(503, 'TENANT_REGISTRY_INVALID', 'The tenant registry could not confirm a consistent connection. Existing links were kept.')
const unavailable = write => new ProxyError(503, 'TENANT_REGISTRY_UNAVAILABLE',
  'The tenant registry operation could not be confirmed. Reconcile the same connection before retrying.',
  { reconciliationRequired: write })

function connectionIsValid (connection, organizationId) {
  return connection !== null && typeof connection === 'object' && !Array.isArray(connection) &&
    typeof organizationId === 'string' && ORGANIZATION.test(organizationId) &&
    connection.organizationId === organizationId &&
    typeof connection.tenantId === 'string' && RECORD_ID.test(connection.tenantId) &&
    typeof connection.connectionId === 'string' && RECORD_ID.test(connection.connectionId) &&
    typeof connection.customerId === 'string' && CUSTOMER.test(connection.customerId) &&
    typeof connection.host === 'string' && WORKFRONT_HOST.test(connection.host)
}

function validOffboardingFence (value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 2 && Object.keys(value).every(key => ['jobId', 'fencedAt'].includes(key)) &&
    typeof value.jobId === 'string' && UUID.test(value.jobId) &&
    Number.isSafeInteger(value.fencedAt) && value.fencedAt > 0
}

function validConnectionWriters (writers, sessions = false) {
  const fields = sessions ? ['id', 'sessionHash', 'startedAt'] : ['id', 'startedAt']
  return Array.isArray(writers) && writers.length <= MAX_CONNECTION_WRITERS && new Set(writers.map(item => item?.id)).size === writers.length &&
    writers.every(item => item && Object.keys(item).length === fields.length &&
      Object.keys(item).every(key => fields.includes(key)) &&
      typeof item.id === 'string' && UUID.test(item.id) &&
      (!sessions || (typeof item.sessionHash === 'string' && /^[a-f0-9]{64}$/.test(item.sessionHash))) &&
      Number.isSafeInteger(item.startedAt) && item.startedAt > 0)
}

function validSubscriptionDrain (value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 5 &&
    Object.keys(value).every(key => ['version', 'state', 'checkedAt', 'managedSubscriptions', 'uncertainSubscriptions'].includes(key)) &&
    value.version === 1 && ['writers_pending', 'operation_pending', 'fenced', 'not_configured'].includes(value.state) &&
    Number.isSafeInteger(value.checkedAt) && value.checkedAt > 0 &&
    Number.isSafeInteger(value.managedSubscriptions) && value.managedSubscriptions >= 0 && value.managedSubscriptions <= 34 &&
    Number.isSafeInteger(value.uncertainSubscriptions) && value.uncertainSubscriptions >= 0 && value.uncertainSubscriptions <= 2 &&
    (value.state !== 'not_configured' || (value.managedSubscriptions === 0 && value.uncertainSubscriptions === 0))
}

function validSessionDrain (value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 6 &&
    Object.keys(value).every(key => ['version', 'state', 'digits', 'after', 'scanned', 'revoked'].includes(key)) &&
    value.version === 1 && ['scanning', 'scanned'].includes(value.state) &&
    (value.state === 'scanned' ? value.digits === null : typeof value.digits === 'string' && /^[a-f0-9]{0,63}$/.test(value.digits)) &&
    typeof value.after === 'string' && /^(?:[a-f0-9]{64})?$/.test(value.after) &&
    Number.isSafeInteger(value.scanned) && value.scanned >= 0 &&
    Number.isSafeInteger(value.revoked) && value.revoked >= 0 && value.revoked <= value.scanned
}

function validDrainAssessment (value) {
  const limits = {
    subscriptionOperations: 1, uncertainSubscriptions: 2, managedSubscriptions: 34
  }
  const counts = ['queuedUploads', 'cancelledUploads', 'runningUploads', 'uncertainUploads', 'pendingAttachments',
    'pendingApprovals', 'pendingVersions', 'pendingEvents', 'retainedIntents', ...Object.keys(limits)]
  const blockers = ['SESSION_DRAIN_UNVERIFIED', 'SUBSCRIPTION_DRAIN_UNVERIFIED', 'WORK_PENDING',
    'CAPABILITIES_OUTSTANDING', 'EVENTS_PENDING', 'REMOTE_CLEANUP_AUTHORIZATION_REQUIRED', 'RETENTION_POLICY_REQUIRED']
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 5 &&
    Object.keys(value).every(key => ['version', 'checkedAt', 'counts', 'capabilityExpiresAt', 'blockers'].includes(key)) &&
    value.version === 1 && Number.isSafeInteger(value.checkedAt) && value.checkedAt > 0 && value.checkedAt <= 8640000000000000 &&
    (value.capabilityExpiresAt === null || (Number.isSafeInteger(value.capabilityExpiresAt) && value.capabilityExpiresAt > 0)) &&
    value.counts && typeof value.counts === 'object' && !Array.isArray(value.counts) &&
    Object.keys(value.counts).length === counts.length &&
    counts.every(key => Number.isSafeInteger(value.counts[key]) && value.counts[key] >= 0) &&
    Object.entries(limits).every(([key, max]) => value.counts[key] <= max) &&
    Array.isArray(value.blockers) && value.blockers.length <= blockers.length &&
    new Set(value.blockers).size === value.blockers.length && value.blockers.every(code => blockers.includes(code)) &&
    ['REMOTE_CLEANUP_AUTHORIZATION_REQUIRED', 'RETENTION_POLICY_REQUIRED'].every(code => value.blockers.includes(code))
}

function validOffboarding (job, connection) {
  return job && typeof job === 'object' && !Array.isArray(job) &&
    Object.keys(job).filter(key => !['assessment', 'sessionDrain', 'subscriptionDrain', 'erasureFencedAt'].includes(key)).length === 8 &&
    Object.keys(job).every(key => ['version', 'jobId', 'bindingHash', 'requestKeyHash', 'selectionRevision', 'createdAt', 'status', 'phase', 'assessment', 'sessionDrain', 'subscriptionDrain', 'erasureFencedAt'].includes(key)) &&
    (job.erasureFencedAt === undefined || (Number.isSafeInteger(job.erasureFencedAt) && job.erasureFencedAt >= job.createdAt)) &&
    (job.sessionDrain === undefined || validSessionDrain(job.sessionDrain)) &&
    (job.subscriptionDrain === undefined || validSubscriptionDrain(job.subscriptionDrain)) &&
    (job.assessment === undefined || validDrainAssessment(job.assessment)) &&
    (job.assessment === undefined || job.assessment.blockers.includes('SESSION_DRAIN_UNVERIFIED') ||
      (job.sessionDrain?.state === 'scanned' && !connection.sessionWriters?.length)) &&
    (job.assessment === undefined || job.assessment.blockers.includes('SUBSCRIPTION_DRAIN_UNVERIFIED') ||
      (['fenced', 'not_configured'].includes(job.subscriptionDrain?.state) && !connection.subscriptionWriters?.length)) &&
    job.bindingHash === connectionBindingHash(connection) &&
    job.version === 1 && typeof job.jobId === 'string' && UUID.test(job.jobId) &&
    typeof job.requestKeyHash === 'string' && /^[a-f0-9]{64}$/.test(job.requestKeyHash) &&
    typeof job.selectionRevision === 'string' && /^[a-f0-9]{64}$/.test(job.selectionRevision) &&
    Number.isSafeInteger(job.createdAt) && job.createdAt > 0 &&
    job.status === 'blocked' && job.phase === 'draining_work'
}

async function claimConnectionWriter (store, connection, field, writer, label, busyCode, checkpoint = false) {
  if (!connectionIsValid(connection, connection?.organizationId)) throw invalidRecord()
  const attempts = field === 'metadataWriters' ? METADATA_WRITE_ATTEMPTS : 3
  for (let attempt = 0; attempt < attempts; attempt++) {
    const current = await store.connection(connection.organizationId, connection.connectionId)
    if (!store.matches(current.data, { ...connection, environment: store.environment }) ||
        (checkpoint ? current.data.offboarding?.erasureFencedAt !== undefined
          : current.data.state !== 'active' || current.data.offboarding)) {
      throw new ProxyError(403, 'TENANT_CONNECTION_SUSPENDED', `${label} writes are disabled for this connection.`)
    }
    const writers = current.data[field] ?? []
    if (writers.length >= MAX_CONNECTION_WRITERS) {
      throw new ProxyError(429, busyCode, `${label} writes are full or uncertain. Reconciliation is required before admitting more writes.`)
    }
    try {
      await store.put(store.organizationKey(connection.organizationId),
        { ...current.data, [field]: [...writers, writer] }, current.etag)
      return writer
    } catch (error) {
      if (!(error instanceof ProxyError) || error.code !== 'TENANT_REGISTRY_BUSY' || attempt === attempts - 1) throw error
    }
  }
}

async function releaseConnectionWriter (store, connection, field, writer) {
  const attempts = field === 'metadataWriters' ? METADATA_WRITE_ATTEMPTS : 3
  for (let attempt = 0; attempt < attempts; attempt++) {
    const current = await store.connection(connection.organizationId, connection.connectionId)
    if (!store.matches(current.data, { ...connection, environment: store.environment })) throw invalidRecord()
    const existing = current.data[field]?.find(item => item.id === writer.id)
    if (!existing) return
    if (Object.keys(existing).some(key => existing[key] !== writer[key])) throw invalidRecord()
    try {
      await store.put(store.organizationKey(connection.organizationId),
        { ...current.data, [field]: current.data[field].filter(item => item.id !== writer.id) }, current.etag)
      return
    } catch (error) {
      if (!(error instanceof ProxyError) || error.code !== 'TENANT_REGISTRY_BUSY' || attempt === attempts - 1) throw error
    }
  }
}

class TenantRegistry {
  constructor (config, files, fetch = globalThis.fetch) {
    if (typeof config?.ownerNamespace !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(config.ownerNamespace)) {
      throw new ProxyError(500, 'CONFIGURATION_ERROR', 'A stable service ownership namespace is required for the tenant registry.')
    }
    this.environment = hash(config.ownerNamespace)
    this.registryPrefix = `tenant-registry/v1/${this.environment}/`
    this.prefix = this.registryPrefix
    this.transport = new UploadStore(files, fetch)
  }

  organizationKey (organizationId) {
    if (typeof organizationId !== 'string' || !ORGANIZATION.test(organizationId)) {
      throw new ProxyError(400, 'INVALID_INPUT', 'A canonical IMS organization ID is required.')
    }
    return `${this.registryPrefix}organizations/${hash(organizationId)}.json`
  }

  customerKey (customerId) {
    if (typeof customerId !== 'string' || !CUSTOMER.test(customerId)) {
      throw new ProxyError(400, 'INVALID_INPUT', 'A Workfront customer ID is required.')
    }
    return `${this.registryPrefix}customers/${hash(customerId.toLowerCase())}.json`
  }

  validRecord (value, organization = false) {
    return connectionIsValid(value, value?.organizationId) &&
      value.version === 1 && value.environment === this.environment &&
      value.customerId === value.customerId.toLowerCase() &&
      Object.keys(value).every(key => [...BINDING_FIELDS, 'version', ...(organization ? ['state', 'offboarding', 'sessionWriters', 'subscriptionWriters', 'metadataWriters'] : [])].includes(key)) &&
      (value.metadataWriters === undefined || (organization && validConnectionWriters(value.metadataWriters))) &&
      (value.sessionWriters === undefined || (organization && validConnectionWriters(value.sessionWriters, true))) &&
      (value.subscriptionWriters === undefined || (organization && validConnectionWriters(value.subscriptionWriters))) &&
      (value.offboarding === undefined || (organization && value.state === 'suspended' && validOffboarding(value.offboarding, value))) &&
      (!organization || ['pending', 'active', 'suspended'].includes(value.state))
  }

  async request (key, permissions, options) {
    try {
      this.signal?.throwIfAborted()
      return await this.transport.request(key, permissions, { ...options, signal: options.signal ?? this.signal })
    } catch (error) {
      if (error instanceof ProxyError || error instanceof TypeError || error?.name === 'AbortError' ||
          error?.name === 'TimeoutError' || ['ECONNRESET', 'ETIMEDOUT'].includes(error?.code)) {
        throw unavailable(options.method === 'PUT')
      }
      throw error
    }
  }

  async read (key, validate) {
    const response = await this.request(key, 'r', { headers: { 'Cache-Control': 'no-cache' } })
    if (response.status === 404) {
      await response.body?.cancel()
      return null
    }
    if (response.status !== 200) {
      await response.body?.cancel()
      throw unavailable(false)
    }
    let data
    try {
      data = JSON.parse(await readBody(response, 4096))
    } catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof ProxyError)) throw error
      throw invalidRecord()
    }
    const etag = response.headers.get('etag')
    if (!etag || !validate(data)) throw invalidRecord()
    return { data, etag }
  }

  async organization (organizationId) {
    return this.read(this.organizationKey(organizationId),
      value => this.validRecord(value, true) && value.organizationId === organizationId)
  }

  async customer (customerId) {
    return this.read(this.customerKey(customerId),
      value => this.validRecord(value) && value.customerId === customerId.toLowerCase())
  }

  async put (key, data, etag) {
    const body = JSON.stringify(data)
    if (Buffer.byteLength(body) > 4096) throw invalidRecord()
    const response = await this.request(key, 'w', {
      method: 'PUT', headers: {
        'Content-Type': 'application/json', 'x-ms-blob-type': 'BlockBlob',
        ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' })
      }, body
    })
    await response.body?.cancel()
    if ([409, 412].includes(response.status)) {
      throw new ProxyError(409, 'TENANT_REGISTRY_BUSY', 'The connection changed concurrently. Read its current state before explicitly retrying.')
    }
    if (response.status !== 201 || !response.headers.get('etag')) throw unavailable(true)
    return data
  }

  matches (left, right) {
    return BINDING_FIELDS.every(key => left[key] === right[key])
  }

  async findActiveConnection (organizationId) {
    const current = await this.organization(organizationId)
    if (!current || current.data.state === 'pending') return null
    if (current.data.state === 'suspended') {
      throw new ProxyError(403, 'TENANT_CONNECTION_SUSPENDED', 'This organization is disabled. Normal integration actions are blocked. Contact the publisher administrator.')
    }
    const claim = await this.customer(current.data.customerId)
    if (!claim || !this.matches(current.data, claim.data)) throw invalidRecord()
    return Object.freeze(current.data)
  }

  async assertActiveConnection (connection) {
    if (!connectionIsValid(connection, connection?.organizationId)) throw invalidRecord()
    const active = await this.findActiveConnection(connection.organizationId)
    if (!active || BINDING_FIELDS.filter(key => key !== 'environment').some(key => active[key] !== connection[key])) {
      throw new ProxyError(409, 'TENANT_CONNECTION_CHANGED', 'The connection is no longer active with this immutable binding. Keep existing work for reconciliation.')
    }
    return active
  }

  async assertCheckpointConnection (connection) {
    const current = await this.assertErasureOpen(connection)
    const claim = await this.customer(connection.customerId)
    if (!claim || !this.matches(current.data, claim.data)) {
      throw new ProxyError(403, 'TENANT_CONNECTION_SUSPENDED', 'Connection checkpoints require the exact retained ownership claim.')
    }
    return current
  }

  async assertErasureOpen (connection) {
    const current = await this.connection(connection.organizationId, connection.connectionId)
    if (!this.matches(current.data, { ...connection, environment: this.environment }) ||
        current.data.offboarding?.erasureFencedAt !== undefined) {
      throw new ProxyError(403, 'TENANT_CONNECTION_SUSPENDED', 'Connection checkpoints are closed for final erasure.')
    }
    return current
  }

  async assertOffboardingConnection (connection, jobId) {
    if (!connectionIsValid(connection, connection?.organizationId)) throw invalidRecord()
    const current = await this.connection(connection.organizationId, connection.connectionId)
    if (!this.matches(current.data, connection) || current.data.state !== 'suspended' ||
        current.data.offboarding?.jobId !== jobId) {
      throw new ProxyError(409, 'OFFBOARDING_SELECTION_CHANGED', 'The offboarding fence does not match this exact connection and job.')
    }
    return current
  }

  async claimSessionWrite (connection, sessionHash) {
    if (typeof sessionHash !== 'string' || !/^[a-f0-9]{64}$/.test(sessionHash)) throw invalidRecord()
    return claimConnectionWriter(this, connection, 'sessionWriters',
      { id: randomUUID(), sessionHash, startedAt: Date.now() }, 'Session', 'SESSION_WRITERS_BUSY')
  }

  async releaseSessionWrite (connection, writer) {
    return releaseConnectionWriter(this, connection, 'sessionWriters', writer)
  }

  async claimSubscriptionWrite (connection) {
    return claimConnectionWriter(this, connection, 'subscriptionWriters',
      { id: randomUUID(), startedAt: Date.now() }, 'Subscription', 'SUBSCRIPTION_WRITERS_BUSY')
  }

  async releaseSubscriptionWrite (connection, writer) {
    return releaseConnectionWriter(this, connection, 'subscriptionWriters', writer)
  }

  async claimMetadataWrite (connection) {
    return claimConnectionWriter(this, connection, 'metadataWriters',
      { id: randomUUID(), startedAt: Date.now() }, 'Metadata', 'TENANT_METADATA_WRITERS_BUSY', true)
  }

  async releaseMetadataWrite (connection, writer) {
    return releaseConnectionWriter(this, connection, 'metadataWriters', writer)
  }

  async beginConnection (input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => !['organizationId', 'customerId', 'host'].includes(key)) ||
        typeof input.organizationId !== 'string' || !ORGANIZATION.test(input.organizationId) ||
        typeof input.customerId !== 'string' || !CUSTOMER.test(input.customerId) ||
        typeof input.host !== 'string' || !WORKFRONT_HOST.test(input.host)) {
      throw new ProxyError(400, 'INVALID_INPUT', 'Connection setup requires only a canonical organization, verified Workfront customer ID and hostname.')
    }
    const customerId = input.customerId.toLowerCase()
    const current = await this.organization(input.organizationId)
    if (current) {
      if (current.data.state === 'suspended') {
        throw new ProxyError(403, 'TENANT_CONNECTION_SUSPENDED', 'This organization is disabled. Normal integration actions are blocked. Contact the publisher administrator.')
      }
      if (current.data.customerId !== customerId || current.data.host !== input.host) {
        throw new ProxyError(409, 'TENANT_CONNECTION_REPLACEMENT_REQUIRED', 'An existing connection cannot be repointed to another Workfront customer or hostname.')
      }
      return current.data.state === 'active'
        ? this.findActiveConnection(input.organizationId) : Object.freeze(current.data)
    }
    const deletion = await new (require('./tenant-deletion-storage').DeletionStore)(this).read(input.organizationId)
    if (deletion && deletion.data.phase !== 'completed') {
      throw new ProxyError(409, 'TENANT_DELETION_IN_PROGRESS', 'The previous connection deletion must complete before a new connection can be reserved.')
    }
    const record = {
      version: 1, environment: this.environment, organizationId: input.organizationId,
      tenantId: randomBytes(32).toString('base64url'), connectionId: randomBytes(32).toString('base64url'),
      customerId, host: input.host, state: 'pending'
    }
    await this.put(this.organizationKey(input.organizationId), record)
    return Object.freeze(record)
  }

  async connection (organizationId, connectionId) {
    if (typeof connectionId !== 'string' || !RECORD_ID.test(connectionId)) {
      throw new ProxyError(400, 'INVALID_INPUT', 'A connection identity is required.')
    }
    const current = await this.organization(organizationId)
    if (!current) throw new ProxyError(404, 'TENANT_CONNECTION_NOT_FOUND', 'The connection reservation was not found.')
    if (current.data.connectionId !== connectionId) {
      throw new ProxyError(409, 'TENANT_CONNECTION_CHANGED', 'The operation does not match the current connection identity.')
    }
    return current
  }

  async activateConnection (organizationId, connectionId) {
    const current = await this.connection(organizationId, connectionId)
    if (current.data.state === 'suspended') {
      throw new ProxyError(403, 'TENANT_CONNECTION_SUSPENDED', 'A suspended connection cannot be activated by replaying setup.')
    }
    if (current.data.state === 'active') return this.findActiveConnection(organizationId)
    const existing = await this.customer(current.data.customerId)
    if (existing && !this.matches(current.data, existing.data)) {
      throw new ProxyError(409, 'WORKFRONT_CUSTOMER_ALREADY_CONNECTED', 'This Workfront customer is already claimed by another connection. Administrator resolution is required.')
    }
    if (!existing) {
      const claim = Object.fromEntries(['version', ...BINDING_FIELDS].map(key => [key, current.data[key]]))
      await this.put(this.customerKey(current.data.customerId), claim)
    }
    // A claim survives uncertain writes or failed activation; recovery uses this same reserved identity.
    return Object.freeze(await this.put(this.organizationKey(organizationId),
      { ...current.data, state: 'active' }, current.etag))
  }

  async suspendConnection (organizationId, connectionId) {
    const current = await this.connection(organizationId, connectionId)
    if (current.data.state === 'suspended') return Object.freeze(current.data)
    return Object.freeze(await this.put(this.organizationKey(organizationId),
      { ...current.data, state: 'suspended' }, current.etag))
  }
}

async function createTenantRegistry (config, dependencies = {}) {
  const files = dependencies.files ?? await require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } })
  return new TenantRegistry(config, files, dependencies.fetch)
}

module.exports = { TenantRegistry, createTenantRegistry, connectionIsValid, connectionRevision, connectionBindingHash, validOffboardingFence, validDrainAssessment, ORGANIZATION, WORKFRONT_HOST, METADATA_WRITE_ATTEMPTS }
