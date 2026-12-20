import { describe, expect, it } from 'vitest'
import { crc32, inflateSync } from 'node:zlib'
import {
  APNG_BLEND_OP_SOURCE,
  APNG_DISPOSE_OP_NONE,
  APNG_FILE_EXTENSION,
  APNG_MIME_TYPE,
  APNG_NUM_PLAYS_INFINITE,
  APNG_NUM_PLAYS_ONCE,
  MAX_APNG_DELAY_FIELD,
  MAX_APNG_DIMENSION,
  MAX_APNG_FRAMES,
  MAX_APNG_PIXELS_PER_FRAME,
  StreamingApngEncoder,
  apngDelayFromTicks,
  apngExportFileName,
  apngFileExtension,
  apngFileFormat,
  apngFrameDelaysFromSchedule,
  apngMimeType,
  apngNumPlays,
  apngSecondsDelay,
  encodeApng,
  encodeApngAsync,
  normalizeApngDelay,
  type ApngDelay,
  type ApngEncodeOptions,
  type ApngRgbaFrame,
} from './apngEncoder'
import { gifSampleSchedule } from './gifPlan'

/**
 * Independent APNG reader for these tests. It parses PNG chunks from bytes,
 * verifies every CRC with node:zlib, checks chunk ordering/sequence numbers,
 * inflates each frame with node:zlib and unfilters zero-filter rows into
 * top-left RGBA. It shares no code with the encoder.
 */

interface PendingFrame {
  width: number
  height: number
  x: number
  y: number
  delayNumerator: number
  delayDenominator: number
  disposeOp: number
  blendOp: number
  compressed: Uint8Array[]
  source: 'IDAT' | 'fdAT' | null
}

interface DecodedFrame {
  width: number
  height: number
  x: number
  y: number
  delay: ApngDelay
  disposeOp: number
  blendOp: number
  source: 'IDAT' | 'fdAT'
  rgba: Uint8Array
}

interface DecodedApng {
  width: number
  height: number
  bitDepth: number
  colorType: number
  compression: number
  filter: number
  interlace: number
  chunks: string[]
  chunkCounts: Record<string, number>
  numFrames: number
  numPlays: number
  frames: DecodedFrame[]
  sequenceNumbers: number[]
  filterBytes: number[]
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  )
}

