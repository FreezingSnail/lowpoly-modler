import { exportRegisteredGifSheet } from '../export/registeredGifSheet'
/**
 * Animated-GIF clip export dialog.
 *
 * A snapshot is frozen when the toolbar opens this dialog: document, clip
 * list, active clip, hidden parts, editor heading/tilt, shading, revision
 * and project generation. Settings changes only re-plan (pure); capture and
 * encoding run on demand through the export-only renderer and the GIF
 * encoder, with progress and cancellation. The preview is an object URL
 * over the actual encoded GIF bytes; it is revoked whenever the bytes are
 * replaced or the dialog closes. Saving never touches editor history,
 * revision, selection, playback, staging or the live viewport.
 */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from 'react'
import { encode as encodePng } from 'fast-png'
import type { ProjectDocument } from '../editor/document'
import {
  DEFAULT_GIF_ALPHA_POLICY,
  DEFAULT_GIF_DIRECTION,
  DEFAULT_GIF_EXPORT_SIZE,
  DEFAULT_GIF_FRAME_STEP,
  DEFAULT_GIF_PALETTE_BUDGET,
  DEFAULT_GIF_SPEED,
  GIF_ALPHA_POLICIES,
  GIF_EXPORT_PRESETS,
  GIF_PALETTE_BUDGETS,
  GIF_SPEED_PRESETS,
  MAX_GIF_DIMENSION,
  MIN_GIF_DIMENSION,
  gifFpsForFrameStep,
  gifFpsPresetsForSourceRate,
  planGifExport,
  type GifAlphaPolicy,
  type GifBackground,
  type GifDirection,
  type GifExportPlan,
  type GifPaletteBudget,
} from '../export/gifPlan'
import {
  estimateAnimationGifBytes,
  exportAnimationGif,
  openGifCaptureSession,
  type GifCaptureSession,
  type GifCaptureSnapshot,
  type GifExportPhaseMetrics,
  type GifExportProgress,
  type GifRenderOptions,
  type GifSizeEstimate,
} from '../export/gifRenderer'
import { exportAnimationApng } from '../export/apngRenderer'
import { exportAnimationWebp, type WebpRenderOptions } from '../export/webpAnimationRenderer'
import {
  WEBP_ANIMATION_EXTENSION,
  WEBP_ANIMATION_MIME_TYPE,
  probeWebpAnimationCapability,
  type WebpAnimationCapability,
  type WebpCanvasHost,
} from '../export/webpAnimationEncoder'
import {
  exportAnimationWebm,
  validateWebmDimensions,
  type WebmRenderOptions,
} from '../export/webmVideoRenderer'
import {
  probeWebmVideoSupport,
  type WebmCapabilityProbeOptions,
  type WebmVideoCapability,
  type WebmVideoRuntime,
} from '../export/webmVideoEncoder'
import { ANIMATION_FPS, type ClipFps } from '../editor/animationTypes'
import { tryResolveClipFps } from '../editor/clipClock'
import type { ShotCameraPose } from '../export/shotResolution'
import { planShotSeamReport, type ShotSeamReport } from '../export/shotSeam'
import { GifClearance } from './GifClearance'
import { GifSeamReportPanel } from './GifSeamReport'
import {
  browserGifExportPresetStorage,
  createGifPortablePresetSettings,
  deleteGifExportPreset,
  describeGifExportPreset,
  planGifExportPresetApply,
  readGifExportPresetLibrary,
  saveGifExportPreset,
  type GifExportPresetLibrary,
  type GifPortablePresetSettings,
  type GifPresetStorage,
} from './gifExportPresets'
import {
  DEFAULT_GIF_EXPORT_FORMAT,
  DEFAULT_GIF_GUIDES,
  GIF_DIRECTION_OPTIONS,
  GIF_EXPORT_FORMATS,
  GifDraftPreviewController,
  animationExportFileName,
  gifExportFormatLabel,
  gifExportFormatOption,
  LatestGifRequest,
  canSaveGifEncodedPreview,
  clampGifPreviewSample,
  describeGifCaptureError,
  formatGifSpeed,
  gifDimensionsForAspect,
  gifDisplayedSizeInfo,
  gifEffectiveCadenceText,
  gifEncodeCanPublish,
  gifPreviewMimeType,
  gifEstimateCanPublish,
  gifGuideGeometry,
  gifPhaseMetricsForPublish,
  gifPhaseMetricsText,
  gifPlanSummary,
  gifPresetSelectionValue,
  gifPreviewFrameLabel,
  gifPreviewSampleDelayMs,
  gifDialogReuseFromShotPlan,
  gifDialogSettingsInputFromShotPlan,
  gifSettingsKey,
  gifSourceOptions,
  gifEncodedPreviewIsCurrent,
  gifWebmCapabilityStatus,
  gifWebmDimensionError,
  gifWebpCapabilityStatus,
  initialGifSourceValue,
  nextGifPreviewSample,
  parseGifPresetSelection,
  resolveGifSourceSelection,
  rgbTupleToHex,
  toggleGifGuide,
  hexToRgbTuple,
  idleGifDraftPreviewState,
  type GifDialogShotPlanSettings,
  type GifDraftPixels,
  type GifDraftPreviewState,
  type GifExportFormat,
  type GifGuideOptions,
} from './gifDialogModel'
import {
  buildGifQueueItems,
  createGifQueueState,
  gifQueueCameraLabel,
  gifQueueItemStatusText,
  gifQueueOutcomeState,
  gifQueueRetryCandidates,
  gifQueueStateIdentity,
  gifQueueStateMatchesIdentity,
  gifQueueSummaryText,
  gifQueueTimingIdentity,
  orderedGifQueueCameras,
  prepareGifQueueRetry,
  releaseGifQueueBytes,
  runGifQueue,
  toggleGifQueueCameraSelection,
  type GifQueueState,
} from './gifQueue'

/** Everything frozen when the dialog opens. */
export interface GifExportDialogSnapshot {
  readonly document: ProjectDocument
  /** Project generation at open; late callbacks from a replaced project are ignored. */
  readonly generation: number
  /** Unique operation id; a reopened dialog gets a new id. */
  readonly openId: number
  /** Editor revision at open. */
  readonly revision: number
  /** Active animation clip at open, or null when none is active. */
  readonly activeClipId: string | null
  readonly hiddenPartIds: ReadonlySet<string>
  readonly headingDegrees: number
  readonly tiltDegrees: number
  /** Frozen full viewport camera captured when the dialog opened. */
  readonly viewport?: ShotCameraPose | null
  readonly ditheredLighting: boolean
  /** Unkeyed staged poses exist; they are never exported. */
  readonly hasStagedPoses: boolean
}

export interface GifExportDialogProps {
  snapshot: GifExportDialogSnapshot
  /**
   * Optional normalized shot plan from render_scene/shot-plan. When supplied
   * the dialog applies its settings, replans locally and shows equivalent
   * composition and duration text.
   */
  shotPlan?: GifDialogShotPlanSettings
  onClose: () => void
  onStatus: (message: string) => void
  /**
   * Save finished animated bytes (GIF `.gif`, APNG `.apng`, WebP `.webp` or
   * WebM video `.webm`) under `filename`; null means the user cancelled. The
   * filename extension selects the desktop/browser save route.
   */
  saveGif: (bytes: Uint8Array, filename: string) => Promise<string | null>
  /** Test seam for the GIF capture+encode pipeline. */
  renderGif?: (
    snapshot: GifCaptureSnapshot,
    options?: GifRenderOptions,
  ) => Promise<Uint8Array>
  /** Test seam for the APNG capture+encode pipeline. */
  renderApng?: (
    snapshot: GifCaptureSnapshot,
    options?: GifRenderOptions,
  ) => Promise<Uint8Array>
  /** Test seam for the animated WebP capture+encode pipeline. */
  renderWebp?: (
    snapshot: GifCaptureSnapshot,
    options?: WebpRenderOptions,
  ) => Promise<Uint8Array>
  /** Test seam for the WebM video capture+encode pipeline. */
  renderWebm?: (
    snapshot: GifCaptureSnapshot,
    options?: WebmRenderOptions,
  ) => Promise<Uint8Array>
  /**
   * Test seam for the asynchronous WebP runtime capability probe. Omitted
   * probes the host canvas (`OffscreenCanvas` / `HTMLCanvasElement`).
   */
  probeWebp?: (
    host?: WebpCanvasHost | null,
  ) => Promise<WebpAnimationCapability>
  /** Injectable runtime canvas host forwarded to the default WebP probe. */
  webpRuntimeHost?: WebpCanvasHost | null
  /**
   * Injected capability result (test/controlled seam). When supplied the
   * dialog skips its asynchronous probe and reports this capability.
   */
  webpCapability?: WebpAnimationCapability
  /**
   * Test seam for the asynchronous WebCodecs WebM capability probe. Omitted
   * probes the host WebCodecs runtime (`VideoEncoder` / `VideoFrame`).
   */
  probeWebm?: (
    options?: WebmCapabilityProbeOptions,
  ) => Promise<WebmVideoCapability>
  /** Injectable WebCodecs runtime forwarded to the default WebM probe/render. */
  webmRuntime?: WebmVideoRuntime
  /**
   * Injected capability result (test/controlled seam). When supplied the
   * dialog skips its asynchronous probe and reports this capability.
   */
  webmCapability?: WebmVideoCapability
  /** Initial container choice; defaults to GIF for all existing callers. */
  initialFormat?: GifExportFormat
  /** Test seam for the bounded approximate size estimator. */
  estimateGif?: (
    snapshot: GifCaptureSnapshot,
    options?: GifRenderOptions,
  ) => Promise<GifSizeEstimate>
  /** Test seam for the private draft-preview capture session. */
  openPreviewSession?: (
    snapshot: GifCaptureSnapshot,
    options?: GifRenderOptions,
  ) => Promise<GifCaptureSession>
  /**
   * Versioned local-preferences seam for portable export presets. Omitted
   * uses browser localStorage when available; null/denied storage disables
   * persistence with an explanation.
   */
  presetStorage?: GifPresetStorage | null
  /**
   * Optional initial multi-camera queue selection (ordered in saved-camera
   * document order). Defaults to none, keeping single-view export unchanged.
   */
  initialQueueCameraIds?: readonly string[]
}

const WEBM_PROBE_FAILED_CAPABILITY: WebmVideoCapability = {
  supported: false,
  container: 'webm',
  mimeType: 'video/webm',
  extension: '.webm',
  reason: 'webm-probe-failed',
  fallback: 'Export an animated GIF instead.',
  message:
    'WebM video export is unavailable on this target: the WebCodecs runtime probe failed. Export an animated GIF instead.',
}

