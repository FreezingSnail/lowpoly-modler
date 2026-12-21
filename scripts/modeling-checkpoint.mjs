/** Portable, caller-owned checkpoint. Contains only identity, revision, generation and bounded IDs. */
const VERSION = 1
const MAX_IDS = 128
const MAX_ID_LENGTH = 160
const MAX_BYTES = 16_384

function validId(value) { return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH }
function normalizeIds(ids) {
  if (!Array.isArray(ids)) throw new TypeError('checkpoint ids must be an array')
  if (ids.length > MAX_IDS || ids.some(id => !validId(id))) throw new RangeError('checkpoint ids exceed bounds')
  return [...new Set(ids)]
}

export function createModelingCheckpoint({ projectName, revision, generation, client, role, ids = [] } = {}) {
  if (![projectName, generation, client, role].every(validId)) throw new TypeError('checkpoint scope identity required')
  if (!Number.isSafeInteger(revision) || revision < 0) throw new TypeError('checkpoint revision required')
  const checkpoint = { version: VERSION, projectName, revision, generation, client, role, ids: normalizeIds(ids) }
  if (Buffer.byteLength(JSON.stringify(checkpoint), 'utf8') > MAX_BYTES) throw new RangeError('checkpoint exceeds size limit')
  return checkpoint
}

/** Refresh current summary before accepting any saved IDs. Returns null on any stale or malformed checkpoint. */
export async function restoreModelingCheckpoint({ checkpoint, refreshSummary, client, role }) {
  try {
    if (Buffer.byteLength(JSON.stringify(checkpoint), 'utf8') > MAX_BYTES) return null
    if (!checkpoint || checkpoint.version !== VERSION || !validId(checkpoint.projectName) || !validId(checkpoint.generation) || !validId(client) || !validId(role)) return null
    if (checkpoint.client !== client || checkpoint.role !== role || !Array.isArray(checkpoint.ids) || checkpoint.ids.length > MAX_IDS || checkpoint.ids.some(id => !validId(id))) return null
    const summary = await refreshSummary()
    if (summary?.isError) return null
    const data = summary?.structuredContent ?? summary
    if (!data || data.projectName !== checkpoint.projectName || data.revision !== checkpoint.revision || data.generation !== checkpoint.generation) return null
    return { projectName: checkpoint.projectName, revision: checkpoint.revision, generation: checkpoint.generation, ids: [...new Set(checkpoint.ids)] }
  } catch { return null }
}
