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
 *
 * `deleteEmptyGroup` is the safe default for hierarchy cleanup: it refuses
 * nonempty groups, authored keys, Shared Rig controls and linked-instance
 * nodes before routing the actual removal through `deleteNode`. Callers that
 * deliberately remove a populated assembly opt in with `deleteGroup(..., {
 * subtree: true })`; the shared inventory in `deleteGroupInventory` powers
 * both the editor impact prompt and the MCP `delete-group-preview` query.
 */

import {
  createGroup,
  createIdentityTransform,
  pruneDocumentCinematicRecordsForDeletedNodes,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
} from './document'
import { computeNodesBounds } from './groupNodes'
import { clearCameraBindingsForDeletedNodes } from './cameraBindings'
import { skinEditBlockReason, skinPartIdsBoundToGroup } from './partSkin'
import { pruneTypedLightsForDeletedNodes } from './typedLights'
import { removeAnimationLayersForNode } from './animationLayers'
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

/** Stable reasons an empty-group deletion is refused before any change. */
export type DeleteEmptyGroupFailureCode =
  | 'unknown-group'
  | 'group-not-empty'
  | 'keyed-target'
  | 'delete-group-rig-member'
  | 'linked-instance'

/** Typed refusal from {@link deleteEmptyGroup}. */
export class DeleteEmptyGroupError extends Error {
  readonly code: DeleteEmptyGroupFailureCode

  constructor(code: DeleteEmptyGroupFailureCode, message: string) {
    super(message)
    this.name = 'DeleteEmptyGroupError'
    this.code = code
  }
}

/**
 * Direct child node ids of one group: parts and nested groups only. This is
 * the empty-only boundary for {@link deleteEmptyGroup}; descendants below a
 * direct child never make a group nonempty by themselves.
 */
export function directChildNodeIds(
  document: ProjectDocument,
  groupId: string,
): string[] {
  return [
    ...document.groups
      .filter((group) => group.parentGroupId === groupId)
      .map((group) => group.id),
    ...document.parts
      .filter((part) => part.parentGroupId === groupId)
      .map((part) => part.id),
  ]
}

/** Options for {@link deleteGroup}. */
export interface DeleteGroupOptions {
  /**
   * Remove the whole subtree instead of enforcing the empty-only default.
   * Omitted or `false` keeps the aff.1 behavior and rejects a populated
   * group with `group-not-empty`.
   */
  subtree?: boolean
}

/** Shared descendant inventory used by impact previews and deletions. */
export interface DeleteGroupInventory {
  /** The target group id, followed by every descendant group id in document order. */
  groupIds: string[]
  /** Every part inside the target subtree, in document order. */
  partIds: string[]
  /** Number of faces carried by the removed parts. */
  faceCount: number
  /** Unique clips with at least one track targeting a removed node. */
  clipIds: string[]
  /** Number of tracks removed from clips. */
  trackCount: number
  /** Total authored keys on those removed tracks. */
  keyCount: number
  /**
   * Texture records owned by removed parts. Each is either removed (no
   * surviving face uses it) or re-owned by the first surviving referencing
   * part, matching {@link deleteNode}.
   */
  textureIds: string[]
}

/**
 * Inventory the nodes and tracks a group deletion would remove. With
 * `subtree` false this is just the group itself; with true it follows nested
 * groups and their parts. Unknown ids return an inventory containing only
 * the requested id with zero parts, so callers own the unknown-group
 * rejection. Read-only and deterministic in document order.
 */
