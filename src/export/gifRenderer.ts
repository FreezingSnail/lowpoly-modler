/**
 * Export-only animated-GIF capture.
 *
 * Follows the isolated-renderer lifecycle of the turntable capture: one
 * private WebGL renderer, render target and `DocumentScene` are created for
 * the whole export, every sampled pose is applied with pose-only matrix
 * updates, and all GPU resources are released on success, cancellation and
 * failure alike. The live viewport scene, camera, selection helpers,
 * timeline/playhead and editor history are never touched.
 *
 * Framing is computed once from the union of visible posed bounds across
 * every sampled frame (animated groups and scale included), so the camera
 * never pumps. The current editor heading/tilt become a fixed orthographic
 * camera; hidden parts and the shading toggle are preserved. Grid,
 * selection outlines and gizmos are editor objects that never enter the
 * export `DocumentScene`, so overlays are excluded by construction.
 *
 * Background handling: the capture always renders with a transparent clear;
 * solid backgrounds are composited by the GIF encoder, so anti-aliasing
 * edge blending is identical in both modes.
 */

import * as THREE from 'three'
import type { AnimationClip } from '../editor/animationTypes'
import {
  resolveClipTracks,
  sampleClipPose,
} from '../editor/animationPose'
import type { ProjectDocument } from '../editor/document'
import { DocumentScene } from '../viewport/sceneObjects'
import type { PoseOverrideMap } from '../viewport/meshGeometry'
import {
  planTurntableFraming,
  visiblePosedBounds,
  type TurntableFraming,
} from './turntableFraming'
import { flipRgbaRowsTopLeft } from './turntableRenderer'
import type { GifExportPlan } from './gifPlan'
import { StreamingGifEncoder, type GifRgbaFrame } from './gifEncoder'

/** One captured frame in top-left RGBA row order. */
export interface GifCapturedFrame {
  /** Authored clip frame that was sampled. */
  readonly frame: number
  readonly width: number
  readonly height: number
  readonly rgba: Uint8Array
}

/** Everything frozen when a GIF export starts. */
export interface GifCaptureSnapshot {
  readonly document: ProjectDocument
  readonly clip: AnimationClip
  readonly hiddenPartIds: ReadonlySet<string>
  /** Scene +Y rotation placing the model in the current editor view. */
  readonly headingDegrees: number
  /** Fixed camera tilt, using the editor viewport pitch convention. */
  readonly tiltDegrees: number
  readonly ditheredLighting: boolean
  readonly plan: GifExportPlan
}

export interface GifCaptureResult {
  readonly frames: readonly GifCapturedFrame[]
  readonly framing: TurntableFraming
}

export type GifExportProgress =
  | { readonly stage: 'capture'; readonly completed: number; readonly total: number }
  | { readonly stage: 'encode'; readonly completed: number; readonly total: number }

export interface GifRenderOptions {
  /** Cancel between frames. Resources are always released. */
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: GifExportProgress) => void
  /** Test seam, mirroring the turntable capture's renderer factory. */
  readonly rendererFactory?: (
    canvas: HTMLCanvasElement,
  ) => THREE.WebGLRenderer
}

