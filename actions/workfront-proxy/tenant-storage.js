const { createHash } = require('node:crypto')
const { UploadStore, UUID } = require('./storage')
const { ProxyError, validWorkerAttachment } = require('./validation')
const { connectionIsValid, TenantRegistry, validOffboardingFence, METADATA_WRITE_ATTEMPTS } = require('../tenant-registry')
const { readBody } = require('../approval-proxy/transport')
const { validMigration } = require('../database/markers')

const MAX_INTENTS = 256
const MAX_BYTES = 512 * 1024
const HASH = /^[a-f0-9]{64}$/
const ID = /^[a-fA-F0-9]{32}$/
const PHASES = ['prepared', 'uploading', 'uploaded', 'uploadUnknown', 'failed', 'cancelled', 'attaching', 'attachmentUnknown', 'attached']
const STATES = ['open', 'queued', 'uploading', 'completed', 'failed', 'outcomeUnknown', 'deleting']
const hash = value => createHash('sha256').update(value).digest('hex')
const invalid = () => new ProxyError(503, 'TENANT_UPLOAD_RECORD_INVALID', 'Tenant upload metadata is invalid. Existing submission references were kept.')
const unavailable = () => new ProxyError(503, 'TENANT_UPLOAD_STORAGE_UNAVAILABLE', 'Tenant upload storage could not confirm the operation. Reconcile this submission before retrying.', { reconciliationRequired: true })
const integer = value => Number.isSafeInteger(value) && value >= 0
const only = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => fields.includes(key))

function scopeOf (config, context) {
  if (typeof config.ownerNamespace !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(config.ownerNamespace) ||
      !connectionIsValid(context, context?.organizationId)) throw invalid()
  return {
    environment: hash(config.ownerNamespace), tenantId: context.tenantId, connectionId: context.connectionId,
    organizationId: context.organizationId, customerId: context.customerId, host: context.host
  }
}

