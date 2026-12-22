const { integration } = require('./database-integration')
const { TenantRegistry } = require('../../actions/tenant-registry')
const { createTenantDeletionService } = require('../../actions/tenant-deletion')
const { DeletionStore, EXECUTION_DRAIN_MS } = require('../../actions/tenant-deletion-storage')
const { createAction } = require('../../actions/workfront-proxy')
const { randomUUID } = require('node:crypto')

const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const CLIENT = 'synthetic-cleanup-client'
const TOKEN = `header.${Buffer.from(JSON.stringify({ client_id: CLIENT, type: 'access_token', scope: 'openid profile' })).toString('base64url')}.signature`

async function deletionHarness ({ databaseReady = true } = {}) {
  const h = await integration()
  h.config = { ...h.config, tenantIdentity: { clientIds: [CLIENT] } }
  h.time = Date.now()
  h.isAdmin = true
  h.remote = new Map()
  h.remoteCalls = []
  h.identityCalls = []
  h.sessionCustomer = h.ctx.customerId
  h.currentOrganization = h.ctx.organizationId
  h.storageHooks = {}
  const originalFetch = h.fetch
  h.storageFetch = async (url, options) => {
    const key = new URL(url).pathname.slice('/container/'.length)
    if (h.storageHooks.before) await h.storageHooks.before(key, options)
    const current = h.metadata.get(key)
    let response
    if (!key.includes('/objects/') && options.method === 'DELETE') {
      if (options.headers?.['If-Match'] && current?.etag !== options.headers['If-Match']) response = new Response(null, { status: current ? 412 : 404 })
      else { h.metadata.delete(key); response = new Response(null, { status: current ? 202 : 404 }) }
    } else if (!key.includes('/objects/') && options.method === 'HEAD') {
      response = new Response(null, current ? { headers: { etag: current.etag } } : { status: 404 })
    } else response = await originalFetch(url, options)
    if (h.storageHooks.after) await h.storageHooks.after(key, options)
    return response
  }
  h.files.list = async prefix => [...h.metadata.keys(), ...h.blobs.keys()].filter(key => key.startsWith(prefix)).sort().slice(0, 1000)
  h.registry = new TenantRegistry(h.config, h.files, h.storageFetch)
  h.journal = new DeletionStore(h.registry)
  h.provider = async (url, options) => {
    const parsed = new URL(url)
    if (parsed.hostname === 'ims-na1.adobelogin.com') {
      h.identityCalls.push(parsed.pathname)
      return json(parsed.pathname.endsWith('validate_token/v1') ? { valid: true } : { sub: 'private-cleanup-subject' })
    }
    if (parsed.pathname.endsWith('/cust/currentCustomer')) {
      h.identityCalls.push(parsed.pathname)
      return json({ data: [{ ID: h.ctx.customerId, imsOrgID: h.currentOrganization }] })
    }
    if (parsed.pathname.endsWith('/session')) {
      h.identityCalls.push(parsed.pathname)
      return h.authExpired ? json({}, 401) : json({ data: {
        userID: 'c'.repeat(32), customerID: h.sessionCustomer, isAdmin: h.isAdmin, sessionID: 'private-cleanup-session'
      } })
    }
    h.remoteCalls.push({ url: String(url), method: options.method })
    if (h.remoteHook) {
      const response = await h.remoteHook(url, options)
      if (response) return response
    }
    const id = parsed.pathname.split('/')[6]
    if (options.method === 'DELETE') {
      h.remote.delete(id)
      return new Response(null, { status: 204 })
    }
    return id ? h.remote.has(id) ? json(h.remote.get(id)) : json({}, 404) : json([...h.remote.values()])
  }
  h.dependencies = { ...h.deps, registry: h.registry, tenantRegistry: h.registry, files: h.files, registryFiles: h.files,
    registryFetch: h.storageFetch, storageFetch: h.storageFetch, fetch: h.provider, now: () => h.time,
    deletionKey: 'a'.repeat(64) }
  h.service = createTenantDeletionService(h.config, h.registry, h.dependencies)
  h.binding = { subject: 'private-cleanup-subject', organizationId: h.ctx.organizationId, customerId: h.ctx.customerId, host: h.ctx.host }
  h.context = () => h.service.context(h.binding, true)
  h.disable = () => h.registry.suspendConnection(h.ctx.organizationId, h.ctx.connectionId)
  h.startInput = async () => ({ host: h.ctx.host, imsOrgId: h.ctx.organizationId, tenantId: h.ctx.tenantId,
    connectionId: h.ctx.connectionId, revision: (await h.context()).revision,
    idempotencyKey: randomUUID(), confirmedHost: h.ctx.host, consent: true })
  h.start = async () => h.service.start(h.binding, await h.startInput())
  h.advance = async (data, { wait = true } = {}) => {
    if (wait) h.time += EXECUTION_DRAIN_MS + 1
    data ??= await h.context()
    return h.service.continueDeletion(h.binding, { host: h.ctx.host, imsOrgId: h.ctx.organizationId,
      tenantId: data.tenantId, connectionId: data.connectionId, jobId: data.deletion.job.jobId, revision: data.revision }, 'private-cleanup-session')
  }
  h.finish = async (limit = 100) => {
    let data = await h.context()
    for (let count = 0; count < limit && !data.removed; count++) data = await h.advance(data)
    return data
  }
  h.provisionManaged = async () => { h.remote = (await h.provision()).remote }
  h.action = createAction(h.config, h.dependencies)
  h.params = body => ({
    __ow_method: 'post', __ow_headers: { origin: h.config.origins[0], authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json', 'x-workfront-access-token': 'never-used-private-other-grant' },
    __ow_body: Buffer.from(JSON.stringify(body)).toString('base64')
  })
  if (databaseReady) await h.cutover()
  return h
}

module.exports = { deletionHarness, TOKEN, json }
