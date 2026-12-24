/**
 * Depth-clipped local fog banks and spotlight shafts (R07,
 * lowpoly-modler-5pss.3.7).
 *
 * Pure CPU reference + GLSL mirror for the opt-in local-volume path in
 * `ditheredLighting.ts`, following the R06/R08 pattern: this module owns
 * the math headlessly testable, the viewport shader consumes the GLSL
 * snippet plus shared uniforms, and absent local fog
 * (`resolveLocalFogPlan` → `plan: null`) leaves the legacy/R05/R06
 * final colour and alpha verbatim.
 *
 * Contracts (docs/planning/2026-12-24-cinematics/rendering.md, "Fog
 * that retains the pattern" + cost ceilings):
 * - **Volumes.** Authored box (oriented, half-extents + quaternion),
 *   sphere (centre + radius) and cone (apex + axis + outer half-angle
 *   + range) records, plus spotlight shafts: a cone volume bound to an
 *   evaluated spot (`lightId`) whose apex/axis/range/angles come from
 *   the R02-evaluated `ResolvedTypedLocalLight` slot at resolve/eval
 *   time, so an animated aim (and keyed range/angles/intensity, which
 *   R02 folds into the slot) moves the shaft with no extra keys.
 *   Ceiling: {@link MAX_LOCAL_FOG_VOLUMES} = 4 accepted volumes;
 *   further valid volumes are dropped with a report entry (never a
 *   silent drop), following the R03/R08 pattern.
 * - **Depth clipping.** Every camera ray interval is
 *   `volume ∩ [clearDistance, opaqueDepth]`: entry clamps to the
 *   clear distance (0 when the camera is inside the volume — the
 *   negative entry is never negative-length), exit clamps to the
 *   opaque surface depth. `depth: null` (empty depth) integrates the
 *   full finite volume interval; the background-pass consumer is a
 *   host-wiring follow-up (same deferral as the R06 sky policy).
 * - **Overlaps in ray order.** Overlapping banks sum extinction. The
 *   CPU integrator builds the elementary intervals from all segment
 *   breakpoints (sorted by ray distance) and marches the union in ray
 *   order: per sub-interval the combined density is the sum of the
 *   active volumes' densities and the combined source is the
 *   density-weighted mean of their source colours, so an overlap is
 *   exactly the summed medium, not two sequential approximations.
 * - **World-anchored noise.** Density is modulated by deterministic
 *   trilinear value noise in world space:
 *   `density(p,t) = density · (1 − amount + amount·noise(p − drift·t)) · edge(p)`
 *   with `t` the caller-supplied explicit timeline time (seconds).
 *   No wall clock, frame counter or randomness anywhere: repeated
 *   seeks with the same explicit time are bit-identical.
 * - **Edge softness.** `softness ∈ [0,1]` tapers density at the
 *   volume boundary (sphere/box radial coordinate, cone radial +
 *   far-cap axial coordinate): at 0 the edge is hard (analytic τ is
 *   then exactly `density · length` for a noise-free bank).
 * - **Bounded integration, analytic fallback.** At most
 *   {@link LOCAL_FOG_MAX_SAMPLES_PER_RAY} = 8 marched steps per ray
 *   (the cost ceiling; the host samples at half resolution). Steps are
 *   allocated proportionally to elementary-interval length
 *   (deterministic largest-remainder, ties to the earlier interval).
 *   Intervals that receive no step — or every interval under the
 *   `'analytic'` tier — use the closed-form fallback: one midpoint
 *   density/source evaluation per interval, reported via the
 *   `'local-fog-analytic-fallback'` diagnostic. With a single step
 *   the marched and analytic forms coincide by construction.
 * - **Scattering only inside the lamp cone.** A lamp-bound volume
 *   (shaft, or a bank lit by a spot) samples its source colour only
 *   where {@link evaluateSpotShadowScattering} (R08) is nonzero:
 *   R03 cone smoothstep × R08 shadow visibility at the sample point ×
 *   legacy range attenuation. Outside the cone the factor is exactly
 *   0; behind an occluder the R08 visibility is ~0 so the shaft
 *   terminates at the blocker. This module never re-queries shadow
 *   depth — it reuses the one R08 evaluation (density term disabled:
 *   per-step extinction is handled by the march itself, so nothing is
 *   double-counted). Without a usable atlas the cone still gates
 *   scattering and the R08 `'shadow-map-unavailable'` diagnostic
 *   propagates (graceful fallback, R08 pattern).
 * - **Ordered coverage.** Continuous coverage `1 − T` is quantized by
 *   reusing R06's helpers ({@link orderedFogOrderedCoverage} /
 *   {@link orderedFogMixedCoverage}) with the caller's Bayer
 *   threshold (R06 screen/world cells) and levels/strength from the
 *   R06 record when one is supplied, else this plan's own
 *   `levels`/`orderedStrength` (defaults 4 / 0.9, the retro recipe).
 *   Composition is R06-style premultiplied with alpha preserved:
 *   `P' = P·(1−a_mix) + inscatter·(a_mix/a_cont)·A`, `A' = A`.
 *
 * Persistence landed with the R07 wiring (lowpoly-modler-5pss.3.20,
 * following the 3.17 ordered-fog pattern): the document-side record
 * lives in `presentation.localFogVolumes` at formatVersion 40, lanes
 * register through the `propertyLanes.ts` extension point (merged
 * registry seam below), and the viewport pushes rig/height/ratio/time
 * through `DocumentScene`. This module never imports
 * `ditheredLighting.ts` (that file imports this one's GLSL), keeping
 * the dependency acyclic like `orderedFog.ts`/`spotShadow.ts`.
 */

import {
  PROJECT_PROPERTY_TARGET_ID,
  createPropertyRegistry,
  overlayPropertyValue,
  srgbChannelToLinear,
  type PropertyDescriptor,
  type PropertyRegistry,
  type SampledPropertyOverlay,
} from '../editor/propertyLanes'
import {
  MERGED_FOG_CINEMATIC_PROPERTY_REGISTRY,
  ORDERED_FOG_MAX_TAU,
  orderedFogMixedCoverage,
  type OrderedFogRgb,
  type ResolvedOrderedFog,
} from './orderedFog'
import {
  spotConeWeight,
  smoothstepUnit,
  typedLightRangeAttenuation,
  type ResolvedTypedLocalLight,
} from './typedLightShading'
import {
  evaluateSpotShadowScattering,
  spotShadowLampFromLocal,
  type SpotShadowAtlas,
  type SpotShadowLamp,
  type SpotShadowSamplingParams,
} from './spotShadow'

// ---------------------------------------------------------------------------
// Budget constants (rendering.md cost ceilings)
// ---------------------------------------------------------------------------

/** Hard ceiling: four local volumes (proposal for measurement). */
export const MAX_LOCAL_FOG_VOLUMES = 4
/** Hard ceiling: eight half-resolution integration samples per ray. */
export const LOCAL_FOG_MAX_SAMPLES_PER_RAY = 8
/** Default marched-step budget per ray. */
export const LOCAL_FOG_DEFAULT_MAX_SAMPLES = LOCAL_FOG_MAX_SAMPLES_PER_RAY

export const LOCAL_FOG_DENSITY_MAX = 4
export const LOCAL_FOG_DENSITY_DEFAULT = 0.08
export const LOCAL_FOG_SOFTNESS_DEFAULT = 0.25
export const LOCAL_FOG_SCATTERING_MAX = 4
export const LOCAL_FOG_SCATTERING_DEFAULT = 1
export const LOCAL_FOG_NOISE_SCALE_MIN = 0.01
export const LOCAL_FOG_NOISE_SCALE_MAX = 100
export const LOCAL_FOG_NOISE_SCALE_DEFAULT = 1.5
export const LOCAL_FOG_NOISE_AMOUNT_DEFAULT = 0.35
export const LOCAL_FOG_DRIFT_MAX = 100
export const LOCAL_FOG_RANGE_MAX = 1e6
export const LOCAL_FOG_RADIUS_MAX = 1e6
export const LOCAL_FOG_OUTER_ANGLE_MAX_DEGREES = 89.999999
export const LOCAL_FOG_OUTER_ANGLE_DEFAULT_DEGREES = 25
export const LOCAL_FOG_LEVELS_MIN = 2
export const LOCAL_FOG_LEVELS_MAX = 32
export const LOCAL_FOG_LEVELS_DEFAULT = 4
export const LOCAL_FOG_ORDERED_STRENGTH_DEFAULT = 0.9

/** Diagnostic: at least one interval used the analytic fallback. */
export const LOCAL_FOG_ANALYTIC_FALLBACK = 'local-fog-analytic-fallback'
/** Diagnostic: a lamp-bound volume was evaluated without lamp contexts. */
export const LOCAL_FOG_LAMP_CONTEXT_MISSING = 'local-fog-lamp-context-missing'
/** Diagnostic: a volume was dropped for the four-volume budget. */
export const LOCAL_FOG_BUDGET_EXCEEDED = 'local-fog-budget-exceeded'

/** Shader kind codes packed into `uLocalFogTintKind[i].w` (0 = empty). */
export const LOCAL_FOG_SHADER_KIND = {
  off: 0,
  box: 1,
  sphere: 2,
  cone: 3,
} as const
export type LocalFogShaderKindCode =
  (typeof LOCAL_FOG_SHADER_KIND)[keyof typeof LOCAL_FOG_SHADER_KIND]

function kindCode(kind: LocalFogVolumeKind): LocalFogShaderKindCode {
  return kind === 'box'
    ? LOCAL_FOG_SHADER_KIND.box
    : kind === 'sphere'
      ? LOCAL_FOG_SHADER_KIND.sphere
      : LOCAL_FOG_SHADER_KIND.cone
}

// ---------------------------------------------------------------------------
// Authored records (persistence shape for the wiring owner; see evidence)
// ---------------------------------------------------------------------------

export interface LocalFogVec3 {
  readonly x: number
  readonly y: number
  readonly z: number
}

export type LocalFogVolumeKind = 'box' | 'sphere' | 'cone'

/** Integration tier: marched steps with analytic fallback, or analytic only. */
export type LocalFogTier = 'marched' | 'analytic'

/**
 * One authored local fog bank or spotlight shaft. All fields except
 * `id`/`kind` are optional and fall back per-field at resolve time.
 * Geometry by kind: box = `center` + `halfExtents` + optional
 * `rotation` quaternion (XYZW); sphere = `center` + `radius`; cone =
 * `apex` (alias `center`) + `direction` + `outerAngleDegrees` +
 * `range`. When `lightId` names an evaluated spot, a cone is a shaft
 * (geometry from the spot slot) and any kind scatter-gates by that
 * spot's cone × R08 visibility.
 */
export interface LocalFogVolumeRecord {
  readonly id: string
  readonly kind: LocalFogVolumeKind
  /** Absent/`true` = active when listed; `false` drops with a report entry. */
  readonly enabled?: boolean
  /** Peak extinction density in 1/meters, [0, 4]; default 0.08. */
  readonly density?: number
  /** Boundary taper fraction, [0, 1]; default 0.25. 0 = hard edge. */
  readonly softness?: number
  /** Inscatter tint as sRGB bytes [r,g,b] each [0, 255]; default neutral grey (lamp colour for shafts). */
  readonly tint?: readonly [number, number, number]
  /** Inscatter multiplier on the tint, [0, 4]; default 1. */
  readonly scattering?: number
  /** World noise feature size in meters, (0, 100]; default 1.5. */
  readonly noiseScale?: number
  /** Noise modulation depth, [0, 1]; default 0.35. 0 = uniform density. */
  readonly noiseAmount?: number
  /** World-anchored noise drift in meters/second; default 0. */
  readonly driftX?: number
  readonly driftY?: number
  readonly driftZ?: number
  /** Box/sphere centre in meters; cone apex alias when merged with a lamp. */
  readonly center?: LocalFogVec3
  /** Box half-extents in meters, each > 0. */
  readonly halfExtents?: LocalFogVec3
  /** Box orientation quaternion XYZW; absent = world axes. */
  readonly rotation?: { readonly x: number; readonly y: number; readonly z: number; readonly w: number }
  /** Sphere radius in meters, > 0. */
  readonly radius?: number
  /** Cone apex in meters (canonical cone origin; `center` is an alias). */
  readonly apex?: LocalFogVec3
  /** Cone axis (any nonzero finite vector; normalised at resolve). */
  readonly direction?: LocalFogVec3
  /** Standalone cone outer half-angle in degrees, [0, 90); default 25. */
  readonly outerAngleDegrees?: number
  /** Cone length in meters, > 0; for shafts, an optional truncation below the lamp range. */
  readonly range?: number
  /** Evaluated spot id this volume binds to (shaft / lamp-lit bank); absent/null = unlit bank. */
  readonly lightId?: string | null
}

/**
 * Presentation-adjacent local-fog config (the record the wiring owner
 * persists as `presentation.localFogVolumes`, following the R06
 * `orderedFog` pattern). Absent config (or `enabled: false`, or no
 * accepted volumes) resolves to `plan: null` — the legacy path.
 */
export interface LocalFogVolumesConfig {
  /** Absent/`true` = active when the config is present; `false` = off. */
  readonly enabled?: boolean
  /** Authored banks/shafts in authored order; at most 4 accepted. */
  readonly volumes?: readonly LocalFogVolumeRecord[]
  /** Marched steps per ray, integer [0, 8]; default 8. 0 = analytic only. */
  readonly maxSamplesPerRay?: number
  /** Integration tier; default `'marched'`. */
  readonly tier?: LocalFogTier
  /** Ordered coverage levels (when no R06 record supplies them), integer [2, 32]; default 4. */
  readonly levels?: number
  /** Continuous↔ordered mix (when no R06 record supplies it), [0, 1]; default 0.9. */
  readonly orderedStrength?: number
}

