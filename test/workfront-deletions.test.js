const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createWebhook } = require('../actions/workfront-deletions')
const { DeletionStore, deletionStatus } = require('../actions/workfront-deletions/storage')
const { parseEvents } = require('../actions/workfront-deletions/validation')
const { createAction } = require('../actions/workfront-proxy')

const config = {
  host: 'tenant.my.workfront.adobe.com', version: '21.0', timeout: 100,
  origins: ['https://localhost:5241'], imsOrg: '000000000000000000000001@AdobeOrg',
  ownerNamespace: 'synthetic-runtime-namespace',
  deletions: { customerId: 'c'.repeat(32) }
}
const secret = 'a'.repeat(64)
const documentId = 'd'.repeat(32)
const versionId = 'e'.repeat(32)
const otherVersion = 'f'.repeat(32)
const logger = { info () {}, error () {} }
const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64')
const event = (type = 'DOCU', id = documentId) => ({
  eventType: 'DELETE', customerId: config.deletions.customerId,
  subscriptionId: 'subscription-1', eventVersion: 'v2', subscriptionVersion: 'v2',
  oldState: { ID: id, objCode: type, customerID: config.deletions.customerId, name: 'not-retained' },
  newState: {}, eventTime: { epochSecond: 1700000000, nano: 123 }
})
const params = payload => ({
  __ow_method: 'post',
  __ow_headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
  __ow_body: encoded(payload)
})

function storage (configuration = config) {
  const records = new Map()
  const calls = []
  let revision = 0
  const files = {
    generatePresignURL: async (key, options) => {
      assert.equal(options.urlType, 'internal')
      return `https://storage.example/${key}?sp=${options.permissions}&sr=b&se=${encodeURIComponent(new Date(Date.now() + 60000).toISOString())}`
    }
  }
  const fetch = async (url, options) => {
    const key = new URL(url).pathname.slice(1)
    calls.push({ key, ...options })
    const record = records.get(key)
    if (options.method !== 'PUT') {
      return record
        ? new Response(record.body, { headers: { etag: record.etag } })
        : new Response(null, { status: 404 })
    }
    if ((options.headers['If-None-Match'] === '*' && record) ||
        (options.headers['If-Match'] && record?.etag !== options.headers['If-Match'])) {
      return new Response(null, { status: 412 })
    }
    records.set(key, { body: options.body, etag: `"${++revision}"` })
    return new Response(null, { status: 201 })
  }
  return { records, calls, store: new DeletionStore(configuration, files, fetch), files, fetch }
}

test('persists only authenticated deletion identities, deduplicates replay and ignores older event delivery', async () => {
  const h = storage()
  const action = createWebhook(config, secret, { store: h.store, logger })
  const payload = event()
  assert.equal((await action(params([payload]))).statusCode, 200)
  assert.equal((await action(params([payload]))).statusCode, 200)
  assert.equal(h.calls.filter(call => call.method === 'PUT').length, 1)
  const later = { ...payload, eventTime: { epochSecond: 1700000001, nano: 0 } }
  assert.equal((await action(params(later))).statusCode, 200)
  assert.equal((await action(params(payload))).statusCode, 200)
  const stored = JSON.stringify([...h.records])
  for (const value of [documentId, config.deletions.customerId, secret, 'not-retained', 'subscription-1']) {
    assert.ok(!stored.includes(value))
  }
  assert.equal(JSON.parse([...h.records.values()][0].body).seconds, later.eventTime.epochSecond)
  assert.deepEqual(await h.store.lookup([{ documentId, documentVersionId: versionId }]), {
    enabled: true, deleted: [{ documentId, documentVersionId: versionId, reason: 'document' }]
  })
})

test('document deletions cover all its receipt versions while a version deletion affects only the exact version', async () => {
  const h = storage()
  const action = createWebhook(config, secret, { store: h.store, logger })
  const receipts = [versionId, otherVersion].map(documentVersionId => ({ documentId, documentVersionId }))
  assert.equal((await action(params([event('DOCV', versionId)]))).statusCode, 200)
  assert.deepEqual((await h.store.lookup(receipts)).deleted, [{ ...receipts[0], reason: 'version' }])
  assert.equal((await action(params([event()]))).statusCode, 200)
  assert.deepEqual((await h.store.lookup(receipts)).deleted, receipts.map(item => ({ ...item, reason: 'document' })))
  const foreign = new DeletionStore({ ...config, host: 'other.my.workfront.adobe.com' }, h.files, h.fetch)
  assert.deepEqual((await foreign.lookup(receipts)).deleted, [])
})

test('rejects forged, foreign, malformed, non-deletion and mixed batches before writing any record', async () => {
  let writes = 0
  const action = createWebhook(config, secret, { store: { record: async () => { writes++ } }, logger })
  for (const authorization of [undefined, 'wrong-token', `Bearer ${'b'.repeat(64)}`]) {
    const input = params(event())
    input.__ow_headers.authorization = authorization
    assert.equal((await action(input)).statusCode, 401)
  }
  for (const invalid of [
    { ...event(), customerId: 'b'.repeat(32) }, { ...event(), eventType: 'UPDATE' },
    { ...event(), oldState: { ...event().oldState, objCode: 'PROJ' } },
    { ...event(), oldState: { ...event().oldState, customerID: 'b'.repeat(32) } },
    { ...event(), newState: { ID: documentId } },
    { ...event(), eventTime: { epochSecond: 1700000000, nano: -1 } },
    { ...event(), eventVersion: 'v1' }, { ...event(), newState: [] },
    { ...event(), oldState: { ...event().oldState, ID: 12345678901234567890123456789012 } }
  ]) {
    assert.equal((await action(params([event(), invalid]))).statusCode, 400)
  }
  assert.equal((await action({ ...params(event()), __ow_query: 'token=wrong' })).statusCode, 400)
  assert.equal((await action({ ...params(event()), __ow_body: 'not-base64' })).statusCode, 400)
  assert.equal(writes, 0)
})

