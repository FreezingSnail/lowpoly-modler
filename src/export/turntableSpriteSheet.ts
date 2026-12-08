/**
 * Compose exact-size RGBA turntable frames into one transparent sprite sheet.
 *
 * The planner owns cell geometry; this module only validates incoming frames
 * against that contract and copies their pixels verbatim. The output buffer
 * starts fully transparent, so pixel gaps and unused trailing cells stay
 * clear. No scaling, filtering, padding, or channel conversion happens here.
 */

import { encode as encodePng } from 'fast-png'
import {
  spriteSheetCell,
  spriteSheetLayout,
  type SpriteSheetLayout,
  type TurntableSettingsInput,
} from './turntableLayout'

/** One rendered frame: tightly packed 8-bit RGBA, top-left origin. */
export interface SpriteFrame {
  readonly width: number
  readonly height: number
  readonly rgba: Uint8Array
}

export type SpriteSheetErrorCode =
  | 'frame-count-mismatch'
  | 'frame-dimension-mismatch'
  | 'frame-bytes-mismatch'

export class SpriteSheetError extends Error {
  readonly code: SpriteSheetErrorCode

  constructor(code: SpriteSheetErrorCode, message: string) {
    super(message)
    this.name = 'SpriteSheetError'
    this.code = code
  }
}

/** Fully composed RGBA sheet plus the geometry that produced it. */
export interface ComposedSpriteSheet {
  layout: SpriteSheetLayout
  /** Tightly packed RGBA pixels, transparent wherever no frame was copied. */
  data: Uint8Array
}

function requireFrames(
  frames: readonly SpriteFrame[],
  layout: SpriteSheetLayout,
): void {
  if (frames.length !== layout.shotCount) {
    throw new SpriteSheetError(
      'frame-count-mismatch',
      `Expected ${layout.shotCount} frames for the sprite sheet; received ${frames.length}.`,
    )
  }

  frames.forEach((frame, frameIndex) => {
    if (
      frame.width !== layout.cellWidth ||
      frame.height !== layout.cellHeight
    ) {
      throw new SpriteSheetError(
        'frame-dimension-mismatch',
        `Frame ${frameIndex} is ${frame.width}x${frame.height}; expected ${layout.cellWidth}x${layout.cellHeight}.`,
      )
    }

    const expectedBytes = frame.width * frame.height * 4
    if (frame.rgba.length !== expectedBytes) {
      throw new SpriteSheetError(
        'frame-bytes-mismatch',
        `Frame ${frameIndex} has ${frame.rgba.length} RGBA bytes; expected ${expectedBytes}.`,
      )
    }
  })
}

/**
 * Copy validated frames into their planned cells.
 *
 * The sheet buffer is zero-filled, which is transparent in premultiplied-free
 * RGBA, and each frame row is copied into the matching destination row.
 */
export function composeSpriteSheet(
  frames: readonly SpriteFrame[],
  input: TurntableSettingsInput = {},
): ComposedSpriteSheet {
  const layout = spriteSheetLayout(input)
  requireFrames(frames, layout)

  const data = new Uint8Array(layout.pixelCount * 4)
  const rowBytes = layout.cellWidth * 4

  frames.forEach((frame, frameIndex) => {
    const cell = spriteSheetCell(layout, frameIndex)
    for (let row = 0; row < layout.cellHeight; row += 1) {
      const sourceStart = row * rowBytes
      const targetStart = ((cell.y + row) * layout.width + cell.x) * 4
      data.set(
        frame.rgba.subarray(sourceStart, sourceStart + rowBytes),
        targetStart,
      )
    }
  })

  return { layout, data }
}

/** Compose frames and encode the sheet as an 8-bit RGBA PNG. */
export function encodeSpriteSheetPng(
  frames: readonly SpriteFrame[],
  input: TurntableSettingsInput = {},
): Uint8Array {
  const { layout, data } = composeSpriteSheet(frames, input)
  return encodePng({
    width: layout.width,
    height: layout.height,
    data,
    channels: 4,
    depth: 8,
  })
}
