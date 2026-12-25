/**
 * Pure helpers for the animated-GIF export dialog.
 *
 * Everything here is independent of React and WebGL so summary text, the
 * settings key, color conversion, request supersession and error wording
 * stay testable in the node test environment, mirroring the turntable
 * dialog model.
 */

import type { NamedCameraRecord } from '../editor/document'
import { ANIMATION_FPS, type AnimationClip, type ClipFps } from '../editor/animationTypes'
import {
  DEFAULT_GIF_EXPORT_SIZE,
  GIF_EXPORT_PRESETS,
  gifEffectiveFps,
  gifExportFileName,
  gifFpsForFrameStep,
  type GifAlphaPolicy,
  type GifBackground,
  type GifDirection,
  type GifExportPlan,
  type GifExportSettingsInput,
  type GifPaletteBudget,
} from '../export/gifPlan'
import { APNG_MIME_TYPE, apngExportFileName } from '../export/apngEncoder'
import {
  WEBP_ANIMATION_EXTENSION,
  WEBP_ANIMATION_MIME_TYPE,
  webpExportFileName,
  type WebpAnimationCapability,
} from '../export/webpAnimationEncoder'
import {
  WEBM_VIDEO_EXTENSION,
  WEBM_VIDEO_MIME_TYPE,
  validateWebmDimensions,
  webmVideoFileName,
  type WebmVideoCapability,
} from '../export/webmVideoEncoder'
import type {
  GifExportPhaseMetrics,
  GifSizeEstimate,
} from '../export/gifRenderer'
import {
  shotSourceKey,
  type ShotCameraPose,
  type ShotSource,
} from '../export/shotResolution'

/** One concrete output rectangle, in pixels. */
export interface GifDimensions {
  readonly width: number
  readonly height: number
}

/** Animated export container choice. GIF stays the default everywhere. */
export type GifExportFormat = 'gif' | 'apng' | 'webp' | 'webm'

export interface GifExportFormatOption {
  readonly id: GifExportFormat
  readonly label: string
  readonly title: string
  readonly mimeType: string
  readonly extension: string
}

export const GIF_EXPORT_FORMATS: readonly GifExportFormatOption[] = [
  {
    id: 'gif',
    label: 'GIF',
    title: 'Animated GIF',
    mimeType: 'image/gif',
    extension: '.gif',
  },
  {
    id: 'apng',
    label: 'APNG',
    title: 'Animated PNG (APNG, lossless)',
    mimeType: APNG_MIME_TYPE,
    extension: '.apng',
  },
  {
    id: 'webp',
    label: 'WebP',
    title: 'Animated WebP (full color)',
    mimeType: WEBP_ANIMATION_MIME_TYPE,
    extension: WEBP_ANIMATION_EXTENSION,
  },
  {
    id: 'webm',
    label: 'WebM video',
    title: 'WebM video (VP8/VP9)',
    mimeType: WEBM_VIDEO_MIME_TYPE,
    extension: WEBM_VIDEO_EXTENSION,
  },
]

export const DEFAULT_GIF_EXPORT_FORMAT: GifExportFormat = 'gif'

const FORMAT_VALIDATION_MESSAGE =
  'Export format must be gif, apng, webp or webm; received '

/** Short format label used in dialog copy (`GIF` / `APNG` / `WebP` / `WebM video`). */
export function gifExportFormatLabel(format: GifExportFormat = 'gif'): string {
  const option = GIF_EXPORT_FORMATS.find((candidate) => candidate.id === format)
  if (option === undefined) {
    throw new Error(`${FORMAT_VALIDATION_MESSAGE}${String(format)}.`)
  }
  return option.label
}

/** Format descriptor (label, title, MIME, extension) for a choice. */
export function gifExportFormatOption(
  format: GifExportFormat = 'gif',
): GifExportFormatOption {
  const option = GIF_EXPORT_FORMATS.find((candidate) => candidate.id === format)
  if (option === undefined) {
    throw new Error(`${FORMAT_VALIDATION_MESSAGE}${String(format)}.`)
  }
  return option
}

/**
 * Infer the save format from a finished filename (`.apng` => APNG,
 * `.webp` => WebP, `.webm` => WebM video, else GIF).
 */
export function gifExportFormatFromFilename(filename: string): GifExportFormat {
  if (/\.webm$/i.test(filename)) {
    return 'webm'
  }
  if (/\.webp$/i.test(filename)) {
    return 'webp'
  }
  return /\.apng$/i.test(filename) ? 'apng' : 'gif'
}

/** MIME type for the encoded preview URL of a format choice. */
export function gifPreviewMimeType(
  format: GifExportFormat = 'gif',
): string {
  return gifExportFormatOption(format).mimeType
}

/** Format-aware sanitized `<project>-<clip>.<ext>` export filename. */
export function animationExportFileName(
  format: GifExportFormat,
  projectName: string,
  clipName: string,
): string {
  if (format === 'apng') {
    return apngExportFileName(projectName, clipName)
  }
  if (format === 'webp') {
    return webpExportFileName(projectName, clipName)
  }
  if (format === 'webm') {
    return webmVideoFileName(projectName, clipName)
  }
  return gifExportFileName(projectName, clipName)
}

/**
 * WebM video capability status for the dialog. A null capability means the
 * asynchronous WebCodecs probe has not resolved yet; unsupported targets show
 * the probe's clear reason and GIF fallback before capture and disable run.
 */
export type GifWebmCapabilityState = 'checking' | 'ready' | 'unavailable'

export interface GifWebmCapabilityStatus {
  readonly state: GifWebmCapabilityState
  readonly available: boolean
  /** Actionable status/unavailable copy; never an empty string. */
  readonly message: string
  /** Codec/container capabilities reported by the probe, when resolved. */
  readonly codec: WebmVideoCapability['codec'] | null
  readonly codecId: WebmVideoCapability['codecId'] | null
  readonly mimeType: typeof WEBM_VIDEO_MIME_TYPE
  readonly extension: typeof WEBM_VIDEO_EXTENSION
}

export function gifWebmCapabilityStatus(
  capability: WebmVideoCapability | null,
): GifWebmCapabilityStatus {
  if (capability === null) {
    return {
      state: 'checking',
      available: false,
      message: 'Checking WebM video encoding support on this target…',
      codec: null,
      codecId: null,
      mimeType: WEBM_VIDEO_MIME_TYPE,
      extension: WEBM_VIDEO_EXTENSION,
    }
  }
  if (!capability.supported) {
    return {
      state: 'unavailable',
      available: false,
      message:
        capability.message.length > 0
          ? capability.message
          : 'WebM video export is unavailable on this target. Export an animated GIF instead.',
      codec: null,
      codecId: null,
      mimeType: capability.mimeType,
      extension: capability.extension,
    }
  }
  return {
    state: 'ready',
    available: true,
    message:
      capability.message.length > 0
        ? capability.message
        : `WebM video export is supported (${String(capability.codec).toUpperCase()}, ${capability.mimeType}, ${capability.extension}).`,
    codec: capability.codec ?? null,
    codecId: capability.codecId ?? null,
    mimeType: capability.mimeType,
    extension: capability.extension,
  }
}

