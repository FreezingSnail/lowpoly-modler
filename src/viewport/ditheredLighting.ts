/**
 * PS1-style stepped lighting for viewport model materials.
 *
 * The light has one fixed direction and an ambient floor (world-space
 * by default; camera-locked directions, L05, are used directly in view
 * space). Face
 * brightness is quantised into a few bands, and a 4x4 ordered threshold
 * alternates between adjacent bands. For a textured face the threshold cell is
 * one texel of the currently bound image: the same UVs and real width/height
 * as nearest-neighbour sampling, including the lower-left renderer origin and
 * clamped image edges. The pattern therefore sits on the painted surface and
 * moves with the model through orbit, zoom and pan.
 *
 * Solid faces have no image grid, so they use a stable local-space fallback
 * projected onto the face's dominant geometric-normal axis (the separate
 * `geometricNormal` attribute, never the lighting corner normal, so smooth
 * shading cannot wobble the dither plane). The local position is multiplied
 * per-axis by the model matrix column lengths, so the cell size is constant
 * in world units (64 cells per world unit) regardless of node scale: a
 * 40x-scaled ground box gets the same grain as a baked 40-unit mesh, while
 * the pattern stays attached to the surface through moves and rotations.
 * It is independent of the camera and display density.
 *
 * The brightest band is exactly the authored colour. When the toggle is off
 * the shader returns that authored colour directly. Rendered colours stay in
 * linear space until three's colorspace chunk converts them for output, which
 * keeps solid document sRGB records accurate in both modes.
 *
 * Opted-in grain profiles (P02 record, D02) take a separate path: the vertex
 * position and geometric normal are transformed into the committed project
 * rest frame by a per-part rest matrix (no sampled poses), projected onto the
 * dominant rest-normal plane, and thresholded on a lattice anchored at the
 * single project origin — repainting or repacking UVs cannot move it. Saved
 * bands/strength quantise the diffuse term
 * (`floor(b*x + mix(0.5, T, strength))`), and point diffuse accumulates
 * independently of the sun's quantised factor. Absent grain keeps the legacy
 * path above verbatim.
 *
 * Cinematic tone (R05, opt-in): when a cinematic record is resolved
 * into the rig (`uCinematicActive`), the fragment branch instead
 * accumulates ambient + continuous directional + local irradiance in
 * linear space and applies black point / shadow floor / exposure /
 * shoulder plus ordered band quantization once on the total (see
 * `cinematicTone.ts` for the curve, the independent-vs-legacy
 * local-coupling decision, and per-material overrides). The screen
 * anchor divides device `gl_FragCoord` by the pushed pixel ratio and
 * flips logical Y by the pushed logical height, so `cellPx` targets
 * logical pixels at any DPR (same convention as R06 ordered fog).
 * Absent record (the default) leaves every legacy/grain computation and the final
 * legacy colour expression verbatim in the inactive output (the
 * cinematic uniforms/branch are always compiled into the program).
 *
 * Spotlight shadows (R08, opt-in): when a resolved spot carries
 * `shadowEnabled` (R01 record / R02 lane), the rig resolves one bounded
 * shadow plan (`spotShadow.ts`: one shadowed spot at 512², slope bias,
 * strength, PCF softness) and the typed-spot term is multiplied by the
 * sampled depth visibility. The depth texture itself is rendered and
 * bound by the host (`setSpotShadowTexture`); until then — or with no
 * shadow lamp at all — the factor is exactly 1.0 and the legacy/R03
 * output is unchanged. No plan ever drops a light: over-budget shadow
 * spots simply render unshadowed and are reported in the plan report.
 *
 * Ordered fog (R06, opt-in): when a fog record is resolved into the
 * rig (`uOrderedFogActive`), the finished lit colour is composed
 * with analytic distance + height fog at an ordered coverage
 * (continuous↔ordered mixed by strength, 4x4 Bayer on logical-pixel
 * or world-projected cells; see `orderedFog.ts` for the interval,
 * transmittance, alpha/background policies and DPR handling). The
 * fogged colour/alpha replace the legacy values only inside that
 * gated branch, after R05 tone and before display conversion, so
 * distant emission attenuates before glow extraction. Absent fog
 * leaves the final colour expression and alpha verbatim (uniforms
 * and GLSL are always compiled in, R05/R08 pattern). Empty depth
 * has no surface fragments, so the `'sky'` background policy is a
 * host background-pass concern (CPU/GLSL helpers in `orderedFog.ts`).
 *
 * Local fog banks and spotlight shafts (R07, opt-in): when a bounded
 * local-volume plan is resolved into the rig (`uLocalFogActive`;
 * `localFogVolumes.ts`: at most four box/sphere/cone volumes, eight
 * marched samples per ray with analytic fallback), the finished lit
 * colour is composed with depth-clipped bank extinction/inscatter
 * and lamp-cone-gated shaft scattering (R08 shadow visibility reused,
 * never re-queried) after the R06 branch and before display
 * conversion. Absent local fog leaves the final colour expression
 * and alpha verbatim (uniforms/GLSL always compiled in, R06 pattern).
 *
 * Contact shadows / ambient occlusion (R09, opt-in, 3.25 wiring;
 * 3.26 half-res GPU depth/normal path):
 * when a contact/AO plan is resolved into the rig
 * (`uContactAOActive`; `contactAO.ts`), the composed ambient factor
 * (screen factor composed with the baked alias by minimum,
 * per-source enable flags) multiplies the ambient term only — in
 * both the legacy `litVec` and the cinematic irradiance — and
 * per-slot contact factors multiply each affected light's diffuse
 * term only (typed loop via the anchored transform, legacy points,
 * one directional scalar). Emissive and specular stay verbatim.
 * `uContactAOGpuActive` selects the compile-able CONTACT_AO_GLSL
 * `contactAOScreenAO` walk over host-owned half-res depth/normal
 * targets (nearest texel reads, top-left UV); otherwise the default
 * CPU field texture (`NearestFilter`) is sampled — exactly one
 * screen factor feeds the composition, never both (no double
 * darkening). Absent plan leaves every term exactly as before.
 *
 * Grain pitch (D03): the lattice spacing adapts to the rendered size of one
 * logical pixel so the saved `cellPx` targets that many logical pixels at
 * matched depth and orientation, at any zoom or device pixel ratio. A shared
 * frame input (real camera projection coefficient + logical viewport height,
 * set after resize / camera switch / zoom via `DocumentScene.setLightingFrame`)
 * gives world units per logical pixel at each fragment's view depth; the
 * shader picks the power-of-two octave around that target and smoothly mixes
 * the two already-shaded levels (never interpolating thresholds or pixel
 * coordinates). Screen-space derivatives of the continuous projected rest
 * coordinates fade under-resolved levels toward continuous illumination at
 * grazing angles. An absent/malformed frame falls back to the D02 fixed
 * 1/64 lattice exactly. Frame data lives in shared scalar uniforms — camera
 * movement never allocates materials.
 */

import * as THREE from 'three'
import {
  createVertexSnapState,
  VERTEX_SNAP_GLSL,
  VERTEX_SNAP_SHADER_MARKER,
  type VertexSnapState,
} from './vertexSnap'
import {
  MAX_POINT_LIGHTS,
  type GrainRecord,
  type ProjectPresentation,
} from '../editor/document'
import type { TypedLightRecord } from '../editor/typedLights'
import {
  MAX_LOCAL_LIGHT_SLOTS,
  MAX_TYPED_DIRECTIONAL_SLOTS,
  TYPED_LIGHT_GLSL,
  TYPED_LIGHT_MAIN_GLSL,
  TYPED_LIGHT_SHADER_KIND,
  resolveTypedLights,
  type ResolvedTypedDirectionalLight,
  type ResolvedTypedLocalLight,
  type ResolveTypedLightsOptions,
  type TypedLightResolutionReport,
} from './typedLightShading'
import {
  CINEMATIC_TONE_GLSL,
  DEFAULT_CINEMATIC_TONE,
  resolveCinematicTone,
  type CinematicMaterialOverride,
  type CinematicToneRecord,
  type ResolvedCinematicTone,
} from './cinematicTone'
import {
  SPOT_SHADOW_DEFAULT_BIAS_SCALE,
  SPOT_SHADOW_DEFAULT_BASE_BIAS_METERS,
  SPOT_SHADOW_DEFAULT_NEAR_METERS,
  SPOT_SHADOW_DEFAULT_NORMAL_BIAS_SCALE,
  SPOT_SHADOW_DEFAULT_SOFTNESS,
  SPOT_SHADOW_GLSL,
  SPOT_SHADOW_MAX_RADIUS_TEXELS,
  applySpotShadowToTypedGlsl,
  resolveSpotShadowPlan,
  spotShadowBiasUniform,
  spotShadowParamsUniform,
  type ResolvedSpotShadowPlan,
  type SpotShadowResolveOptions,
} from './spotShadow'
import {
  ORDERED_FOG_GLSL,
  orderedFogUniformPack,
  resolveOrderedFog,
  type OrderedFogRecord,
  type ResolvedOrderedFog,
} from './orderedFog'
import {
  LOCAL_FOG_GLSL,
  LOCAL_FOG_LEVELS_DEFAULT,
  LOCAL_FOG_LEVELS_MAX,
  LOCAL_FOG_LEVELS_MIN,
  LOCAL_FOG_MAX_SAMPLES_PER_RAY,
  LOCAL_FOG_ORDERED_STRENGTH_DEFAULT,
  MAX_LOCAL_FOG_VOLUMES,
  localFogUniformPack,
  resolveLocalFogPlan,
  type LocalFogUniformPack,
  type LocalFogVolumesConfig,
  type ResolvedLocalFogPlan,
} from './localFogVolumes'
import {
  SEEDED_PARTICLE_GLSL,
  SEEDED_PARTICLE_LEVELS_DEFAULT,
  SEEDED_PARTICLE_LEVELS_MAX,
  SEEDED_PARTICLE_LEVELS_MIN,
  SEEDED_PARTICLE_ORDERED_STRENGTH_DEFAULT,
  MAX_LIVE_SEEDED_PARTICLES,
  resolveSeededParticlePlan,
  seededParticlesShaderBudget,
  type ResolvedSeededParticlePlan,
  type SeededParticlesConfig,
} from './seededParticles'
import {
  CONTACT_AO_EMPTY_DEPTH,
  CONTACT_AO_GLSL,
  DEFAULT_CONTACT_AO,
  applyContactAOToTypedGlsl,
  contactAOParamsUniformA,
  contactAOParamsUniformB,
  contactAOShaderBudget,
  resolveContactAO,
  type ContactAOCapabilities,
  type ContactAOMaterialOverride,
  type ContactAORecord,
  type ResolvedContactAOPlan,
} from './contactAO'

export type {
  ResolvedTypedDirectionalLight,
  ResolvedTypedLocalLight,
  TypedLightResolutionReport,
} from './typedLightShading'

/** Marker kept in the fragment source so browser checks can identify the program. */
export const DITHERED_LIGHTING_SHADER_MARKER =
  'LOWPOLY_DITHERED_LIGHTING_ACTIVE'

/**
 * R10 wiring shader-budget fold-in: the seeded-particle uniform cost
 * (2 vectors) declared beside the local-fog uniforms in this host.
 * There is no central host uniform-ceiling validator to fold into
 * today (same status as the R06/R07 budgets — see evidence 3.22);
 * this export is the folded-in accounting surface tests pin against
 * `seededParticlesShaderBudget()`.
 */
export function ditheredLightingSeededParticleUniformVectors(): number {
  return seededParticlesShaderBudget().uniformVectors
}

/**
 * R09 wiring shader-budget fold-in: the contact/AO uniform cost
 * (`contactAOShaderBudget` — 6 vectors incl. 3.26 half-res target
 * uniforms, plus the per-slot contact
 * factor arrays declared beside the R08 spot-shadow uniforms) folded
 * into this host. There is still no central host uniform-ceiling
 * validator to fold into (same status as the R06/R07/R10 budgets —
 * see evidence 3.25/3.26); this export is the folded-in accounting surface
 * tests pin against `contactAOShaderBudget()`.
 */
export function ditheredLightingContactAOUniformVectors(): number {
  return contactAOShaderBudget().uniformVectors
}

/**
 * Fixed world-space key direction; roughly matches the old key light. The
 * uneven x/y/z weights keep a box's three visible faces in different bands
 * instead of bunching the two sides into one flat shade.
 */
export const DITHER_LIGHT_DIRECTION = Object.freeze([6, 10, 8] as const)

/** Lowest shade factor, used for faces pointing away from the key light. */
export const DITHER_AMBIENT_FLOOR = 0.24

/**
 * Number of discrete brightness bands, including the untouched top band.
 * Three bands put the common box normals on separate steps with the fixed
 * light above; four left the front and side faces sharing a shade.
 */
export const DITHER_BAND_COUNT = 3

/** Standard 4x4 Bayer thresholds, in row-major order. */
export const BAYER_4X4: readonly number[] = Object.freeze([
  0, 8, 2, 10,
  12, 4, 14, 6,
  3, 11, 1, 9,
  15, 7, 13, 5,
])

/** Normalised threshold in `[0, 1)` for one cell of the ordered matrix. */
export function bayer4x4Threshold(x: number, y: number): number {
  const column = ((Math.floor(x) % 4) + 4) % 4
  const row = ((Math.floor(y) % 4) + 4) % 4
  return (BAYER_4X4[row * 4 + column] + 0.5) / 16
}

/** One ordered-dither cell in texel or fallback-grid units. */
export interface DitherCell {
  readonly x: number
  readonly y: number
}

function positiveDimension(value: number): number {
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 1
}

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value))
}

function clampedCell(value: number, dimension: number): number {
  return Math.min(dimension - 1, Math.max(0, Math.floor(value * dimension)))
}

/**
 * Threshold cell for a renderer texture coordinate, matching nearest-neighbour
 * sampling. `u`/`v` are Three.js lower-left UVs, so document upper-left `v`
 * reaches this helper after the single flip in `derivePartGeometry`. Values
 * outside the image clamp to the edge texel, matching clamp sampling.
 */
export function textureDitherCell(
  u: number,
  v: number,
  width: number,
  height: number,
): DitherCell {
  const safeWidth = positiveDimension(width)
  const safeHeight = positiveDimension(height)
  return {
    x: clampedCell(clampUnit(u), safeWidth),
    y: clampedCell(clampUnit(v), safeHeight),
  }
}

/** Fallback dither cells per local-space unit for solid faces. */
export const SOLID_DITHER_CELLS_PER_UNIT = 64

export interface SolidDitherPosition {
  readonly x: number
  readonly y: number
  readonly z: number
}

function finiteAxisScale(value: number): number {
  return Number.isFinite(value) && value >= 0 ? value : 1
}

/**
 * Per-axis scale lengths of a model matrix (column lengths, mirroring the
 * vertex shader). Rotation and translation do not affect them, so a part
 * keeps a constant world-space dither cell size at any node scale.
 */
export function ditherAxisScales(matrix: THREE.Matrix4): SolidDitherPosition {
  const e = matrix.elements
  return {
    x: finiteAxisScale(Math.hypot(e[0], e[1], e[2])),
    y: finiteAxisScale(Math.hypot(e[4], e[5], e[6])),
    z: finiteAxisScale(Math.hypot(e[8], e[9], e[10])),
  }
}

/**
 * Threshold cell for a solid face. `position` is geometry-local and
 * `axisScale` the model-matrix column lengths (see `ditherAxisScales`), so
 * the scaled coordinates are in world units while remaining attached to the
 * surface. The face's dominant geometric-normal axis chooses two stable
 * coordinates, so the pattern stays on the surface as the camera orbits and
 * moves with part transforms. Callers pass the geometric face normal, not a
 * smooth lighting normal.
 */
export function solidDitherCell(
  position: SolidDitherPosition,
  normal: SolidDitherPosition,
  cellsPerUnit = SOLID_DITHER_CELLS_PER_UNIT,
  axisScale: SolidDitherPosition = { x: 1, y: 1, z: 1 },
): DitherCell {
  const absX = Math.abs(normal.x)
  const absY = Math.abs(normal.y)
  const absZ = Math.abs(normal.z)
  const scale = Number.isFinite(cellsPerUnit) ? cellsPerUnit : 0
  const scaled = {
    x: position.x * finiteAxisScale(axisScale.x),
    y: position.y * finiteAxisScale(axisScale.y),
    z: position.z * finiteAxisScale(axisScale.z),
  }

  if (absX >= absY && absX >= absZ) {
    return {
      x: Math.floor(scaled.z * scale),
      y: Math.floor(scaled.y * scale),
    }
  }
  if (absY >= absZ) {
    return {
      x: Math.floor(scaled.x * scale),
      y: Math.floor(scaled.z * scale),
    }
  }
  return {
    x: Math.floor(scaled.x * scale),
    y: Math.floor(scaled.y * scale),
  }
}

/** Choose a shade band for a Lambert term and ordered threshold. */
export function quantizeShadeBand(
  lambert: number,
  threshold: number,
  bandCount = DITHER_BAND_COUNT,
): number {
  const bands = Math.max(2, Math.floor(bandCount))
  const clamped = Math.min(1, Math.max(0, lambert))
  const scaled = clamped * (bands - 1)
  return Math.min(bands - 1, Math.max(0, Math.floor(scaled + threshold)))
}

/** Shade factor for a band; the first uses the ambient floor, the last is 1. */
export function shadeFactorForBand(
  band: number,
  bandCount = DITHER_BAND_COUNT,
  ambientFloor = DITHER_AMBIENT_FLOOR,
): number {
  const bands = Math.max(2, Math.floor(bandCount))
  const index = Math.min(bands - 1, Math.max(0, Math.floor(band)))
  const step = index / (bands - 1)
  return ambientFloor + (1 - ambientFloor) * step
}

/**
 * Base rest-frame grain lattice spacing (D02): one lattice cell per 1/64
 * world unit in committed rest space. D03 keeps this as the octave anchor
 * (every selectable spacing is `2^k / 64` world units, every lattice aligned
 * at the single project origin) and as the exact fallback pitch when no
 * valid frame data has been supplied.
 */
export const GRAIN_REST_SPACING = 1 / 64
export const GRAIN_REST_CELLS_PER_UNIT = 64

/** Saved `cellPx` range (P02 record); out-of-range values clamp defensively. */
export const GRAIN_CELL_PX_MIN = 1
export const GRAIN_CELL_PX_MAX = 6
export const GRAIN_CELL_PX_DEFAULT = 2

/** Octave exponent clamp (design D): spacing stays within `2^-20..2^24` cells of the base lattice. */
export const GRAIN_OCTAVE_MIN_EXPONENT = -20
export const GRAIN_OCTAVE_MAX_EXPONENT = 24

/**
 * Minimum positive view depth (world units) used for the perspective
 * units-per-pixel estimate (design D): fragments at or behind the near plane
 * clamp here so pitch values stay finite instead of collapsing to zero.
 */
export const GRAIN_FRAME_DEPTH_EPSILON = 0.0001

function grainCellPxValue(cellPx: number): number {
  return Number.isFinite(cellPx)
    ? Math.min(GRAIN_CELL_PX_MAX, Math.max(GRAIN_CELL_PX_MIN, cellPx))
    : GRAIN_CELL_PX_DEFAULT
}

/**
 * Shared per-frame grain inputs (design D, D03): the vertical projection
 * coefficient `p = abs(projectionMatrix[1][1])` of the real camera, the
 * LOGICAL viewport height in pixels (CSS pixels in the editor, individual
 * output-cell pixels in captures — never device pixels, so DPR 1 and 2 agree),
 * and whether the camera is orthographic. `valid` is false for malformed
 * input (zero/non-finite divisors, height < 1, unrecognised camera), in
 * which case shading uses the safe legacy 1/64 pitch.
 */
export interface GrainFrame {
  readonly projectionScale: number
  readonly logicalHeight: number
  readonly orthographic: boolean
  readonly valid: boolean
}

/** Fallback frame: invalid, so the shader keeps the D02 fixed 1/64 lattice. */
export const INVALID_GRAIN_FRAME: GrainFrame = Object.freeze({
  projectionScale: 1,
  logicalHeight: 1,
  orthographic: false,
  valid: false,
})

/**
 * Resolve the shared grain frame from a camera and a logical viewport
 * height. Reads only `projectionMatrix[1][1]` (actual projection data), so
 * perspective fov changes and orthographic zoom are honoured. Never throws;
 * malformed input resolves to an invalid frame.
 */
export function resolveGrainFrame(
  camera: THREE.Camera,
  logicalHeight: number,
): GrainFrame {
  const p = Math.abs(camera.projectionMatrix.elements[5])
  const kind = camera as THREE.Camera & {
    readonly isOrthographic?: boolean
    readonly isOrthographicCamera?: boolean
    readonly isPerspectiveCamera?: boolean
  }
  const orthographic =
    kind.isOrthographic === true || kind.isOrthographicCamera === true
  const perspective = kind.isPerspectiveCamera === true
  const heightOk = Number.isFinite(logicalHeight) && logicalHeight >= 1
  const valid = Number.isFinite(p) && p > 0 && heightOk && (orthographic || perspective)
  return {
    projectionScale: Number.isFinite(p) && p > 0 ? p : 1,
    logicalHeight: heightOk ? logicalHeight : 1,
    orthographic,
    valid,
  }
}

/**
 * World units per logical pixel at a positive view depth (design D):
 * perspective `2z/(height*p)`, orthographic `2/(height*p)` (depth ignored).
 * Depth clamps above [`GRAIN_FRAME_DEPTH_EPSILON`]; non-finite depth clamps
 * to the epsilon. Invalid frames return NaN (callers use the legacy pitch).
 */
export function grainFrameUnitsPerPixel(frame: GrainFrame, viewDepth: number): number {
  if (!frame.valid) {
    return Number.NaN
  }
  const divisor = frame.logicalHeight * frame.projectionScale
  if (frame.orthographic) {
    return 2 / divisor
  }
  const depth = Number.isFinite(viewDepth)
    ? Math.max(viewDepth, GRAIN_FRAME_DEPTH_EPSILON)
    : GRAIN_FRAME_DEPTH_EPSILON
  return (2 * depth) / divisor
}

/**
 * One octave selection (design D): target world cell size
 * `t = cellPx * unitsPerPixel`, exponent
 * `e = clamp(log2(max(t*64, 1e-8)), -20, 24)`, fine spacing `s = 2^floor(e)/64`,
 * coarse spacing `2s`, blend weight `w = smoothstep(0,1,fract(e))` mixing the
 * two already-shaded levels. At an octave edge both sides converge on the
 * same fixed lattice (`2^k/64`), so the blend is continuous there.
 */
export interface GrainOctaveSelection {
  /** Clamped `e`. */
  readonly exponent: number
  /** `floor(e)`. */
  readonly floorExponent: number
  /** Smooth blend weight toward the coarse level, in [0, 1]. */
  readonly weight: number
  /** Fine spacing in rest world units. */
  readonly spacing: number
  /** Coarse spacing (`2 * spacing`) in rest world units. */
  readonly coarseSpacing: number
  /** `cellPx * unitsPerPixel` that produced this selection. */
  readonly target: number
  /** World units per logical pixel used (NaN for the legacy fallback). */
  readonly unitsPerPixel: number
  /** False only for the invalid-frame legacy fallback (fixed 1/64, no fade). */
  readonly frameValid: boolean
}

/** GLSL `smoothstep(0, 1, x)` mirror. */
export function smoothstep01(value: number): number {
  const t = Math.min(1, Math.max(0, value))
  return t * t * (3 - 2 * t)
}

/**
 * Octave selection for a target world cell size `t` (design D formula).
 * Non-finite or non-positive targets clamp through the `max(t*64, 1e-8)`
 * guard to the minimum exponent, keeping every output finite.
 */
