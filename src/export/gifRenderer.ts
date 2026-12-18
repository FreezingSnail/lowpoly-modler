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
import type {
  GifExportPlan,
} from './gifPlan'
import { StreamingGifEncoder, type GifRgbaFrame } from './gifEncoder'
import {
  resolveShotSourceCamera,
  type ResolvedShotCamera,
  type ShotSource,
} from './shotResolution'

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
  /**
   * Selected shot source. Omitted or `{ kind: 'fit' }` keeps the legacy
   * union-bounds orthographic fit. Explicit viewport/named sources render in
   * world space with no pivot or union fit.
   */
  readonly source?: ShotSource
}

export interface GifCaptureResult {
  readonly frames: readonly GifCapturedFrame[]
  readonly framing: TurntableFraming
  /** Resolved explicit world-space camera, or null for legacy Fit. */
  readonly shot: ResolvedShotCamera | null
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

/** Bound on compressed frames sampled for the approximate size estimate. */
export const MAX_GIF_ESTIMATE_SAMPLE_FRAMES = 8

/** Approximate encoded size from bounded compressed frames + container overhead. */
export interface GifSizeEstimate {
  /** Extrapolated total GIF bytes (approximate, excludes exact encode verification). */
  readonly bytes: number
  /** Header + global color table + optional loop extension bytes. */
  readonly headerBytes: number
  /** Trailer byte included in the estimate. */
  readonly trailerBytes: number
  /** Compressed bytes actually emitted by the sampled frames. */
  readonly sampledFrameBytes: number
  /** Number of compressed frames sampled (bounded). */
  readonly sampledFrames: number
  /** Total planned frames the average scales to. */
  readonly totalFrames: number
  /** Always approximate until an exact encode replaces it. */
  readonly approximate: true
}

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
  const scheduleSamples = plan.schedule.samples
  const count = Math.min(
    scheduleSamples.length,
    MAX_PALETTE_SAMPLE_FRAMES,
    budgetFrames,
  )
  if (count <= 1) {
    return [0]
  }
  const last = scheduleSamples.length - 1
  const indices: number[] = []
  for (let sample = 0; sample < count; sample += 1) {
    indices.push(Math.round((sample * last) / (count - 1)))
  }
  return indices
}

/** Bounded, evenly spaced sample indices for the compressed-memory size estimate. */
function estimateSampleIndices(plan: GifExportPlan): number[] {
  const total = plan.schedule.samples.length
  if (total <= 1) {
    return [0]
  }
  const count = Math.min(total, MAX_GIF_ESTIMATE_SAMPLE_FRAMES)
  const last = total - 1
  const indices: number[] = []
  for (let sample = 0; sample < count; sample += 1) {
    indices.push(Math.round((sample * last) / (count - 1)))
  }
  return indices
}

function planEncodeOptions(
  plan: GifExportPlan,
  signal: AbortSignal | undefined,
): {
  repeat: boolean
  transparent: boolean
  background?: readonly [number, number, number]
  paletteColors: number
  dither: boolean
  alphaPolicy: GifExportPlan['alphaPolicy']
  signal?: AbortSignal
} {
  return {
    repeat: plan.repeat,
    transparent: plan.background.kind === 'transparent',
    ...(plan.background.kind === 'solid'
      ? { background: plan.background.color }
      : {}),
    paletteColors: plan.paletteColors,
    dither: plan.dither,
    alphaPolicy: plan.alphaPolicy,
    ...(signal === undefined ? {} : { signal }),
  }
}

async function capturePaletteSamples(
  session: GifCaptureSession,
  plan: GifExportPlan,
  signal: AbortSignal | undefined,
): Promise<GifRgbaFrame[]> {
  const paletteSamples: GifRgbaFrame[] = []
  for (const sampleIndex of paletteSampleIndices(plan)) {
    throwIfAborted(signal)
    paletteSamples.push({
      rgba: session.captureFrame(scheduleSourceFrame(plan, sampleIndex)),
      width: plan.width,
      height: plan.height,
      delayCs: plan.delaysCs[sampleIndex],
    })
    await nextTask()
  }
  throwIfAborted(signal)
  return paletteSamples
}

/** Source frame of one schedule sample shared by palette and encode passes. */
function scheduleSourceFrame(plan: GifExportPlan, sampleIndex: number): number {
  const sample = plan.schedule.samples[sampleIndex]
  if (sample === undefined) {
    throw new RangeError(
      `GIF sample index ${sampleIndex} is out of range for ${plan.schedule.samples.length} scheduled samples.`,
    )
  }
  return sample.sourceFrame
}

