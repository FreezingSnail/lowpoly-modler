/**
 * Two-click Line and Rectangle Outline paint tools for the 2D texture canvas.
 *
 * The first click fixes a mapped face and its texture page. The second click
 * supplies the endpoint or opposite corner. Shapes are rasterized on integer
 * texel centres with the shared Bresenham line helper, then clipped by the
 * same face UV polygon mask and atlas/page window that Fill Face uses. A
 * preview is drawn by the UI from `shapeOutlinePixels` and never touches the
 * document; only the committed request replaces one texture buffer and forms
 * one undo step.
 */

import type {
  MappedFace,
  ProjectDocument,
  Rgba,
  TextureRecord,
} from '../editor/document'
import { isFacePaintable, type PartViewState } from '../editor/editability'
import type { EditorSession } from '../editor/session'
import {
  facePaintWindow,
  faceUvPolygonPixels,
  findMappedFace,
  pointInPolygon,
  type PaintFacePixelsResult,
} from './fillFace'
import {
  containsPixel,
  rasterLine,
  toPixelPoint,
  type PixelPoint,
} from './pixelCoordinates'

/** Closed shapes available to the two-click paint tools. */
export type ShapeKind = 'line' | 'rectangle'

/** One committed line or rectangle outline request. */
export interface ShapeDrawRequest {
  kind: ShapeKind
  faceId: string
  /** First click in continuous upper-left image coordinates. */
  start: PixelPoint
  /** Second click in continuous upper-left image coordinates. */
  end: PixelPoint
  color: Rgba
}

/**
 * Integer texel path for a shape, including both ends of a line and every
 * edge of a rectangle. Reversing the two input points yields the same path.
 */
export function shapeOutlinePixels(
  kind: ShapeKind,
  start: PixelPoint,
  end: PixelPoint,
): PixelPoint[] {
  const a = toPixelPoint(start.x, start.y)
  const b = toPixelPoint(end.x, end.y)

  if (kind === 'line') {
    return rasterLine(a, b)
  }

  const left = Math.min(a.x, b.x)
  const right = Math.max(a.x, b.x)
  const top = Math.min(a.y, b.y)
  const bottom = Math.max(a.y, b.y)
  const corners: PixelPoint[] = [
    { x: left, y: top },
    { x: right, y: top },
    { x: right, y: bottom },
    { x: left, y: bottom },
  ]

  const seen = new Set<string>()
  const points: PixelPoint[] = []
  for (let index = 0; index < corners.length; index += 1) {
    const from = corners[index]
    const to = corners[(index + 1) % corners.length]
    for (const point of rasterLine(from, to)) {
      const key = `${point.x},${point.y}`
      if (!seen.has(key)) {
        seen.add(key)
        points.push(point)
      }
    }
  }
  return points
}

/**
 * Rasterize a shape into a texture copy, keeping only texel centres inside the
 * face UV polygon and the face's valid paint window. Returns the original
 * buffer when no byte changes.
 */
export function drawShapePixels(
  texture: TextureRecord,
  face: MappedFace,
  request: Pick<ShapeDrawRequest, 'kind' | 'start' | 'end' | 'color'>,
): PaintFacePixelsResult {
  const window = facePaintWindow(texture, face)
  if (window === null) {
    return { pixels: texture.pixels, changed: false }
  }

  const polygon = faceUvPolygonPixels(face, texture.width, texture.height)
  const points = shapeOutlinePixels(request.kind, request.start, request.end)
  const pixels = texture.pixels.slice()
  const color = request.color
  let changed = false

  for (const point of points) {
    if (!containsPixel(window, point)) {
      continue
    }
    if (!pointInPolygon({ x: point.x + 0.5, y: point.y + 0.5 }, polygon)) {
      continue
    }

    const offset = (point.y * texture.width + point.x) * 4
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

  return changed
    ? { pixels, changed: true }
    : { pixels: texture.pixels, changed: false }
}

/**
 * Pure shape edit. Unknown, unmapped and missing-texture targets return the
 * original document so callers can treat them as safe no-ops.
 */
export function drawShapeInDocument(
  document: ProjectDocument,
  request: ShapeDrawRequest,
): ProjectDocument {
  const face = findMappedFace(document, request.faceId)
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
  const painted = drawShapePixels(texture, face, request)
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
 * Draw one shape as a single editor-session undo step. When a view state is
 * supplied, hidden and locked parts are rejected before any pixels change.
 */
export function drawShapeInSession(
  session: EditorSession,
  request: ShapeDrawRequest,
  options: { viewState?: PartViewState } = {},
): boolean {
  return session.apply((document) => {
    if (
      options.viewState !== undefined &&
      !isFacePaintable(document, request.faceId, options.viewState)
    ) {
      return document
    }
    return drawShapeInDocument(document, request)
  })
}
