/**
 * Cinematic tone response and artistic quantization (R05,
 * lowpoly-modler-5pss.3.5).
 *
 * This module is the opt-in cinematic response path described in
 * docs/planning/2026-12-24-cinematics/rendering.md ("Surface shading",
 * steps 3-5). It is *separate* from scene illumination: lights are
 * accumulated in linear space first (ambient + continuous directional +
 * legacy points + typed locals, per R03), then this module applies
 *
 *   1. a per-channel tone curve — black point, shadow floor, midtone
 *      exposure and a highlight shoulder — to the accumulated
 *      irradiance, and
 *   2. ordered-dither quantization of the toned luminance into
 *      adjustable bands (Bayer threshold, cell size, strength, rest-
 *      or screen-space anchoring), scaling the toned RGB by
 *      `quantizedLuminance / luminance` so hue and texture (albedo is
 *      multiplied afterwards, outside this module's quantization) are
 *      preserved.
 *
 * Emission is combined after the tone/quantize stage (step 4):
 * by default it bypasses the tone curve entirely
 * (`emissiveBypass`, legacy behaviour); the per-material override can
 * route it through the continuous curve (still without banding).
 * Specular terms likewise follow the diffuse stage in the shader and
 * are added after quantization (documented decision, see evidence).
 * Under per-material local-light isolation, typed-local specular is
 * gated out while typed-directional specular is kept (the shader's
 * mixed `typedSpecVec` accumulator is split by a directional-only
 * recomputation in the cinematic branch; see `coupleLocalSpecular`).
 *
 * Point-coupling decision (explicit, reconciling R03): the legacy
 * shader coupled legacy point diffuse to the directional band factor
 * (`pointCoupling`), while R03 typed-light diffuse was deliberately
 * added uncoupled. The cinematic default is **`independent`**: every
 * local light accumulates raw in linear space and tone/quantization
 * happens once on the total. `localCoupling: 'legacy'` reproduces the
 * historical composite exactly — legacy points scaled by the caller's
 * legacy band factor, typed locals raw. The choice is a named field
 * on the record, not an accident of which light kind a scene uses.
 *
 * Compatibility: absent (or `enabled: false`) resolves to `null` and
 * the legacy path in `ditheredLighting.ts` is untouched. This module
 * never imports `ditheredLighting.ts` (that file imports this one's
 * GLSL and records), so the Bayer table and rest-cell plane projection
 * below are mirrors kept honest by tests that compare them against
 * the originals — the same duplication the existing GLSL `bayer4`
 * helper already carries.
 *
 * Persistence is deliberately not claimed here: the record shape is
 * defined in this module, property lanes are registered through the
 * `propertyLanes.ts` extension point (`createPropertyRegistry`), and
 * the document/manifest owner wires the record into
 * `ProjectPresentation` (see evidence 3.5.md). Everything here is
 * pure and deterministic: no time, no randomness — a fixed sample
 * always returns the same value, so there is no flicker at fixed
 * time and repeated seeks agree.
 */

import {
  PROJECT_PROPERTY_TARGET_ID,
  createPropertyRegistry,
  overlayPropertyValue,
  type PropertyDescriptor,
  type PropertyRegistry,
  type SampledPropertyOverlay,
} from '../editor/propertyLanes'

/** RGB triple in linear working space. */
export type CinematicRgb = readonly [number, number, number]

/** Quantization cell anchoring: committed rest space or logical pixels. */
export type CinematicAnchor = 'rest' | 'screen'

/**
 * Local-light coupling to the legacy directional band factor.
 * `'independent'` (cinematic default): all locals accumulate raw.
 * `'legacy'`: legacy points keep the historical `pointCoupling`
 * behaviour (scaled by the legacy band factor supplied by the
 * caller); typed locals stay raw, exactly as R03 shipped them.
 */
export type CinematicLocalCoupling = 'independent' | 'legacy'

/**
 * Authored cinematic tone record (all fields optional; absence of the
 * record itself is the legacy opt-out). Ranges are enforced by
 * {@link resolveCinematicTone}; lanes register the same domains.
 */
export interface CinematicToneRecord {
  /** Absent/`true` = active when the record is present; `false` = off. */
  readonly enabled?: boolean
  /** Input black point in toned units, [0, 0.999]; default 0. */
  readonly blackPoint?: number
  /** Output lifted floor for zero irradiance, [0, 1]; default 0. */
  readonly shadowFloor?: number
  /** Midtone exposure multiplier applied before the shoulder, [0, 32]; default 1. */
  readonly exposure?: number
  /**
   * Highlight shoulder strength, [0, 1]; default 1. 0 is a hard clip
   * at 1; larger values roll highlights off asymptotically.
   */
  readonly shoulder?: number
  /** Quantization band count including the top band, integer [2, 32]; default 8. */
  readonly bands?: number
  /**
   * Ordered-threshold strength, [0, 1]; default 1. Blends the Bayer
   * threshold toward the 0.5 midpoint (0 = hard deterministic bands),
   * matching the grain profile's strength semantics.
   */
  readonly strength?: number
  /** Screen-anchor cell size in logical pixels, [1, 16]; default 2. */
  readonly cellPx?: number
  /** Rest-anchor cell size in world meters, (0, 10]; default 1/64. */
  readonly restCellSize?: number
  /** Cell anchoring; default `'rest'` (stable under camera motion). */
  readonly anchor?: CinematicAnchor
  /** Local-light coupling; default `'independent'` (see module doc). */
  readonly localCoupling?: CinematicLocalCoupling
}

