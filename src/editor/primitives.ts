/**
 * Canonical editable meshes for the Add menu.
 *
 * Primitives are modelled in local space with +Y up. Basic solids fit within
 * a unit cube; presets can use different proportions. The plane lies on the
 * local ground plane. A part's transform supplies scaling, rotation and
 * placement. Face loops wind counter-clockwise as seen from outside the solid.
 *
 * Face and vertex ids derive from the caller's prefix. Callers must use a
 * prefix that is unique per part so generated ids remain unique across a
 * document and survive a save/reopen round trip.
 */

import {
  createIdentityTransform,
  createPart,
  type Mesh,
  type MeshVertex,
  type PartRecord,
  type Rgba,
  type SolidFace,
  type Transform,
  type Vec3,
} from './document'

export const PRIMITIVE_KINDS = [
  'box',
  'chamfered-box',
  'plane',
  'cylinder',
  'tube',
  'sphere',
  'wedge',
  'pyramid',
  'car-body',
] as const

export type PrimitiveKind = (typeof PRIMITIVE_KINDS)[number]

/** Fixed narrow chamfer for the Chamfered Box preset, in model units. */
export const CHAMFER_BEVEL = 0.08

/**
 * Radial segment presets for the round primitives. Omission means the
 * default of 8, which preserves the original low-sided geometry exactly.
 */
export const ROUND_PRIMITIVE_SEGMENT_VALUES = [8, 16, 32] as const

export type RoundPrimitiveSegments =
  (typeof ROUND_PRIMITIVE_SEGMENT_VALUES)[number]

/** Default radial segments for cylinder, tube and sphere creation. */
export const DEFAULT_ROUND_PRIMITIVE_SEGMENTS: RoundPrimitiveSegments = 8

/** The only primitive kinds that accept a `segments` preset. */
export const ROUND_PRIMITIVE_KINDS = ['cylinder', 'tube', 'sphere'] as const

export type RoundPrimitiveKind = (typeof ROUND_PRIMITIVE_KINDS)[number]

export function isRoundPrimitiveKind(
  kind: PrimitiveKind,
): kind is RoundPrimitiveKind {
  return (ROUND_PRIMITIVE_KINDS as readonly string[]).includes(kind)
}

export function isRoundPrimitiveSegments(
  value: unknown,
): value is RoundPrimitiveSegments {
  return (
    typeof value === 'number' &&
    (ROUND_PRIMITIVE_SEGMENT_VALUES as readonly number[]).includes(value)
  )
}

function resolveSmoothShading(options: PrimitiveMeshOptions): boolean {
  if (options.smoothShading === undefined) {
    return false
  }
  if (typeof options.smoothShading !== 'boolean') {
    throw new Error(
      `smoothShading must be a boolean; got ${JSON.stringify(options.smoothShading)}`,
    )
  }
  return options.smoothShading
}

function resolveRoundSegments(options: PrimitiveMeshOptions): number {
  const segments = options.segments ?? DEFAULT_ROUND_PRIMITIVE_SEGMENTS
  if (!isRoundPrimitiveSegments(segments)) {
    throw new Error(
      `segments must be one of ${ROUND_PRIMITIVE_SEGMENT_VALUES.join(', ')}; got ${JSON.stringify(segments)}`,
    )
  }
  return segments
}

/** Low-sided cylinder, matching the Add menu's eight-sided description. */
export const CYLINDER_SEGMENTS = 8

/** Low-sided tube, matching the cylinder's eight-sided outer silhouette. */
export const TUBE_SEGMENTS = 8

/** Practical fixed wall thickness for the editable tube, in model units. */
export const TUBE_WALL_THICKNESS = 0.12

/** Outer radius of the unit-sized tube primitive. */
export const TUBE_OUTER_RADIUS = 0.5

/** Inner bore radius derived from the outer radius and wall thickness. */
export const TUBE_INNER_RADIUS = TUBE_OUTER_RADIUS - TUBE_WALL_THICKNESS

/** Longitudinal divisions of the low-resolution sphere. */
export const SPHERE_SEGMENTS = 8

/** Neutral base colour for a newly added primitive with no texture. */
export const DEFAULT_PRIMITIVE_BASE_COLOR: Rgba = [200, 200, 200, 255]

/**
 * `create-arc` geometry budgets (lowpoly-modler-1p3.9). Mirrored in
 * `editBatchDeclarations.ts` (kept dependency-free for the schema
 * generator); `createArc.test.ts` pins the two sets equal. The hard
 * per-axis caps keep a single command's topology sane; the shared
 * expansion budgets (faces per command / per batch) still apply on top.
 */
export const MIN_ARC_SEGMENTS = 1
export const MAX_ARC_SEGMENTS = 256
/** Smallest closed cross-section polygon is a triangle. */
export const MIN_ARC_TUBE_SEGMENTS = 3
export const MAX_ARC_TUBE_SEGMENTS = 64
/** Largest accepted absolute arc span, in degrees. */
export const MAX_ARC_SPAN_DEGREES = 360

/**
 * `lathe-profile` geometry budgets (lowpoly-modler-1p3.10). Mirrored in
 * `editBatchDeclarations.ts` (kept dependency-free for the schema
 * generator); `latheProfile.test.ts` pins the two sets equal. `segments`
 * is the angular resolution (same ceiling as arc rings); the profile cap
 * bounds the O(n^2) self-intersection check and one command's bands.
 */
export const MIN_LATHE_SEGMENTS = 3
export const MAX_LATHE_SEGMENTS = 256
export const MIN_LATHE_PROFILE_POINTS = 2
export const MAX_LATHE_PROFILE_POINTS = 64

/**
 * `sweep-profile` geometry budgets (lowpoly-modler-1p3.11). Mirrored in
 * `editBatchDeclarations.ts` (kept dependency-free for the schema
 * generator); `sweepProfile.test.ts` pins the two sets equal. The path
 * cap bounds one command's rings; the section cap bounds the quadratic
 * self-intersection check. The shared expansion budgets still cap the
 * generated face product on top.
 */
export const MIN_SWEEP_PATH_POINTS = 2
/** Closed paths need at least 3 points (enforced by validation). */
export const MIN_SWEEP_CLOSED_PATH_POINTS = 3
export const MAX_SWEEP_PATH_POINTS = 64
export const MIN_SWEEP_SECTION_POINTS = 3
export const MAX_SWEEP_SECTION_POINTS = 32
/**
 * Largest legal direction change at a path point, in degrees. A bend at
 * or beyond this (unit tangents with dot < cos(175°)) is an ambiguous
 * reversal: the bisector tangent degenerates and parallel transport has
 * no stable shortest arc. Exact 180° reversal always rejects.
 */
export const MAX_SWEEP_BEND_DEGREES = 175

/**
 * `loft-profile` budgets (lowpoly-modler-e9n.6). Mirrored in
 * `editBatchDeclarations.ts` (kept dependency-free for the schema
 * generator); `loftProfile.test.ts` pins the two sets equal. Station and
 * point caps bound one command's topology; the shared expansion budgets
 * still cap the generated face product per batch on top.
 */
export const MIN_LOFT_STATIONS = 2
export const MAX_LOFT_STATIONS = 32
export const MIN_LOFT_POINTS = 3
export const MAX_LOFT_POINTS = 32

/** One `(radius, height)` profile point, revolved about the local +Y axis. */
export interface LatheProfilePoint {
  /** Distance from the +Y axis. Finite and >= 0; 0 only at an open end. */
  radius: number
  /** Height along +Y. Finite; any sign, non-monotonic allowed. */
  height: number
}

export interface LatheMeshOptions {
  /** Unique id prefix; use the owning part id (as `createPrimitivePart` does). */
  idPrefix: string
  /** Overrides the default face colours. */
  baseColor?: Rgba
  /** Open polyline in the (radius, height) half-plane; see {@link validateLatheProfilePoints}. */
  profile: readonly LatheProfilePoint[]
  /** Angular intervals around +Y: integer 3..256. The seam is welded. */
  segments: number
  /**
   * When true, each open end at radius > 0 is fan-capped to an axis centre
   * vertex at `(0, height, 0)`. Ends already at a pole stay pole-closed
   * (no extra centre). Defaults to false (annular holes left open).
   */
  closed?: boolean
  /**
   * When true, band faces (including pole fans) are tagged smooth and
   * closure caps stay flat. Defaults to flat.
   */
  smoothShading?: boolean
}

export interface CreateLathePartOptions extends Omit<LatheMeshOptions, 'idPrefix'> {
  id: string
  name: string
  parentGroupId?: string | null
  /** Override the default ground-resting placement. */
  transform?: Transform
}

/**
 * Exact topology counts for a lathe. Vertices: one ring of `segments`
 * vertices per non-pole profile point, plus one pole vertex per pole end,
 * plus one cap-centre vertex per closure-capped open end. Faces: per band,
 * `segments` quads, or `segments` triangles when exactly one band end is a
 * pole; plus `segments` triangles per closure cap fan.
 */
export function countLatheGeometry(options: {
  profile: readonly LatheProfilePoint[]
  segments: number
  closed?: boolean
}): { vertices: number; faces: number } {
  const { profile, segments } = options
  const closed = options.closed ?? false
  const firstPole = profile[0]?.radius === 0
  const lastPole = profile[profile.length - 1]?.radius === 0
  const nonPolePoints = profile.filter((p) => p.radius !== 0).length
  const poles = (firstPole ? 1 : 0) + (lastPole ? 1 : 0)
  const capStarts = closed && !firstPole
  const capEnds = closed && !lastPole
  let faces = (capStarts ? segments : 0) + (capEnds ? segments : 0)
  for (let i = 0; i < profile.length - 1; i += 1) {
    faces += segments // quad or pole-fan triangle per angular step, either way `segments`
  }
  return {
    vertices: nonPolePoints * segments + poles + (capStarts ? 1 : 0) + (capEnds ? 1 : 0),
    faces,
  }
}

export type LatheProfileIssueReason =
  | 'invalid-profile'
  | 'invalid-radius'
  | 'invalid-height'
  | 'interior-pole'
  | 'degenerate-segment'
  | 'self-intersecting'

export interface LatheProfileIssue {
  reason: LatheProfileIssueReason
  message: string
  pointIndex?: number
  segmentIndex?: number
  otherSegmentIndex?: number
}

type LathePt = { r: number; h: number }

function cross2(a: LathePt, b: LathePt, c: LathePt): number {
  // z of (b-a) x (c-a)
  return (b.r - a.r) * (c.h - a.h) - (b.h - a.h) * (c.r - a.r)
}

function onSegment2(a: LathePt, b: LathePt, p: LathePt): boolean {
  return (
    p.r >= Math.min(a.r, b.r) && p.r <= Math.max(a.r, b.r) &&
    p.h >= Math.min(a.h, b.h) && p.h <= Math.max(a.h, b.h)
  )
}

/** Do closed 2D segments p1p2 and p3p4 share any point (incl. collinear overlap)? */
function segmentsTouch2(p1: LathePt, p2: LathePt, p3: LathePt, p4: LathePt): boolean {
  const d1 = cross2(p3, p4, p1)
  const d2 = cross2(p3, p4, p2)
  const d3 = cross2(p1, p2, p3)
  const d4 = cross2(p1, p2, p4)
  if (
    ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
    ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
  ) {
    return true
  }
  if (d1 === 0 && onSegment2(p3, p4, p1)) return true
  if (d2 === 0 && onSegment2(p3, p4, p2)) return true
  if (d3 === 0 && onSegment2(p1, p2, p3)) return true
  if (d4 === 0 && onSegment2(p1, p2, p4)) return true
  return false
}

/**
 * Validate a lathe profile (shared by the builder here and the DSL
 * validator in `editDsl.ts`). Rules, in check order:
 *
 * - an array of 2..64 points; each point an exact `{radius, height}`
 *   record of finite numbers (`invalid-profile` / `invalid-radius` /
 *   `invalid-height`);
 * - `radius >= 0` everywhere (`invalid-radius`); `radius == 0` only as the
 *   first and/or last point — an interior axis point would pinch the
 *   surface to a ring of zero width (`interior-pole`);
 * - no zero-length segment (duplicate consecutive points, or a band whose
 *   both ends are poles, which revolves to a line) (`degenerate-segment`);
 * - no backtracking adjacent pair: collinear adjacent segments continuing
 *   in the same direction are legal, but reversing back over the previous
 *   segment overlaps surface (`self-intersecting`);
 * - the polyline does not self-intersect in the (r, h) plane: any two
 *   non-adjacent segments that properly cross, touch at endpoints, or
 *   collinearly overlap reject (`self-intersecting`). Adjacent segments
 *   sharing only their common endpoint are legal; height-equal shoulders
 *   and direction reversals in h (hollow cups) are legal.
 *
 * Returns the first issue found, or null when the profile is valid.
 */
