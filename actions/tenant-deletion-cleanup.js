const { createTenantRegistry } = require('./tenant-registry')
const { ProxyError } = require('./approval-proxy/validation')
const { readBody } = require('./approval-proxy/transport')
const { nextPrefix } = require('./oauth-session/drain')
const { DeletionStore, validRecord, eraseFile } = require('./tenant-deletion-storage')
const { runScheduledJob } = require('./scheduled-job')

async function scanRecords (config, dependencies, visit) {
  if (require('./service-profile').fixed(config) || dependencies.enforceInstallation) {
    await require('./fixed-installation').assertInstallation(config, dependencies, { allowIncomplete: true })
    if (require('./service-profile').fixed(config)) return
  }
  const registry = dependencies.registry ?? await createTenantRegistry(config, dependencies)
  const store = new DeletionStore(registry)
  const cursorKey = store.prefix + (dependencies.worker ? 'worker-sweep.json' : 'sweep.json')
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
  const prefixDepth = cursor.digits.length
  let visited = 0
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
      await visit({ data, etag: response.headers.get('etag') }, registry)
      visited++
    }
    if (ids.filter(id => id > cursor.after).length > batch.length) cursor.after = batch.at(-1)
    else {
      const digits = nextPrefix(cursor.digits)
      cursor.digits = digits ?? ''
      cursor.after = ''
    }
  }
  await registry.put(cursorKey, cursor, prior?.etag)
  if (dependencies.logger) dependencies.logger.debug(JSON.stringify({
    event: 'tenant.deletion.scan', requestId: dependencies.requestId,
    worker: Boolean(dependencies.worker), listed: ids.length, visited,
    prefixDepth, nextPrefixDepth: cursor.digits.length, hasContinuation: cursor.after !== ''
  }))
}

async function cleanupReceipts (config, dependencies = {}) {
  let removed = 0
  await scanRecords(config, dependencies, async ({ data, etag }, registry) => {
    if (data.phase === 'completed' && data.expiresAt <= (dependencies.now ?? Date.now)()) {
      await eraseFile(registry, new DeletionStore(registry).key(data.organizationId), etag)
      removed++
    }
  })
  return { removed }
}

exports.scanRecords = scanRecords
exports.cleanupReceipts = cleanupReceipts
function createCleanup (config, dependencies = {}) {
  return () => runScheduledJob('tenant-deletion-receipt-cleanup', dependencies, async ({ requestId, logger }) => {
    try {
      return { requestId, data: await cleanupReceipts(config ?? require('./workfront-proxy/config.json'), {
        ...dependencies, logger, requestId
      }) }
    } catch (error) {
      return { requestId, error: {
        code: error instanceof ProxyError ? error.code : 'TENANT_DELETION_SWEEP_FAILED',
        message: 'Completion receipt retention cleanup did not complete. Retry the bounded sweep.'
      } }
    }
  })
}
exports.createCleanup = createCleanup
exports.main = () => createCleanup(undefined, { enforceInstallation: true })()
