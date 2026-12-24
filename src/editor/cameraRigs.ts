/**
 * Editable cinematic camera rigs and shot blends (M10).
 *
 * A rig is an editable, clip-scoped *source* that composes a saved camera
 * (its record, optional node binding and direct camera keys), an optional
 * M08 Bézier path position, an aim driver, a lens driver and bounded
 * secondary motion (damped lag and/or seeded handheld) into one sampled
 * pose. Baking materializes a rig into ordinary editable `CameraPoseKey`s;
 * the rig source is retained independently and a later edit + re-bake is
 * the only way generated keys change. Direct camera keys therefore stay
 * editable at all times, and unowned channels keep following them.
 *
 * Channel ownership is explicit: exactly one driver owns each of the
 * position / aim / lens / shift / secondary channels, and
 * {@link diagnoseCameraRigOwnership} reports conflicts with the saved
 * camera's node binding, with sibling rigs, and with existing camera keys
 * before anything is baked. The eight profiles (chase, shoulder, dolly,
 * orbit, crane, look-at, rail, handheld) are validated templates over the
 * same drivers — see {@link CAMERA_RIG_PROFILE_CONTROLS} for the primary
 * control of each profile from the cinematics motion plan.
 *
 * Shot transitions sample the outgoing and incoming cameras at the same
 * absolute time, blend eye position and focus, slerp rotation on the
 * shortest path and blend only compatible lens values. A projection
 * change inside a blend is rejected with
 * `RIG_PROJECTION_BLEND_INCOMPATIBLE`; projection changes remain
 * available at hard cuts (see {@link sampleShotCameraRig}, which resolves
 * the M05 shot region for the frame).
 *
 * Damping and handheld motion are pure functions of absolute time from
 * the motion segment's start (the last authored cut at or before the
 * frame, or the rig start), so random seeks, continuous playback,
 * reverse scrubbing and export sampling agree exactly. Unless
 * `carryThroughCuts` is set, segments reset at cuts — the M09 damped
 * reset semantics. Evaluation reuses the landed samplers
 * (`clipPoseOverrides` / `sampleSavedCamera` / `sampleClipCamera` with
 * the M09 trailing constraint options) so viewport, sampled-shot,
 * inspection and delivery consumers share one evaluator.
 *
 * Persistence follows the M08/M09 pattern: records are JSON-safe,
 * validated and cloned here; wiring them into `ProjectDocument` is
 * coordinator-owned (see evidence 1.10) and no document format change is
 * made by this module.
 */

import * as THREE from 'three'
import {
  cameraProjectionFor,
  type AnimationClip,
  type CameraKeyEasing,
  type CameraPoseKey,
  type CameraProjectionKind,
} from './animationTypes'
import type {
  CameraBindingSpace,
  NamedCameraRecord,
  ProjectDocument,
  Quaternion,
  Vec3,
} from './document'
import {
  clipPoseOverrides,
  normalizeQuaternion,
  sampleClipCamera,
  sampleSavedCamera,
  type ClipPathConstraintOptions,
  type SampledClipCamera,
} from './animationPose'
import {
  cameraBindingNodeFrame,
  cameraBindingPointWorld,
  type CameraBindingNodeFrame,
} from './cameraBindings'
import {
  replaceCameraKeysInRange,
} from './animationEdits'
import { cameraPresetKeyReplacement } from './cameraMotionPresets'
import type { CameraMotionPresetReplacement } from './cameraMotionPresets'
import type { DocumentEdit } from './session'
import {
  createBezierRouteEvaluator,
  evaluateBezierDistanceCurve,
  linearBezierDistanceCurve,
  validateBezierPathRecord,
  type BezierPathRecord,
  type BezierRouteEvaluator,
} from './bezierRoutes'
import type { DampedCheckpoint, PathConstraintRecord } from './pathConstraints'
import { deriveShotRegions, shotRegionAtFrame } from './shotRegions'
import { frameToSeconds, resolveClipFps } from './clipClock'

/* ------------------------------------------------------------------------
 * Persisted record types (additive; legacy documents omit them entirely)
 * ---------------------------------------------------------------------- */

/** Current persisted camera-rig record version. */
export const CAMERA_RIG_VERSION = 1

/** Accepted rig profile kinds (cinematics motion plan, M10 table). */
export const CAMERA_RIG_PROFILE_KINDS = [
  'chase',
  'shoulder',
  'dolly',
  'orbit',
  'crane',
  'look-at',
  'rail',
  'handheld',
] as const

export type CameraRigProfileKind =
  (typeof CAMERA_RIG_PROFILE_KINDS)[number]

/** Channels a rig driver can own. Exactly one driver owns each channel. */
export type CameraRigChannel = 'position' | 'aim' | 'lens' | 'shift' | 'secondary'

export const CAMERA_RIG_CHANNELS: readonly CameraRigChannel[] = [
  'position',
  'aim',
  'lens',
  'shift',
  'secondary',
]

/** Bounded authored rig count per collection. */
export const MAX_CAMERA_RIGS = 256

/** Hard cap for one rig bake (keys). */
export const MAX_CAMERA_RIG_BAKE_KEYS = 1024

/** Default key budget for one rig bake. */
export const DEFAULT_CAMERA_RIG_BAKE_MAX_KEYS = 256

/** Bounded damped replay steps for one channel in one sample. */
export const MAX_CAMERA_RIG_DAMPED_STEPS = 4096

/** Bounded handheld amplitudes (meters / degrees, per component). */
export const MAX_CAMERA_RIG_HANDHELD_POSITION_METERS = 2
export const MAX_CAMERA_RIG_HANDHELD_ROTATION_DEGREES = 30

/** Perspective FOV domain for rig lens drivers (inside the camera domain). */
export const CAMERA_RIG_MIN_FOV_DEGREES = 1
export const CAMERA_RIG_MAX_FOV_DEGREES = 179

/**
 * Position drivers. `subject` offsets are in the subject node's local
 * space (node convention: +x right, +y up, +z forward), transformed by
 * the node's full posed world matrix exactly like camera-binding local
 * offsets. `path` offsets are guide-frame meters (right / up /
 * path-forward), mirroring the M09 `pathOffset` convention. `travel`
 * displacements are camera-local (forward along the view direction,
 * right, up) applied from the base pose and interpolated over the rig
 * range.
 */
export type CameraRigPositionDriver =
  | { readonly kind: 'saved' }
  | { readonly kind: 'fixed'; readonly point: Vec3 }
  | {
      readonly kind: 'binding'
      readonly nodeId: string
      readonly offset: Vec3
      readonly space: CameraBindingSpace
    }
  | {
      readonly kind: 'subject'
      readonly subjectId: string
      readonly offset: Vec3
    }
  | {
      readonly kind: 'path'
      readonly routeId: string
      readonly offset?: Vec3
      readonly startFrame?: number
      readonly endFrame?: number
    }
  | {
      readonly kind: 'orbit'
      readonly pivotNodeId?: string
      readonly pivotPoint?: Vec3
      readonly radiusMeters: number
      readonly axis?: 'x' | 'y' | 'z'
      readonly startAngleDegrees?: number
      readonly sweepDegrees: number
      readonly easing?: CameraKeyEasing
    }
  | {
      readonly kind: 'travel'
      readonly displacement: {
        readonly forward: number
        readonly right: number
        readonly up: number
      }
      readonly easing?: CameraKeyEasing
    }

/** Aim endpoints that a blend may combine (non-recursive). */
export type CameraRigAimEndpoint =
  | { readonly kind: 'saved'; readonly rollDegrees?: number }
  | {
      readonly kind: 'subject'
      readonly subjectId: string
      readonly offset?: Vec3
      readonly space?: CameraBindingSpace
      readonly leadMeters?: number
      readonly rollDegrees?: number
      readonly upHint?: Vec3
    }
  | {
      readonly kind: 'world'
      readonly point: Vec3
      readonly rollDegrees?: number
      readonly upHint?: Vec3
    }

/**
 * Aim drivers. `subject` lead displaces the aim point along the subject's
 * posed forward axis. `blend` interpolates the aim point between two
 * endpoints by `weight` (0 = primary, 1 = secondary) — the crane aim.
 * `path-tangent` aims at the route point `lookAheadMeters` beyond the
 * rig's current path distance (path-forward: reversing travel never
 * flips the heading).
 */
export type CameraRigAimDriver =
  | AimEndpointSaved
  | AimEndpointSubject
  | AimEndpointWorld
  | {
      readonly kind: 'blend'
      readonly primary: CameraRigAimEndpoint
      readonly secondary: CameraRigAimEndpoint
      readonly weight: number
      readonly rollDegrees?: number
      readonly upHint?: Vec3
    }
  | {
      readonly kind: 'path-tangent'
      readonly routeId: string
      readonly lookAheadMeters?: number
      readonly rollDegrees?: number
      readonly upHint?: Vec3
    }

type AimEndpointSaved = Extract<CameraRigAimEndpoint, { kind: 'saved' }>
type AimEndpointSubject = Extract<CameraRigAimEndpoint, { kind: 'subject' }>
type AimEndpointWorld = Extract<CameraRigAimEndpoint, { kind: 'world' }>

/**
 * Lens drivers. A ramp interpolates between its endpoints over the rig
 * range; endpoints must lie inside the camera domain and interpolation
 * stays between them (bounded lens interpolation). Exactly one of the
 * fov pair / ortho pair is present, matching the camera's projection.
 */
export type CameraRigLensDriver =
  | { readonly kind: 'saved' }
  | {
      readonly kind: 'fixed'
      readonly fovDegrees?: number
      readonly orthoHeight?: number
    }
  | {
      readonly kind: 'ramp'
      readonly startFovDegrees?: number
      readonly endFovDegrees?: number
      readonly startOrthoHeight?: number
      readonly endOrthoHeight?: number
      readonly easing?: CameraKeyEasing
    }

export type CameraRigShiftDriver =
  | { readonly kind: 'saved' }
  | { readonly kind: 'fixed'; readonly shift: { readonly x: number; readonly y: number } }

/**
 * Exponential damping of the position and/or aim point toward its driver
 * target, replayed deterministically on a fixed grid from the segment
 * start (M09 seekable-damping semantics). Channels default to both
 * position and aim.
 */
export interface CameraRigDamping {
  readonly lambdaPerSecond: number
  readonly gridSeconds?: number
  readonly carryThroughCuts?: boolean
  readonly channels?: readonly ('position' | 'aim')[]
}

/**
 * Seeded handheld secondary motion: bounded position offsets (meters,
 * camera-local) and angular offsets (degrees) as a pure function of
 * seed + absolute segment time. No state is carried between samples.
 */
export interface CameraRigHandheld {
  readonly seed: number
  readonly positionAmplitudeMeters: number
  readonly rotationAmplitudeDegrees: number
  readonly frequencyHz?: number
  readonly carryThroughCuts?: boolean
}

export interface CameraRigSecondary {
  readonly damping?: CameraRigDamping
  readonly handheld?: CameraRigHandheld
}

/**
 * One editable camera rig source. `startFrame`/`endFrame` bound the
 * inclusive active range on the clip clock; sampling outside it (or a
 * disabled rig) yields no pose and callers fall back to the saved/keyed
 * camera. `clipId`, when present, scopes the rig to one clip.
 */
export interface CameraRigRecord {
  readonly version: typeof CAMERA_RIG_VERSION
  readonly id: string
  readonly name?: string
  readonly enabled?: boolean
  readonly cameraId: string
  readonly clipId?: string
  readonly profile: CameraRigProfileKind
  readonly startFrame: number
  readonly endFrame: number
  readonly easing?: CameraKeyEasing
  readonly position: CameraRigPositionDriver
  readonly aim: CameraRigAimDriver
  readonly lens: CameraRigLensDriver
  readonly shift: CameraRigShiftDriver
  readonly secondary?: CameraRigSecondary
}

/** Document-adjacent container for rig records (M08/M09 pattern). */
export interface CameraRigCollection {
  readonly rigs?: readonly CameraRigRecord[]
}

/** Primary controls per profile (cinematics motion plan, M10 table). */
export const CAMERA_RIG_PROFILE_CONTROLS: Readonly<
  Record<CameraRigProfileKind, readonly string[]>
> = {
  chase: ['relative distance', 'height', 'lag'],
  shoulder: ['lateral offset', 'framing shift', 'aim lead'],
  dolly: ['travel along camera axis', 'lens'],
  orbit: ['pivot', 'radius', 'sweep', 'roll'],
  crane: ['lift', 'reach', 'aim weight'],
  'look-at': ['target', 'socket', 'up hint'],
  rail: ['independent path distance', 'aim'],
  handheld: ['seed', 'frequency', 'bounded angular and position offsets'],
}

/* ------------------------------------------------------------------------
 * Coded errors and diagnostics
 * ---------------------------------------------------------------------- */

export type CameraRigErrorCode =
  | 'RIG_INVALID_RECORD'
  | 'RIG_DUPLICATE_ID'
  | 'RIG_BUDGET_EXCEEDED'
  | 'RIG_UNKNOWN_CAMERA'
  | 'RIG_UNKNOWN_CLIP'
  | 'RIG_CLIP_MISMATCH'
  | 'RIG_UNKNOWN_SUBJECT'
  | 'RIG_UNKNOWN_ROUTE'
  | 'RIG_ROUTE_INVALID'
  | 'RIG_UNKNOWN_NODE'
  | 'RIG_LOCKED_CAMERA'
  | 'RIG_PROFILE_CHANNEL_MISMATCH'
  | 'RIG_CHANNEL_CONFLICT_BINDING'
  | 'RIG_DUPLICATE_OWNER'
  | 'RIG_LENS_PROJECTION_MISMATCH'
  | 'RIG_PROJECTION_BLEND_INCOMPATIBLE'
  | 'RIG_BLEND_RANGE_INVALID'
  | 'RIG_BAKE_BUDGET_EXCEEDED'
  | 'RIG_DAMPED_BUDGET_EXCEEDED'
  | 'RIG_INVALID_FRAME'

export class CameraRigError extends Error {
  readonly code: CameraRigErrorCode
  readonly rigId?: string
  readonly cameraId?: string

  constructor(
    code: CameraRigErrorCode,
    message: string,
    context: { readonly rigId?: string; readonly cameraId?: string } = {},
  ) {
    super(message)
    this.name = 'CameraRigError'
    this.code = code
    if (context.rigId !== undefined) this.rigId = context.rigId
    if (context.cameraId !== undefined) this.cameraId = context.cameraId
  }
}

export type CameraRigDiagnosticCode =
  | 'RIG_PROFILE_CHANNEL_MISMATCH'
  | 'RIG_CHANNEL_CONFLICT_BINDING_POSITION'
  | 'RIG_CHANNEL_CONFLICT_BINDING_AIM'
  | 'RIG_CHANNEL_CONFLICT_CAMERA_KEYS'
  | 'RIG_DUPLICATE_OWNER'
  | 'RIG_UNKNOWN_CAMERA'
  | 'RIG_UNKNOWN_CLIP'
  | 'RIG_CLIP_MISMATCH'
  | 'RIG_UNKNOWN_SUBJECT'
  | 'RIG_UNKNOWN_NODE'
  | 'RIG_UNKNOWN_ROUTE'
  | 'RIG_LENS_PROJECTION_MISMATCH'
  | 'RIG_LOOK_AT_COINCIDENT'
  | 'RIG_LOOK_AT_UP_PARALLEL'
  | 'RIG_CLEARANCE_NEAR_PLANE'
  | 'RIG_CLEARANCE_SUBJECT_CLIPPING'

export interface CameraRigDiagnostic {
  readonly code: CameraRigDiagnosticCode
  readonly severity: 'error' | 'warning'
  readonly rigId: string
  readonly cameraId: string
  readonly channel?: CameraRigChannel
  readonly frame?: number
  readonly frames?: readonly number[]
  readonly message: string
}

/* ------------------------------------------------------------------------
 * Small validation helpers
 * ---------------------------------------------------------------------- */

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function cloneVec3(value: Vec3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function vecIssue(value: unknown, label: string, issues: string[]): Vec3 | null {
  if (!isRecordObject(value)) {
    issues.push(`${label} must be an object with finite x, y and z`)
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
    issues.push(`${label} must have finite x, y and z components`)
    return null
  }
  return { x, y, z }
}

function numberIssue(
  value: unknown,
  label: string,
  issues: string[],
  predicate: (n: number) => boolean,
  expectation: string,
): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || !predicate(value)) {
    issues.push(`${label} must be ${expectation}; received ${String(value)}`)
    return null
  }
  return value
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

function vecLength(a: Vec3): number {
  return Math.hypot(a.x, a.y, a.z)
}

function normalizeVec(a: Vec3, label: string): Vec3 {
  const len = vecLength(a)
  if (!(len > 1e-12) || !Number.isFinite(len)) {
    throw new Error(`${label} must be a nonzero vector`)
  }
  return scaleVec(a, 1 / len)
}

function rotateVec(vector: Vec3, rotation: Quaternion): Vec3 {
  const qx = rotation.x
  const qy = rotation.y
  const qz = rotation.z
  const qw = rotation.w
  const tx = 2 * (qy * vector.z - qz * vector.y)
  const ty = 2 * (qz * vector.x - qx * vector.z)
  const tz = 2 * (qx * vector.y - qy * vector.x)
  return {
    x: vector.x + qw * tx + (qy * tz - qz * ty),
    y: vector.y + qw * ty + (qz * tx - qx * tz),
    z: vector.z + qw * tz + (qx * ty - qy * tx),
  }
}

function quatDot(a: Quaternion, b: Quaternion): number {
  return a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w
}

function quatAngleDegrees(a: Quaternion, b: Quaternion): number {
  const clamped = Math.min(Math.max(Math.abs(quatDot(a, b)), 0), 1)
  return (2 * Math.acos(clamped) * 180) / Math.PI
}

function negateQuat(q: Quaternion): Quaternion {
  return { x: -q.x, y: -q.y, z: -q.z, w: -q.w }
}

