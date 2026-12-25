/**
 * Follow presets and editable spline flythroughs (FL8.13).
 *
 * Both planners generate bounded, ordinary world-space `CameraPoseKey` batches
 * for one saved camera over an inclusive frame range, previewing the same
 * replacement conflicts as FL8.12 presets and committing through
 * `replaceCameraKeysInRange` as a single undoable transaction.
 *
 * - Follow samples the existing ride (attachment) and aim binding resolution
 *   at the authored target nodes' posed frames, baking those poses into
 *   ordinary editable keys. Offsets omitted from the request are derived from
 *   the camera's current world pose at the start frame (ride preserves the
 *   eye, aim preserves the target) exactly like FL8.11 binding edits.
 * - Flythrough samples a centripetal Catmull-Rom spline by approximate arc
 *   length, stabilizes camera up across samples, and caps key count, frame
 *   spacing and adjacent key rotation with explicit errors.
 */

import type {
  AnimationClip,
  CameraKeyEasing,
  CameraPoseKey,
} from './animationTypes'
import type {
  CameraBindingRecord,
  CameraBindingSpace,
  NamedCameraRecord,
  ProjectDocument,
  Quaternion,
  Vec3,
} from './document'
import {
  cameraPresetBasePose,
  cameraPresetKeyReplacement,
  cameraQuatAngleDegrees,
  MAX_CAMERA_PRESET_KEYS,
  type CameraMotionPresetClosure,
  type CameraMotionPresetReplacement,
} from './cameraMotionPresets'
import {
  cameraBindingNodeFrame,
  cameraBindingOffsetFromWorld,
  resolveCameraBindingPose,
  resolveSavedCameraBindingPose,
} from './cameraBindings'
import {
  clipPoseOverrides,
  resolveCameraTracks,
  sampleCameraTrack,
} from './animationPose'
import { replaceCameraKeysInRange } from './animationEdits'
import type { DocumentEdit } from './session'
import {
  bakeBezierRouteToCameraKeys,
  bezierRouteSummary,
  type BezierDistanceKey,
  type BezierOrientationMode,
  type BezierPathRecord,
  type BezierPointTransform,
} from './bezierRoutes'
import { frameToSeconds, resolveClipFps } from './clipClock'

/** Bounded key count for one follow or flythrough bake. */
export const MAX_CAMERA_FLYTHROUGH_KEYS = MAX_CAMERA_PRESET_KEYS

/** Bounded authored control-point count for one flythrough path. */
export const MAX_CAMERA_FLYTHROUGH_CONTROL_POINTS = 32

/** Default maximum frame gap between baked keys. */
export const DEFAULT_CAMERA_FLYTHROUGH_MAX_FRAME_STEP = 24

/** Default maximum adjacent key rotation arc in degrees. */
export const DEFAULT_CAMERA_FLYTHROUGH_MAX_ROTATION_STEP_DEGREES = 45

/** Subdivisions per spline segment for the approximate arc-length table. */
export const CAMERA_FLYTHROUGH_ARC_SUBDIVISIONS = 32

/** Default number of samples in a rendered flythrough path preview. */
export const DEFAULT_CAMERA_FLYTHROUGH_PREVIEW_SAMPLES = 64

export interface CameraFlythroughPreview {
  readonly path: readonly Vec3[]
  readonly arcLength: number
  readonly closed: boolean
}

export interface CameraSplineFlythroughRequest {
  /** Control points in world space: 2+ open, 3+ closed (no repeated points). */
  readonly points: readonly Vec3[]
  readonly closed?: boolean
  readonly startFrame: number
  readonly endFrame: number
  /**
   * Optional fixed world aim point. When omitted the camera looks along the
   * path tangent using `focusDistance` (defaults to the saved camera focus).
   */
  readonly target?: Vec3
  readonly focusDistance?: number
  readonly easing?: CameraKeyEasing
  /** Maximum frame gap between generated keys (default 24). */
  readonly maxFrameStep?: number
  /** Maximum adjacent key rotation in degrees (default 45). */
  readonly maxRotationStepDegrees?: number
}

export interface CameraSplineFlythroughPlan {
  readonly cameraId: string
  readonly cameraName: string
  readonly kind: 'flythrough'
  readonly range: { readonly startFrame: number; readonly endFrame: number }
  readonly closed: boolean
  readonly points: readonly Vec3[]
  readonly target?: Vec3
  readonly lookMode: 'target' | 'tangent'
  readonly focusDistance: number
  readonly easing: CameraKeyEasing
  readonly durationFrames: number
  readonly durationSeconds: number
  readonly arcLength: number
  readonly keys: readonly CameraPoseKey[]
  readonly keyFrames: readonly number[]
  readonly previewPath: readonly Vec3[]
  readonly closure: CameraMotionPresetClosure
  readonly replacement: CameraMotionPresetReplacement
}

export interface CameraFollowNodeBindingRequest {
  readonly nodeId: string
  readonly space?: CameraBindingSpace
  /** Explicit offset in the declared space; omitted derives from the camera. */
  readonly offset?: Vec3
}

export interface CameraFollowPresetRequest {
  readonly startFrame: number
  readonly endFrame: number
  /** Ride (attachment) node followed by the camera. */
  readonly attachment: CameraFollowNodeBindingRequest
  /**
   * Optional aim node. When omitted the camera aims at the attachment node
   * origin (explicit zero local offset). When supplied with no offset, the
   * current camera target at the start frame is preserved.
   */
  readonly aim?: CameraFollowNodeBindingRequest
  /** Explicit authored aim twist in degrees, additive to the base roll. */
  readonly rollDegrees?: number
  readonly easing?: CameraKeyEasing
  readonly maxFrameStep?: number
  readonly maxRotationStepDegrees?: number
}

