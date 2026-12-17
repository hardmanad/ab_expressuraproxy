const { ProxyError } = require('../approval-proxy/validation')
const { randomUUID } = require('node:crypto')
const { UUID } = require('../workfront-proxy/storage')
const { TenantRegistry, WORKFRONT_HOST } = require('../tenant-registry')
const { TenantUploadStore } = require('../workfront-proxy/tenant-storage')
const { createMigrationService } = require('./migration')
const { ensureIndexes } = require('./schema')
const { readOne, decodeDatabaseRecord } = require('./repository')

async function verifyDatabaseClient (client) {
  const collection = await client.collection('express_ura_sdk_probe_v1')
  const probe = randomUUID()
  const ids = ['a', 'b', 'duplicate'].map(key => `${probe}:${key}`)
  const timestamp = Date.now()
  let phase = 'index'
  let failure
  try {
    await collection.createIndex({ probe: 1, key: 1 }, { unique: true, name: 'sdk_probe_identity_v1' })
    phase = 'insert'
    for (const [index, key] of ['a', 'b'].entries()) {
      const result = await collection.insertOne({ _id: ids[index], probe, key, revision: 1,
        owner: '', sweepAfter: 0, sweepQuarantined: false, value: { cursor: 0, fencedAt: timestamp } })
      if (result?.acknowledged !== true) throw new Error('Insert acknowledgement is invalid')
    }
    phase = 'unique index'
    let rejected = false
    try {
      await collection.insertOne({ _id: ids[2], probe, key: 'a', revision: 1 })
    } catch (error) {
      if (error.code !== 11000 && !/E11000|duplicate\s*key|duplicate.*index/i.test(error.message ?? '')) throw error
      rejected = true
    }
    if (!rejected || await collection.countDocuments({ probe }) !== 2) throw new Error('Unique index is invalid')
    phase = 'exact read'
    const found = await readOne(collection, { _id: ids[0], probe })
    if (found?._id !== ids[0] || found.revision !== 1) throw new Error('Exact read response is invalid')
    phase = 'record defaults'
    if (found.owner !== '' || found.sweepAfter !== 0 || found.sweepQuarantined !== false || found.value?.cursor !== 0) {
      throw new Error('Record default values are invalid')
    }
    const receivedTimestamp = found.value?.fencedAt
    const timestampShape = receivedTimestamp && typeof receivedTimestamp === 'object'
      ? Object.keys(receivedTimestamp).filter(key => /^(?:low|high|unsigned|\$numberLong|\$numberDouble|value|type)$/.test(key)).join(',') : ''
    phase = `timestamp (${typeof receivedTimestamp}${timestampShape ? `: ${timestampShape}` : ''})`
    if (found.value?.fencedAt !== timestamp) throw new Error('Timestamp response is invalid')
    phase = 'missing read'
    if (await readOne(collection, { _id: ids[2], probe }) !== null) throw new Error('Missing read response is invalid')
    phase = 'conditional claims'
    const claims = await Promise.all([2, 3].map(async revision => decodeDatabaseRecord(await collection.findOneAndUpdate(
      { _id: ids[0], probe, revision: 1 }, { $set: { revision }, $unset: {} }, { returnDocument: 'after' }
    ))))
    const winners = claims.filter(value => value !== null)
    if (winners.length !== 1 || winners[0]?._id !== ids[0] || ![2, 3].includes(winners[0].revision) ||
        winners[0].value?.fencedAt !== timestamp) {
      throw new Error('Conditional claim response is invalid')
    }
    phase = 'stale revision'
    if (await collection.findOneAndUpdate({ _id: ids[0], probe, revision: 1 },
      { $set: { revision: 4 }, $unset: {} }, { returnDocument: 'after' }) !== null) throw new Error('Stale revision was accepted')
    phase = 'bounded cursor'
    const cursor = collection.find({ probe }).sort({ key: 1 }).limit(1)
    try {
      const raw = await cursor.toArray()
      if (!Array.isArray(raw)) throw new Error('Bounded cursor response is invalid')
      const rows = raw.map(decodeDatabaseRecord)
      if (!Array.isArray(rows) || rows.length !== 1 || rows[0]._id !== ids[0] ||
          rows[0].revision !== winners[0].revision || rows[0].value?.fencedAt !== timestamp) {
        throw new Error('Bounded cursor response is invalid')
      }
    } finally { await cursor.close() }
  } catch (error) {
    const status = Number.isInteger(error.httpStatusCode) && error.httpStatusCode >= 100 && error.httpStatusCode <= 599
      ? ` (HTTP ${error.httpStatusCode})` : ''
    failure = new ProxyError(503, 'DATABASE_PROBE_FAILED',
      `Database ${phase} verification did not complete${status}. No customer records were changed.`)
  } finally {
    let cleanupFailed = false
    for (const id of ids) {
      try { await collection.deleteOne({ _id: id, probe }) } catch { cleanupFailed = true }
    }
    try { if (await collection.countDocuments({ probe }) !== 0) cleanupFailed = true } catch { cleanupFailed = true }
    if (cleanupFailed) {
      failure = new ProxyError(503, 'DATABASE_PROBE_CLEANUP_UNCONFIRMED',
        `Database ${failure ? `${phase} verification and probe cleanup` : 'probe cleanup'} did not complete. No customer records were changed.`)
    }
  }
  if (failure) throw failure
  return { verified: true, probe, checks: ['unique-index', 'exact-read', 'missing-read', 'record-values', 'conditional-claims', 'stale-revision', 'bounded-cursor', 'cleanup'] }
}

