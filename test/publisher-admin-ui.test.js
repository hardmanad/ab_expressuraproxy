const assert = require('node:assert/strict')
const { test } = require('node:test')
const { pathToFileURL } = require('node:url')
const path = require('node:path')
const fs = require('node:fs')
const vm = require('node:vm')

const modulePromise = import(pathToFileURL(path.resolve(__dirname, '../src/dx-excshell-1/web-src/src/session.js')))
const context = { imsOrg: 'publisher-org', imsToken: 'sensitive-token' }
const access = {
  authenticated: true, authorized: true, orgId: context.imsOrg,
  environment: 'Stage', permissions: ['customers:read'],
  capabilities: { customerListing: false, offboarding: false }
}
const listingAccess = { ...access, capabilities: { customerListing: true, offboarding: false } }
const customer = {
  tenantId: 'tenant_synthetic_123', connectionId: 'connection_synthetic_123',
  imsOrgId: '000000000000000000000001@AdobeOrg', existingSessions: { count: 2, state: 'complete' },
  workfrontCustomerId: 'a'.repeat(32), workfrontHost: 'example.my.workfront.com',
  connectionStatus: 'active', revision: 'b'.repeat(64), offboarding: null
}
const customerPage = (customers = [customer], nextCursor = null) => ({ environment: 'Stage', customers, nextCursor })

function shellHarness (runtime, timers = { setTimeout, clearTimeout }) {
  const source = fs.readFileSync(path.resolve(__dirname, '../src/dx-excshell-1/web-src/src/shell.js'), 'utf8')
    .replace(/^import .+\n/gm, '').replace(/^export /gm, '')
  const sandbox = vm.createContext({
    window: { self: {}, top: {} },
    getEMR: () => ({}),
    init: callback => callback(runtime),
    ...timers
  })
  vm.runInContext(source, sandbox)
  return sandbox.connectShell
}

test('shell bootstrap dismisses the host spinner without waiting for context or API work', async () => {
  const listeners = new Map()
  const contexts = []
  let doneCalls = 0
  const runtime = {
    on: (name, handler) => listeners.set(name, handler),
    off: name => listeners.delete(name),
    done: () => {
      assert.deepEqual([...listeners.keys()], ['ready', 'configuration'])
      doneCalls++
      return Promise.resolve()
    }
  }
  const dispose = await shellHarness(runtime)(value => contexts.push(value), assert.fail)
  assert.equal(doneCalls, 1)
  assert.equal(contexts.length, 0)
  listeners.get('ready')(context)
  listeners.get('configuration')({ ...context, imsToken: 'renewed-token' })
  assert.deepEqual(contexts.map(value => value.imsToken), ['sensitive-token', 'renewed-token'])
  assert.equal(doneCalls, 1)
  dispose()
  assert.equal(listeners.size, 0)
})

test('already configured shell still dismisses the host spinner and supplies its context', async () => {
  let doneCalls = 0
  const contexts = []
  const runtime = {
    configured: true, lastConfigurationPayload: context,
    on () {}, off () {}, done: () => { doneCalls++ }
  }
  const dispose = await shellHarness(runtime)(value => contexts.push(value), assert.fail)
  assert.equal(doneCalls, 1)
  assert.equal(contexts[0].imsOrg, context.imsOrg)
  dispose()
})

test('shell completion failures surface once and release listeners and the context timeout', async () => {
  for (const asynchronous of [false, true]) {
    const error = new Error('Shell completion failed')
    const errors = []
    const contexts = []
    const listeners = new Map()
    let cleared = 0
    const runtime = {
      configured: true, lastConfigurationPayload: context,
      on: (name, handler) => listeners.set(name, handler),
      off: name => listeners.delete(name),
      done: () => {
        if (asynchronous) return Promise.reject(error)
        throw error
      }
    }
    const dispose = await shellHarness(runtime, {
      setTimeout: () => 1, clearTimeout: () => { cleared++ }
    })(value => contexts.push(value), error => errors.push(error))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(errors, [error])
    assert.equal(listeners.size, 0)
    assert.ok(cleared > 0)
    if (!asynchronous) assert.equal(contexts.length, 0)
    dispose()
    assert.equal(errors.length, 1)
  }
})

const disablingAccess = { ...listingAccess, permissions: ['customers:read', 'customers:offboard'],
  capabilities: { ...listingAccess.capabilities, customerDisabling: true } }
const enablingAccess = { ...disablingAccess, capabilities: { ...disablingAccess.capabilities, customerEnabling: true } }
const canonicalJob = { jobId: '00000000-0000-4000-8000-000000000001', status: 'blocked',
  phase: 'draining_work', retryAllowed: false, message: 'Old offboarding summary' }
const deletingCustomer = {
  ...customer, connectionStatus: 'suspended', offboarding: canonicalJob,
  deletion: { ...canonicalJob, status: 'running', automatic: true,
    message: 'Account closed; integration data removal is scheduled within 24 hours.',
    blockers: [], overdue: false, resumeAfter: null, removeBy: '2026-12-19T16:30:00.000Z' }
}

