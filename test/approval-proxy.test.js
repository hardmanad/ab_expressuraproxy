const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createAction } = require('../actions/approval-proxy')
const { validateInvocation } = require('../actions/approval-proxy/authentication')
const { ProxyError, validateConfig, MAX_REQUEST_BYTES } = require('../actions/approval-proxy/validation')

const ORIGIN = 'https://localhost:5241'
const config = {
  host: 'tenant.my.workfront.adobe.com',
  origins: [ORIGIN, 'https://*.wxp.adobe-addons.com'],
  timeout: 100
}
const submissionId = '550e8400-e29b-41d4-a716-446655440000'
const ready = {
  isApprovalActive: true,
  isEsmAsset: true,
  frameSyncStatus: true,
  userInfo: { isEditable: true, hasLicenseAccess: true }
}
const created = { ...ready, approvalGuid: 'approval-1', templateId: 'template-1', status: 'in review' }

function paths () {
  return [{
    pathId: 'path-1',
    name: 'Design',
    stages: [{
      stageId: 'stage-1',
      name: 'Review',
      parentIds: [],
      participants: [{ participantId: 'user-1', participantType: 'USER', participantRole: 'approver' }]
    }]
  }]
}

function createInput () {
  return { operation: 'createApproval', documentVersionId: 'version-1', templateId: 'template-1', submissionId, paths: paths() }
}

function params (input, headers = {}, extra = {}) {
  return {
    __ow_method: 'post',
    __ow_headers: {
      origin: ORIGIN,
      authorization: 'Bearer ims-sensitive-token',
      'x-gw-ims-org-id': 'org@AdobeOrg',
      'x-workfront-access-token': 'wf-sensitive-token',
      'content-type': 'application/json',
      cookie: 'do-not-forward',
      ...headers
    },
    __ow_body: Buffer.from(JSON.stringify(input)).toString('base64'),
    ...extra
  }
}

function json (data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } })
}

function harness (responses = []) {
  const calls = []
  const authCalls = []
  const logs = []
  const logger = {
    info: message => logs.push(message),
    error: message => logs.push(message)
  }
  const fetch = async (url, options) => {
    calls.push({ url: String(url), ...options })
    assert.ok(responses.length, 'Unexpected upstream call')
    const next = responses.shift()
    if (typeof next === 'function') return next(url, options)
    return next
  }
  const validateIMS = async headers => { authCalls.push(headers) }
  return { calls, authCalls, logs, logger, action: createAction(config, { fetch, logger, validateIMS }) }
}

test('routes reads with the Workfront token only and emits minimal templates', async () => {
  const h = harness([json({ templates: [{ templateId: 'template-1', name: 'Design', creatorId: 'private-user', emailAddr: 'private' }] })])
  const result = await h.action(params({ operation: 'listTemplates' }))
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.body.data, { templates: [{ templateId: 'template-1', name: 'Design' }] })
  assert.match(result.body.requestId, /^[0-9a-f-]{36}$/)
  assert.equal(h.calls[0].url, `https://${config.host}/unified-approvals-connector/api/v1/templates?sortBy=name&sortOrder=asc&cursor=0&limit=1000`)
  assert.deepEqual(h.calls[0].headers, {
    Authorization: 'Bearer wf-sensitive-token', Accept: 'application/json', 'x-request-id': result.body.requestId
  })
  assert.equal(h.calls[0].redirect, 'manual')
  assert.equal(h.calls[0].credentials, 'omit')
  assert.equal(result.headers['Access-Control-Allow-Origin'], ORIGIN)
  assert.equal(result.headers.Vary, 'Origin')
  assert.ok(!JSON.stringify(h.logs).includes('sensitive-token'))
})