export interface CameraFollowPresetPlan {
  readonly cameraId: string
  readonly cameraName: string
  readonly kind: 'follow'
  readonly range: { readonly startFrame: number; readonly endFrame: number }
  readonly attachmentNodeId: string
  readonly aimNodeId: string
  readonly attachmentSpace: CameraBindingSpace
  readonly aimSpace: CameraBindingSpace
  readonly attachmentOffset: Vec3
  readonly aimOffset: Vec3
  readonly rollDegrees: number
  readonly easing: CameraKeyEasing
  readonly durationFrames: number
  readonly durationSeconds: number
  /** Resolved world aim target at the start frame. */
  readonly target: Vec3
  /** Resolved eye-to-target distance at the start frame. */
  readonly distance: number
  readonly keys: readonly CameraPoseKey[]
  readonly keyFrames: readonly number[]
  readonly closure: CameraMotionPresetClosure
  readonly replacement: CameraMotionPresetReplacement
}

export interface CameraFollowPresetApplyOptions {
  readonly confirmReplace?: boolean
}

export interface CameraSplineFlythroughApplyOptions {
  readonly confirmReplace?: boolean
}

/* ------------------------------------------------------------------------
 * Shared math and validation
 * ---------------------------------------------------------------------- */

function isInteger(value: number): boolean {
  return Number.isSafeInteger(value)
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

function distance(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

function normalize(a: Vec3, label: string): Vec3 {
  const len = length(a)
  if (!(len > 1e-12) || !Number.isFinite(len)) {
    throw new Error(`${label} must be a nonzero finite vector`)
  }
  return { x: a.x / len, y: a.y / len, z: a.z / len }
}

function normalizeQuaternion(rotation: Quaternion): Quaternion {
  const len = Math.hypot(rotation.x, rotation.y, rotation.z, rotation.w)
  if (!(len > 1e-12) || !Number.isFinite(len)) {
    throw new Error('Camera rotation quaternion must be finite and nonzero')
  }
  return {
    x: rotation.x / len,
    y: rotation.y / len,
    z: rotation.z / len,
    w: rotation.w / len,
  }
}

function quatFromBasisXyz(
  xAxis: Vec3,
  yAxis: Vec3,
  zAxis: Vec3,
): Quaternion {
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

function projectedUp(forward: Vec3, hint: Vec3): Vec3 | null {
  const projection = sub(hint, scale(forward, dot(hint, forward)))
  if (length(projection) <= 1e-6) {
    return null
  }
  return normalize(projection, 'Camera up vector')
}

/** Carry the previous up when possible; deterministic pole fallbacks. */
function stabilizeUp(forward: Vec3, previousUp: Vec3 | null): Vec3 {
  const candidates: Vec3[] = []
  if (previousUp !== null) {
    candidates.push(previousUp)
  }
  candidates.push(
    { x: 0, y: 1, z: 0 },
    { x: 0, y: 0, z: -1 },
    { x: 1, y: 0, z: 0 },
  )
  for (const candidate of candidates) {
    const up = projectedUp(forward, candidate)
    if (up !== null) {
      return up
    }
  }
  throw new Error('Cannot stabilize camera up for the requested view direction')
}

function lookRotationFromForward(forward: Vec3, up: Vec3): Quaternion {
  const zAxis = scale(forward, -1)
  const right = normalize(cross(forward, up), 'Camera right axis')
  const yAxis = normalize(cross(zAxis, right), 'Camera up axis')
  return quatFromBasisXyz(right, yAxis, zAxis)
}

function requireUnlockedCamera(record: NamedCameraRecord): void {
  if (record.locked === true) {
    throw new Error(
      `Cannot edit camera animation for locked camera "${record.id}": unlock it first`,
    )
  }
}

function findClip(document: ProjectDocument, clipId: string): AnimationClip {
  const clip = document.clips.find((candidate) => candidate.id === clipId)
  if (clip === undefined) {
    throw new Error(`Cannot find animation clip "${clipId}"`)
  }
  return clip
}

function findUnlockedCamera(
  document: ProjectDocument,
  cameraId: string,
): NamedCameraRecord {
  const camera = (document.cameras ?? []).find(
    (candidate) => candidate.id === cameraId,
  )
  if (camera === undefined) {
    throw new Error(`Cannot preset unknown camera "${cameraId}"`)
  }
  requireUnlockedCamera(camera)
  return camera
}

interface SampledRangeOptions {
  readonly rangeFrames: number
  readonly easing: CameraKeyEasing
  readonly maxRotationStep: number
  readonly maxFrameStep: number
}

function validateRangeAndSampling(
  clip: AnimationClip,
  clipId: string,
  startFrame: number,
  endFrame: number,
  easingInput: CameraKeyEasing | undefined,
  maxFrameStepInput: number | undefined,
  maxRotationStepInput: number | undefined,
  label: string,
): SampledRangeOptions {
  if (!isInteger(startFrame) || startFrame < 0) {
    throw new Error(`${label} startFrame must be a non-negative integer`)
  }
  if (!isInteger(endFrame) || endFrame < 0) {
    throw new Error(`${label} endFrame must be a non-negative integer`)
  }
  if (endFrame < startFrame) {
    throw new Error(
      `${label} range ${startFrame}–${endFrame} must end at or after its start`,
    )
  }
  if (endFrame > clip.endFrame) {
    throw new Error(
      `${label} range ${startFrame}–${endFrame} is outside clip "${clipId}" (ends at ${clip.endFrame})`,
    )
  }
  if (endFrame === startFrame) {
    throw new Error(
      `${label} has too few frames: range ${startFrame}–${endFrame} needs at least one frame step`,
    )
  }
  const easing = easingInput ?? 'linear'
  if (easing !== 'linear' && easing !== 'eased') {
    throw new Error(`${label} easing must be 'linear' or 'eased'`)
  }
  const maxRotationStep =
    maxRotationStepInput ?? DEFAULT_CAMERA_FLYTHROUGH_MAX_ROTATION_STEP_DEGREES
  if (
    !Number.isFinite(maxRotationStep)
    || maxRotationStep <= 0
    || maxRotationStep > 180
  ) {
    throw new Error(
      `${label} maxRotationStepDegrees must be finite with 0 < step <= 180`,
    )
  }
  const maxFrameStep =
    maxFrameStepInput ?? DEFAULT_CAMERA_FLYTHROUGH_MAX_FRAME_STEP
  if (!Number.isFinite(maxFrameStep) || maxFrameStep < 1) {
    throw new Error(`${label} maxFrameStep must be finite and >= 1`)
  }
  return {
    rangeFrames: endFrame - startFrame,
    easing,
    maxRotationStep,
    maxFrameStep,
  }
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
    frames.push(startFrame + Math.round((index * range) / segments))
  }
  frames[0] = startFrame
  frames[segments] = endFrame
  for (let index = 1; index < frames.length; index += 1) {
    if (frames[index] <= frames[index - 1]) {
      throw new Error(
        `Camera keys must use strictly increasing frames; frame ${frames[index]} follows ${frames[index - 1]}`,
      )
    }
  }
  return frames
}

/** Validated candidate interval range shared by both bake planners. */
function candidateIntervalBounds(
  rangeFrames: number,
  maxFrameStep: number,
  label: string,
):
  | { ok: true; minimum: number; maximum: number }
  | { ok: false; error: string } {
  const minimum = Math.max(1, Math.ceil(rangeFrames / maxFrameStep - 1e-12))
  const maximum = Math.min(rangeFrames, MAX_CAMERA_FLYTHROUGH_KEYS - 1)
  if (minimum > rangeFrames) {
    return {
      ok: false,
      error: `${label} has too few frames: ${rangeFrames}-frame range cannot expose ${minimum} required samples`,
    }
  }
  if (minimum > MAX_CAMERA_FLYTHROUGH_KEYS - 1) {
    return {
      ok: false,
      error: `${label} would generate ${minimum + 1} keys (max ${MAX_CAMERA_FLYTHROUGH_KEYS}); shorten the range or increase maxFrameStep`,
    }
  }
  return { ok: true, minimum, maximum }
}

function makeCameraKey(
  frame: number,
  eye: Vec3,
  rotation: Quaternion,
  focus: number,
  lens: {
    readonly fovDegrees?: number
    readonly orthoHeight?: number
    readonly shift?: { readonly x: number; readonly y: number }
  },
  easing: CameraKeyEasing,
): CameraPoseKey {
  return {
    frame,
    eye: { ...eye },
    rotation: normalizeQuaternion(rotation),
    focus,
    ...(lens.fovDegrees === undefined ? {} : { fovDegrees: lens.fovDegrees }),
    ...(lens.orthoHeight === undefined
      ? {}
      : { orthoHeight: lens.orthoHeight }),
    ...(lens.shift === undefined ? {} : { shift: { ...lens.shift } }),
    ...(easing === 'linear' ? {} : { easing }),
  }
}

function maxAdjacentRotation(keys: readonly CameraPoseKey[]): number {
  let maxStep = 0
  for (let index = 1; index < keys.length; index += 1) {
    maxStep = Math.max(
      maxStep,
      cameraQuatAngleDegrees(keys[index - 1].rotation, keys[index].rotation),
    )
  }
  return maxStep
}

function closureFor(keys: readonly CameraPoseKey[]): CameraMotionPresetClosure {
  const first = keys[0]
  const last = keys[keys.length - 1]
  let maxRotationStepDegrees = 0
  let maxFrameStep = 0
  for (let index = 1; index < keys.length; index += 1) {
    maxRotationStepDegrees = Math.max(
      maxRotationStepDegrees,
      cameraQuatAngleDegrees(
        keys[index - 1].rotation,
        keys[index].rotation,
      ),
    )
    maxFrameStep = Math.max(
      maxFrameStep,
      keys[index].frame - keys[index - 1].frame,
    )
  }
  const clampEpsilon = (value: number, epsilon = 1e-12): number =>
    Math.abs(value) < epsilon ? 0 : value
  const positionDelta = clampEpsilon(distance(first.eye, last.eye))
  const rotationDeltaDegrees = clampEpsilon(
    cameraQuatAngleDegrees(first.rotation, last.rotation),
    1e-4,
  )
  const focusDelta = clampEpsilon(Math.abs(first.focus - last.focus))
  return {
    closed:
      positionDelta <= 1e-9
      && rotationDeltaDegrees <= 1e-7
      && focusDelta <= 1e-9,
    positionDelta,
    rotationDeltaDegrees,
    focusDelta,
    maxRotationStepDegrees,
    maxFrameStep,
  }
}

/* ------------------------------------------------------------------------
 * Centripetal Catmull-Rom spline and approximate arc-length sampling
 * ---------------------------------------------------------------------- */

interface SplineSegment {
  readonly p0: Vec3
  readonly p1: Vec3
  readonly p2: Vec3
  readonly p3: Vec3
  readonly t0: number
  readonly t1: number
  readonly t2: number
  readonly t3: number
  /** Cumulative approximate arc lengths at u = k / subdivisions. */
  readonly lengths: readonly number[]
}

function lerpPoint(a: Vec3, b: Vec3, t: number): Vec3 {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    z: a.z + (b.z - a.z) * t,
  }
}

function evaluateBarryGoldman(
  segment: SplineSegment,
  u: number,
): Vec3 {
  const { p0, p1, p2, p3, t0, t1, t2, t3 } = segment
  const t = t1 + (t2 - t1) * u
  const safeLerp = (a: Vec3, b: Vec3, ta: number, tb: number): Vec3 => {
    const span = tb - ta
    if (!(Math.abs(span) > 1e-15)) return a
    return lerpPoint(a, b, (t - ta) / span)
  }
  const a1 = safeLerp(p0, p1, t0, t1)
  const a2 = safeLerp(p1, p2, t1, t2)
  const a3 = safeLerp(p2, p3, t2, t3)
  const b1 = safeLerp(a1, a2, t0, t2)
  const b2 = safeLerp(a2, a3, t1, t3)
  return safeLerp(b1, b2, t1, t2)
}

class CentripetalSpline {
  readonly closed: boolean
  readonly pointCount: number
  readonly segments: readonly SplineSegment[]
  readonly segmentStarts: readonly number[]
  readonly totalLength: number

  constructor(points: readonly Vec3[], closed: boolean) {
    this.closed = closed
    this.pointCount = points.length
    const segments: SplineSegment[] = []
    const segmentStarts: number[] = []
    let total = 0
    const n = points.length
    const segmentCount = closed ? n : n - 1
    for (let index = 0; index < segmentCount; index += 1) {
      let p0: Vec3
      let p1: Vec3
      let p2: Vec3
      let p3: Vec3
      if (closed) {
        p0 = points[(index - 1 + n) % n]
        p1 = points[index % n]
        p2 = points[(index + 1) % n]
        p3 = points[(index + 2) % n]
      } else {
        p1 = points[index]
        p2 = points[index + 1]
        p0 =
          index === 0
            ? { x: 2 * p1.x - p2.x, y: 2 * p1.y - p2.y, z: 2 * p1.z - p2.z }
            : points[index - 1]
        p3 =
          index + 2 >= n
            ? { x: 2 * p2.x - p1.x, y: 2 * p2.y - p1.y, z: 2 * p2.z - p1.z }
            : points[index + 2]
      }
      const d01 = Math.max(distance(p0, p1), 1e-9)
      const d12 = Math.max(distance(p1, p2), 1e-9)
      const d23 = Math.max(distance(p2, p3), 1e-9)
      const t0 = 0
      const t1 = t0 + Math.sqrt(d01)
      const t2 = t1 + Math.sqrt(d12)
      const t3 = t2 + Math.sqrt(d23)
      const base: SplineSegment = {
        p0,
        p1,
        p2,
        p3,
        t0,
        t1,
        t2,
        t3,
        lengths: [],
      }
      const lengths: number[] = [0]
      let previous = p1
      let accumulated = 0
      for (let k = 1; k <= CAMERA_FLYTHROUGH_ARC_SUBDIVISIONS; k += 1) {
        const u = k / CAMERA_FLYTHROUGH_ARC_SUBDIVISIONS
        const current = evaluateBarryGoldman(base, u)
        accumulated += distance(previous, current)
        lengths.push(accumulated)
        previous = current
      }
      segments.push({ ...base, lengths })
      segmentStarts.push(total)
      total += accumulated
    }
    this.segments = segments
    this.segmentStarts = segmentStarts
    this.totalLength = total
  }

  private evaluateSegment(segmentIndex: number, u: number): Vec3 {
    return evaluateBarryGoldman(this.segments[segmentIndex], u)
  }

  private tangentSegment(segmentIndex: number, u: number): Vec3 {
    const h = 1e-4
    const low = Math.max(0, u - h)
    const high = Math.min(1, u + h)
    const a = this.evaluateSegment(segmentIndex, low)
    const b = this.evaluateSegment(segmentIndex, high)
    return normalize(
      scale(sub(b, a), 1 / Math.max(high - low, 1e-9)),
      `Flythrough tangent at segment ${segmentIndex}`,
    )
  }

  /** Point and unit tangent at arc-length progress in [0,1]. */
  sample(progress: number): { point: Vec3; tangent: Vec3 } {
    const clamped = Math.min(Math.max(progress, 0), 1)
    if (clamped <= 0) {
      const point = this.segments[0].p1
      return {
        point: { ...point },
        tangent: this.tangentSegment(0, 0),
      }
    }
    if (clamped >= 1) {
      if (this.closed) {
        return {
          point: { ...this.segments[0].p1 },
          tangent: this.tangentSegment(0, 0),
        }
      }
      const last = this.segments.length - 1
      return {
        point: { ...this.segments[last].p2 },
        tangent: this.tangentSegment(last, 1),
      }
    }
    if (!(this.totalLength > 1e-12)) {
      throw new Error('Flythrough path has zero length')
    }
    const targetDistance = clamped * this.totalLength
    let segmentIndex = 0
    for (let index = 0; index < this.segments.length; index += 1) {
      const start = this.segmentStarts[index]
      const end = start + this.segments[index].lengths[
        this.segments[index].lengths.length - 1
      ]
      if (targetDistance <= end || index === this.segments.length - 1) {
        segmentIndex = index
        break
      }
    }
    const segment = this.segments[segmentIndex]
    const localTarget = targetDistance - this.segmentStarts[segmentIndex]
    let low = 0
    let high = segment.lengths.length - 1
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2)
      if (segment.lengths[middle] <= localTarget) {
        low = middle
      } else {
        high = middle
      }
    }
    const span = segment.lengths[high] - segment.lengths[low]
    const fraction =
      span <= 1e-12 ? 0 : (localTarget - segment.lengths[low]) / span
    const step = 1 / CAMERA_FLYTHROUGH_ARC_SUBDIVISIONS
    const u = Math.min(
      1,
      Math.max(0, (low + Math.min(Math.max(fraction, 0), 1)) * step),
    )
    return {
      point: this.evaluateSegment(segmentIndex, u),
      tangent: this.tangentSegment(segmentIndex, u),
    }
  }

  preview(sampleCount: number): Vec3[] {
    const path: Vec3[] = []
    for (let index = 0; index <= sampleCount; index += 1) {
      path.push({ ...this.sample(index / sampleCount).point })
    }
    return path
  }
}

