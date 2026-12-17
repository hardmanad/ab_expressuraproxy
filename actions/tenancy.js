const { createHash } = require('node:crypto')
const { ProxyError, serviceMode } = require('./approval-proxy/validation')
const { createTenantRegistry, connectionIsValid, ORGANIZATION } = require('./tenant-registry')
const { createTenantPrincipalVerifier } = require('./tenant-identity')

const BLOCKED_MESSAGE = 'Multi-tenant submissions require a verified tenant connection, confirmed registration of both deletion subscriptions, and tenant-scoped data services. Setup is not ready.'

async function findTenantConnection (organizationId, config, services) {
  return typeof services.findActiveConnection === 'function'
    ? services.findActiveConnection(organizationId)
    : (await createTenantRegistry(config, { files: services.registryFiles, fetch: services.registryFetch })).findActiveConnection(organizationId)
}

function tenantPrincipalVerifier (config, services = {}) {
  return Object.hasOwn(services, 'verifyTenantPrincipal')
    ? services.verifyTenantPrincipal : createTenantPrincipalVerifier(config, services.fetch)
}

async function verifiedTenantPrincipal (headers, config, services = {}) {
  const verify = tenantPrincipalVerifier(config, services)
  if (typeof verify !== 'function') {
    throw new ProxyError(503, 'TENANT_SERVICES_UNAVAILABLE', 'Verified individual identity and organization membership services are not configured.')
  }
  // These adapters are server-owned. An echoed header or decoded token is not membership evidence.
  const principal = await verify(headers)
  if (typeof principal?.subject !== 'string' || !/^[^\s\u0000-\u001f\u007f]{1,256}$/.test(principal.subject) ||
      !Array.isArray(principal.organizationIds) || principal.organizationIds.length > 1000 ||
      principal.organizationIds.some(id => typeof id !== 'string' || !ORGANIZATION.test(id))) {
    throw new ProxyError(503, 'TENANT_PRINCIPAL_UNAVAILABLE', 'Verified individual identity and organization membership could not be established.')
  }
  return principal
}

async function resolveTenantPrincipal (headers, config, services = {}) {
  const organizationId = headers['x-gw-ims-org-id']
  if (typeof organizationId !== 'string' || !ORGANIZATION.test(organizationId)) {
    throw new ProxyError(401, 'INVOCATION_AUTH_REQUIRED', 'Select an Adobe IMS organization for this request.')
  }
  const principal = await verifiedTenantPrincipal(headers, config, services)
  if (!principal.organizationIds.includes(organizationId)) {
    throw new ProxyError(403, 'TENANT_PERMISSION_DENIED', 'The signed-in user is not authorized for the selected organization.')
  }
  return principal
}

async function resolveTenantContext (headers, config, services = {}) {
  const principal = await resolveTenantPrincipal(headers, config, services)
  const organizationId = headers['x-gw-ims-org-id']
  const connection = await findTenantConnection(organizationId, config, services)
  if (connection === null) {
    throw new ProxyError(409, 'TENANT_NOT_CONFIGURED', 'A Workfront administrator must connect this organization.')
  }
  if (!connectionIsValid(connection, organizationId) || connection.state !== 'active') {
    throw new ProxyError(503, 'TENANT_CONNECTION_INVALID', 'An active, verified Workfront connection could not be established.')
  }
  if (typeof config.ownerNamespace !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(config.ownerNamespace)) {
    throw new ProxyError(500, 'CONFIGURATION_ERROR', 'A stable service ownership namespace is required.')
  }
  const owner = createHash('sha256').update(JSON.stringify([
    2, config.ownerNamespace, connection.tenantId, connection.connectionId, organizationId, principal.subject
  ])).digest('hex')
  return Object.freeze({
    tenantId: connection.tenantId, connectionId: connection.connectionId,
    organizationId, customerId: connection.customerId, host: connection.host, owner
  })
}

function tenantDescriptor (context) {
  return {
    tenantId: context.tenantId, connectionId: context.connectionId,
    imsOrgId: context.organizationId, workfrontHost: context.host,
    submission: { allowed: false, code: 'TENANT_SUBMISSION_NOT_READY', message: BLOCKED_MESSAGE, deliveryStatus: 'unverified' }
  }
}

function tenantToken (headers) {
  const token = headers['x-workfront-access-token']
  if (typeof token !== 'string' || token !== headers.authorization?.replace(/^Bearer /i, '')) {
    throw new ProxyError(403, 'WORKFRONT_IDENTITY_MISMATCH', 'Multi-tenant requests must use the signed-in individual IMS grant for Workfront access.')
  }
  return token
}

function assertTenantOperation (input, kind) {
  if (kind === 'approval' && ['listTemplates', 'getTemplate', 'getApproval'].includes(input.operation)) return
  if (kind === 'workfront' && input.operation === 'apiRequest' && input.method === 'GET') {
    const [resource, id] = input.segments
    const allowed = input.tokenType === 'Bearer' && input.segments.length === 2 &&
      ((['proj', 'project'].includes(resource.toLowerCase()) && id.toLowerCase() === 'search') ||
       (['docu', 'document', 'docv', 'documentversion'].includes(resource.toLowerCase()) && /^[A-Za-z0-9_-]+$/.test(id))) &&
      ![...input.url.searchParams.keys()].some(key => key.toLowerCase() === 'action')
    if (!allowed) {
      throw new ProxyError(403, 'TENANT_OPERATION_NOT_ALLOWED', 'Only individual OAuth project searches and document/version reads are enabled in this service profile.')
    }
    return
  }
  if (kind === 'workfront' && ['getUploadStatus', 'getDeletionStatus', 'getVersionContext', 'getVersionGroups'].includes(input.operation)) {
    throw new ProxyError(503, 'TENANT_STORAGE_UNAVAILABLE', 'Tenant-scoped upload, version and deletion stores are not configured. Keep existing submission links.')
  }
  throw new ProxyError(409, 'TENANT_SUBMISSION_NOT_READY', BLOCKED_MESSAGE)
}

function requireSingleTenant (config, code, message) {
  if (serviceMode(config) === 'multiTenant') throw new ProxyError(503, code, message)
}

module.exports = {
  resolveTenantContext, resolveTenantPrincipal, verifiedTenantPrincipal, tenantPrincipalVerifier,
  findTenantConnection, tenantDescriptor, tenantToken, assertTenantOperation, requireSingleTenant
}