test('rejects invalid requests, routing attacks and overridden configuration before any fetch', async () => {
  const h = harness()
  const requests = [
    { operation: 'other' },
    { operation: 'getTemplate', templateId: '../template' },
    { operation: 'getTemplate', templateId: 'template?url=evil' },
    { operation: 'getTemplate', templateId: 'a'.repeat(129) },
    { operation: 'getApproval', documentVersionId: 'version\nid' },
    { operation: 'listTemplates', url: 'https://attacker.example' },
    { operation: 'listTemplates', WORKFRONT_HOST: 'attacker.example' },
    { operation: 'listTemplates', headers: { Authorization: 'another-token' } },
    { ...createInput(), submissionId: 'not-a-uuid' },
    { ...createInput(), paths: [] }
  ]
  for (const input of requests) {
    const result = await h.action(params(input))
    assert.equal(result.statusCode, 400)
    assert.equal(result.headers['Access-Control-Allow-Origin'], ORIGIN)
    assert.equal(result.body.error.retryable, false)
  }
  for (const extra of [
    { __ow_body: 'not-base64' }, { __ow_body: Buffer.from('{broken').toString('base64') },
    { __ow_body: Buffer.from(JSON.stringify({ padding: 'x'.repeat(MAX_REQUEST_BYTES) })).toString('base64') },
    { __ow_query: 'WORKFRONT_HOST=attacker.example' }, { __ow_path: '/arbitrary' }
  ]) {
    assert.ok((await h.action(params({ operation: 'listTemplates' }, {}, extra))).statusCode >= 400)
  }
  assert.equal(h.calls.length, 0)
})

test('configuration permits hostname-only destinations and bounded timeouts', () => {
  for (const host of ['https://example.com', 'example.com/path', 'example.com:443', 'user@example.com', '127.0.0.1', 'example.com?x=1']) {
    assert.throws(() => validateConfig({ ...config, host }), { code: 'CONFIGURATION_ERROR' })
  }
  for (const timeout of [0, 99, 8001, NaN]) assert.throws(() => validateConfig({ ...config, timeout }))
  for (const origin of ['null', '*', 'https://attacker.example/path', 'https://*.example.com', 'https://example.com/']) {
    assert.throws(() => validateConfig({ ...config, origins: [origin] }), { code: 'CONFIGURATION_ERROR' })
  }
})

test('template projection preserves workflow and optional absence without presentation metadata', async () => {
  const template = {
    templateId: 'template-1',
    name: 'Design',
    creatorId: 'private',
    createdByMetadata: { email: 'private' },
    paths: [{
      pathId: 'path-1',
      stages: [{
        stageId: 'stage-1',
        deadlineBusinessDays: 2,
        deadlineTimeOfDay: null,
        config: { autoLockEnabled: true, decisionRules: null },
        participants: [{ participantId: 'user-1', participantType: 'USER', participantRole: 'reviewer',
          emailAddr: 'private', participantMetadata: { avatar: 'private' } }]
      }],
      structure: [{ stageId: 'stage-1', parentIds: [], triggers: [{ type: 'activation', when: 'onCreate' }] }]
    }]
  }
  const h = harness([json(template)])
  const result = await h.action(params({ operation: 'getTemplate', templateId: 'template-1' }))
  assert.equal(result.statusCode, 200)
  assert.equal(h.calls[0].url, `https://${config.host}/unified-approvals-connector/api/v1/templates/template-1`)
  assert.ok(!Object.hasOwn(result.body.data.template, 'stages'))
  assert.ok(!Object.hasOwn(result.body.data.template.paths[0], 'name'))
  assert.equal(result.body.data.template.paths[0].stages[0].deadlineTimeOfDay, null)
  assert.deepEqual(result.body.data.template.paths[0].structure, template.paths[0].structure)
  assert.ok(!JSON.stringify(result.body).includes('private'))
})

test('single-path templates can contain empty participants without fabricated reviewers', async () => {
  const template = { templateId: 'template-1', name: 'Empty reviewers',
    stages: [{ stageId: 'stage-1', participants: [] }], structure: [{ stageId: 'stage-1' }] }
  const h = harness([json(template)])
  const result = await h.action(params({ operation: 'getTemplate', templateId: 'template-1' }))
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.body.data.template, template)
  assert.ok(!Object.hasOwn(result.body.data.template, 'paths'))
})

