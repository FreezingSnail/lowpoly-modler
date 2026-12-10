/**
 * Prepare closed solid parts as Weld operands in one destination frame.
 *
 * The input document is treated as immutable. Each selected part is converted
 * into destination-local coordinates through its world matrix, triangulated
 * with the same editor convention as rendering (`faceNormal` +
 * `triangulateFace`), and validated as a single closed, consistently wound,
 * non-self-intersecting shell. Coincident vertex splits are welded by scaled
 * geometric tolerance; the weld is only emitted when the resulting topology
 * still validates. Consistently wound shells are normalized to positive
 * (outward) signed volume in destination space, which also covers reflected
 * transforms.
 *
 * Any invalid part produces a typed per-part failure and no operand result.
 * The successful result carries indexed double-precision positions plus a
 * per-triangle provenance table (source part, face, face-triangulation index,
 * local corner indices, source vertex ids, base colour, texture and
 * upper-left-image UVs) for the union kernel and paint transfer stages.
 */

import * as THREE from 'three'
import type {
  Face,
  NodeRecord,
  PartRecord,
  ProjectDocument,
  Rgba,
  Uv,
  Vec3,
} from './document'
import { faceNormal, triangulateFace } from './faceGeometry'
import { createNodeLocalMatrix } from '../viewport/meshGeometry'

export type WeldOperandFailureKind =
  | 'invalid-selection'
  | 'unknown-part'
  | 'singular-transform'
  | 'invalid-geometry'
  | 'open-shell'
  | 'non-manifold'
  | 'disconnected-shell'
  | 'self-intersecting'

export interface WeldOperandFailure {
  /** Invalid source part, or the offending id for selection failures. */
  partId: string | null
  kind: WeldOperandFailureKind
  message: string
  /** Source face involved, when the failure is local to one face. */
  faceId?: string
}

export interface WeldBounds {
  min: Vec3
  max: Vec3
}

/** Provenance for one emitted destination-frame triangle. */
export interface WeldSourceTriangle {
  partId: string
  faceId: string
  /** Zero-based index of this triangle inside its source face triangulation. */
  faceTriangleIndex: number
  /** Emitted corner positions parallel to these indices into `face.vertexIds`. */
  cornerIndices: readonly [number, number, number]
  /** Source mesh vertex id per emitted corner, parallel to `cornerIndices`. */
  sourceVertexIds: readonly [string, string, string]
  baseColor: Rgba
  textureId: string | null
  slot: number | null
  /** Upper-left image-space UVs per emitted corner, or null when untextured. */
  uvs: readonly [Uv, Uv, Uv] | null
}

export interface WeldOperand {
  partId: string
  isDestination: boolean
  /** Flat XYZ destination-frame positions of the welded topological vertices. */
  positions: Float64Array
  /** Flat vertex indices, three per triangle, parallel to `sourceTriangles`. */
  triangleIndices: Uint32Array
  /** Provenance slice for this operand's triangles, in emission order. */
  sourceTriangles: readonly WeldSourceTriangle[]
  /** Positive signed volume in destination space. */
  signedVolume: number
  bounds: WeldBounds
}

export type WeldPreparationResult =
  | {
      ok: true
      destinationId: string
      /** Scaled geometric tolerance derived from the combined bounds. */
      tolerance: number
      operands: readonly WeldOperand[]
      /** Provenance for every operand triangle, concatenated in operand order. */
      sourceTriangles: readonly WeldSourceTriangle[]
      bounds: WeldBounds
    }
  | { ok: false; failures: readonly WeldOperandFailure[] }

/** A matrix is singular when its determinant vanishes against its column norms. */
const SINGULAR_RELATIVE_EPSILON = 1e-9
/** Combined-bounds diagonal fraction used as the geometric tolerance. */
const TOLERANCE_SCALE = 1e-6
/** Mirrors the renderer epsilon for a zero-area face normal. */
const FACE_NORMAL_EPSILON = 1e-12

class PartFailure extends Error {
  readonly failure: WeldOperandFailure

  constructor(failure: WeldOperandFailure) {
    super(failure.message)
    this.failure = failure
  }
}

function fail(
  partId: string | null,
  kind: WeldOperandFailureKind,
  message: string,
  faceId?: string,
): never {
  throw new PartFailure({
    partId,
    kind,
    message,
    ...(faceId === undefined ? {} : { faceId }),
  })
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }
}

function lengthSquared(a: Vec3): number {
  return a.x * a.x + a.y * a.y + a.z * a.z
}

function isFiniteVec3(value: Vec3): boolean {
  return (
    Number.isFinite(value.x) &&
    Number.isFinite(value.y) &&
    Number.isFinite(value.z)
  )
}

function applyMatrix(matrix: THREE.Matrix4, point: Vec3): Vec3 {
  const transformed = new THREE.Vector3(point.x, point.y, point.z).applyMatrix4(
    matrix,
  )
  return { x: transformed.x, y: transformed.y, z: transformed.z }
}

