/**
 * Editor renderer creation options (R13).
 *
 * WebGL `antialias` is fixed when the GL context is created, so the editor
 * surface cannot honour a changed presentation value in place: the Viewport
 * keys its renderer/scene effect on the resolved value, recreating a fresh
 * canvas/context (and rebuilding the scene from props) whenever it flips —
 * on toggle and on project reopen in the same session alike. Omitted means
 * the legacy default (`true`), so omitted ≡ explicit true never recreates.
 */

/** Resolve the saved presentation value to the legacy-inclusive boolean. */
export function resolveEditorAntialias(
  antialias: boolean | undefined,
): boolean {
  return antialias ?? true
}

/** Options handed to `THREE.WebGLRenderer` at creation; AA is the only variable part. */
export function editorRendererCreationOptions(antialias: boolean | undefined): {
  antialias: boolean
  alpha: true
  powerPreference: 'high-performance'
} {
  return {
    antialias: resolveEditorAntialias(antialias),
    alpha: true,
    powerPreference: 'high-performance',
  }
}

/**
 * Whether the resolved creation attribute changed between renders — the
 * condition under which the Viewport's keyed effect tears the old renderer
 * down and creates a fresh one with the new attribute.
 */
export function shouldRecreateEditorRenderer(
  previous: boolean | undefined,
  next: boolean | undefined,
): boolean {
  return resolveEditorAntialias(previous) !== resolveEditorAntialias(next)
}

import * as THREE from 'three'
import type {
  NamedCameraRecord,
  ProjectDocument,
  Vec3,
} from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import { planGifExport, type GifExportPlan } from '../export/gifPlan'
import type { GifCaptureSnapshot } from '../export/gifRenderer'
import {
  shotSourceKey,
  type ShotCameraPose,
  type ShotSource,
} from '../export/shotResolution'

/* ------------------------------------------------------------------------
 * FL8.6 camera helpers
 * ---------------------------------------------------------------------- */

/** Flat world-space segment list (pairs of xyz triples) for one camera frustum. */
export interface CameraHelperFrustum {
  readonly cameraId: string
  readonly segments: readonly number[]
  /** Eye-to-target aim line: [eye xyz, target xyz]. */
  readonly aimLine: readonly number[]
  readonly target: Vec3
  readonly position: Vec3
}

function finiteVec(value: Vec3 | undefined): boolean {
  return (
    value !== undefined &&
    [value.x, value.y, value.z].every(Number.isFinite)
  )
}

/**
 * Build a wireframe camera frustum and aim line in world space from a saved
 * camera record. Returns null for an invalid/degenerate pose or lens so
 * helper geometry never produces NaN or draws a bogus camera.
 */
