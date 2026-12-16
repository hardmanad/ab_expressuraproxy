const { randomUUID } = require('node:crypto')
const { createService } = require('./session')

function createCleanup (config, dependencies = {}) {
  return async () => {
    const requestId = randomUUID()
    try {
      return { requestId, data: { removed: await createService(config, dependencies).cleanup() } }
    } catch {
      return { requestId, error: {
        code: 'SESSION_CLEANUP_FAILED', message: 'Session retention cleanup did not complete.',
        retryable: false, reconciliationRequired: false
      } }
    }
  }
}

exports.createCleanup = createCleanup
exports.main = () => createCleanup(require('./config.json'))()
