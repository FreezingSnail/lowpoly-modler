/**
 * Lighting control values + presentation patches (M11).
 *
 * Pure helpers behind the App lighting controls: resolves the authored
 * presentation lighting (or the legacy rig defaults when untouched) into
 * editable values, and builds `patchProjectPresentation` patches for
 * direction/brightness/points/glow edits. Patch omission preserves,
 * explicit null clears back to the legacy default.
 */

import {
  MAX_POINT_LIGHTS,
  type AmbientPresentationLight,
  type DirectionalPresentationLight,
  type PointLightRecord,
  type ProjectPresentation,
  type ProjectPresentationPatch,
  type Vec3,
} from '../editor/document'
import { DITHER_LIGHT_DIRECTION } from '../viewport/ditheredLighting'

export interface DirectionalControlValues {
  color: readonly [number, number, number]
  intensity: number
  direction: Vec3
  /** False when no authored directional record exists (legacy rig defaults). */
  customized: boolean
}

export interface AmbientControlValues {
  color: readonly [number, number, number]
  intensity: number
  customized: boolean
}

export interface LightingControlValues {
  directional: DirectionalControlValues
  ambient: AmbientControlValues
  pointLights: readonly PointLightRecord[]
  glow: boolean
}

/** Editable lighting values: authored records, else legacy rig defaults. */
export function resolveLightingControlValues(
  presentation: ProjectPresentation | undefined,
): LightingControlValues {
  const directional = presentation?.directional
  const ambient = presentation?.ambient
  return {
    directional: {
      color: directional?.color ?? [255, 255, 255],
      intensity: directional?.intensity ?? 1,
      direction: directional
        ? { ...directional.direction }
        : {
            x: DITHER_LIGHT_DIRECTION[0],
            y: DITHER_LIGHT_DIRECTION[1],
            z: DITHER_LIGHT_DIRECTION[2],
          },
      customized: directional !== undefined,
    },
    ambient: {
      color: ambient?.color ?? [255, 255, 255],
      intensity: ambient?.intensity ?? 0,
      customized: ambient !== undefined,
    },
    pointLights: presentation?.pointLights ?? [],
    glow: presentation?.glow === true,
  }
}

/** Patch setting the directional light record. */
export function directionalLightPatch(
  values: Omit<DirectionalPresentationLight, 'color'> & {
    color: readonly [number, number, number]
  },
): ProjectPresentationPatch {
  return {
    directional: {
      color: [...values.color] as [number, number, number],
      intensity: values.intensity,
      direction: { ...values.direction },
    },
  }
}

/** Patch setting the ambient light record. */
export function ambientLightPatch(
  values: Omit<AmbientPresentationLight, 'color'> & {
    color: readonly [number, number, number]
  },
): ProjectPresentationPatch {
  return {
    ambient: {
      color: [...values.color] as [number, number, number],
      intensity: values.intensity,
    },
  }
}

/** Patch replacing the whole point-light set (bounded to MAX_POINT_LIGHTS). */
export function pointLightPatch(
  lights: readonly PointLightRecord[],
): ProjectPresentationPatch {
  return {
    pointLights: lights.slice(0, MAX_POINT_LIGHTS).map((light) => ({
      id: light.id,
      color: [...light.color] as [number, number, number],
      position: { ...light.position },
      intensity: light.intensity,
      range: light.range,
    })),
  }
}

/** First unused `point-N` light id (deterministic). */
export function nextPointLightId(
  lights: readonly { id: string }[],
): string {
  const used = new Set(lights.map((light) => light.id))
  let suffix = 1
  while (used.has(`point-${suffix}`)) suffix += 1
  return `point-${suffix}`
}

/** Glow toggle patch: on sets true, off clears back to legacy absent. */
export function toggleGlowPatch(
  currentlyEnabled = false,
): ProjectPresentationPatch {
  return currentlyEnabled ? { glow: null } : { glow: true }
}

/** `[r,g,b]` bytes → `#rrggbb` for color inputs. */
export function rgbToHex(color: readonly [number, number, number]): string {
  const byte = (value: number): string =>
    Math.round(Math.min(255, Math.max(0, value)))
      .toString(16)
      .padStart(2, '0')
  return `#${byte(color[0])}${byte(color[1])}${byte(color[2])}`
}

/* ------------------------------------------------------------------ */
/* Panel disclosure (P01): local open state + focus-return contract.   */
/* ------------------------------------------------------------------ */

/** Panel sections, in display order. */
export const LIGHTING_PANEL_SECTION_IDS = [
  'shading',
  'sun',
  'ambient',
  'points',
] as const

export type LightingPanelSectionId =
  (typeof LIGHTING_PANEL_SECTION_IDS)[number]

export interface LightingPanelDisclosureState {
  open: boolean
  /** True only for the transition that closes via Escape: caller returns
   *  focus to the disclosure toggle. Toggle clicks keep focus naturally. */
  returnFocus: boolean
}

