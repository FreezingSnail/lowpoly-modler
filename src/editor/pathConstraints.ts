/**
 * Deterministic path / look-at / socket / surface constraints (M09).
 *
 * A constraint record binds one subject node (part or group) to an optional
 * position driver (a reusable Bezier route from `bezierRoutes.ts` (M08), or
 * a stable triangle anchor on a hull face) and an optional attitude driver
 * (path tangent with optional banking, preserved authored "drift" attitude,
 * a look-at target, or an anchor normal). Records are plain JSON-safe values
 * meant to be persisted by the coordinator in a later wiring step; this
 * module performs no document writes itself, and documents without records
 * evaluate exactly as before (see the additive hook in `animationPose.ts`).
 *
 * Evaluation follows the shared contract in
 * `docs/planning/2026-12-24-cinematics/motion.md`: nested time, then base and
 * layered transforms, then dependency-ordered constraints, then camera
 * bindings. Resolution is bounded (record count, damped step budget, bake
 * budget) and dependency-ordered: a subject's drivers are resolved after
 * every node they observe, so a searchlight gimbal child of a path-driven
 * pod aims at a hull anchor resolved at the same sampled time. A subject may
 * *observe* its parent but may never constrain an ancestor through its own
 * sampled child, and general dependency cycles reject with a coded
 * {@link PathConstraintError} at preflight/resolution — never with a silent
 * fallback pose. Per-sample singularities that are not structural (a look-at
 * up hint parallel to the aim direction, a coincident target) produce stable
 * ordered diagnostics and a deterministic outcome instead of throwing.
 *
 * World-space aim and range are computed in world space and pulled back into
 * the subject's parent space, so negative and non-uniform (but orthogonal)
 * parent scales do not distort the aim direction or the measured range. A
 * parent world matrix that cannot be represented as TRS because it *shears*
 * (rotated non-uniform ancestor scales) rejects with `PARENT_SHEAR`:
 * converting a desired world pose into such a parent space has no exact
 * local TRS answer, and this module never invents one.
 *
 * Damped follow is seekable by construction: state evolves on a fixed time
 * grid from a deterministic initial state (the subject's base world attitude
 * at the segment start) by replay. Random access, continuous playback and
 * reverse scrubbing therefore produce identical sampled rotations; the only
 * history is the replay itself. Revision-scoped checkpoints are an optional
 * memo of that replay (a checkpoint from another revision, ahead of the
 * sample, or outside the segment is ignored with a diagnostic). Damping
 * resets at every authored cut unless the record explicitly carries state
 * through cuts (`carryThroughCuts`).
 *
 * M08 consumption: route position/tangent/normal come from the seek-
 * deterministic `BezierRouteEvaluator` plus the analytic distance curve
 * (`evaluateBezierDistanceCurve`), sampled at the absolute frame through
 * `clipClock` — never from a per-call accumulated state. Across a genuine
 * stop the distance repeats, so the evaluator frame repeats exactly; the
 * batch retention pass in `sampleBezierRouteMotion` concerns stop *entries*
 * across a sampled batch. Known limitation inherited from M08: the route
 * bake in `bezierRoutes.ts` is stateless per frame (it does not apply batch
 * retention), so a bake along a route with an isolated undefined-tangent
 * sample can differ from a batch motion sample there by that sample's
 * fallback frame. This module does not edit `bezierRoutes.ts`; single-sample
 * constraint resolution uses the evaluator frame at the sampled distance,
 * which is the same frame the bake uses.
 *
 * Camera bindings need no seam here: `cameraBindings.ts` already resolves
 * attachment/aim through caller-supplied pose overrides, so a camera may
 * observe a constraint-driven parent simply by receiving the constrained
 * overrides (see `sampleClipCamera` in `animationPose.ts`). Existing camera
 * attachment/aim behaviour is unchanged when no constraints are present.
 */

import * as THREE from 'three'
import type { PoseKey } from './animationTypes'
import {
  createBezierRouteEvaluator,
  evaluateBezierDistanceCurve,
  linearBezierDistanceCurve,
  createBezierDistanceCurve,
  type BezierPathRecord,
  type BezierRouteEvaluator,
} from './bezierRoutes'
import { frameToSeconds, secondsToFrame, DEFAULT_CLIP_FPS } from './clipClock'
import type { Face, PartRecord, ProjectDocument, Quaternion, Vec3 } from './document'
import {
  analyzeWorldMatrix,
  createNodeWorldMatrix,
  createParentWorldMatrix,
  leastAlignedCanonicalAxis,
  type PoseOverrideMap,
} from '../scene/sceneMath'

/* ------------------------------------------------------------------------
 * Persisted record types (additive; legacy documents omit them entirely)
 * ---------------------------------------------------------------------- */

/** Current persisted path-constraint record version. */
export const PATH_CONSTRAINT_VERSION = 1

/** Bounded authored constraint count per resolution. */
export const MAX_PATH_CONSTRAINTS = 256

/** Bounded damped replay steps for one constraint in one resolution. */
export const MAX_DAMPED_STEPS_PER_CONSTRAINT = 4096

/** Bounded total damped replay steps across one resolution. */
export const MAX_DAMPED_STEPS_TOTAL = 16384

/** Hard cap for a constraint bake (keys per subject). */
export const MAX_PATH_CONSTRAINT_BAKE_KEYS = 4096

/** Gravity used by the banking model (m/s², authored route-space units). */
export const PATH_CONSTRAINT_GRAVITY = 9.80665

type SignedAxis = '+x' | '-x' | '+y' | '-y' | '+z' | '-z'

const SIGNED_AXES: readonly SignedAxis[] = ['+x', '-x', '+y', '-y', '+z', '-z']

/**
 * A stable surface anchor ("socket") on one part face: the fan triangle
 * `triangleIndex` of `faceId` (0 = corners 0,1,2), witnessed by its ordered
 * vertex ids and an optional topology digest, plus barycentric weights and
 * a normal offset in support-local meters. Mirrors the saved-face-anchor
 * scheme of the curved-armor binding (`SavedFaceAnchor`): if the face is
 * deleted, the fan triangle disappears, or its vertex ids change, the
 * anchor is invalidated with a coded error — it is never silently
 * retargeted to a nearby face or triangle.
 */
export interface TriangleAnchorRef {
  readonly partId: string
  readonly faceId: string
  readonly triangleIndex: number
  readonly vertexIds: readonly [string, string, string]
  readonly barycentric: readonly [number, number, number]
  /** Extra offset along the support-local triangle normal, meters (default 0). */
  readonly normalOffsetMeters?: number
  /** FNV-1a digest of (partId, faceId, vertexIds); topology witness. */
  readonly topologyDigest?: string
}

/** What a look-at attitude aims the subject's declared forward axis at. */
export type LookAtTarget =
  | { readonly kind: 'anchor'; readonly anchor: TriangleAnchorRef }
  | {
      readonly kind: 'node'
      readonly nodeId: string
      /** Offset in the target node's space (default origin). */
      readonly offset?: Vec3
      /** `'local'` transforms the offset by the node matrix (default); `'world'` adds it to the node origin. */
      readonly space?: 'local' | 'world'
    }
  | { readonly kind: 'world'; readonly point: Vec3 }

export type PathConstraintAttitude =
  | 'keep'
  | 'path'
  | 'path-banked'
  | 'look-at'
  | 'anchor-normal'

/**
 * One authored constraint binding. Position and attitude drivers are
 * independent: a record may carry the subject along a route while preserving
 * its authored drift attitude, carry it along a route and aim it at a
 * target, or leave the base position untouched and only aim (the searchlight
 * gimbal case). Absent drivers keep the sampled base pose channel.
 */
export interface PathConstraintRecord {
  readonly version: typeof PATH_CONSTRAINT_VERSION
  readonly id: string
  readonly name?: string
  /** Absent/`true` = active. Disabled records validate but do not resolve. */
  readonly enabled?: boolean
  /** Part or group receiving the resolved pose. One active writer per subject. */
  readonly subjectId: string
  /**
   * Optional clip scope (1.17 wiring): when present the record only
   * resolves for the named clip; absent records apply to whichever clip
   * is sampled with the collection (legacy evaluator behaviour).
   */
  readonly clipId?: string
  /** Local axis mapped to travel/aim direction (default `'+z'`, node convention). */
  readonly forwardAxis?: SignedAxis
  /** Local axis mapped to up (default `'+y'`). Must differ from `forwardAxis`. */
  readonly upAxis?: SignedAxis
  /**
   * Bezier route id (resolved from the caller-supplied route collection)
   * driving the position — and the attitude when `attitude` is `'path'` or
   * `'path-banked'`. Mutually exclusive with `anchor`.
   */
  readonly pathRouteId?: string
  /** Motion start frame on the clip clock (default 0). */
  readonly pathStartFrame?: number
  /**
   * Motion end frame; required to build a linear distance curve when the
   * route carries none (the resolver's `endFrame` input is the fallback).
   */
  readonly pathEndFrame?: number
  /**
   * Explicit offset in the guide frame (x = right, y = up, z = path-forward),
   * applied after the guide frame. World-space result; meters.
   */
  readonly pathOffset?: Vec3
  /** Surface socket driving the position. Mutually exclusive with `pathRouteId`. */
  readonly anchor?: TriangleAnchorRef
  /** Attitude driver (default `'keep'` = preserve the sampled base attitude). */
  readonly attitude?: PathConstraintAttitude
  /** Banking limit for `'path-banked'`; finite with 0 < maxDegrees <= 90. */
  readonly bank?: { readonly maxDegrees: number }
  /** Required iff `attitude` is `'look-at'`. */
  readonly lookAt?: LookAtTarget
  /**
   * Look-at up reference: world +Y (default), `baseUp` (the subject's base
   * world up), or an explicit world vector. A hint parallel to the aim
   * direction yields a `LOOK_AT_UP_PARALLEL` diagnostic and the deterministic
   * least-aligned canonical fallback (never a silent arbitrary roll).
   */
  readonly upHint?: 'worldY' | 'baseUp' | { readonly vector: Vec3 }
  /**
   * Exponential damping of the attitude toward its driver target, evaluated
   * by deterministic replay on a fixed grid (see module doc).
   */
  readonly damping?: {
    /** Smoothing rate in 1/s; finite and > 0. */
    readonly lambdaPerSecond: number
    /** Fixed grid step in seconds; default one authored frame (`1/fps`). */
    readonly gridSeconds?: number
    /** When true, state carries across cuts instead of resetting (default false). */
    readonly carryThroughCuts?: boolean
  }
}

/** Clip-adjacent/document-adjacent container for constraint records. */
export interface PathConstraintCollection {
  readonly constraints?: readonly PathConstraintRecord[]
}

/** A sampled local pose as consumed/produced by constraint resolution. */
export interface SampledNodePose {
  readonly position: Vec3
  readonly rotation: Quaternion
  readonly scale?: Vec3
}

/* ------------------------------------------------------------------------
 * Coded diagnostics and errors
 * ---------------------------------------------------------------------- */

export type PathConstraintErrorCode =
  | 'INVALID_RECORD'
  | 'DUPLICATE_CONSTRAINT_ID'
  | 'DUPLICATE_SUBJECT'
  | 'CONSTRAINT_BUDGET_EXCEEDED'
  | 'UNKNOWN_SUBJECT'
  | 'UNKNOWN_CLIP'
  | 'CHECKPOINT_REVISION_REQUIRED'
  | 'UNKNOWN_TARGET_NODE'
  | 'UNKNOWN_ANCHOR_PART'
  | 'ROUTE_MISSING'
  | 'ROUTE_TIMING_MISSING'
  | 'CONSTRAINT_CYCLE'
  | 'CONSTRAINT_OBSERVES_DESCENDANT'
  | 'PARENT_SHEAR'
  | 'PARENT_DEGENERATE'
  | 'ANCHOR_MISSING_FACE'
  | 'ANCHOR_TRIANGLE_MISSING'
  | 'ANCHOR_TOPOLOGY_CHANGED'
  | 'ANCHOR_VERTEX_MISSING'
  | 'ANCHOR_DEGENERATE'
  | 'INVALID_FRAME'
  | 'DAMPED_BUDGET_EXCEEDED'
  | 'DAMPED_REPLAY_UNAVAILABLE'
  | 'BAKE_BUDGET_EXCEEDED'
  | 'BAKE_REPLAY_UNAVAILABLE'

export class PathConstraintError extends Error {
  readonly code: PathConstraintErrorCode
  readonly constraintId?: string
  readonly subjectId?: string

  constructor(
    code: PathConstraintErrorCode,
    message: string,
    context: { readonly constraintId?: string; readonly subjectId?: string } = {},
  ) {
    super(message)
    this.name = 'PathConstraintError'
    this.code = code
    if (context.constraintId !== undefined) this.constraintId = context.constraintId
    if (context.subjectId !== undefined) this.subjectId = context.subjectId
  }
}

export type PathConstraintDiagnosticCode =
  | 'LOOK_AT_COINCIDENT'
  | 'LOOK_AT_UP_PARALLEL'
  | 'ANCHOR_FORWARD_PARALLEL'
  | 'DAMPED_CHECKPOINT_REVISION_MISMATCH'
  | 'DAMPED_CHECKPOINT_AHEAD'
  | 'DAMPED_CHECKPOINT_OUTSIDE_SEGMENT'
  | 'DAMPED_CHECKPOINT_INCONGRUENT'

export interface PathConstraintDiagnostic {
  readonly code: PathConstraintDiagnosticCode
  readonly constraintId: string
  readonly subjectId: string
  readonly frame: number
  readonly message: string
}

/**
 * A revision-scoped memo of one damped replay at a full grid step. Passing a
 * checkpoint back into a later resolution at the same revision only skips
 * replay steps the deterministic replay would reproduce identically; a
 * mismatched revision is ignored with a diagnostic, never trusted.
 */
export interface DampedCheckpoint {
  readonly revision: string
  readonly constraintId: string
  readonly gridIndex: number
  readonly timeSeconds: number
  readonly rotation: Quaternion
}

/* ------------------------------------------------------------------------
 * Small vector / quaternion math
 * ---------------------------------------------------------------------- */

function cloneVec3(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

function add(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z }
}

function scaleVec(a: Vec3, factor: number): Vec3 {
  return { x: a.x * factor, y: a.y * factor, z: a.z * factor }
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }
}

function vecLength(a: Vec3): number {
  return Math.hypot(a.x, a.y, a.z)
}

function normalizeVecOrNull(a: Vec3): Vec3 | null {
  const len = vecLength(a)
  if (!(len > 1e-12) || !Number.isFinite(len)) return null
  return { x: a.x / len, y: a.y / len, z: a.z / len }
}

function normalizeQuaternion(rotation: Quaternion): Quaternion {
  const len = Math.hypot(rotation.x, rotation.y, rotation.z, rotation.w)
  if (!(len > 1e-12) || !Number.isFinite(len)) {
    throw new Error('Rotation quaternion must be finite and nonzero')
  }
  return {
    x: rotation.x / len,
    y: rotation.y / len,
    z: rotation.z / len,
    w: rotation.w / len,
  }
}

function quatDot(a: Quaternion, b: Quaternion): number {
  return a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w
}