/** Shortest-path spherical interpolation (sign-aligned hemisphere). */
function slerpShortest(a: Quaternion, b: Quaternion, t: number): Quaternion {
  const qa = normalizeQuaternion(a)
  let qb = normalizeQuaternion(b)
  let cosine = quatDot(qa, qb)
  if (cosine < 0) {
    qb = negateQuat(qb)
    cosine = -cosine
  }
  const clamped = Math.min(Math.max(cosine, -1), 1)
  if (clamped > 0.9995) {
    return normalizeQuaternion({
      x: qa.x + (qb.x - qa.x) * t,
      y: qa.y + (qb.y - qa.y) * t,
      z: qa.z + (qb.z - qa.z) * t,
      w: qa.w + (qb.w - qa.w) * t,
    })
  }
  const theta = Math.acos(clamped)
  const sinTheta = Math.sin(theta)
  const wa = Math.sin((1 - t) * theta) / sinTheta
  const wb = Math.sin(t * theta) / sinTheta
  return normalizeQuaternion({
    x: qa.x * wa + qb.x * wb,
    y: qa.y * wa + qb.y * wb,
    z: qa.z * wa + qb.z * wb,
    w: qa.w * wa + qb.w * wb,
  })
}

function quatFromBasisXyz(xAxis: Vec3, yAxis: Vec3, zAxis: Vec3): Quaternion {
  const m11 = xAxis.x
  const m12 = yAxis.x
  const m13 = zAxis.x
  const m21 = xAxis.y
  const m22 = yAxis.y
  const m23 = zAxis.y
  const m31 = xAxis.z
  const m32 = yAxis.z
  const m33 = zAxis.z
  const trace = m11 + m22 + m33
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1)
    return normalizeQuaternion({
      x: (m32 - m23) * s,
      y: (m13 - m31) * s,
      z: (m21 - m12) * s,
      w: 0.25 / s,
    })
  }
  if (m11 > m22 && m11 > m33) {
    const s = 2 * Math.sqrt(1 + m11 - m22 - m33)
    return normalizeQuaternion({
      x: 0.25 * s,
      y: (m12 + m21) / s,
      z: (m13 + m31) / s,
      w: (m32 - m23) / s,
    })
  }
  if (m22 > m33) {
    const s = 2 * Math.sqrt(1 + m22 - m11 - m33)
    return normalizeQuaternion({
      x: (m12 + m21) / s,
      y: 0.25 * s,
      z: (m23 + m32) / s,
      w: (m13 - m31) / s,
    })
  }
  const s = 2 * Math.sqrt(1 + m33 - m11 - m22)
  return normalizeQuaternion({
    x: (m13 + m31) / s,
    y: (m23 + m32) / s,
    z: 0.25 * s,
    w: (m21 - m12) / s,
  })
}

function quatMultiply(left: Quaternion, right: Quaternion): Quaternion {
  return normalizeQuaternion({
    x: left.w * right.x + left.x * right.w + left.y * right.z - left.z * right.y,
    y: left.w * right.y - left.x * right.z + left.y * right.w + left.z * right.x,
    z: left.w * right.z + left.x * right.y - left.y * right.x + left.z * right.w,
    w: left.w * right.w - left.x * right.x - left.y * right.y - left.z * right.z,
  })
}

function quatFromAxisAngle(axis: Vec3, radians: number): Quaternion {
  const half = radians / 2
  const s = Math.sin(half)
  return normalizeQuaternion({
    x: axis.x * s,
    y: axis.y * s,
    z: axis.z * s,
    w: Math.cos(half),
  })
}

function easedProgress(u: number, easing: CameraKeyEasing | undefined): number {
  const clamped = Math.min(Math.max(u, 0), 1)
  if (easing === 'eased') {
    return clamped * clamped * (3 - 2 * clamped)
  }
  return clamped
}

function lerpNumber(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

function lerpVec3(a: Vec3, b: Vec3, t: number): Vec3 {
  return {
    x: lerpNumber(a.x, b.x, t),
    y: lerpNumber(a.y, b.y, t),
    z: lerpNumber(a.z, b.z, t),
  }
}

const POLE_DOT_EPSILON = 1e-6

/**
 * Camera orientation looking from `eye` at `target` with a twist about
 * the view direction. The up hint is projected against the view
 * direction; a hint (nearly) parallel to the view reports
 * `upParallel` and a deterministic least-aligned canonical up is used.
 * Camera convention: forward = local -Z, up = +Y.
 */
function lookRotation(
  eye: Vec3,
  target: Vec3,
  upHint: Vec3,
  rollDegrees: number,
): { readonly rotation: Quaternion; readonly upParallel: boolean } {
  const forward = normalizeVec(sub(target, eye), 'Camera rig aim direction')
  const candidates: Vec3[] = [
    upHint,
    { x: 0, y: 1, z: 0 },
    { x: 0, y: 0, z: 1 },
    { x: 1, y: 0, z: 0 },
  ]
  let up: Vec3 | null = null
  let upParallel = false
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index]
    if (vecLength(candidate) <= 1e-12) continue
    const projected = sub(candidate, scaleVec(forward, dotVec(candidate, forward)))
    if (vecLength(projected) > 1e-9) {
      if (index === 0) {
        const cLen = vecLength(candidate)
        const alignment = Math.abs(dotVec(candidate, forward)) / cLen
        upParallel = alignment > 1 - POLE_DOT_EPSILON
      }
      up = normalizeVec(projected, 'Camera rig up')
      break
    }
    if (index === 0) upParallel = true
  }
  if (up === null) {
    throw new Error('Camera rig aim has no usable up direction')
  }
  const right = normalizeVec(crossVec(forward, up), 'Camera rig right')
  const trueUp = crossVec(right, forward)
  const zAxis = scaleVec(forward, -1)
  const base = quatFromBasisXyz(right, trueUp, zAxis)
  if (rollDegrees === 0 || !Number.isFinite(rollDegrees)) {
    return { rotation: base, upParallel }
  }
  const twist = quatFromAxisAngle(forward, (rollDegrees * Math.PI) / 180)
  return { rotation: quatMultiply(twist, base), upParallel }
}

/* ------------------------------------------------------------------------
 * Record validation, clone, serialization, collections, modify
 * ---------------------------------------------------------------------- */

const POSITION_KINDS = ['saved', 'fixed', 'binding', 'subject', 'path', 'orbit', 'travel'] as const
const AIM_KINDS = ['saved', 'subject', 'world', 'blend', 'path-tangent'] as const
const LENS_KINDS = ['saved', 'fixed', 'ramp'] as const
const SHIFT_KINDS = ['saved', 'fixed'] as const

function validateEasingField(value: unknown, label: string, issues: string[]): void {
  if (value !== undefined && value !== 'linear' && value !== 'eased') {
    issues.push(`${label} easing must be 'linear' or 'eased'`)
  }
}

function validateAimEndpoint(
  value: unknown,
  label: string,
  issues: string[],
): void {
  if (!isRecordObject(value)) {
    issues.push(`${label} must be an object`)
    return
  }
  const kind = value.kind
  if (kind !== 'saved' && kind !== 'subject' && kind !== 'world') {
    issues.push(`${label} kind must be 'saved', 'subject' or 'world'`)
    return
  }
  if (kind === 'subject') {
    if (typeof value.subjectId !== 'string' || value.subjectId.trim().length === 0) {
      issues.push(`${label} subjectId must be a nonblank string`)
    }
    if (value.offset !== undefined) vecIssue(value.offset, `${label} offset`, issues)
    if (value.space !== undefined && value.space !== 'local' && value.space !== 'world') {
      issues.push(`${label} space must be 'local' or 'world'`)
    }
    if (value.leadMeters !== undefined) {
      numberIssue(value.leadMeters, `${label} leadMeters`, issues, () => true, 'finite')
    }
    if (value.upHint !== undefined) vecIssue(value.upHint, `${label} upHint`, issues)
  }
  if (kind === 'world') {
    vecIssue(value.point, `${label} point`, issues)
    if (value.upHint !== undefined) vecIssue(value.upHint, `${label} upHint`, issues)
  }
  if (value.rollDegrees !== undefined) {
    numberIssue(value.rollDegrees, `${label} rollDegrees`, issues, () => true, 'finite')
  }
}

function validatePositionDriver(value: unknown, issues: string[]): void {
  if (!isRecordObject(value)) {
    issues.push('Camera rig position driver must be an object')
    return
  }
  const kind = value.kind
  if (!(POSITION_KINDS as readonly string[]).includes(kind as string)) {
    issues.push(`Camera rig position kind must be one of ${POSITION_KINDS.join(', ')}`)
    return
  }
  switch (kind) {
    case 'fixed':
      vecIssue(value.point, 'Camera rig position point', issues)
      break
    case 'binding':
      if (typeof value.nodeId !== 'string' || value.nodeId.trim().length === 0) {
        issues.push('Camera rig binding position nodeId must be a nonblank string')
      }
      vecIssue(value.offset, 'Camera rig binding position offset', issues)
      if (value.space !== 'local' && value.space !== 'world') {
        issues.push("Camera rig binding position space must be 'local' or 'world'")
      }
      break
    case 'subject':
      if (typeof value.subjectId !== 'string' || value.subjectId.trim().length === 0) {
        issues.push('Camera rig subject position subjectId must be a nonblank string')
      }
      vecIssue(value.offset, 'Camera rig subject position offset', issues)
      break
    case 'path':
      if (typeof value.routeId !== 'string' || value.routeId.trim().length === 0) {
        issues.push('Camera rig path position routeId must be a nonblank string')
      }
      if (value.offset !== undefined) vecIssue(value.offset, 'Camera rig path offset', issues)
      for (const field of ['startFrame', 'endFrame'] as const) {
        const frame = value[field]
        if (frame !== undefined && (!Number.isSafeInteger(frame) || (frame as number) < 0)) {
          issues.push(`Camera rig path ${field} must be a non-negative integer frame`)
        }
      }
      // F3 (M10/1.17): the driver range itself must be ordered.
      if (
        Number.isSafeInteger(value.startFrame)
        && Number.isSafeInteger(value.endFrame)
        && (value.endFrame as number) < (value.startFrame as number)
      ) {
        issues.push('Camera rig path endFrame must be at or after startFrame')
      }
      break
    case 'orbit': {
      const hasNode = typeof value.pivotNodeId === 'string' && value.pivotNodeId.trim().length > 0
      const hasPoint = value.pivotPoint !== undefined
      if (hasNode === hasPoint) {
        issues.push('Camera rig orbit requires exactly one of pivotNodeId or pivotPoint')
      }
      if (value.pivotNodeId !== undefined && !hasNode) {
        issues.push('Camera rig orbit pivotNodeId must be a nonblank string when present')
      }
      if (hasPoint) vecIssue(value.pivotPoint, 'Camera rig orbit pivotPoint', issues)
      numberIssue(value.radiusMeters, 'Camera rig orbit radiusMeters', issues, (n) => n > 0, 'finite and greater than zero')
      if (value.axis !== undefined && value.axis !== 'x' && value.axis !== 'y' && value.axis !== 'z') {
        issues.push("Camera rig orbit axis must be 'x', 'y' or 'z'")
      }
      if (value.startAngleDegrees !== undefined) {
        numberIssue(value.startAngleDegrees, 'Camera rig orbit startAngleDegrees', issues, () => true, 'finite')
      }
      numberIssue(value.sweepDegrees, 'Camera rig orbit sweepDegrees', issues, (n) => n !== 0, 'finite and nonzero')
      validateEasingField(value.easing, 'Camera rig orbit', issues)
      break
    }
    case 'travel': {
      if (!isRecordObject(value.displacement)) {
        issues.push('Camera rig travel displacement must be an object')
      } else {
        for (const field of ['forward', 'right', 'up'] as const) {
          numberIssue(
            value.displacement[field],
            `Camera rig travel displacement.${field}`,
            issues,
            () => true,
            'finite',
          )
        }
      }
      validateEasingField(value.easing, 'Camera rig travel', issues)
      break
    }
    default:
      break
  }
}

function validateAimDriver(value: unknown, issues: string[]): void {
  if (!isRecordObject(value)) {
    issues.push('Camera rig aim driver must be an object')
    return
  }
  const kind = value.kind
  if (!(AIM_KINDS as readonly string[]).includes(kind as string)) {
    issues.push(`Camera rig aim kind must be one of ${AIM_KINDS.join(', ')}`)
    return
  }
  switch (kind) {
    case 'saved':
      if (value.rollDegrees !== undefined) {
        numberIssue(value.rollDegrees, 'Camera rig aim rollDegrees', issues, () => true, 'finite')
      }
      break
    case 'subject':
    case 'world':
      validateAimEndpoint(value, 'Camera rig aim', issues)
      break
    case 'blend':
      validateAimEndpoint(value.primary, 'Camera rig aim blend primary', issues)
      validateAimEndpoint(value.secondary, 'Camera rig aim blend secondary', issues)
      numberIssue(value.weight, 'Camera rig aim blend weight', issues, (n) => n >= 0 && n <= 1, 'finite with 0 <= weight <= 1')
      if (value.rollDegrees !== undefined) {
        numberIssue(value.rollDegrees, 'Camera rig aim blend rollDegrees', issues, () => true, 'finite')
      }
      if (value.upHint !== undefined) vecIssue(value.upHint, 'Camera rig aim blend upHint', issues)
      break
    case 'path-tangent':
      if (typeof value.routeId !== 'string' || value.routeId.trim().length === 0) {
        issues.push('Camera rig path-tangent aim routeId must be a nonblank string')
      }
      if (value.lookAheadMeters !== undefined) {
        numberIssue(value.lookAheadMeters, 'Camera rig path-tangent lookAheadMeters', issues, (n) => n >= 0, 'finite and non-negative')
      }
      if (value.rollDegrees !== undefined) {
        numberIssue(value.rollDegrees, 'Camera rig path-tangent rollDegrees', issues, () => true, 'finite')
      }
      if (value.upHint !== undefined) vecIssue(value.upHint, 'Camera rig path-tangent upHint', issues)
      break
    default:
      break
  }
}

function validateLensDriver(value: unknown, issues: string[]): void {
  if (!isRecordObject(value)) {
    issues.push('Camera rig lens driver must be an object')
    return
  }
  const kind = value.kind
  if (!(LENS_KINDS as readonly string[]).includes(kind as string)) {
    issues.push(`Camera rig lens kind must be one of ${LENS_KINDS.join(', ')}`)
    return
  }
  if (kind === 'saved') return
  const fovFields = kind === 'fixed'
    ? ['fovDegrees']
    : ['startFovDegrees', 'endFovDegrees']
  const orthoFields = kind === 'fixed'
    ? ['orthoHeight']
    : ['startOrthoHeight', 'endOrthoHeight']
  const hasFov = fovFields.some((field) => value[field] !== undefined)
  const hasOrtho = orthoFields.some((field) => value[field] !== undefined)
  if (hasFov === hasOrtho) {
    issues.push('Camera rig lens must declare exactly one of the fov pair or the ortho pair')
  }
  for (const field of fovFields) {
    if (value[field] !== undefined) {
      numberIssue(
        value[field],
        `Camera rig lens ${field}`,
        issues,
        (n) => n >= CAMERA_RIG_MIN_FOV_DEGREES && n <= CAMERA_RIG_MAX_FOV_DEGREES,
        `finite with ${CAMERA_RIG_MIN_FOV_DEGREES} <= fov <= ${CAMERA_RIG_MAX_FOV_DEGREES}`,
      )
    }
  }
  for (const field of orthoFields) {
    if (value[field] !== undefined) {
      numberIssue(value[field], `Camera rig lens ${field}`, issues, (n) => n > 0, 'finite and greater than zero')
    }
  }
  if (kind === 'ramp') {
    const complete = hasFov
      ? value.startFovDegrees !== undefined && value.endFovDegrees !== undefined
      : value.startOrthoHeight !== undefined && value.endOrthoHeight !== undefined
    if (!complete) {
      issues.push('Camera rig lens ramp must declare both ramp endpoints')
    }
    validateEasingField(value.easing, 'Camera rig lens ramp', issues)
  }
}

function validateShiftDriver(value: unknown, issues: string[]): void {
  if (!isRecordObject(value)) {
    issues.push('Camera rig shift driver must be an object')
    return
  }
  if (!(SHIFT_KINDS as readonly string[]).includes(value.kind as string)) {
    issues.push(`Camera rig shift kind must be one of ${SHIFT_KINDS.join(', ')}`)
    return
  }
  if (value.kind === 'fixed') {
    if (!isRecordObject(value.shift)) {
      issues.push('Camera rig shift must be an object with finite x and y')
    } else {
      numberIssue(value.shift.x, 'Camera rig shift.x', issues, () => true, 'finite')
      numberIssue(value.shift.y, 'Camera rig shift.y', issues, () => true, 'finite')
    }
  }
}

function validateSecondary(value: unknown, issues: string[]): void {
  if (value === undefined) return
  if (!isRecordObject(value)) {
    issues.push('Camera rig secondary motion must be an object')
    return
  }
  if (value.damping !== undefined) {
    if (!isRecordObject(value.damping)) {
      issues.push('Camera rig damping must be an object')
    } else {
      numberIssue(value.damping.lambdaPerSecond, 'Camera rig damping lambdaPerSecond', issues, (n) => n > 0, 'finite and greater than zero')
      if (value.damping.gridSeconds !== undefined) {
        numberIssue(value.damping.gridSeconds, 'Camera rig damping gridSeconds', issues, (n) => n > 0, 'finite and greater than zero')
      }
      if (value.damping.carryThroughCuts !== undefined && typeof value.damping.carryThroughCuts !== 'boolean') {
        issues.push('Camera rig damping carryThroughCuts must be a boolean')
      }
      if (value.damping.channels !== undefined) {
        if (!Array.isArray(value.damping.channels)) {
          issues.push('Camera rig damping channels must be an array')
        } else {
          for (const channel of value.damping.channels) {
            if (channel !== 'position' && channel !== 'aim') {
              issues.push("Camera rig damping channels entries must be 'position' or 'aim'")
            }
          }
        }
      }
    }
  }
  if (value.handheld !== undefined) {
    if (!isRecordObject(value.handheld)) {
      issues.push('Camera rig handheld motion must be an object')
    } else {
      const seed = value.handheld.seed
      if (
        typeof seed !== 'number'
        || !Number.isSafeInteger(seed)
        || seed < 0
        || seed > 0xffffffff
      ) {
        issues.push('Camera rig handheld seed must be an unsigned 32-bit integer')
      }
      numberIssue(
        value.handheld.positionAmplitudeMeters,
        'Camera rig handheld positionAmplitudeMeters',
        issues,
        (n) => n >= 0 && n <= MAX_CAMERA_RIG_HANDHELD_POSITION_METERS,
        `finite with 0 <= amplitude <= ${MAX_CAMERA_RIG_HANDHELD_POSITION_METERS}`,
      )
      numberIssue(
        value.handheld.rotationAmplitudeDegrees,
        'Camera rig handheld rotationAmplitudeDegrees',
        issues,
        (n) => n >= 0 && n <= MAX_CAMERA_RIG_HANDHELD_ROTATION_DEGREES,
        `finite with 0 <= amplitude <= ${MAX_CAMERA_RIG_HANDHELD_ROTATION_DEGREES}`,
      )
      if (value.handheld.frequencyHz !== undefined) {
        numberIssue(value.handheld.frequencyHz, 'Camera rig handheld frequencyHz', issues, (n) => n > 0 && n <= 20, 'finite with 0 < frequency <= 20')
      }
      if (value.handheld.carryThroughCuts !== undefined && typeof value.handheld.carryThroughCuts !== 'boolean') {
        issues.push('Camera rig handheld carryThroughCuts must be a boolean')
      }
    }
  }
}

