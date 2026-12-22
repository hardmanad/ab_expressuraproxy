const { TenantUploadStore, scopeOf, uploadIdFor, assertReconnection } = require('../workfront-proxy/tenant-storage')
const { UploadStore, UUID } = require('../workfront-proxy/storage')
const { settings, WORKER_LIMIT_MS } = require('../workfront-proxy/uploads')
const { validRecords } = require('../workfront-proxy/tenant-versioning')
const { ProxyError } = require('../approval-proxy/validation')

const HASH = /^[a-f0-9]{64}$/
const UNCERTAIN_WINDOW_MS = WORKER_LIMIT_MS + 120000
const kinds = { group: 'groups', operation: 'operations', target: 'targets' }
const invalid = () => new ProxyError(503, 'DATABASE_WORKFLOW_INVALID', 'Database workflow metadata is invalid. Existing references were kept.')
const conflict = () => new ProxyError(409, 'VERSION_CONFLICT', 'Submission progress changed. Read the retained outcome before continuing.')
const blocked = () => new ProxyError(503, 'DATABASE_CUTOVER_REQUIRED', 'This connection has no verified active Database authority. Files must not be bypassed.')

class DatabaseTenantWorkflowStore extends TenantUploadStore {
  constructor (config, context, repository, files, fetch) {
    super(config, context, files, fetch)
    if (!require('../service-profile').sharedEngine(config) || !HASH.test(context.owner ?? '') ||
        JSON.stringify(repository?.scope) !== JSON.stringify(scopeOf(config, context))) throw invalid()
    this.repository = repository
    this.registry = repository.registry
    this.owner = context.owner
    this.limits = settings(config)
  }

  // Deliberately unavailable: no Database caller may emulate the historical Files ledger.
  async read () { throw invalid() }
  async edit () { throw invalid() }

  async control (checkpoint = false) {
    const record = await this.repository.read('controls', 'authority')
    const value = record?.value
    if (!value || value.authority !== 'database' || !UUID.test(value.migrationId ?? '') ||
        !['active', ...(checkpoint ? ['draining'] : [])].includes(value.state) ||
        !Array.isArray(value.reservations) || value.reservations.length > 50 ||
        new Set(value.reservations.map(item => item.uploadId)).size !== value.reservations.length ||
        value.reservations.some(item => !UUID.test(item.uploadId ?? '') || !HASH.test(item.owner ?? '') ||
          !Number.isSafeInteger(item.sizeBytes) || item.sizeBytes < 1 ||
          (item.jobId !== undefined && !UUID.test(item.jobId)))) throw blocked()
    return record
  }

  async assertActiveConnection () {
    await this.registry.assertActiveConnection(this.scope)
    await this.control()
  }

