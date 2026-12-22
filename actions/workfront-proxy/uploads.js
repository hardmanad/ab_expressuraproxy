const { randomUUID, createHash } = require('node:crypto')
const { Readable } = require('node:stream')
const { readBody } = require('../approval-proxy/transport')
const { UploadStore, objectKey, UUID } = require('./storage')
const { ProxyError, validateToken } = require('./validation')
const { requireSingleTenant } = require('../tenancy')
const { serviceMode } = require('../approval-proxy/validation')
const { time, setTimingContext } = require('../timing')

const WORKER_LIMIT_MS = 600000

function settings (config) {
  const value = config.upload
  if (!value || !Number.isSafeInteger(value.maxBytes) || value.maxBytes < 1 || value.maxBytes > 100 * 1024 ** 2 ||
      !Number.isInteger(value.capabilitySeconds) || value.capabilitySeconds < 30 || value.capabilitySeconds > 600 ||
      !Number.isInteger(value.allocationSeconds) || value.allocationSeconds < 900 || value.allocationSeconds > 86400 ||
      !Number.isInteger(value.retentionSeconds) || value.retentionSeconds < 3600 || value.retentionSeconds > 604800 ||
      !Number.isInteger(value.workerMs) || value.workerMs < 1000 || value.workerMs > 480000 ||
      !Number.isSafeInteger(value.userBytes) || value.userBytes < value.maxBytes ||
      !Number.isSafeInteger(value.orgBytes) || value.orgBytes < value.userBytes ||
      !Array.isArray(value.contentTypes) || !value.contentTypes.length ||
      value.contentTypes.some(type => typeof type !== 'string' || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(type))) {
    throw new ProxyError(500, 'CONFIGURATION_ERROR', 'Upload limits, expiry, retention, quotas and content types must be configured.')
  }
  const maxConcurrentPerUser = value.maxConcurrentPerUser === undefined ? 1 : value.maxConcurrentPerUser
  const maxConcurrentPerTenant = value.maxConcurrentPerTenant === undefined ? 2 : value.maxConcurrentPerTenant
  if (!Number.isInteger(maxConcurrentPerUser) || maxConcurrentPerUser < 1 ||
      !Number.isInteger(maxConcurrentPerTenant) || maxConcurrentPerTenant < maxConcurrentPerUser || maxConcurrentPerTenant > 50) {
    throw new ProxyError(500, 'CONFIGURATION_ERROR', 'Upload concurrency must use integer limits of 1 <= per-user <= per-tenant <= 50.')
  }
  return { ...value, maxConcurrentPerUser, maxConcurrentPerTenant }
}

function owned (data, owner, id, job = false) {
  const record = data.uploads.find(item => job ? item.jobId === id : item.uploadId === id)
  if (!record) throw new ProxyError(404, 'UPLOAD_NOT_FOUND', 'The staging allocation or job was not found.')
  if (record.owner !== owner) throw new ProxyError(403, 'UPLOAD_NOT_OWNED', 'The staging allocation belongs to another verified principal.')
  return record
}

function expired (record) {
  if (record.expiresAt <= Date.now()) throw new ProxyError(410, 'UPLOAD_EXPIRED', 'The staging allocation has expired.')
}

function jobData (record) {
  const result = {
    uploadId: record.uploadId, jobId: record.jobId, state: record.state, submissionId: record.submissionId,
    fileName: record.fileName, sizeBytes: record.sizeBytes
  }
  if (record.state === 'completed') result.handle = record.handle
  if (record.error) result.error = record.error
  if (record.attachment) result.attachment = record.attachment
  return result
}

async function dispatchWorker (config, input, fetch, environment = process.env) {
  if (!environment.__OW_API_KEY || !environment.__OW_API_HOST ||
      typeof environment.__OW_NAMESPACE !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(environment.__OW_NAMESPACE)) {
    throw new ProxyError(500, 'CONFIGURATION_ERROR', 'Runtime credentials and namespace are required for private worker invocation.')
  }
  const url = new URL(`/api/v1/namespaces/${environment.__OW_NAMESPACE}/actions/expressuraproxy/workfront-upload-worker?blocking=false`, environment.__OW_API_HOST)
  if (url.protocol !== 'https:') throw new ProxyError(500, 'CONFIGURATION_ERROR', 'Runtime must provide an HTTPS API host.')
  const response = await fetch(url, {
    method: 'POST', headers: {
      Authorization: 'Basic ' + Buffer.from(environment.__OW_API_KEY).toString('base64'),
      'Content-Type': 'application/json'
    }, body: JSON.stringify(input), redirect: 'manual', credentials: 'omit', signal: AbortSignal.timeout(5000)
  })
  const result = JSON.parse(await readBody(response, 64 * 1024))
  if (response.status !== 202 || typeof result.activationId !== 'string' || !/^[a-f0-9]{32}$/i.test(result.activationId)) {
    throw new ProxyError(502, 'UPLOAD_DISPATCH_UNKNOWN', 'Private worker dispatch could not be confirmed.', { reconciliationRequired: true })
  }
  return result.activationId
}

