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
import { encodeGif, type GifRgbaFrame } from './gifEncoder'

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

/**
 * Capture every planned sample frame. Clip resolution and union-bounds
 * framing happen before the renderer is created, so invalid clips and
 * empty/all-hidden scenes reject without allocating GPU resources.
 */
export async function captureAnimationGifFrames(
  snapshot: GifCaptureSnapshot,
  options: GifRenderOptions = {},
): Promise<GifCaptureResult> {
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

  const posesByFrame: PoseOverrideMap[] = []
  const union = new THREE.Box3()
  for (const frame of plan.sampleFrames) {
    const poses = sampleClipPose(tracks, frame)
    posesByFrame.push(poses)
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
    })
    documentScene.setHiddenPartIds(hiddenPartIds)
    documentScene.sync(snapshot.document, posesByFrame[0])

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

    const frames: GifCapturedFrame[] = []
    const bottomUp = new Uint8Array(plan.width * plan.height * 4)

    for (let index = 0; index < plan.sampleFrames.length; index += 1) {
      throwIfAborted(options.signal)

      documentScene.applyPose(snapshot.document, posesByFrame[index])
      pivotGroup.updateMatrixWorld(true)

      renderer.setRenderTarget(renderTarget)
      renderer.clear(true, true, true)
      renderer.render(scene, camera)
      renderer.readRenderTargetPixels(
        renderTarget,
        0,
        0,
        plan.width,
        plan.height,
        bottomUp,
      )

      frames.push({
        frame: plan.sampleFrames[index],
        width: plan.width,
        height: plan.height,
        rgba: flipRgbaRowsTopLeft(bottomUp, plan.width, plan.height),
      })
      options.onProgress?.({
        stage: 'capture',
        completed: index + 1,
        total: plan.sampleFrames.length,
      })

      // Cancellation between frames, mirroring the turntable capture.
      await nextTask()
    }

    throwIfAborted(options.signal)

    return { frames, framing }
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
 * Capture + encode in one cancellable pipeline. The encoded bytes are the
 * exact preview/save payload; nothing is published if the signal fires or
 * the document changed (the caller owns staleness guards).
 */
export async function exportAnimationGif(
  snapshot: GifCaptureSnapshot,
  options: GifRenderOptions = {},
): Promise<Uint8Array> {
  const { frames } = await captureAnimationGifFrames(snapshot, options)
  const { plan } = snapshot
  throwIfAborted(options.signal)

  const rgbaFrames: GifRgbaFrame[] = frames.map((frame, index) => ({
    rgba: frame.rgba,
    width: frame.width,
    height: frame.height,
    delayCs: plan.delaysCs[index],
  }))

  return encodeGif(rgbaFrames, {
    repeat: plan.repeat,
    transparent: plan.background.kind === 'transparent',
    ...(plan.background.kind === 'solid'
      ? { background: plan.background.color }
      : {}),
    signal: options.signal,
    onFrameEncoded: (completed, total) =>
      options.onProgress?.({ stage: 'encode', completed, total }),
  })
}