function decodeApng(bytes: Uint8Array): DecodedApng {
  expect(Array.from(bytes.subarray(0, 8))).toEqual([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ])

  let offset = 8
  const chunks: string[] = []
  const chunkCounts: Record<string, number> = {}
  const sequenceNumbers: number[] = []
  let expectedSequence = 0
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let compression = 0
  let filter = 0
  let interlace = 0
  let actl: { numFrames: number; numPlays: number } | null = null
  let sawIdat = false
  let sawIend = false
  const pending: PendingFrame[] = []
  let current: PendingFrame | null = null

  while (offset < bytes.length) {
    expect(offset + 12).toBeLessThanOrEqual(bytes.length)
    const length = readUint32BE(bytes, offset)
    offset += 4
    const typeStart = offset
    const type = String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3],
    )
    offset += 4
    const dataEnd = offset + length
    expect(dataEnd + 4).toBeLessThanOrEqual(bytes.length)
    const data = bytes.subarray(offset, dataEnd)
    const storedCrc = readUint32BE(bytes, dataEnd)
    const computedCrc = crc32(bytes.subarray(typeStart, dataEnd)) >>> 0
    expect(storedCrc, `${type} CRC`).toBe(computedCrc)
    offset = dataEnd + 4
    chunks.push(type)
    chunkCounts[type] = (chunkCounts[type] ?? 0) + 1

    switch (type) {
      case 'IHDR': {
        expect(data.length).toBe(13)
        width = readUint32BE(data, 0)
        height = readUint32BE(data, 4)
        bitDepth = data[8]
        colorType = data[9]
        compression = data[10]
        filter = data[11]
        interlace = data[12]
        break
      }
      case 'acTL': {
        expect(data.length).toBe(8)
        expect(sawIdat).toBe(false)
        expect(actl).toBeNull()
        actl = {
          numFrames: readUint32BE(data, 0),
          numPlays: readUint32BE(data, 4),
        }
        break
      }
      case 'fcTL': {
        expect(data.length).toBe(26)
        const sequence = readUint32BE(data, 0)
        expect(sequence).toBe(expectedSequence)
        expectedSequence += 1
        sequenceNumbers.push(sequence)
        const frameWidth = readUint32BE(data, 4)
        const frameHeight = readUint32BE(data, 8)
        const x = readUint32BE(data, 12)
        const y = readUint32BE(data, 16)
        const delayNumerator = ((data[20] << 8) | data[21]) >>> 0
        const delayDenominator = ((data[22] << 8) | data[23]) >>> 0
        const disposeOp = data[24]
        const blendOp = data[25]
        expect(frameWidth).toBe(width)
        expect(frameHeight).toBe(height)
        expect(x).toBe(0)
        expect(y).toBe(0)
        expect(delayNumerator).toBeGreaterThan(0)
        expect(delayDenominator).toBeGreaterThan(0)
        expect(disposeOp).toBe(APNG_DISPOSE_OP_NONE)
        expect(blendOp).toBe(APNG_BLEND_OP_SOURCE)
        current = {
          width: frameWidth,
          height: frameHeight,
          x,
          y,
          delayNumerator,
          delayDenominator,
          disposeOp,
          blendOp,
          compressed: [],
          source: null,
        }
        pending.push(current)
        break
      }
      case 'IDAT': {
        expect(sawIdat).toBe(false)
        expect(pending).toHaveLength(1)
        expect(current).not.toBeNull()
        expect(current!.source).toBeNull()
        current!.compressed.push(data.slice())
        current!.source = 'IDAT'
        sawIdat = true
        break
      }
      case 'fdAT': {
        expect(sawIdat).toBe(true)
        expect(data.length).toBeGreaterThan(4)
        const sequence = readUint32BE(data, 0)
        expect(sequence).toBe(expectedSequence)
        expectedSequence += 1
        sequenceNumbers.push(sequence)
        expect(pending.length).toBeGreaterThan(1)
        expect(current).not.toBeNull()
        expect(current!.source).toBeNull()
        current!.compressed.push(data.subarray(4))
        current!.source = 'fdAT'
        break
      }
      case 'IEND': {
        expect(data.length).toBe(0)
        sawIend = true
        break
      }
      default: {
        throw new Error(`Unexpected APNG chunk type ${type}`)
      }
    }
    if (sawIend) {
      break
    }
  }

  expect(sawIend).toBe(true)
  expect(offset).toBe(bytes.length)
  expect(chunks[0]).toBe('IHDR')
  expect(actl).not.toBeNull()
  expect(actl!.numFrames).toBe(pending.length)
  expect(sequenceNumbers).toHaveLength(Math.max(0, pending.length * 2 - 1))
  expect(expectedSequence).toBe(Math.max(0, pending.length * 2 - 1))

  const filterBytes: number[] = []
  const frames: DecodedFrame[] = pending.map((frame) => {
    expect(frame.compressed.length).toBeGreaterThan(0)
    const compressed = new Uint8Array(
      frame.compressed.reduce((sum, part) => sum + part.length, 0),
    )
    let cursor = 0
    for (const part of frame.compressed) {
      compressed.set(part, cursor)
      cursor += part.length
    }
    const raw = new Uint8Array(inflateSync(compressed))
    const stride = 1 + width * 4
    expect(raw.length).toBe(height * stride)
    const rgba = new Uint8Array(width * height * 4)
    for (let y = 0; y < height; y += 1) {
      const rowStart = y * stride
      const rowFilter = raw[rowStart]
      filterBytes.push(rowFilter)
      expect(rowFilter, `row ${y} filter`).toBe(0)
      rgba.set(
        raw.subarray(rowStart + 1, rowStart + stride),
        y * width * 4,
      )
    }
    expect(frame.source).not.toBeNull()
    return {
      width: frame.width,
      height: frame.height,
      x: frame.x,
      y: frame.y,
      delay: {
        numerator: frame.delayNumerator,
        denominator: frame.delayDenominator,
      },
      disposeOp: frame.disposeOp,
      blendOp: frame.blendOp,
      source: frame.source!,
      rgba,
    }
  })

  return {
    width,
    height,
    bitDepth,
    colorType,
    compression,
    filter,
    interlace,
    chunks,
    chunkCounts,
    numFrames: actl!.numFrames,
    numPlays: actl!.numPlays,
    frames,
    sequenceNumbers,
    filterBytes,
  }
}

function gcdBig(left: bigint, right: bigint): bigint {
  let a = left
  let b = right
  while (b !== 0n) {
    const next = a % b
    a = b
    b = next
  }
  return a === 0n ? 1n : a
}

function totalSeconds(
  frames: readonly DecodedFrame[],
): { numerator: bigint; denominator: bigint } {
  let numerator = 0n
  let denominator = 1n
  for (const frame of frames) {
    numerator =
      numerator * BigInt(frame.delay.denominator) +
      BigInt(frame.delay.numerator) * denominator
    denominator *= BigInt(frame.delay.denominator)
    const divisor = gcdBig(numerator, denominator)
    numerator /= divisor
    denominator /= divisor
  }
  return { numerator, denominator }
}

