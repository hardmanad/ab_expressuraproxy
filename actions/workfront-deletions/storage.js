const { createHash } = require('node:crypto')
const { readBody } = require('../approval-proxy/transport')
const { ProxyError } = require('../approval-proxy/validation')
const { UploadStore } = require('../workfront-proxy/storage')
const { enabled } = require('./validation')

class DeletionStore {
  constructor (config, files, fetch = globalThis.fetch) {
    this.config = config
    this.transport = new UploadStore(files, fetch)
    this.namespace = createHash('sha256').update(
      `${config.imsOrg}\0${config.host}\0${config.deletions.customerId.toLowerCase()}`
    ).digest('hex')
  }

  reference (type, id) {
    if (!['DOCU', 'DOCV'].includes(type) || typeof id !== 'string' || !/^[a-f0-9]{32}$/i.test(id)) {
      throw new ProxyError(400, 'INVALID_INPUT', 'A Workfront document or version ID is required.')
    }
    const digest = createHash('sha256').update(id.toLowerCase()).digest('hex')
    return { key: `workfront-deletions/v1/${this.namespace}/${type}/${digest}.json`, digest }
  }

  async read (type, id, signal) {
    const { key, digest } = this.reference(type, id)
    const response = await this.transport.request(key, 'r', {
      signal, headers: { 'Cache-Control': 'no-cache' }
    })
    if (response.status === 404) {
      await response.body?.cancel()
      return { value: null, etag: null }
    }
    if (response.status !== 200) {
      await response.body?.cancel()
      throw new ProxyError(503, 'DELETION_STORE_UNAVAILABLE', 'Verified deletion records could not be read. Saved links were kept.')
    }
    let value
    try {
      value = JSON.parse(await readBody(response, 4096))
    } catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof ProxyError)) throw error
      throw new ProxyError(502, 'DELETION_RECORD_INVALID', 'A deletion record is invalid. Saved links were kept.')
    }
    const etag = response.headers.get('etag')
    if (!etag || value?.version !== 1 || value.type !== type || value.digest !== digest ||
        !Number.isSafeInteger(value.seconds) || value.seconds < 1 ||
        !Number.isInteger(value.nano) || value.nano < 0 || value.nano > 999999999) {
      throw new ProxyError(502, 'DELETION_RECORD_INVALID', 'A deletion record is invalid. Saved links were kept.')
    }
    return { value, etag }
  }

  async record (event, signal) {
    const { key, digest } = this.reference(event.type, event.id)
    for (let attempt = 0; attempt < 3; attempt++) {
      const { value, etag } = await this.read(event.type, event.id, signal)
      if (value && (value.seconds > event.seconds || (value.seconds === event.seconds && value.nano >= event.nano))) return
      const response = await this.transport.request(key, 'w', {
        signal, method: 'PUT', headers: {
          'Content-Type': 'application/json', 'x-ms-blob-type': 'BlockBlob',
          ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' })
        },
        body: JSON.stringify({ version: 1, type: event.type, digest, seconds: event.seconds, nano: event.nano })
      })
      await response.body?.cancel()
      if (response.status === 201) return
      if (![409, 412].includes(response.status)) {
        throw new ProxyError(503, 'DELETION_STORE_UNAVAILABLE', 'The deletion notification could not be saved.')
      }
    }
    throw new ProxyError(503, 'DELETION_STORE_BUSY', 'Deletion records changed concurrently. Workfront should retry this notification.')
  }

  async lookup (receipts) {
    const cache = new Map()
    const signal = AbortSignal.timeout(8000)
    const read = (type, id) => {
      const key = `${type}/${id.toLowerCase()}`
      if (!cache.has(key)) cache.set(key, this.read(type, id, signal))
      return cache.get(key)
    }
    const deleted = await Promise.all(receipts.map(async receipt => {
      const [document, version] = await Promise.all([
        read('DOCU', receipt.documentId), read('DOCV', receipt.documentVersionId)
      ])
      return document.value || version.value
        ? { ...receipt, reason: document.value ? 'document' : 'version' }
        : null
    }))
    return { enabled: true, deleted: deleted.filter(Boolean) }
  }
}

async function deletionStatus (config, receipts, dependencies = {}) {
  if (!enabled(config)) return { enabled: false, deleted: [] }
  const store = dependencies.store ?? new DeletionStore(config,
    await require('@adobe/aio-lib-files').init(), dependencies.fetch)
  return store.lookup(receipts)
}

module.exports = { DeletionStore, deletionStatus }
