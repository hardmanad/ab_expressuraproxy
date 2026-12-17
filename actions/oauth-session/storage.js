const { UploadStore } = require('../workfront-proxy/storage')
const { readBody } = require('../approval-proxy/transport')
const { ProxyError } = require('../approval-proxy/validation')
const { TenantRegistry, connectionIsValid } = require('../tenant-registry')

const PREFIX = 'oauth-session/v1/'
const HASH = /^[a-f0-9]{64}$/
const unavailable = () => new ProxyError(503, 'SESSION_STORAGE_UNAVAILABLE', 'Session storage could not confirm the operation. Start a new sign-in.')

function validTenantSession (record) {
  const fields = ['version', 'state', 'expiresAt', 'binding', 'owner', 'tenant', 'keyId']
  if (!record || record.version !== 2 || !['active', 'refreshing', 'revoked'].includes(record.state) ||
      !Number.isSafeInteger(record.expiresAt) || record.expiresAt <= 0 ||
      !HASH.test(record.binding ?? '') || !HASH.test(record.owner ?? '') ||
      typeof record.keyId !== 'string' || !/^[a-f0-9]{16}$/.test(record.keyId) ||
      !connectionIsValid(record.tenant, record.tenant?.organizationId) ||
      Object.keys(record.tenant).length !== 5 ||
      !Object.keys(record.tenant).every(key => ['organizationId', 'tenantId', 'connectionId', 'customerId', 'host'].includes(key))) return false
  if (record.state === 'active') {
    fields.push('iv', 'ciphertext', 'tag')
    if (typeof record.iv !== 'string' || !/^[A-Za-z0-9+/]{16}$/.test(record.iv) ||
        typeof record.tag !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(record.tag) ||
        typeof record.ciphertext !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(record.ciphertext)) return false
  }
  if (record.state === 'refreshing') {
    fields.push('refreshDeadline')
    if (!Number.isSafeInteger(record.refreshDeadline) || record.refreshDeadline <= 0) return false
  }
  return Object.keys(record).length === fields.length && Object.keys(record).every(key => fields.includes(key))
}

function tenantTombstone (record) {
  return { version: 2, state: 'revoked', expiresAt: record.expiresAt, binding: record.binding,
    owner: record.owner, tenant: record.tenant, keyId: record.keyId }
}

class SessionStore extends UploadStore {
  constructor (files, fetch, prefix = PREFIX, signal) {
    super(files, fetch)
    this.prefix = prefix
    this.signal = signal
  }

  async request (key, permissions, options = {}) {
    try {
      return await super.request(key, permissions, { ...options, signal: options.signal ?? this.signal })
    } catch (error) {
      if (error instanceof TypeError || ['AbortError', 'TimeoutError'].includes(error?.name)) throw unavailable()
      throw error
    }
  }

  key (hash) {
    if (!HASH.test(hash)) throw unavailable()
    return `${this.prefix}${hash.split('').join('/')}.json`
  }

  async get (hash) {
    const response = await this.request(this.key(hash), 'r', { headers: { 'Cache-Control': 'no-cache' } })
    if (response.status === 404) {
      await response.body?.cancel()
      return null
    }
    if (response.status !== 200 || !response.headers.get('etag')) {
      await response.body?.cancel()
      throw unavailable()
    }
    try {
      const data = JSON.parse(await readBody(response, 64 * 1024))
      if (!data || !['active', 'refreshing', 'revoked'].includes(data.state) ||
          !Number.isSafeInteger(data.expiresAt) || !HASH.test(data.binding)) throw unavailable()
      return { data, etag: response.headers.get('etag') }
    } catch {
      throw unavailable()
    }
  }

  async put (hash, data, etag) {
    const response = await this.request(this.key(hash), 'w', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json', 'x-ms-blob-type': 'BlockBlob',
        ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' })
      },
      body: JSON.stringify(data)
    })
    await response.body?.cancel()
    if ([409, 412].includes(response.status)) return null
    if (response.status !== 201 || !response.headers.get('etag')) throw unavailable()
    return { data, etag: response.headers.get('etag') }
  }

  async remove (hash, etag) {
    const response = await this.request(this.key(hash), 'd', { method: 'DELETE', headers: { 'If-Match': etag } })
    await response.body?.cancel()
    if (![202, 404, 412].includes(response.status)) throw unavailable()
  }

  async cleanup (now) {
    let removed = 0
    const visit = async (prefix, depth) => {
      // SDK v4 lists only the first 1000 blobs. Hash directories permit exhaustive subdivision.
      const listed = await this.files.list(prefix)
      if (listed.length >= 1000 && depth < 63) {
        for (const digit of '0123456789abcdef') await visit(`${prefix}${digit}/`, depth + 1)
        return
      }
      let next = 0
      await Promise.all(Array.from({ length: Math.min(8, listed.length) }, async () => {
        while (next < listed.length) {
          const file = listed[next++]
          const name = typeof file === 'string' ? file : file.name
          if (typeof name !== 'string' || !name.startsWith(this.prefix) || !name.endsWith('.json')) continue
          const id = name.slice(this.prefix.length, -5).replaceAll('/', '')
          if (!HASH.test(id) || this.key(id) !== name) continue
          const current = await this.get(id)
          if (current && (current.data.expiresAt <= now ||
              (current.data.state === 'refreshing' && current.data.refreshDeadline <= now))) {
            await this.remove(id, current.etag)
            removed++
          }
        }
      }))
    }
    await visit(this.prefix, 0)
    return removed
  }
}

class TenantSessionStore extends SessionStore {
  constructor (config, files, fetch) {
    const registry = new TenantRegistry(config, files, fetch)
    super(files, fetch, `oauth-session/v2/${registry.environment}/`)
    this.registry = registry
  }

  async put (hash, data, etag) {
    if (!validTenantSession(data)) throw unavailable()
    if (data.state === 'revoked') {
      await this.registry.assertCheckpointConnection(data.tenant)
      const writer = await this.registry.claimMetadataWrite(data.tenant)
      const saved = await super.put(hash, data, etag)
      await this.registry.releaseMetadataWrite(data.tenant, writer)
      return saved
    }
    const writer = await this.registry.claimSessionWrite(data.tenant, hash)
    // Unknown write acknowledgements retain the permit; elapsed time cannot prove the write finished.
    const saved = await super.put(hash, data, etag)
    await this.registry.releaseSessionWrite(data.tenant, writer)
    return saved
  }
}

module.exports = { SessionStore, TenantSessionStore, validTenantSession, tenantTombstone, unavailable }