export function validateLatheProfilePoints(
  profile: unknown,
): LatheProfileIssue | null {
  if (!Array.isArray(profile)) {
    return { reason: 'invalid-profile', message: 'expected profile to be an array of {radius, height} points' }
  }
  if (profile.length < MIN_LATHE_PROFILE_POINTS) {
    return {
      reason: 'invalid-profile',
      message: `expected profile to have at least ${MIN_LATHE_PROFILE_POINTS} points; got ${profile.length}`,
    }
  }
  if (profile.length > MAX_LATHE_PROFILE_POINTS) {
    return {
      reason: 'invalid-profile',
      message: `expected profile to have at most ${MAX_LATHE_PROFILE_POINTS} points; got ${profile.length}`,
    }
  }
  const points: LathePt[] = []
  for (let i = 0; i < profile.length; i += 1) {
    const point: unknown = profile[i]
    if (typeof point !== 'object' || point === null || Array.isArray(point)) {
      return { reason: 'invalid-profile', message: `expected profile[${i}] to be a {radius, height} object`, pointIndex: i }
    }
    const record = point as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (key !== 'radius' && key !== 'height') {
        return { reason: 'invalid-profile', message: `unknown field "${key}" on profile[${i}]`, pointIndex: i }
      }
    }
    if (!('radius' in record) || !('height' in record)) {
      const missing = 'radius' in record ? 'height' : 'radius'
      return {
        reason: missing === 'radius' ? 'invalid-radius' : 'invalid-height',
        message: `expected profile[${i}] to have finite radius and height; missing ${missing}`,
        pointIndex: i,
      }
    }
    if (typeof record.radius !== 'number' || !Number.isFinite(record.radius) || record.radius < 0) {
      return {
        reason: 'invalid-radius',
        message: `expected profile[${i}].radius to be a finite number >= 0; got ${JSON.stringify(record.radius)}`,
        pointIndex: i,
      }
    }
    if (typeof record.height !== 'number' || !Number.isFinite(record.height)) {
      return {
        reason: 'invalid-height',
        message: `expected profile[${i}].height to be a finite number; got ${JSON.stringify(record.height)}`,
        pointIndex: i,
      }
    }
    points.push({ r: record.radius, h: record.height })
  }
  const last = points.length - 1
  for (let i = 1; i < last; i += 1) {
    if (points[i].r === 0) {
      return {
        reason: 'interior-pole',
        message: `profile[${i}] has radius 0; an axis point is only allowed as the first or last profile point (an interior pole pinches the surface)`,
        pointIndex: i,
      }
    }
  }
  for (let i = 0; i < last; i += 1) {
    const a = points[i]
    const b = points[i + 1]
    if (a.r === b.r && a.h === b.h) {
      return {
        reason: 'degenerate-segment',
        message: `profile segment ${i} has zero length (duplicate consecutive points profile[${i}] and profile[${i + 1}])`,
        pointIndex: i + 1,
        segmentIndex: i,
      }
    }
    if (a.r === 0 && b.r === 0) {
      return {
        reason: 'degenerate-segment',
        message: `profile segment ${i} joins two axis poles and revolves to a line with no surface`,
        segmentIndex: i,
      }
    }
  }
  // Adjacent backtracking: collinear reversal overlaps the previous segment.
  for (let i = 0; i < last - 1; i += 1) {
    const a = points[i]
    const b = points[i + 1]
    const c = points[i + 2]
    const ux = b.r - a.r
    const uy = b.h - a.h
    const vx = c.r - b.r
    const vy = c.h - b.h
    if (ux * vy - uy * vx === 0 && ux * vx + uy * vy < 0) {
      return {
        reason: 'self-intersecting',
        message: `profile segments ${i} and ${i + 1} backtrack over each other (collinear reversal)`,
        segmentIndex: i,
        otherSegmentIndex: i + 1,
      }
    }
  }
  // Non-adjacent segment pairs must not cross, touch, or overlap.
  for (let i = 0; i < last; i += 1) {
    for (let j = i + 2; j < last; j += 1) {
      if (segmentsTouch2(points[i], points[i + 1], points[j], points[j + 1])) {
        return {
          reason: 'self-intersecting',
          message: `profile segments ${i} and ${j} intersect or touch in the (radius, height) plane; the profile self-intersects`,
          segmentIndex: i,
          otherSegmentIndex: j,
        }
      }
    }
  }
  return null
}

function resolveLatheOptions(options: LatheMeshOptions): { closed: boolean; smooth: boolean } {
  const issue = validateLatheProfilePoints(options.profile)
  if (issue !== null) {
    throw new Error(`lathe profile is invalid: ${issue.message}`)
  }
  if (
    !Number.isSafeInteger(options.segments) ||
    options.segments < MIN_LATHE_SEGMENTS ||
    options.segments > MAX_LATHE_SEGMENTS
  ) {
    throw new Error(
      `lathe segments must be an integer in ${MIN_LATHE_SEGMENTS}-${MAX_LATHE_SEGMENTS}; got ${JSON.stringify(options.segments)}`,
    )
  }
  if (options.closed !== undefined && typeof options.closed !== 'boolean') {
    throw new Error(`lathe closed must be a boolean; got ${JSON.stringify(options.closed)}`)
  }
  const smooth =
    options.smoothShading !== undefined &&
    resolveSmoothShading({ idPrefix: options.idPrefix, smoothShading: options.smoothShading })
  return { closed: options.closed ?? false, smooth }
}

export interface ArcMeshOptions {
  /** Unique id prefix; use the owning part id (as `createPrimitivePart` does). */
  idPrefix: string
  /** Overrides the default face colours. */
  baseColor?: Rgba
  /** Centreline radius from the +Y axis. Finite and > 0. */
  radius: number
  /** Tube cross-section radius. Finite, > 0 and < `radius`. */
  tubeRadius: number
  /**
   * Signed sweep in degrees, finite, non-zero, |span| <= 360. Angle 0 is
   * +X and increasing angle goes toward +Z (the XZ plane about +Y).
   * Negative spans sweep the other way. |span| = 360 is a complete,
   * seam-welded loop.
   */
  spanDegrees: number
  /** Arc intervals along the sweep: integer 1..256. */
  arcSegments: number
  /** Cross-section sides: integer 3..64. Index 0 sits at outward radial. */
  tubeSegments: number
  /**
   * Fan caps (centre vertex + one triangle per cross-section edge) at
   * each open end of a partial arc. Defaults to true. A complete 360
   * loop has no open ends, so caps are ignored there (no cap faces or
   * centre vertices are emitted).
   */
  caps?: boolean
  /**
   * When true, side quads are tagged smooth (caps stay flat), matching
   * the cylinder/tube convention. Defaults to flat.
   */
  smoothShading?: boolean
}

export interface CreateArcPartOptions extends Omit<ArcMeshOptions, 'idPrefix'> {
  id: string
  name: string
  parentGroupId?: string | null
  /** Override the default ground-resting placement. */
  transform?: Transform
}

/**
 * Exact topology counts for an arc. Partial (|span| < 360): rings =
 * arcSegments+1, side quads = arcSegments*tubeSegments, plus (caps ?
 * 2*tubeSegments fan triangles : 0) and 2 cap-centre vertices when capped.
 * Complete (|span| = 360): rings = arcSegments (seam welded, wrap quads),
 * side faces = arcSegments*tubeSegments, no caps regardless of `caps`.
 */
export function countArcGeometry(options: {
  spanDegrees: number
  arcSegments: number
  tubeSegments: number
  caps?: boolean
}): { vertices: number; faces: number } {
  const complete = Math.abs(options.spanDegrees) === 360
  const rings = complete ? options.arcSegments : options.arcSegments + 1
  const capped = !complete && (options.caps ?? true)
  return {
    vertices: rings * options.tubeSegments + (capped ? 2 : 0),
    faces:
      options.arcSegments * options.tubeSegments +
      (capped ? 2 * options.tubeSegments : 0),
  }
}

function resolveArcOptions(options: ArcMeshOptions): {
  caps: boolean
  smooth: boolean
  complete: boolean
} {
  const { radius, tubeRadius, spanDegrees, arcSegments, tubeSegments } = options
  if (typeof radius !== 'number' || !Number.isFinite(radius) || radius <= 0) {
    throw new Error(`arc radius must be a finite number greater than 0; got ${JSON.stringify(radius)}`)
  }
  if (typeof tubeRadius !== 'number' || !Number.isFinite(tubeRadius) || tubeRadius <= 0) {
    throw new Error(`arc tubeRadius must be a finite number greater than 0; got ${JSON.stringify(tubeRadius)}`)
  }
  if (tubeRadius >= radius) {
    throw new Error(
      `arc tubeRadius (${tubeRadius}) must be less than radius (${radius}); at or past the radius the tube hole closes and the swept ring self-intersects`,
    )
  }
  if (
    typeof spanDegrees !== 'number' ||
    !Number.isFinite(spanDegrees) ||
    spanDegrees === 0 ||
    Math.abs(spanDegrees) > MAX_ARC_SPAN_DEGREES
  ) {
    throw new Error(
      `arc spanDegrees must be finite, non-zero and within ±${MAX_ARC_SPAN_DEGREES}; got ${JSON.stringify(spanDegrees)}`,
    )
  }
  if (
    !Number.isSafeInteger(arcSegments) ||
    arcSegments < MIN_ARC_SEGMENTS ||
    arcSegments > MAX_ARC_SEGMENTS
  ) {
    throw new Error(
      `arc arcSegments must be an integer in ${MIN_ARC_SEGMENTS}-${MAX_ARC_SEGMENTS}; got ${JSON.stringify(arcSegments)}`,
    )
  }
  if (
    !Number.isSafeInteger(tubeSegments) ||
    tubeSegments < MIN_ARC_TUBE_SEGMENTS ||
    tubeSegments > MAX_ARC_TUBE_SEGMENTS
  ) {
    throw new Error(
      `arc tubeSegments must be an integer in ${MIN_ARC_TUBE_SEGMENTS}-${MAX_ARC_TUBE_SEGMENTS}; got ${JSON.stringify(tubeSegments)}`,
    )
  }
  if (options.caps !== undefined && typeof options.caps !== 'boolean') {
    throw new Error(`arc caps must be a boolean; got ${JSON.stringify(options.caps)}`)
  }
  const smooth =
    options.smoothShading !== undefined &&
    resolveSmoothShading({ idPrefix: options.idPrefix, smoothShading: options.smoothShading })
  return {
    caps: options.caps ?? true,
    smooth,
    complete: Math.abs(spanDegrees) === MAX_ARC_SPAN_DEGREES,
  }
}

export interface PrimitiveMeshOptions {
  /** Unique id prefix; use the owning part id to keep ids document-wide unique. */
  idPrefix: string
  /** Overrides the primitive's default face colours. */
  baseColor?: Rgba
  /**
   * Radial segments for cylinder, tube and sphere only (8, 16 or 32).
   * Omission means 8, preserving the original default geometry exactly.
   */
  segments?: RoundPrimitiveSegments
  /**
   * Smooth-shading opt-in for cylinder, tube and sphere only. When true,
   * cylinder walls, tube inner/outer walls, and the whole sphere surface
   * are tagged smooth; cylinder caps and tube rims stay flat. Omission
   * (or false) preserves the original flat shading exactly.
   */
  smoothShading?: boolean
}

export interface CreatePrimitivePartOptions {
  id: string
  name: string
  kind: PrimitiveKind
  parentGroupId?: string | null
  baseColor?: Rgba
  /** Radial segments for cylinder, tube and sphere only; defaults to 8. */
  segments?: RoundPrimitiveSegments
  /** Smooth-shading opt-in for cylinder, tube and sphere only; defaults to flat. */
  smoothShading?: boolean
  /** Override the default placement that rests the part on the ground grid. */
  transform?: Transform
}

function makeVertex(id: string, x: number, y: number, z: number): MeshVertex {
  return { id, position: { x, y, z } }
}

function makeFace(
  id: string,
  vertexIds: string[],
  baseColor: Rgba,
  smooth = false,
): SolidFace {
  return {
    id,
    vertexIds,
    baseColor,
    textureId: null,
    slot: null,
    uvs: null,
    ...(smooth ? { smoothShading: true as const } : {}),
  }
}

function ringPosition(
  index: number,
  segments: number,
  radius: number,
  y: number,
): Vec3 {
  const angle = (index / segments) * Math.PI * 2
  return {
    x: Math.sin(angle) * radius,
    y,
    z: Math.cos(angle) * radius,
  }
}

/** Unit cube: 8 vertices and 6 outward quads, centred on the origin. */
export function createBoxMesh(options: PrimitiveMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const vertexId = (index: number): string => `${idPrefix}-vertex-${index}`

  const vertices: MeshVertex[] = [
    makeVertex(vertexId(0), -0.5, -0.5, -0.5),
    makeVertex(vertexId(1), 0.5, -0.5, -0.5),
    makeVertex(vertexId(2), 0.5, -0.5, 0.5),
    makeVertex(vertexId(3), -0.5, -0.5, 0.5),
    makeVertex(vertexId(4), -0.5, 0.5, -0.5),
    makeVertex(vertexId(5), 0.5, 0.5, -0.5),
    makeVertex(vertexId(6), 0.5, 0.5, 0.5),
    makeVertex(vertexId(7), -0.5, 0.5, 0.5),
  ]

  const faces: SolidFace[] = [
    makeFace(`${idPrefix}-face-bottom`, [0, 1, 2, 3].map(vertexId), baseColor),
    makeFace(`${idPrefix}-face-top`, [4, 7, 6, 5].map(vertexId), baseColor),
    makeFace(`${idPrefix}-face-front`, [3, 2, 6, 7].map(vertexId), baseColor),
    makeFace(`${idPrefix}-face-back`, [1, 0, 4, 5].map(vertexId), baseColor),
    makeFace(`${idPrefix}-face-right`, [2, 1, 5, 6].map(vertexId), baseColor),
    makeFace(`${idPrefix}-face-left`, [0, 3, 7, 4].map(vertexId), baseColor),
  ]

  return { vertices, faces }
}

/**
 * Unit cube with a fixed narrow chamfer along every edge.
 *
 * Each cube corner becomes three inset vertices, one on each adjoining major
 * face. The six major faces stay convex quads, the twelve edges become bevel
 * quads, and each of the eight corners becomes a triangle. Every vertex is
 * shared between the major, bevel and corner faces.
 */