/** Sanitized cinematic tone record; `resolveCinematicTone` output. */
export interface ResolvedCinematicTone {
  readonly blackPoint: number
  readonly shadowFloor: number
  readonly exposure: number
  readonly shoulder: number
  readonly bands: number
  readonly strength: number
  readonly cellPx: number
  readonly restCellSize: number
  readonly anchor: CinematicAnchor
  readonly localCoupling: CinematicLocalCoupling
}

/**
 * Per-material cinematic overrides. An absent override object (or
 * absent fields) inherits the scene record; `emissiveBypass`
 * therefore defaults to `true` — emission is added after tone and
 * quantization, exactly as legacy emission bypassed the band factor.
 */
export interface CinematicMaterialOverride {
  /** True (default): emission bypasses tone curve and bands. */
  readonly emissiveBypass?: boolean
  /**
   * True: this material receives no local light — legacy-point and
   * typed-local diffuse are dropped, and typed-local *specular* is
   * gated out too, while typed-*directional* specular is kept
   * (repair semantics; diffuse gating is unchanged, so typed
   * directional diffuse inside the typed diffuse sum is still
   * dropped under isolation).
   */
  readonly localLightIsolation?: boolean
  /** Band-count override, integer [2, 32]; absent inherits the scene record. */
  readonly bands?: number
  /** Strength override [0, 1]; absent inherits the scene record. */
  readonly strength?: number
}

/** Defaults applied per-field by {@link resolveCinematicTone}. */
export const DEFAULT_CINEMATIC_TONE: ResolvedCinematicTone = Object.freeze({
  blackPoint: 0,
  shadowFloor: 0,
  exposure: 1,
  shoulder: 1,
  bands: 8,
  strength: 1,
  cellPx: 2,
  restCellSize: 1 / 64,
  anchor: 'rest',
  localCoupling: 'independent',
})

export const CINEMATIC_BANDS_MIN = 2
export const CINEMATIC_BANDS_MAX = 32
export const CINEMATIC_CELL_PX_MIN = 1
export const CINEMATIC_CELL_PX_MAX = 16
export const CINEMATIC_EXPOSURE_MAX = 32
export const CINEMATIC_BLACK_POINT_MAX = 0.999
export const CINEMATIC_REST_CELL_SIZE_MIN = 1e-6
export const CINEMATIC_REST_CELL_SIZE_MAX = 10

function clampRange(value: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
}

function clampBands(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(
    CINEMATIC_BANDS_MAX,
    Math.max(CINEMATIC_BANDS_MIN, Math.round(value)),
  )
}

/**
 * Resolve an authored record into a sanitized tone record, or `null`
 * when cinematic shading is absent/disabled (the legacy path). Each
 * field is clamped independently; non-finite values fall back to the
 * field default rather than poisoning the ramp. Pure: never mutates
 * the input.
 */
export function resolveCinematicTone(
  record: CinematicToneRecord | null | undefined,
): ResolvedCinematicTone | null {
  if (record === null || record === undefined) return null
  if (record.enabled === false) return null
  const d = DEFAULT_CINEMATIC_TONE
  return {
    blackPoint: clampRange(record.blackPoint ?? d.blackPoint, 0, CINEMATIC_BLACK_POINT_MAX, d.blackPoint),
    shadowFloor: clampRange(record.shadowFloor ?? d.shadowFloor, 0, 1, d.shadowFloor),
    exposure: clampRange(record.exposure ?? d.exposure, 0, CINEMATIC_EXPOSURE_MAX, d.exposure),
    shoulder: clampRange(record.shoulder ?? d.shoulder, 0, 1, d.shoulder),
    bands: clampBands(record.bands ?? d.bands, d.bands),
    strength: clampRange(record.strength ?? d.strength, 0, 1, d.strength),
    cellPx: clampRange(record.cellPx ?? d.cellPx, CINEMATIC_CELL_PX_MIN, CINEMATIC_CELL_PX_MAX, d.cellPx),
    restCellSize:
      record.restCellSize !== undefined &&
      Number.isFinite(record.restCellSize) &&
      record.restCellSize > 0
        ? Math.min(CINEMATIC_REST_CELL_SIZE_MAX, Math.max(CINEMATIC_REST_CELL_SIZE_MIN, record.restCellSize))
        : d.restCellSize,
    anchor: record.anchor === 'screen' ? 'screen' : 'rest',
    localCoupling: record.localCoupling === 'legacy' ? 'legacy' : 'independent',
  }
}

