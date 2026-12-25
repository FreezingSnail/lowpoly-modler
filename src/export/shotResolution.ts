/**
 * Shared shot camera resolution.
 *
 * One place resolves an explicit world-space camera pose (the live viewport
 * or a saved named camera) and the fixed projection options used by the
 * turntable / single-frame renderer. Both the GIF capture and native fixed
 * renders consume the same lens defaults, normalized basis, clip validation
 * and matrix construction, so matched aspect produces matching landmarks.
 */

import * as THREE from 'three'
import type {
  CameraFramingShift,
  NamedCameraRecord,
  ProjectDocument,
  Vec3,
} from '../editor/document'
import { namedCameras } from '../editor/document'
import {
  documentClipCameraOptions,
  sampleSavedCamera,
  type SampledClipCamera,
} from '../editor/animationPose'
import { sampleClipCameraWithRigs } from '../editor/cameraRigs'
import type { CameraRigRecord } from '../editor/cameraRigs'
import type { BezierPathRecord } from '../editor/bezierRoutes'
import type {
  DampedCheckpoint,
  PathConstraintRecord,
} from '../editor/pathConstraints'

/**
 * Trailing rig/constraint options for shot camera resolution (1.17
 * repair R2). Omitted options derive from the document collections via
 * `documentClipCameraOptions`, so every caller samples rigs identically
 * to the live evaluator; explicit values win.
 */
export interface ShotCameraRigOptions {
  readonly rigs?: readonly CameraRigRecord[]
  readonly routes?: readonly BezierPathRecord[]
  readonly pathConstraints?: readonly PathConstraintRecord[]
  readonly revision?: string
  readonly checkpoints?: readonly DampedCheckpoint[]
}
import {
  encodeBoundCameraKey,
} from '../editor/cameraBindingEdits'
import {
  cameraProjectionFor,
  type AnimationClip,
  type CameraCut,
  type CameraKeyEasing,
  type CameraPoseKey,
} from '../editor/animationTypes'

/** Vertical FOV used when a perspective fixed pose omits fovDegrees. */
export const DEFAULT_FIXED_CAMERA_FOV_DEGREES = 45

export type ShotCameraProjection = 'perspective' | 'orthographic'

export interface ShotQuaternion {
  readonly x: number
  readonly y: number
  readonly z: number
  readonly w: number
}

/**
 * One explicit world-space camera pose. `quaternion` is optional; frozen
 * viewport snapshots capture the exact rendered orientation so axial views
 * round-trip without a look-at singularity. Named cameras derive their basis
 * from position, target and up.
 */
export interface ShotCameraPose {
  readonly position: Vec3
  readonly target: Vec3
  readonly up?: Vec3
  readonly quaternion?: ShotQuaternion
  readonly projection: ShotCameraProjection
  /** Active perspective vertical FOV in degrees. */
  readonly fovDegrees?: number
  /** Active orthographic frustum height in world units. */
  readonly orthoHeight?: number
  /** Frozen clip planes; omitted planes derive from posed bounds. */
  readonly near?: number
  readonly far?: number
  /**
   * Normalized framing shift in full frame widths/heights (FL8.4): positive
   * x moves the subject right, positive y moves it up. Omitted is unshifted.
   */
  readonly shift?: CameraFramingShift
  /** Viewport aspect captured with the pose (informational). */
  readonly aspect?: number
}

/** Explicit or legacy shot framing source selected for an export. */
export type ShotSource =
  | { readonly kind: 'fit' }
  | { readonly kind: 'viewport'; readonly pose: ShotCameraPose }
  | {
      readonly kind: 'camera'
      readonly cameraId: string
      /**
       * Evaluate the clip's camera track for this camera per frame (FL8.10).
       * Omitted or false keeps the static saved record pose.
       */
      readonly animated?: boolean
    }
  | {
      /**
       * Hard-cut sequence (FL8.19): pick the clip's last camera cut at or
       * before the source frame, then resolve that saved camera (its animated
       * lane and bindings when present). Requires a clip with cuts.
       */
      readonly kind: 'sequence'
    }

/** Stable request/settings identity for one shot source. */
export function shotSourceKey(source: ShotSource | undefined): string {
  if (source === undefined || source.kind === 'fit') {
    return 'fit'
  }
  if (source.kind === 'viewport') {
    return 'viewport'
  }
  if (source.kind === 'sequence') {
    return 'sequence'
  }
  return source.animated === true
    ? `camera:${source.cameraId}:animated`
    : `camera:${source.cameraId}`
}

/**
 * Validate a clip's optional camera cut lane against the saved cameras and
 * return cloned cuts. Omitted or empty lists are valid legacy data; any
 * nonempty list must start at frame zero, keep strictly ascending integer
 * frames inside [0, endFrame] and reference existing saved camera ids.
 */