export function createChamferedBoxMesh(options: PrimitiveMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const half = 0.5
  const inset = half - CHAMFER_BEVEL
  const signs = [-1, 1] as const
  const axes = ['x', 'y', 'z'] as const
  type Axis = (typeof axes)[number]
  type Signs = Record<Axis, number>

  const signLabel = (sign: number): string => (sign > 0 ? 'p' : 'n')
  const vertexId = (corner: Signs, axis: Axis): string =>
    `${idPrefix}-vertex-${signLabel(corner.x)}${signLabel(corner.y)}${signLabel(corner.z)}-${axis}`

  const cornerSigns = (
    fixed: ReadonlyArray<readonly [Axis, number]>,
  ): Signs => {
    const corner: Signs = { x: 0, y: 0, z: 0 }
    for (const [axis, value] of fixed) {
      corner[axis] = value
    }
    return corner
  }

  const positionFor = (corner: Signs, axis: Axis): Vec3 => ({
    x: corner.x * (axis === 'x' ? half : inset),
    y: corner.y * (axis === 'y' ? half : inset),
    z: corner.z * (axis === 'z' ? half : inset),
  })

  const vertices: MeshVertex[] = []
  for (const x of signs) {
    for (const y of signs) {
      for (const z of signs) {
        const corner: Signs = { x, y, z }
        for (const axis of axes) {
          const position = positionFor(corner, axis)
          vertices.push(
            makeVertex(vertexId(corner, axis), position.x, position.y, position.z),
          )
        }
      }
    }
  }

  const positions = new Map(
    vertices.map((vertex) => [vertex.id, vertex.position]),
  )

  const faces: SolidFace[] = []
  const addFace = (name: string, ids: string[]): void => {
    const points = ids.map((id) => {
      const position = positions.get(id)
      if (position === undefined) {
        throw new Error(`chamfered box face references unknown vertex ${id}`)
      }
      return position
    })
    const [first, second, third] = points
    const edgeA = {
      x: second.x - first.x,
      y: second.y - first.y,
      z: second.z - first.z,
    }
    const edgeB = {
      x: third.x - first.x,
      y: third.y - first.y,
      z: third.z - first.z,
    }
    const normal = {
      x: edgeA.y * edgeB.z - edgeA.z * edgeB.y,
      y: edgeA.z * edgeB.x - edgeA.x * edgeB.z,
      z: edgeA.x * edgeB.y - edgeA.y * edgeB.x,
    }
    const centroid = points.reduce(
      (sum, point) => ({
        x: sum.x + point.x / points.length,
        y: sum.y + point.y / points.length,
        z: sum.z + point.z / points.length,
      }),
      { x: 0, y: 0, z: 0 },
    )
    const outward =
      normal.x * centroid.x + normal.y * centroid.y + normal.z * centroid.z
    faces.push(
      makeFace(
        `${idPrefix}-face-${name}`,
        outward < 0 ? [...ids].reverse() : ids,
        baseColor,
      ),
    )
  }

  const majorName = (axis: Axis, sign: number): string => {
    if (axis === 'x') {
      return sign > 0 ? 'right' : 'left'
    }
    if (axis === 'y') {
      return sign > 0 ? 'top' : 'bottom'
    }
    return sign > 0 ? 'front' : 'back'
  }

  for (const axis of axes) {
    const [u, v] = axes.filter((candidate) => candidate !== axis) as [
      Axis,
      Axis,
    ]
    for (const sign of signs) {
      const faceSigns = [
        cornerSigns([[axis, sign], [u, -1], [v, -1]]),
        cornerSigns([[axis, sign], [u, 1], [v, -1]]),
        cornerSigns([[axis, sign], [u, 1], [v, 1]]),
        cornerSigns([[axis, sign], [u, -1], [v, 1]]),
      ]
      addFace(
        majorName(axis, sign),
        faceSigns.map((corner) => vertexId(corner, axis)),
      )
    }
  }

  const edgePairs: ReadonlyArray<readonly [Axis, Axis]> = [
    ['x', 'y'],
    ['x', 'z'],
    ['y', 'z'],
  ]
  for (const [a, b] of edgePairs) {
    const along = axes.find((axis) => axis !== a && axis !== b) as Axis
    for (const signA of signs) {
      for (const signB of signs) {
        const start = cornerSigns([[a, signA], [b, signB], [along, -1]])
        const end = cornerSigns([[a, signA], [b, signB], [along, 1]])
        addFace(`bevel-${a}${b}-${signLabel(signA)}${signLabel(signB)}`, [
          vertexId(start, a),
          vertexId(end, a),
          vertexId(end, b),
          vertexId(start, b),
        ])
      }
    }
  }

  for (const x of signs) {
    for (const y of signs) {
      for (const z of signs) {
        const corner: Signs = { x, y, z }
        addFace(`corner-${signLabel(x)}${signLabel(y)}${signLabel(z)}`, [
          vertexId(corner, 'x'),
          vertexId(corner, 'y'),
          vertexId(corner, 'z'),
        ])
      }
    }
  }

  return { vertices, faces }
}

/** Unit horizontal plane, one outward +Y quad on the local ground plane. */
export function createPlaneMesh(options: PrimitiveMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const vertexId = (index: number): string => `${idPrefix}-vertex-${index}`

  const vertices: MeshVertex[] = [
    makeVertex(vertexId(0), -0.5, 0, 0.5),
    makeVertex(vertexId(1), 0.5, 0, 0.5),
    makeVertex(vertexId(2), 0.5, 0, -0.5),
    makeVertex(vertexId(3), -0.5, 0, -0.5),
  ]

  const faces: SolidFace[] = [
    makeFace(`${idPrefix}-face-top`, [0, 1, 2, 3].map(vertexId), baseColor),
  ]

  return { vertices, faces }
}

/**
 * Cylinder with single editable top and bottom caps. Side faces are quads so
 * a later cap resize or pull keeps the ring topology. Defaults to eight
 * segments; 16 and 32 give finer silhouettes through the same topology.
 */
export function createCylinderMesh(options: PrimitiveMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const segments = resolveRoundSegments(options)
  const smooth = resolveSmoothShading(options)

  const bottomIds: string[] = []
  const topIds: string[] = []
  const vertices: MeshVertex[] = []

  for (let index = 0; index < segments; index += 1) {
    const bottomId = `${idPrefix}-vertex-bottom-${index}`
    const topId = `${idPrefix}-vertex-top-${index}`
    const bottom = ringPosition(index, segments, 0.5, -0.5)
    const top = ringPosition(index, segments, 0.5, 0.5)

    bottomIds.push(bottomId)
    topIds.push(topId)
    vertices.push(
      makeVertex(bottomId, bottom.x, bottom.y, bottom.z),
      makeVertex(topId, top.x, top.y, top.z),
    )
  }

  const faces: SolidFace[] = [
    makeFace(`${idPrefix}-face-bottom-cap`, [...bottomIds].reverse(), baseColor),
    makeFace(`${idPrefix}-face-top-cap`, [...topIds], baseColor),
  ]

  for (let index = 0; index < segments; index += 1) {
    const next = (index + 1) % segments
    faces.push(
      makeFace(
        `${idPrefix}-face-side-${index}`,
        [bottomIds[index], bottomIds[next], topIds[next], topIds[index]],
        baseColor,
        smooth,
      ),
    )
  }

  return { vertices, faces }
}

/**
 * Upright open tube with a practical fixed wall thickness. Defaults to
 * eight segments; 16 and 32 apply the same count to both walls.
 *
 * Outer and inner side quads share top and bottom rings, and each end gets a
 * ring of annular cap quads. The bore stays open at both ends: no face covers
 * the centre, so the inner wall is visible through either opening. Outer
 * faces wind outward; inner faces and caps wind according to the solid, which
 * points the inner wall normals toward the bore axis.
 */
export function createTubeMesh(options: PrimitiveMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const segments = resolveRoundSegments(options)
  const smooth = resolveSmoothShading(options)

  const outerBottomIds: string[] = []
  const outerTopIds: string[] = []
  const innerBottomIds: string[] = []
  const innerTopIds: string[] = []
  const vertices: MeshVertex[] = []

  for (let index = 0; index < segments; index += 1) {
    const ids = {
      outerBottom: `${idPrefix}-vertex-outer-bottom-${index}`,
      outerTop: `${idPrefix}-vertex-outer-top-${index}`,
      innerBottom: `${idPrefix}-vertex-inner-bottom-${index}`,
      innerTop: `${idPrefix}-vertex-inner-top-${index}`,
    }
    const outerBottom = ringPosition(
      index,
      segments,
      TUBE_OUTER_RADIUS,
      -0.5,
    )
    const outerTop = ringPosition(
      index,
      segments,
      TUBE_OUTER_RADIUS,
      0.5,
    )
    const innerBottom = ringPosition(
      index,
      segments,
      TUBE_INNER_RADIUS,
      -0.5,
    )
    const innerTop = ringPosition(index, segments, TUBE_INNER_RADIUS, 0.5)

    outerBottomIds.push(ids.outerBottom)
    outerTopIds.push(ids.outerTop)
    innerBottomIds.push(ids.innerBottom)
    innerTopIds.push(ids.innerTop)
    vertices.push(
      makeVertex(ids.outerBottom, outerBottom.x, outerBottom.y, outerBottom.z),
      makeVertex(ids.outerTop, outerTop.x, outerTop.y, outerTop.z),
      makeVertex(ids.innerBottom, innerBottom.x, innerBottom.y, innerBottom.z),
      makeVertex(ids.innerTop, innerTop.x, innerTop.y, innerTop.z),
    )
  }

  const faces: SolidFace[] = []

  for (let index = 0; index < segments; index += 1) {
    const next = (index + 1) % segments
    faces.push(
      makeFace(
        `${idPrefix}-face-outer-side-${index}`,
        [
          outerBottomIds[index],
          outerBottomIds[next],
          outerTopIds[next],
          outerTopIds[index],
        ],
        baseColor,
        smooth,
      ),
      makeFace(
        `${idPrefix}-face-inner-side-${index}`,
        [
          innerBottomIds[index],
          innerTopIds[index],
          innerTopIds[next],
          innerBottomIds[next],
        ],
        baseColor,
        smooth,
      ),
      makeFace(
        `${idPrefix}-face-bottom-cap-${index}`,
        [
          outerBottomIds[index],
          innerBottomIds[index],
          innerBottomIds[next],
          outerBottomIds[next],
        ],
        baseColor,
      ),
      makeFace(
        `${idPrefix}-face-top-cap-${index}`,
        [
          outerTopIds[index],
          outerTopIds[next],
          innerTopIds[next],
          innerTopIds[index],
        ],
        baseColor,
      ),
    )
  }

  return { vertices, faces }
}

/**
 * Sphere with a single vertex at each pole. The default eight longitude
 * segments use three latitude rings evenly spaced from -45° to +45°; 16 and
 * 32 segments use 7 and 15 rings at the same endpoints, so the default mesh
 * is unchanged. Triangle caps at the poles and quad bands between the rings
 * keep every face free of a repeated pole vertex.
 */
export function createSphereMesh(options: PrimitiveMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const segments = resolveRoundSegments(options)
  const smooth = resolveSmoothShading(options)
  const topPoleId = `${idPrefix}-vertex-top-pole`
  const bottomPoleId = `${idPrefix}-vertex-bottom-pole`
  const ringCount = segments / 2 - 1
  const latitudes = Array.from({ length: ringCount }, (_, ringIndex) =>
    ringCount === 1
      ? 0
      : -Math.PI / 4 + (ringIndex * (Math.PI / 2)) / (ringCount - 1),
  )
  const vertices: MeshVertex[] = [
    makeVertex(topPoleId, 0, 0.5, 0),
  ]
  const ringIds: string[][] = []

  latitudes.forEach((latitude, ringIndex) => {
    const y = Math.sin(latitude) * 0.5
    const radius = Math.cos(latitude) * 0.5
    const ids: string[] = []

    for (let index = 0; index < segments; index += 1) {
      const id = `${idPrefix}-vertex-ring-${ringIndex}-${index}`
      const position = ringPosition(index, segments, radius, y)
      ids.push(id)
      vertices.push(makeVertex(id, position.x, position.y, position.z))
    }

    ringIds.push(ids)
  })

  vertices.push(makeVertex(bottomPoleId, 0, -0.5, 0))

  const lowerRing = ringIds[0]
  const upperRing = ringIds[ringIds.length - 1]
  const faces: SolidFace[] = []

  for (let index = 0; index < segments; index += 1) {
    const next = (index + 1) % segments

    faces.push(
      makeFace(
        `${idPrefix}-face-top-${index}`,
        [topPoleId, upperRing[index], upperRing[next]],
        baseColor,
        smooth,
      ),
    )
    faces.push(
      makeFace(
        `${idPrefix}-face-bottom-${index}`,
        [bottomPoleId, lowerRing[next], lowerRing[index]],
        baseColor,
        smooth,
      ),
    )
  }

  for (let band = 0; band < ringIds.length - 1; band += 1) {
    const lower = ringIds[band]
    const upper = ringIds[band + 1]

    for (let index = 0; index < segments; index += 1) {
      const next = (index + 1) % segments
      faces.push(
        makeFace(
          `${idPrefix}-face-band-${band}-${index}`,
          [lower[index], lower[next], upper[next], upper[index]],
          baseColor,
          smooth,
        ),
      )
    }
  }

  return { vertices, faces }
}

const unitBase = [
  [-0.5, -0.5, -0.5],
  [0.5, -0.5, -0.5],
  [0.5, -0.5, 0.5],
  [-0.5, -0.5, 0.5],
] as const

function createIndexedMesh(
  options: PrimitiveMeshOptions,
  corners: ReadonlyArray<readonly [number, number, number]>,
  loops: ReadonlyArray<readonly [string, readonly number[]]>,
): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const vertexId = (index: number): string => `${idPrefix}-vertex-${index}`

  return {
    vertices: corners.map(([x, y, z], index) =>
      makeVertex(vertexId(index), x, y, z),
    ),
    faces: loops.map(([name, indices]) =>
      makeFace(`${idPrefix}-face-${name}`, indices.map(vertexId), baseColor),
    ),
  }
}

/** A triangular prism with its slope facing +Z. */
export function createWedgeMesh(options: PrimitiveMeshOptions): Mesh {
  const corners = [...unitBase, [-0.5, 0.5, -0.5], [0.5, 0.5, -0.5]] as const
  return createIndexedMesh(options, corners, [
    ['bottom', [0, 1, 2, 3]],
    ['slope', [3, 2, 5, 4]],
    ['back', [1, 0, 4, 5]],
    ['left', [0, 3, 4]],
    ['right', [2, 1, 5]],
  ])
}

/** A square-based pyramid with a single editable tip. */
export function createPyramidMesh(options: PrimitiveMeshOptions): Mesh {
  return createIndexedMesh(options, [...unitBase, [0, 0.5, 0]], [
    ['bottom', [0, 1, 2, 3]],
    ['front', [3, 2, 4]],
    ['back', [1, 0, 4]],
    ['left', [0, 3, 4]],
    ['right', [2, 1, 4]],
  ])
}

