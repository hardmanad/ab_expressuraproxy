const { ProxyError } = require('../approval-proxy/validation')
const { TenantMetadataRepository, decodeDatabaseRecord, readOne } = require('./repository')
const { COLLECTIONS } = require('./schema')

const KINDS = ['intents', 'uploads', 'groups', 'operations', 'targets', 'events', 'evidence', 'journals', 'controls']
const unconfirmed = () => new ProxyError(503, 'DATABASE_ERASURE_UNCONFIRMED',
  'Connection-scoped Database erasure could not be verified. Continue the same deletion job after refreshing.',
  { reconciliationRequired: true })

async function eraseDatabasePage (config, connection, dependencies, jobId, index) {
  if (typeof dependencies.databaseSession !== 'function') {
    throw new ProxyError(503, 'DATABASE_UNAVAILABLE', 'Database erasure requires the selected publisher Database. Files fallback is forbidden.')
  }
  return dependencies.databaseSession(async client => {
    const registry = dependencies.registry
    const current = await registry.assertOffboardingConnection(connection, jobId)
    if (!current.data.offboarding.erasureFencedAt) throw unconfirmed()
    const repository = new TenantMetadataRepository(client, config, connection, registry)
    const control = await repository.read('controls', 'authority')
    if (control && (control.value.state !== 'draining' || control.value.offboardingJobId !== jobId ||
        control.value.writers?.length || control.value.disposal)) throw unconfirmed()
    if (!control && index < KINDS.length - 1) throw unconfirmed()
    const kind = KINDS[index]
    if (!kind || !COLLECTIONS[kind]) throw unconfirmed()
    const collection = await repository.collection(kind)
    const cursor = collection.find(repository.scope).sort({ _id: 1 }).limit(20)
    let rows
    try { rows = await cursor.toArray() } finally { await cursor.close() }
    if (!Array.isArray(rows) || rows.length > 20) throw unconfirmed()
    for (const raw of rows) {
      const record = decodeDatabaseRecord(raw)
      const identity = repository.identity(kind, record.key, record.owner || undefined)
      repository.validate(kind, record, identity)
      const filter = { ...identity, revision: record.revision, digest: record.digest }
      let result
      try { result = await collection.deleteOne(filter) } catch { throw unconfirmed() }
      if (result?.acknowledged !== true || ![0, 1].includes(result.deletedCount) ||
          await readOne(collection, identity)) throw unconfirmed()
    }
    if (rows.length) return index
    return index + 1
  })
}

module.exports = { eraseDatabasePage, KINDS }
