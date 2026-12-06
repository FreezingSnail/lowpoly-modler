/**
 * Plain document edits for naming, grouping, and deleting parts and groups.
 *
 * Every function receives a committed snapshot and returns a new snapshot; it
 * never mutates the input. Callers route finished operations through
 * `EditorSession.apply` so each edit becomes exactly one undo step.
 *
 * Grouping inserts a group at the siblings' existing parent without touching
 * any child transform. The group's saved pivot sits at the centre of the
 * selected geometry; position matches it and rotation/scale are identity, so
 * the new group's local matrix is the identity and every selected node keeps
 * its world placement.
 *
 * Deleting a group removes its whole subtree. A texture owned by a deleted
 * part is removed only when no surviving face uses it; otherwise ownership
 * moves to the first surviving part that references the texture.
 */

import {
  createGroup,
  createIdentityTransform,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
} from './document'
import { computeNodesBounds } from './groupNodes'
import type { DocumentEdit } from './session'

export interface GroupSiblingsOptions {
  /** Stable id for the new group. Must not collide with an existing node id. */
  id: string
  /** Non-empty display name for the new group. */
  name: string
}

function requireNonEmpty(value: string, label: string): void {
  if (value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`)
  }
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

/**
 * Rename a part or group. Names are not required to be unique. Unknown ids or
 * blank names throw instead of silently leaving a dangling UI reference.
 */
export function renameNode(
  document: ProjectDocument,
  nodeId: string,
  name: string,
): ProjectDocument {
  requireNonEmpty(name, 'node name')

  if (document.parts.some((part) => part.id === nodeId)) {
    return {
      ...document,
      parts: document.parts.map((part) =>
        part.id === nodeId ? { ...part, name } : part,
      ),
    }
  }

  if (document.groups.some((group) => group.id === nodeId)) {
    return {
      ...document,
      groups: document.groups.map((group) =>
        group.id === nodeId ? { ...group, name } : group,
      ),
    }
  }

  throw new Error(`Cannot rename unknown node "${nodeId}"`)
}

/** Collect a group id together with every descendant group id. */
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
 * Remove a part, or a whole group subtree. Surviving parts keep every
 * reference valid: no face points at a removed texture and every retained
 * texture names an existing owner part.
 */
export function deleteNode(
  document: ProjectDocument,
  nodeId: string,
): ProjectDocument {
  const part = document.parts.find((candidate) => candidate.id === nodeId)
  const group = document.groups.find((candidate) => candidate.id === nodeId)

  if (part === undefined && group === undefined) {
    throw new Error(`Cannot delete unknown node "${nodeId}"`)
  }

  const deletedGroupIds =
    group === undefined
      ? new Set<string>()
      : collectGroupSubtree(document, group.id)
  const deletedPartIds = new Set<string>(
    part === undefined
      ? document.parts
          .filter(
            (candidate) =>
              candidate.parentGroupId !== null &&
              deletedGroupIds.has(candidate.parentGroupId),
          )
          .map((candidate) => candidate.id)
      : [part.id],
  )

  const groups = document.groups.filter(
    (candidate) => !deletedGroupIds.has(candidate.id),
  )
  const parts = document.parts.filter(
    (candidate) => !deletedPartIds.has(candidate.id),
  )

  // First surviving part in document order becomes the replacement owner when
  // a deleted part's texture is still referenced by other parts.
  const survivingOwnerByTexture = new Map<string, string>()
  for (const survivingPart of parts) {
    for (const face of survivingPart.mesh.faces) {
      if (
        face.textureId !== null &&
        !survivingOwnerByTexture.has(face.textureId)
      ) {
        survivingOwnerByTexture.set(face.textureId, survivingPart.id)
      }
    }
  }

  const textures = document.textures.flatMap<TextureRecord>((texture) => {
    if (!deletedPartIds.has(texture.ownerPartId)) {
      return [texture]
    }

    const nextOwnerId = survivingOwnerByTexture.get(texture.id)
    if (nextOwnerId === undefined) {
      return []
    }

    return [{ ...texture, ownerPartId: nextOwnerId }]
  })

  // Remove every track that targets a deleted node, in the same edit as the
  // geometry deletion. Renaming a surviving node keeps its track, and an
  // emptied clip stays valid because it may be authored again later.
  const deletedNodeIds = new Set<string>([
    ...deletedGroupIds,
    ...deletedPartIds,
  ])
  const clips = document.clips.map((clip) => {
    const tracks = clip.tracks.filter(
      (track) => !deletedNodeIds.has(track.nodeId),
    )
    return tracks.length === clip.tracks.length ? clip : { ...clip, tracks }
  })

  return { ...document, groups, parts, textures, clips }
}

/**
 * Put the selected sibling nodes under a new identity group at their existing
 * parent. All selected ids must exist, be unique, and share one parent.
 */
export function groupSiblings(
  document: ProjectDocument,
  nodeIds: readonly string[],
  options: GroupSiblingsOptions,
): ProjectDocument {
  if (nodeIds.length === 0) {
    throw new Error('Cannot group an empty selection')
  }

  requireNonEmpty(options.id, 'group id')
  requireNonEmpty(options.name, 'group name')

  const uniqueIds = new Set(nodeIds)
  if (uniqueIds.size !== nodeIds.length) {
    throw new Error('Cannot group duplicate node ids')
  }

  if (
    document.parts.some((part) => part.id === options.id) ||
    document.groups.some((group) => group.id === options.id)
  ) {
    throw new Error(`Cannot create group "${options.id}": id already exists`)
  }

  const selected = nodeIds.map((nodeId) => {
    const node = findNode(document, nodeId)
    if (node === undefined) {
      throw new Error(`Cannot group unknown node "${nodeId}"`)
    }
    return node
  })

  const parentGroupId = selected[0].parentGroupId
  for (const node of selected) {
    if (node.parentGroupId !== parentGroupId) {
      throw new Error('Cannot group nodes that are not siblings')
    }
  }

  // Put the saved pivot at the centre of the selected geometry. Position and
  // pivot share the same point while rotation and scale stay identity, so the
  // group's local matrix remains the identity and every child keeps its world
  // placement.
  const bounds = computeNodesBounds(document, nodeIds)
  const pivot = bounds?.center ?? { x: 0, y: 0, z: 0 }
  const transform = createIdentityTransform()
  transform.position = { ...pivot }
  transform.pivot = { ...pivot }

  const group = createGroup({
    id: options.id,
    name: options.name,
    parentGroupId,
    transform,
  })

  return {
    ...document,
    groups: [
      ...document.groups.map((candidate) =>
        uniqueIds.has(candidate.id)
          ? { ...candidate, parentGroupId: group.id }
          : candidate,
      ),
      group,
    ],
    parts: document.parts.map((candidate) =>
      uniqueIds.has(candidate.id)
        ? { ...candidate, parentGroupId: group.id }
        : candidate,
    ),
  }
}

/** Session-compatible edit for {@link renameNode}. */
export function renameNodeEdit(nodeId: string, name: string): DocumentEdit {
  return (document) => renameNode(document, nodeId, name)
}

/** Session-compatible edit for {@link deleteNode}. */
export function deleteNodeEdit(nodeId: string): DocumentEdit {
  return (document) => deleteNode(document, nodeId)
}

/** Session-compatible edit for {@link groupSiblings}. */
export function groupSiblingsEdit(
  nodeIds: readonly string[],
  options: GroupSiblingsOptions,
): DocumentEdit {
  return (document) => groupSiblings(document, nodeIds, options)
}
