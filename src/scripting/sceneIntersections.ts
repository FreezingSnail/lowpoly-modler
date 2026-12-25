/**
 * Read-only world-space part intersection inspection.
 *
 * The broad phase uses the exact world AABB of every transformed mesh vertex.
 * AABB-overlapping pairs are then filtered by a triangle/triangle test so a
 * large or thin bounding box does not by itself become an intersection. All
 * work happens on the committed document; nothing here mutates the project.
 *
 * Paging is bounded (F07): enumeration preserves first-index/second-index
 * order but stops as soon as the requested page plus one extra qualifying
 * pair has been seen. Only the page rows are retained (with penetration);
 * qualifying pairs before the page are counted and discarded without
 * computing penetration, and the exact triangle narrow phase still runs
 * only on returned rows. A scoped query enumerates, for an unselected
 * first index, only the sorted selected seconds greater than it, so one
 * selected index bounds pair tests to at most n-1. The remaining worst
 * case is a dense later page: reaching it still counts every qualifying
 * pair before it, which is O(total qualifying pairs) for last pages.
 *
 * Narrow phase (A15): returned rows still evaluate exact triangle pairs in
 * stable source order. Dense pairs lazily build conservative per-triangle
 * bounds on the per-query WorldPart and skip exact tests whose expanded
 * bounds cannot overlap. The expansion covers the exact predicate's
 * tolerances (including the unnormalized plane test and large-coordinate
 * rounding), so status, triangle count, first witness point and penetration
 * stay identical to exhaustive enumeration. Bounds are never cached across
 * queries or project generations.
 *
 * Numerical note: the narrow phase uses an absolute epsilon (`TRIANGLE_EPS`)
 * for plane, barycentric and edge parameters. Scene-scale geometry far outside
 * unit dimensions may need a caller-visible tolerance in a later revision.
 */

import * as THREE from 'three'

import type {
  GroupRecord,
  PartRecord,
  ProjectDocument,
  Vec3,
} from '../editor/document'
import { faceNormal, triangulateFace } from '../editor/faceGeometry'
import {
  InspectionError,
  MAX_INSPECTION_PAGE_ROWS,
  type IntersectionsInspectionQuery,
  type IntersectionsInspectionResult,
  type SceneInspectionCursor,
  type SceneInspectionIntersection,
  type SceneInspectionPenetration,
} from './editDsl'
import { createPartWorldMatrix } from '../viewport/meshGeometry'
import { buildGroupLookup } from '../scene/sceneMath'
import {
  resolvePosedFrameSnapshot,
  type PosedFrameSnapshot,
  type PosedSurfaceEvidenceCache,
} from './posedSurfaceEvidence'
import { surfaceTrianglesFor } from '../editor/surfaceDistance'

/**
 * Explicit face cap for the intersections snapshot adapter. Intersections are
 * historically uncapped; the shared posed snapshot defaults to the 512-face
 * surface cap, so this adapter raises the cap far beyond any document size limit
 * while keeping the value in the snapshot cache key.
 */
export const MAX_INTERSECTION_FACES_PER_PART = 1_000_000

/** Absolute narrow-phase tolerance in world units. */
const TRIANGLE_EPS = 1e-7

/**
 * Triangle pairs at or below this product run the direct nested exact loop.
 * Above it, lazy conservative per-triangle bounds prune exact tests while
 * preserving source order, hit counts and the first witness point.
 */
const TRIANGLE_PAIR_PRUNE_THRESHOLD = 32

/** Float64 stride for one conservative triangle bounds record. */
const TRIANGLE_BOUNDS_STRIDE = 7

interface Aabb {
  min: Vec3
  max: Vec3
}

export interface WorldTriangle {
  a: THREE.Vector3
  b: THREE.Vector3
  c: THREE.Vector3
}

interface WorldPart {
  part: PartRecord
  matrix: THREE.Matrix4
  bounds: Aabb
  triangles: WorldTriangle[] | null
  triangleBounds: Float64Array | null
}