// ---------------------------------------------------------------------------
// Resolved plan
// ---------------------------------------------------------------------------

export interface LocalFogDrop {
  readonly id: string
  readonly kind: string
  readonly reason: string
}

export interface LocalFogResolutionReport {
  readonly requestedCount: number
  readonly acceptedCount: number
  readonly dropped: LocalFogDrop[]
  readonly warnings: string[]
  readonly diagnostics: string[]
}

/** One sanitized volume; geometry kept in discriminated fields by kind. */
export interface ResolvedLocalFogVolume {
  readonly id: string
  readonly kind: LocalFogVolumeKind
  readonly density: number
  readonly softness: number
  readonly scattering: number
  /** Inscatter tint converted to linear working space, each channel [0, 1]. */
  readonly tintLinear: OrderedFogRgb
  /** True when the tint came from the bound lamp's colour (shaft default). */
  readonly tintFromLamp: boolean
  readonly noiseScale: number
  readonly noiseAmount: number
  readonly drift: readonly [number, number, number]
  /** Box/sphere centre, or cone apex (tuple, meters). */
  readonly center: readonly [number, number, number]
  /** Box half-extents (tuple, meters); zeros for other kinds. */
  readonly halfExtents: readonly [number, number, number]
  /** Box orientation quaternion unit tuple XYZW; identity for other kinds. */
  readonly quaternion: readonly [number, number, number, number]
  /** Sphere radius in meters; 0 for other kinds. */
  readonly radius: number
  /** Cone unit axis; [0, 0, -1] for other kinds. */
  readonly direction: readonly [number, number, number]
  /** Cone length in meters; 0 for other kinds. */
  readonly range: number
  /** Cone outer half-angle in radians within [0, pi/2). */
  readonly outerAngleRadians: number
  readonly cosOuter: number
  readonly cosInner: number
  readonly tanOuter: number
  /** Bound evaluated spot id, or null for unlit banks. */
  readonly lightId: string | null
  /** True when cone geometry was taken from the bound spot slot (a shaft). */
  readonly lampDerived: boolean
  /** Snapshot of the bound lamp at resolve time (gate fallback + packing). */
  readonly lampPosition: readonly [number, number, number]
  readonly lampDirection: readonly [number, number, number]
  readonly lampRange: number
  readonly lampCosInner: number
  readonly lampCosOuter: number
  readonly lampIntensity: number
}

export interface ResolvedLocalFogPlan {
  readonly volumes: readonly ResolvedLocalFogVolume[]
  readonly maxSamplesPerRay: number
  readonly tier: LocalFogTier
  readonly levels: number
  readonly orderedStrength: number
  readonly report: LocalFogResolutionReport
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

type Vec3Tuple = [number, number, number]

function clampRange(value: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
}

function positiveClamped(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.min(max, Math.max(min, value))
    : fallback
}

function clampLevels(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(LOCAL_FOG_LEVELS_MAX, Math.max(LOCAL_FOG_LEVELS_MIN, Math.round(value)))
}

function clampTintByte(value: number, fallback: number): number {
  return Number.isFinite(value) ? Math.min(255, Math.max(0, value)) : fallback
}

function srgbByteToLinear(byte: number): number {
  return srgbChannelToLinear(byte / 255)
}

function vec3FromRecord(
  value: LocalFogVec3 | undefined,
): Vec3Tuple | null {
  if (value === undefined) return null
  const t: Vec3Tuple = [value.x, value.y, value.z]
  return t.every((c) => Number.isFinite(c)) ? t : null
}

function normalizeTuple(v: Vec3Tuple, fallback: Vec3Tuple): Vec3Tuple {
  const len = Math.hypot(v[0], v[1], v[2])
  if (!Number.isFinite(len) || len <= 1e-12) return [...fallback] as Vec3Tuple
  return [v[0] / len, v[1] / len, v[2] / len]
}

function dist3(a: readonly number[], b: readonly number[]): number {
  return Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!)
}

/** Rotate a vector by a unit quaternion tuple (defensively re-normalised). */
function rotateByQuatTuple(
  q: readonly [number, number, number, number],
  v: Vec3Tuple,
): Vec3Tuple {
  const len = Math.hypot(q[0], q[1], q[2], q[3])
  if (!Number.isFinite(len) || len <= 1e-12) return [...v] as Vec3Tuple
  const x = q[0] / len
  const y = q[1] / len
  const z = q[2] / len
  const w = q[3] / len
  const cx = y * v[2] - z * v[1] + w * v[0]
  const cy = z * v[0] - x * v[2] + w * v[1]
  const cz = x * v[1] - y * v[0] + w * v[2]
  return [
    v[0] + 2 * (y * cz - z * cy),
    v[1] + 2 * (z * cx - x * cz),
    v[2] + 2 * (x * cy - y * cx),
  ]
}

function rotateByInverseQuatTuple(
  q: readonly [number, number, number, number],
  v: Vec3Tuple,
): Vec3Tuple {
  return rotateByQuatTuple([-q[0]!, -q[1]!, -q[2]!, q[3]!], v)
}

// ---------------------------------------------------------------------------
// Resolution: authored config + evaluated slots -> bounded plan
// ---------------------------------------------------------------------------

export interface ResolveLocalFogPlanResult {
  readonly plan: ResolvedLocalFogPlan | null
  readonly report: LocalFogResolutionReport
}

/**
 * Resolve an authored config into a bounded plan, or `plan: null` when
 * fog is absent/disabled or no volume is accepted (legacy path). Lamp-
 * bound volumes resolve their geometry from `lamps` (R02-evaluated
 * slots, e.g. R03 locals built from `worldRecords`); a bound id that
 * does not name a spot slot drops the volume with a report entry —
 * a shaft is never guessed from a stale authored cone. Pure: inputs
 * are never mutated.
 */
export function resolveLocalFogPlan(
  config: LocalFogVolumesConfig | null | undefined,
  lamps: readonly ResolvedTypedLocalLight[] = [],
): ResolveLocalFogPlanResult {
  const warnings: string[] = []
  const diagnostics: string[] = []
  const dropped: LocalFogDrop[] = []
  const requested = config?.volumes ?? []
  const finish = (
    plan: ResolvedLocalFogPlan | null,
    acceptedCount: number,
  ): ResolveLocalFogPlanResult => {
    const report: LocalFogResolutionReport = {
      requestedCount: requested.length,
      acceptedCount,
      dropped,
      warnings,
      diagnostics,
    }
    return {
      plan:
        plan === null
          ? null
          : {
              ...plan,
              report,
            },
      report,
    }
  }
  if (config === null || config === undefined || config.enabled === false) {
    if (config?.enabled === false) diagnostics.push('local-fog-disabled')
    return finish(null, 0)
  }

  const lampById = new Map<string, ResolvedTypedLocalLight>()
  for (const lamp of lamps) {
    if (!lampById.has(lamp.id)) lampById.set(lamp.id, lamp)
  }

  const accepted: ResolvedLocalFogVolume[] = []
  const seenIds = new Set<string>()
  for (const record of requested) {
    const rawId = (record as { readonly id?: unknown }).id
    const id = typeof rawId === 'string' ? rawId : ''
    const kindLabel = typeof record.kind === 'string' ? record.kind : 'unknown'
    const drop = (reason: string): void => {
      dropped.push({ id: id.length > 0 ? id : '(missing)', kind: kindLabel, reason })
    }
    if (id.trim().length === 0) {
      drop('volume id must be a non-empty string')
      continue
    }
    if (seenIds.has(id)) {
      drop(`duplicate volume id "${id}"`)
      continue
    }
    seenIds.add(id)
    if (record.enabled === false) {
      drop('volume disabled')
      continue
    }
    if (record.kind !== 'box' && record.kind !== 'sphere' && record.kind !== 'cone') {
      drop(`unknown volume kind "${kindLabel}"`)
      continue
    }

    const lightId = record.lightId ?? null
    let lamp: ResolvedTypedLocalLight | null = null
    if (lightId !== null && lightId !== '') {
      lamp = lampById.get(lightId) ?? null
      if (lamp === null) {
        drop(`bound lamp "${lightId}" unresolved (no evaluated spot slot)`)
        continue
      }
      if (lamp.kind !== 'spot') {
        drop(`bound lamp "${lightId}" is a ${lamp.kind}, not a spot`)
        continue
      }
    } else if (lightId !== null) {
      drop('volume lightId must be a non-empty string or null')
      continue
    }
    const lampDerived = lamp !== null && record.kind === 'cone'

    // Tint: authored bytes win; shafts default to the lamp colour.
    const tintFromLamp = lamp !== null && record.tint === undefined
    const tintLinear: OrderedFogRgb = tintFromLamp
      ? ([lamp!.color[0]!, lamp!.color[1]!, lamp!.color[2]!] as OrderedFogRgb)
      : ([
          srgbByteToLinear(clampTintByte(record.tint?.[0] ?? 128, 128)),
          srgbByteToLinear(clampTintByte(record.tint?.[1] ?? 128, 128)),
          srgbByteToLinear(clampTintByte(record.tint?.[2] ?? 128, 128)),
        ] as OrderedFogRgb)

    const base: Omit<
      ResolvedLocalFogVolume,
      | 'center'
      | 'halfExtents'
      | 'quaternion'
      | 'radius'
      | 'direction'
      | 'range'
      | 'outerAngleRadians'
      | 'cosOuter'
      | 'cosInner'
      | 'tanOuter'
      | 'lampDerived'
    > = {
      id,
      kind: record.kind,
      density: clampRange(
        record.density ?? LOCAL_FOG_DENSITY_DEFAULT,
        0,
        LOCAL_FOG_DENSITY_MAX,
        LOCAL_FOG_DENSITY_DEFAULT,
      ),
      softness: clampRange(
        record.softness ?? LOCAL_FOG_SOFTNESS_DEFAULT,
        0,
        1,
        LOCAL_FOG_SOFTNESS_DEFAULT,
      ),
      scattering: clampRange(
        record.scattering ?? LOCAL_FOG_SCATTERING_DEFAULT,
        0,
        LOCAL_FOG_SCATTERING_MAX,
        LOCAL_FOG_SCATTERING_DEFAULT,
      ),
      tintLinear,
      tintFromLamp,
      noiseScale: positiveClamped(
        record.noiseScale,
        LOCAL_FOG_NOISE_SCALE_MIN,
        LOCAL_FOG_NOISE_SCALE_MAX,
        LOCAL_FOG_NOISE_SCALE_DEFAULT,
      ),
      noiseAmount: clampRange(
        record.noiseAmount ?? LOCAL_FOG_NOISE_AMOUNT_DEFAULT,
        0,
        1,
        LOCAL_FOG_NOISE_AMOUNT_DEFAULT,
      ),
      drift: [
        clampRange(record.driftX ?? 0, -LOCAL_FOG_DRIFT_MAX, LOCAL_FOG_DRIFT_MAX, 0),
        clampRange(record.driftY ?? 0, -LOCAL_FOG_DRIFT_MAX, LOCAL_FOG_DRIFT_MAX, 0),
        clampRange(record.driftZ ?? 0, -LOCAL_FOG_DRIFT_MAX, LOCAL_FOG_DRIFT_MAX, 0),
      ],
      lightId: lamp === null ? null : lamp.id,
      lampPosition:
        lamp === null
          ? ([0, 0, 0] as Vec3Tuple)
          : ([lamp.position[0]!, lamp.position[1]!, lamp.position[2]!] as Vec3Tuple),
      lampDirection:
        lamp === null
          ? ([0, 0, -1] as Vec3Tuple)
          : normalizeTuple(
              [lamp.direction[0]!, lamp.direction[1]!, lamp.direction[2]!],
              [0, 0, -1],
            ),
      lampRange: lamp === null ? 0 : (Number.isFinite(lamp.range) && lamp.range > 0 ? lamp.range : 0),
      lampCosInner:
        lamp === null ? 1 : clampRange(lamp.cosInner ?? 1, -1, 1, 1),
      lampCosOuter:
        lamp === null ? 1 : clampRange(lamp.cosOuter ?? 1, -1, 1, 1),
      lampIntensity:
        lamp === null
          ? 1
          : Number.isFinite(lamp.intensity) && lamp.intensity > 0
            ? lamp.intensity
            : 0,
    }

    if (record.kind === 'box') {
      const center = vec3FromRecord(record.center)
      const half = vec3FromRecord(record.halfExtents)
      if (center === null) {
        drop('box center must be finite')
        continue
      }
      if (half === null || !(half[0]! > 0) || !(half[1]! > 0) || !(half[2]! > 0)) {
        drop('box halfExtents must be finite and > 0 on every axis')
        continue
      }
      let quaternion: readonly [number, number, number, number] = [0, 0, 0, 1]
      if (record.rotation !== undefined) {
        const q: [number, number, number, number] = [
          record.rotation.x,
          record.rotation.y,
          record.rotation.z,
          record.rotation.w,
        ]
        const len = Math.hypot(...q)
        if (Number.isFinite(len) && len > 1e-12) {
          quaternion = [q[0]! / len, q[1]! / len, q[2]! / len, q[3]! / len]
        } else {
          warnings.push(`volume "${id}": invalid box rotation, identity used`)
        }
      }
      accepted.push({
        ...base,
        center,
        halfExtents: half,
        quaternion,
        radius: 0,
        direction: [0, 0, -1],
        range: 0,
        outerAngleRadians: 0,
        cosOuter: 1,
        cosInner: 1,
        tanOuter: 0,
        lampDerived: false,
      })
      continue
    }

    if (record.kind === 'sphere') {
      const center = vec3FromRecord(record.center)
      if (center === null) {
        drop('sphere center must be finite')
        continue
      }
      if (record.radius === undefined || !Number.isFinite(record.radius) || !(record.radius > 0)) {
        drop('sphere radius must be finite and > 0')
        continue
      }
      accepted.push({
        ...base,
        center,
        halfExtents: [0, 0, 0],
        quaternion: [0, 0, 0, 1],
        radius: Math.min(record.radius, LOCAL_FOG_RADIUS_MAX),
        direction: [0, 0, -1],
        range: 0,
        outerAngleRadians: 0,
        cosOuter: 1,
        cosInner: 1,
        tanOuter: 0,
        lampDerived: false,
      })
      continue
    }

    // Cone (standalone or lamp-derived shaft).
    let apex: Vec3Tuple
    let direction: Vec3Tuple
    let outerRad: number
    let cosOuter: number
    let cosInner: number
    let range: number
    if (lamp !== null) {
      apex = [lamp.position[0]!, lamp.position[1]!, lamp.position[2]!]
      direction = normalizeTuple(
        [lamp.direction[0]!, lamp.direction[1]!, lamp.direction[2]!],
        [0, 0, -1],
      )
      const lampOuter =
        lamp.outerAngleRadians !== undefined && Number.isFinite(lamp.outerAngleRadians)
          ? Math.min(lamp.outerAngleRadians, Math.PI / 2 - 1e-6)
          : lamp.cosOuter !== undefined && Number.isFinite(lamp.cosOuter)
            ? Math.acos(Math.min(1, Math.max(-1, lamp.cosOuter)))
            : Number.NaN
      if (!Number.isFinite(lampOuter) || lampOuter < 0 || !(base.lampRange > 0)) {
        drop(`bound lamp "${lamp.id}" has no usable cone/range for a shaft`)
        continue
      }
      outerRad = Math.max(0, lampOuter)
      cosOuter = lamp.cosOuter !== undefined && Number.isFinite(lamp.cosOuter)
        ? clampRange(lamp.cosOuter, -1, 1, Math.cos(outerRad))
        : Math.cos(outerRad)
      cosInner = lamp.cosInner !== undefined && Number.isFinite(lamp.cosInner)
        ? clampRange(lamp.cosInner, -1, 1, cosOuter)
        : cosOuter
      if (cosInner < cosOuter) cosInner = cosOuter
      range = base.lampRange
      if (record.range !== undefined) {
        if (!Number.isFinite(record.range) || !(record.range > 0)) {
          drop('shaft range override must be finite and > 0')
          continue
        }
        if (record.range < range) {
          range = record.range
        } else if (record.range > range) {
          warnings.push(
            `volume "${id}": shaft range override ${record.range} exceeds lamp range ${range}; clamped to lamp range`,
          )
        }
      }
    } else {
      const apexTuple = vec3FromRecord(record.apex) ?? vec3FromRecord(record.center)
      const dirTuple = vec3FromRecord(record.direction)
      if (apexTuple === null) {
        drop('cone apex (or center alias) must be finite')
        continue
      }
      if (dirTuple === null || Math.hypot(...dirTuple) <= 1e-12) {
        drop('cone direction must be finite and nonzero')
        continue
      }
      if (record.range === undefined || !Number.isFinite(record.range) || !(record.range > 0)) {
        drop('cone range must be finite and > 0')
        continue
      }
      apex = apexTuple
      direction = normalizeTuple(dirTuple, [0, 0, -1])
      const outerDeg =
        record.outerAngleDegrees !== undefined && Number.isFinite(record.outerAngleDegrees)
          ? Math.min(LOCAL_FOG_OUTER_ANGLE_MAX_DEGREES, Math.max(0, record.outerAngleDegrees))
          : LOCAL_FOG_OUTER_ANGLE_DEFAULT_DEGREES
      outerRad = (outerDeg * Math.PI) / 180
      cosOuter = Math.cos(outerRad)
      cosInner = cosOuter
      range = Math.min(record.range, LOCAL_FOG_RANGE_MAX)
    }
    accepted.push({
      ...base,
      center: apex,
      halfExtents: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      radius: 0,
      direction,
      range,
      outerAngleRadians: outerRad,
      cosOuter,
      cosInner,
      tanOuter: Math.tan(outerRad),
      lampDerived,
    })
  }

  // Four-volume budget: first valid authored volumes win (R03/R08 style).
  if (accepted.length > MAX_LOCAL_FOG_VOLUMES) {
    warnings.push(
      `${accepted.length} valid local fog volumes exceed the bounded budget (${MAX_LOCAL_FOG_VOLUMES} local volumes); extras dropped`,
    )
    diagnostics.push(LOCAL_FOG_BUDGET_EXCEEDED)
    for (const extra of accepted.splice(MAX_LOCAL_FOG_VOLUMES)) {
      dropped.push({
        id: extra.id,
        kind: extra.kind,
        reason: `local volume budget exceeded (${MAX_LOCAL_FOG_VOLUMES}); not rendered`,
      })
    }
  }

  if (accepted.length === 0) return finish(null, 0)

  const plan: ResolvedLocalFogPlan = {
    volumes: accepted,
    maxSamplesPerRay: Math.min(
      LOCAL_FOG_MAX_SAMPLES_PER_RAY,
      Math.max(
        0,
        Math.round(
          config.maxSamplesPerRay !== undefined && Number.isFinite(config.maxSamplesPerRay)
            ? config.maxSamplesPerRay
            : LOCAL_FOG_DEFAULT_MAX_SAMPLES,
        ),
      ),
    ),
    tier: config.tier === 'analytic' ? 'analytic' : 'marched',
    levels: clampLevels(config.levels ?? LOCAL_FOG_LEVELS_DEFAULT, LOCAL_FOG_LEVELS_DEFAULT),
    orderedStrength: clampRange(
      config.orderedStrength ?? LOCAL_FOG_ORDERED_STRENGTH_DEFAULT,
      0,
      1,
      LOCAL_FOG_ORDERED_STRENGTH_DEFAULT,
    ),
    // Report is attached by finish().
    report: undefined as unknown as LocalFogResolutionReport,
  }
  return finish(plan, accepted.length)
}

