const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createVersioningService, validate, sameRequester, VersionStore } = require('../actions/workfront-proxy/versioning')
const { validateInput } = require('../actions/workfront-proxy/validation')

class MemoryStore {
  constructor () { this.records = new Map(); this.revision = 0 }
  async read (kind, id) { return structuredClone(this.records.get(`${kind}/${id}`) ?? { value: null, etag: null }) }
  async write (kind, id, value, etag) {
    const key = `${kind}/${id}`
    assert.equal(this.records.get(key)?.etag ?? null, etag, 'Conditional write must use the current ETag')
    this.records.set(key, { value: structuredClone(value), etag: String(++this.revision) })
  }
}
const config = {
  host: 'example.my.workfront.adobe.com', imsOrg: '000000000000000000000001@AdobeOrg',
  version: '21.0', timeout: 100, origins: ['https://localhost:5241'], ownerNamespace: 'synthetic-runtime-namespace'
}
const ready = { isApprovalActive: true, isEsmAsset: true, frameSyncStatus: true, userInfo: { isEditable: true, hasLicenseAccess: true } }
function harness (initialApproval = ready, actor = 'requester@AdobeID') {
  let currentApproval = initialApproval
  let currentVersionID = 'version-1'
  let versionDetails = {}
  let failDelete = false
  let failRead = false
  let denyDelete = false
  let nextApproval
  const calls = []
  const storage = new MemoryStore()
  const rest = async (method, path, query, body, timeout, version = config.version) => {
    calls.push({ method, path, query, body, timeout, version })
    if (method === 'GET' && path.startsWith('DOCU/')) {
      assert.equal(version, '22.0', 'The ESM version selector requires API v22')
      if (failRead && currentVersionID === 'version-2') throw new Error('Temporary read failure')
      return {
      ID: path.slice(5), name: 'Campaign.png', currentVersionID, projectID: 'project', currentVersion: { version: currentVersionID === 'version-1' ? '1' : '2' },
      ...versionDetails
      }
    }
    if (path === 'PROJ/project') return { ID: 'project' }
    if (method === 'POST' && path === 'DOCV') {
      currentVersionID = 'version-2'
      return { ID: currentVersionID, documentID: body.updates.documentID }
    }
    if (method === 'POST' && path === 'DOCU') {
      currentVersionID = 'new-version'
      return { ID: 'new-document', currentVersionID }
    }
    throw new Error(`Unexpected REST call: ${method} ${path}`)
  }
  const fetch = async (url, options) => {
    calls.push({ method: options.method ?? 'GET', url, headers: options.headers })
    if (url.includes('/ims/userinfo/')) return Response.json({ sub: actor })
    if (options.method === 'DELETE') {
      if (denyDelete) return new Response(null, { status: 403 })
      if (failDelete) throw new TypeError('Connection lost')
      currentApproval = ready
      return new Response(null, { status: 204 })
    }
    const result = currentApproval
    if (nextApproval) { currentApproval = nextApproval; nextApproval = undefined }
    return Response.json(result)
  }
  const uploads = { handle: async () => ({ data: { state: 'completed', uploadId: 'upload', submissionId: 'submission-1', fileName: 'Campaign.png', handle: 'temporary-handle' } }) }
  const service = createVersioningService(config, { rest, fetch, owner: 'verified-owner', token: 'workfront-bearer', uploads, store: storage })
  return {
    service, calls, storage,
    setApproval: value => { currentApproval = value },
    setVersion: value => { currentVersionID = value },
    setVersionDetails: value => { versionDetails = value },
    failDelete: () => { failDelete = true },
    failRead: value => { failRead = value },
    denyDelete: () => { denyDelete = true },
    advanceApproval: value => { nextApproval = value }
  }
}
const pending = { ...ready, approvalGuid: 'approval-1', creatorId: 'requester@AdobeID', templateId: 'template', status: 'in review' }
const recall = { operation: 'recallApproval', documentId: 'document', expectedVersionId: 'version-1', approvalGuid: 'approval-1', operationId: 'recall-1' }
const attach = {
  operation: 'attachVersion', documentId: 'document', expectedVersionId: 'version-1',
  operationId: 'submission-1', submissionId: 'submission-1', projectId: 'project', uploadId: 'upload', jobId: 'job', fileName: 'Campaign.png'
}

