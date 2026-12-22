const { randomUUID } = require('node:crypto')
const { ProxyError } = require('../approval-proxy/validation')
const { TenantUploadStore } = require('../workfront-proxy/tenant-storage')
const { TenantMetadataRepository } = require('./repository')
const { inspectIndexes } = require('./schema')

const changed = () => new ProxyError(409, 'DATABASE_ENROLLMENT_CHANGED',
  'The reserved connection or initial tracking changed. Resume the same connection; existing records were kept.')

async function initializeDatabaseEnrollment (config, connection, dependencies) {
  if (!require('../service-profile').sharedEngine(config) || connection.state !== 'pending' ||
      typeof dependencies.databaseSession !== 'function') {
    throw new ProxyError(503, 'DATABASE_CONFIGURATION_INVALID',
      'New multi-tenant connections require publisher Database initialization before activation.')
  }
  const { registry } = dependencies
  const files = dependencies.files ?? dependencies.registryFiles ??
    await require('@adobe/aio-lib-files').init({ tvm: { cacheFile: false } })
  const fetch = dependencies.registryFetch ?? dependencies.storageFetch ?? dependencies.fetch
  const ledger = new TenantUploadStore(config, connection, files, fetch)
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
    const source = await ledger.readAuthority()
    if ((!source.marker && source.etag !== null) ||
        (source.marker && JSON.stringify(source.marker) !== JSON.stringify(marker))) throw changed()
    // The pending connection cannot execute work before its Database authority and routing marker agree.
    for (const kind of ['intents', 'uploads', 'groups', 'operations', 'targets', 'events', 'evidence', 'journals']) {
      if (await (await repository.collection(kind)).countDocuments(repository.scope) !== 0) throw changed()
    }
    const authority = await repository.read('controls', 'authority')
    if (authority) {
      if (authority.value.migrationId !== marker.id || authority.value.state !== 'active' ||
          authority.value.verified !== true || authority.value.schemaVerified !== 1) throw changed()
    } else {
      try {
        await repository.insert('controls', 'authority', {
          authority: 'database', state: 'active', migrationId: marker.id, verified: true,
          schemaVerified: 1, reservations: [], writers: []
        })
      } catch (error) {
        if (error.code !== 'DATABASE_REVISION_CONFLICT') throw error
        const concurrent = await repository.read('controls', 'authority')
        if (concurrent?.value.migrationId !== marker.id || concurrent.value.verified !== true) throw changed()
      }
    }
    await guard()
    await ledger.initializeAuthority(marker)
    await guard()
    return { initialized: true }
  })
}

module.exports = { initializeDatabaseEnrollment }
