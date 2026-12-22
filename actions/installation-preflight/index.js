const { ProxyError } = require('../approval-proxy/validation')
const { inspectInstallation } = require('../fixed-installation')
const { fixed, assertFixedBinding } = require('../service-profile')
const { TenantRegistry } = require('../tenant-registry')
const { inspectIndexes } = require('../database/schema')
const { runtimeInputs, withSelectedRepository } = require('../database/routing')

function validateNamespace (config, namespace, dependencies) {
  if (typeof namespace !== 'string' || !/^[a-z0-9-]{1,63}$/.test(namespace)) {
    throw new ProxyError(400, 'PREFLIGHT_NAMESPACE_REQUIRED', 'Specify the expected Runtime namespace with expectedNamespace.')
  }
  const runtime = dependencies.runtime ?? process.env
  if (runtime.__OW_NAMESPACE !== namespace) {
    throw new ProxyError(400, 'PREFLIGHT_NAMESPACE_MISMATCH', 'This action is running in another Runtime namespace. No storage inspection was performed.')
  }
  if (config.runtimeNamespace !== namespace) {
    throw new ProxyError(400, 'PREFLIGHT_CONFIGURATION_NAMESPACE_MISMATCH', 'The built configuration targets another Runtime namespace. No storage inspection was performed.')
  }
  if (!runtime.__OW_ACTIVATION_ID) throw new ProxyError(400, 'PREFLIGHT_RUNTIME_REQUIRED', 'Run this private preflight action in Adobe I/O Runtime.')
}

async function preflightInstallation (config, namespace, dependencies = {}) {
  validateNamespace(config, namespace, dependencies)
  const files = dependencies.files ?? await require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } })
  const { saved } = await inspectInstallation(config, { ...dependencies, files })
  return {
    installationCompatible: true, serviceMode: config.serviceMode,
    runtimeNamespace: config.runtimeNamespace, ownerNamespace: config.ownerNamespace,
    profileMarker: saved ? 'present' : 'absent', markerWouldBeCreated: !saved,
    databaseAuthorityInspected: false, writesPerformed: false
  }
}

function failureResult (error) {
  const trusted = error instanceof ProxyError
  const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code ?? '') ? error.code : 'PREFLIGHT_UNAVAILABLE'
  return {
    installationCompatible: trusted && (code === 'FIXED_SETUP_REQUIRED' ||
      (code === 'INSTALLATION_CONFIGURATION_MISMATCH' && error.installationCheck !== 'files-inventory-unverified'))
      ? false : null,
    error: {
      code, message: trusted ? error.message : 'Preflight could not complete. Check credentials and connectivity; private SDK details are withheld.',
      ...(trusted && error.installationCheck ? { installationCheck: error.installationCheck } : {}),
      ...(trusted && error.mismatchedFields ? { mismatchedFields: error.mismatchedFields } : {}),
      ...(trusted && error.legacyPrefixes ? { legacyPrefixes: error.legacyPrefixes } : {}),
      ...(trusted && error.conflictingRegistryEntries !== undefined
        ? { conflictingRegistryEntries: error.conflictingRegistryEntries } : {}),
      ...(trusted && error.bindingCheck ? { bindingCheck: error.bindingCheck } : {}),
      ...(trusted && error.cleanupFailure ? { cleanupFailure: error.cleanupFailure } : {})
    },
    databaseCompatible: null, databaseAuthorityInspected: false, writesPerformed: false
  }
}

function databaseCompatibility (error) {
  return error instanceof ProxyError && ['DATABASE_BINDING_INVALID', 'DATABASE_CONFIGURATION_INVALID',
    'DATABASE_CUTOVER_REQUIRED', 'DATABASE_RECORD_INVALID', 'TENANT_REGISTRY_INVALID',
    'INSTALLATION_CONFIGURATION_MISMATCH', 'INSTALLATION_SETUP_REQUIRED', 'FIXED_BINDING_MISMATCH'].includes(error.code)
    ? false : null
}

