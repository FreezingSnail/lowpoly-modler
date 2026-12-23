/**
 * Immutable live viewport frame receipts and query classification
 * (lowpoly-modler-4m0.12).
 *
 * `Viewport.tsx` captures one bounded receipt immediately after a completed
 * live `renderer.render` call. The editor host threads it through
 * `LiveEditorApiOptions.getViewportStats`; the `viewport-stats` inspection
 * query classifies that observation against the committed session revision
 * and project generation without forcing a redraw or mutating state.
 *
 * Live draw submissions are distinct from the model-only `export-budget`
 * estimate: these counters are what the open WebGL viewport actually
 * submitted on the last completed frame, never an FPS estimate.
 */

/** Active camera view identity captured with the receipt. */
export type ViewportCameraView =
  | 'perspective'
  | 'front'
  | 'side'
  | 'top'
  | null

/** Stable camera identity: one of the named views or `orbited`. */
export type ViewportCameraIdentity =
  | 'perspective'
  | 'front'
  | 'side'
  | 'top'
  | 'orbited'

export interface ViewportFrameCameraPose {
  position: { x: number; y: number; z: number }
  target: { x: number; y: number; z: number }
  aspect: number
  fovDegrees: number | null
  projection: 'perspective' | 'orthographic'
  orthoHeight: number | null
}

export interface ViewportFrameReceipt {
  /** Completed live render sequence in this viewport renderer instance. */
  frame: number
  /** Epoch milliseconds when the render completed. */
  timestamp: number
  /** Committed session revision supplied by the host at render time. */
  revision: number
  /** Project lifecycle generation supplied by the host at render time. */
  generation: number
  viewport: {
    cssWidth: number
    cssHeight: number
    pixelRatio: number
    bufferWidth: number
    bufferHeight: number
  }
  camera: {
    identity: ViewportCameraIdentity
    view: ViewportCameraView
    pose: ViewportFrameCameraPose
  }
  /** Active animation sample shown by the viewport, or null (rest/staging). */
  animation: {
    clipId: string
    frame: number
  } | null
  pass: {
    scope: 'viewport-scene'
    coverage: 'full-viewport'
    passes: number
    includes: string
    excludes: string
  }
  calls: number
  triangles: number
  lines: number
  points: number
}

export interface ViewportFrameReceiptInput {
  frame: number
  timestamp: number
  revision: number
  generation: number
  viewport: ViewportFrameReceipt['viewport']
  camera: {
    view: ViewportCameraView
    pose: {
      position: { x: number; y: number; z: number }
      target: { x: number; y: number; z: number }
      aspect: number
      fovDegrees?: number
      projection?: 'perspective' | 'orthographic'
      orthoHeight?: number
    }
  }
  animation: {
    clipId: string
    frame: number
  } | null
  pass: {
    passes: number
  }
  counters: {
    calls: number
    triangles: number
    lines: number
    points: number
  }
}

/** Observation returned by the editor host for `viewport-stats`. */
export interface ViewportStatsObservation {
  /** False only when a live renderer runtime is not available. */
  rendererAvailable: boolean
  /** Last completed live frame receipt, or null before the first one. */
  receipt: ViewportFrameReceipt | null
  /** True between canvas webglcontextlost and webglcontextrestored. */
  contextLost: boolean
  /** Number of webglcontextrestored events observed in this instance. */
  contextRestoredCount: number
  /** Bounded monotonic receipts captured only while the host is playing. */
  playbackFrames?: readonly PlaybackFrameSample[]
  playbackActive?: boolean
}

/** Keep frame and time out of the key so only comparable draws accumulate. */
export function playbackContinuityKey(input: {
  clipId: string | undefined
  revision: number
  generation: number
  epoch: number
  width: number
  height: number
  bufferWidth: number
  bufferHeight: number
  meshMode: import('../ui/viewportDisplay').MeshDisplayMode
  xray: boolean
  rig: boolean
}): string {
  return JSON.stringify([
    input.clipId, input.revision, input.generation, input.epoch,
    input.width, input.height, input.bufferWidth, input.bufferHeight,
    input.meshMode, input.xray, input.rig,
  ])
}

