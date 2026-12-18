export class AdminApiError extends Error {
  constructor (status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

function responseFormatError (response) {
  const status = response.ok ? 502 : response.status
  if ([502, 503, 504].includes(response.status)) {
    return new AdminApiError(status, 'ADMIN_GATEWAY_UNAVAILABLE',
      `Adobe's delivery gateway returned HTTP ${response.status} instead of an administration API response. Reconnect cannot repair a gateway failure. Try again later; if it persists, check the deployed Runtime route and Adobe service health.`)
  }
  if (response.status === 401 || response.status === 403) {
    return new AdminApiError(status, 'ADMIN_PLATFORM_AUTH_REJECTED',
      `Adobe rejected the request with HTTP ${response.status} before returning an administration API response. Verify your Adobe sign-in and workspace access.`)
  }
  return new AdminApiError(status, 'ADMIN_RESPONSE_INVALID',
    `Publisher administration returned an unexpected response (HTTP ${response.status}); JSON was required. Check the deployed API route.`)
}

export function createAdminApi (endpoint, fetch = globalThis.fetch) {
  return async (route, context, signal, query = {}, payload) => {
    if (!endpoint) throw new AdminApiError(503, 'ADMIN_ENDPOINT_MISSING', 'The publisher administration endpoint is not configured.')
    const url = new URL(endpoint)
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw new AdminApiError(503, 'ADMIN_ENDPOINT_INVALID', 'The publisher administration endpoint is invalid.')
    }
    url.pathname = url.pathname.replace(/\/?$/, '/') + route
    url.search = new URLSearchParams(query).toString()
    const timeout = AbortSignal.timeout(['customers', 'customers/disable', 'customers/enable'].includes(route) ? 35000 : 10000)
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${context.imsToken}`, 'x-gw-ims-org-id': context.imsOrg,
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(payload === undefined ? {} : { method: 'POST', body: JSON.stringify(payload) }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      cache: 'no-store', credentials: 'omit', redirect: 'error'
    })
    if (!/^application\/(?:json|[a-z0-9.+-]+\+json)(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel()
      throw responseFormatError(response)
    }
    let body
    try {
      body = await response.json()
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      throw responseFormatError(response)
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw responseFormatError(response)
    if (!response.ok) {
      throw new AdminApiError(response.status, body.error?.code || 'ADMIN_REQUEST_FAILED',
        body.error?.message || 'Publisher administration rejected the request.')
    }
    if (!body.data || typeof body.data !== 'object') {
      throw new AdminApiError(502, 'ADMIN_RESPONSE_INVALID', 'Publisher administration returned an invalid response.')
    }
    return body.data
  }
}

function validOffboarding (job) {
  return job === null || (job && typeof job === 'object' && !Array.isArray(job) &&
    typeof job.jobId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(job.jobId) &&
    job.status === 'blocked' && job.phase === 'draining_work' && job.retryAllowed === false &&
    typeof job.message === 'string' && job.message.length > 0 && job.message.length <= 2048)
}

const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value
function validDeletion (job, offboarding) {
  if (job === undefined || job === null) return true
  if (!job || typeof job !== 'object' || Array.isArray(job) || !offboarding ||
      job.jobId !== offboarding.jobId || !['running', 'blocked', 'complete'].includes(job.status) ||
      !['draining_work', 'removing_remote_subscriptions', 'fencing', 'removing_sessions', 'removing_files',
        'removing_database', 'removing_configuration', 'finalizing', 'completed'].includes(job.phase) ||
      (job.status === 'complete') !== (job.phase === 'completed') ||
      typeof job.message !== 'string' || !job.message.length || job.message.length > 2048 ||
      typeof job.retryAllowed !== 'boolean' || typeof job.overdue !== 'boolean' ||
      !(job.resumeAfter === null || validTime(job.resumeAfter)) ||
      !Array.isArray(job.blockers) || job.blockers.length > 9 || new Set(job.blockers).size !== job.blockers.length ||
      job.blockers.some(code => !['SESSION_WRITERS_PENDING', 'SUBSCRIPTION_WRITERS_PENDING',
        'SUBSCRIPTION_OPERATION_PENDING', 'METADATA_WRITERS_PENDING', 'WORK_PENDING',
        'CAPABILITIES_OUTSTANDING', 'EXECUTIONS_DRAINING', 'SUBSCRIPTION_OUTCOME_UNKNOWN',
        'CONTINUATION_IN_PROGRESS'].includes(code))) return false
  if (Object.keys(job).some(key => !['jobId', 'status', 'phase', 'message', 'retryAllowed', 'blockers',
    'automatic', 'removeBy', 'resumeAfter', 'overdue'].includes(key))) return false
  if (job.automatic === undefined ? job.removeBy !== undefined || job.overdue : job.automatic !== true || !validTime(job.removeBy)) return false
  return job.status !== 'complete' || (!job.blockers.length && !job.retryAllowed && job.resumeAfter === null && !job.overdue)
}

function validExistingSessions (value) {
  return value === undefined || (value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 2 && ['complete', 'partial', 'unavailable'].includes(value.state) &&
    (value.state === 'unavailable' ? value.count === null : Number.isSafeInteger(value.count) && value.count >= 0))
}

export function createAdminSession (api, render) {
  let context
  let controller
  let generation = 0
  let closed = false
  let started = false
  let canIdentify = false
  let deniedMessage
  let authorizedAccess
  let cursorHistory = []
  let pageIndex = 0
  let pageCursor
  let nextCursor
  let customerCollection
  let selectedCustomer
  let disabling
  let notice
  const clear = () => {
    generation++
    controller?.abort()
    controller = undefined
    canIdentify = false
  }
  function resetCustomers () {
    authorizedAccess = undefined
    cursorHistory = []
    pageCursor = undefined
    nextCursor = undefined
    pageIndex = 0
    customerCollection = undefined
    selectedCustomer = undefined
    disabling = undefined
    notice = undefined
  }
  function canChange (operation = 'disable') {
    return !closed && authorizedAccess?.capabilities?.[operation === 'enable' ? 'customerEnabling' : 'customerDisabling'] === true &&
      authorizedAccess.permissions.includes('customers:offboard') && customerCollection?.state === 'ready'
  }
  function showCustomers (collection = customerCollection) {
    customerCollection = collection
    render({ state: 'authorized', access: authorizedAccess, collection, selectedCustomer, disabling, notice })
  }
  function accessFailure (error) {
    resetCustomers()
    const state = error.status === 401 ? 'expired' : error.status === 403 ? 'denied' : 'error'
    canIdentify = error instanceof AdminApiError && error.code === 'ADMIN_ACCESS_DENIED'
    if (!canIdentify) context = undefined
    deniedMessage = error instanceof AdminApiError ? error.message : 'The access service could not be reached. Retry before continuing.'
    render({ state, canIdentify, message: deniedMessage })
  }
  async function loadCustomers (cursor, index) {
    if (closed || !context || authorizedAccess?.capabilities?.customerListing !== true || disabling?.state === 'saving') return
    clear()
    selectedCustomer = undefined
    disabling = undefined
    controller = new AbortController()
    const current = generation
    const access = authorizedAccess
    pageIndex = index
    pageCursor = cursor
    nextCursor = undefined
    const collection = { page: index + 1, canPrevious: index > 0 }
    showCustomers({ ...collection, state: 'loading' })
    try {
      const data = await api('customers', context, controller.signal, cursor ? { cursor } : {})
      if (current !== generation) return
      if (!data || typeof data !== 'object' || data.environment !== access.environment || !Array.isArray(data.customers) || data.customers.length > 25 ||
          (data.nextCursor !== null && (typeof data.nextCursor !== 'string' || !/^[A-Za-z0-9_-]{40,12000}$/.test(data.nextCursor))) ||
          data.customers.some(row => !row || !['pending', 'active', 'suspended', 'degraded'].includes(row.connectionStatus) ||
            typeof row.tenantId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(row.tenantId) ||
            typeof row.connectionId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(row.connectionId) ||
            typeof row.imsOrgId !== 'string' || !/^[a-fA-F0-9]{24}@AdobeOrg$/.test(row.imsOrgId) ||
            !validExistingSessions(row.existingSessions) || !validOffboarding(row.offboarding) || !validDeletion(row.deletion, row.offboarding) ||
            (row.deletion && row.connectionStatus !== 'suspended') ||
            typeof row.workfrontCustomerId !== 'string' || !/^[a-f0-9]{32}$/.test(row.workfrontCustomerId) ||
            typeof row.workfrontHost !== 'string' ||
            !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.my\.workfront\.(?:adobe\.com|com)$/.test(row.workfrontHost) ||
            typeof row.revision !== 'string' || !/^[a-f0-9]{64}$/.test(row.revision)) ||
          new Set(data.customers.map(row => `${row.tenantId}/${row.connectionId}`)).size !== data.customers.length) {
        throw new AdminApiError(502, 'ADMIN_RESPONSE_INVALID', 'The customer service returned an invalid page. Refresh or retry; no customer configuration was changed.')
      }
      cursorHistory = cursorHistory.slice(0, index)
      cursorHistory[index] = cursor
      nextCursor = data.nextCursor
      showCustomers({ ...collection, state: 'ready', customers: data.customers, canNext: nextCursor !== null })
    } catch (error) {
      if (current !== generation) return
      if (error.status === 401 || error.status === 403) {
        accessFailure(error)
        return
      }
      showCustomers({
        ...collection, state: 'error',
        message: error instanceof AdminApiError ? error.message : 'The customer service could not be reached. Retry this page or refresh the list.'
      })
    }
  }
  async function connect (next) {
    clear()
    resetCustomers()
    context = undefined
    if (closed) return
    started = true
    if (typeof next?.imsOrg !== 'string' || typeof next?.imsToken !== 'string' || !next.imsOrg || !next.imsToken) {
      render({ state: 'expired', message: 'Adobe sign-in is required. Sign in again through Experience Cloud.' })
      return
    }
    context = { imsOrg: next.imsOrg, imsToken: next.imsToken }
    controller = new AbortController()
    const current = generation
    render({ state: 'loading' })
    try {
      const access = await api('access', context, controller.signal)
      if (current !== generation) return
      if (access.authenticated !== true || access.authorized !== true || access.orgId !== context.imsOrg ||
          typeof access.environment !== 'string' || !Array.isArray(access.permissions) ||
          !access.permissions.includes('customers:read')) {
        throw new AdminApiError(403, 'ADMIN_ACCESS_DENIED', 'Publisher access could not be confirmed.')
      }
      authorizedAccess = access
      render({ state: 'authorized', access })
      if (access.capabilities?.customerListing === true) await loadCustomers(undefined, 0)
    } catch (error) {
      if (current !== generation) return
      accessFailure(error)
    }
  }
  async function changeCustomer (operation, hostname) {
    if (!canChange(operation) || !selectedCustomer || disabling?.state !== 'review' || disabling.operation !== operation ||
        (selectedCustomer.offboarding || selectedCustomer.deletion) || (selectedCustomer.connectionStatus === 'suspended') !== (operation === 'enable')) return
    if (hostname !== selectedCustomer.workfrontHost) {
      disabling = { state: 'review', operation, message: `Enter the exact Workfront hostname to confirm ${operation === 'enable' ? 'enabling' : 'disabling'} this organization.` }
      showCustomers()
      return
    }
    const target = selectedCustomer
    clear()
    controller = new AbortController()
    const current = generation
    disabling = { state: 'saving', operation }
    showCustomers()
    try {
      const data = await api(`customers/${operation}`, context, controller.signal, {}, {
        imsOrgId: target.imsOrgId, tenantId: target.tenantId, connectionId: target.connectionId, revision: target.revision
      })
      if (current !== generation) return
      if (data.imsOrgId !== target.imsOrgId || data.tenantId !== target.tenantId || data.connectionId !== target.connectionId ||
          data.connectionStatus !== (operation === 'enable' ? 'active' : 'suspended') ||
          typeof data.revision !== 'string' || !/^[a-f0-9]{64}$/.test(data.revision)) {
        throw new AdminApiError(502, 'ADMIN_RESPONSE_INVALID', `The ${operation} result could not be verified.`)
      }
      notice = { state: 'success', message: operation === 'enable'
        ? `Organization ${target.imsOrgId} is enabled. Normal integration access can resume, subject to existing readiness checks.`
        : `Organization ${target.imsOrgId} is disabled. Integration data and event subscriptions were retained.` }
    } catch (error) {
      if (current !== generation) return
      if (error.status === 401 || error.status === 403) {
        accessFailure(error)
        return
      }
      notice = { state: 'error', message: `${error instanceof AdminApiError ? error.message : `The ${operation} request could not be confirmed.`} Refresh and verify the organization status before attempting another change.` }
    }
    disabling = undefined
    await loadCustomers(pageCursor, pageIndex)
  }
  return {
    connect,
    updateContext (next) {
      if (closed) return
      if (!started) return connect(next)
      if (!context) return
      if (typeof next?.imsOrg === 'string' && typeof next?.imsToken === 'string' &&
          next.imsOrg === context.imsOrg && next.imsToken) {
        context = { imsOrg: next.imsOrg, imsToken: next.imsToken }
        return
      }
      clear()
      resetCustomers()
      context = undefined
      render({ state: 'expired', message: 'Adobe sign-in or organization changed. Reconnect to Experience Cloud to continue.' })
    },
    refreshCustomers: () => loadCustomers(undefined, 0),
    retryCustomers: () => loadCustomers(pageCursor, pageIndex),
    nextCustomers: () => nextCursor ? loadCustomers(nextCursor, pageIndex + 1) : undefined,
    previousCustomers: () => pageIndex > 0 ? loadCustomers(cursorHistory[pageIndex - 1], pageIndex - 1) : undefined,
    selectCustomer (tenantId, connectionId) {
      if ((!canChange() && !canChange('enable')) || disabling?.state === 'saving') return
      const customer = customerCollection.customers.find(row => row.tenantId === tenantId && row.connectionId === connectionId)
      if (!customer || customer.offboarding || customer.deletion || !canChange(customer.connectionStatus === 'suspended' ? 'enable' : 'disable')) return
      selectedCustomer = selectedCustomer === customer ? undefined : customer
      disabling = undefined
      notice = undefined
      showCustomers()
    },
    reviewDisable () {
      if (!canChange() || !selectedCustomer || selectedCustomer.connectionStatus === 'suspended' ||
          selectedCustomer.offboarding || disabling?.state === 'saving') return
      disabling = { state: 'review', operation: 'disable' }
      showCustomers()
    },
    reviewEnable () {
      if (!canChange('enable') || !selectedCustomer || selectedCustomer.connectionStatus !== 'suspended' ||
          selectedCustomer.offboarding || disabling?.state === 'saving') return
      disabling = { state: 'review', operation: 'enable' }
      showCustomers()
    },
    cancelDisable () {
      if (disabling?.state !== 'review') return
      disabling = undefined
      showCustomers()
    },
    disableCustomer: hostname => changeCustomer('disable', hostname),
    enableCustomer: hostname => changeCustomer('enable', hostname),
    async identify () {
      if (closed || !context || !canIdentify) return
      clear()
      controller = new AbortController()
      const current = generation
      render({ state: 'denied', message: deniedMessage, identifying: true })
      try {
        const identity = await api('identity', context, controller.signal)
        if (current !== generation) return
        if (identity.orgId !== context.imsOrg || typeof identity.subject !== 'string' ||
            !/^[^\s\u0000-\u001f\u007f]{1,256}$/.test(identity.subject)) {
          throw new AdminApiError(502, 'ADMIN_RESPONSE_INVALID', 'Adobe identity could not be confirmed.')
        }
        render({ state: 'denied', message: deniedMessage, subject: identity.subject })
      } catch (error) {
        if (current !== generation) return
        context = undefined
        render({
          state: error.status === 401 ? 'expired' : error.status === 403 ? 'denied' : 'error',
          message: error instanceof AdminApiError ? error.message : 'Adobe identity verification could not be reached. Reconnect and try again.'
        })
      }
    },
    fail (message) {
      closed = true
      clear()
      resetCustomers()
      context = undefined
      render({ state: 'error', message })
    },
    close () {
      closed = true
      clear()
      resetCustomers()
      context = undefined
      render({ state: 'closed', message: 'Administration is closed. Reopen this application through Experience Cloud to continue.' })
    }
  }
}