interface PairRow {
  first: number
  second: number
  penetration: SceneInspectionPenetration
}

function emptyBounds(): Aabb {
  return {
    min: { x: Infinity, y: Infinity, z: Infinity },
    max: { x: -Infinity, y: -Infinity, z: -Infinity },
  }
}

function expandBounds(bounds: Aabb, point: Vec3): void {
  bounds.min.x = Math.min(bounds.min.x, point.x)
  bounds.min.y = Math.min(bounds.min.y, point.y)
  bounds.min.z = Math.min(bounds.min.z, point.z)
  bounds.max.x = Math.max(bounds.max.x, point.x)
  bounds.max.y = Math.max(bounds.max.y, point.y)
  bounds.max.z = Math.max(bounds.max.z, point.z)
}

/**
 * Snapshot adapter: supported parts take their exact posed bounds and
 * world triangles from the shared posed-frame snapshot. Unsupported posed
 * samples (singular rest pose, empty/degenerate mesh) keep the historical
 * direct world-matrix path so accepted rest queries stay byte-identical.
 */
function worldPart(
  part: PartRecord,
  document: ProjectDocument,
  groupsById: ReadonlyMap<string, GroupRecord>,
  snapshot: PosedFrameSnapshot,
): WorldPart {
  const geom = snapshot.parts.get(part.id)
  if (
    geom?.diagnostic.supported === true
    && geom.node !== null
    && geom.diagnostic.bounds !== null
  ) {
    return {
      part,
      matrix: new THREE.Matrix4(),
      bounds: geom.diagnostic.bounds,
      triangles: surfaceTrianglesFor(geom.node),
      triangleBounds: null,
    }
  }
  const matrix = createPartWorldMatrix(part, document, undefined, groupsById)
  const bounds = emptyBounds()

  for (const vertex of part.mesh.vertices) {
    const point = new THREE.Vector3(
      vertex.position.x,
      vertex.position.y,
      vertex.position.z,
    ).applyMatrix4(matrix)
    expandBounds(bounds, { x: point.x, y: point.y, z: point.z })
  }

  return { part, matrix, bounds, triangles: null, triangleBounds: null }
}

function trianglesFor(node: WorldPart): WorldTriangle[] {
  if (node.triangles !== null) {
    return node.triangles
  }

  const positionsById = new Map(
    node.part.mesh.vertices.map(
      (vertex) => [vertex.id, vertex.position] as const,
    ),
  )
  const triangles: WorldTriangle[] = []

  for (const face of node.part.mesh.faces) {
    const corners: Vec3[] = []
    let complete = true
    for (const vertexId of face.vertexIds) {
      const position = positionsById.get(vertexId)
      if (position === undefined) {
        complete = false
        break
      }
      corners.push(position)
    }
    if (!complete || corners.length < 3) {
      continue
    }

    const normal = faceNormal(corners, 1e-12)
    if (normal === null) {
      continue
    }

    for (const indices of triangulateFace(corners, normal)) {
      const points = indices.map((index) => {
        const position = corners[index]
        return new THREE.Vector3(
          position.x,
          position.y,
          position.z,
        ).applyMatrix4(node.matrix)
      })
      triangles.push({ a: points[0], b: points[1], c: points[2] })
    }
  }

  node.triangles = triangles
  return triangles
}

/**
 * Lazy conservative bounds for every triangle of one part. The margin covers
 * the absolute narrow-phase tolerances, including the fact that the plane
 * distance test compares against an unnormalized triangle normal (so small
 * triangles have a larger world-space plane tolerance), parametric
 * barycentric/edge tolerance scaled by triangle edge length, and floating
 * point rounding at large world coordinates. It is built per query on the
 * ephemeral WorldPart and never retained across queries or generations.
 */