const WEBP_PROBE_FAILED_CAPABILITY: WebpAnimationCapability = {
  mimeType: WEBP_ANIMATION_MIME_TYPE,
  extension: WEBP_ANIMATION_EXTENSION,
  supported: false,
  alphaSupported: false,
  status: 'unavailable',
  reason: 'webp-encode-unavailable',
  message:
    'Animated WebP is unavailable on this target: canvas WebP encoding (image/webp) failed or is unsupported. Use GIF export or a browser/WebView with WebP canvas encoding.',
  encoder: null,
}

interface EncodedPreview {
  readonly key: string
  readonly bytes: Uint8Array
  readonly filename: string
  readonly format: GifExportFormat
  readonly url: string | null
}

function initialClipId(snapshot: GifExportDialogSnapshot): string {
  if (
    snapshot.activeClipId !== null &&
    snapshot.document.clips.some((clip) => clip.id === snapshot.activeClipId)
  ) {
    return snapshot.activeClipId
  }
  return snapshot.document.clips[0]?.id ?? ''
}

function initialRepeat(snapshot: GifExportDialogSnapshot, clipId: string): boolean {
  return (
    snapshot.document.clips.find((clip) => clip.id === clipId)?.loop ?? false
  )
}

function initialEndFrame(snapshot: GifExportDialogSnapshot, clipId: string): number {
  return snapshot.document.clips.find((clip) => clip.id === clipId)?.endFrame ?? 0
}

function parseDimensionInput(value: string): number {
  const trimmed = value.trim()
  return trimmed.length === 0 ? Number.NaN : Number(trimmed)
}

function createPreviewUrl(
  bytes: Uint8Array,
  format: GifExportFormat,
): string | null {
  if (typeof URL.createObjectURL !== 'function') {
    return null
  }
  try {
    return URL.createObjectURL(
      new Blob([bytes.slice().buffer], {
        type: gifPreviewMimeType(format),
      }),
    )
  } catch {
    return null
  }
}

function revokePreviewUrl(url: string | null): void {
  if (url !== null && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url)
  }
}

function createDraftPreviewUrl(pixels: GifDraftPixels): string | null {
  if (typeof URL.createObjectURL !== 'function') {
    return null
  }
  try {
    const png = encodePng({
      width: pixels.width,
      height: pixels.height,
      data: pixels.rgba,
      channels: 4,
      depth: 8,
    })
    return URL.createObjectURL(
      new Blob([png.slice().buffer], { type: 'image/png' }),
    )
  } catch {
    return null
  }
}

/** UI-only framing guide overlay rendered above clean preview pixels. */
export function GifGuideOverlay({
  guides,
}: {
  guides: GifGuideOptions
}): ReactElement | null {
  if (!guides.thirds && !guides.safe) {
    return null
  }
  const geometry = gifGuideGeometry()
  const toPercent = (value: number): number => value * 100
  return (
    <svg
      className="gif-guide-overlay"
      data-gif-guide-overlay=""
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
      aria-hidden="true"
      focusable="false"
    >
      {guides.safe && (
        <rect
          data-gif-guide="safe"
          x={toPercent(geometry.safe.x)}
          y={toPercent(geometry.safe.y)}
          width={toPercent(geometry.safe.width)}
          height={toPercent(geometry.safe.height)}
          fill="none"
          strokeWidth={0.35}
          vectorEffect="non-scaling-stroke"
        />
      )}
      {guides.thirds &&
        geometry.thirds.map((line, index) => (
          <line
            key={index}
            data-gif-guide="thirds"
            x1={toPercent(line.x1)}
            y1={toPercent(line.y1)}
            x2={toPercent(line.x2)}
            y2={toPercent(line.y2)}
            strokeWidth={0.35}
            vectorEffect="non-scaling-stroke"
          />
        ))}
    </svg>
  )
}

/**
 * Encoded preview media element. GIF/APNG/WebP use an image; WebM video uses a
 * native `<video controls>` element over the actual muxed bytes, without loop
 * or autoplay (single non-looping pass).
 */
export function GifEncodedPreviewMedia({
  format,
  url,
  filename,
}: {
  readonly format: GifExportFormat
  readonly url: string
  readonly filename: string
}): ReactElement {
  const label = gifExportFormatLabel(format)
  if (format === 'webm') {
    return (
      <video
        className="turntable-preview-canvas"
        data-gif-preview=""
        data-gif-preview-video=""
        data-gif-preview-mime={gifPreviewMimeType(format)}
        src={url}
        controls
        playsInline
        preload="metadata"
        aria-label={`Encoded ${label} preview of ${filename}`}
      />
    )
  }
  return (
    <img
      className="turntable-preview-canvas"
      data-gif-preview=""
      data-gif-preview-mime={gifPreviewMimeType(format)}
      src={url}
      alt={`Encoded ${label} preview of ${filename}`}
    />
  )
}