function renderedCustomers (overrides = {}) {
  class Node {
    constructor (tag) {
      this.tag = tag
      this.children = []
      this.attributes = {}
      this.dataset = {}
      this.events = {}
    }

    append (...nodes) { this.children.push(...nodes) }
    prepend (...nodes) { this.children.unshift(...nodes) }
    replaceChildren (...nodes) { this.children = nodes }
    setAttribute (key, value) { this.attributes[key] = value }
    addEventListener (name, handler) { this.events[name] = handler }
    querySelector () { return null }
    focus () {}
  }
  const root = new Node('main')
  const source = fs.readFileSync(path.resolve(__dirname, '../src/dx-excshell-1/web-src/src/index.js'), 'utf8')
    .replace(/^import .+\n/gm, '').replace(/\nstart\(\)\s*$/, '\n')
  const context = vm.createContext({
    document: { querySelector: () => root, createElement: tag => new Node(tag), createElementNS: (_, tag) => new Node(tag) },
    window: { addEventListener () {} }
  })
  vm.runInContext(source, context)
  const view = { state: 'authorized', access: enablingAccess,
    collection: { state: 'ready', page: 1, customers: [customer], canPrevious: false, canNext: true }, ...overrides }
  context.render(view)
  const descendants = node => [node, ...node.children.flatMap(descendants)]
  const nodes = descendants(root)
  return { root, nodes, byAction: action => nodes.find(node => node.dataset.action === action), descendants }
}

test('rendered access controls follow selection status, offboarding and busy states', () => {
  for (const [status, disable, enable] of [[undefined, true, true], ['active', false, true], ['suspended', true, false]]) {
    const ui = renderedCustomers({ selectedCustomer: status ? { ...customer, connectionStatus: status } : undefined })
    assert.equal(ui.byAction('reviewDisable').disabled, disable)
    assert.equal(ui.byAction('reviewEnable').disabled, enable)
  }
  for (const overrides of [
    { selectedCustomer: { ...customer, offboarding: { message: 'Cleanup in progress' } } },
    { selectedCustomer: customer, disabling: { state: 'saving', operation: 'disable' } },
    { selectedCustomer: customer, access: listingAccess },
    { selectedCustomer: customer, collection: { state: 'loading', page: 1 } }
  ]) {
    const ui = renderedCustomers(overrides)
    assert.equal(ui.byAction('reviewDisable').disabled, true)
    assert.equal(ui.byAction('reviewEnable').disabled, true)
  }
})

test('pagination renders below the table with labelled arrows and page-boundary states', () => {
  const ui = renderedCustomers()
  const card = ui.nodes.find(node => node.className === 'customers-card')
  const footer = card.children.find(node => node.tag === 'footer')
  assert.ok(card.children.indexOf(footer) > card.children.findIndex(node => node.className === 'table-container'))
  for (const [action, label, disabled] of [['previousCustomers', 'Previous page', true], ['nextCustomers', 'Next page', false]]) {
    const button = ui.byAction(action)
    assert.ok(ui.descendants(footer).includes(button))
    assert.equal(button.attributes['aria-label'], label)
    assert.equal(button.disabled, disabled)
  }
  assert.equal(renderedCustomers({ collection: { state: 'ready', page: 2, customers: [], canPrevious: true, canNext: false } })
    .byAction('nextCustomers').disabled, true)
})

test('confirmation remains explicit and error/empty collection states stay distinct', () => {
  const ui = renderedCustomers({ selectedCustomer: customer, disabling: { state: 'review', operation: 'disable' } })
  const input = ui.nodes.find(node => node.id === 'confirmation-host')
  const confirm = ui.nodes.find(node => node.textContent === 'Confirm disable')
  assert.equal(confirm.disabled, true)
  input.value = 'wrong.my.workfront.com'
  input.events.input()
  assert.equal(confirm.disabled, true)
  input.value = customer.workfrontHost
  input.events.input()
  assert.equal(confirm.disabled, false)
  for (const state of ['error', 'ready']) {
    const result = renderedCustomers({ collection: { state, page: 1, customers: [], message: 'Retry this page.' } })
    assert.equal(result.nodes.find(node => node.className === 'empty-state').textContent,
      state === 'error' ? 'Connections could not be loaded.' : 'No connections to display.')
    assert.equal(Boolean(result.byAction('retryCustomers')), state === 'error')
  }
})

test('administrator rendering shows real deletion phases and waits instead of the canonical blocked summary', () => {
  for (const [changes, title, stage] of [
    [{ phase: 'removing_remote_subscriptions' }, 'Background cleanup scheduled', 'Removing managed event subscriptions'],
    [{ phase: 'fencing', resumeAfter: '2026-12-18T17:00:00.000Z', blockers: ['EXECUTIONS_DRAINING'] },
      'Background cleanup - safety wait', 'Waiting for final erasure safety window'],
    [{ phase: 'removing_database' }, 'Background cleanup scheduled', 'Removing integration tracking'],
    [{ overdue: true }, 'Cleanup overdue - publisher attention required', 'Draining existing work']
  ]) {
    const row = { ...deletingCustomer, deletion: { ...deletingCustomer.deletion, ...changes } }
    const ui = renderedCustomers({ selectedCustomer: row,
      collection: { state: 'ready', page: 1, customers: [row] } })
    const text = ui.nodes.map(node => node.textContent).join(' ')
    assert.ok(text.includes(title))
    assert.ok(text.includes(stage))
    assert.ok(text.includes(canonicalJob.jobId))
    assert.ok(!text.includes('Old offboarding summary'))
    assert.ok(!text.includes('Offboarding blocked'))
    assert.equal(ui.byAction('reviewEnable').disabled, true)
    assert.equal(ui.byAction('reviewDisable').disabled, true)
  }
})

