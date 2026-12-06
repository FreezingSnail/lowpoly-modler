/**
 * Paint-detail guard for automatic face merges.
 *
 * Join Faces bakes the source faces into one fresh 32 x 32 atlas slot. That is
 * exact for flat colour and for a source slot that is already one uniform
 * colour, but it resamples detailed pixels. Automatic merges (Simplify Model
 * and Auto-Join on Pull) use this helper to keep detailed painted regions as
 * separate faces instead of silently losing texel detail.
 */

import type { Face, ProjectDocument } from '../editor/document'
import { PAINT_SLOT_SIZE, paintSlotLocation } from './allocateUv'

/**
 * Whether a face's paint can survive the Join Faces resample unchanged.
 *
 * Solid faces are flat colour by definition. Mapped faces are safe only when
 * they use a fixed-slot page and every texel in the assigned slot rectangle is
 * the same RGBA value. Imported images use arbitrary UV regions, so they are
 * treated as detailed.
 */
export function facePaintIsUniform(
  document: ProjectDocument,
  face: Face,
): boolean {
  if (face.textureId === null) {
    return true
  }

  const texture = document.textures.find(
    (candidate) => candidate.id === face.textureId,
  )
  if (texture === undefined || texture.kind === 'imported') {
    return false
  }

  let location
  try {
    location = paintSlotLocation(face.slot, texture.width, texture.height)
  } catch {
    return false
  }

  const right = location.x + PAINT_SLOT_SIZE
  const bottom = location.y + PAINT_SLOT_SIZE
  if (right > texture.width || bottom > texture.height) {
    return false
  }

  const firstOffset = (location.y * texture.width + location.x) * 4
  const first = texture.pixels.subarray(firstOffset, firstOffset + 4)
  for (let y = location.y; y < bottom; y += 1) {
    for (let x = location.x; x < right; x += 1) {
      const offset = (y * texture.width + x) * 4
      if (
        texture.pixels[offset] !== first[0] ||
        texture.pixels[offset + 1] !== first[1] ||
        texture.pixels[offset + 2] !== first[2] ||
        texture.pixels[offset + 3] !== first[3]
      ) {
        return false
      }
    }
  }

  return true
}

/** Whether every source face can be resampled without losing paint detail. */
export function facesAllowAutomaticPaintMerge(
  document: ProjectDocument,
  faces: readonly Face[],
): boolean {
  return faces.every((face) => facePaintIsUniform(document, face))
}
