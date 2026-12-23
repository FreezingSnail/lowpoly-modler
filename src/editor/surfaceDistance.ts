/**
 * Reusable bounded exact surface-distance kernel (4m0.3).
 *
 * Extracted from the contact-graph diagnostic and shared with sampled motion
 * clearance pairs. Each node caches lazily triangulated world-space geometry
 * and conservative per-triangle bounds for one pose/query; triangle-pair
 * checks consume a caller-owned work budget so a request can bound all frames
 * and pairs together. AABB bounds only prune conservative lower bounds; they
 * never stand in for an exact surface measurement.
 */

import * as THREE from 'three'

import type { Mesh, Vec3 } from './document'
import { faceNormal, triangulateFace } from './faceGeometry'
import { triangleIntersectionPoint, type WorldTriangle } from '../scripting/sceneIntersections'

/** Absolute geometric epsilon for the narrow phase, in world units. */
export const SURFACE_DISTANCE_EPS = 1e-7

/** Float64 stride for one conservative triangle bounds record. */
const TRIANGLE_BOUNDS_STRIDE = 6

export interface SurfaceBounds {
  min: Vec3
  max: Vec3
}

export interface SurfaceGeometryNode {
  mesh: Mesh
  matrix: THREE.Matrix4
  bounds: SurfaceBounds
  triangles: WorldTriangle[] | null
  triangleBounds: Float64Array | null
  localTriangleCache?: SurfaceLocalTriangleCache | null
}

/** Coordinates per cached local triangle (a.x,a.y,a.z,b.x,…,c.z), face order. */
export const SURFACE_LOCAL_TRIANGLE_STRIDE = 9

/**
 * Per-job lazy cache of local triangles keyed by mesh identity. Created for
 * exactly one automatic motion review and discarded with it: meshes are never
 * shared across jobs, so edits between reviews cannot serve stale geometry.
 * World triangles, bounds and budgets stay frame-local on each node.
 * Flat Float64 storage avoids per-triangle tuple allocation on cache misses
 * (decisive for cheap quads whose triangulation saving is small).
 */
export interface SurfaceLocalTriangleCache {
  trianglesFor(mesh: Mesh): Float64Array
  /** Meshes actually triangulated so far (cache misses); lookups stay lazy. */
  readonly triangulatedMeshCount: number
}

export function createSurfaceLocalTriangleCache(): SurfaceLocalTriangleCache {
  const byMesh = new Map<Mesh, Float64Array>()
  let triangulatedMeshCount = 0
  return {
    get triangulatedMeshCount() { return triangulatedMeshCount },
    trianglesFor(mesh: Mesh): Float64Array {
      const hit = byMesh.get(mesh)
      if (hit !== undefined) return hit
      const built = buildSurfaceLocalTriangles(mesh)
      byMesh.set(mesh, built)
      triangulatedMeshCount += 1
      return built
    },
  }
}

/** Triangulate one mesh in local space, preserving face/triangle order. */
export function buildSurfaceLocalTriangles(mesh: Mesh): Float64Array {
  const positionsById = new Map(
    mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const values: number[] = []
  for (const face of mesh.faces) {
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
      for (let k = 0; k < 3; k += 1) {
        const p = corners[indices[k]]
        values.push(p.x, p.y, p.z)
      }
    }
  }
  return Float64Array.from(values)
}

export interface SurfaceCheckBudget {
  remaining: number
}

export interface SurfacePairOptions {
  /**
   * Optional initial best squared distance. Triangle pairs whose conservative
   * lower bound is not below this value are pruned; the search returns
   * `improved` only when it found an exact distance below this seed. `Infinity`
   * (default) measures the exact minimum.
   */
  initialBestSq?: number
  /**
   * Whether to test exact triangle intersections. Defaults true. When false,
   * a hit at the zero-distance seed is not re-tested, but the search still
   * detects distance improvements (closest point distance zero included).
   */
  detectIntersection?: boolean
}

export interface SurfacePairMeasurement {
  /** Best squared distance found (or the initial seed when not improved). */
  distanceSq: number
  /** Midpoint of the closest pair, or the first hit point for a hit. */
  point: THREE.Vector3 | null
  /** First exact triangle/triangle intersection point, when detected. */
  intersectionPoint: THREE.Vector3 | null
  /** False when the shared budget ran out before the search completed. */
  complete: boolean
  /** True when the search found a distance below `initialBestSq`. */
  improved: boolean
}

export function emptySurfaceBounds(): SurfaceBounds {
  return {
    min: { x: Infinity, y: Infinity, z: Infinity },
    max: { x: -Infinity, y: -Infinity, z: -Infinity },
  }
}

