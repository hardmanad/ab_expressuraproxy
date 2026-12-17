const MAX_REQUEST_BYTES = 64 * 1024
const MAX_RESPONSE_BYTES = 512 * 1024
const ADDON_ORIGIN_RULE = 'https://*.wxp.adobe-addons.com'

class ProxyError extends Error {
  constructor (status, code, message, options = {}) {
    super(message)
    this.status = status
    this.code = code
    this.retryable = false
    this.reconciliationRequired = false
    Object.assign(this, options)
  }
}

function invalid (message) {
  throw new ProxyError(400, 'INVALID_INPUT', message)
}

function object (value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${label} must be an object.`)
}

function fields (value, allowed, label) {
  object(value, label)
  if (Object.keys(value).some(key => !allowed.includes(key))) invalid(`${label} contains unsupported fields.`)
}

function text (value, label, max = 256, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    invalid(`${label} must be a nonempty string of at most ${max} characters without controls.`)
  }
}

function identifier (value, label) {
  text(value, label, 128)
  if (!/^[A-Za-z0-9_-]+$/.test(value)) invalid(`${label} contains invalid identifier characters.`)
}

function array (value, label, min = 0, max = 100) {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    invalid(`${label} must contain ${min} to ${max} items.`)
  }
}

function uniqueIds (values, label) {
  for (const value of values) identifier(value, label)
  if (new Set(values).size !== values.length) invalid(`${label} must be unique.`)
}

function validateTime (value) {
  if (value === null) return
  fields(value, ['hours', 'minutes'], 'deadlineTimeOfDay')
  if (!Number.isInteger(value.hours) || value.hours < 0 || value.hours > 23 ||
      !Number.isInteger(value.minutes) || value.minutes < 0 || value.minutes > 59) {
    invalid('deadlineTimeOfDay requires integer hours (0-23) and minutes (0-59).')
  }
}

function serviceMode (config) {
  const mode = config?.serviceMode === undefined ? 'singleTenant' : config.serviceMode
  if (!['singleTenant', 'multiTenant'].includes(mode)) {
    throw new ProxyError(500, 'CONFIGURATION_ERROR', 'SERVICE_MODE must be singleTenant or multiTenant.')
  }
  return mode
}

function validateConfig (config) {
  serviceMode(config)
  if (typeof config.host !== 'string' || config.host.length > 253 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i.test(config.host) ||
      config.host.split('.').some(label => label.length > 63)) {
    throw new ProxyError(500, 'CONFIGURATION_ERROR', 'WORKFRONT_HOST must be a DNS hostname only.')
  }
  if (!Number.isInteger(config.timeout) || config.timeout < 100 || config.timeout > 8000) {
    throw new ProxyError(500, 'CONFIGURATION_ERROR', 'UPSTREAM_TIMEOUT_MS must be an integer from 100 to 8000.')
  }
  if (!Array.isArray(config.origins) || config.origins.some(origin => {
    if (origin === ADDON_ORIGIN_RULE) return false
    if (typeof origin !== 'string' || origin.includes('*')) return true
    try {
      const url = new URL(origin)
      return url.origin !== origin || url.username || url.password ||
        (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))
    } catch {
      return true
    }
  })) {
    throw new ProxyError(500, 'CONFIGURATION_ERROR', 'ALLOWED_ORIGINS must contain valid exact origins or the approved Adobe add-on suffix rule.')
  }
}

function allowedOrigin (origin, origins) {
  if (typeof origin !== 'string' || origin === 'null') return false
  return origins.includes(origin) || (origins.includes(ADDON_ORIGIN_RULE) &&
    /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.wxp\.adobe-addons\.com$/.test(origin))
}

function validateTrigger (trigger) {
  fields(trigger, ['type', 'when', 'parameters'], 'trigger')
  if (trigger.type !== 'activation' || !['onCreate', 'onStagesComplete'].includes(trigger.when)) {
    invalid('Unsupported stage trigger.')
  }
  if (trigger.parameters !== undefined) {
    fields(trigger.parameters, ['stages', 'allowedDecisions'], 'trigger parameters')
    if (trigger.parameters.stages !== undefined) {
      array(trigger.parameters.stages, 'trigger stages')
      uniqueIds(trigger.parameters.stages, 'trigger stage IDs')
    }
    if (trigger.parameters.allowedDecisions !== undefined) {
      array(trigger.parameters.allowedDecisions, 'allowedDecisions', 1, 3)
      if (trigger.parameters.allowedDecisions.some(value => !['approved', 'approved with changes', 'reviewed'].includes(value)) ||
          new Set(trigger.parameters.allowedDecisions).size !== trigger.parameters.allowedDecisions.length) {
        invalid('Unsupported or duplicate trigger decisions.')
      }
    }
  }
}

function validateStage (stage, pathId, allowEmptyParticipants = false) {
  fields(stage, ['stageId', 'name', 'parentIds', 'participants', 'config', 'triggers',
    'deadlineDate', 'deadlineBusinessDays', 'deadlineTimeOfDay', 'customMessage', 'pathId'], 'stage')
  identifier(stage.stageId, 'stageId')
  if (stage.name !== undefined) text(stage.name, 'stage name', 256, true)
  if (stage.pathId !== undefined && stage.pathId !== pathId) invalid('Stage pathId must match its enclosing path.')
  if (stage.parentIds !== undefined) {
    array(stage.parentIds, 'parentIds', 0, 1)
    uniqueIds(stage.parentIds, 'parentIds')
  }
  array(stage.participants, 'participants', allowEmptyParticipants ? 0 : 1, 100)
  const participants = new Set()
  for (const participant of stage.participants) {
    fields(participant, ['participantId', 'participantType', 'participantRole'], 'participant')
    identifier(participant.participantId, 'participantId')
    if (!['USER', 'TEAMOB'].includes(participant.participantType) ||
        !['approver', 'reviewer'].includes(participant.participantRole)) invalid('Unsupported participant type or role.')
    const key = `${participant.participantType}:${participant.participantId}`
    if (participants.has(key)) invalid('A participant may appear only once in a stage.')
    participants.add(key)
  }
  if (stage.config !== undefined) {
    fields(stage.config, ['autoLockEnabled', 'decisionRules', 'isPrivate', 'deadlineCalculateOn', 'readOnlyOnApply'], 'stage config')
    for (const key of ['autoLockEnabled', 'isPrivate', 'readOnlyOnApply']) {
      if (stage.config[key] !== undefined && typeof stage.config[key] !== 'boolean') invalid(`${key} must be boolean.`)
    }
    if (stage.config.deadlineCalculateOn !== undefined &&
        (!Number.isSafeInteger(stage.config.deadlineCalculateOn) || stage.config.deadlineCalculateOn < 0)) {
      invalid('deadlineCalculateOn must be a nonnegative safe integer.')
    }
    if (stage.config.decisionRules !== undefined && stage.config.decisionRules !== null &&
        stage.config.decisionRules !== 'onlyOneDecisionRequired') invalid('Unsupported decisionRules.')
  }
  if (stage.triggers !== undefined) {
    array(stage.triggers, 'triggers', 0, 10)
    stage.triggers.forEach(validateTrigger)
  }
  if (stage.deadlineDate !== undefined && stage.deadlineDate !== null) {
    if (typeof stage.deadlineDate !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(stage.deadlineDate) ||
        !Number.isFinite(Date.parse(stage.deadlineDate)) ||
        new Date(stage.deadlineDate).toISOString().slice(0, 19) !== stage.deadlineDate.slice(0, 19)) {
      invalid('deadlineDate must be a valid UTC ISO 8601 date-time.')
    }
  }
  if (stage.deadlineBusinessDays !== undefined && stage.deadlineBusinessDays !== null &&
      (!Number.isFinite(stage.deadlineBusinessDays) || stage.deadlineBusinessDays < 0 || stage.deadlineBusinessDays > 3650)) {
    invalid('deadlineBusinessDays must be null or a number from 0 to 3650.')
  }
  if (stage.deadlineTimeOfDay !== undefined) validateTime(stage.deadlineTimeOfDay)
  if (stage.customMessage !== undefined && (typeof stage.customMessage !== 'string' || stage.customMessage.length > 500)) {
    invalid('customMessage must be a string of at most 500 characters.')
  }
}

function validatePaths (paths) {
  array(paths, 'paths', 1, 50)
  uniqueIds(paths.map(path => path?.pathId), 'path IDs')
  const stageIds = new Set()
  let participantCount = 0
  for (const path of paths) {
    fields(path, ['pathId', 'name', 'stages'], 'path')
    if (path.name !== undefined) text(path.name, 'path name', 256, true)
    array(path.stages, 'stages', 1, 100)
    const stages = new Map()
    for (const stage of path.stages) {
      validateStage(stage, path.pathId)
      if (stageIds.has(stage.stageId)) invalid('stageId must be unique across all paths.')
      stageIds.add(stage.stageId)
      stages.set(stage.stageId, stage)
      participantCount += stage.participants.length
    }
    const roots = path.stages.filter(stage => !stage.parentIds?.length)
    if (roots.length !== 1) invalid('Each path must have exactly one first stage.')
    const children = new Map()
    for (const stage of path.stages) {
      const parent = stage.parentIds?.[0]
      if (parent) {
        if (!stages.has(parent) || parent === stage.stageId || children.has(parent)) invalid('Stage dependencies must form a single chain in the same path.')
        children.set(parent, stage.stageId)
      }
      for (const trigger of stage.triggers ?? []) {
        if ((trigger.when === 'onCreate') === Boolean(parent)) invalid('Trigger activation must agree with stage ordering.')
        const refs = trigger.parameters?.stages ?? []
        if (trigger.when === 'onCreate' && refs.length) invalid('onCreate must not reference other stages.')
        if (trigger.when === 'onStagesComplete' && !refs.length) invalid('onStagesComplete requires stage references.')
        if (refs.some(ref => ref === stage.stageId || !stages.has(ref))) invalid('Trigger references must be in the same path and cannot reference the stage itself.')
      }
    }
    const visited = new Set()
    let next = roots[0].stageId
    while (next && !visited.has(next)) {
      visited.add(next)
      next = children.get(next)
    }
    if (visited.size !== stages.size) invalid('Stage dependencies contain a cycle or disconnected stages.')
    const order = [...visited]
    for (const stage of path.stages) {
      for (const trigger of stage.triggers ?? []) {
        if (trigger.parameters?.stages?.some(ref => order.indexOf(ref) >= order.indexOf(stage.stageId))) {
          invalid('A stage trigger may depend only on earlier stages.')
        }
      }
    }
  }
  if (stageIds.size > 100 || participantCount > 1000) invalid('The proxy permits at most 100 stages and 1000 participant entries per request.')
}

function validateInput (input) {
  const operations = {
    listTemplates: ['operation'],
    getTemplate: ['operation', 'templateId'],
    getApproval: ['operation', 'documentVersionId'],
    createApproval: ['operation', 'documentVersionId', 'templateId', 'submissionId', 'paths']
  }
  object(input, 'request')
  if (!Object.hasOwn(operations, input.operation)) {
    throw new ProxyError(400, 'UNSUPPORTED_OPERATION', 'Unsupported approval operation.')
  }
  fields(input, operations[input.operation], 'request')
  if (input.operation !== 'listTemplates') {
    if (input.operation !== 'getApproval') identifier(input.templateId, 'templateId')
    if (input.operation !== 'getTemplate') identifier(input.documentVersionId, 'documentVersionId')
  }
  if (input.operation === 'createApproval') {
    if (typeof input.submissionId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.submissionId)) {
      invalid('submissionId must be a UUID generated once by the caller.')
    }
    validatePaths(input.paths)
  }
  return input
}

module.exports = {
  ProxyError, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES,
  validateConfig, allowedOrigin, validateInput, validateStage, validateTrigger, identifier, serviceMode
}
