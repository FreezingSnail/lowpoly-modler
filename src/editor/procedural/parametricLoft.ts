/**
 * S02: parametric loft builder for the `profileMode: 'parametric'` variant
 * of `loft-profile`.
 *
 * Pure geometry beside `controlSurface.ts` / `superellipsoid.ts`: counts
 * and the indexed mesh consume the same normalized spec, and the part is
 * built through the shared `generatedMesh` gate so the result is an
 * ordinary editable native part (deterministic element ids, topology
 * checks, one undo in the planner). The legacy explicit-station loft in
 * `primitives.ts` is untouched; this module only serves the parametric
 * variant.
 *
 * Sections (design S02): 2-32 stations at strictly increasing `at`
 * positions. Each station is an ellipse/superellipse section: full
 * `width` plus either full `height` or distinct `upperHeight` /
 * `lowerHeight`, an optional `exponent` in [0.25, 4] (default 1; an
 * `ellipse` is exponent 1), and optional `offsetX` / `offsetY` /
 * `rotationDegrees` acting in the section plane after the loop is
 * sampled. Ring point j (of `segments`, 3-32) at angle theta =
 * 2*pi*j/segments is
 *
 *   u = sp(cos theta, exponent) * width / 2
 *   v = sp(sin theta, exponent) * (sin theta >= 0 ? upperHeight : lowerHeight) / 2
 *
 * with the signed power `sp` snapping near-axis trig values to zero
 * (reused from `superellipsoid.ts`), then rotated by `rotationDegrees`
 * (degrees, counter-clockwise in the section plane) and translated by
 * the offsets. Increasing angle is CCW in (u, v).
 *
 * Interpolation (design D02 + S02): authored section loops are sampled
 * once, then corresponding points are interpolated across stations with
 * the D02 profile helpers at normalized station positions
 * (at - at0) / (atN - at0): `linear`, `smooth` (3u^2-2u^3),
 * `catmull-rom` (cubic Hermite, centered secants), or `bezier` (cubic
 * Bernstein from each station's numeric `out` section and the next
 * station's `in` section, which carry the same cross-section fields,
 * excluding `at` and nested handles). Unlike sections (ellipse vs
 * superellipse, different exponents/heights) interpolate by
 * corresponding point index. `subdivisions` is one positive integer per
 * gap or one integer applied to every gap; total axial intervals are
 * 1-256 (design B) and every shared boundary is evaluated once
 * (`sampleVectorProfile` schedule + `stationSchedule`).
 *
 * Dimensions are checked AFTER interpolation: every sampled ring must
 * be finite, span positive width and height in the section plane, and
 * keep positive signed area (CCW). A Catmull-Rom or Bézier overshoot
 * that drives an interpolated width/height nonpositive (or inverts a
 * ring) rejects even when every authored dimension is positive.
 *
 * Placement: section coordinates (u, v, at) map cyclically to the part
 * axes — Z: (u, v, at), X: (at, u, v), Y: (v, at, u) — so the abstract
 * winding is orientation-preserving on every axis: side cells use the
 * legacy band loop [ring_i[j], ring_i[next], ring_{i+1}[next],
 * ring_{i+1}[j]] (outward for CCW rings), the start cap is the reversed
 * ring loop and the end cap the forward ring loop. Side cells go
 * through the S01 joiner ({@link buildSurfaceCellFaces}): planar cells
 * stay native quads, nonplanar cells split along corners 0-2.
 *
 * Counts are exact arithmetic and preflighted BEFORE interpolation:
 * rings = totalIntervals + 1, vertices = rings * segments, side cells =
 * totalIntervals * segments, worst-case faces = 2 * sideCells + caps,
 * worst-case corners = 6 * sideCells + caps * segments. The builder
 * refuses grids whose worst-case counts exceed the generated-mesh caps
 * (8192 vertices / 4096 faces / 16384 corners) before sampling. Caps are
 * flat by default (the legacy `caps` flag, default true); `smoothShading`
 * tags side faces only, never the caps. No expression strings are ever
 * interpreted: every field must already be a finite number.
 */

import {
  buildGeneratedPart,
  MAX_GENERATED_MESH_CORNERS,
  MAX_GENERATED_MESH_FACES,
  MAX_GENERATED_MESH_VERTICES,
  type BuildGeneratedPartResult,
  type MeshFaceInput,
  type Triple,
} from '../generatedMesh'
import {
  cloneProceduralRecipes,
  LONGITUDINAL_LOFT_RECIPE_VERSION,
  type Face,
  type LongitudinalLoftRecipeParams,
  type LongitudinalLoftRecipeRecord,
  type LongitudinalLoftSectionParams,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type Rgba,
  type Vec3,
} from '../document'
import {
  annularPartSignature,
  annularRecipeOwnership,
  reconcileFaceAppearance,
  type AnnularRecipePlanErrorCode,
} from './annularRecipe'
import {
  ControlSurfaceError,
  buildSurfaceCellFaces,
} from './controlSurface'
import {
  MAX_AXIAL_INTERVALS,
  MAX_STATION_COUNT,
  MIN_STATION_COUNT,
  ProfileMathError,
  expandSubdivisions,
  sampleVectorProfile,
  stationSchedule,
  validateSubdivisions,
  type InterpolationMode,
  type VectorKnot,
} from './profileMath'
import { signedPower } from './superellipsoid'

export type { Triple }

/** Axis values for the loft direction (design S02); cyclic (u, v, at) maps. */
export const PARAMETRIC_LOFT_AXIS_VALUES = ['x', 'y', 'z'] as const
export type ParametricLoftAxis = (typeof PARAMETRIC_LOFT_AXIS_VALUES)[number]

/** Interpolation modes accepted by the parametric loft (design D02: all four). */
export const PARAMETRIC_LOFT_INTERPOLATION_VALUES = [
  'linear',
  'smooth',
  'catmull-rom',
  'bezier',
] as const
export type ParametricLoftInterpolationMode = InterpolationMode

/** Authored stations per loft (design B station bound, via D02). */
export const MIN_PARAMETRIC_LOFT_STATIONS = MIN_STATION_COUNT
export const MAX_PARAMETRIC_LOFT_STATIONS = MAX_STATION_COUNT