function isSingularMatrix(matrix: THREE.Matrix4): boolean {
  const determinant = matrix.determinant()
  if (!Number.isFinite(determinant)) {
    return true
  }
  const e = matrix.elements
  const reference =
    Math.hypot(e[0], e[1], e[2]) *
    Math.hypot(e[4], e[5], e[6]) *
    Math.hypot(e[8], e[9], e[10])
  if (!(reference > 0)) {
    return true
  }
  return Math.abs(determinant) <= SINGULAR_RELATIVE_EPSILON * reference
}

/**
 * World matrix built from the node's own parent chain. Unlike the renderer
 * helper this stops with a typed failure on a missing group or a hierarchy
 * cycle instead of silently dropping ancestors.
 */
function resolveWorldMatrix(
  partId: string,
  node: NodeRecord,
  groupsById: ReadonlyMap<string, NodeRecord>,
): THREE.Matrix4 {
  const chain: NodeRecord[] = [node]
  const visited = new Set<string>([node.id])
  let parentId = node.parentGroupId

  while (parentId !== null) {
    if (visited.has(parentId)) {
      fail(
        partId,
        'invalid-geometry',
        `Part "${partId}" has a cyclic group hierarchy at "${parentId}"`,
      )
    }
    visited.add(parentId)
    const group = groupsById.get(parentId)
    if (group === undefined) {
      fail(
        partId,
        'invalid-geometry',
        `Part "${partId}" references unknown parent group "${parentId}"`,
      )
    }
    chain.push(group)
    parentId = group.parentGroupId
  }

  const matrix = new THREE.Matrix4()
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    matrix.multiply(createNodeLocalMatrix(chain[index]))
  }
  return matrix
}

interface RawTriangle {
  face: Face
  faceTriangleIndex: number
  cornerIndices: [number, number, number]
  sourceVertexIds: [string, string, string]
  destinationPositions: [Vec3, Vec3, Vec3]
}

function flipRawTriangle(triangle: RawTriangle): void {
  const swap = <T>(values: [T, T, T]): [T, T, T] =>
    [values[0], values[2], values[1]] as [T, T, T]
  triangle.cornerIndices = swap(triangle.cornerIndices)
  triangle.sourceVertexIds = swap(triangle.sourceVertexIds)
  triangle.destinationPositions = swap(triangle.destinationPositions)
}

interface ClusteredVertices {
  positions: Vec3[]
  /** Source vertex id -> canonical topological vertex index. */
  indexBySourceId: Map<string, number>
}

/**
 * Weld coincident positions with a spatial hash at the scaled tolerance.
 * The first vertex at a position wins, so destination vertices copied
 * verbatim keep their exact coordinates.
 */
function clusterVertices(
  entries: readonly { id: string; position: Vec3 }[],
  tolerance: number,
): ClusteredVertices {
  const positions: Vec3[] = []
  const indexBySourceId = new Map<string, number>()
  const cells = new Map<string, number[]>()
  const cellOf = (value: number): number => Math.floor(value / tolerance)
  const cellKey = (x: number, y: number, z: number): string =>
    `${x},${y},${z}`

  for (const entry of entries) {
    const { position } = entry
    const cx = cellOf(position.x)
    const cy = cellOf(position.y)
    const cz = cellOf(position.z)
    let bestIndex = -1
    let bestDistanceSq = tolerance * tolerance

    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          const candidates = cells.get(cellKey(cx + dx, cy + dy, cz + dz))
          if (candidates === undefined) continue
          for (const candidate of candidates) {
            const distanceSq = lengthSquared(
              sub(position, positions[candidate]),
            )
            if (distanceSq <= bestDistanceSq) {
              bestDistanceSq = distanceSq
              bestIndex = candidate
            }
          }
        }
      }
    }

    if (bestIndex === -1) {
      bestIndex = positions.length
      positions.push({ ...position })
      const key = cellKey(cx, cy, cz)
      const bucket = cells.get(key) ?? []
      bucket.push(bestIndex)
      cells.set(key, bucket)
    }
    indexBySourceId.set(entry.id, bestIndex)
  }

  return { positions, indexBySourceId }
}

type TrianglePoints = readonly [Vec3, Vec3, Vec3]

function unitNormal(points: TrianglePoints): Vec3 | null {
  const normal = cross(sub(points[1], points[0]), sub(points[2], points[0]))
  const length = Math.hypot(normal.x, normal.y, normal.z)
  if (!(length > 0) || !Number.isFinite(length)) {
    return null
  }
  return {
    x: normal.x / length,
    y: normal.y / length,
    z: normal.z / length,
  }
}

