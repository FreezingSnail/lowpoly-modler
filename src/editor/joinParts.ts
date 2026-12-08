/**
 * Plain document edit for combining sibling parts into one editable mesh.
 *
 * The destination part keeps its stable id, name, parent, pivot and transform.
 * Every source mesh is baked into the destination's local space with the same
 * pivot-aware local matrix used by the viewport, so all surviving geometry keeps
 * its world placement while the joined mesh may contain disconnected pieces.
 *
 * Source vertex and face ids are kept when they are unique across the joined
 * document; colliding ids are deterministically re-suffixed. Face paint is
 * copied verbatim: base colours, texture ids, slots, UV corner order and
 * texture pixels are untouched. Textures owned by removed source parts move to
 * the destination, including textures referenced by untouched parts.
 *
 * Validation happens before a snapshot is built. Invalid selections,
 * non-invertible destination transforms and directly keyed selected parts throw
 * without changing the input document. Animation on ancestor groups is left
 * intact because clips are copied through unchanged.
 */

import * as THREE from 'three'
import type {
  Face,
  MeshVertex,
  PartRecord,
  ProjectDocument,
  TextureRecord,
  Vec3,
} from './document'
import { createNodeLocalMatrix } from '../viewport/meshGeometry'
import type { DocumentEdit } from './session'

/** Determinant magnitude below which a destination transform is singular. */
const SINGULAR_EPSILON = 1e-9

interface JoinSelection {
  destination: PartRecord
  sources: PartRecord[]
}

function isInvertible(matrix: THREE.Matrix4): boolean {
  return Math.abs(matrix.determinant()) > SINGULAR_EPSILON
}

function toVector3(value: Vec3): THREE.Vector3 {
  return new THREE.Vector3(value.x, value.y, value.z)
}