test('ESM version display uses the zero-based system version, not a legacy label, in the same document GET', async () => {
  const h = harness()
  for (const [value, expected] of [['0', '1'], ['1', '2'], ['3', '4'], [4, '5']]) {
    h.setVersionDetails({ isEsmAsset: true, lastVersionNum: '99',
      currentVersion: { version: 'legacy-label', esmVersionID: value } })
    const result = await h.service.handle({ operation: 'getVersionContext', documentId: 'document' })
    assert.equal(result.version, expected)
  }
  const reads = h.calls.filter(call => call.method === 'GET' && call.path?.startsWith('DOCU/'))
  assert.equal(reads.length, 4)
  assert.ok(reads.every(call => call.version === '22.0'))
  assert.ok(reads.every(call => call.query.fields.split(',').includes('currentVersion:esmVersionID')))
  assert.ok(reads.every(call => !call.query.fields.includes('lastVersionNum') &&
    !call.query.fields.split(',').includes('currentVersion:version')))
  assert.equal(h.calls.some(call => call.method === 'POST'), false)
})

test('missing or malformed ESM versions remain unreported rather than falling back to a misleading label', async () => {
  const h = harness()
  for (const value of [undefined, null, '', ' ', '-1', '1.5', 'version-2', true, '9007199254740991']) {
    h.setVersionDetails({ isEsmAsset: true, lastVersionNum: '1',
      currentVersion: { version: '1', esmVersionID: value } })
    assert.equal((await h.service.handle({ operation: 'getVersionContext', documentId: 'document' })).version, '')
  }
})

test('only the exact authenticated subject, not a document owner or proxy actor, owns a pending request', async () => {
  assert.equal(sameRequester('requester@AdobeID', 'requester@AdobeID'), true)
  assert.equal(sameRequester('requester@AdobeID', 'REQUESTER@AdobeID'), false)
  assert.equal(sameRequester(undefined, 'requester@AdobeID'), false)
  const requester = harness(pending)
  assert.equal((await requester.service.handle({ operation: 'getVersionContext', documentId: 'document' })).canRecall, true)
  const collaborator = harness({ ...pending, realCreatorId: 'other@AdobeID' }, 'other@AdobeID')
  const context = await collaborator.service.handle({ operation: 'getVersionContext', documentId: 'document' })
  assert.equal(context.pending, true)
  assert.equal(context.canRecall, false)
  assert.equal(context.canAddVersion, false)
  await assert.rejects(collaborator.service.handle(recall), { code: 'RECALL_NOT_ALLOWED' })
  assert.equal(collaborator.calls.some(call => call.method === 'DELETE'), false)
})

test('recalls the exact pending approval once, accepts 204, and confirms no remaining workflow', async () => {
  const h = harness(pending)
  const first = await h.service.handle(recall)
  assert.equal(first.recalled, true)
  assert.equal((await h.service.handle({ operation: 'getVersionContext', documentId: 'document' })).canAddVersion, true)
  assert.deepEqual(await h.service.handle(recall), first)
  assert.equal(h.calls.filter(call => call.method === 'DELETE').length, 1)
  const request = h.calls.find(call => call.method === 'DELETE')
  assert.equal(request.url, `https://${config.host}/unified-approvals-connector/api/v1/approvals/DOCV/version-1`)
  assert.equal(request.headers.Authorization, 'Bearer workfront-bearer')
})