/** A closed car shell with a hood, trunk and sloped cabin. +Z is forward. */
export function createCarBodyMesh(options: PrimitiveMeshOptions): Mesh {
  const { idPrefix, baseColor } = options
  const bodyColor: Rgba = baseColor ?? [199, 79, 54, 255]
  const windowColor: Rgba = baseColor ?? [73, 107, 132, 255]
  const vertices: MeshVertex[] = []
  const addVertex = (name: string, x: number, y: number, z: number): string => {
    const id = `${idPrefix}-vertex-${name}`
    vertices.push(makeVertex(id, x, y, z))
    return id
  }

  const crossSection = (name: string, z: number) => ({
    floorLeft: addVertex(`${name}-floor-left`, -0.34, -0.32, z),
    floorRight: addVertex(`${name}-floor-right`, 0.34, -0.32, z),
    beltLeft: addVertex(`${name}-belt-left`, -0.4, 0.06, z),
    beltRight: addVertex(`${name}-belt-right`, 0.4, 0.06, z),
  })

  const rear = crossSection('rear', -0.73)
  const rearWindow = crossSection('rear-window', -0.5)
  const windshield = crossSection('windshield', 0.16)
  const front = crossSection('front', 0.73)
  const roofRearLeft = addVertex('roof-rear-left', -0.27, 0.35, -0.36)
  const roofRearRight = addVertex('roof-rear-right', 0.27, 0.35, -0.36)
  const roofFrontLeft = addVertex('roof-front-left', -0.27, 0.35, -0.055)
  const roofFrontRight = addVertex('roof-front-right', 0.27, 0.35, -0.055)

  const face = (name: string, ids: string[], color = bodyColor): SolidFace =>
    makeFace(`${idPrefix}-face-${name}`, ids, color)

  const faces = [
    face('front', [
      front.floorLeft, front.floorRight, front.beltRight, front.beltLeft,
    ]),
    face('rear', [rear.floorRight, rear.floorLeft, rear.beltLeft, rear.beltRight]),
    face('hood', [
      windshield.beltLeft, front.beltLeft, front.beltRight, windshield.beltRight,
    ]),
    face('trunk', [
      rear.beltLeft, rearWindow.beltLeft, rearWindow.beltRight, rear.beltRight,
    ]),
    face('roof', [roofRearLeft, roofFrontLeft, roofFrontRight, roofRearRight]),
    face('windshield', [
      windshield.beltLeft, windshield.beltRight, roofFrontRight, roofFrontLeft,
    ], windowColor),
    face('rear-window', [
      rearWindow.beltRight, rearWindow.beltLeft, roofRearLeft, roofRearRight,
    ], windowColor),
    face('left-window', [
      rearWindow.beltLeft, windshield.beltLeft, roofFrontLeft, roofRearLeft,
    ], windowColor),
    face('right-window', [
      windshield.beltRight, rearWindow.beltRight, roofRearRight, roofFrontRight,
    ], windowColor),
  ]

  const bodySections = [
    { name: 'rear', back: rear, ahead: rearWindow },
    { name: 'middle', back: rearWindow, ahead: windshield },
    { name: 'front', back: windshield, ahead: front },
  ]
  for (const { name, back, ahead } of bodySections) {
    faces.push(
      face(`${name}-bottom`, [
        back.floorLeft, back.floorRight, ahead.floorRight, ahead.floorLeft,
      ]),
      face(`${name}-left`, [
        back.floorLeft, ahead.floorLeft, ahead.beltLeft, back.beltLeft,
      ]),
      face(`${name}-right`, [
        ahead.floorRight, back.floorRight, back.beltRight, ahead.beltRight,
      ]),
    )
  }

  return { vertices, faces }
}

/**
 * One open tubular arc: a circular tube cross-section swept along an arc
 * of `radius` in the XZ plane about +Y.
 *
 * Convention: ring angle θ starts at +X and increases toward +Z
 * (`centre = radius*(cos θ, 0, sin θ)`); ring i sits at
 * θi = spanDegrees * i / arcSegments. A tube vertex j sits at
 * centre + tubeRadius*(cos φj * radial + sin φj * +Y), φj = 2πj/tubeSegments,
 * radial = (cos θ, 0, sin θ) — so j=0 is the outermost point, and the
 * cross-section lies in the plane spanned by the radial direction and +Y.
 * A negative span sweeps θ decreasing; face loops are reversed so faces
 * still wind outward (positive signed volume when capped/complete).
 *
 * Partial arcs have arcSegments+1 rings including both endpoints.
 * Complete (±360) arcs weld the seam: arcSegments rings, wrap quads from
 * the last ring back to the first, and no caps (there are no open ends).
 * Partial caps are fans — a centre vertex on the centreline at each end
 * plus one triangle per cross-section edge — rather than the cylinder's
 * single ngon cap: a fan keeps every face a triangle whose normal is the
 * axial end direction, stays valid for tubeSegments=3, and matches the
 * sphere's pole-fan convention; side quads remain single quad faces.
 *
 * Counts (see {@link countArcGeometry}): side faces arcSegments *
 * tubeSegments; capped partial adds 2*tubeSegments triangles and 2
 * centre vertices. Vertex ids are `${idPrefix}-vertex-ring-${i}-${j}`
 * (cap centres `-vertex-cap-start` / `-vertex-cap-end`); face ids are
 * `-face-side-${i}-${j}`, `-face-cap-start-${j}`, `-face-cap-end-${j}`.
 */
export function createArcMesh(options: ArcMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const { radius, tubeRadius, spanDegrees, arcSegments, tubeSegments } = options
  const { caps, smooth, complete } = resolveArcOptions(options)
  const negative = spanDegrees < 0
  const capped = !complete && caps
  const ringCount = complete ? arcSegments : arcSegments + 1
  const vertexId = (ring: number, j: number): string =>
    `${idPrefix}-vertex-ring-${ring}-${j}`

  const vertices: MeshVertex[] = []
  const ringIds: string[][] = []
  for (let ring = 0; ring < ringCount; ring += 1) {
    const theta = ((spanDegrees * ring) / arcSegments) * (Math.PI / 180)
    const cosT = Math.cos(theta)
    const sinT = Math.sin(theta)
    const ids: string[] = []
    for (let j = 0; j < tubeSegments; j += 1) {
      const phi = (j / tubeSegments) * Math.PI * 2
      const radial = Math.cos(phi) * tubeRadius
      const id = vertexId(ring, j)
      ids.push(id)
      vertices.push(
        makeVertex(
          id,
          radius * cosT + radial * cosT,
          Math.sin(phi) * tubeRadius,
          radius * sinT + radial * sinT,
        ),
      )
    }
    ringIds.push(ids)
  }

  const flip = (ids: string[]): string[] => (negative ? [...ids].reverse() : ids)
  const faces: SolidFace[] = []
  for (let i = 0; i < arcSegments; i += 1) {
    const nextRing = complete ? (i + 1) % arcSegments : i + 1
    for (let j = 0; j < tubeSegments; j += 1) {
      const nextJ = (j + 1) % tubeSegments
      faces.push(
        makeFace(
          `${idPrefix}-face-side-${i}-${j}`,
          flip([
            ringIds[i][j],
            ringIds[i][nextJ],
            ringIds[nextRing][nextJ],
            ringIds[nextRing][j],
          ]),
          baseColor,
          smooth,
        ),
      )
    }
  }

  if (capped) {
    const startTheta = 0
    const endTheta = spanDegrees * (Math.PI / 180)
    const startId = `${idPrefix}-vertex-cap-start`
    const endId = `${idPrefix}-vertex-cap-end`
    vertices.push(
      makeVertex(startId, radius * Math.cos(startTheta), 0, radius * Math.sin(startTheta)),
      makeVertex(endId, radius * Math.cos(endTheta), 0, radius * Math.sin(endTheta)),
    )
    const first = ringIds[0]
    const last = ringIds[ringCount - 1]
    for (let j = 0; j < tubeSegments; j += 1) {
      const nextJ = (j + 1) % tubeSegments
      // Positive sweep: start cap faces -tangent, end cap faces +tangent.
      faces.push(
        makeFace(
          `${idPrefix}-face-cap-start-${j}`,
          flip([startId, first[nextJ], first[j]]),
          baseColor,
        ),
        makeFace(
          `${idPrefix}-face-cap-end-${j}`,
          flip([endId, last[j], last[nextJ]]),
          baseColor,
        ),
      )
    }
  }

  return { vertices, faces }
}

/** Build a document part whose mesh is one tubular arc. See {@link createArcMesh}. */
export function createArcPart(options: CreateArcPartOptions): PartRecord {
  const mesh = createArcMesh({
    idPrefix: options.id,
    baseColor: options.baseColor,
    radius: options.radius,
    tubeRadius: options.tubeRadius,
    spanDegrees: options.spanDegrees,
    arcSegments: options.arcSegments,
    tubeSegments: options.tubeSegments,
    caps: options.caps,
    smoothShading: options.smoothShading,
  })
  return createPart({
    id: options.id,
    name: options.name,
    parentGroupId: options.parentGroupId ?? null,
    transform: options.transform ?? groundTransform(mesh),
    mesh,
  })
}

/**
 * One lathed solid of revolution: an open `(radius, height)` profile
 * polyline revolved about the local +Y axis through the part origin.
 *
 * Convention: ring vertex j of a profile point sits at angle
 * θj = 2πj/segments, 0 = +X increasing toward +Z (the arc convention):
 * `(r·cos θj, h, r·sin θj)`. The seam is welded — each ring has exactly
 * `segments` vertices and the last angular step wraps to j=0, so no
 * duplicated seam ring exists.
 *
 * Bands: each consecutive profile pair generates `segments` faces sharing
 * the ring ids at both ends. Winding is a single consistent rule along the
 * profile direction — band quad `[ring_i[j], ring_{i+1}[j],
 * ring_{i+1}[next], ring_i[next]]` — which makes an upward outer wall
 * (constant r, increasing h) face radially outward, a top rim traversed
 * inward face +Y, and a downward inner wall (hollow cup) face toward the
 * axis/cavity. Reversing the profile order therefore reverses all facing
 * (signed volume flips sign); order is NOT normalized.
 *
 * Axis poles: `radius == 0` is allowed only as the first and/or last
 * profile point. Such a point collapses to ONE pole vertex
 * (`-vertex-pole-start` / `-vertex-pole-end`) and its adjacent band is a
 * triangle fan of `segments` triangles — never degenerate quads with a
 * repeated pole vertex per angular step.
 *
 * Closure: with `closed` (default false), an open end at radius > 0 is
 * fan-capped to an axis centre vertex at `(0, h_end, 0)`
 * (`-vertex-cap-start` / `-vertex-cap-end`, faces `-face-cap-start-{j}` /
 * `-face-cap-end-{j}`) wound opposite the adjacent band's ring edge so
 * the closed surface is consistently oriented. Pole ends ignore closure
 * (already closed). Open ends at radius > 0 with `closed=false` are left
 * as annular holes.
 *
 * Counts: see {@link countLatheGeometry}. Vertex ids are
 * `${idPrefix}-vertex-ring-{i}-{j}` for ring point i; face ids are
 * `${idPrefix}-face-band-{band}-{j}`.
 */
export function createLatheMesh(options: LatheMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const { profile, segments } = options
  const { closed, smooth } = resolveLatheOptions(options)
  const n = profile.length
  const firstPole = profile[0].radius === 0
  const lastPole = profile[n - 1].radius === 0

  const vertices: MeshVertex[] = []
  // ringIds[i] holds the vertex ids for profile point i; a pole point
  // holds a single-element array with its pole id.
  const ringIds: string[][] = profile.map((point, i) => {
    if (point.radius === 0) {
      const id = `${idPrefix}-vertex-${i === 0 ? 'pole-start' : 'pole-end'}`
      vertices.push(makeVertex(id, 0, point.height, 0))
      return [id]
    }
    const ids: string[] = []
    for (let j = 0; j < segments; j += 1) {
      const theta = (j / segments) * Math.PI * 2
      const id = `${idPrefix}-vertex-ring-${i}-${j}`
      ids.push(id)
      vertices.push(
        makeVertex(id, point.radius * Math.cos(theta), point.height, point.radius * Math.sin(theta)),
      )
    }
    return ids
  })

  const faces: SolidFace[] = []
  for (let band = 0; band < n - 1; band += 1) {
    const a = ringIds[band]
    const b = ringIds[band + 1]
    const aPole = a.length === 1
    const bPole = b.length === 1
    for (let j = 0; j < segments; j += 1) {
      const next = (j + 1) % segments
      const faceId = `${idPrefix}-face-band-${band}-${j}`
      if (aPole && !bPole) {
        faces.push(makeFace(faceId, [a[0], b[j], b[next]], baseColor, smooth))
      } else if (bPole && !aPole) {
        faces.push(makeFace(faceId, [a[j], b[0], a[next]], baseColor, smooth))
      } else {
        // Both-pole bands are rejected by validation, never reached here.
        faces.push(makeFace(faceId, [a[j], b[j], b[next], a[next]], baseColor, smooth))
      }
    }
  }

  if (closed && !firstPole) {
    const centerId = `${idPrefix}-vertex-cap-start`
    vertices.push(makeVertex(centerId, 0, profile[0].height, 0))
    const ring = ringIds[0]
    for (let j = 0; j < segments; j += 1) {
      const next = (j + 1) % segments
      faces.push(makeFace(`${idPrefix}-face-cap-start-${j}`, [centerId, ring[j], ring[next]], baseColor))
    }
  }
  if (closed && !lastPole) {
    const centerId = `${idPrefix}-vertex-cap-end`
    vertices.push(makeVertex(centerId, 0, profile[n - 1].height, 0))
    const ring = ringIds[n - 1]
    for (let j = 0; j < segments; j += 1) {
      const next = (j + 1) % segments
      faces.push(makeFace(`${idPrefix}-face-cap-end-${j}`, [centerId, ring[next], ring[j]], baseColor))
    }
  }

  return { vertices, faces }
}

/** Build a document part whose mesh is one lathed profile. See {@link createLatheMesh}. */
export function createLathePart(options: CreateLathePartOptions): PartRecord {
  const mesh = createLatheMesh({
    idPrefix: options.id,
    baseColor: options.baseColor,
    profile: options.profile,
    segments: options.segments,
    closed: options.closed,
    smoothShading: options.smoothShading,
  })
  return createPart({
    id: options.id,
    name: options.name,
    parentGroupId: options.parentGroupId ?? null,
    transform: options.transform ?? groundTransform(mesh),
    mesh,
  })
}

/** One 2D cross-section point, in (normal, binormal) frame coordinates. */
export interface SweepSectionPoint {
  /** Offset along the frame normal. Finite; any sign. */
  x: number
  /** Offset along the frame binormal. Finite; any sign. */
  y: number
}

