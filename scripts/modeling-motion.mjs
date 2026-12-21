/** Bounded motion contact and clearance triage using the editor's native kernel. */
export async function analyzeMotion(session, {
  clipId,
  targetIds = [],
  frameRange,
  relativeTo,
  pairs = [],
  tolerance,
  clearance,
  thumbnail = false,
  previewLimit = 4,
} = {}) {
  if (!session || typeof session.call !== 'function') throw new TypeError('session.call required')
  if (!clipId || !frameRange) throw new TypeError('clipId and frameRange required')
  if (!targetIds.length && !pairs.length) throw new TypeError('targetIds or pairs required')
  if (previewLimit !== undefined && (!Number.isSafeInteger(previewLimit) || previewLimit < 0)) throw new TypeError('previewLimit must be a non-negative integer')
  const queryTargets = targetIds.length ? targetIds : [...new Set(pairs.flatMap(pair => pair.partIds ?? []))]
  if (!queryTargets.length) throw new TypeError('motion analysis needs at least one target or pair part id')
  if (queryTargets.length > 16) throw new RangeError('motion analysis targetIds cannot exceed 16')
  const query = { kind: 'motion-analysis', clipId, targetIds: queryTargets, frameRange }
  if (pairs.length) query.pairs = pairs
  if (relativeTo !== undefined) query.relativeTo = relativeTo
  if (tolerance !== undefined) query.tolerance = tolerance
  if (clearance !== undefined) query.clearance = clearance

  const receipt = await session.call('inspect_scene', { query })
  if (receipt?.isError) return { receipt, result: null, previews: [] }
  const result = receipt?.structuredContent
  if (!result || result.kind !== 'motion-analysis') {
    return { receipt, result: null, previews: [], error: 'Expected decoded motion-analysis structuredContent' }
  }

  const frames = [...new Set(result.pairs.map(pair => pair.worstFrame).filter(Number.isInteger))]
    .slice(0, Math.min(4, previewLimit))
  const previews = thumbnail && frames.length
    ? frames.map(frame => ({ frame, targets: [...new Set([
        ...result.pairs.filter(pair => pair.worstFrame === frame).flatMap(pair => pair.partIds),
      ])], thumbnail: true }))
    : []
  return { receipt, result, previews }
}

/** Render only the small set of targeted thumbnail previews suggested by triage. */
export async function renderMotionPreviews(session, triage, { baseRevision } = {}) {
  if (!session || typeof session.call !== 'function') throw new TypeError('session.call required')
  const results = []
  for (const preview of triage?.previews ?? []) {
    const revision = triage?.result?.revision
    const clipId = triage?.result?.clipId
    if (!Number.isSafeInteger(revision) || typeof clipId !== 'string') throw new TypeError('triage result revision and clipId required')
    if (baseRevision !== undefined && baseRevision !== revision) throw new TypeError('baseRevision must match the motion-analysis revision')
    const args = { frame: preview.frame, targetPartIds: preview.targets, clipId, thumbnail: true, baseRevision: revision }
    results.push(await session.call('render_scene', args))
  }
  return results
}
