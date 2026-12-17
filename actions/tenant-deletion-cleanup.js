const { randomUUID } = require('node:crypto')
const { createTenantRegistry } = require('./tenant-registry')
const { ProxyError } = require('./approval-proxy/validation')
const { readBody } = require('./approval-proxy/transport')
const { nextPrefix } = require('./oauth-session/drain')
const { DeletionStore, validRecord, eraseFile } = require('./tenant-deletion-storage')

async function cleanupReceipts (config, dependencies = {}) {
  const registry = dependencies.registry ?? await createTenantRegistry(config, dependencies)
  const store = new DeletionStore(registry)
  const cursorKey = store.prefix + 'sweep.json'
  const prior = await registry.read(cursorKey, value => value && value.version === 1 &&
    Object.keys(value).length === 3 && typeof value.digits === 'string' && /^[a-f0-9]{0,63}$/.test(value.digits) &&
    typeof value.after === 'string' && /^(?:[a-f0-9]{64})?$/.test(value.after))
  const cursor = prior?.data ?? { version: 1, digits: '', after: '' }
  const root = store.prefix + 'records/'
  const prefix = root + (cursor.digits ? cursor.digits.split('').join('/') + '/' : '')
  const listed = await registry.transport.files.list(prefix)
  const invalid = () => new ProxyError(503, 'TENANT_DELETION_SWEEP_INVALID', 'Completion receipt retention traversal could not be verified.')
  if (!Array.isArray(listed) || listed.length > 1000) throw invalid()
  const names = listed.map(file => typeof file === 'string' ? file : file?.name).sort()
  const ids = names.map(name => {
    if (typeof name !== 'string' || !name.startsWith(prefix) || !name.endsWith('.json')) throw invalid()
    const id = name.slice(root.length, -5).replaceAll('/', '')
    if (!/^[a-f0-9]{64}$/.test(id) || `${root}${id.split('').join('/')}.json` !== name) throw invalid()
    return id
  })
  if (new Set(ids).size !== ids.length) throw invalid()
  let removed = 0
  if (ids.length === 1000) {
    if (cursor.digits.length === 63) throw invalid()
    cursor.digits += '0'
  } else {
    const batch = ids.filter(id => id > cursor.after).slice(0, 20)
    for (const id of batch) {
      const key = `${root}${id.split('').join('/')}.json`
      const response = await registry.request(key, 'r', { headers: { 'Cache-Control': 'no-cache' } })
      if (response.status === 404) { await response.body?.cancel(); continue }
      if (response.status !== 200 || !response.headers.get('etag')) throw invalid()
      let data
      try { data = JSON.parse(await readBody(response, 65536)) } catch { throw invalid() }
      if (!validRecord(data, registry.environment, data?.organizationId) || store.key(data.organizationId) !== key) throw invalid()
      if (data.phase === 'completed' && data.expiresAt <= (dependencies.now ?? Date.now)()) {
        await eraseFile(registry, key, response.headers.get('etag'))
        removed++
      }
    }
    if (ids.filter(id => id > cursor.after).length > batch.length) cursor.after = batch.at(-1)
    else {
      const digits = nextPrefix(cursor.digits)
      cursor.digits = digits ?? ''
      cursor.after = ''
    }
  }
  await registry.put(cursorKey, cursor, prior?.etag)
  return { removed }
}

exports.cleanupReceipts = cleanupReceipts
exports.main = async () => {
  const requestId = randomUUID()
  try { return { requestId, data: await cleanupReceipts(require('./workfront-proxy/config.json')) } } catch (error) {
    return { requestId, error: {
      code: error instanceof ProxyError ? error.code : 'TENANT_DELETION_SWEEP_FAILED',
      message: 'Completion receipt retention cleanup did not complete. Retry the bounded sweep.'
    } }
  }
}
