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
import { frameToSeconds, tryResolveClipFps } from '../editor/clipClock'
import type { ProjectDocument } from '../editor/document'
import {
  collectOutlineSegments,
  DocumentScene,
  type DocumentSceneLightSample,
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
import {
  buildFixedShotCamera,
  planFixedShotCamera,
  type FixedShotCameraPlan,
  type TurntableFixedCameraMatricesOptions,
  type TurntableFixedOrthographicCameraOptions,
  type TurntablePerspectiveCameraOptions,
} from './shotResolution'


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
  /**
   * R04: optional typed-light sample (clip + frame) so keyed light lanes
   * evaluate in the capture; omitted keeps posed/authored evaluation.
   */
  readonly lightSample?: DocumentSceneLightSample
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

export type {
  TurntablePerspectiveCameraOptions,
  TurntableFixedOrthographicCameraOptions,
  TurntableFixedCameraMatricesOptions,
}
export { deriveSceneClipRange } from './shotResolution'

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
  const fixedPlan: FixedShotCameraPlan = planFixedShotCamera(
    {
      ...(options.camera === undefined ? {} : { camera: options.camera }),
      ...(options.fixedOrthographicCamera === undefined
        ? {}
        : { fixedOrthographicCamera: options.fixedOrthographicCamera }),
      ...(options.fixedCameraMatrices === undefined
        ? {}
        : { fixedCameraMatrices: options.fixedCameraMatrices }),
    },
    settings.cellWidth,
    settings.cellHeight,
    fitBounds,
  )
  const fixedCameraMatrices = fixedPlan.matrices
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
    // 3.29: linear working-space clear colour for the sky background pass,
    // matching the sRGB bytes passed to setClearColor above.
    const backgroundClearColor =
      clearColor === null
        ? new THREE.Color(0, 0, 0)
        : new THREE.Color().setRGB(
            clearColor.r / 255,
            clearColor.g / 255,
            clearColor.b / 255,
            THREE.SRGBColorSpace,
          )
    const backgroundClearAlpha = clearColor === null ? 0 : 1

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
    // 3.29: ordered-fog sky background pass (sibling of document geometry).
    documentScene.setOrderedFogBackgroundScene(scene)
    documentScene.setHiddenPartIds(hiddenPartIds)
    documentScene.sync(snapshot.document, poseOverrides, snapshot.lightSample)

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

    const camera = buildFixedShotCamera({
      plan: fixedPlan,
      framing,
      tiltDegrees: snapshot.tiltDegrees,
      cellWidth: settings.cellWidth,
      cellHeight: settings.cellHeight,
    })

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
    // R06 capture wiring: push absolute fog time (`frame / authoredFps`
    // via clipClock) from the snapshot's sampled light/clip frame. The
    // camera is fixed and every angle frame captures the same clip sample,
    // so one uniform-only push before the angle loop covers all sampled
    // frames without allocating materials. Rest/static captures with no
    // clip/frame sample push 0 (legacy byte-identical); never wall-clock,
    // so repeated seeks to the same sample are bit-identical.
    const fogSample = snapshot.lightSample
    const fogAuthoredFps =
      fogSample?.clip === undefined ? null : tryResolveClipFps(fogSample.clip)
    documentScene.setOrderedFogTime(
      fogSample !== undefined &&
        fogSample.frame !== undefined &&
        Number.isFinite(fogSample.frame) &&
        fogAuthoredFps !== null
        ? frameToSeconds(fogSample.frame, fogAuthoredFps)
        : 0,
    )

    const frames: TurntableFrame[] = []
    const bottomUp = new Uint8Array(
      settings.cellWidth * settings.cellHeight * 4,
    )

    for (let frameIndex = 0; frameIndex < anglesDegrees.length; frameIndex += 1) {
      throwIfAborted(options.signal)

      const angleDegrees = anglesDegrees[frameIndex]
      pivotGroup.rotation.y = THREE.MathUtils.degToRad(angleDegrees)
      pivotGroup.updateMatrixWorld(true)

      // 3.29: sync the ordered-fog sky background pass (invisible under
      // the default 'clear' policy).
      documentScene.syncOrderedFogBackground(
        camera,
        backgroundClearColor,
        backgroundClearAlpha,
      )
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
      rasterProjection: fixedPlan.rasterProjection,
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