export function validateClipCameraCuts(
  document: ProjectDocument,
  clip: AnimationClip,
): CameraCut[] {
  const cuts = clip.cameraCuts ?? []
  if (cuts.length === 0) {
    return []
  }
  const cameraIds = new Set(
    namedCameras(document).map((camera) => camera.id),
  )
  let previousFrame: number | null = null
  return cuts.map((cut, index) => {
    if (
      typeof cut !== 'object'
      || cut === null
      || !Number.isSafeInteger(cut.frame)
      || cut.frame < 0
    ) {
      throw new Error(
        `Camera cut ${index} in clip "${clip.id}" must use a non-negative integer frame.`,
      )
    }
    if (cut.frame > clip.endFrame) {
      throw new Error(
        `Camera cut frame ${cut.frame} is outside clip "${clip.id}" ending at ${clip.endFrame}.`,
      )
    }
    if (typeof cut.cameraId !== 'string' || cut.cameraId.trim().length === 0) {
      throw new Error(
        `Camera cut at frame ${cut.frame} in clip "${clip.id}" needs a non-empty camera id.`,
      )
    }
    if (!cameraIds.has(cut.cameraId)) {
      throw new Error(
        `Camera cut at frame ${cut.frame} in clip "${clip.id}" references unknown camera "${cut.cameraId}".`,
      )
    }
    if (index === 0 && cut.frame !== 0) {
      throw new Error(
        `Camera cuts in clip "${clip.id}" must start with a cut at frame 0.`,
      )
    }
    if (previousFrame !== null) {
      if (cut.frame === previousFrame) {
        throw new Error(
          `Camera cuts in clip "${clip.id}" repeat frame ${cut.frame}.`,
        )
      }
      if (cut.frame < previousFrame) {
        throw new Error(
          `Camera cuts in clip "${clip.id}" must be in ascending frame order.`,
        )
      }
    }
    previousFrame = cut.frame
    return { frame: cut.frame, cameraId: cut.cameraId }
  })
}

/**
 * Select the last camera cut at or before `frame` from a validated list.
 * Throws for an empty list, an invalid frame or a frame before the first cut.
 */
export function cameraCutAtFrame(
  clip: AnimationClip,
  cuts: readonly CameraCut[],
  frame: number,
): CameraCut {
  if (!Number.isFinite(frame) || frame < 0) {
    throw new Error(
      `Sequence camera frame must be a finite non-negative number; received ${String(frame)}.`,
    )
  }
  if (cuts.length === 0) {
    throw new Error(
      `Clip "${clip.id}" has no camera cuts for sequence playback.`,
    )
  }
  let selected: CameraCut | null = null
  for (const cut of cuts) {
    if (cut.frame <= frame) {
      selected = cut
    } else {
      break
    }
  }
  if (selected === null) {
    throw new Error(
      `Sequence camera has no cut at or before frame ${frame} in clip "${clip.id}".`,
    )
  }
  return selected
}

/** Resolved world-space camera with exact matrices and clip planes. */
export interface ResolvedShotCamera {
  readonly kind: 'viewport' | 'camera'
  readonly cameraId?: string
  readonly projection: ShotCameraProjection
  /** Perspective vertical FOV, or null for an orthographic shot. */
  readonly fovDegrees: number | null
  /** Orthographic frustum height, or null for a perspective shot. */
  readonly orthoHeight: number | null
  readonly position: Vec3
  readonly target: Vec3
  readonly up: Vec3
  readonly aspect: number
  readonly near: number
  readonly far: number
  /** Column-major world-to-view matrix actually used. */
  readonly viewMatrix: readonly number[]
  /** Column-major projection matrix actually used. */
  readonly projectionMatrix: readonly number[]
  readonly camera: THREE.PerspectiveCamera | THREE.OrthographicCamera
}

export interface ShotCameraResolutionContext {
  readonly document: ProjectDocument
  /** Output gate width/height; aspect is width / height. */
  readonly width: number
  readonly height: number
  /**
   * Bounds used to derive automatic clip planes for a named camera. Callers
   * pass the same rest/scene bounds the native fixed renderer uses.
   */
  readonly clipBounds?: THREE.Box3 | null
  /** Clip whose camera lane is sampled for an animated camera source. */
  readonly clip?: AnimationClip
  /** Source frame sampled for an animated camera source (finite). */
  readonly frame?: number
  /** Rig/route/constraint options for animated sources (R2); document-derived when omitted. */
  readonly cameraRigOptions?: ShotCameraRigOptions
}

/**
 * Build one full camera pose key from a saved camera record (FL8.10).
 * Orientation is captured from the record's target/up basis as a unit
 * quaternion, `focus` is the eye-to-target distance, and the projection's
 * active lens alone is stored. The record itself is never mutated.
 */
