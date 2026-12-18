const { AsyncLocalStorage } = require('node:async_hooks')
const { readBody } = require('../approval-proxy/transport')
const { ProxyError } = require('./validation')
const { time } = require('../timing')

const INDEX = 'workfront-proxy/control/uploads.json'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const capabilityCaches = new AsyncLocalStorage()
const CAPABILITY_REFRESH_MS = 10000

function withStorageCapabilityCache (work) {
  return capabilityCaches.getStore() ? work() : capabilityCaches.run(new WeakMap(), work)
}

function capabilityKey (key, permissions, seconds, urlType) {
  return JSON.stringify([key, permissions, seconds, urlType])
}

function objectKey (id, kind) {
  if (!UUID.test(id) || !['staging', 'sealed'].includes(kind)) {
    throw new ProxyError(500, 'STORAGE_METADATA_INVALID', 'The staging reference is invalid.')
  }
  return `workfront-proxy/uploads/${id}/${kind}`
}

class UploadStore {
  constructor (files, fetch = globalThis.fetch) {
    this.files = files
    this.fetch = fetch
  }

  objectKey (id, kind) {
    return objectKey(id, kind)
  }

  async capability (key, permissions, seconds = 60, urlType = 'external') {
    const caches = urlType === 'internal' ? capabilityCaches.getStore() : undefined
    if (!caches) return this.signCapability(key, permissions, seconds, urlType)
    let cache = caches.get(this.files)
    if (!cache) {
      cache = new Map()
      caches.set(this.files, cache)
    }
    const id = capabilityKey(key, permissions, seconds, urlType)
    const cached = cache.get(id)
    if (cached && (cached.expiresAt === undefined || cached.expiresAt > Date.now() + CAPABILITY_REFRESH_MS)) {
      return { ...await time('storage.capability-reuse', () => cached.promise) }
    }
    const entry = {}
    entry.promise = this.signCapability(key, permissions, seconds, urlType).then(capability => {
      entry.expiresAt = capability.expiresAt
      return capability
    }, error => {
      if (cache.get(id) === entry) cache.delete(id)
      throw error
    })
    cache.set(id, entry)
    return { ...await entry.promise }
  }

