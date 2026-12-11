/**
 * Guided single-edge bevel with retained affine paint and paintable strips.
 *
 * The selected edge must belong to a closed, consistently wound component,
 * sit between two convex planar incident faces at a convex dihedral, and end
 * in simple three-face junctions whose end faces are convex, planar, and
 * transverse to the edge. A setback width measured in each incident face
 * places profile points on both face rays in the section perpendicular to
 * the edge. One segment connects them directly; two or three segments sample
 * the arc tangent to both rays (centre at the intersection of the
 * perpendiculars), which stays inside the original convex wedge. Each
 * profile point is swept along the edge to the two end planes, the incident
 * faces keep only their tangency rail, each end face trades its corner for
 * the profile arc, and successive rails become strip faces.
 *
 * Retained faces keep their texture binding through their own validated
 * affine UV maps (the same fit and texel tolerance as Cut Face). Strip faces
 * start solid with the first incident face's base colour (in document
 * order) and receive fresh atlas regions from the shared allocator before
 * anything is published: allocation failure throws and leaves the input
 * document untouched, so a bevel is always one atomic edit. Multi-segment
 * strips opt into smooth shading between themselves; one segment stays flat.
 *
 * The width bound is analytic: every tangency point moves linearly with the
 * width, both along the shared face/end edge from the corner it trims and
 * out of the incident face along its ray. The largest fitting width is the
 * minimum of those parameters; the suggested preview width is half of it.
 */

import {
  assertValidProjectDocument,
  type Face,
  type MeshVertex,
  type PartRecord,
  type ProjectDocument,
  type Uv,
  type Vec3,
} from './document'
import { faceNormal, faceProjection, triangulateFace, turn } from './faceGeometry'
import {
  allocateUv,
  type PaintRegionAllocation,
} from '../paint/allocateUv'
import {
  buildMeshAdjacency,
  canonicalEdgeVertexIds,
  meshEdgeKey,
  type MeshAdjacency,
} from './meshAdjacency'
import type { DocumentEdit } from './session'

/** Supported strip segment counts. */
export const BEVEL_SEGMENT_VALUES = [1, 2, 3] as const
export type BevelSegments = (typeof BEVEL_SEGMENT_VALUES)[number]

/** Widest affine UV deviation (in texels) a retained loop may carry into a bevel. */
export const BEVEL_EDGE_AFFINE_TOLERANCE_TEXELS = 1e-4

/** Non-throwing preview of a bevel: rails, arcs, ids, and the width bound. */
export interface BevelEdgePreview {
  readonly partId: string
  /** Canonical endpoint ids `[A, B]` (lexicographically ordered). */
  readonly vertexIds: readonly [string, string]
  readonly width: number
  readonly segments: BevelSegments
  /** Incident faces in document order; profile index 0 lies on the first. */
  readonly incidentFaceIds: readonly [string, string]
  /** End faces at `[A, B]`. */
  readonly endFaceIds: readonly [string, string]
  /** Profile vertex ids at the A end, first-face tangency first. */
  readonly newVertexIdsAtA: readonly string[]
  /** Profile vertex ids at the B end, first-face tangency first. */
  readonly newVertexIdsAtB: readonly string[]
  /** New vertex positions at the A end, parallel to `newVertexIdsAtA`. */
  readonly newVertexPositionsAtA: readonly Vec3[]
  /** New vertex positions at the B end, parallel to `newVertexIdsAtB`. */
  readonly newVertexPositionsAtB: readonly Vec3[]
  /** Profile points in the section at the edge midpoint, for overlay drawing. */
  readonly sectionPositions: readonly Vec3[]
  readonly stripFaceIds: readonly string[]
  /** Largest width whose trim fits strictly inside the neighbouring faces. */
  readonly maxWidth: number
  /** Conservative preview seed: half of `maxWidth`. */
  readonly suggestedWidth: number
}

export type BevelEdgeProbe =
  | { readonly ok: true; readonly preview: BevelEdgePreview }
  | { readonly ok: false; readonly reason: string }

/** Width bound for an eligible edge, or null when no width can fit. */
export interface BevelWidthLimits {
  readonly maxWidth: number
  readonly suggestedWidth: number
}

/** Result of a successful edge bevel. */
export interface BevelEdgeResult {
  document: ProjectDocument
  partId: string
  /** Canonical endpoint ids `[A, B]` removed by the bevel. */
  vertexIds: readonly [string, string]
  /** Incident faces in document order (retained, trimmed to their rail). */
  incidentFaceIds: readonly [string, string]
  /** End faces at `[A, B]` (retained, corner replaced by the profile arc). */
  endFaceIds: readonly [string, string]
  /** Strip face ids in profile order, first tangency first. */
  stripFaceIds: string[]
  /** New vertex ids at the A end, then at the B end. */
  newVertexIds: string[]
  width: number
  segments: BevelSegments
  /** Atlas allocations for the strip faces, in strip order. */
  allocations: PaintRegionAllocation[]
}

const vecSub = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z })
const vecAdd = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z })
const vecScale = (a: Vec3, factor: number): Vec3 => ({
  x: a.x * factor,
  y: a.y * factor,
  z: a.z * factor,
})
const vecDot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z
const vecCross = (a: Vec3, b: Vec3): Vec3 => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
})
const vecLength = (a: Vec3): number => Math.hypot(a.x, a.y, a.z)
const vecNormalize = (a: Vec3): Vec3 | null => {
  const length = vecLength(a)
  return length > 0 && Number.isFinite(length)
    ? { x: a.x / length, y: a.y / length, z: a.z / length }
    : null
}

function requirePart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`Cannot bevel an edge on unknown part "${partId}"`)
  }
  return part
}

function vertexPositions(part: PartRecord): Map<string, Vec3> {
  return new Map(part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]))
}

function cornersOf(
  face: Face,
  positions: ReadonlyMap<string, Vec3>,
): Vec3[] {
  return face.vertexIds.map((vertexId) => {
    const position = positions.get(vertexId)
    if (position === undefined) {
      throw new Error(
        `Cannot bevel edge: face "${face.id}" references unknown vertex "${vertexId}"`,
      )
    }
    return position
  })
}

/** Return `base` or the first numbered variant not already taken. */
function claimId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) {
    taken.add(base)
    return base
  }
  let suffix = 2
  while (taken.has(`${base}-${suffix}`)) {
    suffix += 1
  }
  const id = `${base}-${suffix}`
  taken.add(id)
  return id
}

