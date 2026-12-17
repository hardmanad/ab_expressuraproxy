const assert = require('node:assert/strict')
const { test } = require('node:test')
const { randomUUID } = require('node:crypto')
const { harness, config, context, metadata, projectId } = require('./helpers/database-workflows')
const { COLLECTIONS } = require('../actions/database/schema')
const { createDatabaseTenantWorkflowStore, createDatabaseTenantWorkflowServices } = require('../actions/database/workflows')

test('Database tenant entrypoints require explicit scoped injection and an existing authority record; no Files fallback', async () => {
  const h = await harness()
  const s = await h.service(context(), { authority: false })
  await assert.rejects(h.prepare(s), { code: 'DATABASE_CUTOVER_REQUIRED' })
  assert.equal(h.blobs.size, 0)
  assert.equal(h.providerWrites.length, 0)
  await assert.rejects(createDatabaseTenantWorkflowStore(config, s.ctx, {
    client: h.client, registry: h.registry
  }), { code: 'DATABASE_CUTOVER_REQUIRED' })
  await assert.rejects(s.store.read(), { code: 'DATABASE_WORKFLOW_INVALID' })
  await assert.rejects(s.store.edit(() => {}), { code: 'DATABASE_WORKFLOW_INVALID' })
  const enrolled = await h.service()
  let binding = { ...enrolled.repository.scope, state: 'active' }
  const registry = {
    assertActiveConnection: scope => h.registry.assertActiveConnection(scope),
    connection: async () => ({ data: binding }),
    customer: async () => ({ data: enrolled.repository.scope }),
    matches: (left, right) => Object.keys(right).every(field => left[field] === right[field])
  }
  const services = await createDatabaseTenantWorkflowServices(config, enrolled.ctx, {
    ...enrolled.deps, token: enrolled.token, requesterSubject: async () => 'synthetic-requester',
    client: h.client, files: h.files, storageFetch: h.storageFetch, fetch: enrolled.deps.fetch, registry
  })
  const prepared = await services.uploads.handle(metadata(), enrolled.ctx.owner)
  assert.equal(prepared.statusCode, 201)
  const store = await services.uploads.storage()
  binding = { ...binding, connectionId: context(2).connectionId }
  await assert.rejects(store.updateUpload(enrolled.ctx.owner, prepared.data.uploadId, upload => {
    upload.capabilityExpiresAt++
  }), { code: 'TENANT_CONNECTION_SUSPENDED' })
})

test('real Database-backed staging, approval binding, groups, DOCV and requester recall reuse the guarded tenant coordinator', async () => {
  const h = await harness()
  const first = await h.attach()
  assert.equal((await first.uploads.submissionStatus(first.prepared.data.uploadId)).phase, 'attached')
  const approval = { submissionId: first.input.submissionId, documentVersionId: first.attached.currentVersionID,
    templateId: 'synthetic-template', paths: [] }
  await first.uploads.claimApproval(approval)
  await assert.rejects(first.uploads.claimApproval(approval), { code: 'APPROVAL_OUTCOME_UNKNOWN' })
  await first.uploads.recordApproval(approval, { phase: 'confirmed', approvalGuid: 'synthetic-approval', status: 'pending review' })
  h.approvals.set(first.attached.currentVersionID, {
    approvalGuid: 'synthetic-approval', status: 'pending review', isApprovalActive: true,
    creatorId: 'synthetic-requester', userInfo: { isEditable: true }
  })
  const recallId = randomUUID()
  const recalled = await first.versioning.handle({
    operation: 'recallApproval', tokenType: 'Bearer', documentId: first.attached.ID,
    expectedVersionId: first.attached.currentVersionID, approvalGuid: 'synthetic-approval', operationId: recallId
  })
  assert.equal(recalled.recalled, true)
  const second = await h.complete(await h.queue(await h.prepare(first)))
  const next = await second.versioning.handle({
    operation: 'attachVersion', tokenType: 'Bearer', projectId, documentId: first.attached.ID,
    expectedVersionId: first.attached.currentVersionID, uploadId: second.prepared.data.uploadId,
    jobId: second.finished.data.jobId, operationId: second.input.submissionId,
    submissionId: second.input.submissionId, fileName: second.input.fileName
  })
  assert.equal(next.ID, first.attached.ID)
  assert.notEqual(next.currentVersionID, first.attached.currentVersionID)
  const groupId = randomUUID()
  const saved = await second.versioning.handle({
    operation: 'saveSubmissionGroup', tokenType: 'Bearer', groupId, expectedRevision: 0,
    group: { id: groupId, revision: 0, projectId, projectName: 'Synthetic', sourceDocumentId: 'source',
      scope: 'currentPage', pageCount: 1, format: 'png', files: [{
        artifactId: randomUUID(), submissionId: second.input.submissionId, documentId: next.ID,
        documentVersionId: next.currentVersionID, fileName: 'export.png', templateId: 'synthetic-template'
      }] }
  })
  assert.equal(saved.revision, 1)
  assert.equal((await second.versioning.handle({ operation: 'getSubmissionGroup', tokenType: 'Bearer', groupId })).files[0].documentVersionId,
    next.currentVersionID)
  assert.deepEqual(h.providerWrites, ['upload', 'DOCU', 'recall', 'upload', 'DOCV'])
  assert.ok(!JSON.stringify([...h.collections.values()].flatMap(collection => [...collection.records.values()])).includes(first.token))
})