function validateControlPoints(
  points: readonly Vec3[],
  closed: boolean,
  label: string,
): Vec3[] {
  if (!Array.isArray(points) || points.length > MAX_CAMERA_FLYTHROUGH_CONTROL_POINTS) {
    throw new Error(
      `${label} accepts at most ${MAX_CAMERA_FLYTHROUGH_CONTROL_POINTS} control points; received ${Array.isArray(points) ? points.length : 'non-array'}`,
    )
  }
  const minimum = closed ? 3 : 2
  if (points.length < minimum) {
    throw new Error(
      `${label} needs at least ${minimum} control points for a ${closed ? 'closed' : 'open'} path; received ${points.length}`,
    )
  }
  const result = points.map((point, index) =>
    finiteVec3(point, `${label} control point ${index}`),
  )
  const adjacency = closed ? result.length : result.length - 1
  for (let index = 0; index < adjacency; index += 1) {
    const next = (index + 1) % result.length
    if (distance(result[index], result[next]) <= 1e-9) {
      throw new Error(
        `${label} repeats control point ${next === 0 ? 0 : next} after point ${index}${closed && next === 0 ? ' (closed paths must not repeat the first point at the end)' : ''}; remove duplicate consecutive points`,
      )
    }
  }
  return result
}

/**
 * Sample a centripetal Catmull-Rom path by approximate arc length into an
 * ordered preview polyline (closed paths repeat the first point at the end).
 */