/** Bounded inspection summary of a resolved plan (null when inactive). */
export function localFogSummary(
  plan: ResolvedLocalFogPlan | null,
): Readonly<Record<string, unknown>> | null {
  if (plan === null) return null
  return {
    active: true,
    volumeCount: plan.volumes.length,
    maxVolumes: MAX_LOCAL_FOG_VOLUMES,
    maxSamplesPerRay: plan.maxSamplesPerRay,
    tier: plan.tier,
    levels: plan.levels,
    orderedStrength: plan.orderedStrength,
    volumes: plan.volumes.map((v) => ({
      id: v.id,
      kind: v.kind,
      density: v.density,
      softness: v.softness,
      scattering: v.scattering,
      shaft: v.lampDerived,
      lightId: v.lightId,
      tintLinear: [...v.tintLinear],
      tintFromLamp: v.tintFromLamp,
      noiseScale: v.noiseScale,
      noiseAmount: v.noiseAmount,
      ...(v.kind === 'cone'
        ? { range: v.range, outerAngleDegrees: (v.outerAngleRadians * 180) / Math.PI }
        : v.kind === 'sphere'
          ? { radius: v.radius }
          : { halfExtents: [...v.halfExtents] }),
    })),
    report: {
      requestedCount: plan.report.requestedCount,
      acceptedCount: plan.report.acceptedCount,
      droppedCount: plan.report.dropped.length,
      warnings: [...plan.report.warnings],
      diagnostics: [...plan.report.diagnostics],
    },
  }
}

/** Deep-copy one authored volume record (present fields only). */
export function cloneLocalFogVolumeRecord(
  record: LocalFogVolumeRecord,
): LocalFogVolumeRecord {
  return {
    id: record.id,
    kind: record.kind,
    ...(record.enabled === undefined ? {} : { enabled: record.enabled }),
    ...(record.density === undefined ? {} : { density: record.density }),
    ...(record.softness === undefined ? {} : { softness: record.softness }),
    ...(record.tint === undefined ? {} : { tint: [...record.tint] as [number, number, number] }),
    ...(record.scattering === undefined ? {} : { scattering: record.scattering }),
    ...(record.noiseScale === undefined ? {} : { noiseScale: record.noiseScale }),
    ...(record.noiseAmount === undefined ? {} : { noiseAmount: record.noiseAmount }),
    ...(record.driftX === undefined ? {} : { driftX: record.driftX }),
    ...(record.driftY === undefined ? {} : { driftY: record.driftY }),
    ...(record.driftZ === undefined ? {} : { driftZ: record.driftZ }),
    ...(record.center === undefined ? {} : { center: { ...record.center } }),
    ...(record.halfExtents === undefined ? {} : { halfExtents: { ...record.halfExtents } }),
    ...(record.rotation === undefined ? {} : { rotation: { ...record.rotation } }),
    ...(record.radius === undefined ? {} : { radius: record.radius }),
    ...(record.apex === undefined ? {} : { apex: { ...record.apex } }),
    ...(record.direction === undefined ? {} : { direction: { ...record.direction } }),
    ...(record.outerAngleDegrees === undefined
      ? {}
      : { outerAngleDegrees: record.outerAngleDegrees }),
    ...(record.range === undefined ? {} : { range: record.range }),
    ...(record.lightId === undefined ? {} : { lightId: record.lightId }),
  }
}

/** Deep-copy a whole config (volumes cloned; caller arrays never aliased). */
export function cloneLocalFogVolumesConfig(
  config: LocalFogVolumesConfig,
): LocalFogVolumesConfig {
  return {
    ...(config.enabled === undefined ? {} : { enabled: config.enabled }),
    ...(config.volumes === undefined
      ? {}
      : { volumes: config.volumes.map(cloneLocalFogVolumeRecord) }),
    ...(config.maxSamplesPerRay === undefined
      ? {}
      : { maxSamplesPerRay: config.maxSamplesPerRay }),
    ...(config.tier === undefined ? {} : { tier: config.tier }),
    ...(config.levels === undefined ? {} : { levels: config.levels }),
    ...(config.orderedStrength === undefined
      ? {}
      : { orderedStrength: config.orderedStrength }),
  }
}

// ---------------------------------------------------------------------------
// Geometry: ray intervals, inside test, edge factor, noise density
// ---------------------------------------------------------------------------

export interface LocalFogRayInterval {
  readonly start: number
  readonly end: number
  readonly length: number
}

function toTupleObj(value: LocalFogVec3): Vec3Tuple | null {
  const t: Vec3Tuple = [value.x, value.y, value.z]
  return t.every((c) => Number.isFinite(c)) ? t : null
}

function pointInsideCone(
  volume: ResolvedLocalFogVolume,
  p: Vec3Tuple,
): boolean {
  const rel: Vec3Tuple = [
    p[0] - volume.center[0]!,
    p[1] - volume.center[1]!,
    p[2] - volume.center[2]!,
  ]
  const axial = rel[0]! * volume.direction[0]! + rel[1]! * volume.direction[1]! + rel[2]! * volume.direction[2]!
  if (!(axial >= 0) || axial > volume.range) return false
  if (!(volume.tanOuter > 0)) return axial <= 1e-12
  const radial2 = Math.max(0, rel[0]! * rel[0]! + rel[1]! * rel[1]! + rel[2]! * rel[2]! - axial * axial)
  const limit = axial * volume.tanOuter
  return radial2 <= limit * limit + 1e-12
}

/** True when a world point lies inside (or on) the resolved volume. */
export function localFogPointInsideVolume(
  volume: ResolvedLocalFogVolume,
  point: LocalFogVec3,
): boolean {
  const p = toTupleObj(point)
  if (p === null) return false
  if (volume.kind === 'sphere') {
    return dist3(p, volume.center) <= volume.radius + 1e-12
  }
  if (volume.kind === 'box') {
    const rel: Vec3Tuple = [
      p[0] - volume.center[0]!,
      p[1] - volume.center[1]!,
      p[2] - volume.center[2]!,
    ]
    const local = rotateByInverseQuatTuple(volume.quaternion, rel)
    return (
      Math.abs(local[0]!) <= volume.halfExtents[0]! + 1e-12 &&
      Math.abs(local[1]!) <= volume.halfExtents[1]! + 1e-12 &&
      Math.abs(local[2]!) <= volume.halfExtents[2]! + 1e-12
    )
  }
  return pointInsideCone(volume, p)
}

function edgeFromNormalized(q: number, softness: number): number {
  if (!(q <= 1)) return 0
  if (!(softness > 0)) return 1
  const lo = Math.max(0, 1 - softness)
  return 1 - smoothstepUnit((q - lo) / softness)
}

/** Boundary taper in [0, 1] at a world point (1 deep inside / hard edge). */
export function localFogEdgeFactor(
  volume: ResolvedLocalFogVolume,
  point: LocalFogVec3,
): number {
  const p = toTupleObj(point)
  if (p === null) return 0
  const s = volume.softness
  if (volume.kind === 'sphere') {
    if (!(volume.radius > 0)) return 0
    return edgeFromNormalized(dist3(p, volume.center) / volume.radius, s)
  }
  if (volume.kind === 'box') {
    const rel: Vec3Tuple = [
      p[0] - volume.center[0]!,
      p[1] - volume.center[1]!,
      p[2] - volume.center[2]!,
    ]
    const local = rotateByInverseQuatTuple(volume.quaternion, rel)
    const q = Math.max(
      Math.abs(local[0]!) / Math.max(volume.halfExtents[0]!, 1e-12),
      Math.abs(local[1]!) / Math.max(volume.halfExtents[1]!, 1e-12),
      Math.abs(local[2]!) / Math.max(volume.halfExtents[2]!, 1e-12),
    )
    return edgeFromNormalized(q, s)
  }
  // Cone: radial taper × far-cap axial taper.
  const rel: Vec3Tuple = [
    p[0] - volume.center[0]!,
    p[1] - volume.center[1]!,
    p[2] - volume.center[2]!,
  ]
  const axial =
    rel[0]! * volume.direction[0]! +
    rel[1]! * volume.direction[1]! +
    rel[2]! * volume.direction[2]!
  if (!(axial >= 0) || axial > volume.range || !(volume.range > 0)) return 0
  const radial2 = Math.max(0, rel[0]! * rel[0]! + rel[1]! * rel[1]! + rel[2]! * rel[2]! - axial * axial)
  let radialFactor = 1
  if (volume.tanOuter > 0) {
    const limit = axial * volume.tanOuter
    const q = limit > 1e-12 ? Math.sqrt(radial2) / limit : radial2 > 1e-18 ? 2 : 0
    radialFactor = edgeFromNormalized(q, s)
  } else if (radial2 > 1e-18) {
    radialFactor = 0
  }
  const axialFactor = edgeFromNormalized(axial / volume.range, s)
  return radialFactor * axialFactor
}

