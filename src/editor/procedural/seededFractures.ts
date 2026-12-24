/**
 * G7 (lowpoly-modler-5pss.5.7): seeded partial fractures, debris and
 * corrosion/wear masks on supported hull spans.
 *
 * A fracture targets ONE strictly convex planar quad face on a closed,
 * consistently wound component (the G5 supported-patch contract in
 * `supportedApertures.ts`, consumed read-only; narrower — quads only).
 * The face is split along a seeded jagged band (parameter space
 * fu along the first edge, fv along the last):
 *
 * - upstream and downstream retained pieces keep the outer spans;
 * - a reserved load-bearing bridge (interior fu range) is RETAINED
 *   across the band, flanked by retained end margins and by connector
 *   "teeth" wherever an exclusion mask covers a band segment;
 * - between connectors the band opens into real cavity mouths: jagged
 *   chain walls dive along the inward normal to a floor at the declared
 *   depth (floor and retained pieces keep the source face's paint
 *   ownership — affine/bilinear UVs, same texture/slot/material;
 *   walls start solid with the source base colour and receive fresh
 *   atlas slots through `allocateUv` when the source is mapped,
 *   exactly like G5 bevel/wall strips);
 * - exposed service internals (pipe/cable specimens) sit inside each
 *   mouth cavity, before the floor, visible through the opening;
 * - separate seeded debris shards are placed in front of the span with
 *   validated world-AABB clearance against every other part and each
 *   other (no unintended scrap contacts);
 * - an edge-wear/corrosion layer of thin plates rides the retained
 *   spans. It is owned independently: removing it (`removeSeededFractureWearLayer`)
 *   never touches source paint or fracture geometry.
 *
 * Regeneration contract (geometry.md): the record is plain JSON
 * (seed uint32-normalized, normalized spec, exclusions, owned ids,
 * signature). Jitter draws are consumed in sample order over the full
 * span regardless of exclusions, so adding a mask never reshuffles
 * surviving jagged points; debris/wear draws follow in index order.
 * Exclusions are the G6 parameter-space masks (`industrialRecipes.ts`,
 * consumed read-only): `uv-window`/`slot-keys` evaluated at segment
 * midpoints turn mouth segments into retained teeth; a mask covering
 * the bridge is reported as a conflict (the reserved bridge wins,
 * never silently). Budgets (new parts/faces/vertices) are estimated
 * from the segment lattice and enforced BEFORE geometry is built.
 *
 * Every rejection is a named {@link SeededFractureError} raised before
 * the candidate is published; the input document is cloned, never
 * mutated, so an invalid cut leaves the source intact. The candidate
 * is revalidated (document validity, closed manifold edge incidence
 * over the derived component, retained/floor/wall winding, mouth
 * sightlines reaching the floor at the declared depth with no hit
 * before it, bridge sightline hitting the retained bridge at the
 * surface) before publication. {@link seededFractureEdit} is a single
 * `DocumentEdit`, so a session apply is exactly one undo step.
 *
 * Host wiring (document recipe records, DSL command, MCP/UI) is NOT
 * done here — `document.ts`/`liveEditorApi.ts`/`editDsl.ts` are
 * outside this bead's ownership; see evidence/5.7.md for the needs
 * folded into the 5.10/5.11 follow-ups.
 */

import * as THREE from 'three'
import {
  allocateUv,
  PAINT_SLOT_SIZE,
  paintSlotLocation,
  projectAtlasPageIndex,
  type PaintRegionAllocation,
} from '../../paint/allocateUv'
import {
  assertValidProjectDocument,
  type Face,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type Rgba,
  type Transform,
  type Uv,
  type Vec3,
} from '../document'
import { isPartHidden, isPartLocked, type PartViewState } from '../editability'
import { faceNormal } from '../faceGeometry'
import { buildMeshAdjacency } from '../meshAdjacency'
import { createPrimitivePart } from '../primitives'
import { createNodeWorldMatrix } from '../../scene/sceneMath'
import type { DocumentEdit, EditorSession } from '../session'
import { raycastApertureSightline } from './supportedApertures'
import { createSeededDetailUint32Stream } from './seededDetail'
import { fnv1a64Hex } from './annularRecipe'
import {
  industrialExclusionIndex,
  type IndustrialExclusionMask,
} from './industrialRecipes'

/** Version of the serializable seeded-fracture record. */
export const SEEDED_FRACTURE_VERSION = 1
/** Kind discriminator stored on seeded-fracture records. */
export const SEEDED_FRACTURE_KIND = 'seeded-fracture'

/** Hard caps: a spec budget above these is invalid, not clamped. */
export const MAX_SEEDED_FRACTURE_NEW_PARTS = 256
export const MAX_SEEDED_FRACTURE_NEW_FACES = 8192
export const MAX_SEEDED_FRACTURE_NEW_VERTICES = 32768
export const MAX_SEEDED_FRACTURE_EXCLUSIONS = 32
export const MAX_SEEDED_FRACTURE_SEGMENTS_PER_SIDE = 64
export const MAX_SEEDED_FRACTURE_DEBRIS_ATTEMPTS_PER_SHARD = 100
export const MAX_SEEDED_FRACTURE_WEAR_ATTEMPTS_PER_PATCH = 50

const DEFAULT_EDGE_WEAR_COLOR: Rgba = [205, 210, 215, 255]
const DEFAULT_CORROSION_COLOR: Rgba = [142, 82, 42, 255]
const INTERNAL_PIPE_COLOR: Rgba = [176, 120, 72, 255]
const INTERNAL_CABLE_COLOR: Rgba = [92, 142, 152, 255]

export type SeededFractureErrorCode =
  | 'unknown-part'
  | 'unknown-face'
  | 'locked-part'
  | 'hidden-part'
  | 'skinned-part'
  | 'locked-paint-layout'
  | 'unknown-texture'
  | 'crossing-seam'
  | 'invalid-spec'
  | 'invalid-band'
  | 'invalid-bridge'
  | 'invalid-span'
  | 'invalid-jitter'
  | 'invalid-depth'
  | 'invalid-segments'
  | 'invalid-budget'
  | 'invalid-exclusion'
  | 'invalid-record'
  | 'duplicate-id'
  | 'already-fractured'
  | 'unsupported-patch'
  | 'unsupported-topology'
  | 'nonplanar-face'
  | 'concave-face'
  | 'degenerate-face'
  | 'insufficient-clearance'
  | 'budget-exceeded'
  | 'debris-placement-failed'
  | 'paint-allocation-failed'
  | 'invalid-candidate'
  | 'wear-layer-absent'

/** Typed failure carrying a stable code/path, like `SupportedApertureError`. */
export class SeededFractureError extends Error {
  readonly code: SeededFractureErrorCode
  readonly path: string

  constructor(code: SeededFractureErrorCode, path: string, message: string) {
    super(message)
    this.name = 'SeededFractureError'
    this.code = code
    this.path = path
  }
}

function fail(code: SeededFractureErrorCode, path: string, message: string): never {
  throw new SeededFractureError(code, path, message)
}

export interface SeededFractureBudget {
  maxNewParts?: number
  maxNewFaces?: number
  maxNewVertices?: number
}

export interface SeededFractureSpec {
  partId: string
  faceId: string
  /** Stable id base: debris/internals/wear ids derive from it. */
  idPrefix: string
  /** Recess depth along the inward normal, part-local units (> 0). */
  depth: number
  /** Deterministic seed (normalized to uint32). Default 0. */
  seed?: number
  /** Jagged band in face fv fractions; default { v0: 0.4, v1: 0.6 }. */
  band?: { v0: number; v1: number }
  /** Reserved bridge fu range; must sit strictly inside the span. */
  bridge?: { u0: number; u1: number }
  /** Fracture span fu range (retained end margins outside it). */
  span?: { u0: number; u1: number }
  /** Jagged segments on each side of the bridge (1..64). */
  jaggedSegments?: { left?: number; right?: number }
  /** Jitter half-amplitude as a fraction of band height (0..0.5). */
  jitter?: number
  /** Seeded debris shard count (0..MAX parts). Default 6. */
  debrisCount?: number
  /** Minimum world-AABB gap (meters) around every debris shard. */
  debrisClearance?: number
  /** Service internals generated per cavity mouth (0..2). Default 1. */
  internalsPerMouth?: number
  /** Edge-wear/corrosion patches requested (0..MAX parts). Default 6. */
  wearCount?: number
  /** Epsilon offset (world meters) of wear plates off the retained face. */
  wearOffset?: number
  wearColors?: { edgeWear?: Rgba; corrosion?: Rgba }
  /** New-geometry budgets; enforced before any geometry is built. */
  budget?: SeededFractureBudget
  /** G6 parameter-space exclusion masks (uv-window / slot-keys used). */
  exclusions?: readonly IndustrialExclusionMask[]
}

export interface SeededFractureOptions {
  viewState?: PartViewState
  lockedPartIds?: Iterable<string>
  hiddenPartIds?: Iterable<string>
}

export interface SeededFractureMouthEvidence {
  runIndex: number
  /** Segment sample indices [first, last] bounding the mouth. */
  segmentRange: readonly [number, number]
  centerUv: { u: number; v: number }
  floorFaceId: string
  wallFaceIds: string[]
  /** Candidate sightline: hit face at the floor, measured depth. */
  sightline: { clear: boolean; hitFaceId: string | null; measuredDepth: number | null }
}

export interface SeededFractureDebrisEvidence {
  partId: string
  centerWorld: Vec3
  /** Measured minimum world-AABB gap to other parts at placement. */
  minGap: number
}

export interface SeededFractureInternalEvidence {
  partId: string
  mouthRunIndex: number
  centerUv: { u: number; v: number }
  /** Distance behind the surface plane, along the inward normal. */
  depthAlongNormal: number
  visibleThroughMouth: boolean
}

export interface SeededFracturePlan {
  partId: string
  faceId: string
  seed: number
  depth: number
  band: { v0: number; v1: number }
  bridge: { u0: number; u1: number; faceId: string }
  upstreamFaceId: string
  downstreamFaceId: string
  connectorFaceIds: string[]
  toothFaceIds: string[]
  mouths: SeededFractureMouthEvidence[]
  debris: SeededFractureDebrisEvidence[]
  internals: SeededFractureInternalEvidence[]
  wear: {
    requested: number
    placed: number
    partIds: string[]
    excludedAttempts: number
  }
  /** Retained-bridge sightline: first hit is the bridge at the surface. */
  bridgeSightline: { hitFaceId: string | null; distance: number | null }
  conflicts: { code: string; message: string }[]
  totals: { newParts: number; newFaces: number; newVertices: number }
  /** Materialized debris/internal/wear parts (parent-local transforms). */
  parts: PartRecord[]
}

export interface SeededFractureOwned {
  derivedFaceIds: string[]
  bridgeFaceId: string
  upstreamFaceId: string
  downstreamFaceId: string
  connectorFaceIds: string[]
  toothFaceIds: string[]
  floorFaceIds: string[]
  wallFaceIds: string[]
  debrisPartIds: string[]
  internalPartIds: string[]
  wearPartIds: string[]
}

export interface SeededFractureRecord {
  kind: typeof SEEDED_FRACTURE_KIND
  version: typeof SEEDED_FRACTURE_VERSION
  id: string
  seed: number
  supportPartId: string
  supportFaceId: string
  spec: SeededFractureSpec
  exclusions: IndustrialExclusionMask[]
  owned: SeededFractureOwned
  /** Parameter-space mouth/tooth witness for signature stability. */
  mouthSegmentRanges: [number, number][]
  toothSegmentIndices: number[]
  signature: string
}

export interface SeededFractureTransaction {
  kind: 'seeded-fracture'
  undoLabel: string
  affectedPartId: string
  affectedPartIds: string[]
  undoSteps: 1
}

