const assert = require('node:assert/strict')
const { test } = require('node:test')
const { parseEnv } = require('node:util')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { workspaceCredentials, environmentUpdates, updateEnvironment } = require('../scripts/use-workspace')
const { prepareWorkspaceBackup, generateWorkspaceBackups } = require('../scripts/generate-workspace-backups')

function exported () {
  return { project: { id: 'synthetic-project', org: { ims_org_id: '0'.repeat(24) + '@AdobeOrg' },
    workspace: { id: 'synthetic-workspace', name: 'MultitenantStage', details: {
      runtime: { namespaces: [{ name: 'synthetic-multitenantstage', auth: 'synthetic:runtime-secret' }] },
      credentials: [
        { integration_type: 'oauthsinglepageapp', oauth2: { client_id: 'a'.repeat(32) } },
        { integration_type: 'oauthwebapp', oauth2: { client_id: 'b'.repeat(32), client_secret: 'synthetic-web-secret' } }
      ]
    } } } }
}

test('selects credential types rather than array order or labels and rejects missing/ambiguous exports', () => {
  const value = exported()
  const credentials = workspaceCredentials(value)
  assert.equal(credentials.webClientId, 'b'.repeat(32))
  assert.equal(credentials.spaClientId, 'a'.repeat(32))
  for (const mutate of [
    value => { value.project.workspace.details.credentials.pop() },
    value => { value.project.workspace.details.credentials.push(value.project.workspace.details.credentials[1]) },
    value => { value.project.workspace.details.runtime.namespaces[0].name = 'untrusted.example/path' },
    value => { value.project.workspace.details.credentials = {} }
  ]) {
    const invalid = exported()
    mutate(invalid)
    assert.throws(() => workspaceCredentials(invalid), { code: 'WORKSPACE_EXPORT_INVALID' })
  }
})

test('isolates new workspace keys and deletion configuration while preserving an existing installation on re-import', () => {
  const credentials = workspaceCredentials(exported())
  const previous = { OAUTH_TOKEN_ENCRYPTION_KEY: 'c'.repeat(64),
    WORKFRONT_OWNER_NAMESPACE: 'synthetic-stage', WORKFRONT_CUSTOMER_ID: 'd'.repeat(32),
    WORKFRONT_DELETE_WEBHOOK_TOKEN: 'e'.repeat(64) }
  const changed = environmentUpdates(credentials, previous, true, 'singleTenant')
  assert.equal(changed.SERVICE_MODE, 'singleTenant')
  assert.equal(changed.WORKFRONT_OWNER_NAMESPACE, credentials.namespace)
  assert.match(changed.OAUTH_TOKEN_ENCRYPTION_KEY, /^[a-f0-9]{64}$/)
  assert.notEqual(changed.OAUTH_TOKEN_ENCRYPTION_KEY, previous.OAUTH_TOKEN_ENCRYPTION_KEY)
  assert.equal(changed.WORKFRONT_CUSTOMER_ID, '')
  assert.equal(changed.WORKFRONT_DELETE_WEBHOOK_TOKEN, '')
  assert.equal(changed.OAUTH_WEB_CLIENT_SECRET, credentials.webSecret)
  const repeated = environmentUpdates(credentials, previous, false, 'singleTenant')
  assert.equal(repeated.OAUTH_TOKEN_ENCRYPTION_KEY, previous.OAUTH_TOKEN_ENCRYPTION_KEY)
  assert.equal(repeated.WORKFRONT_OWNER_NAMESPACE, previous.WORKFRONT_OWNER_NAMESPACE)
  assert.ok(!Object.hasOwn(repeated, 'WORKFRONT_DELETE_WEBHOOK_TOKEN'))
  assert.throws(() => environmentUpdates(credentials, previous, true, 'invalid'), { code: 'SERVICE_MODE_INVALID' })
})