/**
 * Profile driver rules (the M10 table as validation). Returns coded
 * issue strings (message text carries the profile/channel context) used
 * by both structural validation and ownership diagnostics.
 */
function profileRuleIssues(record: CameraRigRecord): string[] {
  const issues: string[] = []
  const pos = record.position
  const aim = record.aim
  switch (record.profile) {
    case 'chase': {
      if (pos.kind !== 'subject') {
        issues.push('Chase rig position channel must be owned by a subject-relative driver')
      } else if (!(pos.offset.z < 0)) {
        issues.push('Chase rig subject offset must place the camera behind the subject (offset.z < 0; distance = -offset.z, height = offset.y)')
      }
      if (aim.kind !== 'subject' || pos.kind !== 'subject' || aim.subjectId !== pos.subjectId) {
        issues.push('Chase rig aim channel must aim at the same subject as its position channel')
      }
      break
    }
    case 'shoulder': {
      if (pos.kind !== 'subject') {
        issues.push('Shoulder rig position channel must be owned by a subject-relative driver')
      } else if (Math.abs(pos.offset.x) <= 1e-9) {
        issues.push('Shoulder rig subject offset must carry a nonzero lateral (x) offset choosing the frame side')
      }
      if (aim.kind !== 'subject' || pos.kind !== 'subject' || aim.subjectId !== pos.subjectId) {
        issues.push('Shoulder rig aim channel must aim at the same subject as its position channel')
      }
      if (record.shift.kind !== 'fixed') {
        issues.push('Shoulder rig shift channel must be owned by the rig framing shift')
      }
      break
    }
    case 'dolly': {
      if (pos.kind !== 'travel') {
        issues.push('Dolly rig position channel must be owned by a travel driver along the camera axis')
      } else if (pos.displacement.right !== 0 || pos.displacement.up !== 0 || pos.displacement.forward === 0) {
        issues.push('Dolly rig travel must be purely along the camera forward axis (right and up zero, forward nonzero)')
      }
      if (aim.kind !== 'saved') {
        issues.push('Dolly rig aim channel must stay with the saved camera so travel and lens edit independently')
      }
      break
    }
    case 'orbit': {
      if (pos.kind !== 'orbit') {
        issues.push('Orbit rig position channel must be owned by an orbit driver')
      } else if (pos.pivotNodeId !== undefined) {
        if (aim.kind !== 'subject' || aim.subjectId !== pos.pivotNodeId) {
          issues.push('Orbit rig aim channel must aim at its pivot node')
        }
      } else if (aim.kind !== 'world') {
        issues.push('Orbit rig aim channel must aim at its world pivot point')
      }
      break
    }
    case 'crane': {
      if (pos.kind !== 'travel') {
        issues.push('Crane rig position channel must be owned by a travel driver')
      } else if (pos.displacement.up === 0) {
        issues.push('Crane rig travel must carry a nonzero lift (up displacement); reach is the forward displacement')
      }
      if (aim.kind !== 'blend') {
        issues.push('Crane rig aim channel must blend the saved aim toward the subject by its aim weight')
      } else {
        const endpoints = [aim.primary.kind, aim.secondary.kind]
        if (!endpoints.includes('subject')) {
          issues.push('Crane rig aim blend must include the subject endpoint (aim weight toward it)')
        }
        if (!endpoints.includes('saved')) {
          issues.push('Crane rig aim blend must retain the saved endpoint')
        }
      }
      break
    }
    case 'look-at': {
      if (pos.kind === 'path' || pos.kind === 'orbit' || pos.kind === 'travel') {
        issues.push('Look-at rig position channel must stay with the saved, fixed, binding or subject pose')
      }
      if (aim.kind !== 'subject' && aim.kind !== 'world') {
        issues.push('Look-at rig aim channel must own an explicit subject or world target')
      }
      break
    }
    case 'rail': {
      if (pos.kind !== 'path') {
        issues.push('Rail rig position channel must be owned by a path driver')
      }
      if (aim.kind === 'path-tangent' && pos.kind === 'path' && aim.routeId !== pos.routeId) {
        issues.push('Rail rig path-tangent aim must follow the same route as its position channel')
      }
      break
    }
    case 'handheld': {
      if (record.secondary?.handheld === undefined) {
        issues.push('Handheld rig must declare seeded handheld secondary motion')
      }
      if (pos.kind === 'path' || pos.kind === 'orbit' || pos.kind === 'travel') {
        issues.push('Handheld rig position channel must stay with the saved, fixed, binding or subject pose (handheld is secondary motion)')
      }
      if (aim.kind === 'blend' || aim.kind === 'path-tangent') {
        issues.push('Handheld rig aim channel must stay with the saved, subject or world aim')
      }
      break
    }
    default:
      break
  }
  return issues
}

/** Non-throwing structural + profile validation for one rig record. */
export function validateCameraRigRecord(input: unknown): string[] {
  const issues: string[] = []
  if (!isRecordObject(input)) {
    return ['Camera rig record must be an object']
  }
  if (input.version !== CAMERA_RIG_VERSION) {
    issues.push(`Camera rig version must be ${CAMERA_RIG_VERSION}; received ${String(input.version)}`)
  }
  if (typeof input.id !== 'string' || input.id.trim().length === 0) {
    issues.push('Camera rig id must be a nonblank string')
  }
  if (input.name !== undefined && (typeof input.name !== 'string' || input.name.trim().length === 0)) {
    issues.push('Camera rig name must be a nonblank string when present')
  }
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    issues.push('Camera rig enabled must be a boolean when present')
  }
  if (typeof input.cameraId !== 'string' || input.cameraId.trim().length === 0) {
    issues.push('Camera rig cameraId must be a nonblank string')
  }
  if (input.clipId !== undefined && (typeof input.clipId !== 'string' || input.clipId.trim().length === 0)) {
    issues.push('Camera rig clipId must be a nonblank string when present')
  }
  if (!(CAMERA_RIG_PROFILE_KINDS as readonly string[]).includes(input.profile as string)) {
    issues.push(`Camera rig profile must be one of ${CAMERA_RIG_PROFILE_KINDS.join(', ')}`)
  }
  const start = input.startFrame
  const end = input.endFrame
  if (!Number.isSafeInteger(start) || (start as number) < 0) {
    issues.push('Camera rig startFrame must be a non-negative integer')
  }
  if (!Number.isSafeInteger(end) || (end as number) < 0) {
    issues.push('Camera rig endFrame must be a non-negative integer')
  }
  if (
    Number.isSafeInteger(start)
    && Number.isSafeInteger(end)
    && (end as number) < (start as number)
  ) {
    issues.push('Camera rig endFrame must be at or after startFrame')
  }
  validateEasingField(input.easing, 'Camera rig', issues)
  validatePositionDriver(input.position, issues)
  // F3 (M10/1.17): effective path-driver range (driver frames falling
  // back to the rig range) must also be ordered.
  if (
    isRecordObject(input.position)
    && input.position.kind === 'path'
    && Number.isSafeInteger(start)
    && Number.isSafeInteger(end)
  ) {
    const driver = input.position
    const effStart = Number.isSafeInteger(driver.startFrame)
      ? (driver.startFrame as number)
      : (start as number)
    const effEnd = Number.isSafeInteger(driver.endFrame)
      ? (driver.endFrame as number)
      : (end as number)
    if (effEnd < effStart) {
      issues.push(
        `Camera rig path effective range ${effStart}-${effEnd} is inverted (path startFrame/endFrame must bracket the rig range in order)`,
      )
    }
  }
  validateAimDriver(input.aim, issues)
  validateLensDriver(input.lens, issues)
  validateShiftDriver(input.shift, issues)
  validateSecondary(input.secondary, issues)
  if (issues.length === 0) {
    // Profile rules only run on a structurally sound record.
    issues.push(...profileRuleIssues(input as unknown as CameraRigRecord))
  }
  return issues
}

function clonePositionDriver(driver: CameraRigPositionDriver): CameraRigPositionDriver {
  switch (driver.kind) {
    case 'saved':
      return { kind: 'saved' }
    case 'fixed':
      return { kind: 'fixed', point: cloneVec3(driver.point) }
    case 'binding':
      return {
        kind: 'binding',
        nodeId: driver.nodeId,
        offset: cloneVec3(driver.offset),
        space: driver.space,
      }
    case 'subject':
      return {
        kind: 'subject',
        subjectId: driver.subjectId,
        offset: cloneVec3(driver.offset),
      }
    case 'path':
      return {
        kind: 'path',
        routeId: driver.routeId,
        ...(driver.offset === undefined ? {} : { offset: cloneVec3(driver.offset) }),
        ...(driver.startFrame === undefined ? {} : { startFrame: driver.startFrame }),
        ...(driver.endFrame === undefined ? {} : { endFrame: driver.endFrame }),
      }
    case 'orbit':
      return {
        kind: 'orbit',
        ...(driver.pivotNodeId === undefined ? {} : { pivotNodeId: driver.pivotNodeId }),
        ...(driver.pivotPoint === undefined ? {} : { pivotPoint: cloneVec3(driver.pivotPoint) }),
        radiusMeters: driver.radiusMeters,
        ...(driver.axis === undefined ? {} : { axis: driver.axis }),
        ...(driver.startAngleDegrees === undefined
          ? {}
          : { startAngleDegrees: driver.startAngleDegrees }),
        sweepDegrees: driver.sweepDegrees,
        ...(driver.easing === undefined ? {} : { easing: driver.easing }),
      }
    case 'travel':
      return {
        kind: 'travel',
        displacement: { ...driver.displacement },
        ...(driver.easing === undefined ? {} : { easing: driver.easing }),
      }
    default:
      return driver
  }
}

function cloneAimEndpoint(endpoint: CameraRigAimEndpoint): CameraRigAimEndpoint {
  switch (endpoint.kind) {
    case 'saved':
      return {
        kind: 'saved',
        ...(endpoint.rollDegrees === undefined ? {} : { rollDegrees: endpoint.rollDegrees }),
      }
    case 'subject':
      return {
        kind: 'subject',
        subjectId: endpoint.subjectId,
        ...(endpoint.offset === undefined ? {} : { offset: cloneVec3(endpoint.offset) }),
        ...(endpoint.space === undefined ? {} : { space: endpoint.space }),
        ...(endpoint.leadMeters === undefined ? {} : { leadMeters: endpoint.leadMeters }),
        ...(endpoint.rollDegrees === undefined ? {} : { rollDegrees: endpoint.rollDegrees }),
        ...(endpoint.upHint === undefined ? {} : { upHint: cloneVec3(endpoint.upHint) }),
      }
    case 'world':
      return {
        kind: 'world',
        point: cloneVec3(endpoint.point),
        ...(endpoint.rollDegrees === undefined ? {} : { rollDegrees: endpoint.rollDegrees }),
        ...(endpoint.upHint === undefined ? {} : { upHint: cloneVec3(endpoint.upHint) }),
      }
    default:
      return endpoint
  }
}

function cloneAimDriver(driver: CameraRigAimDriver): CameraRigAimDriver {
  switch (driver.kind) {
    case 'saved':
    case 'subject':
    case 'world':
      return cloneAimEndpoint(driver)
    case 'blend':
      return {
        kind: 'blend',
        primary: cloneAimEndpoint(driver.primary),
        secondary: cloneAimEndpoint(driver.secondary),
        weight: driver.weight,
        ...(driver.rollDegrees === undefined ? {} : { rollDegrees: driver.rollDegrees }),
        ...(driver.upHint === undefined ? {} : { upHint: cloneVec3(driver.upHint) }),
      }
    case 'path-tangent':
      return {
        kind: 'path-tangent',
        routeId: driver.routeId,
        ...(driver.lookAheadMeters === undefined
          ? {}
          : { lookAheadMeters: driver.lookAheadMeters }),
        ...(driver.rollDegrees === undefined ? {} : { rollDegrees: driver.rollDegrees }),
        ...(driver.upHint === undefined ? {} : { upHint: cloneVec3(driver.upHint) }),
      }
    default:
      return driver
  }
}

function cloneLensDriver(driver: CameraRigLensDriver): CameraRigLensDriver {
  switch (driver.kind) {
    case 'saved':
      return { kind: 'saved' }
    case 'fixed':
      return {
        kind: 'fixed',
        ...(driver.fovDegrees === undefined ? {} : { fovDegrees: driver.fovDegrees }),
        ...(driver.orthoHeight === undefined ? {} : { orthoHeight: driver.orthoHeight }),
      }
    case 'ramp':
      return {
        kind: 'ramp',
        ...(driver.startFovDegrees === undefined ? {} : { startFovDegrees: driver.startFovDegrees }),
        ...(driver.endFovDegrees === undefined ? {} : { endFovDegrees: driver.endFovDegrees }),
        ...(driver.startOrthoHeight === undefined
          ? {}
          : { startOrthoHeight: driver.startOrthoHeight }),
        ...(driver.endOrthoHeight === undefined ? {} : { endOrthoHeight: driver.endOrthoHeight }),
        ...(driver.easing === undefined ? {} : { easing: driver.easing }),
      }
    default:
      return driver
  }
}

function cloneShiftDriver(driver: CameraRigShiftDriver): CameraRigShiftDriver {
  return driver.kind === 'saved'
    ? { kind: 'saved' }
    : { kind: 'fixed', shift: { ...driver.shift } }
}

function cloneSecondary(secondary: CameraRigSecondary): CameraRigSecondary {
  return {
    ...(secondary.damping === undefined
      ? {}
      : {
          damping: {
            lambdaPerSecond: secondary.damping.lambdaPerSecond,
            ...(secondary.damping.gridSeconds === undefined
              ? {}
              : { gridSeconds: secondary.damping.gridSeconds }),
            ...(secondary.damping.carryThroughCuts === undefined
              ? {}
              : { carryThroughCuts: secondary.damping.carryThroughCuts }),
            ...(secondary.damping.channels === undefined
              ? {}
              : { channels: [...secondary.damping.channels] }),
          },
        }),
    ...(secondary.handheld === undefined
      ? {}
      : {
          handheld: {
            seed: secondary.handheld.seed,
            positionAmplitudeMeters: secondary.handheld.positionAmplitudeMeters,
            rotationAmplitudeDegrees: secondary.handheld.rotationAmplitudeDegrees,
            ...(secondary.handheld.frequencyHz === undefined
              ? {}
              : { frequencyHz: secondary.handheld.frequencyHz }),
            ...(secondary.handheld.carryThroughCuts === undefined
              ? {}
              : { carryThroughCuts: secondary.handheld.carryThroughCuts }),
          },
        }),
  }
}

function cloneRigRecordRecord(record: CameraRigRecord): CameraRigRecord {
  return {
    version: CAMERA_RIG_VERSION,
    id: record.id,
    ...(record.name === undefined ? {} : { name: record.name }),
    ...(record.enabled === undefined ? {} : { enabled: record.enabled }),
    cameraId: record.cameraId,
    ...(record.clipId === undefined ? {} : { clipId: record.clipId }),
    profile: record.profile,
    startFrame: record.startFrame,
    endFrame: record.endFrame,
    ...(record.easing === undefined ? {} : { easing: record.easing }),
    position: clonePositionDriver(record.position),
    aim: cloneAimDriver(record.aim),
    lens: cloneLensDriver(record.lens),
    shift: cloneShiftDriver(record.shift),
    ...(record.secondary === undefined ? {} : { secondary: cloneSecondary(record.secondary) }),
  }
}

/**
 * Validate an unknown value into a deep-copied rig record; throws a
 * coded `RIG_INVALID_RECORD` listing every issue.
 */
export function normalizeCameraRigRecord(input: unknown): CameraRigRecord {
  const issues = validateCameraRigRecord(input)
  if (issues.length > 0) {
    const id = isRecordObject(input) && typeof input.id === 'string' ? input.id : undefined
    throw new CameraRigError(
      'RIG_INVALID_RECORD',
      `Invalid camera rig record: ${issues.join('; ')}`,
      id === undefined ? {} : { rigId: id },
    )
  }
  return cloneRigRecordRecord(input as CameraRigRecord)
}

/** Deep clone (optionally under a new stable id); input never mutated. */
export function cloneCameraRigRecord(
  record: CameraRigRecord,
  newId?: string,
  newName?: string,
): CameraRigRecord {
  const cloned = cloneRigRecordRecord(record)
  if (newId !== undefined && newId.trim().length === 0) {
    throw new Error('Cloned camera rig id must be nonblank when supplied')
  }
  if (newName !== undefined && newName.trim().length === 0) {
    throw new Error('Cloned camera rig name must be nonblank when supplied')
  }
  return {
    ...cloned,
    ...(newId === undefined ? {} : { id: newId }),
    ...(newName === undefined ? {} : { name: newName }),
  }
}

/**
 * JSON-safe plain-object shape for persistence. Absent optional fields
 * are omitted, so legacy-shaped records serialize byte-identically.
 */
export function serializeCameraRigRecord(record: CameraRigRecord): CameraRigRecord {
  return normalizeCameraRigRecord(record)
}

/** Inverse of {@link serializeCameraRigRecord}; validates deterministically. */
export function deserializeCameraRigRecord(input: unknown): CameraRigRecord {
  return normalizeCameraRigRecord(input)
}