function slerpQuaternion(a: Quaternion, b: Quaternion, t: number): Quaternion {
  let dotProduct = quatDot(a, b)
  const sign = dotProduct < 0 ? -1 : 1
  const bx = b.x * sign
  const by = b.y * sign
  const bz = b.z * sign
  const bw = b.w * sign
  dotProduct = Math.abs(dotProduct)
  if (dotProduct > 0.9995) {
    return normalizeQuaternion({
      x: a.x + (bx - a.x) * t,
      y: a.y + (by - a.y) * t,
      z: a.z + (bz - a.z) * t,
      w: a.w + (bw - a.w) * t,
    })
  }
  const theta = Math.acos(Math.min(1, Math.max(-1, dotProduct)))
  const sinTheta = Math.sin(theta)
  const wa = Math.sin((1 - t) * theta) / sinTheta
  const wb = Math.sin(t * theta) / sinTheta
  return normalizeQuaternion({
    x: a.x * wa + bx * wb,
    y: a.y * wa + by * wb,
    z: a.z * wa + bz * wb,
    w: a.w * wa + bw * wb,
  })
}

function quatAngleDegrees(a: Quaternion, b: Quaternion): number {
  const d = Math.min(1, Math.abs(quatDot(normalizeQuaternion(a), normalizeQuaternion(b))))
  return (2 * Math.acos(d) * 180) / Math.PI
}

/** Rotate `vector` around unit `axis` by `angleRadians` (Rodrigues). */
function rotateAroundAxis(vector: Vec3, axis: Vec3, angleRadians: number): Vec3 {
  const cos = Math.cos(angleRadians)
  const sin = Math.sin(angleRadians)
  const along = scaleVec(axis, dot(axis, vector) * (1 - cos))
  return add(add(scaleVec(vector, cos), scaleVec(cross(axis, vector), sin)), along)
}

function axisIndexOf(axis: SignedAxis): 0 | 1 | 2 {
  return axis[1] === 'x' ? 0 : axis[1] === 'y' ? 1 : 2
}

function axisSign(axis: SignedAxis): 1 | -1 {
  return axis[0] === '-' ? -1 : 1
}

const UNIT_AXES: readonly Vec3[] = [
  { x: 1, y: 0, z: 0 },
  { x: 0, y: 1, z: 0 },
  { x: 0, y: 0, z: 1 },
]

/**
 * World direction columns (x, y, z) for a node whose declared forward/up
 * local axes map to the given world directions. The third column completes
 * a right-handed basis (determinant > 0), so signed axes are honoured.
 */
function basisColumnsFromForwardUp(
  forwardAxis: SignedAxis,
  upAxis: SignedAxis,
  forwardWorld: Vec3,
  upWorld: Vec3,
): [Vec3, Vec3, Vec3] {
  const fIdx = axisIndexOf(forwardAxis)
  const uIdx = axisIndexOf(upAxis)
  const cols: Vec3[] = [
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
  ]
  cols[fIdx] = scaleVec(forwardWorld, axisSign(forwardAxis))
  cols[uIdx] = scaleVec(upWorld, axisSign(upAxis))
  const rIdx = 3 - fIdx - uIdx
  const candidate = cross(cols[fIdx], cols[uIdx])
  // Pick the completion sign that makes (x, y, z) right-handed.
  const withCandidate: Vec3[] = [...cols]
  withCandidate[rIdx] = candidate
  const detWith = dot(
    withCandidate[0],
    cross(withCandidate[1], withCandidate[2]),
  )
  cols[rIdx] = detWith >= 0 ? candidate : scaleVec(candidate, -1)
  return cols as [Vec3, Vec3, Vec3]
}

function quaternionFromBasisColumns(cols: readonly [Vec3, Vec3, Vec3]): Quaternion {
  const toV = (v: Vec3): THREE.Vector3 => new THREE.Vector3(v.x, v.y, v.z)
  const matrix = new THREE.Matrix4().makeBasis(toV(cols[0]), toV(cols[1]), toV(cols[2]))
  return normalizeQuaternion(
    (() => {
      const q = new THREE.Quaternion().setFromRotationMatrix(matrix)
      return { x: q.x, y: q.y, z: q.z, w: q.w }
    })(),
  )
}

/** Orthonormal columns (x, y, z) from a world matrix, scale/shear removed. */
function orthonormalColumnsFromMatrix(matrix: THREE.Matrix4): [Vec3, Vec3, Vec3] | null {
  const e = matrix.elements
  const raw: Vec3[] = [
    { x: e[0], y: e[1], z: e[2] },
    { x: e[4], y: e[5], z: e[6] },
    { x: e[8], y: e[9], z: e[10] },
  ]
  const c0 = normalizeVecOrNull(raw[0])
  if (c0 === null) return null
  const proj1 = sub(raw[1], scaleVec(c0, dot(raw[1], c0)))
  const c1 = normalizeVecOrNull(proj1)
  if (c1 === null) return null
  const c2 = cross(c0, c1)
  return [c0, c1, c2]
}

/**
 * F2 (1.16/1.17): orthonormal world rotation extracted with the declared
 * forward axis taking priority. The raw forward column (which already
 * carries any mirrored subject/parent scale sign) is normalized first,
 * the up column is Gram–Schmidt orthonormalized against it, and the
 * third axis completes a right-handed basis. Under a mirrored parent
 * the old x-first extraction could flip the subject's forward column;
 * here the geometry's forward direction is preserved exactly and only
 * the third axis absorbs the mirror.
 */
function quaternionFromMatrixForwardPriority(
  matrix: THREE.Matrix4,
  forwardAxis: SignedAxis,
  upAxis: SignedAxis,
): Quaternion | null {
  const e = matrix.elements
  const raw: Vec3[] = [
    { x: e[0], y: e[1], z: e[2] },
    { x: e[4], y: e[5], z: e[6] },
    { x: e[8], y: e[9], z: e[10] },
  ]
  const fIdx = axisIndexOf(forwardAxis)
  const uIdx = axisIndexOf(upAxis)
  const forwardCol = normalizeVecOrNull(raw[fIdx])
  if (forwardCol === null) return null
  const upProj = sub(raw[uIdx], scaleVec(forwardCol, dot(raw[uIdx], forwardCol)))
  const upCol = normalizeVecOrNull(upProj)
  if (upCol === null) return null
  const cols: Vec3[] = [
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
  ]
  cols[fIdx] = forwardCol
  cols[uIdx] = upCol
  const rIdx = 3 - fIdx - uIdx
  const candidate = cross(cols[fIdx], cols[uIdx])
  const trial: Vec3[] = [...cols]
  trial[rIdx] = candidate
  const det = dot(trial[0], cross(trial[1], trial[2]))
  cols[rIdx] = det >= 0 ? candidate : scaleVec(candidate, -1)
  return quaternionFromBasisColumns(cols as [Vec3, Vec3, Vec3])
}

/* ------------------------------------------------------------------------
 * Record validation, creation, clone and serialization (pure helpers)
 * ---------------------------------------------------------------------- */

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function vecIssue(value: unknown, label: string, issues: string[]): Vec3 | null {
  if (!isRecordObject(value)) {
    issues.push(`${label} must be an {x,y,z} object`)
    return null
  }
  const { x, y, z } = value
  if (
    typeof x !== 'number'
    || typeof y !== 'number'
    || typeof z !== 'number'
    || !Number.isFinite(x)
    || !Number.isFinite(y)
    || !Number.isFinite(z)
  ) {
    issues.push(`${label} must have finite x, y, z components`)
    return null
  }
  return { x, y, z }
}

function nonblankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

const TOPOLOGY_DIGEST_PATTERN = /^[0-9a-f]{16}$/

function validateTriangleAnchorRefShape(
  input: unknown,
  label: string,
  issues: string[],
): TriangleAnchorRef | null {
  if (!isRecordObject(input)) {
    issues.push(`${label} must be an object`)
    return null
  }
  let ok = true
  if (!nonblankString(input.partId)) {
    issues.push(`${label}.partId must be a nonblank string`)
    ok = false
  }
  if (!nonblankString(input.faceId)) {
    issues.push(`${label}.faceId must be a nonblank string`)
    ok = false
  }
  if (
    typeof input.triangleIndex !== 'number'
    || !Number.isSafeInteger(input.triangleIndex)
    || input.triangleIndex < 0
  ) {
    issues.push(`${label}.triangleIndex must be a non-negative safe integer`)
    ok = false
  }
  let vertexIds: [string, string, string] | null = null
  if (
    !Array.isArray(input.vertexIds)
    || input.vertexIds.length !== 3
    || input.vertexIds.some((id) => !nonblankString(id))
    || new Set(input.vertexIds as string[]).size !== 3
  ) {
    issues.push(`${label}.vertexIds must be exactly 3 distinct nonblank ids`)
    ok = false
  } else {
    vertexIds = [
      input.vertexIds[0] as string,
      input.vertexIds[1] as string,
      input.vertexIds[2] as string,
    ]
  }
  let barycentric: [number, number, number] | null = null
  if (
    !Array.isArray(input.barycentric)
    || input.barycentric.length !== 3
    || (input.barycentric as unknown[]).some(
      (w) => typeof w !== 'number' || !Number.isFinite(w),
    )
  ) {
    issues.push(`${label}.barycentric must be exactly 3 finite weights`)
    ok = false
  } else {
    const weights = input.barycentric as number[]
    const sum = weights[0] + weights[1] + weights[2]
    if (weights.some((w) => w < -1e-9)) {
      issues.push(`${label}.barycentric weights must be non-negative`)
      ok = false
    }
    if (Math.abs(sum - 1) > 1e-6) {
      issues.push(`${label}.barycentric weights must sum to 1; received ${sum}`)
      ok = false
    }
    barycentric = [weights[0], weights[1], weights[2]]
  }
  let normalOffsetMeters: number | undefined
  if (input.normalOffsetMeters !== undefined) {
    if (
      typeof input.normalOffsetMeters !== 'number'
      || !Number.isFinite(input.normalOffsetMeters)
    ) {
      issues.push(`${label}.normalOffsetMeters must be finite when present`)
      ok = false
    } else {
      normalOffsetMeters = input.normalOffsetMeters
    }
  }
  let topologyDigest: string | undefined
  if (input.topologyDigest !== undefined) {
    if (
      typeof input.topologyDigest !== 'string'
      || !TOPOLOGY_DIGEST_PATTERN.test(input.topologyDigest)
    ) {
      issues.push(`${label}.topologyDigest must be a 16-character lowercase hex digest`)
      ok = false
    } else {
      topologyDigest = input.topologyDigest
    }
  }
  if (!ok || vertexIds === null || barycentric === null) return null
  return {
    partId: input.partId as string,
    faceId: input.faceId as string,
    triangleIndex: input.triangleIndex as number,
    vertexIds,
    barycentric,
    ...(normalOffsetMeters === undefined ? {} : { normalOffsetMeters }),
    ...(topologyDigest === undefined ? {} : { topologyDigest }),
  }
}

function validateLookAtTargetShape(
  input: unknown,
  label: string,
  issues: string[],
): LookAtTarget | null {
  if (!isRecordObject(input)) {
    issues.push(`${label} must be an object`)
    return null
  }
  if (input.kind === 'anchor') {
    const anchor = validateTriangleAnchorRefShape(input.anchor, `${label}.anchor`, issues)
    return anchor === null ? null : { kind: 'anchor', anchor }
  }
  if (input.kind === 'node') {
    if (!nonblankString(input.nodeId)) {
      issues.push(`${label}.nodeId must be a nonblank string`)
      return null
    }
    let offset: Vec3 | undefined
    if (input.offset !== undefined) {
      const parsed = vecIssue(input.offset, `${label}.offset`, issues)
      if (parsed === null) return null
      offset = parsed
    }
    if (
      input.space !== undefined
      && input.space !== 'local'
      && input.space !== 'world'
    ) {
      issues.push(`${label}.space must be 'local' or 'world'`)
      return null
    }
    return {
      kind: 'node',
      nodeId: input.nodeId,
      ...(offset === undefined ? {} : { offset }),
      ...(input.space === undefined ? {} : { space: input.space as 'local' | 'world' }),
    }
  }
  if (input.kind === 'world') {
    const point = vecIssue(input.point, `${label}.point`, issues)
    return point === null ? null : { kind: 'world', point }
  }
  issues.push(`${label}.kind must be 'anchor', 'node' or 'world'`)
  return null
}

const ATTITUDES: readonly PathConstraintAttitude[] = [
  'keep',
  'path',
  'path-banked',
  'look-at',
  'anchor-normal',
]

/** Non-throwing structural validation for one candidate record. */
export function validatePathConstraintRecord(input: unknown): string[] {
  const issues: string[] = []
  if (!isRecordObject(input)) {
    return ['Path constraint record must be an object']
  }
  if (input.version !== PATH_CONSTRAINT_VERSION) {
    issues.push(
      `Path constraint version must be ${PATH_CONSTRAINT_VERSION}; received ${String(input.version)}`,
    )
  }
  if (!nonblankString(input.id)) {
    issues.push('Path constraint id must be a nonblank string')
  }
  if (input.name !== undefined && !nonblankString(input.name)) {
    issues.push('Path constraint name must be a nonblank string when present')
  }
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    issues.push('Path constraint enabled must be a boolean when present')
  }
  if (!nonblankString(input.subjectId)) {
    issues.push('Path constraint subjectId must be a nonblank string')
  }
  if (input.clipId !== undefined && !nonblankString(input.clipId)) {
    issues.push('Path constraint clipId must be a nonblank string when present')
  }
  let forwardAxis: SignedAxis = '+z'
  let upAxis: SignedAxis = '+y'
  if (input.forwardAxis !== undefined) {
    if (!(SIGNED_AXES as readonly string[]).includes(input.forwardAxis as string)) {
      issues.push(`Path constraint forwardAxis must be one of ${SIGNED_AXES.join(', ')}`)
    } else {
      forwardAxis = input.forwardAxis as SignedAxis
    }
  }
  if (input.upAxis !== undefined) {
    if (!(SIGNED_AXES as readonly string[]).includes(input.upAxis as string)) {
      issues.push(`Path constraint upAxis must be one of ${SIGNED_AXES.join(', ')}`)
    } else {
      upAxis = input.upAxis as SignedAxis
    }
  }
  if (axisIndexOf(forwardAxis) === axisIndexOf(upAxis)) {
    issues.push(
      `Path constraint forwardAxis "${forwardAxis}" and upAxis "${upAxis}" must be different axes`,
    )
  }
  const hasPath = input.pathRouteId !== undefined
  if (hasPath && !nonblankString(input.pathRouteId)) {
    issues.push('Path constraint pathRouteId must be a nonblank string when present')
  }
  const hasAnchor = input.anchor !== undefined
  if (hasPath && hasAnchor) {
    issues.push(
      'Path constraint cannot declare both pathRouteId and anchor position drivers; choose one',
    )
  }
  if (hasAnchor) {
    validateTriangleAnchorRefShape(input.anchor, 'Path constraint anchor', issues)
  }
  if (input.pathStartFrame !== undefined) {
    if (
      typeof input.pathStartFrame !== 'number'
      || !Number.isSafeInteger(input.pathStartFrame)
      || input.pathStartFrame < 0
    ) {
      issues.push('Path constraint pathStartFrame must be a non-negative safe integer')
    }
  }
  if (input.pathEndFrame !== undefined) {
    if (
      typeof input.pathEndFrame !== 'number'
      || !Number.isSafeInteger(input.pathEndFrame)
      || input.pathEndFrame < 0
    ) {
      issues.push('Path constraint pathEndFrame must be a non-negative safe integer')
    } else if (
      typeof input.pathStartFrame === 'number'
      && !(input.pathEndFrame > input.pathStartFrame)
    ) {
      issues.push('Path constraint pathEndFrame must exceed pathStartFrame')
    }
  }
  if (input.pathOffset !== undefined) {
    vecIssue(input.pathOffset, 'Path constraint pathOffset', issues)
  }
  const attitude = (input.attitude ?? 'keep') as PathConstraintAttitude
  if (!(ATTITUDES as readonly string[]).includes(attitude)) {
    issues.push(`Path constraint attitude must be one of ${ATTITUDES.join(', ')}`)
  } else {
    if ((attitude === 'path' || attitude === 'path-banked') && !hasPath) {
      issues.push(`Path constraint attitude "${attitude}" requires pathRouteId`)
    }
    if (attitude === 'look-at' && input.lookAt === undefined) {
      issues.push("Path constraint attitude 'look-at' requires a lookAt target")
    }
    if (attitude === 'anchor-normal' && !hasAnchor) {
      issues.push("Path constraint attitude 'anchor-normal' requires an anchor position driver")
    }
  }
  if (input.bank !== undefined) {
    if (!isRecordObject(input.bank)) {
      issues.push('Path constraint bank must be an object with maxDegrees')
    } else if (
      typeof input.bank.maxDegrees !== 'number'
      || !Number.isFinite(input.bank.maxDegrees)
      || !(input.bank.maxDegrees > 0)
      || input.bank.maxDegrees > 90
    ) {
      issues.push('Path constraint bank.maxDegrees must be finite with 0 < maxDegrees <= 90')
    }
  }
  if (input.lookAt !== undefined) {
    validateLookAtTargetShape(input.lookAt, 'Path constraint lookAt', issues)
  }
  if (input.upHint !== undefined && input.upHint !== 'worldY' && input.upHint !== 'baseUp') {
    if (!isRecordObject(input.upHint)) {
      issues.push("Path constraint upHint must be 'worldY', 'baseUp' or {vector}")
    } else {
      vecIssue(input.upHint.vector, 'Path constraint upHint.vector', issues)
    }
  }
  if (input.damping !== undefined) {
    if (attitude === 'keep') {
      issues.push(
        "Path constraint damping requires an attitude driver other than 'keep' (there is no target rotation to damp toward)",
      )
    }
    if (!isRecordObject(input.damping)) {
      issues.push('Path constraint damping must be an object')
    } else {
      const d = input.damping
      if (
        typeof d.lambdaPerSecond !== 'number'
        || !Number.isFinite(d.lambdaPerSecond)
        || !(d.lambdaPerSecond > 0)
      ) {
        issues.push('Path constraint damping.lambdaPerSecond must be finite and positive')
      }
      if (
        d.gridSeconds !== undefined
        && (typeof d.gridSeconds !== 'number'
          || !Number.isFinite(d.gridSeconds)
          || !(d.gridSeconds > 0))
      ) {
        issues.push('Path constraint damping.gridSeconds must be finite and positive when present')
      }
      if (d.carryThroughCuts !== undefined && typeof d.carryThroughCuts !== 'boolean') {
        issues.push('Path constraint damping.carryThroughCuts must be a boolean when present')
      }
    }
  }
  return issues
}

