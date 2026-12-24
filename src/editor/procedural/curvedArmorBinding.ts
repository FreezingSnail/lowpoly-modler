/**
 * G4 (lowpoly-modler-5pss.5.4): bind curved armor and seam details to
 * editable supports via saved face anchors, signed normal clearance and
 * transported bases.
 *
 * Pure planner beside `conformPart.ts` (extended in G4 with hit point /
 * normal reporting, a signed `normalOffset`, a front-facing gate and a
 * saved anchor-triangle gate). A binding record is ordinary serializable
 * data: support id, a saved face anchor (support face id, fan triangle,
 * ordered vertex ids, barycentric weights, topology + optional position
 * digests), signed clearance in declared support-local units, a pinned
 * per-child offset/twist in transported-basis coordinates, deterministic
 * order/dependencies, and — for cylindrical hosts — continuous unwrapped
 * angle + normalized axial parameters. Reflow resamples the *actual*
 * current faceted surface (fan triangles of the current support
 * snapshot), so resizing or tapering the support moves the armor with
 * it; the child keeps its stable id and its basis-local offset.
 *
 * Coordinate conventions (Modler): support-local space is the host part's
 * mesh space. Cylindrical hosts follow the `cylinderSideFacets`
 * convention in `primitives.ts`: axis +Y, angle `atan2(z - cz, x - cx)`
 * around the stored axis centre `(cx, cz)`. A child's placement basis is
 * X = transported tangent (increasing surface parameter), Y = outward
 * surface normal, Z = X x Y; the child origin is
 * `surfacePoint + tangent*offset.x + normal*(clearance + offset.y) +
 * bitangent*offset.z`, i.e. `clearance` is the signed normal distance in
 * support-local units before any parent transform. World placement
 * transforms that point by the support affine and rotates the basis with
 * the inverse-transpose normal rule, so nonuniform support scale keeps
 * the declared (support-local) clearance consistent; the result is then
 * expressed in the child's parent-local space (position / quaternion /
 * scale) and rejected when that space cannot represent it without shear
 * or mirroring.
 *
 * Atomicity: {@link planCurvedArmorReflow} validates the whole batch —
 * caps, duplicate ids, dependency cycles, anchor topology, painted
 * topology safety, missing/back-facing hits, singular or mirrored
 * transforms — and only then publishes placements. Any rejection throws
 * {@link CurvedArmorError} and no placement is returned, so the caller
 * applies the single returned transaction as one undoable edit.
 * {@link preflightCurvedArmorReflow} runs the identical core and reports
 * the same code/digest without throwing, so preflight and apply agree.
 *
 * This module is deliberately document-free (like `conformPart.ts`): the
 * Modler planner integration — persisting binding records beside the
 * document, building support snapshots from parts, and applying the
 * transaction as one edit batch — lives outside the G4 file ownership
 * and is listed in `evidence/5.4.md`.
 */

import { fnv1a64Hex } from './annularRecipe'
import { triangleNormal } from './conformPart'

/** Version of the serializable binding record written by this module. */
export const CURVED_ARMOR_BINDING_VERSION = 1

/** Most bindings one reflow may plan (output cap, checked before geometry). */
export const MAX_CURVED_ARMOR_BINDINGS_PER_REFLOW = 256

/** Most facets one support snapshot may carry into a reflow. */
export const MAX_CURVED_ARMOR_FACETS_PER_SUPPORT = 4096

/** Most segments one cylinder wrap panel may subdivide into. */
export const MAX_CURVED_ARMOR_WRAP_SEGMENTS = 4096

export interface ArmorVec3 {
  x: number
  y: number
  z: number
}

export type ArmorQuaternion = { x: number; y: number; z: number; w: number }

/** Row-major 3x3 matrix: rows [m0 m1 m2] / [m3 m4 m5] / [m6 m7 m8]. */
export type ArmorMat3 = readonly [
  number, number, number,
  number, number, number,
  number, number, number,
]

/** Affine map `world = linear * local + translation` (meters, Modler axes). */
export interface ArmorAffine {
  linear: ArmorMat3
  translation: ArmorVec3
}

export interface CurvedArmorIssue {
  code: string
  path: string
  message: string
}

/** Typed failure carrying a stable code/path, like `ConformPartError`. */
export class CurvedArmorError extends Error {
  readonly code: string
  readonly path: string
  readonly bindingId?: string

  constructor(found: CurvedArmorIssue, bindingId?: string) {
    super(found.message)
    this.name = 'CurvedArmorError'
    this.code = found.code
    this.path = found.path
    if (bindingId !== undefined) this.bindingId = bindingId
  }
}

function fail(code: string, path: string, message: string, bindingId?: string): never {
  throw new CurvedArmorError({ code, path, message }, bindingId)
}

function issue(code: string, path: string, message: string): CurvedArmorIssue {
  return { code, path, message }
}

const TWO_PI = Math.PI * 2
const BASIS_EPSILON = 1e-12
const PLACEMENT_EPSILON = 1e-7

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isFiniteVec3(value: ArmorVec3 | undefined | null): value is ArmorVec3 {
  return (
    !!value &&
    isFiniteNumber(value.x) &&
    isFiniteNumber(value.y) &&
    isFiniteNumber(value.z)
  )
}

function cloneVec3(value: ArmorVec3): ArmorVec3 {
  return { x: value.x, y: value.y, z: value.z }
}
function addVec3(a: ArmorVec3, b: ArmorVec3): ArmorVec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z }
}
function scaleVec3(a: ArmorVec3, factor: number): ArmorVec3 {
  return { x: a.x * factor, y: a.y * factor, z: a.z * factor }
}
function subVec3(a: ArmorVec3, b: ArmorVec3): ArmorVec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}
function dotVec3(a: ArmorVec3, b: ArmorVec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}
function crossVec3(a: ArmorVec3, b: ArmorVec3): ArmorVec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }
}
function lengthVec3(a: ArmorVec3): number {
  return Math.hypot(a.x, a.y, a.z)
}
function normalizeVec3OrNull(a: ArmorVec3): ArmorVec3 | null {
  const length = lengthVec3(a)
  if (!Number.isFinite(length) || !(length > BASIS_EPSILON)) return null
  return { x: a.x / length, y: a.y / length, z: a.z / length }
}

function round9(value: number): number {
  const rounded = Number(value.toFixed(9))
  return rounded === 0 ? 0 : rounded
}

/* ------------------------------------------------------------------ */
/* Affine / quaternion helpers (exported for planner integration).     */
/* ------------------------------------------------------------------ */

export function affineIdentity(): ArmorAffine {
  return {
    linear: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    translation: { x: 0, y: 0, z: 0 },
  }
}

function mat31(m: ArmorMat3, row: number, col: number): number {
  return m[row * 3 + col]
}

export function matVec3(m: ArmorMat3, v: ArmorVec3): ArmorVec3 {
  return {
    x: m[0] * v.x + m[1] * v.y + m[2] * v.z,
    y: m[3] * v.x + m[4] * v.y + m[5] * v.z,
    z: m[6] * v.x + m[7] * v.y + m[8] * v.z,
  }
}

export function matMul3(a: ArmorMat3, b: ArmorMat3): ArmorMat3 {
  const out: number[] = []
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      let sum = 0
      for (let k = 0; k < 3; k += 1) sum += mat31(a, row, k) * mat31(b, k, col)
      out.push(sum)
    }
  }
  return out as unknown as ArmorMat3
}

export function matTranspose3(m: ArmorMat3): ArmorMat3 {
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]]
}

export function matDeterminant3(m: ArmorMat3): number {
  return (
    m[0] * (m[4] * m[8] - m[5] * m[7]) -
    m[1] * (m[3] * m[8] - m[5] * m[6]) +
    m[2] * (m[3] * m[7] - m[4] * m[6])
  )
}

function matInvert3OrNull(m: ArmorMat3): ArmorMat3 | null {
  const det = matDeterminant3(m)
  if (!Number.isFinite(det) || det === 0) return null
  const [a, b, c, d, e, f, g, h, i] = m
  const inv = 1 / det
  return [
    (e * i - f * h) * inv, (c * h - b * i) * inv, (b * f - c * e) * inv,
    (f * g - d * i) * inv, (a * i - c * g) * inv, (c * d - a * f) * inv,
    (d * h - e * g) * inv, (b * g - a * h) * inv, (a * e - b * d) * inv,
  ]
}

function quaternionToMat3(q: ArmorQuaternion, bindingId?: string): ArmorMat3 {
  const length = Math.hypot(q.x, q.y, q.z, q.w)
  if (!Number.isFinite(length) || !(length > BASIS_EPSILON)) {
    fail('invalid-quaternion', 'rotation', 'rotation quaternion must be finite and non-zero', bindingId)
  }
  const x = q.x / length
  const y = q.y / length
  const z = q.z / length
  const w = q.w / length
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y),
    2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x),
    2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y),
  ]
}

function canonicalQuaternion(q: ArmorQuaternion): ArmorQuaternion {
  return q.w < 0 ? { x: -q.x, y: -q.y, z: -q.z, w: -q.w } : { ...q }
}