function collectIds(
  document: ProjectDocument,
  kind: 'vertex' | 'face',
): Set<string> {
  const ids = new Set<string>()
  for (const part of document.parts) {
    if (kind === 'vertex') {
      for (const vertex of part.mesh.vertices) ids.add(vertex.id)
    } else {
      for (const face of part.mesh.faces) ids.add(face.id)
    }
  }
  return ids
}

/** Largest pairwise distance among points (0 for fewer than two points). */
function patchExtent(points: readonly Vec3[]): number {
  let extent = 0
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      extent = Math.max(extent, vecLength(vecSub(points[i], points[j])))
    }
  }
  return extent
}

type UvEvaluator = (position: Vec3) => Uv

/**
 * Fit the two-dimensional affine map position -> UV for one mapped loop on
 * its three best-conditioned corners, then verify every corner against the
 * map in texels (the Cut Face contract). Solid faces return null.
 */
function fitAffineUvMap(
  document: ProjectDocument,
  face: Face,
  corners: readonly Vec3[],
  normal: Vec3,
): UvEvaluator | null {
  if (face.textureId === null) {
    return null
  }
  const texture = document.textures.find((candidate) => candidate.id === face.textureId)
  if (texture === undefined) {
    throw new Error(
      `Cannot bevel edge: face "${face.id}" references unknown texture "${face.textureId}"`,
    )
  }
  if (face.uvs === null || face.uvs.length !== corners.length) {
    throw new Error(
      `Cannot bevel edge: face "${face.id}" UV mapping does not match its corners`,
    )
  }
  const uvs = face.uvs
  const project = faceProjection(normal)
  const points = corners.map(project)

  let extentSquared = 0
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      const dx = points[i].x - points[j].x
      const dy = points[i].y - points[j].y
      extentSquared = Math.max(extentSquared, dx * dx + dy * dy)
    }
  }

  let best: readonly [number, number, number] | null = null
  let bestCross = 0
  for (let i = 0; i < points.length; i += 1) {
    for (let j = i + 1; j < points.length; j += 1) {
      for (let k = j + 1; k < points.length; k += 1) {
        const cross = Math.abs(turn(points[i], points[j], points[k]))
        if (cross > bestCross) {
          bestCross = cross
          best = [i, j, k]
        }
      }
    }
  }
  if (best === null || bestCross <= extentSquared * 1e-12) {
    throw new Error(
      `Cannot bevel edge: face "${face.id}" UV mapping is singular and cannot be preserved`,
    )
  }
  const [i0, i1, i2] = best
  const origin = points[i0]
  const e1 = { x: points[i1].x - origin.x, y: points[i1].y - origin.y }
  const e2 = { x: points[i2].x - origin.x, y: points[i2].y - origin.y }
  const determinant = e1.x * e2.y - e1.y * e2.x
  const o0 = uvs[i0]
  const du1 = { u: uvs[i1].u - o0.u, v: uvs[i1].v - o0.v }
  const du2 = { u: uvs[i2].u - o0.u, v: uvs[i2].v - o0.v }

  const evaluate = (position: Vec3): Uv => {
    const projected = project(position)
    const dx = projected.x - origin.x
    const dy = projected.y - origin.y
    const alpha = (dx * e2.y - dy * e2.x) / determinant
    const beta = (-dx * e1.y + dy * e1.x) / determinant
    return {
      u: o0.u + alpha * du1.u + beta * du2.u,
      v: o0.v + alpha * du1.v + beta * du2.v,
    }
  }

  for (let corner = 0; corner < corners.length; corner += 1) {
    const predicted = evaluate(corners[corner])
    const actual = uvs[corner]
    const deviationTexels = Math.hypot(
      (predicted.u - actual.u) * texture.width,
      (predicted.v - actual.v) * texture.height,
    )
    if (!(deviationTexels <= BEVEL_EDGE_AFFINE_TOLERANCE_TEXELS)) {
      throw new Error(
        `Cannot bevel edge: face "${face.id}" UV mapping is not affine, so its paint cannot be preserved`,
      )
    }
  }
  return evaluate
}

interface PlanarFaceInfo {
  normal: Vec3
  extent: number
  corners: Vec3[]
}

/**
 * Validate one incident or end face: distinct corners, positive area,
 * coplanar, and convex in its own plane. Collinear corners are tolerated
 * except at `strictIndices` (the bevel endpoints trims replace), where the
 * turn must be strict so the trimmed corner is a real corner.
 */
function validatePlanarConvexFace(
  face: Face,
  corners: readonly Vec3[],
  strictIndices: ReadonlySet<number>,
  role: string,
): PlanarFaceInfo {
  if (face.vertexIds.length < 3) {
    throw new Error(`Cannot bevel edge: ${role} face "${face.id}" needs at least three corners`)
  }
  if (new Set(face.vertexIds).size !== face.vertexIds.length) {
    throw new Error(`Cannot bevel edge: ${role} face "${face.id}" has a repeated corner`)
  }
  const extent = patchExtent(corners)
  const areaTolerance = extent * extent * 1e-12
  const normal = faceNormal(corners, areaTolerance)
  if (normal === null) {
    throw new Error(`Cannot bevel edge: ${role} face "${face.id}" is degenerate`)
  }
  const lengthTolerance = extent * 1e-9
  for (let index = 0; index < corners.length; index += 1) {
    const current = corners[index]
    const next = corners[(index + 1) % corners.length]
    if (vecLength(vecSub(next, current)) <= lengthTolerance) {
      throw new Error(`Cannot bevel edge: ${role} face "${face.id}" has a zero-length edge`)
    }
  }
  const planeTolerance = extent * 1e-6
  for (const corner of corners) {
    const distance = Math.abs(vecDot(vecSub(corner, corners[0]), normal))
    if (!(distance <= planeTolerance)) {
      throw new Error(`Cannot bevel edge: ${role} face "${face.id}" is not planar`)
    }
  }
  const project = faceProjection(normal)
  const points = corners.map(project)
  let areaTwice = 0
  for (let index = 0; index < points.length; index += 1) {
    const current = points[index]
    const next = points[(index + 1) % points.length]
    areaTwice += current.x * next.y - next.x * current.y
  }
  if (Math.abs(areaTwice) <= areaTolerance) {
    throw new Error(`Cannot bevel edge: ${role} face "${face.id}" is degenerate`)
  }
  const winding = Math.sign(areaTwice)
  let strictTurns = 0
  for (let index = 0; index < points.length; index += 1) {
    const cornerTurn = turn(
      points[index],
      points[(index + 1) % points.length],
      points[(index + 2) % points.length],
    )
    if (winding * cornerTurn < -areaTolerance) {
      throw new Error(`Cannot bevel edge: ${role} face "${face.id}" is concave`)
    }
    if (winding * cornerTurn > areaTolerance) {
      strictTurns += 1
    } else if (strictIndices.has(index)) {
      throw new Error(`Cannot bevel edge: ${role} face "${face.id}" is concave at the bevel corner`)
    }
  }
  if (strictTurns < 3) {
    // A positive-area polygon needs at least three genuine corners here.
    throw new Error(`Cannot bevel edge: ${role} face "${face.id}" is degenerate`)
  }
  return { normal, extent, corners: [...corners] }
}

