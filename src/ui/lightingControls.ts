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
  cloneCinematicToneRecord,
  cloneLocalFogVolumesConfig,
  cloneContactAORecord,
  cloneSeededParticlesConfig,
  type AmbientPresentationLight,
  type CinematicToneRecord,
  type ContactAORecord,
  type DirectionalPresentationLight,
  type GrainRecord,
  type LocalFogVolumeRecord,
  type LocalFogVolumesConfig,
  type PointLightRecord,
  type ProjectDocument,
  type ProjectPresentation,
  type ProjectPresentationPatch,
  type SeededParticleEmitterRecord,
  type SeededParticlePresetKind,
  type SeededParticlesConfig,
  type Vec3,
} from '../editor/document'
import {
  BAKE_STATIC_ONLY,
  BAKE_STATIC_ONLY_ANIMATED,
  bakeVertexOcclusion,
  validateVertexOcclusionBake,
  vertexOcclusionVersionKey,
  type VertexOcclusionBake,
  type VertexOcclusionGeometry,
  type VertexOcclusionValidity,
} from '../viewport/contactAO'
import {
  DITHER_LIGHT_DIRECTION,
  GRAIN_CELL_PX_MAX,
  GRAIN_CELL_PX_MIN,
} from '../viewport/ditheredLighting'
import {
  directionFromSunAngles,
  normalizeSunDirection,
  type SunDirectionSpace,
} from './sunDirection'
import {
  MAX_LOCAL_LIGHT_SLOTS,
  MAX_TYPED_LIGHTS,
  nextTypedLightId,
  type TypedLightKind,
  type TypedLightRecord,
} from '../editor/typedLights'
import {
  DEFAULT_SEEDED_PARTICLE_EMITTER,
  SEEDED_PARTICLE_PRESETS,
} from '../viewport/seededParticles'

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
  'rig',
  'sun',
  'ambient',
  'points',
  'lamps',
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
/* When projection metadata is supplied the offset is uniformly       */
/* scaled so the lamp and its L04 gizmo stay inside the safe viewport */
/* NDC margin (z50); omitted projection metadata keeps the legacy     */
/* unscaled placement.                                                */
/* ------------------------------------------------------------------ */

