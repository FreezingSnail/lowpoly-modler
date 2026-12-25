/**
 * G1 (lowpoly-modler-5pss.5.1): surface + intersection evidence at ONE posed
 * frame, shared by the three existing kernels' concerns:
 *
 * - rest surface evidence (`surfaceEvidence.ts`): detail/support spans and
 *   near-coplanar candidates, measured on posed faces instead of rest faces;
 * - triangle intersections (`sceneIntersections.ts`): exact
 *   triangle/triangle hits are the only penetration proof — never bounds;
 * - animated clearance (`animatedClearanceReview.ts`): one sampled clip pose
 *   (or rest), rigid parts through their posed world matrix and
 *   persisted-skinned parts through shared joint worlds with per-bind skin
 *   matrices, broad-phase
 *   pruning first and exact surface tests (`surfaceDistance.ts`) only for
 *   qualified pairs under explicit budgets.
 *
 * One posed snapshot (posed vertices, faces, triangles, bounds, face ids per
 * triangle) feeds all three measurements in a single call, so they can never
 * disagree about where a part was. Results are cached by revision + clip +
 * frame + scope (+ every tolerance/budget that changes the answer); the
 * posed snapshot itself is cached by revision + clip + frame + scope + face
 * cap, so a tolerance-only change reuses geometry but recomputes findings.
 *
 * Sample space is explicit: a rest result carries `{kind:'rest'}` and a clip
 * result carries clip id + frame. A frame without a clip, an unknown clip and
 * out-of-range frames are invalid input — a rest pose is never silently
 * substituted for a requested animated sample.
 *
 * Honesty rules (geometry.md "Evidence and UI" #1, G1 acceptance):
 * - AABB overlap alone never becomes a defect: candidate pairs whose exact
 *   triangle test finds no hit are reported `bounds-only` (or `clear`) with
 *   `defectClaim:false` witnesses, not findings.
 * - Singular poses (a zero-length world basis column, e.g. animated scale 0)
 *   and invalid skin binds are *unsupported samples*: the part is excluded,
 *   named in `unsupportedSamples`, and the whole result is `incomplete`.
 *   A skinned part is never silently degraded to its rigid rest matrix.
 * - Reflected (negative-determinant) rigid poses are supported: face normals
 *   are recomputed from posed points (the Newell normal of the posed winding,
 *   equal to the inverse-transpose normal times the determinant sign), and
 *   the reflection is reported per part.
 * - Budgets (pairs, triangle checks, face-pair checks, faces per part) and
 *   cancellation (`AbortSignal`, `isCurrent`, expected revision) are
 *   explicit: exhaustion names the untested remainder and yields
 *   `incomplete`, never a false all-clear.
 *
 * Rest preservation: with no clip requested, rigid-part detail-pair and
 * coplanar measurements reproduce `measureSurfaceEvidence` exactly (same
 * face cap, tolerances, span/overhang math, candidate ordering for sorted
 * scopes), extended with placement/witness fields. Skinned parts at rest
 * evaluate through the skin palette at its rest joints, which is their rest
 * world geometry by construction of the bind.
 *
 * Cache contract: the caller pins `revision`; the cache trusts it, but keys
 * also carry a geometry digest (rest vertex positions, face topology, node
 * transforms/parenting, clips, skins and shared rig) so distinct documents
 * reusing the same project id/revision — e.g. a suspect original and a
 * repaired clone — can never share a posed snapshot or result. Mutating a
 * document in place without bumping the revision does change the digest, so
 * content changes still invalidate; bump the revision as well for cursor and
 * inspection freshness, exactly as inspection cursors assume.
 */
import * as THREE from 'three'

import type {
  GeometryCoplanarCandidate,
  GeometryDetailPairMeasurement,
  GeometryDetailPairQuery,
} from './editDsl'
import {
  DEFAULT_SURFACE_ANGLE_TOLERANCE_DEGREES,
  DEFAULT_SURFACE_TOLERANCE,
  MAX_SURFACE_COPLANAR_CANDIDATES,
  MAX_SURFACE_FACE_PAIR_CHECKS,
  MAX_SURFACE_FACES_PER_PART,
} from './editDsl'
import type { Mesh, PartRecord, ProjectDocument, Vec3 } from '../editor/document'
import { clipPoseOverrides } from '../editor/animationPose'
import { faceNormal, triangulateFace } from '../editor/faceGeometry'
import { collectGroupPartIds } from '../editor/groupNodes'
import { persistedSkinBind } from '../editor/partSkin'
import {
  evaluateSkinPaletteOnce,
  evaluateSkinPointWithMatrices,
  skinMatricesFromJointWorlds,
  type SkinBind,
} from '../editor/skinDeformation'
import {
  analyzeWorldMatrix,
  buildGroupLookup,
  createNodeWorldMatrix,
  type PoseOverrideMap,
} from '../scene/sceneMath'
import {
  createSurfaceGeometryNode,
  measureSurfacePair,
  surfaceAabbDistanceSq,
  surfaceTrianglesFor,
  type SurfaceCheckBudget,
  type SurfaceGeometryNode,
} from '../editor/surfaceDistance'
import {
  penetration as aabbPenetration,
  triangleIntersectionPoint,
  type WorldTriangle,
} from './sceneIntersections'

export type PosedSurfaceEvidenceErrorCode =
  | 'invalid-input'
  | 'cancelled'
  | 'stale-revision'

export class PosedSurfaceEvidenceError extends Error {
  readonly code: PosedSurfaceEvidenceErrorCode
  constructor(code: PosedSurfaceEvidenceErrorCode, message: string) {
    super(message)
    this.name = 'PosedSurfaceEvidenceError'
    this.code = code
  }
}

/** Explicit sample space of a posed result. Rest and clip samples never mix. */
export interface PosedSurfaceSample {
  kind: 'rest' | 'clip'
  revision: number
  clipId: string | null
  frame: number | null
}

export interface PosedSurfaceEvidenceRequest {
  /** Revision pin the caller read the document at. Part of every cache key. */
  revision: number
  /** Clip to pose from; null/omitted means the rest pose. */
  clipId?: string | null
  /** Sampled frame (may be fractional); required with `clipId`, forbidden without. */
  frame?: number | null
  /**
   * Pair scope: part ids and/or group ids (groups expand to descendant
   * parts). Omitted means every part; an explicit empty list means no pair
   * scope (detail pairs still add their own parts).
   */
  partIds?: readonly string[]
  /**
   * Scope for near-coplanar face candidates. Omitted means the `partIds`
   * scope; an explicit empty list disables coplanar candidates.
   */
  surfaceNodeIds?: readonly string[]
  /** Explicit detail/support pairs measured in the support face plane. */
  detailPairs?: readonly GeometryDetailPairQuery[]
  /** Declared intentional contacts, reported separately with their reason. */
  intentionalContacts?: readonly {
    partIds: readonly [string, string]
    reason: string
  }[]
  /** Contact / plane tolerance in meters. Default `DEFAULT_SURFACE_TOLERANCE`. */
  toleranceM?: number
  /** Near threshold in meters (expanded broad phase). Default: `toleranceM`. */
  clearanceM?: number
  /** Normal parallel-deviation tolerance in degrees. Default 5. */
  angleToleranceDegrees?: number
  /** Max candidate pairs exact-tested. Default 2048. */
  maxPairs?: number
  /** Shared triangle-check budget (exact tests + witness scans). Default 2,000,000. */
  maxTriangleChecks?: number
  /** Max face-pair comparisons for coplanar candidates. Default 50,000. */
  maxFacePairChecks?: number
  /** Max coplanar candidate rows returned. Default 32. */
  maxCoplanarCandidates?: number
  /** Faces measured per part (snapshot cap, rest-compatible). Default 512. */
  maxFacesPerPart?: number
}

export interface PosedSurfaceEvidenceMeasureOptions {
  signal?: AbortSignal
  isCurrent?: () => boolean
  expectedRevision?: number
  /** Cache to use; omitted uses the shared default cache, `null` disables caching. */
  cache?: PosedSurfaceEvidenceCache | null
}

export interface PosedPartDiagnostic {
  partId: string
  supported: boolean
  /** Unsupported reason (`singular-pose`, `invalid-skin-bind:*`, …), else null. */
  reason: string | null
  skinned: boolean
  /** Rigid poses only; null for skinned parts (per-vertex blended matrices). */
  reflected: boolean | null
  determinant: number | null
  bounds: { min: Vec3; max: Vec3 } | null
  vertexCount: number
  /** Measurable (complete, non-degenerate) faces inside the cap. */
  faceCount: number
  faceCountTotal: number
  facesTruncated: boolean
  triangleCount: number
  /** Faces inside the cap skipped as incomplete/degenerate in posed space. */
  skippedFaceCount: number
}

export interface PosedFace {
  faceId: string
  points: Vec3[]
  normal: Vec3
  triangles: Array<[number, number, number]>
}

export interface PosedPartGeometry {
  partId: string
  diagnostic: PosedPartDiagnostic
  faces: PosedFace[]
  /** Surface-distance node for exact tests; null when unsupported. */
  node: SurfaceGeometryNode | null
  /** Face id per triangulated triangle, parallel to `surfaceTrianglesFor(node)`. */
  faceIdsByTriangle: string[]
}

export interface PosedFrameSnapshot {
  sample: PosedSurfaceSample
  /** Sorted resolved part ids present in `parts` (supported or not). */
  partIds: string[]
  parts: ReadonlyMap<string, PosedPartGeometry>
}

export type PosedPairClassification =
  | 'penetration'
  | 'contact'
  | 'intentional-contact'
  | 'near'
  | 'bounds-only'
  | 'clear'
  | 'untested'

export interface PosedPairRow {
  partIds: [string, string]
  classification: PosedPairClassification
  intentional: boolean
  intentionalReason: string | null
  /** True only when the exact triangle test ran to completion. */
  tested: boolean
  /** Exact surface gap in meters; null when untested. 0 when intersecting. */
  gapM: number | null
  /** AABB surface distance in meters (broad phase only — never a defect). */
  boundsDistanceM: number
  /** Least-axis AABB overlap depth in meters; 0 when the bounds are disjoint. */
  boundsPenetrationM: number
  boundsPenetrationAxis: 'x' | 'y' | 'z' | null
  intersecting: boolean
  witnessPoint: Vec3 | null
  witnessFaceIds: string[]
  /** False when the witness-face scan ran out of budget (gap still exact). */
  witnessComplete: boolean
  skinnedPartIds: string[]
  reflectedPartIds: string[]
}

export type PosedDetailPlacement =
  | 'floating'
  | 'buried'
  | 'contact'
  | 'penetrating'
  | 'straddling'
  | 'unmeasurable'
  | 'no-support-face'

