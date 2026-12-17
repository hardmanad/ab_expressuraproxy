const { ProxyError } = require('../approval-proxy/validation')
const { SessionStore, validTenantSession, tenantTombstone } = require('./storage')

const invalid = () => new ProxyError(503, 'SESSION_DRAIN_INCONSISTENT',
  'Session traversal or binding could not be verified. No complete session-drain claim is available.')
const unavailable = () => new ProxyError(503, 'SESSION_DRAIN_UNAVAILABLE',
  'Session traversal could not be confirmed. Read job status before explicitly continuing.')

function nextPrefix (digits) {
  const remaining = digits.replace(/f+$/, '')
  if (!remaining) return null
  return remaining.slice(0, -1) + (parseInt(remaining.at(-1), 16) + 1).toString(16)
}

async function drainSessionPage (connection, progress, files, fetch, erase = false) {
  const signal = AbortSignal.timeout(25000)
  const store = new SessionStore(files, fetch, `oauth-session/v2/${connection.environment}/`, signal)
  const prior = progress ?? { version: 1, state: 'scanning', digits: '', after: '', scanned: 0, revoked: 0 }
  if (prior.state === 'scanned') return prior
  const prefix = store.prefix + (prior.digits ? prior.digits.split('').join('/') + '/' : '')
  let listed
  try {
    listed = await files.list(prefix)
    signal.throwIfAborted()
  } catch {
    throw unavailable()
  }
  if (!Array.isArray(listed) || listed.length > 1000) throw invalid()
  const ids = listed.map(file => {
    const name = typeof file === 'string' ? file : file?.name
    if (typeof name !== 'string' || !name.startsWith(prefix) || !name.endsWith('.json')) throw invalid()
    const id = name.slice(store.prefix.length, -5).replaceAll('/', '')
    if (!/^[a-f0-9]{64}$/.test(id) || store.key(id) !== name) throw invalid()
    return id
  }).sort()
  if (new Set(ids).size !== ids.length) throw invalid()
  // A full SDK page is potentially truncated. Descend one hash directory, never advance past it.
  if (listed.length === 1000) {
    if (prior.digits.length === 63) throw invalid()
    return { ...prior, digits: prior.digits + '0' }
  }
  const remaining = ids.filter(id => id > prior.after)
  const batch = remaining.slice(0, 20)
  let next = 0
  let revoked = 0
  await Promise.all(Array.from({ length: Math.min(4, batch.length) }, async () => {
    while (next < batch.length) {
      const id = batch[next++]
      for (let attempt = 0; attempt < 3; attempt++) {
        signal.throwIfAborted()
        const current = await store.get(id)
        if (!current) break
        if (!validTenantSession(current.data)) throw invalid()
        const tenant = current.data.tenant
        if (['organizationId', 'tenantId', 'connectionId'].some(key => tenant[key] !== connection[key])) break
        if (tenant.customerId !== connection.customerId || tenant.host !== connection.host) throw invalid()
        if (erase) {
          if (current.data.state !== 'revoked') throw invalid()
          await store.remove(id, current.etag)
          if (await store.get(id)) throw unavailable()
          revoked++
          break
        }
        if (current.data.state === 'revoked' || await store.put(id, tenantTombstone(current.data), current.etag)) {
          revoked++
          break
        }
        if (attempt === 2) throw new ProxyError(409, 'SESSION_DRAIN_BUSY', 'A session changed concurrently. Explicitly continue this same job.')
      }
    }
  }))
  const digits = remaining.length > batch.length ? prior.digits : nextPrefix(prior.digits)
  const result = {
    version: 1, state: digits === null ? 'scanned' : 'scanning', digits,
    after: batch.at(-1) ?? prior.after, scanned: prior.scanned + batch.length, revoked: prior.revoked + revoked
  }
  if (!Number.isSafeInteger(result.scanned) || !Number.isSafeInteger(result.revoked)) throw invalid()
  return result
}

module.exports = { drainSessionPage, nextPrefix }