export function cameraPoseKeyFromRecord(
  record: NamedCameraRecord,
  frame: number,
  options: {
    readonly hold?: number
    readonly easing?: CameraKeyEasing
    /** Document needed to encode a node-bound record at the current frame. */
    readonly document?: ProjectDocument
    /** Active clip supplying posed node matrices for a bound record. */
    readonly clip?: AnimationClip
  } = {},
): CameraPoseKey {
  if (!Number.isSafeInteger(frame) || frame < 0) {
    throw new RangeError(
      `Camera key frame must be a non-negative integer; received ${frame}.`,
    )
  }
  const eye = finiteVec3(record.position, 'Saved camera position')
  const target = finiteVec3(record.target, 'Saved camera target')
  const forward = target.clone().sub(eye)
  const focus = forward.length()
  if (!(focus > 1e-12) || !Number.isFinite(focus)) {
    throw new RangeError('Saved camera target must differ from its position.')
  }
  const projection = cameraProjectionFor(record)
  const up = record.up === undefined
    ? new THREE.Vector3(0, 1, 0)
    : finiteVec3(record.up, 'Saved camera up')
  if (!(up.length() > 1e-12)) {
    throw new RangeError('Saved camera up must be nonzero.')
  }
  up.normalize()
  const parallel = new THREE.Vector3().crossVectors(
    forward.clone().divideScalar(focus),
    up,
  )
  if (parallel.length() <= 1e-9) {
    throw new RangeError(
      'Saved camera up must not be parallel to the view direction.',
    )
  }
  const lookMatrix = new THREE.Matrix4().lookAt(eye, target, up)
  const rotation = new THREE.Quaternion().setFromRotationMatrix(lookMatrix)
  const lens =
    projection === 'perspective'
      ? {
          fovDegrees:
            record.fovDegrees ?? DEFAULT_FIXED_CAMERA_FOV_DEGREES,
        }
      : record.orthoHeight === undefined
        ? null
        : { orthoHeight: record.orthoHeight }
  if (lens === null) {
    throw new RangeError(
      `Saved orthographic camera "${record.id}" needs an orthoHeight to key.`,
    )
  }
  if (projection === 'perspective') {
    const fov = lens.fovDegrees as number
    if (!Number.isFinite(fov) || fov <= 0 || fov >= 180) {
      throw new RangeError(
        `Saved camera "${record.id}" fovDegrees must be > 0 and < 180.`,
      )
    }
  } else {
    const height = lens.orthoHeight as number
    if (!Number.isFinite(height) || height <= 0) {
      throw new RangeError(
        `Saved camera "${record.id}" orthoHeight must be finite and positive.`,
      )
    }
  }
  if (options.hold !== undefined && (!Number.isFinite(options.hold) || options.hold < 0)) {
    throw new RangeError('Camera key hold must be finite and non-negative.')
  }
  const key: CameraPoseKey = {
    frame,
    eye: { x: eye.x, y: eye.y, z: eye.z },
    rotation: { x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w },
    focus,
    ...lens,
    ...(record.shift === undefined
      ? {}
      : { shift: { x: record.shift.x, y: record.shift.y } }),
    ...(options.hold === undefined ? {} : { hold: options.hold }),
    ...(options.easing === undefined ? {} : { easing: options.easing }),
  }
  if (record.binding === undefined) return key
  if (options.document === undefined) {
    throw new RangeError(
      `Camera "${record.id}" is node-bound: supply its document to convert a key.`,
    )
  }
  const worldPose = record.binding.attachment === undefined
    && record.binding.aim === undefined
    ? null
    : sampleSavedCamera(options.document, record, {
        ...(options.clip === undefined ? {} : { clip: options.clip }),
        frame,
      })
  if (worldPose === null) return key
  const boundKey: CameraPoseKey = {
    ...key,
    eye: { ...worldPose.eye },
    rotation: { ...worldPose.rotation },
    focus: worldPose.focus,
  }
  return encodeBoundCameraKey(options.document, record, boundKey, options.clip)
}

/** Convert a sampled clip camera into the shared explicit pose shape. */
export function shotCameraPoseFromSample(
  record: NamedCameraRecord,
  sample: SampledClipCamera,
): ShotCameraPose {
  const projection = cameraProjectionFor(record)
  return {
    position: { ...sample.eye },
    target: { ...sample.target },
    up: { ...sample.up },
    projection,
    ...(projection === 'perspective'
      ? {
          fovDegrees:
            sample.fovDegrees ?? DEFAULT_FIXED_CAMERA_FOV_DEGREES,
        }
      : sample.orthoHeight === null
        ? record.orthoHeight === undefined
          ? {}
          : { orthoHeight: record.orthoHeight }
        : { orthoHeight: sample.orthoHeight }),
    shift: { x: sample.shift.x, y: sample.shift.y },
    ...(record.near === undefined ? {} : { near: record.near }),
    ...(record.far === undefined ? {} : { far: record.far }),
  }
}

/**
 * Fraction of the eye-to-target (aim) distance used as the near-plane cap
 * when a camera is inside the coarse framed bounds (F-I3-2 / 3.30).
 * Matches the viewport's aim-distance-anchored near model so subject-relative
 * rig cameras keep their target inside the depth range.
 */
export const SUBJECT_RELATIVE_NEAR_DISTANCE_FRACTION = 0.01

/**
 * Safe clip range derived from scene depth (R04, repaired in 3.30):
 * corner depths of `fitBounds` along the view direction give `far` = twice
 * the farthest corner, while `near` = half the closest in-front corner for
 * legacy outside-bounds cameras. When the bounds straddle the camera (some
 * corners behind it), that closest *box corner* can lie far beyond a
 * subject-relative aim point, so `near` is additionally capped to a small
 * fraction of the eye-to-target distance (1%, floored at 1 mm). `far` still
 * covers the full in-front scene bounds. Throws `RangeError` when no corner
 * is in front.
 */
export function deriveSceneClipRange(
  position: Vec3,
  target: Vec3,
  fitBounds: THREE.Box3,
): { near: number; far: number; distance: number } {
  const from = new THREE.Vector3(position.x, position.y, position.z)
  const viewDirection = new THREE.Vector3(target.x, target.y, target.z).sub(from)
  const distance = viewDirection.length()
  if (!(distance > 1e-12) || !Number.isFinite(distance)) {
    throw new RangeError('Camera target must differ from its position.')
  }
  viewDirection.divideScalar(distance)
  const depths: number[] = []
  let straddles = false
  for (const x of [fitBounds.min.x, fitBounds.max.x]) {
    for (const y of [fitBounds.min.y, fitBounds.max.y]) {
      for (const z of [fitBounds.min.z, fitBounds.max.z]) {
        const depth = new THREE.Vector3(x, y, z).sub(from).dot(viewDirection)
        if (depth > 0) {
          depths.push(depth)
        } else {
          straddles = true
        }
      }
    }
  }
  if (depths.length === 0) {
    throw new RangeError(
      'Camera does not face the scene bounds: no corner is in front of it.',
    )
  }
  const boundsNear = Math.min(...depths) / 2
  const near = straddles
    ? Math.min(
        boundsNear,
        Math.max(1e-3, distance * SUBJECT_RELATIVE_NEAR_DISTANCE_FRACTION),
      )
    : boundsNear
  return {
    near,
    far: Math.max(...depths) * 2,
    distance,
  }
}

function finiteVec3(value: Vec3, label: string): THREE.Vector3 {
  if (
    !Number.isFinite(value.x)
    || !Number.isFinite(value.y)
    || !Number.isFinite(value.z)
  ) {
    throw new RangeError(`${label} must have finite components.`)
  }
  return new THREE.Vector3(value.x, value.y, value.z)
}

