/**
 * Align selected parts on one world axis to the last-selected part.
 *
 * Each part is measured by its transformed mesh-vertex bounds, so the anchor
 * and the moving parts may be differently sized and may sit below transformed
 * parent groups. Only the world-space bounds centre on the chosen axis moves;
 * the other two world coordinates, rotations, scales and pivots stay put.
 *
 * The world delta is pulled through each part's inverse parent matrix before
 * it is added to the local position, so rotated or non-uniformly scaled
 * parents translate exactly. These helpers are pure and session-compatible.
 */

import type { ProjectDocument, Vec3 } from '../editor/document'
import type { DocumentEdit } from '../editor/session'
import { computeWorldVertexBounds, translateNodesInWorld } from './dropToGround'

/** One world axis that alignment can match. */
export type AlignAxis = 'x' | 'y' | 'z'

/** Every axis in display order. */
export const ALIGN_AXES: readonly AlignAxis[] = ['x', 'y', 'z']

/** Exact enough to treat an already-aligned part as a no-op. */
const ALIGN_EPSILON = 1e-9

/** Deduplicated selection order with unknown part ids dropped. */
export function orderedSelectedPartIds(
  document: ProjectDocument,
  partIds: readonly string[],
): string[] {
  const existing = new Set(document.parts.map((part) => part.id))
  const ordered: string[] = []
  const seen = new Set<string>()

  for (const partId of partIds) {
    if (!existing.has(partId) || seen.has(partId)) {
      continue
    }
    seen.add(partId)
    ordered.push(partId)
  }

  return ordered
}

/**
 * The part that stays put: the last selected part, or null when fewer than two
 * distinct parts are selected.
 */
export function resolveAlignAnchorId(
  document: ProjectDocument,
  partIds: readonly string[],
): string | null {
  const ordered = orderedSelectedPartIds(document, partIds)
  return ordered.length >= 2 ? ordered[ordered.length - 1] : null
}

/**
 * Match every selected part's world-bounds centre on `axis` to the anchor's.
 * The anchor is the last selected part and never moves. Returns the same
 * document when fewer than two parts are selected, the anchor is empty, or
 * every part is already aligned.
 */
export function alignPartsToAnchor(
  document: ProjectDocument,
  partIds: readonly string[],
  axis: AlignAxis,
): ProjectDocument {
  const ordered = orderedSelectedPartIds(document, partIds)
  if (ordered.length < 2) {
    return document
  }

  const anchorId = ordered[ordered.length - 1]
  const anchorBounds = computeWorldVertexBounds(document, [anchorId])
  if (anchorBounds === null) {
    return document
  }

  const target = anchorBounds.center[axis]
  const moves: Array<{ partId: string; delta: Vec3 }> = []

  for (const partId of ordered) {
    if (partId === anchorId) {
      continue
    }

    const bounds = computeWorldVertexBounds(document, [partId])
    if (bounds === null) {
      continue
    }

    const delta = target - bounds.center[axis]
    if (Math.abs(delta) < ALIGN_EPSILON) {
      continue
    }

    moves.push({
      partId,
      delta: {
        x: axis === 'x' ? delta : 0,
        y: axis === 'y' ? delta : 0,
        z: axis === 'z' ? delta : 0,
      },
    })
  }

  if (moves.length === 0) {
    return document
  }

  // Deltas were measured against the original snapshot, so applying them one
  // part at a time cannot drift the later targets.
  return moves.reduce(
    (current, move) =>
      translateNodesInWorld(current, [move.partId], move.delta),
    document,
  )
}

/** Session-compatible edit that becomes one undo step. */
export function alignPartsToAnchorEdit(
  partIds: readonly string[],
  axis: AlignAxis,
): DocumentEdit {
  return (document) => alignPartsToAnchor(document, partIds, axis)
}
