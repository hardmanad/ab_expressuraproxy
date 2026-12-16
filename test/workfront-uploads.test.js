const assert = require('node:assert/strict')
const { test } = require('node:test')
const { Readable } = require('node:stream')
const { randomUUID, createHash } = require('node:crypto')
const { createUploadService, dispatchWorker, settings } = require('../actions/workfront-proxy/uploads')
const { UploadStore, objectKey } = require('../actions/workfront-proxy/storage')
const { verifiedOwner } = require('../actions/workfront-proxy/identity')
const { validateInput, ProxyError } = require('../actions/workfront-proxy/validation')
const { createAction } = require('../actions/workfront-proxy')

const owner = 'a'.repeat(64)
const other = 'b'.repeat(64)
const config = {
  host: 'tenant.my.workfront.adobe.com', version: '21.0', timeout: 100,
  origins: ['https://localhost:5241'], imsOrg: '000000000000000000000001@AdobeOrg',
  ownerNamespace: 'synthetic-runtime-namespace',
  upload: {
    maxBytes: 104857600, capabilitySeconds: 120, allocationSeconds: 3600,
    retentionSeconds: 86400, workerMs: 1000, userBytes: 209715200,
    orgBytes: 5368709120, contentTypes: ['image/png', 'video/mp4']
  }
}

function metadata () {
  return { operation: 'prepareUpload', fileName: 'export.png', contentType: 'image/png', sizeBytes: 3, submissionId: randomUUID() }
}

function memoryStore () {
  let data = { uploads: [] }
  const calls = { capabilities: [], removed: [], sealed: [], reads: [] }
  const files = { createReadStream: async key => {
    calls.reads.push(key)
    return Readable.from([Buffer.from('abc')])
  } }
  return {
    files, calls,
    get data () { return data },
    read: async () => ({ data: structuredClone(data), etag: 'etag' }),
    edit: async change => {
      const next = structuredClone(data)
      const result = change(next)
      data = next
      return structuredClone(result)
    },
    capability: async (key, permissions, seconds) => {
      calls.capabilities.push({ key, permissions, seconds })
      return { url: 'https://storage.example/scoped?signature=not-real', expiresAt: Date.now() + seconds * 1000 }
    },
    properties: async () => ({ sizeBytes: 3, etag: '"staging-v1"' }),
    seal: async record => { calls.sealed.push(record); return { sizeBytes: record.sizeBytes, etag: '"sealed-v1"' } },
    remove: async id => { calls.removed.push(id) }
  }
}

function service (storage, overrides = {}) {
  const dispatches = []
  const upstream = []
  const dispatch = async input => { dispatches.push(input); return 'a'.repeat(32) }
  const fetch = async (url, options) => {
    const chunks = []
    for await (const chunk of options.body) chunks.push(chunk)
    upstream.push({ url: String(url), ...options, bytes: Buffer.concat(chunks) })
    return new Response(JSON.stringify({ data: { handle: 'handle-1' } }), { headers: { 'Content-Type': 'application/json' } })
  }
  return { dispatches, upstream, action: createUploadService(config, { store: storage, dispatch, fetch, ...overrides }) }
}

async function queued (storage, h = service(storage)) {
  const prepared = await h.action.handle(metadata(), owner)
  const transferId = randomUUID()
  const finished = await h.action.handle({
    operation: 'finishUpload', uploadId: prepared.data.uploadId, transferId, tokenType: 'sessionID'
  }, owner, 'wf-sensitive-token')
  return { h, prepared, finished, transferId, worker: {
    uploadId: prepared.data.uploadId, jobId: finished.data.jobId, tokenType: 'sessionID', accessToken: 'wf-sensitive-token'
  } }
}

