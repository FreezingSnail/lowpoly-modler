/**
 * Bounded spotlight shadows with adjustable penumbra (R08,
 * lowpoly-modler-5pss.3.8).
 *
 * Pure CPU reference + GLSL mirror for the shadowed-spot path in
 * `ditheredLighting.ts`, following the R03/R05 pattern: this module owns
 * the math headlessly testable, and the viewport shader consumes the
 * GLSL snippet plus shared uniforms. Depth is *rendered* here on the CPU
 * into a bounded atlas (`Float32Array` of normalised forward depth
 * `z / far`, 1 = empty); a GPU host may instead render the same layout
 * (same basis, same near/far, same row order — row 0 is `uv.y` low) into
 * a texture and upload it through `spotShadowAtlasToTexture`. Either
 * way the sampling math below is the contract both paths share.
 *
 * Contracts (docs/planning/2026-12-24-cinematics/rendering.md, "Surface
 * shading" step 2 and the R08 row; cost ceilings):
 * - **One shadowed spotlight at 512².** `MAX_SHADOWED_SPOT_LIGHTS = 1`
 *   and `SPOT_SHADOW_ATLAS_SIZE = 512` are hard ceilings, not defaults
 *   that scale with scene size. Extra shadow-casting spots are reported
 *   in the resolution report and render **unshadowed** (graceful
 *   fallback, R03 pattern) — never silently dropped from illumination,
 *   only from casting. Atlas-size requests above 512 clamp to 512 with
 *   a warning.
 * - **Selected lamps only.** A spot casts when its effective record has
 *   `shadowEnabled === true` (R01 field, R02 `shadowEnabled` lane) and a
 *   positive `shadowWeight` (R02 lane; absent = full strength 1). Points
 *   and directionals never cast in R08; a shadow-enabled non-spot is
 *   reported as skipped, not ignored.
 * - **Slope-dependent bias.** Texel world size at the fragment depth
 *   scales both a normal offset (receiver pushed along its world normal)
 *   and a depth bias, each growing with `1 - NdotL` so grazing faces —
 *   the acne-prone ones — get the most bias. Formulas live in
 *   {@link computeSpotShadowBias} and are mirrored token-for-token in
 *   {@link SPOT_SHADOW_GLSL}.
 * - **Strength + softness (penumbra).** Softness expands a fixed 3×3 PCF
 *   tap pattern by `softness * maxRadiusTexels` texels (deterministic,
 *   no random jitter, identical taps in CPU and GLSL). Strength
 *   (`shadowWeight`) blends the sampled raw visibility toward 1:
 *   `visibility = mix(1, rawVisibility, strength)`.
 * - **Cache invalidation.** The depth atlas is keyed by
 *   {@link spotShadowCacheKey}: lamp id/pose/cone/range/near, atlas size,
 *   and every caster's id + version + cutout version/cutoff + a geometry
 *   content hash. Any caster, cutout, lamp or pose change changes the
 *   key and forces a re-render; sampling-only changes (strength,
 *   softness, bias) deliberately do **not** — they never alter depth.
 *   A reverse seek re-derives the earlier key, which differs from the
 *   key rendered for the later frame, so stale visibility can never
 *   survive a seek. {@link invalidateSpotShadowAtlas} forces the next
 *   render regardless of key equality.
 * - **Reuse for scattering.** {@link evaluateSpotShadowScattering} is the
 *   CPU-level stand-in for the R06/R07 volume consumer: the same
 *   sampled visibility (same atlas, same bias, same strength) gates
 *   in-cone scattering at a volume point, so a depth-blocked cone stops
 *   the beam before fog integration. R06 (fog) has not landed and R07
 *   (shafts) is still open; this function is shaped so those modules
 *   multiply by the identical visibility instead of re-deriving it.
 * - **Graceful fallback.** No atlas, an unrendered/invalidated atlas, an
 *   atlas owned by a different lamp, or a degenerate cone all sample as
 *   fully lit (`visibility 1`) with a `'shadow-map-unavailable'`
 *   diagnostic — the spot still illuminates, it just casts nothing.
 * - **Legacy preservation.** With no shadow-casting spot the plan is
 *   `null`, the shader uniforms stay inactive, and the typed-light
 *   terms are multiplied by exactly `1.0`.
 *
 * Pose contract: callers feed this module **resolved** lights — either
 * R03 `ResolvedTypedLocalLight` slots (from `typedLightShading.ts`,
 * possibly built from R02 `worldRecords`) plus the effective records
 * carrying `shadowEnabled`/`shadowWeight`, or flags extracted via
 * {@link shadowFlagsFromEvaluatedRig} from an `EvaluatedLightRig`, which
 * only includes lights whose `worldPoseResolved` is true. This module
 * never re-derives a world pose and never edits `lightEvaluation.ts`.
 *
 * This module never mutates its inputs (casters, records, fragments).
 */

import * as THREE from 'three'
import type { TypedLightRecord } from '../editor/typedLights'
import type { ResolvedTypedLocalLight } from './typedLightShading'
import { spotConeWeight } from './typedLightShading'

// ---------------------------------------------------------------------------
// Budget constants (rendering.md cost ceilings)
// ---------------------------------------------------------------------------

/** Hard ceiling: one shadowed spotlight (512²) per scene. */
export const MAX_SHADOWED_SPOT_LIGHTS = 1
/** Hard ceiling for the single depth atlas, in texels per side. */
export const SPOT_SHADOW_ATLAS_SIZE = 512
/** Smallest atlas the CPU reference will render (below this, aliasing dominates). */
export const SPOT_SHADOW_MIN_ATLAS_SIZE = 32
/** Default penumbra softness in [0, 1]; rig options may override per scene. */
export const SPOT_SHADOW_DEFAULT_SOFTNESS = 0.35
/** PCF radius ceiling in texels at softness 1 (bounded filtering radius). */
export const SPOT_SHADOW_MAX_RADIUS_TEXELS = 4
/** Default light-space near plane for depth rendering, meters. */
export const SPOT_SHADOW_DEFAULT_NEAR_METERS = 0.05
/** Default depth-bias scale (multiplies the slope-dependent texel bias). */
export const SPOT_SHADOW_DEFAULT_BIAS_SCALE = 1
/** Default normal-offset bias scale (multiplies the texel-sized offset). */
export const SPOT_SHADOW_DEFAULT_NORMAL_BIAS_SCALE = 1
/** Default constant depth bias in meters, added to the slope term. */
export const SPOT_SHADOW_DEFAULT_BASE_BIAS_METERS = 0

/**
 * Fixed 3×3 PCF tap offsets in texel units (multiplied by the softness
 * radius). Deterministic and identical in the GLSL loop; centre tap first.
 */
export const SPOT_SHADOW_PCF_TAPS: ReadonlyArray<readonly [number, number]> =
  Object.freeze([
    [0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1],
  ])

/** Marker kept in the fragment source so checks can identify the program. */
export const SPOT_SHADOW_SHADER_MARKER = 'LOWPOLY_SPOT_SHADOW_ACTIVE'

/** Diagnostic returned whenever no usable depth map backs a sample. */
export const SPOT_SHADOW_MAP_UNAVAILABLE = 'shadow-map-unavailable'

// ---------------------------------------------------------------------------
// Small vector helpers (tuples, meters / unit vectors)
// ---------------------------------------------------------------------------

export type SpotShadowVec3 =
  | { readonly x: number; readonly y: number; readonly z: number }
  | readonly [number, number, number]

type Vec3Tuple = [number, number, number]

function toTuple(value: SpotShadowVec3): Vec3Tuple {
  if (value === null || value === undefined) return [0, 0, 0]
  const obj = value as { readonly x?: unknown; readonly y?: unknown; readonly z?: unknown }
  if (typeof obj.x === 'number' && typeof obj.y === 'number' && typeof obj.z === 'number') {
    return [obj.x, obj.y, obj.z]
  }
  const tuple = value as readonly [number, number, number]
  return [tuple[0] ?? 0, tuple[1] ?? 0, tuple[2] ?? 0]
}