/**
 * WebM requires even integer frame dimensions within the shared output gate.
 * Returns a user-facing message, or null when the plan is representable.
 */
export function gifWebmDimensionError(
  width: number,
  height: number,
): string | null {
  try {
    validateWebmDimensions(width, height)
    return null
  } catch (error) {
    return error instanceof Error
      ? error.message
      : 'WebM video dimensions must be even integers within the output gate.'
  }
}

export type GifWebpCapabilityState = 'checking' | 'ready' | 'unavailable'

export interface GifWebpCapabilityStatus {
  readonly state: GifWebpCapabilityState
  /** True only when the format can run for the current background choice. */
  readonly available: boolean
  /** Actionable status/unavailable copy; never an empty string. */
  readonly message: string
  /** Capability status reported by the encoder probe, when resolved. */
  readonly capabilityStatus: WebpAnimationCapability['status'] | null
}

/**
 * Decide whether an animated WebP job can run for the current background and
 * explain why not before capture. Transparent backgrounds require alpha
 * support; solid backgrounds may use an opaque-only canvas encoder. A missing
 * capability means the asynchronous probe has not resolved yet.
 */
export function gifWebpCapabilityStatus(
  capability: WebpAnimationCapability | null,
  transparent: boolean,
): GifWebpCapabilityStatus {
  if (capability === null) {
    return {
      state: 'checking',
      available: false,
      message: 'Checking WebP encoding support on this target…',
      capabilityStatus: null,
    }
  }
  if (!capability.supported || capability.encoder === null) {
    return {
      state: 'unavailable',
      available: false,
      message:
        capability.message.length > 0
          ? capability.message
          : 'Animated WebP is unavailable on this target. Use GIF export or a browser/WebView with WebP canvas encoding.',
      capabilityStatus: capability.status,
    }
  }
  if (transparent && !capability.alphaSupported) {
    return {
      state: 'unavailable',
      available: false,
      message:
        capability.message.length > 0
          ? capability.message
          : 'Animated WebP transparency is unavailable on this target: the canvas WebP encoder did not preserve alpha. Disable transparency for opaque animated WebP, use GIF export, or use a target with WebP alpha encoding.',
      capabilityStatus: capability.status,
    }
  }
  const detail =
    capability.status === 'opaque-only'
      ? 'opaque backgrounds only (alpha not preserved by this encoder)'
      : 'transparency supported'
  return {
    state: 'ready',
    available: true,
    message: `Animated WebP is available on this target: ${detail} (${capability.mimeType}, ${capability.extension}).`,
    capabilityStatus: capability.status,
  }
}

/**
 * Long side used by the viewport-aspect shortcut. 960 keeps the derived gate
 * inside the shared 1–1024 px and 1,048,576-pixel limits while lining up with
 * the 960×540 / 540×960 presets for a 16:9 or 9:16 viewport.
 */
export const GIF_VIEWPORT_ASPECT_LONG_SIDE = 960

/**
 * Largest integer rectangle (within the shared GIF limits) approximating one
 * viewport aspect. The actual rounded dimensions are previewed by the dialog's
 * plan summary before capture.
 */
export function gifDimensionsForAspect(
  aspect: number,
  longSide: number = GIF_VIEWPORT_ASPECT_LONG_SIDE,
): GifDimensions {
  if (!Number.isFinite(aspect) || aspect <= 0) {
    throw new RangeError(
      `Viewport aspect must be finite and positive; received ${aspect}.`,
    )
  }
  if (!Number.isSafeInteger(longSide) || longSide < 1 || longSide > 1024) {
    throw new RangeError(
      `Viewport aspect long side must be an integer from 1 to 1024; received ${longSide}.`,
    )
  }
  if (aspect >= 1) {
    const height = Math.min(1024, Math.max(1, Math.round(longSide / aspect)))
    return { width: longSide, height }
  }
  const width = Math.min(1024, Math.max(1, Math.round(longSide * aspect)))
  return { width, height: longSide }
}

/** Swap width and height (orientation flip). */
export function swapGifDimensions(dimensions: GifDimensions): GifDimensions {
  return { width: dimensions.height, height: dimensions.width }
}

function presetOptionValue(width: number, height: number): string {
  return width === height ? String(width) : `${width}x${height}`
}

/** Select value for one rectangle: a preset token or `custom`. */
export function gifPresetSelectionValue(dimensions: GifDimensions): string {
  const preset = GIF_EXPORT_PRESETS.find(
    (candidate) =>
      candidate.width === dimensions.width &&
      candidate.height === dimensions.height,
  )
  return preset === undefined
    ? 'custom'
    : presetOptionValue(preset.width, preset.height)
}

/** Parse a preset select value; `custom` and unknown tokens return null. */
export function parseGifPresetSelection(value: string): GifDimensions | null {
  if (value === 'custom') {
    return null
  }
  const preset = GIF_EXPORT_PRESETS.find(
    (candidate) => presetOptionValue(candidate.width, candidate.height) === value,
  )
  return preset === undefined
    ? null
    : { width: preset.width, height: preset.height }
}

/** Dialog source selector choice. */
export type GifSourceChoice =
  | { readonly kind: 'viewport' }
  | { readonly kind: 'fit' }
  | { readonly kind: 'sequence' }
  | { readonly kind: 'camera'; readonly cameraId: string }

/** Stable select value for the hard-cut sequence source (FL8.19). */
export const GIF_SEQUENCE_SOURCE_VALUE = 'sequence'
/** Stable dialog label for the hard-cut sequence source (FL8.19). */
export const GIF_SEQUENCE_SOURCE_LABEL = 'Camera sequence (cuts)'

/** Select value for one source choice (`viewport`, `fit`, `sequence`, `camera:<id>`). */
export function gifSourceValue(choice: GifSourceChoice): string {
  return choice.kind === 'camera' ? `camera:${choice.cameraId}` : choice.kind
}

/** Parse a source select value; unknown values return null. */
export function parseGifSourceValue(value: string): GifSourceChoice | null {
  if (value === 'viewport') return { kind: 'viewport' }
  if (value === 'fit') return { kind: 'fit' }
  if (value === GIF_SEQUENCE_SOURCE_VALUE) return { kind: 'sequence' }
  if (value.startsWith('camera:') && value.length > 'camera:'.length) {
    return { kind: 'camera', cameraId: value.slice('camera:'.length) }
  }
  return null
}

