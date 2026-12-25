/**
 * Pure camera motion preset generators (FL8.12).
 *
 * Presets plan ordinary editable `CameraPoseKey` batches for one saved camera
 * over an inclusive frame range. The generator never mutates the document:
 * `planCameraMotionPreset` previews generated keys, conflict/replacement
 * information and closure, and `applyCameraMotionPreset` commits the batch as
 * one transaction through `replaceCameraKeysInRange`, preserving keys outside
 * the replacement range. Multi-turn orbit/drift motion is sampled into short
 * quaternion arcs so the existing shortest-arc camera sampler follows the
 * intended direction.
 */

import {
  cameraProjectionFor,
  type AnimationClip,
  type CameraKeyEasing,
  type CameraPoseKey,
} from './animationTypes'
import type {
  NamedCameraRecord,
  ProjectDocument,
  Quaternion,
  Vec3,
} from './document'
import { normalizeQuaternion } from './animationPose'
import { replaceCameraKeysInRange } from './animationEdits'
import { frameToSeconds, resolveClipFps } from './clipClock'
import type { DocumentEdit } from './session'

/** Default perspective FOV used by saved cameras without an explicit lens. */
const DEFAULT_PRESET_FOV_DEGREES = 45

/** Accepted camera motion preset kinds. */
export const CAMERA_MOTION_PRESET_KINDS = [
  'dolly',
  'truck',
  'orbit',
  'crane',
  'drift',
] as const

export type CameraMotionPresetKind =
  (typeof CAMERA_MOTION_PRESET_KINDS)[number]

/** Axes accepted by preset requests. */
export const CAMERA_MOTION_AXES = [
  'x',
  'y',
  'z',
  'forward',
  'right',
] as const

export type CameraMotionAxis = (typeof CAMERA_MOTION_AXES)[number]

/** Short-arc sampling defaults; keys split every turn into <=45 degree arcs. */
export const DEFAULT_CAMERA_PRESET_MAX_ROTATION_STEP_DEGREES = 45
export const DEFAULT_CAMERA_PRESET_MAX_FRAME_STEP = 24

/** Bounded generated key budget for one preset application. */
export const MAX_CAMERA_PRESET_KEYS = 64

export interface CameraMotionPresetRequest {
  kind: CameraMotionPresetKind
  startFrame: number
  endFrame: number
  /** Linear distance (dolly/truck/crane) or orbit/drift radius in meters. */
  amplitude: number
  /** World axis or camera-local forward/right direction. */
  axis?: CameraMotionAxis
  /** Orbit/drift pivot; defaults to the saved camera's target. */
  pivot?: Vec3
  /**
   * Orbit/drift sweep in degrees, signed for direction. Loop intent requires
   * a non-zero integer multiple of 360.
   */
  sweepDegrees?: number
  easing?: CameraKeyEasing
  /** Loop closure intent, applicable to orbit and drift. */
  loop?: boolean
  /** Maximum adjacent key rotation step in degrees (0, 180]. */
  maxRotationStepDegrees?: number
  /** Maximum frame gap between generated keys for curved moves. */
  maxFrameStep?: number
}

export interface CameraMotionPresetRange {
  readonly startFrame: number
  readonly endFrame: number
}

export interface CameraMotionPresetReplacement {
  readonly startFrame: number
  readonly endFrame: number
  /** Existing key frames inside the range that would be replaced. */
  readonly conflicts: readonly number[]
  /** Existing key frames outside the range that stay untouched. */
  readonly preservedFrames: readonly number[]
  readonly existingKeyFrames: readonly number[]
  readonly requiresConfirmation: boolean
}

export interface CameraMotionPresetClosure {
  readonly closed: boolean
  readonly positionDelta: number
  readonly rotationDeltaDegrees: number
  readonly focusDelta: number
  readonly maxRotationStepDegrees: number
  readonly maxFrameStep: number
}

export interface CameraMotionPresetPlan {
  readonly cameraId: string
  readonly cameraName: string
  readonly kind: CameraMotionPresetKind
  readonly range: CameraMotionPresetRange
  readonly amplitude: number
  readonly axis: CameraMotionAxis
  readonly pivot: Vec3
  readonly sweepDegrees: number
  readonly easing: CameraKeyEasing
  readonly loop: boolean
  readonly durationFrames: number
  readonly durationSeconds: number
  readonly keys: readonly CameraPoseKey[]
  readonly keyFrames: readonly number[]
  readonly closure: CameraMotionPresetClosure
  readonly replacement: CameraMotionPresetReplacement
}

