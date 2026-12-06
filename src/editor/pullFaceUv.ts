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
import { autoJoinPulledSides } from './autoJoinPull'
import type { ProjectDocument } from './document'
import { pullFace, type PullFaceResult } from './pullFace'
import type { DocumentEdit } from './session'

/** Summary of an optional Auto-Join on Pull pass. */
export interface PullFaceAutoJoinInfo {
  /** Number of new side quads absorbed by an existing coplanar neighbour. */
  mergedCount: number
  /** New side ids that stayed separate and received their own paint region. */
  survivingSideFaceIds: string[]
  /** Merged side id to the surviving neighbour id. */
  sideToFace: ReadonlyMap<string, string>
}

export interface PullFaceWithUvResult extends PullFaceResult {
  /** True when every new side face received a paint region. */
  uvAllocated: boolean
  /** Allocator error message when `uvAllocated` is false. */
  uvWarning: string | null
  /** Present when the pull was run with Auto-Join on Pull. */
  autoJoin?: PullFaceAutoJoinInfo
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

/**
 * Pull a face and, when requested, absorb new side quads into coplanar
 * neighbouring faces before allocating paint for the sides that survive.
 *
 * Merged sides are baked by Join Faces into the neighbour's new paint region;
 * only surviving side faces receive separate allocations. The cap keeps its
 * id, UVs and mapping in every case.
 */
export function pullFaceWithUvsAndAutoJoin(
  document: ProjectDocument,
  partId: string,
  faceId: string,
  distance: number,
  autoJoin: boolean,
): PullFaceWithUvResult {
  const pulled = pullFace(document, partId, faceId, distance)

  if (!autoJoin) {
    return pullFaceWithUvs(document, partId, faceId, distance)
  }

  const joined = autoJoinPulledSides(
    pulled.document,
    partId,
    pulled.capFaceId,
    pulled.sideFaceIds,
  )

  if (joined.survivingSideFaceIds.length === 0) {
    return {
      ...pulled,
      document: joined.document,
      uvAllocated: true,
      uvWarning: null,
      autoJoin: {
        mergedCount: joined.mergedCount,
        survivingSideFaceIds: [],
        sideToFace: joined.sideToFace,
      },
    }
  }

  try {
    const allocated = allocateUv(
      joined.document,
      partId,
      joined.survivingSideFaceIds,
    )
    return {
      ...pulled,
      document: allocated.document,
      uvAllocated: true,
      uvWarning: null,
      autoJoin: {
        mergedCount: joined.mergedCount,
        survivingSideFaceIds: joined.survivingSideFaceIds,
        sideToFace: joined.sideToFace,
      },
    }
  } catch (error) {
    return {
      ...pulled,
      document: joined.document,
      uvAllocated: false,
      uvWarning:
        error instanceof Error
          ? error.message
          : 'side-face UV allocation failed',
      autoJoin: {
        mergedCount: joined.mergedCount,
        survivingSideFaceIds: joined.survivingSideFaceIds,
        sideToFace: joined.sideToFace,
      },
    }
  }
}