test('concurrent event deliveries preserve the latest proof and customer ID casing does not split its namespace', async () => {
  const h = storage()
  const older = parseEvents(encoded(event()), config)[0]
  const newer = { ...older, nano: older.nano + 1 }
  await Promise.all([h.store.record(older), h.store.record(newer)])
  assert.equal(JSON.parse([...h.records.values()][0].body).nano, newer.nano)
  const upper = { ...config, deletions: { customerId: config.deletions.customerId.toUpperCase() } }
  assert.deepEqual(parseEvents(encoded(event()), upper), [older])
  const same = new DeletionStore(upper, h.files, h.fetch)
  assert.equal((await same.lookup([{ documentId, documentVersionId: versionId }])).deleted.length, 1)
})

test('never acknowledges a deletion as accepted before its durable write succeeds', async () => {
  let release
  const persisted = new Promise(resolve => { release = resolve })
  let finished = false
  const action = createWebhook(config, secret, {
    store: { record: async (value, signal) => {
      assert.ok(signal instanceof AbortSignal)
      await persisted
    } }, logger
  })
  const result = action(params(event())).then(value => { finished = true; return value })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(finished, false)
  release()
  assert.equal((await result).statusCode, 200)
  const failed = createWebhook(config, secret, {
    store: { record: async () => { throw new Error('private storage diagnostic') } }, logger
  })
  const rejected = await failed(params(event()))
  assert.equal(rejected.statusCode, 503)
  assert.ok(!JSON.stringify(rejected).includes('private storage diagnostic'))
})

test('IMS-protected lookup requires no Workfront token and never calls Workfront or infers deletion from missing records', async () => {
  const h = storage()
  let authenticated = 0
  const action = createAction(config, {
    validateIMS: async () => { authenticated++ }, deletions: h.store, logger,
    fetch: async () => { throw new Error('No Workfront lookup is permitted') }
  })
  const request = params({ operation: 'getDeletionStatus', receipts: [{ documentId, documentVersionId: versionId }] })
  request.__ow_headers = {
    origin: config.origins[0], authorization: 'Bearer ims-token',
    'x-gw-ims-org-id': config.imsOrg, 'content-type': 'application/json'
  }
  const result = await action(request)
  assert.equal(result.statusCode, 200)
  assert.equal(authenticated, 1)
  assert.deepEqual(result.body.data, { enabled: true, deleted: [] })
  assert.equal((await action({ ...request, __ow_headers: { ...request.__ow_headers, authorization: undefined } })).statusCode, 401)
  const invalid = { ...request, __ow_body: encoded({
    operation: 'getDeletionStatus', receipts: [{ documentId: '../other', documentVersionId: versionId }]
  }) }
  assert.equal((await action(invalid)).statusCode, 400)
})

test('disabled setup performs no storage access and malformed stored proofs fail closed', async () => {
  assert.deepEqual(await deletionStatus({ ...config, deletions: { customerId: '' } }, []), {
    enabled: false, deleted: []
  })
  assert.equal((await createWebhook(config, undefined, { logger })(params(event()))).statusCode, 503)
  const h = storage()
  await h.store.record(parseEvents(encoded(event()), config)[0])
  const record = [...h.records.values()][0]
  record.body = '{"version":1,"type":"DOCV","digest":"wrong","seconds":1700000000,"nano":0}'
  await assert.rejects(h.store.lookup([{ documentId, documentVersionId: versionId }]), { code: 'DELETION_RECORD_INVALID' })
})

test('bounded conditional conflicts never silently overwrite another event', async () => {
  const h = storage()
  const fetch = async (url, options) => options.method === 'PUT'
    ? new Response(null, { status: 412 }) : h.fetch(url, options)
  const store = new DeletionStore(config, h.files, fetch)
  await assert.rejects(store.record(parseEvents(encoded(event()), config)[0]), { code: 'DELETION_STORE_BUSY' })
})

test('accepts the exact 1 MiB payload and 50-event boundaries and rejects over-limit deliveries', () => {
  const payload = event()
  payload.oldState.padding = ''
  payload.oldState.padding = 'x'.repeat(1024 * 1024 - Buffer.byteLength(JSON.stringify(payload)))
  assert.equal(Buffer.byteLength(JSON.stringify(payload)), 1024 * 1024)
  assert.equal(parseEvents(encoded(payload), config).length, 1)
  payload.oldState.padding += 'x'
  assert.throws(() => parseEvents(encoded(payload), config), { code: 'REQUEST_TOO_LARGE' })
  assert.equal(parseEvents(encoded(Array.from({ length: 50 }, () => event())), config).length, 50)
  assert.throws(() => parseEvents(encoded(Array.from({ length: 51 }, () => event())), config), { code: 'INVALID_EVENT' })
})