/** True when segment interior pierces the triangle interior (not a touch). */
function segmentPiercesTriangle(
  from: Vec3,
  to: Vec3,
  triangle: TrianglePoints,
  tolerance: number,
): boolean {
  const normal = unitNormal(triangle)
  if (normal === null) return false
  const origin = triangle[0]
  const fromDistance = dot(sub(from, origin), normal)
  const toDistance = dot(sub(to, origin), normal)
  if (Math.abs(fromDistance) <= tolerance || Math.abs(toDistance) <= tolerance) {
    return false
  }
  if ((fromDistance > 0) === (toDistance > 0)) {
    return false
  }

  const t = fromDistance / (fromDistance - toDistance)
  const point: Vec3 = {
    x: from.x + (to.x - from.x) * t,
    y: from.y + (to.y - from.y) * t,
    z: from.z + (to.z - from.z) * t,
  }

  const edge0 = sub(triangle[1], triangle[0])
  const edge1 = sub(triangle[2], triangle[0])
  const toPoint = sub(point, triangle[0])
  const d00 = dot(edge0, edge0)
  const d01 = dot(edge0, edge1)
  const d11 = dot(edge1, edge1)
  const d20 = dot(toPoint, edge0)
  const d21 = dot(toPoint, edge1)
  const denominator = d00 * d11 - d01 * d01
  if (Math.abs(denominator) <= 0) return false
  const v = (d11 * d20 - d01 * d21) / denominator
  const w = (d00 * d21 - d01 * d20) / denominator
  const u = 1 - v - w
  const interiorEpsilon = 1e-7
  return u > interiorEpsilon && v > interiorEpsilon && w > interiorEpsilon
}

interface Point2 {
  x: number
  y: number
}

function signedArea2D(points: readonly Point2[]): number {
  let area = 0
  for (let index = 0; index < points.length; index += 1) {
    const a = points[index]
    const b = points[(index + 1) % points.length]
    area += a.x * b.y - b.x * a.y
  }
  return area / 2
}

/** Clip a convex subject polygon by a convex clip polygon (Sutherland). */
function clipPolygon(
  subject: readonly Point2[],
  clip: readonly Point2[],
): Point2[] {
  const orientation = signedArea2D(clip) >= 0 ? 1 : -1
  const inside = (point: Point2, edgeStart: Point2, edgeEnd: Point2): boolean =>
    orientation *
      ((edgeEnd.x - edgeStart.x) * (point.y - edgeStart.y) -
        (edgeEnd.y - edgeStart.y) * (point.x - edgeStart.x)) >=
    -1e-12

  const intersection = (
    a: Point2,
    b: Point2,
    edgeStart: Point2,
    edgeEnd: Point2,
  ): Point2 => {
    const edgeX = edgeEnd.x - edgeStart.x
    const edgeY = edgeEnd.y - edgeStart.y
    const startX = b.x - a.x
    const startY = b.y - a.y
    const denominator = edgeX * startY - edgeY * startX
    if (Math.abs(denominator) <= Number.MIN_VALUE) return b
    const t =
      (edgeX * (edgeStart.y - a.y) - edgeY * (edgeStart.x - a.x)) /
      denominator
    return { x: a.x + startX * t, y: a.y + startY * t }
  }

  let output = [...subject]
  for (let edge = 0; edge < clip.length; edge += 1) {
    const edgeStart = clip[edge]
    const edgeEnd = clip[(edge + 1) % clip.length]
    const input = output
    output = []
    if (input.length === 0) break
    let previous = input[input.length - 1]
    let previousInside = inside(previous, edgeStart, edgeEnd)
    for (const current of input) {
      const currentInside = inside(current, edgeStart, edgeEnd)
      if (currentInside) {
        if (!previousInside) {
          output.push(intersection(previous, current, edgeStart, edgeEnd))
        }
        output.push(current)
      } else if (previousInside) {
        output.push(intersection(previous, current, edgeStart, edgeEnd))
      }
      previous = current
      previousInside = currentInside
    }
  }
  return output
}

/** True when two coplanar triangles overlap with positive area. */
function coplanarTrianglesOverlap(
  a: TrianglePoints,
  b: TrianglePoints,
  tolerance: number,
): boolean {
  const normalA = unitNormal(a)
  const normalB = unitNormal(b)
  if (normalA === null || normalB === null) return false
  if (1 - Math.abs(dot(normalA, normalB)) > 1e-6) return false
  if (Math.abs(dot(sub(b[0], a[0]), normalA)) > tolerance) return false

  const abs = [Math.abs(normalA.x), Math.abs(normalA.y), Math.abs(normalA.z)]
  const dropAxis = abs.indexOf(Math.max(...abs))
  const project = (point: Vec3): Point2 =>
    dropAxis === 0
      ? { x: point.y, y: point.z }
      : dropAxis === 1
        ? { x: point.z, y: point.x }
        : { x: point.x, y: point.y }
  const subjectB = b.map(project)
  const clipA = a.map(project)
  if (Math.abs(signedArea2D(clipA)) <= 0) return false
  const overlap = clipPolygon(subjectB, clipA)
  if (overlap.length < 3) return false
  return Math.abs(signedArea2D(overlap)) > tolerance * tolerance
}

