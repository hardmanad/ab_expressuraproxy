const { ProxyError, serviceMode } = require('../approval-proxy/validation')
const { verifiedSubject } = require('./identity')
const { resolveTenantContext, findTenantConnection, tenantPrincipalVerifier } = require('../tenancy')

const check = (status, code, message) => ({ status, code, message })
const skipped = message => check('notChecked', 'CHECK_NOT_ATTEMPTED', message)

async function diagnoseSignIn (headers, config, services) {
  const mode = serviceMode(config)
  const result = {
    diagnosticOnly: true, serviceMode: mode,
    organizationScope: mode === 'singleTenant' ? 'configuredBackend' : 'tenantMembership',
    adobeIdentity: skipped('Adobe identity has not been checked.'),
    organizationAccess: skipped('Organization authorization requires a verified individual identity.'),
    workfrontAccess: skipped('Workfront is not checked until organization authorization and a trusted destination are established.')
  }
  let subject
  try {
    subject = await (services.verifiedSubject ?? (headers => verifiedSubject(headers, services.fetch)))(headers)
    if (typeof subject !== 'string' || !/^[^\s\u0000-\u001f\u007f]{1,256}$/.test(subject)) {
      throw new ProxyError(503, 'IMS_PRINCIPAL_UNAVAILABLE', 'Adobe individual identity could not be verified.')
    }
    result.adobeIdentity = check('verified', 'ADOBE_IDENTITY_VERIFIED', 'Adobe UserInfo accepted the sign-in token and verified an individual identity.')
  } catch (error) {
    if (!(error instanceof ProxyError)) throw error
    result.adobeIdentity = check(error.status === 401 || error.status === 403 ? 'failed' : 'unverified',
      error.code, 'Adobe individual identity could not be verified. Start a new sign-in or check the identity service and openid scope.')
    return result
  }

  let host
  if (mode === 'singleTenant') {
    if (headers['x-gw-ims-org-id'] !== config.imsOrg) {
      result.organizationAccess = check('unverified', 'ORGANIZATION_NOT_CONFIGURED',
        'This backend targets another configured organization. This result does not determine membership in your own organization.')
      return result
    }
    try {
      await services.validateIMS(headers)
      result.organizationAccess = check('verified', 'CONFIGURED_BACKEND_AUTHORIZED',
        'The configured backend authorized this sign-in for its own organization. This is not external-organization discovery.')
      host = config.host
    } catch (error) {
      if (!(error instanceof ProxyError)) throw error
      result.organizationAccess = check(error.status === 401 || error.status === 403 ? 'failed' : 'unverified',
        error.code, 'The configured backend could not authorize this sign-in. Check its organization, approved scopes and validator availability.')
      return result
    }
  } else {
    const verifyTenantPrincipal = tenantPrincipalVerifier(config, services)
    if (typeof verifyTenantPrincipal !== 'function') {
      result.organizationAccess = check('unverified', 'TENANT_SERVICES_UNAVAILABLE',
        'External-organization membership verification is not configured. Successful Adobe sign-in alone does not establish membership.')
      return result
    }
    let membershipVerified = false
    try {
      const context = await resolveTenantContext(headers, config, {
        ...services,
        verifyTenantPrincipal: async headers => {
          const principal = await verifyTenantPrincipal(headers)
          if (principal?.subject !== subject) {
            throw new ProxyError(403, 'IMS_IDENTITY_MISMATCH', 'The tenant verifier returned a different individual identity.')
          }
          return principal
        },
        findActiveConnection: async organizationId => {
          membershipVerified = true
          return findTenantConnection(organizationId, config, services)
        }
      })
      host = context.host
    } catch (error) {
      if (!(error instanceof ProxyError)) throw error
      if (!membershipVerified) {
        result.organizationAccess = check(error.status === 401 || error.status === 403 ? 'failed' : 'unverified',
          error.code, 'The selected organization could not be authorized for this verified individual.')
        return result
      }
      result.workfrontAccess = check('notChecked', error.code,
        'Organization membership was verified, but a trusted active Workfront connection could not be resolved. No Workfront request was made.')
    }
    result.organizationAccess = check('verified', 'TENANT_MEMBERSHIP_VERIFIED',
      'The tenant verifier established individual membership in the selected organization.')
    if (!host) return result
  }

  result.workfrontHost = host
  try {
    await services.readWorkfront(host)
    result.workfrontAccess = check('verified', 'WORKFRONT_READ_VERIFIED',
      'A read-only project query succeeded for this Workfront instance. Administrator, approval and subscription permissions were not tested.')
  } catch (error) {
    if (!(error instanceof ProxyError)) throw error
    result.workfrontAccess = check('failed', error.code,
      'The read-only Workfront query failed. This does not undo successful Adobe sign-in or establish administrator access.')
  }
  return result
}

module.exports = { diagnoseSignIn }