function isFiniteTuple(v: readonly number[]): boolean {
  return v.every((c) => Number.isFinite(c))
}

function normalizeOr(v: Vec3Tuple, fallback: Vec3Tuple): Vec3Tuple {
  const len = Math.hypot(v[0], v[1], v[2])
  if (!Number.isFinite(len) || len <= 1e-12) return [...fallback] as Vec3Tuple
  return [v[0] / len, v[1] / len, v[2] / len]
}

function dot3(a: readonly number[], b: readonly number[]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

function cross3(a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ]
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
}

/**
 * Least-aligned canonical axis for a unit forward (deterministic pole
 * handling, mirrored in GLSL): X on ties, then Y, then Z — the component
 * order of the comparisons below is the tie-break contract.
 */
function leastAlignedAxis(forward: Vec3Tuple): Vec3Tuple {
  const ax = Math.abs(forward[0])
  const ay = Math.abs(forward[1])
  const az = Math.abs(forward[2])
  if (ax <= ay && ax <= az) return [1, 0, 0]
  if (ay <= az) return [0, 1, 0]
  return [0, 0, 1]
}

/** Orthonormal light basis `{ forward, right, up }` (all unit tuples). */
export interface SpotShadowLightBasis {
  readonly forward: Vec3Tuple
  readonly right: Vec3Tuple
  readonly up: Vec3Tuple
}

/**
 * Deterministic light basis for a forward direction: `right` is the
 * normalised cross of the least-aligned canonical axis with forward,
 * `up = forward × right`. Identical construction in CPU and GLSL
 * (`spotShadowBasisRight`) so a host-rendered depth map and the shader
 * lookup can never disagree on orientation. A zero/non-finite forward
 * falls back to −Z.
 */
export function spotShadowLightBasis(direction: SpotShadowVec3): SpotShadowLightBasis {
  const raw = toTuple(direction)
  const forward = normalizeOr(
    isFiniteTuple(raw) ? raw : ([0, 0, -1] as Vec3Tuple),
    [0, 0, -1],
  )
  const right = normalizeOr(cross3(leastAlignedAxis(forward), forward), [1, 0, 0])
  const up = cross3(forward, right)
  return { forward, right, up: normalizeOr(up, [0, 1, 0]) }
}

// ---------------------------------------------------------------------------
// Shadow flags (R01 fields via effective records / R02 evaluated rig)
// ---------------------------------------------------------------------------

/** Per-light shadow flags consumed from effective records. */
export interface SpotShadowFlags {
  readonly shadowEnabled?: boolean
  /** Shadow strength in [0, 1]; absent means full strength. */
  readonly shadowWeight?: number
}

/** Extract shadow flags from effective typed-light records, keyed by id. */
export function shadowFlagsFromRecords(
  records: readonly TypedLightRecord[],
): Map<string, SpotShadowFlags> {
  const flags = new Map<string, SpotShadowFlags>()
  for (const record of records) {
    flags.set(record.id, {
      ...(record.shadowEnabled === undefined ? {} : { shadowEnabled: record.shadowEnabled }),
      ...(record.shadowWeight === undefined ? {} : { shadowWeight: record.shadowWeight }),
    })
  }
  return flags
}

/**
 * Structural slice of an R02 evaluated light entry: exactly the fields
 * this module needs, so `EvaluatedLightRig` satisfies it without an
 * import of `lightEvaluation.ts` runtime code.
 */
export interface EvaluatedSpotShadowSource {
  readonly lights: readonly {
    readonly id: string
    readonly worldPoseResolved: boolean
    readonly record: SpotShadowFlags
  }[]
}

/**
 * Flags from an evaluated rig, honouring the `worldPoseResolved`
 * contract: lights whose parent chain did not resolve to a nonsingular
 * world pose never cast (they hold no `worldRecords` slot downstream),
 * so their flags are excluded even when the authored record enables
 * shadows.
 */
export function shadowFlagsFromEvaluatedRig(
  rig: EvaluatedSpotShadowSource,
): Map<string, SpotShadowFlags> {
  const flags = new Map<string, SpotShadowFlags>()
  for (const entry of rig.lights) {
    if (!entry.worldPoseResolved) continue
    flags.set(entry.id, {
      ...(entry.record.shadowEnabled === undefined
        ? {}
        : { shadowEnabled: entry.record.shadowEnabled }),
      ...(entry.record.shadowWeight === undefined
        ? {}
        : { shadowWeight: entry.record.shadowWeight }),
    })
  }
  return flags
}

// ---------------------------------------------------------------------------
// Plan resolution: resolved slots + flags -> the one shadow owner
// ---------------------------------------------------------------------------

export interface SpotShadowResolveOptions {
  /** Penumbra softness in [0, 1]; default {@link SPOT_SHADOW_DEFAULT_SOFTNESS}. */
  readonly softness?: number
  /** Atlas texels per side, clamped to [32, 512]; default 512. */
  readonly atlasSize?: number
  /** Light-space near plane in meters; default 0.05 (clamped > 0, < range). */
  readonly nearMeters?: number
  /** Depth-bias scale; default 1. */
  readonly biasScale?: number
  /** Normal-offset bias scale; default 1. */
  readonly normalBiasScale?: number
  /** Constant depth bias in meters; default 0. */
  readonly baseBiasMeters?: number
  /** Requested shadowed-spot ceiling; clamped to [0, 1] (the R08 budget). */
  readonly maxShadowedSpots?: number
  /** PCF radius ceiling in texels at softness 1; default 4. */
  readonly maxRadiusTexels?: number
}

/** Sampling-only parameters (never part of the depth cache key). */
export interface SpotShadowSamplingParams {
  /** Shadow strength in [0, 1] (record `shadowWeight`, default 1). */
  readonly strength: number
  /** Penumbra softness in [0, 1]. */
  readonly softness: number
  /** Effective PCF radius in texels: `softness * maxRadiusTexels`. */
  readonly radiusTexels: number
  readonly biasScale: number
  readonly normalBiasScale: number
  readonly baseBiasMeters: number
}

/** World-space lamp descriptor used for depth render and sampling. */
export interface SpotShadowLamp {
  readonly id: string
  readonly position: Vec3Tuple
  readonly direction: Vec3Tuple
  /** Outer half-angle in radians within [0, pi/2). */
  readonly outerAngleRadians: number
  /** Far plane / cutoff range in meters (depths normalise by this). */
  readonly range: number
  readonly nearMeters: number
}

export interface SpotShadowDrop {
  readonly id: string
  readonly kind: string
  readonly reason: string
}

/** Explicit accounting for every shadow decision, R03-report style. */
export interface SpotShadowResolutionReport {
  /** Spots with shadowEnabled + positive weight + intensity (budget candidates). */
  readonly candidateCount: number
  /** The owning light id, or null when nothing casts. */
  readonly selectedLightId: string | null
  /** Shadow-casting spots beyond the one-spot budget (render unshadowed). */
  readonly droppedOverBudget: SpotShadowDrop[]
  /** Shadow-enabled lights skipped for a structural reason (non-spot, dark…). */
  readonly skipped: SpotShadowDrop[]
  readonly warnings: string[]
}

/** The single shadow owner resolved for one frame. */
export interface ResolvedSpotShadowPlan {
  readonly lightId: string
  /** Index into the rig's typed-local slots (the shader `uTyped*` slot). */
  readonly slotIndex: number
  readonly lamp: SpotShadowLamp
  readonly atlasSize: number
  readonly sampling: SpotShadowSamplingParams
  readonly report: SpotShadowResolutionReport
}

function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback
}

function sanitizeAtlasSize(requested: number | undefined, warnings: string[]): number {
  if (requested === undefined || !Number.isFinite(requested)) return SPOT_SHADOW_ATLAS_SIZE
  const floored = Math.floor(requested)
  if (floored > SPOT_SHADOW_ATLAS_SIZE) {
    warnings.push(
      `spot shadow atlas ${floored} exceeds the bounded ${SPOT_SHADOW_ATLAS_SIZE} ceiling; clamped`,
    )
    return SPOT_SHADOW_ATLAS_SIZE
  }
  return Math.min(SPOT_SHADOW_ATLAS_SIZE, Math.max(SPOT_SHADOW_MIN_ATLAS_SIZE, floored))
}