export function grainOctaveForTarget(target: number): GrainOctaveSelection {
  const safeTarget = Number.isFinite(target) ? target : 0
  const e = Math.min(
    GRAIN_OCTAVE_MAX_EXPONENT,
    Math.max(
      GRAIN_OCTAVE_MIN_EXPONENT,
      Math.log2(Math.max(safeTarget * GRAIN_REST_CELLS_PER_UNIT, 1e-8)),
    ),
  )
  const floorExponent = Math.floor(e)
  const spacing = Math.pow(2, floorExponent) * GRAIN_REST_SPACING
  return {
    exponent: e,
    floorExponent,
    weight: smoothstep01(e - floorExponent),
    spacing,
    coarseSpacing: spacing * 2,
    target: safeTarget,
    unitsPerPixel: Number.NaN,
    frameValid: true,
  }
}

/**
 * Octave selection for a frame at a view depth. Invalid frames resolve to
 * the safe legacy pitch: fixed 1/64 spacing, weight 0 (the D02 lattice).
 * Pitch depends only on projection, logical height, depth and `cellPx` —
 * never on UV density, part size or the light rig.
 */
export function resolveGrainOctave(
  frame: GrainFrame,
  cellPx: number,
  viewDepth: number,
): GrainOctaveSelection {
  if (!frame.valid) {
    return {
      exponent: 0,
      floorExponent: 0,
      weight: 0,
      spacing: GRAIN_REST_SPACING,
      coarseSpacing: GRAIN_REST_SPACING * 2,
      target: GRAIN_REST_SPACING,
      unitsPerPixel: Number.NaN,
      frameValid: false,
    }
  }
  const unitsPerPixel = grainFrameUnitsPerPixel(frame, viewDepth)
  const selection = grainOctaveForTarget(grainCellPxValue(cellPx) * unitsPerPixel)
  return { ...selection, unitsPerPixel }
}

/**
 * Grazing-angle fade weight (design D): a level is fully shaded at
 * >= 2 raster pixels per cell, fully continuous at <= 1, and smoothstepped
 * between. Non-finite/zero footprints (pixels-per-cell `Infinity`) keep the
 * level fully shaded; NaN (malformed derivative) also keeps it shaded.
 */
export function grainFadeWeight(pixelsPerCell: number): number {
  if (Number.isNaN(pixelsPerCell)) {
    return 1
  }
  return smoothstep01(pixelsPerCell - 1)
}

/** Raster pixels per cell for a rest spacing and a screen-space footprint. */
export function grainPixelsPerCell(spacing: number, footprintWorldPerPixel: number): number {
  return footprintWorldPerPixel > 0 ? spacing / footprintWorldPerPixel : Number.POSITIVE_INFINITY
}

/**
 * Area footprint of the continuous projected rest coordinates (design D
 * grazing fade input): `sqrt(|det J|)` of the 2x2 screen-space Jacobian
 * (derivative vectors per raster pixel along screen X/Y). Front-facing it
 * equals world units per pixel exactly; at grazing angles the determinant
 * grows without bound so under-resolved levels fade out, while a merely
 * oblique surface (one stretched axis) keeps partial grain. Zero-area
 * (degenerate) derivatives give 0, i.e. infinitely many pixels per cell.
 */
export function grainFootprintWorldPerPixel(
  derivX: { readonly x: number; readonly y: number },
  derivY: { readonly x: number; readonly y: number },
): number {
  const det = derivX.x * derivY.y - derivX.y * derivY.x
  return Number.isFinite(det) ? Math.sqrt(Math.abs(det)) : 0
}

/**
 * Profile shade factor for one level (design D): the quantised band factor
 * faded toward the continuous factor `mix(floor, 1, lambert)` by the
 * pixels-per-cell fade. At or below 1 px/cell the result is exactly the
 * continuous illumination (threshold-independent); at or above 2 px/cell
 * it is exactly [`grainShadeFactor`].
 */
export function grainLevelShadeFactor(
  lambert: number,
  threshold: number,
  grain: Pick<GrainRecord, 'bands' | 'strength'>,
  pixelsPerCell: number,
  ambientFloor = DITHER_AMBIENT_FLOOR,
): number {
  const clamped = Math.min(1, Math.max(0, lambert))
  const continuous = ambientFloor + (1 - ambientFloor) * clamped
  const quantized = grainShadeFactor(clamped, threshold, grain, ambientFloor)
  return continuous + (quantized - continuous) * grainFadeWeight(pixelsPerCell)
}

/**
 * Blended profile shade factor for one rest-space point (CPU mirror of the
 * shader's profile branch): both octave levels are shaded independently
 * (own Bayer cell, own derivative fade from `footprintWorldPerPixel`, the
 * area footprint per raster pixel — see `grainFootprintWorldPerPixel`) and
 * mixed with the selection weight. Threshold positions, UVs and pixel
 * coordinates are never interpolated. The invalid-frame legacy selection
 * skips the fade, reproducing the D02 fixed-lattice factor exactly.
 */
export function grainCellShadeFactor(
  lambert: number,
  projectedRest: { readonly x: number; readonly y: number },
  grain: Pick<GrainRecord, 'bands' | 'strength'>,
  selection: GrainOctaveSelection,
  footprintWorldPerPixel: number,
  ambientFloor = DITHER_AMBIENT_FLOOR,
): number {
  const fineCell = {
    x: Math.floor(projectedRest.x / selection.spacing),
    y: Math.floor(projectedRest.y / selection.spacing),
  }
  const coarseCell = {
    x: Math.floor(projectedRest.x / selection.coarseSpacing),
    y: Math.floor(projectedRest.y / selection.coarseSpacing),
  }
  const fade = (spacing: number): number =>
    selection.frameValid ? grainPixelsPerCell(spacing, footprintWorldPerPixel) : Number.POSITIVE_INFINITY
  const fine = grainLevelShadeFactor(
    lambert,
    bayer4x4Threshold(fineCell.x, fineCell.y),
    grain,
    fade(selection.spacing),
    ambientFloor,
  )
  const coarse = grainLevelShadeFactor(
    lambert,
    bayer4x4Threshold(coarseCell.x, coarseCell.y),
    grain,
    fade(selection.coarseSpacing),
    ambientFloor,
  )
  return fine + (coarse - fine) * selection.weight
}

function grainBandCount(bands: number): number {
  const value = Number.isFinite(bands) ? Math.floor(bands) : DITHER_BAND_COUNT
  return Math.min(16, Math.max(2, value))
}

function grainStrengthValue(strength: number): number {
  return Number.isFinite(strength) ? Math.min(1, Math.max(0, strength)) : 1
}

/**
 * Authored grain profile for a presentation (P02), cloned so rig consumers
 * never alias the document record. Absent profile resolves to `null`
 * (legacy shading path, even when dithered lighting is enabled).
 */
export function resolveGrainProfile(
  presentation: ProjectPresentation | undefined,
): GrainRecord | null {
  const grain = presentation?.grain
  if (grain === undefined) {
    return null
  }
  return { cellPx: grain.cellPx, strength: grain.strength, bands: grain.bands }
}

/**
 * Profile shade band (design D): with `b = bands - 1`, the clamped diffuse
 * term `x` and Bayer threshold `T` quantise to
 * `floor(b*x + mix(0.5, T, strength))`, clamped to `[0, b]`. Strength 0
 * replaces the threshold with the 0.5 midpoint, giving deterministic hard
 * levels; strength 1 is the plain ordered threshold. Endpoints hold for
 * every threshold: `x = 0` is band 0 and `x = 1` is the top band.
 */
export function quantizeGrainBand(
  lambert: number,
  threshold: number,
  bands: number,
  strength: number,
): number {
  const count = grainBandCount(bands)
  const b = count - 1
  const clamped = Math.min(1, Math.max(0, lambert))
  const mixed =
    0.5 + (Math.min(1, Math.max(0, threshold)) - 0.5) * grainStrengthValue(strength)
  return Math.min(b, Math.max(0, Math.floor(b * clamped + mixed)))
}

/** Profile shade factor: ambient floor at band 0, exactly 1 at the top band. */
export function grainShadeFactor(
  lambert: number,
  threshold: number,
  grain: Pick<GrainRecord, 'bands' | 'strength'>,
  ambientFloor = DITHER_AMBIENT_FLOOR,
): number {
  const bands = grainBandCount(grain.bands)
  const band = quantizeGrainBand(lambert, threshold, grain.bands, grain.strength)
  return ambientFloor + (1 - ambientFloor) * (band / (bands - 1))
}

/**
 * Inverse-transpose normal matrix of a rest model matrix (design D), so
 * geometric normals land in project rest space under rotation, negative
 * scale and nonuniform scale alike. Singular or non-finite matrices fall
 * back to the identity (the existing safe plane fallback: plane selection
 * then reads the local geometric normal).
 */
export function restTransformNormalMatrix(
  matrix: THREE.Matrix4,
): THREE.Matrix3 {
  const elements = matrix.elements
  const determinant =
    elements[0] * (elements[5] * elements[10] - elements[6] * elements[9]) -
    elements[4] * (elements[1] * elements[10] - elements[2] * elements[9]) +
    elements[8] * (elements[1] * elements[6] - elements[2] * elements[5])
  if (!Number.isFinite(determinant) || determinant === 0) {
    return new THREE.Matrix3()
  }
  const inverse = new THREE.Matrix4().copy(matrix).invert()
  if (!inverse.elements.every(Number.isFinite)) {
    return new THREE.Matrix3()
  }
  const normal = new THREE.Matrix3().setFromMatrix4(inverse).transpose()
  if (!normal.elements.every(Number.isFinite)) {
    return new THREE.Matrix3()
  }
  return normal
}

/** Vertex position in committed project rest space under a rest matrix. */
export function transformToRestPosition(
  restMatrix: THREE.Matrix4,
  position: SolidDitherPosition,
): SolidDitherPosition {
  const transformed = new THREE.Vector3(
    position.x,
    position.y,
    position.z,
  ).applyMatrix4(restMatrix)
  return { x: transformed.x, y: transformed.y, z: transformed.z }
}

/** Geometric normal in rest space under an inverse-transpose normal matrix. */
export function transformToRestNormal(
  restNormalMatrix: THREE.Matrix3,
  normal: SolidDitherPosition,
): SolidDitherPosition {
  const transformed = new THREE.Vector3(normal.x, normal.y, normal.z).applyMatrix3(
    restNormalMatrix,
  )
  return { x: transformed.x, y: transformed.y, z: transformed.z }
}

/**
 * Rest-frame grain cell: the rest position projected on the plane obtained
 * by dropping the dominant absolute rest-normal axis (ties break X, then Y,
 * then Z; projected pairs are X→ZY, Y→XZ, Z→XY per design D), floored onto
 * the fixed 1/64 lattice from the single project origin. Zero or non-finite
 * normals take the XY-plane fallback. Both solid and painted faces use this
 * cell, so the lattice depends only on rest geometry — never on UVs.
 */
export function restGrainCell(
  restPosition: SolidDitherPosition,
  restNormal: SolidDitherPosition,
  cellsPerUnit = GRAIN_REST_CELLS_PER_UNIT,
): DitherCell {
  const scale =
    Number.isFinite(cellsPerUnit) && cellsPerUnit > 0
      ? cellsPerUnit
      : GRAIN_REST_CELLS_PER_UNIT
  const absX = Math.abs(restNormal.x)
  const absY = Math.abs(restNormal.y)
  const absZ = Math.abs(restNormal.z)
  const valid =
    Number.isFinite(absX) &&
    Number.isFinite(absY) &&
    Number.isFinite(absZ) &&
    absX + absY + absZ > 0
  if (valid && absX >= absY && absX >= absZ) {
    return {
      x: Math.floor(restPosition.z * scale),
      y: Math.floor(restPosition.y * scale),
    }
  }
  if (valid && absY >= absZ) {
    return {
      x: Math.floor(restPosition.x * scale),
      y: Math.floor(restPosition.z * scale),
    }
  }
  return {
    x: Math.floor(restPosition.x * scale),
    y: Math.floor(restPosition.y * scale),
  }
}

/**
 * Rest grain cell of a geometry-local point/normal pair under one part's
 * rest matrix (CPU mirror of the shader's profile branch). The normal
 * matrix is derived from the rest matrix unless supplied.
 */
export function restGrainCellFromLocal(
  restMatrix: THREE.Matrix4,
  localPosition: SolidDitherPosition,
  localNormal: SolidDitherPosition,
  restNormalMatrix?: THREE.Matrix3,
): DitherCell {
  return restGrainCell(
    transformToRestPosition(restMatrix, localPosition),
    transformToRestNormal(
      restNormalMatrix ?? restTransformNormalMatrix(restMatrix),
      localNormal,
    ),
  )
}

/**
 * Per-part rest transform uniforms (D02). One instance per part, shared by
 * that part's lit materials only, so refreshing a committed rest matrix
 * updates exactly that part's materials in place.
 */
export interface RestTransformUniforms {
  readonly uRestMatrix: { value: THREE.Matrix4 }
  readonly uRestNormalMatrix: { value: THREE.Matrix3 }
}

export function createRestTransformUniforms(
  restMatrix?: THREE.Matrix4 | null,
): RestTransformUniforms {
  const uniforms: RestTransformUniforms = {
    uRestMatrix: { value: new THREE.Matrix4() },
    uRestNormalMatrix: { value: new THREE.Matrix3() },
  }
  if (restMatrix !== undefined && restMatrix !== null) {
    setRestTransformUniforms(uniforms, restMatrix)
  }
  return uniforms
}

/** Copy a rest matrix (and its inverse-transpose normals) into the uniforms. */
export function setRestTransformUniforms(
  uniforms: RestTransformUniforms,
  restMatrix: THREE.Matrix4,
): void {
  uniforms.uRestMatrix.value.copy(restMatrix)
  uniforms.uRestNormalMatrix.value.copy(restTransformNormalMatrix(restMatrix))
}

/**
 * Resolved lighting rig (M08): presentation ambient/directional records
 * resolved over legacy defaults, shared by viewport and physical
 * renders. Colours are linear working-space triples; absent records
 * keep the legacy fixed direction, white directional at intensity 1,
 * no ambient term, and the legacy ambient floor.
 */
export interface ResolvedLightingRig {
  ambientColor: [number, number, number]
  ambientIntensity: number
  directionalColor: [number, number, number]
  directionalIntensity: number
  lightDirection: [number, number, number]
  /**
   * Directional basis (P02/L05): `'world'` (absent `directionSpace`,
   * the legacy default) transforms the saved direction by
   * `mat3(viewMatrix)` exactly once in the shader; `'camera'` uses the
   * saved vector directly in view space (+Z toward the viewer), so it
   * follows orbit with no document writes. Point lights stay
   * world-based either way.
   */
  directionSpace: 'world' | 'camera'
  ambientFloor: number
  /** Bounded world-space point lights (M09), colours linear. */
  pointLights: Array<{
    id: string
    color: [number, number, number]
    position: [number, number, number]
    intensity: number
    range: number
  }>
  /**
   * Authored grain profile (P02), or `null` for the legacy path. Bands and
   * strength quantise on the rest lattice; `cellPx` targets that many
   * logical pixels via the D03 frame octave selection.
   */
  grain: GrainRecord | null
  /**
   * R03 typed local lights (point/spot/rectangular) resolved to world
   * slots within the shared eight-slot budget (legacy points first).
   * Optional only so hand-built/pre-R03 rig literals stay valid;
   * `resolveLightingRig` always sets it (empty = legacy behaviour).
   */
  typedLights?: ResolvedTypedLocalLight[]
  /** R03 typed global directional lights (bounded separate pool). */
  typedDirectionals?: ResolvedTypedDirectionalLight[]
  /** R03 accounting: dropped/unresolved/disabled typed records. */
  typedLightReport?: TypedLightResolutionReport
  /**
   * R05 cinematic tone record, or `null` (legacy path). Optional only
   * so hand-built/pre-R05 rig literals stay valid; `resolveLightingRig`
   * always sets it (`null` unless `options.cinematicTone` is given).
   */
  cinematicTone?: ResolvedCinematicTone | null
  /**
   * R08 bounded spotlight-shadow plan, or `null` (legacy path). Optional
   * only so hand-built/pre-R08 rig literals stay valid;
   * `resolveLightingRig` always sets it (null unless a slotted spot has
   * `shadowEnabled` with positive weight in the effective records).
   */
  spotShadow?: ResolvedSpotShadowPlan | null
  /**
   * R06 ordered-fog record, or `null` (legacy path). Optional only so
   * hand-built/pre-R06 rig literals stay valid; `resolveLightingRig`
   * always sets it (`null` unless `options.orderedFog` is given).
   * Persistence in `ProjectPresentation.orderedFog` is the document
   * owner's wiring step (see evidence 3.6); until then callers pass
   * the record through the options bag, mirroring the R05 plan.
   */
  orderedFog?: ResolvedOrderedFog | null
  /**
   * R07 bounded local fog plan (≤4 volumes), or `null` (legacy path).
   * Optional only so hand-built/pre-R07 rig literals stay valid;
   * `resolveLightingRig` always sets it (`null` unless
   * `options.localFog` is given and resolves at least one volume).
   * Shaft geometry is resolved from the rig's evaluated typed locals
   * (R02 worldRecords path), so animated aim/range/intensity follow
   * the shared rig with no extra keys. Persistence landed in R07
   * wiring (3.20): `ProjectPresentation.localFogVolumes`, format 40.
   */
  localFog?: ResolvedLocalFogPlan | null
  /**
   * R09 contact/AO resolved plan, or `null` (legacy path). Optional
   * only so hand-built/pre-R09 rig literals stay valid;
   * `resolveLightingRig` always sets it (`null` unless
   * `options.contactAO` is given and resolves). Persistence landed in
   * R09 wiring (3.25): `ProjectPresentation.contactAO`, format 42.
   * The screen-AO factor field texture itself is host state bound via
   * `setContactAOFieldTexture` (the R08 depth-texture pattern): a
   * plan with no texture bound samples screen factor exactly 1.
   */
  contactAO?: ResolvedContactAOPlan | null
}

/** Extra inputs for {@link resolveLightingRig} typed-light resolution. */
export interface ResolveLightingRigOptions extends ResolveTypedLightsOptions {
  /** R01 typed records (`document.lights`); absent = legacy rig only. */
  typedLights?: readonly TypedLightRecord[]
  /**
   * R05 cinematic tone record; absent/null = legacy shading exactly.
   * Persistence in `ProjectPresentation` is the document owner's
   * wiring step (see cinematicTone.ts); until then callers pass the
   * record here, mirroring how R03 typed records ride this options bag.
   */
  cinematicTone?: CinematicToneRecord | null
  /**
   * R08 shadow options (softness/penumbra, atlas size, bias scales,
   * near plane). Shadow flags themselves come from the effective typed
   * records (`typedLights`, e.g. R02 `worldRecords`); absent typed
   * records resolve to no shadow plan — the legacy path.
   */
  spotShadow?: SpotShadowResolveOptions
  /**
   * R06 ordered-fog record; absent/null = legacy shading exactly.
   * Consumes the presentation record the 3.13 pattern established
   * (document-side shape mirrors `OrderedFogRecord`); the wiring
   * owner passes `presentation.orderedFog` here once persistence
   * lands (see evidence 3.6).
   */
  orderedFog?: OrderedFogRecord | null
  /**
   * R07 local fog volumes config; absent/null = legacy shading exactly.
   * Lamp-bound shafts resolve against this rig's typed locals unless
   * `localFogLamps` supplies pre-evaluated slots (R02 worldRecords).
   * Callers pass the persisted `ProjectPresentation.localFogVolumes`
   * record here (R07 wiring, 3.20; formatVersion 40).
   */
  localFog?: LocalFogVolumesConfig | null
  /** Pre-evaluated spot slots for shaft resolution; default = rig locals. */
  localFogLamps?: readonly ResolvedTypedLocalLight[]
  /**
   * R09 contact/AO record (or a pre-resolved plan); absent/null =
   * legacy shading exactly. Callers pass the persisted
   * `ProjectPresentation.contactAO` record here (R09 wiring, 3.25;
   * formatVersion 42). Hosts that cannot supply this frame's
   * depth/normal field pass `contactAOCapabilities.depthAvailable:
   * false` so the plan degrades to the named baked-only/unavailable
   * tiers instead of claiming screen AO.
   */
  contactAO?: ContactAORecord | ResolvedContactAOPlan | null
  /** Host capability claims for contact/AO resolution (see above). */
  contactAOCapabilities?: ContactAOCapabilities
}

function srgbBytesToLinear(
  color: readonly [number, number, number],
): [number, number, number] {
  const converted = new THREE.Color().setRGB(
    color[0] / 255,
    color[1] / 255,
    color[2] / 255,
    THREE.SRGBColorSpace,
  )
  return [converted.r, converted.g, converted.b]
}

/**
 * Resolve the shared lighting rig from project presentation (M08),
 * plus opt-in R03 typed lights when `options.typedLights` is given.
 * Legacy-only calls (no typed records) resolve exactly as before:
 * `typedLights`/`typedDirectionals` empty and the report accounting
 * for zero records. Parented typed lights need
 * `options.worldMatrixForNodeId` (R02 supplies sampled poses);
 * unresolved parents are reported, not guessed.
 */
export function resolveLightingRig(
  presentation: ProjectPresentation | undefined,
  options: ResolveLightingRigOptions = {},
): ResolvedLightingRig {
  const legacyDirection = new THREE.Vector3(...DITHER_LIGHT_DIRECTION).normalize()
  const ambient = presentation?.ambient
  const directional = presentation?.directional
  let lightDirection: [number, number, number] = [
    legacyDirection.x, legacyDirection.y, legacyDirection.z,
  ]
  if (directional !== undefined) {
    const direction = new THREE.Vector3(
      directional.direction.x,
      directional.direction.y,
      directional.direction.z,
    )
    if (direction.lengthSq() > 0) {
      direction.normalize()
      lightDirection = [direction.x, direction.y, direction.z]
    }
  }
  const legacyPointLights = (presentation?.pointLights ?? [])
    .slice(0, MAX_POINT_LIGHTS)
    .map((light) => ({
      id: light.id,
      color: srgbBytesToLinear(light.color),
      position: [light.position.x, light.position.y, light.position.z] as [number, number, number],
      intensity: light.intensity,
      range: light.range,
    }))
  const typed = resolveTypedLights(options.typedLights ?? [], {
    ...options,
    legacyPointCount: legacyPointLights.length,
  })
  return {
    ambientColor: ambient === undefined ? [1, 1, 1] : srgbBytesToLinear(ambient.color),
    ambientIntensity: ambient?.intensity ?? 0,
    directionalColor:
      directional === undefined ? [1, 1, 1] : srgbBytesToLinear(directional.color),
    directionalIntensity: directional?.intensity ?? 1,
    lightDirection,
    ambientFloor: ambient === undefined ? DITHER_AMBIENT_FLOOR : 0,
    pointLights: legacyPointLights,
    typedLights: [...typed.locals],
    typedDirectionals: [...typed.directionals],
    typedLightReport: typed.report,
    // R05: absent cinematic record resolves null — inactive-branch
    // output stays verbatim (uniforms/GLSL always compiled).
    cinematicTone: resolveCinematicTone(options.cinematicTone),
    // R08: shadow flags ride the same effective records as the typed
    // slots (R02 worldRecords when the caller sampled a frame); no
    // shadow spot resolves null and the shader factor stays exactly 1.
    spotShadow: resolveSpotShadowPlan(
      typed.locals,
      options.typedLights ?? [],
      options.spotShadow ?? {},
    ).plan,
    // R06: absent fog record resolves null — inactive-branch output
    // stays verbatim (uniforms/GLSL always compiled).
    orderedFog: resolveOrderedFog(options.orderedFog),
    // R07: absent/disabled/unresolvable local fog resolves null —
    // inactive-branch output stays verbatim (uniforms/GLSL always
    // compiled). Shaft geometry reads the evaluated typed locals
    // resolved above (or caller-supplied pre-evaluated slots), so
    // animated aim/range/intensity follow the shared rig.
    localFog: resolveLocalFogPlan(
      options.localFog,
      options.localFogLamps ?? typed.locals,
    ).plan,
    // R09: absent/disabled contact AO resolves null — inactive-branch
    // output stays verbatim (uniforms/GLSL always compiled). A
    // pre-resolved plan passes through; an authored record resolves
    // against the host capabilities (default: capable tier).
    contactAO:
      options.contactAO === null || options.contactAO === undefined
        ? null
        : 'resolved' in options.contactAO && 'tier' in options.contactAO
          ? (options.contactAO as ResolvedContactAOPlan)
          : resolveContactAO(
              options.contactAO as ContactAORecord,
              options.contactAOCapabilities ?? {},
            ).plan,
    // L05: 'camera' only with an authored directional record (P02
    // persistence requires one); a stray space without a direction
    // resolves to the legacy world basis rather than relighting the
    // default key from camera coordinates.
    directionSpace:
      presentation?.directionSpace === 'camera' && directional !== undefined
        ? 'camera'
        : 'world',
    grain: resolveGrainProfile(presentation),
  }
}