function triangleBoundsFor(
  node: WorldPart,
  stats?: IntersectionInspectionStats,
): Float64Array {
  if (node.triangleBounds !== null) {
    return node.triangleBounds
  }
  const triangles = trianglesFor(node)
  const bounds = new Float64Array(triangles.length * TRIANGLE_BOUNDS_STRIDE)
  for (let index = 0; index < triangles.length; index += 1) {
    const triangle = triangles[index]
    const { a, b, c } = triangle
    const offset = index * TRIANGLE_BOUNDS_STRIDE
    bounds[offset] = Math.min(a.x, b.x, c.x)
    bounds[offset + 1] = Math.min(a.y, b.y, c.y)
    bounds[offset + 2] = Math.min(a.z, b.z, c.z)
    bounds[offset + 3] = Math.max(a.x, b.x, c.x)
    bounds[offset + 4] = Math.max(a.y, b.y, c.y)
    bounds[offset + 5] = Math.max(a.z, b.z, c.z)

    const edgeAB = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z)
    const edgeBC = Math.hypot(c.x - b.x, c.y - b.y, c.z - b.z)
    const edgeCA = Math.hypot(a.x - c.x, a.y - c.y, a.z - c.z)
    const maxEdge = Math.max(edgeAB, edgeBC, edgeCA)
    const maxCoordinate = Math.max(
      Math.abs(a.x),
      Math.abs(a.y),
      Math.abs(a.z),
      Math.abs(b.x),
      Math.abs(b.y),
      Math.abs(b.z),
      Math.abs(c.x),
      Math.abs(c.y),
      Math.abs(c.z),
    )

    const e1x = b.x - a.x
    const e1y = b.y - a.y
    const e1z = b.z - a.z
    const e2x = c.x - a.x
    const e2y = c.y - a.y
    const e2z = c.z - a.z
    const nx = e1y * e2z - e1z * e2y
    const ny = e1z * e2x - e1x * e2z
    const nz = e1x * e2y - e1y * e2x
    const normalLength = Math.hypot(nx, ny, nz)
    const planeTolerance =
      normalLength > 0
        ? (8 * TRIANGLE_EPS) / normalLength
        : Number.POSITIVE_INFINITY
    // The coplanar fallback can accept triangles whose unnormalized plane
    // distance is within TRIANGLE_EPS, which is planeTolerance in world
    // units; the factor covers dominant-axis projection and roundoff.
    const parameterTolerance = TRIANGLE_EPS * 8 * (maxEdge + 1)
    const roundingTolerance = 64 * Number.EPSILON * maxCoordinate
    bounds[offset + 6] =
      planeTolerance + parameterTolerance + roundingTolerance
  }
  node.triangleBounds = bounds
  if (stats !== undefined) {
    stats.triangleBoundsBuilds = (stats.triangleBoundsBuilds ?? 0) + 1
    stats.triangleBoundsEntries =
      (stats.triangleBoundsEntries ?? 0) + triangles.length
  }
  return bounds
}

function triangleBoundsOverlap(
  first: Float64Array,
  firstOffset: number,
  second: Float64Array,
  secondOffset: number,
): boolean {
  const tolerance = first[firstOffset + 6] + second[secondOffset + 6]
  if (!(tolerance >= 0)) {
    // Infinity or an unexpected NaN margin stays conservative (never prune).
    return true
  }
  return (
    first[firstOffset] <= second[secondOffset + 3] + tolerance &&
    second[secondOffset] <= first[firstOffset + 3] + tolerance &&
    first[firstOffset + 1] <= second[secondOffset + 4] + tolerance &&
    second[secondOffset + 1] <= first[firstOffset + 4] + tolerance &&
    first[firstOffset + 2] <= second[secondOffset + 5] + tolerance &&
    second[secondOffset + 2] <= first[firstOffset + 5] + tolerance
  )
}

export function boundsOverlap(a: Aabb, b: Aabb): boolean {
  return (
    a.max.x >= b.min.x - TRIANGLE_EPS &&
    b.max.x >= a.min.x - TRIANGLE_EPS &&
    a.max.y >= b.min.y - TRIANGLE_EPS &&
    b.max.y >= a.min.y - TRIANGLE_EPS &&
    a.max.z >= b.min.z - TRIANGLE_EPS &&
    b.max.z >= a.min.z - TRIANGLE_EPS
  )
}