/** Bounded inspection summary of a resolved record (null when legacy). */
export function cinematicToneSummary(
  tone: ResolvedCinematicTone | null,
): Readonly<Record<string, number | string>> | null {
  if (tone === null) return null
  return { ...tone }
}

// ---------------------------------------------------------------------------
// Tone curve
// ---------------------------------------------------------------------------

/**
 * Per-channel tone curve on a linear irradiance value:
 *
 * ```
 * y      = exposure * x                       (midtone exposure)
 * y'     = y                                  y <= 1
 *        = 1 + s*(1 - exp(-(y-1)/s))          y >  1, s > 0   (shoulder)
 *        = 1                                  y >  1, s = 0   (hard clip)
 * t      = floor + (1 - floor) * max(y' - blackPoint, 0) / (1 + s - blackPoint)
 * ```
 *
 * The output range is `[shadowFloor, 1]`: zero irradiance maps to
 * exactly `shadowFloor` (black when the floor is zero, irrespective
 * of exposure/black point), the shoulder asymptote maps to 1, and
 * every stage is non-decreasing, so the curve is monotonic. Negative
 * or non-finite inputs are treated as zero irradiance.
 */
export function cinematicToneCurve(x: number, tone: ResolvedCinematicTone): number {
  const input = Number.isFinite(x) && x > 0 ? x : 0
  const y = tone.exposure * input
  const s = tone.shoulder
  let shouldered: number
  if (y <= 1) {
    shouldered = y
  } else if (s > 0) {
    shouldered = 1 + s * (1 - Math.exp(-(y - 1) / s))
  } else {
    shouldered = 1
  }
  const denom = 1 + s - tone.blackPoint
  const lifted = Math.max(0, shouldered - tone.blackPoint)
  const scaled = denom > 0 ? lifted / denom : 0
  return tone.shadowFloor + (1 - tone.shadowFloor) * scaled
}

/** Per-channel {@link cinematicToneCurve} on an irradiance triple. */
export function cinematicToneCurveRgb(
  irradiance: CinematicRgb,
  tone: ResolvedCinematicTone,
): [number, number, number] {
  return [
    cinematicToneCurve(irradiance[0], tone),
    cinematicToneCurve(irradiance[1], tone),
    cinematicToneCurve(irradiance[2], tone),
  ]
}

/** Rec.709 luma weights, matching the shader mirror below. */
export const CINEMATIC_LUMA_WEIGHTS: readonly [number, number, number] = Object.freeze([
  0.2126, 0.7152, 0.0722,
])

export function cinematicLuminance(rgb: CinematicRgb): number {
  return (
    CINEMATIC_LUMA_WEIGHTS[0] * rgb[0] +
    CINEMATIC_LUMA_WEIGHTS[1] * rgb[1] +
    CINEMATIC_LUMA_WEIGHTS[2] * rgb[2]
  )
}

// ---------------------------------------------------------------------------
// Quantization
// ---------------------------------------------------------------------------

/**
 * Standard 4x4 Bayer thresholds, row-major — a mirror of
 * `BAYER_4X4` in `ditheredLighting.ts` (kept acyclic; tests assert
 * the two tables stay identical).
 */
export const CINEMATIC_BAYER_4X4: readonly number[] = Object.freeze([
  0, 8, 2, 10,
  12, 4, 14, 6,
  3, 11, 1, 9,
  15, 7, 13, 5,
])

/** Normalised Bayer threshold in `[0, 1)` for one quantization cell. */
export function cinematicBayerThreshold(cell: { readonly x: number; readonly y: number }): number {
  const column = ((Math.floor(cell.x) % 4) + 4) % 4
  const row = ((Math.floor(cell.y) % 4) + 4) % 4
  return (CINEMATIC_BAYER_4X4[row * 4 + column]! + 0.5) / 16
}

function effectiveBands(tone: ResolvedCinematicTone, material?: CinematicMaterialOverride): number {
  return material?.bands === undefined ? tone.bands : clampBands(material.bands, tone.bands)
}

function effectiveStrength(
  tone: ResolvedCinematicTone,
  material?: CinematicMaterialOverride,
): number {
  return material?.strength === undefined
    ? tone.strength
    : clampRange(material.strength, 0, 1, tone.strength)
}

/**
 * Quantize a toned luminance (in `[shadowFloor, 1]`) into bands with
 * an ordered threshold. Strength blends the threshold toward the 0.5
 * midpoint (`mix(0.5, T, strength)`, grain-profile semantics), so
 * strength 0 gives hard deterministic bands and strength 1 the plain
 * ordered threshold. Endpoints are preserved: the floor maps to the
 * floor and 1 maps to 1 for every threshold/strength/band count.
 * Pure and monotonic non-decreasing in the input for any fixed
 * threshold.
 */
