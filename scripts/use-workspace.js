const fs = require('node:fs')
const path = require('node:path')
const { parseEnv } = require('node:util')
const { randomBytes } = require('node:crypto')
const { spawnSync } = require('node:child_process')
const { prepareConfiguration } = require('./configure-action')

function fail (code) {
  const error = new Error(code)
  error.code = code
  throw error
}

function workspaceCredentials (input) {
  const workspace = input?.project?.workspace
  const namespaces = workspace?.details?.runtime?.namespaces
  const credentials = workspace?.details?.credentials
  if (!Array.isArray(credentials)) fail('WORKSPACE_EXPORT_INVALID')
  const web = credentials.filter(item => item?.integration_type === 'oauthwebapp')
  const spa = credentials.filter(item => item?.integration_type === 'oauthsinglepageapp')
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(workspace?.name ?? '') ||
      !Array.isArray(namespaces) || namespaces.length !== 1 ||
      !/^[a-z0-9-]{1,63}$/.test(namespaces[0]?.name ?? '') ||
      typeof namespaces[0]?.auth !== 'string' || !namespaces[0].auth ||
      !Array.isArray(credentials) || web?.length !== 1 || spa?.length !== 1 ||
      !/^[A-Za-z0-9]{1,128}$/.test(web[0]?.oauth2?.client_id ?? '') ||
      !/^[A-Za-z0-9]{1,128}$/.test(spa[0]?.oauth2?.client_id ?? '') ||
      typeof web[0]?.oauth2?.client_secret !== 'string' || !web[0].oauth2.client_secret ||
      !/^[a-fA-F0-9]{24}@AdobeOrg$/.test(input.project.org?.ims_org_id ?? '') ||
      typeof workspace.id !== 'string' || !workspace.id ||
      typeof input.project.id !== 'string' || !input.project.id) fail('WORKSPACE_EXPORT_INVALID')
  return {
    workspace, namespace: namespaces[0].name, runtimeAuth: namespaces[0].auth,
    webClientId: web[0].oauth2.client_id, webSecret: web[0].oauth2.client_secret,
    spaClientId: spa[0].oauth2.client_id, imsOrg: input.project.org.ims_org_id
  }
}

function environmentUpdates (credentials, previous, switching, mode) {
  if (!['singleTenant', 'multiTenant'].includes(mode)) fail('SERVICE_MODE_INVALID')
  return {
    SERVICE_MODE: mode, IMS_ORG_ID: credentials.imsOrg,
    OAUTH_SPA_CLIENT_ID: credentials.spaClientId, OAUTH_WEB_CLIENT_ID: credentials.webClientId,
    OAUTH_WEB_CLIENT_SECRET: credentials.webSecret,
    WORKFRONT_OWNER_NAMESPACE: switching || !previous.WORKFRONT_OWNER_NAMESPACE
      ? credentials.namespace : previous.WORKFRONT_OWNER_NAMESPACE,
    OAUTH_TOKEN_ENCRYPTION_KEY: switching || !previous.OAUTH_TOKEN_ENCRYPTION_KEY
      ? randomBytes(32).toString('hex') : previous.OAUTH_TOKEN_ENCRYPTION_KEY,
    ...(switching ? { WORKFRONT_CUSTOMER_ID: '', WORKFRONT_DELETE_WEBHOOK_TOKEN: '',
      ADOBE_S2S_CLIENT_ID: '', ADOBE_S2S_CLIENT_SECRET: '', ADOBE_S2S_SCOPES: '' } : {})
  }
}

function encodeValue (value) {
  if (typeof value !== 'string' || /[\r\n\u0000]/.test(value)) fail('ENV_VALUE_INVALID')
  for (const encoded of [`'${value}'`, `"${value}"`, value]) {
    if (parseEnv(`VALUE=${encoded}`).VALUE === value) return encoded
  }
  fail('ENV_VALUE_ENCODING_UNSUPPORTED')
}

function updateEnvironment (text, updates) {
  const remaining = new Set(Object.keys(updates))
  const lines = text.split(/\r?\n/).flatMap(line => {
    const key = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1]
    if (!Object.hasOwn(updates, key ?? '')) return [line]
    if (!remaining.delete(key)) return []
    return [`${key}=${encodeValue(updates[key])}`]
  })
  for (const key of remaining) lines.push(`${key}=${encodeValue(updates[key])}`)
  const result = `${lines.join('\n').replace(/\n*$/, '')}\n`
  const parsed = parseEnv(result)
  if (Object.entries(updates).some(([key, value]) => parsed[key] !== value)) fail('ENV_ROUNDTRIP_FAILED')
  return result
}

function privateWrite (file, contents) {
  const temporary = `${file}.workspace.tmp`
  fs.writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600 })
  try {
    fs.renameSync(temporary, file)
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary)
  }
}

function backup (file, label) {
  const target = `${file}.${label}.backup`
  const contents = fs.readFileSync(file)
  if (fs.existsSync(target)) {
    if (!fs.lstatSync(target).isFile()) fail('BACKUP_FILE_NOT_REGULAR')
    if (!fs.readFileSync(target).equals(contents)) fail('WORKSPACE_BACKUP_CONFLICT')
    fs.chmodSync(target, 0o600)
  } else fs.writeFileSync(target, contents, { flag: 'wx', mode: 0o600 })
}