function sanitizeNear(requested: number | undefined, range: number): number {
  const fallback = Math.min(
    SPOT_SHADOW_DEFAULT_NEAR_METERS,
    Number.isFinite(range) && range > 0 ? range * 0.1 : SPOT_SHADOW_DEFAULT_NEAR_METERS,
  )
  const near =
    requested !== undefined && Number.isFinite(requested) && requested > 0 ? requested : fallback
  // Near must stay strictly inside the far plane for the depth range to exist.
  return Number.isFinite(range) && range > 0 ? Math.min(near, range * 0.5) : near
}

/** Lamp descriptor from one resolved typed-local slot. */
export function spotShadowLampFromLocal(
  slot: ResolvedTypedLocalLight,
  options: SpotShadowResolveOptions = {},
): SpotShadowLamp {
  const range = Number.isFinite(slot.range) && slot.range > 0 ? slot.range : 0.0001
  return {
    id: slot.id,
    position: [...slot.position] as Vec3Tuple,
    direction: normalizeOr([...slot.direction] as Vec3Tuple, [0, 0, -1]),
    outerAngleRadians:
      slot.outerAngleRadians !== undefined &&
      Number.isFinite(slot.outerAngleRadians) &&
      slot.outerAngleRadians >= 0
        ? Math.min(slot.outerAngleRadians, Math.PI / 2 - 1e-6)
        : 0,
    range,
    nearMeters: sanitizeNear(options.nearMeters, range),
  }
}

/**
 * Resolve the one shadowed spot for a frame. `locals` are R03 resolved
 * slots in shader-slot order; `recordsOrFlags` supplies the R01 shadow
 * fields (effective records, a flags map from
 * {@link shadowFlagsFromEvaluatedRig}, or empty = legacy no-shadow).
 * Deterministic: the first candidate in slot order owns the atlas.
 */
export function resolveSpotShadowPlan(
  locals: readonly ResolvedTypedLocalLight[],
  recordsOrFlags:
    | readonly TypedLightRecord[]
    | ReadonlyMap<string, SpotShadowFlags>
    | null
    | undefined,
  options: SpotShadowResolveOptions = {},
): { readonly plan: ResolvedSpotShadowPlan | null; readonly report: SpotShadowResolutionReport } {
  const warnings: string[] = []
  // A flags source is any map-like with a `get` method (real Maps from
  // shadowFlagsFrom* qualify); arrays are effective records instead.
  const isFlagsMap = (
    value: typeof recordsOrFlags,
  ): value is ReadonlyMap<string, SpotShadowFlags> =>
    value !== null &&
    value !== undefined &&
    !Array.isArray(value) &&
    typeof (value as { readonly get?: unknown }).get === 'function'
  const flagsById: ReadonlyMap<string, SpotShadowFlags> = isFlagsMap(recordsOrFlags)
    ? recordsOrFlags
    : Array.isArray(recordsOrFlags)
      ? shadowFlagsFromRecords(recordsOrFlags)
      : new Map<string, SpotShadowFlags>()
  const requestedMax = options.maxShadowedSpots
  if (
    requestedMax !== undefined &&
    Number.isFinite(requestedMax) &&
    Math.floor(requestedMax) > MAX_SHADOWED_SPOT_LIGHTS
  ) {
    warnings.push(
      `requested ${Math.floor(requestedMax)} shadowed spots exceeds the bounded budget (${MAX_SHADOWED_SPOT_LIGHTS}); clamped`,
    )
  }
  const maxShadowed = Math.min(
    MAX_SHADOWED_SPOT_LIGHTS,
    Math.max(0, requestedShadowCap(requestedMax)),
  )
  const atlasSize = sanitizeAtlasSize(options.atlasSize, warnings)
  const softness = clamp01(finiteOr(options.softness, SPOT_SHADOW_DEFAULT_SOFTNESS))
  const requestedRadius = finiteOr(
    options.maxRadiusTexels,
    SPOT_SHADOW_MAX_RADIUS_TEXELS,
  )
  if (requestedRadius > SPOT_SHADOW_MAX_RADIUS_TEXELS) {
    warnings.push(
      `requested maxRadiusTexels ${requestedRadius} exceeds the bounded ceiling (${SPOT_SHADOW_MAX_RADIUS_TEXELS}); clamped`,
    )
  }
  const maxRadius = Math.min(
    SPOT_SHADOW_MAX_RADIUS_TEXELS,
    Math.max(0, requestedRadius),
  )
  const biasScale = Math.max(0, finiteOr(options.biasScale, SPOT_SHADOW_DEFAULT_BIAS_SCALE))
  const normalBiasScale = Math.max(
    0,
    finiteOr(options.normalBiasScale, SPOT_SHADOW_DEFAULT_NORMAL_BIAS_SCALE),
  )
  const baseBiasMeters = Math.max(
    0,
    finiteOr(options.baseBiasMeters, SPOT_SHADOW_DEFAULT_BASE_BIAS_METERS),
  )

  const droppedOverBudget: SpotShadowDrop[] = []
  const skipped: SpotShadowDrop[] = []
  let candidateCount = 0
  let selected: {
    readonly slotIndex: number
    readonly local: ResolvedTypedLocalLight
    readonly weight: number
  } | null = null

  for (let slotIndex = 0; slotIndex < locals.length; slotIndex++) {
    const local = locals[slotIndex]!
    const flags = flagsById.get(local.id)
    if (flags?.shadowEnabled !== true) continue
    if (local.kind !== 'spot') {
      skipped.push({
        id: local.id,
        kind: local.kind,
        reason: 'R08 casts shadows from spotlights only',
      })
      continue
    }
    if (!(local.intensity > 0)) {
      skipped.push({ id: local.id, kind: local.kind, reason: 'zero intensity casts nothing' })
      continue
    }
    let weight = flags.shadowWeight === undefined ? 1 : flags.shadowWeight
    if (!Number.isFinite(weight) || weight < 0 || weight > 1) {
      warnings.push(
        `light "${local.id}": shadowWeight ${String(flags.shadowWeight)} outside [0, 1]; clamped`,
      )
      weight = clamp01(Number.isFinite(weight) ? weight : 1)
    }
    if (weight <= 0) {
      skipped.push({ id: local.id, kind: local.kind, reason: 'shadow weight 0' })
      continue
    }
    candidateCount += 1
    if (selected !== null || candidateCount > maxShadowed) {
      droppedOverBudget.push({
        id: local.id,
        kind: local.kind,
        reason: `shadow budget exceeded (${maxShadowed} shadowed spotlight at ${atlasSize}²); renders unshadowed`,
      })
      continue
    }
    selected = { slotIndex, local, weight }
  }

  const report: SpotShadowResolutionReport = {
    candidateCount,
    selectedLightId: selected?.local.id ?? null,
    droppedOverBudget,
    skipped,
    warnings,
  }
  const plan: ResolvedSpotShadowPlan | null =
    selected === null
      ? null
      : {
          lightId: selected.local.id,
          slotIndex: selected.slotIndex,
          lamp: spotShadowLampFromLocal(selected.local, options),
          atlasSize,
          sampling: {
            strength: selected.weight,
            softness,
            radiusTexels: softness * maxRadius,
            biasScale,
            normalBiasScale,
            baseBiasMeters,
          },
          report,
        }
  return { plan, report }
}

function requestedShadowCap(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return MAX_SHADOWED_SPOT_LIGHTS
  return Math.floor(requested) || 0
}

/** Uniform packing shared by the state writer ([near, far, tanOuter, 1/size]). */
export function spotShadowParamsUniform(plan: ResolvedSpotShadowPlan): [number, number, number, number] {
  const tanOuter = Math.tan(plan.lamp.outerAngleRadians)
  return [
    plan.lamp.nearMeters,
    plan.lamp.range,
    Number.isFinite(tanOuter) && tanOuter > 0 ? tanOuter : 0,
    1 / plan.atlasSize,
  ]
}