export interface CameraMotionPresetApplyOptions {
  /**
   * Explicit confirmation to replace existing keys inside the previewed
   * range. Without it, a conflicting request cancels with an error.
   */
  readonly confirmReplace?: boolean
}

export function cameraMotionPresetLabel(kind: CameraMotionPresetKind): string {
  switch (kind) {
    case 'dolly':
      return 'Dolly'
    case 'truck':
      return 'Truck'
    case 'orbit':
      return 'Orbit'
    case 'crane':
      return 'Crane'
    case 'drift':
      return 'Drift'
  }
}

export function defaultCameraMotionAxis(
  kind: CameraMotionPresetKind,
): CameraMotionAxis {
  switch (kind) {
    case 'dolly':
      return 'forward'
    case 'truck':
      return 'right'
    case 'crane':
      return 'y'
    case 'orbit':
      return 'y'
    case 'drift':
      return 'y'
  }
}

function finiteVec3(value: Vec3, label: string): Vec3 {
  if (
    !Number.isFinite(value.x)
    || !Number.isFinite(value.y)
    || !Number.isFinite(value.z)
  ) {
    throw new Error(`${label} must have finite x, y, z components`)
  }
  return { x: value.x, y: value.y, z: value.z }
}

function add(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z }
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

function scale(a: Vec3, factor: number): Vec3 {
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

function length(a: Vec3): number {
  return Math.hypot(a.x, a.y, a.z)
}

function normalize(a: Vec3, label: string): Vec3 {
  const len = length(a)
  if (!(len > 1e-12) || !Number.isFinite(len)) {
    throw new Error(`${label} must be a nonzero vector`)
  }
  return { x: a.x / len, y: a.y / len, z: a.z / len }
}

function distance(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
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

/** Rotate one vector around a unit axis by `radians` (Rodrigues). */
function rotateAroundAxis(vector: Vec3, axis: Vec3, radians: number): Vec3 {
  const cos = Math.cos(radians)
  const sin = Math.sin(radians)
  const axisCross = cross(axis, vector)
  const axisDot = dot(axis, vector)
  return {
    x: vector.x * cos + axisCross.x * sin + axis.x * axisDot * (1 - cos),
    y: vector.y * cos + axisCross.y * sin + axis.y * axisDot * (1 - cos),
    z: vector.z * cos + axisCross.z * sin + axis.z * axisDot * (1 - cos),
  }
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

/**
 * Camera world orientation for `eye` looking at `target` with `upHint`.
 * Mirrors the shared look-at basis (camera local -Z forward, +Y up) and
 * uses a deterministic reference-up fallback at poles.
 */
function lookRotation(eye: Vec3, target: Vec3, upHint: Vec3): Quaternion {
  const zAxis = normalize(sub(eye, target), 'Camera look direction')
  const candidates: Vec3[] = [upHint, { x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 1 }, { x: 1, y: 0, z: 0 }]
  let xAxis: Vec3 | null = null
  for (const candidate of candidates) {
    if (length(candidate) <= 1e-12) {
      continue
    }
    const raw = cross(candidate, zAxis)
    if (length(raw) > 1e-9) {
      xAxis = normalize(raw, 'Camera right axis')
      break
    }
  }
  if (xAxis === null) {
    throw new Error('Cannot derive a camera orientation: up is parallel to view')
  }
  const yAxis = normalize(cross(zAxis, xAxis), 'Camera up axis')
  return quatFromBasisXyz(xAxis, yAxis, zAxis)
}

function quatMultiply(left: Quaternion, right: Quaternion): Quaternion {
  return normalizeQuaternion({
    x: left.w * right.x + left.x * right.w + left.y * right.z - left.z * right.y,
    y: left.w * right.y - left.x * right.z + left.y * right.w + left.z * right.x,
    z: left.w * right.z + left.x * right.y - left.y * right.x + left.z * right.w,
    w: left.w * right.w - left.x * right.x - left.y * right.y - left.z * right.z,
  })
}

function quatConjugate(rotation: Quaternion): Quaternion {
  return {
    x: -rotation.x,
    y: -rotation.y,
    z: -rotation.z,
    w: rotation.w,
  }
}

function quatAngleDegrees(left: Quaternion, right: Quaternion): number {
  const dotValue =
    left.x * right.x
    + left.y * right.y
    + left.z * right.z
    + left.w * right.w
  const clamped = Math.min(Math.max(Math.abs(dotValue), 0), 1)
  return (2 * Math.acos(clamped) * 180) / Math.PI
}

interface BaseCameraPose {
  readonly eye: Vec3
  readonly rotation: Quaternion
  readonly focus: number
  readonly fovDegrees?: number
  readonly orthoHeight?: number
  readonly shift?: { x: number; y: number }
  /** Camera-local roll relative to a level look-at basis. */
  readonly levelRoll: Quaternion
}

function basePoseFromRecord(record: NamedCameraRecord): BaseCameraPose {
  const eye = finiteVec3(record.position, 'Saved camera position')
  const target = finiteVec3(record.target, 'Saved camera target')
  const focus = distance(eye, target)
  if (!(focus > 1e-9) || !Number.isFinite(focus)) {
    throw new Error('Saved camera target must differ from its position')
  }
  const rawUp = record.up === undefined
    ? { x: 0, y: 1, z: 0 }
    : finiteVec3(record.up, 'Saved camera up')
  const up = normalize(rawUp, 'Saved camera up')
  const rotation = lookRotation(eye, target, up)
  const level = lookRotation(eye, target, { x: 0, y: 1, z: 0 })
  const levelRoll = quatMultiply(quatConjugate(level), rotation)
  const projection = cameraProjectionFor(record)
  if (projection === 'perspective') {
    const fovDegrees = record.fovDegrees ?? DEFAULT_PRESET_FOV_DEGREES
    if (!Number.isFinite(fovDegrees) || fovDegrees <= 0 || fovDegrees >= 180) {
      throw new Error(
        `Saved camera "${record.id}" fovDegrees must be finite with 0 < fov < 180`,
      )
    }
    return {
      eye,
      rotation,
      focus,
      fovDegrees,
      ...(record.shift === undefined
        ? {}
        : { shift: { ...record.shift } }),
      levelRoll,
    }
  }
  if (
    record.orthoHeight === undefined
    || !Number.isFinite(record.orthoHeight)
    || record.orthoHeight <= 0
  ) {
    throw new Error(
      `Saved orthographic camera "${record.id}" needs a finite positive orthoHeight`,
    )
  }
  return {
    eye,
    rotation,
    focus,
    orthoHeight: record.orthoHeight,
    ...(record.shift === undefined
      ? {}
      : { shift: { ...record.shift } }),
    levelRoll,
  }
}

/**
 * Orbit/drift orientation: level look-at plus the base camera's local roll,
 * keeping the horizon steady as the eye circles the pivot.
 */
function orbitRotation(
  eye: Vec3,
  pivot: Vec3,
  base: BaseCameraPose,
): Quaternion {
  const level = lookRotation(eye, pivot, { x: 0, y: 1, z: 0 })
  return quatMultiply(level, base.levelRoll)
}

function lensFields(base: BaseCameraPose): Partial<CameraPoseKey> {
  return {
    ...(base.fovDegrees === undefined
      ? {}
      : { fovDegrees: base.fovDegrees }),
    ...(base.orthoHeight === undefined
      ? {}
      : { orthoHeight: base.orthoHeight }),
    ...(base.shift === undefined ? {} : { shift: { ...base.shift } }),
  }
}

/**
 * Base saved-camera pose and projection-compatible lens fields shared by the
 * motion and flythrough/follow planners. Throws on invalid saved poses.
 */
export interface CameraPresetBasePose {
  readonly eye: Vec3
  readonly rotation: Quaternion
  readonly focus: number
  readonly fovDegrees?: number
  readonly orthoHeight?: number
  readonly shift?: { x: number; y: number }
}

export function cameraPresetBasePose(
  record: NamedCameraRecord,
): CameraPresetBasePose {
  const base = basePoseFromRecord(record)
  return {
    eye: { ...base.eye },
    rotation: { ...base.rotation },
    focus: base.focus,
    ...lensFields(base),
  }
}

/** Angle between two camera key orientations in degrees (0..180). */
export function cameraQuatAngleDegrees(
  left: Quaternion,
  right: Quaternion,
): number {
  return quatAngleDegrees(left, right)
}

/**
 * Collision preview shared by camera presets: existing key conflicts inside
 * the inclusive replacement range and preserved frames outside it.
 */
export function cameraPresetKeyReplacement(
  clip: AnimationClip,
  cameraId: string,
  startFrame: number,
  endFrame: number,
): CameraMotionPresetReplacement {
  const existingKeyFrames = ((clip.cameraTracks ?? []).find(
    (track) => track.cameraId === cameraId,
  )?.keys ?? [])
    .map((key) => key.frame)
    .sort((left, right) => left - right)
  const conflicts = existingKeyFrames.filter(
    (frame) => frame >= startFrame && frame <= endFrame,
  )
  const preservedFrames = existingKeyFrames.filter(
    (frame) => frame < startFrame || frame > endFrame,
  )
  return {
    startFrame,
    endFrame,
    conflicts,
    preservedFrames,
    existingKeyFrames,
    requiresConfirmation: conflicts.length > 0,
  }
}

function makeCameraKey(
  frame: number,
  eye: Vec3,
  rotation: Quaternion,
  focus: number,
  base: BaseCameraPose,
  easing: CameraKeyEasing | undefined,
): CameraPoseKey {
  return {
    frame,
    eye: { ...eye },
    rotation: normalizeQuaternion(rotation),
    focus,
    ...lensFields(base),
    ...(easing === undefined ? {} : { easing }),
  }
}

function cloneKeyAtFrame(key: CameraPoseKey, frame: number): CameraPoseKey {
  return {
    ...key,
    frame,
    eye: { ...key.eye },
    rotation: { ...key.rotation },
    ...(key.shift === undefined ? {} : { shift: { ...key.shift } }),
  }
}

function axisVector(
  axis: CameraMotionAxis,
  base: BaseCameraPose,
  kind: CameraMotionPresetKind,
): Vec3 {
  if (kind === 'orbit' || kind === 'drift') {
    if (axis === 'forward' || axis === 'right') {
      throw new Error(
        `Preset "${kind}" needs a world rotation axis (x, y or z); received "${axis}"`,
      )
    }
  }
  switch (axis) {
    case 'x':
      return { x: 1, y: 0, z: 0 }
    case 'y':
      return { x: 0, y: 1, z: 0 }
    case 'z':
      return { x: 0, y: 0, z: 1 }
    case 'forward':
      return normalize(
        rotateVec({ x: 0, y: 0, z: -1 }, base.rotation),
        'Camera forward axis',
      )
    case 'right':
      return normalize(
        rotateVec({ x: 1, y: 0, z: 0 }, base.rotation),
        'Camera right axis',
      )
  }
}

function requirePresetKind(kind: unknown): CameraMotionPresetKind {
  if (
    typeof kind !== 'string'
    || !(CAMERA_MOTION_PRESET_KINDS as readonly string[]).includes(kind)
  ) {
    throw new Error(
      `Unknown camera motion preset "${String(kind)}"; expected one of ${CAMERA_MOTION_PRESET_KINDS.join(', ')}`,
    )
  }
  return kind as CameraMotionPresetKind
}

function requirePresetAxis(
  kind: CameraMotionPresetKind,
  axis: CameraMotionAxis | undefined,
): CameraMotionAxis {
  const resolved = axis ?? defaultCameraMotionAxis(kind)
  if (!(CAMERA_MOTION_AXES as readonly string[]).includes(resolved)) {
    throw new Error(
      `Unknown camera motion axis "${String(resolved)}"; expected one of ${CAMERA_MOTION_AXES.join(', ')}`,
    )
  }
  return resolved
}

function isInteger(value: number): boolean {
  return Number.isSafeInteger(value)
}

function isWholeTurnSweep(sweepDegrees: number): boolean {
  const turns = sweepDegrees / 360
  return Math.abs(turns - Math.round(turns)) <= 1e-9 && Math.round(turns) !== 0
}

function sampledFrames(
  startFrame: number,
  endFrame: number,
  segments: number,
): number[] {
  if (segments === 1) {
    return [startFrame, endFrame]
  }
  const range = endFrame - startFrame
  const frames: number[] = []
  for (let index = 0; index <= segments; index += 1) {
    const frame = startFrame + Math.round((index * range) / segments)
    frames.push(frame)
  }
  frames[0] = startFrame
  frames[segments] = endFrame
  for (let index = 1; index < frames.length; index += 1) {
    if (frames[index] <= frames[index - 1]) {
      throw new Error(
        `Camera preset frames must be strictly increasing; frame ${frames[index]} follows ${frames[index - 1]}`,
      )
    }
  }
  return frames
}

function clampClosedEpsilon(value: number, epsilon = 1e-12): number {
  return Math.abs(value) < epsilon ? 0 : value
}

/**
 * Preview one camera motion preset without editing the document. Returns the
 * generated ordinary pose keys, closure metrics and the exact existing-key
 * conflicts inside the replacement range.
 */
export function planCameraMotionPreset(
  document: ProjectDocument,
  clipId: string,
  cameraId: string,
  request: CameraMotionPresetRequest,
): CameraMotionPresetPlan {
  const clip = document.clips.find((candidate) => candidate.id === clipId)
  if (clip === undefined) {
    throw new Error(`Cannot find animation clip "${clipId}"`)
  }
  const camera = (document.cameras ?? []).find(
    (candidate) => candidate.id === cameraId,
  )
  if (camera === undefined) {
    throw new Error(`Cannot preset unknown camera "${cameraId}"`)
  }
  if (camera.locked === true) {
    throw new Error(
      `Cannot edit camera animation for locked camera "${cameraId}": unlock it first`,
    )
  }

  const kind = requirePresetKind(request.kind)
  const { startFrame, endFrame, amplitude } = request
  if (!isInteger(startFrame) || startFrame < 0) {
    throw new Error('Camera preset startFrame must be a non-negative integer')
  }
  if (!isInteger(endFrame) || endFrame < 0) {
    throw new Error('Camera preset endFrame must be a non-negative integer')
  }
  if (endFrame < startFrame) {
    throw new Error(
      `Camera preset range ${startFrame}–${endFrame} must end at or after its start`,
    )
  }
  if (endFrame > clip.endFrame) {
    throw new Error(
      `Camera preset range ${startFrame}–${endFrame} is outside clip "${clipId}" (ends at ${clip.endFrame})`,
    )
  }
  if (endFrame === startFrame) {
    throw new Error(
      `Camera preset has too few frames: range ${startFrame}–${endFrame} needs at least one frame step`,
    )
  }
  if (!Number.isFinite(amplitude) || !(amplitude > 0)) {
    throw new Error(
      'Camera preset amplitude/radius must be finite and greater than zero',
    )
  }

  const easing = request.easing ?? 'linear'
  if (easing !== 'linear' && easing !== 'eased') {
    throw new Error("Camera preset easing must be 'linear' or 'eased'")
  }
  const loop = request.loop === true
  if (loop && kind !== 'orbit' && kind !== 'drift') {
    throw new Error(
      `Loop intent is only supported for orbit and drift presets; "${kind}" moves one-way`,
    )
  }

  const maxRotationStep =
    request.maxRotationStepDegrees
    ?? DEFAULT_CAMERA_PRESET_MAX_ROTATION_STEP_DEGREES
  if (
    !Number.isFinite(maxRotationStep)
    || maxRotationStep <= 0
    || maxRotationStep > 180
  ) {
    throw new Error(
      'Camera preset maxRotationStepDegrees must be finite with 0 < step <= 180',
    )
  }
  const maxFrameStep =
    request.maxFrameStep ?? DEFAULT_CAMERA_PRESET_MAX_FRAME_STEP
  if (!Number.isFinite(maxFrameStep) || maxFrameStep < 1) {
    throw new Error('Camera preset maxFrameStep must be finite and >= 1')
  }

  const axis = requirePresetAxis(kind, request.axis)
  const base = basePoseFromRecord(camera)
  const rangeFrames = endFrame - startFrame
  const targetPivot = request.pivot === undefined
    ? finiteVec3(camera.target, 'Saved camera target')
    : finiteVec3(request.pivot, 'Camera preset pivot')

  let sweepDegrees = 0
  let pivot = targetPivot
  let radialDir: Vec3 = { x: 1, y: 0, z: 0 }
  let axialOffset = 0
  let axisVec: Vec3 = { x: 0, y: 1, z: 0 }
  let keys: CameraPoseKey[] = []

  if (kind === 'dolly' || kind === 'truck' || kind === 'crane') {
    if (sweepDegrees !== 0) {
      // Linear presets do not use a sweep; ignore request.sweepDegrees.
      sweepDegrees = 0
    }
    axisVec = axisVector(axis, base, kind)
    const frames = sampledFrames(startFrame, endFrame, 1)
    const endEye = add(base.eye, scale(axisVec, amplitude))
    keys = [
      makeCameraKey(
        frames[0],
        base.eye,
        base.rotation,
        base.focus,
        base,
        request.easing,
      ),
      makeCameraKey(
        frames[1],
        endEye,
        base.rotation,
        base.focus,
        base,
        request.easing,
      ),
    ]
  } else {
    axisVec = axisVector(axis, base, kind)
    const requestedSweep = request.sweepDegrees
    if (requestedSweep !== undefined) {
      if (!Number.isFinite(requestedSweep) || requestedSweep === 0) {
        throw new Error('Camera preset sweepDegrees must be finite and nonzero')
      }
    }
    if (loop) {
      const resolvedSweep = requestedSweep ?? 360
      if (!isWholeTurnSweep(resolvedSweep)) {
        throw new Error(
          `Loop ${kind} requires sweepDegrees to be a nonzero integer multiple of 360; received ${resolvedSweep}`,
        )
      }
      sweepDegrees = resolvedSweep
    } else {
      sweepDegrees = requestedSweep ?? 90
    }

    pivot = targetPivot
    const offset = sub(base.eye, pivot)
    axialOffset = dot(offset, axisVec)
    const radialRaw = sub(offset, scale(axisVec, axialOffset))
    if (length(radialRaw) <= 1e-9) {
      const fallbackReference =
        Math.abs(axisVec.y) < 0.9 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 }
      radialDir = normalize(
        cross(axisVec, fallbackReference),
        'Orbit radial direction',
      )
    } else {
      radialDir = normalize(radialRaw, 'Orbit radial direction')
    }

    const rotationSegments = Math.max(
      1,
      Math.ceil(Math.abs(sweepDegrees) / maxRotationStep - 1e-12),
    )
    const frameRequests = Math.ceil(rangeFrames / maxFrameStep)
    let neededSegments = Math.max(
      rotationSegments,
      kind === 'drift' ? Math.max(2, frameRequests) : frameRequests,
    )
    if (neededSegments > rangeFrames) {
      throw new Error(
        `Camera preset "${kind}" has too few frames: ${rangeFrames}-frame range cannot split ${Math.abs(sweepDegrees)}° into <=${maxRotationStep}° arcs (needs at least ${neededSegments} frame steps)`,
      )
    }
    if (neededSegments > MAX_CAMERA_PRESET_KEYS - 1) {
      throw new Error(
        `Camera preset "${kind}" would generate ${neededSegments + 1} keys (max ${MAX_CAMERA_PRESET_KEYS}); shorten the range or increase maxFrameStep`,
      )
    }
    const sweepRadians = (sweepDegrees * Math.PI) / 180
    const closeEndpoint = loop || isWholeTurnSweep(sweepDegrees)
    const buildCurveKeys = (segmentCount: number): CameraPoseKey[] => {
      const frames = sampledFrames(startFrame, endFrame, segmentCount)
      const nextKeys = frames.map((frame, index): CameraPoseKey => {
        const progress = index / segmentCount
        const angle = sweepRadians * progress
        if (kind === 'orbit') {
          const radial = rotateAroundAxis(
            scale(radialDir, amplitude),
            axisVec,
            angle,
          )
          const eye = add(add(pivot, scale(axisVec, axialOffset)), radial)
          const rotation = orbitRotation(eye, pivot, base)
          return makeCameraKey(
            frame,
            eye,
            rotation,
            distance(eye, pivot),
            base,
            request.easing,
          )
        }
        const wave = Math.sin(2 * Math.PI * progress)
        const radius = amplitude * (1 + 0.12 * wave)
        const bob = amplitude * 0.18 * wave
        const radial = rotateAroundAxis(
          scale(radialDir, radius),
          axisVec,
          angle,
        )
        const eye = add(add(pivot, scale(axisVec, axialOffset + bob)), radial)
        const rotation = orbitRotation(eye, pivot, base)
        return makeCameraKey(
          frame,
          eye,
          rotation,
          distance(eye, pivot),
          base,
          request.easing,
        )
      })
      if (closeEndpoint && nextKeys.length > 1) {
        nextKeys[nextKeys.length - 1] = cloneKeyAtFrame(nextKeys[0], endFrame)
      }
      return nextKeys
    }
    const actualMaxRotation = (candidate: readonly CameraPoseKey[]): number => {
      let maxStep = 0
      for (let index = 1; index < candidate.length; index += 1) {
        maxStep = Math.max(
          maxStep,
          quatAngleDegrees(
            candidate[index - 1].rotation,
            candidate[index].rotation,
          ),
        )
      }
      return maxStep
    }
    const maxAllowedSegments = Math.min(
      rangeFrames,
      MAX_CAMERA_PRESET_KEYS - 1,
    )
    // Prefer a divisor of the range so boundary frame speed and angular
    // velocity match interior spans, while keeping every actual adjacent key
    // rotation at or below the requested short-arc budget.
    let chosenSegments: number | null = null
    let chosenKeys: CameraPoseKey[] | null = null
    for (let candidate = neededSegments; candidate <= maxAllowedSegments; candidate += 1) {
      if (rangeFrames % candidate !== 0) {
        continue
      }
      const candidateKeys = buildCurveKeys(candidate)
      if (actualMaxRotation(candidateKeys) <= maxRotationStep + 1e-9) {
        chosenSegments = candidate
        chosenKeys = candidateKeys
        break
      }
    }
    if (chosenSegments === null || chosenKeys === null) {
      for (let candidate = neededSegments; candidate <= maxAllowedSegments; candidate += 1) {
        const candidateKeys = buildCurveKeys(candidate)
        if (actualMaxRotation(candidateKeys) <= maxRotationStep + 1e-9) {
          chosenSegments = candidate
          chosenKeys = candidateKeys
          break
        }
      }
    }
    if (chosenSegments === null || chosenKeys === null) {
      throw new Error(
        `Camera preset "${kind}" cannot sample <=${maxRotationStep}° arcs over ${rangeFrames} frame steps; increase the range or short-arc limit`,
      )
    }
    keys = chosenKeys
  }

  const first = keys[0]
  const last = keys[keys.length - 1]
  let maxKeyRotationStepDegrees = 0
  let maxKeyFrameGap = 0
  for (let index = 1; index < keys.length; index += 1) {
    maxKeyRotationStepDegrees = Math.max(
      maxKeyRotationStepDegrees,
      quatAngleDegrees(keys[index - 1].rotation, keys[index].rotation),
    )
    maxKeyFrameGap = Math.max(
      maxKeyFrameGap,
      keys[index].frame - keys[index - 1].frame,
    )
  }
  const positionDelta = clampClosedEpsilon(distance(first.eye, last.eye))
  const rotationDeltaDegrees = clampClosedEpsilon(
    quatAngleDegrees(first.rotation, last.rotation),
    1e-4,
  )
  const focusDelta = clampClosedEpsilon(Math.abs(first.focus - last.focus))
  const closed =
    positionDelta <= 1e-9
    && rotationDeltaDegrees <= 1e-7
    && focusDelta <= 1e-9
  if (loop && !closed) {
    throw new Error(
      `Camera preset "${kind}" loop closure failed: endpoint pose does not match start`,
    )
  }

  const replacement = cameraPresetKeyReplacement(
    clip,
    cameraId,
    startFrame,
    endFrame,
  )

  return {
    cameraId,
    cameraName: camera.name,
    kind,
    range: { startFrame, endFrame },
    amplitude,
    axis,
    pivot: { ...pivot },
    sweepDegrees,
    easing,
    loop,
    durationFrames: rangeFrames,
    durationSeconds: frameToSeconds(rangeFrames, resolveClipFps(clip)),
    keys,
    keyFrames: keys.map((key) => key.frame),
    closure: {
      closed,
      positionDelta,
      rotationDeltaDegrees,
      focusDelta,
      maxRotationStepDegrees: maxKeyRotationStepDegrees,
      maxFrameStep: maxKeyFrameGap,
    },
    replacement,
  }
}

/**
 * Apply one preset plan-previewed motion as a single atomic replacement of the
 * previewed range. Existing keys inside the range require explicit
 * `confirmReplace: true`; keys outside the range are preserved exactly.
 */
export function applyCameraMotionPreset(
  document: ProjectDocument,
  clipId: string,
  cameraId: string,
  request: CameraMotionPresetRequest,
  options: CameraMotionPresetApplyOptions = {},
): ProjectDocument {
  const plan = planCameraMotionPreset(document, clipId, cameraId, request)
  if (
    plan.replacement.requiresConfirmation
    && options.confirmReplace !== true
  ) {
    throw new Error(
      `Camera preset "${plan.kind}" would replace ${plan.replacement.conflicts.length} existing key(s) at frame(s) ${plan.replacement.conflicts.join(', ')} in replacement range ${plan.range.startFrame}–${plan.range.endFrame}; confirm replacement to continue`,
    )
  }
  return replaceCameraKeysInRange(
    document,
    clipId,
    cameraId,
    plan.range.startFrame,
    plan.range.endFrame,
    plan.keys,
  )
}

/** Session-compatible edit for {@link applyCameraMotionPreset}. */
export function applyCameraMotionPresetEdit(
  clipId: string,
  cameraId: string,
  request: CameraMotionPresetRequest,
  options: CameraMotionPresetApplyOptions = {},
): DocumentEdit {
  return (document) =>
    applyCameraMotionPreset(document, clipId, cameraId, request, options)
}

/* ------------------------------------------------------------------------
 * Cinematic rig adapters (M10, additive)
 *
 * The preset kinds map onto rig profiles declared in `cameraRigs.ts`;
 * the names are re-declared here (rather than imported) so this module
 * stays acyclic while `cameraRigs.ts` imports the planner above.
 * ---------------------------------------------------------------------- */

/** Rig profile kinds reachable from a motion preset. */
export type CameraMotionPresetRigProfile = 'dolly' | 'orbit' | 'crane' | 'rail' | 'handheld'

/**
 * Map a motion preset kind to the rig profile whose primary controls
 * match it: dolly→dolly, orbit→orbit, crane→crane. Truck (lateral
 * travel at fixed heading) is the rail profile's independent-distance
 * case, and drift (periodic bob around a pivot) is handheld's seeded
 * bounded-offset case.
 */
export function cameraMotionPresetRigProfile(
  kind: CameraMotionPresetKind,
): CameraMotionPresetRigProfile {
  switch (kind) {
    case 'dolly':
      return 'dolly'
    case 'truck':
      return 'rail'
    case 'orbit':
      return 'orbit'
    case 'crane':
      return 'crane'
    case 'drift':
      return 'handheld'
  }
}

export interface CameraRigProfilePresetInput {
  readonly rigProfile: string
  readonly startFrame: number
  readonly endFrame: number
  /** Linear distance (dolly/crane) or orbit radius in meters. */
  readonly amplitude: number
  readonly axis?: CameraMotionAxis
  readonly pivot?: Vec3
  readonly sweepDegrees?: number
  readonly easing?: CameraKeyEasing
  readonly loop?: boolean
  readonly maxRotationStepDegrees?: number
  readonly maxFrameStep?: number
}

/**
 * Translate a dolly/orbit/crane rig profile into the equivalent legacy
 * preset request (same saved-camera base pose and lens). Returns null
 * for profiles with no preset equivalent (chase, shoulder, look-at,
 * rail, handheld), which only the rig evaluator can sample. A dolly
 * rig whose travel displacement is purely forward and an orbit rig
 * around a world pivot reproduce their preset endpoints exactly.
 */
export function cameraRigProfileMotionPresetRequest(
  input: CameraRigProfilePresetInput,
): CameraMotionPresetRequest | null {
  const shared = {
    startFrame: input.startFrame,
    endFrame: input.endFrame,
    amplitude: input.amplitude,
    ...(input.axis === undefined ? {} : { axis: input.axis }),
    ...(input.easing === undefined ? {} : { easing: input.easing }),
    ...(input.loop === undefined ? {} : { loop: input.loop }),
    ...(input.maxRotationStepDegrees === undefined
      ? {}
      : { maxRotationStepDegrees: input.maxRotationStepDegrees }),
    ...(input.maxFrameStep === undefined ? {} : { maxFrameStep: input.maxFrameStep }),
  }
  switch (input.rigProfile) {
    case 'dolly':
      return { kind: 'dolly', ...shared }
    case 'crane':
      return { kind: 'crane', ...shared }
    case 'orbit':
      return {
        kind: 'orbit',
        ...shared,
        ...(input.pivot === undefined ? {} : { pivot: { ...input.pivot } }),
        ...(input.sweepDegrees === undefined ? {} : { sweepDegrees: input.sweepDegrees }),
      }
    default:
      return null
  }
}