export interface PlaybackFrameSample {
  monotonicMs: number
  revision: number
  generation: number
  clipId: string
  frame: number
  calls: number
  triangles: number
  viewportWidth: number
  viewportHeight: number
}

export interface PlaybackWindowResult {
  status: 'observed' | 'insufficient' | 'unavailable'
  reason: 'not-playing' | 'no-samples' | 'stale' | 'context-lost' | 'host-unavailable' | 'insufficient-samples' | null
  requestedDurationMs: number
  observedDurationMs: number
  sampleCount: number
  truncated: boolean
  timestampPrecision: 'performance.now() milliseconds'
  completedFrameHz: number | null
  medianIntervalMs: number | null
  p95IntervalMs: number | null
  maxIntervalMs: number | null
  meanCalls: number | null
  meanTriangles: number | null
}

export type ViewportStatsStatus =
  | 'observed'
  | 'stale'
  | 'transient'
  | 'context-lost'
  | 'unavailable'

export type ViewportStatsReason =
  | null
  | 'revision-changed'
  | 'generation-changed'
  | 'revision-and-generation-changed'
  | 'no-completed-render'
  | 'webgl-context-lost'
  | 'host-hook-omitted'
  | 'viewport-unavailable'
  | 'renderer-unavailable'

export interface ViewportStatsStaleInfo {
  receiptRevision: number
  receiptGeneration: number
  currentRevision: number
  currentGeneration: number | null
  revisionMismatch: boolean
  generationMismatch: boolean
}

export interface ViewportStatsScope {
  layer: 'live-viewport-webgl'
  measurement: 'renderer.info.render after completed renderer.render'
  units: string
  includes: string
  excludes: string
  queryReadOnly: true
  forcedRedraw: false
  limitations: string[]
}

/** Result of a `viewport-stats` inspection query. */
export interface ViewportStatsInspectionResult {
  kind: 'viewport-stats'
  /** Current committed session revision at query time. */
  revision: number
  /** Current host project generation, or null when the host omitted it. */
  generation: number | null
  status: ViewportStatsStatus
  reason: ViewportStatsReason
  /** Last completed live frame receipt, or null when none is available. */
  receipt: ViewportFrameReceipt | null
  stale: ViewportStatsStaleInfo | null
  context: {
    lost: boolean
    restoredCount: number
  }
  scope: ViewportStatsScope
  playback?: PlaybackWindowResult
}

const PASS_INCLUDES =
  'document parts, instanced groups, selection/transform helpers, shape overlays, socket guides, outlines, grid and point-light helpers'
const PASS_EXCLUDES =
  'shadow maps, post-processing, offscreen render_scene and GLB export'

const SCOPE_UNITS =
  'WebGL draw submissions (calls) and primitive counts from the live renderer; never an FPS estimate and never export-budget primitives'

const SCOPE_INCLUDES =
  'all render lists submitted by the viewport scene within the captured render pass(es)'
const SCOPE_EXCLUDES =
  'offscreen render_scene, GLB export, shadow maps and post-processing'

const LIMITATIONS: readonly string[] = Object.freeze([
  'Reports only the last completed live viewport frame; the query never forces a redraw and never reads a test global.',
  'calls counts WebGL draw submissions across viewport render lists; triangles, lines and points follow renderer.info.render semantics.',
  'Revision and generation are stamped when the render completes; stale means the committed session or lifecycle advanced before a new frame completed.',
  'Transient, context-lost and unavailable results carry no invented counters; the receipt is null before any live frame completes.',
  'Distinct from export-budget, which counts decoded model-only GLB meshes, primitives and triangles without live viewport submissions.',
])