/** Faces connected to `sourceFaceId` through shared canonical edges. */
function componentFaceIds(
  part: PartRecord,
  sourceFaceId: string,
  adjacency: MeshAdjacency,
): Set<string> {
  const faceById = new Map(part.mesh.faces.map((face) => [face.id, face]))
  const component = new Set<string>([sourceFaceId])
  const queue = [sourceFaceId]
  while (queue.length > 0) {
    const current = queue.shift()!
    for (const edge of adjacency.edges) {
      if (!edge.faceIds.includes(current)) {
        continue
      }
      for (const faceId of edge.faceIds) {
        if (!component.has(faceId) && faceById.has(faceId)) {
          component.add(faceId)
          queue.push(faceId)
        }
      }
    }
  }
  return component
}

/** Throw unless every edge of the component is walked twice oppositely. */
function assertClosedComponent(
  component: ReadonlySet<string>,
  adjacency: MeshAdjacency,
): void {
  const incidentEdges = adjacency.edges.filter((edge) =>
    edge.faceIds.some((faceId) => component.has(faceId)),
  )
  const closed =
    incidentEdges.length > 0 &&
    incidentEdges.every(
      (edge) =>
        edge.occurrences.length === 2 &&
        edge.occurrences[0].faceId !== edge.occurrences[1].faceId &&
        edge.occurrences[0].fromVertexId === edge.occurrences[1].toVertexId &&
        edge.occurrences[0].toVertexId === edge.occurrences[1].fromVertexId,
    )
  if (!closed) {
    throw new Error(
      'Cannot bevel edge: Bevel needs a convex edge on a closed, consistently wound mesh',
    )
  }
}

/** The neighbour of `vertexId` in `face` that is not `excludeVertexId`. */
function neighborOtherThan(face: Face, vertexId: string, excludeVertexId: string): string {
  const index = face.vertexIds.indexOf(vertexId)
  const count = face.vertexIds.length
  const prev = face.vertexIds[(index - 1 + count) % count]
  const next = face.vertexIds[(index + 1) % count]
  if (prev === excludeVertexId) {
    return next
  }
  if (next === excludeVertexId) {
    return prev
  }
  throw new Error(
    `Cannot bevel edge: face "${face.id}" does not walk the bevel edge at "${vertexId}"`,
  )
}

function loopNeighbors(face: Face, vertexId: string): readonly [string, string] {
  const index = face.vertexIds.indexOf(vertexId)
  const count = face.vertexIds.length
  return [
    face.vertexIds[(index - 1 + count) % count],
    face.vertexIds[(index + 1) % count],
  ]
}

/**
 * Parameter where the ray `origin + t * direction` (2D) first crosses the
 * boundary of the projected loop, or Infinity when it never does.
 */
function rayExitParameter(
  points: readonly { x: number; y: number }[],
  origin: { x: number; y: number },
  direction: { x: number; y: number },
): number {
  let best = Number.POSITIVE_INFINITY
  for (let index = 0; index < points.length; index += 1) {
    const p = points[index]
    const q = points[(index + 1) % points.length]
    const edgeX = q.x - p.x
    const edgeY = q.y - p.y
    const denominator = direction.x * edgeY - direction.y * edgeX
    if (denominator === 0) {
      continue
    }
    const relX = p.x - origin.x
    const relY = p.y - origin.y
    const t = (relX * edgeY - relY * edgeX) / denominator
    const u = (relX * direction.y - relY * direction.x) / denominator
    if (t > 1e-12 && u >= -1e-9 && u <= 1 + 1e-9) {
      best = Math.min(best, t)
    }
  }
  return best
}

/** Inclusive point-in-convex-polygon test on projected loop points. */
function pointInConvexLoopInclusive(
  points: readonly { x: number; y: number }[],
  point: { x: number; y: number },
  tolerance: number,
): boolean {
  let winding = 0
  for (let index = 0; index < points.length; index += 1) {
    const a = points[index]
    const b = points[(index + 1) % points.length]
    winding += a.x * b.y - b.x * a.y
  }
  const sign = Math.sign(winding)
  if (sign === 0) {
    return false
  }
  for (let index = 0; index < points.length; index += 1) {
    const a = points[index]
    const b = points[(index + 1) % points.length]
    const cross = (b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x)
    if (sign * cross < -tolerance) {
      return false
    }
  }
  return true
}

/** Signed parameter and perpendicular distance of `point` on line `from->to`. */
function lineParameter(
  point: Vec3,
  from: Vec3,
  to: Vec3,
): { parameter: number; distance: number } {
  const edge = vecSub(to, from)
  const lengthSquared = vecDot(edge, edge)
  if (lengthSquared <= 0) {
    return { parameter: Number.NaN, distance: Number.POSITIVE_INFINITY }
  }
  const relative = vecSub(point, from)
  const parameter = vecDot(relative, edge) / lengthSquared
  const closest = vecAdd(from, vecScale(edge, parameter))
  return { parameter, distance: vecLength(vecSub(point, closest)) }
}

interface BevelPlan {
  preview: BevelEdgePreview
  part: PartRecord
  vertexIds: readonly [string, string]
  firstFace: Face
  secondFace: Face
  endFaceAtA: Face
  endFaceAtB: Face
  firstWalksAToB: boolean
  firstAdjacentAtA: string
  firstAdjacentAtB: string
  positionsAtA: Vec3[]
  positionsAtB: Vec3[]
  positionByNewVertexId: Map<string, Vec3>
  evaluators: Map<string, UvEvaluator | null>
  normals: Map<string, Vec3>
  componentSize: number
  extent: number
}

