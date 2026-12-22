const fs = require('node:fs')
const path = require('node:path')
const { parseEnv } = require('node:util')
const { spawnSync } = require('node:child_process')
const { workspaceCredentials, updateEnvironment } = require('./use-workspace')
const { prepareConfiguration } = require('./configure-action')

function fail (code) {
  throw Object.assign(new Error(code), { code })
}

function prepareWorkspaceBackup (input, previous, applicationKeys) {
  const credentials = workspaceCredentials(input)
  if (previous.AIO_runtime_namespace !== credentials.namespace ||
      !/^[a-f0-9]{64}$/i.test(previous.OAUTH_TOKEN_ENCRYPTION_KEY ?? '') ||
      !previous.WORKFRONT_OWNER_NAMESPACE ||
      !['singleTenant', 'multiTenant'].includes(previous.SERVICE_MODE)) fail('WORKSPACE_SETTINGS_MISMATCH')
  const services = credentials.workspace.details.credentials.filter(item => item.integration_type === 'oauth_server_to_server')
  const service = services[0]?.oauth_server_to_server
  if (services.length !== 1 || typeof service?.client_id !== 'string' || !service.client_id ||
      !Array.isArray(service.client_secrets) || !service.client_secrets.length ||
      service.client_secrets.some(value => typeof value !== 'string' || !value) ||
      !Array.isArray(service.scopes) || !service.scopes.length ||
      service.scopes.some(value => typeof value !== 'string' || !value)) fail('WORKSPACE_S2S_INVALID')

  const environment = Object.fromEntries(Object.entries(previous).filter(([key]) => applicationKeys.has(key)))
  Object.assign(environment, {
    AIO_runtime_namespace: credentials.namespace,
    AIO_runtime_auth: credentials.runtimeAuth,
    AIO_runtime_apihost: 'https://adobeioruntime.net',
    AIO_ims_config_current: 'cli',
    IMS_ORG_ID: credentials.imsOrg,
    OAUTH_SPA_CLIENT_ID: credentials.spaClientId,
    OAUTH_WEB_CLIENT_ID: credentials.webClientId,
    OAUTH_WEB_CLIENT_SECRET: credentials.webSecret,
    ADOBE_S2S_CLIENT_ID: service.client_id,
    ADOBE_S2S_CLIENT_SECRET: service.client_secrets[0],
    ADOBE_S2S_SCOPES: service.scopes.join(','),
    IMS_OAUTH_S2S_CLIENT_ID: service.client_id,
    IMS_OAUTH_S2S_CLIENT_SECRET: service.client_secrets[0],
    IMS_OAUTH_S2S_ORG_ID: credentials.imsOrg,
    IMS_OAUTH_S2S_SCOPES: JSON.stringify(service.scopes),
    SERVICE_API_KEY: service.client_id
  })

  const names = new Set()
  for (const item of credentials.workspace.details.credentials) {
    if (typeof item.name !== 'string' || !/^[A-Za-z0-9 _-]+$/.test(item.name)) fail('WORKSPACE_CREDENTIAL_NAME_INVALID')
    const name = item.name.replace(/ /g, '_')
    if (names.has(name)) fail('WORKSPACE_CREDENTIAL_NAME_INVALID')
    names.add(name)
    const payload = item.oauth2 ?? (item === services[0] ? { ...service, ims_org_id: credentials.imsOrg } : null)
    if (!payload) fail('WORKSPACE_CREDENTIAL_TYPE_UNSUPPORTED')
    for (const [key, value] of Object.entries(payload)) {
      if (typeof value !== 'string' && !Array.isArray(value)) fail('WORKSPACE_CREDENTIAL_VALUE_INVALID')
      const envKey = `AIO_ims_contexts_${name.replace(/_/g, '__')}_${key.replace(/_/g, '__')}`
      environment[envKey] = Array.isArray(value) ? JSON.stringify(value) : value
    }
  }
  prepareConfiguration(environment)
  const aio = { project: structuredClone(input.project) }
  delete aio.project.workspace.details.runtime
  aio.project.workspace.details.credentials = credentials.workspace.details.credentials.map(item => ({
    id: item.id, name: item.name.replace(/ /g, '_'), integration_type: item.integration_type
  }))
  return {
    name: credentials.workspace.name,
    aio: `${JSON.stringify(aio, null, 2)}\n`,
    env: updateEnvironment('', Object.fromEntries(Object.entries(environment).sort(([a], [b]) => a.localeCompare(b))))
  }
}