/**
 * CPU mirror of the shader's view-space key direction (L05): a world
 * basis direction is transformed by `mat3(viewMatrix)` exactly once
 * (`transformDirection` ignores translation, so pan/zoom never rotate
 * it), while a camera basis direction is used directly (normalized
 * only), so it is invariant under orbit, translation and zoom alike.
 * Zero/nonfinite saved directions fall back to the legacy normalized
 * key so the mirror stays finite like the resolved rig.
 */
export function resolveViewLightDirection(
  rig: Pick<ResolvedLightingRig, 'lightDirection' | 'directionSpace'>,
  viewMatrix: THREE.Matrix4,
): [number, number, number] {
  const saved = new THREE.Vector3(...rig.lightDirection)
  if (
    saved.lengthSq() <= 0 ||
    !Number.isFinite(saved.x + saved.y + saved.z)
  ) {
    saved.set(...DITHER_LIGHT_DIRECTION).normalize()
    return rig.directionSpace === 'camera'
      ? [saved.x, saved.y, saved.z]
      : toViewTuple(saved, viewMatrix)
  }
  saved.normalize()
  return rig.directionSpace === 'camera'
    ? [saved.x, saved.y, saved.z]
    : toViewTuple(saved, viewMatrix)
}

function toViewTuple(
  direction: THREE.Vector3,
  viewMatrix: THREE.Matrix4,
): [number, number, number] {
  const view = direction.clone().transformDirection(viewMatrix)
  return [view.x, view.y, view.z]
}

/**
 * CPU mirror of one point-light diffuse term in the fragment shader (L01).
 * The world offset (point position minus surface world position) is
 * normalised in world space, rotated by `mat3(viewMatrix)` (via
 * `transformDirection`, which ignores translation) and dotted with the
 * view-space surface normal — both vectors undergo the same rotation, so
 * the term is invariant under camera orbit at a fixed world point. Range
 * attenuation stays world-space linear falloff, clamped to zero at range.
 * The zero-distance guard falls back to world +Y (then rotated), keeping
 * the term finite when the light sits exactly on the surface. Zero (or
 * non-positive) intensity contributes exactly nothing, matching the
 * shader's `intensity > 0` guard, so directional-only legacy rigs are
 * untouched. Legacy coupling to the directional quantised factor is
 * applied by the shader caller, not here.
 */
export function pointLightDiffuseTerm(
  surfaceWorldPosition: SolidDitherPosition,
  surfaceWorldNormal: SolidDitherPosition,
  lightPosition: SolidDitherPosition,
  lightColor: readonly [number, number, number],
  intensity: number,
  range: number,
  viewMatrix: THREE.Matrix4,
): [number, number, number] {
  if (!(intensity > 0)) return [0, 0, 0]
  const offset = {
    x: lightPosition.x - surfaceWorldPosition.x,
    y: lightPosition.y - surfaceWorldPosition.y,
    z: lightPosition.z - surfaceWorldPosition.z,
  }
  const dist = Math.hypot(offset.x, offset.y, offset.z)
  const attenuation = Math.min(
    1,
    Math.max(0, 1 - dist / Math.max(range, 0.0001)),
  )
  if (attenuation <= 0) return [0, 0, 0]
  const worldDirection =
    dist > 0.000001
      ? { x: offset.x / dist, y: offset.y / dist, z: offset.z / dist }
      : { x: 0, y: 1, z: 0 }
  const viewDirection = new THREE.Vector3(
    worldDirection.x,
    worldDirection.y,
    worldDirection.z,
  ).transformDirection(viewMatrix)
  const viewNormal = new THREE.Vector3(
    surfaceWorldNormal.x,
    surfaceWorldNormal.y,
    surfaceWorldNormal.z,
  ).transformDirection(viewMatrix)
  const ndl = Math.min(1, Math.max(0, viewNormal.dot(viewDirection)))
  const scale = intensity * attenuation * ndl
  return [lightColor[0] * scale, lightColor[1] * scale, lightColor[2] * scale]
}

/** Shared uniforms; every model material points at the same toggle/rig state. */
export interface DitheredLightingState {
  readonly uDitherEnabled: { value: number }
  /**
   * 7t3.2 temporary lit-comparison override: 1 = continuous (unbanded,
   * undithered) Lambert from the shared rig direction; 0 = legacy path
   * (uDitherEnabled banded/flat). Session-only preview, never persisted;
   * default 0 keeps ordinary rendering byte-identical.
   */
  readonly uContinuousLighting: { value: number }
  readonly uLightDirection: { value: THREE.Vector3 }
  /** L05: 1 = saved direction is camera-space (used directly); 0 = world. */
  readonly uDirectionSpaceCamera: { value: number }
  readonly uAmbientColor: { value: THREE.Color }
  readonly uAmbientIntensity: { value: number }
  readonly uDirectionalColor: { value: THREE.Color }
  readonly uDirectionalIntensity: { value: number }
  readonly uAmbientFloor: { value: number }
  readonly uPointColors: { value: THREE.Color[] }
  readonly uPointPositions: { value: THREE.Vector3[] }
  readonly uPointParams: { value: THREE.Vector2[] }
  /** R03 bounded typed local slots; params = (intensity, range, a, b). */
  readonly uTypedColors: { value: THREE.Color[] }
  readonly uTypedPositions: { value: THREE.Vector3[] }
  readonly uTypedDirections: { value: THREE.Vector3[] }
  readonly uTypedRights: { value: THREE.Vector3[] }
  readonly uTypedUps: { value: THREE.Vector3[] }
  readonly uTypedParams: { value: THREE.Vector4[] }
  /** R03 per-slot (kind code, rect mode 0=center/1=samples, 0, 0). */
  readonly uTypedMeta: { value: THREE.Vector4[] }
  /** R03 bounded typed directional pool. */
  readonly uTypedDirColors: { value: THREE.Color[] }
  readonly uTypedDirDirections: { value: THREE.Vector3[] }
  readonly uTypedDirParams: { value: THREE.Vector2[] }
  /** D02 shared grain profile uniforms; active = 1 only with an authored profile. */
  readonly uGrainProfileActive: { value: number }
  readonly uGrainBands: { value: number }
  readonly uGrainStrength: { value: number }
  readonly uGrainCellPx: { value: number }
  /**
   * D03 shared frame uniforms (projection coefficient, LOGICAL height,
   * orthographic flag, validity). Updated in place by `setGrainFrame`;
   * defaults are the invalid legacy fallback (fixed 1/64 pitch).
   */
  readonly uGrainProjectionScale: { value: number }
  readonly uGrainLogicalHeight: { value: number }
  readonly uGrainOrthographic: { value: number }
  readonly uGrainFrameValid: { value: number }
  /**
   * R05 shared cinematic-tone uniforms. Inactive (0) by default and
   * whenever the rig carries no cinematic record — the legacy branch
   * then runs verbatim. Anchor codes: 0 = rest, 1 = screen; coupling
   * codes: 0 = independent (cinematic default), 1 = legacy.
   */
  readonly uCinematicActive: { value: number }
  readonly uCinematicBlackPoint: { value: number }
  readonly uCinematicShadowFloor: { value: number }
  readonly uCinematicExposure: { value: number }
  readonly uCinematicShoulder: { value: number }
  readonly uCinematicBands: { value: number }
  readonly uCinematicStrength: { value: number }
  readonly uCinematicCellPx: { value: number }
  readonly uCinematicRestCellSize: { value: number }
  readonly uCinematicAnchor: { value: number }
  readonly uCinematicLocalCoupling: { value: number }
  /**
   * Logical viewport height for the screen anchor's top-left flip;
   * 0 = unflipped fallback until a caller pushes a height (the
   * grain-frame wiring point, see `setCinematicScreenHeight`).
   * Pixel ratio converts device `gl_FragCoord` to logical pixels so
   * `cellPx` is DPR-invariant, matching the ordered-fog screen anchor.
   */
  readonly uCinematicScreenHeight: { value: number }
  readonly uCinematicPixelRatio: { value: number }
  /**
   * R08 shared spot-shadow uniforms. Inactive (0) by default and
   * whenever no plan is resolved or no depth texture is bound — the
   * typed-spot factor then stays exactly 1.0 (legacy/R03 output).
   * Params packing: (near, far, tanOuter, 1/atlasSize); bias packing:
   * (biasScale, normalBiasScale, baseBiasMeters, radiusTexels).
   */
  readonly uSpotShadowMap: { value: THREE.Texture | null }
  readonly uSpotShadowActive: { value: number }
  readonly uSpotShadowSlot: { value: number }
  readonly uSpotShadowStrength: { value: number }
  readonly uSpotShadowParams: { value: THREE.Vector4 }
  readonly uSpotShadowBias: { value: THREE.Vector4 }
  /**
   * R06 shared ordered-fog uniforms. Inactive (0) by default and
   * whenever the rig carries no fog record — the legacy final colour
   * and alpha then run verbatim. Packing: tint = linear colour ×
   * scattering; A = (density, heightDensity, clear, far|1e9);
   * B = (levels, orderedStrength, cellPx, worldCellSize);
   * C = (referenceHeight, heightScale, scattering, skyDistance).
   * Anchor/policy codes: anchor 0 = screen / 1 = world; alpha policy
   * 0 = preserve / 1 = coverage; background policy 0 = clear / 1 = sky.
   * Screen height and pixel ratio are host frame state (logical
   * units, DPR-correct with the same logical-cell convention as the
   * R05 cinematic screen anchor); time is explicit timeline seconds.
   */
  readonly uOrderedFogActive: { value: number }
  readonly uOrderedFogTint: { value: THREE.Color }
  readonly uOrderedFogParamsA: { value: THREE.Vector4 }
  readonly uOrderedFogParamsB: { value: THREE.Vector4 }
  readonly uOrderedFogParamsC: { value: THREE.Vector4 }
  readonly uOrderedFogDrift: { value: THREE.Vector2 }
  readonly uOrderedFogAnchor: { value: number }
  readonly uOrderedFogAlphaPolicy: { value: number }
  readonly uOrderedFogBackground: { value: number }
  readonly uOrderedFogScreenHeight: { value: number }
  readonly uOrderedFogPixelRatio: { value: number }
  readonly uOrderedFogTime: { value: number }
  /**
   * R07 shared local-fog uniforms. Inactive (0) by default and
   * whenever the rig carries no local-fog plan — the legacy/R06
   * final colour and alpha then run verbatim. Packing (per volume,
   * arrays of {@link MAX_LOCAL_FOG_VOLUMES}): centerDensity =
   * (center.xyz, density); axisSoftness = (axis.xyz, softness);
   * shape = box half-extents | sphere radius | cone (range, cosOuter,
   * tanOuter); quat = box orientation; tintKind = (tint × scattering
   * [× lamp intensity for lamp-tinted shafts], kind code); noiseLampSlot
   * = (noiseScale, noiseAmount, lampBound, lampSlot); driftRange =
   * (drift.xyz, lampRange); lampCos = (cosInner, cosOuter, 0, 0);
   * lampPosition/lampDirection snapshots for the cone×shadow gate.
   * ParamsA = (maxSamples, analyticTierFlag, levels, orderedStrength).
   * Screen height/pixel ratio/time are host frame state (logical
   * units; explicit timeline seconds, never wall clock).
   */
  readonly uLocalFogActive: { value: number }
  readonly uLocalFogCount: { value: number }
  readonly uLocalFogParamsA: { value: THREE.Vector4 }
  readonly uLocalFogCenterDensity: { value: THREE.Vector4[] }
  readonly uLocalFogAxisSoftness: { value: THREE.Vector4[] }
  readonly uLocalFogShape: { value: THREE.Vector4[] }
  readonly uLocalFogQuat: { value: THREE.Vector4[] }
  readonly uLocalFogTintKind: { value: THREE.Vector4[] }
  readonly uLocalFogNoiseLampSlot: { value: THREE.Vector4[] }
  readonly uLocalFogDriftRange: { value: THREE.Vector4[] }
  readonly uLocalFogLampCos: { value: THREE.Vector4[] }
  readonly uLocalFogLampPosition: { value: THREE.Vector3[] }
  readonly uLocalFogLampDirection: { value: THREE.Vector3[] }
  readonly uLocalFogScreenHeight: { value: number }
  readonly uLocalFogPixelRatio: { value: number }
  readonly uLocalFogTime: { value: number }
  /**
   * R10 wiring: seeded-particle shared scalars (2 uniform vectors per
   * `seededParticlesShaderBudget`, folded in here): params =
   * (active, integer levels [2,32], orderedStrength [0,1],
   * maxLiveParticles [0,1024]); frame = (explicit timeSeconds,
   * logical screenHeight, pixelRatio, 0). Declarations only in the
   * surface shader — no surface particle branch ever reads them in
   * `main`; the separate particle material in `sceneObjects.ts` is
   * the consumer (CPU `alphaOrdered` single ownership).
   */
  readonly uSeededParticlesParams: { value: THREE.Vector4 }
  readonly uSeededParticlesFrame: { value: THREE.Vector4 }
  /**
   * R09 shared contact/AO uniforms. Inactive (0) by default and
   * whenever no plan is resolved (or the tier is unavailable) —
   * every factor then stays exactly 1.0 and the legacy/R05 output is
   * byte-identical. Packing: paramsA = (radiusMeters,
   * contactRadiusMeters, horizonBias, contactSoftness); paramsB =
   * (aoStrength, ambientStrength, edgeTolerance, edgeSlope) — see
   * `contactAOParamsUniformA/B`. The screen factor field is a
   * host-bound half-res `NearestFilter` texture (CPU field per
   * frame by default; 3.26 adds the opt-in half-res GPU depth/normal
   * walk — `uContactAOGpuActive` 0 = CPU field texture, 1 =
   * compile-able `contactAOScreenAO`, never both (no double
   * darkening)): `uContactAOFieldSize` is its texel size,
   * `uContactAOViewportSize` the device-pixel
   * viewport the shader divides `gl_FragCoord` by. Per-slot contact
   * factors are host-computed aggregates (typed locals, legacy
   * points, one directional scalar); per-material enable/weights are
   * material-local uniforms (defaults 1/1/1), mirroring R05.
   */
  readonly uContactAOActive: { value: number }
  readonly uContactAOParamsA: { value: THREE.Vector4 }
  readonly uContactAOParamsB: { value: THREE.Vector4 }
  readonly uContactAOScreenEnabled: { value: number }
  readonly uContactAOBakedEnabled: { value: number }
  readonly uContactAOFieldTex: { value: THREE.Texture | null }
  readonly uContactAOFieldSize: { value: THREE.Vector2 }
  readonly uContactAOViewportSize: { value: THREE.Vector2 }
  readonly uContactAOGpuActive: { value: number }
  readonly uContactAODepthTex: { value: THREE.Texture | null }
  readonly uContactAONormalTex: { value: THREE.Texture | null }
  /** Half-res target size (top-left bufferSize for `contactAOScreenAO`). */
  readonly uContactAOGpuSize: { value: THREE.Vector2 }
  /** Half-res texel size `(1/width, 1/height)`. */
  readonly uContactAOGpuTexelSize: { value: THREE.Vector2 }
  /** `(principalPointX, principalPointY, focalPixelsY, orthoPixelsPerMeter)`. */
  readonly uContactAOGpuCameraA: { value: THREE.Vector4 }
  /** `(orthographic, nearMeters, farMeters, 0)`. */
  readonly uContactAOGpuCameraB: { value: THREE.Vector4 }
  readonly uContactAOBakedFactor: { value: number }
  readonly uContactAOContactFactors: { value: number[] }
  readonly uContactAOPointContactFactors: { value: number[] }
  readonly uContactAODirectionalContact: { value: number }
  setEnabled(enabled: boolean): void
  /** Toggle the 7t3.2 continuous-light comparison override (uniform only). */
  setContinuousEnabled(enabled: boolean): void
  setRig(rig: ResolvedLightingRig): void
  /** Push one resolved frame (D03) into the shared uniforms; no allocation of materials. */
  setGrainFrame(frame: GrainFrame): void
  /** R05: set/clear the cinematic tone record (uniforms only, shared). */
  setCinematicTone(record: CinematicToneRecord | ResolvedCinematicTone | null): void
  /** R05: logical screen height for top-left screen cells; sanitized. */
  setCinematicScreenHeight(logicalHeight: number): void
  /** R05: device/logical pixel ratio for screen cells; sanitized, default 1. */
  setCinematicPixelRatio(pixelRatio: number): void
  /** R08: set/clear the shadow plan (rig-less host/preview path; scalar writes only). */
  setSpotShadowPlan(plan: ResolvedSpotShadowPlan | null): void
  /**
   * R08: bind/clear the rendered depth texture. The host renders depth
   * whenever the plan cache key changes (see `spotShadowCacheKey`),
   * uploads it, then binds it here; with no texture the plan samples
   * fully lit (graceful fallback) instead of reading a stale map.
   */
  setSpotShadowTexture(texture: THREE.Texture | null): void
  /** R06: set/clear the ordered-fog record (uniforms only, shared). */
  setOrderedFog(record: OrderedFogRecord | ResolvedOrderedFog | null): void
  /** R06: logical screen height for top-left screen cells; sanitized. */
  setOrderedFogScreenHeight(logicalHeight: number): void
  /** R06: device/logical pixel ratio for screen cells; sanitized, default 1. */
  setOrderedFogPixelRatio(pixelRatio: number): void
  /** R06: explicit timeline time in seconds for fog drift; sanitized. */
  setOrderedFogTime(timeSeconds: number): void
  /**
   * R07: set/clear the local fog plan (uniforms only, shared). Accepts
   * an authored config (resolved against `lamps`, or the rig's last
   * typed locals) or a pre-resolved plan. Scalar/array writes only;
   * host frame state (height/ratio/time) survives the call.
   */
  setLocalFog(
    record: LocalFogVolumesConfig | ResolvedLocalFogPlan | null,
    lamps?: readonly ResolvedTypedLocalLight[],
  ): void
  /** R07: logical screen height for top-left screen cells; sanitized. */
  setLocalFogScreenHeight(logicalHeight: number): void
  /** R07: device/logical pixel ratio for screen cells; sanitized, default 1. */
  setLocalFogPixelRatio(pixelRatio: number): void
  /** R07: explicit timeline time in seconds for noise drift; sanitized. */
  setLocalFogTime(timeSeconds: number): void
  /**
   * R10 wiring: set/clear the seeded-particle plan scalars (uniforms
   * only, shared; 2 uniform vectors — see `seededParticlesShaderBudget`).
   * Accepts an authored config (resolved) or a pre-resolved plan;
   * null/disabled always means inactive. Particles themselves are a
   * separate instanced material in `sceneObjects.ts` — this surface
   * shader never gains a particle branch; these uniforms only mirror
   * the plan's ordered levels/strength and frame state for inspection
   * and the separate material's shared-state setters pattern.
   */
  setSeededParticles(
    record: SeededParticlesConfig | ResolvedSeededParticlePlan | null,
  ): void
  /** R10: logical screen height for seeded-particle cells; sanitized. */
  setSeededParticlesScreenHeight(logicalHeight: number): void
  /** R10: device/logical pixel ratio for seeded-particle cells; sanitized, default 1. */
  setSeededParticlesPixelRatio(pixelRatio: number): void
  /** R10: explicit timeline time in seconds for seeded particles; sanitized. */
  setSeededParticlesTime(timeSeconds: number): void
  /**
   * R09: set/clear the contact/AO plan (uniforms only, shared).
   * Accepts an authored record (resolved against
   * `capabilities`, default capable tier) or a pre-resolved plan;
   * null/disabled/unavailable always means inactive (every factor
   * exactly 1). The field texture and per-slot factors are host
   * frame state and survive the call.
   */
  setContactAO(
    record: ContactAORecord | ResolvedContactAOPlan | null,
    capabilities?: ContactAOCapabilities,
  ): void
  /**
   * R09: bind/clear the half-res CPU screen-AO factor field texture
   * (`.r` = strength-applied factor, `NearestFilter` — bilinear
   * upsampling across depth cliffs is forbidden, see evidence
   * 3.9/3.25). Null clears to screen factor exactly 1.
   */
  setContactAOFieldTexture(
    texture: THREE.Texture | null,
    width?: number,
    height?: number,
  ): void
  /**
   * 3.26: bind or clear the opt-in half-res GPU depth/normal target pair
   * for the compile-able `contactAOScreenAO` walk (`NearestFilter` only).
   * `null` (or either texture missing) sets `uContactAOGpuActive = 0`,
   * restoring the CPU field path / named fallback. Camera numbers use
   * the target's top-left pixel convention (same as the CPU grid).
   */
  setContactAOGpuTextures(buffers: {
    readonly depthTexture: THREE.Texture | null
    readonly normalTexture: THREE.Texture | null
    readonly width: number
    readonly height: number
    readonly principalPointX?: number
    readonly principalPointY?: number
    readonly focalPixelsY?: number
    readonly orthoPixelsPerMeter?: number
    readonly orthographic?: boolean
    readonly nearMeters?: number
    readonly farMeters?: number
  } | null): void
  /**
   * R09: device-pixel viewport size the field is sampled against
   * (`gl_FragCoord` divisor); sanitized, 0 = no field sampling.
   */
  setContactAOViewportSize(width: number, height: number): void
  /**
   * R09: host-computed per-frame contact factors — typed-local slots,
   * legacy point slots, directional scalar (each clamped [0, 1];
   * absent entries read as 1 = unaffected). Defaults all 1.
   */
  setContactAOContactFactors(factors: {
    readonly typed?: readonly number[]
    readonly points?: readonly number[]
    readonly directional?: number
  }): void
  /** Live R08 shadow-owner light id, or null when nothing casts. */
  spotShadowLightId(): string | null
  /** Live point-light ids in slot order (M09 reconciliation). */
  pointLightIds(): string[]
  /** Live typed local-light ids in slot order (R03). */
  typedLightIds(): string[]
  /** Live typed directional ids in slot order (R03). */
  typedDirectionalLightIds(): string[]
}

/** 1x1 fallback samplers so the opt-in GPU target branch is never incomplete. */
const CONTACT_AO_FALLBACK_DEPTH_TEXTURE = (() => {
  const tex = new THREE.DataTexture(
    new Float32Array([CONTACT_AO_EMPTY_DEPTH, CONTACT_AO_EMPTY_DEPTH, CONTACT_AO_EMPTY_DEPTH, CONTACT_AO_EMPTY_DEPTH]),
    1,
    1,
    THREE.RGBAFormat,
    THREE.FloatType,
  )
  tex.minFilter = THREE.NearestFilter
  tex.magFilter = THREE.NearestFilter
  tex.needsUpdate = true
  return tex
})()

const CONTACT_AO_FALLBACK_NORMAL_TEXTURE = (() => {
  // Encoded view-forward facing normal (0, 0, -1) -> (0.5, 0.5, 0).
  const tex = new THREE.DataTexture(
    new Uint8Array([128, 128, 0, 255]),
    1,
    1,
    THREE.RGBAFormat,
  )
  tex.minFilter = THREE.NearestFilter
  tex.magFilter = THREE.NearestFilter
  tex.needsUpdate = true
  return tex
})()

