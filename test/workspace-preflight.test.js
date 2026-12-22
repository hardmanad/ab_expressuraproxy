const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createHash } = require('node:crypto')
const { identity, assertInstallation } = require('../actions/fixed-installation')
const { prepareConfiguration } = require('../scripts/configure-action')
const { preflightInstallation: inspect, failureResult, createAction } = require('../actions/installation-preflight')
const { withDatabase } = require('../actions/database/connection')
const { COLLECTIONS } = require('../actions/database/schema')
const { ProxyError } = require('../actions/approval-proxy/validation')
const { integration } = require('./helpers/database-integration')
const { databaseHarness, initializeAuthority } = require('./helpers/database-workflows')
const { deployPreflight } = require('../scripts/deploy-preflight')
const fs = require('node:fs')
const path = require('node:path')

const environment = {
  SERVICE_MODE: 'multiTenant', AIO_runtime_namespace: 'synthetic-production',
  AIO_runtime_auth: 'synthetic-private-runtime-auth', WORKFRONT_OWNER_NAMESPACE: 'synthetic-production',
  WORKFRONT_HOST: 'customer.my.workfront.adobe.com', IMS_ORG_ID: '0'.repeat(24) + '@AdobeOrg',
  OAUTH_WEB_CLIENT_ID: 'synthetic-web', OAUTH_SPA_CLIENT_ID: 'synthetic-spa',
  ADOBE_S2S_CLIENT_ID: 'synthetic-db', ADOBE_S2S_CLIENT_SECRET: 'synthetic-private-db-secret',
  ADOBE_S2S_SCOPES: 'openid,AdobeID', AIO_DB_REGION: 'amer'
}
const config = prepareConfiguration(environment)['workfront-proxy']

function preflightInstallation (environment, namespace, dependencies = {}) {
  return inspect(prepareConfiguration(environment)['workfront-proxy'], namespace, {
    runtime: { __OW_NAMESPACE: environment.AIO_runtime_namespace, __OW_ACTIVATION_ID: 'synthetic-activation' },
    ...dependencies
  })
}

function harness (data, entries = {}) {
  let writes = 0
  let current = data ? { data, etag: '"synthetic"' } : null
  const files = { list: async prefix => entries[prefix] ?? [] }
  const installationStore = {
    files, read: async () => current,
    put: async data => { writes++; current = { data, etag: '"next"' } }
  }
  return { dependencies: { files, installationStore }, writes: () => writes }
}

test('preflight checks a matching initialized publisher without any marker writes', async () => {
  const h = harness({ ...identity(config), state: 'ready' })
  const result = await preflightInstallation(environment, environment.AIO_runtime_namespace, h.dependencies)
  assert.equal(result.installationCompatible, true)
  assert.equal(result.profileMarker, 'present')
  assert.equal(h.writes(), 0)
})

test('preflight permits compatible marker adoption without creating it; normal startup still creates it', async () => {
  const scope = createHash('sha256').update(config.ownerNamespace).digest('hex')
  const h = harness(null, { 'tenant-registry/v1/': [{ name: `tenant-registry/v1/${scope}/organizations/synthetic.json` }] })
  const result = await preflightInstallation(environment, environment.AIO_runtime_namespace, h.dependencies)
  assert.equal(result.installationCompatible, true)
  assert.equal(result.markerWouldBeCreated, true)
  assert.equal(await h.dependencies.installationStore.read(), null)
  assert.equal(h.writes(), 0)
  await assertInstallation(config, h.dependencies)
  assert.equal(h.writes(), 1)
  assert.equal((await h.dependencies.installationStore.read()).data.serviceMode, 'multiTenant')
})

test('preflight rejects profile mode and namespace changes with non-secret field diagnostics', async () => {
  for (const changed of [{ serviceMode: 'singleTenant' }, { ownerNamespace: 'another-owner' }, { runtimeNamespace: 'another-runtime' }]) {
    const h = harness({ ...identity(config), state: 'ready', ...changed })
    await assert.rejects(preflightInstallation(environment, environment.AIO_runtime_namespace, h.dependencies), error => {
      const result = failureResult(error)
      assert.equal(result.installationCompatible, false)
      assert.equal(result.error.installationCheck, 'profile-identity')
      assert.deepEqual(result.error.mismatchedFields, Object.keys(changed))
      return true
    })
    assert.equal(h.writes(), 0)
  }
})