test('background customer rows are valid but remain unselectable and malformed deletion state fails explicitly', async () => {
  const { createAdminSession } = await modulePromise
  for (const deletion of [
    deletingCustomer.deletion,
    { ...deletingCustomer.deletion, status: 'blocked', phase: 'removing_sessions', blockers: ['CONTINUATION_IN_PROGRESS'] },
    { ...canonicalJob, status: 'complete', phase: 'completed', blockers: [], resumeAfter: null, overdue: false }
  ]) {
    const views = []
    const calls = []
    const session = createAdminSession(async route => {
      calls.push(route)
      return route === 'access' ? enablingAccess : customerPage([{ ...deletingCustomer, deletion }])
    }, view => views.push(view))
    await session.connect(context)
    assert.equal(views.at(-1).collection.state, 'ready')
    session.selectCustomer(customer.tenantId, customer.connectionId)
    session.reviewEnable()
    await session.enableCustomer(customer.workfrontHost)
    assert.equal(views.at(-1).selectedCustomer, undefined)
    assert.deepEqual(calls, ['access', 'customers'])
    session.close()
  }
  for (const changes of [
    { jobId: '00000000-0000-4000-8000-000000000002' }, { phase: 'invented' }, { removeBy: 'not-a-date' },
    { resumeAfter: 'not-a-date' }, { status: 'complete' }, { blockers: ['invented'] }, { ciphertext: 'private-secret' }
  ]) {
    const views = []
    const row = { ...deletingCustomer, deletion: { ...deletingCustomer.deletion, ...changes } }
    const session = createAdminSession(async route => route === 'access' ? enablingAccess : customerPage([row]),
      view => views.push(view))
    await session.connect(context)
    assert.equal(views.at(-1).collection.state, 'error')
    assert.equal(views.at(-1).collection.customers, undefined)
    assert.ok(!JSON.stringify(views).includes('private-secret'))
    session.close()
  }
})

test('background cleanup never refreshes without an explicit request', async t => {
  const { createAdminSession } = await modulePromise
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const views = []
  const calls = []
  const other = { ...customer, tenantId: 'other_tenant_identity', connectionId: 'other_connection_identity' }
  const session = createAdminSession(async route => {
    calls.push(route)
    return route === 'access' ? enablingAccess : customerPage([deletingCustomer, other])
  }, view => views.push(view))
  await session.connect(context)
  const ready = views.at(-1)
  t.mock.timers.tick(300000)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['access', 'customers'])
  assert.equal(views.at(-1), ready)
  session.selectCustomer(other.tenantId, other.connectionId)
  session.reviewDisable()
  const confirmation = views.at(-1)
  t.mock.timers.tick(60000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 2)
  assert.equal(views.at(-1), confirmation)
  session.cancelDisable()
  session.selectCustomer(other.tenantId, other.connectionId)
  const deselected = views.at(-1)
  t.mock.timers.tick(300000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 2)
  assert.equal(views.at(-1), deselected)
  await session.refreshCustomers()
  assert.equal(calls.length, 3)
  session.close()
  t.mock.timers.tick(60000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 3)
})

test('shell context updates preserve the page and confirmation until an explicit refresh uses the latest token', async () => {
  const { createAdminSession } = await modulePromise
  const views = []
  const calls = []
  const session = createAdminSession(async (route, input) => {
    calls.push({ route, input })
    return route === 'access' ? enablingAccess : customerPage()
  }, view => views.push(view))
  await session.updateContext(context)
  const ready = views.at(-1)
  await session.updateContext(context)
  assert.equal(views.at(-1), ready)
  session.selectCustomer(customer.tenantId, customer.connectionId)
  session.reviewDisable()
  const confirmation = views.at(-1)
  const renewed = { ...context, imsToken: 'renewed-sensitive-token' }
  await session.updateContext(renewed)
  assert.equal(views.at(-1), confirmation)
  assert.deepEqual(calls.map(call => call.route), ['access', 'customers'])
  await session.refreshCustomers()
  assert.deepEqual(calls.map(call => call.route), ['access', 'customers', 'customers'])
  assert.deepEqual(calls.at(-1).input, renewed)
  assert.equal(views.at(-1).selectedCustomer, undefined)
  assert.ok(!JSON.stringify(views).includes('sensitive-token'))
  session.close()
  await session.updateContext(context)
  assert.equal(views.at(-1).state, 'closed')
  assert.equal(calls.length, 3)
})

test('shell sign-out or org changes invalidate pending work without automatically loading another list', async () => {
  const { createAdminSession } = await modulePromise
  for (const next of [undefined, { imsOrg: context.imsOrg }, { ...context, imsOrg: 'different-org' }]) {
    const views = []
    const calls = []
    let release
    let signal
    const session = createAdminSession(async (route, input, pendingSignal) => {
      calls.push(route)
      if (route === 'access') return listingAccess
      signal = pendingSignal
      return new Promise(resolve => { release = resolve })
    }, view => views.push(view))
    const pending = session.updateContext(context)
    await new Promise(resolve => setImmediate(resolve))
    await session.updateContext(next)
    assert.equal(signal.aborted, true)
    assert.equal(views.at(-1).state, 'expired')
    assert.equal(views.at(-1).collection, undefined)
    release(customerPage())
    await pending
    await session.updateContext(context)
    await session.refreshCustomers()
    assert.deepEqual(calls, ['access', 'customers'])
    assert.equal(views.at(-1).state, 'expired')
    assert.ok(!JSON.stringify(views).includes(customer.connectionId))
    session.close()
  }
})

