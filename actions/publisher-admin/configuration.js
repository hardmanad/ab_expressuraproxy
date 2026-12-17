const { ProxyError } = require('../approval-proxy/validation')
const { ORGANIZATION } = require('../tenant-registry')

const PERMISSIONS = ['customers:read', 'customers:offboard']
const invalid = () => new ProxyError(500, 'CONFIGURATION_ERROR', 'Publisher administration requires a valid server-owned organization, environment, exact origins and user permission policy.')

function validatePublisherConfiguration (config) {
  if (config?.enabled === false && config.users?.length === 0 && config.origins?.length === 0) return
  if (config?.enabled !== true || typeof config.orgId !== 'string' || !ORGANIZATION.test(config.orgId) ||
      typeof config.ownerNamespace !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(config.ownerNamespace) ||
      typeof config.environment !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/.test(config.environment) ||
      !Array.isArray(config.origins) || config.origins.length < 1 || config.origins.length > 20 ||
      config.origins.some(origin => {
        if (typeof origin !== 'string') return true
        try {
          const url = new URL(origin)
          return url.protocol !== 'https:' || url.origin !== origin || url.username || url.password
        } catch {
          return true
        }
      }) ||
      !Array.isArray(config.users) || config.users.length > 100 ||
      config.users.some(user => !user || typeof user !== 'object' || Array.isArray(user) ||
        Object.keys(user).some(key => !['subject', 'permissions'].includes(key)) ||
        typeof user.subject !== 'string' || !/^[^\s\u0000-\u001f\u007f]{1,256}$/.test(user.subject) ||
        !Array.isArray(user.permissions) || !user.permissions.includes('customers:read') ||
        user.permissions.length > PERMISSIONS.length ||
        user.permissions.some(permission => !PERMISSIONS.includes(permission)) ||
        new Set(user.permissions).size !== user.permissions.length) ||
      new Set(config.users.map(user => user.subject)).size !== config.users.length) throw invalid()
}

function preparePublisherConfiguration (environment) {
  const keys = ['PUBLISHER_ADMIN_IMS_ORG_ID', 'PUBLISHER_ADMIN_ENVIRONMENT', 'PUBLISHER_ADMIN_ALLOWED_ORIGINS', 'PUBLISHER_ADMIN_USERS']
  if (keys.every(key => !environment[key])) return { enabled: false, users: [], origins: [] }
  let users
  try {
    users = JSON.parse(environment.PUBLISHER_ADMIN_USERS)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw invalid()
  }
  const config = {
    enabled: true,
    ownerNamespace: environment.WORKFRONT_OWNER_NAMESPACE,
    orgId: environment.PUBLISHER_ADMIN_IMS_ORG_ID,
    environment: environment.PUBLISHER_ADMIN_ENVIRONMENT,
    origins: (environment.PUBLISHER_ADMIN_ALLOWED_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean),
    users
  }
  validatePublisherConfiguration(config)
  return config
}

module.exports = { preparePublisherConfiguration, validatePublisherConfiguration }