/** Immutable collection add; removing the last rig restores `{}`. */
export function addCameraRigToCollection(
  collection: CameraRigCollection,
  record: CameraRigRecord,
): CameraRigCollection {
  const normalized = normalizeCameraRigRecord(record)
  const rigs = collection.rigs ?? []
  if (rigs.some((rig) => rig.id === normalized.id)) {
    throw new CameraRigError(
      'RIG_DUPLICATE_ID',
      `Camera rig collection already contains rig "${normalized.id}"`,
      { rigId: normalized.id, cameraId: normalized.cameraId },
    )
  }
  if (rigs.length + 1 > MAX_CAMERA_RIGS) {
    throw new CameraRigError(
      'RIG_BUDGET_EXCEEDED',
      `Camera rig collection accepts at most ${MAX_CAMERA_RIGS} rigs`,
      { rigId: normalized.id, cameraId: normalized.cameraId },
    )
  }
  return { rigs: [...rigs.map((rig) => cloneRigRecordRecord(rig)), normalized] }
}

export function replaceCameraRigInCollection(
  collection: CameraRigCollection,
  record: CameraRigRecord,
): CameraRigCollection {
  const normalized = normalizeCameraRigRecord(record)
  const rigs = collection.rigs ?? []
  const index = rigs.findIndex((rig) => rig.id === normalized.id)
  if (index < 0) {
    throw new CameraRigError(
      'RIG_INVALID_RECORD',
      `Camera rig collection has no rig "${normalized.id}" to replace`,
      { rigId: normalized.id, cameraId: normalized.cameraId },
    )
  }
  const next = rigs.map((rig, i) => (i === index ? normalized : cloneRigRecordRecord(rig)))
  return { rigs: next }
}

export function removeCameraRigFromCollection(
  collection: CameraRigCollection,
  rigId: string,
): CameraRigCollection {
  const rigs = (collection.rigs ?? []).filter((rig) => rig.id !== rigId)
  if (rigs.length === 0) return {}
  return { rigs: rigs.map((rig) => cloneRigRecordRecord(rig)) }
}

export function getCameraRig(
  collection: CameraRigCollection,
  rigId: string,
): CameraRigRecord | undefined {
  return collection.rigs?.find((rig) => rig.id === rigId)
}

/**
 * Node ids a rig references (subjects, binding/pivot nodes): the
 * delete-pruning / remap surface (1.17 wiring).
 */
export function cameraRigReferencedNodeIds(record: CameraRigRecord): readonly string[] {
  const ids = new Set<string>()
  const pos = record.position
  if (pos.kind === 'binding') ids.add(pos.nodeId)
  if (pos.kind === 'subject') ids.add(pos.subjectId)
  if (pos.kind === 'orbit' && pos.pivotNodeId !== undefined) ids.add(pos.pivotNodeId)
  const aimSubject = (endpoint: CameraRigAimEndpoint): void => {
    if (endpoint.kind === 'subject') ids.add(endpoint.subjectId)
  }
  if (record.aim.kind === 'blend') {
    aimSubject(record.aim.primary)
    aimSubject(record.aim.secondary)
  } else if (
    record.aim.kind === 'saved'
    || record.aim.kind === 'subject'
    || record.aim.kind === 'world'
  ) {
    aimSubject(record.aim)
  }
  return [...ids]
}

/** Id remaps applied by {@link remapCameraRigIds} (1.17 clone lifecycle). */
export interface CameraRigRemap {
  readonly nodeIds?: ReadonlyMap<string, string>
  readonly routeIds?: ReadonlyMap<string, string>
  readonly cameraIds?: ReadonlyMap<string, string>
  readonly clipIds?: ReadonlyMap<string, string>
}

function remapPositionDriver(
  driver: CameraRigPositionDriver,
  remap: CameraRigRemap,
): CameraRigPositionDriver {
  const cloned = clonePositionDriver(driver)
  switch (cloned.kind) {
    case 'binding':
      return { ...cloned, nodeId: remap.nodeIds?.get(cloned.nodeId) ?? cloned.nodeId }
    case 'subject':
      return { ...cloned, subjectId: remap.nodeIds?.get(cloned.subjectId) ?? cloned.subjectId }
    case 'path':
      return { ...cloned, routeId: remap.routeIds?.get(cloned.routeId) ?? cloned.routeId }
    case 'orbit':
      return {
        ...cloned,
        ...(cloned.pivotNodeId === undefined
          ? {}
          : { pivotNodeId: remap.nodeIds?.get(cloned.pivotNodeId) ?? cloned.pivotNodeId }),
      }
    default:
      return cloned
  }
}

function remapAimEndpoint(
  endpoint: CameraRigAimEndpoint,
  remap: CameraRigRemap,
): CameraRigAimEndpoint {
  const cloned = cloneAimEndpoint(endpoint)
  return cloned.kind === 'subject'
    ? { ...cloned, subjectId: remap.nodeIds?.get(cloned.subjectId) ?? cloned.subjectId }
    : cloned
}

function remapAimDriver(driver: CameraRigAimDriver, remap: CameraRigRemap): CameraRigAimDriver {
  const cloned = cloneAimDriver(driver)
  switch (cloned.kind) {
    case 'blend':
      return {
        ...cloned,
        primary: remapAimEndpoint(cloned.primary, remap),
        secondary: remapAimEndpoint(cloned.secondary, remap),
      }
    case 'path-tangent':
      return { ...cloned, routeId: remap.routeIds?.get(cloned.routeId) ?? cloned.routeId }
    case 'saved':
    case 'subject':
    case 'world':
      return remapAimEndpoint(cloned, remap) as CameraRigAimDriver
    default:
      return cloned
  }
}

/**
 * Remap camera/clip/node/route references of one rig (1.17 wiring clone
 * lifecycle); the input is never mutated.
 */
export function remapCameraRigIds(
  record: CameraRigRecord,
  remap: CameraRigRemap,
): CameraRigRecord {
  const cloned = cloneCameraRigRecord(record)
  return {
    ...cloned,
    cameraId: remap.cameraIds?.get(cloned.cameraId) ?? cloned.cameraId,
    ...(cloned.clipId === undefined
      ? {}
      : { clipId: remap.clipIds?.get(cloned.clipId) ?? cloned.clipId }),
    position: remapPositionDriver(cloned.position, remap),
    aim: remapAimDriver(cloned.aim, remap),
  }
}

/**
 * Channels a rig actually drives (and therefore owns against sibling
 * rigs and direct keys). A `saved` driver owns nothing by itself;
 * seeded handheld owns position+aim offsets and damping owns the
 * channels it smooths.
 */
/**
 * F1 (M10/1.17): damping with `channels` undefined owns BOTH position and
 * aim (the sampling default); an explicit channel list owns only those.
 */
function dampingOwnsChannel(
  record: CameraRigRecord,
  channel: 'position' | 'aim',
): boolean {
  const damping = record.secondary?.damping
  return damping !== undefined
    && (damping.channels === undefined || damping.channels.includes(channel))
}

export function cameraRigOwnedChannels(record: CameraRigRecord): readonly CameraRigChannel[] {
  const owned = new Set<CameraRigChannel>()
  if (
    record.position.kind !== 'saved'
    || record.secondary?.handheld !== undefined
    || dampingOwnsChannel(record, 'position')
  ) {
    owned.add('position')
  }
  const aimRoll =
    (record.aim.kind === 'saved' && (record.aim.rollDegrees ?? 0) !== 0)
    || (record.aim.kind === 'subject' && (record.aim.rollDegrees ?? 0) !== 0)
    || (record.aim.kind === 'world' && (record.aim.rollDegrees ?? 0) !== 0)
  if (
    record.aim.kind !== 'saved'
    || aimRoll
    || record.secondary?.handheld !== undefined
    || dampingOwnsChannel(record, 'aim')
  ) {
    owned.add('aim')
  }
  if (record.lens.kind !== 'saved') owned.add('lens')
  if (record.shift.kind === 'fixed') owned.add('shift')
  if (record.secondary !== undefined && (record.secondary.damping !== undefined || record.secondary.handheld !== undefined)) {
    owned.add('secondary')
  }
  return CAMERA_RIG_CHANNELS.filter((channel) => owned.has(channel))
}

export interface CameraRigSummary {
  readonly id: string
  readonly profile: CameraRigProfileKind
  readonly cameraId: string
  readonly clipId: string | null
  readonly enabled: boolean
  readonly range: { readonly startFrame: number; readonly endFrame: number }
  readonly ownedChannels: readonly CameraRigChannel[]
  readonly positionDriver: string
  readonly aimDriver: string
  readonly lensDriver: string
  readonly shiftDriver: string
  readonly hasDamping: boolean
  readonly hasHandheld: boolean
}

/** Deterministic bounded readback of one rig record. */
export function cameraRigSummary(record: CameraRigRecord): CameraRigSummary {
  return {
    id: record.id,
    profile: record.profile,
    cameraId: record.cameraId,
    clipId: record.clipId ?? null,
    enabled: record.enabled !== false,
    range: { startFrame: record.startFrame, endFrame: record.endFrame },
    ownedChannels: cameraRigOwnedChannels(record),
    positionDriver: record.position.kind,
    aimDriver: record.aim.kind,
    lensDriver: record.lens.kind,
    shiftDriver: record.shift.kind,
    hasDamping: record.secondary?.damping !== undefined,
    hasHandheld: record.secondary?.handheld !== undefined,
  }
}

export interface CameraRigPatch {
  readonly name?: string
  readonly enabled?: boolean
  readonly cameraId?: string
  readonly clipId?: string
  readonly profile?: CameraRigProfileKind
  readonly startFrame?: number
  readonly endFrame?: number
  readonly easing?: CameraKeyEasing
  readonly position?: CameraRigPositionDriver
  readonly aim?: CameraRigAimDriver
  readonly lens?: CameraRigLensDriver
  readonly shift?: CameraRigShiftDriver
  readonly secondary?: CameraRigSecondary
}

/**
 * Apply a typed patch to one rig (the modify half of plan/inspect/
 * modify/bake). The result is validated as a whole; a rejected patch
 * throws coded and leaves the source untouched.
 */
export function modifyCameraRigRecord(
  record: CameraRigRecord,
  patch: CameraRigPatch,
): CameraRigRecord {
  const next: CameraRigRecord = {
    ...cloneRigRecordRecord(record),
    ...(patch.name === undefined ? {} : { name: patch.name }),
    ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
    ...(patch.cameraId === undefined ? {} : { cameraId: patch.cameraId }),
    ...(patch.clipId === undefined ? {} : { clipId: patch.clipId }),
    ...(patch.profile === undefined ? {} : { profile: patch.profile }),
    ...(patch.startFrame === undefined ? {} : { startFrame: patch.startFrame }),
    ...(patch.endFrame === undefined ? {} : { endFrame: patch.endFrame }),
    ...(patch.easing === undefined ? {} : { easing: patch.easing }),
    ...(patch.position === undefined ? {} : { position: clonePositionDriver(patch.position) }),
    ...(patch.aim === undefined ? {} : { aim: cloneAimDriver(patch.aim) }),
    ...(patch.lens === undefined ? {} : { lens: cloneLensDriver(patch.lens) }),
    ...(patch.shift === undefined ? {} : { shift: cloneShiftDriver(patch.shift) }),
    ...(patch.secondary === undefined ? {} : { secondary: cloneSecondary(patch.secondary) }),
  }
  return normalizeCameraRigRecord(next)
}

/* ------------------------------------------------------------------------
 * Document-aware ownership diagnostics and preflight
 * ---------------------------------------------------------------------- */

function findCameraRecord(document: ProjectDocument, cameraId: string): NamedCameraRecord | undefined {
  return (document.cameras ?? []).find((camera) => camera.id === cameraId)
}

function findNodeRecord(
  document: ProjectDocument,
  nodeId: string,
): { readonly id: string } | undefined {
  return (
    document.parts.find((part) => part.id === nodeId)
    ?? document.groups.find((group) => group.id === nodeId)
  )
}

function rigSubjectIds(record: CameraRigRecord): { readonly subjects: string[]; readonly nodes: string[] } {
  const subjects = new Set<string>()
  const nodes = new Set<string>()
  const visitAim = (aim: CameraRigAimDriver | CameraRigAimEndpoint): void => {
    if (aim.kind === 'subject') subjects.add(aim.subjectId)
    if (aim.kind === 'blend') {
      visitAim(aim.primary)
      visitAim(aim.secondary)
    }
  }
  visitAim(record.aim)
  switch (record.position.kind) {
    case 'subject':
      subjects.add(record.position.subjectId)
      break
    case 'binding':
      nodes.add(record.position.nodeId)
      break
    case 'orbit':
      if (record.position.pivotNodeId !== undefined) nodes.add(record.position.pivotNodeId)
      break
    default:
      break
  }
  return { subjects: [...subjects], nodes: [...nodes] }
}

function rigRouteIds(record: CameraRigRecord): string[] {
  const routes = new Set<string>()
  if (record.position.kind === 'path') routes.add(record.position.routeId)
  if (record.aim.kind === 'path-tangent') routes.add(record.aim.routeId)
  return [...routes]
}

export interface CameraRigDiagnoseOptions {
  readonly clip?: AnimationClip
  readonly routes?: readonly BezierPathRecord[]
  /** Sibling rigs considered for duplicate-owner conflicts. */
  readonly peers?: readonly CameraRigRecord[]
}

/**
 * Ownership diagnostics for one rig against a document (and clip):
 * profile/channel mismatches, saved-camera binding conflicts, lens
 * projection mismatches, unknown references, sibling overlaps and
 * existing camera-key ownership inside the rig range. Errors reject at
 * preflight; camera-key conflicts are warnings whose frames a bake
 * preview must surface (and confirm before replacing).
 */
export function diagnoseCameraRigOwnership(
  document: ProjectDocument,
  record: CameraRigRecord,
  options: CameraRigDiagnoseOptions = {},
): CameraRigDiagnostic[] {
  const diagnostics: CameraRigDiagnostic[] = []
  const push = (
    code: CameraRigDiagnosticCode,
    severity: 'error' | 'warning',
    message: string,
    extra: Partial<CameraRigDiagnostic> = {},
  ): void => {
    diagnostics.push({
      code,
      severity,
      rigId: record.id,
      cameraId: record.cameraId,
      message,
      ...extra,
    })
  }

  for (const issue of profileRuleIssues(record)) {
    push('RIG_PROFILE_CHANNEL_MISMATCH', 'error', `Rig "${record.id}": ${issue}`)
  }

  const camera = findCameraRecord(document, record.cameraId)
  if (camera === undefined) {
    push('RIG_UNKNOWN_CAMERA', 'error', `Rig "${record.id}" references unknown camera "${record.cameraId}"`)
  }
  const clip = options.clip
    ?? (record.clipId === undefined
      ? undefined
      : document.clips.find((candidate) => candidate.id === record.clipId))
  if (record.clipId !== undefined && clip === undefined) {
    push('RIG_UNKNOWN_CLIP', 'error', `Rig "${record.id}" references unknown clip "${record.clipId}"`)
  }
  // F2 (M10/1.17): a rig explicitly scoped to another clip than the one
  // being sampled is a clip mismatch, never a silent apply/fallback.
  if (
    options.clip !== undefined
    && record.clipId !== undefined
    && record.clipId !== options.clip.id
  ) {
    push(
      'RIG_CLIP_MISMATCH',
      'error',
      `Rig "${record.id}" is scoped to clip "${record.clipId}" but clip "${options.clip.id}" is being sampled`,
    )
  }

  const { subjects, nodes } = rigSubjectIds(record)
  for (const subjectId of subjects) {
    if (findNodeRecord(document, subjectId) === undefined) {
      push('RIG_UNKNOWN_SUBJECT', 'error', `Rig "${record.id}" references unknown subject "${subjectId}"`, { channel: 'position' })
    }
  }
  for (const nodeId of nodes) {
    if (findNodeRecord(document, nodeId) === undefined) {
      push('RIG_UNKNOWN_NODE', 'error', `Rig "${record.id}" references unknown node "${nodeId}"`, { channel: 'position' })
    }
  }
  const routes = options.routes ?? []
  for (const routeId of rigRouteIds(record)) {
    const route = routes.find((candidate) => candidate.id === routeId)
    if (route === undefined) {
      push('RIG_UNKNOWN_ROUTE', 'error', `Rig "${record.id}" references unknown route "${routeId}"`, { channel: 'position' })
    } else {
      const routeIssues = validateBezierPathRecord(route)
      if (routeIssues.length > 0) {
        push('RIG_UNKNOWN_ROUTE', 'error', `Rig "${record.id}" route "${routeId}" is invalid: ${routeIssues.join('; ')}`, { channel: 'position' })
      }
    }
  }

  if (camera !== undefined) {
    const projection = cameraProjectionFor(camera)
    const lens = record.lens
    if (lens.kind !== 'saved') {
      const expectsFov = projection === 'perspective'
      const hasFov = lens.kind === 'fixed'
        ? lens.fovDegrees !== undefined
        : lens.startFovDegrees !== undefined
      if (expectsFov !== hasFov) {
        push(
          'RIG_LENS_PROJECTION_MISMATCH',
          'error',
          `Rig "${record.id}" lens driver does not match the ${projection} camera "${camera.id}"`,
          { channel: 'lens' },
        )
      }
    }
    const binding = camera.binding
    if (binding !== undefined) {
      // Absolute rig position drivers would fight the attachment's eye.
      // `travel` composes over the binding-resolved base by design.
      if (
        binding.attachment !== undefined
        && record.position.kind !== 'saved'
        && record.position.kind !== 'travel'
      ) {
        const identicalBinding = record.position.kind === 'binding'
          && record.position.nodeId === binding.attachment.nodeId
          && record.position.space === binding.attachment.space
          && record.position.offset.x === binding.attachment.offset.x
          && record.position.offset.y === binding.attachment.offset.y
          && record.position.offset.z === binding.attachment.offset.z
        if (!identicalBinding) {
          push(
            'RIG_CHANNEL_CONFLICT_BINDING_POSITION',
            'error',
            `Rig "${record.id}" position channel conflicts with camera "${camera.id}" attachment binding on node "${binding.attachment.nodeId}"`,
            { channel: 'position' },
          )
        }
      }
      if (
        binding.aim !== undefined
        && record.aim.kind !== 'saved'
      ) {
        push(
          'RIG_CHANNEL_CONFLICT_BINDING_AIM',
          'error',
          `Rig "${record.id}" aim channel conflicts with camera "${camera.id}" aim binding on node "${binding.aim.nodeId}"`,
          { channel: 'aim' },
        )
      }
    }
  }

  // Sibling rigs: overlapping enabled rigs for one camera must not own
  // the same channel over the same frames.
  for (const peer of options.peers ?? []) {
    if (peer.id === record.id || peer.cameraId !== record.cameraId) continue
    if (peer.enabled === false || record.enabled === false) continue
    const overlapStart = Math.max(record.startFrame, peer.startFrame)
    const overlapEnd = Math.min(record.endFrame, peer.endFrame)
    if (overlapEnd < overlapStart) continue
    const mine = new Set(cameraRigOwnedChannels(record))
    for (const channel of cameraRigOwnedChannels(peer)) {
      if (!mine.has(channel)) continue
      push(
        'RIG_DUPLICATE_OWNER',
        'error',
        `Rigs "${record.id}" and "${peer.id}" both own the ${channel} channel for camera "${record.cameraId}" over frames ${overlapStart}-${overlapEnd}`,
        { channel, frames: [overlapStart, overlapEnd] },
      )
    }
  }

  // Existing direct camera keys own their channels inside the range.
  if (clip !== undefined) {
    const track = (clip.cameraTracks ?? []).find((candidate) => candidate.cameraId === record.cameraId)
    const keysInRange = (track?.keys ?? []).filter(
      (key) => key.frame >= record.startFrame && key.frame <= record.endFrame,
    )
    if (keysInRange.length > 0) {
      const owned = new Set(cameraRigOwnedChannels(record))
      const recordFov = camera?.fovDegrees
      const recordOrtho = camera?.orthoHeight
      for (const channel of CAMERA_RIG_CHANNELS) {
        if (!owned.has(channel)) continue
        let frames: number[] = []
        if (channel === 'position' || channel === 'aim') {
          frames = keysInRange.map((key) => key.frame)
        } else if (channel === 'lens') {
          frames = keysInRange
            .filter((key) => {
              if (key.fovDegrees !== undefined && recordFov !== undefined) {
                return Math.abs(key.fovDegrees - recordFov) > 1e-9
              }
              if (key.orthoHeight !== undefined && recordOrtho !== undefined) {
                return Math.abs(key.orthoHeight - recordOrtho) > 1e-9
              }
              return record.lens.kind !== 'saved'
            })
            .map((key) => key.frame)
        } else if (channel === 'shift') {
          const rigShift = record.shift.kind === 'fixed' ? record.shift.shift : null
          frames = keysInRange
            .filter((key) => {
              const keyShift = key.shift ?? { x: 0, y: 0 }
              const target = rigShift ?? camera?.shift ?? { x: 0, y: 0 }
              return Math.abs(keyShift.x - target.x) > 1e-9 || Math.abs(keyShift.y - target.y) > 1e-9
            })
            .map((key) => key.frame)
        } else {
          frames = keysInRange.map((key) => key.frame)
        }
        if (frames.length > 0) {
          push(
            'RIG_CHANNEL_CONFLICT_CAMERA_KEYS',
            'warning',
            `Rig "${record.id}" ${channel} channel would replace ${frames.length} existing camera key(s) at frame(s) ${frames.join(', ')} (bake preview; confirm to replace)`,
            { channel, frames },
          )
        }
      }
    }
  }

  return diagnostics
}