async function preflightDatabase (config, dependencies) {
  const database = { bindingVerified: false, indexesReady: null,
    authorityScope: 'non-pending-registered-connections', tenantCount: null, tenants: [] }
  let inventoryComplete = false
  try {
    if (typeof dependencies.databaseSession !== 'function') {
      throw new ProxyError(503, 'DATABASE_CONFIGURATION_INVALID', 'Database preflight requires private S2S credential defaults deployed on this checker.')
    }
    await dependencies.databaseSession(async client => {
      database.bindingVerified = true
      Object.assign(database, await inspectIndexes(client))
      const registry = dependencies.registry ?? new TenantRegistry(config, dependencies.files, dependencies.fetch)
      const prefix = `${registry.registryPrefix}organizations/`
      const entries = await dependencies.files.list(prefix)
      if (!Array.isArray(entries)) throw new ProxyError(503, 'PREFLIGHT_REGISTRY_INVENTORY_INVALID', 'The complete tenant registry inventory could not be verified.')
      const names = entries.map(entry => typeof entry === 'string' ? entry : entry?.name)
      if (new Set(names).size !== names.length || names.some(name => typeof name !== 'string' ||
          !name.startsWith(prefix) || !/^[a-f0-9]{64}\.json$/.test(name.slice(prefix.length)))) {
        throw new ProxyError(503, 'PREFLIGHT_REGISTRY_INVENTORY_INVALID', 'The complete tenant registry inventory could not be verified.')
      }
      database.tenantCount = names.length
      for (const name of names) {
        const tenant = { registryRecord: name.slice(prefix.length), authorityRequired: true, authorityVerified: null }
        try {
          const current = await registry.read(name, value => registry.validRecord(value, true) &&
            registry.organizationKey(value.organizationId) === name)
          if (!current) throw new ProxyError(409, 'PREFLIGHT_REGISTRY_CHANGED', 'A registered connection changed during inspection; retry the read-only check.')
          const context = current.data
          Object.assign(tenant, { organizationId: context.organizationId, workfrontHost: context.host,
            tenantId: context.tenantId, connectionId: context.connectionId, connectionState: context.state })
          if (fixed(config)) assertFixedBinding(config, context)
          if (context.state === 'pending') {
            tenant.authorityRequired = false
            database.tenants.push(tenant)
            continue
          }
          const claim = await registry.customer(context.customerId)
          if (!claim || !registry.matches(context, claim.data)) {
            throw new ProxyError(503, 'TENANT_REGISTRY_INVALID', 'The registered connection has no matching Workfront customer claim.')
          }
          await withSelectedRepository(config, context, {
            ...dependencies, registry, databaseSession: work => work(client)
          }, () => { tenant.authorityVerified = true })
        } catch (error) {
          tenant.authorityVerified = databaseCompatibility(error)
          tenant.error = failureResult(error).error
        }
        database.tenants.push(tenant)
      }
      inventoryComplete = true
    })
    if (!inventoryComplete) throw new ProxyError(503, 'PREFLIGHT_DATABASE_INSPECTION_INCOMPLETE', 'Database inspection did not complete.')
    const outcomes = database.tenants.filter(tenant => tenant.authorityRequired).map(tenant => tenant.authorityVerified)
    return {
      databaseCompatible: database.indexesReady === false || outcomes.includes(false)
        ? false : outcomes.includes(null) ? null : true,
      databaseAuthorityInspected: inventoryComplete && !outcomes.includes(null), database
    }
  } catch (error) {
    return { databaseCompatible: databaseCompatibility(error), databaseAuthorityInspected: false,
      database: { ...database, error: failureResult(error).error } }
  }
}

function createAction (config, dependencies = {}) {
  return async params => {
    try {
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        throw new ProxyError(400, 'INVALID_INPUT', 'Installation preflight accepts only expectedNamespace; configuration overrides are not allowed.')
      }
      const { clean, databaseSession } = runtimeInputs(params, config, true)
      if (Object.keys(clean).some(key => key !== 'expectedNamespace')) {
        throw new ProxyError(400, 'INVALID_INPUT', 'Installation preflight accepts only expectedNamespace; configuration overrides are not allowed.')
      }
      validateNamespace(config, clean.expectedNamespace, dependencies)
      const files = dependencies.files ?? await require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } })
      const selected = { ...dependencies, files, databaseSession: dependencies.databaseSession ?? databaseSession }
      const installation = await preflightInstallation(config, clean.expectedNamespace, selected)
      return { ...installation, ...await preflightDatabase(config, selected) }
    } catch (error) {
      return failureResult(error)
    }
  }
}

exports.preflightInstallation = preflightInstallation
exports.failureResult = failureResult
exports.createAction = createAction
exports.main = async params => {
  try {
    return await createAction(require('../workfront-proxy/config.json'))(params)
  } catch (error) {
    return failureResult(error)
  }
}
