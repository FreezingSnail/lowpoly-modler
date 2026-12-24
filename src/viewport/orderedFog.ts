/**
 * Deterministic dithered distance and height fog (R06,
 * lowpoly-modler-5pss.3.6).
 *
 * Pure CPU reference + GLSL mirror for the opt-in fog path in
 * `ditheredLighting.ts`, following the R03/R05/R08 pattern: this
 * module owns the math headlessly testable, the viewport shader
 * consumes the GLSL snippet plus shared uniforms, and absent fog
 * (`resolveOrderedFog` → `null`) leaves the legacy/R05 final colour
 * and alpha verbatim.
 *
 * Contracts (docs/planning/2026-12-24-cinematics/rendering.md, "Fog
 * that retains the pattern" and steps 4–5):
 * - **Analytic factor.** The ray is clamped to the visible interval
 *   `[clearDistance, min(depth, farDistance)]` (far saturation is
 *   explicit: beyond `farDistance` the factor plateaus at its far
 *   value; absent far means unbounded). Constant density gives
 *   transmittance `T = exp(-density · length)`. Height fog uses
 *   density `heightDensity · exp(-max(y - referenceHeight, 0) /
 *   heightScale)` integrated analytically along the ray (split at
 *   the reference-height crossing, horizontal-ray limit included),
 *   so below the reference height the layer is at full density and
 *   above it decays exponentially with `heightScale` meters. Total
 *   optical depth is capped at {@link ORDERED_FOG_MAX_TAU} so the
 *   exponent is always bounded (`exp(-16)` ≈ 1.1e-7).
 * - **Ordered coverage.** For continuous coverage `a = 1 - T` and
 *   `N` levels (`N >= 2`), `u = a · (N - 1)`; the upper neighbour is
 *   selected when `fract(u)` exceeds the centered Bayer threshold
 *   of this cell, and `a_ordered = level / (N - 1)`. The applied
 *   coverage mixes continuous and ordered by `orderedStrength`:
 *   `a_mix = mix(a, a_ordered, orderedStrength)`. Over a full 4×4
 *   Bayer tile the mean ordered coverage matches `a` within one
 *   neighbour increment (`1/(N-1)`) divided by 16 — the thresholds
 *   are `(k + 0.5)/16`, so the count of cells rounding up differs
 *   from `fract(u)` by at most `1/16` (tested).
 * - **Phase offset.** Fog cells add {@link ORDERED_FOG_CELL_PHASE}
 *   `(1, 2)` after flooring, a documented, constant decorrelation
 *   from surface grain/cinematic masks that share the Bayer table
 *   (integer cell offset: tile statistics unchanged).
 * - **Tinted scattering.** The transmitted scene composes with
 *   `tintLinear · scattering` at the mixed coverage:
 *   `out = scene · (1 - a_mix) + fogColor · a_mix` (in premultiplied
 *   space for partial alpha, below). `scattering = 0` or a black
 *   tint fades distant surfaces to black; the default neutral tint
 *   produces the retro grey mist. Distant emission is attenuated
 *   with the surface (the shader fogs the finished lit colour,
 *   before display conversion and glow extraction).
 * - **Anchors, no frame noise.** `anchor: 'screen'` floors logical
 *   pixels (top-left origin, device pixels divided by the pushed
 *   pixel ratio, flipped by the pushed logical height) by `cellPx`;
 *   DPR 1 and 2 at the same logical size therefore agree, and aspect
 *   only changes which logical pixels exist. `anchor: 'world'`
 *   projects the world position on the dominant-normal plane
 *   (cinematic-restCell pairing) by `worldCellSize`, so a fixed
 *   surface point keeps its cell under camera translation; a
 *   footprint fade (pixels-per-cell `smoothstep(1, 2, ·)`, grain
 *   semantics) fades under-resolved world cells toward continuous
 *   coverage. Drift is explicit: cell-plane coordinates subtract
 *   `drift · timeSeconds`, where `timeSeconds` is caller-supplied
 *   timeline time (frame / fps) — there is no wall clock, frame
 *   counter or randomness anywhere, so repeated seeks at the same
 *   sample are bit-identical and a stationary camera cannot flicker.
 * - **Background / sky policy.** Empty depth (no surface) follows
 *   `backgroundPolicy`: `'clear'` (default) returns the requested
 *   clear colour/alpha exactly — black stays black, transparent
 *   stays transparent; `'sky'` evaluates fog at `skyDistance`
 *   (default: `farDistance`, else 100 m) and composites it over the
 *   clear colour. The surface shader has no empty fragments, so the
 *   sky path is consumed by the host background pass (see evidence
 *   3.6 wiring notes); the CPU/GLSL background helpers are the shared
 *   contract for that pass.
 * - **Alpha policy.** Fog operates on premultiplied colour.
 *   `alphaPolicy: 'preserve'` (default) never invents coverage:
 *   `P' = P·(1-a) + fog·a·A`, `A' = A` — a fully transparent texel
 *   (A = 0) stays transparent (its returned straight RGB is defined
 *   as the fog colour, premultiplied 0), and partial-alpha edges
 *   scale linearly. `'coverage'` treats fog as an over-layer:
 *   `A' = a + A·(1-a)`, `P' = fog·a + P·(1-a)`, so fog-only pixels
 *   (A = 0) get alpha exactly `a` and premultiplied `fog·a`. At
 *   A = 1 both policies agree. Transparent geometry is fogged at its
 *   own fragment depth under either policy.
 *
 * Persistence is deliberately not claimed here: the record shape is
 * defined in this module, property lanes register through the
 * `propertyLanes.ts` extension point (`createPropertyRegistry`, the
 * R02/R05 pattern), and the document/manifest owner wires the record
 * into `ProjectPresentation.orderedFog` (precise wiring in evidence
 * 3.6 — `document.ts`/`projectManifest.ts` are explicitly out of
 * scope for this bead). This module never imports
 * `ditheredLighting.ts` (that file imports this one's GLSL), so the
 * Bayer table below is a mirror pinned by tests, like R05's.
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
import { createCinematicPropertyRegistry } from './cinematicTone'

/** RGB triple in linear working space (values may exceed 1 when fogged HDR). */
export type OrderedFogRgb = readonly [number, number, number]

export interface OrderedFogVec3 {
  readonly x: number
  readonly y: number
  readonly z: number
}

/** Cell anchoring: logical output pixels or world-projected meters. */
export type OrderedFogAnchor = 'screen' | 'world'

/** Surface alpha handling: never invent coverage, or fog as an over-layer. */
export type OrderedFogAlphaPolicy = 'preserve' | 'coverage'

/** Empty-depth handling: keep the clear colour, or fog the sky. */
export type OrderedFogBackgroundPolicy = 'clear' | 'sky'

/**
 * Authored ordered-fog record (all fields optional; absence of the
 * record itself is the legacy opt-out). Ranges are enforced by
 * {@link resolveOrderedFog}; lanes register the same domains.
 */
export interface OrderedFogRecord {
  /** Absent/`true` = active when the record is present; `false` = off. */
  readonly enabled?: boolean
  /** Constant density in 1/meters, [0, 4]; default 0.04. */
  readonly density?: number
  /** Height-layer density at/below the reference height, 1/meters, [0, 4]; default 0. */
  readonly heightDensity?: number
  /** Fog starts after this ray distance in meters, [0, 1e6]; default 0. */
  readonly clearDistance?: number
  /**
   * Saturation distance in meters; absent = unbounded. Resolved far
   * is clamped up to the clear distance so animated crossings of
   * the coupled pair can never invert the interval.
   */
  readonly farDistance?: number
  /**
   * Empty-depth (sky) evaluation distance in meters, (0, 1e6];
   * default `farDistance`, else 100. Only read under
   * `backgroundPolicy: 'sky'`.
   */
  readonly skyDistance?: number
  /** Ordered coverage levels including 0 and 1, integer [2, 32]; default 4. */
  readonly levels?: number
  /** Continuous↔ordered mix, [0, 1]; default 0.9 (retro-leaning). */
  readonly orderedStrength?: number
  /** Screen-anchor cell size in logical pixels, [1, 16]; default 2. */
  readonly cellPx?: number
  /** World-anchor cell size in meters, (0, 10]; default 1/64. */
  readonly worldCellSize?: number
  /** Cell anchoring; default `'screen'`. */
  readonly anchor?: OrderedFogAnchor
  /** Fog tint as sRGB bytes [r,g,b] each [0, 255]; default neutral grey 128. */
  readonly tint?: readonly [number, number, number]
  /** Inscattering multiplier on the tint, [0, 4]; default 1. 0 fades to black. */
  readonly scattering?: number
  /** Height-layer reference height in meters (full density at/below); default 0. */
  readonly referenceHeight?: number
  /** Height-layer exponential scale in meters, (0, 1000]; default 5. */
  readonly heightScale?: number
  /** Cell-plane drift in plane units/second (logical px or world m); default 0. */
  readonly driftX?: number
  /** Cell-plane drift Y in plane units/second; default 0. */
  readonly driftY?: number
  /** Surface alpha policy; default `'preserve'`. */
  readonly alphaPolicy?: OrderedFogAlphaPolicy
  /** Empty-depth policy; default `'clear'`. */
  readonly backgroundPolicy?: OrderedFogBackgroundPolicy
}

