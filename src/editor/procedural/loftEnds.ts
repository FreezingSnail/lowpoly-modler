/**
 * S03: outline loft builder for the `profileMode: 'outline'` variant of
 * `loft-profile` — custom CCW outlines and rounded rectangles blended
 * through a fixed seam with a matching segment count, plus explicit
 * per-end caps (`flat` / `open` / `round` / `point`).
 *
 * Pure geometry beside `parametricLoft.ts` (S02): the same normalized
 * `at` schedule, D02 corresponding-point interpolation (linear / smooth
 * / catmull-rom; no bézier handle outlines in v1), cyclic axis mapping,
 * S01 cell joiner and generated-mesh gate. The legacy explicit-station
 * loft and the S02 parametric form are untouched; this module only
 * serves the outline variant.
 *
 * Ring resolution (2-32 stations, strictly increasing `at`, `segments`
 * 3-32 points on every ring):
 *
 * - `custom`: the authored CCW polygon (3-32 points, simple, positive
 *   signed area — clockwise outlines reject, they are never silently
 *   reversed) is perimeter-resampled by arc length to `segments`
 *   points. Sample 0 is authored point 0 verbatim (the supplied corner
 *   zero / seam anchor), so correspondence across stations is stable.
 * - `rounded-rectangle`: D05 radius semantics (four radii CCW from the
 *   bottom-left corner, radius 0 = one sharp corner, adjacent radii
 *   overlapping an edge reject). Samples are distributed equally per
 *   corner: `segments` must be divisible by 4, each corner block emits
 *   `segments / 4` points starting exactly at that corner's incoming
 *   tangent point (the sharp corner itself when the radius is 0),
 *   proceeding along the quarter arc and then the outgoing straight
 *   edge. The seam (sample 0) is the bottom-left corner's tangent-in.
 *
 * Caps (design S03): `capStart` / `capEnd` default to `flat` (a
 * centre-vertex fan in the end plane, start reversed / end forward).
 * `open` adds nothing. `point` adds one
 * pole vertex at the end ring's centroid, `depth` outward along the end
 * axis from the end ring. `round` adds `steps - 1` rings scaled about
 * the centroid along a quarter ellipse (ring k at axial offset
 * `depth * sin(k * π / (2 steps))` with radial scale
 * `cos(k * π / (2 steps))`, k = 1..steps-1; steps is an integer 2-8)
 * terminating in one shared pole at `depth` — never a ring of
 * coincident pole vertices. Depths are positive outward magnitudes,
 * normalized along the end axis on every loft axis: the start cap
 * extends to `at0 - depth`, the end cap to `atLast + depth`.
 * `smoothShading` tags side bands and round-cap bands; flat ngons,
 * point fans and round pole fans stay flat.
 *
 * Counts are exact arithmetic preflighted BEFORE sampling, worst case
 * (every side/cap band split into two triangles by the S01 joiner):
 * rings = totalIntervals + 1, side vertices = rings * segments, side
 * cells = totalIntervals * segments; per cap: flat 1 centre vertex /
 * segments faces / 3*segments corners, open nothing, point 1 vertex /
 * segments faces / 3*segments
 * corners, round (steps-1)*segments + 1 vertices / (2*steps-1)*segments
 * faces / (6*(steps-1) + 3)*segments corners. The builder refuses
 * grids whose worst-case counts exceed the generated-mesh caps
 * (8192 vertices / 4096 faces / 16384 corners) before sampling.
 * Dimensions are checked AFTER interpolation (positive spans, positive
 * signed area per sampled ring), exactly like S02. No expression
 * strings are ever interpreted: every field must be a finite number.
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
import type { Quaternion, Rgba, Vec3 } from '../document'
import {
  sweepSectionSignedArea,
  validateSweepSectionPoints,
  type SweepSectionPoint,
} from '../primitives'
import {
  ControlSurfaceError,
  buildSurfaceCellFaces,
} from './controlSurface'
import {
  PARAMETRIC_LOFT_AXIS_VALUES,
  type ParametricLoftAxis,
} from './parametricLoft'
import {
  MAX_AXIAL_INTERVALS,
  MAX_STATION_COUNT,
  MIN_STATION_COUNT,
  ProfileMathError,
  expandSubdivisions,
  sampleVectorProfile,
  stationSchedule,
  validateSubdivisions,
  type VectorKnot,
} from './profileMath'

export { PARAMETRIC_LOFT_AXIS_VALUES }
export type { ParametricLoftAxis, Triple }

/** The `profileMode` value selecting this builder. */
export const OUTLINE_LOFT_PROFILE_MODE = 'outline' as const

/** Interpolation modes accepted for outline lofts (D02 minus bézier handles). */
export const OUTLINE_LOFT_INTERPOLATION_VALUES = [
  'linear',
  'smooth',
  'catmull-rom',
] as const
export type OutlineLoftInterpolationMode =
  (typeof OUTLINE_LOFT_INTERPOLATION_VALUES)[number]

/** Ring points per sampled ring (`segments`), inclusive (shared S02 bound). */
export const MIN_OUTLINE_LOFT_SEGMENTS = 3
export const MAX_OUTLINE_LOFT_SEGMENTS = 32

/** End-cap kinds (design S03). */
export const LOFT_CAP_TYPE_VALUES = ['flat', 'open', 'round', 'point'] as const
export type LoftCapType = (typeof LOFT_CAP_TYPE_VALUES)[number]