export function deleteGroupInventory(
  document: ProjectDocument,
  groupId: string,
  subtree = false,
): DeleteGroupInventory {
  const group = document.groups.find((candidate) => candidate.id === groupId)
  if (group === undefined) {
    return {
      groupIds: [],
      partIds: [],
      faceCount: 0,
      clipIds: [],
      trackCount: 0,
      keyCount: 0,
      textureIds: [],
    }
  }

  const subtreeIds = subtree ? collectGroupSubtree(document, groupId) : null
  const groupIds =
    subtreeIds === null
      ? [groupId]
      : document.groups
          .filter((candidate) => subtreeIds.has(candidate.id))
          .map((candidate) => candidate.id)
  const groupIdSet = new Set(groupIds)
  const parts = document.parts.filter(
    (part) =>
      part.parentGroupId !== null && groupIdSet.has(part.parentGroupId),
  )
  const removedNodeIds = new Set<string>([
    ...groupIds,
    ...parts.map((part) => part.id),
  ])

  const clipIds: string[] = []
  let trackCount = 0
  let keyCount = 0
  for (const clip of document.clips) {
    const removedTracks = clip.tracks.filter((track) =>
      removedNodeIds.has(track.nodeId),
    )
    // M06: layer tracks targeting removed nodes count as removed tracks.
    const removedLayerTracks = (clip.layers ?? []).flatMap((layer) =>
      (layer.tracks ?? []).filter((track) => removedNodeIds.has(track.nodeId)),
    )
    if (removedTracks.length === 0 && removedLayerTracks.length === 0) {
      continue
    }
    clipIds.push(clip.id)
    trackCount += removedTracks.length + removedLayerTracks.length
    keyCount +=
      removedTracks.reduce((sum, track) => sum + track.keys.length, 0) +
      removedLayerTracks.reduce((sum, track) => sum + track.keys.length, 0)
  }

  return {
    groupIds,
    partIds: parts.map((part) => part.id),
    faceCount: parts.reduce((sum, part) => sum + part.mesh.faces.length, 0),
    clipIds,
    trackCount,
    keyCount,
    textureIds: document.textures
      .filter((texture) =>
        parts.some((part) => part.id === texture.ownerPartId),
      )
      .map((texture) => texture.id),
  }
}

/**
 * Why an existing group cannot be deleted, or null when the requested mode
 * is allowed. Empty-only resolves direct children and protects keys before
 * the Shared Rig and linked-instance checks. Subtree mode deliberately
 * removes descendant tracks but still refuses a group whose subtree contains
 * a Shared Rig control or linked-instance node, because those external
 * references cannot be preserved across the removal. Unknown ids and parts
 * are rejected by the caller-owned identity check, mirroring the other group
 * commands.
 */
export function deleteGroupDeletionBlock(
  document: ProjectDocument,
  groupId: string,
  subtree = false,
): { code: Exclude<DeleteEmptyGroupFailureCode, 'unknown-group'>; message: string } | null {
  const group = document.groups.find((candidate) => candidate.id === groupId)
  if (group === undefined) {
    return null
  }

  if (!subtree) {
    const children = directChildNodeIds(document, groupId)
    if (children.length > 0) {
      return {
        code: 'group-not-empty',
        message: `Cannot delete group "${group.name}": it still contains ${children.length} direct ${
          children.length === 1 ? 'child' : 'children'
        }`,
      }
    }

    for (const clip of document.clips) {
      const track = clip.tracks.find((candidate) => candidate.nodeId === groupId)
      if (track !== undefined && track.keys.length > 0) {
        return {
          code: 'keyed-target',
          message: `Cannot delete keyed group "${group.name}": remove its ${track.keys.length} animation ${
            track.keys.length === 1 ? 'key' : 'keys'
          } in clip "${clip.name}" first`,
        }
      }
    }
  }

  const inventory = deleteGroupInventory(document, groupId, subtree)
  const removedNodeIds = new Set<string>([
    ...inventory.groupIds,
    ...inventory.partIds,
  ])
  const removedPartIds = new Set(inventory.partIds)
  const removedFaceIds = new Set(
    document.parts
      .filter((part) => removedPartIds.has(part.id))
      .flatMap((part) => part.mesh.faces.map((face) => face.id)),
  )

  const rig = document.sharedRig
  if (rig !== undefined) {
    const control = rig.controls.find(
      (candidate) =>
        removedNodeIds.has(candidate.groupId) ||
        removedNodeIds.has(rig.rootGroupId),
    )
    if (control !== undefined) {
      return {
        code: 'delete-group-rig-member',
        message: subtree
          ? `Cannot delete group "${group.name}": its subtree contains Shared Rig control "${control.bindingName}" of "${rig.exportNamespace}"`
          : `Cannot delete group "${group.name}": it is Shared Rig control "${control.bindingName}" of "${rig.exportNamespace}"`,
      }
    }
  }

  const link = document.instanceLinks?.find(
    (candidate) =>
      removedNodeIds.has(candidate.sourceGroupId) ||
      removedNodeIds.has(candidate.copyRootId) ||
      Object.entries(candidate.nodeIds).some(
        ([sourceId, copyId]) =>
          removedNodeIds.has(sourceId) || removedNodeIds.has(copyId),
      ) ||
      Object.entries(candidate.faceIds).some(
        ([sourceFaceId, copyFaceId]) =>
          removedFaceIds.has(sourceFaceId) || removedFaceIds.has(copyFaceId),
      ),
  )
  if (link !== undefined) {
    return {
      code: 'linked-instance',
      message: `Cannot delete group "${group.name}": ${
        subtree ? 'its subtree is' : 'it is'
      } referenced by a linked instance${
        removedNodeIds.has(link.sourceGroupId) ? ' as its source' : ''
      }; detach it with make-unique first`,
    }
  }

  return null
}