  async changeControl (change, checkpoint = false) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await this.control(checkpoint)
      const next = structuredClone(current.value)
      change(next.reservations)
      if (JSON.stringify(next) === JSON.stringify(current.value)) return
      try {
        await this.repository.compareAndSwap('controls', 'authority', current.revision, next, { checkpoint })
        return
      } catch (error) {
        if (error.code !== 'DATABASE_REVISION_CONFLICT') throw error
      }
    }
    throw conflict()
  }

  validateIntent (value) {
    const { upload, reservation, execution, jobId, matchPending, matchAfter, matchAvailableAt, migrationTransfer, ...intent } = value
    if (intent.owner !== this.owner || !reservation || !['reserving', 'reserved', 'releasing', 'released'].includes(reservation.phase) ||
        (!upload && !['releasing', 'released'].includes(reservation.phase)) ||
        (upload && ['releasing', 'released'].includes(reservation.phase)) ||
        (execution !== undefined && (!UUID.test(execution.jobId ?? '') || !UUID.test(execution.transferId ?? '') ||
          typeof execution.sourceETag !== 'string' || !execution.sourceETag.length || execution.sourceETag.length > 256 ||
          !Number.isSafeInteger(execution.queuedAt) || execution.queuedAt < 0 ||
          !['prepared', 'dispatching', 'confirmed'].includes(execution.dispatch))) ||
        (jobId !== undefined && jobId !== execution?.jobId) ||
        (upload?.jobId !== undefined && (jobId !== upload.jobId || execution?.transferId !== upload.transferId ||
          execution.sourceETag !== upload.sourceETag || execution.queuedAt !== upload.queuedAt)) ||
        (upload && (upload.uploadId !== intent.uploadId || upload.owner !== this.owner))) throw invalid()
    this.validate({ version: 1, scope: { ...this.scope }, intents: [intent], uploads: upload ? [upload] : [] })
    return value
  }

  assertOwner (owner) {
    if (owner !== this.owner) throw new ProxyError(403, 'UPLOAD_NOT_OWNED', 'The operation belongs to another verified individual.')
  }

  async intentRecord (id, owner, bySubmission = false) {
    this.assertOwner(owner)
    const record = bySubmission ? await this.repository.findIntent(owner, { submissionId: id })
      : await this.repository.read('intents', id, { owner })
    if (!record) throw new ProxyError(404, 'TENANT_SUBMISSION_NOT_FOUND', 'No retained submission intent was found.')
    this.validateIntent(record.value)
    return record
  }

  async getIntent (id, owner) { return (await this.intentRecord(id, owner)).value }
  async getIntentBySubmission (id, owner) {
    try { return (await this.intentRecord(id, owner, true)).value } catch (error) {
      if (error.code === 'TENANT_SUBMISSION_NOT_FOUND') return null
      throw error
    }
  }

  async mutateIntent (id, owner, change, { admission = false, bySubmission = false } = {}) {
    for (let attempt = 0; attempt < 5; attempt++) {
      if (admission) await this.assertActiveConnection()
      else await this.control(true)
      const current = await this.intentRecord(id, owner, bySubmission)
      const next = structuredClone(current.value)
      const result = change(next)
      if (next.phase === 'attached' && current.value.phase !== 'attached') next.matchPending = true
      this.validateIntent(next)
      if (JSON.stringify(next) === JSON.stringify(current.value)) return { record: current, result }
      try {
        const record = await this.repository.compareAndSwap('intents', current.key, current.revision, next,
          { owner, checkpoint: !admission })
        return { record, result }
      } catch (error) {
        if (error.code !== 'DATABASE_REVISION_CONFLICT') throw error
      }
    }
    throw conflict()
  }

  async updateIntent (id, owner, change, options) {
    return (await this.mutateIntent(id, owner, change, options)).result
  }

  async reserveAllocation (intent) {
    const upload = intent.upload
    await this.changeControl(reservations => {
      const existing = reservations.find(item => item.uploadId === intent.uploadId)
      if (existing) {
        if (existing.owner !== this.owner || existing.sizeBytes !== upload.sizeBytes) throw invalid()
        return
      }
      const userBytes = reservations.filter(item => item.owner === this.owner).reduce((sum, item) => sum + item.sizeBytes, 0)
      const orgBytes = reservations.reduce((sum, item) => sum + item.sizeBytes, 0)
      if (reservations.length >= 50 || userBytes + upload.sizeBytes > this.limits.userBytes ||
          orgBytes + upload.sizeBytes > this.limits.orgBytes) {
        throw new ProxyError(507, 'STORAGE_QUOTA_EXCEEDED', 'Live staging allocation or reserved-byte quota is full.')
      }
      reservations.push({ uploadId: intent.uploadId, owner: this.owner, sizeBytes: upload.sizeBytes })
    })
    await this.updateIntent(intent.uploadId, this.owner, value => {
      if (value.reservation.phase === 'reserving') value.reservation.phase = 'reserved'
    }, { admission: true })
  }

  async allocateUpload (owner, input, lease) {
    this.assertOwner(owner)
    await this.assertActiveConnection()
    let existing = await this.repository.findIntent(owner, { submissionId: input.submissionId })
    const id = existing?.key ?? uploadIdFor(this.scope, owner, input.submissionId)
    let created = false
    if (!existing) {
      const upload = {
        uploadId: id, owner, submissionId: input.submissionId, fileName: input.fileName,
        contentType: input.contentType, sizeBytes: input.sizeBytes, state: 'open',
        ...(input.attachment ? { attachment: input.attachment } : {}),
        ...(input.inlineDigest ? { inlineDigest: input.inlineDigest } : {}),
        expiresAt: Date.now() + this.limits.allocationSeconds * 1000,
        retainUntil: Date.now() + this.limits.retentionSeconds * 1000, readinessRevision: lease.revision
      }
      const value = {
        uploadId: id, owner, submissionId: input.submissionId, metadataDigest: this.metadataDigest(upload),
        phase: 'prepared', createdAt: Date.now(), upload, reservation: { phase: 'reserving' }
      }
      this.validateIntent(value)
      try {
        const result = await this.repository.insert('intents', id, value, { owner })
        existing = result.record
        created = result.created
      } catch (error) {
        if (error.code !== 'DATABASE_REVISION_CONFLICT') throw error
        existing = await this.repository.read('intents', id, { owner })
        if (!existing) throw error
      }
    }
    const intent = this.validateIntent(existing.value)
    if (intent.submissionId !== input.submissionId || intent.metadataDigest !== this.metadataDigest(input)) {
      throw new ProxyError(409, 'UPLOAD_SUBMISSION_CONFLICT', 'submissionId was already used for different file metadata.')
    }
    if (!intent.upload || ['releasing', 'released'].includes(intent.reservation.phase)) {
      throw new ProxyError(409, 'TENANT_SUBMISSION_REPLAY_BLOCKED', 'The retained submission identity cannot be recycled.')
    }
    await this.reserveAllocation(intent)
    return { created, record: (await this.getIntent(id, owner)).upload }
  }

  async importAssociation (intent) {
    this.assertOwner(intent.owner)
    await this.assertActiveConnection()
    const saved = await this.getIntentBySubmission(intent.submissionId, intent.owner)
    if (saved) return assertReconnection(saved, intent)
    const value = { ...intent, reservation: { phase: 'released' }, matchPending: true }
    this.validateIntent(value)
    try {
      return (await this.repository.insert('intents', intent.uploadId, value, { owner: intent.owner })).record.value
    } catch (error) {
      if (error.code !== 'DATABASE_REVISION_CONFLICT') throw error
      return assertReconnection(await this.getIntentBySubmission(intent.submissionId, intent.owner), intent)
    }
  }

  async getUpload (owner, id, job = false) {
    this.assertOwner(owner)
    const control = job ? await this.control(true) : null
    const record = job ? await this.repository.findIntent(owner, { jobId: id }) : await this.intentRecord(id, owner)
    if (!record?.value.upload) throw new ProxyError(404, 'UPLOAD_NOT_FOUND', 'The staging allocation or job was not found.')
    this.validateIntent(record.value)
    if (!job || control.value.reservations.some(slot => slot.uploadId === record.value.uploadId && slot.jobId)) {
      await this.reconcile(record.value)
    }
    return record.value.upload
  }

  async updateUpload (owner, id, change, options = {}) {
    this.assertOwner(owner)
    const record = options.job ? await this.repository.findIntent(owner, { jobId: id }) : await this.intentRecord(id, owner)
    if (!record?.value.upload) throw new ProxyError(404, 'UPLOAD_NOT_FOUND', 'The staging allocation or job was not found.')
    const saved = await this.mutateIntent(record.key, owner, value => {
      if (!value.upload) throw new ProxyError(404, 'UPLOAD_NOT_FOUND', 'The staging allocation was already removed.')
      if (options.admission && value.reservation.phase !== 'reserved') throw conflict()
      const result = change(value.upload)
      if (value.upload.jobId) value.jobId = value.upload.jobId
      if (value.upload.dispatchConfirmed && value.execution) value.execution.dispatch = 'confirmed'
      if (['prepared', 'uploading', 'uploaded', 'uploadUnknown', 'failed'].includes(value.phase) &&
          !(value.phase === 'uploadUnknown' && value.upload.state === 'deleting')) {
        value.phase = ({ open: 'prepared', queued: 'uploading', uploading: 'uploading', completed: 'uploaded',
          failed: 'failed', outcomeUnknown: 'uploadUnknown', deleting: 'cancelled' })[value.upload.state]
      }
      return result
    }, options)
    await this.reconcile(saved.record.value)
    return saved.result
  }

  async queueUpload (owner, input, props, candidateJobId, lease) {
    const journal = await this.mutateIntent(input.uploadId, owner, value => {
      const upload = value.upload
      if (upload?.jobId) {
        if (upload.transferId !== input.transferId || upload.sourceETag !== props.etag) throw conflict()
        return
      }
      if (!upload || upload.state !== 'open' || upload.expiresAt <= Date.now() ||
          upload.readinessRevision !== lease.revision || value.reservation.phase !== 'reserved') throw conflict()
      if (value.execution) {
        if (value.execution.transferId !== input.transferId || value.execution.sourceETag !== props.etag) throw conflict()
      } else {
        value.execution = { jobId: candidateJobId, transferId: input.transferId, sourceETag: props.etag,
          queuedAt: Date.now(), dispatch: 'prepared' }
      }
    }, { admission: true })
    if (journal.record.value.upload.jobId) return journal.record.value.upload
    const execution = journal.record.value.execution
    await this.changeControl(reservations => {
      const slot = reservations.find(item => item.uploadId === input.uploadId && item.owner === owner)
      if (!slot) throw invalid()
      if (slot.jobId === execution.jobId) return
      if (slot.jobId || reservations.filter(item => item.jobId).length >= this.limits.maxConcurrentPerTenant ||
          reservations.filter(item => item.jobId && item.owner === owner).length >= this.limits.maxConcurrentPerUser) {
        throw new ProxyError(429, 'TENANT_UPLOAD_BUSY', 'The user or connection upload execution limit is full.')
      }
      slot.jobId = execution.jobId
    })
    return this.updateUpload(owner, input.uploadId, upload => {
      if (upload.jobId) return upload
      if (upload.state !== 'open' || upload.expiresAt <= Date.now()) throw conflict()
      const { dispatch, ...job } = execution
      Object.assign(upload, job, { state: 'queued', dispatchConfirmed: false })
      return upload
    }, { admission: true })
  }

  async claimDispatch (owner, uploadId, jobId) {
    return this.updateIntent(uploadId, owner, value => {
      if (!value.upload || value.upload.jobId !== jobId || value.upload.state !== 'queued' ||
          value.upload.expiresAt <= Date.now() || Date.now() > value.upload.queuedAt + WORKER_LIMIT_MS ||
          value.execution?.dispatch !== 'prepared') return false
      value.execution.dispatch = 'dispatching'
      return true
    }, { admission: true })
  }

  async reconcile (intent) {
    const terminal = intent.upload && (['completed', 'failed'].includes(intent.upload.state) ||
      (intent.upload.state === 'outcomeUnknown' && Date.now() >= (intent.upload.startedAt ?? intent.upload.queuedAt) + UNCERTAIN_WINDOW_MS))
    if (!terminal && intent.reservation.phase !== 'releasing') return
    await this.changeControl(reservations => {
      const index = reservations.findIndex(item => item.uploadId === intent.uploadId && item.owner === this.owner)
      if (index < 0) return
      if (intent.reservation.phase === 'releasing') reservations.splice(index, 1)
      else if (reservations[index].jobId === intent.execution?.jobId) delete reservations[index].jobId
    }, true)
    if (intent.reservation.phase === 'releasing') {
      await this.updateIntent(intent.uploadId, this.owner, value => { value.reservation.phase = 'released' })
    }
  }

  async recoverUpload (uploadId) {
    const intent = await this.getIntent(uploadId, this.owner)
    if (intent.reservation.phase === 'reserving') await this.reserveAllocation(intent)
    await this.reconcile(await this.getIntent(uploadId, this.owner))
    const current = await this.getIntent(uploadId, this.owner)
    return { uploadId, phase: current.phase, reservation: current.reservation.phase,
      ...(current.upload?.jobId ? { jobId: current.upload.jobId, state: current.upload.state } : {}) }
  }

  async remove (id) {
    const intent = await this.getIntent(id, this.owner)
    if (intent.phase === 'attaching' && intent.attachmentAt + 120000 > Date.now()) {
      throw new ProxyError(409, 'TENANT_ATTACHMENT_ACTIVE', 'An attachment operation may still be using this upload.')
    }
    return UploadStore.prototype.remove.call(this, id)
  }

  async removeUploadRecord (owner, id) {
    const removed = await this.mutateIntent(id, owner, value => {
      if (value.upload?.state !== 'deleting') throw conflict()
      delete value.upload
      value.filesRemoved = true
      value.reservation.phase = 'releasing'
    })
    await this.reconcile(removed.record.value)
  }

  async findTracked (owner, documentId, documentVersionId) {
    this.assertOwner(owner)
    const record = await this.repository.findIntent(owner, { documentId, ...(documentVersionId ? { documentVersionId } : {}) })
    return record ? [this.validateIntent(record.value)] : []
  }

  async readVersionRecord (kind, identifier, owner) {
    this.assertOwner(owner)
    if (!kinds[kind]) throw invalid()
    const record = await this.repository.read(kinds[kind], identifier, kind === 'target' ? {} : { owner })
    if (record && !validRecords({ group: [], operation: [], target: [], [kind]: [{
      id: identifier, owner: kind === 'target' ? record.value.owner : owner,
      value: kind === 'target' ? { operationId: record.value.operationId, state: record.value.state } : record.value
    }] })) throw invalid()
    return { value: record ? kind === 'target' ? { operationId: record.value.operationId, state: record.value.state } : record.value : null,
      etag: record?.revision ?? null }
  }

  async writeVersionRecord (kind, identifier, value, revision, owner) {
    this.assertOwner(owner)
    if (!kinds[kind] || !validRecords({ group: [], operation: [], target: [], [kind]: [{ id: identifier, owner, value }] })) throw invalid()
    const admission = kind === 'group' || value.state === 'writing'
    if (admission) await this.assertActiveConnection()
    else await this.control(true)
    const data = kind === 'target' ? { ...value, owner } : value
    const options = kind === 'target' ? {} : { owner }
    if (revision === null) {
      const result = await this.repository.insert(kinds[kind], identifier, data, options)
      if (!result.created) throw conflict()
      return result.record
    }
    try {
      return await this.repository.compareAndSwap(kinds[kind], identifier, revision, data, { ...options, checkpoint: !admission })
    } catch (error) {
      if (error.code === 'DATABASE_REVISION_CONFLICT') throw conflict()
      throw error
    }
  }

  async cleanupUploads ({ uploadIds, limit = 10 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 10 ||
        (uploadIds !== undefined && (!Array.isArray(uploadIds) || uploadIds.length > 10 ||
          new Set(uploadIds).size !== uploadIds.length || uploadIds.some(id => !UUID.test(id))))) throw invalid()
    const control = await this.control(true)
    let deleted = 0
    for (const slot of control.value.reservations.filter(item => item.owner === this.owner &&
      (uploadIds === undefined || uploadIds.includes(item.uploadId)))) {
      if (deleted >= limit) break
      const intent = await this.getIntent(slot.uploadId, this.owner)
      if (!intent.upload) { await this.reconcile(intent); continue }
      let upload = intent.upload
      if ((upload.state === 'queued' && Date.now() > upload.queuedAt + WORKER_LIMIT_MS) ||
          (upload.state === 'uploading' && Date.now() > upload.startedAt + UNCERTAIN_WINDOW_MS)) {
        await this.updateUpload(this.owner, upload.uploadId, item => {
          if (item.state !== upload.state) throw conflict()
          item.state = 'outcomeUnknown'
          item.error = { code: 'UPLOAD_WORKER_STALE', message: 'Worker completion is unconfirmed. Reconcile before another upload.',
            retryable: false, reconciliationRequired: true }
        })
        upload = (await this.getIntent(upload.uploadId, this.owner)).upload
      } else await this.reconcile(intent)
      if (['queued', 'uploading'].includes(upload.state) || Date.now() < (upload.capabilityExpiresAt ?? 0) ||
          (upload.state === 'outcomeUnknown' && Date.now() < (upload.startedAt ?? upload.queuedAt) + UNCERTAIN_WINDOW_MS) ||
          (upload.state !== 'deleting' && (upload.state === 'open' ? upload.expiresAt : upload.retainUntil) > Date.now())) continue
      await this.updateUpload(this.owner, upload.uploadId, item => {
        if (['state', 'capabilityExpiresAt', 'expiresAt', 'retainUntil', 'startedAt', 'queuedAt']
          .some(field => item[field] !== upload[field])) throw conflict()
        item.state = 'deleting'
      })
      await this.remove(upload.uploadId)
      await this.removeUploadRecord(this.owner, upload.uploadId)
      deleted++
    }
    return { deleted }
  }
}

