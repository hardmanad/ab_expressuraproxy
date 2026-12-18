const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createHash, randomUUID } = require('node:crypto')
const { Readable } = require('node:stream')
const { TenantUploadStore, MAX_INTENTS, MAX_BYTES } = require('../actions/workfront-proxy/tenant-storage')
const { createTenantUploadService, runTenantUploadWorker } = require('../actions/workfront-proxy/tenant-uploads')
const { ProxyError, parseBody, validateInput } = require('../actions/workfront-proxy/validation')
const { createAction: createApprovalAction } = require('../actions/approval-proxy')
const { createAction: createWorkfrontAction } = require('../actions/workfront-proxy')
const { POLICY } = require('../actions/tenant-readiness')
const { TenantSubscriptionStore } = require('../actions/tenant-subscriptions')
const { tenantDeletionEvidence } = require('../actions/workfront-deletions/processing')
const { TenantVersionStore } = require('../actions/workfront-proxy/tenant-versioning')
const { TenantRegistry, connectionRevision } = require('../actions/tenant-registry')
const { createOffboardingService } = require('../actions/tenant-offboarding')

const config = {
  serviceMode: 'multiTenant', ownerNamespace: 'synthetic-upload-environment',
  host: 'legacy.my.workfront.adobe.com', imsOrg: '0'.repeat(24) + '@AdobeOrg',
  version: '21.0', timeout: 100, origins: ['https://localhost:5241'],
  upload: {
    maxBytes: 1024, capabilitySeconds: 30, allocationSeconds: 900,
    retentionSeconds: 3600, workerMs: 1000, userBytes: 4096,
    orgBytes: 8192, contentTypes: ['image/png']
  }
}
const projectId = 'c'.repeat(32)
const documentId = 'd'.repeat(32)
const documentVersionId = 'e'.repeat(32)
const metadata = () => ({
  operation: 'prepareUpload', fileName: 'export.png', contentType: 'image/png',
  sizeBytes: 3, submissionId: randomUUID()
})
const ready = async () => ({ revision: 'synthetic-readiness-v1', expiresAt: Date.now() + 60000 })
const digest = value => createHash('sha256').update(value).digest('hex')
const inlineMetadata = () => ({ ...metadata(), operation: 'uploadInline', tokenType: 'Bearer',
  attachment: { projectId }, contentBase64: Buffer.from('abc').toString('base64') })

function context (index = 1, subject = 'synthetic-user') {
  const value = {
    tenantId: `tenant-${String(index).padStart(16, '0')}`,
    connectionId: `connection-${String(index).padStart(16, '0')}`,
    organizationId: index.toString(16).padStart(24, '0') + '@AdobeOrg',
    customerId: index.toString(16).padStart(32, '0'), host: `customer${index}.my.workfront.adobe.com`
  }
  return { ...value, owner: digest(JSON.stringify([
    2, config.ownerNamespace, value.tenantId, value.connectionId, value.organizationId, subject
  ])) }
}

function harness () {
  const blobs = new Map()
  const calls = []
  const capabilities = []
  const dispatches = []
  const transfers = []
  const attachments = []
  const tokens = new Map()
  const hooks = {}
  let version = 0
  const save = (key, bytes, copyStatus) => {
    const value = { bytes: Buffer.from(bytes), etag: `"${++version}"`, copyStatus }
    blobs.set(key, value)
    return value
  }

  const files = {
    list: async () => assert.fail('Tenant upload point operations must not enumerate customers or the legacy index'),
    generatePresignURL: async (key, options) => {
      capabilities.push({ key, ...options })
      return `https://storage.example/container/${key}?sp=${options.permissions}&sr=b&se=${encodeURIComponent(
        new Date(Date.now() + options.expiryInSeconds * 1000).toISOString())}`
    },
    createReadStream: async key => {
      calls.push({ key, method: 'STREAM' })
      assert.ok(key.endsWith('/sealed'))
      assert.ok(blobs.has(key))
      return Readable.from([blobs.get(key).bytes])
    }
  }
  const storageFetch = async (url, options) => {
    const key = new URL(url).pathname.slice('/container/'.length)
    calls.push({ key, ...options })
    assert.equal(options.redirect, 'manual')
    assert.equal(options.credentials, 'omit')
    if (hooks.before) {
      const result = await hooks.before(key, options)
      if (result) return result
    }
    const previous = blobs.get(key)
    if (options.method === 'HEAD') return previous
      ? new Response(null, { headers: {
        etag: previous.etag, 'content-length': String(previous.bytes.length),
        ...(previous.copyStatus ? { 'x-ms-copy-status': previous.copyStatus } : {})
      } }) : new Response(null, { status: 404 })
    if (options.method === 'DELETE') {
      blobs.delete(key)
      return new Response(null, { status: 202 })
    }
    if (options.method !== 'PUT') return previous
      ? new Response(previous.bytes, { headers: { etag: previous.etag } }) : new Response(null, { status: 404 })
    if ((options.headers['If-None-Match'] === '*' && previous) ||
        (options.headers['If-Match'] && options.headers['If-Match'] !== previous?.etag)) {
      return new Response(null, { status: 412 })
    }
    let bytes = options.body
    let copyStatus
    if (options.headers['x-ms-copy-source']) {
      const sourceKey = new URL(options.headers['x-ms-copy-source']).pathname.slice('/container/'.length)
      const source = blobs.get(sourceKey)
      if (!source || source.etag !== options.headers['x-ms-source-if-match']) return new Response(null, { status: 412 })
      bytes = source.bytes
      copyStatus = 'success'
    }
    const committed = save(key, bytes, copyStatus)
    if (hooks.afterPut) await hooks.afterPut(key, options)
    return new Response(null, { status: copyStatus ? 202 : 201, headers: { etag: committed.etag } })
  }
  const transfer = async (url, options) => {
    const chunks = []
    for await (const chunk of options.body) chunks.push(chunk)
    transfers.push({ url: String(url), ...options, bytes: Buffer.concat(chunks) })
    return new Response(JSON.stringify({ data: { handle: 'synthetic-handle' } }))
  }
  function service (ctx = context(), options = {}) {
    const selected = options.config ?? config
    const registry = new TenantRegistry(selected, files, storageFetch)
    if (!blobs.has(registry.organizationKey(ctx.organizationId))) {
      const connection = { version: 1, environment: registry.environment,
        ...Object.fromEntries(['organizationId', 'tenantId', 'connectionId', 'customerId', 'host'].map(key => [key, ctx[key]])) }
      save(registry.organizationKey(ctx.organizationId), JSON.stringify({ ...connection, state: 'active' }))
      save(registry.customerKey(ctx.customerId), JSON.stringify(connection))
    }
    const store = new TenantUploadStore(selected, ctx, files, storageFetch)
    const token = 'synthetic-token-' + ctx.owner
    tokens.set(token, ctx)
    const deps = {
      store, fetch: transfer,
      dispatch: async input => { dispatches.push(input); return 'a'.repeat(32) },
      verifyWorker: async token => tokens.get(token),
      authorize: ready,
      rest: async (method, path, query, body, credential) => {
        assert.equal(credential, token)
        if (method === 'GET') {
          assert.equal(path, `PROJ/${projectId}`)
          return { ID: projectId, esmID: 'synthetic-esm' }
        }
        attachments.push({ method, path, query, body })
        return { ID: documentId, currentVersionID: documentVersionId }
      },
      ...options
    }
    return { ctx, store, token, service: createTenantUploadService(selected, ctx, deps), deps }
  }
  async function prepare (s = service(), input = metadata()) {
    const prepared = await s.service.handle(input, s.ctx.owner)
    save(s.store.objectKey(prepared.data.uploadId, 'staging'), 'abc')
    return { ...s, prepared, input }
  }
  async function queue (s) {
    const current = s?.prepared ? s : await prepare(s)
    const finished = await current.service.handle({
      operation: 'finishUpload', uploadId: current.prepared.data.uploadId,
      transferId: randomUUID(), tokenType: 'Bearer'
    }, current.ctx.owner, current.token)
    return { ...current, finished, worker: dispatches.at(-1) }
  }
  async function complete (s) {
    const current = await queue(s)
    assert.equal((await current.service.runWorker(current.worker)).state, 'completed')
    return current
  }
  return { blobs, calls, capabilities, dispatches, transfers, attachments, hooks, files, storageFetch,
    transfer, save, tokens, service, prepare, queue, complete }
}

test('Files inline uploads use the guarded coordinator without staging, dispatch or polling, and duplicate invocations cannot repeat writes', async () => {
  const h = harness()
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const s = h.service(context(), { fetch: async (url, options) => {
    const response = await h.transfer(url, options)
    entered.resolve()
    await release.promise
    return response
  } })
  const input = inlineMetadata()
  const running = s.service.handle(input, s.ctx.owner, s.token)
  await entered.promise
  try {
    await assert.rejects(s.service.handle(input, s.ctx.owner, s.token),
      { code: 'INLINE_UPLOAD_UNCONFIRMED', reconciliationRequired: true })
  } finally { release.resolve() }
  const result = await running
  assert.equal(result.statusCode, 200)
  assert.equal(result.data.submissionId, input.submissionId)
  assert.equal(result.data.document.ID, documentId)
  assert.equal((await s.service.submissionStatus(result.data.uploadId)).phase, 'attached')
  assert.deepEqual(await s.service.handle(input, s.ctx.owner, s.token), result)
  assert.equal(h.transfers.length, 1)
  assert.equal(h.attachments.length, 1)
  assert.ok(h.transfers[0].bytes.includes(Buffer.from('\r\n\r\nabc\r\n')))
  assert.equal(h.dispatches.length, 0)
  assert.equal(h.capabilities.some(item => item.key.includes('/objects/')), false)
  assert.equal(h.calls.some(item => item.key.includes('/objects/')), false)
  const ledger = JSON.stringify((await s.store.read()).data)
  assert.equal(ledger.includes(input.contentBase64), false)
  assert.equal(ledger.includes(s.token), false)
  for (const changes of [{ contentBase64: Buffer.from('xyz').toString('base64') },
    { attachment: { projectId: 'f'.repeat(32) } }]) {
    await assert.rejects(s.service.handle({ ...input, ...changes }, s.ctx.owner, s.token), { code: 'UPLOAD_SUBMISSION_CONFLICT' })
  }
  await assert.rejects(s.service.handle(input, context(1, 'other-user').owner, s.token), { code: 'WORKFRONT_IDENTITY_MISMATCH' })
  assert.equal(h.transfers.length, 1)
})

test('Files inline uploads share per-user and per-connection execution admission with staged jobs', async () => {
  const h = harness()
  const entered = [Promise.withResolvers(), Promise.withResolvers()]
  const release = Promise.withResolvers()
  const dependencies = { fetch: async (url, options) => {
    const response = await h.transfer(url, options)
    entered[h.transfers.length - 1].resolve()
    await release.promise
    return response
  } }
  const first = h.service(context(), dependencies)
  const second = h.service(context(1, 'second-user'), dependencies)
  const third = h.service(context(1, 'third-user'), dependencies)
  const running = first.service.handle(inlineMetadata(), first.ctx.owner, first.token)
  await entered[0].promise
  let another
  try {
    await assert.rejects(first.service.handle(inlineMetadata(), first.ctx.owner, first.token), { code: 'TENANT_UPLOAD_BUSY' })
    another = second.service.handle(inlineMetadata(), second.ctx.owner, second.token)
    await entered[1].promise
    await assert.rejects(third.service.handle(inlineMetadata(), third.ctx.owner, third.token), { code: 'TENANT_UPLOAD_BUSY' })
  } finally { release.resolve() }
  await Promise.all([running, another])
  assert.equal(h.transfers.length, 2)
  assert.equal(h.attachments.length, 2)
  assert.equal(h.dispatches.length, 0)
})

