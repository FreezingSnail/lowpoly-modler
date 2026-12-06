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