function finiteCameraVec3(value: Vec3, field: string): THREE.Vector3 {
  if (
    !Number.isFinite(value.x)
    || !Number.isFinite(value.y)
    || !Number.isFinite(value.z)
  ) {
    throw new RangeError(
      `Turntable perspective camera ${field} must have finite components.`,
    )
  }
  return new THREE.Vector3(value.x, value.y, value.z)
}

/**
 * Validate a supplied perspective camera and resolve a safe clip range.
 * Defaults derive from the fit bounds: every corner in front of the camera
 * lies between `near` (half the closest corner depth) and `far` (twice
 * the farthest), so a supplied pose cannot clip the framed scene by
 * default. Throws `RangeError` before any renderer allocation.
 */
export interface TurntablePerspectiveCameraOptions {
  /** Vertical field of view in degrees; finite, `0 < fov < 180`. */
  readonly fovDegrees: number
  /** Width/height ratio; defaults to `cellWidth / cellHeight`. */
  readonly aspect?: number
  /** Camera position in world space (finite components). */
  readonly position: Vec3
  /** World point the camera looks at; must differ from `position`. */
  readonly target: Vec3
  /** Camera up vector; defaults to +Y, must not be parallel to the view. */
  readonly up?: Vec3
  /** Near clip distance; positive finite, defaults to half the closest corner depth. */
  readonly near?: number
  /** Far clip distance; must exceed `near`, defaults to twice the farthest corner depth. */
  readonly far?: number
  /** Normalized framing shift in full frame widths/heights (FL8.4). */
  readonly shift?: CameraFramingShift
}

/**
 * Internal fixed orthographic camera for one pinned frame (R04): a
 * supplied world pose with an explicit frustum `height` in world units
 * (width follows the cell aspect). Clip planes derive from scene depth
 * unless `near`/`far` override them.
 */
export interface TurntableFixedOrthographicCameraOptions {
  /** Full frustum height in world units; finite and positive. */
  readonly height: number
  /** Width/height ratio; defaults to `cellWidth / cellHeight`. */
  readonly aspect?: number
  /** Camera position in world space (finite components). */
  readonly position: Vec3
  /** World point the camera looks at; must differ from `position`. */
  readonly target: Vec3
  /** Camera up vector; defaults to +Y, must not be parallel to the view. */
  readonly up?: Vec3
  /** Near clip distance; positive finite, defaults derived from scene depth. */
  readonly near?: number
  /** Far clip distance; must exceed `near`, defaults derived from scene depth. */
  readonly far?: number
  /** Normalized framing shift in full frame widths/heights (FL8.4). */
  readonly shift?: CameraFramingShift
}

export interface TurntableFixedCameraMatricesOptions {
  /** Column-major 16-number view matrix to apply verbatim (no auto-fit). */
  readonly viewMatrix: readonly number[]
  /** Column-major 16-number projection matrix to apply verbatim. */
  readonly projectionMatrix: readonly number[]
  /** Pivot used for the heading rotation and camera-relative composition. */
  readonly pivot: Vec3
  /** Raster projection reported by the pinned camera. */
  readonly rasterProjection?: 'orthographic' | 'perspective'
}

export interface NormalizedFixedCameraPose {
  readonly aspect: number
  readonly position: THREE.Vector3
  readonly target: THREE.Vector3
  readonly up: THREE.Vector3
  readonly near: number
  readonly far: number
  readonly shift: CameraFramingShift
}

export interface NormalizedPerspectiveCamera extends NormalizedFixedCameraPose {
  readonly fovDegrees: number
}

export interface NormalizedFixedOrthographicCamera extends NormalizedFixedCameraPose {
  readonly height: number
}

export interface ValidatedFixedCameraMatrices {
  readonly viewMatrix: readonly number[]
  readonly projectionMatrix: readonly number[]
  readonly pivot: Vec3
  readonly rasterProjection?: 'orthographic' | 'perspective'
}

/** Validate one optional normalized framing shift; omitted is unshifted. */
export function normalizeCameraFramingShift(
  shift: { readonly x: number; readonly y: number } | undefined,
  label: string,
): CameraFramingShift {
  if (shift === undefined) {
    return { x: 0, y: 0 }
  }
  if (!Number.isFinite(shift.x) || !Number.isFinite(shift.y)) {
    throw new RangeError(`${label} shift must have finite x and y.`)
  }
  return { x: shift.x, y: shift.y }
}

/**
 * Apply one normalized framing shift to a camera's projection (FL8.4).
 * Positive x moves the subject right and positive y moves it up, measured
 * in full frame widths/heights. Uses Three's view offset so perspective and
 * orthographic cameras share identical sign and offset math.
 */
export function applyCameraFramingShift(
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera,
  shift: CameraFramingShift,
): void {
  if (shift.x === 0 && shift.y === 0) {
    return
  }
  camera.setViewOffset(1, 1, -shift.x, shift.y, 1, 1)
}

