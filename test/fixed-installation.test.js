const assert = require('node:assert/strict')
const { test } = require('node:test')
const { randomUUID } = require('node:crypto')
const { deletionHarness, TOKEN } = require('./helpers/tenant-deletion')
const { metadata } = require('./helpers/database-workflows')
const { prepareDatabaseConfiguration } = require('../actions/database/configuration')
const { identity, installationStore, assertInstallation, setupFixed } = require('../actions/fixed-installation')
const { createAction } = require('../actions/workfront-proxy')
const { createAction: approvalAction } = require('../actions/approval-proxy')
const { execute: cleanup } = require('../actions/fixed-installation-cleanup')
const { withSelectedRepository } = require('../actions/database/routing')
const { EXECUTION_DRAIN_MS } = require('../actions/tenant-deletion-storage')
const { COLLECTIONS } = require('../actions/database/schema')

async function fixedHarness (ready = false) {
  const h = await deletionHarness({ databaseReady: ready })
  h.config = { ...h.config, serviceMode: 'singleTenant', host: h.ctx.host, imsOrg: h.ctx.organizationId,
    runtimeNamespace: h.config.ownerNamespace, database: prepareDatabaseConfiguration({
      SERVICE_MODE: 'singleTenant', AIO_DB_REGION: 'amer', WORKFRONT_OWNER_NAMESPACE: h.config.ownerNamespace,
      IMS_ORG_ID: h.ctx.organizationId, ADOBE_S2S_CLIENT_ID: 'synthetic-db-client',
      ADOBE_S2S_CLIENT_SECRET: 'synthetic-private-secret', ADOBE_S2S_SCOPES: 'openid,AdobeID'
    }) }
  const previousProvider = h.provider
  h.tokens = new Map()
  h.provider = async (url, options) => {
    if (options.method === 'POST' && new URL(url).pathname.endsWith('/subscriptions')) {
      const input = JSON.parse(options.body)
      const id = randomUUID()
      h.tokens.set(id, input.authToken)
      h.remote.set(id, { id, version: 'v2', customerId: h.ctx.customerId, objId: null,
        objCode: input.objCode, eventType: input.eventType, url: input.url,
        authToken: '****' + input.authToken.slice(-4),
        subscription_url: { url: input.url, disabled_at: null, frozen_at: null } })
      h.remoteCalls.push({ method: 'POST', url: String(url) })
      return new Response(JSON.stringify({ id, version: 'v2' }), {
        status: 201, headers: { 'Content-Type': 'application/json' }
      })
    }
    if (new URL(url).pathname.includes('/PROJ/')) {
      return new Response(JSON.stringify({ data: { ID: 'c'.repeat(32), name: 'Synthetic', esmID: 'synthetic-esm' } }),
        { headers: { 'Content-Type': 'application/json' } })
    }
    return previousProvider(url, options)
  }
  h.dependencies = { ...h.dependencies, fetch: h.provider, subscriptionKey: 'f'.repeat(64) }
  h.binding = { ...h.binding, isAdmin: true }
  h.installation = await installationStore(h.config, h.dependencies)
  if (ready) {
    await h.cutover()
    await h.provisionManaged()
    await h.installation.put({ ...identity(h.config), state: 'ready', tenantId: h.ctx.tenantId,
      connectionId: h.ctx.connectionId, customerId: h.ctx.customerId }, null)
  } else h.metadata.clear()
  h.action = createAction(h.config, h.dependencies)
  const parameters = h.params
  h.params = body => {
    const params = parameters(body)
    params.__ow_headers['x-gw-ims-org-id'] = h.config.imsOrg
    params.__ow_headers['x-workfront-access-token'] = params.__ow_headers.authorization.replace(/^Bearer /, '')
    return params
  }
  return h
}