export type LightingPanelDisclosureEvent = 'toggle' | 'open' | 'close' | 'escape'

/** Pure disclosure transition. Escape closes an open panel and requests
 *  focus return to the toggle; on a closed panel it is a no-op. */
export function nextLightingPanelDisclosure(
  state: LightingPanelDisclosureState,
  event: LightingPanelDisclosureEvent,
): LightingPanelDisclosureState {
  switch (event) {
    case 'toggle':
      return { open: !state.open, returnFocus: false }
    case 'open':
      return { open: true, returnFocus: false }
    case 'close':
      return { open: false, returnFocus: false }
    case 'escape':
      return state.open
        ? { open: false, returnFocus: true }
        : { open: false, returnFocus: false }
  }
}

/** Keyboard key that closes the lighting panel (and returns focus). */
export function isLightingPanelEscapeKey(key: string): boolean {
  return key === 'Escape'
}

/** True while another point light may be added (under MAX_POINT_LIGHTS). */
export function canAddPointLight(
  values: Pick<LightingControlValues, 'pointLights'>,
): boolean {
  return values.pointLights.length < MAX_POINT_LIGHTS
}

/**
 * Runtime guard for one point-light update (L02): position components must
 * be finite, range finite-positive, intensity finite-nonnegative and colour
 * integer bytes. Invalid changes never mutate the list.
 */
function isValidPointLightChanges(
  changes: Partial<Omit<PointLightRecord, 'id'>>,
): boolean {
  if (changes.position !== undefined) {
    const { x, y, z } = changes.position
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      return false
    }
  }
  if (
    changes.range !== undefined &&
    (!Number.isFinite(changes.range) || changes.range <= 0)
  ) {
    return false
  }
  if (
    changes.intensity !== undefined &&
    (!Number.isFinite(changes.intensity) || changes.intensity < 0)
  ) {
    return false
  }
  if (changes.color !== undefined) {
    const color = changes.color as readonly unknown[]
    if (
      color.length !== 3 ||
      color.some(
        (channel) =>
          typeof channel !== 'number' ||
          !Number.isSafeInteger(channel) ||
          channel < 0 ||
          channel > 255,
      )
    ) {
      return false
    }
  }
  return true
}

/** Patch updating one point light by stable id; others untouched. Invalid
 *  changes (NaN/infinity position or intensity, nonpositive range, bad
 *  colour) produce an unchanged-list patch without mutation. */
export function updatePointLightPatch(
  lights: readonly PointLightRecord[],
  id: string,
  changes: Partial<Omit<PointLightRecord, 'id'>>,
): ProjectPresentationPatch {
  if (!isValidPointLightChanges(changes)) return pointLightPatch(lights)
  return pointLightPatch(
    lights.map((entry) => (entry.id === id ? { ...entry, ...changes } : entry)),
  )
}

/** Patch updating one position axis of one point light by stable id. The
 *  sibling position components come from the latest list entry; unknown ids
 *  and nonfinite values leave the list unchanged. */
export function updatePointLightPositionPatch(
  lights: readonly PointLightRecord[],
  id: string,
  axis: 'x' | 'y' | 'z',
  value: number,
): ProjectPresentationPatch {
  const entry = lights.find((light) => light.id === id)
  if (entry === undefined || !Number.isFinite(value)) {
    return pointLightPatch(lights)
  }
  return updatePointLightPatch(lights, id, {
    position: { ...entry.position, [axis]: value },
  })
}

/** Patch removing one point light by stable id. */
export function removePointLightPatch(
  lights: readonly PointLightRecord[],
  id: string,
): ProjectPresentationPatch {
  return pointLightPatch(lights.filter((entry) => entry.id !== id))
}

/* ------------------------------------------------------------------ */
/* New-point placement near the current view (L02). A new point sits at */
/* the active view target plus a camera-local offset (0.35,0.5,0.5)×r  */
/* rotated into world space, where r is the finite positive visible   */
/* bounding-sphere radius; initial range is 2r. Absent/empty/invalid  */
/* context falls back deterministically to (2,2,2) with range 6.      */
/* ------------------------------------------------------------------ */

/** Camera context needed to place a new point light near the view. */
export interface PointLightPlacementContext {
  /** Active view target in world space. */
  target: Vec3
  /** Camera-local → world quaternion (XYZW); omitted means identity. */
  cameraQuaternion?: { x: number; y: number; z: number; w: number }
  /** Finite positive visible bounding-sphere radius; null = unavailable. */
  boundsRadius?: number | null
}

export interface PointLightPlacement {
  position: Vec3
  range: number
}

/** Deterministic empty-scene fallback (the legacy add defaults). */
export const FALLBACK_POINT_LIGHT_PLACEMENT: PointLightPlacement = {
  position: { x: 2, y: 2, z: 2 },
  range: 6,
}

/** Camera-local placement offset, scaled by the bounds radius r (L). */
export const POINT_LIGHT_PLACEMENT_OFFSET: Vec3 = { x: 0.35, y: 0.5, z: 0.5 }