export interface SeededFractureResult {
  document: ProjectDocument
  plan: SeededFracturePlan
  record: SeededFractureRecord
  allocations: PaintRegionAllocation[]
  transaction: SeededFractureTransaction
}

export type SeededFractureProbe =
  | { readonly ok: true; readonly plan: SeededFracturePlan }
  | { readonly ok: false; readonly code: string; readonly path: string; readonly reason: string }

/* ------------------------------------------------------------------ */
/* Small helpers.                                                      */
/* ------------------------------------------------------------------ */

type V2 = { x: number; y: number }

const sub = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z })
const add = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z })
const scaleV = (a: Vec3, f: number): Vec3 => ({ x: a.x * f, y: a.y * f, z: a.z * f })
const dot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z
const cross = (a: Vec3, b: Vec3): Vec3 => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
})
const length = (a: Vec3): number => Math.hypot(a.x, a.y, a.z)
const normalizeOrNull = (a: Vec3): Vec3 | null => {
  const len = length(a)
  return len > 0 && Number.isFinite(len) ? { x: a.x / len, y: a.y / len, z: a.z / len } : null
}
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)
const ID_PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function cloneJson<T>(value: T): T {
  if (typeof structuredClone === 'function') return structuredClone(value)
  return JSON.parse(JSON.stringify(value)) as T
}

function claimId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) {
    taken.add(base)
    return base
  }
  let suffix = 2
  while (taken.has(`${base}-${suffix}`)) suffix += 1
  const id = `${base}-${suffix}`
  taken.add(id)
  return id
}

function patchExtent(points: readonly Vec3[]): number {
  let extent = 0
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      extent = Math.max(extent, length(sub(points[i], points[j])))
    }
  }
  return extent
}

function bilinear(corners: readonly [Vec3, Vec3, Vec3, Vec3], fu: number, fv: number): Vec3 {
  const [p0, p1, p2, p3] = corners
  const w0 = (1 - fu) * (1 - fv)
  const w1 = fu * (1 - fv)
  const w2 = fu * fv
  const w3 = (1 - fu) * fv
  return {
    x: w0 * p0.x + w1 * p1.x + w2 * p2.x + w3 * p3.x,
    y: w0 * p0.y + w1 * p1.y + w2 * p2.y + w3 * p3.y,
    z: w0 * p0.z + w1 * p1.z + w2 * p2.z + w3 * p3.z,
  }
}

function bilinearUv(corners: readonly [Uv, Uv, Uv, Uv], fu: number, fv: number): Uv {
  const [p0, p1, p2, p3] = corners
  const w0 = (1 - fu) * (1 - fv)
  const w1 = fu * (1 - fv)
  const w2 = fu * fv
  const w3 = (1 - fu) * fv
  return {
    u: w0 * p0.u + w1 * p1.u + w2 * p2.u + w3 * p3.u,
    v: w0 * p0.v + w1 * p1.v + w2 * p2.v + w3 * p3.v,
  }
}

/* ------------------------------------------------------------------ */
/* Spec normalization / validation.                                    */
/* ------------------------------------------------------------------ */

interface ResolvedSpec {
  partId: string
  faceId: string
  idPrefix: string
  depth: number
  seed: number
  band: { v0: number; v1: number }
  bridge: { u0: number; u1: number }
  span: { u0: number; u1: number }
  jaggedLeft: number
  jaggedRight: number
  jitter: number
  debrisCount: number
  debrisClearance: number
  internalsPerMouth: number
  wearCount: number
  wearOffset: number
  wearColors: { edgeWear: Rgba; corrosion: Rgba }
  budget: { maxNewParts: number; maxNewFaces: number; maxNewVertices: number }
  exclusions: IndustrialExclusionMask[]
  /** Normalized spec persisted on the record (JSON-safe). */
  recordSpec: SeededFractureSpec
}

function validateMaskShape(mask: IndustrialExclusionMask, index: number): void {
  const path = `exclusions[${index}]`
  if (!mask || typeof mask !== 'object') fail('invalid-exclusion', path, 'exclusion mask must be an object')
  if (mask.kind === 'uv-window') {
    if (
      !isFiniteNumber(mask.uMin) || !isFiniteNumber(mask.uMax) ||
      !isFiniteNumber(mask.vMin) || !isFiniteNumber(mask.vMax) ||
      mask.uMax < mask.uMin || mask.vMax < mask.vMin
    ) {
      fail('invalid-exclusion', path, 'uv-window requires finite ordered bounds')
    }
    for (const [field, value] of [['clearanceU', mask.clearanceU], ['clearanceV', mask.clearanceV]] as const) {
      if (value !== undefined && (!isFiniteNumber(value) || value < 0)) {
        fail('invalid-exclusion', `${path}.${field}`, `${field} must be finite and >= 0`)
      }
    }
  } else if (mask.kind === 'slot-keys') {
    if (!Array.isArray(mask.slotKeys) || mask.slotKeys.some((k) => typeof k !== 'string' || k.length === 0)) {
      fail('invalid-exclusion', path, 'slot-keys mask requires non-empty string slot keys')
    }
  } else if (mask.kind === 'theta-window') {
    if (!isFiniteNumber(mask.startTheta) || !isFiniteNumber(mask.endTheta) || mask.endTheta < mask.startTheta) {
      fail('invalid-exclusion', path, 'theta-window requires finite ordered bounds')
    }
  } else if (mask.kind === 'station-window') {
    if (!isFiniteNumber(mask.startT) || !isFiniteNumber(mask.endT) || mask.endT < mask.startT) {
      fail('invalid-exclusion', path, 'station-window requires finite ordered bounds')
    }
  } else {
    fail('invalid-exclusion', path, `unknown exclusion mask kind "${String((mask as { kind?: unknown }).kind)}"`)
  }
}

function validateColor(value: unknown, path: string): Rgba {
  if (
    !Array.isArray(value) || value.length !== 4 ||
    value.some((c) => !Number.isSafeInteger(c) || (c as number) < 0 || (c as number) > 255)
  ) {
    fail('invalid-spec', path, `${path} must be an [r,g,b,a] colour with integer channels 0-255`)
  }
  const [r, g, b, a] = value as [number, number, number, number]
  return [r, g, b, a]
}

function resolveSpec(spec: SeededFractureSpec): ResolvedSpec {
  if (!spec || typeof spec !== 'object') fail('invalid-spec', 'spec', 'fracture spec is required')
  if (typeof spec.partId !== 'string' || spec.partId.length === 0) fail('invalid-spec', 'partId', 'partId must be a non-empty string')
  if (typeof spec.faceId !== 'string' || spec.faceId.length === 0) fail('invalid-spec', 'faceId', 'faceId must be a non-empty string')
  if (typeof spec.idPrefix !== 'string' || !ID_PREFIX_PATTERN.test(spec.idPrefix)) {
    fail('invalid-spec', 'idPrefix', 'idPrefix must be a stable id pattern string')
  }
  if (!isFiniteNumber(spec.depth) || spec.depth <= 0) {
    fail('invalid-depth', 'depth', 'depth must be a finite number > 0 (part-local units)')
  }
  if (spec.seed !== undefined && !Number.isSafeInteger(spec.seed)) {
    fail('invalid-spec', 'seed', 'seed must be a safe integer when set')
  }
  const band = spec.band ?? { v0: 0.4, v1: 0.6 }
  if (
    !isFiniteNumber(band.v0) || !isFiniteNumber(band.v1) ||
    band.v0 < 0 || band.v1 > 1 || band.v1 <= band.v0
  ) {
    fail('invalid-band', 'band', 'band requires 0 <= v0 < v1 <= 1')
  }
  const span = spec.span ?? { u0: 0.15, u1: 0.85 }
  if (
    !isFiniteNumber(span.u0) || !isFiniteNumber(span.u1) ||
    span.u0 <= 0 || span.u1 >= 1 || span.u1 <= span.u0
  ) {
    fail('invalid-span', 'span', 'span requires 0 < u0 < u1 < 1 (retained end margins are mandatory)')
  }
  const bridge = spec.bridge ?? { u0: 0.45, u1: 0.55 }
  if (
    !isFiniteNumber(bridge.u0) || !isFiniteNumber(bridge.u1) ||
    bridge.u0 <= span.u0 || bridge.u1 >= span.u1 || bridge.u1 <= bridge.u0
  ) {
    fail('invalid-bridge', 'bridge', 'bridge must sit strictly inside the span (0 < span.u0 < bridge.u0 < bridge.u1 < span.u1 < 1)')
  }
  const jaggedLeft = spec.jaggedSegments?.left ?? 4
  const jaggedRight = spec.jaggedSegments?.right ?? 4
  for (const [field, value] of [['jaggedSegments.left', jaggedLeft], ['jaggedSegments.right', jaggedRight]] as const) {
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SEEDED_FRACTURE_SEGMENTS_PER_SIDE) {
      fail('invalid-segments', field, `${field} must be a safe integer in 1..${MAX_SEEDED_FRACTURE_SEGMENTS_PER_SIDE}`)
    }
  }
  const jitter = spec.jitter ?? 0.25
  if (!isFiniteNumber(jitter) || jitter < 0 || jitter >= 0.5) {
    fail('invalid-jitter', 'jitter', 'jitter must be finite and in [0, 0.5) as a fraction of band height')
  }
  const amp = jitter * (band.v1 - band.v0)
  if (band.v0 - amp <= 0 || band.v1 + amp >= 1) {
    fail('invalid-band', 'band', `jagged chains would leave the face: v0-amp=${band.v0 - amp} and v1+amp=${band.v1 + amp} must stay inside (0, 1)`)
  }
  const debrisCount = spec.debrisCount ?? 6
  if (!Number.isSafeInteger(debrisCount) || debrisCount < 0 || debrisCount > MAX_SEEDED_FRACTURE_NEW_PARTS) {
    fail('invalid-spec', 'debrisCount', `debrisCount must be a safe integer in 0..${MAX_SEEDED_FRACTURE_NEW_PARTS}`)
  }
  const debrisClearance = spec.debrisClearance ?? 0.05
  if (!isFiniteNumber(debrisClearance) || debrisClearance < 0) {
    fail('invalid-spec', 'debrisClearance', 'debrisClearance must be finite and >= 0 (world meters)')
  }
  const internalsPerMouth = spec.internalsPerMouth ?? 1
  if (!Number.isSafeInteger(internalsPerMouth) || internalsPerMouth < 0 || internalsPerMouth > 2) {
    fail('invalid-spec', 'internalsPerMouth', 'internalsPerMouth must be a safe integer in 0..2')
  }
  const wearCount = spec.wearCount ?? 6
  if (!Number.isSafeInteger(wearCount) || wearCount < 0 || wearCount > MAX_SEEDED_FRACTURE_NEW_PARTS) {
    fail('invalid-spec', 'wearCount', `wearCount must be a safe integer in 0..${MAX_SEEDED_FRACTURE_NEW_PARTS}`)
  }
  const wearOffset = spec.wearOffset ?? 0.004
  if (!isFiniteNumber(wearOffset) || wearOffset < 0) {
    fail('invalid-spec', 'wearOffset', 'wearOffset must be finite and >= 0 (world meters)')
  }
  const wearColors = {
    edgeWear: spec.wearColors?.edgeWear !== undefined ? validateColor(spec.wearColors.edgeWear, 'wearColors.edgeWear') : [...DEFAULT_EDGE_WEAR_COLOR] as Rgba,
    corrosion: spec.wearColors?.corrosion !== undefined ? validateColor(spec.wearColors.corrosion, 'wearColors.corrosion') : [...DEFAULT_CORROSION_COLOR] as Rgba,
  }
  const budgetInput = spec.budget ?? {}
  const budget = {
    maxNewParts: budgetInput.maxNewParts ?? 256,
    maxNewFaces: budgetInput.maxNewFaces ?? 4096,
    maxNewVertices: budgetInput.maxNewVertices ?? 16384,
  }
  for (const [field, value, cap] of [
    ['budget.maxNewParts', budget.maxNewParts, MAX_SEEDED_FRACTURE_NEW_PARTS],
    ['budget.maxNewFaces', budget.maxNewFaces, MAX_SEEDED_FRACTURE_NEW_FACES],
    ['budget.maxNewVertices', budget.maxNewVertices, MAX_SEEDED_FRACTURE_NEW_VERTICES],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1 || value > cap) {
      fail('invalid-budget', field, `${field} must be a safe integer in 1..${cap}`)
    }
  }
  const exclusions = cloneJson(spec.exclusions ?? []) as IndustrialExclusionMask[]
  if (exclusions.length > MAX_SEEDED_FRACTURE_EXCLUSIONS) {
    fail('invalid-exclusion', 'exclusions', `at most ${MAX_SEEDED_FRACTURE_EXCLUSIONS} exclusion masks; got ${exclusions.length}`)
  }
  exclusions.forEach(validateMaskShape)
  const seed = (spec.seed ?? 0) >>> 0
  const recordSpec: SeededFractureSpec = cloneJson({
    ...spec,
    seed,
    band: { ...band },
    bridge: { ...bridge },
    span: { ...span },
    jaggedSegments: { left: jaggedLeft, right: jaggedRight },
    jitter,
    debrisCount,
    debrisClearance,
    internalsPerMouth,
    wearCount,
    wearOffset,
    wearColors: { edgeWear: [...wearColors.edgeWear], corrosion: [...wearColors.corrosion] },
    budget: { ...budget },
    exclusions: cloneJson(exclusions),
  })
  return {
    partId: spec.partId,
    faceId: spec.faceId,
    idPrefix: spec.idPrefix,
    depth: spec.depth,
    seed,
    band: { ...band },
    bridge: { ...bridge },
    span: { ...span },
    jaggedLeft,
    jaggedRight,
    jitter,
    debrisCount,
    debrisClearance,
    internalsPerMouth,
    wearCount,
    wearOffset,
    wearColors,
    budget,
    exclusions,
    recordSpec,
  }
}

