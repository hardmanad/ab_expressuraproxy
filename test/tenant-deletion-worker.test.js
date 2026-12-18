const assert = require('node:assert/strict')
const { test } = require('node:test')
const { randomUUID } = require('node:crypto')
const { deletionHarness } = require('./helpers/tenant-deletion')
const { runSweep, createAction } = require('../actions/tenant-deletion-worker')
const { openDeletionGrant, REMOVAL_WINDOW_MS } = require('../actions/tenant-deletion-storage')
const { COLLECTIONS } = require('../actions/database/schema')
const { KINDS } = require('../actions/database/erasure')

async function accept (h) {
  await h.disable()
  const response = await h.action(h.params({ operation: 'startTenantDeletion', ...await h.startInput() }))
  assert.equal(response.statusCode, 200, JSON.stringify(response.body))
  assert.equal(response.body.data.deletion.job.automatic, true)
  return response.body.data
}

function logging (h) {
  const messages = []
  h.dependencies.logger = { info () {}, debug () {}, error: value => messages.push(JSON.parse(value)) }
  return messages
}

async function tick (h) {
  h.time += 60000
  return runSweep(h.config, h.dependencies)
}

async function until (h, target) {
  for (let count = 0; count < 100; count++) {
    const context = await h.context()
    if (context.deletion.job.phase === target) return context
    assert.equal((await tick(h)).failed, 0)
  }
  assert.fail(`Scheduled deletion did not reach ${target}`)
}

test('one confirmation durably queues encrypted authority and scheduled cleanup finishes Files and Database removal without browser calls', async () => {
  for (const database of [false, true]) {
    const h = await deletionHarness()
    const messages = logging(h)
    if (database) await h.cutover()
    await h.provisionManaged()
    const accepted = await accept(h)
    const identityCalls = h.identityCalls.length
    const record = (await h.journal.read(h.ctx.organizationId)).data
    assert.equal(record.automation.removeBy - record.automation.acceptedAt, REMOVAL_WINDOW_MS)
    assert.equal(openDeletionGrant(record, h.dependencies.deletionKey, h.time), 'private-cleanup-session')
    assert.ok(!JSON.stringify([...h.metadata.values()]).includes('private-cleanup-session'))
    assert.ok(!JSON.stringify(accepted).includes('ciphertext'))
    assert.ok(accepted.deletion.job.message.includes('within 24 hours'))
    await until(h, 'fencing')
    assert.equal((await h.journal.read(h.ctx.organizationId)).data.automation.grant, null)
    h.dependencies.deletionKey = undefined
    const completed = await until(h, 'completed')
    assert.equal(completed.removed, true)
    assert.equal(h.identityCalls.length, identityCalls)
    assert.ok(h.time < record.automation.removeBy)
    assert.equal(h.remote.size, 0)
    assert.equal(await h.registry.organization(h.ctx.organizationId), null)
    assert.equal(await h.registry.customer(h.ctx.customerId), null)
    assert.equal((await h.journal.read(h.ctx.organizationId)).data.automation, undefined)
    assert.ok(h.remoteCalls.every(call => new URL(call.url).pathname.startsWith('/attask/eventsubscription/api/v1/subscriptions')))
    assert.deepEqual(messages, [])
  }
})

test('already confirmed legacy requests can be queued during their wait without replacing the job or repeating deletion consent', async () => {
  const h = await deletionHarness()
  logging(h)
  await h.disable()
  const manual = await h.start()
  const waiting = await h.advance(manual, { wait: false })
  assert.equal(waiting.deletion.job.retryAllowed, false)
  const input = {
    operation: 'continueTenantDeletion', host: h.ctx.host, imsOrgId: h.ctx.organizationId,
    tenantId: waiting.tenantId, connectionId: waiting.connectionId,
    jobId: waiting.deletion.job.jobId, revision: waiting.revision
  }
  const response = await h.action(h.params(input))
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.data.deletion.job.automatic, true)
  assert.equal(response.body.data.deletion.job.jobId, waiting.deletion.job.jobId)
  const retry = await h.action(h.params(input))
  assert.equal(retry.statusCode, 200)
  assert.equal(retry.body.data.deletion.job.removeBy, response.body.data.deletion.job.removeBy)
  assert.equal((await until(h, 'completed')).removed, true)
})

test('scheduled workers never adopt unqueued journals or attempt erasure before the execution wait ends', async () => {
  const h = await deletionHarness()
  logging(h)
  await h.disable()
  await h.start()
  assert.deepEqual(await tick(h), { advanced: 0, waiting: 0, failed: 0, overdue: 0 })
  const context = await h.context()
  await h.service.schedule(h.binding, {
    tenantId: context.tenantId, connectionId: context.connectionId,
    jobId: context.deletion.job.jobId, revision: context.revision
  }, 'private-cleanup-session', h.dependencies.deletionKey)
  await tick(h)
  const paused = await tick(h)
  assert.equal(paused.waiting, 1)
  assert.equal(h.remoteCalls.length, 0)
  assert.ok(await h.registry.customer(h.ctx.customerId))
})