async function createDatabaseTenantWorkflowStore (config, context, dependencies) {
  if (!require('../service-profile').sharedEngine(config)) throw blocked()
  const { TenantMetadataRepository } = require('./repository')
  const { inspectIndexes } = require('./schema')
  const { TenantRegistry } = require('../tenant-registry')
  const { client, files } = dependencies
  const fetch = dependencies.storageFetch ?? dependencies.fetch
  const registry = dependencies.registry ?? new TenantRegistry(config, files, fetch)
  const checkpoints = require('./admission').databaseRegistry(config, context, client, registry)
  if (!(await inspectIndexes(client)).indexesReady) throw blocked()
  const repository = new TenantMetadataRepository(client, config, context, checkpoints)
  const store = new DatabaseTenantWorkflowStore(config, context, repository, files, fetch)
  await store.assertActiveConnection()
  return store
}

async function createDatabaseTenantWorkflowServices (config, context, dependencies) {
  const store = await createDatabaseTenantWorkflowStore(config, context, dependencies)
  const uploads = require('../workfront-proxy/tenant-uploads').createTenantUploadService(config, context, { ...dependencies, store })
  const versioning = require('../workfront-proxy/tenant-versioning').createTenantVersioningService(config, context,
    { ...dependencies, uploads, owner: context.owner })
  return { uploads, versioning, recoverUpload: uploadId => store.recoverUpload(uploadId) }
}

module.exports = { DatabaseTenantWorkflowStore, createDatabaseTenantWorkflowStore, createDatabaseTenantWorkflowServices }