/* ------------------------------------------------------------------ */
/* Support validation (G5 contract, quad-narrowed).                    */
/* ------------------------------------------------------------------ */

interface QuadSupport {
  part: PartRecord
  face: Face
  corners: [Vec3, Vec3, Vec3, Vec3]
  normal: Vec3
  extent: number
  uvCorners: [Uv, Uv, Uv, Uv] | null
}

function requirePart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((c) => c.id === partId)
  if (part === undefined) fail('unknown-part', 'partId', `unknown part "${partId}"`)
  return part!
}

function resolveSupport(
  document: ProjectDocument,
  resolved: ResolvedSpec,
  options: SeededFractureOptions,
): QuadSupport {
  const part = requirePart(document, resolved.partId)
  const face = part.mesh.faces.find((f) => f.id === resolved.faceId)
  if (face === undefined) {
    fail('unknown-face', 'faceId', `unknown face "${resolved.faceId}" on part "${part.id}"`)
  }
  const locked = new Set<string>(options.lockedPartIds ?? [])
  const hidden = new Set<string>(options.hiddenPartIds ?? [])
  if (options.viewState !== undefined) {
    for (const id of options.viewState.lockedPartIds) locked.add(id)
    for (const id of options.viewState.hiddenPartIds) hidden.add(id)
  }
  const extrasLocked = (part.extras as { locked?: unknown } | undefined)?.locked === true
  if (extrasLocked || locked.has(part.id) || (options.viewState !== undefined && isPartLocked(part.id, options.viewState))) {
    fail('locked-part', 'partId', `part "${part.id}" is locked; seeded fractures reject locked parts before mutation`)
  }
  if (hidden.has(part.id) || (options.viewState !== undefined && isPartHidden(part.id, options.viewState))) {
    fail('hidden-part', 'partId', `part "${part.id}" is hidden; show it before fracturing`)
  }
  if ((document.skins ?? []).some((skin) => skin.partId === part.id)) {
    fail('skinned-part', 'partId', `part "${part.id}" is skinned; a fracture would lose skin rows, so it rejects before mutation`)
  }
  if (face!.vertexIds.length !== 4) {
    fail('unsupported-patch', 'faceId', `face "${face!.id}" has ${face!.vertexIds.length} corners; seeded fractures support planar convex quad hull faces only`)
  }
  if (new Set(face!.vertexIds).size !== 4) {
    fail('degenerate-face', 'faceId', `face "${face!.id}" repeats a corner vertex`)
  }
  const positions = new Map(part.mesh.vertices.map((v) => [v.id, v.position]))
  const cornerList = face!.vertexIds.map((id) => {
    const p = positions.get(id)
    if (p === undefined) fail('degenerate-face', 'faceId', `face "${face!.id}" references unknown vertex "${id}"`)
    return p!
  })
  const corners = cornerList as [Vec3, Vec3, Vec3, Vec3]
  const extent = patchExtent(corners)
  if (!(extent > 0) || !Number.isFinite(extent)) {
    fail('degenerate-face', 'faceId', `face "${face!.id}" is degenerate`)
  }
  const areaTol = extent * extent * 1e-12
  const normal = faceNormal(corners, areaTol)
  if (normal === null) fail('degenerate-face', 'faceId', `face "${face!.id}" has no usable normal`)
  const planeTol = extent * 1e-6
  for (const corner of corners) {
    if (Math.abs(dot(sub(corner, corners[0]), normal!)) > planeTol) {
      fail('nonplanar-face', 'faceId', `face "${face!.id}" is not planar; seeded fractures need a planar quad patch`)
    }
  }
  // Strict convexity in the (fu-axis, fv-axis) parameter sense: signed
  // turns of the loop in 3D via successive edge crosses dotted with n.
  let winding = 0
  for (let i = 0; i < 4; i += 1) {
    const a = corners[i]
    const b = corners[(i + 1) % 4]
    const c = corners[(i + 2) % 4]
    const turn = dot(cross(sub(b, a), sub(c, b)), normal!)
    if (i === 0) winding = Math.sign(turn)
    if (winding === 0 || !(winding * turn > areaTol)) {
      fail('concave-face', 'faceId', `face "${face!.id}" is concave or collinear at a corner; seeded fractures need a strictly convex quad`)
    }
  }
  // Closed manifold component (G5 classifyComponent contract).
  const adjacency = buildMeshAdjacency(part.mesh)
  const component = new Set<string>([face!.id])
  const queue = [face!.id]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const edge of adjacency.edges) {
      if (!edge.faceIds.includes(current)) continue
      for (const faceId of edge.faceIds) {
        if (!component.has(faceId)) {
          component.add(faceId)
          queue.push(faceId)
        }
      }
    }
  }
  const incident = adjacency.edges.filter((e) => e.faceIds.some((id) => component.has(id)))
  const manifoldPair = (edge: (typeof incident)[number]): boolean =>
    edge.occurrences.length === 2 &&
    edge.occurrences[0]!.faceId !== edge.occurrences[1]!.faceId &&
    edge.occurrences[0]!.fromVertexId === edge.occurrences[1]!.toVertexId &&
    edge.occurrences[0]!.toVertexId === edge.occurrences[1]!.fromVertexId
  const closed = component.size > 1 && incident.length > 0 && incident.every(manifoldPair)
  if (!closed) {
    fail('unsupported-topology', 'faceId', `face "${face!.id}" is not on a closed consistently-wound component; seeded fractures reject open/non-manifold supports before mutation`)
  }
  // Paint ownership: mapped faces must stay inside their atlas slot.
  let uvCorners: [Uv, Uv, Uv, Uv] | null = null
  if (face!.textureId !== null) {
    const texture = document.textures.find((t) => t.id === face!.textureId)
    if (texture === undefined) {
      fail('unknown-texture', 'faceId', `face "${face!.id}" references unknown texture "${face!.textureId}"`)
    }
    if (texture!.layout?.locked === true) {
      fail('locked-paint-layout', 'faceId', `face "${face!.id}" sits on locked paint layout "${texture!.id}"`)
    }
    if (face!.uvs === null || face!.uvs.length !== 4) {
      fail('crossing-seam', 'faceId', `face "${face!.id}" UV mapping does not match its corners (crossing seam)`)
    }
    const uvs = face!.uvs as [Uv, Uv, Uv, Uv]
    const pageIndex = projectAtlasPageIndex(texture!)
    if (pageIndex !== null) {
      let location: ReturnType<typeof paintSlotLocation>
      try {
        location = paintSlotLocation(face!.slot, texture!.width, texture!.height)
      } catch {
        fail('crossing-seam', 'faceId', `face "${face!.id}" slot ${face!.slot} cannot be located; its UVs cross a seam`)
      }
      if (location!.pageIndex !== pageIndex) {
        fail('crossing-seam', 'faceId', `face "${face!.id}" slot does not belong to atlas page "${texture!.id}" (crossing seam)`)
      }
      const eps = 1e-6
      for (const uv of uvs) {
        const x = uv.u * texture!.width
        const y = uv.v * texture!.height
        if (
          !Number.isFinite(x) || !Number.isFinite(y) ||
          x < location!.x - eps || x > location!.x + PAINT_SLOT_SIZE + eps ||
          y < location!.y - eps || y > location!.y + PAINT_SLOT_SIZE + eps
        ) {
          fail('crossing-seam', 'faceId', `face "${face!.id}" UVs leave their atlas slot; seeded fractures reject patches crossing a UV seam`)
        }
      }
    }
    uvCorners = uvs
  }
  return { part, face: face!, corners, normal: normal!, extent, uvCorners }
}

/* ------------------------------------------------------------------ */
/* Jagged lattice + segment classification (parameter space).          */
/* ------------------------------------------------------------------ */

interface FractureSample {
  fu: number
  /** Chain at fv ~= band.v0 (upstream side). */
  a: V2
  /** Chain at fv ~= band.v1 (downstream side). */
  b: V2
}

interface FractureSegment {
  /** Global sample index of the segment start. */
  index: number
  side: 'left' | 'right'
  excluded: boolean
  exclusionIndex: number
}

interface Lattice {
  samples: FractureSample[]
  /** Sample index at bridge.u0 and at bridge.u1. */
  bridgeStartSample: number
  bridgeEndSample: number
  segments: FractureSegment[]
  runs: { side: 'left' | 'right'; firstSample: number; lastSample: number; segmentIndices: number[] }[]
  toothSegmentIndices: number[]
}

function buildLattice(resolved: ResolvedSpec): Lattice {
  const { span, bridge, band } = resolved
  const fus: number[] = []
  for (let i = 0; i <= resolved.jaggedLeft; i += 1) {
    fus.push(span.u0 + ((bridge.u0 - span.u0) * i) / resolved.jaggedLeft)
  }
  const bridgeStartSample = fus.length - 1
  fus.push(bridge.u1)
  const bridgeEndSample = fus.length - 1
  for (let j = 1; j <= resolved.jaggedRight; j += 1) {
    fus.push(bridge.u1 + ((span.u1 - bridge.u1) * j) / resolved.jaggedRight)
  }
  const amp = resolved.jitter * (band.v1 - band.v0)
  const nextUint32 = createSeededDetailUint32Stream(resolved.seed)
  const unit = (): number => nextUint32() / 4294967295
  const samples: FractureSample[] = fus.map((fu, index) => {
    const interior =
      index !== 0 && index !== fus.length - 1 && index !== bridgeStartSample && index !== bridgeEndSample
    const ja = interior ? (unit() - 0.5) * 2 * amp : 0
    const jb = interior ? (unit() - 0.5) * 2 * amp : 0
    return { fu, a: { x: fu, y: band.v0 + ja }, b: { x: fu, y: band.v1 + jb } }
  })
  const segments: FractureSegment[] = []
  const classify = (index: number, side: 'left' | 'right'): FractureSegment => {
    const midU = (samples[index]!.fu + samples[index + 1]!.fu) / 2
    const midV = (band.v0 + band.v1) / 2
    const slotKey = `seg-${side}-${index}`
    const maskIndex = industrialExclusionIndex(
      { slotKey, u: midU, v: midV },
      resolved.exclusions,
    )
    return { index, side, excluded: maskIndex >= 0, exclusionIndex: maskIndex }
  }
  for (let i = 0; i < bridgeStartSample; i += 1) segments.push(classify(i, 'left'))
  for (let i = bridgeEndSample; i + 1 < fus.length; i += 1) segments.push(classify(i, 'right'))
  // Runs: maximal consecutive non-excluded segments per side.
  const runs: Lattice['runs'] = []
  for (const side of ['left', 'right'] as const) {
    const sideSegments = segments.filter((s) => s.side === side)
    let current: FractureSegment[] = []
    const flush = (): void => {
      if (current.length === 0) return
      runs.push({
        side,
        firstSample: current[0]!.index,
        lastSample: current[current.length - 1]!.index + 1,
        segmentIndices: current.map((s) => s.index),
      })
      current = []
    }
    for (const segment of sideSegments) {
      if (segment.excluded) flush()
      else current.push(segment)
    }
    flush()
  }
  return {
    samples,
    bridgeStartSample,
    bridgeEndSample,
    segments,
    runs,
    toothSegmentIndices: segments.filter((s) => s.excluded).map((s) => s.index),
  }
}

