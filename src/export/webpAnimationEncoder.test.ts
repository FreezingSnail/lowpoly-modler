/**
 * Animated WebP adapter/muxer tests (lowpoly-modler-fl8.22).
 *
 * Fixtures are tiny real 2×2 static WebP files generated locally with the
 * installed `cwebp` tool and embedded as base64 constants; no downloads.
 * Core assertions use an independent RIFF/ANMF parser in this file so the
 * container bytes are checked without trusting the production parser.
 * No system binary is required for these tests.
 */

import { describe, expect, it } from 'vitest'
import {
  AnimatedWebpMuxer,
  DEFAULT_WEBP_ANIMATION_LIMITS,
  MAX_WEBP_FRAME_DURATION_MS,
  WEBP_ANIMATION_EXTENSION,
  WEBP_ANIMATION_MIME_TYPE,
  createCanvasWebpStaticEncoder,
  encodeWebpAnimation,
  muxAnimatedWebp,
  parseStaticWebp,
  probeWebpAnimationCapability,
  requireWebpAnimationSupport,
  resolveWebpAnimationLimits,
  webpScheduleDurations,
  type WebpAnimationSchedule,
  type WebpCanvas,
  type WebpCanvas2DContext,
  type WebpCanvasHost,
  type WebpCanvasImageData,
  type WebpStaticFrameEncoder,
  type WebpStaticFrameInput,
} from './webpAnimationEncoder'

function base64Bytes(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, 'base64'))
}

// 2×2 lossy WebP with alpha (VP8X + ALPH + VP8), generated with `cwebp -q 80`.
const FRAME_A_LOSSY_ALPHA = base64Bytes(
  'UklGRmYAAABXRUJQVlA4WAoAAAAQAAAAAQAAAQAAQUxQSAUAAAAA/4AA/wBWUDggOgAAADACAJ0BKgIAAgABQCYloAJ0ugH4AAMg8b+AAP772OT6f22/yTsR1bcJNP3/yC9W+bbt/8Qz0epjAAA=',
)
const FRAME_B_LOSSY_ALPHA = base64Bytes(
  'UklGRmIAAABXRUJQVlA4WAoAAAAQAAAAAQAAAQAAQUxQSAUAAAAA/4AA/wBWUDggNgAAAPABAJ0BKgIAAgABQCYloAJ0ugADCQb9SAD+/fbSgyrZ7Owd2v75/+LQ60OtDR1832PZjgAAAA==',
)
// 2×2 lossless WebP with alpha (simple VP8L), generated with `cwebp -lossless`.
const FRAME_A_LOSSLESS_ALPHA = base64Bytes(
  'UklGRjQAAABXRUJQVlA4TCcAAAAvAUAAEB8w/wKCIv9HExAU+T+agKDouuUC7KaCmrYNWPwmHRH9jwMA',
)
const FRAME_B_LOSSLESS_ALPHA = base64Bytes(
  'UklGRi4AAABXRUJQVlA4TCEAAAAvAUAAEB8gEEjaH3qN+Q8BQdF1ywV4GsgGKFOFWUT/4wMA',
)
// 2×2 opaque lossless WebP frames (simple VP8L, alpha bit 0).
const FRAME_A_OPAQUE = base64Bytes(
  'UklGRiwAAABXRUJQVlA4TB8AAAAvAUAAAB8gEEjeHzqN+RcQFPwf3fxHZA/gBgwR/Q8BAA==',
)
const FRAME_B_OPAQUE = base64Bytes(
  'UklGRiYAAABXRUJQVlA4TBkAAAAvAUAAAB8gEEjaH3qN+Y/5D44CF2iI6H8EAA==',
)

const ALPHA_RGBA = new Uint8Array([
  255, 0, 0, 255,
  0, 255, 0, 128,
  0, 0, 255, 64,
  255, 255, 255, 0,
])

// ---------------------------------------------------------------------------
// Independent RIFF parser used only by tests
// ---------------------------------------------------------------------------

function u16(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8)
}

function u24(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16)
}

function u32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  )
}

function fourcc(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  )
}

interface RawChunk {
  readonly fourcc: string
  readonly payload: Uint8Array
}

function independentChunks(bytes: Uint8Array, start = 0, end = bytes.length): RawChunk[] {
  const chunks: RawChunk[] = []
  let offset = start
  while (offset < end) {
    const id = fourcc(bytes, offset)
    const size = u32(bytes, offset + 4)
    const dataStart = offset + 8
    if (dataStart + size > end) {
      throw new Error(`truncated chunk ${id}`)
    }
    chunks.push({
      fourcc: id,
      payload: bytes.subarray(dataStart, dataStart + size),
    })
    offset = dataStart + size + (size & 1)
  }
  expect(offset).toBe(end)
  return chunks
}

function independentRiff(bytes: Uint8Array): RawChunk[] {
  expect(fourcc(bytes, 0)).toBe('RIFF')
  expect(u32(bytes, 4)).toBe(bytes.length - 8)
  expect(fourcc(bytes, 8)).toBe('WEBP')
  return independentChunks(bytes, 12)
}

interface ParsedAnmf {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly durationMs: number
  readonly flagsByte: number
  readonly disposalBit: number
  readonly blendBit: number
  readonly chunks: readonly RawChunk[]
}

interface ParsedAnimation {
  readonly flagsByte: number
  readonly canvasWidth: number
  readonly canvasHeight: number
  readonly backgroundBytes: readonly number[]
  readonly loopCount: number
  readonly frames: readonly ParsedAnmf[]
}

function independentParseAnimation(bytes: Uint8Array): ParsedAnimation {
  const top = independentRiff(bytes)
  const ids = top.map((chunk) => chunk.fourcc)
  expect(ids[0]).toBe('VP8X')
  expect(ids[1]).toBe('ANIM')
  expect(ids.slice(2).every((id) => id === 'ANMF')).toBe(true)
  const vp8x = top[0].payload
  expect(vp8x.length).toBe(10)
  const anim = top[1].payload
  expect(anim.length).toBe(6)
  const frames: ParsedAnmf[] = []
  for (const chunk of top.slice(2)) {
    const payload = chunk.payload
    expect(payload.length).toBeGreaterThanOrEqual(16)
    const flagsByte = payload[15]
    frames.push({
      x: u24(payload, 0) * 2,
      y: u24(payload, 3) * 2,
      width: u24(payload, 6) + 1,
      height: u24(payload, 9) + 1,
      durationMs: u24(payload, 12),
      flagsByte,
      disposalBit: flagsByte & 0x01,
      blendBit: (flagsByte & 0x02) >>> 1,
      chunks: independentChunks(payload, 16, payload.length),
    })
  }
  return {
    flagsByte: vp8x[0],
    canvasWidth: u24(vp8x, 4) + 1,
    canvasHeight: u24(vp8x, 7) + 1,
    backgroundBytes: Array.from(anim.subarray(0, 4)),
    loopCount: u16(anim, 4),
    frames,
  }
}