export function buildCameraHelperFrustum(
  record: NamedCameraRecord,
  aspect = 16 / 9,
): CameraHelperFrustum | null {
  if (!finiteVec(record.position) || !finiteVec(record.target)) return null
  if (!(Number.isFinite(aspect) && aspect > 0)) return null
  const eye = new THREE.Vector3(
    record.position.x,
    record.position.y,
    record.position.z,
  )
  const target = new THREE.Vector3(
    record.target.x,
    record.target.y,
    record.target.z,
  )
  const offset = target.clone().sub(eye)
  const distance = offset.length()
  if (!(distance > 1e-9) || !Number.isFinite(distance)) return null
  const forward = offset.clone().divideScalar(distance)
  const upInput = record.up === undefined
    ? new THREE.Vector3(0, 1, 0)
    : new THREE.Vector3(record.up.x, record.up.y, record.up.z)
  if (!finiteVec(record.up ?? { x: 0, y: 1, z: 0 })) return null
  if (!(upInput.length() > 1e-9)) return null
  upInput.normalize()
  const right = new THREE.Vector3().crossVectors(forward, upInput)
  if (!(right.length() > 1e-9)) return null
  right.normalize()
  const up = new THREE.Vector3().crossVectors(right, forward).normalize()

  const projection = record.projection
    ?? (record.orthoHeight !== undefined ? 'orthographic' : 'perspective')
  let halfHeight: number
  if (projection === 'orthographic') {
    const orthoHeight = record.orthoHeight ?? Math.max(1, distance * 0.5)
    if (!(Number.isFinite(orthoHeight) && orthoHeight > 0)) return null
    halfHeight = orthoHeight / 2
  } else {
    const fov = record.fovDegrees ?? 45
    if (!(Number.isFinite(fov) && fov > 0 && fov < 180)) return null
    halfHeight = Math.tan(THREE.MathUtils.degToRad(fov) / 2)
  }
  const near = Math.max(0.01, distance * 0.08)
  const far = Math.max(distance * 1.6, near * 2)
  const depthHalf = (depth: number): number =>
    projection === 'orthographic' ? halfHeight : depth * halfHeight
  const corner = (depth: number, sx: number, sy: number): number[] => {
    const hh = depthHalf(depth)
    const hw = hh * aspect
    const point = eye
      .clone()
      .addScaledVector(forward, depth)
      .addScaledVector(right, sx * hw)
      .addScaledVector(up, sy * hh)
    return [point.x, point.y, point.z]
  }
  const nearCorners = [
    corner(near, -1, -1),
    corner(near, 1, -1),
    corner(near, 1, 1),
    corner(near, -1, 1),
  ]
  const farCorners = [
    corner(far, -1, -1),
    corner(far, 1, -1),
    corner(far, 1, 1),
    corner(far, -1, 1),
  ]
  const segments: number[] = []
  const addSegment = (a: readonly number[], b: readonly number[]): void => {
    segments.push(a[0]!, a[1]!, a[2]!, b[0]!, b[1]!, b[2]!)
  }
  for (let index = 0; index < 4; index += 1) {
    addSegment(nearCorners[index]!, nearCorners[(index + 1) % 4]!)
    addSegment(farCorners[index]!, farCorners[(index + 1) % 4]!)
    addSegment(nearCorners[index]!, farCorners[index]!)
  }
  return {
    cameraId: record.id,
    segments,
    aimLine: [
      eye.x,
      eye.y,
      eye.z,
      target.x,
      target.y,
      target.z,
    ],
    target: { x: target.x, y: target.y, z: target.z },
    position: { x: eye.x, y: eye.y, z: eye.z },
  }
}

/** Why a camera target handle cannot be edited right now, or null if allowed. */
export type CameraTargetEditBlock =
  | 'camera-mode-off'
  | 'helpers-hidden'
  | 'camera-missing'
  | 'camera-locked'
  | 'editing'
  | 'stale-revision'

export interface CameraTargetEditPolicyInput {
  readonly cameraMode: boolean
  readonly helpersVisible: boolean
  readonly record: NamedCameraRecord | undefined
  readonly sessionIsEditing: boolean
  readonly baselineRevision: number
  readonly currentRevision: number
  readonly baselineGeneration: number
  readonly currentGeneration: number
}

/**
 * Gate an editable camera target handle: helpers stay out of picks outside
 * camera mode, and locked cameras or a stale document revision reject the
 * edit before a command is planned.
 */
export function cameraTargetEditBlock(
  input: CameraTargetEditPolicyInput,
): CameraTargetEditBlock | null {
  if (!input.cameraMode) return 'camera-mode-off'
  if (!input.helpersVisible) return 'helpers-hidden'
  if (input.record === undefined) return 'camera-missing'
  if (input.record.locked === true) return 'camera-locked'
  if (input.sessionIsEditing) return 'editing'
  if (
    input.baselineRevision !== input.currentRevision ||
    input.baselineGeneration !== input.currentGeneration
  ) {
    return 'stale-revision'
  }
  return null
}

/** Camera/view inputs used to convert target-handle screen drag to world. */
export interface CameraTargetDragView {
  readonly cameraPosition: Vec3
  readonly target: Vec3
  readonly right: Vec3
  readonly up: Vec3
  readonly viewportHeight: number
  readonly projection: 'perspective' | 'orthographic'
  readonly fovDegrees?: number
  readonly orthoHeight?: number
}

/**
 * Translate a camera target in the screen plane of the active editor camera:
 * dragging right moves the target along camera right, dragging down moves it
 * down screen. Unit depth is the current eye-to-target distance; orthographic
 * views use orthoHeight/viewportHeight so pixel motion matches zoom exactly.
 */