/** Camera context needed to place a new point light near the view. */
export interface PointLightPlacementContext {
  /** Active view target in world space. */
  target: Vec3
  /** Camera-local → world quaternion (XYZW); omitted means identity. */
  cameraQuaternion?: { x: number; y: number; z: number; w: number }
  /** Finite positive visible bounding-sphere radius; null = unavailable. */
  boundsRadius?: number | null
  /** Active viewport width/height ratio; required with `projection`. */
  aspect?: number
  /** Active camera projection; omitted disables the frustum clamp. */
  projection?: 'perspective' | 'orthographic'
  /** Perspective vertical FOV in degrees; required for perspective. */
  fovDegrees?: number
  /** Orthographic frustum height (2× half-height); required for ortho. */
  orthoHeight?: number
  /** Perspective camera-to-target distance; required for perspective. */
  cameraDistance?: number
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

/**
 * Safe projected NDC half-extent for new lamps. Keeping the center within
 * ±0.32 leaves ≥34% of the viewport per side: enough for the selected
 * marker and the 0.85-size L04 TransformControls gizmo (~12.8% height
 * radius) while clearing the top-right sun overlay and bottom-right help
 * controls at the hero framing. The camera-local offset is always (+x,+y),
 * so unclamped lamps head toward that top-right overlay corner.
 */
export const POINT_LIGHT_SAFE_NDC = 0.32

/** Perspective fraction of camera distance the offset may close. */
const POINT_LIGHT_MAX_TOWARD_CAMERA = 0.8

/**
 * Uniform scale for the camera-local placement offset from optional
 * frustum metadata (z50). Returns 1 when projection metadata is omitted,
 * a scale in (0, 1] when it is valid, and null when supplied metadata is
 * invalid (caller falls back deterministically).
 */
function pointLightFrustumScale(
  context: PointLightPlacementContext,
  boundsRadius: number,
): number | null {
  const { projection, aspect } = context
  if (projection === undefined) return 1
  if (projection !== 'perspective' && projection !== 'orthographic') {
    return null
  }
  if (aspect === undefined || !Number.isFinite(aspect) || aspect <= 0) {
    return null
  }
  const limit = POINT_LIGHT_SAFE_NDC
  const x0 = POINT_LIGHT_PLACEMENT_OFFSET.x * boundsRadius
  const y0 = POINT_LIGHT_PLACEMENT_OFFSET.y * boundsRadius
  const z0 = POINT_LIGHT_PLACEMENT_OFFSET.z * boundsRadius
  let scale = 1
  if (projection === 'orthographic') {
    const { orthoHeight } = context
    if (
      orthoHeight === undefined ||
      !Number.isFinite(orthoHeight) ||
      orthoHeight <= 0
    ) {
      return null
    }
    const halfHeight = orthoHeight / 2
    if (Math.abs(x0) > 0) {
      scale = Math.min(
        scale,
        (limit * halfHeight * aspect) / Math.abs(x0),
      )
    }
    if (Math.abs(y0) > 0) {
      scale = Math.min(scale, (limit * halfHeight) / Math.abs(y0))
    }
  } else {
    const { fovDegrees, cameraDistance } = context
    if (
      fovDegrees === undefined ||
      !Number.isFinite(fovDegrees) ||
      fovDegrees <= 0 ||
      fovDegrees >= 180
    ) {
      return null
    }
    if (
      cameraDistance === undefined ||
      !Number.isFinite(cameraDistance) ||
      cameraDistance <= 0
    ) {
      return null
    }
    const tanHalf = Math.tan((fovDegrees * Math.PI) / 360)
    if (!Number.isFinite(tanHalf) || tanHalf <= 0) return null
    // NDC = s·axis / ((distance − s·z0)·tanHalf·scale) ≤ limit, solved
    // for s. Uniform s preserves the camera-local direction.
    const xK = limit * tanHalf * aspect
    const yK = limit * tanHalf
    const xDen = Math.abs(x0) + xK * z0
    const yDen = Math.abs(y0) + yK * z0
    if (xDen > 0) {
      scale = Math.min(scale, (xK * cameraDistance) / xDen)
    }
    if (yDen > 0) {
      scale = Math.min(scale, (yK * cameraDistance) / yDen)
    }
    if (z0 > 0) {
      scale = Math.min(
        scale,
        (POINT_LIGHT_MAX_TOWARD_CAMERA * cameraDistance) / z0,
      )
    }
  }
  if (!Number.isFinite(scale) || scale <= 0) return null
  return Math.min(1, scale)
}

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
 * Placement for a newly added point light (L02/z50). Valid context: finite
 * target, finite positive radius, (when supplied) a finite nonzero camera
 * quaternion, and (when supplied) valid projection metadata. The optional
 * frustum clamp scales the camera-local offset inside the safe viewport
 * margin; anything invalid yields the deterministic fallback.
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
  const scale = pointLightFrustumScale(context, boundsRadius)
  if (scale === null) return fallbackPlacement()
  const offset = rotateVec3ByQuaternion(
    {
      x: POINT_LIGHT_PLACEMENT_OFFSET.x * boundsRadius * scale,
      y: POINT_LIGHT_PLACEMENT_OFFSET.y * boundsRadius * scale,
      z: POINT_LIGHT_PLACEMENT_OFFSET.z * boundsRadius * scale,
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

/* ------------------------------------------------------------------ */
/* Shading looks + grain controls (P04, design P). The five looks are  */
/* value patches over `ditheredLighting` + the complete grain record:  */
/* Flat only disables (authored profile preserved on Off), Cel is hard */
/* bands (strength 0), and Legacy is a distinct reset that explicitly  */
/* enables lighting and clears grain. Custom is derived, never stored. */
/* ------------------------------------------------------------------ */

/** Editable shading preset ids (design P table), in display order. */
export const SHADING_LOOK_PRESET_IDS = [
  'flat',
  'retro',
  'balanced',
  'fine',
  'cel',
] as const

export type ShadingLookPresetId = (typeof SHADING_LOOK_PRESET_IDS)[number]

/** Derived shading look: a preset, the legacy path, or divergent Custom. */
export type ShadingLookId = ShadingLookPresetId | 'legacy' | 'custom'

/** The Balanced grain base (also the edit base for absent legacy grain). */
export const BALANCED_GRAIN: GrainRecord = { cellPx: 2, strength: 0.65, bands: 4 }

/** Complete grain record written by each non-Flat preset (Flat preserves). */
export const SHADING_LOOK_GRAIN: Readonly<
  Record<Exclude<ShadingLookPresetId, 'flat'>, GrainRecord>
> = {
  retro: { cellPx: 3, strength: 1, bands: 3 },
  balanced: { ...BALANCED_GRAIN },
  fine: { cellPx: 1.25, strength: 0.4, bands: 6 },
  cel: { cellPx: 2, strength: 0, bands: 4 },
}

/** Grain range bounds (P02 record): cellPx [1,6], strength [0,1], bands [2,16]. */
export const GRAIN_CELL_PX_RANGE = { min: GRAIN_CELL_PX_MIN, max: GRAIN_CELL_PX_MAX }
export const GRAIN_STRENGTH_PERCENT_RANGE = { min: 0, max: 100 }
export const GRAIN_BANDS_RANGE = { min: 2, max: 16 }

/** Current shading state a preset/edit patch is computed against. */
export interface ShadingControlState {
  enabled: boolean
  grain: GrainRecord | null | undefined
}

/** Value equality for complete grain records. */
export function grainRecordsEqual(
  a: GrainRecord | null | undefined,
  b: GrainRecord | null | undefined,
): boolean {
  if (a === null || a === undefined || b === null || b === undefined) {
    return (a === null || a === undefined) && (b === null || b === undefined)
  }
  return a.cellPx === b.cellPx && a.strength === b.strength && a.bands === b.bands
}

/**
 * Derive the displayed shading look from committed values. Disabled is
 * Flat whatever the preserved profile; enabled without a grain record
 * is Legacy; an exact preset record is that preset; anything else is
 * Custom (presets are value patches, so divergence shows Custom).
 */
export function resolveShadingLook(
  enabled: boolean,
  grain: GrainRecord | null | undefined,
): ShadingLookId {
  if (!enabled) return 'flat'
  if (grain === null || grain === undefined) return 'legacy'
  for (const id of ['retro', 'balanced', 'fine', 'cel'] as const) {
    if (grainRecordsEqual(grain, SHADING_LOOK_GRAIN[id])) return id
  }
  return 'custom'
}

/** Authored grain, or the Balanced base when editing a legacy profile. */
export function effectiveGrain(
  grain: GrainRecord | null | undefined,
): GrainRecord {
  return grain === null || grain === undefined
    ? { ...BALANCED_GRAIN }
    : { cellPx: grain.cellPx, strength: grain.strength, bands: grain.bands }
}

/**
 * Immediate atomic preset patch (no gesture): Flat writes only the
 * enabled flag (profile preserved); the others write enabled + the
 * full grain record. Returns null when the current state already is
 * that preset, so re-picking the same look records no history.
 */
export function shadingLookPatch(
  id: ShadingLookPresetId,
  current: ShadingControlState,
): ProjectPresentationPatch | null {
  if (id === 'flat') {
    return current.enabled ? { ditheredLighting: false } : null
  }
  const grain = SHADING_LOOK_GRAIN[id]
  if (current.enabled && grainRecordsEqual(current.grain, grain)) return null
  return { ditheredLighting: true, grain: { ...grain } }
}

/**
 * Distinct legacy reset (design P): explicitly enables lighting and
 * clears the grain record, back to the legacy shading path. Null when
 * already enabled-without-grain. Unrelated presentation fields are
 * never part of the patch, so authored sun/ambient/points survive.
 */
export function legacyShadingPatch(
  current: ShadingControlState,
): ProjectPresentationPatch | null {
  if (
    current.enabled &&
    (current.grain === null || current.grain === undefined)
  ) {
    return null
  }
  return { ditheredLighting: true, grain: null }
}

/** Finite grain cell size within the logical-px range [1, 6]. */
export function isValidGrainCellPx(value: number): boolean {
  return (
    Number.isFinite(value) &&
    value >= GRAIN_CELL_PX_RANGE.min &&
    value <= GRAIN_CELL_PX_RANGE.max
  )
}

/** Finite strength percentage within [0, 100] (the panel's display unit). */
export function isValidGrainStrengthPercent(value: number): boolean {
  return (
    Number.isFinite(value) &&
    value >= GRAIN_STRENGTH_PERCENT_RANGE.min &&
    value <= GRAIN_STRENGTH_PERCENT_RANGE.max
  )
}

/** Integer band count within [2, 16]. */
export function isValidGrainBands(value: number): boolean {
  return (
    Number.isSafeInteger(value) &&
    value >= GRAIN_BANDS_RANGE.min &&
    value <= GRAIN_BANDS_RANGE.max
  )
}

/** Unit strength [0,1] → display percent [0,100] (2dp, no float noise). */
export function grainStrengthToPercent(strength: number): number {
  return Math.round(strength * 100 * 100) / 100
}

/** Display percent → unit strength, or null outside [0, 100]. */
export function grainStrengthFromPercent(percent: number): number | null {
  return isValidGrainStrengthPercent(percent) ? percent / 100 : null
}

function isValidGrainRecord(grain: GrainRecord): boolean {
  return (
    isValidGrainCellPx(grain.cellPx) &&
    Number.isFinite(grain.strength) &&
    grain.strength >= 0 &&
    grain.strength <= 1 &&
    isValidGrainBands(grain.bands)
  )
}

/**
 * Grain edit patch from partial changes against the effective current
 * record (Balanced base when legacy grain is absent), enabling
 * lighting. Null for invalid values or a no-op edit, so invalid text,
 * unchanged endpoints and cancelled edits record no history. Number
 * fields and sliders share these builders, so their endpoints agree.
 */
export function grainPatch(
  current: ShadingControlState,
  changes: Partial<GrainRecord>,
): ProjectPresentationPatch | null {
  const next: GrainRecord = { ...effectiveGrain(current.grain), ...changes }
  if (!isValidGrainRecord(next)) return null
  if (current.enabled && grainRecordsEqual(next, current.grain)) return null
  return { ditheredLighting: true, grain: next }
}

/** Grain size edit (logical px, fractional allowed in [1, 6]). */
export function grainCellPxPatch(
  current: ShadingControlState,
  cellPx: number,
): ProjectPresentationPatch | null {
  return isValidGrainCellPx(cellPx) ? grainPatch(current, { cellPx }) : null
}

/** Grain strength edit from the percent display value ([0, 100]). */
export function grainStrengthPercentPatch(
  current: ShadingControlState,
  percent: number,
): ProjectPresentationPatch | null {
  const strength = grainStrengthFromPercent(percent)
  return strength === null ? null : grainPatch(current, { strength })
}

/** Grain band-count edit (integer in [2, 16]). */
export function grainBandsPatch(
  current: ShadingControlState,
  bands: number,
): ProjectPresentationPatch | null {
  return isValidGrainBands(bands) ? grainPatch(current, { bands }) : null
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

/* ------------------------------------------------------------------ */
/* Light rig presets (L06, design L table). A rig is a whole world-  */
/* space patch over the directional key, the direction space and the */
/* ambient light only: point lights, glow, background, camera and    */
/* the shading profile (grain/enabled) are never part of a rig patch, */
/* so the light Retro rig stays distinct from the shading Retro look.*/
/* Custom is derived from values (never persisted): any manual edit  */
/* to the key or ambient — or a camera lock — diverges from every    */
/* preset, while point/grain edits leave the selection untouched.    */
/* ------------------------------------------------------------------ */

/** Editable light-rig preset ids (design L table), in display order. */
export const LIGHT_RIG_PRESET_IDS = [
  'studio',
  'deep-space',
  'rim-light',
  'retro',
  'overcast',
] as const

export type LightRigPresetId = (typeof LIGHT_RIG_PRESET_IDS)[number]

/** Derived light rig: a preset, or divergent Custom. */
export type LightRigId = LightRigPresetId | 'custom'

export interface LightRigPreset {
  azimuthDegrees: number
  elevationDegrees: number
  directional: {
    color: readonly [number, number, number]
    intensity: number
    direction: Vec3
  }
  ambient: {
    color: readonly [number, number, number]
    intensity: number
  }
}

function lightRigPreset(
  azimuthDegrees: number,
  elevationDegrees: number,
  keyColor: readonly [number, number, number],
  keyIntensity: number,
  ambientColor: readonly [number, number, number],
  ambientIntensity: number,
): LightRigPreset {
  // The table angles are all finite and in range, so this never nulls.
  const direction = directionFromSunAngles(
    azimuthDegrees,
    elevationDegrees,
  ) as Vec3
  return {
    azimuthDegrees,
    elevationDegrees,
    directional: { color: [...keyColor] as [number, number, number], intensity: keyIntensity, direction },
    ambient: { color: [...ambientColor] as [number, number, number], intensity: ambientIntensity },
  }
}

/** The five concrete rigs (design L): azimuth/elevation, key and ambient. */
export const LIGHT_RIG_PRESETS: Readonly<Record<LightRigPresetId, LightRigPreset>> = {
  studio: lightRigPreset(35, 45, [255, 244, 230], 0.9, [218, 232, 255], 0.24),
  'deep-space': lightRigPreset(-65, 24, [228, 238, 255], 1.15, [119, 155, 204], 0.08),
  'rim-light': lightRigPreset(150, 20, [191, 232, 255], 1.25, [216, 223, 255], 0.14),
  retro: lightRigPreset(45, 55, [255, 224, 181], 1, [147, 134, 178], 0.16),
  overcast: lightRigPreset(0, 75, [232, 240, 255], 0.55, [232, 240, 255], 0.45),
}

/** Current light values a rig selection/reset is computed against. */
export interface LightRigControlState {
  directional: Pick<DirectionalControlValues, 'color' | 'intensity' | 'direction'>
  ambient: Pick<AmbientControlValues, 'color' | 'intensity'>
  /** Saved directional basis; omitted/null means world (legacy absent). */
  directionSpace?: SunDirectionSpace | null
}

/** State for the rig reset: full control values record authored presence. */
export interface LightRigResetState {
  directional: DirectionalControlValues
  ambient: AmbientControlValues
  directionSpace?: SunDirectionSpace | null
}

function lightRigColorEqual(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2]
}

/** Scale-invariant direction equality (unit vectors, 1e-6 per component). */
function lightRigDirectionEqual(a: Vec3, b: Vec3): boolean {
  const unitA = normalizeSunDirection(a)
  const unitB = normalizeSunDirection(b)
  if (unitA === null || unitB === null) return false
  return (
    Math.abs(unitA.x - unitB.x) <= 1e-6 &&
    Math.abs(unitA.y - unitB.y) <= 1e-6 &&
    Math.abs(unitA.z - unitB.z) <= 1e-6
  )
}

/**
 * Derive the displayed light rig from committed values. Presets live in
 * world space, so a camera-locked sun is always Custom; an exact preset
 * (colours/intensities exact, direction equal up to scale) is that
 * preset; anything else — including legacy untouched defaults — is
 * Custom. Point lights and shading values never affect the result.
 */
export function resolveLightRig(state: LightRigControlState): LightRigId {
  if (state.directionSpace === 'camera') return 'custom'
  for (const id of LIGHT_RIG_PRESET_IDS) {
    const preset = LIGHT_RIG_PRESETS[id]
    if (
      lightRigColorEqual(state.directional.color, preset.directional.color) &&
      state.directional.intensity === preset.directional.intensity &&
      lightRigDirectionEqual(state.directional.direction, preset.directional.direction) &&
      lightRigColorEqual(state.ambient.color, preset.ambient.color) &&
      state.ambient.intensity === preset.ambient.intensity
    ) {
      return id
    }
  }
  return 'custom'
}

/**
 * Immediate atomic rig patch (no gesture): exactly the directional key,
 * `directionSpace: 'world'` and the ambient record — one history entry
 * per selection through the single `onPatch` the panel issues. Fresh
 * objects on every call, so mutating a returned patch never corrupts
 * the preset table. Returns null when `current` already is that preset
 * (re-picking it records no history); omit `current` to always patch.
 */
export function lightRigPatch(
  id: LightRigPresetId,
  current?: LightRigControlState | null,
): ProjectPresentationPatch | null {
  if (current !== null && current !== undefined && resolveLightRig(current) === id) {
    return null
  }
  const preset = LIGHT_RIG_PRESETS[id]
  return {
    directional: {
      color: [...preset.directional.color] as [number, number, number],
      intensity: preset.directional.intensity,
      direction: { ...preset.directional.direction },
    },
    ambient: {
      color: [...preset.ambient.color] as [number, number, number],
      intensity: preset.ambient.intensity,
    },
    directionSpace: 'world',
  }
}

/**
 * Rig reset (design L): clears the authored sun, its space and the
 * ambient together — and nothing else — returning the legacy defaults
 * (authored ambient absent again, so the renderer's ambient floor
 * applies). Null when no authored directional/ambient and no camera
 * lock remain to clear, so an already-legacy rig records no history.
 */
export function lightRigResetPatch(
  current?: LightRigResetState | null,
): ProjectPresentationPatch | null {
  if (
    current !== null &&
    current !== undefined &&
    !current.directional.customized &&
    !current.ambient.customized &&
    current.directionSpace !== 'camera'
  ) {
    return null
  }
  return { directional: null, ambient: null, directionSpace: null }
}

/* ------------------------------------------------------------------ */
/* Typed cinematic lamps (R04, lowpoly-modler-5pss.3.4). Pure control */
/* builders behind the panel's Cinematic lamps section: they produce  */
/* the same patch shapes the DSL `patch-lamp`/`create-lamp` commands  */
/* consume through `src/editor/lampAuthoring.ts`, so a UI edit and a  */
/* scripting edit land identical records. Invalid changes build no    */
/* patch (null), mirroring the legacy point guards above.             */
/* ------------------------------------------------------------------ */

/** Named lamp patch presets (pinned equal to lampAuthoring's table). */
export const TYPED_LAMP_PRESET_IDS = [
  'searchlight',
  'lantern',
  'flood',
  'panel',
] as const

export type TypedLampPresetId = (typeof TYPED_LAMP_PRESET_IDS)[number]

/** One typed-lamp patch as emitted by the panel (preset or fields). */
export interface TypedLampControlPatch {
  preset?: string
  name?: string
  enabled?: boolean
  intensity?: number
  color?: readonly [number, number, number]
  range?: number
  innerAngleDegrees?: number
  outerAngleDegrees?: number
  width?: number
  height?: number
  shadowEnabled?: boolean
  shadowWeight?: number
  aimTargetNodeId?: string | null
  aimOffset?: Vec3 | null
}

/** Creation request emitted by the panel's add buttons. */
export interface TypedLampCreateInput {
  kind: TypedLightKind
  name?: string
  parentNodeId?: string | null
  color?: readonly [number, number, number]
  intensity?: number
  range?: number
  innerAngleDegrees?: number
  outerAngleDegrees?: number
  width?: number
  height?: number
  enabled?: boolean
  shadowEnabled?: boolean
  shadowWeight?: number
  aimTargetNodeId?: string | null
  aimOffset?: Vec3 | null
}

/** Sampled readback row displayed per lamp (from the `lamps` query). */
export interface TypedLampInspectionDisplayRow {
  id: string
  direction: Vec3 | null
  worldPosition: Vec3 | null
  localSlotIndex: number | null
  directionalSlotIndex: number | null
  aiming: boolean
  fallbackCodes: readonly string[]
}

/** Enabled local (non-directional) typed lamps occupying shared slots. */
export function activeLocalTypedLampCount(
  lights: readonly TypedLightRecord[],
): number {
  return lights.filter(
    (light) => light.enabled && light.kind !== 'directional',
  ).length
}

/** True while another typed lamp of `kind` may be added within caps. */
export function canAddTypedLamp(
  lights: readonly TypedLightRecord[],
  legacyPointCount: number,
  kind: TypedLightKind,
): boolean {
  if (lights.length >= MAX_TYPED_LIGHTS) return false
  if (kind === 'directional') return true
  return legacyPointCount + activeLocalTypedLampCount(lights) < MAX_LOCAL_LIGHT_SLOTS
}

/** First unused `${kind}-N` typed lamp id for the panel's add flow. */
export function nextTypedLampControlId(
  lights: readonly { id: string }[],
  kind: TypedLightKind,
): string {
  return nextTypedLightId(lights, kind)
}

/** Spot cone validity: 0 <= inner <= outer < 90 degrees, both finite. */
export function isValidSpotAnglePair(inner: number, outer: number): boolean {
  return (
    Number.isFinite(inner) &&
    Number.isFinite(outer) &&
    inner >= 0 &&
    outer >= 0 &&
    outer < 90 &&
    inner <= outer
  )
}

function isValidLampColorBytes(
  color: readonly [number, number, number],
): boolean {
  return (
    Array.isArray(color) &&
    color.length === 3 &&
    color.every(
      (channel) =>
        Number.isSafeInteger(channel) && channel >= 0 && channel <= 255,
    )
  )
}

/**
 * Validate + normalize one typed-lamp field change against the lamp's
 * kind. Returns the patch to dispatch, or null when the change is
 * invalid for this lamp (nonfinite/negative intensity, nonpositive
 * range/size, broken cone order, out-of-range shadow weight, bad
 * colour bytes, or a field the kind does not accept).
 */
export function buildTypedLampPatch(
  lamp: TypedLightRecord,
  changes: TypedLampControlPatch,
): TypedLampControlPatch | null {
  const patch: TypedLampControlPatch = {}
  if (changes.preset !== undefined) {
    if (!(TYPED_LAMP_PRESET_IDS as readonly string[]).includes(changes.preset)) {
      return null
    }
    patch.preset = changes.preset
  }
  if (changes.name !== undefined) {
    if (typeof changes.name !== 'string' || changes.name.trim().length === 0) {
      return null
    }
    patch.name = changes.name
  }
  if (changes.enabled !== undefined) {
    if (typeof changes.enabled !== 'boolean') return null
    patch.enabled = changes.enabled
  }
  if (changes.intensity !== undefined) {
    if (!Number.isFinite(changes.intensity) || changes.intensity < 0) return null
    patch.intensity = changes.intensity
  }
  if (changes.color !== undefined) {
    if (!isValidLampColorBytes(changes.color)) return null
    patch.color = [...changes.color] as [number, number, number]
  }
  if (changes.range !== undefined) {
    if (lamp.kind === 'directional') return null
    if (!Number.isFinite(changes.range) || changes.range <= 0) return null
    patch.range = changes.range
  }
  if (changes.innerAngleDegrees !== undefined || changes.outerAngleDegrees !== undefined) {
    if (lamp.kind !== 'spot') return null
    const inner = changes.innerAngleDegrees ?? lamp.innerAngleDegrees
    const outer = changes.outerAngleDegrees ?? lamp.outerAngleDegrees
    if (!isValidSpotAnglePair(inner, outer)) return null
    if (changes.innerAngleDegrees !== undefined) {
      patch.innerAngleDegrees = changes.innerAngleDegrees
    }
    if (changes.outerAngleDegrees !== undefined) {
      patch.outerAngleDegrees = changes.outerAngleDegrees
    }
  }
  if (changes.width !== undefined || changes.height !== undefined) {
    if (lamp.kind !== 'rectangular') return null
    if (
      changes.width !== undefined &&
      (!Number.isFinite(changes.width) || changes.width <= 0)
    ) {
      return null
    }
    if (
      changes.height !== undefined &&
      (!Number.isFinite(changes.height) || changes.height <= 0)
    ) {
      return null
    }
    if (changes.width !== undefined) patch.width = changes.width
    if (changes.height !== undefined) patch.height = changes.height
  }
  if (changes.shadowEnabled !== undefined) {
    if (typeof changes.shadowEnabled !== 'boolean') return null
    patch.shadowEnabled = changes.shadowEnabled
  }
  if (changes.shadowWeight !== undefined) {
    if (
      !Number.isFinite(changes.shadowWeight) ||
      changes.shadowWeight < 0 ||
      changes.shadowWeight > 1
    ) {
      return null
    }
    patch.shadowWeight = changes.shadowWeight
  }
  if (changes.aimTargetNodeId !== undefined) {
    patch.aimTargetNodeId = changes.aimTargetNodeId
  }
  if (changes.aimOffset !== undefined) {
    if (changes.aimOffset !== null) {
      const { x, y, z } = changes.aimOffset
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        return null
      }
      patch.aimOffset = { x, y, z }
    } else {
      patch.aimOffset = null
    }
  }
  return patch
}

/** Draft-key prefix owning one typed lamp's local text drafts. */
export function typedLampDraftKeyPrefix(id: string): string {
  return `lamp-${id}-`
}

/** Drafts with every key for typed lamp `id` removed (removal/id reuse). */
export function withoutTypedLampDrafts(
  drafts: Readonly<Record<string, string>>,
  id: string,
): Record<string, string> {
  const prefix = typedLampDraftKeyPrefix(id)
  const next: Record<string, string> = {}
  for (const [key, value] of Object.entries(drafts)) {
    if (!key.startsWith(prefix)) next[key] = value
  }
  return next
}

/** Authored cone radii at range for a spot lamp, or null for others. */
export function typedLampConePreview(
  lamp: TypedLightRecord,
): { range: number; radiusAtRange: number; innerRadiusAtRange: number } | null {
  if (lamp.kind !== 'spot') return null
  const toRad = (degrees: number): number => (degrees * Math.PI) / 180
  return {
    range: lamp.range,
    radiusAtRange: Math.tan(toRad(lamp.outerAngleDegrees)) * lamp.range,
    innerRadiusAtRange: Math.tan(toRad(lamp.innerAngleDegrees)) * lamp.range,
  }
}

/* ------------------------------------------------------------------ */
/* Local fog volumes (R07 authoring surface, lowpoly-modler-5pss.3.21) */
/* ------------------------------------------------------------------ */

/** One local-fog volume field change emitted by the panel. */
export interface LocalFogVolumeControlPatch {
  enabled?: boolean
  density?: number
  softness?: number
  range?: number
}

/** Local-fog config field change emitted by the panel. */
export interface LocalFogConfigControlPatch {
  enabled?: boolean
}

function isFiniteInRange(value: number, min: number, max: number): boolean {
  return Number.isFinite(value) && value >= min && value <= max
}

/**
 * Validate + apply one local-fog volume field change against the
 * authored config, returning the whole-config presentation patch (the
 * DSL/document field replaces wholesale) or null when the change is
 * invalid for this volume (absent config/volume, non-boolean enabled,
 * density outside [0,4], softness outside [0,1], or range outside
 * (0,1000000]). The input config is never mutated; callers recompute
 * against the current document inside their session apply, so a
 * stale render snapshot can never clobber a concurrent edit.
 */
export function buildLocalFogVolumePatch(
  config: LocalFogVolumesConfig | null | undefined,
  volumeId: string,
  changes: LocalFogVolumeControlPatch,
): ProjectPresentationPatch | null {
  if (config === null || config === undefined) return null
  const volumes = config.volumes
  if (volumes === undefined) return null
  const index = volumes.findIndex((volume) => volume.id === volumeId)
  if (index < 0) return null
  const volume: LocalFogVolumeRecord = { ...volumes[index]! }
  if (changes.enabled !== undefined) {
    if (typeof changes.enabled !== 'boolean') return null
    volume.enabled = changes.enabled
  }
  if (changes.density !== undefined) {
    if (!isFiniteInRange(changes.density, 0, 4)) return null
    volume.density = changes.density
  }
  if (changes.softness !== undefined) {
    if (!isFiniteInRange(changes.softness, 0, 1)) return null
    volume.softness = changes.softness
  }
  if (changes.range !== undefined) {
    if (!Number.isFinite(changes.range) || changes.range <= 0 || changes.range > 1e6) return null
    volume.range = changes.range
  }
  const next = cloneLocalFogVolumesConfig(config)
  next.volumes![index] = volume
  return { localFogVolumes: next }
}

/**
 * Validate + apply one local-fog config field change (currently the
 * master enabled flag), returning the whole-config presentation
 * patch or null when invalid/absent. Input is never mutated.
 */
export function buildLocalFogConfigPatch(
  config: LocalFogVolumesConfig | null | undefined,
  changes: LocalFogConfigControlPatch,
): ProjectPresentationPatch | null {
  if (config === null || config === undefined) return null
  if (changes.enabled !== undefined && typeof changes.enabled !== 'boolean') return null
  const next = cloneLocalFogVolumesConfig(config)
  if (changes.enabled !== undefined) next.enabled = changes.enabled
  return { localFogVolumes: next }
}

/** Draft-key prefix owning one local fog volume's local text drafts. */
export function localFogDraftKeyPrefix(id: string): string {
  return `local-fog-${id}-`
}

/** Drafts with every key for local fog volume `id` removed. */
export function withoutLocalFogDrafts(
  drafts: Readonly<Record<string, string>>,
  id: string,
): Record<string, string> {
  const prefix = localFogDraftKeyPrefix(id)
  const next: Record<string, string> = {}
  for (const [key, value] of Object.entries(drafts)) {
    if (!key.startsWith(prefix)) next[key] = value
  }
  return next
}

/* ------------------------------------------------------------------ */
/* Cinematic tone (R05 authoring surface, lowpoly-modler-5pss.3.14)    */
/* ------------------------------------------------------------------ */

/**
 * One cinematic-tone field change emitted by the panel. Domains mirror
 * the document record exactly: blackPoint [0, 0.999], shadowFloor /
 * shoulder / strength [0, 1], exposure [0, 32], bands integer [2, 32],
 * cellPx [1, 16], restCellSize (0, 10], anchor `'rest' | 'screen'`,
 * localCoupling `'independent' | 'legacy'`.
 */
export interface CinematicToneControlPatch {
  enabled?: boolean
  blackPoint?: number
  shadowFloor?: number
  exposure?: number
  shoulder?: number
  bands?: number
  strength?: number
  cellPx?: number
  restCellSize?: number
  anchor?: 'rest' | 'screen'
  localCoupling?: 'independent' | 'legacy'
}

/**
 * Validate + apply one cinematic-tone field change against the
 * authored record, returning the whole-record presentation patch (the
 * DSL/document field replaces wholesale) or null when any supplied
 * field is outside its document domain. An absent record starts from
 * `{}` so the panel's first field edit creates the record. The input
 * record is never mutated; callers recompute against the current
 * document inside their session apply, so a stale render snapshot can
 * never clobber a concurrent edit.
 */
export function buildCinematicTonePatch(
  record: CinematicToneRecord | null | undefined,
  changes: CinematicToneControlPatch,
): ProjectPresentationPatch | null {
  const next: CinematicToneRecord =
    record === null || record === undefined
      ? {}
      : cloneCinematicToneRecord(record)
  if (changes.enabled !== undefined) {
    if (typeof changes.enabled !== 'boolean') return null
    next.enabled = changes.enabled
  }
  const ranges: Array<
    readonly ['blackPoint' | 'shadowFloor' | 'exposure' | 'shoulder' | 'strength' | 'cellPx', number, number]
  > = [
    ['blackPoint', 0, 0.999],
    ['shadowFloor', 0, 1],
    ['exposure', 0, 32],
    ['shoulder', 0, 1],
    ['strength', 0, 1],
    ['cellPx', 1, 16],
  ]
  const numericNext = next as unknown as Record<string, number>
  for (const [field, min, max] of ranges) {
    const value = changes[field]
    if (value !== undefined) {
      if (typeof value !== 'number' || !isFiniteInRange(value, min, max)) {
        return null
      }
      numericNext[field] = value
    }
  }
  if (changes.bands !== undefined) {
    if (
      typeof changes.bands !== 'number' ||
      !Number.isSafeInteger(changes.bands) ||
      changes.bands < 2 ||
      changes.bands > 32
    ) {
      return null
    }
    next.bands = changes.bands
  }
  if (changes.restCellSize !== undefined) {
    if (
      typeof changes.restCellSize !== 'number' ||
      !Number.isFinite(changes.restCellSize) ||
      changes.restCellSize <= 0 ||
      changes.restCellSize > 10
    ) {
      return null
    }
    next.restCellSize = changes.restCellSize
  }
  if (changes.anchor !== undefined) {
    if (changes.anchor !== 'rest' && changes.anchor !== 'screen') return null
    next.anchor = changes.anchor
  }
  if (changes.localCoupling !== undefined) {
    if (
      changes.localCoupling !== 'independent' &&
      changes.localCoupling !== 'legacy'
    ) {
      return null
    }
    next.localCoupling = changes.localCoupling
  }
  return { cinematicTone: next }
}

/* ------------------------------------------------------------------ */
/* Contact AO (R09 authoring surface, lowpoly-modler-5pss.3.25)       */
/* ------------------------------------------------------------------ */

/**
 * One contact-AO field change emitted by the panel. Domains mirror
 * the document record exactly (see `presentation.contactAO` strict
 * validation): radiusMeters (0, 5], contactRadiusMeters (0, 2],
 * strengths [0, 1], horizonBias [0, 0.9], contactSoftness (0, 1],
 * edgeTolerance [0, 2], edgeSlope [0, 20], directionCount int
 * [4, 16], stepsPerDirection int [1, 8], resolutionScale [0.1, 1].
 */
export interface ContactAOControlPatch {
  enabled?: boolean
  screenEnabled?: boolean
  contactEnabled?: boolean
  bakeEnabled?: boolean
  radiusMeters?: number
  contactRadiusMeters?: number
  aoStrength?: number
  ambientStrength?: number
  creviceStrength?: number
  contactStrength?: number
  horizonBias?: number
  contactSoftness?: number
  edgeToleranceMeters?: number
  edgeSlopeAllowance?: number
  directionCount?: number
  stepsPerDirection?: number
  resolutionScale?: number
}

/**
 * Validate + apply one contact-AO field change against the authored
 * record, returning the whole-record presentation patch or null when
 * any supplied field is outside its document domain. An absent
 * record starts from `{}` (first edit creates it). The input record
 * is never mutated (callers recompute inside their session apply).
 */
export function buildContactAOPatch(
  record: ContactAORecord | null | undefined,
  changes: ContactAOControlPatch,
): ProjectPresentationPatch | null {
  const next: ContactAORecord =
    record === null || record === undefined
      ? {}
      : cloneContactAORecord(record)
  for (const field of ['enabled', 'screenEnabled', 'contactEnabled', 'bakeEnabled'] as const) {
    if (changes[field] !== undefined) {
      if (typeof changes[field] !== 'boolean') return null
      next[field] = changes[field]
    }
  }
  const exclusive: Array<readonly ['radiusMeters' | 'contactRadiusMeters' | 'contactSoftness', number, number]> = [
    ['radiusMeters', 0, 5],
    ['contactRadiusMeters', 0, 2],
    ['contactSoftness', 0, 1],
  ]
  for (const [field, min, max] of exclusive) {
    const value = changes[field]
    if (value !== undefined) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= min || value > max) {
        return null
      }
      next[field] = value
    }
  }
  const inclusive: Array<
    readonly [
      'aoStrength' | 'ambientStrength' | 'creviceStrength' | 'contactStrength' | 'horizonBias' | 'edgeToleranceMeters' | 'edgeSlopeAllowance' | 'resolutionScale',
      number,
      number,
    ]
  > = [
    ['aoStrength', 0, 1],
    ['ambientStrength', 0, 1],
    ['creviceStrength', 0, 1],
    ['contactStrength', 0, 1],
    ['horizonBias', 0, 0.9],
    ['edgeToleranceMeters', 0, 2],
    ['edgeSlopeAllowance', 0, 20],
    ['resolutionScale', 0.1, 1],
  ]
  for (const [field, min, max] of inclusive) {
    const value = changes[field]
    if (value !== undefined) {
      if (typeof value !== 'number' || !isFiniteInRange(value, min, max)) {
        return null
      }
      next[field] = value
    }
  }
  const ints: Array<readonly ['directionCount' | 'stepsPerDirection', number, number]> = [
    ['directionCount', 4, 16],
    ['stepsPerDirection', 1, 8],
  ]
  for (const [field, min, max] of ints) {
    const value = changes[field]
    if (value !== undefined) {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
        return null
      }
      next[field] = value
    }
  }
  return { contactAO: next }
}