test('a disabled organization remains selectable for explicit enabling and refreshes to active after confirmation', async () => {
  const { createAdminSession } = await modulePromise
  const views = []
  const calls = []
  let enabled = false
  const session = createAdminSession(async (route, input, signal, query, payload) => {
    calls.push(route)
    if (route === 'access') return enablingAccess
    if (route === 'customers') return customerPage([{ ...customer, connectionStatus: enabled ? 'active' : 'suspended' }])
    assert.equal(route, 'customers/enable')
    assert.deepEqual(payload, { imsOrgId: customer.imsOrgId, tenantId: customer.tenantId,
      connectionId: customer.connectionId, revision: customer.revision })
    enabled = true
    return { ...payload, connectionStatus: 'active' }
  }, view => views.push(view))
  await session.connect(context)
  session.selectCustomer(customer.tenantId, customer.connectionId)
  assert.equal(views.at(-1).selectedCustomer.connectionStatus, 'suspended')
  session.reviewDisable()
  await session.disableCustomer(customer.workfrontHost)
  assert.equal(calls.length, 2)
  session.reviewEnable()
  session.cancelDisable()
  await session.enableCustomer(customer.workfrontHost)
  assert.equal(calls.length, 2)
  session.reviewEnable()
  await session.enableCustomer('wrong.my.workfront.com')
  assert.equal(calls.length, 2)
  assert.ok(views.at(-1).disabling.message)
  await session.enableCustomer(customer.workfrontHost)
  assert.deepEqual(calls, ['access', 'customers', 'customers/enable', 'customers'])
  assert.equal(views.at(-1).collection.customers[0].connectionStatus, 'active')
  assert.equal(views.at(-1).notice.state, 'success')
  assert.equal(views.at(-1).selectedCustomer, undefined)
  session.selectCustomer(customer.tenantId, customer.connectionId)
  session.reviewEnable()
  await session.enableCustomer(customer.workfrontHost)
  assert.equal(calls.length, 4)
})

test('enabling requires its own backend capability and permission, and offboarding accounts cannot be selected', async () => {
  const { createAdminSession } = await modulePromise
  const job = { jobId: '00000000-0000-4000-8000-000000000001', status: 'blocked',
    phase: 'draining_work', retryAllowed: false, message: 'Cleanup in progress' }
  for (const [policy, offboarding] of [[disablingAccess, null], [{ ...enablingAccess, permissions: ['customers:read'] }, null],
    [enablingAccess, job]]) {
    const views = []
    const calls = []
    const session = createAdminSession(async route => {
      calls.push(route)
      return route === 'access' ? policy : customerPage([{ ...customer, connectionStatus: 'suspended', offboarding }])
    }, view => views.push(view))
    await session.connect(context)
    session.selectCustomer(customer.tenantId, customer.connectionId)
    session.reviewEnable()
    await session.enableCustomer(customer.workfrontHost)
    assert.equal(views.at(-1).selectedCustomer, undefined)
    assert.deepEqual(calls, ['access', 'customers'])
  }
})

test('disable requires selection and exact confirmation, sends one immutable target and refreshes retained organization status', async () => {
  const { createAdminSession } = await modulePromise
  const views = []
  const calls = []
  let disabled = false
  const session = createAdminSession(async (route, input, signal, query, payload) => {
    calls.push({ route, payload })
    if (route === 'access') return disablingAccess
    if (route === 'customers') return customerPage([{ ...customer, connectionStatus: disabled ? 'suspended' : 'active' }])
    assert.deepEqual(payload, { imsOrgId: customer.imsOrgId, tenantId: customer.tenantId,
      connectionId: customer.connectionId, revision: customer.revision })
    disabled = true
    return { ...payload, connectionStatus: 'suspended' }
  }, view => views.push(view))
  await session.connect(context)
  await session.disableCustomer(customer.workfrontHost)
  assert.equal(calls.length, 2)
  session.selectCustomer(customer.tenantId, customer.connectionId)
  session.reviewDisable()
  session.cancelDisable()
  await session.disableCustomer(customer.workfrontHost)
  assert.equal(calls.length, 2)
  session.reviewDisable()
  await session.disableCustomer('wrong.my.workfront.com')
  assert.equal(calls.length, 2)
  assert.ok(views.at(-1).disabling.message)
  await session.disableCustomer(customer.workfrontHost)
  assert.deepEqual(calls.map(call => call.route), ['access', 'customers', 'customers/disable', 'customers'])
  assert.equal(views.at(-1).collection.customers[0].connectionStatus, 'suspended')
  assert.equal(views.at(-1).notice.state, 'success')
  assert.equal(views.at(-1).selectedCustomer, undefined)
  assert.ok(!JSON.stringify(views).includes(context.imsToken))
  session.selectCustomer(customer.tenantId, customer.connectionId)
  await session.disableCustomer(customer.workfrontHost)
  assert.equal(calls.length, 4)
})

test('disable selection is unavailable without permission or capability and refresh clears a pending confirmation', async () => {
  const { createAdminSession } = await modulePromise
  for (const policy of [listingAccess, { ...disablingAccess, permissions: ['customers:read'] }, disablingAccess]) {
    const views = []
    const calls = []
    const session = createAdminSession(async route => {
      calls.push(route)
      return route === 'access' ? policy : customerPage()
    }, view => views.push(view))
    await session.connect(context)
    session.selectCustomer(customer.tenantId, customer.connectionId)
    session.reviewDisable()
    if (policy !== disablingAccess) {
      assert.equal(views.at(-1).selectedCustomer, undefined)
      await session.disableCustomer(customer.workfrontHost)
      assert.deepEqual(calls, ['access', 'customers'])
    } else {
      assert.equal(views.at(-1).disabling.state, 'review')
      await session.refreshCustomers()
      assert.equal(views.at(-1).selectedCustomer, undefined)
      assert.equal(views.at(-1).disabling, undefined)
    }
  }
})

