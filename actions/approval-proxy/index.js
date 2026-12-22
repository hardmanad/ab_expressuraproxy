const { randomUUID } = require('node:crypto')
const createLogger = require('@adobe/aio-lib-core-logging')
const { validateInvocation } = require('./authentication')
const { readBody } = require('./transport')
const { tenantToken, assertTenantOperation } = require('../tenancy')
const { resolveWorkfrontTenant } = require('../workfront-proxy/tenant-setup')
const { time, withTimingContext, setTimingContext } = require('../timing')
const { withStorageCapabilityCache } = require('../workfront-proxy/storage')
const {
  ProxyError, MAX_REQUEST_BYTES,
  validateConfig, allowedOrigin, validateInput, validateStage, validateTrigger, identifier, serviceMode
} = require('./validation')

const ALLOWED_HEADERS = ['content-type', 'authorization', 'x-gw-ims-org-id', 'x-workfront-access-token']
const OPERATIONS = ['listTemplates', 'getTemplate', 'getApproval', 'createApproval']

function headersOf (params) {
  const headers = params.__ow_headers
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return {}
  return Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))
}

function response (statusCode, body, origin, config) {
  const headers = {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    Vary: 'Origin'
  }
  if (allowedOrigin(origin, Array.isArray(config.origins) ? config.origins : [])) {
    headers['Access-Control-Allow-Origin'] = origin
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS'
    headers['Access-Control-Allow-Headers'] = ALLOWED_HEADERS.join(', ')
  }
  return { statusCode, headers, body }
}

function errorResponse (error, requestId, origin, config) {
  const body = {
    requestId,
    error: {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      reconciliationRequired: error.reconciliationRequired
    }
  }
  for (const key of ['upstreamStatus', 'upstreamCode', 'retryAfterSeconds', 'approval', 'submissionId']) {
    if (error[key] !== undefined) body.error[key] = error[key]
  }
  return response(error.status, body, origin, config)
}

function unexpectedResponse (status) {
  return new ProxyError(502, 'UPSTREAM_RESPONSE_INVALID', 'The approval service returned an unexpected response.',
    { upstreamStatus: status, retryable: true })
}

function outcomeUnknown (status, submissionId) {
  return new ProxyError(502, 'APPROVAL_OUTCOME_UNKNOWN',
    'Creation may have succeeded. Use getApproval to reconcile before another submission; do not re-upload the document.',
    { upstreamStatus: status, submissionId, reconciliationRequired: true })
}