function errorFromDiagnostic(diagnostic: CameraRigDiagnostic): CameraRigError {
  const codeMap: Partial<Record<CameraRigDiagnosticCode, CameraRigErrorCode>> = {
    RIG_PROFILE_CHANNEL_MISMATCH: 'RIG_PROFILE_CHANNEL_MISMATCH',
    RIG_CHANNEL_CONFLICT_BINDING_POSITION: 'RIG_CHANNEL_CONFLICT_BINDING',
    RIG_CHANNEL_CONFLICT_BINDING_AIM: 'RIG_CHANNEL_CONFLICT_BINDING',
    RIG_DUPLICATE_OWNER: 'RIG_DUPLICATE_OWNER',
    RIG_UNKNOWN_CAMERA: 'RIG_UNKNOWN_CAMERA',
    RIG_UNKNOWN_CLIP: 'RIG_UNKNOWN_CLIP',
    RIG_CLIP_MISMATCH: 'RIG_CLIP_MISMATCH',
    RIG_UNKNOWN_SUBJECT: 'RIG_UNKNOWN_SUBJECT',
    RIG_UNKNOWN_NODE: 'RIG_UNKNOWN_NODE',
    RIG_UNKNOWN_ROUTE: 'RIG_UNKNOWN_ROUTE',
    RIG_LENS_PROJECTION_MISMATCH: 'RIG_LENS_PROJECTION_MISMATCH',
  }
  return new CameraRigError(codeMap[diagnostic.code] ?? 'RIG_INVALID_RECORD', diagnostic.message, {
    rigId: diagnostic.rigId,
    cameraId: diagnostic.cameraId,
  })
}

/**
 * Preflight a rig set: structural validation, document references,
 * binding/profile/duplicate-owner conflicts and budgets reject coded
 * before any sampling or baking. Returns the first error diagnostic's
 * error (deterministic input order) or null when clean.
 */
export function preflightCameraRigs(
  document: ProjectDocument,
  records: readonly CameraRigRecord[],
  options: CameraRigDiagnoseOptions = {},
): void {
  if (records.length > MAX_CAMERA_RIGS) {
    throw new CameraRigError(
      'RIG_BUDGET_EXCEEDED',
      `Camera rig resolution accepts at most ${MAX_CAMERA_RIGS} rigs; received ${records.length}`,
    )
  }
  const seen = new Set<string>()
  const normalized: CameraRigRecord[] = []
  for (const record of records) {
    const checked = normalizeCameraRigRecord(record)
    if (seen.has(checked.id)) {
      throw new CameraRigError('RIG_DUPLICATE_ID', `Duplicate camera rig id "${checked.id}"`, {
        rigId: checked.id,
        cameraId: checked.cameraId,
      })
    }
    seen.add(checked.id)
    normalized.push(checked)
  }
  for (const record of normalized) {
    const diagnostics = diagnoseCameraRigOwnership(document, record, {
      ...options,
      peers: normalized,
    })
    const firstError = diagnostics.find((diagnostic) => diagnostic.severity === 'error')
    if (firstError !== undefined) {
      throw errorFromDiagnostic(firstError)
    }
  }
}

/* ------------------------------------------------------------------------
 * Sampling context: shared samplers, route evaluators, segment starts
 * ---------------------------------------------------------------------- */

export interface CameraRigSampleOptions {
  readonly routes?: readonly BezierPathRecord[]
  /** M09 constraints resolved over clip poses (same trailing options). */
  readonly pathConstraints?: readonly PathConstraintRecord[]
  readonly revision?: string
  readonly checkpoints?: readonly DampedCheckpoint[]
  /** Cut frames bounding damped/handheld segments (default: clip cuts). */
  readonly cutFrames?: readonly number[]
  /**
   * Clearance context: when `subjectRadiusMeters` is supplied, samples
   * carry near-plane / subject-clipping warnings for the rig subject.
   */
  readonly nearPlaneMeters?: number
  readonly subjectRadiusMeters?: number
}

interface RigSession {
  readonly document: ProjectDocument
  readonly clip: AnimationClip
  readonly record: CameraRigRecord
  readonly camera: NamedCameraRecord
  readonly options: CameraRigSampleOptions
  readonly fps: number
  readonly evaluators: Map<string, BezierRouteEvaluator>
  readonly constraintOptions: ClipPathConstraintOptions
}

function findRoute(routes: readonly BezierPathRecord[] | undefined, routeId: string, rigId: string): BezierPathRecord {
  const route = (routes ?? []).find((candidate) => candidate.id === routeId)
  if (route === undefined) {
    throw new CameraRigError(
      'RIG_UNKNOWN_ROUTE',
      `Camera rig "${rigId}" references unknown route "${routeId}"`,
      { rigId },
    )
  }
  return route
}

function evaluatorFor(session: RigSession, routeId: string): BezierRouteEvaluator {
  const cached = session.evaluators.get(routeId)
  if (cached !== undefined) return cached
  const route = findRoute(session.options.routes, routeId, session.record.id)
  let evaluator: BezierRouteEvaluator
  try {
    evaluator = createBezierRouteEvaluator(route)
  } catch (error) {
    throw new CameraRigError(
      'RIG_ROUTE_INVALID',
      `Camera rig "${session.record.id}" route "${routeId}" cannot be evaluated: ${error instanceof Error ? error.message : String(error)}`,
      { rigId: session.record.id },
    )
  }
  session.evaluators.set(routeId, evaluator)
  return evaluator
}

function segmentStartFrame(session: RigSession, frame: number, carryThroughCuts: boolean): number {
  const { record } = session
  if (carryThroughCuts) return record.startFrame
  const cuts = session.options.cutFrames
    ?? (session.clip.cameraCuts ?? []).map((cut) => cut.frame)
  let start = record.startFrame
  for (const cut of cuts) {
    if (cut <= frame && cut > start) start = cut
  }
  return start
}

function progressAt(record: CameraRigRecord, frame: number, easing: CameraKeyEasing | undefined): number {
  const span = record.endFrame - record.startFrame
  if (span <= 0) return 0
  return easedProgress((frame - record.startFrame) / span, easing)
}

function nodeFrameAt(
  session: RigSession,
  nodeId: string,
  frame: number,
  role: 'attachment' | 'aim',
): CameraBindingNodeFrame {
  try {
    return cameraBindingNodeFrame(session.document, nodeId, session.record.cameraId, role, {
      poseOverrides: clipPoseOverrides(
        session.document,
        session.clip,
        frame,
        session.constraintOptions,
      ),
      frame,
    })
  } catch (error) {
    if (error instanceof RangeError && /unknown node/.test(error.message)) {
      throw new CameraRigError(
        'RIG_UNKNOWN_SUBJECT',
        `Camera rig "${session.record.id}" references unknown node "${nodeId}" at frame ${frame}`,
        { rigId: session.record.id, cameraId: session.record.cameraId },
      )
    }
    throw error
  }
}

function subjectPointAt(
  session: RigSession,
  subjectId: string,
  offset: Vec3 | undefined,
  space: CameraBindingSpace,
  frame: number,
): { readonly point: Vec3; readonly origin: Vec3; readonly rotation: Quaternion } {
  const frameInfo = nodeFrameAt(session, subjectId, frame, 'aim')
  const point = offset === undefined
    ? { x: frameInfo.origin.x, y: frameInfo.origin.y, z: frameInfo.origin.z }
    : cameraBindingPointWorld(frameInfo, offset, space, `Camera rig "${session.record.id}" subject offset`)
  return {
    point,
    origin: { x: frameInfo.origin.x, y: frameInfo.origin.y, z: frameInfo.origin.z },
    rotation: { x: frameInfo.rotation.x, y: frameInfo.rotation.y, z: frameInfo.rotation.z, w: frameInfo.rotation.w },
  }
}

interface PathSample {
  readonly point: Vec3
  readonly forward: Vec3
  readonly up: Vec3
  readonly right: Vec3
  readonly distanceMeters: number
  readonly speedMetersPerSecond: number
}

function pathDistanceAt(
  session: RigSession,
  routeId: string,
  frame: number,
  rangeStart: number,
  rangeEnd: number,
): { readonly distanceMeters: number; readonly speedMetersPerSecond: number; readonly evaluator: BezierRouteEvaluator } {
  const evaluator = evaluatorFor(session, routeId)
  const route = evaluator.record
  const durationSeconds = Math.max(0, (rangeEnd - rangeStart) / session.fps)
  let curve = route.distanceCurve
  if (curve === undefined) {
    if (!(durationSeconds > 0)) {
      return { distanceMeters: 0, speedMetersPerSecond: 0, evaluator }
    }
    curve = linearBezierDistanceCurve(evaluator.totalLength, durationSeconds)
  }
  const relativeSeconds = Math.max(0, (frame - rangeStart) / session.fps)
  try {
    const evaluation = evaluateBezierDistanceCurve(curve, relativeSeconds)
    return {
      distanceMeters: evaluation.distanceMeters,
      speedMetersPerSecond: evaluation.speedMetersPerSecond,
      evaluator,
    }
  } catch (error) {
    throw new CameraRigError(
      'RIG_ROUTE_INVALID',
      `Camera rig "${session.record.id}" route "${routeId}" distance curve is invalid: ${error instanceof Error ? error.message : String(error)}`,
      { rigId: session.record.id },
    )
  }
}

function pathSampleAt(
  session: RigSession,
  routeId: string,
  frame: number,
  rangeStart: number,
  rangeEnd: number,
): PathSample {
  const { distanceMeters, speedMetersPerSecond, evaluator } = pathDistanceAt(
    session,
    routeId,
    frame,
    rangeStart,
    rangeEnd,
  )
  const frameSample = evaluator.sampleAtDistance(
    Math.min(Math.max(distanceMeters, 0), evaluator.totalLength),
  )
  let point = frameSample.point
  let forward = frameSample.tangent
  let up = frameSample.normal
  const route = evaluator.record
  if (route.space === 'local' && route.parentId !== undefined) {
    const parentFrame = nodeFrameAt(session, route.parentId, frame, 'attachment')
    const transformed = new THREE.Vector3(point.x, point.y, point.z).applyMatrix4(parentFrame.matrix)
    point = { x: transformed.x, y: transformed.y, z: transformed.z }
    forward = rotateVec(forward, {
      x: parentFrame.rotation.x,
      y: parentFrame.rotation.y,
      z: parentFrame.rotation.z,
      w: parentFrame.rotation.w,
    })
    up = rotateVec(up, {
      x: parentFrame.rotation.x,
      y: parentFrame.rotation.y,
      z: parentFrame.rotation.z,
      w: parentFrame.rotation.w,
    })
  }
  const right = normalizeVec(crossVec(up, forward), 'Camera rig path right axis')
  return {
    point,
    forward,
    up,
    right,
    distanceMeters: frameSample.distance,
    speedMetersPerSecond,
  }
}

interface BasePose {
  readonly eye: Vec3
  readonly rotation: Quaternion
  readonly focus: number
  readonly fovDegrees: number | null
  readonly orthoHeight: number | null
  readonly shift: { readonly x: number; readonly y: number }
}

function basePoseAt(session: RigSession, frame: number): BasePose {
  const keyed = sampleClipCamera(
    session.document,
    session.clip,
    session.record.cameraId,
    frame,
    session.constraintOptions,
  )
  if (keyed !== null) {
    return {
      eye: keyed.eye,
      rotation: keyed.rotation,
      focus: keyed.focus,
      fovDegrees: keyed.fovDegrees,
      orthoHeight: keyed.orthoHeight,
      shift: keyed.shift,
    }
  }
  const saved = sampleSavedCamera(session.document, session.camera, {
    clip: session.clip,
    frame,
    pathConstraints: session.options.pathConstraints,
    routes: session.options.routes,
    revision: session.options.revision,
    checkpoints: session.options.checkpoints,
  })
  return {
    eye: saved.eye,
    rotation: saved.rotation,
    focus: saved.focus,
    fovDegrees: saved.fovDegrees,
    orthoHeight: saved.orthoHeight,
    shift: saved.shift,
  }
}

function rigEyeAt(session: RigSession, frame: number, base: BasePose): Vec3 {
  const { record } = session
  const driver = record.position
  switch (driver.kind) {
    case 'saved':
      return { ...base.eye }
    case 'fixed':
      return cloneVec3(driver.point)
    case 'binding': {
      const frameInfo = nodeFrameAt(session, driver.nodeId, frame, 'attachment')
      return cameraBindingPointWorld(
        frameInfo,
        driver.offset,
        driver.space,
        `Camera rig "${record.id}" binding offset`,
      )
    }
    case 'subject':
      return subjectPointAt(session, driver.subjectId, driver.offset, 'local', frame).point
    case 'path': {
      const start = driver.startFrame ?? record.startFrame
      const end = driver.endFrame ?? record.endFrame
      const sample = pathSampleAt(session, driver.routeId, frame, start, end)
      const offset = driver.offset ?? { x: 0, y: 0, z: 0 }
      return add(
        sample.point,
        add(
          add(scaleVec(sample.right, offset.x), scaleVec(sample.up, offset.y)),
          scaleVec(sample.forward, offset.z),
        ),
      )
    }
    case 'orbit': {
      const pivotFrame = driver.pivotNodeId === undefined
        ? null
        : nodeFrameAt(session, driver.pivotNodeId, frame, 'aim')
      const restPivotFrame = driver.pivotNodeId === undefined
        ? null
        : (() => {
            try {
              return cameraBindingNodeFrame(session.document, driver.pivotNodeId, record.cameraId, 'aim', {})
            } catch {
              return null
            }
          })()
      const pivotNow: Vec3 = driver.pivotNodeId !== undefined && pivotFrame !== null
        ? { x: pivotFrame.origin.x, y: pivotFrame.origin.y, z: pivotFrame.origin.z }
        : cloneVec3(driver.pivotPoint as Vec3)
      const pivotRest: Vec3 = driver.pivotNodeId !== undefined && restPivotFrame !== null
        ? { x: restPivotFrame.origin.x, y: restPivotFrame.origin.y, z: restPivotFrame.origin.z }
        : pivotNow
      const axisName = driver.axis ?? 'y'
      const axis: Vec3 = axisName === 'x'
        ? { x: 1, y: 0, z: 0 }
        : axisName === 'y'
          ? { x: 0, y: 1, z: 0 }
          : { x: 0, y: 0, z: 1 }
      const savedEye = session.camera.position
      const offsetFromPivot = sub(savedEye, pivotRest)
      const axialOffset = dotVec(offsetFromPivot, axis)
      const radialRaw = sub(offsetFromPivot, scaleVec(axis, axialOffset))
      let radialDir: Vec3
      if (vecLength(radialRaw) <= 1e-9) {
        const reference: Vec3 = Math.abs(axis.y) < 0.9 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 }
        radialDir = normalizeVec(crossVec(axis, reference), 'Camera rig orbit radial direction')
      } else {
        radialDir = normalizeVec(radialRaw, 'Camera rig orbit radial direction')
      }
      const u = progressAt(record, frame, driver.easing)
      const angle = ((driver.startAngleDegrees ?? 0) + driver.sweepDegrees * u) * (Math.PI / 180)
      const cos = Math.cos(angle)
      const sin = Math.sin(angle)
      const radial = scaleVec(radialDir, driver.radiusMeters)
      const rotated = add(
        add(scaleVec(radial, cos), scaleVec(crossVec(axis, radial), sin)),
        scaleVec(axis, dotVec(axis, radial) * (1 - cos)),
      )
      return add(add(pivotNow, scaleVec(axis, axialOffset)), rotated)
    }
    case 'travel': {
      const forward = rotateVec({ x: 0, y: 0, z: -1 }, base.rotation)
      const right = rotateVec({ x: 1, y: 0, z: 0 }, base.rotation)
      const up = rotateVec({ x: 0, y: 1, z: 0 }, base.rotation)
      const u = progressAt(record, frame, driver.easing)
      const d = driver.displacement
      return add(
        base.eye,
        scaleVec(
          add(add(scaleVec(forward, d.forward), scaleVec(right, d.right)), scaleVec(up, d.up)),
          u,
        ),
      )
    }
    default:
      return { ...base.eye }
  }
}

