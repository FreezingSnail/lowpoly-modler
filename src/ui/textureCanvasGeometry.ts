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
import { projectAtlasPages } from '../paint/allocateUv'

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
 * Texture pages to show for a part. The shared atlas pages come first so the
 * canvas keeps the same image when the selection moves between parts; legacy
 * per-part pages follow in first-reference order. Falls back to pages owned by
 * the part when it has no legacy mapped faces yet.
 */
export function texturePagesForPart(
  document: ProjectDocument,
  partId: string,
): TextureRecord[] {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    return []
  }

  const atlasPages = projectAtlasPages(document)
  const seen = new Set(atlasPages.map((page) => page.id))
  const records: TextureRecord[] = [...atlasPages]

  const append = (texture: TextureRecord | undefined): void => {
    if (texture === undefined || seen.has(texture.id)) {
      return
    }
    seen.add(texture.id)
    records.push(texture)
  }

  for (const face of part.mesh.faces) {
    if (face.textureId === null) {
      continue
    }
    append(
      document.textures.find((texture) => texture.id === face.textureId),
    )
  }

  const legacyPageCount = records.length - atlasPages.length
  if (legacyPageCount === 0) {
    for (const texture of document.textures) {
      if (texture.ownerPartId === partId) {
        append(texture)
      }
    }
  }

  return records
}

/** A mapped face together with the part that owns it. */
export interface MappedFaceRef {
  partId: string
  face: MappedFace
}

/**
 * Every mapped face that references one image, across all parts. The shared
 * atlas uses this to show all boundaries on the active page, not just the
 * selected part's faces. Hidden session parts are omitted so their UV guides
 * leave the 2D canvas with the viewport.
 */
export function mappedFacesOnTexture(
  document: ProjectDocument,
  textureId: string,
  hiddenPartIds: ReadonlySet<string> = new Set<string>(),
): MappedFaceRef[] {
  const mapped: MappedFaceRef[] = []

  for (const part of document.parts) {
    if (hiddenPartIds.has(part.id)) {
      continue
    }
    for (const face of part.mesh.faces) {
      if (
        face.textureId !== textureId ||
        face.slot === null ||
        face.uvs === null
      ) {
        continue
      }
      mapped.push({ partId: part.id, face })
    }
  }

  return mapped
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

/**
 * Resolve an image pixel to any mapped face on the image, across parts. This
 * drives inspection, so the 2D canvas can link a shared-atlas region back to
 * the part that owns it without targeting paint. Hidden session parts are
 * skipped so they cannot be inspected or hovered through the shared page.
 */
export function resolveMappedFaceAtImagePixel(
  document: ProjectDocument,
  textureId: string,
  x: number,
  y: number,
  hiddenPartIds: ReadonlySet<string> = new Set<string>(),
): MappedFaceRef | null {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return null
  }

  const point = toPixelPoint(x, y)
  for (const part of document.parts) {
    if (hiddenPartIds.has(part.id)) {
      continue
    }
    for (const face of part.mesh.faces) {
      if (face.textureId !== textureId || face.slot === null) {
        continue
      }
      if (containsPixel(slotPixelRect(face.slot), point)) {
        return { partId: part.id, face }
      }
    }
  }

  return null
}

/** Visual weight of one mapped-face guide. */
export type FaceGuideEmphasis = 'mapped' | 'hovered' | 'selected'

/** Selected outweighs hovered, which outweighs the default mapped outline. */
export function faceGuideEmphasis(
  faceId: string,
  selectedFaceId: string | null,
  hoveredFaceId: string | null,
): FaceGuideEmphasis {
  if (faceId === selectedFaceId) {
    return 'selected'
  }
  if (faceId === hoveredFaceId) {
    return 'hovered'
  }
  return 'mapped'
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
