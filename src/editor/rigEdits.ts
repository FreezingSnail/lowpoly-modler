/**
 * Plain document commands for rigid rig edits: placing pivots and attaching or
 * detaching nodes in the existing part/group hierarchy.
 *
 * Every command receives a committed `ProjectDocument` and returns a new
 * snapshot without mutating the input. Callers route finished commands through
 * `EditorSession.apply`, so a pivot move or a reparent is exactly one undo
 * step. All validation runs before a snapshot is built, so a rejected edit
 * leaves the project untouched.
 *
 * A node's local matrix is `translate(position) * rotate(rotation) *
 * scale(scale) * translate(-pivot)`. The pivot is expressed in the node's
 * local space and its parent-space location is `position`, so moving the saved
 * pivot compensates `position` by `rotate * scale * (newPivot - oldPivot)` to
 * keep the resting placement unchanged.
 *
 * Reparenting a node only changes `parentGroupId` and its local transform. The
 * new local transform is `inverse(newParentWorld) * oldWorld`; the existing
 * `worldMatrixToLocalTransform` conversion absorbs the saved pivot before
 * decomposition. The result is recomposed and compared with the desired matrix
 * so a transform that would need shear is rejected instead of silently
 * dropping geometry.
 *
 * Existing identity grouping stays valid: the group inserted by
 * `groupSiblings` has an identity local matrix, so attaching to it preserves
 * the attached node's world placement with no extra compensation.
 */

import * as THREE from 'three'
import type {
  GroupRecord,
  NodeRecord,
  PartRecord,
  ProjectDocument,
  Quaternion,
  Vec3,
} from './document'
import { createNodeLocalMatrix, createNodeWorldMatrix } from '../viewport/meshGeometry'
import { worldMatrixToLocalTransform } from '../viewport/partTransform'
import type { DocumentEdit } from './session'

/** Relative tolerance for comparing a recomposed matrix with the desired one. */
const MATRIX_EPSILON = 1e-6

/** Determinant magnitude below which a parent transform is treated singular. */
const SINGULAR_EPSILON = 1e-9

function isPart(node: NodeRecord): node is PartRecord {
  return 'mesh' in node
}

function findNode(
  document: ProjectDocument,
  nodeId: string,
): PartRecord | GroupRecord | undefined {
  return (
    document.parts.find((part) => part.id === nodeId) ??
    document.groups.find((group) => group.id === nodeId)
  )
}

function requireNode(
  document: ProjectDocument,
  nodeId: string,
): PartRecord | GroupRecord {
  const node = findNode(document, nodeId)
  if (node === undefined) {
    throw new Error(`Cannot edit unknown node "${nodeId}"`)
  }
  return node
}

function requireFiniteVec3(value: Vec3, label: string): void {
  for (const axis of ['x', 'y', 'z'] as const) {
    if (!Number.isFinite(value[axis])) {
      throw new Error(`${label}.${axis} must be a finite number`)
    }
  }
}

function sameVec3(left: Vec3, right: Vec3): boolean {
  return left.x === right.x && left.y === right.y && left.z === right.z
}

/** Apply a node rotation and scale to a local-space offset. */
function rotateScaleVector(
  rotation: Quaternion,
  scale: Vec3,
  vector: Vec3,
): Vec3 {
  const scaled = new THREE.Vector3(
    vector.x * scale.x,
    vector.y * scale.y,
    vector.z * scale.z,
  )
  scaled.applyQuaternion(
    new THREE.Quaternion(rotation.x, rotation.y, rotation.z, rotation.w),
  )
  return { x: scaled.x, y: scaled.y, z: scaled.z }
}

/** Every group id below `groupId`, including the group itself. */
function collectGroupSubtree(
  document: ProjectDocument,
  groupId: string,
): Set<string> {
  const subtree = new Set<string>([groupId])
  let expanded = true

  while (expanded) {
    expanded = false
    for (const group of document.groups) {
      if (
        group.parentGroupId !== null &&
        subtree.has(group.parentGroupId) &&
        !subtree.has(group.id)
      ) {
        subtree.add(group.id)
        expanded = true
      }
    }
  }

  return subtree
}

/**
 * The node id plus every descendant group and part. Parts cannot be parents, so
 * a part resolves to just itself.
 */