test('inline requests enforce the exact 64 KiB JSON ceiling, canonical bytes and public target fields before allocating', async () => {
  const selected = { ...config, upload: { ...config.upload, maxBytes: 65536, userBytes: 65536, orgBytes: 131072 } }
  const input = { ...inlineMetadata(), fileName: '\u00e9.png', sizeBytes: 49000, contentBase64: '' }
  while (Buffer.byteLength(JSON.stringify(input)) % 4) input.fileName += 'x'
  input.sizeBytes = (65536 - Buffer.byteLength(JSON.stringify(input))) / 4 * 3
  input.contentBase64 = Buffer.alloc(input.sizeBytes).toString('base64')
  assert.equal(Buffer.byteLength(JSON.stringify(input)), 65536)
  assert.deepEqual(validateInput(parseBody(Buffer.from(JSON.stringify(input)).toString('base64')), selected), input)
  const tooLarge = { ...input, sizeBytes: input.sizeBytes + 1,
    contentBase64: Buffer.alloc(input.sizeBytes + 1).toString('base64') }
  assert.throws(() => validateInput(tooLarge, selected), { code: 'REQUEST_TOO_LARGE', status: 413 })
  assert.throws(() => parseBody(Buffer.from(JSON.stringify(tooLarge)).toString('base64')), { code: 'REQUEST_TOO_LARGE', status: 413 })
  const h = harness()
  const s = h.service()
  for (const changes of [{ contentBase64: 'YQ' }, { contentBase64: 'YQ==' },
    { contentBase64: 'YR==', sizeBytes: 1 }, { contentBase64: 'YWJj\n' },
    { tokenType: 'sessionID' }, { attachment: { projectId, url: 'https://untrusted.example' } },
    { inlineDigest: 'a'.repeat(64) }, { accessToken: s.token }, { owner: s.ctx.owner }]) {
    await assert.rejects(s.service.handle({ ...inlineMetadata(), ...changes }, s.ctx.owner, s.token), { code: 'INVALID_INPUT' })
  }
  assert.equal(h.transfers.length, 0)
  assert.equal(h.blobs.has(s.store.prefix + 'control.json'), false)
  assert.throws(() => validateInput(inlineMetadata(), { ...config, serviceMode: 'singleTenant' }), { code: 'UNSUPPORTED_OPERATION' })
})

test('inline uploads retain fresh write-time identity checks and never repeat uncertain provider writes', async () => {
  for (const failure of ['transfer-grant', 'attachment-grant', 'transfer-response', 'attachment-response']) {
    const h = harness()
    const ctx = context()
    let checks = 0
    const s = h.service(ctx, {
      verifyWorker: async () => ++checks === (failure === 'transfer-grant' ? 1 : failure === 'attachment-grant' ? 2 : 0)
        ? context(1, 'revoked-user') : ctx,
      fetch: async (url, options) => {
        const response = await h.transfer(url, options)
        if (failure === 'transfer-response') throw new TypeError('Transfer response lost')
        return response
      },
      ...(failure === 'attachment-response' ? { rest: async (method, path, query, body) => {
        if (method === 'GET') return { ID: projectId, esmID: 'synthetic-esm' }
        h.attachments.push({ method, path, query, body })
        throw new TypeError('Attachment response lost')
      } } : {})
    })
    const input = inlineMetadata()
    await assert.rejects(s.service.handle(input, ctx.owner, s.token), {
      code: failure.endsWith('grant') ? 'WORKFRONT_IDENTITY_MISMATCH'
        : failure === 'transfer-response' ? 'WORKFRONT_UPLOAD_OUTCOME_UNKNOWN' : 'VERSION_OUTCOME_UNKNOWN'
    })
    await assert.rejects(s.service.handle(input, ctx.owner, s.token))
    assert.equal(h.transfers.length, failure === 'transfer-grant' ? 0 : 1)
    assert.equal(h.attachments.length, failure === 'attachment-response' ? 1 : 0)
    assert.equal(h.dispatches.length, 0)
  }
})

function approvalHarness (s, responses) {
  const calls = []
  const dependencies = {
    logger: { info () {}, error () {} },
    verifyTenantPrincipal: async () => ({ subject: 'synthetic-user', organizationIds: [s.ctx.organizationId] }),
    findActiveConnection: async () => ({ ...s.ctx, state: 'active' }),
    tenantUploads: s.service,
    fetch: async (url, options) => {
      calls.push({ url: String(url), ...options })
      assert.equal(new URL(url).hostname, s.ctx.host)
      const next = responses.shift()
      assert.ok(next, 'Unexpected provider request')
      if (typeof next === 'function') return next()
      return new Response(JSON.stringify(next.body ?? next), {
        status: typeof next.status === 'number' ? next.status : 200, headers: { 'Content-Type': 'application/json' }
      })
    }
  }
  const selected = { ...config, tenantSubmissions: POLICY }
  const action = createApprovalAction(selected, dependencies)
  const input = {
    operation: 'createApproval', documentVersionId, templateId: 'template-1', submissionId: s.input.submissionId,
    paths: [{ pathId: 'path-1', stages: [{ stageId: 'stage-1', parentIds: [],
      participants: [{ participantId: 'user-1', participantType: 'USER', participantRole: 'approver' }] }] }]
  }
  const params = body => ({
    __ow_method: 'post', __ow_headers: {
      origin: config.origins[0], authorization: `Bearer ${s.token}`,
      'x-workfront-access-token': s.token, 'x-gw-ims-org-id': s.ctx.organizationId, 'content-type': 'application/json'
    }, __ow_body: Buffer.from(JSON.stringify(body)).toString('base64')
  })
  return { calls, input, params, dependencies, selected, invoke: () => action(params(input)) }
}

async function fenceConnection (h, s) {
  const registry = new TenantRegistry(config, h.files, h.storageFetch)
  const current = await registry.organization(s.ctx.organizationId)
  const claim = await registry.customer(s.ctx.customerId)
  return createOffboardingService(config, { registry }).start({
    imsOrgId: s.ctx.organizationId, tenantId: s.ctx.tenantId, connectionId: s.ctx.connectionId,
    revision: connectionRevision(current, claim), idempotencyKey: randomUUID()
  })
}

function drainService (h, now = Date.now) {
  return createOffboardingService(config, {
    registryFiles: h.files, registryFetch: h.storageFetch, now
  })
}

function drainTarget (s, job) {
  return {
    imsOrgId: s.ctx.organizationId, tenantId: s.ctx.tenantId, connectionId: s.ctx.connectionId,
    jobId: job.jobId, revision: job.revision
  }
}

test('local upload fencing wins over a stale writer that already passed its canonical activity check', async () => {
  const h = harness()
  const s = h.service()
  let job
  s.store.assertActiveConnection = async () => {
    job = await fenceConnection(h, s)
    await drainService(h).reconcile(drainTarget(s, job))
  }
  await assert.rejects(h.prepare(s), { code: 'TENANT_CONNECTION_SUSPENDED' })
  const saved = (await s.store.read()).data
  assert.equal(saved.offboarding.jobId, job.jobId)
  assert.deepEqual(saved.uploads, [])
  assert.deepEqual(saved.intents, [])
  assert.equal(h.dispatches.length, 0)
  const versions = new TenantVersionStore(s.service, s.ctx.owner)
  await assert.rejects(versions.write('operation', randomUUID(), {
    owner: s.ctx.owner, fingerprint: digest('new-version'), kind: 'attachVersion', state: 'writing'
  }, null), { code: 'TENANT_CONNECTION_SUSPENDED' })
  await assert.rejects(s.store.edit(data => { delete data.offboarding }), { code: 'TENANT_UPLOAD_RECORD_INVALID' })
})

test('a provider completion after local fencing retains its checkpoint and a later assessment observes the changed work', async () => {
  const h = harness()
  let queued
  let observed
  const lifecycle = drainService(h)
  const s = h.service(context(), { fetch: async (url, options) => {
    const response = await h.transfer(url, options)
    const job = await fenceConnection(h, queued)
    observed = await lifecycle.reconcile(drainTarget(queued, job))
    return response
  } })
  queued = await h.queue(s)
  assert.equal((await queued.service.runWorker(queued.worker)).state, 'completed')
  assert.equal(observed.drain.counts.runningUploads, 1)
  const refreshed = await lifecycle.reconcile(drainTarget(queued, await lifecycle.get({
    imsOrgId: queued.ctx.organizationId, tenantId: queued.ctx.tenantId, connectionId: queued.ctx.connectionId, jobId: observed.jobId
  })))
  assert.equal(refreshed.drain.counts.runningUploads, 0)
  assert.equal(refreshed.drain.readyForRemoval, false)
  assert.equal((await s.store.read()).data.uploads[0].state, 'completed')
  assert.equal(h.transfers.length, 1)
})

test('drain assessment bounds and redacts outstanding work, preserves other customers, and never resolves uncertainty by elapsed time', async () => {
  const h = harness()
  const s = await h.queue()
  await s.store.edit(data => {
    const base = data.uploads[0]
    data.uploads.push(
      { ...base, uploadId: randomUUID(), submissionId: randomUUID(), state: 'uploading', startedAt: Date.now() },
      { ...base, uploadId: randomUUID(), submissionId: randomUUID(), state: 'outcomeUnknown',
        error: { code: 'WORKFRONT_UPLOAD_OUTCOME_UNKNOWN', message: 'Unconfirmed.', retryable: false, reconciliationRequired: true } }
    )
    const intent = { ...data.intents[0], uploadId: randomUUID(), submissionId: randomUUID(),
      phase: 'attached', projectId, attachmentAt: Date.now(), documentId, documentVersionId }
    data.intents.push(
      { ...intent, approval: { digest: digest('approval'), templateId: 'private-template', phase: 'unknown', attemptedAt: Date.now() } },
      { ...intent, uploadId: randomUUID(), submissionId: randomUUID(), phase: 'attachmentUnknown' }
    )
    data.versioning = { group: [], target: [{ id: documentId, owner: s.ctx.owner,
      value: { operationId: randomUUID(), state: 'writing' } }], operation: [{
      id: randomUUID(), owner: s.ctx.owner,
      value: { owner: s.ctx.owner, fingerprint: digest('version'), kind: 'attachVersion', state: 'writing' }
    }] }
  })
  const e = await eventHarness(h, s)
  await e.event('DOCU', documentId)
  const registration = await e.subscriptions.get(e.route)
  registration.data.subscriptions.DOCU.previousIds = ['previous-managed-subscription']
  registration.data.claim = { id: randomUUID(), expiresAt: Date.now() - 1000 }
  await e.subscriptions.save(registration.data, registration.etag)
  const other = await h.prepare(h.service(context(2)))
  const original = new Map(h.blobs)
  const job = await fenceConnection(h, s)
  let now = Date.now()
  const lifecycle = drainService(h, () => now)
  const observed = await lifecycle.reconcile(drainTarget(s, job))
  assert.deepEqual(observed.drain.counts, {
    queuedUploads: 0, cancelledUploads: 1, runningUploads: 1, uncertainUploads: 1, pendingAttachments: 1,
    pendingApprovals: 1, pendingVersions: 2, subscriptionOperations: 1,
    uncertainSubscriptions: 0, managedSubscriptions: 3, pendingEvents: 1, retainedIntents: 5
  })
  assert.ok(observed.drain.blockers.includes('CAPABILITIES_OUTSTANDING'))
  assert.ok(observed.drain.blockers.includes('WORK_PENDING'))
  assert.ok(observed.drain.blockers.includes('EVENTS_PENDING'))
  assert.equal(observed.drain.readyForRemoval, false)
  const changedKeys = new Set([s.store.registry.organizationKey(s.ctx.organizationId),
    s.store.prefix + 'control.json', e.subscriptions.inboxKey(e.route)])
  for (const [key, value] of original) if (!changedKeys.has(key)) assert.deepEqual(h.blobs.get(key), value)
  assert.deepEqual(h.blobs.get(other.store.prefix + 'control.json'), original.get(other.store.prefix + 'control.json'))
  const serialized = JSON.stringify(observed)
  for (const value of ['export.png', 'private-template', 'previous-managed-subscription', documentId, documentVersionId, 'tokenDigest']) {
    assert.ok(!serialized.includes(value))
  }
  assert.ok(observed.message.length <= 512)
  now = observed.drain.capabilityExpiresAt + 1
  const later = await lifecycle.reconcile(drainTarget(s, observed))
  assert.ok(!later.drain.blockers.includes('CAPABILITIES_OUTSTANDING'))
  assert.deepEqual(later.drain.counts, observed.drain.counts)
  assert.equal(later.drain.readyForRemoval, false)
  assert.equal(later.status, 'blocked')
  assert.equal(h.transfers.length, 0)
})

test('draining cancels only queued uploads and a previously dispatched worker cannot claim or send the cancelled transfer', async () => {
  const h = harness()
  const s = await h.queue()
  const job = await fenceConnection(h, s)
  const observed = await drainService(h).reconcile(drainTarget(s, job))
  assert.equal(observed.drain.counts.cancelledUploads, 1)
  const saved = (await s.store.read()).data
  assert.equal(saved.uploads[0].state, 'failed')
  assert.equal(saved.uploads[0].error.code, 'TENANT_OFFBOARDING_CANCELLED')
  assert.equal(saved.intents[0].phase, 'failed')
  await assert.rejects(s.service.runWorker(s.worker), { code: 'TENANT_CONNECTION_SUSPENDED' })
  assert.equal(h.transfers.length, 0)
  assert.equal(h.attachments.length, 0)
  assert.ok(h.blobs.has(s.store.objectKey(s.prepared.data.uploadId, 'staging')))
})

