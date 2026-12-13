/**
 * Spherical sun-direction math (L03, design §L).
 *
 * The authored directional `direction` points from a surface toward the
 * light. +Y is up, +Z is front. With azimuth `a` and elevation `e` in
 * radians, unit XYZ = (sin(a)·cos(e), sin(e), cos(a)·cos(e)); degrees on
 * display. Azimuth wraps to [−180, 180); elevation clamps to ±90°. At the
 * poles the horizontal component vanishes, so the previous azimuth is
 * kept — dragging away from a pole never loses it. Zero or nonfinite
 * vectors/angles are rejected (null), never committed.
 *
 * Pure helpers only: the panel editor and the viewport overlay both
 * route drag/keyboard deltas through here and stage the resulting
 * direction patches through the P03 `LightGestureController`, so one
 * drag or key step is exactly one undo step.
 */

import type {
  ProjectPresentationPatch,
  Vec3,
} from '../editor/document'
import { DITHER_LIGHT_DIRECTION } from '../viewport/ditheredLighting'

export interface SunAngles {
  /** Degrees, wrapped to [−180, 180). 0° = front (+Z). */
  azimuthDegrees: number
  /** Degrees, clamped to [−90, 90]. */
  elevationDegrees: number
}

/** Drag sensitivity: degrees of angle per CSS pixel of pointer travel. */
export const SUN_DRAG_DEGREES_PER_PIXEL = 0.5
/** Arrow-key step in degrees. */
export const SUN_KEYBOARD_STEP_DEGREES = 1
/** Arrow-key step with Shift held, in degrees. */
export const SUN_KEYBOARD_LARGE_STEP_DEGREES = 10

const RAD_TO_DEG = 180 / Math.PI
const DEG_TO_RAD = Math.PI / 180
/** Horizontal magnitude (unit vector) below which the sun sits at a pole. */
const POLE_HORIZONTAL_EPSILON = 1e-9
/** Components smaller than this snap to exact zero (clean cardinal/pole axes). */
const SNAP_EPSILON = 1e-12

/** Wrap an azimuth in degrees to [−180, 180) (180° maps to −180°). */
export function wrapAzimuthDegrees(azimuthDegrees: number): number {
  if (!Number.isFinite(azimuthDegrees)) return azimuthDegrees
  const wrapped =
    ((((azimuthDegrees + 180) % 360) + 360) % 360) - 180
  return wrapped === 0 ? 0 : wrapped
}

/** Clamp an elevation in degrees to [−90, 90]. */
export function clampElevationDegrees(elevationDegrees: number): number {
  if (!Number.isFinite(elevationDegrees)) return elevationDegrees
  return Math.min(90, Math.max(-90, elevationDegrees))
}

/** True when `direction` is finite and nonzero (safe to commit). */
export function isValidSunDirection(direction: Vec3): boolean {
  return (
    Number.isFinite(direction.x) &&
    Number.isFinite(direction.y) &&
    Number.isFinite(direction.z) &&
    Math.hypot(direction.x, direction.y, direction.z) > 0
  )
}

/** Unit-length copy of `direction`, or null for zero/nonfinite input. */
export function normalizeSunDirection(direction: Vec3): Vec3 | null {
  if (!isValidSunDirection(direction)) return null
  const length = Math.hypot(direction.x, direction.y, direction.z)
  const snap = (value: number): number =>
    Math.abs(value) < SNAP_EPSILON ? 0 : value
  return {
    x: snap(direction.x / length),
    y: snap(direction.y / length),
    z: snap(direction.z / length),
  }
}

/**
 * Unit direction toward the sun for azimuth/elevation in degrees, or
 * null when either angle is nonfinite. Elevation clamps to ±90°.
 */
export function directionFromSunAngles(
  azimuthDegrees: number,
  elevationDegrees: number,
): Vec3 | null {
  if (!Number.isFinite(azimuthDegrees) || !Number.isFinite(elevationDegrees)) {
    return null
  }
  const azimuth = azimuthDegrees * DEG_TO_RAD
  const elevation = clampElevationDegrees(elevationDegrees) * DEG_TO_RAD
  const cosElevation = Math.cos(elevation)
  return normalizeSunDirection({
    x: Math.sin(azimuth) * cosElevation,
    y: Math.sin(elevation),
    z: Math.cos(azimuth) * cosElevation,
  })
}

/**
 * Azimuth/elevation of `direction` (any nonzero scale), or null for
 * zero/nonfinite input. Uses atan2(x, z) for azimuth and
 * asin(clamped y) for elevation; at a pole the azimuth is undefined, so
 * `previousAzimuthDegrees` is kept (wrapped), defaulting to 0°.
 */
