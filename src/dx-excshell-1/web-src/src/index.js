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

function icon (name) {
  const paths = {
    refresh: 'M15.5 6A6 6 0 1 0 16 11M15.5 2v4h-4',
    previous: 'm11 4-5 5 5 5',
    next: 'm7 4 5 5-5 5'
  }
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 18 18')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', paths[name])
  svg.append(path)
  return svg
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

function customerButton (label, action, disabled = false, iconName) {
  const button = element('button', label)
  button.type = 'button'
  button.disabled = disabled
  button.dataset.action = action
  if (iconName) {
    button.prepend(icon(iconName))
    button.setAttribute('aria-label', label)
    button.title = label
    if (iconName !== 'refresh') {
      button.replaceChildren(icon(iconName))
      button.className = 'icon-button'
    }
  }
  button.addEventListener('click', () => {
    focusAfterLoad = action
    session[action]()
  })
  return button
}

function render (view) {
  const header = element('header')
  header.className = 'page-header'
  const introduction = element('div')
  const eyebrow = element('p', 'Express URA Tenants')
  eyebrow.className = 'eyebrow'
  introduction.append(eyebrow, element('h1', 'Organization Administration'),
    element('p', 'Manage organization access to the Express URA Add-on.'))
  header.append(introduction)
  root.replaceChildren(header)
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
  const headerActions = element('div')
  headerActions.className = 'header-actions'
  const environment = element('span', `Environment: ${view.access.environment}`)
  environment.className = 'environment-badge'
  headerActions.append(environment, closeButton())
  header.append(headerActions)
  const card = element('section')
  card.className = 'customers-card'
  card.setAttribute('aria-labelledby', 'customers-heading')
  const cardHeader = element('div')
  cardHeader.className = 'card-header'
  const cardTitle = element('div')
  const heading = element('h2', 'Registered customers')
  heading.id = 'customers-heading'
  cardTitle.append(heading, element('p', 'Organizations connected to this environment.'))
  cardHeader.append(cardTitle)
  card.append(cardHeader)
  root.append(card)
  const collection = view.collection
  const loading = collection?.state === 'loading'
  const saving = view.disabling?.state === 'saving'
  const busy = loading || saving
  const canDisable = view.access.capabilities?.customerDisabling === true &&
    view.access.permissions.includes('customers:offboard') && collection?.state === 'ready'
  const canEnable = view.access.capabilities?.customerEnabling === true &&
    view.access.permissions.includes('customers:offboard') && collection?.state === 'ready'
  const selectedDisabled = view.selectedCustomer?.connectionStatus === 'suspended'
  const selectable = Boolean(view.selectedCustomer && !view.selectedCustomer.offboarding && !view.selectedCustomer.deletion)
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
  status.className = 'collection-status'
  if (collection) {
    cardHeader.append(customerButton('Refresh customers', 'refreshCustomers', busy, 'refresh'))
    const controls = element('div')
    controls.className = `selection-toolbar${selectable ? ' has-selection' : ''}`
    const selection = element('p', selectable
      ? '1 organization selected' : 'Select an organization to manage access')
    selection.setAttribute('role', 'status')
    const actions = element('div')
    actions.className = 'selection-actions'
    const enable = customerButton('Enable', 'reviewEnable', busy || !canEnable || !selectable || !selectedDisabled)
    const disable = customerButton('Disable', 'reviewDisable', busy || !canDisable || !selectable || selectedDisabled)
    enable.setAttribute('aria-label', 'Enable selected organization')
    disable.setAttribute('aria-label', 'Disable selected organization')
    enable.title = 'Enable a selected disabled organization'
    disable.title = 'Disable a selected organization that is not already disabled'
    actions.append(enable, disable)
    controls.append(selection, actions)
    card.append(controls)
  }
  if (view.notice) {
    const message = element('p', view.notice.message)
    message.className = `notice notice-${view.notice.state}`
    message.setAttribute('role', view.notice.state === 'error' ? 'alert' : 'status')
    card.append(message)
  }
  if (view.disabling && view.selectedCustomer) {
    const customer = view.selectedCustomer
    const enabling = view.disabling.operation === 'enable'
    const section = element('section')
    section.className = 'confirmation-panel'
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
      input.id = 'confirmation-host'
      label.append(input)
      const confirm = element('button', enabling ? 'Confirm enable' : 'Confirm disable')
      confirm.type = 'button'
      confirm.className = enabling ? 'primary-button' : 'danger-button'
      confirm.disabled = true
      input.addEventListener('input', () => { confirm.disabled = input.value !== customer.workfrontHost })
      confirm.addEventListener('click', () => enabling ? session.enableCustomer(input.value) : session.disableCustomer(input.value))
      const actions = element('div')
      actions.className = 'confirmation-actions'
      actions.append(customerButton('Cancel', 'cancelDisable'), confirm)
      section.append(label, actions)
    }
    card.append(section)
  }
  const table = element('table')
  const caption = element('caption', 'Registered integration connections')
  caption.className = 'visually-hidden'
  table.append(caption)
  const head = element('thead')
  const row = element('tr')
  for (const title of ['Select', 'Workfront organization', 'IMS Organization ID', 'Workfront Customer ID', 'Existing sessions', 'Status']) {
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
    checkbox.disabled = busy || !(customer.connectionStatus === 'suspended' ? canEnable : canDisable) || Boolean(customer.offboarding || customer.deletion)
    checkbox.checked = view.selectedCustomer?.tenantId === customer.tenantId &&
      view.selectedCustomer?.connectionId === customer.connectionId
    row.className = checkbox.checked ? 'is-selected' : ''
    checkbox.setAttribute('aria-label', `Select ${customer.imsOrgId} at ${customer.workfrontHost} for ${customer.connectionStatus === 'suspended' ? 'enabling' : 'disabling'}`)
    checkbox.dataset.connection = customer.connectionId
    checkbox.addEventListener('change', () => {
      session.selectCustomer(customer.tenantId, customer.connectionId)
      root.querySelector(`input[data-connection="${customer.connectionId}"]`)?.focus()
    })
    selectCell.append(checkbox)
    const host = element('td')
    host.append(
      element('strong', customer.workfrontHost.split('.my.workfront.')[0]),
      element('small', customer.workfrontHost)
    )
    host.className = 'customer-host'
    const state = element('td')
    const badge = element('span', statuses[customer.connectionStatus])
    badge.className = `status-badge status-${customer.connectionStatus}`
    state.append(badge)
    if (customer.deletion) {
      const job = customer.deletion
      const title = job.status === 'complete' ? 'Cleanup complete'
        : job.overdue ? 'Cleanup overdue - publisher attention required'
          : !job.automatic ? 'Deletion confirmed - awaiting background setup'
            : job.resumeAfter ? 'Background cleanup - safety wait'
              : job.blockers.some(code => !['EXECUTIONS_DRAINING', 'CONTINUATION_IN_PROGRESS'].includes(code))
                ? 'Background cleanup - waiting for existing work' : 'Background cleanup scheduled'
      state.className = 'cleanup-status'
      state.replaceChildren(element('strong', title), element('p', job.message))
      const phases = {
        draining_work: 'Draining existing work', removing_remote_subscriptions: 'Removing managed event subscriptions',
        fencing: 'Waiting for final erasure safety window', removing_sessions: 'Removing stored sign-ins',
        removing_files: 'Removing temporary export files', removing_database: 'Removing integration tracking',
        removing_configuration: 'Removing add-on configuration', finalizing: 'Finalizing removal', completed: 'Completed'
      }
      state.append(element('p', `Stage: ${phases[job.phase]}`))
      if (job.resumeAfter) state.append(element('p', `Earliest automatic continuation: ${new Date(job.resumeAfter).toLocaleString()}.`))
      if (job.removeBy) state.append(element('p', `Data removal target: ${new Date(job.removeBy).toLocaleString()}.`))
      if (job.blockers.length) {
        const reasons = {
          SESSION_WRITERS_PENDING: 'Existing sign-in writes are pending.',
          SUBSCRIPTION_WRITERS_PENDING: 'Existing subscription writes are pending.',
          SUBSCRIPTION_OPERATION_PENDING: 'A subscription operation is pending.',
          METADATA_WRITERS_PENDING: 'Metadata writes require completion or publisher reconciliation.',
          WORK_PENDING: 'Upload, attachment, approval or version work is outstanding or uncertain.',
          CAPABILITIES_OUTSTANDING: 'Issued upload permissions have not expired.',
          EXECUTIONS_DRAINING: job.resumeAfter ? 'Earlier executions must finish their safety window.' : 'Execution safety window ended; awaiting the next worker run.',
          SUBSCRIPTION_OUTCOME_UNKNOWN: 'A subscription removal outcome must be reconciled before retry.',
          CONTINUATION_IN_PROGRESS: 'A cleanup execution is active or its acknowledgement is uncertain.'
        }
        const blockers = element('ul')
        for (const code of job.blockers) blockers.append(element('li', reasons[code]))
        state.append(blockers)
      }
      state.append(element('small', `Job: ${job.jobId}`))
      if (job.overdue) state.append(element('p', 'Check tenant-deletion-worker logs for this job. Do not request customer confirmation again or re-enable this connection.'))
    } else if (customer.offboarding) {
      state.className = 'cleanup-status'
      state.replaceChildren(element('strong', 'Offboarding started - awaiting customer confirmation'),
        element('p', 'The organization is disabled. A Workfront system administrator must confirm removal in the Express add-on before data cleanup is authorized.'),
        element('small', `Job: ${customer.offboarding.jobId}`))
    }
    const sessions = customer.existingSessions
    const sessionCount = element('td', !sessions || sessions.state === 'unavailable'
      ? 'Unavailable' : `${sessions.count}${sessions.state === 'partial' ? '+' : ''}`)
    sessionCount.className = 'session-count'
    sessionCount.title = !sessions || sessions.state === 'unavailable'
      ? 'The existing session count could not be verified. Refresh to retry.'
      : sessions.state === 'partial' ? 'At least this many sessions were found in a bounded scan; additional sessions may exist.'
        : 'Stored, unexpired sessions for this connection; not unique users or current online activity.'
    const organizationId = element('td', customer.imsOrgId)
    const customerId = element('td', customer.workfrontCustomerId)
    organizationId.className = customerId.className = 'identifier'
    row.append(selectCell, host, organizationId, customerId, sessionCount, state)
    body.append(row)
  }
  if (!count) {
    const row = element('tr')
    const cell = element('td', loading ? 'Loading connections...' : collection?.state === 'error'
      ? 'Connections could not be loaded.' : 'No connections to display.')
    cell.colSpan = 6
    cell.className = 'empty-state'
    row.append(cell)
    body.append(row)
  }
  table.append(head, body)
  const scroll = element('div')
  scroll.className = 'table-container'
  scroll.tabIndex = 0
  scroll.setAttribute('role', 'region')
  scroll.setAttribute('aria-label', 'Registered integration connections')
  scroll.append(table)
  const footer = element('footer')
  footer.className = 'table-footer'
  footer.append(status)
  if (collection) {
    const pagination = element('nav')
    pagination.className = 'pagination'
    pagination.setAttribute('aria-label', 'Customer list pagination')
    pagination.append(
      customerButton('Previous page', 'previousCustomers', busy || !collection.canPrevious, 'previous'),
      element('span', `Page ${collection.page}`),
      customerButton('Next page', 'nextCustomers', busy || !collection.canNext, 'next')
    )
    if (collection.state === 'error') footer.append(customerButton('Retry page', 'retryCustomers', busy))
    footer.append(pagination)
  }
  card.append(scroll, footer)
  const help = element('details')
  help.className = 'list-help'
  help.append(element('summary', 'About organization access and session counts'),
    element('p', 'Authorized publishers can disable or enable one selected organization after confirmation. Disabling retains integration data; it does not delete the organization. Organizations undergoing deletion or offboarding cannot be re-enabled.'),
    element('p', 'The list does not refresh automatically. Use Refresh to load current registrations, session counts and cleanup progress. Pending reservations are explicitly marked incomplete.'),
    element('p', 'Customer administrators confirm deletion once in Express. Access closes immediately; the server handles cleanup and safety waits without further sign-ins, even while the list is not refreshed.'),
    element('p', 'Deleted connections disappear after cleanup. A later registration is a new connection, not a restored old account. The 30-day completion receipt is not a registered customer row.'),
    element('p', 'Existing sessions counts stored, unexpired sign-ins, not unique users or online activity. A + indicates a partial count; Unavailable means the count could not be verified.'))
  root.append(help)
  if (focusAfterLoad && collection && !loading) {
    const target = (view.disabling?.state === 'review' && ['reviewEnable', 'reviewDisable'].includes(focusAfterLoad)
      ? root.querySelector('#confirmation-host') : root.querySelector(`button[data-action="${focusAfterLoad}"]:not(:disabled)`)) ?? status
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
      context => { if (current === generation) next.updateContext(context) },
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