test('updates dotenv aliases without destroying custom settings or duplicating old credential assignments', () => {
  const text = '# keep this comment\nCUSTOM_SETTING=keep\nOAUTH_WEB_CLIENT_SECRET=old\nOAUTH_WEB_CLIENT_SECRET=duplicate\n'
  const secret = 'synthetic$#:"\\secret'
  const result = updateEnvironment(text, { OAUTH_WEB_CLIENT_SECRET: secret, WORKFRONT_DELETE_WEBHOOK_TOKEN: '' })
  assert.equal(parseEnv(result).OAUTH_WEB_CLIENT_SECRET, secret)
  assert.equal(parseEnv(result).CUSTOM_SETTING, 'keep')
  assert.equal(parseEnv(result).WORKFRONT_DELETE_WEBHOOK_TOKEN, '')
  assert.ok(result.includes('# keep this comment'))
  assert.equal(result.match(/^OAUTH_WEB_CLIENT_SECRET=/gm).length, 1)
  assert.throws(() => updateEnvironment(text, { OAUTH_WEB_CLIENT_SECRET: 'invalid\nvalue' }), { code: 'ENV_VALUE_INVALID' })
})

function backupFixture (name = 'MultitenantStage') {
  const input = exported()
  input.project.workspace.name = name
  input.project.workspace.id = `workspace-${name}`
  input.project.workspace.details.runtime.namespaces[0].name = `synthetic-${name.toLowerCase()}`
  input.project.workspace.details.credentials.forEach((credential, index) => {
    credential.id = `${index}`
    credential.name = `Synthetic ${name} ${index}`
  })
  input.project.workspace.details.credentials.push({
    id: '2', name: `Service ${name}`, integration_type: 'oauth_server_to_server',
    oauth_server_to_server: {
      client_id: `service-${name}`, client_secrets: [`synthetic-secret-${name}`],
      scopes: ['openid', 'AdobeID'], technical_account_id: `account-${name}`
    }
  })
  const previous = {
    AIO_runtime_namespace: `synthetic-${name.toLowerCase()}`,
    WORKFRONT_HOST: 'tenant.my.workfront.adobe.com',
    WORKFRONT_OWNER_NAMESPACE: `stable-owner-${name}`,
    SERVICE_MODE: 'multiTenant', AIO_DB_REGION: 'amer',
    OAUTH_TOKEN_ENCRYPTION_KEY: 'c'.repeat(64),
    ALLOWED_ORIGINS: 'https://localhost:5241',
    AIO_ims_contexts_Other_client__secret: 'stale-other-secret',
    ADOBE_S2S_CLIENT_SECRET: 'stale-service-secret',
    IMS_OAUTH_S2S_CLIENT_SECRET: 'stale-injection-secret',
    UNUSED_SETTING: 'not-used-by-app'
  }
  return { input, previous }
}

const applicationKeys = new Set(Object.keys(parseEnv(fs.readFileSync(path.join(__dirname, '../.env.example'), 'utf8'))))

test('generates only matching workspace credentials while preserving application identity and policy', () => {
  const { input, previous } = backupFixture()
  const original = structuredClone(input)
  const result = prepareWorkspaceBackup(input, previous, applicationKeys)
  const env = parseEnv(result.env)
  const aio = JSON.parse(result.aio)
  assert.equal(env.ADOBE_S2S_CLIENT_SECRET, 'synthetic-secret-MultitenantStage')
  assert.equal(env.IMS_OAUTH_S2S_CLIENT_SECRET, env.ADOBE_S2S_CLIENT_SECRET)
  assert.equal(env.IMS_OAUTH_S2S_SCOPES, '["openid","AdobeID"]')
  assert.equal(env.AIO_runtime_auth, 'synthetic:runtime-secret')
  assert.equal(env.OAUTH_WEB_CLIENT_SECRET, 'synthetic-web-secret')
  assert.equal(env.AIO_ims_contexts_Service__MultitenantStage_client__secrets, '["synthetic-secret-MultitenantStage"]')
  assert.equal(env.AIO_ims_config_current, 'cli')
  for (const key of ['WORKFRONT_OWNER_NAMESPACE', 'OAUTH_TOKEN_ENCRYPTION_KEY', 'ALLOWED_ORIGINS', 'SERVICE_MODE']) {
    assert.equal(env[key], previous[key])
  }
  assert.ok(!result.env.includes('stale-'))
  assert.ok(!Object.hasOwn(env, 'UNUSED_SETTING'))
  assert.deepEqual(Object.keys(aio), ['project'])
  assert.ok(!Object.hasOwn(aio.project.workspace.details, 'runtime'))
  assert.ok(!result.aio.includes('synthetic-secret'))
  assert.ok(!result.aio.includes('synthetic-web-secret'))
  assert.ok(aio.project.workspace.details.credentials.every(item => !item.oauth2 && !item.oauth_server_to_server))
  assert.deepEqual(input, original)
})