export function translateCameraTargetDrag(
  original: Vec3,
  deltaXPx: number,
  deltaYPx: number,
  view: CameraTargetDragView,
): Vec3 | null {
  if (!finiteVec(original) || !finiteVec(view.cameraPosition)) return null
  if (!finiteVec(view.target) || !finiteVec(view.right)) return null
  if (!finiteVec(view.up)) return null
  if (
    !Number.isFinite(deltaXPx) ||
    !Number.isFinite(deltaYPx) ||
    !(Number.isFinite(view.viewportHeight) && view.viewportHeight > 0)
  ) {
    return null
  }
  const right = new THREE.Vector3(view.right.x, view.right.y, view.right.z)
  const up = new THREE.Vector3(view.up.x, view.up.y, view.up.z)
  if (!(right.length() > 1e-9) || !(up.length() > 1e-9)) return null
  right.normalize()
  up.normalize()
  let worldPerPixel: number
  if (view.projection === 'orthographic') {
    const height = view.orthoHeight
    if (height === undefined || !(Number.isFinite(height) && height > 0)) {
      return null
    }
    worldPerPixel = height / view.viewportHeight
  } else {
    const fov = view.fovDegrees ?? 45
    if (!(Number.isFinite(fov) && fov > 0 && fov < 180)) return null
    const eye = new THREE.Vector3(
      view.cameraPosition.x,
      view.cameraPosition.y,
      view.cameraPosition.z,
    )
    const target = new THREE.Vector3(
      view.target.x,
      view.target.y,
      view.target.z,
    )
    const depth = eye.distanceTo(target)
    if (!(depth > 1e-9) || !Number.isFinite(depth)) return null
    worldPerPixel =
      (2 * depth * Math.tan(THREE.MathUtils.degToRad(fov) / 2)) /
      view.viewportHeight
  }
  const moved = new THREE.Vector3(
    original.x,
    original.y,
    original.z,
  )
    .addScaledVector(right, deltaXPx * worldPerPixel)
    .addScaledVector(up, -deltaYPx * worldPerPixel)
  if (![moved.x, moved.y, moved.z].every(Number.isFinite)) return null
  return { x: moved.x, y: moved.y, z: moved.z }
}

/* ------------------------------------------------------------------------
 * FL8.6 output monitor model and bounded preview controller
 * ---------------------------------------------------------------------- */

/** Monitor long-side pixel cap for interactive lower-resolution preview. */
export const OUTPUT_MONITOR_MAX_LONG_SIDE = 384
/** Interactive output-monitor refresh cap (12 Hz). */
export const OUTPUT_MONITOR_MAX_HZ = 12

/** Resolve an output gate proportionally inside the 384px monitor long side. */
export function outputMonitorGate(gate: {
  readonly width: number
  readonly height: number
}): { readonly width: number; readonly height: number } {
  if (
    !Number.isFinite(gate.width) ||
    !Number.isFinite(gate.height) ||
    gate.width <= 0 ||
    gate.height <= 0
  ) {
    throw new RangeError('Output monitor gate must be finite and positive.')
  }
  const requestedLongSide = Math.max(gate.width, gate.height)
  if (requestedLongSide <= OUTPUT_MONITOR_MAX_LONG_SIDE) {
    return {
      width: Math.max(1, Math.round(gate.width)),
      height: Math.max(1, Math.round(gate.height)),
    }
  }
  const scale = OUTPUT_MONITOR_MAX_LONG_SIDE / requestedLongSide
  return {
    width: Math.max(1, Math.round(gate.width * scale)),
    height: Math.max(1, Math.round(gate.height * scale)),
  }
}

export interface OutputMonitorKeyInput {
  readonly source: ShotSource
  /** Frozen viewport pose when source.kind === 'viewport'. */
  readonly viewportPose?: ShotCameraPose | null
  readonly gate: { readonly width: number; readonly height: number }
  readonly revision: number
  readonly generation?: number
  readonly playhead: { readonly clipId: string | null; readonly frame: number }
}

function shotSourceIdentity(
  source: ShotSource,
  viewportPose?: ShotCameraPose | null,
): string {
  if (source.kind === 'camera') {
    return `camera:${source.cameraId}:${source.animated === true ? 'animated' : 'static'}`
  }
  if (source.kind === 'viewport') {
    const pose = viewportPose ?? source.pose
    return `viewport:${pose.position.x},${pose.position.y},${pose.position.z}|${pose.target.x},${pose.target.y},${pose.target.z}|${pose.up?.x ?? 0},${pose.up?.y ?? 1},${pose.up?.z ?? 0}|${pose.projection}|${pose.fovDegrees ?? ''}|${pose.orthoHeight ?? ''}|${pose.shift?.x ?? 0},${pose.shift?.y ?? 0}`
  }
  return shotSourceKey(source)
}

