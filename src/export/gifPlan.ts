/**
 * Pure planner for animated-GIF clip export.
 *
 * The planner freezes every decision that does not need pixels: which clip is
 * eligible, which authored integer frames are sampled at the clip's authored
 * rate (M01: 24 fps for legacy clips, otherwise the clip's validated `fps`),
 * holds per source interval, the GIF centisecond delay schedule after speed
 * scaling, repeat metadata, the download filename and per-frame sanity
 * limits. The capture renderer and the encoder consume only a validated plan,
 * so missing/invalid clips, empty or all-hidden scenes, invalid settings fail
 * before any renderer resource is allocated. Long clips are not refused; the
 * renderer streams capture and encoding so total pixel count only affects
 * duration, not resident memory. An optional frame step samples every Nth
 * authored frame but holds each sample for N frame intervals, so export cost
 * drops while duration still matches the clip.
 *
 * Timing contract (from the feature design): repeating forward output samples
 * `[startFrame, endFrame)` (the loop boundary is not duplicated); play-once
 * output appends `endFrame` even on an uneven step and holds it for one source
 * tick. Reverse reverses ordered samples with their holds. Ping-pong walks to
 * the inclusive far endpoint then back without adjacent duplicate turns; on
 * repeat the duplicate return start is omitted. Holds are built from traveled
 * source intervals before cumulative presentation boundaries are quantized to
 * GIF centiseconds after rational speed scaling. Each per-frame delay is
 * derived by subtraction, so delays distribute with no cumulative drift (24
 * frames at 24 fps total exactly 100 cs = 1.00 s; 60 frames at 60 fps also
 * total exactly 100 cs, with 1/2 cs delays alternating). Keys are never
 * rewritten and an open loop seam is never repaired. Sampling stays on the
 * integer frame-step model: a requested fps must divide the authored rate
 * exactly (see `gifFpsPresetsForSourceRate`); fractional output resampling
 * lives in `editor/clipClock` and is not silently approximated here. The
 * plan reports the resulting centisecond quantization explicitly and never
 * promises a uniform output frame rate.
 */

import type { AnimationClip } from '../editor/animationTypes'
import { ANIMATION_FPS } from '../editor/animationTypes'
import {
  buildTimestampQuantizationReport,
  resolveClipFps,
  roundRatioHalfUp,
  type ClipFps,
  type TimestampQuantizationReport,
} from '../editor/clipClock'
import { resolveClipTracks } from '../editor/animationPose'
import type { ProjectDocument } from '../editor/document'
import {
  validateClipCameraCuts,
  type ShotSource,
} from './shotResolution'
import type { GifAlphaPolicy } from './gifEncoder'

export type { GifAlphaPolicy } from './gifEncoder'
export type { TimestampQuantizationReport } from '../editor/clipClock'

/** Global GIF palette budget presets: low and high color counts. */
export const GIF_PALETTE_BUDGETS = [
  { id: 'low', label: 'Low · 32 colors', colors: 32 },
  { id: 'high', label: 'High · 256 colors', colors: 256 },
] as const
export type GifPaletteBudget = (typeof GIF_PALETTE_BUDGETS)[number]['id']
export const DEFAULT_GIF_PALETTE_BUDGET: GifPaletteBudget = 'high'

/** Explicit alpha policy options: binary threshold or solid composition. */
export const GIF_ALPHA_POLICIES: readonly {
  readonly id: GifAlphaPolicy
  readonly label: string
}[] = [
  { id: 'binary', label: 'Binary transparency (alpha < 128)' },
  { id: 'composite', label: 'Composite onto solid color' },
]
export const DEFAULT_GIF_ALPHA_POLICY: GifAlphaPolicy = 'binary'

/** Resolve the palette color budget (including transparency slot) for a preset. */
export function gifPaletteColorCount(budget: GifPaletteBudget): number {
  const preset = GIF_PALETTE_BUDGETS.find((candidate) => candidate.id === budget)
  if (preset === undefined) {
    throw new Error(
      `GIF palette budget must be one of ${GIF_PALETTE_BUDGETS.map((candidate) => candidate.id).join(', ')}; received ${String(budget)}.`,
    )
  }
  return preset.colors
}

/** Square output sizes offered by the export dialog, in pixels. */
export const GIF_EXPORT_SIZES = [256, 512, 1024] as const
export type GifExportSize = (typeof GIF_EXPORT_SIZES)[number]

/** Default square output size. */
export const DEFAULT_GIF_EXPORT_SIZE: GifExportSize = 512

/** Bounds shared with the private capture renderer and GIF encoder. */
export const MIN_GIF_DIMENSION = 1
export const MAX_GIF_DIMENSION = 1024

/** One selectable output rectangle shown by the export dialog. */
export interface GifExportPreset {
  readonly id: string
  readonly label: string
  readonly width: number
  readonly height: number
}

/**
 * Output presets offered by the export dialog: landscape 960×540, portrait
 * 540×960 and the existing square sizes.
 */
export const GIF_EXPORT_PRESETS: readonly GifExportPreset[] = [
  { id: 'landscape', label: 'Landscape · 960 × 540', width: 960, height: 540 },
  { id: 'portrait', label: 'Portrait · 540 × 960', width: 540, height: 960 },
  ...GIF_EXPORT_SIZES.map((size) => ({
    id: `square-${size}`,
    label: `${size} × ${size}`,
    width: size,
    height: size,
  })),
]

/**
 * Preset frame-step values offered by the export dialog. A step of N samples
 * every Nth authored frame; sampled frames are held for N frame intervals so
 * the total GIF duration still equals the clip duration.
 */
export const GIF_FRAME_STEPS = [1, 2, 3, 4, 6, 8, 12, 24] as const
export type GifFrameStep = (typeof GIF_FRAME_STEPS)[number]

