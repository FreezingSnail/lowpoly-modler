/**
 * G2 (lowpoly-modler-5pss.5.2): fragile-surface, UV-conflict and
 * lost-detail diagnostics at shot resolution.
 *
 * Consumes the G1 posed snapshot (`resolvePosedFrameSnapshot`) directly —
 * posed points, recomputed normals, triangulations and per-part diagnostics
 * come from there and are never recomputed here. This module adds what G1
 * deliberately does not measure:
 *
 * - **Clipped camera projection.** Every posed face polygon is clipped in
 *   homogeneous clip space against all six frustum planes (Sutherland–
 *   Hodgman on the projection product) *before* any pixel measurement, so a
 *   partly off-screen face is measured on its visible polygon only. The
 *   shortest dimension across a visible strip is sampled at several cross
 *   sections along the strip's long axis (screen PCA), and the minimum
 *   (worst) cross section is the reported width.
 * - **Separate screen classes.** A sub-threshold width is classified as
 *   `edge-on-collapse` when the face's intrinsic short dimension would
 *   project above threshold fronto-parallel at the same depth (the loss is
 *   foreshortening, not intrinsic thinness), `subpixel-light` when the face
 *   is self-lit (resolvable emissive or unlit) and intrinsically thin, and
 *   `subpixel-thin-strip` otherwise. These never merge with depth or UV
 *   conflicts, which are separate classes with separate keys.
 * - **Depth ties.** Face pairs whose *clipped pixel polygons* actually
 *   overlap (positive area, not bounds) are sampled along camera rays
 *   through the overlap; the signed depth separation is measured in world
 *   metres along the ray and in NDC units through the effective
 *   (near/far-carrying) projection matrix. Near ties are risks:
 *   `depth-tie` for opaque pairs, `transparent-depth-tie` when either face
 *   blends (canonical resolution: explicit BLEND blends; explicit OPAQUE
 *   and MASK are opaque regardless of stored alpha; only an unspecified
 *   mode falls back to resolved alpha < 255). A transparent overlap alone — separated in depth — is not an
 *   issue and never a proven sorting defect.
 * - **Sheet thickness.** An opposite surface is only recognised where a
 *   roughly anti-parallel face of the same part overlaps in the face plane
 *   (positive projected overlap above a stated fraction); thickness is
 *   measured between those planes only there. Single sheets report
 *   `undefined-no-opposite`, never an inferred thickness.
 * - **UV conflicts.** Within one texture, mapped faces whose UV triangles
 *   overlap by more than a stated area are paired (mirroring
 *   `analyzeUvLayout`). Documented intentional reuse is not a defect:
 *   caller-declared pairs (`intentionalUvPairs`), full-overlap mirrored
 *   islands (congruent UVs assigned with opposite orientation), congruent
 *   duplicate loops (identical UV loops up to cyclic rotation/reflection),
 *   and shared atlas slots on slot-kind
 *   textures all classify as intentional reuse with no issue. Partial
 *   overlaps — paint bleeding across another face's island — are
 *   `uv-overlap` conflicts with the pairwise overlap area recorded.
 * - **Flipped normals.** In document topology, two faces sharing a mesh
 *   edge must traverse it in opposite directions. A same-direction shared
 *   edge is a winding conflict (`flipped-normal`, the one class here that
 *   claims a defect outright); it is pose- and reflection-invariant.
 * - **Atlas coverage & blend layers** are reported per face/per texture
 *   (UV texel area vs projected screen area, blend/MASK/OPAQUE resolution,
 *   out-of-range/degenerate UV loops) as measurements, not invented
 *   thresholds.
 *
 * Honesty rules (geometry.md Evidence #1–#4, G2 acceptance):
 * - Bounds alone never produce an issue: depth ties require clipped
 *   pixel-polygon overlap, UV conflicts require positive UV area, flipped
 *   normals require a concrete shared edge.
 * - Unseen faces (back-facing and not effectively two-sided), faces fully
 *   outside the frustum and faces behind the camera are measured as such
 *   and produce no screen issue.
 * - Incomplete coverage stays unknown: unsupported poses, faces truncated
 *   by the snapshot cap, missing texture records and exhausted pair
 *   budgets suppress the affected classes (screen/thickness/depth for
 *   truncated parts; UV pairs for the missing texture) and mark the whole
 *   result `incomplete` with named reasons. UV/flipped topology is read
 *   from the complete document, so it is not degraded by the posed cap —
 *   but it is still suppressed for textures that do not exist.
 * - Issues aggregate across every requested sample frame and camera:
 *   one stable key per (class, parts, faces, shot), with the worst
 *   observation retained (smallest width / projected thickness / absolute
 *   NDC separation), min/max measurement ranges over flagged
 *   observations, and the list of clip frames where the issue was
 *   observed. G3 consumes `key` + `sample` (worst) + `measurements`.
 *
 * Issue key format: `class|partA,partB|faceA,faceB|shotKey` where part
 * and face ids are sorted unique, and `shotKey` is the saved camera id,
 * the caller-supplied `shotId`, or `explicit-camera`. Thresholds are
 * declared by the caller (defaults: 2 px thin-strip warning per
 * geometry.md #5, 1e-3 NDC depth-tie); a caller-calibrated profile in I0
 * can override every one.
 */
import * as THREE from 'three'

import type { Face, MappedFace, ProjectDocument, Vec3 } from '../editor/document'
import {
  documentMaterials,
  isEffectivelyTwoSided,
  resolveAlphaMode,
  resolveEmissive,
  resolveFaceAppearanceColor,
  resolveMaterialDoubleSided,
  resolveUnlit,
  type AlphaMode,
} from '../editor/document'
import { collectGroupPartIds } from '../editor/groupNodes'
import { triangulateFace } from '../editor/faceGeometry'
import { visiblePosedBounds } from '../export/turntableFraming'
import {
  resolveShotCameraPose,
  resolveShotSourceCamera,
  type ShotCameraPose,
  type ShotSource,
} from '../export/shotResolution'
import { MAX_UV_OVERLAP_PAIR_CHECKS } from '../paint/uvLayoutAnalysis'
import { MAX_SURFACE_FACES_PER_PART } from './editDsl'
import {
  PosedSurfaceEvidenceError,
  resolvePosedFrameSnapshot,
  type PosedFace,
  type PosedFrameSnapshot,
  type PosedFrameSnapshotOptions,
  type PosedSurfaceSample,
} from './posedSurfaceEvidence'

// ---------------------------------------------------------------------------
// Errors and defaults
// ---------------------------------------------------------------------------

export type FragileSurfaceDiagnosticsErrorCode =
  | 'invalid-input'
  | 'cancelled'
  | 'stale-revision'

export class FragileSurfaceDiagnosticsError extends Error {
  readonly code: FragileSurfaceDiagnosticsErrorCode
  constructor(code: FragileSurfaceDiagnosticsErrorCode, message: string) {
    super(message)
    this.name = 'FragileSurfaceDiagnosticsError'
    this.code = code
  }
}

function fail(code: FragileSurfaceDiagnosticsErrorCode, message: string): never {
  throw new FragileSurfaceDiagnosticsError(code, message)
}

/** Starting thin-strip warning at delivery resolution (geometry.md #5). */
export const DEFAULT_THIN_STRIP_THRESHOLD_PX = 2
/** Default NDC depth-tie threshold; caller-calibrated per shot profile. */
export const DEFAULT_DEPTH_TIE_THRESHOLD_NDC = 0.001
/** Intrinsic aspect at/above which a face counts as a strip. */
export const DEFAULT_STRIP_ASPECT_RATIO = 3
/** |normal · view| at/below which a face is edge-on for collapse tests. */
export const DEFAULT_EDGE_ON_FACING_COS = 0.25
/** UV overlap area (UV² units) above which a pair counts as overlapping. */
export const DEFAULT_UV_AREA_EPSILON = 1e-12
/** Fraction of the larger UV island a full overlap must cover to be reuse. */
export const DEFAULT_UV_FULL_OVERLAP_FRACTION = 0.99
/** Plane-overlap fraction (of the smaller face) that defines an opposite. */
export const DEFAULT_THICKNESS_MIN_OVERLAP_FRACTION = 0.25
/** Parallel-deviation tolerance (degrees) for opposite/thickness pairing. */
export const DEFAULT_PARALLEL_TOLERANCE_DEGREES = 5
/** Cross-section positions along a strip's long axis. */
export const DEFAULT_CROSS_SECTION_FRACTIONS: readonly number[] = [0.25, 0.5, 0.75]

// ---------------------------------------------------------------------------
// Request / camera inputs
// ---------------------------------------------------------------------------

export type FragileSurfaceCameraInput =
  | { kind: 'named'; cameraId: string; animated?: boolean; shotId?: string }
  | { kind: 'sequence'; shotId?: string }
  | { kind: 'pose'; shotId?: string; pose: ShotCameraPose }
  | {
      kind: 'matrices'
      shotId?: string
      cameraId?: string
      viewMatrix: readonly number[]
      projectionMatrix: readonly number[]
      near?: number
      far?: number
      position?: Vec3
    }

export interface FragileFaceRef {
  partId: string
  faceId: string
}

export interface FragileSurfaceDiagnosticsRequest {
  /** Revision pin the caller read the document at. */
  revision: number
  /** Clip to pose from; null/omitted means the rest pose. */
  clipId?: string | null
  /** Single sampled frame; required with `clipId` unless `frames` is given. */
  frame?: number | null
  /** Several sampled frames (deduplicated, ascending); `frame` must be omitted. */
  frames?: readonly number[]
  /**
   * Part and/or group scope (groups expand to descendant parts). Omitted
   * means every part; an explicit empty list measures nothing and the
   * result is incomplete-unknown, never a clean bill.
   */
  partIds?: readonly string[]
  /** Shot output size in pixels (positive integers). */
  width: number
  height: number
  /** Shot cameras; exactly one of `cameras` / `camera`, at least one entry. */
  cameras?: readonly FragileSurfaceCameraInput[]
  camera?: FragileSurfaceCameraInput
  /** Declared thin-strip warning threshold in pixels. Default 2. */
  thinStripThresholdPx?: number
  /** Declared depth-tie threshold in NDC depth units. Default 1e-3. */
  depthTieThresholdNdc?: number
  /** Intrinsic aspect ratio at/above which a face is a strip. Default 3. */
  stripAspectRatio?: number
  /** Edge-on facing-cosine ceiling. Default 0.25. */
  edgeOnFacingCos?: number
  /** Cross-section fractions along the long axis. Default [0.25, 0.5, 0.75]. */
  crossSectionFractions?: readonly number[]
  /** UV overlap area epsilon in UV² units. Default 1e-12. */
  uvAreaEpsilon?: number
  /**
   * Fraction of the LARGER UV island an overlap must cover to count as
   * full (both-island) reuse. Default 0.99.
   */
  uvFullOverlapFraction?: number
  /** Minimum plane-overlap fraction defining an opposite surface. Default 0.25. */
  thicknessMinOverlapFraction?: number
  /** Parallel tolerance in degrees for thickness pairing. Default 5. */
  parallelToleranceDegrees?: number
  /**
   * Documented intentional UV-reuse pairs (mirrored/tiled/shared paint):
   * overlapping pairs listed here classify as intentional reuse, no issue.
   */
  intentionalUvPairs?: readonly { faceA: FragileFaceRef; faceB: FragileFaceRef }[]
  /** Faces measured per part in the posed snapshot. Default 512. */
  maxFacesPerPart?: number
  /** Depth-pair screen-overlap budget per sample+camera. Default 50,000. */
  maxDepthPairChecks?: number
  /** Thickness face-pair budget per sample. Default 50,000. */
  maxThicknessPairChecks?: number
  /** UV pair budget per texture. Default 200,000. */
  maxUvPairChecks?: number
  /** Issue rows listed. Default 512; excess is counted, not silently dropped. */
  maxIssues?: number
  /** Face measurement rows listed. Default 20,000. */
  maxFaceMeasurements?: number
}

export interface FragileSurfaceDiagnosticsOptions {
  signal?: AbortSignal
  isCurrent?: () => boolean
  expectedRevision?: number
  /** G1 snapshot cache to reuse; omitted uses the shared default cache. */
  cache?: PosedFrameSnapshotOptions['cache']
}

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

export type FragileSurfaceIssueClass =
  | 'subpixel-thin-strip'
  | 'subpixel-light'
  | 'edge-on-collapse'
  | 'subpixel-thickness'
  | 'depth-tie'
  | 'transparent-depth-tie'
  | 'uv-overlap'
  | 'flipped-normal'

export interface FragileSampleRef {
  kind: 'rest' | 'clip'
  clipId: string | null
  frame: number | null
  cameraId: string | null
  shotKey: string
}