/**
 * Request identity for the output monitor: output camera/source, output gate,
 * document revision/generation and playhead. Independent editor camera motion
 * never changes this key.
 */
export function outputMonitorKey(input: OutputMonitorKeyInput): string {
  const clip = input.playhead.clipId ?? ''
  return [
    'output-monitor',
    shotSourceIdentity(input.source, input.viewportPose),
    `${Math.round(input.gate.width)}x${Math.round(input.gate.height)}`,
    `r${input.revision}`,
    `g${input.generation ?? 0}`,
    `p:${clip}@${input.playhead.frame}`,
  ].join('|')
}

export interface OutputMonitorCaptureInput {
  readonly document: ProjectDocument
  readonly activeClip: AnimationClip | null
  readonly hiddenPartIds: ReadonlySet<string>
  readonly outputCameraId: string | null
  readonly viewportPose?: ShotCameraPose | null
  readonly gate: { readonly width: number; readonly height: number }
  readonly revision: number
  readonly generation: number
  readonly playhead: { readonly clipId: string | null; readonly frame: number }
  readonly ditheredLighting: boolean
}

export interface OutputMonitorCapture {
  readonly key: string
  readonly contextKey: string
  readonly revision: number
  readonly generation: number
  readonly frame: number
  readonly playhead: { readonly clipId: string | null; readonly frame: number }
  readonly outputGate: { readonly width: number; readonly height: number }
  readonly renderGate: { readonly width: number; readonly height: number }
  readonly source: ShotSource
  readonly plan: GifExportPlan
  readonly snapshot: GifCaptureSnapshot
}

export type OutputMonitorCaptureResult =
  | { readonly ok: true; readonly capture: OutputMonitorCapture }
  | { readonly ok: false; readonly error: string }

const SYNTHETIC_MONITOR_CLIP_ID = '__output-monitor-clip__'

/**
 * Build the clean capture snapshot for one output monitor request. The
 * preview resolves the same explicit output camera and output gate as export,
 * renders through the private lower-resolution gate (384px cap), and never
 * includes editor helper layers. The viewport source is a frozen pose, so
 * orbiting the editor does not move a monitor watching a saved output camera.
 */