/** Least-penetration AABB axis/depth candidate for two overlapping bounds. */
export function penetration(a: Aabb, b: Aabb): SceneInspectionPenetration {
  const depth = {
    x: Math.max(
      0,
      Math.min(a.max.x, b.max.x) - Math.max(a.min.x, b.min.x),
    ),
    y: Math.max(
      0,
      Math.min(a.max.y, b.max.y) - Math.max(a.min.y, b.min.y),
    ),
    z: Math.max(
      0,
      Math.min(a.max.z, b.max.z) - Math.max(a.min.z, b.min.z),
    ),
  }

  if (depth.x <= depth.y && depth.x <= depth.z) {
    return { axis: 'x', depth: depth.x }
  }
  if (depth.y <= depth.z) {
    return { axis: 'y', depth: depth.y }
  }
  return { axis: 'z', depth: depth.z }
}

function triangleNormal(triangle: WorldTriangle): THREE.Vector3 {
  return new THREE.Vector3()
    .subVectors(triangle.b, triangle.a)
    .cross(new THREE.Vector3().subVectors(triangle.c, triangle.a))
}

function pointOnPlane(
  point: THREE.Vector3,
  planePoint: THREE.Vector3,
  normal: THREE.Vector3,
): number {
  return new THREE.Vector3()
    .subVectors(point, planePoint)
    .dot(normal)
}

/**
 * Möller-Trumbore segment/triangle test with inclusive edge and endpoint
 * tolerance. Returns the first point on the segment inside the triangle.
 */
function segmentTrianglePoint(
  start: THREE.Vector3,
  end: THREE.Vector3,
  triangle: WorldTriangle,
): THREE.Vector3 | null {
  const direction = new THREE.Vector3().subVectors(end, start)
  const edge1 = new THREE.Vector3().subVectors(triangle.b, triangle.a)
  const edge2 = new THREE.Vector3().subVectors(triangle.c, triangle.a)
  const h = new THREE.Vector3().crossVectors(direction, edge2)
  const determinant = edge1.dot(h)

  if (Math.abs(determinant) <= TRIANGLE_EPS) {
    return null
  }

  const inverse = 1 / determinant
  const offset = new THREE.Vector3().subVectors(start, triangle.a)
  const u = offset.dot(h) * inverse
  if (u < -TRIANGLE_EPS || u > 1 + TRIANGLE_EPS) {
    return null
  }

  const q = new THREE.Vector3().crossVectors(offset, edge1)
  const v = direction.dot(q) * inverse
  if (v < -TRIANGLE_EPS || u + v > 1 + TRIANGLE_EPS) {
    return null
  }

  const t = edge2.dot(q) * inverse
  if (t < -TRIANGLE_EPS || t > 1 + TRIANGLE_EPS) {
    return null
  }

  return new THREE.Vector3()
    .copy(direction)
    .multiplyScalar(THREE.MathUtils.clamp(t, 0, 1))
    .add(start)
}

function pointInTriangle(
  point: THREE.Vector3,
  triangle: WorldTriangle,
): boolean {
  const v0 = new THREE.Vector3().subVectors(triangle.c, triangle.a)
  const v1 = new THREE.Vector3().subVectors(triangle.b, triangle.a)
  const v2 = new THREE.Vector3().subVectors(point, triangle.a)

  const dot00 = v0.dot(v0)
  const dot01 = v0.dot(v1)
  const dot02 = v0.dot(v2)
  const dot11 = v1.dot(v1)
  const dot12 = v1.dot(v2)
  const denominator = dot00 * dot11 - dot01 * dot01
  if (Math.abs(denominator) <= TRIANGLE_EPS) {
    return false
  }

  const inverse = 1 / denominator
  const u = (dot11 * dot02 - dot01 * dot12) * inverse
  const v = (dot00 * dot12 - dot01 * dot02) * inverse
  return u >= -TRIANGLE_EPS && v >= -TRIANGLE_EPS && u + v <= 1 + TRIANGLE_EPS
}

