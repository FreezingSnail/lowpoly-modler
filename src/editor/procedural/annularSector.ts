/**
 * D08: solid annular sectors for the strict `create-shape` command.
 *
 * Pure geometry beside `primitives.ts`: a concentric-loop builder
 * around +Y. Each angular station carries four shared corners —
 * bottom-inner, bottom-outer, top-inner, top-outer — reused by the
 * top, bottom, inner-wall and outer-wall quads of both neighbouring
 * intervals, so corners are never duplicated per face. Height is
 * centred on the origin (`y` in `[-height/2, height/2]`), angle 0 is
 * +X increasing toward +Z, station `i` sits at
 * `spanDegrees * i / segments`.
 *
 * Topology is counted separately for partial and full spans:
 *
 * - partial (`spanDegrees < 360`): `segments + 1` stations and both
 *   radial ends closed by one quad each;
 * - full (`spanDegrees = 360`): `segments` stations welded by index
 *   (the last interval wraps to station 0), no duplicated seam ring
 *   and no coincident end caps.
 *
 * Winding faces outward everywhere: top `+Y`, bottom `-Y`, outer wall
 * radially out, inner wall toward the axis (into the cavity), and
 * each radial end cap along its outward tangential direction.
 *
 * Counts (exact, rectangular default): stations `S = segments + 1`
 * (partial) or `segments` (full); vertices `4S`; faces
 * `4 * segments + 2` (partial) or `4 * segments` (full); corners
 * `16 * segments + 8` (partial) or `16 * segments` (full).
 *
 * VUB.3: an optional `contour` replaces the four rectangular corners with
 * a bounded simple closed polygon in normalized `(radial, axial)` space.
 * `radial` 0 is `innerRadius` and 1 is `outerRadius`; `axial` 0 is
 * `-height/2` and 1 is `+height/2`, so the envelope dimensions stay
 * exact. Points must be finite, inside the unit square, distinct and
 * simple; clockwise input is reversed to canonical counter-clockwise
 * order (outward is the right of each directed edge). Each contour edge
 * becomes one band per angular interval; an edge with both radial and
 * axial change sweeps a non-planar quad, so it splits deterministically
 * along its first-to-third diagonal into two triangles. Partial spans cap
 * each radial end with one flat ngon over the whole contour; a full span
 * welds the seam and has no caps. Counts generalize to `P` contour
 * points (4 when omitted): vertices `P * stations`; faces
 * `segments * sum(edge faces) + 2` (partial) or without the caps (full);
 * corners `segments * sum(edge corners) + 2P` (partial), where a planar
 * edge contributes 1 face / 4 corners and a split edge 2 faces /
 * 6 corners. The default rectangular branch (contour omitted) emits
 * byte-identical geometry to D08.
 */

import {
  buildGeneratedPart,
  type BuildGeneratedPartResult,
  type MeshFaceInput,
  type Triple,
} from '../generatedMesh'
import type { Quaternion, Rgba, Vec3 } from '../document'

/** The `create-shape` variant name added by D08. */
export const ANNULAR_SECTOR_SHAPE = 'annular-sector' as const
export type AnnularSectorShape = typeof ANNULAR_SECTOR_SHAPE

/** Angular intervals around +Y, inclusive (design D08: 1-256). */
export const MIN_ANNULAR_SEGMENTS = 1
export const MAX_ANNULAR_SEGMENTS = 256

/**
 * Contour point count bounds (VUB.3). A partial span caps each radial
 * end with one ngon over the contour, and native face loops hold at most
 * 32 corners, so the contour is bounded at 32 as well.
 */
export const MIN_ANNULAR_CONTOUR_POINTS = 3
export const MAX_ANNULAR_CONTOUR_POINTS = 32

/**
 * One normalized cross-section point: `radial` 0 = `innerRadius` and 1 =
 * `outerRadius`; `axial` 0 = `-height/2` and 1 = `+height/2`.
 */
export interface AnnularContourPoint {
  radial: number
  axial: number
}