function planBevel(
  document: ProjectDocument,
  partId: string,
  vertexIds: readonly string[],
  width: number,
  segments: BevelSegments,
  enforceFit: boolean,
): BevelPlan {
  const part = requirePart(document, partId)
  const faceById = new Map(part.mesh.faces.map((face) => [face.id, face]))
  const faceOrder = new Map(part.mesh.faces.map((face, index) => [face.id, index]))
  const positions = vertexPositions(part)

  if (
    vertexIds.length !== 2 ||
    vertexIds[0] === vertexIds[1] ||
    typeof vertexIds[0] !== 'string' ||
    typeof vertexIds[1] !== 'string' ||
    vertexIds[0].trim() === '' ||
    vertexIds[1].trim() === ''
  ) {
    throw new Error('Cannot bevel edge: select two points on one edge')
  }
  const [idA, idB] = canonicalEdgeVertexIds(vertexIds[0], vertexIds[1])
  const posA = positions.get(idA)
  const posB = positions.get(idB)
  if (posA === undefined || posB === undefined) {
    throw new Error('Cannot bevel edge: select two points on one edge')
  }
  if (
    typeof width !== 'number' ||
    !Number.isFinite(width) ||
    width <= 0
  ) {
    throw new Error('Cannot bevel edge: width must be a positive number')
  }
  if (
    segments !== 1 &&
    segments !== 2 &&
    segments !== 3
  ) {
    throw new Error('Cannot bevel edge: segments must be 1, 2, or 3')
  }

  const edgeVec = vecSub(posB, posA)
  const edgeLength = vecLength(edgeVec)
  if (!(edgeLength > 0)) {
    throw new Error('Cannot bevel edge: the selected edge is collapsed')
  }
  const edgeDir: Vec3 = {
    x: edgeVec.x / edgeLength,
    y: edgeVec.y / edgeLength,
    z: edgeVec.z / edgeLength,
  }
  const midpoint: Vec3 = {
    x: (posA.x + posB.x) / 2,
    y: (posA.y + posB.y) / 2,
    z: (posA.z + posB.z) / 2,
  }

  const adjacency = buildMeshAdjacency(part.mesh)
  const meshEdge = adjacency.edgeByKey.get(meshEdgeKey(idA, idB))
  if (meshEdge === undefined) {
    throw new Error('Cannot bevel edge: select two points on one edge')
  }
  if (
    meshEdge.occurrences.length !== 2 ||
    meshEdge.occurrences[0].faceId === meshEdge.occurrences[1].faceId ||
    meshEdge.occurrences[0].fromVertexId !== meshEdge.occurrences[1].toVertexId ||
    meshEdge.occurrences[0].toVertexId !== meshEdge.occurrences[1].fromVertexId
  ) {
    throw new Error(
      'Cannot bevel edge: Bevel needs a convex edge on a closed, consistently wound mesh',
    )
  }

  // Incident faces in document order; profile index 0 lies on the first.
  const incidentIds = [...meshEdge.faceIds].sort(
    (left, right) => faceOrder.get(left)! - faceOrder.get(right)!,
  )
  const firstFace = faceById.get(incidentIds[0])!
  const secondFace = faceById.get(incidentIds[1])!
  const firstOccurrence = meshEdge.occurrences.find((o) => o.faceId === firstFace.id)!
  const firstWalksAToB = firstOccurrence.fromVertexId === idA

  for (const face of [firstFace, secondFace]) {
    for (const vertexId of [idA, idB]) {
      const count = face.vertexIds.filter((candidate) => candidate === vertexId).length
      if (count !== 1) {
        throw new Error(
          `Cannot bevel edge: face "${face.id}" does not walk the selected edge exactly once`,
        )
      }
    }
  }

  const component = componentFaceIds(part, firstFace.id, adjacency)
  assertClosedComponent(component, adjacency)

  // End junctions: exactly three faces at each endpoint, the third being a
  // distinct end face shared by neither the edge nor the other end.
  const endFaceAt = (vertexId: string): Face => {
    const incident = adjacency.incidentFaceIdsByVertexId.get(vertexId) ?? []
    const incidentEdges = adjacency.incidentEdgesByVertexId.get(vertexId) ?? []
    if (incident.length !== 3 || incidentEdges.length !== 3) {
      throw new Error(
        `Cannot bevel edge: the end at "${vertexId}" is not a simple three-face junction`,
      )
    }
    const endId = incident.find((faceId) => faceId !== firstFace.id && faceId !== secondFace.id)
    if (endId === undefined || !incident.includes(firstFace.id) || !incident.includes(secondFace.id)) {
      throw new Error(
        `Cannot bevel edge: the end at "${vertexId}" is not a simple three-face junction`,
      )
    }
    const endFace = faceById.get(endId)!
    if (endFace.vertexIds.filter((candidate) => candidate === vertexId).length !== 1) {
      throw new Error(
        `Cannot bevel edge: end face "${endFace.id}" walks "${vertexId}" more than once`,
      )
    }
    return endFace
  }
  const endFaceAtA = endFaceAt(idA)
  const endFaceAtB = endFaceAt(idB)
  if (endFaceAtA.id === endFaceAtB.id) {
    throw new Error('Cannot bevel edge: both ends share one end face · the end topology is ambiguous')
  }

  // Planar convex incident and end faces (strict at the bevel corners).
  const strictAt = (face: Face, vertexId: string): Set<number> =>
    new Set([face.vertexIds.indexOf(vertexId)])
  const firstInfo = validatePlanarConvexFace(
    firstFace,
    cornersOf(firstFace, positions),
    new Set([firstFace.vertexIds.indexOf(idA), firstFace.vertexIds.indexOf(idB)]),
    'incident',
  )
  const secondInfo = validatePlanarConvexFace(
    secondFace,
    cornersOf(secondFace, positions),
    new Set([secondFace.vertexIds.indexOf(idA), secondFace.vertexIds.indexOf(idB)]),
    'incident',
  )
  const endInfoAtA = validatePlanarConvexFace(
    endFaceAtA,
    cornersOf(endFaceAtA, positions),
    strictAt(endFaceAtA, idA),
    'end',
  )
  const endInfoAtB = validatePlanarConvexFace(
    endFaceAtB,
    cornersOf(endFaceAtB, positions),
    strictAt(endFaceAtB, idB),
    'end',
  )

  // End-face neighbours of the endpoint must be the incident faces' other corners.
  const firstAdjacentAtA = neighborOtherThan(firstFace, idA, idB)
  const firstAdjacentAtB = neighborOtherThan(firstFace, idB, idA)
  const secondAdjacentAtA = neighborOtherThan(secondFace, idA, idB)
  const secondAdjacentAtB = neighborOtherThan(secondFace, idB, idA)

  const assertEndNeighbors = (
    endFace: Face,
    vertexId: string,
    expected: readonly [string, string],
  ): void => {
    const neighbors = loopNeighbors(endFace, vertexId)
    const matches =
      (neighbors[0] === expected[0] && neighbors[1] === expected[1]) ||
      (neighbors[0] === expected[1] && neighbors[1] === expected[0])
    if (!matches || expected[0] === expected[1]) {
      throw new Error(
        `Cannot bevel edge: end face "${endFace.id}" does not meet both incident faces at "${vertexId}"`,
      )
    }
  }
  assertEndNeighbors(endFaceAtA, idA, [firstAdjacentAtA, secondAdjacentAtA])
  assertEndNeighbors(endFaceAtB, idB, [firstAdjacentAtB, secondAdjacentAtB])

  // End planes must cut the swept rails transversely.
  const assertTransverse = (normal: Vec3, faceId: string, vertexId: string): void => {
    if (!(Math.abs(vecDot(edgeDir, normal)) > 1e-6)) {
      throw new Error(
        `Cannot bevel edge: end face "${faceId}" at "${vertexId}" is parallel to the bevel profile · its plane must intersect the bevel transversely`,
      )
    }
  }
  assertTransverse(endInfoAtA.normal, endFaceAtA.id, idA)
  assertTransverse(endInfoAtB.normal, endFaceAtB.id, idB)

  // Convex dihedral: face rays in the section, near-flat rejection, and the
  // chord midpoint must sit strictly inside both incident planes.
  if (vecDot(firstInfo.normal, secondInfo.normal) > 1 - 1e-6) {
    throw new Error('Cannot bevel edge: the edge is nearly flat · Bevel needs a convex crease')
  }
  const faceRay = (info: PlanarFaceInfo): Vec3 => {
    const centroid = info.corners.reduce(
      (sum, corner) => ({
        x: sum.x + corner.x / info.corners.length,
        y: sum.y + corner.y / info.corners.length,
        z: sum.z + corner.z / info.corners.length,
      }),
      { x: 0, y: 0, z: 0 },
    )
    const toCentroid = vecSub(centroid, midpoint)
    const perpendicular = vecSub(toCentroid, vecScale(edgeDir, vecDot(toCentroid, edgeDir)))
    const ray = vecNormalize(perpendicular)
    if (ray === null) {
      throw new Error('Cannot bevel edge: an incident face ray is degenerate')
    }
    return ray
  }
  const rayFirst = faceRay(firstInfo)
  const raySecond = faceRay(secondInfo)

  const chordMidpointUnit = vecScale(vecAdd(rayFirst, raySecond), 0.5)
  if (
    !(vecDot(chordMidpointUnit, firstInfo.normal) < -1e-9) ||
    !(vecDot(chordMidpointUnit, secondInfo.normal) < -1e-9)
  ) {
    throw new Error(
      'Cannot bevel edge: the edge is concave · Bevel needs a convex edge on a closed mesh',
    )
  }

  // Unit-width profile in the section perpendicular to the edge.
  const axisY = vecCross(edgeDir, rayFirst)
  const secondUnit = { x: vecDot(raySecond, rayFirst), y: vecDot(raySecond, axisY) }
  const unitProfile2D: { x: number; y: number }[] = []
  if (segments === 1) {
    unitProfile2D.push({ x: 1, y: 0 }, { ...secondUnit })
  } else {
    if (Math.abs(secondUnit.y) < 1e-9) {
      throw new Error('Cannot bevel edge: the edge is nearly flat · Bevel needs a convex crease')
    }
    // Centre on the perpendicular at (1, 0): x = 1, and on the line through
    // the second tangency point perpendicular to the second ray.
    const centerY = (1 - secondUnit.x) / secondUnit.y
    const center = { x: 1, y: centerY }
    const radius = Math.abs(centerY)
    if (!(radius > 1e-12)) {
      throw new Error('Cannot bevel edge: the bevel profile is degenerate')
    }
    const angle0 = Math.atan2(0 - centerY, 1 - center.x)
    const angle1 = Math.atan2(secondUnit.y - centerY, secondUnit.x - center.x)
    let sweep = angle1 - angle0
    while (sweep > Math.PI) sweep -= Math.PI * 2
    while (sweep <= -Math.PI) sweep += Math.PI * 2
    if (Math.abs(sweep) < 1e-9) {
      throw new Error('Cannot bevel edge: the bevel profile is degenerate')
    }
    for (let index = 0; index <= segments; index += 1) {
      if (index === 0) {
        unitProfile2D.push({ x: 1, y: 0 })
      } else if (index === segments) {
        unitProfile2D.push({ ...secondUnit })
      } else {
        const angle = angle0 + (sweep * index) / segments
        unitProfile2D.push({
          x: center.x + radius * Math.cos(angle),
          y: center.y + radius * Math.sin(angle),
        })
      }
    }
  }
  const unitOffsets: Vec3[] = unitProfile2D.map((point) =>
    vecAdd(vecScale(rayFirst, point.x), vecScale(axisY, point.y)),
  )
  // Every interior profile point must lie strictly inside both planes.
  for (let index = 1; index < unitOffsets.length - 1; index += 1) {
    const offset = unitOffsets[index]
    if (
      !(vecDot(offset, firstInfo.normal) < -1e-9) ||
      !(vecDot(offset, secondInfo.normal) < -1e-9)
    ) {
      throw new Error(
        'Cannot bevel edge: the bevel profile leaves the original convex wedge',
      )
    }
  }

  const railPointAt = (
    offset: Vec3,
    endPosition: Vec3,
    endNormal: Vec3,
  ): Vec3 => {
    const denominator = vecDot(edgeDir, endNormal)
    const base = vecAdd(midpoint, offset)
    const lambda = -vecDot(vecSub(base, endPosition), endNormal) / denominator
    return vecAdd(base, vecScale(edgeDir, lambda))
  }

  const extent = Math.max(
    firstInfo.extent,
    secondInfo.extent,
    endInfoAtA.extent,
    endInfoAtB.extent,
    edgeLength,
  )

  // Width bound, part 1: tangency points travel along the shared face/end
  // edges from the trimmed corners (parameter linear in the width).
  const unitAtA = unitOffsets.map((offset) => railPointAt(offset, posA, endInfoAtA.normal))
  const unitAtB = unitOffsets.map((offset) => railPointAt(offset, posB, endInfoAtB.normal))
  const lastIndex = unitOffsets.length - 1
  const tangencyBound = (
    unitPoint: Vec3,
    corner: Vec3,
    adjacentId: string,
    label: string,
  ): number => {
    const adjacent = positions.get(adjacentId)!
    const { parameter, distance } = lineParameter(unitPoint, corner, adjacent)
    if (!(parameter > 1e-9) || !(Number.isFinite(parameter))) {
      throw new Error(
        `Cannot bevel edge: the bevel does not fit at ${label} · the end topology is invalid for this trim`,
      )
    }
    if (!(distance <= extent * 1e-6)) {
      throw new Error(
        `Cannot bevel edge: the bevel does not fit at ${label} · the end topology is invalid for this trim`,
      )
    }
    return 1 / parameter
  }
  const overview = [
    tangencyBound(unitAtA[0], posA, firstAdjacentAtA, 'the first end face'),
    tangencyBound(unitAtB[0], posB, firstAdjacentAtB, 'the second end face'),
    tangencyBound(unitAtA[lastIndex], posA, secondAdjacentAtA, 'the first end face'),
    tangencyBound(unitAtB[lastIndex], posB, secondAdjacentAtB, 'the second end face'),
  ]

  // Width bound, part 2: tangency rays must stay inside the incident faces.
  const rayExitBound = (info: PlanarFaceInfo, ray: Vec3): number => {
    const project = faceProjection(info.normal)
    const points = info.corners.map(project)
    const origin = project(midpoint)
    const end = project(vecAdd(midpoint, ray))
    const direction = { x: end.x - origin.x, y: end.y - origin.y }
    const exit = rayExitParameter(points, origin, direction)
    if (!Number.isFinite(exit) || !(exit > 0)) {
      throw new Error('Cannot bevel edge: the bevel does not fit inside an incident face')
    }
    return exit
  }
  const maxWidth = Math.min(
    ...overview,
    rayExitBound(firstInfo, rayFirst),
    rayExitBound(secondInfo, raySecond),
  )
  if (!Number.isFinite(maxWidth) || !(maxWidth > 0)) {
    throw new Error('Cannot bevel edge: no positive bevel width fits this edge')
  }
  const suggestedWidth = maxWidth / 2

  if (enforceFit && !(width < maxWidth)) {
    throw new Error(
      `Cannot bevel edge: width ${width} would collapse a neighbouring face · reduce the width (largest fit is ${maxWidth})`,
    )
  }

  const offsets = unitOffsets.map((offset) => vecScale(offset, width))
  const positionsAtA = offsets.map((offset) => railPointAt(offset, posA, endInfoAtA.normal))
  const positionsAtB = offsets.map((offset) => railPointAt(offset, posB, endInfoAtB.normal))

  if (enforceFit) {
    // Collapse guard: new points must stay clear of every involved corner.
    // (Skipped for width-limit probes at unit width, where tangency points
    // legitimately land on the corners they bound against.)
    const involvedCorners = [
      posA,
      posB,
      ...[firstAdjacentAtA, firstAdjacentAtB, secondAdjacentAtA, secondAdjacentAtB].map(
        (vertexId) => positions.get(vertexId)!,
      ),
    ]
    const separationTolerance = extent * 1e-12
    for (const point of [...positionsAtA, ...positionsAtB]) {
      for (const corner of involvedCorners) {
        if (vecLength(vecSub(point, corner)) <= separationTolerance) {
          throw new Error('Cannot bevel edge: the bevel would collapse a neighbouring face')
        }
      }
    }
    // Interior arc points must lie inside their end faces (endpoints lie on
    // the shared boundary edges by construction and are bounded above).
    const assertArcInside = (
      arcPoints: readonly Vec3[],
      info: PlanarFaceInfo,
      faceId: string,
    ): void => {
      const project = faceProjection(info.normal)
      const loop = info.corners.map(project)
      const loopExtent = info.extent
      for (let index = 1; index < arcPoints.length - 1; index += 1) {
        const projected = project(arcPoints[index])
        if (!pointInConvexLoopInclusive(loop, projected, loopExtent * loopExtent * 1e-9)) {
          throw new Error(
            `Cannot bevel edge: the bevel arc leaves end face "${faceId}" · reduce the width`,
          )
        }
      }
    }
    assertArcInside(positionsAtA, endInfoAtA, endFaceAtA.id)
    assertArcInside(positionsAtB, endInfoAtB, endFaceAtB.id)
  }

  // Affine paint validation for every retained loop before ids are claimed.
  const evaluators = new Map<string, UvEvaluator | null>([
    [firstFace.id, fitAffineUvMap(document, firstFace, firstInfo.corners, firstInfo.normal)],
    [secondFace.id, fitAffineUvMap(document, secondFace, secondInfo.corners, secondInfo.normal)],
    [endFaceAtA.id, fitAffineUvMap(document, endFaceAtA, endInfoAtA.corners, endInfoAtA.normal)],
    [endFaceAtB.id, fitAffineUvMap(document, endFaceAtB, endInfoAtB.corners, endInfoAtB.normal)],
  ])
  const normals = new Map<string, Vec3>([
    [firstFace.id, firstInfo.normal],
    [secondFace.id, secondInfo.normal],
    [endFaceAtA.id, endInfoAtA.normal],
    [endFaceAtB.id, endInfoAtB.normal],
  ])

  const takenVertexIds = collectIds(document, 'vertex')
  const takenFaceIds = collectIds(document, 'face')
  const newVertexIdsAtA = positionsAtA.map((_, index) =>
    claimId(`${idA}-bevel-${index}`, takenVertexIds),
  )
  const newVertexIdsAtB = positionsAtB.map((_, index) =>
    claimId(`${idB}-bevel-${index}`, takenVertexIds),
  )
  const stripFaceIds = Array.from({ length: segments }, (_, index) =>
    claimId(`${firstFace.id}-bevel-strip-${index}`, takenFaceIds),
  )

  const positionByNewVertexId = new Map<string, Vec3>()
  newVertexIdsAtA.forEach((vertexId, index) =>
    positionByNewVertexId.set(vertexId, positionsAtA[index]),
  )
  newVertexIdsAtB.forEach((vertexId, index) =>
    positionByNewVertexId.set(vertexId, positionsAtB[index]),
  )

  const preview: BevelEdgePreview = {
    partId,
    vertexIds: [idA, idB],
    width,
    segments,
    incidentFaceIds: [firstFace.id, secondFace.id],
    endFaceIds: [endFaceAtA.id, endFaceAtB.id],
    newVertexIdsAtA,
    newVertexIdsAtB,
    newVertexPositionsAtA: positionsAtA,
    newVertexPositionsAtB: positionsAtB,
    sectionPositions: offsets.map((offset) => vecAdd(midpoint, offset)),
    stripFaceIds,
    maxWidth,
    suggestedWidth,
  }

  return {
    preview,
    part,
    vertexIds: [idA, idB],
    firstFace,
    secondFace,
    endFaceAtA,
    endFaceAtB,
    firstWalksAToB,
    firstAdjacentAtA,
    firstAdjacentAtB,
    positionsAtA,
    positionsAtB,
    positionByNewVertexId,
    evaluators,
    normals,
    componentSize: component.size,
    extent,
  }
}