function makeFrame(
  width: number,
  height: number,
  pixel: (x: number, y: number, frameIndex: number) => readonly number[],
  delay: ApngDelay,
  frameIndex = 0,
): ApngRgbaFrame {
  const rgba = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4
      const channels = pixel(x, y, frameIndex)
      expect(channels).toHaveLength(4)
      for (let channel = 0; channel < 4; channel += 1) {
        rgba[offset + channel] = channels[channel]
      }
    }
  }
  return { rgba, width, height, delay }
}

function bytesArray(bytes: Uint8Array): number[] {
  return Array.from(bytes)
}

describe('APNG encoder', () => {
  it('encodes one full RGBA frame with explicit controls and top-left rows', () => {
    const pixels = new Uint8Array([
      255, 0, 0, 255,
      0, 255, 0, 128,
      0, 0, 255, 0,
      10, 20, 30, 64,
      40, 50, 60, 192,
      70, 80, 90, 255,
    ])
    const frame: ApngRgbaFrame = {
      rgba: pixels,
      width: 3,
      height: 2,
      delay: { numerator: 125, denominator: 3 },
    }
    const bytes = encodeApng([frame], { repeat: false })
    const decoded = decodeApng(bytes)

    expect(decoded.width).toBe(3)
    expect(decoded.height).toBe(2)
    expect(decoded.bitDepth).toBe(8)
    expect(decoded.colorType).toBe(6)
    expect(decoded.compression).toBe(0)
    expect(decoded.filter).toBe(0)
    expect(decoded.interlace).toBe(0)
    expect(decoded.chunks).toEqual([
      'IHDR',
      'acTL',
      'fcTL',
      'IDAT',
      'IEND',
    ])
    expect(decoded.chunkCounts).toEqual({
      IHDR: 1,
      acTL: 1,
      fcTL: 1,
      IDAT: 1,
      IEND: 1,
    })
    expect(decoded.numFrames).toBe(1)
    expect(decoded.numPlays).toBe(APNG_NUM_PLAYS_ONCE)
    expect(decoded.sequenceNumbers).toEqual([0])
    expect(decoded.frames).toHaveLength(1)
    const decodedFrame = decoded.frames[0]
    expect(decodedFrame.width).toBe(3)
    expect(decodedFrame.height).toBe(2)
    expect(decodedFrame.x).toBe(0)
    expect(decodedFrame.y).toBe(0)
    expect(decodedFrame.delay).toEqual({ numerator: 1, denominator: 24 })
    expect(decodedFrame.disposeOp).toBe(0)
    expect(decodedFrame.blendOp).toBe(0)
    expect(decodedFrame.source).toBe('IDAT')
    expect(bytesArray(decodedFrame.rgba)).toEqual(bytesArray(pixels))
    expect(decoded.filterBytes).toEqual([0, 0])
  })

  it('encodes multiple full frames with IDAT then fdAT, moving partial alpha and exact timing', () => {
    const width = 4
    const height = 3
    const edges = [1, 2, 3]
    const alphas = [96, 136, 176]
    const delays: ApngDelay[] = [
      { numerator: 250, denominator: 4 },
      { numerator: 125, denominator: 3 },
      { numerator: 1000, denominator: 1 },
    ]
    const frames = edges.map((edge, frameIndex) =>
      makeFrame(
        width,
        height,
        (x, y) => {
          if (x < edge) {
            return [
              (17 * x + 3 * frameIndex) & 0xff,
              (29 * y + 11 * frameIndex) & 0xff,
              (43 * (x + 1) + 7 * y) & 0xff,
              255,
            ]
          }
          if (x === edge) {
            return [
              (211 - 13 * frameIndex) & 0xff,
              (37 + 19 * y) & 0xff,
              (91 + 5 * frameIndex) & 0xff,
              alphas[frameIndex],
            ]
          }
          return [0, 0, 0, 0]
        },
        delays[frameIndex],
        frameIndex,
      ),
    )

    const repeatBytes = encodeApng(frames, { repeat: true })
    const decoded = decodeApng(repeatBytes)
    expect(decoded.chunks).toEqual([
      'IHDR',
      'acTL',
      'fcTL',
      'IDAT',
      'fcTL',
      'fdAT',
      'fcTL',
      'fdAT',
      'IEND',
    ])
    expect(decoded.chunkCounts).toEqual({
      IHDR: 1,
      acTL: 1,
      fcTL: 3,
      IDAT: 1,
      fdAT: 2,
      IEND: 1,
    })
    expect(decoded.numFrames).toBe(3)
    expect(decoded.numPlays).toBe(APNG_NUM_PLAYS_INFINITE)
    expect(decoded.sequenceNumbers).toEqual([0, 1, 2, 3, 4])
    expect(decoded.frames.map((frame) => frame.source)).toEqual([
      'IDAT',
      'fdAT',
      'fdAT',
    ])
    expect(decoded.frames.map((frame) => frame.delay)).toEqual([
      { numerator: 1, denominator: 16 },
      { numerator: 1, denominator: 24 },
      { numerator: 1, denominator: 1 },
    ])
    expect(totalSeconds(decoded.frames)).toEqual({
      numerator: 53n,
      denominator: 48n,
    })
    expect(decoded.filterBytes).toHaveLength(3 * height)
    expect(decoded.filterBytes.every((value) => value === 0)).toBe(true)
    for (let index = 0; index < frames.length; index += 1) {
      const decodedFrame = decoded.frames[index]
      expect(decodedFrame.width).toBe(width)
      expect(decodedFrame.height).toBe(height)
      expect(decodedFrame.disposeOp).toBe(0)
      expect(decodedFrame.blendOp).toBe(0)
      expect(bytesArray(decodedFrame.rgba)).toEqual(
        bytesArray(frames[index].rgba),
      )
    }
    // Asymmetric top-left orientation and moving semi-transparent edge.
    const frameZero = decoded.frames[0].rgba
    expect(bytesArray(frameZero.subarray(0, 4))).toEqual([0, 0, 43, 255])
    expect(bytesArray(frameZero.subarray((height - 1) * width * 4, (height - 1) * width * 4 + 4))).toEqual([
      0, 58, 57, 255,
    ])
    expect(bytesArray(frameZero.subarray(1 * 4, 2 * 4))).toEqual([
      211, 37, 91, 96,
    ])
    expect(bytesArray(decoded.frames[1].rgba.subarray(2 * 4, 3 * 4))).toEqual([
      198, 37, 96, 136,
    ])
    // Previous non-transparent location is replaced by frame one's new state.
    expect(bytesArray(decoded.frames[1].rgba.subarray(1 * 4, 2 * 4))).toEqual([
      20, 11, 86, 255,
    ])

    const onceDecoded = decodeApng(encodeApng(frames, { repeat: false }))
    expect(onceDecoded.numPlays).toBe(APNG_NUM_PLAYS_ONCE)
    expect(onceDecoded.frames.map((frame) => bytesArray(frame.rgba))).toEqual(
      decoded.frames.map((frame) => bytesArray(frame.rgba)),
    )
    expect(apngNumPlays(true)).toBe(0)
    expect(apngNumPlays(false)).toBe(1)
  })

  it('streams a long clip without retaining RGBA buffers and stays bounded', () => {
    const width = 2
    const height = 1
    const frameCount = 240
    const rgba = new Uint8Array(width * height * 4)
    const expected: number[][] = []
    const encoder = new StreamingApngEncoder({
      repeat: true,
      totalFrames: frameCount,
      maxOutputBytes: 512 * 1024,
      onProgress: (completed, total) => {
        expect(total).toBe(frameCount)
        expect(completed).toBeGreaterThan(0)
      },
    })
    for (let index = 0; index < frameCount; index += 1) {
      const pixels = [
        index & 0xff,
        (index * 3) & 0xff,
        (index * 7) & 0xff,
        255,
        255 - (index & 0xff),
        (index * 5) & 0xff,
        (index * 11) & 0xff,
        index & 0xff,
      ]
      rgba.set(pixels)
      expected.push(pixels)
      encoder.push({
        rgba,
        width,
        height,
        delay: { numerator: 125, denominator: 3 },
      })
      // Mutating the caller buffer after push must not change encoded frames:
      // the encoder compressed synchronously and retained no RGBA reference.
      rgba.fill(0xab)
    }
    expect(encoder.stats().frameCount).toBe(frameCount)
    expect(encoder.stats().retainedFrameCount).toBe(frameCount)
    const bytes = encoder.finish()
    expect(bytes.length).toBeLessThanOrEqual(512 * 1024)
    expect(encoder.stats().retainedFrameCount).toBe(0)
    expect(encoder.stats().outputBytes).toBe(bytes.length)
    expect(() => encoder.push({ rgba, width, height, delay: { numerator: 1, denominator: 1 } })).toThrow(
      /after finish/,
    )
    expect(() => encoder.finish()).toThrow(/already finished/)

    const decoded = decodeApng(bytes)
    expect(decoded.numFrames).toBe(frameCount)
    expect(decoded.frames).toHaveLength(frameCount)
    expect(decoded.numPlays).toBe(APNG_NUM_PLAYS_INFINITE)
    expect(decoded.sequenceNumbers).toHaveLength(frameCount * 2 - 1)
    for (let index = 0; index < frameCount; index += 1) {
      expect(bytesArray(decoded.frames[index].rgba)).toEqual(expected[index])
      expect(decoded.frames[index].source).toBe(index === 0 ? 'IDAT' : 'fdAT')
    }
    expect(totalSeconds(decoded.frames)).toEqual({
      numerator: BigInt(frameCount / 24),
      denominator: 1n,
    })
  })
})