test('fixed profiles require complete Database configuration and reject publisher administration', async () => {
  const { prepareConfiguration } = require('../scripts/configure-action')
  const environment = { SERVICE_MODE: 'singleTenant', WORKFRONT_HOST: 'customer.my.workfront.adobe.com',
    IMS_ORG_ID: '0'.repeat(24) + '@AdobeOrg', WORKFRONT_OWNER_NAMESPACE: 'synthetic-fixed',
    OAUTH_WEB_CLIENT_ID: 'synthetic-web', OAUTH_SPA_CLIENT_ID: 'synthetic-spa',
    ADOBE_S2S_CLIENT_ID: 'synthetic-db', ADOBE_S2S_CLIENT_SECRET: 'synthetic-private',
    ADOBE_S2S_SCOPES: 'openid,AdobeID', AIO_DB_REGION: 'amer' }
  const configs = prepareConfiguration(environment)
  for (const key of ['ADOBE_S2S_CLIENT_ID', 'ADOBE_S2S_CLIENT_SECRET', 'ADOBE_S2S_SCOPES', 'AIO_DB_REGION']) {
    assert.throws(() => prepareConfiguration({ ...environment, [key]: '' }))
  }
  assert.throws(() => prepareConfiguration({ ...environment, PUBLISHER_ADMIN_USERS: '[]' }), /Publisher administration/)
  assert.equal(configs['oauth-session'].tenantSetup.serviceMode, 'singleTenant')
  assert.equal(configs['workfront-proxy'].database.configured, true)
  assert.equal(configs['workfront-proxy'].tenantSubmissions, 'experimental-registration-v1')
})

test('fresh fixed setup is admin-only and opens no normal read, history, upload or approval before complete setup', async () => {
  const h = await fixedHarness()
  for (const body of [
    { operation: 'getTenantContext' }, { operation: 'getSubmissionGroup', tokenType: 'Bearer', groupId: randomUUID() }, metadata(),
    { operation: 'apiRequest', tokenType: 'Bearer', method: 'GET', path: 'PROJ/search' }
  ]) {
    const response = await h.action(h.params(body))
    assert.equal(response.statusCode, 409)
    assert.equal(response.body.error.code, 'FIXED_SETUP_REQUIRED')
  }
  const approval = await approvalAction(h.config, h.dependencies)(h.params({ operation: 'listTemplates' }))
  assert.equal(approval.body.error.code, 'FIXED_SETUP_REQUIRED')
  h.isAdmin = false
  assert.equal((await h.action(h.params({ operation: 'getFixedSetupStatus' }))).body.data.ready, false)
  assert.equal((await h.action(h.params({ operation: 'setupFixed' }))).body.error.code, 'WORKFRONT_ADMIN_REQUIRED')
  assert.equal(h.metadata.size, 0)
  h.isAdmin = true
  const setup = await h.action(h.params({ operation: 'setupFixed' }))
  assert.equal(setup.statusCode, 200, JSON.stringify(setup.body))
  assert.equal(setup.body.data.serviceMode, 'singleTenant')
  assert.equal(h.remote.size, 2)
  assert.equal((await h.installation.read()).data.state, 'ready')
  const repeated = await h.action(h.params({ operation: 'setupFixed' }))
  assert.equal(repeated.statusCode, 200, JSON.stringify(repeated.body))
  assert.equal(repeated.body.data.connectionId, setup.body.data.connectionId)
  assert.equal(h.remote.size, 2)
  assert.equal((await h.action(h.params({ operation: 'connectFixed' }))).statusCode, 200)
  assert.equal((await h.action(h.params({ operation: 'checkTenantSubscriptionHealth' }))).statusCode, 200)
  assert.equal((await h.action(h.params({ operation: 'getTenantSubscriptionStatus' }))).statusCode, 200)
  h.isAdmin = false
  assert.equal((await h.action(h.params({ operation: 'repairTenantSubscriptions' }))).body.error.code, 'WORKFRONT_ADMIN_REQUIRED')
})

test('fixed installation rejects request overrides, legacy records and immutable binding changes without mutation', async () => {
  const h = await fixedHarness()
  for (const operation of ['setupFixed', 'connectFixed', 'getFixedSetupStatus', 'getFixedCleanup',
    'checkTenantSubscriptionHealth', 'repairTenantSubscriptions']) {
    assert.equal((await h.action(h.params({ operation, host: h.config.host }))).body.error.code, 'INVALID_INPUT')
  }
  h.metadata.set('workfront-proxy/control/uploads.json', { body: '{"uploads":[]}', etag: '"legacy"' })
  assert.equal((await h.action(h.params({ operation: 'setupFixed' }))).body.error.code, 'LEGACY_INSTALLATION_DATA_DETECTED')
  assert.equal(h.remote.size, 0)
  const ready = await fixedHarness(true)
  for (const changed of [
    { serviceMode: 'multiTenant' }, { host: 'foreign.my.workfront.adobe.com' },
    { imsOrg: 'f'.repeat(24) + '@AdobeOrg', database: { ...ready.config.database, organizationId: 'f'.repeat(24) + '@AdobeOrg' } },
    { ownerNamespace: 'another-namespace' },
    { runtimeNamespace: 'another-runtime', database: { ...ready.config.database, namespace: 'another-runtime' } }
  ]) {
    await assert.rejects(assertInstallation({ ...ready.config, ...changed }, ready.dependencies),
      { code: 'INSTALLATION_CONFIGURATION_MISMATCH' })
  }
  const databaseLegacy = await fixedHarness()
  await (await databaseLegacy.client.collection(COLLECTIONS.controls)).insertOne({ _id: 'legacy', environment: 'foreign' })
  assert.equal((await databaseLegacy.action(databaseLegacy.params({ operation: 'setupFixed' }))).body.error.code, 'LEGACY_INSTALLATION_DATA_DETECTED')
  assert.equal(await databaseLegacy.installation.read(), null)
})