export function expandSurfaceBounds(bounds: SurfaceBounds, point: Vec3): void {
  bounds.min.x = Math.min(bounds.min.x, point.x)
  bounds.min.y = Math.min(bounds.min.y, point.y)
  bounds.min.z = Math.min(bounds.min.z, point.z)
  bounds.max.x = Math.max(bounds.max.x, point.x)
  bounds.max.y = Math.max(bounds.max.y, point.y)
  bounds.max.z = Math.max(bounds.max.z, point.z)
}

/** Exact world AABB of all transformed mesh vertices. */
export function surfaceBoundsForMesh(
  mesh: Mesh,
  matrix: THREE.Matrix4,
): SurfaceBounds {
  const bounds = emptySurfaceBounds()
  for (const vertex of mesh.vertices) {
    const point = new THREE.Vector3(
      vertex.position.x,
      vertex.position.y,
      vertex.position.z,
    ).applyMatrix4(matrix)
    expandSurfaceBounds(bounds, { x: point.x, y: point.y, z: point.z })
  }
  return bounds
}

/** Build a lazy surface cache node for one mesh at one transform. */
export function createSurfaceGeometryNode(
  mesh: Mesh,
  matrix: THREE.Matrix4,
  localTriangleCache?: SurfaceLocalTriangleCache | null,
): SurfaceGeometryNode {
  return {
    mesh,
    matrix,
    bounds: surfaceBoundsForMesh(mesh, matrix),
    triangles: null,
    triangleBounds: null,
    localTriangleCache: localTriangleCache ?? null,
  }
}

export function surfaceTrianglesFor(node: SurfaceGeometryNode): WorldTriangle[] {
  if (node.triangles !== null) {
    return node.triangles
  }
  const local = node.localTriangleCache
    ? node.localTriangleCache.trianglesFor(node.mesh)
    : buildSurfaceLocalTriangles(node.mesh)
  const matrix = node.matrix
  const triangles: WorldTriangle[] = []
  for (let o = 0; o < local.length; o += SURFACE_LOCAL_TRIANGLE_STRIDE) {
    triangles.push({
      a: new THREE.Vector3(local[o], local[o + 1], local[o + 2]).applyMatrix4(matrix),
      b: new THREE.Vector3(local[o + 3], local[o + 4], local[o + 5]).applyMatrix4(matrix),
      c: new THREE.Vector3(local[o + 6], local[o + 7], local[o + 8]).applyMatrix4(matrix),
    })
  }
  node.triangles = triangles
  return triangles
}

function surfaceTriangleBoundsFor(node: SurfaceGeometryNode): Float64Array {
  if (node.triangleBounds !== null) {
    return node.triangleBounds
  }
  const triangles = surfaceTrianglesFor(node)
  const bounds = new Float64Array(triangles.length * TRIANGLE_BOUNDS_STRIDE)
  for (let index = 0; index < triangles.length; index += 1) {
    const { a, b, c } = triangles[index]
    const offset = index * TRIANGLE_BOUNDS_STRIDE
    bounds[offset] = Math.min(a.x, b.x, c.x)
    bounds[offset + 1] = Math.min(a.y, b.y, c.y)
    bounds[offset + 2] = Math.min(a.z, b.z, c.z)
    bounds[offset + 3] = Math.max(a.x, b.x, c.x)
    bounds[offset + 4] = Math.max(a.y, b.y, c.y)
    bounds[offset + 5] = Math.max(a.z, b.z, c.z)
  }
  node.triangleBounds = bounds
  return bounds
}

function triangleBoundsDistanceSq(
  first: Float64Array,
  firstOffset: number,
  second: Float64Array,
  secondOffset: number,
): number {
  const dx = Math.max(
    0,
    first[firstOffset] - second[secondOffset + 3],
    second[secondOffset] - first[firstOffset + 3],
  )
  const dy = Math.max(
    0,
    first[firstOffset + 1] - second[secondOffset + 4],
    second[secondOffset + 1] - first[firstOffset + 4],
  )
  const dz = Math.max(
    0,
    first[firstOffset + 2] - second[secondOffset + 5],
    second[secondOffset + 2] - first[firstOffset + 5],
  )
  return dx * dx + dy * dy + dz * dz
}

export function surfaceAabbDistanceSq(
  first: SurfaceBounds,
  second: SurfaceBounds,
): number {
  const dx = Math.max(
    0,
    first.min.x - second.max.x,
    second.min.x - first.max.x,
  )
  const dy = Math.max(
    0,
    first.min.y - second.max.y,
    second.min.y - first.max.y,
  )
  const dz = Math.max(
    0,
    first.min.z - second.max.z,
    second.min.z - first.max.z,
  )
  return dx * dx + dy * dy + dz * dz
}

