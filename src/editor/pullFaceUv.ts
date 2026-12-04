/**
 * Face pull plus side-face paint allocation as one document edit.
 *
 * `pullFace` leaves each new side quad untextured so its identity is stable and
 * easy to inspect. The editor wants the new sides paintable immediately, so
 * this wrapper allocates their paint regions in the same snapshot. A single
 * session preview or commit therefore changes the cap, the sides, the texture
 * pages and the UVs together, and one Undo restores all of them.
 *
 * Allocation is best-effort: if the paint allocator rejects a new side face,
 * the pulled geometry is still returned as a valid document and the caller can
 * tell the user that the new sides have no paint region.
 */

import { allocateUv } from '../paint/allocateUv'
import type { ProjectDocument } from './document'
import { pullFace, type PullFaceResult } from './pullFace'
import type { DocumentEdit } from './session'

export interface PullFaceWithUvResult extends PullFaceResult {
  /** True when every new side face received a paint region. */
  uvAllocated: boolean
  /** Allocator error message when `uvAllocated` is false. */
  uvWarning: string | null
}

/**
 * Pull a face and map every new side quad into the part's paint pages.
 * The cap keeps its existing id, winding and mapping.
 */
export function pullFaceWithUvs(
  document: ProjectDocument,
  partId: string,
  faceId: string,
  distance: number,
): PullFaceWithUvResult {
  const pulled = pullFace(document, partId, faceId, distance)

  try {
    const allocated = allocateUv(pulled.document, partId, pulled.sideFaceIds)
    return {
      ...pulled,
      document: allocated.document,
      uvAllocated: true,
      uvWarning: null,
    }
  } catch (error) {
    return {
      ...pulled,
      uvAllocated: false,
      uvWarning:
        error instanceof Error ? error.message : 'side-face UV allocation failed',
    }
  }
}

/** Session-compatible edit for {@link pullFaceWithUvs}. */
export function pullFaceWithUvsEdit(
  partId: string,
  faceId: string,
  distance: number,
): DocumentEdit {
  return (document) =>
    pullFaceWithUvs(document, partId, faceId, distance).document
}