test('independent Database workflows exceed lifetime Files bounds while bounded live reservations are reclaimed', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const h = await harness()
  const s = await h.service()
  let first
  for (let index = 0; index < 260; index++) {
    const attached = await h.attach(await h.complete(await h.queue(await h.prepare(s))))
    first ??= attached
    t.mock.timers.tick(100000)
    await attached.uploads.handle({ operation: 'deleteUpload', uploadId: attached.prepared.data.uploadId }, attached.ctx.owner)
  }
  for (let index = 0; index < 55; index++) {
    const groupId = randomUUID()
    await s.versioning.handle({
      operation: 'saveSubmissionGroup', tokenType: 'Bearer', groupId, expectedRevision: 0,
      group: { id: groupId, revision: 0, projectId, projectName: 'Synthetic', sourceDocumentId: 'source',
        scope: 'currentPage', pageCount: 1, format: 'png', files: [] }
    })
  }
  assert.equal(h.collections.get(COLLECTIONS.intents).records.size, 260)
  assert.equal(h.collections.get(COLLECTIONS.operations).records.size, 260)
  assert.equal(h.collections.get(COLLECTIONS.groups).records.size, 55)
  assert.equal((await s.repository.read('controls', 'authority')).value.reservations.length, 0)
  assert.equal((await s.uploads.submissionStatus(first.prepared.data.uploadId)).phase, 'attached')
  await assert.rejects(h.prepare(s, first.input), { code: 'TENANT_SUBMISSION_REPLAY_BLOCKED' })
  assert.equal(h.blobs.size, 0)
})

test('reservation journals resume allocation and reclaim after lost cross-record acknowledgements without a provider replay', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const h = await harness()
  const s = await h.service()
  const input = metadata()
  h.hooks.afterUpdate = async name => {
    if (name !== COLLECTIONS.controls) return
    delete h.hooks.afterUpdate
    throw new Error('lost reservation acknowledgement')
  }
  await assert.rejects(h.prepare(s, input), { code: 'DATABASE_WRITE_UNCONFIRMED' })
  const resumed = await h.prepare(s, input)
  assert.equal((await s.repository.read('controls', 'authority')).value.reservations.length, 1)
  assert.equal((await s.store.getIntent(resumed.prepared.data.uploadId, s.ctx.owner)).reservation.phase, 'reserved')
  t.mock.timers.tick(100000)
  h.hooks.afterUpdate = async (name, record) => {
    if (name !== COLLECTIONS.controls || record.value.reservations.length) return
    delete h.hooks.afterUpdate
    throw new Error('lost release acknowledgement')
  }
  await assert.rejects(s.uploads.handle({ operation: 'deleteUpload', uploadId: resumed.prepared.data.uploadId }, s.ctx.owner),
    { code: 'DATABASE_WRITE_UNCONFIRMED' })
  assert.equal((await s.store.recoverUpload(resumed.prepared.data.uploadId)).reservation, 'released')
  assert.equal((await s.repository.read('controls', 'authority')).value.reservations.length, 0)
  assert.equal(h.providerWrites.length, 0)
})