function projectedAxis(normal: THREE.Vector3): 'x' | 'y' | 'z' {
  const ax = Math.abs(normal.x)
  const ay = Math.abs(normal.y)
  const az = Math.abs(normal.z)
  if (ax >= ay && ax >= az) {
    return 'x'
  }
  return ay >= az ? 'y' : 'z'
}

function project2d(point: THREE.Vector3, axis: 'x' | 'y' | 'z'): [number, number] {
  if (axis === 'x') {
    return [point.y, point.z]
  }
  if (axis === 'y') {
    return [point.x, point.z]
  }
  return [point.x, point.y]
}

/** Segment intersection parameters in 2D, or null when disjoint. */
function segmentIntersection2d(
  a0: [number, number],
  a1: [number, number],
  b0: [number, number],
  b1: [number, number],
): { t: number; u: number } | null {
  const r = [a1[0] - a0[0], a1[1] - a0[1]]
  const s = [b1[0] - b0[0], b1[1] - b0[1]]
  const denominator = r[0] * s[1] - r[1] * s[0]
  const qp = [b0[0] - a0[0], b0[1] - a0[1]]

  if (Math.abs(denominator) <= TRIANGLE_EPS) {
    const cross = qp[0] * r[1] - qp[1] * r[0]
    if (Math.abs(cross) > TRIANGLE_EPS) {
      return null
    }
    const lengthSquared = r[0] * r[0] + r[1] * r[1]
    if (lengthSquared <= TRIANGLE_EPS) {
      return null
    }
    const t0 = (qp[0] * r[0] + qp[1] * r[1]) / lengthSquared
    const t1 =
      ((b1[0] - a0[0]) * r[0] + (b1[1] - a0[1]) * r[1]) / lengthSquared
    const low = Math.max(0, Math.min(t0, t1))
    const high = Math.min(1, Math.max(t0, t1))
    if (low > high + TRIANGLE_EPS) {
      return null
    }
    const t = THREE.MathUtils.clamp((low + high) / 2, 0, 1)
    return { t, u: 0 }
  }

  const t = (qp[0] * s[1] - qp[1] * s[0]) / denominator
  const u = (qp[0] * r[1] - qp[1] * r[0]) / denominator
  if (
    t < -TRIANGLE_EPS ||
    t > 1 + TRIANGLE_EPS ||
    u < -TRIANGLE_EPS ||
    u > 1 + TRIANGLE_EPS
  ) {
    return null
  }
  return { t, u }
}

/**
 * Coplanar fallback. Both triangles lie on one plane; a contained vertex or
 * crossing edge overlap is reported in the dominant projection plane.
 */
function coplanarIntersectionPoint(
  first: WorldTriangle,
  second: WorldTriangle,
  normal: THREE.Vector3,
): THREE.Vector3 | null {
  if (pointInTriangle(first.a, second)) {
    return first.a.clone()
  }
  if (pointInTriangle(first.b, second)) {
    return first.b.clone()
  }
  if (pointInTriangle(first.c, second)) {
    return first.c.clone()
  }
  if (pointInTriangle(second.a, first)) {
    return second.a.clone()
  }
  if (pointInTriangle(second.b, first)) {
    return second.b.clone()
  }
  if (pointInTriangle(second.c, first)) {
    return second.c.clone()
  }

  const axis = projectedAxis(normal)
  const firstPoints: [THREE.Vector3, THREE.Vector3, THREE.Vector3] = [
    first.a,
    first.b,
    first.c,
  ]
  const secondPoints: [THREE.Vector3, THREE.Vector3, THREE.Vector3] = [
    second.a,
    second.b,
    second.c,
  ]

  for (let firstEdge = 0; firstEdge < 3; firstEdge += 1) {
    const a0 = project2d(firstPoints[firstEdge], axis)
    const a1 = project2d(firstPoints[(firstEdge + 1) % 3], axis)
    for (let secondEdge = 0; secondEdge < 3; secondEdge += 1) {
      const b0 = project2d(secondPoints[secondEdge], axis)
      const b1 = project2d(secondPoints[(secondEdge + 1) % 3], axis)
      const hit = segmentIntersection2d(a0, a1, b0, b1)
      if (hit !== null) {
        return new THREE.Vector3()
          .copy(firstPoints[(firstEdge + 1) % 3])
          .sub(firstPoints[firstEdge])
          .multiplyScalar(hit.t)
          .add(firstPoints[firstEdge])
      }
    }
  }

  return null
}

