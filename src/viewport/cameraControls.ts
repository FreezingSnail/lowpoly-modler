/**
 * Camera rig for the editor viewport.
 *
 * The rig owns a perspective and an orthographic camera and applies one shared
 * set of yaw/pitch/target parameters to whichever is active. Named views
 * switch to the orthographic camera and look down the document axes. Orbit and
 * pan are pointer-delta based so the component can keep DOM events out of the
 * camera math; zoom is a wheel-delta operation with the same units.
 *
 * Cameras look along their local -Z. Rotating by yaw then pitch keeps the
 * camera upright at the named views, including Top, without a `lookAt` up
 * singularity.
 */

import * as THREE from 'three'
import { fitPerspectiveDistance, orbitCameraPosition } from '../scene/sceneMath'
import type { ShotCameraPose } from '../export/shotResolution'

export type NamedView = 'front' | 'side' | 'top'

/** Perspective is the free 3D view; null means an orbited-away named view. */
export type ActiveCameraView = 'perspective' | NamedView | null

export type CameraInteractionMode = 'orbit' | 'pan'

/**
 * Plain camera snapshot exchanged with host view actions (frameNodes)
 * and the offscreen physical contract (R05): lens fields round-trip
 * so an editor pose restores/renders identically offscreen.
 */
export interface ViewportCameraState {
  position: { x: number; y: number; z: number }
  target: { x: number; y: number; z: number }
  /** Effective rendered up vector, including any camera roll (FL8.4). */
  up?: { x: number; y: number; z: number }
  /** Host viewport width/height ratio at capture time. */
  aspect: number
  /** Perspective vertical FOV in degrees (rig default 45). */
  fovDegrees?: number
  /** Active projection at capture time. */
  projection?: 'perspective' | 'orthographic'
  /** Orthographic frustum height in world units (2× ortho half-height). */
  orthoHeight?: number
}

/**
 * Pose accepted by `setCameraState` (R05): lens fields optional and
 * omitted ones keep their current rig values (backward compatible with
 * legacy position/target-only poses); `aspect` is accepted for
 * snapshots but the rig's own viewport size stays authoritative.
 */
export type ViewportCameraPoseInput = Omit<ViewportCameraState, 'aspect'> & {
  aspect?: number
}

interface PerspectivePose {
  target: THREE.Vector3
  yaw: number
  pitch: number
  roll: number
  distance: number
}

const ORBIT_SPEED = 0.008
/** Wheel log-step per delta unit; shared with pinch zoom (cameraGesture). */
export const ZOOM_SPEED = 0.0015
const PITCH_LIMIT = Math.PI / 2 - 0.001
const MIN_DISTANCE = 0.2
const MAX_DISTANCE = 200
const MIN_ORTHO_SIZE = 0.05
const MAX_ORTHO_SIZE = 200
const FRAME_PADDING = 1.25
/**
 * Perspective depth range tracks the orbit distance (lowpoly-modler-035).
 * A fixed 0.01..1000 range wastes almost all 24-bit depth precision when a
 * large scene (e.g. a framed 40-unit ground) puts the camera ~92 units out:
 * the y=0 grid and a plane top 0.06 below it then separate by ~0.5 depth LSB
 * and z-fight as the camera moves. Near stays at 2% of the target distance
 * (50x inside the focus point, and never below the old 0.01 floor); far
 * never drops below the old 1000.
 */
const PERSPECTIVE_NEAR_FRACTION = 0.02
const MIN_PERSPECTIVE_NEAR = 0.01
const MAX_PERSPECTIVE_NEAR = 5
const MIN_PERSPECTIVE_FAR = 1000
const MAX_PERSPECTIVE_FAR = 8000

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function throwIfNonFiniteQuaternion(quaternion: THREE.Quaternion): void {
  if (
    ![quaternion.x, quaternion.y, quaternion.z, quaternion.w].every(Number.isFinite)
  ) {
    throw new RangeError('Viewport camera orientation must be finite.')
  }
}

function boxFinite(box: THREE.Box3): boolean {
  return (
    Number.isFinite(box.min.x) && Number.isFinite(box.min.y) && Number.isFinite(box.min.z) &&
    Number.isFinite(box.max.x) && Number.isFinite(box.max.y) && Number.isFinite(box.max.z)
  )
}