test('preflight detects the legacy-files and foreign-registry cases without modifying retained data', async () => {
  for (const prefix of ['workfront-proxy/', 'workfront-versioning/', 'oauth-session/v1/', 'workfront-deletions/', 'tenant-registry/v1/']) {
    const entries = { [prefix]: [{ name: `${prefix}retained.json` }] }
    const h = harness(null, entries)
    await assert.rejects(preflightInstallation(environment, environment.AIO_runtime_namespace, h.dependencies), error => {
      const result = failureResult(error)
      assert.equal(result.installationCompatible, false)
      assert.equal(result.error.installationCheck, prefix === 'tenant-registry/v1/' ? 'registry-ownership' : 'legacy-files')
      if (prefix !== 'tenant-registry/v1/') assert.deepEqual(result.error.legacyPrefixes, [{ prefix, count: 1 }])
      else assert.equal(result.error.conflictingRegistryEntries, 1)
      return true
    })
    assert.equal(await h.dependencies.installationStore.read(), null)
    assert.equal(h.writes(), 0)
    assert.equal(entries[prefix].length, 1)
  }
})

test('preflight refuses missing or mismatched target namespaces before accessing storage', async () => {
  const dependencies = {
    runtime: { __OW_NAMESPACE: environment.AIO_runtime_namespace, __OW_ACTIVATION_ID: 'synthetic-activation' },
    get files () { assert.fail('No storage access for an unconfirmed namespace') }
  }
  for (const namespace of [undefined, 'another-production']) {
    await assert.rejects(inspect(config, namespace, dependencies),
      { code: namespace === undefined ? 'PREFLIGHT_NAMESPACE_REQUIRED' : 'PREFLIGHT_NAMESPACE_MISMATCH' })
  }
})

test('private preflight rejects configuration overrides and builds for another namespace before storage access', async () => {
  const dependencies = {
    runtime: { __OW_NAMESPACE: environment.AIO_runtime_namespace, __OW_ACTIVATION_ID: 'synthetic-activation' },
    get files () { assert.fail('No storage access for invalid preflight input') }
  }
  const action = createAction(config, dependencies)
  for (const input of [null, [], { expectedNamespace: environment.AIO_runtime_namespace, serviceMode: 'singleTenant' }]) {
    const overridden = await action(input)
    assert.equal(overridden.installationCompatible, null)
    assert.equal(overridden.error.code, 'INVALID_INPUT')
  }
  const wrongBuild = await createAction({ ...config, runtimeNamespace: 'another-build' }, dependencies)({
    expectedNamespace: environment.AIO_runtime_namespace
  })
  assert.equal(wrongBuild.installationCompatible, null)
  assert.equal(wrongBuild.error.code, 'PREFLIGHT_CONFIGURATION_NAMESPACE_MISMATCH')
})

test('unverified inventories and credential failures are inconclusive, not compatible, and do not expose secrets', async () => {
  const h = harness(null, { 'workfront-proxy/': {} })
  await assert.rejects(preflightInstallation(environment, environment.AIO_runtime_namespace, h.dependencies), error => {
    assert.equal(failureResult(error).installationCompatible, null)
    return true
  })
  const result = failureResult(Object.assign(new Error(environment.AIO_runtime_auth), { code: 'ERROR_BAD_CREDENTIALS' }))
  assert.equal(result.installationCompatible, null)
  assert.equal(result.error.code, 'ERROR_BAD_CREDENTIALS')
  assert.equal(JSON.stringify(result).includes(environment.AIO_runtime_auth), false)
  assert.equal(h.writes(), 0)
})