/** Deterministic lattice hash in [0, 1) (mirrored by the GLSL hash). */
export function localFogHash(ix: number, iy: number, iz: number): number {
  const v = Math.sin(ix * 127.1 + iy * 311.7 + iz * 74.7) * 43758.5453123
  return v - Math.floor(v)
}

function smoothWeights(f: number): number {
  return f * f * (3 - 2 * f)
}

/**
 * World-anchored value noise in [0, 1] at a world point, drifted by
 * `drift · timeSeconds` (explicit timeline time). Lattice cell size is
 * `noiseScale` meters; trilinear interpolation with smoothstep weights.
 */
export function localFogNoise01(input: {
  readonly point: LocalFogVec3
  readonly timeSeconds?: number
  readonly drift?: readonly [number, number, number]
  readonly noiseScale?: number
}): number {
  const p = toTupleObj(input.point)
  if (p === null) return 0
  const scale = positiveClamped(
    input.noiseScale,
    LOCAL_FOG_NOISE_SCALE_MIN,
    LOCAL_FOG_NOISE_SCALE_MAX,
    LOCAL_FOG_NOISE_SCALE_DEFAULT,
  )
  const time = Number.isFinite(input.timeSeconds) ? input.timeSeconds! : 0
  const drift = input.drift ?? ([0, 0, 0] as Vec3Tuple)
  const gx = (p[0]! - drift[0]! * time) / scale
  const gy = (p[1]! - drift[1]! * time) / scale
  const gz = (p[2]! - drift[2]! * time) / scale
  if (!Number.isFinite(gx) || !Number.isFinite(gy) || !Number.isFinite(gz)) return 0
  const ix = Math.floor(gx)
  const iy = Math.floor(gy)
  const iz = Math.floor(gz)
  const fx = gx - ix
  const fy = gy - iy
  const fz = gz - iz
  const ux = smoothWeights(fx)
  const uy = smoothWeights(fy)
  const uz = smoothWeights(fz)
  const c000 = localFogHash(ix, iy, iz)
  const c100 = localFogHash(ix + 1, iy, iz)
  const c010 = localFogHash(ix, iy + 1, iz)
  const c110 = localFogHash(ix + 1, iy + 1, iz)
  const c001 = localFogHash(ix, iy, iz + 1)
  const c101 = localFogHash(ix + 1, iy, iz + 1)
  const c011 = localFogHash(ix, iy + 1, iz + 1)
  const c111 = localFogHash(ix + 1, iy + 1, iz + 1)
  const x00 = c000 + (c100 - c000) * ux
  const x10 = c010 + (c110 - c010) * ux
  const x01 = c001 + (c101 - c001) * ux
  const x11 = c011 + (c111 - c011) * ux
  const y0 = x00 + (x10 - x00) * uy
  const y1 = x01 + (x11 - x01) * uy
  return Math.min(1, Math.max(0, y0 + (y1 - y0) * uz))
}

/** Extinction density (1/meters) of one volume at a world point/time. */
export function localFogDensityAt(
  volume: ResolvedLocalFogVolume,
  point: LocalFogVec3,
  timeSeconds = 0,
): number {
  if (!(volume.density > 0)) return 0
  const edge = localFogEdgeFactor(volume, point)
  if (!(edge > 0)) return 0
  const noise =
    volume.noiseAmount > 0
      ? localFogNoise01({
          point,
          timeSeconds,
          drift: volume.drift,
          noiseScale: volume.noiseScale,
        })
      : 0.5
  const modulation = 1 - volume.noiseAmount + volume.noiseAmount * noise
  return Math.max(0, volume.density * modulation * edge)
}

/**
 * Ray interval of one volume clipped to `[tMin, tMax]` (meters along
 * the **unit** ray `direction`; the direction is normalised here).
 * Inside-camera entry clamps to `tMin` (0 by default). Returns null
 * when the ray misses or the clipped interval is empty.
 */
export function localFogVolumeRayInterval(
  volume: ResolvedLocalFogVolume,
  origin: LocalFogVec3,
  direction: LocalFogVec3,
  tMin = 0,
  tMax = Number.POSITIVE_INFINITY,
): LocalFogRayInterval | null {
  const o = toTupleObj(origin)
  const dRaw = toTupleObj(direction)
  if (o === null || dRaw === null) return null
  const dLen = Math.hypot(...dRaw)
  if (!Number.isFinite(dLen) || dLen <= 1e-12) return null
  const d: Vec3Tuple = [dRaw[0]! / dLen, dRaw[1]! / dLen, dRaw[2]! / dLen]
  const lo = Number.isFinite(tMin) ? Math.max(0, tMin) : 0
  const hi = Number.isFinite(tMax) ? Math.max(lo, tMax) : Number.POSITIVE_INFINITY

  let t0 = Number.NEGATIVE_INFINITY
  let t1 = Number.POSITIVE_INFINITY

  if (volume.kind === 'sphere') {
    const oc: Vec3Tuple = [
      o[0]! - volume.center[0]!,
      o[1]! - volume.center[1]!,
      o[2]! - volume.center[2]!,
    ]
    const b = oc[0]! * d[0]! + oc[1]! * d[1]! + oc[2]! * d[2]!
    const c = oc[0]! * oc[0]! + oc[1]! * oc[1]! + oc[2]! * oc[2]! - volume.radius * volume.radius
    const disc = b * b - c
    if (disc < 0 || !(volume.radius > 0)) return null
    const sq = Math.sqrt(disc)
    t0 = -b - sq
    t1 = -b + sq
  } else if (volume.kind === 'box') {
    const rel: Vec3Tuple = [
      o[0]! - volume.center[0]!,
      o[1]! - volume.center[1]!,
      o[2]! - volume.center[2]!,
    ]
    const lo3 = rotateByInverseQuatTuple(volume.quaternion, rel)
    const ld = rotateByInverseQuatTuple(volume.quaternion, d)
    t0 = Number.NEGATIVE_INFINITY
    t1 = Number.POSITIVE_INFINITY
    for (let axis = 0; axis < 3; axis++) {
      const half = volume.halfExtents[axis]!
      if (!(half > 0)) return null
      const oo = lo3[axis]!
      const dd = ld[axis]!
      if (Math.abs(dd) < 1e-15) {
        if (oo < -half || oo > half) return null
        continue
      }
      let ta = (-half - oo) / dd
      let tb = (half - oo) / dd
      if (ta > tb) {
        const tmp = ta
        ta = tb
        tb = tmp
      }
      if (ta > t0) t0 = ta
      if (tb < t1) t1 = tb
      if (t0 > t1) return null
    }
  } else {
    // Cone: candidate-boundary midpoint method (convex volume ⇒ one
    // interval; status can only change at the quadratic roots or the
    // axial planes s=0 / s=range).
    if (!(volume.tanOuter > 0) || !(volume.range > 0)) return null
    const apex = volume.center
    const axis = volume.direction
    const oc: Vec3Tuple = [o[0]! - apex[0]!, o[1]! - apex[1]!, o[2]! - apex[2]!]
    const a = d[0]! * axis[0]! + d[1]! * axis[1]! + d[2]! * axis[2]!
    const cAxial = oc[0]! * axis[0]! + oc[1]! * axis[1]! + oc[2]! * axis[2]!
    const cos2 = volume.cosOuter * volume.cosOuter
    if (!(cos2 > 1e-15)) return null
    const invCos2 = 1 / cos2
    const qa = 1 - a * a * invCos2
    const qb = 2 * ((oc[0]! * d[0]! + oc[1]! * d[1]! + oc[2]! * d[2]!) - cAxial * a * invCos2)
    const qc =
      oc[0]! * oc[0]! + oc[1]! * oc[1]! + oc[2]! * oc[2]! - cAxial * cAxial * invCos2
    const crit: number[] = []
    if (Math.abs(qa) > 1e-15) {
      const disc = qb * qb - 4 * qa * qc
      if (disc >= 0) {
        const sq = Math.sqrt(disc)
        crit.push((-qb - sq) / (2 * qa), (-qb + sq) / (2 * qa))
      }
    } else if (Math.abs(qb) > 1e-15) {
      crit.push(-qc / qb)
    }
    if (Math.abs(a) > 1e-15) {
      crit.push(-cAxial / a, (volume.range - cAxial) / a)
    }
    if (crit.length === 0) return null
    const bounds = [lo, hi, ...crit.filter((v) => Number.isFinite(v))]
    bounds.sort((x, y) => x - y)
    // Dedupe exact (shared planes/roots are bit-identical computations).
    const uniq: number[] = []
    for (const v of bounds) {
      if (uniq.length === 0 || v !== uniq[uniq.length - 1]) uniq.push(v)
    }
    let start = Number.POSITIVE_INFINITY
    let end = Number.NEGATIVE_INFINITY
    for (let i = 0; i + 1 < uniq.length; i++) {
      const mid = 0.5 * (uniq[i]! + uniq[i + 1]!)
      if (!Number.isFinite(mid)) continue
      const p: Vec3Tuple = [o[0]! + d[0]! * mid, o[1]! + d[1]! * mid, o[2]! + d[2]! * mid]
      if (pointInsideCone(volume, p)) {
        if (uniq[i]! < start) start = uniq[i]!
        if (uniq[i + 1]! > end) end = uniq[i + 1]!
      }
    }
    // Ray origin inside the volume: interval begins before the first
    // boundary — the first uniq entry is `lo`, handled above unless lo
    // itself lies past every boundary (fully inside test handles it).
    if (!Number.isFinite(start) || !(end > start)) return null
    t0 = start
    t1 = end
  }

  const start = Math.max(t0, lo)
  const end = Math.min(t1, hi)
  if (!(end > start)) return null
  return { start, end, length: end - start }
}

// ---------------------------------------------------------------------------
// Lamp contexts (R08 scattering reuse; no second shadow query)
// ---------------------------------------------------------------------------

export interface LocalFogLampContext {
  readonly slot: ResolvedTypedLocalLight
  readonly lamp: SpotShadowLamp
  readonly atlas: SpotShadowAtlas | null
  readonly sampling?: SpotShadowSamplingParams
}

/** Build one lamp context from an evaluated spot slot (+ atlas/sampling). */
export function buildLocalFogLampContext(
  slot: ResolvedTypedLocalLight,
  atlas: SpotShadowAtlas | null,
  sampling?: SpotShadowSamplingParams,
): LocalFogLampContext {
  return {
    slot,
    lamp: spotShadowLampFromLocal(slot),
    atlas,
    ...(sampling === undefined ? {} : { sampling }),
  }
}

/** Contexts for every spot slot, keyed by light id (non-spots skipped). */
export function localFogLampContexts(
  locals: readonly ResolvedTypedLocalLight[],
  atlas: SpotShadowAtlas | null,
  sampling?: SpotShadowSamplingParams,
): Map<string, LocalFogLampContext> {
  const map = new Map<string, LocalFogLampContext>()
  for (const slot of locals) {
    if (slot.kind !== 'spot') continue
    if (!map.has(slot.id)) map.set(slot.id, buildLocalFogLampContext(slot, atlas, sampling))
  }
  return map
}

// ---------------------------------------------------------------------------
// Ray evaluation: elementary intervals, bounded march, analytic fallback
// ---------------------------------------------------------------------------

export interface LocalFogRaySegment {
  readonly volumeId: string
  readonly kind: LocalFogVolumeKind
  readonly start: number
  readonly end: number
  readonly length: number
  readonly opticalDepth: number
}

export interface LocalFogRayResult {
  /** `exp(-Στ)` from the march product (0 when fully extinct). */
  readonly transmittance: number
  /** Continuous coverage `1 − transmittance`. */
  readonly continuousCoverage: number
  /** Capped total optical depth (R06 bound, {@link ORDERED_FOG_MAX_TAU}). */
  readonly opticalDepth: number
  /** Uncapped summed optical depth actually marched. */
  readonly summedOpticalDepth: number
  /** Premultiplied inscattered colour averaged in ray order (linear). */
  readonly inscattered: readonly [number, number, number]
  /** Per-volume clipped segments in ray order (start-sorted). */
  readonly segments: readonly LocalFogRaySegment[]
  /** Marched steps actually taken (≤ the per-ray budget). */
  readonly samplesUsed: number
  readonly marchedIntervals: number
  readonly analyticIntervals: number
  readonly diagnostics: readonly string[]
}

function addDiagnostic(list: string[], code: string): void {
  if (!list.includes(code)) list.push(code)
}

interface EffectiveConeGeometry {
  readonly center: Vec3Tuple
  readonly direction: Vec3Tuple
  readonly range: number
  readonly outerAngleRadians: number
  readonly cosOuter: number
  readonly cosInner: number
  readonly tanOuter: number
}

