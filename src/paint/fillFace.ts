/**
 * Pure polygon coverage and one-face paint edits shared by the Fill Face tool
 * and the agent edit DSL.
 *
 * The face's UV loop is converted to upper-left image pixel coordinates. A
 * texel is painted only when its centre lies inside that loop (boundary
 * centres included) and inside the face's valid paint window:
 *
 * - Shared-atlas faces are clipped to their allocated 32 x 32 slot, so slot
 *   padding and neighbouring faces keep their exact bytes.
 * - Legacy per-part pages keep their existing mapping and are clipped to the
 *   valid page window instead of an atlas slot.
 *
 * The module returns the original buffer when nothing changes, which lets the
 * editor session skip same-colour and empty fills without an undo step.
 */

import {
  isImportedTexture,
  type MappedFace,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
} from '../editor/document'
import { isFacePaintable, type PartViewState } from '../editor/editability'
import type { EditorSession } from '../editor/session'
import { isProjectAtlasTexture } from './allocateUv'
import {
  imagePixelRect,
  intersectPixelRects,
  slotPixelRect,
  type PixelPoint,
  type PixelRect,
} from './pixelCoordinates'

/** Result of painting one mapped face's covered texels. */
export interface PaintFacePixelsResult {
  /** Replacement buffer, or the original buffer when no texel changed. */
  pixels: Uint8Array
  changed: boolean
}

/** Whether `point` lies on the closed segment `a`-`b`. */
export function pointOnSegment(
  point: PixelPoint,
  a: PixelPoint,
  b: PixelPoint,
  epsilon = 1e-6,
): boolean {
  const cross =
    (point.y - a.y) * (b.x - a.x) - (point.x - a.x) * (b.y - a.y)
  if (Math.abs(cross) > epsilon) {
    return false
  }

  const dot =
    (point.x - a.x) * (b.x - a.x) + (point.y - a.y) * (b.y - a.y)
  if (dot < -epsilon) {
    return false
  }

  const lengthSquared = (b.x - a.x) ** 2 + (b.y - a.y) ** 2
  if (a.x === b.x && a.y === b.y) {
    // A repeated UV corner is a single point, not a segment through the whole
    // paint window. Only that point matches, within the existing tolerance.
    return (
      Math.abs(point.x - a.x) <= epsilon &&
      Math.abs(point.y - a.y) <= epsilon
    )
  }

  return dot <= lengthSquared + epsilon
}

/**
 * Even-odd point-in-polygon test that includes polygon boundaries. This is the
 * shared coverage mask used by closed 2D shapes as well as face filling.
 */
export function pointInPolygon(
  point: PixelPoint,
  polygon: readonly PixelPoint[],
): boolean {
  if (polygon.length < 3) {
    return false
  }

  let inside = false
  for (
    let index = 0, previous = polygon.length - 1;
    index < polygon.length;
    previous = index, index += 1
  ) {
    const a = polygon[index]
    const b = polygon[previous]

    if (pointOnSegment(point, a, b)) {
      return true
    }

    const straddles = (a.y > point.y) !== (b.y > point.y)
    if (
      straddles &&
      point.x <
        ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x
    ) {
      inside = !inside
    }
  }

  return inside
}

/** Face UV loop in upper-left image pixels. */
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

/** Texture fields needed to classify a paint page. */
type PaintTexture = Pick<TextureRecord, 'id' | 'width' | 'height' | 'kind'>

/**
 * Valid paint window for one face. Explicit imported images use the whole
 * image even when their ID resembles a project atlas page. Atlas faces are
 * clipped to their slot; legacy mapped faces are clipped to the image page.
 */
export function facePaintWindow(
  texture: PaintTexture,
  face: MappedFace,
): PixelRect | null {
  const image = imagePixelRect(texture.width, texture.height)
  if (isImportedTexture(texture)) {
    return image
  }
  const window = isProjectAtlasTexture(texture)
    ? slotPixelRect(face.slot, texture.width, texture.height)
    : image
  return intersectPixelRects(window, image)
}

/** One face's converted UV loop and its eligible paint rectangle. */
export interface FacePaintCoverage {
  /** Integer half-open bounding rectangle of the UV loop inside the window. */
  bounds: PixelRect
  /** Face UV loop in upper-left image pixels; the coverage mask. */
  polygon: PixelPoint[]
}

/**
 * Convert one face UV loop once for both bounding and containment. The bounds
 * are the integer half-open rectangle of the loop clipped to the already
 * image-clipped paint window; the polygon itself stays the coverage mask, so
 * the rectangle may contain pixels outside the polygon. Returns `null` when
 * the window or loop is empty.
 */