export function sunAnglesFromDirection(
  direction: Vec3,
  previousAzimuthDegrees?: number,
): SunAngles | null {
  const unit = normalizeSunDirection(direction)
  if (unit === null) return null
  const clampedY = Math.min(1, Math.max(-1, unit.y))
  let elevationDegrees = Math.asin(clampedY) * RAD_TO_DEG
  if (elevationDegrees > 89.999999) elevationDegrees = 90
  else if (elevationDegrees < -89.999999) elevationDegrees = -90
  const horizontal = Math.hypot(unit.x, unit.z)
  const azimuthDegrees =
    horizontal < POLE_HORIZONTAL_EPSILON
      ? wrapAzimuthDegrees(
          previousAzimuthDegrees !== undefined &&
            Number.isFinite(previousAzimuthDegrees)
            ? previousAzimuthDegrees
            : 0,
        )
      : wrapAzimuthDegrees(Math.atan2(unit.x, unit.z) * RAD_TO_DEG)
  return { azimuthDegrees, elevationDegrees }
}

/**
 * Angles after a pointer drag: right increases azimuth, up increases
 * elevation, at {@link SUN_DRAG_DEGREES_PER_PIXEL} per CSS pixel.
 * Elevation clamps at the poles (azimuth preserved there).
 */
export function sunAnglesFromDrag(
  start: SunAngles,
  deltaXPixels: number,
  deltaYPixels: number,
): SunAngles {
  return {
    azimuthDegrees: wrapAzimuthDegrees(
      start.azimuthDegrees + deltaXPixels * SUN_DRAG_DEGREES_PER_PIXEL,
    ),
    elevationDegrees: clampElevationDegrees(
      start.elevationDegrees - deltaYPixels * SUN_DRAG_DEGREES_PER_PIXEL,
    ),
  }
}

/**
 * Angles after an arrow-key press: Left/Right adjust azimuth, Up/Down
 * adjust elevation, by 1° (10° with Shift). Returns null for any other
 * key — callers leave those events untouched.
 */
export function sunAnglesFromKey(
  current: SunAngles,
  key: string,
  shiftKey: boolean,
): SunAngles | null {
  const step = shiftKey
    ? SUN_KEYBOARD_LARGE_STEP_DEGREES
    : SUN_KEYBOARD_STEP_DEGREES
  switch (key) {
    case 'ArrowRight':
      return {
        azimuthDegrees: wrapAzimuthDegrees(current.azimuthDegrees + step),
        elevationDegrees: current.elevationDegrees,
      }
    case 'ArrowLeft':
      return {
        azimuthDegrees: wrapAzimuthDegrees(current.azimuthDegrees - step),
        elevationDegrees: current.elevationDegrees,
      }
    case 'ArrowUp':
      return {
        azimuthDegrees: current.azimuthDegrees,
        elevationDegrees: clampElevationDegrees(
          current.elevationDegrees + step,
        ),
      }
    case 'ArrowDown':
      return {
        azimuthDegrees: current.azimuthDegrees,
        elevationDegrees: clampElevationDegrees(
          current.elevationDegrees - step,
        ),
      }
    default:
      return null
  }
}

/** Legacy default sun direction (6,10,8), normalized to unit length. */
export const DEFAULT_SUN_DIRECTION: Vec3 = normalizeSunDirection({
  x: DITHER_LIGHT_DIRECTION[0],
  y: DITHER_LIGHT_DIRECTION[1],
  z: DITHER_LIGHT_DIRECTION[2],
}) as Vec3

/** Azimuth/elevation of the legacy default sun (≈36.9° / 45°). */
export const DEFAULT_SUN_ANGLES: SunAngles = sunAnglesFromDirection(
  DEFAULT_SUN_DIRECTION,
) as SunAngles

/* ------------------------------------------------------------------ */
/* Camera-relative direction space (L05, design §L + P02).            */
/*                                                                     */
/* The authored `direction` lives either in world space (absent      */
/* `directionSpace`, the legacy default) or in camera space          */
/* (`directionSpace: 'camera'`, v23). A world key uses the view      */
/* rotation in the shader; a camera key is used directly in view     */
/* space (+Z toward the viewer). Conversion happens ONLY on toggle,  */
/* with the active camera quaternion (translation and scale are      */
/* ignored, so pan/zoom never rotate the light); the converted       */
/* vector and the new space are stored in one atomic patch. Orbit    */
/* afterwards is a pure view-matrix change — no document writes —    */
/* and the shader branch makes the locked direction follow it.       */
/* Dragging (panel XYZ, SunControl angles) always edits the SAVED    */
/* basis vector; `patchProjectPresentation` inherits the current     */
/* space for direction-only patches, so no conversion is needed.     */
/* ------------------------------------------------------------------ */

/** Directional-light basis, as resolved from the presentation. */
export type SunDirectionSpace = 'world' | 'camera'

/** Camera world quaternion (camera-local → world), XYZW. */
export interface SunCameraQuaternion {
  x: number
  y: number
  z: number
  w: number
}