for (const operation of ['disable', 'enable']) test(`pending ${operation} blocks duplicate submissions and navigation; closing or org switch discards late results`, async () => {
  const { createAdminSession } = await modulePromise
  for (const close of [true, false]) {
    const views = []
    const calls = []
    let release
    let pendingSignal
    const session = createAdminSession(async (route, input, signal, query, payload) => {
      calls.push(route)
      if (route === 'access') return { ...enablingAccess, orgId: input.imsOrg }
      if (route === 'customers') return customerPage([{ ...customer, connectionStatus: operation === 'enable' ? 'suspended' : 'active' }])
      pendingSignal = signal
      return new Promise(resolve => { release = () => resolve({ ...payload, connectionStatus: operation === 'enable' ? 'active' : 'suspended' }) })
    }, view => views.push(view))
    await session.connect(context)
    session.selectCustomer(customer.tenantId, customer.connectionId)
    session[operation === 'enable' ? 'reviewEnable' : 'reviewDisable']()
    const mutate = operation === 'enable' ? session.enableCustomer : session.disableCustomer
    const pending = mutate(customer.workfrontHost)
    await mutate(customer.workfrontHost)
    await session.refreshCustomers()
    assert.deepEqual(calls, ['access', 'customers', `customers/${operation}`])
    if (close) session.close()
    else await session.connect({ ...context, imsOrg: 'different-org' })
    assert.equal(pendingSignal.aborted, true)
    release()
    await pending
    assert.equal(views.at(-1).notice, undefined)
    assert.equal(views.at(-1).selectedCustomer, undefined)
    assert.equal(views.at(-1).state, close ? 'closed' : 'authorized')
  }
})

for (const operation of ['disable', 'enable']) test(`uncertain, stale and mismatched ${operation} results never show success or automatically repeat the mutation`, async () => {
  const { createAdminSession, AdminApiError } = await modulePromise
  for (const result of [new TypeError('Lost response'), new AdminApiError(409, 'OFFBOARDING_SELECTION_CHANGED', 'Refresh the selection'),
    { ...customer, connectionId: 'foreign_connection_123', connectionStatus: 'suspended' }]) {
    const views = []
    const calls = []
    const session = createAdminSession(async route => {
      calls.push(route)
      if (route === 'access') return enablingAccess
      if (route === 'customers') return customerPage([{ ...customer, connectionStatus: operation === 'enable' ? 'suspended' : 'active' }])
      if (result instanceof Error) throw result
      return result
    }, view => views.push(view))
    await session.connect(context)
    session.selectCustomer(customer.tenantId, customer.connectionId)
    session[operation === 'enable' ? 'reviewEnable' : 'reviewDisable']()
    await session[operation === 'enable' ? 'enableCustomer' : 'disableCustomer'](customer.workfrontHost)
    assert.equal(views.at(-1).notice.state, 'error')
    assert.equal(views.at(-1).selectedCustomer, undefined)
    assert.equal(calls.filter(route => route === `customers/${operation}`).length, 1)
    assert.equal(calls.at(-1), 'customers')
  }
})

test('disable authorization expiry or revocation clears selection and customer data without issuing a refresh', async () => {
  const { createAdminSession, AdminApiError } = await modulePromise
  for (const status of [401, 403]) {
    const views = []
    const calls = []
    const session = createAdminSession(async route => {
      calls.push(route)
      if (route === 'access') return disablingAccess
      if (route === 'customers') return customerPage()
      throw new AdminApiError(status, 'REJECTED', 'Access no longer allowed')
    }, view => views.push(view))
    await session.connect(context)
    session.selectCustomer(customer.tenantId, customer.connectionId)
    session.reviewDisable()
    await session.disableCustomer(customer.workfrontHost)
    assert.equal(views.at(-1).state, status === 401 ? 'expired' : 'denied')
    assert.equal(views.at(-1).collection, undefined)
    assert.equal(views.at(-1).selectedCustomer, undefined)
    assert.deepEqual(calls, ['access', 'customers', 'customers/disable'])
  }
})

test('disable transport keeps selected identifiers in an explicit JSON POST, never in the URL or credentials body', async () => {
  const { createAdminApi } = await modulePromise
  const payload = { imsOrgId: customer.imsOrgId, tenantId: customer.tenantId,
    connectionId: customer.connectionId, revision: customer.revision }
  const api = createAdminApi('https://runtime.example/api', async (url, options) => {
    assert.equal(url.href, 'https://runtime.example/api/customers/disable')
    assert.equal(options.method, 'POST')
    assert.equal(options.headers['Content-Type'], 'application/json')
    assert.deepEqual(JSON.parse(options.body), payload)
    assert.ok(!options.body.includes(context.imsToken))
    return Response.json({ data: { ...payload, connectionStatus: 'suspended' } })
  })
  await api('customers/disable', context, undefined, {}, payload)
})

test('UI requests only access before authorization and never persists or renders shell tokens', async () => {
  const { createAdminSession } = await modulePromise
  const views = []
  const calls = []
  const session = createAdminSession(async (route, input) => {
    calls.push(route)
    assert.deepEqual(input, context)
    return access
  }, view => views.push(view))
  await session.connect(context)
  assert.deepEqual(calls, ['access'])
  assert.deepEqual(views.map(view => view.state), ['loading', 'authorized'])
  assert.ok(!JSON.stringify(views).includes('sensitive-token'))
  session.close()
  assert.equal(views.at(-1).state, 'closed')
  await session.connect(context)
  assert.deepEqual(calls, ['access'])
})