test('the inbox fence rejects a late notification after its activity check but preserves consumption checkpoints', async () => {
  const h = harness()
  const s = await h.complete()
  const e = await eventHarness(h, s)
  await e.event('DOCU', documentId)
  const previous = await e.subscriptions.inbox(e.route)
  let observed
  e.subscriptions.assertActiveConnection = async () => {
    const job = await fenceConnection(h, s)
    observed = await drainService(h).reconcile(drainTarget(s, job))
  }
  await assert.rejects(e.event('DOCV', documentVersionId), { code: 'TENANT_CONNECTION_SUSPENDED' })
  const fenced = (await e.subscriptions.inbox(e.route)).data
  assert.deepEqual(fenced.events, previous.data.events)
  assert.equal(fenced.offboarding.jobId, observed.jobId)
  await e.subscriptions.recordEvents(e.route, null, [], Date.now(), previous.data.events)
  const consumed = (await e.subscriptions.inbox(e.route)).data
  assert.deepEqual(consumed.events, [])
  assert.deepEqual(consumed.offboarding, fenced.offboarding)
})

test('held upload and version contexts cannot admit allocations, capabilities, dispatch or worker execution after an offboarding fence', async () => {
  const h = harness()
  const queued = await h.queue()
  const other = h.service(context(2))
  const count = h.blobs.size
  await fenceConnection(h, queued)
  assert.equal(h.blobs.size, count)
  for (const work of [
    () => queued.service.handle(metadata(), queued.ctx.owner),
    () => queued.service.handle({ operation: 'refreshUpload', uploadId: queued.prepared.data.uploadId }, queued.ctx.owner),
    () => queued.service.runWorker(queued.worker),
    () => queued.service.claimApproval({ submissionId: queued.input.submissionId, documentVersionId }),
    () => queued.service.attachDocument({ uploadId: queued.prepared.data.uploadId, projectId }, queued.token)
  ]) await assert.rejects(work, { code: 'TENANT_CONNECTION_SUSPENDED' })
  assert.equal(h.transfers.length, 0)
  assert.equal(h.attachments.length, 0)
  assert.equal(h.dispatches.length, 1)
  assert.equal((await queued.store.read()).data.uploads[0].state, 'queued')
  const versions = versionHarness(h, queued)
  assert.equal((await versions.invoke({ operation: 'getVersionContext', documentId })).statusCode, 403)
  await h.prepare(other)
})

test('fencing during a held ledger read is rechecked before an allocation commit', async () => {
  const h = harness()
  const s = h.service()
  let fenced = false
  h.hooks.before = async (key, options) => {
    if (!fenced && key.endsWith('/control.json') && options.method !== 'PUT') {
      fenced = true
      await fenceConnection(h, s)
    }
  }
  await assert.rejects(h.prepare(s), { code: 'TENANT_CONNECTION_SUSPENDED' })
  assert.equal(h.calls.filter(call => call.method === 'PUT' && call.key.endsWith('/control.json')).length, 0)
  assert.equal(h.dispatches.length, 0)
})

test('provider outcomes already in flight remain durably checkpointed after fencing instead of being erased or replayed', async () => {
  const h = harness()
  let queued
  const s = h.service(context(), { fetch: async (url, options) => {
    const response = await h.transfer(url, options)
    await fenceConnection(h, queued)
    return response
  } })
  queued = await h.queue(s)
  const result = await queued.service.runWorker(queued.worker)
  assert.equal(result.state, 'completed')
  const saved = (await queued.store.read()).data
  assert.equal(saved.uploads[0].state, 'completed')
  assert.equal(saved.intents[0].phase, 'uploaded')
  assert.equal(h.transfers.length, 1)
  assert.ok(h.blobs.has(queued.store.objectKey(queued.prepared.data.uploadId, 'sealed')))
  const registry = new TenantRegistry(config, h.files, h.storageFetch)
  assert.equal((await registry.organization(queued.ctx.organizationId)).data.offboarding.status, 'blocked')
})

const approvalReady = { isApprovalActive: true, isEsmAsset: true, frameSyncStatus: false,
  userInfo: { isEditable: true, hasLicenseAccess: true } }
const approvalCreated = { ...approvalReady, approvalGuid: 'approval-1', templateId: 'template-1', status: 'in review' }

function versionHarness (h, s, subject = 'synthetic-user') {
  const a = approvalHarness({ ...s, input: s.input ?? metadata() }, [])
  const state = { version: documentVersionId, approval: null, failWrite: false }
  const calls = []
  const writes = []
  const action = createWorkfrontAction(a.selected, {
    ...a.dependencies,
    versions: { read: () => assert.fail('Tenant requests must never read legacy version storage') },
    verifyTenantPrincipal: async () => ({ subject, organizationIds: [s.ctx.organizationId] }),
    fetch: async (url, options) => {
      const target = new URL(url)
      calls.push({ url: String(url), ...options })
      if (target.hostname === 'ims-na1.adobelogin.com') return new Response(JSON.stringify({ sub: subject }))
      assert.equal(target.hostname, s.ctx.host)
      assert.equal(options.headers.Authorization, `Bearer ${s.token}`)
      if (target.pathname.includes('/unified-approvals-connector/')) {
        if (options.method === 'DELETE') {
          writes.push('recall')
          state.approval = null
          if (state.failWrite) throw new TypeError('Lost provider acknowledgement')
          return new Response(null, { status: 204 })
        }
        return new Response(JSON.stringify(state.approval ?? approvalReady))
      }
      let data
      if (options.method === 'POST') {
        assert.ok(target.pathname.startsWith('/attask/api/v21.0/'), 'Writes retain the configured API version')
        const resource = target.pathname.split('/').at(-1)
        const updates = JSON.parse(new URLSearchParams(options.body).get('updates'))
        assert.equal(updates.handle, 'synthetic-handle')
        writes.push(resource)
        if (resource === 'DOCV') {
          assert.equal(updates.documentID, documentId)
          state.version = 'f'.repeat(32)
          data = { ID: state.version, documentID: documentId }
        } else {
          assert.equal(resource, 'DOCU')
          assert.equal(updates.objID, projectId)
          assert.deepEqual(updates.currentVersion, { fileName: 'export.png' })
          data = { ID: documentId, currentVersionID: state.version }
        }
        if (state.failWrite) throw new TypeError('Lost provider acknowledgement')
      } else if (target.pathname.endsWith(`/PROJ/${projectId}`)) data = { ID: projectId }
      else {
        assert.ok(target.pathname.endsWith(`/DOCU/${documentId}`))
        if (target.pathname !== `/attask/api/v22.0/DOCU/${documentId}`) {
          return new Response(JSON.stringify({ error: { message: 'Unsupported esmVersionID selector before v22' } }),
            { status: 422, headers: { 'Content-Type': 'application/json' } })
        }
        data = { ID: documentId, currentVersionID: state.version, projectID: projectId, name: 'export.png',
          currentVersion: { esmVersionID: state.version === documentVersionId ? '0' : '1' } }
      }
      return new Response(JSON.stringify({ data }), { headers: { 'Content-Type': 'application/json' } })
    }
  })
  return {
    state, calls, writes,
    invoke: input => action(a.params({ tokenType: 'Bearer', ...input })),
    attach: (upload = s, target) => ({
      operation: 'attachVersion', operationId: upload.input.submissionId, submissionId: upload.input.submissionId,
      projectId, fileName: 'export.png', uploadId: upload.prepared.data.uploadId, jobId: upload.finished.data.jobId,
      ...(target ? { documentId, expectedVersionId: documentVersionId } : {})
    })
  }
}

test('Files recovery tracking is idempotent, quota-bound and cannot authorize replayed approvals', async () => {
  const h = harness()
  const s = h.service()
  const id = randomUUID()
  const intent = { uploadId: id, submissionId: randomUUID(), owner: s.ctx.owner,
    metadataDigest: 'a'.repeat(64), phase: 'attached', createdAt: 1, attachmentAt: 1, filesRemoved: true,
    reconnected: true, documentId, documentVersionId, projectId }
  await Promise.all([s.service.importAssociation(intent), s.service.importAssociation(intent)])
  assert.equal((await s.store.read()).data.intents.length, 1)
  await s.service.assertTrackedDocument(documentId, documentVersionId)
  await assert.rejects(s.service.importAssociation({ ...intent, documentVersionId: 'f'.repeat(32) }),
    { code: 'RECONNECTION_CONFLICT' })
  await assert.rejects(s.service.claimApproval({ submissionId: intent.submissionId, documentVersionId,
    templateId: 'template', paths: [] }), { code: 'TENANT_APPROVAL_NOT_OWNED' })
  await s.store.edit(data => {
    while (data.intents.length < MAX_INTENTS) data.intents.push({ ...intent, uploadId: randomUUID(), submissionId: randomUUID() })
  })
  await assert.rejects(s.service.importAssociation({ ...intent, uploadId: randomUUID(), submissionId: randomUUID() }),
    { code: 'TENANT_TRACKING_QUOTA_EXCEEDED' })
  assert.deepEqual(h.attachments, [])
  assert.deepEqual(h.dispatches, [])
})

test('public tenant version workflow tracks first attachments, scoped groups, requester recall, DOCV and new approval admission', async () => {
  const h = harness()
  const first = await h.complete()
  const v = versionHarness(h, first)
  const attached = await v.invoke(v.attach())
  assert.equal(attached.statusCode, 200, JSON.stringify(attached.body))
  assert.equal(attached.body.data.connectionId, first.ctx.connectionId)
  assert.equal(attached.body.data.result.ID, documentId)
  const file = { artifactId: randomUUID(), submissionId: first.input.submissionId,
    documentId, documentVersionId, fileName: 'export.png', templateId: 'template-1', pageId: 'source-page' }
  const group = { id: randomUUID(), sourceDocumentId: 'express-source', projectId, projectName: 'Synthetic',
    format: 'png', scope: 'currentPage', pageCount: 1, revision: 0, files: [file] }
  const saved = await v.invoke({ operation: 'saveSubmissionGroup', groupId: group.id, expectedRevision: 0, group })
  assert.equal(saved.statusCode, 200)
  assert.equal(saved.body.data.result.revision, 1)
  assert.equal((await v.invoke({ operation: 'getSubmissionGroup', groupId: group.id })).body.data.result.id, group.id)
  assert.equal((await v.invoke({ operation: 'saveSubmissionGroup', groupId: group.id, expectedRevision: 0, group })).statusCode, 409)
  v.state.approval = { ...approvalCreated, creatorId: 'synthetic-user' }
  const pending = (await v.invoke({ operation: 'getVersionContext', documentId })).body.data.result
  assert.equal(pending.canRecall, true)
  assert.equal(pending.version, '1')
  assert.equal(pending.canAddVersion, false)
  const recall = { operation: 'recallApproval', documentId, expectedVersionId: documentVersionId,
    approvalGuid: 'approval-1', operationId: randomUUID() }
  assert.equal((await v.invoke(recall)).body.data.result.recalled, true)
  assert.equal((await v.invoke(recall)).statusCode, 200)
  const second = await h.complete(h.service(first.ctx))
  const request = v.attach(second, true)
  const next = await v.invoke(request)
  assert.equal(next.statusCode, 200)
  assert.equal(next.body.data.result.currentVersionID, 'f'.repeat(32))
  assert.equal((await v.invoke({ operation: 'getVersionContext', documentId })).body.data.result.version, '2')
  assert.equal((await v.invoke(request)).statusCode, 200)
  assert.deepEqual(v.writes, ['DOCU', 'recall', 'DOCV'])
  const intent = (await first.store.read()).data.intents.find(item => item.submissionId === second.input.submissionId)
  assert.equal(intent.phase, 'attached')
  assert.equal(intent.versionTarget.documentVersionId, documentVersionId)
  assert.equal(intent.documentVersionId, 'f'.repeat(32))
  const approval = approvalHarness(second, [approvalReady, approvalCreated, approvalCreated])
  approval.input.documentVersionId = 'f'.repeat(32)
  assert.equal((await approval.invoke()).statusCode, 201)
  assert.equal((await first.store.read()).data.intents.find(item =>
    item.submissionId === second.input.submissionId).approval.phase, 'confirmed')
  assert.ok(h.calls.every(call => call.key.startsWith('tenant-uploads/') ||
    (call.key.startsWith('tenant-registry/') && [undefined, 'GET', 'PUT'].includes(call.method)) ||
    (call.key.startsWith('tenant-deletions/') && [undefined, 'GET'].includes(call.method))))
})

