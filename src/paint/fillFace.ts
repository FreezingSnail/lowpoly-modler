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

import type {
  MappedFace,
  ProjectDocument,
  Rgba,
  TextureRecord,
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

/**
 * Valid paint window for one face. Atlas faces are clipped to their slot;
 * legacy mapped faces are clipped to the image page.
 */
export function facePaintWindow(
  texture: Pick<TextureRecord, 'id' | 'width' | 'height'>,
  face: MappedFace,
): PixelRect | null {
  const image = imagePixelRect(texture.width, texture.height)
  const window = isProjectAtlasTexture(texture)
    ? slotPixelRect(face.slot, texture.width, texture.height)
    : image
  return intersectPixelRects(window, image)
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
  const bounds = facePaintWindow(texture, face)
  if (bounds === null) {
    return { pixels: texture.pixels, changed: false }
  }

  const polygon = faceUvPolygonPixels(face, texture.width, texture.height)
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