/**
 * Supported sampling FPS presets for a legacy 24 fps source, expressed as
 * divisors of 24. Each maps to an equivalent frame step (`24 / fps`).
 * Non-24 authored rates use {@link gifFpsPresetsForSourceRate} instead;
 * this export stays the 24 fps list for legacy callers/tests.
 */
export const GIF_FPS_PRESETS = [24, 12, 8, 6, 4, 3, 2, 1] as const
export type GifFpsPreset = (typeof GIF_FPS_PRESETS)[number]

/**
 * Sampling fps presets that divide an authored source rate exactly,
 * descending from the source rate itself to 1 (e.g. 60 ->
 * 60, 30, 20, 15, 12, 10, 6, 5, 4, 3, 2, 1). Only these rates are
 * representable on the integer frame-step model used here.
 */
export function gifFpsPresetsForSourceRate(sourceRate: number): number[] {
  if (!Number.isSafeInteger(sourceRate) || sourceRate < 1) {
    throw new Error(
      `GIF source rate must be a positive integer; received ${sourceRate}.`,
    )
  }
  const presets: number[] = []
  for (let fps = sourceRate; fps >= 1; fps -= 1) {
    if (sourceRate % fps === 0) {
      presets.push(fps)
    }
  }
  return presets
}

/** Default sampling step: capture every authored frame. */
export const DEFAULT_GIF_FRAME_STEP = 1

/** Playback direction over the (trimmed) source range. */
export type GifDirection = 'forward' | 'reverse' | 'bounce'

/** Default direction: authored order. */
export const DEFAULT_GIF_DIRECTION: GifDirection = 'forward'

/**
 * Positive rational speed presets from 0.25× through 2×. Speed scales output
 * time: 2× halves the duration and doubles the effective output cadence.
 */
export const GIF_SPEED_PRESETS = [
  0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2,
] as const

/** Default playback speed (1×). */
export const DEFAULT_GIF_SPEED = 1

/** Inclusive speed bounds, in output durations per source duration. */
export const MIN_GIF_SPEED = 0.25
export const MAX_GIF_SPEED = 2

/**
 * Per-frame sanity bound only: no offered export size exceeds this, so it can
 * never reject a valid size. Long clips are bounded by export time, not by a
 * frame or pixel-frame budget.
 */
export const MAX_GIF_PIXELS_PER_FRAME = 1024 * 1024

/** Output background: binary GIF transparency, or one solid color. */
export type GifBackground =
  | { readonly kind: 'transparent' }
  | { readonly kind: 'solid'; readonly color: readonly [number, number, number] }

export type GifBackgroundInput =
  | { readonly kind: 'transparent' }
  | { readonly kind: 'solid'; readonly color: readonly [number, number, number] }

/** Caller settings; omitted fields use the documented defaults. */
export interface GifExportSettingsInput {
  /** Legacy square preset (`256`, `512` or `1024`). */
  readonly size?: number
  /** Explicit output width in pixels, paired with `height`. */
  readonly width?: number
  /** Explicit output height in pixels, paired with `width`. */
  readonly height?: number
  readonly background?: GifBackgroundInput
  readonly repeat?: boolean
  /**
   * Capture every Nth authored frame. Sampled frames are held for N frame
   * intervals, so the GIF duration stays equal to the clip duration while
   * frame count and export time drop. Defaults to 1 (every frame).
   */
  readonly frameStep?: number
  /**
   * Supported sampling FPS preset (a divisor of the clip's authored rate:
   * 24 for legacy clips, otherwise the clip `fps`). Maps to an equivalent
   * frame step; supplying both `fps` and `frameStep` requires agreement.
   */
  readonly fps?: number
  /** Trimmed source range `[startFrame, endFrame)`. Defaults to the clip. */
  readonly startFrame?: number
  /** Exclusive loop endpoint / inclusive one-shot endpoint. Defaults to clip end. */
  readonly endFrame?: number
  /** Positive rational speed from 0.25× through 2×. Defaults to 1×. */
  readonly speed?: number
  /** Forward, reverse or ping-pong traversal. Defaults to forward. */
  readonly direction?: GifDirection
  /** Global palette budget preset (low 32 / high 256). Defaults to high. */
  readonly paletteBudget?: GifPaletteBudget
  /** Deterministic image-space ordered color dithering. Defaults false. */
  readonly dither?: boolean
  /**
   * Explicit alpha policy. Defaults to `binary` for a transparent background
   * and `composite` for a solid background; conflicting combinations fail.
   */
  readonly alphaPolicy?: GifAlphaPolicy
  /**
   * Optional shot source validated alongside the plan (FL8.19). A sequence
   * source requires a committed clip with a valid non-empty camera cut lane;
   * explicit camera sources keep ignoring cuts.
   */
  readonly source?: ShotSource
}

/** One format-neutral scheduled sample on a monotone presentation clock. */
export interface GifScheduleSample {
  /** Authored source frame shown at this sample. */
  readonly sourceFrame: number
  /** Monotone presentation start in source ticks. */
  readonly startTicks: number
  /** Held duration in source ticks before the next sample. */
  readonly holdTicks: number
  /** Presentation start in output seconds after speed scaling. */
  readonly startSeconds: number
  /** Displayed duration in output seconds after speed scaling. */
  readonly durationSeconds: number
}

/** Rational presentation clock shared with future codecs. */
export interface GifPresentationClock {
  /** Authored source ticks per source second (the clip's validated fps). */
  readonly sourceTicksPerSecond: number
  /** Output speed as an exact reduced rational. */
  readonly speedNumerator: number
  readonly speedDenominator: number
  /** Numeric speed value. */
  readonly speed: number
  /**
   * Presentation ticks (source ticks) per real output second at this speed:
   * `sourceTicksPerSecond * speed`.
   */
  readonly ticksPerSecond: number
  /** Total source ticks in the schedule. */
  readonly totalTicks: number
  /** Exact output duration in seconds (before GIF centisecond quantization). */
  readonly durationSeconds: number
}

