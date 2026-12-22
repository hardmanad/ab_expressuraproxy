const { createHash } = require('node:crypto')
const { ProxyError, serviceMode } = require('./approval-proxy/validation')
const { readBody } = require('./approval-proxy/transport')
const { UploadStore } = require('./workfront-proxy/storage')
const { createTenantRegistry } = require('./tenant-registry')
const { fixed, validateFixedConfiguration, assertFixedBinding } = require('./service-profile')

const KEY = 'installation/profile-v1.json'
const mismatch = (options = {}) => new ProxyError(409, 'INSTALLATION_CONFIGURATION_MISMATCH',
  'This initialized workspace has another immutable profile, host, organization or namespace. Use a fresh workspace; retained data was not changed.', options)
const required = () => new ProxyError(409, 'FIXED_SETUP_REQUIRED',
  'A Workfront system administrator must finish this installation setup before normal application access.')
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function identity (config) {
  return {
    version: 1, serviceMode: serviceMode(config), ownerNamespace: config.ownerNamespace,
    runtimeNamespace: config.runtimeNamespace ?? config.database?.namespace ?? config.ownerNamespace,
    ...(fixed(config) ? { host: config.host, organizationId: config.imsOrg } : {})
  }
}

async function installationStore (config, dependencies = {}) {
  if (dependencies.installationStore) return dependencies.installationStore
  const files = dependencies.files ?? dependencies.registryFiles ??
    await require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } })
  const transport = new UploadStore(files, dependencies.storageFetch ?? dependencies.registryFetch ?? dependencies.fetch)
  return {
    files,
    async read () {
      const response = await transport.request(KEY, 'r', { headers: { 'Cache-Control': 'no-cache' } })
      if (response.status === 404) { await response.body?.cancel(); return null }
      if (response.status !== 200) throw new ProxyError(503, 'INSTALLATION_UNAVAILABLE', 'Installation identity could not be read.')
      let data
      try { data = JSON.parse(await readBody(response, 64 * 1024)) } catch { throw mismatch() }
      const etag = response.headers.get('etag')
      if (!etag || !data || data.version !== 1 || !['singleTenant', 'multiTenant'].includes(data.serviceMode) ||
          !['initializing', 'ready', 'uninstalling', 'subscriptionsRemoved'].includes(data.state)) throw mismatch()
      return { data, etag }
    },
    async put (data, etag) {
      const body = JSON.stringify(data)
      if (Buffer.byteLength(body) > 64 * 1024) throw mismatch()
      const response = await transport.request(KEY, 'w', {
        method: 'PUT', body, headers: { 'Content-Type': 'application/json', 'x-ms-blob-type': 'BlockBlob',
          ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }) }
      })
      await response.body?.cancel()
      if ([409, 412].includes(response.status)) throw new ProxyError(409, 'INSTALLATION_BUSY', 'Read and reconcile the same installation before continuing.')
      if (response.status !== 201) throw new ProxyError(503, 'INSTALLATION_UNAVAILABLE',
        'Installation state could not be confirmed. Reconcile the same setup or cleanup.', { reconciliationRequired: true })
    }
  }
}

async function inspectInstallation (config, dependencies = {}, options = {}) {
  if (fixed(config)) validateFixedConfiguration(config)
  const store = await installationStore(config, dependencies)
  let saved = await store.read()
  if (saved) {
    const expected = identity(config)
    const mismatchedFields = Object.keys(expected).filter(key => saved.data[key] !== expected[key])
    if (mismatchedFields.length) throw mismatch({ installationCheck: 'profile-identity', mismatchedFields })
    if (fixed(config) && !options.allowIncomplete && saved.data.state !== 'ready') throw required()
    if (options.connection && fixed(config) &&
        ['tenantId', 'connectionId', 'customerId'].some(key => saved.data[key] !== options.connection[key])) throw mismatch()
  } else if (fixed(config)) {
    if (!options.allowIncomplete) throw required()
  } else {
    if (store.files?.list) {
      const legacy = []
      for (const prefix of ['workfront-proxy/', 'workfront-versioning/', 'oauth-session/v1/', 'workfront-deletions/']) {
        const listed = await store.files.list(prefix)
        if (!Array.isArray(listed)) throw mismatch({ installationCheck: 'files-inventory-unverified' })
        if (listed.length) legacy.push({ prefix, count: listed.length })
      }
      const existing = await store.files.list('tenant-registry/v1/')
      const environment = createHash('sha256').update(config.ownerNamespace).digest('hex')
      if (!Array.isArray(existing)) throw mismatch({ installationCheck: 'files-inventory-unverified' })
      const conflictingRegistryEntries = existing.filter(entry => {
        const name = typeof entry === 'string' ? entry : entry?.name
        return typeof name !== 'string' || !name.startsWith(`tenant-registry/v1/${environment}/`)
      }).length
      if (legacy.length) throw mismatch({ installationCheck: 'legacy-files', legacyPrefixes: legacy })
      if (conflictingRegistryEntries) throw mismatch({ installationCheck: 'registry-ownership', conflictingRegistryEntries })
    }
  }
  return { store, saved }
}