/** Why a contour was rejected (mapped to DSL issue codes by callers). */
export type AnnularContourIssueReason =
  | 'invalid-contour'
  | 'invalid-radial'
  | 'invalid-axial'
  | 'degenerate-segment'
  | 'degenerate-bore'
  | 'degenerate-contour'
  | 'self-intersecting'

/** One contour validation problem; `pointIndex`/`segmentIndex` locate it. */
export interface AnnularContourIssue {
  reason: AnnularContourIssueReason
  message: string
  pointIndex?: number
  segmentIndex?: number
  otherSegmentIndex?: number
}

type ContourPt = { r: number; y: number }

function crossContour(a: ContourPt, b: ContourPt, c: ContourPt): number {
  return (b.r - a.r) * (c.y - a.y) - (b.y - a.y) * (c.r - a.r)
}

function contourPointOnSegment(a: ContourPt, b: ContourPt, p: ContourPt): boolean {
  return (
    p.r >= Math.min(a.r, b.r) && p.r <= Math.max(a.r, b.r) &&
    p.y >= Math.min(a.y, b.y) && p.y <= Math.max(a.y, b.y)
  )
}

/** Do closed 2D segments p1p2 and p3p4 share any point (incl. collinear overlap)? */
function contourSegmentsTouch(
  p1: ContourPt,
  p2: ContourPt,
  p3: ContourPt,
  p4: ContourPt,
): boolean {
  const d1 = crossContour(p3, p4, p1)
  const d2 = crossContour(p3, p4, p2)
  const d3 = crossContour(p1, p2, p3)
  const d4 = crossContour(p1, p2, p4)
  if (
    ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
    ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
  ) {
    return true
  }
  if (d1 === 0 && contourPointOnSegment(p3, p4, p1)) return true
  if (d2 === 0 && contourPointOnSegment(p3, p4, p2)) return true
  if (d3 === 0 && contourPointOnSegment(p1, p2, p3)) return true
  if (d4 === 0 && contourPointOnSegment(p1, p2, p4)) return true
  return false
}

/**
 * Validate a normalized annular contour (shared by the builder here and
 * the DSL validator in `editDsl.ts`). Rules, in check order:
 *
 * - an array of 3..32 points; each an exact `{radial, axial}` record of
 *   finite numbers in the inclusive 0..1 range (`invalid-contour` /
 *   `invalid-radial` / `invalid-axial`);
 * - no duplicate consecutive points, including the closing point
 *   (`degenerate-segment`);
 * - nonzero radial extent, so the swept solid keeps an actual bore
 *   (`degenerate-bore`);
 * - no adjacent collinear reversal and no intersection, touch or
 *   collinear overlap between non-adjacent edges
 *   (`self-intersecting`);
 * - nonzero signed area (`degenerate-contour`).
 *
 * Orientation is not an error: a clockwise contour is reversed to the
 * canonical counter-clockwise order by {@link normalizeAnnularSectorSpec}.
 */