export function createDitheredLightingState(
  enabled = true,
): DitheredLightingState {
  const legacy = resolveLightingRig(undefined)
  // Fixed bounded point-light slots (M09). Slot ids live here so setRig
  // reconciles by id: survivors keep their slot, new ids take the lowest
  // free slot, removed ids have their slot zeroed (disposed).
  const pointSlotIds: Array<string | null> = Array.from(
    { length: MAX_POINT_LIGHTS },
    () => null,
  )
  const uPointColors = Array.from(
    { length: MAX_POINT_LIGHTS },
    () => new THREE.Color(0, 0, 0),
  )
  const uPointPositions = Array.from(
    { length: MAX_POINT_LIGHTS },
    () => new THREE.Vector3(),
  )
  const uPointParams = Array.from(
    { length: MAX_POINT_LIGHTS },
    () => new THREE.Vector2(),
  )
  // R03 typed slots: fixed arrays allocated once (like M09 points);
  // setRig rewrites them in place, zeroing unused slots.
  const typedSlotIds: Array<string | null> = Array.from(
    { length: MAX_LOCAL_LIGHT_SLOTS },
    () => null,
  )
  const uTypedColors = Array.from(
    { length: MAX_LOCAL_LIGHT_SLOTS },
    () => new THREE.Color(0, 0, 0),
  )
  const uTypedPositions = Array.from(
    { length: MAX_LOCAL_LIGHT_SLOTS },
    () => new THREE.Vector3(),
  )
  const uTypedDirections = Array.from(
    { length: MAX_LOCAL_LIGHT_SLOTS },
    () => new THREE.Vector3(0, 0, -1),
  )
  const uTypedRights = Array.from(
    { length: MAX_LOCAL_LIGHT_SLOTS },
    () => new THREE.Vector3(),
  )
  const uTypedUps = Array.from(
    { length: MAX_LOCAL_LIGHT_SLOTS },
    () => new THREE.Vector3(),
  )
  const uTypedParams = Array.from(
    { length: MAX_LOCAL_LIGHT_SLOTS },
    () => new THREE.Vector4(),
  )
  const uTypedMeta = Array.from(
    { length: MAX_LOCAL_LIGHT_SLOTS },
    () => new THREE.Vector4(),
  )
  const typedDirSlotIds: Array<string | null> = Array.from(
    { length: MAX_TYPED_DIRECTIONAL_SLOTS },
    () => null,
  )
  const uTypedDirColors = Array.from(
    { length: MAX_TYPED_DIRECTIONAL_SLOTS },
    () => new THREE.Color(0, 0, 0),
  )
  const uTypedDirDirections = Array.from(
    { length: MAX_TYPED_DIRECTIONAL_SLOTS },
    () => new THREE.Vector3(0, 0, -1),
  )
  const uTypedDirParams = Array.from(
    { length: MAX_TYPED_DIRECTIONAL_SLOTS },
    () => new THREE.Vector2(),
  )
  // R05 shared cinematic-tone uniforms: allocated once, rewritten in
  // place by setRig/setCinematicTone. Defaults are inactive with the
  // documented default record values, so creating materials before
  // any cinematic rig exists is exactly the legacy program.
  const uCinematicActive = { value: 0 }
  const uCinematicBlackPoint = { value: DEFAULT_CINEMATIC_TONE.blackPoint }
  const uCinematicShadowFloor = { value: DEFAULT_CINEMATIC_TONE.shadowFloor }
  const uCinematicExposure = { value: DEFAULT_CINEMATIC_TONE.exposure }
  const uCinematicShoulder = { value: DEFAULT_CINEMATIC_TONE.shoulder }
  const uCinematicBands = { value: DEFAULT_CINEMATIC_TONE.bands }
  const uCinematicStrength = { value: DEFAULT_CINEMATIC_TONE.strength }
  const uCinematicCellPx = { value: DEFAULT_CINEMATIC_TONE.cellPx }
  const uCinematicRestCellSize = { value: DEFAULT_CINEMATIC_TONE.restCellSize }
  const uCinematicAnchor = { value: 0 }
  const uCinematicLocalCoupling = { value: 0 }
  const uCinematicScreenHeight = { value: 0 }
  const uCinematicPixelRatio = { value: 1 }
  const writeCinematicUniforms = (tone: ResolvedCinematicTone | null): void => {
    const resolved = tone ?? DEFAULT_CINEMATIC_TONE
    uCinematicActive.value = tone === null ? 0 : 1
    uCinematicBlackPoint.value = resolved.blackPoint
    uCinematicShadowFloor.value = resolved.shadowFloor
    uCinematicExposure.value = resolved.exposure
    uCinematicShoulder.value = resolved.shoulder
    uCinematicBands.value = resolved.bands
    uCinematicStrength.value = resolved.strength
    uCinematicCellPx.value = resolved.cellPx
    uCinematicRestCellSize.value = resolved.restCellSize
    uCinematicAnchor.value = resolved.anchor === 'screen' ? 1 : 0
    uCinematicLocalCoupling.value = resolved.localCoupling === 'legacy' ? 1 : 0
  }
  // R08 shared spot-shadow uniforms: allocated once, rewritten in place
  // by setRig/setSpotShadowPlan. Defaults are inactive (slot -1, no
  // texture) with the documented default bias/softness values.
  const uSpotShadowMap: { value: THREE.Texture | null } = { value: null }
  const uSpotShadowActive = { value: 0 }
  const uSpotShadowSlot = { value: -1 }
  const uSpotShadowStrength = { value: 1 }
  const uSpotShadowParams = {
    value: new THREE.Vector4(SPOT_SHADOW_DEFAULT_NEAR_METERS, 1, 0, 1 / 512),
  }
  const uSpotShadowBias = {
    value: new THREE.Vector4(
      SPOT_SHADOW_DEFAULT_BIAS_SCALE,
      SPOT_SHADOW_DEFAULT_NORMAL_BIAS_SCALE,
      SPOT_SHADOW_DEFAULT_BASE_BIAS_METERS,
      SPOT_SHADOW_DEFAULT_SOFTNESS * SPOT_SHADOW_MAX_RADIUS_TEXELS,
    ),
  }
  let spotShadowTextureBound = false
  let liveSpotShadowPlan: ResolvedSpotShadowPlan | null = null
  const writeSpotShadowUniforms = (plan: ResolvedSpotShadowPlan | null): void => {
    liveSpotShadowPlan = plan
    uSpotShadowActive.value = plan !== null && spotShadowTextureBound ? 1 : 0
    uSpotShadowSlot.value = plan?.slotIndex ?? -1
    uSpotShadowStrength.value = plan?.sampling.strength ?? 1
    if (plan !== null) {
      uSpotShadowParams.value.set(...spotShadowParamsUniform(plan))
      uSpotShadowBias.value.set(...spotShadowBiasUniform(plan))
    }
  }
  // R06 shared ordered-fog uniforms: allocated once, rewritten in
  // place by setRig/setOrderedFog. Defaults are inactive with the
  // documented default record values (inactive pack), so creating
  // materials before any fog rig exists is exactly the legacy
  // program. Screen height 0 = unflipped fallback until a caller
  // pushes a logical height; pixel ratio defaults to 1.
  const uOrderedFogActive = { value: 0 }
  const defaultFogPack = orderedFogUniformPack(null)
  const uOrderedFogTint = { value: new THREE.Color(...defaultFogPack.tint) }
  const uOrderedFogParamsA = { value: new THREE.Vector4(...defaultFogPack.paramsA) }
  const uOrderedFogParamsB = { value: new THREE.Vector4(...defaultFogPack.paramsB) }
  const uOrderedFogParamsC = { value: new THREE.Vector4(...defaultFogPack.paramsC) }
  const uOrderedFogDrift = { value: new THREE.Vector2(...defaultFogPack.drift) }
  const uOrderedFogAnchor = { value: defaultFogPack.anchor }
  const uOrderedFogAlphaPolicy = { value: defaultFogPack.alphaPolicy }
  const uOrderedFogBackground = { value: defaultFogPack.backgroundPolicy }
  const uOrderedFogScreenHeight = { value: 0 }
  const uOrderedFogPixelRatio = { value: 1 }
  const uOrderedFogTime = { value: 0 }
  const writeOrderedFogUniforms = (fog: ResolvedOrderedFog | null): void => {
    const pack = orderedFogUniformPack(fog)
    uOrderedFogActive.value = pack.active
    uOrderedFogTint.value.setRGB(...pack.tint)
    uOrderedFogParamsA.value.set(...pack.paramsA)
    uOrderedFogParamsB.value.set(...pack.paramsB)
    uOrderedFogParamsC.value.set(...pack.paramsC)
    uOrderedFogDrift.value.set(...pack.drift)
    uOrderedFogAnchor.value = pack.anchor
    uOrderedFogAlphaPolicy.value = pack.alphaPolicy
    uOrderedFogBackground.value = pack.backgroundPolicy
  }
  // R07 shared local-fog uniforms: allocated once (fixed 4-volume
  // arrays), rewritten in place by setRig/setLocalFog. Defaults are
  // inactive with the documented default pack, so creating materials
  // before any local-fog rig exists is exactly the legacy program.
  // Screen height 0 = unflipped fallback; pixel ratio defaults to 1;
  // time 0 = undrifted noise (explicit timeline seconds only).
  const uLocalFogActive = { value: 0 }
  const uLocalFogCount = { value: 0 }
  const uLocalFogParamsA = {
    value: new THREE.Vector4(8, 0, 4, 0.9),
  }
  const uLocalFogCenterDensity = Array.from(
    { length: MAX_LOCAL_FOG_VOLUMES },
    () => new THREE.Vector4(0, 0, 0, 0),
  )
  const uLocalFogAxisSoftness = Array.from(
    { length: MAX_LOCAL_FOG_VOLUMES },
    () => new THREE.Vector4(0, 0, 0, 0),
  )
  const uLocalFogShape = Array.from(
    { length: MAX_LOCAL_FOG_VOLUMES },
    () => new THREE.Vector4(0, 0, 0, 0),
  )
  const uLocalFogQuat = Array.from(
    { length: MAX_LOCAL_FOG_VOLUMES },
    () => new THREE.Vector4(0, 0, 0, 1),
  )
  const uLocalFogTintKind = Array.from(
    { length: MAX_LOCAL_FOG_VOLUMES },
    () => new THREE.Vector4(0, 0, 0, 0),
  )
  const uLocalFogNoiseLampSlot = Array.from(
    { length: MAX_LOCAL_FOG_VOLUMES },
    () => new THREE.Vector4(1.5, 0.35, 0, -1),
  )
  const uLocalFogDriftRange = Array.from(
    { length: MAX_LOCAL_FOG_VOLUMES },
    () => new THREE.Vector4(0, 0, 0, 0),
  )
  const uLocalFogLampCos = Array.from(
    { length: MAX_LOCAL_FOG_VOLUMES },
    () => new THREE.Vector4(1, 1, 0, 0),
  )
  const uLocalFogLampPosition = Array.from(
    { length: MAX_LOCAL_FOG_VOLUMES },
    () => new THREE.Vector3(0, 0, 0),
  )
  const uLocalFogLampDirection = Array.from(
    { length: MAX_LOCAL_FOG_VOLUMES },
    () => new THREE.Vector3(0, 0, -1),
  )
  const uLocalFogScreenHeight = { value: 0 }
  const uLocalFogPixelRatio = { value: 1 }
  const uLocalFogTime = { value: 0 }
  // R10 wiring: seeded-particle shared scalars (exactly the 2 uniform
  // vectors `seededParticlesShaderBudget()` declares, folded into this
  // host's uniform set). Defaults inactive with library defaults, so
  // materials created before any particle rig exist are unchanged.
  const uSeededParticlesParams = {
    value: new THREE.Vector4(
      0,
      SEEDED_PARTICLE_LEVELS_DEFAULT,
      SEEDED_PARTICLE_ORDERED_STRENGTH_DEFAULT,
      MAX_LIVE_SEEDED_PARTICLES,
    ),
  }
  const uSeededParticlesFrame = { value: new THREE.Vector4(0, 0, 1, 0) }
  const writeSeededParticlesUniforms = (
    plan: ResolvedSeededParticlePlan | null,
  ): void => {
    // Hand-built plan clamp passthrough (R10 wiring minor): clamp
    // levels to integer [2, 32], strength to [0, 1] and the live
    // budget to integer [0, 1024] so a hand-built plan reaching this
    // writer via `setSeededParticles` can never diverge from the CPU
    // evaluator clamps. Non-finite reads as library defaults.
    const levels = Number.isFinite(plan?.levels)
      ? Math.min(
          SEEDED_PARTICLE_LEVELS_MAX,
          Math.max(SEEDED_PARTICLE_LEVELS_MIN, Math.round(plan!.levels)),
        )
      : SEEDED_PARTICLE_LEVELS_DEFAULT
    const strength = Number.isFinite(plan?.orderedStrength)
      ? Math.min(1, Math.max(0, plan!.orderedStrength))
      : SEEDED_PARTICLE_ORDERED_STRENGTH_DEFAULT
    const maxLive = Number.isFinite(plan?.maxLiveParticles)
      ? Math.min(
          MAX_LIVE_SEEDED_PARTICLES,
          Math.max(0, Math.round(plan!.maxLiveParticles)),
        )
      : MAX_LIVE_SEEDED_PARTICLES
    uSeededParticlesParams.value.set(
      plan === null ? 0 : 1,
      levels,
      strength,
      maxLive,
    )
  }
  // R09 shared contact/AO uniforms: allocated once (fixed slot
  // arrays), rewritten in place by setRig/setContactAO. Defaults are
  // inactive with the documented default pack and every factor
  // exactly 1, so materials created before any contact-AO rig exist
  // are unchanged. The field texture/viewport size and per-slot
  // factors are host frame state (like the R08 depth texture) and
  // survive plan writes; a new plan must rebind them per frame.
  const uContactAOActive = { value: 0 }
  const uContactAOParamsA = {
    value: new THREE.Vector4(...contactAOParamsUniformA(DEFAULT_CONTACT_AO)),
  }
  const uContactAOParamsB = {
    value: new THREE.Vector4(...contactAOParamsUniformB(DEFAULT_CONTACT_AO)),
  }
  const uContactAOScreenEnabled = { value: 0 }
  const uContactAOBakedEnabled = { value: 0 }
  const uContactAOFieldTex: { value: THREE.Texture | null } = { value: null }
  const uContactAOFieldSize = { value: new THREE.Vector2(0, 0) }
  const uContactAOViewportSize = { value: new THREE.Vector2(0, 0) }
  // 3.26: half-res GPU depth/normal walk defaults inactive (CPU field path).
  const uContactAOGpuActive = { value: 0 }
  const uContactAODepthTex: { value: THREE.Texture | null } = {
    value: CONTACT_AO_FALLBACK_DEPTH_TEXTURE,
  }
  const uContactAONormalTex: { value: THREE.Texture | null } = {
    value: CONTACT_AO_FALLBACK_NORMAL_TEXTURE,
  }
  const uContactAOGpuSize = { value: new THREE.Vector2(0, 0) }
  const uContactAOGpuTexelSize = { value: new THREE.Vector2(0, 0) }
  const uContactAOGpuCameraA = { value: new THREE.Vector4(0, 0, 1, 1) }
  const uContactAOGpuCameraB = { value: new THREE.Vector4(0, 0.1, 100, 0) }
  const uContactAOBakedFactor = { value: 1 }
  const uContactAOContactFactors: number[] = Array.from(
    { length: MAX_LOCAL_LIGHT_SLOTS },
    () => 1,
  )
  const uContactAOPointContactFactors: number[] = Array.from(
    { length: MAX_POINT_LIGHTS },
    () => 1,
  )
  const uContactAODirectionalContact = { value: 1 }
  const writeContactAOUniforms = (plan: ResolvedContactAOPlan | null): void => {
    const active = plan !== null && plan.tier !== 'contact-ao-unavailable'
    uContactAOActive.value = active ? 1 : 0
    // F1 shader flags: screen sampling only on screen tiers; the
    // baked alias only when the resolved record enables it (the
    // per-vertex baked attribute itself is host plumbing deferred
    // with the GPU target — the scalar baked factor defaults to 1).
    uContactAOScreenEnabled.value =
      active && (plan!.tier === 'contact-ao-full' || plan!.tier === 'contact-ao-half-res')
        ? 1
        : 0
    uContactAOBakedEnabled.value =
      active && plan!.resolved.bakeEnabled ? 1 : 0
    if (plan !== null) {
      uContactAOParamsA.value.set(...contactAOParamsUniformA(plan.resolved))
      uContactAOParamsB.value.set(...contactAOParamsUniformB(plan.resolved))
    }
  }
  // Typed slot index by light id from the last rig/setter lamps, for
  // the GLSL shadow gate (slot compare only; positions ride snapshots).
  let localFogLampSlotById: ReadonlyMap<string, number> = new Map()
  let localFogLamps: readonly ResolvedTypedLocalLight[] = []
  const writeLocalFogUniforms = (plan: ResolvedLocalFogPlan | null): void => {
    const pack: LocalFogUniformPack = localFogUniformPack(plan, {
      lampSlotByLightId: localFogLampSlotById,
    })
    uLocalFogActive.value = pack.active
    uLocalFogCount.value = pack.count
    // Hand-built plan clamp passthrough (R07 wiring review minor):
    // resolved plans already clamp in `resolveLocalFogPlan`, but a
    // hand-built `ResolvedLocalFogPlan` reaches this writer verbatim
    // via `setRig` / the `setLocalFog` resolved-plan passthrough.
    // Clamp the packed controls here so the shader can never diverge
    // from the CPU clamps: marched samples ≤ the 8-step GLSL loop
    // cap (integer), levels integer [2, 32] (the
    // `orderedFogMixedCoverage` clamp the CPU path applies), and
    // ordered strength [0, 1]. Non-finite values read as the library
    // defaults, matching resolve-time fallbacks. Note the shader aim
    // is snapshot-packed: lamp position/direction/range/cos packed
    // below are the resolve-time snapshot, so animated aim/shafts
    // follow only when the rig is re-resolved and re-pushed per
    // frame (`DocumentScene.sync`/`applyPose` do this); the CPU
    // evaluator instead reads the live lamp context slot.
    const clampedSamples = Number.isFinite(pack.paramsA[0]!)
      ? Math.min(
          LOCAL_FOG_MAX_SAMPLES_PER_RAY,
          Math.max(0, Math.round(pack.paramsA[0]!)),
        )
      : LOCAL_FOG_MAX_SAMPLES_PER_RAY
    const clampedLevels = Number.isFinite(pack.paramsA[2]!)
      ? Math.min(
          LOCAL_FOG_LEVELS_MAX,
          Math.max(LOCAL_FOG_LEVELS_MIN, Math.round(pack.paramsA[2]!)),
        )
      : LOCAL_FOG_LEVELS_DEFAULT
    const clampedStrength = Number.isFinite(pack.paramsA[3]!)
      ? Math.min(1, Math.max(0, pack.paramsA[3]!))
      : LOCAL_FOG_ORDERED_STRENGTH_DEFAULT
    uLocalFogParamsA.value.set(
      clampedSamples,
      pack.paramsA[1]!,
      clampedLevels,
      clampedStrength,
    )
    for (let i = 0; i < MAX_LOCAL_FOG_VOLUMES; i++) {
      uLocalFogCenterDensity[i]!.set(...pack.centerDensity[i]!)
      uLocalFogAxisSoftness[i]!.set(...pack.axisSoftness[i]!)
      uLocalFogShape[i]!.set(...pack.shape[i]!)
      uLocalFogQuat[i]!.set(...pack.quat[i]!)
      uLocalFogTintKind[i]!.set(...pack.tintKind[i]!)
      uLocalFogNoiseLampSlot[i]!.set(...pack.noiseLampSlot[i]!)
      uLocalFogDriftRange[i]!.set(...pack.driftRange[i]!)
      uLocalFogLampCos[i]!.set(...pack.lampCos[i]!)
      uLocalFogLampPosition[i]!.set(...pack.lampPosition[i]!)
      uLocalFogLampDirection[i]!.set(...pack.lampDirection[i]!)
    }
  }
  const state: DitheredLightingState = {
    uDitherEnabled: { value: enabled ? 1 : 0 },
    uContinuousLighting: { value: 0 },
    uLightDirection: { value: new THREE.Vector3(...legacy.lightDirection) },
    uDirectionSpaceCamera: { value: 0 },
    uAmbientColor: { value: new THREE.Color(...legacy.ambientColor) },
    uAmbientIntensity: { value: legacy.ambientIntensity },
    uDirectionalColor: { value: new THREE.Color(...legacy.directionalColor) },
    uDirectionalIntensity: { value: legacy.directionalIntensity },
    uAmbientFloor: { value: legacy.ambientFloor },
    uPointColors: { value: uPointColors },
    uPointPositions: { value: uPointPositions },
    uPointParams: { value: uPointParams },
    uTypedColors: { value: uTypedColors },
    uTypedPositions: { value: uTypedPositions },
    uTypedDirections: { value: uTypedDirections },
    uTypedRights: { value: uTypedRights },
    uTypedUps: { value: uTypedUps },
    uTypedParams: { value: uTypedParams },
    uTypedMeta: { value: uTypedMeta },
    uTypedDirColors: { value: uTypedDirColors },
    uTypedDirDirections: { value: uTypedDirDirections },
    uTypedDirParams: { value: uTypedDirParams },
    uGrainProfileActive: { value: 0 },
    uGrainBands: { value: DITHER_BAND_COUNT },
    uGrainStrength: { value: 1 },
    uGrainCellPx: { value: GRAIN_CELL_PX_DEFAULT },
    uGrainProjectionScale: { value: INVALID_GRAIN_FRAME.projectionScale },
    uGrainLogicalHeight: { value: INVALID_GRAIN_FRAME.logicalHeight },
    uGrainOrthographic: { value: 0 },
    uGrainFrameValid: { value: 0 },
    uCinematicActive,
    uCinematicBlackPoint,
    uCinematicShadowFloor,
    uCinematicExposure,
    uCinematicShoulder,
    uCinematicBands,
    uCinematicStrength,
    uCinematicCellPx,
    uCinematicRestCellSize,
    uCinematicAnchor,
    uCinematicLocalCoupling,
    uCinematicScreenHeight,
    uCinematicPixelRatio,
    uSpotShadowMap,
    uSpotShadowActive,
    uSpotShadowSlot,
    uSpotShadowStrength,
    uSpotShadowParams,
    uSpotShadowBias,
    uOrderedFogActive,
    uOrderedFogTint,
    uOrderedFogParamsA,
    uOrderedFogParamsB,
    uOrderedFogParamsC,
    uOrderedFogDrift,
    uOrderedFogAnchor,
    uOrderedFogAlphaPolicy,
    uOrderedFogBackground,
    uOrderedFogScreenHeight,
    uOrderedFogPixelRatio,
    uOrderedFogTime,
    uLocalFogActive,
    uLocalFogCount,
    uLocalFogParamsA,
    uLocalFogCenterDensity: { value: uLocalFogCenterDensity },
    uLocalFogAxisSoftness: { value: uLocalFogAxisSoftness },
    uLocalFogShape: { value: uLocalFogShape },
    uLocalFogQuat: { value: uLocalFogQuat },
    uLocalFogTintKind: { value: uLocalFogTintKind },
    uLocalFogNoiseLampSlot: { value: uLocalFogNoiseLampSlot },
    uLocalFogDriftRange: { value: uLocalFogDriftRange },
    uLocalFogLampCos: { value: uLocalFogLampCos },
    uLocalFogLampPosition: { value: uLocalFogLampPosition },
    uLocalFogLampDirection: { value: uLocalFogLampDirection },
    uLocalFogScreenHeight,
    uLocalFogPixelRatio,
    uLocalFogTime,
    uSeededParticlesParams,
    uSeededParticlesFrame,
    uContactAOActive,
    uContactAOParamsA,
    uContactAOParamsB,
    uContactAOScreenEnabled,
    uContactAOBakedEnabled,
    uContactAOFieldTex,
    uContactAOFieldSize,
    uContactAOViewportSize,
    uContactAOGpuActive,
    uContactAODepthTex,
    uContactAONormalTex,
    uContactAOGpuSize,
    uContactAOGpuTexelSize,
    uContactAOGpuCameraA,
    uContactAOGpuCameraB,
    uContactAOBakedFactor,
    uContactAOContactFactors: { value: uContactAOContactFactors },
    uContactAOPointContactFactors: { value: uContactAOPointContactFactors },
    uContactAODirectionalContact,
    setEnabled(next: boolean): void {
      this.uDitherEnabled.value = next ? 1 : 0
    },
    setContinuousEnabled(next: boolean): void {
      this.uContinuousLighting.value = next ? 1 : 0
    },
    setRig(rig: ResolvedLightingRig): void {
      this.uAmbientColor.value.setRGB(...rig.ambientColor)
      this.uAmbientIntensity.value = rig.ambientIntensity
      this.uDirectionalColor.value.setRGB(...rig.directionalColor)
      this.uDirectionalIntensity.value = rig.directionalIntensity
      const direction = new THREE.Vector3(...rig.lightDirection)
      if (direction.lengthSq() > 0) {
        this.uLightDirection.value.copy(direction.normalize())
      }
      // L05: basis rides the rig — committed syncs and P03 previews
      // alike. Rigs resolved before this field existed read as world.
      this.uDirectionSpaceCamera.value =
        rig.directionSpace === 'camera' ? 1 : 0
      this.uAmbientFloor.value = rig.ambientFloor
      // D02: shared grain profile uniforms ride the rig (committed syncs
      // and P03 previews alike); absent grain deactivates the profile path
      // and restores the legacy branch exactly.
      const grain = rig.grain ?? null
      this.uGrainProfileActive.value = grain === null ? 0 : 1
      this.uGrainBands.value =
        grain === null ? DITHER_BAND_COUNT : grainBandCount(grain.bands)
      this.uGrainStrength.value =
        grain === null ? 1 : grainStrengthValue(grain.strength)
      this.uGrainCellPx.value =
        grain === null ? GRAIN_CELL_PX_DEFAULT : grainCellPxValue(grain.cellPx)
      // R05: cinematic uniforms ride the rig (committed syncs and P03
      // previews alike); a rig without a record deactivates the branch
      // and restores the legacy final colour exactly.
      writeCinematicUniforms(rig.cinematicTone ?? null)
      // R08: shadow plan rides the rig the same way. Depth texture
      // binding is host state (re-rendered on cache-key change), so a
      // new plan with no texture bound stays inactive = lit fallback.
      writeSpotShadowUniforms(rig.spotShadow ?? null)
      // R06: fog uniforms ride the rig the same way; a rig without a
      // record deactivates the branch and restores the legacy final
      // colour/alpha exactly. Host frame state (screen height, pixel
      // ratio, timeline time) is not rig state and survives setRig.
      writeOrderedFogUniforms(rig.orderedFog ?? null)
      // R07: local-fog uniforms ride the rig the same way; a rig
      // without a plan deactivates the branch and restores the
      // legacy/R06 final colour/alpha exactly. Lamp slot indices for
      // the GLSL shadow gate come from this rig's typed locals (slot
      // order); host frame state (height, ratio, time) survives setRig.
      localFogLamps = rig.typedLights ?? []
      localFogLampSlotById = new Map(
        localFogLamps.map((light, index) => [light.id, index] as const),
      )
      writeLocalFogUniforms(rig.localFog ?? null)
      // R09: contact/AO uniforms ride the rig the same way; a rig
      // without a plan deactivates every factor to exactly 1. Field
      // texture / viewport size / per-slot factors are host frame
      // state (rebound per sampled frame) and are NOT cleared here.
      writeContactAOUniforms(rig.contactAO ?? null)
      // M09 reconcile by id.
      const incoming = rig.pointLights.slice(0, MAX_POINT_LIGHTS)
      const incomingIds = new Set(incoming.map((light) => light.id))
      for (let slot = 0; slot < MAX_POINT_LIGHTS; slot++) {
        const id = pointSlotIds[slot]
        if (id !== null && !incomingIds.has(id)) {
          pointSlotIds[slot] = null
          uPointColors[slot].setRGB(0, 0, 0)
          uPointPositions[slot].set(0, 0, 0)
          uPointParams[slot].set(0, 0)
        }
      }
      for (const light of incoming) {
        let slot = pointSlotIds.indexOf(light.id)
        if (slot < 0) {
          slot = pointSlotIds.indexOf(null)
          if (slot < 0) break
          pointSlotIds[slot] = light.id
        }
        uPointColors[slot].setRGB(...light.color)
        uPointPositions[slot].set(...light.position)
        uPointParams[slot].set(light.intensity, light.range)
      }
      // R03 typed slots: written positionally from the resolved rig
      // (authored order, already budget-checked by the resolver);
      // rigs without typed fields (pre-R03 literals) zero every slot,
      // restoring the exact legacy shader behaviour.
      const typedLocals = (rig.typedLights ?? []).slice(0, MAX_LOCAL_LIGHT_SLOTS)
      for (let slot = 0; slot < MAX_LOCAL_LIGHT_SLOTS; slot++) {
        const light = typedLocals[slot]
        if (light === undefined) {
          typedSlotIds[slot] = null
          uTypedColors[slot]!.setRGB(0, 0, 0)
          uTypedPositions[slot]!.set(0, 0, 0)
          uTypedParams[slot]!.set(0, 0, 0, 0)
          uTypedMeta[slot]!.set(TYPED_LIGHT_SHADER_KIND.off, 0, 0, 0)
          continue
        }
        typedSlotIds[slot] = light.id
        uTypedColors[slot]!.setRGB(...light.color)
        uTypedPositions[slot]!.set(...light.position)
        uTypedDirections[slot]!.set(...light.direction)
        uTypedRights[slot]!.set(...light.right)
        uTypedUps[slot]!.set(...light.up)
        const kindCode =
          light.kind === 'point'
            ? TYPED_LIGHT_SHADER_KIND.point
            : light.kind === 'spot'
              ? TYPED_LIGHT_SHADER_KIND.spot
              : TYPED_LIGHT_SHADER_KIND.rectangular
        const ab =
          light.kind === 'spot'
            ? [light.cosInner ?? 1, light.cosOuter ?? 1]
            : light.kind === 'rectangular'
              ? [(light.width ?? 0) / 2, (light.height ?? 0) / 2]
              : [0, 0]
        uTypedParams[slot]!.set(light.intensity, light.range, ab[0]!, ab[1]!)
        uTypedMeta[slot]!.set(
          kindCode,
          light.kind === 'rectangular' && light.rectApproximation !== 'center' ? 1 : 0,
          0,
          0,
        )
      }
      const typedDirs = (rig.typedDirectionals ?? []).slice(
        0,
        MAX_TYPED_DIRECTIONAL_SLOTS,
      )
      for (let slot = 0; slot < MAX_TYPED_DIRECTIONAL_SLOTS; slot++) {
        const light = typedDirs[slot]
        if (light === undefined) {
          typedDirSlotIds[slot] = null
          uTypedDirColors[slot]!.setRGB(0, 0, 0)
          uTypedDirParams[slot]!.set(0, 0)
          continue
        }
        typedDirSlotIds[slot] = light.id
        uTypedDirColors[slot]!.setRGB(...light.color)
        uTypedDirDirections[slot]!.set(...light.direction)
        uTypedDirParams[slot]!.set(light.intensity, 0)
      }
    },
    setGrainFrame(frame: GrainFrame): void {
      // D03: scalar writes into the shared uniforms only — no material or
      // uniform-object allocation, so calling this after every resize,
      // camera switch and zoom step is safe. Malformed frames were already
      // sanitised by `resolveGrainFrame`; re-guard defensively here so the
      // shader never sees a zero/non-finite divisor.
      const p = frame.projectionScale
      const height = frame.logicalHeight
      const valid =
        frame.valid === true &&
        Number.isFinite(p) &&
        p > 0 &&
        Number.isFinite(height) &&
        height >= 1
      this.uGrainProjectionScale.value =
        Number.isFinite(p) && p > 0 ? p : INVALID_GRAIN_FRAME.projectionScale
      this.uGrainLogicalHeight.value =
        Number.isFinite(height) && height >= 1
          ? height
          : INVALID_GRAIN_FRAME.logicalHeight
      this.uGrainOrthographic.value = frame.orthographic === true ? 1 : 0
      this.uGrainFrameValid.value = valid ? 1 : 0
    },
    setCinematicTone(record: CinematicToneRecord | ResolvedCinematicTone | null): void {
      // R05 rig-less setter (previews/inspection): resolves through the
      // same sanitizer as the rig path, so null/disabled always means
      // the inactive legacy branch. Scalar writes only.
      writeCinematicUniforms(resolveCinematicTone(record))
    },
    setCinematicScreenHeight(logicalHeight: number): void {
      this.uCinematicScreenHeight.value =
        Number.isFinite(logicalHeight) && logicalHeight >= 1 ? logicalHeight : 0
    },
    setCinematicPixelRatio(pixelRatio: number): void {
      this.uCinematicPixelRatio.value =
        Number.isFinite(pixelRatio) && pixelRatio > 0
          ? Math.min(16, Math.max(0.05, pixelRatio))
          : 1
    },
    setSpotShadowPlan(plan: ResolvedSpotShadowPlan | null): void {
      writeSpotShadowUniforms(plan)
    },
    setSpotShadowTexture(texture: THREE.Texture | null): void {
      uSpotShadowMap.value = texture
      spotShadowTextureBound = texture !== null
      writeSpotShadowUniforms(liveSpotShadowPlan)
    },
    spotShadowLightId(): string | null {
      return liveSpotShadowPlan?.lightId ?? null
    },
    setOrderedFog(record: OrderedFogRecord | ResolvedOrderedFog | null): void {
      // R06 rig-less setter (previews/inspection): resolves through
      // the same sanitizer as the rig path, so null/disabled always
      // means the inactive legacy branch. Scalar writes only.
      writeOrderedFogUniforms(resolveOrderedFog(record))
    },
    setOrderedFogScreenHeight(logicalHeight: number): void {
      this.uOrderedFogScreenHeight.value =
        Number.isFinite(logicalHeight) && logicalHeight >= 1 ? logicalHeight : 0
    },
    setOrderedFogPixelRatio(pixelRatio: number): void {
      this.uOrderedFogPixelRatio.value =
        Number.isFinite(pixelRatio) && pixelRatio > 0
          ? Math.min(16, Math.max(0.05, pixelRatio))
          : 1
    },
    setOrderedFogTime(timeSeconds: number): void {
      this.uOrderedFogTime.value = Number.isFinite(timeSeconds)
        ? Math.min(1e6, Math.max(-1e6, timeSeconds))
        : 0
    },
    setLocalFog(
      record: LocalFogVolumesConfig | ResolvedLocalFogPlan | null,
      lamps?: readonly ResolvedTypedLocalLight[],
    ): void {
      // R07 rig-less setter (previews/inspection): an authored config
      // resolves through the same sanitizer as the rig path (against
      // the supplied lamps, else the last rig's typed locals), a
      // pre-resolved plan passes through verbatim, and null/disabled
      // always means the inactive legacy branch. Array/scalar writes
      // only into the shared uniforms.
      if (lamps !== undefined) {
        localFogLamps = lamps
        localFogLampSlotById = new Map(
          lamps.map((light, index) => [light.id, index] as const),
        )
      }
      // Discriminator (documented): resolved volumes carry tuple
      // `center` arrays; authored records carry object centers (or
      // none). A config whose `volumes` is merely an array must never
      // be mistaken for a resolved plan.
      const maybePlanVolumes = (record as ResolvedLocalFogPlan | null)?.volumes
      const isResolvedPlan =
        Array.isArray(maybePlanVolumes) &&
        maybePlanVolumes.length > 0 &&
        maybePlanVolumes.every((v) => Array.isArray(v.center))
      const plan: ResolvedLocalFogPlan | null =
        record === null
          ? null
          : isResolvedPlan
            ? (record as ResolvedLocalFogPlan)
            : resolveLocalFogPlan(
                record as LocalFogVolumesConfig,
                localFogLamps,
              ).plan
      writeLocalFogUniforms(plan)
    },
    setLocalFogScreenHeight(logicalHeight: number): void {
      this.uLocalFogScreenHeight.value =
        Number.isFinite(logicalHeight) && logicalHeight >= 1 ? logicalHeight : 0
    },
    setLocalFogPixelRatio(pixelRatio: number): void {
      this.uLocalFogPixelRatio.value =
        Number.isFinite(pixelRatio) && pixelRatio > 0
          ? Math.min(16, Math.max(0.05, pixelRatio))
          : 1
    },
    setLocalFogTime(timeSeconds: number): void {
      this.uLocalFogTime.value = Number.isFinite(timeSeconds)
        ? Math.min(1e6, Math.max(-1e6, timeSeconds))
        : 0
    },
    setSeededParticles(
      record: SeededParticlesConfig | ResolvedSeededParticlePlan | null,
    ): void {
      // R10 rig-less setter: an authored config resolves through the
      // same sanitizer as the pool evaluator; a pre-resolved plan
      // passes through (clamped in `writeSeededParticlesUniforms`);
      // null/disabled always means inactive. Frame state survives.
      const maybePlanEmitters = (
        record as ResolvedSeededParticlePlan | null
      )?.emitters
      const isResolvedPlan =
        Array.isArray(maybePlanEmitters) &&
        maybePlanEmitters.length > 0 &&
        maybePlanEmitters.every(
          (e) => Array.isArray((e as { position?: unknown }).position),
        )
      const plan: ResolvedSeededParticlePlan | null =
        record === null
          ? null
          : isResolvedPlan
            ? (record as ResolvedSeededParticlePlan)
            : resolveSeededParticlePlan(
                record as SeededParticlesConfig,
              ).plan
      writeSeededParticlesUniforms(plan)
    },
    setSeededParticlesScreenHeight(logicalHeight: number): void {
      this.uSeededParticlesFrame.value.y =
        Number.isFinite(logicalHeight) && logicalHeight >= 1
          ? logicalHeight
          : 0
    },
    setSeededParticlesPixelRatio(pixelRatio: number): void {
      this.uSeededParticlesFrame.value.z =
        Number.isFinite(pixelRatio) && pixelRatio > 0
          ? Math.min(16, Math.max(0.05, pixelRatio))
          : 1
    },
    setSeededParticlesTime(timeSeconds: number): void {
      this.uSeededParticlesFrame.value.x = Number.isFinite(timeSeconds)
        ? Math.min(1e6, Math.max(-1e6, timeSeconds))
        : 0
    },
    setContactAO(
      record: ContactAORecord | ResolvedContactAOPlan | null,
      capabilities?: ContactAOCapabilities,
    ): void {
      // R09 rig-less setter: an authored record resolves through the
      // same sanitizer as the rig path; a pre-resolved plan passes
      // through; null/disabled/unavailable always means inactive.
      const plan: ResolvedContactAOPlan | null =
        record === null
          ? null
          : 'resolved' in record && 'tier' in record
            ? record
            : resolveContactAO(record, capabilities ?? {}).plan
      writeContactAOUniforms(plan)
    },
    setContactAOFieldTexture(
      texture: THREE.Texture | null,
      width?: number,
      height?: number,
    ): void {
      uContactAOFieldTex.value = texture
      const w =
        texture !== null && width !== undefined && Number.isFinite(width) && width > 0
          ? Math.floor(width)
          : texture !== null
            ? Math.floor(
                (texture.image as { width?: number } | null)?.width ?? 0,
              )
            : 0
      const h =
        texture !== null && height !== undefined && Number.isFinite(height) && height > 0
          ? Math.floor(height)
          : texture !== null
            ? Math.floor(
                (texture.image as { height?: number } | null)?.height ?? 0,
              )
            : 0
      uContactAOFieldSize.value.set(
        Number.isFinite(w) && w > 0 ? w : 0,
        Number.isFinite(h) && h > 0 ? h : 0,
      )
    },
    setContactAOViewportSize(width: number, height: number): void {
      uContactAOViewportSize.value.set(
        Number.isFinite(width) && width > 0 ? width : 0,
        Number.isFinite(height) && height > 0 ? height : 0,
      )
    },
    setContactAOGpuTextures(buffers): void {
      const safe = (v: number, fallback: number): number =>
        Number.isFinite(v) ? v : fallback
      const active =
        buffers !== null &&
        buffers.depthTexture !== null &&
        buffers.normalTexture !== null &&
        Number.isFinite(buffers.width) &&
        Number.isFinite(buffers.height) &&
        buffers.width > 0 &&
        buffers.height > 0
      uContactAOGpuActive.value = active ? 1 : 0
      uContactAODepthTex.value =
        active && buffers !== null
          ? buffers.depthTexture
          : CONTACT_AO_FALLBACK_DEPTH_TEXTURE
      uContactAONormalTex.value =
        active && buffers !== null
          ? buffers.normalTexture
          : CONTACT_AO_FALLBACK_NORMAL_TEXTURE
      const w = active && buffers !== null ? Math.floor(buffers.width) : 0
      const h = active && buffers !== null ? Math.floor(buffers.height) : 0
      uContactAOGpuSize.value.set(w, h)
      uContactAOGpuTexelSize.value.set(w > 0 ? 1 / w : 0, h > 0 ? 1 / h : 0)
      uContactAOGpuCameraA.value.set(
        safe(buffers?.principalPointX ?? (w - 1) / 2, (w - 1) / 2),
        safe(buffers?.principalPointY ?? (h - 1) / 2, (h - 1) / 2),
        Math.max(1e-6, safe(buffers?.focalPixelsY ?? 1, 1)),
        Math.max(1e-6, safe(buffers?.orthoPixelsPerMeter ?? 1, 1)),
      )
      uContactAOGpuCameraB.value.set(
        buffers?.orthographic === true ? 1 : 0,
        Math.max(1e-6, safe(buffers?.nearMeters ?? 0.1, 0.1)),
        Math.max(1e-5, safe(buffers?.farMeters ?? 100, 100)),
        0,
      )
    },
    setContactAOContactFactors(factors: {
      readonly typed?: readonly number[]
      readonly points?: readonly number[]
      readonly directional?: number
    }): void {
      const clampFactor = (value: number | undefined): number =>
        value === undefined || !Number.isFinite(value)
          ? 1
          : Math.min(1, Math.max(0, value))
      for (let i = 0; i < uContactAOContactFactors.length; i++) {
        uContactAOContactFactors[i] = clampFactor(factors.typed?.[i])
      }
      for (let i = 0; i < uContactAOPointContactFactors.length; i++) {
        uContactAOPointContactFactors[i] = clampFactor(factors.points?.[i])
      }
      uContactAODirectionalContact.value = clampFactor(factors.directional)
    },
    pointLightIds(): string[] {
      return pointSlotIds.filter((id): id is string => id !== null)
    },
    typedLightIds(): string[] {
      return typedSlotIds.filter((id): id is string => id !== null)
    },
    typedDirectionalLightIds(): string[] {
      return typedDirSlotIds.filter((id): id is string => id !== null)
    },
  }
  return state
}

