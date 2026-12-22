const { ProxyError, serviceMode } = require('./approval-proxy/validation')
const { WORKFRONT_HOST, ORGANIZATION } = require('./tenant-registry')

const sharedEngine = config => ['singleTenant', 'multiTenant'].includes(config?.serviceMode)
const fixed = config => config?.serviceMode === 'singleTenant'

function validateFixedConfiguration (config) {
  if (!fixed(config)) return
  if (!WORKFRONT_HOST.test(config.host ?? '') || !ORGANIZATION.test(config.imsOrg ?? '') ||
      !config.database?.configured || config.database.organizationId !== config.imsOrg ||
      (config.runtimeNamespace !== undefined && config.runtimeNamespace !== config.database.namespace) ||
      !config.deletions?.receiverUrl) {
    throw new ProxyError(503, 'FIXED_CONFIGURATION_INVALID',
      'Self-hosted installations require a canonical fixed host, organization, Database credential binding and managed receiver. Use a fresh workspace.')
  }
  require('./database/configuration').validateDatabaseConfiguration(config.database)
}

function assertFixedBinding (config, binding) {
  if (binding.host !== config.host || binding.organizationId !== config.imsOrg) {
    throw new ProxyError(403, 'FIXED_BINDING_MISMATCH', 'The individual Workfront customer must match the configured installation.')
  }
}

module.exports = { sharedEngine, fixed, validateFixedConfiguration, assertFixedBinding }