export function validateAnnularContour(contour: unknown): AnnularContourIssue | null {
  if (!Array.isArray(contour)) {
    return {
      reason: 'invalid-contour',
      message: 'expected contour to be an array of {radial, axial} points',
    }
  }
  if (contour.length < MIN_ANNULAR_CONTOUR_POINTS) {
    return {
      reason: 'invalid-contour',
      message: `expected contour to have at least ${MIN_ANNULAR_CONTOUR_POINTS} points; got ${contour.length}`,
    }
  }
  if (contour.length > MAX_ANNULAR_CONTOUR_POINTS) {
    return {
      reason: 'invalid-contour',
      message: `expected contour to have at most ${MAX_ANNULAR_CONTOUR_POINTS} points; got ${contour.length}`,
    }
  }
  const points: ContourPt[] = []
  for (let i = 0; i < contour.length; i += 1) {
    const point: unknown = contour[i]
    if (typeof point !== 'object' || point === null || Array.isArray(point)) {
      return {
        reason: 'invalid-contour',
        message: `expected contour[${i}] to be a {radial, axial} object`,
        pointIndex: i,
      }
    }
    const record = point as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (key !== 'radial' && key !== 'axial') {
        return {
          reason: 'invalid-contour',
          message: `unknown field "${key}" on contour[${i}]`,
          pointIndex: i,
        }
      }
    }
    if (!('radial' in record)) {
      return {
        reason: 'invalid-radial',
        message: `expected contour[${i}] to have finite radial and axial coordinates; missing radial`,
        pointIndex: i,
      }
    }
    if (!('axial' in record)) {
      return {
        reason: 'invalid-axial',
        message: `expected contour[${i}] to have finite radial and axial coordinates; missing axial`,
        pointIndex: i,
      }
    }
    const radial = record.radial
    if (
      typeof radial !== 'number' ||
      !Number.isFinite(radial) ||
      radial < 0 ||
      radial > 1
    ) {
      return {
        reason: 'invalid-radial',
        message: `expected contour[${i}].radial to be a finite number in the 0..1 range; got ${JSON.stringify(radial)}`,
        pointIndex: i,
      }
    }
    const axial = record.axial
    if (
      typeof axial !== 'number' ||
      !Number.isFinite(axial) ||
      axial < 0 ||
      axial > 1
    ) {
      return {
        reason: 'invalid-axial',
        message: `expected contour[${i}].axial to be a finite number in the 0..1 range; got ${JSON.stringify(axial)}`,
        pointIndex: i,
      }
    }
    points.push({ r: radial, y: axial })
  }
  const n = points.length
  for (let i = 0; i < n; i += 1) {
    const a = points[i]
    const b = points[(i + 1) % n]
    if (a.r === b.r && a.y === b.y) {
      return {
        reason: 'degenerate-segment',
        message: `contour segment ${i} has zero length (duplicate consecutive points contour[${i}] and contour[${(i + 1) % n}])`,
        pointIndex: (i + 1) % n,
        segmentIndex: i,
      }
    }
  }
  let minRadial = Number.POSITIVE_INFINITY
  let maxRadial = Number.NEGATIVE_INFINITY
  let area = 0
  for (let i = 0; i < n; i += 1) {
    const a = points[i]
    const b = points[(i + 1) % n]
    minRadial = Math.min(minRadial, a.r)
    maxRadial = Math.max(maxRadial, a.r)
    area += a.r * b.y - b.r * a.y
  }
  if (!(maxRadial - minRadial > 0)) {
    return {
      reason: 'degenerate-bore',
      message: 'contour has no radial extent (every point sits at the same radial coordinate), so the swept solid collapses and the bore degenerates',
    }
  }
  for (let i = 0; i < n; i += 1) {
    const a = points[i]
    const b = points[(i + 1) % n]
    const c = points[(i + 2) % n]
    const ux = b.r - a.r
    const uy = b.y - a.y
    const vx = c.r - b.r
    const vy = c.y - b.y
    if (ux * vy - uy * vx === 0 && ux * vx + uy * vy < 0) {
      return {
        reason: 'self-intersecting',
        message: `contour segments ${i} and ${(i + 1) % n} backtrack over each other (collinear reversal)`,
        segmentIndex: i,
        otherSegmentIndex: (i + 1) % n,
      }
    }
  }
  for (let i = 0; i < n; i += 1) {
    const nextI = (i + 1) % n
    for (let j = i + 1; j < n; j += 1) {
      const nextJ = (j + 1) % n
      if (j === i + 1 || (i === 0 && j === n - 1)) continue
      if (contourSegmentsTouch(points[i], points[nextI], points[j], points[nextJ])) {
        return {
          reason: 'self-intersecting',
          message: `contour edges ${i} and ${j} intersect or touch in the (radial, axial) plane; the contour self-intersects`,
          segmentIndex: i,
          otherSegmentIndex: j,
        }
      }
    }
  }
  if (!(Math.abs(area) > 1e-12)) {
    return {
      reason: 'degenerate-contour',
      message: 'contour encloses no area; expected a simple closed profile with nonzero signed area',
    }
  }
  return null
}

/** Signed shoelace area of a validated normalized contour. */
function contourSignedArea(contour: readonly AnnularContourPoint[]): number {
  let sum = 0
  for (let i = 0; i < contour.length; i += 1) {
    const a = contour[i]
    const b = contour[(i + 1) % contour.length]
    sum += a.radial * b.axial - b.radial * a.axial
  }
  return sum / 2
}