function cloneAnchorRef(anchor: TriangleAnchorRef): TriangleAnchorRef {
  return {
    partId: anchor.partId,
    faceId: anchor.faceId,
    triangleIndex: anchor.triangleIndex,
    vertexIds: [...anchor.vertexIds] as [string, string, string],
    barycentric: [...anchor.barycentric] as [number, number, number],
    ...(anchor.normalOffsetMeters === undefined
      ? {}
      : { normalOffsetMeters: anchor.normalOffsetMeters }),
    ...(anchor.topologyDigest === undefined
      ? {}
      : { topologyDigest: anchor.topologyDigest }),
  }
}

function cloneLookAtTarget(target: LookAtTarget): LookAtTarget {
  if (target.kind === 'anchor') {
    return { kind: 'anchor', anchor: cloneAnchorRef(target.anchor) }
  }
  if (target.kind === 'node') {
    return {
      kind: 'node',
      nodeId: target.nodeId,
      ...(target.offset === undefined ? {} : { offset: cloneVec3(target.offset) }),
      ...(target.space === undefined ? {} : { space: target.space }),
    }
  }
  return { kind: 'world', point: cloneVec3(target.point) }
}

/** Deep clone (optionally under a new stable id); the input is never mutated. */
export function clonePathConstraintRecord(
  record: PathConstraintRecord,
  newId?: string,
  newName?: string,
): PathConstraintRecord {
  const issues = validatePathConstraintRecord(record)
  if (issues.length > 0) {
    throw new PathConstraintError(
      'INVALID_RECORD',
      `Invalid path constraint record: ${issues.join('; ')}`,
    )
  }
  if (newId !== undefined && newId.trim().length === 0) {
    throw new Error('Cloned path constraint id must be nonblank when supplied')
  }
  if (newName !== undefined && newName.trim().length === 0) {
    throw new Error('Cloned path constraint name must be nonblank when supplied')
  }
  return {
    version: PATH_CONSTRAINT_VERSION,
    id: newId ?? record.id,
    ...(record.name === undefined && newName === undefined
      ? {}
      : { name: newName ?? record.name }),
    ...(record.enabled === undefined ? {} : { enabled: record.enabled }),
    subjectId: record.subjectId,
    ...(record.clipId === undefined ? {} : { clipId: record.clipId }),
    ...(record.forwardAxis === undefined ? {} : { forwardAxis: record.forwardAxis }),
    ...(record.upAxis === undefined ? {} : { upAxis: record.upAxis }),
    ...(record.pathRouteId === undefined ? {} : { pathRouteId: record.pathRouteId }),
    ...(record.pathStartFrame === undefined
      ? {}
      : { pathStartFrame: record.pathStartFrame }),
    ...(record.pathEndFrame === undefined ? {} : { pathEndFrame: record.pathEndFrame }),
    ...(record.pathOffset === undefined
      ? {}
      : { pathOffset: cloneVec3(record.pathOffset) }),
    ...(record.anchor === undefined ? {} : { anchor: cloneAnchorRef(record.anchor) }),
    ...(record.attitude === undefined ? {} : { attitude: record.attitude }),
    ...(record.bank === undefined ? {} : { bank: { maxDegrees: record.bank.maxDegrees } }),
    ...(record.lookAt === undefined ? {} : { lookAt: cloneLookAtTarget(record.lookAt) }),
    ...(record.upHint === undefined
      ? {}
      : {
          upHint:
            typeof record.upHint === 'string'
              ? record.upHint
              : { vector: cloneVec3(record.upHint.vector) },
        }),
    ...(record.damping === undefined
      ? {}
      : {
          damping: {
            lambdaPerSecond: record.damping.lambdaPerSecond,
            ...(record.damping.gridSeconds === undefined
              ? {}
              : { gridSeconds: record.damping.gridSeconds }),
            ...(record.damping.carryThroughCuts === undefined
              ? {}
              : { carryThroughCuts: record.damping.carryThroughCuts }),
          },
        }),
  }
}

/** Validate an unknown value into a deep-copied record; throws coded on issues. */
export function normalizePathConstraintRecord(input: unknown): PathConstraintRecord {
  const issues = validatePathConstraintRecord(input)
  if (issues.length > 0) {
    throw new PathConstraintError(
      'INVALID_RECORD',
      `Invalid path constraint record: ${issues.join('; ')}`,
    )
  }
  return clonePathConstraintRecord(input as PathConstraintRecord)
}

/**
 * JSON-safe plain-object shape for persistence. Absent optionals are omitted
 * entirely, so a record without extensions serializes byte-identically.
 */
export function serializePathConstraintRecord(
  record: PathConstraintRecord,
): PathConstraintRecord {
  return normalizePathConstraintRecord(record)
}

/** Inverse of {@link serializePathConstraintRecord}. */
export function deserializePathConstraintRecord(input: unknown): PathConstraintRecord {
  return normalizePathConstraintRecord(input)
}

function collectionRecords(
  collection: PathConstraintCollection,
): readonly PathConstraintRecord[] {
  return collection.constraints ?? []
}

/** Insert a validated clone; rejects duplicate constraint ids. */
export function addPathConstraintToCollection(
  collection: PathConstraintCollection,
  record: PathConstraintRecord,
): PathConstraintCollection {
  const normalized = normalizePathConstraintRecord(record)
  if (collectionRecords(collection).some((entry) => entry.id === normalized.id)) {
    throw new PathConstraintError(
      'DUPLICATE_CONSTRAINT_ID',
      `Path constraint "${normalized.id}" already exists in the collection`,
      { constraintId: normalized.id },
    )
  }
  return { constraints: [...collectionRecords(collection), normalized] }
}

/** Replace the record with the same id; rejects unknown ids. */
export function replacePathConstraintInCollection(
  collection: PathConstraintCollection,
  record: PathConstraintRecord,
): PathConstraintCollection {
  const normalized = normalizePathConstraintRecord(record)
  const records = collectionRecords(collection)
  const index = records.findIndex((entry) => entry.id === normalized.id)
  if (index < 0) {
    throw new Error(`Path constraint "${normalized.id}" is not in the collection`)
  }
  const next = [...records]
  next[index] = normalized
  return { constraints: next }
}

/**
 * Remove a record by id. Removing the last record omits the `constraints`
 * key entirely (`{}`), preserving the legacy document shape.
 */
export function removePathConstraintFromCollection(
  collection: PathConstraintCollection,
  constraintId: string,
): PathConstraintCollection {
  const records = collectionRecords(collection)
  if (!records.some((entry) => entry.id === constraintId)) {
    throw new Error(`Path constraint "${constraintId}" is not in the collection`)
  }
  const next = records.filter((entry) => entry.id !== constraintId)
  return next.length === 0 ? {} : { constraints: next }
}

/** Look up a record in a collection (undefined when absent). */
export function getPathConstraint(
  collection: PathConstraintCollection,
  constraintId: string,
): PathConstraintRecord | undefined {
  return collectionRecords(collection).find((entry) => entry.id === constraintId)
}

/**
 * Records scoped to one clip (1.17 wiring): unscoped records apply to
 * every clip; `clipId`-scoped records only to their named clip.
 */
export function pathConstraintsForClip(
  records: readonly PathConstraintRecord[],
  clipId: string,
): PathConstraintRecord[] {
  return records.filter((record) => record.clipId === undefined || record.clipId === clipId)
}

/**
 * Node ids a record references (subject, anchor parts, look-at node):
 * the delete-pruning / remap surface (1.17 wiring). Route ids are NOT
 * node ids and are covered by {@link PathConstraintRecord.pathRouteId}.
 */
export function pathConstraintReferencedNodeIds(
  record: PathConstraintRecord,
): readonly string[] {
  const ids = new Set<string>([record.subjectId])
  if (record.anchor !== undefined) ids.add(record.anchor.partId)
  if (record.lookAt?.kind === 'anchor') ids.add(record.lookAt.anchor.partId)
  if (record.lookAt?.kind === 'node') ids.add(record.lookAt.nodeId)
  return [...ids]
}

function remapAnchorPartId(
  anchor: TriangleAnchorRef,
  remap: ReadonlyMap<string, string>,
): TriangleAnchorRef {
  const partId = remap.get(anchor.partId) ?? anchor.partId
  if (partId === anchor.partId) return cloneAnchorRef(anchor)
  return {
    ...cloneAnchorRef(anchor),
    partId,
    ...(anchor.topologyDigest === undefined
      ? {}
      : {
          topologyDigest: pathConstraintTopologyDigest(
            partId,
            anchor.faceId,
            anchor.vertexIds,
          ),
        }),
  }
}

/**
 * Remap every node reference (subject / anchor part / look-at node) of
 * one record through `remap` (1.17 wiring clone lifecycle). Anchor
 * topology digests are re-witnessed for the new part id so a remapped
 * anchor still validates against the copied part's topology. The input
 * is never mutated.
 */
export function remapPathConstraintNodeIds(
  record: PathConstraintRecord,
  remap: ReadonlyMap<string, string>,
): PathConstraintRecord {
  const cloned = clonePathConstraintRecord(record)
  const subjectId = remap.get(cloned.subjectId) ?? cloned.subjectId
  return {
    ...cloned,
    subjectId,
    ...(cloned.anchor === undefined
      ? {}
      : { anchor: remapAnchorPartId(cloned.anchor, remap) }),
    ...(cloned.lookAt === undefined
      ? {}
      : {
          lookAt:
            cloned.lookAt.kind === 'anchor'
              ? { kind: 'anchor' as const, anchor: remapAnchorPartId(cloned.lookAt.anchor, remap) }
              : cloned.lookAt.kind === 'node'
                ? {
                    ...cloned.lookAt,
                    nodeId: remap.get(cloned.lookAt.nodeId) ?? cloned.lookAt.nodeId,
                  }
                : cloned.lookAt,
        }),
  }
}

export interface PathConstraintSummary {
  readonly id: string
  readonly subjectId: string
  readonly version: number
  readonly enabled: boolean
  readonly attitude: PathConstraintAttitude
  readonly positionDriver: 'path' | 'anchor' | 'base'
  readonly routeId: string | null
  readonly anchoredPartId: string | null
  readonly damped: boolean
}

/** Bounded deterministic summary of a record (readback-safe). */
export function pathConstraintSummary(record: PathConstraintRecord): PathConstraintSummary {
  const normalized = normalizePathConstraintRecord(record)
  return {
    id: normalized.id,
    subjectId: normalized.subjectId,
    version: normalized.version,
    enabled: normalized.enabled !== false,
    attitude: normalized.attitude ?? 'keep',
    positionDriver:
      normalized.pathRouteId !== undefined
        ? 'path'
        : normalized.anchor !== undefined
          ? 'anchor'
          : 'base',
    routeId: normalized.pathRouteId ?? null,
    anchoredPartId: normalized.anchor?.partId ?? null,
    damped: normalized.damping !== undefined,
  }
}

/* ------------------------------------------------------------------------
 * Stable triangle anchors: capture, topology witness, world resolution
 * ---------------------------------------------------------------------- */

/** FNV-1a 64-bit digest (same scheme as the curved-armor topology witness). */
export function pathConstraintTopologyDigest(
  partId: string,
  faceId: string,
  vertexIds: readonly string[],
): string {
  const text = JSON.stringify({ partId, faceId, vertexIds: [...vertexIds] })
  let hash = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  const mask = 0xffffffffffffffffn
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index) & 0xff)
    hash = (hash * prime) & mask
    // Fold the high byte too so non-ASCII ids still distinguish.
    hash ^= BigInt((text.charCodeAt(index) >> 8) & 0xff)
    hash = (hash * prime) & mask
  }
  return hash.toString(16).padStart(16, '0')
}

function fanTriangleVertexIds(
  face: Face,
  triangleIndex: number,
): readonly [string, string, string] | null {
  const ids = face.vertexIds
  if (triangleIndex < 0 || triangleIndex + 2 >= ids.length) return null
  const a = ids[0]
  const b = ids[triangleIndex + 1]
  const c = ids[triangleIndex + 2]
  if (a === undefined || b === undefined || c === undefined) return null
  return [a, b, c]
}

export interface CaptureTriangleAnchorOptions {
  readonly faceId: string
  readonly triangleIndex: number
  readonly barycentric: readonly [number, number, number]
  readonly normalOffsetMeters?: number
}