/** Unit copy of a camera quaternion, or null for zero/nonfinite input. */
export function normalizeSunCameraQuaternion(
  quaternion: SunCameraQuaternion,
): SunCameraQuaternion | null {
  const norm = Math.hypot(quaternion.x, quaternion.y, quaternion.z, quaternion.w)
  if (!Number.isFinite(norm) || norm <= 1e-8) return null
  return {
    x: quaternion.x / norm,
    y: quaternion.y / norm,
    z: quaternion.z / norm,
    w: quaternion.w / norm,
  }
}

/** Rotate `direction` by a (pre-normalized) quaternion via u = qvec × v. */
function rotateSunDirectionByNormalizedQuaternion(
  direction: Vec3,
  quaternion: SunCameraQuaternion,
): Vec3 {
  const ux = quaternion.y * direction.z - quaternion.z * direction.y
  const uy = quaternion.z * direction.x - quaternion.x * direction.z
  const uz = quaternion.x * direction.y - quaternion.y * direction.x
  // v' = v + 2·(w·u + qvec × u)
  const cx = quaternion.y * uz - quaternion.z * uy
  const cy = quaternion.z * ux - quaternion.x * uz
  const cz = quaternion.x * uy - quaternion.y * ux
  return {
    x: direction.x + 2 * (quaternion.w * ux + cx),
    y: direction.y + 2 * (quaternion.w * uy + cy),
    z: direction.z + 2 * (quaternion.w * uz + cz),
  }
}

/**
 * `direction` (unit) rotated by the camera quaternion, or null when
 * either input is invalid. `inverse` applies the conjugate first
 * (world → camera); otherwise the quaternion itself (camera → world).
 */
function convertSunDirection(
  direction: Vec3,
  cameraQuaternion: SunCameraQuaternion,
  inverse: boolean,
): Vec3 | null {
  const unit = normalizeSunDirection(direction)
  const quaternion = normalizeSunCameraQuaternion(cameraQuaternion)
  if (unit === null || quaternion === null) return null
  const applied = inverse
    ? {
        x: -quaternion.x,
        y: -quaternion.y,
        z: -quaternion.z,
        w: quaternion.w,
      }
    : quaternion
  return normalizeSunDirection(
    rotateSunDirectionByNormalizedQuaternion(unit, applied),
  )
}

/**
 * World-space direction → camera (view) space under the active camera
 * quaternion: the inverse camera rotation, ignoring translation and
 * scale. The result is the direction that, used directly in view
 * space, reproduces the world's first frame exactly.
 */
export function directionWorldToCamera(
  direction: Vec3,
  cameraQuaternion: SunCameraQuaternion,
): Vec3 | null {
  return convertSunDirection(direction, cameraQuaternion, true)
}

/**
 * Camera-space direction → world space under the active camera
 * quaternion: the camera rotation itself, ignoring translation and
 * scale. Used on unlock so the instant frame is preserved.
 */
export function directionCameraToWorld(
  direction: Vec3,
  cameraQuaternion: SunCameraQuaternion,
): Vec3 | null {
  return convertSunDirection(direction, cameraQuaternion, false)
}

/** Current authored sun (colour/intensity ride every toggle patch). */
export interface SunDirectionToggleInput {
  direction: Vec3
  color: readonly [number, number, number]
  intensity: number
}

/**
 * Atomic lock/unlock patch (L05): the converted vector AND the new
 * space in a single patch, so the saved basis can never disagree with
 * its coordinates. Converting with the toggle-time camera quaternion
 * preserves the resolved instant direction in both directions
 * (world → camera uses the inverse, camera → world the quaternion).
 * Returns null when the direction or quaternion is unusable — the
 * toggle then patches nothing rather than storing a jumped frame.
 * Unlocking writes `directionSpace: 'world'`, which canonicalizes to
 * the legacy absent field on storage.
 */
export function sunDirectionSpaceTogglePatch(
  current: SunDirectionToggleInput,
  currentSpace: SunDirectionSpace,
  cameraQuaternion: SunCameraQuaternion | null | undefined,
): ProjectPresentationPatch | null {
  if (cameraQuaternion === null || cameraQuaternion === undefined) return null
  const converted =
    currentSpace === 'camera'
      ? directionCameraToWorld(current.direction, cameraQuaternion)
      : directionWorldToCamera(current.direction, cameraQuaternion)
  if (converted === null) return null
  return {
    directional: {
      color: [...current.color] as [number, number, number],
      intensity: current.intensity,
      direction: converted,
    },
    directionSpace: currentSpace === 'camera' ? 'world' : 'camera',
  }
}

/**
 * Reset patch (L05): clears the authored vector AND the lock together.
 * `directional: null` alone already clears the space in
 * `patchProjectPresentation`; naming both keeps the contract explicit
 * at every call site.
 */
export const SUN_DIRECTION_RESET_PATCH: ProjectPresentationPatch = {
  directional: null,
  directionSpace: null,
}

/** Display format: one decimal place, `-0` shown as `0`. */
export function formatSunAngleDegrees(degrees: number): string {
  const rounded = Math.round(degrees * 10) / 10
  return `${rounded === 0 ? 0 : rounded}`
}