test('fixed setup retries interrupted enrollment and lost subscription acknowledgement on the original connection', async () => {
  const h = await fixedHarness()
  h.dependencies.initializeDatabaseEnrollment = async () => {
    throw new (require('../actions/approval-proxy/validation').ProxyError)(503, 'DATABASE_CONFIGURATION_INVALID', 'Synthetic enrollment failure')
  }
  const failed = await createAction(h.config, h.dependencies)(h.params({ operation: 'setupFixed' }))
  assert.equal(failed.body.error.code, 'DATABASE_CONFIGURATION_INVALID')
  const reserved = (await h.registry.organization(h.config.imsOrg)).data.connectionId
  assert.equal((await h.installation.read()).data.state, 'initializing')
  h.dependencies.initializeDatabaseEnrollment = undefined
  const provider = h.provider
  let lost = false
  h.dependencies.fetch = async (url, options) => {
    const response = await provider(url, options)
    if (options.method === 'POST' && new URL(url).pathname.endsWith('/subscriptions') &&
        JSON.parse(options.body).objCode === 'DOCV' && !lost) {
      lost = true
      throw Object.assign(new Error('lost acknowledgement'), { code: 'ECONNRESET' })
    }
    return response
  }
  const action = createAction(h.config, h.dependencies)
  assert.ok((await action(h.params({ operation: 'setupFixed' }))).statusCode >= 400)
  assert.equal((await h.installation.read()).data.state, 'initializing')
  assert.equal(h.remote.size, 2)
  assert.equal((await action(h.params({ operation: 'connectFixed' }))).body.error.code, 'FIXED_SETUP_REQUIRED')
  const complete = await action(h.params({ operation: 'setupFixed' }))
  assert.equal(complete.statusCode, 200, JSON.stringify(complete.body))
  assert.equal(complete.body.data.connectionId, reserved)
  assert.equal(h.remote.size, 2)
})

test('competing fixed administrator setup converges on one installation and two remote registrations', async () => {
  const h = await fixedHarness()
  await Promise.all([1, 2].map(() => h.action(h.params({ operation: 'setupFixed' }))))
  const original = (await h.registry.organization(h.config.imsOrg)).data.connectionId
  let result
  for (let attempt = 0; attempt < 3; attempt++) {
    result = await h.action(h.params({ operation: 'setupFixed' }))
    if (result.statusCode === 200) break
  }
  assert.equal(result.statusCode, 200, JSON.stringify(result.body))
  assert.equal(result.body.data.connectionId, original)
  assert.equal(h.remote.size, 2)
})

