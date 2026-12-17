const { randomUUID } = require('node:crypto')
const { TenantMetadataRepository } = require('./repository')
const { ProxyError } = require('../approval-proxy/validation')

const blocked = () => new ProxyError(403, 'TENANT_CONNECTION_SUSPENDED', 'Database admission is fenced for this connection.')

function databaseRegistry (config, context, client, base, signal) {
  const raw = new TenantMetadataRepository(client, config, context, base, signal)
  async function checkpoint () {
    if (base.assertCheckpointConnection) return base.assertCheckpointConnection(raw.scope)
    const current = await base.connection(context.organizationId, context.connectionId)
    const claim = await base.customer(context.customerId)
    if (!current || !claim || !['active', 'suspended'].includes(current.data.state) ||
        Object.keys(raw.scope).some(field => current.data[field] !== raw.scope[field]) ||
        !base.matches(current.data, claim.data)) throw blocked()
  }
  async function controlChange (change, allowed) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const record = await raw.read('controls', 'authority')
      if (!record || record.value.authority !== 'database' || !allowed.includes(record.value.state)) throw blocked()
      const value = structuredClone(record.value)
      value.writers ??= []
      const result = change(value)
      if (JSON.stringify(value) === JSON.stringify(record.value)) return result
      try {
        await raw.compareAndSwap('controls', 'authority', record.revision, value, { checkpoint: true })
        return result
      } catch (error) {
        if (error.code !== 'DATABASE_REVISION_CONFLICT') throw error
      }
    }
    throw new ProxyError(409, 'DATABASE_ADMISSION_BUSY', 'Database writer admission changed concurrently.')
  }
  const checkpoints = { assertActiveConnection: scope => base.assertActiveConnection(scope), assertCheckpointConnection: checkpoint }
  // Raw control writes use only binding checks, never recursively claim another permit.
  raw.registry = checkpoints
  return {
    ...checkpoints,
    async claimDatabaseWrite (operation) {
      if (operation.checkpoint) await checkpoint()
      else await base.assertActiveConnection(raw.scope)
      const permit = { id: randomUUID(), startedAt: Date.now(),
        phase: 'preparing', ...Object.fromEntries(Object.entries(operation).filter(([key, value]) => key !== 'payload' && value !== undefined)) }
      const currentIntent = operation.kind === 'intents' && operation.payload.phase === 'attached'
        ? await raw.read('intents', operation.key, { owner: operation.owner }) : null
      const enrollment = operation.kind === 'intents' && operation.payload.phase === 'attached' &&
        (currentIntent?.value.phase !== 'attached' || currentIntent.value.documentId !== operation.payload.documentId ||
          currentIntent.value.documentVersionId !== operation.payload.documentVersionId ||
          currentIntent.value.attachmentAt !== operation.payload.attachmentAt)
      await controlChange(value => {
        if (value.disposal && enrollment) throw new ProxyError(429, 'DATABASE_DISPOSAL_BUSY', 'Attachment enrollment is fenced for classified-event disposal.')
        if (value.writers.length >= 32) {
          throw new ProxyError(429, 'DATABASE_WRITERS_BUSY', 'Database writer claims are full or uncertain. Recovery is required.')
        }
        value.writers.push(permit)
      }, operation.checkpoint ? ['active', 'draining'] : ['active'])
      await raw.insert('journals', permit.id, {
        kind: permit.kind, targetKey: permit.key, targetOwner: permit.owner ?? '',
        revision: permit.revision, digest: permit.digest, payload: operation.payload
      }, { checkpoint: true })
      await controlChange(value => {
        const writer = value.writers.find(writer => writer.id === permit.id)
        if (!writer) throw new ProxyError(409, 'DATABASE_WRITE_FENCED', 'Metadata preparation was fenced before dispatch.')
        writer.phase = 'ready'
      }, operation.checkpoint ? ['active', 'draining'] : ['active'])
      permit.phase = 'ready'
      return permit
    },
    async finishDatabaseWrite (permit) {
      await controlChange(value => { value.writers = value.writers.filter(writer => writer.id !== permit.id) }, ['active', 'draining'])
      if (permit.kind === 'events') {
        const journal = await raw.read('journals', permit.id)
        if (journal?.value.payload) {
          const { payload, ...value } = journal.value
          await raw.compareAndSwap('journals', journal.key, journal.revision, value, { checkpoint: true })
        }
      }
    },
    async fence (jobId) {
      await checkpoint()
      return controlChange(value => {
        if (value.offboardingJobId && value.offboardingJobId !== jobId) throw blocked()
        value.offboardingJobId = jobId
        value.state = 'draining'
      }, ['active', 'draining'])
    },
    async recoverWriters () {
      let control = await raw.read('controls', 'authority')
      let recovered = 0
      const disposal = control?.value.disposal
      if (disposal && Date.now() >= disposal.startedAt + 720000) {
        const event = await raw.read('events', disposal.eventKey)
        if (event?.revision === disposal.eventRevision) {
          await raw.compareAndSwap('events', event.key, event.revision, event.value, { checkpoint: true })
        }
        await controlChange(value => {
          if (value.disposal?.id === disposal.id) delete value.disposal
        }, ['active', 'draining'])
        recovered++
        control = await raw.read('controls', 'authority')
      }
      for (const writer of (control?.value.writers ?? []).slice(0, 32)) {
        if (writer.phase === 'preparing') {
          if (Date.now() < writer.startedAt + 720000) continue
          await this.finishDatabaseWrite(writer)
          recovered++
          continue
        }
        let record = await raw.read(writer.kind, writer.key, writer.owner ? { owner: writer.owner } : {})
        if (!record || record.revision < writer.revision) {
          const journal = await raw.read('journals', writer.id)
          const value = journal?.value
          if (value?.kind === writer.kind && value.targetKey === writer.key && value.targetOwner === (writer.owner ?? '') &&
              value.revision === writer.revision && value.digest === writer.digest && value.payload &&
              raw.record(writer.kind, writer.key, writer.owner, value.payload, writer.revision).digest === writer.digest) {
            try {
              if (!record && writer.revision === 1) await raw.insert(writer.kind, writer.key, value.payload,
                { owner: writer.owner, checkpoint: true })
              else if (record?.revision === writer.revision - 1) await raw.compareAndSwap(writer.kind, writer.key,
                record.revision, value.payload, { owner: writer.owner, checkpoint: true })
            } catch (error) {
              if (!['DATABASE_REVISION_CONFLICT', 'DATABASE_WRITE_UNCONFIRMED'].includes(error.code)) throw error
            }
            record = await raw.read(writer.kind, writer.key, writer.owner ? { owner: writer.owner } : {})
          }
        }
        if (record && record.revision >= writer.revision) {
          await this.finishDatabaseWrite(writer)
          recovered++
        }
      }
      const current = await raw.read('controls', 'authority')
      return { recovered, outstanding: (current?.value.writers?.length ?? 0) + (current?.value.disposal ? 1 : 0) }
    },
    async disposeUnrelated (record, work) {
      await base.assertActiveConnection(raw.scope)
      const lease = { id: randomUUID(), eventKey: record.key, eventRevision: record.revision, startedAt: Date.now() }
      await controlChange(value => {
        if (value.disposal || value.writers.length) throw new ProxyError(409, 'DATABASE_DISPOSAL_BUSY', 'Active metadata writers must drain before classified-event disposal.')
        value.disposal = lease
      }, ['active'])
      const result = await work(raw, async () => {
        const control = await raw.read('controls', 'authority')
        if (control.value.disposal?.id !== lease.id) throw new ProxyError(409, 'DATABASE_DISPOSAL_FENCED', 'Classified-event disposal was fenced.')
      })
      await controlChange(value => {
        if (value.disposal?.id === lease.id) delete value.disposal
      }, ['active', 'draining'])
      return result
    }
  }
}

module.exports = { databaseRegistry }
