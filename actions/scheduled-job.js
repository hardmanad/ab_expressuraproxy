const { randomUUID } = require('node:crypto')
const { performance } = require('node:perf_hooks')
const createLogger = require('@adobe/aio-lib-core-logging')
const { ProxyError } = require('./approval-proxy/validation')

const counters = [
  'removed', 'deleted', 'advanced', 'waiting', 'failed', 'overdue', 'processed', 'matched', 'paused',
  'schedulingFailed', 'disposed', 'journalPayloadsRedacted', 'enrollmentRecovered', 'writerClaimsRecovered',
  'cleanupConnections', 'cleanupPaused', 'cleanupInspected', 'stagingDeleted', 'stagingFailed',
  'reservationsReleased', 'reservedBytesReleased', 'pending', 'quarantined', 'writerConnectionsPending',
  'admissionQuarantined', 'journalQuarantined', 'cleanupConnectionsPending'
]

async function runScheduledJob (job, dependencies, work) {
  const logger = dependencies.logger ?? createLogger(job, { level: 'debug' })
  const requestId = randomUUID()
  const fields = { job, requestId, activationId: process.env.__OW_ACTIVATION_ID }
  const started = performance.now()
  const durationMs = () => Math.round((performance.now() - started) * 100) / 100
  const log = (level, event, details = {}) => logger[level](JSON.stringify({ ...details, ...fields, event }))
  const fail = code => log('error', 'scheduled_job.failed', {
    code: typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'SCHEDULED_JOB_FAILED',
    durationMs: durationMs()
  })
  log('info', 'scheduled_job.started', { startedAt: new Date().toISOString() })
  let result
  try {
    result = await work({ logger, requestId })
  } catch (error) {
    fail(error instanceof ProxyError ? error.code : undefined)
    throw error
  }
  if (result?.error) {
    fail(result.error.code)
    return result
  }
  const data = result?.data ?? result
  const summary = Object.fromEntries(counters.filter(key => Number.isSafeInteger(data?.[key]) && data[key] >= 0)
    .map(key => [key, data[key]]))
  const failureCodes = Object.fromEntries(Object.entries(data?.failureCodes ?? {})
    .filter(([code, count]) => /^[A-Z][A-Z0-9_]{0,79}$/.test(code) && Number.isSafeInteger(count) && count > 0))
  log('debug', 'scheduled_job.summary', { ...summary, ...(Object.keys(failureCodes).length ? { failureCodes } : {}) })
  const failed = summary.failed > 0 || summary.schedulingFailed > 0 || summary.stagingFailed > 0
  if (failed) log('error', 'scheduled_job.partial_failure', { ...summary, failureCodes, durationMs: durationMs() })
  log('info', 'scheduled_job.completed', {
    outcome: failed ? 'partial_failure' : summary.overdue > 0 ? 'overdue' : 'success', durationMs: durationMs()
  })
  return result
}

module.exports = { runScheduledJob }
