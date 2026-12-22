const fs = require('node:fs')
const { parseEnv } = require('node:util')
const { spawnSync } = require('node:child_process')
const { createRequire } = require('node:module')
const { resolve } = require('node:path')
const projectRequire = createRequire(resolve('package.json'))
const config = projectRequire('@adobe/aio-lib-core-config')

const expected = '27200-expressuraproxy-multitenantstage'
let phase = 'configuration'
let runtimeAuthSource
const abort = code => { throw Object.assign(new Error(code), { code, stageGuard: true }) }
const networkCodes = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT',
  'EHOSTUNREACH', 'ENETUNREACH', 'EPROTO', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT']
const sdkCodes = ['ERROR_RESPONSE', 'ERROR_BAD_CREDENTIALS', 'ERROR_BAD_ARGUMENT', 'ERROR_INIT_FAILURE',
  'ERROR_INTERNAL', 'ERROR_FILE_NOT_EXISTS', 'ERROR_UNSUPPORTED_OPERATION', 'ERROR_MISSING_OPTION',
  'AuthenticationFailed', 'AuthorizationFailure', 'AuthorizationPermissionMismatch',
  'ContainerNotFound', 'ResourceNotFound', 'MODULE_NOT_FOUND', 'ENOENT', 'EACCES']
const errorTypes = ['Error', 'TypeError', 'SyntaxError', 'RangeError', 'FetchError', 'RestError',
  'FilesLibError', 'TvmLibError', 'TvmClientError', 'AbortError']
const allowedCommands = [
  ['where'],
  ['app', 'undeploy', '--no-unpublish'],
  ['runtime', 'action', 'list', '--json'],
  ['runtime', 'rule', 'list', '--json'],
  ...['delete', 'status', 'provision', 'ping'].map(operation => ['app', 'db', operation, '--region', 'amer']),
  ['app', 'deploy', '--no-publish'],
  ...['probe', 'schema'].map(operation => ['runtime', 'action', 'invoke',
    'expressuraproxy/database-maintenance', '--param', 'operation', operation, '--result']),
  ['runtime', 'action', 'invoke', 'expressuraproxy/installation-preflight',
    '--param', 'expectedNamespace', expected, '--result']
]
const readCli = resource => {
  phase = `aio.${resource}.list`
  const result = spawnSync('aio', ['runtime', resource, 'list', '--json'], {
    encoding: 'utf8', timeout: 30000
  })
  if (result.error || result.status !== 0) abort(`STAGE_${resource.toUpperCase()}_LOOKUP_FAILED`)
  const rows = JSON.parse(result.stdout)
  if (!Array.isArray(rows)) abort('STAGE_INVENTORY_INVALID')
  return rows
}
const requireQuiescent = () => {
  if (readCli('action').length || readCli('rule').length) abort('STAGE_NOT_UNDEPLOYED')
}

