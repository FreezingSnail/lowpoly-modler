/**
 * Shared edit policy for the human editor and automation.
 *
 * Both entry points resolve their targets against the document they are
 * about to mutate (a committed snapshot in the UI, the mutable working
 * document while a batch is being planned) and consult the same
 * session-only lock state from `editability`. A locked target never
 * reaches the underlying document edit; callers receive a typed block
 * and map it to their own feedback (a status line in the UI, an indexed
 * issue in an automation batch). Visibility is deliberately not part of
 * this policy: an explicitly addressed hidden part may still be deleted
 * while it is unlocked.
 *
 * Deletion was the first operation routed through this seam. Rest
 * transforms, pivot and geometry changes, and paint writes now resolve
 * through the same lock-only resolvers below; new operations should add
 * a resolver (or reuse one) instead of growing per-caller lock checks.
 * Callers that mutate through a helper (the batch planner) consult a
 * resolver and map a block to their own indexed issue; callers that
 * need the mutated document back (deletion) go through a `WithPolicy`
 * wrapper. Animation authoring and duplication deliberately bypass
 * this policy: keying a locked part and reading locked geometry into
 * fresh ids stay allowed, exactly as before.
 */

import type { ProjectDocument } from './document'
import {
  findPartContainingFace,
  isPartLocked,
  type PartViewState,
} from './editability'
import { collectGroupPartIds, findNode } from './groupNodes'
import {
  deleteGroup,
  deleteGroupInventory,
  deleteNode,
  type DeleteGroupOptions,
} from './partEdits'

/** A part (or parts) protected by a session lock from the requested edit. */
export interface PartLockedBlock {
  readonly kind: 'part-locked'
  /** Locked target ids resolved against the working document, in order. */
  readonly partIds: readonly string[]
  readonly message: string
}

/** Typed reason the shared edit policy rejects an operation. */
export type EditPolicyBlock = PartLockedBlock

/** Outcome of a policy-checked edit: the new document, or the block. */
export type EditPolicyResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly block: EditPolicyBlock }

/**
 * The lock block for one part resolved against `document`, or null when
 * the part is unlocked or is not present in the document at all. Absence
 * is left to the caller so unknown-target reporting stays in its
 * existing boundary (UI selection filtering, DSL `unknown-part`).
 */
export function partLockedBlock(
  document: ProjectDocument,
  partId: string,
  viewState: PartViewState,
): PartLockedBlock | null {
  const exists = document.parts.some((part) => part.id === partId)
  if (!exists || !isPartLocked(partId, viewState)) {
    return null
  }
  return {
    kind: 'part-locked',
    partIds: [partId],
    message: `part "${partId}" is locked`,
  }
}

/**
 * Locked ids among `candidatePartIds`, in candidate order, resolved
 * against `document` so stale lock entries for absent parts never
 * block an edit.
 */
function lockedPartIdsAmong(
  document: ProjectDocument,
  candidatePartIds: readonly string[],
  viewState: PartViewState,
): string[] {
  const existing = new Set(document.parts.map((part) => part.id))
  const locked: string[] = []
  for (const partId of candidatePartIds) {
    if (
      existing.has(partId) &&
      isPartLocked(partId, viewState) &&
      !locked.includes(partId)
    ) {
      locked.push(partId)
    }
  }
  return locked
}

function lockBlock(lockedPartIds: readonly string[]): PartLockedBlock {
  return {
    kind: 'part-locked',
    partIds: lockedPartIds,
    message:
      lockedPartIds.length === 1
        ? `part "${lockedPartIds[0]}" is locked`
        : `${lockedPartIds.length} parts are locked`,
  }
}

/**
 * The lock block for a set of directly addressed parts, or null when
 * none of them is locked. Hidden parts never block: this policy is
 * lock-only, so an explicitly addressed hidden part stays editable.
 */
export function partsLockedBlock(
  document: ProjectDocument,
  partIds: readonly string[],
  viewState: PartViewState,
): PartLockedBlock | null {
  const lockedPartIds = lockedPartIdsAmong(document, partIds, viewState)
  return lockedPartIds.length > 0 ? lockBlock(lockedPartIds) : null
}

/**
 * The lock block for moving one node: the part itself, or every locked
 * descendant of a group (including nested groups). Hidden descendants
 * still follow their group and never block. Unknown nodes return null
 * so callers keep their existing unknown-target reporting.
 */
export function nodeLockedBlock(
  document: ProjectDocument,
  nodeId: string,
  viewState: PartViewState,
): PartLockedBlock | null {
  const node = findNode(document, nodeId)
  if (node === undefined) {
    return null
  }
  if ('mesh' in node) {
    return partLockedBlock(document, node.id, viewState)
  }
  const lockedPartIds = lockedPartIdsAmong(
    document,
    collectGroupPartIds(document, node.id),
    viewState,
  )
  if (lockedPartIds.length === 0) {
    return null
  }
  return {
    kind: 'part-locked',
    partIds: lockedPartIds,
    message:
      lockedPartIds.length === 1
        ? `group "${node.id}" contains locked part "${lockedPartIds[0]}"`
        : `group "${node.id}" contains ${lockedPartIds.length} locked parts`,
  }
}