function collectSubtreeNodeIds(
  document: ProjectDocument,
  node: PartRecord | GroupRecord,
): Set<string> {
  if (isPart(node)) {
    return new Set<string>([node.id])
  }

  const groupIds = collectGroupSubtree(document, node.id)
  const ids = new Set<string>(groupIds)
  for (const part of document.parts) {
    if (part.parentGroupId !== null && groupIds.has(part.parentGroupId)) {
      ids.add(part.id)
    }
  }
  return ids
}

function hasAuthoredKeys(document: ProjectDocument, nodeId: string): boolean {
  return document.clips.some((clip) =>
    clip.tracks.some(
      (track) => track.nodeId === nodeId && track.keys.length > 0,
    ),
  )
}

function subtreeHasAuthoredKeys(
  document: ProjectDocument,
  nodeIds: ReadonlySet<string>,
): boolean {
  return document.clips.some((clip) =>
    clip.tracks.some(
      (track) => nodeIds.has(track.nodeId) && track.keys.length > 0,
    ),
  )
}

function isInvertible(matrix: THREE.Matrix4): boolean {
  return Math.abs(matrix.determinant()) > SINGULAR_EPSILON
}

function matricesClose(
  left: THREE.Matrix4,
  right: THREE.Matrix4,
): boolean {
  const leftElements = left.elements
  const rightElements = right.elements

  for (let index = 0; index < 16; index += 1) {
    const expected = leftElements[index]
    const actual = rightElements[index]
    if (!Number.isFinite(expected) || !Number.isFinite(actual)) {
      return false
    }
    const tolerance =
      MATRIX_EPSILON * Math.max(1, Math.abs(expected), Math.abs(actual))
    if (Math.abs(actual - expected) > tolerance) {
      return false
    }
  }

  return true
}

function replaceNodeTransform(
  document: ProjectDocument,
  nodeId: string,
  update: (node: PartRecord | GroupRecord) => PartRecord | GroupRecord,
): ProjectDocument {
  if (document.parts.some((part) => part.id === nodeId)) {
    return {
      ...document,
      parts: document.parts.map((part) =>
        part.id === nodeId ? (update(part) as PartRecord) : part,
      ),
    }
  }

  if (document.groups.some((group) => group.id === nodeId)) {
    return {
      ...document,
      groups: document.groups.map((group) =>
        group.id === nodeId ? (update(group) as GroupRecord) : group,
      ),
    }
  }

  throw new Error(`Cannot edit unknown node "${nodeId}"`)
}

/**
 * Move a node's saved pivot to `pivot` (in the node's local space) and
 * compensate its parent-space `position` so the resting local matrix, and thus
 * the world pose of the node and all of its children, is unchanged.
 *
 * Pivot changes on a node that already owns authored keys are rejected: keys
 * store the pivot's parent-space position, so the same keys would describe a
 * different local motion after the pivot moved.
 */
export function setNodePivot(
  document: ProjectDocument,
  nodeId: string,
  pivot: Vec3,
): ProjectDocument {
  requireFiniteVec3(pivot, 'pivot')
  const node = requireNode(document, nodeId)

  if (sameVec3(node.pivot, pivot)) {
    return document
  }

  if (hasAuthoredKeys(document, nodeId)) {
    throw new Error(
      `Cannot move the pivot of keyed node "${nodeId}": remove its animation keys first`,
    )
  }

  const offset = rotateScaleVector(node.rotation, node.scale, {
    x: pivot.x - node.pivot.x,
    y: pivot.y - node.pivot.y,
    z: pivot.z - node.pivot.z,
  })

  const nextNode: PartRecord | GroupRecord = {
    ...node,
    position: {
      x: node.position.x + offset.x,
      y: node.position.y + offset.y,
      z: node.position.z + offset.z,
    },
    pivot: { x: pivot.x, y: pivot.y, z: pivot.z },
  }

  // Keeping rotation, scale and the compensated position must leave the local
  // matrix untouched. This can only fail through numeric corruption, not shear,
  // but checking here keeps the command's invariant explicit.
  if (!matricesClose(createNodeLocalMatrix(nextNode), createNodeLocalMatrix(node))) {
    throw new Error(`Cannot move the pivot of node "${nodeId}": transform is not representable`)
  }

  return replaceNodeTransform(document, nodeId, () => nextNode)
}

