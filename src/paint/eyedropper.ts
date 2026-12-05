/**
 * Read-only colour sampling shared by the 3D and 2D paint inputs.
 *
 * The eyedropper reads the exact RGBA bytes stored in a texture page. It never
 * copies or edits pixels, so picking a colour leaves the document, geometry,
 * paint buffers and undo history untouched. The 3D viewport resolves the hit
 * face's own page before calling here; the 2D canvas passes the visible page.
 */

import type { ProjectDocument, Rgba, TextureRecord } from '../editor/document'
import {
  containsPixel,
  imagePixelRect,
  toPixelPoint,
} from './pixelCoordinates'

/** Continuous upper-left image coordinate plus the page it belongs to. */
export interface EyedropSample {
  textureId: string
  x: number
  y: number
}

/** Sample one raw RGBA texel, or `null` outside the image. */
export function sampleTextureColor(
  texture: TextureRecord,
  x: number,
  y: number,
): Rgba | null {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return null
  }

  const point = toPixelPoint(x, y)
  if (
    !containsPixel(
      imagePixelRect(texture.width, texture.height),
      point,
    )
  ) {
    return null
  }

  const offset = (point.y * texture.width + point.x) * 4
  return [
    texture.pixels[offset],
    texture.pixels[offset + 1],
    texture.pixels[offset + 2],
    texture.pixels[offset + 3],
  ]
}

/** Sample the named texture page, or `null` when it does not exist. */
export function sampleDocumentColor(
  document: ProjectDocument,
  sample: EyedropSample,
): Rgba | null {
  const texture = document.textures.find(
    (candidate) => candidate.id === sample.textureId,
  )
  if (texture === undefined) {
    return null
  }
  return sampleTextureColor(texture, sample.x, sample.y)
}

/**
 * Convert a sampled colour to the `#rrggbb` value used by the paint control.
 * Alpha is intentionally ignored: the control stores RGB, while picking a
 * fully transparent texel is rejected by the caller.
 */
export function sampledColorToHex(color: Rgba): string {
  const channel = (value: number): string =>
    Math.round(value).toString(16).padStart(2, '0')
  return `#${channel(color[0])}${channel(color[1])}${channel(color[2])}`
}
