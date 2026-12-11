import { Vector3, type Vector2 } from 'three'
import { allocateUv } from '../paint/allocateUv'
import { copyJoinedFacePaint } from '../paint/joinFacePaint'
import {
  agreedAuthoredFaceFlags,
  authoredFaceFlags,
  type Face,
  type PartRecord,
  type ProjectDocument,
  type SolidFace,
  type Vec3,
} from './document'
import { faceNormal, faceProjection, turn } from './faceGeometry'

const DISTANCE_EPSILON = 1e-6
const BOUNDARY_ERROR = 'Join Faces needs one continuous outline without holes or overlaps'

interface Edge {
  from: string
  to: string
  faceId: string
}

function edgeKey(from: string, to: string): string {
  return JSON.stringify(from < to ? [from, to] : [to, from])
}

function joinedBoundary(selected: readonly Face[], remaining: readonly Face[]): string[] {
  const edges = new Map<string, Edge[]>()
  const neighbors = new Map(selected.map((face) => [face.id, new Set<string>()]))
  for (const face of selected) {
    face.vertexIds.forEach((from, index) => {
      const to = face.vertexIds[(index + 1) % face.vertexIds.length]
      const key = edgeKey(from, to)
      const uses = edges.get(key) ?? []
      uses.push({ from, to, faceId: face.id })
      edges.set(key, uses)
    })
  }

  const outgoing = new Map<string, string>()
  const incoming = new Set<string>()
  const seams = new Set<string>()
  for (const [key, [first, ...others]] of edges) {
    if (others.length === 0) {
      if (outgoing.has(first.from) || incoming.has(first.to)) {
        throw new Error(BOUNDARY_ERROR)
      }
      outgoing.set(first.from, first.to)
      incoming.add(first.to)
    } else {
      const [second] = others
      if (others.length !== 1 || first.from !== second.to || first.faceId === second.faceId) {
        throw new Error(BOUNDARY_ERROR)
      }
      seams.add(key)
      neighbors.get(first.faceId)!.add(second.faceId)
      neighbors.get(second.faceId)!.add(first.faceId)
    }
  }

  const connected = new Set([selected[0].id])
  for (const faceId of connected) {
    for (const neighbor of neighbors.get(faceId)!) connected.add(neighbor)
  }
  if (connected.size !== selected.length) {
    throw new Error('Select faces that touch along shared edges')
  }

  for (const face of remaining) {
    if (face.vertexIds.some((from, index, loop) =>
      seams.has(edgeKey(from, loop[(index + 1) % loop.length])),
    )) {
      throw new Error('A shared edge also connects to an unselected face')
    }
  }

  const first = outgoing.keys().next().value
  if (first === undefined) throw new Error(BOUNDARY_ERROR)
  const loop = new Set<string>()
  let current = first
  while (!loop.has(current)) {
    loop.add(current)
    const next = outgoing.get(current)
    if (next === undefined) throw new Error(BOUNDARY_ERROR)
    current = next
  }
  if (current !== first || loop.size !== outgoing.size || loop.size < 3) {
    throw new Error(BOUNDARY_ERROR)
  }
  return [...loop]
}

function sideOf(a: Vector2, b: Vector2, point: Vector2): number {
  const distance = turn(a, b, point) / a.distanceTo(b)
  return Math.abs(distance) <= DISTANCE_EPSILON ? 0 : Math.sign(distance)
}

function validateOutline(points: readonly Vector2[]): void {
  for (let index = 0; index < points.length; index += 1) {
    const a = points[index]
    const b = points[(index + 1) % points.length]
    if (a.distanceTo(b) <= DISTANCE_EPSILON) throw new Error(BOUNDARY_ERROR)

    // Adjacent edges already share one endpoint. Check the rest for crossings
    // or touching edges, including overlaps along a straight line.
    const end = index === 0 ? points.length - 1 : points.length
    for (let other = index + 2; other < end; other += 1) {
      const c = points[other]
      const d = points[(other + 1) % points.length]
      const separated =
        Math.max(a.x, b.x) + DISTANCE_EPSILON < Math.min(c.x, d.x) ||
        Math.max(c.x, d.x) + DISTANCE_EPSILON < Math.min(a.x, b.x) ||
        Math.max(a.y, b.y) + DISTANCE_EPSILON < Math.min(c.y, d.y) ||
        Math.max(c.y, d.y) + DISTANCE_EPSILON < Math.min(a.y, b.y)
      if (!separated &&
        sideOf(a, b, c) * sideOf(a, b, d) <= 0 &&
        sideOf(c, d, a) * sideOf(c, d, b) <= 0
      ) {
        throw new Error(BOUNDARY_ERROR)
      }
    }
  }
}

