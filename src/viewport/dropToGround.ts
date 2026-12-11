/**
 * Rest a part or a whole selection on the world ground plane (Y = 0).
 *
 * Bounds are measured from the actual transformed mesh vertices, not from a
 * renderer bounding box, so rotation and non-uniform parent scale are handled
 * exactly. One world-space Y delta moves every selected node together and is
 * converted into each node's parent space; local rotation, scale and pivot are
 * left untouched. These helpers are pure and session-compatible.
 */

import * as THREE from 'three'
import type {
  NodeRecord,
  PartRecord,
  ProjectDocument,
  Vec3,
} from '../editor/document'
import { collectGroupPartIds, findNode } from '../editor/groupNodes'
import type { DocumentEdit } from '../editor/session'
import { createParentWorldMatrix, createPartWorldMatrix } from '../scene/sceneMath'

export interface WorldVertexBounds {
  min: Vec3
  max: Vec3
  center: Vec3
  size: Vec3
}

/** Exact enough to treat an already-grounded selection as a no-op. */
const GROUND_EPSILON = 1e-9

function selectedParts(
  document: ProjectDocument,
  nodeIds: readonly string[],
): PartRecord[] {
  const partIds = new Set<string>()

  for (const nodeId of nodeIds) {
    const node = findNode(document, nodeId)
    if (node === undefined) {
      throw new Error(`Cannot measure unknown node "${nodeId}"`)
    }

    const ids = 'mesh' in node ? [node.id] : collectGroupPartIds(document, node.id)
    for (const partId of ids) {
      partIds.add(partId)
    }
  }

  return document.parts.filter((part) => partIds.has(part.id))
}

/**
 * Bounds of every transformed mesh vertex below the selected nodes. Returns
 * null when the selection contains no vertices.
 */
export function computeWorldVertexBounds(
  document: ProjectDocument,
  nodeIds: readonly string[],
): WorldVertexBounds | null {
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  let found = false
  const point = new THREE.Vector3()

  for (const part of selectedParts(document, nodeIds)) {
    const worldMatrix = createPartWorldMatrix(part, document)
    for (const vertex of part.mesh.vertices) {
      point
        .set(vertex.position.x, vertex.position.y, vertex.position.z)
        .applyMatrix4(worldMatrix)
      minX = Math.min(minX, point.x)
      minY = Math.min(minY, point.y)
      minZ = Math.min(minZ, point.z)
      maxX = Math.max(maxX, point.x)
      maxY = Math.max(maxY, point.y)
      maxZ = Math.max(maxZ, point.z)
      found = true
    }
  }

  if (!found) {
    return null
  }

  return {
    min: { x: minX, y: minY, z: minZ },
    max: { x: maxX, y: maxY, z: maxZ },
    center: {
      x: (minX + maxX) / 2,
      y: (minY + maxY) / 2,
      z: (minZ + maxZ) / 2,
    },
    size: { x: maxX - minX, y: maxY - minY, z: maxZ - minZ },
  }
}

function isAncestorSelected(
  node: NodeRecord,
  selectedIds: ReadonlySet<string>,
  groupsById: ReadonlyMap<string, NodeRecord>,
): boolean {
  const seen = new Set<string>([node.id])
  let parentId = node.parentGroupId

  while (parentId !== null) {
    if (selectedIds.has(parentId)) {
      return true
    }
    if (seen.has(parentId)) {
      break
    }
    seen.add(parentId)
    parentId = groupsById.get(parentId)?.parentGroupId ?? null
  }

  return false
}

function movedNode<T extends NodeRecord>(
  node: T,
  delta: Vec3,
  document: ProjectDocument,
): T {
  const inverseParent = createParentWorldMatrix(node, document).invert()
  const localDelta = new THREE.Vector4(delta.x, delta.y, delta.z, 0).applyMatrix4(
    inverseParent,
  )

  return {
    ...node,
    position: {
      x: node.position.x + localDelta.x,
      y: node.position.y + localDelta.y,
      z: node.position.z + localDelta.z,
    },
  }
}

/**
 * Translate selected nodes by one world-space delta. When both an ancestor and
 * a descendant are selected, only the ancestor moves so the descendant is not
 * displaced twice.
 */
export function translateNodesInWorld(
  document: ProjectDocument,
  nodeIds: readonly string[],
  delta: Vec3,
): ProjectDocument {
  if (delta.x === 0 && delta.y === 0 && delta.z === 0) {
    return document
  }

  const nodes = nodeIds.map((nodeId) => {
    const node = findNode(document, nodeId)
    if (node === undefined) {
      throw new Error(`Cannot move unknown node "${nodeId}"`)
    }
    return node
  })
  const selectedIds = new Set(nodes.map((node) => node.id))
  const groupsById = new Map(document.groups.map((group) => [group.id, group]))
  const rootIds = new Set(
    nodes
      .filter((node) => !isAncestorSelected(node, selectedIds, groupsById))
      .map((node) => node.id),
  )

  return {
    ...document,
    groups: document.groups.map((group) =>
      rootIds.has(group.id) ? movedNode(group, delta, document) : group,
    ),
    parts: document.parts.map((part) =>
      rootIds.has(part.id) ? movedNode(part, delta, document) : part,
    ),
  }
}

/**
 * Move the selection so its combined lowest transformed vertex rests at
 * Y = 0. Returns the same document for an empty or already-grounded selection.
 */
export function dropNodesToGround(
  document: ProjectDocument,
  nodeIds: readonly string[],
): ProjectDocument {
  const bounds = computeWorldVertexBounds(document, nodeIds)
  if (bounds === null) {
    return document
  }

  const deltaY = -bounds.min.y
  if (Math.abs(deltaY) < GROUND_EPSILON) {
    return document
  }

  return translateNodesInWorld(document, nodeIds, {
    x: 0,
    y: deltaY,
    z: 0,
  })
}

/** Session-compatible edit that becomes one undo step. */
export function dropNodesToGroundEdit(nodeIds: readonly string[]): DocumentEdit {
  return (document) => dropNodesToGround(document, nodeIds)
}
