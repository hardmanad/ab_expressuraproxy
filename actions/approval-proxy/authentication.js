const { ProxyError } = require('./validation')
const { readBody } = require('./transport')

async function validateInvocation (headers, fetch = globalThis.fetch, environment = process.env) {
  if (!environment.__OW_API_KEY || !environment.__OW_API_HOST) {
    throw new ProxyError(500, 'CONFIGURATION_ERROR', 'Runtime API credentials are required to invoke the Adobe IMS validator.')
  }
  let url
  try {
    url = new URL('/api/v1/namespaces/adobeio/actions/shared-validators-v1/headless-v2?blocking=true', environment.__OW_API_HOST)
    if (url.protocol !== 'https:') throw new Error('Invalid protocol')
  } catch {
    throw new ProxyError(500, 'CONFIGURATION_ERROR', 'Runtime must provide a valid HTTPS API host.')
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(environment.__OW_API_KEY).toString('base64')}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({
        __ow_method: 'post',
        __ow_headers: {
          authorization: headers.authorization,
          'x-gw-ims-org-id': headers['x-gw-ims-org-id']
        }
      }),
      signal: controller.signal,
      redirect: 'manual',
      credentials: 'omit'
    })
    let activation
    try {
      activation = JSON.parse(await readBody(response, 64 * 1024))
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      throw new ProxyError(503, 'INVOCATION_AUTH_UNAVAILABLE', 'Adobe invocation authentication returned an invalid response.', { retryable: true })
    }
    const result = activation?.response?.result
    const status = result?.error?.statusCode ?? result?.statusCode
    if (status === 401 || status === 403) {
      throw new ProxyError(status, status === 401 ? 'INVOCATION_AUTH_FAILED' : 'INVOCATION_PERMISSION_DENIED',
        status === 401 ? 'Adobe IMS rejected the invocation token.' : 'Adobe denied invocation access for this organization.')
    }
    if (response.status !== 200 || activation?.response?.success !== true ||
        !result || typeof result !== 'object' || Array.isArray(result) || Object.hasOwn(result, 'error') ||
        result.__ow_headers?.authorization !== headers.authorization ||
        result.__ow_headers?.['x-gw-ims-org-id'] !== headers['x-gw-ims-org-id']) {
      throw new ProxyError(503, 'INVOCATION_AUTH_UNAVAILABLE', 'Adobe invocation authentication could not be confirmed.', { retryable: true })
    }
  } catch (error) {
    if (error instanceof ProxyError && error.code !== 'UPSTREAM_RESPONSE_INVALID') throw error
    throw new ProxyError(503, 'INVOCATION_AUTH_UNAVAILABLE', 'Adobe invocation authentication could not be reached.', { retryable: true })
  } finally {
    clearTimeout(timer)
  }
}

module.exports = { validateInvocation }
