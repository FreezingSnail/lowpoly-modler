/**
 * Geometry and lookup helpers for the shared 2D texture canvas.
 *
 * The canvas draws the same RGBA records the 3D viewport samples. Pointer
 * positions are converted from displayed CSS pixels back to continuous image
 * pixels, and an image pixel is resolved to the mapped face slot that owns it.
 * Both paint surfaces therefore hand the same `StrokeSample` shape to the
 * shared stroke transaction.
 */

import {
  isImportedTexture,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import {
  containsPixel,
  slotPixelRect,
  toPixelPoint,
  type PixelPoint,
  type PixelRect,
} from '../paint/pixelCoordinates'
import { pointInPolygon } from '../paint/fillFace'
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

/**
 * Multiplier that fits an imported source image into the canvas viewport.
 * Large images shrink below 1; small images keep their source resolution so
 * nearest-neighbour pixels stay one screen pixel at the default zoom.
 */
export function fitTextureScale(
  imageWidth: number,
  imageHeight: number,
  bounds: { width: number; height: number },
): number {
  if (
    !Number.isFinite(imageWidth) ||
    !Number.isFinite(imageHeight) ||
    imageWidth <= 0 ||
    imageHeight <= 0 ||
    !Number.isFinite(bounds.width) ||
    !Number.isFinite(bounds.height) ||
    bounds.width <= 0 ||
    bounds.height <= 0
  ) {
    return 1
  }

  const scale = Math.min(bounds.width / imageWidth, bounds.height / imageHeight)
  return Number.isFinite(scale) && scale > 0 ? Math.min(1, scale) : 1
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
 * canvas keeps the same image when the selection moves between parts. Every
 * imported source image in the project follows in document order, so an image
 * stays discoverable by name even when the selected part has no face on it.
 * Legacy per-part pages follow in first-reference order. Falls back to pages
 * owned by the part when it has no mapped faces yet.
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

  for (const texture of document.textures) {
    if (isImportedTexture(texture)) {
      append(texture)
    }
  }

  let referencedLegacyCount = 0
  for (const face of part.mesh.faces) {
    if (face.textureId === null) {
      continue
    }
    const texture = document.textures.find(
      (candidate) => candidate.id === face.textureId,
    )
    if (texture === undefined) {
      continue
    }
    if (!isImportedTexture(texture) && !seen.has(texture.id)) {
      referencedLegacyCount += 1
    }
    append(texture)
  }

  if (referencedLegacyCount === 0) {
    for (const texture of document.textures) {
      if (texture.ownerPartId === partId) {
        append(texture)
      }
    }
  }

  return records
}

/**
 * Display label for one paint page. Imported images use their source name and
 * fall back to a generated `Image N` name; slot pages keep their 1-based page
 * number.
 */
export function texturePageLabel(
  texture: TextureRecord,
  index: number,
): string {
  if (isImportedTexture(texture)) {
    const name = texture.source?.name.trim()
    if (name !== undefined && name.length > 0) {
      return name
    }
    return `Image ${index + 1}`
  }
  return String(index + 1)
}

/**
 * Labels for a page list in order. Repeated imported source names get a stable
 * numeric suffix so every picker entry stays distinguishable.
 */
export function texturePageLabels(
  pages: readonly TextureRecord[],
): string[] {
  const used = new Map<string, number>()
  return pages.map((texture, index) => {
    const base = texturePageLabel(texture, index)
    const count = (used.get(base) ?? 0) + 1
    used.set(base, count)
    return count === 1 ? base : `${base} (${count})`
  })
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

/** Whether a face's on-image region contains a continuous image point. */
function faceContainsImagePoint(
  face: MappedFace,
  texture: TextureRecord,
  x: number,
  y: number,
): boolean {
  if (isImportedTexture(texture)) {
    return pointInPolygon(
      { x, y },
      faceUvPolygonPixels(face, texture.width, texture.height),
    )
  }
  return containsPixel(
    slotPixelRect(face.slot, texture.width, texture.height),
    toPixelPoint(x, y),
  )
}

/**
 * Find the mapped face on `partId` whose image region contains a point. Atlas
 * and legacy faces use their 32 x 32 slot; imported faces use their per-corner
 * UV loop so painting is independent of any fixed slot.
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
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (part === undefined || texture === undefined) {
    return null
  }

  for (const face of part.mesh.faces) {
    if (face.textureId !== textureId || face.slot === null) {
      continue
    }
    if (faceContainsImagePoint(face, texture, x, y)) {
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

  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    return null
  }

  for (const part of document.parts) {
    if (hiddenPartIds.has(part.id)) {
      continue
    }
    for (const face of part.mesh.faces) {
      if (face.textureId !== textureId || face.slot === null) {
        continue
      }
      if (faceContainsImagePoint(face, texture, x, y)) {
        return { partId: part.id, face }
      }
    }
  }

  return null
}

function segmentsIntersect(
  a: PixelPoint,
  b: PixelPoint,
  c: PixelPoint,
  d: PixelPoint,
): boolean {
  const cross = (p: PixelPoint, q: PixelPoint, r: PixelPoint): number =>
    (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x)

  const d1 = cross(a, b, c)
  const d2 = cross(a, b, d)
  const d3 = cross(c, d, a)
  const d4 = cross(c, d, b)
  return (
    ((d1 >= 0 && d2 <= 0) || (d1 <= 0 && d2 >= 0)) &&
    ((d3 >= 0 && d4 <= 0) || (d3 <= 0 && d4 >= 0))
  )
}

/** Whether two UV loops cover at least one shared point in the image. */
export function uvPolygonsOverlap(
  left: readonly PixelPoint[],
  right: readonly PixelPoint[],
): boolean {
  if (left.length < 3 || right.length < 3) {
    return false
  }

  for (const point of left) {
    if (pointInPolygon(point, right)) {
      return true
    }
  }
  for (const point of right) {
    if (pointInPolygon(point, left)) {
      return true
    }
  }

  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]
    const b = left[(index + 1) % left.length]
    for (let other = 0; other < right.length; other += 1) {
      const c = right[other]
      const d = right[(other + 1) % right.length]
      if (segmentsIntersect(a, b, c, d)) {
        return true
      }
    }
  }

  return false
}

/**
 * Whether another face on the same image covers pixels that the requested face
 * also covers. Overlapping UV regions are intentional in imported models, but
 * the surfaces then share every painted texel.
 */
export function faceSharesUvPixels(
  document: ProjectDocument,
  textureId: string,
  faceId: string,
): boolean {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined || !isImportedTexture(texture)) {
    return false
  }

  let selected: PixelPoint[] | null = null
  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      if (face.id !== faceId || face.textureId !== textureId || face.slot === null) {
        continue
      }
      selected = faceUvPolygonPixels(face, texture.width, texture.height)
    }
  }
  if (selected === null) {
    return false
  }

  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      if (
        face.id === faceId ||
        face.textureId !== textureId ||
        face.slot === null
      ) {
        continue
      }
      const polygon = faceUvPolygonPixels(face, texture.width, texture.height)
      if (uvPolygonsOverlap(selected, polygon)) {
        return true
      }
    }
  }

  return false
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

/** Pixel rectangle of the face's allocated slot on its actual page. */
export function faceSlotOutline(
  face: MappedFace,
  texture: Pick<TextureRecord, 'width' | 'height'>,
): PixelRect {
  return slotPixelRect(face.slot, texture.width, texture.height)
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