test('verifies an IMS subject remotely, returns only an owner hash and fails closed on absent/invalid identity', async () => {
  const calls = []
  const headers = { authorization: 'Bearer ims-token', 'x-gw-ims-org-id': config.imsOrg }
  const fetch = async (url, options) => {
    calls.push({ url, ...options })
    return new Response(JSON.stringify({ sub: 'verified-subject', name: 'not-retained' }))
  }
  const result = await verifiedOwner(headers, config, fetch)
  assert.match(result, /^[a-f0-9]{64}$/)
  assert.equal(result, await verifiedOwner(headers, config, fetch))
  const legacyHash = createHash('sha256')
    .update('synthetic-runtime-namespace\0' + config.imsOrg + '\0verified-subject').digest('hex')
  assert.equal(result, legacyHash)
  assert.notEqual(result, await verifiedOwner(headers, { ...config, ownerNamespace: 'other-namespace' }, fetch))
  assert.equal(calls[0].url, 'https://ims-na1.adobelogin.com/ims/userinfo/v2')
  assert.deepEqual(calls[0].headers, { Authorization: 'Bearer ims-token', Accept: 'application/json' })
  for (const response of [new Response('{}'), new Response('{"sub":""}'), new Response('{bad'), new Response('', { status: 401 })]) {
    await assert.rejects(verifiedOwner(headers, config, async () => response), { code: 'IMS_PRINCIPAL_UNAVAILABLE' })
  }
  await assert.rejects(verifiedOwner(headers, { ...config, ownerNamespace: undefined }, async () => {
    assert.fail('Invalid ownership configuration must not contact IMS')
  }), { code: 'CONFIGURATION_ERROR' })
})

test('allocates private owner-bound staging, deduplicates submission metadata, validates quotas and refreshes only open staging', async () => {
  const storage = memoryStore()
  const h = service(storage)
  const input = metadata()
  const first = await h.action.handle(input, owner)
  const repeated = await h.action.handle(input, owner)
  assert.equal(first.statusCode, 201)
  assert.equal(repeated.statusCode, 200)
  assert.equal(first.data.uploadId, repeated.data.uploadId)
  assert.equal(storage.data.uploads.length, 1)
  assert.equal(first.data.upload.protocol, 'azure-block-blob-put')
  assert.deepEqual(first.data.upload.headers, { 'Content-Type': 'image/png', 'x-ms-blob-type': 'BlockBlob' })
  assert.equal(storage.calls.capabilities[0].permissions, 'w')
  assert.equal(storage.calls.capabilities[0].key, objectKey(first.data.uploadId, 'staging'))
  const issue = storage.capability
  storage.capability = async (...args) => {
    const signed = await issue(...args)
    storage.data.uploads[0].state = 'queued'
    return signed
  }
  await assert.rejects(h.action.handle({ operation: 'refreshUpload', uploadId: first.data.uploadId }, owner), { code: 'UPLOAD_CLOSED' })
  storage.capability = issue
  storage.data.uploads[0].state = 'open'
  await assert.rejects(h.action.handle({ ...input, sizeBytes: 4 }, owner), { code: 'UPLOAD_SUBMISSION_CONFLICT' })
  await assert.rejects(h.action.handle({ operation: 'refreshUpload', uploadId: first.data.uploadId }, other), { code: 'UPLOAD_NOT_OWNED' })
  storage.data.uploads[0].expiresAt = 0
  await assert.rejects(h.action.handle({ operation: 'refreshUpload', uploadId: first.data.uploadId }, owner), { code: 'UPLOAD_EXPIRED' })
  storage.data.uploads[0].sizeBytes = config.upload.userBytes
  await assert.rejects(h.action.handle(metadata(), owner), { code: 'STORAGE_QUOTA_EXCEEDED' })
})

test('validates upload metadata and strict fields without imposing Runtime byte limits on referenced data', () => {
  validateInput(metadata(), config)
  for (const extra of [
    { fileName: '../export.png' }, { fileName: 'x"\r\ninjection' }, { contentType: 'application/x-executable' },
    { sizeBytes: 0 }, { sizeBytes: config.upload.maxBytes + 1 }, { submissionId: 'unverified-id' }, { url: 'https://evil.example' }
  ]) assert.throws(() => validateInput({ ...metadata(), ...extra }, config), { code: 'INVALID_INPUT' })
  assert.equal(validateInput({ ...metadata(), sizeBytes: config.upload.maxBytes }, config).sizeBytes, config.upload.maxBytes)
  assert.throws(() => settings({ ...config, upload: { ...config.upload, workerMs: 600001 } }))
})