/**
 * The lock block for a face write (fill, shape, paintable allocation):
 * only the part that owns the face matters, because the write is
 * clipped to that face's writable region on a possibly shared page.
 * Other parts mapped into the same texture do not block it. Unknown
 * faces return null for the caller's unknown-face reporting.
 */
export function faceLockedBlock(
  document: ProjectDocument,
  faceId: string,
  viewState: PartViewState,
): PartLockedBlock | null {
  const owner = findPartContainingFace(document, faceId)
  if (owner === null) {
    return null
  }
  return partLockedBlock(document, owner.id, viewState)
}

/**
 * The lock block for a whole-page replacement (external texture
 * link): the replacement can touch every mapped region of the page,
 * so any locked part with a face mapped into the texture blocks it.
 * Parts mapped only into other textures never block. A texture with
 * no mapped faces returns null.
 */
export function texturePageLockedBlock(
  document: ProjectDocument,
  textureId: string,
  viewState: PartViewState,
): PartLockedBlock | null {
  const mappedPartIds = document.parts
    .filter((part) =>
      part.mesh.faces.some((face) => face.textureId === textureId),
    )
    .map((part) => part.id)
  const lockedPartIds = lockedPartIdsAmong(document, mappedPartIds, viewState)
  if (lockedPartIds.length === 0) {
    return null
  }
  return {
    kind: 'part-locked',
    partIds: lockedPartIds,
    message:
      lockedPartIds.length === 1
        ? `texture page "${textureId}" is mapped to locked part "${lockedPartIds[0]}"`
        : `texture page "${textureId}" is mapped to ${lockedPartIds.length} locked parts`,
  }
}

/**
 * Delete one part through the shared policy. Unknown ids keep the
 * existing `deleteNode` failure; a locked part returns a block instead
 * of a new document and leaves the input untouched.
 */
export function deletePartWithPolicy(
  document: ProjectDocument,
  partId: string,
  viewState: PartViewState,
): EditPolicyResult<ProjectDocument> {
  return deletePartsWithPolicy(document, [partId], viewState)
}

/**
 * Delete parts atomically through the shared policy: every target is
 * resolved against `document` first, and when any of them is locked the
 * whole operation is blocked (no partial deletion). On success the
 * deletion itself is the existing `deleteNode` cleanup, so texture
 * ownership and animation tracks behave exactly as before.
 */
export function deletePartsWithPolicy(
  document: ProjectDocument,
  partIds: readonly string[],
  viewState: PartViewState,
): EditPolicyResult<ProjectDocument> {
  const block = partsLockedBlock(document, partIds, viewState)
  if (block !== null) {
    return { ok: false, block }
  }

  return {
    ok: true,
    value: partIds.reduce(
      (next, partId) => deleteNode(next, partId),
      document,
    ),
  }
}

/**
 * Delete one group through the shared policy. The default empty-only mode
 * checks a session lock on the group id itself, exactly as socket creation
 * treats a locked group. Subtree mode resolves the shared descendant
 * inventory and refuses when any descendant part or group is locked, so a
 * recursive removal can never delete protected work. Protection of direct
 * children, keys, rig membership and linked mappings stays in `deleteGroup`,
 * and the caller maps its typed refusal to its own feedback.
 */
export function deleteGroupWithPolicy(
  document: ProjectDocument,
  groupId: string,
  viewState: PartViewState,
  options: DeleteGroupOptions = {},
): EditPolicyResult<ProjectDocument> {
  const group = document.groups.find((candidate) => candidate.id === groupId)
  if (group !== undefined) {
    if (options.subtree === true) {
      const inventory = deleteGroupInventory(document, groupId, true)
      const lockedNodeIds = [...inventory.groupIds, ...inventory.partIds].filter(
        (nodeId) => isPartLocked(nodeId, viewState),
      )
      if (lockedNodeIds.length > 0) {
        return {
          ok: false,
          block: {
            kind: 'part-locked',
            partIds: lockedNodeIds,
            message:
              lockedNodeIds.length === 1
                ? `node "${lockedNodeIds[0]}" inside group "${group.id}" is locked`
                : `${lockedNodeIds.length} nodes inside group "${group.id}" are locked`,
          },
        }
      }
    } else if (isPartLocked(group.id, viewState)) {
      return {
        ok: false,
        block: {
          kind: 'part-locked',
          partIds: [group.id],
          message: `group "${group.id}" is locked`,
        },
      }
    }
  }

  return {
    ok: true,
    value: deleteGroup(document, groupId, options),
  }
}

/** Empty-only wrapper kept for editor call sites from aff.1. */
export function deleteEmptyGroupWithPolicy(
  document: ProjectDocument,
  groupId: string,
  viewState: PartViewState,
): EditPolicyResult<ProjectDocument> {
  return deleteGroupWithPolicy(document, groupId, viewState, {
    subtree: false,
  })
}