/** Ring points per sampled ring (`segments`), inclusive (design S02). */
export const MIN_PARAMETRIC_LOFT_SEGMENTS = 3
export const MAX_PARAMETRIC_LOFT_SEGMENTS = 32

/** Signed-power exponent range (design D03 bound, reused here). */
export const MIN_PARAMETRIC_LOFT_EXPONENT = 0.25
export const MAX_PARAMETRIC_LOFT_EXPONENT = 4

/** Section shapes: an ellipse is a superellipse with exponent 1. */
export const PARAMETRIC_SECTION_SHAPES = ['ellipse', 'superellipse'] as const
export type ParametricSectionShape = (typeof PARAMETRIC_SECTION_SHAPES)[number]

/** One section's cross-section fields (a station without `at`/handles). */
export interface ParametricSectionInput {
  /** `ellipse` forces exponent 1; defaults to `superellipse`. */
  shape?: ParametricSectionShape
  /** Full section width: finite and > 0. */
  width: number
  /** Full section height: finite and > 0. Mutually exclusive with upper/lower. */
  height?: number
  /** Full height above the section origin: finite and > 0 (with lowerHeight). */
  upperHeight?: number
  /** Full height below the section origin: finite and > 0 (with upperHeight). */
  lowerHeight?: number
  /** Section-plane translation applied after rotation; defaults to 0. */
  offsetX?: number
  /** Section-plane translation applied after rotation; defaults to 0. */
  offsetY?: number
  /** Section-plane rotation in degrees (CCW) after loop sampling; defaults to 0. */
  rotationDegrees?: number
  /** Signed-power exponent in [0.25, 4]; defaults to 1. */
  exponent?: number
}

/** One authored parametric station. */
export interface ParametricStationInput extends ParametricSectionInput {
  /** Axial position: finite, strictly increasing across stations. */
  at: number
  /** Bézier outgoing control section (same fields, excluding `at`/handles). */
  out?: ParametricSectionInput
  /** Bézier incoming control section (same fields, excluding `at`/handles). */
  in?: ParametricSectionInput
}

/** Caller-facing parametric loft dimensions; defaults resolved by normalize. */
export interface ParametricLoftInput {
  /** 2-32 authored sections at strictly increasing `at`. */
  stations: readonly ParametricStationInput[]
  /** Ring points per sampled ring: integer 3..32. */
  segments: number
  /** Loft axis: `x`, `y` or `z`; defaults to `z`. */
  axis?: ParametricLoftAxis
  /** D02 interpolation mode; defaults to `linear`. */
  interpolation?: ParametricLoftInterpolationMode
  /** Intervals per gap: one positive integer, or one per gap. Defaults to 1. */
  subdivisions?: number | readonly number[]
  /** Flat end caps (the legacy flag); defaults to true. */
  caps?: boolean
  /** Tags side faces smooth (caps stay flat); defaults to flat. */
  smoothShading?: boolean
}

/** A section with every default resolved (height split into upper/lower). */
export interface NormalizedParametricSection {
  shape: ParametricSectionShape
  width: number
  upperHeight: number
  lowerHeight: number
  offsetX: number
  offsetY: number
  rotationDegrees: number
  exponent: number
}

/** A normalized station with its normalized Bézier handle sections. */
export interface NormalizedParametricStation extends NormalizedParametricSection {
  at: number
  out?: NormalizedParametricSection
  in?: NormalizedParametricSection
}

/** Parametric loft dimensions with defaults resolved and subdivisions expanded. */
export interface NormalizedParametricLoftSpec {
  stations: NormalizedParametricStation[]
  segments: number
  axis: ParametricLoftAxis
  interpolation: ParametricLoftInterpolationMode
  /** One interval count per station gap. */
  subdivisions: number[]
  caps: boolean
  smoothShading: boolean
  /** Sum of subdivisions (1..256). */
  totalIntervals: number
  /** Sampled rings: totalIntervals + 1. */
  rings: number
}

export type ParametricLoftIssueCode =
  | 'invalid-parametric-station'
  | 'invalid-loft-dimension'
  | 'invalid-loft-axis'
  | 'invalid-loft-interpolation'
  | 'invalid-loft-subdivisions'
  | 'invalid-segments'
  | 'invalid-exponent'
  | 'collapsed-loft-cell'
  | 'reversed-loft-cell'
  | 'invalid-loft-sample'
  | 'expansion-budget-exceeded'

/** Non-throwing station-list validation issue (`field` is DSL-relative). */
export interface ParametricLoftIssue {
  code: ParametricLoftIssueCode
  field: string
  message: string
}

/** Coded builder rejection; the planner maps `code` onto its issue union. */
export class ParametricLoftError extends Error {
  readonly code: ParametricLoftIssueCode
  /** Field the rejection belongs to (`stations`, `segments`, ...). */
  readonly field: string

  constructor(code: ParametricLoftIssueCode, field: string, message: string) {
    super(message)
    this.name = 'ParametricLoftError'
    this.code = code
    this.field = field
  }
}

