/**
 * Pure planner for animated-GIF clip export.
 *
 * The planner freezes every decision that does not need pixels: which clip is
 * eligible, which authored integer frames are sampled at `ANIMATION_FPS`, the
 * GIF centisecond delay schedule, repeat metadata, the download filename and
 * per-frame sanity limits. The capture renderer and the encoder consume only a
 * validated plan, so missing/invalid clips, empty or all-hidden scenes,
 * invalid settings fail before any renderer resource is allocated. Long clips
 * are not refused; the renderer streams capture and encoding so total pixel
 * count only affects duration, not resident memory. An optional frame step
 * samples every Nth authored frame but holds each sample for N frame
 * intervals, so export cost drops while duration still matches the clip.
 *
 * Timing contract (from the feature design): repeating output samples frames
 * `0..endFrame-1` (the loop boundary is not duplicated); play-once output
 * samples `0..endFrame`, holding the terminal pose for one frame interval.
 * Cumulative frame boundaries are quantized to GIF centiseconds and each
 * per-frame delay is derived by subtraction, so 24 fps distributes 4/5 cs
 * delays with no cumulative drift (24 frames total exactly 100 cs = 1.00 s).
 * Keys are never rewritten and an open loop seam is never repaired.
 */

import type { AnimationClip } from '../editor/animationTypes'
import { ANIMATION_FPS } from '../editor/animationTypes'
import { resolveClipTracks } from '../editor/animationPose'
import type { ProjectDocument } from '../editor/document'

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

/** Default sampling step: capture every authored frame. */
export const DEFAULT_GIF_FRAME_STEP = 1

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
}

/** A fully validated export ready for capture. */
export interface GifExportPlan {
  readonly clip: AnimationClip
  readonly clipId: string
  readonly repeat: boolean
  readonly width: number
  readonly height: number
  readonly background: GifBackground
  /** Sampling step; sampled frames are held for this many frame intervals. */
  readonly frameStep: number
  /** Authored integer frames to sample, in order. */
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

/**
 * Sampled authored frames for one clip under the repeat setting and step.
 * Frames start at 0 and advance by `step`. Repeating output stops before the
 * loop boundary (`endFrame` is never sampled); play-once output includes the
 * terminal `endFrame` pose, appending it when the step does not land on it.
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
 * Per-frame GIF delays for stepped sampling, in centiseconds. Delay[i] holds
 * sample i until the next sampled authored frame; the last sample is held
 * until `durationFrames` (repeat: `endFrame`; play-once: `endFrame + 1`).
 * Boundaries are quantized cumulatively as `round(frame * 100 / fps)` and
 * each delay is the subtraction of consecutive boundaries, so the delays
 * always sum to the authored clip duration even when the sampled frames are
 * not spaced evenly against 24 fps (for example endFrame 25, step 8:
 * frames 0,8,16,24 total exactly 104 cs).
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
    const boundary = Math.round((boundaryFrame * 100) / fps)
    delays.push(Math.max(1, boundary - previousBoundary))
    previousBoundary = boundary
  }
  return delays
}

/**
 * Per-frame delays in centiseconds from cumulative boundary quantization:
 * delay[i] = round((i+1) * 100 / fps) - round(i * 100 / fps). The delays
 * always sum to round(frameCount * 100 / fps), so the total duration never
 * drifts from the authored time base.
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
    const boundary = Math.round(((index + 1) * 100) / fps)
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
  const background = normalizeBackground(settings.background)

  const clip = document.clips.find((candidate) => candidate.id === clipId)
  if (clip === undefined) {
    throw new Error('That animation clip no longer exists in this project.')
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
  const frameStep = settings.frameStep ?? DEFAULT_GIF_FRAME_STEP
  const sampleFrames = gifSampleFrames(clip, repeat, frameStep)
  const frameCount = sampleFrames.length

  const pixelsPerFrame = width * height
  const pixelFrames = frameCount * pixelsPerFrame

  const durationFrames = repeat ? clip.endFrame : clip.endFrame + 1
  const delaysCs = gifSampleDelays(sampleFrames, durationFrames)
  const totalDelayCs = delaysCs.reduce((sum, delay) => sum + delay, 0)

  return {
    clip,
    clipId: clip.id,
    repeat,
    width,
    height,
    background,
    frameStep,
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