export function cinematicBandLuminance(
  tonedLuminance: number,
  threshold: number,
  tone: ResolvedCinematicTone,
  material?: CinematicMaterialOverride,
): number {
  const floor = tone.shadowFloor
  const span = 1 - floor
  if (!(span > 0)) return 1
  const bands = effectiveBands(tone, material)
  const strength = effectiveStrength(tone, material)
  const safeThreshold = Number.isFinite(threshold) ? Math.min(1, Math.max(0, threshold)) : 0.5
  const mixed = 0.5 + (safeThreshold - 0.5) * strength
  const u = Math.min(1, Math.max(0, (tonedLuminance - floor) / span))
  const band = Math.min(bands - 1, Math.max(0, Math.floor(u * (bands - 1) + mixed)))
  return floor + span * (band / (bands - 1))
}

/**
 * Apply tone curve + band quantization to a linear irradiance
 * triple. The toned RGB is scaled by
 * `quantizedLuminance / luminance`, which preserves hue; when the
 * toned luminance is zero (black with a zero floor) the result is
 * exactly black. With a white/gray albedo the output luminance is
 * exactly the quantized luminance, hence monotonic in the input
 * ramp; a single-channel ramp is likewise monotonic per channel.
 */
export function cinematicQuantizeIrradiance(
  irradiance: CinematicRgb,
  threshold: number,
  tone: ResolvedCinematicTone,
  material?: CinematicMaterialOverride,
): [number, number, number] {
  const toned = cinematicToneCurveRgb(irradiance, tone)
  const luma = cinematicLuminance(toned)
  if (!(luma > 1e-9)) return [0, 0, 0]
  const quantized = cinematicBandLuminance(luma, threshold, tone, material)
  const ratio = quantized / luma
  return [toned[0] * ratio, toned[1] * ratio, toned[2] * ratio]
}

// ---------------------------------------------------------------------------
// Cells (rest / screen anchoring)
// ---------------------------------------------------------------------------

export interface CinematicCell {
  readonly x: number
  readonly y: number
}

export interface CinematicVec3 {
  readonly x: number
  readonly y: number
  readonly z: number
}

/**
 * Rest-anchor cell (CPU mirror of the shader's rest branch and of
 * `restGrainCell` plane projection): the rest position projected by
 * dropping the dominant absolute rest-normal axis (ties X, then Y,
 * then Z; pairs X→ZY, Y→XZ, Z→XY), floored onto a lattice of
 * `restCellSize` meters anchored at the project origin. Zero or
 * non-finite normals take the XY fallback. Depends only on rest
 * geometry — never on time, UVs, or the camera — so a fixed surface
 * point keeps its cell (and threshold) under orbit and replay.
 */
export function cinematicRestCell(
  restPosition: CinematicVec3,
  restNormal: CinematicVec3,
  restCellSize: number,
): CinematicCell {
  const size =
    Number.isFinite(restCellSize) && restCellSize > 0
      ? restCellSize
      : DEFAULT_CINEMATIC_TONE.restCellSize
  const absX = Math.abs(restNormal.x)
  const absY = Math.abs(restNormal.y)
  const absZ = Math.abs(restNormal.z)
  const valid =
    Number.isFinite(absX) &&
    Number.isFinite(absY) &&
    Number.isFinite(absZ) &&
    absX + absY + absZ > 0
  if (valid && absX >= absY && absX >= absZ) {
    return { x: Math.floor(restPosition.z / size), y: Math.floor(restPosition.y / size) }
  }
  if (valid && absY >= absZ) {
    return { x: Math.floor(restPosition.x / size), y: Math.floor(restPosition.z / size) }
  }
  return { x: Math.floor(restPosition.x / size), y: Math.floor(restPosition.y / size) }
}

/**
 * Screen-anchor cell from logical pixel coordinates in a **top-left
 * origin** frame (the render-target-independent convention; the
 * shader flips `gl_FragCoord.y` by the logical height before
 * calling its mirror). `cellPx` is clamped to the resolved record's
 * [1, 16] range defensively. Pixels in the same cell share a
 * threshold, so a stationary camera renders a stable pattern.
 */
export function cinematicScreenCell(
  pixelX: number,
  pixelY: number,
  cellPx: number,
): CinematicCell {
  const size = clampRange(cellPx, CINEMATIC_CELL_PX_MIN, CINEMATIC_CELL_PX_MAX, DEFAULT_CINEMATIC_TONE.cellPx)
  const safeX = Number.isFinite(pixelX) ? pixelX : 0
  const safeY = Number.isFinite(pixelY) ? pixelY : 0
  return { x: Math.floor(safeX / size), y: Math.floor(safeY / size) }
}

// ---------------------------------------------------------------------------
// Local-light coupling + surface shading reference
// ---------------------------------------------------------------------------

function finiteTriple(value: CinematicRgb | undefined): [number, number, number] {
  if (value === undefined) return [0, 0, 0]
  return [
    Number.isFinite(value[0]) ? value[0] : 0,
    Number.isFinite(value[1]) ? value[1] : 0,
    Number.isFinite(value[2]) ? value[2] : 0,
  ]
}

