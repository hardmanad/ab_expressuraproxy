const { createHash } = require('node:crypto')
const { ProxyError } = require('../approval-proxy/validation')
const { TenantUploadStore } = require('../workfront-proxy/tenant-storage')
const { TenantSubscriptionStore } = require('../tenant-subscriptions')
const { TenantMetadataRepository } = require('./repository')
const { inspectIndexes } = require('./schema')
const { jobKey } = require('./events')

const hash = value => createHash('sha256').update(value).digest('hex')
const changed = () => new ProxyError(409, 'MIGRATION_SNAPSHOT_CHANGED', 'The fenced source or imported values changed. Existing records were kept; operator reconciliation is required.')

function migrationRecords (ledger, inbox, migration) {
  const records = []
  const reservations = []
  for (const intent of ledger.intents) {
    const upload = ledger.uploads.find(item => item.uploadId === intent.uploadId)
    const value = { ...intent, reservation: { phase: upload ? 'reserved' : 'released' },
      ...(intent.phase === 'attached' ? { matchPending: true } : {}) }
    if (upload) {
      value.upload = structuredClone(upload)
      reservations.push({ uploadId: upload.uploadId, owner: upload.owner, sizeBytes: upload.sizeBytes })
      if (upload.jobId) {
        value.jobId = upload.jobId
        value.execution = { jobId: upload.jobId, transferId: upload.transferId, sourceETag: upload.sourceETag,
          queuedAt: upload.queuedAt, dispatch: upload.dispatchConfirmed ? 'confirmed' : 'dispatching' }
      }
      if (['queued', 'uploading'].includes(upload.state)) {
        value.migrationTransfer = { state: upload.state, dispatchConfirmed: upload.dispatchConfirmed }
        value.upload.state = 'outcomeUnknown'
        value.upload.error = { code: 'MIGRATED_UPLOAD_UNCONFIRMED', message: 'The pre-migration worker outcome is unconfirmed. Reconcile; never replay its transfer.',
          retryable: false, reconciliationRequired: true }
        value.phase = 'uploadUnknown'
      }
    }
    records.push({ kind: 'intents', key: intent.uploadId, owner: intent.owner, value })
    for (const [reason, event] of Object.entries(intent.deletionEvents ?? {})) {
      records.push({ kind: 'evidence', owner: intent.owner,
        key: hash(JSON.stringify(['legacy', intent.uploadId, reason, event])),
        value: { submissionId: intent.submissionId, documentId: intent.documentId,
          documentVersionId: intent.documentVersionId, reason, ...event, eventKey: `legacy-${migration.id}` } })
    }
  }
  for (const [kind, collection] of [['group', 'groups'], ['operation', 'operations'], ['target', 'targets']]) {
    for (const entry of ledger.versioning?.[kind] ?? []) {
      records.push({ kind: collection, key: entry.id, ...(kind === 'target' ? {} : { owner: entry.owner }),
        value: kind === 'target' ? { ...entry.value, owner: entry.owner } : entry.value })
    }
  }
  for (const event of inbox.events) {
    const value = { type: event.type, digest: event.digest, seconds: event.seconds, nano: event.nano,
      state: 'pending', availableAt: migration.fencedAt, acceptedAt: migration.fencedAt, attempts: 0, after: '' }
    records.push({ kind: 'events', key: jobKey(value), value })
  }
  const unique = new Map()
  for (const record of records) {
    const key = JSON.stringify([record.kind, record.owner ?? '', record.key])
    if (unique.has(key) && JSON.stringify(unique.get(key).value) !== JSON.stringify(record.value)) throw changed()
    unique.set(key, record)
  }
  return { records: [...unique.values()], reservations }
}

