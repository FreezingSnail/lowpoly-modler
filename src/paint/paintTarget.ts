/**
 * Inspect how a face id resolves as a paint target.
 *
 * Fill and shape drawing need a face that already owns a texture mapping.
 * Imported meshes and freshly added primitives can contain solid faces whose
 * `textureId` is `null`, so a paint attempt on them is a silent no-op until the
 * face is made paintable. This helper keeps that classification pure so the
 * UI, tests and agent-facing messages agree on one vocabulary.
 */

import type { PartRecord, ProjectDocument } from '../editor/document'

export type FacePaintTargetKind =
  | 'mapped'
  | 'solid'
  | 'unknown'
  | 'missing-texture'

export interface FacePaintTarget {
  kind: FacePaintTargetKind
  faceId: string
  partId: string | null
  textureId: string | null
}

/** Shared label for the explicit "Make paintable" action. */
export const MAKE_PAINTABLE_LABEL = 'Make paintable'

/**
 * Resolve `faceId` against every part in `document`.
 *
 * - `unknown` means no part owns a face with that id.
 * - `solid` means the face has no texture mapping (`textureId === null`).
 * - `mapped` means the face references a texture that exists in the document.
 * - `missing-texture` means the face references a texture id that is absent.
 */
export function inspectFacePaintTarget(
  document: ProjectDocument,
  faceId: string,
): FacePaintTarget {
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
    if (face === undefined) {
      continue
    }
    if (face.textureId === null) {
      return {
        kind: 'solid',
        faceId,
        partId: part.id,
        textureId: null,
      }
    }
    const textureExists = document.textures.some(
      (texture) => texture.id === face.textureId,
    )
    return {
      kind: textureExists ? 'mapped' : 'missing-texture',
      faceId,
      partId: part.id,
      textureId: face.textureId,
    }
  }

  return {
    kind: 'unknown',
    faceId,
    partId: null,
    textureId: null,
  }
}

/** Human status for a fill or draw attempt that hit a solid face. */
export function solidFacePaintStatus(): string {
  return 'Solid face · no paint texture · choose Make paintable, then retry'
}

/**
 * Selected face ids that belong to `part` and still have no texture mapping.
 * Input order is preserved so callers keep their primary-face behaviour.
 */
export function solidFaceIdsInSelection(
  part: PartRecord | null,
  faceIds: readonly string[],
): string[] {
  if (part === null) {
    return []
  }
  const solid = new Set(
    part.mesh.faces
      .filter((face) => face.textureId === null)
      .map((face) => face.id),
  )
  return faceIds.filter((faceId) => solid.has(faceId))
}
