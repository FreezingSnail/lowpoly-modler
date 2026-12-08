/**
 * Pure helpers for the sprite-sheet export dialog.
 *
 * The dialog renders frames with the export-only renderer and composes them
 * with the shared planner. Everything here is independent of React and WebGL
 * so the empty-state reasons, validation text, request supersession and frame
 * labels stay testable in the node test environment.
 */

import type { ProjectDocument } from '../editor/document'
import {
  shotAngleDegrees,
  spriteSheetLayout,
  type SpriteSheetLayout,
  type TurntableSettingsInput,
} from '../export/turntableLayout'

/** Preset shot counts offered beside the custom count field. */
export const TURNTABLE_SHOT_PRESETS = [4, 8, 16] as const

export type TurntableShotPreset = (typeof TURNTABLE_SHOT_PRESETS)[number]

export function isTurntableShotPreset(value: number): boolean {
  return (TURNTABLE_SHOT_PRESETS as readonly number[]).includes(value)
}

/** Planned sheet, or the planner's validation message. */
export type TurntableFormPlan =
  | { readonly layout: SpriteSheetLayout }
  | { readonly error: string }

/** Validate one dialog form through the shared planner. */
export function planTurntableForm(
  input: TurntableSettingsInput,
): TurntableFormPlan {
  try {
    return { layout: spriteSheetLayout(input) }
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? error.message
          : 'Invalid sprite-sheet settings.',
    }
  }
}

/** Human-readable dimensions and grid for a valid sheet. */
export function turntableSheetSummary(layout: SpriteSheetLayout): string {
  const rowLabel = layout.rows === 1 ? '1 row' : `${layout.rows} rows`
  return `${layout.width} × ${layout.height} px · ${layout.shotCount} frames · ${layout.columns} columns · ${rowLabel}`
}

/**
 * Why the current document cannot produce a sheet, or null when it can.
 * Hidden-only and genuinely empty projects get different recovery steps.
 */
export function turntableEmptyReason(
  document: Pick<ProjectDocument, 'parts'>,
  hiddenPartIds: ReadonlySet<string>,
): string | null {
  if (document.parts.length === 0) {
    return 'This project has no parts. Add a part before exporting a sprite sheet.'
  }
  if (document.parts.every((part) => hiddenPartIds.has(part.id))) {
    return 'All parts are hidden. Show at least one part, then export again.'
  }
  return null
}

/** A stable key for the current form, used to reject stale previews. */
export function turntableSettingsKey(input: TurntableSettingsInput): string {
  return [
    input.shotCount,
    input.cellWidth,
    input.cellHeight,
    input.columns,
    input.gap,
    input.startAngleDegrees,
  ].join('|')
}

/** Clamp a scrubber index into a frame count, tolerating invalid input. */
export function clampTurntableFrame(index: number, shotCount: number): number {
  if (!Number.isFinite(index) || shotCount < 1) {
    return 0
  }
  return Math.min(Math.max(0, Math.trunc(index)), shotCount - 1)
}

/** Advance one looping playback step. */
export function nextTurntableFrame(frame: number, shotCount: number): number {
  if (shotCount < 1) {
    return 0
  }
  return (clampTurntableFrame(frame, shotCount) + 1) % shotCount
}

/** One decimal place is enough for degree inputs and frame labels. */
export function formatTurntableAngle(degrees: number): string {
  const rounded = Math.round(degrees * 10) / 10
  return Number.isInteger(rounded)
    ? `${rounded}°`
    : `${rounded.toFixed(1)}°`
}

/** Selected-frame label relative to the dialog's start angle. */
export function turntableFrameLabel(
  shotCount: number,
  startAngleDegrees: number,
  frameIndex: number,
): string {
  if (shotCount < 1) {
    return 'No frames'
  }
  const index = clampTurntableFrame(frameIndex, shotCount)
  const angle = shotAngleDegrees(
    { shotCount, startAngleDegrees },
    index,
  )
  return `Frame ${index + 1} of ${shotCount} · ${formatTurntableAngle(angle)} from view`
}

/**
 * Convert a renderer failure to dialog copy. Aborts are intentionally silent:
 * a newer settings change owns the preview now.
 */
export function describeTurntableCaptureError(error: unknown): string | null {
  if (error instanceof Error && error.name === 'AbortError') {
    return null
  }
  const message =
    error instanceof Error ? error.message : 'Could not render the preview.'
  if (message.includes('without visible parts')) {
    return 'This project has no visible parts to render. Show a part, then retry.'
  }
  return message
}

/**
 * Monotonic request gate for preview captures. Only the newest request may
 * publish frames; aborting in-flight work is the caller's responsibility.
 */
export class LatestTurntableRequest {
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