/** Derived (non-persisted) crevice bake badges for one part (3.27). */
export interface ContactAOBakeBadges {
  readonly versionKey: string
  readonly staticOnly: boolean
  readonly diagnostics: readonly string[]
  readonly vertexCount: number
}

/** Build the library geometry witness for one part's rest mesh. */
function contactAOBakeGeometry(document: ProjectDocument, partId: string) {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) return null
  const indexById = new Map<string, number>()
  const positions: number[] = []
  for (const vertex of part.mesh.vertices) {
    indexById.set(vertex.id, positions.length / 3)
    positions.push(vertex.position.x, vertex.position.y, vertex.position.z)
  }
  const indices: number[] = []
  for (const face of part.mesh.faces) {
    for (let index = 1; index + 1 < face.vertexIds.length; index += 1) {
      const a = indexById.get(face.vertexIds[0]!)
      const b = indexById.get(face.vertexIds[index]!)
      const c = indexById.get(face.vertexIds[index + 1]!)
      if (a !== undefined && b !== undefined && c !== undefined) {
        indices.push(a, b, c)
      }
    }
  }
  const animated =
    document.skins?.some((skin) => skin.partId === partId) === true ||
    document.clips.some((clip) =>
      clip.tracks.some((track) => track.nodeId === partId && track.keys.length > 1),
    )
  return {
    geometryId: part.id,
    positions,
    indices,
    animated,
  } satisfies VertexOcclusionGeometry
}

