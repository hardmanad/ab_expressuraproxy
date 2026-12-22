const { createUploadService } = require('./uploads')
const { ProxyError } = require('./validation')
const { withTimingContext, time } = require('../timing')
const { withStorageCapabilityCache } = require('./storage')
exports.main = params => withStorageCapabilityCache(() => withTimingContext({ ...params, action: 'workfront-upload-worker' }, () => time('worker.total', async () => {
  try {
    const config = require('./config.json')
    const { clean, databaseSession } = require('../database/routing').runtimeInputs(params, config, true)
    await require('../fixed-installation').assertInstallation(config, {}, { allowIncomplete: false })
    if (require('../service-profile').sharedEngine(config)) {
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
})))