/** Shaft geometry from the *current* context slot when present (aim follows). */
function effectiveCone(
  volume: ResolvedLocalFogVolume,
  ctx: LocalFogLampContext | undefined,
): EffectiveConeGeometry {
  const baseGeo: EffectiveConeGeometry = {
    center: [volume.center[0]!, volume.center[1]!, volume.center[2]!],
    direction: [volume.direction[0]!, volume.direction[1]!, volume.direction[2]!],
    range: volume.range,
    outerAngleRadians: volume.outerAngleRadians,
    cosOuter: volume.cosOuter,
    cosInner: volume.cosInner,
    tanOuter: volume.tanOuter,
  }
  if (ctx === undefined || !volume.lampDerived) return baseGeo
  const slot = ctx.slot
  const outer =
    slot.outerAngleRadians !== undefined && Number.isFinite(slot.outerAngleRadians)
      ? Math.min(slot.outerAngleRadians, Math.PI / 2 - 1e-6)
      : slot.cosOuter !== undefined && Number.isFinite(slot.cosOuter)
        ? Math.acos(Math.min(1, Math.max(-1, slot.cosOuter)))
        : volume.outerAngleRadians
  const cosOuter =
    slot.cosOuter !== undefined && Number.isFinite(slot.cosOuter)
      ? clampRange(slot.cosOuter, -1, 1, volume.cosOuter)
      : Math.cos(outer)
  const cosInner =
    slot.cosInner !== undefined && Number.isFinite(slot.cosInner)
      ? clampRange(slot.cosInner, -1, 1, cosOuter)
      : cosOuter
  const slotRange = Number.isFinite(slot.range) && slot.range > 0 ? slot.range : volume.range
  // Range-increase guard (R07 wiring review minor): `volume.range`
  // is the resolve-time range — an authored truncation below the
  // snapshot lamp range (`lampRange`), or the snapshot lamp range
  // itself when no truncation was authored. An authored truncation
  // stays a truncation (clamped to the live slot range); a snapshot-
  // range volume must follow a later lamp-range increase instead of
  // being pinned to the snapshot by the min() below. (The viewport
  // additionally re-resolves the plan per frame; this keeps the CPU
  // context path correct between re-resolves.)
  const authoredTruncation =
    volume.lampRange > 0 && volume.range > 0 && volume.range < volume.lampRange
      ? volume.range
      : undefined
  return {
    center: [slot.position[0]!, slot.position[1]!, slot.position[2]!],
    direction: normalizeTuple(
      [slot.direction[0]!, slot.direction[1]!, slot.direction[2]!],
      baseGeo.direction,
    ),
    range:
      authoredTruncation !== undefined
        ? Math.min(authoredTruncation, slotRange)
        : slotRange,
    outerAngleRadians: Math.max(0, outer),
    cosOuter,
    cosInner: Math.max(cosInner, cosOuter),
    tanOuter: Math.tan(Math.max(0, outer)),
  }
}

function intervalForVolume(
  volume: ResolvedLocalFogVolume,
  geo: EffectiveConeGeometry | null,
  origin: LocalFogVec3,
  dirUnit: Vec3Tuple,
  lo: number,
  hi: number,
): LocalFogRayInterval | null {
  if (volume.kind !== 'cone' || geo === null) {
    return localFogVolumeRayInterval(volume, origin, { x: dirUnit[0]!, y: dirUnit[1]!, z: dirUnit[2]! }, lo, hi)
  }
  const effective: ResolvedLocalFogVolume = {
    ...volume,
    center: geo.center,
    direction: geo.direction,
    range: geo.range,
    outerAngleRadians: geo.outerAngleRadians,
    cosOuter: geo.cosOuter,
    cosInner: geo.cosInner,
    tanOuter: geo.tanOuter,
  }
  return localFogVolumeRayInterval(
    effective,
    origin,
    { x: dirUnit[0]!, y: dirUnit[1]!, z: dirUnit[2]! },
    lo,
    hi,
  )
}

/**
 * Evaluate local fog along one camera ray. `depth` is the opaque
 * surface distance in meters, or null for empty depth (full finite
 * segments). `clearDistance` clips segment starts (pass the R06
 * record's clear distance to share the global visible interval).
 * Lamp-bound scattering gates through the supplied contexts' R08
 * evaluations; a missing context falls back to snapshot cone gating
 * with {@link LOCAL_FOG_LAMP_CONTEXT_MISSING}. Pure and deterministic:
 * identical inputs (including explicit `timeSeconds`) are bit-identical
 * on every call.
 */
export function evaluateLocalFogRay(input: {
  readonly plan: ResolvedLocalFogPlan
  readonly camera: LocalFogVec3
  readonly direction: LocalFogVec3
  readonly depth: number | null
  readonly clearDistance?: number
  readonly timeSeconds?: number
  readonly lampContexts?: ReadonlyMap<string, LocalFogLampContext>
  readonly maxSamplesPerRay?: number
  readonly tier?: LocalFogTier
}): LocalFogRayResult {
  const plan = input.plan
  const diagnostics: string[] = []
  const cam = toTupleObj(input.camera)
  const dirRaw = toTupleObj(input.direction)
  const zeroSegments: LocalFogRaySegment[] = []
  const makeZero = (): LocalFogRayResult => ({
    transmittance: 1,
    continuousCoverage: 0,
    opticalDepth: 0,
    summedOpticalDepth: 0,
    inscattered: [0, 0, 0],
    segments: zeroSegments,
    samplesUsed: 0,
    marchedIntervals: 0,
    analyticIntervals: 0,
    diagnostics,
  })
  if (cam === null || dirRaw === null) return makeZero()
  const dirLen = Math.hypot(...dirRaw)
  if (!Number.isFinite(dirLen) || dirLen <= 1e-12) return makeZero()
  const dir: Vec3Tuple = [dirRaw[0]! / dirLen, dirRaw[1]! / dirLen, dirRaw[2]! / dirLen]
  const clear = Number.isFinite(input.clearDistance) ? Math.max(0, input.clearDistance!) : 0
  const depth =
    input.depth === null || !Number.isFinite(input.depth)
      ? Number.POSITIVE_INFINITY
      : Math.max(0, input.depth)
  if (!(depth > clear)) return makeZero()
  const time = Number.isFinite(input.timeSeconds) ? input.timeSeconds! : 0
  const tier: LocalFogTier = input.tier ?? plan.tier
  const budget = Math.min(
    LOCAL_FOG_MAX_SAMPLES_PER_RAY,
    Math.max(
      0,
      Math.round(
        input.maxSamplesPerRay !== undefined && Number.isFinite(input.maxSamplesPerRay)
          ? input.maxSamplesPerRay
          : plan.maxSamplesPerRay,
      ),
    ),
  )

  // 1. Per-volume clipped segments (effective shaft geometry from contexts).
  interface SegWork {
    readonly volume: ResolvedLocalFogVolume
    readonly geo: EffectiveConeGeometry | null
    readonly interval: LocalFogRayInterval
    readonly ctx: LocalFogLampContext | undefined
    opticalDepth: number
  }
  const segs: SegWork[] = []
  for (const volume of plan.volumes) {
    const ctx =
      volume.lightId === null ? undefined : input.lampContexts?.get(volume.lightId)
    const geo = volume.kind === 'cone' ? effectiveCone(volume, ctx) : null
    const interval = intervalForVolume(volume, geo, input.camera, dir, clear, depth)
    if (interval !== null) {
      segs.push({ volume, geo, interval, ctx, opticalDepth: 0 })
    }
  }
  if (segs.length === 0) return makeZero()

  const rayOrigin: LocalFogVec3 = input.camera
  const pointAt = (t: number): LocalFogVec3 => ({
    x: rayOrigin.x + dir[0]! * t,
    y: rayOrigin.y + dir[1]! * t,
    z: rayOrigin.z + dir[2]! * t,
  })

  // Source colour (before σ weighting) of one volume at a point.
  const sourceAt = (
    seg: SegWork,
    point: LocalFogVec3,
  ): readonly [number, number, number] => {
    const vol = seg.volume
    let base: readonly [number, number, number]
    if (vol.tintFromLamp && seg.ctx !== undefined) {
      const c = seg.ctx.slot.color
      const inten = Number.isFinite(seg.ctx.slot.intensity) && seg.ctx.slot.intensity > 0
        ? seg.ctx.slot.intensity
        : 0
      base = [c[0]! * inten, c[1]! * inten, c[2]! * inten]
    } else if (vol.tintFromLamp) {
      base = [
        vol.tintLinear[0] * vol.lampIntensity,
        vol.tintLinear[1] * vol.lampIntensity,
        vol.tintLinear[2] * vol.lampIntensity,
      ]
    } else {
      base = vol.tintLinear
    }
    let gate = 1
    if (vol.lightId !== null) {
      const p: Vec3Tuple = [point.x, point.y, point.z]
      if (seg.ctx !== undefined) {
        const slot = seg.ctx.slot
        // R08 reuse (density term disabled — the march owns extinction).
        const res = evaluateSpotShadowScattering(seg.ctx.atlas, seg.ctx.lamp, {
          point: { x: point.x, y: point.y, z: point.z },
          cosInner: slot.cosInner ?? vol.lampCosInner,
          cosOuter: slot.cosOuter ?? vol.lampCosOuter,
          density: 0,
          ...(seg.ctx.sampling === undefined ? {} : { sampling: seg.ctx.sampling }),
        }, seg.ctx.sampling)
        if (res.diagnostic !== undefined) addDiagnostic(diagnostics, res.diagnostic)
        const dLamp = dist3(p, slot.position)
        const rangeAtten = typedLightRangeAttenuation(dLamp, slot.range)
        gate = res.factor * rangeAtten
      } else {
        addDiagnostic(diagnostics, LOCAL_FOG_LAMP_CONTEXT_MISSING)
        const toP: Vec3Tuple = [
          p[0]! - vol.lampPosition[0]!,
          p[1]! - vol.lampPosition[1]!,
          p[2]! - vol.lampPosition[2]!,
        ]
        const dLamp = Math.hypot(...toP)
        const cosTheta =
          dLamp > 1e-9
            ? (toP[0]! * vol.lampDirection[0]! +
                toP[1]! * vol.lampDirection[1]! +
                toP[2]! * vol.lampDirection[2]!) /
              dLamp
            : 1
        gate =
          spotConeWeight(cosTheta, vol.lampCosInner, vol.lampCosOuter) *
          typedLightRangeAttenuation(dLamp, vol.lampRange > 0 ? vol.lampRange : 1e-9)
      }
    }
    const k = vol.scattering * gate
    return [base[0]! * k, base[1]! * k, base[2]! * k]
  }

  // Density of a segment's volume at a point (effective cone geometry).
  const densitySegAt = (seg: SegWork, point: LocalFogVec3): number => {
    if (seg.volume.kind !== 'cone' || seg.geo === null) {
      return localFogDensityAt(seg.volume, point, time)
    }
    const effective: ResolvedLocalFogVolume = {
      ...seg.volume,
      center: seg.geo.center,
      direction: seg.geo.direction,
      range: seg.geo.range,
      outerAngleRadians: seg.geo.outerAngleRadians,
      cosOuter: seg.geo.cosOuter,
      cosInner: seg.geo.cosInner,
      tanOuter: seg.geo.tanOuter,
    }
    return localFogDensityAt(effective, point, time)
  }

  // 2. Elementary intervals from sorted breakpoints, in ray order.
  const bpSet = new Set<number>()
  for (const seg of segs) {
    bpSet.add(seg.interval.start)
    bpSet.add(seg.interval.end)
  }
  const bps = [...bpSet].sort((x, y) => x - y)
  interface Elem {
    readonly a: number
    readonly b: number
    readonly active: SegWork[]
  }
  const elems: Elem[] = []
  for (let i = 0; i + 1 < bps.length; i++) {
    const a = bps[i]!
    const b = bps[i + 1]!
    if (!(b - a > 1e-12)) continue
    const mid = 0.5 * (a + b)
    const active = segs.filter(
      (seg) => mid >= seg.interval.start && mid <= seg.interval.end,
    )
    if (active.length > 0) elems.push({ a, b, active })
  }
  if (elems.length === 0) return makeZero()

  // 3. Proportional deterministic step allocation (budget across intervals).
  const totalLen = elems.reduce((sum, e) => sum + (e.b - e.a), 0)
  const alloc: number[] = elems.map(() => 0)
  const analyticTier = tier === 'analytic' || budget <= 0
  if (!analyticTier && totalLen > 0) {
    let assigned = 0
    const fracs: Array<{ index: number; frac: number }> = []
    for (let i = 0; i < elems.length; i++) {
      const raw = (budget * (elems[i]!.b - elems[i]!.a)) / totalLen
      const baseSteps = Math.floor(raw)
      alloc[i] = baseSteps
      assigned += baseSteps
      fracs.push({ index: i, frac: raw - baseSteps })
    }
    // Largest remainder first; ties to the earlier (nearer) interval.
    fracs.sort((x, y) => (y.frac !== x.frac ? y.frac - x.frac : x.index - y.index))
    let remaining = budget - assigned
    for (const entry of fracs) {
      if (remaining <= 0) break
      alloc[entry.index] = alloc[entry.index]! + 1
      remaining -= 1
    }
  }

  // 4. March (or analytic midpoint) each elementary interval in ray order.
  let transmittanceCursor = 1
  const inscatter: Vec3Tuple = [0, 0, 0]
  let summedTau = 0
  let samplesUsed = 0
  let marchedIntervals = 0
  let analyticIntervals = 0

  const integrateSub = (segGroup: SegWork[], tMid: number, len: number): void => {
    const point = pointAt(tMid)
    let sigma = 0
    const numer: Vec3Tuple = [0, 0, 0]
    for (const seg of segGroup) {
      const d = densitySegAt(seg, point)
      if (!(d > 0)) continue
      const src = sourceAt(seg, point)
      sigma += d
      numer[0]! += d * src[0]!
      numer[1]! += d * src[1]!
      numer[2]! += d * src[2]!
      seg.opticalDepth += d * len
    }
    if (!(sigma > 0) || !(len > 0)) return
    const tauSub = sigma * len
    summedTau += tauSub
    const absorb = 1 - Math.exp(-tauSub)
    if (absorb > 0) {
      const w = transmittanceCursor * absorb
      inscatter[0]! += (numer[0]! / sigma) * w
      inscatter[1]! += (numer[1]! / sigma) * w
      inscatter[2]! += (numer[2]! / sigma) * w
    }
    transmittanceCursor *= Math.exp(-tauSub)
  }

  for (let i = 0; i < elems.length; i++) {
    const elem = elems[i]!
    const len = elem.b - elem.a
    const steps = alloc[i]!
    if (steps >= 1) {
      marchedIntervals += 1
      samplesUsed += steps
      const stepLen = len / steps
      for (let sIdx = 0; sIdx < steps; sIdx++) {
        integrateSub(elem.active, elem.a + (sIdx + 0.5) * stepLen, stepLen)
      }
    } else {
      analyticIntervals += 1
      integrateSub(elem.active, 0.5 * (elem.a + elem.b), len)
    }
  }
  if (analyticIntervals > 0) addDiagnostic(diagnostics, LOCAL_FOG_ANALYTIC_FALLBACK)
  if (tier === 'analytic') addDiagnostic(diagnostics, LOCAL_FOG_ANALYTIC_FALLBACK)

  const segments: LocalFogRaySegment[] = [...segs]
    .sort((x, y) =>
      x.interval.start !== y.interval.start
        ? x.interval.start - y.interval.start
        : x.interval.end - y.interval.end,
    )
    .map((seg) => ({
      volumeId: seg.volume.id,
      kind: seg.volume.kind,
      start: seg.interval.start,
      end: seg.interval.end,
      length: seg.interval.length,
      opticalDepth: seg.opticalDepth,
    }))

  return {
    transmittance: transmittanceCursor,
    continuousCoverage: 1 - transmittanceCursor,
    opticalDepth: Math.min(ORDERED_FOG_MAX_TAU, summedTau),
    summedOpticalDepth: summedTau,
    inscattered: [inscatter[0]!, inscatter[1]!, inscatter[2]!],
    segments,
    samplesUsed,
    marchedIntervals,
    analyticIntervals,
    diagnostics,
  }
}