async function databasePreflight (h, overrides = {}, parameters = {}) {
  const selected = { ...h.config, runtimeNamespace: h.config.ownerNamespace }
  const installation = harness({ ...identity(selected), state: 'ready',
    tenantId: h.ctx.tenantId, connectionId: h.ctx.connectionId, customerId: h.ctx.customerId })
  installation.dependencies.installationStore.files = h.files
  h.files.list ??= async prefix => [...h.metadata.keys()].filter(key => key.startsWith(prefix)).map(name => ({ name }))
  const before = structuredClone([...h.metadata])
  const rows = structuredClone([...h.collections])
  const start = h.calls.length
  h.hooks.afterFilePut = () => assert.fail('No Files metadata writes during preflight')
  h.hooks.beforeInsert = h.hooks.beforeUpdate = h.hooks.beforeDelete = () => assert.fail('No Database writes during preflight')
  const result = await createAction(selected, { ...h.deps,
    installationStore: installation.dependencies.installationStore,
    runtime: { __OW_NAMESPACE: selected.runtimeNamespace, __OW_ACTIVATION_ID: 'synthetic-activation' },
    ...overrides
  })({ expectedNamespace: selected.runtimeNamespace, ...parameters })
  assert.equal(installation.writes(), 0)
  assert.deepEqual([...h.metadata], before)
  assert.deepEqual([...h.collections], rows)
  assert.ok(h.calls.slice(start).every(call => call.method === 'findOne' || (call.method === 'find' && call.limit === 1)))
  assert.equal(result.writesPerformed, false)
  return result
}

test('database preflight checks every registered state and authority without Files or Database writes', async () => {
  const h = await integration()
  await h.cutover()
  const second = await h.registry.beginConnection({
    organizationId: '2'.padStart(24, '0') + '@AdobeOrg', customerId: '2'.padStart(32, '0'),
    host: 'customer2.my.workfront.adobe.com'
  })
  const suspended = await h.registry.beginConnection({
    organizationId: '3'.padStart(24, '0') + '@AdobeOrg', customerId: '3'.padStart(32, '0'),
    host: 'customer3.my.workfront.adobe.com'
  })
  await h.registry.activateConnection(suspended.organizationId, suspended.connectionId)
  await initializeAuthority(h.client, h.config, suspended, h.registry, h.files, h.fetch)
  await h.registry.suspendConnection(suspended.organizationId, suspended.connectionId)
  const result = await databasePreflight(h)
  assert.equal(result.installationCompatible, true)
  assert.equal(result.database.bindingVerified, true)
  assert.equal(result.database.indexesReady, true)
  assert.equal(result.database.tenantCount, 3)
  assert.equal(result.databaseAuthorityInspected, true)
  assert.equal(result.databaseCompatible, true)
  assert.deepEqual(result.database.tenants.map(tenant => [tenant.connectionState, tenant.authorityVerified]).sort(),
    [['active', true], ['pending', null], ['suspended', true]])
  assert.equal(result.database.tenants.find(tenant => tenant.organizationId === second.organizationId).authorityRequired, false)
})

test('fixed installations use the same read-only Database authority checks without rewriting their profile', async () => {
  for (const mismatch of [false, true]) {
    const h = await integration()
    await h.cutover()
    h.config = prepareConfiguration({ ...environment, SERVICE_MODE: 'singleTenant',
      WORKFRONT_OWNER_NAMESPACE: h.config.ownerNamespace, AIO_runtime_namespace: h.config.ownerNamespace,
      WORKFRONT_HOST: mismatch ? 'other.my.workfront.adobe.com' : h.ctx.host, IMS_ORG_ID: h.ctx.organizationId })['workfront-proxy']
    const result = await databasePreflight(h)
    assert.equal(result.installationCompatible, true)
    assert.equal(result.databaseCompatible, !mismatch)
    assert.equal(result.serviceMode, 'singleTenant')
    if (mismatch) assert.equal(result.database.tenants[0].error.code, 'FIXED_BINDING_MISMATCH')
  }
})

test('matching Database authority is compatible; missing indexes remain incompatible without automatic setup', async () => {
  const h = await integration()
  await h.cutover()
  assert.equal((await databasePreflight(h)).databaseCompatible, true)
  h.collections.get(COLLECTIONS.events).indexes.pop()
  const result = await databasePreflight(h)
  assert.equal(result.databaseCompatible, false)
  assert.equal(result.database.indexesReady, false)
  assert.ok(result.database.missing.some(name => name.startsWith(COLLECTIONS.events)))
  assert.equal(result.database.tenants[0].authorityVerified, true)
})