test('finish verifies size, commits one atomic job, blocks refresh and does not persist credentials', async () => {
  const storage = memoryStore()
  const { h, prepared, finished, transferId, worker } = await queued(storage)
  assert.equal(finished.statusCode, 202)
  assert.equal(h.dispatches.length, 1)
  assert.equal(h.dispatches[0].accessToken, 'wf-sensitive-token')
  assert.ok(!JSON.stringify(storage.data).includes('sensitive-token'))
  await assert.rejects(h.action.runWorker({ ...worker, __OW_API_KEY: 'caller-override' }), { code: 'INVALID_INPUT' })
  const duplicate = await h.action.handle({ operation: 'finishUpload', uploadId: prepared.data.uploadId, transferId, tokenType: 'Bearer' }, owner, 'other-wf-token')
  assert.equal(duplicate.statusCode, 200)
  assert.equal(h.dispatches.length, 1)
  await assert.rejects(h.action.handle({ operation: 'refreshUpload', uploadId: prepared.data.uploadId }, owner), { code: 'UPLOAD_CLOSED' })
  await assert.rejects(h.action.handle({ operation: 'finishUpload', uploadId: prepared.data.uploadId, transferId: randomUUID(), tokenType: 'Bearer' }, owner, 'token'), { code: 'UPLOAD_TRANSFER_CONFLICT' })
  const wrong = memoryStore()
  wrong.properties = async () => ({ sizeBytes: 4, etag: '"changed"' })
  const otherService = service(wrong)
  const allocation = await otherService.action.handle(metadata(), owner)
  await assert.rejects(otherService.action.handle({ operation: 'finishUpload', uploadId: allocation.data.uploadId, transferId: randomUUID(), tokenType: 'Bearer' }, owner, 'wf-token'), { code: 'UPLOAD_SIZE_MISMATCH' })
  assert.equal(otherService.dispatches.length, 0)
})

test('concurrent finish calls and duplicate workers cannot dispatch or execute twice', async () => {
  const storage = memoryStore()
  let release
  let dispatches = 0
  const h = service(storage, { dispatch: async () => {
    dispatches++
    await new Promise(resolve => { release = resolve })
    return 'a'.repeat(32)
  } })
  const prepared = await h.action.handle(metadata(), owner)
  const input = { operation: 'finishUpload', uploadId: prepared.data.uploadId, transferId: randomUUID(), tokenType: 'Bearer' }
  const pending = h.action.handle(input, owner, 'wf-token')
  while (!release) await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(h.action.handle(input, owner, 'wf-token'), { code: 'UPLOAD_DISPATCH_UNCONFIRMED' })
  release()
  const finished = await pending
  assert.equal(dispatches, 1)
  const worker = { uploadId: prepared.data.uploadId, jobId: finished.data.jobId, tokenType: 'Bearer', accessToken: 'wf-sensitive-token' }
  const results = await Promise.all([h.action.runWorker(worker), h.action.runWorker(worker)])
  assert.equal(results.filter(result => result.state === 'completed').length, 1)
  assert.equal(h.upstream.length, 1)
})

test('streams sealed bytes using verified multipart field, exact length and one selected token transport', async () => {
  const storage = memoryStore()
  const { h, worker } = await queued(storage)
  const result = await h.action.runWorker(worker)
  assert.equal(result.state, 'completed')
  assert.equal(result.handle, 'handle-1')
  assert.equal(h.upstream.length, 1)
  const call = h.upstream[0]
  assert.equal(call.url, 'https://tenant.my.workfront.adobe.com/attask/api/v21.0/upload')
  assert.equal(call.headers.SessionID, 'wf-sensitive-token')
  assert.equal(call.headers.Authorization, undefined)
  assert.equal(call.headers['Content-Length'], String(call.bytes.length))
  assert.match(call.bytes.toString(), /name="uploadedFile"; filename="export.png"/)
  assert.match(call.bytes.toString(), /\r\n\r\nabc\r\n--/)
  assert.equal(call.redirect, 'manual')
  assert.equal(call.credentials, 'omit')
  assert.ok(storage.calls.reads[0].endsWith('/sealed'))
  assert.equal(storage.calls.sealed[0].sourceETag, '"staging-v1"')
  assert.ok(!JSON.stringify(storage.data).includes('sensitive-token'))
  const status = await h.action.handle({ operation: 'getUploadStatus', jobId: worker.jobId }, owner)
  assert.equal(status.data.handle, 'handle-1')
  await assert.rejects(h.action.handle({ operation: 'getUploadStatus', jobId: worker.jobId }, other), { code: 'UPLOAD_NOT_OWNED' })
})