function quaternionFromRotationRows(r: ArmorMat3): ArmorQuaternion {
  const r00 = r[0]
  const r11 = r[4]
  const r22 = r[8]
  const trace = r00 + r11 + r22
  let q: ArmorQuaternion
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2
    q = {
      w: 0.25 * s,
      x: (r[7] - r[5]) / s,
      y: (r[2] - r[6]) / s,
      z: (r[3] - r[1]) / s,
    }
  } else if (r00 > r11 && r00 > r22) {
    const s = Math.sqrt(1 + r00 - r11 - r22) * 2
    q = {
      w: (r[7] - r[5]) / s,
      x: 0.25 * s,
      y: (r[1] + r[3]) / s,
      z: (r[2] + r[6]) / s,
    }
  } else if (r11 > r22) {
    const s = Math.sqrt(1 + r11 - r00 - r22) * 2
    q = {
      w: (r[2] - r[6]) / s,
      x: (r[1] + r[3]) / s,
      y: 0.25 * s,
      z: (r[5] + r[7]) / s,
    }
  } else {
    const s = Math.sqrt(1 + r22 - r00 - r11) * 2
    q = {
      w: (r[3] - r[1]) / s,
      x: (r[2] + r[6]) / s,
      y: (r[5] + r[7]) / s,
      z: 0.25 * s,
    }
  }
  const length = Math.hypot(q.x, q.y, q.z, q.w)
  if (!Number.isFinite(length) || !(length > BASIS_EPSILON)) {
    return { x: 0, y: 0, z: 0, w: 1 }
  }
  return canonicalQuaternion({
    x: q.x / length,
    y: q.y / length,
    z: q.z / length,
    w: q.w / length,
  })
}

/** Rotate a vector by a quaternion (normalized defensively). */
export function rotateVectorByQuaternion(q: ArmorQuaternion, v: ArmorVec3): ArmorVec3 {
  return matVec3(quaternionToMat3(q), v)
}

/** Build an affine from position / quaternion rotation / positive-or-signed scale. */
export function affineFromPositionQuaternionScale(
  position: ArmorVec3,
  rotation: ArmorQuaternion,
  scale: ArmorVec3,
): ArmorAffine {
  if (!isFiniteVec3(position) || !isFiniteVec3(scale)) {
    fail('invalid-transform', 'transform', 'position and scale must be finite')
  }
  const r = quaternionToMat3(rotation)
  const linear: number[] = []
  for (let row = 0; row < 3; row += 1) {
    linear.push(r[row * 3] * scale.x, r[row * 3 + 1] * scale.y, r[row * 3 + 2] * scale.z)
  }
  return { linear: linear as unknown as ArmorMat3, translation: cloneVec3(position) }
}

/** Composition `a ∘ b`: apply `b` first, then `a`. */
export function affineCompose(a: ArmorAffine, b: ArmorAffine): ArmorAffine {
  return {
    linear: matMul3(a.linear, b.linear),
    translation: addVec3(matVec3(a.linear, b.translation), a.translation),
  }
}

export function affineInvert(affine: ArmorAffine, bindingId?: string): ArmorAffine {
  const inverseLinear = matInvert3OrNull(affine.linear)
  if (inverseLinear === null) {
    fail('singular-transform', 'transform', 'affine transform is singular and cannot be inverted', bindingId)
  }
  const mapped = matVec3(inverseLinear, affine.translation)
  return {
    linear: inverseLinear,
    translation: { x: -mapped.x, y: -mapped.y, z: -mapped.z },
  }
}

export function transformPoint(affine: ArmorAffine, point: ArmorVec3): ArmorVec3 {
  return addVec3(matVec3(affine.linear, point), affine.translation)
}

export function transformVector(affine: ArmorAffine, vector: ArmorVec3): ArmorVec3 {
  return matVec3(affine.linear, vector)
}

/**
 * Transform a direction that represents a surface normal: inverse
 * transpose of the affine linear part, normalized. This is the rule
 * that keeps normals correct under nonuniform scale.
 */
export function transformNormal(affine: ArmorAffine, normal: ArmorVec3, bindingId?: string): ArmorVec3 {
  const inverse = matInvert3OrNull(affine.linear)
  if (inverse === null) {
    fail('singular-transform', 'transform', 'affine transform is singular; normals cannot be transported', bindingId)
  }
  const mapped = matVec3(matTranspose3(inverse), normal)
  const unit = normalizeVec3OrNull(mapped)
  if (unit === null) {
    fail('degenerate-basis', 'normal', 'transported normal is degenerate', bindingId)
  }
  return unit
}

function validateAffine(affine: ArmorAffine, path: string, bindingId?: string): void {
  const linearOk =
    Array.isArray(affine?.linear) &&
    affine.linear.length === 9 &&
    affine.linear.every((value) => isFiniteNumber(value))
  if (!linearOk || !isFiniteVec3(affine?.translation)) {
    fail('invalid-transform', path, 'affine transform must have 9 finite linear entries and a finite translation', bindingId)
  }
}

/* ------------------------------------------------------------------ */
/* Records: facets, anchors, bindings, placements.                     */
/* ------------------------------------------------------------------ */

/** One support facet in support-local space (positions aligned with vertexIds). */
export interface ArmorSupportFacet {
  faceId: string
  vertexIds: readonly string[]
  positions: readonly ArmorVec3[]
  /** True when the facet carries paint whose topology must stay safe. */
  painted?: boolean
  /**
   * False marks unsafe painted topology (e.g. duplicated corners or a
   * lost manifold edge reported by the planner): reflow rejects
   * atomically instead of resampling it. Defaults to manifold-safe.
   */
  manifoldSafe?: boolean
}

/** Current editable-surface snapshot of one support part. */
export interface ArmorSupportSnapshot {
  supportId: string
  facets: readonly ArmorSupportFacet[]
}

/**
 * Saved face anchor: the fan triangle of one support face the child was
 * bound to. `vertexIds`/`triangleIndex` are the topology witness — a
 * reordered, split or deleted anchor rejects as `anchor-changed` — while
 * corner positions may move when the support is resized or tapered
 * (unless `strictAnchorPositions` is set on the binding, which also
 * pins the captured position digest).
 */
export interface SavedFaceAnchor {
  supportId: string
  faceId: string
  /** Ordered vertex ids of the anchor fan triangle (exactly 3). */
  vertexIds: [string, string, string]
  /** Fan triangle index inside the face (0 = corners 0,1,2). */
  triangleIndex: number
  /** Barycentric weights of the anchor point on that triangle. */
  barycentric: [number, number, number]
  /** Unit outward normal in support-local space at capture time. */
  initialNormal: ArmorVec3
  /** FNV-1a digest of (supportId, faceId, vertexIds): topology witness. */
  topologyDigest: string
  /** FNV-1a digest of the captured corner positions (strict mode). */
  anchorPositionDigest: string
}

/** Cylinder wrap parameters: continuous angle + normalized axial position. */
export interface CylinderArmorParams {
  axis: 'y'
  /** Axis line centre in support-local x/z (the Y axis runs through it). */
  centre: { x: number; z: number }
  /**
   * Unwrapped angle in radians, continuous across the seam: values past
   * +/-PI (e.g. 190 degrees as 3.316 rad, or a seam layout that walks
   * past the wrap) stay unwrapped and resolve against the seam facet.
   */
  theta: number
  /** Normalized axial position in [0, 1] over the support's current Y extent. */
  axialNormalized: number
  /** Optional deterministic seam slot this child belongs to. */
  seamIndex?: number
}

export type CurvedArmorKind = 'face' | 'cylinder'

export interface CurvedArmorBinding {
  version: typeof CURVED_ARMOR_BINDING_VERSION
  id: string
  /** Stable child part id; geometry addressing never renumbers children. */
  childId: string
  supportId: string
  kind: CurvedArmorKind
  anchor: SavedFaceAnchor
  /** Signed normal clearance in support-local units (positive = outward). */
  clearance: number
  /**
   * Pinned manual offset in transported-basis coordinates:
   * x along tangent, y along normal (in addition to clearance),
   * z along bitangent. Captured manual edits live here so reflow
   * preserves them relative to the moving surface.
   */
  offset: ArmorVec3
  /** Pinned manual twist about the surface normal, in degrees. */
  twistDegrees: number
  /** Positive child scale applied to the transported basis columns. */
  childScale: ArmorVec3
  /** Unit support-local tangent at capture time (transport reference). */
  initialTangent: ArmorVec3
  /** Cylinder parameters; required exactly when kind is 'cylinder'. */
  cylinder?: CylinderArmorParams
  /** Deterministic ordering key (dependency ties break by it, then input order). */
  order: number
  /** Explicit binding dependencies, in addition to support-by-child edges. */
  dependsOnBindingIds?: readonly string[]
  /** When true, any movement of the anchor corners rejects as changed. */
  strictAnchorPositions?: boolean
  /**
   * Last generated placement (parent-local), the drift baseline.
   * Absent on a fresh binding (first reflow: a supplied current
   * placement is unverifiable — see the manual-edit policy) and
   * cleared by {@link withCurvedArmorManualOffset} when an edit is
   * pinned, so the pin is transported rather than read as drift.
   */
  lastGeneratedPlacement?: ArmorChildPlacement
  /**
   * True between {@link withCurvedArmorManualOffset} and the next
   * reflow that publishes a generated placement: the missing baseline
   * is the intentional pin reset, not a first-reflow unknown.
   */
  manualPinAwaitingReflow?: boolean
}

/** Parent-local placement of one bound child (Modler transform shape). */
export interface ArmorChildPlacement {
  childId: string
  bindingId: string
  position: ArmorVec3
  rotation: ArmorQuaternion
  scale: ArmorVec3
  /** Resampled surface point in support-local space (evidence). */
  supportPoint: ArmorVec3
  /** Surface point in world space (evidence). */
  worldPoint: ArmorVec3
  /** Support-local transported basis at the resolved point (evidence). */
  tangent: ArmorVec3
  normal: ArmorVec3
  bitangent: ArmorVec3
  /** Facet the point resolved on (evidence). */
  facetId: string
  /**
   * Actual signed normal distance from the surface point to the child
   * origin, in support-local units: the binding's `clearance` plus
   * `offset.y` (the normal component of the pinned offset).
   */
  clearance: number
  /** Cylinder only: the unwrapped query angle after seam shifting. */
  thetaUnwrapped?: number
  /** True when a drifted manual edit was kept verbatim by policy. */
  preservedManualEdit?: boolean
}