test('org switch cancels in-flight access and late responses cannot restore previous access', async () => {
  const { createAdminSession } = await modulePromise
  const views = []
  let release
  let firstSignal
  const session = createAdminSession(async (route, input, signal) => {
    if (input.imsOrg === context.imsOrg) {
      firstSignal = signal
      return new Promise(resolve => { release = resolve })
    }
    return { ...access, orgId: input.imsOrg }
  }, view => views.push(view))
  const first = session.connect(context)
  await session.connect({ ...context, imsOrg: 'second-org' })
  assert.equal(firstSignal.aborted, true)
  release(access)
  await first
  assert.equal(views.at(-1).access.orgId, 'second-org')
  session.close()
  assert.equal(views.at(-1).state, 'closed')
})

test('shell failure clears access work and late authorization cannot restore the app', async () => {
  const { createAdminSession } = await modulePromise
  const views = []
  let release
  let signal
  const session = createAdminSession(async (route, input, pendingSignal) => {
    signal = pendingSignal
    return new Promise(resolve => { release = resolve })
  }, view => views.push(view))
  const pending = session.connect(context)
  session.fail('Shell unavailable')
  assert.equal(signal.aborted, true)
  release(access)
  await pending
  assert.equal(views.at(-1).state, 'error')
  assert.equal(views.at(-1).access, undefined)
})

test('expired, denied, unavailable and incomplete auth responses are distinct from an empty collection', async () => {
  const { createAdminSession, AdminApiError } = await modulePromise
  for (const [status, state] of [[401, 'expired'], [403, 'denied'], [503, 'error']]) {
    const views = []
    await createAdminSession(async () => { throw new AdminApiError(status, 'REJECTED', 'Access unavailable') },
      view => views.push(view)).connect(context)
    assert.deepEqual(views.map(view => view.state), ['loading', state])
    assert.ok(views.every(view => !view.access))
  }
  const views = []
  const session = createAdminSession(async () => ({ ...access, authorized: false }), view => views.push(view))
  await session.connect(context)
  assert.equal(views.at(-1).state, 'denied')
  await session.connect({ imsOrg: context.imsOrg })
  assert.equal(views.at(-1).state, 'expired')
})

test('denied users explicitly retrieve their own verified ID without becoming authorized', async () => {
  const { createAdminSession, AdminApiError } = await modulePromise
  const views = []
  const calls = []
  const session = createAdminSession(async (route, input) => {
    calls.push(route)
    assert.deepEqual(input, context)
    if (route === 'access') throw new AdminApiError(403, 'ADMIN_ACCESS_DENIED', 'Not authorized')
    return { subject: 'verified-operator', orgId: context.imsOrg }
  }, view => views.push(view))
  await session.connect(context)
  assert.deepEqual(calls, ['access'])
  assert.equal(views.at(-1).canIdentify, true)
  await session.identify()
  assert.deepEqual(calls, ['access', 'identity'])
  assert.equal(views.at(-1).state, 'denied')
  assert.equal(views.at(-1).subject, 'verified-operator')
  assert.ok(views.every(view => !view.access))
  assert.ok(!JSON.stringify(views).includes('sensitive-token'))
  session.close()
  assert.equal(views.at(-1).subject, undefined)
})

test('closing or switching identity cancels a pending identity lookup and discards its result', async () => {
  const { createAdminSession, AdminApiError } = await modulePromise
  for (const close of [true, false]) {
    const views = []
    let release
    let signal
    const session = createAdminSession(async (route, input, pendingSignal) => {
      if (route === 'access') throw new AdminApiError(403, 'ADMIN_ACCESS_DENIED', 'Not authorized')
      signal = pendingSignal
      return new Promise(resolve => { release = resolve })
    }, view => views.push(view))
    await session.connect(context)
    const pending = session.identify()
    if (close) session.close()
    else await session.connect({ ...context, imsOrg: 'different-org' })
    assert.equal(signal.aborted, true)
    release({ subject: 'old-subject', orgId: context.imsOrg })
    await pending
    assert.ok(!JSON.stringify(views).includes('old-subject'))
    assert.equal(views.at(-1).state, close ? 'closed' : 'denied')
  }
})

test('identity lookup rejects foreign or malformed responses and clears expired sign-in', async () => {
  const { createAdminSession, AdminApiError } = await modulePromise
  for (const result of [
    { subject: 'someone', orgId: 'foreign-org' },
    { subject: 'invalid subject', orgId: context.imsOrg },
    new AdminApiError(401, 'EXPIRED', 'Sign in again')
  ]) {
    const views = []
    const session = createAdminSession(async route => {
      if (route === 'access') throw new AdminApiError(403, 'ADMIN_ACCESS_DENIED', 'Not authorized')
      if (result instanceof Error) throw result
      return result
    }, view => views.push(view))
    await session.connect(context)
    await session.identify()
    assert.equal(views.at(-1).state, result instanceof Error ? 'expired' : 'error')
    assert.equal(views.at(-1).subject, undefined)
  }
})