/**
 * Format-neutral sample schedule: authored source frames, per-sample holds,
 * monotone presentation time and the rational output clock. Codec adapters
 * quantize the cumulative boundaries in their own time base (GIF uses
 * centiseconds) instead of deriving timing from ascending source indices.
 */
export interface GifSampleSchedule {
  readonly samples: readonly GifScheduleSample[]
  readonly sourceFrames: readonly number[]
  readonly holdsTicks: readonly number[]
  readonly clock: GifPresentationClock
  readonly direction: GifDirection
  readonly repeat: boolean
  readonly startFrame: number
  readonly endFrame: number
  readonly frameStep: number
  /** Authored clip rate the schedule samples from (24 for legacy clips). */
  readonly authoredFps: ClipFps
  /**
   * Requested sampling rate before speed scaling (`authoredFps / frameStep`):
   * what the caller asked the encoder to sample at. Distinct from the
   * authored rate and from any rate a player may actually present.
   */
  readonly requestedOutputFps: number
  /** Sampling cadence before speed scaling (`authoredFps / frameStep`). */
  readonly sampledFps: number
  /** Effective output cadence after speed scaling (`sampledFps * speed`). */
  readonly effectiveFps: number
}

/** A fully validated export ready for capture. */
export interface GifExportPlan {
  readonly clip: AnimationClip
  readonly clipId: string
  readonly repeat: boolean
  readonly width: number
  readonly height: number
  readonly background: GifBackground
  /** Global palette budget preset and resolved color count. */
  readonly paletteBudget: GifPaletteBudget
  readonly paletteColors: number
  /** Deterministic ordered image-space dithering enabled. */
  readonly dither: boolean
  /** Explicit alpha policy (binary threshold or solid composition). */
  readonly alphaPolicy: GifAlphaPolicy
  /** Sampling step; sampled frames are held for this many frame intervals. */
  readonly frameStep: number
  /** Authored clip rate (24 for legacy clips). */
  readonly authoredFps: ClipFps
  /** Requested sampling rate before speed scaling (`authoredFps / frameStep`). */
  readonly requestedOutputFps: number
  /** Sampling cadence before speed scaling (`authoredFps / frameStep`). */
  readonly fps: number
  /** Effective output cadence after speed scaling (`fps * speed`). */
  readonly effectiveFps: number
  /**
   * Centisecond quantization report for `delaysCs` (M01): exact vs
   * quantized total duration and worst boundary error.
   * `uniformRateGuaranteed` is false — alternating delays are not a
   * uniform frame rate and none is promised.
   */
  readonly quantization: TimestampQuantizationReport
  /** Trimmed source range start, inclusive. */
  readonly startFrame: number
  /** Trimmed source range end: exclusive loop endpoint, inclusive one-shot. */
  readonly endFrame: number
  readonly direction: GifDirection
  readonly speed: number
  /** Format-neutral sample schedule consumed by both renderer passes. */
  readonly schedule: GifSampleSchedule
  /** Per-sample source-tick holds, aligned with `sampleFrames`. */
  readonly holdsTicks: readonly number[]
  /** Authored integer frames to sample, in presentation order. */
  readonly sampleFrames: readonly number[]
  /** Per-frame GIF delays in centiseconds, aligned with `sampleFrames`. */
  readonly delaysCs: readonly number[]
  readonly frameCount: number
  readonly durationSeconds: number
  readonly totalDelayCs: number
  /** Sanitized `<project>-<clip>.gif` download name. */
  readonly filename: string
  readonly pixelFrames: number
  /**
   * Total RGBA bytes captured across the export
   * (frameCount * width * height * 4). This is a throughput estimate, not
   * resident memory: the renderer captures one frame at a time.
   */
  readonly estimatedRgbaBytes: number
}

