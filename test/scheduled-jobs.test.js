const assert = require('node:assert/strict')
const { test } = require('node:test')
const { readFileSync } = require('node:fs')
const { runScheduledJob } = require('../actions/scheduled-job')
const { createCleanup: sessions } = require('../actions/oauth-session/cleanup')
const { createCleanup: uploads } = require('../actions/workfront-proxy/cleanup')
const { createCleanup: receipts } = require('../actions/tenant-deletion-cleanup')
const { createAction: deletions } = require('../actions/tenant-deletion-worker')
const { createAction: recovery } = require('../actions/database/background')
const { deletionHarness } = require('./helpers/tenant-deletion')
const { integration } = require('./helpers/database-integration')

function logging () {
  const records = []
  const logger = Object.fromEntries(['info', 'debug', 'error'].map(level => [
    level, value => records.push({ level, ...JSON.parse(value) })
  ]))
  return { records, logger }
}

async function actions (logger, fail = false) {
  const h = await deletionHarness()
  const database = await integration()
  const failure = () => { throw new Error('synthetic-private-token-and-signed-url') }
  const registry = fail ? { ...h.registry, read: failure } : h.registry
  return [
    ['oauth-session-cleanup', sessions({ ownerNamespace: 'synthetic', serviceMode: 'singleTenant' }, {
      logger, store: { cleanup: fail ? failure : async () => 0 }
    }), 'removed', 'SESSION_CLEANUP_FAILED'],
    ['workfront-upload-cleanup', uploads(undefined, {
      logger, uploads: { cleanup: fail ? failure : async () => ({ deleted: 0 }) }
    }), 'deleted', 'UPLOAD_CLEANUP_FAILED'],
    ['tenant-deletion-receipt-cleanup', receipts(h.config, {
      ...h.dependencies, registry, logger
    }), 'removed', 'TENANT_DELETION_SWEEP_FAILED'],
    ['tenant-deletion-worker', deletions(h.config, {
      ...h.dependencies, registry, logger
    }), 'advanced', 'TENANT_DELETION_WORKER_FAILED'],
    ['database-background', recovery(database.config, {
      ...database.deps, logger, ...(fail ? { databaseSession: failure } : {})
    }), 'processed', 'DATABASE_SWEEP_UNAVAILABLE']
  ]
}

test('all five timer actions log idle invocations at info, debug summaries and correlated completion', async () => {
  const { records, logger } = logging()
  for (const [job, action, counter] of await actions(logger)) {
    const result = await action({})
    assert.equal(result.error, undefined, JSON.stringify(result))
    assert.equal((result.data ?? result)[counter], 0)
    const entries = records.filter(record => record.job === job)
    assert.deepEqual(entries.map(record => [record.level, record.event]), [
      ['info', 'scheduled_job.started'], ['debug', 'scheduled_job.summary'], ['info', 'scheduled_job.completed']
    ])
    assert.equal(new Set(entries.map(record => record.requestId)).size, 1)
    assert.equal(entries[1][counter], 0)
    assert.equal(entries[2].outcome, 'success')
    assert.ok(entries[2].durationMs >= 0)
    if (result.requestId) assert.equal(result.requestId, entries[0].requestId)
  }
})

test('all timer action failures emit error logs without raw exceptions, credentials or false completion', async () => {
  const { records, logger } = logging()
  for (const [job, action, , code] of await actions(logger, true)) {
    const result = await action({})
    assert.equal(result.error.code, code)
    const entries = records.filter(record => record.job === job)
    assert.deepEqual(entries.map(record => [record.level, record.event]), [
      ['info', 'scheduled_job.started'], ['error', 'scheduled_job.failed']
    ])
    assert.equal(entries[1].code, code)
    assert.equal(entries[1].requestId, entries[0].requestId)
  }
  assert.ok(!JSON.stringify(records).includes('synthetic-private-token-and-signed-url'))
})

test('active deletion logs the checked and resulting phase, then explains the safety wait without exposing its grant', async () => {
  const h = await deletionHarness()
  await h.disable()
  const accepted = await h.action(h.params({ operation: 'startTenantDeletion', ...await h.startInput() }))
  assert.equal(accepted.statusCode, 200)
  const { records, logger } = logging()
  const action = deletions(h.config, { ...h.dependencies, registry: h.registry, logger })
  const advanced = await action({})
  assert.equal(advanced.data.advanced, 1)
  const detail = records.find(record => record.event === 'tenant.deletion.advanced')
  assert.equal(detail.phase, (await h.context()).deletion.job.phase)
  assert.equal(detail.requestId, advanced.requestId)
  assert.equal(detail.jobId, accepted.body.data.deletion.job.jobId)
  const waiting = await action({})
  assert.equal(waiting.data.waiting, 1)
  assert.ok(records.some(record => record.event === 'tenant.deletion.check' &&
    record.requestId === waiting.requestId && record.retryAllowed === false &&
    record.blockers.includes('EXECUTIONS_DRAINING')))
  assert.ok(records.some(record => record.event === 'tenant.deletion.scan' && record.visited === 1))
  assert.ok(!JSON.stringify(records).includes('private-cleanup-session'))
})

test('partial failures remain visible even when the sweep returns normally, with only allowlisted details logged', async () => {
  const { records, logger } = logging()
  const result = { processed: 2, failed: 1, schedulingFailed: 1, failureCodes: { DATABASE_RETRY_UNCONFIRMED: 1 },
    token: 'synthetic-secret', ciphertext: 'synthetic-ciphertext', customerId: 12345, signedUrl: 'https://private.example/?sig=secret' }
  assert.equal(await runScheduledJob('synthetic', { logger }, async () => result), result)
  assert.ok(records.some(record => record.level === 'error' && record.event === 'scheduled_job.partial_failure' &&
    record.failed === 1 && record.schedulingFailed === 1))
  assert.equal(records.at(-1).outcome, 'partial_failure')
  assert.equal(records.find(record => record.event === 'scheduled_job.summary').processed, 2)
  for (const secret of ['synthetic-secret', 'synthetic-ciphertext', 'customerId', 'private.example']) {
    assert.ok(!JSON.stringify(records).includes(secret))
  }
})

test('an unexpected thrown failure is logged and rethrown, and overdue cleanup is not labelled successful', async () => {
  const { records, logger } = logging()
  const error = new Error('synthetic-private-error')
  await assert.rejects(runScheduledJob('synthetic', { logger }, async () => { throw error }), failure => failure === error)
  assert.equal(records.at(-1).event, 'scheduled_job.failed')
  assert.equal(records.at(-1).code, 'SCHEDULED_JOB_FAILED')
  assert.ok(!JSON.stringify(records).includes(error.message))
  await runScheduledJob('synthetic', { logger }, async () => ({ advanced: 0, overdue: 1 }))
  assert.equal(records.at(-1).outcome, 'overdue')
})

test('every configured alarm action retains Runtime logs and no new timer is omitted', () => {
  const manifest = readFileSync('app.config.yaml', 'utf8')
  const rules = manifest.split('        rules:\n')[1].split('    database:\n')[0]
  const targets = [...rules.matchAll(/^\s+action: ([a-z-]+)$/gm)].map(match => match[1])
  assert.equal(targets.length, 5)
  for (const target of targets) {
    const block = manifest.split(`          ${target}:\n`)[1].split(/\n          [a-z-]+:\n/)[0]
    assert.match(block, /logs: 10/)
  }
})
