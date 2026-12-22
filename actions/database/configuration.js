const { ProxyError } = require('../approval-proxy/validation')
const { createHash } = require('node:crypto')

const invalid = () => new ProxyError(503, 'DATABASE_CONFIGURATION_INVALID',
  'Database requires a valid service workspace credential binding in amer.')

function prepareDatabaseConfiguration (environment) {
  const serviceMode = environment.SERVICE_MODE ?? 'singleTenant'
  const result = { serviceMode, configured: false, authority: 'database', region: 'amer' }
  if (!['singleTenant', 'multiTenant'].includes(serviceMode)) throw invalid()
  const fields = ['ADOBE_S2S_CLIENT_ID', 'ADOBE_S2S_CLIENT_SECRET', 'ADOBE_S2S_SCOPES']
  if (fields.every(key => !environment[key])) {
    throw invalid()
  }
  if (typeof environment.ADOBE_S2S_CLIENT_ID !== 'string' ||
      !/^[A-Za-z0-9_-]{1,256}$/.test(environment.ADOBE_S2S_CLIENT_ID)) throw invalid()
  const scopes = typeof environment.ADOBE_S2S_SCOPES === 'string'
    ? environment.ADOBE_S2S_SCOPES.split(/[,\s]+/).filter(Boolean).sort() : []
  const configured = {
    ...result, configured: true,
    region: environment.AIO_DB_REGION,
    namespace: environment.AIO_runtime_namespace ?? environment.WORKFRONT_OWNER_NAMESPACE,
    organizationId: environment.IMS_ORG_ID,
    clientIdDigest: typeof environment.ADOBE_S2S_CLIENT_ID === 'string'
      ? createHash('sha256').update(environment.ADOBE_S2S_CLIENT_ID).digest('hex') : '',
    scopes
  }
  validateDatabaseConfiguration(configured)
  if (typeof environment.ADOBE_S2S_CLIENT_SECRET !== 'string' || !environment.ADOBE_S2S_CLIENT_SECRET.trim()) throw invalid()
  return configured
}

function validateDatabaseConfiguration (config) {
  if (!['singleTenant', 'multiTenant'].includes(config?.serviceMode) || config.configured !== true || config.authority !== 'database' ||
      config.region !== 'amer' || typeof config.namespace !== 'string' || !/^[a-z0-9-]{1,63}$/.test(config.namespace) ||
      typeof config.organizationId !== 'string' || !/^[a-fA-F0-9]{24}@AdobeOrg$/.test(config.organizationId) ||
      typeof config.clientIdDigest !== 'string' || !/^[a-f0-9]{64}$/.test(config.clientIdDigest) ||
      !Array.isArray(config.scopes) || !config.scopes.length || config.scopes.length > 100 ||
      config.scopes.some(scope => typeof scope !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(scope)) ||
      new Set(config.scopes).size !== config.scopes.length) throw invalid()
  return config
}

module.exports = { prepareDatabaseConfiguration, validateDatabaseConfiguration }