export function buildOutputMonitorCapture(
  input: OutputMonitorCaptureInput,
): OutputMonitorCaptureResult {
  let renderGate: { width: number; height: number }
  try {
    renderGate = outputMonitorGate(input.gate)
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : 'Invalid output monitor gate.',
    }
  }
  let clip = input.activeClip
  let document = input.document
  if (clip === null) {
    clip = {
      id: SYNTHETIC_MONITOR_CLIP_ID,
      name: 'Output monitor',
      endFrame: 1,
      loop: false,
      tracks: [],
    }
    document = { ...input.document, clips: [...input.document.clips, clip] }
  }
  let source: ShotSource
  if (input.outputCameraId !== null) {
    const exists = (document.cameras ?? []).some(
      (camera) => camera.id === input.outputCameraId,
    )
    if (!exists) {
      return {
        ok: false,
        error: `Output camera "${input.outputCameraId}" no longer exists.`,
      }
    }
    source = { kind: 'camera', cameraId: input.outputCameraId }
  } else if (input.viewportPose !== null && input.viewportPose !== undefined) {
    source = {
      kind: 'viewport',
      pose: input.viewportPose,
      // Keep the pose frozen even if the caller later supplies another.
    }
  } else {
    return {
      ok: false,
      error: 'Select an Output camera or capture the current view to monitor.',
    }
  }
  const playhead = {
    clipId: input.playhead.clipId,
    frame: Number.isFinite(input.playhead.frame)
      ? Math.max(0, Math.round(input.playhead.frame))
      : 0,
  }
  const clampedFrame = Math.min(
    Math.max(0, Math.round(playhead.frame)),
    Math.max(0, Math.round(clip.endFrame)),
  )
  let plan: GifExportPlan
  try {
    plan = planGifExport(
      document,
      clip.id,
      {
        width: renderGate.width,
        height: renderGate.height,
        repeat: false,
        frameStep: 1,
      },
      input.hiddenPartIds,
    )
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : 'Cannot preview the output monitor.',
    }
  }
  const resolvedClip = plan.clip
  const frame = Math.min(clampedFrame, Math.max(0, resolvedClip.endFrame))
  const key = outputMonitorKey({
    source,
    viewportPose: source.kind === 'viewport' ? source.pose : null,
    gate: input.gate,
    revision: input.revision,
    generation: input.generation,
    playhead,
  })
  const hidden = [...input.hiddenPartIds].sort().join(',')
  const contextKey = [
    'output-monitor-context',
    shotSourceIdentity(source, source.kind === 'viewport' ? source.pose : null),
    `${renderGate.width}x${renderGate.height}`,
    `r${input.revision}`,
    `g${input.generation}`,
    `c${resolvedClip.id}:${resolvedClip.endFrame}`,
    `h${hidden}`,
    `d${input.ditheredLighting ? 1 : 0}`,
  ].join('|')
  const snapshot: GifCaptureSnapshot = {
    document,
    clip: resolvedClip,
    hiddenPartIds: input.hiddenPartIds,
    headingDegrees: 0,
    tiltDegrees: 0,
    ditheredLighting: input.ditheredLighting,
    plan,
    source,
  }
  return {
    ok: true,
    capture: {
      key,
      contextKey,
      revision: input.revision,
      generation: input.generation,
      frame,
      playhead,
      outputGate: {
        width: Math.round(input.gate.width),
        height: Math.round(input.gate.height),
      },
      renderGate,
      source,
      plan,
      snapshot,
    },
  }
}

/** Minimal capture session consumed by the monitor controller. */
export interface OutputMonitorSession {
  captureFrame(frame: number): Uint8Array | Promise<Uint8Array>
  dispose(): void
}

export interface OutputMonitorRequest<TContext = unknown> {
  readonly key: string
  readonly contextKey: string
  readonly context: TContext
  readonly frame: number
  readonly width: number
  readonly height: number
  readonly revision: number
  readonly generation: number
}

export interface OutputMonitorPreview<TContext = unknown> {
  readonly request: OutputMonitorRequest<TContext>
  readonly rgba: Uint8Array
}

export interface OutputMonitorControllerOptions<TContext> {
  readonly openSession: (
    request: OutputMonitorRequest<TContext>,
    signal: AbortSignal,
  ) => Promise<OutputMonitorSession>
  readonly onPreview: (preview: OutputMonitorPreview<TContext>) => void
  readonly onError?: (
    error: unknown,
    request: OutputMonitorRequest<TContext> | null,
  ) => void
  readonly onStateChange?: () => void
  readonly now?: () => number
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
  readonly maxHz?: number
}

export interface OutputMonitorStats {
  readonly active: boolean
  readonly pending: boolean
  readonly visible: boolean
  readonly starts: number
  readonly framesPublished: number
  readonly sessionsOpened: number
  readonly sessionsDisposed: number
  readonly staleDiscarded: number
  readonly skippedHidden: number
  readonly coalesced: number
}

interface ActiveMonitorRequest<TContext> {
  readonly request: OutputMonitorRequest<TContext>
  readonly controller: AbortController
  readonly token: number
}

interface OpenMonitorSession {
  readonly contextKey: string
  readonly promise: Promise<OutputMonitorSession>
  readonly token: number
}

/**
 * Bounded output-monitor preview controller.
 *
 * Guarantees: at most one active capture and one latest pending request
 * (rapid scrubs coalesce), starts are capped at 12 Hz, hidden previews skip
 * all work and release their session, stale revisions/contexts discard late
 * results, and close/project replacement dispose the private capture session
 * exactly once. A session is reused while only the playhead changes and is
 * replaced when the frozen context (output camera/gate/revision) changes.
 */
