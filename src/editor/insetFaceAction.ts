/**
 * App-level Inset Face action shared by the Shape HUD and its tests.
 *
 * The action owns the user-facing rules around the pure paint-preserving inset:
 * it refuses hidden or locked parts, a missing face selection, and an active
 * gesture; it commits the geometry and paint as exactly one `EditorSession`
 * undo step; and it reports a useful status instead of throwing for rejected
 * input or a full atlas. Rejections never advance the revision or history.
 */

import { editableBlockReason, type PartViewState } from './editability'
import { insetFaceWithPaintEdit } from './insetFacePaint'
import type { EditorSession } from './session'
import { skinEditBlockReason } from './partSkin'

/** Inputs required to run the Inset Face action from the editor. */
export interface InsetFaceActionInput {
  session: EditorSession
  partId: string | null
  faceId: string | null
  viewState: PartViewState
}

/** User-facing outcome of one Inset Face attempt. */
export interface InsetFaceActionResult {
  /** Whether the session recorded one committed edit. */
  applied: boolean
  /** Center face id to keep selected for Pull Face after success. */
  centerFaceId: string | null
  /** Status line explaining success or the exact rejection. */
  status: string
}

/**
 * Inset the selected supported face and keep its center selected for the next
 * Pull Face drag. All validation and allocation happen before the session is
 * touched, so a thrown error leaves the document and undo history unchanged.
 */
export function runInsetFaceAction(
  input: InsetFaceActionInput,
): InsetFaceActionResult {
  const { session, partId, faceId, viewState } = input

  if (session.isEditing) {
    return {
      applied: false,
      centerFaceId: null,
      status: 'Finish the current edit before insetting a face',
    }
  }

  if (partId === null || faceId === null) {
    return {
      applied: false,
      centerFaceId: null,
      status: 'Select a face to inset',
    }
  }

  const blockReason = editableBlockReason(partId, viewState)
  if (blockReason !== null) {
    return { applied: false, centerFaceId: null, status: blockReason }
  }

  const skinReason = skinEditBlockReason(session.document, partId, 'face-inset')
  if (skinReason !== null) {
    return { applied: false, centerFaceId: null, status: skinReason }
  }

  let applied: boolean
  try {
    applied = session.apply(insetFaceWithPaintEdit(partId, faceId))
  } catch (error) {
    return {
      applied: false,
      centerFaceId: null,
      status: `Inset Face failed · ${
        error instanceof Error ? error.message : 'unknown inset error'
      }`,
    }
  }

  if (!applied) {
    return {
      applied: false,
      centerFaceId: null,
      status: 'Face inset unchanged',
    }
  }

  return {
    applied: true,
    centerFaceId: faceId,
    status:
      'Inset face · center selected for Pull Face · Cmd/Ctrl+Z to undo',
  }
}
