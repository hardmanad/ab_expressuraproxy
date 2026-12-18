const { randomUUID, createHash } = require('node:crypto')
const { serviceMode } = require('../approval-proxy/validation')
const { ProxyError, ESM_API_VERSION, validateInput, validateToken } = require('./validation')
const { UUID } = require('./storage')
const { TenantUploadStore, scopeOf } = require('./tenant-storage')
const { createUploadService } = require('./uploads')
const { findTenantConnection, resolveTenantContext } = require('../tenancy')
const { verifyWorkfrontIdentity, assertRegisteredBinding } = require('./tenant-setup')
const { ORGANIZATION } = require('../tenant-registry')
const { tenantReadiness, enabled } = require('../tenant-readiness')
const { time } = require('../timing')

const ID = /^[a-fA-F0-9]{32}$/
const RECORD_ID = /^[A-Za-z0-9_-]{16,128}$/
const only = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => fields.includes(key))
const invalid = () => new ProxyError(400, 'INVALID_INPUT', 'Supply only the documented tenant upload identifiers.')
const unknown = (refs = {}, status = 502) => new ProxyError(status, 'TENANT_ATTACHMENT_UNCONFIRMED',
  `Attachment or tracking could not be confirmed. Keep the known references and reconcile this intent; never repeat document creation.${refs.documentId ? ` Workfront document: ${refs.documentId}.` : ''}${refs.documentVersionId ? ` Workfront version: ${refs.documentVersionId}.` : ''}`,
  { reconciliationRequired: true, ...refs })

function workerInput (input) {
  if (!only(input, ['uploadId', 'jobId', 'tokenType', 'accessToken', 'tenant']) ||
      !UUID.test(input.uploadId ?? '') || !UUID.test(input.jobId ?? '') || input.tokenType !== 'Bearer' ||
      !only(input.tenant, ['organizationId', 'tenantId', 'connectionId']) ||
      !ORGANIZATION.test(input.tenant.organizationId ?? '') ||
      !RECORD_ID.test(input.tenant.tenantId ?? '') || !RECORD_ID.test(input.tenant.connectionId ?? '')) throw invalid()
  validateToken(input.accessToken)
  return input.tenant
}

async function workerContext (config, tenant, token, dependencies = {}) {
  validateToken(token)
  const headers = { authorization: `Bearer ${token}`, 'x-gw-ims-org-id': tenant.organizationId }
  const services = dependencies.identityServices?.(headers) ??
    require('./index').createIdentityServices(headers, config, dependencies.fetch ?? globalThis.fetch, randomUUID())
  await services.verifyIndividual(headers)
  const connection = await findTenantConnection(tenant.organizationId, config, dependencies)
  assertRegisteredBinding(connection, {
    organizationId: tenant.organizationId, host: connection?.host, customerId: connection?.customerId
  })
  if (connection.tenantId !== tenant.tenantId || connection.connectionId !== tenant.connectionId) {
    throw new ProxyError(403, 'TENANT_CONNECTION_MISMATCH', 'The private job belongs to another registered connection.')
  }
  const binding = await verifyWorkfrontIdentity(headers, connection.host, config, services)
  assertRegisteredBinding(connection, binding)
  return resolveTenantContext(headers, config, {
    findActiveConnection: async () => connection,
    verifyTenantPrincipal: async () => ({ subject: binding.subject, organizationIds: [binding.organizationId] })
  })
}