test('changed source fails before Workfront; uncertain transfers and ambiguous dispatch never retry or fabricate handles', async () => {
  const changed = memoryStore()
  changed.seal = async () => { throw new ProxyError(409, 'UPLOAD_CHANGED', 'Changed staging file') }
  const first = await queued(changed)
  const failed = await first.h.action.runWorker(first.worker)
  assert.equal(failed.state, 'failed')
  assert.equal(failed.error.code, 'UPLOAD_CHANGED')
  assert.equal(first.h.upstream.length, 0)
  for (const fetch of [
    async () => { throw new TypeError('wf-sensitive-token disconnected') },
    async () => new Response('{"handle":"fake"}'),
    async () => new Response('<html>secret</html>'),
    async () => new Response('', { status: 503 })
  ]) {
    const storage = memoryStore()
    const h = service(storage, { fetch })
    const next = await queued(storage, h)
    const result = await h.action.runWorker(next.worker)
    assert.equal(result.state, 'outcomeUnknown')
    assert.equal(result.error.reconciliationRequired, true)
    assert.equal(result.handle, undefined)
    assert.ok(!JSON.stringify(result).includes('sensitive-token'))
    assert.equal((await h.action.runWorker(next.worker)).claimed, false)
  }
  const storage = memoryStore()
  const h = service(storage, { dispatch: async () => { throw new TypeError('dispatch connection lost') } })
  const allocation = await h.action.handle(metadata(), owner)
  const input = { operation: 'finishUpload', uploadId: allocation.data.uploadId, transferId: randomUUID(), tokenType: 'Bearer' }
  const failure = await h.action.handle(input, owner, 'wf-sensitive-token').catch(error => error)
  assert.equal(failure.code, 'UPLOAD_DISPATCH_UNKNOWN')
  assert.ok(failure.jobId)
  assert.equal(storage.data.uploads[0].state, 'outcomeUnknown')
  await assert.rejects(h.action.handle(input, owner, 'wf-sensitive-token'), { code: 'UPLOAD_DISPATCH_UNCONFIRMED' })
})

test('worker deadline cancels a stalled transfer and marks its outcome uncertain', async () => {
  const storage = memoryStore()
  let cancelled = false
  const h = service(storage, { fetch: async (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => { cancelled = true; reject(new Error('abort')) }, { once: true })
  }) })
  const next = await queued(storage, h)
  assert.equal((await h.action.runWorker(next.worker)).state, 'outcomeUnknown')
  assert.equal(cancelled, true)
})

test('cleanup waits for capabilities/workers, removes exact owned references, handles stale jobs and reports failures', async () => {
  const storage = memoryStore()
  const h = service(storage)
  const prepared = await h.action.handle(metadata(), owner)
  await assert.rejects(h.action.handle({ operation: 'deleteUpload', uploadId: prepared.data.uploadId }, owner), { code: 'UPLOAD_CAPABILITY_ACTIVE' })
  assert.equal(storage.data.uploads[0].state, 'deleting')
  storage.data.uploads[0].capabilityExpiresAt = 0
  const deletion = await h.action.handle({ operation: 'deleteUpload', uploadId: prepared.data.uploadId }, owner)
  assert.equal(deletion.data.deleted, true)
  assert.deepEqual(storage.calls.removed, [prepared.data.uploadId])
  assert.equal(storage.data.uploads.length, 0)
  const next = await queued(storage, h)
  await assert.rejects(h.action.handle({ operation: 'deleteUpload', uploadId: next.worker.uploadId }, owner), { code: 'UPLOAD_ACTIVE' })
  storage.data.uploads[0].queuedAt = Date.now() - 1000000
  storage.data.uploads[0].retainUntil = 0
  storage.data.uploads[0].capabilityExpiresAt = 0
  const result = await h.action.cleanup()
  assert.equal(result.deleted, 1)
  assert.equal(storage.data.uploads.length, 0)
  const broken = await h.action.handle(metadata(), owner)
  storage.data.uploads[0].expiresAt = 0
  storage.data.uploads[0].capabilityExpiresAt = 0
  storage.remove = async () => { throw new ProxyError(503, 'UPLOAD_CLEANUP_FAILED', 'Deletion rejected') }
  await assert.rejects(h.action.cleanup(), { code: 'UPLOAD_CLEANUP_FAILED' })
  assert.equal(storage.data.uploads[0].uploadId, broken.data.uploadId)
  assert.equal(storage.data.uploads[0].state, 'deleting')
})