export interface FragileSurfaceIssue {
  /** Stable key `class|parts|faces|shotKey` for review (G3 consumes). */
  key: string
  class: FragileSurfaceIssueClass
  severity: 'defect' | 'conflict' | 'risk'
  /** True only for flipped normals and partial UV paint conflicts. */
  defectClaim: boolean
  /** True for shot-dependent risks (thin/edge-on/light/tie/thickness). */
  candidate: boolean
  partIds: string[]
  faceIds: string[]
  shotKey: string
  cameraId: string | null
  textureId: string | null
  edgeVertexIds: [string, string] | null
  /** Worst observation (smallest width / thickness / |NDC separation|). */
  sample: FragileSampleRef
  samples: {
    kind: 'rest' | 'clip'
    clipId: string | null
    /** Clip frames where the issue was observed (flagged observations). */
    frames: number[]
    firstFrame: number | null
    lastFrame: number | null
    observedCount: number
  }
  measurements: {
    /** Min over flagged observations, per metric. */
    min: Record<string, number>
    /** Max over flagged observations, per metric. */
    max: Record<string, number>
    /** Metric values at the worst observation. */
    atWorst: Record<string, number>
    thresholdPx: number | null
    thresholdNdc: number | null
  }
  witnessPoint: Vec3 | null
  detail: string
}

export type FragileFaceMeasurementStatus =
  | 'measured'
  | 'unseen-backface'
  | 'outside-frustum'
  | 'behind-camera'
  | 'unknown'

export interface FragileFaceMeasurement {
  sample: FragileSampleRef
  partId: string
  faceId: string
  status: FragileFaceMeasurementStatus
  visible: boolean
  twoSided: boolean
  /** Signed normal · (camera − centroid) cosine; null when unknown. */
  facingCos: number | null
  partiallyClipped: boolean
  clippedFraction: number | null
  projectedAreaPx: number | null
  projectedLengthPx: number | null
  /** Overall cross width (short-axis extent of the clipped polygon). */
  overallWidthPx: number | null
  /** Worst (minimum) sampled cross-section width. */
  minCrossSectionWidthPx: number | null
  crossSectionWidthsPx: number[]
  intrinsicLongM: number | null
  intrinsicShortM: number | null
  intrinsicAspect: number | null
  /** Intrinsic short dimension projected fronto-parallel at this depth. */
  intrinsicShortProjectedPx: number | null
  pixelsPerUnitAtCentroid: number | null
  thicknessM: number | null
  thicknessStatus:
    | 'defined'
    | 'undefined-no-opposite'
    | 'unknown-truncated'
    | 'unknown-budget'
    | 'unknown-unsupported'
  /** Texel area of the face's UVs; null for solid faces. */
  uvAreaPx: number | null
  /** sqrt(uvAreaPx / projectedAreaPx); null when either is unavailable. */
  texelsPerScreenPixel: number | null
  isLight: boolean
  isBlend: boolean
  alphaMode: AlphaMode | null
  witnessPoint: Vec3
}

export type FragileUvPairClassification =
  | 'overlap-conflict'
  | 'intentional-mirrored'
  | 'intentional-reuse'
  | 'intentional-declared'
  | 'intentional-slot-share'

export interface FragileUvPair {
  textureId: string
  faceA: FragileFaceRef
  faceB: FragileFaceRef
  classification: FragileUvPairClassification
  overlapAreaUv: number
  overlapAreaPx2: number
  /** Overlap as a fraction of the smaller UV island. */
  fractionOfMinArea: number
  /** Overlap as a fraction of the larger UV island (both-island coverage). */
  fractionOfMaxArea: number
  areaAUv: number
  areaBUv: number
  mirrored: boolean
  fullOverlap: boolean
}

export interface FragileThicknessPair {
  partId: string
  faceA: string
  faceB: string
  /** Signed separation along faceA's normal (faceB plane − faceA plane). */
  thicknessMSigned: number
  thicknessMMin: number
  thicknessMMax: number
  overlapFractionOfMin: number
  samplesObserved: number
}

export interface FragileAtlasCoverage {
  textureId: string
  kind: 'slot' | 'imported' | 'unknown'
  width: number | null
  height: number | null
  status: 'complete' | 'unknown-missing-texture'
  mappedFaceCount: number
  /** Sum of mapped UV areas in texels² (pairwise overlaps double-counted). */
  uvAreaPxSum: number | null
  /** uvAreaPxSum / (width·height); may exceed 1 when islands overlap. */
  uvCoverageFractionSum: number | null
  outOfRangeFaceIds: string[]
  degenerateFaceIds: string[]
}

export interface FragileShotInfo {
  shotKey: string
  cameraId: string | null
  kind: string
  width: number
  height: number
  projection: string
  near: number | null
  far: number | null
  sample: { kind: 'rest' | 'clip'; clipId: string | null; frame: number | null }
}

export interface FragileSurfaceDiagnostics {
  revision: number
  samples: Array<{ kind: 'rest' | 'clip'; clipId: string | null; frame: number | null }>
  shots: FragileShotInfo[]
  thresholds: {
    thinStripThresholdPx: number
    depthTieThresholdNdc: number
    stripAspectRatio: number
    edgeOnFacingCos: number
    uvAreaEpsilon: number
    uvFullOverlapFraction: number
    thicknessMinOverlapFraction: number
    parallelToleranceDegrees: number
    crossSectionFractions: number[]
  }
  parts: Array<{
    partId: string
    supportedInAllSamples: boolean
    facesTruncated: boolean
    unsupportedReasons: string[]
    faceCountTotal: number
  }>
  faceMeasurements: FragileFaceMeasurement[]
  uvPairs: FragileUvPair[]
  thicknessPairs: FragileThicknessPair[]
  atlas: FragileAtlasCoverage[]
  issues: FragileSurfaceIssue[]
  counts: {
    issuesByClass: Partial<Record<FragileSurfaceIssueClass, number>>
    totalIssues: number
    defectIssues: number
    candidateIssues: number
    suppressedIssues: number
    faceMeasurementsListed: number
    facesMeasured: number
  }
  coverage: {
    status: 'complete' | 'incomplete'
    partial: boolean
    incompleteReasons: string[]
    unsupportedSamples: Array<{ partId?: string; reason: string }>
    truncatedFacePartIds: string[]
    budgets: {
      maxFacesPerPart: number
      maxDepthPairChecks: number
      depthPairChecksUsed: number
      maxThicknessPairChecks: number
      thicknessPairChecksUsed: number
      maxUvPairChecks: number
      uvPairChecksUsed: number
      maxIssues: number
      maxFaceMeasurements: number
    }
  }
}

// ---------------------------------------------------------------------------
// Small vector / 2D helpers (plain Vec3, meters; Point2 pixels or UV)
// ---------------------------------------------------------------------------

const EPS = 1e-12

function round9(value: number): number {
  const rounded = Math.round(value * 1e9) / 1e9
  return Object.is(rounded, -0) ? 0 : rounded
}

function buildRecord(values: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(values)) {
    if (Number.isFinite(v)) out[k] = round9(v)
  }
  return out
}

function isFiniteVec(p: Vec3): boolean {
  return Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)
}

function subVec(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

function scaleVec(a: Vec3, s: number): Vec3 {
  return { x: a.x * s, y: a.y * s, z: a.z * s }
}

function dotVec(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function crossVec(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }
}

function lengthVec(a: Vec3): number {
  return Math.hypot(a.x, a.y, a.z)
}

function normalizeVec(a: Vec3): Vec3 | null {
  const len = lengthVec(a)
  if (!Number.isFinite(len) || len <= EPS) return null
  return scaleVec(a, 1 / len)
}

function centroid3(points: readonly Vec3[]): Vec3 {
  let total = { x: 0, y: 0, z: 0 }
  for (const p of points) total = { x: total.x + p.x, y: total.y + p.y, z: total.z + p.z }
  const n = Math.max(1, points.length)
  return scaleVec(total, 1 / n)
}

interface Point2 {
  x: number
  y: number
}

function signedArea2(points: readonly Point2[]): number {
  let area = 0
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]
    const b = points[(i + 1) % points.length]
    area += a.x * b.y - b.x * a.y
  }
  return area / 2
}

function polygonArea2(points: readonly Point2[]): number {
  return Math.abs(signedArea2(points))
}

/** Sutherland–Hodgman clip of `subject` by convex polygon `clip` (any winding). */
function clipConvexPolygon(subject: readonly Point2[], clip: readonly Point2[]): Point2[] {
  if (subject.length === 0 || clip.length === 0) return []
  const clipPoly = signedArea2(clip) < 0 ? [...clip].reverse() : [...clip]
  let output = [...subject]
  for (let e = 0; e < clipPoly.length; e += 1) {
    const a = clipPoly[e]
    const b = clipPoly[(e + 1) % clipPoly.length]
    const ex = b.x - a.x
    const ey = b.y - a.y
    const input = output
    output = []
    if (input.length === 0) break
    const side = (p: Point2): number => ex * (p.y - a.y) - ey * (p.x - a.x)
    for (let i = 0; i < input.length; i += 1) {
      const prev = input[(i + input.length - 1) % input.length]
      const curr = input[i]
      const prevSide = side(prev)
      const currSide = side(curr)
      const prevIn = prevSide >= -1e-12
      const currIn = currSide >= -1e-12
      if (currIn) {
        if (!prevIn) {
          const denom = prevSide - currSide
          if (Math.abs(denom) > 1e-300) {
            const t = prevSide / denom
            output.push({ x: prev.x + (curr.x - prev.x) * t, y: prev.y + (curr.y - prev.y) * t })
          }
        }
        output.push(curr)
      } else if (prevIn) {
        const denom = prevSide - currSide
        if (Math.abs(denom) > 1e-300) {
          const t = prevSide / denom
          output.push({ x: prev.x + (curr.x - prev.x) * t, y: prev.y + (curr.y - prev.y) * t })
        }
      }
    }
  }
  return output
}

/** Convex hull (Monotone chain); collinear interior points dropped. */
function convexHull2(points: readonly Point2[]): Point2[] {
  const sorted = [...points].sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y))
  const dedup: Point2[] = []
  for (const p of sorted) {
    const last = dedup[dedup.length - 1]
    if (last === undefined || Math.abs(last.x - p.x) > 1e-12 || Math.abs(last.y - p.y) > 1e-12) {
      dedup.push(p)
    }
  }
  if (dedup.length <= 1) return dedup
  const cross = (o: Point2, a: Point2, b: Point2): number =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)
  const lower: Point2[] = []
  for (const p of dedup) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 1e-12) {
      lower.pop()
    }
    lower.push(p)
  }
  const upper: Point2[] = []
  for (let i = dedup.length - 1; i >= 0; i -= 1) {
    const p = dedup[i]
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 1e-12) {
      upper.pop()
    }
    upper.push(p)
  }
  lower.pop()
  upper.pop()
  return [...lower, ...upper]
}

/** Intrinsic (in-plane) long/short extents of a 2D point set via caliper widths. */
function intrinsicExtents2(points: readonly Point2[]): { long: number; short: number } {
  if (points.length === 0) return { long: 0, short: 0 }
  if (points.length === 1) return { long: 0, short: 0 }
  const hull = convexHull2(points)
  const rangeAlong = (dir: Point2): number => {
    let min = Infinity
    let max = -Infinity
    for (const p of points) {
      const v = p.x * dir.x + p.y * dir.y
      if (v < min) min = v
      if (v > max) max = v
    }
    return max - min
  }
  if (hull.length < 3) {
    const a = hull[0]
    const b = hull[hull.length - 1]
    return { long: Math.hypot(b.x - a.x, b.y - a.y), short: 0 }
  }
  let short = Infinity
  let long = 0
  for (let i = 0; i < hull.length; i += 1) {
    const a = hull[i]
    const b = hull[(i + 1) % hull.length]
    const ex = b.x - a.x
    const ey = b.y - a.y
    const len = Math.hypot(ex, ey)
    if (len <= EPS) continue
    const dir: Point2 = { x: ex / len, y: ey / len }
    const perp: Point2 = { x: -dir.y, y: dir.x }
    short = Math.min(short, rangeAlong(perp))
    long = Math.max(long, rangeAlong(dir))
  }
  return { long, short: Number.isFinite(short) ? short : 0 }
}

// ---------------------------------------------------------------------------
// Request normalization
// ---------------------------------------------------------------------------

interface NormalizedRequest {
  revision: number
  clipId: string | null
  frames: number[] | null // null = rest
  width: number
  height: number
  thinStripThresholdPx: number
  depthTieThresholdNdc: number
  stripAspectRatio: number
  edgeOnFacingCos: number
  crossSectionFractions: number[]
  uvAreaEpsilon: number
  uvFullOverlapFraction: number
  thicknessMinOverlapFraction: number
  parallelToleranceDegrees: number
  maxFacesPerPart: number
  maxDepthPairChecks: number
  maxThicknessPairChecks: number
  maxUvPairChecks: number
  maxIssues: number
  maxFaceMeasurements: number
  cameras: FragileSurfaceCameraInput[]
}

function finiteNumber(
  value: number | undefined,
  fallback: number,
  label: string,
  opts: { min?: number; exclusiveMin?: boolean; max?: number } = {},
): number {
  const raw = value ?? fallback
  if (!Number.isFinite(raw)) fail('invalid-input', `${label} must be finite`)
  if (opts.min !== undefined) {
    if (opts.exclusiveMin === true ? !(raw > opts.min) : raw < opts.min) {
      fail('invalid-input', `${label} must be ${opts.exclusiveMin === true ? '>' : '>='} ${opts.min}`)
    }
  }
  if (opts.max !== undefined && raw > opts.max) {
    fail('invalid-input', `${label} must be <= ${opts.max}`)
  }
  return raw
}

