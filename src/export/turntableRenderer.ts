/**
 * Export-only WebGL turntable capture.
 *
 * A capture reads a document snapshot, the sampled animation pose, hidden
 * part ids, the editor heading/tilt and the shading toggle once, then renders
 * every planned angle into a private render target. The live viewport scene,
 * renderer, camera, selection helpers and editor history are never touched.
 *
 * Frames use one fixed orthographic camera and one pivot group, unless a
 * single pinned frame supplies the internal perspective camera option
 * (R14). All pixels are
 * read back at exactly `cellWidth x cellHeight`, independent of device pixel
 * ratio, then flipped into top-left row order. Clear pixels stay transparent.
 */

import * as THREE from 'three'
import type { ProjectDocument, Vec3 } from '../editor/document'
import {
  collectOutlineSegments,
  DocumentScene,
} from '../viewport/sceneObjects'

export { collectOutlineSegments, MAX_OUTLINE_SEGMENTS } from '../viewport/sceneObjects'
import type { PoseOverrideMap } from '../viewport/meshGeometry'
import {
  applyGlowPass,
  type GlowPassReport,
} from '../viewport/ditheredLighting'
import {
  normalizeTurntableSettings,
  shotAngleDegrees,
  shotAngles,
  spriteSheetLayout,
  type TurntableSettings,
  type TurntableSettingsInput,
} from './turntableLayout'
import {
  planTurntableFraming,
  visiblePosedBounds,
  type TurntableFraming,
} from './turntableFraming'


/** One exact-size RGBA frame in top-left row order. */
export interface TurntableFrame {
  readonly frameIndex: number
  /** Absolute world +Y scene rotation used for this frame, in degrees. */
  readonly angleDegrees: number
  /** Rotation relative to frame zero; 0, 45, 90 ... for the defaults. */
  readonly relativeAngleDegrees: number
  readonly width: number
  readonly height: number
  /** Tightly packed RGBA bytes, first pixel at the top-left corner. */
  readonly rgba: Uint8Array
}

/** Everything frozen when a turntable export starts. */
export interface TurntableCaptureSnapshot {
  /** Immutable editor snapshot; never written by the capture. */
  readonly document: ProjectDocument
  /** Sampled clip poses and staging currently shown by the editor. */
  readonly poseOverrides?: PoseOverrideMap
  /** Session-only parts that must stay out of the exported frames. */
  readonly hiddenPartIds: ReadonlySet<string>
  /** Scene +Y rotation that places frame zero in the current editor view. */
  readonly headingDegrees: number
  /** Fixed camera tilt, using the editor viewport pitch convention. */
  readonly tiltDegrees: number
  /** Current PS1-style shading toggle. */
  readonly ditheredLighting: boolean
  /**
   * Bounds the camera fit uses instead of the whole visible scene
   * (render_scene targets). Rendering still draws every visible part.
   */
  readonly framingBounds?: THREE.Box3 | null
  /** Pixels-per-unit multiplier for the fit (zoom/(1+padding)); default 1. */
  readonly framingScale?: number
  /**
   * Opaque RGB clear color (R09, single-frame renders only in
   * practice): when present the capture clears fully opaque with it;
   * omitted/null keeps the legacy transparent clear (0,0,0,0). The
   * reused renderer's previous clear color/alpha is restored after.
   */
  readonly clearColor?: { readonly r: number; readonly g: number; readonly b: number } | null
  /** Requested antialiasing at renderer construction (R10); defaults true (legacy). */
  readonly antialias?: boolean
  /**
   * Low-poly edge outlines (R11): when true, a bounded crease/boundary
   * LineSegments overlay built from mesh face-loop edges is added to the
   * private capture scene. Defaults false (legacy raster byte-identical);
   * the overlay never enters the document or any export.
   */
  readonly outline?: boolean
  /**
   * Optional glow for bright surfaces (M10): capped reduced-resolution
   * bloom over captured pixels in this physical renderer only. Defaults
   * false (legacy frames byte-identical); alpha is preserved and
   * unavailable targets are reported in the result, never recoloured.
   */
  readonly glow?: boolean
  /** Grid/shot settings; omitted fields use the shared planner defaults. */
  readonly settings?: TurntableSettingsInput
}

