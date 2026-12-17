const { createUploadService } = require('./uploads')
const { ProxyError } = require('./validation')
exports.main = async params => {
  try {
    const config = require('./config.json')
    const { clean, databaseSession } = require('../database/routing').runtimeInputs(params, config, true)
    if (require('../approval-proxy/validation').serviceMode(config) === 'multiTenant') {
      return await require('./tenant-uploads').runTenantUploadWorker(config, clean, { databaseSession })
    }
    return await createUploadService(config).runWorker(clean)
  } catch (error) {
    return { error: {
      code: error instanceof ProxyError ? error.code : 'UPLOAD_WORKER_FAILED',
      message: 'The private upload worker could not confirm completion.',
      reconciliationRequired: true, retryable: false
    } }
  }
}
