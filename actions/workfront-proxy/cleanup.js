const { createUploadService } = require('./uploads')
const { ProxyError } = require('./validation')
const { runScheduledJob } = require('../scheduled-job')

function createCleanup (config, dependencies = {}) {
  return params => runScheduledJob('workfront-upload-cleanup', dependencies, async () => {
    try {
      if (Object.keys(params).some(key => !['minutes', 'trigger_payload'].includes(key)) ||
          (params.minutes !== undefined && params.minutes !== 15) ||
          (params.trigger_payload !== undefined && params.trigger_payload !== '{}')) {
        throw new ProxyError(400, 'INVALID_INPUT', 'Cleanup accepts only the fixed alarm metadata, not caller configuration.')
      }
      return await (dependencies.uploads ?? createUploadService(config ?? require('./config.json'), dependencies)).cleanup()
    } catch (error) {
      return { error: {
        code: error instanceof ProxyError ? error.code : 'UPLOAD_CLEANUP_FAILED',
        message: 'Private staging cleanup did not complete; inspect this activation and retry cleanup only.',
        retryable: false
      } }
    }
  })
}

exports.createCleanup = createCleanup
exports.main = params => createCleanup()(params)