/* ------------------------------------------------------------------ */
/* World-frame helpers (debris / internals / wear placement).          */
/* ------------------------------------------------------------------ */

interface Aabb { min: Vec3; max: Vec3 }

function partWorldAabb(part: PartRecord, document: ProjectDocument): Aabb {
  const matrix = createNodeWorldMatrix(part, document)
  const min: Vec3 = { x: Infinity, y: Infinity, z: Infinity }
  const max: Vec3 = { x: -Infinity, y: -Infinity, z: -Infinity }
  const v = new THREE.Vector3()
  for (const vertex of part.mesh.vertices) {
    v.set(vertex.position.x, vertex.position.y, vertex.position.z).applyMatrix4(matrix)
    min.x = Math.min(min.x, v.x); min.y = Math.min(min.y, v.y); min.z = Math.min(min.z, v.z)
    max.x = Math.max(max.x, v.x); max.y = Math.max(max.y, v.y); max.z = Math.max(max.z, v.z)
  }
  return { min, max }
}

function aabbGap(a: Aabb, b: Aabb): number {
  const dx = Math.max(0, Math.max(a.min.x - b.max.x, b.min.x - a.max.x))
  const dy = Math.max(0, Math.max(a.min.y - b.max.y, b.min.y - a.max.y))
  const dz = Math.max(0, Math.max(a.min.z - b.max.z, b.min.z - a.max.z))
  return Math.hypot(dx, dy, dz)
}

interface ParentFrame {
  inverse: THREE.Matrix4
  inverseQuaternion: THREE.Quaternion
  meanScale: number
}

function parentFrameFor(document: ProjectDocument, parentGroupId: string | null): ParentFrame {
  let parentWorld = new THREE.Matrix4()
  if (parentGroupId !== null) {
    const group: GroupRecord | undefined = document.groups.find((g) => g.id === parentGroupId)
    if (group !== undefined) parentWorld = createNodeWorldMatrix(group, document)
  }
  const inverse = parentWorld.clone().invert()
  const invQuat = new THREE.Quaternion()
  const pos = new THREE.Vector3()
  const scl = new THREE.Vector3()
  parentWorld.clone().decompose(pos, invQuat, scl)
  invQuat.invert()
  const e = parentWorld.elements
  const meanScale =
    (new THREE.Vector3(e[0], e[1], e[2]).length() +
      new THREE.Vector3(e[4], e[5], e[6]).length() +
      new THREE.Vector3(e[8], e[9], e[10]).length()) / 3
  return {
    inverse,
    inverseQuaternion: invQuat,
    meanScale: meanScale > 0 && Number.isFinite(meanScale) ? meanScale : 1,
  }
}

function toParentLocal(frame: ParentFrame, worldPoint: Vec3): Vec3 {
  const v = new THREE.Vector3(worldPoint.x, worldPoint.y, worldPoint.z).applyMatrix4(frame.inverse)
  return { x: v.x, y: v.y, z: v.z }
}

function localQuaternion(frame: ParentFrame, worldQuaternion: THREE.Quaternion): Quaternion {
  const q = frame.inverseQuaternion.clone().multiply(worldQuaternion).normalize()
  return { x: q.x, y: q.y, z: q.z, w: q.w }
}

function scaledSize(worldSize: Vec3, frame: ParentFrame): Vec3 {
  const f = 1 / frame.meanScale
  return { x: worldSize.x * f, y: worldSize.y * f, z: worldSize.z * f }
}

function makePart(input: {
  id: string
  name: string
  kind: 'box' | 'wedge' | 'cylinder'
  parentGroupId: string | null
  worldPosition: Vec3
  worldQuaternion: THREE.Quaternion
  worldSize: Vec3
  baseColor: Rgba
  frame: ParentFrame
  segments?: 8 | 16 | 32
}): PartRecord {
  const transform: Transform = {
    position: toParentLocal(input.frame, input.worldPosition),
    rotation: localQuaternion(input.frame, input.worldQuaternion),
    scale: scaledSize(input.worldSize, input.frame),
    pivot: { x: 0, y: 0, z: 0 },
  }
  return createPrimitivePart({
    id: input.id,
    name: input.name,
    kind: input.kind,
    parentGroupId: input.parentGroupId ?? undefined,
    transform,
    baseColor: input.baseColor,
    segments: input.segments,
  })
}

/* ------------------------------------------------------------------ */
/* Core builder: plan + candidate document in one pure pass.           */
/* ------------------------------------------------------------------ */

interface DerivedFacePlan {
  id: string
  role: 'upstream' | 'downstream' | 'bridge' | 'connector' | 'tooth' | 'floor' | 'wall'
  vertexIds: string[]
  positions: Vec3[]
  uvPoints: V2[] | null
  ids: string[]
  /** Walls only: a point just inside the cavity beside this segment. */
  cavityPoint?: Vec3
}

interface BuildOutcome {
  document: ProjectDocument
  plan: SeededFracturePlan
  record: SeededFractureRecord
  allocations: PaintRegionAllocation[]
}