function checkRequest (params, config) {
  validateConfig(config)
  const headers = headersOf(params)
  const origin = headers.origin
  if (origin !== undefined && !allowedOrigin(origin, config.origins)) {
    throw new ProxyError(403, 'ORIGIN_NOT_ALLOWED', 'The caller origin is not allowed.')
  }
  if (params.__ow_path || params.__ow_query) {
    throw new ProxyError(400, 'INVALID_INPUT', 'Paths and query parameters are not supported.')
  }
  const method = params.__ow_method?.toLowerCase()
  if (method === 'options') {
    if (!origin || headers['access-control-request-method']?.toUpperCase() !== 'POST') {
      throw new ProxyError(400, 'INVALID_PREFLIGHT', 'Preflight requires an allowed origin and the POST method.')
    }
    const requested = headers['access-control-request-headers']
    if (requested !== undefined && (typeof requested !== 'string' ||
        requested.split(',').some(value => !ALLOWED_HEADERS.includes(value.trim().toLowerCase())))) {
      throw new ProxyError(400, 'INVALID_PREFLIGHT', 'Preflight contains unsupported request headers.')
    }
    return null
  }
  if (method !== 'post') throw new ProxyError(405, 'METHOD_NOT_ALLOWED', 'Only POST and OPTIONS are supported.')
  if (typeof headers.authorization !== 'string' || !/^Bearer [^\s\u0000-\u001f\u007f]+$/i.test(headers.authorization) ||
      headers.authorization.length > 8192 || typeof headers['x-gw-ims-org-id'] !== 'string' ||
      !/^[^\s\u0000-\u001f\u007f]{1,256}$/.test(headers['x-gw-ims-org-id'])) {
    throw new ProxyError(401, 'INVOCATION_AUTH_REQUIRED', 'An Adobe IMS bearer token and x-gw-ims-org-id are required.')
  }
  const token = headers['x-workfront-access-token']
  if (typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+={0,2}$/.test(token) || token.length > 8192) {
    throw new ProxyError(401, 'WORKFRONT_TOKEN_REQUIRED', 'X-Workfront-Access-Token must contain the raw Workfront token, without a Bearer prefix.')
  }
  if (typeof headers['content-type'] !== 'string' || !/^application\/json(?:\s*;.*)?$/i.test(headers['content-type'])) {
    throw new ProxyError(415, 'JSON_REQUIRED', 'Content-Type must be application/json.')
  }
  if (typeof params.__ow_body !== 'string') {
    throw new ProxyError(400, 'INVALID_INPUT', 'A raw JSON request body is required.')
  }
  if (params.__ow_body.length > Math.ceil(MAX_REQUEST_BYTES / 3) * 4) {
    throw new ProxyError(413, 'REQUEST_TOO_LARGE', 'The JSON request body exceeds 64 KiB.')
  }
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(params.__ow_body)) {
    throw new ProxyError(400, 'INVALID_INPUT', 'The Runtime body must be base64-encoded JSON.')
  }
  const bytes = Buffer.from(params.__ow_body, 'base64')
  if (bytes.length > MAX_REQUEST_BYTES) throw new ProxyError(413, 'REQUEST_TOO_LARGE', 'The JSON request body exceeds 64 KiB.')
  let body
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof TypeError)) throw error
    throw new ProxyError(400, 'INVALID_INPUT', 'The request must contain valid UTF-8 JSON.')
  }
  return validateInput(body)
}

function logResult (logger, input, requestId, started, result) {
  logger.info(JSON.stringify({
    requestId,
    operation: OPERATIONS.includes(input?.operation) ? input.operation : 'invalid',
    durationMs: Date.now() - started,
    status: result.statusCode,
    code: result.body.error?.code
  }))
}

function normalizeError (error, logger, requestId) {
  if (error instanceof ProxyError) return error
  logger.error(JSON.stringify({ requestId, code: 'INTERNAL_ERROR' }))
  return new ProxyError(500, 'INTERNAL_ERROR', 'The approval proxy could not complete the request.')
}

function redact (result, params) {
  const headers = headersOf(params)
  const tokens = [headers['x-workfront-access-token'], headers.authorization?.replace(/^Bearer /i, '')]
    .filter(value => typeof value === 'string' && value.length)
  function clean (value) {
    if (typeof value === 'string') {
      for (const token of tokens) value = value.split(token).join('[REDACTED]')
      return value
    }
    if (Array.isArray(value)) return value.map(clean)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clean(item)]))
    return value
  }
  return { ...result, body: clean(result.body) }
}