function expectedImageChunks(staticWebp: Uint8Array): RawChunk[] {
  return independentRiff(staticWebp).filter(
    (chunk) =>
      chunk.fourcc === 'ALPH' ||
      chunk.fourcc === 'VP8 ' ||
      chunk.fourcc === 'VP8L',
  )
}

function chunkPayloads(chunks: readonly RawChunk[]): {
  fourcc: string
  payload: number[]
}[] {
  return chunks.map((chunk) => ({
    fourcc: chunk.fourcc,
    payload: Array.from(chunk.payload),
  }))
}

function scheduleOf(
  holds: readonly number[],
  overrides: Partial<WebpAnimationSchedule> = {},
): WebpAnimationSchedule {
  let cursor = 0
  const samples = holds.map((holdTicks, index) => {
    const sample = { sourceFrame: index, startTicks: cursor, holdTicks }
    cursor += holdTicks
    return sample
  })
  return {
    samples,
    clock: {
      sourceTicksPerSecond: 24,
      speedNumerator: 1,
      speedDenominator: 1,
    },
    repeat: true,
    ...overrides,
  }
}

interface FakeCanvasState extends WebpCanvas {
  image: WebpCanvasImageData | null
  requests: { method: string; type: string; quality: number }[]
}

function makeFakeCanvas(
  handler: (
    canvas: FakeCanvasState,
    type: string,
    quality: number,
  ) => Blob | null | Promise<Blob | null>,
  options: {
    readonly useConvertToBlob?: boolean
    /** Pass null explicitly to simulate a missing 2D context. */
    readonly context?: WebpCanvas2DContext | null
  } = {},
): WebpCanvasHost & { canvases: FakeCanvasState[] } {
  const canvases: FakeCanvasState[] = []
  const useConvertToBlob = options.useConvertToBlob === true
  const contexts = 'context' in options ? options.context : undefined
  return {
    canvases,
    createCanvas(width: number, height: number): WebpCanvas | null {
      const canvas: FakeCanvasState = {
        width,
        height,
        image: null,
        requests: [],
        getContext(contextId: '2d'): WebpCanvas2DContext | null {
          if (contextId !== '2d') return null
          if (contexts === null) return null
          if (contexts !== undefined) return contexts
          return {
            putImageData: (imageData: WebpCanvasImageData) => {
              canvas.image = imageData
            },
          }
        },
      }
      if (useConvertToBlob) {
        canvas.convertToBlob = (request?: {
          type?: string
          quality?: number
        }): Promise<Blob> => {
          const type = request?.type ?? 'image/png'
          const quality = request?.quality ?? 0.92
          canvas.requests.push({ method: 'convertToBlob', type, quality })
          return Promise.resolve(handler(canvas, type, quality)).then(
            (blob) => {
              if (blob === null) throw new Error('no blob')
              return blob
            },
          )
        }
      } else {
        canvas.toBlob = (
          callback: (blob: Blob | null) => void,
          type?: string,
          quality?: number,
        ): void => {
          const resolvedType = type ?? 'image/png'
          const resolvedQuality = quality ?? 0.92
          canvas.requests.push({
            method: 'toBlob',
            type: resolvedType,
            quality: resolvedQuality,
          })
          void Promise.resolve(
            handler(canvas, resolvedType, resolvedQuality),
          ).then((blob) => callback(blob))
        }
      }
      canvases.push(canvas)
      return canvas
    },
    createImageData(
      data: Uint8ClampedArray,
      width: number,
      height: number,
    ): WebpCanvasImageData {
      return { data, width, height }
    },
  }
}

function fakeBlob(bytes: Uint8Array, type: string): Blob {
  return new Blob([new Uint8Array(bytes)], { type })
}

function captureValue(
  width: number,
  height: number,
  seed = 0,
): Uint8Array {
  const bytes = new Uint8Array(width * height * 4)
  for (let offset = 0; offset < bytes.length; offset += 4) {
    bytes[offset] = (seed * 37 + offset) & 0xff
    bytes[offset + 1] = (seed * 53 + offset + 1) & 0xff
    bytes[offset + 2] = (seed * 71 + offset + 2) & 0xff
    bytes[offset + 3] = 255
  }
  return bytes
}

interface RecordingEncoder extends WebpStaticFrameEncoder {
  readonly calls: WebpStaticFrameInput[]
}

function recordingEncoder(
  produce: (input: WebpStaticFrameInput, index: number) => Uint8Array,
  alphaSupported?: boolean,
): RecordingEncoder {
  const calls: WebpStaticFrameInput[] = []
  return {
    id: 'recording-webp',
    ...(alphaSupported === undefined ? {} : { alphaSupported }),
    calls,
    encode(input: WebpStaticFrameInput): Uint8Array {
      calls.push({
        ...input,
        rgba: input.rgba.slice(),
      })
      return produce(input, calls.length - 1)
    },
  }
}

// ---------------------------------------------------------------------------
// Schedule quantization
// ---------------------------------------------------------------------------

