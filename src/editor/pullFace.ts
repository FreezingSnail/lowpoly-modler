/**
 * Shape-mode face extrusion with stable cap identity.
 *
 * Pulling a face moves a copy of its corner loop along the face's outward
 * normal, keeps the original face as the moving cap, and bridges each
 * perimeter edge with a new outward-wound side quad. The original corner
 * vertices stay in the mesh because the neighbouring faces still reference
 * them, so a pull grows the part without disturbing its surroundings.
 *
 * The cap face keeps its id, base colour, texture reference, UVs and corner
 * order. New side faces start as untextured solid quads; the returned ids let
 * a later command allocate their paint regions in the same undo step.
 *
 * The edit is validated in full before a replacement document is built, so an
 * invalid request or a zero-length pull never mutates the open document.
 */

import type {
  Face,
  MeshVertex,
  PartRecord,
  ProjectDocument,
  SolidFace,
  Vec3,
} from './document'

/** Result of a successful face pull. */
export interface PullFaceResult {
  /** New document with the cap moved and side quads added. */
  document: ProjectDocument
  /** Stable id of the pulled cap; unchanged from the request. */
  capFaceId: string
  /** New cap corner vertex ids, parallel to the cap's corner order. */
  capVertexIds: string[]
  /** New side face ids, one per perimeter edge in loop order. */
  sideFaceIds: string[]
}

const NORMAL_EPSILON = 1e-9

function requireFiniteNumber(value: number, label: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`)
  }
}

function requirePart(
  document: ProjectDocument,
  partId: string,
): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`Cannot pull a face on unknown part "${partId}"`)
  }
  return part
}

function requireFace(
  part: PartRecord,
  faceId: string,
): Face {
  const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
  if (face === undefined) {
    throw new Error(`Cannot pull unknown face "${faceId}" on part "${part.id}"`)
  }
  return face
}

function vertexPositions(part: PartRecord): Map<string, Vec3> {
  return new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
  )
}

/**
 * Unit outward normal for an ordered face loop using Newell's method. Newell's
 * normal stays stable for slightly non-planar caps; it points out of the solid
 * when the loop winds counter-clockwise as seen from outside.
 */
function faceNormal(corners: readonly Vec3[]): Vec3 {
  let x = 0
  let y = 0
  let z = 0

  for (let index = 0; index < corners.length; index += 1) {
    const current = corners[index]
    const next = corners[(index + 1) % corners.length]
    x += (current.y - next.y) * (current.z + next.z)
    y += (current.z - next.z) * (current.x + next.x)
    z += (current.x - next.x) * (current.y + next.y)
  }

  const length = Math.hypot(x, y, z)
  if (length < NORMAL_EPSILON) {
    throw new Error('Cannot pull a degenerate face with no usable normal')
  }

  return { x: x / length, y: y / length, z: z / length }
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

function collectVertexIds(document: ProjectDocument): Set<string> {
  const ids = new Set<string>()
  for (const part of document.parts) {
    for (const vertex of part.mesh.vertices) {
      ids.add(vertex.id)
    }
  }
  return ids
}

function collectFaceIds(document: ProjectDocument): Set<string> {
  const ids = new Set<string>()
  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      ids.add(face.id)
    }
  }
  return ids
}

/**
 * Pull one nondegenerate face along its outward normal by `distance`.
 *
 * The selected face keeps its id, base colour, texture, UVs and corner order,
 * so paint attached to the cap follows the extrusion. Each perimeter edge gains
 * one outward-wound quad joining the old edge to the moved cap edge, and the
 * faces that shared the old edge keep their original vertices.
 */
export function pullFace(
  document: ProjectDocument,
  partId: string,
  faceId: string,
  distance: number,
): PullFaceResult {
  const part = requirePart(document, partId)
  const face = requireFace(part, faceId)

  requireFiniteNumber(distance, 'face pull distance')
  if (distance <= 0) {
    throw new Error('face pull distance must be greater than zero')
  }

  if (face.vertexIds.length < 3) {
    throw new Error(
      `Cannot pull face "${faceId}" with fewer than three corners`,
    )
  }

  const positions = vertexPositions(part)
  const corners: Vec3[] = []
  for (const vertexId of face.vertexIds) {
    const position = positions.get(vertexId)
    if (position === undefined) {
      throw new Error(
        `Cannot pull face "${faceId}": unknown corner vertex "${vertexId}"`,
      )
    }
    corners.push(position)
  }

  const normal = faceNormal(corners)

  const takenVertexIds = collectVertexIds(document)
  const takenFaceIds = collectFaceIds(document)

  const capVertexIds: string[] = []
  const newVertices: MeshVertex[] = []

  face.vertexIds.forEach((_, corner) => {
    const position = corners[corner]
    const id = claimId(
      `${faceId}-pull-vertex-${corner}`,
      takenVertexIds,
    )
    capVertexIds.push(id)
    newVertices.push({
      id,
      position: {
        x: position.x + normal.x * distance,
        y: position.y + normal.y * distance,
        z: position.z + normal.z * distance,
      },
    })
  })

  const sideFaces: SolidFace[] = []
  const sideFaceIds: string[] = []
  const cornerCount = face.vertexIds.length

  for (let index = 0; index < cornerCount; index += 1) {
    const next = (index + 1) % cornerCount
    const id = claimId(`${faceId}-pull-side-${index}`, takenFaceIds)
    sideFaceIds.push(id)
    sideFaces.push({
      id,
      // Old edge followed by the moved edge winds out of the solid.
      vertexIds: [
        face.vertexIds[index],
        face.vertexIds[next],
        capVertexIds[next],
        capVertexIds[index],
      ],
      baseColor: face.baseColor,
      textureId: null,
      slot: null,
      uvs: null,
    })
  }

  // Same id, colour, texture, UVs and corner order; only the corner vertices
  // move to their pulled positions.
  const pulledFace: Face = {
    ...face,
    vertexIds: capVertexIds,
  }

  const nextPart: PartRecord = {
    ...part,
    mesh: {
      vertices: [...part.mesh.vertices, ...newVertices],
      faces: part.mesh.faces.map((candidate) =>
        candidate.id === faceId ? pulledFace : candidate,
      ).concat(sideFaces),
    },
  }

  return {
    document: {
      ...document,
      parts: document.parts.map((candidate) =>
        candidate.id === part.id ? nextPart : candidate,
      ),
    },
    capFaceId: faceId,
    capVertexIds,
    sideFaceIds,
  }
}
