const { randomUUID } = require('node:crypto')
const { createService } = require('./session')
const { ProxyError } = require('../approval-proxy/validation')

function createCleanup (config, dependencies = {}) {
  return async () => {
    const requestId = randomUUID()
    try {
      return { requestId, data: { removed: await createService(config, dependencies).cleanup() } }
    } catch (error) {
      return { requestId, error: {
        code: error instanceof ProxyError ? error.code : 'SESSION_CLEANUP_FAILED',
        message: error instanceof ProxyError ? error.message : 'Session retention cleanup did not complete.',
        retryable: false, reconciliationRequired: false
      } }
    }
  }
}

exports.createCleanup = createCleanup
exports.main = () => createCleanup(require('./config.json'))()