export function facePaintCoverage(
  texture: PaintTexture,
  face: MappedFace,
): FacePaintCoverage | null {
  const window = facePaintWindow(texture, face)
  if (window === null) {
    return null
  }

  const polygon = faceUvPolygonPixels(face, texture.width, texture.height)
  if (polygon.length === 0) {
    return null
  }

  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const point of polygon) {
    if (point.x < minX) minX = point.x
    if (point.x > maxX) maxX = point.x
    if (point.y < minY) minY = point.y
    if (point.y > maxY) maxY = point.y
  }

  // Clamp each edge to the window before subtracting so a UV extent outside
  // the finite image (or a product that overflowed to Infinity) cannot turn the
  // rectangle width or height into NaN.
  const rightEdge = window.x + window.width
  const bottomEdge = window.y + window.height
  const left = Math.max(window.x, Math.min(rightEdge, Math.floor(minX)))
  const right = Math.max(window.x, Math.min(rightEdge, Math.ceil(maxX)))
  const top = Math.max(window.y, Math.min(bottomEdge, Math.floor(minY)))
  const bottom = Math.max(window.y, Math.min(bottomEdge, Math.ceil(maxY)))

  if (right <= left || bottom <= top) {
    return null
  }

  return {
    bounds: {
      x: left,
      y: top,
      width: right - left,
      height: bottom - top,
    },
    polygon,
  }
}

/**
 * Integer half-open bounding rectangle of the face UV loop, clipped to the
 * face paint window, or `null` when the intersection is empty. The UV polygon
 * itself stays the coverage mask, so this rectangle may contain pixels outside
 * the polygon.
 */
export function facePaintBounds(
  texture: PaintTexture,
  face: MappedFace,
): PixelRect | null {
  return facePaintCoverage(texture, face)?.bounds ?? null
}

/**
 * Paint every texel whose centre lies inside the face UV polygon and its valid
 * paint window. Returns the original buffer when nothing changed.
 */
export function paintFacePixels(
  texture: TextureRecord,
  face: MappedFace,
  color: Rgba,
): PaintFacePixelsResult {
  const coverage = facePaintCoverage(texture, face)
  if (coverage === null) {
    return { pixels: texture.pixels, changed: false }
  }

  const { bounds, polygon } = coverage
  const pixels = texture.pixels.slice()
  let changed = false

  for (let y = bounds.y; y < bounds.y + bounds.height; y += 1) {
    for (let x = bounds.x; x < bounds.x + bounds.width; x += 1) {
      if (!pointInPolygon({ x: x + 0.5, y: y + 0.5 }, polygon)) {
        continue
      }

      const offset = (y * texture.width + x) * 4
      if (
        pixels[offset] === color[0] &&
        pixels[offset + 1] === color[1] &&
        pixels[offset + 2] === color[2] &&
        pixels[offset + 3] === color[3]
      ) {
        continue
      }

      pixels[offset] = color[0]
      pixels[offset + 1] = color[1]
      pixels[offset + 2] = color[2]
      pixels[offset + 3] = color[3]
      changed = true
    }
  }

  return changed
    ? { pixels, changed: true }
    : { pixels: texture.pixels, changed: false }
}

/** Find one mapped face across every part. */
export function findMappedFace(
  document: ProjectDocument,
  faceId: string,
): MappedFace | null {
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
    if (face === undefined) {
      continue
    }
    return face.textureId === null ? null : face
  }
  return null
}

/**
 * Pure one-face fill. Unknown, unmapped, missing-texture and empty regions
 * return the original document so callers can treat them as safe no-ops.
 */
export function fillFaceInDocument(
  document: ProjectDocument,
  faceId: string,
  color: Rgba,
): ProjectDocument {
  const face = findMappedFace(document, faceId)
  if (face === null) {
    return document
  }

  const textureIndex = document.textures.findIndex(
    (texture) => texture.id === face.textureId,
  )
  if (textureIndex === -1) {
    return document
  }

  const texture = document.textures[textureIndex]
  const painted = paintFacePixels(texture, face, color)
  if (!painted.changed) {
    return document
  }

  return {
    ...document,
    textures: document.textures.map((candidate, index) =>
      index === textureIndex
        ? { ...candidate, pixels: painted.pixels }
        : candidate,
    ),
  }
}

/**
 * Fill one mapped face as a single editor-session undo step. Same-colour,
 * empty, unknown and unmapped fills record no history. When a session view
 * state is supplied, hidden and locked parts are rejected before any pixels
 * are planned or committed.
 */
export function fillFaceInSession(
  session: EditorSession,
  faceId: string,
  color: Rgba,
  options: { viewState?: PartViewState } = {},
): boolean {
  return session.apply((document) => {
    if (
      options.viewState !== undefined &&
      !isFacePaintable(document, faceId, options.viewState)
    ) {
      return document
    }
    return fillFaceInDocument(document, faceId, color)
  })
}