/**
 * Sum local irradiance under the record's coupling decision.
 * `independent`: legacy points and typed locals both accumulate raw.
 * `legacy`: legacy points are scaled by `legacyBandFactor` (the
 * caller's legacy banded factor, e.g. from `quantizeShadeBand` /
 * `shadeFactorForBand`); typed locals stay raw. Per-material local
 * isolation zeroes both kinds of local diffuse — the material's
 * diffuse receives only ambient and directional light. Specular is
 * gated separately (see {@link coupleLocalSpecular}): isolation
 * removes typed-local specular but keeps typed-directional specular.
 * This is the R05-explicit form of the legacy `pointCoupling` /
 * R03 uncoupled split.
 */
export function coupleLocalIrradiance(input: {
  readonly legacyPoints?: CinematicRgb
  readonly typed?: CinematicRgb
  readonly legacyBandFactor?: number
  readonly coupling: CinematicLocalCoupling
  readonly isolated?: boolean
}): [number, number, number] {
  if (input.isolated === true) return [0, 0, 0]
  const legacy = finiteTriple(input.legacyPoints)
  const typed = finiteTriple(input.typed)
  const factor =
    input.coupling === 'legacy' &&
    input.legacyBandFactor !== undefined &&
    Number.isFinite(input.legacyBandFactor)
      ? input.legacyBandFactor
      : 1
  return [
    legacy[0] * factor + typed[0],
    legacy[1] * factor + typed[1],
    legacy[2] * factor + typed[2],
  ]
}

/**
 * Sum typed specular under local-light isolation (repair semantics).
 * The shader's `typedSpecVec` mixes typed-local and typed-directional
 * specular in one accumulator, so the cinematic branch recomputes a
 * directional-only sum under isolation; this helper is its CPU
 * mirror. Not isolated: both terms kept. Isolated: typed-local
 * specular is gated to zero, typed-directional specular is kept.
 * The legacy directional (physical) specular is not part of this
 * helper — it is not a local light and is always kept
 * (`CinematicShadeInput.specular`).
 */
export function coupleLocalSpecular(input: {
  readonly typedLocal?: CinematicRgb
  readonly typedDirectional?: CinematicRgb
  readonly isolated?: boolean
}): [number, number, number] {
  const local = finiteTriple(input.typedLocal)
  const directional = finiteTriple(input.typedDirectional)
  const localScale = input.isolated === true ? 0 : 1
  return [
    local[0] * localScale + directional[0],
    local[1] * localScale + directional[1],
    local[2] * localScale + directional[2],
  ]
}

export interface CinematicShadeInput {
  /** Linear albedo (already texture-tinted by the caller). */
  readonly albedo: CinematicRgb
  /** Linear emissive; combined after tone/quantization by default. */
  readonly emissive?: CinematicRgb
  /** Ambient irradiance (pre-albedo), continuous. */
  readonly ambientIrradiance?: CinematicRgb
  /** Directional irradiance (pre-albedo), continuous (unbanded lambert). */
  readonly directionalIrradiance?: CinematicRgb
  /** Legacy point irradiance sum (pre-albedo), continuous. */
  readonly legacyPointIrradiance?: CinematicRgb
  /** Typed local + typed directional irradiance sum (pre-albedo). */
  readonly typedIrradiance?: CinematicRgb
  /** Legacy band factor for `localCoupling: 'legacy'`; default 1. */
  readonly legacyBandFactor?: number
  /**
   * Non-typed specular radiance (the legacy directional physical
   * specular), added after quantization and always kept — it is not
   * a local light. Typed specular arrives split via
   * `typedLocalSpecular` / `typedDirectionalSpecular` below.
   */
  readonly specular?: CinematicRgb
  /** Typed-local (point/spot/rect) specular; gated out under local isolation. */
  readonly typedLocalSpecular?: CinematicRgb
  /** Typed-directional specular; kept even under local isolation. */
  readonly typedDirectionalSpecular?: CinematicRgb
  /** Diffuse energy scale (metallic `1 - 0.8*m` in the shader); default 1. */
  readonly diffuseScale?: number
  /** Ordered threshold for this fragment's cell, in [0, 1]. */
  readonly threshold: number
  readonly tone: ResolvedCinematicTone
  readonly material?: CinematicMaterialOverride
}

/**
 * CPU reference for one cinematic-shaded surface point, mirroring
 * the shader's opt-in branch order:
 *
 * ```
 * E       = ambient + directional + coupledLocals   (linear)
 * toned   = quantize(tone(E))                        (hue-preserving)
 * diffuse = albedo * diffuseScale * toned
 * out     = diffuse + specular + coupledTypedSpecular + emissiveTerm
 * ```
 *
 * `coupledTypedSpecular` is {@link coupleLocalSpecular}: under
 * per-material local-light isolation the typed-local specular term
 * is removed while typed-directional specular is retained.
 *
 * `emissiveTerm` is the emissive verbatim when bypassing (default),
 * or `toneCurve(emissive)` per channel when the material opts out of
 * bypass (continuous curve only — bands never apply to emission).
 * Zero total irradiance with a zero shadow floor yields exactly
 * black diffuse, whatever the albedo.
 */
