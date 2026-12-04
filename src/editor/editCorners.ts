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