async function main () {
  const mode = process.argv[2]
  if (!['preview', 'purge', 'aio'].includes(mode)) abort('STAGE_MODE_REQUIRED')
  if (mode === 'purge' && process.argv[3] !== expected) abort('STAGE_CONFIRMATION_REQUIRED')
  const env = parseEnv(fs.readFileSync('.env', 'utf8'))
  if (env.AIO_runtime_namespace !== expected || env.WORKFRONT_OWNER_NAMESPACE !== expected ||
      env.SERVICE_MODE !== 'multiTenant' || config.get('runtime.namespace') !== expected) abort('STAGE_CONFIGURATION_MISMATCH')
  const namespaces = readCli('namespace')
  if (namespaces.length !== 1 || namespaces[0] !== expected) abort('STAGE_CREDENTIAL_NAMESPACE_MISMATCH')
  if (mode === 'aio') {
    phase = 'aio.command-validation'
    const args = process.argv.slice(3)
    if (!allowedCommands.some(command => JSON.stringify(command) === JSON.stringify(args))) abort('STAGE_COMMAND_NOT_ALLOWED')
    const required = ['IMS_ORG_ID', 'ADOBE_S2S_CLIENT_ID', 'ADOBE_S2S_CLIENT_SECRET', 'ADOBE_S2S_SCOPES']
    if (required.some(key => typeof env[key] !== 'string' || !env[key].trim())) abort('STAGE_S2S_CREDENTIALS_REQUIRED')
    const databaseCommand = args[0] === 'app' && args[1] === 'db'
    if (databaseCommand && args[2] === 'delete') requireQuiescent()
    const childEnv = {
      ...process.env, ...env, AIO_RUNTIME_NAMESPACE: expected,
      IMS_OAUTH_S2S_CLIENT_ID: env.ADOBE_S2S_CLIENT_ID,
      IMS_OAUTH_S2S_CLIENT_SECRET: databaseCommand
        ? JSON.stringify([env.ADOBE_S2S_CLIENT_SECRET]) : env.ADOBE_S2S_CLIENT_SECRET,
      IMS_OAUTH_S2S_ORG_ID: env.IMS_ORG_ID,
      IMS_OAUTH_S2S_SCOPES: JSON.stringify(env.ADOBE_S2S_SCOPES.split(/[,\s]+/).filter(Boolean))
    }
    phase = 'aio.command'
    const result = spawnSync('aio', args, { env: childEnv, stdio: 'inherit' })
    if (result.error) abort('STAGE_AIO_EXECUTION_FAILED')
    process.exitCode = result.status ?? 1
    return
  }
  if (mode === 'purge') requireQuiescent()
  phase = 'files.runtime-auth'
  runtimeAuthSource = process.env.WHISK_AUTH ? 'WHISK_AUTH' : 'runtime.auth'
  const auth = process.env.WHISK_AUTH || config.get('runtime.auth')
  if (typeof auth !== 'string' || !auth.trim()) abort('STAGE_RUNTIME_CREDENTIALS_REQUIRED')
  phase = 'tvm.initialize'
  const tvm = await projectRequire('@adobe/aio-lib-core-tvm').init({
    ow: { namespace: expected, auth }, cacheFile: false
  })
  phase = 'tvm.credentials'
  // Files' TVM wrapper can replace transport errors with an uncoded TypeError.
  await tvm.getAzureBlobCredentials()
  phase = 'files.initialize'
  const files = await projectRequire('@adobe/aio-lib-files').init({
    ow: { namespace: expected, auth }, tvm: { cacheFile: false }
  })
  const list = async () => {
    phase = 'files.list'
    const rows = await files.list('/')
    if (!Array.isArray(rows)) abort('STAGE_FILES_INVENTORY_INVALID')
    return rows
  }
  if (mode === 'preview') {
    console.log(`Verified ${expected}. First-page file count: ${(await list()).length}; not necessarily the total. Nothing deleted.`)
    return
  }
  let total = 0
  for (let round = 0; round < 1000; round++) {
    if (!(await list()).length) {
      console.log(`Verified empty private/public Files storage. Deleted ${total} files in ${expected}.`)
      return
    }
    phase = 'files.delete'
    const deleted = await files.delete('/')
    if (!Array.isArray(deleted) || !deleted.length) abort('STAGE_FILES_PURGE_NO_PROGRESS')
    total += deleted.length
    console.log(`Deleted ${total} files so far.`)
  }
  abort('STAGE_FILES_PURGE_NOT_FINISHED')
}

main().catch(error => {
  const code = error.stageGuard === true && /^STAGE_[A-Z0-9_]{1,74}$/.test(error.code ?? '')
    ? error.code : [...sdkCodes, ...networkCodes].includes(error.code) ? error.code : 'STAGE_FILES_RESET_FAILED'
  const status = [error.sdkDetails?.status, error.statusCode, error.response?.status]
    .find(value => Number.isInteger(value) && value >= 100 && value <= 599)
  const networkCode = [error.code, error.cause?.code].find(value => networkCodes.includes(value))
  console.error(JSON.stringify({ namespace: expected, phase, code,
    errorType: errorTypes.includes(error.name) ? error.name : 'UnknownError',
    ...(runtimeAuthSource ? { runtimeAuthSource } : {}),
    ...(status !== undefined ? { httpStatus: status } : {}),
    ...(networkCode ? { networkCode } : {})
  }, null, 2))
  console.error('STOP: Operation is not confirmed complete. Raw errors, credentials and SDK details are withheld.')
  process.exitCode = 1
})