export type CurvedArmorManualEditPolicy = 'preserve' | 'reject' | 'overwrite'

export interface CurvedArmorLimits {
  maxBindings?: number
  maxFacetsPerSupport?: number
}

export interface CurvedArmorReflowInput {
  bindings: readonly CurvedArmorBinding[]
  supports: readonly ArmorSupportSnapshot[]
  /** Support world affines by support id; absent means identity (scene root). */
  supportWorldById?: ReadonlyMap<string, ArmorAffine>
  /** Child-parent world affines by child id; absent means identity (scene root). */
  childParentWorldByChildId?: ReadonlyMap<string, ArmorAffine>
  /** Current parent-local child placements, for manual-drift detection. */
  currentChildPlacements?: ReadonlyMap<string, ArmorChildPlacement>
  /**
   * What to do when a current placement has drifted from the binding's
   * last generated placement: keep it verbatim ('preserve', default),
   * reject the whole reflow ('reject'), or overwrite it ('overwrite').
   * With no baseline yet (first reflow, not a fresh manual pin) a
   * supplied current placement is unverifiable: 'preserve' keeps it
   * and adopts no baseline, 'reject' refuses to overwrite it, only
   * 'overwrite' generates over it.
   */
  manualEditPolicy?: CurvedArmorManualEditPolicy
  limits?: CurvedArmorLimits
}

/** One undoable transaction descriptor for a whole reflow (single apply). */
export interface CurvedArmorTransaction {
  kind: 'curved-armor-reflow'
  undoLabel: string
  affectedChildIds: string[]
  placements: ArmorChildPlacement[]
}

export interface CurvedArmorReflowPlan {
  /** Placements in dependency order. */
  placements: ArmorChildPlacement[]
  /** Bindings updated with the new last generated placements (input order). */
  nextBindings: CurvedArmorBinding[]
  affectedChildIds: string[]
  /** Binding ids in the dependency order they were evaluated. */
  orderedBindingIds: string[]
  /** Deterministic digest over ordered placements (preflight agreement). */
  digest: string
  /** Exactly one transaction covering every placement: one undo. */
  transaction: CurvedArmorTransaction
}

export type CurvedArmorPreflightResult =
  | {
      ok: true
      digest: string
      affectedChildIds: string[]
      placements: ArmorChildPlacement[]
      transaction: CurvedArmorTransaction
    }
  | { ok: false; code: string; path: string; message: string; bindingId?: string }

function topologyDigest(supportId: string, faceId: string, vertexIds: readonly string[]): string {
  return fnv1a64Hex(JSON.stringify({ supportId, faceId, vertexIds: [...vertexIds] }))
}

function positionsDigest(positions: readonly ArmorVec3[]): string {
  return fnv1a64Hex(
    JSON.stringify(positions.map((p) => [round9(p.x), round9(p.y), round9(p.z)])),
  )
}

function fanTriangle(
  facet: ArmorSupportFacet,
  triangleIndex: number,
): { vertexIds: [string, string, string]; positions: [ArmorVec3, ArmorVec3, ArmorVec3] } | null {
  const a = facet.vertexIds[0]
  const bIndex = triangleIndex + 1
  const cIndex = triangleIndex + 2
  if (a === undefined || facet.vertexIds[bIndex] === undefined || facet.vertexIds[cIndex] === undefined) {
    return null
  }
  return {
    vertexIds: [a, facet.vertexIds[bIndex], facet.vertexIds[cIndex]],
    positions: [facet.positions[0], facet.positions[bIndex], facet.positions[cIndex]],
  }
}

function validateFacetShape(facet: ArmorSupportFacet, bindingId?: string): void {
  if (!facet || typeof facet.faceId !== 'string' || facet.faceId.length === 0) {
    fail('invalid-facet', 'facetId', 'support facet must have a non-empty faceId', bindingId)
  }
  if (
    !Array.isArray(facet.vertexIds) || !Array.isArray(facet.positions) ||
    facet.vertexIds.length < 3 || facet.vertexIds.length !== facet.positions.length
  ) {
    fail(
      'invalid-facet',
      'facet',
      `facet "${facet.faceId}" must have at least 3 aligned vertexIds/positions`,
      bindingId,
    )
  }
  if (new Set(facet.vertexIds).size !== facet.vertexIds.length) {
    fail('invalid-facet', 'facet.vertexIds', `facet "${facet.faceId}" repeats a vertex id`, bindingId)
  }
  for (let i = 0; i < facet.positions.length; i += 1) {
    if (!isFiniteVec3(facet.positions[i])) {
      fail('nonfinite-position', 'facet.positions', `facet "${facet.faceId}" corner ${i} is non-finite`, bindingId)
    }
  }
}

/** Barycentric weights of a point on a 3D triangle (plane projection). */
function barycentricOnTriangle(
  point: ArmorVec3,
  a: ArmorVec3,
  b: ArmorVec3,
  c: ArmorVec3,
): [number, number, number] | null {
  const v0 = subVec3(b, a)
  const v1 = subVec3(c, a)
  const v2 = subVec3(point, a)
  const d00 = dotVec3(v0, v0)
  const d01 = dotVec3(v0, v1)
  const d11 = dotVec3(v1, v1)
  const d20 = dotVec3(v2, v0)
  const d21 = dotVec3(v2, v1)
  const denom = d00 * d11 - d01 * d01
  if (!Number.isFinite(denom) || Math.abs(denom) <= BASIS_EPSILON) return null
  const v = (d11 * d20 - d01 * d21) / denom
  const w = (d00 * d21 - d01 * d20) / denom
  return [1 - v - w, v, w]
}

function clampedBarycentric(
  raw: readonly [number, number, number],
): [number, number, number] | null {
  if (!raw.every((value) => Number.isFinite(value))) return null
  const clamped = raw.map((value) => Math.max(0, Math.min(1, value))) as [number, number, number]
  const sum = clamped[0] + clamped[1] + clamped[2]
  if (!(sum > 0)) return null
  return [clamped[0] / sum, clamped[1] / sum, clamped[2] / sum]
}

/**
 * Capture a saved face anchor for a point on one support facet.
 * The point must lie on the facet's fan surface; the returned anchor
 * keeps the ordered triangle vertex ids as its topology witness.
 */
export function captureFaceAnchor(
  supportId: string,
  facet: ArmorSupportFacet,
  point: ArmorVec3,
): SavedFaceAnchor {
  if (typeof supportId !== 'string' || supportId.length === 0) {
    fail('invalid-anchor', 'supportId', 'anchor supportId must be a non-empty string')
  }
  validateFacetShape(facet)
  if (!isFiniteVec3(point)) {
    fail('nonfinite-position', 'anchor.point', 'anchor point must be finite')
  }
  const fanCount = facet.vertexIds.length - 2
  for (let triangleIndex = 0; triangleIndex < fanCount; triangleIndex += 1) {
    const tri = fanTriangle(facet, triangleIndex)!
    const raw = barycentricOnTriangle(point, tri.positions[0], tri.positions[1], tri.positions[2])
    if (raw === null) continue
    if (raw.some((value) => value < -1e-9)) continue
    const barycentric = clampedBarycentric(raw)
    if (barycentric === null) continue
    const onSurface: ArmorVec3 = {
      x: barycentric[0] * tri.positions[0].x + barycentric[1] * tri.positions[1].x + barycentric[2] * tri.positions[2].x,
      y: barycentric[0] * tri.positions[0].y + barycentric[1] * tri.positions[1].y + barycentric[2] * tri.positions[2].y,
      z: barycentric[0] * tri.positions[0].z + barycentric[1] * tri.positions[1].z + barycentric[2] * tri.positions[2].z,
    }
    if (lengthVec3(subVec3(point, onSurface)) > 1e-6) continue
    const normal = triangleNormal(tri.positions[0], tri.positions[1], tri.positions[2])
    if (normal === null) {
      fail('degenerate-anchor', 'anchor', `facet "${facet.faceId}" fan triangle ${triangleIndex} is degenerate`)
    }
    return {
      supportId,
      faceId: facet.faceId,
      vertexIds: [...tri.vertexIds] as [string, string, string],
      triangleIndex,
      barycentric,
      initialNormal: cloneVec3(normal),
      topologyDigest: topologyDigest(supportId, facet.faceId, tri.vertexIds),
      anchorPositionDigest: positionsDigest(tri.positions),
    }
  }
  fail('missing-hit', 'anchor.point', `point is not on any fan triangle of facet "${facet.faceId}"`)
}

/* ------------------------------------------------------------------ */
/* Validation.                                                         */
/* ------------------------------------------------------------------ */