/**
 * Empty-only wrapper kept for callers and tests from aff.1. Equivalent to
 * {@link deleteGroupDeletionBlock} with the default mode.
 */
export function emptyGroupDeletionBlock(
  document: ProjectDocument,
  groupId: string,
): { code: Exclude<DeleteEmptyGroupFailureCode, 'unknown-group'>; message: string } | null {
  return deleteGroupDeletionBlock(document, groupId, false)
}

/**
 * Delete one group after the shared protection checks. The group itself
 * must exist; parts are rejected by the caller. The default refuses nonempty
 * groups, keyed groups, Shared Rig controls and linked-instance nodes with a
 * typed {@link DeleteEmptyGroupError} before any change. `subtree: true`
 * removes nested groups/parts and their tracks instead, while still refusing
 * locked targets (at the policy layer), broken external references, Shared
 * Rig conflicts and linked dependencies. Both modes route through
 * {@link deleteNode} so texture ownership, track cleanup and the
 * one-undo-step session contract stay identical.
 */
export function deleteGroup(
  document: ProjectDocument,
  groupId: string,
  options: DeleteGroupOptions = {},
): ProjectDocument {
  if (!document.groups.some((group) => group.id === groupId)) {
    throw new DeleteEmptyGroupError(
      'unknown-group',
      `Cannot delete unknown group "${groupId}"`,
    )
  }

  const block = deleteGroupDeletionBlock(
    document,
    groupId,
    options.subtree === true,
  )
  if (block !== null) {
    throw new DeleteEmptyGroupError(block.code, block.message)
  }

  return deleteNode(document, groupId)
}