test('a queued prepared dispatch resumes after a crash, but an uncertain dispatch claim can never invoke twice', async () => {
  const h = await harness()
  const s = await h.prepare()
  const finish = { operation: 'finishUpload', tokenType: 'Bearer', uploadId: s.prepared.data.uploadId, transferId: randomUUID() }
  h.hooks.afterUpdate = async (name, record) => {
    if (name !== COLLECTIONS.intents || record.value.upload?.state !== 'queued') return
    delete h.hooks.afterUpdate
    throw new Error('crash after queue commit, before dispatch claim')
  }
  await assert.rejects(s.uploads.handle(finish, s.ctx.owner, s.token), { code: 'DATABASE_WRITE_UNCONFIRMED' })
  assert.equal(h.dispatches.length, 0)
  assert.equal((await s.uploads.handle(finish, s.ctx.owner, s.token)).statusCode, 202)
  await s.uploads.handle(finish, s.ctx.owner, s.token)
  assert.equal(h.dispatches.length, 1)
  await s.uploads.runWorker(h.dispatches[0])
  const next = await h.prepare(s)
  const nextFinish = { ...finish, uploadId: next.prepared.data.uploadId, transferId: randomUUID() }
  h.hooks.afterUpdate = async (name, record) => {
    if (name !== COLLECTIONS.intents || record.value.execution?.dispatch !== 'dispatching') return
    delete h.hooks.afterUpdate
    throw new Error('lost dispatch-claim acknowledgement')
  }
  await assert.rejects(s.uploads.handle(nextFinish, s.ctx.owner, s.token), { code: 'DATABASE_WRITE_UNCONFIRMED' })
  await assert.rejects(s.uploads.handle(nextFinish, s.ctx.owner, s.token), { code: 'UPLOAD_DISPATCH_UNCONFIRMED' })
  assert.equal(h.dispatches.length, 1)
})

test('competing allocation journals atomically enforce byte quotas and resume the same identity after capacity is freed', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const h = await harness()
  const selected = { ...config, upload: { ...config.upload, maxBytes: 3, userBytes: 3, orgBytes: 6 } }
  const s = await h.service(context(), { selected })
  const inputs = [metadata(), metadata()]
  const allocations = await Promise.allSettled(inputs.map(input => h.prepare(s, input)))
  assert.equal(allocations.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(allocations.find(result => result.status === 'rejected').reason.code, 'STORAGE_QUOTA_EXCEEDED')
  const winner = allocations.find(result => result.status === 'fulfilled').value
  const loser = inputs[allocations.findIndex(result => result.status === 'rejected')]
  await h.prepare(await h.service(context(1, 'b'.repeat(64)), { selected }))
  const third = await h.service(context(1, 'f'.repeat(64)), { selected })
  await assert.rejects(h.prepare(third), { code: 'STORAGE_QUOTA_EXCEEDED' })
  t.mock.timers.tick(100000)
  await s.uploads.handle({ operation: 'deleteUpload', uploadId: winner.prepared.data.uploadId }, s.ctx.owner)
  const resumed = await h.prepare(s, loser)
  assert.equal((await s.store.getIntentBySubmission(loser.submissionId, s.ctx.owner)).uploadId, resumed.prepared.data.uploadId)
  assert.equal((await s.repository.read('controls', 'authority')).value.reservations.length, 2)
})

