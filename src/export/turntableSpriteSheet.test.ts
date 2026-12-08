import { decode as decodePng } from 'fast-png'
import { describe, expect, it } from 'vitest'
import { spriteSheetCell, spriteSheetLayout } from './turntableLayout'
import {
  SpriteSheetError,
  composeSpriteSheet,
  encodeSpriteSheetPng,
  type SpriteFrame,
} from './turntableSpriteSheet'

const CELL_WIDTH = 4
const CELL_HEIGHT = 3
const SETTINGS = {
  shotCount: 5,
  cellWidth: CELL_WIDTH,
  cellHeight: CELL_HEIGHT,
  columns: 2,
  gap: 2,
  startAngleDegrees: 0,
} as const

function rgbaAt(frame: SpriteFrame, x: number, y: number): number[] {
  const start = (y * frame.width + x) * 4
  return Array.from(frame.rgba.subarray(start, start + 4))
}

/**
 * Synthetic frames with a unique translucent wash per frame plus opaque corner
 * markers, so order, orientation, and alpha survive an encode/decode round trip.
 */
function makeFrame(frameIndex: number): SpriteFrame {
  const rgba = new Uint8Array(CELL_WIDTH * CELL_HEIGHT * 4)
  for (let y = 0; y < CELL_HEIGHT; y += 1) {
    for (let x = 0; x < CELL_WIDTH; x += 1) {
      const offset = (y * CELL_WIDTH + x) * 4
      rgba[offset] = frameIndex * 20
      rgba[offset + 1] = 10 + x
      rgba[offset + 2] = 20 + y
      rgba[offset + 3] = 255 - frameIndex
    }
  }

  const corners: Array<[number, number, number[]]> = [
    [0, 0, [255, 0, 0, 255]],
    [CELL_WIDTH - 1, 0, [0, 255, 0, 255]],
    [0, CELL_HEIGHT - 1, [0, 0, 255, 255]],
    [CELL_WIDTH - 1, CELL_HEIGHT - 1, [255, 255, 0, 255]],
  ]
  for (const [x, y, corner] of corners) {
    rgba.set(corner, (y * CELL_WIDTH + x) * 4)
  }
  return { width: CELL_WIDTH, height: CELL_HEIGHT, rgba }
}

function makeFrames(): SpriteFrame[] {
  return Array.from({ length: SETTINGS.shotCount }, (_, index) =>
    makeFrame(index),
  )
}

function sheetPixel(
  data: Uint8Array,
  sheetWidth: number,
  x: number,
  y: number,
): number[] {
  const start = (y * sheetWidth + x) * 4
  return Array.from(data.subarray(start, start + 4))
}