/** Reusable private capture session with on-demand single-frame access. */
export interface GifCaptureSession {
  readonly framing: TurntableFraming
  readonly shot: ResolvedShotCamera | null
  /** Output gate width in pixels. */
  readonly width: number
  /** Output gate height in pixels. */
  readonly height: number
  /** Render one authored source frame into top-left RGBA pixels. */
  captureFrame(frame: number): Uint8Array
  /** Render one planned sample index (from the frozen plan's sample schedule). */
  captureSample(sampleIndex: number): Uint8Array
  /** Release the private renderer, target and scene. Idempotent. */
  dispose(): void
}

interface GifFitUnionCacheEntry {
  readonly document: ProjectDocument
  readonly hiddenPartIds: ReadonlySet<string>
  readonly union: THREE.Box3
}

/**
 * Fit union cache keyed by the frozen export plan. Draft preview sessions and
 * the encode session share the same plan object, so repeated opens across a
 * scrub reuse the union bounds computed for the first capture instead of
 * rescanning every sampled pose. The document identity and hidden-set
 * contents are checked so a reused plan object cannot serve stale bounds.
 */
const gifFitUnionCache = new WeakMap<GifExportPlan, GifFitUnionCacheEntry>()

function sameHiddenPartIds(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): boolean {
  if (left === right) {
    return true
  }
  if (left.size !== right.size) {
    return false
  }
  for (const id of left) {
    if (!right.has(id)) {
      return false
    }
  }
  return true
}

/** Metadata mirror of an explicit resolved camera for result compatibility. */
function framingFromResolvedShot(
  shot: ResolvedShotCamera,
  cellWidth: number,
  cellHeight: number,
): TurntableFraming {
  const aspect = cellWidth / cellHeight
  const dx = shot.position.x - shot.target.x
  const dy = shot.position.y - shot.target.y
  const dz = shot.position.z - shot.target.z
  const distance = Math.max(Math.hypot(dx, dy, dz), 1e-9)
  const halfHeight = shot.projection === 'orthographic'
    ? (shot.orthoHeight ?? 1) / 2
    : distance * Math.tan(THREE.MathUtils.degToRad((shot.fovDegrees ?? 45) / 2))
  const halfWidth = halfHeight * aspect
  const pivot = new THREE.Vector3(shot.target.x, shot.target.y, shot.target.z)
  const focus = pivot.clone()
  const cameraPosition = new THREE.Vector3(
    shot.position.x,
    shot.position.y,
    shot.position.z,
  )
  return {
    pivot,
    pixelsPerUnit: cellHeight / (2 * halfHeight),
    projectedCenterX: 0,
    projectedCenterY: 0,
    marginPixels: 0,
    cellWidth,
    cellHeight,
    halfWidth,
    halfHeight,
    near: shot.near,
    far: shot.far,
    cameraPosition,
    focus,
    anglesDegrees: [],
    projected: {
      minX: -halfWidth,
      maxX: halfWidth,
      minY: -halfHeight,
      maxY: halfHeight,
      width: halfWidth * 2,
      height: halfHeight * 2,
    },
  }
}

/**
 * One private capture session shared by draft preview, collecting and
 * streaming entry points: resolve the clip, resolve the explicit shot or fit
 * one fixed camera from the union of posed bounds, create the isolated
 * renderer/target/scene, and expose single-frame/sample access with explicit
 * disposal. Poses are sampled on demand so no per-frame pose array is
 * retained. Successful opens return ownership to the caller, who must dispose
 * on close, cancellation or project replacement; failed setup releases every
 * created resource before rethrowing.
 */