function buildFracture(
  inputDocument: ProjectDocument,
  spec: SeededFractureSpec,
  options: SeededFractureOptions,
): BuildOutcome {
  const resolved = resolveSpec(spec)
  // Already-fractured guard first (derived ids are claimed from the
  // face id; the source face no longer exists after a fracture).
  const existingFaceIds = new Set(inputDocument.parts.flatMap((p) => p.mesh.faces.map((f) => f.id)))
  const upstreamProbeId = `${resolved.faceId}-fracture-upstream`
  if (existingFaceIds.has(upstreamProbeId)) {
    fail('already-fractured', 'faceId', `face "${resolved.faceId}" already carries a seeded fracture; restore the source (or detach) before re-fracturing`)
  }
  const support = resolveSupport(inputDocument, resolved, options)
  const { part, face, corners, normal, extent, uvCorners } = support

  // Duplicate owned-part ids reject before geometry.
  const existingNodeIds = new Set<string>([
    ...inputDocument.parts.map((p) => p.id),
    ...inputDocument.groups.map((g) => g.id),
  ])
  const ownedPartId = (suffix: string): string => `${resolved.idPrefix}-${suffix}`
  const plannedPartIds: string[] = []
  for (let i = 0; i < resolved.debrisCount; i += 1) plannedPartIds.push(ownedPartId(`debris-${i + 1}`))
  // Internals/wear counts depend on runs; check their id spaces loosely now,
  // exactly again at materialization via the same helper.
  for (const id of plannedPartIds) {
    if (existingNodeIds.has(id)) fail('duplicate-id', 'idPrefix', `part id "${id}" already exists; choose another idPrefix`)
  }

  const lattice = buildLattice(resolved)
  const { samples, runs } = lattice

  // Bridge-conflict reporting: a mask covering the bridge centre loses
  // to the reserved bridge, but is never silent.
  const conflicts: { code: string; message: string }[] = []
  const bridgeCenterMask = industrialExclusionIndex(
    { u: (resolved.bridge.u0 + resolved.bridge.u1) / 2, v: (resolved.band.v0 + resolved.band.v1) / 2 },
    resolved.exclusions,
  )
  if (bridgeCenterMask >= 0) {
    conflicts.push({
      code: 'exclusion-overlaps-bridge',
      message: `exclusion mask ${bridgeCenterMask} covers the reserved bridge; the bridge is retained and the mask is reported, not applied there`,
    })
  }

  // Budget pre-check from lattice counts (before geometry).
  const segmentCount = lattice.segments.length
  const mouthSegmentCount = segmentCount - lattice.toothSegmentIndices.length
  const runSampleSet = new Set<number>()
  for (const run of runs) {
    for (let s = run.firstSample; s <= run.lastSample; s += 1) runSampleSet.add(s)
  }
  const estimatedFaces =
    2 /* upstream/downstream */ +
    2 /* boundary-adjacent neighbour loops gain collinear vertices (same face count, budgeted conservatively) */ +
    1 /* bridge */ +
    2 /* end margins */ +
    lattice.toothSegmentIndices.length +
    runs.length /* floors */ +
    mouthSegmentCount * 2 /* chain walls */ +
    runs.length * 2 /* end walls */
  const estimatedVertices =
    4 /* (0/1, v0/v1) edge points */ +
    samples.length * 2 /* chain A/B */ +
    runSampleSet.size * 2 /* floor chain A/B */
  const estimatedParts =
    resolved.debrisCount +
    runs.length * resolved.internalsPerMouth +
    resolved.wearCount
  if (estimatedParts > resolved.budget.maxNewParts) {
    fail('budget-exceeded', 'budget.maxNewParts', `fracture would create ${estimatedParts} new parts, exceeding the budget of ${resolved.budget.maxNewParts}`)
  }
  if (estimatedFaces > resolved.budget.maxNewFaces) {
    fail('budget-exceeded', 'budget.maxNewFaces', `fracture would create ${estimatedFaces} new faces, exceeding the budget of ${resolved.budget.maxNewFaces}`)
  }
  if (estimatedVertices > resolved.budget.maxNewVertices) {
    fail('budget-exceeded', 'budget.maxNewVertices', `fracture would create ${estimatedVertices} new vertices, exceeding the budget of ${resolved.budget.maxNewVertices}`)
  }

  // Depth clearance against the original mesh (mouth centres).
  const depth = resolved.depth
  for (const run of runs) {
    const midSample = samples[Math.floor((run.firstSample + run.lastSample) / 2)]!
    const centerLocal = bilinear(corners, midSample.fu, (resolved.band.v0 + resolved.band.v1) / 2)
    const hit = raycastApertureSightline(
      inputDocument, part.id, centerLocal, scaleV(normal, -1),
      Math.max(extent * 4, depth * 2), new Set([face.id]),
    )
    if (hit !== null && !(depth < hit.distance)) {
      fail('insufficient-clearance', 'depth', `fracture depth ${depth} reaches the opposing surface of mouth ${run.firstSample} at ${hit.distance}; remaining thickness must stay positive`)
    }
  }

  /* ---------------- mesh construction (part-local) ---------------- */
  const document = cloneJson(inputDocument)
  const docPart = document.parts.find((p) => p.id === part.id)!
  const takenVertexIds = new Set<string>(document.parts.flatMap((p) => p.mesh.vertices.map((v) => v.id)))
  const takenFaceIds = new Set<string>(document.parts.flatMap((p) => p.mesh.faces.map((f) => f.id)))
  const newVertices: { id: string; position: Vec3 }[] = []
  const vertexIdByKey = new Map<string, string>()
  const vertexPositionById = new Map<string, Vec3>(
    docPart.mesh.vertices.map((v) => [v.id, v.position]),
  )
  const claimVertex = (key: string, position: Vec3): string => {
    const existing = vertexIdByKey.get(key)
    if (existing !== undefined) return existing
    const id = claimId(`${face.id}-fracture-${key}`, takenVertexIds)
    vertexIdByKey.set(key, id)
    newVertices.push({ id, position: { ...position } })
    vertexPositionById.set(id, position)
    return id
  }
  const localPoint = (uv: V2): Vec3 => bilinear(corners, uv.x, uv.y)
  const floorPoint = (uv: V2): Vec3 => sub(localPoint(uv), scaleV(normal, depth))

  const A = (i: number): string => claimVertex(`a-${i}`, localPoint(samples[i]!.a))
  const B = (i: number): string => claimVertex(`b-${i}`, localPoint(samples[i]!.b))
  const FA = (i: number): string => claimVertex(`fa-${i}`, floorPoint(samples[i]!.a))
  const FB = (i: number): string => claimVertex(`fb-${i}`, floorPoint(samples[i]!.b))
  const edgePoint = (fu: number, fv: number, key: string): string =>
    claimVertex(key, bilinear(corners, fu, fv))

  const cornerIds = face.vertexIds
  const derived: DerivedFacePlan[] = []
  const addFace = (
    idBase: string,
    role: DerivedFacePlan['role'],
    vertexIds: string[],
    uvPoints: V2[] | null,
    cavityPoint?: Vec3,
  ): DerivedFacePlan => {
    const id = claimId(idBase, takenFaceIds)
    const entry: DerivedFacePlan = {
      id,
      role,
      vertexIds,
      positions: vertexIds.map((vid) => vertexPositionById.get(vid)!),
      uvPoints,
      ids: [id],
      ...(cavityPoint !== undefined ? { cavityPoint } : {}),
    }
    derived.push(entry)
    return entry
  }
  const uvOf = (points: V2[]): V2[] => points.map((p) => ({ ...p }))

  // Edge-boundary vertices at fu=0/1 on the band chain levels.
  const e00 = edgePoint(0, resolved.band.v0, 'edge-0-a')
  const e10 = edgePoint(1, resolved.band.v0, 'edge-1-a')
  const e01 = edgePoint(0, resolved.band.v1, 'edge-0-b')
  const e11 = edgePoint(1, resolved.band.v1, 'edge-1-b')

  // Upstream retained piece (fv below chain A).
  const upstreamUv: V2[] = [
    { x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: resolved.band.v0 },
  ]
  for (let i = samples.length - 1; i >= 0; i -= 1) upstreamUv.push({ ...samples[i]!.a })
  upstreamUv.push({ x: 0, y: resolved.band.v0 })
  const upstreamIds: string[] = [
    cornerIds[0]!, cornerIds[1]!, e10,
    ...samples.map((_, i) => A(i)).reverse(),
    e00,
  ]
  const upstream = addFace(upstreamProbeId, 'upstream', upstreamIds, uvOf(upstreamUv))

  // Downstream retained piece (fv above chain B).
  const downstreamUv: V2[] = []
  for (let i = 0; i < samples.length; i += 1) downstreamUv.push({ ...samples[i]!.b })
  downstreamUv.push(
    { x: 1, y: resolved.band.v1 }, { x: 1, y: 1 }, { x: 0, y: 1 }, { x: 0, y: resolved.band.v1 },
  )
  const downstreamIds: string[] = [
    ...samples.map((_, i) => B(i)),
    e11, cornerIds[2]!, cornerIds[3]!, e01,
  ]
  const downstream = addFace(`${face.id}-fracture-downstream`, 'downstream', downstreamIds, uvOf(downstreamUv))

  // Reserved bridge (retained across the band).
  const bs = lattice.bridgeStartSample
  const be = lattice.bridgeEndSample
  const bridge = addFace(`${face.id}-fracture-bridge`, 'bridge',
    [A(bs), A(be), B(be), B(bs)],
    uvOf([samples[bs]!.a, samples[be]!.a, samples[be]!.b, samples[bs]!.b]))

  // End-margin connectors.
  const marginL = addFace(`${face.id}-fracture-connector-left`, 'connector',
    [e00, A(0), B(0), e01],
    uvOf([{ x: 0, y: resolved.band.v0 }, samples[0]!.a, samples[0]!.b, { x: 0, y: resolved.band.v1 }]))
  const lastSample = samples.length - 1
  const marginR = addFace(`${face.id}-fracture-connector-right`, 'connector',
    [A(lastSample), e10, e11, B(lastSample)],
    uvOf([samples[lastSample]!.a, { x: 1, y: resolved.band.v0 }, { x: 1, y: resolved.band.v1 }, samples[lastSample]!.b]))

  // Exclusion teeth (retained connectors inside the span).
  const toothFaceIds: string[] = []
  for (const segIndex of lattice.toothSegmentIndices) {
    const tooth = addFace(`${face.id}-fracture-tooth-${segIndex}`, 'tooth',
      [A(segIndex), A(segIndex + 1), B(segIndex + 1), B(segIndex)],
      uvOf([samples[segIndex]!.a, samples[segIndex + 1]!.a, samples[segIndex + 1]!.b, samples[segIndex]!.b]))
    toothFaceIds.push(tooth.id)
  }

  // Mouth cavities: floors + chain/end walls.
  const mouthsInternal: {
    run: Lattice['runs'][number]
    floor: DerivedFacePlan
    walls: DerivedFacePlan[]
    centerUv: V2
  }[] = []
  runs.forEach((run, runIndex) => {
    const floorIds: string[] = []
    const floorUv: V2[] = []
    for (let s = run.firstSample; s <= run.lastSample; s += 1) {
      floorIds.push(FA(s))
      floorUv.push({ ...samples[s]!.a })
    }
    for (let s = run.lastSample; s >= run.firstSample; s -= 1) {
      floorIds.push(FB(s))
      floorUv.push({ ...samples[s]!.b })
    }
    const floor = addFace(`${face.id}-fracture-mouth-${runIndex}-floor`, 'floor', floorIds, uvOf(floorUv))
    const walls: DerivedFacePlan[] = []
    const cavityPointAt = (fu: number, fv: number): Vec3 =>
      sub(bilinear(corners, fu, fv), scaleV(normal, depth / 2))
    for (const segIndex of run.segmentIndices) {
      const midFu = (samples[segIndex]!.fu + samples[segIndex + 1]!.fu) / 2
      const midFv = (samples[segIndex]!.a.y + samples[segIndex]!.b.y +
        samples[segIndex + 1]!.a.y + samples[segIndex + 1]!.b.y) / 4
      const cavityPoint = cavityPointAt(midFu, midFv)
      walls.push(addFace(`${face.id}-fracture-mouth-${runIndex}-wall-a-${segIndex}`, 'wall',
        [A(segIndex), A(segIndex + 1), FA(segIndex + 1), FA(segIndex)], null, cavityPoint))
      walls.push(addFace(`${face.id}-fracture-mouth-${runIndex}-wall-b-${segIndex}`, 'wall',
        [B(segIndex + 1), B(segIndex), FB(segIndex), FB(segIndex + 1)], null, cavityPoint))
    }
    const startFu = (samples[run.firstSample]!.fu * 3 + samples[run.firstSample + 1]!.fu) / 4
    walls.push(addFace(`${face.id}-fracture-mouth-${runIndex}-wall-start`, 'wall',
      [B(run.firstSample), A(run.firstSample), FA(run.firstSample), FB(run.firstSample)], null,
      cavityPointAt(startFu, (samples[run.firstSample]!.a.y + samples[run.firstSample]!.b.y) / 2)))
    const endFu = (samples[run.lastSample]!.fu * 3 + samples[run.lastSample - 1]!.fu) / 4
    walls.push(addFace(`${face.id}-fracture-mouth-${runIndex}-wall-end`, 'wall',
      [A(run.lastSample), B(run.lastSample), FB(run.lastSample), FA(run.lastSample)], null,
      cavityPointAt(endFu, (samples[run.lastSample]!.a.y + samples[run.lastSample]!.b.y) / 2)))
    const midFu = (samples[run.firstSample]!.fu + samples[run.lastSample]!.fu) / 2
    mouthsInternal.push({
      run,
      floor,
      walls,
      centerUv: { x: midFu, y: (resolved.band.v0 + resolved.band.v1) / 2 },
    })
  })

  // Build replacement faces for the source part.
  const buildFace = (entry: DerivedFacePlan): Face => {
    const base = {
      id: entry.id,
      vertexIds: entry.vertexIds,
      baseColor: [...face.baseColor] as Rgba,
      materialId: face.materialId,
      emissive: face.emissive,
    }
    if (entry.uvPoints !== null && uvCorners !== null) {
      const mapped: Face = {
        ...base,
        textureId: face.textureId,
        slot: face.slot,
        uvs: entry.uvPoints.map((p) => bilinearUv(uvCorners, p.x, p.y)),
      } as Face
      return mapped
    }
    if (entry.uvPoints !== null && face.textureId !== null && uvCorners === null) {
      fail('invalid-candidate', 'faceId', `retained face "${entry.id}" lost its paint evaluator; refusing to drop paint ownership`)
    }
    return {
      ...base,
      textureId: null,
      slot: null,
      uvs: null,
    } as Face
  }
  const derivedFaces = derived.map(buildFace)
  docPart.mesh = {
    vertices: [...docPart.mesh.vertices, ...newVertices],
    faces: [
      ...docPart.mesh.faces.filter((f) => f.id !== face.id),
      ...derivedFaces,
    ],
  }

  const derivedIdsForPatch = new Set(derivedFaces.map((f) => f.id))
  // The band meets the fu=0 / fu=1 boundary edges of the source face at
  // new vertices (e00/e01/e10/e11). Insert those vertices into the loops
  // of neighbouring faces sharing those edges so the subdivided boundary
  // stays vertex-id manifold (no T-junctions). Neighbour face ids and
  // paint are preserved; inserted UVs interpolate the edge endpoints.
  {
    const [c0, c1, c2, c3] = cornerIds as [string, string, string, string]
    const insertions = new Map<string, string[]>([
      [`${c1}->${c2}`, [e10, e11]],
      [`${c2}->${c1}`, [e11, e10]],
      [`${c0}->${c3}`, [e00, e01]],
      [`${c3}->${c0}`, [e01, e00]],
    ])
    const fvOfInserted: Record<string, number> = {
      [e00]: resolved.band.v0, [e10]: resolved.band.v0,
      [e01]: resolved.band.v1, [e11]: resolved.band.v1,
    }
    docPart.mesh.faces = docPart.mesh.faces.map((candidate) => {
      if (derivedIdsForPatch.has(candidate.id)) return candidate
      const ids = candidate.vertexIds
      let touched = false
      for (let i = 0; i < ids.length; i += 1) {
        if (insertions.has(`${ids[i]}->${ids[(i + 1) % ids.length]}`)) { touched = true; break }
      }
      if (!touched) return candidate
      const uvByVertex = new Map<string, Uv>()
      if (candidate.uvs !== null) {
        ids.forEach((id, i) => uvByVertex.set(id, candidate.uvs![i]!))
      }
      const newIds: string[] = []
      const newUvs: Uv[] | null = candidate.uvs !== null ? [] : null
      for (let i = 0; i < ids.length; i += 1) {
        const cur = ids[i]!
        const next = ids[(i + 1) % ids.length]!
        newIds.push(cur)
        if (newUvs !== null) newUvs.push(candidate.uvs![i]!)
        const inserted = insertions.get(`${cur}->${next}`)
        if (inserted !== undefined) {
          for (const insertedId of inserted) {
            newIds.push(insertedId)
            if (newUvs !== null) {
              const a = uvByVertex.get(cur)!
              const b = uvByVertex.get(next)!
              const t = fvOfInserted[insertedId]!
              newUvs.push({ u: a.u + (b.u - a.u) * t, v: a.v + (b.v - a.v) * t })
            }
          }
        }
      }
      return { ...candidate, vertexIds: newIds, ...(newUvs !== null ? { uvs: newUvs } : {}) } as Face
    })
  }

  // Allocate fresh atlas slots for wall strips when the source is mapped.
  let allocations: PaintRegionAllocation[] = []
  const wallFaceIds: string[] = []
  for (const mouth of mouthsInternal) for (const wall of mouth.walls) wallFaceIds.push(wall.id)
  if (uvCorners !== null && wallFaceIds.length > 0) {
    try {
      const allocated = allocateUv(document, part.id, wallFaceIds)
      document.parts = allocated.document.parts
      allocations = allocated.allocations
    } catch (error) {
      const message = error instanceof Error ? error.message : 'allocation failed'
      fail('paint-allocation-failed', 'faceId', `fracture wall paint allocation failed: ${message}`)
    }
  }

  /* ---------------- world placement of owned parts ---------------- */
  const parentGroupId = part.parentGroupId
  const frame = parentFrameFor(inputDocument, parentGroupId)
  const sourceWorldMatrix = createNodeWorldMatrix(part, inputDocument)
  const worldCorners = corners.map((c) => {
    const v = new THREE.Vector3(c.x, c.y, c.z).applyMatrix4(sourceWorldMatrix)
    return { x: v.x, y: v.y, z: v.z }
  }) as [Vec3, Vec3, Vec3, Vec3]
  const worldNormalRaw = faceNormal(worldCorners, patchExtent(worldCorners) ** 2 * 1e-12)
  if (worldNormalRaw === null) fail('invalid-candidate', 'faceId', 'world face normal is degenerate')
  const worldNormal = worldNormalRaw!
  const worldExtent = patchExtent(worldCorners)
  const worldPoint = (fu: number, fv: number): Vec3 => bilinear(worldCorners, fu, fv)
  const worldU = normalizeOrNull(sub(worldCorners[1], worldCorners[0])) ?? { x: 1, y: 0, z: 0 }

  // Continue the seeded stream after lattice jitter draws.
  const stream = createSeededDetailUint32Stream(resolved.seed)
  const nextUnit = (): number => stream() / 4294967295
  const latticeDraws = samples.filter((_, i) =>
    i !== 0 && i !== samples.length - 1 && i !== bs && i !== be,
  ).length * 2
  for (let i = 0; i < latticeDraws; i += 1) nextUnit()

  const newParts: PartRecord[] = []

  // Exposed service internals (reserved before debris).
  const internalEvidence: SeededFractureInternalEvidence[] = []
  const internalPartIds: string[] = []
  mouthsInternal.forEach((mouth, runIndex) => {
    const runWidthWorld = length(sub(
      worldPoint(samples[mouth.run.lastSample]!.fu, mouth.centerUv.y),
      worldPoint(samples[mouth.run.firstSample]!.fu, mouth.centerUv.y),
    ))
    const bandHeightWorld = length(sub(
      worldPoint(mouth.centerUv.x, resolved.band.v1),
      worldPoint(mouth.centerUv.x, resolved.band.v0),
    ))
    const radius = Math.max(Math.min(depth * 0.16 * (worldExtent / Math.max(extent, 1e-12)), bandHeightWorld * 0.16), 1e-6)
    for (let k = 0; k < resolved.internalsPerMouth; k += 1) {
      const id = ownedPartId(`internal-r${runIndex}-${k + 1}`)
      if (existingNodeIds.has(id) || newParts.some((p) => p.id === id)) {
        fail('duplicate-id', 'idPrefix', `part id "${id}" already exists; choose another idPrefix`)
      }
      const fvOffset = resolved.internalsPerMouth === 1 ? 0 : (k === 0 ? -0.18 : 0.18) * (resolved.band.v1 - resolved.band.v0)
      const fv = mouth.centerUv.y + fvOffset
      const depthAlongNormal = depth * (0.45 + 0.15 * k) * (worldExtent / Math.max(extent, 1e-12))
      const centerWorld = sub(worldPoint(mouth.centerUv.x, fv), scaleV(worldNormal, depthAlongNormal))
      const qWorld = new THREE.Quaternion().setFromUnitVectors(
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(worldU.x, worldU.y, worldU.z).normalize(),
      )
      const partRecord = makePart({
        id,
        name: `Fracture service ${k === 0 ? 'pipe' : 'cable'} r${runIndex + 1}`,
        kind: k === 0 ? 'cylinder' : 'box',
        parentGroupId,
        worldPosition: centerWorld,
        worldQuaternion: qWorld,
        worldSize: k === 0
          ? { x: radius * 2, y: runWidthWorld * 0.8, z: radius * 2 }
          : { x: radius * 1.6, y: runWidthWorld * 0.8, z: radius * 1.6 },
        baseColor: k === 0 ? INTERNAL_PIPE_COLOR : INTERNAL_CABLE_COLOR,
        frame,
        segments: k === 0 ? 8 : undefined,
      })
      newParts.push(partRecord)
      internalPartIds.push(id)
      internalEvidence.push({
        partId: id,
        mouthRunIndex: runIndex,
        centerUv: { u: mouth.centerUv.x, v: fv },
        depthAlongNormal,
        visibleThroughMouth:
          mouth.centerUv.x >= samples[mouth.run.firstSample]!.fu &&
          mouth.centerUv.x <= samples[mouth.run.lastSample]!.fu,
      })
    }
  })

  // Working document for clearance checks (source fractured, internals in).
  document.parts = [...document.parts, ...newParts]
  // Source + pre-existing parts + internals are debris obstacles.
  // Internals sit inside the source AABB, so the source box dominates;
  // they are still listed explicitly for completeness.
  const obstacleBoxes: { id: string; box: Aabb }[] = document.parts.map((p) => ({
    id: p.id,
    box: partWorldAabb(p, document),
  }))

  // Seeded debris with validated clearance.
  const debrisEvidence: SeededFractureDebrisEvidence[] = []
  const debrisPartIds: string[] = []
  let debrisExcludedAttempts = 0
  for (let shard = 0; shard < resolved.debrisCount; shard += 1) {
    const id = ownedPartId(`debris-${shard + 1}`)
    let placed: { part: PartRecord; minGap: number; center: Vec3 } | null = null
    for (let attempt = 0; attempt < MAX_SEEDED_FRACTURE_DEBRIS_ATTEMPTS_PER_SHARD; attempt += 1) {
      const fu = nextUnit()
      const fvMin = Math.max(0.02, resolved.band.v0 - 0.25)
      const fvMax = Math.min(0.98, resolved.band.v1 + 0.25)
      const fv = fvMin + nextUnit() * (fvMax - fvMin)
      const normalOffset = worldExtent * (0.12 + 0.7 * nextUnit())
      const sx = worldExtent * (0.03 + 0.05 * nextUnit())
      const sy = worldExtent * (0.015 + 0.03 * nextUnit())
      const sz = worldExtent * (0.03 + 0.05 * nextUnit())
      const axisRaw = new THREE.Vector3(nextUnit() - 0.5, nextUnit() - 0.5, nextUnit() - 0.5)
      if (axisRaw.lengthSq() < 1e-9) continue
      axisRaw.normalize()
      const angle = nextUnit() * Math.PI * 2
      const qWorld = new THREE.Quaternion().setFromAxisAngle(axisRaw, angle)
      if (industrialExclusionIndex({ slotKey: `debris-${shard}`, u: fu, v: fv }, resolved.exclusions) >= 0) {
        debrisExcludedAttempts += 1
        continue
      }
      const center = add(worldPoint(fu, fv), scaleV(worldNormal, normalOffset))
      const candidate = makePart({
        id,
        name: `Fracture debris ${shard + 1}`,
        kind: shard % 2 === 0 ? 'wedge' : 'box',
        parentGroupId,
        worldPosition: center,
        worldQuaternion: qWorld,
        worldSize: { x: sx, y: sy, z: sz },
        baseColor: face.baseColor,
        frame,
      })
      const candidateBox = partWorldAabb(candidate, { ...document, parts: [...document.parts, candidate] })
      let minGap = Number.POSITIVE_INFINITY
      for (const obstacle of [...obstacleBoxes, ...document.parts.filter((p) => debrisPartIds.includes(p.id)).map((p) => ({ id: p.id, box: partWorldAabb(p, document) }))]) {
        minGap = Math.min(minGap, aabbGap(candidateBox, obstacle.box))
      }
      if (!(minGap >= resolved.debrisClearance)) continue
      placed = { part: candidate, minGap, center }
      break
    }
    if (placed === null) {
      fail(
        'debris-placement-failed', 'debrisCount',
        `could not place debris shard ${shard + 1} with clearance ${resolved.debrisClearance} within ${MAX_SEEDED_FRACTURE_DEBRIS_ATTEMPTS_PER_SHARD} attempts (${debrisExcludedAttempts} excluded); lower the count/clearance or shrink the exclusion masks`,
      )
    }
    newParts.push(placed.part)
    document.parts = [...document.parts, placed.part]
    debrisPartIds.push(id)
    debrisEvidence.push({ partId: id, centerWorld: { ...placed.center }, minGap: placed.minGap })
  }

  // Edge-wear / corrosion layer (independent, removable).
  const wearPartIds: string[] = []
  let wearExcludedAttempts = 0
  const wearBoxes: Aabb[] = []
  for (let w = 0; w < resolved.wearCount; w += 1) {
    const id = ownedPartId(`wear-${w + 1}`)
    if (existingNodeIds.has(id) || newParts.some((p) => p.id === id)) {
      fail('duplicate-id', 'idPrefix', `part id "${id}" already exists; choose another idPrefix`)
    }
    let placedWear: PartRecord | null = null
    for (let attempt = 0; attempt < MAX_SEEDED_FRACTURE_WEAR_ATTEMPTS_PER_PATCH; attempt += 1) {
      const fu = 0.03 + 0.94 * nextUnit()
      const downstreamSide = nextUnit() < 0.5
      const lo = downstreamSide ? resolved.band.v1 + 0.03 : 0.03
      const hi = downstreamSide ? 0.97 : resolved.band.v0 - 0.03
      if (hi <= lo) continue
      const fv = lo + nextUnit() * (hi - lo)
      const kindDraw = nextUnit()
      const width = worldExtent * (0.04 + 0.08 * nextUnit())
      const height = worldExtent * (0.03 + 0.06 * nextUnit())
      if (industrialExclusionIndex({ slotKey: `wear-${w}`, u: fu, v: fv }, resolved.exclusions) >= 0) {
        wearExcludedAttempts += 1
        continue
      }
      const thickness = Math.max(resolved.wearOffset * 2, worldExtent * 0.004)
      const center = add(
        worldPoint(fu, fv),
        scaleV(worldNormal, resolved.wearOffset + thickness / 2),
      )
      const xAxis = new THREE.Vector3(worldU.x, worldU.y, worldU.z).normalize()
      const zAxis = new THREE.Vector3().crossVectors(
        new THREE.Vector3(worldNormal.x, worldNormal.y, worldNormal.z), xAxis,
      ).normalize()
      const yAxis = new THREE.Vector3().crossVectors(zAxis, xAxis).normalize()
      const basis = new THREE.Matrix4().makeBasis(xAxis, yAxis, zAxis)
      const qWorld = new THREE.Quaternion().setFromRotationMatrix(basis)
      const candidate = makePart({
        id,
        name: kindDraw < 0.5 ? `Fracture edge wear ${w + 1}` : `Fracture corrosion ${w + 1}`,
        kind: 'box',
        parentGroupId,
        worldPosition: center,
        worldQuaternion: qWorld,
        worldSize: { x: width, y: thickness, z: height },
        baseColor: kindDraw < 0.5 ? resolved.wearColors.edgeWear : resolved.wearColors.corrosion,
        frame,
      })
      const candidateBox = partWorldAabb(candidate, { ...document, parts: [...document.parts, candidate] })
      if (wearBoxes.some((box) => aabbGap(candidateBox, box) <= 0)) continue
      // Wear plates must also stay clear of already-placed debris boxes.
      const debrisBoxes = document.parts
        .filter((p) => debrisPartIds.includes(p.id))
        .map((p) => partWorldAabb(p, document))
      if (debrisBoxes.some((box) => aabbGap(candidateBox, box) <= 0)) continue
      wearBoxes.push(candidateBox)
      placedWear = candidate
      break
    }
    if (placedWear !== null) {
      newParts.push(placedWear)
      document.parts = [...document.parts, placedWear]
      wearPartIds.push(id)
    }
  }

  /* ---------------- candidate validation ---------------- */
  try {
    assertValidProjectDocument(document)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'invalid candidate document'
    fail('invalid-candidate', 'document', `fracture candidate is not a valid project document: ${message}`)
  }
  validateFractureCandidate(document, docPart.id, derived, normal, extent)

  // Sightline evidence on the candidate.
  const mouthEvidence: SeededFractureMouthEvidence[] = mouthsInternal.map((mouth, runIndex) => {
    const surfacePoint = localPoint(mouth.centerUv)
    const offset = extent * 1e-4
    const origin = add(surfacePoint, scaleV(normal, offset))
    const hit = raycastApertureSightline(document, docPart.id, origin, scaleV(normal, -1), depth * 2 + extent)
    const measured = hit !== null ? hit.distance - offset : null
    return {
      runIndex,
      segmentRange: [mouth.run.firstSample, mouth.run.lastSample] as readonly [number, number],
      centerUv: { u: mouth.centerUv.x, v: mouth.centerUv.y },
      floorFaceId: mouth.floor.id,
      wallFaceIds: mouth.walls.map((w) => w.id),
      sightline: {
        clear: hit !== null && hit.faceId === mouth.floor.id && measured !== null && Math.abs(measured - depth) <= extent * 1e-6,
        hitFaceId: hit?.faceId ?? null,
        measuredDepth: measured,
      },
    }
  })
  const bridgeCenterLocal = bilinear(corners, (resolved.bridge.u0 + resolved.bridge.u1) / 2, (resolved.band.v0 + resolved.band.v1) / 2)
  const bridgeOrigin = add(bridgeCenterLocal, scaleV(normal, extent * 1e-4))
  const bridgeHit = raycastApertureSightline(document, docPart.id, bridgeOrigin, scaleV(normal, -1), depth * 2 + extent)
  const bridgeSightline = {
    hitFaceId: bridgeHit?.faceId ?? null,
    distance: bridgeHit !== null ? bridgeHit.distance - extent * 1e-4 : null,
  }
  for (const evidence of mouthEvidence) {
    if (!evidence.sightline.clear) {
      fail('invalid-candidate', 'depth', `mouth ${evidence.runIndex} sightline does not reach its floor at the declared depth (hit ${evidence.sightline.hitFaceId ?? 'none'} at ${evidence.sightline.measuredDepth ?? 'none'})`)
    }
  }
  if (bridgeSightline.hitFaceId !== bridge.id) {
    fail('invalid-candidate', 'bridge', `bridge sightline hits "${bridgeSightline.hitFaceId ?? 'none'}", expected the retained bridge "${bridge.id}"`)
  }

  // Totals (post-build truth vs the pre-build estimate).
  const totals = {
    newParts: newParts.length,
    newFaces: derived.length,
    newVertices: newVertices.length,
  }
  if (totals.newParts > resolved.budget.maxNewParts || totals.newFaces > resolved.budget.maxNewFaces || totals.newVertices > resolved.budget.maxNewVertices) {
    fail('budget-exceeded', 'budget', `fracture built ${totals.newParts} parts / ${totals.newFaces} faces / ${totals.newVertices} vertices, exceeding the budget`)
  }

  const plan: SeededFracturePlan = {
    partId: resolved.partId,
    faceId: resolved.faceId,
    seed: resolved.seed,
    depth,
    band: { ...resolved.band },
    bridge: { ...resolved.bridge, faceId: bridge.id },
    upstreamFaceId: upstream.id,
    downstreamFaceId: downstream.id,
    connectorFaceIds: [marginL.id, marginR.id],
    toothFaceIds: [...toothFaceIds],
    mouths: mouthEvidence,
    debris: debrisEvidence,
    internals: internalEvidence,
    wear: {
      requested: resolved.wearCount,
      placed: wearPartIds.length,
      partIds: [...wearPartIds],
      excludedAttempts: wearExcludedAttempts,
    },
    bridgeSightline,
    conflicts,
    totals,
    parts: cloneJson(newParts),
  }

  const owned: SeededFractureOwned = {
    derivedFaceIds: derived.map((d) => d.id),
    bridgeFaceId: bridge.id,
    upstreamFaceId: upstream.id,
    downstreamFaceId: downstream.id,
    connectorFaceIds: [marginL.id, marginR.id],
    toothFaceIds: [...toothFaceIds],
    floorFaceIds: mouthsInternal.map((m) => m.floor.id),
    wallFaceIds,
    debrisPartIds: [...debrisPartIds],
    internalPartIds: [...internalPartIds],
    wearPartIds: [...wearPartIds],
  }
  const signature = seededFractureSignature({
    spec: resolved.recordSpec,
    exclusions: resolved.exclusions,
    owned,
    mouthSegmentRanges: runs.map((r) => [r.firstSample, r.lastSample] as [number, number]),
    toothSegmentIndices: [...lattice.toothSegmentIndices],
  })
  const record: SeededFractureRecord = {
    kind: SEEDED_FRACTURE_KIND,
    version: SEEDED_FRACTURE_VERSION,
    id: resolved.idPrefix,
    seed: resolved.seed,
    supportPartId: resolved.partId,
    supportFaceId: resolved.faceId,
    spec: resolved.recordSpec,
    exclusions: cloneJson(resolved.exclusions),
    owned,
    mouthSegmentRanges: runs.map((r) => [r.firstSample, r.lastSample]),
    toothSegmentIndices: [...lattice.toothSegmentIndices],
    signature,
  }
  return { document, plan, record, allocations }
}