const INVALID_FILENAME_CHARACTERS = /[\\/:*?"<>|\u0000-\u001f]+/g

function sanitizeBase(value: string, fallback: string): string {
  const base = value
    .trim()
    .replace(INVALID_FILENAME_CHARACTERS, '-')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .slice(0, 80)
    .trim()
  return base.length > 0 ? base : fallback
}

/**
 * Sanitized `<project>-<clip>.gif` name. Both names pass through the same
 * rules as the browser project download name, so path separators and
 * reserved characters can never leak into a download or save dialog.
 */
export function gifExportFileName(projectName: string, clipName: string): string {
  const project = sanitizeBase(projectName, 'project')
  const clip = sanitizeBase(clipName, 'clip')
  const combined = `${project}-${clip}`.slice(0, 80).trim()
  return `${combined.length > 0 ? combined : 'project-clip'}.gif`
}

function normalizeBackground(
  input: GifBackgroundInput | undefined,
): GifBackground {
  if (input === undefined || input.kind === 'transparent') {
    return { kind: 'transparent' }
  }
  if (input.kind !== 'solid') {
    throw new Error('GIF background must be transparent or a solid color.')
  }
  const color = input.color
  if (
    !Array.isArray(color) ||
    color.length !== 3 ||
    !color.every(
      (channel) =>
        Number.isInteger(channel) && channel >= 0 && channel <= 255,
    )
  ) {
    throw new Error(
      'GIF solid background color must be three integer channels from 0 to 255.',
    )
  }
  return {
    kind: 'solid',
    color: [color[0], color[1], color[2]] as const,
  }
}

function normalizeAlphaPolicy(
  input: GifAlphaPolicy | undefined,
  background: GifBackground,
  explicitBackground: GifBackgroundInput | undefined,
): { background: GifBackground; alphaPolicy: GifAlphaPolicy } {
  if (input !== undefined && input !== 'binary' && input !== 'composite') {
    throw new Error(
      `GIF alpha policy must be binary or composite; received ${String(input)}.`,
    )
  }
  if (input === undefined) {
    return {
      background,
      alphaPolicy: background.kind === 'transparent' ? 'binary' : 'composite',
    }
  }
  if (input === 'binary') {
    if (background.kind === 'solid') {
      throw new Error(
        'GIF alpha policy "binary" conflicts with a solid background color.',
      )
    }
    return { background: { kind: 'transparent' }, alphaPolicy: 'binary' }
  }
  if (background.kind !== 'solid') {
    if (explicitBackground?.kind === 'transparent') {
      throw new Error(
        'GIF alpha policy "composite" conflicts with a transparent background.',
      )
    }
    throw new Error(
      'GIF alpha policy "composite" requires a solid background color.',
    )
  }
  return { background, alphaPolicy: 'composite' }
}

function normalizePaletteBudget(input: GifPaletteBudget | undefined): {
  paletteBudget: GifPaletteBudget
  paletteColors: number
} {
  const paletteBudget = input ?? DEFAULT_GIF_PALETTE_BUDGET
  return {
    paletteBudget,
    paletteColors: gifPaletteColorCount(paletteBudget),
  }
}

/**
 * Resolve legacy square `size` or explicit `width`/`height` into one
 * validated rectangle. Legacy `size` accepts only the documented square
 * presets; explicit sides accept any integer from 1 to 1024 px whose pixel
 * product stays within the per-frame limit. Conflicting or half-specified
 * inputs fail with a user-readable message before any renderer allocation.
 */
export function normalizeGifDimensions(input: {
  readonly size?: number
  readonly width?: number
  readonly height?: number
}): { width: number; height: number } {
  const hasWidth = input.width !== undefined
  const hasHeight = input.height !== undefined
  const hasSize = input.size !== undefined

  if (hasWidth !== hasHeight) {
    throw new Error(
      'GIF width and height must be provided together as explicit dimensions.',
    )
  }

  let width: number
  let height: number
  if (!hasWidth && !hasHeight) {
    const value = input.size ?? DEFAULT_GIF_EXPORT_SIZE
    if (!(GIF_EXPORT_SIZES as readonly number[]).includes(value)) {
      throw new Error(
        `GIF size must be one of ${GIF_EXPORT_SIZES.join(', ')} px; received ${value}.`,
      )
    }
    width = value
    height = value
  } else {
    width = input.width!
    height = input.height!
    if (hasSize && (input.size !== width || input.size !== height)) {
      throw new Error(
        `GIF settings conflict: size ${input.size} does not match ${width} x ${height} px.`,
      )
    }
  }

  for (const [axis, value] of [['width', width], ['height', height]] as const) {
    if (
      !Number.isSafeInteger(value)
      || value < MIN_GIF_DIMENSION
      || value > MAX_GIF_DIMENSION
    ) {
      throw new Error(
        `GIF ${axis} must be a positive integer from ${MIN_GIF_DIMENSION} to ${MAX_GIF_DIMENSION} px; received ${value}.`,
      )
    }
  }
  if (width * height > MAX_GIF_PIXELS_PER_FRAME) {
    throw new Error(
      `A ${width} x ${height} GIF exceeds the ${MAX_GIF_PIXELS_PER_FRAME}-pixel per-frame limit.`,
    )
  }
  return { width, height }
}

function assertSourceRate(sourceRate: number): number {
  if (!Number.isSafeInteger(sourceRate) || sourceRate < 1) {
    throw new Error(
      `GIF source rate must be a positive integer; received ${sourceRate}.`,
    )
  }
  return sourceRate
}

/**
 * Convert a supported sampling FPS preset to its equivalent frame step.
 * Presets are the positive divisors of the authored source rate (24 by
 * default, preserving legacy callers).
 */
export function gifFrameStepForFps(
  fps: number,
  sourceRate: number = ANIMATION_FPS,
): number {
  const source = assertSourceRate(sourceRate)
  if (!Number.isSafeInteger(fps) || fps < 1 || source % fps !== 0) {
    throw new Error(
      `GIF frame rate must be one of the divisors of ${source} fps (${gifFpsPresetsForSourceRate(source).join(', ')}); received ${fps}.`,
    )
  }
  return source / fps
}

/**
 * Equivalent sampling cadence for a frame step (`sourceRate / step`).
 * Preset steps map exactly onto the source rate's fps presets.
 */
export function gifFpsForFrameStep(
  frameStep: number,
  sourceRate: number = ANIMATION_FPS,
): number {
  const source = assertSourceRate(sourceRate)
  if (!Number.isSafeInteger(frameStep) || frameStep < 1) {
    throw new Error(
      `GIF frame step must be a positive integer; received ${frameStep}.`,
    )
  }
  return source / frameStep
}

/** Effective output cadence after rational speed scaling. */
export function gifEffectiveFps(
  frameStep: number,
  speed: number,
  sourceRate: number = ANIMATION_FPS,
): number {
  return gifFpsForFrameStep(frameStep, sourceRate) * speed
}

/**
 * Normalize the FPS preset / frame-step cadence against an authored source
 * rate (24 by default). `frameStep` keeps legacy callers; `fps` accepts
 * supported divisors of the source rate. Supplying both requires them to
 * describe the same cadence.
 */
export function normalizeGifCadence(input: {
  readonly frameStep?: number
  readonly fps?: number
  readonly sourceRate?: number
}): { frameStep: number; fps: number } {
  const sourceRate = assertSourceRate(input.sourceRate ?? ANIMATION_FPS)
  let frameStep: number | undefined
  if (input.frameStep !== undefined) {
    if (!Number.isSafeInteger(input.frameStep) || input.frameStep < 1) {
      throw new Error(
        `GIF frame step must be a positive integer; received ${input.frameStep}.`,
      )
    }
    frameStep = input.frameStep
  }
  if (input.fps !== undefined) {
    const fpsStep = gifFrameStepForFps(input.fps, sourceRate)
    if (input.frameStep !== undefined && input.frameStep !== fpsStep) {
      throw new Error(
        `GIF settings conflict: ${input.fps} fps maps to frame step ${fpsStep}, which does not match frame step ${input.frameStep}.`,
      )
    }
    frameStep = fpsStep
  }
  const resolvedStep = frameStep ?? DEFAULT_GIF_FRAME_STEP
  return {
    frameStep: resolvedStep,
    fps:
      input.fps !== undefined
        ? input.fps
        : sourceRate / resolvedStep,
  }
}

export interface GifRational {
  readonly numerator: number
  readonly denominator: number
  readonly value: number
}

function greatestCommonDivisor(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left
  let b = right < 0n ? -right : right
  while (b !== 0n) {
    const next = a % b
    a = b
    b = next
  }
  return a === 0n ? 1n : a
}

function exactDecimalRational(text: string): GifRational | null {
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text)
  if (match === null) {
    return null
  }
  const whole = match[1]
  const fraction = match[2] ?? ''
  const exponent = match[3] === undefined ? 0 : Number(match[3])
  if (!Number.isSafeInteger(exponent)) {
    return null
  }
  let numerator = BigInt(`${whole}${fraction}`)
  let denominator = 1n
  const scale = exponent - fraction.length
  if (scale >= 0) {
    numerator *= 10n ** BigInt(scale)
  } else {
    denominator = 10n ** BigInt(-scale)
  }
  const divisor = greatestCommonDivisor(numerator, denominator)
  numerator /= divisor
  denominator /= divisor
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER)
  if (numerator > maxSafe || denominator > maxSafe) {
    return null
  }
  return {
    numerator: Number(numerator),
    denominator: Number(denominator),
    value: Number(numerator) / Number(denominator),
  }
}