test('actual metadata store uses conditional commits, scoped capabilities and bounded conflict retries', async () => {
  const calls = []
  const files = { generatePresignURL: async (key, options) =>
    `https://storage.example/container/${key}?sp=${options.permissions}&sr=b&se=${encodeURIComponent(new Date(Date.now() + 60000).toISOString())}&sig=not-real` }
  let reads = 0
  const fetch = async (url, options) => {
    calls.push({ url, ...options })
    if (options.method !== 'PUT') {
      reads++
      return new Response(JSON.stringify({ uploads: [] }), { headers: { etag: reads === 1 ? '"v1"' : '"v2"' } })
    }
    return new Response(null, { status: reads === 1 ? 412 : 201 })
  }
  const storage = new UploadStore(files, fetch)
  await storage.edit(data => { data.uploads.push({ uploadId: randomUUID() }) })
  const puts = calls.filter(call => call.method === 'PUT')
  assert.equal(puts.length, 2)
  assert.equal(puts[0].headers['If-Match'], '"v1"')
  assert.equal(puts[1].headers['If-Match'], '"v2"')
  assert.equal(puts[0].headers['x-ms-blob-type'], 'BlockBlob')
  assert.equal(calls[0].redirect, 'manual')
  const conflict = new UploadStore(files, async (url, options) => options.method === 'PUT'
    ? new Response(null, { status: 409 }) : new Response(null, { status: 404 }))
  await assert.rejects(conflict.edit(() => {}), { code: 'STORAGE_BUSY' })
})

test('actual storage sealing uses internal source ETag conditions and validates copy completion before streaming', async () => {
  const capabilities = []
  const calls = []
  const id = randomUUID()
  const files = { generatePresignURL: async (key, options) => {
    capabilities.push({ key, ...options })
    return `https://storage.example/container/${key}?sp=${options.permissions}&sr=b&se=${encodeURIComponent(new Date(Date.now() + options.expiryInSeconds * 1000).toISOString())}&sig=not-real`
  } }
  const fetch = async (url, options) => {
    calls.push({ url, ...options })
    return options.method === 'PUT' ? new Response(null, { status: 202 }) : new Response(null, {
      headers: { 'content-length': '3', etag: '"sealed"', 'x-ms-copy-status': 'success' }
    })
  }
  const storage = new UploadStore(files, fetch)
  const record = { uploadId: id, sourceETag: '"staging"', sizeBytes: 3 }
  await storage.seal(record, new AbortController().signal)
  assert.equal(capabilities[0].urlType, 'internal')
  assert.ok(capabilities.every(item => item.urlType === 'internal'))
  assert.equal(capabilities[0].permissions, 'r')
  assert.equal(calls[0].headers['x-ms-source-if-match'], '"staging"')
  assert.equal(calls[0].headers['If-None-Match'], '*')
  assert.equal(calls[1].method, 'HEAD')
  assert.ok(String(calls[0].url).includes('/sealed?'))
  const changed = new UploadStore(files, async () => new Response(null, { status: 412 }))
  await assert.rejects(changed.seal(record, new AbortController().signal), { code: 'UPLOAD_CHANGED' })
  const failed = new UploadStore(files, async (url, options) => options.method === 'PUT'
    ? new Response(null, { status: 202 }) : new Response(null, {
      headers: { 'content-length': '0', etag: '"failed"', 'x-ms-copy-status': 'failed' }
    }))
  await assert.rejects(failed.seal(record, new AbortController().signal), { code: 'UPLOAD_SEAL_FAILED' })
})