describe('webpScheduleDurations', () => {
  it('quantizes cumulative 24 fps boundaries so 24 frames total exactly 1000 ms', () => {
    const schedule = scheduleOf(Array.from({ length: 24 }, () => 1))
    const { durationsMs, totalDurationMs } = webpScheduleDurations(schedule)
    expect(durationsMs).toHaveLength(24)
    expect(durationsMs.every((value) => value === 41 || value === 42)).toBe(true)
    expect(durationsMs.reduce((sum, value) => sum + value, 0)).toBe(1000)
    expect(totalDurationMs).toBe(1000)
    // Explicit cumulative boundary differences: 42,42,41,42,41,42,...
    const expected: number[] = []
    let previous = 0
    for (let index = 1; index <= 24; index += 1) {
      const boundary = Math.round((index * 1000) / 24)
      expected.push(boundary - previous)
      previous = boundary
    }
    expect(durationsMs).toEqual(expected)
  })

  it('uses exact rational speed scaling without cumulative drift', () => {
    const schedule = scheduleOf(
      Array.from({ length: 24 }, () => 1),
      {
        clock: {
          sourceTicksPerSecond: 24,
          speedNumerator: 3,
          speedDenominator: 4,
        },
      },
    )
    const { durationsMs, totalDurationMs } = webpScheduleDurations(schedule)
    expect(totalDurationMs).toBe(Math.round((24 * 1000 * 4) / (24 * 3)))
    expect(totalDurationMs).toBe(1333)
    expect(durationsMs.reduce((sum, value) => sum + value, 0)).toBe(1333)
    expect(durationsMs.every((value) => value >= 1)).toBe(true)
  })

  it('supports uneven holds and reverse-order source indices on presentation ticks', () => {
    const schedule: WebpAnimationSchedule = {
      samples: [
        { sourceFrame: 5, startTicks: 0, holdTicks: 2 },
        { sourceFrame: 4, startTicks: 2, holdTicks: 1 },
        { sourceFrame: 3, startTicks: 3, holdTicks: 3 },
      ],
      clock: {
        sourceTicksPerSecond: 24,
        speedNumerator: 1,
        speedDenominator: 1,
      },
    }
    const { durationsMs, totalDurationMs } = webpScheduleDurations(schedule)
    expect(durationsMs).toEqual([
      Math.round(2000 / 24),
      Math.round(3000 / 24) - Math.round(2000 / 24),
      Math.round(6000 / 24) - Math.round(3000 / 24),
    ])
    expect(totalDurationMs).toBe(Math.round(6000 / 24))
  })

  it('rejects empty schedules, invalid clocks and non-monotone samples', () => {
    expect(() =>
      webpScheduleDurations({
        samples: [],
        clock: {
          sourceTicksPerSecond: 24,
          speedNumerator: 1,
          speedDenominator: 1,
        },
      }),
    ).toThrow(/at least one scheduled sample/)
    expect(() =>
      webpScheduleDurations({
        samples: [{ startTicks: 0, holdTicks: 1 }],
        clock: {
          sourceTicksPerSecond: 0,
          speedNumerator: 1,
          speedDenominator: 1,
        },
      }),
    ).toThrow(/presentation clock/)
    expect(() =>
      webpScheduleDurations({
        samples: [
          { sourceFrame: 0, startTicks: 0, holdTicks: 1 },
          { sourceFrame: 1, startTicks: 3, holdTicks: 1 },
        ],
        clock: {
          sourceTicksPerSecond: 24,
          speedNumerator: 1,
          speedDenominator: 1,
        },
      }),
    ).toThrow(/not monotone/)
    expect(() =>
      webpScheduleDurations({
        samples: [
          { sourceFrame: 0, startTicks: 0, holdTicks: 1 },
          { sourceFrame: 1, startTicks: 1, holdTicks: 0 },
        ],
        clock: {
          sourceTicksPerSecond: 24,
          speedNumerator: 1,
          speedDenominator: 1,
        },
      }),
    ).toThrow(/positive hold/)
  })

  it('rejects unrepresentable zero-ms frames and 24-bit duration overflow', () => {
    expect(() =>
      webpScheduleDurations({
        samples: [{ sourceFrame: 0, startTicks: 0, holdTicks: 1 }],
        clock: {
          sourceTicksPerSecond: 1,
          speedNumerator: 100000,
          speedDenominator: 1,
        },
      }),
    ).toThrow(/unrepresentable/)
    expect(() =>
      webpScheduleDurations({
        samples: [{ sourceFrame: 0, startTicks: 0, holdTicks: 20000000 }],
        clock: {
          sourceTicksPerSecond: 1,
          speedNumerator: 1,
          speedDenominator: 1,
        },
      }),
    ).toThrow(new RegExp(`24-bit ANMF limit|${MAX_WEBP_FRAME_DURATION_MS}`))
  })
})

// ---------------------------------------------------------------------------
// Static parser
// ---------------------------------------------------------------------------

describe('parseStaticWebp', () => {
  it('parses lossy alpha (VP8X + ALPH + VP8) and lossless alpha (VP8L) fixtures', () => {
    const lossy = parseStaticWebp(FRAME_A_LOSSY_ALPHA)
    expect(lossy).toMatchObject({
      width: 2,
      height: 2,
      hasAlpha: true,
      format: 'VP8',
    })
    expect(lossy.imageChunks.map((chunk) => chunk.fourcc)).toEqual([
      'ALPH',
      'VP8 ',
    ])
    const lossless = parseStaticWebp(FRAME_A_LOSSLESS_ALPHA)
    expect(lossless).toMatchObject({
      width: 2,
      height: 2,
      hasAlpha: true,
      format: 'VP8L',
    })
    expect(lossless.imageChunks.map((chunk) => chunk.fourcc)).toEqual(['VP8L'])
    const opaque = parseStaticWebp(FRAME_A_OPAQUE)
    expect(opaque).toMatchObject({
      width: 2,
      height: 2,
      hasAlpha: false,
      format: 'VP8L',
    })
  })

  it('does not mutate the input static bytes', () => {
    for (const fixture of [
      FRAME_A_LOSSY_ALPHA,
      FRAME_B_LOSSY_ALPHA,
      FRAME_A_LOSSLESS_ALPHA,
      FRAME_B_OPAQUE,
    ]) {
      const copy = fixture.slice()
      parseStaticWebp(fixture)
      expect(Array.from(fixture)).toEqual(Array.from(copy))
    }
  })

  it('rejects malformed, truncated, non-WebP and animated inputs', () => {
    expect(() => parseStaticWebp(new Uint8Array([1, 2, 3]))).toThrow(
      /too short|RIFF/,
    )
    expect(() => parseStaticWebp(new Uint8Array(40))).toThrow(/RIFF/)
    const pngLike = new Uint8Array(40)
    pngLike.set([0x89, 0x50, 0x4e, 0x47], 0)
    expect(() => parseStaticWebp(pngLike)).toThrow(/RIFF/)
    expect(() => parseStaticWebp(FRAME_A_LOSSLESS_ALPHA.slice(0, 30))).toThrow(
      /Static WebP/,
    )
    const badRiffSize = FRAME_A_LOSSLESS_ALPHA.slice()
    badRiffSize[4] = (badRiffSize[4] + 2) & 0xff
    expect(() => parseStaticWebp(badRiffSize)).toThrow(/RIFF size/)
    const badForm = FRAME_A_LOSSLESS_ALPHA.slice()
    badForm[8] = 0x58
    expect(() => parseStaticWebp(badForm)).toThrow(/form type/)
    const badVp8l = FRAME_A_LOSSLESS_ALPHA.slice()
    badVp8l[20] = 0x00
    expect(() => parseStaticWebp(badVp8l)).toThrow(/VP8L signature/)
    const animated = muxAnimatedWebp({
      width: 2,
      height: 2,
      frames: [
        { webp: FRAME_A_LOSSLESS_ALPHA, durationMs: 40 },
        { webp: FRAME_B_LOSSLESS_ALPHA, durationMs: 40 },
      ],
    })
    expect(() => parseStaticWebp(animated)).toThrow(/animation|VP8X/)
  })
})

// ---------------------------------------------------------------------------
// Muxer structure and flags
// ---------------------------------------------------------------------------