test('getTemplate preserves the tenant workflow configuration captured from Workfront', async () => {
  const stage = {
    stageId: 'stage-1',
    name: 'Review',
    deadlineBusinessDays: 2,
    deadlineTimeOfDay: null,
    config: { isPrivate: false, deadlineCalculateOn: 1, readOnlyOnApply: false },
    participants: [{ participantId: 'user-1', participantType: 'USER', participantRole: 'approver' }]
  }
  const template = {
    templateId: 'template-1', name: 'Design', assetType: 'DOCV',
    paths: [{ pathId: 'path-1', name: 'Review', stages: [stage], structure: [{ stageId: 'stage-1', parentIds: [] }] }],
    stages: [stage], structure: [{ stageId: 'stage-1', parentIds: [] }]
  }
  const h = harness([json(template)])
  const result = await h.action(params({ operation: 'getTemplate', templateId: 'template-1' }))
  assert.equal(result.statusCode, 200)
  assert.deepEqual(result.body.data.template, template)
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].method, 'GET')
})

test('does not silently turn missing routes into empty templates or truncate at a service limit', async () => {
  for (const res of [
    json({ message: 'Not Found', statusCode: 404 }, 404),
    json({ templates: Array.from({ length: 1000 }, (_, i) => ({ templateId: `t-${i}`, name: 'T' })) }),
    json({ templates: [], nextCursor: 1000 }),
    json({ templates: [], hasMore: true }),
    json({ templates: [], total: 10 }),
    json({ templates: 'incorrect' })
  ]) {
    const h = harness([res])
    const result = await h.action(params({ operation: 'listTemplates' }))
    assert.ok(result.statusCode >= 400)
    assert.ok(result.body.error)
    assert.equal(h.calls.length, 1)
  }
  const h = harness([json({ templates: [] })])
  assert.deepEqual((await h.action(params({ operation: 'listTemplates' }))).body.data, { templates: [] })
})

test('rejects malformed and mismatched template details', async () => {
  for (const data of [
    { templates: [] }, { templateId: 'other', name: 'T', paths: [] },
    { templateId: 'template-1', name: 'T', stages: [{ stageId: 's', participants: [{ participantId: 'u' }] }] }
  ]) {
    const h = harness([json(data)])
    assert.equal((await h.action(params({ operation: 'getTemplate', templateId: 'template-1' }))).body.error.code, 'UPSTREAM_RESPONSE_INVALID')
  }
})

test('approval existence uses approvalGuid and preserves false/null readiness and access values', async () => {
  for (const frameSyncStatus of [true, false, null]) {
    const h = harness([json({ ...ready, frameSyncStatus, userInfo: { isEditable: true, hasLicenseAccess: null, name: 'private' } })])
    const result = await h.action(params({ operation: 'getApproval', documentVersionId: 'version-1' }))
    assert.equal(result.statusCode, 200)
    assert.equal(result.body.data.approvalExists, false)
    assert.equal(result.body.data.isApprovalActive, true)
    assert.equal(result.body.data.frameSyncStatus, frameSyncStatus)
    assert.equal(result.body.data.userInfo.hasLicenseAccess, null)
    assert.ok(!JSON.stringify(result.body).includes('private'))
  }
  const h = harness([json({ ...created, isApprovalActive: false })])
  const result = await h.action(params({ operation: 'getApproval', documentVersionId: 'version-1' }))
  assert.equal(result.body.data.approvalExists, true)
  assert.equal(result.body.data.status, 'in review')
  assert.equal(result.body.data.isApprovalActive, false)
})

