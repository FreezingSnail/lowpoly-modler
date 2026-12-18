import { describe, expect, it } from 'vitest'
import {
  GIF_ALPHA_THRESHOLD,
  GIF_DISPOSAL_METHOD,
  StreamingGifEncoder,
  encodeGif,
  encodeGifSync,
  type GifRgbaFrame,
} from './gifEncoder'
import { createProject } from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { gifDelaySchedule, planGifExport } from './gifPlan'

/**
 * Independent GIF89a decoder for these tests. It parses the container,
 * graphic control extensions and LZW image data from scratch (sharing no
 * code with the encoder) and composites frames under disposal semantics:
 * disposal 2 restores the frame rectangle to transparent (or to the solid
 * background for opaque output) before the next frame is drawn.
 */

interface DecodedFrame {
  delayCs: number
  disposal: number
  transparentIndex: number | null
  imageWidth: number
  imageHeight: number
  /** Composited RGBA pixels (alpha 0 where the decoded index is transparent). */
  rgba: Uint8Array
}

interface DecodedGif {
  width: number
  height: number
  globalTableSize: number
  backgroundIndex: number
  globalTable: readonly (readonly [number, number, number])[]
  hasLoopExtension: boolean
  loopCount: number | null
  frames: DecodedFrame[]
}

class BitReader {
  private byteIndex = 0
  private bitIndex = 0

  constructor(private readonly data: Uint8Array) {}

  readBits(count: number): number {
    let value = 0
    for (let bit = 0; bit < count; bit += 1) {
      const byte = this.data[this.byteIndex]
      if (byte === undefined) {
        throw new Error('LZW data ended unexpectedly')
      }
      value |= ((byte >> this.bitIndex) & 1) << bit
      this.bitIndex += 1
      if (this.bitIndex === 8) {
        this.bitIndex = 0
        this.byteIndex += 1
      }
    }
    return value
  }
}

function lzwDecode(
  data: Uint8Array,
  minCodeSize: number,
  expectedPixels: number,
): Uint8Array {
  const clearCode = 1 << minCodeSize
  const eoiCode = clearCode + 1
  const reader = new BitReader(data)
  const output: number[] = []
  let dictionary: number[][] = []
  let codeSize = minCodeSize + 1
  let previous: number[] | null = null

  const reset = (): void => {
    dictionary = []
    for (let code = 0; code < clearCode; code += 1) {
      dictionary.push([code])
    }
    dictionary.push([], [])
    codeSize = minCodeSize + 1
    previous = null
  }
  reset()

  for (;;) {
    const code = reader.readBits(codeSize)
    if (code === clearCode) {
      reset()
      continue
    }
    if (code === eoiCode) {
      break
    }
    let entry: number[]
    if (code < dictionary.length) {
      entry = dictionary[code]
    } else if (code === dictionary.length && previous !== null) {
      entry = [...previous, previous[0]]
    } else {
      throw new Error(`Invalid LZW code ${code} with dictionary ${dictionary.length}`)
    }
    output.push(...entry)
    if (previous !== null) {
      dictionary.push([...previous, entry[0]])
      if (dictionary.length === 1 << codeSize && codeSize < 12) {
        codeSize += 1
      }
    }
    previous = entry
    if (output.length > expectedPixels) {
      throw new Error('LZW decoded more pixels than the image holds')
    }
  }
  if (output.length !== expectedPixels) {
    throw new Error(
      `LZW decoded ${output.length} pixels, expected ${expectedPixels}`,
    )
  }
  return Uint8Array.from(output)
}