describe('AnimatedWebpMuxer / muxAnimatedWebp', () => {
  it('writes VP8X animation+alpha flags, canvas size, ANIM background, loop, ANMF timing and payloads', () => {
    const framesA = expectedImageChunks(FRAME_A_LOSSY_ALPHA)
    const framesB = expectedImageChunks(FRAME_B_LOSSY_ALPHA)
    const inputA = FRAME_A_LOSSY_ALPHA.slice()
    const inputB = FRAME_B_LOSSY_ALPHA.slice()
    const bytes = muxAnimatedWebp({
      width: 2,
      height: 2,
      frames: [
        { webp: FRAME_A_LOSSY_ALPHA, durationMs: 42 },
        { webp: FRAME_B_LOSSY_ALPHA, durationMs: 41 },
      ],
      repeat: true,
      transparent: true,
      background: [10, 20, 30, 255],
      disposal: 'background',
      blend: 'source',
    })
    expect(fourcc(bytes, 0)).toBe('RIFF')
    expect(fourcc(bytes, 8)).toBe('WEBP')
    const parsed = independentParseAnimation(bytes)
    expect(parsed.flagsByte).toBe(0x12)
    expect(parsed.flagsByte & 0x02).toBe(0x02)
    expect(parsed.flagsByte & 0x10).toBe(0x10)
    expect(parsed.canvasWidth).toBe(2)
    expect(parsed.canvasHeight).toBe(2)
    // Background is stored in BGRA little-endian order.
    expect(parsed.backgroundBytes).toEqual([30, 20, 10, 255])
    expect(parsed.loopCount).toBe(0)
    expect(parsed.frames).toHaveLength(2)
    expect(parsed.frames.map((frame) => frame.width)).toEqual([2, 2])
    expect(parsed.frames.map((frame) => frame.height)).toEqual([2, 2])
    expect(parsed.frames.map((frame) => frame.x)).toEqual([0, 0])
    expect(parsed.frames.map((frame) => frame.y)).toEqual([0, 0])
    expect(parsed.frames.map((frame) => frame.durationMs)).toEqual([42, 41])
    expect(
      parsed.frames.reduce((sum, frame) => sum + frame.durationMs, 0),
    ).toBe(83)
    expect(parsed.frames.map((frame) => frame.flagsByte)).toEqual([0x03, 0x03])
    expect(parsed.frames.map((frame) => frame.disposalBit)).toEqual([1, 1])
    expect(parsed.frames.map((frame) => frame.blendBit)).toEqual([1, 1])
    expect(chunkPayloads(parsed.frames[0].chunks)).toEqual(
      chunkPayloads(framesA),
    )
    expect(chunkPayloads(parsed.frames[1].chunks)).toEqual(
      chunkPayloads(framesB),
    )
    expect(parsed.frames[0].chunks.map((chunk) => chunk.fourcc)).toEqual([
      'ALPH',
      'VP8 ',
    ])
    // Input static files are unchanged.
    expect(Array.from(FRAME_A_LOSSY_ALPHA)).toEqual(Array.from(inputA))
    expect(Array.from(FRAME_B_LOSSY_ALPHA)).toEqual(Array.from(inputB))
  })

  it('writes loop 1 for play-once and explicit disposal/blend flag bytes', () => {
    const once = muxAnimatedWebp({
      width: 2,
      height: 2,
      frames: [
        {
          webp: FRAME_A_LOSSLESS_ALPHA,
          durationMs: 100,
          disposal: 'none',
          blend: 'over',
        },
        {
          webp: FRAME_B_LOSSLESS_ALPHA,
          durationMs: 125,
          disposal: 'background',
          blend: 'over',
        },
        {
          webp: FRAME_A_LOSSLESS_ALPHA,
          durationMs: 250,
          disposal: 'none',
          blend: 'source',
        },
      ],
      repeat: false,
      transparent: true,
    })
    const parsed = independentParseAnimation(once)
    expect(parsed.loopCount).toBe(1)
    expect(parsed.frames.map((frame) => frame.durationMs)).toEqual([
      100, 125, 250,
    ])
    expect(parsed.frames.map((frame) => frame.disposalBit)).toEqual([0, 1, 0])
    expect(parsed.frames.map((frame) => frame.blendBit)).toEqual([0, 0, 1])
    expect(parsed.frames.map((frame) => frame.flagsByte)).toEqual([0x00, 0x01, 0x02])
  })

  it('sets the alpha flag from transparency or alpha frames and clears it for opaque output', () => {
    const opaque = muxAnimatedWebp({
      width: 2,
      height: 2,
      frames: [
        { webp: FRAME_A_OPAQUE, durationMs: 40 },
        { webp: FRAME_B_OPAQUE, durationMs: 40 },
      ],
      transparent: false,
      background: [0, 0, 0, 255],
    })
    const parsedOpaque = independentParseAnimation(opaque)
    expect(parsedOpaque.flagsByte).toBe(0x02)
    expect(parsedOpaque.flagsByte & 0x10).toBe(0)
    expect(parsedOpaque.backgroundBytes).toEqual([0, 0, 0, 255])

    const forcedAlpha = muxAnimatedWebp({
      width: 2,
      height: 2,
      frames: [
        { webp: FRAME_A_OPAQUE, durationMs: 40 },
        { webp: FRAME_B_OPAQUE, durationMs: 40 },
      ],
      transparent: true,
    })
    const parsedAlpha = independentParseAnimation(forcedAlpha)
    expect(parsedAlpha.flagsByte).toBe(0x12)
    expect(parsedAlpha.backgroundBytes).toEqual([0, 0, 0, 0])
  })

  it('strips VP8X from lossy static frames and preserves both ALPH and VP8 chunks', () => {
    const parser = parseStaticWebp(FRAME_A_LOSSY_ALPHA)
    expect(parser.imageChunks.map((chunk) => chunk.fourcc)).toEqual([
      'ALPH',
      'VP8 ',
    ])
    const bytes = muxAnimatedWebp({
      width: 2,
      height: 2,
      frames: [
        { webp: FRAME_A_LOSSY_ALPHA, durationMs: 20 },
        { webp: FRAME_B_LOSSY_ALPHA, durationMs: 20 },
      ],
    })
    const parsed = independentParseAnimation(bytes)
    const topIds = independentRiff(bytes).map((chunk) => chunk.fourcc)
    expect(topIds).toEqual(['VP8X', 'ANIM', 'ANMF', 'ANMF'])
    for (const frame of parsed.frames) {
      expect(frame.chunks.map((chunk) => chunk.fourcc)).toEqual([
        'ALPH',
        'VP8 ',
      ])
    }
  })

  it('rejects one-frame and zero-frame animations clearly', () => {
    expect(() =>
      muxAnimatedWebp({
        width: 2,
        height: 2,
        frames: [{ webp: FRAME_A_LOSSLESS_ALPHA, durationMs: 40 }],
      }),
    ).toThrow(/at least 2 frames|one-frame/)
    expect(() =>
      muxAnimatedWebp({ width: 2, height: 2, frames: [] }),
    ).toThrow(/without frames/)
    const muxer = new AnimatedWebpMuxer({ width: 2, height: 2 })
    muxer.addFrame(FRAME_A_LOSSLESS_ALPHA, 40)
    expect(() => muxer.finish()).toThrow(/at least 2 frames/)
  })

  it('rejects wrong canvas/frame dimensions, malformed frames and bad durations', () => {
    expect(() =>
      muxAnimatedWebp({
        width: 4,
        height: 4,
        frames: [
          { webp: FRAME_A_LOSSLESS_ALPHA, durationMs: 40 },
          { webp: FRAME_B_LOSSLESS_ALPHA, durationMs: 40 },
        ],
      }),
    ).toThrow(/2 x 2|does not match the 4 x 4 canvas/)
    expect(() =>
      muxAnimatedWebp({
        width: 2,
        height: 2,
        frames: [
          { webp: new Uint8Array([1, 2, 3, 4]), durationMs: 40 },
          { webp: FRAME_B_LOSSLESS_ALPHA, durationMs: 40 },
        ],
      }),
    ).toThrow(/frame 1 is invalid/)
    expect(() =>
      muxAnimatedWebp({
        width: 2,
        height: 2,
        frames: [
          { webp: FRAME_A_LOSSLESS_ALPHA, durationMs: 0 },
          { webp: FRAME_B_LOSSLESS_ALPHA, durationMs: 40 },
        ],
      }),
    ).toThrow(/duration must be an integer from 1 to/)
    expect(() =>
      muxAnimatedWebp({
        width: 2,
        height: 2,
        frames: [
          { webp: FRAME_A_LOSSLESS_ALPHA, durationMs: 40 },
          {
            webp: FRAME_B_LOSSLESS_ALPHA,
            durationMs: MAX_WEBP_FRAME_DURATION_MS + 1,
          },
        ],
      }),
    ).toThrow(/duration must be an integer from 1 to/)
    expect(() =>
      muxAnimatedWebp({
        width: 2,
        height: 2,
        transparent: false,
        background: [0, 0, 0, 0],
        frames: [
          { webp: FRAME_A_OPAQUE, durationMs: 40 },
          { webp: FRAME_B_OPAQUE, durationMs: 40 },
        ],
      }),
    ).toThrow(/alpha 255/)
  })

  it('rejects oversized canvas, pixels, frame count and output bytes', () => {
    expect(() =>
      muxAnimatedWebp({
        width: 1025,
        height: 2,
        frames: [
          { webp: FRAME_A_OPAQUE, durationMs: 40 },
          { webp: FRAME_B_OPAQUE, durationMs: 40 },
        ],
      }),
    ).toThrow(/width must be an integer from 1 to 1024/)
    expect(() =>
      muxAnimatedWebp({
        width: 2,
        height: 2,
        limits: { maxPixelsPerFrame: 3 },
        frames: [
          { webp: FRAME_A_OPAQUE, durationMs: 40 },
          { webp: FRAME_B_OPAQUE, durationMs: 40 },
        ],
      }),
    ).toThrow(/per-frame limit/)
    expect(() =>
      muxAnimatedWebp({
        width: 2,
        height: 2,
        limits: { maxFrames: 2 },
        frames: [
          { webp: FRAME_A_OPAQUE, durationMs: 40 },
          { webp: FRAME_B_OPAQUE, durationMs: 40 },
          { webp: FRAME_A_OPAQUE, durationMs: 40 },
        ],
      }),
    ).toThrow(/frame limit/)
    const muxer = new AnimatedWebpMuxer({
      width: 2,
      height: 2,
      limits: { maxBytes: 80 },
    })
    expect(() => muxer.addFrame(FRAME_A_LOSSLESS_ALPHA, 40)).toThrow(
      /byte limit/,
    )
  })

  it('reports validate limit overrides and defaults', () => {
    expect(resolveWebpAnimationLimits()).toEqual(DEFAULT_WEBP_ANIMATION_LIMITS)
    expect(resolveWebpAnimationLimits({ maxFrames: 10 }).maxFrames).toBe(10)
    expect(() => resolveWebpAnimationLimits({ maxBytes: 0 })).toThrow(
      /maxBytes/,
    )
  })
})