/**
 * Default selection: an explicit saved output camera (presentation
 * .outputCameraId, FL8.4) when available, otherwise the frozen current view,
 * else legacy Fit.
 */
export function initialGifSourceValue(
  viewportAvailable: boolean,
  outputCameraId?: string | null,
): string {
  if (outputCameraId !== undefined && outputCameraId !== null && outputCameraId.length > 0) {
    return `camera:${outputCameraId}`
  }
  return viewportAvailable ? 'viewport' : 'fit'
}

export interface GifSourceOption {
  readonly value: string
  readonly label: string
  readonly available: boolean
  /** Explanation shown when the choice cannot be used. */
  readonly reason?: string
}

/** Ordered selector options: current view, saved cameras, optional cut sequence, legacy Fit. */
export function gifSourceOptions(input: {
  readonly cameras: readonly NamedCameraRecord[]
  readonly viewportAvailable: boolean
  /** Selected clip; a non-empty cameraCuts lane adds the sequence option. */
  readonly clip?: AnimationClip | null
}): GifSourceOption[] {
  const hasCuts = (input.clip?.cameraCuts?.length ?? 0) > 0
  return [
    {
      value: 'viewport',
      label: 'Current view',
      available: input.viewportAvailable,
      ...(input.viewportAvailable
        ? {}
        : { reason: 'No frozen viewport camera was captured.' }),
    },
    ...input.cameras.map((camera) => ({
      value: `camera:${camera.id}`,
      label: camera.name.trim().length > 0 ? camera.name : camera.id,
      available: true,
    })),
    ...(hasCuts
      ? [{
          value: GIF_SEQUENCE_SOURCE_VALUE,
          label: GIF_SEQUENCE_SOURCE_LABEL,
          available: true,
        }]
      : []),
    {
      value: 'fit',
      label: 'Fit whole animation (legacy)',
      available: true,
    },
  ]
}

export interface ResolvedGifSourceSelection {
  readonly source: ShotSource | null
  /** Compact identity included in request keys and stale-result checks. */
  readonly identity: string
  readonly label: string
  readonly error: string | null
}

/**
 * Resolve a dialog source selection against the frozen dialog snapshot.
 * Missing viewport or named camera ids explain why capture cannot run.
 */
export function resolveGifSourceSelection(
  value: string,
  input: {
    readonly cameras: readonly NamedCameraRecord[]
    readonly viewport: ShotCameraPose | null
    /** Selected clip; matching cameraTracks make the camera source animated. */
    readonly clip?: AnimationClip | null
  },
): ResolvedGifSourceSelection {
  const choice = parseGifSourceValue(value)
  if (choice === null) {
    return {
      source: null,
      identity: value,
      label: 'Unknown view',
      error: 'Select a valid view to export.',
    }
  }
  if (choice.kind === 'fit') {
    return {
      source: { kind: 'fit' },
      identity: 'fit',
      label: 'Fit whole animation (legacy)',
      error: null,
    }
  }
  if (choice.kind === 'sequence') {
    const clip = input.clip ?? null
    if (clip === null) {
      return {
        source: null,
        identity: 'sequence',
        label: GIF_SEQUENCE_SOURCE_LABEL,
        error: 'Camera sequence needs an active clip with camera cuts.',
      }
    }
    const cuts = clip.cameraCuts ?? []
    if (cuts.length === 0) {
      return {
        source: null,
        identity: 'sequence',
        label: GIF_SEQUENCE_SOURCE_LABEL,
        error: `Clip "${clip.name}" has no camera cuts. Add a cut at frame 0 before exporting a sequence.`,
      }
    }
    const knownCameraIds = new Set(input.cameras.map((camera) => camera.id))
    let previousFrame: number | null = null
    for (const [index, cut] of cuts.entries()) {
      if (!Number.isSafeInteger(cut.frame) || cut.frame < 0) {
        return {
          source: null,
          identity: 'sequence',
          label: GIF_SEQUENCE_SOURCE_LABEL,
          error: `Camera cut ${index} in clip "${clip.name}" must use a non-negative integer frame.`,
        }
      }
      if (cut.frame > clip.endFrame) {
        return {
          source: null,
          identity: 'sequence',
          label: GIF_SEQUENCE_SOURCE_LABEL,
          error: `Camera cut frame ${cut.frame} is outside clip "${clip.name}" ending at ${clip.endFrame}.`,
        }
      }
      if (!knownCameraIds.has(cut.cameraId)) {
        return {
          source: null,
          identity: 'sequence',
          label: GIF_SEQUENCE_SOURCE_LABEL,
          error: `Camera cut at frame ${cut.frame} references unknown camera "${cut.cameraId}".`,
        }
      }
      if (index === 0 && cut.frame !== 0) {
        return {
          source: null,
          identity: 'sequence',
          label: GIF_SEQUENCE_SOURCE_LABEL,
          error: `Camera cuts in clip "${clip.name}" must start with a cut at frame 0.`,
        }
      }
      if (previousFrame !== null && cut.frame <= previousFrame) {
        return {
          source: null,
          identity: 'sequence',
          label: GIF_SEQUENCE_SOURCE_LABEL,
          error: `Camera cuts in clip "${clip.name}" must be distinct and in ascending frame order.`,
        }
      }
      previousFrame = cut.frame
    }
    return {
      source: { kind: 'sequence' },
      identity: shotSourceKey({ kind: 'sequence' }),
      label: GIF_SEQUENCE_SOURCE_LABEL,
      error: null,
    }
  }
  if (choice.kind === 'viewport') {
    if (input.viewport === null) {
      return {
        source: null,
        identity: 'viewport',
        label: 'Current view',
        error:
          'Current view is unavailable: no frozen viewport camera was captured. Select Fit whole animation.',
      }
    }
    return {
      source: { kind: 'viewport', pose: input.viewport },
      identity: 'viewport',
      label: 'Current view',
      error: null,
    }
  }
  const camera = input.cameras.find(
    (candidate) => candidate.id === choice.cameraId,
  )
  if (camera === undefined) {
    return {
      source: null,
      identity: `camera:${choice.cameraId}`,
      label: choice.cameraId,
      error: `Saved camera "${choice.cameraId}" no longer exists. Choose another view or Fit whole animation.`,
    }
  }
  const animated =
    input.clip?.cameraTracks?.some(
      (track) => track.cameraId === camera.id && track.keys.length > 0,
    ) === true
  const source = {
    kind: 'camera' as const,
    cameraId: camera.id,
    ...(animated ? { animated: true } : {}),
  }
  return {
    source,
    identity: shotSourceKey(source),
    label: camera.name.trim().length > 0 ? camera.name : camera.id,
    error: null,
  }
}

