/**
 * Shape-mode face inset with stable centre identity.
 *
 * Insetting a face replaces its outer loop with a scaled copy around the face
 * centre. The original face keeps its id and appearance as the smaller centre;
 * each perimeter edge gains one outward-wound quad joining the shared outer
 * edge to the new inner edge. The original corner vertices stay in the mesh
 * because neighbouring faces still reference them, so an inset never disturbs
 * the surrounding surface.
 *
 * The requested face must be convex, planar and nondegenerate. Every check
 * runs before a replacement document is built, so rejected input never mutates
 * the open document.
 */

import type {
  Face,
  MeshVertex,
  PartRecord,
  ProjectDocument,
  SolidFace,
  Vec3,
} from './document'
import { faceNormal, faceProjection, turn } from './faceGeometry'
import type { DocumentEdit } from './session'

/** Initial Inset Face action shrinks the centre to three quarters its size. */
export const INSET_FACE_SCALE = 0.75

const PLANAR_EPSILON = 1e-6
const DEGENERATE_EPSILON = 1e-9

/** Correspondence between one original corner and its generated geometry. */
export interface InsetFaceCorner {
  /** Original corner vertex id, retained on the shared outer ring. */
  outerVertexId: string
  /** New inner corner vertex id, parallel to the outer corner. */
  innerVertexId: string
  /** New border quad along the edge that starts at this corner. */
  borderFaceId: string
}

/** Result of a successful face inset. */
export interface InsetFaceResult {
  /** New document with the centre shrunk and border quads added. */
  document: ProjectDocument
  /** Stable id of the centre face; unchanged from the request. */
  centerFaceId: string
  /** New centre corner vertex ids, parallel to the original corner order. */
  centerVertexIds: string[]
  /** New border face ids, one per perimeter edge in loop order. */
  borderFaceIds: string[]
  /** Per-corner mapping used by the paint wrapper. */
  corners: InsetFaceCorner[]
}

function requirePart(
  document: ProjectDocument,
  partId: string,
): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`Cannot inset a face on unknown part "${partId}"`)
  }
  return part
}

function requireFace(
  part: PartRecord,
  faceId: string,
): Face {
  const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
  if (face === undefined) {
    throw new Error(`Cannot inset unknown face "${faceId}" on part "${part.id}"`)
  }
  return face
}

