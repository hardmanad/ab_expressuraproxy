const { createHash } = require('node:crypto')
const { readBody } = require('../approval-proxy/transport')
const { ProxyError } = require('./validation')
const { UploadStore } = require('./storage')

const PENDING = new Set(['pending review', 'in review'])
const TERMINAL = new Set(['approved', 'approved with changes', 'needs work', 'reviewed', 'withdrawn'])
const { time } = require('../timing')
const OPERATIONS = ['getVersionContext', 'recallApproval', 'attachVersion', 'getVersionOperation', 'getSubmissionGroup', 'saveSubmissionGroup']
const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
const only = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => fields.includes(key))

function validate (input) {
  const fields = {
    getVersionContext: ['documentId'],
    recallApproval: ['documentId', 'expectedVersionId', 'approvalGuid', 'operationId'],
    attachVersion: ['documentId', 'expectedVersionId', 'projectId', 'uploadId', 'jobId', 'operationId', 'fileName', 'submissionId'],
    getVersionOperation: ['operationId'],
    getSubmissionGroup: ['groupId'],
    saveSubmissionGroup: ['groupId', 'expectedRevision', 'group']
  }
  if (Object.keys(input).some(key => !['operation', 'tokenType', ...fields[input.operation]].includes(key)) ||
      input.tokenType !== 'Bearer') {
    throw new ProxyError(400, 'INVALID_INPUT', 'Version updates require a Bearer Workfront connection and supported fields.')
  }
  for (const key of fields[input.operation].filter(key => !['group', 'expectedRevision', 'fileName'].includes(key))) {
    if (key === 'documentId' || key === 'expectedVersionId') {
      if (input.operation === 'attachVersion' && input[key] === undefined) continue
    }
    if (!id(input[key])) throw new ProxyError(400, 'INVALID_INPUT', `A valid ${key} is required.`)
  }
  if (input.operation === 'attachVersion' &&
      (input.operationId !== input.submissionId || Boolean(input.documentId) !== Boolean(input.expectedVersionId) || typeof input.fileName !== 'string' ||
      !input.fileName.length || Buffer.byteLength(input.fileName) > 255 || /["/\\\u0000-\u001f\u007f]/.test(input.fileName))) {
    throw new ProxyError(400, 'INVALID_INPUT', 'Version attachment requires a safe filename and matching target identifiers.')
  }
  if (input.operation === 'saveSubmissionGroup') {
    const group = input.group
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0 ||
        !only(group, ['id', 'sourceDocumentId', 'projectId', 'projectName', 'format', 'scope', 'pageCount', 'revision', 'files', 'excluded', 'attempt']) ||
        group.revision !== input.expectedRevision || group.id !== input.groupId || typeof group.sourceDocumentId !== 'string' ||
        !group.sourceDocumentId.length || group.sourceDocumentId.length > 256 || !id(group.projectId) ||
        typeof group.projectName !== 'string' || group.projectName.length > 256 ||
        !['png', 'jpg', 'pdf', 'mp4', 'pptx'].includes(group.format) ||
        !['currentPage', 'entireDocument'].includes(group.scope) ||
        !Number.isInteger(group.pageCount) || group.pageCount < 1 ||
        !Array.isArray(group.files) || group.files.length > 100 ||
        (group.excluded !== undefined && (!Array.isArray(group.excluded) || group.excluded.length > 100)) ||
        [...group.files, ...(group.excluded ?? [])].some(file => !only(file, ['artifactId', 'documentId', 'documentVersionId', 'templateId', 'submissionId', 'fileName', 'pageId']) ||
          !['artifactId', 'documentId', 'documentVersionId', 'templateId', 'submissionId'].every(key => id(file[key])) ||
          typeof file.fileName !== 'string' || file.fileName.length > 256 ||
          (file.pageId !== undefined && (typeof file.pageId !== 'string' || !file.pageId.length || file.pageId.length > 256))) ||
        new Set(group.files.map(file => file.artifactId)).size !== group.files.length ||
        new Set(group.files.map(file => file.documentId)).size !== group.files.length ||
        (group.attempt !== undefined && (!only(group.attempt, ['id', 'state', 'items']) || !id(group.attempt.id) ||
          !['running', 'partial', 'completed'].includes(group.attempt.state) ||
          !Array.isArray(group.attempt.items) || group.attempt.items.length > 100 ||
          new Set(group.attempt.items.map(item => item?.artifactId)).size !== group.attempt.items.length ||
          new Set(group.attempt.items.map(item => item?.submissionId)).size !== group.attempt.items.length ||
          group.attempt.items.some(item => !only(item, ['artifactId', 'submissionId', 'templateId', 'fileName', 'pageId', 'state', 'documentId', 'documentVersionId', 'approvalUncertain']) ||
            !id(item.artifactId) || !id(item.submissionId) ||
            !id(item.templateId) || typeof item.fileName !== 'string' || item.fileName.length > 256 ||
            !['pending', 'uploading', 'attached', 'submitted', 'failed', 'unknown'].includes(item.state) ||
            (item.approvalUncertain !== undefined && typeof item.approvalUncertain !== 'boolean') ||
            (item.pageId !== undefined && (typeof item.pageId !== 'string' || !item.pageId.length || item.pageId.length > 256)) ||
            (item.documentId !== undefined && !id(item.documentId)) ||
            (item.documentVersionId !== undefined && !id(item.documentVersionId)))))) {
      throw new ProxyError(400, 'INVALID_INPUT', 'The submission group or revision is invalid.')
    }
    if (Buffer.byteLength(JSON.stringify(group)) > 64 * 1024) throw new ProxyError(413, 'REQUEST_TOO_LARGE', 'Submission group exceeds 64 KiB.')
  }
  return input
}

class VersionStore {
  constructor (config, files, fetch) {
    this.transport = new UploadStore(files, fetch)
    this.namespace = createHash('sha256').update(`${config.host}\0${config.imsOrg}`).digest('hex')
  }

  key (kind, identifier) {
    return `workfront-versioning/v1/${this.namespace}/${kind}/${createHash('sha256').update(identifier).digest('hex')}.json`
  }

  async read (kind, identifier) {
    const response = await this.transport.request(this.key(kind, identifier), 'r', { headers: { 'Cache-Control': 'no-cache' } })
    if (response.status === 404) {
      await response.body?.cancel()
      return { value: null, etag: null }
    }
    if (response.status !== 200 || !response.headers.get('etag')) {
      await response.body?.cancel()
      throw new ProxyError(503, 'VERSION_STORE_UNAVAILABLE', 'Submission progress could not be read.')
    }
    let value
    try { value = JSON.parse(await readBody(response, 128 * 1024)) } catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof ProxyError)) throw error
      throw new ProxyError(502, 'VERSION_RECORD_INVALID', 'Saved submission progress is invalid.')
    }
    return { value, etag: response.headers.get('etag') }
  }

  async write (kind, identifier, value, etag) {
    const response = await this.transport.request(this.key(kind, identifier), 'w', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-ms-blob-type': 'BlockBlob', ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }) },
      body: JSON.stringify(value)
    })
    await response.body?.cancel()
    if (response.status === 409 || response.status === 412) throw new ProxyError(409, 'VERSION_CONFLICT', 'Submission progress changed. Refresh before continuing.')
    if (response.status !== 201) throw new ProxyError(503, 'VERSION_STORE_UNAVAILABLE', 'Submission progress could not be saved.')
  }
}