// ---------------------------------------------------------------------------
// Surface composition (R06 ordered coverage + premultiplied preserve)
// ---------------------------------------------------------------------------

export interface LocalFogCompositeResult {
  readonly rgb: [number, number, number]
  readonly alpha: number
  readonly premultiplied: [number, number, number]
  readonly coverage: number
  readonly continuousCoverage: number
  readonly transmittance: number
  readonly effectiveTransmittance: number
}

function finiteChannel(value: number): number {
  return Number.isFinite(value) ? value : 0
}

function sanitizeAlphaValue(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
}

/**
 * Compose one evaluated local-fog ray over a surface fragment:
 * premultiplied, alpha preserved (R06 `'preserve'` semantics —
 * local fog never invents surface coverage). Inscatter scales by
 * `a_mix / a_cont` so both endpoints are exact: no fog → scene
 * verbatim; saturated fog → the marched inscatter colour.
 */
export function applyLocalFogComposite(input: {
  readonly sceneRgb: OrderedFogRgb
  readonly alpha: number
  readonly ray: LocalFogRayResult
  readonly threshold: number
  readonly levels?: number
  readonly orderedStrength?: number
  readonly premultiplied?: boolean
}): LocalFogCompositeResult {
  const aIn = sanitizeAlphaValue(input.alpha)
  const scene: [number, number, number] = [
    finiteChannel(input.sceneRgb[0]),
    finiteChannel(input.sceneRgb[1]),
    finiteChannel(input.sceneRgb[2]),
  ]
  const premultIn: [number, number, number] =
    input.premultiplied === true
      ? scene
      : [scene[0] * aIn, scene[1] * aIn, scene[2] * aIn]
  const aCont = Math.min(1, Math.max(0, input.ray.continuousCoverage))
  const levels = input.levels ?? LOCAL_FOG_LEVELS_DEFAULT
  const strength = input.orderedStrength ?? LOCAL_FOG_ORDERED_STRENGTH_DEFAULT
  const aMix = orderedFogMixedCoverage(aCont, levels, input.threshold, strength)
  const scale = aCont > 1e-15 ? aMix / aCont : 0
  const insc = input.ray.inscattered
  const premultiplied: [number, number, number] = [
    premultIn[0]! * (1 - aMix) + insc[0]! * scale * aIn,
    premultIn[1]! * (1 - aMix) + insc[1]! * scale * aIn,
    premultIn[2]! * (1 - aMix) + insc[2]! * scale * aIn,
  ]
  const rgb: [number, number, number] =
    aIn > 1e-9
      ? [premultiplied[0]! / aIn, premultiplied[1]! / aIn, premultiplied[2]! / aIn]
      : [insc[0]! * scale, insc[1]! * scale, insc[2]! * scale]
  return {
    rgb,
    alpha: aIn,
    premultiplied,
    coverage: aMix,
    continuousCoverage: aCont,
    transmittance: input.ray.transmittance,
    effectiveTransmittance: 1 - aMix,
  }
}

export interface LocalFogSurfaceResult extends LocalFogCompositeResult {
  readonly color: [number, number, number]
  readonly ray: LocalFogRayResult
}

/**
 * Fog one surface fragment end to end: ray march from the camera,
 * then ordered-coverage composition. Levels/strength come from the
 * supplied R06 record when present (consistent pattern), else the
 * plan's own ordered controls.
 */
export function applyLocalFogToSurface(input: {
  readonly sceneRgb: OrderedFogRgb
  readonly alpha: number
  readonly plan: ResolvedLocalFogPlan
  readonly camera: LocalFogVec3
  readonly direction: LocalFogVec3
  readonly depth: number | null
  readonly clearDistance?: number
  readonly timeSeconds?: number
  readonly lampContexts?: ReadonlyMap<string, LocalFogLampContext>
  readonly threshold: number
  readonly fog?: ResolvedOrderedFog | null
  readonly premultiplied?: boolean
  readonly maxSamplesPerRay?: number
  readonly tier?: LocalFogTier
}): LocalFogSurfaceResult {
  const ray = evaluateLocalFogRay({
    plan: input.plan,
    camera: input.camera,
    direction: input.direction,
    depth: input.depth,
    ...(input.clearDistance === undefined ? {} : { clearDistance: input.clearDistance }),
    ...(input.timeSeconds === undefined ? {} : { timeSeconds: input.timeSeconds }),
    ...(input.lampContexts === undefined ? {} : { lampContexts: input.lampContexts }),
    ...(input.maxSamplesPerRay === undefined
      ? {}
      : { maxSamplesPerRay: input.maxSamplesPerRay }),
    ...(input.tier === undefined ? {} : { tier: input.tier }),
  })
  const composite = applyLocalFogComposite({
    sceneRgb: input.sceneRgb,
    alpha: input.alpha,
    ray,
    threshold: input.threshold,
    levels: input.fog ? input.fog.levels : input.plan.levels,
    orderedStrength: input.fog ? input.fog.orderedStrength : input.plan.orderedStrength,
    premultiplied: input.premultiplied,
  })
  return {
    ...composite,
    color: input.premultiplied === true ? composite.premultiplied : composite.rgb,
    ray,
  }
}

/** Surface-point convenience (direction/depth derived from the camera). */
export function applyLocalFogAtSurfacePoint(input: {
  readonly sceneRgb: OrderedFogRgb
  readonly alpha: number
  readonly plan: ResolvedLocalFogPlan
  readonly camera: LocalFogVec3
  readonly surfaceWorldPosition: LocalFogVec3
  readonly clearDistance?: number
  readonly timeSeconds?: number
  readonly lampContexts?: ReadonlyMap<string, LocalFogLampContext>
  readonly threshold: number
  readonly fog?: ResolvedOrderedFog | null
  readonly premultiplied?: boolean
  readonly maxSamplesPerRay?: number
  readonly tier?: LocalFogTier
}): LocalFogSurfaceResult {
  const direction: LocalFogVec3 = {
    x: input.surfaceWorldPosition.x - input.camera.x,
    y: input.surfaceWorldPosition.y - input.camera.y,
    z: input.surfaceWorldPosition.z - input.camera.z,
  }
  const depth = Math.hypot(direction.x, direction.y, direction.z)
  return applyLocalFogToSurface({
    sceneRgb: input.sceneRgb,
    alpha: input.alpha,
    plan: input.plan,
    camera: input.camera,
    direction,
    depth,
    ...(input.clearDistance === undefined ? {} : { clearDistance: input.clearDistance }),
    ...(input.timeSeconds === undefined ? {} : { timeSeconds: input.timeSeconds }),
    ...(input.lampContexts === undefined ? {} : { lampContexts: input.lampContexts }),
    threshold: input.threshold,
    ...(input.fog === undefined ? {} : { fog: input.fog }),
    ...(input.premultiplied === undefined ? {} : { premultiplied: input.premultiplied }),
    ...(input.maxSamplesPerRay === undefined
      ? {}
      : { maxSamplesPerRay: input.maxSamplesPerRay }),
    ...(input.tier === undefined ? {} : { tier: input.tier }),
  })
}

// ---------------------------------------------------------------------------
// Uniform packing (shared by the ditheredLighting state writer)
// ---------------------------------------------------------------------------

export interface LocalFogUniformPack {
  readonly active: number
  readonly count: number
  /** (maxSamples, analyticTierFlag, levels, orderedStrength). */
  readonly paramsA: [number, number, number, number]
  /** (center.xyz, density) per volume. */
  readonly centerDensity: Array<[number, number, number, number]>
  /** (axis.xyz, softness) per volume; axis zero for box/sphere. */
  readonly axisSoftness: Array<[number, number, number, number]>
  /** box (half.xyz, 0) | sphere (radius, 0, 0, 0) | cone (range, cosOuter, tanOuter, 0). */
  readonly shape: Array<[number, number, number, number]>
  /** Box quaternion XYZW (identity otherwise). */
  readonly quat: Array<[number, number, number, number]>
  /** (tintLinear × scattering × lampIntensity?, kindCode). */
  readonly tintKind: Array<[number, number, number, number]>
  /** (noiseScale, noiseAmount, lampBoundFlag, lampSlot). */
  readonly noiseLampSlot: Array<[number, number, number, number]>
  /** (drift.xyz, lampRange). */
  readonly driftRange: Array<[number, number, number, number]>
  /** (lampCosInner, lampCosOuter, 0, 0). */
  readonly lampCos: Array<[number, number, number, number]>
  readonly lampPosition: Array<[number, number, number]>
  readonly lampDirection: Array<[number, number, number]>
}

function emptyPackRows<T>(make: () => T): T[] {
  return Array.from({ length: MAX_LOCAL_FOG_VOLUMES }, make)
}

/**
 * Pack a resolved plan (or null = inactive defaults) into shader
 * uniform tuples. `lampSlotByLightId` maps bound light ids to typed
 * slot indices for the GLSL shadow-visibility gate (absent = −1, the
 * visibility function then returns lit, matching the CPU fallback).
 * Inactive packs carry documented defaults so material creation
 * before any local-fog rig is exact.
 */
export function localFogUniformPack(
  plan: ResolvedLocalFogPlan | null,
  options: { readonly lampSlotByLightId?: ReadonlyMap<string, number> } = {},
): LocalFogUniformPack {
  const centerDensity = emptyPackRows<[number, number, number, number]>(() => [0, 0, 0, 0])
  const axisSoftness = emptyPackRows<[number, number, number, number]>(() => [0, 0, 0, 0])
  const shape = emptyPackRows<[number, number, number, number]>(() => [0, 0, 0, 0])
  const quat = emptyPackRows<[number, number, number, number]>(() => [0, 0, 0, 1])
  const tintKind = emptyPackRows<[number, number, number, number]>(() => [0, 0, 0, 0])
  const noiseLampSlot = emptyPackRows<[number, number, number, number]>(() => [1.5, 0.35, 0, -1])
  const driftRange = emptyPackRows<[number, number, number, number]>(() => [0, 0, 0, 0])
  const lampCos = emptyPackRows<[number, number, number, number]>(() => [1, 1, 0, 0])
  const lampPosition = emptyPackRows<[number, number, number]>(() => [0, 0, 0])
  const lampDirection = emptyPackRows<[number, number, number]>(() => [0, 0, -1])
  if (plan === null) {
    return {
      active: 0,
      count: 0,
      paramsA: [LOCAL_FOG_DEFAULT_MAX_SAMPLES, 0, LOCAL_FOG_LEVELS_DEFAULT, LOCAL_FOG_ORDERED_STRENGTH_DEFAULT],
      centerDensity,
      axisSoftness,
      shape,
      quat,
      tintKind,
      noiseLampSlot,
      driftRange,
      lampCos,
      lampPosition,
      lampDirection,
    }
  }
  const volumes = plan.volumes.slice(0, MAX_LOCAL_FOG_VOLUMES)
  volumes.forEach((v, i) => {
    centerDensity[i] = [v.center[0]!, v.center[1]!, v.center[2]!, v.density]
    axisSoftness[i] = [v.direction[0]!, v.direction[1]!, v.direction[2]!, v.softness]
    shape[i] =
      v.kind === 'box'
        ? [v.halfExtents[0]!, v.halfExtents[1]!, v.halfExtents[2]!, 0]
        : v.kind === 'sphere'
          ? [v.radius, 0, 0, 0]
          : [v.range, v.cosOuter, v.tanOuter, 0]
    quat[i] = [v.quaternion[0]!, v.quaternion[1]!, v.quaternion[2]!, v.quaternion[3]!]
    const gain = v.scattering * (v.tintFromLamp ? v.lampIntensity : 1)
    tintKind[i] = [
      v.tintLinear[0] * gain,
      v.tintLinear[1] * gain,
      v.tintLinear[2] * gain,
      kindCode(v.kind),
    ]
    const lampSlot =
      v.lightId === null ? -1 : (options.lampSlotByLightId?.get(v.lightId) ?? -1)
    noiseLampSlot[i] = [v.noiseScale, v.noiseAmount, v.lightId === null ? 0 : 1, lampSlot]
    driftRange[i] = [v.drift[0]!, v.drift[1]!, v.drift[2]!, v.lampRange]
    lampCos[i] = [v.lampCosInner, v.lampCosOuter, 0, 0]
    lampPosition[i] = [v.lampPosition[0]!, v.lampPosition[1]!, v.lampPosition[2]!]
    lampDirection[i] = [v.lampDirection[0]!, v.lampDirection[1]!, v.lampDirection[2]!]
  })
  return {
    active: 1,
    count: volumes.length,
    paramsA: [
      plan.maxSamplesPerRay,
      plan.tier === 'analytic' ? 1 : 0,
      plan.levels,
      plan.orderedStrength,
    ],
    centerDensity,
    axisSoftness,
    shape,
    quat,
    tintKind,
    noiseLampSlot,
    driftRange,
    lampCos,
    lampPosition,
    lampDirection,
  }
}