test('health admission loss blocks only new version writes, not tracked reads, reconciliation, group persistence or requester recall', async () => {
  const h = harness()
  let allowed = true
  const first = await h.complete(h.service(context(), { authorize: async () => {
    if (!allowed) throw new ProxyError(409, 'TENANT_SUBMISSION_NOT_READY', 'Synthetic known-bad deletion registration')
    return ready()
  } }))
  const v = versionHarness(h, first)
  assert.equal((await v.invoke(v.attach())).statusCode, 200)
  const second = await h.complete(h.service(first.ctx, { authorize: first.deps.authorize }))
  v.state.approval = { ...approvalCreated, creatorId: 'synthetic-user' }
  allowed = false
  assert.equal((await first.service.attachDocument({ uploadId: first.prepared.data.uploadId, projectId }, first.token)).phase, 'attached')
  assert.equal((await v.invoke({ operation: 'getVersionContext', documentId })).statusCode, 200)
  assert.equal((await v.invoke({ operation: 'getVersionOperation', operationId: first.input.submissionId })).statusCode, 200)
  assert.equal((await v.invoke(v.attach())).statusCode, 200)
  const group = {
    id: randomUUID(), sourceDocumentId: 'express-source', projectId, projectName: 'Synthetic',
    format: 'png', scope: 'currentPage', pageCount: 1, revision: 0,
    files: [{ artifactId: randomUUID(), submissionId: first.input.submissionId,
      documentId, documentVersionId, fileName: 'export.png', templateId: 'template-1', pageId: 'source-page' }]
  }
  assert.equal((await v.invoke({ operation: 'saveSubmissionGroup', groupId: group.id, expectedRevision: 0, group })).statusCode, 200)
  const recall = await v.invoke({ operation: 'recallApproval', documentId, expectedVersionId: documentVersionId,
    approvalGuid: 'approval-1', operationId: randomUUID() })
  assert.equal(recall.statusCode, 200)
  const blocked = await v.invoke(v.attach(second, true))
  assert.equal(blocked.body.error.code, 'TENANT_SUBMISSION_NOT_READY')
  assert.deepEqual(v.writes, ['DOCU', 'recall'])
})

test('real persisted subscription admission permits stale and unreadable previously-healthy uploads but retains affirmative failures', async () => {
  const h = harness()
  const existing = await h.complete()
  const e = await eventHarness(h, existing)
  const selected = { ...e.config, tenantSubmissions: POLICY }
  const s = h.service(existing.ctx, { config: selected, authorize: undefined, subscriptionStore: e.subscriptions })
  const saved = await e.subscriptions.get(e.route)
  const old = Date.now() - 3 * 86400000
  for (const type of ['DOCU', 'DOCV']) saved.data.subscriptions[type].checkedAt = old
  await e.subscriptions.save(saved.data, saved.etag)
  const first = await h.prepare(s)
  assert.ok(first.prepared.data.uploadId)
  const unavailable = await e.subscriptions.get(e.route)
  unavailable.data.subscriptions.DOCU.health = {
    status: 'unavailable', condition: 'healthy', checkedAt: Date.now(), lastHealthyAt: old
  }
  await e.subscriptions.save(unavailable.data, unavailable.etag)
  assert.ok((await h.prepare(s)).prepared.data.uploadId)
  const bad = await e.subscriptions.get(e.route)
  bad.data.subscriptions.DOCU.health.condition = 'disabled'
  await e.subscriptions.save(bad.data, bad.etag)
  await assert.rejects(h.prepare(s), { code: 'TENANT_SUBMISSION_NOT_READY' })
  assert.equal((await s.service.handle({ operation: 'getUploadStatus', jobId: existing.finished.data.jobId },
    s.ctx.owner)).statusCode, 200)
})

test('tenant groups and version writes reject untracked identities, other owners, connections and request overrides', async () => {
  const h = harness()
  const s = await h.complete()
  await s.service.attachDocument({ uploadId: s.prepared.data.uploadId, projectId }, s.token)
  const v = versionHarness(h, s)
  const group = { id: randomUUID(), sourceDocumentId: 'source', projectId, projectName: 'Project', format: 'png',
    scope: 'currentPage', pageCount: 1, revision: 0, files: [{
      artifactId: randomUUID(), submissionId: s.input.submissionId, documentId, documentVersionId,
      templateId: 'template-1', fileName: 'export.png', pageId: 'page'
    }] }
  assert.equal((await v.invoke({ operation: 'saveSubmissionGroup', groupId: group.id, expectedRevision: 0, group })).statusCode, 200)
  for (const ctx of [context(2), context(1, 'other-user'), { ...s.ctx, connectionId: 'connection-replaced-aaaaaaaa' }]) {
    const other = h.service(ctx)
    const foreign = versionHarness(h, other, ctx.owner === context(1, 'other-user').owner ? 'other-user' : 'synthetic-user')
    const stale = ctx.organizationId === s.ctx.organizationId && ctx.connectionId !== s.ctx.connectionId
    assert.equal((await foreign.invoke({ operation: 'getSubmissionGroup', groupId: group.id })).statusCode, stale ? 409 : 404)
    assert.equal((await foreign.invoke({ operation: 'getVersionContext', documentId })).statusCode, stale ? 409 : 403)
    assert.equal(foreign.calls.length, 0)
  }
  const forged = { ...group, files: [{ ...group.files[0], documentVersionId: 'a'.repeat(32) }], revision: 1 }
  assert.equal((await v.invoke({ operation: 'saveSubmissionGroup', groupId: group.id, expectedRevision: 1, group: forged })).statusCode, 403)
  assert.equal((await v.invoke({ operation: 'getVersionContext', documentId: 'a'.repeat(32) })).statusCode, 403)
  assert.equal((await v.invoke({ operation: 'getVersionContext', documentId, host: 'another.workfront.com' })).statusCode, 400)
  assert.equal(v.writes.length, 0)
})

test('pending, foreign-requester and superseded tenant targets cannot be changed and competing updates never POST twice', async () => {
  const h = harness()
  const first = await h.complete()
  await first.service.attachDocument({ uploadId: first.prepared.data.uploadId, projectId }, first.token)
  const second = await h.complete(h.service(first.ctx))
  const v = versionHarness(h, first)
  v.state.approval = { ...approvalCreated, creatorId: 'other-user' }
  assert.equal((await v.invoke({ operation: 'getVersionContext', documentId })).body.data.result.canRecall, false)
  assert.equal((await v.invoke({ operation: 'recallApproval', documentId, expectedVersionId: documentVersionId,
    approvalGuid: 'approval-1', operationId: randomUUID() })).statusCode, 403)
  assert.equal((await v.invoke(v.attach(second, true))).statusCode, 409)
  v.state.approval = null
  v.state.version = 'a'.repeat(32)
  assert.equal((await v.invoke(v.attach(second, true))).statusCode, 403)
  v.state.version = documentVersionId
  const third = await h.complete(h.service(first.ctx))
  const results = await Promise.all([v.invoke(v.attach(second, true)), v.invoke(v.attach(third, true))])
  assert.equal(results.filter(result => result.statusCode === 200).length, 1)
  assert.deepEqual(v.writes, ['DOCV'])
})

test('Files staged and inline attachments commit the journal, tracking and DOCV target in one checkpoint', async () => {
  for (const inline of [false, true]) {
    const h = harness()
    const doc = { ID: documentId, currentVersionID: documentVersionId, projectID: projectId,
      name: 'Original document', currentVersion: { version: 1 } }
    const s = h.service(context(), {
      fetch: (url, options) => url.endsWith('/upload') ? h.transfer(url, options) : Promise.resolve(Response.json(approvalReady)),
      rest: async (method, path, query, body, _token, apiVersion) => {
        if (path === `PROJ/${projectId}`) return { ID: projectId, esmID: 'synthetic-esm' }
        if (method === 'GET') {
          assert.equal(apiVersion, '22.0', 'Worker and inline attachment reads must support esmVersionID')
          return { ...doc }
        }
        assert.equal(apiVersion, '21.0', 'Worker and inline attachment writes keep the configured API version')
        h.attachments.push({ method, path, query, body })
        if (path === 'DOCV') {
          doc.currentVersionID = 'f'.repeat(32)
          return { ID: doc.currentVersionID, documentID: documentId }
        }
        return { ID: documentId, currentVersionID: documentVersionId }
      }
    })
    for (const version of [false, true]) {
      const input = { ...metadata(), attachment: { projectId,
        ...(version ? { documentId, expectedVersionId: documentVersionId } : {}) } }
      const commits = []
      h.hooks.before = async (key, options) => {
        if (!key.endsWith('/control.json') || options.method !== 'PUT') return
        const data = JSON.parse(options.body)
        const operation = data.versioning?.operation.find(item => item.id === input.submissionId)
        if (operation?.value.state !== 'completed') return
        commits.push(data)
        assert.equal(data.intents.find(item => item.submissionId === input.submissionId).phase, 'attached')
        if (version) assert.deepEqual(data.versioning.target.find(item => item.id === documentId).value,
          { operationId: input.submissionId, state: 'completed' })
      }
      const result = inline
        ? (await s.service.handle({ ...input, operation: 'uploadInline', tokenType: 'Bearer',
            contentBase64: Buffer.from('abc').toString('base64') }, s.ctx.owner, s.token)).data
        : await s.service.runWorker((await h.queue(await h.prepare(s, input))).worker)
      assert.equal(result.document.ID, documentId)
      assert.equal(result.document.currentVersionID, version ? 'f'.repeat(32) : documentVersionId)
      if (version) assert.equal(result.document.name, doc.name)
      assert.equal(commits.length, 1)
    }
    assert.deepEqual(h.attachments.map(item => item.path), ['DOCU', 'DOCV'])
  }
})

test('Files completion acknowledgement loss retains all outcomes atomically, and rejected commits cannot report partial completion', async () => {
  for (const acknowledgementLost of [false, true]) {
    const h = harness()
    const first = await h.complete()
    await first.service.attachDocument({ uploadId: first.prepared.data.uploadId, projectId }, first.token)
    const second = await h.complete(h.service(first.ctx))
    const v = versionHarness(h, first)
    const request = v.attach(second, true)
    const terminal = (key, options) => key.endsWith('/control.json') && options.method === 'PUT' &&
      JSON.parse(options.body).versioning?.operation.some(item => item.id === request.operationId && item.value.state === 'completed')
    if (acknowledgementLost) h.hooks.afterPut = async (key, options) => {
      if (!terminal(key, options)) return
      delete h.hooks.afterPut
      throw new TypeError('Atomic completion acknowledgement lost')
    }
    else h.hooks.before = async (key, options) => {
      if (terminal(key, options)) return new Response(null, { status: 503 })
    }
    assert.equal((await v.invoke(request)).body.error.code, 'VERSION_OUTCOME_UNKNOWN')
    const data = (await first.store.read()).data
    assert.equal(data.versioning.operation.find(item => item.id === request.operationId).value.state,
      acknowledgementLost ? 'completed' : 'writing')
    assert.equal(data.intents.find(item => item.submissionId === request.submissionId).phase,
      acknowledgementLost ? 'attached' : 'attaching')
    assert.equal(data.versioning.target.find(item => item.id === documentId).value.state,
      acknowledgementLost ? 'completed' : 'writing')
    const replay = await v.invoke(request)
    assert.equal(replay.statusCode, acknowledgementLost ? 200 : 409)
    assert.deepEqual(v.writes, ['DOCV'])
  }
})