test('fixed webhook admission remains durable during uninstall and never acknowledges missing Database', async () => {
  const { createWebhook } = require('../actions/workfront-deletions')
  const h = await fixedHarness()
  assert.equal((await h.action(h.params({ operation: 'setupFixed' }))).statusCode, 200)
  const connection = (await h.registry.organization(h.config.imsOrg)).data
  const subscription = [...h.remote.values()].find(item => item.objCode === 'DOCU')
  const { TenantSubscriptionStore } = require('../actions/tenant-subscriptions')
  const store = new TenantSubscriptionStore(h.config, h.files, h.storageFetch)
  const body = { __ow_method: 'post', __ow_path: `/${store.route(connection)}/DOCU`,
    __ow_headers: { authorization: h.tokens.get(subscription.id), 'content-type': 'application/json' },
    __ow_body: Buffer.from(JSON.stringify({ eventType: 'DELETE', customerId: connection.customerId,
      subscriptionId: subscription.id, eventVersion: 'v2', subscriptionVersion: 'v2', newState: {},
      oldState: { ID: 'a'.repeat(32), objCode: 'DOCU' },
      eventTime: { epochSecond: Math.floor(Date.now() / 1000), nano: 0 } })).toString('base64') }
  let result = await cleanup(h.config, h.binding, { operation: 'startFixedCleanup', idempotencyKey: randomUUID() },
    'individual-session', h.dependencies)
  assert.equal(result.phase, 'draining')
  const event = await createWebhook(h.config, '', { ...h.dependencies, fetch: h.storageFetch })(body)
  assert.equal(event.statusCode, 200, JSON.stringify(event.body))
  assert.equal(await (await h.client.collection(COLLECTIONS.events)).countDocuments({ connectionId: connection.connectionId }), 1)
  const recovered = await require('../actions/database/background').runSweep(h.config, h.client,
    { ...h.dependencies, fetch: h.storageFetch, now: undefined })
  assert.equal(recovered.processed, 1, JSON.stringify(recovered))
  assert.equal(await (await h.client.collection(COLLECTIONS.events)).countDocuments({ connectionId: connection.connectionId }), 1)
  const failed = await createWebhook(h.config, '', { ...h.dependencies, fetch: h.storageFetch, databaseSession: undefined })(body)
  assert.equal(failed.statusCode, 503)
  assert.equal(failed.body.error.code, 'DATABASE_UNAVAILABLE')
})

test('fixed routing requires Database authority and never selects legacy Files on a missing marker or unavailable Database', async () => {
  const h = await fixedHarness(true)
  const key = [...h.metadata.keys()].find(key => key.startsWith('tenant-uploads/'))
  const ledger = h.metadata.get(key)
  h.metadata.set(key, { ...ledger, body: JSON.stringify({ ...JSON.parse(ledger.body), migration: undefined }) })
  await assert.rejects(withSelectedRepository(h.config, h.ctx, h.dependencies, () => {}),
    { code: 'DATABASE_CUTOVER_REQUIRED' })
  h.metadata.set(key, ledger)
  await assert.rejects(withSelectedRepository(h.config, h.ctx, { ...h.dependencies, databaseSession: undefined }, () => {}),
    { code: 'DATABASE_UNAVAILABLE' })
})

test('publisher profile marker introduction preserves existing Database authority and registered identities', async () => {
  const h = await require('./helpers/database-integration').integration()
  await h.cutover()
  h.files.list = async prefix => [...h.metadata.keys()].filter(key => key.startsWith(prefix))
  const before = await h.ledger.readAuthority()
  const context = await createAction(h.config, { ...h.deps, enforceInstallation: true })(h.params({ operation: 'getTenantContext' }))
  assert.equal(context.statusCode, 200, JSON.stringify(context.body))
  assert.equal(context.body.data.connectionId, h.ctx.connectionId)
  assert.equal((await (await installationStore(h.config, h.deps)).read()).data.serviceMode, 'multiTenant')
  assert.equal((await withSelectedRepository(h.config, h.ctx, h.deps, repository => repository)).scope.connectionId, h.ctx.connectionId)
  assert.deepEqual(await h.ledger.readAuthority(), before)
})

test('real fixed public routes retain 260 intents and 55 groups beyond legacy history limits', async t => {
  const h = await fixedHarness(true)
  let clock = Date.now()
  t.mock.method(Date, 'now', () => clock)
  for (let index = 0; index < 260; index++) {
    const prepared = await h.action(h.params(metadata()))
    assert.equal(prepared.statusCode, 201, JSON.stringify(prepared.body))
    clock += 121000
    const deleted = await h.action(h.params({ operation: 'deleteUpload', uploadId: prepared.body.data.uploadId }))
    assert.equal(deleted.statusCode, 200, JSON.stringify(deleted.body))
  }
  for (let index = 0; index < 55; index++) {
    const groupId = randomUUID()
    const result = await h.action(h.params({ operation: 'saveSubmissionGroup', tokenType: 'Bearer', groupId,
      expectedRevision: 0, group: { id: groupId, revision: 0, projectId: 'c'.repeat(32), projectName: 'Synthetic',
        sourceDocumentId: 'source', scope: 'currentPage', pageCount: 1, format: 'png', files: [] } }))
    assert.equal(result.statusCode, 200, JSON.stringify(result.body))
  }
  assert.equal(await (await h.client.collection(COLLECTIONS.intents)).countDocuments({ connectionId: h.ctx.connectionId }), 260)
  assert.equal(await (await h.client.collection(COLLECTIONS.groups)).countDocuments({ connectionId: h.ctx.connectionId }), 55)
})