/** Sanitized ordered-fog record; `resolveOrderedFog` output. */
export interface ResolvedOrderedFog {
  readonly density: number
  readonly heightDensity: number
  readonly clearDistance: number
  /** Saturation distance, or null = unbounded. */
  readonly farDistance: number | null
  /** Sky evaluation distance (farDistance, else 100); always finite > 0. */
  readonly skyDistance: number
  readonly levels: number
  readonly orderedStrength: number
  readonly cellPx: number
  readonly worldCellSize: number
  readonly anchor: OrderedFogAnchor
  /** Fog tint converted to linear working space, each channel [0, 1]. */
  readonly tintLinear: OrderedFogRgb
  readonly scattering: number
  readonly referenceHeight: number
  readonly heightScale: number
  readonly driftX: number
  readonly driftY: number
  readonly alphaPolicy: OrderedFogAlphaPolicy
  readonly backgroundPolicy: OrderedFogBackgroundPolicy
}

function srgbByteToLinear(byte: number): number {
  return srgbChannelToLinear(byte / 255)
}

/** Defaults applied per-field by {@link resolveOrderedFog}. */
export const DEFAULT_ORDERED_FOG: ResolvedOrderedFog = Object.freeze({
  density: 0.04,
  heightDensity: 0,
  clearDistance: 0,
  farDistance: null,
  skyDistance: 100,
  levels: 4,
  orderedStrength: 0.9,
  cellPx: 2,
  worldCellSize: 1 / 64,
  anchor: 'screen',
  tintLinear: Object.freeze([
    srgbByteToLinear(128),
    srgbByteToLinear(128),
    srgbByteToLinear(128),
  ]) as OrderedFogRgb,
  scattering: 1,
  referenceHeight: 0,
  heightScale: 5,
  driftX: 0,
  driftY: 0,
  alphaPolicy: 'preserve',
  backgroundPolicy: 'clear',
})

/**
 * Shipped retro preset (rendering.md): 4 levels, 2 logical-pixel
 * cells, high ordered strength (0.9), neutral desaturated tint,
 * screen anchoring, clear-background policy.
 */
export const RETRO_ORDERED_FOG_PRESET: OrderedFogRecord = Object.freeze({
  density: 0.06,
  heightDensity: 0.02,
  clearDistance: 2,
  farDistance: 40,
  levels: 4,
  orderedStrength: 0.9,
  cellPx: 2,
  anchor: 'screen',
  tint: Object.freeze([128, 128, 128]) as readonly [number, number, number],
  scattering: 1,
  referenceHeight: 0,
  heightScale: 4,
  alphaPolicy: 'preserve',
  backgroundPolicy: 'clear',
})

export const ORDERED_FOG_LEVELS_MIN = 2
export const ORDERED_FOG_LEVELS_MAX = 32
export const ORDERED_FOG_CELL_PX_MIN = 1
export const ORDERED_FOG_CELL_PX_MAX = 16
export const ORDERED_FOG_DENSITY_MAX = 4
export const ORDERED_FOG_HEIGHT_DENSITY_MAX = 4
export const ORDERED_FOG_DISTANCE_MAX = 1e6
export const ORDERED_FOG_SKY_DISTANCE_DEFAULT = 100
export const ORDERED_FOG_HEIGHT_SCALE_MIN = 1e-6
export const ORDERED_FOG_HEIGHT_SCALE_MAX = 1000
export const ORDERED_FOG_WORLD_CELL_SIZE_MIN = 1e-6
export const ORDERED_FOG_WORLD_CELL_SIZE_MAX = 10
export const ORDERED_FOG_SCATTERING_MAX = 4
export const ORDERED_FOG_DRIFT_MAX = 100
/** Bounded optical depth: the exponential argument never goes below -16. */
export const ORDERED_FOG_MAX_TAU = 16
/** Shader sentinel for an unbounded far distance. */
export const ORDERED_FOG_UNBOUNDED_FAR = 1e9
/**
 * Constant integer cell offset between fog masks and surface masks
 * sharing the Bayer table (documented phase offset, tile-invariant).
 */
export const ORDERED_FOG_CELL_PHASE: Readonly<{ x: number; y: number }> = Object.freeze({
  x: 1,
  y: 2,
})

function clampRange(value: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
}

function clampLevels(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(
    ORDERED_FOG_LEVELS_MAX,
    Math.max(ORDERED_FOG_LEVELS_MIN, Math.round(value)),
  )
}