function failSpec(field: string, message: string): never {
  throw new Error(`invalid ${field}: ${message}`)
}

function requirePositive(field: string, value: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    failSpec(field, `expected a finite number greater than 0; got ${String(value)}`)
  }
}

/** Snap trig residue at the axes so seam/endpoints are exact. */
function snapTrig(value: number): number {
  return Math.abs(value) < 1e-15 ? 0 : value
}

/** Caller-facing annular-sector dimensions. */
export interface AnnularSectorInput {
  /** Inner (bore) radius from the +Y axis: finite, > 0, < outerRadius. */
  innerRadius: number
  /** Outer radius from the +Y axis: finite, > 0, > innerRadius. */
  outerRadius: number
  /** Full height along +Y, centred on the origin: finite, > 0. */
  height: number
  /** Angular span in degrees: finite, 0 < span <= 360. */
  spanDegrees: number
  /** Angular intervals: integer 1..256, each strictly below 180 degrees. */
  segments: number
  /**
   * Optional bounded simple radial/axial cross-section, normalized to the
   * existing radii and height (VUB.3). Omitted keeps the rectangular
   * branch byte-identical. Clockwise input is canonicalized to
   * counter-clockwise order.
   */
  contour?: readonly AnnularContourPoint[]
}

/** Annular-sector dimensions with every check applied. */
export interface NormalizedAnnularSectorSpec extends AnnularSectorInput {
  shape: typeof ANNULAR_SECTOR_SHAPE
  /** Canonical counter-clockwise contour when one was supplied. */
  contour?: readonly AnnularContourPoint[]
}

/** Resolve and validate an annular-sector spec. */
export function normalizeAnnularSectorSpec(
  input: AnnularSectorInput,
): NormalizedAnnularSectorSpec {
  requirePositive('innerRadius', input.innerRadius)
  requirePositive('outerRadius', input.outerRadius)
  if (!(input.outerRadius > input.innerRadius)) {
    failSpec(
      'outerRadius',
      `expected outerRadius greater than innerRadius (${input.innerRadius}); got ${String(input.outerRadius)}`,
    )
  }
  requirePositive('height', input.height)
  if (
    typeof input.spanDegrees !== 'number' ||
    !Number.isFinite(input.spanDegrees) ||
    input.spanDegrees <= 0 ||
    input.spanDegrees > 360
  ) {
    failSpec(
      'spanDegrees',
      `expected a finite number in the (0, 360] range; got ${String(input.spanDegrees)}`,
    )
  }
  if (
    !Number.isSafeInteger(input.segments) ||
    input.segments < MIN_ANNULAR_SEGMENTS ||
    input.segments > MAX_ANNULAR_SEGMENTS
  ) {
    failSpec(
      'segments',
      `expected a safe integer in the ${MIN_ANNULAR_SEGMENTS}-${MAX_ANNULAR_SEGMENTS} range; got ${String(input.segments)}`,
    )
  }
  const interval = input.spanDegrees / input.segments
  if (!(interval < 180)) {
    failSpec(
      'segments',
      `expected each angular interval strictly below 180 degrees (spanDegrees/segments = ${interval}); increase segments`,
    )
  }
  const { contour: inputContour, ...rest } = input
  const normalized: NormalizedAnnularSectorSpec = {
    shape: ANNULAR_SECTOR_SHAPE,
    ...rest,
  }
  if (inputContour !== undefined) {
    const issue = validateAnnularContour(inputContour)
    if (issue !== null) {
      failSpec('contour', issue.message)
    }
    const copy = (inputContour as readonly AnnularContourPoint[]).map((point) => ({
      radial: point.radial,
      axial: point.axial,
    }))
    // Canonical counter-clockwise order keeps every band/face winding
    // outward; a clockwise contour describes the same region.
    normalized.contour =
      contourSignedArea(copy) < 0 ? [copy[0], ...copy.slice(1).reverse()] : copy
  }
  return normalized
}

/** True when the span closes a complete ring (seam welded, no caps). */
export function isFullAnnularSector(spec: NormalizedAnnularSectorSpec): boolean {
  return spec.spanDegrees === 360
}

