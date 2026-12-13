import * as THREE from 'three'
import type { ProjectDocument } from '../editor/document'

export interface FrameSelectionPartIdsInput {
  /** Selected group row, if any. */
  groupId: string | null
  /** Parts collected from the selected group row. */
  groupPartIds: readonly string[]
  /** Every part selected in the Parts panel. */
  selectedPartIds: readonly string[]
  /** Last-selected part, used when no wider selection is active. */
  primaryPartId: string | null
}

/**
 * Resolve which parts Frame Selection should fit.
 *
 * A selected group row still frames the whole group. Otherwise every selected
 * part frames together, which keeps Ctrl/Cmd-click multi-selection intact. A
 * lone primary part (legacy selection path) still frames just that part.
 */
export function frameSelectionPartIds(
  input: FrameSelectionPartIdsInput,
): string[] {
  if (input.groupId !== null) {
    return [...input.groupPartIds]
  }
  if (input.selectedPartIds.length > 0) {
    return [...input.selectedPartIds]
  }
  if (input.primaryPartId !== null) {
    return [input.primaryPartId]
  }
  return []
}

/**
 * Whether Frame Scene has anything to fit (4yi.2): at least one
 * non-hidden part with geometry. Mirrors the DocumentScene visible
 * bounds emptiness so the toolbar disabled state agrees with the
 * cached union.
 */
export function hasVisibleGeometry(
  document: Pick<ProjectDocument, 'parts'>,
  hiddenPartIds: ReadonlySet<string>,
): boolean {
  return document.parts.some(
    (part) =>
      !hiddenPartIds.has(part.id) && part.mesh.vertices.length > 0,
  )
}

/**
 * Union the world bounds of every requested part. Missing parts (hidden or
 * removed from the rendered document scene) are skipped. Returns null when no
 * part produced bounds.
 */
export function combinePartBounds(
  partIds: readonly string[],
  boundsForPart: (partId: string) => THREE.Box3 | null,
): THREE.Box3 | null {
  const combined = new THREE.Box3()
  let found = false

  for (const partId of partIds) {
    const bounds = boundsForPart(partId)
    if (bounds === null || bounds.isEmpty()) {
      continue
    }
    combined.union(bounds)
    found = true
  }

  return found ? combined : null
}