// ---------------------------------------------------------------------------
// Runtime capability probes
// ---------------------------------------------------------------------------

describe('runtime canvas capability probing', () => {
  it('probes toBlob support, parses the returned WebP and preserves alpha', async () => {
    const host = makeFakeCanvas((_canvas, _type, _quality) =>
      fakeBlob(FRAME_A_LOSSY_ALPHA, 'image/webp'),
    )
    const capability = await probeWebpAnimationCapability(host)
    expect(capability.mimeType).toBe(WEBP_ANIMATION_MIME_TYPE)
    expect(capability.extension).toBe(WEBP_ANIMATION_EXTENSION)
    expect(WEBP_ANIMATION_MIME_TYPE).toBe('image/webp')
    expect(WEBP_ANIMATION_EXTENSION).toBe('.webp')
    expect(capability.status).toBe('supported')
    expect(capability.supported).toBe(true)
    expect(capability.alphaSupported).toBe(true)
    expect(capability.reason).toBeNull()
    expect(capability.encoder).not.toBeNull()
    expect(capability.message).toMatch(/available/)
    const canvas = host.canvases[0]
    expect(canvas.requests).toHaveLength(1)
    expect(canvas.requests[0]).toMatchObject({
      method: 'toBlob',
      type: 'image/webp',
      quality: 0.8,
    })
    // The probe paints a semi-transparent 2×2 RGBA image.
    expect(canvas.image?.width).toBe(2)
    expect(canvas.image?.height).toBe(2)
    expect(Array.from(canvas.image?.data ?? [])).toContain(128)

    const encoder = requireWebpAnimationSupport(capability, {
      transparent: true,
    })
    expect(encoder).toBe(capability.encoder)
    const bytes = await encoder.encode({
      rgba: ALPHA_RGBA,
      width: 2,
      height: 2,
      quality: 100,
      transparent: true,
    })
    expect(Array.from(bytes)).toEqual(Array.from(FRAME_A_LOSSY_ALPHA))
    expect(host.canvases).toHaveLength(2)
    expect(canvas.requests).toHaveLength(1)
    expect(host.canvases[1].requests[0]).toMatchObject({
      method: 'toBlob',
      type: 'image/webp',
      quality: 1,
    })
    expect(host.canvases[1].image?.width).toBe(2)
  })

  it('probes OffscreenCanvas convertToBlob hosts', async () => {
    const host = makeFakeCanvas(
      (_canvas, _type, _quality) => fakeBlob(FRAME_A_LOSSLESS_ALPHA, 'image/webp'),
      { useConvertToBlob: true },
    )
    const capability = await probeWebpAnimationCapability(host)
    expect(capability.supported).toBe(true)
    expect(capability.alphaSupported).toBe(true)
    expect(capability.status).toBe('supported')
    expect(host.canvases[0].requests[0]).toMatchObject({
      method: 'convertToBlob',
      type: 'image/webp',
      quality: 0.8,
    })
    const encoder = createCanvasWebpStaticEncoder(host)
    const bytes = await encoder.encode({
      rgba: ALPHA_RGBA,
      width: 2,
      height: 2,
      quality: 80,
      transparent: true,
    })
    expect(Array.from(bytes)).toEqual(Array.from(FRAME_A_LOSSLESS_ALPHA))
  })

  it('reports missing canvas runtime before capture with an actionable message', async () => {
    const capability = await probeWebpAnimationCapability(null)
    expect(capability.status).toBe('unavailable')
    expect(capability.supported).toBe(false)
    expect(capability.alphaSupported).toBe(false)
    expect(capability.reason).toBe('no-canvas-runtime')
    expect(capability.encoder).toBeNull()
    expect(capability.message).toMatch(/unavailable/)
    expect(capability.message).toMatch(/GIF/)
    expect(() => requireWebpAnimationSupport(capability)).toThrow(
      capability.message,
    )
    const nullCanvasHost = makeFakeCanvas(() => null)
    nullCanvasHost.createCanvas = () => null
    const fromNullCanvas = await probeWebpAnimationCapability(nullCanvasHost)
    expect(fromNullCanvas.reason).toBe('no-canvas-runtime')
  })

  it('reports a missing canvas encoder (toBlob/convertToBlob) clearly', async () => {
    const host: WebpCanvasHost = {
      createCanvas() {
        return {
          width: 0,
          height: 0,
          getContext() {
            return { putImageData() {} }
          },
        }
      },
      createImageData(data, width, height) {
        return { data, width, height }
      },
    }
    const capability = await probeWebpAnimationCapability(host)
    expect(capability.status).toBe('unavailable')
    expect(capability.supported).toBe(false)
    expect(capability.reason).toBe('missing-encoder')
    expect(capability.encoder).toBeNull()
    expect(capability.message).toMatch(/toBlob\/convertToBlob/)
    expect(capability.message).toMatch(/GIF/)
    expect(() => requireWebpAnimationSupport(capability)).toThrow(
      /toBlob\/convertToBlob/,
    )
  })

  it('reports missing 2D pixel upload support as missing encoder', async () => {
    const host = makeFakeCanvas(
      (_canvas, _type) => fakeBlob(FRAME_A_LOSSY_ALPHA, 'image/webp'),
      { context: null },
    )
    const capability = await probeWebpAnimationCapability(host)
    expect(capability.reason).toBe('missing-encoder')
    expect(capability.message).toMatch(/GIF/)
  })

  it('reports canvas WebP encode failures (null, PNG fallback, thrown error) as unavailable', async () => {
    const nullHost = makeFakeCanvas(() => null)
    const nullCapability = await probeWebpAnimationCapability(nullHost)
    expect(nullCapability.reason).toBe('webp-encode-unavailable')
    expect(nullCapability.status).toBe('unavailable')
    expect(nullCapability.message).toMatch(/image\/webp/)
    expect(nullCapability.message).toMatch(/GIF/)

    const pngHost = makeFakeCanvas(() =>
      fakeBlob(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]), 'image/png'),
    )
    const pngCapability = await probeWebpAnimationCapability(pngHost)
    expect(pngCapability.reason).toBe('webp-encode-unavailable')
    expect(pngCapability.supported).toBe(false)

    const wrongBytesHost = makeFakeCanvas(() =>
      fakeBlob(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]), 'image/webp'),
    )
    const wrongBytesCapability = await probeWebpAnimationCapability(
      wrongBytesHost,
    )
    expect(wrongBytesCapability.reason).toBe('webp-encode-unavailable')

    const throwingHost = makeFakeCanvas(() => {
      throw new Error('encoding failed')
    })
    const throwingCapability = await probeWebpAnimationCapability(
      throwingHost,
    )
    expect(throwingCapability.reason).toBe('webp-encode-unavailable')
    expect(throwingCapability.message).toMatch(/GIF/)
  })

  it('reports alpha-dropping encoders as opaque-only and rejects transparent jobs', async () => {
    const host = makeFakeCanvas((_canvas, _type) =>
      fakeBlob(FRAME_A_OPAQUE, 'image/webp'),
    )
    const capability = await probeWebpAnimationCapability(host)
    expect(capability.supported).toBe(true)
    expect(capability.alphaSupported).toBe(false)
    expect(capability.status).toBe('opaque-only')
    expect(capability.reason).toBe('alpha-unsupported')
    expect(capability.encoder).not.toBeNull()
    expect(capability.message).toMatch(/transparency|alpha/)
    expect(capability.message).toMatch(/GIF/)
    expect(() =>
      requireWebpAnimationSupport(capability, { transparent: true }),
    ).toThrow(capability.message)
    expect(
      requireWebpAnimationSupport(capability, { transparent: false }),
    ).toBe(capability.encoder)

    const capture = recordingCapture(2, 2)
    await expect(
      encodeWebpAnimation({
        width: 2,
        height: 2,
        schedule: scheduleOf([1, 1]),
        captureFrame: capture.fn,
        capability,
        transparent: true,
      }),
    ).rejects.toThrow(/transparency|alpha/)
    expect(capture.calls).toBe(0)

    const opaqueBytes = await encodeWebpAnimation({
      width: 2,
      height: 2,
      schedule: scheduleOf([1, 1]),
      captureFrame: capture.fn,
      capability,
      transparent: false,
      background: [0, 0, 0, 255],
    })
    expect(capture.calls).toBe(2)
    const parsed = independentParseAnimation(opaqueBytes)
    expect(parsed.frames).toHaveLength(2)
    expect(parsed.flagsByte).toBe(0x02)
  })
})

