const assert = require('node:assert/strict')
const { test } = require('node:test')
const { pathToFileURL } = require('node:url')
const path = require('node:path')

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

const disablingAccess = { ...listingAccess, permissions: ['customers:read', 'customers:offboard'],
  capabilities: { ...listingAccess.capabilities, customerDisabling: true } }
const enablingAccess = { ...disablingAccess, capabilities: { ...disablingAccess.capabilities, customerEnabling: true } }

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