describe('APNG rational delays', () => {
  it('reduces millisecond rationals and converts to fcTL seconds', () => {
    expect(normalizeApngDelay({ numerator: 250, denominator: 4 })).toEqual({
      numerator: 125,
      denominator: 2,
    })
    expect(normalizeApngDelay({ numerator: 131070, denominator: 2 })).toEqual({
      numerator: 65535,
      denominator: 1,
    })
    expect(apngSecondsDelay({ numerator: 125, denominator: 3 })).toEqual({
      numerator: 1,
      denominator: 24,
    })
    expect(apngSecondsDelay({ numerator: 250, denominator: 3 })).toEqual({
      numerator: 1,
      denominator: 12,
    })
    expect(apngSecondsDelay({ numerator: 1, denominator: 1 })).toEqual({
      numerator: 1,
      denominator: 1000,
    })
  })

  it('rejects zero, negative, non-integer, oversized and unrepresentable delays', () => {
    const invalidDelays: Array<[unknown, RegExp]> = [
      [{ numerator: 0, denominator: 1 }, /numerator must be a positive integer/],
      [{ numerator: -1, denominator: 2 }, /numerator must be a positive integer/],
      [{ numerator: 1, denominator: 0 }, /denominator must be a positive integer/],
      [{ numerator: 1, denominator: -2 }, /denominator must be a positive integer/],
      [{ numerator: 1.5, denominator: 2 }, /numerator must be a positive integer/],
      [{ numerator: 1, denominator: 2.5 }, /denominator must be a positive integer/],
      [{ numerator: Number.NaN, denominator: 1 }, /numerator must be a positive integer/],
      [{ numerator: 1, denominator: Number.POSITIVE_INFINITY }, /denominator must be a positive integer/],
      [{ numerator: 65536, denominator: 1 }, /exceeding the 16-bit delay limit/],
      [{ numerator: 1, denominator: 65536 }, /exceeding the 16-bit delay limit/],
      [{ numerator: 131072, denominator: 2 }, /exceeding the 16-bit delay limit/],
    ]
    for (const [delay, pattern] of invalidDelays) {
      expect(() => normalizeApngDelay(delay as ApngDelay)).toThrow(pattern)
    }
    expect(MAX_APNG_DELAY_FIELD).toBe(65535)

    const frame = makeFrame(2, 1, () => [1, 2, 3, 4], {
      numerator: 1,
      denominator: 1,
    })
    expect(() =>
      encodeApng([{ ...frame, delay: { numerator: 0, denominator: 1 } }], {
        repeat: true,
      }),
    ).toThrow(/numerator must be a positive integer/)
    expect(() =>
      encodeApng([{ ...frame, delay: { numerator: 1, denominator: 9999 } }], {
        repeat: true,
      }),
    ).toThrow(/unrepresentable in fcTL seconds fields/)
    expect(() => apngSecondsDelay({ numerator: 1, denominator: 9999 })).toThrow(
      /unrepresentable in fcTL seconds fields/,
    )
  })

  it('converts source ticks with a rational speed clock and sample schedule', () => {
    expect(
      apngDelayFromTicks(1, {
        sourceTicksPerSecond: 24,
        speedNumerator: 1,
        speedDenominator: 1,
      }),
    ).toEqual({ numerator: 125, denominator: 3 })
    expect(
      apngDelayFromTicks(1, {
        sourceTicksPerSecond: 24,
        speedNumerator: 3,
        speedDenominator: 4,
      }),
    ).toEqual({ numerator: 500, denominator: 9 })
    expect(
      apngDelayFromTicks(2, {
        sourceTicksPerSecond: 24,
        speedNumerator: 3,
        speedDenominator: 2,
      }),
    ).toEqual({ numerator: 500, denominator: 9 })
    expect(() =>
      apngDelayFromTicks(0, {
        sourceTicksPerSecond: 24,
        speedNumerator: 1,
        speedDenominator: 1,
      }),
    ).toThrow(/positive integer/)
    expect(() =>
      apngDelayFromTicks(1, {
        sourceTicksPerSecond: 24,
        speedNumerator: 0,
        speedDenominator: 1,
      }),
    ).toThrow(/speed numerator must be a positive integer/)

    const clip = { id: 'clip-1', name: 'Walk', endFrame: 4, loop: true, tracks: [] }
    const bounce = gifSampleSchedule(clip, {
      repeat: true,
      speed: 0.75,
      direction: 'bounce',
    })
    expect(bounce.sourceFrames).toEqual([0, 1, 2, 3, 4, 3, 2, 1])
    const bounceDelays = apngFrameDelaysFromSchedule(bounce)
    expect(bounceDelays).toEqual(
      new Array(8).fill({ numerator: 500, denominator: 9 }),
    )
    const bounceSeconds = bounceDelays.map((delay) => apngSecondsDelay(delay))
    expect(
      totalSeconds(
        bounceSeconds.map((delay, index) => ({
          ...bounce.samples[index],
          width: 1,
          height: 1,
          x: 0,
          y: 0,
          disposeOp: 0,
          blendOp: 0,
          source: 'IDAT' as const,
          rgba: new Uint8Array(4),
          delay,
        })),
      ),
    ).toEqual({ numerator: 4n, denominator: 9n })

    const unevenClip = {
      id: 'clip-2',
      name: 'Uneven',
      endFrame: 5,
      loop: true,
      tracks: [],
    }
    const uneven = gifSampleSchedule(unevenClip, {
      repeat: true,
      frameStep: 2,
      speed: 1,
    })
    expect(uneven.sourceFrames).toEqual([0, 2, 4])
    expect(apngFrameDelaysFromSchedule(uneven)).toEqual([
      { numerator: 250, denominator: 3 },
      { numerator: 250, denominator: 3 },
      { numerator: 125, denominator: 3 },
    ])
    expect(() =>
      apngFrameDelaysFromSchedule({ samples: [], clock: bounce.clock }),
    ).toThrow(/must not be empty/)
    expect(() =>
      apngFrameDelaysFromSchedule({
        samples: [
          {
            sourceFrame: 0,
            startTicks: 1,
            holdTicks: 1,
            startSeconds: 0,
            durationSeconds: 1 / 24,
          },
        ],
        clock: bounce.clock,
      }),
    ).toThrow(/not monotone in presentation ticks/)
    expect(() =>
      apngFrameDelaysFromSchedule({
        samples: bounce.samples,
        clock: { ...bounce.clock, totalTicks: 999 },
      }),
    ).toThrow(/does not match summed holds/)
  })
})