/** Shared pose/clip validation for the fixed internal cameras (R14/R04). */
export function normalizeFixedCameraPose(
  pose: {
    readonly position: Vec3
    readonly target: Vec3
    readonly up?: Vec3
    readonly aspect?: number
    readonly near?: number
    readonly far?: number
    readonly shift?: CameraFramingShift
  },
  cellWidth: number,
  cellHeight: number,
  fitBounds: THREE.Box3,
  label: string,
): NormalizedFixedCameraPose {
  const aspect = pose.aspect ?? cellWidth / cellHeight
  if (!Number.isFinite(aspect) || aspect <= 0) {
    throw new RangeError(
      `${label} aspect must be finite and positive; received ${aspect}.`,
    )
  }
  const position = finiteCameraVec3(pose.position, 'position')
  const target = finiteCameraVec3(pose.target, 'target')
  const viewDirection = target.clone().sub(position)
  const distance = viewDirection.length()
  if (!(distance > 1e-12)) {
    throw new RangeError(`${label} target must differ from its position.`)
  }
  viewDirection.divideScalar(distance)
  const up = pose.up === undefined
    ? new THREE.Vector3(0, 1, 0)
    : finiteCameraVec3(pose.up, 'up')
  const upLength = up.length()
  if (!(upLength > 1e-12)) {
    throw new RangeError(`${label} up must be nonzero.`)
  }
  const parallel = new THREE.Vector3().crossVectors(viewDirection, up.clone().divideScalar(upLength))
  if (parallel.length() <= 1e-9) {
    throw new RangeError(
      `${label} up must not be parallel to the view direction.`,
    )
  }
  const derived = deriveSceneClipRange(
    { x: position.x, y: position.y, z: position.z },
    { x: target.x, y: target.y, z: target.z },
    fitBounds,
  )
  const near = pose.near ?? derived.near
  const far = pose.far ?? derived.far
  if (
    !Number.isFinite(near)
    || !Number.isFinite(far)
    || near <= 0
    || far <= near
  ) {
    throw new RangeError(
      `${label} clip range must have finite near > 0 and far > near; received near ${near}, far ${far}.`,
    )
  }
  const shift = normalizeCameraFramingShift(pose.shift, label)
  return { aspect, position, target, up, near, far, shift }
}

export function normalizePerspectiveCamera(
  camera: TurntablePerspectiveCameraOptions,
  cellWidth: number,
  cellHeight: number,
  fitBounds: THREE.Box3,
): NormalizedPerspectiveCamera {
  if (
    !Number.isFinite(camera.fovDegrees)
    || camera.fovDegrees <= 0
    || camera.fovDegrees >= 180
  ) {
    throw new RangeError(
      `Turntable perspective camera fovDegrees must be finite with 0 < fov < 180; received ${camera.fovDegrees}.`,
    )
  }
  const pose = normalizeFixedCameraPose(
    camera,
    cellWidth,
    cellHeight,
    fitBounds,
    'Turntable perspective camera',
  )
  return { fovDegrees: camera.fovDegrees, ...pose }
}

export function normalizeFixedOrthographicCamera(
  camera: TurntableFixedOrthographicCameraOptions,
  cellWidth: number,
  cellHeight: number,
  fitBounds: THREE.Box3,
): NormalizedFixedOrthographicCamera {
  if (!Number.isFinite(camera.height) || camera.height <= 0) {
    throw new RangeError(
      `Turntable fixed orthographic camera height must be finite and positive; received ${camera.height}.`,
    )
  }
  return {
    ...normalizeFixedCameraPose(
      camera,
      cellWidth,
      cellHeight,
      fitBounds,
      'Turntable fixed orthographic camera',
    ),
    height: camera.height,
  }
}

export function validateFixedCameraMatrices(
  matrices: TurntableFixedCameraMatricesOptions,
): ValidatedFixedCameraMatrices {
  if (
    matrices.viewMatrix.length !== 16
    || !matrices.viewMatrix.every((value) => Number.isFinite(value))
    || matrices.projectionMatrix.length !== 16
    || !matrices.projectionMatrix.every((value) => Number.isFinite(value))
    || !Number.isFinite(matrices.pivot.x)
    || !Number.isFinite(matrices.pivot.y)
    || !Number.isFinite(matrices.pivot.z)
  ) {
    throw new RangeError(
      'Turntable fixed camera matrices must be finite 16-number matrices with a finite pivot.',
    )
  }
  return matrices
}

export interface FixedShotCameraPlan {
  readonly perspective: NormalizedPerspectiveCamera | null
  readonly orthographic: NormalizedFixedOrthographicCamera | null
  readonly matrices: ValidatedFixedCameraMatrices | null
  readonly rasterProjection: 'orthographic' | 'perspective'
}

/**
 * Validate all supplied fixed projection options before any renderer
 * allocation. Mutually exclusive selection and the single-frame guard stay
 * in the turntable caller.
 */
export function planFixedShotCamera(
  options: {
    readonly camera?: TurntablePerspectiveCameraOptions
    readonly fixedOrthographicCamera?: TurntableFixedOrthographicCameraOptions
    readonly fixedCameraMatrices?: TurntableFixedCameraMatricesOptions
  },
  cellWidth: number,
  cellHeight: number,
  fitBounds: THREE.Box3,
): FixedShotCameraPlan {
  const perspective = options.camera === undefined
    ? null
    : normalizePerspectiveCamera(options.camera, cellWidth, cellHeight, fitBounds)
  const orthographic = options.fixedOrthographicCamera === undefined
    ? null
    : normalizeFixedOrthographicCamera(
        options.fixedOrthographicCamera,
        cellWidth,
        cellHeight,
        fitBounds,
      )
  const matrices = options.fixedCameraMatrices === undefined
    ? null
    : validateFixedCameraMatrices(options.fixedCameraMatrices)
  return {
    perspective,
    orthographic,
    matrices,
    rasterProjection: matrices?.rasterProjection
      ?? (perspective === null ? 'orthographic' : 'perspective'),
  }
}

export interface FixedShotCameraBuildInput {
  readonly plan: FixedShotCameraPlan
  readonly framing: {
    readonly halfWidth: number
    readonly halfHeight: number
    readonly near: number
    readonly far: number
    readonly cameraPosition: THREE.Vector3
  }
  readonly tiltDegrees: number
  readonly cellWidth: number
  readonly cellHeight: number
}

