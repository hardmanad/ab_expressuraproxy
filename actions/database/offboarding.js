const { withSelectedRepository } = require('./routing')
const { bounded } = require('./events')
const { validDrainAssessment } = require('../tenant-registry')
const { ProxyError } = require('../approval-proxy/validation')
const { subscriptionCounts } = require('../tenant-subscriptions')

async function fenceDatabase (config, context, dependencies, jobId) {
  return withSelectedRepository(config, context, dependencies, async repository => {
    if (!repository) return null
    await repository.registry.fence(jobId)
    return repository
  })
}

async function databaseAssessment (config, context, dependencies, jobId, registration, inbox, checkedAt, sessionsScanned, subscriptionsDrained) {
  return withSelectedRepository(config, context, dependencies, async repository => {
    if (!repository) return null
    await repository.registry.fence(jobId)
    await repository.registry.recoverWriters()
    const queued = await bounded((await repository.collection('intents')).find({
      ...repository.scope, uploadState: 'queued'
    }).sort({ key: 1 }).limit(100))
    for (const record of queued) {
      try {
        await repository.compareAndSwap('intents', record.key, record.revision, {
          ...record.value, phase: 'cancelled', upload: { ...record.value.upload, state: 'failed',
            error: { code: 'TENANT_OFFBOARDING_CANCELLED', message: 'Queued work was cancelled by explicit offboarding.',
              retryable: false, reconciliationRequired: false } }
        }, { owner: record.owner, checkpoint: true })
      } catch (error) {
        if (error.code !== 'DATABASE_REVISION_CONFLICT') throw error
      }
    }
    const count = async (kind, filter) => (await repository.collection(kind)).countDocuments({ ...repository.scope, ...filter })
    const counts = {
      queuedUploads: await count('intents', { uploadState: 'queued' }),
      cancelledUploads: await count('intents', { 'value.upload.error.code': 'TENANT_OFFBOARDING_CANCELLED' }),
      runningUploads: await count('intents', { uploadState: 'uploading' }),
      uncertainUploads: await count('intents', { phase: 'uploadUnknown' }),
      pendingAttachments: await count('intents', { phase: { $in: ['attaching', 'attachmentUnknown'] } }),
      pendingApprovals: await count('intents', { 'value.approval.phase': { $in: ['creating', 'unknown'] } }),
      pendingVersions: await count('operations', { state: { $in: ['writing', 'confirmed', 'outcomeUnknown'] } }) +
        await count('targets', { state: 'writing' }),
      ...subscriptionCounts(registration),
      pendingEvents: await count('events', { state: { $in: ['pending', 'processing', 'quarantined'] } }),
      retainedIntents: await count('intents', {})
    }
    const latest = await bounded((await repository.collection('intents')).find(repository.scope)
      .sort({ 'value.upload.capabilityExpiresAt': -1 }).limit(1))
    const capabilityExpiresAt = latest[0]?.value.upload?.capabilityExpiresAt ?? null
    const control = await repository.read('controls', 'authority')
    const blockers = ['REMOTE_CLEANUP_AUTHORIZATION_REQUIRED', 'RETENTION_POLICY_REQUIRED']
    if (!sessionsScanned) blockers.push('SESSION_DRAIN_UNVERIFIED')
    if (!subscriptionsDrained) blockers.push('SUBSCRIPTION_DRAIN_UNVERIFIED')
    if (control.value.writers?.length || ['queuedUploads', 'runningUploads', 'uncertainUploads', 'pendingAttachments',
      'pendingApprovals', 'pendingVersions', 'subscriptionOperations', 'uncertainSubscriptions'].some(key => counts[key])) blockers.push('WORK_PENDING')
    if (capabilityExpiresAt > checkedAt) blockers.push('CAPABILITIES_OUTSTANDING')
    if (counts.pendingEvents) blockers.push('EVENTS_PENDING')
    const assessment = { version: 1, checkedAt, counts, capabilityExpiresAt, blockers }
    if (!validDrainAssessment(assessment)) {
      throw new ProxyError(503, 'DATABASE_RECORD_INVALID', 'Database drain assessment could not be validated. Existing records and job progress were kept.')
    }
    return assessment
  })
}

module.exports = { fenceDatabase, databaseAssessment }