function fail(code: ParametricLoftIssueCode, field: string, message: string): never {
  throw new ParametricLoftError(code, field, message)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const SECTION_FIELDS = [
  'shape',
  'width',
  'height',
  'upperHeight',
  'lowerHeight',
  'offsetX',
  'offsetY',
  'rotationDegrees',
  'exponent',
] as const

type SectionField = (typeof SECTION_FIELDS)[number]

function validateSection(
  raw: unknown,
  prefix: string,
  allowed: readonly string[],
): ParametricLoftIssue | null {
  if (!isRecord(raw)) {
    return {
      code: 'invalid-parametric-station',
      field: prefix,
      message: `expected ${prefix} to be a section object`,
    }
  }
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      return {
        code: 'invalid-parametric-station',
        field: `${prefix}.${key}`,
        message: `unknown field "${key}" on ${prefix}`,
      }
    }
  }
  // Shape first so an ellipse exponent conflict reads on the exponent.
  let shape: ParametricSectionShape = 'superellipse'
  if ('shape' in raw) {
    if (
      typeof raw.shape !== 'string' ||
      !(PARAMETRIC_SECTION_SHAPES as readonly string[]).includes(raw.shape)
    ) {
      return {
        code: 'invalid-parametric-station',
        field: `${prefix}.shape`,
        message: `expected ${prefix}.shape to be one of ${PARAMETRIC_SECTION_SHAPES.join(', ')}`,
      }
    }
    shape = raw.shape as ParametricSectionShape
  }
  const positive = (field: SectionField): ParametricLoftIssue | null => {
    const value = raw[field]
    if (!isFiniteNumber(value)) {
      return {
        code: 'invalid-parametric-station',
        field: `${prefix}.${field}`,
        message: `expected ${prefix}.${field} to be a finite number greater than 0`,
      }
    }
    if (value <= 0) {
      return {
        code: 'invalid-loft-dimension',
        field: `${prefix}.${field}`,
        message: `expected ${prefix}.${field} to be greater than 0; got ${value}`,
      }
    }
    return null
  }
  const badWidth = positive('width')
  if (badWidth) return badWidth
  const hasHeight = 'height' in raw
  const hasUpper = 'upperHeight' in raw
  const hasLower = 'lowerHeight' in raw
  if (hasHeight && (hasUpper || hasLower)) {
    return {
      code: 'invalid-parametric-station',
      field: `${prefix}.height`,
      message: `expected ${prefix} to carry either height or upperHeight/lowerHeight, not both`,
    }
  }
  if (!hasHeight && !(hasUpper && hasLower)) {
    return {
      code: 'invalid-parametric-station',
      field: `${prefix}.height`,
      message: `expected ${prefix} to carry height, or both upperHeight and lowerHeight`,
    }
  }
  if (hasHeight) {
    const bad = positive('height')
    if (bad) return bad
  } else {
    const badUpper = positive('upperHeight')
    if (badUpper) return badUpper
    const badLower = positive('lowerHeight')
    if (badLower) return badLower
  }
  for (const field of ['offsetX', 'offsetY', 'rotationDegrees'] as const) {
    if (field in raw && !isFiniteNumber(raw[field])) {
      return {
        code: 'invalid-parametric-station',
        field: `${prefix}.${field}`,
        message: `expected ${prefix}.${field} to be a finite number (degrees for rotationDegrees)`,
      }
    }
  }
  if ('exponent' in raw) {
    const exponent = raw.exponent
    if (!isFiniteNumber(exponent)) {
      return {
        code: 'invalid-parametric-station',
        field: `${prefix}.exponent`,
        message: `expected ${prefix}.exponent to be a finite number`,
      }
    }
    if (shape === 'ellipse' && exponent !== 1) {
      return {
        code: 'invalid-parametric-station',
        field: `${prefix}.exponent`,
        message: `ellipse sections have exponent 1; got ${exponent} (use shape "superellipse" for other exponents)`,
      }
    }
    if (
      exponent < MIN_PARAMETRIC_LOFT_EXPONENT ||
      exponent > MAX_PARAMETRIC_LOFT_EXPONENT
    ) {
      return {
        code: 'invalid-exponent',
        field: `${prefix}.exponent`,
        message: `expected ${prefix}.exponent to be in the ${MIN_PARAMETRIC_LOFT_EXPONENT}-${MAX_PARAMETRIC_LOFT_EXPONENT} range; got ${exponent}`,
      }
    }
  }
  return null
}

/**
 * Validate an authored parametric station list without throwing: count
 * 2-32, strictly increasing finite `at`, per-section shape/dimension
 * rules (positive width and height forms, exponent range, finite
 * offsets/rotation), and handle sections carrying the same fields
 * excluding `at` and nested handles. When `interpolation` is `bezier`,
 * every gap must also carry both handle sections. Returns the first
 * issue (DSL-relative `field`, e.g. `stations[1].out.width`) or null.
 */
export function validateParametricStationList(
  stations: unknown,
  interpolation?: ParametricLoftInterpolationMode,
): ParametricLoftIssue | null {
  if (!Array.isArray(stations)) {
    return {
      code: 'invalid-parametric-station',
      field: 'stations',
      message: 'expected stations to be an array of parametric station objects',
    }
  }
  if (
    stations.length < MIN_PARAMETRIC_LOFT_STATIONS ||
    stations.length > MAX_PARAMETRIC_LOFT_STATIONS
  ) {
    return {
      code: 'invalid-parametric-station',
      field: 'stations',
      message: `expected stations to have ${MIN_PARAMETRIC_LOFT_STATIONS}-${MAX_PARAMETRIC_LOFT_STATIONS} stations; got ${stations.length}`,
    }
  }
  const ats: number[] = []
  for (let i = 0; i < stations.length; i += 1) {
    const prefix = `stations[${i}]`
    const bad = validateSection(stations[i], prefix, [
      ...SECTION_FIELDS,
      'at',
      'in',
      'out',
    ])
    if (bad) return bad
    const record = stations[i] as Record<string, unknown>
    if (!isFiniteNumber(record.at)) {
      return {
        code: 'invalid-parametric-station',
        field: `${prefix}.at`,
        message: `expected ${prefix}.at to be a finite number`,
      }
    }
    ats.push(record.at)
    for (const handle of ['in', 'out'] as const) {
      if (handle in record) {
        const badHandle = validateSection(record[handle], `${prefix}.${handle}`, SECTION_FIELDS)
        if (badHandle) return badHandle
      }
    }
  }
  for (let i = 1; i < ats.length; i += 1) {
    if (!(ats[i] > ats[i - 1])) {
      return {
        code: 'invalid-parametric-station',
        field: `stations[${i}].at`,
        message: `station at values must strictly increase; stations[${i}].at (${ats[i]}) does not exceed stations[${i - 1}].at (${ats[i - 1]})`,
      }
    }
  }
  if (interpolation === 'bezier') {
    for (let i = 0; i < stations.length - 1; i += 1) {
      const left = stations[i] as Record<string, unknown>
      const right = stations[i + 1] as Record<string, unknown>
      if (!('out' in left)) {
        return {
          code: 'invalid-parametric-station',
          field: `stations[${i}].out`,
          message: `bezier interpolation needs an outgoing control section on stations[${i}]`,
        }
      }
      if (!('in' in right)) {
        return {
          code: 'invalid-parametric-station',
          field: `stations[${i + 1}].in`,
          message: `bezier interpolation needs an incoming control section on stations[${i + 1}]`,
        }
      }
    }
  }
  return null
}