test('fixed Database staged workers use the shared document-confirmed attachment path without repeated writes', async () => {
  const h = await require('./helpers/database-integration').integration()
  await h.cutover()
  const selected = { ...h.config, serviceMode: 'singleTenant', host: h.ctx.host, imsOrg: h.ctx.organizationId }
  const service = await h.service(h.ctx, { authority: false, selected })
  const queued = await h.queue(await h.prepare(service, { ...metadata(), attachment: { projectId: 'c'.repeat(32) } }))
  const outcome = await service.uploads.runWorker(queued.worker)
  assert.equal(outcome.state, 'completed')
  assert.ok(outcome.document.ID)
  const repeated = await service.uploads.runWorker(queued.worker)
  assert.equal(repeated.claimed, false)
  assert.equal(h.providerWrites.filter(kind => kind === 'upload').length, 1)
  assert.equal(h.providerWrites.filter(kind => kind === 'DOCU').length, 1)
  const intent = await service.repository.read('intents', queued.prepared.data.uploadId, { owner: h.ctx.owner })
  assert.equal(intent.value.phase, 'attached')
  assert.equal(intent.value.documentId, outcome.document.ID)
})

test('fixed cleanup is terminal, exact-instance scoped and preserves all local tracking and unrelated subscriptions', async () => {
  const h = await fixedHarness(true)
  const initial = await cleanup(h.config, h.binding, { operation: 'getFixedCleanup' }, 'individual-session', h.dependencies)
  assert.deepEqual(Object.keys(initial).sort(), ['serviceMode', 'workfrontHost', 'imsOrgId', 'jobId', 'phase', 'blockers', 'subscriptionsRemoved'].sort())
  assert.equal(initial.phase, 'idle')
  await assert.rejects(cleanup(h.config, { ...h.binding, isAdmin: false }, { operation: 'getFixedCleanup' },
    'individual-session', h.dependencies), { code: 'WORKFRONT_ADMIN_REQUIRED' })
  h.remote.set('unrelated', { id: 'unrelated', url: 'https://unrelated.example/events', objCode: 'TASK' })
  const key = randomUUID()
  let result = await cleanup(h.config, h.binding, { operation: 'startFixedCleanup', idempotencyKey: key },
    'individual-session', h.dependencies)
  assert.ok(result.jobId)
  assert.ok((await h.action(h.params({ operation: 'connectFixed' }))).statusCode >= 400)
  const collectionsBefore = [...h.collections].map(([name, value]) => [name, value.records.size])
  for (let index = 0; index < 90 && !result.subscriptionsRemoved; index++) {
    h.time += EXECUTION_DRAIN_MS + 1
    result = await cleanup(h.config, h.binding, { operation: 'continueFixedCleanup', jobId: result.jobId },
      'individual-session', h.dependencies)
  }
  assert.equal(result.phase, 'completed', JSON.stringify(result))
  assert.deepEqual([...h.remote.keys()], ['unrelated'])
  assert.deepEqual([...h.collections].map(([name, value]) => [name, value.records.size]), collectionsBefore)
  assert.ok(await h.registry.organization(h.ctx.organizationId))
  assert.ok((await h.installation.read()).data.cleanup)
  assert.equal((await h.action(h.params({ operation: 'setupFixed' }))).body.error.code, 'FIXED_SETUP_REQUIRED')
})

