const { createHash } = require('node:crypto')
const createLogger = require('@adobe/aio-lib-core-logging')
const { TenantRegistry } = require('../tenant-registry')
const { COLLECTIONS } = require('./schema')
const { bounded, processEvent, wakeAttachment, disposeUnrelated } = require('./events')
const { withSelectedRepository } = require('./routing')
const { ProxyError } = require('../approval-proxy/validation')
const { readOne, decodeDatabaseRecord } = require('./repository')
const { runScheduledJob } = require('../scheduled-job')

async function runSweep (config, client, dependencies = {}) {
  const logger = dependencies.logger ?? createLogger('database-background', { level: 'debug' })
  const files = dependencies.files ?? await require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } })
  if (require('../service-profile').fixed(config) || dependencies.enforceInstallation) {
    await require('../fixed-installation').assertInstallation(config, { ...dependencies, files }, { allowIncomplete: true })
  }
  const registry = dependencies.registry ?? new TenantRegistry(config, files, dependencies.fetch)
  const environment = createHash('sha256').update(config.ownerNamespace).digest('hex')
  const eligible = { environment, sweepAfter: { $lte: Date.now() }, sweepQuarantined: false }
  const events = await bounded((await client.collection(COLLECTIONS.events)).find({
    ...eligible, state: { $in: ['pending', 'processing'] }, availableAt: { $lte: Date.now() },
    ...(dependencies.job ? { key: dependencies.job.jobKey, organizationId: dependencies.job.organizationId,
      tenantId: dependencies.job.tenantId, connectionId: dependencies.job.connectionId } : {})
  }).sort({ sweepAfter: 1, availableAt: 1, key: 1 }).limit(25))
  const outbox = dependencies.job ? [] : await bounded((await client.collection(COLLECTIONS.intents)).find({
    ...eligible, matchPending: true, matchAvailableAt: { $lte: Date.now() }
  }).sort({ sweepAfter: 1, matchAvailableAt: 1, key: 1 }).limit(25))
  const writers = dependencies.job ? [] : await bounded((await client.collection(COLLECTIONS.controls)).find({
    ...eligible, writersPending: true, writerRecoveryAt: { $lte: Date.now() }
  }).sort({ sweepAfter: 1, writerRecoveryAt: 1, key: 1 }).limit(25))
  const cleanup = dependencies.job ? [] : await bounded((await client.collection(COLLECTIONS.controls)).find({
    environment, cleanupPending: true, cleanupAfter: { $lte: Date.now() }, cleanupAvailableAt: { $lte: Date.now() }
  }).sort({ cleanupAfter: 1, cleanupAvailableAt: 1, key: 1 }).limit(25))
  const unrelated = dependencies.job ? [] : await bounded((await client.collection(COLLECTIONS.events)).find({
    ...eligible, state: 'unrelated', disposeAt: { $lte: Date.now() }
  }).sort({ sweepAfter: 1, disposeAt: 1, key: 1 }).limit(25))
  const journals = dependencies.job ? [] : await bounded((await client.collection(COLLECTIONS.journals)).find({
    ...eligible, 'value.kind': 'events', 'value.payload': { $exists: true }
  }).sort({ sweepAfter: 1, key: 1 }).limit(25))
  logger.debug(JSON.stringify({
    event: 'database.recovery.selected', requestId: dependencies.requestId,
    operation: dependencies.job ? 'process' : 'sweep',
    events: events.length, outbox: outbox.length, writers: writers.length,
    cleanup: cleanup.length, unrelated: unrelated.length, journals: journals.length
  }))
  const result = { processed: 0, matched: 0, paused: 0, failed: 0, schedulingFailed: 0, disposed: 0,
    journalPayloadsRedacted: 0, failureCodes: {}, enrollmentRecovered: 0, writerClaimsRecovered: 0,
    cleanupConnections: 0, cleanupPaused: 0, cleanupInspected: 0, stagingDeleted: 0, stagingFailed: 0,
    reservationsReleased: 0, reservedBytesReleased: 0 }
  for (const [kind, rows] of [['writers', writers], ['cleanup', cleanup], ['journal', journals], ['outbox', outbox], ['event', events], ['unrelated', unrelated]]) {
    for (const row of rows) {
      try {
        const selected = await registry.connection(row.organizationId, row.connectionId)
        const context = selected.data
        if (['tenantId', 'connectionId', 'organizationId', 'customerId', 'host', 'environment']
          .some(field => context[field] !== row[field])) throw new Error('Connection binding changed')
        await withSelectedRepository(config, context, {
          ...dependencies, files, registry, databaseSession: work => work(client)
        }, async repository => {
          if (!repository) throw new Error('No Database authority')
          const recovery = await repository.registry.recoverWriters()
          result.writerClaimsRecovered += recovery.recovered
          if (kind === 'cleanup') {
            if (context.state !== 'active') {
              await scheduleCleanup(repository, undefined, 300000)
              result.cleanupPaused++
              return
            }
            await cleanupReservations(config, context, repository, files, dependencies.storageFetch ?? dependencies.fetch, result, logger, dependencies.requestId)
            return
          }
          if (kind === 'journal') {
            const control = await repository.read('controls', 'authority')
            if (!control.value.writers?.some(writer => writer.id === row.key)) {
              const current = await repository.read('journals', row.key)
              if (current?.value.payload) {
                const { payload, ...value } = current.value
                await repository.compareAndSwap('journals', row.key, current.revision, value, { checkpoint: true })
                result.journalPayloadsRedacted++
              }
            }
            return
          }
          if (kind === 'writers') {
            if (recovery.outstanding) {
              const control = await repository.read('controls', 'authority')
              await repository.compareAndSwap('controls', 'authority', control.revision, {
                ...control.value, nextWriterRecoveryAt: Date.now() + 300000
              }, { checkpoint: true })
            }
            return
          }
          if (context.state !== 'active' &&
              !(require('../service-profile').fixed(config) && ['event', 'outbox'].includes(kind))) {
            if (kind === 'unrelated') { result.paused++; return }
            if (kind === 'event') {
              const current = await repository.read('events', row.key)
              if (current && current.value.state !== 'matched') {
                await repository.compareAndSwap('events', row.key, current.revision, {
                  ...current.value, availableAt: Date.now() + 300000
                }, { checkpoint: true })
              }
            } else {
              const current = await repository.read('intents', row.key, { owner: row.owner })
              if (current?.value.matchPending) await repository.compareAndSwap('intents', row.key, current.revision, {
                ...current.value, matchAvailableAt: Date.now() + 300000
              }, { owner: row.owner, checkpoint: true })
            }
            result.paused++
            return
          }
          if (kind === 'outbox') {
            await wakeAttachment(repository, row)
            result.enrollmentRecovered++
          } else if (kind === 'unrelated') {
            if ((await disposeUnrelated(repository, row)).disposed) result.disposed++
          } else {
            const outcome = await processEvent(repository, row.key, dependencies)
            if (outcome.paused) result.paused++
            else if (outcome.claimed) {
              result.processed++
              if (outcome.state === 'matched') result.matched++
            }
          }
        })
      } catch (error) {
        result.failed++
        const code = error instanceof ProxyError ? error.code : 'RECOVERY_UNCONFIRMED'
        result.failureCodes[code] = (result.failureCodes[code] ?? 0) + 1
        logger.error(JSON.stringify({ event: 'database.recovery.item_failed', requestId: dependencies.requestId, kind, code }))
        try { await scheduleFailure(client, kind, row) } catch (failure) {
          result.schedulingFailed++
          logger.error(JSON.stringify({
            event: 'database.recovery.scheduling_failed', requestId: dependencies.requestId, kind,
            code: failure instanceof ProxyError ? failure.code : 'DATABASE_RETRY_UNCONFIRMED'
          }))
        }
      }
    }
  }
  result.pending = await (await client.collection(COLLECTIONS.events)).countDocuments({ environment, state: { $in: ['pending', 'processing'] } })
  result.quarantined = await (await client.collection(COLLECTIONS.events)).countDocuments({ environment, state: 'quarantined' })
  result.writerConnectionsPending = await (await client.collection(COLLECTIONS.controls)).countDocuments({ environment, writersPending: true })
  result.admissionQuarantined = await (await client.collection(COLLECTIONS.events)).countDocuments({ environment, sweepQuarantined: true })
  result.journalQuarantined = await (await client.collection(COLLECTIONS.journals)).countDocuments({ environment, sweepQuarantined: true })
  result.cleanupConnectionsPending = await (await client.collection(COLLECTIONS.controls)).countDocuments({ environment, cleanupPending: true })
  return result
}

