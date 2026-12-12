/**
 * Export-only WebGL turntable capture.
 *
 * A capture reads a document snapshot, the sampled animation pose, hidden
 * part ids, the editor heading/tilt and the shading toggle once, then renders
 * every planned angle into a private render target. The live viewport scene,
 * renderer, camera, selection helpers and editor history are never touched.
 *
 * Frames use one fixed orthographic camera and one pivot group. All pixels are
 * read back at exactly `cellWidth x cellHeight`, independent of device pixel
 * ratio, then flipped into top-left row order. Clear pixels stay transparent.
 */

import * as THREE from 'three'
import type { ProjectDocument } from '../editor/document'
import {
  DocumentScene,
} from '../viewport/sceneObjects'
import type { PoseOverrideMap } from '../viewport/meshGeometry'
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
  /** Grid/shot settings; omitted fields use the shared planner defaults. */
  readonly settings?: TurntableSettingsInput
}

/** Capture output with the exact framing reused by every frame. */
export interface TurntableRenderResult {
  readonly frames: readonly TurntableFrame[]
  /**
   * Actual projection of the frame pixels. Always `'orthographic'`: every
   * capture uses one fixed `OrthographicCamera` (see above), whatever fit
   * a caller may separately describe.
   */
  readonly rasterProjection: 'orthographic'
  readonly framing: TurntableFraming
  /** Normalized settings; `startAngleDegrees` is relative to the heading. */
  readonly settings: TurntableSettings
  /** Absolute scene rotations in frame order. */
  readonly anglesDegrees: readonly number[]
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
  const framing = planTurntableFraming({
    bounds: snapshot.framingBounds ?? bounds,
    tiltDegrees: snapshot.tiltDegrees,
    anglesDegrees,
    cellWidth: settings.cellWidth,
    cellHeight: settings.cellHeight,
    ...(snapshot.framingScale === undefined
      ? {}
      : { pixelsPerUnitScale: snapshot.framingScale }),
  })

  throwIfAborted(options.signal)

  const canvas = createCanvas()
  const renderer =
    options.rendererFactory?.(canvas) ??
    new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      powerPreference: 'high-performance',
    })

  let renderTarget: THREE.WebGLRenderTarget | null = null
  let documentScene: DocumentScene | null = null
  let scene: THREE.Scene | null = null

  try {
    // Pixel ratio is forced to one so the output size is the cell size even
    // on a Retina host. The offscreen canvas is never attached to the app.
    renderer.setPixelRatio(1)
    renderer.setSize(settings.cellWidth, settings.cellHeight, false)
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.setClearColor(0x000000, 0)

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
    })
    documentScene.setHiddenPartIds(hiddenPartIds)
    documentScene.sync(snapshot.document, poseOverrides)

    const pivotGroup = new THREE.Group()
    pivotGroup.name = 'TurntablePivot'
    pivotGroup.position.copy(framing.pivot)
    documentScene.root.position.copy(framing.pivot).multiplyScalar(-1)
    pivotGroup.add(documentScene.root)
    scene.add(pivotGroup)

    const camera = new THREE.OrthographicCamera(
      -framing.halfWidth,
      framing.halfWidth,
      framing.halfHeight,
      -framing.halfHeight,
      framing.near,
      framing.far,
    )
    camera.position.copy(framing.cameraPosition)
    camera.rotation.set(
      THREE.MathUtils.degToRad(snapshot.tiltDegrees),
      0,
      0,
      'YXZ',
    )
    camera.updateMatrixWorld(true)
    camera.updateProjectionMatrix()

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
      rasterProjection: 'orthographic',
      framing,
      settings,
      anglesDegrees,
    }
  } finally {
    renderer.setRenderTarget(null)
    documentScene?.dispose()
    renderTarget?.dispose()
    renderer.dispose()
    renderer.forceContextLoss()
    scene?.clear()
  }
}