/** Angular station count: partial spans keep both end stations. */
export function annularSectorStationCount(spec: NormalizedAnnularSectorSpec): number {
  return isFullAnnularSector(spec) ? spec.segments : spec.segments + 1
}

/** Cross-section point count: 4 for the rectangular default. */
export function annularSectorContourPointCount(spec: NormalizedAnnularSectorSpec): number {
  return spec.contour?.length ?? 4
}

/** True when a contour edge sweeps a non-planar quad (needs a diagonal split). */
function contourEdgeSplits(
  contour: readonly AnnularContourPoint[],
  edge: number,
): boolean {
  const a = contour[edge]
  const b = contour[(edge + 1) % contour.length]
  return a.radial !== b.radial && a.axial !== b.axial
}

/**
 * Exact topology counts for a normalized spec, counting partial and
 * full topology separately (see the module header). The rectangular
 * default keeps the D08 counts; a contour counts one face per planar
 * edge and two per split edge per angular interval, plus one ngon cap
 * per radial end for partial spans.
 */
export function countAnnularSectorGeometry(spec: NormalizedAnnularSectorSpec): {
  vertices: number
  faces: number
  corners: number
} {
  const full = isFullAnnularSector(spec)
  const stations = annularSectorStationCount(spec)
  const points = annularSectorContourPointCount(spec)
  if (spec.contour === undefined) {
    const faces = 4 * spec.segments + (full ? 0 : 2)
    return {
      vertices: 4 * stations,
      faces,
      corners: 4 * faces,
    }
  }
  let facesPerInterval = 0
  let cornersPerInterval = 0
  for (let edge = 0; edge < points; edge += 1) {
    if (contourEdgeSplits(spec.contour, edge)) {
      facesPerInterval += 2
      cornersPerInterval += 6
    } else {
      facesPerInterval += 1
      cornersPerInterval += 4
    }
  }
  const caps = full ? 0 : 2
  return {
    vertices: points * stations,
    faces: facesPerInterval * spec.segments + caps,
    corners: cornersPerInterval * spec.segments + (full ? 0 : 2 * points),
  }
}

/**
 * Build the indexed annular-sector mesh for a normalized spec.
 * Vertex order per station: bottom-inner, bottom-outer, top-inner,
 * top-outer. Face order per interval: top, bottom, outer wall, inner
 * wall; the two radial end caps (partial spans only) come last.
 * Band faces take the smooth flag when requested; radial caps stay
 * flat.
 */
