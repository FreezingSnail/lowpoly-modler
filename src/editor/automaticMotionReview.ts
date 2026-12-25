import type { ProjectDocument, PartRecord } from './document'
import {
  clipPoseOverrides,
  evaluateLoopClosure,
  resolveClipTracks,
  type ClipPathConstraintOptions,
} from './animationPose'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import { collectGroupPartIds } from './groupNodes'
import {
  createSurfaceGeometryNode,
  createSurfaceLocalTriangleCache,
  measureSurfacePair,
  surfaceAabbDistanceSq,
  type SurfaceBounds,
} from './surfaceDistance'

export interface AutomaticMotionReviewSpec {
  clipId: string
  partIds?: readonly string[]
  start: number
  end: number
  step: number
  intendedPairs?: readonly (readonly [string, string])[]
  tolerance?: number
  maxPairs?: number
  triangleBudget?: number
}

export interface AutomaticMotionPair {
  partIds: [string, string]
  intended: boolean
  firstFrame: number | null
  worstFrame: number | null
  worstOverlap: number
  intervals: [number, number][]
  confirmedFrames: number[]
  boundsCandidateFrames: number[]
  partial: boolean
  contactFrames: number[]
  containment: 'not-tested'
  preview?: { baseRevision: number; targetPartIds: string[]; isolateNodeIds: string[]; width: number; height: number
    padding: number; cells: { view: string; frame: number; clipId: string }[] }
  sheet?: { cameraMode: 'physical'; baseRevision: number; width: number; height: number; targetPartIds: string[]; isolateNodeIds: string[]; clipId: string; frames: number[]; padding: number }
}

export interface AutomaticMotionReview {
  clipId: string
  frames: number[]
  pairs: AutomaticMotionPair[]
  skipped: Array<{ partId?: string; pair?: [string, string]; reason: string }>
  partial: boolean
  sampledFrameCount: number
  unsampledFrameCount: number
  loopClosed: boolean
  minimumGroundY: number | null
}

/** Optional stage counters for isolated profiling and regression fixtures. */
export interface AutomaticMotionReviewDiagnostics {
  exactPairMs: number
  exactPairCount: number
  triangleChecks: number
  /** Meshes triangulated locally during this review (once per used mesh). */
  localTriangulations?: number
}

/** Pack a worker document without sending texture pixels or unrelated meshes.
 * All node metadata and clip tracks remain so sampled ancestors, rest poses,
 * and whole-clip closure keep the same semantics in the worker.
 */
export function packAutomaticMotionReviewDocument(
  document: ProjectDocument,
  spec: Pick<AutomaticMotionReviewSpec, 'partIds'>,
): ProjectDocument {
  const requested = spec.partIds
  if (requested === undefined) {
    return { ...document, textures: [], materials: [] }
  }
  const geometryIds = new Set<string>()
  for (const id of requested) {
    if (document.parts.some((part) => part.id === id)) geometryIds.add(id)
    if (document.groups.some((group) => group.id === id)) {
      for (const partId of collectGroupPartIds(document, id)) geometryIds.add(partId)
    }
  }
  const emptyMesh: PartRecord['mesh'] = { vertices: [], faces: [] }
  return {
    ...document,
    textures: [],
    materials: [],
    parts: document.parts.map((part) =>
      geometryIds.has(part.id) ? part : { ...part, mesh: emptyMesh },
    ),
  }
}

function overlaps(a: SurfaceBounds, b: SurfaceBounds): boolean {
  return a.min.x <= b.max.x && a.max.x >= b.min.x &&
    a.min.y <= b.max.y && a.max.y >= b.min.y &&
    a.min.z <= b.max.z && a.max.z >= b.min.z
}

function overlapVolume(a: SurfaceBounds, b: SurfaceBounds): number {
  if (!overlaps(a, b)) return 0
  return Math.max(0, Math.min(a.max.x, b.max.x) - Math.max(a.min.x, b.min.x)) *
    Math.max(0, Math.min(a.max.y, b.max.y) - Math.max(a.min.y, b.min.y)) *
    Math.max(0, Math.min(a.max.z, b.max.z) - Math.max(a.min.z, b.min.z))
}

function pairKey(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a]
}

/** Sample a clip and report exact surface intersections among broadphase pairs.
 * Poses come from `clipPoseOverrides`, i.e. the same composed evaluation
 * (nested → base → layers → M09 constraints) as liveEditorApi's motion
 * analysis, workspace and delivery paths. Document-persisted v45 routes and
 * constraints apply by default; an optional trailing options bag allows
 * callers to override/fence composed sampling without changing existing calls.
 */