test('creation validates, writes only creation fields and confirms actual status with one read', async () => {
  const input = createInput()
  const stage = input.paths[0].stages[0]
  stage.deadlineDate = '2026-12-20T17:00:00Z'
  stage.deadlineBusinessDays = null
  stage.deadlineTimeOfDay = { hours: 17, minutes: 0 }
  stage.customMessage = 'Please review'
  stage.config = { autoLockEnabled: true, decisionRules: 'onlyOneDecisionRequired',
    isPrivate: false, deadlineCalculateOn: 1, readOnlyOnApply: false }
  stage.triggers = [{ type: 'activation', when: 'onCreate' }]
  const h = harness([json(ready), json(created, 201), json(created)])
  const result = await h.action(params(input))
  assert.equal(result.statusCode, 201)
  assert.deepEqual(result.body.data, {
    submissionId, documentVersionId: 'version-1', approvalGuid: 'approval-1',
    templateId: 'template-1', status: 'in review', isEsmAsset: true, frameSyncStatus: true
  })
  assert.deepEqual(h.calls.map(call => call.method), ['GET', 'POST', 'GET'])
  assert.equal(h.calls[1].url, `https://${config.host}/unified-approvals-connector/api/v1/approvals/DOCV/version-1/stages`)
  assert.deepEqual(JSON.parse(h.calls[1].body), { templateId: 'template-1', paths: input.paths })
  assert.ok(!h.calls[1].body.includes(submissionId))
  assert.ok(!JSON.stringify(h.logs).includes('Please review'))
  assert.ok(!JSON.stringify(h.logs).includes('user-1'))
})

test('creation proceeds and confirms approval even while Frame.io sync is false or null', async () => {
  for (const frameSyncStatus of [false, null]) {
    const h = harness([
      json({ ...ready, frameSyncStatus }),
      json(created, 201),
      json({ ...created, frameSyncStatus })
    ])
    const result = await h.action(params(createInput()))
    assert.equal(result.statusCode, 201)
    assert.equal(result.body.data.frameSyncStatus, frameSyncStatus)
    assert.deepEqual(h.calls.map(call => call.method), ['GET', 'POST', 'GET'])
  }
})

test('explicit upstream readiness rejections permit conditional waiting without proxy retries', async () => {
  for (const status of [400, 409]) {
    const h = harness([json({ ...ready, frameSyncStatus: null }), json({ code: 'FRAME_ASSET_NOT_READY' }, status)])
    const result = await h.action(params(createInput()))
    assert.equal(result.statusCode, 409)
    assert.equal(result.body.error.code, 'FRAME_ASSET_NOT_READY')
    assert.equal(result.body.error.upstreamStatus, status)
    assert.equal(result.body.error.retryable, true)
    assert.equal(result.body.error.reconciliationRequired, false)
    assert.deepEqual(h.calls.map(call => call.method), ['GET', 'POST'])
  }
})

test('existing approvals, superseded versions and access failures prevent every write', async () => {
  for (const [context, code, status, retryable] of [
    [created, 'APPROVAL_ALREADY_EXISTS', 409, false],
    [{ ...ready, isApprovalActive: false }, 'DOCUMENT_VERSION_SUPERSEDED', 409, false],
    [{ ...ready, userInfo: { isEditable: false, hasLicenseAccess: true } }, 'APPROVAL_EDIT_NOT_ALLOWED', 403, false],
    [{ ...ready, userInfo: { isEditable: true, hasLicenseAccess: false } }, 'APPROVAL_EDIT_NOT_ALLOWED', 403, false],
    [{ ...ready, isEsmAsset: false }, 'WRONG_ASSET_CONTEXT', 409, false],
    [{ isApprovalActive: true }, 'UPSTREAM_RESPONSE_INVALID', 502, true]
  ]) {
    const h = harness([json(context)])
    const result = await h.action(params(createInput()))
    assert.equal(result.statusCode, status)
    assert.equal(result.body.error.code, code)
    assert.equal(result.body.error.retryable, retryable)
    assert.equal(h.calls.length, 1)
    if (code === 'APPROVAL_ALREADY_EXISTS') assert.equal(result.body.error.approval.approvalGuid, 'approval-1')
  }
})