/**
 * Capture a stable anchor ref from a part's current topology (fan triangle,
 * vertex-id witness, topology digest). Barycentric weights must be
 * non-negative and sum to 1.
 */
export function captureTriangleAnchor(
  part: PartRecord,
  options: CaptureTriangleAnchorOptions,
): TriangleAnchorRef {
  const face = part.mesh.faces.find((candidate) => candidate.id === options.faceId)
  if (face === undefined) {
    throw new PathConstraintError(
      'ANCHOR_MISSING_FACE',
      `Cannot capture anchor: part "${part.id}" has no face "${options.faceId}"`,
    )
  }
  const vertexIds = fanTriangleVertexIds(face, options.triangleIndex)
  if (vertexIds === null) {
    throw new PathConstraintError(
      'ANCHOR_TRIANGLE_MISSING',
      `Cannot capture anchor: face "${options.faceId}" of part "${part.id}" has no fan triangle ${options.triangleIndex}`,
    )
  }
  const [w0, w1, w2] = options.barycentric
  if (
    ![w0, w1, w2].every(Number.isFinite)
    || w0 < -1e-9
    || w1 < -1e-9
    || w2 < -1e-9
    || Math.abs(w0 + w1 + w2 - 1) > 1e-6
  ) {
    throw new PathConstraintError(
      'INVALID_RECORD',
      `Cannot capture anchor: barycentric weights [${w0}, ${w1}, ${w2}] must be non-negative and sum to 1`,
    )
  }
  if (
    options.normalOffsetMeters !== undefined
    && !Number.isFinite(options.normalOffsetMeters)
  ) {
    throw new PathConstraintError(
      'INVALID_RECORD',
      'Cannot capture anchor: normalOffsetMeters must be finite',
    )
  }
  const positions = new Map(part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]))
  for (const vertexId of vertexIds) {
    if (!positions.has(vertexId)) {
      throw new PathConstraintError(
        'ANCHOR_VERTEX_MISSING',
        `Cannot capture anchor: face "${options.faceId}" references missing vertex "${vertexId}" on part "${part.id}"`,
      )
    }
  }
  return {
    partId: part.id,
    faceId: options.faceId,
    triangleIndex: options.triangleIndex,
    vertexIds: [...vertexIds] as [string, string, string],
    barycentric: [w0, w1, w2],
    ...(options.normalOffsetMeters === undefined
      ? {}
      : { normalOffsetMeters: options.normalOffsetMeters }),
    topologyDigest: pathConstraintTopologyDigest(part.id, options.faceId, vertexIds),
  }
}

type AnchorCheckResult =
  | {
      readonly ok: true
      readonly part: PartRecord
      readonly localPoint: Vec3
      readonly localNormal: Vec3
    }
  | {
      readonly ok: false
      readonly code: PathConstraintErrorCode
      readonly message: string
    }

/**
 * Validate an anchor against the document's *current* topology and compute
 * its support-local point/normal. Any topology drift (missing part/face,
 * vanished fan triangle, changed vertex ids, digest mismatch, missing
 * vertex, degenerate triangle) is a coded failure — never a retarget.
 */
function checkTriangleAnchorLocal(
  anchor: TriangleAnchorRef,
  document: ProjectDocument,
): AnchorCheckResult {
  const part = document.parts.find((candidate) => candidate.id === anchor.partId)
  if (part === undefined) {
    return {
      ok: false,
      code: 'UNKNOWN_ANCHOR_PART',
      message: `Anchor part "${anchor.partId}" is not in the document (missing or not a part)`,
    }
  }
  const face = part.mesh.faces.find((candidate) => candidate.id === anchor.faceId)
  if (face === undefined) {
    return {
      ok: false,
      code: 'ANCHOR_MISSING_FACE',
      message: `Anchor face "${anchor.faceId}" no longer exists on part "${anchor.partId}"`,
    }
  }
  const currentVertexIds = fanTriangleVertexIds(face, anchor.triangleIndex)
  if (currentVertexIds === null) {
    return {
      ok: false,
      code: 'ANCHOR_TRIANGLE_MISSING',
      message: `Anchor fan triangle ${anchor.triangleIndex} no longer exists on face "${anchor.faceId}" of part "${anchor.partId}"`,
    }
  }
  if (
    currentVertexIds[0] !== anchor.vertexIds[0]
    || currentVertexIds[1] !== anchor.vertexIds[1]
    || currentVertexIds[2] !== anchor.vertexIds[2]
  ) {
    return {
      ok: false,
      code: 'ANCHOR_TOPOLOGY_CHANGED',
      message:
        `Anchor topology changed on face "${anchor.faceId}" of part "${anchor.partId}": `
        + `saved triangle [${anchor.vertexIds.join(', ')}], current fan triangle [${currentVertexIds.join(', ')}]`,
    }
  }
  if (
    anchor.topologyDigest !== undefined
    && anchor.topologyDigest
      !== pathConstraintTopologyDigest(anchor.partId, anchor.faceId, currentVertexIds)
  ) {
    return {
      ok: false,
      code: 'ANCHOR_TOPOLOGY_CHANGED',
      message:
        `Anchor topology digest mismatch on face "${anchor.faceId}" of part "${anchor.partId}": `
        + 'the recorded triangle witness no longer matches the current topology',
    }
  }
  const positions = new Map(part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]))
  const corners: Vec3[] = []
  for (const vertexId of currentVertexIds) {
    const position = positions.get(vertexId)
    if (position === undefined) {
      return {
        ok: false,
        code: 'ANCHOR_VERTEX_MISSING',
        message: `Anchor vertex "${vertexId}" is missing from part "${anchor.partId}"`,
      }
    }
    corners.push(position)
  }
  const [a, b, c] = corners as [Vec3, Vec3, Vec3]
  const normalRaw = cross(sub(b, a), sub(c, a))
  const normal = normalizeVecOrNull(normalRaw)
  if (normal === null) {
    return {
      ok: false,
      code: 'ANCHOR_DEGENERATE',
      message: `Anchor triangle ${anchor.triangleIndex} on face "${anchor.faceId}" of part "${anchor.partId}" is degenerate (zero area)`,
    }
  }
  const [w0, w1, w2] = anchor.barycentric
  const onSurface = {
    x: a.x * w0 + b.x * w1 + c.x * w2,
    y: a.y * w0 + b.y * w1 + c.y * w2,
    z: a.z * w0 + b.z * w1 + c.z * w2,
  }
  const localPoint = add(onSurface, scaleVec(normal, anchor.normalOffsetMeters ?? 0))
  return { ok: true, part, localPoint, localNormal: normal }
}

/** Non-throwing topology validation for one anchor (issue string or null). */
export function validateTriangleAnchorRef(
  anchor: TriangleAnchorRef,
  document: ProjectDocument,
): string | null {
  const result = checkTriangleAnchorLocal(anchor, document)
  return result.ok ? null : result.message
}

export interface ResolvedTriangleAnchor {
  readonly worldPoint: Vec3
  readonly worldNormal: Vec3
  readonly partId: string
}

/**
 * Resolve an anchor to world space under the currently resolved pose
 * overrides. Throws a coded {@link PathConstraintError} on any topology
 * drift (see {@link checkTriangleAnchorLocal}).
 */
export function resolveTriangleAnchorWorld(
  anchor: TriangleAnchorRef,
  document: ProjectDocument,
  poseOverrides?: PoseOverrideMap,
): ResolvedTriangleAnchor {
  const checked = checkTriangleAnchorLocal(anchor, document)
  if (!checked.ok) {
    throw new PathConstraintError(checked.code, checked.message)
  }
  const matrix = createNodeWorldMatrix(checked.part, document, poseOverrides)
  const worldPoint = new THREE.Vector3(
    checked.localPoint.x,
    checked.localPoint.y,
    checked.localPoint.z,
  ).applyMatrix4(matrix)
  const normalMatrix = new THREE.Matrix3().getNormalMatrix(matrix)
  const worldNormal = new THREE.Vector3(
    checked.localNormal.x,
    checked.localNormal.y,
    checked.localNormal.z,
  )
    .applyMatrix3(normalMatrix)
    .normalize()
  return {
    worldPoint: { x: worldPoint.x, y: worldPoint.y, z: worldPoint.z },
    worldNormal: { x: worldNormal.x, y: worldNormal.y, z: worldNormal.z },
    partId: checked.part.id,
  }
}

/* ------------------------------------------------------------------------
 * Document hierarchy + dependency graph
 * ---------------------------------------------------------------------- */

function findAnyNode(
  document: ProjectDocument,
  nodeId: string,
): { readonly id: string; readonly parentGroupId: string | null } | undefined {
  return (
    document.parts.find((part) => part.id === nodeId)
    ?? document.groups.find((group) => group.id === nodeId)
  )
}

/** Ancestor-or-self test over `parentGroupId` links (cycle-safe). */
export function isAncestorOrSelfOf(
  ancestorId: string,
  nodeId: string,
  document: ProjectDocument,
): boolean {
  const visited = new Set<string>()
  let current: string | null = nodeId
  while (current !== null) {
    if (current === ancestorId) return true
    if (visited.has(current)) return false
    visited.add(current)
    current = findAnyNode(document, current)?.parentGroupId ?? null
  }
  return false
}

interface ConstraintDependencies {
  /** Observed node ids (must resolve first when they are subjects). */
  readonly observedNodeIds: readonly string[]
}

function dependenciesOf(
  record: PathConstraintRecord,
  routesById: ReadonlyMap<string, BezierPathRecord>,
): ConstraintDependencies {
  const observed = new Set<string>()
  if (record.pathRouteId !== undefined) {
    const route = routesById.get(record.pathRouteId)
    if (route !== undefined && route.space === 'local' && route.parentId !== undefined) {
      observed.add(route.parentId)
    }
  }
  if (record.anchor !== undefined) observed.add(record.anchor.partId)
  if (record.lookAt !== undefined) {
    if (record.lookAt.kind === 'anchor') observed.add(record.lookAt.anchor.partId)
    if (record.lookAt.kind === 'node') observed.add(record.lookAt.nodeId)
  }
  return { observedNodeIds: [...observed] }
}

function activeRecords(
  constraints: readonly PathConstraintRecord[],
): PathConstraintRecord[] {
  return constraints.filter((record) => record.enabled !== false)
}

/**
 * Validate a constraint set against a document (and route collection when
 * supplied): shapes, duplicate ids/subjects, unknown references, anchor
 * topology, dependency cycles and the observes-descendant rule. Returns the
 * issue list (never throws); {@link preflightPathConstraints} throws coded.
 */
export function validatePathConstraintRecords(
  constraints: readonly PathConstraintRecord[],
  document?: ProjectDocument,
  routes?: readonly BezierPathRecord[],
): string[] {
  const issues: string[] = []
  if (constraints.length > MAX_PATH_CONSTRAINTS) {
    issues.push(
      `Path constraints accept at most ${MAX_PATH_CONSTRAINTS} records; received ${constraints.length}`,
    )
  }
  const routesById = new Map<string, BezierPathRecord>()
  if (routes !== undefined) {
    for (const route of routes) routesById.set(route.id, route)
  }
  const ids = new Set<string>()
  const subjects = new Set<string>()
  for (const record of constraints) {
    issues.push(...validatePathConstraintRecord(record).map((issue) => `[${record.id}] ${issue}`))
  }
  const active = activeRecords(constraints)
  for (const record of active) {
    if (ids.has(record.id)) {
      issues.push(`Path constraint id "${record.id}" is duplicated`)
    }
    ids.add(record.id)
    if (subjects.has(record.subjectId)) {
      issues.push(
        `Path constraint subject "${record.subjectId}" has more than one active writer (record "${record.id}")`,
      )
    }
    subjects.add(record.subjectId)
  }
  if (document !== undefined) {
    for (const record of active) {
      if (findAnyNode(document, record.subjectId) === undefined) {
        issues.push(`[${record.id}] subject "${record.subjectId}" is not in the document`)
      }
      if (
        record.clipId !== undefined
        && !document.clips.some((clip) => clip.id === record.clipId)
      ) {
        issues.push(`[${record.id}] clip "${record.clipId}" is not in the document`)
      }
      if (routes !== undefined && record.pathRouteId !== undefined) {
        const route = routesById.get(record.pathRouteId)
        if (route === undefined) {
          issues.push(`[${record.id}] route "${record.pathRouteId}" is not in the route collection`)
        } else if (route.space === 'local') {
          if (route.parentId === undefined || findAnyNode(document, route.parentId) === undefined) {
            issues.push(
              `[${record.id}] local route "${route.id}" parent "${route.parentId ?? ''}" is not in the document`,
            )
          }
        }
      }
      if (record.anchor !== undefined) {
        const anchorIssue = validateTriangleAnchorRef(record.anchor, document)
        if (anchorIssue !== null) issues.push(`[${record.id}] ${anchorIssue}`)
      }
      if (record.lookAt !== undefined) {
        if (record.lookAt.kind === 'anchor') {
          const anchorIssue = validateTriangleAnchorRef(record.lookAt.anchor, document)
          if (anchorIssue !== null) issues.push(`[${record.id}] lookAt ${anchorIssue}`)
        } else if (record.lookAt.kind === 'node') {
          if (findAnyNode(document, record.lookAt.nodeId) === undefined) {
            issues.push(`[${record.id}] lookAt node "${record.lookAt.nodeId}" is not in the document`)
          }
        }
      }
    }
    // Dependency-order checks (cycles and the observes-descendant rule).
    try {
      orderPathConstraints(active, document, routesById)
    } catch (error) {
      issues.push(error instanceof Error ? error.message : String(error))
    }
  }
  return issues
}

/**
 * Deterministic topological order of active records (dependencies first;
 * ties keep input order). Throws coded on cycles and on a subject observing
 * its own descendant (which would constrain an ancestor through its sampled
 * child). Exported for preflight/readback; resolution uses the same order.
 */
export function orderPathConstraints(
  records: readonly PathConstraintRecord[],
  document: ProjectDocument,
  routesById: ReadonlyMap<string, BezierPathRecord> = new Map(),
): PathConstraintRecord[] {
  const active = activeRecords(records)
  const bySubject = new Map<string, PathConstraintRecord>()
  for (const record of active) {
    if (bySubject.has(record.subjectId)) {
      throw new PathConstraintError(
        'DUPLICATE_SUBJECT',
        `Path constraint subject "${record.subjectId}" has more than one active writer (record "${record.id}")`,
        { constraintId: record.id, subjectId: record.subjectId },
      )
    }
    bySubject.set(record.subjectId, record)
  }
  const dependencies = new Map<string, Set<string>>()
  const addSubjectAndAncestorSubjects = (
    target: Set<string>,
    nodeId: string,
  ): void => {
    const visited = new Set<string>()
    let current: string | null = nodeId
    while (current !== null && !visited.has(current)) {
      visited.add(current)
      if (bySubject.has(current)) target.add(current)
      current = findAnyNode(document, current)?.parentGroupId ?? null
    }
  }
  for (const record of active) {
    const deps = dependenciesOf(record, routesById)
    const subjectDeps = new Set<string>()
    for (const observedId of deps.observedNodeIds) {
      if (isAncestorOrSelfOf(record.subjectId, observedId, document)) {
        throw new PathConstraintError(
          'CONSTRAINT_OBSERVES_DESCENDANT',
          `Path constraint "${record.id}" subject "${record.subjectId}" observes `
            + `"${observedId}", which is the subject itself or its descendant; a node may `
            + 'observe its parent but may never constrain an ancestor through its own sampled child',
          { constraintId: record.id, subjectId: record.subjectId },
        )
      }
      // The observed node's world pose depends on its own constraint (when
      // it is a subject) and on every constrained ancestor above it.
      addSubjectAndAncestorSubjects(subjectDeps, observedId)
    }
    // The subject's own world pose depends on constrained ancestors (e.g. a
    // gimbal lamp observing a static hull anchor still resolves after the
    // path-driven pod that carries it).
    const parentId = findAnyNode(document, record.subjectId)?.parentGroupId ?? null
    if (parentId !== null) addSubjectAndAncestorSubjects(subjectDeps, parentId)
    dependencies.set(record.subjectId, subjectDeps)
  }
  const order: PathConstraintRecord[] = []
  const emitted = new Set<string>()
  const remaining = new Map(bySubject)
  while (remaining.size > 0) {
    let progressed = false
    for (const record of active) {
      if (!remaining.has(record.subjectId)) continue
      const deps = dependencies.get(record.subjectId) as Set<string>
      if ([...deps].every((dep) => emitted.has(dep))) {
        order.push(record)
        emitted.add(record.subjectId)
        remaining.delete(record.subjectId)
        progressed = true
      }
    }
    if (!progressed) {
      const cycle = [...remaining.keys()].join(', ')
      throw new PathConstraintError(
        'CONSTRAINT_CYCLE',
        `Path constraint dependency cycle among subject(s): ${cycle}`,
      )
    }
  }
  return order
}