function createMigrationService (config, context, client, dependencies) {
  const { files, fetch, registry } = dependencies
  const ledger = dependencies.legacyStore ?? new TenantUploadStore(config, context, files, fetch)
  const subscriptions = dependencies.subscriptionStore ?? new TenantSubscriptionStore(config, files, fetch)
  const repository = new TenantMetadataRepository(client, config, context, registry)
  const route = subscriptions.route(context)
  async function journal (id) {
    const current = await repository.read('controls', 'migration')
    if (!current || current.value.migrationId !== id) throw changed()
    return current
  }
  async function update (current, value) {
    return repository.compareAndSwap('controls', 'migration', current.revision, value)
  }
  async function status (id) {
    const current = await journal(id)
    const authority = await repository.read('controls', 'authority')
    return { migrationId: id, state: current.value.state, imported: current.value.cursor,
      expected: current.value.total ?? null, authority: authority?.value.verified ? 'database-verified' : 'files-fenced' }
  }
  return {
    repository,
    async begin (id) {
      await registry.assertActiveConnection(repository.scope)
      if (!(await inspectIndexes(client)).indexesReady) throw new ProxyError(503, 'DATABASE_INDEXES_REQUIRED', 'Explicit index setup must complete before migration.')
      const migration = await ledger.fenceMigration(id, Date.now())
      if (migration.phase === 'database') return status(id)
      await subscriptions.fenceMigration(route, migration, context)
      const existing = await repository.read('controls', 'authority')
      if (existing && existing.value.migrationId !== id) throw changed()
      if (!existing) await repository.insert('controls', 'authority', {
        authority: 'database', state: 'migrating', migrationId: id, reservations: [], writers: []
      })
      if (!await repository.read('controls', 'migration')) {
        await repository.insert('controls', 'migration', { migrationId: id, state: 'importing', cursor: 0, fencedAt: migration.fencedAt })
      }
      return status(id)
    },
    status,
    async step (id, limit = 50) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new ProxyError(400, 'INVALID_INPUT', 'Migration batch limit must be an integer from 1 through 100.')
      }
      let progress = await journal(id)
      const source = await ledger.read()
      const migration = source.data.migration
      if (!migration || migration.id !== id) throw changed()
      if (migration.phase === 'database') {
        const authority = await repository.read('controls', 'authority')
        if (!authority?.value.verified || authority.value.migrationId !== id) throw changed()
        await subscriptions.fenceMigration(route, migration, context)
        if (progress.value.state !== 'complete') await update(progress, { ...progress.value, state: 'complete' })
        return status(id)
      }
      await registry.assertActiveConnection(repository.scope)
      if (Date.now() < migration.fencedAt + 720000) {
        throw new ProxyError(409, 'MIGRATION_DRAIN_PENDING', 'The fenced pre-migration Runtime execution window has not ended. Existing unknown outcomes will be preserved, not replayed.')
      }
      const inbox = await subscriptions.inbox(route)
      if (inbox.data.migration?.id !== id || source.data.offboarding || inbox.data.offboarding) throw changed()
      const digest = hash(JSON.stringify([source.data, inbox.data]))
      const manifest = migrationRecords(source.data, inbox.data, migration)
      if (!progress.value.snapshotDigest) {
        progress = await update(progress, { ...progress.value, snapshotDigest: digest,
          ledgerETag: source.etag, inboxETag: inbox.etag, total: manifest.records.length })
      }
      if (progress.value.snapshotDigest !== digest || progress.value.ledgerETag !== source.etag ||
          progress.value.inboxETag !== inbox.etag || progress.value.total !== manifest.records.length) throw changed()
      const end = Math.min(manifest.records.length, progress.value.cursor + limit)
      for (let index = progress.value.cursor; index < end; index++) {
        const record = manifest.records[index]
        await repository.insert(record.kind, record.key, record.value, record.owner ? { owner: record.owner } : {})
      }
      progress = await update(progress, { ...progress.value, cursor: end })
      if (end < manifest.records.length) return status(id)
      if (!(await inspectIndexes(client)).indexesReady) throw changed()
      const counts = {}
      for (const item of manifest.records) {
        const record = await repository.read(item.kind, item.key, item.owner ? { owner: item.owner } : {})
        const expected = repository.record(item.kind, item.key, item.owner, item.value, 1)
        if (!record || record.revision !== 1 || record.digest !== expected.digest) throw changed()
        counts[item.kind] = (counts[item.kind] ?? 0) + 1
      }
      for (const kind of ['intents', 'groups', 'operations', 'targets', 'events', 'evidence', 'uploads']) {
        if (await (await repository.collection(kind)).countDocuments(repository.scope) !== (counts[kind] ?? 0)) throw changed()
      }
      if ((await ledger.read()).etag !== source.etag || (await subscriptions.inbox(route)).etag !== inbox.etag) throw changed()
      progress = await update(progress, { ...progress.value, state: 'verified', counts })
      const authority = await repository.read('controls', 'authority')
      if (authority.value.writers?.length) throw changed()
      if (authority.value.state === 'migrating') await repository.compareAndSwap('controls', 'authority', authority.revision, {
        ...authority.value, state: 'active', verified: true, schemaVerified: 1,
        snapshotDigest: digest, reservations: manifest.reservations
      })
      else if (!authority.value.verified || authority.value.snapshotDigest !== digest || authority.value.state !== 'active') throw changed()
      await ledger.completeMigration(id, source.etag)
      await subscriptions.fenceMigration(route, { ...migration, phase: 'database' }, context)
      await update(progress, { ...progress.value, state: 'complete' })
      return status(id)
    }
  }
}

module.exports = { createMigrationService, migrationRecords }