export class OutputMonitorController<TContext = unknown> {
  private readonly options: OutputMonitorControllerOptions<TContext>
  private readonly minIntervalMs: number
  private readonly now: () => number
  private readonly setTimer: (callback: () => void, delayMs: number) => unknown
  private readonly clearTimer: (handle: unknown) => void
  private visible = true
  private disposed = false
  private desired: OutputMonitorRequest<TContext> | null = null
  private queued: OutputMonitorRequest<TContext> | null = null
  private active: ActiveMonitorRequest<TContext> | null = null
  private session: {
    readonly contextKey: string
    readonly session: OutputMonitorSession
  } | null = null
  private opening: OpenMonitorSession | null = null
  private timer: unknown = null
  private lastStartAt = Number.NEGATIVE_INFINITY
  private token = 0
  private epoch = 0
  private starts = 0
  private framesPublished = 0
  private sessionsOpened = 0
  private sessionsDisposed = 0
  private staleDiscarded = 0
  private skippedHidden = 0
  private coalesced = 0
  private idleWaiters: Array<() => void> = []

  constructor(options: OutputMonitorControllerOptions<TContext>) {
    this.options = options
    const maxHz =
      options.maxHz !== undefined && Number.isFinite(options.maxHz)
        ? Math.max(1, options.maxHz)
        : OUTPUT_MONITOR_MAX_HZ
    this.minIntervalMs = 1000 / maxHz
    this.now = options.now ?? (() => Date.now())
    this.setTimer =
      options.setTimer ??
      ((callback, delayMs) =>
        globalThis.setTimeout(callback, delayMs) as unknown)
    this.clearTimer =
      options.clearTimer ??
      ((handle) =>
        globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>))
  }

  get stats(): OutputMonitorStats {
    return {
      active: this.active !== null,
      pending: this.queued !== null,
      visible: this.visible,
      starts: this.starts,
      framesPublished: this.framesPublished,
      sessionsOpened: this.sessionsOpened,
      sessionsDisposed: this.sessionsDisposed,
      staleDiscarded: this.staleDiscarded,
      skippedHidden: this.skippedHidden,
      coalesced: this.coalesced,
    }
  }

  /** Submit the latest desired preview; caught by coalescing while busy. */
  request(request: OutputMonitorRequest<TContext>): void {
    if (this.disposed) return
    if (!this.visible) {
      this.skippedHidden += 1
      this.desired = request
      this.emit()
      return
    }
    const active = this.active
    if (active !== null) {
      if (
        active.request.key === request.key &&
        active.request.contextKey === request.contextKey
      ) {
        return
      }
      if (active.request.contextKey !== request.contextKey) {
        // New frozen context: abort the old capture and queue only latest.
        active.controller.abort()
        this.queued = request
        this.desired = request
        this.emit()
        return
      }
      if (this.queued !== null) {
        this.coalesced += 1
      }
      this.queued = request
      this.desired = request
      this.emit()
      return
    }
    if (
      this.queued !== null &&
      this.queued.key !== request.key
    ) {
      this.coalesced += 1
    }
    this.queued = request
    this.desired = request
    this.emit()
    this.maybeStart()
  }

  /** Suspend work while hidden and resume with the latest desired request. */
  setVisible(visible: boolean): void {
    if (this.disposed || this.visible === visible) return
    this.visible = visible
    if (!visible) {
      this.clearScheduled()
      this.queued = null
      if (this.active !== null) {
        this.active.controller.abort()
      }
      this.disposeSession()
      this.skippedHidden += 1
      this.emit()
      return
    }
    if (this.desired !== null) {
      this.queued = this.desired
      this.maybeStart()
    }
    this.emit()
  }

  /** Drop pending work and release the capture session; reusable afterwards. */
  reset(): void {
    if (this.disposed) return
    this.epoch += 1
    this.clearScheduled()
    this.active?.controller.abort()
    this.active = null
    this.queued = null
    this.desired = null
    this.disposeSession()
    this.emit()
    this.notifyIdle()
  }

  /** Permanently release resources (monitor close / project replacement). */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.epoch += 1
    this.clearScheduled()
    this.active?.controller.abort()
    this.active = null
    this.queued = null
    this.desired = null
    this.disposeSession()
    this.emit()
    this.notifyIdle()
  }

  /** Resolve once no capture is active or queued. */
  whenIdle(): Promise<void> {
    if (this.active === null && this.queued === null && this.timer === null) {
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve)
    })
  }

  private emit(): void {
    this.options.onStateChange?.()
  }

  private notifyIdle(): void {
    if (this.active !== null || this.queued !== null || this.timer !== null) {
      return
    }
    const waiters = this.idleWaiters
    this.idleWaiters = []
    for (const resolve of waiters) resolve()
  }

  private clearScheduled(): void {
    if (this.timer !== null) {
      this.clearTimer(this.timer)
      this.timer = null
    }
  }

  private disposeSession(): void {
    const session = this.session
    this.session = null
    if (this.opening !== null) {
      this.opening = null
    }
    if (session !== null) {
      this.sessionsDisposed += 1
      try {
        session.session.dispose()
      } catch {
        // Disposal is best-effort; stale resources stay released.
      }
    }
  }

  private maybeStart(): void {
    if (
      this.disposed ||
      !this.visible ||
      this.active !== null ||
      this.queued === null
    ) {
      if (this.active === null && this.queued === null) this.notifyIdle()
      return
    }
    if (this.timer !== null) return
    const elapsed = this.now() - this.lastStartAt
    if (elapsed < this.minIntervalMs) {
      const delay = Math.max(1, Math.ceil(this.minIntervalMs - elapsed))
      this.timer = this.setTimer(() => {
        this.timer = null
        this.maybeStart()
      }, delay)
      return
    }
    const request = this.queued
    this.queued = null
    const token = ++this.token
    const controller = new AbortController()
    const active: ActiveMonitorRequest<TContext> = {
      request,
      controller,
      token,
    }
    this.active = active
    this.lastStartAt = this.now()
    this.starts += 1
    this.emit()
    void this.run(active)
  }

  private isActiveCurrent(active: ActiveMonitorRequest<TContext>): boolean {
    return (
      !this.disposed &&
      this.active === active &&
      !active.controller.signal.aborted
    )
  }

  private async ensureSession(
    active: ActiveMonitorRequest<TContext>,
  ): Promise<OutputMonitorSession | null> {
    const request = active.request
    if (
      this.session !== null &&
      this.session.contextKey === request.contextKey
    ) {
      return this.session.session
    }
    if (
      this.opening !== null &&
      this.opening.contextKey === request.contextKey
    ) {
      return this.opening.promise
    }
    this.disposeSession()
    const token = ++this.token
    const opening = Promise.resolve().then(() =>
      this.options.openSession(request, active.controller.signal),
    )
    this.opening = {
      contextKey: request.contextKey,
      promise: opening,
      token,
    }
    try {
      const session = await opening
      if (
        !this.isActiveCurrent(active) ||
        this.opening?.token !== token ||
        request.contextKey !== active.request.contextKey
      ) {
        if (this.opening?.token === token) this.opening = null
        try {
          session.dispose()
        } catch {
          // ignore late-session disposal
        }
        return null
      }
      this.opening = null
      this.session = { contextKey: request.contextKey, session }
      this.sessionsOpened += 1
      return session
    } catch (error) {
      if (this.opening?.token === token) this.opening = null
      throw error
    }
  }

  private async run(active: ActiveMonitorRequest<TContext>): Promise<void> {
    const request = active.request
    const epoch = this.epoch
    try {
      const session = await this.ensureSession(active)
      if (session === null || !this.isActiveCurrent(active)) {
        return
      }
      const rgba = await session.captureFrame(request.frame)
      if (
        !this.isActiveCurrent(active) ||
        this.epoch !== epoch ||
        active.controller.signal.aborted ||
        (this.queued !== null && this.queued.key !== request.key) ||
        (this.queued !== null &&
          this.queued.contextKey !== request.contextKey)
      ) {
        this.staleDiscarded += 1
        return
      }
      this.framesPublished += 1
      this.options.onPreview({ request, rgba })
    } catch (error) {
      if (
        this.isActiveCurrent(active) &&
        !active.controller.signal.aborted
      ) {
        this.options.onError?.(error, request)
      } else {
        this.staleDiscarded += 1
      }
    } finally {
      if (this.active === active) {
        this.active = null
        if (
          this.epoch !== epoch ||
          !this.visible
        ) {
          this.disposeSession()
        }
        this.emit()
        if (this.queued !== null && this.visible && !this.disposed) {
          this.maybeStart()
        } else {
          this.notifyIdle()
        }
      }
    }
  }
}