function createUploadService (config, dependencies = {}) {
  const tenant = require('../service-profile').sharedEngine(config) ? dependencies.tenant : undefined
  if (!tenant) requireSingleTenant(config, 'TENANT_UPLOADS_UNAVAILABLE', 'Tenant-scoped staging, quotas and private workers are not configured.')
  if (tenant) {
    require('./tenant-storage').scopeOf(config, tenant.context)
    if (!/^[a-f0-9]{64}$/.test(tenant.context.owner ?? '') || typeof tenant.verifyWorker !== 'function' ||
        typeof tenant.assertActiveConnection !== 'function') {
      throw new ProxyError(503, 'TENANT_UPLOADS_UNAVAILABLE', 'A server-verified upload principal and worker verifier are required.')
    }
  }
  const limits = settings(config)
  const fetch = dependencies.fetch ?? globalThis.fetch
  const dispatch = dependencies.dispatch ?? (input => dispatchWorker(config, input, fetch))
  const keyOf = dependencies.objectKey ?? objectKey
  let initialized
  async function store () {
    if (dependencies.store) return dependencies.store
    if (dependencies.createStore) return dependencies.createStore()
    initialized ??= dependencies.files
      ? Promise.resolve(dependencies.files)
      : require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } })
    return new UploadStore(await initialized, fetch)
  }

  async function authorize (revision) {
    return time('upload.authorize', () => checkAuthorization(revision))
  }

  async function checkAuthorization (revision) {
    if (!tenant) return undefined
    if (typeof tenant.authorize !== 'function') {
      throw new ProxyError(409, 'TENANT_SUBMISSION_NOT_READY', 'Tenant submissions remain disabled until all readiness services are available.')
    }
    const lease = await tenant.authorize(tenant.context)
    if (!lease || typeof lease.revision !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(lease.revision) ||
        !Number.isSafeInteger(lease.expiresAt) || lease.expiresAt <= Date.now() || lease.expiresAt > Date.now() + 300000) {
      throw new ProxyError(503, 'TENANT_READINESS_UNVERIFIED', 'A current server-generated readiness decision is required.')
    }
    if (revision !== undefined && revision !== lease.revision) {
      throw new ProxyError(409, 'TENANT_READINESS_CHANGED', 'Submission readiness changed. Reconcile this upload before continuing.')
    }
    await tenant.assertActiveConnection()
    return lease
  }

  async function readUpload (storage, owner, id, job = false) {
    return time('upload.metadata-read', async () =>
      storage.getUpload ? storage.getUpload(owner, id, job) : owned((await storage.read()).data, owner, id, job))
  }

  async function updateUpload (storage, owner, id, change, options = {}) {
    return time('upload.metadata-update', () => {
      if (storage.updateUpload) return storage.updateUpload(owner, id, change, options)
      return storage.edit(data => {
        const item = owner === undefined ? data.uploads.find(value => value.uploadId === id) : owned(data, owner, id, options.job)
        if (!item) throw new ProxyError(404, 'UPLOAD_NOT_FOUND', 'The job was not found.')
        return change(item)
      }, options)
    })
  }

  async function capability (storage, owner, id, lease) {
    const record = await updateUpload(storage, owner, id, item => {
      expired(item)
      if (item.inlineDigest) throw new ProxyError(409, 'UPLOAD_SOURCE_CONFLICT', 'Inline allocations cannot issue staging capabilities.')
      if (tenant && item.readinessRevision !== lease.revision) {
        throw new ProxyError(409, 'TENANT_READINESS_CHANGED', 'Submission readiness changed. Keep this upload reference.')
      }
      if (item.state !== 'open') throw new ProxyError(409, 'UPLOAD_CLOSED', 'Upload capabilities cannot be refreshed after finish or deletion begins.')
      const seconds = Math.min(limits.capabilitySeconds, Math.floor((item.expiresAt - Date.now()) / 1000))
      if (seconds < 1) expired({ expiresAt: 0 })
      item.capabilityExpiresAt = Math.max(item.capabilityExpiresAt ?? 0, Date.now() + (seconds + 60) * 1000)
      return { ...item, seconds }
    }, { admission: Boolean(tenant) })
    const signed = await storage.capability(keyOf(id, 'staging'), 'w', record.seconds)
    const latest = await readUpload(storage, owner, id)
    expired(latest)
    if (latest.state !== 'open') throw new ProxyError(409, 'UPLOAD_CLOSED', 'Staging closed while a capability was being issued.')
    if (tenant) await tenant.assertActiveConnection()
    return {
      uploadId: id, fileName: record.fileName, sizeBytes: record.sizeBytes,
      upload: {
        url: signed.url, protocol: 'azure-block-blob-put', method: 'PUT',
        headers: { 'Content-Type': record.contentType, 'x-ms-blob-type': 'BlockBlob' },
        successStatuses: [201], expiresAt: new Date(signed.expiresAt).toISOString()
      }
    }
  }

  async function handle (input, owner, token) {
    setTimingContext({ submissionId: input.submissionId, uploadId: input.uploadId,
      transferId: input.transferId, jobId: input.jobId })
    return time('upload.operation', () => handleOperation(input, owner, token))
  }

  async function handleOperation (input, owner, token) {
    if (!/^[a-f0-9]{64}$/.test(owner)) throw new ProxyError(503, 'IMS_PRINCIPAL_UNAVAILABLE', 'A verified individual owner is required.')
    if (tenant && owner !== tenant.context.owner) throw new ProxyError(403, 'UPLOAD_NOT_OWNED', 'The upload belongs to another verified individual.')
    if (tenant && input.operation === 'finishUpload' && input.tokenType !== 'Bearer') {
      throw new ProxyError(403, 'WORKFRONT_IDENTITY_MISMATCH', 'Tenant transfers require the individual IMS grant.')
    }
    const lease = ['prepareUpload', 'refreshUpload', 'finishUpload'].includes(input.operation) ? await authorize() : undefined
    const storage = await store()
    if (input.operation === 'prepareUpload') {
      const { created, record } = await allocate(storage, owner, input, lease)
      return { statusCode: created ? 201 : 200,
        data: await time('upload.capability', () => capability(storage, owner, record.uploadId, lease)) }
    }
    if (input.operation === 'refreshUpload') return { statusCode: 200, data: await capability(storage, owner, input.uploadId, lease) }
    if (input.operation === 'getUploadStatus') {
      const stale = item => (item.state === 'queued' && Date.now() > item.queuedAt + WORKER_LIMIT_MS) ||
        (item.state === 'uploading' && Date.now() > item.startedAt + WORKER_LIMIT_MS + 120000)
      let record = await readUpload(storage, owner, input.jobId, true)
      if (stale(record)) record = await updateUpload(storage, owner, input.jobId, item => {
        if (stale(item)) {
          item.state = 'outcomeUnknown'
          item.error = { code: 'UPLOAD_WORKER_STALE', message: 'The worker did not confirm completion. Reconcile before another upload.', reconciliationRequired: true, retryable: false }
        }
        return item
      }, { job: true })
      return { statusCode: 200, data: jobData(record) }
    }
    if (input.operation === 'deleteUpload') {
      const record = await updateUpload(storage, owner, input.uploadId, item => {
        if (['queued', 'uploading'].includes(item.state)) throw new ProxyError(409, 'UPLOAD_ACTIVE', 'An active worker may still need these files.')
        if (item.state === 'outcomeUnknown' && Date.now() < (item.startedAt ?? item.queuedAt) + WORKER_LIMIT_MS + 120000) {
          throw new ProxyError(409, 'UPLOAD_ACTIVE', 'The uncertain worker execution window has not ended.')
        }
        item.state = 'deleting'
        return item
      })
      if (Date.now() < (record.capabilityExpiresAt ?? 0)) {
        throw new ProxyError(409, 'UPLOAD_CAPABILITY_ACTIVE', 'Staging is closed. Wait for its last write capability to expire before deletion.',
          { retryAfterSeconds: Math.ceil((record.capabilityExpiresAt - Date.now()) / 1000) })
      }
      await storage.remove(input.uploadId)
      if (storage.removeUploadRecord) await storage.removeUploadRecord(owner, input.uploadId)
      else await storage.edit(data => { data.uploads = data.uploads.filter(item => item.uploadId !== input.uploadId) })
      return { statusCode: 200, data: { uploadId: input.uploadId, deleted: true } }
    }
    if (input.operation !== 'finishUpload') throw new ProxyError(400, 'UNSUPPORTED_OPERATION', 'Unsupported staging operation.')
    validateToken(token)
    if (!dependencies.dispatch && (!process.env.__OW_API_KEY || !process.env.__OW_API_HOST)) {
      throw new ProxyError(500, 'CONFIGURATION_ERROR', 'Runtime credentials are required for private worker invocation.')
    }
    const current = await readUpload(storage, owner, input.uploadId)
    if (current.inlineDigest) throw new ProxyError(409, 'UPLOAD_SOURCE_CONFLICT', 'Inline allocations cannot dispatch staged transfers.')
    if (current.jobId && (!storage.claimDispatch || current.transferId !== input.transferId || current.dispatchConfirmed)) {
      return existingJob(current, input.transferId)
    }
    let jobId = current.jobId ?? randomUUID()
    let record = current
    if (!current.jobId) {
      expired(current)
      const props = await time('upload.staging-verify', () => storage.properties(input.uploadId))
      if (props.sizeBytes !== current.sizeBytes) throw new ProxyError(409, 'UPLOAD_SIZE_MISMATCH', 'Actual staging size does not match sizeBytes.')
      record = await queue(storage, owner, input, props, jobId, lease)
    }
    if (storage.claimDispatch) {
      jobId = record.jobId
      if (!await storage.claimDispatch(owner, input.uploadId, jobId)) return existingJob(await readUpload(storage, owner, input.uploadId), input.transferId)
    }
    if (record.jobId !== jobId) return existingJob(record, input.transferId)
    setTimingContext(record)
    if (tenant) await tenant.assertActiveConnection()
    try {
      await time('upload.dispatch', () => dispatch({ uploadId: input.uploadId, jobId, tokenType: input.tokenType, accessToken: token,
        ...(tenant ? { tenant: {
          organizationId: tenant.context.organizationId, tenantId: tenant.context.tenantId, connectionId: tenant.context.connectionId
        } } : {}) }))
      await updateUpload(storage, owner, input.uploadId, item => {
        if (item.jobId === jobId) item.dispatchConfirmed = true
      })
    } catch (error) {
      await updateUpload(storage, owner, input.uploadId, item => {
        if (item.state === 'queued' && item.jobId === jobId) {
          item.state = 'outcomeUnknown'
          item.error = { code: 'UPLOAD_DISPATCH_UNKNOWN', message: 'Dispatch may have succeeded. Poll status; do not dispatch again.', retryable: false, reconciliationRequired: true }
        }
      })
      throw new ProxyError(502, 'UPLOAD_DISPATCH_UNKNOWN', 'Dispatch may have succeeded. Poll getUploadStatus using the returned jobId; never repeat the transfer.',
        { reconciliationRequired: true, jobId })
    }
    return { statusCode: 202, data: { uploadId: input.uploadId, jobId, state: 'queued', statusOperation: 'getUploadStatus' } }
  }

  async function allocate (storage, owner, input, lease) {
    if (storage.allocateUpload) {
      const allocation = await time('upload.allocate', () => storage.allocateUpload(owner, input, lease, limits))
      setTimingContext(allocation.record)
      return allocation
    }
    let created = true
    const record = await time('upload.allocate', () => storage.edit(data => {
      const existing = data.uploads.find(item => item.owner === owner && item.submissionId === input.submissionId)
      if (existing) {
        if (existing.fileName !== input.fileName || existing.sizeBytes !== input.sizeBytes || existing.contentType !== input.contentType ||
            (tenant && storage.metadataDigest(existing) !== storage.metadataDigest(input))) {
          throw new ProxyError(409, 'UPLOAD_SUBMISSION_CONFLICT', 'submissionId was already used for different file metadata.')
        }
        created = false
        return existing
      }
      const userBytes = data.uploads.filter(item => item.owner === owner).reduce((sum, item) => sum + item.sizeBytes, 0)
      const orgBytes = data.uploads.reduce((sum, item) => sum + item.sizeBytes, 0)
      if (data.uploads.length >= 50 || userBytes + input.sizeBytes > limits.userBytes || orgBytes + input.sizeBytes > limits.orgBytes) {
        throw new ProxyError(507, 'STORAGE_QUOTA_EXCEEDED', 'Staging allocation or reserved-byte quota is full. Clean up previous allocations.')
      }
      const item = {
        uploadId: randomUUID(), owner, submissionId: input.submissionId, fileName: input.fileName,
        contentType: input.contentType, sizeBytes: input.sizeBytes, state: 'open',
        ...(input.attachment ? { attachment: input.attachment } : {}),
        ...(input.inlineDigest ? { inlineDigest: input.inlineDigest } : {}),
        expiresAt: Date.now() + limits.allocationSeconds * 1000,
        retainUntil: Date.now() + limits.retentionSeconds * 1000,
        ...(tenant ? { readinessRevision: lease.revision } : {})
      }
      data.uploads.push(item)
      return item
    }, { admission: Boolean(tenant) }))
    setTimingContext(record)
    return { created, record }
  }

  async function queue (storage, owner, input, props, jobId, lease) {
    return time('upload.queue', () => storage.queueUpload
      ? storage.queueUpload(owner, input, props, jobId, lease) : storage.edit(data => {
      const item = owned(data, owner, input.uploadId)
      expired(item)
      if (item.jobId) return item
      if (item.state !== 'open') throw new ProxyError(409, 'UPLOAD_CLOSED', 'The allocation is not open.')
      if (tenant) {
        if (item.readinessRevision !== lease.revision) throw new ProxyError(409, 'TENANT_READINESS_CHANGED', 'Submission readiness changed. Keep this upload reference.')
        const active = data.uploads.filter(value => ['queued', 'uploading'].includes(value.state) ||
          (value.state === 'outcomeUnknown' && Date.now() < (value.startedAt ?? value.queuedAt) + WORKER_LIMIT_MS + 120000))
        if (active.length >= limits.maxConcurrentPerTenant ||
            active.filter(value => value.owner === owner).length >= limits.maxConcurrentPerUser) {
          throw new ProxyError(429, 'TENANT_UPLOAD_BUSY', 'The user or connection upload execution limit is full.')
        }
      }
      Object.assign(item, { jobId, transferId: input.transferId, sourceETag: props.etag, state: 'queued', queuedAt: Date.now(), dispatchConfirmed: false })
      return item
      }, { admission: Boolean(tenant) }))
  }

  function existingJob (record, transferId) {
    if (record.transferId !== transferId) throw new ProxyError(409, 'UPLOAD_TRANSFER_CONFLICT', 'This allocation already has a different transfer.')
    if (!record.dispatchConfirmed) throw new ProxyError(409, 'UPLOAD_DISPATCH_UNCONFIRMED', 'Dispatch is in progress or uncertain. Poll getUploadStatus; do not dispatch again.', { jobId: record.jobId, reconciliationRequired: record.state === 'outcomeUnknown' })
    return { statusCode: 200, data: jobData(record) }
  }

  async function runInline (input, owner, token) {
    if (!tenant || owner !== tenant.context.owner || input.tokenType !== 'Bearer') {
      throw new ProxyError(403, 'WORKFRONT_IDENTITY_MISMATCH', 'Inline uploads require the verified tenant principal.')
    }
    validateToken(token)
    const bytes = Buffer.from(input.contentBase64, 'base64')
    const inlineDigest = createHash('sha256').update(bytes).digest('hex')
    const lease = await authorize()
    const storage = await store()
    let { record } = await allocate(storage, owner, { ...input, inlineDigest }, lease)
    if (!record.jobId) {
      expired(record)
      record = await queue(storage, owner, { uploadId: record.uploadId, transferId: input.submissionId },
        { etag: inlineDigest }, randomUUID(), lease)
    }
    setTimingContext(record)
    const outcome = await runWorker({
      uploadId: record.uploadId, jobId: record.jobId, tokenType: 'Bearer', accessToken: token
    }, bytes)
    return { ...outcome, uploadId: record.uploadId, submissionId: record.submissionId }
  }

  async function runWorker (input, inlineBytes) {
    if (Object.keys(input).some(key => !['uploadId', 'jobId', 'tokenType', 'accessToken'].includes(key)) ||
        !UUID.test(input.uploadId ?? '') || !UUID.test(input.jobId ?? '') || !['Bearer', 'sessionID'].includes(input.tokenType)) {
      throw new ProxyError(400, 'INVALID_INPUT', 'Invalid private worker input.')
    }
    validateToken(input.accessToken)
    setTimingContext(input)
    if (tenant) {
      if (input.tokenType !== 'Bearer') throw new ProxyError(403, 'WORKFRONT_IDENTITY_MISMATCH', 'Tenant workers require an individual IMS grant.')
      if (inlineBytes === undefined) await time('worker.identity', () => tenant.verifyWorker(input.accessToken))
    }
    const storage = await store()
    const record = await updateUpload(storage, tenant?.context.owner, input.uploadId, item => {
      if (item.jobId !== input.jobId) throw new ProxyError(404, 'UPLOAD_NOT_FOUND', 'The job was not found.')
      if (tenant && item.owner !== tenant.context.owner) throw new ProxyError(403, 'UPLOAD_NOT_OWNED', 'The worker principal does not own this job.')
      if (item.inlineDigest !== undefined
        ? !Buffer.isBuffer(inlineBytes) || inlineBytes.length !== item.sizeBytes ||
          createHash('sha256').update(inlineBytes).digest('hex') !== item.inlineDigest
        : inlineBytes !== undefined) {
        throw new ProxyError(409, 'UPLOAD_SOURCE_CONFLICT', 'The transfer source does not match this allocation.')
      }
      if (item.state !== 'queued') return null
      if (Date.now() > item.queuedAt + WORKER_LIMIT_MS) throw new ProxyError(409, 'UPLOAD_WORKER_STALE', 'The queued job has expired.')
      item.state = 'uploading'
      item.startedAt = Date.now()
      return { ...item }
    }, { admission: Boolean(tenant) })
    if (!record) return { jobId: input.jobId, claimed: false }
    setTimingContext({ ...record, queueWaitMs: Math.max(0, record.startedAt - record.queuedAt) })
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), inlineBytes === undefined ? limits.workerMs : Math.min(limits.workerMs, 30000))
    let stream
    let body
    let attempted = false
    let outcome
    try {
      await authorize(record.readinessRevision)
      if (inlineBytes === undefined) await time('upload.seal', () => storage.seal(record, controller.signal))
      stream = await time('upload.stream-open', () => inlineBytes === undefined
        ? storage.files.createReadStream(keyOf(record.uploadId, 'sealed')) : Readable.from([inlineBytes]))
      stream.on('error', () => controller.abort())
      controller.signal.addEventListener('abort', () => stream.destroy(new Error('Transfer deadline exceeded')), { once: true })
      controller.signal.throwIfAborted()
      const boundary = 'wf-' + randomUUID()
      const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="uploadedFile"; filename="${record.fileName}"\r\nContent-Type: ${record.contentType}\r\n\r\n`)
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
      let bodyComplete = false
      async function * multipart () {
        yield head
        let bytes = 0
        for await (const chunk of stream) {
          controller.signal.throwIfAborted()
          bytes += chunk.byteLength
          if (bytes > record.sizeBytes) throw new Error('Sealed stream size changed')
          yield chunk
        }
        if (bytes !== record.sizeBytes) throw new Error('Incomplete sealed stream')
        yield tail
        bodyComplete = true
      }
      body = Readable.from(multipart())
      body.on('error', () => controller.abort())
      if (tenant) {
        await time('worker.identity-recheck', () => tenant.verifyWorker(input.accessToken, true))
        await authorize(record.readinessRevision)
        controller.signal.throwIfAborted()
      }
      attempted = true
      const response = await time('upload.workfront-transfer', () => fetch(`https://${config.host}/attask/api/v${config.version}/upload`, {
        method: 'POST', headers: {
          Accept: 'application/json', 'Content-Type': 'multipart/form-data; boundary=' + boundary,
          'Content-Length': String(head.length + record.sizeBytes + tail.length),
          ...(input.tokenType === 'Bearer' ? { Authorization: 'Bearer ' + input.accessToken } : { SessionID: input.accessToken })
        }, body, duplex: 'half', signal: controller.signal, redirect: 'manual', credentials: 'omit'
      }))
      if (response.status < 200 || response.status >= 300) {
        await response.body?.cancel()
        if (response.status >= 400 && response.status < 500 && response.status !== 408) {
          throw new ProxyError(response.status, 'WORKFRONT_UPLOAD_REJECTED', 'Workfront rejected the file upload.', { upstreamStatus: response.status })
        }
        throw new Error('Unconfirmed Workfront upload')
      }
      const result = await time('upload.workfront-response', async () => JSON.parse(await readBody(response, 64 * 1024)))
      if (result && typeof result === 'object' && Object.hasOwn(result, 'error')) {
        throw new ProxyError(400, 'WORKFRONT_UPLOAD_REJECTED', 'Workfront rejected the upload.', { upstreamStatus: response.status })
      }
      const handle = result?.data?.handle ?? result?.handle
      if (!bodyComplete || typeof handle !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(handle) || handle.includes(input.accessToken)) {
        throw new Error('Workfront did not confirm an upload handle')
      }
      outcome = { state: 'completed', handle }
    } catch (error) {
      const uncertain = attempted && !(error instanceof ProxyError && error.code === 'WORKFRONT_UPLOAD_REJECTED')
      outcome = {
        state: uncertain ? 'outcomeUnknown' : 'failed',
        error: {
          code: uncertain ? 'WORKFRONT_UPLOAD_OUTCOME_UNKNOWN' : error instanceof ProxyError ? error.code : 'UPLOAD_TRANSFER_FAILED',
          message: uncertain ? 'Workfront may have accepted the file. Reconcile before another transfer.' : 'The file could not be sealed or transferred.',
          retryable: false, reconciliationRequired: uncertain
        }
      }
    } finally {
      clearTimeout(timer)
      body?.destroy()
      stream?.destroy()
    }
    await updateUpload(storage, tenant?.context.owner, input.uploadId, item => {
      if (item.jobId !== input.jobId || item.state !== 'uploading') throw new ProxyError(409, 'UPLOAD_STATE_CONFLICT', 'Worker completion could not be committed.')
      Object.assign(item, outcome, { retainUntil: Date.now() + limits.retentionSeconds * 1000 })
    })
    return { jobId: input.jobId, ...outcome }
  }

  async function cleanup () {
    const storage = await store()
    if (storage.cleanupUploads) return storage.cleanupUploads()
    await storage.edit(data => {
      for (const item of data.uploads) {
        if ((item.state === 'queued' && Date.now() > item.queuedAt + WORKER_LIMIT_MS) ||
            (item.state === 'uploading' && Date.now() > item.startedAt + WORKER_LIMIT_MS + 120000)) {
          item.state = 'outcomeUnknown'
          item.error = { code: 'UPLOAD_WORKER_STALE', message: 'Worker completion is unconfirmed. Reconcile before another upload.', retryable: false, reconciliationRequired: true }
        }
      }
    })
    const candidates = (await storage.read()).data.uploads.filter(item => {
      if (Date.now() < (item.capabilityExpiresAt ?? 0)) return false
      if (['queued', 'uploading'].includes(item.state)) return false
      if (item.state === 'outcomeUnknown' && Date.now() < (item.startedAt ?? item.queuedAt) + WORKER_LIMIT_MS + 120000) return false
      return item.state === 'deleting' || (item.state === 'open' ? item.expiresAt : item.retainUntil) <= Date.now()
    }).slice(0, 10)
    let deleted = 0
    for (const candidate of candidates) {
      await storage.edit(data => {
        const item = data.uploads.find(value => value.uploadId === candidate.uploadId)
        if (!item || item.state !== candidate.state || item.capabilityExpiresAt !== candidate.capabilityExpiresAt) {
          throw new ProxyError(409, 'UPLOAD_STATE_CONFLICT', 'Cleanup lost its staging claim.')
        }
        item.state = 'deleting'
      })
      await storage.remove(candidate.uploadId)
      await storage.edit(data => { data.uploads = data.uploads.filter(item => item.uploadId !== candidate.uploadId) })
      deleted++
    }
    return { deleted }
  }

  async function recordAttachmentError (uploadId, jobId, error) {
    await updateUpload(await store(), tenant.context.owner, uploadId, item => {
      if (item.jobId !== jobId || item.state !== 'completed' || !item.attachment) {
        throw new ProxyError(409, 'UPLOAD_STATE_CONFLICT', 'Attachment failure could not be recorded.')
      }
      item.error = error
    })
  }
  return { handle, runWorker, runInline, cleanup, authorize, recordAttachmentError }
}

module.exports = { createUploadService, settings, dispatchWorker, WORKER_LIMIT_MS }
