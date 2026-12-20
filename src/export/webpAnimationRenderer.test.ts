import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import { createProject, type ProjectDocument } from '../editor/document'
import type { AnimationClip } from '../editor/animationTypes'
import { createPrimitivePart } from '../editor/primitives'
import { planGifExport } from './gifPlan'
import {
  captureAnimationGifFrames,
  type GifCaptureSnapshot,
  type GifExportProgress,
} from './gifRenderer'
import { compositeRgbaOntoBackground } from './apngRenderer'
import {
  exportAnimationWebp,
  resolveWebpRenderEncoder,
} from './webpAnimationRenderer'
import {
  WEBP_ANIMATION_EXTENSION,
  WEBP_ANIMATION_MIME_TYPE,
  encodeWebpAnimation,
  probeWebpAnimationCapability,
  type WebpAnimationCapability,
  type WebpCanvas,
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
// 2×2 opaque lossless WebP (VP8L, alpha bit 0).
const FRAME_A_OPAQUE = base64Bytes(
  'UklGRiwAAABXRUJQVlA4TB8AAAAvAUAAAB8gEEjeHzqN+RcQFPwf3fxHZA/gBgwR/Q8BAA==',
)

// ---------------------------------------------------------------------------
// Independent RIFF/animation parser used only by these tests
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

function independentChunks(
  bytes: Uint8Array,
  start = 0,
  end = bytes.length,
): RawChunk[] {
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

function independentStaticImageChunks(bytes: Uint8Array): RawChunk[] {
  return independentRiff(bytes).filter(
    (chunk) => chunk.fourcc === 'ALPH' || chunk.fourcc === 'VP8 ' || chunk.fourcc === 'VP8L',
  )
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) {
    return false
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false
    }
  }
  return true
}

function sameChunks(left: readonly RawChunk[], right: readonly RawChunk[]): boolean {
  if (left.length !== right.length) {
    return false
  }
  return left.every(
    (chunk, index) =>
      chunk.fourcc === right[index].fourcc &&
      sameBytes(chunk.payload, right[index].payload),
  )
}