export class ViewportCamera {
  readonly perspective: THREE.PerspectiveCamera
  readonly orthographic: THREE.OrthographicCamera
  /** Point the camera looks at and rotates around. */
  readonly target = new THREE.Vector3(0, 0, 0)

  private active: 'perspective' | 'orthographic' = 'perspective'
  private activeView: ActiveCameraView = 'perspective'
  private savedPerspective: PerspectivePose | null = null
  private yaw = Math.PI / 4
  private pitch = -0.45
  /** Internal local-Z roll (radians); -rollDegrees in the inspector readout. */
  private roll = 0
  private distance = 7
  private orthoSize = 3.5
  private width = 1
  private height = 1
  /** Cached visible world bounds published by the scene (4yi.1). */
  private sceneBounds: THREE.Box3 | null = null
  /** Explicit frame() target, used as clip fallback before scene bounds publish. */
  private frameBounds: THREE.Box3 | null = null
  /** Most recent explicit fit / host-applied scales (range derivation). */
  private fitDistance: number | null = null
  private fitOrthoSize: number | null = null
  private maxDistanceAllowance = MAX_DISTANCE
  private maxOrthoAllowance = MAX_ORTHO_SIZE

  constructor() {
    this.perspective = new THREE.PerspectiveCamera(45, 1, 0.01, 1000)
    this.orthographic = new THREE.OrthographicCamera(
      -this.orthoSize,
      this.orthoSize,
      this.orthoSize,
      -this.orthoSize,
      0.01,
      1000,
    )
    this.update()
  }

  get camera(): THREE.Camera {
    return this.active === 'perspective'
      ? this.perspective
      : this.orthographic
  }

  get isOrthographic(): boolean {
    return this.active === 'orthographic'
  }

  /** Which view control is active; null after orbiting a named view away. */
  get view(): ActiveCameraView {
    return this.activeView
  }

  /**
   * Scene +Y rotation that reproduces the current camera yaw with a fixed
   * zero-yaw camera. Turntable export uses this as frame-zero heading.
   */
  get captureHeadingDegrees(): number {
    return THREE.MathUtils.radToDeg(-this.yaw)
  }

  /** Current camera pitch in the viewport's pitch convention. */
  get captureTiltDegrees(): number {
    return THREE.MathUtils.radToDeg(this.pitch)
  }