function normalizeSection(raw: ParametricSectionInput): NormalizedParametricSection {
  const shape = raw.shape ?? 'superellipse'
  return {
    shape,
    width: raw.width,
    upperHeight: raw.height ?? raw.upperHeight!,
    lowerHeight: raw.height ?? raw.lowerHeight!,
    offsetX: raw.offsetX ?? 0,
    offsetY: raw.offsetY ?? 0,
    rotationDegrees: raw.rotationDegrees ?? 0,
    exponent: shape === 'ellipse' ? 1 : (raw.exponent ?? 1),
  }
}

/**
 * Resolve defaults and validate a parametric loft spec. Throws a coded
 * {@link ParametricLoftError} naming the offending field; the edit
 * planner only calls this after DSL validation, so a throw there is
 * unreachable, while TypeScript callers get the same contract.
 */
export function normalizeParametricLoftSpec(
  input: ParametricLoftInput,
): NormalizedParametricLoftSpec {
  const stationsIssue = validateParametricStationList(input.stations, input.interpolation)
  if (stationsIssue) {
    fail(stationsIssue.code, stationsIssue.field, stationsIssue.message)
  }
  if (
    !Number.isSafeInteger(input.segments) ||
    input.segments < MIN_PARAMETRIC_LOFT_SEGMENTS ||
    input.segments > MAX_PARAMETRIC_LOFT_SEGMENTS
  ) {
    fail(
      'invalid-segments',
      'segments',
      `expected segments to be a safe integer in the ${MIN_PARAMETRIC_LOFT_SEGMENTS}-${MAX_PARAMETRIC_LOFT_SEGMENTS} range; got ${String(input.segments)}`,
    )
  }
  const axis = input.axis ?? 'z'
  if (!(PARAMETRIC_LOFT_AXIS_VALUES as readonly string[]).includes(axis)) {
    fail(
      'invalid-loft-axis',
      'axis',
      `expected axis to be one of ${PARAMETRIC_LOFT_AXIS_VALUES.join(', ')}; got ${String(axis)}`,
    )
  }
  const interpolation = input.interpolation ?? 'linear'
  if (!(PARAMETRIC_LOFT_INTERPOLATION_VALUES as readonly string[]).includes(interpolation)) {
    fail(
      'invalid-loft-interpolation',
      'interpolation',
      `expected interpolation to be one of ${PARAMETRIC_LOFT_INTERPOLATION_VALUES.join(', ')}; got ${String(interpolation)}`,
    )
  }
  const gapCount = input.stations.length - 1
  const subdivisionsInput = input.subdivisions ?? 1
  const subdivisionsIssue = validateSubdivisions(subdivisionsInput, gapCount)
  if (subdivisionsIssue) {
    fail('invalid-loft-subdivisions', 'subdivisions', subdivisionsIssue.message)
  }
  let subdivisions: number[]
  try {
    subdivisions = expandSubdivisions(subdivisionsInput, gapCount)
  } catch (error) {
    if (error instanceof ProfileMathError) {
      fail('invalid-loft-subdivisions', 'subdivisions', error.message)
    }
    throw error
  }
  if (input.caps !== undefined && typeof input.caps !== 'boolean') {
    fail('invalid-parametric-station', 'caps', 'expected caps to be a boolean')
  }
  if (input.smoothShading !== undefined && typeof input.smoothShading !== 'boolean') {
    fail('invalid-parametric-station', 'smoothShading', 'expected smoothShading to be a boolean')
  }
  const totalIntervals = subdivisions.reduce((sum, n) => sum + n, 0)
  if (totalIntervals < 1 || totalIntervals > MAX_AXIAL_INTERVALS) {
    fail(
      'invalid-loft-subdivisions',
      'subdivisions',
      `total intervals must be 1-${MAX_AXIAL_INTERVALS}; got ${totalIntervals}`,
    )
  }
  return {
    stations: (input.stations as readonly ParametricStationInput[]).map((station) => ({
      ...normalizeSection(station),
      at: station.at,
      ...(station.out === undefined ? {} : { out: normalizeSection(station.out) }),
      ...(station.in === undefined ? {} : { in: normalizeSection(station.in) }),
    })),
    segments: input.segments,
    axis,
    interpolation,
    subdivisions,
    caps: input.caps ?? true,
    smoothShading: input.smoothShading ?? false,
    totalIntervals,
    rings: totalIntervals + 1,
  }
}

/**
 * Exact topology counts for a normalized spec, pure arithmetic on the
 * resolution fields — callers preflight budgets with this before any
 * vertex array is allocated. `faces`/`corners` charge the worst case
 * (every nonplanar side cell split into two triangles by the S01
 * joiner, plus the two cap ngons when capped).
 */
export function countParametricLoftGeometry(spec: {
  segments: number
  totalIntervals: number
  caps: boolean
}): {
  vertices: number
  faces: number
  corners: number
  rings: number
  intervals: number
  sideCells: number
} {
  const rings = spec.totalIntervals + 1
  const sideCells = spec.totalIntervals * spec.segments
  return {
    vertices: rings * spec.segments,
    faces: 2 * sideCells + (spec.caps ? 2 : 0),
    corners: 6 * sideCells + (spec.caps ? 2 * spec.segments : 0),
    rings,
    intervals: spec.totalIntervals,
    sideCells,
  }
}

/** One sampled section-plane point. */
export interface ParametricSectionPoint {
  u: number
  v: number
}

/**
 * Sample one normalized section loop: signed-power ellipse/superellipse
 * points at increasing angles (CCW), rotated by `rotationDegrees` and
 * translated by the offsets, all in the section plane.
 */
export function parametricSectionPoints(
  section: NormalizedParametricSection,
  segments: number,
): ParametricSectionPoint[] {
  const halfWidth = section.width / 2
  const radians = (section.rotationDegrees * Math.PI) / 180
  const cosR = Math.cos(radians)
  const sinR = Math.sin(radians)
  const points: ParametricSectionPoint[] = []
  for (let j = 0; j < segments; j += 1) {
    const theta = (2 * Math.PI * j) / segments
    const sin = Math.sin(theta)
    const u0 = signedPower(Math.cos(theta), section.exponent) * halfWidth
    const halfHeight = (sin >= 0 ? section.upperHeight : section.lowerHeight) / 2
    const v0 = signedPower(sin, section.exponent) * halfHeight
    points.push({
      u: u0 * cosR - v0 * sinR + section.offsetX,
      v: u0 * sinR + v0 * cosR + section.offsetY,
    })
  }
  return points
}