/** Capture output with the exact framing reused by every frame. */
export interface TurntableRenderResult {
  readonly frames: readonly TurntableFrame[]
  /**
   * Actual projection of the frame pixels: `'orthographic'` for every
   * legacy/multi-shot capture (one fixed `OrthographicCamera`), or
   * `'perspective'` only when a single pinned frame supplied the internal
   * perspective camera option.
   */
  readonly rasterProjection: 'orthographic' | 'perspective'
  /** Column-major view matrix of the camera actually used (R03). */
  readonly viewMatrix: readonly number[]
  /** Column-major projection matrix of the camera actually used (R03). */
  readonly projectionMatrix: readonly number[]
  /** Effective antialiasing the renderer actually provides (R10). */
  readonly antialias: boolean
  /** Whether the edge-outline overlay was rendered (R11; default false). */
  readonly outline: boolean
  /** Glow request/application report (M10); unavailable targets report a reason. */
  readonly glow: { readonly requested: boolean; readonly applied: boolean; readonly reason?: string }
  readonly framing: TurntableFraming
  /** Normalized settings; `startAngleDegrees` is relative to the heading. */
  readonly settings: TurntableSettings
  /** Absolute scene rotations in frame order. */
  readonly anglesDegrees: readonly number[]
}

/**
 * Internal perspective camera for one pinned frame (R14). The pose is a
 * fixed world-space camera: `position` looking at `target` with `up`
 * (default +Y), a vertical `fovDegrees` lens, and an optional `aspect`
 * (default the cell aspect). `near`/`far` default to a safe range derived
 * from the fit bounds' corner depths along the view direction, so every
 * corner in front of the camera lies inside the clip range. The scene
 * still rotates through the pivot group; only the camera changes.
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

export interface TurntableRenderOptions {
  /** Cancel between frames. The capture always releases its resources. */
  readonly signal?: AbortSignal
  /**
   * Render exactly these absolute scene angles instead of the settings grid.
   * `render_scene` uses this for one pinned view; sprite sheets leave it unset.
   */
  readonly anglesDegrees?: readonly number[]
  /**
   * Internal perspective camera (R14) for the single pinned frame. Only
   * allowed with `anglesDegrees` holding exactly one angle; multi-shot
   * grid captures reject it so sprite-sheet/GIF exports stay unchanged.
   * Omitted keeps the legacy orthographic raster byte-for-byte.
   */
  readonly camera?: TurntablePerspectiveCameraOptions
  /**
   * Internal fixed orthographic camera (R04) for the single pinned
   * frame, mutually exclusive with `camera`. Same single-frame guard.
   */
  readonly fixedOrthographicCamera?: TurntableFixedOrthographicCameraOptions
  /**
   * Stored baseline camera matrices reused verbatim without auto-fitting
   * (compact baseline comparison): mutually exclusive with camera/
   * fixedOrthographicCamera and only allowed for one pinned frame.
   */
  readonly fixedCameraMatrices?: TurntableFixedCameraMatricesOptions
  /**
   * Test seam. The real path constructs an offscreen `WebGLRenderer`; tests
   * can substitute a recorder without changing the capture code.
   */
  readonly rendererFactory?: (
    canvas: HTMLCanvasElement,
  ) => THREE.WebGLRenderer
}

function abortError(): Error {
  const error = new Error('Turntable capture cancelled.')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw abortError()
  }
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

function normalizeAngles(anglesDegrees: readonly number[]): number[] {
  if (anglesDegrees.length === 0) {
    throw new RangeError('Cannot render a turntable without an angle.')
  }
  return anglesDegrees.map((angle) => {
    if (!Number.isFinite(angle)) {
      throw new RangeError(
        `Turntable angle must be a finite number; received ${angle}.`,
      )
    }
    return angle
  })
}

/**
 * Flip a bottom-left WebGL readback into top-left RGBA rows. The returned
 * buffer is new; the source is left untouched.
 */
export function flipRgbaRowsTopLeft(
  source: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const rowBytes = width * 4
  if (source.length !== rowBytes * height) {
    throw new RangeError(
      `RGBA buffer length ${source.length} does not match ${width} x ${height}.`,
    )
  }

  const flipped = new Uint8Array(source.length)
  for (let row = 0; row < height; row += 1) {
    const sourceStart = (height - 1 - row) * rowBytes
    flipped.set(
      source.subarray(sourceStart, sourceStart + rowBytes),
      row * rowBytes,
    )
  }
  return flipped
}

function createCanvas(): HTMLCanvasElement {
  if (typeof document === 'undefined') {
    throw new Error('Turntable capture requires a DOM canvas.')
  }
  return document.createElement('canvas')
}

