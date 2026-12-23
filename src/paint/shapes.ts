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
  facePaintCoverage,
  findMappedFace,
  pointInPolygon,
  type PaintFacePixelsResult,
} from './fillFace'
import {
  containsPixel,
  intersectPixelRects,
  rasterLine,
  toPixelPoint,
  type PixelPoint,
  type PixelRect,
} from './pixelCoordinates'

/** Outline shapes available to the two-click paint tools. */
export type OutlineShapeKind = 'line' | 'rectangle'

/** Filled shapes available to the two-click paint tools. */
export type FilledShapeKind = 'filled-rectangle' | 'filled-ellipse'

/** Closed shapes available to the two-click paint tools. */
export type ShapeKind = OutlineShapeKind | FilledShapeKind

/** Inclusive texel rectangle spanned by a filled shape's endpoints. */
export function filledShapeRect(
  start: PixelPoint,
  end: PixelPoint,
): PixelRect {
  const a = toPixelPoint(start.x, start.y)
  const b = toPixelPoint(end.x, end.y)
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x) + 1,
    height: Math.abs(a.y - b.y) + 1,
  }
}

/**
 * Whether a texel centre lies inside a filled shape. The ellipse is inscribed
 * in the inclusive texel-centre bounding box, so collapsed axes resolve to a
 * point or a line.
 */
export function pointInFilledShape(
  kind: FilledShapeKind,
  start: PixelPoint,
  end: PixelPoint,
  point: PixelPoint,
): boolean {
  const a = toPixelPoint(start.x, start.y)
  const b = toPixelPoint(end.x, end.y)
  const left = Math.min(a.x, b.x)
  const right = Math.max(a.x, b.x)
  const top = Math.min(a.y, b.y)
  const bottom = Math.max(a.y, b.y)

  if (
    point.x < left ||
    point.x > right ||
    point.y < top ||
    point.y > bottom
  ) {
    return false
  }

  if (kind === 'filled-rectangle') {
    return true
  }

  const centerX = (left + right + 1) / 2
  const centerY = (top + bottom + 1) / 2
  const radiusX = (right - left) / 2
  const radiusY = (bottom - top) / 2
  const pixelX = point.x + 0.5
  const pixelY = point.y + 0.5

  if (radiusX === 0) {
    if (pixelX !== centerX) {
      return false
    }
  }
  if (radiusY === 0) {
    if (pixelY !== centerY) {
      return false
    }
  }

  const normalizedX =
    radiusX === 0 ? 0 : (pixelX - centerX) / radiusX
  const normalizedY =
    radiusY === 0 ? 0 : (pixelY - centerY) / radiusY
  return (
    normalizedX * normalizedX + normalizedY * normalizedY <=
    1 + 1e-9
  )
}

/** One committed line, outline or filled shape request. */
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
  kind: OutlineShapeKind,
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
  return drawShapesPixels(texture, face, [request])
}

/**
 * Apply an ordered shape batch to one private texture copy. The copy is
 * created only when a covered texel actually changes; subsequent shapes
 * observe the preceding writes, matching repeated drawShapePixels calls.
 */
export function drawShapesPixels(
  texture: TextureRecord,
  face: MappedFace,
  requests: ReadonlyArray<Pick<ShapeDrawRequest, 'kind' | 'start' | 'end' | 'color'>>,
): PaintFacePixelsResult {
  const coverage = facePaintCoverage(texture, face)
  if (coverage === null || requests.length === 0) {
    return { pixels: texture.pixels, changed: false }
  }

  const { bounds, polygon } = coverage
  let pixels = texture.pixels

  const paintPoint = (point: PixelPoint, color: Rgba): void => {
    if (!containsPixel(bounds, point)) {
      return
    }
    if (!pointInPolygon({ x: point.x + 0.5, y: point.y + 0.5 }, polygon)) {
      return
    }

    const offset = (point.y * texture.width + point.x) * 4
    const source = pixels
    if (
      source[offset] === color[0] &&
      source[offset + 1] === color[1] &&
      source[offset + 2] === color[2] &&
      source[offset + 3] === color[3]
    ) {
      return
    }

    if (pixels === texture.pixels) pixels = texture.pixels.slice()
    pixels[offset] = color[0]
    pixels[offset + 1] = color[1]
    pixels[offset + 2] = color[2]
    pixels[offset + 3] = color[3]
  }

  for (const request of requests) {
    const color = request.color
    if (request.kind === 'line' || request.kind === 'rectangle') {
      for (const point of shapeOutlinePixels(request.kind, request.start, request.end)) {
        paintPoint(point, color)
      }
    } else {
      const clipped = intersectPixelRects(bounds, filledShapeRect(request.start, request.end))
      if (clipped === null) continue

      for (let y = clipped.y; y < clipped.y + clipped.height; y += 1) {
        for (let x = clipped.x; x < clipped.x + clipped.width; x += 1) {
          if (!pointInFilledShape(request.kind, request.start, request.end, { x, y })) {
            continue
          }
          paintPoint({ x, y }, color)
        }
      }
    }
  }

  return pixels !== texture.pixels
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
