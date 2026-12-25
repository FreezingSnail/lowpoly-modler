/**
 * A2: clearance review on the ACTUAL animated (evaluated) configuration.
 *
 * Shares one sampled clip pose + one skin palette per sample across every
 * part: rigid parts use their posed world matrix, persisted-skinned parts
 * use deformed world vertex positions from the S2/S4 palette evaluator
 * (never rest geometry through the part matrix), so a deforming limb is
 * tested where it actually is. Bounds (AABB distance) prune candidate
 * pair-frames first; only bounded candidates get exact surface tests
 * (`measureSurfacePair`) under explicit pair-frame / triangle budgets.
 *
 * Coverage is explicit: exhausted budgets, truncated samples or a stale
 * generation never produce a false all-clear — the result is `incomplete`
 * and names the untested pair-frames. Intentional contacts (declared
 * pairs with a reason) are reported separately from collisions.
 *
 * Per-sample geometry is delegated to the shared posed-frame snapshot
 * (`resolvePosedFrameSnapshot`), and witness scans use its budget-bounded
 * primitives. Deliberate divergences from the pre-delegation kernel are
 * documented in `docs/planning/2026-12-24-cinematics/evidence/5.9.md`:
 * invalid skin bind and missing skin row are unsupported samples (no rigid
 * or local-as-world fallback), witness scans share the triangle budget,
 * and the snapshot uses an explicit larger face cap.
 */
import type { ProjectDocument, Vec3 } from './document'
import { evaluateLoopClosure, resolveClipTracks } from './animationPose'
import { collectGroupPartIds } from './groupNodes'
import { persistedSkinBind } from './partSkin'
import type { SkinBind } from './skinDeformation'
import {
  measureSurfacePair,
  surfaceAabbDistanceSq,
  surfaceTrianglesFor,
  type SurfaceGeometryNode,
  type SurfaceBounds,
} from './surfaceDistance'
import {
  PosedSurfaceEvidenceError,
  findClosestWitnessFaces,
  findIntersectionWitness,
  resolvePosedFrameSnapshot,
  type PosedSurfaceEvidenceCache,
} from '../scripting/posedSurfaceEvidence'

/** Explicit face cap for animated clearance (historically uncapped). */
export const MAX_ANIMATED_CLEARANCE_FACES_PER_PART = 1_000_000

export type AnimatedClearanceErrorCode = 'invalid-input' | 'cancelled' | 'stale-generation'

export class AnimatedClearanceError extends Error {
  readonly code: AnimatedClearanceErrorCode
  constructor(code: AnimatedClearanceErrorCode, message: string) {
    super(message)
    this.name = 'AnimatedClearanceError'
    this.code = code
  }
}

export type AnimatedClearanceSampleKind = 'step' | 'key' | 'pose-extreme' | 'marker' | 'seam' | 'range-end'

export interface AnimatedClearanceSpec {
  clipId: string
  partIds?: readonly string[]
  start: number
  end: number
  /** >0, may be fractional (between-key samples). */
  step: number
  /** Near threshold in metres: exact gap <= clearance is reported near. Default: tolerance ?? 0. */
  clearance?: number
  /** Touch tolerance in metres (gap <= tolerance counts as contact). Default 0. */
  tolerance?: number
  /** Declared intentional contacts, recorded separately with their reason. */
  intentionalContacts?: readonly { partIds: readonly [string, string]; reason: string }[]
  /** Legacy alias for intentionalContacts pairs (no reason). */
  intendedPairs?: readonly (readonly [string, string])[]
  /** Max distinct candidate pairs exact-tested. Default 2048. */
  maxPairs?: number
  /** Max exact pair-frame tests. Exhaustion => incomplete + named remainder. Default 8192. */
  maxPairFrames?: number
  /** Max sampled frames (step+key+marker+seam). Truncation => incomplete. Default 256. */
  maxSamples?: number
  triangleBudget?: number
  includeKeys?: boolean
  includeMarkers?: boolean
  includeSeams?: boolean
  includePoseExtremes?: boolean
  /** Echoed into the result; a mismatched expected generation rejects (worker path). */
  generation?: number | string
}