function validateFractureCandidate(
  document: ProjectDocument,
  partId: string,
  derived: DerivedFacePlan[],
  normal: Vec3,
  extent: number,
): void {
  const part = document.parts.find((p) => p.id === partId)!
  const positions = new Map(part.mesh.vertices.map((v) => [v.id, v.position]))
  const byId = new Map(part.mesh.faces.map((f) => [f.id, f]))
  for (const entry of derived) {
    const face = byId.get(entry.id)
    if (face === undefined) fail('invalid-candidate', 'faceId', `candidate lost derived face "${entry.id}"`)
    const faceCorners = face!.vertexIds.map((id) => positions.get(id)!)
    const faceNormalVec = faceNormal(faceCorners, extent * extent * 1e-12)
    if (faceNormalVec === null) fail('invalid-candidate', 'faceId', `candidate face "${entry.id}" is degenerate`)
    if (entry.role === 'upstream' || entry.role === 'downstream' || entry.role === 'bridge' ||
        entry.role === 'connector' || entry.role === 'tooth' || entry.role === 'floor') {
      if (dot(faceNormalVec!, normal) <= 0) {
        fail('invalid-candidate', 'faceId', `candidate face "${entry.id}" (${entry.role}) winds against the support normal`)
      }
    } else {
      // Wall: normal must point toward the cavity beside this segment
      // (a near-segment cavity point, robust for steep jagged segments).
      const mid = faceCorners.reduce<Vec3>(
        (s, c) => ({ x: s.x + c.x / faceCorners.length, y: s.y + c.y / faceCorners.length, z: s.z + c.z / faceCorners.length }),
        { x: 0, y: 0, z: 0 },
      )
      if (entry.cavityPoint === undefined) {
        fail('invalid-candidate', 'faceId', `wall "${entry.id}" has no cavity witness`)
      }
      if (dot(faceNormalVec!, sub(entry.cavityPoint!, mid)) <= 0) {
        fail('invalid-candidate', 'faceId', `candidate wall "${entry.id}" winds away from its cavity`)
      }
    }
  }
  // Closed manifold incidence over the derived component.
  const adjacency = buildMeshAdjacency(part.mesh)
  const derivedIds = new Set(derived.map((d) => d.id))
  for (const edge of adjacency.edges) {
    if (!edge.faceIds.some((id) => derivedIds.has(id))) continue
    const [a, b] = [edge.occurrences[0], edge.occurrences[1]]
    if (
      edge.occurrences.length !== 2 || a === undefined || b === undefined ||
      a.faceId === b.faceId || a.fromVertexId !== b.toVertexId || a.toVertexId !== b.fromVertexId
    ) {
      fail('invalid-candidate', 'faceId', `candidate edge ${edge.vertexIds.join('-')} is not walked twice oppositely (boundary or non-manifold)`)
    }
  }
}