/** Throwing preflight: coded refusal for any structural defect in the set. */
export function preflightPathConstraints(
  constraints: readonly PathConstraintRecord[],
  document: ProjectDocument,
  routes?: readonly BezierPathRecord[],
): void {
  if (constraints.length > MAX_PATH_CONSTRAINTS) {
    throw new PathConstraintError(
      'CONSTRAINT_BUDGET_EXCEEDED',
      `Path constraints accept at most ${MAX_PATH_CONSTRAINTS} records; received ${constraints.length}`,
    )
  }
  const routesById = new Map<string, BezierPathRecord>()
  for (const route of routes ?? []) routesById.set(route.id, route)
  const seenIds = new Set<string>()
  for (const record of constraints) {
    const issues = validatePathConstraintRecord(record)
    if (issues.length > 0) {
      throw new PathConstraintError(
        'INVALID_RECORD',
        `Invalid path constraint "${record.id}": ${issues.join('; ')}`,
        { constraintId: record.id, subjectId: record.subjectId },
      )
    }
    if (seenIds.has(record.id) && record.enabled !== false) {
      throw new PathConstraintError(
        'DUPLICATE_CONSTRAINT_ID',
        `Path constraint id "${record.id}" is duplicated`,
        { constraintId: record.id },
      )
    }
    seenIds.add(record.id)
  }
  const active = activeRecords(constraints)
  for (const record of active) {
    if (findAnyNode(document, record.subjectId) === undefined) {
      throw new PathConstraintError(
        'UNKNOWN_SUBJECT',
        `Path constraint "${record.id}" subject "${record.subjectId}" is not in the document`,
        { constraintId: record.id, subjectId: record.subjectId },
      )
    }
    if (
      record.clipId !== undefined
      && !document.clips.some((clip) => clip.id === record.clipId)
    ) {
      throw new PathConstraintError(
        'UNKNOWN_CLIP',
        `Path constraint "${record.id}" is scoped to unknown clip "${record.clipId}"`,
        { constraintId: record.id, subjectId: record.subjectId },
      )
    }
    if (record.pathRouteId !== undefined) {
      const route = routesById.get(record.pathRouteId)
      if (route === undefined) {
        throw new PathConstraintError(
          'ROUTE_MISSING',
          `Path constraint "${record.id}" references unknown route "${record.pathRouteId}"`,
          { constraintId: record.id, subjectId: record.subjectId },
        )
      }
      if (
        route.space === 'local'
        && (route.parentId === undefined || findAnyNode(document, route.parentId) === undefined)
      ) {
        throw new PathConstraintError(
          'UNKNOWN_TARGET_NODE',
          `Path constraint "${record.id}" local route "${route.id}" parent "${route.parentId ?? ''}" is not in the document`,
          { constraintId: record.id, subjectId: record.subjectId },
        )
      }
    }
    const anchorsToCheck: TriangleAnchorRef[] = []
    if (record.anchor !== undefined) anchorsToCheck.push(record.anchor)
    if (record.lookAt?.kind === 'anchor') anchorsToCheck.push(record.lookAt.anchor)
    for (const anchor of anchorsToCheck) {
      const checked = checkTriangleAnchorLocal(anchor, document)
      if (!checked.ok) {
        throw new PathConstraintError(checked.code, `[${record.id}] ${checked.message}`, {
          constraintId: record.id,
          subjectId: record.subjectId,
        })
      }
    }
    if (record.lookAt?.kind === 'node') {
      if (findAnyNode(document, record.lookAt.nodeId) === undefined) {
        throw new PathConstraintError(
          'UNKNOWN_TARGET_NODE',
          `Path constraint "${record.id}" lookAt node "${record.lookAt.nodeId}" is not in the document`,
          { constraintId: record.id, subjectId: record.subjectId },
        )
      }
    }
  }
  // Cycle + observes-descendant + duplicate-subject refusal (coded).
  orderPathConstraints(active, document, routesById)
}

/* ------------------------------------------------------------------------
 * Resolver input / result
 * ---------------------------------------------------------------------- */

export interface ResolvePathConstraintsInput {
  readonly document: ProjectDocument
  readonly constraints: readonly PathConstraintRecord[]
  /** Route collection referenced by `pathRouteId` (required when used). */
  readonly routes?: readonly BezierPathRecord[]
  /** Sampled base/layered poses at `frame` (subjects fall back to rest). */
  readonly basePoses: ReadonlyMap<string, SampledNodePose>
  /** Absolute sample frame on the clip clock; finite and >= 0. */
  readonly frame: number
  /** Authored clip rate (default legacy 24 via `clipClock`). */
  readonly fps?: number
  /** Clip end frame: timing fallback for routes without a distance curve. */
  readonly endFrame?: number
  /** Authored cut frames bounding damped segments (default: frame 0 only). */
  readonly cutFrames?: readonly number[]
  /** Document revision fencing checkpoints (default `''`). */
  readonly revision?: string
  /** Prior revision-scoped damped checkpoints (mismatches are ignored). */
  readonly checkpoints?: readonly DampedCheckpoint[]
  /**
   * Base-pose sampler for damped replay at other frames. Required whenever
   * any active record declares damping (replay otherwise cannot be exact).
   */
  readonly sampleBasePoses?: (frame: number) => ReadonlyMap<string, SampledNodePose>
}

export interface PathConstraintResolutionDetail {
  readonly constraintId: string
  readonly subjectId: string
  readonly attitude: PathConstraintAttitude
  /** Path distance/speed in authored route space, when path-driven. */
  readonly distanceMeters?: number
  readonly speedMetersPerSecond?: number
  /** Signed bank in degrees (positive = into a right-hand turn), when banked. */
  readonly bankDegrees?: number
  /** World-space eye-to-target range for look-at, when aimed. */
  readonly aimDistanceMeters?: number
  /** Resolved anchor world point, when anchor-driven. */
  readonly anchorPointWorld?: Vec3
}

export interface ResolvePathConstraintsResult {
  /** Pose overrides: sampled base poses with constrained subjects replaced. */
  readonly poses: PoseOverrideMap
  /** Constraint ids in dependency (resolution) order. */
  readonly order: readonly string[]
  readonly diagnostics: readonly PathConstraintDiagnostic[]
  readonly details: readonly PathConstraintResolutionDetail[]
  /** Fresh revision-scoped checkpoints for damped subjects at this sample. */
  readonly checkpoints: readonly DampedCheckpoint[]
}

/* ------------------------------------------------------------------------
 * Internal resolution machinery
 * ---------------------------------------------------------------------- */

interface InternalPose {
  position: Vec3
  rotation: Quaternion
  scale?: Vec3
}

interface InternalDetail {
  desiredWorldRotation?: Quaternion
  distanceMeters?: number
  speedMetersPerSecond?: number
  bankDegrees?: number
  aimDistanceMeters?: number
  anchorPointWorld?: Vec3
}

interface InternalOptions {
  /** Subjects whose attitude uses the raw (undamped) driver this pass. */
  readonly rawFor?: ReadonlySet<string>
  readonly diagnostics?: PathConstraintDiagnostic[]
  readonly depth: number
}

interface ResolveContext {
  readonly document: ProjectDocument
  readonly ordered: readonly PathConstraintRecord[]
  readonly routesById: ReadonlyMap<string, BezierPathRecord>
  readonly evaluators: Map<string, BezierRouteEvaluator>
  readonly curves: Map<string, readonly import('./bezierRoutes').BezierDistanceKey[]>
  readonly fps: number
  readonly endFrame?: number
  readonly cutFrames: readonly number[]
  readonly revision: string
  readonly checkpoints: readonly DampedCheckpoint[]
  readonly sampleBasePoses?: (frame: number) => ReadonlyMap<string, SampledNodePose>
  dampedStepsUsed: number
  /**
   * F3 (1.16/1.17): memoized damped replays for this resolution, keyed by
   * constraint + frame + raw-subject signature. Without it, N damped
   * constraints replay each other's subgraphs per grid step (budget
   * collapse); with it each distinct replay runs once.
   */
  readonly dampedMemo: Map<string, { readonly outcome: DampedOutcome; readonly diagnostics: readonly PathConstraintDiagnostic[] }>
  /**
   * F3 chaining: latest produced checkpoint per (constraint, raw-subject
   * signature), used to seed later replays in the same resolution so
   * ascending grid frames cost O(1) steps instead of O(grid) each.
   */
  readonly dampedCheckpointMemo: Map<string, DampedCheckpoint>
}

const MAX_DAMPED_DEPTH = 4

function restPoseOf(
  document: ProjectDocument,
  nodeId: string,
): SampledNodePose {
  const node =
    document.parts.find((part) => part.id === nodeId)
    ?? document.groups.find((group) => group.id === nodeId)
  if (node === undefined) {
    throw new PathConstraintError(
      'UNKNOWN_SUBJECT',
      `Path constraint subject "${nodeId}" is not in the document`,
      { subjectId: nodeId },
    )
  }
  return {
    position: cloneVec3(node.position),
    rotation: normalizeQuaternion(node.rotation),
    scale: cloneVec3(node.scale),
  }
}

function basePoseAt(
  context: ResolveContext,
  basePoses: ReadonlyMap<string, SampledNodePose>,
  nodeId: string,
): SampledNodePose {
  const sampled = basePoses.get(nodeId)
  if (sampled !== undefined) {
    return {
      position: cloneVec3(sampled.position),
      rotation: normalizeQuaternion(sampled.rotation),
      ...(sampled.scale === undefined ? {} : { scale: cloneVec3(sampled.scale) }),
    }
  }
  return restPoseOf(context.document, nodeId)
}

function requireRepresentableParent(
  parentWorld: THREE.Matrix4,
  record: PathConstraintRecord,
): void {
  const analysis = analyzeWorldMatrix(parentWorld)
  if (analysis.trs !== null) return
  const diagnostic = analysis.diagnostic ?? 'nonrepresentable parent world matrix'
  if (diagnostic.includes('degenerate')) {
    throw new PathConstraintError(
      'PARENT_DEGENERATE',
      `Path constraint "${record.id}" subject "${record.subjectId}": parent world transform is degenerate (${diagnostic})`,
      { constraintId: record.id, subjectId: record.subjectId },
    )
  }
  throw new PathConstraintError(
    'PARENT_SHEAR',
    `Path constraint "${record.id}" subject "${record.subjectId}": parent world transform `
      + `cannot be represented as TRS (${diagnostic}); refusing to invent a sheared local pose`,
    { constraintId: record.id, subjectId: record.subjectId },
  )
}

/**
 * Pull a desired world basis back into the subject's parent space. Forward
 * is preserved exactly (the pulled-back forward column is parallel to the
 * desired forward after the parent linear map), so aim and range stay
 * undistorted under negative/non-uniform orthogonal parent scales; up is
 * orthonormalized against it in parent space.
 *
 * F1 (1.16/1.17): the subject's OWN scale also flips its world columns —
 * world column `a` is `sign(subjectScale[a])` times the rotated parent-space
 * column — so each pulled-back column is re-signed by the subject scale
 * sign on its axis (`subjectScaleSigns`, indexed x/y/z). Without this a
 * subject scaled `(-1, 1, 1)` aimed its mirrored axis exactly backwards.
 */
function pullBackWorldRotation(
  parentWorld: THREE.Matrix4,
  desiredWorldCols: readonly [Vec3, Vec3, Vec3],
  forwardAxis: SignedAxis,
  upAxis: SignedAxis,
  subjectScaleSigns: readonly [number, number, number] = [1, 1, 1],
): Quaternion {
  const inverse = parentWorld.clone().invert()
  const pull = (v: Vec3): Vec3 => {
    // Directions use the linear part only (never the translation).
    const out = new THREE.Vector3(v.x, v.y, v.z).transformDirection(inverse)
    return { x: out.x, y: out.y, z: out.z }
  }
  const fIdx = axisIndexOf(forwardAxis)
  const uIdx = axisIndexOf(upAxis)
  const rawForward = pull(desiredWorldCols[fIdx])
  const forwardUnit = normalizeVecOrNull(rawForward)
  if (forwardUnit === null) {
    throw new Error('Parent-space pull-back produced a degenerate forward axis')
  }
  const forwardLocal = scaleVec(forwardUnit, subjectScaleSigns[fIdx])
  const rawUp = scaleVec(pull(desiredWorldCols[uIdx]), subjectScaleSigns[uIdx])
  const upLocalRaw = sub(rawUp, scaleVec(forwardLocal, dot(rawUp, forwardLocal)))
  const upLocal = normalizeVecOrNull(upLocalRaw)
  if (upLocal === null) {
    throw new Error('Parent-space pull-back produced a degenerate up axis')
  }
  // desiredWorldCols are already the signed local-axis columns in world
  // space; complete the pulled-back pair directly (no re-signing).
  const cols: Vec3[] = [
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
  ]
  cols[fIdx] = forwardLocal
  cols[uIdx] = upLocal
  const rIdx = 3 - fIdx - uIdx
  const candidate = cross(cols[fIdx], cols[uIdx])
  const trial: Vec3[] = [...cols]
  trial[rIdx] = candidate
  const det = dot(trial[0], cross(trial[1], trial[2]))
  cols[rIdx] = det >= 0 ? candidate : scaleVec(candidate, -1)
  return quaternionFromBasisColumns(cols as [Vec3, Vec3, Vec3])
}

function worldPointToParentSpace(
  parentWorld: THREE.Matrix4,
  worldPoint: Vec3,
): Vec3 {
  const inverse = parentWorld.clone().invert()
  const out = new THREE.Vector3(worldPoint.x, worldPoint.y, worldPoint.z).applyMatrix4(inverse)
  return { x: out.x, y: out.y, z: out.z }
}

/** Transform a direction by a matrix linear part (normalized). */
function transformDirection(matrix: THREE.Matrix4, direction: Vec3): Vec3 {
  const out = new THREE.Vector3(direction.x, direction.y, direction.z)
    .transformDirection(matrix)
  return { x: out.x, y: out.y, z: out.z }
}