export interface AnimatedClearanceOptions {
  signal?: AbortSignal
  isCurrent?: () => boolean
  expectedGeneration?: number | string
  /** Optional shared posed snapshot cache; omitted uses the default posed cache. */
  cache?: PosedSurfaceEvidenceCache | null
}

export type AnimatedClearancePairStatus =
  | 'intersected' | 'unresolved-contact' | 'near' | 'clear' | 'intentional' | 'untested' | 'partial'

export type AnimatedClearanceFindingSeverity = 'collision' | 'contact' | 'near' | 'intentional'

export interface AnimatedClearancePairRow {
  partIds: [string, string]
  intentional: boolean
  intentionalReason: string | null
  status: AnimatedClearancePairStatus
  /** 'clear' only when every candidate frame was exact-tested. */
  tested: boolean
  minGapM: number | null
  worstFrame: number | null
  firstFrame: number | null
  intersectionFrames: number[]
  nearFrames: number[]
  contactFrames: number[]
  boundsCandidateFrames: number[]
  exactTestedFrames: number[]
  untestedFrames: number[]
  faceIds: string[]
  point: Vec3 | null
  skinnedPartIds: string[]
}

export interface AnimatedClearanceFinding {
  kind: 'intersection' | 'unresolved-contact' | 'near' | 'intentional-contact'
  severity: AnimatedClearanceFindingSeverity
  frame: number
  partIds: [string, string]
  faceIds: string[]
  gapM: number
  point: Vec3 | null
  reason: string | null
}

export interface AnimatedClearanceFindingCounts {
  intersections: number
  unresolvedContacts: number
  near: number
  intentionalContacts: number
}

export interface AnimatedClearanceReview {
  clipId: string
  generation: number | string | null
  status: 'complete' | 'incomplete'
  partial: boolean
  samples: { frame: number; kinds: AnimatedClearanceSampleKind[] }[]
  /** Frames dropped by maxSamples (untested remainder). */
  untestedFrames: number[]
  pairs: AnimatedClearancePairRow[]
  findings: AnimatedClearanceFinding[]
  intentional: AnimatedClearanceFinding[]
  /** Non-intentional contacts (gap <= tolerance, no intersection) — separate from intentional. */
  unresolvedContacts: AnimatedClearanceFinding[]
  counts: AnimatedClearanceFindingCounts
  firstCollision: { frame: number; partIds: [string, string]; faceIds: string[]; point: Vec3 | null } | null
  /** Earliest unresolved contact (frame, then pair ids); null when none. Never an intentional contact. */
  firstContact: { frame: number; partIds: [string, string]; faceIds: string[]; gapM: number; point: Vec3 | null } | null
  coverage: {
    candidatePairFrames: number
    boundsTestedPairFrames: number
    exactTestedPairFrames: number
    untestedPairFrames: number
    distinctCandidatePairs: number
    budgets: { maxPairs: number; maxPairFrames: number; maxSamples: number; triangleBudget: number; triangleChecksUsed: number }
    incompleteReasons: string[]
    counts: AnimatedClearanceFindingCounts
    /** Named untested remainder: pair (or null = all pairs) + frames + reason. */
    untested: { partIds: [string, string] | null; frames: number[]; reason: string }[]
  }
  skipped: { partId?: string; pair?: [string, string]; reason: string }[]
  loopClosed: boolean
}

function pairKeyIds(a: string, b: string): [string, string] { return a < b ? [a, b] : [b, a] }

/** Translate posed snapshot errors into the clearance error vocabulary. */
function fromPosedError(error: unknown): never {
  if (error instanceof PosedSurfaceEvidenceError) {
    if (error.code === 'cancelled') {
      throw new AnimatedClearanceError('cancelled', 'Animated clearance review cancelled')
    }
    if (error.code === 'stale-revision') {
      throw new AnimatedClearanceError('stale-generation', 'Animated clearance review is stale (generation moved on)')
    }
    throw new AnimatedClearanceError('invalid-input', error.message)
  }
  throw error
}