/** Uniform packing shared by the state writer ([biasScale, normalScale, baseBias, radiusTexels]). */
export function spotShadowBiasUniform(plan: ResolvedSpotShadowPlan): [number, number, number, number] {
  return [
    plan.sampling.biasScale,
    plan.sampling.normalBiasScale,
    plan.sampling.baseBiasMeters,
    plan.sampling.radiusTexels,
  ]
}

/** Bounded shader cost of the shadow uniforms (sampler excluded: not a vector). */
export function spotShadowShaderBudget(): {
  readonly uniformVectors: number
  readonly maxShadowedSpots: number
  readonly atlasTexels: number
} {
  return {
    // uSpotShadowParams + uSpotShadowBias; scalars active/slot/strength pack
    // into the driver's scalar pool, reported by the shader-limit checker.
    uniformVectors: 2,
    maxShadowedSpots: MAX_SHADOWED_SPOT_LIGHTS,
    atlasTexels: SPOT_SHADOW_ATLAS_SIZE * SPOT_SHADOW_ATLAS_SIZE,
  }
}

// ---------------------------------------------------------------------------
// Casters: triangles, cutouts, geometry helpers
// ---------------------------------------------------------------------------

/** One world-space triangle with optional per-vertex UVs (for cutouts). */
export interface SpotShadowTriangle {
  readonly a: SpotShadowVec3
  readonly b: SpotShadowVec3
  readonly c: SpotShadowVec3
  readonly uvA?: readonly [number, number]
  readonly uvB?: readonly [number, number]
  readonly uvC?: readonly [number, number]
}

/**
 * A shadow caster: world triangles plus the identity that invalidates
 * the atlas. `version` is a caller bump-token for geometry edits;
 * `cutoutVersion` is the alpha-map/material revision when `alphaAt` is
 * supplied. When neither changes but the triangles themselves were
 * replaced, the content hash in the cache key still catches the edit
 * (see {@link spotShadowCacheKey}).
 */
export interface SpotShadowCaster {
  readonly id: string
  readonly triangles: readonly SpotShadowTriangle[]
  readonly version?: string
  readonly cutoutVersion?: string
  /** Alpha test for cutout casters; texels below `alphaCutoff` cast nothing. */
  readonly alphaAt?: (u: number, v: number) => number
  readonly alphaCutoff?: number
  /** False excludes the caster without invalidating unrelated depth. */
  readonly castShadow?: boolean
}

/** 12 triangles of an axis-aligned (optionally rotated) box, per-face UVs 0..1. */
export function boxSpotShadowTriangles(
  center: SpotShadowVec3,
  halfExtents: SpotShadowVec3,
  rotation?: { readonly x: number; readonly y: number; readonly z: number; readonly w: number },
): SpotShadowTriangle[] {
  const c = toTuple(center)
  const h = toTuple(halfExtents)
  const corners: Vec3Tuple[] = []
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
    corners.push([c[0] + sx * h[0], c[1] + sy * h[1], c[2] + sz * h[2]])
  }
  // corners index: (sx,sy,sz) with sx slowest: 0:--- 1:--+ 2:-+- 3:-++ 4:+-- 5:+-+ 6:++- 7:+++
  const faces: Array<[number, number, number, number]> = [
    [0, 1, 3, 2], // -X
    [4, 6, 7, 5], // +X
    [0, 4, 5, 1], // -Y
    [2, 3, 7, 6], // +Y
    [0, 2, 6, 4], // -Z
    [1, 5, 7, 3], // +Z
  ]
  const rotate = (p: Vec3Tuple): Vec3Tuple => {
    if (rotation === undefined) return p
    const q = new THREE.Quaternion(rotation.x, rotation.y, rotation.z, rotation.w).normalize()
    const v = new THREE.Vector3(p[0] - c[0], p[1] - c[1], p[2] - c[2])
      .applyQuaternion(q)
      .add(new THREE.Vector3(c[0], c[1], c[2]))
    return [v.x, v.y, v.z]
  }
  const triangles: SpotShadowTriangle[] = []
  for (const [i0, i1, i2, i3] of faces) {
    const quad = [corners[i0]!, corners[i1]!, corners[i2]!, corners[i3]!].map(rotate)
    const uvs: Array<readonly [number, number]> = [[0, 0], [1, 0], [1, 1], [0, 1]]
    triangles.push({ a: quad[0]!, b: quad[1]!, c: quad[2]!, uvA: uvs[0], uvB: uvs[1], uvC: uvs[2] })
    triangles.push({ a: quad[0]!, b: quad[2]!, c: quad[3]!, uvA: uvs[0], uvB: uvs[2], uvC: uvs[3] })
  }
  return triangles
}

/**
 * World triangles from a `THREE.BufferGeometry` under a matrix (identity
 * by default), carrying the `uv` attribute verbatim when present — the
 * same UV space the surface shader samples, so a host `alphaAt` built
 * from the material's alpha test agrees texel-for-texel. Indexed and
 * non-indexed geometries both supported; position is required.
 */
export function trianglesFromBufferGeometry(
  geometry: THREE.BufferGeometry,
  matrix?: THREE.Matrix4,
): SpotShadowTriangle[] {
  const position = geometry.getAttribute('position')
  if (!position) return []
  const uv = geometry.getAttribute('uv')
  const m = matrix ?? new THREE.Matrix4()
  const read = (index: number): Vec3Tuple => {
    const v = new THREE.Vector3(position.getX(index), position.getY(index), position.getZ(index))
      .applyMatrix4(m)
    return [v.x, v.y, v.z]
  }
  const readUv = (index: number): readonly [number, number] | undefined =>
    uv ? [uv.getX(index), uv.getY(index)] : undefined
  const triangles: SpotShadowTriangle[] = []
  const push = (i0: number, i1: number, i2: number): void => {
    triangles.push({
      a: read(i0), b: read(i1), c: read(i2),
      uvA: readUv(i0), uvB: readUv(i1), uvC: readUv(i2),
    })
  }
  const index = geometry.getIndex()
  if (index) {
    for (let i = 0; i + 2 < index.count; i += 3) {
      push(index.getX(i), index.getX(i + 1), index.getX(i + 2))
    }
  } else {
    for (let i = 0; i + 2 < position.count; i += 3) push(i, i + 1, i + 2)
  }
  return triangles
}