test('cleanup grants cannot be moved to another job or scope, opened with another key, or retained past their deadline', async () => {
  const h = await deletionHarness()
  const messages = logging(h)
  await accept(h)
  const record = (await h.journal.read(h.ctx.organizationId)).data
  for (const changed of [
    { ...record, jobId: '550e8400-e29b-41d4-a716-446655440000' },
    { ...record, connection: { ...record.connection, connectionId: 'different-connection-identity' } },
    { ...record, automation: { ...record.automation, removeBy: record.automation.removeBy + 1 } }
  ]) {
    assert.throws(() => openDeletionGrant(changed, h.dependencies.deletionKey, h.time),
      { code: 'TENANT_DELETION_GRANT_INVALID' })
  }
  assert.throws(() => openDeletionGrant(record, 'b'.repeat(64), h.time), { code: 'TENANT_DELETION_GRANT_INVALID' })
  assert.throws(() => openDeletionGrant(record, h.dependencies.deletionKey, record.automation.removeBy),
    { code: 'TENANT_DELETION_AUTHORIZATION_EXPIRED' })
  h.time = record.automation.removeBy
  const overdue = await tick(h)
  assert.equal(overdue.overdue, 1)
  assert.equal((await h.journal.read(h.ctx.organizationId)).data.automation.grant, null)
  assert.ok(messages.some(message => message.event === 'tenant.deletion.overdue'))
  assert.ok(!(await h.context()).removed)
})

test('unacknowledged remote removal is reconciled automatically without replaying a successful DELETE or releasing claims early', async () => {
  const h = await deletionHarness()
  const messages = logging(h)
  await h.provisionManaged()
  await accept(h)
  await until(h, 'removing_remote_subscriptions')
  let interrupted = false
  h.remoteHook = async (url, options) => {
    if (!interrupted && options.method === 'DELETE') {
      interrupted = true
      h.remote.delete(new URL(url).pathname.split('/').at(-1))
      throw new TypeError('synthetic lost acknowledgement')
    }
  }
  assert.equal((await tick(h)).failed, 1)
  assert.ok(await h.registry.customer(h.ctx.customerId))
  assert.equal((await tick(h)).waiting, 1)
  assert.equal((await until(h, 'completed')).removed, true)
  assert.equal(h.remoteCalls.filter(call => call.method === 'DELETE' && call.url.endsWith('/subscription-1')).length, 1)
  assert.ok(messages.some(message => message.code === 'SUBSCRIPTION_OUTCOME_UNKNOWN'))
  assert.ok(!JSON.stringify(messages).includes('private-cleanup-session'))
})

test('Database erasure failures expose the same safe diagnostics in activation results and logs', async () => {
  const h = await deletionHarness()
  const messages = logging(h)
  await h.cutover()
  await h.repository.insert('intents', randomUUID(), { submissionId: randomUUID(), phase: 'prepared' }, { owner: 'f'.repeat(64) })
  await accept(h)
  await until(h, 'removing_database')
  h.hooks.beforeDelete = () => {
    throw Object.assign(new Error('synthetic-private-upstream-details'), { httpStatusCode: 503 })
  }
  const response = await createAction(h.config, h.dependencies)({})
  assert.equal(response.data.failed, 1)
  const failure = messages.find(message => message.code === 'DATABASE_ERASURE_UNCONFIRMED')
  assert.equal(failure.erasureReason, 'DELETE_REQUEST_FAILED')
  assert.equal(failure.erasureCollection, 'intents')
  assert.equal(failure.erasureUpstreamStatus, 503)
  assert.deepEqual(response.data.failure, {
    jobId: failure.jobId, code: 'DATABASE_ERASURE_UNCONFIRMED', overdue: false,
    erasureReason: 'DELETE_REQUEST_FAILED', erasureCollection: 'intents', erasureUpstreamStatus: 503
  })
  assert.equal(failure.requestId, response.requestId)
  assert.ok(!JSON.stringify(messages).includes('synthetic-private-upstream-details'))
  assert.ok(!JSON.stringify(response).includes('synthetic-private-upstream-details'))
  assert.ok(await h.registry.customer(h.ctx.customerId))
})