/**
 * Compute the version-key / static-only badges for a part's derived
 * crevice bake. Bakes are derived runtime data at format 42 (never
 * persisted), so this is pure and creates no undo entry.
 */
export function contactAOBakeBadgesForPart(
  document: ProjectDocument,
  partId: string,
): ContactAOBakeBadges | null {
  const geometry = contactAOBakeGeometry(document, partId)
  if (geometry === null) return null
  const versionKey = vertexOcclusionVersionKey(geometry)
  const diagnostics = geometry.animated
    ? [BAKE_STATIC_ONLY_ANIMATED, BAKE_STATIC_ONLY]
    : []
  return {
    versionKey,
    staticOnly: geometry.animated !== true,
    diagnostics,
    vertexCount: geometry.positions.length / 3,
  }
}

/**
 * Bake crevice occlusion for one part using the authored record's
 * radius/crevice/horizon settings, and validate it against the current
 * geometry version key and static-only rule via the library's consume-time
 * validator. Returns the derived bake plus badges; never mutates document.
 */
export function bakeContactAOForPart(
  document: ProjectDocument,
  partId: string,
  record: ContactAORecord | null | undefined,
): {
  bake: VertexOcclusionBake
  badges: ContactAOBakeBadges
  validity: VertexOcclusionValidity
} | null {
  const geometry = contactAOBakeGeometry(document, partId)
  if (geometry === null) return null
  const badges = contactAOBakeBadgesForPart(document, partId)!
  const bake = bakeVertexOcclusion(geometry, {
    ...(record?.radiusMeters === undefined ? {} : { radiusMeters: record.radiusMeters }),
    ...(record?.creviceStrength === undefined ? {} : { creviceStrength: record.creviceStrength }),
    ...(record?.horizonBias === undefined ? {} : { horizonBias: record.horizonBias }),
  })
  return { bake, badges, validity: validateVertexOcclusionBake(bake, geometry) }
}

