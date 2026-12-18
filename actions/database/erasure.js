const { ProxyError } = require('../approval-proxy/validation')
const { TenantMetadataRepository, decodeDatabaseRecord } = require('./repository')
const { COLLECTIONS } = require('./schema')
const { bounded } = require('./events')

const KINDS = ['intents', 'uploads', 'groups', 'operations', 'targets', 'events', 'evidence', 'journals', 'controls']
const PAGE_SIZE = 100
const unconfirmed = (erasureReason, erasureCollection, erasureUpstreamStatus) => new ProxyError(503, 'DATABASE_ERASURE_UNCONFIRMED',
  'Connection-scoped Database erasure could not be verified. Continue the same deletion job after refreshing.',
  { reconciliationRequired: true, erasureReason, erasureCollection,
    ...(Number.isInteger(erasureUpstreamStatus) && erasureUpstreamStatus >= 100 && erasureUpstreamStatus <= 599
      ? { erasureUpstreamStatus } : {}) })

async function eraseDatabasePage (config, connection, dependencies, jobId, index) {
  if (typeof dependencies.databaseSession !== 'function') {
    throw new ProxyError(503, 'DATABASE_UNAVAILABLE', 'Database erasure requires the selected publisher Database. Files fallback is forbidden.')
  }
  return dependencies.databaseSession(async client => {
    const kind = KINDS[index]
    const registry = dependencies.registry
    const current = await registry.assertOffboardingConnection(connection, jobId)
    if (!current.data.offboarding.erasureFencedAt) throw unconfirmed('ERASURE_FENCE_MISSING', kind)
    const repository = new TenantMetadataRepository(client, config, connection, registry)
    const control = await repository.read('controls', 'authority')
    if (control && (control.value.state !== 'draining' || control.value.offboardingJobId !== jobId ||
        control.value.writers?.length || control.value.disposal)) throw unconfirmed('CONTROL_NOT_DRAINED', kind)
    if (!control && index < KINDS.length - 1) throw unconfirmed('CONTROL_MISSING', kind)
    if (!kind || !COLLECTIONS[kind]) throw unconfirmed('COLLECTION_INVALID')
    const collection = await repository.collection(kind)
    const rows = await bounded(collection.find(repository.scope).sort({ _id: 1 }).limit(PAGE_SIZE))
    if (!rows.length) return index + 1
    const selected = rows.map(record => {
      const identity = repository.identity(kind, record.key, record.owner || undefined)
      repository.validate(kind, record, identity)
      return { record, identity }
    })
    const ids = selected.map(({ identity }) => identity._id)
    if (new Set(ids).size !== ids.length) throw unconfirmed('PAGE_INVALID', kind)
    const filter = {
      ...repository.scope,
      $or: selected.map(({ record, identity }) => ({
        _id: identity._id, owner: identity.owner, key: identity.key, revision: record.revision, digest: record.digest
      }))
    }
    let response
    try { response = await collection.deleteMany(filter) } catch (error) {
      throw unconfirmed('DELETE_REQUEST_FAILED', kind, error?.httpStatusCode)
    }
    let result
    try {
      result = decodeDatabaseRecord({ acknowledged: response?.acknowledged, deletedCount: response?.deletedCount })
    } catch {
      throw unconfirmed('DELETE_RESULT_INVALID', kind)
    }
    if (result.acknowledged !== true) throw unconfirmed('DELETE_NOT_ACKNOWLEDGED', kind)
    if (!Number.isSafeInteger(result.deletedCount) || result.deletedCount < 0 ||
        result.deletedCount > selected.length) throw unconfirmed('DELETE_COUNT_INVALID', kind)
    const readRemaining = () => bounded(collection.find({ ...repository.scope, _id: { $in: ids } }).limit(PAGE_SIZE))
    let remaining = await readRemaining()
    // An acknowledged delete can precede read visibility; retry verification, never the delete.
    for (const delayMs of [100, 300, 1000]) {
      if (!remaining.length) break
      await new Promise(resolve => setTimeout(resolve, delayMs))
      remaining = await readRemaining()
    }
    if (remaining.length) {
      const current = remaining[0]
      const original = selected.find(({ identity }) => identity._id === current._id)
      if (!original) throw unconfirmed('PAGE_INVALID', kind)
      throw Object.assign(unconfirmed('RECORD_STILL_PRESENT', kind), {
        erasureDeletedCount: result.deletedCount,
        erasureIdentityMatched: Object.entries(original.identity).every(([key, value]) => current[key] === value),
        erasureRevisionMatched: current.revision === original.record.revision,
        erasureDigestMatched: current.digest === original.record.digest
      })
    }
    return index
  })
}

module.exports = { eraseDatabasePage, KINDS, PAGE_SIZE }