function generateWorkspaceBackups (root, files) {
  if (!files.length) fail('WORKSPACE_EXPORTS_REQUIRED')
  const applicationKeys = new Set(Object.keys(parseEnv(fs.readFileSync(path.join(__dirname, '../.env.example'), 'utf8'))))
  const outputs = new Map()
  let projectId
  for (const file of files) {
    if (!fs.lstatSync(file).isFile()) fail('WORKSPACE_EXPORT_NOT_REGULAR')
    const input = JSON.parse(fs.readFileSync(file, 'utf8'))
    const credentials = workspaceCredentials(input)
    if (projectId !== undefined && projectId !== input.project.id) fail('PROJECT_MISMATCH')
    projectId = input.project.id
    const envFile = path.join(root, `.env.${credentials.workspace.name}.backup`)
    if (!fs.lstatSync(envFile).isFile()) fail('WORKSPACE_SETTINGS_NOT_REGULAR')
    const prepared = prepareWorkspaceBackup(input, parseEnv(fs.readFileSync(envFile, 'utf8')), applicationKeys)
    for (const [prefix, contents] of [['.aio', prepared.aio], ['.env', prepared.env]]) {
      const destination = path.join(root, `${prefix}.${prepared.name}.backup`)
      if (outputs.has(destination)) fail('WORKSPACE_EXPORT_DUPLICATE')
      if (!fs.lstatSync(destination).isFile()) fail('WORKSPACE_BACKUP_NOT_REGULAR')
      outputs.set(destination, contents)
    }
  }
  for (const file of [...files, ...outputs.keys(), path.join(root, '.env.workspace-recovery-check')]) {
    if (spawnSync('git', ['check-ignore', '-q', '--', path.resolve(file)], { cwd: root }).status !== 0) fail('PRIVATE_FILE_NOT_GIT_IGNORED')
  }
  const recovery = fs.mkdtempSync(path.join(root, '.env.workspace-recovery-'))
  fs.chmodSync(recovery, 0o700)
  const originals = new Map([...outputs.keys()].map(file => [file, fs.readFileSync(file)]))
  for (const [file, contents] of originals) {
    fs.writeFileSync(path.join(recovery, path.basename(file)), contents, { flag: 'wx', mode: 0o600 })
  }
  try {
    for (const [file, contents] of outputs) {
      const temporary = `${file}.workspace.tmp`
      fs.writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600 })
      try {
        fs.renameSync(temporary, file)
      } finally {
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary)
      }
    }
  } catch (error) {
    for (const [file, contents] of originals) fs.writeFileSync(file, contents, { mode: 0o600 })
    throw error
  }
  return recovery
}

if (require.main === module) {
  try {
    const recovery = generateWorkspaceBackups(path.resolve(__dirname, '..'), process.argv.slice(2).map(file => path.resolve(file)))
    console.log(`Generated isolated workspace backups. Original files saved privately in ${path.basename(recovery)}. Active .aio and .env are unchanged. No deployment performed.`)
  } catch (error) {
    console.error(`Workspace backup generation failed: ${/^[A-Z][A-Z0-9_]{0,63}$/.test(error.code ?? '') ? error.code : 'CONFIGURATION_ERROR'}. Private values are withheld.`)
    process.exitCode = 1
  }
}

module.exports = { prepareWorkspaceBackup, generateWorkspaceBackups }