/* ------------------------------------------------------------------ */
/* Seeded particles (R10 authoring surface, lowpoly-modler-5pss.3.24)  */
/* ------------------------------------------------------------------ */

/**
 * One seeded-particle emitter field change emitted by the panel.
 * Domains mirror the document record exactly: preset
 * `'dust' | 'exhaust' | 'haze'`, spawnRate [0, 256],
 * lifetimeSeconds [0, 30], drag [0, 20], peakAlpha [0, 1],
 * startSize / endSize (0, 100].
 */
export interface SeededParticleEmitterControlPatch {
  enabled?: boolean
  preset?: SeededParticlePresetKind
  spawnRate?: number
  lifetimeSeconds?: number
  drag?: number
  peakAlpha?: number
  startSize?: number
  endSize?: number
}

/** Seeded-particles config field change emitted by the panel. */
export interface SeededParticlesConfigControlPatch {
  enabled?: boolean
}

/**
 * Validate + apply one seeded-particle emitter field change against
 * the authored config, returning the whole-config presentation patch
 * (the DSL/document field replaces wholesale) or null when the change
 * is invalid for this emitter (absent config/emitter, non-boolean
 * enabled, unknown preset, or a numeric field outside its document
 * domain). The input config is never mutated; callers recompute
 * against the current document inside their session apply, so a
 * stale render snapshot can never clobber a concurrent edit.
 * Emitter *creation* stays DSL-only: the panel edits the fields above
 * of emitters that already exist.
 */