function clampTintByte(value: number, fallback: number): number {
  return Number.isFinite(value) ? Math.min(255, Math.max(0, value)) : fallback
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

/**
 * Resolve an authored record into a sanitized fog record, or `null`
 * when fog is absent/disabled (the legacy path). Each field clamps
 * independently; non-finite values fall back to the field default.
 * Coupled pair: resolved far is clamped up to at least the resolved
 * clear distance (an animated crossing can never invert the visible
 * interval; equal bounds mean a zero-length, fog-free interval).
 * Pure: never mutates the input.
 */
export type OrderedFogRecordInput = OrderedFogRecord | ResolvedOrderedFog

export function resolveOrderedFog(
  record: OrderedFogRecordInput | null | undefined,
): ResolvedOrderedFog | null {
  if (record === null || record === undefined) return null
  if ((record as OrderedFogRecord).enabled === false) return null
  const d = DEFAULT_ORDERED_FOG
  const clearDistance = clampRange(
    record.clearDistance ?? d.clearDistance,
    0,
    ORDERED_FOG_DISTANCE_MAX,
    d.clearDistance,
  )
  let farDistance: number | null = null
  const farRaw = (record as { readonly farDistance?: number | null }).farDistance
  if (farRaw !== undefined && farRaw !== null && Number.isFinite(farRaw)) {
    farDistance = Math.max(
      clearDistance,
      Math.min(ORDERED_FOG_DISTANCE_MAX, Math.max(0, farRaw)),
    )
  }
  const tint = (record as OrderedFogRecord).tint
  const resolvedTint = (record as ResolvedOrderedFog).tintLinear
  const tintLinear: [number, number, number] =
    tint === undefined && Array.isArray(resolvedTint)
      ? [
          clampRange(resolvedTint[0]!, 0, 1, srgbByteToLinear(128)),
          clampRange(resolvedTint[1]!, 0, 1, srgbByteToLinear(128)),
          clampRange(resolvedTint[2]!, 0, 1, srgbByteToLinear(128)),
        ]
      : [
          srgbByteToLinear(clampTintByte(tint?.[0] ?? 128, 128)),
          srgbByteToLinear(clampTintByte(tint?.[1] ?? 128, 128)),
          srgbByteToLinear(clampTintByte(tint?.[2] ?? 128, 128)),
        ]
  return {
    density: clampRange(record.density ?? d.density, 0, ORDERED_FOG_DENSITY_MAX, d.density),
    heightDensity: clampRange(
      record.heightDensity ?? d.heightDensity,
      0,
      ORDERED_FOG_HEIGHT_DENSITY_MAX,
      d.heightDensity,
    ),
    clearDistance,
    farDistance,
    skyDistance: positiveClamped(
      record.skyDistance,
      ORDERED_FOG_WORLD_CELL_SIZE_MIN,
      ORDERED_FOG_DISTANCE_MAX,
      farDistance ?? ORDERED_FOG_SKY_DISTANCE_DEFAULT,
    ),
    levels: clampLevels(record.levels ?? d.levels, d.levels),
    orderedStrength: clampRange(record.orderedStrength ?? d.orderedStrength, 0, 1, d.orderedStrength),
    cellPx: clampRange(record.cellPx ?? d.cellPx, ORDERED_FOG_CELL_PX_MIN, ORDERED_FOG_CELL_PX_MAX, d.cellPx),
    worldCellSize: positiveClamped(
      record.worldCellSize,
      ORDERED_FOG_WORLD_CELL_SIZE_MIN,
      ORDERED_FOG_WORLD_CELL_SIZE_MAX,
      d.worldCellSize,
    ),
    anchor: record.anchor === 'world' ? 'world' : 'screen',
    tintLinear,
    scattering: clampRange(record.scattering ?? d.scattering, 0, ORDERED_FOG_SCATTERING_MAX, d.scattering),
    referenceHeight: clampRange(
      record.referenceHeight ?? d.referenceHeight,
      -ORDERED_FOG_DISTANCE_MAX,
      ORDERED_FOG_DISTANCE_MAX,
      d.referenceHeight,
    ),
    heightScale: positiveClamped(
      record.heightScale,
      ORDERED_FOG_HEIGHT_SCALE_MIN,
      ORDERED_FOG_HEIGHT_SCALE_MAX,
      d.heightScale,
    ),
    driftX: clampRange(record.driftX ?? 0, -ORDERED_FOG_DRIFT_MAX, ORDERED_FOG_DRIFT_MAX, 0),
    driftY: clampRange(record.driftY ?? 0, -ORDERED_FOG_DRIFT_MAX, ORDERED_FOG_DRIFT_MAX, 0),
    alphaPolicy: record.alphaPolicy === 'coverage' ? 'coverage' : 'preserve',
    backgroundPolicy: record.backgroundPolicy === 'sky' ? 'sky' : 'clear',
  }
}

/** Bounded inspection summary of a resolved record (null when legacy). */
export function orderedFogSummary(
  fog: ResolvedOrderedFog | null,
): Readonly<Record<string, number | string | null | readonly number[]>> | null {
  if (fog === null) return null
  return { ...fog, tintLinear: [...fog.tintLinear] }
}

/** Deep-copy one authored record (present fields only, canonical order). */
export function cloneOrderedFogRecord(record: OrderedFogRecord): OrderedFogRecord {
  return {
    ...(record.enabled === undefined ? {} : { enabled: record.enabled }),
    ...(record.density === undefined ? {} : { density: record.density }),
    ...(record.heightDensity === undefined ? {} : { heightDensity: record.heightDensity }),
    ...(record.clearDistance === undefined ? {} : { clearDistance: record.clearDistance }),
    ...(record.farDistance === undefined ? {} : { farDistance: record.farDistance }),
    ...(record.skyDistance === undefined ? {} : { skyDistance: record.skyDistance }),
    ...(record.levels === undefined ? {} : { levels: record.levels }),
    ...(record.orderedStrength === undefined ? {} : { orderedStrength: record.orderedStrength }),
    ...(record.cellPx === undefined ? {} : { cellPx: record.cellPx }),
    ...(record.worldCellSize === undefined ? {} : { worldCellSize: record.worldCellSize }),
    ...(record.anchor === undefined ? {} : { anchor: record.anchor }),
    ...(record.tint === undefined ? {} : { tint: [...record.tint] as [number, number, number] }),
    ...(record.scattering === undefined ? {} : { scattering: record.scattering }),
    ...(record.referenceHeight === undefined ? {} : { referenceHeight: record.referenceHeight }),
    ...(record.heightScale === undefined ? {} : { heightScale: record.heightScale }),
    ...(record.driftX === undefined ? {} : { driftX: record.driftX }),
    ...(record.driftY === undefined ? {} : { driftY: record.driftY }),
    ...(record.alphaPolicy === undefined ? {} : { alphaPolicy: record.alphaPolicy }),
    ...(record.backgroundPolicy === undefined ? {} : { backgroundPolicy: record.backgroundPolicy }),
  }
}

/** Inscattered fog colour in linear space: tint × scattering. */
export function orderedFogColor(fog: ResolvedOrderedFog): [number, number, number] {
  const s = Number.isFinite(fog.scattering) ? Math.max(0, fog.scattering) : 0
  return [fog.tintLinear[0] * s, fog.tintLinear[1] * s, fog.tintLinear[2] * s]
}

// ---------------------------------------------------------------------------
// Visible interval, analytic optical depth (CPU reference)
// ---------------------------------------------------------------------------

export interface OrderedFogInterval {
  /** Interval start along the ray in meters (the clear distance). */
  readonly start: number
  /** Interval end in meters (depth clamped to far, or sky). */
  readonly end: number
  /** `end - start`, never negative. */
  readonly length: number
  /** True when depth was empty (null/non-finite) and sky produced it. */
  readonly isSky: boolean
}

/**
 * Visible fog interval for a surface depth, or a sky interval for
 * empty depth. Finite depth: `[clearDistance, min(depth, far)]`
 * (empty when depth ≤ clear; plateau beyond far). Empty depth:
 * zero length under the `'clear'` background policy, or
 * `[clearDistance, skyDistance]` under `'sky'`.
 */
export function orderedFogVisibleInterval(
  fog: ResolvedOrderedFog,
  depth: number | null,
): OrderedFogInterval {
  const clear = Math.max(0, fog.clearDistance)
  if (depth === null || !Number.isFinite(depth)) {
    if (fog.backgroundPolicy !== 'sky') {
      return { start: clear, end: clear, length: 0, isSky: true }
    }
    const end = Math.max(clear, fog.skyDistance)
    return { start: clear, end, length: end - clear, isSky: true }
  }
  const endRaw = Math.min(
    Math.max(0, depth),
    fog.farDistance === null ? Number.POSITIVE_INFINITY : fog.farDistance,
  )
  const end = Math.max(clear, endRaw)
  return { start: clear, end, length: end - clear, isSky: false }
}

/** Height-layer density (1/meters) at world height `y`. */
export function orderedFogHeightDensityAt(fog: ResolvedOrderedFog, y: number): number {
  const hd = Number.isFinite(fog.heightDensity) ? Math.max(0, fog.heightDensity) : 0
  if (hd <= 0 || !Number.isFinite(y)) return 0
  const scale = Math.max(fog.heightScale, ORDERED_FOG_HEIGHT_SCALE_MIN)
  return hd * Math.exp(-Math.max(y - fog.referenceHeight, 0) / scale)
}

function heightSegmentOpticalDepth(
  fog: ResolvedOrderedFog,
  cameraY: number,
  dirY: number,
  t0: number,
  t1: number,
): number {
  const len = t1 - t0
  if (!(len > 0)) return 0
  const hd = Math.max(0, fog.heightDensity)
  if (hd <= 0) return 0
  const scale = Math.max(fog.heightScale, ORDERED_FOG_HEIGHT_SCALE_MIN)
  const yA = cameraY + dirY * t0
  const yB = cameraY + dirY * t1
  // Segment entirely at/below the reference height (callers split at
  // the crossing, so the midpoint decides the whole segment).
  if (0.5 * (yA + yB) <= fog.referenceHeight) return hd * len
  const yLow = Math.min(yA, yB)
  const emin = Math.exp(-Math.max(yLow - fog.referenceHeight, 0) / scale)
  const adir = Math.abs(dirY)
  if (adir < 1e-12) {
    // Horizontal-ray limit: height (hence density) is constant.
    return hd * Math.exp(-Math.max(yA - fog.referenceHeight, 0) / scale) * len
  }
  // Stable form: tau = hd·len·emin·(1-exp(-x))/x with x = |dirY|·len/scale
  // (expm1 keeps the small-x limit exact, matching the GLSL series).
  const x = (adir * len) / scale
  const ratio = x > 0 ? -Math.expm1(-x) / x : 1
  return hd * len * emin * ratio
}

/**
 * Analytic height-fog optical depth over ray interval `[t0, t1]`
 * (meters along the unit ray). `dirY` is the Y component of the
 * unit ray direction. Splits at the reference-height crossing;
 * agrees with numerical quadrature of
 * {@link orderedFogHeightDensityAt} (tested).
 */
export function orderedFogHeightOpticalDepth(
  fog: ResolvedOrderedFog,
  cameraY: number,
  dirY: number,
  t0: number,
  t1: number,
): number {
  if (!Number.isFinite(cameraY) || !Number.isFinite(dirY)) return 0
  if (!(t1 > t0) || !(fog.heightDensity > 0)) return 0
  const cross = dirY !== 0 ? (fog.referenceHeight - cameraY) / dirY : Number.NaN
  if (Number.isFinite(cross) && cross > t0 && cross < t1) {
    return (
      heightSegmentOpticalDepth(fog, cameraY, dirY, t0, cross) +
      heightSegmentOpticalDepth(fog, cameraY, dirY, cross, t1)
    )
  }
  return heightSegmentOpticalDepth(fog, cameraY, dirY, t0, t1)
}

export interface OrderedFogRayResult {
  /** `exp(-min(tau, 16))` in [0, 1]. */
  readonly transmittance: number
  /** Continuous coverage `1 - transmittance`. */
  readonly continuousCoverage: number
  /** Capped total optical depth actually applied. */
  readonly opticalDepth: number
  readonly distanceOpticalDepth: number
  readonly heightOpticalDepth: number
  readonly interval: OrderedFogInterval
}

/**
 * Evaluate fog along one ray. `direction` need not be unit length
 * (normalized internally; a zero/non-finite direction yields no fog).
 * `depth` is the ray distance to the surface in meters, or null for
 * empty depth (background policy decides). Pure: same inputs always
 * give bit-identical outputs — repeat-seek parity by construction.
 */
export function evaluateOrderedFogRay(input: {
  readonly fog: ResolvedOrderedFog
  readonly camera: OrderedFogVec3
  readonly direction: OrderedFogVec3
  readonly depth: number | null
}): OrderedFogRayResult {
  const fog = input.fog
  const interval = orderedFogVisibleInterval(fog, input.depth)
  const zero: OrderedFogRayResult = {
    transmittance: 1,
    continuousCoverage: 0,
    opticalDepth: 0,
    distanceOpticalDepth: 0,
    heightOpticalDepth: 0,
    interval,
  }
  const { camera, direction } = input
  if (
    !Number.isFinite(camera.x) || !Number.isFinite(camera.y) || !Number.isFinite(camera.z) ||
    !Number.isFinite(direction.x) || !Number.isFinite(direction.y) || !Number.isFinite(direction.z)
  ) {
    return zero
  }
  const len = Math.hypot(direction.x, direction.y, direction.z)
  if (!(len > 1e-12) || interval.length <= 0) return zero
  const dirY = direction.y / len
  const distanceOpticalDepth = Math.max(0, fog.density) * interval.length
  const heightOpticalDepth = orderedFogHeightOpticalDepth(
    fog,
    camera.y,
    dirY,
    interval.start,
    interval.end,
  )
  const opticalDepth = Math.min(
    ORDERED_FOG_MAX_TAU,
    Math.max(0, distanceOpticalDepth + heightOpticalDepth),
  )
  const transmittance = Math.exp(-opticalDepth)
  return {
    transmittance,
    continuousCoverage: 1 - transmittance,
    opticalDepth,
    distanceOpticalDepth,
    heightOpticalDepth,
    interval,
  }
}

// ---------------------------------------------------------------------------
// Ordered coverage
// ---------------------------------------------------------------------------

/**
 * Standard 4x4 Bayer thresholds, row-major — a mirror of
 * `BAYER_4X4` in `ditheredLighting.ts` (kept acyclic; tests assert
 * the two tables stay identical).
 */
export const ORDERED_FOG_BAYER_4X4: readonly number[] = Object.freeze([
  0, 8, 2, 10,
  12, 4, 14, 6,
  3, 11, 1, 9,
  15, 7, 13, 5,
])

/** Normalised centered Bayer threshold in `[0, 1)` for one cell. */
export function orderedFogBayerThreshold(cell: {
  readonly x: number
  readonly y: number
}): number {
  const column = ((Math.floor(cell.x) % 4) + 4) % 4
  const row = ((Math.floor(cell.y) % 4) + 4) % 4
  return (ORDERED_FOG_BAYER_4X4[row * 4 + column]! + 0.5) / 16
}

function clampUnitValue(value: number, nonFiniteFallback: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : nonFiniteFallback
}

/**
 * Ordered coverage for continuous coverage `a`: with `u = a·(N-1)`
 * the upper neighbour is taken when `fract(u)` strictly exceeds the
 * centered Bayer `threshold`; the resulting level divides by
 * `N-1`. Endpoints hold: `a = 0 → 0`, `a = 1 → 1` for every
 * threshold and level count. Non-finite `a` reads as 0, a
 * non-finite threshold as the 0.5 midpoint.
 */
export function orderedFogOrderedCoverage(
  continuousCoverage: number,
  levels: number,
  threshold: number,
): number {
  const n = clampLevels(levels, DEFAULT_ORDERED_FOG.levels)
  const a = clampUnitValue(continuousCoverage, 0)
  const t = clampUnitValue(threshold, 0.5)
  const u = Math.min(n - 1, a * (n - 1))
  const lo = Math.floor(u)
  const level = Math.min(n - 1, lo + (u - lo > t ? 1 : 0))
  return level / (n - 1)
}

/**
 * Applied coverage: continuous↔ordered mix by `orderedStrength`
 * (`0` = purely continuous, `1` = purely ordered). Strength clamps
 * to [0, 1]; non-finite reads as fully ordered (threshold still
 * applies through the ordered term only when strength > 0).
 */
export function orderedFogMixedCoverage(
  continuousCoverage: number,
  levels: number,
  threshold: number,
  orderedStrength: number,
): number {
  const a = clampUnitValue(continuousCoverage, 0)
  const s = Number.isFinite(orderedStrength)
    ? Math.min(1, Math.max(0, orderedStrength))
    : 1
  const ordered = orderedFogOrderedCoverage(a, levels, threshold)
  return a + (ordered - a) * s
}

/**
 * Mean mixed coverage over a uniform 4×4 cell tile (all Bayer
 * thresholds). Acceptance fixture: for strength 1 the mean ordered
 * coverage is within `1/(N-1)/16` of the target; mixing scales the
 * error down by the strength.
 */
export function orderedFogUniformTileMeanCoverage(
  continuousCoverage: number,
  levels: number,
  orderedStrength: number,
): number {
  let sum = 0
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      sum += orderedFogMixedCoverage(
        continuousCoverage,
        levels,
        orderedFogBayerThreshold({ x, y }),
        orderedStrength,
      )
    }
  }
  return sum / 16
}