export interface SweepMeshOptions {
  /** Unique id prefix; use the owning part id (as `createPrimitivePart` does). */
  idPrefix: string
  /** Overrides the default face colours. */
  baseColor?: Rgba
  /**
   * Centreline polyline in builder (part-local) space; see
   * {@link validateSweepPathPoints}. Rings sit at the path points.
   */
  path: readonly Vec3[]
  /**
   * Simple 2D cross-section polygon in (normal, binormal) coordinates;
   * see {@link validateSweepSectionPoints}. Its signed-area sign defines
   * facing (CCW = positive area = outward normals, below).
   */
  section: readonly SweepSectionPoint[]
  /**
   * Optional local section-axis hint (VUB.2): the builder-space direction
   * the section's +x (normal) axis should point along at the FIRST ring.
   * It is projected onto the plane perpendicular to the initial path
   * tangent and normalized, so any component along the tangent is
   * ignored; the binormal is still `normal x tangent` (the existing
   * handedness), and that basis is parallel-transported along the path
   * exactly as before. Omitted keeps the legacy least-aligned-world-axis
   * normal, so old fixtures stay byte-identical. A non-finite component,
   * a zero vector or a hint parallel to the initial tangent throws
   * {@link SectionAxisHintError}.
   */
  sectionAxis?: Vec3
  /**
   * When true, the band wraps from the last ring back to the first (no
   * duplicated seam ring, caps ignored) and the closure twist is
   * distributed linearly around the loop. Closed paths need >= 3 points.
   * Defaults to false.
   */
  closed?: boolean
  /**
   * When true (default), each open end of an open path gets ONE planar
   * ngon cap face using the ring vertex loop — no centre vertex. Ring
   * vertices are coplanar by construction (the section plane), so a
   * single ngon is exact even for concave sections; the GLB exporter
   * triangulates non-convex planar faces via ShapeUtils. Ignored when
   * `closed` is true.
   */
  caps?: boolean
  /**
   * When true, band faces are tagged smooth and cap faces stay flat
   * (caps are single ngon faces). Defaults to flat.
   */
  smoothShading?: boolean
}

export interface CreateSweepPartOptions extends Omit<SweepMeshOptions, 'idPrefix'> {
  id: string
  name: string
  parentGroupId?: string | null
  /** Override the default ground-resting placement. */
  transform?: Transform
}

/**
 * One loft station: a ring of 2D points in the XY plane at local height
 * `z`. Every station carries the SAME number of points (3..32), each
 * station polygon is simple and counter-clockwise (positive signed
 * area), and `z` strictly increases across stations. See
 * {@link validateLoftStations}. There is NO resampling: correspondence
 * is by point index, exactly as authored.
 *
 * LIMIT: only per-station polygons are validated. Cross-station
 * self-intersection (twisted correspondences, rings crossing between
 * stations, bands folding through each other) is NOT detected — a
 * twisted correspondence can produce a self-intersecting shell that
 * this builder happily emits. Author stations that correspond sanely.
 */
export interface LoftStation {
  /** Ring height along local +Z. Finite; strictly increasing across stations. */
  z: number
  /**
   * Simple CCW polygon points (3..32) in the XY plane at height `z`;
   * see {@link validateSweepSectionPoints} for the per-polygon rules.
   */
  points: readonly SweepSectionPoint[]
}

export interface LoftMeshOptions {
  /** Unique id prefix; use the owning part id (as `createPrimitivePart` does). */
  idPrefix: string
  /** Overrides the default face colours. */
  baseColor?: Rgba
  /** 2..32 stations with strictly increasing z; see {@link LoftStation}. */
  stations: readonly LoftStation[]
  /**
   * When true (the default), each end station gets ONE planar ngon cap
   * face using the ring loop — no centre vertex (start cap reversed,
   * normal -Z; end cap in ring order, normal +Z, for CCW stations).
   */
  caps?: boolean
  /**
   * When true, band faces are tagged smooth and cap faces stay flat.
   * Defaults to flat.
   */
  smoothShading?: boolean
}

export interface CreateLoftPartOptions extends Omit<LoftMeshOptions, 'idPrefix'> {
  id: string
  name: string
  parentGroupId?: string | null
  /** Override the default ground-resting placement. */
  transform?: Transform
}

/**
 * Exact topology counts for a sweep. Vertices: one ring of
 * `section.length` vertices per path point (shared between adjacent
 * bands, seam welded when closed). Faces: one band quad per
 * (segment, section edge) — path segments when open, path points when
 * closed — plus one cap ngon per end of an open capped sweep.
 */
export function countSweepGeometry(options: {
  path: readonly Vec3[]
  section: readonly SweepSectionPoint[]
  closed?: boolean
  caps?: boolean
}): { vertices: number; faces: number } {
  const rings = options.path.length
  const edges = options.section.length
  const closed = options.closed ?? false
  const bands = closed ? rings : Math.max(0, rings - 1)
  const capped = !closed && (options.caps ?? true)
  return {
    vertices: rings * edges,
    faces: bands * edges + (capped && rings > 0 ? 2 : 0),
  }
}

export type SweepPathIssueReason =
  | 'invalid-path'
  | 'degenerate-path'
  | 'reversed-path'

export interface SweepPathIssue {
  reason: SweepPathIssueReason
  message: string
  pointIndex?: number
  segmentIndex?: number
  coordinate?: 'x' | 'y' | 'z'
}

export type SweepSectionIssueReason =
  | 'invalid-section'
  | 'degenerate-section'
  | 'self-intersecting-section'

export interface SweepSectionIssue {
  reason: SweepSectionIssueReason
  message: string
  pointIndex?: number
  segmentIndex?: number
  otherSegmentIndex?: number
  coordinate?: 'x' | 'y'
}

/** Signed shoelace area of a section polygon (positive = CCW in (x, y)). */
export function sweepSectionSignedArea(
  section: readonly SweepSectionPoint[],
): number {
  let sum = 0
  for (let i = 0; i < section.length; i += 1) {
    const a = section[i]
    const b = section[(i + 1) % section.length]
    sum += a.x * b.y - b.x * a.y
  }
  return sum / 2
}

function sweepVecEq(a: Vec3, b: Vec3): boolean {
  return a.x === b.x && a.y === b.y && a.z === b.z
}

/**
 * Validate a sweep path (shared by the builder here and the DSL
 * validator in `editDsl.ts`). Rules, in check order:
 *
 * - an array of 2..64 points (3..64 when `closed`), each an exact
 *   `{x, y, z}` record of finite numbers (`invalid-path`);
 * - no zero-length segment: duplicate consecutive points reject, and in
 *   closed mode so does a repeated first point at the end (the wrap
 *   segment last -> first would be zero-length; the seam is welded, so
 *   the first point must not be repeated) (`degenerate-path`);
 * - no ambiguous reversal: at every interior point (wrapping when
 *   closed), the incoming and outgoing unit directions must not change
 *   by 175° or more — `dot < cos(175°)` rejects (`reversed-path`).
 *   Collinear continuing points and near-parallel tiny bends are legal.
 *
 * Returns the first issue found, or null when the path is valid.
 */
export function validateSweepPathPoints(
  path: unknown,
  closed = false,
): SweepPathIssue | null {
  if (!Array.isArray(path)) {
    return { reason: 'invalid-path', message: 'expected path to be an array of {x, y, z} points' }
  }
  const minPoints = closed ? MIN_SWEEP_CLOSED_PATH_POINTS : MIN_SWEEP_PATH_POINTS
  if (path.length < minPoints) {
    return {
      reason: 'invalid-path',
      message: `expected path to have at least ${minPoints} points${closed ? ' for a closed sweep' : ''}; got ${path.length}`,
    }
  }
  if (path.length > MAX_SWEEP_PATH_POINTS) {
    return {
      reason: 'invalid-path',
      message: `expected path to have at most ${MAX_SWEEP_PATH_POINTS} points; got ${path.length}`,
    }
  }
  const points: Vec3[] = []
  for (let i = 0; i < path.length; i += 1) {
    const point: unknown = path[i]
    if (typeof point !== 'object' || point === null || Array.isArray(point)) {
      return { reason: 'invalid-path', message: `expected path[${i}] to be a {x, y, z} object`, pointIndex: i }
    }
    const record = point as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (key !== 'x' && key !== 'y' && key !== 'z') {
        return { reason: 'invalid-path', message: `unknown field "${key}" on path[${i}]`, pointIndex: i }
      }
    }
    for (const axis of ['x', 'y', 'z'] as const) {
      if (!(axis in record)) {
        return {
          reason: 'invalid-path',
          message: `expected path[${i}] to have finite x, y and z; missing ${axis}`,
          pointIndex: i,
          coordinate: axis,
        }
      }
      if (typeof record[axis] !== 'number' || !Number.isFinite(record[axis])) {
        return {
          reason: 'invalid-path',
          message: `expected path[${i}].${axis} to be a finite number; got ${JSON.stringify(record[axis])}`,
          pointIndex: i,
          coordinate: axis,
        }
      }
    }
    points.push({ x: record.x as number, y: record.y as number, z: record.z as number })
  }
  const n = points.length
  const segCount = closed ? n : n - 1
  const dirs: Vec3[] = []
  for (let i = 0; i < segCount; i += 1) {
    const a = points[i]
    const b = points[(i + 1) % n]
    if (sweepVecEq(a, b)) {
      const at = (i + 1) % n
      return {
        reason: 'degenerate-path',
        message: closed && i === segCount - 1
          ? 'closed path repeats its first point at the end (path[last] equals path[0]); the wrap segment would have zero length — omit the repeated point, the seam is welded'
          : `path segment ${i} has zero length (duplicate consecutive points path[${i}] and path[${at}])`,
        pointIndex: at,
        segmentIndex: i,
      }
    }
    dirs.push({ x: b.x - a.x, y: b.y - a.y, z: b.z - a.z })
  }
  const cosLimit = Math.cos((MAX_SWEEP_BEND_DEGREES * Math.PI) / 180)
  const unitDot = (u: Vec3, v: Vec3): number =>
    (u.x * v.x + u.y * v.y + u.z * v.z) /
    (Math.hypot(u.x, u.y, u.z) * Math.hypot(v.x, v.y, v.z))
  const meetings = closed ? n : n - 2
  for (let k = 0; k < meetings; k += 1) {
    const at = closed ? k : k + 1
    const incoming = dirs[(at - 1 + segCount) % segCount]
    const outgoing = dirs[at % segCount]
    if (unitDot(incoming, outgoing) < cosLimit) {
      return {
        reason: 'reversed-path',
        message: `path reverses direction at path[${at}] by ${MAX_SWEEP_BEND_DEGREES} degrees or more; parallel transport is ambiguous there`,
        pointIndex: at,
        segmentIndex: at % segCount,
      }
    }
  }
  return null
}

/**
 * Validate a sweep section (shared by the builder here and the DSL
 * validator in `editDsl.ts`). Rules, in check order:
 *
 * - an array of 3..32 points, each an exact `{x, y}` record of finite
 *   numbers (`invalid-section`);
 * - no duplicate consecutive points, including the wrap pair
 *   (last != first) (`degenerate-section`);
 * - signed area != 0 — an all-collinear section rejects
 *   (`degenerate-section`);
 * - the polygon is simple: no two edges properly cross, touch at
 *   endpoints, or collinearly overlap, and no adjacent edge pair spikes
 *   back over the previous edge (`self-intersecting-section`). Collinear
 *   points along a straight edge (continuing direction) are legal.
 *   Orientation is NOT normalized: the signed-area sign defines facing.
 *
 * Returns the first issue found, or null when the section is valid.
 */
export function validateSweepSectionPoints(
  section: unknown,
): SweepSectionIssue | null {
  if (!Array.isArray(section)) {
    return { reason: 'invalid-section', message: 'expected section to be an array of {x, y} points' }
  }
  if (section.length < MIN_SWEEP_SECTION_POINTS) {
    return {
      reason: 'invalid-section',
      message: `expected section to have at least ${MIN_SWEEP_SECTION_POINTS} points; got ${section.length}`,
    }
  }
  if (section.length > MAX_SWEEP_SECTION_POINTS) {
    return {
      reason: 'invalid-section',
      message: `expected section to have at most ${MAX_SWEEP_SECTION_POINTS} points; got ${section.length}`,
    }
  }
  const points: LathePt[] = []
  for (let i = 0; i < section.length; i += 1) {
    const point: unknown = section[i]
    if (typeof point !== 'object' || point === null || Array.isArray(point)) {
      return { reason: 'invalid-section', message: `expected section[${i}] to be a {x, y} object`, pointIndex: i }
    }
    const record = point as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (key !== 'x' && key !== 'y') {
        return { reason: 'invalid-section', message: `unknown field "${key}" on section[${i}]`, pointIndex: i }
      }
    }
    for (const axis of ['x', 'y'] as const) {
      if (!(axis in record)) {
        return {
          reason: 'invalid-section',
          message: `expected section[${i}] to have finite x and y; missing ${axis}`,
          pointIndex: i,
          coordinate: axis,
        }
      }
      if (typeof record[axis] !== 'number' || !Number.isFinite(record[axis])) {
        return {
          reason: 'invalid-section',
          message: `expected section[${i}].${axis} to be a finite number; got ${JSON.stringify(record[axis])}`,
          pointIndex: i,
          coordinate: axis,
        }
      }
    }
    points.push({ r: record.x as number, h: record.y as number })
  }
  const m = points.length
  for (let i = 1; i < m; i += 1) {
    if (points[i].r === points[i - 1].r && points[i].h === points[i - 1].h) {
      return {
        reason: 'degenerate-section',
        message: `section points ${i - 1} and ${i} are duplicates (zero-length edge)`,
        pointIndex: i,
        segmentIndex: i - 1,
      }
    }
  }
  if (points[m - 1].r === points[0].r && points[m - 1].h === points[0].h) {
    return {
      reason: 'degenerate-section',
      message: `section last point equals the first point (section[${m - 1}] == section[0]); omit the repeated closing point`,
      pointIndex: 0,
      segmentIndex: m - 1,
    }
  }
  let twiceArea = 0
  for (let i = 0; i < m; i += 1) {
    const a = points[i]
    const b = points[(i + 1) % m]
    twiceArea += a.r * b.h - b.r * a.h
  }
  if (twiceArea === 0) {
    return {
      reason: 'degenerate-section',
      message: 'section signed area is zero (all points collinear); the cross-section has no area to sweep',
    }
  }
  // Adjacent spike: an edge folding back collinearly over the previous one.
  for (let i = 0; i < m; i += 1) {
    const a = points[i]
    const b = points[(i + 1) % m]
    const c = points[(i + 2) % m]
    const ux = b.r - a.r
    const uy = b.h - a.h
    const vx = c.r - b.r
    const vy = c.h - b.h
    if (ux * vy - uy * vx === 0 && ux * vx + uy * vy < 0) {
      return {
        reason: 'self-intersecting-section',
        message: `section edges ${i} and ${(i + 1) % m} spike back over each other (collinear reversal)`,
        segmentIndex: i,
        otherSegmentIndex: (i + 1) % m,
      }
    }
  }
  // Non-adjacent edges must not cross, touch, or overlap.
  for (let i = 0; i < m; i += 1) {
    for (let j = i + 1; j < m; j += 1) {
      const adjacent = j === i + 1 || (i === 0 && j === m - 1)
      if (adjacent) continue
      if (segmentsTouch2(points[i], points[(i + 1) % m], points[j], points[(j + 1) % m])) {
        return {
          reason: 'self-intersecting-section',
          message: `section edges ${i} and ${j} intersect or touch; the section polygon self-intersects`,
          segmentIndex: i,
          otherSegmentIndex: j,
        }
      }
    }
  }
  return null
}