function approximateRational(
  value: number,
  maxDenominator: number = 10000,
  tolerance: number = 1e-9,
): GifRational | null {
  // Continued-fraction convergents, preferring the simplest exact match.
  const sign = value < 0 ? -1 : 1
  const target = Math.abs(value)
  let remaining = target
  let previousNumerator = 0
  let numerator = 1
  let previousDenominator = 1
  let denominator = 0
  for (let iteration = 0; iteration < 64; iteration += 1) {
    const whole = Math.floor(remaining)
    const nextNumerator = whole * numerator + previousNumerator
    const nextDenominator = whole * denominator + previousDenominator
    if (
      nextDenominator > maxDenominator ||
      !Number.isSafeInteger(nextNumerator) ||
      nextDenominator === 0
    ) {
      break
    }
    previousNumerator = numerator
    numerator = nextNumerator
    previousDenominator = denominator
    denominator = nextDenominator
    if (Math.abs(target - numerator / denominator) <= tolerance) {
      return {
        numerator: sign * numerator,
        denominator,
        value: (sign * numerator) / denominator,
      }
    }
    const fraction = remaining - whole
    if (fraction <= 1e-15) {
      break
    }
    remaining = 1 / fraction
  }
  if (denominator !== 0 && Math.abs(target - numerator / denominator) <= tolerance) {
    return {
      numerator: sign * numerator,
      denominator,
      value: (sign * numerator) / denominator,
    }
  }
  return null
}

/**
 * Normalize playback speed to a positive rational in [0.25×, 2×]. Rational
 * arithmetic is kept through boundary quantization; non-rational inputs are
 * rejected with a readable message rather than silently drifting.
 */
export function normalizeGifSpeed(speed?: number): GifRational {
  const value = speed ?? DEFAULT_GIF_SPEED
  if (
    !Number.isFinite(value) ||
    value < MIN_GIF_SPEED ||
    value > MAX_GIF_SPEED
  ) {
    throw new Error(
      `GIF speed must be a finite number from ${MIN_GIF_SPEED}x through ${MAX_GIF_SPEED}x; received ${speed}.`,
    )
  }
  const exact = exactDecimalRational(String(value))
  if (exact !== null) {
    return exact
  }
  const approximated = approximateRational(value)
  if (approximated === null) {
    throw new Error(
      `GIF speed must be a rational number from ${MIN_GIF_SPEED}x through ${MAX_GIF_SPEED}x; received ${speed}.`,
    )
  }
  return approximated
}

/** Validate the trimmed range against the clip's authored frame domain. */
export function normalizeGifRange(
  clip: AnimationClip,
  input: {
    readonly startFrame?: number
    readonly endFrame?: number
  } = {},
): { startFrame: number; endFrame: number } {
  if (!Number.isSafeInteger(clip.endFrame) || clip.endFrame < 1) {
    throw new Error(
      `Animation clip "${clip.name}" has an invalid end frame ${clip.endFrame}.`,
    )
  }
  const startFrame = input.startFrame ?? 0
  const endFrame = input.endFrame ?? clip.endFrame
  if (!Number.isSafeInteger(startFrame)) {
    throw new Error(
      `GIF frame range start must be an integer from 0 to ${clip.endFrame - 1}; received ${input.startFrame}.`,
    )
  }
  if (!Number.isSafeInteger(endFrame)) {
    throw new Error(
      `GIF frame range end must be an integer from ${startFrame + 1} to ${clip.endFrame}; received ${input.endFrame}.`,
    )
  }
  if (startFrame < 0 || startFrame >= endFrame || endFrame > clip.endFrame) {
    throw new Error(
      `GIF frame range must satisfy 0 ≤ start < end ≤ ${clip.endFrame}; received ${startFrame}–${endFrame}.`,
    )
  }
  return { startFrame, endFrame }
}

interface HeldSample {
  readonly sourceFrame: number
  readonly holdTicks: number
}

function validateStepFrames(
  startFrame: number,
  endFrame: number,
  step: number,
): number[] {
  const frames: number[] = []
  for (let frame = startFrame; frame < endFrame; frame += step) {
    frames.push(frame)
  }
  return frames
}

function reversePairs(pairs: readonly HeldSample[]): HeldSample[] {
  return [...pairs].reverse()
}