// ---------------------------------------------------------------------------
// Cells (screen / world anchoring, drift, footprint fade)
// ---------------------------------------------------------------------------

export interface OrderedFogCell {
  readonly x: number
  readonly y: number
}

function smoothstep01(value: number): number {
  const t = Math.min(1, Math.max(0, value))
  return t * t * (3 - 2 * t)
}

/**
 * Screen-anchor cell from **logical** pixel coordinates (top-left
 * origin). Logical pixels are device pixels divided by the pixel
 * ratio — DPR 1 and 2 at the same logical size agree, and the cell
 * depends only on logical coordinates, never on aspect. Drift
 * subtracts `drift · timeSeconds` (plane units) before flooring, so
 * `timeSeconds = 0` is the undrifted pattern and repeated seeks with
 * the same explicit time agree exactly. The documented
 * {@link ORDERED_FOG_CELL_PHASE} offset is added after flooring.
 */
export function orderedFogScreenCell(input: {
  readonly logicalPixelX: number
  readonly logicalPixelYTopLeft: number
  readonly cellPx: number
  readonly driftX?: number
  readonly driftY?: number
  readonly timeSeconds?: number
}): OrderedFogCell {
  const size = clampRange(
    input.cellPx,
    ORDERED_FOG_CELL_PX_MIN,
    ORDERED_FOG_CELL_PX_MAX,
    DEFAULT_ORDERED_FOG.cellPx,
  )
  const time = Number.isFinite(input.timeSeconds) ? input.timeSeconds! : 0
  const driftX = Number.isFinite(input.driftX) ? input.driftX! : 0
  const driftY = Number.isFinite(input.driftY) ? input.driftY! : 0
  const px = Number.isFinite(input.logicalPixelX) ? input.logicalPixelX : 0
  const py = Number.isFinite(input.logicalPixelYTopLeft) ? input.logicalPixelYTopLeft : 0
  return {
    x: Math.floor((px - driftX * time) / size) + ORDERED_FOG_CELL_PHASE.x,
    y: Math.floor((py - driftY * time) / size) + ORDERED_FOG_CELL_PHASE.y,
  }
}

/**
 * World-anchor plane coordinates: world position projected by
 * dropping the dominant absolute world-normal axis (ties X, then Y,
 * then Z; pairs X→ZY, Y→XZ, Z→XY — the cinematic-rest pairing).
 * Zero/non-finite normals take the XY fallback.
 */