function uploadIdFor (scope, owner, submissionId) {
  const bytes = createHash('sha256').update(JSON.stringify([scope, owner, submissionId])).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const text = bytes.toString('hex')
  return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`
}

function assertReconnection (saved, intent) {
  if (!saved?.reconnected || saved.metadataDigest !== intent.metadataDigest ||
      saved.owner !== intent.owner || saved.submissionId !== intent.submissionId ||
      saved.documentId !== intent.documentId || saved.documentVersionId !== intent.documentVersionId ||
      saved.projectId !== intent.projectId || saved.phase !== 'attached') {
    throw new ProxyError(409, 'RECONNECTION_CONFLICT', 'This recovery identity is already used by another submission. Saved associations were kept.')
  }
  return saved
}

class TenantUploadStore extends UploadStore {
  constructor (config, context, files, fetch) {
    super(files, fetch)
    this.scope = scopeOf(config, context)
    this.registry = new TenantRegistry(config, files, fetch)
    this.route = hash(JSON.stringify(this.scope))
    this.prefix = `tenant-uploads/v1/${this.scope.environment}/${this.route}/`
  }

  objectKey (id, kind) {
    if (!UUID.test(id ?? '') || !['staging', 'sealed'].includes(kind)) throw invalid()
    return `${this.prefix}objects/${id}/${kind}`
  }

  empty () {
    return { version: 1, scope: { ...this.scope }, uploads: [], intents: [] }
  }

  async request (...args) {
    try {
      return await super.request(...args)
    } catch (error) {
      if (error instanceof TypeError || ['AbortError', 'TimeoutError'].includes(error?.name)) throw unavailable()
      throw error
    }
  }

  validate (data) {
    if (!only(data, ['version', 'scope', 'uploads', 'intents', 'versioning', 'offboarding', 'migration']) || data.version !== 1 ||
        (data.migration !== undefined && !validMigration(data.migration)) ||
        (data.offboarding !== undefined && !validOffboardingFence(data.offboarding)) ||
        JSON.stringify(data.scope) !== JSON.stringify(this.scope) ||
        !Array.isArray(data.uploads) || data.uploads.length > 50 ||
        !Array.isArray(data.intents) || data.intents.length > MAX_INTENTS ||
        new Set(data.uploads.map(item => item?.uploadId)).size !== data.uploads.length ||
        new Set(data.intents.map(item => item?.uploadId)).size !== data.intents.length ||
        new Set(data.intents.map(item => item?.owner + ':' + item?.submissionId)).size !== data.intents.length) throw invalid()
    for (const item of data.intents) {
      if (!only(item, ['uploadId', 'owner', 'submissionId', 'metadataDigest', 'phase', 'createdAt',
        'filesRemoved', 'projectId', 'attachmentAt', 'documentId', 'documentVersionId', 'approval', 'deletionEvents', 'versionTarget', 'reconnected']) ||
          !UUID.test(item.uploadId ?? '') || !UUID.test(item.submissionId ?? '') ||
          !HASH.test(item.owner ?? '') || !HASH.test(item.metadataDigest ?? '') ||
          !PHASES.includes(item.phase) || !integer(item.createdAt) ||
          (item.reconnected !== undefined && (item.reconnected !== true || item.phase !== 'attached' ||
            item.filesRemoved !== true || item.approval !== undefined || item.versionTarget !== undefined ||
            data.uploads.some(upload => upload.uploadId === item.uploadId))) ||
          (item.filesRemoved !== undefined && typeof item.filesRemoved !== 'boolean') ||
          (item.attachmentAt !== undefined && !integer(item.attachmentAt)) ||
          ['projectId', 'documentId', 'documentVersionId'].some(key => item[key] !== undefined && !ID.test(item[key])) ||
          (['attaching', 'attachmentUnknown', 'attached'].includes(item.phase) &&
            (!ID.test(item.projectId ?? '') || !integer(item.attachmentAt))) ||
          (item.phase === 'attached' &&
            (!ID.test(item.documentId ?? '') || !ID.test(item.documentVersionId ?? ''))) ||
          (item.versionTarget !== undefined && (!only(item.versionTarget, ['documentId', 'documentVersionId']) ||
            !ID.test(item.versionTarget.documentId ?? '') || !ID.test(item.versionTarget.documentVersionId ?? '') ||
            !['attaching', 'attachmentUnknown', 'attached'].includes(item.phase) ||
            (item.phase === 'attached' && (item.documentId !== item.versionTarget.documentId ||
              item.documentVersionId === item.versionTarget.documentVersionId)))) ||
          (item.deletionEvents !== undefined && (item.phase !== 'attached' ||
            !only(item.deletionEvents, ['document', 'version']) || !Object.keys(item.deletionEvents).length ||
            Object.values(item.deletionEvents).some(event => !only(event, ['seconds', 'nano']) ||
              !Number.isSafeInteger(event.seconds) || event.seconds < 1 ||
              !Number.isInteger(event.nano) || event.nano < 0 || event.nano > 999999999))) ||
          (item.approval !== undefined && (item.phase !== 'attached' ||
            !only(item.approval, ['digest', 'templateId', 'phase', 'attemptedAt', 'approvalGuid', 'status']) ||
            !HASH.test(item.approval.digest ?? '') || !/^[A-Za-z0-9_-]{1,128}$/.test(item.approval.templateId ?? '') ||
            !['creating', 'confirmed', 'rejected', 'unknown'].includes(item.approval.phase) || !integer(item.approval.attemptedAt) ||
            (item.approval.phase === 'confirmed' && (!/^[A-Za-z0-9_-]{1,128}$/.test(item.approval.approvalGuid ?? '') ||
              typeof item.approval.status !== 'string' || !item.approval.status.length || item.approval.status.length > 128))))) throw invalid()
    }
    for (const item of data.uploads) {
      if (!only(item, ['uploadId', 'owner', 'submissionId', 'fileName', 'contentType', 'sizeBytes',
        'state', 'expiresAt', 'retainUntil', 'capabilityExpiresAt', 'jobId', 'transferId', 'sourceETag',
        'queuedAt', 'startedAt', 'dispatchConfirmed', 'handle', 'error', 'readinessRevision', 'attachment', 'inlineDigest']) ||
          (item.attachment !== undefined && !validWorkerAttachment(item.attachment)) ||
          (item.inlineDigest !== undefined && (!HASH.test(item.inlineDigest) || !validWorkerAttachment(item.attachment))) ||
          !UUID.test(item.uploadId ?? '') || !UUID.test(item.submissionId ?? '') || !HASH.test(item.owner ?? '') ||
          !STATES.includes(item.state) || typeof item.fileName !== 'string' ||
          !item.fileName.length || Buffer.byteLength(item.fileName) > 255 || /["/\\\u0000-\u001f\u007f]/.test(item.fileName) ||
          typeof item.contentType !== 'string' || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(item.contentType) ||
          !integer(item.sizeBytes) || item.sizeBytes < 1 || !integer(item.expiresAt) || !integer(item.retainUntil) ||
          typeof item.readinessRevision !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(item.readinessRevision) ||
          ['capabilityExpiresAt', 'queuedAt', 'startedAt'].some(key => item[key] !== undefined && !integer(item[key])) ||
          ['jobId', 'transferId'].some(key => item[key] !== undefined && !UUID.test(item[key])) ||
          (item.dispatchConfirmed !== undefined && typeof item.dispatchConfirmed !== 'boolean') ||
          (item.sourceETag !== undefined && (typeof item.sourceETag !== 'string' || !item.sourceETag.length || item.sourceETag.length > 256)) ||
          (item.handle !== undefined && (typeof item.handle !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(item.handle))) ||
          (item.error !== undefined && (!only(item.error, ['code', 'message', 'retryable', 'reconciliationRequired']) ||
            typeof item.error.code !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(item.error.code) ||
            typeof item.error.message !== 'string' || item.error.message.length > 256 ||
            item.error.retryable !== false || typeof item.error.reconciliationRequired !== 'boolean'))) throw invalid()
      if ((['queued', 'uploading', 'completed', 'failed', 'outcomeUnknown'].includes(item.state) &&
            (!UUID.test(item.jobId ?? '') || !UUID.test(item.transferId ?? '') || !integer(item.queuedAt) ||
              typeof item.sourceETag !== 'string' || typeof item.dispatchConfirmed !== 'boolean')) ||
          (item.state === 'uploading' && !integer(item.startedAt)) ||
          (item.state === 'completed' && item.handle === undefined) ||
          (['failed', 'outcomeUnknown'].includes(item.state) && item.error === undefined)) throw invalid()
      const intent = data.intents.find(value => value.uploadId === item.uploadId)
      if (!intent || intent.owner !== item.owner || intent.submissionId !== item.submissionId ||
          intent.metadataDigest !== this.metadataDigest(item)) throw invalid()
    }
    if (data.versioning !== undefined && !require('./tenant-versioning').validRecords(data.versioning)) throw invalid()
    return data
  }

  metadataDigest (item) {
    return hash(JSON.stringify([item.fileName, item.contentType, item.sizeBytes,
      ...(item.attachment ? [[item.attachment.projectId, item.attachment.documentId ?? null, item.attachment.expectedVersionId ?? null]] : []),
      ...(item.inlineDigest ? [item.inlineDigest] : [])]))
  }

  async read () {
    const response = await this.request(this.prefix + 'control.json', 'r', { headers: { 'Cache-Control': 'no-cache' } })
    if (response.status === 404) {
      await response.body?.cancel()
      return { data: this.empty(), etag: null }
    }
    if (response.status !== 200 || !response.headers.get('etag')) {
      await response.body?.cancel()
      throw unavailable()
    }
    let data
    try { data = JSON.parse(await readBody(response, MAX_BYTES)) } catch (error) {
      if (error instanceof TypeError || ['AbortError', 'TimeoutError'].includes(error?.name)) throw unavailable()
      if (!(error instanceof SyntaxError) && !(error instanceof ProxyError)) throw error
      throw invalid()
    }
    return { data: this.validate(data), etag: response.headers.get('etag') }
  }

  async assertActiveConnection () {
    const active = await this.registry.assertActiveConnection(this.scope)
    if ((await this.read()).data.migration) {
      throw new ProxyError(503, 'TENANT_STORAGE_MIGRATING', 'Files admission is fenced. Reconcile the connection migration; do not replay submissions.')
    }
    return active
  }

  async getUpload (owner, identifier, job = false) {
    await this.registry.assertErasureOpen(this.scope)
    const { data } = await this.read()
    if (data.migration?.phase === 'database') {
      throw new ProxyError(503, 'TENANT_STORAGE_MIGRATING', 'Files is fenced for Database migration. Existing outcomes were kept.')
    }
    const upload = data.uploads.find(item => (job ? item.jobId : item.uploadId) === identifier)
    if (!upload) throw new ProxyError(404, 'UPLOAD_NOT_FOUND', 'The job was not found.')
    if (upload.owner !== owner) throw new ProxyError(403, 'UPLOAD_NOT_OWNED', 'The upload belongs to another verified individual.')
    return upload
  }

  async fenceMigration (id, fencedAt) {
    const migration = { id, phase: 'fenced', fencedAt }
    if (!validMigration(migration)) throw invalid()
    await this.registry.assertActiveConnection(this.scope)
    return this.edit(data => {
      if (data.offboarding || (data.migration && data.migration.id !== id)) throw invalid()
      data.migration ??= migration
      return data.migration
    }, { migrationWrite: true })
  }

  async completeMigration (id, expectedETag) {
    return this.edit(data => {
      if (!data.migration || data.migration.id !== id) throw invalid()
      data.migration.phase = 'database'
    }, { migrationWrite: true, expectedETag })
  }

  async fenceOffboarding (jobId, fencedAt) {
    const fence = { jobId, fencedAt }
    if (!validOffboardingFence(fence)) throw invalid()
    await this.registry.assertOffboardingConnection(this.scope, jobId)
    await this.edit(data => {
      if (data.offboarding && data.offboarding.jobId !== jobId) throw invalid()
      data.offboarding ??= fence
      for (const item of data.uploads) {
        if (item.state !== 'queued') continue
        item.state = 'failed'
        item.error = {
          code: 'TENANT_OFFBOARDING_CANCELLED', message: 'Offboarding cancelled this upload before a worker claimed it.',
          retryable: false, reconciliationRequired: false
        }
      }
    })
  }

  async edit (change, { admission = false, migrationWrite = false, expectedETag } = {}) {
    const permit = await this.registry.claimMetadataWrite(this.scope)
    try {
      return await this.editWithPermit(change, { admission, migrationWrite, expectedETag }, permit)
    } finally {
      if (!permit.uncertain) await this.registry.releaseMetadataWrite(this.scope, permit)
    }
  }

  async importAssociation (intent) {
    return this.edit(data => {
      const saved = data.intents.find(item => item.owner === intent.owner && item.submissionId === intent.submissionId)
      if (saved) return assertReconnection(saved, intent)
      if (data.intents.length >= MAX_INTENTS) {
        throw new ProxyError(507, 'TENANT_TRACKING_QUOTA_EXCEEDED', 'Retained submission capacity is full. Existing links were kept.')
      }
      data.intents.push(intent)
      return intent
    }, { admission: true })
  }

  async editWithPermit (change, { admission, migrationWrite, expectedETag }, permit) {
    for (let attempt = 0; attempt < METADATA_WRITE_ATTEMPTS; attempt++) {
      const { data, etag } = await this.read()
      if (expectedETag !== undefined && etag !== expectedETag) {
        throw new ProxyError(409, 'MIGRATION_SNAPSHOT_CHANGED', 'The fenced source changed before cutover. Existing records were kept.')
      }
      const fence = data.offboarding && JSON.stringify(data.offboarding)
      const migration = data.migration && JSON.stringify(data.migration)
      if (!migrationWrite && (data.migration?.phase === 'database' || (admission && migration))) {
        throw new ProxyError(503, 'TENANT_STORAGE_MIGRATING', 'Files is fenced for Database migration. Existing outcomes were kept.')
      }
      if (admission && fence) {
        throw new ProxyError(403, 'TENANT_CONNECTION_SUSPENDED', 'The upload ledger is fenced for offboarding. Existing outcomes must be reconciled, not replayed.')
      }
      const before = data.intents.map(item => item.uploadId)
      const result = change(data)
      if (!migrationWrite && JSON.stringify(data.migration) !== (migration || undefined)) throw invalid()
      if (fence && JSON.stringify(data.offboarding) !== fence) throw invalid()
      for (const item of data.uploads) {
        let intent = data.intents.find(value => value.uploadId === item.uploadId)
        if (!intent) {
          if (data.intents.some(value => value.owner === item.owner && value.submissionId === item.submissionId)) {
            throw new ProxyError(409, 'TENANT_SUBMISSION_REPLAY_BLOCKED', 'This submission already has a retained intent. Reconcile it; do not create a replacement.')
          }
          if (data.intents.length >= MAX_INTENTS) {
            throw new ProxyError(507, 'TENANT_TRACKING_QUOTA_EXCEEDED', 'Retained submission capacity is full. Publisher lifecycle cleanup is required before another upload.')
          }
          intent = { uploadId: item.uploadId, owner: item.owner, submissionId: item.submissionId,
            metadataDigest: this.metadataDigest(item), phase: 'prepared', createdAt: Date.now() }
          data.intents.push(intent)
        }
        if (['prepared', 'uploading', 'uploaded', 'uploadUnknown', 'failed'].includes(intent.phase)) {
          intent.phase = ({ open: 'prepared', queued: 'uploading', uploading: 'uploading',
            completed: 'uploaded', failed: 'failed', outcomeUnknown: 'uploadUnknown', deleting: 'cancelled' })[item.state]
        }
      }
      if (before.some(id => !data.intents.some(item => item.uploadId === id))) throw invalid()
      for (const intent of data.intents) {
        if (!data.uploads.some(item => item.uploadId === intent.uploadId)) intent.filesRemoved = true
      }
      this.validate(data)
      if (!migrationWrite) await this.registry.assertErasureOpen(this.scope)
      const body = JSON.stringify(data)
      if (Buffer.byteLength(body) > MAX_BYTES) {
        throw new ProxyError(507, 'TENANT_UPLOAD_METADATA_QUOTA_EXCEEDED', 'Tenant upload metadata capacity is full. No new mutation was committed.')
      }
      if (admission) await this.registry.assertActiveConnection(this.scope)
      let response
      try {
        response = await this.request(this.prefix + 'control.json', 'w', {
          method: 'PUT', headers: {
            'Content-Type': 'application/json', 'x-ms-blob-type': 'BlockBlob',
            ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' })
          }, body
        })
      } catch (error) { permit.uncertain = true; throw error }
      await response.body?.cancel()
      if (response.status === 201) return result
      if (![409, 412].includes(response.status)) { permit.uncertain = true; throw unavailable() }
    }
    throw new ProxyError(409, 'TENANT_UPLOAD_STORAGE_BUSY', 'Tenant upload metadata changed concurrently. Reconcile before explicitly retrying.')
  }

  async remove (id) {
    const intent = (await this.read()).data.intents.find(item => item.uploadId === id)
    if (!intent) throw invalid()
    if (intent.phase === 'attaching' && intent.attachmentAt + 120000 > Date.now()) {
      throw new ProxyError(409, 'TENANT_ATTACHMENT_ACTIVE', 'An attachment operation may still be using this upload. Keep its references.')
    }
    return super.remove(id)
  }
}

module.exports = { TenantUploadStore, scopeOf, uploadIdFor, assertReconnection, MAX_INTENTS, MAX_BYTES }
