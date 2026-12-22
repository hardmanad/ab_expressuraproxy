const { UUID } = require('../workfront-proxy/storage')

function validAuthorityMarker (value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => ['id', 'phase', 'fencedAt'].includes(key)) &&
    UUID.test(value.id ?? '') && ['fenced', 'database'].includes(value.phase) &&
    Number.isSafeInteger(value.fencedAt) && value.fencedAt > 0
}

module.exports = { validAuthorityMarker }