export function surfaceAabbsOverlap(
  first: SurfaceBounds,
  second: SurfaceBounds,
  eps = SURFACE_DISTANCE_EPS,
): boolean {
  return (
    first.max.x >= second.min.x - eps
    && second.max.x >= first.min.x - eps
    && first.max.y >= second.min.y - eps
    && second.max.y >= first.min.y - eps
    && first.max.z >= second.min.z - eps
    && second.max.z >= first.min.z - eps
  )
}

interface DistancePair {
  distanceSq: number
  first: THREE.Vector3
  second: THREE.Vector3
}

/** Closest point on a triangle to `point` (Real-Time Collision Detection). */
function closestPointOnTriangle(
  point: THREE.Vector3,
  a: THREE.Vector3,
  b: THREE.Vector3,
  c: THREE.Vector3,
): THREE.Vector3 {
  const ab = new THREE.Vector3().subVectors(b, a)
  const ac = new THREE.Vector3().subVectors(c, a)
  const ap = new THREE.Vector3().subVectors(point, a)
  const d1 = ab.dot(ap)
  const d2 = ac.dot(ap)
  if (d1 <= 0 && d2 <= 0) {
    return a.clone()
  }

  const bp = new THREE.Vector3().subVectors(point, b)
  const d3 = ab.dot(bp)
  const d4 = ac.dot(bp)
  if (d3 >= 0 && d4 <= d3) {
    return b.clone()
  }

  const vc = d1 * d4 - d3 * d2
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3)
    return a.clone().addScaledVector(ab, v)
  }

  const cp = new THREE.Vector3().subVectors(point, c)
  const d5 = ab.dot(cp)
  const d6 = ac.dot(cp)
  if (d6 >= 0 && d5 <= d6) {
    return c.clone()
  }

  const vb = d5 * d2 - d1 * d6
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6)
    return a.clone().addScaledVector(ac, w)
  }

  const va = d3 * d6 - d5 * d4
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6))
    return b.clone().addScaledVector(new THREE.Vector3().subVectors(c, b), w)
  }

  const denominator = 1 / (va + vb + vc)
  const v = vb * denominator
  const w = vc * denominator
  return a.clone().addScaledVector(ab, v).addScaledVector(ac, w)
}

/** Closest points between two segments (degenerate segments included). */
function closestPointsBetweenSegments(
  p1: THREE.Vector3,
  q1: THREE.Vector3,
  p2: THREE.Vector3,
  q2: THREE.Vector3,
): DistancePair {
  const d1 = new THREE.Vector3().subVectors(q1, p1)
  const d2 = new THREE.Vector3().subVectors(q2, p2)
  const r = new THREE.Vector3().subVectors(p1, p2)
  const a = d1.dot(d1)
  const e = d2.dot(d2)
  const f = d2.dot(r)

  let s: number
  let t: number
  if (a <= SURFACE_DISTANCE_EPS && e <= SURFACE_DISTANCE_EPS) {
    s = 0
    t = 0
  } else if (a <= SURFACE_DISTANCE_EPS) {
    s = 0
    t = THREE.MathUtils.clamp(f / e, 0, 1)
  } else {
    const c = d1.dot(r)
    if (e <= SURFACE_DISTANCE_EPS) {
      t = 0
      s = THREE.MathUtils.clamp(-c / a, 0, 1)
    } else {
      const b = d1.dot(d2)
      const denominator = a * e - b * b
      s = denominator !== 0
        ? THREE.MathUtils.clamp((b * f - c * e) / denominator, 0, 1)
        : 0
      t = (b * s + f) / e
      if (t < 0) {
        t = 0
        s = THREE.MathUtils.clamp(-c / a, 0, 1)
      } else if (t > 1) {
        t = 1
        s = THREE.MathUtils.clamp((b - c) / a, 0, 1)
      }
    }
  }

  const first = p1.clone().addScaledVector(d1, s)
  const second = p2.clone().addScaledVector(d2, t)
  return {
    distanceSq: first.distanceToSquared(second),
    first,
    second,
  }
}

function pointTrianglePair(
  point: THREE.Vector3,
  triangle: WorldTriangle,
): DistancePair {
  const closest = closestPointOnTriangle(
    point,
    triangle.a,
    triangle.b,
    triangle.c,
  )
  return {
    distanceSq: point.distanceToSquared(closest),
    first: point,
    second: closest,
  }
}

function triangleEdges(
  triangle: WorldTriangle,
): Array<[THREE.Vector3, THREE.Vector3]> {
  return [
    [triangle.a, triangle.b],
    [triangle.b, triangle.c],
    [triangle.c, triangle.a],
  ]
}