export function orderedFogWorldProjectedCoordinates(
  worldPosition: OrderedFogVec3,
  worldNormal: OrderedFogVec3,
): { readonly x: number; readonly y: number } {
  const absX = Math.abs(worldNormal.x)
  const absY = Math.abs(worldNormal.y)
  const absZ = Math.abs(worldNormal.z)
  const valid =
    Number.isFinite(absX) &&
    Number.isFinite(absY) &&
    Number.isFinite(absZ) &&
    absX + absY + absZ > 0
  if (valid && absX >= absY && absX >= absZ) {
    return { x: worldPosition.z, y: worldPosition.y }
  }
  if (valid && absY >= absZ) {
    return { x: worldPosition.x, y: worldPosition.z }
  }
  return { x: worldPosition.x, y: worldPosition.y }
}

/**
 * World-anchor cell: projected world coordinates (minus explicit
 * drift·time) floored by `worldCellSize` meters, plus the phase
 * offset. Depends only on the world point/normal and the explicit
 * time — never on the camera — so camera translation cannot move a
 * surface point's threshold.
 */
export function orderedFogWorldCell(input: {
  readonly worldPosition: OrderedFogVec3
  readonly worldNormal: OrderedFogVec3
  readonly worldCellSize: number
  readonly driftX?: number
  readonly driftY?: number
  readonly timeSeconds?: number
}): OrderedFogCell {
  const size =
    Number.isFinite(input.worldCellSize) && input.worldCellSize > 0
      ? Math.min(ORDERED_FOG_WORLD_CELL_SIZE_MAX, Math.max(ORDERED_FOG_WORLD_CELL_SIZE_MIN, input.worldCellSize))
      : DEFAULT_ORDERED_FOG.worldCellSize
  const projected = orderedFogWorldProjectedCoordinates(input.worldPosition, input.worldNormal)
  const time = Number.isFinite(input.timeSeconds) ? input.timeSeconds! : 0
  const driftX = Number.isFinite(input.driftX) ? input.driftX! : 0
  const driftY = Number.isFinite(input.driftY) ? input.driftY! : 0
  const px = Number.isFinite(projected.x) ? projected.x : 0
  const py = Number.isFinite(projected.y) ? projected.y : 0
  return {
    x: Math.floor((px - driftX * time) / size) + ORDERED_FOG_CELL_PHASE.x,
    y: Math.floor((py - driftY * time) / size) + ORDERED_FOG_CELL_PHASE.y,
  }
}

/**
 * World-anchor footprint fade (grain semantics): a world cell is
 * fully ordered at ≥ 2 raster pixels per cell and fades to
 * continuous at ≤ 1. The effective ordered strength is
 * `orderedStrength × fade`. Undefined/non-positive footprints keep
 * the level fully shaded (fade 1); NaN also keeps it shaded.
 */
export function orderedFogFootprintFade(
  worldCellSize: number,
  footprintWorldPerPixel: number,
): number {
  if (Number.isNaN(footprintWorldPerPixel)) return 1
  if (!(footprintWorldPerPixel > 0)) return 1
  const size = Number.isFinite(worldCellSize) && worldCellSize > 0 ? worldCellSize : DEFAULT_ORDERED_FOG.worldCellSize
  return smoothstep01(size / footprintWorldPerPixel - 1)
}

// ---------------------------------------------------------------------------
// Composition (surface alpha policies, background policy)
// ---------------------------------------------------------------------------

function finiteChannel(value: number): number {
  return Number.isFinite(value) ? value : 0
}

function sanitizeAlpha(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
}

export interface OrderedFogCompositeResult {
  /** Straight (unpremultiplied) linear RGB; fog colour when alpha is 0. */
  readonly rgb: [number, number, number]
  readonly alpha: number
  /** Premultiplied linear RGB (`rgb × alpha` except fog-only defined RGB). */
  readonly premultiplied: [number, number, number]
}

/**
 * Composite fog over/under one surface fragment in premultiplied
 * space under the record's alpha policy (module doc). `sceneRgb`
 * is straight linear unless `premultiplied` is set. Fog-only
 * pixels (alpha 0): `'preserve'` → alpha 0, premultiplied 0,
 * straight RGB defined as the fog colour; `'coverage'` → alpha =
 * coverage, premultiplied = fog × coverage.
 */
export function applyOrderedFogComposite(input: {
  readonly sceneRgb: OrderedFogRgb
  readonly alpha: number
  readonly fog: ResolvedOrderedFog
  readonly coverage: number
  readonly premultiplied?: boolean
}): OrderedFogCompositeResult {
  const fogColor = orderedFogColor(input.fog)
  const aIn = sanitizeAlpha(input.alpha)
  const coverage = clampUnitValue(input.coverage, 0)
  const scene: [number, number, number] = [
    finiteChannel(input.sceneRgb[0]),
    finiteChannel(input.sceneRgb[1]),
    finiteChannel(input.sceneRgb[2]),
  ]
  const premultIn: [number, number, number] = input.premultiplied === true
    ? scene
    : [scene[0] * aIn, scene[1] * aIn, scene[2] * aIn]
  let alpha: number
  let premultiplied: [number, number, number]
  if (input.fog.alphaPolicy === 'coverage') {
    alpha = coverage + aIn * (1 - coverage)
    premultiplied = [
      fogColor[0] * coverage + premultIn[0] * (1 - coverage),
      fogColor[1] * coverage + premultIn[1] * (1 - coverage),
      fogColor[2] * coverage + premultIn[2] * (1 - coverage),
    ]
  } else {
    alpha = aIn
    premultiplied = [
      premultIn[0] * (1 - coverage) + fogColor[0] * coverage * aIn,
      premultIn[1] * (1 - coverage) + fogColor[1] * coverage * aIn,
      premultIn[2] * (1 - coverage) + fogColor[2] * coverage * aIn,
    ]
  }
  const rgb: [number, number, number] = alpha > 1e-9
    ? [premultiplied[0] / alpha, premultiplied[1] / alpha, premultiplied[2] / alpha]
    : [...fogColor]
  return { rgb, alpha, premultiplied }
}

export interface OrderedFogSurfaceResult extends OrderedFogCompositeResult {
  /** `rgb` in the caller's input colour space (straight unless premultiplied in). */
  readonly color: [number, number, number]
  readonly transmittance: number
  readonly continuousCoverage: number
  readonly orderedCoverage: number
  /** Applied mixed coverage. */
  readonly coverage: number
  readonly ray: OrderedFogRayResult
}

/**
 * Fog one surface fragment end to end: ray transmittance from
 * camera/direction/depth, ordered coverage from the caller's cell
 * `threshold`, strength mix (caller may pass a footprint-faded
 * `effectiveStrength`), then alpha-policy composition.
 */
export function applyOrderedFogToSurface(input: {
  readonly sceneRgb: OrderedFogRgb
  readonly alpha: number
  readonly fog: ResolvedOrderedFog
  readonly camera: OrderedFogVec3
  readonly direction: OrderedFogVec3
  readonly depth: number | null
  readonly threshold: number
  readonly effectiveStrength?: number
  readonly premultiplied?: boolean
}): OrderedFogSurfaceResult {
  const ray = evaluateOrderedFogRay({
    fog: input.fog,
    camera: input.camera,
    direction: input.direction,
    depth: input.depth,
  })
  const orderedCoverage = orderedFogOrderedCoverage(
    ray.continuousCoverage,
    input.fog.levels,
    input.threshold,
  )
  const strength = input.effectiveStrength ?? input.fog.orderedStrength
  const coverage = orderedFogMixedCoverage(
    ray.continuousCoverage,
    input.fog.levels,
    input.threshold,
    strength,
  )
  const composite = applyOrderedFogComposite({
    sceneRgb: input.sceneRgb,
    alpha: input.alpha,
    fog: input.fog,
    coverage,
    premultiplied: input.premultiplied,
  })
  return {
    ...composite,
    color: input.premultiplied === true ? composite.premultiplied : composite.rgb,
    transmittance: ray.transmittance,
    continuousCoverage: ray.continuousCoverage,
    orderedCoverage,
    coverage,
    ray,
  }
}

/**
 * Fog one surface point given camera and world surface position
 * (direction/depth derived). The point's world cell threshold is
 * the caller's (see {@link orderedFogWorldCell}); this helper only
 * proves the ray side is camera-distance based and deterministic.
 */