  /** Snapshot the active camera position, controls target, aspect and lens (R05). */
  getCameraState(): ViewportCameraState {
    const position = this.camera.position
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.camera.quaternion)
    up.normalize()
    return {
      position: { x: position.x, y: position.y, z: position.z },
      target: { x: this.target.x, y: this.target.y, z: this.target.z },
      up: { x: up.x, y: up.y, z: up.z },
      aspect: this.width / this.height,
      fovDegrees: this.perspective.fov,
      projection: this.isOrthographic ? 'orthographic' : 'perspective',
      ...(this.isOrthographic ? { orthoHeight: 2 * this.orthoSize } : {}),
    }
  }

  /**
   * Freeze the full active rendered camera for shot export: actual world
   * position/orientation (including exact axial views), effective up derived
   * from the rendered orientation, active lens, clip planes and viewport
   * aspect. Read-only; never mutates the rig. Inactive lens fields are
   * omitted so consumers resolve only the active projection.
   */
  getShotCameraState(): ShotCameraPose {
    const camera = this.camera as THREE.PerspectiveCamera | THREE.OrthographicCamera
    camera.updateMatrixWorld(true)
    throwIfNonFiniteQuaternion(camera.quaternion)
    const quaternion = camera.quaternion
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(quaternion)
    const effectiveUp = new THREE.Vector3(0, 1, 0).applyQuaternion(quaternion)
    const toTarget = new THREE.Vector3().subVectors(this.target, camera.position)
    const targetDistance = toTarget.dot(forward)
    const anchor =
      Number.isFinite(targetDistance) && targetDistance > 1e-9
        ? camera.position.clone().addScaledVector(forward, targetDistance)
        : this.target.clone()
    const orthographic = this.isOrthographic
    return {
      position: {
        x: camera.position.x,
        y: camera.position.y,
        z: camera.position.z,
      },
      target: { x: anchor.x, y: anchor.y, z: anchor.z },
      up: { x: effectiveUp.x, y: effectiveUp.y, z: effectiveUp.z },
      quaternion: {
        x: quaternion.x,
        y: quaternion.y,
        z: quaternion.z,
        w: quaternion.w,
      },
      projection: orthographic ? 'orthographic' : 'perspective',
      ...(orthographic
        ? { orthoHeight: 2 * this.orthoSize }
        : { fovDegrees: this.perspective.fov }),
      near: camera.near,
      far: camera.far,
      aspect: this.width / this.height,
    }
  }

  /** Current adaptive perspective distance ceiling (4yi.1). */
  get maxDistance(): number {
    return this.maxDistanceAllowance
  }

  /** Current adaptive orthographic half-height ceiling (4yi.1). */
  get maxOrthoSize(): number {
    return this.maxOrthoAllowance
  }

  /**
   * Publish the cached visible world union from the scene (4yi.1).
   * Refreshes the adaptive ceilings and clip depth from the new span;
   * never moves the current pose. Null/empty/non-finite bounds restore
   * the legacy ceilings (the active scale remains a floor).
   */
  setSceneBounds(box: THREE.Box3 | null): void {
    this.sceneBounds =
      box !== null && !box.isEmpty() && boxFinite(box) ? box.clone() : null
    this.refreshAllowances()
    this.update()
  }

  private fitDistanceForRadius(radius: number): number {
    const aspect = this.width / this.height
    return fitPerspectiveDistance(radius, this.perspective.fov, aspect) * FRAME_PADDING
  }

  private fitOrthoSizeForRadius(radius: number): number {
    const aspect = this.width / this.height
    return (radius * FRAME_PADDING) / Math.min(1, aspect)
  }

  /**
   * Derive zoom ceilings from scene span, aspect, the most recent
   * explicit fit/host pose, and the active scale (4yi.1). Called only
   * on context changes (bounds publish, resize, frame, host pose) —
   * never per wheel event, so the bound stays stable while zooming.
   */
  private refreshAllowances(): void {
    let fitDistance = this.fitDistance
    let fitOrtho = this.fitOrthoSize
    const bounds = this.sceneBounds
    if (bounds !== null && !bounds.isEmpty()) {
      const size = bounds.getSize(new THREE.Vector3())
      const radius = Math.max(size.length() / 2, 0.5)
      fitDistance = Math.max(fitDistance ?? 0, this.fitDistanceForRadius(radius))
      fitOrtho = Math.max(fitOrtho ?? 0, this.fitOrthoSizeForRadius(radius))
    }
    this.maxDistanceAllowance = Math.max(
      MAX_DISTANCE,
      fitDistance !== null ? fitDistance * 2 : 0,
      this.distance,
    )
    this.maxOrthoAllowance = Math.max(
      MAX_ORTHO_SIZE,
      fitOrtho !== null ? fitOrtho * 2 : 0,
      this.orthoSize,
    )
  }

  /**
   * Apply a plain position/target pair as a perspective pose. Yaw, pitch and
   * distance are recovered from the offset (pitch clamped just inside the
   * poles, distance to the rig limits). View-only: no document state changes.
   * Non-finite or zero-length poses leave the rig untouched.
   */
  setCameraState(state: ViewportCameraPoseInput): void {
    if (
      ![state.position.x, state.position.y, state.position.z,
        state.target.x, state.target.y, state.target.z].every(Number.isFinite)
    ) {
      return
    }
    const offset = new THREE.Vector3(
      state.position.x - state.target.x,
      state.position.y - state.target.y,
      state.position.z - state.target.z,
    )
    const length = offset.length()
    if (!(length > Number.EPSILON) || !Number.isFinite(length)) {
      // Zero-length poses reject before changing the rig (Step 3).
      return
    }
    // R05 lens round-trip: apply captured fov / orthographic height
    // before pose derivation so the restored rig renders identically.
    if (
      state.fovDegrees !== undefined &&
      Number.isFinite(state.fovDegrees) &&
      state.fovDegrees > 0 &&
      state.fovDegrees < 180 &&
      this.perspective.fov !== state.fovDegrees
    ) {
      this.perspective.fov = state.fovDegrees
      this.perspective.updateProjectionMatrix()
    }
    const orthoHeight =
      state.projection === 'orthographic' &&
      state.orthoHeight !== undefined &&
      Number.isFinite(state.orthoHeight) &&
      state.orthoHeight > 0
        ? state.orthoHeight
        : undefined
    if (orthoHeight !== undefined && this.active === 'perspective') {
      // Mirror setNamedView: returning via setPerspective() restores the
      // perspective pose that preceded this orthographic restore (R05).
      this.savedPerspective = {
        target: this.target.clone(),
        yaw: this.yaw,
        pitch: this.pitch,
        roll: this.roll,
        distance: this.distance,
      }
    }
    this.active = orthoHeight === undefined ? 'perspective' : 'orthographic'
    this.activeView = orthoHeight === undefined ? 'perspective' : null
    this.target.set(state.target.x, state.target.y, state.target.z)
    {
      this.fitDistance = Math.max(this.fitDistance ?? 0, length)
      if (orthoHeight !== undefined) {
        this.fitOrthoSize = Math.max(this.fitOrthoSize ?? 0, orthoHeight / 2)
      }
      this.refreshAllowances()
      this.distance = clamp(length, MIN_DISTANCE, this.maxDistanceAllowance)
      if (orthoHeight !== undefined) {
        this.orthoSize = clamp(
          orthoHeight / 2,
          MIN_ORTHO_SIZE,
          this.maxOrthoAllowance,
        )
      }
      this.pitch = clamp(
        -Math.asin(clamp(offset.y / length, -1, 1)),
        -PITCH_LIMIT,
        PITCH_LIMIT,
      )
      this.yaw = Math.atan2(offset.x, offset.z)
      this.roll = this.rollForUp(state.up)
    }
    this.update()
  }

  /**
   * Roll (radians) that turns the unrolled yaw/pitch basis so its up vector
   * matches a supplied canonical up. Missing, non-finite or parallel ups fall
   * back to unrolled (0).
   */
  private rollForUp(
    up: { x: number; y: number; z: number } | undefined,
  ): number {
    if (up === undefined) return 0
    if (![up.x, up.y, up.z].every(Number.isFinite)) return 0
    const targetUp = new THREE.Vector3(up.x, up.y, up.z)
    if (!(targetUp.length() > 1e-12)) return 0
    targetUp.normalize()
    const forward = this.forwardVector()
    const projected = targetUp
      .clone()
      .addScaledVector(forward, -targetUp.dot(forward))
    if (!(projected.length() > 1e-9)) return 0
    projected.normalize()
    const baseUp = this.upVector()
    const cross = new THREE.Vector3().crossVectors(baseUp, projected)
    const alpha = Math.atan2(cross.dot(forward), baseUp.dot(projected))
    // rotation.set(pitch, yaw, roll, 'YXZ') rotates local up by -roll about
    // the view direction, so the internal roll is the negated signed twist.
    return -alpha
  }

  /** Update both cameras for a new host size. */
  setViewportSize(width: number, height: number): void {
    this.width = Math.max(1, width)
    this.height = Math.max(1, height)
    this.perspective.aspect = this.width / this.height
    this.perspective.updateProjectionMatrix()
    this.refreshAllowances()
    this.updateOrthoProjection()
    this.update()
  }

  /** Rotate around the target by a pointer delta in CSS pixels. */
  orbit(deltaX: number, deltaY: number): void {
    this.yaw -= deltaX * ORBIT_SPEED
    this.pitch = clamp(
      this.pitch + deltaY * ORBIT_SPEED,
      -PITCH_LIMIT,
      PITCH_LIMIT,
    )
    if (this.active === 'orthographic') {
      this.activeView = null
    }
    this.update()
  }

  /** Slide the target in the camera's screen plane. */
  pan(deltaX: number, deltaY: number): void {
    const right = new THREE.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw))
    const up = this.upVector()
    const unitsPerPixel =
      (this.isOrthographic
        ? 2 * this.orthoSize
        : 2 *
          this.distance *
          Math.tan(THREE.MathUtils.degToRad(this.perspective.fov / 2))) /
      this.height

    this.target.addScaledVector(right, -deltaX * unitsPerPixel)
    this.target.addScaledVector(up, deltaY * unitsPerPixel)
    this.update()
  }

  /**
   * Zoom with a normalized wheel delta. Negative scrolls in. Clamped in
   * log space so extreme finite deltas saturate at the adaptive
   * ceilings without overflow; non-finite deltas leave the view intact.
   */
  zoom(deltaY: number): void {
    if (!Number.isFinite(deltaY)) {
      return
    }
    const logStep = deltaY * ZOOM_SPEED

    if (this.isOrthographic) {
      this.orthoSize = Math.exp(
        clamp(
          Math.log(this.orthoSize) + logStep,
          Math.log(MIN_ORTHO_SIZE),
          Math.log(this.maxOrthoAllowance),
        ),
      )
    } else {
      this.distance = Math.exp(
        clamp(
          Math.log(this.distance) + logStep,
          Math.log(MIN_DISTANCE),
          Math.log(this.maxDistanceAllowance),
        ),
      )
    }

    this.update()
  }

  /** Look along a document axis with the orthographic camera. */
  setNamedView(view: NamedView): void {
    if (this.active === 'perspective') {
      this.savedPerspective = {
        target: this.target.clone(),
        yaw: this.yaw,
        pitch: this.pitch,
        roll: this.roll,
        distance: this.distance,
      }
    }

    this.active = 'orthographic'
    this.activeView = view
    this.roll = 0

    switch (view) {
      case 'front':
        this.yaw = 0
        this.pitch = 0
        break
      case 'side':
        this.yaw = Math.PI / 2
        this.pitch = 0
        break
      case 'top':
        this.yaw = 0
        this.pitch = -Math.PI / 2
        break
    }

    this.update()
  }

  /** Restore the perspective camera pose saved when a named view was chosen. */
  setPerspective(): void {
    if (this.active === 'perspective') {
      this.activeView = 'perspective'
      return
    }

    this.active = 'perspective'
    this.activeView = 'perspective'

    if (this.savedPerspective !== null) {
      this.target.copy(this.savedPerspective.target)
      this.yaw = this.savedPerspective.yaw
      this.pitch = this.savedPerspective.pitch
      this.roll = this.savedPerspective.roll
      this.distance = this.savedPerspective.distance
    }

    this.update()
  }

  /**
   * Fit a world-space box in the current camera (4yi.1): perspective
   * uses the tighter of the vertical/horizontal half-angles, the
   * orthographic half-height divides the padded radius by
   * min(1, aspect); both keep all eight corners inside the frustum at
   * any aspect. The fit scales are remembered for ceiling derivation.
   */
  frame(box: THREE.Box3 | null): void {
    if (box === null || box.isEmpty() || !boxFinite(box)) {
      this.frameBounds = null
      this.target.set(0, 0, 0)
      this.orthoSize = 3.5
      this.distance = 7
      this.update()
      return
    }

    const center = box.getCenter(new THREE.Vector3())
    const size = box.getSize(new THREE.Vector3())
    const radius = Math.max(size.length() / 2, 0.5)

    this.target.copy(center)
    this.frameBounds = box.clone()
    this.orthoSize = this.fitOrthoSizeForRadius(radius)
    this.distance = this.fitDistanceForRadius(radius)
    this.fitDistance = this.distance
    this.fitOrthoSize = this.orthoSize
    this.refreshAllowances()
    this.update()
  }

  private forwardVector(): THREE.Vector3 {
    const cosPitch = Math.cos(this.pitch)
    return new THREE.Vector3(
      -cosPitch * Math.sin(this.yaw),
      Math.sin(this.pitch),
      -cosPitch * Math.cos(this.yaw),
    )
  }

  private upVector(): THREE.Vector3 {
    return new THREE.Vector3(
      Math.sin(this.yaw) * Math.sin(this.pitch),
      Math.cos(this.pitch),
      Math.cos(this.yaw) * Math.sin(this.pitch),
    )
  }

  private updateOrthoProjection(): void {
    const aspect = this.width / this.height
    this.orthographic.left = -this.orthoSize * aspect
    this.orthographic.right = this.orthoSize * aspect
    this.orthographic.top = this.orthoSize
    this.orthographic.bottom = -this.orthoSize
    this.orthographic.updateProjectionMatrix()
  }

  private boundsCorners(bounds: THREE.Box3): THREE.Vector3[] {
    const { min, max } = bounds
    return [
      new THREE.Vector3(min.x, min.y, min.z),
      new THREE.Vector3(min.x, min.y, max.z),
      new THREE.Vector3(min.x, max.y, min.z),
      new THREE.Vector3(min.x, max.y, max.z),
      new THREE.Vector3(max.x, min.y, min.z),
      new THREE.Vector3(max.x, min.y, max.z),
      new THREE.Vector3(max.x, max.y, min.z),
      new THREE.Vector3(max.x, max.y, max.z),
    ]
  }

  private clipBounds(): THREE.Box3 | null {
    const bounds = this.sceneBounds ?? this.frameBounds
    return bounds !== null && !bounds.isEmpty() && boxFinite(bounds)
      ? bounds
      : null
  }

  private updatePerspectiveDepth(): void {
    let near = clamp(
      this.distance * PERSPECTIVE_NEAR_FRACTION,
      MIN_PERSPECTIVE_NEAR,
      MAX_PERSPECTIVE_NEAR,
    )
    let far = clamp(
      this.distance * 40,
      MIN_PERSPECTIVE_FAR,
      MAX_PERSPECTIVE_FAR,
    )
    const bounds = this.clipBounds()
    if (bounds !== null) {
      const forward = this.forwardVector()
      const cameraPosition = this.perspective.position
      let nearest = Number.POSITIVE_INFINITY
      let farthest = Number.NEGATIVE_INFINITY
      let straddles = false
      for (const corner of this.boundsCorners(bounds)) {
        const depth = corner.clone().sub(cameraPosition).dot(forward)
        if (depth > 0) {
          nearest = Math.min(nearest, depth)
        } else {
          straddles = true
        }
        farthest = Math.max(farthest, depth)
      }
      if (straddles) {
        near = MIN_PERSPECTIVE_NEAR
      } else if (Number.isFinite(nearest)) {
        near = Math.min(near, nearest * 0.9)
      }
      if (Number.isFinite(farthest) && farthest > 0) {
        far = Math.max(far, farthest + Math.max(1, farthest * 0.02))
      }
      if (!(near > 0) || !Number.isFinite(near)) {
        near = MIN_PERSPECTIVE_NEAR
      }
      if (!(far > near) || !Number.isFinite(far)) {
        far = Math.max(far, near * 2)
      }
    }
    if (this.perspective.near !== near || this.perspective.far !== far) {
      this.perspective.near = near
      this.perspective.far = far
      this.perspective.updateProjectionMatrix()
    }
  }

  /**
   * Orthographic setback (4yi.1): place the camera in front of the
   * displayed bounds when needed and tighten near/far around their
   * depth range. Derived from view-axis bounds and the perspective
   * distance state only, so ortho zoom never moves the camera.
   */
  private computeOrthoSetback(forward: THREE.Vector3): number {
    const bounds = this.clipBounds()
    if (bounds === null) {
      this.orthographic.near = 0.01
      this.orthographic.far = 1000
      return this.distance
    }
    let minDepth = Number.POSITIVE_INFINITY
    let maxDepth = Number.NEGATIVE_INFINITY
    for (const corner of this.boundsCorners(bounds)) {
      const depth = corner.clone().sub(this.target).dot(forward)
      minDepth = Math.min(minDepth, depth)
      maxDepth = Math.max(maxDepth, depth)
    }
    if (!Number.isFinite(minDepth) || !Number.isFinite(maxDepth)) {
      this.orthographic.near = 0.01
      this.orthographic.far = 1000
      return this.distance
    }
    const margin = Math.max(0.01, (maxDepth - minDepth) * 0.001)
    const setback = Math.max(this.distance, -minDepth + margin * 2)
    this.orthographic.near = setback + minDepth - margin
    this.orthographic.far = setback + maxDepth + margin
    return setback
  }

  private update(): void {
    const forward = this.forwardVector()
    const camera = this.camera
    const distance = this.active === 'orthographic'
      ? this.computeOrthoSetback(forward)
      : this.distance
    const orbitPosition = orbitCameraPosition({
      target: { x: this.target.x, y: this.target.y, z: this.target.z },
      yawRadians: this.yaw,
      tiltRadians: this.pitch,
      distance,
    })
    camera.position.set(orbitPosition.x, orbitPosition.y, orbitPosition.z)
    camera.rotation.set(this.pitch, this.yaw, this.roll, 'YXZ')
    camera.updateMatrixWorld()
    if (this.active === 'orthographic') {
      this.updateOrthoProjection()
    } else {
      this.updatePerspectiveDepth()
    }
  }
}