test('rejects stale approvals and pending version uploads before making a mutation', async () => {
  const h = harness(pending)
  await assert.rejects(h.service.handle({ ...recall, approvalGuid: 'replaced-approval' }), { code: 'RECALL_NOT_ALLOWED' })
  await assert.rejects(h.service.handle(attach), { code: 'VERSION_NOT_ALLOWED' })
  h.setVersion('newer-version')
  await assert.rejects(h.service.handle(recall), { code: 'DOCUMENT_VERSION_SUPERSEDED' })
  assert.equal(h.calls.some(call => call.method === 'POST' || call.method === 'DELETE'), false)
})

test('a needs-work decision does not bypass other active or pending stages', async () => {
  const h = harness({ ...pending, status: 'needs work', paths: [{
    stages: [{ status: 'in review', isActive: true, isCompleted: false }]
  }] })
  const context = await h.service.handle({ operation: 'getVersionContext', documentId: 'document' })
  assert.equal(context.pending, true)
  assert.equal(context.canAddVersion, false)
  await assert.rejects(h.service.handle(attach), { code: 'VERSION_NOT_ALLOWED' })
})

test('uncertain recall blocks further writes and reconciles only when the exact head has no workflow', async () => {
  const h = harness(pending)
  h.failDelete()
  await assert.rejects(h.service.handle(recall), { code: 'RECALL_OUTCOME_UNKNOWN', reconciliationRequired: true })
  await assert.rejects(h.service.handle(recall), { code: 'VERSION_OUTCOME_UNKNOWN' })
  assert.equal(h.calls.filter(call => call.method === 'DELETE').length, 1)
  assert.equal((await h.service.handle({ operation: 'getVersionContext', documentId: 'document' })).canAddVersion, false)
  h.setApproval(ready)
  assert.equal((await h.service.handle({ operation: 'getVersionContext', documentId: 'document' })).canAddVersion, true)
})

test('a definite recall denial is not reported as an unknown successful write or left holding the document', async () => {
  const h = harness(pending)
  h.denyDelete()
  await assert.rejects(h.service.handle(recall), { code: 'APPROVAL_ACCESS_FAILED', reconciliationRequired: false })
  assert.equal((await h.storage.read('operation', recall.operationId)).value.state, 'rejected')
  assert.equal((await h.storage.read('target', recall.documentId)).value.state, 'rejected')
  assert.equal((await h.service.handle({ operation: 'getVersionContext', documentId: 'document' })).canRecall, true)
})

test('recall rechecks pending state and requester immediately before deleting', async () => {
  for (const changed of [{ ...pending, status: 'approved' }, { ...pending, creatorId: 'other@AdobeID' }]) {
    const h = harness(pending)
    h.advanceApproval(changed)
    await assert.rejects(h.service.handle(recall), { code: 'VERSION_CONFLICT' })
    assert.equal(h.calls.some(call => call.method === 'DELETE'), false)
  }
})

test('attaches a DOCV to the existing document and repeats only the saved confirmation', async () => {
  const h = harness({ ...pending, status: 'needs work' }, 'another-uploader@AdobeID')
  const result = await h.service.handle(attach)
  assert.equal(result.ID, 'document')
  assert.equal(result.currentVersionID, 'version-2')
  assert.deepEqual(await h.service.handle(attach), result)
  const writes = h.calls.filter(call => call.method === 'POST')
  assert.equal(writes.length, 1)
  assert.equal(writes[0].path, 'DOCV')
  assert.equal(writes[0].version, '21.0')
  assert.deepEqual(writes[0].body.updates, { documentID: 'document', handle: 'temporary-handle', fileName: 'Campaign.png' })
  assert.ok(!JSON.stringify([...h.storage.records.values()]).includes('temporary-handle'))
})

