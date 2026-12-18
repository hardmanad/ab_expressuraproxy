const { createCipheriv, createDecipheriv, hkdfSync, randomBytes } = require('node:crypto')
const { Readable } = require('node:stream')
const { ProxyError } = require('../approval-proxy/validation')
const { readBody } = require('../approval-proxy/transport')
const { TenantRegistry, createTenantRegistry, connectionRevision } = require('../tenant-registry')
const { offboardingSummary } = require('../tenant-offboarding')
const { DeletionStore, receiptBinding } = require('../tenant-deletion-storage')
const { deletionSummary, deletionWaitUntil } = require('../tenant-deletion')
const { SessionStore, validTenantSession } = require('../oauth-session/storage')

const PAGE_SIZE = 25
const MAX_PAGE_SIZE = 50
const CURSOR_TTL = 15 * 60 * 1000
const invalidCursor = () => new ProxyError(400, 'INVALID_CUSTOMER_CURSOR', 'This customer page is invalid or expired. Refresh the customer list.')
const unavailable = () => new ProxyError(503, 'CUSTOMER_LIST_UNAVAILABLE', 'The customer list could not be read completely. Retry this page or refresh; no customer configuration was changed.')
const invalidListing = () => new ProxyError(503, 'CUSTOMER_LIST_INCONSISTENT', 'The customer registry changed or contains inconsistent metadata. Refresh the list; no customer configuration was changed.')

function customerQuery (params) {
  if ((params.__ow_query !== undefined && (typeof params.__ow_query !== 'string' || params.__ow_query.length > 16000)) ||
      Object.keys(params).some(key => !key.startsWith('__ow_') && !['cursor', 'limit'].includes(key))) {
    throw new ProxyError(400, 'INVALID_INPUT', 'Customer listing accepts only a cursor and page limit.')
  }
  const query = new URLSearchParams(params.__ow_query || '')
  if ([...query.keys()].some(key => !['cursor', 'limit'].includes(key)) ||
      ['cursor', 'limit'].some(key => query.getAll(key).length > 1)) {
    throw new ProxyError(400, 'INVALID_INPUT', 'Customer listing accepts only a cursor and page limit.')
  }
  const values = {}
  for (const key of ['cursor', 'limit']) {
    if (query.has(key) && params[key] !== undefined && params[key] !== query.get(key)) throw invalidCursor()
    values[key] = query.has(key) ? query.get(key) : params[key]
  }
  const limit = values.limit === undefined ? PAGE_SIZE : values.limit
  if (!['string', 'number'].includes(typeof limit) ||
      !/^[1-9]\d?$/.test(String(limit)) || !Number.isInteger(Number(limit)) || Number(limit) > MAX_PAGE_SIZE) {
    throw new ProxyError(400, 'INVALID_INPUT', `Customer page size must be between 1 and ${MAX_PAGE_SIZE}.`)
  }
  if (values.cursor !== undefined && (typeof values.cursor !== 'string' || !/^[A-Za-z0-9_-]{40,12000}$/.test(values.cursor))) {
    throw invalidCursor()
  }
  return { limit: Number(limit), cursor: values.cursor }
}

function cursorCodec (runtimeAuth, environment, now) {
  if (typeof runtimeAuth !== 'string' || !runtimeAuth) {
    throw new ProxyError(503, 'CUSTOMER_CURSOR_UNAVAILABLE', 'Server credentials required for customer pagination are unavailable.')
  }
  // Domain separation keeps pagination keys distinct from the Runtime credential itself.
  const key = hkdfSync('sha256', runtimeAuth, environment, 'publisher-customer-pagination-v1', 32)
  const aad = Buffer.from(environment)
  return {
    encode (data) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(aad)
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()])
      const token = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url')
      if (token.length > 12000) throw invalidListing()
      return token
    },
    decode (token) {
      let data
      try {
        const bytes = Buffer.from(token, 'base64url')
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
        decipher.setAAD(aad)
        decipher.setAuthTag(bytes.subarray(12, 28))
        data = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString())
      } catch (error) {
        if (!(error instanceof SyntaxError) && !(error instanceof RangeError) &&
            !['ERR_CRYPTO_INVALID_AUTH_TAG', 'ERR_OSSL_BAD_DECRYPT'].includes(error.code) &&
            error.message !== 'Unsupported state or unable to authenticate data') throw error
        throw invalidCursor()
      }
      if (!data || data.version !== 1 || !Number.isSafeInteger(data.expiresAt) ||
          data.expiresAt <= now() || data.expiresAt > now() + CURSOR_TTL ||
          !Number.isInteger(data.limit) || data.limit < 1 || data.limit > MAX_PAGE_SIZE ||
          typeof data.marker !== 'string' || !data.marker || data.marker.length > 8192 ||
          typeof data.last !== 'string' || !/^(?:[a-f0-9]{64})?$/.test(data.last)) throw invalidCursor()
      return data
    }
  }
}

