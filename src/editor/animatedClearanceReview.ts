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
 */
import * as THREE from 'three'
import type { Mesh, ProjectDocument, Vec3 } from './document'
import { evaluateLoopClosure, resolveClipTracks, sampleClipPose } from './animationPose'
import { faceNormal, triangulateFace } from './faceGeometry'
import { buildGroupLookup, createNodeWorldMatrix } from '../scene/sceneMath'
import { collectGroupPartIds } from './groupNodes'
import { persistedSkinBind } from './partSkin'
import {
  evaluateSkinPaletteOnce,
  evaluateSkinPointWithMatrices,
  skinMatricesFromJointWorlds,
  type SkinBind,
} from './skinDeformation'
import {
  createSurfaceGeometryNode,
  createSurfaceLocalTriangleCache,
  measureSurfacePair,
  surfaceAabbDistanceSq,
  surfaceTrianglesFor,
  type SurfaceGeometryNode,
} from './surfaceDistance'
import { triangleIntersectionPoint } from '../scripting/sceneIntersections'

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

/** Face id per triangulated triangle, mirroring buildSurfaceLocalTriangles order. */
function faceIdsByTriangle(mesh: Mesh, positions: ReadonlyMap<string, Vec3>): string[] {
  const out: string[] = []
  for (const face of mesh.faces) {
    const corners: Vec3[] = []
    let complete = true
    for (const id of face.vertexIds) {
      const p = positions.get(id)
      if (p === undefined) { complete = false; break }
      corners.push(p)
    }
    if (!complete || corners.length < 3) continue
    const normal = faceNormal(corners, 1e-12)
    if (normal === null) continue
    for (const _idx of triangulateFace(corners, normal)) out.push(face.id)
  }
  return out
}

function pairKeyIds(a: string, b: string): [string, string] { return a < b ? [a, b] : [b, a] }

/** Closest triangle pair (faces for contact/near findings): vertex-to-triangle
 *  both ways + edge-to-edge, AABB-pruned against the running best. Deterministic
 *  (strict < keeps the first pair in triangle order on ties). */