function resolveSweepOptions(options: SweepMeshOptions): {
  closed: boolean
  caps: boolean
  smooth: boolean
} {
  if (options.closed !== undefined && typeof options.closed !== 'boolean') {
    throw new Error(`sweep closed must be a boolean; got ${JSON.stringify(options.closed)}`)
  }
  if (options.caps !== undefined && typeof options.caps !== 'boolean') {
    throw new Error(`sweep caps must be a boolean; got ${JSON.stringify(options.caps)}`)
  }
  const closed = options.closed ?? false
  const pathIssue = validateSweepPathPoints(options.path, closed)
  if (pathIssue !== null) {
    throw new Error(`sweep path is invalid: ${pathIssue.message}`)
  }
  const sectionIssue = validateSweepSectionPoints(options.section)
  if (sectionIssue !== null) {
    throw new Error(`sweep section is invalid: ${sectionIssue.message}`)
  }
  const smooth =
    options.smoothShading !== undefined &&
    resolveSmoothShading({ idPrefix: options.idPrefix, smoothShading: options.smoothShading })
  return { closed, caps: options.caps ?? true, smooth }
}

type SweepVec = Vec3
function swSub(a: SweepVec, b: SweepVec): SweepVec {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}
function swAdd(a: SweepVec, b: SweepVec): SweepVec {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z }
}
function swScale(a: SweepVec, s: number): SweepVec {
  return { x: a.x * s, y: a.y * s, z: a.z * s }
}
function swDot(a: SweepVec, b: SweepVec): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}
function swCross(a: SweepVec, b: SweepVec): SweepVec {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }
}
function swNorm(a: SweepVec): SweepVec {
  const l = Math.hypot(a.x, a.y, a.z)
  return { x: a.x / l, y: a.y / l, z: a.z / l }
}
/** Rotate `v` about unit `axis` by `angle` (right-hand rule, Rodrigues). */
function swRotateAbout(v: SweepVec, axis: SweepVec, angle: number): SweepVec {
  const c = Math.cos(angle)
  const s = Math.sin(angle)
  return swAdd(
    swAdd(swScale(v, c), swScale(swCross(axis, v), s)),
    swScale(axis, swDot(axis, v) * (1 - c)),
  )
}
/** Shortest-arc rotation taking unit `from` to unit `to`, applied to `v`. */
function swArcRotate(v: SweepVec, from: SweepVec, to: SweepVec): SweepVec {
  const axis = swCross(from, to)
  const len = Math.hypot(axis.x, axis.y, axis.z)
  if (len < 1e-15) return v
  const angle = Math.atan2(len, swDot(from, to))
  return swRotateAbout(v, swScale(axis, 1 / len), angle)
}

/**
 * Rejection reasons for an optional sweep `sectionAxis` hint (VUB.2):
 * `nonfinite` (a component is not a finite number), `zero` (the direction
 * vector has no length) or `parallel` (nothing is left after projecting
 * onto the initial tangent plane, so the initial normal is undefined).
 */
export type SectionAxisHintIssueReason = 'nonfinite' | 'zero' | 'parallel'

/** Coded `sectionAxis` hint rejection thrown by the sweep builder. */
export class SectionAxisHintError extends Error {
  readonly reason: SectionAxisHintIssueReason
  readonly coordinate?: 'x' | 'y' | 'z'

  constructor(
    reason: SectionAxisHintIssueReason,
    message: string,
    coordinate?: 'x' | 'y' | 'z',
  ) {
    super(message)
    this.name = 'SectionAxisHintError'
    this.reason = reason
    this.coordinate = coordinate
  }
}

/** Smallest perpendicular residual accepted for a `sectionAxis` hint. */
export const SECTION_AXIS_PARALLEL_EPSILON = 1e-6

/**
 * True when a `sectionAxis` hint has no component in the plane
 * perpendicular to unit `tangent` (residual at or below the shared
 * epsilon), so it cannot define an initial normal. Pure predicate so the
 * DSL validator and the builder share one threshold. A zero or non-finite
 * hint also reports parallel (both are rejected separately).
 */
export function sweepSectionAxisIsParallel(
  sectionAxis: SweepVec,
  tangent: SweepVec,
): boolean {
  const length = Math.hypot(sectionAxis.x, sectionAxis.y, sectionAxis.z)
  if (!(length > 0) || !Number.isFinite(length)) return true
  const unit = swScale(sectionAxis, 1 / length)
  const projected = swSub(unit, swScale(tangent, swDot(unit, tangent)))
  return Math.hypot(projected.x, projected.y, projected.z) <= SECTION_AXIS_PARALLEL_EPSILON
}

/**
 * Resolve the initial normal from an optional section-axis hint: validate
 * every component as finite, reject a zero vector, project the unit hint
 * onto the plane perpendicular to unit `tangent`, and reject when the
 * projection is parallel-degenerate. Returns the normalized residual.
 */
function resolveSectionAxisHint(hint: SweepVec, tangent: SweepVec): SweepVec {
  for (const axis of ['x', 'y', 'z'] as const) {
    if (typeof hint[axis] !== 'number' || !Number.isFinite(hint[axis])) {
      throw new SectionAxisHintError(
        'nonfinite',
        `sweep sectionAxis.${axis} must be a finite number`,
        axis,
      )
    }
  }
  const length = Math.hypot(hint.x, hint.y, hint.z)
  if (!(length > 0)) {
    throw new SectionAxisHintError(
      'zero',
      'sweep sectionAxis must be a nonzero direction vector',
    )
  }
  if (sweepSectionAxisIsParallel(hint, tangent)) {
    throw new SectionAxisHintError(
      'parallel',
      'sweep sectionAxis is parallel to the initial sweep tangent; project it onto the first section plane or omit it',
    )
  }
  const unit = swScale(hint, 1 / length)
  return swNorm(swSub(unit, swScale(tangent, swDot(unit, tangent))))
}

/** Normalized segment directions of a validated sweep path. */
function sweepSegmentDirections(path: readonly Vec3[], closed: boolean): SweepVec[] {
  const n = path.length
  const segCount = closed ? n : n - 1
  const dirs: SweepVec[] = []
  for (let i = 0; i < segCount; i += 1) {
    dirs.push(swNorm(swSub(path[(i + 1) % n], path[i])))
  }
  return dirs
}

/**
 * Normalized tangent at the FIRST sweep ring, exactly as
 * {@link computeSweepFrames} derives it: the single first segment
 * direction for an open path, the bisector of the last and first segment
 * directions for a closed one. Returns null when the direction is
 * degenerate (the caller validates paths first). The DSL validator uses
 * this to check a `sectionAxis` hint against the same tangent the builder
 * will use (arc-length spline resampling starts along the first authored
 * segment direction).
 */
export function sweepInitialTangent(
  path: readonly Vec3[],
  closed: boolean,
): SweepVec | null {
  const dirs = sweepSegmentDirections(path, closed)
  const sum =
    closed && dirs.length > 1
      ? swAdd(dirs[dirs.length - 1], dirs[0])
      : dirs[0]
  if (sum === undefined) return null
  const length = Math.hypot(sum.x, sum.y, sum.z)
  if (!Number.isFinite(length) || length < 1e-12) return null
  return swScale(sum, 1 / length)
}

/**
 * Deterministic parallel-transport frames for a validated sweep path.
 *
 * One frame (normal N, binormal B, tangent T) per path point:
 *
 * - Tangents: segment directions between successive path points (wrapping
 *   when closed). A ring tangent is the normalized sum of its adjacent
 *   segment directions — the single segment direction at open ends, the
 *   bisector of the incoming/outgoing directions at interior points.
 *   Validation guarantees the sum never degenerates (no 175°+ bends).
 * - Initial frame at ring 0: with a `sectionAxis` hint the normal is the
 *   hint projected perpendicular to T0 and normalized (the hint names the
 *   direction of the section +x axis); without one, pick the world axis A
 *   in X, Y, Z order with the smallest |A·T0| (ties keep the earliest
 *   axis) and project it perpendicular to T0.
 * - Handedness: B = N × T, so (N, B, T) is left-handed with N × B = -T.
 *   With the band winding below, a CCW section (positive signed area in
 *   (x, y)) faces outward and caps to positive signed volume, while a CW
 *   section flips every facing (documented; orientation is not
 *   normalized). Binormal follows the same handedness either way.
 * - Transport: frame i+1 is frame i rotated by the shortest arc taking
 *   T_i to T_{i+1}, then N re-orthonormalized against T_{i+1}
 *   (project + normalize) and B recomputed as N × T. No Frenet frames —
 *   identical frames for a straight run, twist-free through bends.
 * - Closed paths: transporting the last frame back to T_0 generally
 *   mismatches the initial frame by a twist angle θ about T_0 (signed,
 *   atan2 in the (N0, B0) basis). The correction is distributed
 *   linearly: frame i is additionally rotated about T_i by (i/n)·θ
 *   (right-hand rule), so the transported-back frame coincides with
 *   frame 0 and the wrap band connects continuously. Planar loops have
 *   θ = 0.
 */
function computeSweepFrames(
  path: readonly Vec3[],
  closed: boolean,
  sectionAxis?: Vec3,
): Array<{ normal: SweepVec; binormal: SweepVec; tangent: SweepVec }> {
  const n = path.length
  const dirs = sweepSegmentDirections(path, closed)
  const segCount = dirs.length
  const tangents: SweepVec[] = path.map((_, i) => {
    if (closed) return swNorm(swAdd(dirs[(i - 1 + segCount) % segCount], dirs[i]))
    if (i === 0) return dirs[0]
    if (i === n - 1) return dirs[n - 2]
    return swNorm(swAdd(dirs[i - 1], dirs[i]))
  })
  const t0 = tangents[0]
  let normal: SweepVec
  if (sectionAxis !== undefined) {
    normal = resolveSectionAxisHint(sectionAxis, t0)
  } else {
    const axes: SweepVec[] = [
      { x: 1, y: 0, z: 0 },
      { x: 0, y: 1, z: 0 },
      { x: 0, y: 0, z: 1 },
    ]
    let axis = axes[0]
    let best = Number.POSITIVE_INFINITY
    for (const a of axes) {
      const d = Math.abs(swDot(a, t0))
      if (d < best) {
        best = d
        axis = a
      }
    }
    normal = swNorm(swSub(axis, swScale(t0, swDot(axis, t0))))
  }
  const normals: SweepVec[] = [normal]
  for (let i = 1; i < n; i += 1) {
    const transported = swArcRotate(normals[i - 1], tangents[i - 1], tangents[i])
    normal = swNorm(swSub(transported, swScale(tangents[i], swDot(transported, tangents[i]))))
    normals.push(normal)
  }
  if (closed) {
    const transportedBack = swArcRotate(normals[n - 1], tangents[n - 1], tangents[0])
    const backNormal = swNorm(
      swSub(transportedBack, swScale(t0, swDot(transportedBack, t0))),
    )
    const b0 = swCross(normals[0], t0)
    const theta = Math.atan2(swDot(b0, backNormal), swDot(normals[0], backNormal))
    if (theta !== 0) {
      for (let i = 1; i < n; i += 1) {
        normals[i] = swRotateAbout(normals[i], tangents[i], (i / n) * theta)
      }
    }
  }
  return tangents.map((tangent, i) => ({
    normal: normals[i],
    binormal: swCross(normals[i], tangent),
    tangent,
  }))
}

/**
 * One cross-section swept along a bounded 3D polyline path: curved trim
 * and irregular tubing from a reusable profile, as a single editable
 * part. See {@link computeSweepFrames} for the frame/twist algorithm and
 * {@link validateSweepPathPoints} / {@link validateSweepSectionPoints}
 * for validity. Path and section coordinates are builder-space
 * (part-local); the part transform applies exactly like other primitives.
 *
 * Geometry: one ring of `section.length` vertices per path point, shared
 * between adjacent bands (no duplicated bend ring). Ring vertex j at path
 * point i is `path[i] + section[j].x·N_i + section[j].y·B_i`. Band quads
 * use the lathe winding `[ring_i[j], ring_{i+1}[j], ring_{i+1}[next],
 * ring_i[next]]`, which faces outward for a CCW section under the
 * B = N × T handedness; the closing band of a closed path wraps last ->
 * first. Open capped ends are ONE ngon face each (`-face-cap-start` in
 * ring order, normal -T_start; `-face-cap-end` in reversed ring order,
 * normal +T_end — for a CCW section; CW flips both). Cap vertices are
 * coplanar by construction, so the single-ngon cap is exact even for
 * concave sections (the exporter triangulates non-convex planar faces
 * with ShapeUtils).
 *
 * Counts: see {@link countSweepGeometry}. Vertex ids are
 * `${idPrefix}-vertex-ring-{i}-{j}`; face ids are
 * `${idPrefix}-face-band-{segment}-{j}`, plus `-face-cap-start|end`.
 * An optional `sectionAxis` hint only replaces the initial normal (see
 * {@link SweepMeshOptions.sectionAxis}); all ids, counts, winding and
 * caps are unchanged.
 */