test('creation rejects unsupported fields, invalid participants and bad dependency graphs', async () => {
  const mutations = [
    input => { input.paths[0].stages[0].status = 'approved' },
    input => { input.paths[0].stages[0].stageMetadata = { url: 'https://attacker.example' } },
    input => { input.paths[0].stages[0].participants[0].emailAddr = 'private' },
    input => { input.paths[0].stages[0].participants[0].participantRole = 'admin' },
    input => { delete input.paths[0].stages[0].stageId },
    input => { delete input.paths[0].pathId },
    input => { input.paths[0].stages[0].participants = [] },
    input => { input.paths[0].stages[0].parentIds = ['stage-1'] },
    input => { input.paths[0].stages[0].parentIds = ['missing'] },
    input => { input.paths.push(structuredClone(input.paths[0])) },
    input => { input.paths[0].stages.push(structuredClone(input.paths[0].stages[0])) },
    input => { input.paths[0].stages[0].customMessage = 'x'.repeat(501) },
    input => { input.paths[0].stages[0].deadlineTimeOfDay = { hours: 24, minutes: 0 } },
    input => { input.paths[0].stages[0].deadlineDate = '2026-02-30T10:00:00Z' },
    input => { input.paths[0].stages[0].config = { decisionRules: 'unanimous' } },
    input => { input.paths[0].stages[0].config = { isPrivate: 'false' } },
    input => { input.paths[0].stages[0].config = { readOnlyOnApply: 0 } },
    input => { input.paths[0].stages[0].config = { deadlineCalculateOn: '1' } },
    input => { input.paths[0].stages[0].config = { deadlineCalculateOn: -1 } },
    input => { input.paths[0].stages[0].config = { deadlineCalculateOn: 1.5 } },
    input => { input.paths[0].stages[0].config = { deadlineCalculateOn: Number.MAX_SAFE_INTEGER + 1 } },
    input => { input.paths[0].stages[0].config = { unknownWorkflowSetting: true } },
    input => { input.paths[0].stages[0].triggers = [{ type: 'activation', when: 'onStagesComplete', parameters: { stages: ['stage-1'] } }] }
  ]
  for (const mutate of mutations) {
    const h = harness()
    const input = createInput()
    mutate(input)
    assert.equal((await h.action(params(input))).statusCode, 400)
    assert.equal(h.calls.length, 0)
  }
  const h = harness([json(ready)])
  const input = createInput()
  input.paths[0].stages[0].participants[0].participantType = 'TEAMOB'
  assert.equal((await h.action(params(input))).body.error.code, 'TEAM_NOT_ALLOWED_ON_ESM')
  assert.equal(h.calls.length, 1)
})

test('accepts sequential paths with valid trigger references and rejects cross-path/future dependencies', async () => {
  const input = createInput()
  const second = structuredClone(input.paths[0].stages[0])
  second.stageId = 'stage-2'
  second.parentIds = ['stage-1']
  second.triggers = [{ type: 'activation', when: 'onStagesComplete',
    parameters: { stages: ['stage-1'], allowedDecisions: ['approved', 'reviewed'] } }]
  input.paths[0].stages.push(second)
  const h = harness([json(ready), json(created, 201), json(created)])
  assert.equal((await h.action(params(input))).statusCode, 201)
  const bad = structuredClone(input)
  bad.paths[0].stages[0].triggers = [{ type: 'activation', when: 'onCreate', parameters: { stages: ['stage-2'] } }]
  assert.equal((await harness().action(params(bad))).statusCode, 400)
  bad.paths[0].stages[0].triggers = []
  bad.paths[0].stages[1].triggers[0].parameters.stages = ['other-path-stage']
  assert.equal((await harness().action(params(bad))).statusCode, 400)
})