/** True when two segments cross at a point interior to both segments. */
function segmentsProperlyCross(
  p1: Vec3,
  p2: Vec3,
  p3: Vec3,
  p4: Vec3,
  tolerance: number,
): boolean {
  const d1 = sub(p2, p1)
  const d2 = sub(p4, p3)
  const r = sub(p1, p3)
  const a = dot(d1, d1)
  const e = dot(d2, d2)
  if (a <= 0 || e <= 0) return false
  const b = dot(d1, d2)
  const c = dot(d1, r)
  const f = dot(d2, r)
  const denominator = a * e - b * b
  // Near-parallel pairs (sin^2 below 1e-12) have no stable crossing point.
  if (denominator <= 1e-12 * a * e) return false

  let s = (b * f - c * e) / denominator
  let t = (f + b * s) / e
  if (t < 0) {
    t = 0
    s = Math.min(1, Math.max(0, -c / a))
  } else if (t > 1) {
    t = 1
    s = Math.min(1, Math.max(0, (b - c) / a))
  }
  s = Math.min(1, Math.max(0, s))

  const onFirst: Vec3 = {
    x: p1.x + d1.x * s,
    y: p1.y + d1.y * s,
    z: p1.z + d1.z * s,
  }
  const onSecond: Vec3 = {
    x: p3.x + d2.x * t,
    y: p3.y + d2.y * t,
    z: p3.z + d2.z * t,
  }
  if (lengthSquared(sub(onFirst, onSecond)) > tolerance * tolerance) {
    return false
  }
  const interiorEpsilon = 1e-6
  return (
    s > interiorEpsilon &&
    s < 1 - interiorEpsilon &&
    t > interiorEpsilon &&
    t < 1 - interiorEpsilon
  )
}

interface TriangleBox {
  min: Vec3
  max: Vec3
}

function triangleBox(points: TrianglePoints): TriangleBox {
  return {
    min: {
      x: Math.min(points[0].x, points[1].x, points[2].x),
      y: Math.min(points[0].y, points[1].y, points[2].y),
      z: Math.min(points[0].z, points[1].z, points[2].z),
    },
    max: {
      x: Math.max(points[0].x, points[1].x, points[2].x),
      y: Math.max(points[0].y, points[1].y, points[2].y),
      z: Math.max(points[0].z, points[1].z, points[2].z),
    },
  }
}

function boxesOverlap(
  a: TriangleBox,
  b: TriangleBox,
  tolerance: number,
): boolean {
  return (
    a.min.x - tolerance <= b.max.x &&
    b.min.x - tolerance <= a.max.x &&
    a.min.y - tolerance <= b.max.y &&
    b.min.y - tolerance <= a.max.y &&
    a.min.z - tolerance <= b.max.z &&
    b.min.z - tolerance <= a.max.z
  )
}

/** First improperly intersecting triangle pair, if any. */
function findSelfIntersection(
  triangles: readonly {
    points: TrianglePoints
    vertexIndices: readonly [number, number, number]
  }[],
  tolerance: number,
): readonly [number, number] | null {
  const boxes = triangles.map((triangle) => triangleBox(triangle.points))

  for (let i = 0; i < triangles.length; i += 1) {
    for (let j = i + 1; j < triangles.length; j += 1) {
      if (!boxesOverlap(boxes[i], boxes[j], tolerance)) continue
      const a = triangles[i]
      const b = triangles[j]
      const shared = a.vertexIndices.filter((vertex) =>
        b.vertexIndices.includes(vertex),
      ).length

      const edgesOfA: [Vec3, Vec3][] = [
        [a.points[0], a.points[1]],
        [a.points[1], a.points[2]],
        [a.points[2], a.points[0]],
      ]
      const edgesOfB: [Vec3, Vec3][] = [
        [b.points[0], b.points[1]],
        [b.points[1], b.points[2]],
        [b.points[2], b.points[0]],
      ]
      const edgesCross = edgesOfA.some(([fromA, toA]) =>
        edgesOfB.some(([fromB, toB]) =>
          segmentsProperlyCross(fromA, toA, fromB, toB, tolerance),
        ),
      )
      if (edgesCross) return [i, j]

      if (coplanarTrianglesOverlap(a.points, b.points, tolerance)) {
        return [i, j]
      }
      // Triangles sharing an edge can only improperly meet coplanarly;
      // touching at the shared edge is ordinary manifold adjacency.
      if (shared >= 2) continue

      const edgesOf = (points: TrianglePoints): [Vec3, Vec3][] => [
        [points[0], points[1]],
        [points[1], points[2]],
        [points[2], points[0]],
      ]
      const pierces =
        edgesOf(a.points).some(([from, to]) =>
          segmentPiercesTriangle(from, to, b.points, tolerance),
        ) ||
        edgesOf(b.points).some(([from, to]) =>
          segmentPiercesTriangle(from, to, a.points, tolerance),
        )
      if (pierces) return [i, j]
    }
  }
  return null
}