async function scheduleCleanup (repository, cursor, delay = 60000) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await repository.read('controls', 'authority')
    try {
      return await repository.compareAndSwap('controls', current.key, current.revision, { ...current.value,
        nextCleanupAt: Date.now() + delay, ...(cursor ? { cleanupCursor: cursor } : {})
      }, { checkpoint: true })
    } catch (error) {
      if (error.code !== 'DATABASE_REVISION_CONFLICT') throw error
    }
  }
  throw new ProxyError(409, 'DATABASE_CLEANUP_BUSY', 'Staging cleanup scheduling changed concurrently.')
}

async function cleanupReservations (config, context, repository, files, fetch, result, logger, requestId) {
  const control = await repository.read('controls', 'authority')
  const slots = control.value.reservations
  const cursor = control.value.cleanupCursor ?? ''
  const ordered = [...slots].sort((left, right) => left.uploadId.localeCompare(right.uploadId))
  const selected = [...ordered.filter(slot => slot.uploadId > cursor), ...ordered.filter(slot => slot.uploadId <= cursor)].slice(0, 10)
  // Advance before Files I/O so interrupted cleanup cannot monopolize the first page.
  await scheduleCleanup(repository, selected.at(-1)?.uploadId)
  const { DatabaseTenantWorkflowStore } = require('./workflows')
  for (const slot of selected) {
    result.cleanupInspected++
    try {
      const store = new DatabaseTenantWorkflowStore(config, { ...context, owner: slot.owner }, repository, files, fetch)
      result.stagingDeleted += (await store.cleanupUploads({ uploadIds: [slot.uploadId], limit: 1 })).deleted
    } catch (error) {
      result.failed++
      result.stagingFailed++
      const code = error instanceof ProxyError ? error.code : 'STAGING_CLEANUP_UNCONFIRMED'
      result.failureCodes[code] = (result.failureCodes[code] ?? 0) + 1
      logger.error(JSON.stringify({ event: 'database.recovery.staging_failed', requestId, code }))
    }
  }
  const current = await repository.read('controls', 'authority')
  for (const slot of selected) {
    if (!current.value.reservations.some(item => item.uploadId === slot.uploadId)) {
      result.reservationsReleased++
      result.reservedBytesReleased += slot.sizeBytes
    }
  }
  result.cleanupConnections++
}