/** First world point shared by two triangles, or null when disjoint. */
export function triangleIntersectionPoint(
  first: WorldTriangle,
  second: WorldTriangle,
): THREE.Vector3 | null {
  const firstNormal = triangleNormal(first)
  const secondNormal = triangleNormal(second)
  if (
    firstNormal.lengthSq() <= TRIANGLE_EPS * TRIANGLE_EPS ||
    secondNormal.lengthSq() <= TRIANGLE_EPS * TRIANGLE_EPS
  ) {
    return null
  }

  const secondDistances = [second.a, second.b, second.c].map((point) =>
    pointOnPlane(point, first.a, firstNormal),
  )
  const firstDistances = [first.a, first.b, first.c].map((point) =>
    pointOnPlane(point, second.a, secondNormal),
  )
  const secondSameSide =
    secondDistances.every((distance) => distance > TRIANGLE_EPS) ||
    secondDistances.every((distance) => distance < -TRIANGLE_EPS)
  const firstSameSide =
    firstDistances.every((distance) => distance > TRIANGLE_EPS) ||
    firstDistances.every((distance) => distance < -TRIANGLE_EPS)
  if (secondSameSide || firstSameSide) {
    return null
  }

  const firstEdges: Array<[THREE.Vector3, THREE.Vector3]> = [
    [first.a, first.b],
    [first.b, first.c],
    [first.c, first.a],
  ]
  const secondEdges: Array<[THREE.Vector3, THREE.Vector3]> = [
    [second.a, second.b],
    [second.b, second.c],
    [second.c, second.a],
  ]

  for (const [start, end] of firstEdges) {
    const point = segmentTrianglePoint(start, end, second)
    if (point !== null) {
      return point
    }
  }
  for (const [start, end] of secondEdges) {
    const point = segmentTrianglePoint(start, end, first)
    if (point !== null) {
      return point
    }
  }

  const parallel =
    firstNormal.clone().cross(secondNormal).lengthSq() <=
    TRIANGLE_EPS * TRIANGLE_EPS
  const coplanar =
    Math.abs(secondDistances[0]) <= TRIANGLE_EPS &&
    Math.abs(secondDistances[1]) <= TRIANGLE_EPS &&
    Math.abs(secondDistances[2]) <= TRIANGLE_EPS
  if (parallel && coplanar) {
    return coplanarIntersectionPoint(first, second, firstNormal)
  }

  return null
}

