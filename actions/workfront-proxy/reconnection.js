const { createHash } = require('node:crypto')
const { ProxyError, ESM_API_VERSION } = require('./validation')
const { UUID } = require('./storage')
const { WORKFRONT_HOST } = require('../tenant-registry')
const { scopeOf, uploadIdFor } = require('./tenant-storage')
const { TenantVersionStore } = require('./tenant-versioning')
const { createVersioningService } = require('./versioning')

const OPERATIONS = ['inspectDocumentAssociation', 'reconnectDocumentAssociation']
const ID = /^[a-fA-F0-9]{32}$/
const RECORD_ID = /^[A-Za-z0-9_-]{16,128}$/
const matches = (pattern, value) => typeof value === 'string' && pattern.test(value)
const only = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => fields.includes(key))

function validate (input) {
  const confirm = input.operation === 'reconnectDocumentAssociation'
  if (!OPERATIONS.includes(input.operation) || !only(input, ['operation', 'tokenType', 'workfrontHost',
    'previousConnection', 'groupId', 'submissionId', 'documentId', 'documentVersionId', ...(confirm ? ['expectedVersionId'] : [])]) ||
      input.tokenType !== 'Bearer' || !matches(WORKFRONT_HOST, input.workfrontHost) ||
      !only(input.previousConnection, ['tenantId', 'connectionId']) ||
      !matches(RECORD_ID, input.previousConnection.tenantId) || !matches(RECORD_ID, input.previousConnection.connectionId) ||
      !matches(UUID, input.groupId) || !matches(UUID, input.submissionId) ||
      !matches(ID, input.documentId) || !matches(ID, input.documentVersionId) ||
      (confirm && !matches(ID, input.expectedVersionId))) {
    throw new ProxyError(400, 'INVALID_INPUT', 'Reconnection requires an exact previous connection, group, submission and document/version, using individual OAuth.')
  }
  return input
}

async function reconnect (config, context, input, dependencies) {
  validate(input)
  if (input.workfrontHost !== context.host ||
      (input.previousConnection.tenantId === context.tenantId && input.previousConnection.connectionId === context.connectionId)) {
    throw new ProxyError(403, 'RECONNECTION_ACCOUNT_MISMATCH', 'Reconnect only an earlier association with this same verified Workfront instance.')
  }
  const { uploads, rest } = dependencies
  const sameCustomer = value => typeof value === 'string' && value.toLowerCase() === context.customerId.toLowerCase()
  await uploads.assertActiveConnection()
  const [doc, savedVersion] = await Promise.all([
    rest('GET', `DOCU/${input.documentId}`, { fields: 'ID,name,customerID,projectID,currentVersionID,esmID' }, undefined, config.timeout, ESM_API_VERSION),
    rest('GET', `DOCV/${input.documentVersionId}`, { fields: 'ID,documentID,customerID' })
  ])
  if (doc?.ID !== input.documentId || savedVersion?.ID !== input.documentVersionId ||
      savedVersion.documentID !== doc.ID || !sameCustomer(doc.customerID) || !sameCustomer(savedVersion.customerID) ||
      !matches(ID, doc.projectID) || !matches(ID, doc.currentVersionID) ||
      typeof doc.esmID !== 'string' || !doc.esmID.length) {
    throw new ProxyError(403, 'RECONNECTION_DOCUMENT_MISMATCH', 'The saved document/version could not be verified in this Workfront customer as an ESM asset.')
  }
  const project = await rest('GET', `PROJ/${doc.projectID}`, { fields: 'ID,customerID,esmID' }, undefined, config.timeout, ESM_API_VERSION)
  if (project?.ID !== doc.projectID || !sameCustomer(project.customerID) ||
      typeof project.esmID !== 'string' || !project.esmID.length) {
    throw new ProxyError(403, 'TENANT_PROJECT_UNAVAILABLE', 'Reconnection requires an accessible ESM project in this Workfront customer.')
  }
  const service = createVersioningService({ ...config, host: context.host, imsOrg: context.organizationId }, {
    ...dependencies, owner: context.owner, store: new TenantVersionStore(uploads, context.owner),
    authorizeDocument: async (id, version) => {
      if (id !== doc.ID || (version !== undefined && version !== doc.currentVersionID)) {
        throw new ProxyError(409, 'RECONNECTION_VERSION_CHANGED', 'The document changed during verification. Review the whole bundle again.')
      }
    }
  })
  const current = await service.handle({ operation: 'getVersionContext', documentId: doc.ID })
  if (current.projectId !== doc.projectID || current.documentVersionId !== doc.currentVersionID ||
      (input.expectedVersionId !== undefined && current.documentVersionId !== input.expectedVersionId)) {
    throw new ProxyError(409, 'RECONNECTION_VERSION_CHANGED', 'The document changed since review. Review the whole bundle again.')
  }
  if (input.operation === 'inspectDocumentAssociation') return { context: current }
  const scope = scopeOf(config, context)
  const fingerprint = JSON.stringify([input.previousConnection.tenantId, input.previousConnection.connectionId,
    input.groupId, input.submissionId, input.documentVersionId, current.documentId, current.documentVersionId])
  const submissionId = uploadIdFor(scope, context.owner, `reconnect:${fingerprint}`)
  const now = Date.now()
  await uploads.importAssociation({
    uploadId: uploadIdFor(scope, context.owner, submissionId), submissionId, owner: context.owner,
    metadataDigest: createHash('sha256').update(fingerprint).digest('hex'),
    phase: 'attached', createdAt: now, attachmentAt: now, filesRemoved: true, reconnected: true,
    projectId: current.projectId, documentId: current.documentId, documentVersionId: current.documentVersionId
  })
  return { context: current, submissionId, groupId: uploadIdFor(scope, context.owner, `reconnect-group:${input.groupId}`) }
}

module.exports = { OPERATIONS, validate, reconnect }