export function applyOrderedFogAtSurfacePoint(input: {
  readonly sceneRgb: OrderedFogRgb
  readonly alpha: number
  readonly fog: ResolvedOrderedFog
  readonly camera: OrderedFogVec3
  readonly surfaceWorldPosition: OrderedFogVec3
  readonly threshold: number
  readonly effectiveStrength?: number
  readonly premultiplied?: boolean
}): OrderedFogSurfaceResult {
  const direction: OrderedFogVec3 = {
    x: input.surfaceWorldPosition.x - input.camera.x,
    y: input.surfaceWorldPosition.y - input.camera.y,
    z: input.surfaceWorldPosition.z - input.camera.z,
  }
  const depth = Math.hypot(direction.x, direction.y, direction.z)
  return applyOrderedFogToSurface({
    sceneRgb: input.sceneRgb,
    alpha: input.alpha,
    fog: input.fog,
    camera: input.camera,
    direction,
    depth,
    threshold: input.threshold,
    effectiveStrength: input.effectiveStrength,
    premultiplied: input.premultiplied,
  })
}

export interface OrderedFogBackgroundResult extends OrderedFogCompositeResult {
  readonly coverage: number
  readonly ray: OrderedFogRayResult
}

/**
 * Fog one empty-depth (background/sky) pixel. `'clear'` returns the
 * clear colour/alpha exactly (black stays black — including a fully
 * transparent clear). `'sky'` evaluates the ray at the sky distance
 * and over-composites fog onto the clear colour, so a transparent
 * clear gains alpha exactly equal to the mixed coverage and an
 * opaque clear keeps alpha 1.
 */
export function applyOrderedFogToBackground(input: {
  readonly clearRgb: OrderedFogRgb
  readonly clearAlpha: number
  readonly fog: ResolvedOrderedFog
  readonly camera: OrderedFogVec3
  readonly direction: OrderedFogVec3
  readonly threshold: number
  readonly effectiveStrength?: number
}): OrderedFogBackgroundResult {
  const fog = input.fog
  const ray = evaluateOrderedFogRay({
    fog,
    camera: input.camera,
    direction: input.direction,
    depth: null,
  })
  const clearRgb: [number, number, number] = [
    finiteChannel(input.clearRgb[0]),
    finiteChannel(input.clearRgb[1]),
    finiteChannel(input.clearRgb[2]),
  ]
  const clearAlpha = sanitizeAlpha(input.clearAlpha)
  if (fog.backgroundPolicy !== 'sky' || ray.interval.length <= 0) {
    return {
      rgb: clearRgb,
      alpha: clearAlpha,
      premultiplied: clearAlpha > 1e-9
        ? [clearRgb[0] * clearAlpha, clearRgb[1] * clearAlpha, clearRgb[2] * clearAlpha]
        : [0, 0, 0],
      coverage: 0,
      ray,
    }
  }
  const coverage = orderedFogMixedCoverage(
    ray.continuousCoverage,
    fog.levels,
    input.threshold,
    input.effectiveStrength ?? fog.orderedStrength,
  )
  // Sky compositing always uses over semantics (documented), on
  // premultiplied clear colour.
  const composite = applyOrderedFogComposite({
    sceneRgb: [clearRgb[0] * clearAlpha, clearRgb[1] * clearAlpha, clearRgb[2] * clearAlpha],
    alpha: clearAlpha,
    fog: { ...fog, alphaPolicy: 'coverage' },
    coverage,
    premultiplied: true,
  })
  return { ...composite, coverage, ray }
}

// ---------------------------------------------------------------------------
// Uniform packing (shared by the ditheredLighting state writer)
// ---------------------------------------------------------------------------

export interface OrderedFogUniformPack {
  readonly active: number
  readonly tint: [number, number, number]
  /** (density, heightDensity, clearDistance, farDistance|1e9). */
  readonly paramsA: [number, number, number, number]
  /** (levels, orderedStrength, cellPx, worldCellSize). */
  readonly paramsB: [number, number, number, number]
  /** (referenceHeight, heightScale, scattering, skyDistance). */
  readonly paramsC: [number, number, number, number]
  readonly drift: [number, number]
  /** 0 = screen, 1 = world. */
  readonly anchor: number
  /** 0 = preserve, 1 = coverage. */
  readonly alphaPolicy: number
  /** 0 = clear, 1 = sky. */
  readonly backgroundPolicy: number
}

/**
 * Pack a resolved record (or null = inactive defaults) into the
 * shader uniform tuples. Inactive packs carry the documented
 * defaults so material creation before any fog rig is exact.
 */
export function orderedFogUniformPack(fog: ResolvedOrderedFog | null): OrderedFogUniformPack {
  const f = fog ?? DEFAULT_ORDERED_FOG
  return {
    active: fog === null ? 0 : 1,
    tint: [...orderedFogColor(f)] as [number, number, number],
    paramsA: [
      f.density,
      f.heightDensity,
      f.clearDistance,
      f.farDistance === null ? ORDERED_FOG_UNBOUNDED_FAR : f.farDistance,
    ],
    paramsB: [f.levels, f.orderedStrength, f.cellPx, f.worldCellSize],
    paramsC: [f.referenceHeight, f.heightScale, f.scattering, f.skyDistance],
    drift: [f.driftX, f.driftY],
    anchor: f.anchor === 'world' ? 1 : 0,
    alphaPolicy: f.alphaPolicy === 'coverage' ? 1 : 0,
    backgroundPolicy: f.backgroundPolicy === 'sky' ? 1 : 0,
  }
}

/** Bounded shader cost of the fog uniforms (scalars reported separately). */
export function orderedFogShaderBudget(): {
  readonly uniformVectors: number
  readonly maxTau: number
} {
  return {
    // uOrderedFogTint + uOrderedFogParamsA/B/C; drift is vec2 and the
    // anchor/policy/time/height/ratio scalars pack into the scalar pool.
    uniformVectors: 4,
    maxTau: ORDERED_FOG_MAX_TAU,
  }
}

// ---------------------------------------------------------------------------
// Property lanes (extension point of propertyLanes.ts; do not edit it)
// ---------------------------------------------------------------------------

/** Project-singleton lane names registered by this module. */
export const ORDERED_FOG_PROJECT_LANE_PROPERTIES = [
  'fogEnabled',
  'fogDensity',
  'fogHeightDensity',
  'fogClearDistance',
  'fogFarDistance',
  'fogSkyDistance',
  'fogLevels',
  'fogOrderedStrength',
  'fogCellPx',
  'fogWorldCellSize',
  'fogAnchor',
  'fogTint',
  'fogScattering',
  'fogReferenceHeight',
  'fogHeightScale',
  'fogDriftX',
  'fogDriftY',
  'fogAlphaPolicy',
  'fogBackgroundPolicy',
] as const
export type OrderedFogProjectLaneProperty =
  (typeof ORDERED_FOG_PROJECT_LANE_PROPERTIES)[number]

/**
 * R06 descriptors against the M02 registry extension point. Names are
 * `fog*`-prefixed so they compose with R02's `LIGHT_PROPERTY_REGISTRY`
 * and R05's cinematic registry without collision; wiring owners merge
 * registries with {@link createOrderedFogPropertyRegistry}. Rest
 * values are read from the fog record by the consumer (`restSource`
 * keys name that ownership). `fogTint` is an sRGB-encoded [0,1]
 * triple interpolated in linear light by the shared sampler and
 * converted back to authored sRGB bytes at merge time (R02 colour
 * lane parity). Coupled `clearDistance`/`farDistance` are clamped
 * at resolve time, so sampled crossings stay valid at every frame.
 */
