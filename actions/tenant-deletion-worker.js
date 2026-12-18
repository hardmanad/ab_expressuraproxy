const createLogger = require('@adobe/aio-lib-core-logging')
const { ProxyError } = require('./approval-proxy/validation')
const { createTenantDeletionService } = require('./tenant-deletion')
const { scanRecords } = require('./tenant-deletion-cleanup')
const { DeletionStore, openDeletionGrant } = require('./tenant-deletion-storage')
const { runScheduledJob } = require('./scheduled-job')
const { PAGE_SIZE } = require('./database/erasure')

async function runSweep (config, dependencies = {}) {
  const now = dependencies.now ?? Date.now
  const logger = dependencies.logger ?? createLogger('tenant-deletion-worker', { level: 'debug' })
  const result = { advanced: 0, waiting: 0, failed: 0, overdue: 0 }
  const started = performance.now()
  await scanRecords(config, { ...dependencies, worker: true }, async ({ data, etag }, registry) => {
    if (data.phase === 'completed' || !data.automation || performance.now() - started >= 45000) return
    const overdue = data.automation.removeBy <= now()
    if (overdue) {
      result.overdue++
      logger.error(JSON.stringify({ event: 'tenant.deletion.overdue', requestId: dependencies.requestId, jobId: data.jobId }))
    }
    try {
      if (overdue && data.automation.grant) {
        data.automation.grant = null
        await new DeletionStore(registry).save(data, etag)
      }
      const service = createTenantDeletionService(config, registry, dependencies)
      const binding = data.connection
      const context = await service.context(binding, true)
      logger.debug(JSON.stringify({
        event: 'tenant.deletion.check', requestId: dependencies.requestId, jobId: data.jobId,
        phase: context.deletion.job.phase, retryAllowed: context.deletion.job.retryAllowed,
        blockers: context.deletion.job.blockers
      }))
      if (!context.deletion.job.retryAllowed) { result.waiting++; return }
      const sessionId = context.deletion.job.phase === 'removing_remote_subscriptions'
        ? openDeletionGrant(data, dependencies.deletionKey, now()) : undefined
      const continued = await service.continueDeletion(binding, {
        tenantId: context.tenantId, connectionId: context.connectionId,
        jobId: data.jobId, revision: context.revision
      }, sessionId)
      result.advanced++
      logger.debug(JSON.stringify({
        event: 'tenant.deletion.advanced', requestId: dependencies.requestId, jobId: data.jobId,
        phase: continued.deletion.job.phase, status: continued.deletion.job.status
      }))
    } catch (error) {
      result.failed++
      const failure = {
        jobId: data.jobId,
        code: error instanceof ProxyError ? error.code : 'TENANT_DELETION_WORKER_FAILED', overdue,
        ...(error instanceof ProxyError && error.code === 'DATABASE_ERASURE_UNCONFIRMED' ? {
          erasureReason: error.erasureReason, erasureCollection: error.erasureCollection,
          erasureUpstreamStatus: error.erasureUpstreamStatus,
          ...(Number.isSafeInteger(error.erasureDeletedCount) && error.erasureDeletedCount >= 0 &&
            error.erasureDeletedCount <= PAGE_SIZE ? { erasureDeletedCount: error.erasureDeletedCount } : {}),
          ...Object.fromEntries(['erasureIdentityMatched', 'erasureRevisionMatched', 'erasureDigestMatched']
            .filter(field => typeof error[field] === 'boolean').map(field => [field, error[field]]))
        } : {})
      }
      result.failure ??= failure
      logger.error(JSON.stringify({
        event: 'tenant.deletion.cleanup_failed', requestId: dependencies.requestId, ...failure
      }))
    }
  })
  return result
}

exports.runSweep = runSweep
function createAction (config, dependencies = {}) {
  return params => runScheduledJob('tenant-deletion-worker', dependencies, async ({ requestId, logger }) => {
    try {
      const selected = config ?? require('./workfront-proxy/config.json')
      const { databaseSession } = require('./database/routing').runtimeInputs(params, selected, true)
      return { requestId, data: await runSweep(selected, {
        ...dependencies, logger, requestId,
        databaseSession: dependencies.databaseSession ?? databaseSession,
        deletionKey: dependencies.deletionKey ?? params.OAUTH_TOKEN_ENCRYPTION_KEY
      }) }
    } catch (error) {
      const code = error instanceof ProxyError ? error.code : 'TENANT_DELETION_WORKER_FAILED'
      logger.error(JSON.stringify({ requestId, event: 'tenant.deletion.sweep_failed', code }))
      return { requestId, error: { code, message: 'Scheduled organization removal could not be confirmed.' } }
    }
  })
}
exports.createAction = createAction
exports.main = params => createAction()(params)
