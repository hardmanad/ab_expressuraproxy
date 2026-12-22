const { withDatabase } = require('./connection')
const { inspectIndexes } = require('./schema')
const { ProxyError } = require('../approval-proxy/validation')

function diagnostic (config, indexes) {
  return { authority: 'database', cutoverReady: false, region: config.region, ...indexes,
    authorityScope: 'per-connection-authority-not-inspected',
    remaining: ['operator-index-setup', ...(config.serviceMode === 'singleTenant' ? ['administrator-fixed-setup'] : []),
      'isolated-live-verification'] }
}

function createAction (config, dependencies = {}) {
  return async params => {
    if (params.operation !== undefined && params.operation !== 'status') {
      throw new ProxyError(400, 'DATABASE_OPERATION_NOT_ALLOWED', 'This private diagnostic action supports read-only status only.')
    }
    const indexes = await withDatabase(config, params, inspectIndexes, dependencies)
    return diagnostic(config, indexes)
  }
}

exports.createAction = createAction
exports.main = async params => {
  try {
    const config = require('./config.json')
    const { clean, databaseSession } = require('./routing').runtimeInputs(params, { database: config }, true)
    if (Object.keys(clean).some(key => key !== 'operation') || (clean.operation !== undefined && clean.operation !== 'status')) {
      throw new ProxyError(400, 'DATABASE_OPERATION_NOT_ALLOWED', 'This private diagnostic action supports read-only status only.')
    }
    return diagnostic(config, await databaseSession(inspectIndexes))
  } catch (error) {
    // Never return the raw SDK error or invocation inputs.
    return { error: {
      code: error instanceof ProxyError ? error.code : 'DATABASE_UNAVAILABLE',
      message: error instanceof ProxyError ? error.message : 'Database diagnostics are unavailable. Connection authority was not verified.',
      ...(error instanceof ProxyError && error.code === 'DATABASE_BINDING_INVALID'
        ? { bindingCheck: error.bindingCheck } : {})
    } }
  }
}
