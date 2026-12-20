import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { crc32, inflateSync } from 'node:zlib'
import { createProject, type ProjectDocument } from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import { createPrimitivePart } from '../editor/primitives'
import { planGifExport } from './gifPlan'
import {
  captureAnimationGifFrames,
  type GifCaptureSnapshot,
  type GifExportProgress,
} from './gifRenderer'
import {
  compositeRgbaOntoBackground,
  exportAnimationApng,
} from './apngRenderer'
import {
  APNG_BLEND_OP_SOURCE,
  APNG_DISPOSE_OP_NONE,
  apngFrameDelaysFromSchedule,
  encodeApng,
  type ApngDelay,
} from './apngEncoder'

/**
 * Independent APNG decoder for these integration tests (node:zlib CRC +
 * inflate), sharing no code with the encoder or renderer pipeline.
 */
interface DecodedFrame {
  delay: ApngDelay
  rgba: Uint8Array
}

interface DecodedApng {
  width: number
  height: number
  bitDepth: number
  colorType: number
  numFrames: number
  numPlays: number
  chunks: string[]
  sequenceNumbers: number[]
  frames: DecodedFrame[]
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
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let numFrames = 0
  let numPlays = -1
  let expectedSequence = 0
  const chunks: string[] = []
  const sequenceNumbers: number[] = []
  const pending: Array<{
    delayNumerator: number
    delayDenominator: number
    compressed: Uint8Array[]
  }> = []
  let current: (typeof pending)[number] | null = null
  while (offset < bytes.length) {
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
    expect(readUint32BE(bytes, dataEnd), `${type} CRC`).toBe(
      crc32(bytes.subarray(typeStart, dataEnd)) >>> 0,
    )
    offset = dataEnd + 4
    chunks.push(type)
    if (type === 'IHDR') {
      width = readUint32BE(data, 0)
      height = readUint32BE(data, 4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === 'acTL') {
      numFrames = readUint32BE(data, 0)
      numPlays = readUint32BE(data, 4)
    } else if (type === 'fcTL') {
      expect(readUint32BE(data, 0)).toBe(expectedSequence)
      expectedSequence += 1
      sequenceNumbers.push(readUint32BE(data, 0))
      expect(readUint32BE(data, 4)).toBe(width)
      expect(readUint32BE(data, 8)).toBe(height)
      expect(readUint32BE(data, 12)).toBe(0)
      expect(readUint32BE(data, 16)).toBe(0)
      expect(data[24]).toBe(APNG_DISPOSE_OP_NONE)
      expect(data[25]).toBe(APNG_BLEND_OP_SOURCE)
      current = {
        delayNumerator: (data[20] << 8) | data[21],
        delayDenominator: (data[22] << 8) | data[23],
        compressed: [],
      }
      pending.push(current)
    } else if (type === 'IDAT') {
      expect(pending).toHaveLength(1)
      current!.compressed.push(data.slice())
    } else if (type === 'fdAT') {
      expect(readUint32BE(data, 0)).toBe(expectedSequence)
      expectedSequence += 1
      sequenceNumbers.push(readUint32BE(data, 0))
      current!.compressed.push(data.subarray(4))
    } else if (type === 'IEND') {
      break
    } else {
      throw new Error(`Unexpected APNG chunk ${type}`)
    }
  }
  expect(offset).toBe(bytes.length)
  expect(numFrames).toBe(pending.length)
  expect(sequenceNumbers).toHaveLength(Math.max(0, pending.length * 2 - 1))
  const frames: DecodedFrame[] = pending.map((frame) => {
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
      expect(raw[rowStart], `row ${y} filter`).toBe(0)
      rgba.set(raw.subarray(rowStart + 1, rowStart + stride), y * width * 4)
    }
    return {
      delay: {
        numerator: frame.delayNumerator,
        denominator: frame.delayDenominator,
      },
      rgba,
    }
  })
  return {
    width,
    height,
    bitDepth,
    colorType,
    numFrames,
    numPlays,
    chunks,
    sequenceNumbers,
    frames,
  }
}

