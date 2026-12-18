/**
 * Pure helpers for the animated-GIF export dialog.
 *
 * Everything here is independent of React and WebGL so summary text, the
 * settings key, color conversion, request supersession and error wording
 * stay testable in the node test environment, mirroring the turntable
 * dialog model.
 */

import type { NamedCameraRecord } from '../editor/document'
import {
  DEFAULT_GIF_EXPORT_SIZE,
  GIF_EXPORT_PRESETS,
  type GifBackground,
  type GifExportPlan,
} from '../export/gifPlan'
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
  | { readonly kind: 'camera'; readonly cameraId: string }

/** Select value for one source choice (`viewport`, `fit`, `camera:<id>`). */
export function gifSourceValue(choice: GifSourceChoice): string {
  return choice.kind === 'camera' ? `camera:${choice.cameraId}` : choice.kind
}

/** Parse a source select value; unknown values return null. */
export function parseGifSourceValue(value: string): GifSourceChoice | null {
  if (value === 'viewport') return { kind: 'viewport' }
  if (value === 'fit') return { kind: 'fit' }
  if (value.startsWith('camera:') && value.length > 'camera:'.length) {
    return { kind: 'camera', cameraId: value.slice('camera:'.length) }
  }
  return null
}

/** Default selection: the frozen current view when available, else Fit. */
export function initialGifSourceValue(viewportAvailable: boolean): string {
  return viewportAvailable ? 'viewport' : 'fit'
}

export interface GifSourceOption {
  readonly value: string
  readonly label: string
  readonly available: boolean
  /** Explanation shown when the choice cannot be used. */
  readonly reason?: string
}

/** Ordered selector options: current view, saved cameras, legacy Fit. */
export function gifSourceOptions(input: {
  readonly cameras: readonly NamedCameraRecord[]
  readonly viewportAvailable: boolean
}): GifSourceOption[] {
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
  return {
    source: { kind: 'camera', cameraId: camera.id },
    identity: `camera:${camera.id}`,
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
  /** Selected shot source; omitted keeps the legacy fit-era key. */
  source?: ShotSource | string
}): string {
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
  if (input.source !== undefined) {
    parts.push(`source:${gifSourceIdentity(input.source)}`)
  }
  return parts.join('|')
}

/** Estimated duration text, e.g. `1.00 s (24 frames at 24 fps)`. */
export function gifDurationText(plan: GifExportPlan): string {
  const frameLabel = plan.frameCount === 1 ? '1 frame' : `${plan.frameCount} frames`
  return `${plan.durationSeconds.toFixed(2)} s (${frameLabel} at 24 fps)`
}

/** Human-readable dimensions and timing for a valid plan. */
export function gifPlanSummary(plan: GifExportPlan): string {
  const repeatText = plan.repeat ? 'loops' : 'plays once'
  const stepText =
    plan.frameStep > 1 ? ` · every ${plan.frameStep}th frame` : ''
  return `${plan.width} × ${plan.height} px · ${plan.frameCount} frames · ${gifDurationText(plan)} · ${repeatText}${stepText}`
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