/**
 * Attach a node to `newParentGroupId`, or detach it by passing `null`.
 *
 * The node's world transform is preserved at rest by deriving the new local
 * transform from `inverse(newParentWorld) * oldWorld` and keeping the saved
 * pivot. Cycles, missing parents, singular parent transforms, keyed subtrees
 * and transforms that would require shear are rejected before any snapshot is
 * built.
 */
export function reparentNode(
  document: ProjectDocument,
  nodeId: string,
  newParentGroupId: string | null,
): ProjectDocument {
  const node = requireNode(document, nodeId)

  if (newParentGroupId === node.parentGroupId) {
    return document
  }

  let newParent: GroupRecord | null = null
  if (newParentGroupId !== null) {
    const candidate = document.groups.find(
      (group) => group.id === newParentGroupId,
    )
    if (candidate === undefined) {
      throw new Error(
        `Cannot reparent node "${nodeId}": unknown parent group "${newParentGroupId}"`,
      )
    }
    newParent = candidate

    if (!isPart(node)) {
      const descendants = collectGroupSubtree(document, node.id)
      if (descendants.has(newParentGroupId)) {
        throw new Error(
          `Cannot reparent group "${nodeId}" under its own descendant "${newParentGroupId}"`,
        )
      }
    }
  }

  const subtree = collectSubtreeNodeIds(document, node)
  if (subtreeHasAuthoredKeys(document, subtree)) {
    throw new Error(
      `Cannot reparent node "${nodeId}": its subtree contains animation keys`,
    )
  }

  const newParentWorld =
    newParent === null
      ? new THREE.Matrix4()
      : createNodeWorldMatrix(newParent, document)
  if (!isInvertible(newParentWorld)) {
    throw new Error(
      `Cannot reparent node "${nodeId}": parent "${
        newParent?.id ?? 'root'
      }" has a non-invertible transform`,
    )
  }

  const oldWorld = createNodeWorldMatrix(node, document)
  const handleWorld = oldWorld
    .clone()
    .multiply(
      new THREE.Matrix4().makeTranslation(
        node.pivot.x,
        node.pivot.y,
        node.pivot.z,
      ),
    )

  // Reuse the viewport conversion with the candidate parent substituted, so the
  // pivot is absorbed before decomposition exactly like a handle gesture.
  const candidateNode: PartRecord | GroupRecord = {
    ...node,
    parentGroupId: newParentGroupId,
  }
  const transform = worldMatrixToLocalTransform(
    candidateNode,
    document,
    handleWorld,
  )

  const desiredLocal = newParentWorld.clone().invert().multiply(oldWorld)
  const recomposed = createNodeLocalMatrix({
    ...node,
    position: transform.position,
    rotation: transform.rotation,
    scale: transform.scale,
  })
  if (!matricesClose(recomposed, desiredLocal)) {
    throw new Error(
      `Cannot reparent node "${nodeId}": the new parent transform would require shear`,
    )
  }

  const nextNode: PartRecord | GroupRecord = {
    ...node,
    parentGroupId: newParentGroupId,
    position: { ...transform.position },
    rotation: { ...transform.rotation },
    scale: { ...transform.scale },
  }

  return replaceNodeTransform(document, nodeId, () => nextNode)
}

/** Attach a node to an existing group while preserving its world pose. */
export function attachNode(
  document: ProjectDocument,
  nodeId: string,
  parentGroupId: string,
): ProjectDocument {
  return reparentNode(document, nodeId, parentGroupId)
}

/** Detach a node to the scene root while preserving its world pose. */
export function detachNode(
  document: ProjectDocument,
  nodeId: string,
): ProjectDocument {
  return reparentNode(document, nodeId, null)
}

/** Session-compatible edit for {@link setNodePivot}. */
export function setNodePivotEdit(nodeId: string, pivot: Vec3): DocumentEdit {
  return (document) => setNodePivot(document, nodeId, pivot)
}

/** Session-compatible edit for {@link reparentNode}. */
export function reparentNodeEdit(
  nodeId: string,
  newParentGroupId: string | null,
): DocumentEdit {
  return (document) => reparentNode(document, nodeId, newParentGroupId)
}

/** Session-compatible edit for {@link attachNode}. */
export function attachNodeEdit(
  nodeId: string,
  parentGroupId: string,
): DocumentEdit {
  return (document) => attachNode(document, nodeId, parentGroupId)
}

/** Session-compatible edit for {@link detachNode}. */
export function detachNodeEdit(nodeId: string): DocumentEdit {
  return (document) => detachNode(document, nodeId)
}