/* ------------------------------------------------------------------ */
/* Signature / record validation.                                      */
/* ------------------------------------------------------------------ */

export function seededFractureSignature(input: {
  spec: SeededFractureSpec
  exclusions: readonly IndustrialExclusionMask[]
  owned: SeededFractureOwned
  mouthSegmentRanges: readonly (readonly [number, number])[]
  toothSegmentIndices: readonly number[]
}): string {
  const canonical = JSON.stringify({
    v: SEEDED_FRACTURE_VERSION,
    partId: input.spec.partId,
    faceId: input.spec.faceId,
    idPrefix: input.spec.idPrefix,
    seed: (input.spec.seed ?? 0) >>> 0,
    depth: input.spec.depth,
    band: input.spec.band ?? null,
    bridge: input.spec.bridge ?? null,
    span: input.spec.span ?? null,
    jaggedSegments: input.spec.jaggedSegments ?? null,
    jitter: input.spec.jitter ?? null,
    debrisCount: input.spec.debrisCount ?? null,
    debrisClearance: input.spec.debrisClearance ?? null,
    internalsPerMouth: input.spec.internalsPerMouth ?? null,
    wearCount: input.spec.wearCount ?? null,
    wearOffset: input.spec.wearOffset ?? null,
    wearColors: input.spec.wearColors ?? null,
    budget: input.spec.budget ?? null,
    exclusions: input.exclusions,
    // ALL owned id lists/face ids are bound: tampering with any owned
    // part id (e.g. pointing wearPartIds at the support part) changes
    // the signature and rejects in the validator.
    owned: {
      derivedFaceIds: input.owned.derivedFaceIds,
      bridgeFaceId: input.owned.bridgeFaceId,
      upstreamFaceId: input.owned.upstreamFaceId,
      downstreamFaceId: input.owned.downstreamFaceId,
      connectorFaceIds: input.owned.connectorFaceIds,
      toothFaceIds: input.owned.toothFaceIds,
      floorFaceIds: input.owned.floorFaceIds,
      wallFaceIds: input.owned.wallFaceIds,
      debrisPartIds: input.owned.debrisPartIds,
      internalPartIds: input.owned.internalPartIds,
      wearPartIds: input.owned.wearPartIds,
    },
    mouthSegmentRanges: input.mouthSegmentRanges,
    toothSegmentIndices: input.toothSegmentIndices,
  })
  return fnv1a64Hex(canonical)
}

export interface SeededFractureRecordIssue {
  code: string
  path: string
  message: string
}

function recordIssue(code: string, path: string, message: string): SeededFractureRecordIssue {
  return { code, path, message }
}