export function buildSeededParticleEmitterPatch(
  config: SeededParticlesConfig | null | undefined,
  emitterId: string,
  changes: SeededParticleEmitterControlPatch,
): ProjectPresentationPatch | null {
  if (config === null || config === undefined) return null
  const emitters = config.emitters
  if (emitters === undefined) return null
  const index = emitters.findIndex((emitter) => emitter.id === emitterId)
  if (index < 0) return null
  const emitter: SeededParticleEmitterRecord = { ...emitters[index]! }
  if (changes.enabled !== undefined) {
    if (typeof changes.enabled !== 'boolean') return null
    emitter.enabled = changes.enabled
  }
  if (changes.preset !== undefined) {
    if (
      changes.preset !== 'dust' &&
      changes.preset !== 'exhaust' &&
      changes.preset !== 'haze'
    ) {
      return null
    }
    emitter.preset = changes.preset
  }
  const ranges: Array<
    readonly ['spawnRate' | 'lifetimeSeconds' | 'drag' | 'peakAlpha', number, number]
  > = [
    ['spawnRate', 0, 256],
    ['lifetimeSeconds', 0, 30],
    ['drag', 0, 20],
    ['peakAlpha', 0, 1],
  ]
  for (const [field, min, max] of ranges) {
    const value = changes[field]
    if (value !== undefined) {
      if (typeof value !== 'number' || !isFiniteInRange(value, min, max)) {
        return null
      }
      emitter[field] = value
    }
  }
  for (const field of ['startSize', 'endSize'] as const) {
    const value = changes[field]
    if (value !== undefined) {
      if (
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        value <= 0 ||
        value > 100
      ) {
        return null
      }
      emitter[field] = value
    }
  }
  const next = cloneSeededParticlesConfig(config)
  next.emitters![index] = emitter
  return { seededParticles: next }
}