describe('APNG validation, cancellation and helpers', () => {
  const validFrame = (): ApngRgbaFrame =>
    makeFrame(2, 2, (x, y) => [x, y, x + y, 255], {
      numerator: 125,
      denominator: 3,
    })

  it('rejects empty frames, malformed dimensions, byte lengths and mismatched frames', () => {
    expect(() => encodeApng([], { repeat: true })).toThrow(/without frames/)
    expect(() =>
      encodeApng([], { repeat: true }),
    ).toThrow(/without frames/)
    const emptyEncoder = new StreamingApngEncoder({ repeat: true })
    expect(() => emptyEncoder.finish()).toThrow(/without frames/)

    const badDimensions: Array<[number, number]> = [
      [0, 2],
      [-1, 2],
      [2, 0],
      [2, -1],
      [1.5, 2],
      [2, 1.5],
      [1025, 1],
      [1, 1025],
      [Number.NaN, 2],
      [2, Number.POSITIVE_INFINITY],
    ]
    for (const [width, height] of badDimensions) {
      expect(() =>
        encodeApng(
          [
            {
              rgba: new Uint8Array(0),
              width,
              height,
              delay: { numerator: 1, denominator: 1 },
            },
          ],
          { repeat: true },
        ),
      ).toThrow(/APNG (width|height) must be an integer/)
    }
    expect(MAX_APNG_DIMENSION).toBe(1024)
    expect(MAX_APNG_PIXELS_PER_FRAME).toBe(1024 * 1024)

    expect(() =>
      encodeApng(
        [
          {
            rgba: new Uint8Array(5 * 4 * 4),
            width: 5,
            height: 4,
            delay: { numerator: 1, denominator: 1 },
          },
        ],
        { repeat: true, maxPixelsPerFrame: 19 },
      ),
    ).toThrow(/exceeding the 19-pixel per-frame limit/)
    expect(() =>
      encodeApng([validFrame()], { repeat: true, maxPixelsPerFrame: 0 }),
    ).toThrow(/max pixels per frame must be an integer/)
    expect(() =>
      encodeApng([validFrame()], {
        repeat: true,
        maxPixelsPerFrame: MAX_APNG_PIXELS_PER_FRAME + 1,
      }),
    ).toThrow(/max pixels per frame must be an integer/)

    expect(() =>
      encodeApng(
        [
          {
            rgba: new Uint8Array(23),
            width: 3,
            height: 2,
            delay: { numerator: 1, denominator: 1 },
          },
        ],
        { repeat: true },
      ),
    ).toThrow(/RGBA buffer length 23 does not match 3 x 2 \(24 bytes\)/)
    expect(() =>
      encodeApng(
        [
          {
            rgba: new Uint8Array(25),
            width: 3,
            height: 2,
            delay: { numerator: 1, denominator: 1 },
          },
        ],
        { repeat: true },
      ),
    ).toThrow(/RGBA buffer length 25 does not match 3 x 2/)
    expect(() =>
      encodeApng(
        [
          {
            rgba: [0, 0, 0, 0] as unknown as Uint8Array,
            width: 1,
            height: 1,
            delay: { numerator: 1, denominator: 1 },
          },
        ],
        { repeat: true },
      ),
    ).toThrow(/rgba must be a Uint8Array/)

    const first = makeFrame(2, 2, () => [1, 2, 3, 255], {
      numerator: 1,
      denominator: 1,
    })
    const mismatched = makeFrame(2, 1, () => [1, 2, 3, 255], {
      numerator: 1,
      denominator: 1,
    })
    expect(() => encodeApng([first, mismatched], { repeat: true })).toThrow(
      /share the same dimensions; expected 2 x 2, received 2 x 1/,
    )
  })

  it('rejects invalid limits, progress, options and oversized jobs', () => {
    expect(() =>
      encodeApng([validFrame()], null as unknown as ApngEncodeOptions),
    ).toThrow(/options must be provided/)
    expect(() =>
      encodeApng([validFrame()], {} as unknown as ApngEncodeOptions),
    ).toThrow(/repeat setting must be explicitly true or false/)
    expect(() =>
      encodeApng([validFrame()], {
        repeat: 'yes' as unknown as boolean,
      }),
    ).toThrow(/repeat setting must be explicitly true or false/)
    expect(() =>
      encodeApng([validFrame()], {
        repeat: true,
        totalFrames: 2,
      }),
    ).toThrow(/expected totalFrames 2 to match the 1 supplied frames/)
    expect(() =>
      encodeApng([validFrame()], {
        repeat: true,
        totalFrames: 1.5,
      }),
    ).toThrow(/expected totalFrames 1.5 to match the 1 supplied frames/)
    expect(() =>
      new StreamingApngEncoder({
        repeat: true,
        totalFrames: 1.5,
      }),
    ).toThrow(/total frames must be a positive integer/)
    expect(() =>
      encodeApng(
        [
          {
            rgba: new Uint8Array(4),
            width: 1,
            height: 1,
            delay: { numerator: 1, denominator: 1 },
          },
        ],
        {
          repeat: true,
          onProgress: 'nope' as unknown as ApngEncodeOptions['onProgress'],
        },
      ),
    ).toThrow(/progress callback must be a function/)
    expect(() =>
      encodeApng([validFrame()], {
        repeat: true,
        maxFrames: 0,
      }),
    ).toThrow(/max frames must be an integer from 1/)
    expect(() =>
      encodeApng([validFrame()], {
        repeat: true,
        maxFrames: 1.5,
      }),
    ).toThrow(/max frames must be an integer from 1/)
    expect(() =>
      encodeApng([validFrame()], {
        repeat: true,
        maxFrames: MAX_APNG_FRAMES + 1,
      }),
    ).toThrow(/max frames must be an integer from 1/)
    expect(() =>
      encodeApng([validFrame(), validFrame()], {
        repeat: true,
        maxFrames: 1,
      }),
    ).toThrow(/exceeds the configured maximum of 1/)
    expect(() =>
      encodeApng([validFrame()], {
        repeat: true,
        maxOutputBytes: 100,
      }),
    ).toThrow(/must be at least 116/)
    expect(() =>
      encodeApng([validFrame()], {
        repeat: true,
        maxOutputBytes: 0,
      }),
    ).toThrow(/max output bytes must be an integer/)
    expect(() =>
      encodeApng([validFrame()], {
        repeat: true,
        maxOutputBytes: 116,
      }),
    ).toThrow(/exceeding the 116-byte output limit/)
    expect(() =>
      encodeApng([validFrame()], {
        repeat: true,
        maxFrameChunkBytes: 1,
      }),
    ).toThrow(/exceeding the 1-byte chunk limit/)
    expect(() =>
      encodeApng([validFrame()], {
        repeat: true,
        maxFrameChunkBytes: 0,
      }),
    ).toThrow(/max frame chunk bytes must be an integer/)
    expect(() =>
      encodeApng([validFrame()], {
        repeat: true,
        compressionLevel: 10,
      }),
    ).toThrow(/compression level must be an integer from 0 to 9/)
    expect(() =>
      encodeApng([validFrame()], {
        repeat: true,
        compressionLevel: 1.5,
      }),
    ).toThrow(/compression level must be an integer from 0 to 9/)
    expect(() =>
      encodeApng([validFrame()], {
        repeat: true,
        compressionLevel: -1,
      }),
    ).toThrow(/compression level must be an integer from 0 to 9/)

    const shortEncoder = new StreamingApngEncoder({
      repeat: true,
      totalFrames: 2,
    })
    shortEncoder.push(validFrame())
    expect(() => shortEncoder.finish()).toThrow(/expected 2 frames, received 1/)
    shortEncoder.cancel()
  })

  it('checks abort before start, between frames and during async iteration', async () => {
    const frame = validFrame()
    const preAborted = new AbortController()
    preAborted.abort()
    let preError: unknown
    try {
      encodeApng([frame], { repeat: true, signal: preAborted.signal })
    } catch (error) {
      preError = error
    }
    expect((preError as Error).name).toBe('AbortError')
    expect((preError as Error).message).toMatch(/cancelled/)
    expect(() => new StreamingApngEncoder({ repeat: true, signal: preAborted.signal })).toThrow(
      /cancelled/,
    )

    const progressController = new AbortController()
    const progress: Array<[number, number | null]> = []
    const encoder = new StreamingApngEncoder({
      repeat: true,
      signal: progressController.signal,
      totalFrames: 2,
      onProgress: (completed, total) => {
        progress.push([completed, total])
        if (completed === 1) {
          progressController.abort()
        }
      },
    })
    encoder.push(frame)
    expect(progress).toEqual([[1, 2]])
    expect(encoder.stats().retainedFrameCount).toBe(1)
    let pushError: unknown
    try {
      encoder.push(frame)
    } catch (error) {
      pushError = error
    }
    expect((pushError as Error).name).toBe('AbortError')
    expect(encoder.stats().retainedFrameCount).toBe(0)
    let finishError: unknown
    try {
      encoder.finish()
    } catch (error) {
      finishError = error
    }
    expect((finishError as Error).name).toBe('AbortError')

    const arrayController = new AbortController()
    let arrayError: unknown
    try {
      encodeApng([frame, frame, frame], {
        repeat: true,
        signal: arrayController.signal,
        onProgress: (completed) => {
          if (completed === 1) {
            arrayController.abort()
          }
        },
      })
    } catch (error) {
      arrayError = error
    }
    expect((arrayError as Error).name).toBe('AbortError')
    expect((arrayError as Error).message).toMatch(/cancelled/)

    const asyncController = new AbortController()
    let pulls = 0
    let closed = false
    const source = {
      async *[Symbol.asyncIterator](): AsyncGenerator<ApngRgbaFrame> {
        try {
          for (let index = 0; index < 5; index += 1) {
            pulls += 1
            yield makeFrame(2, 2, () => [index, 2, 3, 4], {
              numerator: 125,
              denominator: 3,
            })
          }
        } finally {
          closed = true
        }
      },
    }
    let asyncError: unknown
    try {
      await encodeApngAsync(source, {
        repeat: true,
        signal: asyncController.signal,
        totalFrames: 5,
        onProgress: (completed) => {
          if (completed === 1) {
            asyncController.abort()
          }
        },
      })
    } catch (error) {
      asyncError = error
    }
    expect((asyncError as Error).name).toBe('AbortError')
    expect(pulls).toBe(1)
    expect(closed).toBe(true)

    const seen: Array<[number, number | null]> = []
    const asyncBytes = await encodeApngAsync([frame, frame], {
      repeat: true,
      onProgress: (completed, total) => {
        seen.push([completed, total])
      },
    })
    expect(seen).toEqual([
      [1, 2],
      [2, 2],
    ])
    expect(decodeApng(asyncBytes).frames).toHaveLength(2)

    const syncSource = {
      *[Symbol.iterator](): Generator<ApngRgbaFrame> {
        yield frame
        yield frame
      },
    }
    expect(
      decodeApng(await encodeApngAsync(syncSource, { repeat: true })).frames,
    ).toHaveLength(2)
  })

  it('exposes APNG format helpers and sanitized filenames', () => {
    expect(APNG_MIME_TYPE).toBe('image/apng')
    expect(APNG_FILE_EXTENSION).toBe('.apng')
    expect(apngMimeType()).toBe('image/apng')
    expect(apngFileExtension()).toBe('.apng')
    expect(apngFileFormat()).toEqual({
      mimeType: 'image/apng',
      extension: '.apng',
    })
    expect(apngExportFileName('Storefront', 'Walk Cycle')).toBe(
      'Storefront-Walk Cycle.apng',
    )
    expect(apngExportFileName('  ../my:project  ', '...')).toBe(
      '-my-project-clip.apng',
    )
    expect(apngExportFileName('   ', '   ')).toBe('project-clip.apng')
    expect(apngExportFileName('a/b\\c', 'd:e*f?g"h<i>j|k')).toBe(
      'a-b-c-d-e-f-g-h-i-j-k.apng',
    )
  })
})