test('competing Database workers and attachments issue one provider write; unknown transfer and approval outcomes stay terminal', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const h = await harness()
  const s = await h.queue()
  const workers = await Promise.all([s.uploads.runWorker(s.worker), s.uploads.runWorker(s.worker)])
  assert.equal(workers.filter(outcome => outcome.claimed === false).length, 1)
  const attachments = await Promise.allSettled([
    s.uploads.attachDocument({ uploadId: s.prepared.data.uploadId, projectId }, s.token),
    s.uploads.attachDocument({ uploadId: s.prepared.data.uploadId, projectId }, s.token)
  ])
  assert.equal(attachments.filter(outcome => outcome.status === 'fulfilled').length, 1)
  assert.deepEqual(h.providerWrites, ['upload', 'DOCU'])
  const attached = attachments.find(outcome => outcome.status === 'fulfilled').value
  const approval = { submissionId: s.input.submissionId, documentVersionId: attached.documentVersionId,
    templateId: 'synthetic-template', paths: [] }
  await s.uploads.claimApproval(approval)
  await s.uploads.recordApproval(approval, { phase: 'unknown' })
  await assert.rejects(s.uploads.claimApproval(approval), { code: 'APPROVAL_OUTCOME_UNKNOWN' })
  const uncertain = await h.queue(await h.prepare(s))
  h.hooks.upload = async () => { throw new Error('connection lost') }
  assert.equal((await uncertain.uploads.runWorker(uncertain.worker)).state, 'outcomeUnknown')
  assert.equal((await uncertain.uploads.runWorker(uncertain.worker)).claimed, false)
  await assert.rejects(uncertain.uploads.attachDocument({ uploadId: uncertain.prepared.data.uploadId, projectId }, uncertain.token),
    { code: 'TENANT_ATTACHMENT_UNCONFIRMED' })
  assert.deepEqual(h.providerWrites, ['upload', 'DOCU', 'upload'])
  t.mock.timers.tick(800000)
  await uncertain.uploads.handle({ operation: 'deleteUpload', uploadId: uncertain.prepared.data.uploadId }, uncertain.ctx.owner)
  assert.equal((await uncertain.uploads.submissionStatus(uncertain.prepared.data.uploadId)).phase, 'uploadUnknown')
  await assert.rejects(h.prepare(s, uncertain.input), { code: 'TENANT_SUBMISSION_REPLAY_BLOCKED' })
})

test('confirmed version journal repairs attachment tracking after a crash without repeating DOCU', async () => {
  const h = await harness()
  const s = await h.complete()
  const request = {
    operation: 'attachVersion', tokenType: 'Bearer', projectId, uploadId: s.prepared.data.uploadId,
    jobId: s.finished.data.jobId, operationId: s.input.submissionId,
    submissionId: s.input.submissionId, fileName: s.input.fileName
  }
  h.hooks.beforeUpdate = async (name, record) => {
    if (name !== COLLECTIONS.intents || record.value.phase !== 'attached') return
    delete h.hooks.beforeUpdate
    throw new Error('attachment checkpoint unavailable')
  }
  await assert.rejects(s.versioning.handle(request), { code: 'VERSION_OUTCOME_UNKNOWN' })
  const operation = await s.repository.read('operations', s.input.submissionId, { owner: s.ctx.owner })
  assert.equal(operation.value.state, 'confirmed')
  const restarted = await h.service(s.ctx)
  assert.equal((await restarted.versioning.handle({
    operation: 'getVersionOperation', tokenType: 'Bearer', operationId: s.input.submissionId
  })).state, 'completed')
  assert.equal((await s.uploads.submissionStatus(s.prepared.data.uploadId)).phase, 'attached')
  assert.deepEqual(h.providerWrites, ['upload', 'DOCU'])
  assert.equal((await restarted.versioning.handle(request)).ID, operation.value.result.ID)
  assert.deepEqual(h.providerWrites, ['upload', 'DOCU'])
})