/** Geometry and outline shared by every coplanar face merge. */
export interface JoinedFacePlan {
  part: PartRecord
  selected: Face[]
  normal: Vector3
  positions: Map<string, Vector3>
  project: (point: Vec3) => Vector2
  boundary: string[]
  outline: Vector2[]
  vertexIds: string[]
  keptVertices: Set<string>
}

/** Validate a coplanar selection and compute the merged outline geometry. */
export function planJoinedFace(
  document: ProjectDocument,
  partId: string,
  faceIds: readonly string[],
): JoinedFacePlan {
  const ids = new Set(faceIds)
  const part = document.parts.find((candidate) => candidate.id === partId)
  const selected = part?.mesh.faces.filter((face) => ids.has(face.id)) ?? []
  if (part === undefined || ids.size < 2 || selected.length !== ids.size) {
    throw new Error('Select two or more faces on the same part')
  }

  // Authored shading/sidedness must agree across a merge: explicit Join
  // Faces surfaces this error, while Simplify and Auto-Join on Pull catch
  // it and skip the merge. When they agree, the joined face keeps them.
  agreedAuthoredFaceFlags(selected)

  const positions = new Map(part.mesh.vertices.map(({ id, position }) =>
    [id, new Vector3(position.x, position.y, position.z)],
  ))
  const corners = selected.map((face) => face.vertexIds.map((id) => positions.get(id)!))
  const firstNormal = faceNormal(corners[0])
  if (firstNormal === null) throw new Error('Select faces with a flat surface')
  const normal = new Vector3(firstNormal.x, firstNormal.y, firstNormal.z)
  const origin = corners[0][0]
  for (const loop of corners) {
    const loopNormal = faceNormal(loop)
    if (loopNormal === null || normal.dot(loopNormal) < 1 - DISTANCE_EPSILON ||
      loop.some((point) => Math.abs(normal.dot(point.clone().sub(origin))) > DISTANCE_EPSILON)
    ) {
      throw new Error('Join Faces only works when all selected faces lie flat together')
    }
  }

  const remaining = part.mesh.faces.filter((face) => !ids.has(face.id))
  const boundary = joinedBoundary(selected, remaining)
  const project = faceProjection(normal)
  const outline = boundary.map((id) => project(positions.get(id)!))
  validateOutline(outline)

  const keptVertices = new Set(remaining.flatMap((face) => face.vertexIds))
  const vertexIds = boundary.filter((id, index) => {
    if (keptVertices.has(id)) return true
    const a = outline[(index + outline.length - 1) % outline.length]
    const b = outline[index]
    const c = outline[(index + 1) % outline.length]
    return a.equals(c) || sideOf(a, c, b) !== 0 ||
      b.clone().sub(a).dot(c.clone().sub(b)) <= 0
  })
  if (vertexIds.length < 3) throw new Error(BOUNDARY_ERROR)
  vertexIds.forEach((id) => keptVertices.add(id))

  return {
    part,
    selected,
    normal,
    positions,
    project,
    boundary,
    outline,
    vertexIds,
    keptVertices,
  }
}

/** Replace a validated selection with one already-built face record. */
export function applyJoinedFace(
  document: ProjectDocument,
  plan: JoinedFacePlan,
  joined: Face,
): ProjectDocument {
  const ids = new Set(plan.selected.map((face) => face.id))
  const consumedVertices = new Set(
    plan.selected.flatMap((face) => face.vertexIds),
  )
  return {
    ...document,
    parts: document.parts.map((candidate) => candidate.id === plan.part.id
      ? {
          ...candidate,
          mesh: {
            faces: candidate.mesh.faces.flatMap((face) =>
              face.id === joined.id
                ? [joined]
                : ids.has(face.id)
                  ? []
                  : [face],
            ),
            vertices: candidate.mesh.vertices.filter(
              ({ id }) =>
                plan.keptVertices.has(id) || !consumedVertices.has(id),
            ),
          },
        }
      : candidate),
  }
}

/** Replace adjacent coplanar faces with one face and bake its shared paint region. */
export function joinFaces(
  document: ProjectDocument,
  partId: string,
  faceIds: readonly string[],
): ProjectDocument {
  const plan = planJoinedFace(document, partId, faceIds)
  const anchor = plan.selected.find((face) => face.id === faceIds[0])
  if (anchor === undefined) throw new Error('Select two or more faces on the same part')

  const joined: SolidFace = {
    id: anchor.id,
    vertexIds: plan.vertexIds,
    baseColor: anchor.baseColor,
    ...authoredFaceFlags(anchor),
    textureId: null,
    slot: null,
    uvs: null,
  }
  const withJoinedFace = applyJoinedFace(document, plan, joined)

  const allocated = allocateUv(withJoinedFace, partId, [joined.id])
  return copyJoinedFacePaint(
    document,
    allocated,
    plan.positions,
    plan.selected,
    plan.vertexIds,
    plan.normal,
  )
}