test('metadata edits bypass stale external reads while browser upload capabilities remain external', async () => {
  const capabilities = []
  const requests = []
  let version = 1
  let committed = { uploads: [] }
  const files = { generatePresignURL: async (key, options) => {
    capabilities.push({ key, ...options })
    const host = options.urlType === 'internal' ? 'direct.example' : 'frontdoor.example'
    return `https://${host}/container/${key}?sp=${options.permissions}&sr=b&se=${encodeURIComponent(new Date(Date.now() + 60000).toISOString())}&sig=not-real`
  } }
  const fetch = async (url, options) => {
    requests.push({ url, ...options })
    if (options.method !== 'PUT') {
      if (new URL(url).hostname === 'frontdoor.example') {
        return new Response(JSON.stringify({ uploads: [] }), { headers: { etag: '"stale"' } })
      }
      return new Response(JSON.stringify(committed), { headers: { etag: `"v${version}"` } })
    }
    if (options.headers['If-Match'] !== `"v${version}"`) return new Response(null, { status: 412 })
    committed = JSON.parse(options.body)
    version++
    return new Response(null, { status: 201 })
  }
  const storage = new UploadStore(files, fetch)
  const first = randomUUID()
  const second = randomUUID()
  await storage.edit(data => { data.uploads.push({ uploadId: first }) })
  await storage.edit(data => { data.uploads.push({ uploadId: second }) })
  assert.deepEqual((await storage.read()).data.uploads, [{ uploadId: first }, { uploadId: second }])
  assert.ok(requests.every(item => new URL(item.url).hostname === 'direct.example'))
  assert.equal(requests.filter(item => item.method === 'PUT').length, 2)
  const browserCapability = await storage.capability(objectKey(first, 'staging'), 'w')
  assert.equal(new URL(browserCapability.url).hostname, 'frontdoor.example')
  assert.equal(capabilities.at(-1).permissions, 'w')
  assert.equal(capabilities.at(-1).urlType, 'external')
})

test('public staging calls remain IMS-authenticated, verify ownership independently and never require Workfront credentials for prepare', async () => {
  const storage = memoryStore()
  const h = service(storage)
  let imsCalls = 0
  let principals = 0
  const logs = []
  const action = createAction(config, {
    validateIMS: async () => { imsCalls++ },
    verifiedOwner: async () => { principals++; return owner },
    uploads: h.action, logger: { info: value => logs.push(value), error: value => logs.push(value) }
  })
  const params = {
    __ow_method: 'post', __ow_headers: { authorization: 'Bearer ims-sensitive-token', 'x-gw-ims-org-id': config.imsOrg, 'content-type': 'application/json', origin: config.origins[0] },
    __ow_body: Buffer.from(JSON.stringify(metadata())).toString('base64')
  }
  const result = await action(params)
  assert.equal(result.statusCode, 201)
  assert.equal(imsCalls, 1)
  assert.equal(principals, 1)
  assert.equal(result.headers['Access-Control-Allow-Origin'], config.origins[0])
  assert.ok(!JSON.stringify(logs).includes('signature'))
  assert.ok(!JSON.stringify(logs).includes('sensitive-token'))
  const missing = await action({ ...params, __ow_headers: { ...params.__ow_headers, authorization: undefined } })
  assert.equal(missing.statusCode, 401)
  assert.equal(imsCalls, 1)
})

test('native private worker dispatch uses Runtime credentials only, validates activation confirmation and never carries IMS identity', async () => {
  const calls = []
  const input = { uploadId: randomUUID(), jobId: randomUUID(), tokenType: 'Bearer', accessToken: 'wf-sensitive-token' }
  const fetch = async (url, options) => {
    calls.push({ url: String(url), ...options })
    return new Response(JSON.stringify({ activationId: 'a'.repeat(32) }), { status: 202 })
  }
  const environment = { __OW_API_KEY: 'runtime-key', __OW_API_HOST: 'https://runtime.example', __OW_NAMESPACE: 'synthetic-runtime-namespace' }
  await dispatchWorker(config, input, fetch, environment)
  assert.match(calls[0].url, /namespaces\/synthetic-runtime-namespace\/actions\/expressuraproxy\/workfront-upload-worker/)
  assert.equal(calls[0].headers.Authorization, 'Basic ' + Buffer.from('runtime-key').toString('base64'))
  assert.deepEqual(JSON.parse(calls[0].body), input)
  await assert.rejects(dispatchWorker(config, input, async () => new Response('{}', { status: 202 }), environment), { code: 'UPLOAD_DISPATCH_UNKNOWN' })
  for (const namespace of [undefined, '', 'other/actions/injected', 'namespace?override=true']) {
    await assert.rejects(dispatchWorker(config, input, async () => {
      assert.fail('Invalid Runtime namespace must not dispatch a worker')
    }, { ...environment, __OW_NAMESPACE: namespace }), { code: 'CONFIGURATION_ERROR' })
  }
})
