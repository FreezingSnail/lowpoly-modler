/**
 * Session-only editor snap increments.
 *
 * The Snap toggle stays the master switch. These values are the increments it
 * applies to Move, Rotate, Resize, pivot drags, Shape corner drags and face
 * pulls. Changing them never touches the document or the undo history, and an
 * invalid entry leaves the previous valid increment in place.
 */

export interface SnapSettings {
  /** Translation and shape-drag distance in metres. */
  readonly distance: number
  /** Rotation increment in degrees. */
  readonly angleDegrees: number
  /** Scale-multiplier increment, `0.1` meaning ten percent. */
  readonly scale: number
}

export type SnapSettingKey = keyof SnapSettings

export const DEFAULT_SNAP_SETTINGS: Readonly<SnapSettings> = Object.freeze({
  distance: 0.25,
  angleDegrees: 15,
  scale: 0.1,
})

/** A usable increment is positive and finite. Zero, NaN and Infinity fail. */
export function isValidSnapIncrement(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** Fresh copy so React state never shares the frozen defaults. */
export function defaultSnapSettings(): SnapSettings {
  return { ...DEFAULT_SNAP_SETTINGS }
}

/**
 * Replace one increment, retaining the previous settings for an invalid
 * value. Returning the same object lets React skip a needless render.
 */
export function updateSnapSetting(
  settings: SnapSettings,
  key: SnapSettingKey,
  value: number,
): SnapSettings {
  if (!isValidSnapIncrement(value)) {
    return settings
  }
  if (settings[key] === value) {
    return settings
  }
  return { ...settings, [key]: value }
}

/** Transform tool whose snap step the rail shows (X4 trial). */
export type SnapTool = 'move' | 'rotate' | 'resize'

/**
 * Single derivation shared by the rail display and the App suggestion
 * handler (repair MOD-1): in Animate the animate tool wins, otherwise the
 * model transform tool. `editorMode` is passed as a plain string so this
 * viewport-layer module does not depend on UI workspace state.
 */
export function resolveActiveSnapTool(
  editorMode: string,
  animateTool: SnapTool | null | undefined,
  transformTool: SnapTool | null | undefined,
): SnapTool {
  if (editorMode === 'animate') return animateTool ?? 'move'
  return transformTool ?? 'move'
}

export interface SnapBounds {
  readonly min: { readonly x: number; readonly y: number; readonly z: number }
  readonly max: { readonly x: number; readonly y: number; readonly z: number }
}

export interface ToolSnapStep {
  readonly key: SnapSettingKey
  /** Active-tool increment, or null while Snap is Off. */
  readonly value: number | null
  readonly label: string
}

/** Tool-specific step for the rail. Off is explicit, never a hidden default. */
export function toolSnapStep(
  enabled: boolean,
  settings: SnapSettings,
  tool: SnapTool,
): ToolSnapStep {
  const key: SnapSettingKey =
    tool === 'rotate' ? 'angleDegrees' : tool === 'resize' ? 'scale' : 'distance'
  const value = snapIncrement(enabled, settings[key])
  const label =
    value === null
      ? 'Snap Off'
      : key === 'distance'
        ? `${value} m`
        : key === 'angleDegrees'
          ? `${value}°`
          : `${value * 100}%`
  return { key, value, label }
}

/**
 * Union extents across every visible target bound (multiple selection =
 * union, not per-part averaging). Non-finite bounds are ignored; a target
 * with no positive extent on any axis yields null.
 */
export function unionSnapExtents(
  bounds: ReadonlyArray<SnapBounds | null | undefined>,
): { x: number; y: number; z: number } | null {
  let minX = Infinity, minY = Infinity, minZ = Infinity
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
  let seen = false
  for (const b of bounds) {
    if (!b) continue
    const v = [b.min.x, b.min.y, b.min.z, b.max.x, b.max.y, b.max.z]
    if (!v.every(Number.isFinite)) continue
    if (b.max.x < b.min.x || b.max.y < b.min.y || b.max.z < b.min.z) continue
    seen = true
    minX = Math.min(minX, b.min.x); minY = Math.min(minY, b.min.y); minZ = Math.min(minZ, b.min.z)
    maxX = Math.max(maxX, b.max.x); maxY = Math.max(maxY, b.max.y); maxZ = Math.max(maxZ, b.max.z)
  }
  if (!seen) return null
  const extents = { x: maxX - minX, y: maxY - minY, z: maxZ - minZ }
  return extents.x > 0 || extents.y > 0 || extents.z > 0 ? extents : null
}

function clampStep(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * Reversible precision step derived from visible target bounds, on explicit
 * request only: ~1% of the smallest positive union extent for Move, clamped
 * to [0.1 mm, 1 m]; Resize suggests a flat 1% multiplier step (independent
 * of target size). Rotate: raw arc degrees = 0.01·smallest/radius·(180/π)
 * with radius = max(largest/2, smallest), so the raw value is at most
 * 0.01·(180/π) ≈ 0.573° and the [0.5°, 15°] clamp's effective range is
 * [0.5°, 0.573°] (the 15° ceiling is unreachable under this formula).
 * Returns null for empty/zero/NaN bounds; never throws.
 */
export function suggestPrecisionStep(
  tool: SnapTool,
  bounds: ReadonlyArray<SnapBounds | null | undefined>,
): number | null {
  const extents = unionSnapExtents(bounds)
  if (extents === null) return null
  const positive = [extents.x, extents.y, extents.z].filter((v) => v > 0)
  const smallest = Math.min(...positive)
  const largest = Math.max(...positive)
  if (!Number.isFinite(smallest) || smallest <= 0) return null
  if (tool === 'move') return clampStep(smallest * 0.01, 0.0001, 1)
  if (tool === 'resize') return clampStep(0.01, 0.0001, 0.25)
  const radius = Math.max(largest / 2, smallest)
  const degrees = ((smallest * 0.01) / radius) * (180 / Math.PI)
  return clampStep(degrees, 0.5, 15)
}

/**
 * Apply a suggestion to exactly one per-tool increment (session settings
 * only: no document edit, no undo entry). Invalid suggestions return the
 * same settings object. The Snap on/off switch is untouched — suggesting a
 * step while Off stores the value but leaves snapping Off until the user
 * enables it.
 */
export function applySuggestedPrecisionStep(
  settings: SnapSettings,
  tool: SnapTool,
  bounds: ReadonlyArray<SnapBounds | null | undefined>,
): SnapSettings {
  const step = suggestPrecisionStep(tool, bounds)
  if (step === null || !isValidSnapIncrement(step)) return settings
  const key: SnapSettingKey =
    tool === 'rotate' ? 'angleDegrees' : tool === 'resize' ? 'scale' : 'distance'
  return updateSnapSetting(settings, key, step)
}

/** Increment to hand to a gesture, or null when snapping is off. */
export function snapIncrement(
  enabled: boolean,
  value: number,
): number | null {
  return enabled && isValidSnapIncrement(value) ? value : null
}

/** Handle-ready steps for Move, Rotate and Resize gestures. */
export interface GestureSnapSteps {
  translation: number | null
  /** Radians, matching Three.js TransformControls. */
  rotation: number | null
  scale: number | null
}

/**
 * Snapshot captured at drag start (X4): later field edits create new
 * settings objects, so this frozen copy keeps the in-flight gesture on the
 * increment it started with.
 */
export function captureGestureSnapSteps(
  enabled: boolean,
  settings: SnapSettings,
): GestureSnapSteps {
  return Object.freeze(gestureSnapSteps(enabled, settings))
}

export function gestureSnapSteps(
  enabled: boolean,
  settings: SnapSettings,
): GestureSnapSteps {
  const translation = snapIncrement(enabled, settings.distance)
  const scale = snapIncrement(enabled, settings.scale)
  return {
    translation,
    rotation:
      translation === null
        ? null
        : (settings.angleDegrees * Math.PI) / 180,
    scale,
  }
}