async function privateContainer () {
  try {
    const tvm = await require('@adobe/aio-lib-core-tvm').init({ cacheFile: false, retryOptions: { maxRetries: 0 } })
    const credentials = await tvm.getAzureBlobCredentials()
    const { ContainerClient, AnonymousCredential } = require('@azure/storage-blob')
    return new ContainerClient(credentials.sasURLPrivate, new AnonymousCredential(), {
      retryOptions: { maxTries: 1, tryTimeoutInMs: 8000 }
    })
  } catch (error) {
    // SDK errors may include a SAS URL or Runtime credentials; never pass them to a response or logger.
    throw unavailable()
  }
}

async function existingSessionCounts (registry, container, connections, parentSignal, now) {
  if (!connections.length) return []
  const controller = new AbortController()
  const signal = AbortSignal.any([parentSignal, controller.signal, AbortSignal.timeout(8000)])
  const store = new SessionStore(undefined, undefined, `oauth-session/v2/${registry.environment}/`)
  const unavailable = () => new ProxyError(503, 'SESSION_COUNT_UNAVAILABLE', 'Existing session counts are unavailable.')
  try {
    let page
    try {
      page = (await container.listBlobsFlat({ prefix: store.prefix, abortSignal: signal })
        .byPage({ maxPageSize: 250 }).next()).value
    } catch {
      throw unavailable()
    }
    const items = page?.segment?.blobItems
    const marker = page?.continuationToken
    if (!Array.isArray(items) || items.length > 250 ||
        (marker != null && typeof marker !== 'string')) throw unavailable()
    const ids = items.map(item => {
      if (typeof item?.name !== 'string' || !item.name.startsWith(store.prefix) || !item.name.endsWith('.json')) throw unavailable()
      const id = item.name.slice(store.prefix.length, -5).replaceAll('/', '')
      if (!/^[a-f0-9]{64}$/.test(id) || store.key(id) !== item.name) throw unavailable()
      return id
    })
    if (new Set(ids).size !== ids.length) throw unavailable()
    const counts = connections.map(() => ({ count: 0, state: marker ? 'partial' : 'complete' }))
    let next = 0
    await Promise.all(Array.from({ length: Math.min(8, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next++]
        let record
        try {
          const response = await container.getBlobClient(item.name).download(0, undefined, { abortSignal: signal })
          if (!response.readableStreamBody) throw unavailable()
          record = JSON.parse(await readBody({ body: Readable.toWeb(response.readableStreamBody) }, 64 * 1024))
          signal.throwIfAborted()
        } catch (error) {
          if (error?.statusCode === 404) continue
          throw unavailable()
        }
        if (!validTenantSession(record)) throw unavailable()
        if (record.expiresAt <= now || record.state === 'revoked' ||
            (record.state === 'refreshing' && record.refreshDeadline <= now)) continue
        const index = connections.findIndex(connection =>
          ['organizationId', 'tenantId', 'connectionId', 'customerId', 'host'].every(key => connection[key] === record.tenant[key]))
        if (index >= 0) counts[index].count++
      }
    }))
    return counts
  } catch (error) {
    controller.abort()
    if (!(error instanceof ProxyError) || error.code !== 'SESSION_COUNT_UNAVAILABLE') throw error
    return connections.map(() => ({ count: null, state: 'unavailable' }))
  }
}