function addFixedLights(scene: THREE.Scene): void {
  scene.add(new THREE.HemisphereLight(0xdfe9ff, 0x1a2029, 1.15))

  const keyLight = new THREE.DirectionalLight(0xffffff, 1.8)
  keyLight.position.set(6, 10, 8)
  scene.add(keyLight)

  const fillLight = new THREE.DirectionalLight(0x9bb7ff, 0.5)
  fillLight.position.set(-8, 5, -6)
  scene.add(fillLight)
}

interface NormalizedPerspectiveCamera {
  readonly fovDegrees: number
  readonly aspect: number
  readonly position: THREE.Vector3
  readonly target: THREE.Vector3
  readonly up: THREE.Vector3
  readonly near: number
  readonly far: number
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
 * Safe clip range derived from scene depth (R04): corner depths of
 * `fitBounds` along the view direction give `near` = half the closest
 * in-front corner and `far` = twice the farthest, so every in-front
 * corner lies inside. Throws `RangeError` when no corner is in front.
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
  for (const x of [fitBounds.min.x, fitBounds.max.x]) {
    for (const y of [fitBounds.min.y, fitBounds.max.y]) {
      for (const z of [fitBounds.min.z, fitBounds.max.z]) {
        const depth = new THREE.Vector3(x, y, z).sub(from).dot(viewDirection)
        if (depth > 0) {
          depths.push(depth)
        }
      }
    }
  }
  if (depths.length === 0) {
    throw new RangeError(
      'Camera does not face the scene bounds: no corner is in front of it.',
    )
  }
  return {
    near: Math.min(...depths) / 2,
    far: Math.max(...depths) * 2,
    distance,
  }
}

interface NormalizedFixedCameraPose {
  readonly aspect: number
  readonly position: THREE.Vector3
  readonly target: THREE.Vector3
  readonly up: THREE.Vector3
  readonly near: number
  readonly far: number
}