/**
 * Validate + apply one seeded-particles config field change
 * (currently the master enabled flag), returning the whole-config
 * presentation patch or null when invalid/absent. Input is never
 * mutated.
 */
export function buildSeededParticlesConfigPatch(
  config: SeededParticlesConfig | null | undefined,
  changes: SeededParticlesConfigControlPatch,
): ProjectPresentationPatch | null {
  if (config === null || config === undefined) return null
  if (changes.enabled !== undefined && typeof changes.enabled !== 'boolean') return null
  const next = cloneSeededParticlesConfig(config)
  if (changes.enabled !== undefined) next.enabled = changes.enabled
  return { seededParticles: next }
}

/** Numeric emitter fields the panel edits (record order). */
export type SeededParticleEmitterNumberField =
  | 'spawnRate'
  | 'lifetimeSeconds'
  | 'drag'
  | 'peakAlpha'
  | 'startSize'
  | 'endSize'

/**
 * Placeholder shown for an unset emitter numeric field: the named
 * preset's value, else the custom-emitter default (the same fallback
 * `resolveSeededParticlePlan` applies at resolve time).
 */
export function seededParticleFieldPlaceholder(
  emitter: SeededParticleEmitterRecord,
  field: SeededParticleEmitterNumberField,
): string {
  const preset =
    emitter.preset !== undefined
      ? SEEDED_PARTICLE_PRESETS[emitter.preset]
      : DEFAULT_SEEDED_PARTICLE_EMITTER
  const value = preset[field]
  return value === undefined ? '' : String(value)
}

/** Draft-key prefix owning one seeded particle emitter's local text drafts. */
export function seededParticleDraftKeyPrefix(id: string): string {
  return `seeded-particle-${id}-`
}

/** Drafts with every key for seeded particle emitter `id` removed. */
export function withoutSeededParticleDrafts(
  drafts: Readonly<Record<string, string>>,
  id: string,
): Record<string, string> {
  const prefix = seededParticleDraftKeyPrefix(id)
  const next: Record<string, string> = {}
  for (const [key, value] of Object.entries(drafts)) {
    if (!key.startsWith(prefix)) next[key] = value
  }
  return next
}