export interface PosedDetailPairMeasurement extends GeometryDetailPairMeasurement {
  placement: PosedDetailPlacement
  intentional: boolean
  intentionalReason: string | null
  witnessPoint: Vec3 | null
}

export interface PosedCoplanarCandidate extends GeometryCoplanarCandidate {
  witnessPoint: Vec3
}

export interface PosedFinding {
  /** Stable key from class, part ids, face ids and sample. */
  key: string
  class:
    | 'penetration'
    | 'contact'
    | 'near'
    | 'intentional-contact'
    | 'floating'
    | 'buried'
  severity: 'collision' | 'contact' | 'near' | 'intentional' | 'placement'
  partIds: [string, string]
  faceIds: string[]
  witnessPoint: Vec3 | null
  gapM: number | null
  intentional: boolean
  reason: string | null
  candidate: boolean
  defectClaim: boolean
}

export interface PosedUnsupportedSample {
  partId?: string
  pair?: [string, string]
  reason: string
}

export interface PosedSurfaceCounts {
  penetrations: number
  contacts: number
  intentionalContacts: number
  near: number
  boundsOnly: number
  clear: number
  untested: number
  floating: number
  buried: number
  coplanarCandidates: number
}

export interface PosedSurfaceCoverage {
  status: 'complete' | 'incomplete'
  partial: boolean
  boundsTestedPairs: number
  candidatePairs: number
  exactTestedPairs: number
  untestedPairs: Array<[string, string]>
  distinctScopedParts: number
  budgets: {
    maxPairs: number
    maxTriangleChecks: number
    triangleChecksUsed: number
    maxFacePairChecks: number
    facePairChecksUsed: number
    maxCoplanarCandidates: number
    maxFacesPerPart: number
  }
  truncatedFacePartIds: string[]
  incompleteReasons: string[]
}

export interface PosedSurfaceEvidence {
  sample: PosedSurfaceSample
  units: { length: 'meters'; area: 'square-meters'; angle: 'degrees' }
  tolerances: {
    toleranceM: number
    clearanceM: number
    angleToleranceDegrees: number
  }
  parts: PosedPartDiagnostic[]
  pairs: PosedPairRow[]
  detailPairs: PosedDetailPairMeasurement[]
  coplanar: {
    candidates: PosedCoplanarCandidate[]
    totalCandidateCount: number
    candidatesTruncated: boolean
    maxCandidates: number
    facePairsChecked: number
    facePairBudget: number
    truncated: boolean
  }
  findings: PosedFinding[]
  counts: PosedSurfaceCounts
  coverage: PosedSurfaceCoverage
  unsupportedSamples: PosedUnsupportedSample[]
  cacheHit: boolean
}

// ---------------------------------------------------------------------------
// Cache (revision/clip/frame/scope keyed, bounded LRU)
// ---------------------------------------------------------------------------

export interface PosedSurfaceEvidenceCacheStats {
  hits: number
  misses: number
  snapshotHits: number
  snapshotMisses: number
  entries: number
  snapshotEntries: number
  evictions: number
}

export interface PosedSurfaceEvidenceCache {
  readonly stats: PosedSurfaceEvidenceCacheStats
  clear(): void
  getResult(key: string): PosedSurfaceEvidence | undefined
  putResult(key: string, result: PosedSurfaceEvidence): void
  getSnapshot(key: string): PosedFrameSnapshot | undefined
  putSnapshot(key: string, snapshot: PosedFrameSnapshot): void
}

export function createPosedSurfaceEvidenceCache(
  maxEntries = 16,
): PosedSurfaceEvidenceCache {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new PosedSurfaceEvidenceError(
      'invalid-input',
      'posed surface cache maxEntries must be a positive safe integer',
    )
  }
  const results = new Map<string, PosedSurfaceEvidence>()
  const snapshots = new Map<string, PosedFrameSnapshot>()
  const stats: PosedSurfaceEvidenceCacheStats = {
    hits: 0,
    misses: 0,
    snapshotHits: 0,
    snapshotMisses: 0,
    entries: 0,
    snapshotEntries: 0,
    evictions: 0,
  }
  const put = <T,>(map: Map<string, T>, key: string, value: T): void => {
    if (map.has(key)) map.delete(key)
    map.set(key, value)
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
      stats.evictions += 1
    }
    stats.entries = results.size
    stats.snapshotEntries = snapshots.size
  }
  return {
    stats,
    clear(): void {
      results.clear()
      snapshots.clear()
      stats.entries = 0
      stats.snapshotEntries = 0
    },
    getResult(key: string): PosedSurfaceEvidence | undefined {
      const hit = results.get(key)
      if (hit === undefined) {
        stats.misses += 1
        return undefined
      }
      results.delete(key)
      results.set(key, hit)
      stats.hits += 1
      stats.entries = results.size
      return hit
    },
    putResult(key: string, result: PosedSurfaceEvidence): void {
      put(results, key, structuredClone(result))
    },
    getSnapshot(key: string): PosedFrameSnapshot | undefined {
      const hit = snapshots.get(key)
      if (hit === undefined) {
        stats.snapshotMisses += 1
        return undefined
      }
      snapshots.delete(key)
      snapshots.set(key, hit)
      stats.snapshotHits += 1
      stats.snapshotEntries = snapshots.size
      return hit
    },
    putSnapshot(key: string, snapshot: PosedFrameSnapshot): void {
      put(snapshots, key, snapshot)
    },
  }
}

const defaultCache: PosedSurfaceEvidenceCache = createPosedSurfaceEvidenceCache()

/** Drop every entry of the shared default posed-surface cache. */
export function clearPosedSurfaceEvidenceCache(): void {
  defaultCache.clear()
}

// ---------------------------------------------------------------------------
// Small vector helpers (plain Vec3, meters)
// ---------------------------------------------------------------------------

const NORMAL_EPSILON = 1e-12
const OVERLAP_EPSILON = 1e-9

function fail(code: PosedSurfaceEvidenceErrorCode, message: string): never {
  throw new PosedSurfaceEvidenceError(code, message)
}

function round9(value: number): number {
  const rounded = Math.round(value * 1e9) / 1e9
  return Object.is(rounded, -0) ? 0 : rounded
}

function vec(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function subVec(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

function scaleVec(a: Vec3, scale: number): Vec3 {
  return { x: a.x * scale, y: a.y * scale, z: a.z * scale }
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
  const length = lengthVec(a)
  if (!Number.isFinite(length) || length <= NORMAL_EPSILON) return null
  return scaleVec(a, 1 / length)
}

function centroid(points: readonly Vec3[]): Vec3 {
  if (points.length === 0) return { x: 0, y: 0, z: 0 }
  let total = { x: 0, y: 0, z: 0 }
  for (const point of points) total = { x: total.x + point.x, y: total.y + point.y, z: total.z + point.z }
  return scaleVec(total, 1 / points.length)
}

function isFiniteVec(point: Vec3): boolean {
  return Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.z)
}

function frameKey(frame: number | null): string {
  return frame === null ? 'rest' : String(round9(frame))
}

function pairKeyIds(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a]
}

// ---------------------------------------------------------------------------
// Request validation / sample resolution
// ---------------------------------------------------------------------------

interface NormalizedRequest {
  revision: number
  clipId: string | null
  frame: number | null
  toleranceM: number
  clearanceM: number
  angleToleranceDegrees: number
  maxPairs: number
  maxTriangleChecks: number
  maxFacePairChecks: number
  maxCoplanarCandidates: number
  maxFacesPerPart: number
}

function budgetValue(value: number | undefined, fallback: number, label: string, min: number): number {
  const raw = value ?? fallback
  if (!Number.isFinite(raw) || raw < min) {
    fail('invalid-input', `${label} must be finite and >= ${min}`)
  }
  return Math.floor(raw)
}

