const fs = require('node:fs')
const path = require('node:path')
const { validateConfig } = require('../actions/approval-proxy/validation')
const { validateConfig: validateWorkfrontConfig } = require('../actions/workfront-proxy/validation')
const { settings } = require('../actions/workfront-proxy/uploads')
const { validateConfig: validateOAuthConfig } = require('../actions/oauth-code-exchange')
const { validateConfig: validateSessionConfig } = require('../actions/oauth-session')
const { preparePublisherConfiguration } = require('../actions/publisher-admin/configuration')
const { prepareDatabaseConfiguration } = require('../actions/database/configuration')

function prepareConfiguration (environment) {
  const database = prepareDatabaseConfiguration(environment)
  const config = {
    serviceMode: environment.SERVICE_MODE === undefined ? 'singleTenant' : environment.SERVICE_MODE,
    ownerNamespace: environment.WORKFRONT_OWNER_NAMESPACE,
    host: environment.WORKFRONT_HOST,
    origins: (environment.ALLOWED_ORIGINS ?? 'https://localhost:5241')
      .split(',').map(value => value.trim()).filter(Boolean),
    timeout: Number(environment.UPSTREAM_TIMEOUT_MS ?? '8000')
  }

  validateConfig(config)
  const workfrontConfig = {
    serviceMode: config.serviceMode,
    host: config.host,
    version: environment.WORKFRONT_API_VERSION ?? '21.0',
    origins: (environment.WORKFRONT_PROXY_ALLOWED_ORIGINS ?? 'https://localhost:5241')
      .split(',').map(value => value.trim()).filter(Boolean),
    timeout: config.timeout,
    imsOrg: environment.IMS_ORG_ID,
    ownerNamespace: environment.WORKFRONT_OWNER_NAMESPACE,
    deletions: { customerId: environment.WORKFRONT_CUSTOMER_ID ?? '' },
    upload: {
      maxBytes: Number(environment.WORKFRONT_UPLOAD_MAX_BYTES ?? 104857600),
      capabilitySeconds: Number(environment.WORKFRONT_UPLOAD_CAPABILITY_SECONDS ?? 120),
      allocationSeconds: Number(environment.WORKFRONT_UPLOAD_ALLOCATION_SECONDS ?? 3600),
      retentionSeconds: Number(environment.WORKFRONT_UPLOAD_RETENTION_SECONDS ?? 86400),
      workerMs: Number(environment.WORKFRONT_UPLOAD_WORKER_MS ?? 480000),
      userBytes: Number(environment.WORKFRONT_UPLOAD_USER_QUOTA_BYTES ?? 209715200),
      orgBytes: Number(environment.WORKFRONT_UPLOAD_ORG_QUOTA_BYTES ?? 5368709120),
      maxConcurrentPerUser: Number(environment.WORKFRONT_UPLOAD_CONCURRENCY_PER_USER ?? 3),
      maxConcurrentPerTenant: Number(environment.WORKFRONT_UPLOAD_CONCURRENCY_PER_TENANT ?? 6),
      contentTypes: (environment.WORKFRONT_UPLOAD_CONTENT_TYPES ?? 'image/png,image/jpeg,image/webp,video/mp4,application/pdf')
        .split(',').map(value => value.trim())
    }
  }
  validateWorkfrontConfig(workfrontConfig)
  const deletionTracking = require('../actions/workfront-deletions/validation').enabled(workfrontConfig)
  const deletionToken = environment.WORKFRONT_DELETE_WEBHOOK_TOKEN ?? ''
  if ((deletionTracking && !/^[a-f0-9]{64}$/i.test(deletionToken)) || (!deletionTracking && deletionToken)) {
    throw new Error('Set both WORKFRONT_CUSTOMER_ID and a private 64-hex-character WORKFRONT_DELETE_WEBHOOK_TOKEN, or leave both empty to disable deletion tracking.')
  }
  settings(workfrontConfig)
  const oauthConfig = {
    serviceMode: config.serviceMode,
    origins: (environment.OAUTH_ALLOWED_ORIGINS ?? 'https://localhost:5241')
      .split(',').map(value => value.trim()).filter(Boolean),
    timeout: config.timeout,
    clientId: environment.OAUTH_SPA_CLIENT_ID
  }
  validateOAuthConfig(oauthConfig)
  const sessionConfig = {
    ...oauthConfig,
    host: workfrontConfig.host,
    imsOrg: workfrontConfig.imsOrg,
    ownerNamespace: workfrontConfig.ownerNamespace,
    clientId: environment.OAUTH_WEB_CLIENT_ID
  }
  validateSessionConfig(sessionConfig)
  if (config.serviceMode === 'multiTenant') {
    config.database = workfrontConfig.database = database
    const tenantIdentity = { clientIds: [oauthConfig.clientId, sessionConfig.clientId] }
    config.tenantIdentity = tenantIdentity
    workfrontConfig.tenantIdentity = tenantIdentity
    const namespace = environment.AIO_runtime_namespace ?? config.ownerNamespace
    if (typeof namespace !== 'string' || !/^[a-z0-9-]{1,63}$/.test(namespace)) {
      throw new Error('Multi-tenant subscription provisioning requires the publisher Runtime namespace.')
    }
    workfrontConfig.deletions.receiverUrl =
      `https://${namespace}.adobeioruntime.net/api/v1/web/expressuraproxy/workfront-delete-events`
    config.tenantSubmissions = workfrontConfig.tenantSubmissions = require('../actions/tenant-readiness').POLICY
    config.deletions = workfrontConfig.deletions
    config.upload = workfrontConfig.upload
    config.version = workfrontConfig.version
    sessionConfig.tenantSetup = workfrontConfig
  }
  return {
    'approval-proxy': config,
    'workfront-proxy': workfrontConfig,
    'workfront-deletions': workfrontConfig,
    'oauth-code-exchange': oauthConfig,
    'oauth-session': sessionConfig,
    'publisher-admin': preparePublisherConfiguration(environment),
    database
  }
}

if (require.main === module) {
  if (fs.existsSync('.env')) process.loadEnvFile('.env')
  const configurations = prepareConfiguration(process.env)
  for (const [action, config] of Object.entries(configurations)) {
    fs.writeFileSync(path.join(__dirname, '../actions', action, 'config.json'), JSON.stringify(config))
  }
  console.log('Prepared non-secret proxy, OAuth exchange and OAuth session configuration.')
}

module.exports = { prepareConfiguration }