test('competing Database DOCV operations share one target claim and uncertain provider outcomes keep that claim', async () => {
  const h = await harness()
  const original = await h.attach()
  const first = await h.complete(await h.queue(await h.prepare(original)))
  const second = await h.complete(await h.queue(await h.prepare(original)))
  const request = s => ({
    operation: 'attachVersion', tokenType: 'Bearer', projectId, documentId: original.attached.ID,
    expectedVersionId: original.attached.currentVersionID, uploadId: s.prepared.data.uploadId,
    jobId: s.finished.data.jobId, operationId: s.input.submissionId, submissionId: s.input.submissionId, fileName: s.input.fileName
  })
  let arrived = 0
  let release
  const barrier = new Promise(resolve => { release = resolve })
  h.hooks.beforeInsert = async name => {
    if (name !== COLLECTIONS.targets) return
    if (++arrived === 2) release()
    await barrier
  }
  const attempts = await Promise.allSettled([first.versioning.handle(request(first)), second.versioning.handle(request(second))])
  delete h.hooks.beforeInsert
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(h.providerWrites.filter(path => path === 'DOCV').length, 1)
  const winner = attempts.find(result => result.status === 'fulfilled').value
  const next = await h.complete(await h.queue(await h.prepare(original)))
  h.hooks.rest = async (method, path) => { if (path === 'DOCV') throw new Error('provider connection lost') }
  const uncertain = { ...request(next), expectedVersionId: winner.currentVersionID }
  await assert.rejects(next.versioning.handle(uncertain), { code: 'VERSION_OUTCOME_UNKNOWN' })
  assert.equal((await next.repository.read('targets', original.attached.ID)).value.state, 'writing')
  assert.equal((await next.versioning.handle({
    operation: 'getVersionContext', tokenType: 'Bearer', documentId: original.attached.ID
  })).canAddVersion, false)
  await assert.rejects(next.versioning.handle(uncertain), { code: 'VERSION_OUTCOME_UNKNOWN' })
  assert.equal(h.providerWrites.filter(path => path === 'DOCV').length, 2)
})

test('Database admission keeps user/connection quotas, owner isolation and fences without dropping in-flight checkpoints', async () => {
  const h = await harness()
  const first = await h.queue()
  const sameOwner = await h.prepare(first)
  await assert.rejects(h.queue(sameOwner), { code: 'TENANT_UPLOAD_BUSY' })
  const second = await h.queue(await h.prepare(await h.service(context(1, 'b'.repeat(64)))))
  const third = await h.prepare(await h.service(context(1, 'f'.repeat(64))))
  await assert.rejects(h.queue(third), { code: 'TENANT_UPLOAD_BUSY' })
  const other = await h.service(context(2))
  await assert.rejects(other.uploads.submissionStatus(first.prepared.data.uploadId), { code: 'TENANT_SUBMISSION_NOT_FOUND' })
  await assert.rejects(second.uploads.claimApproval({
    submissionId: first.input.submissionId, documentVersionId: 'e'.repeat(32), templateId: 'synthetic', paths: []
  }), { code: 'TENANT_SUBMISSION_NOT_FOUND' })
  h.hooks.upload = async () => {
    const control = await first.repository.read('controls', 'authority')
    await first.repository.compareAndSwap('controls', 'authority', control.revision, { ...control.value, state: 'draining' })
    h.suspend()
    return new Response(JSON.stringify({ data: { handle: 'synthetic-late-handle' } }))
  }
  assert.equal((await first.uploads.runWorker(first.worker)).state, 'completed')
  assert.equal((await first.uploads.submissionStatus(first.prepared.data.uploadId)).phase, 'uploaded')
  await assert.rejects(first.uploads.handle(metadata(), first.ctx.owner), { code: 'TENANT_CONNECTION_SUSPENDED' })
  await assert.rejects(first.uploads.runWorker(first.worker), { code: 'TENANT_CONNECTION_SUSPENDED' })
})
