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
import {
  exportAnimationWebm,
  resolveWebmRenderCapability,
  webmOpaqueBackgroundFor,
  WEBM_VIDEO_EXTENSION,
  WEBM_VIDEO_FALLBACK_MESSAGE,
  WEBM_VIDEO_FORMAT,
  WEBM_VIDEO_MIME_TYPE,
  type WebmRenderOptions,
} from './webmVideoRenderer'
import {
  compositeOpaqueRgba,
  webmFrameTiming,
  type WebmEncodedChunkLike,
  type WebmVideoCapability,
  type WebmVideoEncodeMetrics,
  type WebmVideoEncoderConfig,
  type WebmVideoEncoderConstructor,
  type WebmVideoEncoderInit,
  type WebmVideoEncoderInstance,
  type WebmVideoFrameConstructor,
  type WebmVideoFrameInit,
  type WebmVideoFrameInstance,
  type WebmVideoRuntime,
} from './webmVideoEncoder'

function patternPixel(
  x: number,
  y: number,
  width: number,
  callIndex: number,
): readonly [number, number, number, number] {
  if (x === 0 && y === 0) {
    return [(10 + callIndex * 17) & 0xff, 20, 30, 255]
  }
  if (x === width - 1 && y === 1) {
    return [5, 250, 15, 255]
  }
  const edge = callIndex % width
  if (x === edge) {
    const alphas = [0, 96, 128, 160]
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
    name: 'WebM test',
    parts: [
      createPrimitivePart({ id: 'part-box', name: 'Box', kind: 'box' }),
    ],
    clips: [clip],
  })
}