export function reviewAnimatedClearance(
  document: ProjectDocument,
  spec: AnimatedClearanceSpec,
  options: AnimatedClearanceOptions = {},
): AnimatedClearanceReview {
  const fail = (code: AnimatedClearanceErrorCode, msg: string): never => { throw new AnimatedClearanceError(code, msg) }
  if (options.signal?.aborted) fail('cancelled', 'Animated clearance review cancelled')
  if (options.expectedGeneration !== undefined && spec.generation !== undefined && options.expectedGeneration !== spec.generation) {
    fail('stale-generation', `Stale clearance generation: expected ${String(options.expectedGeneration)}, got ${String(spec.generation)}`)
  }
  const checkCurrent = () => {
    if (options.signal?.aborted) fail('cancelled', 'Animated clearance review cancelled')
    if (options.isCurrent !== undefined && !options.isCurrent()) fail('stale-generation', 'Animated clearance review is stale (generation moved on)')
  }
  const foundClip = document.clips.find((c) => c.id === spec.clipId)
  if (!foundClip) fail('invalid-input', `unknown clip "${spec.clipId}"`)
  const clip = foundClip!
  if (![spec.start, spec.end].every(Number.isFinite) || !(spec.step > 0) || !Number.isFinite(spec.step)
    || spec.start < 0 || spec.end < spec.start || spec.end > clip.endFrame) {
    fail('invalid-input', 'invalid animated-clearance frame range')
  }
  const tolerance = spec.tolerance ?? 0
  const clearance = spec.clearance ?? tolerance
  for (const [label, v] of [['tolerance', tolerance], ['clearance', clearance]] as const) {
    if (!Number.isFinite(v) || v < 0) fail('invalid-input', `${label} must be finite and >= 0`)
  }
  const maxPairs = Math.max(1, Math.floor(spec.maxPairs ?? 2048))
  const maxPairFrames = Math.max(0, Math.floor(spec.maxPairFrames ?? 8192))
  const maxSamples = Math.max(1, Math.floor(spec.maxSamples ?? 256))
  const triangleBudgetTotal = Math.max(0, Math.floor(spec.triangleBudget ?? 2_000_000))
  const nearThreshold = Math.max(tolerance, clearance)

  // Resolve parts (groups expand), sorted for determinism.
  const partById = new Map(document.parts.map((p) => [p.id, p]))
  const skipped: AnimatedClearanceReview['skipped'] = []
  const ids = new Set<string>()
  for (const id of spec.partIds ?? document.parts.map((p) => p.id)) {
    if (document.groups.some((g) => g.id === id)) for (const pid of collectGroupPartIds(document, id)) ids.add(pid)
    else if (partById.has(id)) ids.add(id)
    else skipped.push({ partId: id, reason: 'unknown-part-or-group' })
  }
  const parts = [...ids].map((id) => partById.get(id)!).sort((a, b) => a.id.localeCompare(b.id))
  if (parts.length > 128) fail('invalid-input', 'Narrow the review to 128 parts')

  // Persisted skin binds identify skinned rows; invalid binds remain unsupported
  // samples in the posed snapshot (no rigid fallback) and are named in `skipped`.
  const binds = new Map<string, SkinBind>()
  for (const part of parts) {
    const result = persistedSkinBind(document, part.id)
    if (result === null) continue
    if (result.ok) binds.set(part.id, result.bind)
    else skipped.push({ partId: part.id, reason: `invalid-skin-bind: ${result.errors[0]?.code ?? 'unknown'}` })
  }
  const notedSkips = new Set(skipped.map((s) => `${s.partId ?? ''}:${s.reason}`))
  const noteSkipped = (partId: string, reason: string): void => {
    const key = `${partId}:${reason}`
    if (notedSkips.has(key)) return
    notedSkips.add(key)
    skipped.push({ partId, reason })
    incompleteReasons.push(`skipped ${partId}: ${reason}`)
  }

  // Samples: step grid + keys/extremes + markers + seams + range ends, deduped.
  const byFrame = new Map<number, Set<AnimatedClearanceSampleKind>>()
  const add = (frame: number, kind: AnimatedClearanceSampleKind) => {
    if (!Number.isFinite(frame) || frame < spec.start || frame > spec.end) return
    const key = Math.round(frame * 1e9) / 1e9
    let set = byFrame.get(key)
    if (set === undefined) { set = new Set(); byFrame.set(key, set) }
    set.add(kind)
  }
  for (let f = spec.start; f <= spec.end + 1e-9; f += spec.step) add(Math.min(f, spec.end), 'step')
  add(spec.start, 'range-end'); add(spec.end, 'range-end')
  const resolvedTracks = resolveClipTracks(document, clip)
  if (spec.includeKeys !== false) for (const t of clip.tracks) for (const k of t.keys) add(k.frame, 'key')
  if (spec.includePoseExtremes !== false) for (const t of clip.tracks) for (const k of t.keys) add(k.frame, 'pose-extreme')
  if (spec.includeMarkers !== false) for (const m of clip.markers ?? []) add(m.frame, 'marker')
  if (spec.includeSeams !== false) { if (clip.loop) { add(0, 'seam'); add(clip.endFrame, 'seam') } add(clip.endFrame, 'seam') }
  const allSamples = [...byFrame.entries()].sort((a, b) => a[0] - b[0])
    .map(([frame, kinds]) => ({ frame, kinds: [...kinds].sort() as AnimatedClearanceSampleKind[] }))
  const samples = allSamples.slice(0, maxSamples)
  const untestedFrames = allSamples.slice(maxSamples).map((s) => s.frame)
  const incompleteReasons: string[] = []
  if (untestedFrames.length > 0) incompleteReasons.push(`maxSamples=${maxSamples} truncated ${untestedFrames.length} frame(s): ${untestedFrames[0]}..${untestedFrames[untestedFrames.length - 1]}`)
  for (const s of skipped) incompleteReasons.push(`skipped ${s.partId ?? s.pair?.join('::')}: ${s.reason}`)

  const intentionalMap = new Map<string, string>()
  for (const c of spec.intentionalContacts ?? []) intentionalMap.set(pairKeyIds(c.partIds[0], c.partIds[1]).join('\u0000'), c.reason)
  for (const [a, b] of spec.intendedPairs ?? []) {
    const k = pairKeyIds(a, b).join('\u0000')
    if (!intentionalMap.has(k)) intentionalMap.set(k, 'intended-pair')
  }

  const budget = { remaining: triangleBudgetTotal }
  const loopClosed = evaluateLoopClosure(document, clip, resolvedTracks).closed

  interface FrameGeom {
    nodes: Map<string, SurfaceGeometryNode>
    faceIds: Map<string, string[]>
    bounds: Map<string, SurfaceBounds>
  }
  // Per-sample evaluated geometry comes from the shared posed-frame snapshot.
  // `reviewAnimatedClearance` has no document revision parameter, so the
  // snapshot revision pin is 0 and the content digest in the snapshot cache
  // key guards against mutated documents; clip/frame sampling is composed
  // (nested -> base -> layers -> constraints) as in render/workspace poses.
  const sortedPartIds = parts.map((p) => p.id).sort()
  const framesGeom: { frame: number; geom: FrameGeom }[] = []
  for (const sample of samples) {
    checkCurrent()
    let snapshot
    try {
      snapshot = resolvePosedFrameSnapshot(
        document,
        { kind: 'clip', revision: 0, clipId: clip.id, frame: sample.frame },
        sortedPartIds,
        {
          maxFacesPerPart: MAX_ANIMATED_CLEARANCE_FACES_PER_PART,
          signal: options.signal,
          isCurrent: options.isCurrent,
          cache: options.cache,
        },
      )
    } catch (error) {
      fromPosedError(error)
    }
    const nodes = new Map<string, SurfaceGeometryNode>()
    const faceIds = new Map<string, string[]>()
    const bounds = new Map<string, SurfaceBounds>()
    for (const part of parts) {
      const geom = snapshot!.parts.get(part.id)
      if (
        geom === undefined
        || !geom.diagnostic.supported
        || geom.node === null
        || geom.diagnostic.bounds === null
      ) {
        // Posed semantics: unsupported samples are excluded with a named
        // reason, never degraded to rest or rigid geometry.
        noteSkipped(part.id, geom?.diagnostic.reason ?? 'unsupported-sample')
        continue
      }
      if (geom.diagnostic.facesTruncated) {
        noteSkipped(
          part.id,
          `faces-truncated (maxFacesPerPart=${MAX_ANIMATED_CLEARANCE_FACES_PER_PART})`,
        )
      }
      if (geom.diagnostic.skippedFaceCount > 0) {
        noteSkipped(
          part.id,
          `skipped ${geom.diagnostic.skippedFaceCount} posed face(s) (incomplete or degenerate)`,
        )
      }
      nodes.set(part.id, geom.node)
      faceIds.set(part.id, geom.faceIdsByTriangle)
      bounds.set(part.id, geom.diagnostic.bounds)
    }
    framesGeom.push({ frame: sample.frame, geom: { nodes, faceIds, bounds } })
  }

  // Bounds-first candidates, deterministic order (frame asc, pair lexicographic).
  interface Candidate { frame: number; pair: [string, string]; geomIndex: number }
  const candidates: Candidate[] = []
  let boundsTested = 0
  for (let gi = 0; gi < framesGeom.length; gi += 1) {
    const { frame, geom } = framesGeom[gi]!
    for (let i = 0; i < parts.length; i += 1) for (let j = i + 1; j < parts.length; j += 1) {
      const a = parts[i]!, b = parts[j]!
      const ba = geom.bounds.get(a.id)
      const bb = geom.bounds.get(b.id)
      if (ba === undefined || bb === undefined) continue
      boundsTested += 1
      if (surfaceAabbDistanceSq(ba, bb) <= nearThreshold * nearThreshold) {
        candidates.push({ frame, pair: pairKeyIds(a.id, b.id), geomIndex: gi })
      }
    }
  }
  const distinctPairs = [...new Set(candidates.map((c) => c.pair.join('\u0000')))].sort()
  const allowedPairs = new Set(distinctPairs.slice(0, maxPairs))
  if (distinctPairs.length > maxPairs) incompleteReasons.push(`maxPairs=${maxPairs} exceeded by ${distinctPairs.length} candidate pair(s); untested pairs: ${distinctPairs.slice(maxPairs).join(', ')}`)

  const rows = new Map<string, AnimatedClearancePairRow>()
  const rowFor = (pair: [string, string]): AnimatedClearancePairRow => {
    const key = pair.join('\u0000')
    let row = rows.get(key)
    if (row === undefined) {
      const reason = intentionalMap.get(key) ?? null
      row = {
        partIds: pair, intentional: reason !== null, intentionalReason: reason,
        status: 'untested', tested: false, minGapM: null, worstFrame: null, firstFrame: null,
        intersectionFrames: [], nearFrames: [], contactFrames: [], boundsCandidateFrames: [],
        exactTestedFrames: [], untestedFrames: [], faceIds: [], point: null,
        skinnedPartIds: pair.filter((id) => binds.has(id)),
      }
      rows.set(key, row)
    }
    return row
  }
  for (const c of candidates) rowFor(c.pair).boundsCandidateFrames.push(c.frame)

  const untestedList: AnimatedClearanceReview['coverage']['untested'] = []
  if (untestedFrames.length > 0) untestedList.push({ partIds: null, frames: [...untestedFrames], reason: 'maxSamples truncation' })

  let exactTested = 0
  let pairFramesExhausted = false
  let triangleExhausted = false
  let witnessExhausted = false
  const findings: AnimatedClearanceFinding[] = []

  for (const cand of candidates) {
    const row = rowFor(cand.pair)
    const key = cand.pair.join('\u0000')
    if (!allowedPairs.has(key)) { row.untestedFrames.push(cand.frame); continue }
    if (pairFramesExhausted || triangleExhausted || exactTested >= maxPairFrames) {
      if (!pairFramesExhausted && !triangleExhausted) { pairFramesExhausted = true; incompleteReasons.push(`maxPairFrames=${maxPairFrames} exhausted`) }
      row.untestedFrames.push(cand.frame)
      continue
    }
    checkCurrent()
    const geom = framesGeom[cand.geomIndex]!.geom
    const na = geom.nodes.get(cand.pair[0])!, nb = geom.nodes.get(cand.pair[1])!
    const m = measureSurfacePair(na, nb, budget, { detectIntersection: true })
    exactTested += 1
    row.exactTestedFrames.push(cand.frame)
    if (!m.complete) {
      triangleExhausted = true
      incompleteReasons.push('triangleBudget exhausted')
      row.untestedFrames.push(cand.frame)
      skipped.push({ pair: cand.pair, reason: 'triangle-budget-exhausted' })
      continue
    }
    const gap = m.intersectionPoint ? 0 : Math.sqrt(Math.max(0, m.distanceSq))
    if (row.minGapM === null || gap < row.minGapM) { row.minGapM = gap; row.worstFrame = cand.frame }
    let faces: string[] = []
    let point: Vec3 | null = m.intersectionPoint ? { x: m.intersectionPoint.x, y: m.intersectionPoint.y, z: m.intersectionPoint.z } : (m.point ? { x: m.point.x, y: m.point.y, z: m.point.z } : null)
    // Witness scans share the same triangle budget as exact tests (posed
    // surface evidence semantics) instead of unbounded re-scans.
    if (m.intersectionPoint) {
      const witness = findIntersectionWitness(
        surfaceTrianglesFor(na), surfaceTrianglesFor(nb),
        geom.faceIds.get(cand.pair[0]) ?? [], geom.faceIds.get(cand.pair[1]) ?? [],
        budget, false,
      )
      faces = witness.faceIds
      if (witness.point !== null) point = witness.point
      if (!witness.complete) {
        witnessExhausted = true
        incompleteReasons.push(`witness scan incomplete for pair ${cand.pair.join('::')} (triangle budget exhausted)`)
        skipped.push({ pair: cand.pair, reason: 'witness-budget-exhausted' })
      }
    } else if (gap <= nearThreshold) {
      const witness = findClosestWitnessFaces(
        surfaceTrianglesFor(na), surfaceTrianglesFor(nb),
        geom.faceIds.get(cand.pair[0]) ?? [], geom.faceIds.get(cand.pair[1]) ?? [],
        budget,
      )
      faces = witness.faceIds
      if (!witness.complete) {
        witnessExhausted = true
        incompleteReasons.push(`witness scan incomplete for pair ${cand.pair.join('::')} (triangle budget exhausted)`)
        skipped.push({ pair: cand.pair, reason: 'witness-budget-exhausted' })
      }
    }
    if (m.intersectionPoint) {
      row.intersectionFrames.push(cand.frame)
      row.firstFrame ??= cand.frame
      if (row.faceIds.length === 0 && faces.length > 0) row.faceIds = faces
      if (row.point === null) row.point = point
      findings.push({ kind: row.intentional ? 'intentional-contact' : 'intersection', severity: row.intentional ? 'intentional' : 'collision', frame: cand.frame, partIds: cand.pair, faceIds: faces, gapM: 0, point, reason: row.intentionalReason })
    } else if (gap <= tolerance) {
      row.contactFrames.push(cand.frame)
      row.firstFrame ??= cand.frame
      if (row.faceIds.length === 0 && faces.length > 0) row.faceIds = faces
      if (row.point === null) row.point = point
      findings.push(row.intentional
        ? { kind: 'intentional-contact', severity: 'intentional', frame: cand.frame, partIds: cand.pair, faceIds: faces, gapM: gap, point, reason: row.intentionalReason }
        : { kind: 'unresolved-contact', severity: 'contact', frame: cand.frame, partIds: cand.pair, faceIds: faces, gapM: gap, point, reason: null })
    } else if (gap <= clearance) {
      row.nearFrames.push(cand.frame)
      if (!row.intentional) findings.push({ kind: 'near', severity: 'near', frame: cand.frame, partIds: cand.pair, faceIds: faces, gapM: gap, point, reason: null })
    }
  }

  // Aggregate untested pair-frames, finalize statuses.
  for (const row of rows.values()) {
    row.untestedFrames = [...new Set(row.untestedFrames)].sort((a, b) => a - b)
    const fullyTested = row.boundsCandidateFrames.length > 0 && row.untestedFrames.length === 0
    row.tested = fullyTested
    if (row.intentional && (row.intersectionFrames.length > 0 || row.contactFrames.length > 0)) row.status = 'intentional'
    else if (row.intersectionFrames.length > 0) row.status = 'intersected'
    else if (row.contactFrames.length > 0) row.status = 'unresolved-contact'
    else if (row.nearFrames.length > 0) row.status = fullyTested ? 'near' : 'partial'
    else if (!fullyTested) row.status = row.exactTestedFrames.length > 0 ? 'partial' : 'untested'
    else row.status = 'clear'
    if (row.untestedFrames.length > 0) {
      untestedList.push({ partIds: row.partIds, frames: [...row.untestedFrames], reason: !allowedPairs.has(row.partIds.join('\u0000')) ? 'maxPairs truncation' : (triangleExhausted ? 'triangle budget exhausted' : 'maxPairFrames exhausted') })
    }
  }
  if (pairFramesExhausted) incompleteReasons.push('untested pair-frames remain after maxPairFrames exhaustion')

  const kindOrder = { intersection: 0, 'unresolved-contact': 1, near: 2, 'intentional-contact': 3 } as const
  findings.sort((a, b) => a.frame - b.frame || kindOrder[a.kind] - kindOrder[b.kind] || a.partIds[0].localeCompare(b.partIds[0]) || a.partIds[1].localeCompare(b.partIds[1]))
  const intentional = findings.filter((f) => f.kind === 'intentional-contact')
  const unresolvedContacts = findings.filter((f) => f.kind === 'unresolved-contact')
  const collisions = findings.filter((f) => f.kind === 'intersection')
  const counts: AnimatedClearanceFindingCounts = {
    intersections: collisions.length,
    unresolvedContacts: unresolvedContacts.length,
    near: findings.filter((f) => f.kind === 'near').length,
    intentionalContacts: intentional.length,
  }
  const sortedPairs = [...rows.values()].sort((a, b) => a.partIds[0].localeCompare(b.partIds[0]) || a.partIds[1].localeCompare(b.partIds[1]))
  const untestedPairFrames = candidates.reduce((n, c) => n + (rows.get(c.pair.join('\u0000'))?.untestedFrames.includes(c.frame) ? 1 : 0), 0)
  const incomplete = incompleteReasons.length > 0 || untestedFrames.length > 0 || untestedPairFrames > 0 || skipped.length > 0 || witnessExhausted

  checkCurrent()
  return {
    clipId: clip.id,
    generation: spec.generation ?? null,
    status: incomplete ? 'incomplete' : 'complete',
    partial: incomplete,
    samples,
    untestedFrames,
    pairs: sortedPairs,
    findings,
    intentional,
    unresolvedContacts,
    counts,
    firstCollision: collisions.length > 0 ? { frame: collisions[0]!.frame, partIds: collisions[0]!.partIds, faceIds: collisions[0]!.faceIds, point: collisions[0]!.point } : null,
    firstContact: unresolvedContacts.length > 0 ? { frame: unresolvedContacts[0]!.frame, partIds: unresolvedContacts[0]!.partIds, faceIds: unresolvedContacts[0]!.faceIds, gapM: unresolvedContacts[0]!.gapM, point: unresolvedContacts[0]!.point } : null,
    coverage: {
      candidatePairFrames: candidates.length,
      boundsTestedPairFrames: boundsTested,
      exactTestedPairFrames: exactTested,
      untestedPairFrames,
      distinctCandidatePairs: distinctPairs.length,
      budgets: { maxPairs, maxPairFrames, maxSamples, triangleBudget: triangleBudgetTotal, triangleChecksUsed: triangleBudgetTotal - budget.remaining },
      incompleteReasons: [...new Set(incompleteReasons)],
      counts,
      untested: untestedList,
    },
    skipped,
    loopClosed,
  }
}

/** Reject a worker/result payload whose generation does not match the request. */
export function assertAnimatedClearanceFresh(
  result: AnimatedClearanceReview,
  expectedGeneration: number | string | undefined,
): AnimatedClearanceReview {
  if (expectedGeneration !== undefined && result.generation !== expectedGeneration) {
    throw new AnimatedClearanceError('stale-generation', `Stale animated clearance result: expected generation ${String(expectedGeneration)}, got ${String(result.generation)}`)
  }
  return result
}