function buildOperand(
  part: PartRecord,
  toDestination: THREE.Matrix4,
  isDestination: boolean,
  tolerance: number,
): WeldOperand {
  const partId = part.id
  const localById = new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position] as const),
  )
  const destinationById = new Map<string, Vec3>()
  for (const vertex of part.mesh.vertices) {
    destinationById.set(vertex.id, applyMatrix(toDestination, vertex.position))
  }

  const rawTriangles: RawTriangle[] = []
  for (const face of part.mesh.faces) {
    if (face.vertexIds.length < 3) {
      fail(
        partId,
        'invalid-geometry',
        `Part "${partId}" face "${face.id}" has fewer than three corners`,
        face.id,
      )
    }
    if (new Set(face.vertexIds).size !== face.vertexIds.length) {
      fail(
        partId,
        'invalid-geometry',
        `Part "${partId}" face "${face.id}" repeats a corner vertex`,
        face.id,
      )
    }

    const localCorners: Vec3[] = []
    for (const vertexId of face.vertexIds) {
      const local = localById.get(vertexId)
      const destination = destinationById.get(vertexId)
      if (local === undefined || destination === undefined) {
        fail(
          partId,
          'invalid-geometry',
          `Part "${partId}" face "${face.id}" references unknown vertex "${vertexId}"`,
          face.id,
        )
      }
      if (!isFiniteVec3(local) || !isFiniteVec3(destination)) {
        fail(
          partId,
          'invalid-geometry',
          `Part "${partId}" face "${face.id}" references non-finite vertex "${vertexId}"`,
          face.id,
        )
      }
      localCorners.push(local)
    }

    if (face.textureId !== null) {
      if (face.uvs === null || face.uvs.length !== face.vertexIds.length) {
        fail(
          partId,
          'invalid-geometry',
          `Part "${partId}" mapped face "${face.id}" does not carry one UV per corner`,
          face.id,
        )
      }
      for (const uv of face.uvs) {
        if (!Number.isFinite(uv.u) || !Number.isFinite(uv.v)) {
          fail(
            partId,
            'invalid-geometry',
            `Part "${partId}" mapped face "${face.id}" carries a non-finite UV`,
            face.id,
          )
        }
      }
    }

    const normal = faceNormal(localCorners, FACE_NORMAL_EPSILON)
    if (normal === null) {
      fail(
        partId,
        'invalid-geometry',
        `Part "${partId}" face "${face.id}" has zero area`,
        face.id,
      )
    }

    const triangulated = triangulateFace(localCorners, normal)
    if (triangulated.length === 0) {
      fail(
        partId,
        'invalid-geometry',
        `Part "${partId}" face "${face.id}" produced no triangles`,
        face.id,
      )
    }

    triangulated.forEach((cornerIndices, faceTriangleIndex) => {
      if (new Set(cornerIndices).size !== 3) {
        fail(
          partId,
          'invalid-geometry',
          `Part "${partId}" face "${face.id}" triangulated to a degenerate triangle`,
          face.id,
        )
      }
      const destinationPositions = cornerIndices.map(
        (corner) => destinationById.get(face.vertexIds[corner])!,
      ) as [Vec3, Vec3, Vec3]
      const crossSquared = lengthSquared(
        cross(
          sub(destinationPositions[1], destinationPositions[0]),
          sub(destinationPositions[2], destinationPositions[0]),
        ),
      )
      if (!Number.isFinite(crossSquared) || crossSquared <= tolerance * tolerance) {
        fail(
          partId,
          'invalid-geometry',
          `Part "${partId}" face "${face.id}" triangulated to a degenerate triangle in destination space`,
          face.id,
        )
      }
      rawTriangles.push({
        face,
        faceTriangleIndex,
        cornerIndices: [
          cornerIndices[0],
          cornerIndices[1],
          cornerIndices[2],
        ] as [number, number, number],
        sourceVertexIds: cornerIndices.map(
          (corner) => face.vertexIds[corner],
        ) as [string, string, string],
        destinationPositions,
      })
    })
  }

  if (rawTriangles.length === 0) {
    fail(
      partId,
      'invalid-geometry',
      `Part "${partId}" has no usable faces`,
    )
  }

  const clustered = clusterVertices(
    part.mesh.vertices.map((vertex) => ({
      id: vertex.id,
      position: destinationById.get(vertex.id) ?? vertex.position,
    })),
    tolerance,
  )

  const topologicalTriangles: [number, number, number][] = rawTriangles.map(
    (triangle) => {
      const indices = triangle.sourceVertexIds.map(
        (vertexId) => clustered.indexBySourceId.get(vertexId)!,
      ) as [number, number, number]
      if (new Set(indices).size !== 3) {
        fail(
          partId,
          'invalid-geometry',
          `Part "${partId}" face "${triangle.face.id}" collapses onto one vertex after coincident welding`,
          triangle.face.id,
        )
      }
      return indices
    },
  )

  // Edge incidence: a closed oriented manifold edge has exactly two opposed
  // uses. One use is open, more (or same-direction pairs) are non-manifold.
  interface EdgeUse {
    from: number
    to: number
    triangle: number
  }
  const edgeUses = new Map<string, EdgeUse[]>()
  const edgeKey = (a: number, b: number): string =>
    a < b ? `${a}|${b}` : `${b}|${a}`
  topologicalTriangles.forEach((indices, triangleIndex) => {
    for (let corner = 0; corner < 3; corner += 1) {
      const from = indices[corner]
      const to = indices[(corner + 1) % 3]
      const key = edgeKey(from, to)
      const uses = edgeUses.get(key) ?? []
      uses.push({ from, to, triangle: triangleIndex })
      edgeUses.set(key, uses)
    }
  })

  for (const uses of edgeUses.values()) {
    const [first] = uses
    const faceId = rawTriangles[first.triangle].face.id
    if (uses.length === 1) {
      fail(
        partId,
        'open-shell',
        `Part "${partId}" is open: an edge from face "${faceId}" has only one incident triangle`,
        faceId,
      )
    }
    if (uses.length > 2) {
      fail(
        partId,
        'non-manifold',
        `Part "${partId}" is non-manifold: an edge at face "${faceId}" has ${uses.length} incident triangles`,
        faceId,
      )
    }
    if (uses[0].from === uses[1].from && uses[0].to === uses[1].to) {
      fail(
        partId,
        'non-manifold',
        `Part "${partId}" has inconsistently wound triangles at face "${faceId}"`,
        faceId,
      )
    }
  }

  // One connected shell per part, joined through shared edges.
  const adjacency: number[][] = topologicalTriangles.map(() => [])
  for (const uses of edgeUses.values()) {
    adjacency[uses[0].triangle].push(uses[1].triangle)
    adjacency[uses[1].triangle].push(uses[0].triangle)
  }
  const visited = new Set<number>([0])
  const queue = [0]
  while (queue.length > 0) {
    const current = queue.pop()!
    for (const neighbor of adjacency[current]) {
      if (!visited.has(neighbor)) {
        visited.add(neighbor)
        queue.push(neighbor)
      }
    }
  }
  if (visited.size !== topologicalTriangles.length) {
    fail(
      partId,
      'disconnected-shell',
      `Part "${partId}" contains more than one disconnected shell`,
    )
  }

  // Vertex link: triangles around one topological vertex form a single fan.
  const incidentByVertex = new Map<number, number[]>()
  topologicalTriangles.forEach((indices, triangleIndex) => {
    for (const vertex of indices) {
      const incident = incidentByVertex.get(vertex) ?? []
      incident.push(triangleIndex)
      incidentByVertex.set(vertex, incident)
    }
  })
  for (const [vertex, incident] of incidentByVertex) {
    if (incident.length <= 1) continue
    const incidentSet = new Set(incident)
    const fanAdjacency = new Map<number, number[]>(
      incident.map((triangle) => [triangle, [] as number[]]),
    )
    for (const triangleIndex of incident) {
      const indices = topologicalTriangles[triangleIndex]
      for (let corner = 0; corner < 3; corner += 1) {
        const from = indices[corner]
        const to = indices[(corner + 1) % 3]
        if (from !== vertex && to !== vertex) continue
        for (const use of edgeUses.get(edgeKey(from, to)) ?? []) {
          if (incidentSet.has(use.triangle) && use.triangle !== triangleIndex) {
            fanAdjacency.get(triangleIndex)!.push(use.triangle)
          }
        }
      }
    }
    const fanVisited = new Set<number>()
    const start = incident[0]
    const fanQueue = [start]
    fanVisited.add(start)
    while (fanQueue.length > 0) {
      const current = fanQueue.pop()!
      for (const neighbor of fanAdjacency.get(current) ?? []) {
        if (!fanVisited.has(neighbor)) {
          fanVisited.add(neighbor)
          fanQueue.push(neighbor)
        }
      }
    }
    if (fanVisited.size !== incident.length) {
      fail(
        partId,
        'non-manifold',
        `Part "${partId}" is non-manifold at a welded vertex (split fan)`,
      )
    }
  }

  // Orientation: reflections arrive inward-wound in destination space, as do
  // consistently inward-authored shells. Normalize by signed volume; mixed
  // winding was already rejected by the opposed-edge check above.
  const signedVolumeOf = (triangles: readonly [number, number, number][]): number => {
    let volume = 0
    for (const indices of triangles) {
      const a = clustered.positions[indices[0]]
      const b = clustered.positions[indices[1]]
      const c = clustered.positions[indices[2]]
      volume += dot(a, cross(b, c)) / 6
    }
    return volume
  }

  const usedPositions = [...incidentByVertex.keys()].map(
    (vertex) => clustered.positions[vertex],
  )
  const boundsMin: Vec3 = {
    x: Math.min(...usedPositions.map((p) => p.x)),
    y: Math.min(...usedPositions.map((p) => p.y)),
    z: Math.min(...usedPositions.map((p) => p.z)),
  }
  const boundsMax: Vec3 = {
    x: Math.max(...usedPositions.map((p) => p.x)),
    y: Math.max(...usedPositions.map((p) => p.y)),
    z: Math.max(...usedPositions.map((p) => p.z)),
  }
  const diagonal = Math.hypot(
    boundsMax.x - boundsMin.x,
    boundsMax.y - boundsMin.y,
    boundsMax.z - boundsMin.z,
  )
  const volumeEpsilon = diagonal * diagonal * diagonal * 1e-12

  let signedVolume = signedVolumeOf(topologicalTriangles)
  if (signedVolume < 0) {
    for (const triangle of rawTriangles) flipRawTriangle(triangle)
    for (const indices of topologicalTriangles) {
      const second = indices[1]
      indices[1] = indices[2]
      indices[2] = second
    }
    signedVolume = -signedVolume
  }
  if (!(signedVolume > volumeEpsilon)) {
    fail(
      partId,
      'invalid-geometry',
      `Part "${partId}" encloses no positive volume in destination space`,
    )
  }

  const intersection = findSelfIntersection(
    topologicalTriangles.map((indices) => ({
      points: [
        clustered.positions[indices[0]],
        clustered.positions[indices[1]],
        clustered.positions[indices[2]],
      ] as TrianglePoints,
      vertexIndices: indices,
    })),
    tolerance,
  )
  if (intersection !== null) {
    const [a, b] = intersection
    fail(
      partId,
      'self-intersecting',
      `Part "${partId}" self-intersects between faces "${rawTriangles[a].face.id}" and "${rawTriangles[b].face.id}"`,
      rawTriangles[a].face.id,
    )
  }

  // Compact to referenced topological vertices in first-use order.
  const compactIndexByCluster = new Map<number, number>()
  const compactPositions: Vec3[] = []
  const compactTriangles: [number, number, number][] = []
  for (const indices of topologicalTriangles) {
    compactTriangles.push(
      indices.map((cluster) => {
        let compact = compactIndexByCluster.get(cluster)
        if (compact === undefined) {
          compact = compactPositions.length
          compactIndexByCluster.set(cluster, compact)
          compactPositions.push(clustered.positions[cluster])
        }
        return compact
      }) as [number, number, number],
    )
  }

  const positions = new Float64Array(compactPositions.length * 3)
  compactPositions.forEach((position, index) => {
    positions[index * 3] = position.x
    positions[index * 3 + 1] = position.y
    positions[index * 3 + 2] = position.z
  })
  const triangleIndices = new Uint32Array(
    compactTriangles.flatMap((indices) => [...indices]),
  )

  const sourceTriangles: WeldSourceTriangle[] = rawTriangles.map((triangle) => {
    const { face } = triangle
    const baseColor: Rgba = [
      face.baseColor[0],
      face.baseColor[1],
      face.baseColor[2],
      face.baseColor[3],
    ]
    return {
      partId,
      faceId: face.id,
      faceTriangleIndex: triangle.faceTriangleIndex,
      cornerIndices: [...triangle.cornerIndices] as [number, number, number],
      sourceVertexIds: [...triangle.sourceVertexIds] as [string, string, string],
      baseColor,
      textureId: face.textureId,
      slot: face.slot,
      uvs:
        face.uvs === null
          ? null
          : (triangle.cornerIndices.map((corner) => ({
              u: face.uvs![corner].u,
              v: face.uvs![corner].v,
            })) as [Uv, Uv, Uv]),
    }
  })

  return {
    partId,
    isDestination,
    positions,
    triangleIndices,
    sourceTriangles,
    signedVolume,
    bounds: { min: boundsMin, max: boundsMax },
  }
}

