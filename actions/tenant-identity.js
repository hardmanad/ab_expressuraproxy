const { ProxyError } = require('./approval-proxy/validation')
const { readBody } = require('./approval-proxy/transport')
const { verifiedSubject } = require('./workfront-proxy/identity')
const { ORGANIZATION } = require('./tenant-registry')
const { time } = require('./timing')

const IMS = 'https://ims-na1.adobelogin.com'
const OAUTH_ERRORS = new Set(['invalid_token', 'invalid_scope', 'insufficient_scope', 'invalid_client', 'access_denied'])

async function imsJson (path, authorization, options = {}, limit = 64 * 1024) {
  const discovering = path === '/ims/organizations/v6'
  const stage = discovering ? 'organization discovery' : 'token validation'
  const code = discovering ? 'IMS_ORGANIZATIONS' : 'IMS_TOKEN_VALIDATION'
  let upstreamStatus
  try {
    const response = await (options.fetch ?? globalThis.fetch)(IMS + path, {
      method: options.body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: authorization, Accept: 'application/json',
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' })
      },
      ...(options.body === undefined ? {} : { body: options.body }),
      signal: AbortSignal.timeout(5000), redirect: 'manual', credentials: 'omit'
    })
    upstreamStatus = response.status
    if (response.status !== 200) {
      let oauthError
      if (/^application\/(?:json|[a-z0-9.+-]+\+json)(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
        try {
          const problem = JSON.parse(await readBody(response, 4096))
          if (OAUTH_ERRORS.has(problem?.error)) oauthError = problem.error
        } catch (error) {
          if (!(error instanceof SyntaxError) && !(error instanceof ProxyError)) throw error
          throw new ProxyError(503, `${code}_RESPONSE_INVALID`,
            `Adobe IMS ${stage} returned HTTP ${response.status} with an unreadable error response. No membership was granted.`,
            { upstreamStatus })
        }
      } else {
        await response.body?.cancel()
      }
      const detail = `Adobe IMS ${stage} returned HTTP ${response.status}${oauthError ? ` (${oauthError})` : ''}.`
      if (response.status === 401 || oauthError === 'invalid_token') {
        throw new ProxyError(401, 'IMS_TOKEN_INVALID', `${detail} Start a fresh sign-in.`, { upstreamStatus })
      }
      if (discovering && (response.status === 403 || ['invalid_scope', 'insufficient_scope', 'access_denied'].includes(oauthError))) {
        throw new ProxyError(403, 'IMS_ORGANIZATIONS_FORBIDDEN',
          `${detail} Confirm OAuth application approval and the scopes required by the organizations API.`, { upstreamStatus })
      }
      throw new ProxyError(503, `${code}_UNAVAILABLE`,
        `${detail} No membership was granted. Confirm the supported IMS API and OAuth registration.`, { upstreamStatus })
    }
    if (!/^application\/(?:json|[a-z0-9.+-]+\+json)(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel()
      throw new ProxyError(503, `${code}_RESPONSE_INVALID`, `Adobe IMS ${stage} did not return JSON.`, { upstreamStatus })
    }
    return JSON.parse(await readBody(response, limit))
  } catch (error) {
    if (error instanceof ProxyError) throw error
    if (error instanceof SyntaxError || error instanceof TypeError ||
        ['AbortError', 'TimeoutError'].includes(error?.name) || ['ECONNRESET', 'ETIMEDOUT'].includes(error?.code)) {
      throw new ProxyError(503, `${code}_UNAVAILABLE`,
        `Adobe IMS ${stage} failed${upstreamStatus === undefined ? ' before an HTTP response was received' : ` while reading HTTP ${upstreamStatus}`}. No membership was granted.`,
        { upstreamStatus })
    }
    throw error
  }
}

function createIndividualPrincipalVerifier (config, fetch = globalThis.fetch) {
  const clientIds = config.tenantIdentity?.clientIds
  if (!Array.isArray(clientIds) || clientIds.length < 1 || clientIds.length > 2 ||
      clientIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id))) {
    return undefined
  }
  const allowedClients = new Set(clientIds)
  return async headers => {
    const authorization = headers.authorization
    if (typeof authorization !== 'string' || !/^Bearer [A-Za-z0-9._~+/-]+={0,2}$/i.test(authorization) || authorization.length > 8192) {
      throw new ProxyError(401, 'IMS_TOKEN_INVALID', 'An Adobe individual sign-in token is required.')
    }
    let hints
    try {
      const parts = authorization.replace(/^Bearer /i, '').split('.')
      if (parts.length !== 3) throw new SyntaxError()
      hints = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      throw new ProxyError(401, 'IMS_TOKEN_INVALID', 'Adobe sign-in did not return a supported IMS token.')
    }
    if (!hints || typeof hints !== 'object' || Array.isArray(hints) ||
        typeof hints.client_id !== 'string' || !allowedClients.has(hints.client_id)) {
      throw new ProxyError(403, 'IMS_CLIENT_NOT_ALLOWED', 'Use this deployment\'s Adobe OAuth sign-in credentials.')
    }
    if (typeof hints.type !== 'string' || !/^[a-z_ ]{1,32}$/i.test(hints.type)) {
      throw new ProxyError(401, 'IMS_TOKEN_INVALID', 'Adobe sign-in returned an unsupported token type.')
    }
    // Decoded fields only route validation. IMS must authenticate the same token and configured client.
    const validation = await time('identity.ims-token', () => imsJson('/ims/validate_token/v1', authorization, {
      fetch, body: new URLSearchParams({ type: hints.type, client_id: hints.client_id }).toString()
    }))
    if (validation?.valid !== true) {
      throw new ProxyError(401, 'IMS_TOKEN_INVALID', 'Adobe could not validate the sign-in token for this OAuth client.')
    }
    if (typeof hints.scope !== 'string' || !hints.scope.split(/[,\s]+/).includes('openid')) {
      throw new ProxyError(401, 'IMS_OPENID_REQUIRED', 'Individual Adobe sign-in requires the approved openid scope.')
    }
    const subject = await time('identity.ims-userinfo', () => verifiedSubject(headers, fetch, hints.client_id))
    return Object.freeze({ subject })
  }
}

function createTenantPrincipalVerifier (config, fetch = globalThis.fetch) {
  const verifyIndividual = createIndividualPrincipalVerifier(config, fetch)
  if (!verifyIndividual) return undefined
  return async headers => {
    const { subject } = await verifyIndividual(headers)
    const authorization = headers.authorization
    const organizations = await imsJson('/ims/organizations/v6', authorization, { fetch }, 512 * 1024)
    if (!organizations || !Array.isArray(organizations.orgs) || organizations.orgs.length > 1000 ||
        organizations.orgs.some(org => !org || typeof org !== 'object' || Array.isArray(org) ||
          typeof org.orgRef !== 'string' || !ORGANIZATION.test(org.orgRef))) {
      throw new ProxyError(503, 'IMS_ORGANIZATIONS_RESPONSE_INVALID',
        'Adobe organization discovery did not return the expected orgs/organization-reference contract. No membership was granted; confirm the live API contract.')
    }
    return Object.freeze({
      subject,
      organizationIds: Object.freeze([...new Set(organizations.orgs.map(org => org.orgRef))])
    })
  }
}

module.exports = { createTenantPrincipalVerifier, createIndividualPrincipalVerifier }