function toVec3(value: THREE.Vector3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function selectSiblings(
  document: ProjectDocument,
  partIds: readonly string[],
  destinationId: string,
): JoinSelection {
  if (partIds.length < 2) {
    throw new Error('Select at least two parts to join')
  }

  const uniqueIds = new Set(partIds)
  if (uniqueIds.size !== partIds.length) {
    throw new Error('Cannot join duplicate part ids')
  }

  if (!uniqueIds.has(destinationId)) {
    throw new Error('Join destination must be one of the selected parts')
  }

  const partsById = new Map(
    document.parts.map((part) => [part.id, part] as const),
  )
  const selected = partIds.map((partId) => {
    const part = partsById.get(partId)
    if (part === undefined) {
      throw new Error(`Cannot join unknown part "${partId}"`)
    }
    return part
  })

  const parentGroupId = selected[0].parentGroupId
  if (selected.some((part) => part.parentGroupId !== parentGroupId)) {
    throw new Error('Cannot join parts that are not siblings')
  }

  const destination = partsById.get(destinationId)
  if (destination === undefined) {
    throw new Error(`Cannot join unknown part "${destinationId}"`)
  }

  return {
    destination,
    sources: selected.filter((part) => part.id !== destination.id),
  }
}

/** Stable ids of nodes that a clip directly animates with at least one key. */
export function directlyKeyedPartIds(document: ProjectDocument): Set<string> {
  const keyed = new Set<string>()
  for (const clip of document.clips) {
    for (const track of clip.tracks) {
      if (track.keys.length > 0) {
        keyed.add(track.nodeId)
      }
    }
  }
  return keyed
}

/** Keep `base` when free, otherwise append a numeric suffix until it is. */
function allocateUniqueId(base: string, used: Set<string>): string {
  let candidate = base
  let suffix = 2
  while (used.has(candidate)) {
    candidate = `${base}-${suffix}`
    suffix += 1
  }
  used.add(candidate)
  return candidate
}

function remapFace(face: Face, id: string, vertexIds: string[]): Face {
  if (face.textureId === null) {
    return { ...face, id, vertexIds }
  }

  return {
    ...face,
    id,
    vertexIds,
    uvs: face.uvs.map((uv) => ({ u: uv.u, v: uv.v })),
  }
}

/**
 * Join sibling parts into `destinationId`.
 *
 * All selected ids must be unique existing parts under one parent and must
 * include the destination. The destination's saved transform is never changed;
 * source geometry is converted into its local frame, so the destination's
 * pivot and scale continue to describe the joined mesh exactly as before.
 */
export function joinParts(
  document: ProjectDocument,
  partIds: readonly string[],
  destinationId: string,
): ProjectDocument {
  const { destination, sources } = selectSiblings(
    document,
    partIds,
    destinationId,
  )

  const keyedPartIds = directlyKeyedPartIds(document)
  for (const part of [destination, ...sources]) {
    if (keyedPartIds.has(part.id)) {
      throw new Error(
        `Cannot join part "${part.id}": remove its animation keys first`,
      )
    }
  }

  const destinationLocal = createNodeLocalMatrix(destination)
  if (!isInvertible(destinationLocal)) {
    throw new Error(
      `Cannot join into part "${destination.id}": its transform is not invertible`,
    )
  }
  const destinationInverse = destinationLocal.clone().invert()

  const selectedIds = new Set(partIds)
  const usedVertexIds = new Set<string>()
  const usedFaceIds = new Set<string>()

  // The destination keeps its ids. Ids already used by untouched parts must
  // also be avoided so the joined document stays globally valid.
  for (const vertex of destination.mesh.vertices) {
    usedVertexIds.add(vertex.id)
  }
  for (const face of destination.mesh.faces) {
    usedFaceIds.add(face.id)
  }
  for (const part of document.parts) {
    if (part.id === destination.id || selectedIds.has(part.id)) {
      continue
    }
    for (const vertex of part.mesh.vertices) {
      usedVertexIds.add(vertex.id)
    }
    for (const face of part.mesh.faces) {
      usedFaceIds.add(face.id)
    }
  }

  const vertices: MeshVertex[] = [...destination.mesh.vertices]
  const faces: Face[] = [...destination.mesh.faces]

  for (const source of sources) {
    const destinationFromSource = destinationInverse
      .clone()
      .multiply(createNodeLocalMatrix(source))

    const vertexIdMap = new Map<string, string>()
    for (const vertex of source.mesh.vertices) {
      const id = allocateUniqueId(vertex.id, usedVertexIds)
      vertexIdMap.set(vertex.id, id)
      vertices.push({
        id,
        position: toVec3(
          toVector3(vertex.position).applyMatrix4(destinationFromSource),
        ),
      })
    }

    for (const face of source.mesh.faces) {
      const id = allocateUniqueId(face.id, usedFaceIds)
      const vertexIds = face.vertexIds.map((vertexId) => {
        const mapped = vertexIdMap.get(vertexId)
        if (mapped === undefined) {
          throw new Error(
            `Cannot join part "${source.id}": face "${face.id}" references unknown vertex "${vertexId}"`,
          )
        }
        return mapped
      })
      faces.push(remapFace(face, id, vertexIds))
    }
  }

  const removedPartIds = new Set(sources.map((part) => part.id))
  const parts = document.parts.flatMap<PartRecord>((part) => {
    if (part.id === destination.id) {
      return [{ ...destination, mesh: { vertices, faces } }]
    }
    if (removedPartIds.has(part.id)) {
      return []
    }
    return [part]
  })

  const textures = document.textures.map<TextureRecord>((texture) =>
    removedPartIds.has(texture.ownerPartId)
      ? { ...texture, ownerPartId: destination.id }
      : texture,
  )

  return { ...document, parts, textures }
}

/** Session-compatible edit for {@link joinParts}. */
export function joinPartsEdit(
  partIds: readonly string[],
  destinationId: string,
): DocumentEdit {
  return (document) => joinParts(document, partIds, destinationId)
}