/** Validate one persisted record without throwing; null means usable. */
export function validateSeededFractureRecord(
  record: SeededFractureRecord,
): SeededFractureRecordIssue | null {
  try {
    if (!record || typeof record !== 'object') return recordIssue('invalid-record', 'record', 'record must be an object')
    if (record.kind !== SEEDED_FRACTURE_KIND) return recordIssue('invalid-record', 'kind', `kind must be "${SEEDED_FRACTURE_KIND}"`)
    if (record.version !== SEEDED_FRACTURE_VERSION) return recordIssue('invalid-record', 'version', `version must be ${SEEDED_FRACTURE_VERSION}`)
    if (typeof record.id !== 'string' || record.id.length === 0) return recordIssue('invalid-record', 'id', 'id must be a non-empty string')
    if (typeof record.supportPartId !== 'string' || record.supportPartId.length === 0) return recordIssue('invalid-record', 'supportPartId', 'supportPartId must be a non-empty string')
    if (typeof record.supportFaceId !== 'string' || record.supportFaceId.length === 0) return recordIssue('invalid-record', 'supportFaceId', 'supportFaceId must be a non-empty string')
    const resolvedSpec = resolveSpec(record.spec)
    if (record.spec.partId !== record.supportPartId || record.spec.faceId !== record.supportFaceId) {
      return recordIssue('invalid-record', 'spec', 'spec part/face must match the record support ids')
    }
    const owned = record.owned
    if (!owned || typeof owned !== 'object') return recordIssue('invalid-record', 'owned', 'owned must be a record')
    for (const field of ['derivedFaceIds', 'connectorFaceIds', 'toothFaceIds', 'floorFaceIds', 'wallFaceIds', 'debrisPartIds', 'internalPartIds', 'wearPartIds'] as const) {
      const list = owned[field]
      if (!Array.isArray(list) || list.some((id) => typeof id !== 'string' || id.length === 0)) {
        return recordIssue('invalid-record', `owned.${field}`, `${field} must be an array of non-empty strings`)
      }
      if (new Set(list).size !== list.length) {
        return recordIssue('invalid-record', `owned.${field}`, `${field} must be distinct`)
      }
    }
    for (const field of ['bridgeFaceId', 'upstreamFaceId', 'downstreamFaceId'] as const) {
      if (typeof owned[field] !== 'string' || owned[field].length === 0) {
        return recordIssue('invalid-record', `owned.${field}`, `${field} must be a non-empty string`)
      }
    }
    // Owned part ids must be exactly the ids the spec would generate
    // under its idPrefix (defense in depth beside the signature: a
    // record whose wear/debris/internal lists point at foreign parts
    // such as the support itself is invalid even if re-signed).
    {
      const prefix = resolvedSpec.idPrefix
      const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const expectedDebris = Array.from({ length: resolvedSpec.debrisCount }, (_, i) => `${prefix}-debris-${i + 1}`)
      if (JSON.stringify(owned.debrisPartIds) !== JSON.stringify(expectedDebris)) {
        return recordIssue('invalid-record', 'owned.debrisPartIds', 'debrisPartIds must be the exact ids generated from idPrefix + debrisCount')
      }
      const wearPattern = new RegExp(`^${escapedPrefix}-wear-(\\d+)$`)
      for (const id of owned.wearPartIds) {
        const match = wearPattern.exec(id)
        if (match === null || Number(match[1]) < 1 || Number(match[1]) > resolvedSpec.wearCount) {
          return recordIssue('invalid-record', 'owned.wearPartIds', `wear part id "${id}" is not a generated wear id for this spec`)
        }
      }
      const internalPattern = new RegExp(`^${escapedPrefix}-internal-r\\d+-(\\d+)$`)
      for (const id of owned.internalPartIds) {
        const match = internalPattern.exec(id)
        if (match === null || Number(match[1]) < 1 || Number(match[1]) > resolvedSpec.internalsPerMouth) {
          return recordIssue('invalid-record', 'owned.internalPartIds', `internal part id "${id}" is not a generated internal id for this spec`)
        }
      }
      // Cross-list consistency: bridge/upstream/downstream/connectors/
      // teeth/floors/walls are all part of the derived face set.
      for (const id of [
        owned.bridgeFaceId, owned.upstreamFaceId, owned.downstreamFaceId,
        ...owned.connectorFaceIds, ...owned.toothFaceIds,
        ...owned.floorFaceIds, ...owned.wallFaceIds,
      ]) {
        if (!owned.derivedFaceIds.includes(id)) {
          return recordIssue('invalid-record', 'owned.derivedFaceIds', `derived face "${id}" is missing from derivedFaceIds`)
        }
      }
    }
    if (typeof record.signature !== 'string' || record.signature.length === 0) {
      return recordIssue('invalid-record', 'signature', 'signature must be a non-empty string')
    }
    const expected = seededFractureSignature({
      spec: record.spec,
      exclusions: record.exclusions ?? [],
      owned,
      mouthSegmentRanges: record.mouthSegmentRanges ?? [],
      toothSegmentIndices: record.toothSegmentIndices ?? [],
    })
    if (expected !== record.signature) {
      return recordIssue('invalid-record', 'signature', 'signature does not match spec + owned lattice; the record was edited or built by another version')
    }
    return null
  } catch (error) {
    if (error instanceof SeededFractureError) {
      return { code: error.code, path: error.path, message: error.message }
    }
    return recordIssue('invalid-record', 'record', error instanceof Error ? error.message : 'invalid record')
  }
}

function requireValidRecord(record: SeededFractureRecord): void {
  const found = validateSeededFractureRecord(record)
  if (found !== null) fail('invalid-record', found.path, found.message)
}

/* ------------------------------------------------------------------ */
/* Public API.                                                         */
/* ------------------------------------------------------------------ */

/**
 * Plan a seeded fracture without mutating the document. Throws
 * {@link SeededFractureError} before any candidate is built;
 * {@link probeSeededFracture} is the non-throwing twin.
 */
export function planSeededFracture(
  document: ProjectDocument,
  spec: SeededFractureSpec,
  options: SeededFractureOptions = {},
): SeededFracturePlan {
  return buildFracture(document, spec, options).plan
}

/** Non-throwing preflight twin of {@link planSeededFracture}. */
export function probeSeededFracture(
  document: ProjectDocument,
  spec: SeededFractureSpec,
  options: SeededFractureOptions = {},
): SeededFractureProbe {
  try {
    return { ok: true, plan: planSeededFracture(document, spec, options) }
  } catch (error) {
    if (error instanceof SeededFractureError) {
      return { ok: false, code: error.code, path: error.path, reason: error.message }
    }
    return {
      ok: false,
      code: 'invalid-candidate',
      path: 'spec',
      reason: error instanceof Error ? error.message : 'seeded fracture is not available for this patch',
    }
  }
}

/**
 * Apply a seeded fracture as one immutable document edit. All
 * validation (locks, seams, budgets, clearance, candidate manifold,
 * winding and sightlines) completes before publication, so a
 * rejection leaves the input document untouched.
 */
export function applySeededFracture(
  document: ProjectDocument,
  spec: SeededFractureSpec,
  options: SeededFractureOptions = {},
): SeededFractureResult {
  const built = buildFracture(document, spec, options)
  return {
    document: built.document,
    plan: built.plan,
    record: built.record,
    allocations: built.allocations,
    transaction: {
      kind: 'seeded-fracture',
      undoLabel: `Seeded fracture in ${spec.faceId}`,
      affectedPartId: spec.partId,
      affectedPartIds: [spec.partId, ...built.plan.parts.map((p) => p.id)],
      undoSteps: 1,
    },
  }
}

/** Session-compatible edit for {@link applySeededFracture} (one undo step). */
export function seededFractureEdit(
  spec: SeededFractureSpec,
  options: SeededFractureOptions = {},
): DocumentEdit {
  return (document) => applySeededFracture(document, spec, options).document
}

export interface SeededFractureActionInput {
  session: EditorSession
  spec: SeededFractureSpec
  viewState?: PartViewState
  /** Session revision captured at preview time; stale previews refuse. */
  expectedRevision?: number
}

export interface SeededFractureActionResult {
  applied: boolean
  code: string | null
  status: string
  result: SeededFractureResult | null
}

/**
 * App-level action twin: refuses an active gesture and a stale preview
 * revision, then commits the fracture through the session as exactly
 * one undo step. Rejections never advance revision or history.
 */
export function runSeededFractureAction(
  input: SeededFractureActionInput,
): SeededFractureActionResult {
  const { session, spec } = input
  if (session.isEditing) {
    return { applied: false, code: 'invalid-spec', status: 'Finish the current edit before fracturing', result: null }
  }
  if (input.expectedRevision !== undefined && input.expectedRevision !== session.revision) {
    return { applied: false, code: 'stale-revision', status: 'Fracture preview cancelled · the project changed · reselect the face to fracture again', result: null }
  }
  const options: SeededFractureOptions = input.viewState !== undefined ? { viewState: input.viewState } : {}
  let result: SeededFractureResult
  try {
    result = applySeededFracture(session.document, spec, options)
  } catch (error) {
    if (error instanceof SeededFractureError) {
      return { applied: false, code: error.code, status: error.message, result: null }
    }
    return {
      applied: false,
      code: 'invalid-candidate',
      status: error instanceof Error ? error.message : 'seeded fracture failed',
      result: null,
    }
  }
  const applied = session.apply(() => result.document)
  if (!applied) {
    return { applied: false, code: 'invalid-candidate', status: 'Seeded fracture unchanged', result: null }
  }
  return {
    applied: true,
    code: null,
    status: `Seeded fracture · Cmd/Ctrl+Z to undo`,
    result,
  }
}

/**
 * Regenerate a fracture from its record against a document whose
 * support face is still pristine (e.g. after a support resize on a
 * fresh copy, or a spec/exclusion update). The record is validated
 * first; an already-fractured support rejects atomically. Seed,
 * exclusions, paint ownership and budgets are re-applied; the new
 * record signature is parameter-space stable across support resizes.
 */
export function regenerateSeededFracture(
  document: ProjectDocument,
  record: SeededFractureRecord,
  updates?: { spec?: Partial<SeededFractureSpec>; exclusions?: readonly IndustrialExclusionMask[] },
  options: SeededFractureOptions = {},
): SeededFractureResult {
  requireValidRecord(record)
  const mergedSpec: SeededFractureSpec = {
    ...cloneJson(record.spec),
    ...(updates?.spec ?? {}),
  }
  if (updates?.exclusions !== undefined) mergedSpec.exclusions = cloneJson(updates.exclusions)
  // Note: applySeededFracture derives the record id from idPrefix, so
  // an update that renames the prefix produces a new record identity.
  return applySeededFracture(document, mergedSpec, options)
}

export interface RemoveWearLayerResult {
  document: ProjectDocument
  removedPartIds: string[]
  transaction: { kind: 'seeded-fracture-wear-removal'; undoLabel: string; undoSteps: 1 }
}

/**
 * Remove the independent edge-wear/corrosion layer owned by a record.
 * Source paint and fracture geometry are untouched; the removal is a
 * pure document transform suitable for one session undo step via
 * {@link seededFractureWearRemovalEdit}.
 */
export function removeSeededFractureWearLayer(
  document: ProjectDocument,
  record: SeededFractureRecord,
): RemoveWearLayerResult {
  requireValidRecord(record)
  const wearIds = record.owned.wearPartIds
  const present = new Set(document.parts.map((p) => p.id))
  const missing = wearIds.filter((id) => !present.has(id))
  if (missing.length > 0) {
    fail('wear-layer-absent', 'owned.wearPartIds', `wear layer parts are absent: ${missing.join(', ')}`)
  }
  const next = cloneJson(document)
  next.parts = next.parts.filter((p) => !wearIds.includes(p.id))
  return {
    document: next,
    removedPartIds: [...wearIds],
    transaction: {
      kind: 'seeded-fracture-wear-removal',
      undoLabel: 'Remove fracture wear layer',
      undoSteps: 1,
    },
  }
}

/** Session-compatible edit for {@link removeSeededFractureWearLayer}. */
export function seededFractureWearRemovalEdit(record: SeededFractureRecord): DocumentEdit {
  return (document) => removeSeededFractureWearLayer(document, record).document
}