function importWorkspace (file, frontend, mode) {
  const root = path.resolve(__dirname, '..')
  const target = fs.realpathSync(frontend)
  if (target === root || !fs.existsSync(path.join(target, 'src/config.ts')) ||
      !fs.existsSync(path.join(target, 'deployment.config.js'))) fail('FRONTEND_DIRECTORY_INVALID')
  let input
  if (!fs.lstatSync(file).isFile()) fail('WORKSPACE_EXPORT_NOT_REGULAR')
  try { input = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    fail('WORKSPACE_JSON_INVALID')
  }
  const credentials = workspaceCredentials(input)
  const aioFile = path.join(root, '.aio')
  const envFile = path.join(root, '.env')
  const frontendFile = path.join(target, '.env')
  for (const file of [aioFile, envFile, frontendFile]) {
    if (fs.existsSync(file) && !fs.lstatSync(file).isFile()) fail('CONFIGURATION_FILE_NOT_REGULAR')
  }
  const originals = new Map([aioFile, envFile, frontendFile].map(file => [
    file, fs.existsSync(file) ? fs.readFileSync(file) : null
  ]))
  if (!originals.get(aioFile) || !originals.get(envFile)) fail('EXISTING_WORKSPACE_REQUIRED')
  const current = JSON.parse(originals.get(aioFile).toString())
  const label = current.project?.workspace?.name
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(label ?? '')) fail('EXISTING_WORKSPACE_INVALID')
  if (current.project.id !== input.project.id) fail('PROJECT_MISMATCH')
  const switching = current.project.workspace.id !== credentials.workspace.id
  const previous = parseEnv(originals.get(envFile).toString())
  const updates = environmentUpdates(credentials, previous, switching, mode)
  prepareConfiguration({ ...previous, ...updates })
  const publicUpdates = {
    EXPRESS_ADDON_SERVICE_MODE: mode,
    EXPRESS_ADDON_PROXY_BASE_URL: `https://${credentials.namespace}.adobeioruntime.net/api/v1/web/expressuraproxy`,
    EXPRESS_ADDON_OAUTH_SPA_CLIENT_ID: credentials.spaClientId,
    EXPRESS_ADDON_OAUTH_WEB_CLIENT_ID: credentials.webClientId,
    EXPRESS_ADDON_IMS_ORG_ID: credentials.imsOrg,
    EXPRESS_ADDON_WORKFRONT_HOST: previous.WORKFRONT_HOST
  }
  require(path.join(target, 'deployment.config.js')).readDeployment(publicUpdates)
  for (const [directory, files] of [
    [root, [file, '.aio', '.env', `.aio.${label}.backup`, `.env.${label}.backup`, '.aio.workspace.tmp', '.env.workspace.tmp']],
    [target, ['.env', '.env.workspace.tmp']]
  ]) {
    for (const file of files) {
      if (spawnSync('git', ['check-ignore', '-q', '--', file], { cwd: directory }).status !== 0) fail('PRIVATE_FILE_NOT_GIT_IGNORED')
    }
  }
  fs.chmodSync(file, 0o600)
  if (switching) {
    backup(aioFile, label)
    backup(envFile, label)
  }
  fs.chmodSync(aioFile, 0o600)
  fs.chmodSync(envFile, 0o600)
  try {
    const result = spawnSync('aio', ['app', 'use', path.resolve(file), '--merge',
      '--confirm-new-workspace', '--no-service-sync', '--no-input'], {
      cwd: root, encoding: 'utf8', timeout: 60000, maxBuffer: 4 * 1024 * 1024
    })
    if (result.error || result.status !== 0) fail('AIO_WORKSPACE_IMPORT_FAILED')
    const selected = JSON.parse(fs.readFileSync(aioFile, 'utf8'))
    const imported = parseEnv(fs.readFileSync(envFile, 'utf8'))
    if (selected.project?.workspace?.id !== credentials.workspace.id ||
        imported.AIO_runtime_namespace !== credentials.namespace ||
        imported.AIO_runtime_auth !== credentials.runtimeAuth) fail('IMPORTED_WORKSPACE_MISMATCH')
    privateWrite(envFile, updateEnvironment(fs.readFileSync(envFile, 'utf8'), updates))
    privateWrite(aioFile, fs.readFileSync(aioFile))
    privateWrite(frontendFile, updateEnvironment(originals.get(frontendFile)?.toString() ?? '', publicUpdates))
  } catch (error) {
    for (const [file, contents] of originals) {
      if (contents !== null) privateWrite(file, contents)
      else if (fs.existsSync(file)) fs.unlinkSync(file)
    }
    throw error
  }
  console.log('Workspace imported and verified locally. Stage backups are private and ignored; frontend configuration contains public settings only. No build or deployment performed.')
}

if (require.main === module) {
  const [file, frontendFlag, frontend, modeFlag, mode] = process.argv.slice(2)
  try {
    if (!file || frontendFlag !== '--frontend' || !frontend || modeFlag !== '--mode' ||
        process.argv.slice(2).length !== 5) fail('WORKSPACE_ARGUMENTS_INVALID')
    importWorkspace(path.resolve(file), frontend, mode)
  } catch (error) {
    console.error(`Workspace configuration failed: ${/^[A-Z][A-Z0-9_]{0,63}$/.test(error.code ?? '') ? error.code : 'CONFIGURATION_ERROR'}. Private values and CLI output are withheld.`)
    process.exitCode = 1
  }
}

module.exports = { workspaceCredentials, environmentUpdates, updateEnvironment }