/** Stable key for one source input (ShotSource or canonical select value). */
export function gifSourceIdentity(source: ShotSource | string): string {
  return typeof source === 'string' ? source : shotSourceKey(source)
}

/** Convert a `#rrggbb` color-input value to an RGB tuple, or null. */
export function hexToRgbTuple(
  value: string,
): readonly [number, number, number] | null {
  const match = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(value)
  if (match === null) {
    return null
  }
  return [
    Number.parseInt(match[1], 16),
    Number.parseInt(match[2], 16),
    Number.parseInt(match[3], 16),
  ]
}

/** Convert an RGB tuple to a `#rrggbb` color-input value. */
export function rgbTupleToHex(color: readonly [number, number, number]): string {
  const part = (channel: number): string =>
    Math.min(255, Math.max(0, Math.round(channel)))
      .toString(16)
      .padStart(2, '0')
  return `#${part(color[0])}${part(color[1])}${part(color[2])}`
}

function gifDimensionIdentity(input: {
  size?: number
  width?: number
  height?: number
}): string {
  if (input.width !== undefined || input.height !== undefined) {
    if (input.width === input.height) {
      return String(input.width)
    }
    return `${input.width ?? ''}x${input.height ?? ''}`
  }
  return String(input.size ?? DEFAULT_GIF_EXPORT_SIZE)
}

/** Dialog direction selector choices. */
export const GIF_DIRECTION_OPTIONS: readonly {
  readonly value: GifDirection
  readonly label: string
}[] = [
  { value: 'forward', label: 'Forward' },
  { value: 'reverse', label: 'Reverse' },
  { value: 'bounce', label: 'Ping-pong' },
]

/** Friendly direction label (`bounce` is shown as Ping-pong). */
export function gifDirectionLabel(direction: GifDirection): string {
  return direction === 'bounce'
    ? 'ping-pong'
    : direction
}

/** Compact numeric label for speeds/cadences (drops trailing zeros). */
export function formatGifNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return String(value)
  }
  return Number(value.toFixed(4)).toString()
}

/** Speed text, e.g. `0.25×` or `2×`. */
export function formatGifSpeed(speed: number): string {
  return `${formatGifNumber(speed)}×`
}

/**
 * Effective output cadence text after speed scaling, e.g.
 * `6 fps at 0.5× speed`, for the dialog's summary/help text.
 */
export function gifEffectiveCadenceText(
  frameStep: number,
  speed: number,
  sourceRate: ClipFps = ANIMATION_FPS,
): string {
  const effective = gifEffectiveFps(frameStep, speed, sourceRate)
  const sampling = gifFpsForFrameStep(frameStep, sourceRate)
  return `${formatGifNumber(effective)} fps effective (${formatGifNumber(sampling)} fps sampled at ${formatGifSpeed(speed)})`
}

/** Stable key for the current form, used to reject stale encodings. */
export function gifSettingsKey(input: {
  clipId: string
  /** Legacy square size; older callers keep their key format. */
  size?: number
  /** Explicit output rectangle; overrides `size` when present. */
  width?: number
  height?: number
  background: GifBackground
  repeat: boolean
  frameStep: number
  /** Trimmed source range; omitted keeps the legacy full-clip key. */
  startFrame?: number
  endFrame?: number
  /** Sampling FPS preset; omitted keeps the legacy key. */
  fps?: number
  /** Playback speed; omitted keeps the legacy key. */
  speed?: number
  /** Playback direction; omitted keeps the legacy key. */
  direction?: GifDirection
  /** Selected shot source; omitted keeps the legacy fit-era key. */
  source?: ShotSource | string
  /** Global palette budget; omitted keeps the legacy key. */
  paletteBudget?: GifPaletteBudget
  /** Ordered image-space dithering; omitted keeps the legacy key. */
  dither?: boolean
  /** Explicit alpha policy; omitted keeps the legacy key. */
  alphaPolicy?: GifAlphaPolicy
  /** Export container format; omitted keeps the legacy GIF key. */
  format?: GifExportFormat
}): string {
  if (
    input.format !== undefined &&
    input.format !== 'gif' &&
    input.format !== 'apng' &&
    input.format !== 'webp' &&
    input.format !== 'webm'
  ) {
    throw new Error(
      `${FORMAT_VALIDATION_MESSAGE}${String(input.format)}.`,
    )
  }
  const background =
    input.background.kind === 'transparent'
      ? 'transparent'
      : `solid:${input.background.color.join(',')}`
  const parts = [
    input.clipId,
    gifDimensionIdentity(input),
    background,
    input.repeat ? 'repeat' : 'once',
    input.frameStep,
  ]
  if (input.startFrame !== undefined || input.endFrame !== undefined) {
    parts.push(
      `range:${input.startFrame ?? 0}-${input.endFrame ?? 'end'}`,
    )
  }
  if (input.fps !== undefined) {
    parts.push(`fps:${formatGifNumber(input.fps)}`)
  }
  if (input.speed !== undefined) {
    parts.push(`speed:${formatGifNumber(input.speed)}`)
  }
  if (input.direction !== undefined) {
    parts.push(`direction:${input.direction}`)
  }
  if (input.source !== undefined) {
    parts.push(`source:${gifSourceIdentity(input.source)}`)
  }
  if (input.paletteBudget !== undefined) {
    parts.push(`palette:${input.paletteBudget}`)
  }
  if (input.dither !== undefined) {
    parts.push(`dither:${input.dither ? 'ordered' : 'off'}`)
  }
  if (input.alphaPolicy !== undefined) {
    parts.push(`alpha:${input.alphaPolicy}`)
  }
  if (input.format !== undefined) {
    parts.push(`format:${input.format}`)
  }
  return parts.join('|')
}

/** Estimated duration text, e.g. `1.00 s (24 frames at 24 fps)`. */
export function gifDurationText(plan: GifExportPlan): string {
  const frameLabel = plan.frameCount === 1 ? '1 frame' : `${plan.frameCount} frames`
  const cadence =
    plan.speed !== 1
      ? `, ${formatGifNumber(plan.effectiveFps)} fps effective`
      : ''
  // The "at N fps" figure names the authored clip rate (legacy 24),
  // matching the effective output cadence reported separately.
  return `${plan.durationSeconds.toFixed(2)} s (${frameLabel} at ${plan.authoredFps} fps${cadence})`
}

function ordinalSuffix(value: number): string {
  const modulo100 = value % 100
  if (modulo100 >= 11 && modulo100 <= 13) {
    return 'th'
  }
  switch (value % 10) {
    case 1:
      return 'st'
    case 2:
      return 'nd'
    case 3:
      return 'rd'
    default:
      return 'th'
  }
}