function forwardPairs(
  startFrame: number,
  endFrame: number,
  step: number,
  repeat: boolean,
): HeldSample[] {
  const stepped = validateStepFrames(startFrame, endFrame, step)
  const frames = repeat ? stepped : [...stepped, endFrame]
  return frames.map((sourceFrame, index) => {
    if (index + 1 < frames.length) {
      return { sourceFrame, holdTicks: frames[index + 1] - sourceFrame }
    }
    return {
      sourceFrame,
      holdTicks: repeat ? endFrame - sourceFrame : 1,
    }
  })
}

function bouncePairs(
  startFrame: number,
  endFrame: number,
  step: number,
  repeat: boolean,
): HeldSample[] {
  const stepped = validateStepFrames(startFrame, endFrame, step)
  const rising = [...stepped, endFrame]
  const descending = [...stepped].reverse()
  // Repeat omits the duplicate return start; once keeps the terminal start
  // and holds it one source tick, mirroring forward one-shot endpoint rules.
  const fall = repeat ? descending.slice(0, -1) : descending
  const frames = [...rising, ...fall]
  return frames.map((sourceFrame, index) => {
    if (index + 1 < frames.length) {
      return {
        sourceFrame,
        holdTicks: Math.abs(frames[index + 1] - sourceFrame),
      }
    }
    return {
      sourceFrame,
      holdTicks: repeat ? Math.abs(frames[0] - sourceFrame) : 1,
    }
  })
}

function orderedHeldSamples(
  startFrame: number,
  endFrame: number,
  step: number,
  repeat: boolean,
  direction: GifDirection,
): HeldSample[] {
  if (direction === 'forward') {
    return forwardPairs(startFrame, endFrame, step, repeat)
  }
  if (direction === 'reverse') {
    return reversePairs(forwardPairs(startFrame, endFrame, step, repeat))
  }
  return bouncePairs(startFrame, endFrame, step, repeat)
}

/**
 * Build the format-neutral sample schedule for one clip export. Presentation
 * time is monotone in source ticks even when source frames reverse or bounce.
 * Holds are computed from traveled source intervals before any codec boundary
 * quantization or speed scaling.
 */
export function gifSampleSchedule(
  clip: AnimationClip,
  options: {
    readonly repeat?: boolean
    readonly frameStep?: number
    readonly fps?: number
    readonly startFrame?: number
    readonly endFrame?: number
    readonly speed?: number
    readonly direction?: GifDirection
  } = {},
): GifSampleSchedule {
  const { startFrame, endFrame } = normalizeGifRange(clip, options)
  // Authored rate drives every tick/second conversion below (M01);
  // legacy clips without `fps` resolve to exactly 24 here.
  const authoredFps = resolveClipFps(clip)
  const cadence = normalizeGifCadence({ ...options, sourceRate: authoredFps })
  const speed = normalizeGifSpeed(options.speed)
  const direction = options.direction ?? DEFAULT_GIF_DIRECTION
  if (
    direction !== 'forward' &&
    direction !== 'reverse' &&
    direction !== 'bounce'
  ) {
    throw new Error(
      `GIF direction must be forward, reverse or bounce; received ${String(direction)}.`,
    )
  }
  const repeat = options.repeat ?? clip.loop
  const held = orderedHeldSamples(
    startFrame,
    endFrame,
    cadence.frameStep,
    repeat,
    direction,
  )
  const ticksPerSecond = (authoredFps * speed.numerator) / speed.denominator
  let cursor = 0
  const samples: GifScheduleSample[] = held.map(({ sourceFrame, holdTicks }) => {
    if (!Number.isSafeInteger(holdTicks) || holdTicks < 1) {
      throw new Error(
        `GIF sample hold must be a positive integer; received ${holdTicks}.`,
      )
    }
    const startTicks = cursor
    cursor += holdTicks
    return {
      sourceFrame,
      startTicks,
      holdTicks,
      startSeconds: startTicks / ticksPerSecond,
      durationSeconds: holdTicks / ticksPerSecond,
    }
  })
  const sampledFps = cadence.fps
  const effectiveFps = sampledFps * speed.value
  return {
    samples,
    sourceFrames: samples.map((sample) => sample.sourceFrame),
    holdsTicks: samples.map((sample) => sample.holdTicks),
    clock: {
      sourceTicksPerSecond: authoredFps,
      speedNumerator: speed.numerator,
      speedDenominator: speed.denominator,
      speed: speed.value,
      ticksPerSecond,
      totalTicks: cursor,
      durationSeconds: cursor / ticksPerSecond,
    },
    direction,
    repeat,
    startFrame,
    endFrame,
    frameStep: cadence.frameStep,
    authoredFps,
    requestedOutputFps: sampledFps,
    sampledFps,
    effectiveFps,
  }
}

function roundPositiveRatio(numerator: bigint, denominator: bigint): number {
  return Number(roundRatioHalfUp(numerator, denominator))
}

/** GIF graphic-control delays are 16-bit centiseconds. */
export const MAX_GIF_DELAY_CS = 65535

/**
 * Quantize cumulative source-tick boundaries to GIF centiseconds after
 * rational speed scaling, then subtract consecutive boundaries per sample.
 * Boundaries use exact rational arithmetic (`round(ticks * 100 / (authoredFps * speed))`)
 * so total duration never drifts. A zero/negative delay or one beyond the
 * 16-bit GIF field is rejected rather than clamped.
 */