function flatten(points: readonly ParametricSectionPoint[]): number[] {
  const flat: number[] = []
  for (const point of points) flat.push(point.u, point.v)
  return flat
}

function signedArea2(ring: readonly ParametricSectionPoint[]): number {
  let sum = 0
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i]
    const b = ring[(i + 1) % ring.length]
    sum += a.u * b.v - b.u * a.v
  }
  return sum / 2
}

/**
 * Check one interpolated ring's dimensions (design: after interpolation).
 * A ring whose width or height span collapses to zero, or whose signed
 * area stops being positive (CCW inverted by an interpolation
 * overshoot), rejects as `invalid-loft-dimension` on `stations`.
 */
function checkSampledRing(ring: readonly ParametricSectionPoint[], ringIndex: number): void {
  let minU = Infinity
  let maxU = -Infinity
  let minV = Infinity
  let maxV = -Infinity
  for (const point of ring) {
    if (!Number.isFinite(point.u) || !Number.isFinite(point.v)) {
      fail(
        'invalid-loft-sample',
        'stations',
        `sampled ring ${ringIndex} has a nonfinite section point`,
      )
    }
    minU = Math.min(minU, point.u)
    maxU = Math.max(maxU, point.u)
    minV = Math.min(minV, point.v)
    maxV = Math.max(maxV, point.v)
  }
  if (!(maxU - minU > 0) || !(maxV - minV > 0)) {
    fail(
      'invalid-loft-dimension',
      'stations',
      `sampled ring ${ringIndex} has nonpositive interpolated width or height`,
    )
  }
  if (!(signedArea2(ring) > 0)) {
    fail(
      'invalid-loft-dimension',
      'stations',
      `sampled ring ${ringIndex} has nonpositive interpolated area (ring inverted by interpolation)`,
    )
  }
}

function mapPoint(axis: ParametricLoftAxis, u: number, v: number, at: number): Triple {
  if (axis === 'x') return [at, u, v]
  if (axis === 'y') return [v, at, u]
  return [u, v, at]
}

/**
 * Sample a normalized spec into ring-major vertices (`index = ring *
 * segments + j`), section-plane rings, axial positions and side cells
 * (legacy band loop order, seam welded by modulo). Throws a coded
 * {@link ParametricLoftError} for over-budget worst-case counts,
 * nonfinite samples, nonpositive interpolated dimensions, and
 * collapsed/reversed side cells (via the S01 joiner) — all checked
 * before anything is returned.
 */
export function sampleParametricLoft(spec: NormalizedParametricLoftSpec): {
  vertices: Triple[]
  rings: ParametricSectionPoint[][]
  ats: number[]
  cells: Array<readonly [number, number, number, number]>
} {
  const counts = countParametricLoftGeometry(spec)
  if (
    counts.vertices > MAX_GENERATED_MESH_VERTICES ||
    counts.faces > MAX_GENERATED_MESH_FACES ||
    counts.corners > MAX_GENERATED_MESH_CORNERS
  ) {
    fail(
      'expansion-budget-exceeded',
      'stations',
      `parametric loft would generate ${counts.vertices} vertices and up to ${counts.faces} faces (worst-case cell splits), exceeding the generated-mesh caps (${MAX_GENERATED_MESH_VERTICES} vertices, ${MAX_GENERATED_MESH_FACES} faces, ${MAX_GENERATED_MESH_CORNERS} corners)`,
    )
  }
  const at0 = spec.stations[0].at
  const atLast = spec.stations[spec.stations.length - 1].at
  const span = atLast - at0
  const knots: VectorKnot[] = spec.stations.map((station) => ({
    t: (station.at - at0) / span,
    value: flatten(parametricSectionPoints(station, spec.segments)),
    ...(station.in === undefined ? {} : { in: flatten(parametricSectionPoints(station.in, spec.segments)) }),
    ...(station.out === undefined ? {} : { out: flatten(parametricSectionPoints(station.out, spec.segments)) }),
  }))
  let sampledValues: number[][]
  try {
    sampledValues = sampleVectorProfile(knots, spec.interpolation, spec.subdivisions).map(
      (sample) => sample.value,
    )
  } catch (error) {
    if (error instanceof ProfileMathError) {
      const code: ParametricLoftIssueCode =
        error.code === 'handle-missing'
          ? 'invalid-parametric-station'
          : error.code === 'interpolation-mode'
            ? 'invalid-loft-interpolation'
            : 'invalid-loft-subdivisions'
      fail(code, 'stations', error.message)
    }
    throw error
  }
  const ats = stationSchedule(
    spec.stations.map((station) => station.at),
    spec.subdivisions,
  )
  const rings: ParametricSectionPoint[][] = sampledValues.map((values, ringIndex) => {
    const ring: ParametricSectionPoint[] = []
    for (let j = 0; j < spec.segments; j += 1) {
      ring.push({ u: values[2 * j], v: values[2 * j + 1] })
    }
    checkSampledRing(ring, ringIndex)
    return ring
  })
  const vertices: Triple[] = []
  for (let r = 0; r < rings.length; r += 1) {
    for (const point of rings[r]) {
      vertices.push(mapPoint(spec.axis, point.u, point.v, ats[r]))
    }
  }
  const cells: Array<readonly [number, number, number, number]> = []
  for (let r = 0; r < spec.totalIntervals; r += 1) {
    for (let j = 0; j < spec.segments; j += 1) {
      const next = (j + 1) % spec.segments
      cells.push([
        r * spec.segments + j,
        r * spec.segments + next,
        (r + 1) * spec.segments + next,
        (r + 1) * spec.segments + j,
      ])
    }
  }
  for (const cell of cells) {
    const corners = cell.map((idx) => vertices[idx]) as [
      Triple,
      Triple,
      Triple,
      Triple,
    ]
    try {
      buildSurfaceCellFaces(cell, corners)
    } catch (error) {
      if (error instanceof ControlSurfaceError) {
        fail(
          error.code === 'reversed-surface-cell'
            ? 'reversed-loft-cell'
            : 'collapsed-loft-cell',
          'stations',
          error.message,
        )
      }
      throw error
    }
  }
  return { vertices, rings, ats, cells }
}