export function createSweepMesh(options: SweepMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const { path, section } = options
  const { closed, caps, smooth } = resolveSweepOptions(options)
  const frames = computeSweepFrames(path, closed, options.sectionAxis)
  const m = section.length

  const vertices: MeshVertex[] = []
  const ringIds: string[][] = path.map((center, i) => {
    const { normal, binormal } = frames[i]
    const ids: string[] = []
    for (let j = 0; j < m; j += 1) {
      const id = `${idPrefix}-vertex-ring-${i}-${j}`
      ids.push(id)
      const p = swAdd(
        center,
        swAdd(swScale(normal, section[j].x), swScale(binormal, section[j].y)),
      )
      vertices.push(makeVertex(id, p.x, p.y, p.z))
    }
    return ids
  })

  const faces: SolidFace[] = []
  const bandCount = closed ? path.length : path.length - 1
  for (let seg = 0; seg < bandCount; seg += 1) {
    const nextRing = (seg + 1) % path.length
    for (let j = 0; j < m; j += 1) {
      const nextJ = (j + 1) % m
      faces.push(
        makeFace(
          `${idPrefix}-face-band-${seg}-${j}`,
          [
            ringIds[seg][j],
            ringIds[nextRing][j],
            ringIds[nextRing][nextJ],
            ringIds[seg][nextJ],
          ],
          baseColor,
          smooth,
        ),
      )
    }
  }

  if (!closed && caps) {
    faces.push(
      makeFace(`${idPrefix}-face-cap-start`, [...ringIds[0]], baseColor),
      makeFace(
        `${idPrefix}-face-cap-end`,
        [...ringIds[path.length - 1]].reverse(),
        baseColor,
      ),
    )
  }

  return { vertices, faces }
}

/** Options for {@link createExtrudeMesh} (G04). */
export interface ExtrudeMeshOptions {
  /** Unique id prefix; use the owning part id (as `createPrimitivePart` does). */
  idPrefix: string
  /** Overrides the default face colours. */
  baseColor?: Rgba
  /** Simple 2D outline polygon (3..32 points); see {@link validateSweepSectionPoints}. */
  outline: readonly SweepSectionPoint[]
  /** Straight extrusion vector in part-local units; must be finite and nonzero. */
  offset: Vec3
  /**
   * Optional local section-axis hint (VUB.2): builder-space direction the
   * outline's +x axis points along at the origin ring, projected onto the
   * plane perpendicular to `offset` and normalized. Binormal stays
   * `normal x offset`. See {@link SweepMeshOptions.sectionAxis}; omitted
   * keeps the legacy frame exactly.
   */
  sectionAxis?: Vec3
  /** When true, band faces are tagged smooth (caps stay flat). Defaults to flat. */
  smoothShading?: boolean
}

/**
 * Extrude one planar outline into a capped two-station sweep (G04): the
 * outline ring at the origin and an identical ring translated by
 * `offset`, built entirely by {@link createSweepMesh} with the two-point
 * path `[origin, offset]`, so winding, caps and frame conventions match
 * `sweep-profile` exactly (for a +Z offset the outline's +Y maps to
 * world -Y under the sweep frame; a `sectionAxis` hint pins the outline
 * +x direction instead, e.g. `{x: 0, y: 1, z: 0}` for +Z maps outline +x
 * to +Y and +y to +X). Self-intersecting outlines (bow ties)
 * and zero/non-finite offsets throw before any geometry is built.
 */
export function createExtrudeMesh(options: ExtrudeMeshOptions): Mesh {
  const { offset } = options
  for (const axis of ['x', 'y', 'z'] as const) {
    if (typeof offset[axis] !== 'number' || !Number.isFinite(offset[axis])) {
      throw new Error(`Cannot extrude profile: offset.${axis} must be a finite number`)
    }
  }
  if (offset.x === 0 && offset.y === 0 && offset.z === 0) {
    throw new Error('Cannot extrude profile: offset must be nonzero')
  }
  const sectionIssue = validateSweepSectionPoints(options.outline)
  if (sectionIssue !== null) {
    throw new Error(`Cannot extrude profile: ${sectionIssue.message}`)
  }
  return createSweepMesh({
    idPrefix: options.idPrefix,
    baseColor: options.baseColor,
    path: [{ x: 0, y: 0, z: 0 }, { ...offset }],
    section: options.outline,
    sectionAxis: options.sectionAxis,
    closed: false,
    caps: true,
    smoothShading: options.smoothShading,
  })
}

export interface CreateExtrudePartOptions extends Omit<ExtrudeMeshOptions, 'idPrefix'> {
  id: string
  name: string
  parentGroupId?: string | null
  /** Override the default ground-resting placement. */
  transform?: Transform
}

/** Build a document part whose mesh is one extruded outline. See {@link createExtrudeMesh}. */
export function createExtrudePart(options: CreateExtrudePartOptions): PartRecord {
  const mesh = createExtrudeMesh({
    idPrefix: options.id,
    baseColor: options.baseColor,
    outline: options.outline,
    offset: options.offset,
    sectionAxis: options.sectionAxis,
    smoothShading: options.smoothShading,
  })
  return createPart({
    id: options.id,
    name: options.name,
    parentGroupId: options.parentGroupId ?? null,
    transform: options.transform ?? groundTransform(mesh),
    mesh,
  })
}

/**
 * Validate a panelize source quad (G05): exactly four finite corners,
 * planar (fourth corner on the plane of the first three), convex and
 * non-degenerate in its own frame. Returns a human message or null.
 */
export function validatePanelQuad(
  corners: readonly Vec3[],
): string | null {
  if (corners.length !== 4) {
    return `expected exactly 4 quad corners; got ${corners.length}`
  }
  for (const [index, corner] of corners.entries()) {
    if (
      !Number.isFinite(corner.x) ||
      !Number.isFinite(corner.y) ||
      !Number.isFinite(corner.z)
    ) {
      return `quad corner ${index} must be finite`
    }
  }
  const [c0, c1, c2, c3] = corners
  const u = swSub(c1, c0)
  const w = swSub(c3, c0)
  const normal = swCross(u, w)
  const normalLength = Math.hypot(normal.x, normal.y, normal.z)
  const edgeScale = Math.max(
    Math.hypot(u.x, u.y, u.z),
    Math.hypot(w.x, w.y, w.z),
    Math.hypot(c2.x - c1.x, c2.y - c1.y, c2.z - c1.z),
    Math.hypot(c2.x - c3.x, c2.y - c3.y, c2.z - c3.z),
  )
  if (!(normalLength > 0)) {
    return 'quad is degenerate (zero-area frame)'
  }
  const distance =
    Math.abs(swDot(normal, swSub(c2, c0))) / normalLength
  if (distance > 1e-9 * Math.max(1, edgeScale)) {
    return 'quad is warped (corners are not coplanar)'
  }
  const uAxis = swScale(u, 1 / Math.hypot(u.x, u.y, u.z))
  const vAxis = swNorm(swSub(w, swScale(uAxis, swDot(w, uAxis))))
  const projected = corners.map((corner) => {
    const d = swSub(corner, c0)
    return { x: swDot(d, uAxis), y: swDot(d, vAxis) }
  })
  let sign = 0
  for (let i = 0; i < 4; i += 1) {
    const a = projected[i]
    const b = projected[(i + 1) % 4]
    const c = projected[(i + 2) % 4]
    const cross =
      (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x)
    if (cross === 0) {
      return 'quad is degenerate (collinear corners)'
    }
    const nextSign = cross > 0 ? 1 : -1
    if (sign === 0) sign = nextSign
    else if (nextSign !== sign) {
      return 'quad is not convex'
    }
  }
  return null
}

/** Unit normal of a validated panel quad (frame u × v direction). */
export function panelQuadNormal(corners: readonly Vec3[]): Vec3 {
  const [c0, c1, , c3] = corners
  return swNorm(swCross(swSub(c1, c0), swSub(c3, c0)))
}

/** Bilinear point on a quad at parameters (s, t) in [0, 1]². */
export function panelQuadPoint(
  corners: readonly Vec3[],
  s: number,
  t: number,
): Vec3 {
  const [c0, c1, c2, c3] = corners
  const bottom = swAdd(c0, swScale(swSub(c1, c0), s))
  const top = swAdd(c3, swScale(swSub(c2, c3), s))
  return swAdd(bottom, swScale(swSub(top, bottom), t))
}

export interface PanelPlateMeshOptions {
  /** Unique id prefix; use the owning part id. */
  idPrefix: string
  /** Overrides the default face colours. */
  baseColor?: Rgba
  /** Bottom quad corners in loop order (inset bilinear corners). */
  corners: readonly Vec3[]
  /** Unit plate normal (raised direction for the top ring). */
  normal: Vec3
  /** Raise distance along `normal` for the top ring; finite and >= 0. */
  thickness: number
}

/**
 * One raised inset plate (G05): an 8-vertex prism over a bottom quad,
 * top ring offset by `normal * thickness`. Faces: top quad,
 * reversed bottom quad, one side quad per edge — outward winding for a
 * CCW bottom loop seen from `normal`; CW loops flip every facing
 * consistently (the sweep convention). Vertex ids are
 * `${idPrefix}-vertex-bottom-{j}` / `-vertex-top-{j}`; face ids
 * `-face-top`, `-face-bottom`, `-face-side-{j}`.
 */
export function createPanelPlateMesh(options: PanelPlateMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  if (options.corners.length !== 4) {
    throw new Error(
      `Cannot create panel plate: expected exactly 4 corners; got ${options.corners.length}`,
    )
  }
  if (!Number.isFinite(options.thickness) || options.thickness < 0) {
    throw new Error('Cannot create panel plate: thickness must be finite and >= 0')
  }
  const normalLength = Math.hypot(
    options.normal.x,
    options.normal.y,
    options.normal.z,
  )
  if (!(normalLength > 0)) {
    throw new Error('Cannot create panel plate: normal must be nonzero')
  }
  const unit = swScale(options.normal, 1 / normalLength)
  const vertices: MeshVertex[] = []
  const bottomIds: string[] = []
  const topIds: string[] = []
  options.corners.forEach((corner, j) => {
    const bottomId = `${idPrefix}-vertex-bottom-${j}`
    bottomIds.push(bottomId)
    vertices.push(makeVertex(bottomId, corner.x, corner.y, corner.z))
  })
  options.corners.forEach((corner, j) => {
    const topId = `${idPrefix}-vertex-top-${j}`
    topIds.push(topId)
    const p = swAdd(corner, swScale(unit, options.thickness))
    vertices.push(makeVertex(topId, p.x, p.y, p.z))
  })
  const faces: SolidFace[] = [
    makeFace(`${idPrefix}-face-top`, [...topIds], baseColor),
    makeFace(`${idPrefix}-face-bottom`, [...bottomIds].reverse(), baseColor),
  ]
  for (let j = 0; j < 4; j += 1) {
    const next = (j + 1) % 4
    faces.push(
      makeFace(
        `${idPrefix}-face-side-${j}`,
        [bottomIds[j], bottomIds[next], topIds[next], topIds[j]],
        baseColor,
      ),
    )
  }
  return { vertices, faces }
}

export interface CreatePanelPlatePartOptions extends Omit<PanelPlateMeshOptions, 'idPrefix'> {
  id: string
  name: string
  parentGroupId?: string | null
  /** Override the default ground-resting placement. */
  transform?: Transform
}

/** Build a document part whose mesh is one raised inset plate. See {@link createPanelPlateMesh}. */
export function createPanelPlatePart(options: CreatePanelPlatePartOptions): PartRecord {
  const mesh = createPanelPlateMesh({
    idPrefix: options.id,
    baseColor: options.baseColor,
    corners: options.corners,
    normal: options.normal,
    thickness: options.thickness,
  })
  return createPart({
    id: options.id,
    name: options.name,
    parentGroupId: options.parentGroupId ?? null,
    transform: options.transform ?? groundTransform(mesh),
    mesh,
  })
}

/** One qualifying cylinder side facet (G05/G07 wrap placement). */
export interface CylinderSideFacet {
  faceId: string
  /** Part-local face centroid. */
  center: Vec3
  /** Unit outward geometric normal (part-local). */
  normal: Vec3
  /** Centroid angle around the Y axis: atan2(z, x) in degrees, [-180, 180]. */
  angleDegrees: number
}

/**
 * Detect the side facets of a faceted Y-axis cylinder part (G07):
 * faces whose corners all lie at one radius from the Y axis, whose
 * Newell normal is perpendicular to Y and points outward, sharing one
 * radius across facets. Returns facets in mesh order, or null when the
 * part is not a compatible faceted cylinder (fewer than five qualifying
 * facets — a box prism's four sides do not qualify — or inconsistent
 * radii). Caps (normal ±Y) and inward faces (tube bore) never qualify.
 */
export function cylinderSideFacets(part: PartRecord): CylinderSideFacet[] | null {
  const byId = new Map(part.mesh.vertices.map((v) => [v.id, v.position] as const))
  const facets: CylinderSideFacet[] = []
  let radius: number | null = null
  for (const face of part.mesh.faces) {
    const corners: Vec3[] = []
    let complete = true
    for (const vertexId of face.vertexIds) {
      const position = byId.get(vertexId)
      if (position === undefined) {
        complete = false
        break
      }
      corners.push(position)
    }
    if (!complete || corners.length < 3) continue
    const center = {
      x: corners.reduce((sum, p) => sum + p.x, 0) / corners.length,
      y: corners.reduce((sum, p) => sum + p.y, 0) / corners.length,
      z: corners.reduce((sum, p) => sum + p.z, 0) / corners.length,
    }
    const centerRadius = Math.hypot(center.x, center.z)
    if (!(centerRadius > 0)) continue
    const cornerRadius = Math.hypot(corners[0].x, corners[0].z)
    if (
      corners.some(
        (corner) =>
          Math.abs(Math.hypot(corner.x, corner.z) - cornerRadius) >
          1e-9 * (1 + cornerRadius),
      )
    ) {
      continue
    }
    let nx = 0
    let ny = 0
    let nz = 0
    for (let i = 0; i < corners.length; i += 1) {
      const a = corners[i]
      const b = corners[(i + 1) % corners.length]
      nx += a.y * b.z - a.z * b.y
      ny += a.z * b.x - a.x * b.z
      nz += a.x * b.y - a.y * b.x
    }
    const length = Math.hypot(nx, ny, nz)
    if (!(length > 0)) continue
    const normal = { x: nx / length, y: ny / length, z: nz / length }
    if (Math.abs(normal.y) > 1e-9) continue
    if (normal.x * center.x + normal.z * center.z <= 0) continue
    if (radius === null) {
      radius = cornerRadius
    } else if (Math.abs(cornerRadius - radius) > 1e-9 * (1 + radius)) {
      return null
    }
    facets.push({
      faceId: face.id,
      center,
      normal,
      angleDegrees: (Math.atan2(center.z, center.x) * 180) / Math.PI,
    })
  }
  return facets.length >= 5 ? facets : null
}

