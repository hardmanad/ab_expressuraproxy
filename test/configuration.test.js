const assert = require('node:assert/strict')
const { test } = require('node:test')
const { prepareConfiguration } = require('../scripts/configure-action')
const { directRuntimeActionUrls } = require('../scripts/build-admin-web')

const environment = {
  WORKFRONT_HOST: 'tenant.my.workfront.adobe.com',
  IMS_ORG_ID: '000000000000000000000001@AdobeOrg',
  OAUTH_WEB_CLIENT_ID: 'synthetic-web-client',
  OAUTH_SPA_CLIENT_ID: 'synthetic-spa-client',
  WORKFRONT_OWNER_NAMESPACE: 'synthetic-runtime-namespace',
  ADOBE_S2S_CLIENT_ID: 'synthetic-database-client',
  ADOBE_S2S_CLIENT_SECRET: 'synthetic-private-database-secret',
  ADOBE_S2S_SCOPES: 'openid,AdobeID',
  AIO_DB_REGION: 'amer'
}

test('build configuration requires explicit deployment identifiers instead of original-tenant fallbacks', () => {
  for (const key of Object.keys(environment)) {
    for (const value of [undefined, '']) {
      assert.throws(() => prepareConfiguration({ ...environment, [key]: value }), {
        code: key.startsWith('ADOBE_S2S_') || key === 'AIO_DB_REGION' ? 'DATABASE_CONFIGURATION_INVALID' : 'CONFIGURATION_ERROR'
      })

    }
  }
})

test('both deployment profiles reject missing Database credentials instead of enabling Files tracking', () => {
  for (const SERVICE_MODE of ['singleTenant', 'multiTenant']) {
    assert.throws(() => prepareConfiguration({
      ...environment, SERVICE_MODE, ADOBE_S2S_CLIENT_ID: '', ADOBE_S2S_CLIENT_SECRET: '', ADOBE_S2S_SCOPES: ''
    }), { code: 'DATABASE_CONFIGURATION_INVALID' })
    const prepared = prepareConfiguration({ ...environment, SERVICE_MODE })
    assert.equal(prepared.database.authority, 'database')
    assert.equal(prepared['workfront-proxy'].database.configured, true)
  }
})

test('build configuration coordinates OAuth clients, organization and ownership without bundling secrets', () => {
  const result = prepareConfiguration({
    ...environment,
    OAUTH_WEB_CLIENT_SECRET: 'synthetic-private-client-secret',
    OAUTH_TOKEN_ENCRYPTION_KEY: 'synthetic-private-encryption-key',
    AIO_runtime_auth: 'synthetic-runtime-auth'
  })
  assert.equal(result['oauth-code-exchange'].clientId, environment.OAUTH_SPA_CLIENT_ID)
  assert.equal(result['oauth-session'].clientId, environment.OAUTH_WEB_CLIENT_ID)
  for (const action of ['workfront-proxy', 'workfront-deletions', 'oauth-session']) {
    assert.equal(result[action].imsOrg, environment.IMS_ORG_ID)
    assert.equal(result[action].ownerNamespace, environment.WORKFRONT_OWNER_NAMESPACE)
    assert.equal(result[action].host, environment.WORKFRONT_HOST)
  }
  assert.deepEqual(result['approval-proxy'].origins, ['https://localhost:5241'])
  assert.ok(!JSON.stringify(result).includes('synthetic-private'))
  assert.ok(!JSON.stringify(result).includes('synthetic-runtime-auth'))
  assert.deepEqual(result['publisher-admin'], { enabled: false, users: [], origins: [] })
})

test('upload concurrency has tunable shared defaults and rejects invalid or inconsistent limits', () => {
  const prepare = changes => prepareConfiguration({ ...environment, ...changes })['workfront-proxy'].upload
  const defaults = prepare({})
  assert.equal(defaults.maxConcurrentPerUser, 3)
  assert.equal(defaults.maxConcurrentPerTenant, 6)
  const tuned = prepare({ WORKFRONT_UPLOAD_CONCURRENCY_PER_USER: '2', WORKFRONT_UPLOAD_CONCURRENCY_PER_TENANT: '4' })
  assert.equal(tuned.maxConcurrentPerUser, 2)
  assert.equal(tuned.maxConcurrentPerTenant, 4)
  for (const changes of [
    { WORKFRONT_UPLOAD_CONCURRENCY_PER_USER: '0' }, { WORKFRONT_UPLOAD_CONCURRENCY_PER_USER: '3.5' },
    { WORKFRONT_UPLOAD_CONCURRENCY_PER_TENANT: '2' }, { WORKFRONT_UPLOAD_CONCURRENCY_PER_TENANT: '51' },
    { WORKFRONT_UPLOAD_CONCURRENCY_PER_USER: 'invalid' }, { WORKFRONT_UPLOAD_CONCURRENCY_PER_TENANT: '' }
  ]) assert.throws(() => prepare(changes), { code: 'CONFIGURATION_ERROR' })
})

test('remembered organization setup receives the same bound workspace configuration without exposing publisher credentials', () => {
  const result = prepareConfiguration({ ...environment, SERVICE_MODE: 'multiTenant' })
  const setup = result['oauth-session'].tenantSetup
  assert.deepEqual(setup, result['workfront-proxy'])
  assert.equal(setup.ownerNamespace, result['oauth-session'].ownerNamespace)
  assert.ok(setup.tenantIdentity.clientIds.includes(result['oauth-session'].clientId))
  assert.equal(setup.database, result.database)
  assert.deepEqual(prepareConfiguration(environment)['oauth-session'].tenantSetup,
    prepareConfiguration(environment)['workfront-proxy'])
})

test('publisher UI uses the selected namespace direct Runtime URL without rewriting unrelated actions or bundling credentials', () => {
  const urls = {
    api: 'https://stage.adobeio-static.net/api/v1/web/publisher-admin/api',
    'publisher-admin/api': 'https://stage.adobeio-static.net/api/v1/web/publisher-admin/api',
    'other/action': 'https://existing.example.com/keep'
  }
  const result = directRuntimeActionUrls(urls, {
    namespace: 'publisher-stage', apiversion: 'v1', auth: 'synthetic-private-runtime-credential'
  })
  assert.equal(result['publisher-admin/api'], 'https://publisher-stage.adobeioruntime.net/api/v1/web/publisher-admin/api')
  assert.equal(result.api, result['publisher-admin/api'])
  assert.equal(result['other/action'], urls['other/action'])
  assert.ok(!JSON.stringify(result).includes('synthetic-private'))
  assert.notEqual(result.api, urls.api)
  assert.equal(directRuntimeActionUrls(urls, { namespace: 'publisher-production', apiversion: 'v1' })['publisher-admin/api'],
    'https://publisher-production.adobeioruntime.net/api/v1/web/publisher-admin/api')
  for (const runtime of [{}, { namespace: 'other.example.com', apiversion: 'v1' }, { namespace: 'publisher-stage', apiversion: 'v2' }]) {
    assert.throws(() => directRuntimeActionUrls(urls, runtime), /configured Adobe Runtime namespace/)
  }
})