function budgetValue(value: number | undefined, fallback: number, label: string, min: number): number {
  const raw = value ?? fallback
  if (!Number.isFinite(raw) || raw < min) fail('invalid-input', `${label} must be finite and >= ${min}`)
  return Math.floor(raw)
}

function normalizeRequest(
  document: ProjectDocument,
  request: FragileSurfaceDiagnosticsRequest,
): { normalized: NormalizedRequest; samples: PosedSurfaceSample[] } {
  if (!Number.isSafeInteger(request.revision) || request.revision < 0) {
    fail('invalid-input', 'revision must be a non-negative safe integer')
  }
  if (!Number.isSafeInteger(request.width) || request.width < 1
    || !Number.isSafeInteger(request.height) || request.height < 1) {
    fail('invalid-input', 'width and height must be positive safe integers')
  }
  const hasCameras = request.cameras !== undefined
  const hasCamera = request.camera !== undefined
  if (hasCameras === hasCamera) {
    fail('invalid-input', 'provide exactly one of cameras / camera')
  }
  const cameras = [...(request.cameras ?? [request.camera!])]
  if (cameras.length < 1 || cameras.length > 16) {
    fail('invalid-input', 'cameras must hold between 1 and 16 entries')
  }

  const clipId = request.clipId ?? null
  const hasFrame = request.frame !== undefined && request.frame !== null
  const hasFrames = request.frames !== undefined
  if (hasFrame && hasFrames) {
    fail('invalid-input', 'provide either frame or frames, not both')
  }
  let samples: PosedSurfaceSample[]
  let frames: number[] | null
  if (clipId === null) {
    if (hasFrame || hasFrames) {
      fail('invalid-input', 'a frame without a clipId is ambiguous: rest queries must omit frame(s)')
    }
    frames = null
    samples = [{ kind: 'rest', revision: request.revision, clipId: null, frame: null }]
  } else {
    const clip = document.clips.find((candidate) => candidate.id === clipId)
    if (clip === undefined) fail('invalid-input', `unknown clip "${clipId}"`)
    const rawFrames = hasFrames ? [...request.frames!] : hasFrame ? [request.frame!] : null
    if (rawFrames === null || rawFrames.length === 0) {
      fail('invalid-input', 'a clipId requires frame or a non-empty frames list')
    }
    for (const f of rawFrames) {
      if (!Number.isFinite(f) || f < 0 || f > clip.endFrame) {
        fail('invalid-input', `frame must be finite and within [0, ${clip.endFrame}] for clip "${clip.id}"`)
      }
    }
    frames = [...new Set(rawFrames.map((f) => Math.round(f * 1e9) / 1e9))].sort((a, b) => a - b)
    samples = frames.map((frame) => ({
      kind: 'clip' as const,
      revision: request.revision,
      clipId: clip.id,
      frame,
    }))
  }

  const fractions = request.crossSectionFractions ?? DEFAULT_CROSS_SECTION_FRACTIONS
  if (fractions.length === 0 || fractions.length > 16
    || fractions.some((f) => !Number.isFinite(f) || f <= 0 || f >= 1)) {
    fail('invalid-input', 'crossSectionFractions must hold 1-16 values strictly inside (0, 1)')
  }

  const normalized: NormalizedRequest = {
    revision: request.revision,
    clipId,
    frames,
    width: request.width,
    height: request.height,
    thinStripThresholdPx: finiteNumber(request.thinStripThresholdPx, DEFAULT_THIN_STRIP_THRESHOLD_PX, 'thinStripThresholdPx', { min: 0, exclusiveMin: true }),
    depthTieThresholdNdc: finiteNumber(request.depthTieThresholdNdc, DEFAULT_DEPTH_TIE_THRESHOLD_NDC, 'depthTieThresholdNdc', { min: 0 }),
    stripAspectRatio: finiteNumber(request.stripAspectRatio, DEFAULT_STRIP_ASPECT_RATIO, 'stripAspectRatio', { min: 1 }),
    edgeOnFacingCos: finiteNumber(request.edgeOnFacingCos, DEFAULT_EDGE_ON_FACING_COS, 'edgeOnFacingCos', { min: 0, max: 1 }),
    crossSectionFractions: [...fractions],
    uvAreaEpsilon: finiteNumber(request.uvAreaEpsilon, DEFAULT_UV_AREA_EPSILON, 'uvAreaEpsilon', { min: 0, exclusiveMin: true }),
    uvFullOverlapFraction: finiteNumber(request.uvFullOverlapFraction, DEFAULT_UV_FULL_OVERLAP_FRACTION, 'uvFullOverlapFraction', { min: 0, max: 1 }),
    thicknessMinOverlapFraction: finiteNumber(request.thicknessMinOverlapFraction, DEFAULT_THICKNESS_MIN_OVERLAP_FRACTION, 'thicknessMinOverlapFraction', { min: 0, max: 1 }),
    parallelToleranceDegrees: finiteNumber(request.parallelToleranceDegrees, DEFAULT_PARALLEL_TOLERANCE_DEGREES, 'parallelToleranceDegrees', { min: 0, max: 90 }),
    maxFacesPerPart: budgetValue(request.maxFacesPerPart, MAX_SURFACE_FACES_PER_PART, 'maxFacesPerPart', 1),
    maxDepthPairChecks: budgetValue(request.maxDepthPairChecks, 50_000, 'maxDepthPairChecks', 0),
    maxThicknessPairChecks: budgetValue(request.maxThicknessPairChecks, 50_000, 'maxThicknessPairChecks', 0),
    maxUvPairChecks: budgetValue(request.maxUvPairChecks, MAX_UV_OVERLAP_PAIR_CHECKS, 'maxUvPairChecks', 0),
    maxIssues: budgetValue(request.maxIssues, 512, 'maxIssues', 0),
    maxFaceMeasurements: budgetValue(request.maxFaceMeasurements, 20_000, 'maxFaceMeasurements', 0),
    cameras,
  }
  return { normalized, samples }
}

// ---------------------------------------------------------------------------
// Camera resolution (shared shot helpers)
// ---------------------------------------------------------------------------

interface ResolvedCamera {
  shotKey: string
  cameraId: string | null
  kind: string
  projection: 'perspective' | 'orthographic' | 'custom'
  viewMatrix: THREE.Matrix4
  projectionMatrix: THREE.Matrix4
  viewInverse: THREE.Matrix4 | null
  projectionInverse: THREE.Matrix4 | null
  position: Vec3 | null
  near: number | null
  far: number | null
  width: number
  height: number
}

function resolvedFromMatrices(args: {
  shotKey: string
  cameraId: string | null
  kind: string
  projection: ResolvedCamera['projection']
  viewMatrix: readonly number[]
  projectionMatrix: readonly number[]
  near: number | null
  far: number | null
  position: Vec3 | null
  width: number
  height: number
}): ResolvedCamera {
  const viewMatrix = new THREE.Matrix4().fromArray([...args.viewMatrix])
  const projectionMatrix = new THREE.Matrix4().fromArray([...args.projectionMatrix])
  const viewInverse = viewMatrix.clone().invert()
  const projectionInverse = projectionMatrix.clone().invert()
  let position = args.position
  if (position === null && viewInverse !== null) {
    const e = viewInverse.elements
    const p = { x: e[12], y: e[13], z: e[14] }
    if (isFiniteVec(p)) position = p
  }
  return {
    shotKey: args.shotKey,
    cameraId: args.cameraId,
    kind: args.kind,
    projection: args.projection,
    viewMatrix,
    projectionMatrix,
    viewInverse: Number.isFinite(viewInverse.elements[0]) ? viewInverse : null,
    projectionInverse: Number.isFinite(projectionInverse.elements[0]) ? projectionInverse : null,
    position,
    near: args.near,
    far: args.far,
    width: args.width,
    height: args.height,
  }
}