function decodeGif(bytes: Uint8Array): DecodedGif {
  const text = (start: number, length: number): string =>
    String.fromCharCode(...bytes.subarray(start, start + length))
  expect(text(0, 6)).toBe('GIF89a')

  let offset = 6
  const width = bytes[offset] | (bytes[offset + 1] << 8)
  const height = bytes[offset + 2] | (bytes[offset + 3] << 8)
  const packed = bytes[offset + 4]
  const backgroundIndex = bytes[offset + 5]
  offset += 7

  const globalTable: Array<readonly [number, number, number]> = []
  let globalTableSize = 0
  if ((packed & 0x80) !== 0) {
    globalTableSize = 2 << (packed & 0x07)
    for (let index = 0; index < globalTableSize; index += 1) {
      globalTable.push([bytes[offset], bytes[offset + 1], bytes[offset + 2]])
      offset += 3
    }
  }
  const backgroundColor = globalTable[backgroundIndex] ?? [0, 0, 0]

  let hasLoopExtension = false
  let loopCount: number | null = null
  const frames: DecodedFrame[] = []
  // Composited canvas, initially fully transparent.
  const canvas = new Uint8Array(width * height * 4)
  let pendingDelay = 0
  let pendingDisposal = 0
  let pendingTransparent: number | null = null

  const readSubBlocks = (): Uint8Array => {
    const chunks: number[] = []
    for (;;) {
      const size = bytes[offset]
      offset += 1
      if (size === 0) {
        break
      }
      chunks.push(...bytes.subarray(offset, offset + size))
      offset += size
    }
    return Uint8Array.from(chunks)
  }

  for (;;) {
    const marker = bytes[offset]
    offset += 1
    if (marker === 0x3b) {
      break
    }
    if (marker === 0x21) {
      const label = bytes[offset]
      offset += 1
      if (label === 0xf9) {
        const blockSize = bytes[offset]
        offset += 1
        expect(blockSize).toBe(4)
        const gcePacked = bytes[offset]
        pendingDisposal = (gcePacked >> 2) & 0x07
        pendingDelay = bytes[offset + 1] | (bytes[offset + 2] << 8)
        pendingTransparent = (gcePacked & 1) !== 0 ? bytes[offset + 3] : null
        offset += 4
        expect(bytes[offset]).toBe(0)
        offset += 1
      } else if (label === 0xff) {
        const appSize = bytes[offset]
        offset += 1
        const appId = text(offset, appSize)
        offset += appSize
        const data = readSubBlocks()
        if (appId === 'NETSCAPE2.0') {
          hasLoopExtension = true
          expect(data[0]).toBe(1)
          loopCount = data[1] | (data[2] << 8)
        }
      } else {
        readSubBlocks()
      }
      continue
    }
    if (marker === 0x2c) {
      const imageWidth = bytes[offset + 4] | (bytes[offset + 5] << 8)
      const imageHeight = bytes[offset + 6] | (bytes[offset + 7] << 8)
      const imagePacked = bytes[offset + 8]
      offset += 9
      if ((imagePacked & 0x80) !== 0) {
        offset += 3 * (2 << (imagePacked & 0x07))
      }
      const minCodeSize = bytes[offset]
      offset += 1
      const compressed = readSubBlocks()
      const indices = lzwDecode(
        compressed,
        minCodeSize,
        imageWidth * imageHeight,
      )

      // Restore-before-draw semantics of the previous frame's disposal were
      // applied when that frame was presented (below). Draw this frame.
      const presented = canvas.slice()
      for (let pixel = 0; pixel < indices.length; pixel += 1) {
        const index = indices[pixel]
        const out = pixel * 4
        if (pendingTransparent !== null && index === pendingTransparent) {
          continue
        }
        const color = globalTable[index]
        if (color === undefined) {
          throw new Error(`Palette index ${index} out of range`)
        }
        presented[out] = color[0]
        presented[out + 1] = color[1]
        presented[out + 2] = color[2]
        presented[out + 3] = 255
      }
      frames.push({
        delayCs: pendingDelay,
        disposal: pendingDisposal,
        transparentIndex: pendingTransparent,
        imageWidth,
        imageHeight,
        rgba: presented,
      })

      // Apply this frame's disposal to the canvas for the next frame.
      canvas.set(presented)
      if (pendingDisposal === 2) {
        const restoreToBackground =
          pendingTransparent === null
        for (let pixel = 0; pixel < indices.length; pixel += 1) {
          const out = pixel * 4
          if (restoreToBackground) {
            canvas[out] = backgroundColor[0]
            canvas[out + 1] = backgroundColor[1]
            canvas[out + 2] = backgroundColor[2]
            canvas[out + 3] = 255
          } else {
            canvas[out] = 0
            canvas[out + 1] = 0
            canvas[out + 2] = 0
            canvas[out + 3] = 0
          }
        }
      }
      pendingDelay = 0
      pendingDisposal = 0
      pendingTransparent = null
      continue
    }
    throw new Error(`Unexpected GIF block marker 0x${marker.toString(16)}`)
  }

  return {
    width,
    height,
    globalTableSize,
    backgroundIndex,
    globalTable,
    hasLoopExtension,
    loopCount,
    frames,
  }
}