const FROZEN_SCOPE: ViewportStatsScope = Object.freeze({
  layer: 'live-viewport-webgl',
  measurement: 'renderer.info.render after completed renderer.render',
  units: SCOPE_UNITS,
  includes: SCOPE_INCLUDES,
  excludes: SCOPE_EXCLUDES,
  queryReadOnly: true,
  forcedRedraw: false,
  limitations: LIMITATIONS as string[],
})

function assertFiniteNumber(value: number, label: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${label} must be a finite number`)
  }
}

function assertNonnegativeFinite(value: number, label: string): void {
  assertFiniteNumber(value, label)
  if (value < 0) {
    throw new RangeError(`${label} must be nonnegative`)
  }
}

function assertInteger(value: number, label: string, minimum: number): void {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new RangeError(`${label} must be a safe integer >= ${minimum}`)
  }
}

function freezeVec3(value: { x: number; y: number; z: number }, label: string) {
  assertFiniteNumber(value.x, `${label}.x`)
  assertFiniteNumber(value.y, `${label}.y`)
  assertFiniteNumber(value.z, `${label}.z`)
  return Object.freeze({ x: value.x, y: value.y, z: value.z })
}

/**
 * Create one bounded, deeply frozen live-frame receipt. Invalid or
 * non-finite input throws instead of fabricating counters; Viewport keeps
 * its previous receipt and the query reports stale/transient honestly.
 */
export function createViewportFrameReceipt(
  input: ViewportFrameReceiptInput,
): ViewportFrameReceipt {
  assertInteger(input.frame, 'frame', 1)
  assertNonnegativeFinite(input.timestamp, 'timestamp')
  assertInteger(input.revision, 'revision', 0)
  assertInteger(input.generation, 'generation', 0)

  const { viewport, camera, animation, pass, counters } = input
  assertNonnegativeFinite(viewport.cssWidth, 'viewport.cssWidth')
  assertNonnegativeFinite(viewport.cssHeight, 'viewport.cssHeight')
  assertFiniteNumber(viewport.pixelRatio, 'viewport.pixelRatio')
  if (viewport.pixelRatio <= 0) {
    throw new RangeError('viewport.pixelRatio must be positive')
  }
  assertNonnegativeFinite(viewport.bufferWidth, 'viewport.bufferWidth')
  assertNonnegativeFinite(viewport.bufferHeight, 'viewport.bufferHeight')

  const pose = camera.pose
  const projection = pose.projection ?? 'perspective'
  if (projection !== 'perspective' && projection !== 'orthographic') {
    throw new RangeError('camera.projection must be perspective or orthographic')
  }
  assertFiniteNumber(pose.position.x, 'camera.position.x')
  assertFiniteNumber(pose.position.y, 'camera.position.y')
  assertFiniteNumber(pose.position.z, 'camera.position.z')
  assertFiniteNumber(pose.target.x, 'camera.target.x')
  assertFiniteNumber(pose.target.y, 'camera.target.y')
  assertFiniteNumber(pose.target.z, 'camera.target.z')
  assertFiniteNumber(pose.aspect, 'camera.aspect')
  if (projection === 'perspective') {
    assertFiniteNumber(pose.fovDegrees ?? Number.NaN, 'camera.fovDegrees')
  }
  if (projection === 'orthographic') {
    assertFiniteNumber(pose.orthoHeight ?? Number.NaN, 'camera.orthoHeight')
  }

  let frozenAnimation: ViewportFrameReceipt['animation'] = null
  if (animation !== null) {
    if (
      typeof animation.clipId !== 'string'
      || animation.clipId.length === 0
    ) {
      throw new RangeError('animation.clipId must be a nonempty stored clip id')
    }
    assertFiniteNumber(animation.frame, 'animation.frame')
    frozenAnimation = Object.freeze({
      clipId: animation.clipId,
      frame: animation.frame,
    })
  }

  assertInteger(pass.passes, 'pass.passes', 1)
  assertInteger(counters.calls, 'counters.calls', 0)
  assertNonnegativeFinite(counters.triangles, 'counters.triangles')
  assertNonnegativeFinite(counters.lines, 'counters.lines')
  assertNonnegativeFinite(counters.points, 'counters.points')

  const view = camera.view
  const identity: ViewportCameraIdentity = view ?? 'orbited'

  return Object.freeze({
    frame: input.frame,
    timestamp: input.timestamp,
    revision: input.revision,
    generation: input.generation,
    viewport: Object.freeze({
      cssWidth: viewport.cssWidth,
      cssHeight: viewport.cssHeight,
      pixelRatio: viewport.pixelRatio,
      bufferWidth: viewport.bufferWidth,
      bufferHeight: viewport.bufferHeight,
    }),
    camera: Object.freeze({
      identity,
      view,
      pose: Object.freeze({
        position: freezeVec3(pose.position, 'camera.position'),
        target: freezeVec3(pose.target, 'camera.target'),
        aspect: pose.aspect,
        fovDegrees:
          projection === 'perspective' ? (pose.fovDegrees as number) : null,
        projection,
        orthoHeight:
          projection === 'orthographic' ? (pose.orthoHeight as number) : null,
      }),
    }),
    animation: frozenAnimation,
    pass: Object.freeze({
      scope: 'viewport-scene' as const,
      coverage: 'full-viewport' as const,
      passes: pass.passes,
      includes: PASS_INCLUDES,
      excludes: PASS_EXCLUDES,
    }),
    calls: counters.calls,
    triangles: counters.triangles,
    lines: counters.lines,
    points: counters.points,
  })
}

export interface ViewportStatsClassificationInput {
  /** Current committed session revision at read time. */
  currentRevision: number
  /** Current host project generation when the host exposes it. */
  currentGeneration: number | null
  /**
   * Host observation: undefined means the host hook was omitted, null means
   * the viewport could not be resolved, and an object carries renderer
   * availability/receipt/context state.
   */
  observation: ViewportStatsObservation | null | undefined
  playbackWindowMs?: number
}

/** Summarize completed playback frames without changing the bounded host window. */
export function summarizePlaybackWindow(
  frames: readonly PlaybackFrameSample[] | undefined,
  requestedDurationMs: number,
  active = true,
  stale = false,
  unavailableReason?: 'context-lost' | 'host-unavailable',
): PlaybackWindowResult {
  const base = {
    requestedDurationMs,
    timestampPrecision: 'performance.now() milliseconds' as const,
  }
  const empty = (status: PlaybackWindowResult['status'], reason: PlaybackWindowResult['reason']): PlaybackWindowResult => ({
    ...base, status, reason, observedDurationMs: 0, sampleCount: 0, truncated: false,
    completedFrameHz: null, medianIntervalMs: null, p95IntervalMs: null,
    maxIntervalMs: null, meanCalls: null, meanTriangles: null,
  })
  if (stale) return empty('unavailable', 'stale')
  if (unavailableReason !== undefined) return empty('unavailable', unavailableReason)
  if (!active) return empty('unavailable', 'not-playing')
  if (!frames?.length) return empty('insufficient', 'no-samples')
  const end = frames[frames.length - 1].monotonicMs
  const start = end - requestedDurationMs
  const selected = frames.filter((sample) => sample.monotonicMs >= start && sample.monotonicMs <= end)
  const span = selected.length > 1 ? selected[selected.length - 1].monotonicMs - selected[0].monotonicMs : 0
  const valid = selected.length >= 3 && selected.every((sample, index) => index === 0 || sample.monotonicMs > selected[index - 1].monotonicMs)
  const truncated = span < requestedDurationMs
  if (!valid) return { ...empty('insufficient', 'insufficient-samples'), observedDurationMs: span, sampleCount: selected.length, truncated }
  const intervals = selected.slice(1).map((sample, index) => sample.monotonicMs - selected[index].monotonicMs).sort((a, b) => a - b)
  const percentile = (rank: number): number => intervals[Math.max(0, Math.ceil(rank * intervals.length) - 1)]
  return {
    ...base, status: 'observed', reason: null, observedDurationMs: span,
    sampleCount: selected.length, truncated,
    completedFrameHz: 1000 * (selected.length - 1) / span,
    medianIntervalMs: percentile(0.5), p95IntervalMs: percentile(0.95),
    maxIntervalMs: intervals[intervals.length - 1],
    meanCalls: selected.reduce((sum, sample) => sum + sample.calls, 0) / selected.length,
    meanTriangles: selected.reduce((sum, sample) => sum + sample.triangles, 0) / selected.length,
  }
}

function buildResult(
  input: ViewportStatsClassificationInput,
  status: ViewportStatsStatus,
  reason: ViewportStatsReason,
  receipt: ViewportFrameReceipt | null,
  stale: ViewportStatsStaleInfo | null,
  context: { lost: boolean; restoredCount: number },
): ViewportStatsInspectionResult {
  const result: ViewportStatsInspectionResult = {
    kind: 'viewport-stats',
    revision: input.currentRevision,
    generation: input.currentGeneration,
    status,
    reason,
    receipt,
    stale,
    context: {
      lost: context.lost,
      restoredCount: context.restoredCount,
    },
    scope: FROZEN_SCOPE,
  }
  if (input.playbackWindowMs !== undefined) {
    result.playback = summarizePlaybackWindow(
      input.observation ? input.observation.playbackFrames : undefined,
      input.playbackWindowMs,
      input.observation?.playbackActive ?? false,
      status === 'stale',
      status === 'context-lost'
        ? 'context-lost'
        : status === 'unavailable'
          ? 'host-unavailable'
          : undefined,
    )
  }
  return result
}

/**
 * Classify one host observation against the current committed session
 * revision and host generation. Pure and read-only: never mutates input,
 * session or host state and never requests a redraw.
 */
export function classifyViewportStats(
  input: ViewportStatsClassificationInput,
): ViewportStatsInspectionResult {
  const observation = input.observation
  if (observation === undefined) {
    return buildResult(
      input,
      'unavailable',
      'host-hook-omitted',
      null,
      null,
      { lost: false, restoredCount: 0 },
    )
  }
  if (observation === null) {
    return buildResult(
      input,
      'unavailable',
      'viewport-unavailable',
      null,
      null,
      { lost: false, restoredCount: 0 },
    )
  }
  const context = {
    lost: observation.contextLost,
    restoredCount: observation.contextRestoredCount,
  }
  if (!observation.rendererAvailable) {
    return buildResult(
      input,
      'unavailable',
      'renderer-unavailable',
      null,
      null,
      context,
    )
  }
  if (observation.contextLost) {
    return buildResult(
      input,
      'context-lost',
      'webgl-context-lost',
      observation.receipt,
      null,
      context,
    )
  }
  const receipt = observation.receipt
  if (receipt === null) {
    return buildResult(
      input,
      'transient',
      'no-completed-render',
      null,
      null,
      context,
    )
  }
  const revisionMismatch = receipt.revision !== input.currentRevision
  const generationMismatch =
    input.currentGeneration !== null
    && receipt.generation !== input.currentGeneration
  if (revisionMismatch || generationMismatch) {
    const reason: ViewportStatsReason =
      revisionMismatch && generationMismatch
        ? 'revision-and-generation-changed'
        : revisionMismatch
          ? 'revision-changed'
          : 'generation-changed'
    const stale: ViewportStatsStaleInfo = Object.freeze({
      receiptRevision: receipt.revision,
      receiptGeneration: receipt.generation,
      currentRevision: input.currentRevision,
      currentGeneration: input.currentGeneration,
      revisionMismatch,
      generationMismatch,
    })
    return buildResult(input, 'stale', reason, receipt, stale, context)
  }
  return buildResult(input, 'observed', null, receipt, null, context)
}
