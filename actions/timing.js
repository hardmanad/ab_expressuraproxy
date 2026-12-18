const { AsyncLocalStorage } = require('node:async_hooks')
const { performance } = require('node:perf_hooks')
const createLogger = require('@adobe/aio-lib-core-logging')
const { ProxyError } = require('./approval-proxy/validation')

const contexts = new AsyncLocalStorage()
const logger = createLogger('expressuraproxy/performance', { level: 'debug' })
const identifiers = ['requestId', 'submissionId', 'uploadId', 'transferId', 'jobId', 'operationId', 'groupId']

function timingFields (input = {}) {
  const fields = {}
  for (const key of identifiers) {
    if (typeof input[key] === 'string' && /^(?:[a-f0-9]{32}|[a-f0-9-]{36})$/i.test(input[key])) fields[key] = input[key]
  }
  for (const key of ['action', 'operation', 'method', 'resource']) {
    if (typeof input[key] === 'string' && /^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/.test(input[key])) fields[key] = input[key]
  }
  for (const key of ['sizeBytes', 'queueWaitMs']) {
    if (Number.isSafeInteger(input[key]) && input[key] >= 0) fields[key] = input[key]
  }
  return fields
}

function withTimingContext (fields, work, sink = logger) {
  return contexts.run({ fields: timingFields(fields), logger: sink }, work)
}

function setTimingContext (fields) {
  const context = contexts.getStore()
  if (context) Object.assign(context.fields, timingFields(fields))
}

async function time (stage, work, fields) {
  const context = contexts.getStore()
  if (!context) return work()
  const started = performance.now()
  const startedAt = new Date().toISOString()
  let failure
  let failed = false
  let upstreamStatus
  try {
    const result = await work()
    if (result && typeof result === 'object') {
      const status = result.statusCode ?? result.status
      if (Number.isInteger(status) && status >= 100 && status <= 599) upstreamStatus = status
      const error = result.error ?? result.body?.error
      if (error || status >= 400) {
        failed = true
        failure = error
      }
    }
    return result
  } catch (error) {
    failed = true
    failure = error
    throw error
  } finally {
    context.logger.debug(JSON.stringify({
      event: 'performance.timing', source: 'backend', stage, startedAt,
      ...context.fields, ...timingFields(fields),
      activationId: process.env.__OW_ACTIVATION_ID,
      durationMs: Math.round((performance.now() - started) * 100) / 100,
      outcome: failed ? 'error' : 'success',
      ...(upstreamStatus === undefined ? {} : { status: upstreamStatus }),
      ...(failed ? { code: failure instanceof ProxyError ? failure.code :
        upstreamStatus >= 400 ? `HTTP_${upstreamStatus}` : 'UNEXPECTED_ERROR' } : {})
    }))
  }
}

module.exports = { time, withTimingContext, setTimingContext, timingFields }