function validateSharedBindingFields(
  binding: CurvedArmorBinding,
): CurvedArmorIssue | null {
  if (!binding || typeof binding !== 'object') {
    return issue('invalid-binding', 'binding', 'binding must be an object record')
  }
  if (binding.version !== CURVED_ARMOR_BINDING_VERSION) {
    return issue('invalid-binding', 'version', `binding version must be ${CURVED_ARMOR_BINDING_VERSION}`)
  }
  for (const field of ['id', 'childId', 'supportId'] as const) {
    if (typeof binding[field] !== 'string' || binding[field].length === 0) {
      return issue('invalid-binding', field, `${field} must be a non-empty string`)
    }
  }
  if (binding.kind !== 'face' && binding.kind !== 'cylinder') {
    return issue('invalid-binding', 'kind', 'kind must be "face" or "cylinder"')
  }
  if (!isFiniteNumber(binding.clearance)) {
    return issue('invalid-clearance', 'clearance', 'clearance must be a finite signed number (support-local units)')
  }
  if (!isFiniteVec3(binding.offset)) {
    return issue('invalid-offset', 'offset', 'offset must be a finite transported-basis vector')
  }
  if (!isFiniteNumber(binding.twistDegrees)) {
    return issue('invalid-offset', 'twistDegrees', 'twistDegrees must be finite')
  }
  if (
    !isFiniteVec3(binding.childScale) ||
    binding.childScale.x <= 0 || binding.childScale.y <= 0 || binding.childScale.z <= 0
  ) {
    return issue('invalid-offset', 'childScale', 'childScale components must be finite and strictly positive')
  }
  if (!isFiniteVec3(binding.initialTangent) || lengthVec3(binding.initialTangent) <= BASIS_EPSILON) {
    return issue('degenerate-basis', 'initialTangent', 'initialTangent must be a finite non-zero vector')
  }
  if (!Number.isSafeInteger(binding.order)) {
    return issue('invalid-binding', 'order', 'order must be a safe integer')
  }
  const anchor = binding.anchor
  if (!anchor || typeof anchor !== 'object') {
    return issue('invalid-anchor', 'anchor', 'anchor must be a saved face anchor record')
  }
  if (anchor.supportId !== binding.supportId) {
    return issue('anchor-changed', 'anchor.supportId', 'anchor supportId does not match the binding supportId (lost ownership)')
  }
  if (typeof anchor.faceId !== 'string' || anchor.faceId.length === 0) {
    return issue('invalid-anchor', 'anchor.faceId', 'anchor faceId must be a non-empty string')
  }
  if (
    !Array.isArray(anchor.vertexIds) || anchor.vertexIds.length !== 3 ||
    anchor.vertexIds.some((id) => typeof id !== 'string' || id.length === 0) ||
    new Set(anchor.vertexIds).size !== 3
  ) {
    return issue('invalid-anchor', 'anchor.vertexIds', 'anchor vertexIds must be 3 distinct non-empty ids')
  }
  if (!Number.isSafeInteger(anchor.triangleIndex) || anchor.triangleIndex < 0) {
    return issue('invalid-anchor', 'anchor.triangleIndex', 'anchor triangleIndex must be a non-negative safe integer')
  }
  if (!Array.isArray(anchor.barycentric) || anchor.barycentric.length !== 3 || !anchor.barycentric.every(isFiniteNumber)) {
    return issue('invalid-anchor', 'anchor.barycentric', 'anchor barycentric weights must be 3 finite numbers')
  }
  const sum = anchor.barycentric[0] + anchor.barycentric[1] + anchor.barycentric[2]
  if (Math.abs(sum - 1) > 1e-6 || anchor.barycentric.some((value) => value < -1e-6)) {
    return issue('invalid-anchor', 'anchor.barycentric', 'anchor barycentric weights must be >= 0 and sum to 1')
  }
  if (!isFiniteVec3(anchor.initialNormal) || lengthVec3(anchor.initialNormal) <= BASIS_EPSILON) {
    return issue('degenerate-anchor', 'anchor.initialNormal', 'anchor initialNormal must be finite and non-zero')
  }
  if (binding.kind === 'cylinder') {
    const cyl = binding.cylinder
    if (!cyl) {
      return issue('invalid-binding', 'cylinder', 'cylinder bindings require cylinder parameters')
    }
    if (cyl.axis !== 'y') {
      return issue('invalid-cylinder', 'cylinder.axis', 'cylinder bindings use the Modler Y axis')
    }
    if (!isFiniteNumber(cyl.centre?.x) || !isFiniteNumber(cyl.centre?.z)) {
      return issue('invalid-cylinder', 'cylinder.centre', 'cylinder centre x/z must be finite')
    }
    if (!isFiniteNumber(cyl.theta)) {
      return issue('invalid-theta', 'cylinder.theta', 'cylinder theta must be finite (unwrapped radians)')
    }
    if (!isFiniteNumber(cyl.axialNormalized) || cyl.axialNormalized < 0 || cyl.axialNormalized > 1) {
      return issue('invalid-cylinder', 'cylinder.axialNormalized', 'axialNormalized must be in [0, 1]')
    }
    if (cyl.seamIndex !== undefined && (!Number.isSafeInteger(cyl.seamIndex) || cyl.seamIndex < 0)) {
      return issue('invalid-cylinder', 'cylinder.seamIndex', 'seamIndex must be a non-negative safe integer when set')
    }
  } else if (binding.cylinder !== undefined) {
    return issue('invalid-binding', 'cylinder', 'face bindings must not carry cylinder parameters')
  }
  if (binding.strictAnchorPositions !== undefined && typeof binding.strictAnchorPositions !== 'boolean') {
    return issue('invalid-binding', 'strictAnchorPositions', 'strictAnchorPositions must be a boolean when set')
  }
  if (binding.manualPinAwaitingReflow !== undefined && typeof binding.manualPinAwaitingReflow !== 'boolean') {
    return issue('invalid-binding', 'manualPinAwaitingReflow', 'manualPinAwaitingReflow must be a boolean when set')
  }
  if (binding.dependsOnBindingIds !== undefined) {
    if (
      !Array.isArray(binding.dependsOnBindingIds) ||
      binding.dependsOnBindingIds.some((id) => typeof id !== 'string' || id.length === 0)
    ) {
      return issue('invalid-binding', 'dependsOnBindingIds', 'dependsOnBindingIds must be non-empty strings when set')
    }
  }
  return null
}

/** Validate one binding record without throwing; null means usable. */
export function validateCurvedArmorBinding(binding: CurvedArmorBinding): CurvedArmorIssue | null {
  return validateSharedBindingFields(binding)
}

function requireValidBinding(binding: CurvedArmorBinding): void {
  const found = validateSharedBindingFields(binding)
  if (found) throw new CurvedArmorError(found, binding?.id)
}

/* ------------------------------------------------------------------ */
/* Surface resolution.                                                 */
/* ------------------------------------------------------------------ */

interface ResolvedSurface {
  facet: ArmorSupportFacet
  triangleIndex: number
  barycentric: [number, number, number]
  point: ArmorVec3
  normal: ArmorVec3
  tangent: ArmorVec3
  bitangent: ArmorVec3
  thetaUnwrapped?: number
}

function transportedBasis(
  normalRaw: ArmorVec3,
  tangentRaw: ArmorVec3,
  path: string,
  bindingId?: string,
): { normal: ArmorVec3; tangent: ArmorVec3; bitangent: ArmorVec3 } {
  const normal = normalizeVec3OrNull(normalRaw)
  if (normal === null) {
    fail('degenerate-anchor', path, 'surface normal is degenerate at the resolved point', bindingId)
  }
  const projected = subVec3(tangentRaw, scaleVec3(normal, dotVec3(tangentRaw, normal)))
  const tangent = normalizeVec3OrNull(projected)
  if (tangent === null) {
    fail('degenerate-basis', path, 'transported tangent is parallel to the surface normal', bindingId)
  }
  return { normal, tangent: tangent!, bitangent: crossVec3(tangent!, normal) }
}

function checkAnchorWitness(binding: CurvedArmorBinding, facet: ArmorSupportFacet): void {
  const tri = fanTriangle(facet, binding.anchor.triangleIndex)
  if (tri === null) {
    fail(
      'anchor-changed',
      'anchor',
      `anchor face "${binding.anchor.faceId}" no longer has fan triangle ${binding.anchor.triangleIndex}`,
      binding.id,
    )
  }
  const sameIds =
    tri!.vertexIds[0] === binding.anchor.vertexIds[0] &&
    tri!.vertexIds[1] === binding.anchor.vertexIds[1] &&
    tri!.vertexIds[2] === binding.anchor.vertexIds[2]
  if (!sameIds) {
    fail(
      'anchor-changed',
      'anchor.vertexIds',
      `anchor triangle vertex ids changed on face "${binding.anchor.faceId}" (saved [${binding.anchor.vertexIds.join(', ')}], current [${tri!.vertexIds.join(', ')}])`,
      binding.id,
    )
  }
  // The saved topology digest must still describe the current triangle:
  // a tampered or stale digest is a changed anchor, not silent trust.
  if (
    topologyDigest(binding.anchor.supportId, binding.anchor.faceId, tri!.vertexIds) !==
    binding.anchor.topologyDigest
  ) {
    fail(
      'anchor-changed',
      'anchor.topologyDigest',
      `anchor topology digest does not match face "${binding.anchor.faceId}" triangle [${tri!.vertexIds.join(', ')}]`,
      binding.id,
    )
  }
  if (binding.strictAnchorPositions === true) {
    if (positionsDigest(tri!.positions) !== binding.anchor.anchorPositionDigest) {
      fail(
        'anchor-changed',
        'anchor.positions',
        `anchor corner positions changed on face "${binding.anchor.faceId}" and this binding pins them strictly`,
        binding.id,
      )
    }
  }
}

function checkPaintedTopology(facet: ArmorSupportFacet, bindingId: string): void {
  if (facet.painted === true && facet.manifoldSafe === false) {
    fail(
      'unsafe-painted-topology',
      'facet',
      `facet "${facet.faceId}" carries paint over unsafe (non-manifold) topology; refusing to resample it`,
      bindingId,
    )
  }
}

