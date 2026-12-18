const assert = require('node:assert/strict')
const { test } = require('node:test')
const { randomUUID, createHash } = require('node:crypto')
const { reconnect } = require('../actions/workfront-proxy/reconnection')
const { validateInput } = require('../actions/workfront-proxy/validation')
const { createAction } = require('../actions/workfront-proxy')
const { harness, config, projectId, context } = require('./helpers/database-workflows')

const documentId = 'd'.repeat(32)
const savedVersionId = 'e'.repeat(32)
const currentVersionId = 'f'.repeat(32)

async function setup () {
  const h = await harness()
  const ctx = context()
  ctx.owner = createHash('sha256').update(JSON.stringify([
    2, config.ownerNamespace, ctx.tenantId, ctx.connectionId, ctx.organizationId, 'synthetic-user'
  ])).digest('hex')
  const s = await h.service(ctx)
  const calls = []
  const doc = { ID: documentId, currentVersionID: currentVersionId, projectID: projectId,
    customerID: s.ctx.customerId, esmID: 'synthetic-esm', name: 'Page 1', currentVersion: { esmVersionID: '1' } }
  const saved = { ID: savedVersionId, documentID: documentId, customerID: s.ctx.customerId }
  const project = { ID: projectId, customerID: s.ctx.customerId, esmID: 'synthetic-project' }
  const input = {
    operation: 'inspectDocumentAssociation', tokenType: 'Bearer', workfrontHost: s.ctx.host,
    previousConnection: { tenantId: 'previous-tenant-aaaaaaaa', connectionId: 'previous-connection-aaaaaaaa' },
    groupId: randomUUID(), submissionId: randomUUID(), documentId, documentVersionId: savedVersionId
  }
  const deps = {
    uploads: s.uploads, token: s.token,
    fetch: async (url, options) => {
      assert.equal(options.method, 'GET')
      assert.equal(options.headers.Authorization, `Bearer ${s.token}`)
      assert.equal(new URL(url).hostname, s.ctx.host)
      calls.push({ method: options.method, path: new URL(url).pathname })
      return new Response(JSON.stringify({ isApprovalActive: true }))
    },
    rest: async (method, path, query, body, timeout, version) => {
      calls.push({ method, path, query, version })
      assert.equal(method, 'GET', 'Reconnection must never mutate Workfront')
      if (path === `DOCU/${documentId}`) {
        assert.equal(version, '22.0')
        return structuredClone(doc)
      }
      if (path === `DOCV/${savedVersionId}`) return structuredClone(saved)
      assert.equal(path, `PROJ/${projectId}`)
      assert.equal(version, '22.0')
      return structuredClone(project)
    }
  }
  return { h, s, calls, doc, saved, project, input, deps,
    run: value => reconnect(config, s.ctx, value ?? input, deps) }
}

test('inspection is read-only; confirmed recovery restores current-version tracking idempotently without upload or approval admission', async () => {
  const f = await setup()
  await assert.rejects(f.s.uploads.assertTrackedDocument(documentId), { code: 'TENANT_DOCUMENT_NOT_TRACKED' })
  const reviewed = await f.run()
  assert.equal(reviewed.context.version, '2')
  assert.equal(reviewed.context.documentVersionId, currentVersionId)
  assert.equal(await f.s.store.getIntentBySubmission(f.input.submissionId, f.s.ctx.owner), null)
  await assert.rejects(f.s.uploads.assertTrackedDocument(documentId), { code: 'TENANT_DOCUMENT_NOT_TRACKED' })
  const confirm = { ...f.input, operation: 'reconnectDocumentAssociation', expectedVersionId: currentVersionId }
  const first = await f.run(confirm)
  const repeats = await Promise.all([f.run(confirm), f.run({ ...confirm, previousConnection: {
    connectionId: confirm.previousConnection.connectionId, tenantId: confirm.previousConnection.tenantId
  } })])
  assert.deepEqual(repeats, [first, first])
  await f.s.uploads.assertTrackedDocument(documentId, currentVersionId)
  const intent = await f.s.store.getIntentBySubmission(first.submissionId, f.s.ctx.owner)
  assert.equal(intent.reconnected, true)
  assert.equal(intent.reservation.phase, 'released')
  assert.equal(intent.upload, undefined)
  await f.s.uploads.verifyVersionGroup({ projectId, files: [{
    documentId, documentVersionId: currentVersionId, submissionId: first.submissionId
  }] })
  await assert.rejects(f.s.uploads.claimApproval({ submissionId: first.submissionId,
    documentVersionId: currentVersionId, templateId: 'template', paths: [] }), { code: 'TENANT_APPROVAL_NOT_OWNED' })
  const other = await f.h.service(context(1, 'b'.repeat(64)))
  await assert.rejects(other.uploads.assertTrackedDocument(documentId), { code: 'TENANT_DOCUMENT_NOT_TRACKED' })
  assert.deepEqual(f.h.providerWrites, [])
  assert.deepEqual(f.h.dispatches, [])
  assert.equal(f.h.blobs.size, 0)
  assert.ok(f.calls.every(call => call.method === 'GET'))
})