export function buildAnnularSectorIndexedMesh(
  spec: NormalizedAnnularSectorSpec,
  options: { smoothShading?: boolean } = {},
): { vertices: Triple[]; faces: MeshFaceInput[] } {
  const halfHeight = spec.height / 2
  const stations = annularSectorStationCount(spec)
  const full = isFullAnnularSector(spec)
  const smooth = options.smoothShading === true ? { smoothShading: true } : {}
  const faces: MeshFaceInput[] = []
  const intervals = spec.segments

  if (spec.contour !== undefined) {
    const contour = spec.contour
    const points = contour.length
    const radialSpan = spec.outerRadius - spec.innerRadius
    const profile = contour.map((point) => ({
      radius:
        point.radial === 0
          ? spec.innerRadius
          : point.radial === 1
            ? spec.outerRadius
            : spec.innerRadius + point.radial * radialSpan,
      height:
        point.axial === 0
          ? -halfHeight
          : point.axial === 1
            ? halfHeight
            : -halfHeight + point.axial * spec.height,
    }))
    const vertices: Triple[] = []
    for (let i = 0; i < stations; i += 1) {
      const angle = ((spec.spanDegrees * i) / spec.segments) * (Math.PI / 180)
      const cos = snapTrig(Math.cos(angle))
      const sin = snapTrig(Math.sin(angle))
      for (const point of profile) {
        vertices.push([point.radius * cos, point.height, point.radius * sin])
      }
    }
    const at = (station: number, corner: number) => station * points + corner
    for (let i = 0; i < intervals; i += 1) {
      const a = i
      const b = full ? (i + 1) % stations : i + 1
      for (let edge = 0; edge < points; edge += 1) {
        const next = (edge + 1) % points
        if (contourEdgeSplits(contour, edge)) {
          // Both radial and axial change: split the warped band along
          // the first-to-third diagonal, preserving the quad winding.
          faces.push(
            { indices: [at(a, edge), at(a, next), at(b, next)], ...smooth },
            { indices: [at(a, edge), at(b, next), at(b, edge)], ...smooth },
          )
        } else {
          faces.push({
            indices: [at(a, edge), at(a, next), at(b, next), at(b, edge)],
            ...smooth,
          })
        }
      }
    }
    if (!full) {
      const last = stations - 1
      // Start radial cap: reversed contour order faces -tangent at 0.
      faces.push({
        indices: Array.from({ length: points }, (_, index) => at(0, points - 1 - index)),
      })
      // End radial cap: contour order faces +tangent at the span end.
      faces.push({
        indices: Array.from({ length: points }, (_, index) => at(last, index)),
      })
    }
    return { vertices, faces }
  }

  const vertices: Triple[] = []
  for (let i = 0; i < stations; i += 1) {
    const angle = ((spec.spanDegrees * i) / spec.segments) * (Math.PI / 180)
    const cos = snapTrig(Math.cos(angle))
    const sin = snapTrig(Math.sin(angle))
    vertices.push(
      [spec.innerRadius * cos, -halfHeight, spec.innerRadius * sin],
      [spec.outerRadius * cos, -halfHeight, spec.outerRadius * sin],
      [spec.innerRadius * cos, halfHeight, spec.innerRadius * sin],
      [spec.outerRadius * cos, halfHeight, spec.outerRadius * sin],
    )
  }
  // Corner offsets within a station.
  const BI = 0
  const BO = 1
  const TI = 2
  const TO = 3
  const at = (station: number, corner: number) => station * 4 + corner
  for (let i = 0; i < intervals; i += 1) {
    const a = i
    const b = full ? (i + 1) % stations : i + 1
    // Top (+Y): outer -> inner -> inner -> outer around the band.
    faces.push({ indices: [at(a, TO), at(a, TI), at(b, TI), at(b, TO)], ...smooth })
    // Bottom (-Y): reverse of the top loop.
    faces.push({ indices: [at(a, BO), at(b, BO), at(b, BI), at(a, BI)], ...smooth })
    // Outer wall: radially outward.
    faces.push({ indices: [at(a, BO), at(a, TO), at(b, TO), at(b, BO)], ...smooth })
    // Inner wall: toward the axis, into the cavity.
    faces.push({ indices: [at(a, BI), at(b, BI), at(b, TI), at(a, TI)], ...smooth })
  }
  if (!full) {
    const last = stations - 1
    // Start radial cap: outward is -tangent at angle 0.
    faces.push({ indices: [at(0, BO), at(0, BI), at(0, TI), at(0, TO)] })
    // End radial cap: outward is +tangent at the span end.
    faces.push({ indices: [at(last, BO), at(last, TO), at(last, TI), at(last, BI)] })
  }
  return { vertices, faces }
}

/** Placement + appearance shared by the annular-sector part builder. */
export interface AnnularSectorPartPlacement {
  id: string
  name?: string
  parentGroupId?: string | null
  position: Vec3
  rotation?: Quaternion
  scale?: Vec3
  baseColor?: Rgba
  /** Tags top/bottom/wall band faces smooth; radial caps stay flat. */
  smoothShading?: boolean
  occupiedIds?: Iterable<string>
  path?: string
}

/** Placement + annular-sector dimensions for {@link createAnnularSectorPart}. */
export interface CreateAnnularSectorPartOptions
  extends AnnularSectorInput, AnnularSectorPartPlacement {}

/** Validate an annular-sector spec and build the complete native part. */
export function createAnnularSectorPart(
  options: CreateAnnularSectorPartOptions,
): BuildGeneratedPartResult {
  const spec = normalizeAnnularSectorSpec(options)
  const indexed = buildAnnularSectorIndexedMesh(spec, {
    smoothShading: options.smoothShading,
  })
  return buildGeneratedPart(
    {
      name: options.name ?? 'Annular Sector',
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
