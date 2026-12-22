const { ProxyError } = require('../approval-proxy/validation')
const { TenantUploadStore } = require('../workfront-proxy/tenant-storage')
const { TenantRegistry } = require('../tenant-registry')
const { withDatabase } = require('./connection')
const { time } = require('../timing')

const IMS_FIELDS = ['__ims_oauth_s2s', '__ims_env']
const ALIASES = ['ADOBE_S2S_CLIENT_ID', 'ADOBE_S2S_CLIENT_SECRET', 'ADOBE_S2S_SCOPES', 'IMS_ORG_ID']

function runtimeInputs (params, config, privateAction = false) {
  const clean = { ...params }
  let credentials
  const injected = params.__ims_oauth_s2s
  if (injected) {
    credentials = {
      ADOBE_S2S_CLIENT_ID: injected.clientId ?? injected.client_id,
      ADOBE_S2S_CLIENT_SECRET: injected.clientSecret ?? injected.client_secret,
      IMS_ORG_ID: injected.orgId ?? injected.org_id,
      ADOBE_S2S_SCOPES: Array.isArray(injected.scopes) ? injected.scopes.join(',') : ''
    }
  } else if (privateAction) {
    credentials = Object.fromEntries(ALIASES.map(key => [key, params[key]]))
  }
  for (const key of IMS_FIELDS) delete clean[key]
  if (privateAction) for (const key of ALIASES) delete clean[key]
  // Public actions never have alias defaults. An alias override remains invalid input.
  const databaseSession = async (work, options = {}) => {
    if (!config.database?.configured || !credentials) {
      throw new ProxyError(503, 'DATABASE_CONFIGURATION_INVALID', 'Publisher Database credentials are not configured for this action.')
    }
    return withDatabase(config.database, credentials, work, { signal: options.signal })
  }
  return { clean, databaseSession }
}

async function selection (config, context, dependencies = {}) {
  dependencies.signal?.throwIfAborted()
  if (require('../service-profile').fixed(config)) {
    await require('../fixed-installation').assertInstallation(config, dependencies, { allowIncomplete: true, connection: context })
  }
  const files = dependencies.files ?? dependencies.registryFiles ?? dependencies.store?.files ??
    await require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } })
  const baseFetch = dependencies.storageFetch ?? dependencies.registryFetch ?? dependencies.fetch ?? globalThis.fetch
  const fetch = dependencies.signal ? (url, options) => {
    dependencies.signal.throwIfAborted()
    return baseFetch(url, { ...options, signal: dependencies.signal })
  } : baseFetch
  const marker = (await new TenantUploadStore(config, context, files, fetch).readAuthority()).marker
  dependencies.signal?.throwIfAborted()
  if (marker?.phase === 'fenced') {
    throw new ProxyError(503, 'DATABASE_CUTOVER_REQUIRED', 'This connection has no completed Database authority. Legacy Files tracking is not supported.')
  }
  return { files, fetch, marker }
}

async function withSelectedStore (config, context, dependencies, callback) {
  return withSelectedRepository(config, context, dependencies, (repository, selected) => {
    const store = new (require('./workflows').DatabaseTenantWorkflowStore)(
      config, context, repository, selected.files, selected.fetch)
    return callback(store, selected)
  })
}

async function withSelectedRepository (config, context, dependencies, callback) {
  const selected = await time('storage.select', () => selection(config, context, dependencies))
  if (!selected.marker) {
    throw new ProxyError(503, 'DATABASE_CUTOVER_REQUIRED', 'This connection requires verified Database authority. Legacy Files tracking is not supported.')
  }
  const session = dependencies.databaseSession
  if (typeof session !== 'function') {
    throw new ProxyError(503, 'DATABASE_UNAVAILABLE', 'This connection uses Database storage; Files fallback is forbidden.')
  }
  return session(async client => {
    dependencies.signal?.throwIfAborted()
    const registry = dependencies.registry ?? new TenantRegistry(config, selected.files, selected.fetch)
    const gate = require('./admission').databaseRegistry(config, context, client, registry, dependencies.signal)
    const repository = new (require('./repository').TenantMetadataRepository)(client, config, context, gate, dependencies.signal)
    const control = await repository.read('controls', 'authority')
    if (!control || control.value.migrationId !== selected.marker.id || control.value.verified !== true ||
        control.value.schemaVerified !== 1 || !['active', 'draining'].includes(control.value.state)) {
      throw new ProxyError(503, 'DATABASE_CUTOVER_REQUIRED', 'Database completion does not match the immutable Files cutover marker.')
    }
    dependencies.signal?.throwIfAborted()
    return callback(repository, selected)
  }, { signal: dependencies.signal })
}

async function withSelectedUploads (config, context, dependencies, callback) {
  if (dependencies.tenantUploads) return callback(dependencies.tenantUploads)
  return withSelectedStore(config, context, dependencies, (store, selected) => callback(
    require('../workfront-proxy/tenant-uploads').createTenantUploadService(config, context,
      { ...dependencies, files: selected.files, storageFetch: selected.fetch, store })
  ))
}

async function submissionReadiness (config, context, dependencies) {
  return dependencies.authorize ? dependencies.authorize()
    : require('../tenant-readiness').tenantReadiness(config, context, dependencies)
}

module.exports = { runtimeInputs, selection, withSelectedStore, withSelectedRepository, withSelectedUploads, submissionReadiness }