/** Minimum distance between two disjoint triangles and its closest points. */
function closestTrianglePair(
  first: WorldTriangle,
  second: WorldTriangle,
): DistancePair {
  let best: DistancePair = {
    distanceSq: Infinity,
    first: first.a.clone(),
    second: second.a.clone(),
  }
  const consider = (candidate: DistancePair): void => {
    if (candidate.distanceSq < best.distanceSq) {
      best = candidate
    }
  }

  consider(pointTrianglePair(first.a, second))
  consider(pointTrianglePair(first.b, second))
  consider(pointTrianglePair(first.c, second))
  consider(pointTrianglePair(second.a, first))
  consider(pointTrianglePair(second.b, first))
  consider(pointTrianglePair(second.c, first))

  for (const [firstStart, firstEnd] of triangleEdges(first)) {
    for (const [secondStart, secondEnd] of triangleEdges(second)) {
      consider(
        closestPointsBetweenSegments(
          firstStart,
          firstEnd,
          secondStart,
          secondEnd,
        ),
      )
      if (best.distanceSq <= SURFACE_DISTANCE_EPS * SURFACE_DISTANCE_EPS) {
        return best
      }
    }
  }
  return best
}

/**
 * Measure one pair of cached surface nodes with a shared triangle-check
 * budget. Every triangle-pair iteration consumes one unit before pruning or
 * testing. Intersecting triangles return distance zero with the hit point.
 * With a finite `initialBestSq`, pruned pairs and equal-or-worse distances
 * leave `improved` false and `distanceSq` at the seed, so callers can safely
 * prune frames while preserving exact minimum and finding evidence.
 */
export function measureSurfacePair(
  first: SurfaceGeometryNode,
  second: SurfaceGeometryNode,
  budget: SurfaceCheckBudget,
  options: SurfacePairOptions = {},
): SurfacePairMeasurement {
  const initialBestSq = options.initialBestSq ?? Infinity
  const detectIntersection = options.detectIntersection ?? true
  let bestDistanceSq = initialBestSq
  let bestPoint: THREE.Vector3 | null = null
  let intersectionPoint: THREE.Vector3 | null = null
  let complete = true

  const firstTriangles = surfaceTrianglesFor(first)
  const secondTriangles = surfaceTrianglesFor(second)
  const firstBounds = surfaceTriangleBoundsFor(first)
  const secondBounds = surfaceTriangleBoundsFor(second)
  const epsilonSq = SURFACE_DISTANCE_EPS * SURFACE_DISTANCE_EPS

  outer: for (
    let firstIndex = 0;
    firstIndex < firstTriangles.length;
    firstIndex += 1
  ) {
    const firstOffset = firstIndex * TRIANGLE_BOUNDS_STRIDE
    for (
      let secondIndex = 0;
      secondIndex < secondTriangles.length;
      secondIndex += 1
    ) {
      if (budget.remaining <= 0) {
        complete = false
        break outer
      }
      budget.remaining -= 1
      const secondOffset = secondIndex * TRIANGLE_BOUNDS_STRIDE
      const boundsDistanceSq = triangleBoundsDistanceSq(
        firstBounds,
        firstOffset,
        secondBounds,
        secondOffset,
      )
      if (
        boundsDistanceSq > bestDistanceSq
        || (boundsDistanceSq === bestDistanceSq && bestDistanceSq > 0)
      ) {
        continue
      }
      if (bestDistanceSq <= 0) {
        // Distance cannot improve at a zero seed; still check for a surface
        // intersection when the frame's bounds overlap.
        if (
          detectIntersection
          && intersectionPoint === null
          && boundsDistanceSq === 0
        ) {
          const hit = triangleIntersectionPoint(
            firstTriangles[firstIndex],
            secondTriangles[secondIndex],
          )
          if (hit !== null) {
            intersectionPoint = hit
            if (bestPoint === null) {
              bestPoint = hit.clone()
            }
            break outer
          }
        }
        continue
      }
      if (detectIntersection) {
        const hit = triangleIntersectionPoint(
          firstTriangles[firstIndex],
          secondTriangles[secondIndex],
        )
        if (hit !== null) {
          intersectionPoint = hit
          return {
            distanceSq: 0,
            point: hit,
            intersectionPoint: hit,
            complete: true,
            improved: 0 < initialBestSq,
          }
        }
      }
      const closest = closestTrianglePair(
        firstTriangles[firstIndex],
        secondTriangles[secondIndex],
      )
      if (closest.distanceSq < bestDistanceSq) {
        bestDistanceSq = closest.distanceSq
        bestPoint = new THREE.Vector3()
          .addVectors(closest.first, closest.second)
          .multiplyScalar(0.5)
        if (bestDistanceSq <= epsilonSq) {
          break outer
        }
      }
    }
  }

  return {
    distanceSq: bestDistanceSq,
    point: bestPoint,
    intersectionPoint,
    complete,
    improved: bestDistanceSq < initialBestSq,
  }
}