function recordingCapture(
  width: number,
  height: number,
  onFrame?: (index: number) => void,
) {
  const state = {
    calls: 0,
    fn: async (sampleIndex: number, _sample: { sourceFrame?: number }) => {
      state.calls += 1
      onFrame?.(sampleIndex)
      return captureValue(width, height, sampleIndex)
    },
  }
  return state
}

// ---------------------------------------------------------------------------
// Bounded capture -> static encode -> mux pipeline
// ---------------------------------------------------------------------------

describe('encodeWebpAnimation pipeline', () => {
  it('streams capture and static encoding through probe capability and muxes frame timing', async () => {
    const host = makeFakeCanvas((_canvas, _type, _quality) =>
      fakeBlob(FRAME_A_LOSSLESS_ALPHA, 'image/webp'),
    )
    const capability = await probeWebpAnimationCapability(host)
    expect(capability.supported).toBe(true)
    const captured: number[] = []
    const progress: { completedFrames: number; totalFrames: number; encodedBytes: number }[] = []
    const schedule: WebpAnimationSchedule = {
      samples: [
        { sourceFrame: 10, startTicks: 0, holdTicks: 1 },
        { sourceFrame: 11, startTicks: 1, holdTicks: 1 },
        { sourceFrame: 12, startTicks: 2, holdTicks: 1 },
      ],
      clock: {
        sourceTicksPerSecond: 24,
        speedNumerator: 1,
        speedDenominator: 1,
      },
      repeat: true,
    }
    const bytes = await encodeWebpAnimation({
      width: 2,
      height: 2,
      schedule,
      capability,
      captureFrame: (index) => {
        captured.push(index)
        return ALPHA_RGBA
      },
      onProgress: (event) => progress.push(event),
    })
    expect(captured).toEqual([0, 1, 2])
    const parsed = independentParseAnimation(bytes)
    expect(parsed.flagsByte).toBe(0x12)
    expect(parsed.loopCount).toBe(0)
    expect(parsed.frames).toHaveLength(3)
    // Durations come from cumulative rational boundaries (42,41,42) total 125.
    expect(parsed.frames.map((frame) => frame.durationMs)).toEqual([42, 41, 42])
    expect(
      parsed.frames.reduce((sum, frame) => sum + frame.durationMs, 0),
    ).toBe(125)
    expect(parsed.frames.map((frame) => frame.flagsByte)).toEqual([0x03, 0x03, 0x03])
    for (const frame of parsed.frames) {
      expect(chunkPayloads(frame.chunks)).toEqual(
        chunkPayloads(expectedImageChunks(FRAME_A_LOSSLESS_ALPHA)),
      )
    }
    expect(progress.map((event) => event.completedFrames)).toEqual([1, 2, 3])
    expect(progress.map((event) => event.totalFrames)).toEqual([3, 3, 3])
    expect(progress[2].encodedBytes).toBe(bytes.length)
    expect(progress[0].encodedBytes).toBeLessThan(progress[1].encodedBytes)
    expect(progress[1].encodedBytes).toBeLessThan(progress[2].encodedBytes)
  })

  it('forwards quality and transparency options; opaque mode composites and leaves capture untouched', async () => {
    const source = new Uint8Array([
      200, 100, 50, 128,
      255, 0, 0, 255,
      0, 255, 0, 0,
      10, 20, 30, 64,
    ])
    const originalSource = source.slice()
    let captured = 0
    const encoder = recordingEncoder((input) => {
      // Validate against the composited expectation during encoding.
      expect(input.quality).toBe(35)
      expect(input.transparent).toBe(false)
      return input.rgba.length === 16 && input.rgba[3] === 255
        ? FRAME_A_OPAQUE
        : FRAME_B_OPAQUE
    })
    const bytes = await encodeWebpAnimation({
      width: 2,
      height: 2,
      schedule: scheduleOf([1, 1]),
      encoder,
      quality: 35,
      transparent: false,
      background: [0, 0, 0, 255],
      captureFrame: () => {
        captured += 1
        return source
      },
    })
    expect(captured).toBe(2)
    expect(Array.from(source)).toEqual(Array.from(originalSource))
    expect(encoder.calls).toHaveLength(2)
    expect(encoder.calls[0].transparent).toBe(false)
    expect(encoder.calls[0].quality).toBe(35)
    // 200*128/255 = 100.39 -> 100, 100*128/255 = 50.2 -> 50, 50*128/255 = 25.1 -> 25
    expect(Array.from(encoder.calls[0].rgba.subarray(0, 8))).toEqual([
      100, 50, 25, 255,
      255, 0, 0, 255,
    ])
    const parsed = independentParseAnimation(bytes)
    expect(parsed.flagsByte).toBe(0x02)
    expect(parsed.backgroundBytes).toEqual([0, 0, 0, 255])
    expect(parsed.frames).toHaveLength(2)
    for (const frame of parsed.frames) {
      expect(chunkPayloads(frame.chunks)).toEqual(
        chunkPayloads(expectedImageChunks(FRAME_A_OPAQUE)),
      )
    }
  })

  it('keeps captured RGBA unchanged and transparency passed through by default', async () => {
    const source = ALPHA_RGBA.slice()
    const encoder = recordingEncoder(() => FRAME_A_LOSSLESS_ALPHA)
    const bytes = await encodeWebpAnimation({
      width: 2,
      height: 2,
      schedule: scheduleOf([1, 1], { repeat: false }),
      encoder,
      captureFrame: () => source,
    })
    expect(Array.from(source)).toEqual(Array.from(ALPHA_RGBA))
    expect(encoder.calls[0].transparent).toBe(true)
    expect(encoder.calls[0].quality).toBe(80)
    expect(Array.from(encoder.calls[0].rgba)).toEqual(Array.from(ALPHA_RGBA))
    const parsed = independentParseAnimation(bytes)
    expect(parsed.flagsByte).toBe(0x12)
    expect(parsed.loopCount).toBe(1)
  })

  it('honors repeat override and explicit disposal/blend options', async () => {
    const encoder = recordingEncoder(() => FRAME_A_LOSSLESS_ALPHA)
    const bytes = await encodeWebpAnimation({
      width: 2,
      height: 2,
      schedule: scheduleOf([1, 1], { repeat: false }),
      encoder,
      repeat: true,
      disposal: 'none',
      blend: 'over',
      captureFrame: (index) => captureValue(2, 2, index),
    })
    const parsed = independentParseAnimation(bytes)
    expect(parsed.loopCount).toBe(0)
    expect(parsed.frames.map((frame) => frame.flagsByte)).toEqual([0x00, 0x00])
    expect(parsed.frames.map((frame) => frame.disposalBit)).toEqual([0, 0])
    expect(parsed.frames.map((frame) => frame.blendBit)).toEqual([0, 0])
  })

  it('rejects capability absence and missing encoders before capture', async () => {
    let captures = 0
    const captureFrame = () => {
      captures += 1
      return ALPHA_RGBA
    }
    await expect(
      encodeWebpAnimation({
        width: 2,
        height: 2,
        schedule: scheduleOf([1, 1]),
        captureFrame,
        encoder: null,
      }),
    ).rejects.toThrow(/no static WebP frame encoder|GIF/)
    expect(captures).toBe(0)

    const unavailable = await probeWebpAnimationCapability(null)
    await expect(
      encodeWebpAnimation({
        width: 2,
        height: 2,
        schedule: scheduleOf([1, 1]),
        captureFrame,
        capability: unavailable,
      }),
    ).rejects.toThrow(unavailable.message)
    expect(captures).toBe(0)

    const alphaEncoder = recordingEncoder(() => FRAME_A_OPAQUE, false)
    await expect(
      encodeWebpAnimation({
        width: 2,
        height: 2,
        schedule: scheduleOf([1, 1]),
        captureFrame,
        encoder: alphaEncoder,
        transparent: true,
      }),
    ).rejects.toThrow(/transparency|alpha/)
    expect(captures).toBe(0)
    expect(alphaEncoder.calls).toHaveLength(0)
  })

  it('rejects one-frame fallback, bad timing and oversized jobs before capture', async () => {
    let captures = 0
    const captureFrame = () => {
      captures += 1
      return ALPHA_RGBA
    }
    const encoder = recordingEncoder(() => FRAME_A_LOSSLESS_ALPHA)
    await expect(
      encodeWebpAnimation({
        width: 2,
        height: 2,
        schedule: scheduleOf([1]),
        captureFrame,
        encoder,
      }),
    ).rejects.toThrow(/at least 2 frames|one-frame/)
    await expect(
      encodeWebpAnimation({
        width: 1025,
        height: 2,
        schedule: scheduleOf([1, 1]),
        captureFrame,
        encoder,
      }),
    ).rejects.toThrow(/width must be an integer from 1 to 1024/)
    await expect(
      encodeWebpAnimation({
        width: 2,
        height: 2,
        schedule: scheduleOf([1, 1, 1]),
        captureFrame,
        encoder,
        limits: { maxFrames: 2 },
      }),
    ).rejects.toThrow(/frame limit/)
    await expect(
      encodeWebpAnimation({
        width: 2,
        height: 2,
        schedule: scheduleOf([1, 1, 1]),
        captureFrame,
        encoder,
        limits: { maxEstimatedWork: 10 },
      }),
    ).rejects.toThrow(/estimated work/)
    await expect(
      encodeWebpAnimation({
        width: 2,
        height: 2,
        schedule: {
          samples: [
            { sourceFrame: 0, startTicks: 0, holdTicks: 1 },
            { sourceFrame: 1, startTicks: 1, holdTicks: 0 },
          ],
          clock: {
            sourceTicksPerSecond: 24,
            speedNumerator: 1,
            speedDenominator: 1,
          },
        },
        captureFrame,
        encoder,
      }),
    ).rejects.toThrow(/positive hold|monotone/)
    await expect(
      encodeWebpAnimation({
        width: 2,
        height: 2,
        schedule: scheduleOf([1, 1]),
        captureFrame,
        encoder,
        quality: 101,
      }),
    ).rejects.toThrow(/quality/)
    expect(captures).toBe(0)
    expect(encoder.calls).toHaveLength(0)
  })

  it('rejects oversized output bytes and malformed or wrong-size encoder/capture data', async () => {
    const encoder = recordingEncoder(() => FRAME_A_LOSSLESS_ALPHA)
    await expect(
      encodeWebpAnimation({
        width: 2,
        height: 2,
        schedule: scheduleOf([1, 1]),
        encoder,
        limits: { maxBytes: 80 },
        captureFrame: () => ALPHA_RGBA,
      }),
    ).rejects.toThrow(/byte limit/)

    const malformedEncoder = recordingEncoder(
      () => new Uint8Array([1, 2, 3, 4]),
    )
    await expect(
      encodeWebpAnimation({
        width: 2,
        height: 2,
        schedule: scheduleOf([1, 1]),
        encoder: malformedEncoder,
        captureFrame: () => ALPHA_RGBA,
      }),
    ).rejects.toThrow(/frame 1 is invalid/)

    const wrongSizeEncoder = recordingEncoder(() => FRAME_A_LOSSLESS_ALPHA)
    await expect(
      encodeWebpAnimation({
        width: 4,
        height: 4,
        schedule: scheduleOf([1, 1]),
        encoder: wrongSizeEncoder,
        captureFrame: () => new Uint8Array(4 * 4 * 4),
      }),
    ).rejects.toThrow(/does not match the 4 x 4 canvas/)

    let encoded = 0
    const missingEncoder: WebpStaticFrameEncoder = {
      id: 'missing',
      encode: () => {
        encoded += 1
        return null as unknown as Uint8Array
      },
    }
    await expect(
      encodeWebpAnimation({
        width: 2,
        height: 2,
        schedule: scheduleOf([1, 1]),
        encoder: missingEncoder,
        captureFrame: () => ALPHA_RGBA,
      }),
    ).rejects.toThrow(/returned no bytes/)
    expect(encoded).toBe(1)

    let badBufferEncoded = 0
    const badBufferEncoder = recordingEncoder(() => {
      badBufferEncoded += 1
      return FRAME_A_LOSSLESS_ALPHA
    })
    await expect(
      encodeWebpAnimation({
        width: 2,
        height: 2,
        schedule: scheduleOf([1, 1]),
        encoder: badBufferEncoder,
        captureFrame: () => new Uint8Array(15),
      }),
    ).rejects.toThrow(/buffer length 15 does not match 2 x 2/)
    expect(badBufferEncoded).toBe(0)
  })

  it('honors abort signals before capture, mid-capture and after encoding', async () => {
    const encoder = recordingEncoder(() => FRAME_A_LOSSLESS_ALPHA)

    const preAborted = new AbortController()
    preAborted.abort()
    let preCaptures = 0
    await expect(
      encodeWebpAnimation({
        width: 2,
        height: 2,
        schedule: scheduleOf([1, 1]),
        encoder,
        signal: preAborted.signal,
        captureFrame: () => {
          preCaptures += 1
          return ALPHA_RGBA
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(preCaptures).toBe(0)

    const midController = new AbortController()
    let midCaptures = 0
    await expect(
      encodeWebpAnimation({
        width: 2,
        height: 2,
        schedule: scheduleOf([1, 1]),
        encoder,
        signal: midController.signal,
        captureFrame: (index) => {
          midCaptures += 1
          if (index === 1) {
            midController.abort()
          }
          return ALPHA_RGBA
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(midCaptures).toBe(2)
    // Frame 0 encoded; frame 1 aborted before encoding.
    expect(encoder.calls).toHaveLength(1)

    const encoderAbort = new AbortController()
    let encodedCalls = 0
    const abortingEncoder = recordingEncoder(() => {
      encodedCalls += 1
      encoderAbort.abort()
      return FRAME_A_LOSSLESS_ALPHA
    })
    await expect(
      encodeWebpAnimation({
        width: 2,
        height: 2,
        schedule: scheduleOf([1, 1]),
        encoder: abortingEncoder,
        signal: encoderAbort.signal,
        captureFrame: () => ALPHA_RGBA,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(encodedCalls).toBe(1)
  })

  it('bounds retained raw frames by capturing sequentially and completing on the event loop', async () => {
    const encoder = recordingEncoder(() => FRAME_A_LOSSLESS_ALPHA)
    let activeCaptures = 0
    let maxActive = 0
    const order: number[] = []
    const bytes = await encodeWebpAnimation({
      width: 2,
      height: 2,
      schedule: scheduleOf(Array.from({ length: 6 }, () => 1)),
      encoder,
      captureFrame: async (index) => {
        activeCaptures += 1
        maxActive = Math.max(maxActive, activeCaptures)
        order.push(index)
        const result = captureValue(2, 2, index)
        activeCaptures -= 1
        return result
      },
    })
    expect(order).toEqual([0, 1, 2, 3, 4, 5])
    expect(maxActive).toBe(1)
    expect(encoder.calls).toHaveLength(6)
    const parsed = independentParseAnimation(bytes)
    expect(parsed.frames).toHaveLength(6)
    expect(
      parsed.frames.reduce((sum, frame) => sum + frame.durationMs, 0),
    ).toBe(250)
  })
})