/**
 * Normalized shot-plan settings shape returned by `render_scene` sheets and
 * the `shot-plan` query (FL8.16). Structural so the dialog model stays
 * independent of the scripting layer.
 */
export interface GifDialogShotPlanSettings {
  readonly clipId: string
  readonly width: number
  readonly height: number
  readonly background:
    | { readonly kind: 'transparent' }
    | { readonly kind: 'solid'; readonly color: readonly [number, number, number] }
  readonly repeat: boolean
  readonly frameStep: number
  readonly fps: number
  readonly effectiveFps: number
  readonly startFrame: number
  readonly endFrame: number
  readonly speed: number
  readonly direction: GifDirection
  readonly paletteBudget: GifPaletteBudget
  readonly paletteColors: number
  readonly dither: boolean
  readonly alphaPolicy: GifAlphaPolicy
  readonly frameCount: number
  readonly durationSeconds: number
  readonly totalDelayCs: number
  readonly filename: string
  /** Authored clip rate for duration labels; omitted means legacy 24. */
  readonly authoredFps?: ClipFps
}

/** Form-ready reused settings plus equivalent composition/duration text. */
export interface GifDialogPlanReuse {
  readonly width: number
  readonly height: number
  readonly background: GifBackground
  readonly repeat: boolean
  readonly frameStep: number
  readonly fps: number
  readonly startFrame: number
  readonly endFrame: number
  readonly speed: number
  readonly direction: GifDirection
  readonly paletteBudget: GifPaletteBudget
  readonly dither: boolean
  readonly alphaPolicy: GifAlphaPolicy
  readonly durationText: string
  readonly compositionText: string
}

/**
 * Convert normalized shot-plan settings into the same `GifExportSettingsInput`
 * the dialog planner consumes, so replanning in the dialog reproduces the
 * returned gate, clock and duration exactly.
 */
export function gifDialogSettingsInputFromShotPlan(
  settings: GifDialogShotPlanSettings,
): GifExportSettingsInput {
  return {
    width: settings.width,
    height: settings.height,
    background: settings.background.kind === 'transparent'
      ? { kind: 'transparent' }
      : {
          kind: 'solid',
          color: [
            settings.background.color[0],
            settings.background.color[1],
            settings.background.color[2],
          ],
        },
    repeat: settings.repeat,
    frameStep: settings.frameStep,
    fps: settings.fps,
    startFrame: settings.startFrame,
    endFrame: settings.endFrame,
    speed: settings.speed,
    direction: settings.direction,
    paletteBudget: settings.paletteBudget,
    dither: settings.dither,
    alphaPolicy: settings.alphaPolicy,
  }
}

/**
 * Reuse a returned shot plan in the export dialog: normalized form controls
 * plus equivalent composition and duration summary text.
 */
export function gifDialogReuseFromShotPlan(
  settings: GifDialogShotPlanSettings,
): GifDialogPlanReuse {
  const frameLabel =
    settings.frameCount === 1 ? '1 frame' : `${settings.frameCount} frames`
  const cadence =
    settings.speed !== 1
      ? `, ${formatGifNumber(settings.effectiveFps)} fps effective`
      : ''
  const authoredFps = settings.authoredFps ?? ANIMATION_FPS
  const durationText =
    `${settings.durationSeconds.toFixed(2)} s (${frameLabel} at ${authoredFps} fps${cadence})`
  const background: GifBackground = settings.background.kind === 'transparent'
    ? { kind: 'transparent' }
    : {
        kind: 'solid',
        color: [
          settings.background.color[0],
          settings.background.color[1],
          settings.background.color[2],
        ],
      }
  return {
    width: settings.width,
    height: settings.height,
    background,
    repeat: settings.repeat,
    frameStep: settings.frameStep,
    fps: settings.fps,
    startFrame: settings.startFrame,
    endFrame: settings.endFrame,
    speed: settings.speed,
    direction: settings.direction,
    paletteBudget: settings.paletteBudget,
    dither: settings.dither,
    alphaPolicy: settings.alphaPolicy,
    durationText,
    compositionText: `${settings.width} × ${settings.height} px · ${durationText}`,
  }
}

/** Human-readable dimensions and timing for a valid plan. */
export function gifPlanSummary(
  plan: GifExportPlan,
  format: GifExportFormat = 'gif',
): string {
  const repeatText =
    format === 'webm'
      ? 'single pass (non-looping)'
      : plan.repeat
        ? 'loops'
        : 'plays once'
  const stepText =
    plan.frameStep > 1
      ? ` · every ${plan.frameStep}${ordinalSuffix(plan.frameStep)} frame`
      : ''
  const trimmed =
    plan.startFrame > 0 || plan.endFrame !== plan.clip.endFrame
  const extras: string[] = []
  if (trimmed) {
    extras.push(`frames ${plan.startFrame}–${plan.endFrame}`)
  }
  if (plan.direction !== 'forward') {
    extras.push(gifDirectionLabel(plan.direction))
  }
  if (plan.speed !== 1) {
    extras.push(`${formatGifSpeed(plan.speed)} speed`)
  }
  if (trimmed || plan.direction !== 'forward' || plan.speed !== 1) {
    extras.push(`${formatGifNumber(plan.effectiveFps)} fps effective`)
  }
  if (plan.paletteBudget !== 'high') {
    extras.push(`palette ${plan.paletteBudget} (${plan.paletteColors} colors)`)
  }
  if (plan.dither) {
    extras.push('ordered dither')
  }
  if (plan.alphaPolicy !== 'binary') {
    extras.push(`${plan.alphaPolicy} alpha`)
  }
  const extraText = extras.length > 0 ? ` · ${extras.join(' · ')}` : ''
  const summary = `${plan.width} × ${plan.height} px · ${plan.frameCount} frames · ${gifDurationText(plan)} · ${repeatText}${stepText}${extraText}`
  if (format === 'gif') {
    return summary
  }
  return `${gifExportFormatLabel(format)} · ${summary}`
}

