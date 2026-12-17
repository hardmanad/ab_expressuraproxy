const { ProxyError } = require('../approval-proxy/validation')

const ID = /^[a-f0-9]{32}$/i

function enabled (config) {
  const customerId = config.deletions?.customerId
  if (customerId === undefined || customerId === '') return false
  if (typeof customerId !== 'string' || !ID.test(customerId)) {
    throw new ProxyError(500, 'CONFIGURATION_ERROR', 'Deletion tracking requires the Workfront customer ID, not the IMS organization ID.')
  }
  return true
}

function validateLookup (input) {
  if (Object.keys(input).some(key => !['operation', 'receipts'].includes(key)) ||
      !Array.isArray(input.receipts) || input.receipts.length < 1 || input.receipts.length > 20 ||
      input.receipts.some(item => !item || typeof item !== 'object' || Array.isArray(item) ||
        Object.keys(item).some(key => !['documentId', 'documentVersionId'].includes(key)) ||
        typeof item.documentId !== 'string' || !ID.test(item.documentId) ||
        typeof item.documentVersionId !== 'string' || !ID.test(item.documentVersionId))) {
    throw new ProxyError(400, 'INVALID_INPUT', 'Deletion lookup requires 1 to 20 document/version ID pairs without additional fields.')
  }
  return input
}

function parseEvents (encoded, config, now = Date.now(), subscription) {
  if (typeof encoded !== 'string' || encoded.length > Math.ceil(1024 * 1024 / 3) * 4) {
    throw new ProxyError(400, 'INVALID_EVENT', 'A raw base64-encoded JSON event body of at most 1 MiB is required.')
  }
  let payload
  try {
    const bytes = Buffer.from(encoded, 'base64')
    if (bytes.length > 1024 * 1024) throw new ProxyError(413, 'REQUEST_TOO_LARGE', 'The webhook payload exceeds 1 MiB.')
    if (bytes.toString('base64') !== encoded) throw new ProxyError(400, 'INVALID_EVENT', 'The raw event body must use canonical base64 encoding.')
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof TypeError)) throw error
    throw new ProxyError(400, 'INVALID_EVENT', 'The webhook body must contain valid UTF-8 JSON.')
  }
  const events = Array.isArray(payload) ? payload : [payload]
  if (events.length < 1 || events.length > 50) throw new ProxyError(400, 'INVALID_EVENT', 'Webhook batches must contain 1 to 50 events.')
  return events.map(event => {
    const state = event?.oldState
    const seconds = event?.eventTime?.epochSecond
    const nano = event?.eventTime?.nano
    if (!event || event.eventType !== 'DELETE' || !state || Array.isArray(state) ||
        !['DOCU', 'DOCV'].includes(state.objCode) || typeof state.ID !== 'string' || !ID.test(state.ID) ||
        typeof event.customerId !== 'string' || event.customerId.toLowerCase() !== config.deletions.customerId.toLowerCase() ||
        (state.customerID != null && (typeof state.customerID !== 'string' ||
          state.customerID.toLowerCase() !== event.customerId.toLowerCase())) ||
        typeof event.subscriptionId !== 'string' || !/^[a-zA-Z0-9-]{1,128}$/.test(event.subscriptionId) ||
        (subscription && (!(subscription.subscriptionIds ?? [subscription.subscriptionId]).includes(event.subscriptionId) || state.objCode !== subscription.type ||
          event.eventVersion !== 'v2' || event.subscriptionVersion !== 'v2')) ||
        (event.eventVersion !== undefined && event.eventVersion !== 'v2') ||
        (event.subscriptionVersion !== undefined && event.subscriptionVersion !== 'v2') ||
        (event.newState != null && (typeof event.newState !== 'object' || Array.isArray(event.newState) || Object.keys(event.newState).length !== 0)) ||
        !Number.isSafeInteger(seconds) || seconds < 1 || seconds > Math.floor(now / 1000) + 300 ||
        !Number.isInteger(nano) || nano < 0 || nano > 999999999) {
      throw new ProxyError(400, 'INVALID_EVENT', 'Only tenant-matched DOCU/DOCV DELETE events with a valid prior state and event time are accepted.')
    }
    return { type: state.objCode, id: state.ID.toLowerCase(), seconds, nano }
  })
}

module.exports = { enabled, validateLookup, parseEvents }