function fallbackPlacement(): PointLightPlacement {
  return {
    position: { ...FALLBACK_POINT_LIGHT_PLACEMENT.position },
    range: FALLBACK_POINT_LIGHT_PLACEMENT.range,
  }
}

/** Rotate `v` by a (pre-normalized) quaternion via u = qvec × v. */
function rotateVec3ByQuaternion(
  v: Vec3,
  q: { x: number; y: number; z: number; w: number },
): Vec3 {
  const ux = q.y * v.z - q.z * v.y
  const uy = q.z * v.x - q.x * v.z
  const uz = q.x * v.y - q.y * v.x
  // v' = v + 2·(w·u + qvec × u)
  const cx = q.y * uz - q.z * uy
  const cy = q.z * ux - q.x * uz
  const cz = q.x * uy - q.y * ux
  return {
    x: v.x + 2 * (q.w * ux + cx),
    y: v.y + 2 * (q.w * uy + cy),
    z: v.z + 2 * (q.w * uz + cz),
  }
}

/**
 * Placement for a newly added point light (L02). Valid context: finite
 * target, finite positive radius, and (when supplied) a finite nonzero
 * camera quaternion. Anything else yields the deterministic fallback.
 */
export function pointLightPlacementFromContext(
  context?: PointLightPlacementContext | null,
): PointLightPlacement {
  if (context === null || context === undefined) return fallbackPlacement()
  const { target, boundsRadius } = context
  if (
    !Number.isFinite(target.x) ||
    !Number.isFinite(target.y) ||
    !Number.isFinite(target.z)
  ) {
    return fallbackPlacement()
  }
  if (
    boundsRadius === null ||
    boundsRadius === undefined ||
    !Number.isFinite(boundsRadius) ||
    boundsRadius <= 0
  ) {
    return fallbackPlacement()
  }
  let quaternion = { x: 0, y: 0, z: 0, w: 1 }
  if (context.cameraQuaternion !== undefined) {
    const q = context.cameraQuaternion
    const norm = Math.hypot(q.x, q.y, q.z, q.w)
    if (!Number.isFinite(norm) || norm <= 1e-8) return fallbackPlacement()
    quaternion = { x: q.x / norm, y: q.y / norm, z: q.z / norm, w: q.w / norm }
  }
  const range = 2 * boundsRadius
  if (!Number.isFinite(range) || range <= 0) return fallbackPlacement()
  const offset = rotateVec3ByQuaternion(
    {
      x: POINT_LIGHT_PLACEMENT_OFFSET.x * boundsRadius,
      y: POINT_LIGHT_PLACEMENT_OFFSET.y * boundsRadius,
      z: POINT_LIGHT_PLACEMENT_OFFSET.z * boundsRadius,
    },
    quaternion,
  )
  const position = {
    x: target.x + offset.x,
    y: target.y + offset.y,
    z: target.z + offset.z,
  }
  if (
    !Number.isFinite(position.x) ||
    !Number.isFinite(position.y) ||
    !Number.isFinite(position.z)
  ) {
    return fallbackPlacement()
  }
  return { position, range }
}

/** Draft-key prefix owning one point light's local text drafts. The
 *  trailing dash keeps `point-1` from matching `point-10` keys. */
export function pointLightDraftKeyPrefix(id: string): string {
  return `point-${id}-`
}

/** Drafts with every key for point `id` removed. Used when a point is
 *  removed (and its id may later be reused) or before adding a point
 *  that will reuse an id, so stale text never leaks into a new light. */
export function withoutPointLightDrafts(
  drafts: Readonly<Record<string, string>>,
  id: string,
): Record<string, string> {
  const prefix = pointLightDraftKeyPrefix(id)
  const next: Record<string, string> = {}
  for (const [key, value] of Object.entries(drafts)) {
    if (!key.startsWith(prefix)) next[key] = value
  }
  return next
}

/** Patch appending a new point light near the current view (L02): the
 *  placement comes from `pointLightPlacementFromContext` (deterministic
 *  (2,2,2)/range-6 fallback without usable camera context). No-op patch
 *  (full list) when already at MAX_POINT_LIGHTS. */
export function addPointLightPatch(
  values: Pick<LightingControlValues, 'pointLights'>,
  placementContext?: PointLightPlacementContext | null,
): ProjectPresentationPatch {
  if (!canAddPointLight(values)) return pointLightPatch(values.pointLights)
  const placement = pointLightPlacementFromContext(placementContext)
  return pointLightPatch([
    ...values.pointLights,
    {
      id: nextPointLightId(values.pointLights),
      color: [255, 180, 90],
      position: { ...placement.position },
      intensity: 2,
      range: placement.range,
    },
  ])
}

/** `#rrggbb` → `[r,g,b]` bytes, or null when malformed. */
export function hexToRgb(
  hex: string,
): readonly [number, number, number] | null {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return null
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ]
}
