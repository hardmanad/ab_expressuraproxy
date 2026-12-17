import actions from './config.json'
import { createAdminApi, createAdminSession } from './session'
import { connectShell } from './shell'

const root = document.querySelector('#app')
let disconnect
let session
let generation = 0
let focusAfterLoad

function element (tag, text) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  return node
}

function retryButton () {
  const button = element('button', 'Reconnect to Experience Cloud')
  button.type = 'button'
  button.addEventListener('click', start)
  return button
}

function closeButton () {
  const button = element('button', 'Close administration')
  button.type = 'button'
  button.addEventListener('click', () => { disconnect?.(); session.close() })
  return button
}

function customerButton (label, action, disabled = false) {
  const button = element('button', label)
  button.type = 'button'
  button.disabled = disabled
  button.dataset.action = action
  button.addEventListener('click', () => {
    focusAfterLoad = action
    session[action]()
  })
  return button
}

function render (view) {
  root.replaceChildren(element('h1', 'Publisher customer administration'))
  root.setAttribute('aria-busy', String(view.state === 'loading' || Boolean(view.identifying) ||
    view.collection?.state === 'loading' || view.disabling?.state === 'saving'))
  if (view.state !== 'authorized') {
    focusAfterLoad = undefined
    const message = element('p', view.message || 'Verifying Adobe sign-in and publisher permissions...')
    message.setAttribute('role', ['denied', 'expired', 'error'].includes(view.state) ? 'alert' : 'status')
    root.append(message)
    if (view.canIdentify || view.identifying) {
      const identify = element('button', view.identifying ? 'Verifying Adobe user ID...' : 'Show my verified Adobe user ID')
      identify.type = 'button'
      identify.disabled = Boolean(view.identifying)
      identify.addEventListener('click', () => session.identify())
      root.append(identify)
    }
    if (view.subject) {
      const label = element('label', 'Verified Adobe user ID (IMS sub)')
      const value = element('input')
      value.type = 'text'
      value.readOnly = true
      value.value = view.subject
      label.append(value)
      root.append(label, element('p', 'Copy this exact value into the subject field of PUBLISHER_ADMIN_USERS in your private deployment configuration, then redeploy. Showing this ID does not grant administration access.'))
    }
    if (view.state === 'denied') root.append(closeButton())
    if (['denied', 'expired', 'error'].includes(view.state)) root.append(retryButton())
    return
  }
  const header = element('div')
  header.className = 'toolbar'
  header.append(element('p', `Environment: ${view.access.environment}`))
  header.append(closeButton())
  root.append(header, element('h2', 'Registered customers'))
  const collection = view.collection
  const loading = collection?.state === 'loading'
  const saving = view.disabling?.state === 'saving'
  const busy = loading || saving
  const canDisable = view.access.capabilities?.customerDisabling === true &&
    view.access.permissions.includes('customers:offboard') && collection?.state === 'ready'
  const canEnable = view.access.capabilities?.customerEnabling === true &&
    view.access.permissions.includes('customers:offboard') && collection?.state === 'ready'
  const selectedDisabled = view.selectedCustomer?.connectionStatus === 'suspended'
  const count = collection?.customers?.length ?? 0
  const status = element('p', !collection
    ? 'Customer listing is unavailable in this deployment.'
    : loading ? 'Loading registered connections...'
      : collection.state === 'error' ? collection.message
        : count ? `Page ${collection.page}: ${count} registered connection${count === 1 ? '' : 's'}.`
          : collection.canNext ? 'This page contains no connections. Continue to the next page.'
            : collection.page === 1 ? 'No registered connections in this environment.'
            : 'No further registered connections on this page. Refresh to check for changes.')
  status.setAttribute('role', collection?.state === 'error' ? 'alert' : 'status')
  status.tabIndex = -1
  root.append(status)
  if (collection) {
    const controls = element('div')
    controls.className = 'toolbar'
    controls.append(
      customerButton('Previous page', 'previousCustomers', busy || !collection.canPrevious),
      customerButton('Next page', 'nextCustomers', busy || !collection.canNext),
      customerButton('Refresh customers', 'refreshCustomers', busy),
      customerButton('Disable selected organization', 'reviewDisable', busy || !canDisable || !view.selectedCustomer || selectedDisabled),
      customerButton('Enable selected organization', 'reviewEnable', busy || !canEnable || !selectedDisabled)
    )
    if (collection.state === 'error') controls.append(customerButton('Retry page', 'retryCustomers'))
    root.append(controls)
  }
  if (view.notice) {
    const message = element('p', view.notice.message)
    message.setAttribute('role', view.notice.state === 'error' ? 'alert' : 'status')
    root.append(message)
  }
  if (view.disabling && view.selectedCustomer) {
    const customer = view.selectedCustomer
    const enabling = view.disabling.operation === 'enable'
    const section = element('section')
    section.setAttribute('aria-labelledby', 'disable-heading')
    const heading = element('h2', enabling ? 'Enable organization' : 'Disable organization')
    heading.id = 'disable-heading'
    section.append(heading, element('p', `Environment: ${view.access.environment}; organization: ${customer.imsOrgId}; Workfront customer: ${customer.workfrontCustomerId}; hostname: ${customer.workfrontHost}.`))
    section.append(element('p', enabling
      ? 'Enabling restores normal integration admission using the retained connection. Existing readiness and authorization checks still apply. Organizations undergoing deletion cannot be re-enabled.'
      : 'Disabling blocks normal integration actions for all users, including administrators. Data and event subscriptions remain. Already-started operations may finish. You can re-enable this organization unless deletion or offboarding has started.'))
    if (view.disabling.message) {
      const message = element('p', view.disabling.message)
      message.setAttribute('role', 'alert')
      section.append(message)
    }
    if (saving) {
      const message = element('p', `${enabling ? 'Enabling' : 'Disabling'} organization and verifying its status...`)
      message.setAttribute('role', 'status')
      section.append(message)
    } else {
      const label = element('label', `Type ${customer.workfrontHost} to confirm`)
      const input = element('input')
      input.type = 'text'
      input.autocomplete = 'off'
      input.spellcheck = false
      label.append(input)
      const confirm = element('button', enabling ? 'Confirm enable' : 'Confirm disable')
      confirm.type = 'button'
      confirm.disabled = true
      input.addEventListener('input', () => { confirm.disabled = input.value !== customer.workfrontHost })
      confirm.addEventListener('click', () => enabling ? session.enableCustomer(input.value) : session.disableCustomer(input.value))
      section.append(label, confirm, customerButton('Cancel', 'cancelDisable'))
    }
    root.append(section)
  }
  const table = element('table')
  table.append(element('caption', 'Registered integration connections'))
  const head = element('thead')
  const row = element('tr')
  for (const title of ['Select', 'IMS Organization ID', 'Workfront Customer ID', 'Workfront customer subdomain / hostname', 'Existing sessions', 'Connection status']) {
    const cell = element('th', title)
    cell.scope = 'col'
    row.append(cell)
  }
  head.append(row)
  const body = element('tbody')
  const statuses = {
    active: 'Active',
    pending: 'Incomplete registration',
    suspended: 'Disabled',
    degraded: 'Degraded - ownership claim needs reconciliation'
  }
  for (const customer of collection?.customers ?? []) {
    const row = element('tr')
    const selectCell = element('td')
    const checkbox = element('input')
    checkbox.type = 'checkbox'
    checkbox.disabled = busy || !(customer.connectionStatus === 'suspended' ? canEnable : canDisable) || Boolean(customer.offboarding)
    checkbox.checked = view.selectedCustomer?.tenantId === customer.tenantId &&
      view.selectedCustomer?.connectionId === customer.connectionId
    checkbox.setAttribute('aria-label', `Select ${customer.imsOrgId} at ${customer.workfrontHost} for ${customer.connectionStatus === 'suspended' ? 'enabling' : 'disabling'}`)
    checkbox.addEventListener('change', () => session.selectCustomer(customer.tenantId, customer.connectionId))
    selectCell.append(checkbox)
    const host = element('td')
    host.append(
      element('strong', customer.workfrontHost.split('.my.workfront.')[0]),
      element('br'), element('small', customer.workfrontHost)
    )
    const state = element('td', statuses[customer.connectionStatus])
    if (customer.offboarding) {
      state.replaceChildren(element('strong', 'Offboarding blocked'),
        element('p', customer.offboarding.message), element('small', `Job: ${customer.offboarding.jobId}`))
    }
    const sessions = customer.existingSessions
    const sessionCount = element('td', !sessions || sessions.state === 'unavailable'
      ? 'Unavailable' : `${sessions.count}${sessions.state === 'partial' ? '+' : ''}`)
    sessionCount.title = !sessions || sessions.state === 'unavailable'
      ? 'The existing session count could not be verified. Refresh to retry.'
      : sessions.state === 'partial' ? 'At least this many sessions were found in a bounded scan; additional sessions may exist.'
        : 'Stored, unexpired sessions for this connection; not unique users or current online activity.'
    row.append(selectCell, element('td', customer.imsOrgId),
      element('td', customer.workfrontCustomerId), host, sessionCount, state)
    body.append(row)
  }
  table.append(head, body)
  const scroll = element('div')
  scroll.className = 'table-container'
  scroll.append(table)
  root.append(scroll, element('p', 'Authorized publishers can disable or enable one selected organization after confirmation. Disabling retains integration data; it does not delete the organization. Organizations undergoing deletion or offboarding cannot be re-enabled.'))
  root.append(element('p', 'The list is live, not a point-in-time snapshot. Refresh to include registrations added before your current page. Pending reservations are explicitly marked incomplete.'))
  root.append(element('p', 'Existing sessions counts stored, unexpired sign-ins, not unique users or online activity. A + indicates a partial count; Unavailable means the count could not be verified.'))
  if (focusAfterLoad && collection && !loading) {
    const target = root.querySelector(`button[data-action="${focusAfterLoad}"]:not(:disabled)`) ?? status
    target.focus()
    focusAfterLoad = undefined
  }
}

async function start () {
  const current = ++generation
  disconnect?.()
  session?.close()
  session = createAdminSession(createAdminApi(actions['publisher-admin/api']), render)
  const next = session
  render({ state: 'loading' })
  try {
    const dispose = await connectShell(
      context => { if (current === generation) next.connect(context) },
      error => { if (current === generation) next.fail(error.message) }
    )
    if (current !== generation) dispose()
    else disconnect = dispose
  } catch (error) {
    if (current === generation) next.fail(error.message)
  }
}

window.addEventListener('pagehide', () => { generation++; disconnect?.(); session?.close() })
start()