function resolveFacePoint(binding: CurvedArmorBinding, facet: ArmorSupportFacet): ResolvedSurface {
  const tri = fanTriangle(facet, binding.anchor.triangleIndex)!
  const [lambda0, lambda1, lambda2] = binding.anchor.barycentric
  const a = tri.positions[0]
  const b = tri.positions[1]
  const c = tri.positions[2]
  const point: ArmorVec3 = {
    x: lambda0 * a.x + lambda1 * b.x + lambda2 * c.x,
    y: lambda0 * a.y + lambda1 * b.y + lambda2 * c.y,
    z: lambda0 * a.z + lambda1 * b.z + lambda2 * c.z,
  }
  const normal = triangleNormal(a, b, c)
  if (normal === null) {
    fail('degenerate-anchor', 'anchor', `anchor face "${facet.faceId}" is degenerate at the anchor triangle`, binding.id)
  }
  const initial = normalizeVec3OrNull(binding.anchor.initialNormal)
  if (initial === null || dotVec3(normal!, initial) <= 0) {
    fail(
      'back-facing-hit',
      'anchor',
      `anchor face "${facet.faceId}" flipped against its saved normal; refusing the back-facing hit`,
      binding.id,
    )
  }
  const basis = transportedBasis(normal!, binding.initialTangent, 'anchor', binding.id)
  return {
    facet,
    triangleIndex: binding.anchor.triangleIndex,
    barycentric: [...binding.anchor.barycentric] as [number, number, number],
    point,
    ...basis,
  }
}

/** Shift an angle by whole turns to the representative nearest `reference`. */
export function unwrapAngleNear(theta: number, reference: number): number {
  if (!isFiniteNumber(theta) || !isFiniteNumber(reference)) {
    fail('invalid-theta', 'theta', 'angle and reference must be finite numbers')
  }
  return theta + TWO_PI * Math.round((reference - theta) / TWO_PI)
}

function resolveCylinderPoint(
  params: CylinderArmorParams,
  facets: readonly ArmorSupportFacet[],
  bindingId: string,
): ResolvedSurface {
  let yMin = Number.POSITIVE_INFINITY
  let yMax = Number.NEGATIVE_INFINITY
  for (const facet of facets) {
    for (const position of facet.positions) {
      yMin = Math.min(yMin, position.y)
      yMax = Math.max(yMax, position.y)
    }
  }
  if (!Number.isFinite(yMin) || !(yMax - yMin > BASIS_EPSILON)) {
    fail('degenerate-anchor', 'cylinder', 'cylinder support has no axial extent to resolve against', bindingId)
  }
  const axial = yMin + params.axialNormalized * (yMax - yMin)
  const { cx, cz } = { cx: params.centre.x, cz: params.centre.z }

  for (const facet of facets) {
    const fanCount = facet.vertexIds.length - 2
    for (let triangleIndex = 0; triangleIndex < fanCount; triangleIndex += 1) {
      const tri = fanTriangle(facet, triangleIndex)!
      const thetasRaw = tri.positions.map(
        (p) => Math.atan2(p.z - cz, p.x - cx),
      )
      if (tri.positions.some((p) => Math.hypot(p.x - cx, p.z - cz) <= BASIS_EPSILON)) continue
      // Continuous unwrap inside the facet: the seam facet straddles
      // +/-PI (e.g. 180deg -> -135deg principal becomes 225deg).
      const thetas = thetasRaw.map((theta) => unwrapAngleNear(theta, thetasRaw[0]))
      const ys = tri.positions.map((p) => p.y)
      const meanTheta = (thetas[0] + thetas[1] + thetas[2]) / 3
      const queryTheta = unwrapAngleNear(params.theta, meanTheta)
      const e1x = thetas[1] - thetas[0]
      const e1y = ys[1] - ys[0]
      const e2x = thetas[2] - thetas[0]
      const e2y = ys[2] - ys[0]
      const det = e1x * e2y - e2x * e1y
      if (!Number.isFinite(det) || Math.abs(det) <= BASIS_EPSILON) continue
      const qx = queryTheta - thetas[0]
      const qy = axial - ys[0]
      const u = (qx * e2y - e2x * qy) / det
      const v = (e1x * qy - qx * e1y) / det
      const raw: [number, number, number] = [1 - u - v, u, v]
      if (raw.some((value) => value < -1e-9)) continue
      const barycentric = clampedBarycentric(raw)
      if (barycentric === null) continue
      const [l0, l1, l2] = barycentric
      const point: ArmorVec3 = {
        x: l0 * tri.positions[0].x + l1 * tri.positions[1].x + l2 * tri.positions[2].x,
        y: l0 * tri.positions[0].y + l1 * tri.positions[1].y + l2 * tri.positions[2].y,
        z: l0 * tri.positions[0].z + l1 * tri.positions[1].z + l2 * tri.positions[2].z,
      }
      const normal = triangleNormal(tri.positions[0], tri.positions[1], tri.positions[2])
      if (normal === null) {
        fail('degenerate-anchor', 'cylinder', `facet "${facet.faceId}" is degenerate at the cylinder query`, bindingId)
      }
      const radial: ArmorVec3 = { x: point.x - cx, y: 0, z: point.z - cz }
      if (dotVec3(normal!, radial) <= 0) {
        fail(
          'back-facing-hit',
          'cylinder',
          `cylinder facet "${facet.faceId}" faces inward at the query angle; refusing the back-facing hit`,
          bindingId,
        )
      }
      // Facet-plane gradients dP/dTheta and dP/dAxial: the transported
      // tangents of the actual faceted surface (continuous across the
      // seam because theta is unwrapped before differentiation).
      const e1: ArmorVec3 = subVec3(tri.positions[1], tri.positions[0])
      const e2: ArmorVec3 = subVec3(tri.positions[2], tri.positions[0])
      const dTheta: ArmorVec3 = {
        x: (e1.x * e2y - e2.x * e1y) / det,
        y: (e1.y * e2y - e2.y * e1y) / det,
        z: (e1.z * e2y - e2.z * e1y) / det,
      }
      const basis = transportedBasis(normal!, dTheta, 'cylinder', bindingId)
      return {
        facet,
        triangleIndex,
        barycentric,
        point,
        ...basis,
        thetaUnwrapped: queryTheta,
      }
    }
  }
  fail(
    'missing-hit',
    'cylinder.theta',
    `no cylinder facet contains unwrapped theta ${params.theta} at axialNormalized ${params.axialNormalized}`,
    bindingId,
  )
}

/* ------------------------------------------------------------------ */
/* Binding creation (capture).                                         */
/* ------------------------------------------------------------------ */

export interface CreateCurvedArmorBindingCommon {
  id: string
  childId: string
  supportId: string
  clearance?: number
  offset?: ArmorVec3
  twistDegrees?: number
  childScale?: ArmorVec3
  order?: number
  dependsOnBindingIds?: readonly string[]
  strictAnchorPositions?: boolean
}

function buildBinding(
  common: CreateCurvedArmorBindingCommon,
  kind: CurvedArmorKind,
  anchor: SavedFaceAnchor,
  initialTangent: ArmorVec3,
  cylinder?: CylinderArmorParams,
): CurvedArmorBinding {
  const tangent = normalizeVec3OrNull(initialTangent)
  if (tangent === null) {
    fail('degenerate-basis', 'initialTangent', 'initial tangent must be non-zero', common.id)
  }
  const binding: CurvedArmorBinding = {
    version: CURVED_ARMOR_BINDING_VERSION,
    id: common.id,
    childId: common.childId,
    supportId: common.supportId,
    kind,
    anchor,
    clearance: common.clearance ?? 0,
    offset: common.offset ? cloneVec3(common.offset) : { x: 0, y: 0, z: 0 },
    twistDegrees: common.twistDegrees ?? 0,
    childScale: common.childScale ? cloneVec3(common.childScale) : { x: 1, y: 1, z: 1 },
    initialTangent: tangent!,
    ...(cylinder === undefined ? {} : { cylinder }),
    order: common.order ?? 0,
    ...(common.dependsOnBindingIds === undefined
      ? {}
      : { dependsOnBindingIds: [...common.dependsOnBindingIds] }),
    ...(common.strictAnchorPositions === undefined
      ? {}
      : { strictAnchorPositions: common.strictAnchorPositions }),
  }
  requireValidBinding(binding)
  return binding
}

/**
 * Capture a face-anchored binding at a surface point. `tangentHint`
 * (support-local) seeds the transported tangent; without one the anchor
 * triangle's first edge direction is used.
 */
export function createFaceArmorBinding(
  input: CreateCurvedArmorBindingCommon & {
    facet: ArmorSupportFacet
    point: ArmorVec3
    tangentHint?: ArmorVec3
  },
): CurvedArmorBinding {
  validateFacetShape(input.facet, input.id)
  checkPaintedTopology(input.facet, input.id)
  const anchor = captureFaceAnchor(input.supportId, input.facet, input.point)
  const tri = fanTriangle(input.facet, anchor.triangleIndex)!
  const tangentHint = input.tangentHint ?? subVec3(tri.positions[1], tri.positions[0])
  const basis = transportedBasis(anchor.initialNormal, tangentHint, 'anchor', input.id)
  return buildBinding(input, 'face', anchor, basis.tangent)
}

/**
 * Capture a cylinder-wrap binding from continuous parameters. Resolves
 * the current faceted surface once to record the anchor facet witness
 * and the initial transported tangent; reflow re-resolves against
 * whatever the (possibly resized/tapered) facets are then.
 */