test('Files atomic completion never unlocks a target replaced after the provider write', async () => {
  const h = harness()
  const first = await h.complete()
  await first.service.attachDocument({ uploadId: first.prepared.data.uploadId, projectId }, first.token)
  const second = await h.complete(h.service(first.ctx))
  const v = versionHarness(h, first)
  const request = v.attach(second, true)
  const other = randomUUID()
  h.hooks.before = async (key, options) => {
    if (!key.endsWith('/control.json') || options.method !== 'PUT' ||
        !JSON.parse(options.body).versioning?.operation.some(item => item.id === request.operationId && item.value.state === 'completed')) return
    delete h.hooks.before
    await first.store.edit(data => {
      data.versioning.target.find(item => item.id === documentId).value = { operationId: other, state: 'writing' }
    })
  }
  assert.equal((await v.invoke(request)).body.error.code, 'VERSION_OUTCOME_UNKNOWN')
  const data = (await first.store.read()).data
  assert.deepEqual(data.versioning.target.find(item => item.id === documentId).value, { operationId: other, state: 'writing' })
  assert.equal(data.versioning.operation.find(item => item.id === request.operationId).value.state, 'writing')
  assert.equal(data.intents.find(item => item.submissionId === request.submissionId).phase, 'attaching')
  assert.equal((await v.invoke(request)).statusCode, 409)
  assert.deepEqual(v.writes, ['DOCV'])
})

test('tenant attachment tracking recovers confirmed storage outcomes without replaying provider writes', async () => {
  const h = harness()
  const first = await h.complete()
  await first.service.attachDocument({ uploadId: first.prepared.data.uploadId, projectId }, first.token)
  const second = await h.complete(h.service(first.ctx))
  const v = versionHarness(h, first)
  let lost = false
  h.hooks.afterPut = async (key, options) => {
    if (!lost && key.endsWith('control.json') && JSON.parse(options.body).versioning?.operation.some(item =>
      item.value.kind === 'attachVersion' && item.value.state === 'completed')) {
      lost = true
      throw new TypeError('Lost durable confirmation acknowledgement')
    }
  }
  const request = v.attach(second, true)
  assert.equal((await v.invoke(request)).body.error.code, 'VERSION_OUTCOME_UNKNOWN')
  assert.equal((await v.invoke(request)).statusCode, 200)
  assert.equal((await v.invoke({ operation: 'getVersionOperation', operationId: request.operationId })).body.data.result.state, 'completed')
  assert.equal((await v.invoke({ operation: 'getVersionContext', documentId })).body.data.result.canAddVersion, true)
  assert.equal((await first.store.read()).data.intents.find(item => item.submissionId === second.input.submissionId).phase, 'attached')
  assert.deepEqual(v.writes, ['DOCV'])
})

test('ordinary tenant status reads do not acquire metadata permits or write the Files ledger, but honor erasure', async () => {
  const h = harness()
  const s = await h.queue()
  const before = h.calls.length
  for (let index = 0; index < 3; index++) {
    assert.equal((await s.service.handle({ operation: 'getUploadStatus', jobId: s.worker.jobId }, s.ctx.owner)).data.state, 'queued')
  }
  assert.equal(h.calls.slice(before).filter(call => call.method === 'PUT').length, 0)
  await assert.rejects(s.service.handle({ operation: 'getUploadStatus', jobId: s.worker.jobId }, context(2).owner),
    { code: 'UPLOAD_NOT_OWNED' })
  s.store.registry.assertErasureOpen = async () => { throw new ProxyError(403, 'TENANT_ERASURE_FENCED', 'Erasure is fenced') }
  await assert.rejects(s.service.handle({ operation: 'getUploadStatus', jobId: s.worker.jobId }, s.ctx.owner),
    { code: 'TENANT_ERASURE_FENCED' })
});

test('upload admission consumes the verified wrapper readiness lease once and subsequent checks stay fresh', async () => {
  const h = harness()
  let checks = 0
  const s = await h.prepare(h.service(context(), {
    initialReadiness: await ready(),
    authorize: async () => { checks++; return ready() }
  }))
  assert.equal(checks, 0)
  await s.service.handle({ operation: 'refreshUpload', uploadId: s.prepared.data.uploadId }, s.ctx.owner)
  assert.equal(checks, 1)
  await assert.rejects(h.prepare(h.service(context(2), {
    initialReadiness: { revision: 'expired', expiresAt: 0 }
  })), { code: 'TENANT_READINESS_UNVERIFIED' })
});

test('unknown tenant provider outcomes retain intent and operation locks without a repeat or fabricated tracking', async () => {
  for (const kind of ['attachVersion', 'recallApproval']) {
    const h = harness()
    const first = await h.complete()
    await first.service.attachDocument({ uploadId: first.prepared.data.uploadId, projectId }, first.token)
    const second = await h.complete(h.service(first.ctx))
    const v = versionHarness(h, first)
    v.state.failWrite = true
    if (kind === 'recallApproval') v.state.approval = { ...approvalCreated, creatorId: 'synthetic-user' }
    const request = kind === 'attachVersion' ? v.attach(second, true) : {
      operation: kind, documentId, expectedVersionId: documentVersionId, approvalGuid: 'approval-1', operationId: randomUUID()
    }
    assert.equal((await v.invoke(request)).body.error.reconciliationRequired, true)
    assert.equal((await v.invoke(request)).body.error.reconciliationRequired, true)
    assert.equal(v.writes.length, 1)
    if (kind === 'attachVersion') {
      assert.equal((await v.invoke({ operation: 'getVersionOperation', operationId: request.operationId })).body.data.result.state, 'writing')
      assert.equal((await first.store.read()).data.intents.find(item => item.submissionId === second.input.submissionId).phase, 'attaching')
    } else {
      assert.equal((await v.invoke({ operation: 'getVersionContext', documentId })).body.data.result.canAddVersion, true)
      assert.equal(v.writes.length, 1)
    }
  }
})

test('tenant Files version records preserve pre-cutover quotas and scoped compare-and-swap without legacy storage', async () => {
  const h = harness()
  const s = h.service()
  const store = new TenantVersionStore(s.service, s.ctx.owner)
  const group = { sourceDocumentId: 'source', projectId, projectName: 'Synthetic', format: 'png',
    scope: 'currentPage', pageCount: 1, revision: 1, files: [] }
  for (let index = 0; index < 50; index++) {
    const id = randomUUID()
    await store.write('group', id, { ...group, id }, null)
  }
  const extra = randomUUID()
  await assert.rejects(store.write('group', extra, { ...group, id: extra }, null), { code: 'TENANT_VERSION_QUOTA_EXCEEDED' })
  const other = h.service(context(2))
  await new TenantVersionStore(other.service, other.ctx.owner).write('group', extra, { ...group, id: extra }, null)
  const { data } = await s.store.read()
  const original = data.versioning.group[0]
  const snapshot = await store.read('group', original.id)
  await store.write('group', original.id, { ...snapshot.value, revision: 2 }, snapshot.etag)
  await assert.rejects(store.write('group', original.id, { ...snapshot.value, revision: 2 }, snapshot.etag), { code: 'VERSION_CONFLICT' })
  await s.store.edit(current => {
    current.versioning.operation = Array.from({ length: 256 }, () => ({
      id: randomUUID(), owner: s.ctx.owner,
      value: { owner: s.ctx.owner, fingerprint: digest('synthetic'), kind: 'attachVersion', state: 'rejected' }
    }))
  })
  await assert.rejects(store.write('operation', randomUUID(), {
    owner: s.ctx.owner, fingerprint: digest('synthetic'), kind: 'attachVersion', state: 'writing'
  }, null), { code: 'TENANT_VERSION_QUOTA_EXCEEDED' })
  const key = s.store.prefix + 'control.json'
  const broken = (await s.store.read()).data
  broken.versioning.group[0].owner = 'invalid'
  h.save(key, JSON.stringify(broken))
  await assert.rejects(store.read('group', original.id), { code: 'TENANT_UPLOAD_RECORD_INVALID' })
  assert.ok(h.calls.every(call => call.key.startsWith('tenant-uploads/') ||
    (call.key.startsWith('tenant-registry/') && [undefined, 'GET', 'PUT'].includes(call.method)) ||
    (call.key.startsWith('tenant-deletions/') && [undefined, 'GET'].includes(call.method))))
})

async function eventHarness (h, s) {
  const selected = { ...config, deletions: {
    receiverUrl: 'https://synthetic-upload-environment.adobeioruntime.net/api/v1/web/expressuraproxy/workfront-delete-events'
  } }
  const subscriptions = new TenantSubscriptionStore(selected, h.files, h.storageFetch)
  const route = subscriptions.route(s.ctx)
  await subscriptions.save({
    version: 1, environment: subscriptions.environment, route, receiver: selected.deletions.receiverUrl,
    connection: { ...s.ctx, environment: subscriptions.environment, state: 'active' },
    subscriptions: Object.fromEntries(['DOCU', 'DOCV'].map(type => [type, {
      phase: 'registered', id: `subscription-${type}`, checkedAt: Date.now(),
      tokenDigest: digest(type), tokenSuffix: '0000', secret: {
        iv: Buffer.alloc(12).toString('base64'), tag: Buffer.alloc(16).toString('base64'),
        ciphertext: Buffer.alloc(64).toString('base64')
      }
    }]))
  }, null)
  const refs = [{ submissionId: s.input.submissionId, documentId, documentVersionId }]
  const dependencies = { store: s.store, subscriptionStore: subscriptions }
  const seconds = Math.floor(Date.now() / 1000) + 1
  return {
    config: selected, subscriptions, route, refs, dependencies,
    event: (type, id, nano = 1) => subscriptions.recordEvents(route, type,
      [{ type, id: id.toLowerCase(), seconds, nano }]),
    lookup: (receipts = refs, ctx = s.ctx) => tenantDeletionEvidence(selected, ctx, receipts, dependencies)
  }
}

test('matches only retained attachments, replays early notifications and preserves historical evidence without automatic cleanup', async () => {
  const h = harness()
  const s = await h.complete()
  const e = await eventHarness(h, s)
  await e.event('DOCU', documentId.toUpperCase())
  await e.event('DOCU', 'f'.repeat(32))
  assert.deepEqual((await e.lookup()).evidence, [])
  assert.equal((await e.subscriptions.inbox(e.route)).data.events.length, 2)
  await s.service.attachDocument({ uploadId: s.prepared.data.uploadId, projectId }, s.token)
  const result = await e.lookup()
  assert.equal(result.automaticCleanup, false)
  assert.equal(result.restorationStatus, 'unverified')
  assert.deepEqual(result.evidence.map(item => [item.submissionId, item.reason]), [[s.input.submissionId, 'document']])
  assert.equal((await e.subscriptions.inbox(e.route)).data.events.length, 1)
  assert.equal((await s.store.read()).data.intents[0].deletionEvents.document.nano, 1)
  await e.event('DOCU', documentId, 2)
  await e.lookup()
  await e.event('DOCU', documentId, 1)
  assert.equal((await e.lookup()).evidence[0].eventTime.nano, 2)
  await s.store.edit(data => { data.uploads[0].capabilityExpiresAt = Date.now() - 61000 })
  await s.service.handle({ operation: 'deleteUpload', uploadId: s.prepared.data.uploadId }, s.ctx.owner)
  assert.equal((await e.lookup()).evidence[0].reason, 'document')
})

test('version notifications require the exact owner/submission/document/version and cannot cross customer or connection scopes', async () => {
  const h = harness()
  const s = await h.complete()
  await s.service.attachDocument({ uploadId: s.prepared.data.uploadId, projectId }, s.token)
  const e = await eventHarness(h, s)
  await e.event('DOCV', documentVersionId)
  assert.equal((await e.lookup()).evidence[0].reason, 'version')
  for (const change of [
    { submissionId: randomUUID() }, { documentId: 'f'.repeat(32) }, { documentVersionId: 'f'.repeat(32) }
  ]) assert.deepEqual((await e.lookup([{ ...e.refs[0], ...change }])).evidence, [])
  assert.deepEqual((await e.lookup(e.refs, context(1, 'another-user'))).evidence, [])
  for (const ctx of [context(2), { ...s.ctx, connectionId: 'connection-replaced-aaaaaaaa' }]) {
    const other = h.service(ctx)
    const isolated = await eventHarness(h, { ...other, input: s.input })
    if (ctx.organizationId === s.ctx.organizationId) {
      await assert.rejects(isolated.event('DOCU', documentId), { code: 'TENANT_CONNECTION_CHANGED' })
      await assert.rejects(isolated.lookup(e.refs), { code: 'TENANT_CONNECTION_CHANGED' })
    } else {
      await isolated.event('DOCU', documentId)
      assert.deepEqual((await isolated.lookup(e.refs)).evidence, [])
    }
  }
})