/**
 * Build the indexed parametric loft mesh for a normalized spec: sampled
 * vertices plus per-cell faces (planar quads preserved, nonplanar cells
 * split along corners 0-2 by the S01 joiner) and, when capped, the two
 * flat cap ngons (start reversed, end forward; never smooth).
 * `smoothShading` tags side faces only.
 */
export function buildParametricLoftIndexedMesh(
  spec: NormalizedParametricLoftSpec,
): { vertices: Triple[]; faces: MeshFaceInput[] } {
  const sampled = sampleParametricLoft(spec)
  const faces: MeshFaceInput[] = []
  for (const cell of sampled.cells) {
    const corners = cell.map((idx) => sampled.vertices[idx]) as [
      Triple,
      Triple,
      Triple,
      Triple,
    ]
    let loops: number[][]
    try {
      loops = buildSurfaceCellFaces(cell, corners)
    } catch (error) {
      if (error instanceof ControlSurfaceError) {
        fail(
          error.code === 'reversed-surface-cell'
            ? 'reversed-loft-cell'
            : 'collapsed-loft-cell',
          'stations',
          error.message,
        )
      }
      throw error
    }
    for (const loop of loops) {
      faces.push(spec.smoothShading ? { indices: loop, smoothShading: true } : { indices: loop })
    }
  }
  if (spec.caps) {
    const startRing = Array.from({ length: spec.segments }, (_, j) => j)
    const endOffset = (spec.rings - 1) * spec.segments
    faces.push({ indices: [...startRing].reverse() })
    faces.push({
      indices: Array.from({ length: spec.segments }, (_, j) => endOffset + j),
    })
  }
  return { vertices: sampled.vertices, faces }
}

/** Placement + appearance for a built parametric loft part. */
export interface CreateParametricLoftPartOptions extends ParametricLoftInput {
  /** Owning part id (caller-chosen or planner-generated). */
  id: string
  /** Display name; defaults to "Loft". */
  name?: string
  parentGroupId?: string | null
  /** Parent-local pivot position (required, as add-part). */
  position: Vec3
  rotation?: Quaternion
  scale?: Vec3
  baseColor?: Rgba
  /** Document-wide occupied ids so element-id prefixes stay unique. */
  occupiedIds?: Iterable<string>
  /** Issue-path root for generatedMesh failures (planner command path). */
  path?: string
}

/**
 * Validate a parametric loft spec and build the complete native part via
 * the shared generatedMesh gate. Geometry rejections (collapsed or
 * reversed cells, nonpositive interpolated dimensions, over-budget
 * worst-case counts, nonfinite samples) return the first issue and no
 * part, addressed at `${path}.stations` (or the offending spec field).
 */
export function createParametricLoftPart(
  options: CreateParametricLoftPartOptions,
): BuildGeneratedPartResult {
  const spec = normalizeParametricLoftSpec(options)
  let indexed: { vertices: Triple[]; faces: MeshFaceInput[] }
  try {
    indexed = buildParametricLoftIndexedMesh(spec)
  } catch (error) {
    if (error instanceof ParametricLoftError) {
      const prefix = options.path ?? ''
      return {
        ok: false,
        issues: [
          {
            reason:
              error.code === 'expansion-budget-exceeded'
                ? 'expansion-budget-exceeded'
                : 'invalid-topology',
            path: prefix === '' ? error.field : `${prefix}.${error.field}`,
            message: error.message,
          },
        ],
      }
    }
    throw error
  }
  return buildGeneratedPart(
    {
      name: options.name ?? 'Loft',
      position: options.position,
      rotation: options.rotation,
      scale: options.scale,
      baseColor: options.baseColor,
      vertices: indexed.vertices,
      faces: indexed.faces,
    },
    {
      id: options.id,
      parentGroupId: options.parentGroupId ?? null,
      occupiedIds: options.occupiedIds,
      path: options.path,
    },
  )
}

function cloneRecipeSection(
  section: NormalizedParametricSection,
): LongitudinalLoftSectionParams {
  return {
    shape: section.shape,
    width: section.width,
    upperHeight: section.upperHeight,
    lowerHeight: section.lowerHeight,
    offsetX: section.offsetX,
    offsetY: section.offsetY,
    rotationDegrees: section.rotationDegrees,
    exponent: section.exponent,
  }
}

/** Normalized persisted params copied from a validated loft spec. */
export function longitudinalLoftRecipeParams(
  spec: NormalizedParametricLoftSpec,
): LongitudinalLoftRecipeParams {
  return {
    stations: spec.stations.map((station) => ({
      ...cloneRecipeSection(station),
      at: station.at,
      ...(station.out === undefined ? {} : { out: cloneRecipeSection(station.out) }),
      ...(station.in === undefined ? {} : { in: cloneRecipeSection(station.in) }),
    })),
    segments: spec.segments,
    axis: spec.axis,
    interpolation: spec.interpolation,
    subdivisions: [...spec.subdivisions],
    caps: spec.caps,
    smoothShading: spec.smoothShading,
  }
}

/** Ownership ids read from a resolved loft part in document order. */
export function longitudinalLoftRecipeOwnership(part: PartRecord) {
  return annularRecipeOwnership(part)
}

/** Build the persisted recipe record for one newly resolved loft part. */
export function createLongitudinalLoftRecipeRecord(
  part: PartRecord,
  spec: NormalizedParametricLoftSpec,
): LongitudinalLoftRecipeRecord {
  return {
    kind: 'longitudinal-loft',
    version: LONGITUDINAL_LOFT_RECIPE_VERSION,
    partId: part.id,
    params: longitudinalLoftRecipeParams(spec),
    ownership: longitudinalLoftRecipeOwnership(part),
    signature: annularPartSignature(part),
  }
}

/** True when the part geometry no longer matches the recipe signature. */
export function isLongitudinalLoftRecipeStale(
  recipe: LongitudinalLoftRecipeRecord,
  part: PartRecord,
): boolean {
  return annularPartSignature(part) !== recipe.signature
}