const VERTEX_SHADER = /* glsl */ `
#define ${VERTEX_SNAP_SHADER_MARKER} 1

uniform float uVertexSnapEnabled;
uniform float uVertexSnapAspect;
uniform float uVertexSnapGridLines;
// D02 per-part committed rest transform (isolated per part; no poses).
uniform mat4 uRestMatrix;
uniform mat3 uRestNormalMatrix;

attribute vec3 geometricNormal;
// l5j.2 instanced rest transform: one committed rest matrix per instance,
// bound only for InstancedMesh batches (USE_INSTANCING). Ordinary meshes
// keep the per-part uRestMatrix path below unchanged.
#ifdef USE_INSTANCING
attribute mat4 instanceRestMatrix;
#endif

varying vec2 vUv;
varying vec3 vViewNormal;
varying vec3 vViewPosition;
varying vec3 vDitherPosition;
varying vec3 vWorldPosition;
varying vec3 vObjectNormal;
varying vec3 vObjectGeometricNormal;
varying vec3 vRestPosition;
varying vec3 vRestGeometricNormal;

void main() {
  vUv = uv;
  vObjectNormal = normal;
  vObjectGeometricNormal = geometricNormal;
  // D02 rest frame: same geometric-normal fallback as the legacy solid
  // path (geometricNormal, else the lighting normal), transformed by the
  // rest inverse-transpose so plane selection reads rest-space orientation.
  vec3 restNormalSource = dot(geometricNormal, geometricNormal) < 1e-6 ? normal : geometricNormal;
#ifdef USE_INSTANCING
  // l5j.2 instance path. Inverse-transpose of an orthogonal-column instance
  // matrix: divide the normal by the squared column lengths, then
  // rotate/scale. Handles uniform and per-axis (nonuniform) committed scales
  // as well as posed nonuniform scales. Rest positions stay committed-world
  // (capture transforms never enter), matching the ordinary uRestMatrix path
  // exactly.
  mat3 instanceBasis = mat3(instanceMatrix);
  vec3 instanceSquared = vec3(
    dot(instanceBasis[0], instanceBasis[0]),
    dot(instanceBasis[1], instanceBasis[1]),
    dot(instanceBasis[2], instanceBasis[2])
  );
  vec3 instanceNormal = instanceBasis * (normal / instanceSquared);
  mat3 restBasis = mat3(instanceRestMatrix);
  vec3 restSquared = vec3(
    dot(restBasis[0], restBasis[0]),
    dot(restBasis[1], restBasis[1]),
    dot(restBasis[2], restBasis[2])
  );
  mat4 objectMatrix = modelMatrix * instanceMatrix;
  vViewNormal = normalize(normalMatrix * instanceNormal);
  vec3 modelAxisScale = vec3(
    length(objectMatrix[0].xyz),
    length(objectMatrix[1].xyz),
    length(objectMatrix[2].xyz)
  );
  vDitherPosition = position * modelAxisScale;
  vWorldPosition = (objectMatrix * vec4(position, 1.0)).xyz;
  vRestPosition = (instanceRestMatrix * vec4(position, 1.0)).xyz;
  vRestGeometricNormal = restBasis * (restNormalSource / restSquared);
  vec4 viewPosition = modelViewMatrix * (instanceMatrix * vec4(position, 1.0));
#else
  vViewNormal = normalize(normalMatrix * normal);
  vec3 modelAxisScale = vec3(
    length(modelMatrix[0].xyz),
    length(modelMatrix[1].xyz),
    length(modelMatrix[2].xyz)
  );
  vDitherPosition = position * modelAxisScale;
  vWorldPosition = (modelMatrix * vec4(position, 1.0)).xyz;
  vRestPosition = (uRestMatrix * vec4(position, 1.0)).xyz;
  vRestGeometricNormal = uRestNormalMatrix * restNormalSource;
  vec4 viewPosition = modelViewMatrix * vec4(position, 1.0);
#endif
  vViewPosition = viewPosition.xyz;
  vec4 clipPosition = projectionMatrix * viewPosition;
${VERTEX_SNAP_GLSL}
  gl_Position = clipPosition;
}
`

// R08: typed-spot GLSL with the shadow-visibility factor wired in
// (typedLightShading.ts is read-only for this bead; the anchored
// transform is pinned by tests and falls back to the verbatim R03
// loop — spots unshadowed — if the anchors ever move).
const TYPED_LIGHT_MAIN_WITH_SPOT_SHADOW_GLSL = applySpotShadowToTypedGlsl(
  TYPED_LIGHT_MAIN_GLSL,
).glsl

// R09 wiring: per-slot contact factors on the typed diffuse terms,
// composed AFTER the R08 spot-shadow transform (the contact helper
// accepts the post-shadow spot anchor; specular stays verbatim).
// Falls back to the un-contacted loop if an anchor ever moves —
// pinned by tests so an upstream edit fails loudly in CI.
const TYPED_LIGHT_MAIN_WITH_CONTACT_GLSL = applyContactAOToTypedGlsl(
  TYPED_LIGHT_MAIN_WITH_SPOT_SHADOW_GLSL,
).glsl

