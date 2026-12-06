/**
 * Explicit "Make paintable" action for selected solid faces.
 *
 * Imported meshes can contain both textured and untextured primitives. Solid
 * faces stay editable geometry, but they have no image mapping. This action
 * sends only those solid faces through the regular project-atlas allocator;
 * faces that already reference an imported image keep their source UVs and
 * pixels untouched. Atlas-specific failures come back as an actionable result
 * instead of a thrown error or a partial document edit.
 */

import type { ProjectDocument } from '../editor/document'
import {
  allocateUv,
  type PaintRegionAllocation,
} from './allocateUv'

export interface MakeFacesPaintableResult {
  document: ProjectDocument
  ok: boolean
  allocations: PaintRegionAllocation[]
  /** User-facing outcome for the status line. */
  message: string
}

/**
 * Allocate paint regions for the selected solid faces on `partId`. The returned
 * document is the input document unchanged whenever `ok` is false, so callers
 * can surface `message` without adding an undo step or touching pixels.
 */
export function makeFacesPaintable(
  document: ProjectDocument,
  partId: string | null,
  faceIds: readonly string[],
): MakeFacesPaintableResult {
  if (partId === null) {
    return {
      document,
      ok: false,
      allocations: [],
      message: 'Select a part and one or more solid faces first.',
    }
  }

  if (faceIds.length === 0) {
    return {
      document,
      ok: false,
      allocations: [],
      message: 'Select one or more solid faces to make paintable.',
    }
  }

  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    return {
      document,
      ok: false,
      allocations: [],
      message: 'The selected part is no longer available.',
    }
  }

  const requested = new Set(faceIds)
  const solidFaceIds = part.mesh.faces
    .filter((face) => requested.has(face.id) && face.textureId === null)
    .map((face) => face.id)

  if (solidFaceIds.length === 0) {
    return {
      document,
      ok: false,
      allocations: [],
      message:
        'Selected faces already use a texture. Make paintable applies to solid faces only.',
    }
  }

  try {
    const allocated = allocateUv(document, part.id, solidFaceIds)
    const skipped = faceIds.length - solidFaceIds.length
    return {
      document: allocated.document,
      ok: true,
      allocations: allocated.allocations,
      message:
        skipped > 0
          ? `Made ${solidFaceIds.length} solid face${solidFaceIds.length === 1 ? '' : 's'} paintable · ${skipped} already textured face${skipped === 1 ? '' : 's'} left unchanged.`
          : `Made ${solidFaceIds.length} face${solidFaceIds.length === 1 ? '' : 's'} paintable on the project atlas.`,
    }
  } catch (error) {
    return {
      document,
      ok: false,
      allocations: [],
      message:
        error instanceof Error
          ? error.message
          : 'Could not allocate a paint region for the selected faces.',
    }
  }
}