function totalSeconds(
  frames: readonly DecodedFrame[],
): { numerator: bigint; denominator: bigint } {
  const gcd = (left: bigint, right: bigint): bigint => {
    let a = left
    let b = right
    while (b !== 0n) {
      const next = a % b
      a = b
      b = next
    }
    return a === 0n ? 1n : a
  }
  let numerator = 0n
  let denominator = 1n
  for (const frame of frames) {
    numerator =
      numerator * BigInt(frame.delay.denominator) +
      BigInt(frame.delay.numerator) * denominator
    denominator *= BigInt(frame.delay.denominator)
    const divisor = gcd(numerator, denominator)
    numerator /= divisor
    denominator /= divisor
  }
  return { numerator, denominator }
}

/** Deterministic moving partial-alpha pattern keyed by render call index. */
function patternPixel(
  x: number,
  y: number,
  width: number,
  callIndex: number,
): readonly [number, number, number, number] {
  if (x === 0 && y === 0) {
    return [(10 + callIndex * 3) & 0xff, 20, 30, 255]
  }
  if (x === width - 1 && y === 1) {
    return [5, 250, 15, 255]
  }
  const edge = callIndex % width
  if (x === edge) {
    const alphas = [96, 128, 160, 192]
    return [
      (200 + callIndex * 13) & 0xff,
      (40 + y * 17) & 0xff,
      (90 + callIndex * 7) & 0xff,
      alphas[callIndex % alphas.length],
    ]
  }
  return [0, 0, 0, 0]
}

class PatternRenderer {
  readonly sizes: Array<[number, number, boolean | undefined]> = []
  renderCalls = 0
  disposed = false
  contextLost = false
  onRender: (() => void) | null = null

  setPixelRatio(): void {}
  setSize(width: number, height: number, updateStyle?: boolean): void {
    this.sizes.push([width, height, updateStyle])
  }
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(): void {
    this.renderCalls += 1
    this.onRender?.()
  }
  readRenderTargetPixels(
    _target: unknown,
    _x: number,
    _y: number,
    width: number,
    height: number,
    buffer: Uint8Array,
  ): void {
    const callIndex = this.renderCalls - 1
    const rowBytes = width * 4
    for (let row = 0; row < height; row += 1) {
      // GL readback is bottom-up; the capture flip maps buffer row to
      // top-left output row `height - 1 - row`.
      const topRow = height - 1 - row
      for (let x = 0; x < width; x += 1) {
        const pixel = patternPixel(x, topRow, width, callIndex)
        const offset = row * rowBytes + x * 4
        buffer[offset] = pixel[0]
        buffer[offset + 1] = pixel[1]
        buffer[offset + 2] = pixel[2]
        buffer[offset + 3] = pixel[3]
      }
    }
  }
  dispose(): void {
    this.disposed = true
  }
  forceContextLoss(): void {
    this.contextLost = true
  }
}

function stubCanvas(): void {
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') {
        throw new Error(`unexpected element "${tag}"`)
      }
      return {}
    },
  })
}

function makeClip(endFrame = 6): AnimationClip {
  return {
    id: 'clip-walk',
    name: 'Walk Cycle',
    endFrame,
    loop: true,
    tracks: [],
  }
}

function makeDocument(clip: AnimationClip): ProjectDocument {
  return createProject({
    name: 'APNG test',
    parts: [
      createPrimitivePart({ id: 'part-box', name: 'Box', kind: 'box' }),
    ],
    clips: [clip],
  })
}