  async signCapability (key, permissions, seconds, urlType) {
    const url = await time('storage.sign',
      () => this.files.generatePresignURL(key, { permissions, expiryInSeconds: seconds, urlType }))
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' || parsed.searchParams.get('sp') !== permissions || parsed.searchParams.get('sr') !== 'b' ||
        !parsed.pathname.endsWith('/' + key)) {
      throw new ProxyError(502, 'STORAGE_CAPABILITY_INVALID', 'Storage did not issue the required object-scoped capability.')
    }
    const expiresAt = Date.parse(parsed.searchParams.get('se'))
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + (seconds + 60) * 1000) {
      throw new ProxyError(502, 'STORAGE_CAPABILITY_INVALID', 'Storage returned an invalid capability expiration.')
    }
    return { url, expiresAt }
  }

  async request (key, permissions, options = {}, seconds = 60, urlType = 'internal') {
    const capability = await this.capability(key, permissions, seconds, urlType)
    const response = await time('storage.http', () => this.fetch(capability.url, {
      ...options, signal: options.signal ?? AbortSignal.timeout(8000), redirect: 'manual', credentials: 'omit'
    }), { method: options.method ?? 'GET' })
    if (response.status === 401 || response.status === 403) {
      capabilityCaches.getStore()?.get(this.files)?.delete(capabilityKey(key, permissions, seconds, urlType))
    }
    return response
  }

  async read () {
    const response = await this.request(INDEX, 'r', { headers: { 'Cache-Control': 'no-cache' } })
    if (response.status === 404) {
      await response.body?.cancel()
      return { data: { uploads: [] }, etag: null }
    }
    if (response.status !== 200) {
      await response.body?.cancel()
      throw new ProxyError(503, 'STORAGE_UNAVAILABLE', 'Storage metadata could not be read.')
    }
    const etag = response.headers.get('etag')
    let data
    try {
      data = JSON.parse(await readBody(response, 128 * 1024))
    } catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof ProxyError)) throw error
      throw new ProxyError(502, 'STORAGE_METADATA_INVALID', 'Storage metadata is malformed or oversized.')
    }
    if (!etag || !Array.isArray(data?.uploads) || data.uploads.length > 50) {
      throw new ProxyError(502, 'STORAGE_METADATA_INVALID', 'Storage metadata has an invalid structure.')
    }
    return { data, etag }
  }

  async edit (change) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { data, etag } = await this.read()
      const result = change(data)
      const body = JSON.stringify(data)
      if (Buffer.byteLength(body) > 128 * 1024) throw new ProxyError(507, 'STORAGE_QUOTA_EXCEEDED', 'The staging metadata quota is full.')
      const response = await this.request(INDEX, 'w', {
        method: 'PUT', headers: {
          'Content-Type': 'application/json', 'x-ms-blob-type': 'BlockBlob',
          ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' })
        }, body
      })
      await response.body?.cancel()
      if (response.status === 201) return result
      if (![409, 412].includes(response.status)) throw new ProxyError(503, 'STORAGE_UNAVAILABLE', 'Storage metadata could not be committed.')
    }
    throw new ProxyError(409, 'STORAGE_BUSY', 'Staging metadata changed during this update. Reconcile the current upload state before starting another submission.')
  }

  async properties (id, kind = 'staging', signal) {
    const response = await this.request(this.objectKey(id, kind), 'r', { method: 'HEAD', headers: { 'Cache-Control': 'no-cache' }, signal })
    if (response.status !== 200) {
      throw new ProxyError(response.status === 404 ? 409 : 503, response.status === 404 ? 'UPLOAD_INCOMPLETE' : 'STORAGE_UNAVAILABLE',
        'The staged file could not be verified.')
    }
    const size = response.headers.get('content-length')
    const etag = response.headers.get('etag')
    if (!/^\d+$/.test(size ?? '') || !etag || !Number.isSafeInteger(Number(size))) {
      throw new ProxyError(502, 'STORAGE_RESPONSE_INVALID', 'Storage returned invalid file properties.')
    }
    return { sizeBytes: Number(size), etag, copyStatus: response.headers.get('x-ms-copy-status') }
  }

  async seal (record, signal) {
    const source = await this.capability(this.objectKey(record.uploadId, 'staging'), 'r', 600, 'internal')
    const response = await this.request(this.objectKey(record.uploadId, 'sealed'), 'w', {
      method: 'PUT', signal, body: '', headers: {
        'x-ms-copy-source': source.url, 'x-ms-source-if-match': record.sourceETag, 'If-None-Match': '*'
      }
    })
    await response.body?.cancel()
    if (response.status === 412) throw new ProxyError(409, 'UPLOAD_CHANGED', 'The staging file changed after finishUpload.')
    if (response.status !== 202) throw new ProxyError(503, 'UPLOAD_SEAL_FAILED', 'Storage did not accept the private file copy.')
    const deadline = Date.now() + 60000
    while (Date.now() < deadline) {
      signal.throwIfAborted()
      const props = await this.properties(record.uploadId, 'sealed', signal)
      if (props.copyStatus === 'success') {
        if (props.sizeBytes !== record.sizeBytes) throw new ProxyError(409, 'UPLOAD_SIZE_MISMATCH', 'The sealed file size does not match the allocation.')
        return props
      }
      if (props.copyStatus !== 'pending') throw new ProxyError(503, 'UPLOAD_SEAL_FAILED', 'The private storage copy failed.')
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
    throw new ProxyError(504, 'UPLOAD_SEAL_TIMEOUT', 'The private storage copy did not complete within one minute.')
  }

  async remove (id) {
    for (const kind of ['staging', 'sealed']) {
      const key = this.objectKey(id, kind)
      const response = await this.request(key, 'd', { method: 'DELETE' })
      await response.body?.cancel()
      if (![202, 404].includes(response.status)) throw new ProxyError(503, 'UPLOAD_CLEANUP_FAILED', 'Storage rejected targeted staging cleanup.')
      const verification = await this.request(key, 'r', { method: 'HEAD', headers: { 'Cache-Control': 'no-cache' } })
      if (verification.status !== 404) throw new ProxyError(503, 'UPLOAD_CLEANUP_FAILED', 'Staging deletion could not be confirmed.')
    }
  }
}

module.exports = { UploadStore, objectKey, UUID, withStorageCapabilityCache }