function abortError(): Error {
  const error = new Error('GIF capture cancelled.')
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

function createCanvas(): HTMLCanvasElement {
  if (typeof document === 'undefined') {
    throw new Error('GIF capture requires a DOM canvas.')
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

/** Palette sampling bounds: long clips sample evenly spaced frames only. */
const MAX_PALETTE_SAMPLE_FRAMES = 64
const PALETTE_SAMPLE_PIXEL_BUDGET = 16_000_000

/**
 * Evenly spaced sample-frame indices used to build the global palette. The
 * total sampled RGBA stays near the ~16M pixel budget (about 64 MiB), so the
 * palette pass is bounded regardless of clip length.
 */
function paletteSampleIndices(plan: GifExportPlan): number[] {
  const pixelsPerFrame = plan.width * plan.height
  const budgetFrames = Math.max(
    1,
    Math.floor(PALETTE_SAMPLE_PIXEL_BUDGET / pixelsPerFrame),
  )
  const count = Math.min(
    plan.sampleFrames.length,
    MAX_PALETTE_SAMPLE_FRAMES,
    budgetFrames,
  )
  if (count <= 1) {
    return [0]
  }
  const last = plan.sampleFrames.length - 1
  const indices: number[] = []
  for (let sample = 0; sample < count; sample += 1) {
    indices.push(Math.round((sample * last) / (count - 1)))
  }
  return indices
}

interface GifCaptureSession {
  readonly framing: TurntableFraming
  /** Render one authored frame and return top-left RGBA pixels. */
  captureFrame(frame: number): Uint8Array
}

/**
 * One private capture session shared by the collecting and streaming entry
 * points: resolve the clip, fit one fixed camera from the union of posed
 * bounds, create the isolated renderer/target/scene, and dispose everything
 * on success, cancellation and failure. Poses are sampled on demand so no
 * per-frame pose array is retained.
 */
async function withGifCaptureSession<T>(
  snapshot: GifCaptureSnapshot,
  options: GifRenderOptions,
  body: (session: GifCaptureSession) => Promise<T>,
): Promise<T> {
  throwIfAborted(options.signal)

  if (!Number.isFinite(snapshot.headingDegrees)) {
    throw new RangeError(
      `GIF heading must be a finite number; received ${snapshot.headingDegrees}.`,
    )
  }
  if (!Number.isFinite(snapshot.tiltDegrees)) {
    throw new RangeError(
      `GIF tilt must be a finite number; received ${snapshot.tiltDegrees}.`,
    )
  }

  const { plan } = snapshot
  const tracks = resolveClipTracks(snapshot.document, snapshot.clip)
  const hiddenPartIds = new Set(snapshot.hiddenPartIds)

  const union = new THREE.Box3()
  for (const frame of plan.sampleFrames) {
    throwIfAborted(options.signal)
    const poses: PoseOverrideMap = sampleClipPose(tracks, frame)
    const bounds = visiblePosedBounds(snapshot.document, hiddenPartIds, poses)
    if (bounds === null) {
      throw new Error('Cannot export a GIF without visible parts.')
    }
    union.union(bounds)
  }

  const framing = planTurntableFraming({
    bounds: union,
    tiltDegrees: snapshot.tiltDegrees,
    anglesDegrees: [snapshot.headingDegrees],
    cellWidth: plan.width,
    cellHeight: plan.height,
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
    renderer.setPixelRatio(1)
    renderer.setSize(plan.width, plan.height, false)
    renderer.outputColorSpace = THREE.SRGBColorSpace
    renderer.setClearColor(0x000000, 0)

    renderTarget = new THREE.WebGLRenderTarget(plan.width, plan.height, {
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: true,
      stencilBuffer: false,
    })
    renderTarget.texture.colorSpace = THREE.SRGBColorSpace

    scene = new THREE.Scene()
    addFixedLights(scene)

    documentScene = new DocumentScene({
      ditheredLighting: snapshot.ditheredLighting,
      vertexSnap: false,
      instanceBatching: false,
    })
    documentScene.setHiddenPartIds(hiddenPartIds)
    documentScene.sync(
      snapshot.document,
      sampleClipPose(tracks, plan.sampleFrames[0]),
    )

    const pivotGroup = new THREE.Group()
    pivotGroup.name = 'GifCapturePivot'
    pivotGroup.position.copy(framing.pivot)
    pivotGroup.rotation.y = THREE.MathUtils.degToRad(snapshot.headingDegrees)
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

    // D04: supply the D03 grain frame from the actual fixed raster
    // camera and this GIF's individual cell height (pixel ratio is 1),
    // exactly as the editor pushes its logical viewport height. The
    // camera is fixed across every sampled pose, so one push suffices;
    // poses change only rest-frame part matrices, never the frame.
    // Captured frames stay pre-palette RGBA (palette quantization happens
    // only inside the encoder), so they are the pixels parity checks use.
    documentScene.setLightingFrame(camera, plan.height)

    const bottomUp = new Uint8Array(plan.width * plan.height * 4)
    const activeDocumentScene = documentScene
    const activeRenderTarget = renderTarget
    const activeScene = scene

    const session: GifCaptureSession = {
      framing,
      captureFrame(frame: number): Uint8Array {
        activeDocumentScene.applyPose(
          snapshot.document,
          sampleClipPose(tracks, frame),
        )
        pivotGroup.updateMatrixWorld(true)

        renderer.setRenderTarget(activeRenderTarget)
        renderer.clear(true, true, true)
        renderer.render(activeScene, camera)
        renderer.readRenderTargetPixels(
          activeRenderTarget,
          0,
          0,
          plan.width,
          plan.height,
          bottomUp,
        )

        return flipRgbaRowsTopLeft(bottomUp, plan.width, plan.height)
      },
    }

    return await body(session)
  } finally {
    renderer.setRenderTarget(null)
    documentScene?.dispose()
    renderTarget?.dispose()
    renderer.dispose()
    renderer.forceContextLoss()
    scene?.clear()
  }
}

/**
 * Capture every planned sample frame. Clip resolution and union-bounds
 * framing happen before the renderer is created, so invalid clips and
 * empty/all-hidden scenes reject without allocating GPU resources.
 */
export async function captureAnimationGifFrames(
  snapshot: GifCaptureSnapshot,
  options: GifRenderOptions = {},
): Promise<GifCaptureResult> {
  return withGifCaptureSession(snapshot, options, async (session) => {
    const { plan } = snapshot
    const total = plan.sampleFrames.length
    const frames: GifCapturedFrame[] = []

    for (let index = 0; index < total; index += 1) {
      throwIfAborted(options.signal)

      frames.push({
        frame: plan.sampleFrames[index],
        width: plan.width,
        height: plan.height,
        rgba: session.captureFrame(plan.sampleFrames[index]),
      })
      options.onProgress?.({
        stage: 'capture',
        completed: index + 1,
        total,
      })

      // Cancellation between frames, mirroring the turntable capture.
      await nextTask()
    }

    throwIfAborted(options.signal)

    return { frames, framing: session.framing }
  })
}

/**
 * Streaming capture + encode in one cancellable pipeline. The palette is
 * sampled from evenly spaced frames, then every frame is captured, encoded
 * and discarded in turn, so resident pixel memory stays near one frame plus
 * the bounded palette sample. The encoded bytes are the exact preview/save
 * payload; nothing is published if the signal fires or the document changed
 * (the caller owns staleness guards).
 */
export async function exportAnimationGif(
  snapshot: GifCaptureSnapshot,
  options: GifRenderOptions = {},
): Promise<Uint8Array> {
  return withGifCaptureSession(snapshot, options, async (session) => {
    const { plan } = snapshot
    const total = plan.sampleFrames.length

    const paletteSamples: GifRgbaFrame[] = []
    for (const sampleIndex of paletteSampleIndices(plan)) {
      throwIfAborted(options.signal)
      paletteSamples.push({
        rgba: session.captureFrame(plan.sampleFrames[sampleIndex]),
        width: plan.width,
        height: plan.height,
        delayCs: plan.delaysCs[sampleIndex],
      })
      await nextTask()
    }
    throwIfAborted(options.signal)

    const encoder = new StreamingGifEncoder(paletteSamples, {
      repeat: plan.repeat,
      transparent: plan.background.kind === 'transparent',
      ...(plan.background.kind === 'solid'
        ? { background: plan.background.color }
        : {}),
      signal: options.signal,
    })
    // The palette is built; release the sampled RGBA frames before the full
    // capture pass so only one live frame is held at a time.
    paletteSamples.length = 0

    for (let index = 0; index < total; index += 1) {
      throwIfAborted(options.signal)

      const rgba = session.captureFrame(plan.sampleFrames[index])
      options.onProgress?.({ stage: 'capture', completed: index + 1, total })

      throwIfAborted(options.signal)
      encoder.encodeFrame({
        rgba,
        width: plan.width,
        height: plan.height,
        delayCs: plan.delaysCs[index],
      })
      options.onProgress?.({ stage: 'encode', completed: index + 1, total })

      // Yield between frames so cancellation and UI updates stay responsive.
      await nextTask()
    }

    throwIfAborted(options.signal)
    return encoder.finish()
  })
}