/**
 * Non-throwing preflight for the Shape dock preview. The preview reports the
 * rails, arcs, the largest fitting width, and whether geometry and affine
 * maps qualify; committing re-runs the same checks against the then-current
 * snapshot and allocates the strip paint atomically.
 */
export function probeBevelEdge(
  document: ProjectDocument,
  partId: string,
  vertexIds: readonly string[],
  width: number,
  segments: BevelSegments,
): BevelEdgeProbe {
  try {
    const plan = planBevel(document, partId, vertexIds, width, segments, true)
    return { ok: true, preview: plan.preview }
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : 'Bevel Edge is not available for this edge',
    }
  }
}

/** Analytic width bound for an eligible edge; null when no width fits. */
export function bevelWidthLimits(
  document: ProjectDocument,
  partId: string,
  vertexIds: readonly string[],
): BevelWidthLimits | null {
  try {
    const plan = planBevel(document, partId, vertexIds, 1, 1, false)
    return {
      maxWidth: plan.preview.maxWidth,
      suggestedWidth: plan.preview.suggestedWidth,
    }
  } catch {
    return null
  }
}

/**
 * Verify one affected candidate loop emits every boundary span, with no
 * degenerate or flipped triangle, through the shared triangulation.
 */
function validateCandidateFace(
  face: Face,
  positions: ReadonlyMap<string, Vec3>,
  extent: number,
): void {
  const corners = face.vertexIds.map((vertexId) => positions.get(vertexId)!)
  const faceExtent = patchExtent(corners)
  const scale = faceExtent > 0 ? faceExtent : extent
  const normal = faceNormal(corners, scale * scale * 1e-12)
  if (normal === null) {
    throw new Error(`Cannot bevel edge: the bevel would collapse face "${face.id}"`)
  }
  const triangles = triangulateFace(corners, normal)
  if (triangles.length === 0) {
    throw new Error(`Cannot bevel edge: the bevel would collapse face "${face.id}"`)
  }
  const areaTolerance = scale * scale * 1e-12
  const directedSpans = new Set<string>()
  for (const [a, b, c] of triangles) {
    const cross = vecCross(vecSub(corners[b], corners[a]), vecSub(corners[c], corners[a]))
    if (vecLength(cross) <= areaTolerance) {
      throw new Error(`Cannot bevel edge: the bevel would collapse face "${face.id}"`)
    }
    if (vecDot(cross, normal) <= 0) {
      throw new Error(`Cannot bevel edge: the bevel would flip face "${face.id}"`)
    }
    directedSpans.add(`${a}->${b}`)
    directedSpans.add(`${b}->${c}`)
    directedSpans.add(`${c}->${a}`)
  }
  for (let index = 0; index < face.vertexIds.length; index += 1) {
    const next = (index + 1) % face.vertexIds.length
    if (!directedSpans.has(`${index}->${next}`)) {
      throw new Error(
        `Cannot bevel edge: triangulation does not cover the boundary of face "${face.id}"`,
      )
    }
  }
}

