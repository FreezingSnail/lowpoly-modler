/**
 * Pure rules for Shape-mode face selection.
 *
 * A plain click replaces the selection. Shift-click adds or removes one face,
 * but only on the part that already owns the selection: joining is a same-part
 * operation, so a cross-part Shift-click reports a reason instead of quietly
 * mixing ids that Join Faces must reject.
 */

export interface ShapeFaceSelection {
  partId: string | null
  /** Ordered face ids; the last one is the primary face for single-face tools. */
  faceIds: string[]
}

export interface ShapeFacePick {
  partId: string | null
  faceId: string | null
  additive: boolean
}

export type ShapeFaceSelectionResult =
  | { kind: 'replace'; selection: ShapeFaceSelection }
  | { kind: 'toggle'; selection: ShapeFaceSelection }
  | { kind: 'clear'; selection: ShapeFaceSelection }
  | { kind: 'blocked'; selection: ShapeFaceSelection; reason: string }

export const CROSS_PART_SELECTION_REASON =
  'Join Faces works on one part · finish these faces or click that part normally'

/** Apply one viewport pick without mutating the previous selection. */
export function applyShapeFacePick(
  current: ShapeFaceSelection,
  pick: ShapeFacePick,
): ShapeFaceSelectionResult {
  if (pick.partId === null || pick.faceId === null) {
    return { kind: 'clear', selection: { partId: null, faceIds: [] } }
  }

  if (!pick.additive) {
    return {
      kind: 'replace',
      selection: { partId: pick.partId, faceIds: [pick.faceId] },
    }
  }

  if (current.partId === null || current.faceIds.length === 0) {
    return {
      kind: 'toggle',
      selection: { partId: pick.partId, faceIds: [pick.faceId] },
    }
  }

  if (current.partId !== pick.partId) {
    return {
      kind: 'blocked',
      selection: current,
      reason: CROSS_PART_SELECTION_REASON,
    }
  }

  const faceIds = current.faceIds.includes(pick.faceId)
    ? current.faceIds.filter((faceId) => faceId !== pick.faceId)
    : [...current.faceIds, pick.faceId]

  return {
    kind: 'toggle',
    selection: { partId: current.partId, faceIds },
  }
}