export function sampleCameraFlythroughPath(
  points: readonly Vec3[],
  closed = false,
  sampleCount = DEFAULT_CAMERA_FLYTHROUGH_PREVIEW_SAMPLES,
): CameraFlythroughPreview {
  if (!isInteger(sampleCount) || sampleCount < 2 || sampleCount > 512) {
    throw new Error(
      'Flythrough path preview sample count must be an integer in 2..512',
    )
  }
  const validated = validateControlPoints(points, closed, 'Camera flythrough')
  const spline = new CentripetalSpline(validated, closed)
  return {
    path: spline.preview(sampleCount),
    arcLength: spline.totalLength,
    closed,
  }
}

/* ------------------------------------------------------------------------
 * Flythrough planner
 * ---------------------------------------------------------------------- */

export function planCameraSplineFlythrough(
  document: ProjectDocument,
  clipId: string,
  cameraId: string,
  request: CameraSplineFlythroughRequest,
): CameraSplineFlythroughPlan {
  const clip = findClip(document, clipId)
  const camera = findUnlockedCamera(document, cameraId)
  const closed = request.closed === true
  const sampling = validateRangeAndSampling(
    clip,
    clipId,
    request.startFrame,
    request.endFrame,
    request.easing,
    request.maxFrameStep,
    request.maxRotationStepDegrees,
    'Camera flythrough',
  )
  const points = validateControlPoints(
    request.points,
    closed,
    'Camera flythrough',
  )
  const spline = new CentripetalSpline(points, closed)
  if (!(spline.totalLength > 1e-9) || !Number.isFinite(spline.totalLength)) {
    throw new Error('Camera flythrough path must have finite nonzero length')
  }
  const base = cameraPresetBasePose(camera)
  const target = request.target === undefined
    ? undefined
    : finiteVec3(request.target, 'Camera flythrough target')
  let focusDistance = base.focus
  if (request.focusDistance !== undefined) {
    if (
      !Number.isFinite(request.focusDistance)
      || !(request.focusDistance > 0)
    ) {
      throw new Error(
        'Camera flythrough focusDistance must be finite and greater than zero',
      )
    }
    focusDistance = request.focusDistance
  } else if (target !== undefined) {
    focusDistance = distance(points[0], target)
  }
  const bounds = candidateIntervalBounds(
    sampling.rangeFrames,
    sampling.maxFrameStep,
    'Camera flythrough',
  )
  if (!bounds.ok) {
    throw new Error(bounds.error)
  }
  const lens = {
    ...(base.fovDegrees === undefined ? {} : { fovDegrees: base.fovDegrees }),
    ...(base.orthoHeight === undefined
      ? {}
      : { orthoHeight: base.orthoHeight }),
    ...(base.shift === undefined ? {} : { shift: base.shift }),
  }
  const buildKeys = (intervals: number): CameraPoseKey[] => {
    const frames = sampledFrames(
      request.startFrame,
      request.endFrame,
      intervals,
    )
    const keys: CameraPoseKey[] = []
    let previousUp: Vec3 | null = null
    for (let index = 0; index <= intervals; index += 1) {
      const { point, tangent } = spline.sample(index / intervals)
      let forward: Vec3
      let focus: number
      if (target !== undefined) {
        const offset = sub(target, point)
        const aimDistance = length(offset)
        if (!(aimDistance > 1e-6) || !Number.isFinite(aimDistance)) {
          throw new Error(
            `Camera flythrough aim direction is zero at frame ${frames[index]}: eye and target coincide`,
          )
        }
        forward = normalize(offset, 'Camera flythrough aim direction')
        focus = aimDistance
      } else {
        forward = tangent
        focus = focusDistance
      }
      const up = stabilizeUp(forward, previousUp)
      previousUp = up
      const rotation = lookRotationFromForward(forward, up)
      keys.push(
        makeCameraKey(
          frames[index],
          point,
          rotation,
          focus,
          lens,
          sampling.easing,
        ),
      )
    }
    if (closed && keys.length > 1) {
      keys[keys.length - 1] = {
        ...keys[0],
        frame: request.endFrame,
        eye: { ...keys[0].eye },
        rotation: { ...keys[0].rotation },
        ...(keys[0].shift === undefined ? {} : { shift: { ...keys[0].shift } }),
      }
    }
    return keys
  }
  let chosen: CameraPoseKey[] | null = null
  let lastMaxRotation = 0
  for (
    let intervals = bounds.minimum;
    intervals <= bounds.maximum;
    intervals += 1
  ) {
    const candidate = buildKeys(intervals)
    const maxRotation = maxAdjacentRotation(candidate)
    lastMaxRotation = maxRotation
    if (maxRotation <= sampling.maxRotationStep + 1e-9) {
      chosen = candidate
      break
    }
  }
  if (chosen === null) {
    throw new Error(
      `Camera flythrough cannot sample <=${sampling.maxRotationStep}° arcs over ${sampling.rangeFrames} frame steps (last needed ${lastMaxRotation.toFixed(1)}°, max ${MAX_CAMERA_FLYTHROUGH_KEYS} keys); increase the range or short-arc limit`,
    )
  }
  const keys = chosen
  const closure = closureFor(keys)
  if (closed && !closure.closed) {
    throw new Error(
      'Camera flythrough closed path closure failed: endpoint pose does not match start',
    )
  }
  const replacement = cameraPresetKeyReplacement(
    clip,
    cameraId,
    request.startFrame,
    request.endFrame,
  )
  return {
    cameraId,
    cameraName: camera.name,
    kind: 'flythrough',
    range: { startFrame: request.startFrame, endFrame: request.endFrame },
    closed,
    points: points.map((point) => ({ ...point })),
    ...(target === undefined ? {} : { target: { ...target } }),
    lookMode: target === undefined ? 'tangent' : 'target',
    focusDistance,
    easing: sampling.easing,
    durationFrames: sampling.rangeFrames,
    durationSeconds: frameToSeconds(sampling.rangeFrames, resolveClipFps(clip)),
    arcLength: spline.totalLength,
    keys,
    keyFrames: keys.map((key) => key.frame),
    previewPath: spline.preview(DEFAULT_CAMERA_FLYTHROUGH_PREVIEW_SAMPLES).map(
      (point) => ({ ...point }),
    ),
    closure,
    replacement,
  }
}