test('API transport uses HTTPS bearer headers, no cookies or caches, and preserves auth failures', async () => {
  const { createAdminApi, AdminApiError } = await modulePromise
  const controller = new AbortController()
  const signal = controller.signal
  const api = createAdminApi('https://runtime.example/api', async (url, options) => {
    assert.equal(url.href, 'https://runtime.example/api/access')
    assert.equal(options.credentials, 'omit')
    assert.equal(options.cache, 'no-store')
    assert.equal(options.redirect, 'error')
    assert.equal(options.signal.aborted, false)
    controller.abort()
    assert.equal(options.signal.aborted, true)
    assert.equal(options.headers.Authorization, 'Bearer sensitive-token')
    assert.ok(!url.href.includes('sensitive-token'))
    return Response.json({ data: access })
  })
  assert.deepEqual(await api('access', context, signal), access)
  await assert.rejects(createAdminApi('http://runtime.example/api')('access', context), { code: 'ADMIN_ENDPOINT_INVALID' })
  await assert.rejects(createAdminApi(undefined)('access', context), { code: 'ADMIN_ENDPOINT_MISSING' })
  await assert.rejects(createAdminApi('https://runtime.example/api', async () =>
    Response.json({ error: { code: 'DENIED', message: 'Not authorized' } }, { status: 403 }))('access', context),
  error => error instanceof AdminApiError && error.status === 403 && error.code === 'DENIED')
  await assert.rejects(createAdminApi('https://runtime.example/api', async () =>
    new Response('not JSON'))('access', context), { code: 'ADMIN_RESPONSE_INVALID' })
})

test('HTML gateway failures report their HTTP status without leaking or rendering the upstream page', async () => {
  const { createAdminApi, createAdminSession } = await modulePromise
  for (const status of [502, 503, 504]) {
    const views = []
    const api = createAdminApi('https://runtime.example/api', async () =>
      new Response('<html>CloudFront error with private diagnostic text</html>', {
        status, headers: { 'Content-Type': 'text/html; charset=UTF-8' }
      }))
    await assert.rejects(api('access', context), error =>
      error.status === status && error.code === 'ADMIN_GATEWAY_UNAVAILABLE' &&
      error.message.includes(`HTTP ${status}`) && !error.message.includes('private diagnostic'))
    await createAdminSession(api, view => views.push(view)).connect(context)
    assert.equal(views.at(-1).state, 'error')
    assert.equal(views.at(-1).canIdentify, false)
    assert.ok(!JSON.stringify(views).includes('private diagnostic'))
  }
})

test('non-JSON authentication failures retain expired or denied state instead of enabling identity setup', async () => {
  const { createAdminApi, createAdminSession } = await modulePromise
  for (const [status, state] of [[401, 'expired'], [403, 'denied']]) {
    const views = []
    const api = createAdminApi('https://runtime.example/api', async () =>
      new Response('generic platform rejection', { status }))
    await createAdminSession(api, view => views.push(view)).connect(context)
    assert.equal(views.at(-1).state, state)
    assert.equal(views.at(-1).canIdentify, false)
    assert.ok(views.at(-1).message.includes(`HTTP ${status}`))
  }
})

test('successful HTML, invalid JSON and null bodies cannot be mistaken for an administration response', async () => {
  const { createAdminApi } = await modulePromise
  for (const response of [
    new Response('<html>SPA fallback</html>'),
    new Response('broken JSON', { headers: { 'Content-Type': 'application/json' } }),
    Response.json(null)
  ]) {
    const api = createAdminApi('https://runtime.example/api', async () => response)
    await assert.rejects(api('access', context), { status: 502, code: 'ADMIN_RESPONSE_INVALID' })
  }
})

test('customers load only after access and page navigation, retry and refresh never replay a mutation', async () => {
  const { createAdminSession, AdminApiError } = await modulePromise
  const calls = []
  const views = []
  const cursor = 'a'.repeat(60)
  let fail = false
  const session = createAdminSession(async (route, input, signal, query) => {
    calls.push({ route, query })
    if (route === 'access') {
      assert.equal(calls.length, 1)
      return listingAccess
    }
    assert.equal(route, 'customers')
    if (fail) throw new AdminApiError(503, 'STORAGE_UNAVAILABLE', 'Retry this page.')
    return query.cursor ? customerPage([], null) : customerPage([customer], cursor)
  }, view => views.push(view))
  await session.connect(context)
  assert.deepEqual(calls.map(call => call.route), ['access', 'customers'])
  assert.deepEqual(views.at(-1).collection.customers, [customer])
  assert.equal(views.at(-1).collection.canNext, true)
  fail = true
  await session.nextCustomers()
  assert.equal(views.at(-1).state, 'authorized')
  assert.equal(views.at(-1).collection.state, 'error')
  assert.equal(views.at(-1).collection.customers, undefined)
  assert.equal(views.at(-1).collection.canPrevious, true)
  assert.equal(views.at(-1).collection.page, 2)
  fail = false
  await session.retryCustomers()
  assert.deepEqual(calls.at(-1).query, { cursor })
  assert.deepEqual(views.at(-1).collection.customers, [])
  assert.equal(views.at(-1).collection.canNext, false)
  const before = calls.length
  await session.nextCustomers()
  assert.equal(calls.length, before)
  await session.previousCustomers()
  assert.deepEqual(calls.at(-1).query, {})
  assert.equal(views.at(-1).collection.page, 1)
  await session.nextCustomers()
  await session.refreshCustomers()
  assert.deepEqual(calls.at(-1).query, {})
  assert.equal(views.at(-1).collection.page, 1)
  assert.ok(!JSON.stringify(views).includes('sensitive-token'))
})

