const { createHash } = require('node:crypto')
const { readBody } = require('../approval-proxy/transport')
const { ProxyError, validateIdentityConfig } = require('./validation')

async function verifiedSubject (headers, fetch = globalThis.fetch, clientId) {
  try {
    const url = new URL('https://ims-na1.adobelogin.com/ims/userinfo/v2')
    if (clientId !== undefined) url.searchParams.set('client_id', clientId)
    const response = await fetch(url.toString(), {
      headers: { Authorization: headers.authorization, Accept: 'application/json' },
      signal: AbortSignal.timeout(5000), redirect: 'manual', credentials: 'omit'
    })
    if (response.status !== 200) {
      await response.body?.cancel()
      throw new ProxyError(response.status === 401 ? 401 : 503, 'IMS_PRINCIPAL_UNAVAILABLE',
        'Adobe could not verify an individual identity. The invocation token must include openid scope.')
    }
    const identity = JSON.parse(await readBody(response, 64 * 1024))
    if (typeof identity.sub !== 'string' || !/^[^\s\u0000-\u001f\u007f]{1,256}$/.test(identity.sub)) {
      throw new ProxyError(503, 'IMS_PRINCIPAL_UNAVAILABLE', 'Adobe did not return a verified individual subject.')
    }
    return identity.sub
  } catch (error) {
    if (error instanceof ProxyError) throw error
    throw new ProxyError(503, 'IMS_PRINCIPAL_UNAVAILABLE', 'Adobe individual identity verification failed.')
  }
}

async function verifiedOwner (headers, config, fetch = globalThis.fetch) {
  validateIdentityConfig(config)
  const subject = await verifiedSubject(headers, fetch)
  return createHash('sha256').update(config.ownerNamespace + '\0' + headers['x-gw-ims-org-id'] + '\0' + subject).digest('hex')
}

module.exports = { verifiedOwner, verifiedSubject }
