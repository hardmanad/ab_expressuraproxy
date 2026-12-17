const assert = require('node:assert/strict')
const { test } = require('node:test')
const { prepareConfiguration } = require('../scripts/configure-action')
const { directRuntimeActionUrls } = require('../scripts/build-admin-web')

const environment = {
  WORKFRONT_HOST: 'tenant.my.workfront.adobe.com',
  IMS_ORG_ID: '000000000000000000000001@AdobeOrg',
  OAUTH_WEB_CLIENT_ID: 'synthetic-web-client',
  OAUTH_SPA_CLIENT_ID: 'synthetic-spa-client',
  WORKFRONT_OWNER_NAMESPACE: 'synthetic-runtime-namespace'
}

test('build configuration requires explicit deployment identifiers instead of original-tenant fallbacks', () => {
  for (const key of Object.keys(environment)) {
    for (const value of [undefined, '']) {
      assert.throws(() => prepareConfiguration({ ...environment, [key]: value }), { code: 'CONFIGURATION_ERROR' })
    }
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
