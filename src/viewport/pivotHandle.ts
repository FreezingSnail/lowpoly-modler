/**
 * World-space helpers for the rig pivot handle.
 *
 * A node's local matrix is `T(position) R S T(-pivot)`, so the saved pivot
 * point maps to the node's parent-space `position`. The handle therefore sits
 * at `parent * position`, and dragging it must be converted back into a new
 * local pivot without moving the mesh.
 */

import * as THREE from 'three'
import type { NodeRecord, ProjectDocument, Vec3 } from '../editor/document'
import {
  createNodeWorldMatrix,
  createParentWorldMatrix,
  type PoseOverrideMap,
} from '../scene/sceneMath'

function rotationScaleMatrix(node: NodeRecord): THREE.Matrix4 {
  return new THREE.Matrix4().compose(
    new THREE.Vector3(),
    new THREE.Quaternion(
      node.rotation.x,
      node.rotation.y,
      node.rotation.z,
      node.rotation.w,
    ),
    new THREE.Vector3(node.scale.x, node.scale.y, node.scale.z),
  )
}

function poseRotation(node: NodeRecord, poseOverrides?: PoseOverrideMap) {
  const rotation = poseOverrides?.get(node.id)?.rotation ?? node.rotation
  return new THREE.Quaternion(
    rotation.x,
    rotation.y,
    rotation.z,
    rotation.w,
  )
}

/** World matrix whose translation is the saved pivot's world position. */
export function pivotHandleMatrix(
  node: NodeRecord,
  document: ProjectDocument,
  poseOverrides?: PoseOverrideMap,
): THREE.Matrix4 {
  const pose = poseOverrides?.get(node.id)
  return createParentWorldMatrix(node, document, poseOverrides).multiply(
    new THREE.Matrix4().compose(
      new THREE.Vector3(
        pose?.position.x ?? node.position.x,
        pose?.position.y ?? node.position.y,
        pose?.position.z ?? node.position.z,
      ),
      poseRotation(node, poseOverrides),
      new THREE.Vector3(node.scale.x, node.scale.y, node.scale.z),
    ),
  )
}

/** World position of the saved pivot point. */
export function pivotWorldPosition(
  node: NodeRecord,
  document: ProjectDocument,
  poseOverrides?: PoseOverrideMap,
): THREE.Vector3 {
  return new THREE.Vector3(node.pivot.x, node.pivot.y, node.pivot.z).applyMatrix4(
    createNodeWorldMatrix(node, document, poseOverrides),
  )
}

/**
 * Convert a dragged world-space pivot position into the node's local pivot.
 * The caller applies it with `setNodePivot`, which compensates `position` so
 * the resting mesh and every child stay in place.
 */
export function pivotFromWorldPosition(
  node: NodeRecord,
  document: ProjectDocument,
  worldPosition: THREE.Vector3,
): Vec3 {
  const parentInverse = createParentWorldMatrix(node, document).invert()
  const parentSpace = worldPosition.clone().applyMatrix4(parentInverse)
  const offset = parentSpace.sub(
    new THREE.Vector3(node.position.x, node.position.y, node.position.z),
  )
  offset.applyMatrix4(rotationScaleMatrix(node).invert())

  return {
    x: node.pivot.x + offset.x,
    y: node.pivot.y + offset.y,
    z: node.pivot.z + offset.z,
  }
}
