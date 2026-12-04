/**
 * Convert a world-space render handle into a node's local document transform.
 *
 * The document stores transforms in parent space around a saved pivot:
 * `translate(position) * rotate(rotation) * scale(scale) * translate(-pivot)`.
 * Three.js controls, however, move an object by its world matrix. This module
 * removes the parent group chain, keeps the pivot fixed, and decomposes the
 * remaining matrix back into the document's position, rotation and scale.
 *
 * Keeping the conversion pure and separate from the viewport makes the rule
 * testable without WebGL while the viewport stays responsible for the handle.
 */

import * as THREE from 'three'
import type {
  NodeRecord,
  ProjectDocument,
  Quaternion,
  Vec3,
} from '../editor/document'
import type { DocumentEdit } from '../editor/session'
import { createNodeLocalMatrix } from './meshGeometry'

/** Local document transform produced by a completed render handle gesture. */
export interface NodeLocalTransform {
  position: Vec3
  rotation: Quaternion
  scale: Vec3
}

function toVec3(value: THREE.Vector3): Vec3 {
  return { x: value.x, y: value.y, z: value.z }
}

function toQuaternion(value: THREE.Quaternion): Quaternion {
  return { x: value.x, y: value.y, z: value.z, w: value.w }
}

/**
 * World matrix of the node's parent group chain. The nearest group is applied
 * first and ancestors premultiply it, matching `createPartWorldMatrix`.
 */
function parentWorldMatrix(
  node: NodeRecord,
  document: ProjectDocument,
): THREE.Matrix4 {
  const groupsById = new Map(document.groups.map((group) => [group.id, group]))
  const matrix = new THREE.Matrix4()
  const visited = new Set<string>([node.id])

  let parentId = node.parentGroupId
  while (parentId !== null) {
    if (visited.has(parentId)) {
      break
    }
    visited.add(parentId)

    const group = groupsById.get(parentId)
    if (group === undefined) {
      break
    }

    matrix.premultiply(createNodeLocalMatrix(group))
    parentId = group.parentGroupId
  }

  return matrix
}

/**
 * Convert a pivot-centred world handle matrix into the local position,
 * rotation and scale of `node`, preserving the node's existing pivot.
 *
 * `handleWorld` places its origin at the pivot, so the parent-space matrix is
 * already `translate(position) * rotate(rotation) * scale(scale)` and can be
 * decomposed directly. The document's trailing `translate(-pivot)` is applied
 * by the renderer and is not part of the handle.
 */
export function worldMatrixToLocalTransform(
  node: NodeRecord,
  document: ProjectDocument,
  handleWorld: THREE.Matrix4,
): NodeLocalTransform {
  const parent = parentWorldMatrix(node, document).invert()
  const local = parent.multiply(handleWorld.clone())

  const position = new THREE.Vector3()
  const rotation = new THREE.Quaternion()
  const scale = new THREE.Vector3()
  local.decompose(position, rotation, scale)

  return {
    position: toVec3(position),
    rotation: toQuaternion(rotation),
    scale: toVec3(scale),
  }
}

/**
 * Replace one part or group transform in a committed snapshot. The pivot and
 * everything else on the node stay untouched. Unknown ids throw so a stale UI
 * reference cannot silently edit the wrong node.
 */
export function setNodeLocalTransform(
  document: ProjectDocument,
  nodeId: string,
  transform: NodeLocalTransform,
): ProjectDocument {
  if (document.parts.some((part) => part.id === nodeId)) {
    return {
      ...document,
      parts: document.parts.map((part) =>
        part.id === nodeId
          ? {
              ...part,
              position: { ...transform.position },
              rotation: { ...transform.rotation },
              scale: { ...transform.scale },
            }
          : part,
      ),
    }
  }

  if (document.groups.some((group) => group.id === nodeId)) {
    return {
      ...document,
      groups: document.groups.map((group) =>
        group.id === nodeId
          ? {
              ...group,
              position: { ...transform.position },
              rotation: { ...transform.rotation },
              scale: { ...transform.scale },
            }
          : group,
      ),
    }
  }

  throw new Error(`Cannot transform unknown node "${nodeId}"`)
}

/** Session-compatible edit for {@link setNodeLocalTransform}. */
export function setNodeLocalTransformEdit(
  nodeId: string,
  transform: NodeLocalTransform,
): DocumentEdit {
  return (document) => setNodeLocalTransform(document, nodeId, transform)
}