const FRAGMENT_SHADER = /* glsl */ `
#define ${DITHERED_LIGHTING_SHADER_MARKER} 1

uniform vec3 uColor;
uniform vec3 uEmissive;
uniform vec3 uMapTint;
uniform int uAlphaMode;
uniform float uAlphaCutoff;
uniform float uOpacity;
uniform float uDitherEnabled;
uniform float uContinuousLighting;
uniform vec2 uTextureSize;
uniform float uSolidCellScale;
// D02/D03 shared grain profile + frame (bands/strength/cellPx; D03 pitch).
uniform float uGrainProfileActive;
uniform float uGrainBands;
uniform float uGrainStrength;
uniform float uGrainCellPx;
uniform float uGrainProjectionScale;
uniform float uGrainLogicalHeight;
uniform float uGrainOrthographic;
uniform float uGrainFrameValid;
uniform vec3 uLightDirection;
// L05 direction basis: 1 = uLightDirection is camera-space (used
// directly in view space); 0 = world space (transformed once below).
uniform float uDirectionSpaceCamera;
uniform float uAmbientFloor;
uniform vec3 uAmbientColor;
uniform float uAmbientIntensity;
uniform vec3 uDirectionalColor;
uniform float uDirectionalIntensity;
uniform float uBandCount;
uniform float uMetallic;
uniform float uRoughness;
// 7t3.1 optional tangent-space normal layer (linear data, never sRGB).
// uNormalStrength is the authored strength applied exactly once to the
// tangent-space XY components; 0 (or no USE_NORMAL_MAP) is the flat path.
uniform float uNormalStrength;
// M09 bounded world-space point lights; uPointParams[i] = (intensity, range).
uniform vec3 uPointColors[${MAX_POINT_LIGHTS}];
uniform vec3 uPointPositions[${MAX_POINT_LIGHTS}];
uniform vec2 uPointParams[${MAX_POINT_LIGHTS}];
// R03 bounded typed locals: params=(intensity,range,cosInner|halfW,cosOuter|halfH),
// meta=(kind code, rect mode). Directionals use their own small pool.
uniform vec3 uTypedColors[${MAX_LOCAL_LIGHT_SLOTS}];
uniform vec3 uTypedPositions[${MAX_LOCAL_LIGHT_SLOTS}];
uniform vec3 uTypedDirections[${MAX_LOCAL_LIGHT_SLOTS}];
uniform vec3 uTypedRights[${MAX_LOCAL_LIGHT_SLOTS}];
uniform vec3 uTypedUps[${MAX_LOCAL_LIGHT_SLOTS}];
uniform vec4 uTypedParams[${MAX_LOCAL_LIGHT_SLOTS}];
uniform vec4 uTypedMeta[${MAX_LOCAL_LIGHT_SLOTS}];
uniform vec3 uTypedDirColors[${MAX_TYPED_DIRECTIONAL_SLOTS}];
uniform vec3 uTypedDirDirections[${MAX_TYPED_DIRECTIONAL_SLOTS}];
uniform vec2 uTypedDirParams[${MAX_TYPED_DIRECTIONAL_SLOTS}];
// R08 bounded spotlight shadow (one slot at 512²): depth map plus
// slot/strength gates; params=(near,far,tanOuter,1/atlasSize),
// bias=(biasScale,normalBiasScale,baseBiasMeters,radiusTexels).
uniform sampler2D uSpotShadowMap;
uniform float uSpotShadowActive;
uniform int uSpotShadowSlot;
uniform float uSpotShadowStrength;
uniform vec4 uSpotShadowParams;
uniform vec4 uSpotShadowBias;
// R05 shared cinematic tone (active only with an authored record) +
// per-material overrides (emissive bypass default 1, isolation
// default 0, band/strength sentinels 0 / -1 = inherit scene record).
uniform float uCinematicActive;
uniform float uCinematicBlackPoint;
uniform float uCinematicShadowFloor;
uniform float uCinematicExposure;
uniform float uCinematicShoulder;
uniform float uCinematicBands;
uniform float uCinematicStrength;
uniform float uCinematicCellPx;
uniform float uCinematicRestCellSize;
uniform float uCinematicAnchor;
uniform float uCinematicLocalCoupling;
uniform float uCinematicScreenHeight;
uniform float uCinematicPixelRatio;
uniform float uCinematicEmissiveBypass;
uniform float uCinematicLocalIsolation;
uniform float uCinematicMatBands;
uniform float uCinematicMatStrength;
// R06 shared ordered fog (active only with an authored record):
// tint (linear x scattering), A=(density,heightDensity,clear,far),
// B=(levels,orderedStrength,cellPx,worldCellSize),
// C=(referenceHeight,heightScale,scattering,skyDistance), plus
// drift, anchor/policy codes and host frame state (logical screen
// height, pixel ratio, explicit timeline time).
uniform float uOrderedFogActive;
uniform vec3 uOrderedFogTint;
uniform vec4 uOrderedFogParamsA;
uniform vec4 uOrderedFogParamsB;
uniform vec4 uOrderedFogParamsC;
uniform vec2 uOrderedFogDrift;
uniform float uOrderedFogAnchor;
uniform float uOrderedFogAlphaPolicy;
uniform float uOrderedFogBackground;
uniform float uOrderedFogScreenHeight;
uniform float uOrderedFogPixelRatio;
uniform float uOrderedFogTime;
// R07 shared local fog (active only with a resolved plan, at most
// four volumes): per-volume center/density, axis/softness, shape,
// box quaternion, tint×scattering/kind, noise/lamp slot, drift/lamp
// range, lamp cosines, lamp snapshots; paramsA=(maxSamples,
// analyticFlag, levels, orderedStrength). Screen height, pixel
// ratio and explicit timeline time are host frame state.
uniform float uLocalFogActive;
uniform float uLocalFogCount;
uniform vec4 uLocalFogParamsA;
uniform vec4 uLocalFogCenterDensity[${MAX_LOCAL_FOG_VOLUMES}];
uniform vec4 uLocalFogAxisSoftness[${MAX_LOCAL_FOG_VOLUMES}];
uniform vec4 uLocalFogShape[${MAX_LOCAL_FOG_VOLUMES}];
uniform vec4 uLocalFogQuat[${MAX_LOCAL_FOG_VOLUMES}];
uniform vec4 uLocalFogTintKind[${MAX_LOCAL_FOG_VOLUMES}];
uniform vec4 uLocalFogNoiseLampSlot[${MAX_LOCAL_FOG_VOLUMES}];
uniform vec4 uLocalFogDriftRange[${MAX_LOCAL_FOG_VOLUMES}];
uniform vec4 uLocalFogLampCos[${MAX_LOCAL_FOG_VOLUMES}];
uniform vec3 uLocalFogLampPosition[${MAX_LOCAL_FOG_VOLUMES}];
uniform vec3 uLocalFogLampDirection[${MAX_LOCAL_FOG_VOLUMES}];
uniform float uLocalFogScreenHeight;
uniform float uLocalFogPixelRatio;
uniform float uLocalFogTime;
// R10 wiring: seeded-particle shared scalars (2 uniform vectors folded
// into the host budget; see seededParticlesShaderBudget). params =
// (active, integer levels, orderedStrength, maxLiveParticles);
// frame = (explicit timeSeconds, logical screenHeight, pixelRatio, 0).
// DECLARATIONS ONLY here: main below never branches on particles --
// particles are transparent instanced geometry rendered by a separate
// material after the opaque pass, before glow (sceneObjects.ts).
uniform vec4 uSeededParticlesParams;
uniform vec4 uSeededParticlesFrame;
// R09 shared contact/AO (opt-in): paramsA=(radius,contactRadius,
// horizonBias,contactSoftness), paramsB=(aoStrength,ambientStrength,
// edgeTolerance,edgeSlopeAllowance) per contactAOParamsUniformA/B;
// per-source enable flags (F1); the half-res CPU factor field
// (NearestFilter only — bilinear across depth cliffs forbidden),
// its texel size and the device-pixel viewport divisor; the 3.26
// opt-in half-res GPU depth/normal target pair + camera/size uniforms
// for the compile-able contactAOScreenAO walk; the scalar
// baked factor (per-vertex attribute deferred, defaults 1); per-slot
// contact factors (typed locals, legacy points, directional scalar,
// 1 = unaffected). Per-material enable/weights default 1/1/1.
uniform float uContactAOActive;
uniform vec4 uContactAOParamsA;
uniform vec4 uContactAOParamsB;
uniform float uContactAOScreenEnabled;
uniform float uContactAOBakedEnabled;
uniform sampler2D uContactAOFieldTex;
uniform vec2 uContactAOFieldSize;
uniform vec2 uContactAOViewportSize;
uniform float uContactAOGpuActive;
uniform sampler2D uContactAODepthTex;
uniform sampler2D uContactAONormalTex;
uniform vec2 uContactAOGpuSize;
uniform vec2 uContactAOGpuTexelSize;
uniform vec4 uContactAOGpuCameraA;
uniform vec4 uContactAOGpuCameraB;
uniform float uContactAOBakedFactor;
uniform float uContactAOContactFactors[${MAX_LOCAL_LIGHT_SLOTS}];
uniform float uContactAOPointContactFactors[${MAX_POINT_LIGHTS}];
uniform float uContactAODirectionalContact;
uniform float uContactAOMaterialEnabled;
uniform float uContactAOMaterialAmbientWeight;
uniform float uContactAOMaterialBakeWeight;

#ifdef USE_MAP
uniform sampler2D uMap;
#endif
#ifdef USE_NORMAL_MAP
uniform sampler2D uNormalMap;
#endif

varying vec2 vUv;
varying vec3 vViewNormal;
varying vec3 vViewPosition;
varying vec3 vDitherPosition;
varying vec3 vWorldPosition;
varying vec3 vObjectNormal;
varying vec3 vObjectGeometricNormal;
varying vec3 vRestPosition;
varying vec3 vRestGeometricNormal;

/**
 * 4x4 ordered thresholds, matching BAYER_4X4 in ditheredLighting.ts.
 * Written without dynamic array indexing for broad GLSL ES 1.0 support.
 */
float bayer4(vec2 cell) {
  vec2 wrapped = mod(floor(cell), 4.0);
  int x = int(wrapped.x);
  int y = int(wrapped.y);
  float value = 0.0;

  if (y == 0) {
    value = x == 0 ? 0.0 : x == 1 ? 8.0 : x == 2 ? 2.0 : 10.0;
  } else if (y == 1) {
    value = x == 0 ? 12.0 : x == 1 ? 4.0 : x == 2 ? 14.0 : 6.0;
  } else if (y == 2) {
    value = x == 0 ? 3.0 : x == 1 ? 11.0 : x == 2 ? 1.0 : 9.0;
  } else {
    value = x == 0 ? 15.0 : x == 1 ? 7.0 : x == 2 ? 13.0 : 5.0;
  }

  return (value + 0.5) / 16.0;
}

/**
 * One grain octave level (D03): quantise with this level's own Bayer cell,
 * then fade toward continuous illumination when the cell is under-resolved
 * (fewer than ~2 raster pixels per cell, from the screen-space footprint of
 * the continuous projected rest coordinates). An invalid frame disables the
 * fade, keeping the D02 fixed-lattice factor verbatim.
 */
float grainLevelFactor(
  vec2 projectedRest,
  float spacing,
  float lambertTerm,
  float grainBands,
  float footprint,
  float frameValid
) {
  vec2 grainCell = floor(projectedRest / spacing);
  float grainThreshold = bayer4(grainCell);
  float grainBand = clamp(
    floor(lambertTerm * (grainBands - 1.0) + mix(0.5, grainThreshold, uGrainStrength)),
    0.0,
    grainBands - 1.0
  );
  float quantized = mix(uAmbientFloor, 1.0, grainBand / (grainBands - 1.0));
  float continuous = mix(uAmbientFloor, 1.0, lambertTerm);
  float pixelsPerCell = footprint > 1e-12 ? spacing / footprint : 1e9;
  float fade = frameValid > 0.5 ? smoothstep(1.0, 2.0, pixelsPerCell) : 1.0;
  return mix(continuous, quantized, fade);
}

${TYPED_LIGHT_GLSL}
${SPOT_SHADOW_GLSL}
${CINEMATIC_TONE_GLSL}
${ORDERED_FOG_GLSL}
${LOCAL_FOG_GLSL}
${SEEDED_PARTICLE_GLSL}
${CONTACT_AO_GLSL}
void main() {
  // L05: a world direction is transformed into view space exactly
  // once (mat3(viewMatrix) ignores translation, so pan/zoom never
  // rotate it); a camera-locked direction is already in view space
  // (+Z toward the viewer) and used directly, so it follows orbit
  // with no document writes. Point lights below stay world-based.
  vec3 viewLightDirection = uDirectionSpaceCamera > 0.5
    ? normalize(uLightDirection)
    : normalize(mat3(viewMatrix) * uLightDirection);
  vec3 surfaceNormal = normalize(vViewNormal);
  if (!gl_FrontFacing) {
    surfaceNormal = -surfaceNormal;
  }
  // 7t3.1 tangent-space normal perturbation (derivative basis): the
  // frame is built from screen-space derivatives of view position and
  // UVs, so the V flip applied once in geometry derivation is honoured
  // exactly once and mirrored islands keep their authored orientation
  // (raw Jacobian bitangent, not cross(N,T)). Degenerate UVs (det ~ 0)
  // and non-positive tangent Z fall back to the geometric normal.
  // Only the lighting normal changes: silhouettes, geometric-normal
  // grain/outlines and picking are untouched.
  #ifdef USE_NORMAL_MAP
  if (uNormalStrength > 0.0) {
    vec3 tangentNormal = texture2D(uNormalMap, vUv).rgb * 2.0 - 1.0;
    if (length(tangentNormal) > 0.0001 && tangentNormal.z > 0.0) {
      vec3 sigmaX = dFdx(vViewPosition);
      vec3 sigmaY = dFdy(vViewPosition);
      vec2 uvGradX = dFdx(vUv);
      vec2 uvGradY = dFdy(vUv);
      float frameDet = uvGradX.x * uvGradY.y - uvGradY.x * uvGradX.y;
      float frameScale = abs(frameDet) > 1e-12 ? 1.0 / frameDet : 0.0;
      if (frameScale != 0.0) {
        vec3 rawTangent = (sigmaX * uvGradY.y - sigmaY * uvGradX.y) * frameScale;
        vec3 rawBitangent = (sigmaY * uvGradX.x - sigmaX * uvGradY.x) * frameScale;
        vec3 tangent = rawTangent - surfaceNormal * dot(surfaceNormal, rawTangent);
        float tangentLength = length(tangent);
        if (tangentLength > 1e-6) {
          tangent /= tangentLength;
          vec3 bitangent = rawBitangent
            - surfaceNormal * dot(surfaceNormal, rawBitangent)
            - tangent * dot(tangent, rawBitangent);
          float bitangentLength = length(bitangent);
          if (bitangentLength > 1e-6) {
            bitangent /= bitangentLength;
            vec3 scaledNormal = vec3(
              tangentNormal.xy * uNormalStrength, tangentNormal.z);
            vec3 perturbed = tangent * scaledNormal.x
              + bitangent * scaledNormal.y
              + surfaceNormal * scaledNormal.z;
            float perturbedLength = length(perturbed);
            if (perturbedLength > 1e-6) {
              surfaceNormal = perturbed / perturbedLength;
            }
          }
        }
      }
    }
  }
  #endif
  float lambert = clamp(dot(surfaceNormal, viewLightDirection), 0.0, 1.0);

  // D03: derivatives of the CONTINUOUS rest position, computed unconditionally
  // outside every divergent branch (the plane drop below only selects among
  // these already-computed values). Their lengths are the world distance the
  // projected rest coordinates travel per raster pixel — the grazing fade input.
  vec3 restDerivDx = dFdx(vRestPosition);
  vec3 restDerivDy = dFdy(vRestPosition);
  // R06: world-position derivatives for the world-anchor footprint
  // fade, computed unconditionally with the rest derivatives above
  // (derivatives inside the later uniform branch would be legal but
  // this keeps one pattern; inactive fog ignores them).
  vec3 fogDerivDx = dFdx(vWorldPosition);
  vec3 fogDerivDy = dFdy(vWorldPosition);

  float bands = max(uBandCount, 2.0);
  vec2 ditherCell;

  #ifdef USE_MAP
    vec2 clampedUv = clamp(vUv, 0.0, 1.0);
    ditherCell = min(floor(clampedUv * uTextureSize), uTextureSize - 1.0);
  #else
    vec3 geometricObjectNormal = vObjectGeometricNormal;
    if (dot(geometricObjectNormal, geometricObjectNormal) < 1e-6) {
      geometricObjectNormal = vObjectNormal;
    }
    vec3 objectNormal = abs(normalize(geometricObjectNormal));
    vec2 faceCoord;
    if (objectNormal.x >= objectNormal.y && objectNormal.x >= objectNormal.z) {
      faceCoord = vDitherPosition.zy;
    } else if (objectNormal.y >= objectNormal.z) {
      faceCoord = vDitherPosition.xz;
    } else {
      faceCoord = vDitherPosition.xy;
    }
    ditherCell = floor(faceCoord * uSolidCellScale);
  #endif

  float threshold = bayer4(ditherCell);
  float band = clamp(floor(lambert * (bands - 1.0) + threshold), 0.0, bands - 1.0);
  float litFactor = mix(uAmbientFloor, 1.0, band / (bands - 1.0));

  // D02 grain profile: replace the legacy threshold/bands with the shared
  // rest-frame lattice for BOTH solid and painted faces. The projected rest
  // position drops the dominant absolute rest-normal axis (X then Y then Z
  // on ties), so the lattice depends only on committed rest geometry from
  // the single project origin — UV edits, poses and light edits cannot move
  // it. Legacy (inactive) keeps the computation above verbatim.
  if (uGrainProfileActive > 0.5) {
    vec3 restGeometricNormal = vRestGeometricNormal;
    if (dot(restGeometricNormal, restGeometricNormal) < 1e-6) {
      restGeometricNormal = vec3(0.0, 0.0, 1.0);
    }
    vec3 restNormal = abs(normalize(restGeometricNormal));
    vec2 projectedRest;
    vec2 projectedDerivX;
    vec2 projectedDerivY;
    if (restNormal.x >= restNormal.y && restNormal.x >= restNormal.z) {
      projectedRest = vRestPosition.zy;
      projectedDerivX = restDerivDx.zy;
      projectedDerivY = restDerivDy.zy;
    } else if (restNormal.y >= restNormal.z) {
      projectedRest = vRestPosition.xz;
      projectedDerivX = restDerivDx.xz;
      projectedDerivY = restDerivDy.xz;
    } else {
      projectedRest = vRestPosition.xy;
      projectedDerivX = restDerivDx.xy;
      projectedDerivY = restDerivDy.xy;
    }
    float grainBands = max(uGrainBands, 2.0);
    // D03 octave selection: world units per LOGICAL pixel at this fragment's
    // view depth (depth clamps above the near-plane epsilon; orthographic
    // ignores depth). An invalid frame keeps the D02 fixed 1/64 pitch with
    // blend weight 0 and no derivative fade — byte-identical to D02.
    float fineSpacing = 1.0 / 64.0;
    float blendWeight = 0.0;
    if (uGrainFrameValid > 0.5) {
      float viewDepth = max(-vViewPosition.z, 0.0001);
      float frameDivisor = uGrainLogicalHeight * uGrainProjectionScale;
      float unitsPerPixel = uGrainOrthographic > 0.5
        ? 2.0 / frameDivisor
        : (2.0 * viewDepth) / frameDivisor;
      float target = clamp(uGrainCellPx, 1.0, 6.0) * unitsPerPixel;
      float exponent = clamp(
        log(max(target * 64.0, 1e-8)) / 0.6931471805599453,
        -20.0,
        24.0
      );
      float floorExponent = floor(exponent);
      fineSpacing = exp(floorExponent * 0.6931471805599453) / 64.0;
      blendWeight = smoothstep(0.0, 1.0, exponent - floorExponent);
    }
    // Area footprint: sqrt(|det J|) of the projected-coordinate Jacobian.
    // Front-facing this equals world units per pixel; grazing angles grow
    // it without bound so under-resolved levels fade to continuous.
    float footprint = sqrt(abs(
      projectedDerivX.x * projectedDerivY.y - projectedDerivX.y * projectedDerivY.x
    ));
    // Mix the two already-SHADED levels (design D): thresholds, UVs and
    // pixel coordinates are never interpolated. At an octave edge the
    // coarse level below equals the fine level above (same 2^k/64 lattice),
    // so the transition is continuous.
    float fineFactor = grainLevelFactor(
      projectedRest, fineSpacing, lambert, grainBands, footprint, uGrainFrameValid
    );
    float coarseFactor = grainLevelFactor(
      projectedRest, fineSpacing * 2.0, lambert, grainBands, footprint, uGrainFrameValid
    );
    litFactor = mix(fineFactor, coarseFactor, blendWeight);
  }

  vec4 texel = vec4(1.0);
  #ifdef USE_MAP
    texel = texture2D(uMap, vUv);
    texel.rgb *= uMapTint;
  #endif

  vec4 diffuseColor = vec4(uColor * texel.rgb, uOpacity * texel.a);
  // 7t3.2 temporary lit comparison: continuous Lambert (no bands, no
  // dither) from the perturbed surface normal. Only when the session
  // preview asks for it — the legacy factor below is untouched otherwise.
  float continuousFactor = mix(uAmbientFloor, 1.0, lambert);
  float factor = mix(1.0, litFactor, step(0.5, uDitherEnabled));
  if (uContinuousLighting > 0.5) {
    factor = continuousFactor;
  }

  float effAlpha = diffuseColor.a;
  if (uAlphaMode == 1) {
    effAlpha = 1.0;
  } else if (uAlphaMode == 2 && effAlpha < uAlphaCutoff) {
    discard;
  }

  // M03 physical factors: metals give up diffuse energy and reflect the
  // key light specularly (tinted by the base colour), with roughness
  // widening the highlight. At the matte defaults (metallic 0) both
  // terms vanish exactly, keeping legacy shading byte-identical.
  float physicalDiffuseScale = 1.0 - 0.8 * uMetallic;
  vec3 viewDir = normalize(-vViewPosition);
  vec3 halfVec = normalize(viewLightDirection + viewDir);
  float shininess = mix(8.0, 128.0, 1.0 - uRoughness);
  float spec = pow(max(dot(surfaceNormal, halfVec), 0.0), shininess);
  vec3 specColor = mix(vec3(1.0), diffuseColor.rgb, 0.85);
  vec3 physicalSpec = specColor * (spec * uMetallic * 1.2);

  // R09 contact/AO (opt-in, linear step 2 before R05 tone; 3.26 GPU
  // walk): the composed ambient factor multiplies the AMBIENT term
  // only — exactly ONE screen factor feeds composition: either the
  // compile-able CONTACT_AO_GLSL contactAOScreenAO walk over the
  // half-res depth/normal targets (nearest texel reads, top-left UV),
  // or the default host-bound CPU factor field (NearestFilter; no
  // field bound or no viewport size pushed => screen factor 1).
  // The baked alias is the scalar host factor (per-vertex attribute
  // deferred). Per-source enable flags gate each alias (F1); both
  // inactive => exactly 1 and this whole block is a no-op multiply.
  // Emissive/specular are never touched (litFinalColor stays verbatim).
  float contactAOAmbientFactor = 1.0;
  if (uContactAOActive > 0.5 && uContactAOMaterialEnabled > 0.5) {
    float contactAOScreenFactor = 1.0;
    vec2 contactAOFieldUv = clamp(
      gl_FragCoord.xy / max(uContactAOViewportSize, vec2(1.0)), 0.0, 1.0);
    if (uContactAOGpuActive > 0.5 && uContactAOViewportSize.x > 0.5) {
      // Top-left UV conversion is inside contactAOScreenAO; sampling is
      // nearest-texel only (no bilinear across depth cliffs).
      contactAOScreenFactor = contactAOScreenAO(
        uContactAODepthTex, uContactAONormalTex,
        vec2(contactAOFieldUv.x, 1.0 - contactAOFieldUv.y),
        uContactAOGpuTexelSize, uContactAOGpuSize,
        uContactAOGpuCameraA.xy, uContactAOGpuCameraA.z, uContactAOGpuCameraA.w,
        uContactAOGpuCameraB.x,
        uContactAOParamsA.x, uContactAOParamsA.z,
        uContactAOParamsB.x, uContactAOParamsB.z, uContactAOParamsB.w);
    } else if (uContactAOFieldSize.x > 0.5 && uContactAOViewportSize.x > 0.5) {
      contactAOScreenFactor = texture2D(uContactAOFieldTex, contactAOFieldUv).r;
    }
    contactAOAmbientFactor = contactAOComposeAmbientFactor(
      contactAOScreenFactor, uContactAOBakedFactor,
      uContactAOParamsB.y * clamp(uContactAOMaterialAmbientWeight, 0.0, 1.0),
      uContactAOParamsB.y * clamp(uContactAOMaterialBakeWeight, 0.0, 1.0),
      uContactAOScreenEnabled, uContactAOBakedEnabled);
  }

  // M08 resolved rig: directional colour/intensity scales the banded
  // term, ambient adds its own term. Legacy defaults (white x1, ambient
  // intensity 0) reproduce the pre-M08 output exactly. R09: the
  // directional term additionally takes the scalar directional
  // contact factor (default 1 = unaffected); AO touches ambient only.
  vec3 litVec = uDirectionalColor * uDirectionalIntensity * factor * contactAODirectionalFactor()
    + uAmbientColor * uAmbientIntensity * contactAOAmbientFactor;

  // M09 point lights: linear falloff to zero at range, Lambert term.
  // Zero-intensity slots (the absent/legacy case) contribute exactly 0.
  // L01: surfaceNormal is view-space, so the normalised world offset is
  // rotated by mat3(viewMatrix) before the dot; range/attenuation and the
  // zero-distance guard stay world-space (was a mixed-space dot that
  // changed under orbit).
  vec3 pointLightVec = vec3(0.0);
  for (int i = 0; i < ${MAX_POINT_LIGHTS}; i++) {
    float intensity = uPointParams[i].x;
    if (intensity > 0.0) {
      vec3 toLight = uPointPositions[i] - vWorldPosition;
      float dist = length(toLight);
      float range = max(uPointParams[i].y, 0.0001);
      float attenuation = clamp(1.0 - dist / range, 0.0, 1.0);
      vec3 lightDirWorld = dist > 0.000001 ? toLight / dist : vec3(0.0, 1.0, 0.0);
      vec3 lightDir = normalize(mat3(viewMatrix) * lightDirWorld);
      float ndl = clamp(dot(surfaceNormal, lightDir), 0.0, 1.0);
      // R09: legacy point slots take their own per-slot contact
      // factor (1 = unaffected; specular untouched — points have none here).
      float contactAOPointFactor = uContactAOActive > 0.5
        ? mix(1.0, clamp(uContactAOPointContactFactors[i], 0.0, 1.0), clamp(uContactAOMaterialEnabled, 0.0, 1.0))
        : 1.0;
      pointLightVec += uPointColors[i] * intensity * attenuation * ndl * contactAOPointFactor;
    }
  }
  // D02: on opted-in profiles point diffuse accumulates independently of
  // the sun's quantised factor (no per-point Bayer); legacy keeps coupling.
  // D02: on opted-in profiles point diffuse accumulates independently of
  // the sun's quantised factor (no per-point Bayer); legacy keeps coupling.
  float pointCoupling = uGrainProfileActive > 0.5
    ? 1.0
    : mix(1.0, factor, step(0.5, uDitherEnabled));
  if (uContinuousLighting > 0.5) {
    pointCoupling = 1.0;
  }
  litVec += pointLightVec * pointCoupling;
  // R08: world-space surface normal for spot-shadow slope bias — the
  // transpose of the view rotation applied to the view-space normal
  // (column dots), computed once before the typed loop. Inactive
  // shadows ignore it; R03 math is otherwise untouched.
  vec3 spotShadowWorldNormal = vec3(
    dot(viewMatrix[0].xyz, surfaceNormal),
    dot(viewMatrix[1].xyz, surfaceNormal),
    dot(viewMatrix[2].xyz, surfaceNormal));
${TYPED_LIGHT_MAIN_WITH_CONTACT_GLSL}
  litVec += typedLightVec;
  vec3 litFinalColor = diffuseColor.rgb * physicalDiffuseScale * litVec + physicalSpec * uDirectionalIntensity + typedSpecVec + uEmissive;
  // R05 cinematic branch (opt-in): linear accumulation of ambient +
  // continuous directional + locals, then tone curve + ordered band
  // quantization once on the total (cinematicTone.ts). Coupling:
  // independent (default) accumulates legacy points raw; legacy mode
  // reuses the historical pointCoupling factor for legacy points
  // only (typed locals stay raw, as R03 shipped them). Per-material
  // isolation drops local diffuse (above) and gates typed-local
  // specular out below, keeping typed-directional specular;
  // emission bypasses after tone by default. Specular stays
  // post-quantization, matching the legacy split.
  // Inactive: litFinalColor above is the verbatim legacy result.
  if (uCinematicActive > 0.5) {
    // R09: same ambient-only AO factor as the legacy path (computed
    // once above, before tone — AO is linear step 2, tone step 3;
    // never quantize AO separately) and the scalar directional
    // contact factor on the directional term only.
    vec3 cineIrradiance = uAmbientColor * uAmbientIntensity * contactAOAmbientFactor
      + uDirectionalColor * uDirectionalIntensity * lambert * contactAODirectionalFactor();
    if (uCinematicLocalIsolation < 0.5) {
      float cinePointFactor = uCinematicLocalCoupling > 0.5 ? pointCoupling : 1.0;
      cineIrradiance += pointLightVec * cinePointFactor + typedLightVec;
    }
    float cineThreshold;
    if (uCinematicAnchor > 0.5) {
      // Logical-pixel screen cells (device gl_FragCoord divided by the
      // pushed pixel ratio, Y-flipped by the pushed logical height),
      // matching the R06 ordered-fog screen-cell convention.
      float cinePixelRatio = clamp(uCinematicPixelRatio, 0.05, 16.0);
      vec2 cineLogical = gl_FragCoord.xy / cinePixelRatio;
      float cinePixelY = uCinematicScreenHeight > 0.5
        ? (uCinematicScreenHeight - cineLogical.y)
        : cineLogical.y;
      vec2 cineCell = floor(vec2(cineLogical.x, cinePixelY) / clamp(uCinematicCellPx, 1.0, 16.0));
      cineThreshold = cinematicBayer4(cineCell);
    } else {
      vec3 cineRestNormal = vRestGeometricNormal;
      if (dot(cineRestNormal, cineRestNormal) < 1e-6) {
        cineRestNormal = vec3(0.0, 0.0, 1.0);
      }
      vec3 cineNormalAbs = abs(normalize(cineRestNormal));
      vec2 cineProjected;
      if (cineNormalAbs.x >= cineNormalAbs.y && cineNormalAbs.x >= cineNormalAbs.z) {
        cineProjected = vRestPosition.zy;
      } else if (cineNormalAbs.y >= cineNormalAbs.z) {
        cineProjected = vRestPosition.xz;
      } else {
        cineProjected = vRestPosition.xy;
      }
      float cineSpacing = uCinematicRestCellSize > 0.0 ? uCinematicRestCellSize : (1.0 / 64.0);
      cineThreshold = cinematicBayer4(floor(cineProjected / cineSpacing));
    }
    float cineBands = uCinematicMatBands > 0.5
      ? clamp(uCinematicMatBands, 2.0, 32.0)
      : uCinematicBands;
    float cineStrength = uCinematicMatStrength >= 0.0
      ? clamp(uCinematicMatStrength, 0.0, 1.0)
      : uCinematicStrength;
    vec3 cineToned = cinematicToneQuantize(
      cineIrradiance, cineThreshold,
      uCinematicBlackPoint, uCinematicShadowFloor, uCinematicExposure, uCinematicShoulder,
      cineBands, cineStrength
    );
    vec3 cineEmissive = uCinematicEmissiveBypass > 0.5
      ? uEmissive
      : vec3(
          cinematicToneCurve(uEmissive.r, uCinematicBlackPoint, uCinematicShadowFloor, uCinematicExposure, uCinematicShoulder),
          cinematicToneCurve(uEmissive.g, uCinematicBlackPoint, uCinematicShadowFloor, uCinematicExposure, uCinematicShoulder),
          cinematicToneCurve(uEmissive.b, uCinematicBlackPoint, uCinematicShadowFloor, uCinematicExposure, uCinematicShoulder)
        );
    // R05 repair: typedSpecVec mixes typed-local and typed-directional
    // specular (one accumulator in the R03 GLSL). Under local-light
    // isolation the local part must be gated out while the
    // directional part stays, so recompute the directional-only sum
    // here (same formula/guards as the typed directional loop;
    // four bounded slots). Not isolated: typedSpecVec verbatim.
    // Diffuse gating above is unchanged by this split.
    vec3 cineTypedSpecVec = typedSpecVec;
    if (uCinematicLocalIsolation > 0.5) {
      cineTypedSpecVec = vec3(0.0);
      for (int cineDirI = 0; cineDirI < ${MAX_TYPED_DIRECTIONAL_SLOTS}; cineDirI++) {
        float cineDirIntensity = uTypedDirParams[cineDirI].x;
        if (cineDirIntensity > 0.0) {
          vec3 cineDirLightDir = normalize(-(mat3(viewMatrix) * uTypedDirDirections[cineDirI]));
          float cineDirNdl = clamp(dot(surfaceNormal, cineDirLightDir), 0.0, 1.0);
          if (cineDirNdl > 0.0) {
            vec3 cineDirHv = cineDirLightDir + viewDir;
            float cineDirHl = length(cineDirHv);
            if (cineDirHl > 0.000001 && uMetallic > 0.0) {
              float cineDirSp = pow(max(dot(surfaceNormal, cineDirHv / cineDirHl), 0.0), shininess);
              cineTypedSpecVec += specColor * (cineDirSp * uMetallic * 1.2)
                * uTypedDirColors[cineDirI] * cineDirIntensity;
            }
          }
        }
      }
    }
    litFinalColor = diffuseColor.rgb * physicalDiffuseScale * cineToned
      + physicalSpec * uDirectionalIntensity + cineTypedSpecVec + cineEmissive;
  }
  // R06 ordered-fog branch (opt-in): analytic distance + height
  // transmittance along the camera ray, ordered coverage from the
  // anchor cell (screen: logical pixels via gl_FragCoord/pixelRatio
  // flipped by the logical height, top-left origin; world: dominant-
  // normal plane projection with footprint fade), composed in
  // premultiplied space under the alpha policy. Runs after R05 tone
  // and emission (distant emission attenuates before glow) and
  // before display conversion. Inactive: litFinalColor/effAlpha
  // above are the verbatim legacy/R05 result. Empty depth never
  // reaches this branch (no fragments); the sky background policy
  // belongs to the host background pass (orderedFog.ts).
  if (uOrderedFogActive > 0.5) {
    vec3 fogToSurface = vWorldPosition - cameraPosition;
    float fogDepth = length(fogToSurface);
    vec3 fogDir = fogDepth > 1e-9 ? fogToSurface / fogDepth : vec3(0.0, 1.0, 0.0);
    float fogStrength = clamp(uOrderedFogParamsB.y, 0.0, 1.0);
    vec2 fogCell;
    if (uOrderedFogAnchor > 0.5) {
      // Unperturbed attribute normal (not the normal-mapped lighting
      // normal) reconstructed to world space with the same transpose
      // pattern as spotShadowWorldNormal above, so plane selection
      // cannot wobble with tangent-space detail.
      vec3 fogViewNormal = normalize(vViewNormal);
      if (!gl_FrontFacing) {
        fogViewNormal = -fogViewNormal;
      }
      vec3 fogWorldNormal = vec3(
        dot(viewMatrix[0].xyz, fogViewNormal),
        dot(viewMatrix[1].xyz, fogViewNormal),
        dot(viewMatrix[2].xyz, fogViewNormal));
      if (dot(fogWorldNormal, fogWorldNormal) < 1e-6) {
        fogWorldNormal = vec3(0.0, 0.0, 1.0);
      }
      vec3 fogNormalAbs = abs(normalize(fogWorldNormal));
      vec2 fogProjected;
      vec2 fogProjDerivX;
      vec2 fogProjDerivY;
      if (fogNormalAbs.x >= fogNormalAbs.y && fogNormalAbs.x >= fogNormalAbs.z) {
        fogProjected = vWorldPosition.zy;
        fogProjDerivX = fogDerivDx.zy;
        fogProjDerivY = fogDerivDy.zy;
      } else if (fogNormalAbs.y >= fogNormalAbs.z) {
        fogProjected = vWorldPosition.xz;
        fogProjDerivX = fogDerivDx.xz;
        fogProjDerivY = fogDerivDy.xz;
      } else {
        fogProjected = vWorldPosition.xy;
        fogProjDerivX = fogDerivDx.xy;
        fogProjDerivY = fogDerivDy.xy;
      }
      vec2 fogPlane = fogProjected - uOrderedFogDrift * uOrderedFogTime;
      float fogWorldCell = clamp(uOrderedFogParamsB.w, 1e-6, 10.0);
      fogCell = floor(fogPlane / fogWorldCell) + vec2(1.0, 2.0);
      float fogFootprint = sqrt(abs(
        fogProjDerivX.x * fogProjDerivY.y - fogProjDerivX.y * fogProjDerivY.x
      ));
      float fogPixelsPerCell = fogFootprint > 1e-12 ? fogWorldCell / fogFootprint : 1e9;
      fogStrength *= smoothstep(1.0, 2.0, fogPixelsPerCell);
    } else {
      float fogPixelRatio = clamp(uOrderedFogPixelRatio, 0.05, 16.0);
      vec2 fogLogical = gl_FragCoord.xy / fogPixelRatio;
      float fogLogicalY = uOrderedFogScreenHeight > 0.5
        ? (uOrderedFogScreenHeight - fogLogical.y)
        : fogLogical.y;
      vec2 fogPlane = vec2(fogLogical.x, fogLogicalY) - uOrderedFogDrift * uOrderedFogTime;
      fogCell = floor(fogPlane / clamp(uOrderedFogParamsB.z, 1.0, 16.0)) + vec2(1.0, 2.0);
    }
    float fogThreshold = orderedFogBayer4(fogCell);
    vec4 fogEval = orderedFogEvaluate(
      fogDepth, cameraPosition.y, fogDir.y,
      uOrderedFogParamsA.x, uOrderedFogParamsA.y, uOrderedFogParamsA.z, uOrderedFogParamsA.w,
      uOrderedFogParamsC.x, uOrderedFogParamsC.y,
      uOrderedFogParamsC.w, uOrderedFogBackground
    );
    float fogCoverage = orderedFogMixedCoverage(
      fogEval.y, uOrderedFogParamsB.x, fogThreshold, fogStrength
    );
    vec4 fogPremultIn = vec4(litFinalColor * effAlpha, effAlpha);
    vec4 fogPremultOut = orderedFogCompositePremultiplied(
      fogPremultIn, uOrderedFogTint, fogCoverage, uOrderedFogAlphaPolicy
    );
    litFinalColor = fogPremultOut.a > 1e-9
      ? fogPremultOut.rgb / fogPremultOut.a
      : uOrderedFogTint;
    effAlpha = fogPremultOut.a;
  }
  // R07 local-fog branch (opt-in): depth-clipped bank/shaft march
  // along the camera ray (localFogEvaluateRay: at most the packed
  // sample budget, analytic midpoint fallback when exhausted or the
  // tier is analytic; lamp-bound sources gate by evaluated cone ×
  // R08 shadow visibility, exactly 0 outside the cone/behind an
  // occluder). Ordered coverage reuses the R06 mixed-coverage helper
  // on a logical-screen Bayer cell (R06 cell size when R06 is active,
  // else 2px; the CPU path accepts world-cell thresholds too — see
  // localFogVolumes.ts). Composition is premultiplied with alpha
  // preserved. Inactive: litFinalColor/effAlpha above are the
  // verbatim legacy/R05/R06 result.
  if (uLocalFogActive > 0.5) {
    vec3 lfToSurface = vWorldPosition - cameraPosition;
    float lfDepth = length(lfToSurface);
    vec3 lfDir = lfDepth > 1e-9 ? lfToSurface / lfDepth : vec3(0.0, 1.0, 0.0);
    float lfRatio = clamp(uLocalFogPixelRatio, 0.05, 16.0);
    vec2 lfLogical = gl_FragCoord.xy / lfRatio;
    float lfLogicalY = uLocalFogScreenHeight > 0.5
      ? (uLocalFogScreenHeight - lfLogical.y)
      : lfLogical.y;
    float lfCellPx = uOrderedFogActive > 0.5
      ? clamp(uOrderedFogParamsB.z, 1.0, 16.0)
      : 2.0;
    vec2 lfCell = floor(vec2(lfLogical.x, lfLogicalY) / lfCellPx) + vec2(1.0, 2.0);
    float lfThreshold = orderedFogBayer4(lfCell);
    vec4 lfEval = localFogEvaluateRay(
      cameraPosition, lfDir, 0.0, lfDepth, uLocalFogTime);
    float lfContinuous = clamp(1.0 - lfEval.x, 0.0, 1.0);
    float lfMixed = orderedFogMixedCoverage(
      lfContinuous, uLocalFogParamsA.z, lfThreshold, uLocalFogParamsA.w);
    float lfScale = lfContinuous > 1e-9 ? lfMixed / lfContinuous : 0.0;
    vec3 lfPremult = litFinalColor * effAlpha * (1.0 - lfMixed)
      + lfEval.yzw * lfScale * effAlpha;
    litFinalColor = effAlpha > 1e-9
      ? lfPremult / effAlpha
      : lfEval.yzw * lfScale;
  }
  gl_FragColor = vec4(litFinalColor, effAlpha);

  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`

