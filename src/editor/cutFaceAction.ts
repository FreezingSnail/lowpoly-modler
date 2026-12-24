/**
 * App-level Cut Face action shared by the Shape dock preview and its tests.
 *
 * The dock opens a preview against a committed snapshot, captures the
 * session revision with the target, and only Apply commits. This action
 * owns the user-facing rules around that commit: it refuses an active
 * gesture, a stale preview revision, and a part blocked by the shared lock
 * policy (`partLockedBlock` from `editPolicy`), then commits through the
 * editor session as exactly one undo step. Rejections never advance the
 * revision or history, and the geometry/affine checks inside `cutFace`
 * re-run against the current document at commit time.
 */

import type { PartViewState } from './editability'
import { isPartHidden } from './editability'
import { cutFaceEdit, type CutFaceDirection } from './cutFace'
import { partLockedBlock } from './editPolicy'
import type { EditorSession } from './session'
import { skinEditBlockReason } from './partSkin'

export interface CutFaceActionInput {
  session: EditorSession
  partId: string | null
  faceId: string | null
  direction: CutFaceDirection
  /** Fraction along each cut edge, in the supported 5%-95% control range. */
  fraction: number
  viewState: PartViewState
  /**
   * Session revision captured when the preview opened. When supplied and no
   * longer current, the preview is stale and Apply cancels instead of
   * cutting a changed document.
   */
  expectedRevision?: number
}

export interface CutFaceActionResult {
  applied: boolean
  /** Retained source face to select after success (original first-corner child). */
  retainedFaceId: string | null
  /** New child face allocated by the cut, when applied. */
  newFaceId: string | null
  status: string
}

export function runCutFaceAction(
  input: CutFaceActionInput,
): CutFaceActionResult {
  const { session, partId, faceId, direction, fraction, viewState, expectedRevision } =
    input

  if (session.isEditing) {
    return {
      applied: false,
      retainedFaceId: null,
      newFaceId: null,
      status: 'Finish the current edit before cutting a face',
    }
  }

  if (partId === null || faceId === null) {
    return {
      applied: false,
      retainedFaceId: null,
      newFaceId: null,
      status: 'Select a face to cut',
    }
  }

  if (expectedRevision !== undefined && expectedRevision !== session.revision) {
    return {
      applied: false,
      retainedFaceId: null,
      newFaceId: null,
      status: 'Cut preview cancelled · the project changed · reselect the face to cut again',
    }
  }

  const block = partLockedBlock(session.document, partId, viewState)
  if (block !== null) {
    return {
      applied: false,
      retainedFaceId: null,
      newFaceId: null,
      status: 'Locked part · unlock it to cut a face',
    }
  }
  if (isPartHidden(partId, viewState)) {
    return {
      applied: false,
      retainedFaceId: null,
      newFaceId: null,
      status: 'Hidden part · show it to edit',
    }
  }

  const skinReason = skinEditBlockReason(session.document, partId, 'cut-face')
  if (skinReason !== null) {
    return { applied: false, retainedFaceId: null, newFaceId: null, status: skinReason }
  }

  // Claim-check the exact new face id the pure edit will allocate so the
  // dock can highlight/select the retained child without re-deriving ids.
  let newFaceId: string | null = null
  try {
    const before = new Set(session.document.parts.flatMap((part) => part.mesh.faces.map((face) => face.id)))
    const applied = session.apply(cutFaceEdit(partId, faceId, direction, fraction))
    if (!applied) {
      return {
        applied: false,
        retainedFaceId: null,
        newFaceId: null,
        status: 'Face cut unchanged',
      }
    }
    const part = session.document.parts.find((candidate) => candidate.id === partId)
    newFaceId =
      part?.mesh.faces.find((face) => !before.has(face.id))?.id ?? null
  } catch (error) {
    return {
      applied: false,
      retainedFaceId: null,
      newFaceId: null,
      status: `Cut Face failed · ${
        error instanceof Error ? error.message : 'unknown cut error'
      }`,
    }
  }

  return {
    applied: true,
    retainedFaceId: faceId,
    newFaceId,
    status: 'Face cut · retained half selected · Cmd/Ctrl+Z to undo',
  }
}
