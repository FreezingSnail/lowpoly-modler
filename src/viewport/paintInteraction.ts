/**
 * Resolve a viewport ray hit into a shared painter sample.
 *
 * `readPartHit` already interpolates the hit's image-space UV from the same
 * face corners used for rendering. This module is the one place that turns
 * that upper-left UV and the document texture size into continuous image
 * pixels for `PaintStroke`, and refuses solid or incomplete faces safely.
 */

import type { Face, ProjectDocument } from '../editor/document'
import type { StrokeSample } from '../paint/stroke'
import type { PartHit } from './meshGeometry'

/** Find a face by stable id across every part. */
export function findDocumentFace(
  document: ProjectDocument,
  faceId: string,
): Face | null {
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
    if (face !== undefined) {
      return face
    }
  }
  return null
}

/**
 * Convert one ray hit into a painter sample, or `null` when the hit cannot be
 * painted. The returned coordinates are upper-left image pixels, not Three.js
 * UVs; `PaintStroke` owns slot clipping and texel rounding.
 */
export function paintSampleFromHit(
  document: ProjectDocument,
  hit: PartHit,
): StrokeSample | null {
  if (hit.uv === null) {
    return null
  }

  const face = findDocumentFace(document, hit.faceId)
  if (
    face === null ||
    face.textureId === null ||
    face.slot === null ||
    face.uvs === null
  ) {
    return null
  }

  const texture = document.textures.find(
    (candidate) => candidate.id === face.textureId,
  )
  if (texture === undefined) {
    return null
  }

  const x = hit.uv.u * texture.width
  const y = hit.uv.v * texture.height
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return null
  }

  return {
    textureId: texture.id,
    slot: face.slot,
    faceId: face.id,
    x,
    y,
  }
}