interface PathFrameWorld {
  readonly pointWorld: Vec3
  readonly forwardWorld: Vec3
  readonly upWorld: Vec3
  readonly rightWorld: Vec3
  readonly distanceMeters: number
  readonly speedMetersPerSecond: number
  readonly bankDegrees: number
}

function evaluatorFor(
  context: ResolveContext,
  route: BezierPathRecord,
): BezierRouteEvaluator {
  const cached = context.evaluators.get(route.id)
  if (cached !== undefined) return cached
  const evaluator = createBezierRouteEvaluator(route)
  context.evaluators.set(route.id, evaluator)
  return evaluator
}

function curveFor(
  context: ResolveContext,
  record: PathConstraintRecord,
  route: BezierPathRecord,
  evaluator: BezierRouteEvaluator,
): readonly import('./bezierRoutes').BezierDistanceKey[] {
  // Cache by route + timing inputs: two records may drive the same route
  // geometry over different frame spans (different linear curves).
  const startFrame = record.pathStartFrame ?? 0
  const endFrame = record.pathEndFrame ?? context.endFrame
  const cacheKey = `${route.id}\0${startFrame}\0${endFrame ?? ''}`
  const cached = context.curves.get(cacheKey)
  if (cached !== undefined) return cached
  let curve: readonly import('./bezierRoutes').BezierDistanceKey[]
  if (route.distanceCurve !== undefined) {
    curve = createBezierDistanceCurve(route.distanceCurve)
  } else {
    if (endFrame === undefined || !(endFrame > startFrame)) {
      throw new PathConstraintError(
        'ROUTE_TIMING_MISSING',
        `Path constraint "${record.id}" route "${route.id}" has no distance curve and no usable `
          + 'end frame (record pathEndFrame or resolver endFrame must exceed pathStartFrame)',
        { constraintId: record.id, subjectId: record.subjectId },
      )
    }
    const durationSeconds = frameToSeconds(endFrame - startFrame, context.fps)
    curve = linearBezierDistanceCurve(evaluator.totalLength, durationSeconds)
  }
  context.curves.set(cacheKey, curve)
  return curve
}

/** Signed bank (radians, positive into a right-hand turn) at a distance. */
function bankRadiansAt(
  evaluator: BezierRouteEvaluator,
  distanceMeters: number,
  speedMetersPerSecond: number,
  maxDegrees: number,
): number {
  const total = evaluator.totalLength
  const delta = Math.min(0.25, Math.max(total * 0.02, 1e-6))
  const d0 = Math.max(0, distanceMeters - delta)
  const d1 = Math.min(total, distanceMeters + delta)
  const span = d1 - d0
  if (!(span > 1e-9) || speedMetersPerSecond === 0) return 0
  const before = evaluator.sampleAtDistance(d0)
  const after = evaluator.sampleAtDistance(d1)
  const centre = evaluator.sampleAtDistance(
    Math.min(Math.max(distanceMeters, 0), total),
  )
  const turn = Math.atan2(
    dot(cross(before.tangent, after.tangent), centre.normal),
    dot(before.tangent, after.tangent),
  )
  const curvature = turn / span // signed 1/m in authored route space
  const raw = Math.atan2(curvature * speedMetersPerSecond * speedMetersPerSecond, PATH_CONSTRAINT_GRAVITY)
  const limit = (maxDegrees * Math.PI) / 180
  return Math.min(Math.max(raw, -limit), limit)
}

function samplePathWorld(
  context: ResolveContext,
  record: PathConstraintRecord,
  frame: number,
  overrides: PoseOverrideMap,
  banked: boolean,
): PathFrameWorld {
  const routeId = record.pathRouteId as string
  const route = context.routesById.get(routeId)
  if (route === undefined) {
    throw new PathConstraintError(
      'ROUTE_MISSING',
      `Path constraint "${record.id}" references unknown route "${routeId}"`,
      { constraintId: record.id, subjectId: record.subjectId },
    )
  }
  const evaluator = evaluatorFor(context, route)
  const curve = curveFor(context, record, route, evaluator)
  const startFrame = record.pathStartFrame ?? 0
  const relativeSeconds = frameToSeconds(frame - startFrame, context.fps)
  const evaluation = evaluateBezierDistanceCurve(curve, relativeSeconds)
  const distance = Math.min(Math.max(evaluation.distanceMeters, 0), evaluator.totalLength)
  const frameSample = evaluator.sampleAtDistance(distance)

  let pointWorld = frameSample.point
  let tangentWorld = frameSample.tangent
  let normalWorld = frameSample.normal
  if (route.space === 'local') {
    const parentNode = findAnyNode(context.document, route.parentId as string)
    if (parentNode === undefined) {
      throw new PathConstraintError(
        'UNKNOWN_TARGET_NODE',
        `Path constraint "${record.id}" local route "${route.id}" parent "${route.parentId}" is not in the document`,
        { constraintId: record.id, subjectId: record.subjectId },
      )
    }
    const nodeRecord =
      context.document.parts.find((p) => p.id === parentNode.id)
      ?? context.document.groups.find((g) => g.id === parentNode.id)
    if (nodeRecord === undefined) {
      throw new Error('Local route parent record disappeared during resolution')
    }
    const matrix = createNodeWorldMatrix(nodeRecord, context.document, overrides)
    const pw = new THREE.Vector3(pointWorld.x, pointWorld.y, pointWorld.z).applyMatrix4(matrix)
    pointWorld = { x: pw.x, y: pw.y, z: pw.z }
    tangentWorld = transformDirection(matrix, tangentWorld)
    // The route-local normal is a direction; re-orthonormalize in world space.
    const rawNormal = transformDirection(matrix, normalWorld)
    const projected = sub(rawNormal, scaleVec(tangentWorld, dot(rawNormal, tangentWorld)))
    const normalized = normalizeVecOrNull(projected)
    if (normalized !== null) normalWorld = normalized
  }

  let bankDegrees = 0
  let upWorld = normalWorld
  if (banked) {
    const maxDegrees = record.bank?.maxDegrees ?? 45
    const bankRad = bankRadiansAt(
      evaluator,
      distance,
      evaluation.speedMetersPerSecond,
      maxDegrees,
    )
    bankDegrees = (bankRad * 180) / Math.PI
    if (bankRad !== 0) {
      // Positive bank (into a right-hand turn) drops the right side: roll
      // about +forward by -bankRad in the guide frame.
      upWorld = rotateAroundAxis(normalWorld, tangentWorld, -bankRad)
      const projected = sub(upWorld, scaleVec(tangentWorld, dot(upWorld, tangentWorld)))
      const normalized = normalizeVecOrNull(projected)
      if (normalized !== null) upWorld = normalized
    }
  }
  const rightWorldRaw = cross(upWorld, tangentWorld)
  const rightWorld = normalizeVecOrNull(rightWorldRaw) ?? { x: 1, y: 0, z: 0 }
  return {
    pointWorld,
    forwardWorld: tangentWorld,
    upWorld,
    rightWorld,
    distanceMeters: frameSample.distance,
    speedMetersPerSecond: evaluation.speedMetersPerSecond,
    bankDegrees,
  }
}

function lookAtTargetWorld(
  context: ResolveContext,
  record: PathConstraintRecord,
  target: LookAtTarget,
  overrides: PoseOverrideMap,
): { pointWorld: Vec3; anchorPointWorld?: Vec3 } {
  if (target.kind === 'world') {
    return { pointWorld: cloneVec3(target.point) }
  }
  if (target.kind === 'anchor') {
    const resolved = resolveTriangleAnchorWorld(target.anchor, context.document, overrides)
    return { pointWorld: resolved.worldPoint, anchorPointWorld: resolved.worldPoint }
  }
  const node =
    context.document.parts.find((part) => part.id === target.nodeId)
    ?? context.document.groups.find((group) => group.id === target.nodeId)
  if (node === undefined) {
    throw new PathConstraintError(
      'UNKNOWN_TARGET_NODE',
      `Path constraint "${record.id}" lookAt node "${target.nodeId}" is not in the document`,
      { constraintId: record.id, subjectId: record.subjectId },
    )
  }
  const matrix = createNodeWorldMatrix(node, context.document, overrides)
  const offset = target.offset ?? { x: 0, y: 0, z: 0 }
  if ((target.space ?? 'local') === 'local') {
    const out = new THREE.Vector3(offset.x, offset.y, offset.z).applyMatrix4(matrix)
    return { pointWorld: { x: out.x, y: out.y, z: out.z } }
  }
  const origin = new THREE.Vector3(0, 0, 0).applyMatrix4(matrix)
  return {
    pointWorld: {
      x: origin.x + offset.x,
      y: origin.y + offset.y,
      z: origin.z + offset.z,
    },
  }
}

function segmentStartFrameFor(
  context: ResolveContext,
  record: PathConstraintRecord,
  frame: number,
): number {
  if (record.damping?.carryThroughCuts === true) return 0
  let start = 0
  for (const cut of context.cutFrames) {
    if (cut <= frame && cut > start) start = cut
  }
  return start
}

interface DampedOutcome {
  readonly worldRotation: Quaternion
  readonly checkpoint: DampedCheckpoint
}

function dampedWorldRotation(
  context: ResolveContext,
  record: PathConstraintRecord,
  subjectNode: { readonly id: string },
  frame: number,
  rawDesiredAtSample: Quaternion,
  resolveAt: (frame: number) => { readonly details: ReadonlyMap<string, InternalDetail> },
  baseAt: (frame: number) => ReadonlyMap<string, SampledNodePose>,
  diagnostics: PathConstraintDiagnostic[],
  memoKey: string,
): DampedOutcome {
  const memoized = context.dampedMemo.get(memoKey)
  if (memoized !== undefined) {
    diagnostics.push(...memoized.diagnostics)
    return memoized.outcome
  }
  const diagnosticsBefore = diagnostics.length
  // F3 chaining seed: memoKey is `${id}\0${frame}\0${rawSig}`; the seed
  // cache drops the frame so ascending replays chain O(1) per step.
  const seedKey = `${record.id}\0${memoKey.split('\0').slice(2).join('\0')}`
  const outcome = dampedWorldRotationUncached(
    context, record, subjectNode, frame, rawDesiredAtSample, resolveAt, baseAt, diagnostics,
    context.dampedCheckpointMemo.get(seedKey),
  )
  context.dampedMemo.set(memoKey, {
    outcome,
    diagnostics: diagnostics.slice(diagnosticsBefore),
  })
  const prior = context.dampedCheckpointMemo.get(seedKey)
  if (prior === undefined || outcome.checkpoint.gridIndex >= prior.gridIndex) {
    context.dampedCheckpointMemo.set(seedKey, outcome.checkpoint)
  }
  return outcome
}

function dampedWorldRotationUncached(
  context: ResolveContext,
  record: PathConstraintRecord,
  subjectNode: { readonly id: string },
  frame: number,
  rawDesiredAtSample: Quaternion,
  resolveAt: (frame: number) => { readonly details: ReadonlyMap<string, InternalDetail> },
  baseAt: (frame: number) => ReadonlyMap<string, SampledNodePose>,
  diagnostics: PathConstraintDiagnostic[],
  seedCheckpoint?: DampedCheckpoint,
): DampedOutcome {
  const damping = record.damping as NonNullable<PathConstraintRecord['damping']>
  const gridSeconds = damping.gridSeconds ?? 1 / context.fps
  const startFrame = segmentStartFrameFor(context, record, frame)
  const startSeconds = frameToSeconds(startFrame, context.fps)
  const sampleSeconds = frameToSeconds(frame, context.fps)
  const spanSeconds = sampleSeconds - startSeconds
  const sampleGridIndex = Math.max(0, Math.floor(spanSeconds / gridSeconds + 1e-9))
  if (sampleGridIndex > MAX_DAMPED_STEPS_PER_CONSTRAINT) {
    throw new PathConstraintError(
      'DAMPED_BUDGET_EXCEEDED',
      `Path constraint "${record.id}" damped replay needs ${sampleGridIndex} grid steps `
        + `(budget ${MAX_DAMPED_STEPS_PER_CONSTRAINT}); increase gridSeconds or shorten the segment`,
      { constraintId: record.id, subjectId: record.subjectId },
    )
  }

  // Revision-scoped checkpoint selection (memo only; replay stays canonical).
  let checkpoint: DampedCheckpoint | undefined
  const candidates = context.checkpoints.filter(
    (entry) => entry.constraintId === record.id,
  )
  if (candidates.length > 0) {
    const candidate = candidates[candidates.length - 1]
    if (candidate.revision !== context.revision) {
      diagnostics.push({
        code: 'DAMPED_CHECKPOINT_REVISION_MISMATCH',
        constraintId: record.id,
        subjectId: record.subjectId,
        frame,
        message:
          `Damped checkpoint for "${record.id}" is scoped to revision "${candidate.revision}", `
          + `not "${context.revision}"; ignoring it and replaying from the segment start`,
      })
    } else if (candidate.gridIndex > sampleGridIndex) {
      diagnostics.push({
        code: 'DAMPED_CHECKPOINT_AHEAD',
        constraintId: record.id,
        subjectId: record.subjectId,
        frame,
        message:
          `Damped checkpoint for "${record.id}" at grid index ${candidate.gridIndex} is ahead of `
          + `sample grid index ${sampleGridIndex} (reverse seek); ignoring it and replaying deterministically`,
      })
    } else if (
      candidate.timeSeconds < startSeconds - 1e-9
      || candidate.timeSeconds > sampleSeconds + 1e-9
    ) {
      diagnostics.push({
        code: 'DAMPED_CHECKPOINT_OUTSIDE_SEGMENT',
        constraintId: record.id,
        subjectId: record.subjectId,
        frame,
        message:
          `Damped checkpoint for "${record.id}" at ${candidate.timeSeconds}s lies outside the current `
          + `segment [${startSeconds}s, ${sampleSeconds}s]; ignoring it`,
      })
    } else if (
      Math.abs(
        candidate.timeSeconds - (startSeconds + candidate.gridIndex * gridSeconds),
      ) > 1e-6
    ) {
      // F4 (1.16/1.17): (gridIndex, timeSeconds) must name the same grid
      // instant; an incongruent pair cannot be trusted as a memo.
      diagnostics.push({
        code: 'DAMPED_CHECKPOINT_INCONGRUENT',
        constraintId: record.id,
        subjectId: record.subjectId,
        frame,
        message:
          `Damped checkpoint for "${record.id}" is incongruent: grid index `
          + `${candidate.gridIndex} at ${gridSeconds}s grid from ${startSeconds}s `
          + `implies ${startSeconds + candidate.gridIndex * gridSeconds}s, not `
          + `${candidate.timeSeconds}s; ignoring it and replaying deterministically`,
      })
    } else {
      checkpoint = candidate
    }
  }

  // F3 chaining: a memo seed from this same resolution (exact by
  // construction) short-circuits the replay when it is congruent with
  // the current segment and not ahead of the sample.
  if (
    checkpoint === undefined
    && seedCheckpoint !== undefined
    && seedCheckpoint.gridIndex <= sampleGridIndex
    && Math.abs(
      seedCheckpoint.timeSeconds
        - (startSeconds + seedCheckpoint.gridIndex * gridSeconds),
    ) <= 1e-6
  ) {
    checkpoint = seedCheckpoint
  }

  // Deterministic initial state: the subject's base world attitude at the
  // segment start (reset at cuts unless carrying explicitly).
  let state: Quaternion
  let startIndex = 0
  if (checkpoint !== undefined) {
    state = normalizeQuaternion(checkpoint.rotation)
    startIndex = checkpoint.gridIndex
  } else {
    const startBase = baseAt(startFrame)
    const startOverrides = new Map<string, { position: Vec3; rotation: Quaternion; scale?: Vec3 }>()
    for (const [nodeId, pose] of startBase) {
      startOverrides.set(nodeId, {
        position: pose.position,
        rotation: pose.rotation,
        ...(pose.scale === undefined ? {} : { scale: pose.scale }),
      })
    }
    const nodeRecord =
      context.document.parts.find((part) => part.id === subjectNode.id)
      ?? context.document.groups.find((group) => group.id === subjectNode.id)
    if (nodeRecord === undefined) {
      throw new PathConstraintError(
        'UNKNOWN_SUBJECT',
        `Path constraint "${record.id}" subject "${subjectNode.id}" is not in the document`,
        { constraintId: record.id, subjectId: record.subjectId },
      )
    }
    const subjectWorld = createNodeWorldMatrix(nodeRecord, context.document, startOverrides)
    const initial = quaternionFromMatrixForwardPriority(
      subjectWorld,
      record.forwardAxis ?? '+z',
      record.upAxis ?? '+y',
    )
    if (initial === null) {
      throw new PathConstraintError(
        'PARENT_DEGENERATE',
        `Path constraint "${record.id}" subject "${record.subjectId}" has a degenerate world transform at the damped segment start`,
        { constraintId: record.id, subjectId: record.subjectId },
      )
    }
    state = initial
  }

  const rawDesiredAt = (frameAt: number): Quaternion | undefined => {
    const resolved = resolveAt(frameAt)
    return resolved.details.get(record.subjectId)?.desiredWorldRotation
  }

  let stateAtLastFullGrid = state
  for (let index = startIndex + 1; index <= sampleGridIndex; index += 1) {
    if (context.dampedStepsUsed + 1 > MAX_DAMPED_STEPS_TOTAL) {
      throw new PathConstraintError(
        'DAMPED_BUDGET_EXCEEDED',
        `Path constraint resolution exceeded the total damped replay budget (${MAX_DAMPED_STEPS_TOTAL} steps)`,
        { constraintId: record.id, subjectId: record.subjectId },
      )
    }
    context.dampedStepsUsed += 1
    const stepSeconds = startSeconds + index * gridSeconds
    const frameAt = secondsToFrame(stepSeconds, context.fps)
    const target = rawDesiredAt(frameAt)
    if (target !== undefined) {
      const alpha = 1 - Math.exp(-damping.lambdaPerSecond * gridSeconds)
      state = slerpQuaternion(state, target, alpha)
    }
    stateAtLastFullGrid = state
  }
  const lastFullGridSeconds = startSeconds + sampleGridIndex * gridSeconds
  const remainder = sampleSeconds - lastFullGridSeconds
  let finalState = state
  if (remainder > 1e-12) {
    const alpha = 1 - Math.exp(-damping.lambdaPerSecond * remainder)
    finalState = slerpQuaternion(state, rawDesiredAtSample, alpha)
  }
  return {
    worldRotation: finalState,
    checkpoint: {
      revision: context.revision,
      constraintId: record.id,
      gridIndex: sampleGridIndex,
      timeSeconds: lastFullGridSeconds,
      rotation: stateAtLastFullGrid,
    },
  }
}

