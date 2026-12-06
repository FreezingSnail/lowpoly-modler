/**
 * Auto-Join on Pull.
 *
 * A straight Pull Face extension creates one side quad per cap edge. When the
 * user enables Auto-Join on Pull, a new side quad is merged into the existing
 * face on the other side of its base edge if the pair is coplanar, shares the
 * full edge, and their paint can survive the Join Faces resample. The existing
 * neighbouring face keeps its id; the pulled cap is never touched.
 *
 * The caller previews this from the gesture baseline, so a zero-distance pull
 * or Cancel restores the untouched starting snapshot.
 */

import { facesAllowAutomaticPaintMerge } from '../paint/facePaintUniformity'
import type { PartRecord, ProjectDocument } from './document'
import { joinFaces } from './joinFaces'

/** Outcome of trying to absorb the new Pull Face sides. */
export interface AutoJoinPullResult {
  document: ProjectDocument
  /** Side ids that remain as independent faces and still need paint regions. */
  survivingSideFaceIds: string[]
  /** Merged side id to the surviving neighbour id. */
  sideToFace: Map<string, string>
  mergedCount: number
}

function partById(
  document: ProjectDocument,
  partId: string,
): PartRecord | undefined {
  return document.parts.find((candidate) => candidate.id === partId)
}

function containsEdge(
  face: { vertexIds: readonly string[] },
  fromId: string,
  toId: string,
): boolean {
  return face.vertexIds.some((id, index) => {
    const next = face.vertexIds[(index + 1) % face.vertexIds.length]
    return (
      (id === fromId && next === toId) ||
      (id === toId && next === fromId)
    )
  })
}

/**
 * Merge each new side quad into its eligible base-edge neighbour. Faces that
 * already touch the same edge ambiguously are left alone.
 */
export function autoJoinPulledSides(
  document: ProjectDocument,
  partId: string,
  capFaceId: string,
  sideFaceIds: readonly string[],
): AutoJoinPullResult {
  let current = document
  const sideIds = new Set(sideFaceIds)
  const surviving = new Set(sideFaceIds)
  const sideToFace = new Map<string, string>()
  let mergedCount = 0

  for (const sideId of sideFaceIds) {
    if (!surviving.has(sideId)) {
      continue
    }

    const part = partById(current, partId)
    if (part === undefined) {
      break
    }

    const side = part.mesh.faces.find((face) => face.id === sideId)
    if (side === undefined || side.vertexIds.length < 4) {
      continue
    }

    // Pull Face builds each side as [oldA, oldB, capB, capA]. The first two
    // ids are the base edge shared with the pre-existing surrounding face.
    const baseFrom = side.vertexIds[0]
    const baseTo = side.vertexIds[1]
    const candidates = part.mesh.faces.filter(
      (face) =>
        face.id !== sideId &&
        face.id !== capFaceId &&
        !sideIds.has(face.id) &&
        containsEdge(face, baseFrom, baseTo),
    )

    // No neighbour or an ambiguous seam: keep the side as a separate face.
    if (candidates.length !== 1) {
      continue
    }

    const neighbour = candidates[0]
    if (!facesAllowAutomaticPaintMerge(current, [neighbour, side])) {
      continue
    }

    try {
      const joined = joinFaces(current, partId, [neighbour.id, sideId])
      current = joined
      surviving.delete(sideId)
      sideToFace.set(sideId, neighbour.id)
      mergedCount += 1
    } catch {
      // The pair failed the Join Faces outline, paint or topology checks.
    }
  }

  return {
    document: current,
    survivingSideFaceIds: sideFaceIds.filter((id) => surviving.has(id)),
    sideToFace,
    mergedCount,
  }
}
