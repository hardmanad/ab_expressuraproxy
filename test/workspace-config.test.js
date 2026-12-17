const assert = require('node:assert/strict')
const { test } = require('node:test')
const { parseEnv } = require('node:util')
const { workspaceCredentials, environmentUpdates, updateEnvironment } = require('../scripts/use-workspace')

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
