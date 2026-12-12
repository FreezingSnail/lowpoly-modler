/**
 * Pure helpers for the animated-GIF export dialog.
 *
 * Everything here is independent of React and WebGL so summary text, the
 * settings key, color conversion, request supersession and error wording
 * stay testable in the node test environment, mirroring the turntable
 * dialog model.
 */

import type { GifBackground, GifExportPlan } from '../export/gifPlan'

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

/** Stable key for the current form, used to reject stale encodings. */
export function gifSettingsKey(input: {
  clipId: string
  size: number
  background: GifBackground
  repeat: boolean
  frameStep: number
}): string {
  const background =
    input.background.kind === 'transparent'
      ? 'transparent'
      : `solid:${input.background.color.join(',')}`
  return [
    input.clipId,
    input.size,
    background,
    input.repeat ? 'repeat' : 'once',
    input.frameStep,
  ].join('|')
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