function intersectPair(
  first: WorldPart,
  second: WorldPart,
  penetrationCandidate: SceneInspectionPenetration,
  stats?: IntersectionInspectionStats,
): SceneInspectionIntersection {
  const firstTriangles = trianglesFor(first)
  const secondTriangles = trianglesFor(second)
  let count = 0
  let point: Vec3 | null = null
  let triangleTests = 0
  let boundsChecks = 0
  let boundsRejections = 0

  if (
    firstTriangles.length * secondTriangles.length <=
    TRIANGLE_PAIR_PRUNE_THRESHOLD
  ) {
    for (const firstTriangle of firstTriangles) {
      for (const secondTriangle of secondTriangles) {
        triangleTests += 1
        const hit = triangleIntersectionPoint(firstTriangle, secondTriangle)
        if (hit === null) {
          continue
        }
        count += 1
        if (point === null) {
          point = { x: hit.x, y: hit.y, z: hit.z }
        }
      }
    }
  } else {
    const firstBounds = triangleBoundsFor(first, stats)
    const secondBounds = triangleBoundsFor(second, stats)
    for (let firstIndex = 0; firstIndex < firstTriangles.length; firstIndex += 1) {
      const firstOffset = firstIndex * TRIANGLE_BOUNDS_STRIDE
      for (
        let secondIndex = 0;
        secondIndex < secondTriangles.length;
        secondIndex += 1
      ) {
        boundsChecks += 1
        if (
          !triangleBoundsOverlap(
            firstBounds,
            firstOffset,
            secondBounds,
            secondIndex * TRIANGLE_BOUNDS_STRIDE,
          )
        ) {
          boundsRejections += 1
          continue
        }
        triangleTests += 1
        const hit = triangleIntersectionPoint(
          firstTriangles[firstIndex],
          secondTriangles[secondIndex],
        )
        if (hit === null) {
          continue
        }
        count += 1
        if (point === null) {
          point = { x: hit.x, y: hit.y, z: hit.z }
        }
      }
    }
  }

  if (stats !== undefined) {
    stats.triangleTests = (stats.triangleTests ?? 0) + triangleTests
    stats.triangleBoundsChecks =
      (stats.triangleBoundsChecks ?? 0) + boundsChecks
    stats.triangleBoundsRejections =
      (stats.triangleBoundsRejections ?? 0) + boundsRejections
  }

  return {
    pairId: `${first.part.id}::${second.part.id}`,
    partIds: [first.part.id, second.part.id],
    status: count > 0 ? 'intersecting' : 'aabb-only',
    aabbOverlap: true,
    triangleIntersections: count,
    point,
    penetration: penetrationCandidate,
  }
}

function requireCursorRevision(
  cursor: SceneInspectionCursor | undefined,
  revision: number,
): void {
  if (cursor !== undefined && cursor.revision !== revision) {
    throw new InspectionError(
      'stale-revision',
      'inspection cursor belongs to another revision',
    )
  }
}

/**
 * Optional diagnostic counters for {@link inspectIntersections}. Pass a
 * zero-initialized object to accumulate work counts for one query; omitted
 * in production calls. `pairTests` counts candidate pairs actually
 * bounds-tested after scope pruning, `skippedPairs` counts qualifying
 * pairs before the requested page that were counted without retaining
 * them or computing penetration, and `peakRetainedRows` is the largest
 * number of page rows held at once (at most one page). Narrow-phase
 * counters only cover returned page rows: `triangleTests` counts exact
 * triangle/triangle tests, `triangleBoundsChecks` counts conservative
 * triangle-pair bounds checks, `triangleBoundsRejections` counts exact
 * tests pruned by those bounds, and `triangleBoundsBuilds` /
 * `triangleBoundsEntries` count lazy per-part bounds arrays and their
 * total triangles built during this query. Bounds are never retained
 * across queries or project generations.
 */
export interface IntersectionInspectionStats {
  pairTests: number
  qualifyingPairs: number
  skippedPairs: number
  penetrationComputations: number
  peakRetainedRows: number
  triangleTests: number
  triangleBoundsChecks: number
  triangleBoundsRejections: number
  triangleBoundsBuilds: number
  triangleBoundsEntries: number
}

/**
 * Run one intersections query against a committed document. Unknown scoped
 * part ids fail as `unknown-node`; group ids are not valid intersection nodes.
 */
