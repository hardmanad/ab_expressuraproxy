const { createHash } = require('node:crypto')
const { UploadStore, UUID } = require('./storage')
const { ProxyError, validWorkerAttachment } = require('./validation')
const { connectionIsValid, TenantRegistry } = require('../tenant-registry')
const { readBody } = require('../approval-proxy/transport')
const { validAuthorityMarker } = require('../database/markers')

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

  async request (...args) {
    try {
      return await super.request(...args)
    } catch (error) {
      if (error instanceof TypeError || ['AbortError', 'TimeoutError'].includes(error?.name)) throw unavailable()
      throw error
    }
  }

  validate (data) {
    if (!only(data, ['version', 'scope', 'uploads', 'intents']) || data.version !== 1 ||
        JSON.stringify(data.scope) !== JSON.stringify(this.scope) ||
        !Array.isArray(data.uploads) || data.uploads.length > 1 ||
        !Array.isArray(data.intents) || data.intents.length !== 1 ||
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
    return data
  }

  metadataDigest (item) {
    return hash(JSON.stringify([item.fileName, item.contentType, item.sizeBytes,
      ...(item.attachment ? [[item.attachment.projectId, item.attachment.documentId ?? null, item.attachment.expectedVersionId ?? null]] : []),
      ...(item.inlineDigest ? [item.inlineDigest] : [])]))
  }

  async readAuthority () {
    const response = await this.request(this.prefix + 'control.json', 'r', { headers: { 'Cache-Control': 'no-cache' } })
    if (response.status === 404) {
      await response.body?.cancel()
      return { marker: null, etag: null }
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
    if (data?.version !== 1 || JSON.stringify(data.scope) !== JSON.stringify(this.scope) ||
        (data.migration !== undefined && !validAuthorityMarker(data.migration))) throw invalid()
    return { marker: data.migration ?? null, etag: response.headers.get('etag') }
  }

  async initializeAuthority (marker) {
    if (!validAuthorityMarker(marker) || marker.phase !== 'database') throw invalid()
    const current = await this.readAuthority()
    if (current.marker) {
      if (JSON.stringify(current.marker) !== JSON.stringify(marker)) throw invalid()
      return
    }
    if (current.etag !== null) throw invalid()
    const permit = await this.registry.claimMetadataWrite(this.scope)
    try {
      const body = JSON.stringify({ version: 1, scope: this.scope, migration: marker })
      let response
      try {
        response = await this.request(this.prefix + 'control.json', 'w', {
          method: 'PUT', headers: {
            'Content-Type': 'application/json', 'x-ms-blob-type': 'BlockBlob', 'If-None-Match': '*'
          }, body
        })
      } catch (error) { permit.uncertain = true; throw error }
      await response.body?.cancel()
      if (response.status === 201) return
      if (![409, 412].includes(response.status)) { permit.uncertain = true; throw unavailable() }
      const saved = await this.readAuthority()
      if (JSON.stringify(saved.marker) !== JSON.stringify(marker)) throw invalid()
    } finally {
      if (!permit.uncertain) await this.registry.releaseMetadataWrite(this.scope, permit)
    }
  }
}

module.exports = { TenantUploadStore, scopeOf, uploadIdFor, assertReconnection }
