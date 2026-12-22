const { createService } = require('./session')
const { ProxyError } = require('../approval-proxy/validation')
const { runScheduledJob } = require('../scheduled-job')

function createCleanup (config, dependencies = {}) {
  return () => runScheduledJob('oauth-session-cleanup', dependencies, async ({ requestId }) => {
    try {
      const selected = config ?? require('./config.json')
      if (require('../service-profile').fixed(selected) || dependencies.enforceInstallation) {
        await require('../fixed-installation').assertInstallation(selected.tenantSetup ?? selected,
          dependencies, { allowIncomplete: true })
      }
      return { requestId, data: { removed: await createService(selected, dependencies).cleanup() } }
    } catch (error) {
      return { requestId, error: {
        code: error instanceof ProxyError ? error.code : 'SESSION_CLEANUP_FAILED',
        message: error instanceof ProxyError ? error.message : 'Session retention cleanup did not complete.',
        retryable: false, reconciliationRequired: false
      } }
    }
  })
}

exports.createCleanup = createCleanup
exports.main = () => createCleanup(undefined, { enforceInstallation: true })()