async function assertInstallation (config, dependencies = {}, options = {}) {
  const inspected = await inspectInstallation(config, dependencies, options)
  const { store } = inspected
  let { saved } = inspected
  if (!saved && !fixed(config)) {
    // A publisher marker does not touch customer identities or select their storage authority.
    try { await store.put({ ...identity(config), state: 'ready' }, null) } catch (error) {
      if (error.code !== 'INSTALLATION_BUSY') throw error
      saved = await store.read()
      if (!saved || Object.keys(identity(config)).some(key => saved.data[key] !== identity(config)[key])) throw mismatch()
    }
  }
  return { store, saved }
}

async function assertFresh (store, dependencies) {
  const prefixes = ['workfront-proxy/', 'workfront-versioning/', 'oauth-session/', 'tenant-registry/', 'tenant-uploads/', 'tenant-subscriptions/', 'workfront-deletions/', 'tenant-deletion/']
  for (const prefix of prefixes) {
    const listed = await store.files.list(prefix)
    if (!Array.isArray(listed)) throw new ProxyError(503, 'INSTALLATION_UNAVAILABLE', 'Fresh-workspace inventory could not be verified.')
    if (listed.length) throw new ProxyError(409, 'LEGACY_INSTALLATION_DATA_DETECTED',
      'Existing integration data was detected. Fixed setup requires a fresh workspace; no records were imported or removed.')
  }
  if (typeof dependencies?.databaseSession !== 'function') {
    throw new ProxyError(503, 'DATABASE_CONFIGURATION_INVALID', 'Fresh installation inventory requires the bound Database service.')
  }
  await dependencies.databaseSession(async client => {
    for (const name of Object.values(require('./database/schema').COLLECTIONS)) {
      if (await (await client.collection(name)).countDocuments({}) !== 0) {
        throw new ProxyError(409, 'LEGACY_INSTALLATION_DATA_DETECTED',
          'Existing Database workflow records were detected. A fresh fixed workspace is required; retained data was not changed.')
      }
    }
  })
}

async function setupFixed (config, binding, sessionId, key, dependencies = {}) {
  if (!fixed(config)) throw mismatch()
  if (binding.isAdmin !== true) throw new ProxyError(403, 'WORKFRONT_ADMIN_REQUIRED', 'Only a Workfront system administrator may initialize this installation.')
  assertFixedBinding(config, binding)
  const { store } = await assertInstallation(config, dependencies, { allowIncomplete: true })
  let saved = await store.read()
  if (!saved) {
    try { await assertFresh(store, dependencies) } catch (error) {
      saved = await store.read()
      if (!saved || saved.data.customerId !== binding.customerId ||
          Object.keys(identity(config)).some(key => saved.data[key] !== identity(config)[key])) throw error
    }
    if (!saved) {
      try { await store.put({ ...identity(config), customerId: binding.customerId, state: 'initializing' }, null) } catch (error) {
        if (error.code !== 'INSTALLATION_BUSY') throw error
      }
    }
    saved = await store.read()
  }
  if (Object.keys(identity(config)).some(key => saved.data[key] !== identity(config)[key])) throw mismatch()
  if (saved.data.customerId !== binding.customerId) throw mismatch()
  if (['uninstalling', 'subscriptionsRemoved'].includes(saved.data.state)) throw required()
  const registry = dependencies.tenantRegistry ?? dependencies.registry ?? await createTenantRegistry(config, {
    files: dependencies.registryFiles ?? store.files, fetch: dependencies.registryFetch
  })
  const deps = { ...dependencies, registry, tenantRegistry: registry, files: dependencies.files ?? store.files }
  const connection = await require('./workfront-proxy/tenant-setup').registerWorkfrontConnection(config, binding, deps)
  saved = await store.read()
  if (saved.data.connectionId && saved.data.connectionId !== connection.connectionId) throw mismatch()
  await store.put({ ...saved.data, tenantId: connection.tenantId, connectionId: connection.connectionId }, saved.etag)
  await require('./workfront-proxy/tenant-setup').provisionWorkfrontConnection(config, connection, sessionId, key, deps)
  await require('./database/routing').withSelectedRepository(config, connection, deps, repository => {
    if (!repository) throw required()
  })
  await require('./tenant-readiness').tenantReadiness(config, connection, deps)
  saved = await store.read()
  if (saved.data.state !== 'initializing' && saved.data.state !== 'ready') throw required()
  await store.put({ ...saved.data, state: 'ready' }, saved.etag)
  return connection
}

module.exports = { KEY, hash, identity, installationStore, inspectInstallation, assertInstallation, assertFresh, setupFixed, required }