/** Field overrides accepted by the loft recipe update planner. */
export interface LongitudinalLoftRecipeUpdateInput {
  stations?: readonly ParametricStationInput[]
  segments?: number
  axis?: ParametricLoftAxis
  interpolation?: ParametricLoftInterpolationMode
  subdivisions?: number | readonly number[]
  caps?: boolean
  smoothShading?: boolean
}

export type LongitudinalLoftRecipePlanErrorCode = AnnularRecipePlanErrorCode

export interface LongitudinalLoftRecipePlanError {
  ok: false
  code: LongitudinalLoftRecipePlanErrorCode
  field: string
  message: string
}

export type LongitudinalLoftRecipePlanResult =
  | { ok: true; document: ProjectDocument; changed: boolean }
  | LongitudinalLoftRecipePlanError

function loftPlanError(
  code: LongitudinalLoftRecipePlanErrorCode,
  field: string,
  message: string,
): LongitudinalLoftRecipePlanError {
  return { ok: false, code, field, message }
}

function loftIdsMatch(owned: readonly string[], actual: readonly string[]): boolean {
  if (owned.length !== actual.length) return false
  return owned.every((id, index) => id === actual[index])
}

function loftTopologyError(field: string, detail: string): LongitudinalLoftRecipePlanError {
  return loftPlanError(
    'invalid-recipe-update',
    field,
    `unsupported loft topology change: ${detail}; detach the recipe with bake-recipe and create a new loft for a different topology`,
  )
}

function loftSpecFromRecipe(
  recipe: LongitudinalLoftRecipeRecord,
): NormalizedParametricLoftSpec {
  const params = recipe.params
  return normalizeParametricLoftSpec({
    stations: params.stations.map((station) => ({
      ...station,
      ...(station.out === undefined ? {} : { out: { ...station.out } }),
      ...(station.in === undefined ? {} : { in: { ...station.in } }),
    })),
    segments: params.segments,
    axis: params.axis,
    interpolation: params.interpolation,
    subdivisions: [...params.subdivisions],
    caps: params.caps,
    smoothShading: params.smoothShading,
  })
}

function loftMeshTopologyMatches(oldMesh: Mesh, newMesh: Mesh): boolean {
  if (oldMesh.vertices.length !== newMesh.vertices.length) return false
  for (let index = 0; index < oldMesh.vertices.length; index += 1) {
    if (oldMesh.vertices[index].id !== newMesh.vertices[index].id) return false
  }
  if (oldMesh.faces.length !== newMesh.faces.length) return false
  for (let index = 0; index < oldMesh.faces.length; index += 1) {
    const oldFace = oldMesh.faces[index]
    const newFace = newMesh.faces[index]
    if (oldFace.id !== newFace.id) return false
    if (
      oldFace.vertexIds.length !== newFace.vertexIds.length ||
      oldFace.vertexIds.some((id, corner) => id !== newFace.vertexIds[corner])
    ) {
      return false
    }
  }
  return true
}

function applyLoftSmoothShading(
  faces: readonly Face[],
  builtFaces: readonly Face[],
): Face[] {
  return faces.map((face, index) => {
    const shouldBeSmooth = builtFaces[index]?.smoothShading === true
    if (shouldBeSmooth === (face.smoothShading === true)) {
      return face
    }
    if (shouldBeSmooth) {
      return { ...face, smoothShading: true as const }
    }
    const { smoothShading: _removed, ...rest } = face
    return rest
  })
}

/**
 * Regenerate one longitudinal loft part in place after verifying recipe
 * ownership and geometry signature. Returns a new document with the same
 * part id, transform, parent, pivot, extras, authored keys and compatible
 * face paint. Topology changes, artist drift and mapped-face conflicts
 * reject with corrective guidance and leave the input untouched.
 */