function isObject (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function upstreamId (value, status) {
  try {
    identifier(value, 'upstream identifier')
  } catch (error) {
    if (!(error instanceof ProxyError)) throw error
    throw unexpectedResponse(status)
  }
}

function approvalDetails (data, documentVersionId, status) {
  if (!isObject(data)) throw unexpectedResponse(status)
  const result = { documentVersionId, approvalExists: false }
  if (data.approvalGuid !== undefined && data.approvalGuid !== null) {
    upstreamId(data.approvalGuid, status)
    result.approvalExists = true
    result.approvalGuid = data.approvalGuid
    if (typeof data.status !== 'string' || !data.status.length || data.status.length > 128) throw unexpectedResponse(status)
    result.status = data.status
    if (data.templateId !== undefined && data.templateId !== null) {
      upstreamId(data.templateId, status)
      result.templateId = data.templateId
    }
  }
  for (const key of ['isApprovalActive', 'isEsmAsset', 'frameSyncStatus']) {
    if (data[key] !== undefined) {
      if (typeof data[key] !== 'boolean' && !(key === 'frameSyncStatus' && data[key] === null)) throw unexpectedResponse(status)
      result[key] = data[key]
    }
  }
  if (data.userInfo !== undefined) {
    if (!isObject(data.userInfo)) throw unexpectedResponse(status)
    result.userInfo = {}
    for (const key of ['isEditable', 'hasLicenseAccess']) {
      if (data.userInfo[key] !== undefined) {
        if (typeof data.userInfo[key] !== 'boolean' && data.userInfo[key] !== null) throw unexpectedResponse(status)
        result.userInfo[key] = data.userInfo[key]
      }
    }
  }
  if (!result.approvalExists && !['isApprovalActive', 'isEsmAsset', 'frameSyncStatus', 'userInfo'].some(key => Object.hasOwn(result, key))) {
    throw unexpectedResponse(status)
  }
  return result
}

function templateDetails (data, templateId, status) {
  if (!isObject(data) || data.templateId !== templateId || typeof data.name !== 'string' ||
      (!Array.isArray(data.paths) && !Array.isArray(data.stages))) throw unexpectedResponse(status)
  const result = { templateId, name: data.name }
  function structure (nodes) {
    if (!Array.isArray(nodes)) throw unexpectedResponse(status)
    return nodes.map(node => {
      if (!isObject(node)) throw unexpectedResponse(status)
      upstreamId(node.stageId, status)
      const item = { stageId: node.stageId }
      if (node.parentIds !== undefined) {
        if (!Array.isArray(node.parentIds)) throw unexpectedResponse(status)
        node.parentIds.forEach(id => upstreamId(id, status))
        item.parentIds = node.parentIds
      }
      if (node.triggers !== undefined) {
        if (!Array.isArray(node.triggers)) throw unexpectedResponse(status)
        node.triggers.forEach(validateTrigger)
        item.triggers = node.triggers
      }
      return item
    })
  }
  function stages (values) {
    if (!Array.isArray(values)) throw unexpectedResponse(status)
    return values.map(value => {
      if (!isObject(value) || !Array.isArray(value.participants)) throw unexpectedResponse(status)
      const stage = {}
      for (const key of ['stageId', 'name', 'parentIds', 'config', 'triggers', 'deadlineDate',
        'deadlineBusinessDays', 'deadlineTimeOfDay', 'customMessage', 'pathId']) {
        if (Object.hasOwn(value, key)) stage[key] = value[key]
      }
      stage.participants = value.participants.map(participant => {
        if (!isObject(participant)) throw unexpectedResponse(status)
        return Object.fromEntries(['participantId', 'participantType', 'participantRole']
          .filter(key => Object.hasOwn(participant, key)).map(key => [key, participant[key]]))
      })
      validateStage(stage, stage.pathId, true)
      return stage
    })
  }
  try {
    if (data.assetType !== undefined) {
      if (data.assetType !== 'DOCV') throw unexpectedResponse(status)
      result.assetType = data.assetType
    }
    if (data.stages !== undefined) result.stages = stages(data.stages)
    if (data.structure !== undefined) result.structure = structure(data.structure)
    if (data.paths !== undefined) {
      if (!Array.isArray(data.paths)) throw unexpectedResponse(status)
      result.paths = data.paths.map(path => {
        if (!isObject(path)) throw unexpectedResponse(status)
        upstreamId(path.pathId, status)
        const item = { pathId: path.pathId }
        if (path.name !== undefined) {
          if (typeof path.name !== 'string') throw unexpectedResponse(status)
          item.name = path.name
        }
        if (path.stages !== undefined) item.stages = stages(path.stages)
        if (path.structure !== undefined) item.structure = structure(path.structure)
        return item
      })
    }
  } catch (error) {
    if (!(error instanceof ProxyError)) throw error
    throw unexpectedResponse(status)
  }
  return result
}

function businessCode (data) {
  const code = data?.response?.code ?? data?.code ?? data?.error_code
  return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : undefined
}

function httpError (status, data, operation, write) {
  const upstreamCode = businessCode(data)
  const options = { upstreamStatus: status, upstreamCode }
  if (status === 401) return new ProxyError(401, 'WORKFRONT_TOKEN_INVALID', 'The Workfront token is invalid or expired.', options)
  if (status === 403) return new ProxyError(403, 'UPSTREAM_PERMISSION_DENIED', 'Workfront denied access to this operation.', options)
  if (status === 404) return new ProxyError(404, operation.includes('Template') ? 'TEMPLATE_NOT_FOUND' : 'DOCUMENT_VERSION_NOT_FOUND',
    'The requested resource or connector route was not found.', options)
  if (status === 429) {
    return new ProxyError(429, 'UPSTREAM_RATE_LIMITED', 'The approval service rate limit was reached.', { ...options, retryable: true })
  }
  if (upstreamCode === 'FRAME_ASSET_NOT_READY' && [400, 409].includes(status)) {
    return new ProxyError(409, 'FRAME_ASSET_NOT_READY', 'The document is still synchronizing with Frame.io.', { ...options, retryable: true })
  }
  if (write && (status >= 500 || status === 408 || (status === 409 && !upstreamCode))) return outcomeUnknown(status)
  if (status >= 500) return new ProxyError(503, 'UPSTREAM_UNAVAILABLE', 'The approval service is unavailable.', { ...options, retryable: true })
  return new ProxyError(status >= 400 && status < 500 ? status : 502, 'UPSTREAM_REJECTED', 'The approval service rejected the operation.', options)
}

function createAction (config, dependencies = {}) {
  const fetch = dependencies.fetch ?? globalThis.fetch
  const validateIMS = dependencies.validateIMS ?? validateInvocation
  const logger = dependencies.logger ?? createLogger('expressuraproxy/approval-proxy', { level: 'debug' })
  return params => withStorageCapabilityCache(() => withTimingContext({ action: 'approval-proxy' }, () => time('action.total', async () => {
    const requestId = randomUUID()
    setTimingContext({ requestId })
    const started = Date.now()
    const origin = headersOf(params).origin
    let input
    let writeAttempted = false
    let writeAccepted = false
    let result
    let host = config.host
    let tracking
    let trackingClaimed = false
    let trackingFinalized = false
    try {
      input = await time('request.validate', () => checkRequest(params, config))
      setTimingContext({ requestId, ...input })
      if (!input) {
        result = response(200, { requestId, data: { preflight: true } }, origin, config)
        logResult(logger, input, requestId, started, result)
        return result
      }
      if (dependencies.enforceInstallation) await require('../fixed-installation').assertInstallation(config, dependencies)
      if (require('../service-profile').sharedEngine(config)) {
        if (serviceMode(config) === 'singleTenant') await require('../fixed-installation').assertInstallation(config, dependencies)
        const headers = headersOf(params)
        tenantToken(headers)
        const context = dependencies.verifiedTenantContext ?? await resolveWorkfrontTenant(headers, config, dependencies,
          require('../workfront-proxy').createIdentityServices(headers, config, fetch, requestId))
        if (input.operation === 'createApproval' && require('../tenant-readiness').enabled(config)) {
          if (!dependencies.tenantUploads) {
            await require('../database/routing').submissionReadiness(config, context, dependencies)
            return await require('../database/routing').withSelectedUploads(config, context, { ...dependencies, fetch },
              uploads => createAction(config, { ...dependencies, tenantUploads: uploads, verifiedTenantContext: context })(params))
          }
          tracking = dependencies.tenantUploads ??
            require('../workfront-proxy/tenant-uploads').createTenantUploadService(config, context, { ...dependencies, fetch })
          await tracking.assertActiveConnection()
        } else {
          assertTenantOperation(input, 'approval')
        }
        host = context.host
      } else {
        await validateIMS(headersOf(params))
      }
      const token = headersOf(params)['x-workfront-access-token']
      async function request (route, method = 'GET', body) {
        return time('approval.connector', () => connectorRequest(route, method, body), { method })
      }
      async function connectorRequest (route, method, body) {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), config.timeout)
        try {
          const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json', 'x-request-id': requestId }
          if (body !== undefined) headers['Content-Type'] = 'application/json'
          const res = await fetch(new URL(`https://${host}/unified-approvals-connector/api/v1${route}`), {
            method, headers, redirect: 'manual', credentials: 'omit', signal: controller.signal,
            ...(body === undefined ? {} : { body: JSON.stringify(body) })
          })
          let data
          const content = await readBody(res)
          if (/^application\/(?:json|[a-z0-9.+-]+\+json)(?:\s*;|$)/i.test(res.headers.get('content-type') ?? '')) {
            try {
              data = JSON.parse(content)
            } catch (error) {
              if (!(error instanceof SyntaxError)) throw error
            }
          }
          if (res.status >= 400) {
            const error = httpError(res.status, data, input.operation, method === 'POST')
            const retryAfter = res.headers.get('retry-after')
            if (retryAfter && /^\d{1,5}$/.test(retryAfter)) error.retryAfterSeconds = Number(retryAfter)
            throw error
          }
          if (!res.ok || !isObject(data)) {
            throw method === 'POST' ? outcomeUnknown(res.status) : unexpectedResponse(res.status)
          }
          return { data, status: res.status }
        } catch (error) {
          if (error instanceof ProxyError) {
            if (method === 'POST' && error.code === 'UPSTREAM_RESPONSE_INVALID') throw outcomeUnknown(error.upstreamStatus)
            throw error
          }
          if (method === 'POST') throw outcomeUnknown()
          throw new ProxyError(controller.signal.aborted ? 504 : 503,
            controller.signal.aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNAVAILABLE',
            controller.signal.aborted ? 'The approval service timed out.' : 'The approval service could not be reached.',
            { retryable: true })
        } finally {
          clearTimeout(timer)
        }
      }
      async function getApproval () {
        const res = await request(`/approvals/DOCV/${encodeURIComponent(input.documentVersionId)}`)
        return approvalDetails(res.data, input.documentVersionId, res.status)
      }
      let data
      let statusCode = 200
      if (input.operation === 'listTemplates') {
        const res = await request('/templates?sortBy=name&sortOrder=asc&cursor=0&limit=1000')
        if (!Array.isArray(res.data.templates)) throw unexpectedResponse(res.status)
        if (res.data.templates.length >= 1000 || res.data.nextCursor != null || res.data.hasMore === true ||
            (typeof res.data.total === 'number' && res.data.total > res.data.templates.length)) {
          throw new ProxyError(502, 'TEMPLATE_LIST_INCOMPLETE',
            'Template-list completeness cannot be established; this connector has no documented pagination contract.',
            { upstreamStatus: res.status })
        }
        const ids = new Set()
        data = { templates: res.data.templates.map(template => {
          if (!isObject(template) || typeof template.name !== 'string') throw unexpectedResponse(res.status)
          upstreamId(template.templateId, res.status)
          if (ids.has(template.templateId)) throw unexpectedResponse(res.status)
          ids.add(template.templateId)
          return { templateId: template.templateId, name: template.name }
        }) }
      } else if (input.operation === 'getTemplate') {
        const res = await request(`/templates/${encodeURIComponent(input.templateId)}`)
        data = { template: templateDetails(res.data, input.templateId, res.status) }
      } else if (input.operation === 'getApproval') {
        data = await getApproval()
      } else {
        const current = await getApproval()
        if (current.isApprovalActive === false) throw new ProxyError(409, 'DOCUMENT_VERSION_SUPERSEDED', 'The document version is no longer current.')
        if (current.approvalExists) {
          const approval = Object.fromEntries(['approvalGuid', 'templateId', 'status'].filter(key => Object.hasOwn(current, key)).map(key => [key, current[key]]))
          throw new ProxyError(409, 'APPROVAL_ALREADY_EXISTS', 'This document version already has an approval.', { approval })
        }
        if (current.isApprovalActive !== true || current.userInfo?.isEditable == null ||
            current.userInfo?.hasLicenseAccess == null || current.isEsmAsset === undefined || current.frameSyncStatus === undefined) {
          throw unexpectedResponse(200)
        }
        if (current.userInfo.isEditable !== true || current.userInfo.hasLicenseAccess !== true) {
          throw new ProxyError(403, 'APPROVAL_EDIT_NOT_ALLOWED', 'Approval creation requires edit permission and license access.')
        }
        if (current.isEsmAsset !== true) throw new ProxyError(409, 'WRONG_ASSET_CONTEXT', 'This workflow requires an ESM asset.')
        if (input.paths.some(path => path.stages.some(stage => stage.participants.some(participant => participant.participantType === 'TEAMOB')))) {
          throw new ProxyError(400, 'TEAM_NOT_ALLOWED_ON_ESM', 'Expand teams into individual USER participants for ESM assets.')
        }
        if (tracking) {
          await tracking.claimApproval(input)
          trackingClaimed = true
        }
        writeAttempted = true
        const written = await request(`/approvals/DOCV/${encodeURIComponent(input.documentVersionId)}/stages`, 'POST',
          { templateId: input.templateId, paths: input.paths })
        writeAccepted = true
        const confirmed = await getApproval()
        if (!confirmed.approvalExists || (confirmed.templateId !== undefined && confirmed.templateId !== input.templateId) ||
            (written.data.approvalGuid !== undefined && written.data.approvalGuid !== confirmed.approvalGuid)) {
          throw outcomeUnknown(written.status, input.submissionId)
        }
        data = {
          submissionId: input.submissionId,
          documentVersionId: input.documentVersionId,
          approvalGuid: confirmed.approvalGuid,
          templateId: confirmed.templateId ?? input.templateId,
          status: confirmed.status
        }
        for (const key of ['isEsmAsset', 'frameSyncStatus']) {
          if (Object.hasOwn(confirmed, key)) data[key] = confirmed[key]
        }
        if (tracking) {
          trackingFinalized = true
          await tracking.recordApproval(input, { phase: 'confirmed', approvalGuid: data.approvalGuid, status: data.status })
        }
        statusCode = 201
      }
      result = response(statusCode, { requestId, data }, origin, config)
    } catch (error) {
      let failure = normalizeError(error, logger, requestId)
      if (writeAccepted) failure = outcomeUnknown(failure.upstreamStatus, input.submissionId)
      if (trackingClaimed && !trackingFinalized) {
        try {
          await tracking.recordApproval(input, {
            phase: failure.reconciliationRequired || writeAccepted ? 'unknown' : 'rejected'
          })
        } catch {
          failure = outcomeUnknown(failure.upstreamStatus, input.submissionId)
        }
      }
      if (writeAttempted && failure.code === 'APPROVAL_OUTCOME_UNKNOWN') failure.submissionId = input.submissionId
      if (input?.operation === 'createApproval' && !writeAttempted &&
          ['UPSTREAM_TIMEOUT', 'UPSTREAM_UNAVAILABLE', 'UPSTREAM_RESPONSE_INVALID'].includes(failure.code)) {
        failure.retryable = true
      }
      result = errorResponse(failure, requestId, origin, config)
    }
    logResult(logger, input, requestId, started, result)
    return redact(result, params)
  })))
}

exports.main = params => {
  const config = require('./config.json')
  config.serviceMode ??= 'singleTenant'
  const { clean, databaseSession } = require('../database/routing').runtimeInputs(params, config)
  return createAction(config, { databaseSession, enforceInstallation: true })(clean)
}
exports.createAction = createAction