export async function openGifCaptureSession(
  snapshot: GifCaptureSnapshot,
  options: GifRenderOptions = {},
): Promise<GifCaptureSession> {
  throwIfAborted(options.signal)

  const { plan } = snapshot
  const source: ShotSource = snapshot.source ?? { kind: 'fit' }
  let explicitShot: ResolvedShotCamera | null = null
  let framing: TurntableFraming

  if (source.kind === 'fit') {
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
  }

  const tracks = resolveClipTracks(snapshot.document, snapshot.clip)
  const hiddenPartIds = new Set(snapshot.hiddenPartIds)

  if (source.kind === 'fit') {
    const cached = gifFitUnionCache.get(plan)
    let union: THREE.Box3
    if (
      cached !== undefined &&
      cached.document === snapshot.document &&
      sameHiddenPartIds(cached.hiddenPartIds, hiddenPartIds)
    ) {
      union = cached.union
    } else {
      union = new THREE.Box3()
      for (const sample of plan.schedule.samples) {
        throwIfAborted(options.signal)
        const poses: PoseOverrideMap = sampleClipPose(tracks, sample.sourceFrame)
        const bounds = visiblePosedBounds(snapshot.document, hiddenPartIds, poses)
        if (bounds === null) {
          throw new Error('Cannot export a GIF without visible parts.')
        }
        union.union(bounds)
      }
      gifFitUnionCache.set(plan, {
        document: snapshot.document,
        hiddenPartIds,
        union,
      })
    }

    framing = planTurntableFraming({
      bounds: union,
      tiltDegrees: snapshot.tiltDegrees,
      anglesDegrees: [snapshot.headingDegrees],
      cellWidth: plan.width,
      cellHeight: plan.height,
    })
  } else {
    // Resolve the explicit source before allocation: unknown camera ids,
    // invalid poses/lenses and frozen clip planes fail without GPU work.
    if (source.kind === 'camera') {
      const restBounds = visiblePosedBounds(
        snapshot.document,
        new Set<string>(),
        undefined,
      )
      explicitShot = resolveShotSourceCamera(source, {
        document: snapshot.document,
        width: plan.width,
        height: plan.height,
        ...(restBounds === null ? {} : { clipBounds: restBounds }),
      })
    } else {
      explicitShot = resolveShotSourceCamera(source, {
        document: snapshot.document,
        width: plan.width,
        height: plan.height,
      })
    }
    if (explicitShot === null) {
      throw new Error('Cannot resolve the selected GIF camera.')
    }
    // Preserve the all-hidden rejection without union-fitting the scene.
    for (const sample of plan.schedule.samples) {
      throwIfAborted(options.signal)
      const poses: PoseOverrideMap = sampleClipPose(tracks, sample.sourceFrame)
      const bounds = visiblePosedBounds(snapshot.document, hiddenPartIds, poses)
      if (bounds === null) {
        throw new Error('Cannot export a GIF without visible parts.')
      }
    }
    framing = framingFromResolvedShot(explicitShot, plan.width, plan.height)
  }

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
  let disposed = false

  const dispose = (): void => {
    if (disposed) {
      return
    }
    disposed = true
    renderer.setRenderTarget(null)
    documentScene?.dispose()
    renderTarget?.dispose()
    renderer.dispose()
    renderer.forceContextLoss()
    scene?.clear()
  }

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
      sampleClipPose(tracks, plan.schedule.samples[0].sourceFrame),
    )

    let pivotGroup: THREE.Group | null = null
    let camera: THREE.OrthographicCamera | THREE.PerspectiveCamera
    if (explicitShot === null) {
      pivotGroup = new THREE.Group()
      pivotGroup.name = 'GifCapturePivot'
      pivotGroup.position.copy(framing.pivot)
      pivotGroup.rotation.y = THREE.MathUtils.degToRad(snapshot.headingDegrees)
      documentScene.root.position.copy(framing.pivot).multiplyScalar(-1)
      pivotGroup.add(documentScene.root)
      scene.add(pivotGroup)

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
        THREE.MathUtils.degToRad(snapshot.tiltDegrees!),
        0,
        0,
        'YXZ',
      )
      camera.updateMatrixWorld(true)
      camera.updateProjectionMatrix()
    } else {
      // Explicit viewport/named shots stay in world space: no pivot group,
      // no heading rotation and no union-fit transform. Camera-relative
      // lighting reads this actual camera directly.
      documentScene.root.position.set(0, 0, 0)
      documentScene.root.rotation.set(0, 0, 0)
      scene.add(documentScene.root)
      camera = explicitShot.camera
    }

    const bottomUp = new Uint8Array(plan.width * plan.height * 4)
    const activeDocumentScene = documentScene
    const activeRenderTarget = renderTarget
    const activeScene = scene
    const activeCamera = camera
    const activePivotGroup = pivotGroup

    const captureFrame = (frame: number): Uint8Array => {
      if (disposed) {
        throw new Error('GIF capture session has been disposed.')
      }
      throwIfAborted(options.signal)
      activeDocumentScene.applyPose(
        snapshot.document,
        sampleClipPose(tracks, frame),
      )
      if (activePivotGroup !== null) {
        activePivotGroup.updateMatrixWorld(true)
      } else {
        activeDocumentScene.root.updateMatrixWorld(true)
      }
      // D04: supply the D03 grain frame from the actual raster camera
      // and this GIF's individual cell height (pixel ratio is 1),
      // refreshed for every capture so palette and frame passes share
      // the effective camera. Captured frames stay pre-palette RGBA.
      activeDocumentScene.setLightingFrame(activeCamera, plan.height)

      renderer.setRenderTarget(activeRenderTarget)
      renderer.clear(true, true, true)
      renderer.render(activeScene, activeCamera)
      renderer.readRenderTargetPixels(
        activeRenderTarget,
        0,
        0,
        plan.width,
        plan.height,
        bottomUp,
      )

      return flipRgbaRowsTopLeft(bottomUp, plan.width, plan.height)
    }

    return {
      framing,
      shot: explicitShot,
      width: plan.width,
      height: plan.height,
      captureFrame,
      captureSample(sampleIndex: number): Uint8Array {
        if (
          !Number.isSafeInteger(sampleIndex) ||
          sampleIndex < 0 ||
          sampleIndex >= plan.schedule.samples.length
        ) {
          throw new RangeError(
            `GIF sample index ${sampleIndex} is out of range for ${plan.schedule.samples.length} planned samples.`,
          )
        }
        return captureFrame(scheduleSourceFrame(plan, sampleIndex))
      },
      dispose,
    }
  } catch (error) {
    dispose()
    throw error
  }
}

