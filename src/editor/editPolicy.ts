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
 * Deletion is the first operation routed through this seam. Transform,
 * geometry and paint operations will extend {@link EditPolicyBlock} with
 * their own kinds instead of growing per-caller lock checks.
 */

import type { ProjectDocument } from './document'
import { isPartLocked, type PartViewState } from './editability'
import { deleteNode } from './partEdits'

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
  const lockedPartIds: string[] = []
  for (const partId of partIds) {
    if (
      partLockedBlock(document, partId, viewState) !== null &&
      !lockedPartIds.includes(partId)
    ) {
      lockedPartIds.push(partId)
    }
  }

  if (lockedPartIds.length > 0) {
    return {
      ok: false,
      block: {
        kind: 'part-locked',
        partIds: lockedPartIds,
        message:
          lockedPartIds.length === 1
            ? `part "${lockedPartIds[0]}" is locked`
            : `${lockedPartIds.length} parts are locked`,
      },
    }
  }

  return {
    ok: true,
    value: partIds.reduce(
      (next, partId) => deleteNode(next, partId),
      document,
    ),
  }
}