test('expired and pre-attachment events cannot become tracked evidence and consumption preserves a newer concurrent notification', async () => {
  const h = harness()
  const s = await h.complete()
  await s.service.attachDocument({ uploadId: s.prepared.data.uploadId, projectId }, s.token)
  const e = await eventHarness(h, s)
  await e.subscriptions.recordEvents(e.route, 'DOCU',
    [{ type: 'DOCU', id: documentId, seconds: Math.floor(Date.now() / 1000) - 1, nano: 0 }])
  assert.deepEqual((await e.lookup()).evidence, [])
  await e.subscriptions.recordEvents(e.route, 'DOCV',
    [{ type: 'DOCV', id: documentVersionId, seconds: Math.floor(Date.now() / 1000), nano: 0 }],
    Date.now() - 86400001)
  assert.deepEqual((await e.lookup()).evidence, [])
  assert.ok((await e.subscriptions.inbox(e.route)).data.events.every(item => item.type !== 'DOCV'))
  await e.event('DOCU', documentId, 1)
  const old = (await e.subscriptions.inbox(e.route)).data.events
  await e.event('DOCU', documentId, 2)
  await e.subscriptions.recordEvents(e.route, null, [], Date.now(), old)
  assert.equal((await e.subscriptions.inbox(e.route)).data.events[0].nano, 2)
})

test('lost evidence commits retain the inbox for safe replay and wrong receiver bindings fail explicitly', async () => {
  const h = harness()
  const s = await h.complete()
  await s.service.attachDocument({ uploadId: s.prepared.data.uploadId, projectId }, s.token)
  const e = await eventHarness(h, s)
  await e.event('DOCU', documentId)
  h.hooks.afterPut = async (key, options) => {
    if (key.endsWith('/control.json') && JSON.parse(options.body).intents[0].deletionEvents) {
      h.hooks.afterPut = undefined
      throw new TypeError('Evidence acknowledgement lost')
    }
  }
  await assert.rejects(e.lookup(), { code: 'TENANT_UPLOAD_STORAGE_UNAVAILABLE' })
  assert.equal((await e.subscriptions.inbox(e.route)).data.events.length, 1)
  assert.equal((await e.lookup()).evidence.length, 1)
  const registration = await e.subscriptions.get(e.route)
  await e.subscriptions.save({ ...registration.data, receiver: 'https://wrong.example/receiver' }, registration.etag)
  await assert.rejects(e.lookup(), { code: 'TENANT_EVENT_BINDING_CHANGED' })
})

test('public evidence lookup uses verified connection ownership, strict triples and never enables legacy deletion proofs', async () => {
  const h = harness()
  const s = await h.complete()
  await s.service.attachDocument({ uploadId: s.prepared.data.uploadId, projectId }, s.token)
  const e = await eventHarness(h, s)
  await e.event('DOCV', documentVersionId)
  const a = approvalHarness(s, [])
  const action = createWorkfrontAction(e.config, { ...a.dependencies, ...e.dependencies })
  const result = await action(a.params({ operation: 'getTenantDeletionEvidence', receipts: e.refs }))
  assert.equal(result.statusCode, 200)
  assert.equal(result.body.data.evidence[0].reason, 'version')
  assert.equal(result.body.data.automaticCleanup, false)
  assert.equal((await action(a.params({
    operation: 'getTenantDeletionEvidence', receipts: Array.from({ length: 20 }, () => e.refs[0])
  }))).body.data.evidence.length, 20)
  for (const input of [
    { operation: 'getTenantDeletionEvidence', receipts: [] },
    { operation: 'getTenantDeletionEvidence', receipts: Array.from({ length: 21 }, () => e.refs[0]) },
    { operation: 'getTenantDeletionEvidence', receipts: [{ ...e.refs[0], owner: s.ctx.owner }] },
    { operation: 'getTenantDeletionEvidence', receipts: [{ ...e.refs[0], submissionId: 'invalid' }] },
    { operation: 'getTenantDeletionEvidence', receipts: e.refs, host: s.ctx.host }
  ]) assert.equal((await action(a.params(input))).statusCode, 400)
  const legacy = await action(a.params({ operation: 'getDeletionStatus',
    receipts: [{ documentId, documentVersionId }] }))
  assert.equal(legacy.body.error.code, 'TENANT_STORAGE_UNAVAILABLE')
  assert.equal(h.attachments.length, 1)
})

test('public tenant inline routing passes only the verified owner and individual token and returns the confirmed attachment', async () => {
  const h = harness()
  const s = h.service()
  const a = approvalHarness({ ...s, input: metadata() }, [])
  const workfront = createWorkfrontAction(a.selected, a.dependencies)
  const input = inlineMetadata()
  const result = await workfront(a.params(input))
  assert.equal(result.statusCode, 200)
  assert.equal(result.body.data.submissionId, input.submissionId)
  assert.equal(result.body.data.document.ID, documentId)
  assert.equal(h.transfers.length, 1)
  assert.equal(h.attachments.length, 1)
  assert.equal(h.dispatches.length, 0)
  assert.equal(a.calls.length, 0)
  const mismatched = a.params({ ...inlineMetadata() })
  mismatched.__ow_headers['x-workfront-access-token'] = 'another-grant'
  assert.equal((await workfront(mismatched)).statusCode, 403)
  assert.equal(h.transfers.length, 1)
})

test('public tenant staging and narrow attachment feed the same guarded connector and retain confirmation before success', async () => {
  const h = harness()
  const s = h.service()
  const a = approvalHarness({ ...s, input: metadata() }, [approvalReady, { approvalGuid: 'approval-1' }, approvalCreated])
  const workfront = createWorkfrontAction(a.selected, a.dependencies)
  const prepared = await workfront(a.params({
    ...metadata(), submissionId: a.input.submissionId
  }))
  assert.equal(prepared.statusCode, 201)
  const uploadId = prepared.body.data.uploadId
  h.save(s.store.objectKey(uploadId, 'staging'), 'abc')
  const finished = await workfront(a.params({ operation: 'finishUpload', uploadId, transferId: randomUUID(), tokenType: 'Bearer' }))
  assert.equal(finished.statusCode, 202)
  assert.equal((await s.service.runWorker(h.dispatches[0])).state, 'completed')
  const attached = await workfront(a.params({ operation: 'attachTenantDocument', uploadId, projectId }))
  assert.equal(attached.statusCode, 200)
  assert.deepEqual(attached.body.data, { ID: documentId, currentVersionID: documentVersionId })
  const created = await a.invoke()
  assert.equal(created.statusCode, 201)
  assert.equal(created.body.data.approvalGuid, 'approval-1')
  const intent = (await s.store.read()).data.intents[0]
  assert.equal(intent.approval.phase, 'confirmed')
  assert.equal(intent.approval.approvalGuid, created.body.data.approvalGuid)
  assert.equal(a.calls.filter(call => call.method === 'POST').length, 1)
  assert.equal(h.attachments.length, 1)
  assert.ok(a.calls.every(call => call.headers.Authorization === `Bearer ${s.token}`))
  assert.ok(!JSON.stringify((await s.store.read()).data).includes(s.token))
  const generic = await workfront(a.params({
    operation: 'apiRequest', tokenType: 'Bearer', method: 'POST', path: 'DOCU', body: { name: 'bypass' }
  }))
  assert.equal(generic.body.error.code, 'TENANT_SUBMISSION_NOT_READY')
  const forged = await workfront(a.params({ operation: 'attachTenantDocument', uploadId, projectId, documentVersionId }))
  assert.equal(forged.statusCode, 400)
})

test('attachment checks ESM project metadata through v22 while preserving the configured upload and document API version', async () => {
  const h = harness()
  const calls = []
  const s = await h.complete(h.service(context(), {
    rest: undefined,
    fetch: async (url, options) => {
      const target = new URL(url)
      calls.push({ target, ...options })
      if (target.pathname.endsWith('/upload')) return h.transfer(url, options)
      if (options.method === 'GET') {
        if (target.pathname !== `/attask/api/v22.0/PROJ/${projectId}`) {
          return new Response(JSON.stringify({ error: { message: 'Unsupported ESM field' } }), { status: 422 })
        }
        assert.equal(target.searchParams.get('fields'), 'ID,esmID')
        return new Response(JSON.stringify({ data: { ID: projectId, esmID: 'synthetic-esm' } }),
          { headers: { 'Content-Type': 'application/json' } })
      }
      assert.equal(target.pathname, '/attask/api/v21.0/DOCU')
      assert.equal(target.searchParams.get('fields'), 'ID,currentVersionID')
      const updates = JSON.parse(new URLSearchParams(options.body).get('updates'))
      assert.equal(updates.objID, projectId)
      assert.equal(updates.handle, 'synthetic-handle')
      return new Response(JSON.stringify({ data: { ID: documentId, currentVersionID: documentVersionId } }),
        { headers: { 'Content-Type': 'application/json' } })
    }
  }))
  const attached = await s.service.attachDocument({ uploadId: s.prepared.data.uploadId, projectId }, s.token)
  assert.equal(attached.documentVersionId, documentVersionId)
  assert.deepEqual(calls.map(call => call.target.pathname), [
    '/attask/api/v21.0/upload', `/attask/api/v22.0/PROJ/${projectId}`, '/attask/api/v21.0/DOCU'
  ])
  assert.ok(calls.every(call => call.target.hostname === s.ctx.host &&
    call.headers.Authorization === `Bearer ${s.token}` && call.redirect === 'manual' && call.credentials === 'omit'))
  assert.equal(config.version, '21.0')
  assert.equal((await s.store.read()).data.intents[0].phase, 'attached')
})

test('approval claims exclude other individuals, untracked versions, changed requests and concurrent creation', async () => {
  const h = harness()
  const s = await h.complete()
  await s.service.attachDocument({ uploadId: s.prepared.data.uploadId, projectId }, s.token)
  const { input } = approvalHarness(s, [])
  for (const candidate of [
    { ...input, submissionId: randomUUID() }, { ...input, documentVersionId: 'f'.repeat(32) }
  ]) await assert.rejects(s.service.claimApproval(candidate), { code: 'TENANT_APPROVAL_NOT_OWNED' })
  await assert.rejects(h.service(context(1, 'other-user')).service.claimApproval(input), { code: 'TENANT_APPROVAL_NOT_OWNED' })
  const claims = await Promise.allSettled([s.service.claimApproval(input), s.service.claimApproval(input)])
  assert.equal(claims.filter(item => item.status === 'fulfilled').length, 1)
  assert.equal(claims.find(item => item.status === 'rejected').reason.code, 'APPROVAL_OUTCOME_UNKNOWN')
  await s.service.recordApproval(input, { phase: 'rejected' })
  await assert.rejects(s.service.claimApproval({ ...input, templateId: 'another-template' }), { code: 'APPROVAL_OUTCOME_UNKNOWN' })
  await s.service.claimApproval(input)
  await s.service.recordApproval(input, { phase: 'unknown' })
  await assert.rejects(s.service.claimApproval(input), { code: 'APPROVAL_OUTCOME_UNKNOWN' })
  await s.store.edit(data => { data.uploads[0].capabilityExpiresAt = Date.now() - 61000 })
  await s.service.handle({ operation: 'deleteUpload', uploadId: s.prepared.data.uploadId }, s.ctx.owner)
  assert.equal((await s.store.read()).data.intents[0].approval.phase, 'unknown')
})

test('only a definite Frame readiness rejection permits the exact approval request to continue', async () => {
  const h = harness()
  const s = await h.complete()
  await s.service.attachDocument({ uploadId: s.prepared.data.uploadId, projectId }, s.token)
  const a = approvalHarness(s, [
    approvalReady, { status: 409, body: { code: 'FRAME_ASSET_NOT_READY', message: 'Not ready' } },
    approvalReady, { approvalGuid: 'approval-1' }, approvalCreated
  ])
  const rejected = await a.invoke()
  assert.equal(rejected.body.error.code, 'FRAME_ASSET_NOT_READY')
  assert.equal((await s.store.read()).data.intents[0].approval.phase, 'rejected')
  const continued = await a.invoke()
  assert.equal(continued.statusCode, 201)
  assert.equal((await s.store.read()).data.intents[0].approval.phase, 'confirmed')
  assert.equal(a.calls.filter(call => call.method === 'POST').length, 2)
})