export function createCylinderArmorBinding(
  input: CreateCurvedArmorBindingCommon & {
    facets: readonly ArmorSupportFacet[]
    centre: { x: number; z: number }
    theta: number
    axialNormalized: number
    seamIndex?: number
  },
): CurvedArmorBinding {
  const cylinder: CylinderArmorParams = {
    axis: 'y',
    centre: { x: input.centre.x, z: input.centre.z },
    theta: input.theta,
    axialNormalized: input.axialNormalized,
    ...(input.seamIndex === undefined ? {} : { seamIndex: input.seamIndex }),
  }
  for (const facet of input.facets) validateFacetShape(facet, input.id)
  const resolved = resolveCylinderPoint(cylinder, input.facets, input.id)
  checkPaintedTopology(resolved.facet, input.id)
  const tri = fanTriangle(resolved.facet, resolved.triangleIndex)!
  const anchor: SavedFaceAnchor = {
    supportId: input.supportId,
    faceId: resolved.facet.faceId,
    vertexIds: [...tri.vertexIds] as [string, string, string],
    triangleIndex: resolved.triangleIndex,
    barycentric: [...resolved.barycentric] as [number, number, number],
    initialNormal: cloneVec3(resolved.normal),
    topologyDigest: topologyDigest(input.supportId, resolved.facet.faceId, tri.vertexIds),
    anchorPositionDigest: positionsDigest(tri.positions),
  }
  return buildBinding(input, 'cylinder', anchor, resolved.tangent, cylinder)
}

/* ------------------------------------------------------------------ */
/* Seam layout + wrap subdivision helpers.                             */
/* ------------------------------------------------------------------ */

export interface CylinderSeamLayoutInput {
  seamIndex: number
  seamCount: number
  /** Leading-edge angle of slot 0 (unwrapped radians). */
  startTheta: number
  /** Angular width of one panel (radians, > 0). */
  panelAngularWidthRadians: number
  /** Arc-length gap between panels at the effective radius (>= 0). */
  gapArc: number
  /** Effective radius the gap is measured at (> 0). */
  radius: number
}

/**
 * Deterministic unwrapped centre angle for one seam slot. Pitch is
 * panel width + gap/radius, so a constant arc gap stays constant when
 * the host radius changes; angles walk past +/-PI unwrapped instead of
 * jumping at the seam.
 */
export function cylinderSeamTheta(input: CylinderSeamLayoutInput): number {
  if (!Number.isSafeInteger(input.seamCount) || input.seamCount < 1) {
    fail('invalid-seam-layout', 'seamCount', 'seamCount must be a safe integer >= 1')
  }
  if (!Number.isSafeInteger(input.seamIndex) || input.seamIndex < 0 || input.seamIndex >= input.seamCount) {
    fail('invalid-seam-layout', 'seamIndex', 'seamIndex must be in [0, seamCount)')
  }
  if (!isFiniteNumber(input.startTheta)) {
    fail('invalid-theta', 'startTheta', 'startTheta must be finite')
  }
  if (!isFiniteNumber(input.panelAngularWidthRadians) || !(input.panelAngularWidthRadians > 0)) {
    fail('invalid-seam-layout', 'panelAngularWidthRadians', 'panelAngularWidthRadians must be finite and > 0')
  }
  if (!isFiniteNumber(input.gapArc) || input.gapArc < 0) {
    fail('invalid-seam-layout', 'gapArc', 'gapArc must be finite and >= 0')
  }
  if (!isFiniteNumber(input.radius) || !(input.radius > 0)) {
    fail('invalid-seam-layout', 'radius', 'radius must be finite and > 0')
  }
  const pitch = input.panelAngularWidthRadians + input.gapArc / input.radius
  return input.startTheta + input.seamIndex * pitch + input.panelAngularWidthRadians / 2
}

export interface CylinderWrapSegmentInput {
  angularWidthRadians: number
  radius: number
  /** Maximum allowed sagitta (chord error) per segment, support-local units. */
  chordError: number
}

/**
 * Segments needed so a flat wrap segment's sagitta
 * `R(1 - cos(dTheta/2))` stays within the declared chord error at the
 * effective radius. The caller binds one stable child per segment
 * (ids `${childId}-seg-${index}`) and reflow resamples each segment
 * centre against the actual facets.
 */
export function requiredCylinderWrapSegments(input: CylinderWrapSegmentInput): {
  segments: number
  segmentAngleRadians: number
} {
  if (!isFiniteNumber(input.angularWidthRadians) || !(input.angularWidthRadians > 0)) {
    fail('invalid-wrap-input', 'angularWidthRadians', 'angularWidthRadians must be finite and > 0')
  }
  if (!isFiniteNumber(input.radius) || !(input.radius > 0)) {
    fail('invalid-wrap-input', 'radius', 'radius must be finite and > 0')
  }
  if (!isFiniteNumber(input.chordError) || !(input.chordError > 0)) {
    fail('invalid-wrap-input', 'chordError', 'chordError must be finite and > 0')
  }
  const ratio = Math.max(-1, Math.min(1, 1 - input.chordError / input.radius))
  const maxSegmentAngle = 2 * Math.acos(ratio)
  if (!(maxSegmentAngle > 0) || !Number.isFinite(maxSegmentAngle)) {
    fail('output-cap-exceeded', 'segments', 'chordError is too small to subdivide within the segment cap')
  }
  const segments = Math.max(1, Math.ceil(input.angularWidthRadians / maxSegmentAngle))
  if (segments > MAX_CURVED_ARMOR_WRAP_SEGMENTS) {
    fail(
      'output-cap-exceeded',
      'segments',
      `wrap needs ${segments} segments, exceeding the cap of ${MAX_CURVED_ARMOR_WRAP_SEGMENTS}`,
    )
  }
  return { segments, segmentAngleRadians: input.angularWidthRadians / segments }
}

/** Unwrapped centre angle of wrap segment `index` (0-based). */
export function cylinderWrapSegmentCentreTheta(input: {
  startTheta: number
  angularWidthRadians: number
  segments: number
  index: number
}): number {
  if (!isFiniteNumber(input.startTheta) || !isFiniteNumber(input.angularWidthRadians) || !(input.angularWidthRadians > 0)) {
    fail('invalid-wrap-input', 'startTheta', 'startTheta must be finite and angularWidthRadians finite and > 0')
  }
  if (!Number.isSafeInteger(input.segments) || input.segments < 1) {
    fail('invalid-wrap-input', 'segments', 'segments must be a safe integer >= 1')
  }
  if (!Number.isSafeInteger(input.index) || input.index < 0 || input.index >= input.segments) {
    fail('invalid-wrap-input', 'index', 'index must be in [0, segments)')
  }
  return input.startTheta + ((input.index + 0.5) * input.angularWidthRadians) / input.segments
}

/** Stable child id for one wrap segment. */
export function cylinderWrapSegmentChildId(childId: string, index: number): string {
  if (typeof childId !== 'string' || childId.length === 0 || !Number.isSafeInteger(index) || index < 0) {
    fail('invalid-wrap-input', 'childId', 'childId must be non-empty and index a non-negative safe integer')
  }
  return `${childId}-seg-${index}`
}

/* ------------------------------------------------------------------ */
/* Dependency ordering.                                                */
/* ------------------------------------------------------------------ */

/**
 * Deterministic dependency order for a binding batch: a binding follows
 * every binding it names in `dependsOnBindingIds` and any binding whose
 * child is its support. Ties break by `order`, then input order.
 * Unknown dependencies and cycles reject with the affected ids.
 */
export function orderCurvedArmorBindings(
  bindings: readonly CurvedArmorBinding[],
): CurvedArmorBinding[] {
  const byId = new Map<string, CurvedArmorBinding>()
  const byChildId = new Map<string, CurvedArmorBinding>()
  for (const binding of bindings) {
    if (byId.has(binding.id)) {
      fail('duplicate-binding', 'bindings', `duplicate binding id "${binding.id}"`, binding.id)
    }
    if (byChildId.has(binding.childId)) {
      fail('duplicate-binding', 'bindings', `duplicate bound child id "${binding.childId}"`, binding.id)
    }
    byId.set(binding.id, binding)
    byChildId.set(binding.childId, binding)
  }
  const dependencies = new Map<string, Set<string>>()
  for (const binding of bindings) {
    const deps = new Set<string>()
    for (const depId of binding.dependsOnBindingIds ?? []) {
      if (!byId.has(depId)) {
        fail('missing-dependency', 'dependsOnBindingIds', `binding "${binding.id}" depends on unknown binding "${depId}"`, binding.id)
      }
      deps.add(depId)
    }
    const supportBinding = byChildId.get(binding.supportId)
    if (supportBinding !== undefined) deps.add(supportBinding.id)
    dependencies.set(binding.id, deps)
  }
  const inputIndex = new Map(bindings.map((binding, index) => [binding.id, index] as const))
  const compare = (a: CurvedArmorBinding, b: CurvedArmorBinding): number => {
    if (a.order !== b.order) return a.order - b.order
    return (inputIndex.get(a.id) ?? 0) - (inputIndex.get(b.id) ?? 0)
  }
  const placed = new Set<string>()
  const ordered: CurvedArmorBinding[] = []
  const remaining = [...bindings]
  while (remaining.length > 0) {
    const ready = remaining
      .filter((binding) => [...(dependencies.get(binding.id) ?? [])].every((dep) => placed.has(dep)))
      .sort(compare)
    if (ready.length === 0) {
      const ids = remaining.map((binding) => binding.id).join(', ')
      fail('binding-cycle', 'bindings', `binding dependencies contain a cycle involving: ${ids}`)
    }
    for (const binding of ready) {
      ordered.push(binding)
      placed.add(binding.id)
      remaining.splice(remaining.indexOf(binding), 1)
    }
  }
  return ordered
}

/* ------------------------------------------------------------------ */
/* Placement decomposition + drift.                                    */
/* ------------------------------------------------------------------ */