/** Quarter-ellipse round-cap ring steps, inclusive (design S03: 2-8). */
export const MIN_ROUND_CAP_STEPS = 2
export const MAX_ROUND_CAP_STEPS = 8

/** A round end cap: quarter-ellipse rings terminating in one shared pole. */
export interface RoundLoftCapInput {
  type: 'round'
  /** Outward axial depth from the end ring: finite and > 0. */
  depth: number
  /** Quarter-ellipse steps: integer 2..8. */
  steps: number
}

/** A pointed end cap: one pole vertex at the supplied depth. */
export interface PointLoftCapInput {
  type: 'point'
  /** Outward axial depth from the end ring: finite and > 0. */
  depth: number
}

/** Caller-facing cap options: bare `flat`/`open`, or a round/point object. */
export type LoftCapInput = LoftCapType | RoundLoftCapInput | PointLoftCapInput

/** A cap with its kind resolved (`depth`/`steps` only where they apply). */
export interface NormalizedLoftCap {
  type: LoftCapType
  depth?: number
  steps?: number
}

/** One authored custom-outline station. */
export interface CustomOutlineStationInput {
  shape: 'custom'
  /** Axial position: finite, strictly increasing across stations. */
  at: number
  /** Simple CCW polygon (3-32 points); point 0 is the seam corner. */
  points: readonly SweepSectionPoint[]
}

/** One authored rounded-rectangle station (D05 radius semantics). */
export interface RoundedRectangleOutlineStationInput {
  shape: 'rounded-rectangle'
  /** Axial position: finite, strictly increasing across stations. */
  at: number
  /** Full width: finite and > 0. */
  width: number
  /** Full height: finite and > 0. */
  height: number
  /** Four radii >= 0, CCW from the bottom-left corner (BL, BR, TR, TL). */
  cornerRadii: readonly number[]
  /** Section-plane translation applied after sampling; defaults to 0. */
  offsetX?: number
  /** Section-plane translation applied after sampling; defaults to 0. */
  offsetY?: number
  /** Section-plane rotation in degrees (CCW) after sampling; defaults to 0. */
  rotationDegrees?: number
}

/** One authored outline station. */
export type OutlineStationInput =
  | CustomOutlineStationInput
  | RoundedRectangleOutlineStationInput

/** A custom station with its authored points copied verbatim. */
export interface NormalizedCustomOutlineStation {
  shape: 'custom'
  at: number
  points: SweepSectionPoint[]
}

/** A rounded-rectangle station with defaults resolved. */
export interface NormalizedRoundedOutlineStation {
  shape: 'rounded-rectangle'
  at: number
  width: number
  height: number
  cornerRadii: readonly [number, number, number, number]
  offsetX: number
  offsetY: number
  rotationDegrees: number
}

export type NormalizedOutlineStation =
  | NormalizedCustomOutlineStation
  | NormalizedRoundedOutlineStation

/** Caller-facing outline loft dimensions; defaults resolved by normalize. */
export interface OutlineLoftInput {
  /** 2-32 authored outline stations at strictly increasing `at`. */
  stations: readonly OutlineStationInput[]
  /** Ring points per sampled ring: integer 3..32 (divisible by 4 with rounded stations). */
  segments: number
  /** Loft axis: `x`, `y` or `z`; defaults to `z`. */
  axis?: ParametricLoftAxis
  /** Interpolation of corresponding ring points; defaults to `linear`. */
  interpolation?: OutlineLoftInterpolationMode
  /** Intervals per gap: one positive integer, or one per gap. Defaults to 1. */
  subdivisions?: number | readonly number[]
  /** Start cap; defaults to flat. Outline mode only (never with `caps`). */
  capStart?: LoftCapInput
  /** End cap; defaults to flat. Outline mode only (never with `caps`). */
  capEnd?: LoftCapInput
  /** Tags side and round-cap band faces smooth; defaults to flat. */
  smoothShading?: boolean
}

/** Outline loft dimensions with defaults resolved and subdivisions expanded. */
export interface NormalizedOutlineLoftSpec {
  stations: NormalizedOutlineStation[]
  segments: number
  axis: ParametricLoftAxis
  interpolation: OutlineLoftInterpolationMode
  /** One interval count per station gap. */
  subdivisions: number[]
  capStart: NormalizedLoftCap
  capEnd: NormalizedLoftCap
  smoothShading: boolean
  /** Sum of subdivisions (1..256). */
  totalIntervals: number
  /** Sampled rings: totalIntervals + 1. */
  rings: number
}

export type OutlineLoftIssueCode =
  | 'invalid-outline-station'
  | 'invalid-loft-dimension'
  | 'invalid-corner-radius'
  | 'invalid-segments'
  | 'invalid-loft-axis'
  | 'invalid-loft-interpolation'
  | 'invalid-loft-subdivisions'
  | 'invalid-loft-cap'
  | 'invalid-loft-section'
  | 'degenerate-loft-section'
  | 'self-intersecting-loft-section'
  | 'clockwise-loft-section'
  | 'collapsed-loft-cell'
  | 'reversed-loft-cell'
  | 'invalid-loft-sample'
  | 'expansion-budget-exceeded'

/** Non-throwing validation issue (`field` is DSL-relative). */
export interface OutlineLoftIssue {
  code: OutlineLoftIssueCode
  field: string
  message: string
}

/** Coded builder rejection; the planner maps `code` onto its issue union. */
export class OutlineLoftError extends Error {
  readonly code: OutlineLoftIssueCode
  /** Field the rejection belongs to (`stations`, `capStart`, ...). */
  readonly field: string

