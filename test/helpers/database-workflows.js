const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { Readable } = require('node:stream')
const { TenantMetadataRepository } = require('../../actions/database/repository')
const { COLLECTIONS, ensureIndexes } = require('../../actions/database/schema')
const { DatabaseTenantWorkflowStore } = require('../../actions/database/workflows')
const { createTenantUploadService } = require('../../actions/workfront-proxy/tenant-uploads')
const { createTenantVersioningService } = require('../../actions/workfront-proxy/tenant-versioning')
const { TenantUploadStore } = require('../../actions/workfront-proxy/tenant-storage')

const config = {
  serviceMode: 'multiTenant', ownerNamespace: 'synthetic-db-workflow',
  host: 'legacy.my.workfront.adobe.com', imsOrg: '0'.repeat(24) + '@AdobeOrg',
  version: '21.0', timeout: 100, origins: ['https://localhost:5241'],
  upload: {
    maxBytes: 1024, capabilitySeconds: 30, allocationSeconds: 900, retentionSeconds: 3600,
    workerMs: 1000, userBytes: 4096, orgBytes: 8192, contentTypes: ['image/png']
  }
}
const context = (number = 1, owner = 'a'.repeat(64)) => ({
  tenantId: `tenant-${String(number).padStart(16, '0')}`,
  connectionId: `connection-${String(number).padStart(16, '0')}`,
  organizationId: number.toString(16).padStart(24, '0') + '@AdobeOrg',
  customerId: number.toString(16).padStart(32, '0'), host: `customer${number}.my.workfront.adobe.com`, owner
})
const projectId = 'c'.repeat(32)
const metadata = () => ({
  operation: 'prepareUpload', fileName: 'export.png', contentType: 'image/png', sizeBytes: 3, submissionId: randomUUID()
})

function databaseHarness () {
  const collections = new Map()
  const calls = []
  const hooks = {}
  const get = (record, key) => key.split('.').reduce((value, field) => value?.[field], record)
  const matches = (record, filter) => Object.entries(filter).every(([key, value]) => {
    if (key === '$or') return Array.isArray(value) && value.some(branch => matches(record, branch))
    const actual = get(record, key)
    if (!value || typeof value !== 'object') return actual === value
    return Object.entries(value).every(([operator, expected]) => operator === '$gt' ? actual > expected
      : operator === '$lte' ? actual <= expected : operator === '$in' ? expected.includes(actual)
        : operator === '$exists' ? (actual !== undefined) === expected : false)
  })
  const client = {
    async close () {},
    collection (name) {
      if (!collections.has(name)) collections.set(name, { records: new Map(), indexes: [] })
      const state = collections.get(name)
      return {
        async getIndexes () { return structuredClone(state.indexes) },
        async createIndex (key, options) { state.indexes.push({ key, ...options }) },
        async findOne (filter) {
          calls.push({ method: 'findOne', name, filter })
          return structuredClone([...state.records.values()].find(record => matches(record, filter)) ?? null)
        },
        async insertOne (record) {
          calls.push({ method: 'insertOne', name, record })
          if (hooks.beforeInsert) await hooks.beforeInsert(name, record)
          if (state.records.has(record._id)) throw new Error('duplicate')
          if (name === COLLECTIONS.intents && [...state.records.values()].some(existing =>
            existing.environment === record.environment && existing.tenantId === record.tenantId &&
            existing.connectionId === record.connectionId && existing.owner === record.owner &&
            existing.submissionId === record.submissionId)) throw new Error('duplicate submission')
          state.records.set(record._id, structuredClone(record))
          if (hooks.afterInsert) await hooks.afterInsert(name, record)
          return { acknowledged: true, insertedId: record._id }
        },
        async findOneAndUpdate (filter, update) {
          calls.push({ method: 'findOneAndUpdate', name, filter })
          if (hooks.beforeUpdate) await hooks.beforeUpdate(name, update.$set)
          const previous = [...state.records.values()].find(record => matches(record, filter))
          if (!previous) return null
          const next = { ...previous, ...structuredClone(update.$set) }
          for (const field of Object.keys(update.$unset)) delete next[field]
          state.records.set(next._id, next)
          if (hooks.afterUpdate) await hooks.afterUpdate(name, next)
          return structuredClone(next)
        },
        async countDocuments (filter) { return [...state.records.values()].filter(record => matches(record, filter)).length },
        async deleteOne (filter) {
          if (hooks.beforeDelete) await hooks.beforeDelete(name, filter)
          const row = [...state.records.values()].find(record => matches(record, filter))
          if (row) state.records.delete(row._id)
          if (hooks.afterDelete) await hooks.afterDelete(name, filter)
          return { acknowledged: true, deletedCount: row ? 1 : 0 }
        },
        async deleteMany (filter) {
          calls.push({ method: 'deleteMany', name, filter })
          if (hooks.beforeDelete) await hooks.beforeDelete(name, filter)
          let deletedCount = 0
          for (const row of [...state.records.values()]) {
            if (matches(row, filter)) {
              state.records.delete(row._id)
              deletedCount++
            }
          }
          if (hooks.afterDelete) await hooks.afterDelete(name, filter)
          return { acknowledged: true, deletedCount }
        },
        find (filter) {
          let order = {}
          let limit
          return {
            sort (input) { order = input; return this },
            limit (input) { limit = input; return this },
            async toArray () {
              assert.ok(Number.isInteger(limit) && limit <= 100, 'Every history query must have a bounded page')
              calls.push({ method: 'find', name, filter, limit })
              return structuredClone([...state.records.values()].filter(record => matches(record, filter)).sort((left, right) => {
                for (const [field, direction] of Object.entries(order)) {
                  if (get(left, field) !== get(right, field)) return (get(left, field) < get(right, field) ? -1 : 1) * direction
                }
                return 0
              }).slice(0, limit))
            },
            async close () {}
          }
        }
      }
    }
  }
  return { collections, calls, hooks, client }
}