/** Bounded shader cost of the local-fog uniforms (scalars reported separately). */
export function localFogShaderBudget(): {
  readonly uniformVectors: number
  readonly maxVolumes: number
  readonly maxSamplesPerRay: number
} {
  return {
    // 8 vec4 arrays × 4 volumes (32) + lamp position/direction vec3
    // arrays × 4 (8) + uLocalFogParamsA (1) = 41 vectors.
    uniformVectors: 41,
    maxVolumes: MAX_LOCAL_FOG_VOLUMES,
    maxSamplesPerRay: LOCAL_FOG_MAX_SAMPLES_PER_RAY,
  }
}

// ---------------------------------------------------------------------------
// Property lanes (vfx per-volume + project globals; extension point)
// ---------------------------------------------------------------------------

export const LOCAL_FOG_VOLUME_LANE_PROPERTIES = [
  'localFogEnabled',
  'localFogDensity',
  'localFogRange',
  'localFogSoftness',
  'localFogScattering',
] as const
export type LocalFogVolumeLaneProperty =
  (typeof LOCAL_FOG_VOLUME_LANE_PROPERTIES)[number]

export const LOCAL_FOG_PROJECT_LANE_PROPERTIES = [
  'localFogVolumesEnabled',
  'localFogTier',
  'localFogMaxSamples',
  'localFogOrderedStrength',
] as const
export type LocalFogProjectLaneProperty =
  (typeof LOCAL_FOG_PROJECT_LANE_PROPERTIES)[number]

/**
 * R07 descriptors against the M02 registry extension point. Per-volume
 * lanes address target kind `'vfx'` with the volume id (the documented
 * VFX extension point; lane resolution needs a `targetExists` callback
 * for `vfx`, as in `propertyLanes.test.ts`). Names are `localFog*`-
 * prefixed so they compose with the R06 `fog*`, R05 `cinematic*` and
 * R02 light registries without collision (tested). Coupled shaft
 * range clamps to the lamp range at resolve time, so sampled crossings
 * stay valid at every frame.
 */
export const LOCAL_FOG_PROPERTY_DESCRIPTORS: readonly PropertyDescriptor[] = [
  {
    targetKind: 'vfx',
    property: 'localFogEnabled',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'local-fog-volume-enabled',
    overlayDestination: 'localFogVolumeEnabled',
  },
  {
    targetKind: 'vfx',
    property: 'localFogDensity',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: '1/meters',
    min: 0,
    max: LOCAL_FOG_DENSITY_MAX,
    restSource: 'local-fog-volume-density',
    overlayDestination: 'localFogVolumeDensity',
  },
  {
    targetKind: 'vfx',
    property: 'localFogRange',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'meters',
    min: 0,
    max: LOCAL_FOG_RANGE_MAX,
    restSource: 'local-fog-volume-range',
    overlayDestination: 'localFogVolumeRange',
  },
  {
    targetKind: 'vfx',
    property: 'localFogSoftness',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'opacity',
    min: 0,
    max: 1,
    restSource: 'local-fog-volume-softness',
    overlayDestination: 'localFogVolumeSoftness',
  },
  {
    targetKind: 'vfx',
    property: 'localFogScattering',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'multiplier',
    min: 0,
    max: LOCAL_FOG_SCATTERING_MAX,
    restSource: 'local-fog-volume-scattering',
    overlayDestination: 'localFogVolumeScattering',
  },
  {
    targetKind: 'project',
    property: 'localFogVolumesEnabled',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'local-fog-volumes-enabled',
    overlayDestination: 'localFogVolumesEnabled',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'localFogTier',
    valueKind: 'enum',
    interpolation: 'stepped',
    unit: 'tier',
    enumValues: ['marched', 'analytic'],
    restSource: 'local-fog-tier',
    overlayDestination: 'localFogTier',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'localFogMaxSamples',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'samples',
    min: 0,
    max: LOCAL_FOG_MAX_SAMPLES_PER_RAY,
    restSource: 'local-fog-max-samples',
    overlayDestination: 'localFogMaxSamples',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'localFogOrderedStrength',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'opacity',
    min: 0,
    max: 1,
    restSource: 'local-fog-ordered-strength',
    overlayDestination: 'localFogOrderedStrength',
    singleton: true,
  },
]

/**
 * Compose a registry carrying the local-fog descriptors on top of any
 * base registry (built-ins by default; pass the R06/R05/R02 merged
 * registry to merge). Throws on a duplicate property rather than
 * silently shadowing.
 */
export function createLocalFogPropertyRegistry(
  base?: PropertyRegistry,
): PropertyRegistry {
  return base === undefined
    ? createPropertyRegistry(LOCAL_FOG_PROPERTY_DESCRIPTORS)
    : createPropertyRegistry(LOCAL_FOG_PROPERTY_DESCRIPTORS, base)
}

/** Built-in registry plus local-fog descriptors. */
export const LOCAL_FOG_PROPERTY_REGISTRY: PropertyRegistry =
  createLocalFogPropertyRegistry()

/**
 * R07 wiring seam (lowpoly-modler-5pss.3.20): the composed registry
 * consumers (clip validation via the `validateAnimationClips`
 * registry parameter, lane sampling, overlay application) resolve
 * local-fog lanes through — built-ins plus ordered fog plus
 * cinematic plus local fog, via `createLocalFogPropertyRegistry` on
 * top of the R06 merged registry. Acyclic (this module already
 * imports `orderedFog.ts`); the light-evaluation descriptors compose
 * on top of this at the live-viewport seam (`sceneObjects.ts`).
 */
export function createMergedLocalFogPropertyRegistry(): PropertyRegistry {
  return createLocalFogPropertyRegistry(
    MERGED_FOG_CINEMATIC_PROPERTY_REGISTRY,
  )
}

/** Built-in registry plus fog, cinematic and local-fog descriptors. */
export const MERGED_LOCAL_FOG_PROPERTY_REGISTRY: PropertyRegistry =
  createMergedLocalFogPropertyRegistry()

/** Volume ids addressed by `vfx` lanes but absent from the config (ignored at merge). */
export function localFogUnknownVolumeIds(
  base: LocalFogVolumesConfig | null | undefined,
  overlay: SampledPropertyOverlay,
): string[] {
  const known = new Set((base?.volumes ?? []).map((v) => v.id))
  const unknown: string[] = []
  for (const entry of overlay.values) {
    if (entry.targetKind !== 'vfx') continue
    if (!(LOCAL_FOG_VOLUME_LANE_PROPERTIES as readonly string[]).includes(entry.property)) continue
    if (!known.has(entry.targetId) && !unknown.includes(entry.targetId)) {
      unknown.push(entry.targetId)
    }
  }
  return unknown
}