test('private default inputs are accepted but never included in the preflight report', async () => {
  const h = await integration()
  await h.cutover()
  const defaults = Object.fromEntries(['ADOBE_S2S_CLIENT_ID', 'ADOBE_S2S_CLIENT_SECRET', 'ADOBE_S2S_SCOPES', 'IMS_ORG_ID']
    .map(key => [key, environment[key]]))
  defaults.ADOBE_S2S_CLIENT_ID = 'private-default-client-id-never-returned'
  const result = await databasePreflight(h, {}, defaults)
  assert.equal(result.databaseCompatible, true)
  assert.equal(JSON.stringify(result).includes(environment.ADOBE_S2S_CLIENT_SECRET), false)
  assert.equal(JSON.stringify(result).includes(defaults.ADOBE_S2S_CLIENT_ID), false)
})

test('missing, mismatched and fenced tenant authority never passes Database preflight', async () => {
  for (const change of ['missing', 'mismatched', 'unverified', 'fenced']) {
    const h = await integration()
    const id = await h.cutover()
    if (change === 'missing') h.collections.get(COLLECTIONS.controls).records.clear()
    if (change === 'mismatched' || change === 'unverified') {
      for (const row of h.collections.get(COLLECTIONS.controls).records.values()) {
        const value = { ...row.value, ...(change === 'mismatched'
          ? { migrationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } : { verified: false }) }
        Object.assign(row, h.repository.record('controls', 'authority', undefined, value, row.revision))
      }
    }
    if (change === 'fenced') {
      const marker = [...h.metadata].find(([, record]) => JSON.parse(record.body).migration?.id === id)
      assert.ok(marker, 'The fixture must contain an immutable authority marker')
      const value = JSON.parse(marker[1].body)
      value.migration.phase = 'fenced'
      marker[1].body = JSON.stringify(value)
    }
    const result = await databasePreflight(h)
    assert.equal(result.installationCompatible, true)
    assert.equal(result.databaseCompatible, false, change)
    assert.equal(result.database.tenants[0].error.code, 'DATABASE_CUTOVER_REQUIRED')
  }
})

test('invalid customer claims are incompatible and incomplete inventories are inconclusive', async () => {
  const h = await integration()
  await h.cutover()
  h.metadata.delete(h.registry.customerKey(h.ctx.customerId))
  const invalid = await databasePreflight(h)
  assert.equal(invalid.databaseCompatible, false)
  assert.equal(invalid.database.tenants[0].error.code, 'TENANT_REGISTRY_INVALID')
  for (const inventory of [{}, [{ name: 'unrelated.json' }]]) {
    h.files.list = async () => inventory
    const incomplete = await databasePreflight(h)
    assert.equal(incomplete.databaseCompatible, null)
    assert.equal(incomplete.databaseAuthorityInspected, false)
    assert.equal(incomplete.database.error.code, 'PREFLIGHT_REGISTRY_INVENTORY_INVALID')
  }
})