function normalizeRequest(
  document: ProjectDocument,
  request: PosedSurfaceEvidenceRequest,
): { normalized: NormalizedRequest; sample: PosedSurfaceSample; overrides: PoseOverrideMap | undefined } {
  if (!Number.isSafeInteger(request.revision) || request.revision < 0) {
    fail('invalid-input', 'revision must be a non-negative safe integer')
  }
  const toleranceM = request.toleranceM ?? DEFAULT_SURFACE_TOLERANCE
  if (!Number.isFinite(toleranceM) || toleranceM < 0) {
    fail('invalid-input', 'toleranceM must be finite and >= 0')
  }
  const clearanceM = request.clearanceM ?? toleranceM
  if (!Number.isFinite(clearanceM) || clearanceM < 0) {
    fail('invalid-input', 'clearanceM must be finite and >= 0')
  }
  const angleToleranceDegrees =
    request.angleToleranceDegrees ?? DEFAULT_SURFACE_ANGLE_TOLERANCE_DEGREES
  if (
    !Number.isFinite(angleToleranceDegrees)
    || angleToleranceDegrees < 0
    || angleToleranceDegrees > 90
  ) {
    fail('invalid-input', 'angleToleranceDegrees must be finite and within [0, 90]')
  }
  const maxFacesPerPart = budgetValue(request.maxFacesPerPart, MAX_SURFACE_FACES_PER_PART, 'maxFacesPerPart', 1)
  const normalized: NormalizedRequest = {
    revision: request.revision,
    clipId: request.clipId ?? null,
    frame: request.frame ?? null,
    toleranceM,
    clearanceM,
    angleToleranceDegrees,
    maxPairs: budgetValue(request.maxPairs, 2048, 'maxPairs', 0),
    maxTriangleChecks: budgetValue(request.maxTriangleChecks, 2_000_000, 'maxTriangleChecks', 0),
    maxFacePairChecks: budgetValue(request.maxFacePairChecks, MAX_SURFACE_FACE_PAIR_CHECKS, 'maxFacePairChecks', 0),
    maxCoplanarCandidates: budgetValue(request.maxCoplanarCandidates, MAX_SURFACE_COPLANAR_CANDIDATES, 'maxCoplanarCandidates', 0),
    maxFacesPerPart,
  }

  if (normalized.clipId === null) {
    if (normalized.frame !== null) {
      fail('invalid-input', 'a frame without a clipId is ambiguous: rest queries must omit frame')
    }
    return {
      normalized,
      sample: { kind: 'rest', revision: request.revision, clipId: null, frame: null },
      overrides: undefined,
    }
  }
  const clip = document.clips.find((candidate) => candidate.id === normalized.clipId)
  if (clip === undefined) {
    fail('invalid-input', `unknown clip "${normalized.clipId}"`)
  }
  const frame = normalized.frame
  if (frame === null || !Number.isFinite(frame) || frame < 0 || frame > clip.endFrame) {
    fail('invalid-input', `frame must be finite and within [0, ${clip.endFrame}] for clip "${clip.id}"`)
  }
  let overrides: PoseOverrideMap
  try {
    // R4 (1.17 repair): composed sampling (nested → base → layers →
    // constraints), identical to render/workspace poses.
    overrides = clipPoseOverrides(document, clip, frame)
  } catch (error) {
    fail(
      'invalid-input',
      `cannot resolve clip "${clip.id}" at frame ${frame}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  normalized.frame = frame
  return {
    normalized,
    sample: { kind: 'clip', revision: request.revision, clipId: clip.id, frame },
    overrides,
  }
}

function validatePairs(
  request: PosedSurfaceEvidenceRequest,
): void {
  for (const pair of request.detailPairs ?? []) {
    if (pair.detailId === pair.supportId) {
      fail('invalid-input', `detail pair "${pair.detailId}" must differ from its support`)
    }
  }
  for (const contact of request.intentionalContacts ?? []) {
    const [a, b] = contact.partIds
    if (a === b) fail('invalid-input', `intentional contact pair "${a}" must name two distinct parts`)
    if (typeof contact.reason !== 'string' || contact.reason.length === 0) {
      fail('invalid-input', 'intentional contact reason must be a non-empty string')
    }
  }
}

// ---------------------------------------------------------------------------
// Scope resolution
// ---------------------------------------------------------------------------

interface ResolvedScope {
  /** Sorted known part ids for pair tests (before detail/intentional unions are noted separately). */
  pairPartIds: string[]
  /** Sorted known part ids for coplanar candidates. */
  surfacePartIds: string[]
  /** Every known part id any measurement needs (snapshot scope). */
  allPartIds: string[]
  unsupported: PosedUnsupportedSample[]
}

function resolveScope(
  document: ProjectDocument,
  request: PosedSurfaceEvidenceRequest,
): ResolvedScope {
  const partIds = new Set(document.parts.map((part) => part.id))
  const groupIds = new Set(document.groups.map((group) => group.id))
  const unsupported: PosedUnsupportedSample[] = []
  const seenUnsupported = new Set<string>()
  const noteUnknown = (id: string): void => {
    if (seenUnsupported.has(id)) return
    seenUnsupported.add(id)
    unsupported.push({ partId: id, reason: 'unknown-part-or-group' })
  }
  const expand = (ids: readonly string[] | undefined, fallbackAll: boolean): Set<string> => {
    const out = new Set<string>()
    if (ids === undefined) {
      if (fallbackAll) for (const id of partIds) out.add(id)
      return out
    }
    for (const id of ids) {
      if (partIds.has(id)) out.add(id)
      else if (groupIds.has(id)) for (const pid of collectGroupPartIds(document, id)) out.add(pid)
      else noteUnknown(id)
    }
    return out
  }

  const baseScope = expand(request.partIds, true)
  const surfaceScope = request.surfaceNodeIds === undefined
    ? new Set(baseScope)
    : expand(request.surfaceNodeIds, false)

  const pairScope = new Set(baseScope)
  const allScope = new Set<string>([...baseScope, ...surfaceScope])
  // Detail/support and intentional-contact ids are part ids by contract
  // (group expansion applies to partIds/surfaceNodeIds scopes only).
  const addKnown = (id: string): void => {
    if (partIds.has(id)) {
      pairScope.add(id)
      allScope.add(id)
    } else {
      noteUnknown(id)
    }
  }
  for (const pair of request.detailPairs ?? []) {
    addKnown(pair.detailId)
    addKnown(pair.supportId)
  }
  for (const contact of request.intentionalContacts ?? []) {
    addKnown(contact.partIds[0])
    addKnown(contact.partIds[1])
  }

  return {
    pairPartIds: [...pairScope].sort(),
    surfacePartIds: [...surfaceScope].sort(),
    allPartIds: [...allScope].sort(),
    unsupported,
  }
}

// ---------------------------------------------------------------------------
// Posed snapshot: shared posed vertices / faces / triangles / bounds
// ---------------------------------------------------------------------------

function unsupportedDiagnostic(
  part: PartRecord,
  reason: string,
  skinned: boolean,
  reflected: boolean | null,
  determinant: number | null,
): PosedPartDiagnostic {
  return {
    partId: part.id,
    supported: false,
    reason,
    skinned,
    reflected,
    determinant,
    bounds: null,
    vertexCount: part.mesh.vertices.length,
    faceCount: 0,
    faceCountTotal: part.mesh.faces.length,
    facesTruncated: false,
    triangleCount: 0,
    skippedFaceCount: 0,
  }
}

function buildPosedPartGeometry(
  part: PartRecord,
  document: ProjectDocument,
  overrides: PoseOverrideMap | undefined,
  groupsById: ReadonlyMap<string, import('../editor/document').GroupRecord>,
  maxFacesPerPart: number,
  skinPaletteFor: (bind: SkinBind) => readonly import('../editor/skinDeformation').SkinPalette['skinMatrices'][number][],
): PosedPartGeometry {
  const empty: PosedPartGeometry = {
    partId: part.id,
    diagnostic: unsupportedDiagnostic(part, 'empty-mesh', false, null, null),
    faces: [],
    node: null,
    faceIdsByTriangle: [],
  }
  if (part.mesh.vertices.length === 0 || part.mesh.faces.length === 0) {
    return empty
  }

  let skinned = false
  let reflected: boolean | null = null
  let determinant: number | null = null
  const posedById = new Map<string, Vec3>()

  const bindResult = persistedSkinBind(document, part.id)
  if (bindResult !== null && !bindResult.ok) {
    const code = bindResult.errors[0]?.code ?? 'unknown'
    return {
      partId: part.id,
      diagnostic: unsupportedDiagnostic(part, `invalid-skin-bind:${code}`, true, null, null),
      faces: [],
      node: null,
      faceIdsByTriangle: [],
    }
  }

  if (bindResult !== null && bindResult.ok) {
    skinned = true
    const bind = bindResult.bind
    let skinMatrices: readonly THREE.Matrix4[]
    try {
      skinMatrices = skinPaletteFor(bind)
    } catch {
      return {
        partId: part.id,
        diagnostic: unsupportedDiagnostic(
          part,
          'skin-evaluation-failed',
          true,
          null,
          null,
        ),
        faces: [],
        node: null,
        faceIdsByTriangle: [],
      }
    }
    for (const vertex of part.mesh.vertices) {
      const row = bind.rowsByVertexId.get(vertex.id)
      if (row === undefined) {
        return {
          partId: part.id,
          diagnostic: unsupportedDiagnostic(part, 'missing-skin-row', true, null, null),
          faces: [],
          node: null,
          faceIdsByTriangle: [],
        }
      }
      posedById.set(vertex.id, evaluateSkinPointWithMatrices(row, vertex.position, skinMatrices))
    }
  } else {
    const matrix = createNodeWorldMatrix(part, document, overrides, groupsById)
    const analysis = analyzeWorldMatrix(matrix)
    determinant = analysis.determinant
    reflected = Number.isFinite(determinant) && determinant < 0
    const singular = !Number.isFinite(determinant)
      || determinant === 0
      || analysis.basis.x === null
      || analysis.basis.y === null
      || analysis.basis.z === null
    if (singular) {
      const diagnostic = unsupportedDiagnostic(part, 'singular-pose', false, reflected, determinant)
      diagnostic.facesTruncated = part.mesh.faces.length > maxFacesPerPart
      return { partId: part.id, diagnostic, faces: [], node: null, faceIdsByTriangle: [] }
    }
    for (const vertex of part.mesh.vertices) {
      const point = new THREE.Vector3(vertex.position.x, vertex.position.y, vertex.position.z)
        .applyMatrix4(matrix)
      posedById.set(vertex.id, { x: point.x, y: point.y, z: point.z })
    }
  }

  for (const point of posedById.values()) {
    if (!isFiniteVec(point)) {
      const diagnostic = unsupportedDiagnostic(part, 'non-finite-pose', skinned, reflected, determinant)
      diagnostic.facesTruncated = part.mesh.faces.length > maxFacesPerPart
      return { partId: part.id, diagnostic, faces: [], node: null, faceIdsByTriangle: [] }
    }
  }

  const limitedFaces = part.mesh.faces.slice(0, maxFacesPerPart)
  const faces: PosedFace[] = []
  const validFaceRecords: Mesh['faces'] = []
  const faceIdsByTriangle: string[] = []
  let skippedFaceCount = 0
  for (const face of limitedFaces) {
    const points: Vec3[] = []
    let complete = face.vertexIds.length >= 3
    for (const vertexId of face.vertexIds) {
      const position = posedById.get(vertexId)
      if (position === undefined) {
        complete = false
        break
      }
      points.push(vec(position))
    }
    if (!complete) {
      skippedFaceCount += 1
      continue
    }
    // Normal recomputed from posed points: for a rigid pose this is the
    // inverse-transpose normal scaled by det(world), so reflected poses flip
    // winding/normal consistently with the rendered geometry.
    const normal = faceNormal(points, NORMAL_EPSILON)
    if (normal === null) {
      skippedFaceCount += 1
      continue
    }
    const triangles = triangulateFace(points, normal)
    faces.push({ faceId: face.id, points, normal, triangles })
    validFaceRecords.push(face)
    for (let i = 0; i < triangles.length; i += 1) faceIdsByTriangle.push(face.id)
  }

  const facesTruncated = part.mesh.faces.length > maxFacesPerPart
  if (faces.length === 0 || faceIdsByTriangle.length === 0) {
    const diagnostic = unsupportedDiagnostic(
      part,
      'no-measurable-geometry',
      skinned,
      reflected,
      determinant,
    )
    diagnostic.facesTruncated = facesTruncated
    diagnostic.skippedFaceCount = skippedFaceCount
    return { partId: part.id, diagnostic, faces: [], node: null, faceIdsByTriangle: [] }
  }

  const deformed: Mesh = {
    vertices: part.mesh.vertices.map((vertex) => ({
      id: vertex.id,
      position: vec(posedById.get(vertex.id) ?? vertex.position),
    })),
    faces: validFaceRecords,
  }
  const node = createSurfaceGeometryNode(deformed, new THREE.Matrix4(), null)
  const diagnostic: PosedPartDiagnostic = {
    partId: part.id,
    supported: true,
    reason: null,
    skinned,
    reflected,
    determinant,
    bounds: { min: vec(node.bounds.min), max: vec(node.bounds.max) },
    vertexCount: part.mesh.vertices.length,
    faceCount: faces.length,
    faceCountTotal: part.mesh.faces.length,
    facesTruncated,
    triangleCount: faceIdsByTriangle.length,
    skippedFaceCount,
  }
  return { partId: part.id, diagnostic, faces, node, faceIdsByTriangle }
}

export interface PosedFrameSnapshotOptions {
  maxFacesPerPart?: number
  signal?: AbortSignal
  isCurrent?: () => boolean
  expectedRevision?: number
  cache?: PosedSurfaceEvidenceCache | null
  /** Optional prebuilt group lookup (F06: share one lookup across a query). */
  groupsById?: ReadonlyMap<string, import('../editor/document').GroupRecord>
}

/** Stable 64-bit FNV-1a-variant hex over canonical text (not a security token). */
function digestText(text: string): string {
  let a = 0x811c9dc5
  let b = 0x01000193
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    a = Math.imul(a ^ code, 0x01000193)
    b = Math.imul(b ^ (code + (i & 0xff)), 0x85ebca6b)
  }
  return `${(a >>> 0).toString(16).padStart(8, '0')}${(b >>> 0).toString(16).padStart(8, '0')}`
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort()
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`
}

/**
 * Content digest of everything that determines posed geometry: rest vertex
 * positions, face topology, node transforms/parenting, clips, skins and shared
 * rigs. Cosmetic fields (names, colours, paint, lights, cameras) are excluded
 * so repainting does not invalidate a snapshot.
 *
 * Part of the G1 snapshot/result cache keys so a repaired clone sharing a
 * suspect document's id and revision cannot receive a stale posed snapshot.
 */
export function posedGeometryDigest(document: ProjectDocument): string {
  const byId = <T extends { id: string }>(rows: readonly T[]): T[] =>
    [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return `pg-${digestText(stableStringify({
    parts: byId(document.parts).map((part) => ({
      id: part.id,
      parentGroupId: part.parentGroupId,
      position: part.position,
      rotation: part.rotation,
      scale: part.scale,
      pivot: part.pivot,
      vertices: part.mesh.vertices.map((vertex) => [
        vertex.id, vertex.position.x, vertex.position.y, vertex.position.z,
      ]),
      faces: part.mesh.faces.map((face) => [face.id, face.vertexIds]),
    })),
    groups: byId(document.groups).map((group) => ({
      id: group.id,
      parentGroupId: group.parentGroupId,
      position: group.position,
      rotation: group.rotation,
      scale: group.scale,
      pivot: group.pivot,
    })),
    clips: document.clips,
    skins: document.skins ?? [],
    sharedRig: document.sharedRig ?? null,
    // 1.17 composed pose sampling also reads persisted v45 routes and
    // constraints; include them so a same-id/revision constraint-only
    // repair cannot reuse a suspect posed snapshot.
    pathConstraints: byId(document.pathConstraints ?? []),
    bezierRoutes: byId(document.bezierRoutes ?? []),
  }))}`
}

function snapshotKey(
  document: ProjectDocument,
  sample: PosedSurfaceSample,
  partIds: readonly string[],
  maxFacesPerPart: number,
): string {
  return [
    document.id,
    posedGeometryDigest(document),
    String(sample.revision),
    sample.clipId ?? 'rest',
    frameKey(sample.frame),
    String(maxFacesPerPart),
    partIds.join('\n'),
  ].join('|')
}

/**
 * Build (or fetch from cache) the shared posed triangles/bounds for a sorted
 * set of known part ids at one rest/clip sample. Exported for G2/G3 reuse;
 * `measurePosedSurfaceEvidence` is the primary entry point.
 */
export function resolvePosedFrameSnapshot(
  document: ProjectDocument,
  sample: PosedSurfaceSample,
  partIds: readonly string[],
  options: PosedFrameSnapshotOptions = {},
): PosedFrameSnapshot {
  const cache = options.cache === undefined ? defaultCache : options.cache
  const maxFacesPerPart = budgetValue(
    options.maxFacesPerPart,
    MAX_SURFACE_FACES_PER_PART,
    'maxFacesPerPart',
    1,
  )
  const checkCurrent = (): void => {
    if (options.signal?.aborted) fail('cancelled', 'Posed surface evidence cancelled')
    if (
      options.expectedRevision !== undefined
      && options.expectedRevision !== sample.revision
    ) {
      fail(
        'stale-revision',
        `Stale posed surface revision: expected ${options.expectedRevision}, got ${sample.revision}`,
      )
    }
    if (options.isCurrent !== undefined && !options.isCurrent()) {
      fail('stale-revision', 'Posed surface evidence is stale (revision moved on)')
    }
  }
  checkCurrent()

  const sortedIds = [...new Set(partIds)].sort()
  const key = snapshotKey(document, sample, sortedIds, maxFacesPerPart)
  if (cache !== null) {
    const hit = cache.getSnapshot(key)
    if (hit !== undefined) return hit
  }

  let overrides: PoseOverrideMap | undefined
  if (sample.kind === 'clip') {
    const clip = document.clips.find((candidate) => candidate.id === sample.clipId)
    if (clip === undefined) fail('invalid-input', `unknown clip "${String(sample.clipId)}"`)
    if (sample.frame === null || !Number.isFinite(sample.frame) || sample.frame < 0 || sample.frame > clip.endFrame) {
      fail('invalid-input', `frame must be finite and within [0, ${clip.endFrame}] for clip "${clip.id}"`)
    }
    try {
      overrides = clipPoseOverrides(document, clip, sample.frame)
    } catch (error) {
      fail(
        'invalid-input',
        `cannot resolve clip "${clip.id}" at frame ${sample.frame}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  const groupsById = options.groupsById ?? buildGroupLookup(document)
  const partById = new Map(document.parts.map((part) => [part.id, part]))
  // Joint WORLDS are a property of the rig pose, so they are shared per
  // palette signature. Skin matrices are PER BIND: S[j] = J[j] · inverseBind[j]
  // and each bind's inverseBind includes its own meshRestMatrix (a part bound
  // at a different rest transform must not reuse another part's matrices).
  // Cache only the joint worlds and derive matrices per bind, mirroring
  // animatedClearanceReview's shared-palette handling.
  const jointWorldsCache = new Map<string, readonly THREE.Matrix4[]>()
  const skinPaletteFor = (bind: SkinBind): readonly THREE.Matrix4[] => {
    const signature = bind.palette
      .map((joint) => `${joint.jointIndex}:${joint.bindingName}:${joint.groupId}`)
      .join('\n')
    let jointWorlds = jointWorldsCache.get(signature)
    if (jointWorlds === undefined) {
      jointWorlds = evaluateSkinPaletteOnce(bind, document, overrides).jointWorlds
      jointWorldsCache.set(signature, jointWorlds)
    }
    return jointWorlds.length === bind.palette.length
      ? skinMatricesFromJointWorlds(bind, jointWorlds)
      : evaluateSkinPaletteOnce(bind, document, overrides).skinMatrices
  }

  const parts = new Map<string, PosedPartGeometry>()
  for (const id of sortedIds) {
    checkCurrent()
    const part = partById.get(id)
    if (part === undefined) continue
    parts.set(id, buildPosedPartGeometry(part, document, overrides, groupsById, maxFacesPerPart, skinPaletteFor))
  }
  const snapshot: PosedFrameSnapshot = {
    sample: { ...sample },
    partIds: [...parts.keys()].sort(),
    parts,
  }
  cache?.putSnapshot(key, snapshot)
  return snapshot
}

// ---------------------------------------------------------------------------
// Detail/support pair measurement on posed faces (rest math, posed points)
// ---------------------------------------------------------------------------

interface Span {
  minU: number
  maxU: number
  minV: number
  maxV: number
}

function fallbackTangent(normal: Vec3): Vec3 {
  const reference = Math.abs(normal.x) < 0.9 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 }
  return normalizeVec(crossVec(normal, reference)) ?? { x: 1, y: 0, z: 0 }
}

function tangentBasis(
  normal: Vec3,
  points: readonly Vec3[],
): { u: Vec3; v: Vec3; origin: Vec3 } {
  let bestEdge: Vec3 | null = null
  let bestLength = 0
  for (let index = 0; index < points.length; index += 1) {
    const next = points[(index + 1) % points.length]
    const edge = subVec(next, points[index])
    const along = dotVec(edge, normal)
    const tangent = subVec(edge, scaleVec(normal, along))
    const length = lengthVec(tangent)
    if (length > bestLength) {
      bestLength = length
      bestEdge = tangent
    }
  }
  const u = (bestEdge === null ? null : normalizeVec(bestEdge)) ?? fallbackTangent(normal)
  const v = crossVec(normal, u)
  return { u, v, origin: points[0] ?? { x: 0, y: 0, z: 0 } }
}

function projectSpan(points: readonly Vec3[], basis: { u: Vec3; v: Vec3 }): Span {
  let minU = Number.POSITIVE_INFINITY
  let maxU = Number.NEGATIVE_INFINITY
  let minV = Number.POSITIVE_INFINITY
  let maxV = Number.NEGATIVE_INFINITY
  for (const point of points) {
    const u = dotVec(point, basis.u)
    const v = dotVec(point, basis.v)
    minU = Math.min(minU, u)
    maxU = Math.max(maxU, u)
    minV = Math.min(minV, v)
    maxV = Math.max(maxV, v)
  }
  return { minU, maxU, minV, maxV }
}

function spanJson(span: Span): { u: [number, number]; v: [number, number] } {
  return {
    u: [round9(span.minU), round9(span.maxU)],
    v: [round9(span.minV), round9(span.maxV)],
  }
}

function chooseSupportFace(
  supportFaces: readonly PosedFace[],
  detailCenter: Vec3,
): PosedFace | null {
  let chosen: PosedFace | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  let fallback: PosedFace | null = null
  let fallbackDistance = Number.NEGATIVE_INFINITY
  for (const face of supportFaces) {
    const distance = dotVec(face.normal, subVec(detailCenter, face.points[0]))
    if (distance >= -1e-6) {
      if (chosen === null || distance < bestDistance) {
        chosen = face
        bestDistance = distance
      }
    } else if (fallback === null || distance > fallbackDistance) {
      fallback = face
      fallbackDistance = distance
    }
  }
  return chosen ?? fallback
}

function measurePosedDetailPair(
  query: GeometryDetailPairQuery,
  detailGeom: PosedPartGeometry | undefined,
  supportGeom: PosedPartGeometry | undefined,
  toleranceM: number,
  pairRow: PosedPairRow | undefined,
  intentionalReason: string | null,
): PosedDetailPairMeasurement {
  const base: GeometryDetailPairMeasurement = {
    detailId: query.detailId,
    supportId: query.supportId,
    status: 'unmeasurable',
    reason: null,
    supportFaceId: null,
    supportNormal: null,
    supportPlaneOffset: null,
    detailSpan: null,
    supportSpan: null,
    overhang: null,
    detailPlaneDistance: null,
    withinSupport: null,
    tolerance: round9(toleranceM),
    detailVertexCount: detailGeom?.diagnostic.vertexCount ?? 0,
    supportVertexCount: supportGeom?.diagnostic.vertexCount ?? 0,
    facesTruncated:
      (detailGeom?.diagnostic.facesTruncated ?? false)
      || (supportGeom?.diagnostic.facesTruncated ?? false),
  }
  const extension = {
    intentional: intentionalReason !== null,
    intentionalReason,
    witnessPoint: null as Vec3 | null,
  }
  if (detailGeom === undefined || supportGeom === undefined) {
    return {
      ...base,
      reason: 'unknown-part',
      placement: 'unmeasurable',
      ...extension,
    }
  }
  if (!detailGeom.diagnostic.supported || !supportGeom.diagnostic.supported) {
    return {
      ...base,
      reason: detailGeom.diagnostic.supported ? 'support-unsupported' : 'detail-unsupported',
      placement: 'unmeasurable',
      ...extension,
    }
  }
  const detailPoints = detailGeom.faces.flatMap((face) => face.points)
  const supportPoints = supportGeom.faces.flatMap((face) => face.points)
  if (detailPoints.length === 0 || supportPoints.length === 0) {
    return {
      ...base,
      reason: detailPoints.length === 0 ? 'detail-no-mesh-faces' : 'support-no-mesh-faces',
      placement: 'unmeasurable',
      ...extension,
    }
  }
  const supportFace = chooseSupportFace(supportGeom.faces, centroid(detailPoints))
  if (supportFace === null) {
    return {
      ...base,
      status: 'no-support-face',
      reason: 'no-support-face-facing-detail',
      placement: 'no-support-face',
      ...extension,
    }
  }
  const basis = tangentBasis(supportFace.normal, supportFace.points)
  const supportSpan = projectSpan(supportFace.points, basis)
  const detailSpan = projectSpan(detailPoints, basis)
  const sides = {
    uMin: Math.max(0, supportSpan.minU - detailSpan.minU),
    uMax: Math.max(0, detailSpan.maxU - supportSpan.maxU),
    vMin: Math.max(0, supportSpan.minV - detailSpan.minV),
    vMax: Math.max(0, detailSpan.maxV - supportSpan.maxV),
  }
  const overhangU = sides.uMin + sides.uMax
  const overhangV = sides.vMin + sides.vMax
  const withinSupport =
    overhangU <= toleranceM + 1e-12 && overhangV <= toleranceM + 1e-12
  const planeOffset = dotVec(supportFace.normal, supportFace.points[0])
  let minDistance = Number.POSITIVE_INFINITY
  let maxDistance = Number.NEGATIVE_INFINITY
  let minPoint: Vec3 = detailPoints[0]
  let maxPoint: Vec3 = detailPoints[0]
  for (const point of detailPoints) {
    const distance = dotVec(supportFace.normal, point) - planeOffset
    if (distance < minDistance) {
      minDistance = distance
      minPoint = point
    }
    if (distance > maxDistance) {
      maxDistance = distance
      maxPoint = point
    }
  }

  let placement: PosedDetailPlacement
  let witnessPoint: Vec3 | null
  if (
    pairRow?.tested
    && (pairRow.classification === 'penetration'
      || (pairRow.classification === 'intentional-contact'
        && pairRow.boundsPenetrationM > toleranceM))
  ) {
    // Coplanar face-touch also "intersects" at triangle level; placement
    // penetration requires the pair classification, not intersection alone.
    placement = 'penetrating'
    witnessPoint = pairRow.witnessPoint ? vec(pairRow.witnessPoint) : vec(minPoint)
  } else if (minDistance > toleranceM) {
    placement = 'floating'
    witnessPoint = vec(minPoint)
  } else if (maxDistance < -toleranceM) {
    placement = 'buried'
    witnessPoint = vec(maxPoint)
  } else if (minDistance >= -toleranceM) {
    placement = 'contact'
    witnessPoint = vec(minPoint)
  } else {
    placement = 'straddling'
    witnessPoint = vec(minPoint)
  }

  return {
    ...base,
    status: 'measured',
    reason: pairRow && !pairRow.tested ? 'pair-untested' : null,
    supportFaceId: supportFace.faceId,
    supportNormal: vec(supportFace.normal),
    supportPlaneOffset: round9(planeOffset),
    detailSpan: spanJson(detailSpan),
    supportSpan: spanJson(supportSpan),
    overhang: {
      u: round9(overhangU),
      v: round9(overhangV),
      max: round9(Math.max(overhangU, overhangV)),
      sides: {
        uMin: round9(sides.uMin),
        uMax: round9(sides.uMax),
        vMin: round9(sides.vMin),
        vMax: round9(sides.vMax),
      },
    },
    detailPlaneDistance: {
      min: round9(minDistance),
      max: round9(maxDistance),
    },
    withinSupport,
    placement,
    intentional: intentionalReason !== null,
    intentionalReason,
    witnessPoint,
  }
}

// ---------------------------------------------------------------------------
// Coplanar candidates on posed faces (rest math, posed points, + witness)
// ---------------------------------------------------------------------------

interface Point2 {
  x: number
  y: number
}

function signedArea(points: readonly Point2[]): number {
  let area = 0
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index]
    const next = points[(index + 1) % points.length]
    area += current.x * next.y - next.x * current.y
  }
  return area / 2
}

function ccw(points: readonly Point2[]): Point2[] {
  return signedArea(points) < 0 ? [...points].reverse() : [...points]
}

function clipConvex(subject: readonly Point2[], clip: readonly Point2[]): Point2[] {
  let output = [...subject]
  const clipPolygon = ccw(clip)
  for (let index = 0; index < clipPolygon.length; index += 1) {
    const a = clipPolygon[index]
    const b = clipPolygon[(index + 1) % clipPolygon.length]
    const input = output
    output = []
    if (input.length === 0) break
    const inside = (point: Point2): boolean =>
      (b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x) >= -1e-12
    for (let current = 0; current < input.length; current += 1) {
      const previous = input[(current + input.length - 1) % input.length]
      const point = input[current]
      const previousInside = inside(previous)
      const pointInside = inside(point)
      if (pointInside) {
        if (!previousInside) {
          const dx = point.x - previous.x
          const dy = point.y - previous.y
          const ex = b.x - a.x
          const ey = b.y - a.y
          const denominator = dx * ey - dy * ex
          if (Math.abs(denominator) > 1e-15) {
            const t = ((a.x - previous.x) * ey - (a.y - previous.y) * ex) / denominator
            output.push({ x: previous.x + dx * t, y: previous.y + dy * t })
          }
        }
        output.push(point)
      } else if (previousInside) {
        const dx = point.x - previous.x
        const dy = point.y - previous.y
        const ex = b.x - a.x
        const ey = b.y - a.y
        const denominator = dx * ey - dy * ex
        if (Math.abs(denominator) > 1e-15) {
          const t = ((a.x - previous.x) * ey - (a.y - previous.y) * ex) / denominator
          output.push({ x: previous.x + dx * t, y: previous.y + dy * t })
        }
      }
    }
  }
  return output
}

function projectedOverlap(
  faceA: PosedFace,
  faceB: PosedFace,
  basis: { u: Vec3; v: Vec3; normal: Vec3 },
): { area: number; centroidUv: Point2 | null } {
  const project = (point: Vec3): Point2 => ({
    x: dotVec(point, basis.u),
    y: dotVec(point, basis.v),
  })
  const pointsA = faceA.points.map(project)
  const pointsB = faceB.points.map(project)
  const boundsOf = (points: readonly Point2[]): { minX: number; maxX: number; minY: number; maxY: number } =>
    points.reduce(
      (box, point) => ({
        minX: Math.min(box.minX, point.x),
        maxX: Math.max(box.maxX, point.x),
        minY: Math.min(box.minY, point.y),
        maxY: Math.max(box.maxY, point.y),
      }),
      {
        minX: Number.POSITIVE_INFINITY,
        maxX: Number.NEGATIVE_INFINITY,
        minY: Number.POSITIVE_INFINITY,
        maxY: Number.NEGATIVE_INFINITY,
      },
    )
  const boundsA = boundsOf(pointsA)
  const boundsB = boundsOf(pointsB)
  if (
    boundsA.maxX < boundsB.minX - 1e-12
    || boundsB.maxX < boundsA.minX - 1e-12
    || boundsA.maxY < boundsB.minY - 1e-12
    || boundsB.maxY < boundsA.minY - 1e-12
  ) {
    return { area: 0, centroidUv: null }
  }
  let total = 0
  let weightedU = 0
  let weightedV = 0
  for (const triangleA of faceA.triangles) {
    const polygonA = triangleA.map((index) => pointsA[index])
    for (const triangleB of faceB.triangles) {
      const polygonB = triangleB.map((index) => pointsB[index])
      const clipped = clipConvex(polygonA, polygonB)
      if (clipped.length >= 3) {
        const area = Math.abs(signedArea(clipped))
        if (area > 0) {
          const cu = clipped.reduce((sum, point) => sum + point.x, 0) / clipped.length
          const cv = clipped.reduce((sum, point) => sum + point.y, 0) / clipped.length
          total += area
          weightedU += cu * area
          weightedV += cv * area
        }
      }
    }
  }
  return total > 0
    ? { area: total, centroidUv: { x: weightedU / total, y: weightedV / total } }
    : { area: 0, centroidUv: null }
}

function measurePosedCoplanar(
  geoms: readonly PosedPartGeometry[],
  toleranceM: number,
  angleToleranceDegrees: number,
  maxFacePairChecks: number,
  maxCandidates: number,
  checkCurrent: () => void,
): {
  candidates: PosedCoplanarCandidate[]
  totalCandidateCount: number
  truncated: boolean
  facePairsChecked: number
} {
  const cosineTolerance = Math.cos((angleToleranceDegrees * Math.PI) / 180)
  const found: PosedCoplanarCandidate[] = []
  let totalCandidateCount = 0
  let facePairsChecked = 0
  let budgetHit = false
  outer: for (let first = 0; first < geoms.length; first += 1) {
    for (let second = first + 1; second < geoms.length; second += 1) {
      checkCurrent()
      const partA = geoms[first]
      const partB = geoms[second]
      for (const faceA of partA.faces) {
        const centerA = centroid(faceA.points)
        for (const faceB of partB.faces) {
          if (facePairsChecked >= maxFacePairChecks) {
            budgetHit = true
            break outer
          }
          facePairsChecked += 1
          const dot = Math.max(-1, Math.min(1, dotVec(faceA.normal, faceB.normal)))
          const absoluteDot = Math.abs(dot)
          if (absoluteDot < cosineTolerance - 1e-12) continue
          const centerB = centroid(faceB.points)
          const planeDistance = Math.abs(dotVec(faceA.normal, subVec(centerB, centerA)))
          if (planeDistance > toleranceM + 1e-12) continue
          const basis2 = tangentBasis(faceA.normal, faceA.points)
          const basis = { u: basis2.u, v: basis2.v, normal: faceA.normal }
          const { area: overlapArea, centroidUv } = projectedOverlap(faceA, faceB, basis)
          if (overlapArea <= OVERLAP_EPSILON || centroidUv === null) continue
          totalCandidateCount += 1
          if (found.length >= maxCandidates) continue
          const normalAngleDegrees = (Math.acos(dot) * 180) / Math.PI
          const parallelDeviationDegrees = (Math.acos(absoluteDot) * 180) / Math.PI
          // Witness: area-weighted overlap centroid lifted back to faceA's
          // plane (orthonormal basis reconstruction).
          const planeCoord = dotVec(faceA.normal, faceA.points[0])
          const witnessPoint: Vec3 = {
            x: basis.u.x * centroidUv.x + basis.v.x * centroidUv.y + faceA.normal.x * planeCoord,
            y: basis.u.y * centroidUv.x + basis.v.y * centroidUv.y + faceA.normal.y * planeCoord,
            z: basis.u.z * centroidUv.x + basis.v.z * centroidUv.y + faceA.normal.z * planeCoord,
          }
          found.push({
            partIds: [partA.partId, partB.partId],
            faceIds: [faceA.faceId, faceB.faceId],
            normalAngleDegrees: round9(normalAngleDegrees),
            parallelDeviationDegrees: round9(parallelDeviationDegrees),
            planeDistance: round9(planeDistance),
            overlapArea: round9(overlapArea),
            tolerance: round9(toleranceM),
            angleToleranceDegrees: round9(angleToleranceDegrees),
            candidate: true,
            defectClaim: false,
            witnessPoint,
          })
        }
      }
    }
  }
  found.sort((left, right) => {
    if (left.planeDistance !== right.planeDistance) return left.planeDistance - right.planeDistance
    if (left.parallelDeviationDegrees !== right.parallelDeviationDegrees) {
      return left.parallelDeviationDegrees - right.parallelDeviationDegrees
    }
    if (left.overlapArea !== right.overlapArea) return right.overlapArea - left.overlapArea
    const pairCompare = left.partIds.join('::').localeCompare(right.partIds.join('::'))
    if (pairCompare !== 0) return pairCompare
    return left.faceIds.join('::').localeCompare(right.faceIds.join('::'))
  })
  return {
    candidates: found,
    totalCandidateCount,
    truncated: budgetHit,
    facePairsChecked,
  }
}

// ---------------------------------------------------------------------------
// Witness scans (budgeted; share the exact-test triangle budget)
// ---------------------------------------------------------------------------

export interface IntersectionWitness {
  faceIds: string[]
  triangles: [WorldTriangle, WorldTriangle] | null
  /** Point on the witness triangles (consistent with `faceIds`), when found. */
  point: Vec3 | null
  /** True when the witness triangles cross non-coplanarly away from a vertex. */
  crossing: boolean
  complete: boolean
}

function isCrossingWitness(
  triangles: readonly [WorldTriangle, WorldTriangle],
  point: Vec3,
): boolean {
  const nA = triangleUnitNormal(triangles[0])
  const nB = triangleUnitNormal(triangles[1])
  if (nA === null || nB === null) return false
  if (Math.abs(nA.dot(nB)) >= 1 - 1e-9) return false
  return !witnessAtVertex(point, triangles)
}

/**
 * First intersecting triangle pair in source order. When
 * `continueForCrossing` is set and that first witness is only a coplanar /
 * at-vertex touch (which alone would classify as contact), the scan continues
 * within budget for a determinative crossing witness, so a crossing pair
 * later in triangle order is not masked by an earlier touch. Exhausting the
 * budget mid-extension falls back to the first witness with
 * `complete:false`.
 */
export function findIntersectionWitness(
  trianglesA: readonly WorldTriangle[],
  trianglesB: readonly WorldTriangle[],
  faceIdsA: readonly string[],
  faceIdsB: readonly string[],
  budget: SurfaceCheckBudget,
  continueForCrossing: boolean,
): IntersectionWitness {
  let first: IntersectionWitness | null = null
  for (let i = 0; i < trianglesA.length; i += 1) {
    for (let j = 0; j < trianglesB.length; j += 1) {
      if (budget.remaining <= 0) {
        return first ?? { faceIds: [], triangles: null, point: null, crossing: false, complete: false }
      }
      budget.remaining -= 1
      const hit = triangleIntersectionPoint(trianglesA[i], trianglesB[j])
      if (hit === null) continue
      const faces = [faceIdsA[i], faceIdsB[j]].filter(
        (id): id is string => typeof id === 'string' && id.length > 0,
      )
      const triangles: [WorldTriangle, WorldTriangle] = [trianglesA[i], trianglesB[j]]
      const point: Vec3 = { x: hit.x, y: hit.y, z: hit.z }
      const crossing = isCrossingWitness(triangles, point)
      const witness: IntersectionWitness = { faceIds: faces, triangles, point, crossing, complete: true }
      if (first === null) first = witness
      if (!continueForCrossing || crossing) return witness
    }
  }
  return first ?? { faceIds: [], triangles: null, point: null, crossing: false, complete: true }
}

/** Closest triangle-pair faces (deterministic first-best), budget-bounded. */
export function findClosestWitnessFaces(
  trianglesA: readonly WorldTriangle[],
  trianglesB: readonly WorldTriangle[],
  faceIdsA: readonly string[],
  faceIdsB: readonly string[],
  budget: SurfaceCheckBudget,
): { faceIds: string[]; complete: boolean } {
  const segSegSq = (
    p1: THREE.Vector3, q1: THREE.Vector3, p2: THREE.Vector3, q2: THREE.Vector3,
  ): number => {
    const d1 = q1.clone().sub(p1)
    const d2 = q2.clone().sub(p2)
    const r = p1.clone().sub(p2)
    const a = d1.dot(d1)
    const e = d2.dot(d2)
    const f = d2.dot(r)
    let s = 0
    let t = 0
    if (a <= 1e-12 && e <= 1e-12) {
      s = 0
      t = 0
    } else if (a <= 1e-12) {
      s = 0
      t = THREE.MathUtils.clamp(f / e, 0, 1)
    } else {
      const c = d1.dot(r)
      if (e <= 1e-12) {
        t = 0
        s = THREE.MathUtils.clamp(-c / a, 0, 1)
      } else {
        const b = d1.dot(d2)
        const denom = a * e - b * b
        s = denom > 1e-12 ? THREE.MathUtils.clamp((b * f - c * e) / denom, 0, 1) : 0
        t = (b * s + f) / e
        if (t < 0) {
          t = 0
          s = THREE.MathUtils.clamp(-c / a, 0, 1)
        } else if (t > 1) {
          t = 1
          s = THREE.MathUtils.clamp((b - c) / a, 0, 1)
        }
      }
    }
    const c1 = p1.clone().addScaledVector(d1, s)
    const c2 = p2.clone().addScaledVector(d2, t)
    return c1.distanceToSquared(c2)
  }

  let best = Infinity
  let bestPair: string[] = []
  const tmp = new THREE.Vector3()
  const tri = new THREE.Triangle()
  for (let i = 0; i < trianglesA.length; i += 1) {
    const A = trianglesA[i]
    for (let j = 0; j < trianglesB.length; j += 1) {
      if (budget.remaining <= 0) return { faceIds: bestPair, complete: false }
      budget.remaining -= 1
      const B = trianglesB[j]
      const dx = Math.max(
        0,
        Math.min(A.a.x, A.b.x, A.c.x) - Math.max(B.a.x, B.b.x, B.c.x),
        Math.min(B.a.x, B.b.x, B.c.x) - Math.max(A.a.x, A.b.x, A.c.x),
      )
      const dy = Math.max(
        0,
        Math.min(A.a.y, A.b.y, A.c.y) - Math.max(B.a.y, B.b.y, B.c.y),
        Math.min(B.a.y, B.b.y, B.c.y) - Math.max(A.a.y, A.b.y, A.c.y),
      )
      const dz = Math.max(
        0,
        Math.min(A.a.z, A.b.z, A.c.z) - Math.max(B.a.z, B.b.z, B.c.z),
        Math.min(B.a.z, B.b.z, B.c.z) - Math.max(A.a.z, A.b.z, A.c.z),
      )
      if (dx * dx + dy * dy + dz * dz >= best) continue
      let d = Infinity
      for (const p of [A.a, A.b, A.c]) {
        tri.set(B.a, B.b, B.c)
        tri.closestPointToPoint(p, tmp)
        d = Math.min(d, tmp.distanceToSquared(p))
      }
      for (const p of [B.a, B.b, B.c]) {
        tri.set(A.a, A.b, A.c)
        tri.closestPointToPoint(p, tmp)
        d = Math.min(d, tmp.distanceToSquared(p))
      }
      const ea: Array<[THREE.Vector3, THREE.Vector3]> = [[A.a, A.b], [A.b, A.c], [A.c, A.a]]
      const eb: Array<[THREE.Vector3, THREE.Vector3]> = [[B.a, B.b], [B.b, B.c], [B.c, B.a]]
      for (const [p1, q1] of ea) for (const [p2, q2] of eb) d = Math.min(d, segSegSq(p1, q1, p2, q2))
      if (d < best) {
        best = d
        bestPair = [faceIdsA[i], faceIdsB[j]].filter(
          (id): id is string => typeof id === 'string' && id.length > 0,
        )
      }
    }
  }
  return { faceIds: bestPair, complete: true }
}

function triangleUnitNormal(triangle: WorldTriangle): THREE.Vector3 | null {
  const n = new THREE.Vector3()
    .subVectors(triangle.b, triangle.a)
    .cross(new THREE.Vector3().subVectors(triangle.c, triangle.a))
  const length = n.length()
  if (!(length > 1e-12) || !Number.isFinite(length)) return null
  return n.divideScalar(length)
}

function witnessAtVertex(point: Vec3, triangles: readonly [WorldTriangle, WorldTriangle]): boolean {
  const limitSq = 1e-12
  for (const triangle of triangles) {
    for (const vertex of [triangle.a, triangle.b, triangle.c]) {
      const dx = vertex.x - point.x
      const dy = vertex.y - point.y
      const dz = vertex.z - point.z
      if (dx * dx + dy * dy + dz * dz <= limitSq) return true
    }
  }
  return false
}

function boundsPenetration(
  a: { min: Vec3; max: Vec3 },
  b: { min: Vec3; max: Vec3 },
): { depthM: number; axis: 'x' | 'y' | 'z' | null } {
  const depth = {
    x: Math.min(a.max.x, b.max.x) - Math.max(a.min.x, b.min.x),
    y: Math.min(a.max.y, b.max.y) - Math.max(a.min.y, b.min.y),
    z: Math.min(a.max.z, b.max.z) - Math.max(a.min.z, b.min.z),
  }
  if (depth.x < 0 || depth.y < 0 || depth.z < 0) return { depthM: 0, axis: null }
  const pen = aabbPenetration(a, b)
  return { depthM: pen.depth, axis: pen.axis }
}

// ---------------------------------------------------------------------------
// Main measurement
// ---------------------------------------------------------------------------

function resultCacheKey(
  document: ProjectDocument,
  normalized: NormalizedRequest,
  request: PosedSurfaceEvidenceRequest,
  scope: ResolvedScope,
): string {
  const roundList = (ids: readonly string[] | undefined): string[] =>
    ids === undefined ? ['<all>'] : [...new Set(ids)].sort()
  return JSON.stringify({
    doc: document.id,
    geometry: posedGeometryDigest(document),
    revision: normalized.revision,
    clipId: normalized.clipId,
    frame: normalized.frame === null ? null : Number(frameKey(normalized.frame)),
    toleranceM: normalized.toleranceM,
    clearanceM: normalized.clearanceM,
    angleToleranceDegrees: normalized.angleToleranceDegrees,
    maxPairs: normalized.maxPairs,
    maxTriangleChecks: normalized.maxTriangleChecks,
    maxFacePairChecks: normalized.maxFacePairChecks,
    maxCoplanarCandidates: normalized.maxCoplanarCandidates,
    maxFacesPerPart: normalized.maxFacesPerPart,
    partIds: roundList(request.partIds),
    surfaceNodeIds: roundList(request.surfaceNodeIds),
    resolvedPairScope: scope.pairPartIds,
    resolvedSurfaceScope: scope.surfacePartIds,
    detailPairs: [...(request.detailPairs ?? [])]
      .map((pair) => `${pair.detailId}->${pair.supportId}`)
      .sort(),
    intentional: [...(request.intentionalContacts ?? [])]
      .map((contact) => `${pairKeyIds(contact.partIds[0], contact.partIds[1]).join('<>')}=${contact.reason}`)
      .sort(),
  })
}

function findingKey(
  cls: PosedFinding['class'],
  partIds: readonly [string, string],
  faceIds: readonly string[],
  sample: PosedSurfaceSample,
): string {
  return [
    cls,
    partIds[0],
    partIds[1],
    faceIds[0] ?? '',
    faceIds[1] ?? '',
    sample.kind,
    sample.clipId ?? '',
    sample.frame === null ? '' : frameKey(sample.frame),
  ].join('|')
}

/**
 * Measure posed surface + intersection evidence for one rest/clip sample.
 * See the module header for the contract. Throws
 * {@link PosedSurfaceEvidenceError} for invalid input, cancellation and
 * stale revisions; unsupported parts/pairs are reported, never thrown.
 */
export function measurePosedSurfaceEvidence(
  document: ProjectDocument,
  request: PosedSurfaceEvidenceRequest,
  options: PosedSurfaceEvidenceMeasureOptions = {},
): PosedSurfaceEvidence {
  const cache = options.cache === undefined ? defaultCache : options.cache
  const checkCurrent = (): void => {
    if (options.signal?.aborted) fail('cancelled', 'Posed surface evidence cancelled')
    if (
      options.expectedRevision !== undefined
      && options.expectedRevision !== request.revision
    ) {
      fail(
        'stale-revision',
        `Stale posed surface revision: expected ${options.expectedRevision}, got ${request.revision}`,
      )
    }
    if (options.isCurrent !== undefined && !options.isCurrent()) {
      fail('stale-revision', 'Posed surface evidence is stale (revision moved on)')
    }
  }
  checkCurrent()
  validatePairs(request)
  const { normalized, sample } = normalizeRequest(document, request)
  const scope = resolveScope(document, request)
  const { toleranceM, clearanceM } = normalized
  const nearThreshold = Math.max(toleranceM, clearanceM)

  const key = resultCacheKey(document, normalized, request, scope)
  if (cache !== null) {
    const hit = cache.getResult(key)
    if (hit !== undefined) {
      checkCurrent()
      return { ...structuredClone(hit), cacheHit: true }
    }
  }

  const snapshot = resolvePosedFrameSnapshot(document, sample, scope.allPartIds, {
    maxFacesPerPart: normalized.maxFacesPerPart,
    signal: options.signal,
    isCurrent: options.isCurrent,
    expectedRevision: undefined,
    cache,
  })

  const incompleteReasons: string[] = []
  const unsupportedSamples: PosedUnsupportedSample[] = [...scope.unsupported]
  for (const entry of scope.unsupported) {
    incompleteReasons.push(
      `skipped ${entry.partId ?? entry.pair?.join('::') ?? '?'}: ${entry.reason}`,
    )
  }

  const diagnostics: PosedPartDiagnostic[] = []
  const supportedGeoms = new Map<string, PosedPartGeometry>()
  const truncatedFacePartIds: string[] = []
  for (const id of snapshot.partIds) {
    const geom = snapshot.parts.get(id)!
    // Clone into the result: diagnostics are shared with the cached snapshot,
    // and caller mutation of a returned result must not poison later calls.
    diagnostics.push({
      ...geom.diagnostic,
      bounds: geom.diagnostic.bounds === null
        ? null
        : { min: { ...geom.diagnostic.bounds.min }, max: { ...geom.diagnostic.bounds.max } },
    })
    if (geom.diagnostic.supported) {
      supportedGeoms.set(id, geom)
    } else {
      unsupportedSamples.push({ partId: id, reason: geom.diagnostic.reason ?? 'unsupported' })
      incompleteReasons.push(`unsupported part "${id}": ${geom.diagnostic.reason ?? 'unsupported'}`)
    }
    if (geom.diagnostic.skippedFaceCount > 0) {
      incompleteReasons.push(
        `part "${id}" skipped ${geom.diagnostic.skippedFaceCount} face(s) in posed space (incomplete or degenerate)`,
      )
    }
    if (geom.diagnostic.facesTruncated) {
      truncatedFacePartIds.push(id)
      incompleteReasons.push(
        `faces truncated for part "${id}" (maxFacesPerPart=${normalized.maxFacesPerPart})`,
      )
    }
  }
  diagnostics.sort((a, b) => a.partId.localeCompare(b.partId))

  const intentionalMap = new Map<string, string>()
  const knownPartIds = new Set(document.parts.map((part) => part.id))
  for (const contact of request.intentionalContacts ?? []) {
    const pair = pairKeyIds(contact.partIds[0], contact.partIds[1])
    if (!knownPartIds.has(pair[0]) || !knownPartIds.has(pair[1])) continue
    intentionalMap.set(pair.join('\u0000'), contact.reason)
  }
  const explicitPairs = new Set<string>()
  for (const pair of request.detailPairs ?? []) {
    explicitPairs.add(pairKeyIds(pair.detailId, pair.supportId).join('\u0000'))
  }
  for (const key2 of intentionalMap.keys()) explicitPairs.add(key2)

  // Broad phase over the supported pair scope, in sorted pair order.
  const pairScope = scope.pairPartIds.filter((id) => supportedGeoms.has(id))
  interface Candidate {
    pair: [string, string]
    boundsDistanceM: number
    boundsCandidate: boolean
  }
  const candidates: Candidate[] = []
  let boundsTestedPairs = 0
  for (let i = 0; i < pairScope.length; i += 1) {
    checkCurrent()
    for (let j = i + 1; j < pairScope.length; j += 1) {
      boundsTestedPairs += 1
      const a = pairScope[i]
      const b = pairScope[j]
      const boundsA = supportedGeoms.get(a)!.diagnostic.bounds!
      const boundsB = supportedGeoms.get(b)!.diagnostic.bounds!
      const distSq = surfaceAabbDistanceSq(boundsA, boundsB)
      const boundsDistanceM = Math.sqrt(Math.max(0, distSq))
      const pair = pairKeyIds(a, b)
      const boundsCandidate = distSq <= nearThreshold * nearThreshold
      if (boundsCandidate || explicitPairs.has(pair.join('\u0000'))) {
        candidates.push({ pair, boundsDistanceM, boundsCandidate })
      }
    }
  }
  const allowedPairs = new Set(
    candidates.slice(0, normalized.maxPairs).map((candidate) => candidate.pair.join('\u0000')),
  )
  if (candidates.length > normalized.maxPairs) {
    const untestedNames = candidates
      .slice(normalized.maxPairs)
      .map((candidate) => candidate.pair.join('::'))
    incompleteReasons.push(
      `maxPairs=${normalized.maxPairs} exceeded by ${candidates.length} candidate pair(s); untested pairs: ${untestedNames.join(', ')}`,
    )
  }

  const budget: SurfaceCheckBudget = { remaining: normalized.maxTriangleChecks }
  let triangleBudgetExhausted = false
  const pairRows: PosedPairRow[] = []
  let exactTestedPairs = 0

  for (const candidate of candidates) {
    checkCurrent()
    const pair = candidate.pair
    const pairMapKey = pair.join('\u0000')
    const geomA = supportedGeoms.get(pair[0])!
    const geomB = supportedGeoms.get(pair[1])!
    const boundsA = geomA.diagnostic.bounds!
    const boundsB = geomB.diagnostic.bounds!
    const pen = boundsPenetration(boundsA, boundsB)
    const intentionalReason = intentionalMap.get(pairMapKey) ?? null
    const baseRow: PosedPairRow = {
      partIds: pair,
      classification: 'untested',
      intentional: intentionalReason !== null,
      intentionalReason,
      tested: false,
      gapM: null,
      boundsDistanceM: candidate.boundsDistanceM,
      boundsPenetrationM: pen.depthM,
      boundsPenetrationAxis: pen.axis,
      intersecting: false,
      witnessPoint: null,
      witnessFaceIds: [],
      witnessComplete: true,
      skinnedPartIds: pair.filter((id) => supportedGeoms.get(id)?.diagnostic.skinned),
      reflectedPartIds: pair.filter((id) => supportedGeoms.get(id)?.diagnostic.reflected === true),
    }
    if (!allowedPairs.has(pairMapKey)) {
      pairRows.push(baseRow)
      continue
    }
    if (triangleBudgetExhausted) {
      pairRows.push(baseRow)
      continue
    }
    const measurement = measureSurfacePair(geomA.node!, geomB.node!, budget, {
      detectIntersection: true,
    })
    if (!measurement.complete) {
      triangleBudgetExhausted = true
      incompleteReasons.push(
        `triangle budget exhausted (maxTriangleChecks=${normalized.maxTriangleChecks})`,
      )
      pairRows.push(baseRow)
      continue
    }
    exactTestedPairs += 1
    const trianglesA = surfaceTrianglesFor(geomA.node!)
    const trianglesB = surfaceTrianglesFor(geomB.node!)

    if (measurement.intersectionPoint !== null) {
      // Witness point + faces come from the same triangle pair. When depth
      // alone does not settle penetration-vs-contact, extend the scan past a
      // first coplanar touch looking for a crossing witness.
      const witness = findIntersectionWitness(
        trianglesA,
        trianglesB,
        geomA.faceIdsByTriangle,
        geomB.faceIdsByTriangle,
        budget,
        intentionalReason === null && pen.depthM <= toleranceM,
      )
      if (!witness.complete) {
        incompleteReasons.push(
          `witness scan incomplete for pair ${pair.join('::')} (triangle budget exhausted)`,
        )
      }
      const point: Vec3 = witness.point ?? {
        x: measurement.intersectionPoint.x,
        y: measurement.intersectionPoint.y,
        z: measurement.intersectionPoint.z,
      }
      let classification: PosedPairClassification
      if (intentionalReason !== null) {
        classification = 'intentional-contact'
      } else {
        classification =
          pen.depthM > toleranceM || witness.crossing ? 'penetration' : 'contact'
      }
      pairRows.push({
        ...baseRow,
        classification,
        tested: true,
        gapM: 0,
        intersecting: true,
        witnessPoint: point,
        witnessFaceIds: witness.faceIds,
        witnessComplete: witness.complete,
      })
      continue
    }

    const gapM = Math.sqrt(Math.max(0, measurement.distanceSq))
    const witnessFaces = gapM <= nearThreshold
      ? findClosestWitnessFaces(
          trianglesA,
          trianglesB,
          geomA.faceIdsByTriangle,
          geomB.faceIdsByTriangle,
          budget,
        )
      : { faceIds: [] as string[], complete: true }
    if (!witnessFaces.complete) {
      incompleteReasons.push(
        `witness scan incomplete for pair ${pair.join('::')} (triangle budget exhausted)`,
      )
    }
    let classification: PosedPairClassification
    if (gapM <= toleranceM) {
      classification = intentionalReason !== null ? 'intentional-contact' : 'contact'
    } else if (gapM <= clearanceM) {
      classification = 'near'
    } else if (candidate.boundsCandidate) {
      classification = 'bounds-only'
    } else {
      classification = 'clear'
    }
    pairRows.push({
      ...baseRow,
      classification,
      tested: true,
      gapM: round9(gapM),
      intersecting: false,
      witnessPoint: measurement.point
        ? { x: measurement.point.x, y: measurement.point.y, z: measurement.point.z }
        : null,
      witnessFaceIds: witnessFaces.faceIds,
      witnessComplete: witnessFaces.complete,
    })
  }
  if (triangleBudgetExhausted) {
    const untested = pairRows.filter((row) => !row.tested).map((row) => row.partIds.join('::'))
    if (untested.length > 0) {
      incompleteReasons.push(`untested pair(s) after triangle budget exhaustion: ${untested.join(', ')}`)
    }
  }

  pairRows.sort((a, b) =>
    a.partIds[0].localeCompare(b.partIds[0]) || a.partIds[1].localeCompare(b.partIds[1]),
  )
  const pairRowByKey = new Map(pairRows.map((row) => [row.partIds.join('\u0000'), row]))

  // Detail/support pairs (request order preserved).
  const detailPairs: PosedDetailPairMeasurement[] = []
  for (const query of request.detailPairs ?? []) {
    checkCurrent()
    const pair = pairKeyIds(query.detailId, query.supportId)
    const row = pairRowByKey.get(pair.join('\u0000'))
    const measured = measurePosedDetailPair(
      query,
      snapshot.parts.get(query.detailId),
      snapshot.parts.get(query.supportId),
      toleranceM,
      row,
      intentionalMap.get(pair.join('\u0000')) ?? null,
    )
    detailPairs.push(measured)
    if (measured.status !== 'measured' && measured.reason !== null) {
      unsupportedSamples.push({
        pair: [query.detailId, query.supportId],
        reason: measured.reason,
      })
      incompleteReasons.push(
        `detail pair ${query.detailId}->${query.supportId} ${measured.status}: ${measured.reason}`,
      )
    }
  }

  // Coplanar candidates over the surface scope (sorted, supported only).
  const coplanarGeoms = scope.surfacePartIds
    .map((id) => supportedGeoms.get(id))
    .filter((geom): geom is PosedPartGeometry => geom !== undefined)
  const coplanar = measurePosedCoplanar(
    coplanarGeoms,
    toleranceM,
    normalized.angleToleranceDegrees,
    normalized.maxFacePairChecks,
    normalized.maxCoplanarCandidates,
    checkCurrent,
  )
  if (coplanar.truncated) {
    incompleteReasons.push(
      `face-pair budget exhausted (maxFacePairChecks=${normalized.maxFacePairChecks})`,
    )
  }

  // Findings: exact pair evidence first, then floating/buried placements.
  const findings: PosedFinding[] = []
  for (const row of pairRows) {
    if (!row.tested) continue
    if (row.classification === 'penetration') {
      findings.push({
        key: findingKey('penetration', row.partIds, row.witnessFaceIds, sample),
        class: 'penetration',
        severity: 'collision',
        partIds: row.partIds,
        faceIds: row.witnessFaceIds,
        witnessPoint: row.witnessPoint,
        gapM: 0,
        intentional: false,
        reason: null,
        candidate: false,
        defectClaim: true,
      })
    } else if (row.classification === 'contact') {
      findings.push({
        key: findingKey('contact', row.partIds, row.witnessFaceIds, sample),
        class: 'contact',
        severity: 'contact',
        partIds: row.partIds,
        faceIds: row.witnessFaceIds,
        witnessPoint: row.witnessPoint,
        gapM: row.gapM,
        intentional: false,
        reason: null,
        candidate: true,
        defectClaim: false,
      })
    } else if (row.classification === 'near' && !row.intentional) {
      findings.push({
        key: findingKey('near', row.partIds, row.witnessFaceIds, sample),
        class: 'near',
        severity: 'near',
        partIds: row.partIds,
        faceIds: row.witnessFaceIds,
        witnessPoint: row.witnessPoint,
        gapM: row.gapM,
        intentional: false,
        reason: null,
        candidate: true,
        defectClaim: false,
      })
    } else if (row.classification === 'intentional-contact') {
      findings.push({
        key: findingKey('intentional-contact', row.partIds, row.witnessFaceIds, sample),
        class: 'intentional-contact',
        severity: 'intentional',
        partIds: row.partIds,
        faceIds: row.witnessFaceIds,
        witnessPoint: row.witnessPoint,
        gapM: row.gapM,
        intentional: true,
        reason: row.intentionalReason,
        candidate: false,
        defectClaim: false,
      })
    }
    // 'bounds-only' and 'clear' deliberately produce no finding: bounds
    // overlap with disjoint triangles is not a defect.
  }
  for (const measured of detailPairs) {
    if (measured.placement !== 'floating' && measured.placement !== 'buried') continue
    const pair = pairKeyIds(measured.detailId, measured.supportId)
    const faceIds = measured.supportFaceId !== null ? [measured.supportFaceId] : []
    findings.push({
      key: findingKey(measured.placement, pair, faceIds, sample),
      class: measured.placement,
      severity: 'placement',
      partIds: pair,
      faceIds,
      witnessPoint: measured.witnessPoint,
      gapM: measured.detailPlaneDistance
        ? round9(
            measured.placement === 'floating'
              ? measured.detailPlaneDistance.min
              : -measured.detailPlaneDistance.max,
          )
        : null,
      intentional: measured.intentional,
      reason: measured.intentionalReason,
      candidate: true,
      defectClaim: false,
    })
  }
  findings.sort((a, b) => a.key.localeCompare(b.key))

  const counts: PosedSurfaceCounts = {
    penetrations: pairRows.filter((row) => row.classification === 'penetration').length,
    contacts: pairRows.filter((row) => row.classification === 'contact').length,
    intentionalContacts: pairRows.filter(
      (row) => row.classification === 'intentional-contact',
    ).length,
    near: pairRows.filter((row) => row.classification === 'near').length,
    boundsOnly: pairRows.filter((row) => row.classification === 'bounds-only').length,
    clear: pairRows.filter((row) => row.classification === 'clear').length,
    untested: pairRows.filter((row) => row.classification === 'untested').length,
    floating: detailPairs.filter((pair) => pair.placement === 'floating').length,
    buried: detailPairs.filter((pair) => pair.placement === 'buried').length,
    coplanarCandidates: coplanar.totalCandidateCount,
  }

  const untestedPairs = pairRows
    .filter((row) => !row.tested)
    .map((row) => row.partIds)
  const dedupedReasons = [...new Set(incompleteReasons)]
  const incomplete = dedupedReasons.length > 0 || unsupportedSamples.length > 0

  const result: PosedSurfaceEvidence = {
    sample: { ...sample },
    units: { length: 'meters', area: 'square-meters', angle: 'degrees' },
    tolerances: {
      toleranceM: round9(toleranceM),
      clearanceM: round9(clearanceM),
      angleToleranceDegrees: round9(normalized.angleToleranceDegrees),
    },
    parts: diagnostics,
    pairs: pairRows,
    detailPairs,
    coplanar: {
      candidates: coplanar.candidates,
      totalCandidateCount: coplanar.totalCandidateCount,
      candidatesTruncated:
        coplanar.totalCandidateCount > normalized.maxCoplanarCandidates,
      maxCandidates: normalized.maxCoplanarCandidates,
      facePairsChecked: coplanar.facePairsChecked,
      facePairBudget: normalized.maxFacePairChecks,
      truncated: coplanar.truncated,
    },
    findings,
    counts,
    coverage: {
      status: incomplete ? 'incomplete' : 'complete',
      partial: incomplete,
      boundsTestedPairs,
      candidatePairs: candidates.length,
      exactTestedPairs,
      untestedPairs,
      distinctScopedParts: scope.allPartIds.length,
      budgets: {
        maxPairs: normalized.maxPairs,
        maxTriangleChecks: normalized.maxTriangleChecks,
        triangleChecksUsed: normalized.maxTriangleChecks - budget.remaining,
        maxFacePairChecks: normalized.maxFacePairChecks,
        facePairChecksUsed: coplanar.facePairsChecked,
        maxCoplanarCandidates: normalized.maxCoplanarCandidates,
        maxFacesPerPart: normalized.maxFacesPerPart,
      },
      truncatedFacePartIds,
      incompleteReasons: dedupedReasons,
    },
    unsupportedSamples,
    cacheHit: false,
  }

  checkCurrent()
  cache?.putResult(key, result)
  return result
}