export function gifScheduleDelays(
  schedule: Pick<GifSampleSchedule, 'samples' | 'clock'>,
): number[] {
  const {
    sourceTicksPerSecond,
    speedNumerator,
    speedDenominator,
  } = schedule.clock
  if (schedule.samples.length === 0) {
    throw new RangeError('GIF sample schedule must not be empty.')
  }
  if (
    !Number.isSafeInteger(speedNumerator) ||
    !Number.isSafeInteger(speedDenominator) ||
    speedNumerator <= 0 ||
    speedDenominator <= 0
  ) {
    throw new RangeError('GIF presentation clock speed is invalid.')
  }
  const denominatorBase =
    BigInt(sourceTicksPerSecond) * BigInt(speedNumerator)
  const tickScale = BigInt(speedDenominator) * 100n
  let cursor = 0
  let previousBoundary = 0
  const delays: number[] = []
  for (const sample of schedule.samples) {
    if (
      !Number.isSafeInteger(sample.startTicks) ||
      sample.startTicks !== cursor ||
      !Number.isSafeInteger(sample.holdTicks) ||
      sample.holdTicks < 1
    ) {
      throw new RangeError(
        `GIF sample at source frame ${sample.sourceFrame} is not monotone in presentation ticks.`,
      )
    }
    cursor += sample.holdTicks
    const boundary = roundPositiveRatio(
      BigInt(cursor) * tickScale,
      denominatorBase,
    )
    const delay = boundary - previousBoundary
    if (delay <= 0) {
      throw new RangeError(
        `GIF frame delay is unrepresentable for source frame ${sample.sourceFrame}: no centisecond elapses at this speed and sampling rate.`,
      )
    }
    if (delay > MAX_GIF_DELAY_CS) {
      throw new RangeError(
        `GIF frame delay ${delay} cs for source frame ${sample.sourceFrame} exceeds the ${MAX_GIF_DELAY_CS} cs GIF limit; use a faster speed or smaller frame step.`,
      )
    }
    delays.push(delay)
    previousBoundary = boundary
  }
  return delays
}

/**
 * Sampled authored frames for one clip under the repeat setting and step.
 * Frames start at 0 and advance by `step`. Repeating output stops before the
 * loop boundary (`endFrame` is never sampled); play-once output includes the
 * terminal `endFrame` pose, appending it when the step does not land on it.
 * Kept as the legacy full-clip helper; new code uses `gifSampleSchedule`.
 */
export function gifSampleFrames(
  clip: AnimationClip,
  repeat: boolean,
  step: number = DEFAULT_GIF_FRAME_STEP,
): number[] {
  if (!Number.isSafeInteger(clip.endFrame) || clip.endFrame < 1) {
    throw new Error(
      `Animation clip "${clip.name}" has an invalid end frame ${clip.endFrame}.`,
    )
  }
  if (!Number.isSafeInteger(step) || step < 1) {
    throw new Error(
      `GIF frame step must be a positive integer; received ${step}.`,
    )
  }
  const last = repeat ? clip.endFrame - 1 : clip.endFrame
  const frames: number[] = []
  for (let frame = 0; frame <= last; frame += step) {
    frames.push(frame)
  }
  if (!repeat && frames[frames.length - 1] !== clip.endFrame) {
    frames.push(clip.endFrame)
  }
  return frames
}

/**
 * Cumulative centisecond boundary for a frame count at `fps`. Integer
 * rates (every authored/output rate in practice) use exact BigInt
 * half-up rounding; a fractional legacy `fps` falls back to `Math.round`.
 */
function boundaryCs(frameCount: number, fps: number): number {
  if (Number.isSafeInteger(fps) && Number.isSafeInteger(frameCount)) {
    return Number(
      roundRatioHalfUp(BigInt(frameCount) * 100n, BigInt(fps)),
    )
  }
  return Math.round((frameCount * 100) / fps)
}

/**
 * Per-frame GIF delays for stepped sampling, in centiseconds. Delay[i] holds
 * sample i until the next sampled authored frame; the last sample is held
 * until `durationFrames` (repeat: `endFrame`; play-once: `endFrame + 1`).
 * Boundaries are quantized cumulatively as `round(frame * 100 / fps)` and
 * each delay is the subtraction of consecutive boundaries, so the delays
 * always sum to the authored clip duration even when the sampled frames are
 * not spaced evenly against the source rate (for example endFrame 25 at
 * 24 fps, step 8: frames 0,8,16,24 total exactly 104 cs). `fps` defaults
 * to the legacy 24; authored-clip callers pass the clip rate explicitly.
 */
export function gifSampleDelays(
  sampleFrames: readonly number[],
  durationFrames: number,
  fps: number = ANIMATION_FPS,
): number[] {
  if (sampleFrames.length === 0) {
    throw new RangeError('GIF sample frames must not be empty.')
  }
  if (!Number.isSafeInteger(durationFrames) || durationFrames < 1) {
    throw new RangeError(
      `GIF duration frames must be a positive integer; received ${durationFrames}.`,
    )
  }
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new RangeError(`GIF frame rate must be positive; received ${fps}.`)
  }
  let previousFrame = 0
  for (const frame of sampleFrames) {
    if (
      !Number.isSafeInteger(frame) ||
      frame < previousFrame ||
      frame >= durationFrames
    ) {
      throw new RangeError(
        `GIF sample frame ${frame} is invalid for ${durationFrames} duration frames.`,
      )
    }
    previousFrame = frame
  }
  const delays: number[] = []
  let previousBoundary = 0
  for (let index = 0; index < sampleFrames.length; index += 1) {
    const boundaryFrame =
      index + 1 < sampleFrames.length
        ? sampleFrames[index + 1]
        : durationFrames
    const boundary = boundaryCs(boundaryFrame, fps)
    delays.push(Math.max(1, boundary - previousBoundary))
    previousBoundary = boundary
  }
  return delays
}

/**
 * Per-frame delays in centiseconds from cumulative boundary quantization:
 * delay[i] = round((i+1) * 100 / fps) - round(i * 100 / fps). The delays
 * always sum to round(frameCount * 100 / fps), so the total duration never
 * drifts from the authored time base. `fps` defaults to the legacy 24.
 */
