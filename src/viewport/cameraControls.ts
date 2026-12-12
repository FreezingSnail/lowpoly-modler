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

export type NamedView = 'front' | 'side' | 'top'

/** Perspective is the free 3D view; null means an orbited-away named view. */
export type ActiveCameraView = 'perspective' | NamedView | null

export type CameraInteractionMode = 'orbit' | 'pan'

/** Plain camera snapshot exchanged with host view actions (frameNodes). */
export interface ViewportCameraState {
  position: { x: number; y: number; z: number }
  target: { x: number; y: number; z: number }
  /** Host viewport width/height ratio at capture time. */
  aspect: number
}

interface PerspectivePose {
  target: THREE.Vector3
  yaw: number
  pitch: number
  distance: number
}

const ORBIT_SPEED = 0.008
const ZOOM_SPEED = 0.0015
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
  private distance = 7
  private orthoSize = 3.5
  private width = 1
  private height = 1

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

  /** Snapshot the active camera position, controls target and aspect. */
  getCameraState(): ViewportCameraState {
    const position = this.camera.position
    return {
      position: { x: position.x, y: position.y, z: position.z },
      target: { x: this.target.x, y: this.target.y, z: this.target.z },
      aspect: this.width / this.height,
    }
  }

  /**
   * Apply a plain position/target pair as a perspective pose. Yaw, pitch and
   * distance are recovered from the offset (pitch clamped just inside the
   * poles, distance to the rig limits). View-only: no document state changes.
   */
  setCameraState(state: {
    position: { x: number; y: number; z: number }
    target: { x: number; y: number; z: number }
  }): void {
    const offset = new THREE.Vector3(
      state.position.x - state.target.x,
      state.position.y - state.target.y,
      state.position.z - state.target.z,
    )
    const length = offset.length()
    this.active = 'perspective'
    this.activeView = 'perspective'
    this.target.set(state.target.x, state.target.y, state.target.z)
    if (length > Number.EPSILON && Number.isFinite(length)) {
      this.distance = clamp(length, MIN_DISTANCE, MAX_DISTANCE)
      this.pitch = clamp(
        -Math.asin(clamp(offset.y / length, -1, 1)),
        -PITCH_LIMIT,
        PITCH_LIMIT,
      )
      this.yaw = Math.atan2(offset.x, offset.z)
    }
    this.update()
  }

  /** Update both cameras for a new host size. */
  setViewportSize(width: number, height: number): void {
    this.width = Math.max(1, width)
    this.height = Math.max(1, height)
    this.perspective.aspect = this.width / this.height
    this.perspective.updateProjectionMatrix()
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

  /** Zoom with a normalized wheel delta. Negative scrolls in. */
  zoom(deltaY: number): void {
    const factor = Math.exp(deltaY * ZOOM_SPEED)

    if (this.isOrthographic) {
      this.orthoSize = clamp(
        this.orthoSize * factor,
        MIN_ORTHO_SIZE,
        MAX_ORTHO_SIZE,
      )
    } else {
      this.distance = clamp(
        this.distance * factor,
        MIN_DISTANCE,
        MAX_DISTANCE,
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
        distance: this.distance,
      }
    }

    this.active = 'orthographic'
    this.activeView = view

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
      this.distance = this.savedPerspective.distance
    }

    this.update()
  }

  /** Fit a world-space box in the current camera. */
  frame(box: THREE.Box3 | null): void {
    if (box === null || box.isEmpty()) {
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
    this.orthoSize = radius * FRAME_PADDING
    this.distance =
      (radius /
        Math.sin(THREE.MathUtils.degToRad(this.perspective.fov / 2))) *
      FRAME_PADDING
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

  private updatePerspectiveDepth(): void {
    const near = clamp(
      this.distance * PERSPECTIVE_NEAR_FRACTION,
      MIN_PERSPECTIVE_NEAR,
      MAX_PERSPECTIVE_NEAR,
    )
    const far = clamp(
      this.distance * 40,
      MIN_PERSPECTIVE_FAR,
      MAX_PERSPECTIVE_FAR,
    )
    if (this.perspective.near !== near || this.perspective.far !== far) {
      this.perspective.near = near
      this.perspective.far = far
      this.perspective.updateProjectionMatrix()
    }
  }

  private update(): void {
    this.updatePerspectiveDepth()
    if (this.active === 'orthographic') {
      this.updateOrthoProjection()
    }

    const camera = this.camera
    camera.position
      .copy(this.target)
      .addScaledVector(this.forwardVector(), -this.distance)
    camera.rotation.set(this.pitch, this.yaw, 0, 'YXZ')
    camera.updateMatrixWorld()
  }
}