/** Open a private capture session, run the body and always release resources. */
async function withGifCaptureSession<T>(
  snapshot: GifCaptureSnapshot,
  options: GifRenderOptions,
  body: (session: GifCaptureSession) => Promise<T>,
): Promise<T> {
  const session = await openGifCaptureSession(snapshot, options)
  try {
    return await body(session)
  } finally {
    session.dispose()
  }
}

/**
 * Render one authored source frame through a private capture session and
 * release it immediately. Uses the same frozen snapshot/plan resolution as
 * encode so draft pixels match the pre-encode frame exactly.
 */
export async function captureGifPreviewFrame(
  snapshot: GifCaptureSnapshot,
  frame: number,
  options: GifRenderOptions = {},
): Promise<GifCapturedFrame> {
  return withGifCaptureSession(snapshot, options, async (session) => ({
    frame,
    width: session.width,
    height: session.height,
    rgba: session.captureFrame(frame),
  }))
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
    const total = plan.schedule.samples.length
    const frames: GifCapturedFrame[] = []

    for (let index = 0; index < total; index += 1) {
      throwIfAborted(options.signal)
      const sourceFrame = scheduleSourceFrame(plan, index)

      frames.push({
        frame: sourceFrame,
        width: plan.width,
        height: plan.height,
        rgba: session.captureFrame(sourceFrame),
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

    return { frames, framing: session.framing, shot: session.shot }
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
    const total = plan.schedule.samples.length

    const paletteSamples = await capturePaletteSamples(
      session,
      plan,
      options.signal,
    )
    const encoder = new StreamingGifEncoder(
      paletteSamples,
      planEncodeOptions(plan, options.signal),
    )
    // The palette is built; release the sampled RGBA frames before the full
    // capture pass so only one live frame is held at a time.
    paletteSamples.length = 0

    for (let index = 0; index < total; index += 1) {
      throwIfAborted(options.signal)

      const rgba = session.captureFrame(scheduleSourceFrame(plan, index))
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

/**
 * Honest bounded size estimate: sample the palette and at most
 * `MAX_GIF_ESTIMATE_SAMPLE_FRAMES` evenly spaced compressed-frame encodings,
 * then extrapolate the average frame size across every planned frame and add
 * the actual GIF header/global table/loop extension plus trailer. The result
 * is always labeled approximate and is never a substitute for exact encoded
 * bytes; cancellation releases the private session and rejects AbortError.
 */
export async function estimateAnimationGifBytes(
  snapshot: GifCaptureSnapshot,
  options: GifRenderOptions = {},
): Promise<GifSizeEstimate> {
  return withGifCaptureSession(snapshot, options, async (session) => {
    const { plan } = snapshot
    const totalFrames = plan.schedule.samples.length
    const paletteSamples = await capturePaletteSamples(
      session,
      plan,
      options.signal,
    )
    const encoder = new StreamingGifEncoder(
      paletteSamples,
      planEncodeOptions(plan, options.signal),
    )
    paletteSamples.length = 0

    const sampleIndices = estimateSampleIndices(plan)
    for (let position = 0; position < sampleIndices.length; position += 1) {
      throwIfAborted(options.signal)
      const frameIndex = sampleIndices[position]
      const rgba = session.captureFrame(scheduleSourceFrame(plan, frameIndex))
      options.onProgress?.({
        stage: 'capture',
        completed: position + 1,
        total: sampleIndices.length,
      })
      throwIfAborted(options.signal)
      encoder.encodeFrame({
        rgba,
        width: plan.width,
        height: plan.height,
        delayCs: plan.delaysCs[frameIndex],
      })
      await nextTask()
    }
    throwIfAborted(options.signal)

    const sampledFrames = sampleIndices.length
    const sampledFrameBytes = encoder.encodedFrameByteLength
    const headerBytes = encoder.headerByteLength
    const trailerBytes = 1
    const estimatedFrameBytes = Math.round(
      (sampledFrameBytes / sampledFrames) * totalFrames,
    )
    return {
      bytes: headerBytes + trailerBytes + estimatedFrameBytes,
      headerBytes,
      trailerBytes,
      sampledFrameBytes,
      sampledFrames,
      totalFrames,
      approximate: true,
    }
  })
}
