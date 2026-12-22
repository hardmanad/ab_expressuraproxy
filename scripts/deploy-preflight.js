const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { parseArgs, parseEnv } = require('node:util')
const { spawnSync } = require('node:child_process')
const { prepareConfiguration } = require('./configure-action')
const { identity } = require('../actions/fixed-installation')

const EXECUTION_ERRORS = ['ENOENT', 'EACCES', 'ETIMEDOUT', 'ENOBUFS', 'ENOMEM']

function fail (code, details = {}) {
  throw Object.assign(new Error(code), { code, ...details })
}

function deployPreflight (environment, namespace, dependencies = {}) {
  if (typeof namespace !== 'string' || !/^[a-z0-9-]{1,63}$/.test(namespace)) fail('PREFLIGHT_NAMESPACE_REQUIRED')
  if (environment.AIO_runtime_namespace !== namespace) fail('PREFLIGHT_NAMESPACE_MISMATCH')
  const proposed = prepareConfiguration(environment)['workfront-proxy']
  const config = dependencies.config ?? require('../actions/workfront-proxy/config.json')
  if (config.runtimeNamespace !== namespace || JSON.stringify(identity(config)) !== JSON.stringify(identity(proposed)) ||
      JSON.stringify(config.database) !== JSON.stringify(proposed.database)) fail('PREFLIGHT_BUILD_CONFIGURATION_MISMATCH')
  const root = path.resolve(__dirname, '..')
  const options = {
    cwd: root, encoding: 'utf8', timeout: 120000, maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, AIO_RUNTIME_NAMESPACE: namespace }
  }
  const run = (args, failureCode, responseCode) => {
    const result = (dependencies.spawnSync ?? spawnSync)('aio', args, options)
    if (result.error || result.status !== 0) fail(failureCode, {
      exitStatus: Number.isInteger(result.status) ? result.status : undefined,
      executionError: EXECUTION_ERRORS.includes(result.error?.code) ? result.error.code : undefined
    })
    try {
      return JSON.parse(result.stdout)
    } catch (error) {
      if (error instanceof SyntaxError) fail(responseCode)
      throw error
    }
  }
  const namespaces = run(['runtime', 'namespace', 'list', '--json'],
    'PREFLIGHT_NAMESPACE_LOOKUP_FAILED', 'PREFLIGHT_NAMESPACE_RESPONSE_INVALID')
  if (!Array.isArray(namespaces) || namespaces.length !== 1 || namespaces[0] !== namespace) fail('PREFLIGHT_DEPLOY_NAMESPACE_MISMATCH')
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'expressura-preflight-'))
  const parameters = path.join(directory, 'parameters.json')
  try {
    fs.writeFileSync(parameters, JSON.stringify(Object.fromEntries([
      'ADOBE_S2S_CLIENT_ID', 'ADOBE_S2S_CLIENT_SECRET', 'ADOBE_S2S_SCOPES', 'IMS_ORG_ID'
    ].map(key => [key, environment[key]]))), { mode: 0o600, flag: 'wx' })
    const result = run([
      'runtime', 'action', dependencies.create ? 'create' : 'update', 'expressuraproxy/installation-preflight',
      'dist/application/actions/expressuraproxy/installation-preflight.zip',
      '--kind', 'nodejs:22', '--web', 'false', '--json',
      '--annotation', 'provide-api-key', 'true', '--annotation', 'final', 'true',
      '--annotation', 'include-ims-credentials', 'true',
      '--timeout', '60000', '--memory', '256', '--logsize', '0', '--param-file', parameters
    ], 'PREFLIGHT_ACTION_UPLOAD_FAILED', 'PREFLIGHT_ACTION_RESPONSE_INVALID')
    if (result?.namespace !== namespace && result?.namespace !== `${namespace}/expressuraproxy`) fail('PREFLIGHT_DEPLOY_NAMESPACE_MISMATCH')
    return { action: 'expressuraproxy/installation-preflight', requestedNamespace: namespace, credentialDefaultsAttached: true }
  } finally {
    if (fs.existsSync(parameters)) fs.unlinkSync(parameters)
    fs.rmdirSync(directory)
  }
}

if (require.main === module) {
  try {
    const { values } = parseArgs({ options: {
      namespace: { type: 'string' }, env: { type: 'string', default: '.env' }, create: { type: 'boolean', default: false }
    } })
    const result = deployPreflight(parseEnv(fs.readFileSync(values.env, 'utf8')), values.namespace, { create: values.create })
    console.log(JSON.stringify(result, null, 2))
  } catch (error) {
    const details = [
      Number.isInteger(error.exitStatus) ? `CLI exit status ${error.exitStatus}` : '',
      EXECUTION_ERRORS.includes(error.executionError) ? error.executionError : ''
    ].filter(Boolean).join(', ')
    console.error(`Preflight deployment failed: ${/^[A-Z][A-Z0-9_]{0,63}$/.test(error.code ?? '') ? error.code : 'PREFLIGHT_DEPLOY_FAILED'}${details ? ` (${details})` : ''}. Private values and CLI output are withheld.`)
    process.exitCode = 1
  }
}

module.exports = { deployPreflight }