test('write timeouts, connection loss and ambiguous responses never retry and require reconciliation', async () => {
  for (const fail of [
    () => { throw new TypeError('wf-sensitive-token') },
    (url, options) => new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')))),
    json({ message: 'failed' }, 500),
    json({ code: 'FRAME_ASSET_NOT_READY' }, 503),
    json({ message: 'conflict' }, 409),
    new Response('<html>login wf-sensitive-token</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
    new Response(null, { status: 302, headers: { Location: 'https://attacker.example' } })
  ]) {
    const h = harness([json(ready), fail])
    const result = await h.action(params(createInput()))
    assert.equal(result.body.error.code, 'APPROVAL_OUTCOME_UNKNOWN')
    assert.equal(result.body.error.retryable, false)
    assert.equal(result.body.error.reconciliationRequired, true)
    assert.equal(result.body.error.submissionId, submissionId)
    assert.equal(h.calls.filter(call => call.method === 'POST').length, 1)
    assert.equal(h.calls.length, 2)
    assert.ok(!JSON.stringify([result, h.logs]).includes('sensitive-token'))
  }
})

test('verification failures and mismatches after accepted writes never encourage resubmission', async () => {
  for (const res of [
    json({ message: 'forbidden' }, 403), json(ready), json({ ...created, templateId: 'other' }),
    json({ ...created, approvalGuid: 'other' }), json({ ...ready, approvalGuid: 'approval-1' })
  ]) {
    const h = harness([json(ready), json(created, 201), res])
    const result = await h.action(params(createInput()))
    assert.equal(result.body.error.code, 'APPROVAL_OUTCOME_UNKNOWN')
    assert.equal(result.body.error.reconciliationRequired, true)
    assert.equal(result.body.error.retryable, false)
    assert.equal(h.calls.length, 3)
  }
})

test('sanitizes HTTP business errors, permission denial and rate limits', async () => {
  for (const [res, code, retryable] of [
    [json({ message: 'wf-sensitive-token', error_code: '401013' }, 401), 'WORKFRONT_TOKEN_INVALID', false],
    [json({ response: { code: 'GROUPED_APPROVALS_DISABLED' }, message: 'secret' }, 403), 'UPSTREAM_PERMISSION_DENIED', false],
    [json({ message: 'rate' }, 429, { 'Retry-After': '30' }), 'UPSTREAM_RATE_LIMITED', true],
    [json({ response: { code: 'FRAME_ASSET_NOT_READY', assetIds: ['private'] } }, 409), 'FRAME_ASSET_NOT_READY', true],
    [json({ message: 'service failed' }, 503), 'UPSTREAM_UNAVAILABLE', true],
    [new Response('<html>wf-sensitive-token</html>', { status: 200 }), 'UPSTREAM_RESPONSE_INVALID', true],
    [json({}), 'UPSTREAM_RESPONSE_INVALID', true]
  ]) {
    const h = harness([res])
    const result = await h.action(params({ operation: 'getApproval', documentVersionId: 'version-1' }))
    assert.equal(result.body.error.code, code)
    assert.equal(result.body.error.retryable, retryable)
    assert.equal(result.headers['Access-Control-Allow-Origin'], ORIGIN)
    assert.ok(!JSON.stringify(result).includes('secret'))
    assert.ok(!JSON.stringify(result).includes('private'))
    assert.ok(!JSON.stringify(result).includes('sensitive-token'))
    if (code === 'UPSTREAM_RATE_LIMITED') assert.equal(result.body.error.retryAfterSeconds, 30)
  }
})

test('read cancellation and oversized upstream bodies produce safe read errors', async () => {
  const timeout = harness([(url, options) => new Promise((resolve, reject) =>
    options.signal.addEventListener('abort', () => reject(new Error('token-secret'))))])
  assert.equal((await timeout.action(params({ operation: 'listTemplates' }))).body.error.code, 'UPSTREAM_TIMEOUT')
  const large = harness([json({ templates: [], padding: 'x'.repeat(512 * 1024) })])
  assert.equal((await large.action(params({ operation: 'listTemplates' }))).body.error.code, 'UPSTREAM_RESPONSE_INVALID')
})

test('credential-free preflight returns a web response without invoking the IMS validator', async () => {
  const h = harness()
  for (const origin of [ORIGIN, 'https://my-addon-123.wxp.adobe-addons.com']) {
    const result = await h.action({
      __ow_method: 'options',
      __ow_headers: { origin, 'access-control-request-method': 'POST',
        'access-control-request-headers': 'Content-Type, Authorization, x-gw-ims-org-id, X-Workfront-Access-Token' }
    })
    assert.equal(result.statusCode, 200)
    assert.equal(result.headers['Access-Control-Allow-Origin'], origin)
    assert.equal(result.headers.Vary, 'Origin')
    assert.equal(result.headers['Access-Control-Allow-Methods'], 'POST, OPTIONS')
    assert.ok(!Object.hasOwn(result.headers, 'Access-Control-Allow-Credentials'))
  }
  assert.equal(h.calls.length, 0)
  assert.equal(h.authCalls.length, 0)
})

test('rejects unrelated origins, suffix lookalikes, null origins and unsupported preflight headers', async () => {
  const h = harness()
  for (const origin of ['null', 'https://express.adobe.com', 'https://wxp.adobe-addons.com',
    'https://a.b.wxp.adobe-addons.com', 'https://addon.wxp.adobe-addons.com.attacker.example',
    'https://addon.wxp.adobe-addons.com:444', 'http://addon.wxp.adobe-addons.com']) {
    const result = await h.action({ __ow_method: 'options',
      __ow_headers: { origin, 'access-control-request-method': 'POST' } })
    assert.equal(result.statusCode, 403)
    assert.ok(!Object.hasOwn(result.headers, 'Access-Control-Allow-Origin'))
    assert.equal(result.headers.Vary, 'Origin')
  }
  const result = await h.action({ __ow_method: 'options',
    __ow_headers: { origin: ORIGIN, 'access-control-request-method': 'POST', 'access-control-request-headers': 'X-Arbitrary' } })
  assert.equal(result.statusCode, 400)
  assert.equal(result.headers['Access-Control-Allow-Origin'], ORIGIN)
})

test('rejects missing credentials and ignores caller request IDs while validating every POST', async () => {
  const h = harness()
  for (const headers of [
    { authorization: undefined }, { 'x-gw-ims-org-id': undefined },
    { 'x-workfront-access-token': undefined }, { 'x-workfront-access-token': 'Bearer wf-token' }
  ]) {
    const result = await h.action(params({ operation: 'listTemplates' }, headers))
    assert.equal(result.statusCode, 401)
    assert.equal(result.headers['Access-Control-Allow-Origin'], ORIGIN)
  }
  assert.equal(h.authCalls.length, 0)
  const success = harness([json({ templates: [] })])
  const request = params({ operation: 'listTemplates' }, {}, { __proxy_request_id: 'caller-id' })
  const result = await success.action(request)
  assert.equal(result.statusCode, 200)
  assert.notEqual(result.body.requestId, 'caller-id')
  assert.equal(success.authCalls.length, 1)
  assert.equal(success.authCalls[0].authorization, request.__ow_headers.authorization)
})

test('upstream echoed tokens are redacted even in otherwise permitted fields', async () => {
  const h = harness([json({ templates: [{ templateId: 't-1', name: 'wf-sensitive-token and ims-sensitive-token' }] })])
  const result = await h.action(params({ operation: 'listTemplates' }))
  assert.equal(result.statusCode, 200)
  assert.ok(!JSON.stringify([result, h.logs]).includes('sensitive-token'))
  assert.match(result.body.data.templates[0].name, /\[REDACTED\]/)
})

test('failed IMS validation returns the proxy error contract with CORS and never reaches Workfront', async () => {
  const h = harness()
  const action = createAction(config, { logger: h.logger,
    fetch: () => assert.fail('No Workfront call may precede IMS validation'),
    validateIMS: async () => { throw new ProxyError(401, 'INVOCATION_AUTH_FAILED', 'Adobe IMS rejected the invocation token.') }
  })
  const result = await action(params(createInput()))
  assert.equal(result.statusCode, 401)
  assert.equal(result.body.error.code, 'INVOCATION_AUTH_FAILED')
  assert.equal(result.headers['Access-Control-Allow-Origin'], ORIGIN)
  assert.equal(result.body.error.retryable, false)
})

test('native Adobe validator invocation uses Runtime credentials and excludes the Workfront token', async () => {
  const headers = params({}).__ow_headers
  const environment = { __OW_API_KEY: 'runtime-secret', __OW_API_HOST: 'https://adobeioruntime.net' }
  const calls = []
  await validateInvocation(headers, async (url, options) => {
    calls.push({ url: String(url), ...options })
    const forwarded = JSON.parse(options.body)
    assert.deepEqual(forwarded.__ow_headers, {
      authorization: headers.authorization, 'x-gw-ims-org-id': headers['x-gw-ims-org-id']
    })
    return json({ response: { success: true, result: forwarded } })
  }, environment)
  assert.equal(calls[0].url, 'https://adobeioruntime.net/api/v1/namespaces/adobeio/actions/shared-validators-v1/headless-v2?blocking=true')
  assert.equal(calls[0].headers.Authorization, `Basic ${Buffer.from('runtime-secret').toString('base64')}`)
  assert.ok(!calls[0].body.includes('wf-sensitive-token'))
  assert.equal(calls[0].redirect, 'manual')
})

test('native validator fails closed on denial, malformed responses and missing Runtime credentials', async () => {
  const environment = { __OW_API_KEY: 'runtime-secret', __OW_API_HOST: 'https://adobeioruntime.net' }
  for (const [res, status, code] of [
    [json({ response: { success: false, result: { error: { statusCode: 401, body: 'ims-sensitive-token' } } } }, 502), 401, 'INVOCATION_AUTH_FAILED'],
    [json({ response: { success: false, result: { error: { statusCode: 403 } } } }, 502), 403, 'INVOCATION_PERMISSION_DENIED'],
    [json({ response: { success: true, result: {} } }), 503, 'INVOCATION_AUTH_UNAVAILABLE'],
    [json({ activationId: 'not-complete' }, 202), 503, 'INVOCATION_AUTH_UNAVAILABLE'],
    [new Response('<html>ims-sensitive-token</html>'), 503, 'INVOCATION_AUTH_UNAVAILABLE']
  ]) {
    await assert.rejects(validateInvocation(params({}).__ow_headers, async () => res, environment),
      error => error.status === status && error.code === code && !error.message.includes('sensitive-token'))
  }
  await assert.rejects(validateInvocation(params({}).__ow_headers, async () => assert.fail(), {}),
    { code: 'CONFIGURATION_ERROR' })
})

test('enforces the exact JSON byte boundary and accepts supported custom-message limits', async () => {
  const text = JSON.stringify({ operation: 'listTemplates' })
  const h = harness([json({ templates: [] })])
  const body = text + ' '.repeat(MAX_REQUEST_BYTES - Buffer.byteLength(text))
  assert.equal((await h.action(params({}, {}, { __ow_body: Buffer.from(body).toString('base64') }))).statusCode, 200)
  const rejected = harness()
  assert.equal((await rejected.action(params({}, {}, { __ow_body: Buffer.from(body + ' ').toString('base64') }))).statusCode, 413)
  const input = createInput()
  input.paths[0].stages[0].customMessage = '\n' + 'x'.repeat(499)
  const create = harness([json(ready), json(created, 201), json(created)])
  assert.equal((await create.action(params(input))).statusCode, 201)
})