test('pending customer pages are aborted and discarded on close, shell failure, org or token changes', async () => {
  const { createAdminSession } = await modulePromise
  for (const change of ['close', 'fail', 'org', 'token']) {
    const views = []
    let release
    let signal
    let pages = 0
    const session = createAdminSession(async (route, input, pendingSignal) => {
      if (route === 'access') return { ...listingAccess, orgId: input.imsOrg }
      if (++pages > 1) return customerPage([])
      signal = pendingSignal
      return new Promise(resolve => { release = resolve })
    }, view => views.push(view))
    const pending = session.connect(context)
    // Let the already-authorized connection start its customer request.
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(views.at(-1).collection.state, 'loading')
    if (change === 'close') session.close()
    else if (change === 'fail') session.fail('Shell unavailable')
    else await session.connect({ ...context, [change === 'org' ? 'imsOrg' : 'imsToken']: 'replacement' })
    assert.equal(signal.aborted, true)
    release(customerPage())
    await pending
    assert.ok(!JSON.stringify(views).includes(customer.connectionId))
  }
})

test('customer-page expiry or revocation clears metadata and prevents further paging', async () => {
  const { createAdminSession, AdminApiError } = await modulePromise
  for (const [status, state] of [[401, 'expired'], [403, 'denied']]) {
    const views = []
    let requests = 0
    const session = createAdminSession(async route => {
      requests++
      if (route === 'access') return listingAccess
      if (requests === 2) return customerPage([customer], 'a'.repeat(60))
      throw new AdminApiError(status, status === 403 ? 'ADMIN_ACCESS_DENIED' : 'EXPIRED', 'Access no longer available.')
    }, view => views.push(view))
    await session.connect(context)
    await session.nextCustomers()
    assert.equal(views.at(-1).state, state)
    assert.equal(views.at(-1).access, undefined)
    assert.equal(views.at(-1).collection, undefined)
    const before = requests
    await session.refreshCustomers()
    await session.previousCustomers()
    await session.nextCustomers()
    assert.equal(requests, before)
  }
})

test('customer-page corruption, foreign environments and incomplete pages never become empty results', async () => {
  const { createAdminSession } = await modulePromise
  for (const page of [
    null,
    { ...customerPage([]), environment: 'Production' },
    { environment: 'Stage', customers: [] },
    customerPage([{ ...customer, connectionStatus: 'arbitrary-status' }]),
    customerPage([{ ...customer, workfrontHost: 'attacker.example.com' }]),
    customerPage([{ ...customer, existingSessions: { count: -1, state: 'complete' } }]),
    customerPage([{ ...customer, existingSessions: { count: null, state: 'partial' } }]),
    customerPage([{ ...customer, existingSessions: { count: 0, state: 'unavailable' } }]),
    customerPage([customer, customer]),
    customerPage(Array(26).fill(customer))
  ]) {
    const views = []
    await createAdminSession(async route => route === 'access' ? listingAccess : page,
      view => views.push(view)).connect(context)
    assert.equal(views.at(-1).collection.state, 'error')
    assert.equal(views.at(-1).collection.customers, undefined)
  }
})

test('customer pages preserve partial and unavailable session counts instead of fabricating complete zeros', async () => {
  const { createAdminSession } = await modulePromise
  for (const existingSessions of [{ count: 3, state: 'partial' }, { count: null, state: 'unavailable' }]) {
    const views = []
    await createAdminSession(async route => route === 'access' ? listingAccess : customerPage([{ ...customer, existingSessions }]),
      view => views.push(view)).connect(context)
    assert.equal(views.at(-1).collection.state, 'ready')
    assert.deepEqual(views.at(-1).collection.customers[0].existingSessions, existingSessions)
  }
})

test('customer transport sends only opaque pagination values in query parameters and keeps credentials in headers', async () => {
  const { createAdminApi } = await modulePromise
  const cursor = 'opaque_cursor_123'
  const api = createAdminApi('https://runtime.example/api', async (url, options) => {
    assert.equal(url.pathname, '/api/customers')
    assert.deepEqual([...url.searchParams], [['cursor', cursor]])
    assert.equal(options.headers.Authorization, 'Bearer sensitive-token')
    assert.ok(!url.href.includes('sensitive-token'))
    assert.equal(options.credentials, 'omit')
    return Response.json({ data: customerPage([]) })
  })
  assert.deepEqual(await api('customers', context, undefined, { cursor }), customerPage([]))
})

test('blocked offboarding jobs remain discoverable as customer rows without advertising completion or deletion', async () => {
  const { createAdminSession } = await modulePromise
  const views = []
  const job = {
    jobId: '00000000-0000-4000-8000-000000000001', phase: 'draining_work', status: 'blocked',
    retryAllowed: false, message: 'New activity is blocked. No configuration has been removed.'
  }
  const page = customerPage([{ ...customer, connectionStatus: 'suspended', offboarding: job }])
  await createAdminSession(async route => route === 'access' ? listingAccess : page,
    view => views.push(view)).connect(context)
  assert.equal(views.at(-1).collection.state, 'ready')
  assert.deepEqual(views.at(-1).collection.customers[0].offboarding, job)
  assert.equal(views.at(-1).access.capabilities.offboarding, false)
  for (const patch of [{ status: 'completed' }, { phase: 'purging' }, { retryAllowed: true }, { jobId: 'not-a-job-id' }]) {
    const invalid = customerPage([{ ...customer, offboarding: { ...job, ...patch } }])
    await createAdminSession(async route => route === 'access' ? listingAccess : invalid,
      view => views.push(view)).connect(context)
    assert.equal(views.at(-1).collection.state, 'error')
    assert.equal(views.at(-1).collection.customers, undefined)
  }
})
