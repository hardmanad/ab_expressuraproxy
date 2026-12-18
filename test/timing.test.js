const assert = require('node:assert/strict')
const { test } = require('node:test')
const { ProxyError } = require('../actions/approval-proxy/validation')
const { withTimingContext, time, setTimingContext } = require('../actions/timing')

test('timings preserve results and errors, correlate nested work, and exclude payloads and error messages', async () => {
  const logs = []
  const logger = { debug: line => logs.push(JSON.parse(line)) }
  const requestId = '12345678-1234-4234-8234-123456789abc'
  const result = { handle: 'sensitive-handle', token: 'sensitive-token' }
  const error = new ProxyError(503, 'STORAGE_UNAVAILABLE', 'sensitive-token')
  await withTimingContext({ requestId, action: 'workfront-proxy', authorization: 'sensitive-token' }, async () => {
    assert.equal(await time('upload.allocate', async () => result, { fileName: 'private-title.jpg' }), result)
    setTimingContext({ uploadId: 'abcdefab-abcd-4abc-8abc-abcdefabcdef' })
    await assert.rejects(time('upload.seal', async () => { throw error }), actual => actual === error)
  }, logger)
  assert.equal(logs.length, 2)
  assert.equal(logs[0].requestId, requestId)
  assert.equal(logs[1].uploadId, 'abcdefab-abcd-4abc-8abc-abcdefabcdef')
  assert.equal(logs[1].outcome, 'error')
  assert.equal(logs[1].code, 'STORAGE_UNAVAILABLE')
  assert.ok(logs.every(log => Number.isFinite(log.durationMs) && log.durationMs >= 0))
  assert.ok(!JSON.stringify(logs).includes('sensitive'))
  assert.ok(!JSON.stringify(logs).includes('private-title'))
})

test('overlapping requests keep timing context isolated and include awaited work', async () => {
  const logs = []
  const logger = { debug: line => logs.push(JSON.parse(line)) }
  let release
  const waiting = new Promise(resolve => { release = resolve })
  const first = withTimingContext({ operation: 'prepareUpload' }, () => time('first', async () => {
    await waiting
    return 1
  }), logger)
  await withTimingContext({ operation: 'finishUpload' }, () => time('second', async () => 2), logger)
  assert.deepEqual(logs.map(log => log.stage), ['second'])
  release()
  assert.equal(await first, 1)
  assert.deepEqual(logs.map(log => log.operation), ['finishUpload', 'prepareUpload'])
})