export interface DitheredLightingMaterialOptions {
  name: string
  /** Linear-space colour; convert document sRGB bytes before calling. */
  color: THREE.Color
  /** Linear-space emissive added after shading (M2); defaults to black. */
  emissive?: THREE.Color
  /** Linear map tint multiplied into the sampled map once (M3); defaults to identity. */
  mapTint?: THREE.Color
  /** Explicit alpha mode (M4): 0 unspecified (legacy), 1 OPAQUE, 2 MASK, 3 BLEND. */
  alphaMode?: 0 | 1 | 2 | 3
  /** MASK cutoff (M4); used only when alphaMode is 2. */
  alphaCutoff?: number
  /** Depth-write flag (M4 BLEND passes false); defaults to three's true. */
  depthWrite?: boolean
  /** Physical metallic factor (M03) in [0,1]; defaults to matte 0. */
  metallic?: number
  /** Physical roughness factor (M03) in [0,1]; defaults to matte 1. */
  roughness?: number
  opacity: number
  transparent: boolean
  texture: THREE.Texture | null
  /**
   * Optional linear tangent-space normal texture (7t3.1). Sampled as raw
   * data — never sRGB-decoded. Null keeps the flat geometric path.
   */
  normalTexture?: THREE.Texture | null
  /** Authored normal strength in [0, 4]; applied once in the shader. */
  normalStrength?: number
  lighting: DitheredLightingState
  /** Shared preview state; defaults to a private disabled state. */
  vertexSnap?: VertexSnapState
  /**
   * Per-part D02 rest transform uniforms. Callers building one material per
   * part must pass that part's own instance (isolated per part); omitted
   * binds a private identity rest transform.
   */
  restTransform?: RestTransformUniforms
  /**
   * R05 per-material cinematic overrides (emissive bypass default
   * true, local-light isolation default false, bands/strength
   * inherit the scene record). Only read when the shared cinematic
   * branch is active; omitted binds the documented defaults.
   */
  cinematic?: CinematicMaterialOverride
  /**
   * R09 per-material contact/AO overrides (enabled default true,
   * weights default 1). Only read when the shared contact/AO branch
   * is active; omitted binds the documented defaults. Host feeding
   * from overlay material lanes is deferred (same status as the
   * cinematic override above — see evidence 3.25).
   */
  contactAO?: ContactAOMaterialOverride
}

function readTexturePixelSize(texture: THREE.Texture | null): THREE.Vector2 {
  const image = texture?.image as
    | { width?: number; height?: number }
    | null
    | undefined
  const width = positiveDimension(image?.width ?? 1)
  const height = positiveDimension(image?.height ?? 1)
  return new THREE.Vector2(width, height)
}