describe('composeSpriteSheet', () => {
  it('copies every frame into order with transparent gaps and trailing cells', () => {
    const frames = makeFrames()
    const composed = composeSpriteSheet(frames, SETTINGS)
    const { layout, data } = composed

    expect(layout.width).toBe(10)
    expect(layout.height).toBe(13)
    expect(layout.emptyCellCount).toBe(1)
    expect(data).toHaveLength(layout.width * layout.height * 4)
    expect(data.every((value) => value === 0)).toBe(false)

    frames.forEach((frame, frameIndex) => {
      const cell = spriteSheetCell(layout, frameIndex)
      for (let y = 0; y < CELL_HEIGHT; y += 1) {
        for (let x = 0; x < CELL_WIDTH; x += 1) {
          expect(
            sheetPixel(data, layout.width, cell.x + x, cell.y + y),
            `frame ${frameIndex} pixel ${x},${y}`,
          ).toEqual(rgbaAt(frame, x, y))
        }
      }

      expect(sheetPixel(data, layout.width, cell.x, cell.y)).toEqual([
        255, 0, 0, 255,
      ])
      expect(
        sheetPixel(data, layout.width, cell.x + CELL_WIDTH - 1, cell.y),
      ).toEqual([0, 255, 0, 255])
      expect(
        sheetPixel(data, layout.width, cell.x, cell.y + CELL_HEIGHT - 1),
      ).toEqual([0, 0, 255, 255])
      expect(
        sheetPixel(
          data,
          layout.width,
          cell.x + CELL_WIDTH - 1,
          cell.y + CELL_HEIGHT - 1,
        ),
      ).toEqual([255, 255, 0, 255])
    })

    for (let y = 0; y < layout.height; y += 1) {
      expect(sheetPixel(data, layout.width, CELL_WIDTH, y)).toEqual([
        0, 0, 0, 0,
      ])
      expect(sheetPixel(data, layout.width, CELL_WIDTH + 1, y)).toEqual([
        0, 0, 0, 0,
      ])
    }
    for (let x = 0; x < layout.width; x += 1) {
      expect(sheetPixel(data, layout.width, x, CELL_HEIGHT)).toEqual([
        0, 0, 0, 0,
      ])
      expect(sheetPixel(data, layout.width, x, CELL_HEIGHT + 1)).toEqual([
        0, 0, 0, 0,
      ])
    }

    const empty = {
      column: SETTINGS.shotCount % SETTINGS.columns,
      row: Math.floor(SETTINGS.shotCount / SETTINGS.columns),
      x:
        (SETTINGS.shotCount % SETTINGS.columns) *
        (SETTINGS.cellWidth + SETTINGS.gap),
      y:
        Math.floor(SETTINGS.shotCount / SETTINGS.columns) *
        (SETTINGS.cellHeight + SETTINGS.gap),
    }
    expect(empty.column).toBe(1)
    expect(empty.row).toBe(2)
    for (let y = 0; y < CELL_HEIGHT; y += 1) {
      for (let x = 0; x < CELL_WIDTH; x += 1) {
        expect(
          sheetPixel(data, layout.width, empty.x + x, empty.y + y),
        ).toEqual([0, 0, 0, 0])
      }
    }
  })

  it('rejects a frame count that does not match the layout', () => {
    const frames = makeFrames().slice(0, SETTINGS.shotCount - 1)

    expect(() => composeSpriteSheet(frames, SETTINGS)).toThrowError(
      expect.objectContaining({
        name: 'SpriteSheetError',
        code: 'frame-count-mismatch',
      }),
    )
    try {
      composeSpriteSheet(frames, SETTINGS)
    } catch (error) {
      expect(error).toBeInstanceOf(SpriteSheetError)
      expect((error as SpriteSheetError).message).toContain('Expected 5 frames')
    }
  })

  it('rejects mismatched frame dimensions before copying', () => {
    const frames = makeFrames()
    frames[2] = { ...frames[2], width: CELL_WIDTH - 1 }

    expect(() => composeSpriteSheet(frames, SETTINGS)).toThrowError(
      expect.objectContaining({
        code: 'frame-dimension-mismatch',
        message: expect.stringContaining('Frame 2 is 3x3'),
      }),
    )

    const tall = makeFrames()
    tall[0] = { ...tall[0], height: CELL_HEIGHT + 1 }
    expect(() => composeSpriteSheet(tall, SETTINGS)).toThrowError(
      expect.objectContaining({ code: 'frame-dimension-mismatch' }),
    )
  })

  it('rejects a frame whose RGBA byte count does not match its size', () => {
    const frames = makeFrames()
    frames[4] = {
      ...frames[4],
      rgba: frames[4].rgba.subarray(0, frames[4].rgba.length - 4),
    }

    expect(() => composeSpriteSheet(frames, SETTINGS)).toThrowError(
      expect.objectContaining({
        code: 'frame-bytes-mismatch',
        message: expect.stringContaining('Frame 4 has 44 RGBA bytes'),
      }),
    )
  })
})

describe('encodeSpriteSheetPng', () => {
  it('encodes exact-size 8-bit RGBA that decodes back to the composed sheet', () => {
    const frames = makeFrames()
    const expected = composeSpriteSheet(frames, SETTINGS)
    const png = encodeSpriteSheetPng(frames, SETTINGS)

    const decoded = decodePng(png)

    expect(decoded.width).toBe(expected.layout.width)
    expect(decoded.height).toBe(expected.layout.height)
    expect(decoded.depth).toBe(8)
    expect(decoded.channels).toBe(4)
    expect(Array.from(decoded.data)).toEqual(Array.from(expected.data))

    const layout = spriteSheetLayout(SETTINGS)
    const first = spriteSheetCell(layout, 0)
    const last = spriteSheetCell(layout, SETTINGS.shotCount - 1)
    expect(
      sheetPixel(
        new Uint8Array(decoded.data),
        decoded.width,
        first.x,
        first.y,
      ),
    ).toEqual([255, 0, 0, 255])
    expect(
      sheetPixel(
        new Uint8Array(decoded.data),
        decoded.width,
        last.x,
        last.y,
      ),
    ).toEqual([255, 0, 0, 255])

    const gap = sheetPixel(new Uint8Array(decoded.data), decoded.width, 4, 0)
    expect(gap).toEqual([0, 0, 0, 0])
  })
})