// ---------------------------------------------------------------------------
// Deterministic clean-capture renderer stand-in (no WebGL in Node)
// ---------------------------------------------------------------------------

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

  setPixelRatio(): void {}
  setSize(width: number, height: number, updateStyle?: boolean): void {
    this.sizes.push([width, height, updateStyle])
  }
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(): void {
    this.renderCalls += 1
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
      // GL readback is bottom-up; capture flips to top-left rows.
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

function makeClip(endFrame = 4): AnimationClip {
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
    name: 'WebP test',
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
  const clip = options.clip ?? makeClip(options.endFrame ?? 4)
  const document = options.document ?? makeDocument(clip)
  const hiddenPartIds = options.hiddenPartIds ?? new Set<string>()
  const plan = planGifExport(
    document,
    clip.id,
    {
      width: options.width ?? 2,
      height: options.height ?? 2,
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

class FixtureStaticEncoder implements WebpStaticFrameEncoder {
  readonly id = 'fixture-static-webp'
  readonly alphaSupported = true
  readonly inputs: Array<{
    readonly width: number
    readonly height: number
    readonly quality: number
    readonly transparent: boolean
    readonly rgba: Uint8Array
  }> = []
  private count = 0

  constructor(
    private readonly options: {
      readonly frames?: readonly Uint8Array[]
      readonly record?: boolean
    } = {},
  ) {}

  encode(input: WebpStaticFrameInput): Uint8Array {
    if (this.options.record !== false) {
      this.inputs.push({
        width: input.width,
        height: input.height,
        quality: input.quality,
        transparent: input.transparent,
        rgba: input.rgba.slice(),
      })
    }
    const frames = this.options.frames ?? [
      FRAME_A_LOSSY_ALPHA,
      FRAME_B_LOSSY_ALPHA,
    ]
    const bytes = frames[this.count % frames.length]
    this.count += 1
    return bytes
  }
}

function capabilityFor(
  encoder: WebpStaticFrameEncoder | null,
  options: { readonly alphaSupported?: boolean } = {},
): WebpAnimationCapability {
  const alphaSupported = options.alphaSupported ?? true
  return {
    mimeType: WEBP_ANIMATION_MIME_TYPE,
    extension: WEBP_ANIMATION_EXTENSION,
    supported: encoder !== null,
    alphaSupported: encoder !== null && alphaSupported,
    status: encoder === null
      ? 'unavailable'
      : alphaSupported
        ? 'supported'
        : 'opaque-only',
    reason: encoder === null
      ? 'missing-encoder'
      : alphaSupported
        ? null
        : 'alpha-unsupported',
    message: encoder === null
      ? 'Animated WebP is unavailable on this target: the canvas runtime cannot encode static WebP frames (toBlob/convertToBlob is missing). Use GIF export or a browser/WebView with WebP canvas encoding.'
      : alphaSupported
        ? 'Animated WebP encoding is available on this target.'
        : 'Animated WebP transparency is unavailable on this target: the canvas WebP encoder did not preserve alpha. Disable transparency for opaque animated WebP, use GIF export, or use a target with WebP alpha encoding.',
    encoder,
  }
}

function fakeWebpHost(options: {
  readonly mode: 'toBlob' | 'convertToBlob'
  readonly bytes: Uint8Array
}): WebpCanvasHost {
  return {
    createCanvas(width, height): WebpCanvas {
      let context: { putImageData(imageData: WebpCanvasImageData, dx: number, dy: number): void } | null = null
      const canvas: WebpCanvas = {
        width,
        height,
        getContext(contextId: '2d') {
          if (contextId !== '2d') {
            return null
          }
          if (context === null) {
            context = {
              putImageData(): void {},
            }
          }
          return context
        },
      }
      const blob = {
        type: 'image/webp',
        arrayBuffer: async (): Promise<ArrayBuffer> =>
          options.bytes.slice().buffer,
      }
      if (options.mode === 'toBlob') {
        canvas.toBlob = (callback) => {
          callback(blob as unknown as Blob)
        }
      } else {
        canvas.convertToBlob = async () => blob as unknown as Blob
      }
      return canvas
    },
    createImageData(data, width, height): WebpCanvasImageData {
      return { data, width, height }
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('animated WebP capture pipeline', () => {
  it('streams planned samples from clean capture with rational timing, alpha, disposal and loop flags', async () => {
    stubCanvas()
    const snapshot = makeSnapshot({
      width: 2,
      height: 2,
      endFrame: 4,
      repeat: true,
    })
    expect(snapshot.plan.schedule.sourceFrames).toEqual([0, 1, 2, 3])

    const clean = await captureAnimationGifFrames(snapshot, {
      rendererFactory: () =>
        new PatternRenderer() as unknown as THREE.WebGLRenderer,
    })
    expect(clean.frames).toHaveLength(4)

    const encoder = new FixtureStaticEncoder()
    const fake = new PatternRenderer()
    const progress: GifExportProgress[] = []
    const bytes = await exportAnimationWebp(snapshot, {
      capability: capabilityFor(encoder),
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
      onProgress: (next) => progress.push(next),
    })

    // No duplicate scene capture: exactly one render per scheduled sample.
    expect(fake.sizes).toEqual([[2, 2, false]])
    expect(fake.renderCalls).toBe(4)
    expect(fake.disposed).toBe(true)
    expect(fake.contextLost).toBe(true)

    // Captured RGBA reaches the static encoder unchanged and in order.
    expect(encoder.inputs).toHaveLength(4)
    for (let index = 0; index < 4; index += 1) {
      expect(encoder.inputs[index].width).toBe(2)
      expect(encoder.inputs[index].height).toBe(2)
      expect(encoder.inputs[index].quality).toBe(80)
      expect(encoder.inputs[index].transparent).toBe(true)
      expect(Array.from(encoder.inputs[index].rgba)).toEqual(
        Array.from(clean.frames[index].rgba),
      )
    }

    // Pipeline bytes equal the canonical encoder output for the clean frames
    // and rational schedule (preview == save bytes).
    const canonicalEncoder = new FixtureStaticEncoder()
    const directBytes = await encodeWebpAnimation({
      width: 2,
      height: 2,
      schedule: snapshot.plan.schedule,
      capability: capabilityFor(canonicalEncoder),
      encoder: canonicalEncoder,
      captureFrame: (index) => clean.frames[index].rgba,
      transparent: true,
      background: [0, 0, 0, 0],
      repeat: true,
    })
    expect(Array.from(bytes)).toEqual(Array.from(directBytes))

    const decoded = independentParseAnimation(bytes)
    expect(decoded.canvasWidth).toBe(2)
    expect(decoded.canvasHeight).toBe(2)
    // VP8X animation (0x02) + alpha (0x10) flags.
    expect(decoded.flagsByte & 0x02).toBe(0x02)
    expect(decoded.flagsByte & 0x10).toBe(0x10)
    expect(decoded.backgroundBytes).toEqual([0, 0, 0, 0])
    expect(decoded.loopCount).toBe(0)
    expect(decoded.frames).toHaveLength(4)
    // 24 fps cumulative boundaries: 42, 83, 125, 167 => 42,41,42,42 ms.
    expect(decoded.frames.map((frame) => frame.durationMs)).toEqual([
      42, 41, 42, 42,
    ])
    expect(
      decoded.frames.reduce((sum, frame) => sum + frame.durationMs, 0),
    ).toBe(167)
    const fixtures = [FRAME_A_LOSSY_ALPHA, FRAME_B_LOSSY_ALPHA]
    for (let index = 0; index < decoded.frames.length; index += 1) {
      const frame = decoded.frames[index]
      expect(frame.x).toBe(0)
      expect(frame.y).toBe(0)
      expect(frame.width).toBe(2)
      expect(frame.height).toBe(2)
      // Default full-frame controls: disposal background (bit 0) and source
      // replacement / do-not-blend (bit 1).
      expect(frame.disposalBit).toBe(1)
      expect(frame.blendBit).toBe(1)
      expect(frame.chunks.map((chunk) => chunk.fourcc)).toEqual(['ALPH', 'VP8 '])
      expect(
        sameChunks(
          frame.chunks,
          independentStaticImageChunks(fixtures[index % fixtures.length]),
        ),
      ).toBe(true)
    }

    const captureProgress = progress.filter((item) => item.stage === 'capture')
    const encodeProgress = progress.filter((item) => item.stage === 'encode')
    expect(captureProgress.map((item) => item.completed)).toEqual([1, 2, 3, 4])
    expect(encodeProgress.map((item) => item.completed)).toEqual([1, 2, 3, 4])
    expect(
      [...captureProgress, ...encodeProgress].every((item) => item.total === 4),
    ).toBe(true)
  })

  it('composites a solid background opaque consistently with GIF/APNG math and keeps play-once metadata', async () => {
    stubCanvas()
    const snapshot = makeSnapshot({
      width: 2,
      height: 2,
      endFrame: 1,
      repeat: false,
      background: { kind: 'solid', color: [10, 20, 30] },
    })
    const clean = await captureAnimationGifFrames(snapshot, {
      rendererFactory: () =>
        new PatternRenderer() as unknown as THREE.WebGLRenderer,
    })
    const encoder = new FixtureStaticEncoder({
      frames: [FRAME_A_OPAQUE],
    })
    const fake = new PatternRenderer()
    const bytes = await exportAnimationWebp(snapshot, {
      capability: capabilityFor(encoder),
      rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    })

    // Play-once includes the terminal endpoint pose.
    const decoded = independentParseAnimation(bytes)
    expect(decoded.frames).toHaveLength(2)
    expect(decoded.loopCount).toBe(1)
    expect(decoded.frames.map((frame) => frame.durationMs)).toEqual([42, 41])
    // Opaque output advertises animation only (no alpha flag).
    expect(decoded.flagsByte & 0x02).toBe(0x02)
    expect(decoded.flagsByte & 0x10).toBe(0x00)
    expect(decoded.backgroundBytes).toEqual([30, 20, 10, 255])

    expect(encoder.inputs).toHaveLength(2)
    for (let index = 0; index < 2; index += 1) {
      const expected = clean.frames[index].rgba.slice()
      compositeRgbaOntoBackground(expected, [10, 20, 30])
      expect(Array.from(encoder.inputs[index].rgba)).toEqual(Array.from(expected))
      for (let offset = 3; offset < expected.length; offset += 4) {
        expect(encoder.inputs[index].rgba[offset]).toBe(255)
      }
    }
    // Capture RGBA remains untouched by opaque composition.
    expect(clean.frames[0].rgba[3]).toBe(255)
    expect(clean.frames[0].rgba[(1 * 2 + 0) * 4 + 3]).toBe(96)
  })

  it('probes canvas hosts asynchronously and reports MIME, extension and alpha capability before capture', async () => {
    stubCanvas()
    const snapshot = makeSnapshot({
      width: 2,
      height: 2,
      endFrame: 2,
      repeat: true,
    })
    for (const mode of ['toBlob', 'convertToBlob'] as const) {
      const host = fakeWebpHost({
        mode,
        bytes: FRAME_A_LOSSY_ALPHA,
      })
      const capability = await probeWebpAnimationCapability(host)
      expect(capability.supported).toBe(true)
      expect(capability.alphaSupported).toBe(true)
      expect(capability.status).toBe('supported')
      expect(capability.mimeType).toBe('image/webp')
      expect(capability.extension).toBe('.webp')

      const fake = new PatternRenderer()
      const bytes = await exportAnimationWebp(snapshot, {
        host,
        rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
      })
      const decoded = independentParseAnimation(bytes)
      expect(decoded.frames).toHaveLength(2)
      expect(decoded.flagsByte & 0x10).toBe(0x10)
      expect(fake.renderCalls).toBe(2)
      expect(fake.disposed).toBe(true)
    }

    // Opaque-only host: transparent jobs reject before capture, solid jobs run.
    const opaqueHost = fakeWebpHost({
      mode: 'convertToBlob',
      bytes: FRAME_A_OPAQUE,
    })
    const opaqueCapability = await probeWebpAnimationCapability(opaqueHost)
    expect(opaqueCapability.status).toBe('opaque-only')
    expect(opaqueCapability.alphaSupported).toBe(false)
    const transparentFactory = vi.fn(() =>
      new PatternRenderer() as unknown as THREE.WebGLRenderer,
    )
    await expect(
      exportAnimationWebp(snapshot, {
        host: opaqueHost,
        rendererFactory: transparentFactory,
      }),
    ).rejects.toThrow(/transparency is unavailable/)
    expect(transparentFactory).not.toHaveBeenCalled()

    const solidSnapshot = makeSnapshot({
      width: 2,
      height: 2,
      endFrame: 2,
      repeat: true,
      background: { kind: 'solid', color: [10, 20, 30] },
    })
    const solidFake = new PatternRenderer()
    const solidBytes = await exportAnimationWebp(solidSnapshot, {
      host: opaqueHost,
      rendererFactory: () => solidFake as unknown as THREE.WebGLRenderer,
    })
    expect(independentParseAnimation(solidBytes).frames).toHaveLength(2)
    expect(solidFake.disposed).toBe(true)
  })

  it('explains unavailable targets and missing encoders before any capture', async () => {
    stubCanvas()
    const snapshot = makeSnapshot({
      width: 2,
      height: 2,
      endFrame: 2,
      repeat: true,
    })

    const noCanvasFactory = vi.fn(() =>
      new PatternRenderer() as unknown as THREE.WebGLRenderer,
    )
    await expect(
      exportAnimationWebp(snapshot, {
        host: null,
        rendererFactory: noCanvasFactory,
      }),
    ).rejects.toThrow(/Animated WebP is unavailable on this target: no canvas runtime/)
    expect(noCanvasFactory).not.toHaveBeenCalled()

    // Host exists but has no toBlob/convertToBlob.
    const missingEncoderHost: WebpCanvasHost = {
      createCanvas: () => ({
        width: 2,
        height: 2,
        getContext: () => ({ putImageData() {} }),
      }),
      createImageData: (data, width, height) => ({ data, width, height }),
    }
    const missingFactory = vi.fn(() =>
      new PatternRenderer() as unknown as THREE.WebGLRenderer,
    )
    await expect(
      exportAnimationWebp(snapshot, {
        host: missingEncoderHost,
        rendererFactory: missingFactory,
      }),
    ).rejects.toThrow(/cannot encode static WebP frames \(toBlob\/convertToBlob is missing\)/)
    expect(missingFactory).not.toHaveBeenCalled()

    // Explicit encoder absence seam.
    const encoderAbsentFactory = vi.fn(() =>
      new PatternRenderer() as unknown as THREE.WebGLRenderer,
    )
    await expect(
      exportAnimationWebp(snapshot, {
        capability: capabilityFor(new FixtureStaticEncoder()),
        encoder: null,
        rendererFactory: encoderAbsentFactory,
      }),
    ).rejects.toThrow(/no static WebP frame encoder was provided/)
    expect(encoderAbsentFactory).not.toHaveBeenCalled()

    // Opaque-only capability rejects transparent jobs before capture.
    const alphaFactory = vi.fn(() =>
      new PatternRenderer() as unknown as THREE.WebGLRenderer,
    )
    await expect(
      exportAnimationWebp(snapshot, {
        capability: capabilityFor(new FixtureStaticEncoder(), {
          alphaSupported: false,
        }),
        rendererFactory: alphaFactory,
      }),
    ).rejects.toThrow(/transparency is unavailable/)
    expect(alphaFactory).not.toHaveBeenCalled()

    // resolveWebpRenderEncoder reports the capability and encoder for callers
    // that need to display availability before starting a job.
    const encoder = new FixtureStaticEncoder()
    const resolved = await resolveWebpRenderEncoder(
      capabilityFor(encoder),
      undefined,
      { transparent: true },
    )
    expect(resolved.capability.mimeType).toBe('image/webp')
    expect(resolved.capability.extension).toBe('.webp')
    expect(resolved.encoder).toBe(encoder)
  })

  it('rejects one-frame fallback and malformed/oversized jobs before capture', async () => {
    stubCanvas()
    const rendererFactory = vi.fn(() =>
      new PatternRenderer() as unknown as THREE.WebGLRenderer,
    )
    const capability = capabilityFor(new FixtureStaticEncoder())

    const singleFrame = makeSnapshot({
      width: 2,
      height: 2,
      endFrame: 1,
      repeat: true,
    })
    expect(singleFrame.plan.schedule.samples).toHaveLength(1)
    await expect(
      exportAnimationWebp(singleFrame, { capability, rendererFactory }),
    ).rejects.toThrow(/at least 2 frames; refusing a one-frame animated fallback/)

    const base = makeSnapshot({
      width: 2,
      height: 2,
      endFrame: 4,
      repeat: true,
    })
    const cases: Array<[Parameters<typeof exportAnimationWebp>[0], Parameters<typeof exportAnimationWebp>[1], RegExp]> = [
      [
        { ...base, plan: { ...base.plan, width: 0 } },
        { capability },
        /Animated WebP width must be an integer/,
      ],
      [
        { ...base, plan: { ...base.plan, height: 1025 } },
        { capability },
        /Animated WebP height must be an integer/,
      ],
      [
        { ...base, plan: { ...base.plan, width: 1.5 } },
        { capability },
        /Animated WebP width must be an integer/,
      ],
      [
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
        { capability },
        /without scheduled frames/,
      ],
      [
        base,
        { capability, limits: { maxFrames: 2 } },
        /exceeding the 2-frame limit/,
      ],
      [
        base,
        { capability, limits: { maxEstimatedWork: 4 } },
        /estimated work 16 pixel-frames exceeds the 4 pixel-frame limit/,
      ],
      [
        base,
        { capability, limits: { maxPixelsPerFrame: 2 } },
        /per-frame limit/,
      ],
    ]
    const emptyDocument = createProject({
      name: 'Empty',
      parts: [],
      clips: [makeClip()],
    })
    cases.push([
      { ...base, document: emptyDocument },
      { capability },
      /no parts to export/,
    ])
    cases.push([
      { ...base, hiddenPartIds: new Set(['part-box']) },
      { capability },
      /All parts are hidden/,
    ])
    for (const [snapshot, options, pattern] of cases) {
      await expect(
        exportAnimationWebp(snapshot, {
          ...options,
          rendererFactory,
        }),
      ).rejects.toThrow(pattern)
    }
    expect(rendererFactory).not.toHaveBeenCalled()
  })

  it('rejects oversized output bytes and disposes the capture session', async () => {
    stubCanvas()
    const snapshot = makeSnapshot({
      width: 2,
      height: 2,
      endFrame: 2,
      repeat: true,
    })
    const fake = new PatternRenderer()
    await expect(
      exportAnimationWebp(snapshot, {
        capability: capabilityFor(new FixtureStaticEncoder()),
        limits: { maxBytes: 30 },
        rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
      }),
    ).rejects.toThrow(/output would exceed the 30-byte limit/)
    expect(fake.disposed).toBe(true)
    expect(fake.contextLost).toBe(true)
  })

  it('cancels before probe, during capture and during encode, releasing resources each time', async () => {
    stubCanvas()
    const snapshot = makeSnapshot({
      width: 2,
      height: 2,
      endFrame: 4,
      repeat: true,
    })

    const preAborted = new AbortController()
    preAborted.abort()
    const preFactory = vi.fn(() =>
      new PatternRenderer() as unknown as THREE.WebGLRenderer,
    )
    await expect(
      exportAnimationWebp(snapshot, {
        capability: capabilityFor(new FixtureStaticEncoder()),
        signal: preAborted.signal,
        rendererFactory: preFactory,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(preFactory).not.toHaveBeenCalled()

    const captureController = new AbortController()
    const captureFake = new PatternRenderer()
    let captureError: unknown
    try {
      await exportAnimationWebp(snapshot, {
        capability: capabilityFor(new FixtureStaticEncoder()),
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
      await exportAnimationWebp(snapshot, {
        capability: capabilityFor(new FixtureStaticEncoder()),
        signal: encodeController.signal,
        rendererFactory: () =>
          encodeFake as unknown as THREE.WebGLRenderer,
        onProgress: (progress) => {
          if (progress.stage === 'encode' && progress.completed === 1) {
            encodeController.abort()
          }
        },
      })
    } catch (error) {
      encodeError = error
    }
    expect((encodeError as Error).name).toBe('AbortError')
    expect(encodeFake.renderCalls).toBe(1)
    expect(encodeFake.disposed).toBe(true)
    expect(encodeFake.contextLost).toBe(true)

    // A rerun after cancellation succeeds with a fresh session.
    const rerunFake = new PatternRenderer()
    const bytes = await exportAnimationWebp(snapshot, {
      capability: capabilityFor(new FixtureStaticEncoder()),
      rendererFactory: () => rerunFake as unknown as THREE.WebGLRenderer,
    })
    expect(independentParseAnimation(bytes).frames).toHaveLength(4)
    expect(rerunFake.disposed).toBe(true)
  })

  it('streams a long clip with bounded progress and complete frame coverage', async () => {
    stubCanvas()
    const snapshot = makeSnapshot({
      width: 2,
      height: 2,
      endFrame: 48,
      repeat: true,
    })
    const encoder = new FixtureStaticEncoder({ record: false })
    const fake = new PatternRenderer()
    let maxCapture = 0
    let maxEncode = 0
    const bytes = await exportAnimationWebp(snapshot, {
      capability: capabilityFor(encoder),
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
    expect(fake.contextLost).toBe(true)
    const decoded = independentParseAnimation(bytes)
    expect(decoded.frames).toHaveLength(48)
    expect(
      decoded.frames.reduce((sum, frame) => sum + frame.durationMs, 0),
    ).toBe(2000)
    expect(decoded.flagsByte & 0x10).toBe(0x10)
  })
})
