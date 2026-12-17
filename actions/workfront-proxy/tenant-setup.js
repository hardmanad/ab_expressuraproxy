const { ProxyError } = require('./validation')
const { createIndividualPrincipalVerifier } = require('../tenant-identity')
const { ORGANIZATION, connectionIsValid } = require('../tenant-registry')
const { resolveTenantContext, findTenantConnection } = require('../tenancy')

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
  const { subject } = await verify(headers)
  const customers = await setupRead('current-customer lookup', () => services.readCurrentCustomer(host))
  if (!Array.isArray(customers) || customers.length !== 1 || !record(customers[0]) ||
      !validId(customers[0].ID) || typeof customers[0].imsOrgID !== 'string' ||
      !ORGANIZATION.test(customers[0].imsOrgID)) throw invalid()
  const currentCustomer = customers[0]
  const organizationId = currentCustomer.imsOrgID
  const session = await setupRead('authenticated-session lookup', () => services.readWorkfrontSession(host))
  if (!record(session) || !validId(session.userID) || !validId(session.customerID) ||
      typeof session.isAdmin !== 'boolean') throw invalid()
  if (session.customerID !== currentCustomer.ID) {
    throw new ProxyError(403, 'WORKFRONT_CUSTOMER_MISMATCH', 'The signed-in Workfront user does not belong to this instance customer.')
  }
  if (requireAdmin && !session.isAdmin) {
    throw new ProxyError(403, 'WORKFRONT_ADMIN_REQUIRED', 'A Workfront system administrator must perform organization setup.')
  }
  return { subject, organizationId, customerId: currentCustomer.ID.toLowerCase(), host }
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
  if (!requireIdentity && Object.hasOwn(dependencies, 'verifyTenantPrincipal')) {
    return resolveTenantContext(headers, config, dependencies)
  }
  let connection
  const context = await resolveTenantContext(headers, config, {
    verifyTenantPrincipal: async () => {
      await identity.verifyIndividual()
      const organizationId = headers['x-gw-ims-org-id']
      connection = await findTenantConnection(organizationId, config, dependencies)
      assertRegisteredBinding(connection, {
        organizationId, customerId: connection?.customerId, host: connection?.host
      })
      const binding = await verifyWorkfrontIdentity(headers, connection.host, config, identity)
      assertRegisteredBinding(connection, binding)
      return { subject: binding.subject, organizationIds: [binding.organizationId] }
    },
    findActiveConnection: async () => connection
  })
  return requireIdentity ? Object.freeze({ ...context, connection }) : context
}

module.exports = { checkTenantSetup, verifyWorkfrontIdentity, assertRegisteredBinding, resolveWorkfrontTenant }