test('trusts a successful DOCV response, commits one result and needs no post-write document GET', async t => {
  const h = harness()
  const writes = t.mock.method(h.storage, 'write')
  h.failRead(true)
  assert.equal((await h.service.handle(attach)).currentVersionID, 'version-2')
  const evidence = await h.storage.read('operation', attach.operationId)
  assert.equal(evidence.value.state, 'completed')
  assert.equal(evidence.value.result.ID, 'document')
  assert.equal(evidence.value.result.currentVersionID, 'version-2')
  assert.deepEqual(writes.mock.calls.filter(call => call.arguments[0] === 'operation').map(call => call.arguments[2].state),
    ['writing', 'completed'])
  assert.equal(h.calls.filter(call => call.method === 'GET' && call.path === 'DOCU/document').length, 2)
  h.failRead(false)
  const operation = await h.service.handle({ operation: 'getVersionOperation', operationId: attach.operationId })
  assert.equal(operation.state, 'completed')
  assert.equal((await h.service.handle({ operation: 'getVersionContext', documentId: 'document' })).canAddVersion, true)
  assert.equal(h.calls.filter(call => call.method === 'POST').length, 1)
})

test('added pages create documents; generic DOCV aliases cannot bypass guarded uploads', async () => {
  const h = harness()
  const { documentId, expectedVersionId, ...newFile } = attach
  const result = await h.service.handle(newFile)
  assert.equal(result.ID, 'new-document')
  assert.equal(h.calls.filter(call => call.method === 'POST' && call.path === 'DOCU').length, 1)
  for (const path of ['DOCV', 'documentVersion', 'docv/version-1']) {
    assert.throws(() => validateInput({
      operation: 'apiRequest', tokenType: 'Bearer', method: 'POST', path, body: { updates: { documentID: 'document' } }
    }, config), { code: 'GUARDED_VERSION_REQUIRED' })
  }
})

test('an attachment operation cannot be reused with different target or file metadata', async () => {
  const h = harness()
  await h.service.handle(attach)
  await assert.rejects(h.service.handle({ ...attach, fileName: 'Different.png' }), { code: 'VERSION_CONFLICT' })
})

test('group saves reject stale revisions and preserve excluded documents without deleting them', async () => {
  const h = harness()
  const group = {
    id: 'group', sourceDocumentId: 'source', projectId: 'project', projectName: 'Project',
    format: 'png', scope: 'entireDocument', pageCount: 2, revision: 0,
    files: [{ artifactId: 'page-a', pageId: 'source-a', documentId: 'document', documentVersionId: 'version-1',
      fileName: 'Campaign.png', templateId: 'template', submissionId: 'submission' }],
    excluded: []
  }
  const input = { operation: 'saveSubmissionGroup', tokenType: 'Bearer', groupId: 'group', expectedRevision: 0, group }
  validate(input)
  assert.throws(() => validate({ ...input, group: { ...group, credentials: 'not-allowed' } }), { code: 'INVALID_INPUT' })
  const saved = await h.service.handle(input)
  assert.equal(saved.revision, 1)
  await assert.rejects(h.service.handle(input), { code: 'VERSION_CONFLICT' })
  assert.equal(h.calls.some(call => call.method === 'DELETE'), false)
})

test('new document creation leaves version numbering to Workfront', async () => {
  const h = harness()
  const { documentId, expectedVersionId, ...input } = attach
  await h.service.handle(input)
  const writes = h.calls.filter(call => call.method === 'POST')
  assert.equal(writes.length, 1)
  assert.equal(writes[0].path, 'DOCU')
  assert.deepEqual(writes[0].body.updates.currentVersion, { fileName: input.fileName })
  assert.equal(Object.hasOwn(writes[0].body.updates, 'lastVersionNum'), false)
})

test('conditional persistent storage rejects concurrent writes rather than overwriting progress', async () => {
  const requests = []
  const files = { generatePresignURL: async (key, options) =>
    `https://storage.example/${key}?sp=${options.permissions}&sr=b&se=${encodeURIComponent(new Date(Date.now() + 30000).toISOString())}` }
  const store = new VersionStore(config, files, async (url, options) => {
    requests.push({ url, options })
    return new Response(null, { status: 412 })
  })
  await assert.rejects(store.write('group', 'group', { revision: 2 }, '"previous"'), { code: 'VERSION_CONFLICT' })
  assert.equal(requests[0].options.headers['If-Match'], '"previous"')
})