export function shadeCinematicSurface(input: CinematicShadeInput): [number, number, number] {
  const tone = input.tone
  const material = input.material
  const ambient = finiteTriple(input.ambientIrradiance)
  const directional = finiteTriple(input.directionalIrradiance)
  const locals = coupleLocalIrradiance({
    legacyPoints: input.legacyPointIrradiance,
    typed: input.typedIrradiance,
    legacyBandFactor: input.legacyBandFactor,
    coupling: tone.localCoupling,
    isolated: material?.localLightIsolation === true,
  })
  const irradiance: [number, number, number] = [
    ambient[0] + directional[0] + locals[0],
    ambient[1] + directional[1] + locals[1],
    ambient[2] + directional[2] + locals[2],
  ]
  const toned = cinematicQuantizeIrradiance(irradiance, input.threshold, tone, material)
  const diffuseScale =
    input.diffuseScale !== undefined && Number.isFinite(input.diffuseScale)
      ? input.diffuseScale
      : 1
  const emissive = finiteTriple(input.emissive)
  const bypass = material?.emissiveBypass !== false
  const emissiveTerm = bypass
    ? emissive
    : cinematicToneCurveRgb(emissive, tone)
  const specular = finiteTriple(input.specular)
  const typedSpecular = coupleLocalSpecular({
    typedLocal: input.typedLocalSpecular,
    typedDirectional: input.typedDirectionalSpecular,
    isolated: material?.localLightIsolation === true,
  })
  const albedo = finiteTriple(input.albedo)
  return [
    albedo[0] * diffuseScale * toned[0] + specular[0] + typedSpecular[0] + emissiveTerm[0],
    albedo[1] * diffuseScale * toned[1] + specular[1] + typedSpecular[1] + emissiveTerm[1],
    albedo[2] * diffuseScale * toned[2] + specular[2] + typedSpecular[2] + emissiveTerm[2],
  ]
}

// ---------------------------------------------------------------------------
// Property lanes (extension point of propertyLanes.ts; do not edit it)
// ---------------------------------------------------------------------------

/** Project-singleton lane names registered by this module. */
export const CINEMATIC_PROJECT_LANE_PROPERTIES = [
  'cinematicEnabled',
  'cinematicBlackPoint',
  'cinematicShadowFloor',
  'cinematicExposure',
  'cinematicShoulder',
  'cinematicBands',
  'cinematicStrength',
  'cinematicCellPx',
  'cinematicRestCellSize',
  'cinematicAnchor',
  'cinematicLocalCoupling',
] as const
export type CinematicProjectLaneProperty =
  (typeof CINEMATIC_PROJECT_LANE_PROPERTIES)[number]

/** Material lane names registered by this module. */
export const CINEMATIC_MATERIAL_LANE_PROPERTIES = [
  'cinematicEmissiveBypass',
  'cinematicLocalIsolation',
] as const
export type CinematicMaterialLaneProperty =
  (typeof CINEMATIC_MATERIAL_LANE_PROPERTIES)[number]

/**
 * R05 descriptors against the M02 registry extension point. The
 * names are `cinematic*`-prefixed so they compose with R02's
 * `LIGHT_PROPERTY_REGISTRY` (which owns the separate `exposure`
 * lane) without collision; wiring owners merge registries with
 * {@link createCinematicPropertyRegistry}. Rest values are read
 * from the cinematic record by the consumer (`restSource` keys name
 * that ownership), never from a document field this module invents.
 */