function createMaintenance (config, client, dependencies = {}) {
  return async params => {
    if (params.operation === 'schema' && Object.keys(params).length === 1) return ensureIndexes(client)
    if (params.operation === 'probe' && Object.keys(params).length === 1) return verifyDatabaseClient(client)
    if (params.operation === 'connection') {
      if (Object.keys(params).length !== 3 || Object.keys(params).some(key => !['operation', 'organizationId', 'host'].includes(key)) ||
          typeof params.organizationId !== 'string' || typeof params.host !== 'string' || !WORKFRONT_HOST.test(params.host)) {
        throw new ProxyError(400, 'INVALID_INPUT', 'Connection inspection requires only an organization and canonical Workfront host.')
      }
      const files = dependencies.files ?? await require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } })
      const registry = dependencies.registry ?? new TenantRegistry(config, files, dependencies.fetch)
      const context = await registry.findActiveConnection(params.organizationId)
      if (!context || context.host !== params.host) throw new ProxyError(409, 'TENANT_CONNECTION_CHANGED', 'No active connection matches this organization and host.')
      const ledger = dependencies.legacyStore ?? new TenantUploadStore(config, context, files, dependencies.fetch)
      const source = (await ledger.read()).data
      return {
        organizationId: context.organizationId, tenantId: context.tenantId, connectionId: context.connectionId,
        workfrontHost: context.host, state: context.state,
        migration: source.migration ?? null,
        retainedIntents: source.intents.length, stagingAllocations: source.uploads.length,
        inFlight: source.uploads.filter(upload => ['queued', 'uploading'].includes(upload.state)).length +
          source.intents.filter(intent => intent.phase === 'attaching' || intent.approval?.phase === 'creating').length +
          (source.versioning?.operation ?? []).filter(operation => operation.value.state === 'writing').length
      }
    }
    if (['retry', 'backlog', 'recoverWriters'].includes(params.operation)) {
      const keys = ['operation', 'organizationId', 'tenantId', 'connectionId', ...(params.operation === 'retry' ? ['jobKey'] : [])]
      if (Object.keys(params).length !== keys.length || Object.keys(params).some(key => !keys.includes(key)) ||
          keys.some(key => typeof params[key] !== 'string') ||
          (params.operation === 'retry' && !/^[a-f0-9]{64}$/.test(params.jobKey))) {
        throw new ProxyError(400, 'INVALID_INPUT', 'Database recovery requires an exact connection identity.')
      }
      const files = dependencies.files ?? await require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } })
      const registry = dependencies.registry ?? new TenantRegistry(config, files, dependencies.fetch)
      const context = (await registry.connection(params.organizationId, params.connectionId)).data
      if (context.tenantId !== params.tenantId) throw new ProxyError(409, 'TENANT_CONNECTION_CHANGED', 'Recovery selection changed.')
      return require('./routing').withSelectedRepository(config, context, {
        ...dependencies, files, registry, databaseSession: work => work(client)
      }, async repository => {
        if (!repository) throw new ProxyError(409, 'DATABASE_CUTOVER_REQUIRED', 'Recovery requires verified Database cutover.')
        if (params.operation === 'recoverWriters') return repository.registry.recoverWriters()
        if (params.operation === 'backlog') {
          const collection = await repository.collection('events')
          return {
            pending: await collection.countDocuments({ ...repository.scope, state: { $in: ['pending', 'processing'] } }),
            quarantined: await collection.countDocuments({ ...repository.scope, state: 'quarantined' }),
            admissionQuarantined: await collection.countDocuments({ ...repository.scope, sweepQuarantined: true }),
            writers: (await repository.read('controls', 'authority')).value.writers?.length ?? 0
          }
        }
        const event = await repository.read('events', params.jobKey)
        if (!event || (event.value.state !== 'quarantined' && !event.sweepQuarantined)) throw new ProxyError(409, 'DATABASE_RETRY_INVALID', 'Only a retained quarantined job can be explicitly retried.')
        await repository.compareAndSwap('events', params.jobKey, event.revision, {
          ...event.value, state: 'pending', failures: 0, availableAt: Date.now()
        })
        return { requeued: true }
      })
    }
    const fields = ['operation', 'organizationId', 'tenantId', 'connectionId', 'migrationId']
    if (!['begin', 'step', 'status'].includes(params.operation) ||
        Object.keys(params).some(key => ![...fields, 'limit'].includes(key)) ||
        fields.some(key => typeof params[key] !== 'string') || !UUID.test(params.migrationId)) {
      throw new ProxyError(400, 'INVALID_INPUT', 'Private maintenance requires an exact connection and migration identity.')
    }
    const files = dependencies.files ?? await require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } })
    const registry = dependencies.registry ?? new TenantRegistry(config, files, dependencies.fetch)
    const selected = await registry.connection(params.organizationId, params.connectionId)
    if (selected.data.tenantId !== params.tenantId) throw new ProxyError(409, 'TENANT_CONNECTION_CHANGED', 'Migration selection changed.')
    const service = createMigrationService(config, selected.data, client, { ...dependencies, files, registry })
    return params.operation === 'step' ? service.step(params.migrationId, params.limit === undefined ? 50 : params.limit)
      : service[params.operation](params.migrationId)
  }
}

exports.createMaintenance = createMaintenance
exports.verifyDatabaseClient = verifyDatabaseClient
exports.main = async params => {
  try {
    const config = require('../workfront-proxy/config.json')
    const { clean, databaseSession } = require('./routing').runtimeInputs(params, config, true)
    return await databaseSession(client => createMaintenance(config, client)(clean))
  } catch (error) {
    return { error: { code: error instanceof ProxyError ? error.code : 'DATABASE_MAINTENANCE_UNAVAILABLE',
      message: error instanceof ProxyError ? error.message : 'Database maintenance failed; existing source and imported records were kept.',
      ...(error instanceof ProxyError && error.code === 'DATABASE_RECORD_INVALID' ? {
        validationContext: (error.stack ?? '').split('\n').slice(1, 7).flatMap(line => {
          const frame = /^\s+at (?:async )?(?:new )?([A-Za-z_$][A-Za-z0-9_$.[\]<>]*)/.exec(line)
          return frame ? [frame[1]] : []
        })
      } : {}) } }
  }
}