test('Database binding diagnostics preserve installation compatibility without exposing private credentials', async () => {
  const client = databaseHarness().client
  const credentials = Object.fromEntries(['ADOBE_S2S_CLIENT_ID', 'ADOBE_S2S_CLIENT_SECRET', 'ADOBE_S2S_SCOPES', 'IMS_ORG_ID']
    .map(key => [key, environment[key]]))
  for (const [changed, check] of [
    [{ ADOBE_S2S_CLIENT_ID: 'wrong-client' }, 'credentials.client'],
    [{ IMS_ORG_ID: '1'.repeat(24) + '@AdobeOrg' }, 'credentials.organization'],
    [{ ADOBE_S2S_SCOPES: 'openid' }, 'credentials.scopes'],
    [{ ADOBE_S2S_CLIENT_SECRET: '' }, 'credentials.secret']
  ]) {
    const installation = harness({ ...identity(config), state: 'ready' })
    const runtime = { __OW_NAMESPACE: config.runtimeNamespace, __OW_ACTIVATION_ID: 'synthetic-activation' }
    const result = await createAction(config, { ...installation.dependencies, runtime,
      databaseSession: work => withDatabase(config.database, { ...credentials, ...changed }, work, {
        runtime, generateAccessToken: () => assert.fail('Binding mismatches must not request tokens')
      })
    })({ expectedNamespace: config.runtimeNamespace })
    assert.equal(result.installationCompatible, true)
    assert.equal(result.databaseCompatible, false)
    assert.equal(result.databaseAuthorityInspected, false)
    assert.equal(result.database.error.code, 'DATABASE_BINDING_INVALID')
    assert.equal(result.database.error.bindingCheck, check)
    assert.equal(JSON.stringify(result).includes(environment.ADOBE_S2S_CLIENT_SECRET), false)
    assert.equal(installation.writes(), 0)
  }
  const h = await integration()
  const unavailable = await databasePreflight(h, {
    databaseSession: async () => { throw new ProxyError(503, 'DATABASE_UNAVAILABLE', 'Database access could not be verified.') }
  })
  assert.equal(unavailable.databaseCompatible, null)
  assert.equal(unavailable.database.error.code, 'DATABASE_UNAVAILABLE')
  const incomplete = await databasePreflight(h, { databaseSession: async () => {} })
  assert.equal(incomplete.databaseCompatible, null)
  assert.equal(incomplete.database.error.code, 'PREFLIGHT_DATABASE_INSPECTION_INCOMPLETE')
})

test('Database preflight detects Runtime and returned SDK workspace mismatches before connecting', async () => {
  const credentials = Object.fromEntries(['ADOBE_S2S_CLIENT_ID', 'ADOBE_S2S_CLIENT_SECRET', 'ADOBE_S2S_SCOPES', 'IMS_ORG_ID']
    .map(key => [key, environment[key]]))
  for (const check of ['runtime.namespace', 'database.namespace', 'database.region']) {
    const h = harness({ ...identity(config), state: 'ready' })
    const runtime = { __OW_NAMESPACE: config.runtimeNamespace, __OW_ACTIVATION_ID: 'synthetic-activation' }
    const result = await createAction(config, { ...h.dependencies, runtime,
      databaseSession: work => withDatabase(config.database, credentials, work, {
        runtime: { ...runtime, ...(check === 'runtime.namespace' ? { __OW_NAMESPACE: 'another-workspace' } : {}) },
        generateAccessToken: async () => ({ access_token: 'synthetic-token' }),
        libDb: { init: async () => ({
          region: check === 'database.region' ? 'emea' : config.database.region,
          runtimeNamespace: check === 'database.namespace' ? 'another-workspace' : config.database.namespace,
          connect: () => assert.fail('Mismatched bindings must not connect')
        }) }
      })
    })({ expectedNamespace: config.runtimeNamespace })
    assert.equal(result.installationCompatible, true)
    assert.equal(result.databaseCompatible, false)
    assert.equal(result.database.error.bindingCheck, check)
    assert.equal(h.writes(), 0)
  }
})