async function listCustomers (config, query, dependencies = {}) {
  const now = dependencies.now ?? Date.now
  const environment = new TenantRegistry(config, {}).environment
  const prefix = `tenant-registry/v1/${environment}/organizations/`
  const codec = cursorCodec(dependencies.runtimeAuth ?? process.env.__OW_API_KEY, environment, now)
  const prior = query.cursor ? codec.decode(query.cursor) : undefined
  if (prior && prior.limit !== query.limit) throw invalidCursor()
  const signal = AbortSignal.timeout(25000)
  const container = dependencies.container ?? await privateContainer()
  let page
  try {
    page = (await container.listBlobsFlat({ prefix, abortSignal: signal }).byPage({
      maxPageSize: query.limit, continuationToken: prior?.marker
    }).next()).value
  } catch (error) {
    throw unavailable()
  }
  const items = page?.segment?.blobItems
  const marker = page?.continuationToken === '' ? null : page?.continuationToken ?? null
  if (!Array.isArray(items) || items.length > query.limit ||
      (marker !== null && (typeof marker !== 'string' || marker.length > 8192 || marker === prior?.marker))) throw invalidListing()
  let last = prior?.last ?? ''
  for (const item of items) {
    if (typeof item?.name !== 'string' || !item.name.startsWith(prefix)) throw invalidListing()
    const suffix = item.name.slice(prefix.length)
    if (!/^[a-f0-9]{64}\.json$/.test(suffix) || suffix.slice(0, -5) <= last) throw invalidListing()
    last = suffix.slice(0, -5)
  }
  const registry = dependencies.registry ?? await createTenantRegistry(config)
  registry.signal = signal
  const deletions = new DeletionStore(registry)
  const customers = new Array(items.length)
  const connections = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(8, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      const current = await registry.read(items[index].name,
        value => registry.validRecord(value, true) && registry.organizationKey(value.organizationId) === items[index].name)
      if (!current) throw invalidListing()
      const connection = current.data
      connections[index] = connection
      const claim = await registry.customer(connection.customerId)
      const consistent = claim && registry.matches(connection, claim.data)
      let deletion = null
      if (connection.offboarding) {
        const saved = await deletions.read(connection.organizationId)
        if (saved && saved.data.phase !== 'completed') {
          if (!registry.matches(connection, saved.data.connection) || saved.data.jobId !== connection.offboarding.jobId) throw invalidListing()
          const checkedAt = now()
          const waitUntil = deletionWaitUntil(saved.data, connection)
          deletion = { ...deletionSummary(saved.data, checkedAt, connection),
            resumeAfter: waitUntil > checkedAt ? new Date(waitUntil).toISOString() : null,
            overdue: Boolean(saved.data.automation && saved.data.automation.removeBy <= checkedAt) }
        } else if (saved?.data.jobId === connection.offboarding.jobId) {
          if (saved.data.bindingDigest !== receiptBinding(registry.environment, connection) || saved.data.host !== connection.host) throw invalidListing()
          deletion = { ...deletionSummary(saved.data, now()), resumeAfter: null, overdue: false }
        }
      }
      customers[index] = {
        tenantId: connection.tenantId, connectionId: connection.connectionId,
        imsOrgId: connection.organizationId,
        workfrontCustomerId: connection.customerId, workfrontHost: connection.host,
        connectionStatus: connection.state === 'active' && !consistent ? 'degraded' : connection.state,
        revision: connectionRevision(current, claim),
        offboarding: offboardingSummary(connection), deletion
      }
    }
  }))
  const sessions = await existingSessionCounts(registry, container, connections, signal, now())
  for (let index = 0; index < customers.length; index++) customers[index].existingSessions = sessions[index]
  return {
    environment: config.environment, customers,
    nextCursor: marker ? codec.encode({
      version: 1, marker, last, limit: query.limit, expiresAt: prior?.expiresAt ?? now() + CURSOR_TTL
    }) : null
  }
}

module.exports = { listCustomers, customerQuery }