async function scheduleFailure (client, kind, row) {
  if (kind === 'cleanup') {
    const collection = await client.collection(COLLECTIONS.controls)
    const current = await readOne(collection, { _id: row._id, environment: row.environment })
    if (!current) return
    if (!Number.isSafeInteger(current.cleanupFailures) || current.cleanupFailures < 0) {
      throw new ProxyError(503, 'DATABASE_RETRY_UNCONFIRMED', 'Staging cleanup scheduling was not confirmed.')
    }
    const failures = current.cleanupFailures + 1
    const updated = decodeDatabaseRecord(await collection.findOneAndUpdate({
      _id: current._id, environment: current.environment, revision: current.revision, digest: current.digest,
      cleanupFailures: current.cleanupFailures
    }, { $set: { cleanupFailures: failures,
      cleanupAfter: Date.now() + Math.min(3600000, 60000 * 2 ** Math.min(failures - 1, 6)) }, $unset: {} },
    { returnDocument: 'after', includeResultMetadata: false }))
    if (updated !== null && (updated?._id !== current._id || updated.cleanupFailures !== failures)) {
      throw new ProxyError(503, 'DATABASE_RETRY_UNCONFIRMED', 'Staging cleanup scheduling was not confirmed.')
    }
    return
  }
  const failures = row.sweepFailures + 1
  const collection = await client.collection(COLLECTIONS[kind === 'writers' ? 'controls' : kind === 'outbox' ? 'intents'
    : kind === 'journal' ? 'journals' : 'events'])
  const result = decodeDatabaseRecord(await collection.findOneAndUpdate({
    _id: row._id, environment: row.environment, revision: row.revision, digest: row.digest,
    sweepFailures: row.sweepFailures
  }, { $set: { sweepFailures: failures, sweepAfter: Date.now() + Math.min(3600000, 60000 * 2 ** Math.min(failures - 1, 6)),
    sweepQuarantined: failures >= 10 }, $unset: {}     }, { returnDocument: 'after', includeResultMetadata: false }))
  if (result !== null && (result?._id !== row._id || result.sweepFailures !== failures)) {
    throw new ProxyError(503, 'DATABASE_RETRY_UNCONFIRMED', 'Recovery scheduling was not confirmed.')
  }
}

function createAction (config, dependencies = {}) {
  return params => runScheduledJob('database-background', dependencies, async ({ logger, requestId }) => {
    try {
      const selected = config ?? require('../workfront-proxy/config.json')
      const { clean, databaseSession: injectedSession } = require('./routing').runtimeInputs(params, selected, true)
      const databaseSession = dependencies.databaseSession ?? injectedSession
      const process = clean.operation === 'process'
      if (process) {
        if (Object.keys(clean).length !== 5 || !/^[a-f0-9]{64}$/.test(clean.jobKey ?? '') ||
            ['organizationId', 'tenantId', 'connectionId'].some(key => typeof clean[key] !== 'string')) throw new Error('Private processor input invalid')
      } else if (Object.keys(clean).length && !(Object.keys(clean).length === 1 && clean.operation === 'sweep') &&
        !(Object.keys(clean).length === 2 && clean.minutes === 1 && clean.trigger_payload === '{}')) throw new Error('Private sweep input invalid')
      return await databaseSession(client => runSweep(selected, client, { ...dependencies, logger, requestId, ...(process ? { job: clean } : {}) }))
    } catch (error) {
      return { error: { code: error instanceof ProxyError ? error.code : 'DATABASE_SWEEP_UNAVAILABLE',
        message: error instanceof ProxyError ? error.message : 'Database recovery could not complete. Accepted jobs remain durable.',
        ...(error instanceof ProxyError && error.cleanupFailure ? { cleanupFailure: error.cleanupFailure } : {}) } }
    }
  })
}

exports.runSweep = runSweep
exports.createAction = createAction
exports.main = params => createAction(undefined, { enforceInstallation: true })(params)
