import { describe, expect, it } from 'vitest'
import {
  brushPixelRect,
  containsPixel,
  imagePixelRect,
  intersectPixelRects,
  rasterLine,
  slotPixelRect,
  toPixelPoint,
} from './pixelCoordinates'

describe('pixel coordinates', () => {
  it('floors continuous samples to the texel that contains them', () => {
    expect(toPixelPoint(4.9, 0.1)).toEqual({ x: 4, y: 0 })
    expect(toPixelPoint(12, 13)).toEqual({ x: 12, y: 13 })
    expect(() => toPixelPoint(Number.NaN, 0)).toThrow('finite')
  })

  it('resolves slot rectangles from the shared 8 x 8 page grid', () => {
    expect(slotPixelRect(0)).toEqual({ x: 0, y: 0, width: 32, height: 32 })
    expect(slotPixelRect(7)).toEqual({ x: 224, y: 0, width: 32, height: 32 })
    expect(slotPixelRect(63)).toEqual({
      x: 224,
      y: 224,
      width: 32,
      height: 32,
    })
    expect(slotPixelRect(64)).toEqual({ x: 0, y: 0, width: 32, height: 32 })
  })

  it('clips a brush footprint to a slot and image', () => {
    const brush = brushPixelRect({ x: 31, y: 5 }, 5)
    expect(brush).toEqual({ x: 29, y: 3, width: 5, height: 5 })

    const clipped = intersectPixelRects(brush, slotPixelRect(0))
    expect(clipped).toEqual({ x: 29, y: 3, width: 3, height: 5 })
    expect(
      intersectPixelRects(clipped!, imagePixelRect(256, 265)),
    ).toEqual(clipped)

    expect(
      intersectPixelRects(
        { x: -5, y: -5, width: 3, height: 3 },
        imagePixelRect(256, 265),
      ),
    ).toBeNull()
    expect(
      intersectPixelRects(brush, { x: 40, y: 40, width: 4, height: 4 }),
    ).toBeNull()
    expect(() => brushPixelRect({ x: 0, y: 0 }, 0)).toThrow(
      'positive integer',
    )
  })

  it('uses half-open pixel rectangles', () => {
    const rect = { x: 10, y: 20, width: 3, height: 2 }
    expect(containsPixel(rect, { x: 10, y: 20 })).toBe(true)
    expect(containsPixel(rect, { x: 12, y: 21 })).toBe(true)
    expect(containsPixel(rect, { x: 13, y: 21 })).toBe(false)
    expect(containsPixel(rect, { x: 12, y: 22 })).toBe(false)
  })

  it('interpolates every texel between two samples', () => {
    expect(rasterLine({ x: 2, y: 5 }, { x: 5, y: 5 })).toEqual([
      { x: 2, y: 5 },
      { x: 3, y: 5 },
      { x: 4, y: 5 },
      { x: 5, y: 5 },
    ])
    expect(rasterLine({ x: 0, y: 0 }, { x: 3, y: 3 })).toEqual([
      { x: 0, y: 0 },
      { x: 1, y: 1 },
      { x: 2, y: 2 },
      { x: 3, y: 3 },
    ])
    expect(rasterLine({ x: 4, y: 9 }, { x: 4, y: 9 })).toEqual([
      { x: 4, y: 9 },
    ])
  })
})