test('uncertain provider outcomes and lost approval-tracking acknowledgements never authorize another POST', async () => {
  for (const failure of ['post', 'confirmation', 'claim', 'commit']) {
    const h = harness()
    const s = await h.complete()
    await s.service.attachDocument({ uploadId: s.prepared.data.uploadId, projectId }, s.token)
    let lost = false
    h.hooks.afterPut = async (_key, options) => {
      const phase = JSON.parse(options.body).intents?.[0]?.approval?.phase
      if (!lost && ((failure === 'claim' && phase === 'creating') || (failure === 'commit' && phase === 'confirmed'))) {
        lost = true
        throw new TypeError('Committed acknowledgement lost')
      }
    }
    const unavailable = () => { throw new TypeError('Connection lost') }
    const responses = failure === 'post' ? [approvalReady, unavailable, approvalReady]
      : failure === 'confirmation' ? [approvalReady, {}, unavailable, approvalReady]
        : failure === 'claim' ? [approvalReady, approvalReady]
          : [approvalReady, {}, approvalCreated, approvalReady]
    const a = approvalHarness(s, responses)
    const first = await a.invoke()
    assert.ok(first.statusCode >= 400, failure)
    assert.equal(first.body.error.reconciliationRequired, true, failure)
    const posts = a.calls.filter(call => call.method === 'POST').length
    assert.equal(posts, failure === 'claim' ? 0 : 1)
    const phase = (await s.store.read()).data.intents[0].approval.phase
    assert.equal(phase, failure === 'claim' ? 'creating' : failure === 'commit' ? 'confirmed' : 'unknown')
    assert.ok((await a.invoke()).statusCode >= 400)
    assert.equal(a.calls.filter(call => call.method === 'POST').length, posts)
  }
})

test('isolates sixty connections, environment/object keys and individual idempotency without a global fifty-entry index', async () => {
  const h = harness()
  for (let index = 1; index <= 60; index++) await h.prepare(h.service(context(index)))
  assert.equal([...h.blobs.keys()].filter(key => key.endsWith('/control.json')).length, 60)
  assert.ok(h.calls.every(call => call.key.startsWith('tenant-uploads/v1/') ||
    (call.key.startsWith('tenant-registry/v1/') && [undefined, 'GET', 'PUT'].includes(call.method)) ||
    (call.key.startsWith('tenant-deletions/v1/') && [undefined, 'GET'].includes(call.method))))
  const first = h.service()
  const second = h.service(context(1, 'another-user'))
  const input = metadata()
  const a = await h.prepare(first, input)
  const repeated = await first.service.handle(input, first.ctx.owner)
  assert.equal(repeated.data.uploadId, a.prepared.data.uploadId)
  const b = await h.prepare(second, input)
  assert.notEqual(b.prepared.data.uploadId, a.prepared.data.uploadId)
  await assert.rejects(second.service.handle({ operation: 'refreshUpload', uploadId: a.prepared.data.uploadId }, second.ctx.owner),
    { code: 'UPLOAD_NOT_OWNED' })
  const otherEnvironment = new TenantUploadStore({ ...config, ownerNamespace: 'another-environment' }, first.ctx, h.files, h.storageFetch)
  assert.notEqual(otherEnvironment.prefix, first.store.prefix)
  assert.equal((await otherEnvironment.read()).data.uploads.length, 0)
  const otherConnection = h.service(context(2))
  await assert.rejects(otherConnection.service.handle({ operation: 'refreshUpload', uploadId: a.prepared.data.uploadId }, otherConnection.ctx.owner),
    { code: 'UPLOAD_NOT_FOUND' })
})

test('quota reservations and owner/submission intent creation are one conditional commit under competing users', async () => {
  const h = harness()
  const tiny = { ...config, upload: { ...config.upload, maxBytes: 3, userBytes: 3, orgBytes: 3 } }
  const a = h.service(context(), { config: tiny })
  const b = h.service(context(1, 'another-user'), { config: tiny })
  const results = await Promise.allSettled([h.prepare(a), h.prepare(b)])
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1)
  assert.equal(results.find(item => item.status === 'rejected').reason.code, 'STORAGE_QUOTA_EXCEEDED')
  const data = (await a.store.read()).data
  assert.equal(data.uploads.length, 1)
  assert.equal(data.intents.length, 1)
  assert.equal(data.uploads[0].uploadId, data.intents[0].uploadId)
  assert.ok(h.calls.some(call => call.headers?.['If-Match']))
})

test('readiness stays fail-closed and cannot be bypassed with browser flags or stale health revisions', async () => {
  for (const authorize of [undefined, async () => ({ revision: 'old', expiresAt: Date.now() - 1 }),
    async () => ({ revision: 'too-long', expiresAt: Date.now() + 600000 })]) {
    const h = harness()
    const s = h.service(context(), { authorize })
    await assert.rejects(h.prepare(s), error => ['TENANT_SUBMISSION_NOT_READY', 'TENANT_READINESS_UNVERIFIED'].includes(error.code))
    assert.equal([...h.blobs.keys()].filter(key => key.startsWith('tenant-uploads/')).length, 0)
    assert.equal(h.capabilities.filter(item => item.permissions === 'w').length, 0)
  }
  const h = harness()
  let revision = 'first'
  const s = await h.prepare(h.service(context(), { authorize: async () => ({
    revision, expiresAt: Date.now() + 60000
  }) }))
  revision = 'changed'
  await assert.rejects(h.queue(s), { code: 'TENANT_READINESS_CHANGED' })
  await assert.rejects(s.service.handle({ ...metadata(), submissionAllowed: true }, s.ctx.owner), { code: 'INVALID_INPUT' })
  assert.equal(h.dispatches.length, 0)
})

test('admits only one executing job per individual and two per connection without cross-tenant contention', async () => {
  const h = harness()
  const a = h.service()
  const a1 = await h.queue(a)
  const a2 = await h.prepare(a)
  await assert.rejects(h.queue(a2), { code: 'TENANT_UPLOAD_BUSY' })
  await h.queue(h.service(context(1, 'second-user')))
  const c = await h.prepare(h.service(context(1, 'third-user')))
  await assert.rejects(h.queue(c), { code: 'TENANT_UPLOAD_BUSY' })
  await h.queue(h.service(context(2)))
  await a.service.runWorker(a1.worker)
  await h.queue(c)
  assert.equal(h.dispatches.length, 4)
})

test('configured Files admission atomically allows three jobs per user and six per connection, then releases capacity', async () => {
  const h = harness()
  const selected = { ...config, upload: { ...config.upload, maxConcurrentPerUser: 3, maxConcurrentPerTenant: 6 } }
  const firstUser = h.service(context(), { config: selected })
  const prepared = []
  for (let index = 0; index < 4; index++) prepared.push(await h.prepare(firstUser))
  const results = await Promise.allSettled(prepared.map(s => h.queue(s)))
  const admitted = results.filter(result => result.status === 'fulfilled')
  assert.equal(admitted.length, 3, JSON.stringify(results.filter(result => result.status === 'rejected').map(result => ({
    code: result.reason.code, message: result.reason.message
  }))))
  assert.deepEqual(results.filter(result => result.status === 'rejected').map(result => result.reason.code), ['TENANT_UPLOAD_BUSY'])
  const secondUser = h.service(context(1, 'second-user'), { config: selected })
  const secondPrepared = []
  for (let index = 0; index < 3; index++) secondPrepared.push(await h.prepare(secondUser))
  await Promise.all(secondPrepared.map(s => h.queue(s)))
  const thirdUser = h.service(context(1, 'third-user'), { config: selected })
  await assert.rejects(h.queue(await h.prepare(thirdUser)), { code: 'TENANT_UPLOAD_BUSY' })
  assert.equal(h.dispatches.length, 6)
  const first = admitted[0].value
  await first.service.runWorker(h.dispatches.find(worker => worker.uploadId === first.prepared.data.uploadId))
  await h.queue(await h.prepare(thirdUser))
  assert.equal(h.dispatches.length, 7)
})

test('streams only scoped sealed bytes, binds dispatch to the connection and never persists a grant', async () => {
  const h = harness()
  const s = await h.complete()
  assert.equal(h.dispatches.length, 1)
  assert.deepEqual(s.worker.tenant, {
    organizationId: s.ctx.organizationId, tenantId: s.ctx.tenantId, connectionId: s.ctx.connectionId
  })
  assert.equal(h.transfers.length, 1)
  assert.equal(h.transfers[0].url, `https://${s.ctx.host}/attask/api/v21.0/upload`)
  assert.equal(h.transfers[0].headers.Authorization, `Bearer ${s.token}`)
  assert.equal(h.transfers[0].headers['Content-Length'], String(h.transfers[0].bytes.length))
  assert.match(h.transfers[0].bytes.toString(), /\r\n\r\nabc\r\n--/)
  assert.equal((await s.store.read()).data.intents[0].phase, 'uploaded')
  assert.ok(!JSON.stringify((await s.store.read()).data).includes(s.token))
  assert.equal((await s.service.runWorker(s.worker)).claimed, false)
  assert.ok(h.capabilities.some(item => item.key.endsWith('/sealed') && item.urlType === 'internal'))
})

test('changed staging, revoked worker access and readiness loss stop before the Workfront POST', async () => {
  for (const failure of ['source', 'grant', 'readiness']) {
    const h = harness()
    let checks = 0
    const ctx = context()
    const s = await h.queue(h.service(ctx, {
      verifyWorker: async () => {
        checks++
        return failure === 'grant' && checks > 1 ? context(1, 'wrong-user') : ctx
      },
      authorize: async () => {
        if (failure === 'readiness' && checks > 1) throw new ProxyError(409, 'TENANT_SUBMISSION_NOT_READY', 'Not ready')
        return ready()
      }
    }))
    if (failure === 'source') h.save(s.store.objectKey(s.prepared.data.uploadId, 'staging'), 'xyz')
    const result = await s.service.runWorker(s.worker)
    assert.equal(result.state, 'failed')
    assert.equal(h.transfers.length, 0)
  }
})

test('Files workers reuse startup identity but freshly verify before both provider writes', async () => {
  for (const revokedAt of [0, 2, 3]) {
    const h = harness()
    const s = await h.queue(await h.prepare(h.service(), { ...metadata(), attachment: { projectId } }))
    let checks = 0
    let posts = 0
    const dependencies = {
      files: h.files, storageFetch: h.storageFetch, fetch: h.transfer, authorize: ready,
      findActiveConnection: async () => ({ ...s.ctx, state: 'active' }),
      identityServices: () => {
        checks++
        return {
          verifyIndividual: async () => ({ subject: revokedAt && checks >= revokedAt ? 'wrong-user' : 'synthetic-user' }),
          readCurrentCustomer: async () => [{ ID: s.ctx.customerId, imsOrgID: s.ctx.organizationId }],
          readWorkfrontSession: async () => ({ customerID: s.ctx.customerId, userID: 'f'.repeat(32), isAdmin: false })
        }
      },
      rest: async (method, path) => {
        if (path === `PROJ/${projectId}`) return { ID: projectId, esmID: 'synthetic-esm' }
        if (method === 'POST') { posts++; return { ID: documentId, currentVersionID: documentVersionId } }
        assert.equal(path, `DOCU/${documentId}`)
        return { ID: documentId, currentVersionID: documentVersionId, name: 'export.png', projectID: projectId }
      }
    }
    const running = runTenantUploadWorker(config, s.worker, dependencies)
    if (revokedAt === 3) await assert.rejects(running, { code: 'WORKFRONT_IDENTITY_MISMATCH' })
    else assert.equal((await running).state, revokedAt ? 'failed' : 'completed')
    assert.equal(checks, revokedAt === 2 ? 2 : 3)
    assert.equal(posts, revokedAt ? 0 : 1)
    assert.equal(h.transfers.length, revokedAt === 2 ? 0 : 1)
    const status = await s.service.handle({ operation: 'getUploadStatus', jobId: s.finished.data.jobId }, s.ctx.owner)
    assert.equal(status.data.state, revokedAt ? 'failed' : 'completed')
    if (!revokedAt) {
      assert.equal(status.data.document.ID, documentId)
      await assert.rejects(s.service.handle({ ...s.input, attachment: { projectId: 'f'.repeat(32) } }, s.ctx.owner),
        { code: 'UPLOAD_SUBMISSION_CONFLICT' })
      await assert.rejects(s.service.attachDocument({ uploadId: s.prepared.data.uploadId, projectId }, s.token),
        { code: 'WORKER_ATTACHMENT_REQUIRED' })
      assert.equal((await runTenantUploadWorker(config, s.worker, dependencies)).claimed, false)
      assert.equal(posts, 1)
    }
  }
})