  constructor(code: OutlineLoftIssueCode, field: string, message: string) {
    super(message)
    this.name = 'OutlineLoftError'
    this.code = code
    this.field = field
  }
}

function fail(code: OutlineLoftIssueCode, field: string, message: string): never {
  throw new OutlineLoftError(code, field, message)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/* ------------------------------- Cap input ------------------------------- */

/**
 * Validate one cap option without throwing. `flat`/`open` are bare
 * strings; `round` needs a positive finite `depth` and integer `steps`
 * in 2..8; `point` needs a positive finite `depth` and no `steps`.
 * `field` is the DSL-relative cap name (`capStart` / `capEnd`).
 */
export function validateLoftCapInput(cap: unknown, field: string): OutlineLoftIssue | null {
  const issue = (f: string, message: string): OutlineLoftIssue => ({
    code: 'invalid-loft-cap',
    field: f,
    message,
  })
  if (typeof cap === 'string') {
    if (cap === 'flat' || cap === 'open') return null
    if (cap === 'round' || cap === 'point') {
      const fields = cap === 'round' ? 'depth and steps' : 'depth'
      return issue(field, `expected ${field} "${cap}" to be an object {type: "${cap}", ${fields}}; a bare "${cap}" string carries no depth`)
    }
    return issue(field, `expected ${field} to be "flat", "open", or a round/point object; got "${cap}"`)
  }
  if (!isRecord(cap)) {
    return issue(field, `expected ${field} to be "flat", "open", or a round/point object`)
  }
  const type = cap.type
  if (type !== 'round' && type !== 'point') {
    return issue(`${field}.type`, `expected ${field}.type to be "round" or "point"; got ${JSON.stringify(type)}`)
  }
  const allowed = type === 'round' ? ['type', 'depth', 'steps'] : ['type', 'depth']
  for (const key of Object.keys(cap)) {
    if (!allowed.includes(key)) {
      return issue(`${field}.${key}`, `unknown field "${key}" on ${field} (a ${type} cap carries only ${allowed.join(', ')})`)
    }
  }
  if (!isFiniteNumber(cap.depth) || cap.depth <= 0) {
    return issue(`${field}.depth`, `expected ${field}.depth to be a finite number greater than 0 (outward along the end axis); got ${String(cap.depth)}`)
  }
  if (type === 'round') {
    if (
      !Number.isSafeInteger(cap.steps) ||
      (cap.steps as number) < MIN_ROUND_CAP_STEPS ||
      (cap.steps as number) > MAX_ROUND_CAP_STEPS
    ) {
      return issue(`${field}.steps`, `expected ${field}.steps to be a safe integer in the ${MIN_ROUND_CAP_STEPS}-${MAX_ROUND_CAP_STEPS} range; got ${String(cap.steps)}`)
    }
  }
  return null
}

/** Resolve one cap option to its normalized form (default flat). Throws coded. */
export function normalizeLoftCapInput(
  cap: LoftCapInput | undefined,
  field: string,
): NormalizedLoftCap {
  if (cap === undefined) return { type: 'flat' }
  const found = validateLoftCapInput(cap, field)
  if (found) fail(found.code, found.field, found.message)
  if (typeof cap === 'string') return { type: cap }
  return cap.type === 'round'
    ? { type: 'round', depth: cap.depth, steps: cap.steps }
    : { type: 'point', depth: cap.depth }
}

/* --------------------------- Station validation -------------------------- */

const CUSTOM_STATION_FIELDS = ['at', 'shape', 'points'] as const
const ROUNDED_STATION_FIELDS = [
  'at',
  'shape',
  'width',
  'height',
  'cornerRadii',
  'offsetX',
  'offsetY',
  'rotationDegrees',
] as const

function validateRoundedStation(
  raw: Record<string, unknown>,
  prefix: string,
): OutlineLoftIssue | null {
  const positive = (field: 'width' | 'height'): OutlineLoftIssue | null => {
    const value = raw[field]
    if (!isFiniteNumber(value)) {
      return {
        code: 'invalid-outline-station',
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
  const badHeight = positive('height')
  if (badHeight) return badHeight
  const width = raw.width as number
  const height = raw.height as number

  const radii = raw.cornerRadii
  if (!Array.isArray(radii) || radii.length !== 4) {
    return {
      code: 'invalid-corner-radius',
      field: `${prefix}.cornerRadii`,
      message: `expected ${prefix}.cornerRadii to hold exactly 4 radii (BL, BR, TR, TL); got ${Array.isArray(radii) ? `length ${radii.length}` : String(radii)}`,
    }
  }
  for (let j = 0; j < 4; j += 1) {
    if (!isFiniteNumber(radii[j]) || (radii[j] as number) < 0) {
      return {
        code: 'invalid-corner-radius',
        field: `${prefix}.cornerRadii[${j}]`,
        message: `expected ${prefix}.cornerRadii[${j}] to be a finite number >= 0; got ${String(radii[j])}`,
      }
    }
  }
  for (const field of ['offsetX', 'offsetY', 'rotationDegrees'] as const) {
    if (field in raw && !isFiniteNumber(raw[field])) {
      return {
        code: 'invalid-outline-station',
        field: `${prefix}.${field}`,
        message: `expected ${prefix}.${field} to be a finite number (degrees for rotationDegrees)`,
      }
    }
  }
  const edges: ReadonlyArray<readonly [number, number, number, string]> = [
    [0, 1, width, 'bottom edge (width)'],
    [1, 2, height, 'right edge (height)'],
    [2, 3, width, 'top edge (width)'],
    [3, 0, height, 'left edge (height)'],
  ]
  for (const [a, b, length, edgeName] of edges) {
    if ((radii[a] as number) + (radii[b] as number) > length) {
      return {
        code: 'invalid-corner-radius',
        field: `${prefix}.cornerRadii`,
        message: `radii ${a} and ${b} overlap on the ${edgeName}: ${radii[a]} + ${radii[b]} exceeds ${length}`,
      }
    }
  }
  // A corner block with zero arc+edge length would emit colliding samples.
  for (let i = 0; i < 4; i += 1) {
    const next = (i + 1) % 4
    const edgeLength = i % 2 === 0 ? width : height
    const blockLength =
      ((radii[i] as number) > 0 ? (radii[i] as number) * (Math.PI / 2) : 0) +
      edgeLength -
      (radii[i] as number) -
      (radii[next] as number)
    if (!(blockLength > 0)) {
      return {
        code: 'invalid-corner-radius',
        field: `${prefix}.cornerRadii`,
        message: `corner ${i} has a zero-length sample block (radius ${radii[i]} with the next radius spanning the whole edge); equal-per-corner sampling needs a positive block length`,
      }
    }
  }
  return null
}

/**
 * Validate an authored outline station list without throwing: count
 * 2-32, strictly increasing finite `at`, per-shape fields (custom
 * points pass the sweep-section polygon rules and must be CCW;
 * rounded dimensions/radii follow D05), and — when `segments` is a
 * valid in-range count — divisibility by 4 whenever a rounded station
 * is present. Returns the first issue (DSL-relative `field`) or null.
 */
export function validateOutlineStationList(
  stations: unknown,
  segments?: unknown,
): OutlineLoftIssue | null {
  if (!Array.isArray(stations)) {
    return {
      code: 'invalid-outline-station',
      field: 'stations',
      message: 'expected stations to be an array of outline station objects',
    }
  }
  if (stations.length < MIN_STATION_COUNT || stations.length > MAX_STATION_COUNT) {
    return {
      code: 'invalid-outline-station',
      field: 'stations',
      message: `expected stations to have ${MIN_STATION_COUNT}-${MAX_STATION_COUNT} stations; got ${stations.length}`,
    }
  }
  const ats: number[] = []
  let hasRounded = false
  for (let i = 0; i < stations.length; i += 1) {
    const prefix = `stations[${i}]`
    const raw: unknown = stations[i]
    if (!isRecord(raw)) {
      return {
        code: 'invalid-outline-station',
        field: prefix,
        message: `expected ${prefix} to be an outline station object`,
      }
    }
    const shape = raw.shape
    if (shape !== 'custom' && shape !== 'rounded-rectangle') {
      return {
        code: 'invalid-outline-station',
        field: `${prefix}.shape`,
        message: `expected ${prefix}.shape to be "custom" or "rounded-rectangle"; got ${JSON.stringify(shape)}`,
      }
    }
    const allowed: readonly string[] =
      shape === 'custom' ? CUSTOM_STATION_FIELDS : ROUNDED_STATION_FIELDS
    for (const key of Object.keys(raw)) {
      if (!allowed.includes(key)) {
        return {
          code: 'invalid-outline-station',
          field: `${prefix}.${key}`,
          message: `unknown field "${key}" on ${prefix} (a ${shape} station carries only ${allowed.join(', ')})`,
        }
      }
    }
    if (!isFiniteNumber(raw.at)) {
      return {
        code: 'invalid-outline-station',
        field: `${prefix}.at`,
        message: `expected ${prefix}.at to be a finite number`,
      }
    }
    ats.push(raw.at)
    if (shape === 'custom') {
      if (!('points' in raw)) {
        return {
          code: 'invalid-outline-station',
          field: `${prefix}.points`,
          message: `expected ${prefix} to carry points`,
        }
      }
      const sectionIssue = validateSweepSectionPoints(raw.points)
      if (sectionIssue !== null) {
        const code: OutlineLoftIssueCode =
          sectionIssue.reason === 'invalid-section'
            ? 'invalid-loft-section'
            : sectionIssue.reason === 'degenerate-section'
              ? 'degenerate-loft-section'
              : 'self-intersecting-loft-section'
        let field = `${prefix}.points`
        if (sectionIssue.pointIndex !== undefined && sectionIssue.coordinate !== undefined) {
          field = `${prefix}.points[${sectionIssue.pointIndex}].${sectionIssue.coordinate}`
        } else if (sectionIssue.pointIndex !== undefined) {
          field = `${prefix}.points[${sectionIssue.pointIndex}]`
        }
        return { code, field, message: sectionIssue.message }
      }
      const area = sweepSectionSignedArea(raw.points as readonly SweepSectionPoint[])
      if (!(area > 0)) {
        return {
          code: 'clockwise-loft-section',
          field: `${prefix}.points`,
          message: `${prefix} points must be counter-clockwise (positive signed area); got signed area ${area} (clockwise outlines are rejected, never auto-reversed)`,
        }
      }
    } else {
      hasRounded = true
      const bad = validateRoundedStation(raw, prefix)
      if (bad) return bad
    }
  }
  for (let i = 1; i < ats.length; i += 1) {
    if (!(ats[i] > ats[i - 1])) {
      return {
        code: 'invalid-outline-station',
        field: `stations[${i}].at`,
        message: `station at values must strictly increase; stations[${i}].at (${ats[i]}) does not exceed stations[${i - 1}].at (${ats[i - 1]})`,
      }
    }
  }
  if (
    hasRounded &&
    Number.isSafeInteger(segments) &&
    (segments as number) >= MIN_OUTLINE_LOFT_SEGMENTS &&
    (segments as number) <= MAX_OUTLINE_LOFT_SEGMENTS &&
    (segments as number) % 4 !== 0
  ) {
    return {
      code: 'invalid-segments',
      field: 'segments',
      message: `expected segments to be divisible by 4 with rounded-rectangle stations (equal samples per corner); got ${segments}`,
    }
  }
  return null
}

/* ------------------------------ Normalization ----------------------------- */

function normalizeStation(station: OutlineStationInput): NormalizedOutlineStation {
  if (station.shape === 'custom') {
    return {
      shape: 'custom',
      at: station.at,
      points: station.points.map((p) => ({ x: p.x, y: p.y })),
    }
  }
  return {
    shape: 'rounded-rectangle',
    at: station.at,
    width: station.width,
    height: station.height,
    cornerRadii: [
      station.cornerRadii[0],
      station.cornerRadii[1],
      station.cornerRadii[2],
      station.cornerRadii[3],
    ],
    offsetX: station.offsetX ?? 0,
    offsetY: station.offsetY ?? 0,
    rotationDegrees: station.rotationDegrees ?? 0,
  }
}

/**
 * Resolve defaults and validate an outline loft spec. Throws a coded
 * {@link OutlineLoftError} naming the offending field; the edit
 * planner only calls this after DSL validation, so a throw there is
 * unreachable, while TypeScript callers get the same contract.
 */
export function normalizeOutlineLoftSpec(input: OutlineLoftInput): NormalizedOutlineLoftSpec {
  const stationsIssue = validateOutlineStationList(input.stations, input.segments)
  if (stationsIssue) {
    fail(stationsIssue.code, stationsIssue.field, stationsIssue.message)
  }
  if (
    !Number.isSafeInteger(input.segments) ||
    input.segments < MIN_OUTLINE_LOFT_SEGMENTS ||
    input.segments > MAX_OUTLINE_LOFT_SEGMENTS
  ) {
    fail(
      'invalid-segments',
      'segments',
      `expected segments to be a safe integer in the ${MIN_OUTLINE_LOFT_SEGMENTS}-${MAX_OUTLINE_LOFT_SEGMENTS} range; got ${String(input.segments)}`,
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
  if (!(OUTLINE_LOFT_INTERPOLATION_VALUES as readonly string[]).includes(interpolation)) {
    fail(
      'invalid-loft-interpolation',
      'interpolation',
      `expected interpolation to be one of ${OUTLINE_LOFT_INTERPOLATION_VALUES.join(', ')}; got ${String(interpolation)}`,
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
  if (input.smoothShading !== undefined && typeof input.smoothShading !== 'boolean') {
    fail('invalid-outline-station', 'smoothShading', 'expected smoothShading to be a boolean')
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
    stations: input.stations.map(normalizeStation),
    segments: input.segments,
    axis,
    interpolation,
    subdivisions,
    capStart: normalizeLoftCapInput(input.capStart, 'capStart'),
    capEnd: normalizeLoftCapInput(input.capEnd, 'capEnd'),
    smoothShading: input.smoothShading ?? false,
    totalIntervals,
    rings: totalIntervals + 1,
  }
}

/* --------------------------------- Counts -------------------------------- */

/**
 * Exact worst-case topology counts for an outline loft spec — pure
 * arithmetic on the resolution fields, so callers preflight budgets
 * before any vertex array is allocated. `faces`/`corners` charge every
 * side band and round-cap band as two triangles (the S01 joiner worst
 * case); cap rings, poles and their faces/corners are recounted per
 * cap kind.
 */
export function countLoftEndsGeometry(spec: {
  segments: number
  totalIntervals: number
  capStart: NormalizedLoftCap
  capEnd: NormalizedLoftCap
}): {
  vertices: number
  faces: number
  corners: number
  rings: number
  intervals: number
  sideCells: number
  capVertices: number
  capFaces: number
  capCorners: number
} {
  const rings = spec.totalIntervals + 1
  const sideCells = spec.totalIntervals * spec.segments
  const capCounts = (cap: NormalizedLoftCap): [number, number, number] => {
    switch (cap.type) {
      case 'flat':
        // Centre-vertex fan (see buildOutlineLoftIndexedMesh).
        return [1, spec.segments, 3 * spec.segments]
      case 'open':
        return [0, 0, 0]
      case 'point':
        return [1, spec.segments, 3 * spec.segments]
      case 'round': {
        const steps = cap.steps ?? MIN_ROUND_CAP_STEPS
        return [
          (steps - 1) * spec.segments + 1,
          (2 * steps - 1) * spec.segments,
          (6 * (steps - 1) + 3) * spec.segments,
        ]
      }
    }
  }
  const [startV, startF, startC] = capCounts(spec.capStart)
  const [endV, endF, endC] = capCounts(spec.capEnd)
  return {
    vertices: rings * spec.segments + startV + endV,
    faces: 2 * sideCells + startF + endF,
    corners: 6 * sideCells + startC + endC,
    rings,
    intervals: spec.totalIntervals,
    sideCells,
    capVertices: startV + endV,
    capFaces: startF + endF,
    capCorners: startC + endC,
  }
}

/* ---------------------------- Ring resolution ----------------------------- */

/** One resolved section-plane point. */
export interface OutlineSectionPoint {
  u: number
  v: number
}

/**
 * Perimeter-resample a closed CCW outline to `segments` points spaced
 * uniformly by arc length, starting at authored point 0: sample 0 is
 * that point verbatim (the seam anchor), the rest walk the edges.
 * The outline must already be validated (see
 * {@link validateOutlineStationList}).
 */
export function resampleClosedOutline(
  points: readonly SweepSectionPoint[],
  segments: number,
): OutlineSectionPoint[] {
  if (
    !Number.isSafeInteger(segments) ||
    segments < MIN_OUTLINE_LOFT_SEGMENTS ||
    segments > MAX_OUTLINE_LOFT_SEGMENTS
  ) {
    fail(
      'invalid-segments',
      'segments',
      `expected segments to be a safe integer in the ${MIN_OUTLINE_LOFT_SEGMENTS}-${MAX_OUTLINE_LOFT_SEGMENTS} range; got ${String(segments)}`,
    )
  }
  const edgeLengths: number[] = []
  let perimeter = 0
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i]
    const b = points[(i + 1) % points.length]
    const length = Math.hypot(b.x - a.x, b.y - a.y)
    edgeLengths.push(length)
    perimeter += length
  }
  if (!(perimeter > 0)) {
    fail('degenerate-loft-section', 'points', 'custom outline has zero perimeter')
  }
  const out: OutlineSectionPoint[] = [{ u: points[0].x, v: points[0].y }]
  let edge = 0
  let edgeStart = 0
  for (let m = 1; m < segments; m += 1) {
    const distance = (m * perimeter) / segments
    while (edge < points.length - 1 && edgeStart + edgeLengths[edge] < distance) {
      edgeStart += edgeLengths[edge]
      edge += 1
    }
    const a = points[edge]
    const b = points[(edge + 1) % points.length]
    const length = edgeLengths[edge]
    const t = length === 0 ? 0 : Math.min(1, Math.max(0, (distance - edgeStart) / length))
    out.push({ u: a.x + t * (b.x - a.x), v: a.y + t * (b.y - a.y) })
  }
  return out
}

interface RoundedCornerGeometry {
  centreU: number
  centreV: number
  tangentInU: number
  tangentInV: number
  tangentOutU: number
  tangentOutV: number
  startDegrees: number
}

/**
 * Equal-per-corner rounded-rectangle samples: `segments` (divisible by
 * 4) points, `segments / 4` per corner block starting exactly at the
 * corner's incoming tangent point (the sharp corner when its radius
 * is 0), then along the quarter arc and the outgoing straight edge.
 * Rotation/offset act after sampling, in the section plane.
 */
function roundedRectangleOutlinePoints(
  station: NormalizedRoundedOutlineStation,
  segments: number,
): OutlineSectionPoint[] {
  if (segments % 4 !== 0) {
    fail(
      'invalid-segments',
      'segments',
      `expected segments to be divisible by 4 with rounded-rectangle stations (equal samples per corner); got ${segments}`,
    )
  }
  const halfWidth = station.width / 2
  const halfHeight = station.height / 2
  const radii = station.cornerRadii
  const corners: RoundedCornerGeometry[] = [
    {
      centreU: -halfWidth + radii[0],
      centreV: -halfHeight + radii[0],
      tangentInU: -halfWidth,
      tangentInV: -halfHeight + radii[0],
      tangentOutU: -halfWidth + radii[0],
      tangentOutV: -halfHeight,
      startDegrees: 180,
    },
    {
      centreU: halfWidth - radii[1],
      centreV: -halfHeight + radii[1],
      tangentInU: halfWidth - radii[1],
      tangentInV: -halfHeight,
      tangentOutU: halfWidth,
      tangentOutV: -halfHeight + radii[1],
      startDegrees: 270,
    },
    {
      centreU: halfWidth - radii[2],
      centreV: halfHeight - radii[2],
      tangentInU: halfWidth,
      tangentInV: halfHeight - radii[2],
      tangentOutU: halfWidth - radii[2],
      tangentOutV: halfHeight,
      startDegrees: 0,
    },
    {
      centreU: -halfWidth + radii[3],
      centreV: halfHeight - radii[3],
      tangentInU: -halfWidth + radii[3],
      tangentInV: halfHeight,
      tangentOutU: -halfWidth,
      tangentOutV: halfHeight - radii[3],
      startDegrees: 90,
    },
  ]
  const perCorner = segments / 4
  const radians = (station.rotationDegrees * Math.PI) / 180
  const cosR = Math.cos(radians)
  const sinR = Math.sin(radians)
  const points: OutlineSectionPoint[] = []
  for (let i = 0; i < 4; i += 1) {
    const corner = corners[i]
    const next = corners[(i + 1) % 4]
    const radius = radii[i]
    const arcLength = radius > 0 ? radius * (Math.PI / 2) : 0
    const straightLength =
      Math.hypot(next.tangentInU - corner.tangentOutU, next.tangentInV - corner.tangentOutV)
    const blockLength = arcLength + straightLength
    for (let m = 0; m < perCorner; m += 1) {
      let u: number
      let v: number
      if (m === 0) {
        // Block seam: the incoming tangent point (or sharp corner) exactly.
        u = corner.tangentInU
        v = corner.tangentInV
      } else {
        const distance = (m / perCorner) * blockLength
        if (radius > 0 && distance <= arcLength) {
          const angle =
            (((corner.startDegrees + (distance / radius) * (180 / Math.PI)) * Math.PI) / 180)
          u = corner.centreU + radius * Math.cos(angle)
          v = corner.centreV + radius * Math.sin(angle)
        } else {
          const t = (distance - arcLength) / straightLength
          u = corner.tangentOutU + t * (next.tangentInU - corner.tangentOutU)
          v = corner.tangentOutV + t * (next.tangentInV - corner.tangentOutV)
        }
      }
      points.push({
        u: u * cosR - v * sinR + station.offsetX,
        v: u * sinR + v * cosR + station.offsetY,
      })
    }
  }
  return points
}

/** Resolve one normalized station to its `segments` section-plane points. */
export function resolveOutlineStationPoints(
  station: NormalizedOutlineStation,
  segments: number,
): OutlineSectionPoint[] {
  if (station.shape === 'custom') {
    return resampleClosedOutline(station.points, segments)
  }
  return roundedRectangleOutlinePoints(station, segments)
}

/* ------------------------------- Sampling -------------------------------- */

function flatten(points: readonly OutlineSectionPoint[]): number[] {
  const flat: number[] = []
  for (const point of points) flat.push(point.u, point.v)
  return flat
}

function signedArea2(ring: readonly OutlineSectionPoint[]): number {
  let sum = 0
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i]
    const b = ring[(i + 1) % ring.length]
    sum += a.u * b.v - b.u * a.v
  }
  return sum / 2
}

function checkSampledRing(ring: readonly OutlineSectionPoint[], ringIndex: number): void {
  let minU = Infinity
  let maxU = -Infinity
  let minV = Infinity
  let maxV = -Infinity
  for (const point of ring) {
    if (!Number.isFinite(point.u) || !Number.isFinite(point.v)) {
      fail('invalid-loft-sample', 'stations', `sampled ring ${ringIndex} has a nonfinite section point`)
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

function cellFail(error: unknown, field: string, message: string): never {
  if (error instanceof ControlSurfaceError) {
    fail(
      error.code === 'reversed-surface-cell' ? 'reversed-loft-cell' : 'collapsed-loft-cell',
      field,
      message,
    )
  }
  throw error
}

/**
 * Sample a normalized spec into ring-major vertices (`index = ring *
 * segments + j`), section-plane rings, axial positions and side cells
 * (legacy band loop order, seam welded by modulo). Throws a coded
 * {@link OutlineLoftError} for over-budget worst-case counts,
 * nonfinite samples, nonpositive interpolated dimensions and
 * collapsed/reversed side cells (via the S01 joiner).
 */
export function sampleOutlineLoft(spec: NormalizedOutlineLoftSpec): {
  vertices: Triple[]
  rings: OutlineSectionPoint[][]
  ats: number[]
  cells: Array<readonly [number, number, number, number]>
} {
  const counts = countLoftEndsGeometry(spec)
  if (
    counts.vertices > MAX_GENERATED_MESH_VERTICES ||
    counts.faces > MAX_GENERATED_MESH_FACES ||
    counts.corners > MAX_GENERATED_MESH_CORNERS
  ) {
    fail(
      'expansion-budget-exceeded',
      'stations',
      `outline loft would generate ${counts.vertices} vertices and up to ${counts.faces} faces (worst-case cell splits and cap rings), exceeding the generated-mesh caps (${MAX_GENERATED_MESH_VERTICES} vertices, ${MAX_GENERATED_MESH_FACES} faces, ${MAX_GENERATED_MESH_CORNERS} corners)`,
    )
  }
  const at0 = spec.stations[0].at
  const atLast = spec.stations[spec.stations.length - 1].at
  const span = atLast - at0
  const knots: VectorKnot[] = spec.stations.map((station) => ({
    t: (station.at - at0) / span,
    value: flatten(resolveOutlineStationPoints(station, spec.segments)),
  }))
  let sampledValues: number[][]
  try {
    sampledValues = sampleVectorProfile(
      knots,
      spec.interpolation,
      spec.subdivisions,
    ).map((sample) => sample.value)
  } catch (error) {
    if (error instanceof ProfileMathError) {
      fail(
        error.code === 'interpolation-mode'
          ? 'invalid-loft-interpolation'
          : 'invalid-loft-subdivisions',
        'stations',
        error.message,
      )
    }
    throw error
  }
  const ats = stationSchedule(
    spec.stations.map((station) => station.at),
    spec.subdivisions,
  )
  const rings: OutlineSectionPoint[][] = sampledValues.map((values, ringIndex) => {
    const ring: OutlineSectionPoint[] = []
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
    const corners = cell.map((idx) => vertices[idx]) as [Triple, Triple, Triple, Triple]
    try {
      buildSurfaceCellFaces(cell, corners)
    } catch (error) {
      cellFail(error, 'stations', error instanceof Error ? error.message : String(error))
    }
  }
  return { vertices, rings, ats, cells }
}

/* ------------------------------ Mesh build ------------------------------- */

/**
 * Build the indexed outline loft mesh: sampled side rings/cells plus
 * the start and end caps. Flat caps are centre-vertex fans in the end
 * plane (start reversed, end forward); point caps are fans to one pole
 * vertex; round caps
 * add `steps - 1` quarter-ellipse rings scaled about the end ring's
 * centroid, banded through the S01 joiner, terminating in one shared
 * pole. Depth is normalized outward along the end axis on every loft
 * axis. `smoothShading` tags side bands and round-cap bands only.
 */
export function buildOutlineLoftIndexedMesh(
  spec: NormalizedOutlineLoftSpec,
): { vertices: Triple[]; faces: MeshFaceInput[] } {
  const sampled = sampleOutlineLoft(spec)
  const vertices: Triple[] = [...sampled.vertices]
  const faces: MeshFaceInput[] = []
  const smoothFace = (indices: number[]): MeshFaceInput =>
    spec.smoothShading ? { indices, smoothShading: true } : { indices }
  const flatFace = (indices: number[]): MeshFaceInput => ({ indices })

  for (const cell of sampled.cells) {
    const corners = cell.map((idx) => vertices[idx]) as [Triple, Triple, Triple, Triple]
    let loops: number[][]
    try {
      loops = buildSurfaceCellFaces(cell, corners)
    } catch (error) {
      cellFail(error, 'stations', error instanceof Error ? error.message : String(error))
    }
    for (const loop of loops!) {
      faces.push(smoothFace(loop))
    }
  }

  const segments = spec.segments
  const buildCap = (which: 'start' | 'end'): void => {
    const cap = which === 'start' ? spec.capStart : spec.capEnd
    if (cap.type === 'open') return
    const ringIndex = which === 'start' ? 0 : sampled.rings.length - 1
    const ring = sampled.rings[ringIndex]
    const atEnd = sampled.ats[ringIndex]
    const sign = which === 'start' ? -1 : 1
    const ringIndices = Array.from({ length: segments }, (_, j) => ringIndex * segments + j)
    // Centroid of the end ring (section plane); cap fans/rings centre here.
    // Flat caps are centroid fans, not ngons: resampled rings carry
    // collinear samples along straight edges, which degenerate the
    // generated-mesh gate's ngon fan triangulation from the loop start.
    let cu = 0
    let cv = 0
    for (const point of ring) {
      cu += point.u
      cv += point.v
    }
    cu /= segments
    cv /= segments
    if (cap.type === 'flat') {
      const centreIndex = vertices.length
      vertices.push(mapPoint(spec.axis, cu, cv, atEnd))
      for (let j = 0; j < segments; j += 1) {
        const next = (j + 1) % segments
        faces.push(
          flatFace(
            which === 'start'
              ? [ringIndices[j], centreIndex, ringIndices[next]]
              : [ringIndices[j], ringIndices[next], centreIndex],
          ),
        )
      }
      return
    }
    const depth = cap.depth ?? 0
    let poleIndex = -1
    const pushPole = (): void => {
      poleIndex = vertices.length
      vertices.push(mapPoint(spec.axis, cu, cv, atEnd + sign * depth))
    }
    const poleFan = (prevIndices: number[]): void => {
      for (let j = 0; j < segments; j += 1) {
        const next = (j + 1) % segments
        faces.push(
          flatFace(
            which === 'start'
              ? [prevIndices[j], poleIndex, prevIndices[next]]
              : [prevIndices[j], prevIndices[next], poleIndex],
          ),
        )
      }
    }
    if (cap.type === 'point') {
      pushPole()
      poleFan(ringIndices)
      return
    }
    // Round: quarter-ellipse rings toward one shared pole.
    const steps = cap.steps ?? MIN_ROUND_CAP_STEPS
    let prevIndices = ringIndices
    for (let step = 1; step < steps; step += 1) {
      const phi = (step / steps) * (Math.PI / 2)
      const scale = Math.cos(phi)
      const at = atEnd + sign * depth * Math.sin(phi)
      const curIndices: number[] = []
      for (const point of ring) {
        curIndices.push(
          vertices.push(mapPoint(spec.axis, cu + (point.u - cu) * scale, cv + (point.v - cv) * scale, at)) - 1,
        )
      }
      for (let j = 0; j < segments; j += 1) {
        const next = (j + 1) % segments
        const quad: readonly [number, number, number, number] =
          which === 'start'
            ? [prevIndices[j], curIndices[j], curIndices[next], prevIndices[next]]
            : [prevIndices[j], prevIndices[next], curIndices[next], curIndices[j]]
        const corners = quad.map((idx) => vertices[idx]) as [Triple, Triple, Triple, Triple]
        let loops: number[][]
        try {
          loops = buildSurfaceCellFaces(quad, corners)
        } catch (error) {
          cellFail(error, which === 'start' ? 'capStart' : 'capEnd', error instanceof Error ? error.message : String(error))
        }
        for (const loop of loops!) {
          faces.push(smoothFace(loop))
        }
      }
      prevIndices = curIndices
    }
    pushPole()
    poleFan(prevIndices)
  }

  buildCap('start')
  buildCap('end')
  return { vertices, faces }
}

/** Placement + appearance for a built outline loft part. */
export interface CreateOutlineLoftPartOptions extends OutlineLoftInput {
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
 * Validate an outline loft spec and build the complete native part via
 * the shared generatedMesh gate. Geometry rejections (collapsed or
 * reversed cells, nonpositive interpolated dimensions, over-budget
 * worst-case counts including cap rings, nonfinite samples) return the
 * first issue and no part, addressed at `${path}.stations` (or the
 * offending cap field).
 */
export function createOutlineLoftPart(
  options: CreateOutlineLoftPartOptions,
): BuildGeneratedPartResult {
  const spec = normalizeOutlineLoftSpec(options)
  let indexed: { vertices: Triple[]; faces: MeshFaceInput[] }
  try {
    indexed = buildOutlineLoftIndexedMesh(spec)
  } catch (error) {
    if (error instanceof OutlineLoftError) {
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