function resolveCameraForSample(
  document: ProjectDocument,
  input: FragileSurfaceCameraInput,
  sample: PosedSurfaceSample,
  normalized: NormalizedRequest,
  clipBounds: THREE.Box3 | null,
): ResolvedCamera {
  const { width, height } = normalized
  try {
    if (input.kind === 'pose') {
      const resolved = resolveShotCameraPose(input.pose, { width, height })
      return resolvedFromMatrices({
        shotKey: input.shotId ?? 'explicit-camera',
        cameraId: null,
        kind: 'pose',
        projection: resolved.projection,
        viewMatrix: resolved.viewMatrix,
        projectionMatrix: resolved.projectionMatrix,
        near: resolved.near,
        far: resolved.far,
        position: resolved.position,
        width,
        height,
      })
    }
    if (input.kind === 'matrices') {
      if (input.viewMatrix.length !== 16 || input.projectionMatrix.length !== 16
        || ![...input.viewMatrix, ...input.projectionMatrix].every(Number.isFinite)) {
        fail('invalid-input', 'matrices camera needs finite 16-element viewMatrix and projectionMatrix')
      }
      if ((input.near === undefined) !== (input.far === undefined)) {
        fail('invalid-input', 'matrices camera near/far must be supplied together')
      }
      if (input.near !== undefined && !(input.near > 0 && Number.isFinite(input.near)
        && input.far !== undefined && input.far > input.near)) {
        fail('invalid-input', 'matrices camera clip range must satisfy 0 < near < far')
      }
      const e15 = input.projectionMatrix[15]
      return resolvedFromMatrices({
        shotKey: input.shotId ?? input.cameraId ?? 'explicit-camera',
        cameraId: input.cameraId ?? null,
        kind: 'matrices',
        projection: e15 === 0 ? 'perspective' : 'orthographic',
        viewMatrix: input.viewMatrix,
        projectionMatrix: input.projectionMatrix,
        near: input.near ?? null,
        far: input.far ?? null,
        position: input.position ?? null,
        width,
        height,
      })
    }
    const clip = sample.kind === 'clip' && sample.clipId !== null
      ? document.clips.find((candidate) => candidate.id === sample.clipId)
      : undefined
    let source: ShotSource
    if (input.kind === 'named') {
      source = {
        kind: 'camera',
        cameraId: input.cameraId,
        ...(input.animated === true ? { animated: true } : {}),
      }
    } else {
      source = { kind: 'sequence' }
    }
    const resolved = resolveShotSourceCamera(source, {
      document,
      width,
      height,
      clipBounds,
      ...(clip !== undefined ? { clip } : {}),
      ...(sample.kind === 'clip' && sample.frame !== null ? { frame: sample.frame } : {}),
    })
    if (resolved === null) {
      fail('invalid-input', `camera source "${input.kind}" did not resolve to an explicit shot camera`)
    }
    const shotKey = input.shotId
      ?? (input.kind === 'named' ? input.cameraId : resolved.cameraId ?? 'sequence-camera')
    return resolvedFromMatrices({
      shotKey,
      cameraId: resolved.cameraId ?? (input.kind === 'named' ? input.cameraId : null),
      kind: input.kind,
      projection: resolved.projection,
      viewMatrix: resolved.viewMatrix,
      projectionMatrix: resolved.projectionMatrix,
      near: resolved.near,
      far: resolved.far,
      position: resolved.position,
      width,
      height,
    })
  } catch (error) {
    if (error instanceof FragileSurfaceDiagnosticsError) throw error
    fail(
      'invalid-input',
      `cannot resolve shot camera (${input.kind}): ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/** Pixels per world unit laterally at a view-space depth (null if behind). */
function pixelsPerUnitAtDepth(camera: ResolvedCamera, depth: number): number | null {
  if (!(depth > EPS) || !Number.isFinite(depth)) return null
  const e = camera.projectionMatrix.elements
  const perspective = camera.projection === 'perspective'
    || (camera.projection === 'custom' && e[15] === 0)
    || e[15] === 0
  const divisor = perspective ? depth : 1
  const px = Math.abs(e[0]) * (camera.width / 2) / divisor
  const py = Math.abs(e[5]) * (camera.height / 2) / divisor
  if (!Number.isFinite(px) || !Number.isFinite(py) || px <= 0 || py <= 0) return null
  return (px + py) / 2
}

// ---------------------------------------------------------------------------
// Clip-space polygon clipping + pixel projection
// ---------------------------------------------------------------------------

interface ClipVert {
  x: number
  y: number
  z: number
  w: number
}

const CLIP_PLANES: ReadonlyArray<(v: ClipVert) => number> = [
  (v) => v.x + v.w,
  (v) => v.w - v.x,
  (v) => v.y + v.w,
  (v) => v.w - v.y,
  (v) => v.z + v.w,
  (v) => v.w - v.z,
]

function clipHomogeneousPolygon(input: readonly ClipVert[]): ClipVert[] {
  let output = [...input]
  for (const dist of CLIP_PLANES) {
    if (output.length === 0) break
    const inputPoly = output
    output = []
    for (let i = 0; i < inputPoly.length; i += 1) {
      const prev = inputPoly[(i + inputPoly.length - 1) % inputPoly.length]
      const curr = inputPoly[i]
      const prevD = dist(prev)
      const currD = dist(curr)
      const prevIn = prevD >= -1e-12
      const currIn = currD >= -1e-12
      if (currIn) {
        if (!prevIn) {
          const denom = prevD - currD
          if (Math.abs(denom) > 1e-300) {
            const t = prevD / denom
            output.push({
              x: prev.x + (curr.x - prev.x) * t,
              y: prev.y + (curr.y - prev.y) * t,
              z: prev.z + (curr.z - prev.z) * t,
              w: prev.w + (curr.w - prev.w) * t,
            })
          }
        }
        output.push(curr)
      } else if (prevIn) {
        const denom = prevD - currD
        if (Math.abs(denom) > 1e-300) {
          const t = prevD / denom
          output.push({
            x: prev.x + (curr.x - prev.x) * t,
            y: prev.y + (curr.y - prev.y) * t,
            z: prev.z + (curr.z - prev.z) * t,
            w: prev.w + (curr.w - prev.w) * t,
          })
        }
      }
    }
  }
  return output
}

function toClipVerts(
  points: readonly Vec3[],
  viewProj: THREE.Matrix4,
): ClipVert[] {
  return points.map((p) => {
    const v = new THREE.Vector4(p.x, p.y, p.z, 1).applyMatrix4(viewProj)
    return { x: v.x, y: v.y, z: v.z, w: v.w }
  })
}

function clipToPixels(clipped: readonly ClipVert[], width: number, height: number): Point2[] | null {
  const out: Point2[] = []
  for (const v of clipped) {
    if (!Number.isFinite(v.x + v.y + v.z + v.w) || Math.abs(v.w) <= 1e-12) return null
    out.push({
      x: ((v.x / v.w) + 1) * (width / 2),
      y: (1 - (v.y / v.w)) * (height / 2),
    })
  }
  return out
}

interface ScreenFace {
  /** Whole-loop clipped pixel polygon (for width measurement). */
  polygonPx: Point2[]
  /** Per-triangle clipped pixel polygons (for overlap area). */
  trianglesPx: Point2[][]
  areaPx: number
  boundsPx: { minX: number; maxX: number; minY: number; maxY: number }
}

function screenBounds(points: readonly Point2[]): ScreenFace['boundsPx'] {
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const p of points) {
    minX = Math.min(minX, p.x)
    maxX = Math.max(maxX, p.x)
    minY = Math.min(minY, p.y)
    maxY = Math.max(maxY, p.y)
  }
  return { minX, maxX, minY, maxY }
}

// ---------------------------------------------------------------------------
// Face appearance helpers
// ---------------------------------------------------------------------------

interface FaceAppearanceInfo {
  isLight: boolean
  isBlend: boolean
  alphaMode: AlphaMode | null
  twoSided: boolean
}

function faceAppearance(
  document: ProjectDocument,
  partMeshFacesLength: number,
  face: Face,
): FaceAppearanceInfo {
  const alphaMode = resolveAlphaMode(document, face)
  const alpha = face.textureId === null
    ? resolveFaceAppearanceColor(document, face)[3]
    : face.baseColor[3]
  // Canonical blend resolution (sceneObjects): explicit BLEND blends,
  // explicit OPAQUE/MASK are opaque regardless of stored alpha, and only
  // an unspecified alpha mode falls back to the legacy alpha < 255 rule.
  const isBlend = alphaMode === 'BLEND' || (alphaMode === null && alpha < 255)
  const materialId = face.materialId ?? null
  const material = materialId === null
    ? undefined
    : documentMaterials(document).find((candidate) => candidate.id === materialId)
  // Canonical sidedness precedence (meshGeometry): an explicit record
  // value (true OR false) overrides the face flag / legacy one-face rule.
  const twoSided = resolveMaterialDoubleSided(material)
    ?? isEffectivelyTwoSided(face, { faces: new Array(partMeshFacesLength) as Face[] })
  return {
    isLight: resolveEmissive(document, face) !== null || resolveUnlit(document, face) === true,
    isBlend,
    alphaMode,
    twoSided,
  }
}

function shareMeshEdge(a: Face, b: Face): boolean {
  if (a.vertexIds.length < 2 || b.vertexIds.length < 2) return false
  const edgesB = new Set<string>()
  for (let i = 0; i < b.vertexIds.length; i += 1) {
    const u = b.vertexIds[i]
    const v = b.vertexIds[(i + 1) % b.vertexIds.length]
    edgesB.add(u < v ? `${u}\u0000${v}` : `${v}\u0000${u}`)
  }
  for (let i = 0; i < a.vertexIds.length; i += 1) {
    const u = a.vertexIds[i]
    const v = a.vertexIds[(i + 1) % a.vertexIds.length]
    if (edgesB.has(u < v ? `${u}\u0000${v}` : `${v}\u0000${u}`)) return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Issue aggregation
// ---------------------------------------------------------------------------

interface IssueObservation {
  cls: FragileSurfaceIssueClass
  severity: FragileSurfaceIssue['severity']
  defectClaim: boolean
  candidate: boolean
  partIds: string[]
  faceIds: string[]
  shotKey: string
  cameraId: string | null
  textureId: string | null
  edgeVertexIds: [string, string] | null
  sample: FragileSampleRef
  /** Lower is worse; equal keeps the first observation. */
  score: number
  measurements: Record<string, number>
  thresholdPx: number | null
  thresholdNdc: number | null
  witnessPoint: Vec3 | null
  detail: string
}

interface IssueAgg {
  obs: IssueObservation
  min: Record<string, number>
  max: Record<string, number>
  frames: number[]
  observedCount: number
}

function issueKeyOf(obs: IssueObservation): string {
  const parts = [...new Set(obs.partIds)].sort()
  const faces = [...new Set(obs.faceIds)].sort()
  return [obs.cls, parts.join(','), faces.join(','), obs.shotKey].join('|')
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort()
}

// ---------------------------------------------------------------------------
// Main diagnostics
// ---------------------------------------------------------------------------

export function measureFragileSurfaceDiagnostics(
  document: ProjectDocument,
  request: FragileSurfaceDiagnosticsRequest,
  options: FragileSurfaceDiagnosticsOptions = {},
): FragileSurfaceDiagnostics {
  const checkCurrent = (): void => {
    if (options.signal?.aborted) fail('cancelled', 'Fragile surface diagnostics cancelled')
    if (
      options.expectedRevision !== undefined
      && options.expectedRevision !== request.revision
    ) {
      fail(
        'stale-revision',
        `Stale fragile-surface revision: expected ${options.expectedRevision}, got ${request.revision}`,
      )
    }
    if (options.isCurrent !== undefined && !options.isCurrent()) {
      fail('stale-revision', 'Fragile surface diagnostics are stale (revision moved on)')
    }
  }
  checkCurrent()
  const { normalized, samples } = normalizeRequest(document, request)
  const {
    width, height, thinStripThresholdPx, depthTieThresholdNdc,
    stripAspectRatio, edgeOnFacingCos, crossSectionFractions,
    uvAreaEpsilon, uvFullOverlapFraction, thicknessMinOverlapFraction,
    parallelToleranceDegrees, maxFacesPerPart,
    maxDepthPairChecks, maxThicknessPairChecks, maxUvPairChecks,
    maxIssues, maxFaceMeasurements, cameras,
  } = normalized

  const incompleteReasons: string[] = []
  const noteIncomplete = (reason: string): void => {
    if (!incompleteReasons.includes(reason)) incompleteReasons.push(reason)
  }
  const unsupportedSamples: FragileSurfaceDiagnostics['coverage']['unsupportedSamples'] = []

  // --- Scope resolution (parts + groups; unknown ids are unsupported) ---
  const knownPartIds = new Set(document.parts.map((part) => part.id))
  const groupIds = new Set(document.groups.map((group) => group.id))
  const scoped = new Set<string>()
  const noteUnknownScope = (id: string): void => {
    if (!unsupportedSamples.some((entry) => entry.partId === id)) {
      unsupportedSamples.push({ partId: id, reason: 'unknown-part-or-group' })
    }
    noteIncomplete(`skipped scope id "${id}": unknown-part-or-group`)
  }
  if (request.partIds === undefined) {
    for (const id of knownPartIds) scoped.add(id)
  } else {
    for (const id of request.partIds) {
      if (knownPartIds.has(id)) scoped.add(id)
      else if (groupIds.has(id)) {
        for (const pid of collectGroupPartIds(document, id)) scoped.add(pid)
      } else noteUnknownScope(id)
    }
  }
  const scopedPartIds = [...scoped].sort()
  if (scopedPartIds.length === 0 && unsupportedSamples.length === 0) {
    noteIncomplete('empty scope: no parts requested; coverage stays unknown')
  }
  const partById = new Map(document.parts.map((part) => [part.id, part]))
  const faceByPartFace = new Map<string, Face>()
  for (const partId of scopedPartIds) {
    const part = partById.get(partId)!
    for (const face of part.mesh.faces) faceByPartFace.set(`${partId}\u0000${face.id}`, face)
  }
  const appearanceByKey = new Map<string, FaceAppearanceInfo>()
  const appearanceFor = (partId: string, face: Face): FaceAppearanceInfo => {
    const key = `${partId}\u0000${face.id}`
    let cached = appearanceByKey.get(key)
    if (cached === undefined) {
      cached = faceAppearance(document, partById.get(partId)!.mesh.faces.length, face)
      appearanceByKey.set(key, cached)
    }
    return cached
  }

  // --- Per-part aggregate diagnostics across samples ---
  interface PartAgg {
    supportedInAllSamples: boolean
    facesTruncated: boolean
    unsupportedReasons: string[]
    faceCountTotal: number
  }
  const partAgg = new Map<string, PartAgg>()
  for (const partId of scopedPartIds) {
    partAgg.set(partId, {
      supportedInAllSamples: true,
      facesTruncated: false,
      unsupportedReasons: [],
      faceCountTotal: partById.get(partId)!.mesh.faces.length,
    })
  }
  const truncatedFacePartIds: string[] = []

  // --- Issue aggregation ---
  const issueAggs = new Map<string, IssueAgg>()
  let suppressedIssues = 0
  const addIssue = (obs: IssueObservation): void => {
    const key = issueKeyOf(obs)
    const existing = issueAggs.get(key)
    if (existing !== undefined) {
      existing.observedCount += 1
      if (obs.sample.kind === 'clip' && obs.sample.frame !== null
        && !existing.frames.includes(obs.sample.frame)) {
        existing.frames.push(obs.sample.frame)
      }
      for (const [metric, value] of Object.entries(obs.measurements)) {
        if (!Number.isFinite(value)) continue
        existing.min[metric] = Math.min(existing.min[metric] ?? Infinity, value)
        existing.max[metric] = Math.max(existing.max[metric] ?? -Infinity, value)
      }
      if (obs.score < existing.obs.score) {
        const { frames, observedCount, min, max } = existing
        issueAggs.set(key, { obs, min, max, frames, observedCount })
      }
      return
    }
    if (issueAggs.size >= maxIssues) {
      suppressedIssues += 1
      noteIncomplete(`issue list truncated at maxIssues=${maxIssues}; ${suppressedIssues} issue(s) suppressed so far`)
      return
    }
    const min: Record<string, number> = {}
    const max: Record<string, number> = {}
    for (const [metric, value] of Object.entries(obs.measurements)) {
      if (!Number.isFinite(value)) continue
      min[metric] = value
      max[metric] = value
    }
    issueAggs.set(key, {
      obs,
      min,
      max,
      frames: obs.sample.kind === 'clip' && obs.sample.frame !== null ? [obs.sample.frame] : [],
      observedCount: 1,
    })
  }

  // --- Face measurements / screen geometry per sample+camera ---
  interface FaceScreenWork {
    partId: string
    face: PosedFace
    docFace: Face
    appearance: FaceAppearanceInfo
    centroid: Vec3
    facingCos: number | null
    screen: ScreenFace | null
    status: FragileFaceMeasurementStatus
    partiallyClipped: boolean
    clippedFraction: number | null
    intrinsicLongM: number
    intrinsicShortM: number
    ppU: number | null
    eligible: boolean
  }
  const faceMeasurements: FragileFaceMeasurement[] = []
  let facesMeasured = 0
  let faceMeasurementsTruncated = false
  let depthPairChecksUsed = 0
  let thicknessPairChecksUsed = 0
  let depthBudgetHit = false
  let thicknessBudgetHit = false

  interface ThicknessAgg {
    signedMin: number
    signedMax: number
    overlapFraction: number
    samplesObserved: number
  }
  const thicknessAggs = new Map<string, ThicknessAgg>()

  const clipBounds = visiblePosedBounds(document)
  let firstShotKeyResolved: string | null = null
  let firstCameraIdResolved: string | null = null
  const shots: FragileShotInfo[] = []
  const seenShots = new Set<string>()

  const parallelCos = Math.cos((parallelToleranceDegrees * Math.PI) / 180)

  for (const sample of samples) {
    checkCurrent()
    let snapshot: PosedFrameSnapshot
    try {
      snapshot = resolvePosedFrameSnapshot(document, sample, scopedPartIds, {
        maxFacesPerPart,
        signal: options.signal,
        isCurrent: options.isCurrent,
        cache: options.cache,
      })
    } catch (error) {
      if (error instanceof PosedSurfaceEvidenceError) {
        fail(error.code, error.message)
      }
      throw error
    }

    // Per-part snapshot status this sample.
    const supportedThisSample = new Map<string, boolean>()
    const truncatedThisSample = new Set<string>()
    for (const partId of scopedPartIds) {
      const agg = partAgg.get(partId)!
      const geom = snapshot.parts.get(partId)
      if (geom === undefined) {
        agg.supportedInAllSamples = false
        if (!agg.unsupportedReasons.includes('missing-from-snapshot')) {
          agg.unsupportedReasons.push('missing-from-snapshot')
        }
        noteIncomplete(`part "${partId}" missing from posed snapshot at ${sample.kind} sample`)
        supportedThisSample.set(partId, false)
        continue
      }
      const diag = geom.diagnostic
      supportedThisSample.set(partId, diag.supported)
      if (!diag.supported) {
        agg.supportedInAllSamples = false
        const reason = diag.reason ?? 'unsupported'
        if (!agg.unsupportedReasons.includes(reason)) agg.unsupportedReasons.push(reason)
        if (!unsupportedSamples.some((e) => e.partId === partId && e.reason === reason)) {
          unsupportedSamples.push({ partId, reason })
        }
        noteIncomplete(`unsupported part "${partId}": ${reason}`)
      }
      if (diag.facesTruncated) {
        agg.facesTruncated = true
        truncatedThisSample.add(partId)
        if (!truncatedFacePartIds.includes(partId)) truncatedFacePartIds.push(partId)
        noteIncomplete(`faces truncated for part "${partId}" (maxFacesPerPart=${maxFacesPerPart}); screen/thickness measurements for it stay unknown`)
      }
      if (diag.skippedFaceCount > 0) {
        noteIncomplete(`part "${partId}" skipped ${diag.skippedFaceCount} face(s) in posed space`)
      }
    }

    // ---- Thickness pairing on posed faces (camera-independent) ----
    // bestThicknessByFace: key -> {thicknessM signed along own normal, status}
    interface ThicknessInfo {
      thicknessM: number | null
      status: FragileFaceMeasurement['thicknessStatus']
    }
    const thicknessByFace = new Map<string, ThicknessInfo>()
    interface ThicknessPairWork {
      partId: string
      faceAId: string
      faceBId: string
      faceA: PosedFace
      faceB: PosedFace
      signedM: number
      overlapFraction: number
      pointA: Vec3
      pointB: Vec3
    }
    const thicknessPairsThisSample: ThicknessPairWork[] = []
    {
      let budgetHitThisSample = false
      for (const partId of scopedPartIds) {
        const geom = snapshot.parts.get(partId)
        if (geom === undefined || !geom.diagnostic.supported) continue
        if (truncatedThisSample.has(partId)) continue
        const faces = geom.faces
        const planeBasis = faces.map((face) => {
          // Longest-edge tangent basis in the face plane.
          let bestU: Vec3 | null = null
          let bestLen = 0
          for (let i = 0; i < face.points.length; i += 1) {
            const a = face.points[i]
            const b = face.points[(i + 1) % face.points.length]
            const edge = subVec(b, a)
            const tangent = subVec(edge, scaleVec(face.normal, dotVec(edge, face.normal)))
            const len = lengthVec(tangent)
            if (len > bestLen) {
              bestLen = len
              bestU = tangent
            }
          }
          const u = bestU !== null && bestLen > EPS ? scaleVec(bestU, 1 / bestLen) : null
          const v = u === null ? null : crossVec(face.normal, u)
          const origin = face.points[0] ?? { x: 0, y: 0, z: 0 }
          return { u, v, origin }
        })
        const areas3d = faces.map((face) => {
          let area = 0
          for (const tri of face.triangles) {
            const [ia, ib, ic] = tri
            const ab = subVec(face.points[ib], face.points[ia])
            const ac = subVec(face.points[ic], face.points[ia])
            area += lengthVec(crossVec(ab, ac)) / 2
          }
          return area
        })
        const projectToPlane = (faceIndex: number, point: Vec3): Point2 => {
          const basis = planeBasis[faceIndex]
          if (basis.u === null || basis.v === null) return { x: 0, y: 0 }
          const rel = subVec(point, basis.origin)
          return { x: dotVec(rel, basis.u), y: dotVec(rel, basis.v) }
        }
        outerThickness: for (let i = 0; i < faces.length; i += 1) {
          for (let j = i + 1; j < faces.length; j += 1) {
            if (thicknessPairChecksUsed >= maxThicknessPairChecks) {
              budgetHitThisSample = true
              thicknessBudgetHit = true
              break outerThickness
            }
            thicknessPairChecksUsed += 1
            const faceA = faces[i]
            const faceB = faces[j]
            const dotN = dotVec(faceA.normal, faceB.normal)
            if (dotN > -parallelCos + 1e-12) continue
            const centroidA = centroid3(faceA.points)
            const centroidB = centroid3(faceB.points)
            const signedM = dotVec(faceA.normal, subVec(centroidB, centroidA))
            const basisI = planeBasis[i]
            if (basisI.u === null || basisI.v === null) continue
            // Overlap of the two polygons projected into faceA's plane.
            const polysA = faceA.triangles.map((tri) => tri.map((idx) => projectToPlane(i, faceA.points[idx])))
            const polysB = faceB.triangles.map((tri) => tri.map((idx) => projectToPlane(i, faceB.points[idx])))
            let overlapArea = 0
            let weightedU = 0
            let weightedV = 0
            for (const triA of polysA) {
              for (const triB of polysB) {
                const clipped = clipConvexPolygon(triA, triB)
                if (clipped.length >= 3) {
                  const area = polygonArea2(clipped)
                  if (area > 0) {
                    overlapArea += area
                    const cu = clipped.reduce((s, p) => s + p.x, 0) / clipped.length
                    const cv = clipped.reduce((s, p) => s + p.y, 0) / clipped.length
                    weightedU += cu * area
                    weightedV += cv * area
                  }
                }
              }
            }
            const minArea = Math.min(areas3d[i], areas3d[j])
            if (minArea <= EPS || overlapArea <= EPS) continue
            const fraction = overlapArea / minArea
            if (fraction < thicknessMinOverlapFraction) continue
            const overlapUv: Point2 = { x: weightedU / overlapArea, y: weightedV / overlapArea }
            const pointA: Vec3 = {
              x: basisI.origin.x + basisI.u.x * overlapUv.x + basisI.v.x * overlapUv.y,
              y: basisI.origin.y + basisI.u.y * overlapUv.x + basisI.v.y * overlapUv.y,
              z: basisI.origin.z + basisI.u.z * overlapUv.x + basisI.v.z * overlapUv.y,
            }
            const pointB = {
              x: pointA.x + faceA.normal.x * signedM,
              y: pointA.y + faceA.normal.y * signedM,
              z: pointA.z + faceA.normal.z * signedM,
            }
            thicknessPairsThisSample.push({
              partId,
              faceAId: faceA.faceId,
              faceBId: faceB.faceId,
              faceA,
              faceB,
              signedM,
              overlapFraction: fraction,
              pointA,
              pointB,
            })
            const aggKey = `${partId}\u0000${faceA.faceId}\u0000${faceB.faceId}`
            const prev = thicknessAggs.get(aggKey)
            if (prev === undefined) {
              thicknessAggs.set(aggKey, {
                signedMin: signedM,
                signedMax: signedM,
                overlapFraction: fraction,
                samplesObserved: 1,
              })
            } else {
              prev.signedMin = Math.min(prev.signedMin, signedM)
              prev.signedMax = Math.max(prev.signedMax, signedM)
              prev.overlapFraction = Math.max(prev.overlapFraction, fraction)
              prev.samplesObserved += 1
            }
            // Per-face best opposite (largest overlap wins; first on ties).
            const noteFace = (faceId: string, value: number): void => {
              const key = `${partId}\u0000${faceId}`
              const current = thicknessByFace.get(key)
              if (current === undefined || (current.thicknessM !== null && Math.abs(value) < Math.abs(current.thicknessM))) {
                thicknessByFace.set(key, { thicknessM: value, status: 'defined' })
              } else if (current === undefined) {
                thicknessByFace.set(key, { thicknessM: value, status: 'defined' })
              }
            }
            noteFace(faceA.faceId, Math.abs(signedM))
            noteFace(faceB.faceId, Math.abs(signedM))
          }
        }
      }
      if (budgetHitThisSample) {
        noteIncomplete(`thickness pair budget exhausted (maxThicknessPairChecks=${maxThicknessPairChecks}); remaining pairings stay unknown-budget`)
      }
    }

    // ---- Per-camera screen measurements ----
    for (const cameraInput of cameras) {
      checkCurrent()
      const camera = resolveCameraForSample(document, cameraInput, sample, normalized, clipBounds)
      if (firstShotKeyResolved === null) {
        firstShotKeyResolved = camera.shotKey
        firstCameraIdResolved = camera.cameraId
      }
      const shotInfoKey = [
        camera.shotKey, camera.cameraId ?? '', camera.kind,
        sample.kind, sample.clipId ?? '', sample.frame ?? '',
        camera.near ?? '', camera.far ?? '',
        camera.position ? `${camera.position.x},${camera.position.y},${camera.position.z}` : '',
      ].join('|')
      if (!seenShots.has(shotInfoKey)) {
        seenShots.add(shotInfoKey)
        shots.push({
          shotKey: camera.shotKey,
          cameraId: camera.cameraId,
          kind: camera.kind,
          width,
          height,
          projection: camera.projection,
          near: camera.near,
          far: camera.far,
          sample: { kind: sample.kind, clipId: sample.clipId, frame: sample.frame },
        })
      }
      const sampleRef: FragileSampleRef = {
        kind: sample.kind,
        clipId: sample.clipId,
        frame: sample.frame,
        cameraId: camera.cameraId,
        shotKey: camera.shotKey,
      }
      const viewProj = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.viewMatrix)
      const camPos = camera.position

      const work: FaceScreenWork[] = []
      for (const partId of scopedPartIds) {
        const geom = snapshot.parts.get(partId)
        if (geom === undefined || !geom.diagnostic.supported) continue
        for (const face of geom.faces) {
          checkCurrent()
          const docFace = faceByPartFace.get(`${partId}\u0000${face.faceId}`)
          if (docFace === undefined) continue
          const appearance = appearanceFor(partId, docFace)
          const centroid = centroid3(face.points)
          // Intrinsic in-plane extents.
          let basisU: Vec3 | null = null
          let basisV: Vec3 | null = null
          {
            let bestEdge: Vec3 | null = null
            let bestLen = 0
            for (let i = 0; i < face.points.length; i += 1) {
              const a = face.points[i]
              const b = face.points[(i + 1) % face.points.length]
              const edge = subVec(b, a)
              const tangent = subVec(edge, scaleVec(face.normal, dotVec(edge, face.normal)))
              const len = lengthVec(tangent)
              if (len > bestLen) {
                bestLen = len
                bestEdge = tangent
              }
            }
            if (bestEdge !== null && bestLen > EPS) {
              basisU = scaleVec(bestEdge, 1 / bestLen)
              basisV = crossVec(face.normal, basisU)
            }
          }
          let intrinsicLongM = 0
          let intrinsicShortM = 0
          if (basisU !== null && basisV !== null) {
            const pts2: Point2[] = face.points.map((p) => ({
              x: dotVec(p, basisU!),
              y: dotVec(p, basisV!),
            }))
            const ext = intrinsicExtents2(pts2)
            intrinsicLongM = ext.long
            intrinsicShortM = ext.short
          }
          const intrinsicAspect = intrinsicShortM > EPS ? intrinsicLongM / intrinsicShortM : Infinity
          const eligible = intrinsicAspect >= stripAspectRatio || appearance.isLight

          // Facing + view depth.
          let facingCos: number | null = null
          let ppU: number | null = null
          if (camPos !== null && isFiniteVec(camPos)) {
            const toCam = normalizeVec(subVec(camPos, centroid))
            if (toCam !== null) facingCos = dotVec(face.normal, toCam)
            const viewPoint = new THREE.Vector3(centroid.x, centroid.y, centroid.z)
              .applyMatrix4(camera.viewMatrix)
            ppU = pixelsPerUnitAtDepth(camera, -viewPoint.z)
          }

          // Clip-space projection of the whole loop and per-triangle fans.
          const clipVerts = toClipVerts(face.points, viewProj)
          const allBehind = clipVerts.length > 0 && clipVerts.every((v) => v.w < -1e-12)
          const clippedLoop = clipHomogeneousPolygon(clipVerts)
          const polygonPx = clippedLoop.length >= 3 ? clipToPixels(clippedLoop, width, height) : null
          const partiallyClipped = clipVerts.some((v) => CLIP_PLANES.some((d) => d(v) < -1e-12))
            || clippedLoop.length !== clipVerts.length

          let status: FragileFaceMeasurementStatus
          let screen: ScreenFace | null = null
          let clippedFraction: number | null = null
          if (facingCos !== null && facingCos < -1e-9 && !appearance.twoSided) {
            status = 'unseen-backface'
          } else if (camPos === null) {
            status = 'unknown'
            noteIncomplete(`camera position unavailable for shot "${camera.shotKey}"; facing tests stay unknown`)
          } else if (allBehind) {
            status = 'behind-camera'
          } else if (polygonPx === null || polygonPx.length < 3) {
            status = 'outside-frustum'
          } else {
            status = 'measured'
            const trianglesPx: Point2[][] = []
            for (const tri of face.triangles) {
              const triClip = clipHomogeneousPolygon(tri.map((idx) => clipVerts[idx]))
              if (triClip.length >= 3) {
                const px = clipToPixels(triClip, width, height)
                if (px !== null && px.length >= 3) trianglesPx.push(px)
              }
            }
            const areaPx = polygonArea2(polygonPx)
            // Unclipped projected area (visible fraction) when computable.
            let unclippedArea: number | null = null
            if (clipVerts.every((v) => v.w > 1e-9)) {
              const px = clipToPixels(clipVerts, width, height)
              if (px !== null) unclippedArea = polygonArea2(px)
            }
            clippedFraction = unclippedArea !== null && unclippedArea > EPS
              ? areaPx / unclippedArea
              : null
            screen = {
              polygonPx,
              trianglesPx,
              areaPx,
              boundsPx: screenBounds(polygonPx),
            }
          }

          const workEntry: FaceScreenWork = {
            partId,
            face,
            docFace,
            appearance,
            centroid,
            facingCos,
            screen,
            status,
            partiallyClipped,
            clippedFraction,
            intrinsicLongM,
            intrinsicShortM,
            ppU,
            eligible,
          }
          work.push(workEntry)

          // Cross sections on the clipped pixel polygon (PCA long axis).
          let projectedLengthPx: number | null = null
          let overallWidthPx: number | null = null
          let minCrossWidthPx: number | null = null
          let medianCrossWidthPx: number | null = null
          const crossWidths: number[] = []
          if (screen !== null) {
            const pts = screen.polygonPx
            let cx = 0
            let cy = 0
            for (const p of pts) {
              cx += p.x
              cy += p.y
            }
            cx /= pts.length
            cy /= pts.length
            let sxx = 0
            let syy = 0
            let sxy = 0
            for (const p of pts) {
              const dx = p.x - cx
              const dy = p.y - cy
              sxx += dx * dx
              syy += dy * dy
              sxy += dx * dy
            }
            const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy)
            const axisCandidates = [theta, theta + Math.PI / 2]
            // Long axis = principal axis (largest variance direction).
            const varianceAlong = (angle: number): number => {
              const ux = Math.cos(angle)
              const uy = Math.sin(angle)
              let total = 0
              for (const p of pts) total += ((p.x - cx) * ux + (p.y - cy) * uy) ** 2
              return total
            }
            const longAngle = varianceAlong(axisCandidates[0]) >= varianceAlong(axisCandidates[1])
              ? axisCandidates[0]
              : axisCandidates[1]
            const lu = { x: Math.cos(longAngle), y: Math.sin(longAngle) }
            const lv = { x: -lu.y, y: lu.x }
            const ts = pts.map((p) => ({
              t: (p.x - cx) * lu.x + (p.y - cy) * lu.y,
              s: (p.x - cx) * lv.x + (p.y - cy) * lv.y,
            }))
            let minT = Infinity
            let maxT = -Infinity
            let minS = Infinity
            let maxS = -Infinity
            for (const q of ts) {
              minT = Math.min(minT, q.t)
              maxT = Math.max(maxT, q.t)
              minS = Math.min(minS, q.s)
              maxS = Math.max(maxS, q.s)
            }
            projectedLengthPx = maxT - minT
            overallWidthPx = maxS - minS
            for (const fraction of crossSectionFractions) {
              const tLine = minT + fraction * (maxT - minT)
              const sValues: number[] = []
              for (let i = 0; i < ts.length; i += 1) {
                const a = ts[i]
                const b = ts[(i + 1) % ts.length]
                const da = a.t - tLine
                const db = b.t - tLine
                if (Math.abs(da) <= 1e-12) sValues.push(a.s)
                else if (da * db < 0) {
                  const t = da / (da - db)
                  sValues.push(a.s + (b.s - a.s) * t)
                }
              }
              if (sValues.length >= 2) {
                crossWidths.push(Math.max(...sValues) - Math.min(...sValues))
              }
            }
            if (crossWidths.length > 0) {
              minCrossWidthPx = Math.min(...crossWidths)
              const sorted = [...crossWidths].sort((a, b) => a - b)
              medianCrossWidthPx = sorted[Math.floor(sorted.length / 2)]
            } else {
              minCrossWidthPx = overallWidthPx
              medianCrossWidthPx = overallWidthPx
            }
          }

          const intrinsicShortProjectedPx = ppU !== null ? intrinsicShortM * ppU : null
          const thicknessInfo = thicknessByFace.get(`${partId}\u0000${face.faceId}`)
          let thicknessM: number | null = null
          let thicknessStatus: FragileFaceMeasurement['thicknessStatus']
          if (!supportedThisSample.get(partId)) {
            thicknessStatus = 'unknown-unsupported'
          } else if (truncatedThisSample.has(partId)) {
            thicknessStatus = 'unknown-truncated'
          } else if (thicknessInfo !== undefined && thicknessInfo.status === 'defined') {
            thicknessM = thicknessInfo.thicknessM
            thicknessStatus = 'defined'
          } else if (thicknessBudgetHit) {
            thicknessStatus = 'unknown-budget'
          } else {
            thicknessStatus = 'undefined-no-opposite'
          }

          let uvAreaPx: number | null = null
          if (docFace.textureId !== null) {
            const texture = document.textures.find((candidate) => candidate.id === docFace.textureId)
            if (texture !== undefined) {
              uvAreaPx = uvPolygonAreaPx(docFace, texture, uvAreaEpsilon)
            }
          }
          const texelsPerScreenPixel = uvAreaPx !== null && screen !== null && screen.areaPx > EPS
            ? Math.sqrt(uvAreaPx / screen.areaPx)
            : null

          facesMeasured += 1
          if (faceMeasurements.length < maxFaceMeasurements) {
            faceMeasurements.push({
              sample: sampleRef,
              partId,
              faceId: face.faceId,
              status,
              visible: screen !== null,
              twoSided: appearance.twoSided,
              facingCos: facingCos !== null ? round9(facingCos) : null,
              partiallyClipped,
              clippedFraction: clippedFraction !== null ? round9(clippedFraction) : null,
              projectedAreaPx: screen !== null ? round9(screen.areaPx) : null,
              projectedLengthPx: projectedLengthPx !== null ? round9(projectedLengthPx) : null,
              overallWidthPx: overallWidthPx !== null ? round9(overallWidthPx) : null,
              minCrossSectionWidthPx: minCrossWidthPx !== null ? round9(minCrossWidthPx) : null,
              crossSectionWidthsPx: crossWidths.map(round9),
              intrinsicLongM: round9(intrinsicLongM),
              intrinsicShortM: round9(intrinsicShortM),
              intrinsicAspect: Number.isFinite(intrinsicAspect) ? round9(intrinsicAspect) : null,
              intrinsicShortProjectedPx: intrinsicShortProjectedPx !== null ? round9(intrinsicShortProjectedPx) : null,
              pixelsPerUnitAtCentroid: ppU !== null ? round9(ppU) : null,
              thicknessM,
              thicknessStatus,
              uvAreaPx: uvAreaPx !== null ? round9(uvAreaPx) : null,
              texelsPerScreenPixel: texelsPerScreenPixel !== null ? round9(texelsPerScreenPixel) : null,
              isLight: appearance.isLight,
              isBlend: appearance.isBlend,
              alphaMode: appearance.alphaMode,
              witnessPoint: { x: round9(centroid.x), y: round9(centroid.y), z: round9(centroid.z) },
            })
          } else if (!faceMeasurementsTruncated) {
            faceMeasurementsTruncated = true
            noteIncomplete(`face measurement list truncated at maxFaceMeasurements=${maxFaceMeasurements}`)
          }

          // --- Thin-strip / edge-on / subpixel-light classification ---
          if (screen !== null && eligible && minCrossWidthPx !== null && minCrossWidthPx < thinStripThresholdPx) {
            const facingAbs = facingCos !== null ? Math.abs(facingCos) : null
            let cls: FragileSurfaceIssueClass
            let detail: string
            if (facingAbs !== null && facingAbs <= edgeOnFacingCos
              && intrinsicShortProjectedPx !== null && intrinsicShortProjectedPx >= thinStripThresholdPx) {
              cls = 'edge-on-collapse'
              detail = `edge-on collapse: min cross-section ${round9(minCrossWidthPx)}px < ${thinStripThresholdPx}px threshold while intrinsic short dimension projects ${round9(intrinsicShortProjectedPx)}px fronto-parallel (facing |cos|=${round9(facingAbs)})`
            } else if (appearance.isLight) {
              cls = 'subpixel-light'
              detail = `subpixel light: min cross-section ${round9(minCrossWidthPx)}px < ${thinStripThresholdPx}px threshold at shot resolution`
            } else {
              cls = 'subpixel-thin-strip'
              detail = `thin strip lost at shot resolution: min cross-section ${round9(minCrossWidthPx)}px < ${thinStripThresholdPx}px threshold`
            }
            addIssue({
              cls,
              severity: 'risk',
              defectClaim: false,
              candidate: true,
              partIds: [partId],
              faceIds: [face.faceId],
              shotKey: camera.shotKey,
              cameraId: camera.cameraId,
              textureId: docFace.textureId,
              edgeVertexIds: null,
              sample: sampleRef,
              score: minCrossWidthPx,
              measurements: buildRecord({
                minCrossSectionWidthPx: minCrossWidthPx,
                medianCrossSectionWidthPx: medianCrossWidthPx ?? minCrossWidthPx,
                overallWidthPx: overallWidthPx ?? minCrossWidthPx,
                projectedLengthPx: projectedLengthPx ?? 0,
                projectedAreaPx: screen.areaPx,
                intrinsicShortM,
                intrinsicLongM,
                ...(intrinsicShortProjectedPx !== null ? { intrinsicShortProjectedPx } : {}),
                ...(facingAbs !== null ? { facingCosAbs: facingAbs } : {}),
                ...(thicknessM !== null ? { thicknessM } : {}),
              }),
              thresholdPx: thinStripThresholdPx,
              thresholdNdc: null,
              witnessPoint: { ...centroid },
              detail,
            })
          }
        }
      }

      // --- Subpixel thickness (edge-on sheets with a defined opposite) ---
      for (const pair of thicknessPairsThisSample) {
        const entryA = work.find((w) => w.partId === pair.partId && w.face.faceId === pair.faceAId)
        const entryB = work.find((w) => w.partId === pair.partId && w.face.faceId === pair.faceBId)
        const visibleEntry = entryA?.screen !== null && entryA?.screen !== undefined
          ? entryA
          : entryB?.screen !== null && entryB?.screen !== undefined
            ? entryB
            : null
        if (visibleEntry === null || visibleEntry === undefined) continue
        const facingAbs = visibleEntry.facingCos !== null ? Math.abs(visibleEntry.facingCos) : null
        if (facingAbs === null || facingAbs > edgeOnFacingCos) continue
        // Project the thickness segment between the overlap points.
        const projPoint = (p: Vec3): Point2 | null => {
          const v = new THREE.Vector4(p.x, p.y, p.z, 1).applyMatrix4(viewProj)
          if (Math.abs(v.w) <= 1e-12 || !Number.isFinite(v.x + v.y + v.z + v.w)) return null
          return {
            x: ((v.x / v.w) + 1) * (width / 2),
            y: (1 - (v.y / v.w)) * (height / 2),
          }
        }
        const pa = projPoint(pair.pointA)
        const pb = projPoint(pair.pointB)
        if (pa === null || pb === null) continue
        const projectedThicknessPx = Math.hypot(pb.x - pa.x, pb.y - pa.y)
        if (projectedThicknessPx >= thinStripThresholdPx) continue
        const witness: Vec3 = {
          x: (pair.pointA.x + pair.pointB.x) / 2,
          y: (pair.pointA.y + pair.pointB.y) / 2,
          z: (pair.pointA.z + pair.pointB.z) / 2,
        }
        addIssue({
          cls: 'subpixel-thickness',
          severity: 'risk',
          defectClaim: false,
          candidate: true,
          partIds: [pair.partId],
          faceIds: [pair.faceAId, pair.faceBId],
          shotKey: camera.shotKey,
          cameraId: camera.cameraId,
          textureId: null,
          edgeVertexIds: null,
          sample: sampleRef,
          score: projectedThicknessPx,
          measurements: buildRecord({
            projectedThicknessPx,
            thicknessM: Math.abs(pair.signedM),
            overlapFraction: pair.overlapFraction,
            facingCosAbs: facingAbs,
          }),
          thresholdPx: thinStripThresholdPx,
          thresholdNdc: null,
          witnessPoint: witness,
          detail: `sheet thickness ${round9(Math.abs(pair.signedM))}m projects to ${round9(projectedThicknessPx)}px (< ${thinStripThresholdPx}px) edge-on at shot resolution`,
        })
      }

      // --- Depth ties over clipped pixel-polygon overlaps ---
      if (camPos !== null && camera.projectionInverse !== null && camera.viewInverse !== null) {
        const visibleWork = work.filter((w) => w.screen !== null)
        const rayDirForPixel = (px: number, py: number): Vec3 | null => {
          const ndcX = (2 * px) / width - 1
          const ndcY = 1 - (2 * py) / height
          const unproject = (ndcZ: number): Vec3 | null => {
            const clip = new THREE.Vector4(ndcX, ndcY, ndcZ, 1).applyMatrix4(camera.projectionInverse!)
            if (Math.abs(clip.w) <= 1e-12 || !Number.isFinite(clip.x + clip.y + clip.z + clip.w)) return null
            const view = new THREE.Vector3(clip.x / clip.w, clip.y / clip.w, clip.z / clip.w)
              .applyMatrix4(camera.viewInverse!)
            return { x: view.x, y: view.y, z: view.z }
          }
          const a = unproject(-1)
          const b = unproject(1)
          if (a === null || b === null) return null
          return normalizeVec(subVec(b, a))
        }
        const ndcZOf = (p: Vec3): number | null => {
          const v = new THREE.Vector4(p.x, p.y, p.z, 1).applyMatrix4(viewProj)
          if (Math.abs(v.w) <= 1e-12 || !Number.isFinite(v.x + v.y + v.z + v.w)) return null
          return v.z / v.w
        }
        depthOuter: for (let i = 0; i < visibleWork.length; i += 1) {
          for (let j = i + 1; j < visibleWork.length; j += 1) {
            const a = visibleWork[i]
            const b = visibleWork[j]
            const boundsA = a.screen!.boundsPx
            const boundsB = b.screen!.boundsPx
            if (boundsA.maxX < boundsB.minX || boundsB.maxX < boundsA.minX
              || boundsA.maxY < boundsB.minY || boundsB.maxY < boundsA.minY) {
              continue
            }
            // Adjacent non-parallel faces legitimately meet at their shared
            // edge (depth separation → 0 there); parallel/coplanar faces
            // sharing an edge are duplicates/ties and stay in scope.
            if (a.partId === b.partId
              && shareMeshEdge(a.docFace, b.docFace)
              && Math.abs(dotVec(a.face.normal, b.face.normal)) < parallelCos - 1e-12) {
              continue
            }
            if (depthPairChecksUsed >= maxDepthPairChecks) {
              depthBudgetHit = true
              noteIncomplete(`depth pair budget exhausted (maxDepthPairChecks=${maxDepthPairChecks}); remaining pairs stay unknown`)
              break depthOuter
            }
            depthPairChecksUsed += 1
            // Pixel overlap of per-triangle clipped polygons.
            let overlapAreaPx = 0
            let weightedX = 0
            let weightedY = 0
            const samplePixels: Point2[] = []
            const seenPixel = new Set<string>()
            const pushSample = (p: Point2): void => {
              const key = `${Math.round(p.x * 1000)},${Math.round(p.y * 1000)}`
              if (seenPixel.has(key)) return
              seenPixel.add(key)
              if (samplePixels.length < 12) samplePixels.push(p)
            }
            for (const triA of a.screen!.trianglesPx) {
              for (const triB of b.screen!.trianglesPx) {
                const clipped = clipConvexPolygon(triA, triB)
                if (clipped.length < 3) continue
                const area = polygonArea2(clipped)
                if (area <= 1e-9) continue
                overlapAreaPx += area
                const cx = clipped.reduce((s, p) => s + p.x, 0) / clipped.length
                const cy = clipped.reduce((s, p) => s + p.y, 0) / clipped.length
                weightedX += cx * area
                weightedY += cy * area
                for (const p of clipped) pushSample(p)
              }
            }
            if (overlapAreaPx <= 1e-9) continue
            pushSample({ x: weightedX / overlapAreaPx, y: weightedY / overlapAreaPx })

            // Ray/plane separations at sampled overlap points.
            const planeHit = (rayDir: Vec3, workEntry: FaceScreenWork): { t: number; point: Vec3 } | null => {
              const normal = workEntry.face.normal
              const denom = dotVec(normal, rayDir)
              if (Math.abs(denom) <= 1e-12) return null
              const planePoint = workEntry.face.points[0]
              const t = dotVec(normal, subVec(planePoint, camPos!)) / denom
              if (!Number.isFinite(t)) return null
              return {
                t,
                point: {
                  x: camPos!.x + rayDir.x * t,
                  y: camPos!.y + rayDir.y * t,
                  z: camPos!.z + rayDir.z * t,
                },
              }
            }
            const separationsNdc: number[] = []
            const separationsM: number[] = []
            let witnessWorst: Vec3 | null = null
            let worstAbsNdc = Infinity
            let signPositive = false
            let signNegative = false
            for (const pixel of samplePixels) {
              const rayDir = rayDirForPixel(pixel.x, pixel.y)
              if (rayDir === null) continue
              const hitA = planeHit(rayDir, a)
              const hitB = planeHit(rayDir, b)
              if (hitA === null || hitB === null) continue
              const sepM = hitB.t - hitA.t
              const za = ndcZOf(hitA.point)
              const zb = ndcZOf(hitB.point)
              if (za === null || zb === null) continue
              const sepNdc = zb - za
              separationsM.push(sepM)
              separationsNdc.push(sepNdc)
              if (sepM > 1e-12) signPositive = true
              else if (sepM < -1e-12) signNegative = true
              if (Math.abs(sepNdc) < worstAbsNdc) {
                worstAbsNdc = Math.abs(sepNdc)
                witnessWorst = {
                  x: (hitA.point.x + hitB.point.x) / 2,
                  y: (hitA.point.y + hitB.point.y) / 2,
                  z: (hitA.point.z + hitB.point.z) / 2,
                }
              }
            }
            if (separationsNdc.length === 0) continue
            // Crossing planes change sign across the overlap: that is a
            // penetration/crossing concern (G1), not a depth tie.
            if (signPositive && signNegative) continue
            const sortedAbs = [...separationsNdc].map(Math.abs).sort((x, y) => x - y)
            const medianAbsNdc = sortedAbs[Math.floor(sortedAbs.length / 2)]
            if (medianAbsNdc > depthTieThresholdNdc) continue
            const byAbs = separationsNdc
              .map((value, index) => ({ value, m: separationsM[index] }))
              .sort((x, y) => Math.abs(x.value) - Math.abs(y.value))
            const atWorstPair = byAbs[0]
            const eitherBlend = a.appearance.isBlend || b.appearance.isBlend
            addIssue({
              cls: eitherBlend ? 'transparent-depth-tie' : 'depth-tie',
              severity: 'risk',
              defectClaim: false,
              candidate: true,
              partIds: [a.partId, b.partId],
              faceIds: [a.face.faceId, b.face.faceId],
              shotKey: camera.shotKey,
              cameraId: camera.cameraId,
              textureId: a.docFace.textureId ?? b.docFace.textureId,
              edgeVertexIds: null,
              sample: sampleRef,
              score: medianAbsNdc,
              measurements: buildRecord({
                absSeparationNdc: medianAbsNdc,
                absSeparationNdcMin: sortedAbs[0],
                absSeparationNdcMax: sortedAbs[sortedAbs.length - 1],
                separationM: Math.abs(atWorstPair.m),
                overlapAreaPx,
                samplesUsed: separationsNdc.length,
              }),
              thresholdPx: null,
              thresholdNdc: depthTieThresholdNdc,
              witnessPoint: witnessWorst,
              detail: eitherBlend
                ? `transparent depth tie: |ΔNDC| ${round9(medianAbsNdc)} ≤ ${depthTieThresholdNdc} over ${round9(overlapAreaPx)}px² overlap (risk only — overlap alone does not prove a sorting defect)`
                : `depth tie: |ΔNDC| ${round9(medianAbsNdc)} ≤ ${depthTieThresholdNdc} over ${round9(overlapAreaPx)}px² overlap (z-fighting risk)`,
            })
          }
        }
      }
      // When the camera position/inverses are unavailable, depth ties stay
      // unknown; that incompleteness is already noted per face above.
    }
  }
  if (depthBudgetHit) {
    // Reason already noted at exhaustion.
  }
  if (thicknessBudgetHit && !incompleteReasons.some((r) => r.includes('thickness pair budget'))) {
    noteIncomplete(`thickness pair budget exhausted (maxThicknessPairChecks=${maxThicknessPairChecks})`)
  }

  const poseIndependentShotKey = firstShotKeyResolved ?? 'explicit-camera'
  const poseIndependentCameraId = firstCameraIdResolved

  // -------------------------------------------------------------------------
  // UV conflicts + atlas coverage (document topology, pose-independent)
  // -------------------------------------------------------------------------
  const uvPairs: FragileUvPair[] = []
  const atlas: FragileAtlasCoverage[] = []
  let uvPairChecksUsed = 0
  {
    const declared = new Set<string>()
    for (const pair of request.intentionalUvPairs ?? []) {
      const refs = [
        `${pair.faceA.partId}\u0000${pair.faceA.faceId}`,
        `${pair.faceB.partId}\u0000${pair.faceB.faceId}`,
      ].sort()
      declared.add(refs.join('\u0001'))
    }
    interface UvCandidate {
      partId: string
      face: Face
      triangles: Array<[Point2, Point2, Point2]>
      areaUv: number
      signedUvArea: number
      degenerate: boolean
      outOfRange: boolean
      uvs: Array<{ u: number; v: number }>
    }
    const textureIdsInScope = new Set<string>()
    for (const partId of scopedPartIds) {
      const part = partById.get(partId)!
      for (const face of part.mesh.faces) {
        if (face.textureId !== null) textureIdsInScope.add(face.textureId)
      }
    }
    for (const textureId of [...textureIdsInScope].sort()) {
      const texture = document.textures.find((candidate) => candidate.id === textureId)
      const candidates: UvCandidate[] = []
      const outOfRangeFaceIds: string[] = []
      const degenerateFaceIds: string[] = []
      let uvAreaPxSum = 0
      for (const partId of scopedPartIds) {
        const part = partById.get(partId)!
        for (const face of part.mesh.faces) {
          if (face.textureId !== textureId) continue
          const uvs = (face as MappedFace).uvs
          const outOfRange = uvs.some((uv) => uv.u < 0 || uv.u > 1 || uv.v < 0 || uv.v > 1)
          if (outOfRange) outOfRangeFaceIds.push(face.id)
          const uvAreaUv = uvPolygonAreaUv(uvs)
          const incompleteLoop = uvs.length !== face.vertexIds.length || uvs.length < 3
          const degenerate = incompleteLoop || uvAreaUv <= uvAreaEpsilon
          if (degenerate) degenerateFaceIds.push(face.id)
          if (texture !== undefined) uvAreaPxSum += uvAreaUv * texture.width * texture.height
          let triangles: UvCandidate['triangles'] = []
          if (!degenerate && texture !== undefined) {
            const corners3 = uvs.map((uv) => ({ x: uv.u, y: uv.v, z: 0 }))
            triangles = triangulateFace(corners3, { x: 0, y: 0, z: 1 }).map(
              ([ia, ib, ic]) => [
                { x: uvs[ia].u, y: uvs[ia].v },
                { x: uvs[ib].u, y: uvs[ib].v },
                { x: uvs[ic].u, y: uvs[ic].v },
              ] as [Point2, Point2, Point2],
            )
          }
          candidates.push({
            partId,
            face,
            triangles,
            areaUv: uvAreaUv,
            signedUvArea: signedArea2(uvs.map((uv) => ({ x: uv.u, y: uv.v }))),
            degenerate,
            outOfRange,
            uvs: uvs.map((uv) => ({ ...uv })),
          })
        }
      }
      if (texture === undefined) {
        atlas.push({
          textureId,
          kind: 'unknown',
          width: null,
          height: null,
          status: 'unknown-missing-texture',
          mappedFaceCount: candidates.length,
          uvAreaPxSum: null,
          uvCoverageFractionSum: null,
          outOfRangeFaceIds,
          degenerateFaceIds,
        })
        noteIncomplete(`texture "${textureId}" referenced by ${candidates.length} scoped face(s) is missing; its UV pairs stay unknown`)
        continue
      }
      atlas.push({
        textureId,
        kind: texture.kind === 'imported' ? 'imported' : 'slot',
        width: texture.width,
        height: texture.height,
        status: 'complete',
        mappedFaceCount: candidates.length,
        uvAreaPxSum: round9(uvAreaPxSum),
        uvCoverageFractionSum: round9(uvAreaPxSum / Math.max(1, texture.width * texture.height)),
        outOfRangeFaceIds,
        degenerateFaceIds,
      })

      const live = candidates.filter((c) => !c.degenerate)
      let budgetHit = false
      uvOuter: for (let i = 0; i < live.length; i += 1) {
        for (let j = i + 1; j < live.length; j += 1) {
          if (uvPairChecksUsed >= maxUvPairChecks) {
            budgetHit = true
            break uvOuter
          }
          uvPairChecksUsed += 1
          const a = live[i]
          const b = live[j]
          let overlapUv = 0
          for (const triA of a.triangles) {
            for (const triB of b.triangles) {
              const clipped = clipConvexPolygon([...triA], [...triB])
              if (clipped.length >= 3) overlapUv += polygonArea2(clipped)
            }
          }
          if (overlapUv <= uvAreaEpsilon) continue
          const minArea = Math.min(a.areaUv, b.areaUv)
          const maxArea = Math.max(a.areaUv, b.areaUv)
          const fraction = minArea > EPS ? overlapUv / minArea : 0
          const fractionOfMax = maxArea > EPS ? overlapUv / maxArea : 0
          // "Full" overlap must cover BOTH islands: covering only the
          // smaller one (a small mirrored island inside a large one) is a
          // partial overlap of the larger island, hence a conflict.
          const fullOverlap = fractionOfMax >= uvFullOverlapFraction
          const mirrored = a.signedUvArea * b.signedUvArea < 0
          // Reuse congruence: identical UV loops up to cyclic rotation
          // (same assignment starting at a different corner) or reflection
          // (traversed in the opposite direction), within tolerance.
          const uvClose = (p: { u: number; v: number }, q: { u: number; v: number }): boolean =>
            Math.abs(p.u - q.u) <= 1e-9 && Math.abs(p.v - q.v) <= 1e-9
          const congruentLoop = ((): boolean => {
            if (a.uvs.length !== b.uvs.length || a.uvs.length === 0) return false
            const n = a.uvs.length
            for (let shift = 0; shift < n; shift += 1) {
              let rotation = true
              let reflection = true
              for (let i = 0; i < n; i += 1) {
                if (rotation && !uvClose(a.uvs[i], b.uvs[(i + shift) % n])) rotation = false
                if (reflection && !uvClose(a.uvs[i], b.uvs[((shift - i) % n + n) % n])) reflection = false
                if (!rotation && !reflection) break
              }
              if (rotation || reflection) return true
            }
            return false
          })()
          const pairKey = [
            `${a.partId}\u0000${a.face.id}`,
            `${b.partId}\u0000${b.face.id}`,
          ].sort().join('\u0001')
          const slotShared = texture.kind !== 'imported'
            && a.face.slot !== null && b.face.slot !== null && a.face.slot === b.face.slot
          let classification: FragileUvPairClassification
          if (declared.has(pairKey)) classification = 'intentional-declared'
          else if (slotShared) classification = 'intentional-slot-share'
          else if (fullOverlap && mirrored) classification = 'intentional-mirrored'
          else if (fullOverlap && congruentLoop) classification = 'intentional-reuse'
          else classification = 'overlap-conflict'
          uvPairs.push({
            textureId,
            faceA: { partId: a.partId, faceId: a.face.id },
            faceB: { partId: b.partId, faceId: b.face.id },
            classification,
            overlapAreaUv: round9(overlapUv),
            overlapAreaPx2: round9(overlapUv * texture.width * texture.height),
            fractionOfMinArea: round9(fraction),
            fractionOfMaxArea: round9(fractionOfMax),
            areaAUv: round9(a.areaUv),
            areaBUv: round9(b.areaUv),
            mirrored,
            fullOverlap,
          })
          if (classification === 'overlap-conflict') {
            addIssue({
              cls: 'uv-overlap',
              severity: 'conflict',
              defectClaim: true,
              candidate: false,
              partIds: [a.partId, b.partId],
              faceIds: [a.face.id, b.face.id],
              shotKey: poseIndependentShotKey,
              cameraId: poseIndependentCameraId,
              textureId,
              edgeVertexIds: null,
              sample: {
                kind: samples[0].kind,
                clipId: samples[0].clipId,
                frame: samples[0].frame,
                cameraId: poseIndependentCameraId,
                shotKey: poseIndependentShotKey,
              },
              score: 0,
              measurements: buildRecord({
                overlapAreaUv: overlapUv,
                overlapAreaPx2: overlapUv * texture.width * texture.height,
                fractionOfMinArea: fraction,
                fractionOfMaxArea: fractionOfMax,
                areaAUv: a.areaUv,
                areaBUv: b.areaUv,
              }),
              thresholdPx: null,
              thresholdNdc: null,
              witnessPoint: null,
              detail: `painted UV overlap of ${round9(overlapUv * texture.width * texture.height)}px² (${round9(fraction)} of the smaller island) on texture "${textureId}"`,
            })
          }
        }
      }
      if (budgetHit) {
        noteIncomplete(`UV pair budget exhausted (maxUvPairChecks=${maxUvPairChecks}) on texture "${textureId}"; remaining pairs stay unknown`)
      }
    }
  }

  // -------------------------------------------------------------------------
  // Flipped normals (shared-edge winding, document topology)
  // -------------------------------------------------------------------------
  {
    // Witness points from the first sample's snapshot when available.
    let witnessSnapshot: PosedFrameSnapshot | null = null
    try {
      witnessSnapshot = resolvePosedFrameSnapshot(document, samples[0], scopedPartIds, {
        maxFacesPerPart,
        cache: options.cache,
      })
    } catch {
      witnessSnapshot = null
    }
    const firstShotKey = poseIndependentShotKey
    for (const partId of scopedPartIds) {
      const part = partById.get(partId)!
      interface EdgeOcc {
        faceId: string
        from: string
        to: string
      }
      const edges = new Map<string, EdgeOcc[]>()
      for (const face of part.mesh.faces) {
        for (let i = 0; i < face.vertexIds.length; i += 1) {
          const from = face.vertexIds[i]
          const to = face.vertexIds[(i + 1) % face.vertexIds.length]
          const key = from < to ? `${from}\u0000${to}` : `${to}\u0000${from}`
          const list = edges.get(key) ?? []
          list.push({ faceId: face.id, from, to })
          edges.set(key, list)
        }
      }
      const conflictedPairs = new Map<string, { faceA: string; faceB: string; edge: [string, string] }>()
      for (const edgeKey of [...edges.keys()].sort()) {
        const occs = edges.get(edgeKey)!
        if (occs.length < 2) continue
        const [u, v] = edgeKey.split('\u0000')
        for (let i = 0; i < occs.length; i += 1) {
          for (let j = i + 1; j < occs.length; j += 1) {
            const a = occs[i]
            const b = occs[j]
            if (a.faceId === b.faceId) continue
            if (a.from !== b.from || a.to !== b.to) continue
            const pairFaces = [a.faceId, b.faceId].sort()
            const pairKey = pairFaces.join('\u0001')
            if (!conflictedPairs.has(pairKey)) {
              conflictedPairs.set(pairKey, { faceA: pairFaces[0], faceB: pairFaces[1], edge: [u, v] })
            }
          }
        }
      }
      for (const conflict of conflictedPairs.values()) {
        let witness: Vec3 | null = null
        const geom = witnessSnapshot?.parts.get(partId)
        const posedFace = geom?.faces.find((f) => f.faceId === conflict.faceA)
        const docFace = part.mesh.faces.find((f) => f.id === conflict.faceA)
        if (posedFace !== undefined && docFace !== undefined) {
          const indexU = docFace.vertexIds.indexOf(conflict.edge[0])
          const indexV = docFace.vertexIds.indexOf(conflict.edge[1])
          const pu = indexU >= 0 ? posedFace.points[indexU] : undefined
          const pv = indexV >= 0 ? posedFace.points[indexV] : undefined
          if (pu !== undefined && pv !== undefined) {
            witness = {
              x: round9((pu.x + pv.x) / 2),
              y: round9((pu.y + pv.y) / 2),
              z: round9((pu.z + pv.z) / 2),
            }
          }
        }
        addIssue({
          cls: 'flipped-normal',
          severity: 'defect',
          defectClaim: true,
          candidate: false,
          partIds: [partId],
          faceIds: [conflict.faceA, conflict.faceB],
          shotKey: firstShotKey,
          cameraId: poseIndependentCameraId,
          textureId: null,
          edgeVertexIds: conflict.edge,
          sample: {
            kind: samples[0].kind,
            clipId: samples[0].clipId,
            frame: samples[0].frame,
            cameraId: poseIndependentCameraId,
            shotKey: firstShotKey,
          },
          score: 0,
          measurements: buildRecord({ sharedEdgeConflicts: 1 }),
          thresholdPx: null,
          thresholdNdc: null,
          witnessPoint: witness,
          detail: `faces "${conflict.faceA}" and "${conflict.faceB}" traverse shared edge ${conflict.edge[0]}→${conflict.edge[1]} in the same direction (winding/normal inconsistency)`,
        })
      }
    }
  }

  checkCurrent()

  // --- Assemble result ---
  const issues: FragileSurfaceIssue[] = [...issueAggs.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, agg]) => ({
      key,
      class: agg.obs.cls,
      severity: agg.obs.severity,
      defectClaim: agg.obs.defectClaim,
      candidate: agg.obs.candidate,
      partIds: sortedUnique(agg.obs.partIds),
      faceIds: sortedUnique(agg.obs.faceIds),
      shotKey: agg.obs.shotKey,
      cameraId: agg.obs.cameraId,
      textureId: agg.obs.textureId,
      edgeVertexIds: agg.obs.edgeVertexIds,
      sample: agg.obs.sample,
      samples: {
        kind: agg.obs.sample.kind,
        clipId: agg.obs.sample.clipId,
        frames: [...agg.frames].sort((a, b) => a - b),
        firstFrame: agg.frames.length > 0 ? Math.min(...agg.frames) : null,
        lastFrame: agg.frames.length > 0 ? Math.max(...agg.frames) : null,
        observedCount: agg.observedCount,
      },
      measurements: {
        min: buildRecord(agg.min),
        max: buildRecord(agg.max),
        atWorst: buildRecord(agg.obs.measurements),
        thresholdPx: agg.obs.thresholdPx,
        thresholdNdc: agg.obs.thresholdNdc,
      },
      witnessPoint: agg.obs.witnessPoint,
      detail: agg.obs.detail,
    }))

  const issuesByClass: Partial<Record<FragileSurfaceIssueClass, number>> = {}
  for (const issue of issues) {
    issuesByClass[issue.class] = (issuesByClass[issue.class] ?? 0) + 1
  }

  const thicknessPairs: FragileThicknessPair[] = [...thicknessAggs.entries()]
    .map(([key, agg]) => {
      const [partId, faceA, faceB] = key.split('\u0000')
      return {
        partId,
        faceA,
        faceB,
        thicknessMSigned: round9(agg.signedMin),
        thicknessMMin: round9(Math.min(Math.abs(agg.signedMin), Math.abs(agg.signedMax))),
        thicknessMMax: round9(Math.max(Math.abs(agg.signedMin), Math.abs(agg.signedMax))),
        overlapFractionOfMin: round9(agg.overlapFraction),
        samplesObserved: agg.samplesObserved,
      }
    })
    .sort((a, b) => `${a.partId}|${a.faceA}|${a.faceB}`.localeCompare(`${b.partId}|${b.faceA}|${b.faceB}`))

  const dedupedReasons = [...new Set(incompleteReasons)]
  const incomplete = dedupedReasons.length > 0 || unsupportedSamples.length > 0 || suppressedIssues > 0

  return {
    revision: normalized.revision,
    samples: samples.map((s) => ({ kind: s.kind, clipId: s.clipId, frame: s.frame })),
    shots,
    thresholds: {
      thinStripThresholdPx,
      depthTieThresholdNdc,
      stripAspectRatio,
      edgeOnFacingCos,
      uvAreaEpsilon,
      uvFullOverlapFraction,
      thicknessMinOverlapFraction,
      parallelToleranceDegrees,
      crossSectionFractions: [...crossSectionFractions],
    },
    parts: scopedPartIds.map((partId) => {
      const agg = partAgg.get(partId)!
      return {
        partId,
        supportedInAllSamples: agg.supportedInAllSamples,
        facesTruncated: agg.facesTruncated,
        unsupportedReasons: [...agg.unsupportedReasons],
        faceCountTotal: agg.faceCountTotal,
      }
    }),
    faceMeasurements,
    uvPairs,
    thicknessPairs,
    atlas,
    issues,
    counts: {
      issuesByClass,
      totalIssues: issues.length,
      defectIssues: issues.filter((issue) => issue.defectClaim).length,
      candidateIssues: issues.filter((issue) => issue.candidate).length,
      suppressedIssues,
      faceMeasurementsListed: faceMeasurements.length,
      facesMeasured,
    },
    coverage: {
      status: incomplete ? 'incomplete' : 'complete',
      partial: incomplete,
      incompleteReasons: dedupedReasons,
      unsupportedSamples,
      truncatedFacePartIds: [...truncatedFacePartIds].sort(),
      budgets: {
        maxFacesPerPart,
        maxDepthPairChecks,
        depthPairChecksUsed,
        maxThicknessPairChecks,
        thicknessPairChecksUsed,
        maxUvPairChecks,
        uvPairChecksUsed,
        maxIssues,
        maxFaceMeasurements,
      },
    },
  }
}

// ---------------------------------------------------------------------------
// UV area helpers
// ---------------------------------------------------------------------------

function uvPolygonAreaUv(uvs: readonly { u: number; v: number }[]): number {
  if (uvs.length < 3) return 0
  return polygonArea2(uvs.map((uv) => ({ x: uv.u, y: uv.v })))
}

function uvPolygonAreaPx(
  face: Face,
  texture: { width: number; height: number },
  _epsilon: number,
): number {
  if (face.textureId === null) return 0
  return uvPolygonAreaUv(face.uvs) * texture.width * texture.height
}