test('combined DOCV workers use guarded native REST transport rather than the public mutation route', async () => {
  const h = harness()
  const original = await h.complete()
  await original.service.attachDocument({ uploadId: original.prepared.data.uploadId, projectId }, original.token)
  let currentVersionID = documentVersionId
  let versions = 0
  const response = data => new Response(JSON.stringify({ data }), { headers: { 'Content-Type': 'application/json' } })
  const s = await h.queue(await h.prepare(h.service(original.ctx, {
    rest: undefined,
    fetch: async (url, options) => {
      const path = new URL(url).pathname
      if (path.endsWith('/upload')) return h.transfer(url, options)
      if (path.includes('/unified-approvals-connector/')) return new Response(JSON.stringify({ isApprovalActive: true }))
      if (path.endsWith(`/PROJ/${projectId}`)) return response({ ID: projectId, esmID: 'synthetic-esm' })
      if (path.endsWith(`/DOCU/${documentId}`)) return response({
        ID: documentId, currentVersionID, projectID: projectId, name: 'Original name', currentVersion: { version: 1 }
      })
      assert.ok(path.endsWith('/DOCV'))
      assert.equal(options.method, 'POST')
      assert.equal(JSON.parse(new URLSearchParams(options.body).get('updates')).documentID, documentId)
      versions++
      currentVersionID = 'f'.repeat(32)
      return response({ ID: currentVersionID, documentID: documentId })
    }
  }), { ...metadata(), attachment: { projectId, documentId, expectedVersionId: documentVersionId } }))
  const result = await s.service.runWorker(s.worker)
  assert.equal(result.document.ID, documentId)
  assert.equal(result.document.currentVersionID, currentVersionID)
  assert.equal(result.document.name, 'Original name')
  assert.equal(versions, 1)
})

test('fresh private worker resolution rejects foreign principals and replaced registry identities before transfer', async () => {
  const h = harness()
  const s = await h.queue()
  let replaced = false
  const dependencies = {
    files: h.files, storageFetch: h.storageFetch, fetch: h.transfer, authorize: ready,
    findActiveConnection: async () => ({ ...s.ctx, state: 'active',
      ...(replaced ? { connectionId: 'replacement-connection-aaaa' } : {}) }),
    identityServices: headers => ({
      verifyIndividual: async () => ({ subject: headers.authorization === `Bearer ${s.token}` ? 'synthetic-user' : 'wrong-user' }),
      readCurrentCustomer: async () => [{ ID: s.ctx.customerId, imsOrgID: s.ctx.organizationId }],
      readWorkfrontSession: async () => ({ customerID: s.ctx.customerId, userID: 'f'.repeat(32), isAdmin: false })
    })
  }
  await assert.rejects(runTenantUploadWorker(config, { ...s.worker, accessToken: 'another-user-token' }, dependencies), { code: 'UPLOAD_NOT_OWNED' })
  replaced = true
  await assert.rejects(runTenantUploadWorker(config, s.worker, dependencies), { code: 'TENANT_CONNECTION_MISMATCH' })
  replaced = false
  await assert.rejects(runTenantUploadWorker(config, { ...s.worker, tenant: { ...s.worker.tenant, host: 'bad.example' } }, dependencies), { code: 'INVALID_INPUT' })
  await assert.rejects(runTenantUploadWorker(config, { ...s.worker, verifiedWorkerToken: s.token }, dependencies), { code: 'INVALID_INPUT' })
  const reordered = { ...s.worker, tenant: {
    connectionId: s.ctx.connectionId, tenantId: s.ctx.tenantId, organizationId: s.ctx.organizationId
  } }
  assert.equal((await runTenantUploadWorker(config, reordered, dependencies)).state, 'completed')
  assert.equal(h.transfers.length, 1)
})

test('an uncertain dispatch or a lost dispatch-intent acknowledgement can never dispatch twice', async () => {
  for (const failure of ['dispatch', 'storage']) {
    const h = harness()
    const s = await h.prepare(h.service(context(), {
      dispatch: async input => {
        h.dispatches.push(input)
        if (failure === 'dispatch') throw new TypeError('Synthetic dispatch acknowledgement lost')
        return 'a'.repeat(32)
      }
    }))
    if (failure === 'storage') h.hooks.afterPut = async (key, options) => {
      if (key.endsWith('/control.json') && JSON.parse(options.body).uploads[0].state === 'queued') {
        h.hooks.afterPut = undefined
        throw new TypeError('Synthetic persisted queue acknowledgement lost')
      }
    }
    const input = { operation: 'finishUpload', tokenType: 'Bearer', uploadId: s.prepared.data.uploadId, transferId: randomUUID() }
    await assert.rejects(s.service.handle(input, s.ctx.owner, s.token))
    await assert.rejects(s.service.handle(input, s.ctx.owner, s.token), { code: 'UPLOAD_DISPATCH_UNCONFIRMED' })
    assert.equal(h.dispatches.length, failure === 'dispatch' ? 1 : 0)
  }
})

test('only a backend-created attachment can enroll exact document/version IDs and repeats never POST again', async () => {
  const h = harness()
  const s = await h.complete()
  const input = { uploadId: s.prepared.data.uploadId, projectId }
  await assert.rejects(s.service.attachDocument({ ...input, documentId, documentVersionId }, s.token), { code: 'INVALID_INPUT' })
  const result = await s.service.attachDocument(input, s.token)
  assert.deepEqual(result, { ...input, submissionId: s.input.submissionId, phase: 'attached', documentId, documentVersionId })
  assert.deepEqual(await s.service.attachDocument(input, s.token), result)
  assert.equal(h.attachments.length, 1)
  assert.equal(h.attachments[0].body.updates.handle, 'synthetic-handle')
  assert.equal(h.attachments[0].body.updates.objID, projectId)
  const saved = (await s.store.read()).data.intents[0]
  assert.equal(saved.phase, 'attached')
  assert.equal(saved.documentId, documentId)
  assert.equal(saved.documentVersionId, documentVersionId)
})

test('concurrent attachment attempts cannot both pass the durable creation claim', async () => {
  const h = harness()
  let release
  let readers = 0
  const barrier = new Promise(resolve => { release = resolve })
  const s = await h.complete(h.service(context(), {
    rest: async method => {
      if (method === 'GET') {
        if (++readers === 2) release()
        await barrier
        return { ID: projectId, esmID: 'synthetic-esm' }
      }
      h.attachments.push({})
      return { ID: documentId, currentVersionID: documentVersionId }
    }
  }))
  const input = { uploadId: s.prepared.data.uploadId, projectId }
  const results = await Promise.allSettled([
    s.service.attachDocument(input, s.token), s.service.attachDocument(input, s.token)
  ])
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1)
  assert.equal(results.find(item => item.status === 'rejected').reason.code, 'TENANT_ATTACHMENT_UNCONFIRMED')
  assert.equal(h.attachments.length, 1)
})

test('unknown transfers and lost worker commits retain recovery state without replay or fabricated handles', async () => {
  for (const failure of ['transfer', 'commit']) {
    const h = harness()
    const s = await h.queue(h.service(context(), {
      fetch: async (...args) => {
        const result = await h.transfer(...args)
        if (failure === 'transfer') throw new TypeError('Synthetic upload acknowledgement lost')
        return result
      }
    }))
    if (failure === 'commit') h.hooks.afterPut = async (key, options) => {
      if (key.endsWith('/control.json') && JSON.parse(options.body).uploads[0].state === 'completed') {
        h.hooks.afterPut = undefined
        throw new TypeError('Synthetic completion acknowledgement lost')
      }
    }
    if (failure === 'commit') await assert.rejects(s.service.runWorker(s.worker), { code: 'TENANT_UPLOAD_STORAGE_UNAVAILABLE' })
    else assert.equal((await s.service.runWorker(s.worker)).state, 'outcomeUnknown')
    assert.equal((await s.service.runWorker(s.worker)).claimed, false)
    const state = await s.service.handle({ operation: 'getUploadStatus', jobId: s.worker.jobId }, s.ctx.owner)
    const intent = await s.service.submissionStatus(s.prepared.data.uploadId)
    if (failure === 'transfer') {
      assert.equal(state.data.handle, undefined)
      assert.equal(intent.phase, 'uploadUnknown')
      await assert.rejects(s.service.attachDocument({ uploadId: s.prepared.data.uploadId, projectId }, s.token),
        { code: 'TENANT_ATTACHMENT_UNCONFIRMED' })
    } else {
      assert.equal(state.data.state, 'completed')
      assert.equal(state.data.handle, 'synthetic-handle')
      assert.equal(intent.phase, 'uploaded')
    }
    assert.equal(h.transfers.length, 1)
    assert.equal(h.attachments.length, 0)
  }
})

test('attachment intent is durable before POST and uncertain provider/storage outcomes preserve IDs without replay', async () => {
  for (const failure of ['intent', 'provider', 'tracking', 'version']) {
    const h = harness()
    let s
    s = await h.complete(h.service(context(), {
      rest: async method => {
        if (method === 'GET') return { ID: projectId, esmID: 'synthetic-esm' }
        assert.equal((await s.store.read()).data.intents[0].phase, 'attaching')
        h.attachments.push({})
        if (failure === 'provider') throw new TypeError('Synthetic remote acknowledgement lost')
        return { ID: documentId, ...(failure === 'version' ? {} : { currentVersionID: documentVersionId }) }
      }
    }))
    if (['intent', 'tracking'].includes(failure)) h.hooks.afterPut = async (key, options) => {
      if (!key.startsWith('tenant-uploads/')) return
      const phase = JSON.parse(options.body).intents[0].phase
      if (phase === (failure === 'intent' ? 'attaching' : 'attached')) {
        h.hooks.afterPut = undefined
        throw new TypeError('Synthetic metadata acknowledgement lost')
      }
    }
    const input = { uploadId: s.prepared.data.uploadId, projectId }
    await assert.rejects(s.service.attachDocument(input, s.token), error => {
      if (failure === 'tracking') {
        assert.equal(error.documentId, documentId)
        assert.equal(error.documentVersionId, documentVersionId)
      }
      return true
    })
    if (failure === 'tracking') assert.equal((await s.service.attachDocument(input, s.token)).phase, 'attached')
    else await assert.rejects(s.service.attachDocument(input, s.token), { code: 'TENANT_ATTACHMENT_UNCONFIRMED' })
    assert.equal(h.attachments.length, failure === 'intent' ? 0 : 1)
    if (failure === 'version') {
      assert.equal((await s.service.submissionStatus(input.uploadId)).documentId, documentId)
      assert.equal((await s.service.submissionStatus(input.uploadId)).documentVersionId, undefined)
    }
  }
})

test('targeted cleanup waits for capabilities, preserves retained tracking, and never recycles an old submission UUID', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const h = harness()
  const s = await h.complete()
  await s.service.attachDocument({ uploadId: s.prepared.data.uploadId, projectId }, s.token)
  await assert.rejects(s.service.handle({ operation: 'deleteUpload', uploadId: s.prepared.data.uploadId }, s.ctx.owner), { code: 'UPLOAD_CAPABILITY_ACTIVE' })
  t.mock.timers.tick(100000)
  await s.service.handle({ operation: 'deleteUpload', uploadId: s.prepared.data.uploadId }, s.ctx.owner)
  assert.equal((await s.store.read()).data.uploads.length, 0)
  assert.equal((await s.service.submissionStatus(s.prepared.data.uploadId)).phase, 'attached')
  await assert.rejects(s.service.handle(s.input, s.ctx.owner), { code: 'TENANT_SUBMISSION_REPLAY_BLOCKED' })
  assert.equal(h.attachments.length, 1)
  assert.ok(h.calls.filter(item => item.method === 'DELETE').every(item => item.key.startsWith(s.store.prefix)))
})

test('Files retains its pre-cutover intent boundary and rejects foreign/corrupt/oversized ledgers', async () => {
  const h = harness()
  const s = h.service()
  const data = s.store.empty()
  for (let index = 0; index < MAX_INTENTS; index++) data.intents.push({
    uploadId: randomUUID(), submissionId: randomUUID(), owner: s.ctx.owner,
    metadataDigest: 'a'.repeat(64), phase: 'cancelled', createdAt: Date.now(), filesRemoved: true
  })
  const key = s.store.prefix + 'control.json'
  h.save(key, JSON.stringify(data))
  await assert.rejects(h.prepare(s), { code: 'TENANT_TRACKING_QUOTA_EXCEEDED' })
  assert.equal((await s.store.read()).data.intents.length, MAX_INTENTS)
  data.scope.host = 'foreign.my.workfront.adobe.com'
  h.save(key, JSON.stringify(data))
  await assert.rejects(s.store.read(), { code: 'TENANT_UPLOAD_RECORD_INVALID' })
  h.save(key, ' '.repeat(MAX_BYTES + 1))
  await assert.rejects(s.store.read(), { code: 'TENANT_UPLOAD_RECORD_INVALID' })
})