export function inspectIntersections(
  document: ProjectDocument,
  revision: number,
  query: IntersectionsInspectionQuery,
  stats?: IntersectionInspectionStats,
  options?: { cache?: PosedSurfaceEvidenceCache | null },
): IntersectionsInspectionResult {
  requireCursorRevision(query.cursor, revision)

  const parts = document.parts
  const indexById = new Map(parts.map((part, index) => [part.id, index] as const))
  const selected = new Set<number>()

  if (query.nodeIds !== undefined) {
    for (const nodeId of query.nodeIds) {
      const index = indexById.get(nodeId)
      if (index === undefined) {
        throw new InspectionError('unknown-node', 'unknown part')
      }
      selected.add(index)
    }
  }

  const scopeAll = query.nodeIds === undefined
  // One parent lookup per query (F06), shared with the posed snapshot and
  // with the legacy fallback path for unsupported posed parts.
  const groupsById = buildGroupLookup(document)
  const snapshot = resolvePosedFrameSnapshot(
    document,
    { kind: 'rest', revision, clipId: null, frame: null },
    parts.map((part) => part.id).sort(),
    {
      maxFacesPerPart: MAX_INTERSECTION_FACES_PER_PART,
      cache: options?.cache,
      groupsById,
    },
  )
  const worlds = parts.map((part) =>
    worldPart(part, document, groupsById, snapshot),
  )
  const offset = query.cursor?.offset ?? 0
  const sortedSelected = scopeAll
    ? []
    : [...selected].sort((a, b) => a - b)
  const rows: PairRow[] = []
  let qualifyingPairs = 0
  let hasMore = false

  // Test one scoped candidate pair in first/second-index order. Returns
  // true when enumeration must stop: the page is filled and one extra
  // qualifying pair has confirmed a next page exists.
  const visitPair = (firstIndex: number, secondIndex: number): boolean => {
    if (stats !== undefined) {
      stats.pairTests += 1
    }
    const first = worlds[firstIndex]
    const second = worlds[secondIndex]
    if (!boundsOverlap(first.bounds, second.bounds)) {
      return false
    }
    qualifyingPairs += 1
    if (stats !== undefined) {
      stats.qualifyingPairs += 1
    }
    if (qualifyingPairs <= offset) {
      if (stats !== undefined) {
        stats.skippedPairs += 1
      }
      return false
    }
    if (qualifyingPairs > offset + MAX_INSPECTION_PAGE_ROWS) {
      hasMore = true
      return true
    }
    rows.push({
      first: firstIndex,
      second: secondIndex,
      penetration: penetration(first.bounds, second.bounds),
    })
    if (stats !== undefined) {
      stats.penetrationComputations += 1
      if (rows.length > stats.peakRetainedRows) {
        stats.peakRetainedRows = rows.length
      }
    }
    return false
  }

  let selectedPointer = 0
  for (let firstIndex = 0; firstIndex < worlds.length; firstIndex += 1) {
    let stop = false
    if (scopeAll || selected.has(firstIndex)) {
      for (
        let secondIndex = firstIndex + 1;
        secondIndex < worlds.length;
        secondIndex += 1
      ) {
        if (visitPair(firstIndex, secondIndex)) {
          stop = true
          break
        }
      }
    } else {
      while (
        selectedPointer < sortedSelected.length &&
        sortedSelected[selectedPointer] <= firstIndex
      ) {
        selectedPointer += 1
      }
      for (
        let selectedIndex = selectedPointer;
        selectedIndex < sortedSelected.length;
        selectedIndex += 1
      ) {
        if (visitPair(firstIndex, sortedSelected[selectedIndex])) {
          stop = true
          break
        }
      }
    }
    if (stop) {
      break
    }
  }

  // Exhausted enumeration knows the exact total, so the historical
  // offset validity rule applies unchanged. An early stop found the
  // extra qualifying pair, which proves the offset is in range.
  if (!hasMore && query.cursor !== undefined && offset >= qualifyingPairs) {
    throw new InspectionError(
      'invalid-arguments',
      'cursor offset is outside the current result set',
    )
  }

  const items = rows.map((row) =>
    intersectPair(
      worlds[row.first],
      worlds[row.second],
      row.penetration,
      stats,
    ),
  )
  const nextOffset = offset + items.length

  return {
    kind: 'intersections',
    revision,
    items,
    nextCursor: hasMore ? { revision, offset: nextOffset } : null,
  }
}
