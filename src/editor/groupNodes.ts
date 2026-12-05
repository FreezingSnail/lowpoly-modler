/**
 * Plain document helpers for group selection, framing and pivots.
 *
 * A group row can be selected without selecting a mesh part. These helpers
 * resolve a group's descendant parts, including nested groups, and measure
 * their geometry in the group's parent space so grouping can place the saved
 * pivot where the parts actually are.
 */

import type {
  GroupRecord,
  NodeRecord,
  PartRecord,
  ProjectDocument,
  Vec3,
} from './document'

export interface NodeBounds {
  min: Vec3
  max: Vec3
  center: Vec3
  size: Vec3
}

export function findNode(
  document: ProjectDocument,
  nodeId: string,
): PartRecord | GroupRecord | undefined {
  return (
    document.parts.find((part) => part.id === nodeId) ??
    document.groups.find((group) => group.id === nodeId)
  )
}

function isPart(node: NodeRecord): node is PartRecord {
  return 'mesh' in node
}

/**
 * Every part below a group, in document order. Nested group contents are
 * included; the group itself is not a part.
 */
export function collectGroupPartIds(
  document: ProjectDocument,
  groupId: string,
): string[] {
  const groupsById = new Map(
    document.groups.map((group) => [group.id, group] as const),
  )
  const groupIds = new Set<string>([groupId])
  let expanded = true

  while (expanded) {
    expanded = false
    for (const group of document.groups) {
      if (
        group.parentGroupId !== null &&
        groupIds.has(group.parentGroupId) &&
        !groupIds.has(group.id)
      ) {
        groupIds.add(group.id)
        expanded = true
      }
    }
  }

  return document.parts
    .filter((part) => {
      let parentId = part.parentGroupId
      const seen = new Set<string>()
      while (parentId !== null && !seen.has(parentId)) {
        if (groupIds.has(parentId)) {
          return true
        }
        seen.add(parentId)
        parentId = groupsById.get(parentId)?.parentGroupId ?? null
      }
      return false
    })
    .map((part) => part.id)
}

function applyNodeLocal(node: NodeRecord, point: Vec3): Vec3 {
  const scaledX = (point.x - node.pivot.x) * node.scale.x
  const scaledY = (point.y - node.pivot.y) * node.scale.y
  const scaledZ = (point.z - node.pivot.z) * node.scale.z
  const { x: qx, y: qy, z: qz, w: qw } = node.rotation

  const tx = 2 * (qy * scaledZ - qz * scaledY)
  const ty = 2 * (qz * scaledX - qx * scaledZ)
  const tz = 2 * (qx * scaledY - qy * scaledX)

  return {
    x:
      node.position.x +
      scaledX +
      qw * tx +
      (qy * tz - qz * ty),
    y:
      node.position.y +
      scaledY +
      qw * ty +
      (qz * tx - qx * tz),
    z:
      node.position.z +
      scaledZ +
      qw * tz +
      (qx * ty - qy * tx),
  }
}

function applyPath(path: readonly NodeRecord[], point: Vec3): Vec3 {
  let result = point
  for (let index = path.length - 1; index >= 0; index -= 1) {
    result = applyNodeLocal(path[index], result)
  }
  return result
}

interface PartPath {
  part: PartRecord
  /** Selected node first, then each nested node down to the part. */
  path: NodeRecord[]
}

function collectPartPaths(
  document: ProjectDocument,
  root: NodeRecord,
): PartPath[] {
  const groupsByParent = new Map<string | null, GroupRecord[]>()
  for (const group of document.groups) {
    const bucket = groupsByParent.get(group.parentGroupId) ?? []
    bucket.push(group)
    groupsByParent.set(group.parentGroupId, bucket)
  }

  const partsByParent = new Map<string | null, PartRecord[]>()
  for (const part of document.parts) {
    const bucket = partsByParent.get(part.parentGroupId) ?? []
    bucket.push(part)
    partsByParent.set(part.parentGroupId, bucket)
  }

  const result: PartPath[] = []
  const visit = (node: NodeRecord, path: NodeRecord[]): void => {
    const nextPath = [...path, node]
    if (isPart(node)) {
      result.push({ part: node, path: nextPath })
      return
    }

    for (const group of groupsByParent.get(node.id) ?? []) {
      visit(group, nextPath)
    }
    for (const part of partsByParent.get(node.id) ?? []) {
      visit(part, nextPath)
    }
  }

  visit(root, [])
  return result
}

/**
 * Geometry bounds of the selected nodes in their shared parent's space.
 * Returns null when the selection has no mesh vertices, for example a group
 * containing only empty parts.
 */
export function computeNodesBounds(
  document: ProjectDocument,
  nodeIds: readonly string[],
): NodeBounds | null {
  const nodes = nodeIds.map((nodeId) => {
    const node = findNode(document, nodeId)
    if (node === undefined) {
      throw new Error(`Cannot measure unknown node "${nodeId}"`)
    }
    return node
  })

  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  let found = false

  for (const node of nodes) {
    for (const { part, path } of collectPartPaths(document, node)) {
      for (const vertex of part.mesh.vertices) {
        const point = applyPath(path, vertex.position)
        minX = Math.min(minX, point.x)
        minY = Math.min(minY, point.y)
        minZ = Math.min(minZ, point.z)
        maxX = Math.max(maxX, point.x)
        maxY = Math.max(maxY, point.y)
        maxZ = Math.max(maxZ, point.z)
        found = true
      }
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
