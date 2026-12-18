const { createHash } = require('node:crypto')
const { ProxyError } = require('./validation')
const { UUID } = require('./storage')
const { validate, createVersioningService } = require('./versioning')
const { time } = require('../timing')

const ID = /^[a-fA-F0-9]{32}$/
const HASH = /^[a-f0-9]{64}$/
const only = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).every(key => fields.includes(key))
const conflict = () => new ProxyError(409, 'VERSION_CONFLICT', 'Submission progress changed. Refresh before continuing.')
const digest = value => value === undefined ? null : createHash('sha256').update(JSON.stringify(value)).digest('hex')

function validateTenantInput (input) {
  validate(input)
  const uuidFields = ['groupId', 'operationId', 'submissionId', 'uploadId', 'jobId']
  if (uuidFields.some(key => input[key] !== undefined && !UUID.test(input[key])) ||
      ['documentId', 'expectedVersionId', 'projectId'].some(key => input[key] !== undefined && !ID.test(input[key]))) {
    throw new ProxyError(400, 'INVALID_INPUT', 'Tenant version operations require exact UUIDs and Workfront document/project IDs.')
  }
  if (input.group && (input.expectedRevision >= Number.MAX_SAFE_INTEGER ||
      !ID.test(input.group.projectId) || !UUID.test(input.group.id) ||
      [...input.group.files, ...(input.group.excluded ?? [])].some(file =>
        !UUID.test(file.artifactId) || !UUID.test(file.submissionId) || !ID.test(file.documentId) || !ID.test(file.documentVersionId)) ||
      (input.group.attempt && (!UUID.test(input.group.attempt.id) ||
        input.group.attempt.items.some(item => !UUID.test(item.artifactId) || !UUID.test(item.submissionId)))))) {
    throw new ProxyError(400, 'INVALID_INPUT', 'Tenant submission groups require exact tracked identities and a bounded revision.')
  }
  return input
}

function validResult (value, kind) {
  return kind === 'recallApproval'
    ? only(value, ['recalled', 'documentId', 'documentVersionId']) && value.recalled === true &&
      ID.test(value.documentId ?? '') && ID.test(value.documentVersionId ?? '')
    : only(value, ['ID', 'name', 'currentVersionID']) && ID.test(value.ID ?? '') &&
      ID.test(value.currentVersionID ?? '') && typeof value.name === 'string' && value.name.length <= 256
}

function validRecords (records) {
  if (!only(records, ['group', 'operation', 'target'])) return false
  for (const [kind, limit] of [['group', 50], ['operation', 256], ['target', 256]]) {
    const entries = records[kind]
    if (!Array.isArray(entries) || entries.length > limit ||
        new Set(entries.map(entry => kind === 'target' ? entry?.id : entry?.owner + ':' + entry?.id)).size !== entries.length) return false
    for (const entry of entries) {
      if (!only(entry, ['id', 'owner', 'value']) || !HASH.test(entry.owner ?? '') ||
          !(kind === 'target' ? ID : UUID).test(entry.id ?? '')) return false
      const value = entry.value
      if (kind === 'group') {
        try {
          validateTenantInput({ operation: 'saveSubmissionGroup', tokenType: 'Bearer',
            groupId: entry.id, expectedRevision: value?.revision, group: value })
        } catch (error) {
          if (!(error instanceof ProxyError)) throw error
          return false
        }
      } else if (kind === 'target') {
        if (!only(value, ['operationId', 'state']) || !UUID.test(value.operationId ?? '') ||
            !['writing', 'completed', 'rejected'].includes(value.state)) return false
      } else if (!only(value, ['owner', 'fingerprint', 'state', 'kind', 'documentId', 'expectedVersionId', 'result']) ||
          value.owner !== entry.owner || !HASH.test(value.fingerprint ?? '') ||
          !['attachVersion', 'recallApproval'].includes(value.kind) ||
          !['writing', 'confirmed', 'completed', 'rejected'].includes(value.state) ||
          ['documentId', 'expectedVersionId'].some(key => value[key] !== undefined && !ID.test(value[key])) ||
          (value.kind === 'recallApproval' && (!ID.test(value.documentId ?? '') || !ID.test(value.expectedVersionId ?? ''))) ||
          (['confirmed', 'completed'].includes(value.state) && !validResult(value.result, value.kind)) ||
          (value.result !== undefined && (!validResult(value.result, value.kind) ||
            value.documentId !== (value.result.ID ?? value.result.documentId) ||
            (value.kind === 'recallApproval' ? value.result.documentVersionId !== value.expectedVersionId
              : value.result.currentVersionID === value.expectedVersionId)))) return false
    }
  }
  return true
}