/**
 * Build the actual fixed camera for a planned shot. Migrated verbatim from
 * the turntable renderer so stored matrices and raster output stay
 * byte-identical.
 */
export function buildFixedShotCamera(
  input: FixedShotCameraBuildInput,
): THREE.OrthographicCamera | THREE.PerspectiveCamera {
  const { plan, framing, tiltDegrees, cellWidth, cellHeight } = input
  if (plan.matrices !== null) {
    const camera = plan.matrices.rasterProjection === 'perspective'
      ? new THREE.PerspectiveCamera(DEFAULT_FIXED_CAMERA_FOV_DEGREES, cellWidth / cellHeight, 0.01, 1000)
      : new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 1000)
    const inverse = new THREE.Matrix4().fromArray([...plan.matrices.viewMatrix]).invert()
    camera.matrixAutoUpdate = false
    camera.matrixWorldAutoUpdate = false
    camera.matrixWorld.copy(inverse)
    camera.matrixWorldInverse.fromArray([...plan.matrices.viewMatrix])
    camera.projectionMatrix.fromArray([...plan.matrices.projectionMatrix])
    camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert()
    camera.updateMatrixWorld = () => {}
    camera.updateProjectionMatrix = () => {}
    return camera
  }

  let camera: THREE.OrthographicCamera | THREE.PerspectiveCamera
  if (plan.perspective !== null) {
    camera = new THREE.PerspectiveCamera(
      plan.perspective.fovDegrees,
      plan.perspective.aspect,
      plan.perspective.near,
      plan.perspective.far,
    )
    camera.position.copy(plan.perspective.position)
    camera.up.copy(plan.perspective.up)
    camera.lookAt(plan.perspective.target)
    applyCameraFramingShift(camera, plan.perspective.shift)
  } else if (plan.orthographic !== null) {
    camera = new THREE.OrthographicCamera(
      (-plan.orthographic.height * plan.orthographic.aspect) / 2,
      (plan.orthographic.height * plan.orthographic.aspect) / 2,
      plan.orthographic.height / 2,
      -plan.orthographic.height / 2,
      plan.orthographic.near,
      plan.orthographic.far,
    )
    camera.position.copy(plan.orthographic.position)
    camera.up.copy(plan.orthographic.up)
    camera.lookAt(plan.orthographic.target)
    applyCameraFramingShift(camera, plan.orthographic.shift)
  } else {
    camera = new THREE.OrthographicCamera(
      -framing.halfWidth,
      framing.halfWidth,
      framing.halfHeight,
      -framing.halfHeight,
      framing.near,
      framing.far,
    )
    camera.position.copy(framing.cameraPosition)
    camera.rotation.set(
      THREE.MathUtils.degToRad(tiltDegrees),
      0,
      0,
      'YXZ',
    )
  }
  camera.updateMatrixWorld(true)
  camera.updateProjectionMatrix()
  return camera
}

function normalizeLens(
  pose: ShotCameraPose,
  label: string,
): {
  projection: ShotCameraProjection
  fovDegrees: number | null
  orthoHeight: number | null
} {
  if (pose.projection !== 'perspective' && pose.projection !== 'orthographic') {
    throw new RangeError(
      `${label} projection must be 'perspective' or 'orthographic'.`,
    )
  }
  if (pose.projection === 'perspective') {
    const fovDegrees = pose.fovDegrees ?? DEFAULT_FIXED_CAMERA_FOV_DEGREES
    if (
      !Number.isFinite(fovDegrees)
      || fovDegrees <= 0
      || fovDegrees >= 180
    ) {
      throw new RangeError(
        `${label} fovDegrees must be finite with 0 < fov < 180; received ${fovDegrees}.`,
      )
    }
    // Inactive orthographic lens fields are discarded.
    return { projection: 'perspective', fovDegrees, orthoHeight: null }
  }
  const orthoHeight = pose.orthoHeight
  if (
    orthoHeight === undefined
    || !Number.isFinite(orthoHeight)
    || orthoHeight <= 0
  ) {
    throw new RangeError(
      `${label} orthoHeight must be finite and positive; received ${orthoHeight}.`,
    )
  }
  // Inactive perspective lens fields are discarded.
  return { projection: 'orthographic', fovDegrees: null, orthoHeight }
}

/**
 * Resolve one explicit pose into the actual world-space camera. Clip planes
 * use supplied near/far verbatim; otherwise derived from `clipBounds` with
 * the shared native fixed-camera rule. Throws before allocation on invalid
 * pose, lens, up or clip inputs.
 */