/** Deterministic FNV-1a content hash over quantised triangle vertices. */
export function hashSpotShadowTriangles(
  triangles: readonly SpotShadowTriangle[],
): string {
  let hash = 0x811c9dc5
  const mix = (value: number): void => {
    let n = value | 0
    for (let byte = 0; byte < 4; byte++) {
      hash ^= n & 0xff
      hash = Math.imul(hash, 0x01000193)
      n >>= 8
    }
  }
  mix(triangles.length)
  for (const tri of triangles) {
    for (const vertex of [tri.a, tri.b, tri.c]) {
      const p = toTuple(vertex)
      for (let axis = 0; axis < 3; axis++) {
        const coord = p[axis]!
        mix(Number.isFinite(coord) ? Math.round(coord * 1e5) : 0x7fffffff)
      }
    }
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

// ---------------------------------------------------------------------------
// Atlas: bounded depth storage + cache key + CPU depth render
// ---------------------------------------------------------------------------

/**
 * The single bounded depth atlas. `depth` holds normalised forward
 * depth `z / far` per texel (1 = empty), row-major with row 0 at
 * `uv.y` low — the exact layout a host texture upload must preserve.
 */
export interface SpotShadowAtlas {
  readonly size: number
  readonly depth: Float32Array
  /** Owning light id for the rendered depth, or null when never rendered. */
  lightId: string | null
  /** Cache key of the rendered depth, or null when invalid/unrendered. */
  key: string | null
  /** True only when `depth` matches `key` for `lightId`. */
  valid: boolean
  /** Number of actual depth renders (cache hits excluded). */
  renderCount: number
  readonly diagnostics: string[]
}

export function createSpotShadowAtlas(
  size: number = SPOT_SHADOW_ATLAS_SIZE,
): SpotShadowAtlas {
  const clamped = Math.min(
    SPOT_SHADOW_ATLAS_SIZE,
    Math.max(SPOT_SHADOW_MIN_ATLAS_SIZE, Math.floor(size) || SPOT_SHADOW_ATLAS_SIZE),
  )
  return {
    size: clamped,
    depth: new Float32Array(clamped * clamped).fill(1),
    lightId: null,
    key: null,
    valid: false,
    renderCount: 0,
    diagnostics: [],
  }
}

/** Force the next depth render to miss the cache regardless of key. */
export function invalidateSpotShadowAtlas(atlas: SpotShadowAtlas, reason?: string): void {
  atlas.key = null
  atlas.valid = false
  if (reason !== undefined) atlas.diagnostics.push(reason)
}

export interface SpotShadowCacheKeyOptions {
  /** Skip the per-caster content hash when `version` tokens are authoritative. */
  readonly hashGeometry?: boolean
  /** Caster ids excluded from depth (their presence still keys the depth). */
  readonly excludedCasterIds?: ReadonlySet<string> | readonly string[]
}

/**
 * Cache key covering every depth-affecting input: lamp pose/cone/range/
 * near, atlas size, and per caster id + version + cutout revision +
 * cutoff + geometry content hash. Sampling parameters (strength,
 * softness, bias) are intentionally absent. Numbers serialise exactly,
 * so an identical re-seek reproduces the identical key while any later
 * frame's key differs — the reverse-seek staleness guard.
 */
export function spotShadowCacheKey(
  lamp: SpotShadowLamp,
  casters: readonly SpotShadowCaster[],
  atlasSize: number,
  options: SpotShadowCacheKeyOptions = {},
): string {
  const excluded = new Set(options.excludedCasterIds ?? [])
  const hashGeometry = options.hashGeometry !== false
  const casterKeys = casters
    .filter((caster) => caster.castShadow !== false)
    .map((caster) =>
      [
        caster.id,
        caster.version ?? '',
        caster.alphaAt ? (caster.cutoutVersion ?? '') : '',
        caster.alphaAt ? String(caster.alphaCutoff ?? 0.5) : '',
        excluded.has(caster.id) ? 'excluded' : '',
        hashGeometry ? hashSpotShadowTriangles(caster.triangles) : '',
      ].join(':'),
    )
    .sort()
  return JSON.stringify([
    lamp.id,
    lamp.position,
    lamp.direction,
    lamp.outerAngleRadians,
    lamp.range,
    lamp.nearMeters,
    atlasSize,
    casterKeys,
  ])
}

export interface SpotShadowRenderOptions extends SpotShadowCacheKeyOptions {
  /** Re-render even when the cache key matches. */
  readonly force?: boolean
}

export interface SpotShadowRenderReport {
  readonly rendered: boolean
  readonly cached: boolean
  readonly key: string | null
  readonly diagnostics: string[]
}

interface LitTriangle {
  readonly a: Vec3Tuple
  readonly b: Vec3Tuple
  readonly c: Vec3Tuple
  readonly uvA: readonly [number, number]
  readonly uvB: readonly [number, number]
  readonly uvC: readonly [number, number]
}

function toLightSpace(
  point: Vec3Tuple,
  origin: Vec3Tuple,
  basis: SpotShadowLightBasis,
): Vec3Tuple {
  const rel: Vec3Tuple = [point[0] - origin[0], point[1] - origin[1], point[2] - origin[2]]
  return [dot3(rel, basis.right), dot3(rel, basis.up), dot3(rel, basis.forward)]
}

/** Clip a light-space triangle to `z >= near`, interpolating UVs. */
function clipTriangleNear(tri: LitTriangle, near: number): LitTriangle[] {
  const verts: Array<{ p: Vec3Tuple; uv: readonly [number, number] }> = [
    { p: tri.a, uv: tri.uvA },
    { p: tri.b, uv: tri.uvB },
    { p: tri.c, uv: tri.uvC },
  ]
  const clipped: Array<{ p: Vec3Tuple; uv: readonly [number, number] }> = []
  for (let i = 0; i < verts.length; i++) {
    const current = verts[i]!
    const previous = verts[(i + verts.length - 1) % verts.length]!
    const currentInside = current.p[2] >= near
    const previousInside = previous.p[2] >= near
    if (currentInside !== previousInside) {
      const t = (near - previous.p[2]) / (current.p[2] - previous.p[2])
      clipped.push({
        p: [
          previous.p[0] + (current.p[0] - previous.p[0]) * t,
          previous.p[1] + (current.p[1] - previous.p[1]) * t,
          near,
        ],
        uv: [
          previous.uv[0] + (current.uv[0] - previous.uv[0]) * t,
          previous.uv[1] + (current.uv[1] - previous.uv[1]) * t,
        ],
      })
    }
    if (currentInside) clipped.push(current)
  }
  const triangles: LitTriangle[] = []
  for (let i = 1; i + 1 < clipped.length; i++) {
    triangles.push({
      a: clipped[0]!.p, b: clipped[i]!.p, c: clipped[i + 1]!.p,
      uvA: clipped[0]!.uv, uvB: clipped[i]!.uv, uvC: clipped[i + 1]!.uv,
    })
  }
  return triangles
}

/**
 * Ray–triangle in light space (`dir.z === 1`, origin at the lamp), so
 * the hit parameter `t` is exactly the forward depth. Returns barycentric
 * weights `(u, v, w)` alongside `t`, or null on miss/behind.
 */
function rayTriangle(
  dir: Vec3Tuple,
  tri: LitTriangle,
): { readonly t: number; readonly u: number; readonly v: number } | null {
  const e1: Vec3Tuple = [tri.b[0] - tri.a[0], tri.b[1] - tri.a[1], tri.b[2] - tri.a[2]]
  const e2: Vec3Tuple = [tri.c[0] - tri.a[0], tri.c[1] - tri.a[1], tri.c[2] - tri.a[2]]
  const pvec = cross3(dir, e2)
  const det = dot3(e1, pvec)
  if (!Number.isFinite(det) || Math.abs(det) <= 1e-12) return null
  const invDet = 1 / det
  const tvec: Vec3Tuple = [-tri.a[0], -tri.a[1], -tri.a[2]]
  const u = dot3(tvec, pvec) * invDet
  if (u < -1e-9 || u > 1 + 1e-9) return null
  const qvec = cross3(tvec, e1)
  const v = dot3(dir, qvec) * invDet
  if (v < -1e-9 || u + v > 1 + 1e-9) return null
  const t = dot3(e2, qvec) * invDet
  if (!Number.isFinite(t)) return null
  return { t, u, v }
}

/**
 * Render (or reuse) the CPU depth atlas for `lamp` from `casters`.
 * Rasterisation is per-triangle bounded boxes with exact ray–triangle
 * tests in light space, so sloped/depth-discontinuous casters store
 * exact forward depths. Alpha-cutout texels (`alphaAt < alphaCutoff`,
 * default cutoff 0.5) write nothing, letting light through holes.
 * Cache hits return `cached: true` without touching `renderCount`;
 * any key change, `force`, or prior invalidation re-renders.
 */
export function renderSpotShadowDepth(
  atlas: SpotShadowAtlas,
  lamp: SpotShadowLamp,
  casters: readonly SpotShadowCaster[],
  options: SpotShadowRenderOptions = {},
): SpotShadowRenderReport {
  const diagnostics: string[] = []
  const lampValid =
    isFiniteTuple(lamp.position) &&
    isFiniteTuple(lamp.direction) &&
    Math.hypot(...lamp.direction) > 1e-12 &&
    Number.isFinite(lamp.range) &&
    lamp.range > 0 &&
    Number.isFinite(lamp.nearMeters) &&
    lamp.nearMeters > 0 &&
    lamp.nearMeters < lamp.range
  if (!lampValid) {
    diagnostics.push('invalid-lamp')
    atlas.diagnostics.push(...diagnostics)
    atlas.valid = false
    return { rendered: false, cached: false, key: null, diagnostics }
  }
  const tanOuter = Math.tan(lamp.outerAngleRadians)
  if (!(tanOuter > 0) || !Number.isFinite(tanOuter)) {
    // Degenerate cone: nothing can enter it, depth stays empty.
    diagnostics.push('degenerate-cone')
    atlas.depth.fill(1)
    atlas.lightId = lamp.id
    atlas.key = spotShadowCacheKey(lamp, casters, atlas.size, options)
    atlas.valid = true
    atlas.renderCount += 1
    return { rendered: true, cached: false, key: atlas.key, diagnostics }
  }

  const key = spotShadowCacheKey(lamp, casters, atlas.size, options)
  if (options.force !== true && atlas.valid && atlas.key === key && atlas.lightId === lamp.id) {
    return { rendered: false, cached: true, key, diagnostics }
  }

  const excluded = new Set(options.excludedCasterIds ?? [])
  const active = casters.filter(
    (caster) => caster.castShadow !== false && !excluded.has(caster.id),
  )
  if (active.length === 0) diagnostics.push('no-casters')

  const basis = spotShadowLightBasis(lamp.direction)
  const size = atlas.size
  atlas.depth.fill(1)
  for (const caster of active) {
    const cutoff =
      caster.alphaCutoff !== undefined && Number.isFinite(caster.alphaCutoff)
        ? Math.min(1, Math.max(0, caster.alphaCutoff))
        : 0.5
    for (const tri of caster.triangles) {
      const lit: LitTriangle = {
        a: toLightSpace(toTuple(tri.a), lamp.position, basis),
        b: toLightSpace(toTuple(tri.b), lamp.position, basis),
        c: toLightSpace(toTuple(tri.c), lamp.position, basis),
        uvA: tri.uvA ?? [0, 0],
        uvB: tri.uvB ?? [0, 0],
        uvC: tri.uvC ?? [0, 0],
      }
      if (![lit.a, lit.b, lit.c].every(isFiniteTuple)) continue
      for (const clipped of clipTriangleNear(lit, lamp.nearMeters)) {
        const projected = [clipped.a, clipped.b, clipped.c].map((p) => ({
          x: p[0] / (p[2] * tanOuter),
          y: p[1] / (p[2] * tanOuter),
        }))
        const minX = Math.min(...projected.map((p) => p.x))
        const maxX = Math.max(...projected.map((p) => p.x))
        const minY = Math.min(...projected.map((p) => p.y))
        const maxY = Math.max(...projected.map((p) => p.y))
        const tx0 = Math.max(0, Math.floor(((minX * 0.5 + 0.5) * size) - 0.5))
        const tx1 = Math.min(size - 1, Math.ceil(((maxX * 0.5 + 0.5) * size) - 0.5))
        const ty0 = Math.max(0, Math.floor(((minY * 0.5 + 0.5) * size) - 0.5))
        const ty1 = Math.min(size - 1, Math.ceil(((maxY * 0.5 + 0.5) * size) - 0.5))
        if (tx1 < tx0 || ty1 < ty0) continue
        for (let ty = ty0; ty <= ty1; ty++) {
          const ndcY = ((ty + 0.5) / size) * 2 - 1
          for (let tx = tx0; tx <= tx1; tx++) {
            const ndcX = ((tx + 0.5) / size) * 2 - 1
            const dir: Vec3Tuple = [ndcX * tanOuter, ndcY * tanOuter, 1]
            const hit = rayTriangle(dir, clipped)
            if (hit === null) continue
            const z = hit.t
            if (z < lamp.nearMeters || z > lamp.range) continue
            if (caster.alphaAt) {
              const w = 1 - hit.u - hit.v
              const u = w * clipped.uvA[0] + hit.u * clipped.uvB[0] + hit.v * clipped.uvC[0]
              const v = w * clipped.uvA[1] + hit.u * clipped.uvB[1] + hit.v * clipped.uvC[1]
              const alpha = caster.alphaAt(u, v)
              if (!Number.isFinite(alpha) || alpha < cutoff) continue
            }
            const depthIndex = ty * size + tx
            const normalised = z / lamp.range
            if (normalised < atlas.depth[depthIndex]!) {
              atlas.depth[depthIndex] = normalised
            }
          }
        }
      }
    }
  }
  atlas.lightId = lamp.id
  atlas.key = key
  atlas.valid = true
  atlas.renderCount += 1
  atlas.diagnostics.push(...diagnostics)
  return { rendered: true, cached: false, key, diagnostics }
}

/**
 * Upload-ready texture for the atlas: a float red-channel
 * `DataTexture` (`flipY` false, nearest) wrapping a copy of the depth.
 * The host disposes it; after re-rendering into the
 * same atlas, call {@link updateSpotShadowAtlasTexture} or upload a
 * fresh one. Nearest filtering is deliberate: PCF taps are manual
 * texel offsets, so the result never depends on
 * `OES_texture_float_linear` availability.
 */
export function spotShadowAtlasToTexture(atlas: SpotShadowAtlas): THREE.DataTexture {
  const texture = new THREE.DataTexture(
    new Float32Array(atlas.depth),
    atlas.size,
    atlas.size,
    THREE.RedFormat,
    THREE.FloatType,
  )
  texture.flipY = false
  texture.minFilter = THREE.NearestFilter
  texture.magFilter = THREE.NearestFilter
  texture.needsUpdate = true
  return texture
}

/** Refresh an existing texture from a re-rendered atlas (same size required). */
export function updateSpotShadowAtlasTexture(
  texture: THREE.DataTexture,
  atlas: SpotShadowAtlas,
): boolean {
  if (texture.image.width !== atlas.size || texture.image.height !== atlas.size) return false
  const data = texture.image.data as Float32Array
  data.set(atlas.depth)
  texture.needsUpdate = true
  return true
}

// ---------------------------------------------------------------------------
// Sampling: slope bias + PCF penumbra + strength (CPU reference)
// ---------------------------------------------------------------------------

/** Slope-dependent bias pair for one fragment (mirrored in GLSL). */
export interface SpotShadowBias {
  /** Meters pushed along the world normal before projection. */
  readonly normalBiasMeters: number
  /** Meters subtracted from forward depth before compare. */
  readonly depthBiasMeters: number
  /** World texel size at the fragment depth (meters). */
  readonly texelWorldMeters: number
}

/**
 * The single bias formula shared by CPU sampling and (token-mirrored) the
 * GLSL helper: with `s = 1 - NdotL`, texel world size
 * `w = 2·z·tanOuter/atlasSize`,
 * `normalBias = normalScale · w · (1 + 2s)`,
 * `depthBias = baseBias + biasScale · w · (0.5 + 2s)`.
 * Grazing fragments (`s → 1`) receive ~3× the frontal bias.
 */
export function computeSpotShadowBias(input: {
  readonly forwardDepthMeters: number
  readonly tanOuter: number
  readonly atlasSize: number
  readonly ndl: number
  readonly sampling: Pick<SpotShadowSamplingParams, 'biasScale' | 'normalBiasScale' | 'baseBiasMeters'>
}): SpotShadowBias {
  const z = Number.isFinite(input.forwardDepthMeters) ? Math.max(input.forwardDepthMeters, 0) : 0
  const tanOuter = Number.isFinite(input.tanOuter) && input.tanOuter > 0 ? input.tanOuter : 0
  const size = input.atlasSize > 0 ? input.atlasSize : SPOT_SHADOW_ATLAS_SIZE
  const texelWorldMeters = (2 * z * tanOuter) / size
  const slope = 1 - clamp01(input.ndl)
  return {
    texelWorldMeters,
    normalBiasMeters: input.sampling.normalBiasScale * texelWorldMeters * (1 + 2 * slope),
    depthBiasMeters:
      input.sampling.baseBiasMeters +
      input.sampling.biasScale * texelWorldMeters * (0.5 + 2 * slope),
  }
}

export interface SpotShadowFragment {
  readonly position: SpotShadowVec3
  readonly normal: SpotShadowVec3
}

export interface SpotShadowVisibilityResult {
  /** Strength-applied visibility in [0, 1] (1 = fully lit). */
  readonly visibility: number
  /** Raw PCF visibility before strength blending. */
  readonly rawVisibility: number
  /** Present only on the graceful fallback (no usable depth map). */
  readonly diagnostic?: string
}

function unavailableResult(): SpotShadowVisibilityResult {
  return { visibility: 1, rawVisibility: 1, diagnostic: SPOT_SHADOW_MAP_UNAVAILABLE }
}

/**
 * Sample shadow visibility at a world fragment — the CPU mirror of the
 * GLSL `spotShadowVisibilityForSlot` (minus slot gating, which the plan
 * makes structural). Fallback contract: invalid/unrendered atlas, atlas
 * owned by another lamp, degenerate cone, or a fragment outside the
 * light frustum all return fully lit; only the first two carry the
 * `'shadow-map-unavailable'` diagnostic.
 */
export function sampleSpotShadowVisibility(
  atlas: SpotShadowAtlas | null,
  lamp: SpotShadowLamp,
  fragment: SpotShadowFragment,
  sampling: SpotShadowSamplingParams,
): SpotShadowVisibilityResult {
  if (atlas === null || !atlas.valid || atlas.key === null || atlas.lightId !== lamp.id) {
    return unavailableResult()
  }
  const position = toTuple(fragment.position)
  const normalRaw = toTuple(fragment.normal)
  if (!isFiniteTuple(position)) return unavailableResult()
  const tanOuter = Math.tan(lamp.outerAngleRadians)
  if (!(tanOuter > 0) || !Number.isFinite(tanOuter)) return { visibility: 1, rawVisibility: 1 }

  const basis = spotShadowLightBasis(lamp.direction)
  const rel0: Vec3Tuple = [
    position[0] - lamp.position[0],
    position[1] - lamp.position[1],
    position[2] - lamp.position[2],
  ]
  const z0 = dot3(rel0, basis.forward)
  if (z0 < lamp.nearMeters || z0 > lamp.range) return { visibility: 1, rawVisibility: 1 }

  const toLight = normalizeOr(
    [-rel0[0], -rel0[1], -rel0[2]] as Vec3Tuple,
    [0, 1, 0],
  )
  const normalLength = Math.hypot(...normalRaw)
  const hasNormal = Number.isFinite(normalLength) && normalLength > 1e-12 && isFiniteTuple(normalRaw)
  const normal = hasNormal ? normalizeOr(normalRaw, [0, 1, 0]) : ([0, 0, 0] as Vec3Tuple)
  const ndl = hasNormal ? clamp01(dot3(normal, toLight)) : 0
  const bias = computeSpotShadowBias({
    forwardDepthMeters: z0,
    tanOuter,
    atlasSize: atlas.size,
    ndl,
    sampling,
  })
  const pushed: Vec3Tuple = [
    position[0] + normal[0] * bias.normalBiasMeters,
    position[1] + normal[1] * bias.normalBiasMeters,
    position[2] + normal[2] * bias.normalBiasMeters,
  ]
  const rel: Vec3Tuple = [
    pushed[0] - lamp.position[0],
    pushed[1] - lamp.position[1],
    pushed[2] - lamp.position[2],
  ]
  const z = dot3(rel, basis.forward)
  if (z < lamp.nearMeters || z > lamp.range) return { visibility: 1, rawVisibility: 1 }
  const ndcX = dot3(rel, basis.right) / (z * tanOuter)
  const ndcY = dot3(rel, basis.up) / (z * tanOuter)
  const uvX = ndcX * 0.5 + 0.5
  const uvY = ndcY * 0.5 + 0.5
  if (uvX < 0 || uvX > 1 || uvY < 0 || uvY > 1) return { visibility: 1, rawVisibility: 1 }

  const fragmentDepth = Math.min(1, Math.max(0, (z - bias.depthBiasMeters) / lamp.range))
  const radiusUv = sampling.radiusTexels / atlas.size
  let occluded = 0
  for (const [dx, dy] of SPOT_SHADOW_PCF_TAPS) {
    const tapX = uvX + dx * radiusUv
    const tapY = uvY + dy * radiusUv
    if (tapX < 0 || tapX > 1 || tapY < 0 || tapY > 1) continue
    const tx = Math.min(atlas.size - 1, Math.max(0, Math.floor(tapX * atlas.size)))
    const ty = Math.min(atlas.size - 1, Math.max(0, Math.floor(tapY * atlas.size)))
    const stored = atlas.depth[ty * atlas.size + tx]!
    if (fragmentDepth > stored) occluded += 1
  }
  const rawVisibility = 1 - occluded / SPOT_SHADOW_PCF_TAPS.length
  const strength = clamp01(sampling.strength)
  return {
    visibility: 1 + (rawVisibility - 1) * strength,
    rawVisibility,
  }
}

/**
 * Convenience: sample with a resolved plan's lamp + sampling parameters.
 * An atlas rendered at a different size than the plan requested is a
 * host wiring error (texel-world bias would disagree with the shader's
 * `1/atlasSize` uniform), so it falls back lit with the unavailable
 * diagnostic rather than sampling misleading depth.
 */
export function spotShadowVisibilityForPlan(
  atlas: SpotShadowAtlas | null,
  plan: ResolvedSpotShadowPlan,
  fragment: SpotShadowFragment,
): SpotShadowVisibilityResult {
  if (atlas !== null && atlas.size !== plan.atlasSize) return unavailableResult()
  return sampleSpotShadowVisibility(atlas, plan.lamp, fragment, plan.sampling)
}

// ---------------------------------------------------------------------------
// Scattering reuse (R06/R07 consumer stand-in, CPU level)
// ---------------------------------------------------------------------------

export interface SpotShadowScatteringInput {
  /** Volume sample point in world meters. */
  readonly point: SpotShadowVec3
  /** Spot cone cosines (from the resolved slot). */
  readonly cosInner: number
  readonly cosOuter: number
  /** Extinction density in 1/meters for the exponential term; default 0. */
  readonly density?: number
  /** Sampling parameters; defaults to the plan's when a plan is given. */
  readonly sampling?: SpotShadowSamplingParams
}

export interface SpotShadowScatteringResult {
  /** Multiplicative factor in [0, 1]: cone × shadow visibility × extinction. */
  readonly factor: number
  readonly coneWeight: number
  /** Shadow visibility at the point (strength-applied); 1 when unavailable. */
  readonly visibility: number
  readonly diagnostic?: string
}

/**
 * In-scattering factor at a volume point, reusing the exact surface
 * visibility: cone weight (R03 smoothstep) × shadow visibility at the
 * point (depth-blocked cone ⇒ deep points scatter nothing) ×
 * `exp(-density · distanceFromLamp)`. The world normal for the bias is
 * taken facing the lamp (a volume point has no surface normal; the
 * slope term then uses the radial direction, the least-biased choice).
 * When no usable atlas exists the point still scatters by cone weight
 * alone, with the fallback diagnostic — R06 fog, when it lands, composes
 * its transmittance outside this factor and must reuse the same
 * visibility rather than ray-marching a second shadow query.
 */
export function evaluateSpotShadowScattering(
  atlas: SpotShadowAtlas | null,
  lamp: SpotShadowLamp,
  input: SpotShadowScatteringInput,
  samplingFallback?: SpotShadowSamplingParams,
): SpotShadowScatteringResult {
  const point = toTuple(input.point)
  if (!isFiniteTuple(point)) {
    return { factor: 0, coneWeight: 0, visibility: 1, diagnostic: SPOT_SHADOW_MAP_UNAVAILABLE }
  }
  const toPoint: Vec3Tuple = [
    point[0] - lamp.position[0],
    point[1] - lamp.position[1],
    point[2] - lamp.position[2],
  ]
  const distance = Math.hypot(...toPoint)
  const coneWeight =
    distance > 1e-9
      ? spotConeWeight(
          dot3(normalizeOr(toPoint, [0, 0, -1]), normalizeOr(lamp.direction, [0, 0, -1])),
          input.cosInner,
          input.cosOuter,
        )
      : 1
  const sampling = input.sampling ?? samplingFallback
  let visibility = 1
  let diagnostic: string | undefined
  if (sampling !== undefined) {
    // Bias normal faces the lamp along the radial direction.
    const facingLamp: Vec3Tuple =
      distance > 1e-12
        ? ([-toPoint[0] / distance, -toPoint[1] / distance, -toPoint[2] / distance] as Vec3Tuple)
        : [0, 1, 0]
    const sampled = sampleSpotShadowVisibility(
      atlas,
      lamp,
      { position: point, normal: facingLamp },
      sampling,
    )
    visibility = sampled.visibility
    diagnostic = sampled.diagnostic
  } else if (atlas === null || !atlas.valid || atlas.key === null || atlas.lightId !== lamp.id) {
    diagnostic = SPOT_SHADOW_MAP_UNAVAILABLE
  }
  const density =
    input.density !== undefined && Number.isFinite(input.density) && input.density > 0
      ? input.density
      : 0
  const extinction = Math.exp(-density * (Number.isFinite(distance) ? distance : 0))
  return {
    factor: coneWeight * visibility * extinction,
    coneWeight,
    visibility,
    ...(diagnostic === undefined ? {} : { diagnostic }),
  }
}

// ---------------------------------------------------------------------------
// GLSL mirror (functions only; uniforms are declared by ditheredLighting.ts,
// exactly like typedRectSample's use of the vWorldPosition varying)
// ---------------------------------------------------------------------------

/**
 * GLSL spot-shadow helpers. Pure functions of their arguments plus the
 * shared uniforms `uSpotShadowMap` (sampler2D), `uSpotShadowActive`,
 * `uSpotShadowSlot`, `uSpotShadowStrength`, `uSpotShadowParams`
 * (near, far, tanOuter, 1/atlasSize) and `uSpotShadowBias` (biasScale,
 * normalBiasScale, baseBiasMeters, radiusTexels) — declared in the
 * dithered fragment header. Mirrors {@link computeSpotShadowBias} and
 * {@link sampleSpotShadowVisibility} exactly: same least-aligned basis,
 * same 3×3 tap loop, same out-of-frustum = lit rule.
 *
 * The typed spot branch lives in `typedLightShading.ts` (not edited
 * here); {@link applySpotShadowToTypedGlsl} performs the two anchored
 * multiplications that wire this visibility into that branch.
 */
export const SPOT_SHADOW_GLSL = /* glsl */ `
vec3 spotShadowBasisRef(vec3 f) {
  vec3 a = abs(f);
  return (a.x <= a.y && a.x <= a.z) ? vec3(1.0, 0.0, 0.0)
    : (a.y <= a.z) ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, 1.0);
}
float spotShadowVisibilityForSlot(
  int slot,
  vec3 lightPos,
  vec3 lightDir,
  float range,
  vec3 worldPos,
  vec3 worldNormal,
  float ndl
) {
  if (uSpotShadowActive < 0.5 || slot != uSpotShadowSlot) {
    return 1.0;
  }
  float tanOuter = uSpotShadowParams.z;
  if (!(tanOuter > 0.0)) {
    return 1.0;
  }
  vec3 fwd = normalize(lightDir);
  vec3 right = normalize(cross(spotShadowBasisRef(fwd), fwd));
  vec3 up = cross(fwd, right);
  float nearPlane = uSpotShadowParams.x;
  float farPlane = max(uSpotShadowParams.y, 0.0001);
  vec3 rel0 = worldPos - lightPos;
  float z0 = dot(rel0, fwd);
  if (z0 < nearPlane || z0 > farPlane) {
    return 1.0;
  }
  float slope = 1.0 - clamp(ndl, 0.0, 1.0);
  float texelWorld = 2.0 * max(z0, 0.0) * tanOuter * uSpotShadowParams.w;
  float normalBias = uSpotShadowBias.y * texelWorld * (1.0 + 2.0 * slope);
  float depthBias = uSpotShadowBias.z
    + uSpotShadowBias.x * texelWorld * (0.5 + 2.0 * slope);
  vec3 normalLen = worldNormal;
  float normalLength = length(normalLen);
  vec3 biasedPos = worldPos;
  if (normalLength > 1e-6) {
    biasedPos = worldPos + (normalLen / normalLength) * normalBias;
  }
  vec3 rel = biasedPos - lightPos;
  float z = dot(rel, fwd);
  if (z < nearPlane || z > farPlane) {
    return 1.0;
  }
  vec2 ndc = vec2(dot(rel, right), dot(rel, up)) / (z * tanOuter);
  vec2 uv = ndc * 0.5 + 0.5;
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    return 1.0;
  }
  float fragDepth = clamp((z - depthBias) / farPlane, 0.0, 1.0);
  vec2 radiusUv = vec2(uSpotShadowBias.w) * uSpotShadowParams.w;
  float occluded = 0.0;
  for (int dx = -1; dx <= 1; dx++) {
    for (int dy = -1; dy <= 1; dy++) {
      vec2 tapUv = uv + vec2(float(dx), float(dy)) * radiusUv;
      if (tapUv.x >= 0.0 && tapUv.x <= 1.0 && tapUv.y >= 0.0 && tapUv.y <= 1.0) {
        float stored = texture2D(uSpotShadowMap, tapUv).r;
        if (fragDepth > stored) {
          occluded += 1.0;
        }
      }
    }
  }
  float rawVisibility = 1.0 - occluded / 9.0;
  return mix(1.0, rawVisibility, clamp(uSpotShadowStrength, 0.0, 1.0));
}
// ${SPOT_SHADOW_SHADER_MARKER} (R08)
`

/** Exact typed-spot diffuse line in `typedLightShading.ts` (anchor 1). */
export const SPOT_SHADOW_TYPED_DIFFUSE_ANCHOR =
  'typedLightVec += color * (intensity * attenuation * cone * ndl);'
/** Exact typed-spot specular tail in `typedLightShading.ts` (anchor 2). */
export const SPOT_SHADOW_TYPED_SPECULAR_ANCHOR =
  '* (intensity * attenuation * cone);'

/**
 * Wire the shadow visibility into the R03 typed-spot GLSL without
 * editing `typedLightShading.ts`: both spot accumulations gain a
 * `* spotShadowVis` factor declared once per spot-slot iteration.
 * Returns `applied: false` (input unchanged, spots render unshadowed)
 * if either anchor is absent — the dithered-lighting tests pin the
 * anchors so an upstream edit fails loudly in CI rather than silently
 * losing shadows. `range` in the spot branch is already in scope.
 */
export function applySpotShadowToTypedGlsl(glsl: string): {
  readonly glsl: string
  readonly applied: boolean
} {
  const diffuseCount = glsl.split(SPOT_SHADOW_TYPED_DIFFUSE_ANCHOR).length - 1
  const specularCount = glsl.split(SPOT_SHADOW_TYPED_SPECULAR_ANCHOR).length - 1
  if (diffuseCount !== 1 || specularCount !== 1) {
    return { glsl, applied: false }
  }
  const withDeclaration = glsl.replace(
    SPOT_SHADOW_TYPED_DIFFUSE_ANCHOR,
    [
      'float spotShadowVis = spotShadowVisibilityForSlot(i, uTypedPositions[i], uTypedDirections[i], range, vWorldPosition, spotShadowWorldNormal, ndl);',
      '            typedLightVec += color * (intensity * attenuation * cone * ndl * spotShadowVis);',
    ].join('\n'),
  )
  const withSpecular = withDeclaration.replace(
    SPOT_SHADOW_TYPED_SPECULAR_ANCHOR,
    '* (intensity * attenuation * cone * spotShadowVis);',
  )
  return { glsl: withSpecular, applied: withSpecular !== glsl }
}