export const CINEMATIC_PROPERTY_DESCRIPTORS: readonly PropertyDescriptor[] = [
  {
    targetKind: 'project',
    property: 'cinematicEnabled',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'cinematic-tone-enabled',
    overlayDestination: 'cinematicToneEnabled',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'cinematicBlackPoint',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'linear',
    min: 0,
    max: CINEMATIC_BLACK_POINT_MAX,
    restSource: 'cinematic-tone-black-point',
    overlayDestination: 'cinematicToneBlackPoint',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'cinematicShadowFloor',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'linear',
    min: 0,
    max: 1,
    restSource: 'cinematic-tone-shadow-floor',
    overlayDestination: 'cinematicToneShadowFloor',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'cinematicExposure',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'multiplier',
    min: 0,
    max: CINEMATIC_EXPOSURE_MAX,
    restSource: 'cinematic-tone-exposure',
    overlayDestination: 'cinematicToneExposure',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'cinematicShoulder',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'linear',
    min: 0,
    max: 1,
    restSource: 'cinematic-tone-shoulder',
    overlayDestination: 'cinematicToneShoulder',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'cinematicBands',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'bands',
    min: CINEMATIC_BANDS_MIN,
    max: CINEMATIC_BANDS_MAX,
    restSource: 'cinematic-tone-bands',
    overlayDestination: 'cinematicToneBands',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'cinematicStrength',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'opacity',
    min: 0,
    max: 1,
    restSource: 'cinematic-tone-strength',
    overlayDestination: 'cinematicToneStrength',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'cinematicCellPx',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'logical-pixels',
    min: CINEMATIC_CELL_PX_MIN,
    max: CINEMATIC_CELL_PX_MAX,
    restSource: 'cinematic-tone-cell-px',
    overlayDestination: 'cinematicToneCellPx',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'cinematicRestCellSize',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'meters',
    min: CINEMATIC_REST_CELL_SIZE_MIN,
    max: CINEMATIC_REST_CELL_SIZE_MAX,
    restSource: 'cinematic-tone-rest-cell-size',
    overlayDestination: 'cinematicToneRestCellSize',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'cinematicAnchor',
    valueKind: 'enum',
    interpolation: 'stepped',
    unit: 'anchor',
    enumValues: ['rest', 'screen'],
    restSource: 'cinematic-tone-anchor',
    overlayDestination: 'cinematicToneAnchor',
    singleton: true,
  },
  {
    targetKind: 'project',
    property: 'cinematicLocalCoupling',
    valueKind: 'enum',
    interpolation: 'stepped',
    unit: 'coupling',
    enumValues: ['independent', 'legacy'],
    restSource: 'cinematic-tone-local-coupling',
    overlayDestination: 'cinematicToneLocalCoupling',
    singleton: true,
  },
  {
    targetKind: 'material',
    property: 'cinematicEmissiveBypass',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'material-cinematic-emissive-bypass',
    overlayDestination: 'materialCinematicEmissiveBypass',
    sharedScope: true,
  },
  {
    targetKind: 'material',
    property: 'cinematicLocalIsolation',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'material-cinematic-local-isolation',
    overlayDestination: 'materialCinematicLocalIsolation',
    sharedScope: true,
  },
]

/**
 * Compose a registry carrying the cinematic descriptors on top of
 * any base registry (built-ins by default; pass R02's
 * `LIGHT_PROPERTY_REGISTRY` to merge lane sets). Throws on a
 * duplicate property rather than silently shadowing.
 */
export function createCinematicPropertyRegistry(
  base?: PropertyRegistry,
): PropertyRegistry {
  return base === undefined
    ? createPropertyRegistry(CINEMATIC_PROPERTY_DESCRIPTORS)
    : createPropertyRegistry(CINEMATIC_PROPERTY_DESCRIPTORS, base)
}

/** Built-in registry plus cinematic descriptors. */
export const CINEMATIC_PROPERTY_REGISTRY: PropertyRegistry =
  createCinematicPropertyRegistry()

