const { randomUUID } = require('node:crypto')
const { ProxyError } = require('../approval-proxy/validation')
const { TenantUploadStore } = require('../workfront-proxy/tenant-storage')
const { TenantSubscriptionStore } = require('../tenant-subscriptions')
const { TenantMetadataRepository } = require('./repository')
const { inspectIndexes } = require('./schema')

const changed = () => new ProxyError(409, 'DATABASE_ENROLLMENT_CHANGED',
  'The reserved connection or initial tracking changed. Resume the same connection; existing records were kept.')

async function initializeDatabaseEnrollment (config, connection, dependencies) {
  if (config.serviceMode !== 'multiTenant' || connection.state !== 'pending' ||
      typeof dependencies.databaseSession !== 'function') {
    throw new ProxyError(503, 'DATABASE_CONFIGURATION_INVALID',
      'New multi-tenant connections require publisher Database initialization before activation.')
  }
  const { registry } = dependencies
  const files = dependencies.files ?? dependencies.registryFiles ??
    await require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } })
  const fetch = dependencies.registryFetch ?? dependencies.storageFetch ?? dependencies.fetch
  const ledger = new TenantUploadStore(config, connection, files, fetch)
  const subscriptions = new TenantSubscriptionStore(config, files, fetch)
  const guard = async () => {
    const current = await registry.connection(connection.organizationId, connection.connectionId)
    if (!registry.matches(current.data, connection) ||
        current.data.state !== 'pending' || current.data.offboarding) throw changed()
    const claim = await registry.customer(connection.customerId)
    if (claim && !registry.matches(connection, claim.data)) {
      throw new ProxyError(409, 'WORKFRONT_CUSTOMER_ALREADY_CONNECTED',
        'This Workfront customer is already claimed by another connection.')
    }
  }
  return dependencies.databaseSession(async client => {
    await guard()
    if (!(await inspectIndexes(client)).indexesReady) {
      throw new ProxyError(503, 'DATABASE_INDEXES_REQUIRED', 'Publisher Database indexes must be verified before enrolling a new connection.')
    }
    const repository = new TenantMetadataRepository(client, config, connection, { assertActiveConnection: guard })
    let enrollment = await repository.read('controls', 'enrollment')
    if (!enrollment) {
      try {
        await repository.insert('controls', 'enrollment', {
          state: 'initializing', migrationId: randomUUID(), fencedAt: Date.now()
        })
      } catch (error) {
        if (!(error instanceof ProxyError) || error.code !== 'DATABASE_REVISION_CONFLICT') throw error
      }
      enrollment = await repository.read('controls', 'enrollment')
    }
    if (!enrollment || enrollment.value.state !== 'initializing') throw changed()
    const marker = { id: enrollment.value.migrationId, fencedAt: enrollment.value.fencedAt, phase: 'database' }
    const source = (await ledger.read()).data
    const route = subscriptions.route(connection)
    const inbox = await subscriptions.inbox(route)
    if (source.uploads.length || source.intents.length || source.offboarding ||
        Object.values(source.versioning ?? {}).some(records => records.length) ||
        (source.migration && JSON.stringify(source.migration) !== JSON.stringify(marker)) ||
        inbox.data.events.length || inbox.data.offboarding ||
        (inbox.data.migration && (inbox.data.migration.id !== marker.id || inbox.data.migration.phase !== 'database'))) throw changed()
    // The connection remains pending until both stores agree; no execution drain is needed for a never-active connection.
    for (const kind of ['intents', 'uploads', 'groups', 'operations', 'targets', 'events', 'evidence', 'journals']) {
      if (await (await repository.collection(kind)).countDocuments(repository.scope) !== 0) throw changed()
    }
    await repository.insert('controls', 'authority', {
      authority: 'database', state: 'active', migrationId: marker.id, verified: true,
      schemaVerified: 1, reservations: [], writers: []
    })
    await guard()
    await subscriptions.fenceMigration(route, marker, connection)
    await guard()
    await ledger.edit(data => {
      if (data.uploads.length || data.intents.length || data.offboarding ||
          Object.values(data.versioning ?? {}).some(records => records.length) ||
          (data.migration && JSON.stringify(data.migration) !== JSON.stringify(marker))) throw changed()
      data.migration = marker
    }, { migrationWrite: true })
    await guard()
    return { initialized: true }
  })
}

module.exports = { initializeDatabaseEnrollment }
