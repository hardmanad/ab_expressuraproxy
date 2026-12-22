const { ProxyError } = require('./validation')
const { createIndividualPrincipalVerifier } = require('../tenant-identity')
const { ORGANIZATION, connectionIsValid, createTenantRegistry } = require('../tenant-registry')
const { TenantSubscriptionStore, provisionSubscriptions } = require('../tenant-subscriptions')
const { resolveTenantContext, findTenantConnection } = require('../tenancy')
const { time } = require('../timing')

const ID = /^[a-fA-F0-9]{32}$/
const validId = value => typeof value === 'string' && ID.test(value)
const invalid = () => new ProxyError(502, 'WORKFRONT_SETUP_RESPONSE_INVALID', 'Workfront did not return a consistent authenticated session and customer binding.')
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

async function setupRead (stage, read) {
  try {
    return await read()
  } catch (error) {
    if (!(error instanceof ProxyError)) throw error
    const status = error.upstreamStatus === undefined ? '' : ` (HTTP ${error.upstreamStatus})`
    throw new ProxyError(error.status, error.code, `Workfront setup failed during ${stage}${status}. ${error.message}`, {
      upstreamStatus: error.upstreamStatus,
      retryAfterSeconds: error.retryAfterSeconds,
      reconciliationRequired: error.reconciliationRequired,
      setupStage: stage
    })
  }
}

async function verifyWorkfrontIdentity (headers, host, config, services, requireAdmin = false) {
  const verify = services.verifyIndividual ?? createIndividualPrincipalVerifier(config, services.fetch)
  if (!verify) {
    throw new ProxyError(503, 'TENANT_SERVICES_UNAVAILABLE', 'Individual Adobe identity verification is not configured.')
  }
  const { subject } = await time('identity.individual', () => verify(headers))
  // Drain both reads while retaining customer-first validation and error ordering.
  const [customerRead, sessionRead] = await Promise.allSettled([
    time('identity.workfront-customer',
      () => setupRead('current-customer lookup', () => services.readCurrentCustomer(host))),
    time('identity.workfront-session',
      () => setupRead('authenticated-session lookup', () => services.readWorkfrontSession(host)))
  ])
  if (customerRead.status === 'rejected') throw customerRead.reason
  const customers = customerRead.value
  if (!Array.isArray(customers) || customers.length !== 1 || !record(customers[0]) ||
      !validId(customers[0].ID) || typeof customers[0].imsOrgID !== 'string' ||
      !ORGANIZATION.test(customers[0].imsOrgID)) throw invalid()
  const currentCustomer = customers[0]
  const organizationId = currentCustomer.imsOrgID
  if (sessionRead.status === 'rejected') throw sessionRead.reason
  const session = sessionRead.value
  if (!record(session) || !validId(session.userID) || !validId(session.customerID) ||
      typeof session.isAdmin !== 'boolean') throw invalid()
  if (session.customerID !== currentCustomer.ID) {
    throw new ProxyError(403, 'WORKFRONT_CUSTOMER_MISMATCH', 'The signed-in Workfront user does not belong to this instance customer.')
  }
  if (requireAdmin && !session.isAdmin) {
    throw new ProxyError(403, 'WORKFRONT_ADMIN_REQUIRED', 'A Workfront system administrator must perform organization setup.')
  }
  return { subject, organizationId, customerId: currentCustomer.ID.toLowerCase(), host, isAdmin: session.isAdmin }
}

async function checkTenantSetup (headers, host, config, services) {
  const { organizationId, customerId } = await verifyWorkfrontIdentity(headers, host, config, services, true)
  return {
    verificationOnly: true, serviceMode: 'multiTenant', organizationId, workfrontHost: host,
    customerId, workfrontAccess: 'verified', administratorAccess: 'verified', customerBinding: 'verified',
    connectionActivated: false, submissionAllowed: false, deliveryStatus: 'unverified'
  }
}