function closestTriangleFaces(
  ta: ReturnType<typeof surfaceTrianglesFor>,
  tb: ReturnType<typeof surfaceTrianglesFor>,
  fa: readonly string[],
  fb: readonly string[],
): string[] {
  const segSegSq = (p1: THREE.Vector3, q1: THREE.Vector3, p2: THREE.Vector3, q2: THREE.Vector3): number => {
    const d1 = q1.clone().sub(p1), d2 = q2.clone().sub(p2), r = p1.clone().sub(p2)
    const a = d1.dot(d1), e = d2.dot(d2), f = d2.dot(r)
    let s = 0, t = 0
    if (a <= 1e-12 && e <= 1e-12) { /* points */ }
    else if (a <= 1e-12) { s = 0; t = THREE.MathUtils.clamp(f / e, 0, 1) }
    else {
      const c = d1.dot(r)
      if (e <= 1e-12) { t = 0; s = THREE.MathUtils.clamp(-c / a, 0, 1) }
      else {
        const b = d1.dot(d2), denom = a * e - b * b
        s = denom > 1e-12 ? THREE.MathUtils.clamp((b * f - c * e) / denom, 0, 1) : 0
        t = (b * s + f) / e
        if (t < 0) { t = 0; s = THREE.MathUtils.clamp(-c / a, 0, 1) }
        else if (t > 1) { t = 1; s = THREE.MathUtils.clamp((b - c) / a, 0, 1) }
      }
    }
    const c1 = p1.clone().addScaledVector(d1, s), c2 = p2.clone().addScaledVector(d2, t)
    return c1.distanceToSquared(c2)
  }
  let best = Infinity
  let bestPair: [string, string] | null = null
  const tmp = new THREE.Vector3()
  const tri = new THREE.Triangle()
  for (let i = 0; i < ta.length; i += 1) {
    const A = ta[i]!
    for (let j = 0; j < tb.length; j += 1) {
      const B = tb[j]!
      // Cheap AABB prune vs running best.
      const dx = Math.max(0, Math.min(A.a.x, A.b.x, A.c.x) - Math.max(B.a.x, B.b.x, B.c.x), Math.min(B.a.x, B.b.x, B.c.x) - Math.max(A.a.x, A.b.x, A.c.x))
      const dy = Math.max(0, Math.min(A.a.y, A.b.y, A.c.y) - Math.max(B.a.y, B.b.y, B.c.y), Math.min(B.a.y, B.b.y, B.c.y) - Math.max(A.a.y, A.b.y, A.c.y))
      const dz = Math.max(0, Math.min(A.a.z, A.b.z, A.c.z) - Math.max(B.a.z, B.b.z, B.c.z), Math.min(B.a.z, B.b.z, B.c.z) - Math.max(A.a.z, A.b.z, A.c.z))
      if (dx * dx + dy * dy + dz * dz >= best) continue
      let d = Infinity
      for (const p of [A.a, A.b, A.c]) { tri.set(B.a, B.b, B.c); tri.closestPointToPoint(p, tmp); d = Math.min(d, tmp.distanceToSquared(p)) }
      for (const p of [B.a, B.b, B.c]) { tri.set(A.a, A.b, A.c); tri.closestPointToPoint(p, tmp); d = Math.min(d, tmp.distanceToSquared(p)) }
      const ea: [THREE.Vector3, THREE.Vector3][] = [[A.a, A.b], [A.b, A.c], [A.c, A.a]]
      const eb: [THREE.Vector3, THREE.Vector3][] = [[B.a, B.b], [B.b, B.c], [B.c, B.a]]
      for (const [p1, q1] of ea) for (const [p2, q2] of eb) d = Math.min(d, segSegSq(p1, q1, p2, q2))
      if (d < best) { best = d; bestPair = [fa[i], fb[j]].filter(Boolean) as [string, string] }
    }
  }
  return bestPair ?? []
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

  // Persisted skin binds (invalid binds fall back to rigid + named skip).
  const binds = new Map<string, SkinBind>()
  for (const part of parts) {
    const result = persistedSkinBind(document, part.id)
    if (result === null) continue
    if (result.ok) binds.set(part.id, result.bind)
    else skipped.push({ partId: part.id, reason: `invalid-skin-bind: ${result.errors[0]?.code ?? 'unknown'}` })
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

  const groups = buildGroupLookup(document)
  const localCache = createSurfaceLocalTriangleCache()
  const budget = { remaining: triangleBudgetTotal }
  const loopClosed = evaluateLoopClosure(document, clip, resolvedTracks).closed

  interface FrameGeom { nodes: Map<string, SurfaceGeometryNode>; faceIds: Map<string, string[]>; boundsOk: boolean }
  // Precompute evaluated geometry+bounds per sample (shared palette per sample).
  const framesGeom: { frame: number; geom: FrameGeom }[] = []
  for (const sample of samples) {
    checkCurrent()
    const overrides = sampleClipPose(resolvedTracks, sample.frame)
    let sharedPalette: ReturnType<typeof evaluateSkinPaletteOnce> | null = null
    let paletteComputed = false
    const nodes = new Map<string, SurfaceGeometryNode>()
    const faceIds = new Map<string, string[]>()
    for (const part of parts) {
      const bind = binds.get(part.id)
      if (bind === undefined) {
        const matrix = createNodeWorldMatrix(part, document, overrides, groups)
        nodes.set(part.id, createSurfaceGeometryNode(part.mesh, matrix, localCache))
        const pos = new Map(part.mesh.vertices.map((v) => [v.id, v.position]))
        faceIds.set(part.id, faceIdsByTriangle(part.mesh, pos))
      } else {
        if (!paletteComputed) { sharedPalette = evaluateSkinPaletteOnce(bind, document, overrides); paletteComputed = true }
        const skinMatrices = sharedPalette!.jointWorlds.length === bind.palette.length
          ? skinMatricesFromJointWorlds(bind, sharedPalette!.jointWorlds)
          : evaluateSkinPaletteOnce(bind, document, overrides).skinMatrices
        const world = new Map<string, Vec3>()
        for (const v of part.mesh.vertices) {
          const row = bind.rowsByVertexId.get(v.id)
          world.set(v.id, row ? evaluateSkinPointWithMatrices(row, v.position, skinMatrices) : v.position)
        }
        const deformed: Mesh = {
          vertices: part.mesh.vertices.map((v) => ({ id: v.id, position: world.get(v.id)! })),
          faces: part.mesh.faces,
        }
        nodes.set(part.id, createSurfaceGeometryNode(deformed, new THREE.Matrix4(), null))
        faceIds.set(part.id, faceIdsByTriangle(deformed, world))
      }
    }
    framesGeom.push({ frame: sample.frame, geom: { nodes, faceIds, boundsOk: true } })
  }

  // Bounds-first candidates, deterministic order (frame asc, pair lexicographic).
  interface Candidate { frame: number; pair: [string, string]; geomIndex: number }
  const candidates: Candidate[] = []
  let boundsTested = 0
  for (let gi = 0; gi < framesGeom.length; gi += 1) {
    const { frame, geom } = framesGeom[gi]!
    for (let i = 0; i < parts.length; i += 1) for (let j = i + 1; j < parts.length; j += 1) {
      const a = parts[i]!, b = parts[j]!
      if (a.mesh.vertices.length === 0 || b.mesh.vertices.length === 0) continue
      boundsTested += 1
      const na = geom.nodes.get(a.id)!, nb = geom.nodes.get(b.id)!
      if (surfaceAabbDistanceSq(na.bounds, nb.bounds) <= nearThreshold * nearThreshold) {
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
    const before = budget.remaining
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
    void before
    const gap = m.intersectionPoint ? 0 : Math.sqrt(Math.max(0, m.distanceSq))
    if (row.minGapM === null || gap < row.minGapM) { row.minGapM = gap; row.worstFrame = cand.frame }
    let faces: string[] = []
    let point: Vec3 | null = m.intersectionPoint ? { x: m.intersectionPoint.x, y: m.intersectionPoint.y, z: m.intersectionPoint.z } : (m.point ? { x: m.point.x, y: m.point.y, z: m.point.z } : null)
    if (m.intersectionPoint) {
      const ta = surfaceTrianglesFor(na), tb = surfaceTrianglesFor(nb)
      const fa = geom.faceIds.get(cand.pair[0])!, fb = geom.faceIds.get(cand.pair[1])!
      outer: for (let i = 0; i < ta.length; i += 1) for (let j = 0; j < tb.length; j += 1) {
        if (triangleIntersectionPoint(ta[i]!, tb[j]!) !== null) { faces = [fa[i], fb[j]].filter(Boolean); break outer }
      }
    } else if (gap <= nearThreshold) {
      faces = closestTriangleFaces(
        surfaceTrianglesFor(na), surfaceTrianglesFor(nb),
        geom.faceIds.get(cand.pair[0]) ?? [], geom.faceIds.get(cand.pair[1]) ?? [],
      )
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
  const incomplete = incompleteReasons.length > 0 || untestedFrames.length > 0 || untestedPairFrames > 0 || skipped.length > 0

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