/** Delete one empty group; equivalent to {@link deleteGroup} with the default. */
export function deleteEmptyGroup(
  document: ProjectDocument,
  groupId: string,
): ProjectDocument {
  return deleteGroup(document, groupId, { subtree: false })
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

  // Native skins (S3): never let a deletion dangle skin records or joint
  // references. Unbind explicitly first; the reason names the weight loss.
  if ((document.skins?.length ?? 0) > 0) {
    for (const deletedPartId of deletedPartIds) {
      const reason = skinEditBlockReason(document, deletedPartId, 'delete-part')
      if (reason !== null) throw new Error(reason)
    }
    for (const deletedGroupId of deletedGroupIds) {
      const bound = skinPartIdsBoundToGroup(document, deletedGroupId)
      if (bound.length > 0) {
        throw new Error(
          `deleting rig control "${deletedGroupId}" would leave skin(s) on part(s) ${bound.map((id) => `"${id}"`).join(', ')} referencing unregistered bindings; unbind explicitly first`,
        )
      }
    }
  }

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
  // Typed property lanes (M03) scrub in the same step for parity: a node
  // `visible` lane outliving its target would fail document validation at
  // load. Emptied lane lists omit the field so legacy bytes stay identical.
  const deletedNodeIds = new Set<string>([
    ...deletedGroupIds,
    ...deletedPartIds,
  ])
  const clips = document.clips.map((clip) => {
    const tracks = clip.tracks.filter(
      (track) => !deletedNodeIds.has(track.nodeId),
    )
    const propertyTracks = (clip.propertyTracks ?? []).filter(
      (lane) =>
        !(lane.targetKind === 'node' && deletedNodeIds.has(lane.targetId)),
    )
    const tracksChanged = tracks.length !== clip.tracks.length
    const lanesChanged = propertyTracks.length !== (clip.propertyTracks?.length ?? 0)
    // M06: layer pose tracks and node property lanes targeting deleted
    // nodes scrub in the same undo step; a layer left empty stays a valid
    // (inert) record. Unaffected clips keep their identity below.
    const layersTouchDeleted = (clip.layers ?? []).some(
      (layer) =>
        (layer.tracks ?? []).some((track) => deletedNodeIds.has(track.nodeId)) ||
        (layer.propertyTracks ?? []).some(
          (lane) =>
            lane.targetKind === 'node' && deletedNodeIds.has(lane.targetId),
        ),
    )
    if (!tracksChanged && !lanesChanged && !layersTouchDeleted) return clip
    let layers = clip.layers
    if (layersTouchDeleted && layers !== undefined) {
      layers = layers
      for (const deletedNodeId of deletedNodeIds) {
        layers = removeAnimationLayersForNode(layers, deletedNodeId)
      }
      if (layers.length === 0) layers = undefined
    }
    const withLayers = layers === undefined ? { ...clip, tracks } : { ...clip, tracks, layers }
    if (!lanesChanged) return withLayers
    if (propertyTracks.length === 0) {
      const { propertyTracks: _removed, ...rest } = withLayers
      void _removed
      return rest
    }
    return { ...withLayers, propertyTracks }
  })

  const nextDocument: ProjectDocument = {
    ...document,
    groups,
    parts,
    textures,
    clips,
    ...(document.recipes === undefined
      ? {}
      : {
          recipes: document.recipes.filter((recipe) =>
            recipe.kind === 'radial-assembly'
              ? !deletedNodeIds.has(recipe.sourceGroupId) &&
                recipe.ownership.slots.every((slot) =>
                  slot.nodes.every((node) => !deletedNodeIds.has(node.nodeId)),
                )
              : recipe.kind === 'paired-control-surfaces'
                ? !deletedNodeIds.has(recipe.sourceGroupId) &&
                  !deletedNodeIds.has(recipe.params.hullPartId) &&
                  recipe.ownership.mounts.every(
                    (mount) =>
                      !deletedNodeIds.has(mount.mountGroupId) &&
                      !deletedNodeIds.has(mount.surfacePartId),
                  )
                : recipe.kind === 'curved-armor'
                  ? recipe.ownership.supportIds.every(
                      (id) => !deletedNodeIds.has(id),
                    ) &&
                    recipe.ownership.childIds.every(
                      (id) => !deletedNodeIds.has(id),
                    )
                  : !deletedPartIds.has(recipe.partId),
          ),
        }),
  }
  // Camera node bindings and typed-light parent/aim references must never
  // outlive their deleted nodes: clear them in the same undo step.
  // R3 (1.17 repair): M08 routes / M09 constraints / M10 rigs referencing
  // deleted nodes scrub (with route cascade) in the same step, exactly
  // like tracks, lanes, recipes, bindings and typed lights above.
  return pruneDocumentCinematicRecordsForDeletedNodes(
    clearCameraBindingsForDeletedNodes(
      pruneTypedLightsForDeletedNodes(nextDocument, deletedNodeIds),
      deletedNodeIds,
    ),
    deletedNodeIds,
  )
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

/** Session-compatible edit for {@link deleteGroup} in the requested mode. */
export function deleteGroupEdit(
  groupId: string,
  options: DeleteGroupOptions = {},
): DocumentEdit {
  return (document) => deleteGroup(document, groupId, options)
}

/** Session-compatible edit for {@link deleteEmptyGroup}. */
export function deleteEmptyGroupEdit(groupId: string): DocumentEdit {
  return (document) => deleteEmptyGroup(document, groupId)
}

/** Session-compatible edit for {@link groupSiblings}. */
export function groupSiblingsEdit(
  nodeIds: readonly string[],
  options: GroupSiblingsOptions,
): DocumentEdit {
  return (document) => groupSiblings(document, nodeIds, options)
}
