const { createHash, randomUUID } = require('node:crypto')
const { harness, config, context } = require('./database-workflows')
const { TenantRegistry } = require('../../actions/tenant-registry')
const { TenantUploadStore } = require('../../actions/workfront-proxy/tenant-storage')
const { TenantSubscriptionStore, provisionSubscriptions } = require('../../actions/tenant-subscriptions')
const { TenantMetadataRepository } = require('../../actions/database/repository')
const { POLICY } = require('../../actions/tenant-readiness')

async function integration () {
  const h = await harness()
  const selected = { ...config, tenantSubmissions: POLICY,
    deletions: { receiverUrl: 'https://synthetic-db-workflow.adobeioruntime.net/api/v1/web/expressuraproxy/workfront-delete-events' } }
  const metadata = new Map()
  const presign = h.files.generatePresignURL
  const binaryFetch = h.storageFetch
  h.files.generatePresignURL = (key, options) => key.includes('/objects/') ? presign(key, options)
    : `https://storage.example/container/${key}?sp=${options.permissions}&sr=b&se=${encodeURIComponent(new Date(Date.now() + 60000).toISOString())}`
  let revision = 0
  const fetch = async (url, options) => {
    const key = new URL(url).pathname.slice('/container/'.length)
    if (key.includes('/objects/')) return binaryFetch(url, options)
    const previous = metadata.get(key)
    if (options.method !== 'PUT') return previous ? new Response(previous.body, { headers: { etag: previous.etag } })
      : new Response(null, { status: 404 })
    if ((options.headers['If-None-Match'] === '*' && previous) ||
        (options.headers['If-Match'] && options.headers['If-Match'] !== previous?.etag)) return new Response(null, { status: 412 })
    const next = { body: options.body, etag: `"${++revision}"` }
    metadata.set(key, next)
    if (h.hooks.afterFilePut) await h.hooks.afterFilePut(key, next)
    return new Response(null, { status: 201, headers: { etag: next.etag } })
  }
  const registry = new TenantRegistry(selected, h.files, fetch)
  const input = context()
  const pending = await registry.beginConnection({ organizationId: input.organizationId, customerId: input.customerId, host: input.host })
  const connection = await registry.activateConnection(pending.organizationId, pending.connectionId)
  const ctx = { ...connection, owner: createHash('sha256').update(JSON.stringify([
    2, selected.ownerNamespace, connection.tenantId, connection.connectionId, connection.organizationId, 'synthetic-user'
  ])).digest('hex') }
  const ledger = new TenantUploadStore(selected, ctx, h.files, fetch)
  const subscriptions = new TenantSubscriptionStore(selected, h.files, fetch)
  const repository = new TenantMetadataRepository(h.client, selected, ctx, registry)
  const deps = { files: h.files, registry, fetch, storageFetch: fetch, registryFetch: fetch,
    databaseSession: work => work(h.client), authorize: async () => ({ revision: 'synthetic', expiresAt: Date.now() + 60000 }),
    verifyTenantPrincipal: async () => ({ subject: 'synthetic-user', organizationIds: [ctx.organizationId] }),
    findActiveConnection: id => registry.findActiveConnection(id),
    logger: { info () {}, debug () {}, error () {} } }
  async function cutover () {
    const existing = await repository.read('controls', 'authority')
    if (existing) return existing.value.migrationId
    const id = randomUUID()
    await repository.insert('controls', 'authority', { authority: 'database', state: 'active',
      migrationId: id, verified: true, schemaVerified: 1, reservations: [], writers: [] })
    await ledger.initializeAuthority({ id, fencedAt: Date.now(), phase: 'database' })
    return id
  }
  async function provision (connection = ctx, store = subscriptions) {
    const remote = new Map()
    const tokens = new Map()
    const provider = async (url, options) => {
      const id = new URL(url).pathname.split('/')[6]
      if (options.method === 'POST') {
        const input = JSON.parse(options.body)
        const key = `subscription-${remote.size + 1}`
        tokens.set(key, input.authToken)
        remote.set(key, { id: key, version: 'v2', customerId: connection.customerId, objId: null,
          objCode: input.objCode, eventType: input.eventType, url: input.url,
          authToken: '****' + input.authToken.slice(-4),
          subscription_url: { url: input.url, disabled_at: null, frozen_at: null } })
        return new Response(JSON.stringify({ id: key, version: 'v2' }), { status: 201, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify(id ? remote.get(id) : [...remote.values()]), { headers: { 'Content-Type': 'application/json' } })
    }
    await provisionSubscriptions(selected, connection, 'synthetic-session', { store, key: 'f'.repeat(64), fetch: provider })
    return { remote, tokens }
  }
  const params = body => ({ __ow_method: 'post', __ow_headers: {
    origin: selected.origins[0], authorization: 'Bearer synthetic-token', 'content-type': 'application/json',
    'x-gw-ims-org-id': ctx.organizationId, 'x-workfront-access-token': 'synthetic-token'
  }, __ow_body: Buffer.from(JSON.stringify(body)).toString('base64') })
  return { ...h, config: selected, ctx, registry, repository, ledger, subscriptions, metadata, fetch, deps, cutover, provision, params }
}

module.exports = { integration }