/** Shared pose/clip validation for the fixed internal cameras (R14/R04). */
function normalizeFixedCameraPose(
  pose: {
    readonly position: Vec3
    readonly target: Vec3
    readonly up?: Vec3
    readonly aspect?: number
    readonly near?: number
    readonly far?: number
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
  return { aspect, position, target, up, near, far }
}

interface NormalizedFixedOrthographicCamera extends NormalizedFixedCameraPose {
  readonly height: number
}

function normalizeFixedOrthographicCamera(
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

/**
 * Validate a supplied perspective camera and resolve a safe clip range.
 * Defaults derive from the fit bounds: every corner in front of the camera
 * lies between `near` (half the closest corner depth) and `far` (twice
 * the farthest), so a supplied pose cannot clip the framed scene by
 * default. Throws `RangeError` before any renderer allocation.
 */
function normalizePerspectiveCamera(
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

/**
 * Render the current visible pose at every planned angle.
 *
 * Throws a `RangeError` for invalid settings, an `Error` when nothing is
 * visible, and an `AbortError` when the signal fires. In every case the
 * private scene, textures, render target and WebGL context are released.
 */
export async function renderTurntableFrames(
  snapshot: TurntableCaptureSnapshot,
  options: TurntableRenderOptions = {},
): Promise<TurntableRenderResult> {
  throwIfAborted(options.signal)

  // Validate the full grid contract before allocating any pixels.
  const settings = normalizeTurntableSettings(snapshot.settings)
  spriteSheetLayout(settings)

  if (!Number.isFinite(snapshot.headingDegrees)) {
    throw new RangeError(
      `Turntable heading must be a finite number; received ${snapshot.headingDegrees}.`,
    )
  }
  if (!Number.isFinite(snapshot.tiltDegrees)) {
    throw new RangeError(
      `Turntable tilt must be a finite number; received ${snapshot.tiltDegrees}.`,
    )
  }
  if (snapshot.antialias !== undefined && typeof snapshot.antialias !== 'boolean') {
    throw new RangeError('Turntable antialias must be a boolean.')
  }
  if (snapshot.outline !== undefined && typeof snapshot.outline !== 'boolean') {
    throw new RangeError('Turntable outline must be a boolean.')
  }
  if (snapshot.glow !== undefined && typeof snapshot.glow !== 'boolean') {
    throw new RangeError('Turntable glow must be a boolean.')
  }
  const glowRequested = snapshot.glow ?? false
  let glowReport: GlowPassReport | { requested: false; applied: false } = {
    requested: false,
    applied: false,
  }
  const antialiasRequested = snapshot.antialias ?? true
  const outlineRequested = snapshot.outline ?? false
  const clearColor = snapshot.clearColor ?? null
  if (
    clearColor !== null &&
    ![clearColor.r, clearColor.g, clearColor.b].every(
      (channel) => Number.isSafeInteger(channel) && channel >= 0 && channel <= 255,
    )
  ) {
    throw new RangeError(
      'Turntable clear color channels must be integers 0-255.',
    )
  }

  const poseOverrides = new Map(snapshot.poseOverrides ?? [])
  const hiddenPartIds = new Set(snapshot.hiddenPartIds)
  const bounds = visiblePosedBounds(
    snapshot.document,
    hiddenPartIds,
    poseOverrides,
  )
  if (bounds === null) {
    throw new Error('Cannot render a turntable without visible parts.')
  }

  const absoluteStart = snapshot.headingDegrees + settings.startAngleDegrees
  const angleSettings = {
    shotCount: settings.shotCount,
    startAngleDegrees: absoluteStart,
  }
  const anglesDegrees =
    options.anglesDegrees === undefined
      ? shotAngles(angleSettings)
      : normalizeAngles(options.anglesDegrees)
  if (
    (options.camera !== undefined && options.fixedOrthographicCamera !== undefined)
    || (options.fixedCameraMatrices !== undefined
      && (options.camera !== undefined || options.fixedOrthographicCamera !== undefined))
  ) {
    throw new RangeError(
      'Turntable fixed cameras are mutually exclusive: supply only one of camera / fixedOrthographicCamera / fixedCameraMatrices.',
    )
  }
  if (
    (options.camera !== undefined
      || options.fixedOrthographicCamera !== undefined
      || options.fixedCameraMatrices !== undefined)
    && (options.anglesDegrees === undefined || anglesDegrees.length !== 1)
  ) {
    throw new RangeError(
      'Turntable fixed camera is only supported for a single pinned frame: supply anglesDegrees with exactly one angle.',
    )
  }
  const fitBounds = snapshot.framingBounds ?? bounds
  const framing = planTurntableFraming({
    bounds: fitBounds,
    tiltDegrees: snapshot.tiltDegrees,
    anglesDegrees,
    cellWidth: settings.cellWidth,
    cellHeight: settings.cellHeight,
    ...(snapshot.framingScale === undefined
      ? {}
      : { pixelsPerUnitScale: snapshot.framingScale }),
  })
  const perspectiveCamera = options.camera === undefined
    ? null
    : normalizePerspectiveCamera(
        options.camera,
        settings.cellWidth,
        settings.cellHeight,
        fitBounds,
      )
  const fixedOrthographicCamera = options.fixedOrthographicCamera === undefined
    ? null
    : normalizeFixedOrthographicCamera(
        options.fixedOrthographicCamera,
        settings.cellWidth,
        settings.cellHeight,
        fitBounds,
      )
  const fixedCameraMatrices = options.fixedCameraMatrices ?? null
  if (fixedCameraMatrices !== null) {
    if (
      fixedCameraMatrices.viewMatrix.length !== 16
      || !fixedCameraMatrices.viewMatrix.every((value) => Number.isFinite(value))
      || fixedCameraMatrices.projectionMatrix.length !== 16
      || !fixedCameraMatrices.projectionMatrix.every((value) => Number.isFinite(value))
      || !Number.isFinite(fixedCameraMatrices.pivot.x)
      || !Number.isFinite(fixedCameraMatrices.pivot.y)
      || !Number.isFinite(fixedCameraMatrices.pivot.z)
    ) {
      throw new RangeError(
        'Turntable fixed camera matrices must be finite 16-number matrices with a finite pivot.',
      )
    }
  }
  const capturePivot = fixedCameraMatrices === null
    ? framing.pivot
    : new THREE.Vector3(
        fixedCameraMatrices.pivot.x,
        fixedCameraMatrices.pivot.y,
        fixedCameraMatrices.pivot.z,
      )
  const captureFraming: TurntableFraming = fixedCameraMatrices === null
    ? framing
    : { ...framing, pivot: capturePivot }

  throwIfAborted(options.signal)

  const canvas = createCanvas()
  const renderer =
    options.rendererFactory?.(canvas) ??
    new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: antialiasRequested,
      powerPreference: 'high-performance',
    })

  let renderTarget: THREE.WebGLRenderTarget | null = null
  let documentScene: DocumentScene | null = null
  let scene: THREE.Scene | null = null
  let previousClear: { color: THREE.Color; alpha: number } | null = null

  try {
    // Pixel ratio is forced to one so the output size is the cell size even
    // on a Retina host. The offscreen canvas is never attached to the app.
    // Effective antialiasing is read back from the actual GL context
    // when available; a factory renderer without queryable attributes
    // reports false rather than claiming the requested setting.
    let effectiveAntialias = false
    try {
      const attributes = renderer.getContext?.()?.getContextAttributes?.()
      effectiveAntialias = attributes?.antialias === true
    } catch {
      effectiveAntialias = false
    }
    renderer.setPixelRatio(1)
    renderer.setSize(settings.cellWidth, settings.cellHeight, false)
    renderer.outputColorSpace = THREE.SRGBColorSpace
    // Save the reused renderer's clear state so an opaque capture can
    // never leak into a later legacy transparent one (restored in
    // finally below). Legacy captures set the transparent clear
    // explicitly, exactly as before R09.
    try {
      previousClear = {
        color: renderer.getClearColor(new THREE.Color()).clone(),
        alpha: renderer.getClearAlpha(),
      }
    } catch {
      previousClear = null
    }
    renderer.setClearColor(
      clearColor === null
        ? 0x000000
        : (clearColor.r << 16) | (clearColor.g << 8) | clearColor.b,
      clearColor === null ? 0 : 1,
    )

    renderTarget = new THREE.WebGLRenderTarget(
      settings.cellWidth,
      settings.cellHeight,
      {
        format: THREE.RGBAFormat,
        type: THREE.UnsignedByteType,
        minFilter: THREE.NearestFilter,
        magFilter: THREE.NearestFilter,
        depthBuffer: true,
        stencilBuffer: false,
      },
    )
    renderTarget.texture.colorSpace = THREE.SRGBColorSpace

    scene = new THREE.Scene()
    addFixedLights(scene)

    documentScene = new DocumentScene({
      ditheredLighting: snapshot.ditheredLighting,
      vertexSnap: false,
      instanceBatching: false,
    })
    documentScene.setHiddenPartIds(hiddenPartIds)
    documentScene.sync(snapshot.document, poseOverrides)

    const pivotGroup = new THREE.Group()
    pivotGroup.name = 'TurntablePivot'
    pivotGroup.position.copy(capturePivot)
    documentScene.root.position.copy(capturePivot).multiplyScalar(-1)
    pivotGroup.add(documentScene.root)
    if (outlineRequested) {
      const outlinePoints = collectOutlineSegments(snapshot.document, hiddenPartIds, poseOverrides)
      if (outlinePoints.length > 0) {
        const positions = new Float32Array(outlinePoints.length * 3)
        outlinePoints.forEach((point, pointIndex) => {
          positions[pointIndex * 3] = point.x
          positions[pointIndex * 3 + 1] = point.y
          positions[pointIndex * 3 + 2] = point.z
        })
        const geometry = new THREE.BufferGeometry()
        geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
        const lines = new THREE.LineSegments(
          geometry,
          new THREE.LineBasicMaterial({ color: 0x000000 }),
        )
        lines.name = 'TurntableOutlines'
        lines.position.copy(capturePivot).multiplyScalar(-1)
        pivotGroup.add(lines)
      }
    }
    scene.add(pivotGroup)

    let camera: THREE.OrthographicCamera | THREE.PerspectiveCamera
    if (fixedCameraMatrices !== null) {
      camera = fixedCameraMatrices.rasterProjection === 'perspective'
        ? new THREE.PerspectiveCamera(45, settings.cellWidth / settings.cellHeight, 0.01, 1000)
        : new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 1000)
      const inverse = new THREE.Matrix4().fromArray(fixedCameraMatrices.viewMatrix).invert()
      camera.matrixAutoUpdate = false
      camera.matrixWorldAutoUpdate = false
      camera.matrixWorld.copy(inverse)
      camera.matrixWorldInverse.fromArray(fixedCameraMatrices.viewMatrix)
      camera.projectionMatrix.fromArray(fixedCameraMatrices.projectionMatrix)
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert()
      camera.updateMatrixWorld = () => {}
      camera.updateProjectionMatrix = () => {}
    } else {
      camera = perspectiveCamera !== null
        ? new THREE.PerspectiveCamera(
            perspectiveCamera.fovDegrees,
            perspectiveCamera.aspect,
            perspectiveCamera.near,
            perspectiveCamera.far,
          )
        : fixedOrthographicCamera !== null
          ? new THREE.OrthographicCamera(
              (-fixedOrthographicCamera.height * fixedOrthographicCamera.aspect) / 2,
              (fixedOrthographicCamera.height * fixedOrthographicCamera.aspect) / 2,
              fixedOrthographicCamera.height / 2,
              -fixedOrthographicCamera.height / 2,
              fixedOrthographicCamera.near,
              fixedOrthographicCamera.far,
            )
          : new THREE.OrthographicCamera(
              -framing.halfWidth,
              framing.halfWidth,
              framing.halfHeight,
              -framing.halfHeight,
              framing.near,
              framing.far,
            )
      if (perspectiveCamera !== null) {
        camera.position.copy(perspectiveCamera.position)
        camera.up.copy(perspectiveCamera.up)
        camera.lookAt(perspectiveCamera.target)
      } else if (fixedOrthographicCamera !== null) {
        camera.position.copy(fixedOrthographicCamera.position)
        camera.up.copy(fixedOrthographicCamera.up)
        camera.lookAt(fixedOrthographicCamera.target)
      } else {
        camera.position.copy(framing.cameraPosition)
        camera.rotation.set(
          THREE.MathUtils.degToRad(snapshot.tiltDegrees),
          0,
          0,
          'YXZ',
        )
      }
      camera.updateMatrixWorld(true)
      camera.updateProjectionMatrix()
    }

    // D04: supply the D03 grain frame from the ACTUAL raster camera and
    // this capture's individual cell height (legacy orthographic, fixed
    // orthographic and physical/fixed perspective cameras alike; pixel
    // ratio is forced to 1 above, so cell pixels are logical pixels).
    // Sheet compositing happens later from these pixels, so layout
    // (columns/rows) can never alter a cell's shading. The camera is
    // fixed for the whole capture, and `setLightingFrame` caches
    // numerically, so one push before the frame loop is sufficient and
    // allocates no materials. A camera-locked saved sun needs no extra
    // wiring: the shader's locked branch reads the saved vector directly
    // in view space, while a world sun sees this camera's viewMatrix.
    documentScene.setLightingFrame(camera, settings.cellHeight)

    const frames: TurntableFrame[] = []
    const bottomUp = new Uint8Array(
      settings.cellWidth * settings.cellHeight * 4,
    )

    for (let frameIndex = 0; frameIndex < anglesDegrees.length; frameIndex += 1) {
      throwIfAborted(options.signal)

      const angleDegrees = anglesDegrees[frameIndex]
      pivotGroup.rotation.y = THREE.MathUtils.degToRad(angleDegrees)
      pivotGroup.updateMatrixWorld(true)

      renderer.setRenderTarget(renderTarget)
      renderer.clear(true, true, true)
      renderer.render(scene, camera)
      renderer.readRenderTargetPixels(
        renderTarget,
        0,
        0,
        settings.cellWidth,
        settings.cellHeight,
        bottomUp,
      )
      if (glowRequested) {
        glowReport = applyGlowPass(
          bottomUp,
          settings.cellWidth,
          settings.cellHeight,
        )
      }

      frames.push({
        frameIndex,
        angleDegrees,
        relativeAngleDegrees:
          shotAngleDegrees(
            {
              shotCount: settings.shotCount,
              startAngleDegrees: settings.startAngleDegrees,
            },
            frameIndex,
          ),
        width: settings.cellWidth,
        height: settings.cellHeight,
        rgba: flipRgbaRowsTopLeft(
          bottomUp,
          settings.cellWidth,
          settings.cellHeight,
        ),
      })

      // Give cancellation and superseding previews a chance to run between
      // frames without changing the pixels of the frame just captured.
      await nextTask()
    }

    throwIfAborted(options.signal)

    return {
      frames,
      rasterProjection: fixedCameraMatrices?.rasterProjection
        ?? (perspectiveCamera === null ? 'orthographic' : 'perspective'),
      viewMatrix: [...camera.matrixWorldInverse.elements],
      projectionMatrix: [...camera.projectionMatrix.elements],
      antialias: effectiveAntialias,
      outline: outlineRequested,
      glow: glowReport,
      framing: captureFraming,
      settings,
      anglesDegrees,
    }
  } finally {
    if (previousClear !== null) {
      renderer.setClearColor(previousClear.color, previousClear.alpha)
    }
    renderer.setRenderTarget(null)
    documentScene?.dispose()
    renderTarget?.dispose()
    renderer.dispose()
    renderer.forceContextLoss()
    scene?.clear()
  }
}
