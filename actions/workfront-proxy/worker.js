const { createUploadService } = require('./uploads')
const { ProxyError } = require('./validation')
exports.main = async params => {
  try {
    return await createUploadService(require('./config.json')).runWorker(params)
  } catch (error) {
    return { error: {
      code: error instanceof ProxyError ? error.code : 'UPLOAD_WORKER_FAILED',
      message: 'The private upload worker could not confirm completion.',
      reconciliationRequired: true, retryable: false
    } }
  }
}