type Point2 = { x: number; y: number }

function orientation2(a: Point2, b: Point2, c: Point2): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}

function onSegment2(a: Point2, b: Point2, c: Point2): boolean {
  return (
    Math.min(a.x, c.x) - 1e-12 <= b.x &&
    b.x <= Math.max(a.x, c.x) + 1e-12 &&
    Math.min(a.y, c.y) - 1e-12 <= b.y &&
    b.y <= Math.max(a.y, c.y) + 1e-12
  )
}

function segmentsIntersect2(a: Point2, b: Point2, c: Point2, d: Point2): boolean {
  const o1 = orientation2(a, b, c)
  const o2 = orientation2(a, b, d)
  const o3 = orientation2(c, d, a)
  const o4 = orientation2(c, d, b)
  if (o1 === 0 && onSegment2(a, c, b)) return true
  if (o2 === 0 && onSegment2(a, d, b)) return true
  if (o3 === 0 && onSegment2(c, a, d)) return true
  if (o4 === 0 && onSegment2(c, b, d)) return true
  return (o1 > 0) !== (o2 > 0) && (o3 > 0) !== (o4 > 0)
}

/** Reject a candidate loop whose projected boundary crosses itself. */
function assertSimpleLoop(face: Face, positions: ReadonlyMap<string, Vec3>): void {
  const corners = face.vertexIds.map((vertexId) => positions.get(vertexId)!)
  const normal = faceNormal(corners, patchExtent(corners) ** 2 * 1e-12)
  if (normal === null) {
    throw new Error(`Cannot bevel edge: the bevel would collapse face "${face.id}"`)
  }
  const points = corners.map(faceProjection(normal))
  const count = points.length
  for (let i = 0; i < count; i += 1) {
    for (let j = i + 1; j < count; j += 1) {
      const adjacent =
        j === i + 1 || (i === 0 && j === count - 1)
      if (adjacent) {
        continue
      }
      if (
        segmentsIntersect2(
          points[i],
          points[(i + 1) % count],
          points[j],
          points[(j + 1) % count],
        )
      ) {
        throw new Error(
          `Cannot bevel edge: the bevel would fold face "${face.id}" outside its original boundary`,
        )
      }
    }
  }
}

