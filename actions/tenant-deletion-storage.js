const { createHash, createCipheriv, createDecipheriv, randomBytes, hkdfSync } = require('node:crypto')
const { ProxyError } = require('./approval-proxy/validation')
const { readBody } = require('./approval-proxy/transport')
const { UUID } = require('./workfront-proxy/storage')
const { connectionIsValid, ORGANIZATION, WORKFRONT_HOST } = require('./tenant-registry')

const hash = value => createHash('sha256').update(value).digest('hex')
const DIGEST = /^[a-f0-9]{64}$/
const RETENTION_DAYS = 30
const EXECUTION_DRAIN_MS = 720000
const REMOVAL_WINDOW_MS = 86400000
const PHASES = ['draining_work', 'removing_remote_subscriptions', 'fencing', 'removing_sessions',
  'removing_files', 'removing_database', 'removing_configuration', 'finalizing']
const BLOCKERS = ['SESSION_WRITERS_PENDING', 'SUBSCRIPTION_WRITERS_PENDING', 'SUBSCRIPTION_OPERATION_PENDING',
  'METADATA_WRITERS_PENDING', 'WORK_PENDING', 'CAPABILITIES_OUTSTANDING', 'EXECUTIONS_DRAINING', 'SUBSCRIPTION_OUTCOME_UNKNOWN',
  'CONTINUATION_IN_PROGRESS']
const only = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && Object.keys(value).every(key => fields.includes(key))
const time = value => Number.isSafeInteger(value) && value > 0
const validGrant = value => value === null || (only(value, ['iv', 'tag', 'ciphertext']) &&
  typeof value.iv === 'string' && /^[A-Za-z0-9+/]{16}$/.test(value.iv) &&
  typeof value.tag === 'string' && /^[A-Za-z0-9+/]{22}==$/.test(value.tag) &&
  typeof value.ciphertext === 'string' && value.ciphertext.length <= 16384 &&
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.ciphertext) && value.ciphertext.length > 0)
const validAutomation = value => only(value, ['acceptedAt', 'removeBy', 'grant']) &&
  time(value.acceptedAt) && value.removeBy === value.acceptedAt + REMOVAL_WINDOW_MS && validGrant(value.grant)
const invalid = () => new ProxyError(503, 'TENANT_DELETION_RECORD_INVALID', 'Deletion progress could not be verified. Existing records were kept.')
const unavailable = () => new ProxyError(503, 'TENANT_DELETION_WRITE_UNCONFIRMED',
  'Deletion storage acknowledgement is uncertain. Refresh and reconcile this same job before explicitly continuing.',
  { reconciliationRequired: true })

function validProgress (value) {
  return value === null || (only(value, ['version', 'state', 'digits', 'after', 'scanned', 'revoked']) &&
    value.version === 1 && ['scanning', 'scanned'].includes(value.state) &&
    (value.state === 'scanned' ? value.digits === null : typeof value.digits === 'string' && /^[a-f0-9]{0,63}$/.test(value.digits)) &&
    typeof value.after === 'string' && /^(?:[a-f0-9]{64})?$/.test(value.after) &&
    Number.isSafeInteger(value.scanned) && value.scanned >= 0 &&
    Number.isSafeInteger(value.revoked) && value.revoked >= 0 && value.revoked <= value.scanned)
}

function validRecord (value, environment, organizationId) {
  if (!value || value.version !== 1 || value.environment !== environment ||
      value.organizationId !== organizationId || !ORGANIZATION.test(organizationId) ||
      typeof value.jobId !== 'string' || !UUID.test(value.jobId)) return false
  if (value.phase === 'completed') {
    return only(value, ['version', 'environment', 'organizationId', 'bindingDigest', 'host', 'jobId', 'phase', 'completedAt', 'expiresAt']) &&
      typeof value.bindingDigest === 'string' && DIGEST.test(value.bindingDigest) &&
      typeof value.host === 'string' && WORKFRONT_HOST.test(value.host) &&
      time(value.completedAt) && value.expiresAt === value.completedAt + RETENTION_DAYS * 86400000
  }
  return only(value, ['version', 'environment', 'organizationId', 'connection', 'jobId', 'requestKeyHash',
    'selectionRevision', 'consentedAt', 'phase', 'blockers', 'lease', 'remote', 'sessionErase', 'storage', 'databaseKind',
    ...(Object.hasOwn(value, 'automation') ? ['automation'] : [])]) &&
    (value.automation === undefined || validAutomation(value.automation)) &&
    only(value.connection, ['environment', 'tenantId', 'connectionId', 'organizationId', 'customerId', 'host']) &&
    connectionIsValid(value.connection, organizationId) && value.connection.environment === environment &&
    typeof value.requestKeyHash === 'string' && DIGEST.test(value.requestKeyHash) &&
    typeof value.selectionRevision === 'string' && DIGEST.test(value.selectionRevision) &&
    time(value.consentedAt) && PHASES.includes(value.phase) &&
    Array.isArray(value.blockers) && value.blockers.length <= BLOCKERS.length &&
    new Set(value.blockers).size === value.blockers.length && value.blockers.every(code => BLOCKERS.includes(code)) &&
    (value.lease === null || (only(value.lease, ['id', 'startedAt']) && UUID.test(value.lease.id ?? '') && time(value.lease.startedAt))) &&
    validProgress(value.sessionErase) && [null, 'files', 'database'].includes(value.storage) &&
    Number.isInteger(value.databaseKind) && value.databaseKind >= 0 && value.databaseKind <= 9 &&
    (value.remote === null || (only(value.remote, ['DOCU', 'DOCV']) && ['DOCU', 'DOCV'].every(type =>
      Array.isArray(value.remote[type]) && value.remote[type].length <= 64 &&
      new Set(value.remote[type].map(item => item?.id)).size === value.remote[type].length &&
      value.remote[type].every(item => only(item, ['id', 'state', 'attemptedAt']) &&
        typeof item.id === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(item.id) &&
        ['pending', 'intent', 'removed'].includes(item.state) &&
        (item.attemptedAt === null || time(item.attemptedAt)))))) &&
    (value.remote === null || new Set([...value.remote.DOCU, ...value.remote.DOCV].map(item => item.id)).size ===
      value.remote.DOCU.length + value.remote.DOCV.length)
}