function makeSnapshot(options: {
  width?: number
  height?: number
  frameStep?: number
  speed?: number
  repeat?: boolean
  background?: GifCaptureSnapshot['plan']['background']
  endFrame?: number
  clip?: AnimationClip
  document?: ProjectDocument
  hiddenPartIds?: ReadonlySet<string>
} = {}): GifCaptureSnapshot {
  const clip = options.clip ?? makeClip(options.endFrame ?? 6)
  const document = options.document ?? makeDocument(clip)
  const hiddenPartIds = options.hiddenPartIds ?? new Set<string>()
  const plan = planGifExport(
    document,
    clip.id,
    {
      width: options.width ?? 4,
      height: options.height ?? 3,
      ...(options.repeat === undefined ? {} : { repeat: options.repeat }),
      ...(options.frameStep === undefined ? {} : { frameStep: options.frameStep }),
      ...(options.speed === undefined ? {} : { speed: options.speed }),
      ...(options.background === undefined
        ? {}
        : { background: options.background }),
    },
    hiddenPartIds,
  )
  return {
    document,
    clip,
    hiddenPartIds,
    headingDegrees: 25,
    tiltDegrees: -18,
    ditheredLighting: true,
    plan,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('APNG capture pipeline', () => {
  it('streams planned samples to APNG bytes matching clean capture, moving alpha and rational timing', async () => {
    stubCanvas()
    const snapshot = makeSnapshot({
      width: 4,
      height: 3,
      frameStep: 2,
      speed: 0.75,
      repeat: true,
    })
    expect(snapshot.plan.schedule.sourceFrames).toEqual([0, 2, 4])
    expect(snapshot.plan.schedule.clock.durationSeconds).toBeCloseTo(1 / 3)

    const clean = await captureAnimationGifFrames(snapshot, {
      rendererFactory: () =>
        new PatternRenderer() as unknown as THREE.WebGLRenderer,
    })
    expect(clean.frames).toHaveLength(3)

    const fake = new PatternRenderer()
    const progress: GifExportProgress[] = []
    const bytes = await exportAnimationApng(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
      onProgress: (next) => progress.push(next),
    })

    // No duplicate scene capture: exactly one render per scheduled sample.
    expect(fake.sizes).toEqual([[4, 3, false]])
    expect(fake.renderCalls).toBe(3)
    expect(fake.disposed).toBe(true)
    expect(fake.contextLost).toBe(true)

    // Pipeline bytes are exactly the canonical encoder output for the clean
    // captured frames and rational schedule delays (preview == save bytes).
    const directDelays = apngFrameDelaysFromSchedule(snapshot.plan.schedule)
    const directBytes = encodeApng(
      clean.frames.map((frame, index) => ({
        rgba: frame.rgba,
        width: frame.width,
        height: frame.height,
        delay: directDelays[index],
      })),
      { repeat: true },
    )
    expect(Array.from(bytes)).toEqual(Array.from(directBytes))

    const decoded = decodeApng(bytes)
    expect(decoded.width).toBe(4)
    expect(decoded.height).toBe(3)
    expect(decoded.bitDepth).toBe(8)
    expect(decoded.colorType).toBe(6)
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
    expect(decoded.numFrames).toBe(3)
    expect(decoded.numPlays).toBe(0)
    expect(decoded.sequenceNumbers).toEqual([0, 1, 2, 3, 4])
    expect(decoded.frames.map((frame) => frame.delay)).toEqual([
      { numerator: 1, denominator: 9 },
      { numerator: 1, denominator: 9 },
      { numerator: 1, denominator: 9 },
    ])
    expect(totalSeconds(decoded.frames)).toEqual({
      numerator: 1n,
      denominator: 3n,
    })
    expect(Number(totalSeconds(decoded.frames).numerator) /
      Number(totalSeconds(decoded.frames).denominator)).toBeCloseTo(
      snapshot.plan.schedule.clock.durationSeconds,
    )

    // First and midpoint frames match clean capture RGBA byte-for-byte.
    for (let index = 0; index < 3; index += 1) {
      expect(Array.from(decoded.frames[index].rgba)).toEqual(
        Array.from(clean.frames[index].rgba),
      )
    }
    const first = decoded.frames[0].rgba
    const midpoint = decoded.frames[1].rgba
    // Top-left marker preserved (no row flip mistake); right-edge marker at
    // y=1 (top-left orientation).
    expect(Array.from(first.subarray(0, 4))).toEqual([10, 20, 30, 255])
    expect(Array.from(first.subarray((1 * 4 + 3) * 4, (1 * 4 + 3) * 4 + 4))).toEqual([
      5, 250, 15, 255,
    ])
    // Transparent background and moving partial-alpha edge.
    expect(Array.from(first.subarray((2 * 4 + 2) * 4, (2 * 4 + 2) * 4 + 4))).toEqual([
      0, 0, 0, 0,
    ])
    expect(first[(1 * 4 + 0) * 4 + 3]).toBe(96)
    expect(midpoint[(1 * 4 + 1) * 4 + 3]).toBe(128)
    expect(Array.from(midpoint.subarray((1 * 4 + 1) * 4, (1 * 4 + 1) * 4 + 4))).toEqual([
      213, 57, 97, 128,
    ])

    const captureProgress = progress.filter((item) => item.stage === 'capture')
    const encodeProgress = progress.filter((item) => item.stage === 'encode')
    expect(captureProgress.map((item) => item.completed)).toEqual([1, 2, 3])
    expect(encodeProgress.map((item) => item.completed)).toEqual([1, 2, 3])
    expect(
      [...captureProgress, ...encodeProgress].every((item) => item.total === 3),
    ).toBe(true)
  })

  it('composites a solid background opaque and keeps play-once metadata', async () => {
    stubCanvas()
    const snapshot = makeSnapshot({
      width: 2,
      height: 2,
      endFrame: 1,
      repeat: false,
      background: { kind: 'solid', color: [10, 20, 30] },
    })
    const fake = new PatternRenderer()
    const bytes = await exportAnimationApng(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })
    const decoded = decodeApng(bytes)
    // Play-once output includes the terminal endpoint pose.
    expect(decoded.numFrames).toBe(2)
    expect(decoded.numPlays).toBe(1)
    expect(decoded.frames.map((frame) => frame.delay)).toEqual([
      { numerator: 1, denominator: 24 },
      { numerator: 1, denominator: 24 },
    ])
    const rgba = decoded.frames[0].rgba
    for (const frame of decoded.frames) {
      for (let offset = 0; offset < frame.rgba.length; offset += 4) {
        expect(frame.rgba[offset + 3]).toBe(255)
      }
    }
    // Moving edge column x=0, row y=1 has alpha 96 (call index 0) over the
    // solid color: verify the same channel math as GIF composition.
    const expected = new Uint8Array([
      ...patternPixel(0, 0, 2, 0),
      ...patternPixel(1, 0, 2, 0),
      ...patternPixel(0, 1, 2, 0),
      ...patternPixel(1, 1, 2, 0),
    ])
    compositeRgbaOntoBackground(expected, [10, 20, 30])
    expect(Array.from(rgba)).toEqual(Array.from(expected))
    expect(rgba[(0 * 2 + 0) * 4 + 3]).toBe(255)
    expect(Array.from(rgba.subarray((0 * 2 + 0) * 4, (0 * 2 + 0) * 4 + 4))).toEqual(
      [10, 20, 30, 255],
    )

    expect(() =>
      compositeRgbaOntoBackground(new Uint8Array(5), [0, 0, 0]),
    ).toThrow(/whole number of pixels/)
    expect(() =>
      compositeRgbaOntoBackground(new Uint8Array(4), [0, 0, 256]),
    ).toThrow(/three integer channels/)
  })

  it('rejects bad sizes, empty schedules, empty projects and all-hidden scenes before allocation', async () => {
    stubCanvas()
    const rendererFactory = vi.fn(() =>
      new PatternRenderer() as unknown as THREE.WebGLRenderer,
    )
    const cases: Array<[GifCaptureSnapshot, RegExp]> = []
    const base = makeSnapshot()
    cases.push([
      { ...base, plan: { ...base.plan, width: 0 } },
      /APNG width must be an integer/,
    ])
    cases.push([
      { ...base, plan: { ...base.plan, height: 1025 } },
      /APNG height must be an integer/,
    ])
    cases.push([
      { ...base, plan: { ...base.plan, width: 1.5 } },
      /APNG width must be an integer/,
    ])
    cases.push([
      {
        ...base,
        plan: {
          ...base.plan,
          schedule: {
            ...base.plan.schedule,
            samples: [],
            sourceFrames: [],
            holdsTicks: [],
            clock: { ...base.plan.schedule.clock, totalTicks: 0 },
          },
        },
      },
      /without scheduled frames/,
    ])
    const emptyDocument = createProject({
      name: 'Empty',
      parts: [],
      clips: [makeClip()],
    })
    cases.push([
      { ...base, document: emptyDocument },
      /no parts to export/,
    ])
    cases.push([
      { ...base, hiddenPartIds: new Set(['part-box']) },
      /All parts are hidden/,
    ])
    for (const [snapshot, pattern] of cases) {
      await expect(
        exportAnimationApng(snapshot, { rendererFactory }),
      ).rejects.toThrow(pattern)
    }
    expect(rendererFactory).not.toHaveBeenCalled()
  })

  it('cancels before start, during capture and during encode, releasing resources each time', async () => {
    stubCanvas()
    const snapshot = makeSnapshot({
      width: 4,
      height: 3,
      frameStep: 2,
      speed: 0.75,
    })

    const preAborted = new AbortController()
    preAborted.abort()
    const preFactory = vi.fn(() =>
      new PatternRenderer() as unknown as THREE.WebGLRenderer,
    )
    await expect(
      exportAnimationApng(snapshot, {
        signal: preAborted.signal,
        rendererFactory: preFactory,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(preFactory).not.toHaveBeenCalled()

    const captureController = new AbortController()
    const captureFake = new PatternRenderer()
    let captureError: unknown
    try {
      await exportAnimationApng(snapshot, {
        signal: captureController.signal,
        rendererFactory: () =>
          captureFake as unknown as THREE.WebGLRenderer,
        onProgress: (progress) => {
          if (progress.stage === 'capture' && progress.completed === 1) {
            captureController.abort()
          }
        },
      })
    } catch (error) {
      captureError = error
    }
    expect((captureError as Error).name).toBe('AbortError')
    expect(captureFake.renderCalls).toBe(1)
    expect(captureFake.disposed).toBe(true)
    expect(captureFake.contextLost).toBe(true)

    const encodeController = new AbortController()
    const encodeFake = new PatternRenderer()
    let encodeError: unknown
    try {
      await exportAnimationApng(
        makeSnapshot({ width: 2, height: 2, endFrame: 1 }),
        {
          signal: encodeController.signal,
          rendererFactory: () =>
            encodeFake as unknown as THREE.WebGLRenderer,
          onProgress: (progress) => {
            if (progress.stage === 'encode' && progress.completed === 1) {
              encodeController.abort()
            }
          },
        },
      )
    } catch (error) {
      encodeError = error
    }
    expect((encodeError as Error).name).toBe('AbortError')
    expect(encodeFake.disposed).toBe(true)
    expect(encodeFake.contextLost).toBe(true)

    // A rerun after cancellation succeeds with a fresh session.
    const rerunFake = new PatternRenderer()
    const bytes = await exportAnimationApng(snapshot, {
      rendererFactory: () => rerunFake as unknown as THREE.WebGLRenderer,
    })
    expect(decodeApng(bytes).numFrames).toBe(3)
    expect(rerunFake.disposed).toBe(true)
  })

  it('streams a long clip with bounded progress and full sequence coverage', async () => {
    stubCanvas()
    const snapshot = makeSnapshot({
      width: 2,
      height: 2,
      endFrame: 48,
      repeat: true,
    })
    const fake = new PatternRenderer()
    let maxCapture = 0
    let maxEncode = 0
    const bytes = await exportAnimationApng(snapshot, {
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
      onProgress: (progress) => {
        if (progress.stage === 'capture') {
          maxCapture = Math.max(maxCapture, progress.completed)
        } else {
          maxEncode = Math.max(maxEncode, progress.completed)
        }
        expect(progress.total).toBe(48)
      },
    })
    expect(maxCapture).toBe(48)
    expect(maxEncode).toBe(48)
    expect(fake.renderCalls).toBe(48)
    expect(fake.disposed).toBe(true)
    const decoded = decodeApng(bytes)
    expect(decoded.numFrames).toBe(48)
    expect(decoded.sequenceNumbers).toHaveLength(95)
    expect(totalSeconds(decoded.frames)).toEqual({
      numerator: 2n,
      denominator: 1n,
    })
    // Each captured frame matches the deterministic per-call pattern.
    for (let index = 0; index < 48; index += 1) {
      const rgba = decoded.frames[index].rgba
      const first = patternPixel(0, 0, 2, index)
      expect(Array.from(rgba.subarray(0, 4))).toEqual(Array.from(first))
    }
  })
})