function decomposeLinearToPlacement(
  linear: ArmorMat3,
  bindingId: string,
): { rotation: ArmorQuaternion; scale: ArmorVec3 } {
  const columns: ArmorVec3[] = [0, 1, 2].map((col) => ({
    x: linear[col],
    y: linear[3 + col],
    z: linear[6 + col],
  }))
  const scale: ArmorVec3 = {
    x: lengthVec3(columns[0]),
    y: lengthVec3(columns[1]),
    z: lengthVec3(columns[2]),
  }
  if (
    [scale.x, scale.y, scale.z].some((value) => !Number.isFinite(value) || !(value > BASIS_EPSILON))
  ) {
    fail('singular-transform', 'transform', 'placement linear part is singular (zero-length basis column)', bindingId)
  }
  const units = columns.map((column, index) => {
    const factor = [scale.x, scale.y, scale.z][index]
    return { x: column.x / factor, y: column.y / factor, z: column.z / factor }
  })
  const orthogonality = Math.max(
    Math.abs(dotVec3(units[0], units[1])),
    Math.abs(dotVec3(units[0], units[2])),
    Math.abs(dotVec3(units[1], units[2])),
  )
  const rows: ArmorMat3 = [
    units[0].x, units[1].x, units[2].x,
    units[0].y, units[1].y, units[2].y,
    units[0].z, units[1].z, units[2].z,
  ]
  if (matDeterminant3(rows) < 0) {
    fail('mirrored-transform', 'transform', 'placement basis is mirrored and cannot be represented with positive scale', bindingId)
  }
  const reconstruction: ArmorMat3 = [
    rows[0] * scale.x, rows[1] * scale.y, rows[2] * scale.z,
    rows[3] * scale.x, rows[4] * scale.y, rows[5] * scale.z,
    rows[6] * scale.x, rows[7] * scale.y, rows[8] * scale.z,
  ]
  const maxScale = Math.max(scale.x, scale.y, scale.z)
  let maxDiff = 0
  for (let i = 0; i < 9; i += 1) maxDiff = Math.max(maxDiff, Math.abs(reconstruction[i] - linear[i]))
  if (orthogonality > 1e-6 || maxDiff > 1e-6 * (1 + maxScale)) {
    fail(
      'nonrepresentable-shear',
      'transform',
      'placement basis contains shear in the child parent space and cannot be represented as rotation + scale',
      bindingId,
    )
  }
  return { rotation: quaternionFromRotationRows(rows), scale }
}

function vecClose(a: ArmorVec3, b: ArmorVec3, epsilon: number): boolean {
  return (
    Math.abs(a.x - b.x) <= epsilon &&
    Math.abs(a.y - b.y) <= epsilon &&
    Math.abs(a.z - b.z) <= epsilon
  )
}

function placementsClose(a: ArmorChildPlacement, b: ArmorChildPlacement): boolean {
  if (a.childId !== b.childId) return false
  if (!vecClose(a.position, b.position, PLACEMENT_EPSILON)) return false
  if (!vecClose(a.scale, b.scale, PLACEMENT_EPSILON)) return false
  const qa = canonicalQuaternion(a.rotation)
  const qb = canonicalQuaternion(b.rotation)
  return (
    Math.abs(qa.x - qb.x) <= PLACEMENT_EPSILON &&
    Math.abs(qa.y - qb.y) <= PLACEMENT_EPSILON &&
    Math.abs(qa.z - qb.z) <= PLACEMENT_EPSILON &&
    Math.abs(qa.w - qb.w) <= PLACEMENT_EPSILON
  )
}

function clonePlacement(placement: ArmorChildPlacement): ArmorChildPlacement {
  return {
    ...placement,
    position: cloneVec3(placement.position),
    rotation: { ...placement.rotation },
    scale: cloneVec3(placement.scale),
    supportPoint: cloneVec3(placement.supportPoint),
    worldPoint: cloneVec3(placement.worldPoint),
    tangent: cloneVec3(placement.tangent),
    normal: cloneVec3(placement.normal),
    bitangent: cloneVec3(placement.bitangent),
  }
}

function planDigest(placements: readonly ArmorChildPlacement[]): string {
  return fnv1a64Hex(
    JSON.stringify(
      placements.map((placement) => [
        placement.bindingId,
        placement.childId,
        placement.position.x, placement.position.y, placement.position.z,
        placement.rotation.x, placement.rotation.y, placement.rotation.z, placement.rotation.w,
        placement.scale.x, placement.scale.y, placement.scale.z,
        placement.preservedManualEdit === true ? 1 : 0,
      ].map((value) => (typeof value === 'number' ? round9(value) : value))),
    ),
  )
}

/* ------------------------------------------------------------------ */
/* Reflow.                                                             */
/* ------------------------------------------------------------------ */

interface SupportFrame {
  affine: ArmorAffine
  inverse: ArmorAffine
}

function supportFrame(
  affine: ArmorAffine,
  path: string,
  bindingId: string,
): SupportFrame {
  validateAffine(affine, path, bindingId)
  const det = matDeterminant3(affine.linear)
  if (!Number.isFinite(det) || det === 0) {
    fail('singular-transform', path, 'support world transform is singular', bindingId)
  }
  if (det < 0) {
    fail('mirrored-transform', path, 'support world transform is mirrored; transported basis handedness cannot be preserved', bindingId)
  }
  return { affine, inverse: affineInvert(affine, bindingId) }
}

function twistBasis(
  tangent: ArmorVec3,
  bitangent: ArmorVec3,
  twistDegrees: number,
): { tangent: ArmorVec3; bitangent: ArmorVec3 } {
  if (twistDegrees === 0) return { tangent: cloneVec3(tangent), bitangent: cloneVec3(bitangent) }
  const rad = (twistDegrees * Math.PI) / 180
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  // Right-handed rotation about the normal (basis Y): X -> cos*X - sin*Z.
  return {
    tangent: addVec3(scaleVec3(tangent, cos), scaleVec3(bitangent, -sin)),
    bitangent: addVec3(scaleVec3(tangent, sin), scaleVec3(bitangent, cos)),
  }
}

/**
 * Plan a deterministic, atomic reflow of every binding against the
 * current support snapshots. Inputs are never mutated. On any
 * rejection (cap, cycle, changed/missing anchor, unsafe painted
 * topology, missing or back-facing hit, singular/mirrored/shear
 * transform, manual-edit conflict under 'reject') this throws
 * {@link CurvedArmorError} and publishes nothing, so the batch either
 * applies as the plan's single transaction or not at all.
 */