export function reviewMotion(
  document: ProjectDocument,
  spec: AutomaticMotionReviewSpec,
  diagnostics?: AutomaticMotionReviewDiagnostics,
  options?: ClipPathConstraintOptions,
): AutomaticMotionReview {
  if (diagnostics !== undefined) {
    diagnostics.exactPairMs = 0
    diagnostics.exactPairCount = 0
    diagnostics.triangleChecks = 0
    diagnostics.localTriangulations = 0
  }
  const clip = document.clips.find((candidate) => candidate.id === spec.clipId)
  if (!clip) throw new Error(`unknown clip "${spec.clipId}"`)
  if (![spec.start, spec.end, spec.step].every(Number.isSafeInteger) || spec.start < 0 ||
      spec.end < spec.start || spec.end > clip.endFrame || spec.step < 1) {
    throw new Error('invalid motion-review frame range')
  }
  if (Math.ceil((spec.end - spec.start) / spec.step) >= 256) throw Error('Narrow the review to 256 samples')
  const requested = spec.partIds ?? document.parts.map((part) => part.id)
  const ids = new Set<string>()
  const skipped: AutomaticMotionReview['skipped'] = []
  for (const id of requested) {
    if (ids.has(id)) {
      skipped.push({ partId: id, reason: 'duplicate-part-id' })
      continue
    }
    ids.add(id)
    const group = document.groups.find((candidate) => candidate.id === id)
    if (group) for (const partId of collectGroupPartIds(document, group.id)) ids.add(partId)
  }
  const partById = new Map(document.parts.map((part) => [part.id, part]))
  const parts: PartRecord[] = []
  for (const id of ids) {
    const part = partById.get(id)
    if (part) parts.push(part)
    else if (!document.groups.some((group) => group.id === id)) skipped.push({ partId: id, reason: 'unknown-part-or-group' })
  }
  parts.sort((a, b) => a.id.localeCompare(b.id))
  if (parts.length > 128) throw Error('Narrow the review to 128 parts')
  const resolvedTracks = resolveClipTracks(document, clip)
  const loopClosed = evaluateLoopClosure(document, clip, resolvedTracks).closed
  const frames: number[] = []
  for (let frame = spec.start; frame <= spec.end; frame += spec.step) frames.push(frame)
  if (frames.at(-1) !== spec.end) frames.push(spec.end)
  const intended = new Set((spec.intendedPairs ?? []).map(([a, b]) => pairKey(a, b).join('\u0000')))
  const candidates = new Map<string, AutomaticMotionPair>()
  const maxPairs = Math.max(1, Math.floor(spec.maxPairs ?? 2048))
  const budget = { remaining: Math.max(0, Math.floor(spec.triangleBudget ?? 2_000_000)) }
  const groups = new Map(document.groups.map((group) => [group.id, group]))
  const tolerance = spec.tolerance ?? 0
  let minimumGroundY = Infinity
  let sampledFrameCount = 0
  let partial = skipped.length > 0
  // One review-scoped cache: lazy local triangles shared across frames by
  // mesh identity, discarded on return. World points/bounds/budgets per frame.
  const localTriangleCache = createSurfaceLocalTriangleCache()

  sampling: for (const frame of frames) {
    sampledFrameCount++
    const overrides = clipPoseOverrides(document, clip, frame, options)
    const geometry = new Map(parts.map((part) => [part.id, createSurfaceGeometryNode(
      part.mesh,
      createNodeWorldMatrix(part, document, overrides, groups),
      localTriangleCache,
    )]))
    for (const node of geometry.values()) minimumGroundY = Math.min(minimumGroundY, node.bounds.min.y)
    for (let i = 0; i < parts.length; i += 1) for (let j = i + 1; j < parts.length; j += 1) {
      const first = parts[i], second = parts[j]
      if (first.parentGroupId !== null && first.parentGroupId === second.parentGroupId &&
          first.mesh.vertices.length === 0 && second.mesh.vertices.length === 0) continue
      const a = geometry.get(first.id)!, b = geometry.get(second.id)!
      if (surfaceAabbDistanceSq(a.bounds, b.bounds) > tolerance ** 2) continue
      const idsPair = pairKey(first.id, second.id)
      const key = idsPair.join('\u0000')
      let row = candidates.get(key)
      if (!row) {
        if (candidates.size >= maxPairs) { partial = true; continue }
        row = { partIds: idsPair, intended: intended.has(key), firstFrame: null,
          worstFrame: null, worstOverlap: 0, contactFrames: [], containment: 'not-tested', intervals: [], confirmedFrames: [], boundsCandidateFrames: [], partial: false }
        candidates.set(key, row)
      }
      row.boundsCandidateFrames.push(frame)
      const volume = overlapVolume(a.bounds, b.bounds)
      const beforeChecks = budget.remaining
      const exactStart = diagnostics === undefined ? 0 : performance.now()
      const measurement = measureSurfacePair(a, b, budget, { detectIntersection: true, initialBestSq: tolerance ? Infinity : 0 })
      if (diagnostics !== undefined) {
        diagnostics.exactPairMs += performance.now() - exactStart
        diagnostics.exactPairCount += 1
        diagnostics.triangleChecks += beforeChecks - budget.remaining
      }
      if (measurement.intersectionPoint) {
        if (row.worstFrame === null || volume > row.worstOverlap) {
          row.worstOverlap = volume
          row.worstFrame = frame
        }
        const interval = row.intervals.at(-1)
        if (interval && interval[1] === frame - 1) interval[1] = frame
        else row.intervals.push([frame, frame])
        row.confirmedFrames.push(frame)
        row.firstFrame ??= frame
      } else if (tolerance > 0 && measurement.complete && measurement.distanceSq <= tolerance ** 2) {
        row.contactFrames.push(frame)
      }
      if (!measurement.complete) {
        row.partial = true
        partial = true
        skipped.push({ pair: idsPair, reason: 'triangle-budget-exhausted' })
        break sampling
      }
    }
    if (budget.remaining <= 0) { partial = true; break }
  }
  if (diagnostics !== undefined) diagnostics.localTriangulations = localTriangleCache.triangulatedMeshCount
  return {
    clipId: clip.id,
    frames: frames.slice(0, sampledFrameCount),
    pairs: [...candidates.values()].sort((a, b) => Number(a.intended) - Number(b.intended) || b.confirmedFrames.length - a.confirmedFrames.length || b.worstOverlap - a.worstOverlap || a.partIds[0].localeCompare(b.partIds[0]) || a.partIds[1].localeCompare(b.partIds[1])),
    skipped,
    partial,
    sampledFrameCount, unsampledFrameCount: spec.end - spec.start + 1 - sampledFrameCount,
    loopClosed,
    minimumGroundY: Number.isFinite(minimumGroundY) ? minimumGroundY : null,
  }
}