export function gifDelaySchedule(
  frameCount: number,
  fps: number = ANIMATION_FPS,
): number[] {
  if (!Number.isSafeInteger(frameCount) || frameCount < 1) {
    throw new RangeError(
      `GIF frame count must be a positive integer; received ${frameCount}.`,
    )
  }
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new RangeError(`GIF frame rate must be positive; received ${fps}.`)
  }
  const delays: number[] = []
  let previousBoundary = 0
  for (let index = 0; index < frameCount; index += 1) {
    const boundary = boundaryCs(index + 1, fps)
    delays.push(Math.max(1, boundary - previousBoundary))
    previousBoundary = boundary
  }
  return delays
}

/**
 * Validate and freeze one GIF export. Throws a plain `Error` with a
 * user-readable message for: unknown/invalid clip (including tracks that
 * fail resolution), empty or all-hidden visible scenes and invalid settings.
 * An empty-track clip is eligible and exports as a static animation.
 */
export function planGifExport(
  document: ProjectDocument,
  clipId: string,
  settings: GifExportSettingsInput = {},
  hiddenPartIds: ReadonlySet<string> = new Set<string>(),
): GifExportPlan {
  const { width, height } = normalizeGifDimensions(settings)
  const normalizedBackground = normalizeBackground(settings.background)
  const { background, alphaPolicy } = normalizeAlphaPolicy(
    settings.alphaPolicy,
    normalizedBackground,
    settings.background,
  )
  const { paletteBudget, paletteColors } = normalizePaletteBudget(
    settings.paletteBudget,
  )
  const dither = settings.dither ?? false
  if (typeof dither !== 'boolean') {
    throw new Error(
      `GIF dithering must be a boolean; received ${String(settings.dither)}.`,
    )
  }

  const clip = document.clips.find((candidate) => candidate.id === clipId)
  if (clip === undefined) {
    throw new Error('That animation clip no longer exists in this project.')
  }

  // Authored rate validation (M01) rides the same wrapped error: an
  // unsupported stored fps rejects here instead of planning delays at 24.
  try {
    resolveClipFps(clip)
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'The animation clip is invalid.'
    throw new Error(`Cannot export clip "${clip.name}": ${message}`)
  }

  // Resolution validates every track (unknown nodes, duplicate/out-of-range
  // frames, bad quaternions) before any renderer allocation happens.
  try {
    resolveClipTracks(document, clip)
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'The animation clip is invalid.'
    throw new Error(`Cannot export clip "${clip.name}": ${message}`)
  }
  let cutCount = 0
  try {
    cutCount = validateClipCameraCuts(document, clip).length
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'The camera cut lane is invalid.'
    throw new Error(`Cannot export clip "${clip.name}": ${message}`)
  }
  if (settings.source?.kind === 'sequence' && cutCount === 0) {
    throw new Error(
      `Cannot export clip "${clip.name}" as a camera sequence: the clip has no camera cuts.`,
    )
  }

  if (document.parts.length === 0) {
    throw new Error(
      'This project has no parts to export. Add a part before exporting a GIF.',
    )
  }
  if (document.parts.every((part) => hiddenPartIds.has(part.id))) {
    throw new Error(
      'All parts are hidden. Show at least one part, then export again.',
    )
  }

  const repeat = settings.repeat ?? clip.loop
  const schedule = gifSampleSchedule(clip, {
    repeat,
    ...(settings.frameStep === undefined ? {} : { frameStep: settings.frameStep }),
    ...(settings.fps === undefined ? {} : { fps: settings.fps }),
    ...(settings.startFrame === undefined ? {} : { startFrame: settings.startFrame }),
    ...(settings.endFrame === undefined ? {} : { endFrame: settings.endFrame }),
    ...(settings.speed === undefined ? {} : { speed: settings.speed }),
    ...(settings.direction === undefined ? {} : { direction: settings.direction }),
  })
  const sampleFrames = schedule.sourceFrames
  const frameCount = sampleFrames.length

  const pixelsPerFrame = width * height
  const pixelFrames = frameCount * pixelsPerFrame

  const delaysCs = gifScheduleDelays(schedule)
  const totalDelayCs = delaysCs.reduce((sum, delay) => sum + delay, 0)

  // Quantization report (M01): exact cumulative boundaries vs the shipped
  // centisecond boundaries. Reported, never smoothed away; no uniform
  // output frame rate is implied by alternating delays.
  const exactBoundariesSeconds: number[] = []
  const quantizedBoundariesSeconds: number[] = []
  let exactCursorTicks = 0
  let quantizedCursorCs = 0
  for (let index = 0; index < schedule.samples.length; index += 1) {
    exactCursorTicks += schedule.samples[index].holdTicks
    quantizedCursorCs += delaysCs[index]
    exactBoundariesSeconds.push(exactCursorTicks / schedule.clock.ticksPerSecond)
    quantizedBoundariesSeconds.push(quantizedCursorCs / 100)
  }
  const quantization = buildTimestampQuantizationReport(
    exactBoundariesSeconds,
    quantizedBoundariesSeconds,
    0.01,
  )

  return {
    clip,
    clipId: clip.id,
    repeat,
    width,
    height,
    background,
    paletteBudget,
    paletteColors,
    dither,
    alphaPolicy,
    frameStep: schedule.frameStep,
    authoredFps: schedule.authoredFps,
    requestedOutputFps: schedule.requestedOutputFps,
    fps: schedule.sampledFps,
    effectiveFps: schedule.effectiveFps,
    quantization,
    startFrame: schedule.startFrame,
    endFrame: schedule.endFrame,
    direction: schedule.direction,
    speed: schedule.clock.speed,
    schedule,
    holdsTicks: schedule.holdsTicks,
    sampleFrames,
    delaysCs,
    frameCount,
    durationSeconds: totalDelayCs / 100,
    totalDelayCs,
    filename: gifExportFileName(document.name, clip.name),
    pixelFrames,
    estimatedRgbaBytes: pixelFrames * 4,
  }
}
