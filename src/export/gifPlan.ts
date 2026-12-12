/**
 * Pure planner for animated-GIF clip export.
 *
 * The planner freezes every decision that does not need pixels: which clip is
 * eligible, which authored integer frames are sampled at `ANIMATION_FPS`, the
 * GIF centisecond delay schedule, repeat metadata, the download filename and
 * hard resource limits. The capture renderer and the encoder consume only a
 * validated plan, so missing/invalid clips, empty or all-hidden scenes,
 * invalid settings and oversized requests fail before any renderer resource
 * is allocated.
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

/**
 * Hard limits, refused before allocation rather than silently truncated.
 * 360 frames is 15 s at 24 fps; the pixel-frame budget caps total captured
 * RGBA at ~64 MiB (16M pixels * 4 bytes) regardless of aspect of effort.
 */
export const MAX_GIF_FRAMES = 360
export const MAX_GIF_PIXELS_PER_FRAME = 1024 * 1024
export const MAX_GIF_PIXEL_FRAMES = 16_000_000

/** Output background: binary GIF transparency, or one solid color. */
export type GifBackground =
  | { readonly kind: 'transparent' }
  | { readonly kind: 'solid'; readonly color: readonly [number, number, number] }

export type GifBackgroundInput =
  | { readonly kind: 'transparent' }
  | { readonly kind: 'solid'; readonly color: readonly [number, number, number] }

/** Caller settings; omitted fields use the documented defaults. */
export interface GifExportSettingsInput {
  readonly size?: number
  readonly background?: GifBackgroundInput
  readonly repeat?: boolean
}

/** A fully validated export ready for capture. */
export interface GifExportPlan {
  readonly clip: AnimationClip
  readonly clipId: string
  readonly repeat: boolean
  readonly width: number
  readonly height: number
  readonly background: GifBackground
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
  /** Upper bound of captured RGBA bytes (frameCount * width * height * 4). */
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

function normalizeSize(size: number | undefined): GifExportSize {
  const value = size ?? DEFAULT_GIF_EXPORT_SIZE
  if (!(GIF_EXPORT_SIZES as readonly number[]).includes(value)) {
    throw new Error(
      `GIF size must be one of ${GIF_EXPORT_SIZES.join(', ')} px; received ${value}.`,
    )
  }
  return value as GifExportSize
}

/** Sampled authored frames for one clip under the repeat setting. */
export function gifSampleFrames(clip: AnimationClip, repeat: boolean): number[] {
  if (!Number.isSafeInteger(clip.endFrame) || clip.endFrame < 1) {
    throw new Error(
      `Animation clip "${clip.name}" has an invalid end frame ${clip.endFrame}.`,
    )
  }
  const last = repeat ? clip.endFrame - 1 : clip.endFrame
  const frames: number[] = []
  for (let frame = 0; frame <= last; frame += 1) {
    frames.push(frame)
  }
  return frames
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
 * fail resolution), empty or all-hidden visible scenes, invalid settings,
 * and requests over the hard frame/pixel limits. An empty-track clip is
 * eligible and exports as a static animation.
 */
export function planGifExport(
  document: ProjectDocument,
  clipId: string,
  settings: GifExportSettingsInput = {},
  hiddenPartIds: ReadonlySet<string> = new Set<string>(),
): GifExportPlan {
  const size = normalizeSize(settings.size)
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
  const sampleFrames = gifSampleFrames(clip, repeat)
  const frameCount = sampleFrames.length
  if (frameCount > MAX_GIF_FRAMES) {
    throw new Error(
      `This clip needs ${frameCount} frames, over the ${MAX_GIF_FRAMES}-frame GIF limit. Shorten the clip to export it.`,
    )
  }

  const pixelsPerFrame = size * size
  if (pixelsPerFrame > MAX_GIF_PIXELS_PER_FRAME) {
    throw new Error(
      `A ${size} x ${size} GIF exceeds the ${MAX_GIF_PIXELS_PER_FRAME}-pixel per-frame limit.`,
    )
  }
  const pixelFrames = frameCount * pixelsPerFrame
  if (pixelFrames > MAX_GIF_PIXEL_FRAMES) {
    throw new Error(
      `This ${size} x ${size} x ${frameCount}-frame GIF needs ${pixelFrames.toLocaleString()} pixel-frames, over the ${MAX_GIF_PIXEL_FRAMES.toLocaleString()} limit. Reduce the size or shorten the clip.`,
    )
  }

  const delaysCs = gifDelaySchedule(frameCount)
  const totalDelayCs = delaysCs.reduce((sum, delay) => sum + delay, 0)

  return {
    clip,
    clipId: clip.id,
    repeat,
    width: size,
    height: size,
    background,
    sampleFrames,
    delaysCs,
    frameCount,
    durationSeconds: frameCount / ANIMATION_FPS,
    totalDelayCs,
    filename: gifExportFileName(document.name, clip.name),
    pixelFrames,
    estimatedRgbaBytes: pixelFrames * 4,
  }
}