/**
 * Bevel one convex edge of a closed mesh: trim both incident faces to their
 * tangency rails, trade each end face corner for the profile arc, insert
 * the strip faces, retain affine paint on every kept loop, and allocate
 * fresh paint regions for the strips. Throws before returning anything on
 * invalid topology, geometry, widths, non-affine UV maps, or allocation
 * failure, leaving the input document untouched.
 */
export function bevelEdge(
  document: ProjectDocument,
  partId: string,
  vertexIds: readonly string[],
  width: number,
  segments: BevelSegments,
): BevelEdgeResult {
  const plan = planBevel(document, partId, vertexIds, width, segments, true)
  const {
    part,
    firstFace,
    secondFace,
    endFaceAtA,
    endFaceAtB,
    firstWalksAToB,
    firstAdjacentAtA,
    firstAdjacentAtB,
  } = plan
  const preview = plan.preview
  const [idA, idB] = plan.vertexIds
  const lastIndex = segments

  const rebuildRetained = (
    face: Face,
    replacements: ReadonlyMap<string, readonly string[]>,
  ): Face => {
    const mapped = face.textureId !== null && face.uvs !== null
    const evaluator = plan.evaluators.get(face.id) ?? null
    const nextVertexIds: string[] = []
    const nextUvs: Uv[] = []
    for (let index = 0; index < face.vertexIds.length; index += 1) {
      const vertexId = face.vertexIds[index]
      const replacement = replacements.get(vertexId)
      if (replacement !== undefined) {
        for (const newVertexId of replacement) {
          nextVertexIds.push(newVertexId)
          if (mapped) {
            nextUvs.push(evaluator!(plan.positionByNewVertexId.get(newVertexId)!))
          }
        }
      } else {
        nextVertexIds.push(vertexId)
        if (mapped) {
          nextUvs.push(face.uvs![index])
        }
      }
    }
    return mapped
      ? { ...face, vertexIds: nextVertexIds, uvs: nextUvs }
      : { ...face, vertexIds: nextVertexIds, uvs: null }
  }

  const arcAtAFor = (endFace: Face): string[] => {
    const predecessor = loopNeighbors(endFace, idA)[0]
    const forward = predecessor === firstAdjacentAtA
    const ids = [...preview.newVertexIdsAtA]
    return forward ? ids : ids.reverse()
  }
  const arcAtBFor = (endFace: Face): string[] => {
    const predecessor = loopNeighbors(endFace, idB)[0]
    const forward = predecessor === firstAdjacentAtB
    const ids = [...preview.newVertexIdsAtB]
    return forward ? ids : ids.reverse()
  }

  const retainedFirst = rebuildRetained(
    firstFace,
    new Map<string, readonly string[]>([
      [idA, [preview.newVertexIdsAtA[0]]],
      [idB, [preview.newVertexIdsAtB[0]]],
    ]),
  )
  const retainedSecond = rebuildRetained(
    secondFace,
    new Map<string, readonly string[]>([
      [idA, [preview.newVertexIdsAtA[lastIndex]]],
      [idB, [preview.newVertexIdsAtB[lastIndex]]],
    ]),
  )
  const retainedEndAtA = rebuildRetained(
    endFaceAtA,
    new Map<string, readonly string[]>([[idA, arcAtAFor(endFaceAtA)]]),
  )
  const retainedEndAtB = rebuildRetained(
    endFaceAtB,
    new Map<string, readonly string[]>([[idB, arcAtBFor(endFaceAtB)]]),
  )

  // Strip winding is forced by the first incident face's retained rail
  // traversal; consecutive strips then oppose each other on shared rails.
  const stripFaces: Face[] = []
  for (let index = 0; index < segments; index += 1) {
    const atA = preview.newVertexIdsAtA
    const atB = preview.newVertexIdsAtB
    const vertexIdsForStrip = firstWalksAToB
      ? [atB[index], atA[index], atA[index + 1], atB[index + 1]]
      : [atA[index], atB[index], atB[index + 1], atA[index + 1]]
    stripFaces.push({
      id: preview.stripFaceIds[index],
      vertexIds: vertexIdsForStrip,
      baseColor: firstFace.baseColor,
      textureId: null,
      slot: null,
      uvs: null,
      ...(segments > 1 ? { smoothShading: true as const } : {}),
    })
  }

  const retainedById = new Map<string, Face>([
    [firstFace.id, retainedFirst],
    [secondFace.id, retainedSecond],
    [endFaceAtA.id, retainedEndAtA],
    [endFaceAtB.id, retainedEndAtB],
  ])
  const faces: Face[] = []
  for (const face of part.mesh.faces) {
    faces.push(retainedById.get(face.id) ?? face)
  }
  faces.push(...stripFaces)

  const removed = new Set([idA, idB])
  const newVertices: MeshVertex[] = [
    ...preview.newVertexIdsAtA.map((vertexId, index) => ({
      id: vertexId,
      position: preview.newVertexPositionsAtA[index],
    })),
    ...preview.newVertexIdsAtB.map((vertexId, index) => ({
      id: vertexId,
      position: preview.newVertexPositionsAtB[index],
    })),
  ]
  const candidatePart: PartRecord = {
    ...part,
    mesh: {
      vertices: [
        ...part.mesh.vertices.filter((vertex) => !removed.has(vertex.id)),
        ...newVertices,
      ],
      faces,
    },
  }
  const candidateDocument: ProjectDocument = {
    ...document,
    parts: document.parts.map((candidate) =>
      candidate.id === part.id ? candidatePart : candidate,
    ),
  }

  // Endpoint vertices must be fully retired by the four retained loops.
  const stillUsed = new Set(faces.flatMap((face) => face.vertexIds))
  if (stillUsed.has(idA) || stillUsed.has(idB)) {
    throw new Error('Cannot bevel edge: an endpoint vertex survives the trim')
  }

  const candidatePositions = vertexPositions(candidatePart)
  const affectedFaces = [retainedFirst, retainedSecond, retainedEndAtA, retainedEndAtB, ...stripFaces]
  for (const face of affectedFaces) {
    validateCandidateFace(face, candidatePositions, plan.extent)
    assertSimpleLoop(face, candidatePositions)
  }
  // Retained loops keep their original outward orientation.
  for (const face of [retainedFirst, retainedSecond, retainedEndAtA, retainedEndAtB]) {
    const corners = face.vertexIds.map((vertexId) => candidatePositions.get(vertexId)!)
    const normal = faceNormal(corners, patchExtent(corners) ** 2 * 1e-12)
    const originalNormal = plan.normals.get(face.id)!
    if (normal === null || vecDot(normal, originalNormal) <= 0) {
      throw new Error(`Cannot bevel edge: the bevel would flip face "${face.id}"`)
    }
  }

  // The bevelled component must stay closed and consistently wound, with
  // exactly the original component plus the new strip faces.
  const candidateAdjacency = buildMeshAdjacency(candidatePart.mesh)
  const candidateComponent = componentFaceIds(
    candidatePart,
    preview.stripFaceIds[0],
    candidateAdjacency,
  )
  assertClosedComponent(candidateComponent, candidateAdjacency)
  if (candidateComponent.size !== plan.componentSize + segments) {
    throw new Error('Cannot bevel edge: the bevel would break the closed surface')
  }

  // Atomic strip allocation: the shared allocator validates every strip
  // projection before building, and its result is published only whole.
  const allocated = allocateUv(candidateDocument, partId, preview.stripFaceIds)
  assertValidProjectDocument(allocated.document)

  return {
    document: allocated.document,
    partId,
    vertexIds: plan.vertexIds,
    incidentFaceIds: preview.incidentFaceIds,
    endFaceIds: preview.endFaceIds,
    stripFaceIds: [...preview.stripFaceIds],
    newVertexIds: [...preview.newVertexIdsAtA, ...preview.newVertexIdsAtB],
    width,
    segments,
    allocations: allocated.allocations,
  }
}

/** Session-compatible edit for {@link bevelEdge}. */
export function bevelEdgeEdit(
  partId: string,
  vertexIds: readonly string[],
  width: number,
  segments: BevelSegments,
): DocumentEdit {
  return (document) => bevelEdge(document, partId, vertexIds, width, segments).document
}