function createTenantUploadService (config, context, dependencies = {}) {
  if (serviceMode(config) !== 'multiTenant') throw new ProxyError(503, 'TENANT_UPLOADS_UNAVAILABLE', 'Use tenant upload services only in the multiTenant profile.')
  const layout = new TenantUploadStore(config, context)
  const tenant = { organizationId: context.organizationId, tenantId: context.tenantId, connectionId: context.connectionId }
  const fetch = dependencies.fetch ?? globalThis.fetch
  let initialized
  async function storage () {
    initialized ??= dependencies.store ? Promise.resolve(dependencies.store)
      : (dependencies.files ? Promise.resolve(dependencies.files)
        : require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } }))
        .then(files => new TenantUploadStore(config, context, files, dependencies.storageFetch ?? fetch))
    return initialized
  }
  async function verifyWorker (token, fresh = false) {
    if (!fresh && dependencies.verifiedWorkerToken === token) return
    const actual = await time('tenant.worker-identity', () => dependencies.verifyWorker
      ? dependencies.verifyWorker(token) : workerContext(config, tenant, token, dependencies))
    if (actual?.owner !== context.owner || JSON.stringify(scopeOf(config, actual)) !== JSON.stringify(layout.scope)) {
      throw new ProxyError(403, 'WORKFRONT_IDENTITY_MISMATCH', 'The individual grant does not own this tenant upload.')
    }
  }
  const tenantConfig = { ...config, host: context.host, imsOrg: context.organizationId }
  const readiness = dependencies.authorize ?? (enabled(config) ? () => tenantReadiness(config, context, dependencies) : undefined)
  let initialReadiness = dependencies.initialReadiness
  const service = createUploadService(tenantConfig, {
    fetch, dispatch: dependencies.dispatch, createStore: storage,
    objectKey: (id, kind) => layout.objectKey(id, kind),
    tenant: { context, verifyWorker, assertActiveConnection: async () => (await storage()).assertActiveConnection(),
      authorize: readiness && (() => {
        if (initialReadiness === undefined) return readiness()
        const lease = initialReadiness
        initialReadiness = undefined
        return lease
      }) }
  })
  async function rest (method, path, query, body, token, version = tenantConfig.version) {
    if (dependencies.rest) return dependencies.rest(method, path, query, body, token, version)
    const request = validateInput({ operation: 'apiRequest', tokenType: 'Bearer', method, path, query,
      ...(body === undefined ? {} : { body }) }, { ...tenantConfig, version }, true)
    return (await require('./index').apiRequest(request, token, fetch,
      method === 'POST' ? 30000 : config.timeout, randomUUID())).data
  }
  function intentFor (data, id) {
    const intent = data.intents.find(item => item.uploadId === id)
    if (!intent) throw new ProxyError(404, 'TENANT_SUBMISSION_NOT_FOUND', 'No retained submission intent was found.')
    if (intent.owner !== context.owner) throw new ProxyError(403, 'UPLOAD_NOT_OWNED', 'The submission belongs to another individual.')
    return intent
  }
  function status (intent) {
    return {
      uploadId: intent.uploadId, submissionId: intent.submissionId, phase: intent.phase,
      ...(intent.projectId ? { projectId: intent.projectId } : {}),
      ...(intent.documentId ? { documentId: intent.documentId } : {}),
      ...(intent.documentVersionId ? { documentVersionId: intent.documentVersionId } : {})
    }
  }

  async function snapshot (store, uploadId) {
    if (!store.getIntent) return (await store.read()).data
    const intent = await store.getIntent(uploadId, context.owner)
    return { intents: [intent], uploads: intent.upload ? [intent.upload] : [] }
  }
  async function changeIntent (store, identifier, change, options, bySubmission = false) {
    return time('tenant.intent-update', () => updateIntent(store, identifier, change, options, bySubmission))
  }
  async function updateIntent (store, identifier, change, options, bySubmission) {
    if (store.updateIntent) return store.updateIntent(identifier, context.owner, change, { ...options, bySubmission })
    return store.edit(data => {
      const item = bySubmission ? data.intents.find(item => item.owner === context.owner && item.submissionId === identifier)
        : intentFor(data, identifier)
      return change(item, data)
    }, options)
  }

  function confirmVersionIntent (item, result) {
    if (!ID.test(result?.ID ?? '') || !ID.test(result?.currentVersionID ?? '') ||
        !item || !['attaching', 'attached'].includes(item.phase) ||
        (item.phase === 'attached' && (item.documentId !== result.ID || item.documentVersionId !== result.currentVersionID)) ||
        (item.versionTarget && (item.versionTarget.documentId !== result.ID ||
          item.versionTarget.documentVersionId === result.currentVersionID))) throw unknown()
    Object.assign(item, { phase: 'attached', documentId: result.ID, documentVersionId: result.currentVersionID })
  }

  function attachmentInput (job) {
    return {
      operation: 'attachVersion', tokenType: 'Bearer', operationId: job.submissionId, submissionId: job.submissionId,
      projectId: job.attachment.projectId,
      ...(job.attachment.documentId ? { documentId: job.attachment.documentId, expectedVersionId: job.attachment.expectedVersionId } : {}),
      fileName: job.fileName, uploadId: job.uploadId, jobId: job.jobId
    }
  }
  async function completeAttachment (outcome, input, stage) {
    if (outcome.state !== 'completed') return outcome
    const { data: job } = await service.handle({ operation: 'getUploadStatus', jobId: input.jobId }, context.owner)
    if (!job.attachment) return outcome
    try {
      const versioning = require('./tenant-versioning').createTenantVersioningService(config, context, {
        uploads: { ...api, handle: service.handle }, token: input.accessToken, fetch,
        rest: (method, path, query, body, _timeout, version) => rest(method, path, query, body, input.accessToken, version)
      })
      const document = await time(stage, () => versioning.handle(attachmentInput(job)))
      return { ...outcome, document }
    } catch (error) {
      const rejected = error instanceof ProxyError && !error.reconciliationRequired && error.status >= 400 && error.status < 500
      await time(stage === 'worker.attach' ? 'worker.attachment-error' : 'upload.inline-attachment-error',
        () => service.recordAttachmentError(input.uploadId, input.jobId, {
        code: rejected ? error.code : 'VERSION_OUTCOME_UNKNOWN',
        message: rejected ? 'The document attachment was rejected. Check this submission before retrying.'
          : 'Document attachment could not be confirmed. Reconcile this submission before retrying.',
        retryable: false, reconciliationRequired: !rejected
      }))
      throw error
    }
  }
  const api = {
    storage,
    assertActiveConnection: async () => (await storage()).assertActiveConnection(),
    async handle (input, owner, token) {
      const request = validateInput(input, tenantConfig)
      if (request.operation === 'uploadInline') return time('upload.inline', async () => {
        const outcome = await service.runInline(request, owner, token)
        let completed
        if (outcome.claimed === false) {
          const { data } = await api.handle({ operation: 'getUploadStatus', jobId: outcome.jobId }, owner)
          completed = data
        } else {
          completed = await completeAttachment(outcome, {
            uploadId: outcome.uploadId, jobId: outcome.jobId, accessToken: token
          }, 'upload.inline-attach')
        }
        if (completed.state === 'completed' && completed.document) {
          return { statusCode: 200, data: {
            submissionId: outcome.submissionId, uploadId: outcome.uploadId, jobId: outcome.jobId,
            document: completed.document
          } }
        }
        if (completed.error) throw new ProxyError(completed.error.reconciliationRequired ? 502 : 400,
          completed.error.code, completed.error.message, {
            reconciliationRequired: completed.error.reconciliationRequired, jobId: outcome.jobId
          })
        throw new ProxyError(409, 'INLINE_UPLOAD_UNCONFIRMED',
          'This inline submission is already processing or unconfirmed. Reconcile its status; do not upload again.',
          { reconciliationRequired: true, jobId: outcome.jobId })
      }, request)
      if (!['prepareUpload', 'refreshUpload', 'finishUpload', 'getUploadStatus', 'deleteUpload'].includes(request.operation)) throw invalid()
      const response = await service.handle(request, owner, token)
      const job = response.data
      if (request.operation !== 'getUploadStatus' || job.state !== 'completed' || !job.attachment) return response
      const { TenantVersionStore } = require('./tenant-versioning')
      const { value: operation } = await new TenantVersionStore(api, context.owner).read('operation', job.submissionId)
      const fingerprint = createHash('sha256').update(JSON.stringify(attachmentInput(job))).digest('hex')
      if (operation && (operation.kind !== 'attachVersion' || operation.fingerprint !== fingerprint)) {
        throw new ProxyError(409, 'VERSION_CONFLICT', 'The worker attachment does not match this upload.', { reconciliationRequired: true })
      }
      if (operation?.state === 'completed') {
        const tracked = await api.submissionStatus(job.uploadId)
        if (tracked.phase === 'attached' && tracked.documentId === operation.result.ID &&
            tracked.documentVersionId === operation.result.currentVersionID) {
          const { error: ignored, ...confirmed } = job
          return { ...response, data: { ...confirmed, document: operation.result } }
        }
      }
      const { handle: ignored, ...pending } = job
      if (operation?.state === 'rejected') return { ...response, data: { ...pending, state: 'failed', error: {
        code: 'VERSION_ATTACHMENT_REJECTED', message: 'Document attachment was rejected. Check this submission before retrying.',
        retryable: false, reconciliationRequired: false
      } } }
      return { ...response, data: job.error
        ? { ...pending, state: job.error.reconciliationRequired ? 'outcomeUnknown' : 'failed' }
        : { ...pending, state: 'uploading' } }
    },
    async runWorker (input) {
      const expected = workerInput(input)
      if (Object.keys(tenant).some(key => expected[key] !== tenant[key])) {
        throw new ProxyError(403, 'TENANT_CONNECTION_MISMATCH', 'The private worker input does not match this connection.')
      }
      const { tenant: ignored, ...transfer } = input
      return completeAttachment(await service.runWorker(transfer), input, 'worker.attach')
    },
    cleanup: service.cleanup,
    authorize: service.authorize,
    async importAssociation (intent) {
      return (await storage()).importAssociation(intent)
    },
    async assertTrackedDocument (documentId, versionId) {
      const store = await storage()
      const intents = store.findTracked ? await store.findTracked(context.owner, documentId, versionId) : (await store.read()).data.intents
      if (!intents.some(item => item.owner === context.owner && item.phase === 'attached' &&
          item.documentId === documentId && (versionId === undefined || item.documentVersionId === versionId))) {
        throw new ProxyError(403, 'TENANT_DOCUMENT_NOT_TRACKED', 'Version operations require your own confirmed add-on attachment in this customer connection.')
      }
    },
    async verifyVersionGroup (group) {
      const store = await storage()
      const data = store.getIntentBySubmission ? null : (await store.read()).data
      for (const file of [...group.files, ...(group.excluded ?? [])]) {
        const intents = store.getIntentBySubmission ? [await store.getIntentBySubmission(file.submissionId, context.owner)] : data.intents
        if (!intents.some(item => item && item.owner === context.owner && item.phase === 'attached' &&
            item.submissionId === file.submissionId && item.projectId === group.projectId &&
            item.documentId === file.documentId && item.documentVersionId === file.documentVersionId)) {
          throw new ProxyError(403, 'TENANT_DOCUMENT_NOT_TRACKED', 'Saved groups may contain only your exact server-confirmed attachments in this project.')
        }
      }
      for (const item of group.attempt?.items ?? []) {
        if (['attached', 'submitted'].includes(item.state) &&
            !group.files.some(file => file.artifactId === item.artifactId && file.submissionId === item.submissionId)) {
          throw new ProxyError(400, 'INVALID_INPUT', 'Attached progress requires a matching tracked group file.')
        }
      }
    },
    async claimVersionAttachment (input, token) {
      validateToken(token)
      await verifyWorker(token, true)
      const store = await storage()
      const data = await snapshot(store, input.uploadId)
      const intent = intentFor(data, input.uploadId)
      const upload = data.uploads.find(item => item.uploadId === input.uploadId && item.owner === context.owner)
      if (intent.submissionId !== input.submissionId || intent.phase !== 'uploaded' ||
          !upload || upload.state !== 'completed' || upload.jobId !== input.jobId ||
          upload.fileName !== input.fileName || upload.expiresAt <= Date.now()) {
        throw new ProxyError(409, 'UPLOAD_INCOMPLETE', 'A matching, completed and unexpired tenant transfer is required.')
      }
      const project = await rest('GET', `PROJ/${input.projectId}`, { fields: 'ID,esmID' }, undefined, token, ESM_API_VERSION)
      if (project?.ID !== input.projectId || typeof project.esmID !== 'string' || !project.esmID.length) {
        throw new ProxyError(403, 'TENANT_PROJECT_UNAVAILABLE', 'An accessible ESM project is required for attachment.')
      }
      await service.authorize(upload.readinessRevision)
      await changeIntent(store, input.uploadId, (saved, current) => {
        const file = saved.upload ?? current?.uploads.find(item => item.uploadId === input.uploadId)
        if (saved.phase !== 'uploaded' || !file || file.state !== 'completed' ||
            file.handle !== upload.handle || file.expiresAt <= Date.now()) throw unknown(status(saved), 409)
        Object.assign(saved, { phase: 'attaching', projectId: input.projectId, attachmentAt: Date.now(),
          ...(input.documentId ? { versionTarget: {
            documentId: input.documentId, documentVersionId: input.expectedVersionId
          } } : {}) })
      }, { admission: true })
    },
    async confirmVersionAttachment (result, submissionId) {
      if (!ID.test(result?.ID ?? '') || !ID.test(result?.currentVersionID ?? '')) throw unknown()
      return changeIntent(await storage(), submissionId, item => confirmVersionIntent(item, result), undefined, true)
    },
    confirmVersionAttachmentInLedger (data, result, submissionId) {
      confirmVersionIntent(data.intents.find(item => item.owner === context.owner && item.submissionId === submissionId), result)
    },
    async claimApproval (input) {
      await service.authorize()
      return changeIntent(await storage(), input.submissionId, intent => {
        if (!intent || intent.reconnected || intent.phase !== 'attached' || intent.documentVersionId !== input.documentVersionId) {
          throw new ProxyError(403, 'TENANT_APPROVAL_NOT_OWNED', 'Approval creation requires the current individual to own a confirmed add-on attachment.')
        }
        const digest = createHash('sha256').update(JSON.stringify([input.templateId, input.paths])).digest('hex')
        if (intent.approval && (intent.approval.digest !== digest || intent.approval.phase !== 'rejected')) {
          throw new ProxyError(409, 'APPROVAL_OUTCOME_UNKNOWN',
            'This submission already has an approval attempt. Read its approval status; never repeat an uncertain creation.',
            { reconciliationRequired: true, submissionId: input.submissionId })
        }
        intent.approval = { digest, templateId: input.templateId, phase: 'creating', attemptedAt: Date.now() }
      }, { admission: true }, true)
    },
    async recordApproval (input, outcome) {
      return changeIntent(await storage(), input.submissionId, intent => {
        if (!intent || intent.documentVersionId !== input.documentVersionId || intent.approval?.phase !== 'creating') {
          throw new ProxyError(409, 'APPROVAL_OUTCOME_UNKNOWN', 'Approval tracking changed. Reconcile this submission.', { reconciliationRequired: true })
        }
        Object.assign(intent.approval, outcome)
      }, undefined, true)
    },
    async submissionStatus (uploadId) {
      if (!UUID.test(uploadId ?? '')) throw invalid()
      return status(intentFor(await snapshot(await storage(), uploadId), uploadId))
    },
    async attachDocument (input, token) {
      if (!only(input, ['uploadId', 'projectId']) || !UUID.test(input.uploadId ?? '') || !ID.test(input.projectId ?? '')) throw invalid()
      validateToken(token)
      await verifyWorker(token)
      const store = await storage()
      await store.assertActiveConnection()
      const data = await snapshot(store, input.uploadId)
      const intent = intentFor(data, input.uploadId)
      if (data.uploads.find(item => item.uploadId === input.uploadId)?.attachment) {
        throw new ProxyError(409, 'WORKER_ATTACHMENT_REQUIRED', 'This upload is bound to a guarded worker attachment.')
      }
      if (intent.projectId && intent.projectId !== input.projectId) {
        throw new ProxyError(409, 'TENANT_SUBMISSION_CONFLICT', 'The submission is already bound to another project.')
      }
      if (intent.phase === 'attached') return status(intent)
      if (intent.phase !== 'uploaded') throw unknown(status(intent), 409)
      await service.authorize()
      const upload = data.uploads.find(item => item.uploadId === input.uploadId && item.owner === context.owner)
      if (!upload || upload.state !== 'completed' || upload.expiresAt <= Date.now()) {
        throw new ProxyError(409, 'UPLOAD_INCOMPLETE', 'A completed, unexpired upload from this submission is required.')
      }
      const project = await rest('GET', `PROJ/${input.projectId}`, { fields: 'ID,esmID' }, undefined, token, ESM_API_VERSION)
      if (project?.ID !== input.projectId || typeof project.esmID !== 'string' || !project.esmID.length) {
        throw new ProxyError(403, 'TENANT_PROJECT_UNAVAILABLE', 'An accessible ESM project is required for attachment.')
      }
      await service.authorize(upload.readinessRevision)
      await changeIntent(store, input.uploadId, (saved, current) => {
        const file = saved.upload ?? current?.uploads.find(item => item.uploadId === input.uploadId)
        if (saved.phase !== 'uploaded' || !file || file.state !== 'completed' ||
            file.handle !== upload.handle || file.expiresAt <= Date.now()) throw unknown(status(saved), 409)
        Object.assign(saved, { phase: 'attaching', projectId: input.projectId, attachmentAt: Date.now() })
      }, { admission: true })
      await service.authorize(upload.readinessRevision)
      let created
      try {
        created = await rest('POST', 'DOCU', { fields: 'ID,currentVersionID' }, { updates: {
          name: upload.fileName, handle: upload.handle, docObjCode: 'PROJ', objID: input.projectId,
          currentVersion: { fileName: upload.fileName }
        } }, token)
      } catch {
        throw unknown()
      }
      const validId = value => typeof value === 'string' && ID.test(value) && !value.includes(token)
      const refs = {
        ...(validId(created?.ID) ? { documentId: created.ID } : {}),
        ...(validId(created?.currentVersionID) ? { documentVersionId: created.currentVersionID } : {})
      }
      const complete = Boolean(refs.documentId && refs.documentVersionId)
      let saved
      try {
        saved = await changeIntent(store, input.uploadId, item => {
          if (item.phase !== 'attaching' || item.projectId !== input.projectId) throw unknown(status(item), 409)
          Object.assign(item, refs, { phase: complete ? 'attached' : 'attachmentUnknown' })
          return item
        })
      } catch {
        throw unknown(refs, 503)
      }
      if (!complete) throw unknown(refs)
      return status(saved)
    }
  }
  return api
}

async function runTenantUploadWorker (config, input, dependencies = {}) {
  const tenant = workerInput(input)
  const context = await time('worker.resolve-context', () => workerContext(config, tenant, input.accessToken, dependencies))
  return require('../database/routing').withSelectedUploads(config, context,
    { ...dependencies, verifiedWorkerToken: input.accessToken }, service => service.runWorker(input))
}

module.exports = { createTenantUploadService, runTenantUploadWorker, workerContext }