/**
 * Validate and convert the selected parts into Weld operands expressed in
 * the destination part's local frame. Returns a typed failure per invalid
 * part and no operands when any input is unusable.
 */
export function prepareWeldOperands(
  document: ProjectDocument,
  partIds: readonly string[],
  destinationId: string,
): WeldPreparationResult {
  const failures: WeldOperandFailure[] = []
  const partsById = new Map(
    document.parts.map((part) => [part.id, part] as const),
  )

  if (partIds.length < 2) {
    failures.push({
      partId: null,
      kind: 'invalid-selection',
      message: 'Select at least two parts to weld',
    })
  }
  const seen = new Set<string>()
  for (const partId of partIds) {
    if (seen.has(partId)) {
      failures.push({
        partId,
        kind: 'invalid-selection',
        message: `Duplicate part "${partId}" in the Weld selection`,
      })
    }
    seen.add(partId)
    if (!partsById.has(partId)) {
      failures.push({
        partId,
        kind: 'unknown-part',
        message: `Cannot weld unknown part "${partId}"`,
      })
    }
  }
  if (!seen.has(destinationId)) {
    failures.push({
      partId: destinationId,
      kind: 'invalid-selection',
      message: 'Weld destination must be one of the selected parts',
    })
  }
  if (failures.length > 0) {
    return { ok: false, failures }
  }

  const destination = partsById.get(destinationId)!
  const groupsById = new Map(
    document.groups.map((group) => [group.id, group] as const),
  )

  let destinationWorld: THREE.Matrix4
  try {
    destinationWorld = resolveWorldMatrix(destinationId, destination, groupsById)
  } catch (error) {
    if (error instanceof PartFailure) {
      return { ok: false, failures: [error.failure] }
    }
    throw error
  }
  if (isSingularMatrix(destinationWorld)) {
    return {
      ok: false,
      failures: [
        {
          partId: destinationId,
          kind: 'singular-transform',
          message: `Weld destination "${destinationId}" has a singular transform`,
        },
      ]
    }
  }
  const destinationWorldInverse = destinationWorld.clone().invert()

  interface ResolvedPart {
    part: PartRecord
    toDestination: THREE.Matrix4
  }
  const resolved = new Map<string, ResolvedPart>()
  for (const partId of partIds) {
    const part = partsById.get(partId)!
    if (partId === destinationId) {
      resolved.set(partId, { part, toDestination: new THREE.Matrix4() })
      continue
    }
    try {
      const world = resolveWorldMatrix(partId, part, groupsById)
      if (isSingularMatrix(world)) {
        failures.push({
          partId,
          kind: 'singular-transform',
          message: `Part "${partId}" has a singular transform`,
        })
        continue
      }
      resolved.set(partId, {
        part,
        toDestination: destinationWorldInverse.clone().multiply(world),
      })
    } catch (error) {
      if (error instanceof PartFailure) {
        failures.push(error.failure)
        continue
      }
      throw error
    }
  }

  // Scaled tolerance from the combined destination-frame bounds.
  const combinedMin: Vec3 = {
    x: Number.POSITIVE_INFINITY,
    y: Number.POSITIVE_INFINITY,
    z: Number.POSITIVE_INFINITY,
  }
  const combinedMax: Vec3 = {
    x: Number.NEGATIVE_INFINITY,
    y: Number.NEGATIVE_INFINITY,
    z: Number.NEGATIVE_INFINITY,
  }
  let sawFiniteVertex = false
  for (const { part, toDestination } of resolved.values()) {
    for (const vertex of part.mesh.vertices) {
      const point = applyMatrix(toDestination, vertex.position)
      if (!isFiniteVec3(point)) continue
      sawFiniteVertex = true
      combinedMin.x = Math.min(combinedMin.x, point.x)
      combinedMin.y = Math.min(combinedMin.y, point.y)
      combinedMin.z = Math.min(combinedMin.z, point.z)
      combinedMax.x = Math.max(combinedMax.x, point.x)
      combinedMax.y = Math.max(combinedMax.y, point.y)
      combinedMax.z = Math.max(combinedMax.z, point.z)
    }
  }
  const diagonal = sawFiniteVertex
    ? Math.hypot(
        combinedMax.x - combinedMin.x,
        combinedMax.y - combinedMin.y,
        combinedMax.z - combinedMin.z,
      )
    : 0
  const tolerance =
    Number.isFinite(diagonal) && diagonal > 0
      ? diagonal * TOLERANCE_SCALE
      : 1e-9

  const operands: WeldOperand[] = []
  for (const partId of partIds) {
    const entry = resolved.get(partId)
    if (entry === undefined) continue
    try {
      operands.push(
        buildOperand(
          entry.part,
          entry.toDestination,
          partId === destinationId,
          tolerance,
        ),
      )
    } catch (error) {
      if (error instanceof PartFailure) {
        failures.push(error.failure)
        continue
      }
      throw error
    }
  }

  if (failures.length > 0 || operands.length !== partIds.length) {
    return { ok: false, failures }
  }

  const bounds: WeldBounds = {
    min: {
      x: Math.min(...operands.map((operand) => operand.bounds.min.x)),
      y: Math.min(...operands.map((operand) => operand.bounds.min.y)),
      z: Math.min(...operands.map((operand) => operand.bounds.min.z)),
    },
    max: {
      x: Math.max(...operands.map((operand) => operand.bounds.max.x)),
      y: Math.max(...operands.map((operand) => operand.bounds.max.y)),
      z: Math.max(...operands.map((operand) => operand.bounds.max.z)),
    },
  }

  return {
    ok: true,
    destinationId,
    tolerance,
    operands,
    sourceTriangles: operands.flatMap(
      (operand) => operand.sourceTriangles,
    ),
    bounds,
  }
}
