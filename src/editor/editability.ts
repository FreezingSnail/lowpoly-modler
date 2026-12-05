/**
 * Session-only part visibility and lock rules shared by the 3D and 2D editors.
 *
 * These flags deliberately live outside `ProjectDocument`: hiding or locking a
 * part never changes save, export or undo history, and reopening a project
 * starts with every part visible and unlocked. The helpers here are the single
 * source of truth for whether a part, face or group can be edited or painted.
 */

import type { PartRecord, ProjectDocument } from './document'
import { collectGroupPartIds, findNode } from './groupNodes'

/** Session-only view flags keyed by stable part id. */
export interface PartViewState {
  readonly hiddenPartIds: ReadonlySet<string>
  readonly lockedPartIds: ReadonlySet<string>
}

/** Empty view state: every part is visible and editable. */
export const EMPTY_PART_VIEW_STATE: PartViewState = {
  hiddenPartIds: new Set<string>(),
  lockedPartIds: new Set<string>(),
}

/** Build a view state from optional id collections. */
export function createPartViewState(options: {
  hiddenPartIds?: Iterable<string>
  lockedPartIds?: Iterable<string>
} = {}): PartViewState {
  return {
    hiddenPartIds: new Set(options.hiddenPartIds ?? []),
    lockedPartIds: new Set(options.lockedPartIds ?? []),
  }
}

/** Whether a part is hidden from the viewport, picking and UV guides. */
export function isPartHidden(
  partId: string,
  state: PartViewState,
): boolean {
  return state.hiddenPartIds.has(partId)
}

/** Whether a part is visible but protected from edits and paint. */
export function isPartLocked(
  partId: string,
  state: PartViewState,
): boolean {
  return state.lockedPartIds.has(partId)
}

/**
 * Whether a part accepts edits in either view. Hidden parts are not reachable
 * by picking and locked parts reject transforms, reshape actions, deletion and
 * every paint tool.
 */
export function isPartEditable(
  partId: string,
  state: PartViewState,
): boolean {
  return !isPartHidden(partId, state) && !isPartLocked(partId, state)
}

/** Find the part that owns a face id. */
export function findPartContainingFace(
  document: ProjectDocument,
  faceId: string,
): PartRecord | null {
  for (const part of document.parts) {
    if (part.mesh.faces.some((face) => face.id === faceId)) {
      return part
    }
  }
  return null
}

/** Whether a face belongs to a part that can receive paint edits. */
export function isFacePaintable(
  document: ProjectDocument,
  faceId: string,
  state: PartViewState,
): boolean {
  const part = findPartContainingFace(document, faceId)
  return part !== null && isPartEditable(part.id, state)
}

/** Whether a group has at least one locked part anywhere below it. */
export function groupHasLockedPart(
  document: ProjectDocument,
  groupId: string,
  state: PartViewState,
): boolean {
  return collectGroupPartIds(document, groupId).some((partId) =>
    state.lockedPartIds.has(partId),
  )
}

/**
 * Whether a part or group can be transformed. A locked part cannot move; a
 * group containing any locked descendant cannot move until every one is
 * unlocked. Hidden parts still follow their group, because hiding is only a
 * viewport concern.
 */
export function canTransformNode(
  document: ProjectDocument,
  nodeId: string,
  state: PartViewState,
): boolean {
  const node = findNode(document, nodeId)
  if (node === undefined) {
    return false
  }
  if ('mesh' in node) {
    return isPartEditable(node.id, state)
  }
  return !groupHasLockedPart(document, node.id, state)
}

/** Human-readable reason a target cannot be edited, or null when it can. */
export function editableBlockReason(
  partId: string,
  state: PartViewState,
): string | null {
  if (isPartHidden(partId, state)) {
    return 'Hidden part · show it to edit'
  }
  if (isPartLocked(partId, state)) {
    return 'Locked part · unlock it to edit'
  }
  return null
}
