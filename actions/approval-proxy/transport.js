const { ProxyError, MAX_RESPONSE_BYTES } = require('./validation')

async function readBody (response, maxBytes = MAX_RESPONSE_BYTES) {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel()
        throw new ProxyError(502, 'UPSTREAM_RESPONSE_INVALID', 'The service response exceeded the proxy size limit.',
          { upstreamStatus: response.status, retryable: true })
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

module.exports = { readBody }