/** Deterministic integer byte count with comma grouping. */
export function formatGifByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '0 bytes'
  }
  const rounded = Math.round(bytes)
  const digits = String(rounded)
  const withCommas = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${withCommas} ${rounded === 1 ? 'byte' : 'bytes'}`
}

/** Approximate size text from bounded compressed samples plus GIF overhead. */
export function gifEstimateSizeText(
  estimate: GifSizeEstimate,
  plan: Pick<GifExportPlan, 'estimatedRgbaBytes'>,
  format: GifExportFormat = 'gif',
): string {
  return `Approximate ${gifExportFormatLabel(format)} size: ~${formatGifByteCount(estimate.bytes)} (estimated from ${estimate.sampledFrames} of ${estimate.totalFrames} compressed frames + ${formatGifByteCount(estimate.headerBytes + estimate.trailerBytes)} header/overhead) · raw working RGBA: ${formatGifByteCount(plan.estimatedRgbaBytes)}`
}


function formatGifMillis(value: number): string {
  if (!Number.isFinite(value) || value < 0) {
    return '0'
  }
  return String(Math.round(value * 10) / 10)
}

/** Compact phase/queue summary for a fresh encoded preview. */
export function gifPhaseMetricsText(metrics: GifExportPhaseMetrics): string {
  const queue = `${metrics.maxQueueDepth}/${metrics.maxOutstandingFrames}`
  return `Encode phases: palette ${formatGifMillis(metrics.paletteSamplingMs)} ms · capture ${formatGifMillis(metrics.captureMs)} ms · readback ${formatGifMillis(metrics.readbackMs)} ms · encode ${formatGifMillis(metrics.encodeMs)} ms · finish ${formatGifMillis(metrics.finishMs)} ms · ${metrics.executor} encoder · max queue ${queue} (${formatGifByteCount(metrics.maxQueueBytes)}) · dominant ${metrics.dominantPhase}`
}

/** Exact encoded byte count; always preferred over an estimate when fresh. */
export function gifExactSizeText(
  bytes: number,
  plan: Pick<GifExportPlan, 'estimatedRgbaBytes'>,
  format: GifExportFormat = 'gif',
): string {
  return `Exact encoded ${gifExportFormatLabel(format)} size: ${formatGifByteCount(bytes)} · raw working RGBA: ${formatGifByteCount(plan.estimatedRgbaBytes)}`
}

export type GifDisplayedSizeInfo =
  | {
      readonly kind: 'exact'
      readonly bytes: number
      readonly text: string
      readonly rawWorkingBytes: number
    }
  | {
      readonly kind: 'estimate'
      readonly bytes: number
      readonly text: string
      readonly rawWorkingBytes: number
      readonly sampledFrames: number
      readonly totalFrames: number
    }
  | {
      readonly kind: 'raw-only'
      readonly bytes: null
      readonly text: string
      readonly rawWorkingBytes: number
    }

/**
 * Choose the displayed size label: fresh exact encoded bytes replace any
 * estimate; a current-key approximate estimate replaces raw-only; stale or
 * cleared estimates never display as current.
 */
export function gifDisplayedSizeInfo(input: {
  readonly plan: Pick<GifExportPlan, 'estimatedRgbaBytes'>
  readonly settingsKey: string
  readonly preview: { readonly key: string; readonly bytes: Uint8Array } | null
  readonly estimate: {
    readonly key: string
    readonly estimate: GifSizeEstimate
  } | null
  readonly format?: GifExportFormat
}): GifDisplayedSizeInfo {
  const rawWorkingBytes = input.plan.estimatedRgbaBytes
  const format = input.format ?? 'gif'
  if (input.preview !== null && input.preview.key === input.settingsKey) {
    return {
      kind: 'exact',
      bytes: input.preview.bytes.byteLength,
      text: gifExactSizeText(input.preview.bytes.byteLength, input.plan, format),
      rawWorkingBytes,
    }
  }
  if (input.estimate !== null && input.estimate.key === input.settingsKey) {
    return {
      kind: 'estimate',
      bytes: input.estimate.estimate.bytes,
      text: gifEstimateSizeText(input.estimate.estimate, input.plan, format),
      rawWorkingBytes,
      sampledFrames: input.estimate.estimate.sampledFrames,
      totalFrames: input.estimate.estimate.totalFrames,
    }
  }
  return {
    kind: 'raw-only',
    bytes: null,
    text: `Approximate ${gifExportFormatLabel(format)} size pending · raw working RGBA: ${formatGifByteCount(rawWorkingBytes)}`,
    rawWorkingBytes,
  }
}

/** Publish gate for bounded size estimates: aborted/superseded work ignored. */
export function gifEstimateCanPublish(input: {
  readonly aborted: boolean
  readonly tokenCurrent: boolean
  readonly estimateKey: string
  readonly settingsKey: string
  readonly hasFreshEncodedPreview: boolean
}): boolean {
  return (
    !input.aborted &&
    input.tokenCurrent &&
    input.estimateKey === input.settingsKey &&
    !input.hasFreshEncodedPreview
  )
}

/**
 * Friendly copy for capture/encode failures. Aborts are intentionally
 * silent: a newer settings change or an explicit cancel owns the dialog now.
 */
export function describeGifCaptureError(error: unknown): string | null {
  if (error instanceof Error && error.name === 'AbortError') {
    return null
  }
  const message =
    error instanceof Error ? error.message : 'Could not export the GIF.'
  if (message.includes('without visible parts')) {
    return 'This project has no visible parts to export. Show a part, then retry.'
  }
  return message
}

/**
 * Monotonic request gate for capture/encode runs. Only the newest run may
 * publish bytes; aborting in-flight work is the caller's responsibility.
 */
export class LatestGifRequest {
  private latest = 0

  begin(): number {
    this.latest += 1
    return this.latest
  }

  isCurrent(token: number): boolean {
    return token === this.latest
  }

  invalidate(): void {
    this.latest += 1
  }
}

/** Clamp a scrubber sample index into the frozen plan's sample schedule. */
export function clampGifPreviewSample(
  sampleIndex: number,
  sampleCount: number,
): number {
  if (!Number.isFinite(sampleIndex) || sampleCount < 1) {
    return 0
  }
  return Math.min(Math.max(0, Math.trunc(sampleIndex)), sampleCount - 1)
}

/**
 * Advance one playback step through the planned sample schedule. Repeating
 * plans wrap to sample zero; play-once plans hold the terminal sample.
 */
export function nextGifPreviewSample(
  sampleIndex: number,
  sampleCount: number,
  repeat: boolean,
): number {
  if (sampleCount < 1) {
    return 0
  }
  const current = clampGifPreviewSample(sampleIndex, sampleCount)
  const next = current + 1
  if (next < sampleCount) {
    return next
  }
  return repeat ? 0 : sampleCount - 1
}

/** Current source-frame readout for the scrubber, using the plan schedule. */
export function gifPreviewFrameLabel(
  sampleIndex: number,
  plan: Pick<GifExportPlan, 'sampleFrames'>,
): string {
  const count = plan.sampleFrames.length
  if (count === 0) {
    return 'No frames'
  }
  const index = clampGifPreviewSample(sampleIndex, count)
  return `Source frame ${plan.sampleFrames[index]} · sample ${index + 1} of ${count}`
}

/** Planned display delay in milliseconds for one scrub sample. */
export function gifPreviewSampleDelayMs(
  plan: Pick<GifExportPlan, 'delaysCs'>,
  sampleIndex: number,
): number {
  const delay = plan.delaysCs[sampleIndex]
  if (delay === undefined || !Number.isFinite(delay) || delay <= 0) {
    return 0
  }
  return delay * 10
}

/** Framing guide overlay options; UI-only, never part of capture settings. */
export interface GifGuideOptions {
  readonly thirds: boolean
  readonly safe: boolean
}

/** Defaults: rule-of-thirds visible, safe-area rectangle hidden. */
export const DEFAULT_GIF_GUIDES: GifGuideOptions = {
  thirds: true,
  safe: false,
}

/** Safe-area guide inset from each edge (5% per side = 90% safe rectangle). */
export const GIF_SAFE_AREA_INSET = 0.05

export interface GifGuideLine {
  readonly x1: number
  readonly y1: number
  readonly x2: number
  readonly y2: number
}

export interface GifGuideGeometry {
  readonly thirds: readonly GifGuideLine[]
  readonly safe: {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
  }
}

/** Normalized (0..1) UI overlay geometry: thirds lines and safe rectangle. */
export function gifGuideGeometry(): GifGuideGeometry {
  const third = 1 / 3
  const twoThirds = 2 / 3
  const inset = GIF_SAFE_AREA_INSET
  return {
    thirds: [
      { x1: third, y1: 0, x2: third, y2: 1 },
      { x1: twoThirds, y1: 0, x2: twoThirds, y2: 1 },
      { x1: 0, y1: third, x2: 1, y2: third },
      { x1: 0, y1: twoThirds, x2: 1, y2: twoThirds },
    ],
    safe: {
      x: inset,
      y: inset,
      width: 1 - inset * 2,
      height: 1 - inset * 2,
    },
  }
}

/** Return guide state with one toggle changed (pure, UI-only). */
export function toggleGifGuide(
  guides: GifGuideOptions,
  guide: 'thirds' | 'safe',
  value?: boolean,
): GifGuideOptions {
  const next = value ?? !guides[guide]
  return guide === 'thirds'
    ? { ...guides, thirds: next }
    : { ...guides, safe: next }
}

/**
 * Publish gate for phase/queue metrics from one encode run: only fresh,
 * aborted-free work for the current settings key may update the dialog.
 */
export function gifPhaseMetricsForPublish(input: {
  readonly aborted: boolean
  readonly tokenCurrent: boolean
  readonly encodedKey: string
  readonly settingsKey: string
  readonly metrics: GifExportPhaseMetrics | null
}): GifExportPhaseMetrics | null {
  return gifEncodeCanPublish(input) ? input.metrics : null
}

/** Encoded previews are invalid for any other settings key (never draft). */
export function gifEncodedPreviewIsCurrent(
  preview: { readonly key: string } | null,
  settingsKey: string,
): boolean {
  return preview !== null && preview.key === settingsKey
}

/**
 * Save is enabled only for fresh encoded bytes matching the current form.
 * Draft/scrub preview state is intentionally not an input.
 */
export function canSaveGifEncodedPreview(input: {
  readonly preview: { readonly key: string } | null
  readonly settingsKey: string
  readonly running: boolean
  readonly saving: boolean
}): boolean {
  return (
    gifEncodedPreviewIsCurrent(input.preview, input.settingsKey) &&
    !input.running &&
    !input.saving
  )
}

/**
 * Publish gate for an encode completion: aborted or superseded work and bytes
 * whose form key no longer matches must never replace the displayed preview.
 */
export function gifEncodeCanPublish(input: {
  readonly aborted: boolean
  readonly tokenCurrent: boolean
  readonly encodedKey: string
  readonly settingsKey: string
}): boolean {
  return (
    !input.aborted &&
    input.tokenCurrent &&
    input.encodedKey === input.settingsKey
  )
}

/** One rendered draft preview frame. */
export interface GifDraftPixels {
  readonly width: number
  readonly height: number
  readonly rgba: Uint8Array
}

/** On-demand private preview capture session owned by the controller. */
export interface GifDraftSession {
  captureFrame(sourceFrame: number): Uint8Array | Promise<Uint8Array>
  dispose(): void
}

/** Frozen capture context shared by every request of one form state. */
export interface GifDraftContext {
  readonly settingsKey: string
  readonly width: number
  readonly height: number
  readonly sampleFrames: readonly number[]
  readonly openSession: (signal: AbortSignal) => Promise<GifDraftSession>
}

export type GifDraftStatus = 'idle' | 'loading' | 'ready' | 'error'

export interface GifDraftPreviewState {
  readonly status: GifDraftStatus
  readonly key: string | null
  readonly sampleIndex: number | null
  readonly sourceFrame: number | null
  readonly width: number | null
  readonly height: number | null
  readonly url: string | null
  readonly error: string | null
  readonly activeSampleIndex: number | null
  readonly pendingSampleIndex: number | null
}

export interface GifDraftPreviewControllerOptions {
  /** Create a display URL for clean preview pixels; previous URLs are revoked. */
  readonly createUrl: (pixels: GifDraftPixels) => string | null
  readonly revokeUrl: (url: string) => void
  readonly onState?: (state: GifDraftPreviewState) => void
  readonly describeError?: (error: unknown) => string | null
}

interface ActiveDraftRequest {
  readonly token: number
  readonly sampleIndex: number
  readonly sourceFrame: number
  readonly generation: number
  readonly controller: AbortController
}

/**
 * Bounded draft scrub preview controller.
 *
 * Keeps at most one active capture and one latest pending sample request, so
 * rapid scrub drags coalesce instead of queuing every event. Each frozen
 * context opens one private session reused across scrubs and disposed on
 * settings change, cancellation, project replacement or close. Published
 * preview URLs are revoked on replacement and disposal; late results from an
 * aborted or superseded generation are discarded. Draft pixels are never an
 * input to Save.
 */
export class GifDraftPreviewController {
  private readonly options: GifDraftPreviewControllerOptions
  private context: GifDraftContext | null = null
  private contextAbort: AbortController | null = null
  private session: GifDraftSession | null = null
  private openingSession: Promise<GifDraftSession | null> | null = null
  private active: ActiveDraftRequest | null = null
  private pending: { readonly sampleIndex: number } | null = null
  private generation = 0
  private tokenCounter = 0
  private disposed = false
  private state: GifDraftPreviewState = idleGifDraftPreviewState()
  private idleWaiters: Array<() => void> = []

  constructor(options: GifDraftPreviewControllerOptions) {
    this.options = options
  }

  get currentState(): GifDraftPreviewState {
    return this.snapshotState()
  }

  /** Freeze a new form context, discarding the prior preview and session. */
  configure(context: GifDraftContext): void {
    if (this.disposed) {
      return
    }
    this.teardown(true)
    this.context = context
    this.contextAbort = new AbortController()
    this.emit()
  }

  /** Request one sample index; coalesces into the single latest pending slot. */
  requestSample(sampleIndex: number): void {
    if (this.disposed || this.context === null) {
      return
    }
    const count = this.context.sampleFrames.length
    if (count < 1) {
      return
    }
    const index = clampGifPreviewSample(sampleIndex, count)
    if (this.active !== null) {
      if (this.active.sampleIndex === index) {
        if (this.pending !== null) {
          this.pending = null
          this.emit()
        }
        return
      }
      if (this.pending?.sampleIndex === index) {
        return
      }
      this.pending = { sampleIndex: index }
      this.emit()
      return
    }
    if (
      this.state.status === 'ready' &&
      this.state.key === this.context.settingsKey &&
      this.state.sampleIndex === index &&
      this.state.error === null
    ) {
      return
    }
    this.pending = { sampleIndex: index }
    this.emit()
    this.startNext()
  }

  /** Cancel in-flight/displayed draft work but keep the frozen context. */
  reset(): void {
    this.teardown(false)
  }

  /** Release every resource permanently (dialog close/project replacement). */
  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    this.teardown(true)
  }

  /** Resolve once no draft request is active or pending. */
  whenIdle(): Promise<void> {
    if (this.active === null && this.pending === null) {
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      this.idleWaiters.push(resolve)
    })
  }

  private teardown(clearContext: boolean): void {
    this.generation += 1
    this.active?.controller.abort()
    this.active = null
    this.pending = null
    this.contextAbort?.abort()
    this.contextAbort = null
    this.openingSession = null
    if (this.session !== null) {
      this.session.dispose()
      this.session = null
    }
    const previousUrl = this.state.url
    this.state = idleGifDraftPreviewState()
    if (previousUrl !== null) {
      this.options.revokeUrl(previousUrl)
    }
    if (clearContext) {
      this.context = null
    } else if (this.context !== null) {
      this.contextAbort = new AbortController()
    }
    this.emit()
    this.notifyIdle()
  }

  private startNext(): void {
    if (
      this.disposed ||
      this.context === null ||
      this.contextAbort === null
    ) {
      this.notifyIdle()
      return
    }
    if (this.active !== null) {
      return
    }
    if (this.pending === null) {
      this.notifyIdle()
      return
    }
    const context = this.context
    const pending = this.pending
    this.pending = null
    const sampleIndex = pending.sampleIndex
    const sourceFrame = context.sampleFrames[sampleIndex]
    if (sourceFrame === undefined) {
      this.notifyIdle()
      return
    }
    const generation = this.generation
    const controller = new AbortController()
    const token = ++this.tokenCounter
    this.active = {
      token,
      sampleIndex,
      sourceFrame,
      generation,
      controller,
    }
    this.emit()
    void this.runActive(context, generation, sampleIndex, sourceFrame)
  }

  private isStale(
    context: GifDraftContext,
    generation: number,
  ): boolean {
    return (
      this.disposed ||
      this.generation !== generation ||
      this.context !== context
    )
  }

  private async ensureSession(
    context: GifDraftContext,
    generation: number,
  ): Promise<GifDraftSession | null> {
    if (this.session !== null) {
      return this.session
    }
    if (this.openingSession !== null) {
      return this.openingSession
    }
    const signal = this.contextAbort?.signal
    if (signal === undefined) {
      return null
    }
    const opening = context.openSession(signal).then((session) => {
      if (
        this.disposed ||
        this.generation !== generation ||
        this.context !== context
      ) {
        session.dispose()
        return null
      }
      this.session = session
      return session
    })
    this.openingSession = opening
    try {
      return await opening
    } finally {
      if (this.openingSession === opening) {
        this.openingSession = null
      }
    }
  }

  private isActiveAborted(active: ActiveDraftRequest | null): boolean {
    return active === null || active.controller.signal.aborted
  }

  private async runActive(
    context: GifDraftContext,
    generation: number,
    sampleIndex: number,
    sourceFrame: number,
  ): Promise<void> {
    const active = this.active
    try {
      const session = await this.ensureSession(context, generation)
      if (session === null || this.isStale(context, generation) || this.isActiveAborted(active)) {
        return
      }
      const rgba = await session.captureFrame(sourceFrame)
      if (this.isStale(context, generation) || this.isActiveAborted(active)) {
        return
      }
      const url = this.options.createUrl({
        width: context.width,
        height: context.height,
        rgba,
      })
      if (this.isStale(context, generation) || this.isActiveAborted(active)) {
        if (url !== null) {
          this.options.revokeUrl(url)
        }
        return
      }
      const previousUrl = this.state.url
      if (previousUrl !== null && previousUrl !== url) {
        this.options.revokeUrl(previousUrl)
      }
      this.state = {
        status: 'ready',
        key: context.settingsKey,
        sampleIndex,
        sourceFrame,
        width: context.width,
        height: context.height,
        url,
        error: null,
        activeSampleIndex: null,
        pendingSampleIndex: this.pending?.sampleIndex ?? null,
      }
    } catch (error) {
      if (this.isStale(context, generation) || this.isActiveAborted(active)) {
        return
      }
      const describe = this.options.describeError ?? describeGifCaptureError
      const message = describe(error)
      if (message !== null) {
        this.state = {
          ...this.state,
          status: 'error',
          error: message,
          activeSampleIndex: null,
          pendingSampleIndex: this.pending?.sampleIndex ?? null,
        }
      }
    } finally {
      if (this.active?.token === active?.token) {
        this.active = null
      }
      this.emit()
      if (
        !this.disposed &&
        this.generation === generation &&
        this.context === context &&
        this.pending !== null
      ) {
        queueMicrotask(() => {
          this.startNext()
        })
      } else {
        this.notifyIdle()
      }
    }
  }

  private emit(): void {
    this.options.onState?.(this.snapshotState())
  }

  private snapshotState(): GifDraftPreviewState {
    const activeSampleIndex = this.active?.sampleIndex ?? null
    return {
      ...this.state,
      status:
        activeSampleIndex !== null && this.state.status === 'idle'
          ? 'loading'
          : this.state.status,
      activeSampleIndex,
      pendingSampleIndex: this.pending?.sampleIndex ?? null,
    }
  }

  private notifyIdle(): void {
    if (this.active !== null || this.pending !== null) {
      return
    }
    const waiters = this.idleWaiters
    this.idleWaiters = []
    for (const resolve of waiters) {
      resolve()
    }
  }
}

export function idleGifDraftPreviewState(): GifDraftPreviewState {
  return {
    status: 'idle',
    key: null,
    sampleIndex: null,
    sourceFrame: null,
    width: null,
    height: null,
    url: null,
    error: null,
    activeSampleIndex: null,
    pendingSampleIndex: null,
  }
}