/** Build a document part whose mesh is one swept section. See {@link createSweepMesh}. */
export function createSweepPart(options: CreateSweepPartOptions): PartRecord {
  const mesh = createSweepMesh({
    idPrefix: options.id,
    baseColor: options.baseColor,
    path: options.path,
    section: options.section,
    sectionAxis: options.sectionAxis,
    closed: options.closed,
    caps: options.caps,
    smoothShading: options.smoothShading,
  })
  return createPart({
    id: options.id,
    name: options.name,
    parentGroupId: options.parentGroupId ?? null,
    transform: options.transform ?? groundTransform(mesh),
    mesh,
  })
}

/**
 * Exact topology counts for a loft. Vertices: one ring per station
 * (`stations × pointsPerStation`, all stations share the point count).
 * Faces: one band quad per (station segment, point edge) plus one cap
 * ngon per end when `caps` is on (the default).
 */
export function countLoftGeometry(options: {
  stations: readonly LoftStation[]
  caps?: boolean
}): { vertices: number; faces: number } {
  const stations = options.stations.length
  const points = stations > 0 ? options.stations[0].points.length : 0
  const capped = options.caps ?? true
  return {
    vertices: stations * points,
    faces: Math.max(0, stations - 1) * points + (capped && stations > 0 ? 2 : 0),
  }
}

export type LoftStationsIssueReason =
  | 'invalid-stations'
  | 'degenerate-stations'
  | 'mismatched-points'
  | 'clockwise-section'
  | 'invalid-section'
  | 'degenerate-section'
  | 'self-intersecting-section'

export interface LoftStationsIssue {
  reason: LoftStationsIssueReason
  message: string
  stationIndex?: number
  pointIndex?: number
  segmentIndex?: number
  otherSegmentIndex?: number
  coordinate?: 'x' | 'y' | 'z'
}

/**
 * Validate loft stations (shared by the builder here and the DSL
 * validator in `editDsl.ts`). Rules, in check order:
 *
 * - an array of 2..32 exact `{z, points}` records; `z` finite
 *   (`invalid-stations`);
 * - `z` strictly increasing across stations (`degenerate-stations`);
 * - every station's points pass {@link validateSweepSectionPoints}
 *   (3..32 points, finite exact `{x, y}`, no duplicate consecutive or
 *   wrap point, nonzero signed area, no adjacent spike, no
 *   self-intersection) — reasons forwarded (`invalid-section`,
 *   `degenerate-section`, `self-intersecting-section`);
 * - every station carries the SAME point count (`mismatched-points`);
 *   no resampling is ever performed;
 * - every station is counter-clockwise: signed area > 0
 *   (`clockwise-section`).
 *
 * Cross-station self-intersection is deliberately NOT checked: bands
 * between twisted correspondences can self-intersect undetected (see
 * {@link LoftStation}). Returns the first issue found, or null.
 */
export function validateLoftStations(stations: unknown): LoftStationsIssue | null {
  if (!Array.isArray(stations)) {
    return { reason: 'invalid-stations', message: 'expected stations to be an array of {z, points} records' }
  }
  if (stations.length < MIN_LOFT_STATIONS) {
    return {
      reason: 'invalid-stations',
      message: `expected stations to have at least ${MIN_LOFT_STATIONS} stations; got ${stations.length}`,
    }
  }
  if (stations.length > MAX_LOFT_STATIONS) {
    return {
      reason: 'invalid-stations',
      message: `expected stations to have at most ${MAX_LOFT_STATIONS} stations; got ${stations.length}`,
    }
  }

  const zs: number[] = []
  const pointCounts: number[] = []
  for (let i = 0; i < stations.length; i += 1) {
    const station: unknown = stations[i]
    if (typeof station !== 'object' || station === null || Array.isArray(station)) {
      return { reason: 'invalid-stations', message: `expected stations[${i}] to be a {z, points} object`, stationIndex: i }
    }
    const record = station as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (key !== 'z' && key !== 'points') {
        return { reason: 'invalid-stations', message: `unknown field "${key}" on stations[${i}]`, stationIndex: i }
      }
    }
    if (!('z' in record)) {
      return { reason: 'invalid-stations', message: `expected stations[${i}] to have a finite z; missing z`, stationIndex: i, coordinate: 'z' }
    }
    if (typeof record.z !== 'number' || !Number.isFinite(record.z)) {
      return {
        reason: 'invalid-stations',
        message: `expected stations[${i}].z to be a finite number; got ${JSON.stringify(record.z)}`,
        stationIndex: i,
        coordinate: 'z',
      }
    }
    if (!('points' in record)) {
      return { reason: 'invalid-stations', message: `expected stations[${i}] to have points; missing points`, stationIndex: i }
    }
    zs.push(record.z)
    pointCounts.push(Array.isArray(record.points) ? record.points.length : -1)
  }

  for (let i = 1; i < zs.length; i += 1) {
    if (!(zs[i] > zs[i - 1])) {
      return {
        reason: 'degenerate-stations',
        message: `station z values must strictly increase; stations[${i}].z (${zs[i]}) does not exceed stations[${i - 1}].z (${zs[i - 1]})`,
        stationIndex: i,
        coordinate: 'z',
      }
    }
  }

  for (let i = 0; i < stations.length; i += 1) {
    const record = stations[i] as Record<string, unknown>
    const issue = validateSweepSectionPoints(record.points)
    if (issue !== null) {
      return {
        reason: issue.reason,
        message: `station ${i}: ${issue.message}`,
        stationIndex: i,
        pointIndex: issue.pointIndex,
        segmentIndex: issue.segmentIndex,
        otherSegmentIndex: issue.otherSegmentIndex,
        coordinate: issue.coordinate,
      }
    }
  }

  for (let i = 1; i < pointCounts.length; i += 1) {
    if (pointCounts[i] !== pointCounts[0]) {
      return {
        reason: 'mismatched-points',
        message: `every station must carry the same number of points; stations[0] has ${pointCounts[0]} but stations[${i}] has ${pointCounts[i]} (no resampling is performed)`,
        stationIndex: i,
      }
    }
  }

  for (let i = 0; i < stations.length; i += 1) {
    const record = stations[i] as Record<string, unknown>
    const area = sweepSectionSignedArea(record.points as readonly SweepSectionPoint[])
    if (!(area > 0)) {
      return {
        reason: 'clockwise-section',
        message: `station ${i} points must be counter-clockwise (positive signed area); got signed area ${area}`,
        stationIndex: i,
      }
    }
  }

  return null
}

function resolveLoftOptions(options: LoftMeshOptions): {
  caps: boolean
  smooth: boolean
} {
  if (options.caps !== undefined && typeof options.caps !== 'boolean') {
    throw new Error(`loft caps must be a boolean; got ${JSON.stringify(options.caps)}`)
  }
  const issue = validateLoftStations(options.stations)
  if (issue !== null) {
    throw new Error(`loft stations are invalid: ${issue.message}`)
  }
  const smooth =
    options.smoothShading !== undefined &&
    resolveSmoothShading({ idPrefix: options.idPrefix, smoothShading: options.smoothShading })
  return { caps: options.caps ?? true, smooth }
}

/**
 * One editable tapered body lofted through corresponding profile rings:
 * 2..32 stations, each a simple CCW polygon of 3..32 points, all with
 * the same point count, at strictly increasing local z. See
 * {@link validateLoftStations} for validity, including the documented
 * absence of cross-station self-intersection detection.
 *
 * Geometry: ring i vertex j is `(points[j].x, points[j].y, stations[i].z)`
 * in part-local space. Band quads use the loop
 * `[ring_i[j], ring_i[nextJ], ring_{i+1}[nextJ], ring_{i+1}[j]]`, which
 * faces outward for CCW stations under increasing z. Bands are stored
 * as quad records (the codebase convention); a nonplanar quad splits
 * along the fan diagonal corner0-corner2 — `(i,j)` to `(i+1,j+1)` —
 * exactly the diagonal the GLB exporter fan-triangulates convex faces
 * along. Open capped ends are ONE ngon face each (`-face-cap-start`
 * reversed, normal -Z; `-face-cap-end` in ring order, normal +Z);
 * cap vertices are coplanar by construction (constant z), so a single
 * ngon is exact even for concave stations.
 *
 * Counts: see {@link countLoftGeometry}. Vertex ids are
 * `${idPrefix}-vertex-ring-{station}-{j}`; face ids are
 * `${idPrefix}-face-band-{segment}-{j}`, plus `-face-cap-start|end`.
 */
export function createLoftMesh(options: LoftMeshOptions): Mesh {
  const { idPrefix, baseColor = DEFAULT_PRIMITIVE_BASE_COLOR } = options
  const { stations } = options
  const { caps, smooth } = resolveLoftOptions(options)

  const vertices: MeshVertex[] = []
  const ringIds: string[][] = stations.map((station, i) => {
    const ids: string[] = []
    station.points.forEach((point, j) => {
      const id = `${idPrefix}-vertex-ring-${i}-${j}`
      ids.push(id)
      vertices.push(makeVertex(id, point.x, point.y, station.z))
    })
    return ids
  })

  const faces: SolidFace[] = []
  const m = stations[0].points.length
  for (let seg = 0; seg < stations.length - 1; seg += 1) {
    for (let j = 0; j < m; j += 1) {
      const nextJ = (j + 1) % m
      faces.push(
        makeFace(
          `${idPrefix}-face-band-${seg}-${j}`,
          [
            ringIds[seg][j],
            ringIds[seg][nextJ],
            ringIds[seg + 1][nextJ],
            ringIds[seg + 1][j],
          ],
          baseColor,
          smooth,
        ),
      )
    }
  }

  if (caps) {
    faces.push(
      makeFace(`${idPrefix}-face-cap-start`, [...ringIds[0]].reverse(), baseColor),
      makeFace(`${idPrefix}-face-cap-end`, [...ringIds[stations.length - 1]], baseColor),
    )
  }

  return { vertices, faces }
}

/** Build a document part whose mesh is one lofted body. See {@link createLoftMesh}. */
export function createLoftPart(options: CreateLoftPartOptions): PartRecord {
  const mesh = createLoftMesh({
    idPrefix: options.id,
    baseColor: options.baseColor,
    stations: options.stations,
    caps: options.caps,
    smoothShading: options.smoothShading,
  })
  return createPart({
    id: options.id,
    name: options.name,
    parentGroupId: options.parentGroupId ?? null,
    transform: options.transform ?? groundTransform(mesh),
    mesh,
  })
}

export function createPrimitiveMesh(
  kind: PrimitiveKind,
  options: PrimitiveMeshOptions,
): Mesh {
  if (options.smoothShading !== undefined) {
    if (typeof options.smoothShading !== 'boolean') {
      throw new Error(
        `smoothShading must be a boolean; got ${JSON.stringify(options.smoothShading)}`,
      )
    }
    if (!isRoundPrimitiveKind(kind)) {
      throw new Error(
        `smoothShading is only supported for cylinder, tube and sphere primitives; got kind ${JSON.stringify(kind)}`,
      )
    }
  }
  if (options.segments !== undefined) {
    if (!isRoundPrimitiveKind(kind)) {
      throw new Error(
        `segments is only supported for cylinder, tube and sphere primitives; got kind ${JSON.stringify(kind)}`,
      )
    }
    // Validate the preset value even for untyped JS callers.
    resolveRoundSegments(options)
  }
  switch (kind) {
    case 'box':
      return createBoxMesh(options)
    case 'chamfered-box':
      return createChamferedBoxMesh(options)
    case 'plane':
      return createPlaneMesh(options)
    case 'cylinder':
      return createCylinderMesh(options)
    case 'tube':
      return createTubeMesh(options)
    case 'sphere':
      return createSphereMesh(options)
    case 'wedge':
      return createWedgeMesh(options)
    case 'pyramid':
      return createPyramidMesh(options)
    case 'car-body':
      return createCarBodyMesh(options)
  }
}

function groundTransform(mesh: Mesh): Transform {
  const transform = createIdentityTransform()
  const minY = mesh.vertices.reduce(
    (minimum, vertex) => Math.min(minimum, vertex.position.y),
    Number.POSITIVE_INFINITY,
  )

  if (Number.isFinite(minY)) {
    transform.position = { x: 0, y: minY === 0 ? 0 : -minY, z: 0 }
  }

  return transform
}

/**
 * Exact generated face id for a semantic face suffix on one part: builders
 * name faces `${partId}-face-${suffix}` (box `front`, cylinder `side-0`,
 * tube `inner-side-0`, sphere `band-0-1`, and so on). Semantic face
 * references resolve by this exact membership check at command time —
 * never by parsing revision numbers out of a stored face id and never by
 * falling back to face indices.
 */
export function primitiveFaceIdForName(partId: string, name: string): string {
  return `${partId}-face-${name}`
}

/**
 * Build a document part whose mesh is the requested primitive. The default
 * transform rests the part on the ground grid; pass `transform` to override
 * it. Sizing stays in the part's scale and placement in its position.
 */
export function createPrimitivePart(
  options: CreatePrimitivePartOptions,
): PartRecord {
  const mesh = createPrimitiveMesh(options.kind, {
    idPrefix: options.id,
    baseColor: options.baseColor,
    segments: options.segments,
    smoothShading: options.smoothShading,
  })

  return createPart({
    id: options.id,
    name: options.name,
    parentGroupId: options.parentGroupId ?? null,
    transform: options.transform ?? groundTransform(mesh),
    mesh,
  })
}
