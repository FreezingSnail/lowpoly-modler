/**
 * Geometry and lookup helpers for the shared 2D texture canvas.
 *
 * The canvas draws the same RGBA records the 3D viewport samples. Pointer
 * positions are converted from displayed CSS pixels back to continuous image
 * pixels, and an image pixel is resolved to the mapped face slot that owns it.
 * Both paint surfaces therefore hand the same `StrokeSample` shape to the
 * shared stroke transaction.
 */

import type {
  MappedFace,
  PartRecord,
  ProjectDocument,
  TextureRecord,
} from '../editor/document'
import {
  containsPixel,
  slotPixelRect,
  toPixelPoint,
  type PixelPoint,
  type PixelRect,
} from '../paint/pixelCoordinates'

/** Rectangle of a rendered element in CSS pixels. */
export interface DisplayRect {
  left: number
  top: number
  width: number
  height: number
}

/** Smallest and largest integer zoom levels for the pixel canvas. */
export const TEXTURE_ZOOM_MIN = 1
export const TEXTURE_ZOOM_MAX = 16

/** Clamp a zoom request to the supported integer range. */
export function clampTextureZoom(value: number): number {
  if (!Number.isFinite(value)) {
    return TEXTURE_ZOOM_MIN
  }
  return Math.min(
    TEXTURE_ZOOM_MAX,
    Math.max(TEXTURE_ZOOM_MIN, Math.round(value)),
  )
}

/**
 * Convert a pointer position in CSS pixels to continuous upper-left image
 * coordinates. Returns `null` outside the image or for a collapsed element.
 */
export function displayPointToImagePoint(
  clientX: number,
  clientY: number,
  rect: DisplayRect,
  imageWidth: number,
  imageHeight: number,
): PixelPoint | null {
  if (
    rect.width <= 0 ||
    rect.height <= 0 ||
    !Number.isFinite(imageWidth) ||
    !Number.isFinite(imageHeight) ||
    imageWidth <= 0 ||
    imageHeight <= 0
  ) {
    return null
  }

  const x = ((clientX - rect.left) / rect.width) * imageWidth
  const y = ((clientY - rect.top) / rect.height) * imageHeight
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return null
  }
  if (x < 0 || y < 0 || x >= imageWidth || y >= imageHeight) {
    return null
  }

  return { x, y }
}

/** Convert an image pixel coordinate back to a CSS-pixel position. */
export function imagePointToDisplayPoint(
  x: number,
  y: number,
  rect: DisplayRect,
  imageWidth: number,
  imageHeight: number,
): { x: number; y: number } {
  return {
    x: rect.left + (x / imageWidth) * rect.width,
    y: rect.top + (y / imageHeight) * rect.height,
  }
}

/**
 * Texture pages referenced by a part's mapped faces, in first-reference order.
 * Falls back to pages owned by the part when it has no mapped faces yet.
 */
export function texturePagesForPart(
  document: ProjectDocument,
  partId: string,
): TextureRecord[] {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    return []
  }

  const ids: string[] = []
  const seen = new Set<string>()
  for (const face of part.mesh.faces) {
    if (face.textureId === null || seen.has(face.textureId)) {
      continue
    }
    seen.add(face.textureId)
    ids.push(face.textureId)
  }

  const records: TextureRecord[] = []
  const append = (textureId: string): void => {
    const texture = document.textures.find(
      (candidate) => candidate.id === textureId,
    )
    if (texture !== undefined) {
      records.push(texture)
    }
  }

  for (const textureId of ids) {
    append(textureId)
  }

  if (records.length === 0) {
    for (const texture of document.textures) {
      if (texture.ownerPartId === partId) {
        records.push(texture)
      }
    }
  }

  return records
}

/**
 * Find the mapped face on `partId` whose slot contains an image pixel. The
 * canvas uses this to choose the paint target; the shared painter still clips
 * every brush footprint to the same slot.
 */
export function resolveFaceAtImagePixel(
  document: ProjectDocument,
  partId: string,
  textureId: string,
  x: number,
  y: number,
): MappedFace | null {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return null
  }

  const part: PartRecord | undefined = document.parts.find(
    (candidate) => candidate.id === partId,
  )
  if (part === undefined) {
    return null
  }

  const point = toPixelPoint(x, y)
  for (const face of part.mesh.faces) {
    if (face.textureId !== textureId || face.slot === null) {
      continue
    }
    if (containsPixel(slotPixelRect(face.slot), point)) {
      return face
    }
  }

  return null
}

/** Pixel rectangle of the face's allocated slot. */
export function faceSlotOutline(face: MappedFace): PixelRect {
  return slotPixelRect(face.slot)
}

/** UV loop in image pixels, suitable for an SVG polygon overlay. */
export function faceUvPolygonPixels(
  face: MappedFace,
  imageWidth: number,
  imageHeight: number,
): PixelPoint[] {
  return face.uvs.map((uv) => ({
    x: uv.u * imageWidth,
    y: uv.v * imageHeight,
  }))
}