test('journal erasure failures distinguish unmatched deletes, changed records and unconfirmed successful deletes without logging contents', async () => {
  for (const [deletedCount, changed] of [[0, false], [0, true], [1, false]]) {
    const h = await deletionHarness()
    const messages = logging(h)
    await h.cutover()
    const key = randomUUID()
    await h.repository.insert('journals', key, { privateDiagnostic: 'synthetic-private-journal-payload' })
    await accept(h)
    await until(h, 'removing_database')
    const collection = h.client.collection.bind(h.client)
    const callsBeforeErasure = h.calls.length
    let deleteCalls = 0
    let verificationId
    h.client.collection = async name => {
      const selected = await collection(name)
      if (name !== COLLECTIONS.journals) return selected
      return { ...selected, deleteMany: async filter => {
        deleteCalls++
        verificationId = filter.$or[0]._id
        if (changed) {
          const records = h.collections.get(name).records
          const record = records.get(verificationId)
          records.set(record._id, h.repository.record('journals', record.key, undefined,
            { ...record.value, changed: true }, record.revision + 1))
        }
        return { acknowledged: true, deletedCount }
      } }
    }
    const result = await tick(h)
    assert.equal(result.failed, 1)
    const failure = messages.find(message => message.code === 'DATABASE_ERASURE_UNCONFIRMED')
    assert.equal(failure.erasureReason, 'RECORD_STILL_PRESENT')
    assert.equal(failure.erasureCollection, 'journals')
    assert.equal(failure.erasureDeletedCount, deletedCount)
    assert.equal(failure.erasureIdentityMatched, true)
    assert.equal(failure.erasureRevisionMatched, !changed)
    assert.equal(failure.erasureDigestMatched, !changed)
    assert.equal(deleteCalls, 1)
    assert.equal(h.calls.slice(callsBeforeErasure).filter(call =>
      call.method === 'find' && call.name === COLLECTIONS.journals && call.filter._id?.$in?.includes(verificationId)).length, 4)
    assert.deepEqual(JSON.parse(JSON.stringify(result.failure)), {
      jobId: failure.jobId, code: 'DATABASE_ERASURE_UNCONFIRMED', overdue: false,
      erasureReason: 'RECORD_STILL_PRESENT', erasureCollection: 'journals', erasureDeletedCount: deletedCount,
      erasureIdentityMatched: true, erasureRevisionMatched: !changed, erasureDigestMatched: !changed
    })
    assert.ok(!JSON.stringify(messages).includes('synthetic-private-journal-payload'))
    assert.ok(!JSON.stringify(messages).includes(key))
    assert.ok(!JSON.stringify(result).includes('synthetic-private-journal-payload'))
    assert.ok(!JSON.stringify(result).includes(key))
    assert.ok(await h.registry.customer(h.ctx.customerId))
    assert.equal((await h.context()).deletion.job.retryAllowed, false)
  }
})

test('automated Database continuations process at most 100 bulk pages or 45 seconds before releasing their lease', async t => {
  for (const [pageMs, expectedPages] of [[0, 100], [7500, 6]]) {
    const h = await deletionHarness()
    logging(h)
    await h.cutover()
    await h.repository.insert('journals', 'backlog-0', {})
    const records = h.collections.get(COLLECTIONS.journals).records
    for (let index = 1; index < 10001; index++) {
      const record = h.repository.record('journals', `backlog-${index}`, undefined, {}, 1)
      records.set(record._id, record)
    }
    await accept(h)
    await until(h, 'removing_database')
    const saved = await h.journal.read(h.ctx.organizationId)
    await h.journal.save({ ...saved.data, databaseKind: KINDS.indexOf('journals') }, saved.etag)
    let elapsed = 0
    let pages = 0
    h.dependencies.databaseSession = async work => {
      const result = await work(h.client)
      pages++
      elapsed += pageMs
      return result
    }
    const clock = t.mock.method(performance, 'now', () => elapsed)
    try {
      const result = await tick(h)
      assert.equal(result.advanced, 1)
      assert.equal(result.failed, 0)
    } finally { clock.mock.restore() }
    assert.equal(pages, expectedPages)
    assert.equal(records.size, 10001 - expectedPages * 100)
    assert.equal((await h.journal.read(h.ctx.organizationId)).data.lease, null)
    assert.equal((await h.context()).deletion.job.retryAllowed, true)
    assert.ok(await h.registry.customer(h.ctx.customerId))
    assert.ok(await h.repository.read('controls', 'authority'))
  }
})

test('overlapping sweeps cannot execute the same remote removal twice', async () => {
  const h = await deletionHarness()
  logging(h)
  await h.provisionManaged()
  await accept(h)
  await until(h, 'removing_remote_subscriptions')
  await Promise.allSettled([runSweep(h.config, h.dependencies), runSweep(h.config, h.dependencies)])
  assert.equal((await until(h, 'completed')).removed, true)
  for (const id of ['subscription-1', 'subscription-2']) {
    assert.equal(h.remoteCalls.filter(call => call.method === 'DELETE' && call.url.endsWith(`/${id}`)).length, 1)
  }
})

test('an uncertain scheduling acknowledgement remains discoverable and completes without another confirmation', async () => {
  const h = await deletionHarness()
  logging(h)
  await h.disable()
  let interrupted = false
  h.storageHooks.after = (key, options) => {
    if (!interrupted && key === h.journal.key(h.ctx.organizationId) && options.method === 'PUT' &&
        JSON.parse(options.body).automation) {
      interrupted = true
      throw new TypeError('synthetic lost scheduling acknowledgement')
    }
  }
  const response = await h.action(h.params({ operation: 'startTenantDeletion', ...await h.startInput() }))
  assert.ok(response.statusCode >= 400)
  assert.equal((await h.context()).deletion.job.automatic, true)
  assert.equal((await until(h, 'completed')).removed, true)
})