function assertRegisteredBinding (connection, binding) {
  if (!connection) {
    if (binding.isAdmin === false) {
      throw new ProxyError(403, 'TENANT_SETUP_ADMIN_REQUIRED', 'Your organization is not connected. Contact a Workfront system administrator to connect it.')
    }
    throw new ProxyError(409, 'TENANT_NOT_CONFIGURED', 'A Workfront system administrator must register this instance first.')
  }
  if (!connectionIsValid(connection, binding.organizationId) || connection.state !== 'active') {
    throw new ProxyError(503, 'TENANT_CONNECTION_INVALID', 'An active registered Workfront connection could not be established.')
  }
  if (connection.customerId !== binding.customerId || connection.host !== binding.host) {
    throw new ProxyError(403, 'TENANT_CONNECTION_MISMATCH', 'This Workfront instance does not match the registered customer connection.')
  }
  return connection
}

async function resolveWorkfrontTenant (headers, config, dependencies, identity, requireIdentity = false) {
  if (require('../service-profile').fixed(config)) {
    await require('../fixed-installation').assertInstallation(config, dependencies)
    require('../tenancy').tenantToken(headers)
  }
  if (!requireIdentity && Object.hasOwn(dependencies, 'verifyTenantPrincipal')) {
    const context = await resolveTenantContext(headers, config, dependencies)
    if (require('../service-profile').fixed(config)) {
      require('../service-profile').assertFixedBinding(config, context)
      await require('../fixed-installation').assertInstallation(config, dependencies, { connection: context })
      await require('../database/routing').withSelectedRepository(config, context, dependencies, () => {})
    }
    return context
  }
  let connection
  const context = await resolveTenantContext(headers, config, {
    verifyTenantPrincipal: async () => {
      await time('identity.individual', () => identity.verifyIndividual())
      const organizationId = headers['x-gw-ims-org-id']
      connection = await time('tenant.connection', () => findTenantConnection(organizationId, config, dependencies))
      assertRegisteredBinding(connection, {
        organizationId, customerId: connection?.customerId, host: connection?.host
      })
      const binding = await verifyWorkfrontIdentity(headers, connection.host, config, identity)
      assertRegisteredBinding(connection, binding)
      return { subject: binding.subject, organizationIds: [binding.organizationId] }
    },
    findActiveConnection: async () => connection
  })
  if (require('../service-profile').fixed(config)) {
    require('../service-profile').assertFixedBinding(config, context)
    await require('../fixed-installation').assertInstallation(config, dependencies, { connection: context })
    await require('../database/routing').withSelectedRepository(config, context, dependencies, () => {})
  }
  return requireIdentity ? Object.freeze({ ...context, connection }) : context
}

async function registerWorkfrontConnection (config, binding, dependencies) {
  const registry = dependencies.tenantRegistry ?? await createTenantRegistry(config, {
    files: dependencies.registryFiles, fetch: dependencies.registryFetch
  })
  const reserved = await registry.beginConnection({
    organizationId: binding.organizationId, customerId: binding.customerId, host: binding.host
  })
  if (reserved.state === 'pending') {
    await (dependencies.initializeDatabaseEnrollment ?? require('../database/enrollment').initializeDatabaseEnrollment)(
      config, reserved, { ...dependencies, registry })
  }
  return registry.activateConnection(binding.organizationId, reserved.connectionId)
}

async function provisionWorkfrontConnection (config, connection, sessionId, key, dependencies, mode = 'provision') {
  const files = dependencies.subscriptionStore ? undefined : dependencies.subscriptionFiles ?? dependencies.files ?? dependencies.registryFiles ??
    await require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } })
  const store = dependencies.subscriptionStore ?? new TenantSubscriptionStore(config, files,
    dependencies.subscriptionFetch ?? dependencies.storageFetch ?? dependencies.registryFetch)
  return (dependencies.provisionSubscriptions ?? provisionSubscriptions)(config, connection, sessionId, {
    store, key, fetch: dependencies.fetch ?? globalThis.fetch
  }, mode)
}

module.exports = {
  checkTenantSetup, verifyWorkfrontIdentity, assertRegisteredBinding, resolveWorkfrontTenant,
  registerWorkfrontConnection, provisionWorkfrontConnection
}