test('refuses missing stable settings, mismatched namespaces, or ambiguous service credentials', () => {
  for (const mutate of [
    ({ previous }) => { previous.AIO_runtime_namespace = 'other-workspace' },
    ({ previous }) => { delete previous.OAUTH_TOKEN_ENCRYPTION_KEY },
    ({ previous }) => { delete previous.WORKFRONT_OWNER_NAMESPACE },
    ({ previous }) => { delete previous.SERVICE_MODE },
    ({ input }) => { input.project.workspace.details.credentials.pop() },
    ({ input }) => { input.project.workspace.details.credentials.push(input.project.workspace.details.credentials[2]) },
    ({ input }) => { input.project.workspace.details.credentials[2].oauth_server_to_server.client_secrets = [] }
  ]) {
    const fixture = backupFixture()
    mutate(fixture)
    assert.throws(() => prepareWorkspaceBackup(fixture.input, fixture.previous, applicationKeys))
  }
})

test('validates every pair before writing, saves private originals, and leaves active files unchanged', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-backups-test-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  execFileSync('git', ['init', '--quiet', root])
  fs.writeFileSync(path.join(root, '.gitignore'), '.aio*\n.env*\nexport-*.json\n')
  fs.writeFileSync(path.join(root, '.aio'), 'active workspace')
  fs.writeFileSync(path.join(root, '.env'), 'active environment')
  const originals = new Map()
  const files = ['Production', 'MultitenantStage', 'Stage'].map(name => {
    const { input, previous } = backupFixture(name)
    const file = path.join(root, `export-${name}.json`)
    fs.writeFileSync(file, JSON.stringify(input))
    for (const [prefix, contents] of [['.aio', '{ project: { old: true } }'], ['.env', updateEnvironment('', previous)]]) {
      const target = path.join(root, `${prefix}.${name}.backup`)
      originals.set(target, contents)
      fs.writeFileSync(target, contents)
    }
    return file
  })
  const last = JSON.parse(fs.readFileSync(files[2], 'utf8'))
  last.project.id = 'different-project'
  fs.writeFileSync(files[2], JSON.stringify(last))
  assert.throws(() => generateWorkspaceBackups(root, files), { code: 'PROJECT_MISMATCH' })
  for (const [file, contents] of originals) assert.equal(fs.readFileSync(file, 'utf8'), contents)
  assert.ok(!fs.readdirSync(root).some(name => name.startsWith('.env.workspace-recovery-')))
  last.project.id = 'synthetic-project'
  fs.writeFileSync(files[2], JSON.stringify(last))

  const recovery = generateWorkspaceBackups(root, files)
  assert.equal(fs.statSync(recovery).mode & 0o777, 0o700)
  for (const [file, contents] of originals) {
    const saved = path.join(recovery, path.basename(file))
    assert.equal(fs.readFileSync(saved, 'utf8'), contents)
    assert.equal(fs.statSync(saved).mode & 0o777, 0o600)
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    if (path.basename(file).startsWith('.aio')) {
      const aio = JSON.parse(fs.readFileSync(file, 'utf8'))
      assert.equal(path.basename(file), `.aio.${aio.project.workspace.name}.backup`)
    } else {
      assert.ok(!fs.readFileSync(file, 'utf8').includes('stale-'))
    }
  }
  assert.equal(fs.readFileSync(path.join(root, '.aio'), 'utf8'), 'active workspace')
  assert.equal(fs.readFileSync(path.join(root, '.env'), 'utf8'), 'active environment')
})