function resolveInternal(
  context: ResolveContext,
  frame: number,
  basePoses: ReadonlyMap<string, SampledNodePose>,
  options: InternalOptions,
  baseAtFrame: (frame: number) => ReadonlyMap<string, SampledNodePose>,
  resolveAtFrame: (
    frame: number,
    rawFor: ReadonlySet<string>,
  ) => { readonly details: ReadonlyMap<string, InternalDetail> },
): {
  readonly poses: Map<string, InternalPose>
  readonly details: Map<string, InternalDetail>
  readonly checkpoints: DampedCheckpoint[]
} {
  const document = context.document
  const overrides = new Map<string, InternalPose>()
  for (const [nodeId, pose] of basePoses) {
    overrides.set(nodeId, {
      position: cloneVec3(pose.position),
      rotation: normalizeQuaternion(pose.rotation),
      ...(pose.scale === undefined ? {} : { scale: cloneVec3(pose.scale) }),
    })
  }
  const details = new Map<string, InternalDetail>()
  const checkpoints: DampedCheckpoint[] = []
  const diagnostics = options.diagnostics ?? []

  for (const record of context.ordered) {
    const subjectNode =
      document.parts.find((part) => part.id === record.subjectId)
      ?? document.groups.find((group) => group.id === record.subjectId)
    if (subjectNode === undefined) {
      throw new PathConstraintError(
        'UNKNOWN_SUBJECT',
        `Path constraint "${record.id}" subject "${record.subjectId}" is not in the document`,
        { constraintId: record.id, subjectId: record.subjectId },
      )
    }
    const base = basePoseAt(context, basePoses, record.subjectId)
    const baseScale = base.scale ?? cloneVec3(subjectNode.scale)
    const forwardAxis = record.forwardAxis ?? '+z'
    const upAxis = record.upAxis ?? '+y'
    const attitude = record.attitude ?? 'keep'
    const detail: InternalDetail = {}
    const mutableDetail = detail as {
      desiredWorldRotation?: Quaternion
      distanceMeters?: number
      speedMetersPerSecond?: number
      bankDegrees?: number
      aimDistanceMeters?: number
      anchorPointWorld?: Vec3
    }

    // Parent world matrix under the poses resolved so far (dependencies
    // first). Only needed when a world-space conversion happens below.
    let parentWorldCache: THREE.Matrix4 | null = null
    const parentWorld = (): THREE.Matrix4 => {
      if (parentWorldCache === null) {
        parentWorldCache = createParentWorldMatrix(subjectNode, document, overrides)
      }
      return parentWorldCache
    }
    const requireParent = (): THREE.Matrix4 => {
      const matrix = parentWorld()
      requireRepresentableParent(matrix, record)
      return matrix
    }

    // ---- Position driver -------------------------------------------------
    let resolvedPosition: Vec3 = cloneVec3(base.position)
    let pathFrame: PathFrameWorld | null = null
    if (record.pathRouteId !== undefined) {
      pathFrame = samplePathWorld(
        context,
        record,
        frame,
        overrides,
        attitude === 'path-banked',
      )
      mutableDetail.distanceMeters = pathFrame.distanceMeters
      mutableDetail.speedMetersPerSecond = pathFrame.speedMetersPerSecond
      if (attitude === 'path-banked') mutableDetail.bankDegrees = pathFrame.bankDegrees
      const offset = record.pathOffset ?? { x: 0, y: 0, z: 0 }
      const contactWorld = add(
        pathFrame.pointWorld,
        add(
          add(
            scaleVec(pathFrame.rightWorld, offset.x),
            scaleVec(pathFrame.upWorld, offset.y),
          ),
          scaleVec(pathFrame.forwardWorld, offset.z),
        ),
      )
      resolvedPosition = worldPointToParentSpace(requireParent(), contactWorld)
    } else if (record.anchor !== undefined) {
      const resolved = resolveTriangleAnchorWorld(record.anchor, document, overrides)
      mutableDetail.anchorPointWorld = resolved.worldPoint
      resolvedPosition = worldPointToParentSpace(requireParent(), resolved.worldPoint)
    }

    // ---- Attitude driver (world rotation) --------------------------------
    let rawWorldRotation: Quaternion | undefined
    let desiredWorldCols: [Vec3, Vec3, Vec3] | null = null
    if (attitude === 'path' || attitude === 'path-banked') {
      const pf =
        pathFrame
        ?? samplePathWorld(context, record, frame, overrides, attitude === 'path-banked')
      if (pathFrame === null) {
        mutableDetail.distanceMeters = pf.distanceMeters
        mutableDetail.speedMetersPerSecond = pf.speedMetersPerSecond
        if (attitude === 'path-banked') mutableDetail.bankDegrees = pf.bankDegrees
      }
      // Path-forward semantics: orientation follows the increasing-distance
      // tangent regardless of the sign of travel speed, so easing into a
      // stop or reversing thrust never flips the subject.
      desiredWorldCols = basisColumnsFromForwardUp(
        forwardAxis,
        upAxis,
        pf.forwardWorld,
        pf.upWorld,
      )
    } else if (attitude === 'look-at') {
      const target = record.lookAt as LookAtTarget
      const { pointWorld, anchorPointWorld } = lookAtTargetWorld(
        context,
        record,
        target,
        overrides,
      )
      if (anchorPointWorld !== undefined) mutableDetail.anchorPointWorld = anchorPointWorld
      const matrix = requireParent()
      const eyeWorldVec = new THREE.Vector3(
        resolvedPosition.x,
        resolvedPosition.y,
        resolvedPosition.z,
      ).applyMatrix4(matrix)
      const eyeWorld: Vec3 = { x: eyeWorldVec.x, y: eyeWorldVec.y, z: eyeWorldVec.z }
      const delta = sub(pointWorld, eyeWorld)
      const distance = vecLength(delta)
      if (!(distance > 1e-9) || !Number.isFinite(distance)) {
        diagnostics.push({
          code: 'LOOK_AT_COINCIDENT',
          constraintId: record.id,
          subjectId: record.subjectId,
          frame,
          message:
            `Path constraint "${record.id}" look-at target coincides with the subject eye `
            + `at frame ${frame}; keeping the authored attitude (no aim invented)`,
        })
      } else {
        mutableDetail.aimDistanceMeters = distance
        const direction = scaleVec(delta, 1 / distance)
        // Up reference (world), orthonormalized against the aim direction.
        let hint: Vec3
        if (record.upHint === 'baseUp') {
          // Subject base world up: declared up axis through the base pose.
          const baseWorld = createNodeWorldMatrix(subjectNode, document, overrides)
          const cols = orthonormalColumnsFromMatrix(baseWorld)
          hint =
            cols === null
              ? { x: 0, y: 1, z: 0 }
              : scaleVec(cols[axisIndexOf(upAxis)], axisSign(upAxis))
        } else if (record.upHint !== undefined && typeof record.upHint === 'object') {
          hint = cloneVec3(record.upHint.vector)
        } else {
          hint = { x: 0, y: 1, z: 0 }
        }
        const hintLength = vecLength(hint)
        const hintScale = hintLength > 1e-12 ? 1 / hintLength : 1
        const hintUnit = scaleVec(hint, hintScale)
        const projected = sub(hintUnit, scaleVec(direction, dot(hintUnit, direction)))
        let upWorld = normalizeVecOrNull(projected)
        if (upWorld === null) {
          diagnostics.push({
            code: 'LOOK_AT_UP_PARALLEL',
            constraintId: record.id,
            subjectId: record.subjectId,
            frame,
            message:
              `Path constraint "${record.id}" look-at up hint is parallel to the aim direction `
              + `at frame ${frame}; using the deterministic least-aligned canonical up instead`,
          })
          const fallback = leastAlignedCanonicalAxis(direction)
          const fbProjected = sub(fallback, scaleVec(direction, dot(fallback, direction)))
          upWorld = normalizeVecOrNull(fbProjected)
        }
        if (upWorld !== null) {
          desiredWorldCols = basisColumnsFromForwardUp(
            forwardAxis,
            upAxis,
            direction,
            upWorld,
          )
        }
      }
    } else if (attitude === 'anchor-normal') {
      const anchor = record.anchor as TriangleAnchorRef
      const resolved = resolveTriangleAnchorWorld(anchor, document, overrides)
      mutableDetail.anchorPointWorld = resolved.worldPoint
      const normalWorld = resolved.worldNormal
      // Forward hint: the subject's base world forward, projected.
      const baseWorld = createNodeWorldMatrix(subjectNode, document, overrides)
      const cols = orthonormalColumnsFromMatrix(baseWorld)
      let forwardHint: Vec3
      if (cols === null) {
        forwardHint = UNIT_AXES[axisIndexOf(forwardAxis)]
      } else {
        forwardHint = scaleVec(cols[axisIndexOf(forwardAxis)], axisSign(forwardAxis))
      }
      const projectedF = sub(
        forwardHint,
        scaleVec(normalWorld, dot(forwardHint, normalWorld)),
      )
      let forwardWorld = normalizeVecOrNull(projectedF)
      if (forwardWorld === null) {
        diagnostics.push({
          code: 'ANCHOR_FORWARD_PARALLEL',
          constraintId: record.id,
          subjectId: record.subjectId,
          frame,
          message:
            `Path constraint "${record.id}" base forward is parallel to the anchor normal `
            + `at frame ${frame}; using the deterministic least-aligned canonical forward instead`,
        })
        const fallback = leastAlignedCanonicalAxis(normalWorld)
        const fbProjected = sub(fallback, scaleVec(normalWorld, dot(fallback, normalWorld)))
        forwardWorld = normalizeVecOrNull(fbProjected)
      }
      if (forwardWorld !== null) {
        desiredWorldCols = basisColumnsFromForwardUp(
          forwardAxis,
          upAxis,
          forwardWorld,
          normalWorld,
        )
      }
    }

    if (desiredWorldCols !== null) {
      rawWorldRotation = quaternionFromBasisColumns(desiredWorldCols)
    }
    mutableDetail.desiredWorldRotation = rawWorldRotation

    // ---- Damping (seekable replay) ---------------------------------------
    let finalWorldRotation = rawWorldRotation
    const useDamping =
      record.damping !== undefined
      && rawWorldRotation !== undefined
      && !(options.rawFor?.has(record.subjectId) ?? false)
    if (useDamping) {
      if (options.depth > MAX_DAMPED_DEPTH) {
        throw new PathConstraintError(
          'DAMPED_BUDGET_EXCEEDED',
          `Path constraint "${record.id}" damped replay exceeded the nesting depth budget (${MAX_DAMPED_DEPTH})`,
          { constraintId: record.id, subjectId: record.subjectId },
        )
      }
      const outcome = dampedWorldRotation(
        context,
        record,
        subjectNode,
        frame,
        rawWorldRotation as Quaternion,
        (frameAt) => {
          const rawFor = new Set<string>([...(options.rawFor ?? [])])
          rawFor.add(record.subjectId)
          return resolveAtFrame(frameAt, rawFor)
        },
        baseAtFrame,
        diagnostics,
        `${record.id}\0${frame}\0${[...(options.rawFor ?? [])].sort().join(',')}`,
      )
      finalWorldRotation = outcome.worldRotation
      checkpoints.push(outcome.checkpoint)
    }

    // ---- Convert to the subject's parent space ---------------------------
    let resolvedRotation: Quaternion
    if (finalWorldRotation !== undefined) {
      const worldCols = basisColumnsFromQuaternion(finalWorldRotation)
      resolvedRotation = pullBackWorldRotation(
        requireParent(),
        worldCols,
        forwardAxis,
        upAxis,
        [
          Math.sign(baseScale.x) || 1,
          Math.sign(baseScale.y) || 1,
          Math.sign(baseScale.z) || 1,
        ],
      )
    } else {
      resolvedRotation = base.rotation
    }

    overrides.set(record.subjectId, {
      position: resolvedPosition,
      rotation: resolvedRotation,
      scale: baseScale,
    })
    details.set(record.subjectId, detail)
  }

  return { poses: overrides, details, checkpoints }
}