export function applyCameraSplineFlythrough(
  document: ProjectDocument,
  clipId: string,
  cameraId: string,
  request: CameraSplineFlythroughRequest,
  options: CameraSplineFlythroughApplyOptions = {},
): ProjectDocument {
  const plan = planCameraSplineFlythrough(
    document,
    clipId,
    cameraId,
    request,
  )
  if (
    plan.replacement.requiresConfirmation
    && options.confirmReplace !== true
  ) {
    throw new Error(
      `Camera flythrough would replace ${plan.replacement.conflicts.length} existing key(s) at frame(s) ${plan.replacement.conflicts.join(', ')} in replacement range ${plan.range.startFrame}–${plan.range.endFrame}; confirm replacement to continue`,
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

export function applyCameraSplineFlythroughEdit(
  clipId: string,
  cameraId: string,
  request: CameraSplineFlythroughRequest,
  options: CameraSplineFlythroughApplyOptions = {},
): DocumentEdit {
  return (document) =>
    applyCameraSplineFlythrough(document, clipId, cameraId, request, options)
}

/* ------------------------------------------------------------------------
 * Follow preset planner (ride + aim bindings baked to ordinary keys)
 * ---------------------------------------------------------------------- */

function referenceCameraPose(
  document: ProjectDocument,
  record: NamedCameraRecord,
  clip: AnimationClip,
  frame: number,
): {
  readonly eye: Vec3
  readonly rotation: Quaternion
  readonly focus: number
  readonly target: Vec3
} {
  const track = resolveCameraTracks(document, clip).find(
    (candidate) => candidate.cameraId === record.id,
  )
  if (track !== undefined) {
    const sampled = sampleCameraTrack(track, record.id, frame)
    return {
      eye: { ...sampled.eye },
      rotation: { ...sampled.rotation },
      focus: sampled.focus,
      target: { ...sampled.target },
    }
  }
  const resolved = resolveSavedCameraBindingPose(document, record, {
    poseOverrides: clipPoseOverrides(document, clip, frame),
    frame,
  })
  return {
    eye: { ...resolved.eye },
    rotation: { ...resolved.rotation },
    focus: resolved.focus,
    target: { ...resolved.target },
  }
}

function requireNodeExists(
  document: ProjectDocument,
  nodeId: string,
  label: string,
): void {
  if (
    nodeId.trim().length === 0
    || (!document.parts.some((part) => part.id === nodeId)
      && !document.groups.some((group) => group.id === nodeId))
  ) {
    throw new Error(`${label} references unknown node "${nodeId}"`)
  }
}

export function planCameraFollowPreset(
  document: ProjectDocument,
  clipId: string,
  cameraId: string,
  request: CameraFollowPresetRequest,
): CameraFollowPresetPlan {
  const clip = findClip(document, clipId)
  const camera = findUnlockedCamera(document, cameraId)
  if (camera.binding !== undefined) {
    throw new Error(
      `Camera "${cameraId}" already has a ride/aim binding; detach it before baking follow keys`,
    )
  }
  const sampling = validateRangeAndSampling(
    clip,
    clipId,
    request.startFrame,
    request.endFrame,
    request.easing,
    request.maxFrameStep,
    request.maxRotationStepDegrees,
    'Camera follow preset',
  )
  if (request.attachment === undefined) {
    throw new Error('Camera follow preset needs an attachment (ride) node')
  }
  requireNodeExists(
    document,
    request.attachment.nodeId,
    'Camera follow attachment',
  )
  const attachmentSpace = request.attachment.space ?? 'local'
  if (attachmentSpace !== 'local' && attachmentSpace !== 'world') {
    throw new Error('Camera follow attachment space must be local or world')
  }
  const aimProvided = request.aim !== undefined
  const aimNodeId = aimProvided
    ? request.aim!.nodeId
    : request.attachment.nodeId
  if (aimProvided) {
    requireNodeExists(document, aimNodeId, 'Camera follow aim')
  }
  const aimSpace = aimProvided
    ? (request.aim!.space ?? 'local')
    : 'local'
  if (aimSpace !== 'local' && aimSpace !== 'world') {
    throw new Error('Camera follow aim space must be local or world')
  }
  let rollDegrees = 0
  if (request.rollDegrees !== undefined) {
    if (!Number.isFinite(request.rollDegrees)) {
      throw new Error('Camera follow rollDegrees must be finite')
    }
    rollDegrees = request.rollDegrees
  }
  const reference = referenceCameraPose(
    document,
    camera,
    clip,
    request.startFrame,
  )
  const referenceOverrides = clipPoseOverrides(
    document,
    clip,
    request.startFrame,
  )
  const attachmentFrame = cameraBindingNodeFrame(
    document,
    request.attachment.nodeId,
    cameraId,
    'attachment',
    { poseOverrides: referenceOverrides, frame: request.startFrame },
  )
  const attachmentOffset = request.attachment.offset === undefined
    ? cameraBindingOffsetFromWorld(
        attachmentFrame,
        reference.eye,
        attachmentSpace,
        `Camera "${cameraId}" attachment offset`,
      )
    : finiteVec3(
        request.attachment.offset,
        `Camera "${cameraId}" attachment offset`,
      )
  let aimOffset: Vec3
  if (aimProvided) {
    const aimFrame = cameraBindingNodeFrame(
      document,
      aimNodeId,
      cameraId,
      'aim',
      { poseOverrides: referenceOverrides, frame: request.startFrame },
    )
    aimOffset = request.aim!.offset === undefined
      ? cameraBindingOffsetFromWorld(
          aimFrame,
          reference.target,
          aimSpace,
          `Camera "${cameraId}" aim offset`,
        )
      : finiteVec3(
          request.aim!.offset,
          `Camera "${cameraId}" aim offset`,
        )
  } else {
    aimOffset = { x: 0, y: 0, z: 0 }
  }
  const binding: CameraBindingRecord = {
    attachment: {
      nodeId: request.attachment.nodeId,
      offset: { ...attachmentOffset },
      space: attachmentSpace,
    },
    aim: {
      nodeId: aimNodeId,
      offset: { ...aimOffset },
      space: aimSpace,
    },
    ...(rollDegrees === 0 ? {} : { rollDegrees }),
  }
  const boundRecord: NamedCameraRecord = { ...camera, binding }
  const rawPose = {
    eye: { ...reference.eye },
    rotation: { ...reference.rotation },
    focus: reference.focus,
  }
  const resolveAt = (frame: number) => {
    const poseOverrides = clipPoseOverrides(document, clip, frame)
    return resolveCameraBindingPose(document, boundRecord, rawPose, {
      cameraId,
      keyed: false,
      poseOverrides,
      frame,
    })
  }
  const bounds = candidateIntervalBounds(
    sampling.rangeFrames,
    sampling.maxFrameStep,
    'Camera follow preset',
  )
  if (!bounds.ok) {
    throw new Error(bounds.error)
  }
  const base = cameraPresetBasePose(camera)
  const lens = {
    ...(base.fovDegrees === undefined ? {} : { fovDegrees: base.fovDegrees }),
    ...(base.orthoHeight === undefined
      ? {}
      : { orthoHeight: base.orthoHeight }),
    ...(base.shift === undefined ? {} : { shift: base.shift }),
  }
  const buildKeys = (intervals: number): CameraPoseKey[] => {
    const frames = sampledFrames(
      request.startFrame,
      request.endFrame,
      intervals,
    )
    return frames.map((frame) => {
      const resolved = resolveAt(frame)
      return makeCameraKey(
        frame,
        resolved.eye,
        resolved.rotation,
        resolved.focus,
        lens,
        sampling.easing,
      )
    })
  }
  let chosen: CameraPoseKey[] | null = null
  let lastMaxRotation = 0
  for (
    let intervals = bounds.minimum;
    intervals <= bounds.maximum;
    intervals += 1
  ) {
    const candidate = buildKeys(intervals)
    const maxRotation = maxAdjacentRotation(candidate)
    lastMaxRotation = maxRotation
    if (maxRotation <= sampling.maxRotationStep + 1e-9) {
      chosen = candidate
      break
    }
  }
  if (chosen === null) {
    throw new Error(
      `Camera follow preset cannot sample <=${sampling.maxRotationStep}° arcs over ${sampling.rangeFrames} frame steps (last needed ${lastMaxRotation.toFixed(1)}°, max ${MAX_CAMERA_FLYTHROUGH_KEYS} keys); increase the range or short-arc limit`,
    )
  }
  const keys = chosen
  const startResolved = resolveAt(request.startFrame)
  const closure = closureFor(keys)
  const replacement = cameraPresetKeyReplacement(
    clip,
    cameraId,
    request.startFrame,
    request.endFrame,
  )
  return {
    cameraId,
    cameraName: camera.name,
    kind: 'follow',
    range: { startFrame: request.startFrame, endFrame: request.endFrame },
    attachmentNodeId: request.attachment.nodeId,
    aimNodeId,
    attachmentSpace,
    aimSpace,
    attachmentOffset: { ...attachmentOffset },
    aimOffset: { ...aimOffset },
    rollDegrees,
    easing: sampling.easing,
    durationFrames: sampling.rangeFrames,
    durationSeconds: frameToSeconds(sampling.rangeFrames, resolveClipFps(clip)),
    target: { ...startResolved.target },
    distance: startResolved.focus,
    keys,
    keyFrames: keys.map((key) => key.frame),
    closure,
    replacement,
  }
}

export function applyCameraFollowPreset(
  document: ProjectDocument,
  clipId: string,
  cameraId: string,
  request: CameraFollowPresetRequest,
  options: CameraFollowPresetApplyOptions = {},
): ProjectDocument {
  const plan = planCameraFollowPreset(document, clipId, cameraId, request)
  if (
    plan.replacement.requiresConfirmation
    && options.confirmReplace !== true
  ) {
    throw new Error(
      `Camera follow preset would replace ${plan.replacement.conflicts.length} existing key(s) at frame(s) ${plan.replacement.conflicts.join(', ')} in replacement range ${plan.range.startFrame}–${plan.range.endFrame}; confirm replacement to continue`,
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

export function applyCameraFollowPresetEdit(
  clipId: string,
  cameraId: string,
  request: CameraFollowPresetRequest,
  options: CameraFollowPresetApplyOptions = {},
): DocumentEdit {
  return (document) =>
    applyCameraFollowPreset(document, clipId, cameraId, request, options)
}

/* ------------------------------------------------------------------------
 * Bezier route flythrough planner (M08 additive adapter)
 *
 * Plans ordinary world-space `CameraPoseKey` batches by baking a reusable
 * Bezier route record (`bezierRoutes.ts`) through its distance-over-time
 * curve. This reuses the flythrough planner's document checks, lens
 * handling, replacement preview and single-transaction commit, while the
 * route sampling itself (adaptive arc length, parallel-transport frames,
 * eased/stopped/reversed travel) lives in the shared route evaluator.
 * Frame/second conversion uses the clip's authored rate via `clipClock`.
 * ---------------------------------------------------------------------- */

export interface CameraBezierFlythroughRequest {
  /** Reusable Bezier route geometry (path space separate from timing). */
  readonly route: BezierPathRecord
  /** Optional distance curve override; defaults to the route's own curve. */
  readonly distanceCurve?: readonly BezierDistanceKey[]
  readonly startFrame: number
  readonly endFrame: number
  /** Optional fixed world aim point; omitted looks along the path tangent. */
  readonly target?: Vec3
  readonly focusDistance?: number
  readonly easing?: CameraKeyEasing
  /** Maximum frame gap between generated keys (default 24). */
  readonly maxFrameStep?: number
  /** Maximum adjacent key rotation in degrees (default 45). */
  readonly maxRotationStepDegrees?: number
  /** Max positional chord deviation for the adaptive bake (meters). */
  readonly toleranceMeters?: number
  /** Key budget (default and maximum: {@link MAX_CAMERA_FLYTHROUGH_KEYS}). */
  readonly maxKeys?: number
  readonly orientation?: BezierOrientationMode
  /** Parent/world conversion applied before measuring arc length. */
  readonly transformPoint?: BezierPointTransform
}

export interface CameraBezierFlythroughPlan {
  readonly cameraId: string
  readonly cameraName: string
  readonly kind: 'bezier-flythrough'
  readonly range: { readonly startFrame: number; readonly endFrame: number }
  readonly routeId: string
  readonly closed: boolean
  readonly target?: Vec3
  readonly lookMode: 'target' | 'tangent'
  readonly focusDistance: number
  readonly easing: CameraKeyEasing
  readonly durationFrames: number
  readonly durationSeconds: number
  readonly fps: number
  readonly arcLength: number
  readonly maxDeviationMeters: number
  readonly keys: readonly CameraPoseKey[]
  readonly keyFrames: readonly number[]
  readonly closure: CameraMotionPresetClosure
  readonly replacement: CameraMotionPresetReplacement
}

export interface CameraBezierFlythroughApplyOptions {
  readonly confirmReplace?: boolean
}

export function planCameraBezierFlythrough(
  document: ProjectDocument,
  clipId: string,
  cameraId: string,
  request: CameraBezierFlythroughRequest,
): CameraBezierFlythroughPlan {
  const clip = findClip(document, clipId)
  const camera = findUnlockedCamera(document, cameraId)
  const sampling = validateRangeAndSampling(
    clip,
    clipId,
    request.startFrame,
    request.endFrame,
    request.easing,
    request.maxFrameStep,
    request.maxRotationStepDegrees,
    'Camera bezier flythrough',
  )
  if (
    request.maxKeys !== undefined
    && request.maxKeys > MAX_CAMERA_FLYTHROUGH_KEYS
  ) {
    throw new Error(
      `Camera bezier flythrough maxKeys must be at most ${MAX_CAMERA_FLYTHROUGH_KEYS}; received ${request.maxKeys}`,
    )
  }
  const fps = resolveClipFps(clip)
  const base = cameraPresetBasePose(camera)
  const lens = {
    ...(base.fovDegrees === undefined ? {} : { fovDegrees: base.fovDegrees }),
    ...(base.orthoHeight === undefined
      ? {}
      : { orthoHeight: base.orthoHeight }),
    ...(base.shift === undefined ? {} : { shift: base.shift }),
  }
  const target = request.target === undefined
    ? undefined
    : finiteVec3(request.target, 'Camera bezier flythrough target')
  const focusDistance = request.focusDistance ?? base.focus
  if (!Number.isFinite(focusDistance) || !(focusDistance > 0)) {
    throw new Error(
      'Camera bezier flythrough focusDistance must be finite and greater than zero',
    )
  }
  const baked = bakeBezierRouteToCameraKeys({
    route: request.route,
    ...(request.distanceCurve === undefined
      ? {}
      : { distanceCurve: request.distanceCurve }),
    startFrame: request.startFrame,
    endFrame: request.endFrame,
    fps,
    lens,
    focusDistance,
    ...(target === undefined ? {} : { target }),
    easing: sampling.easing,
    maxFrameStep: sampling.maxFrameStep,
    maxRotationStepDegrees: sampling.maxRotationStep,
    ...(request.toleranceMeters === undefined
      ? {}
      : { toleranceMeters: request.toleranceMeters }),
    maxKeys: request.maxKeys ?? MAX_CAMERA_FLYTHROUGH_KEYS,
    ...(request.orientation === undefined
      ? {}
      : { orientation: request.orientation }),
    ...(request.transformPoint === undefined
      ? {}
      : { transformPoint: request.transformPoint }),
  })
  const keys = baked.keys
  const closure = closureFor(keys)
  const effectiveCurve = request.distanceCurve ?? request.route.distanceCurve
  const traversesFullLoop =
    request.route.closed
    && (effectiveCurve === undefined
      || Math.abs(
        effectiveCurve[effectiveCurve.length - 1].distanceMeters
          - baked.arcLength,
      ) <= 1e-6)
  if (traversesFullLoop && !closure.closed) {
    throw new Error(
      'Camera bezier flythrough closed route closure failed: endpoint pose does not match start',
    )
  }
  const replacement = cameraPresetKeyReplacement(
    clip,
    cameraId,
    request.startFrame,
    request.endFrame,
  )
  return {
    cameraId,
    cameraName: camera.name,
    kind: 'bezier-flythrough',
    range: { startFrame: request.startFrame, endFrame: request.endFrame },
    routeId: request.route.id,
    closed: request.route.closed,
    ...(target === undefined ? {} : { target: { ...target } }),
    lookMode: target === undefined ? 'tangent' : 'target',
    focusDistance: target === undefined ? focusDistance : keys[0].focus,
    easing: sampling.easing,
    durationFrames: sampling.rangeFrames,
    durationSeconds: baked.durationSeconds,
    fps,
    arcLength: baked.arcLength,
    maxDeviationMeters: baked.maxDeviationMeters,
    keys,
    keyFrames: keys.map((key) => key.frame),
    closure,
    replacement,
  }
}

export function applyCameraBezierFlythrough(
  document: ProjectDocument,
  clipId: string,
  cameraId: string,
  request: CameraBezierFlythroughRequest,
  options: CameraBezierFlythroughApplyOptions = {},
): ProjectDocument {
  const plan = planCameraBezierFlythrough(document, clipId, cameraId, request)
  if (
    plan.replacement.requiresConfirmation
    && options.confirmReplace !== true
  ) {
    throw new Error(
      `Camera bezier flythrough would replace ${plan.replacement.conflicts.length} existing key(s) at frame(s) ${plan.replacement.conflicts.join(', ')} in replacement range ${plan.range.startFrame}–${plan.range.endFrame}; confirm replacement to continue`,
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

export function applyCameraBezierFlythroughEdit(
  clipId: string,
  cameraId: string,
  request: CameraBezierFlythroughRequest,
  options: CameraBezierFlythroughApplyOptions = {},
): DocumentEdit {
  return (document) =>
    applyCameraBezierFlythrough(document, clipId, cameraId, request, options)
}

/** Bounded summary re-export for route readback near the flythrough planner. */
export function cameraBezierFlythroughRouteSummary(
  route: BezierPathRecord,
): ReturnType<typeof bezierRouteSummary> {
  return bezierRouteSummary(route)
}