/** Build the viewport-only model material for one document appearance. */
export function createDitheredLightingMaterial(
  options: DitheredLightingMaterialOptions,
): THREE.ShaderMaterial {
  const vertexSnap = options.vertexSnap ?? createVertexSnapState(false)
  const restTransform = options.restTransform ?? createRestTransformUniforms()
  const uniforms: Record<string, THREE.IUniform> = {
    uColor: { value: options.color },
    uEmissive: { value: options.emissive ?? new THREE.Color(0, 0, 0) },
    uMapTint: { value: options.mapTint ?? new THREE.Color(1, 1, 1) },
    uAlphaMode: { value: options.alphaMode ?? 0 },
    uAlphaCutoff: { value: options.alphaCutoff ?? 0.5 },
    uOpacity: { value: options.opacity },
    uLightDirection: options.lighting.uLightDirection,
    uDirectionSpaceCamera: options.lighting.uDirectionSpaceCamera,
    uAmbientFloor: options.lighting.uAmbientFloor,
    uAmbientColor: options.lighting.uAmbientColor,
    uAmbientIntensity: options.lighting.uAmbientIntensity,
    uDirectionalColor: options.lighting.uDirectionalColor,
    uDirectionalIntensity: options.lighting.uDirectionalIntensity,
    uPointColors: options.lighting.uPointColors,
    uPointPositions: options.lighting.uPointPositions,
    uPointParams: options.lighting.uPointParams,
    uTypedColors: options.lighting.uTypedColors,
    uTypedPositions: options.lighting.uTypedPositions,
    uTypedDirections: options.lighting.uTypedDirections,
    uTypedRights: options.lighting.uTypedRights,
    uTypedUps: options.lighting.uTypedUps,
    uTypedParams: options.lighting.uTypedParams,
    uTypedMeta: options.lighting.uTypedMeta,
    uTypedDirColors: options.lighting.uTypedDirColors,
    uTypedDirDirections: options.lighting.uTypedDirDirections,
    uTypedDirParams: options.lighting.uTypedDirParams,
    // R08 shared shadow uniforms (same objects for every material).
    uSpotShadowMap: options.lighting.uSpotShadowMap,
    uSpotShadowActive: options.lighting.uSpotShadowActive,
    uSpotShadowSlot: options.lighting.uSpotShadowSlot,
    uSpotShadowStrength: options.lighting.uSpotShadowStrength,
    uSpotShadowParams: options.lighting.uSpotShadowParams,
    uSpotShadowBias: options.lighting.uSpotShadowBias,
    // R06 shared fog uniforms (same objects for every material).
    uOrderedFogActive: options.lighting.uOrderedFogActive,
    uOrderedFogTint: options.lighting.uOrderedFogTint,
    uOrderedFogParamsA: options.lighting.uOrderedFogParamsA,
    uOrderedFogParamsB: options.lighting.uOrderedFogParamsB,
    uOrderedFogParamsC: options.lighting.uOrderedFogParamsC,
    uOrderedFogDrift: options.lighting.uOrderedFogDrift,
    uOrderedFogAnchor: options.lighting.uOrderedFogAnchor,
    uOrderedFogAlphaPolicy: options.lighting.uOrderedFogAlphaPolicy,
    uOrderedFogBackground: options.lighting.uOrderedFogBackground,
    uOrderedFogScreenHeight: options.lighting.uOrderedFogScreenHeight,
    uOrderedFogPixelRatio: options.lighting.uOrderedFogPixelRatio,
    uOrderedFogTime: options.lighting.uOrderedFogTime,
    // R07 shared local-fog uniforms (same objects for every material).
    uLocalFogActive: options.lighting.uLocalFogActive,
    uLocalFogCount: options.lighting.uLocalFogCount,
    uLocalFogParamsA: options.lighting.uLocalFogParamsA,
    uLocalFogCenterDensity: options.lighting.uLocalFogCenterDensity,
    uLocalFogAxisSoftness: options.lighting.uLocalFogAxisSoftness,
    uLocalFogShape: options.lighting.uLocalFogShape,
    uLocalFogQuat: options.lighting.uLocalFogQuat,
    uLocalFogTintKind: options.lighting.uLocalFogTintKind,
    uLocalFogNoiseLampSlot: options.lighting.uLocalFogNoiseLampSlot,
    uLocalFogDriftRange: options.lighting.uLocalFogDriftRange,
    uLocalFogLampCos: options.lighting.uLocalFogLampCos,
    uLocalFogLampPosition: options.lighting.uLocalFogLampPosition,
    uLocalFogLampDirection: options.lighting.uLocalFogLampDirection,
    uLocalFogScreenHeight: options.lighting.uLocalFogScreenHeight,
    uLocalFogPixelRatio: options.lighting.uLocalFogPixelRatio,
    uLocalFogTime: options.lighting.uLocalFogTime,
    // R10 shared seeded-particle scalars (same objects; declarations
    // only in this surface program — no particle branch in `main`).
    uSeededParticlesParams: options.lighting.uSeededParticlesParams,
    uSeededParticlesFrame: options.lighting.uSeededParticlesFrame,
    // R09 shared contact/AO uniforms (same objects for every material)
    // + per-material overrides resolved once at build (defaults 1).
    uContactAOActive: options.lighting.uContactAOActive,
    uContactAOParamsA: options.lighting.uContactAOParamsA,
    uContactAOParamsB: options.lighting.uContactAOParamsB,
    uContactAOScreenEnabled: options.lighting.uContactAOScreenEnabled,
    uContactAOBakedEnabled: options.lighting.uContactAOBakedEnabled,
    uContactAOFieldTex: options.lighting.uContactAOFieldTex,
    uContactAOFieldSize: options.lighting.uContactAOFieldSize,
    uContactAOViewportSize: options.lighting.uContactAOViewportSize,
    uContactAOBakedFactor: options.lighting.uContactAOBakedFactor,
    uContactAOContactFactors: options.lighting.uContactAOContactFactors,
    uContactAOPointContactFactors: options.lighting.uContactAOPointContactFactors,
    uContactAODirectionalContact: options.lighting.uContactAODirectionalContact,
    uContactAOMaterialEnabled: {
      value: options.contactAO?.enabled === false ? 0 : 1,
    },
    uContactAOMaterialAmbientWeight: {
      value:
        options.contactAO?.ambientWeight !== undefined &&
        Number.isFinite(options.contactAO.ambientWeight)
          ? Math.min(1, Math.max(0, options.contactAO.ambientWeight))
          : 1,
    },
    uContactAOMaterialBakeWeight: {
      value:
        options.contactAO?.bakeWeight !== undefined &&
        Number.isFinite(options.contactAO.bakeWeight)
          ? Math.min(1, Math.max(0, options.contactAO.bakeWeight))
          : 1,
    },
    uNormalStrength: {
      value:
        typeof options.normalStrength === 'number' &&
        Number.isFinite(options.normalStrength)
          ? Math.min(4, Math.max(0, options.normalStrength))
          : 0,
    },
    uBandCount: { value: DITHER_BAND_COUNT },
    uMetallic: {
      value:
        typeof options.metallic === 'number' && Number.isFinite(options.metallic)
          ? Math.min(1, Math.max(0, options.metallic))
          : 0,
    },
    uRoughness: {
      value:
        typeof options.roughness === 'number' && Number.isFinite(options.roughness)
          ? Math.min(1, Math.max(0, options.roughness))
          : 1,
    },
    uDitherEnabled: options.lighting.uDitherEnabled,
    uContinuousLighting: options.lighting.uContinuousLighting,
    uGrainProfileActive: options.lighting.uGrainProfileActive,
    uGrainBands: options.lighting.uGrainBands,
    uGrainStrength: options.lighting.uGrainStrength,
    uGrainCellPx: options.lighting.uGrainCellPx,
    uGrainProjectionScale: options.lighting.uGrainProjectionScale,
    uGrainLogicalHeight: options.lighting.uGrainLogicalHeight,
    uGrainOrthographic: options.lighting.uGrainOrthographic,
    uGrainFrameValid: options.lighting.uGrainFrameValid,
    // R05 shared tone uniforms (same objects for every material) +
    // per-material overrides resolved once at build (sentinels:
    // MatBands 0 / MatStrength -1 inherit the scene record).
    uCinematicActive: options.lighting.uCinematicActive,
    uCinematicBlackPoint: options.lighting.uCinematicBlackPoint,
    uCinematicShadowFloor: options.lighting.uCinematicShadowFloor,
    uCinematicExposure: options.lighting.uCinematicExposure,
    uCinematicShoulder: options.lighting.uCinematicShoulder,
    uCinematicBands: options.lighting.uCinematicBands,
    uCinematicStrength: options.lighting.uCinematicStrength,
    uCinematicCellPx: options.lighting.uCinematicCellPx,
    uCinematicRestCellSize: options.lighting.uCinematicRestCellSize,
    uCinematicAnchor: options.lighting.uCinematicAnchor,
    uCinematicLocalCoupling: options.lighting.uCinematicLocalCoupling,
    uCinematicScreenHeight: options.lighting.uCinematicScreenHeight,
    uCinematicPixelRatio: options.lighting.uCinematicPixelRatio,
    uCinematicEmissiveBypass: {
      value: options.cinematic?.emissiveBypass === false ? 0 : 1,
    },
    uCinematicLocalIsolation: {
      value: options.cinematic?.localLightIsolation === true ? 1 : 0,
    },
    uCinematicMatBands: {
      value:
        options.cinematic?.bands !== undefined &&
        Number.isFinite(options.cinematic.bands)
          ? Math.min(32, Math.max(2, Math.round(options.cinematic.bands)))
          : 0,
    },
    uCinematicMatStrength: {
      value:
        options.cinematic?.strength !== undefined &&
        Number.isFinite(options.cinematic.strength)
          ? Math.min(1, Math.max(0, options.cinematic.strength))
          : -1,
    },
    uRestMatrix: restTransform.uRestMatrix,
    uRestNormalMatrix: restTransform.uRestNormalMatrix,
    uTextureSize: { value: readTexturePixelSize(options.texture) },
    uSolidCellScale: { value: SOLID_DITHER_CELLS_PER_UNIT },
    uVertexSnapEnabled: vertexSnap.uVertexSnapEnabled,
    uVertexSnapAspect: vertexSnap.uVertexSnapAspect,
    uVertexSnapGridLines: vertexSnap.uVertexSnapGridLines,
  }

  const defines: Record<string, string> = {}
  if (options.texture !== null) {
    uniforms.uMap = { value: options.texture }
    defines.USE_MAP = ''
  }
  if (options.normalTexture !== null && options.normalTexture !== undefined) {
    uniforms.uNormalMap = { value: options.normalTexture }
    defines.USE_NORMAL_MAP = ''
  }

  const material = new THREE.ShaderMaterial({
    name: options.name,
    uniforms,
    vertexShader: VERTEX_SHADER,
    fragmentShader: FRAGMENT_SHADER,
    defines,
    transparent: options.transparent,
    ...(options.depthWrite === undefined ? {} : { depthWrite: options.depthWrite }),
  })
  // D03 grazing fade uses dFdx/dFdy — core GLSL in WebGL2 (the supported
  // viewport/capture context); no extension flag exists or is needed there.

  // Keep the familiar Material fields in sync for callers that inspect them.
  material.opacity = options.opacity

  return material
}

/**
 * Optional glow (M10): capped reduced-resolution bloom over captured
 * RGBA bytes for bright surfaces. Disabled by default (absent/false
 * presentation glow = legacy byte-identical frames); alpha is always
 * preserved and unavailable targets are reported, never recoloured.
 */
export const GLOW_LUMINANCE_THRESHOLD = 0.6
export const GLOW_STRENGTH = 0.75
export const GLOW_DOWNSAMPLE = 4
export const GLOW_MAX_RESOLUTION = 128
export const GLOW_BLUR_RADIUS = 2
export const GLOW_MIN_DIMENSION = 4

export interface GlowPassReport {
  readonly requested: true
  readonly applied: boolean
  readonly reason?: string
}

/** Effective glow toggle: absent/false presentation glow = legacy off. */
export function resolveGlowEnabled(
  presentation: ProjectPresentation | undefined,
): boolean {
  return presentation?.glow === true
}

/**
 * Apply the bounded bloom in place over packed RGBA bytes (any row
 * order; the blur is symmetric). Bright-pass (luminance above the
 * threshold) is box-downsampled by at least GLOW_DOWNSAMPLE (capped at
 * GLOW_MAX_RESOLUTION on the long side), separable-box-blurred, then
 * bilinearly upsampled and added over the base RGB. Alpha bytes are
 * never modified. Targets below GLOW_MIN_DIMENSION report
 * `target-too-small` and stay untouched.
 */
export function applyGlowPass(
  rgba: Uint8Array,
  width: number,
  height: number,
): GlowPassReport {
  if (width < GLOW_MIN_DIMENSION || height < GLOW_MIN_DIMENSION) {
    return { requested: true, applied: false, reason: 'target-too-small' }
  }
  if (rgba.length !== width * height * 4) {
    throw new RangeError(
      `Glow pass buffer length ${rgba.length} does not match ${width}x${height} RGBA.`,
    )
  }
  const factor = Math.max(
    GLOW_DOWNSAMPLE,
    Math.ceil(Math.max(width, height) / GLOW_MAX_RESOLUTION),
  )
  const lowWidth = Math.ceil(width / factor)
  const lowHeight = Math.ceil(height / factor)
  const bright = new Float32Array(lowWidth * lowHeight * 3)
  for (let ly = 0; ly < lowHeight; ly++) {
    for (let lx = 0; lx < lowWidth; lx++) {
      let r = 0
      let g = 0
      let b = 0
      let count = 0
      const y0 = ly * factor
      const x0 = lx * factor
      const y1 = Math.min(height, y0 + factor)
      const x1 = Math.min(width, x0 + factor)
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * width + x) * 4
          const sr = rgba[i] / 255
          const sg = rgba[i + 1] / 255
          const sb = rgba[i + 2] / 255
          const lum = 0.2126 * sr + 0.7152 * sg + 0.0722 * sb
          const excess = Math.min(
            1,
            Math.max(0, (lum - GLOW_LUMINANCE_THRESHOLD) / (1 - GLOW_LUMINANCE_THRESHOLD)),
          )
          r += sr * excess
          g += sg * excess
          b += sb * excess
          count++
        }
      }
      const o = (ly * lowWidth + lx) * 3
      bright[o] = count === 0 ? 0 : r / count
      bright[o + 1] = count === 0 ? 0 : g / count
      bright[o + 2] = count === 0 ? 0 : b / count
    }
  }
  // Separable box blur (horizontal then vertical), edge-clamped.
  const blurred = new Float32Array(bright)
  const tmp = new Float32Array(bright.length)
  const radius = GLOW_BLUR_RADIUS
  for (let y = 0; y < lowHeight; y++) {
    for (let x = 0; x < lowWidth; x++) {
      let r = 0
      let g = 0
      let b = 0
      let n = 0
      for (let k = -radius; k <= radius; k++) {
        const cx = Math.min(lowWidth - 1, Math.max(0, x + k))
        const o = (y * lowWidth + cx) * 3
        r += bright[o]; g += bright[o + 1]; b += bright[o + 2]; n++
      }
      const o = (y * lowWidth + x) * 3
      tmp[o] = r / n; tmp[o + 1] = g / n; tmp[o + 2] = b / n
    }
  }
  for (let y = 0; y < lowHeight; y++) {
    for (let x = 0; x < lowWidth; x++) {
      let r = 0
      let g = 0
      let b = 0
      let n = 0
      for (let k = -radius; k <= radius; k++) {
        const cy = Math.min(lowHeight - 1, Math.max(0, y + k))
        const o = (cy * lowWidth + x) * 3
        r += tmp[o]; g += tmp[o + 1]; b += tmp[o + 2]; n++
      }
      const o = (y * lowWidth + x) * 3
      blurred[o] = r / n; blurred[o + 1] = g / n; blurred[o + 2] = b / n
    }
  }
  // Bilinear upsample + additive composite; alpha untouched.
  const sample = (fx: number, fy: number, channel: number): number => {
    const x0 = Math.min(lowWidth - 1, Math.max(0, Math.floor(fx)))
    const y0 = Math.min(lowHeight - 1, Math.max(0, Math.floor(fy)))
    const x1 = Math.min(lowWidth - 1, x0 + 1)
    const y1 = Math.min(lowHeight - 1, y0 + 1)
    const tx = Math.min(1, Math.max(0, fx - x0))
    const ty = Math.min(1, Math.max(0, fy - y0))
    const c = (xx: number, yy: number) => blurred[(yy * lowWidth + xx) * 3 + channel]
    return (
      c(x0, y0) * (1 - tx) * (1 - ty) +
      c(x1, y0) * tx * (1 - ty) +
      c(x0, y1) * (1 - tx) * ty +
      c(x1, y1) * tx * ty
    )
  }
  for (let y = 0; y < height; y++) {
    const fy = (y + 0.5) / factor - 0.5
    for (let x = 0; x < width; x++) {
      const fx = (x + 0.5) / factor - 0.5
      const i = (y * width + x) * 4
      for (let channel = 0; channel < 3; channel++) {
        const add = sample(fx, fy, channel) * GLOW_STRENGTH * 255
        if (add > 0) {
          rgba[i + channel] = Math.min(255, rgba[i + channel] + Math.round(add))
        }
      }
    }
  }
  return { requested: true, applied: true }
}

// ---------------------------------------------------------------------------
// Sky background pass (3.29, C3 from 3.17): orderedFogBackground consumer
// ---------------------------------------------------------------------------

/**
 * Marker kept in the background fragment source so headless checks can
 * identify the program (separate from the surface marker).
 */
export const ORDERED_FOG_BACKGROUND_SHADER_MARKER =
  'LOWPOLY_ORDERED_FOG_BACKGROUND_ACTIVE'

/**
 * Clip-space vertex shader for the background pass. `PlaneGeometry(2, 2)`
 * positions are already in NDC; the mesh matrix is ignored, so no camera
 * transform, scene pivot or document hierarchy can move the fullscreen quad.
 */
export const ORDERED_FOG_BACKGROUND_VERTEX_SHADER = /* glsl */ `
varying vec2 vOrderedFogBackgroundNdc;
void main() {
  vOrderedFogBackgroundNdc = position.xy;
  gl_Position = vec4(position.xy, 0.999999, 1.0);
}
`

/**
 * Per-empty-pixel background pass shader: reconstructs the frustum ray
 * (perspective or orthographic) from the real camera's inverse projection
 * and world matrix, derives the ordered-fog cell (screen anchor: logical
 * pixel grid with the same DPR/top-left flip as the surface shader; world
 * anchor: sky-distance world point projected on the camera-facing plane
 * with derivative footprint fade), evaluates the analytic sky ray at
 * `skyDistance` (`depthMeters = -1`), and composites over the host's clear
 * colour with `orderedFogBackground` (over semantics, alpha = coverage on
 * a transparent clear). Runs with `depthTest: false`, `depthWrite: false`
 * and `NoBlending` before the opaque pass, so it only paints empty-depth
 * pixels and never changes document geometry, depth or opaque shading.
 *
 * Under `backgroundPolicy: 'clear'` (default) the host keeps this mesh
 * invisible: the flat clear path is byte-identical to before. No frame
 * counter, wall clock or randomness exists here — drift is explicit
 * `uOrderedFogTime` only, so repeat seeks are bit-identical.
 */
export const ORDERED_FOG_BACKGROUND_FRAGMENT_SHADER = /* glsl */ `
// ${ORDERED_FOG_BACKGROUND_SHADER_MARKER} (3.29)
${ORDERED_FOG_GLSL}

uniform vec4 uOrderedFogBackgroundClear;
uniform mat4 uOrderedFogBackgroundInvProjection;
uniform mat4 uOrderedFogBackgroundCameraWorld;
uniform vec3 uOrderedFogBackgroundCameraPosition;
varying vec2 vOrderedFogBackgroundNdc;

void main() {
  vec4 background = uOrderedFogBackgroundClear;
  if (uOrderedFogActive > 0.5 && uOrderedFogBackground > 0.5) {
    vec4 nearView = uOrderedFogBackgroundInvProjection
      * vec4(vOrderedFogBackgroundNdc, -1.0, 1.0);
    vec4 farView = uOrderedFogBackgroundInvProjection
      * vec4(vOrderedFogBackgroundNdc, 1.0, 1.0);
    vec3 viewDir = farView.xyz / farView.w - nearView.xyz / nearView.w;
    vec3 worldDir = normalize(mat3(uOrderedFogBackgroundCameraWorld) * viewDir);
    float fogStrength = clamp(uOrderedFogParamsB.y, 0.0, 1.0);
    vec2 fogCell;
    if (uOrderedFogAnchor > 0.5) {
      float skyDistance = max(uOrderedFogParamsC.w, 0.0);
      vec3 skyWorld = uOrderedFogBackgroundCameraPosition + worldDir * skyDistance;
      vec3 nAbs = abs(normalize(worldDir));
      vec2 projected;
      vec2 derivX;
      vec2 derivY;
      if (nAbs.x >= nAbs.y && nAbs.x >= nAbs.z) {
        projected = skyWorld.zy;
        derivX = dFdx(projected);
        derivY = dFdy(projected);
      } else if (nAbs.y >= nAbs.z) {
        projected = skyWorld.xz;
        derivX = dFdx(projected);
        derivY = dFdy(projected);
      } else {
        projected = skyWorld.xy;
        derivX = dFdx(projected);
        derivY = dFdy(projected);
      }
      float worldCell = clamp(uOrderedFogParamsB.w, 1e-6, 10.0);
      vec2 fogPlane = projected - uOrderedFogDrift * uOrderedFogTime;
      fogCell = floor(fogPlane / worldCell) + vec2(1.0, 2.0);
      float footprint = sqrt(abs(derivX.x * derivY.y - derivX.y * derivY.x));
      float pixelsPerCell = footprint > 1e-12 ? worldCell / footprint : 1e9;
      fogStrength *= smoothstep(1.0, 2.0, pixelsPerCell);
    } else {
      float fogPixelRatio = clamp(uOrderedFogPixelRatio, 0.05, 16.0);
      vec2 fogLogical = gl_FragCoord.xy / fogPixelRatio;
      float fogLogicalY = uOrderedFogScreenHeight > 0.5
        ? (uOrderedFogScreenHeight - fogLogical.y)
        : fogLogical.y;
      vec2 fogPlane = vec2(fogLogical.x, fogLogicalY)
        - uOrderedFogDrift * uOrderedFogTime;
      fogCell = floor(fogPlane / clamp(uOrderedFogParamsB.z, 1.0, 16.0))
        + vec2(1.0, 2.0);
    }
    // Zero-length sky interval (skyDistance <= clearDistance) leaves the
    // clear colour/alpha untouched, matching applyOrderedFogToBackground's
    // short-circuit (including the straight-RGB definition at alpha 0).
    float skyLength = max(uOrderedFogParamsC.w - max(uOrderedFogParamsA.z, 0.0), 0.0);
    if (skyLength > 0.0) {
      float fogThreshold = orderedFogBayer4(fogCell);
      vec4 fogEval = orderedFogEvaluate(
        -1.0,
        uOrderedFogBackgroundCameraPosition.y,
        worldDir.y,
        uOrderedFogParamsA.x, uOrderedFogParamsA.y,
        uOrderedFogParamsA.z, uOrderedFogParamsA.w,
        uOrderedFogParamsC.x, uOrderedFogParamsC.y,
        uOrderedFogParamsC.w, 1.0
      );
      float fogCoverage = orderedFogMixedCoverage(
        fogEval.y, uOrderedFogParamsB.x, fogThreshold, fogStrength
      );
      background = orderedFogBackground(
        uOrderedFogBackgroundClear, uOrderedFogTint, fogCoverage, 1.0
      );
    }
  }
  gl_FragColor = background;
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`

/** True only when an active ordered-fog record opts into `'sky'`. */
export function orderedFogBackgroundPassActive(
  state: DitheredLightingState,
): boolean {
  return (
    state.uOrderedFogActive.value > 0.5 &&
    state.uOrderedFogBackground.value > 0.5
  )
}

export interface OrderedFogBackgroundPass {
  /** Fullscreen clear-plane mesh; attach to the host scene as a sibling of document roots. */
  readonly mesh: THREE.Mesh
  readonly material: THREE.ShaderMaterial
  /** Sync pass-local uniforms and mesh visibility from the live camera and clear colour. */
  sync(
    camera: THREE.Camera,
    clearRgb: THREE.Color,
    clearAlpha: number,
  ): boolean
  dispose(): void
}

/**
 * Build one shared-uniform background pass for a lighting state. The material
 * references the very same uniform objects as every surface material, so
 * `setRig`/`setOrderedFogTime`/`setOrderedFogScreenHeight`/pixel-ratio pushes
 * are consumed with no extra per-frame uniform copy. Only the four pass-local
 * uniforms (clear RGBA, inverse projection, camera world matrix, camera
 * position) are written by {@link OrderedFogBackgroundPass.sync}.
 */
export function createOrderedFogBackgroundPass(
  state: DitheredLightingState,
): OrderedFogBackgroundPass {
  const geometry = new THREE.PlaneGeometry(2, 2)
  const clear = new THREE.Vector4(0, 0, 0, 0)
  const invProjection = new THREE.Matrix4()
  const cameraWorld = new THREE.Matrix4()
  const cameraPosition = new THREE.Vector3()
  const material = new THREE.ShaderMaterial({
    name: 'OrderedFogBackgroundPass',
    vertexShader: ORDERED_FOG_BACKGROUND_VERTEX_SHADER,
    fragmentShader: ORDERED_FOG_BACKGROUND_FRAGMENT_SHADER,
    uniforms: {
      // Shared R06 uniforms (same objects, never copied).
      uOrderedFogActive: state.uOrderedFogActive,
      uOrderedFogTint: state.uOrderedFogTint,
      uOrderedFogParamsA: state.uOrderedFogParamsA,
      uOrderedFogParamsB: state.uOrderedFogParamsB,
      uOrderedFogParamsC: state.uOrderedFogParamsC,
      uOrderedFogDrift: state.uOrderedFogDrift,
      uOrderedFogAnchor: state.uOrderedFogAnchor,
      uOrderedFogBackground: state.uOrderedFogBackground,
      uOrderedFogScreenHeight: state.uOrderedFogScreenHeight,
      uOrderedFogPixelRatio: state.uOrderedFogPixelRatio,
      uOrderedFogTime: state.uOrderedFogTime,
      // Pass-local frame inputs.
      uOrderedFogBackgroundClear: { value: clear },
      uOrderedFogBackgroundInvProjection: { value: invProjection },
      uOrderedFogBackgroundCameraWorld: { value: cameraWorld },
      uOrderedFogBackgroundCameraPosition: { value: cameraPosition },
    },
    depthTest: false,
    depthWrite: false,
    transparent: false,
    blending: THREE.NoBlending,
    side: THREE.DoubleSide,
  })
  const mesh = new THREE.Mesh(geometry, material)
  mesh.name = 'OrderedFogBackgroundPass'
  mesh.frustumCulled = false
  mesh.matrixAutoUpdate = false
  mesh.renderOrder = -1e6
  mesh.visible = false
  let disposed = false
  return {
    mesh,
    material,
    sync(camera, clearRgb, clearAlpha): boolean {
      if (disposed) return false
      const active = orderedFogBackgroundPassActive(state)
      if (!active) {
        mesh.visible = false
        return false
      }
      camera.updateMatrixWorld()
      const inverse = camera.projectionMatrixInverse
      if (!inverse.elements.every(Number.isFinite)) {
        mesh.visible = false
        return false
      }
      const a = Number.isFinite(clearAlpha)
        ? Math.min(1, Math.max(0, clearAlpha))
        : 0
      clear.set(
        Number.isFinite(clearRgb.r) ? clearRgb.r : 0,
        Number.isFinite(clearRgb.g) ? clearRgb.g : 0,
        Number.isFinite(clearRgb.b) ? clearRgb.b : 0,
        a,
      )
      invProjection.copy(inverse)
      cameraWorld.copy(camera.matrixWorld)
      cameraPosition.setFromMatrixPosition(camera.matrixWorld)
      mesh.visible = true
      return true
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      mesh.visible = false
      mesh.parent?.remove(mesh)
      geometry.dispose()
      material.dispose()
    },
  }
}