function makeSnapshot(options: {
  width?: number
  height?: number
  endFrame?: number
  frameStep?: number
  speed?: number
  repeat?: boolean
  background?: GifCaptureSnapshot['plan']['background']
  hiddenPartIds?: ReadonlySet<string>
} = {}): GifCaptureSnapshot {
  const clip = makeClip(options.endFrame ?? 4)
  const document = makeDocument(clip)
  const hiddenPartIds = options.hiddenPartIds ?? new Set<string>()
  const plan = planGifExport(
    document,
    clip.id,
    {
      width: options.width ?? 4,
      height: options.height ?? 2,
      ...(options.repeat === undefined ? {} : { repeat: options.repeat }),
      ...(options.frameStep === undefined
        ? {}
        : { frameStep: options.frameStep }),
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

interface FakeBehavior {
  readonly supported?: Record<string, boolean>
  readonly failFlush?: (call: number) => Error | null
  readonly errorCallbackOnFlush?: string
  readonly failConfig?: string
}

function createFakeRuntime(behavior: FakeBehavior = {}) {
  const videoFrames: FakeVideoFrame[] = []
  const encoders: FakeEncoder[] = []
  const configs: WebmVideoEncoderConfig[] = []
  const probeConfigs: WebmVideoEncoderConfig[] = []
  let maxQueue = 0

  class FakeVideoFrame implements WebmVideoFrameInstance {
    readonly timestamp: number
    readonly duration: number | undefined
    readonly data: Uint8Array
    readonly init: WebmVideoFrameInit
    closeCalls = 0

    constructor(data: Uint8Array, init: WebmVideoFrameInit) {
      this.data = new Uint8Array(data)
      this.init = init
      this.timestamp = init.timestamp
      this.duration = init.duration
      videoFrames.push(this)
    }

    get closed(): boolean {
      return this.closeCalls > 0
    }

    close(): void {
      this.closeCalls += 1
    }
  }

  class FakeEncoder implements WebmVideoEncoderInstance {
    state = 'unconfigured'
    encodeQueueSize = 0
    config: WebmVideoEncoderConfig | null = null
    closedCalls = 0
    readonly encodeCalls: Array<{ readonly keyFrame: boolean }> = []
    private pending: Array<{
      readonly frame: FakeVideoFrame
      readonly keyframe: boolean
      readonly serial: number
    }> = []
    private nextSerial = 1

    constructor(private readonly init: WebmVideoEncoderInit) {
      encoders.push(this)
    }

    static async isConfigSupported(
      config: WebmVideoEncoderConfig,
    ): Promise<{ supported: boolean }> {
      probeConfigs.push(config)
      const supported = behavior.supported ?? {}
      const name =
        config.codec === 'vp8'
          ? 'vp8'
          : config.codec === 'vp09.00.10.08'
            ? 'vp9'
            : config.codec
      return { supported: supported[name] ?? true }
    }

    configure(config: WebmVideoEncoderConfig): void {
      if (behavior.failConfig !== undefined) {
        throw new Error(behavior.failConfig)
      }
      this.config = config
      configs.push(config)
      this.state = 'configured'
    }

    encode(
      frame: WebmVideoFrameInstance,
      options?: { keyFrame?: boolean },
    ): void {
      const keyFrame = options?.keyFrame === true
      this.encodeCalls.push({ keyFrame })
      this.pending.push({
        frame: frame as FakeVideoFrame,
        keyframe: keyFrame,
        serial: this.nextSerial,
      })
      this.nextSerial += 1
      this.encodeQueueSize = this.pending.length
      maxQueue = Math.max(maxQueue, this.encodeQueueSize)
    }

    private emitAll(): void {
      const items = this.pending
      this.pending = []
      this.encodeQueueSize = 0
      for (const item of items) {
        const payload = Uint8Array.from([
          0xde,
          0xad,
          0xbe,
          0xef,
          item.serial & 0xff,
          (item.serial >> 8) & 0xff,
          item.frame.timestamp & 0xff,
        ])
        const chunk: WebmEncodedChunkLike = {
          type: item.keyframe ? 'key' : 'delta',
          timestamp: item.frame.timestamp,
          duration: item.frame.duration ?? null,
          byteLength: payload.length,
          copyTo(destination: Uint8Array): void {
            destination.set(payload)
          },
        }
        this.init.output(chunk, {})
      }
    }

    async flush(): Promise<void> {
      if (behavior.failFlush !== undefined) {
        const failure = behavior.failFlush(this.nextSerial)
        if (failure !== null) {
          throw failure
        }
      }
      this.emitAll()
      if (behavior.errorCallbackOnFlush !== undefined) {
        this.init.error(new Error(behavior.errorCallbackOnFlush))
      }
    }

    close(): void {
      if (this.state === 'closed') {
        return
      }
      this.closedCalls += 1
      this.state = 'closed'
      this.encodeQueueSize = 0
      this.pending = []
    }
  }

  const runtime: WebmVideoRuntime = {
    VideoEncoder:
      FakeEncoder as unknown as WebmVideoEncoderConstructor,
    VideoFrame:
      FakeVideoFrame as unknown as WebmVideoFrameConstructor,
  }
  return {
    runtime,
    videoFrames,
    encoders,
    configs,
    probeConfigs,
    maxQueue: () => maxQueue,
  }
}

function containsAscii(bytes: Uint8Array, text: string): boolean {
  const needle = Array.from(text, (char) => char.charCodeAt(0))
  outer: for (let start = 0; start <= bytes.length - needle.length; start += 1) {
    for (let index = 0; index < needle.length; index += 1) {
      if (bytes[start + index] !== needle[index]) {
        continue outer
      }
    }
    return true
  }
  return false
}

function rendererOption(
  fake: PatternRenderer,
  overrides: WebmRenderOptions = {},
): WebmRenderOptions {
  return {
    rendererFactory: () => fake as unknown as THREE.WebGLRenderer,
    ...overrides,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('WebM video capture pipeline', () => {
  it('streams planned samples from clean capture into a muxed WebM with plan timing, opaque background and moving frames', async () => {
    stubCanvas()
    const snapshot = makeSnapshot({
      width: 4,
      height: 2,
      endFrame: 4,
      frameStep: 1,
      repeat: true,
      background: { kind: 'transparent' },
    })
    expect(snapshot.plan.schedule.sourceFrames).toEqual([0, 1, 2, 3])
    const timing = webmFrameTiming(snapshot.plan.schedule)
    expect(timing.frameCount).toBe(4)
    expect(timing.timestampsMs).toEqual([0, 42, 83, 125])
    expect(timing.durationMs).toBe(167)

    const clean = await captureAnimationGifFrames(snapshot, {
      rendererFactory: () =>
        new PatternRenderer() as unknown as THREE.WebGLRenderer,
    })
    expect(clean.frames).toHaveLength(4)

    const fakeRuntime = createFakeRuntime()
    const fakeRenderer = new PatternRenderer()
    const progress: GifExportProgress[] = []
    let metrics: WebmVideoEncodeMetrics | null = null
    const bytes = await exportAnimationWebm(
      snapshot,
      rendererOption(fakeRenderer, {
        runtime: fakeRuntime.runtime,
        onProgress: (next) => progress.push(next),
        onMetrics: (value) => {
          metrics = value
        },
      }),
    )

    // No duplicate scene capture: one render per schedule sample, disposed.
    expect(fakeRenderer.sizes).toEqual([[4, 2, false]])
    expect(fakeRenderer.renderCalls).toBe(4)
    expect(fakeRenderer.disposed).toBe(true)
    expect(fakeRenderer.contextLost).toBe(true)

    // Codec selected by probe, configured from plan/size and one pass only.
    expect(fakeRuntime.probeConfigs).toEqual([
      {
        codec: 'vp8',
        width: 4,
        height: 2,
        bitrate: expect.any(Number),
        framerate: 24,
      },
    ])
    expect(fakeRuntime.configs).toEqual([
      {
        codec: 'vp8',
        width: 4,
        height: 2,
        bitrate: expect.any(Number),
        framerate: 24,
      },
    ])
    expect(fakeRuntime.encoders).toHaveLength(1)
    expect(fakeRuntime.encoders[0].closedCalls).toBe(1)
    expect(fakeRuntime.encoders[0].encodeCalls).toEqual([
      { keyFrame: true },
      { keyFrame: false },
      { keyFrame: false },
      { keyFrame: false },
    ])

    // Simulated WebCodecs frames came from the clean capture and are released.
    expect(fakeRuntime.videoFrames).toHaveLength(4)
    expect(fakeRuntime.videoFrames.every((frame) => frame.closed)).toBe(true)
    expect(fakeRuntime.videoFrames.every((frame) => frame.closeCalls === 1)).toBe(
      true,
    )
    expect(
      fakeRuntime.videoFrames.map((frame) => frame.timestamp),
    ).toEqual(timing.timestampsMs.map((ms) => ms * 1000))
    expect(
      fakeRuntime.videoFrames.map((frame) => frame.duration),
    ).toEqual(timing.durationsMs.map((ms) => ms * 1000))

    // Explicit opaque background: transparent dialog choice composites onto
    // transparent black video background; alpha is 255 everywhere.
    expect(webmOpaqueBackgroundFor({ kind: 'transparent' })).toEqual([
      0, 0, 0,
    ])
    for (let index = 0; index < 4; index += 1) {
      const expected = compositeOpaqueRgba(
        clean.frames[index].rgba,
        4,
        2,
        [0, 0, 0],
      )
      expect(Array.from(fakeRuntime.videoFrames[index].data)).toEqual(
        Array.from(expected),
      )
      for (let offset = 3; offset < expected.length; offset += 4) {
        expect(fakeRuntime.videoFrames[index].data[offset]).toBe(255)
      }
    }
    // Transparent corner becomes opaque black; moving frames differ.
    expect(Array.from(fakeRuntime.videoFrames[0].data.subarray(0, 4))).toEqual([
      10, 20, 30, 255,
    ])
    expect(
      Array.from(fakeRuntime.videoFrames[0].data.subarray((1 * 4 + 2) * 4, (1 * 4 + 2) * 4 + 4)),
    ).toEqual([0, 0, 0, 255])
    expect(
      Array.from(fakeRuntime.videoFrames[1].data.subarray(0, 4)),
    ).not.toEqual(Array.from(fakeRuntime.videoFrames[0].data.subarray(0, 4)))

    // Output is a muxed EBML/WebM file, never the raw encoder chunk stream.
    expect(bytes).toBeInstanceOf(Uint8Array)
    expect(Array.from(bytes.subarray(0, 4))).toEqual([0x1a, 0x45, 0xdf, 0xa3])
    expect(containsAscii(bytes, 'webm')).toBe(true)
    expect(containsAscii(bytes, 'V_VP8')).toBe(true)
    expect(containsAscii(bytes, 'Lowpoly Modler')).toBe(true)
    expect(bytes.length).toBeGreaterThan(4 * 7)
    expect(Array.from(bytes.subarray(0, 4))).not.toEqual([
      0xde, 0xad, 0xbe, 0xef,
    ])
    expect(WEBM_VIDEO_MIME_TYPE).toBe('video/webm')
    expect(WEBM_VIDEO_EXTENSION).toBe('.webm')
    expect(WEBM_VIDEO_FORMAT.loop).toBe(false)

    expect(progress.filter((item) => item.stage === 'capture').map((item) => item.completed)).toEqual([1, 2, 3, 4])
    expect(progress.filter((item) => item.stage === 'encode').map((item) => item.completed)).toEqual([1, 2, 3, 4])
    expect(metrics).toMatchObject({
      codec: 'vp8',
      width: 4,
      height: 2,
      frameCount: 4,
      createdVideoFrames: 4,
      releasedVideoFrames: 4,
      maxEncodeQueueSize: 2,
      encodedChunks: 4,
      outputBytes: bytes.length,
      outcome: 'completed',
    })
  })

  it('composites a solid background onto the chosen opaque color', async () => {
    stubCanvas()
    const snapshot = makeSnapshot({
      width: 4,
      height: 2,
      endFrame: 2,
      background: { kind: 'solid', color: [10, 20, 30] },
    })
    const clean = await captureAnimationGifFrames(snapshot, {
      rendererFactory: () =>
        new PatternRenderer() as unknown as THREE.WebGLRenderer,
    })
    const fakeRuntime = createFakeRuntime()
    const fakeRenderer = new PatternRenderer()
    const bytes = await exportAnimationWebm(
      snapshot,
      rendererOption(fakeRenderer, { runtime: fakeRuntime.runtime }),
    )
    expect(webmOpaqueBackgroundFor(snapshot.plan.background)).toEqual([
      10, 20, 30,
    ])
    for (let index = 0; index < 2; index += 1) {
      const expected = compositeOpaqueRgba(
        clean.frames[index].rgba,
        4,
        2,
        [10, 20, 30],
      )
      expect(Array.from(fakeRuntime.videoFrames[index].data)).toEqual(
        Array.from(expected),
      )
    }
    expect(
      Array.from(fakeRuntime.videoFrames[0].data.subarray((1 * 4 + 2) * 4, (1 * 4 + 2) * 4 + 4)),
    ).toEqual([10, 20, 30, 255])
    expect(bytes[0]).toBe(0x1a)
  })

  it('falls back to VP9 when VP8 is unavailable and plays one non-looping pass', async () => {
    stubCanvas()
    const snapshot = makeSnapshot({
      width: 4,
      height: 2,
      endFrame: 2,
      repeat: true,
    })
    const fakeRuntime = createFakeRuntime({
      supported: { vp8: false, vp9: true },
    })
    const fakeRenderer = new PatternRenderer()
    const bytes = await exportAnimationWebm(
      snapshot,
      rendererOption(fakeRenderer, {
        runtime: fakeRuntime.runtime,
      }),
    )
    expect(fakeRuntime.encoders).toHaveLength(1)
    expect(fakeRuntime.encoders[0].config?.codec).toBe('vp09.00.10.08')
    expect(containsAscii(bytes, 'V_VP9')).toBe(true)
    expect(fakeRenderer.renderCalls).toBe(2)
  })

  it('explains unsupported codec/runtime before any capture and reports fallback message', async () => {
    stubCanvas()
    const snapshot = makeSnapshot({ width: 4, height: 2, endFrame: 2 })
    const unsupportedRuntime = createFakeRuntime({
      supported: { vp8: false, vp9: false },
    })
    const factory = vi.fn(
      () => new PatternRenderer() as unknown as THREE.WebGLRenderer,
    )
    await expect(
      exportAnimationWebm(
        snapshot,
        rendererOption(new PatternRenderer(), {
          runtime: unsupportedRuntime.runtime,
          rendererFactory: factory,
        }),
      ),
    ).rejects.toThrow(/no supported VP8\/VP9 WebCodecs encoder/)
    expect(factory).not.toHaveBeenCalled()
    expect(unsupportedRuntime.encoders).toHaveLength(0)
    expect(unsupportedRuntime.videoFrames).toHaveLength(0)

    const missingRuntimeFactory = vi.fn(
      () => new PatternRenderer() as unknown as THREE.WebGLRenderer,
    )
    await expect(
      exportAnimationWebm(snapshot, {
        runtime: {},
        rendererFactory: missingRuntimeFactory,
      }),
    ).rejects.toThrow(/WebCodecs VideoEncoder and VideoFrame are unavailable/)
    await expect(
      exportAnimationWebm(snapshot, {
        runtime: {},
        rendererFactory: missingRuntimeFactory,
      }),
    ).rejects.toThrow(/Export an animated GIF instead\./)
    expect(missingRuntimeFactory).not.toHaveBeenCalled()

    const injectedFactory = vi.fn(
      () => new PatternRenderer() as unknown as THREE.WebGLRenderer,
    )
    const unsupportedCapability: WebmVideoCapability = {
      supported: false,
      container: 'webm',
      mimeType: 'video/webm',
      extension: '.webm',
      reason: 'no-vp8-vp9',
      fallback: WEBM_VIDEO_FALLBACK_MESSAGE,
      message: `WebM video export is unavailable on this target (no-vp8-vp9). ${WEBM_VIDEO_FALLBACK_MESSAGE}`,
    }
    await expect(
      exportAnimationWebm(snapshot, {
        capability: unsupportedCapability,
        rendererFactory: injectedFactory,
      }),
    ).rejects.toThrow(WEBM_VIDEO_FALLBACK_MESSAGE)
    expect(injectedFactory).not.toHaveBeenCalled()

    const capability = await resolveWebmRenderCapability(
      { runtime: createFakeRuntime().runtime },
      { width: 4, height: 2, effectiveFps: 24 },
    )
    expect(capability.supported).toBe(true)
    expect(capability.codec).toBe('vp8')
    expect(capability.mimeType).toBe('video/webm')
    expect(capability.extension).toBe('.webm')
  })

  it('rejects odd and invalid dimensions before probe or capture', async () => {
    stubCanvas()
    const oddSnapshot = makeSnapshot({ width: 3, height: 2, endFrame: 2 })
    const oddRuntime = createFakeRuntime()
    const oddFactory = vi.fn(
      () => new PatternRenderer() as unknown as THREE.WebGLRenderer,
    )
    await expect(
      exportAnimationWebm(
        oddSnapshot,
        rendererOption(new PatternRenderer(), {
          runtime: oddRuntime.runtime,
          rendererFactory: oddFactory,
        }),
      ),
    ).rejects.toThrow(/even/i)
    expect(oddRuntime.probeConfigs).toHaveLength(0)
    expect(oddFactory).not.toHaveBeenCalled()

    const hiddenSnapshot = {
      ...makeSnapshot({ width: 4, height: 2, endFrame: 2 }),
      hiddenPartIds: new Set(['part-box']),
    }
    const hiddenFactory = vi.fn(
      () => new PatternRenderer() as unknown as THREE.WebGLRenderer,
    )
    await expect(
      exportAnimationWebm(
        hiddenSnapshot,
        rendererOption(new PatternRenderer(), {
          runtime: oddRuntime.runtime,
          rendererFactory: hiddenFactory,
        }),
      ),
    ).rejects.toThrow(/All parts are hidden/)
    expect(hiddenFactory).not.toHaveBeenCalled()
  })

  it('cancels between frames, disposing capture and releasing/zeroing resources', async () => {
    stubCanvas()
    const snapshot = makeSnapshot({ width: 4, height: 2, endFrame: 4 })
    const fakeRuntime = createFakeRuntime()
    const fakeRenderer = new PatternRenderer()
    const controller = new AbortController()
    const metrics: WebmVideoEncodeMetrics[] = []
    await expect(
      exportAnimationWebm(
        snapshot,
        rendererOption(fakeRenderer, {
          runtime: fakeRuntime.runtime,
          signal: controller.signal,
          onProgress: (progress) => {
            if (progress.stage === 'encode' && progress.completed === 1) {
              controller.abort()
            }
          },
          onMetrics: (value) => metrics.push(value),
        }),
      ),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(fakeRuntime.encoders).toHaveLength(1)
    expect(fakeRuntime.encoders[0].closedCalls).toBe(1)
    expect(fakeRuntime.videoFrames.length).toBeGreaterThan(0)
    expect(fakeRuntime.videoFrames.every((frame) => frame.closed)).toBe(true)
    expect(fakeRenderer.disposed).toBe(true)
    expect(fakeRenderer.contextLost).toBe(true)
    expect(metrics).toHaveLength(1)
    expect(metrics[0].outcome).toBe('cancelled')
    expect(metrics[0].createdVideoFrames).toBe(
      metrics[0].releasedVideoFrames,
    )
    expect(metrics[0].outputBytes).toBe(0)

    // Already-aborted signal rejects before any capture/probe work.
    const preAborted = new AbortController()
    preAborted.abort()
    const preFactory = vi.fn(
      () => new PatternRenderer() as unknown as THREE.WebGLRenderer,
    )
    await expect(
      exportAnimationWebm(snapshot, {
        signal: preAborted.signal,
        rendererFactory: preFactory,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(preFactory).not.toHaveBeenCalled()
  })

  it('propagates flush and encoder errors with cleanup, released frames and bounded queue', async () => {
    stubCanvas()
    const snapshot = makeSnapshot({ width: 4, height: 2, endFrame: 4 })

    const flushRuntime = createFakeRuntime({
      failFlush: () => new Error('flush exploded'),
    })
    const flushRenderer = new PatternRenderer()
    const flushMetrics: WebmVideoEncodeMetrics[] = []
    await expect(
      exportAnimationWebm(
        snapshot,
        rendererOption(flushRenderer, {
          runtime: flushRuntime.runtime,
          onMetrics: (value) => flushMetrics.push(value),
        }),
      ),
    ).rejects.toThrow('flush exploded')
    expect(flushRenderer.disposed).toBe(true)
    expect(flushRuntime.encoders[0].closedCalls).toBe(1)
    expect(flushRuntime.videoFrames.length).toBeGreaterThan(0)
    expect(flushRuntime.videoFrames.every((frame) => frame.closed)).toBe(true)
    expect(flushMetrics[0].outcome).toBe('failed')
    expect(flushMetrics[0].createdVideoFrames).toBe(
      flushMetrics[0].releasedVideoFrames,
    )

    const callbackRuntime = createFakeRuntime({
      errorCallbackOnFlush: 'encoder callback failure',
    })
    const callbackRenderer = new PatternRenderer()
    await expect(
      exportAnimationWebm(
        snapshot,
        rendererOption(callbackRenderer, {
          runtime: callbackRuntime.runtime,
        }),
      ),
    ).rejects.toThrow('encoder callback failure')
    expect(callbackRenderer.disposed).toBe(true)
    expect(callbackRuntime.encoders[0].closedCalls).toBe(1)
    expect(callbackRuntime.videoFrames.every((frame) => frame.closed)).toBe(true)

    const queueRuntime = createFakeRuntime()
    const queueMetrics: WebmVideoEncodeMetrics[] = []
    await exportAnimationWebm(
      snapshot,
      rendererOption(new PatternRenderer(), {
        runtime: queueRuntime.runtime,
        maxQueueSize: 1,
        onMetrics: (value) => queueMetrics.push(value),
      }),
    )
    expect(queueRuntime.maxQueue()).toBe(1)
    expect(queueMetrics[0].maxEncodeQueueSize).toBe(1)
    expect(queueMetrics[0].flushCount).toBeGreaterThanOrEqual(2)
    expect(queueMetrics[0].releasedVideoFrames).toBe(4)
    expect(queueMetrics[0].createdVideoFrames).toBe(4)
  })

  it('rejects oversized frame jobs before capture', async () => {
    stubCanvas()
    const snapshot = makeSnapshot({ width: 4, height: 2, endFrame: 4 })
    const runtime = createFakeRuntime()
    const factory = vi.fn(
      () => new PatternRenderer() as unknown as THREE.WebGLRenderer,
    )
    await expect(
      exportAnimationWebm(
        snapshot,
        rendererOption(new PatternRenderer(), {
          runtime: runtime.runtime,
          rendererFactory: factory,
          maxFrames: 2,
        }),
      ),
    ).rejects.toThrow(/exceeding the 2-frame limit/)
    expect(factory).not.toHaveBeenCalled()
    expect(runtime.probeConfigs).toHaveLength(0)
  })
})