export const ORDERED_FOG_PROPERTY_DESCRIPTORS: readonly PropertyDescriptor[] = [
  {
    targetKind: 'project',
    property: 'fogEnabled',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'ordered-fog-enabled',
    overlayDestination: 'orderedFogEnabled',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'fogDensity',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: '1/meters',
    min: 0,
    max: ORDERED_FOG_DENSITY_MAX,
    restSource: 'ordered-fog-density',
    overlayDestination: 'orderedFogDensity',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'fogHeightDensity',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: '1/meters',
    min: 0,
    max: ORDERED_FOG_HEIGHT_DENSITY_MAX,
    restSource: 'ordered-fog-height-density',
    overlayDestination: 'orderedFogHeightDensity',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'fogClearDistance',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'meters',
    min: 0,
    max: ORDERED_FOG_DISTANCE_MAX,
    restSource: 'ordered-fog-clear-distance',
    overlayDestination: 'orderedFogClearDistance',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'fogFarDistance',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'meters',
    min: 0,
    max: ORDERED_FOG_DISTANCE_MAX,
    restSource: 'ordered-fog-far-distance',
    overlayDestination: 'orderedFogFarDistance',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'fogSkyDistance',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'meters',
    min: ORDERED_FOG_WORLD_CELL_SIZE_MIN,
    max: ORDERED_FOG_DISTANCE_MAX,
    restSource: 'ordered-fog-sky-distance',
    overlayDestination: 'orderedFogSkyDistance',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'fogLevels',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'levels',
    min: ORDERED_FOG_LEVELS_MIN,
    max: ORDERED_FOG_LEVELS_MAX,
    restSource: 'ordered-fog-levels',
    overlayDestination: 'orderedFogLevels',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'fogOrderedStrength',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'opacity',
    min: 0,
    max: 1,
    restSource: 'ordered-fog-ordered-strength',
    overlayDestination: 'orderedFogOrderedStrength',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'fogCellPx',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'logical-pixels',
    min: ORDERED_FOG_CELL_PX_MIN,
    max: ORDERED_FOG_CELL_PX_MAX,
    restSource: 'ordered-fog-cell-px',
    overlayDestination: 'orderedFogCellPx',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'fogWorldCellSize',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'meters',
    min: ORDERED_FOG_WORLD_CELL_SIZE_MIN,
    max: ORDERED_FOG_WORLD_CELL_SIZE_MAX,
    restSource: 'ordered-fog-world-cell-size',
    overlayDestination: 'orderedFogWorldCellSize',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'fogAnchor',
    valueKind: 'enum',
    interpolation: 'stepped',
    unit: 'anchor',
    enumValues: ['screen', 'world'],
    restSource: 'ordered-fog-anchor',
    overlayDestination: 'orderedFogAnchor',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'fogTint',
    valueKind: 'rgb',
    interpolation: 'linear',
    unit: 'srgb-rgb',
    min: 0,
    max: 1,
    rgbEncoding: 'srgb',
    restSource: 'ordered-fog-tint',
    overlayDestination: 'orderedFogTint',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'fogScattering',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'multiplier',
    min: 0,
    max: ORDERED_FOG_SCATTERING_MAX,
    restSource: 'ordered-fog-scattering',
    overlayDestination: 'orderedFogScattering',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'fogReferenceHeight',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'meters',
    min: -ORDERED_FOG_DISTANCE_MAX,
    max: ORDERED_FOG_DISTANCE_MAX,
    restSource: 'ordered-fog-reference-height',
    overlayDestination: 'orderedFogReferenceHeight',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'fogHeightScale',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'meters',
    min: ORDERED_FOG_HEIGHT_SCALE_MIN,
    max: ORDERED_FOG_HEIGHT_SCALE_MAX,
    restSource: 'ordered-fog-height-scale',
    overlayDestination: 'orderedFogHeightScale',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'fogDriftX',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'plane-units/second',
    min: -ORDERED_FOG_DRIFT_MAX,
    max: ORDERED_FOG_DRIFT_MAX,
    restSource: 'ordered-fog-drift-x',
    overlayDestination: 'orderedFogDriftX',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'fogDriftY',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'plane-units/second',
    min: -ORDERED_FOG_DRIFT_MAX,
    max: ORDERED_FOG_DRIFT_MAX,
    restSource: 'ordered-fog-drift-y',
    overlayDestination: 'orderedFogDriftY',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'fogAlphaPolicy',
    valueKind: 'enum',
    interpolation: 'stepped',
    unit: 'alpha-policy',
    enumValues: ['preserve', 'coverage'],
    restSource: 'ordered-fog-alpha-policy',
    overlayDestination: 'orderedFogAlphaPolicy',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'fogBackgroundPolicy',
    valueKind: 'enum',
    interpolation: 'stepped',
    unit: 'background-policy',
    enumValues: ['clear', 'sky'],
    restSource: 'ordered-fog-background-policy',
    overlayDestination: 'orderedFogBackgroundPolicy',
    singleton: true,
  },
]

/**
 * Compose a registry carrying the fog descriptors on top of any base
 * registry (built-ins by default; pass R02/R05 registries to merge).
 * Throws on a duplicate property rather than silently shadowing.
 */
export function createOrderedFogPropertyRegistry(
  base?: PropertyRegistry,
): PropertyRegistry {
  return base === undefined
    ? createPropertyRegistry(ORDERED_FOG_PROPERTY_DESCRIPTORS)
    : createPropertyRegistry(ORDERED_FOG_PROPERTY_DESCRIPTORS, base)
}

/** Built-in registry plus fog descriptors. */
export const ORDERED_FOG_PROPERTY_REGISTRY: PropertyRegistry =
  createOrderedFogPropertyRegistry()

/**
 * R06 wiring seam (lowpoly-modler-5pss.3.17): the composed registry
 * consumers (clip validation, lane sampling, overlay application)
 * resolve fog lanes through — built-ins plus fog plus cinematic
 * descriptors, via `createCinematicPropertyRegistry` on top of the
 * fog registry. This module and `cinematicTone.ts` are siblings over
 * `propertyLanes.ts`, so the composition stays acyclic.
 */
export function createMergedFogCinematicPropertyRegistry(): PropertyRegistry {
  return createCinematicPropertyRegistry(createOrderedFogPropertyRegistry())
}

/** Built-in registry plus fog and cinematic descriptors. */
export const MERGED_FOG_CINEMATIC_PROPERTY_REGISTRY: PropertyRegistry =
  createMergedFogCinematicPropertyRegistry()