test('checker-only deployment attaches private defaults securely and cleans up on success or failure', () => {
  const applicationEnvironment = { ...environment }
  delete applicationEnvironment.AIO_runtime_auth
  for (const status of [0, 1]) {
    let parameterFile
    let calls = 0
    const execute = () => deployPreflight(applicationEnvironment, environment.AIO_runtime_namespace, { config,
      spawnSync: (command, args, options) => {
        calls++
        assert.equal(command, 'aio')
        assert.equal(options.env.WHISK_AUTH, process.env.WHISK_AUTH)
        assert.equal(options.env.AIO_RUNTIME_AUTH, process.env.AIO_RUNTIME_AUTH)
        assert.equal(options.env.AIO_RUNTIME_NAMESPACE, environment.AIO_runtime_namespace)
        if (calls === 1) {
          assert.deepEqual(args, ['runtime', 'namespace', 'list', '--json'])
          return { status: 0, stdout: JSON.stringify([environment.AIO_runtime_namespace]) }
        }
        assert.deepEqual(args.slice(0, 4), ['runtime', 'action', 'update', 'expressuraproxy/installation-preflight'])
        assert.equal(args.includes('--use-runtime-auth'), false)
        parameterFile = args[args.indexOf('--param-file') + 1]
        assert.equal(fs.statSync(parameterFile).mode & 0o777, 0o600)
        assert.equal(fs.statSync(path.dirname(parameterFile)).mode & 0o777, 0o700)
        const defaults = JSON.parse(fs.readFileSync(parameterFile, 'utf8'))
        assert.equal(defaults.ADOBE_S2S_CLIENT_SECRET, environment.ADOBE_S2S_CLIENT_SECRET)
        assert.equal(defaults.ADOBE_S2S_CLIENT_ID, environment.ADOBE_S2S_CLIENT_ID)
        assert.equal(JSON.stringify(args).includes(environment.ADOBE_S2S_CLIENT_SECRET), false)
        assert.equal(JSON.stringify(args).includes(environment.AIO_runtime_auth), false)
        return { status, stdout: JSON.stringify({ namespace: `${environment.AIO_runtime_namespace}/expressuraproxy`,
          parameters: defaults }), stderr: environment.ADOBE_S2S_CLIENT_SECRET }
      }
    })
    if (status === 0) {
      const result = execute()
      assert.equal(result.credentialDefaultsAttached, true)
      assert.equal(JSON.stringify(result).includes(environment.ADOBE_S2S_CLIENT_SECRET), false)
    } else assert.throws(execute, { code: 'PREFLIGHT_ACTION_UPLOAD_FAILED', exitStatus: 1 })
    assert.equal(calls, 2)
    assert.equal(fs.existsSync(parameterFile), false)
    assert.equal(fs.existsSync(path.dirname(parameterFile)), false)
  }
})

test('checker deployment reports namespace lookup failures without exposing raw CLI output', () => {
  for (const result of [
    { status: 2, stderr: environment.ADOBE_S2S_CLIENT_SECRET },
    { status: null, error: Object.assign(new Error(environment.AIO_runtime_auth), { code: 'ENOENT' }) }
  ]) {
    let calls = 0
    assert.throws(() => deployPreflight(environment, environment.AIO_runtime_namespace, { config,
      spawnSync: () => { calls++; return result }
    }), error => {
      assert.equal(error.code, 'PREFLIGHT_NAMESPACE_LOOKUP_FAILED')
      if (result.status === 2) assert.equal(error.exitStatus, 2)
      else assert.equal(error.executionError, 'ENOENT')
      assert.equal(JSON.stringify(error).includes(environment.ADOBE_S2S_CLIENT_SECRET), false)
      assert.equal(JSON.stringify(error).includes(environment.AIO_runtime_auth), false)
      return true
    })
    assert.equal(calls, 1)
  }
})

test('checker-only deployment rejects wrong build, environment or actual Runtime credentials before uploading', () => {
  const forbidden = () => assert.fail('No CLI call for an invalid local target')
  assert.throws(() => deployPreflight(environment, 'other-workspace', { config, spawnSync: forbidden }), { code: 'PREFLIGHT_NAMESPACE_MISMATCH' })
  assert.throws(() => deployPreflight(environment, environment.AIO_runtime_namespace,
    { config: { ...config, runtimeNamespace: 'another-build' }, spawnSync: forbidden }), { code: 'PREFLIGHT_BUILD_CONFIGURATION_MISMATCH' })
  const wrongClient = prepareConfiguration({ ...environment, ADOBE_S2S_CLIENT_ID: 'other-client' })['workfront-proxy']
  assert.throws(() => deployPreflight(environment, environment.AIO_runtime_namespace,
    { config: wrongClient, spawnSync: forbidden }), { code: 'PREFLIGHT_BUILD_CONFIGURATION_MISMATCH' })
  let calls = 0
  assert.throws(() => deployPreflight(environment, environment.AIO_runtime_namespace, { config,
    spawnSync: () => {
      calls++
      return { status: 0, stdout: JSON.stringify(['other-workspace']) }
    }
  }), { code: 'PREFLIGHT_DEPLOY_NAMESPACE_MISMATCH' })
  assert.equal(calls, 1)
})
