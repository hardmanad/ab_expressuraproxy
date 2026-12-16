const { UploadStore } = require('../workfront-proxy/storage')
const { readBody } = require('../approval-proxy/transport')
const { ProxyError } = require('../approval-proxy/validation')

const PREFIX = 'oauth-session/v1/'
const HASH = /^[a-f0-9]{64}$/
const unavailable = () => new ProxyError(503, 'SESSION_STORAGE_UNAVAILABLE', 'Session storage could not confirm the operation. Start a new sign-in.')

class SessionStore extends UploadStore {
  key (hash) {
    if (!HASH.test(hash)) throw unavailable()
    return `${PREFIX}${hash.split('').join('/')}.json`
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
          if (typeof name !== 'string' || !name.startsWith(PREFIX) || !name.endsWith('.json')) continue
          const id = name.slice(PREFIX.length, -5).replaceAll('/', '')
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
    await visit(PREFIX, 0)
    return removed
  }
}

module.exports = { SessionStore, unavailable }