function vertexPositions(part: PartRecord): Map<string, Vec3> {
  return new Map(
    part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
  )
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
 * Reject loops that cannot produce a nested convex centre: duplicated ids,
 * zero-length edges, collinear corners, zero area, mixed turn directions
 * (concave), or corners off the face plane.
 */
function validateConvexPlanarFace(
  face: Face,
  corners: readonly Vec3[],
  normal: Vec3,
): void {
  if (corners.length < 3) {
    throw new Error(
      `Cannot inset face "${face.id}" with fewer than three corners`,
    )
  }

  const unique = new Set(face.vertexIds)
  if (unique.size !== face.vertexIds.length) {
    throw new Error(
      `Cannot inset degenerate face "${face.id}": repeated corner vertex`,
    )
  }

  const origin = corners[0]
  for (const corner of corners) {
    const offset = {
      x: corner.x - origin.x,
      y: corner.y - origin.y,
      z: corner.z - origin.z,
    }
    const distance = Math.abs(
      offset.x * normal.x + offset.y * normal.y + offset.z * normal.z,
    )
    if (distance > PLANAR_EPSILON) {
      throw new Error(
        `Cannot inset nonplanar face "${face.id}": corners are not coplanar`,
      )
    }
  }

  const project = faceProjection(normal)
  const points = corners.map(project)
  let turnSign = 0
  let areaTwice = 0

  for (let index = 0; index < points.length; index += 1) {
    const current = points[index]
    const next = points[(index + 1) % points.length]
    const after = points[(index + 2) % points.length]

    if (current.distanceTo(next) <= DEGENERATE_EPSILON) {
      throw new Error(
        `Cannot inset degenerate face "${face.id}": zero-length edge`,
      )
    }

    areaTwice += current.x * next.y - next.x * current.y

    const cornerTurn = turn(current, next, after)
    if (Math.abs(cornerTurn) <= DEGENERATE_EPSILON) {
      throw new Error(
        `Cannot inset degenerate face "${face.id}": collinear corners`,
      )
    }

    const sign = Math.sign(cornerTurn)
    if (turnSign === 0) {
      turnSign = sign
    } else if (sign !== turnSign) {
      throw new Error(
        `Cannot inset concave face "${face.id}": outline folds inward`,
      )
    }
  }

  if (Math.abs(areaTwice) / 2 <= DEGENERATE_EPSILON) {
    throw new Error(
      `Cannot inset degenerate face "${face.id}": zero area`,
    )
  }
}

/**
 * Inset one convex planar face toward its centre by `INSET_FACE_SCALE`.
 *
 * The selected face keeps its id, colour, texture, UVs and corner order as the
 * smaller centre. Each perimeter edge gains one outward-wound quad, and the
 * shared outer ring vertices remain available to neighbouring faces.
 */
export function insetFace(
  document: ProjectDocument,
  partId: string,
  faceId: string,
): InsetFaceResult {
  const part = requirePart(document, partId)
  const face = requireFace(part, faceId)

  if (face.vertexIds.length < 3) {
    throw new Error(
      `Cannot inset face "${faceId}" with fewer than three corners`,
    )
  }

  const positions = vertexPositions(part)
  const corners: Vec3[] = []
  for (const vertexId of face.vertexIds) {
    const position = positions.get(vertexId)
    if (position === undefined) {
      throw new Error(
        `Cannot inset face "${faceId}": unknown corner vertex "${vertexId}"`,
      )
    }
    corners.push(position)
  }

  const normal = faceNormal(corners)
  if (normal === null) {
    throw new Error(
      `Cannot inset degenerate face "${faceId}": no usable normal`,
    )
  }

  validateConvexPlanarFace(face, corners, normal)

  let centerX = 0
  let centerY = 0
  let centerZ = 0
  for (const corner of corners) {
    centerX += corner.x
    centerY += corner.y
    centerZ += corner.z
  }
  const center: Vec3 = {
    x: centerX / corners.length,
    y: centerY / corners.length,
    z: centerZ / corners.length,
  }

  const takenVertexIds = collectVertexIds(document)
  const takenFaceIds = collectFaceIds(document)

  const centerVertexIds: string[] = []
  const newVertices: MeshVertex[] = []

  face.vertexIds.forEach((_, index) => {
    const position = corners[index]
    const id = claimId(
      `${faceId}-inset-vertex-${index}`,
      takenVertexIds,
    )
    centerVertexIds.push(id)
    newVertices.push({
      id,
      position: {
        x: center.x + (position.x - center.x) * INSET_FACE_SCALE,
        y: center.y + (position.y - center.y) * INSET_FACE_SCALE,
        z: center.z + (position.z - center.z) * INSET_FACE_SCALE,
      },
    })
  })

  const borderFaces: SolidFace[] = []
  const borderFaceIds: string[] = []
  const correspondence: InsetFaceCorner[] = []
  const cornerCount = face.vertexIds.length

  for (let index = 0; index < cornerCount; index += 1) {
    const next = (index + 1) % cornerCount
    const id = claimId(`${faceId}-inset-border-${index}`, takenFaceIds)
    borderFaceIds.push(id)
    borderFaces.push({
      id,
      // The shared outer edge followed by the inner edge winds out of the
      // solid, matching the source face's outward normal.
      vertexIds: [
        face.vertexIds[index],
        face.vertexIds[next],
        centerVertexIds[next],
        centerVertexIds[index],
      ],
      baseColor: face.baseColor,
      textureId: null,
      slot: null,
      uvs: null,
    })
    correspondence.push({
      outerVertexId: face.vertexIds[index],
      innerVertexId: centerVertexIds[index],
      borderFaceId: id,
    })
  }

  // Same id, colour, texture and corner order; only the loop shrinks.
  const centerFace: Face = {
    ...face,
    vertexIds: centerVertexIds,
  }

  const nextPart: PartRecord = {
    ...part,
    mesh: {
      vertices: [...part.mesh.vertices, ...newVertices],
      faces: part.mesh.faces.map((candidate) =>
        candidate.id === faceId ? centerFace : candidate,
      ).concat(borderFaces),
    },
  }

  return {
    document: {
      ...document,
      parts: document.parts.map((candidate) =>
        candidate.id === part.id ? nextPart : candidate,
      ),
    },
    centerFaceId: faceId,
    centerVertexIds,
    borderFaceIds,
    corners: correspondence,
  }
}

/** Session-compatible edit for {@link insetFace}. */
export function insetFaceEdit(
  partId: string,
  faceId: string,
): DocumentEdit {
  return (document) => insetFace(document, partId, faceId).document
}