export function planLongitudinalLoftRecipeUpdate(
  document: ProjectDocument,
  partId: string,
  overrides: LongitudinalLoftRecipeUpdateInput,
  occupiedIds: Iterable<string>,
): LongitudinalLoftRecipePlanResult {
  const recipes = document.recipes ?? []
  const recipe = recipes.find(
    (candidate): candidate is LongitudinalLoftRecipeRecord =>
      candidate.kind === 'longitudinal-loft' && candidate.partId === partId,
  )
  if (recipe === undefined) {
    return loftPlanError(
      'unknown-recipe',
      'partId',
      `part "${partId}" has no persisted longitudinal loft recipe`,
    )
  }
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    return loftPlanError('unknown-recipe', 'partId', `unknown part "${partId}"`)
  }
  if (
    recipe.kind !== 'longitudinal-loft' ||
    recipe.version !== LONGITUDINAL_LOFT_RECIPE_VERSION
  ) {
    return loftPlanError(
      'recipe-malformed',
      'partId',
      `part "${partId}" has an unsupported longitudinal loft recipe kind or version`,
    )
  }
  let currentSpec: NormalizedParametricLoftSpec
  try {
    currentSpec = loftSpecFromRecipe(recipe)
  } catch (error) {
    return loftPlanError(
      'recipe-malformed',
      'params',
      error instanceof Error ? error.message : 'invalid stored recipe parameters',
    )
  }
  if (
    !loftIdsMatch(
      recipe.ownership.vertexIds,
      part.mesh.vertices.map((vertex) => vertex.id),
    ) ||
    !loftIdsMatch(
      recipe.ownership.faceIds,
      part.mesh.faces.map((face) => face.id),
    )
  ) {
    return loftPlanError(
      'recipe-stale',
      'partId',
      `part "${partId}" topology no longer matches the recipe ownership; detach the recipe with bake-recipe or restore the generated mesh before regenerating`,
    )
  }
  if (annularPartSignature(part) !== recipe.signature) {
    return loftPlanError(
      'recipe-stale',
      'partId',
      `part "${partId}" geometry was edited after the recipe was generated; detach the recipe with bake-recipe or restore the generated geometry before regenerating`,
    )
  }
  if (
    overrides.stations !== undefined &&
    Array.isArray(overrides.stations) &&
    overrides.stations.length !== currentSpec.stations.length
  ) {
    return loftTopologyError(
      'stations',
      `station count would change from ${currentSpec.stations.length} to ${overrides.stations.length}`,
    )
  }
  if (
    overrides.segments !== undefined &&
    overrides.segments !== currentSpec.segments
  ) {
    return loftTopologyError(
      'segments',
      `ring segments would change from ${currentSpec.segments} to ${overrides.segments}`,
    )
  }
  if (overrides.caps !== undefined && overrides.caps !== currentSpec.caps) {
    return loftTopologyError(
      'caps',
      `caps would change from ${currentSpec.caps} to ${overrides.caps}`,
    )
  }

  const mergedStations =
    overrides.stations !== undefined
      ? overrides.stations
      : recipe.params.stations
  let nextSpec: NormalizedParametricLoftSpec
  try {
    nextSpec = normalizeParametricLoftSpec({
      stations: mergedStations,
      segments: overrides.segments ?? currentSpec.segments,
      axis: overrides.axis ?? currentSpec.axis,
      interpolation: overrides.interpolation ?? currentSpec.interpolation,
      subdivisions: overrides.subdivisions ?? currentSpec.subdivisions,
      caps: overrides.caps ?? currentSpec.caps,
      smoothShading: overrides.smoothShading ?? currentSpec.smoothShading,
    })
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'invalid recipe update'
    const field =
      error instanceof ParametricLoftError ? error.field : 'partId'
    return loftPlanError('invalid-recipe-update', field, message)
  }
  if (nextSpec.stations.length !== currentSpec.stations.length) {
    return loftTopologyError(
      'stations',
      `station count would change from ${currentSpec.stations.length} to ${nextSpec.stations.length}`,
    )
  }
  if (nextSpec.segments !== currentSpec.segments) {
    return loftTopologyError(
      'segments',
      `ring segments would change from ${currentSpec.segments} to ${nextSpec.segments}`,
    )
  }
  if (nextSpec.caps !== currentSpec.caps) {
    return loftTopologyError(
      'caps',
      `caps would change from ${currentSpec.caps} to ${nextSpec.caps}`,
    )
  }
  if (nextSpec.totalIntervals !== currentSpec.totalIntervals) {
    return loftTopologyError(
      'subdivisions',
      `total intervals would change from ${currentSpec.totalIntervals} to ${nextSpec.totalIntervals}`,
    )
  }
  const unchanged =
    JSON.stringify(longitudinalLoftRecipeParams(currentSpec)) ===
    JSON.stringify(longitudinalLoftRecipeParams(nextSpec))
  if (unchanged) {
    return { ok: true, document, changed: false }
  }

  let built: ReturnType<typeof createParametricLoftPart>
  try {
    built = createParametricLoftPart({
      id: part.id,
      name: part.name,
      parentGroupId: part.parentGroupId,
      position: part.position,
      rotation: part.rotation,
      scale: part.scale,
      stations: nextSpec.stations,
      segments: nextSpec.segments,
      axis: nextSpec.axis,
      interpolation: nextSpec.interpolation,
      subdivisions: nextSpec.subdivisions,
      caps: nextSpec.caps,
      smoothShading: nextSpec.smoothShading,
      occupiedIds,
      path: 'recipe',
    })
  } catch (error) {
    return loftPlanError(
      'recipe-rebuild-failed',
      'partId',
      error instanceof Error
        ? error.message
        : 'failed to rebuild the longitudinal loft',
    )
  }
  if (!built.ok) {
    const first = built.issues[0]
    return loftPlanError(
      'recipe-rebuild-failed',
      'params',
      first?.message ?? 'failed to rebuild the longitudinal loft',
    )
  }
  if (!loftMeshTopologyMatches(part.mesh, built.part.mesh)) {
    return loftPlanError(
      'recipe-conflict',
      'partId',
      `regenerating part "${partId}" would change mesh topology; detach the recipe with bake-recipe and create a new loft for a different topology`,
    )
  }
  const reconciled = reconcileFaceAppearance(part.mesh.faces, built.part.mesh.faces)
  if ('conflictFaceIds' in reconciled) {
    return loftPlanError(
      'recipe-conflict',
      'partId',
      `regeneration would drop mapped/material faces ${reconciled.conflictFaceIds.join(', ')}; detach the recipe with bake-recipe or clear that paint before regenerating`,
    )
  }
  const faces =
    overrides.smoothShading === undefined
      ? reconciled.faces
      : applyLoftSmoothShading(reconciled.faces, built.part.mesh.faces)
  const nextPart: PartRecord = {
    ...part,
    mesh: {
      vertices: built.part.mesh.vertices,
      faces,
    },
  }
  const nextRecipe: LongitudinalLoftRecipeRecord = {
    kind: 'longitudinal-loft',
    version: LONGITUDINAL_LOFT_RECIPE_VERSION,
    partId: part.id,
    params: longitudinalLoftRecipeParams(nextSpec),
    ownership: longitudinalLoftRecipeOwnership(nextPart),
    signature: annularPartSignature(nextPart),
  }

  return {
    ok: true,
    changed: true,
    document: {
      ...document,
      parts: document.parts.map((candidate) =>
        candidate.id === part.id ? nextPart : candidate,
      ),
      recipes: recipes.map((candidate) =>
        candidate.kind === 'longitudinal-loft' &&
        candidate.partId === part.id
          ? nextRecipe
          : candidate,
      ),
    },
  }
}

/**
 * Detach one longitudinal loft recipe: drop the record while keeping the
 * current resolved editable geometry and appearance completely unchanged.
 */
export function planLongitudinalLoftRecipeBake(
  document: ProjectDocument,
  partId: string,
): LongitudinalLoftRecipePlanResult {
  const recipes = document.recipes ?? []
  const exists = recipes.some(
    (candidate) =>
      candidate.kind === 'longitudinal-loft' && candidate.partId === partId,
  )
  if (!exists) {
    return loftPlanError(
      'unknown-recipe',
      'partId',
      `part "${partId}" has no persisted longitudinal loft recipe`,
    )
  }
  return {
    ok: true,
    changed: true,
    document: {
      ...document,
      recipes: cloneProceduralRecipes(
        recipes.filter(
          (candidate) =>
            !(
              candidate.kind === 'longitudinal-loft' &&
              candidate.partId === partId
            ),
        ),
      ),
    },
  }
}