interface AimResolution {
  readonly point: Vec3 | null
  readonly rollDegrees: number
  readonly upHint: Vec3
}

function aimEndpointPoint(
  session: RigSession,
  endpoint: CameraRigAimEndpoint,
  frame: number,
  base: BasePose,
): AimResolution {
  switch (endpoint.kind) {
    case 'saved': {
      const forward = rotateVec({ x: 0, y: 0, z: -1 }, base.rotation)
      return {
        point: add(base.eye, scaleVec(forward, base.focus)),
        rollDegrees: endpoint.rollDegrees ?? 0,
        upHint: { x: 0, y: 1, z: 0 },
      }
    }
    case 'subject': {
      const resolved = subjectPointAt(session, endpoint.subjectId, endpoint.offset, endpoint.space ?? 'local', frame)
      const forward = rotateVec({ x: 0, y: 0, z: 1 }, resolved.rotation)
      const lead = endpoint.leadMeters ?? 0
      return {
        point: add(resolved.point, scaleVec(forward, lead)),
        rollDegrees: endpoint.rollDegrees ?? 0,
        upHint: endpoint.upHint === undefined ? { x: 0, y: 1, z: 0 } : cloneVec3(endpoint.upHint),
      }
    }
    case 'world':
      return {
        point: cloneVec3(endpoint.point),
        rollDegrees: endpoint.rollDegrees ?? 0,
        upHint: endpoint.upHint === undefined ? { x: 0, y: 1, z: 0 } : cloneVec3(endpoint.upHint),
      }
    default:
      return { point: null, rollDegrees: 0, upHint: { x: 0, y: 1, z: 0 } }
  }
}

function aimResolutionAt(
  session: RigSession,
  frame: number,
  base: BasePose,
): AimResolution {
  const aim = session.record.aim
  switch (aim.kind) {
    case 'saved':
      return {
        point: null,
        rollDegrees: aim.rollDegrees ?? 0,
        upHint: { x: 0, y: 1, z: 0 },
      }
    case 'subject':
    case 'world':
      return aimEndpointPoint(session, aim, frame, base)
    case 'blend': {
      const primary = aimEndpointPoint(session, aim.primary, frame, base).point as Vec3
      const secondary = aimEndpointPoint(session, aim.secondary, frame, base).point as Vec3
      return {
        point: lerpVec3(primary, secondary, aim.weight),
        rollDegrees: aim.rollDegrees ?? 0,
        upHint: aim.upHint === undefined ? { x: 0, y: 1, z: 0 } : cloneVec3(aim.upHint),
      }
    }
    case 'path-tangent': {
      const { record } = session
      // F4 (M10/1.17): the aim follows the position path DRIVER's frames
      // when the rig's position channel is a path driver on a route;
      // otherwise it follows the rig's own range.
      const driver = record.position
      const rangeStart = driver.kind === 'path'
        ? (driver.startFrame ?? record.startFrame)
        : record.startFrame
      const rangeEnd = driver.kind === 'path'
        ? (driver.endFrame ?? record.endFrame)
        : record.endFrame
      const sample = pathSampleAt(session, aim.routeId, frame, rangeStart, rangeEnd)
      const evaluator = evaluatorFor(session, aim.routeId)
      const ahead = evaluator.sampleAtDistance(
        Math.min(
          Math.max(sample.distanceMeters + (aim.lookAheadMeters ?? 0), 0),
          evaluator.totalLength,
        ),
      )
      let point = ahead.point
      const route = evaluator.record
      if (route.space === 'local' && route.parentId !== undefined) {
        const parentFrame = nodeFrameAt(session, route.parentId, frame, 'attachment')
        const transformed = new THREE.Vector3(point.x, point.y, point.z).applyMatrix4(parentFrame.matrix)
        point = { x: transformed.x, y: transformed.y, z: transformed.z }
      }
      return {
        point,
        rollDegrees: aim.rollDegrees ?? 0,
        upHint: aim.upHint === undefined ? { x: 0, y: 1, z: 0 } : cloneVec3(aim.upHint),
      }
    }
    default:
      return { point: null, rollDegrees: 0, upHint: { x: 0, y: 1, z: 0 } }
  }
}

/**
 * Deterministic exponential replay on a fixed grid from the segment
 * start. Evaluating at any frame replays from the same initial target,
 * so seek order cannot affect the result (M09 damped semantics).
 */
function dampedVectorAt(
  targetAt: (frame: number) => Vec3,
  frame: number,
  segmentStartFrame: number,
  fps: number,
  damping: CameraRigDamping,
  rigId: string,
): Vec3 {
  if (frame <= segmentStartFrame) {
    return targetAt(segmentStartFrame)
  }
  const gridSeconds = damping.gridSeconds ?? 1 / fps
  const gridFrames = gridSeconds * fps
  if (!(gridFrames > 0) || !Number.isFinite(gridFrames)) {
    throw new Error(`Camera rig "${rigId}" damping grid must be positive`)
  }
  const spanFrames = frame - segmentStartFrame
  const wholeSteps = Math.floor(spanFrames / gridFrames)
  const remainderFrames = spanFrames - wholeSteps * gridFrames
  const steps = wholeSteps + (remainderFrames > 1e-12 ? 1 : 0)
  if (steps > MAX_CAMERA_RIG_DAMPED_STEPS) {
    throw new CameraRigError(
      'RIG_DAMPED_BUDGET_EXCEEDED',
      `Camera rig "${rigId}" damping replay needs ${steps} steps from frame ${segmentStartFrame} to ${frame} (max ${MAX_CAMERA_RIG_DAMPED_STEPS})`,
      { rigId },
    )
  }
  let value = targetAt(segmentStartFrame)
  const stepAlpha = 1 - Math.exp(-damping.lambdaPerSecond * gridSeconds)
  for (let step = 1; step <= wholeSteps; step += 1) {
    const gridFrame = segmentStartFrame + step * gridFrames
    const target = targetAt(gridFrame)
    value = add(value, scaleVec(sub(target, value), stepAlpha))
  }
  if (remainderFrames > 1e-12) {
    const remainderSeconds = remainderFrames / fps
    const alpha = 1 - Math.exp(-damping.lambdaPerSecond * remainderSeconds)
    const target = targetAt(frame)
    value = add(value, scaleVec(sub(target, value), alpha))
  }
  return value
}

function fnv1a32(text: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

function seededUnit(seed: number, channel: string): number {
  return fnv1a32(`${seed}:${channel}`) / 0xffffffff
}

/** Pure seeded handheld component in [-1, 1] at absolute segment time. */
function handheldComponent(seed: number, channel: string, timeSeconds: number, baseFrequencyHz: number): number {
  const phase1 = seededUnit(seed, `${channel}:phase1`) * Math.PI * 2
  const phase2 = seededUnit(seed, `${channel}:phase2`) * Math.PI * 2
  const mult1 = 0.8 + seededUnit(seed, `${channel}:mult1`) * 0.5
  const mult2 = 2.1 + seededUnit(seed, `${channel}:mult2`) * 1.2
  return (
    0.65 * Math.sin(2 * Math.PI * baseFrequencyHz * mult1 * timeSeconds + phase1)
    + 0.35 * Math.sin(2 * Math.PI * baseFrequencyHz * mult2 * timeSeconds + phase2)
  )
}

/** One sampled rig pose: the shared shot fields plus rig provenance. */
export interface SampledCameraRigPose extends SampledClipCamera {
  readonly rigId: string
  readonly profile: CameraRigProfileKind
  readonly channelOwners: Readonly<Record<CameraRigChannel, string>>
  readonly diagnostics: readonly CameraRigDiagnostic[]
  readonly pathDistanceMeters?: number
  readonly pathSpeedMetersPerSecond?: number
}

function rigSubjectOrigin(session: RigSession, frame: number): Vec3 | null {
  const { subjects } = rigSubjectIds(session.record)
  const subjectId = subjects[0]
  if (subjectId === undefined) return null
  try {
    return subjectPointAt(session, subjectId, undefined, 'local', frame).origin
  } catch {
    return null
  }
}

function clearanceDiagnosticsAt(
  session: RigSession,
  frame: number,
  eye: Vec3,
): CameraRigDiagnostic[] {
  const diagnostics: CameraRigDiagnostic[] = []
  const radius = session.options.subjectRadiusMeters
  if (radius === undefined) return diagnostics
  const origin = rigSubjectOrigin(session, frame)
  if (origin === null) return diagnostics
  const near = session.options.nearPlaneMeters
    ?? session.camera.near
    ?? 0.1
  const distance = vecLength(sub(eye, origin))
  if (distance < radius) {
    diagnostics.push({
      code: 'RIG_CLEARANCE_SUBJECT_CLIPPING',
      severity: 'warning',
      rigId: session.record.id,
      cameraId: session.record.cameraId,
      channel: 'position',
      frame,
      message: `Camera rig "${session.record.id}" eye is inside the subject clearance sphere at frame ${frame} (distance ${distance.toFixed(3)} m < radius ${radius.toFixed(3)} m); the subject will clip`,
    })
  } else if (distance - radius < near) {
    diagnostics.push({
      code: 'RIG_CLEARANCE_NEAR_PLANE',
      severity: 'warning',
      rigId: session.record.id,
      cameraId: session.record.cameraId,
      channel: 'position',
      frame,
      message: `Camera rig "${session.record.id}" subject surface is within the near plane at frame ${frame} (surface distance ${(distance - radius).toFixed(3)} m < near ${near.toFixed(3)} m)`,
    })
  }
  return diagnostics
}

/**
 * Sample one rig at an absolute frame (fractional frames allowed), or
 * return null outside its active range / when disabled. Owned channels
 * come from the rig; unowned channels follow the direct camera keys or
 * the saved record exactly as {@link sampleClipCamera} resolves them.
 */
export function sampleCameraRig(
  document: ProjectDocument,
  record: CameraRigRecord,
  clip: AnimationClip,
  frame: number,
  options: CameraRigSampleOptions = {},
): SampledCameraRigPose | null {
  const checked = normalizeCameraRigRecord(record)
  if (checked.enabled === false) return null
  if (!Number.isFinite(frame)) {
    throw new CameraRigError('RIG_INVALID_FRAME', `Camera rig "${checked.id}" sample frame must be finite; received ${frame}`, { rigId: checked.id })
  }
  if (frame < checked.startFrame || frame > checked.endFrame) return null

  // Document-aware checks that sampling itself depends on (unknown
  // camera/clip/subject/route, binding conflicts, lens projection).
  preflightCameraRigs(document, [checked], {
    clip,
    routes: options.routes,
  })

  const camera = findCameraRecord(document, checked.cameraId) as NamedCameraRecord
  const session: RigSession = {
    document,
    clip,
    record: checked,
    camera,
    options,
    fps: resolveClipFps(clip),
    evaluators: new Map(),
    constraintOptions: {
      pathConstraints: options.pathConstraints,
      routes: options.routes,
      revision: options.revision,
      checkpoints: options.checkpoints,
    },
  }
  const projection = cameraProjectionFor(camera)
  const owned = new Set(cameraRigOwnedChannels(checked))
  const damping = checked.secondary?.damping
  const dampingChannels = new Set(damping?.channels ?? (damping === undefined ? [] : ['position', 'aim']))

  const baseAt = (sampleFrame: number): BasePose => basePoseAt(session, sampleFrame)
  const eyeTargetAt = (sampleFrame: number): Vec3 => rigEyeAt(session, sampleFrame, baseAt(sampleFrame))
  const aimTargetAt = (sampleFrame: number): AimResolution => aimResolutionAt(session, sampleFrame, baseAt(sampleFrame))

  const base = baseAt(frame)

  // Eye: rig-owned, optionally damped; otherwise the base eye.
  let eye: Vec3
  if (owned.has('position')) {
    if (damping !== undefined && dampingChannels.has('position')) {
      const segmentStart = segmentStartFrame(session, frame, damping.carryThroughCuts === true)
      eye = dampedVectorAt(eyeTargetAt, frame, segmentStart, session.fps, damping, checked.id)
    } else {
      eye = eyeTargetAt(frame)
    }
  } else {
    eye = { ...base.eye }
  }

  // Aim: rig-owned point (optionally damped), saved rotation, or base.
  const diagnostics: CameraRigDiagnostic[] = []
  let rotation: Quaternion
  let focus: number
  let target: Vec3
  const aimOwned = owned.has('aim') && checked.aim.kind !== 'saved'
  if (aimOwned) {
    let aim = aimTargetAt(frame)
    if (aim.point !== null && damping !== undefined && dampingChannels.has('aim')) {
      const segmentStart = segmentStartFrame(session, frame, damping.carryThroughCuts === true)
      const pointAt = (sampleFrame: number): Vec3 => aimTargetAt(sampleFrame).point as Vec3
      const dampedPoint = dampedVectorAt(pointAt, frame, segmentStart, session.fps, damping, checked.id)
      aim = { ...aim, point: dampedPoint }
    }
    const aimPoint = aim.point as Vec3
    const distance = vecLength(sub(aimPoint, eye))
    if (!(distance > 1e-9) || !Number.isFinite(distance)) {
      diagnostics.push({
        code: 'RIG_LOOK_AT_COINCIDENT',
        severity: 'warning',
        rigId: checked.id,
        cameraId: checked.cameraId,
        channel: 'aim',
        frame,
        message: `Camera rig "${checked.id}" aim target coincides with the eye at frame ${frame}; keeping the base orientation (stable diagnostic, no aim invented)`,
      })
      rotation = base.rotation
      focus = base.focus
      const forward = rotateVec({ x: 0, y: 0, z: -1 }, rotation)
      target = add(eye, scaleVec(forward, focus))
    } else {
      const looked = lookRotation(eye, aimPoint, aim.upHint, aim.rollDegrees)
      if (looked.upParallel) {
        diagnostics.push({
          code: 'RIG_LOOK_AT_UP_PARALLEL',
          severity: 'warning',
          rigId: checked.id,
          cameraId: checked.cameraId,
          channel: 'aim',
          frame,
          message: `Camera rig "${checked.id}" up hint is parallel to the view direction at frame ${frame}; using the deterministic least-aligned up`,
        })
      }
      rotation = looked.rotation
      focus = distance
      target = aimPoint
    }
  } else if (checked.aim.kind === 'saved' && (checked.aim.rollDegrees ?? 0) !== 0) {
    const forward = rotateVec({ x: 0, y: 0, z: -1 }, base.rotation)
    const twist = quatFromAxisAngle(forward, ((checked.aim.rollDegrees as number) * Math.PI) / 180)
    rotation = quatMultiply(twist, base.rotation)
    focus = base.focus
    const newForward = rotateVec({ x: 0, y: 0, z: -1 }, rotation)
    target = add(eye, scaleVec(newForward, focus))
  } else {
    rotation = base.rotation
    focus = base.focus
    const forward = rotateVec({ x: 0, y: 0, z: -1 }, rotation)
    target = add(eye, scaleVec(forward, focus))
  }

  // Secondary seeded handheld: pure function of seed + segment time.
  const handheld = checked.secondary?.handheld
  if (handheld !== undefined) {
    const segmentStart = segmentStartFrame(session, frame, handheld.carryThroughCuts === true)
    const timeSeconds = Math.max(0, (frame - segmentStart) / session.fps)
    const baseFrequency = handheld.frequencyHz ?? 0.7
    const right = rotateVec({ x: 1, y: 0, z: 0 }, rotation)
    const up = rotateVec({ x: 0, y: 1, z: 0 }, rotation)
    const forward = rotateVec({ x: 0, y: 0, z: -1 }, rotation)
    const amp = handheld.positionAmplitudeMeters
    const offset = add(
      add(
        scaleVec(right, handheldComponent(handheld.seed, 'pos-x', timeSeconds, baseFrequency) * amp),
        scaleVec(up, handheldComponent(handheld.seed, 'pos-y', timeSeconds, baseFrequency) * amp),
      ),
      scaleVec(forward, handheldComponent(handheld.seed, 'pos-z', timeSeconds, baseFrequency) * amp * 0.5),
    )
    eye = add(eye, offset)
    const rotAmp = handheld.rotationAmplitudeDegrees
    const yaw = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, (handheldComponent(handheld.seed, 'rot-yaw', timeSeconds, baseFrequency) * rotAmp * Math.PI) / 180)
    const pitch = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, (handheldComponent(handheld.seed, 'rot-pitch', timeSeconds, baseFrequency) * rotAmp * Math.PI) / 180)
    const roll = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, (handheldComponent(handheld.seed, 'rot-roll', timeSeconds, baseFrequency) * rotAmp * Math.PI) / 180)
    rotation = quatMultiply(rotation, quatMultiply(yaw, quatMultiply(pitch, roll)))
    // The shake rotates the camera itself: focus distance is preserved
    // and the target follows the shaken forward (the subject drifts in
    // frame by the bounded handheld angle, as a real handheld shot).
    const newForward = rotateVec({ x: 0, y: 0, z: -1 }, rotation)
    target = add(eye, scaleVec(newForward, focus))
  }

  // Lens: rig-owned drivers interpolate over the rig range.
  let fovDegrees: number | null = base.fovDegrees
  let orthoHeight: number | null = base.orthoHeight
  const lens = checked.lens
  if (lens.kind === 'fixed') {
    if (projection === 'perspective') {
      fovDegrees = lens.fovDegrees as number
      orthoHeight = null
    } else {
      orthoHeight = lens.orthoHeight as number
      fovDegrees = null
    }
  } else if (lens.kind === 'ramp') {
    const u = progressAt(checked, frame, lens.easing ?? checked.easing)
    if (projection === 'perspective') {
      fovDegrees = lerpNumber(lens.startFovDegrees as number, lens.endFovDegrees as number, u)
      orthoHeight = null
    } else {
      orthoHeight = lerpNumber(lens.startOrthoHeight as number, lens.endOrthoHeight as number, u)
      fovDegrees = null
    }
  }

  const shift = checked.shift.kind === 'fixed'
    ? { x: checked.shift.shift.x, y: checked.shift.shift.y }
    : { ...base.shift }

  diagnostics.push(...clearanceDiagnosticsAt(session, frame, eye))

  const ownerFor = (channel: CameraRigChannel): string => {
    if (channel === 'position') {
      if (!owned.has('position')) return 'camera-keys-or-saved'
      return checked.position.kind === 'travel' ? 'rig-travel-over-base' : `rig:${checked.id}`
    }
    if (channel === 'aim') return owned.has('aim') ? `rig:${checked.id}` : 'camera-keys-or-saved'
    if (channel === 'lens') return lens.kind === 'saved' ? 'camera-keys-or-saved' : `rig:${checked.id}`
    if (channel === 'shift') return checked.shift.kind === 'fixed' ? `rig:${checked.id}` : 'camera-keys-or-saved'
    return owned.has('secondary') ? `rig:${checked.id}` : 'none'
  }
  const channelOwners: Record<CameraRigChannel, string> = {
    position: ownerFor('position'),
    aim: ownerFor('aim'),
    lens: ownerFor('lens'),
    shift: ownerFor('shift'),
    secondary: ownerFor('secondary'),
  }

  const up = rotateVec({ x: 0, y: 1, z: 0 }, rotation)

  let pathDistanceMeters: number | undefined
  let pathSpeedMetersPerSecond: number | undefined
  if (checked.position.kind === 'path') {
    const sampled = pathDistanceAt(
      session,
      checked.position.routeId,
      frame,
      checked.position.startFrame ?? checked.startFrame,
      checked.position.endFrame ?? checked.endFrame,
    )
    pathDistanceMeters = sampled.distanceMeters
    pathSpeedMetersPerSecond = sampled.speedMetersPerSecond
  }

  return {
    cameraId: checked.cameraId,
    frame,
    eye: { ...eye },
    rotation: { ...rotation },
    target: { ...target },
    up,
    focus,
    projection,
    fovDegrees,
    orthoHeight,
    shift,
    rigId: checked.id,
    profile: checked.profile,
    channelOwners,
    diagnostics,
    ...(pathDistanceMeters === undefined ? {} : { pathDistanceMeters }),
    ...(pathSpeedMetersPerSecond === undefined ? {} : { pathSpeedMetersPerSecond }),
  }
}