test('reconnection validates customer, source version, ESM project, previous connection and review currentness before importing', async () => {
  for (const change of [
    f => { f.doc.customerID = 'a'.repeat(32) },
    f => { f.saved.documentID = 'a'.repeat(32) },
    f => { f.saved.customerID = 123 },
    f => { f.doc.esmID = '' },
    f => { f.project.esmID = null },
    f => { f.project.customerID = 'a'.repeat(32) },
    f => { f.input.workfrontHost = 'other.my.workfront.com' },
    f => { f.input.previousConnection = { tenantId: f.s.ctx.tenantId, connectionId: f.s.ctx.connectionId } },
    f => { f.input.expectedVersionId = savedVersionId; f.input.operation = 'reconnectDocumentAssociation' }
  ]) {
    const f = await setup()
    change(f)
    await assert.rejects(f.run(), error => [403, 409].includes(error.status))
    await assert.rejects(f.s.uploads.assertTrackedDocument(documentId), { code: 'TENANT_DOCUMENT_NOT_TRACKED' })
  }
  const f = await setup()
  f.deps.rest = async () => { throw Object.assign(new Error('Denied'), { code: 'WORKFRONT_ACCESS_DENIED' }) }
  await assert.rejects(f.run(), { code: 'WORKFRONT_ACCESS_DENIED' })
  await assert.rejects(f.s.uploads.assertTrackedDocument(documentId), { code: 'TENANT_DOCUMENT_NOT_TRACKED' })
})

test('public recovery routing keeps tenant authentication, result binding and strict request validation', async () => {
  const f = await setup()
  const selected = { ...config, authMode: 'ims' }
  const action = createAction(selected, {
    tenantUploads: f.s.uploads, validateIMS: async () => assert.fail('Tenant verification is required'),
    verifyTenantPrincipal: async () => ({ subject: 'synthetic-user', organizationIds: [f.s.ctx.organizationId] }),
    findActiveConnection: async () => ({ ...f.s.ctx, state: 'active' }),
    fetch: async (url, options) => {
      const path = new URL(url).pathname
      if (path.includes('/unified-approvals-connector/')) return f.deps.fetch(url, options)
      assert.equal(options.method, 'GET')
      assert.equal(options.headers.Authorization, `Bearer ${f.s.token}`)
      const data = path.endsWith(`/DOCU/${documentId}`) ? f.doc
        : path.endsWith(`/DOCV/${savedVersionId}`) ? f.saved : f.project
      return new Response(JSON.stringify({ data }), { headers: { 'Content-Type': 'application/json' } })
    }
  })
  const params = body => ({ __ow_method: 'post', __ow_headers: {
    'content-type': 'application/json',
    authorization: `Bearer ${f.s.token}`, 'x-workfront-access-token': f.s.token,
    'x-gw-ims-org-id': f.s.ctx.organizationId, origin: config.origins[0]
  }, __ow_body: Buffer.from(JSON.stringify(body)).toString('base64') })
  const result = await action(params(f.input))
  assert.equal(result.statusCode, 200, JSON.stringify(result.body))
  assert.equal(result.body.data.connectionId, f.s.ctx.connectionId)
  assert.equal(result.body.data.result.context.documentId, documentId)
  const mixed = params(f.input)
  mixed.__ow_headers['x-workfront-access-token'] = 'another-token'
  assert.equal((await action(mixed)).statusCode, 403)
  for (const change of [{ host: 'evil.example' }, { tokenType: 'sessionID' }, { documentId: [documentId] },
    { groupId: 'not-a-uuid' }, { previousConnection: { tenantId: 'short' } }, { accessToken: 'override' }]) {
    assert.throws(() => validateInput({ ...f.input, ...change }, config), { code: 'INVALID_INPUT' })
  }
  assert.throws(() => validateInput(f.input, { ...config, serviceMode: 'singleTenant' }), { code: 'INVALID_INPUT' })
})

test('a changing current version or disabled connection during verification prevents tracking admission', async () => {
  for (const disabled of [false, true]) {
    const f = await setup()
    const rest = f.deps.rest
    let documentReads = 0
    f.deps.rest = async (...args) => {
      if (disabled && args[1] === `PROJ/${projectId}`) {
        f.h.registry.assertActiveConnection = async () => {
          throw Object.assign(new Error('Connection disabled'), { code: 'TENANT_CONNECTION_SUSPENDED' })
        }
      } else if (!disabled && args[1] === `DOCU/${documentId}` && ++documentReads === 2) {
        f.doc.currentVersionID = '9'.repeat(32)
      }
      return rest(...args)
    }
    await assert.rejects(f.run({ ...f.input, operation: 'reconnectDocumentAssociation', expectedVersionId: currentVersionId }),
      { code: disabled ? 'TENANT_CONNECTION_SUSPENDED' : 'RECONNECTION_VERSION_CHANGED' })
    assert.equal(await f.s.store.getIntentBySubmission(f.input.submissionId, f.s.ctx.owner), null)
    assert.deepEqual(f.h.providerWrites, [])
  }
})