export default function GifExportDialog({
  snapshot,
  shotPlan,
  onClose,
  onStatus,
  saveGif,
  renderGif = exportAnimationGif,
  renderApng = exportAnimationApng,
  renderWebp = exportAnimationWebp,
  renderWebm = exportAnimationWebm,
  probeWebp = probeWebpAnimationCapability,
  webpRuntimeHost,
  webpCapability,
  probeWebm = probeWebmVideoSupport,
  webmRuntime,
  webmCapability,
  initialFormat = DEFAULT_GIF_EXPORT_FORMAT,
  estimateGif = estimateAnimationGifBytes,
  openPreviewSession = openGifCaptureSession,
  presetStorage: presetStorageProp,
  initialQueueCameraIds = [],
}: GifExportDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const requestRef = useRef(new LatestGifRequest())
  const abortRef = useRef<AbortController | null>(null)
  const previewRef = useRef<EncodedPreview | null>(null)
  const previewControllerRef = useRef<GifDraftPreviewController | null>(null)
  const estimateAbortRef = useRef<AbortController | null>(null)
  const estimateRequestRef = useRef(new LatestGifRequest())
  const queueAbortRef = useRef<AbortController | null>(null)
  const queueRequestRef = useRef(new LatestGifRequest())
  const queueStateRef = useRef<GifQueueState | null>(null)
  const queueIdentityRef = useRef('')

  const presetStorage = useMemo(
    () =>
      presetStorageProp === undefined
        ? browserGifExportPresetStorage()
        : presetStorageProp,
    [presetStorageProp],
  )
  const [presetLibrary, setPresetLibrary] = useState<GifExportPresetLibrary>(
    () => readGifExportPresetLibrary(presetStorage),
  )
  const [selectedPresetName, setSelectedPresetName] = useState('')
  const [presetNameText, setPresetNameText] = useState('')
  const [presetStatus, setPresetStatus] = useState<string | null>(null)
  const [presetError, setPresetError] = useState<string | null>(null)
  const [presetExplanations, setPresetExplanations] = useState<
    readonly string[]
  >([])

  // A fresh fallback on each preview update would invalidate the capture
  // snapshot and restart the very session that published the update.
  const cameras = useMemo(
    () => snapshot.document.cameras ?? [],
    [snapshot.document.cameras],
  )
  const viewport = snapshot.viewport ?? null
  const explicitOutputCameraId = snapshot.document.presentation?.outputCameraId
  const initialOutputCameraId =
    explicitOutputCameraId !== undefined &&
    cameras.some((camera) => camera.id === explicitOutputCameraId)
      ? explicitOutputCameraId
      : null
  const planInput =
    shotPlan === undefined
      ? null
      : gifDialogSettingsInputFromShotPlan(shotPlan)
  const shotPlanReuse =
    shotPlan === undefined ? null : gifDialogReuseFromShotPlan(shotPlan)
  const planClipId =
    shotPlan !== undefined &&
    snapshot.document.clips.some((clip) => clip.id === shotPlan.clipId)
      ? shotPlan.clipId
      : initialClipId(snapshot)
  const planWidth = planInput?.width ?? DEFAULT_GIF_EXPORT_SIZE
  const planHeight = planInput?.height ?? DEFAULT_GIF_EXPORT_SIZE
  const [clipId, setClipId] = useState(() => planClipId)
  const [sourceValue, setSourceValue] = useState(() =>
    initialGifSourceValue(viewport !== null, initialOutputCameraId),
  )
  const [queueSelectedCameraIds, setQueueSelectedCameraIds] = useState<
    readonly string[]
  >(() =>
    orderedGifQueueCameras(cameras, initialQueueCameraIds).map(
      (camera) => camera.id,
    ),
  )
  const [queueState, setQueueState] = useState<GifQueueState | null>(null)
  const [queueRunning, setQueueRunning] = useState(false)
  const [queueProgress, setQueueProgress] = useState<{
    readonly cameraId: string
    readonly progress: GifExportProgress
  } | null>(null)
  const [format, setFormat] = useState<GifExportFormat>(
    () => initialFormat,
  )
  const [probedWebpCapability, setProbedWebpCapability] =
    useState<WebpAnimationCapability | null>(() =>
      webpCapability ?? null,
    )
  const [probedWebmCapability, setProbedWebmCapability] =
    useState<WebmVideoCapability | null>(() =>
      webmCapability ?? null,
    )
  const formatOption = gifExportFormatOption(format)
  const formatLabel = gifExportFormatLabel(format)
  const [widthText, setWidthText] = useState(() => String(planWidth))
  const [heightText, setHeightText] = useState(() => String(planHeight))
  const [customMode, setCustomMode] = useState(() =>
    planInput !== null &&
    gifPresetSelectionValue({ width: planWidth, height: planHeight }) === 'custom',
  )
  const [frameStep, setFrameStep] = useState<number>(() =>
    planInput?.frameStep ?? DEFAULT_GIF_FRAME_STEP,
  )
  const [startFrameText, setStartFrameText] = useState(() =>
    String(planInput?.startFrame ?? 0),
  )
  const [endFrameText, setEndFrameText] = useState(() =>
    String(planInput?.endFrame ?? initialEndFrame(snapshot, planClipId)),
  )
  const [speed, setSpeed] = useState<number>(() => planInput?.speed ?? DEFAULT_GIF_SPEED)
  const [direction, setDirection] = useState<GifDirection>(() =>
    planInput?.direction ?? DEFAULT_GIF_DIRECTION,
  )
  const [backgroundKind, setBackgroundKind] = useState<'transparent' | 'solid'>(
    () => (planInput?.background?.kind === 'solid' ? 'solid' : 'transparent'),
  )
  const [backgroundColor, setBackgroundColor] = useState(() =>
    planInput?.background?.kind === 'solid'
      ? rgbTupleToHex(planInput.background.color)
      : '#ffffff',
  )
  const [paletteBudget, setPaletteBudget] = useState<GifPaletteBudget>(() =>
    planInput?.paletteBudget ?? DEFAULT_GIF_PALETTE_BUDGET,
  )
  const [dither, setDither] = useState(() => planInput?.dither ?? false)
  const [repeat, setRepeat] = useState(() =>
    planInput?.repeat ?? initialRepeat(snapshot, planClipId),
  )
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState<GifExportProgress | null>(null)
  const [runError, setRunError] = useState<string | null>(null)
  const [preview, setPreview] = useState<EncodedPreview | null>(null)
  const [sizeEstimate, setSizeEstimate] = useState<{
    readonly key: string
    readonly estimate: GifSizeEstimate
  } | null>(null)
  const [phaseMetrics, setPhaseMetrics] = useState<GifExportPhaseMetrics | null>(
    null,
  )
  const [estimateRunning, setEstimateRunning] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saveStatus, setSaveStatus] = useState<string | null>(null)
  const [selectedSampleIndex, setSelectedSampleIndex] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [guides, setGuides] = useState<GifGuideOptions>(() => ({
    ...DEFAULT_GIF_GUIDES,
  }))
  const [draftPreview, setDraftPreview] = useState<GifDraftPreviewState>(() =>
    idleGifDraftPreviewState(),
  )
  if (previewControllerRef.current === null) {
    previewControllerRef.current = new GifDraftPreviewController({
      createUrl: createDraftPreviewUrl,
      revokeUrl: revokePreviewUrl,
      onState: setDraftPreview,
    })
  }

  const background: GifBackground = useMemo(() => {
    if (backgroundKind === 'transparent') {
      return { kind: 'transparent' }
    }
    return { kind: 'solid', color: hexToRgbTuple(backgroundColor) ?? [255, 255, 255] }
  }, [backgroundKind, backgroundColor])
  const alphaPolicy: GifAlphaPolicy =
    backgroundKind === 'transparent' ? DEFAULT_GIF_ALPHA_POLICY : 'composite'
  const webpCapabilityStatus =
    format === 'webp'
      ? gifWebpCapabilityStatus(
          probedWebpCapability,
          backgroundKind === 'transparent',
        )
      : null
  const webmCapabilityStatus =
    format === 'webm'
      ? gifWebmCapabilityStatus(probedWebmCapability)
      : null

  const selectedClip = useMemo(
    () =>
      snapshot.document.clips.find((candidate) => candidate.id === clipId) ??
      null,
    [clipId, snapshot.document.clips],
  )
  // 1.12: dialog labels and cadence offers follow the authored clip rate.
  // An invalid stored rate falls back to 24 only for display; planGifExport
  // still rejects it explicitly with a wrapped error.
  const authoredFps: ClipFps =
    tryResolveClipFps(selectedClip ?? {}) ?? ANIMATION_FPS
  const fpsPresets = useMemo(
    () => gifFpsPresetsForSourceRate(authoredFps),
    [authoredFps],
  )
  const sourceOptions = useMemo(
    () =>
      gifSourceOptions({
        cameras,
        viewportAvailable: viewport !== null,
        clip: selectedClip,
      }),
    [cameras, selectedClip, viewport],
  )
  const sourceResolution = useMemo(
    () =>
      resolveGifSourceSelection(sourceValue, {
        cameras,
        viewport,
        clip: selectedClip,
      }),
    [cameras, sourceValue, selectedClip, viewport],
  )
  const width = parseDimensionInput(widthText)
  const height = parseDimensionInput(heightText)
  const startFrame = parseDimensionInput(startFrameText)
  const endFrame = parseDimensionInput(endFrameText)
  const fps = gifFpsForFrameStep(frameStep, authoredFps)
  const presetSelection = gifPresetSelectionValue({ width, height })
  const sizeSelection = customMode ? 'custom' : presetSelection
  const viewportAspect = viewport?.aspect
  const viewportAspectDimensions = useMemo(() => {
    if (
      viewportAspect === undefined ||
      !Number.isFinite(viewportAspect) ||
      viewportAspect <= 0
    ) {
      return null
    }
    return gifDimensionsForAspect(viewportAspect)
  }, [viewportAspect])

  const settingsKey = gifSettingsKey({
    clipId,
    width,
    height,
    background,
    repeat,
    frameStep,
    startFrame,
    endFrame,
    fps,
    speed,
    direction,
    source: sourceResolution.identity,
    paletteBudget,
    dither,
    alphaPolicy,
    format,
  })

  const plan = useMemo<{
    plan: GifExportPlan | null
    error: string | null
  }>(() => {
    if (snapshot.document.clips.length === 0) {
      return {
        plan: null,
        error: 'This project has no animation clips. Create a clip, then export a GIF.',
      }
    }
    if (clipId.length === 0) {
      return { plan: null, error: 'Select an animation clip to export.' }
    }
    try {
      return {
        plan: planGifExport(
          snapshot.document,
          clipId,
          {
            width,
            height,
            background,
            repeat,
            frameStep,
            fps,
            startFrame,
            endFrame,
            speed,
            direction,
            paletteBudget,
            dither,
            alphaPolicy,
          },
          snapshot.hiddenPartIds,
        ),
        error: null,
      }
    } catch (error) {
      return {
        plan: null,
        error:
          error instanceof Error ? error.message : 'Invalid GIF export settings.',
      }
    }
  }, [
    snapshot.document,
    snapshot.hiddenPartIds,
    clipId,
    width,
    height,
    background,
    repeat,
    frameStep,
    fps,
    startFrame,
    endFrame,
    speed,
    direction,
    paletteBudget,
    dither,
    alphaPolicy,
  ])

  const captureSnapshot = useMemo<GifCaptureSnapshot | null>(() => {
    if (plan.plan === null || sourceResolution.source === null) {
      return null
    }
    return {
      document: snapshot.document,
      clip: plan.plan.clip,
      hiddenPartIds: snapshot.hiddenPartIds,
      headingDegrees: snapshot.headingDegrees,
      tiltDegrees: snapshot.tiltDegrees,
      ditheredLighting: snapshot.ditheredLighting,
      plan: plan.plan,
      source: sourceResolution.source,
    }
  }, [
    snapshot.document,
    snapshot.hiddenPartIds,
    snapshot.headingDegrees,
    snapshot.tiltDegrees,
    snapshot.ditheredLighting,
    plan.plan,
    sourceResolution.source,
  ])

  const queueOrderedCameraIds = useMemo(
    () =>
      orderedGifQueueCameras(cameras, queueSelectedCameraIds).map(
        (camera) => camera.id,
      ),
    [cameras, queueSelectedCameraIds],
  )
  const queueTimingIdentity =
    plan.plan === null ? '' : gifQueueTimingIdentity(plan.plan)
  const queueIdentity = gifQueueStateIdentity({
    timingIdentity: queueTimingIdentity,
    generation: snapshot.generation,
    openId: snapshot.openId,
    revision: snapshot.revision,
    cameraIds: queueOrderedCameraIds,
  })
  const queueSpecs = useMemo(
    () =>
      plan.plan === null
        ? []
        : buildGifQueueItems({
            projectName: snapshot.document.name,
            clipName: selectedClip?.name ?? plan.plan.clip.name,
            cameras,
            selectedCameraIds: queueOrderedCameraIds,
            clip: plan.plan.clip,
            timingIdentity: queueTimingIdentity,
          }),
    [
      plan.plan,
      snapshot.document.name,
      selectedClip?.name,
      cameras,
      queueOrderedCameraIds,
      queueTimingIdentity,
    ],
  )
  const plannedQueueState = useMemo(
    () => createGifQueueState(queueSpecs, queueIdentity),
    [queueSpecs, queueIdentity],
  )
  const queueViewState = gifQueueStateMatchesIdentity(queueState, queueIdentity)
    ? (queueState as GifQueueState)
    : plannedQueueState
  const queueRetryItems = gifQueueStateMatchesIdentity(queueState, queueIdentity)
    ? gifQueueRetryCandidates(queueState as GifQueueState)
    : []
  const canRunQueue =
    format === 'gif' &&
    plan.plan !== null &&
    queueSpecs.length > 0 &&
    !queueRunning &&
    !running &&
    !saving
  const canRetryQueue =
    format === 'gif' &&
    plan.plan !== null &&
    queueRetryItems.length > 0 &&
    !queueRunning &&
    !running &&
    !saving
  const dialogBusy = running || saving || queueRunning

  const seamReport = useMemo<ShotSeamReport | null>(() => {
    if (plan.plan === null || sourceResolution.source === null) {
      return null
    }
    try {
      return planShotSeamReport({
        document: snapshot.document,
        clip: plan.plan.clip,
        source: sourceResolution.source,
        schedule: plan.plan.schedule,
        width: plan.plan.width,
        height: plan.plan.height,
        hiddenPartIds: snapshot.hiddenPartIds,
      })
    } catch {
      return null
    }
  }, [
    plan.plan,
    sourceResolution.source,
    snapshot.document,
    snapshot.hiddenPartIds,
  ])

  const webmFormatError =
    format === 'webm' && plan.plan !== null
      ? gifWebmDimensionError(plan.plan.width, plan.plan.height)
      : null
  const dialogError =
    plan.error ?? sourceResolution.error ?? webmFormatError
  const currentPreview = gifEncodedPreviewIsCurrent(preview, settingsKey)
    ? preview
    : null
  const sizeInfo =
    plan.plan === null
      ? null
      : gifDisplayedSizeInfo({
          plan: plan.plan,
          settingsKey,
          preview: currentPreview,
          estimate: sizeEstimate,
          format,
        })
  const sampleFrames = plan.plan?.schedule.sourceFrames ?? []
  const frameCount = sampleFrames.length
  const clampedSampleIndex = clampGifPreviewSample(
    selectedSampleIndex,
    frameCount,
  )
  const currentSourceFrame =
    frameCount > 0 ? sampleFrames[clampedSampleIndex] : null
  const activeDraft =
    draftPreview.status === 'ready' &&
    draftPreview.key === settingsKey &&
    draftPreview.url !== null
      ? { ...draftPreview, url: draftPreview.url }
      : null
  const canRun =
    plan.plan !== null &&
    sourceResolution.source !== null &&
    webmFormatError === null &&
    !running &&
    !saving &&
    !queueRunning &&
    (format !== 'webp' || webpCapabilityStatus?.available === true) &&
    (format !== 'webm' || webmCapabilityStatus?.available === true)
  const canSave = canSaveGifEncodedPreview({
    preview: currentPreview,
    settingsKey,
    running: running || queueRunning,
    saving,
  })
  const effectiveCadenceText = gifEffectiveCadenceText(frameStep, speed, authoredFps)
  const selectedPreset =
    presetLibrary.presets.find(
      (preset) => preset.name === selectedPresetName,
    ) ?? null
  const canPersistPresets =
    presetLibrary.storageAvailable && presetLibrary.canPersist

  const clearPreview = (): void => {
    revokePreviewUrl(previewRef.current?.url ?? null)
    previewRef.current = null
    setPreview(null)
  }

  const invalidateQueueWork = (): void => {
    queueRequestRef.current.invalidate()
    queueAbortRef.current?.abort()
    queueAbortRef.current = null
    const retained = queueStateRef.current
    if (retained !== null) {
      queueStateRef.current = releaseGifQueueBytes(retained)
    }
    queueStateRef.current = null
    setQueueState(null)
    setQueueRunning(false)
    setQueueProgress(null)
  }

  const cancelSizeEstimate = (): void => {
    estimateRequestRef.current.invalidate()
    estimateAbortRef.current?.abort()
    estimateAbortRef.current = null
    setSizeEstimate(null)
    setEstimateRunning(false)
  }

  // Supersede in-flight work whenever settings change; a stale run can never
  // publish bytes for settings the user has already moved away from.
  const invalidateRun = (): void => {
    requestRef.current.invalidate()
    abortRef.current?.abort()
    abortRef.current = null
    setRunning(false)
    setProgress(null)
    setRunError(null)
    clearPreview()
    setPhaseMetrics(null)
    cancelSizeEstimate()
    setSaveError(null)
    setSaveStatus(null)
    setPlaying(false)
    invalidateQueueWork()
  }

  const handleClipChange = (nextClipId: string): void => {
    invalidateRun()
    setClipId(nextClipId)
    setRepeat(initialRepeat(snapshot, nextClipId))
    setStartFrameText('0')
    setEndFrameText(String(initialEndFrame(snapshot, nextClipId)))
  }

  const handleFormatChange = (nextFormat: GifExportFormat): void => {
    if (nextFormat === format) {
      return
    }
    // Format is part of the request identity; switching aborts and clears any
    // preview/estimate/queue so bytes can never cross formats.
    invalidateRun()
    setFormat(nextFormat)
  }

  // Probe animated WebP runtime support asynchronously whenever WebP is
  // selected (or the background changes transparency requirements) so an
  // unavailable target is explained and run is disabled before capture.
  useEffect(() => {
    if (webpCapability !== undefined) {
      setProbedWebpCapability(webpCapability)
      return
    }
    if (format !== 'webp') {
      setProbedWebpCapability(null)
      return
    }
    let cancelled = false
    setProbedWebpCapability(null)
    void probeWebp(webpRuntimeHost)
      .then((capability) => {
        if (!cancelled) {
          setProbedWebpCapability(capability)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setProbedWebpCapability(WEBP_PROBE_FAILED_CAPABILITY)
        }
      })
    return () => {
      cancelled = true
    }
  }, [format, probeWebp, webpRuntimeHost, webpCapability])

  // Probe WebCodecs VP8/VP9 support asynchronously whenever WebM video is
  // selected so an unavailable target is explained and run is disabled
  // before any capture/render allocation.
  useEffect(() => {
    if (webmCapability !== undefined) {
      setProbedWebmCapability(webmCapability)
      return
    }
    if (format !== 'webm') {
      setProbedWebmCapability(null)
      return
    }
    let cancelled = false
    setProbedWebmCapability(null)
    const activePlan = plan.plan
    let probeDimensions: { width: number; height: number } | null = null
    if (activePlan !== null) {
      try {
        validateWebmDimensions(activePlan.width, activePlan.height)
        probeDimensions = {
          width: activePlan.width,
          height: activePlan.height,
        }
      } catch {
        probeDimensions = null
      }
    }
    void probeWebm({
      ...(webmRuntime === undefined ? {} : { runtime: webmRuntime }),
      ...(probeDimensions === null ? {} : probeDimensions),
      ...(activePlan === null
        ? {}
        : { frameRate: activePlan.effectiveFps }),
    })
      .then((capability) => {
        if (!cancelled) {
          setProbedWebmCapability(capability)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setProbedWebmCapability(WEBM_PROBE_FAILED_CAPABILITY)
        }
      })
    return () => {
      cancelled = true
    }
  }, [
    format,
    probeWebm,
    webmRuntime,
    webmCapability,
    plan.plan?.width,
    plan.plan?.height,
    plan.plan?.effectiveFps,
  ])

  const handlePresetSave = (): void => {
    if (
      plan.plan === null ||
      sourceResolution.source === null ||
      !presetLibrary.storageAvailable ||
      !presetLibrary.canPersist
    ) {
      setPresetError(
        !presetLibrary.storageAvailable || !presetLibrary.canPersist
          ? (presetLibrary.warning ??
              'Preset storage is unavailable in this environment; export presets cannot be saved.')
          : 'Fix the GIF settings before saving a preset.',
      )
      return
    }
    const clip = snapshot.document.clips.find(
      (candidate) => candidate.id === clipId,
    )
    if (clip === undefined) {
      setPresetError('Choose a clip before saving a preset.')
      return
    }
    let settings: GifPortablePresetSettings
    try {
      settings = createGifPortablePresetSettings({
        width: plan.plan.width,
        height: plan.plan.height,
        background: plan.plan.background,
        alphaPolicy: plan.plan.alphaPolicy,
        frameStep: plan.plan.frameStep,
        speed: plan.plan.speed,
        direction: plan.plan.direction,
        repeat: plan.plan.repeat,
        clip,
        startFrame: plan.plan.startFrame,
        endFrame: plan.plan.endFrame,
        paletteBudget: plan.plan.paletteBudget,
        dither: plan.plan.dither,
        sourceValue,
        cameras,
      })
    } catch (error) {
      setPresetError(
        error instanceof Error
          ? error.message
          : 'Could not capture the current GIF settings.',
      )
      return
    }
    const result = saveGifExportPreset(presetStorage, {
      name: presetNameText,
      settings,
    })
    if (!result.ok || result.library === undefined || result.preset === undefined) {
      setPresetError(result.error ?? 'Could not save the preset.')
      return
    }
    setPresetLibrary(result.library)
    setSelectedPresetName(result.preset.name)
    setPresetNameText(result.preset.name)
    setPresetError(null)
    setPresetExplanations([])
    setPresetStatus(`Saved preset "${result.preset.name}".`)
  }

  const handlePresetApply = (): void => {
    const selected = presetLibrary.presets.find(
      (preset) => preset.name === selectedPresetName,
    )
    if (selected === undefined) {
      setPresetError('Choose a saved preset to apply.')
      return
    }
    const result = planGifExportPresetApply({
      preset: selected,
      document: snapshot.document,
      clipId,
      hiddenPartIds: snapshot.hiddenPartIds,
      viewport,
      currentSourceValue: sourceValue,
    })
    setPresetExplanations([...result.explanations])
    if (!result.ok) {
      setPresetError(result.error)
      setPresetStatus(null)
      return
    }
    // Replacing the form supersedes any fresh/in-flight preview, estimate or
    // encode; the plan is already validated for this project and clip.
    invalidateRun()
    setSourceValue(result.form.sourceValue)
    setWidthText(result.form.widthText)
    setHeightText(result.form.heightText)
    setCustomMode(result.form.customMode)
    setFrameStep(result.form.frameStep)
    setStartFrameText(result.form.startFrameText)
    setEndFrameText(result.form.endFrameText)
    setSpeed(result.form.speed)
    setDirection(result.form.direction)
    setBackgroundKind(result.form.backgroundKind)
    setBackgroundColor(result.form.backgroundColor)
    setPaletteBudget(result.form.paletteBudget)
    setDither(result.form.dither)
    setRepeat(result.form.repeat)
    setPresetError(null)
    setPresetStatus(
      `Applied preset "${selected.name}" to this project's clip and settings.`,
    )
  }

  const handlePresetDelete = (): void => {
    const selected = presetLibrary.presets.find(
      (preset) => preset.name === selectedPresetName,
    )
    if (selected === undefined) {
      setPresetError('Choose a saved preset to delete.')
      return
    }
    const result = deleteGifExportPreset(presetStorage, selected.name)
    if (!result.ok || result.library === undefined) {
      setPresetError(result.error ?? 'Could not delete the preset.')
      return
    }
    setPresetLibrary(result.library)
    setSelectedPresetName('')
    setPresetError(null)
    setPresetExplanations([])
    setPresetStatus(`Deleted preset "${selected.name}".`)
  }

  const applyDimensions = (nextWidth: number, nextHeight: number): void => {
    invalidateRun()
    setWidthText(String(nextWidth))
    setHeightText(String(nextHeight))
    setCustomMode(
      gifPresetSelectionValue({ width: nextWidth, height: nextHeight }) ===
        'custom',
    )
  }

  const handlePresetChange = (value: string): void => {
    if (value === 'custom') {
      invalidateRun()
      setCustomMode(true)
      return
    }
    const parsed = parseGifPresetSelection(value)
    if (parsed !== null) {
      applyDimensions(parsed.width, parsed.height)
    }
  }

  const handleWidthChange = (value: string): void => {
    invalidateRun()
    setWidthText(value)
    setCustomMode(true)
  }

  const handleHeightChange = (value: string): void => {
    invalidateRun()
    setHeightText(value)
    setCustomMode(true)
  }

  const handleSwapOrientation = (): void => {
    const nextWidth = parseDimensionInput(heightText)
    const nextHeight = parseDimensionInput(widthText)
    if (Number.isNaN(nextWidth) || Number.isNaN(nextHeight)) {
      invalidateRun()
      setWidthText(heightText)
      setHeightText(widthText)
      setCustomMode(true)
      return
    }
    applyDimensions(nextWidth, nextHeight)
  }

  const handleViewportAspect = (): void => {
    if (viewportAspectDimensions === null) {
      return
    }
    applyDimensions(viewportAspectDimensions.width, viewportAspectDimensions.height)
  }

  // Native modal dialog: Escape routes through the same close path.
  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) {
      return
    }
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') {
        dialog.showModal()
      } else {
        dialog.setAttribute('open', '')
      }
    }
    closeButtonRef.current?.focus()
    return () => {
      requestRef.current.invalidate()
      abortRef.current?.abort()
      estimateRequestRef.current.invalidate()
      estimateAbortRef.current?.abort()
      estimateAbortRef.current = null
      queueRequestRef.current.invalidate()
      queueAbortRef.current?.abort()
      queueAbortRef.current = null
      const retainedQueue = queueStateRef.current
      if (retainedQueue !== null) {
        queueStateRef.current = releaseGifQueueBytes(retainedQueue)
      }
      queueStateRef.current = null
      revokePreviewUrl(previewRef.current?.url ?? null)
      previewRef.current = null
      previewControllerRef.current?.reset()
      if (dialog.open) {
        dialog.close()
      }
    }
  }, [])

  // A changed plan/snapshot/selection invalidates queued outcomes and aborts
  // active queue work, releasing any retained encoded buffers.
  useEffect(() => {
    if (queueIdentityRef.current === queueIdentity) {
      return
    }
    if (queueIdentityRef.current !== '') {
      invalidateQueueWork()
    }
    queueIdentityRef.current = queueIdentity
  }, [queueIdentity])

  // Clamp the scrub selection whenever the planned schedule changes.
  useEffect(() => {
    setSelectedSampleIndex((current) =>
      clampGifPreviewSample(current, frameCount),
    )
  }, [frameCount])

  // Freeze one preview capture context per form plan; settings changes,
  // close and project replacement reset it and release session/resources.
  useEffect(() => {
    const controller = previewControllerRef.current
    if (controller === null) {
      return
    }
    if (captureSnapshot === null || plan.plan === null) {
      controller.reset()
      return
    }
    const activeSnapshot = captureSnapshot
    const activePlan = plan.plan
    controller.configure({
      settingsKey,
      width: activePlan.width,
      height: activePlan.height,
      sampleFrames: activePlan.schedule.sourceFrames,
      openSession: (signal) =>
        openPreviewSession(activeSnapshot, { signal }),
    })
    return () => {
      controller.reset()
    }
  }, [captureSnapshot, plan.plan, settingsKey, openPreviewSession])

  // Bounded approximate size estimate for the current plan; cleared or
  // superseded on settings changes, cancellation, and fresh encoded bytes.
  useEffect(() => {
    const activePlan = plan.plan
    if (
      format !== 'gif' ||
      captureSnapshot === null ||
      activePlan === null ||
      running ||
      saving ||
      queueRunning ||
      currentPreview !== null
    ) {
      estimateRequestRef.current.invalidate()
      estimateAbortRef.current?.abort()
      estimateAbortRef.current = null
      setSizeEstimate(null)
      setEstimateRunning(false)
      return
    }
    const activeSnapshot = captureSnapshot
    const runKey = settingsKey
    const token = estimateRequestRef.current.begin()
    estimateAbortRef.current?.abort()
    const controller = new AbortController()
    estimateAbortRef.current = controller
    setSizeEstimate(null)
    // Let the draft paint and coalesce edits before allocating another renderer.
    const estimate = async () => {
      if (controller.signal.aborted) return
      setEstimateRunning(true)
      try {
        const estimate = await estimateGif(activeSnapshot, {
          signal: controller.signal,
        })
        if (
          !gifEstimateCanPublish({
            aborted: controller.signal.aborted,
            tokenCurrent: estimateRequestRef.current.isCurrent(token),
            estimateKey: runKey,
            settingsKey: runKey,
            hasFreshEncodedPreview:
              previewRef.current !== null && previewRef.current.key === runKey,
          })
        ) {
          return
        }
        setSizeEstimate({ key: runKey, estimate })
      } catch {
        // Estimates are advisory: cancellation and errors leave raw-only copy.
      } finally {
        if (estimateAbortRef.current === controller) {
          estimateAbortRef.current = null
        }
        if (estimateRequestRef.current.isCurrent(token)) {
          setEstimateRunning(false)
        }
      }
    }
    const timer = window.setTimeout(estimate, 450)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
      if (estimateAbortRef.current === controller) {
        estimateAbortRef.current = null
      }
    }
  }, [
    captureSnapshot,
    plan.plan,
    settingsKey,
    running,
    saving,
    queueRunning,
    currentPreview,
    estimateGif,
    format,
  ])

  // Request the selected sample; the controller coalesces rapid drags and
  // keeps one active capture plus one latest pending request.
  useEffect(() => {
    if (
      captureSnapshot === null ||
      plan.plan === null ||
      running ||
      saving ||
      queueRunning ||
      currentPreview !== null
    ) {
      return
    }
    previewControllerRef.current?.requestSample(clampedSampleIndex)
  }, [
    captureSnapshot,
    plan.plan,
    settingsKey,
    clampedSampleIndex,
    running,
    saving,
    queueRunning,
    currentPreview,
  ])

  // Playback advances through the plan's sample schedule at its planned
  // per-sample delays, looping only for repeating plans.
  useEffect(() => {
    const activePlan = plan.plan
    if (!playing || activePlan === null || frameCount < 2) {
      return
    }
    const delayMs = Math.max(
      10,
      gifPreviewSampleDelayMs(activePlan, clampedSampleIndex),
    )
    const handle = setTimeout(() => {
      const next = nextGifPreviewSample(
        clampedSampleIndex,
        frameCount,
        activePlan.repeat,
      )
      if (next === clampedSampleIndex) {
        setPlaying(false)
        return
      }
      setSelectedSampleIndex(next)
    }, delayMs)
    return () => {
      clearTimeout(handle)
    }
  }, [playing, plan.plan, frameCount, clampedSampleIndex])

  const handleScrubberChange = (value: string): void => {
    setPlaying(false)
    setSelectedSampleIndex(
      clampGifPreviewSample(Number(value), frameCount),
    )
  }

  const handleToggleGuide = (
    guide: 'thirds' | 'safe',
    checked: boolean,
  ): void => {
    setGuides((current) => toggleGifGuide(current, guide, checked))
  }

  const handleQueueCameraToggle = (
    cameraId: string,
    checked: boolean,
  ): void => {
    invalidateQueueWork()
    setQueueSelectedCameraIds(
      toggleGifQueueCameraSelection(
        queueSelectedCameraIds,
        cameras,
        cameraId,
        checked,
      ),
    )
  }

  const handleQueueRun = async (mode: 'fresh' | 'retry'): Promise<void> => {
    if (
      plan.plan === null ||
      queueRunning ||
      running ||
      saving
    ) {
      return
    }
    const activePlan = plan.plan
    const activeSnapshot = snapshot
    const activeQueueIdentity = queueIdentity
    let initialState: GifQueueState
    if (mode === 'retry') {
      const existing = gifQueueStateMatchesIdentity(
        queueStateRef.current,
        activeQueueIdentity,
      )
        ? (queueStateRef.current as GifQueueState)
        : null
      if (existing === null) {
        return
      }
      initialState = prepareGifQueueRetry(existing)
    } else {
      const previous = queueStateRef.current
      if (previous !== null) {
        queueStateRef.current = releaseGifQueueBytes(previous)
      }
      initialState = createGifQueueState(queueSpecs, activeQueueIdentity)
    }
    const token = queueRequestRef.current.begin()
    queueAbortRef.current?.abort()
    const controller = new AbortController()
    queueAbortRef.current = controller
    const isCurrent = (): boolean => queueRequestRef.current.isCurrent(token)
    setPlaying(false)
    previewControllerRef.current?.reset()
    cancelSizeEstimate()
    clearPreview()
    setSaveError(null)
    setSaveStatus(null)
    setQueueProgress(null)
    queueStateRef.current = initialState
    setQueueState(initialState)
    setQueueRunning(true)
    let finalState: GifQueueState | null = null
    try {
      finalState = await runGifQueue({
        initialState,
        getSnapshot: (item) => ({
          document: activeSnapshot.document,
          clip: activePlan.clip,
          hiddenPartIds: activeSnapshot.hiddenPartIds,
          headingDegrees: activeSnapshot.headingDegrees,
          tiltDegrees: activeSnapshot.tiltDegrees,
          ditheredLighting: activeSnapshot.ditheredLighting,
          plan: activePlan,
          source: item.source,
        }),
        render: renderGif,
        save: saveGif,
        signal: controller.signal,
        isCurrent,
        onUpdate: (next) => {
          if (!isCurrent()) {
            return
          }
          queueStateRef.current = next
          setQueueState(next)
        },
        onProgress: (cameraId, nextProgress) => {
          if (!isCurrent() || controller.signal.aborted) {
            return
          }
          setQueueProgress({ cameraId, progress: nextProgress })
        },
      })
    } catch {
      if (isCurrent()) {
        const retained = queueStateRef.current
        if (retained !== null) {
          const cleared = releaseGifQueueBytes(retained)
          queueStateRef.current = cleared
          setQueueState(cleared)
        }
        onStatus('Camera queue failed · editor unchanged')
      }
    } finally {
      if (queueAbortRef.current === controller) {
        queueAbortRef.current = null
      }
      if (isCurrent()) {
        if (finalState !== null) {
          queueStateRef.current = finalState
          setQueueState(finalState)
          onStatus(`Camera queue: ${gifQueueSummaryText(finalState)} · editor unchanged`)
        }
        setQueueRunning(false)
        setQueueProgress(null)
      }
    }
  }

  const handleQueueCancel = (): void => {
    queueAbortRef.current?.abort()
    setQueueProgress(null)
  }

  const handleRun = async (sheet = false): Promise<void> => {
    if (
      captureSnapshot === null ||
      plan.plan === null ||
      running ||
      queueRunning
    ) {
      return
    }
    invalidateQueueWork()
    const activeSnapshot = captureSnapshot
    const activePlan = plan.plan
    const runSettingsKey = settingsKey
    const runFormat = format
    const token = requestRef.current.begin()
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setPlaying(false)
    // Release draft-preview GPU resources/URLs; encode opens its own private
    // session from the same frozen snapshot/plan (sharing the Fit union cache).
    previewControllerRef.current?.reset()
    cancelSizeEstimate()
    clearPreview()
    setRunning(true)
    setProgress(null)
    setRunError(null)
    setPhaseMetrics(null)
    setSaveError(null)
    setSaveStatus(null)
    let latestMetrics: GifExportPhaseMetrics | null = null

    try {
      const renderOptions = {
        signal: controller.signal,
        onProgress: (next: GifExportProgress) => {
          if (
            !controller.signal.aborted &&
            requestRef.current.isCurrent(token)
          ) {
            setProgress(next)
          }
        },
        onPhaseMetrics: (metrics: GifExportPhaseMetrics) => {
          latestMetrics = metrics
        },
      }
      const webpRenderOptions: WebpRenderOptions = {
        ...renderOptions,
        ...(probedWebpCapability === null
          ? {}
          : { capability: probedWebpCapability }),
      }
      const webmRenderOptions: WebmRenderOptions = {
        ...renderOptions,
        ...(webmRuntime === undefined ? {} : { runtime: webmRuntime }),
        ...(probedWebmCapability !== null &&
        probedWebmCapability.supported
          ? { capability: probedWebmCapability }
          : {}),
      }
      const bytes = sheet
        ? await exportRegisteredGifSheet(activeSnapshot, renderOptions)
        : runFormat === 'apng'
          ? await renderApng(activeSnapshot, renderOptions)
          : runFormat === 'webp'
            ? await renderWebp(activeSnapshot, webpRenderOptions)
            : runFormat === 'webm'
              ? await renderWebm(activeSnapshot, webmRenderOptions)
              : await renderGif(activeSnapshot, renderOptions)
      const canPublish = gifEncodeCanPublish({
        aborted: controller.signal.aborted,
        tokenCurrent: requestRef.current.isCurrent(token),
        encodedKey: runSettingsKey,
        settingsKey: runSettingsKey,
      })
      if (!canPublish) {
        return
      }
      const url = createPreviewUrl(bytes, runFormat)
      const encoded: EncodedPreview = {
        key: runSettingsKey,
        bytes,
        filename: animationExportFileName(
          runFormat,
          activeSnapshot.document.name,
          sheet ? 'animation-sheet' : activePlan.clip.name,
        ),
        format: runFormat,
        url,
      }
      previewRef.current = encoded
      setPreview(encoded)
      setPhaseMetrics(
        gifPhaseMetricsForPublish({
          aborted: controller.signal.aborted,
          tokenCurrent: requestRef.current.isCurrent(token),
          encodedKey: runSettingsKey,
          settingsKey: runSettingsKey,
          metrics: latestMetrics,
        }),
      )
      setRunning(false)
      setProgress(null)
    } catch (error) {
      if (
        controller.signal.aborted ||
        !requestRef.current.isCurrent(token)
      ) {
        return
      }
      setRunError(describeGifCaptureError(error))
      setPhaseMetrics(null)
      setRunning(false)
      setProgress(null)
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null
      }
    }
  }

  const handleCancelRun = (): void => {
    requestRef.current.invalidate()
    abortRef.current?.abort()
    abortRef.current = null
    setRunning(false)
    setProgress(null)
    setPhaseMetrics(null)
    previewControllerRef.current?.reset()
    setPlaying(false)
  }

  const handleSave = async (): Promise<void> => {
    if (!canSave || currentPreview === null) {
      return
    }
    const savedFormatLabel = gifExportFormatLabel(currentPreview.format)
    setSaving(true)
    setSaveError(null)
    setSaveStatus(null)
    let savedName: string | null
    try {
      savedName = await saveGif(currentPreview.bytes, currentPreview.filename)
    } catch (error) {
      setSaveError(
        error instanceof Error
          ? error.message
          : `Could not save the ${savedFormatLabel}.`,
      )
      onStatus(`${savedFormatLabel} export failed · editor unchanged`)
      setSaving(false)
      return
    }
    setSaving(false)
    if (savedName === null) {
      setSaveStatus('Save cancelled · preview kept open.')
      onStatus(`${savedFormatLabel} save cancelled · preview kept`)
      return
    }
    onStatus(`Exported ${savedName}`)
    onClose()
  }

  const progressText = progress === null
    ? 'Capturing and encoding…'
    : progress.stage === 'capture'
      ? `Capturing frame ${progress.completed} of ${progress.total}…`
      : `Encoding frame ${progress.completed} of ${progress.total}…`

  const queueOutcome = gifQueueOutcomeState(queueViewState, queueRunning)
  const queueProgressItem =
    queueProgress === null
      ? null
      : queueViewState.items.find(
          (item) => item.cameraId === queueProgress.cameraId,
        ) ?? null
  const queueProgressText =
    queueProgress === null ||
    queueProgressItem === null ||
    queueProgressItem.status !== 'running'
      ? null
      : queueProgress.progress.stage === 'capture'
        ? `${queueProgressItem.label}: capturing frame ${queueProgress.progress.completed} of ${queueProgress.progress.total}…`
        : `${queueProgressItem.label}: encoding frame ${queueProgress.progress.completed} of ${queueProgress.progress.total}…`

  return (
    <dialog
      ref={dialogRef}
      className="turntable-dialog gif-dialog"
      aria-labelledby="gif-dialog-title"
      data-gif-dialog=""
      data-gif-format={format}
      data-gif-queue-state={queueOutcome}
      data-gif-state={
        dialogError !== null
          ? 'invalid'
          : running
            ? 'running'
            : currentPreview !== null
              ? 'ready'
              : runError !== null
                ? 'error'
                : 'pending'
      }
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <div className="turntable-dialog-body">
        <header className="turntable-dialog-header">
          <div>
            <h2 id="gif-dialog-title">
              {format === 'webm'
                ? `Export ${formatOption.title}`
                : `Export Animated ${formatLabel}`}
            </h2>
            <p className="turntable-dialog-subtitle">
              {format === 'webm'
                ? `Active clip at ${authoredFps} fps · VP8/VP9 video, single non-looping pass, opaque background`
                : format === 'apng'
                  ? `Active clip at ${authoredFps} fps · lossless RGBA alpha or solid background`
                  : format === 'webp'
                    ? `Active clip at ${authoredFps} fps · full-color WebP alpha or solid background`
                    : `Active clip at ${authoredFps} fps · transparent edges or solid background`}
            </p>
          </div>
          <button
            ref={closeButtonRef}
            type="button"
            className="turntable-close"
            data-gif-close=""
            disabled={saving}
            onClick={onClose}
          >
            Close
          </button>
        </header>

        <div className="turntable-layout">
          <section className="turntable-preview-panel" aria-label={`${formatLabel} preview`}>
            <div
              className="turntable-preview-frame"
              data-gif-preview-frame=""
              data-gif-draft-state={draftPreview.status}
              aria-busy={dialogBusy || draftPreview.status === 'loading'}
            >
              {currentPreview !== null && currentPreview.url !== null ? (
                <div
                  className="gif-preview-media"
                  data-gif-preview-media="encoded"
                  data-gif-preview-format={currentPreview.format}
                  data-gif-preview-mime={gifPreviewMimeType(currentPreview.format)}
                >
                  <GifEncodedPreviewMedia
                    format={currentPreview.format}
                    url={currentPreview.url}
                    filename={currentPreview.filename}
                  />
                  <GifGuideOverlay guides={guides} />
                </div>
              ) : activeDraft !== null ? (
                <div
                  className="gif-preview-media"
                  data-gif-preview-media="draft"
                >
                  <img
                    className="turntable-preview-canvas"
                    data-gif-draft-preview=""
                    data-gif-draft-source-frame={String(activeDraft.sourceFrame)}
                    src={activeDraft.url}
                    alt={`Clean output preview of source frame ${activeDraft.sourceFrame}`}
                  />
                  <GifGuideOverlay guides={guides} />
                </div>
              ) : (
                <p className="turntable-preview-empty">
                  {dialogError !== null
                    ? 'Fix the settings to preview.'
                    : running
                      ? progressText
                      : draftPreview.status === 'loading'
                        ? 'Rendering clean preview…'
                        : 'Scrub to preview the clean output before encoding.'}
                </p>
              )}
            </div>
            {draftPreview.error !== null &&
              currentPreview === null &&
              !running && (
                <p
                  className="turntable-message turntable-message--error"
                  data-gif-preview-error=""
                  role="alert"
                >
                  {draftPreview.error}
                </p>
              )}
            <div className="gif-scrubber" data-gif-scrubber="">
              <button
                type="button"
                className="gif-play-toggle"
                data-gif-play-toggle=""
                aria-pressed={playing}
                aria-label={playing ? 'Pause output preview' : 'Play output preview'}
                disabled={
                  plan.plan === null ||
                  frameCount < 2 ||
                  dialogBusy
                }
                onClick={() => setPlaying((current) => !current)}
              >
                {playing ? 'Pause' : 'Play'}
              </button>
              <input
                type="range"
                className="gif-scrubber-range"
                data-gif-scrubber-range=""
                min={0}
                max={Math.max(0, frameCount - 1)}
                step={1}
                value={clampedSampleIndex}
                disabled={
                  plan.plan === null ||
                  frameCount < 1 ||
                  dialogBusy
                }
                aria-label="Source frame"
                onChange={(event) =>
                  handleScrubberChange(event.currentTarget.value)
                }
              />
              <span
                className="gif-scrubber-label"
                data-gif-scrubber-label=""
                data-gif-source-frame={
                  currentSourceFrame === null
                    ? ''
                    : String(currentSourceFrame)
                }
              >
                {plan.plan !== null
                  ? gifPreviewFrameLabel(clampedSampleIndex, plan.plan)
                  : 'No frames'}
              </span>
            </div>
            {plan.plan && sourceResolution.source && sourceResolution.source.kind !== 'fit' && (
              <GifClearance document={snapshot.document} hiddenPartIds={snapshot.hiddenPartIds}
                plan={plan.plan} source={sourceResolution.source} disabled={dialogBusy}
                jump={handleScrubberChange} />
            )}
            {seamReport !== null && (
              <GifSeamReportPanel report={seamReport} />
            )}
            <fieldset className="turntable-presets gif-guides" data-gif-guides="">
              <legend>Framing guides</legend>
              <label className="turntable-field turntable-field--inline">
                <input
                  type="checkbox"
                  data-gif-guides-thirds=""
                  checked={guides.thirds}
                  onChange={(event) =>
                    handleToggleGuide('thirds', event.currentTarget.checked)
                  }
                />
                <span>Thirds</span>
              </label>
              <label className="turntable-field turntable-field--inline">
                <input
                  type="checkbox"
                  data-gif-guides-safe=""
                  checked={guides.safe}
                  onChange={(event) =>
                    handleToggleGuide('safe', event.currentTarget.checked)
                  }
                />
                <span>Safe area</span>
              </label>
              <small>Overlay only — never captured or saved.</small>
            </fieldset>
            {shotPlanReuse !== null && (
              <p
                className="turntable-message"
                data-gif-shot-plan-reuse=""
                role="status"
              >
                Reused shot plan: {shotPlanReuse.compositionText}
              </p>
            )}
            <div className="turntable-summary" data-gif-summary="" data-gif-summary-format={format} role="status" aria-live="polite">
              {plan.plan !== null
                ? gifPlanSummary(plan.plan, format)
                : 'Adjust the settings until the export is valid.'}
            </div>
            {sizeInfo !== null && (
              <div
                className="turntable-summary"
                data-gif-size=""
                data-gif-size-kind={sizeInfo.kind}
                data-gif-estimating={estimateRunning ? 'true' : 'false'}
                role="status"
                aria-live="polite"
              >
                {sizeInfo.text}
                {estimateRunning && sizeInfo.kind === 'raw-only'
                  ? ' · estimating approximate size…'
                  : ''}
              </div>
            )}
            {currentPreview !== null && phaseMetrics !== null && (
              <div
                className="turntable-summary"
                data-gif-phases=""
                data-gif-phase-executor={phaseMetrics.executor}
                data-gif-dominant-phase={phaseMetrics.dominantPhase}
                data-gif-max-queue={String(phaseMetrics.maxQueueDepth)}
                data-gif-max-outstanding-frames={String(phaseMetrics.maxOutstandingFrames)}
                data-gif-max-queue-bytes={String(phaseMetrics.maxQueueBytes)}
                role="status"
                aria-live="polite"
              >
                {gifPhaseMetricsText(phaseMetrics)}
              </div>
            )}
            {snapshot.hasStagedPoses && (
              <p className="turntable-message" data-gif-staged-warning="" role="status">
                Exports committed clip keys only — unkeyed staged poses are not
                included.
              </p>
            )}
          </section>

          <section className="turntable-settings" aria-label={`${formatLabel} settings`}>
            <label className="turntable-field">
              <span>Format</span>
              <select
                data-gif-format-select=""
                value={format}
                disabled={dialogBusy}
                onChange={(event) =>
                  handleFormatChange(event.target.value as GifExportFormat)
                }
              >
                {GIF_EXPORT_FORMATS.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.title}
                    {option.id === DEFAULT_GIF_EXPORT_FORMAT ? ' (default)' : ''}
                  </option>
                ))}
              </select>
              <small>
                {format === 'apng'
                  ? `Lossless full RGBA alpha (${formatOption.mimeType}, ${formatOption.extension}) · solid backgrounds composite opaque`
                  : format === 'webp'
                    ? `Full-color WebP with alpha on supported targets (${formatOption.mimeType}, ${formatOption.extension}) · solid backgrounds composite opaque`
                    : format === 'webm'
                      ? `Playable VP8/VP9 video, single pass, opaque (${formatOption.mimeType}, ${formatOption.extension})`
                      : `Indexed color with optional dithering (${formatOption.mimeType}, ${formatOption.extension})`}
              </small>
            </label>

            {format === 'webm' && webmCapabilityStatus !== null && (
              <p
                className={`turntable-message${
                  webmCapabilityStatus.state === 'unavailable'
                    ? ' turntable-message--error'
                    : ''
                }`}
                data-gif-webm-capability={webmCapabilityStatus.state}
                data-gif-webm-codec={webmCapabilityStatus.codec ?? ''}
                data-gif-webm-message=""
                data-gif-webm-mime={webmCapabilityStatus.mimeType}
                data-gif-webm-extension={webmCapabilityStatus.extension}
                role={
                  webmCapabilityStatus.state === 'unavailable'
                    ? 'alert'
                    : 'status'
                }
                aria-live="polite"
              >
                {webmCapabilityStatus.message}
              </p>
            )}

            {format === 'webp' && webpCapabilityStatus !== null && (
              <p
                className={`turntable-message${
                  webpCapabilityStatus.state === 'unavailable'
                    ? ' turntable-message--error'
                    : ''
                }`}
                data-gif-webp-capability={webpCapabilityStatus.state}
                data-gif-webp-capability-status={
                  webpCapabilityStatus.capabilityStatus ?? 'pending'
                }
                data-gif-webp-message=""
                role={
                  webpCapabilityStatus.state === 'unavailable'
                    ? 'alert'
                    : 'status'
                }
                aria-live="polite"
              >
                {webpCapabilityStatus.message}
              </p>
            )}

            <fieldset className="turntable-presets" data-gif-presets="">
              <legend>Export presets</legend>
              {presetLibrary.warning !== null && (
                <p
                  className="turntable-message"
                  data-gif-preset-storage-warning=""
                  role="status"
                >
                  {presetLibrary.warning}
                </p>
              )}
              <label className="turntable-field">
                <span>Saved preset</span>
                <select
                  data-gif-preset-select=""
                  value={selectedPresetName}
                  disabled={dialogBusy || presetLibrary.presets.length === 0}
                  onChange={(event) => {
                    setSelectedPresetName(event.target.value)
                    setPresetError(null)
                    setPresetStatus(null)
                    setPresetExplanations([])
                  }}
                >
                  <option value="">
                    {presetLibrary.presets.length === 0
                      ? 'No saved presets'
                      : 'Choose a preset…'}
                  </option>
                  {presetLibrary.presets.map((preset) => (
                    <option key={preset.name} value={preset.name}>
                      {preset.name}
                    </option>
                  ))}
                </select>
                {selectedPreset !== null && (
                  <small data-gif-preset-details="">
                    {describeGifExportPreset(selectedPreset, authoredFps)}
                  </small>
                )}
              </label>
              <button
                type="button"
                data-gif-preset-apply=""
                disabled={selectedPreset === null || dialogBusy}
                onClick={handlePresetApply}
              >
                Apply preset
              </button>
              <button
                type="button"
                data-gif-preset-delete=""
                disabled={
                  selectedPreset === null ||
                  running ||
                  saving ||
                  !canPersistPresets
                }
                onClick={handlePresetDelete}
              >
                Delete preset
              </button>
              <label className="turntable-field">
                <span>Save current settings as</span>
                <input
                  type="text"
                  data-gif-preset-name=""
                  value={presetNameText}
                  maxLength={64}
                  placeholder="Preset name"
                  disabled={dialogBusy}
                  onChange={(event) => setPresetNameText(event.target.value)}
                />
              </label>
              <button
                type="button"
                data-gif-preset-save=""
                disabled={
                  plan.plan === null ||
                  sourceResolution.source === null ||
                  running ||
                  saving ||
                  !canPersistPresets
                }
                onClick={handlePresetSave}
              >
                Save preset
              </button>
              <small>
                Portable settings only — dimensions, timing, background,
                quality, direction and source strategy. Camera, sequence and
                clip references stay project-local; document data, output
                paths and credentials are never stored.
              </small>
              {presetStatus !== null && (
                <p
                  className="turntable-message"
                  data-gif-preset-status=""
                  role="status"
                  aria-live="polite"
                >
                  {presetStatus}
                </p>
              )}
              {presetError !== null && (
                <p
                  className="turntable-message turntable-message--error"
                  data-gif-preset-error=""
                  role="alert"
                >
                  {presetError}
                </p>
              )}
              {presetExplanations.length > 0 && (
                <ul className="turntable-message" data-gif-preset-explanations="">
                  {presetExplanations.map((explanation, index) => (
                    <li key={index} data-gif-preset-explanation="">
                      {explanation}
                    </li>
                  ))}
                </ul>
              )}
            </fieldset>

            <label className="turntable-field">
              <span>Clip</span>
              <select
                data-gif-clip=""
                value={clipId}
                disabled={dialogBusy}
                onChange={(event) => handleClipChange(event.target.value)}
              >
                {snapshot.document.clips.map((clip) => (
                  <option key={clip.id} value={clip.id}>
                    {clip.name}
                  </option>
                ))}
              </select>
              <small>Defaults to the active clip</small>
            </label>

            <fieldset className="turntable-presets" data-gif-range="">
              <legend>Source range</legend>
              <label className="turntable-field turntable-field--inline">
                <span>Start</span>
                <input
                  type="number"
                  data-gif-start-frame=""
                  min={0}
                  step={1}
                  value={startFrameText}
                  disabled={dialogBusy}
                  onChange={(event) => {
                    invalidateRun()
                    setStartFrameText(event.target.value)
                  }}
                />
              </label>
              <label className="turntable-field turntable-field--inline">
                <span>End</span>
                <input
                  type="number"
                  data-gif-end-frame=""
                  min={1}
                  step={1}
                  value={endFrameText}
                  disabled={dialogBusy}
                  onChange={(event) => {
                    invalidateRun()
                    setEndFrameText(event.target.value)
                  }}
                />
              </label>
              <small>
                Loop samples [start, end); play-once appends the end pose and
                holds it one source tick.
              </small>
            </fieldset>

            <label className="turntable-field">
              <span>View</span>
              <select
                data-gif-source=""
                value={sourceValue}
                disabled={dialogBusy}
                onChange={(event) => {
                  invalidateRun()
                  setSourceValue(event.target.value)
                }}
              >
                {sourceOptions.map((option) => (
                  <option
                    key={option.value}
                    value={option.value}
                    disabled={!option.available}
                    title={option.reason ?? undefined}
                  >
                    {option.available
                      ? option.label
                      : `${option.label} (unavailable)`}
                  </option>
                ))}
              </select>
              <small>
                {sourceResolution.error ??
                  `Framing: ${sourceResolution.label} · saved cameras never recenter`}
              </small>
            </label>

            {format === 'gif' && (
            <fieldset
              className="turntable-presets gif-queue"
              data-gif-queue=""
              data-gif-queue-state={queueOutcome}
              aria-busy={queueRunning}
            >
              <legend>Multi-camera queue</legend>
              <small>
                Queue separate GIFs from one shared clip, timing, dimensions
                and palette; each item uses its explicit saved camera source
                and never changes the active viewport or playhead.
              </small>
              {cameras.length === 0 ? (
                <p
                  className="turntable-message"
                  data-gif-queue-empty=""
                  role="status"
                >
                  No saved cameras to queue. Save a camera, then select it here.
                </p>
              ) : (
                <ul className="gif-queue-cameras" data-gif-queue-cameras="">
                  {cameras.map((camera) => {
                    const order = queueOrderedCameraIds.indexOf(camera.id)
                    return (
                      <li key={camera.id}>
                        <label className="turntable-field turntable-field--inline">
                          <input
                            type="checkbox"
                            data-gif-queue-camera={camera.id}
                            checked={order >= 0}
                            disabled={dialogBusy}
                            onChange={(event) =>
                              handleQueueCameraToggle(
                                camera.id,
                                event.currentTarget.checked,
                              )
                            }
                          />
                          <span>
                            {order >= 0 ? `${order + 1}. ` : ''}
                            {gifQueueCameraLabel(camera)}
                          </span>
                        </label>
                      </li>
                    )
                  })}
                </ul>
              )}
              {queueSpecs.length > 0 && (
                <ol className="gif-queue-items" data-gif-queue-list="">
                  {queueViewState.items.map((item, index) => (
                    <li
                      key={item.cameraId}
                      data-gif-queue-item={item.cameraId}
                      data-gif-queue-order={String(index + 1)}
                      data-gif-queue-status={item.status}
                      data-gif-queue-source={item.sourceIdentity}
                      data-gif-queue-request={item.requestIdentity}
                    >
                      <span data-gif-queue-label="">
                        {index + 1}. {item.label}
                      </span>{' '}
                      <code
                        data-gif-queue-filename=""
                        data-gif-queue-planned-filename={item.filename}
                      >
                        {item.savedFilename ?? item.filename}
                      </code>{' '}
                      <span data-gif-queue-outcome="">
                        {gifQueueItemStatusText(item)}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
              <div className="turntable-actions">
                <button
                  type="button"
                  data-gif-queue-run=""
                  disabled={!canRunQueue}
                  aria-busy={queueRunning}
                  onClick={() => void handleQueueRun('fresh')}
                >
                  {queueRunning ? 'Exporting queue…' : 'Export selected cameras'}
                </button>
                {queueRunning && (
                  <button
                    type="button"
                    data-gif-queue-cancel=""
                    onClick={handleQueueCancel}
                  >
                    Cancel queue
                  </button>
                )}
                <button
                  type="button"
                  data-gif-queue-retry=""
                  disabled={!canRetryQueue}
                  onClick={() => void handleQueueRun('retry')}
                >
                  Retry unfinished
                </button>
              </div>
              {queueProgressText !== null && queueRunning && (
                <p
                  className="turntable-message"
                  data-gif-queue-progress=""
                  role="status"
                  aria-live="polite"
                >
                  {queueProgressText}
                </p>
              )}
              {queueRunning && (
                <p
                  className="turntable-message"
                  data-gif-queue-running=""
                  role="status"
                  aria-live="polite"
                >
                  Rendering and saving cameras one at a time; finished files are
                  released before the next item starts.
                </p>
              )}
              <small>
                Unique sanitized file names are shown before writing. Native
                saves refuse to overwrite an existing destination; browser
                downloads keep their normal download behavior. Retry skips
                already-saved items and reuses retained bytes when only saving
                was cancelled or failed.
              </small>
            </fieldset>
            )}

            <label className="turntable-field">
              <span>Size</span>
              <select
                data-gif-size=""
                value={sizeSelection}
                disabled={dialogBusy}
                onChange={(event) => handlePresetChange(event.target.value)}
              >
                {GIF_EXPORT_PRESETS.map((preset) => (
                  <option
                    key={preset.id}
                    value={
                      preset.width === preset.height
                        ? preset.width
                        : `${preset.width}x${preset.height}`
                    }
                  >
                    {preset.label}
                  </option>
                ))}
                <option value="custom">Custom dimensions</option>
              </select>
              <small data-gif-displayed-size="">
                {plan.plan !== null
                  ? `${plan.plan.width} × ${plan.plan.height} px`
                  : `Integer width and height from ${MIN_GIF_DIMENSION} to ${MAX_GIF_DIMENSION} px`}
              </small>
            </label>

            <fieldset className="turntable-presets" data-gif-dimensions="">
              <legend>Output dimensions</legend>
              <label className="turntable-field turntable-field--inline">
                <span>Width</span>
                <input
                  type="number"
                  data-gif-width=""
                  min={MIN_GIF_DIMENSION}
                  max={MAX_GIF_DIMENSION}
                  step={1}
                  value={widthText}
                  disabled={dialogBusy}
                  onChange={(event) => handleWidthChange(event.target.value)}
                />
              </label>
              <label className="turntable-field turntable-field--inline">
                <span>Height</span>
                <input
                  type="number"
                  data-gif-height=""
                  min={MIN_GIF_DIMENSION}
                  max={MAX_GIF_DIMENSION}
                  step={1}
                  value={heightText}
                  disabled={dialogBusy}
                  onChange={(event) => handleHeightChange(event.target.value)}
                />
              </label>
              <button
                type="button"
                data-gif-swap-orientation=""
                disabled={dialogBusy}
                onClick={handleSwapOrientation}
              >
                Swap width / height
              </button>
              <button
                type="button"
                data-gif-viewport-aspect=""
                disabled={
                  viewportAspectDimensions === null || dialogBusy
                }
                title={
                  viewportAspectDimensions === null
                    ? 'No frozen viewport aspect is available.'
                    : `Use the viewport aspect at ${viewportAspectDimensions.width} × ${viewportAspectDimensions.height} px`
                }
                onClick={handleViewportAspect}
              >
                Match viewport aspect
              </button>
              {viewportAspectDimensions !== null && (
                <small data-gif-viewport-aspect-hint="">
                  Viewport aspect {viewportAspect!.toFixed(2)} →{' '}
                  {viewportAspectDimensions.width} ×{' '}
                  {viewportAspectDimensions.height} px
                </small>
              )}
            </fieldset>

            <label className="turntable-field">
              <span>Frame rate / step</span>
              <select
                data-gif-frame-step=""
                value={frameStep}
                disabled={dialogBusy}
                onChange={(event) => {
                  invalidateRun()
                  setFrameStep(Number(event.target.value))
                }}
              >
                {fpsPresets.map((fpsPreset) => {
                  const candidate = authoredFps / fpsPreset
                  return (
                    <option key={candidate} value={candidate}>
                      {candidate === 1
                        ? 'Every frame'
                        : `Every ${candidate}th frame`}{' '}
                      · {fpsPreset} fps
                    </option>
                  )
                })}
              </select>
              <small data-gif-effective-cadence="">
                {effectiveCadenceText} · keeps full range duration
              </small>
            </label>

            <label className="turntable-field">
              <span>Speed</span>
              <select
                data-gif-speed=""
                value={speed}
                disabled={dialogBusy}
                onChange={(event) => {
                  invalidateRun()
                  setSpeed(Number(event.target.value))
                }}
              >
                {GIF_SPEED_PRESETS.map((candidate) => (
                  <option key={candidate} value={candidate}>
                    {formatGifSpeed(candidate)}
                    {candidate === 1 ? ' (normal)' : ''}
                  </option>
                ))}
              </select>
              <small>
                Rational time scaling from 0.25× through 2× · duration changes,
                sampled poses do not.
              </small>
            </label>

            <label className="turntable-field">
              <span>Direction</span>
              <select
                data-gif-direction=""
                value={direction}
                disabled={dialogBusy}
                onChange={(event) => {
                  invalidateRun()
                  setDirection(event.target.value as GifDirection)
                }}
              >
                {GIF_DIRECTION_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
              <small>
                Reverse reverses held samples; ping-pong turns once at the far
                endpoint without a duplicated turn frame.
              </small>
            </label>

            <label className="turntable-field">
              <span>Palette budget</span>
              <select
                data-gif-palette=""
                value={paletteBudget}
                disabled={dialogBusy}
                onChange={(event) => {
                  invalidateRun()
                  setPaletteBudget(event.target.value as GifPaletteBudget)
                }}
              >
                {GIF_PALETTE_BUDGETS.map((budget) => (
                  <option key={budget.id} value={budget.id}>
                    {budget.label}
                    {budget.id === DEFAULT_GIF_PALETTE_BUDGET ? ' (default)' : ''}
                  </option>
                ))}
              </select>
              <small>
                Global palette colors including the transparency slot · default
                High
              </small>
            </label>

            <label className="turntable-field turntable-field--inline">
              <input
                type="checkbox"
                data-gif-dither=""
                checked={dither}
                disabled={dialogBusy}
                onChange={(event) => {
                  invalidateRun()
                  setDither(event.target.checked)
                }}
              />
              <span>Ordered dithering</span>
              <small>
                Image-space Bayer dithering for quantized palettes — separate
                from authored lighting grain
              </small>
            </label>

            <label className="turntable-field">
              <span>Alpha policy</span>
              <select
                data-gif-alpha-policy=""
                value={alphaPolicy}
                disabled={dialogBusy}
                onChange={(event) => {
                  invalidateRun()
                  setBackgroundKind(
                    event.target.value === 'binary' ? 'transparent' : 'solid',
                  )
                }}
              >
                {GIF_ALPHA_POLICIES.map((policy) => (
                  <option key={policy.id} value={policy.id}>
                    {policy.label}
                  </option>
                ))}
              </select>
              <small>
                Binary transparency uses alpha &lt; 128; composite blends onto
                the solid background color.
              </small>
            </label>

            <fieldset className="turntable-presets">
              <legend>Background</legend>
              <label className="turntable-field turntable-field--inline">
                <input
                  type="radio"
                  name="gif-background"
                  data-gif-background-transparent=""
                  checked={backgroundKind === 'transparent'}
                  disabled={dialogBusy}
                  onChange={() => {
                    invalidateRun()
                    setBackgroundKind('transparent')
                  }}
                />
                <span>Transparent</span>
              </label>
              <label className="turntable-field turntable-field--inline">
                <input
                  type="radio"
                  name="gif-background"
                  data-gif-background-solid=""
                  checked={backgroundKind === 'solid'}
                  disabled={dialogBusy}
                  onChange={() => {
                    invalidateRun()
                    setBackgroundKind('solid')
                  }}
                />
                <span>Solid color</span>
              </label>
              {backgroundKind === 'solid' && (
                <label className="turntable-field turntable-field--inline">
                  <span>Color</span>
                  <input
                    type="color"
                    data-gif-background-color=""
                    value={backgroundColor}
                    disabled={dialogBusy}
                    onChange={(event) => {
                      invalidateRun()
                      setBackgroundColor(event.target.value)
                    }}
                  />
                </label>
              )}
            </fieldset>

            {format === 'webm' && (
              <p
                className="turntable-message"
                data-gif-webm-background=""
                role="status"
              >
                {background.kind === 'solid'
                  ? 'WebM video is always opaque: transparent pixels composite onto the selected solid background color.'
                  : 'WebM video is always opaque: transparent pixels composite onto black (#000000).'}
              </p>
            )}

            <label className="turntable-field turntable-field--inline">
              <input
                type="checkbox"
                data-gif-repeat=""
                checked={repeat}
                disabled={dialogBusy}
                onChange={(event) => {
                  invalidateRun()
                  setRepeat(event.target.checked)
                }}
              />
              <span>Repeat (loop)</span>
              <small>
                {format === 'webm'
                  ? 'WebM plays one non-looping pass; this only controls whether the loop endpoint is sampled'
                  : 'Defaults to the clip loop setting'}
              </small>
            </label>

            {dialogError !== null && (
              <p
                className="turntable-message turntable-message--error"
                data-gif-error=""
                role="alert"
              >
                {dialogError}
              </p>
            )}
            {runError !== null && (
              <p
                className="turntable-message turntable-message--error"
                data-gif-run-error=""
                role="alert"
              >
                {runError}
              </p>
            )}
            {running && (
              <p
                className="turntable-message"
                data-gif-progress=""
                role="status"
                aria-live="polite"
              >
                {progressText}
              </p>
            )}
            {saveError !== null && (
              <p
                className="turntable-message turntable-message--error"
                data-gif-save-error=""
                role="alert"
              >
                {saveError}
              </p>
            )}
            {saveStatus !== null && (
              <p
                className="turntable-message"
                data-gif-save-status=""
                role="status"
                aria-live="polite"
              >
                {saveStatus}
              </p>
            )}

            <div className="turntable-actions">
              <button
                type="button"
                data-gif-export=""
                disabled={!canRun}
                aria-busy={running}
                onClick={() => void handleRun()}
              >
                {running ? 'Exporting…' : 'Capture & Encode'}
              </button>
              {format === 'gif' && snapshot.document.clips.length > 1 && (
                <button type="button" data-gif-sheet=""
                  title="All clips in project order, up to 12. Choose a static saved camera. Short clips hold their final pose. Maximum 20 MB."
                  disabled={!canRun || captureSnapshot?.source?.kind !== 'camera' || captureSnapshot.source.animated}
                  onClick={() => void handleRun(true)}>
                  Encode clip sheet
                </button>
              )}
              {running && (
                <button
                  type="button"
                  data-gif-cancel-run=""
                  onClick={handleCancelRun}
                >
                  Cancel export
                </button>
              )}
              <button
                type="button"
                data-gif-save=""
                disabled={!canSave}
                aria-busy={saving}
                onClick={() => void handleSave()}
              >
                {saving ? 'Saving…' : `Save ${formatLabel}`}
              </button>
              <button
                type="button"
                data-gif-cancel=""
                disabled={saving}
                onClick={onClose}
              >
                Cancel
              </button>
            </div>
          </section>
        </div>
      </div>
    </dialog>
  )
}