function laneNumber(
  overlay: SampledPropertyOverlay,
  property: OrderedFogProjectLaneProperty,
): number | undefined {
  const value = overlayPropertyValue(overlay, 'project', PROJECT_PROPERTY_TARGET_ID, property)
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Apply a sampled overlay's project-singleton fog lanes onto an
 * authored record (pure; base is cloned, never mutated). With no
 * fog lanes and no base record this returns `null` (legacy). A
 * stepped `fogEnabled: false` lane disables the record; `levels`
 * round to integers here and clamp at resolve time; `fogTint`
 * sRGB floats convert back to authored bytes.
 */
export function mergeOrderedFogOverlay(
  base: OrderedFogRecord | null | undefined,
  overlay: SampledPropertyOverlay,
): OrderedFogRecord | null {
  const hasLane = ORDERED_FOG_PROJECT_LANE_PROPERTIES.some(
    (property) =>
      overlayPropertyValue(overlay, 'project', PROJECT_PROPERTY_TARGET_ID, property) !==
      undefined,
  )
  if (!hasLane && (base === null || base === undefined)) return null
  const next: { -readonly [K in keyof OrderedFogRecord]: OrderedFogRecord[K] } = {
    ...(base ?? {}),
  }
  const enabled = overlayPropertyValue(
    overlay,
    'project',
    PROJECT_PROPERTY_TARGET_ID,
    'fogEnabled',
  )
  if (typeof enabled === 'boolean') next.enabled = enabled
  const density = laneNumber(overlay, 'fogDensity')
  if (density !== undefined) next.density = density
  const heightDensity = laneNumber(overlay, 'fogHeightDensity')
  if (heightDensity !== undefined) next.heightDensity = heightDensity
  const clearDistance = laneNumber(overlay, 'fogClearDistance')
  if (clearDistance !== undefined) next.clearDistance = clearDistance
  const farDistance = laneNumber(overlay, 'fogFarDistance')
  if (farDistance !== undefined) next.farDistance = farDistance
  const skyDistance = laneNumber(overlay, 'fogSkyDistance')
  if (skyDistance !== undefined) next.skyDistance = skyDistance
  const levels = laneNumber(overlay, 'fogLevels')
  if (levels !== undefined) next.levels = Math.round(levels)
  const orderedStrength = laneNumber(overlay, 'fogOrderedStrength')
  if (orderedStrength !== undefined) next.orderedStrength = orderedStrength
  const cellPx = laneNumber(overlay, 'fogCellPx')
  if (cellPx !== undefined) next.cellPx = cellPx
  const worldCellSize = laneNumber(overlay, 'fogWorldCellSize')
  if (worldCellSize !== undefined) next.worldCellSize = worldCellSize
  const anchor = overlayPropertyValue(
    overlay,
    'project',
    PROJECT_PROPERTY_TARGET_ID,
    'fogAnchor',
  )
  if (anchor === 'screen' || anchor === 'world') next.anchor = anchor
  const tint = overlayPropertyValue(
    overlay,
    'project',
    PROJECT_PROPERTY_TARGET_ID,
    'fogTint',
  )
  if (Array.isArray(tint) && tint.length === 3) {
    const toByte = (channel: unknown): number =>
      typeof channel === 'number' && Number.isFinite(channel)
        ? Math.round(Math.min(1, Math.max(0, channel)) * 255)
        : 128
    next.tint = [toByte(tint[0]), toByte(tint[1]), toByte(tint[2])]
  }
  const scattering = laneNumber(overlay, 'fogScattering')
  if (scattering !== undefined) next.scattering = scattering
  const referenceHeight = laneNumber(overlay, 'fogReferenceHeight')
  if (referenceHeight !== undefined) next.referenceHeight = referenceHeight
  const heightScale = laneNumber(overlay, 'fogHeightScale')
  if (heightScale !== undefined) next.heightScale = heightScale
  const driftX = laneNumber(overlay, 'fogDriftX')
  if (driftX !== undefined) next.driftX = driftX
  const driftY = laneNumber(overlay, 'fogDriftY')
  if (driftY !== undefined) next.driftY = driftY
  const alphaPolicy = overlayPropertyValue(
    overlay,
    'project',
    PROJECT_PROPERTY_TARGET_ID,
    'fogAlphaPolicy',
  )
  if (alphaPolicy === 'preserve' || alphaPolicy === 'coverage') next.alphaPolicy = alphaPolicy
  const backgroundPolicy = overlayPropertyValue(
    overlay,
    'project',
    PROJECT_PROPERTY_TARGET_ID,
    'fogBackgroundPolicy',
  )
  if (backgroundPolicy === 'clear' || backgroundPolicy === 'sky') {
    next.backgroundPolicy = backgroundPolicy
  }
  return next
}

// ---------------------------------------------------------------------------
// GLSL mirror (inserted into the dithered fragment shader by
// ditheredLighting.ts; the surface branch is guarded by
// uOrderedFogActive, the background helper awaits the host pass)
// ---------------------------------------------------------------------------

/** Marker kept in the fragment source so checks can identify the program. */
export const ORDERED_FOG_SHADER_MARKER = 'LOWPOLY_ORDERED_FOG_ACTIVE'

/**
 * GLSL analytic fog: visible interval, constant + height optical
 * depth (split at the reference crossing, horizontal limit, stable
 * `(1-exp(-x))/x` ratio with a small-x series), bounded tau,
 * ordered coverage, premultiplied/straight/background composition.
 * Pure functions of their arguments (no uniforms), mirroring the
 * CPU reference above exactly; `depthMeters < 0` is the empty-depth
 * sky sentinel consumed by `backgroundPolicy`.
 */
export const ORDERED_FOG_GLSL = /* glsl */ `
float orderedFogBayer4(vec2 cell) {
  vec2 wrapped = mod(floor(cell), 4.0);
  int cx = int(wrapped.x);
  int cy = int(wrapped.y);
  float value = 0.0;
  if (cy == 0) {
    value = cx == 0 ? 0.0 : cx == 1 ? 8.0 : cx == 2 ? 2.0 : 10.0;
  } else if (cy == 1) {
    value = cx == 0 ? 12.0 : cx == 1 ? 4.0 : cx == 2 ? 14.0 : 6.0;
  } else if (cy == 2) {
    value = cx == 0 ? 3.0 : cx == 1 ? 11.0 : cx == 2 ? 1.0 : 9.0;
  } else {
    value = cx == 0 ? 15.0 : cx == 1 ? 7.0 : cx == 2 ? 13.0 : 5.0;
  }
  return (value + 0.5) / 16.0;
}
float orderedFogHeightDensityAt(float y, float heightDensity, float referenceHeight, float heightScale) {
  float scale = max(heightScale, 1e-6);
  return max(heightDensity, 0.0) * exp(-max(y - referenceHeight, 0.0) / scale);
}
float orderedFogHeightSegment(
  float cameraY, float dirY, float tA, float tB,
  float heightDensity, float referenceHeight, float heightScale
) {
  float len = tB - tA;
  if (len <= 0.0 || heightDensity <= 0.0) {
    return 0.0;
  }
  float scale = max(heightScale, 1e-6);
  float yA = cameraY + dirY * tA;
  float yB = cameraY + dirY * tB;
  if (0.5 * (yA + yB) <= referenceHeight) {
    return heightDensity * len;
  }
  float yLow = min(yA, yB);
  float emin = exp(-max(yLow - referenceHeight, 0.0) / scale);
  float adir = abs(dirY);
  if (adir < 1e-12) {
    return heightDensity * exp(-max(yA - referenceHeight, 0.0) / scale) * len;
  }
  float x = adir * len / scale;
  float ratio = x < 0.001 ? 1.0 - x * 0.5 + x * x / 6.0 : (1.0 - exp(-x)) / x;
  return heightDensity * len * emin * ratio;
}
vec4 orderedFogEvaluate(
  float depthMeters,
  float cameraY,
  float directionY,
  float density,
  float heightDensity,
  float clearDistance,
  float farDistance,
  float referenceHeight,
  float heightScale,
  float skyDistance,
  float backgroundPolicy
) {
  float clear = max(clearDistance, 0.0);
  float t0 = clear;
  float t1raw;
  if (depthMeters < 0.0) {
    if (backgroundPolicy < 0.5) {
      return vec4(1.0, 0.0, 0.0, 0.0);
    }
    t1raw = skyDistance;
  } else {
    t1raw = min(depthMeters, farDistance);
  }
  float len = max(t1raw - t0, 0.0);
  float t1 = t0 + len;
  float tauDistance = max(density, 0.0) * len;
  float tauHeight = 0.0;
  if (len > 0.0 && heightDensity > 0.0) {
    float cross = directionY != 0.0 ? (referenceHeight - cameraY) / directionY : 1e30;
    if (cross > t0 && cross < t1) {
      tauHeight = orderedFogHeightSegment(cameraY, directionY, t0, cross, heightDensity, referenceHeight, heightScale)
        + orderedFogHeightSegment(cameraY, directionY, cross, t1, heightDensity, referenceHeight, heightScale);
    } else {
      tauHeight = orderedFogHeightSegment(cameraY, directionY, t0, t1, heightDensity, referenceHeight, heightScale);
    }
  }
  float tau = clamp(tauDistance + tauHeight, 0.0, 16.0);
  float transmittance = exp(-tau);
  return vec4(transmittance, 1.0 - transmittance, tauDistance, tauHeight);
}
float orderedFogOrderedCoverage(float continuousCoverage, float levelsIn, float threshold) {
  float levels = clamp(levelsIn, 2.0, 32.0);
  float a = clamp(continuousCoverage, 0.0, 1.0);
  float t = clamp(threshold, 0.0, 1.0);
  float u = min(a * (levels - 1.0), levels - 1.0);
  float lo = floor(u);
  float level = clamp(lo + ((u - lo) > t ? 1.0 : 0.0), 0.0, levels - 1.0);
  return level / (levels - 1.0);
}
float orderedFogMixedCoverage(float continuousCoverage, float levels, float threshold, float strength) {
  float a = clamp(continuousCoverage, 0.0, 1.0);
  float s = clamp(strength, 0.0, 1.0);
  return mix(a, orderedFogOrderedCoverage(a, levels, threshold), s);
}
vec4 orderedFogCompositePremultiplied(vec4 premultIn, vec3 fogColor, float coverage, float alphaPolicy) {
  float a = clamp(coverage, 0.0, 1.0);
  float inA = clamp(premultIn.a, 0.0, 1.0);
  if (alphaPolicy > 0.5) {
    float outA = a + inA * (1.0 - a);
    vec3 outP = fogColor * a + premultIn.rgb * (1.0 - a);
    return vec4(outP, outA);
  }
  vec3 outP = premultIn.rgb * (1.0 - a) + fogColor * a * inA;
  return vec4(outP, inA);
}
vec4 orderedFogComposite(vec3 straightRgb, float alpha, vec3 fogColor, float coverage, float alphaPolicy) {
  float inA = clamp(alpha, 0.0, 1.0);
  vec4 premult = orderedFogCompositePremultiplied(vec4(straightRgb * inA, inA), fogColor, coverage, alphaPolicy);
  vec3 rgb = premult.a > 1e-9 ? premult.rgb / premult.a : fogColor;
  return vec4(rgb, premult.a);
}
vec4 orderedFogBackground(vec4 clearStraight, vec3 fogColor, float coverage, float backgroundPolicy) {
  if (backgroundPolicy < 0.5) {
    return clearStraight;
  }
  float inA = clamp(clearStraight.a, 0.0, 1.0);
  vec4 premult = orderedFogCompositePremultiplied(
    vec4(clearStraight.rgb * inA, inA), fogColor, coverage, 1.0);
  vec3 rgb = premult.a > 1e-9 ? premult.rgb / premult.a : fogColor;
  return vec4(rgb, premult.a);
}
// ${ORDERED_FOG_SHADER_MARKER} (R06)
`