/**
 * Sample the rig (if any) driving `cameraId` at `frame`, else delegate
 * to the landed clip-camera sampler. This is the additive
 * trailing-options hook consumers use in place of a direct
 * `sampleClipCamera` call; with no rigs supplied it is exactly
 * `sampleClipCamera`.
 */
/**
 * F2 (M10/1.17): select the rig driving one camera at one frame for one
 * clip. Only rigs whose `clipId` scope admits `clip` (absent scope =
 * every clip) are eligible; frame-matching rigs scoped to another clip
 * refuse coded (`RIG_CLIP_MISMATCH`, no silent apply), and two eligible
 * rigs owning the same channel over the frame refuse coded
 * (`RIG_DUPLICATE_OWNER` preflight in the sampling hooks).
 */
function selectRigForCamera(
  rigs: readonly CameraRigRecord[],
  cameraId: string | undefined,
  clip: AnimationClip,
  frame: number,
): CameraRigRecord | undefined {
  const frameMatching = rigs.filter(
    (candidate) =>
      candidate.enabled !== false
      && (cameraId === undefined || candidate.cameraId === cameraId)
      && frame >= candidate.startFrame
      && frame <= candidate.endFrame,
  )
  const scoped = frameMatching.filter(
    (candidate) => candidate.clipId === undefined || candidate.clipId === clip.id,
  )
  if (scoped.length === 0) {
    const mismatched = frameMatching.find(
      (candidate) => candidate.clipId !== undefined && candidate.clipId !== clip.id,
    )
    if (mismatched !== undefined) {
      throw new CameraRigError(
        'RIG_CLIP_MISMATCH',
        `Camera rig "${mismatched.id}" is scoped to clip "${mismatched.clipId}" `
          + `but clip "${clip.id}" is being sampled at frame ${frame}`,
        { rigId: mismatched.id, cameraId: cameraId ?? mismatched.cameraId },
      )
    }
    return undefined
  }
  for (let i = 0; i < scoped.length; i += 1) {
    for (let j = i + 1; j < scoped.length; j += 1) {
      const left = scoped[i] as CameraRigRecord
      const right = scoped[j] as CameraRigRecord
      if (left.cameraId !== right.cameraId) continue
      const rightOwned = new Set(cameraRigOwnedChannels(right))
      const overlap = cameraRigOwnedChannels(left).find((channel) => rightOwned.has(channel))
      if (overlap !== undefined) {
        throw new CameraRigError(
          'RIG_DUPLICATE_OWNER',
          `Camera rigs "${left.id}" and "${right.id}" both own the ${overlap} channel `
            + `for camera "${left.cameraId}" at frame ${frame} in clip "${clip.id}"`,
          { rigId: left.id, cameraId: left.cameraId },
        )
      }
    }
  }
  return scoped[0]
}

export function sampleClipCameraWithRigs(
  document: ProjectDocument,
  clip: AnimationClip,
  cameraId: string,
  frame: number,
  options: {
    readonly rigs?: readonly CameraRigRecord[]
    readonly routes?: readonly BezierPathRecord[]
    readonly pathConstraints?: readonly PathConstraintRecord[]
    readonly revision?: string
    readonly checkpoints?: readonly DampedCheckpoint[]
  } = {},
): SampledClipCamera | SampledCameraRigPose | null {
  const rig = selectRigForCamera(options.rigs ?? [], cameraId, clip, frame)
  if (rig !== undefined) {
    return sampleCameraRig(document, rig, clip, frame, {
      routes: options.routes,
      pathConstraints: options.pathConstraints,
      revision: options.revision,
      checkpoints: options.checkpoints,
    })
  }
  return sampleClipCamera(document, clip, cameraId, frame, {
    pathConstraints: options.pathConstraints,
    routes: options.routes,
    revision: options.revision,
    checkpoints: options.checkpoints,
  })
}

/* ------------------------------------------------------------------------
 * Shot regions, hard cuts and blends
 * ---------------------------------------------------------------------- */

export interface SampledShotRigPose {
  readonly pose: SampledClipCamera | SampledCameraRigPose
  readonly rigId: string | null
  readonly cameraId: string | null
  readonly shotId: string | null
  readonly derivedShotId: string
  readonly index: number
}

/**
 * Resolve the shot for `frame` from the clip's M05 regions and sample
 * its camera through the rig evaluator when a rig drives it (the
 * viewport/sampled-shot parity path: same evaluator, same result).
 * Projection changes at hard cuts are supported here by construction.
 */
export function sampleShotCameraRig(
  document: ProjectDocument,
  clip: AnimationClip,
  frame: number,
  options: {
    readonly rigs?: readonly CameraRigRecord[]
    readonly routes?: readonly BezierPathRecord[]
    readonly pathConstraints?: readonly PathConstraintRecord[]
    readonly revision?: string
    readonly checkpoints?: readonly DampedCheckpoint[]
    readonly nearPlaneMeters?: number
    readonly subjectRadiusMeters?: number
  } = {},
): SampledShotRigPose {
  const regions = deriveShotRegions(clip)
  const region = shotRegionAtFrame(regions, frame, clip.endFrame)
  const cameraId = region.cameraId
  if (cameraId === null) {
    const rig = selectRigForCamera(options.rigs ?? [], undefined, clip, frame)
    if (rig !== undefined) {
      const pose = sampleCameraRig(document, rig, clip, frame, options) as SampledCameraRigPose
      return { pose, rigId: rig.id, cameraId: rig.cameraId, shotId: region.shotId, derivedShotId: region.derivedId, index: region.index }
    }
    throw new CameraRigError(
      'RIG_UNKNOWN_CAMERA',
      `Clip "${clip.id}" has no camera selection at frame ${frame}`,
    )
  }
  const rig = selectRigForCamera(options.rigs ?? [], cameraId, clip, frame)
  if (rig !== undefined) {
    const pose = sampleCameraRig(document, rig, clip, frame, options) as SampledCameraRigPose
    return { pose, rigId: rig.id, cameraId, shotId: region.shotId, derivedShotId: region.derivedId, index: region.index }
  }
  const pose = sampleClipCamera(document, clip, cameraId, frame, {
    pathConstraints: options.pathConstraints,
    routes: options.routes,
    revision: options.revision,
    checkpoints: options.checkpoints,
  })
  if (pose !== null) {
    return { pose, rigId: null, cameraId, shotId: region.shotId, derivedShotId: region.derivedId, index: region.index }
  }
  const saved = sampleSavedCamera(document, findCameraRecord(document, cameraId) as NamedCameraRecord, {
    clip,
    frame,
    pathConstraints: options.pathConstraints,
    routes: options.routes,
    revision: options.revision,
    checkpoints: options.checkpoints,
  })
  return { pose: saved, rigId: null, cameraId, shotId: region.shotId, derivedShotId: region.derivedId, index: region.index }
}

/** Minimal pose fields a shot blend consumes (sampled-camera shape). */
export interface ShotBlendPose {
  readonly eye: Vec3
  readonly rotation: Quaternion
  readonly focus: number
  readonly projection: CameraProjectionKind
  readonly fovDegrees: number | null
  readonly orthoHeight: number | null
  readonly shift: { readonly x: number; readonly y: number }
}

export interface BlendedShotPose extends ShotBlendPose {
  readonly target: Vec3
  readonly up: Vec3
  readonly blend: number
}

function assertBlendCompatible(outgoing: ShotBlendPose, incoming: ShotBlendPose, rigId?: string): void {
  if (outgoing.projection !== incoming.projection) {
    throw new CameraRigError(
      'RIG_PROJECTION_BLEND_INCOMPATIBLE',
      `Shot blend cannot interpolate between ${outgoing.projection} and ${incoming.projection} projections; change projection at a hard cut instead`,
      rigId === undefined ? {} : { rigId },
    )
  }
}

/**
 * Validate that two poses may be blended (same projection). Throws
 * coded `RIG_PROJECTION_BLEND_INCOMPATIBLE` otherwise — usable as a
 * preview check before sampling a transition.
 */
export function validateShotBlendCompatibility(
  outgoing: ShotBlendPose,
  incoming: ShotBlendPose,
): void {
  assertBlendCompatible(outgoing, incoming)
}

/**
 * Blend two sampled poses at the same absolute time: eye and focus
 * lerp, rotation takes the shortest slerp path, shift and compatible
 * lens values lerp (staying between their endpoints). Blend factors
 * of exactly 0 / 1 return the endpoint poses verbatim, so a
 * projection change is only rejected strictly inside the transition.
 */
export function blendSampledShotPoses(
  outgoing: ShotBlendPose,
  incoming: ShotBlendPose,
  blend: number,
): BlendedShotPose {
  if (!Number.isFinite(blend) || blend < 0 || blend > 1) {
    throw new CameraRigError(
      'RIG_BLEND_RANGE_INVALID',
      `Shot blend factor must be finite with 0 <= blend <= 1; received ${blend}`,
    )
  }
  const endpoint = (pose: ShotBlendPose): BlendedShotPose => {
    const forward = rotateVec({ x: 0, y: 0, z: -1 }, pose.rotation)
    return {
      eye: { ...pose.eye },
      rotation: { ...pose.rotation },
      focus: pose.focus,
      projection: pose.projection,
      fovDegrees: pose.fovDegrees,
      orthoHeight: pose.orthoHeight,
      shift: { ...pose.shift },
      target: add(pose.eye, scaleVec(forward, pose.focus)),
      up: rotateVec({ x: 0, y: 1, z: 0 }, pose.rotation),
      blend,
    }
  }
  if (blend === 0) return endpoint(outgoing)
  if (blend === 1) return endpoint(incoming)
  assertBlendCompatible(outgoing, incoming)
  const eye = lerpVec3(outgoing.eye, incoming.eye, blend)
  const rotation = slerpShortest(outgoing.rotation, incoming.rotation, blend)
  const focus = lerpNumber(outgoing.focus, incoming.focus, blend)
  const forward = rotateVec({ x: 0, y: 0, z: -1 }, rotation)
  const fovDegrees = outgoing.fovDegrees !== null && incoming.fovDegrees !== null
    ? lerpNumber(outgoing.fovDegrees, incoming.fovDegrees, blend)
    : null
  const orthoHeight = outgoing.orthoHeight !== null && incoming.orthoHeight !== null
    ? lerpNumber(outgoing.orthoHeight, incoming.orthoHeight, blend)
    : null
  return {
    eye,
    rotation,
    focus,
    projection: outgoing.projection,
    fovDegrees,
    orthoHeight,
    shift: {
      x: lerpNumber(outgoing.shift.x, incoming.shift.x, blend),
      y: lerpNumber(outgoing.shift.y, incoming.shift.y, blend),
    },
    target: add(eye, scaleVec(forward, focus)),
    up: rotateVec({ x: 0, y: 1, z: 0 }, rotation),
    blend,
  }
}

export interface CameraRigTransitionRequest {
  /** Outgoing endpoint: a rig, or a camera id sampled directly. */
  readonly outgoingRigId?: string
  readonly outgoingCameraId: string
  /** Incoming endpoint: a rig, or a camera id sampled directly. */
  readonly incomingRigId?: string
  readonly incomingCameraId: string
  readonly startFrame: number
  readonly endFrame: number
  readonly easing?: CameraKeyEasing
}

export interface SampledCameraRigTransition extends BlendedShotPose {
  readonly cameraId: string
  readonly outgoingCameraId: string
  readonly incomingCameraId: string
  readonly frame: number
  readonly diagnostics: readonly CameraRigDiagnostic[]
}

function transitionEndpointPose(
  document: ProjectDocument,
  clip: AnimationClip,
  cameraId: string,
  rigId: string | undefined,
  frame: number,
  options: CameraRigSampleOptions & { readonly rigs?: readonly CameraRigRecord[] },
): SampledClipCamera {
  if (rigId !== undefined) {
    const rig = (options.rigs ?? []).find((candidate) => candidate.id === rigId)
    if (rig === undefined) {
      throw new CameraRigError('RIG_INVALID_RECORD', `Shot transition references unknown rig "${rigId}"`, { rigId })
    }
    const sampled = sampleCameraRig(document, rig, clip, frame, options)
    if (sampled === null) {
      throw new CameraRigError(
        'RIG_INVALID_FRAME',
        `Shot transition rig "${rigId}" is not active at frame ${frame} (range ${rig.startFrame}-${rig.endFrame})`,
        { rigId, cameraId },
      )
    }
    return sampled
  }
  const direct = sampleClipCamera(document, clip, cameraId, frame, {
    pathConstraints: options.pathConstraints,
    routes: options.routes,
    revision: options.revision,
    checkpoints: options.checkpoints,
  })
  if (direct !== null) return direct
  const camera = findCameraRecord(document, cameraId)
  if (camera === undefined) {
    throw new CameraRigError('RIG_UNKNOWN_CAMERA', `Shot transition references unknown camera "${cameraId}"`, { cameraId })
  }
  return sampleSavedCamera(document, camera, {
    clip,
    frame,
    pathConstraints: options.pathConstraints,
    routes: options.routes,
    revision: options.revision,
    checkpoints: options.checkpoints,
  })
}

/**
 * Sample a shot transition at `frame`: both endpoints are sampled at
 * the same absolute time and blended by the eased transition progress.
 * Outside the transition range the endpoint poses pass through
 * verbatim (hard-cut projection changes are supported there).
 */
export function sampleCameraRigTransition(
  document: ProjectDocument,
  clip: AnimationClip,
  request: CameraRigTransitionRequest,
  frame: number,
  options: {
    readonly rigs?: readonly CameraRigRecord[]
    readonly routes?: readonly BezierPathRecord[]
    readonly pathConstraints?: readonly PathConstraintRecord[]
    readonly revision?: string
    readonly checkpoints?: readonly DampedCheckpoint[]
  } = {},
): SampledCameraRigTransition {
  if (
    !Number.isSafeInteger(request.startFrame)
    || !Number.isSafeInteger(request.endFrame)
    || request.endFrame <= request.startFrame
  ) {
    throw new CameraRigError(
      'RIG_BLEND_RANGE_INVALID',
      `Shot transition range ${request.startFrame}-${request.endFrame} must be integer frames ending after its start`,
    )
  }
  if (!Number.isFinite(frame)) {
    throw new CameraRigError('RIG_INVALID_FRAME', `Shot transition frame must be finite; received ${frame}`)
  }
  const diagnostics: CameraRigDiagnostic[] = []
  const collect = (pose: SampledClipCamera): void => {
    if ('diagnostics' in pose) {
      diagnostics.push(...((pose as SampledCameraRigPose).diagnostics ?? []))
    }
  }
  if (frame <= request.startFrame) {
    const outgoing = transitionEndpointPose(document, clip, request.outgoingCameraId, request.outgoingRigId, frame, options)
    collect(outgoing)
    const blended = blendSampledShotPoses(outgoing, outgoing, 0)
    return { ...blended, cameraId: request.outgoingCameraId, outgoingCameraId: request.outgoingCameraId, incomingCameraId: request.incomingCameraId, frame, diagnostics }
  }
  if (frame >= request.endFrame) {
    const incoming = transitionEndpointPose(document, clip, request.incomingCameraId, request.incomingRigId, frame, options)
    collect(incoming)
    const blended = blendSampledShotPoses(incoming, incoming, 1)
    return { ...blended, cameraId: request.incomingCameraId, outgoingCameraId: request.outgoingCameraId, incomingCameraId: request.incomingCameraId, frame, diagnostics }
  }
  const outgoing = transitionEndpointPose(document, clip, request.outgoingCameraId, request.outgoingRigId, frame, options)
  const incoming = transitionEndpointPose(document, clip, request.incomingCameraId, request.incomingRigId, frame, options)
  collect(outgoing)
  collect(incoming)
  const u = easedProgress(
    (frame - request.startFrame) / (request.endFrame - request.startFrame),
    request.easing,
  )
  const blended = blendSampledShotPoses(outgoing, incoming, u)
  return {
    ...blended,
    cameraId: u < 0.5 ? request.outgoingCameraId : request.incomingCameraId,
    outgoingCameraId: request.outgoingCameraId,
    incomingCameraId: request.incomingCameraId,
    frame,
    diagnostics,
  }
}