async function initializeAuthority (client, selected, ctx, registry, files, fetch) {
  await ensureIndexes(client)
  const repository = new TenantMetadataRepository(client, selected, ctx, registry)
  let authority = await repository.read('controls', 'authority')
  if (!authority) {
    await repository.insert('controls', 'authority', {
      authority: 'database', state: 'active', migrationId: randomUUID(), verified: true,
      schemaVerified: 1, reservations: [], writers: []
    })
    authority = await repository.read('controls', 'authority')
  }
  const layout = new TenantUploadStore(selected, ctx, files, fetch)
  if (!(await layout.readAuthority()).marker) {
    await layout.initializeAuthority({ id: authority.value.migrationId, phase: 'database', fencedAt: Date.now() })
  }
  return authority.value.migrationId
}

async function harness () {
  const { collections, calls, hooks, client } = databaseHarness()
  const blobs = new Map()
  const documents = new Map()
  const approvals = new Map()
  const dispatches = []
  const providerWrites = []
  let serial = 0
  let suspended = false
  const registry = {
    async assertActiveConnection () {
      if (suspended) throw Object.assign(new Error('fenced'), { code: 'TENANT_CONNECTION_SUSPENDED' })
    },
    async assertCheckpointConnection () {}
  }
  await ensureIndexes(client)
  const files = {
    async generatePresignURL (key, options) {
      assert.ok(key.includes('/objects/'), 'Files is binary-only for Database workflows')
      return `https://storage.example/container/${key}?sp=${options.permissions}&sr=b&se=${encodeURIComponent(
        new Date(Date.now() + options.expiryInSeconds * 1000).toISOString())}`
    },
    async createReadStream (key) { return Readable.from([blobs.get(key).bytes]) }
  }
  const storageFetch = async (url, options) => {
    const key = new URL(url).pathname.slice('/container/'.length)
    assert.ok(key.includes('/objects/'))
    const previous = blobs.get(key)
    if (options.method === 'HEAD') return previous ? new Response(null, { headers: {
      etag: previous.etag, 'content-length': String(previous.bytes.length), 'x-ms-copy-status': 'success'
    } }) : new Response(null, { status: 404 })
    if (options.method === 'DELETE') {
      blobs.delete(key)
      return new Response(null, { status: 202 })
    }
    assert.equal(options.method, 'PUT')
    const source = blobs.get(new URL(options.headers['x-ms-copy-source']).pathname.slice('/container/'.length))
    if (!source || source.etag !== options.headers['x-ms-source-if-match']) return new Response(null, { status: 412 })
    blobs.set(key, { bytes: source.bytes, etag: `"${++serial}"` })
    return new Response(null, { status: 202 })
  }
  const fetch = async (url, options = {}) => {
    if (url.endsWith('/upload')) {
      for await (const chunk of options.body) assert.ok(chunk.length)
      providerWrites.push('upload')
      if (hooks.upload) return hooks.upload()
      return new Response(JSON.stringify({ data: { handle: `synthetic-handle-${serial}` } }))
    }
    const versionId = url.split('/').at(-1)
    if (options.method === 'DELETE') {
      providerWrites.push('recall')
      approvals.delete(versionId)
      return new Response(null, { status: 204 })
    }
    return new Response(JSON.stringify(approvals.get(versionId) ?? { isApprovalActive: true }))
  }
  const rest = async (method, path, query, body) => {
    if (path === `PROJ/${projectId}`) return { ID: projectId, esmID: 'synthetic-esm' }
    if (method === 'GET') return documents.get(path.split('/')[1])
    providerWrites.push(path)
    if (hooks.rest) await hooks.rest(method, path, query, body)
    if (path === 'DOCV') {
      const versionId = (++serial).toString(16).padStart(32, '0')
      documents.get(body.updates.documentID).currentVersionID = versionId
      return { ID: versionId, documentID: body.updates.documentID }
    }
    const documentId = (++serial).toString(16).padStart(32, '0')
    const versionId = (++serial).toString(16).padStart(32, '0')
    documents.set(documentId, { ID: documentId, currentVersionID: versionId, projectID: projectId,
      name: body.updates.name, currentVersion: { version: 1 } })
    return { ID: documentId, currentVersionID: versionId }
  }
  async function service (ctx = context(), { authority = true, selected = config } = {}) {
    const repository = new TenantMetadataRepository(client, selected, ctx, registry)
    if (authority && !await repository.read('controls', 'authority')) {
      await repository.insert('controls', 'authority', {
        authority: 'database', migrationId: randomUUID(), state: 'active', reservations: []
      })
    }
    const store = new DatabaseTenantWorkflowStore(selected, ctx, repository, files, storageFetch)
    const token = 'synthetic-individual-token'
    const deps = {
      store, fetch, rest, dispatch: async input => { dispatches.push(input) },
      verifyWorker: async () => ctx,
      authorize: async () => ({ revision: 'synthetic-readiness', expiresAt: Date.now() + 60000 })
    }
    const uploads = createTenantUploadService(selected, ctx, deps)
    const versioning = createTenantVersioningService(selected, ctx, {
      uploads, owner: ctx.owner, fetch, rest, token, requesterSubject: async () => 'synthetic-requester'
    })
    return { ctx, store, repository, token, uploads, versioning, deps }
  }
  async function prepare (s, input = metadata()) {
    s ??= await service()
    const prepared = await s.uploads.handle(input, s.ctx.owner)
    blobs.set(s.store.objectKey(prepared.data.uploadId, 'staging'), { bytes: Buffer.from('abc'), etag: `"${++serial}"` })
    return { ...s, input, prepared }
  }
  async function queue (s) {
    s ??= await prepare()
    const finished = await s.uploads.handle({
      operation: 'finishUpload', tokenType: 'Bearer', uploadId: s.prepared.data.uploadId, transferId: randomUUID()
    }, s.ctx.owner, s.token)
    return { ...s, finished, worker: dispatches.at(-1) }
  }
  async function complete (s) {
    s ??= await queue()
    const outcome = await s.uploads.runWorker(s.worker)
    assert.equal(outcome.state, 'completed')
    return s
  }
  async function attach (s) {
    s ??= await complete()
    const attached = await s.versioning.handle({
      operation: 'attachVersion', tokenType: 'Bearer', projectId,
      uploadId: s.prepared.data.uploadId, jobId: s.finished.data.jobId,
      operationId: s.input.submissionId, submissionId: s.input.submissionId, fileName: s.input.fileName
    })
    return { ...s, attached }
  }
  return {
    client, files, storageFetch, collections, calls, hooks, blobs, dispatches, providerWrites, approvals, documents, registry,
    service, prepare, queue, complete, attach, suspend: () => { suspended = true }
  }
}

module.exports = { harness, databaseHarness, initializeAuthority, config, context, metadata, projectId }