function sameRequester (creator, subject) {
  return typeof creator === 'string' && creator.length > 0 && creator === subject
}

function pendingApproval (current) {
  const stages = [...(current.stages ?? []), ...(current.paths ?? []).flatMap(path => path.stages ?? [])]
  return Boolean(current.approvalGuid) && (PENDING.has(current.status) ||
    stages.some(stage => PENDING.has(stage.status) || (stage.isActive === true && stage.isCompleted === false)))
}

function displayVersion (doc) {
  const value = doc.currentVersion?.esmVersionID
  const text = typeof value === 'string' || typeof value === 'number' ? String(value) : ''
  const index = /^\d+$/.test(text) ? Number(text) : NaN
  return Number.isSafeInteger(index) && index >= 0 && index < Number.MAX_SAFE_INTEGER ? String(index + 1) : ''
}

function createVersioningService (config, dependencies) {
  const { fetch, rest, owner, uploads } = dependencies
  let storage = dependencies.store
  let subject
  const requesterSubject = () => {
    subject ??= dependencies.requesterSubject
      ? dependencies.requesterSubject()
      : require('./identity').verifiedSubject({ authorization: `Bearer ${dependencies.token}` }, fetch)
    return subject
  }
  const store = async () => {
    storage ??= new VersionStore(config, await require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } }), fetch)
    return storage
  }
  async function approval (documentVersionId, method = 'GET') {
    let response
    try {
      response = await fetch(`https://${config.host}/unified-approvals-connector/api/v1/approvals/DOCV/${encodeURIComponent(documentVersionId)}`, {
        method, headers: { Authorization: `Bearer ${dependencies.token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(method === 'DELETE' ? 30000 : config.timeout), redirect: 'manual', credentials: 'omit'
      })
      if (method === 'DELETE' && response.status === 204) {
        await response.body?.cancel()
        return null
      }
      if (!response.ok) {
        await response.body?.cancel()
        if (method === 'DELETE' && response.status >= 500) throw new Error('Unconfirmed recall')
        throw new ProxyError(response.status >= 500 ? 503 : response.status, 'APPROVAL_ACCESS_FAILED',
          'Workfront could not confirm approval access or the requested operation.')
      }
      const data = JSON.parse(await readBody(response))
      if (!data || typeof data !== 'object' || Array.isArray(data) ||
          (data.approvalGuid != null && (!id(data.approvalGuid) || typeof data.status !== 'string')) ||
          (!data.approvalGuid && !Object.hasOwn(data, 'isApprovalActive'))) {
        throw new SyntaxError('Invalid approval context')
      }
      if ((data.stages !== undefined && !Array.isArray(data.stages)) ||
          (data.paths !== undefined && (!Array.isArray(data.paths) ||
            data.paths.some(path => !path || (path.stages !== undefined && !Array.isArray(path.stages))))) ||
          [...(data.stages ?? []), ...(data.paths ?? []).flatMap(path => path.stages ?? [])]
            .some(stage => !stage || typeof stage !== 'object' || Array.isArray(stage))) {
        throw new SyntaxError('Invalid approval stages')
      }
      if (method === 'DELETE') throw new Error('Recall did not return its documented confirmation')
      return data
    } catch (error) {
      if (error instanceof ProxyError) throw error
      throw new ProxyError(502, method === 'DELETE' ? 'RECALL_OUTCOME_UNKNOWN' : 'APPROVAL_CONTEXT_UNAVAILABLE',
        method === 'DELETE' ? 'Recall could not be confirmed. Check status before trying another change.' : 'The approval state could not be confirmed.',
        { reconciliationRequired: method === 'DELETE' })
    }
  }
  async function document (documentId) {
    await dependencies.authorizeDocument?.(documentId)
    const data = await rest('GET', `DOCU/${documentId}`, {
      fields: 'ID,name,currentVersionID,projectID,currentVersion:esmVersionID'
    }, undefined, config.timeout, '22.0')
    if (data?.ID !== documentId || !id(data.currentVersionID) || !id(data.projectID)) {
      throw new ProxyError(502, 'DOCUMENT_CONTEXT_INVALID', 'Workfront returned inconsistent document details.')
    }
    await dependencies.authorizeDocument?.(documentId, data.currentVersionID)
    return data
  }
  async function context (documentId) {
    const doc = await document(documentId)
    const current = await approval(doc.currentVersionID)
    const exists = Boolean(current.approvalGuid)
    const known = !exists || PENDING.has(current.status) || TERMINAL.has(current.status)
    const pending = pendingApproval(current)
    let canRecall = false
    if (pending && current.userInfo?.isEditable === true) {
      canRecall = sameRequester(current.creatorId, await requesterSubject())
    }
    const db = await store()
    const lock = await db.read('target', documentId)
    let unresolved = lock.value?.state === 'writing'
    if (unresolved) {
      const operation = await db.read('operation', lock.value.operationId)
      const recallConfirmed = operation.value?.kind === 'recallApproval' &&
        operation.value.expectedVersionId === doc.currentVersionID && !exists
      const attachmentConfirmed = operation.value?.state === 'confirmed' &&
        operation.value.result?.ID === documentId && operation.value.result.currentVersionID === doc.currentVersionID
      if (operation.value?.state === 'completed' || recallConfirmed || attachmentConfirmed) {
        if ((recallConfirmed || attachmentConfirmed) && operation.value.state !== 'completed') {
          if (attachmentConfirmed) await dependencies.recordAttachment?.(operation.value.result, lock.value.operationId)
          await db.write('operation', lock.value.operationId, { ...operation.value, state: 'completed',
            result: attachmentConfirmed ? operation.value.result :
              { recalled: true, documentId, documentVersionId: doc.currentVersionID } }, operation.etag)
        }
        await db.write('target', documentId, { operationId: lock.value.operationId, state: 'completed' }, lock.etag)
        unresolved = false
      }
    }
    return {
      documentId, documentVersionId: doc.currentVersionID, name: doc.name, projectId: doc.projectID,
      version: displayVersion(doc), approvalExists: exists,
      ...(exists ? { approvalGuid: current.approvalGuid, status: current.status } : {}),
      ...(id(current.templateId) ? { templateId: current.templateId } : {}),
      pending, canRecall: canRecall && !unresolved,
      canAddVersion: known && !pending && current.isApprovalActive === true && !unresolved,
      ...(unresolved ? { blockedReason: 'A previous change needs confirmation. Do not upload again.' } :
        !known ? { blockedReason: 'This approval state is not supported for version updates.' } :
          pending ? { blockedReason: 'The current approval requester must recall approval before another version can be uploaded.' } : {})
    }
  }
  async function verifyGroup (group, previous) {
    await dependencies.verifyGroup?.(group)
    const known = new Set([...(previous?.files ?? []), ...(previous?.excluded ?? [])].map(file => file.documentId))
    const identifiers = [...new Set([...group.files, ...(group.excluded ?? [])].map(file => file.documentId))]
      .filter(documentId => !known.has(documentId))
    for (let offset = 0; offset < identifiers.length; offset += 100) {
      const batch = identifiers.slice(offset, offset + 100)
      const docs = batch.length === 1 ? [await document(batch[0])] :
        await rest('GET', 'DOCU/search', { ID: batch.join(','), ID_Mod: 'in', fields: 'ID,projectID', $$LIMIT: 100 })
      if (!Array.isArray(docs) || docs.length !== batch.length ||
          batch.some(documentId => !docs.some(doc => doc?.ID === documentId && doc.projectID === group.projectId))) {
        throw new ProxyError(403, 'GROUP_DOCUMENT_ACCESS_FAILED', 'All new group documents must be accessible in the selected project.')
      }
    }
  }
  return {
    async handle (input) {
      const db = await store()
      if (input.operation === 'getVersionContext') return context(input.documentId)
      if (input.operation === 'getSubmissionGroup' || input.operation === 'saveSubmissionGroup') {
        const saved = await db.read('group', input.groupId)
        if (input.operation === 'getSubmissionGroup') {
          if (!saved.value) throw new ProxyError(404, 'SUBMISSION_GROUP_NOT_FOUND', 'This saved submission group could not be found.')
          await dependencies.verifyGroup?.(saved.value)
          await rest('GET', `PROJ/${saved.value.projectId}`, { fields: 'ID' })
          return saved.value
        }
        if ((saved.value?.revision ?? 0) !== input.expectedRevision ||
            (saved.value && (saved.value.sourceDocumentId !== input.group.sourceDocumentId || saved.value.projectId !== input.group.projectId))) {
          throw new ProxyError(409, 'VERSION_CONFLICT', 'This submission changed in another panel. Refresh before updating.')
        }
        await rest('GET', `PROJ/${input.group.projectId}`, { fields: 'ID' })
        await verifyGroup(input.group, saved.value)
        const group = { ...input.group, revision: input.expectedRevision + 1 }
        await db.write('group', input.groupId, group, saved.etag)
        return group
      }
      const saved = await db.read('operation', input.operationId)
      if (input.operation === 'getVersionOperation') {
        if (!saved.value || saved.value.owner !== owner) throw new ProxyError(404, 'VERSION_OPERATION_NOT_FOUND', 'This operation is unavailable to the current user.')
        if (saved.value.kind === 'attachVersion' && ['confirmed', 'completed'].includes(saved.value.state)) {
          await dependencies.recordAttachment?.(saved.value.result, input.operationId)
        }
        if (saved.value.documentId && !['writing', 'rejected'].includes(saved.value.state)) {
          const doc = await document(saved.value.documentId)
          if (saved.value.state === 'confirmed' && saved.value.result?.currentVersionID === doc.currentVersionID) {
            await db.write('operation', input.operationId, { ...saved.value, state: 'completed' }, saved.etag)
            return { state: 'completed', result: saved.value.result }
          }
        }
        return { state: saved.value.state, ...(saved.value.result ? { result: saved.value.result } : {}) }
      }
      const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex')
      if (saved.value) {
        if (saved.value.owner !== owner || saved.value.fingerprint !== fingerprint) throw new ProxyError(409, 'VERSION_CONFLICT', 'This operation ID was already used for another request.')
        if (saved.value.state === 'completed') {
          if (saved.value.kind === 'attachVersion') await dependencies.recordAttachment?.(saved.value.result, input.operationId)
          if (saved.value.documentId) await document(saved.value.documentId)
          return saved.value.result
        }
        throw new ProxyError(409, 'VERSION_OUTCOME_UNKNOWN', 'This change was already attempted. Check its status; do not repeat it.', { reconciliationRequired: true })
      }
      let before
      if (input.documentId) {
        before = await context(input.documentId)
        if (before.documentVersionId !== input.expectedVersionId) throw new ProxyError(409, 'DOCUMENT_VERSION_SUPERSEDED', 'The document has a newer version. Refresh before continuing.')
        if (input.operation === 'recallApproval') {
          if (!before.canRecall || before.approvalGuid !== input.approvalGuid) throw new ProxyError(403, 'RECALL_NOT_ALLOWED', 'Only the current pending approval requester can recall this exact approval.')
        } else if (!before.canAddVersion || before.projectId !== input.projectId) {
          throw new ProxyError(409, 'VERSION_NOT_ALLOWED', before.blockedReason ?? 'The target document is not ready for a new version.')
        }
      }
      let handle
      if (input.operation === 'attachVersion') {
        const job = await uploads.handle({ operation: 'getUploadStatus', jobId: input.jobId }, owner)
        if (job.data.state !== 'completed' || job.data.uploadId !== input.uploadId || job.data.fileName !== input.fileName ||
            job.data.submissionId !== input.submissionId || input.operationId !== input.submissionId) {
          throw new ProxyError(409, 'UPLOAD_NOT_CONFIRMED', 'A matching completed transfer is required before attaching a version.')
        }
        handle = job.data.handle
      }
      let record = { owner, fingerprint, state: 'writing', kind: input.operation,
        ...(input.documentId ? { documentId: input.documentId, expectedVersionId: input.expectedVersionId } : {}) }
      const operationETag = await db.write('operation', input.operationId, record, null)
      let heldLock = false
      let targetETag
      let attempted = false
      let acknowledged = false
      try {
        if (input.documentId) {
          const lock = await db.read('target', input.documentId)
          if (lock.value?.state === 'writing') throw new ProxyError(409, 'VERSION_OUTCOME_UNKNOWN', 'Another change is not yet confirmed.', { reconciliationRequired: true })
          targetETag = await db.write('target', input.documentId, { operationId: input.operationId, state: 'writing' }, lock.etag)
          heldLock = true
        }
        if (input.operation === 'attachVersion') await dependencies.beforeAttach?.(input)
        if (before) {
          const currentDoc = await document(input.documentId)
          const currentApproval = await approval(input.expectedVersionId)
          if (currentDoc.currentVersionID !== input.expectedVersionId ||
              (input.operation === 'recallApproval'
                ? currentApproval.approvalGuid !== input.approvalGuid || !pendingApproval(currentApproval) ||
                  currentApproval.userInfo?.isEditable !== true || !sameRequester(currentApproval.creatorId, await requesterSubject())
                : currentApproval.isApprovalActive !== true || pendingApproval(currentApproval) ||
                  (Boolean(currentApproval.approvalGuid) && !TERMINAL.has(currentApproval.status)))) {
            throw new ProxyError(409, 'VERSION_CONFLICT', 'The version or approval changed before the operation. Refresh before continuing.')
          }
        }
        attempted = true
        let result
        if (input.operation === 'recallApproval') {
          await approval(input.expectedVersionId, 'DELETE')
          acknowledged = true
          const confirmed = await approval(input.expectedVersionId)
          if (confirmed.approvalGuid) throw new ProxyError(502, 'RECALL_OUTCOME_UNKNOWN', 'Workfront has not confirmed that this approval was removed.', { reconciliationRequired: true })
          result = { recalled: true, documentId: input.documentId, documentVersionId: input.expectedVersionId }
        } else {
          const created = input.documentId
            ? await rest('POST', 'DOCV', { fields: 'ID,documentID' }, { updates: { documentID: input.documentId, handle, fileName: input.fileName } }, 30000)
            : await rest('POST', 'DOCU', { fields: 'ID,currentVersionID' }, { updates: {
              name: input.fileName, handle, objID: input.projectId, docObjCode: 'PROJ',
              description: `Submitted from Adobe Express using Workfront Approvals. Submission ID: ${input.submissionId}`,
              currentVersion: { fileName: input.fileName }
            } }, 30000)
          acknowledged = true
          const documentId = input.documentId ?? created?.ID
          const versionId = input.documentId ? created?.ID : created?.currentVersionID
          if (!id(documentId) || !id(versionId) || versionId === input.expectedVersionId ||
              (input.documentId && created?.documentID !== input.documentId)) throw new Error('Unexpected attachment identity')
          result = { ID: documentId, name: before?.name ?? input.fileName, currentVersionID: versionId }
        }
        const completed = { ...record, documentId: result.ID ?? result.documentId, state: 'completed', result }
        if (input.operation === 'attachVersion' && db.completeAttachment) {
          await time('attachment.complete', () => db.completeAttachment(input, completed, operationETag, targetETag))
        } else {
          const operation = await db.read('operation', input.operationId)
          await time('attachment.confirm-operation', () => db.write('operation', input.operationId, completed, operation.etag))
          if (input.operation === 'attachVersion') {
            await time('attachment.track', () => dependencies.recordAttachment?.(result, input.operationId))
          }
          if (input.documentId) {
            const held = await db.read('target', input.documentId)
            await db.write('target', input.documentId, { operationId: input.operationId, state: 'completed' }, held.etag)
          }
        }
        return result
      } catch (error) {
        if (!attempted || (!acknowledged && error instanceof ProxyError && !error.reconciliationRequired &&
            error.status >= 400 && error.status < 500)) {
          const operation = await db.read('operation', input.operationId)
          await db.write('operation', input.operationId, { ...record, state: 'rejected' }, operation.etag)
          if (heldLock) {
            const held = await db.read('target', input.documentId)
            await db.write('target', input.documentId, { operationId: input.operationId, state: 'rejected' }, held.etag)
          }
          throw error
        }
        throw new ProxyError(502, input.operation === 'recallApproval' ? 'RECALL_OUTCOME_UNKNOWN' : 'VERSION_OUTCOME_UNKNOWN',
          'This change could not be fully confirmed. Check Workfront and the saved operation before another upload.',
          { reconciliationRequired: true })
      }
    }
  }
}

module.exports = { OPERATIONS, validate, VersionStore, sameRequester, createVersioningService }
