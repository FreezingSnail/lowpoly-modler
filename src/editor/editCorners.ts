/**
 * Shape-mode geometry edits that move corners without changing mesh identity.
 *
 * These edits only rewrite `MeshVertex.position` values. Vertex ids, ordered
 * face corners, per-corner UVs, face ids, and texture bytes are carried over
 * untouched, so painted regions follow the reshaped surface and face picking
 * keeps resolving to the same editable face.
 *
 * Both operations receive a committed snapshot and return a new snapshot. All
 * targets and numeric inputs are checked before the replacement document is
 * built, so a malformed request throws instead of publishing a partial edit.
 */

import type {
  MeshVertex,
  PartRecord,
  ProjectDocument,
  Vec3,
} from './document'
import type { DocumentEdit } from './session'
import { faceProjection, triangulateFace } from './faceGeometry'
import {
  buildMeshAdjacency,
  canonicalEdgeVertexIds,
  findMeshEdge,
  probeSelectedEdge,
} from './meshAdjacency'

function requireFiniteNumber(value: number, label: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`)
  }
}

function requireFiniteVec3(value: Vec3, label: string): void {
  if (value === null || typeof value !== 'object') {
    throw new Error(`${label} must be an { x, y, z } object`)
  }

  for (const axis of ['x', 'y', 'z'] as const) {
    requireFiniteNumber(value[axis], `${label}.${axis}`)
  }
}

function requirePart(
  document: ProjectDocument,
  partId: string,
): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`Cannot edit unknown part "${partId}"`)
  }
  return part
}

function vertexIndex(part: PartRecord): Map<string, MeshVertex> {
  return new Map(part.mesh.vertices.map((vertex) => [vertex.id, vertex]))
}

/** Replace one part record, leaving every other part and texture untouched. */
function replacePart(
  document: ProjectDocument,
  part: PartRecord,
  vertices: MeshVertex[],
): ProjectDocument {
  const nextPart: PartRecord = {
    ...part,
    mesh: { ...part.mesh, vertices },
  }

  return {
    ...document,
    parts: document.parts.map((candidate) =>
      candidate.id === part.id ? nextPart : candidate,
    ),
  }
}

/**
 * Translate the selected vertices of one part by a local-space delta.
 *
 * Selection rules: at least one id, no duplicates, and every id must exist in
 * the target part. Only the selected vertices move; all face loops, UVs, and
 * other parts keep their existing records.
 */
export function translateVertices(
  document: ProjectDocument,
  partId: string,
  vertexIds: readonly string[],
  delta: Vec3,
): ProjectDocument {
  const part = requirePart(document, partId)

  if (vertexIds.length === 0) {
    throw new Error('Cannot translate an empty vertex selection')
  }

  const selected = new Set(vertexIds)
  if (selected.size !== vertexIds.length) {
    throw new Error('Cannot translate duplicate vertex ids')
  }

  requireFiniteVec3(delta, 'vertex delta')

  const byId = vertexIndex(part)
  for (const vertexId of selected) {
    if (!byId.has(vertexId)) {
      throw new Error(
        `Cannot translate unknown vertex "${vertexId}" in part "${partId}"`,
      )
    }
  }

  const vertices = part.mesh.vertices.map((vertex) => {
    if (!selected.has(vertex.id)) {
      return vertex
    }

    const position: Vec3 = {
      x: vertex.position.x + delta.x,
      y: vertex.position.y + delta.y,
      z: vertex.position.z + delta.z,
    }
    requireFiniteVec3(position, `translated vertex "${vertex.id}"`)
    return { ...vertex, position }
  })

  return replacePart(document, part, vertices)
}

export type ProportionalVertexOptions = {
  /** Part-local influence radius. */
  radius: number
  /** Reflect displacement and influence across the part-local X=0 plane. */
  symmetry?: boolean
}

export type ProportionalVertexResult = {
  document: ProjectDocument
  unmatchedSymmetryVertexIds: readonly string[]
}

/**
 * Move selected vertices and their connected neighborhood with smooth radial
 * falloff. Distances are measured over mesh edges, so disconnected islands
 * never enter the edit. Optional local X symmetry mirrors each influence and
 * displacement; unmatched reflected vertices are returned for preview UI.
 */
export function moveVerticesProportionally(
  document: ProjectDocument,
  partId: string,
  vertexIds: readonly string[],
  delta: Vec3,
  options: ProportionalVertexOptions,
): ProportionalVertexResult {
  const part = requirePart(document, partId)
  if (vertexIds.length === 0) throw new Error('Cannot move an empty vertex selection')
  const selected = new Set(vertexIds)
  if (selected.size !== vertexIds.length) throw new Error('Cannot move duplicate vertex ids')
  requireFiniteVec3(delta, 'vertex delta')
  requireFiniteNumber(options.radius, 'falloff radius')
  if (options.radius <= 0) throw new Error('falloff radius must be greater than zero')
  const byId = vertexIndex(part)
  for (const id of selected) if (!byId.has(id)) throw new Error(`Cannot move unknown vertex "${id}" in part "${partId}"`)

  const neighbors = new Map<string, Set<string>>()
  for (const face of part.mesh.faces) for (let i = 0; i < face.vertexIds.length; i += 1) {
    const a = face.vertexIds[i], b = face.vertexIds[(i + 1) % face.vertexIds.length]
    if (!byId.has(a) || !byId.has(b)) continue
    neighbors.set(a, (neighbors.get(a) ?? new Set()).add(b))
    neighbors.set(b, (neighbors.get(b) ?? new Set()).add(a))
  }
  const distances = new Map<string, number>()
  const pending: Array<[string, number]> = [...selected].map((id) => [id, 0])
  while (pending.length) {
    const [id, distance] = pending.shift()!
    if ((distances.get(id) ?? Infinity) <= distance) continue
    distances.set(id, distance)
    for (const next of neighbors.get(id) ?? []) {
      const a = byId.get(id)!.position, b = byId.get(next)!.position
      const nextDistance = distance + Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
      if (nextDistance <= options.radius && nextDistance < (distances.get(next) ?? Infinity)) pending.push([next, nextDistance])
    }
  }
  const falloff = (distance: number): number => {
    const t = Math.max(0, Math.min(1, 1 - distance / options.radius))
    return t * t * (3 - 2 * t)
  }
  const weights = new Map([...distances].map(([id, d]) => [id, falloff(d)]))
  const unmatched: string[] = []
  const xDirection = new Map<string, number>()
  if (options.symmetry) {
    const tolerance = Math.min(1e-5, Math.max(options.radius * 1e-6, 1e-9))
    for (const [id, weight] of [...weights]) {
      if (weight <= 0) continue
      const p = byId.get(id)!.position
      if (Math.abs(p.x) <= tolerance) {
        xDirection.set(id, 0)
        continue
      }
      const match = part.mesh.vertices.find((v) => Math.abs(v.position.x + p.x) <= tolerance && Math.abs(v.position.y - p.y) <= tolerance && Math.abs(v.position.z - p.z) <= tolerance)
      if (match === undefined) unmatched.push(id)
      else if (!xDirection.has(id)) {
        // When the falloff crosses the midline, the nearer seed drives
        // both sides. Ties use selection order, including a two-sided pick.
        const opposite = weights.get(match.id) ?? 0
        const sign = opposite > weight ? -1 : 1
        xDirection.set(id, sign)
        xDirection.set(match.id, -sign)
        weights.set(id, Math.max(weight, opposite))
        weights.set(match.id, Math.max(weight, opposite))
      }
    }
  }
  const vertices = part.mesh.vertices.map((vertex) => {
    const weight = weights.get(vertex.id) ?? 0
    if (weight === 0) return vertex
    const position: Vec3 = {
      x: vertex.position.x + delta.x * weight * (xDirection.get(vertex.id) ?? 1),
      y: vertex.position.y + delta.y * weight,
      z: vertex.position.z + delta.z * weight,
    }
    requireFiniteVec3(position, `proportionally moved vertex "${vertex.id}"`)
    return { ...vertex, position }
  })
  return { document: replacePart(document, part, vertices), unmatchedSymmetryVertexIds: unmatched }
}

export function moveVerticesProportionallyEdit(
  partId: string, vertexIds: readonly string[], delta: Vec3, options: ProportionalVertexOptions,
): DocumentEdit {
  return (document) => moveVerticesProportionally(document, partId, vertexIds, delta, options).document
}

/**
 * Scale the corners of one selected cap around the cap's centroid.
 *
 * `scale` is a positive uniform factor in part-local space: values below one
 * shrink the cap, values above one grow it. Only vertices referenced by the
 * face move, so a cylinder's opposite cap keeps its exact position. Face ids,
 * corner order, UVs, and texture bytes are preserved.
 */
export function resizeCap(
  document: ProjectDocument,
  partId: string,
  faceId: string,
  scale: number,
): ProjectDocument {
  const part = requirePart(document, partId)

  requireFiniteNumber(scale, 'cap scale')
  if (scale <= 0) {
    throw new Error('cap scale must be greater than zero')
  }

  const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
  if (face === undefined) {
    throw new Error(
      `Cannot resize unknown face "${faceId}" in part "${partId}"`,
    )
  }

  if (face.vertexIds.length < 3) {
    throw new Error(`Cannot resize face "${faceId}" with fewer than three corners`)
  }

  const corners = new Set(face.vertexIds)
  const byId = vertexIndex(part)
  for (const vertexId of corners) {
    if (!byId.has(vertexId)) {
      throw new Error(
        `Cannot resize face "${faceId}": unknown corner vertex "${vertexId}"`,
      )
    }
  }

  let centerX = 0
  let centerY = 0
  let centerZ = 0
  for (const vertexId of corners) {
    const position = byId.get(vertexId)!.position
    centerX += position.x
    centerY += position.y
    centerZ += position.z
  }
  const count = corners.size
  centerX /= count
  centerY /= count
  centerZ /= count

  const vertices = part.mesh.vertices.map((vertex) => {
    if (!corners.has(vertex.id)) {
      return vertex
    }

    const position: Vec3 = {
      x: centerX + (vertex.position.x - centerX) * scale,
      y: centerY + (vertex.position.y - centerY) * scale,
      z: centerZ + (vertex.position.z - centerZ) * scale,
    }
    requireFiniteVec3(position, `resized vertex "${vertex.id}"`)
    return { ...vertex, position }
  })

  return replacePart(document, part, vertices)
}

type VecOps = {
  sub: (a: Vec3, b: Vec3) => Vec3
  add: (a: Vec3, b: Vec3) => Vec3
  scale: (a: Vec3, factor: number) => Vec3
  dot: (a: Vec3, b: Vec3) => number
  cross: (a: Vec3, b: Vec3) => Vec3
  length: (a: Vec3) => number
}

const vec: VecOps = {
  sub: (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z }),
  add: (a, b) => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z }),
  scale: (a, factor) => ({ x: a.x * factor, y: a.y * factor, z: a.z * factor }),
  dot: (a, b) => a.x * b.x + a.y * b.y + a.z * b.z,
  cross: (a, b) => ({
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  }),
  length: (a) => Math.hypot(a.x, a.y, a.z),
}

/** Unnormalised Newell area vector; magnitude is twice the polygon area. */
function newellVector(corners: readonly Vec3[]): Vec3 {
  let x = 0
  let y = 0
  let z = 0
  for (let index = 0; index < corners.length; index += 1) {
    const a = corners[index]
    const b = corners[(index + 1) % corners.length]
    x += (a.y - b.y) * (a.z + b.z)
    y += (a.z - b.z) * (a.x + b.x)
    z += (a.x - b.x) * (a.y + b.y)
  }
  return { x, y, z }
}

function cross2(
  a: { x: number; y: number },
  b: { x: number; y: number },
  c: { x: number; y: number },
): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}

/** Inclusive segment intersection in 2D, with a scale-relative tolerance. */
function segmentsIntersect(
  a: { x: number; y: number },
  b: { x: number; y: number },
  c: { x: number; y: number },
  d: { x: number; y: number },
  epsilon: number,
): boolean {
  const d1 = cross2(c, d, a)
  const d2 = cross2(c, d, b)
  const d3 = cross2(a, b, c)
  const d4 = cross2(a, b, d)
  const sign = (value: number): number =>
    value > epsilon ? 1 : value < -epsilon ? -1 : 0
  const s1 = sign(d1)
  const s2 = sign(d2)
  const s3 = sign(d3)
  const s4 = sign(d4)
  if (s1 * s2 < 0 && s3 * s4 < 0) {
    return true
  }
  const onSegment = (
    p: { x: number; y: number },
    q: { x: number; y: number },
    r: { x: number; y: number },
  ): boolean =>
    Math.min(p.x, r.x) - epsilon <= q.x &&
    q.x <= Math.max(p.x, r.x) + epsilon &&
    Math.min(p.y, r.y) - epsilon <= q.y &&
    q.y <= Math.max(p.y, r.y) + epsilon
  if (s1 === 0 && onSegment(c, a, d)) return true
  if (s2 === 0 && onSegment(c, b, d)) return true
  if (s3 === 0 && onSegment(a, c, b)) return true
  if (s4 === 0 && onSegment(a, d, b)) return true
  return false
}

/**
 * Validate every face touching a moved endpoint against its pre-edit shape.
 * The neighborhood may go nonplanar, but it must stay a simple loop whose
 * pre-edit triangles keep their orientation and nonzero area.
 */
function validateResizedNeighborhood(
  part: PartRecord,
  affectedFaceIds: readonly string[],
  moved: ReadonlyMap<string, Vec3>,
  lengthTolerance: number,
  areaTolerance: number,
): void {
  const positions = new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
  )
  const afterPosition = (vertexId: string): Vec3 =>
    moved.get(vertexId) ?? positions.get(vertexId)!

  for (const faceId of affectedFaceIds) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)!
    const before = face.vertexIds.map((vertexId) => positions.get(vertexId)!)
    const after = face.vertexIds.map(afterPosition)

    // Distinct corners must not land on top of each other.
    for (let i = 0; i < after.length; i += 1) {
      for (let j = i + 1; j < after.length; j += 1) {
        if (face.vertexIds[i] === face.vertexIds[j]) continue
        if (vec.length(vec.sub(after[i], after[j])) <= lengthTolerance) {
          throw new Error(
            `Cannot resize edge: it would collapse face "${faceId}"`,
          )
        }
      }
    }

    const beforeArea = newellVector(before)
    const afterArea = newellVector(after)
    const beforeMagnitude = vec.length(beforeArea)
    const afterMagnitude = vec.length(afterArea)
    if (beforeMagnitude <= areaTolerance || afterMagnitude <= areaTolerance) {
      throw new Error(`Cannot resize edge: it would collapse face "${faceId}"`)
    }
    const afterNormal: Vec3 = vec.scale(afterArea, 1 / afterMagnitude)
    const beforeNormal: Vec3 = vec.scale(beforeArea, 1 / beforeMagnitude)

    // The projected loop must stay simple (nonadjacent spans never touch).
    const projected = after.map(faceProjection(afterNormal))
    const pointTolerance = lengthTolerance
    const turnTolerance = areaTolerance
    const count = projected.length
    for (let i = 0; i < count; i += 1) {
      const a = projected[i]
      const b = projected[(i + 1) % count]
      for (let j = i + 1; j < count; j += 1) {
        const c = projected[j]
        const d = projected[(j + 1) % count]
        const adjacent =
          (i + 1) % count === j || (j + 1) % count === i
        if (!adjacent) {
          if (segmentsIntersect(a, b, c, d, turnTolerance)) {
            throw new Error(
              `Cannot resize edge: it would make face "${faceId}" self-crossing`,
            )
          }
          continue
        }
        // Adjacent spans may continue straight, never spike back on
        // themselves: shared point b (or d), the other ends on opposite
        // sides of it along the same line.
        const shared = (i + 1) % count === j ? b : a
        const firstStart = (i + 1) % count === j ? a : b
        const secondEnd = (i + 1) % count === j ? d : c
        const turn = cross2(firstStart, shared, secondEnd)
        const backtrack =
          (secondEnd.x - shared.x) * (shared.x - firstStart.x) +
            (secondEnd.y - shared.y) * (shared.y - firstStart.y)
        const firstLength = Math.hypot(
          shared.x - firstStart.x,
          shared.y - firstStart.y,
        )
        const secondLength = Math.hypot(
          secondEnd.x - shared.x,
          secondEnd.y - shared.y,
        )
        if (
          Math.abs(turn) <= turnTolerance &&
          backtrack < -pointTolerance * Math.min(firstLength, secondLength) &&
          firstLength > lengthTolerance &&
          secondLength > lengthTolerance
        ) {
          throw new Error(
            `Cannot resize edge: it would make face "${faceId}" self-crossing`,
          )
        }
      }
    }

    // Each pre-edit triangle must keep positive area and its orientation.
    const triangles = triangulateFace(before, beforeNormal)
    if (triangles.length === 0) {
      throw new Error(`Cannot resize edge: it would collapse face "${faceId}"`)
    }
    for (const [ia, ib, ic] of triangles) {
      const beforeCross = vec.cross(
        vec.sub(before[ib], before[ia]),
        vec.sub(before[ic], before[ia]),
      )
      const afterCross = vec.cross(
        vec.sub(after[ib], after[ia]),
        vec.sub(after[ic], after[ia]),
      )
      if (vec.length(afterCross) <= areaTolerance) {
        throw new Error(
          `Cannot resize edge: it would collapse face "${faceId}"`,
        )
      }
      if (vec.dot(beforeCross, afterCross) <= 0) {
        throw new Error(
          `Cannot resize edge: it would flip face "${faceId}"`,
        )
      }
    }
  }
}

export type SelectedEdgeLengthProbe =
  | {
      readonly ok: true
      readonly vertexIds: readonly [string, string]
      readonly currentLength: number
      readonly midpoint: Vec3
    }
  | { readonly ok: false; readonly reason: string }

/**
 * Non-throwing preflight for the Shape dock: resolve the point selection to
 * one edge and report its current part-local length, or the reason it is
 * not resizable yet. Geometry validation still runs at commit time.
 */
export function probeSelectedEdgeLength(
  document: ProjectDocument,
  partId: string,
  vertexIds: readonly string[],
): SelectedEdgeLengthProbe {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    return { ok: false, reason: 'Select a part to resize an edge' }
  }
  const probe = probeSelectedEdge(part.mesh, vertexIds)
  if (!probe.ok) {
    return probe
  }
  const byId = vertexIndex(part)
  const first = byId.get(probe.vertexIds[0])
  const second = byId.get(probe.vertexIds[1])
  if (first === undefined || second === undefined) {
    return { ok: false, reason: 'Select two points on one edge' }
  }
  const currentLength = vec.length(vec.sub(second.position, first.position))
  return {
    ok: true,
    vertexIds: probe.vertexIds,
    currentLength,
    midpoint: vec.scale(vec.add(first.position, second.position), 0.5),
  }
}

/** Current part-local length of the edge two selected points form. */
export function selectedEdgeLength(
  document: ProjectDocument,
  partId: string,
  vertexIds: readonly string[],
): number {
  const probe = probeSelectedEdgeLength(document, partId, vertexIds)
  if (!probe.ok) {
    // Keep the throwing contract specific for unknown targets.
    const part = document.parts.find((candidate) => candidate.id === partId)
    if (part !== undefined) {
      const byId = vertexIndex(part)
      for (const vertexId of vertexIds) {
        if (!byId.has(vertexId)) {
          throw new Error(
            `Cannot resize edge: unknown vertex "${vertexId}" in part "${partId}"`,
          )
        }
      }
    } else {
      requirePart(document, partId)
    }
    throw new Error(probe.reason)
  }
  return probe.currentLength
}

/**
 * Resize the edge between two selected points about its midpoint, in
 * part-local units, leaving vertex ids, face loops, UVs, paint bytes, and
 * the part transform untouched. The two endpoints move symmetrically along
 * the edge direction, so a rectangle's front edge can narrow to a trapezoid
 * while the opposite edge stays put.
 *
 * Rejects selections that are not one edge, collapsed current edges, and
 * lengths that would collapse a neighboring face, cross its loop, or flip
 * one of its pre-edit triangles. Resizing to the current length returns the
 * input document unchanged.
 */
export function resizeEdgeLength(
  document: ProjectDocument,
  partId: string,
  vertexIds: readonly string[],
  length: number,
): ProjectDocument {
  const part = requirePart(document, partId)

  requireFiniteNumber(length, 'edge length')
  if (length <= 0) {
    throw new Error('edge length must be greater than zero')
  }

  if (vertexIds.length !== 2) {
    throw new Error('Select two points on one edge')
  }
  if (vertexIds[0] === vertexIds[1]) {
    throw new Error('Select two distinct points on one edge')
  }

  const byId = vertexIndex(part)
  for (const vertexId of vertexIds) {
    if (!byId.has(vertexId)) {
      throw new Error(
        `Cannot resize edge: unknown vertex "${vertexId}" in part "${partId}"`,
      )
    }
  }

  const [firstId, secondId] = canonicalEdgeVertexIds(
    vertexIds[0],
    vertexIds[1],
  )
  const edge = findMeshEdge(buildMeshAdjacency(part.mesh), firstId, secondId)
  if (edge === undefined) {
    throw new Error(
      `Cannot resize edge: points "${firstId}" and "${secondId}" do not form an edge`,
    )
  }

  const first = byId.get(firstId)!
  const second = byId.get(secondId)!
  const offset = vec.sub(second.position, first.position)
  const currentLength = vec.length(offset)

  const affectedFaceIds = new Set<string>()
  for (const vertexId of [firstId, secondId]) {
    for (const face of part.mesh.faces) {
      if (face.vertexIds.includes(vertexId)) {
        affectedFaceIds.add(face.id)
      }
    }
  }

  // Tolerances scale with the edited patch, never with absolute units.
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  for (const faceId of affectedFaceIds) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)!
    for (const vertexId of face.vertexIds) {
      const position = byId.get(vertexId)!.position
      minX = Math.min(minX, position.x)
      minY = Math.min(minY, position.y)
      minZ = Math.min(minZ, position.z)
      maxX = Math.max(maxX, position.x)
      maxY = Math.max(maxY, position.y)
      maxZ = Math.max(maxZ, position.z)
    }
  }
  const extent = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ)
  const lengthTolerance = extent * 1e-9
  const areaTolerance = extent * extent * 1e-12

  if (currentLength <= lengthTolerance) {
    throw new Error('Cannot resize a collapsed edge')
  }
  if (length <= lengthTolerance) {
    throw new Error('edge length would collapse the edge')
  }
  if (Math.abs(length - currentLength) <= lengthTolerance) {
    return document
  }

  const direction = vec.scale(offset, 1 / currentLength)
  const midpoint = vec.scale(
    vec.add(first.position, second.position),
    0.5,
  )
  const half = vec.scale(direction, length / 2)
  const moved = new Map<string, Vec3>([
    [firstId, vec.sub(midpoint, half)],
    [secondId, vec.add(midpoint, half)],
  ])
  for (const [vertexId, position] of moved) {
    requireFiniteVec3(position, `resized vertex "${vertexId}"`)
  }

  validateResizedNeighborhood(
    part,
    [...affectedFaceIds],
    moved,
    lengthTolerance,
    areaTolerance,
  )

  const vertices = part.mesh.vertices.map((vertex) => {
    const position = moved.get(vertex.id)
    return position === undefined ? vertex : { ...vertex, position }
  })

  return replacePart(document, part, vertices)
}

/** Session-compatible edit for {@link resizeEdgeLength}. */
export function resizeEdgeLengthEdit(
  partId: string,
  vertexIds: readonly string[],
  length: number,
): DocumentEdit {
  return (document) => resizeEdgeLength(document, partId, vertexIds, length)
}

/** Session-compatible edit for {@link translateVertices}. */
export function translateVerticesEdit(
  partId: string,
  vertexIds: readonly string[],
  delta: Vec3,
): DocumentEdit {
  return (document) => translateVertices(document, partId, vertexIds, delta)
}

/** Session-compatible edit for {@link resizeCap}. */
export function resizeCapEdit(
  partId: string,
  faceId: string,
  scale: number,
): DocumentEdit {
  return (document) => resizeCap(document, partId, faceId, scale)
}