export function planCurvedArmorReflow(input: CurvedArmorReflowInput): CurvedArmorReflowPlan {
  const maxBindings = input.limits?.maxBindings ?? MAX_CURVED_ARMOR_BINDINGS_PER_REFLOW
  const maxFacets = input.limits?.maxFacetsPerSupport ?? MAX_CURVED_ARMOR_FACETS_PER_SUPPORT
  if (
    !Number.isSafeInteger(maxBindings) || maxBindings < 1 ||
    maxBindings > MAX_CURVED_ARMOR_BINDINGS_PER_REFLOW ||
    !Number.isSafeInteger(maxFacets) || maxFacets < 1 ||
    maxFacets > MAX_CURVED_ARMOR_FACETS_PER_SUPPORT
  ) {
    fail('invalid-limits', 'limits', 'limits must be positive safe integers no larger than the module caps')
  }
  // Output cap preflight before any validation or geometry.
  if (input.bindings.length > maxBindings) {
    fail(
      'output-cap-exceeded',
      'bindings',
      `reflow would plan ${input.bindings.length} bindings, exceeding the cap of ${maxBindings}`,
    )
  }
  for (const binding of input.bindings) requireValidBinding(binding)
  const ordered = orderCurvedArmorBindings(input.bindings)

  const supportsById = new Map<string, ArmorSupportSnapshot>()
  for (const snapshot of input.supports) {
    if (supportsById.has(snapshot.supportId)) {
      fail('duplicate-support', 'supports', `duplicate support snapshot for "${snapshot.supportId}"`)
    }
    supportsById.set(snapshot.supportId, snapshot)
  }

  const frames = new Map<string, SupportFrame>()
  const validatedSupports = new Set<string>()
  const placements: ArmorChildPlacement[] = []
  const nextById = new Map<string, CurvedArmorBinding>()
  const policy = input.manualEditPolicy ?? 'preserve'

  for (const binding of ordered) {
    const snapshot = supportsById.get(binding.supportId)
    if (snapshot === undefined) {
      fail('missing-support', 'supportId', `no current snapshot for support "${binding.supportId}"`, binding.id)
    }
    if (!validatedSupports.has(binding.supportId)) {
      if (snapshot!.facets.length > maxFacets) {
        fail(
          'output-cap-exceeded',
          'supports',
          `support "${binding.supportId}" has ${snapshot!.facets.length} facets, exceeding the cap of ${maxFacets}`,
          binding.id,
        )
      }
      for (const facet of snapshot!.facets) validateFacetShape(facet, binding.id)
      validatedSupports.add(binding.supportId)
    }
    const anchorFacet = snapshot!.facets.find((facet) => facet.faceId === binding.anchor.faceId)
    if (anchorFacet === undefined) {
      fail(
        'missing-anchor',
        'anchor.faceId',
        `support "${binding.supportId}" no longer has anchor face "${binding.anchor.faceId}"`,
        binding.id,
      )
    }
    checkPaintedTopology(anchorFacet!, binding.id)
    checkAnchorWitness(binding, anchorFacet!)

    const resolved = binding.kind === 'face'
      ? resolveFacePoint(binding, anchorFacet!)
      : resolveCylinderPoint(binding.cylinder!, snapshot!.facets, binding.id)
    if (resolved.facet.faceId !== anchorFacet!.faceId) {
      checkPaintedTopology(resolved.facet, binding.id)
    }

    let frame = frames.get(binding.supportId)
    if (frame === undefined) {
      const affine = input.supportWorldById?.get(binding.supportId) ?? affineIdentity()
      frame = supportFrame(affine, 'supportWorldById', binding.id)
      frames.set(binding.supportId, frame)
    }

    const twisted = twistBasis(resolved.tangent, resolved.bitangent, binding.twistDegrees)
    const originLocal: ArmorVec3 = addVec3(
      resolved.point,
      addVec3(
        scaleVec3(twisted.tangent, binding.offset.x),
        addVec3(
          scaleVec3(resolved.normal, binding.clearance + binding.offset.y),
          scaleVec3(twisted.bitangent, binding.offset.z),
        ),
      ),
    )
    if (!isFiniteVec3(originLocal)) {
      fail('nonfinite-position', 'position', 'resolved child origin is non-finite', binding.id)
    }
    const worldOrigin = transformPoint(frame!.affine, originLocal)
    const worldSurfacePoint = transformPoint(frame!.affine, resolved.point)
    const worldNormal = transformNormal(frame!.affine, resolved.normal, binding.id)
    const worldTangentRaw = matVec3(frame!.affine.linear, twisted.tangent)
    const worldTangentProjected = subVec3(
      worldTangentRaw,
      scaleVec3(worldNormal, dotVec3(worldTangentRaw, worldNormal)),
    )
    const worldTangent = normalizeVec3OrNull(worldTangentProjected)
    if (worldTangent === null) {
      fail('degenerate-basis', 'tangent', 'transported tangent degenerates under the support world transform', binding.id)
    }
    const worldBitangent = crossVec3(worldTangent!, worldNormal)

    const desiredLinear: ArmorMat3 = [
      worldTangent!.x * binding.childScale.x, worldNormal.x * binding.childScale.y, worldBitangent.x * binding.childScale.z,
      worldTangent!.y * binding.childScale.x, worldNormal.y * binding.childScale.y, worldBitangent.y * binding.childScale.z,
      worldTangent!.z * binding.childScale.x, worldNormal.z * binding.childScale.y, worldBitangent.z * binding.childScale.z,
    ]
    const parentAffine = input.childParentWorldByChildId?.get(binding.childId) ?? affineIdentity()
    validateAffine(parentAffine, 'childParentWorldByChildId', binding.id)
    const inverseParent = affineInvert(parentAffine, binding.id)
    const childLocal = affineCompose(inverseParent, {
      linear: desiredLinear,
      translation: worldOrigin,
    })
    if (!isFiniteVec3(childLocal.translation)) {
      fail('nonfinite-position', 'position', 'parent-local child origin is non-finite', binding.id)
    }
    const decomposed = decomposeLinearToPlacement(childLocal.linear, binding.id)

    const generated: ArmorChildPlacement = {
      childId: binding.childId,
      bindingId: binding.id,
      position: cloneVec3(childLocal.translation),
      rotation: decomposed.rotation,
      scale: decomposed.scale,
      supportPoint: cloneVec3(resolved.point),
      worldPoint: cloneVec3(worldSurfacePoint),
      tangent: cloneVec3(twisted.tangent),
      normal: cloneVec3(resolved.normal),
      bitangent: cloneVec3(twisted.bitangent),
      facetId: resolved.facet.faceId,
      // Actual signed normal distance: nominal clearance plus the
      // normal component of the pinned offset.
      clearance: binding.clearance + binding.offset.y,
      ...(resolved.thetaUnwrapped === undefined ? {} : { thetaUnwrapped: resolved.thetaUnwrapped }),
    }

    let published = generated
    const current = input.currentChildPlacements?.get(binding.childId)
    // Manual-drift cases:
    // - baseline present and current differs: drifted manual edit.
    // - no baseline and not pin-awaiting (first reflow): the current
    //   placement cannot be proven generated, so it is unverifiable —
    //   'preserve' keeps it verbatim, 'reject' refuses to overwrite it
    //   silently, only 'overwrite' regenerates over it.
    // - no baseline but pin-awaiting: the pin reset the baseline on
    //   purpose (see withCurvedArmorManualOffset); regenerating with
    //   the pinned offset is the authorized outcome, never a conflict.
    const baseline = binding.lastGeneratedPlacement
    const drifted =
      current !== undefined &&
      baseline !== undefined &&
      !placementsClose(current, baseline)
    const unverifiable =
      current !== undefined &&
      baseline === undefined &&
      binding.manualPinAwaitingReflow !== true
    if (drifted || unverifiable) {
      if (policy === 'reject') {
        fail(
          'manual-edit-conflict',
          'bindings',
          unverifiable
            ? `child "${binding.childId}" has a current placement but the binding has no generated baseline yet (first reflow); refusing to overwrite an unverified placement — bind with the overwrite policy or pin the edit as the binding offset first`
            : `child "${binding.childId}" was edited after its last generated placement; restore it, pin the edit as the binding offset, or choose the overwrite policy`,
          binding.id,
        )
      } else if (policy === 'preserve') {
        published = { ...clonePlacement(current), preservedManualEdit: true }
      }
    }
    placements.push(published)
    // A preserved unverifiable placement is never adopted as the
    // generated baseline; every other outcome publishes `generated`.
    const adoptGenerated = !(unverifiable && policy === 'preserve')
    const nextBinding: CurvedArmorBinding = {
      ...binding,
      offset: cloneVec3(binding.offset),
      childScale: cloneVec3(binding.childScale),
      initialTangent: cloneVec3(binding.initialTangent),
      anchor: {
        ...binding.anchor,
        vertexIds: [...binding.anchor.vertexIds] as [string, string, string],
        barycentric: [...binding.anchor.barycentric] as [number, number, number],
        initialNormal: cloneVec3(binding.anchor.initialNormal),
      },
      ...(binding.cylinder === undefined
        ? {}
        : {
            cylinder: {
              ...binding.cylinder,
              centre: { ...binding.cylinder.centre },
            },
          }),
      ...(binding.dependsOnBindingIds === undefined
        ? {}
        : { dependsOnBindingIds: [...binding.dependsOnBindingIds] }),
      ...(adoptGenerated ? { lastGeneratedPlacement: clonePlacement(generated) } : {}),
    }
    if (!adoptGenerated) delete nextBinding.lastGeneratedPlacement
    // The pin flag is consumed by this reflow either way.
    delete nextBinding.manualPinAwaitingReflow
    nextById.set(binding.id, nextBinding)
  }

  const affectedChildIds = placements.map((placement) => placement.childId)
  const transaction: CurvedArmorTransaction = {
    kind: 'curved-armor-reflow',
    undoLabel: 'Reflow curved armor bindings',
    affectedChildIds: [...affectedChildIds],
    placements,
  }
  return {
    placements,
    nextBindings: input.bindings.map((binding) => nextById.get(binding.id)!),
    affectedChildIds,
    orderedBindingIds: ordered.map((binding) => binding.id),
    digest: planDigest(placements),
    transaction,
  }
}

/**
 * Preflight a reflow through the identical core as
 * {@link planCurvedArmorReflow}: success carries the same digest and
 * placements the apply would publish; failure carries the same stable
 * code/path the apply would throw. Never throws for plan rejections.
 */
export function preflightCurvedArmorReflow(
  input: CurvedArmorReflowInput,
): CurvedArmorPreflightResult {
  try {
    const plan = planCurvedArmorReflow(input)
    return {
      ok: true,
      digest: plan.digest,
      affectedChildIds: plan.affectedChildIds,
      placements: plan.placements,
      transaction: plan.transaction,
    }
  } catch (error) {
    if (error instanceof CurvedArmorError) {
      return {
        ok: false,
        code: error.code,
        path: error.path,
        message: error.message,
        ...(error.bindingId === undefined ? {} : { bindingId: error.bindingId }),
      }
    }
    return {
      ok: false,
      code: 'unexpected-error',
      path: 'bindings',
      message: error instanceof Error ? error.message : 'unexpected preflight failure',
    }
  }
}

/**
 * Detach one binding, preserving the evaluated placement verbatim: the
 * returned child placement is a deep copy of what reflow last
 * generated, ready to stand as an ordinary editable part transform once
 * the caller drops the binding record.
 */
export function detachCurvedArmorBinding(
  binding: CurvedArmorBinding,
  placement: ArmorChildPlacement,
): { childId: string; bindingId: string; placement: ArmorChildPlacement } {
  requireValidBinding(binding)
  if (!placement || placement.childId !== binding.childId) {
    fail(
      'detach-mismatch',
      'childId',
      `placement child "${placement?.childId}" does not match binding child "${binding.childId}"`,
      binding.id,
    )
  }
  if (placement.bindingId !== binding.id) {
    fail(
      'detach-mismatch',
      'bindingId',
      `placement binding "${placement.bindingId}" does not match binding "${binding.id}"`,
      binding.id,
    )
  }
  return {
    childId: binding.childId,
    bindingId: binding.id,
    placement: clonePlacement(placement),
  }
}

/**
 * Return a copy of a binding with a manual edit pinned in
 * transported-basis coordinates, so later reflows preserve the edit
 * relative to the moving surface instead of discarding it.
 *
 * Pinning resets the drift baseline (`lastGeneratedPlacement` is
 * dropped) because the pinned offset intentionally diverges from the
 * previously generated placement: the next reflow must transport the
 * pin onto the current surface rather than read the child's current
 * pose as drift. `manualPinAwaitingReflow` marks that reset so the
 * first-reflow "unverifiable placement" rule does not fire for it —
 * under every policy the next reflow regenerates with the pinned
 * offset and re-establishes the baseline, with no spurious conflict
 * under 'reject'.
 */
export function withCurvedArmorManualOffset(
  binding: CurvedArmorBinding,
  offset: ArmorVec3,
  twistDegrees = binding.twistDegrees,
): CurvedArmorBinding {
  requireValidBinding(binding)
  const next: CurvedArmorBinding = {
    ...binding,
    offset: cloneVec3(offset),
    twistDegrees,
    manualPinAwaitingReflow: true,
  }
  delete next.lastGeneratedPlacement
  requireValidBinding(next)
  return next
}
