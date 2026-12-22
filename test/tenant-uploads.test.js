const assert = require('node:assert/strict')
const { test } = require('node:test')
const { randomUUID } = require('node:crypto')
const { integration } = require('./helpers/database-integration')
const { metadata } = require('./helpers/database-workflows')
const { createTenantUploadService } = require('../actions/workfront-proxy/tenant-uploads')
const { withSelectedUploads } = require('../actions/database/routing')

test('tenant uploads reject a Files-only store before allocating, staging or calling Workfront', async () => {
  const h = await integration()
  const store = { read: () => assert.fail('Files tracking must not be read'), edit: () => assert.fail('Files tracking must not be written') }
  const uploads = createTenantUploadService(h.config, h.ctx, { ...h.deps, store })
  await assert.rejects(uploads.handle(metadata(), h.ctx.owner), { code: 'DATABASE_UNAVAILABLE' })
  assert.equal(h.blobs.size, 0)
  assert.equal(h.providerWrites.length, 0)
})

test('missing, incomplete and mismatched authority cannot select a Files fallback', async () => {
  const h = await integration()
  const callback = () => assert.fail('Unverified authority must not execute workflows')
  await assert.rejects(withSelectedUploads(h.config, h.ctx, h.deps, callback), { code: 'DATABASE_CUTOVER_REQUIRED' })
  await h.cutover()
  const key = h.ledger.prefix + 'control.json'
  const saved = h.metadata.get(key)
  for (const changed of [{ phase: 'fenced' }, { id: randomUUID() }]) {
    const data = JSON.parse(saved.body)
    data.migration = { ...data.migration, ...changed }
    h.metadata.set(key, { ...saved, body: JSON.stringify(data) })
    await assert.rejects(withSelectedUploads(h.config, h.ctx, h.deps, callback), { code: 'DATABASE_CUTOVER_REQUIRED' })
  }
  h.metadata.set(key, saved)
  await assert.rejects(withSelectedUploads(h.config, h.ctx, { ...h.deps, databaseSession: undefined }, callback),
    { code: 'DATABASE_UNAVAILABLE' })
  assert.equal(h.providerWrites.length, 0)
})

test('existing migrated authority markers remain compatible without reading archived Files tracking', async () => {
  const h = await integration()
  await h.cutover()
  const key = h.ledger.prefix + 'control.json'
  const saved = h.metadata.get(key)
  const data = JSON.parse(saved.body)
  data.intents = [{ deliberatelyInvalidArchivedIntent: true }]
  data.uploads = [{ deliberatelyInvalidArchivedUpload: true }]
  data.versioning = { unusedHistoricalGroups: true }
  const archive = { ...saved, body: JSON.stringify(data) }
  h.metadata.set(key, archive)
  const uploads = await withSelectedUploads(h.config, h.ctx, h.deps, value => value)
  const input = metadata()
  const result = await uploads.handle(input, h.ctx.owner)
  assert.equal((await h.repository.findIntent(h.ctx.owner, { submissionId: input.submissionId })).key, result.data.uploadId)
  assert.deepEqual(h.metadata.get(key), archive)
  assert.equal((await uploads.storage()).repository.scope.connectionId, h.ctx.connectionId)
})

test('removed migration maintenance operations fail explicitly without changing authority or records', async () => {
  const h = await integration()
  await h.cutover()
  const maintenance = require('../actions/database/maintenance').createMaintenance(h.config, h.client, h.deps)
  const before = structuredClone([...h.metadata.entries()])
  const control = await h.repository.read('controls', 'authority')
  for (const operation of ['begin', 'step', 'status']) {
    await assert.rejects(maintenance({ operation, organizationId: h.ctx.organizationId,
      tenantId: h.ctx.tenantId, connectionId: h.ctx.connectionId, migrationId: randomUUID() }),
    { code: 'DATABASE_OPERATION_NOT_ALLOWED' })
  }
  assert.deepEqual([...h.metadata.entries()], before)
  assert.deepEqual(await h.repository.read('controls', 'authority'), control)
})
