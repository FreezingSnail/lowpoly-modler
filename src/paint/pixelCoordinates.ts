/**
 * Integer pixel geometry shared by the 3D and 2D paint inputs.
 *
 * Paint samples arrive as continuous image coordinates. These helpers convert
 * them to the texel that owns the sample, describe the face slot each texel
 * belongs to, and clip brush footprints so a stroke can never write outside its
 * slot or image.
 */

import {
  PAINT_PAGE_HEIGHT,
  PAINT_PAGE_WIDTH,
  PAINT_SLOT_SIZE,
  paintSlotLocation,
} from './allocateUv'

/** One texel in upper-left image coordinates. */
export interface PixelPoint {
  x: number
  y: number
}

/** Half-open pixel rectangle: `x` and `y` are included, the opposite edges are not. */
export interface PixelRect {
  x: number
  y: number
  width: number
  height: number
}

/** Convert a continuous image coordinate to the texel containing it. */
export function toPixelPoint(x: number, y: number): PixelPoint {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error('paint pixel coordinates must be finite numbers')
  }

  return { x: Math.floor(x), y: Math.floor(y) }
}

/** Pixel rectangle for one document slot on a paint page. */
export function slotPixelRect(
  slot: number,
  pageWidth: number = PAINT_PAGE_WIDTH,
  pageHeight: number = PAINT_PAGE_HEIGHT,
): PixelRect {
  const location = paintSlotLocation(slot, pageWidth, pageHeight)
  return {
    x: location.x,
    y: location.y,
    width: PAINT_SLOT_SIZE,
    height: PAINT_SLOT_SIZE,
  }
}

/** Whole-image pixel rectangle. */
export function imagePixelRect(width: number, height: number): PixelRect {
  return { x: 0, y: 0, width, height }
}

/** Whether a texel lies inside a half-open pixel rectangle. */
export function containsPixel(rect: PixelRect, point: PixelPoint): boolean {
  return (
    point.x >= rect.x &&
    point.y >= rect.y &&
    point.x < rect.x + rect.width &&
    point.y < rect.y + rect.height
  )
}

/** Overlap of two pixel rectangles, or `null` when they do not meet. */
export function intersectPixelRects(
  left: PixelRect,
  right: PixelRect,
): PixelRect | null {
  const x = Math.max(left.x, right.x)
  const y = Math.max(left.y, right.y)
  const rightEdge = Math.min(
    left.x + left.width,
    right.x + right.width,
  )
  const bottomEdge = Math.min(
    left.y + left.height,
    right.y + right.height,
  )

  if (rightEdge <= x || bottomEdge <= y) {
    return null
  }

  return { x, y, width: rightEdge - x, height: bottomEdge - y }
}

/**
 * Square brush footprint around a texel. Odd sizes are centred exactly; even
 * sizes extend one extra texel to the right and bottom.
 */
export function brushPixelRect(
  center: PixelPoint,
  brushSize: number,
): PixelRect {
  if (!Number.isSafeInteger(brushSize) || brushSize < 1) {
    throw new Error('brush size must be a positive integer')
  }

  const offset = Math.floor((brushSize - 1) / 2)
  return {
    x: center.x - offset,
    y: center.y - offset,
    width: brushSize,
    height: brushSize,
  }
}

/**
 * Interpolate every texel between two samples with Bresenham's line algorithm,
 * including both endpoints. Consecutive samples in one face therefore leave no
 * gaps in a fast pointer path.
 */
export function rasterLine(
  start: PixelPoint,
  end: PixelPoint,
): PixelPoint[] {
  const points: PixelPoint[] = []
  const deltaX = Math.abs(end.x - start.x)
  const stepX = start.x < end.x ? 1 : -1
  const deltaY = -Math.abs(end.y - start.y)
  const stepY = start.y < end.y ? 1 : -1
  let error = deltaX + deltaY
  let x = start.x
  let y = start.y

  for (;;) {
    points.push({ x, y })
    if (x === end.x && y === end.y) {
      return points
    }

    const doubled = 2 * error
    if (doubled >= deltaY) {
      error += deltaY
      x += stepX
    }
    if (doubled <= deltaX) {
      error += deltaX
      y += stepY
    }
  }
}