function solidFrame(
  width: number,
  height: number,
  rgba: readonly [number, number, number, number],
  delayCs: number,
  paint?: (x: number, y: number) => readonly [number, number, number, number] | null,
): GifRgbaFrame {
  const pixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const color = paint?.(x, y) ?? rgba
      pixels.set(color, (y * width + x) * 4)
    }
  }
  return { rgba: pixels, width, height, delayCs }
}

function pixelAt(frame: DecodedFrame, x: number, y: number, width: number): number[] {
  const offset = (y * width + x) * 4
  return [...frame.rgba.subarray(offset, offset + 4)]
}

describe('encodeGifSync decoded with an independent decoder', () => {
  it('round-trips a 24-frame repeating fixture lasting exactly 1.00 s', async () => {
    const delays = gifDelaySchedule(24)
    const frames = delays.map((delayCs, index) =>
      solidFrame(16, 16, [index * 10, 40, 200, 255], delayCs),
    )
    const bytes = await encodeGif(frames, { repeat: true, transparent: true })
    const decoded = decodeGif(bytes)

    expect(decoded.width).toBe(16)
    expect(decoded.height).toBe(16)
    expect(decoded.frames).toHaveLength(24)
    expect(decoded.hasLoopExtension).toBe(true)
    expect(decoded.loopCount).toBe(0)

    const totalCs = decoded.frames.reduce((sum, frame) => sum + frame.delayCs, 0)
    expect(totalCs).toBe(100)
    expect(Math.abs(totalCs / 100 - 1)).toBeLessThanOrEqual(0.01)
    expect(decoded.frames.map((frame) => frame.delayCs)).toEqual(delays)

    // Frame order: each frame's center pixel carries its source red channel.
    decoded.frames.forEach((frame, index) => {
      expect(pixelAt(frame, 8, 8, 16)).toEqual([index * 10, 40, 200, 255])
      expect(frame.disposal).toBe(GIF_DISPOSAL_METHOD)
      expect(frame.transparentIndex).toBe(0)
    })
  })

  it('omits loop metadata for play-once output', () => {
    const frames = [
      solidFrame(8, 8, [255, 0, 0, 255], 4),
      solidFrame(8, 8, [0, 255, 0, 255], 4),
    ]
    const decoded = decodeGif(
      encodeGifSync(frames, { repeat: false, transparent: true }),
    )
    expect(decoded.hasLoopExtension).toBe(false)
    expect(decoded.loopCount).toBeNull()
    expect(decoded.frames).toHaveLength(2)
  })

  it('leaves no trails in transparent output (disposal 2 restore)', () => {
    const transparent: readonly [number, number, number, number] = [0, 0, 0, 0]
    const frames = [
      // Frame 0: red block on the left half. Frame 1: red block moves right.
      solidFrame(8, 4, transparent, 5, (x) =>
        x < 4 ? [255, 0, 0, 255] : transparent,
      ),
      solidFrame(8, 4, transparent, 5, (x) =>
        x >= 4 ? [255, 0, 0, 255] : transparent,
      ),
    ]
    const decoded = decodeGif(
      encodeGifSync(frames, { repeat: true, transparent: true }),
    )
    expect(pixelAt(decoded.frames[0], 1, 1, 8)).toEqual([255, 0, 0, 255])
    // The vacated left half is transparent again, not a red trail.
    expect(pixelAt(decoded.frames[1], 1, 1, 8)).toEqual([0, 0, 0, 0])
    expect(pixelAt(decoded.frames[1], 6, 1, 8)).toEqual([255, 0, 0, 255])
  })

  it('applies the binary alpha threshold at 128', () => {
    const frames = [
      solidFrame(4, 1, [0, 0, 0, 0], 10, (x) =>
        x === 0
          ? [200, 0, 0, GIF_ALPHA_THRESHOLD - 1]
          : x === 1
            ? [0, 200, 0, GIF_ALPHA_THRESHOLD]
            : x === 2
              ? [0, 0, 200, 255]
              : [9, 9, 9, 1],
      ),
    ]
    const decoded = decodeGif(
      encodeGifSync(frames, { transparent: true }),
    )
    const frame = decoded.frames[0]
    expect(pixelAt(frame, 0, 0, 4)[3]).toBe(0)
    expect(pixelAt(frame, 1, 0, 4)).toEqual([0, 200, 0, 255])
    expect(pixelAt(frame, 2, 0, 4)).toEqual([0, 0, 200, 255])
    expect(pixelAt(frame, 3, 0, 4)[3]).toBe(0)
    expect(frame.transparentIndex).toBe(0)
  })

  it('composites semi-transparent pixels onto the solid background', () => {
    // 50%-ish alpha red over blue: a=128/255 → r≈128, b≈127.
    const frames = [solidFrame(2, 1, [255, 0, 0, 128], 10)]
    const decoded = decodeGif(
      encodeGifSync(frames, {
        transparent: false,
        background: [0, 0, 255],
      }),
    )
    expect(decoded.frames[0].transparentIndex).toBeNull()
    expect(pixelAt(decoded.frames[0], 0, 0, 2)).toEqual([128, 0, 127, 255])
  })

  it('round-trips a larger noisy frame through many LZW code-width growths', () => {
    const width = 64
    const height = 64
    const delays = gifDelaySchedule(3)
    const frames = delays.map((delayCs, frameIndex) =>
      solidFrame(width, height, [0, 0, 0, 255], delayCs, (x, y) => [
        (x * 37 + y * 91 + frameIndex * 13) % 256,
        (x * 17 + y * 29) % 256,
        (x * 7 + y * 53) % 256,
        255,
      ]),
    )
    const decoded = decodeGif(
      encodeGifSync(frames, { transparent: true, repeat: false }),
    )
    expect(decoded.frames).toHaveLength(3)
    // Spot-check quantization closeness: exact colors may be reduced, but
    // every decoded channel stays within a small distance of the source
    // (median cut over synthetic gradients), and structure decodes fully.
    decoded.frames.forEach((frame, frameIndex) => {
      expect(frame.rgba.length).toBe(width * height * 4)
      const source = frames[frameIndex].rgba
      let maxError = 0
      for (let pixel = 0; pixel < width * height; pixel += 1) {
        for (let channel = 0; channel < 3; channel += 1) {
          maxError = Math.max(
            maxError,
            Math.abs(frame.rgba[pixel * 4 + channel] - source[pixel * 4 + channel]),
          )
        }
      }
      expect(maxError).toBeLessThanOrEqual(64)
    })
  })

  it('preserves rectangular dimensions and undistorted circle pixels for landscape and portrait', () => {
    for (const [width, height] of [
      [960, 540],
      [540, 960],
      [32, 18],
      [18, 32],
    ] as const) {
      const centerX = (width - 1) / 2
      const centerY = (height - 1) / 2
      const radius = Math.min(width, height) >= 18 ? 4 : 2
      const background: readonly [number, number, number, number] = [10, 20, 30, 255]
      const circleColor: readonly [number, number, number, number] = [255, 0, 0, 255]
      const frame = solidFrame(width, height, background, 10, (x, y) => {
        const dx = x - centerX
        const dy = y - centerY
        return dx * dx + dy * dy <= radius * radius
          ? circleColor
          : background
      })
      const decoded = decodeGif(
        encodeGifSync([frame], { transparent: true, repeat: false }),
      )
      expect(decoded.width).toBe(width)
      expect(decoded.height).toBe(height)
      expect(decoded.frames[0].imageWidth).toBe(width)
      expect(decoded.frames[0].imageHeight).toBe(height)

      const rgba = decoded.frames[0].rgba
      let minX: number = width
      let maxX: number = -1
      let minY: number = height
      let maxY: number = -1
      let redCount = 0
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const offset = (y * width + x) * 4
          if (rgba[offset] === 255 && rgba[offset + 1] === 0) {
            redCount += 1
            minX = Math.min(minX, x)
            maxX = Math.max(maxX, x)
            minY = Math.min(minY, y)
            maxY = Math.max(maxY, y)
          }
        }
      }
      expect(redCount).toBeGreaterThan(0)
      // Pixel coordinates are square on both rectangular gates: no stretch.
      expect(maxX - minX).toBe(maxY - minY)
      expect(minX + maxX).toBe(width - 1)
      expect(minY + maxY).toBe(height - 1)
    }
  })

  it('keeps odd-width rows in orientation through encode and decode', () => {
    const width = 7
    const height = 3
    const frame = solidFrame(width, height, [0, 0, 0, 255], 5, (x, y) => [
      x * 30,
      y * 80,
      x ^ y,
      255,
    ])
    const decoded = decodeGif(
      encodeGifSync([frame], { transparent: true }),
    )
    expect(decoded.width).toBe(7)
    expect(decoded.height).toBe(3)
    expect(decoded.frames[0].imageWidth).toBe(7)
    expect(decoded.frames[0].imageHeight).toBe(3)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        expect(pixelAt(decoded.frames[0], x, y, width)).toEqual([
          x * 30,
          y * 80,
          x ^ y,
          255,
        ])
      }
    }
  })

  it('rejects mismatched frame sizes and missing solid background', () => {
    expect(() =>
      encodeGifSync(
        [
          solidFrame(4, 4, [0, 0, 0, 255], 5),
          solidFrame(2, 2, [0, 0, 0, 255], 5),
        ],
        { transparent: true },
      ),
    ).toThrow(/same dimensions/)
    expect(() =>
      encodeGifSync([solidFrame(2, 2, [0, 0, 0, 255], 5)], {}),
    ).toThrow(/background/)
    expect(() => encodeGifSync([], { transparent: true })).toThrow(/without frames/)
  })

  it('honors cancellation between frames', async () => {
    const controller = new AbortController()
    const frames = Array.from({ length: 4 }, () =>
      solidFrame(4, 4, [255, 0, 0, 255], 5),
    )
    await expect(
      encodeGif(frames, {
        transparent: true,
        signal: controller.signal,
        onFrameEncoded: () => controller.abort(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
  })
})

function scheduleDocument(endFrame: number, loop: boolean) {
  return createProject({
    name: 'Schedule test',
    parts: [
      createPrimitivePart({ id: 'part-box', name: 'Box', kind: 'box' }),
    ],
    clips: [
      {
        id: 'clip-schedule',
        name: 'Schedule',
        endFrame,
        loop,
        tracks: [],
      },
    ],
  })
}

function frameForSourceFrame(sourceFrame: number): GifRgbaFrame {
  return solidFrame(4, 4, [sourceFrame * 8, 40, 120, 255], 0)
}

describe('schedule-driven decoded GIF timing', () => {
  it('decodes bouncing 0–4 delays and source order without doubled turns', async () => {
    const document = scheduleDocument(4, true)
    const plan = planGifExport(document, 'clip-schedule', {
      width: 4,
      height: 4,
      startFrame: 0,
      endFrame: 4,
      frameStep: 1,
      direction: 'bounce',
      repeat: true,
    })
    expect(plan.sampleFrames).toEqual([0, 1, 2, 3, 4, 3, 2, 1])
    const frames = plan.sampleFrames.map((sourceFrame, index) => ({
      ...frameForSourceFrame(sourceFrame),
      delayCs: plan.delaysCs[index],
    }))
    const decoded = decodeGif(
      await encodeGif(frames, { repeat: true, transparent: true }),
    )
    expect(decoded.frames.map((frame) => frame.delayCs)).toEqual(
      plan.delaysCs,
    )
    expect(decoded.frames.reduce((sum, frame) => sum + frame.delayCs, 0)).toBe(
      33,
    )
    expect(decoded.frames.map((frame) => pixelAt(frame, 0, 0, 4)[0])).toEqual(
      [0, 8, 16, 24, 32, 24, 16, 8],
    )
    expect(decoded.hasLoopExtension).toBe(true)
    expect(decoded.loopCount).toBe(0)
  })

  it('decodes trimmed reverse at 0.25× speed with exact cumulative delays', async () => {
    const document = scheduleDocument(24, true)
    const plan = planGifExport(document, 'clip-schedule', {
      width: 4,
      height: 4,
      startFrame: 0,
      endFrame: 24,
      frameStep: 2,
      fps: 12,
      speed: 0.25,
      direction: 'reverse',
      repeat: true,
    })
    expect(plan.frameCount).toBe(12)
    expect(plan.sampleFrames[0]).toBe(22)
    expect(plan.sampleFrames[11]).toBe(0)
    const frames = plan.sampleFrames.map((sourceFrame, index) => ({
      ...frameForSourceFrame(sourceFrame),
      delayCs: plan.delaysCs[index],
    }))
    const decoded = decodeGif(
      await encodeGifSync(frames, { repeat: true, transparent: true }),
    )
    expect(decoded.frames).toHaveLength(12)
    expect(decoded.frames.map((frame) => frame.delayCs)).toEqual(
      plan.delaysCs,
    )
    expect(decoded.frames.reduce((sum, frame) => sum + frame.delayCs, 0)).toBe(
      400,
    )
    expect(decoded.frames.map((frame) => pixelAt(frame, 0, 0, 4)[0])).toEqual(
      plan.sampleFrames.map((sourceFrame) => sourceFrame * 8),
    )
  })

  it('decodes 2× speed delays independently', async () => {
    const document = scheduleDocument(8, true)
    const plan = planGifExport(document, 'clip-schedule', {
      width: 4,
      height: 4,
      startFrame: 0,
      endFrame: 8,
      frameStep: 1,
      speed: 2,
      direction: 'forward',
      repeat: true,
    })
    expect(plan.delaysCs).toEqual([2, 2, 2, 2, 2, 3, 2, 2])
    const frames = plan.sampleFrames.map((sourceFrame, index) => ({
      ...frameForSourceFrame(sourceFrame),
      delayCs: plan.delaysCs[index],
    }))
    const decoded = decodeGif(
      await encodeGif(frames, { repeat: true, transparent: true }),
    )
    expect(decoded.frames.map((frame) => frame.delayCs)).toEqual(plan.delaysCs)
    expect(decoded.frames.reduce((sum, frame) => sum + frame.delayCs, 0)).toBe(
      17,
    )
  })
})

describe('StreamingGifEncoder', () => {
  it('streams byte-identical output to encodeGifSync for the same palette sample', () => {
    const delays = gifDelaySchedule(6)
    const frames = delays.map((delayCs, index) =>
      solidFrame(24, 16, [index * 30, 60, 180, 255], delayCs),
    )
    const options = { repeat: true, transparent: true }

    const expected = encodeGifSync(frames, options)
    const encoder = new StreamingGifEncoder(frames, options)
    const chunks = frames.map((frame) => encoder.encodeFrame(frame))
    expect(chunks).toHaveLength(frames.length)
    const streamed = encoder.finish()

    expect(streamed).toEqual(expected)

    const decoded = decodeGif(streamed)
    expect(decoded.frames).toHaveLength(frames.length)
    expect(decoded.hasLoopExtension).toBe(true)
    decoded.frames.forEach((frame, index) => {
      expect(pixelAt(frame, 8, 8, 24)).toEqual([
        index * 30,
        60,
        180,
        255,
      ])
    })
  })

  it('rejects frames whose dimensions differ from the palette sample', () => {
    const encoder = new StreamingGifEncoder(
      [solidFrame(4, 4, [255, 0, 0, 255], 5)],
      { transparent: true },
    )
    expect(() =>
      encoder.encodeFrame(solidFrame(2, 2, [255, 0, 0, 255], 5)),
    ).toThrow(/same dimensions/)
  })
})

/** Smooth multi-channel gradient with well over 256 distinct colors. */
function glowGradientFrame(
  width: number,
  height: number,
  delayCs = 10,
): GifRgbaFrame {
  return solidFrame(width, height, [0, 0, 0, 255], delayCs, (x, y) => {
    const fx = x / Math.max(1, width - 1)
    const fy = y / Math.max(1, height - 1)
    const glow = Math.max(0, 1 - Math.hypot(fx - 0.5, fy - 0.5) * 1.4)
    return [
      Math.round(18 + 225 * glow),
      Math.round(12 + 140 * glow * (0.4 + 0.6 * fy)),
      Math.round(28 + 210 * glow * fx),
      255,
    ]
  })
}

function countDistinctColors(frame: GifRgbaFrame): number {
  const keys = new Set<number>()
  for (let pixel = 0; pixel < frame.width * frame.height; pixel += 1) {
    const offset = pixel * 4
    keys.add(
      (frame.rgba[offset] << 16) |
        (frame.rgba[offset + 1] << 8) |
        frame.rgba[offset + 2],
    )
  }
  return keys.size
}

describe('global palette budget, dithering, alpha policy and frame combining', () => {
  it('reflects low and high palette budgets in the global color table', () => {
    const frame = glowGradientFrame(48, 32)
    expect(countDistinctColors(frame)).toBeGreaterThan(256)

    const low = decodeGif(
      encodeGifSync([frame], {
        transparent: true,
        paletteColors: 32,
      }),
    )
    const high = decodeGif(
      encodeGifSync([frame], {
        transparent: true,
        paletteColors: 256,
      }),
    )
    expect(low.globalTableSize).toBe(32)
    expect(high.globalTableSize).toBe(256)
    expect(low.frames[0].transparentIndex).toBe(0)
    expect(high.frames[0].transparentIndex).toBe(0)
    expect(low.frames[0].disposal).toBe(GIF_DISPOSAL_METHOD)
    expect(high.frames[0].disposal).toBe(GIF_DISPOSAL_METHOD)

    const opaqueLow = decodeGif(
      encodeGifSync([frame], {
        transparent: false,
        background: [0, 0, 0],
        paletteColors: 32,
      }),
    )
    expect(opaqueLow.globalTableSize).toBe(32)
    expect(opaqueLow.frames[0].transparentIndex).toBeNull()
    expect(() =>
      encodeGifSync([frame], { transparent: true, paletteColors: 1 }),
    ).toThrow(/palette budget/)
    expect(() =>
      encodeGifSync([frame], { transparent: true, paletteColors: 257 }),
    ).toThrow(/palette budget/)
  })

  it('keeps default encode output byte-identical when new options are omitted', () => {
    const frames = [glowGradientFrame(17, 9), glowGradientFrame(17, 9, 4)]
    const legacy = encodeGifSync(frames, { repeat: true, transparent: true })
    const explicitDefaults = encodeGifSync(frames, {
      repeat: true,
      transparent: true,
      paletteColors: 256,
      dither: false,
      alphaPolicy: 'binary',
      combineIdenticalFrames: false,
    })
    expect(explicitDefaults).toEqual(legacy)
    expect(decodeGif(legacy).globalTableSize).toBe(256)
  })

  it('applies deterministic ordered image-space dithering only when quantizing', () => {
    const frame = glowGradientFrame(32, 32)
    const options = { transparent: true, paletteColors: 32 } as const
    const plain = encodeGifSync([frame], { ...options, dither: false })
    const ditheredFirst = encodeGifSync([frame], { ...options, dither: true })
    const ditheredSecond = encodeGifSync([frame], { ...options, dither: true })
    expect(ditheredSecond).toEqual(ditheredFirst)
    expect(ditheredFirst).not.toEqual(plain)

    const decodedPlain = decodeGif(plain)
    const decodedDither = decodeGif(ditheredFirst)
    expect(decodedDither.globalTableSize).toBe(32)
    expect(decodedDither.frames[0].rgba).not.toEqual(
      decodedPlain.frames[0].rgba,
    )
    // Ordered dithering is deterministic across pixel positions (Bayer 4×4).
    expect(ditheredFirst).toEqual(encodeGifSync([frame], { ...options, dither: true }))

    // Exact palettes are never perturbed: all colors fit, so dithering is a no-op.
    const tiny = solidFrame(2, 2, [0, 0, 0, 255], 5, (x) =>
      x === 0 ? [200, 10, 20, 255] : [3, 40, 250, 255],
    )
    expect(
      encodeGifSync([tiny], { transparent: true, paletteColors: 256, dither: true }),
    ).toEqual(
      encodeGifSync([tiny], { transparent: true, paletteColors: 256, dither: false }),
    )
  })

  it('resolves explicit binary/composite alpha policies and conflicts at 127/128', () => {
    const frame = solidFrame(4, 1, [0, 0, 0, 0], 10, (x) =>
      x === 0
        ? [200, 0, 0, GIF_ALPHA_THRESHOLD - 1]
        : x === 1
          ? [0, 200, 0, GIF_ALPHA_THRESHOLD]
          : x === 2
            ? [0, 0, 200, 127]
            : [0, 0, 200, 128],
    )
    const binary = decodeGif(
      encodeGifSync([frame], { alphaPolicy: 'binary', paletteColors: 128 }),
    )
    expect(binary.frames[0].transparentIndex).toBe(0)
    expect(pixelAt(binary.frames[0], 0, 0, 4)[3]).toBe(0)
    expect(pixelAt(binary.frames[0], 1, 0, 4)).toEqual([0, 200, 0, 255])
    expect(pixelAt(binary.frames[0], 2, 0, 4)[3]).toBe(0)
    expect(pixelAt(binary.frames[0], 3, 0, 4)).toEqual([0, 0, 200, 255])

    const composite = decodeGif(
      encodeGifSync([frame], {
        alphaPolicy: 'composite',
        background: [0, 0, 255],
      }),
    )
    expect(composite.frames[0].transparentIndex).toBeNull()
    expect(composite.frames[0].disposal).toBe(GIF_DISPOSAL_METHOD)
    // 127/128 alpha now blend continuously instead of thresholding.
    expect(pixelAt(composite.frames[0], 0, 0, 4)).toEqual([100, 0, 128, 255])
    expect(pixelAt(composite.frames[0], 3, 0, 4)).toEqual([0, 0, 227, 255])
    expect(composite.backgroundIndex).toBeLessThan(composite.globalTableSize)

    expect(() =>
      encodeGifSync([frame], { alphaPolicy: 'binary', transparent: false }),
    ).toThrow(/conflict/)
    expect(() =>
      encodeGifSync([frame], { alphaPolicy: 'composite', transparent: true }),
    ).toThrow(/conflict/)
    expect(() =>
      encodeGifSync([frame], { alphaPolicy: 'composite' }),
    ).toThrow(/background/)
    expect(() =>
      encodeGifSync([frame], { alphaPolicy: 'bogus' as 'binary' }),
    ).toThrow(/alpha policy/)
  })

  it('combines consecutive identical frames when explicitly enabled, honoring 16-bit delays', () => {
    const red = solidFrame(4, 4, [200, 10, 20, 255], 3)
    const sameRed = solidFrame(4, 4, [200, 10, 20, 255], 4)
    const blue = solidFrame(4, 4, [10, 20, 200, 255], 5)
    const frames = [red, sameRed, blue, sameRed]

    // Default keeps one frame per captured frame (legacy parity).
    const separate = decodeGif(
      encodeGifSync(frames, { transparent: true, repeat: true }),
    )
    expect(separate.frames.map((item) => item.delayCs)).toEqual([3, 4, 5, 4])
    expect(separate.frames).toHaveLength(4)

    const combinedBytes = encodeGifSync(frames, {
      transparent: true,
      repeat: true,
      combineIdenticalFrames: true,
    })
    const combined = decodeGif(combinedBytes)
    expect(combined.frames.map((item) => item.delayCs)).toEqual([7, 5, 4])
    expect(combined.frames).toHaveLength(3)
    expect(pixelAt(combined.frames[0], 0, 0, 4)).toEqual([200, 10, 20, 255])
    expect(pixelAt(combined.frames[1], 0, 0, 4)).toEqual([10, 20, 200, 255])
    expect(combined.frames.every((item) => item.disposal === 2)).toBe(true)
    expect(combined.hasLoopExtension).toBe(true)

    // Overflowing the 16-bit delay field keeps a separate frame.
    const longA = solidFrame(4, 4, [5, 5, 5, 255], 40000)
    const longB = solidFrame(4, 4, [5, 5, 5, 255], 40000)
    const overflow = decodeGif(
      encodeGifSync([longA, longB], {
        transparent: true,
        combineIdenticalFrames: true,
      }),
    )
    expect(overflow.frames.map((item) => item.delayCs)).toEqual([40000, 40000])

    // Streaming uses the same combining rule and stays byte-identical.
    const encoder = new StreamingGifEncoder(frames, {
      transparent: true,
      repeat: true,
      combineIdenticalFrames: true,
    })
    const chunks = frames.map((frame) => encoder.encodeFrame(frame))
    expect(chunks.map((chunk) => chunk.length === 0)).toEqual([
      false,
      true,
      false,
      false,
    ])
    expect(encoder.finish()).toEqual(combinedBytes)
  })
})