function deletionKey (key) {
  if (typeof key !== 'string' || !/^[a-f0-9]{64}$/i.test(key)) {
    throw new ProxyError(503, 'TENANT_DELETION_KEY_REQUIRED', 'Background removal requires the configured token encryption key.')
  }
  return Buffer.from(hkdfSync('sha256', Buffer.from(key, 'hex'), Buffer.alloc(0), 'tenant-deletion-grant/v1', 32))
}

function grantBinding (record) {
  return Buffer.from(JSON.stringify(['tenant-deletion-grant',
    ...['environment', 'organizationId', 'tenantId', 'connectionId', 'customerId', 'host'].map(key => record.connection[key]), record.jobId,
    record.automation.acceptedAt, record.automation.removeBy]))
}

function sealDeletionGrant (record, sessionId, key) {
  if (typeof sessionId !== 'string' || !/^[^\s\u0000-\u001f\u007f]{1,8185}$/.test(sessionId)) {
    throw new ProxyError(503, 'TENANT_DELETION_AUTHORIZATION_REQUIRED', 'Verified cleanup authorization is unavailable.')
  }
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', deletionKey(key), iv)
  cipher.setAAD(grantBinding(record))
  const ciphertext = Buffer.concat([cipher.update(sessionId, 'utf8'), cipher.final()])
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') }
}

function openDeletionGrant (record, key, now) {
  if (!record.automation?.grant || record.automation.removeBy <= now) {
    throw new ProxyError(503, 'TENANT_DELETION_AUTHORIZATION_EXPIRED', 'Background cleanup authorization is unavailable; publisher recovery is required.')
  }
  const derived = deletionKey(key)
  try {
    const { iv, tag, ciphertext } = record.automation.grant
    const decipher = createDecipheriv('aes-256-gcm', derived, Buffer.from(iv, 'base64'))
    decipher.setAAD(grantBinding(record))
    decipher.setAuthTag(Buffer.from(tag, 'base64'))
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]).toString('utf8')
  } catch {
    throw new ProxyError(503, 'TENANT_DELETION_GRANT_INVALID', 'Background cleanup authorization could not be verified; publisher recovery is required.')
  }
}

function receiptBinding (environment, binding) {
  return hash(JSON.stringify([environment, binding.organizationId, binding.customerId, binding.host]))
}

class DeletionStore {
  constructor (registry) {
    this.registry = registry
    this.prefix = `tenant-deletions/v1/${registry.environment}/`
  }

  key (organizationId) {
    if (!ORGANIZATION.test(organizationId ?? '')) throw invalid()
    return `${this.prefix}records/${hash(organizationId).split('').join('/')}.json`
  }

  async read (organizationId) {
    const response = await this.registry.request(this.key(organizationId), 'r', { headers: { 'Cache-Control': 'no-cache' } })
    if (response.status === 404) { await response.body?.cancel(); return null }
    if (response.status !== 200 || !response.headers.get('etag')) { await response.body?.cancel(); throw invalid() }
    let data
    try { data = JSON.parse(await readBody(response, 65536)) } catch { throw invalid() }
    if (!validRecord(data, this.registry.environment, organizationId)) throw invalid()
    return { data, etag: response.headers.get('etag') }
  }

  async save (data, etag) {
    if (!validRecord(data, this.registry.environment, data.organizationId)) throw invalid()
    const body = JSON.stringify(data)
    if (Buffer.byteLength(body) > 65536) throw invalid()
    const response = await this.registry.request(this.key(data.organizationId), 'w', {
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'x-ms-blob-type': 'BlockBlob',
        ...(etag ? { 'If-Match': etag } : { 'If-None-Match': '*' }) }, body
    })
    await response.body?.cancel()
    if ([409, 412].includes(response.status)) throw new ProxyError(409, 'OFFBOARDING_SELECTION_CHANGED', 'Deletion progress changed. Refresh this exact job before continuing.')
    if (response.status !== 201 || !response.headers.get('etag')) throw unavailable()
    return { data, etag: response.headers.get('etag') }
  }
}

async function eraseFile (transport, key, etag) {
  if (!etag) {
    const current = await transport.request(key, 'r', { method: 'HEAD', headers: { 'Cache-Control': 'no-cache' } })
    await current.body?.cancel()
    if (current.status === 404) return
    if (current.status !== 200 || !current.headers.get('etag')) throw unavailable()
    etag = current.headers.get('etag')
  }
  const response = await transport.request(key, 'd', { method: 'DELETE', headers: { 'If-Match': etag } })
  await response.body?.cancel()
  if (![202, 204, 404].includes(response.status)) throw unavailable()
  const verified = await transport.request(key, 'r', { method: 'HEAD', headers: { 'Cache-Control': 'no-cache' } })
  await verified.body?.cancel()
  if (verified.status !== 404) throw unavailable()
}

module.exports = {
  DeletionStore, eraseFile, validRecord, validProgress, receiptBinding, hash,
  RETENTION_DAYS, EXECUTION_DRAIN_MS, REMOVAL_WINDOW_MS, deletionKey, sealDeletionGrant, openDeletionGrant, unavailable
}