export function resolveShotCameraPose(
  pose: ShotCameraPose,
  input: {
    readonly width: number
    readonly height: number
    readonly clipBounds?: THREE.Box3 | null
    readonly label?: string
  },
): ResolvedShotCamera {
  const label = input.label ?? 'Shot camera'
  if (!Number.isFinite(input.width) || input.width <= 0
    || !Number.isFinite(input.height) || input.height <= 0) {
    throw new RangeError('Shot camera output dimensions must be finite and positive.')
  }
  const aspect = input.width / input.height
  const position = finiteVec3(pose.position, `${label} position`)
  const target = finiteVec3(pose.target, `${label} target`)
  const viewDirection = target.clone().sub(position)
  const distance = viewDirection.length()
  if (!(distance > 1e-12) || !Number.isFinite(distance)) {
    throw new RangeError(`${label} target must differ from its position.`)
  }
  viewDirection.divideScalar(distance)
  const upInput = pose.up === undefined
    ? new THREE.Vector3(0, 1, 0)
    : finiteVec3(pose.up, `${label} up`)
  const upLength = upInput.length()
  if (!(upLength > 1e-12)) {
    throw new RangeError(`${label} up must be nonzero.`)
  }
  upInput.divideScalar(upLength)
  const parallel = new THREE.Vector3().crossVectors(viewDirection, upInput)
  if (parallel.length() <= 1e-9) {
    throw new RangeError(
      `${label} up must not be parallel to the view direction.`,
    )
  }
  let quaternion: THREE.Quaternion | null = null
  if (pose.quaternion !== undefined) {
    const q = pose.quaternion
    if (![q.x, q.y, q.z, q.w].every(Number.isFinite)) {
      throw new RangeError(`${label} quaternion must have finite components.`)
    }
    quaternion = new THREE.Quaternion(q.x, q.y, q.z, q.w)
    if (!(quaternion.length() > 1e-12)) {
      throw new RangeError(`${label} quaternion must be nonzero.`)
    }
    quaternion.normalize()
  }

  const lens = normalizeLens(pose, label)
  const shift = normalizeCameraFramingShift(pose.shift, label)

  let near: number
  let far: number
  if (pose.near !== undefined || pose.far !== undefined) {
    if (pose.near === undefined || pose.far === undefined) {
      throw new RangeError(
        `${label} clip range requires both near and far when either is supplied.`,
      )
    }
    near = pose.near
    far = pose.far
  } else {
    let derived: { near: number; far: number } | null = null
    if (
      input.clipBounds !== undefined
      && input.clipBounds !== null
      && !input.clipBounds.isEmpty()
    ) {
      derived = deriveSceneClipRange(
        { x: position.x, y: position.y, z: position.z },
        { x: target.x, y: target.y, z: target.z },
        input.clipBounds,
      )
    }
    if (derived === null) {
      const fallbackNear = Math.max(1e-3, distance * 0.01)
      derived = { near: fallbackNear, far: Math.max(fallbackNear * 2, distance * 10) }
    }
    near = derived.near
    far = derived.far
  }
  if (
    !Number.isFinite(near)
    || !Number.isFinite(far)
    || near <= 0
    || far <= near
  ) {
    throw new RangeError(
      `${label} clip range must have finite near > 0 and far > near; received near ${near}, far ${far}.`,
    )
  }

  const camera = lens.projection === 'perspective'
    ? new THREE.PerspectiveCamera(lens.fovDegrees!, aspect, near, far)
    : new THREE.OrthographicCamera(
        (-lens.orthoHeight! * aspect) / 2,
        (lens.orthoHeight! * aspect) / 2,
        lens.orthoHeight! / 2,
        -lens.orthoHeight! / 2,
        near,
        far,
      )
  camera.position.copy(position)
  if (quaternion !== null) {
    camera.quaternion.copy(quaternion)
  } else {
    camera.up.copy(upInput)
    camera.lookAt(target)
  }
  camera.updateMatrixWorld(true)
  camera.updateProjectionMatrix()
  applyCameraFramingShift(camera, shift)

  const effectiveUp = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion)
  return {
    kind: 'viewport',
    projection: lens.projection,
    fovDegrees: lens.fovDegrees,
    orthoHeight: lens.orthoHeight,
    position: { x: position.x, y: position.y, z: position.z },
    target: { x: target.x, y: target.y, z: target.z },
    up: { x: effectiveUp.x, y: effectiveUp.y, z: effectiveUp.z },
    aspect,
    near,
    far,
    viewMatrix: [...camera.matrixWorldInverse.elements],
    projectionMatrix: [...camera.projectionMatrix.elements],
    camera,
  }
}

/**
 * Deterministic pose from a saved camera record, matching native fixed
 * render defaults: projection derives from the lens fields, missing up is
 * +Y, perspective defaults to 45 deg vertical FOV, and inactive lens fields
 * are discarded.
 */
export function resolveNamedCameraPose(record: NamedCameraRecord): ShotCameraPose {
  const projection = record.projection
    ?? (record.orthoHeight !== undefined ? 'orthographic' : 'perspective')
  return {
    position: { ...record.position },
    target: { ...record.target },
    ...(record.up === undefined ? {} : { up: { ...record.up } }),
    projection,
    ...(projection === 'perspective'
      ? {
          fovDegrees:
            record.fovDegrees ?? DEFAULT_FIXED_CAMERA_FOV_DEGREES,
        }
      : record.orthoHeight === undefined
        ? {}
        : { orthoHeight: record.orthoHeight }),
    ...(record.shift === undefined
      ? {}
      : { shift: { x: record.shift.x, y: record.shift.y } }),
    ...(record.near === undefined ? {} : { near: record.near }),
    ...(record.far === undefined ? {} : { far: record.far }),
  }
}

/** Resolved hard-cut selection for one source frame (FL8.19). */
export interface ResolvedSequenceCamera {
  readonly cutFrame: number
  readonly cameraId: string
  readonly record: NamedCameraRecord
  readonly animated: boolean
  /** Rig driving this sample when a camera rig owns the pose (R2). */
  readonly rigId?: string
  /** World-space authored pose before projection/optics resolution. */
  readonly pose: ShotCameraPose
}

/**
 * Resolve the selected cut and authored world pose for a sequence source at
 * one source frame. Cuts are validated first, then the last cut at or before
 * the frame selects a saved camera; a matching clip camera track is sampled
 * when present, otherwise a node binding or the static saved pose is used.
 */
