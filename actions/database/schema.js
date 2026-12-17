const { ProxyError } = require('../approval-proxy/validation')

const scope = { environment: 1, tenantId: 1, connectionId: 1 }
const identity = { ...scope, owner: 1, key: 1 }
const definitions = {
  controls: [
    { name: 'identity_v1', key: identity, unique: true },
    { name: 'writer_sweep_v2', key: { environment: 1, sweepQuarantined: 1, writersPending: 1, sweepAfter: 1, writerRecoveryAt: 1, key: 1 } },
    { name: 'staging_cleanup_v1', key: { environment: 1, cleanupPending: 1, cleanupAfter: 1, cleanupAvailableAt: 1, key: 1 } }
  ],
  journals: [
    { name: 'identity_v1', key: identity, unique: true },
    { name: 'event_payload_v1', key: { environment: 1, sweepQuarantined: 1, 'value.kind': 1, sweepAfter: 1, key: 1 } }
  ],
  intents: [
    { name: 'identity_v1', key: identity, unique: true },
    { name: 'submission_v1', key: { ...scope, owner: 1, submissionId: 1 }, unique: true },
    { name: 'document_v1', key: { ...scope, documentId: 1, key: 1 } },
    { name: 'version_v1', key: { ...scope, documentVersionId: 1, key: 1 } },
    { name: 'job_v1', key: { ...scope, owner: 1, jobId: 1 } },
    { name: 'document_digest_v1', key: { ...scope, documentDigest: 1, phase: 1, key: 1 } },
    { name: 'version_digest_v1', key: { ...scope, versionDigest: 1, phase: 1, key: 1 } },
    { name: 'document_enrollment_v1', key: { ...scope, documentDigest: 1, phase: 1, attachmentAt: 1 } },
    { name: 'version_enrollment_v1', key: { ...scope, versionDigest: 1, phase: 1, attachmentAt: 1 } },
    { name: 'matching_outbox_v3', key: { environment: 1, sweepQuarantined: 1, matchPending: 1, sweepAfter: 1, matchAvailableAt: 1, key: 1 } },
    { name: 'upload_drain_v1', key: { ...scope, uploadState: 1, key: 1 } },
    { name: 'capability_drain_v1', key: { ...scope, 'value.upload.capabilityExpiresAt': -1 } }
  ],
  uploads: [{ name: 'identity_v1', key: identity, unique: true }],
  groups: [{ name: 'identity_v1', key: identity, unique: true }],
  operations: [{ name: 'identity_v1', key: identity, unique: true }],
  targets: [{ name: 'identity_v1', key: identity, unique: true }],
  events: [
    { name: 'identity_v1', key: identity, unique: true },
    { name: 'pending_v1', key: { ...scope, state: 1, availableAt: 1, key: 1 } },
    { name: 'sweep_v2', key: { environment: 1, sweepQuarantined: 1, state: 1, sweepAfter: 1, availableAt: 1, key: 1 } },
    { name: 'disposal_v1', key: { environment: 1, sweepQuarantined: 1, state: 1, sweepAfter: 1, disposeAt: 1, key: 1 } },
    { name: 'matching_v1', key: { ...scope, 'value.digest': 1, 'value.type': 1, key: 1 } }
  ],
  evidence: [
    { name: 'identity_v1', key: identity, unique: true },
    { name: 'submission_v1', key: { ...scope, owner: 1, submissionId: 1, key: 1 } }
  ]
}
const COLLECTIONS = Object.freeze(Object.fromEntries(Object.keys(definitions).map(kind => [kind, `tenant_${kind}_v1`])))

// Explicit operator setup only; no action, deploy hook, TTL index or bulk operation calls this.
async function ensureIndexes (client) {
  for (const [kind, indexes] of Object.entries(definitions)) {
    const collection = await client.collection(COLLECTIONS[kind])
    for (const index of indexes) {
      const { key, ...options } = index
      await collection.createIndex(key, options)
    }
  }
  return inspectIndexes(client)
}

async function inspectIndexes (client) {
  const missing = []
  for (const [kind, indexes] of Object.entries(definitions)) {
    const collection = await client.collection(COLLECTIONS[kind])
    const actual = await collection.getIndexes()
    if (!Array.isArray(actual)) throw new ProxyError(503, 'DATABASE_INDEX_RESPONSE_INVALID', 'Database index readiness could not be verified.')
    for (const required of indexes) {
      if (!actual.some(index => index.name === required.name &&
          JSON.stringify(index.key) === JSON.stringify(required.key) &&
          Boolean(index.unique) === Boolean(required.unique) &&
          index.expireAfterSeconds === undefined && index.partialFilterExpression === undefined && !index.sparse)) {
        missing.push(`${COLLECTIONS[kind]}/${required.name}`)
      }
    }
    if (actual.some(index => index.expireAfterSeconds !== undefined)) {
      missing.push(`${COLLECTIONS[kind]}/unexpected-ttl-index`)
    }
  }
  return { schemaVersion: 1, indexesReady: missing.length === 0, missing }
}

module.exports = { COLLECTIONS, ensureIndexes, inspectIndexes }