function laneNumber(
  overlay: SampledPropertyOverlay,
  property: CinematicProjectLaneProperty,
): number | undefined {
  const value = overlayPropertyValue(overlay, 'project', PROJECT_PROPERTY_TARGET_ID, property)
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Apply a sampled overlay's project-singleton cinematic lanes onto
 * an authored record (pure; base is cloned, never mutated). With no
 * cinematic lanes and no base record this returns `null` (legacy).
 * A stepped `cinematicEnabled: false` lane disables the record;
 * `bands` keys round to integers here and clamp at resolve time.
 */
export function mergeCinematicToneOverlay(
  base: CinematicToneRecord | null | undefined,
  overlay: SampledPropertyOverlay,
): CinematicToneRecord | null {
  const hasLane = CINEMATIC_PROJECT_LANE_PROPERTIES.some(
    (property) =>
      overlayPropertyValue(overlay, 'project', PROJECT_PROPERTY_TARGET_ID, property) !==
      undefined,
  )
  if (!hasLane && (base === null || base === undefined)) return null
  const record: CinematicToneRecord = { ...(base ?? {}) }
  const next: { -readonly [K in keyof CinematicToneRecord]: CinematicToneRecord[K] } = {
    ...record,
  }
  const enabled = overlayPropertyValue(
    overlay,
    'project',
    PROJECT_PROPERTY_TARGET_ID,
    'cinematicEnabled',
  )
  if (typeof enabled === 'boolean') next.enabled = enabled
  const blackPoint = laneNumber(overlay, 'cinematicBlackPoint')
  if (blackPoint !== undefined) next.blackPoint = blackPoint
  const shadowFloor = laneNumber(overlay, 'cinematicShadowFloor')
  if (shadowFloor !== undefined) next.shadowFloor = shadowFloor
  const exposure = laneNumber(overlay, 'cinematicExposure')
  if (exposure !== undefined) next.exposure = exposure
  const shoulder = laneNumber(overlay, 'cinematicShoulder')
  if (shoulder !== undefined) next.shoulder = shoulder
  const bands = laneNumber(overlay, 'cinematicBands')
  if (bands !== undefined) next.bands = Math.round(bands)
  const strength = laneNumber(overlay, 'cinematicStrength')
  if (strength !== undefined) next.strength = strength
  const cellPx = laneNumber(overlay, 'cinematicCellPx')
  if (cellPx !== undefined) next.cellPx = cellPx
  const restCellSize = laneNumber(overlay, 'cinematicRestCellSize')
  if (restCellSize !== undefined) next.restCellSize = restCellSize
  const anchor = overlayPropertyValue(
    overlay,
    'project',
    PROJECT_PROPERTY_TARGET_ID,
    'cinematicAnchor',
  )
  if (anchor === 'rest' || anchor === 'screen') next.anchor = anchor
  const coupling = overlayPropertyValue(
    overlay,
    'project',
    PROJECT_PROPERTY_TARGET_ID,
    'cinematicLocalCoupling',
  )
  if (coupling === 'independent' || coupling === 'legacy') next.localCoupling = coupling
  return next
}

/**
 * Per-material overrides carried by a sampled overlay, keyed by
 * material id (only materials with a sampled lane appear).
 */
export function cinematicMaterialOverridesFromOverlay(
  overlay: SampledPropertyOverlay,
): Record<string, CinematicMaterialOverride> {
  const overrides: Record<string, { emissiveBypass?: boolean; localLightIsolation?: boolean }> = {}
  for (const entry of overlay.values) {
    if (entry.targetKind !== 'material') continue
    if (entry.property === 'cinematicEmissiveBypass' && typeof entry.value === 'boolean') {
      const current = overrides[entry.targetId] ?? {}
      current.emissiveBypass = entry.value
      overrides[entry.targetId] = current
    } else if (
      entry.property === 'cinematicLocalIsolation' &&
      typeof entry.value === 'boolean'
    ) {
      const current = overrides[entry.targetId] ?? {}
      current.localLightIsolation = entry.value
      overrides[entry.targetId] = current
    }
  }
  return overrides
}

// ---------------------------------------------------------------------------
// GLSL mirror (inserted into the dithered fragment shader by
// ditheredLighting.ts; the opt-in branch is guarded by uCinematicActive)
// ---------------------------------------------------------------------------

/** Marker kept in the fragment source so checks can identify the program. */
export const CINEMATIC_TONE_SHADER_MARKER = 'LOWPOLY_CINEMATIC_TONE_ACTIVE'

/**
 * GLSL tone curve + Bayer + luminance-ratio quantization. Pure
 * functions of their arguments (no uniforms), so the shader branch
 * in `ditheredLighting.ts` passes shared/per-material uniform values
 * explicitly and this snippet stays directly unit-testable as text.
 * Mirrors {@link cinematicToneCurve} / {@link cinematicBandLuminance}
 * / {@link cinematicQuantizeIrradiance} exactly.
 */
export const CINEMATIC_TONE_GLSL = /* glsl */ `
float cinematicBayer4(vec2 cell) {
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
float cinematicToneCurve(float x, float blackPoint, float shadowFloor, float exposure, float shoulder) {
  float input = (x > 0.0 && x < 1e30) ? x : 0.0;
  float y = exposure * input;
  float shouldered;
  if (y <= 1.0) {
    shouldered = y;
  } else if (shoulder > 0.0) {
    shouldered = 1.0 + shoulder * (1.0 - exp(-(y - 1.0) / shoulder));
  } else {
    shouldered = 1.0;
  }
  float denom = 1.0 + shoulder - blackPoint;
  float lifted = max(shouldered - blackPoint, 0.0);
  float scaled = denom > 0.0 ? lifted / denom : 0.0;
  return shadowFloor + (1.0 - shadowFloor) * scaled;
}
vec3 cinematicToneQuantize(
  vec3 linearIrradiance,
  float threshold,
  float blackPoint,
  float shadowFloor,
  float exposure,
  float shoulder,
  float bandsIn,
  float strengthIn
) {
  float bands = clamp(bandsIn, 2.0, 32.0);
  float strength = clamp(strengthIn, 0.0, 1.0);
  vec3 toned = vec3(
    cinematicToneCurve(linearIrradiance.r, blackPoint, shadowFloor, exposure, shoulder),
    cinematicToneCurve(linearIrradiance.g, blackPoint, shadowFloor, exposure, shoulder),
    cinematicToneCurve(linearIrradiance.b, blackPoint, shadowFloor, exposure, shoulder)
  );
  float luma = dot(toned, vec3(0.2126, 0.7152, 0.0722));
  if (luma <= 1e-9) {
    return vec3(0.0);
  }
  float span = 1.0 - shadowFloor;
  float quantized = luma;
  if (span > 0.0) {
    float mixed = mix(0.5, clamp(threshold, 0.0, 1.0), strength);
    float u = clamp((luma - shadowFloor) / span, 0.0, 1.0);
    float band = clamp(floor(u * (bands - 1.0) + mixed), 0.0, bands - 1.0);
    quantized = shadowFloor + span * (band / (bands - 1.0));
  }
  return toned * (quantized / luma);
}
// ${CINEMATIC_TONE_SHADER_MARKER} (R05)
`