export function resolveSequenceCamera(
  document: ProjectDocument,
  clip: AnimationClip,
  frame: number,
  rigOptions?: ShotCameraRigOptions,
): ResolvedSequenceCamera {
  const cuts = validateClipCameraCuts(document, clip)
  if (cuts.length === 0) {
    throw new Error(
      `Sequence camera source requires camera cuts on clip "${clip.id}".`,
    )
  }
  const cut = cameraCutAtFrame(clip, cuts, frame)
  const record = namedCameras(document).find(
    (candidate) => candidate.id === cut.cameraId,
  )
  if (record === undefined) {
    throw new Error(
      `Cannot resolve sequence camera "${cut.cameraId}" at frame ${cut.frame}: the saved camera no longer exists.`,
    )
  }
  const hasTrack = (clip.cameraTracks ?? []).some(
    (track) => track.cameraId === record.id,
  )
  // R2: rigs/routes/constraints thread through the shared rig sampler;
  // omitted options derive from the document collections.
  const rigSampleOptions = rigOptions ?? documentClipCameraOptions(document, clip)
  const riggedSample = sampleClipCameraWithRigs(document, clip, record.id, frame, rigSampleOptions)
  const rigId = riggedSample !== null && 'rigId' in riggedSample ? riggedSample.rigId : undefined
  let pose: ShotCameraPose
  if (hasTrack || rigId !== undefined) {
    if (riggedSample === null) {
      throw new Error(
        `Cannot export from camera "${record.id}": clip "${clip.id}" has no camera animation track for it.`,
      )
    }
    pose = shotCameraPoseFromSample(record, riggedSample)
  } else if (record.binding !== undefined) {
    const sample = sampleSavedCamera(document, record, { clip, frame })
    pose = shotCameraPoseFromSample(record, sample)
  } else {
    pose = resolveNamedCameraPose(record)
  }
  return {
    cutFrame: cut.frame,
    cameraId: record.id,
    record,
    animated: hasTrack || rigId !== undefined,
    ...(rigId === undefined ? {} : { rigId }),
    pose,
  }
}

function resolveSavedCameraForSource(
  record: NamedCameraRecord,
  options: {
    readonly animated: boolean
    readonly clip?: AnimationClip
    readonly frame?: number
  },
  context: ShotCameraResolutionContext,
  rigOptions?: ShotCameraRigOptions,
): ResolvedShotCamera {
  let pose: ShotCameraPose
  if (options.animated) {
    if (
      options.clip === undefined
      || options.frame === undefined
      || !Number.isFinite(options.frame)
    ) {
      throw new Error(
        `Animated camera "${record.id}" requires a clip and finite frame.`,
      )
    }
    // R2: rigs thread through the shared rig sampler (document-derived
    // options when the caller supplies none).
    const sample = sampleClipCameraWithRigs(
      context.document,
      options.clip,
      record.id,
      options.frame,
      rigOptions ?? documentClipCameraOptions(context.document, options.clip),
    )
    if (sample === null) {
      throw new Error(
        `Cannot export from camera "${record.id}": clip "${options.clip.id}" has no camera animation track for it.`,
      )
    }
    pose = shotCameraPoseFromSample(record, sample)
  } else if (record.binding !== undefined) {
    // Bound saved cameras follow posed nodes at the supplied clip frame (or
    // rest poses when no clip/frame is available) even without camera keys.
    const sample = sampleSavedCamera(context.document, record, {
      ...(options.clip === undefined ? {} : { clip: options.clip }),
      ...(options.frame === undefined ? {} : { frame: options.frame }),
    })
    pose = shotCameraPoseFromSample(record, sample)
  } else {
    pose = resolveNamedCameraPose(record)
  }
  const resolved = resolveShotCameraPose(pose, {
    width: context.width,
    height: context.height,
    ...(context.clipBounds === undefined ? {} : { clipBounds: context.clipBounds }),
    label: `Saved camera "${record.id}"`,
  })
  return {
    ...resolved,
    kind: 'camera',
    cameraId: record.id,
  }
}

/**
 * Resolve an explicit shot source. `fit` returns null because its legacy
 * union-bounds framing stays with the caller; named, viewport and sequence
 * sources resolve in world space without any pivot rotation. Sequence
 * selection uses the source frame before any camera evaluation: the last cut
 * at or before the frame chooses the saved camera, whose animated lane or
 * node binding is then sampled per frame. Explicit camera sources ignore the
 * cut lane entirely.
 */
export function resolveShotSourceCamera(
  source: ShotSource,
  context: ShotCameraResolutionContext,
): ResolvedShotCamera | null {
  if (source.kind === 'fit') {
    return null
  }
  if (source.kind === 'viewport') {
    const resolved = resolveShotCameraPose(source.pose, {
      width: context.width,
      height: context.height,
      ...(context.clipBounds === undefined ? {} : { clipBounds: context.clipBounds }),
      label: 'Viewport shot camera',
    })
    return { ...resolved, kind: 'viewport' }
  }
  if (source.kind === 'sequence') {
    if (context.clip === undefined) {
      throw new Error('Sequence camera source requires a committed clip with camera cuts.')
    }
    if (context.frame === undefined || !Number.isFinite(context.frame)) {
      throw new Error(
        `Sequence camera source for clip "${context.clip.id}" requires a finite source frame.`,
      )
    }
    const resolved = resolveSequenceCamera(
      context.document,
      context.clip,
      context.frame,
      context.cameraRigOptions,
    )
    return resolveSavedCameraForSource(
      resolved.record,
      {
        animated: resolved.animated,
        clip: context.clip,
        frame: context.frame,
      },
      context,
      context.cameraRigOptions,
    )
  }
  const record = namedCameras(context.document).find(
    (candidate) => candidate.id === source.cameraId,
  )
  if (record === undefined) {
    throw new Error(
      `Cannot export GIF from unknown camera "${source.cameraId}": the saved camera no longer exists.`,
    )
  }
  return resolveSavedCameraForSource(
    record,
    {
      animated: source.animated === true,
      ...(context.clip === undefined ? {} : { clip: context.clip }),
      ...(context.frame === undefined ? {} : { frame: context.frame }),
    },
    context,
    context.cameraRigOptions,
  )
}