/* ------------------------------------------------------------------------
 * Clearance preview and rig inspection
 * ---------------------------------------------------------------------- */

export interface CameraRigClearanceReport {
  readonly rigId: string
  readonly sampledFrames: readonly number[]
  readonly diagnostics: readonly CameraRigDiagnostic[]
  readonly minSubjectDistanceMeters: number | null
  readonly minSurfaceDistanceMeters: number | null
  readonly worstFrame: number | null
}

/**
 * Sample a rig over `frames` (default: bounded even spacing across its
 * range) and report near-plane / subject-clipping clearance warnings
 * plus the closest subject approach. Read-only.
 */
export function diagnoseCameraRigClearance(
  document: ProjectDocument,
  record: CameraRigRecord,
  clip: AnimationClip,
  options: CameraRigSampleOptions & { readonly frames?: readonly number[] } = {},
): CameraRigClearanceReport {
  const checked = normalizeCameraRigRecord(record)
  const frames = options.frames
    ?? evenlySpacedFrames(checked.startFrame, checked.endFrame, 33)
  const diagnostics: CameraRigDiagnostic[] = []
  const radius = options.subjectRadiusMeters ?? 0
  let minSubjectDistance: number | null = null
  let worstFrame: number | null = null
  const sessionOrigin = (frame: number): Vec3 | null => {
    const { subjects } = rigSubjectIds(checked)
    const subjectId = subjects[0]
    if (subjectId === undefined) return null
    try {
      const overrides = clipPoseOverrides(document, clip, frame, {
        pathConstraints: options.pathConstraints,
        routes: options.routes,
        revision: options.revision,
        checkpoints: options.checkpoints,
      })
      const frameInfo = cameraBindingNodeFrame(document, subjectId, checked.cameraId, 'aim', {
        poseOverrides: overrides,
        frame,
      })
      return { x: frameInfo.origin.x, y: frameInfo.origin.y, z: frameInfo.origin.z }
    } catch {
      return null
    }
  }
  for (const frame of frames) {
    const pose = sampleCameraRig(document, checked, clip, frame, options)
    if (pose === null) continue
    diagnostics.push(...pose.diagnostics.filter(
      (entry) => entry.code === 'RIG_CLEARANCE_NEAR_PLANE' || entry.code === 'RIG_CLEARANCE_SUBJECT_CLIPPING',
    ))
    const origin = sessionOrigin(frame)
    if (origin !== null) {
      const distance = vecLength(sub(pose.eye, origin))
      if (minSubjectDistance === null || distance < minSubjectDistance) {
        minSubjectDistance = distance
        worstFrame = frame
      }
    }
  }
  return {
    rigId: checked.id,
    sampledFrames: frames,
    diagnostics,
    minSubjectDistanceMeters: minSubjectDistance,
    minSurfaceDistanceMeters: minSubjectDistance === null ? null : minSubjectDistance - radius,
    worstFrame,
  }
}

function evenlySpacedFrames(start: number, end: number, count: number): number[] {
  if (end <= start) return [start]
  const frames: number[] = []
  const wanted = Math.min(count, end - start + 1)
  for (let index = 0; index < wanted; index += 1) {
    frames.push(start + Math.round((index * (end - start)) / Math.max(1, wanted - 1)))
  }
  return [...new Set(frames)]
}

export interface CameraRigInspection {
  readonly summary: CameraRigSummary
  readonly record: CameraRigRecord
  readonly ownedChannels: readonly CameraRigChannel[]
  readonly channelOwners: Readonly<Record<CameraRigChannel, string>>
  readonly diagnostics: readonly CameraRigDiagnostic[]
  readonly replacement: CameraMotionPresetReplacement | null
}

/**
 * Inspect one rig against a document/clip: normalized record, channel
 * owners, ownership diagnostics and the exact existing-key replacement
 * preview for its range. Read-only (a rig edit previews ownership
 * before baking through this + {@link diagnoseCameraRigClearance}).
 */
export function inspectCameraRig(
  document: ProjectDocument,
  record: CameraRigRecord,
  options: CameraRigDiagnoseOptions = {},
): CameraRigInspection {
  const checked = normalizeCameraRigRecord(record)
  const clip = options.clip
    ?? (checked.clipId === undefined
      ? undefined
      : document.clips.find((candidate) => candidate.id === checked.clipId))
  const diagnostics = diagnoseCameraRigOwnership(document, checked, { ...options, clip })
  const owned = cameraRigOwnedChannels(checked)
  const ownerFor = (channel: CameraRigChannel): string => {
    if (channel === 'position') {
      return owned.includes('position')
        ? (checked.position.kind === 'travel' ? 'rig-travel-over-base' : `rig:${checked.id}`)
        : 'camera-keys-or-saved'
    }
    if (channel === 'aim') return owned.includes('aim') ? `rig:${checked.id}` : 'camera-keys-or-saved'
    if (channel === 'lens') return checked.lens.kind === 'saved' ? 'camera-keys-or-saved' : `rig:${checked.id}`
    if (channel === 'shift') return checked.shift.kind === 'fixed' ? `rig:${checked.id}` : 'camera-keys-or-saved'
    return owned.includes('secondary') ? `rig:${checked.id}` : 'none'
  }
  return {
    summary: cameraRigSummary(checked),
    record: checked,
    ownedChannels: owned,
    channelOwners: {
      position: ownerFor('position'),
      aim: ownerFor('aim'),
      lens: ownerFor('lens'),
      shift: ownerFor('shift'),
      secondary: ownerFor('secondary'),
    },
    diagnostics,
    replacement: clip === undefined
      ? null
      : cameraPresetKeyReplacement(clip, checked.cameraId, checked.startFrame, checked.endFrame),
  }
}

/* ------------------------------------------------------------------------
 * Bake: adaptive subdivision to ordinary editable camera keys
 * ---------------------------------------------------------------------- */

export interface CameraRigBakeOptions {
  readonly routes?: readonly BezierPathRecord[]
  readonly pathConstraints?: readonly PathConstraintRecord[]
  readonly revision?: string
  readonly checkpoints?: readonly DampedCheckpoint[]
  readonly nearPlaneMeters?: number
  readonly subjectRadiusMeters?: number
  /** Key budget (default {@link DEFAULT_CAMERA_RIG_BAKE_MAX_KEYS}). */
  readonly maxKeys?: number
  /** Accepted-segment midpoint deviation estimate bound in meters. */
  readonly toleranceMeters?: number
  /** Maximum adjacent key rotation step in degrees (default 45). */
  readonly maxRotationStepDegrees?: number
  /** Maximum frame gap between generated keys (default 24). */
  readonly maxFrameStep?: number
}

export interface CameraRigBakeResult {
  readonly rigId: string
  readonly cameraId: string
  readonly range: { readonly startFrame: number; readonly endFrame: number }
  readonly keys: readonly CameraPoseKey[]
  readonly keyFrames: readonly number[]
  readonly maxDeviationMeters: number
  readonly maxRotationStepDegrees: number
  readonly clearance: CameraRigClearanceReport
}

/**
 * Preview + bake plan for one rig: ownership diagnostics, replacement
 * conflicts and clearance over the range, then the materialized keys.
 * Nothing is written; {@link applyCameraRigBake} commits the previewed
 * keys as one edit while the rig source stays untouched.
 */
export interface CameraRigBakePlan extends CameraRigBakeResult {
  readonly diagnostics: readonly CameraRigDiagnostic[]
  readonly replacement: CameraMotionPresetReplacement
}

function poseKeyFromSample(sample: SampledCameraRigPose, easing: CameraKeyEasing | undefined): CameraPoseKey {
  if (!Number.isSafeInteger(sample.frame)) {
    throw new CameraRigError('RIG_INVALID_FRAME', `Camera rig bake frames must be integers; received ${sample.frame}`)
  }
  return {
    frame: sample.frame,
    eye: { ...sample.eye },
    rotation: normalizeQuaternion(sample.rotation),
    focus: sample.focus,
    ...(sample.projection === 'perspective'
      ? { fovDegrees: sample.fovDegrees as number }
      : { orthoHeight: sample.orthoHeight as number }),
    shift: { ...sample.shift },
    ...(easing === undefined ? {} : { easing }),
  }
}

/**
 * Materialize one rig into ordinary editable camera keys by adaptive
 * integer-frame subdivision: an interval accepts when its midpoint
 * live pose deviates from the endpoint interpolation by at most the
 * tolerance (position) and the endpoint rotation step fits the arc
 * budget, or when it is a single frame. Over-budget bakes refuse coded
 * with no partial key set.
 */
export function bakeCameraRigToKeys(
  document: ProjectDocument,
  record: CameraRigRecord,
  clip: AnimationClip,
  options: CameraRigBakeOptions = {},
): CameraRigBakeResult {
  const checked = normalizeCameraRigRecord(record)
  const camera = findCameraRecord(document, checked.cameraId)
  if (camera === undefined) {
    throw new CameraRigError('RIG_UNKNOWN_CAMERA', `Camera rig "${checked.id}" references unknown camera "${checked.cameraId}"`, { rigId: checked.id, cameraId: checked.cameraId })
  }
  if (camera.locked === true) {
    throw new CameraRigError('RIG_LOCKED_CAMERA', `Cannot bake camera rig "${checked.id}" for locked camera "${checked.cameraId}": unlock it first`, { rigId: checked.id, cameraId: checked.cameraId })
  }
  if (checked.endFrame <= checked.startFrame) {
    throw new CameraRigError('RIG_INVALID_FRAME', `Camera rig "${checked.id}" bake range ${checked.startFrame}-${checked.endFrame} needs at least one frame step`, { rigId: checked.id })
  }
  if (clip.id !== checked.clipId && checked.clipId !== undefined) {
    throw new CameraRigError('RIG_UNKNOWN_CLIP', `Camera rig "${checked.id}" is scoped to clip "${checked.clipId}", not "${clip.id}"`, { rigId: checked.id })
  }
  if (checked.endFrame > clip.endFrame) {
    throw new CameraRigError('RIG_INVALID_FRAME', `Camera rig "${checked.id}" range ${checked.startFrame}-${checked.endFrame} is outside clip "${clip.id}" (ends at ${clip.endFrame})`, { rigId: checked.id })
  }
  const maxKeys = options.maxKeys ?? DEFAULT_CAMERA_RIG_BAKE_MAX_KEYS
  if (!Number.isSafeInteger(maxKeys) || maxKeys < 2 || maxKeys > MAX_CAMERA_RIG_BAKE_KEYS) {
    throw new CameraRigError('RIG_BAKE_BUDGET_EXCEEDED', `Camera rig bake maxKeys must be an integer in 2..${MAX_CAMERA_RIG_BAKE_KEYS}; received ${maxKeys}`, { rigId: checked.id })
  }
  const toleranceMeters = options.toleranceMeters ?? 0.01
  if (!Number.isFinite(toleranceMeters) || toleranceMeters < 0) {
    throw new Error('Camera rig bake toleranceMeters must be finite and non-negative')
  }
  const maxRotationStep = options.maxRotationStepDegrees ?? 45
  if (!Number.isFinite(maxRotationStep) || maxRotationStep <= 0 || maxRotationStep > 180) {
    throw new Error('Camera rig bake maxRotationStepDegrees must be finite with 0 < step <= 180')
  }
  const maxFrameStep = options.maxFrameStep ?? 24
  if (!Number.isFinite(maxFrameStep) || maxFrameStep < 1) {
    throw new Error('Camera rig bake maxFrameStep must be finite and >= 1')
  }

  preflightCameraRigs(document, [checked], { clip, routes: options.routes })

  const sampleAt = (frame: number): SampledCameraRigPose => {
    const sampled = sampleCameraRig(document, checked, clip, frame, {
      routes: options.routes,
      pathConstraints: options.pathConstraints,
      revision: options.revision,
      checkpoints: options.checkpoints,
      nearPlaneMeters: options.nearPlaneMeters,
      subjectRadiusMeters: options.subjectRadiusMeters,
    })
    if (sampled === null) {
      throw new CameraRigError('RIG_INVALID_FRAME', `Camera rig "${checked.id}" has no pose at frame ${frame} during bake`, { rigId: checked.id })
    }
    return sampled
  }

  const acceptedFrames = new Set<number>([checked.startFrame, checked.endFrame])
  let maxDeviationMeters = 0
  const visit = (a: number, b: number): void => {
    if (b - a <= 1) {
      acceptedFrames.add(a)
      acceptedFrames.add(b)
      return
    }
    // Budget accounting during subdivision (counted leaves + pending).
    if (acceptedFrames.size > maxKeys + (b - a)) {
      throw new CameraRigError('RIG_BAKE_BUDGET_EXCEEDED', `Camera rig "${checked.id}" bake would exceed the ${maxKeys}-key budget`, { rigId: checked.id })
    }
    const mid = a + Math.floor((b - a) / 2)
    const poseA = sampleAt(a)
    const poseB = sampleAt(b)
    const poseMid = sampleAt(mid)
    const t = (mid - a) / (b - a)
    const interpEye = lerpVec3(poseA.eye, poseB.eye, t)
    const deviation = vecLength(sub(poseMid.eye, interpEye))
    const interpRotation = slerpShortest(poseA.rotation, poseB.rotation, t)
    const rotationDeviation = quatAngleDegrees(poseMid.rotation, interpRotation)
    const rotationStep = quatAngleDegrees(poseA.rotation, poseB.rotation)
    const needsSplit =
      deviation > toleranceMeters
      || (b - a) > maxFrameStep
      || rotationStep > maxRotationStep
      || rotationDeviation > maxRotationStep / 2
    if (!needsSplit) {
      maxDeviationMeters = Math.max(maxDeviationMeters, deviation)
      acceptedFrames.add(a)
      acceptedFrames.add(b)
      return
    }
    visit(a, mid)
    visit(mid, b)
    if (acceptedFrames.size > maxKeys) {
      throw new CameraRigError('RIG_BAKE_BUDGET_EXCEEDED', `Camera rig "${checked.id}" bake would generate more than ${maxKeys} keys (tolerance ${toleranceMeters} m, rotation step ${maxRotationStep} deg); widen tolerance or budget`, { rigId: checked.id })
    }
  }
  visit(checked.startFrame, checked.endFrame)

  const frames = [...acceptedFrames].sort((a, b) => a - b)
  if (frames.length > maxKeys) {
    throw new CameraRigError('RIG_BAKE_BUDGET_EXCEEDED', `Camera rig "${checked.id}" bake would generate ${frames.length} keys (max ${maxKeys})`, { rigId: checked.id })
  }
  const keys = frames.map((frame) => poseKeyFromSample(sampleAt(frame), checked.easing))
  let observedMaxRotation = 0
  for (let index = 1; index < keys.length; index += 1) {
    observedMaxRotation = Math.max(
      observedMaxRotation,
      quatAngleDegrees(keys[index - 1].rotation, keys[index].rotation),
    )
  }

  const clearance = diagnoseCameraRigClearance(document, checked, clip, {
    routes: options.routes,
    pathConstraints: options.pathConstraints,
    revision: options.revision,
    checkpoints: options.checkpoints,
    nearPlaneMeters: options.nearPlaneMeters,
    subjectRadiusMeters: options.subjectRadiusMeters,
    frames: evenlySpacedFrames(checked.startFrame, checked.endFrame, 33),
  })

  return {
    rigId: checked.id,
    cameraId: checked.cameraId,
    range: { startFrame: checked.startFrame, endFrame: checked.endFrame },
    keys,
    keyFrames: frames,
    maxDeviationMeters,
    maxRotationStepDegrees: observedMaxRotation,
    clearance,
  }
}

/** Plan (preview) a rig bake: keys plus ownership/clearance evidence. */
export function planCameraRigBake(
  document: ProjectDocument,
  record: CameraRigRecord,
  clip: AnimationClip,
  options: CameraRigBakeOptions = {},
): CameraRigBakePlan {
  const checked = normalizeCameraRigRecord(record)
  const result = bakeCameraRigToKeys(document, checked, clip, options)
  return {
    ...result,
    diagnostics: diagnoseCameraRigOwnership(document, checked, { clip, routes: options.routes }),
    replacement: cameraPresetKeyReplacement(clip, checked.cameraId, checked.startFrame, checked.endFrame),
  }
}

export interface CameraRigBakeApplyOptions extends CameraRigBakeOptions {
  readonly confirmReplace?: boolean
}

/**
 * Commit a rig bake as ordinary editable camera keys in one edit.
 * The rig source record is retained unchanged; existing keys inside
 * the range require explicit confirmation.
 */
export function applyCameraRigBake(
  document: ProjectDocument,
  record: CameraRigRecord,
  clip: AnimationClip,
  options: CameraRigBakeApplyOptions = {},
): ProjectDocument {
  const plan = planCameraRigBake(document, record, clip, options)
  if (plan.replacement.requiresConfirmation && options.confirmReplace !== true) {
    throw new CameraRigError(
      'RIG_INVALID_RECORD',
      `Camera rig "${plan.rigId}" bake would replace ${plan.replacement.conflicts.length} existing key(s) at frame(s) ${plan.replacement.conflicts.join(', ')} in range ${plan.range.startFrame}-${plan.range.endFrame}; confirm replacement to continue`,
      { rigId: plan.rigId, cameraId: plan.cameraId },
    )
  }
  return replaceCameraKeysInRange(
    document,
    clip.id,
    plan.cameraId,
    plan.range.startFrame,
    plan.range.endFrame,
    [...plan.keys],
  )
}

/** Session-compatible edit for {@link applyCameraRigBake}. */
export function applyCameraRigBakeEdit(
  record: CameraRigRecord,
  clip: AnimationClip,
  options: CameraRigBakeApplyOptions = {},
): DocumentEdit {
  return (document) => applyCameraRigBake(document, record, clip, options)
}

/** Re-exported for bake consumers that need the clip clock conversion. */
export { frameToSeconds }
