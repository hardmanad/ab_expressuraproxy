const { ProxyError } = require('../approval-proxy/validation')
const { validateDatabaseConfiguration } = require('./configuration')
const { time } = require('../timing')

const unavailable = () => new ProxyError(503, 'DATABASE_UNAVAILABLE',
  'The publisher database could not be verified. No fallback is permitted after cutover.')
const invalid = bindingCheck => new ProxyError(503, 'DATABASE_BINDING_INVALID',
  'The database credentials do not match the configured publisher Runtime workspace.', { bindingCheck })

async function withDatabase (config, trustedInputs, work, dependencies = {}) {
  const signal = dependencies.signal
  signal?.throwIfAborted()
  validateDatabaseConfiguration(config)
  const runtime = dependencies.runtime ?? process.env
  if (runtime.__OW_NAMESPACE !== config.namespace) throw invalid('runtime.namespace')
  if (!runtime.__OW_ACTIVATION_ID) throw invalid('runtime.activation')
  if (runtime.AIO_DEV) throw invalid('runtime.local-development')
  if (runtime.AIO_DB_ENDPOINT) throw invalid('runtime.endpoint-override')
  if (runtime.AIO_DB_ENVIRONMENT && runtime.AIO_DB_ENVIRONMENT !== 'prod') throw invalid('runtime.environment')
  if (!trustedInputs || typeof trustedInputs !== 'object') throw invalid('credentials.missing')
  // Only Runtime-injected credentials or private final deployment inputs supply this object.
  const scopes = typeof trustedInputs.ADOBE_S2S_SCOPES === 'string'
    ? trustedInputs.ADOBE_S2S_SCOPES.split(/[,\s]+/).filter(Boolean).sort() : []
  if (typeof trustedInputs.ADOBE_S2S_CLIENT_ID !== 'string' ||
      require('node:crypto').createHash('sha256').update(trustedInputs.ADOBE_S2S_CLIENT_ID).digest('hex') !== config.clientIdDigest) {
    throw invalid('credentials.client')
  }
  if (trustedInputs.IMS_ORG_ID !== config.organizationId) throw invalid('credentials.organization')
  if (typeof trustedInputs.ADOBE_S2S_CLIENT_SECRET !== 'string' || !trustedInputs.ADOBE_S2S_CLIENT_SECRET.trim()) {
    throw invalid('credentials.secret')
  }
  if (JSON.stringify(scopes) !== JSON.stringify([...config.scopes].sort())) throw invalid('credentials.scopes')
  let client
  let result
  let primary
  try {
    const generateAccessToken = dependencies.generateAccessToken ?? require('@adobe/aio-lib-core-auth').generateAccessToken
    const token = await time('database.token', () => generateAccessToken({
      clientId: trustedInputs.ADOBE_S2S_CLIENT_ID, clientSecret: trustedInputs.ADOBE_S2S_CLIENT_SECRET,
      orgId: config.organizationId, scopes: [...config.scopes]
    }, 'prod'))
    signal?.throwIfAborted()
    if (typeof token?.access_token !== 'string' || !token.access_token) throw unavailable()
    // Load lazily: aio-lib-db itself loads dotenv/config when imported.
    const lib = dependencies.libDb ?? require('@adobe/aio-lib-db')
    const db = await time('database.init',
      () => lib.init({ token: token.access_token, region: config.region, ow: { namespace: config.namespace } }))
    signal?.throwIfAborted()
    if (db.region !== config.region) throw invalid('database.region')
    if (db.runtimeNamespace !== config.namespace) throw invalid('database.namespace')
    client = await time('database.connect', () => db.connect())
    signal?.throwIfAborted()
    result = await time('database.work', () => work(client))
  } catch (error) {
    primary = error instanceof ProxyError ? error : unavailable()
  } finally {
    if (client) {
      try { await time('database.close', () => client.close()) } catch {
        const cleanup = new ProxyError(503, 'DATABASE_CLOSE_UNCONFIRMED',
          'Database connection cleanup could not be confirmed; do not replay completed writes.')
        if (primary) {
          primary.cleanupFailure = { code: cleanup.code, message: cleanup.message }
          primary.message += ' Database connection cleanup was also unconfirmed.'
        }
        else primary = cleanup
      }
    }
  }
  if (primary) throw primary
  return result
}

module.exports = { withDatabase }