function basisColumnsFromQuaternion(rotation: Quaternion): [Vec3, Vec3, Vec3] {
  const q = new THREE.Quaternion(rotation.x, rotation.y, rotation.z, rotation.w).normalize()
  const matrix = new THREE.Matrix4().makeRotationFromQuaternion(q)
  const e = matrix.elements
  return [
    { x: e[0], y: e[1], z: e[2] },
    { x: e[4], y: e[5], z: e[6] },
    { x: e[8], y: e[9], z: e[10] },
  ]
}

/* ------------------------------------------------------------------------
 * Public resolver
 * ---------------------------------------------------------------------- */

/**
 * Resolve all active constraints at one absolute frame, in dependency order,
 * over the sampled base poses. Structural defects (unknown references,
 * cycles, observes-descendant, anchor topology drift, parent shear,
 * budgets) throw a coded {@link PathConstraintError}; per-sample aim
 * singularities return ordered diagnostics with deterministic outcomes.
 */
export function resolvePathConstraints(
  input: ResolvePathConstraintsInput,
): ResolvePathConstraintsResult {
  if (!Number.isFinite(input.frame) || input.frame < 0) {
    throw new PathConstraintError(
      'INVALID_FRAME',
      `Path constraint sample frame must be finite and non-negative; received ${input.frame}`,
    )
  }
  const fps = input.fps ?? DEFAULT_CLIP_FPS
  // Validate through the shared clock (positive integer rate).
  frameToSeconds(0, fps)
  // F4 (1.16/1.17): checkpoints are revision-scoped memos; supplying them
  // without a revision would silently fence every one as a mismatch.
  if (
    input.checkpoints !== undefined
    && input.checkpoints.length > 0
    && (input.revision === undefined || input.revision === '')
  ) {
    throw new PathConstraintError(
      'CHECKPOINT_REVISION_REQUIRED',
      'Damped checkpoints require a non-empty revision to fence them; '
        + 'supply the document revision the checkpoints were produced under',
    )
  }
  const routesById = new Map<string, BezierPathRecord>()
  for (const route of input.routes ?? []) routesById.set(route.id, route)

  preflightPathConstraints(input.constraints, input.document, input.routes ?? [])
  const ordered = orderPathConstraints(input.constraints, input.document, routesById)

  const context: ResolveContext = {
    document: input.document,
    ordered,
    routesById,
    evaluators: new Map(),
    curves: new Map(),
    fps,
    endFrame: input.endFrame,
    cutFrames: input.cutFrames ?? [],
    revision: input.revision ?? '',
    checkpoints: input.checkpoints ?? [],
    sampleBasePoses: input.sampleBasePoses,
    dampedStepsUsed: 0,
    dampedMemo: new Map(),
    dampedCheckpointMemo: new Map(),
  }

  const baseAtFrame = (frame: number): ReadonlyMap<string, SampledNodePose> => {
    if (frame === input.frame) return input.basePoses
    if (input.sampleBasePoses !== undefined) return input.sampleBasePoses(frame)
    throw new PathConstraintError(
      'DAMPED_REPLAY_UNAVAILABLE',
      'Damped path constraints need sampleBasePoses to replay base poses at other frames; '
        + 'refusing to approximate the replay from the sample-frame poses',
    )
  }
  const diagnostics: PathConstraintDiagnostic[] = []
  const resolveAtFrame = (
    frame: number,
    rawFor: ReadonlySet<string>,
    depth = 0,
  ): {
    readonly poses: Map<string, InternalPose>
    readonly details: Map<string, InternalDetail>
    readonly checkpoints: DampedCheckpoint[]
  } => {
    const isTopLevel = frame === input.frame && depth === 0
    return resolveInternal(
      context,
      frame,
      baseAtFrame(frame),
      {
        rawFor,
        depth,
        ...(isTopLevel ? { diagnostics } : {}),
      },
      baseAtFrame,
      (frameAt, nextRawFor) => resolveAtFrame(frameAt, nextRawFor, depth + 1),
    )
  }

  const resolved = resolveAtFrame(input.frame, new Set<string>())
  const poses = new Map<string, SampledNodePose>()
  for (const [nodeId, pose] of resolved.poses) {
    poses.set(nodeId, {
      position: cloneVec3(pose.position),
      rotation: { ...pose.rotation },
      ...(pose.scale === undefined ? {} : { scale: cloneVec3(pose.scale) }),
    })
  }
  const details: PathConstraintResolutionDetail[] = ordered.map((record) => {
    const detail = resolved.details.get(record.subjectId) ?? {}
    return {
      constraintId: record.id,
      subjectId: record.subjectId,
      attitude: record.attitude ?? 'keep',
      ...(detail.distanceMeters === undefined
        ? {}
        : { distanceMeters: detail.distanceMeters }),
      ...(detail.speedMetersPerSecond === undefined
        ? {}
        : { speedMetersPerSecond: detail.speedMetersPerSecond }),
      ...(detail.bankDegrees === undefined ? {} : { bankDegrees: detail.bankDegrees }),
      ...(detail.aimDistanceMeters === undefined
        ? {}
        : { aimDistanceMeters: detail.aimDistanceMeters }),
      ...(detail.anchorPointWorld === undefined
        ? {}
        : { anchorPointWorld: cloneVec3(detail.anchorPointWorld) }),
    }
  })
  return {
    poses,
    order: ordered.map((record) => record.id),
    diagnostics,
    details,
    checkpoints: resolved.checkpoints,
  }
}

/* ------------------------------------------------------------------------
 * Bake resolved constraints to ordinary pose keys (one undo step)
 * ---------------------------------------------------------------------- */

export interface BakePathConstraintsOptions {
  readonly document: ProjectDocument
  readonly constraints: readonly PathConstraintRecord[]
  readonly routes?: readonly BezierPathRecord[]
  /** Base-pose sampler for every baked frame (required). */
  readonly sampleBasePoses: (frame: number) => ReadonlyMap<string, SampledNodePose>
  readonly startFrame: number
  readonly endFrame: number
  /**
   * F5 (1.16/1.17): route-timing end frame handed to the resolver,
   * distinct from the bake range `endFrame`. When a route carries no
   * distance curve the resolver builds a linear curve ending at this
   * frame, so baking a sub-range of a longer clip must pass the CLIP
   * end here (legacy omission falls back to the bake range end).
   */
  readonly timingEndFrame?: number
  readonly fps?: number
  readonly cutFrames?: readonly number[]
  readonly revision?: string
  /** Max positional chord deviation for accepting a segment (meters). */
  readonly toleranceMeters?: number
  /** Max frame gap between baked keys (default 24). */
  readonly maxFrameStep?: number
  /** Max adjacent key rotation in degrees (default 45). */
  readonly maxRotationStepDegrees?: number
  /** Key budget per subject; exceeding it refuses the whole bake. */
  readonly maxKeys?: number
}

export interface BakePathConstraintsResult {
  /** Baked parent-space pose keys per constrained subject, frame-sorted. */
  readonly keysBySubject: ReadonlyMap<string, readonly PoseKey[]>
  readonly keyFrames: readonly number[]
  readonly maxDeviationMeters: number
  readonly maxRotationStepDegrees: number
  readonly evaluatedFrames: number
}

/**
 * Bake resolved constraints over an inclusive frame range into ordinary
 * editable pose keys. Adaptive subdivision to the position tolerance /
 * rotation-step budget mirrors the M08 bake; exceeding the key budget
 * refuses with `BAKE_BUDGET_EXCEEDED` and returns nothing (no partial key
 * set). The result is meant to be applied as a single document edit (see
 * {@link applyBakedPathConstraintKeys}), which makes the whole bake one
 * undo step at the session layer.
 */
export function bakePathConstraintsToPoseKeys(
  options: BakePathConstraintsOptions,
): BakePathConstraintsResult {
  if (
    !Number.isSafeInteger(options.startFrame)
    || options.startFrame < 0
    || !Number.isSafeInteger(options.endFrame)
    || options.endFrame <= options.startFrame
  ) {
    throw new PathConstraintError(
      'INVALID_FRAME',
      `Path constraint bake range ${options.startFrame}-${options.endFrame} must be non-empty non-negative integers`,
    )
  }
  const tolerance = options.toleranceMeters ?? 0.01
  if (!Number.isFinite(tolerance) || tolerance <= 0) {
    throw new Error('Path constraint bake toleranceMeters must be finite and positive')
  }
  const maxFrameStep = options.maxFrameStep ?? 24
  if (!Number.isFinite(maxFrameStep) || maxFrameStep < 1) {
    throw new Error('Path constraint bake maxFrameStep must be finite and >= 1')
  }
  const maxRotationStep = options.maxRotationStepDegrees ?? 45
  if (!Number.isFinite(maxRotationStep) || maxRotationStep <= 0 || maxRotationStep > 180) {
    throw new Error('Path constraint bake maxRotationStepDegrees must be finite with 0 < step <= 180')
  }
  const maxKeys = options.maxKeys ?? 512
  if (!Number.isSafeInteger(maxKeys) || maxKeys < 2 || maxKeys > MAX_PATH_CONSTRAINT_BAKE_KEYS) {
    throw new PathConstraintError(
      'BAKE_BUDGET_EXCEEDED',
      `Path constraint bake maxKeys must be an integer in 2..${MAX_PATH_CONSTRAINT_BAKE_KEYS}; received ${options.maxKeys}`,
    )
  }
  const minimumKeys = Math.ceil((options.endFrame - options.startFrame) / maxFrameStep) + 1
  if (minimumKeys > maxKeys) {
    throw new PathConstraintError(
      'BAKE_BUDGET_EXCEEDED',
      `Path constraint bake would generate at least ${minimumKeys} keys at maxFrameStep ${maxFrameStep} (budget ${maxKeys}); increase maxFrameStep or maxKeys`,
    )
  }

  const orderedSubjects = new Set<string>()
  for (const record of activeRecords(options.constraints)) {
    orderedSubjects.add(record.subjectId)
  }
  const cache = new Map<number, Map<string, SampledNodePose>>()
  const poseAt = (frame: number): Map<string, SampledNodePose> => {
    const cached = cache.get(frame)
    if (cached !== undefined) return cached
    const resolved = resolvePathConstraints({
      document: options.document,
      constraints: options.constraints,
      routes: options.routes,
      basePoses: options.sampleBasePoses(frame),
      frame,
      fps: options.fps,
      endFrame: options.timingEndFrame ?? options.endFrame,
      cutFrames: options.cutFrames,
      revision: options.revision,
      sampleBasePoses: options.sampleBasePoses,
    })
    cache.set(frame, resolved.poses as Map<string, SampledNodePose>)
    return resolved.poses as Map<string, SampledNodePose>
  }

  const accepted = new Set<number>([options.startFrame, options.endFrame])
  let maxDeviation = 0
  let maxRotation = 0
  const budgetError = (): PathConstraintError =>
    new PathConstraintError(
      'BAKE_BUDGET_EXCEEDED',
      `Path constraint bake exceeded its key budget (${maxKeys} keys at tolerance ${tolerance} m, `
        + `max rotation step ${maxRotationStep}°); increase toleranceMeters or maxKeys, or shorten the range — no keys were written`,
    )
  const visit = (a: number, b: number): void => {
    if (b - a <= 1) return
    const mid = Math.floor((a + b) / 2)
    const poseA = poseAt(a)
    const poseB = poseAt(b)
    const poseM = poseAt(mid)
    let deviation = 0
    let segmentRotation = 0
    let rotationDeviation = 0
    for (const subjectId of orderedSubjects) {
      const pa = poseA.get(subjectId)
      const pb = poseB.get(subjectId)
      const pm = poseM.get(subjectId)
      if (pa === undefined || pb === undefined || pm === undefined) continue
      const chordMid = {
        x: (pa.position.x + pb.position.x) / 2,
        y: (pa.position.y + pb.position.y) / 2,
        z: (pa.position.z + pb.position.z) / 2,
      }
      deviation = Math.max(deviation, vecLength(sub(pm.position, chordMid)))
      const slerped = slerpQuaternion(pa.rotation, pb.rotation, 0.5)
      rotationDeviation = Math.max(rotationDeviation, quatAngleDegrees(pm.rotation, slerped))
      segmentRotation = Math.max(segmentRotation, quatAngleDegrees(pa.rotation, pb.rotation))
    }
    const forced = b - a > maxFrameStep
    const acceptable =
      !forced
      && deviation <= tolerance
      && rotationDeviation <= maxRotationStep + 1e-9
      && segmentRotation <= maxRotationStep + 1e-9
    if (acceptable) {
      maxDeviation = Math.max(maxDeviation, deviation)
      maxRotation = Math.max(maxRotation, segmentRotation)
      return
    }
    if (accepted.size + 1 > maxKeys) throw budgetError()
    accepted.add(mid)
    visit(a, mid)
    visit(mid, b)
  }
  visit(options.startFrame, options.endFrame)
  const frames = [...accepted].sort((x, y) => x - y)
  if (frames.length > maxKeys) throw budgetError()

  const keysBySubject = new Map<string, PoseKey[]>()
  for (const subjectId of orderedSubjects) keysBySubject.set(subjectId, [])
  for (const frame of frames) {
    const poses = poseAt(frame)
    for (const subjectId of orderedSubjects) {
      const pose = poses.get(subjectId)
      if (pose === undefined) continue
      ;(keysBySubject.get(subjectId) as PoseKey[]).push({
        frame,
        position: cloneVec3(pose.position),
        rotation: normalizeQuaternion(pose.rotation),
        ...(pose.scale === undefined ? {} : { scale: cloneVec3(pose.scale) }),
      })
    }
    if (frame > options.startFrame) {
      const prev = poseAt(frames[frames.indexOf(frame) - 1])
      for (const subjectId of orderedSubjects) {
        const pa = prev.get(subjectId)
        const pb = poses.get(subjectId)
        if (pa !== undefined && pb !== undefined) {
          maxRotation = Math.max(maxRotation, quatAngleDegrees(pa.rotation, pb.rotation))
        }
      }
    }
  }
  return {
    keysBySubject,
    keyFrames: frames,
    maxDeviationMeters: maxDeviation,
    maxRotationStepDegrees: maxRotation,
    evaluatedFrames: cache.size,
  }
}

/**
 * Apply a bake result to one clip's tracks as a pure document transform:
 * each baked subject's track is replaced wholesale (or inserted when the
 * clip had none); every other track and clip keeps its object identity.
 * Applying the returned document through one `EditorSession.apply` is one
 * undo step. The caller owns frame-range/replacement policy messaging.
 */
export function applyBakedPathConstraintKeys(
  document: ProjectDocument,
  clipId: string,
  baked: BakePathConstraintsResult,
): ProjectDocument {
  const clipIndex = document.clips.findIndex((clip) => clip.id === clipId)
  if (clipIndex < 0) {
    throw new Error(`Cannot find animation clip "${clipId}"`)
  }
  const clip = document.clips[clipIndex]
  const tracks = [...clip.tracks]
  for (const [subjectId, keys] of baked.keysBySubject) {
    const trackIndex = tracks.findIndex((track) => track.nodeId === subjectId)
    const replacement = {
      nodeId: subjectId,
      keys: keys.map((key) => ({
        frame: key.frame,
        position: cloneVec3(key.position),
        rotation: { ...key.rotation },
        ...(key.scale === undefined ? {} : { scale: cloneVec3(key.scale) }),
      })),
    }
    if (trackIndex >= 0) {
      tracks[trackIndex] = replacement
    } else {
      tracks.push(replacement)
    }
  }
  const clips = [...document.clips]
  clips[clipIndex] = { ...clip, tracks }
  return { ...document, clips }
}
