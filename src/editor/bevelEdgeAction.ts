/**
 * App-level Bevel Edge action shared by the Shape dock preview and its tests.
 *
 * The dock opens a preview against a committed snapshot, captures the
 * session revision with the target edge, and only Apply commits. This action
 * owns the user-facing rules around that commit: it refuses an active
 * gesture, a stale preview revision, an edge that is not exactly two
 * selected points, and a part blocked by the shared lock policy
 * (`partLockedBlock` from `editPolicy`), then commits through the editor
 * session as exactly one undo step. Rejections never advance the revision or
 * history, and the geometry, affine, and allocation checks inside
 * `bevelEdge` re-run against the current document at commit time, so an
 * allocation failure leaves the committed state intact.
 */

import type { PartViewState } from './editability'
import { isPartHidden } from './editability'
import { bevelEdgeEdit, type BevelSegments } from './bevelEdge'
import { partLockedBlock } from './editPolicy'
import type { EditorSession } from './session'
import { skinEditBlockReason } from './partSkin'

export interface BevelEdgeActionInput {
  session: EditorSession
  partId: string | null
  /** Selected point ids; exactly two points on one edge are required. */
  vertexIds: readonly string[]
  /** Positive local setback width in part-local units. */
  width: number
  /** Strip segment count: 1, 2, or 3. */
  segments: BevelSegments
  viewState: PartViewState
  /**
   * Session revision captured when the preview opened. When supplied and no
   * longer current, the preview is stale and Apply cancels instead of
   * beveling a changed document.
   */
  expectedRevision?: number
}

export interface BevelEdgeActionResult {
  applied: boolean
  /** New strip faces allocated by the bevel, to select after success. */
  stripFaceIds: string[]
  status: string
}

export function runBevelEdgeAction(
  input: BevelEdgeActionInput,
): BevelEdgeActionResult {
  const { session, partId, vertexIds, width, segments, viewState, expectedRevision } =
    input

  if (session.isEditing) {
    return {
      applied: false,
      stripFaceIds: [],
      status: 'Finish the current edit before beveling an edge',
    }
  }

  if (partId === null) {
    return {
      applied: false,
      stripFaceIds: [],
      status: 'Select a part to bevel an edge',
    }
  }

  if (
    vertexIds.length !== 2 ||
    vertexIds[0] === vertexIds[1] ||
    vertexIds[0].trim() === '' ||
    vertexIds[1].trim() === ''
  ) {
    return {
      applied: false,
      stripFaceIds: [],
      status: 'Select two points on one edge',
    }
  }

  if (expectedRevision !== undefined && expectedRevision !== session.revision) {
    return {
      applied: false,
      stripFaceIds: [],
      status: 'Bevel preview cancelled · the project changed · reselect the edge to bevel again',
    }
  }

  const block = partLockedBlock(session.document, partId, viewState)
  if (block !== null) {
    return {
      applied: false,
      stripFaceIds: [],
      status: 'Locked part · unlock it to bevel an edge',
    }
  }
  if (isPartHidden(partId, viewState)) {
    return {
      applied: false,
      stripFaceIds: [],
      status: 'Hidden part · show it to edit',
    }
  }

  const skinReason = skinEditBlockReason(session.document, partId, 'bevel-edge')
  if (skinReason !== null) {
    return { applied: false, stripFaceIds: [], status: skinReason }
  }

  // Claim-check the exact new strip ids the pure edit will allocate so the
  // dock can select the bevelled strip without re-deriving ids.
  let stripFaceIds: string[] = []
  try {
    const before = new Set(
      session.document.parts.flatMap((part) => part.mesh.faces.map((face) => face.id)),
    )
    const applied = session.apply(bevelEdgeEdit(partId, vertexIds, width, segments))
    if (!applied) {
      return {
        applied: false,
        stripFaceIds: [],
        status: 'Edge bevel unchanged',
      }
    }
    const part = session.document.parts.find((candidate) => candidate.id === partId)
    stripFaceIds =
      part?.mesh.faces.filter((face) => !before.has(face.id)).map((face) => face.id) ?? []
  } catch (error) {
    return {
      applied: false,
      stripFaceIds: [],
      status: `Bevel Edge failed · ${
        error instanceof Error ? error.message : 'unknown bevel error'
      }`,
    }
  }

  return {
    applied: true,
    stripFaceIds,
    status: 'Edge beveled · strip selected · Cmd/Ctrl+Z to undo',
  }
}