function laneNumber(
  overlay: SampledPropertyOverlay,
  targetKind: 'project' | 'vfx',
  targetId: string,
  property: string,
): number | undefined {
  const value = overlayPropertyValue(overlay, targetKind, targetId, property)
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function laneBoolean(
  overlay: SampledPropertyOverlay,
  targetKind: 'project' | 'vfx',
  targetId: string,
  property: string,
): boolean | undefined {
  const value = overlayPropertyValue(overlay, targetKind, targetId, property)
  return typeof value === 'boolean' ? value : undefined
}

/**
 * Apply a sampled overlay's local-fog lanes onto an authored config
 * (pure; base is deep-cloned, never mutated). With no local-fog lanes
 * and no base config this returns `null` (legacy). Per-volume lanes
 * for unknown volume ids are ignored (see
 * {@link localFogUnknownVolumeIds}); `maxSamples` rounds here and
 * clamps at resolve time.
 */
export function mergeLocalFogOverlay(
  base: LocalFogVolumesConfig | null | undefined,
  overlay: SampledPropertyOverlay,
): LocalFogVolumesConfig | null {
  const hasProject = LOCAL_FOG_PROJECT_LANE_PROPERTIES.some(
    (property) =>
      overlayPropertyValue(overlay, 'project', PROJECT_PROPERTY_TARGET_ID, property) !==
      undefined,
  )
  const hasVolume = overlay.values.some(
    (entry) =>
      entry.targetKind === 'vfx' &&
      (LOCAL_FOG_VOLUME_LANE_PROPERTIES as readonly string[]).includes(entry.property),
  )
  if (!hasProject && !hasVolume && (base === null || base === undefined)) return null
  const next: { -readonly [K in keyof LocalFogVolumesConfig]: LocalFogVolumesConfig[K] } = {
    ...(base === null || base === undefined ? {} : cloneLocalFogVolumesConfig(base)),
  }
  const volumes: Array<{ -readonly [K in keyof LocalFogVolumeRecord]: LocalFogVolumeRecord[K] }> =
    (next.volumes ?? []).map((v) => ({ ...v }))
  for (const volume of volumes) {
    const enabled = laneBoolean(overlay, 'vfx', volume.id, 'localFogEnabled')
    if (enabled !== undefined) volume.enabled = enabled
    const density = laneNumber(overlay, 'vfx', volume.id, 'localFogDensity')
    if (density !== undefined) volume.density = density
    const range = laneNumber(overlay, 'vfx', volume.id, 'localFogRange')
    if (range !== undefined) volume.range = range
    const softness = laneNumber(overlay, 'vfx', volume.id, 'localFogSoftness')
    if (softness !== undefined) volume.softness = softness
    const scattering = laneNumber(overlay, 'vfx', volume.id, 'localFogScattering')
    if (scattering !== undefined) volume.scattering = scattering
  }
  if (volumes.length > 0 || base?.volumes !== undefined) next.volumes = volumes
  const enabled = laneBoolean(overlay, 'project', PROJECT_PROPERTY_TARGET_ID, 'localFogVolumesEnabled')
  if (enabled !== undefined) next.enabled = enabled
  const tier = overlayPropertyValue(
    overlay,
    'project',
    PROJECT_PROPERTY_TARGET_ID,
    'localFogTier',
  )
  if (tier === 'marched' || tier === 'analytic') next.tier = tier
  const maxSamples = laneNumber(overlay, 'project', PROJECT_PROPERTY_TARGET_ID, 'localFogMaxSamples')
  if (maxSamples !== undefined) next.maxSamplesPerRay = Math.round(maxSamples)
  const orderedStrength = laneNumber(
    overlay,
    'project',
    PROJECT_PROPERTY_TARGET_ID,
    'localFogOrderedStrength',
  )
  if (orderedStrength !== undefined) next.orderedStrength = orderedStrength
  return next
}

// ---------------------------------------------------------------------------
// GLSL mirror (inserted into the dithered fragment shader by
// ditheredLighting.ts; the branch is guarded by uLocalFogActive)
// ---------------------------------------------------------------------------

/** Marker kept in the fragment source so checks can identify the program. */
export const LOCAL_FOG_SHADER_MARKER = 'LOWPOLY_LOCAL_FOG_ACTIVE'

/**
 * GLSL local-fog helpers. Pure functions of their arguments plus the
 * shared uniforms declared in `ditheredLighting.ts`
 * (`uLocalFogCenterDensity`, `uLocalFogAxisSoftness`, `uLocalFogShape`,
 * `uLocalFogQuat`, `uLocalFogTintKind`, `uLocalFogNoiseLampSlot`,
 * `uLocalFogDriftRange`, `uLocalFogLampCos`, `uLocalFogLampPosition`,
 * `uLocalFogLampDirection`, `uLocalFogParamsA`, `uLocalFogCount`) and
 * the R08 `spotShadowVisibilityForSlot` gate. Mirrors the CPU contract:
 * clipped intervals (inside-camera entry at the ray start), bounded
 * march with a shared per-ray step budget, analytic midpoint fallback
 * when the budget is exhausted or the tier is analytic, world-anchored
 * drifted value noise, edge softness, and lamp-cone × shadow gating
 * (outside the cone the source is exactly 0). Documented mirror
 * simplification: segment-sequential accumulation in start-sorted
 * order (extinction totals identical to the CPU union march for
 * uniform density; inscatter differs only inside overlaps, where the
 * CPU elementary-interval form is normative). GPU compilation is
 * unverified in this environment (source tests only, R06/R08 pattern).
 */
export const LOCAL_FOG_GLSL = /* glsl */ `
float localFogHash(vec3 p) {
  return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453123);
}
float localFogNoise01(vec3 p) {
  vec3 cell = floor(p);
  vec3 f = p - cell;
  vec3 u = f * f * (3.0 - 2.0 * f);
  float c000 = localFogHash(cell);
  float c100 = localFogHash(cell + vec3(1.0, 0.0, 0.0));
  float c010 = localFogHash(cell + vec3(0.0, 1.0, 0.0));
  float c110 = localFogHash(cell + vec3(1.0, 1.0, 0.0));
  float c001 = localFogHash(cell + vec3(0.0, 0.0, 1.0));
  float c101 = localFogHash(cell + vec3(1.0, 0.0, 1.0));
  float c011 = localFogHash(cell + vec3(0.0, 1.0, 1.0));
  float c111 = localFogHash(cell + vec3(1.0, 1.0, 1.0));
  float x00 = mix(c000, c100, u.x);
  float x10 = mix(c010, c110, u.x);
  float x01 = mix(c001, c101, u.x);
  float x11 = mix(c011, c111, u.x);
  return clamp(mix(mix(x00, x10, u.y), mix(x01, x11, u.y), u.z), 0.0, 1.0);
}
float localFogEdgeFromQ(float q, float softness) {
  if (!(q <= 1.0)) return 0.0;
  if (!(softness > 0.0)) return 1.0;
  float lo = max(1.0 - softness, 0.0);
  float t = clamp((q - lo) / softness, 0.0, 1.0);
  return 1.0 - t * t * (3.0 - 2.0 * t);
}
vec3 localFogRotateQuat(vec3 v, vec4 q) {
  vec3 qv = q.xyz;
  return v + 2.0 * cross(qv, cross(qv, v) + q.w * v);
}
float localFogDensityAt(int idx, vec3 worldPos, float timeSeconds) {
  float density = uLocalFogCenterDensity[idx].w;
  if (!(density > 0.0)) return 0.0;
  float kind = uLocalFogTintKind[idx].w;
  float softness = uLocalFogAxisSoftness[idx].w;
  vec3 center = uLocalFogCenterDensity[idx].xyz;
  float edge = 0.0;
  if (kind < 1.5) {
    vec3 rel = worldPos - center;
    vec4 q = uLocalFogQuat[idx];
    vec3 invQ = vec3(-q.x, -q.y, -q.z, q.w);
    vec3 localP = localFogRotateQuat(rel, invQ);
    vec3 halfExt = uLocalFogShape[idx].xyz;
    vec3 qq = abs(localP) / max(halfExt, vec3(1e-12));
    edge = localFogEdgeFromQ(max(qq.x, max(qq.y, qq.z)), softness);
  } else if (kind < 2.5) {
    float radius = uLocalFogShape[idx].x;
    if (!(radius > 0.0)) return 0.0;
    edge = localFogEdgeFromQ(length(worldPos - center) / radius, softness);
  } else {
    vec3 axis = uLocalFogAxisSoftness[idx].xyz;
    float rangeLen = uLocalFogShape[idx].x;
    float tanOuter = uLocalFogShape[idx].z;
    vec3 rel = worldPos - center;
    float axial = dot(rel, axis);
    if (axial < 0.0 || axial > rangeLen || !(rangeLen > 0.0)) return 0.0;
    float radial2 = max(dot(rel, rel) - axial * axial, 0.0);
    float radialFactor = 1.0;
    if (tanOuter > 0.0) {
      float limit = axial * tanOuter;
      float q = limit > 1e-12 ? sqrt(radial2) / limit : (radial2 > 1e-18 ? 2.0 : 0.0);
      radialFactor = localFogEdgeFromQ(q, softness);
    } else if (radial2 > 1e-18) {
      radialFactor = 0.0;
    }
    edge = radialFactor * localFogEdgeFromQ(axial / rangeLen, softness);
  }
  if (!(edge > 0.0)) return 0.0;
  vec3 drift = uLocalFogDriftRange[idx].xyz;
  float noiseScale = max(uLocalFogNoiseLampSlot[idx].x, 0.01);
  float noiseAmount = clamp(uLocalFogNoiseLampSlot[idx].y, 0.0, 1.0);
  float noise = localFogNoise01((worldPos - drift * timeSeconds) / noiseScale);
  return density * (1.0 - noiseAmount + noiseAmount * noise) * edge;
}
vec3 localFogSourceColor(int idx, vec3 worldPos) {
  vec3 base = uLocalFogTintKind[idx].rgb;
  if (uLocalFogNoiseLampSlot[idx].z < 0.5) {
    return base;
  }
  vec3 lampPos = uLocalFogLampPosition[idx];
  vec3 lampDir = normalize(uLocalFogLampDirection[idx]);
  vec3 toP = worldPos - lampPos;
  float distLamp = length(toP);
  vec3 dirToP = distLamp > 1e-9 ? toP / distLamp : lampDir;
  float cone = typedSpotCone(dot(dirToP, lampDir), uLocalFogLampCos[idx].x, uLocalFogLampCos[idx].y);
  float rangeLen = max(uLocalFogDriftRange[idx].w, 0.0001);
  float rangeAtten = clamp(1.0 - distLamp / rangeLen, 0.0, 1.0);
  int lampSlot = int(uLocalFogNoiseLampSlot[idx].w + 0.5);
  vec3 facingLamp = distLamp > 1e-12 ? -toP / distLamp : vec3(0.0, 1.0, 0.0);
  float vis = spotShadowVisibilityForSlot(lampSlot, lampPos, lampDir, rangeLen, worldPos, facingLamp, 1.0);
  return base * (cone * vis * rangeAtten);
}
vec2 localFogConeInterval(vec3 ro, vec3 rd, int idx, float tMin, float tMax) {
  vec3 apex = uLocalFogCenterDensity[idx].xyz;
  vec3 axis = uLocalFogAxisSoftness[idx].xyz;
  float rangeLen = uLocalFogShape[idx].x;
  float cosOuter = uLocalFogShape[idx].y;
  float tanOuter = uLocalFogShape[idx].z;
  if (!(tanOuter > 0.0) || !(rangeLen > 0.0) || !(cosOuter * cosOuter > 1e-15)) {
    return vec2(-1.0, -1.0);
  }
  vec3 oc = ro - apex;
  float aAx = dot(rd, axis);
  float cAxial = dot(oc, axis);
  float invCos2 = 1.0 / (cosOuter * cosOuter);
  float qa = 1.0 - aAx * aAx * invCos2;
  float qb = 2.0 * (dot(oc, rd) - cAxial * aAx * invCos2);
  float qc = dot(oc, oc) - cAxial * cAxial * invCos2;
  float crit[6];
  crit[0] = tMin;
  crit[1] = tMax;
  crit[2] = 1e30;
  crit[3] = 1e30;
  crit[4] = (abs(aAx) > 1e-15) ? (rangeLen - cAxial) / aAx : 1e30;
  crit[5] = (abs(aAx) > 1e-15) ? -cAxial / aAx : 1e30;
  if (abs(qa) > 1e-15) {
    float disc = qb * qb - 4.0 * qa * qc;
    if (disc >= 0.0) {
      float sq = sqrt(disc);
      crit[2] = (-qb - sq) / (2.0 * qa);
      crit[3] = (-qb + sq) / (2.0 * qa);
    }
  } else if (abs(qb) > 1e-15) {
    crit[2] = -qc / qb;
  }
  // Bubble sort of the six critical values (fixed tiny network).
  for (int i = 0; i < 6; i++) {
    for (int j = 0; j < 5; j++) {
      if (crit[j] > crit[j + 1]) {
        float tmp = crit[j];
        crit[j] = crit[j + 1];
        crit[j + 1] = tmp;
      }
    }
  }
  float start = 1e30;
  float end = -1e30;
  for (int i = 0; i < 5; i++) {
    float mid = 0.5 * (crit[i] + crit[i + 1]);
    if (!(mid < 1e29)) continue;
    vec3 rel = (ro + rd * mid) - apex;
    float axial = dot(rel, axis);
    if (axial < 0.0 || axial > rangeLen) continue;
    float radial2 = max(dot(rel, rel) - axial * axial, 0.0);
    float limit = axial * tanOuter;
    if (radial2 <= limit * limit + 1e-12) {
      start = min(start, crit[i]);
      end = max(end, crit[i + 1]);
    }
  }
  if (!(end > start) || start > 1e29) return vec2(-1.0, -1.0);
  return vec2(max(start, tMin), min(end, tMax));
}
vec2 localFogVolumeInterval(vec3 ro, vec3 rd, int idx, float tMin, float tMax) {
  float kind = uLocalFogTintKind[idx].w;
  vec3 center = uLocalFogCenterDensity[idx].xyz;
  if (kind < 1.5) {
    vec4 q = uLocalFogQuat[idx];
    vec3 invQ = vec3(-q.x, -q.y, -q.z, q.w);
    vec3 lo3 = localFogRotateQuat(ro - center, invQ);
    vec3 ld = localFogRotateQuat(rd, invQ);
    vec3 halfExt = uLocalFogShape[idx].xyz;
    float t0 = -1e30;
    float t1 = 1e30;
    for (int axis = 0; axis < 3; axis++) {
      float half = axis == 0 ? halfExt.x : axis == 1 ? halfExt.y : halfExt.z;
      float oo = axis == 0 ? lo3.x : axis == 1 ? lo3.y : lo3.z;
      float dd = axis == 0 ? ld.x : axis == 1 ? ld.y : ld.z;
      if (!(half > 0.0)) return vec2(-1.0, -1.0);
      if (abs(dd) < 1e-15) {
        if (oo < -half || oo > half) return vec2(-1.0, -1.0);
      } else {
        float ta = (-half - oo) / dd;
        float tb = (half - oo) / dd;
        t0 = max(t0, min(ta, tb));
        t1 = min(t1, max(ta, tb));
      }
    }
    float s = max(t0, tMin);
    float e = min(t1, tMax);
    return e > s ? vec2(s, e) : vec2(-1.0, -1.0);
  } else if (kind < 2.5) {
    float radius = uLocalFogShape[idx].x;
    if (!(radius > 0.0)) return vec2(-1.0, -1.0);
    vec3 oc = ro - center;
    float b = dot(oc, rd);
    float c = dot(oc, oc) - radius * radius;
    float disc = b * b - c;
    if (disc < 0.0) return vec2(-1.0, -1.0);
    float sq = sqrt(disc);
    float s = max(-b - sq, tMin);
    float e = min(-b + sq, tMax);
    return e > s ? vec2(s, e) : vec2(-1.0, -1.0);
  }
  return localFogConeInterval(ro, rd, idx, tMin, tMax);
}
vec4 localFogEvaluateRay(vec3 ro, vec3 rd, float tMin, float tMax, float timeSeconds) {
  float segA[4];
  float segB[4];
  int segI[4];
  int segCount = 0;
  for (int i = 0; i < 4; i++) {
    segA[i] = 0.0;
    segB[i] = 0.0;
    segI[i] = -1;
    if (float(i) >= uLocalFogCount) break;
    vec2 iv = localFogVolumeInterval(ro, rd, i, tMin, tMax);
    if (iv.y > iv.x) {
      segA[segCount] = iv.x;
      segB[segCount] = iv.y;
      segI[segCount] = i;
      segCount += 1;
    }
  }
  // Start-sorted segment order (insertion bubble over at most four).
  for (int i = 0; i < 4; i++) {
    for (int j = 0; j < 3; j++) {
      if (segI[j] >= 0 && segI[j + 1] >= 0 && segA[j] > segA[j + 1]) {
        float ta = segA[j];
        segA[j] = segA[j + 1];
        segA[j + 1] = ta;
        float tb = segB[j];
        segB[j] = segB[j + 1];
        segB[j + 1] = tb;
        int ti = segI[j];
        segI[j] = segI[j + 1];
        segI[j + 1] = ti;
      }
    }
  }
  int budget = int(uLocalFogParamsA.x + 0.5);
  if (uLocalFogParamsA.y > 0.5) budget = 0;
  float cursor = 1.0;
  vec3 inscatter = vec3(0.0);
  int remainingSegs = segCount;
  for (int sIdx = 0; sIdx < 4; sIdx++) {
    if (segI[sIdx] < 0) break;
    int vi = segI[sIdx];
    float segLen = segB[sIdx] - segA[sIdx];
    remainingSegs -= 1;
    int steps = 0;
    if (budget > 0) {
      steps = max(1, budget / max(int(remainingSegs) + 1, 1));
      steps = min(steps, budget);
      budget -= steps;
    }
    if (steps <= 0) {
      // Analytic fallback: one midpoint evaluation for the segment.
      vec3 midP = ro + rd * (0.5 * (segA[sIdx] + segB[sIdx]));
      float sigma = localFogDensityAt(vi, midP, timeSeconds);
      if (sigma > 0.0 && segLen > 0.0) {
        float tau = sigma * segLen;
        inscatter += cursor * localFogSourceColor(vi, midP) * (1.0 - exp(-tau));
        cursor *= exp(-tau);
      }
    } else {
      float stepLen = segLen / float(steps);
      for (int k = 0; k < 8; k++) {
        if (k >= steps) break;
        float tMid = segA[sIdx] + (float(k) + 0.5) * stepLen;
        vec3 midP = ro + rd * tMid;
        float sigma = localFogDensityAt(vi, midP, timeSeconds);
        if (sigma > 0.0) {
          float tau = sigma * stepLen;
          inscatter += cursor * localFogSourceColor(vi, midP) * (1.0 - exp(-tau));
          cursor *= exp(-tau);
        }
      }
    }
  }
  return vec4(cursor, inscatter);
}
// ${LOCAL_FOG_SHADER_MARKER} (R07)
`