test('fixed remembered sessions use individual OAuth, encrypted connection binding and exact no-host operations', async () => {
  const { createAction: sessionAction } = require('../actions/oauth-session')
  const { SCOPES } = require('../actions/oauth-session/session')
  const h = await fixedHarness(true)
  const config = { ...h.config, clientId: h.config.tenantIdentity.clientIds[0], tenantSetup: h.config }
  const records = new Map()
  let revision = 0
  const store = {
    async get (id) { return records.get(id) },
    async put (id, data, etag) {
      if ((records.get(id)?.etag ?? null) !== etag) return false
      records.set(id, { data: structuredClone(data), etag: String(++revision) })
      return true
    },
    async remove (id) { records.delete(id) }
  }
  let exchanges = 0
  const action = sessionAction(config, { ...h.dependencies, store, fetch: async (url, options) => {
    if (String(url).endsWith('/ims/token/v3')) {
      exchanges++
      return new Response(JSON.stringify({ access_token: TOKEN, refresh_token: 'synthetic-private-refresh',
        token_type: 'Bearer', expires_in: 3600, scope: SCOPES.join(' ') }),
      { headers: { 'Content-Type': 'application/json' } })
    }
    return h.provider(url, options)
  } })
  const params = body => ({ __ow_method: 'post', __ow_headers: { origin: h.config.origins[0], 'content-type': 'application/json' },
    __ow_body: Buffer.from(JSON.stringify(body)).toString('base64'),
    OAUTH_WEB_CLIENT_SECRET: 'synthetic-private-web-secret', OAUTH_TOKEN_ENCRYPTION_KEY: 'a'.repeat(64) })
  const body = { operation: 'exchangeFixed', code: 'synthetic-code', codeVerifier: 'v'.repeat(43),
    redirectUri: 'https://express.adobe.com/static/oauth-redirect.html' }
  assert.equal((await action(params({ ...body, host: config.host }))).body.error.code, 'INVALID_INPUT')
  const result = await action(params(body))
  assert.equal(result.statusCode, 200, JSON.stringify(result.body))
  assert.equal(result.body.data.connection.serviceMode, 'singleTenant')
  assert.equal(result.body.data.connection.connectionId, h.ctx.connectionId)
  assert.equal(result.body.data.access_token, TOKEN)
  assert.ok(!JSON.stringify([...records]).includes('synthetic-private-refresh'))
  assert.equal((await action(params({ operation: 'resumeFixed', sessionId: result.body.data.sessionId }))).statusCode, 200)
  assert.equal(exchanges, 1)
  const before = await h.installation.read()
  await h.installation.put({ ...before.data, state: 'uninstalling' }, before.etag)
  assert.equal((await action(params({ operation: 'resumeFixed', sessionId: result.body.data.sessionId }))).body.error.code, 'FIXED_SETUP_REQUIRED')
  assert.deepEqual((await action(params({ operation: 'disconnectFixed', sessionId: result.body.data.sessionId }))).body.data,
    { disconnected: true })
})

test('fixed cleanup journals unknown removal, reconciles absence without replay and rejects another job', async () => {
  const h = await fixedHarness(true)
  let result = await cleanup(h.config, h.binding, { operation: 'startFixedCleanup', idempotencyKey: randomUUID() },
    'individual-session', h.dependencies)
  await assert.rejects(cleanup(h.config, h.binding, { operation: 'continueFixedCleanup', jobId: randomUUID() },
    'individual-session', h.dependencies), { code: 'FIXED_CLEANUP_CHANGED' })
  for (let index = 0; index < 90 && result.phase !== 'removing'; index++) {
    h.time += EXECUTION_DRAIN_MS + 1
    result = await cleanup(h.config, h.binding, { operation: 'continueFixedCleanup', jobId: result.jobId },
      'individual-session', h.dependencies)
  }
  assert.equal(result.phase, 'removing')
  const provider = h.dependencies.fetch
  let removes = 0
  h.dependencies.fetch = async (url, options) => {
    if (options.method === 'DELETE') {
      removes++
      throw Object.assign(new Error('lost acknowledgement'), { code: 'ECONNRESET' })
    }
    return provider(url, options)
  }
  for (let index = 0; index < 3; index++) {
    result = await cleanup(h.config, h.binding, { operation: 'continueFixedCleanup', jobId: result.jobId },
      'individual-session', h.dependencies)
  }
  assert.equal(removes, 1)
  assert.equal(result.subscriptionsRemoved, false)
  assert.ok(result.blockers.includes('SUBSCRIPTION_OUTCOME_UNKNOWN'))
  h.time += EXECUTION_DRAIN_MS * 10
  result = await cleanup(h.config, h.binding, { operation: 'continueFixedCleanup', jobId: result.jobId },
    'individual-session', h.dependencies)
  assert.equal(removes, 1, 'Elapsed time never authorizes replay of an uncertain DELETE')
  const saved = await h.installation.read()
  const intent = [...saved.data.cleanup.remote.DOCU, ...saved.data.cleanup.remote.DOCV].find(item => item.state === 'intent')
  h.remote.delete(intent.id)
  await cleanup(h.config, h.binding, { operation: 'continueFixedCleanup', jobId: result.jobId },
    'individual-session', h.dependencies)
  assert.equal(removes, 1)
})