class TenantVersionStore {
  constructor (uploads, owner) {
    this.uploads = uploads
    this.owner = owner
  }

  async read (kind, identifier) {
    const storage = await this.uploads.storage()
    if (storage.readVersionRecord) return storage.readVersionRecord(kind, identifier, this.owner)
    const { data } = await storage.read()
    const entry = data.versioning?.[kind].find(item => item.id === identifier &&
      (kind === 'target' || item.owner === this.owner))
    return { value: entry?.value ?? null, etag: digest(entry) }
  }

  async write (kind, identifier, value, etag) {
    const storage = await this.uploads.storage()
    if (storage.writeVersionRecord) {
      return (await storage.writeVersionRecord(kind, identifier, value, etag, this.owner)).revision
    }
    return storage.edit(data => {
      const records = data.versioning ??= { group: [], operation: [], target: [] }
      const entries = records[kind]
      const index = entries.findIndex(item => item.id === identifier && (kind === 'target' || item.owner === this.owner))
      const existing = index < 0 ? undefined : entries[index]
      if (digest(existing) !== etag || (existing && existing.owner !== this.owner)) throw conflict()
      if (index < 0 && entries.length >= (kind === 'group' ? 50 : 256)) {
        throw new ProxyError(507, 'TENANT_VERSION_QUOTA_EXCEEDED', 'Retained version capacity is full. Publisher lifecycle cleanup is required.')
      }
      const entry = { id: identifier, owner: this.owner, value }
      if (index < 0) entries.push(entry)
      else entries[index] = entry
      return digest(entry)
    }, { admission: kind === 'group' || value.state === 'writing' })
  }

  async completeAttachment (input, operation, operationETag, targetETag) {
    const storage = await this.uploads.storage()
    if (storage.writeVersionRecord) {
      await time('attachment.confirm-operation', () => this.write('operation', input.operationId, operation, operationETag))
      await time('attachment.track', () => this.uploads.confirmVersionAttachment(operation.result, input.submissionId))
      if (input.documentId) {
        await time('attachment.complete-target', () => this.write('target', input.documentId,
          { operationId: input.operationId, state: 'completed' }, targetETag))
      }
      return
    }
    return time('attachment.complete-checkpoint', () => storage.edit(data => {
      const saved = data.versioning?.operation.find(item => item.id === input.operationId && item.owner === this.owner)
      if (!saved || digest(saved) !== operationETag || saved.value.state !== 'writing' ||
          saved.value.kind !== 'attachVersion' || operation.owner !== this.owner ||
          saved.value.fingerprint !== operation.fingerprint) throw conflict()
      const target = input.documentId ? data.versioning.target.find(item => item.id === input.documentId) : undefined
      if (input.documentId && (!target || target.owner !== this.owner || digest(target) !== targetETag ||
          target.value.operationId !== input.operationId || target.value.state !== 'writing')) throw conflict()
      this.uploads.confirmVersionAttachmentInLedger(data, operation.result, input.submissionId)
      saved.value = operation
      if (target) target.value = { operationId: input.operationId, state: 'completed' }
    }))
  }
}

function createTenantVersioningService (config, context, dependencies) {
  const { uploads } = dependencies
  const service = createVersioningService({ ...config, host: context.host, imsOrg: context.organizationId }, {
    ...dependencies, owner: context.owner, store: new TenantVersionStore(uploads, context.owner),
    authorizeDocument: (documentId, versionId) => uploads.assertTrackedDocument(documentId, versionId),
    verifyGroup: group => uploads.verifyVersionGroup(group),
    beforeAttach: input => uploads.claimVersionAttachment(input, dependencies.token),
    recordAttachment: (result, submissionId) => uploads.confirmVersionAttachment(result, submissionId)
  })
  return {
    async handle (input) {
      validateTenantInput(input)
      await uploads.assertActiveConnection()
      return time('versioning.operation', () => service.handle(input))
    }
  }
}

module.exports = { createTenantVersioningService, validateTenantInput, validRecords, TenantVersionStore }
