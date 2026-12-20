import { describe, expect, it } from 'vitest'
import {
  DEFAULT_WEBM_MAX_QUEUE_SIZE,
  MAX_WEBM_ENCODED_BYTES,
  MAX_WEBM_FRAME_COUNT,
  WEBM_VIDEO_EXTENSION,
  WEBM_VIDEO_FALLBACK_MESSAGE,
  WEBM_VIDEO_FORMAT,
  WEBM_VIDEO_MIME_TYPE,
  WEBM_VIDEO_LOOP,
  compositeOpaqueRgba,
  encodeWebmVideo,
  probeWebmVideoSupport,
  validateWebmDimensions,
  webmFrameTiming,
  webmVideoFileName,
  type WebmEncodedChunkLike,
  type WebmSourceFrame,
  type WebmVideoEncoderConfig,
  type WebmVideoEncodeMetrics,
  type WebmVideoEncoderConstructor,
  type WebmVideoEncoderInit,
  type WebmVideoEncoderInstance,
  type WebmVideoFrameConstructor,
  type WebmVideoFrameInit,
  type WebmVideoFrameInstance,
  type WebmVideoRuntime,
  type WebmVideoScheduleLike,
} from './webmVideoEncoder'
import { gifSampleSchedule } from './gifPlan'
import type { AnimationClip } from '../editor/animationTypes'

interface FakeBehavior {
  /** codec string -> supported; omitted means supported. */
  supported?: Record<string, boolean>
  isConfigSupportedThrows?: string
  omitVideoEncoder?: boolean
  omitVideoFrame?: boolean
  emitOnEncode?: boolean
  allDelta?: boolean
  dropChunkAt?: number
  duplicateChunkAt?: number
  wrongTimestampAt?: number
  failFlush?: (call: number) => Error | null
  errorCallbackOnFlush?: string
  errorOnEncodeAt?: number
}

const PAYLOAD_PREFIX = [0xde, 0xad, 0xbe, 0xef] as const

function payloadFor(serial: number): Uint8Array {
  return Uint8Array.from([
    ...PAYLOAD_PREFIX,
    serial & 0xff,
    (serial >> 8) & 0xff,
  ])
}

function createFakeRuntime(behavior: FakeBehavior = {}) {
  const frames: FakeVideoFrame[] = []
  const encoders: FakeEncoder[] = []
  const configs: WebmVideoEncoderConfig[] = []
  const probeConfigs: WebmVideoEncoderConfig[] = []
  let maxQueue = 0

  class FakeVideoFrame implements WebmVideoFrameInstance {
    readonly timestamp: number
    readonly duration: number | undefined
    readonly init: WebmVideoFrameInit
    readonly data: Uint8Array
    closeCalls = 0

    constructor(data: Uint8Array, init: WebmVideoFrameInit) {
      this.data = new Uint8Array(data)
      this.init = init
      this.timestamp = init.timestamp
      this.duration = init.duration
      frames.push(this)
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
    flushCalls = 0
    encodeCount = 0
    private nextSerial = 1
    private pending: Array<{
      readonly frame: FakeVideoFrame
      readonly keyframe: boolean
      readonly serial: number
    }> = []

    constructor(private readonly init: WebmVideoEncoderInit) {
      encoders.push(this)
    }

    static async isConfigSupported(
      config: WebmVideoEncoderConfig,
    ): Promise<{ supported: boolean }> {
      probeConfigs.push(config)
      if (behavior.isConfigSupportedThrows !== undefined) {
        throw new Error(behavior.isConfigSupportedThrows)
      }
      const supported = behavior.supported ?? {}
      const codecName =
        config.codec === 'vp8'
          ? 'vp8'
          : config.codec === 'vp09.00.10.08'
            ? 'vp9'
            : config.codec
      return { supported: supported[codecName] ?? true }
    }

    configure(config: WebmVideoEncoderConfig): void {
      this.config = config
      configs.push(config)
      this.state = 'configured'
    }

    encode(
      frame: WebmVideoFrameInstance,
      options?: { keyFrame?: boolean },
    ): void {
      this.encodeCount += 1
      if (behavior.errorOnEncodeAt === this.encodeCount) {
        this.init.error(new Error('encoder error callback'))
        return
      }
      const fakeFrame = frame as FakeVideoFrame
      this.pending.push({
        frame: fakeFrame,
        keyframe: behavior.allDelta
          ? false
          : options?.keyFrame === true,
        serial: this.nextSerial,
      })
      this.nextSerial += 1
      this.encodeQueueSize = this.pending.length
      maxQueue = Math.max(maxQueue, this.encodeQueueSize)
      if (behavior.emitOnEncode === true) {
        this.emitAll()
      }
    }

    private emitAll(): void {
      const items = this.pending
      this.pending = []
      this.encodeQueueSize = 0
      for (const item of items) {
        if (behavior.dropChunkAt === item.serial) {
          continue
        }
        const payload = payloadFor(item.serial)
        const timestamp =
          behavior.wrongTimestampAt === item.serial
            ? item.frame.timestamp + 1
            : item.frame.timestamp
        const chunk: WebmEncodedChunkLike = {
          type: item.keyframe ? 'key' : 'delta',
          timestamp,
          duration: item.frame.duration ?? null,
          byteLength: payload.length,
          copyTo(destination: Uint8Array): void {
            destination.set(payload)
          },
        }
        this.init.output(chunk, {})
        if (behavior.duplicateChunkAt === item.serial) {
          this.init.output(chunk, {})
        }
      }
    }

    async flush(): Promise<void> {
      this.flushCalls += 1
      if (behavior.failFlush !== undefined) {
        const failure = behavior.failFlush(this.flushCalls)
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
    ...(behavior.omitVideoEncoder === true
      ? {}
      : {
          VideoEncoder:
            FakeEncoder as unknown as WebmVideoEncoderConstructor,
        }),
    ...(behavior.omitVideoFrame === true
      ? {}
      : {
          VideoFrame:
            FakeVideoFrame as unknown as WebmVideoFrameConstructor,
        }),
  }

  return {
    runtime,
    frames,
    encoders,
    configs,
    probeConfigs,
    maxQueue: () => maxQueue,
  }
}

function makeSchedule(
  frameCount: number,
  fps = 24,
): WebmVideoScheduleLike {
  const samples = Array.from({ length: frameCount }, (_, index) => ({
    sourceFrame: index,
    startSeconds: index / fps,
    durationSeconds: 1 / fps,
  }))
  return {
    samples,
    clock: { durationSeconds: frameCount / fps },
    effectiveFps: fps,
    repeat: true,
    direction: 'forward',
  }
}

function makeFrames(
  frameCount: number,
  width = 4,
  height = 4,
): WebmSourceFrame[] {
  return Array.from({ length: frameCount }, (_, index) => {
    const rgba = new Uint8Array(width * height * 4)
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const offset = pixel * 4
      rgba[offset] = (index * 37 + pixel * 11) & 0xff
      rgba[offset + 1] = (index * 13 + pixel * 5) & 0xff
      rgba[offset + 2] = (index * 71 + pixel * 3) & 0xff
      rgba[offset + 3] = 255
    }
    return { rgba, width, height }
  })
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

function containsBytes(bytes: Uint8Array, needle: Uint8Array): boolean {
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

function realClip(endFrame = 192): AnimationClip {
  return {
    id: 'clip-dock',
    name: 'Dock approach',
    endFrame,
    loop: true,
    tracks: [],
  }
}

describe('probeWebmVideoSupport', () => {
  it('reports a clear unavailable reason and GIF fallback when WebCodecs is absent', async () => {
    const capability = await probeWebmVideoSupport({ runtime: {} })
    expect(capability.supported).toBe(false)
    expect(capability.container).toBe('webm')
    expect(capability.mimeType).toBe('video/webm')
    expect(capability.extension).toBe('.webm')
    expect(capability.reason).toMatch(/VideoEncoder/)
    expect(capability.reason).toMatch(/VideoFrame/)
    expect(capability.fallback).toBe(WEBM_VIDEO_FALLBACK_MESSAGE)
    expect(capability.fallback).toMatch(/animated GIF/i)
    expect(capability.message).toMatch(/unavailable/i)
    expect(capability.message).toMatch(/animated GIF/i)
    expect(capability.codec).toBeUndefined()
  })

  it('reports a missing VideoFrame specifically when only VideoEncoder exists', async () => {
    const fake = createFakeRuntime({ omitVideoFrame: true })
    const capability = await probeWebmVideoSupport({
      runtime: fake.runtime,
    })
    expect(capability.supported).toBe(false)
    expect(capability.reason).toMatch(/VideoFrame/)
    expect(capability.reason).not.toMatch(/VideoEncoder/)
  })

  it('prefers VP8 when both VP8 and VP9 are supported', async () => {
    const fake = createFakeRuntime({
      supported: { vp8: true, vp9: true },
    })
    const capability = await probeWebmVideoSupport({
      runtime: fake.runtime,
      width: 160,
      height: 90,
      frameRate: 24,
      bitrate: 400_000,
      preferredCodecs: ['vp8', 'vp9'],
    })
    expect(capability.supported).toBe(true)
    expect(capability.codec).toBe('vp8')
    expect(capability.codecString).toBe('vp8')
    expect(capability.codecId).toBe('V_VP8')
    expect(capability.mimeType).toBe(WEBM_VIDEO_MIME_TYPE)
    expect(capability.extension).toBe(WEBM_VIDEO_EXTENSION)
    expect(fake.probeConfigs).toEqual([
      {
        codec: 'vp8',
        width: 160,
        height: 90,
        bitrate: 400_000,
        framerate: 24,
      },
    ])
  })

  it('falls back to VP9 when VP8 is not supported', async () => {
    const fake = createFakeRuntime({
      supported: { vp8: false, vp9: true },
    })
    const capability = await probeWebmVideoSupport({
      runtime: fake.runtime,
      preferredCodecs: ['vp8', 'vp9'],
    })
    expect(capability.supported).toBe(true)
    expect(capability.codec).toBe('vp9')
    expect(capability.codecString).toBe('vp09.00.10.08')
    expect(capability.codecId).toBe('V_VP9')
    expect(fake.probeConfigs.map((config) => config.codec)).toEqual([
      'vp8',
      'vp09.00.10.08',
    ])
  })

  it('returns unsupported with reasons when the preferred codec is rejected', async () => {
    const fake = createFakeRuntime({
      supported: { vp8: true, vp9: false },
    })
    const capability = await probeWebmVideoSupport({
      runtime: fake.runtime,
      preferredCodecs: ['vp9'],
    })
    expect(capability.supported).toBe(false)
    expect(capability.reason).toMatch(/vp9/)
    expect(capability.reason).toMatch(/not supported/)
    expect(capability.fallback).toMatch(/animated GIF/i)
    expect(fake.encoders).toHaveLength(0)
  })

  it('surfaces isConfigSupported rejections as a clear reason', async () => {
    const fake = createFakeRuntime({
      isConfigSupportedThrows: 'probe exploded',
    })
    const capability = await probeWebmVideoSupport({
      runtime: fake.runtime,
    })
    expect(capability.supported).toBe(false)
    expect(capability.reason).toMatch(/probe exploded/)
    expect(capability.reason).toMatch(/vp8/)
    expect(capability.reason).toMatch(/vp9/)
  })
})

describe('validateWebmDimensions', () => {
  it('accepts even dimensions within the shared gate', () => {
    expect(validateWebmDimensions(2, 2)).toEqual({ width: 2, height: 2 })
    expect(validateWebmDimensions(960, 540)).toEqual({
      width: 960,
      height: 540,
    })
    expect(validateWebmDimensions(1024, 1024)).toEqual({
      width: 1024,
      height: 1024,
    })
  })

  it('rejects odd, zero, negative, fractional, and out-of-bounds sizes', () => {
    for (const [width, height] of [
      [3, 2],
      [2, 5],
      [0, 2],
      [-2, 2],
      [2.5, 2],
      [1026, 2],
      [2, 2048],
      [Number.NaN, 2],
    ] as const) {
      expect(() => validateWebmDimensions(width, height)).toThrow()
    }
    expect(() => validateWebmDimensions(3, 2)).toThrow(/even/i)
  })
})

describe('webmFrameTiming on shared rational schedules', () => {
  it('derives cumulative millisecond timestamps from a real GIF schedule', () => {
    const schedule = gifSampleSchedule(realClip(192), {
      repeat: true,
      frameStep: 1,
      speed: 1,
      direction: 'forward',
    })
    const timing = webmFrameTiming(schedule)
    expect(timing.frameCount).toBe(192)
    expect(timing.durationMs).toBe(8000)
    expect(timing.timestampsMs[0]).toBe(0)
    expect(timing.timestampsMs[1]).toBe(42)
    expect(timing.timestampsMs[2]).toBe(83)
    expect(timing.timestampsMs[191]).toBe(7958)
    expect(
      timing.durationsMs.reduce((sum, value) => sum + value, 0),
    ).toBe(8000)
    for (let index = 1; index < timing.timestampsMs.length; index += 1) {
      expect(timing.timestampsMs[index]).toBeGreaterThan(
        timing.timestampsMs[index - 1],
      )
    }
  })

  it('keeps ascending presentation timestamps when source frames reverse or speed scales', () => {
    const reversed = gifSampleSchedule(realClip(8), {
      repeat: true,
      startFrame: 0,
      endFrame: 4,
      direction: 'reverse',
      speed: 2,
    })
    const timing = webmFrameTiming(reversed)
    expect(timing.frameCount).toBe(4)
    expect(timing.durationMs).toBe(83)
    expect(timing.timestampsMs).toEqual([0, 21, 42, 63])
    expect(
      timing.durationsMs.reduce((sum, value) => sum + value, 0),
    ).toBe(83)
  })

  it('rejects empty, non-monotone, colliding and mismatched schedules', () => {
    expect(() =>
      webmFrameTiming({
        samples: [],
        clock: { durationSeconds: 1 },
        effectiveFps: 24,
      }),
    ).toThrow(/without frames/i)
    expect(() =>
      webmFrameTiming({
        samples: [
          { startSeconds: 0.5, durationSeconds: 0.5 },
          { startSeconds: 0.25, durationSeconds: 0.5 },
        ],
        clock: { durationSeconds: 1 },
        effectiveFps: 24,
      }),
    ).toThrow(/ascending/i)
    expect(() =>
      webmFrameTiming({
        samples: [
          { startSeconds: 0, durationSeconds: 0.0002 },
          { startSeconds: 0.0002, durationSeconds: 0.0001 },
        ],
        clock: { durationSeconds: 0.0003 },
        effectiveFps: 24,
      }),
    ).toThrow(/millisecond/i)
    expect(() =>
      webmFrameTiming({
        samples: [{ startSeconds: 0, durationSeconds: 0.5 }],
        clock: { durationSeconds: 1 },
        effectiveFps: 24,
      }),
    ).toThrow(/do not end/i)
    expect(() =>
      webmFrameTiming(
        {
          samples: [{ startSeconds: 0, durationSeconds: 1 }],
          clock: { durationSeconds: 1 },
          effectiveFps: 24,
        },
        { maxFrames: 0 },
      ),
    ).toThrow(/max frames/i)
  })
})

describe('compositeOpaqueRgba', () => {
  it('alpha-composites onto the explicit opaque background without mutating input', () => {
    const rgba = new Uint8Array([
      255, 0, 0, 0,
      200, 100, 50, 128,
      1, 2, 3, 255,
      0, 0, 0, 255,
    ])
    const original = new Uint8Array(rgba)
    const output = compositeOpaqueRgba(rgba, 2, 2, [10, 20, 30])
    expect(Array.from(output)).toEqual([
      10, 20, 30, 255,
      Math.round((200 * 128 + 10 * 127) / 255),
      Math.round((100 * 128 + 20 * 127) / 255),
      Math.round((50 * 128 + 30 * 127) / 255),
      255,
      1, 2, 3, 255,
      0, 0, 0, 255,
    ])
    expect(Array.from(rgba)).toEqual(Array.from(original))
    expect(() => compositeOpaqueRgba(rgba, 2, 2, [300, 0, 0])).toThrow(
      /background/i,
    )
  })
})

describe('encodeWebmVideo adapter', () => {
  it('encodes RGBA frames in one pass with plan timestamps, opaque background and muxed bytes', async () => {
    const fake = createFakeRuntime()
    const schedule = makeSchedule(8)
    const timing = webmFrameTiming(schedule)
    const frames = makeFrames(8)
    // Make the first frame fully transparent and the second half-transparent
    // so opaque composition is observable in the VideoFrame handed to WebCodecs.
    frames[0].rgba.fill(0)
    frames[1].rgba.fill(200)
    frames[1].rgba[3] = 0
    frames[1].rgba[7] = 128
    let metrics: WebmVideoEncodeMetrics | null = null
    const progress: number[] = []

    const bytes = await encodeWebmVideo(
      {
        width: 4,
        height: 4,
        schedule,
        background: [10, 20, 30],
        runtime: fake.runtime,
        onProgress: (completed) => progress.push(completed),
        onMetrics: (value) => {
          metrics = value
        },
      },
      frames,
    )

    expect(bytes).toBeInstanceOf(Uint8Array)
    expect(Array.from(bytes.subarray(0, 4))).toEqual([0x1a, 0x45, 0xdf, 0xa3])
    expect(containsAscii(bytes, 'webm')).toBe(true)
    expect(containsAscii(bytes, 'V_VP8')).toBe(true)
    expect(containsAscii(bytes, 'Lowpoly Modler')).toBe(true)
    // It is a muxed container, not the raw concatenated chunk stream.
    const rawStream = new Uint8Array(8 * 6)
    for (let index = 0; index < 8; index += 1) {
      rawStream.set(payloadFor(index + 1), index * 6)
    }
    expect(bytes.length).toBeGreaterThan(rawStream.length)
    expect(Array.from(bytes.subarray(0, 4))).not.toEqual(
      Array.from(rawStream.subarray(0, 4)),
    )
    expect(containsBytes(bytes, payloadFor(1))).toBe(true)
    expect(containsBytes(bytes, payloadFor(8))).toBe(true)

    expect(fake.encoders).toHaveLength(1)
    const encoder = fake.encoders[0]
    expect(encoder.state).toBe('closed')
    expect(encoder.closedCalls).toBe(1)
    expect(encoder.config).toEqual({
      codec: 'vp8',
      width: 4,
      height: 4,
      bitrate: expect.any(Number),
      framerate: 24,
    })
    expect(fake.frames).toHaveLength(8)
    expect(fake.frames.every((frame) => frame.closed)).toBe(true)
    expect(fake.frames.every((frame) => frame.closeCalls === 1)).toBe(true)
    expect(
      fake.frames.map((frame) => frame.timestamp),
    ).toEqual(timing.timestampsMs.map((ms) => ms * 1000))
    expect(
      fake.frames.map((frame) => frame.duration),
    ).toEqual(timing.durationsMs.map((ms) => ms * 1000))
    expect(fake.frames[0].data[3]).toBe(255)
    expect(Array.from(fake.frames[0].data.subarray(0, 4))).toEqual([
      10, 20, 30, 255,
    ])
    expect(fake.frames[1].data[3]).toBe(255)
    expect(fake.frames[1].data[7]).toBe(255)
    expect(frames[0].rgba[3]).toBe(0)
    expect(progress).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(metrics).not.toBeNull()
    expect(metrics!).toMatchObject({
      codec: 'vp8',
      width: 4,
      height: 4,
      frameCount: 8,
      createdVideoFrames: 8,
      releasedVideoFrames: 8,
      maxEncodeQueueSize: 2,
      encodedChunks: 8,
      outputBytes: bytes.length,
      outcome: 'completed',
    })
    expect(metrics!.maxEncodeQueueSize).toBeLessThanOrEqual(
      DEFAULT_WEBM_MAX_QUEUE_SIZE,
    )
  })

  it('never loops and rejects extra frames after one schedule pass', async () => {
    const fake = createFakeRuntime()
    const schedule = makeSchedule(4)
    const timing = webmFrameTiming(schedule)
    await expect(
      encodeWebmVideo(
        { width: 4, height: 4, schedule, runtime: fake.runtime },
        makeFrames(5),
      ),
    ).rejects.toThrow(/more frames/i)
    expect(fake.frames).toHaveLength(4)
    expect(fake.frames.every((frame) => frame.closed)).toBe(true)
    expect(fake.encoders[0].closedCalls).toBe(1)
    expect(WEBM_VIDEO_FORMAT.loop).toBe(false)
    expect(WEBM_VIDEO_LOOP).toBe(false)
    expect(timing.frameCount).toBe(4)
  })

  it('bounds the encoder queue to 2 by default and to 1 when requested', async () => {
    const defaultFake = createFakeRuntime()
    const defaultMetrics: WebmVideoEncodeMetrics[] = []
    await encodeWebmVideo(
      {
        width: 4,
        height: 4,
        schedule: makeSchedule(8),
        runtime: defaultFake.runtime,
        onMetrics: (value) => defaultMetrics.push(value),
      },
      makeFrames(8),
    )
    expect(defaultFake.maxQueue()).toBe(2)
    expect(defaultMetrics[0].maxEncodeQueueSize).toBe(2)
    expect(defaultMetrics[0].flushCount).toBeGreaterThanOrEqual(2)
    expect(defaultMetrics[0].createdVideoFrames).toBe(8)
    expect(defaultMetrics[0].releasedVideoFrames).toBe(8)

    const tightFake = createFakeRuntime()
    const tightMetrics: WebmVideoEncodeMetrics[] = []
    await encodeWebmVideo(
      {
        width: 4,
        height: 4,
        schedule: makeSchedule(4),
        runtime: tightFake.runtime,
        maxQueueSize: 1,
        onMetrics: (value) => tightMetrics.push(value),
      },
      makeFrames(4),
    )
    expect(tightFake.maxQueue()).toBe(1)
    expect(tightMetrics[0].maxEncodeQueueSize).toBe(1)
    expect(tightMetrics[0].flushCount).toBeGreaterThanOrEqual(2)
    expect(tightMetrics[0].createdVideoFrames).toBe(4)
    expect(tightMetrics[0].releasedVideoFrames).toBe(4)
  })

  it('rejects unavailable targets before configuring an encoder', async () => {
    const fake = createFakeRuntime({
      supported: { vp8: false, vp9: false },
    })
    await expect(
      encodeWebmVideo(
        { width: 4, height: 4, schedule: makeSchedule(2), runtime: fake.runtime },
        makeFrames(2),
      ),
    ).rejects.toThrow(/unavailable/i)
    expect(fake.encoders).toHaveLength(0)
    expect(fake.frames).toHaveLength(0)

    const vp9OnlyMissing = createFakeRuntime({
      supported: { vp8: true, vp9: false },
    })
    await expect(
      encodeWebmVideo(
        {
          width: 4,
          height: 4,
          schedule: makeSchedule(2),
          codec: 'vp9',
          runtime: vp9OnlyMissing.runtime,
        },
        makeFrames(2),
      ),
    ).rejects.toThrow(/animated GIF/i)
    expect(vp9OnlyMissing.encoders).toHaveLength(0)
    expect(vp9OnlyMissing.frames).toHaveLength(0)
  })

  it('rejects odd dimensions and invalid settings before probing', async () => {
    const fake = createFakeRuntime()
    await expect(
      encodeWebmVideo(
        { width: 3, height: 4, schedule: makeSchedule(2), runtime: fake.runtime },
        makeFrames(2, 3, 4),
      ),
    ).rejects.toThrow(/even/i)
    expect(fake.probeConfigs).toHaveLength(0)
    expect(fake.encoders).toHaveLength(0)
    expect(fake.frames).toHaveLength(0)

    await expect(
      encodeWebmVideo(
        {
          width: 4,
          height: 4,
          schedule: makeSchedule(2),
          runtime: fake.runtime,
          maxQueueSize: 3,
        },
        makeFrames(2),
      ),
    ).rejects.toThrow(/queue bound/i)
    await expect(
      encodeWebmVideo(
        {
          width: 4,
          height: 4,
          schedule: makeSchedule(2),
          runtime: fake.runtime,
          background: [0, 256, 0],
        },
        makeFrames(2),
      ),
    ).rejects.toThrow(/background/i)
    expect(fake.encoders).toHaveLength(0)
  })

  it('rejects empty, short, malformed and mismatched frame inputs', async () => {
    const fake = createFakeRuntime()
    const schedule = makeSchedule(2)
    await expect(
      encodeWebmVideo(
        { width: 4, height: 4, schedule, runtime: fake.runtime },
        [],
      ),
    ).rejects.toThrow(/expected 2 frames but received 0/i)
    expect(fake.encoders[0].closedCalls).toBe(1)
    expect(fake.frames).toHaveLength(0)

    const shortFake = createFakeRuntime()
    await expect(
      encodeWebmVideo(
        { width: 4, height: 4, schedule, runtime: shortFake.runtime },
        makeFrames(1),
      ),
    ).rejects.toThrow(/expected 2 frames but received 1/i)
    expect(shortFake.frames).toHaveLength(1)
    expect(shortFake.frames[0].closed).toBe(true)
    expect(shortFake.encoders[0].closedCalls).toBe(1)

    const badFake = createFakeRuntime()
    await expect(
      encodeWebmVideo(
        { width: 4, height: 4, schedule, runtime: badFake.runtime },
        [
          { rgba: new Uint8Array(4), width: 4, height: 4 },
          ...makeFrames(1),
        ],
      ),
    ).rejects.toThrow(/RGBA length/i)
    expect(badFake.encoders[0].closedCalls).toBe(1)

    const mismatchFake = createFakeRuntime()
    await expect(
      encodeWebmVideo(
        { width: 4, height: 4, schedule, runtime: mismatchFake.runtime },
        [
          { rgba: new Uint8Array(4 * 4 * 4), width: 2, height: 2 },
          ...makeFrames(1),
        ],
      ),
    ).rejects.toThrow(/expected 4 x 4/i)
    expect(mismatchFake.encoders[0].closedCalls).toBe(1)
  })

  it('cancels before start and between frames, releasing frames and closing the encoder', async () => {
    const preFake = createFakeRuntime()
    const preController = new AbortController()
    preController.abort()
    await expect(
      encodeWebmVideo(
        {
          width: 4,
          height: 4,
          schedule: makeSchedule(2),
          runtime: preFake.runtime,
          signal: preController.signal,
        },
        makeFrames(2),
      ),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(preFake.encoders).toHaveLength(0)
    expect(preFake.frames).toHaveLength(0)

    const fake = createFakeRuntime()
    const controller = new AbortController()
    const metrics: WebmVideoEncodeMetrics[] = []
    let iteratorReturned = false
    async function* frames(): AsyncGenerator<WebmSourceFrame> {
      try {
        for (const frame of makeFrames(5)) {
          yield frame
        }
      } finally {
        iteratorReturned = true
      }
    }
    await expect(
      encodeWebmVideo(
        {
          width: 4,
          height: 4,
          schedule: makeSchedule(5),
          runtime: fake.runtime,
          signal: controller.signal,
          onProgress: () => {
            controller.abort()
          },
          onMetrics: (value) => metrics.push(value),
        },
        frames(),
      ),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(iteratorReturned).toBe(true)
    expect(fake.frames).toHaveLength(1)
    expect(fake.frames[0].closed).toBe(true)
    expect(fake.encoders).toHaveLength(1)
    expect(fake.encoders[0].closedCalls).toBe(1)
    expect(metrics).toHaveLength(1)
    expect(metrics[0]).toMatchObject({
      createdVideoFrames: 1,
      releasedVideoFrames: 1,
      outcome: 'cancelled',
    })
  })

  it('propagates flush rejection and closes the encoder with frames released', async () => {
    const fake = createFakeRuntime({
      failFlush: () => new Error('flush exploded'),
    })
    const metrics: WebmVideoEncodeMetrics[] = []
    await expect(
      encodeWebmVideo(
        {
          width: 4,
          height: 4,
          schedule: makeSchedule(4),
          runtime: fake.runtime,
          onMetrics: (value) => metrics.push(value),
        },
        makeFrames(4),
      ),
    ).rejects.toThrow('flush exploded')
    expect(fake.encoders).toHaveLength(1)
    expect(fake.encoders[0].closedCalls).toBe(1)
    expect(fake.frames.length).toBeGreaterThan(0)
    expect(fake.frames.every((frame) => frame.closed)).toBe(true)
    expect(metrics).toHaveLength(1)
    expect(metrics[0].outcome).toBe('failed')
    expect(metrics[0].createdVideoFrames).toBe(
      metrics[0].releasedVideoFrames,
    )
  })

  it('propagates encoder error callbacks and closes/releases resources', async () => {
    const fake = createFakeRuntime({
      errorCallbackOnFlush: 'encoder failure callback',
    })
    const metrics: WebmVideoEncodeMetrics[] = []
    await expect(
      encodeWebmVideo(
        {
          width: 4,
          height: 4,
          schedule: makeSchedule(3),
          runtime: fake.runtime,
          onMetrics: (value) => metrics.push(value),
        },
        makeFrames(3),
      ),
    ).rejects.toThrow('encoder failure callback')
    expect(fake.encoders[0].closedCalls).toBe(1)
    expect(fake.frames).toHaveLength(2)
    expect(fake.frames.every((frame) => frame.closed)).toBe(true)
    expect(metrics[0]).toMatchObject({
      createdVideoFrames: 2,
      releasedVideoFrames: 2,
      outcome: 'failed',
    })
  })

  it('rejects a missing keyframe, missing chunks and unexpected timestamps', async () => {
    const allDelta = createFakeRuntime({ allDelta: true })
    await expect(
      encodeWebmVideo(
        {
          width: 4,
          height: 4,
          schedule: makeSchedule(2),
          runtime: allDelta.runtime,
        },
        makeFrames(2),
      ),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/keyframe/i),
    })
    expect(allDelta.encoders[0].closedCalls).toBe(1)
    expect(allDelta.frames.every((frame) => frame.closed)).toBe(true)

    const dropped = createFakeRuntime({ dropChunkAt: 2 })
    await expect(
      encodeWebmVideo(
        {
          width: 4,
          height: 4,
          schedule: makeSchedule(2),
          runtime: dropped.runtime,
        },
        makeFrames(2),
      ),
    ).rejects.toThrow(/produced 1 of 2 chunks/i)
    expect(dropped.encoders[0].closedCalls).toBe(1)
    expect(dropped.frames.every((frame) => frame.closed)).toBe(true)

    const duplicate = createFakeRuntime({ duplicateChunkAt: 1 })
    await expect(
      encodeWebmVideo(
        {
          width: 4,
          height: 4,
          schedule: makeSchedule(2),
          runtime: duplicate.runtime,
        },
        makeFrames(2),
      ),
    ).rejects.toThrow(/duplicate chunk timestamp/i)

    const wrongTime = createFakeRuntime({ wrongTimestampAt: 1 })
    await expect(
      encodeWebmVideo(
        {
          width: 4,
          height: 4,
          schedule: makeSchedule(2),
          runtime: wrongTime.runtime,
        },
        makeFrames(2),
      ),
    ).rejects.toThrow(/does not match any shared schedule timestamp/i)
  })

  it('rejects oversized jobs before probing or while collecting chunks', async () => {
    const frameLimited = createFakeRuntime()
    await expect(
      encodeWebmVideo(
        {
          width: 4,
          height: 4,
          schedule: makeSchedule(3),
          runtime: frameLimited.runtime,
          maxFrames: 2,
        },
        makeFrames(3),
      ),
    ).rejects.toThrow(/exceeding the 2-frame limit/i)
    expect(frameLimited.probeConfigs).toHaveLength(0)
    expect(frameLimited.encoders).toHaveLength(0)

    const byteLimited = createFakeRuntime()
    const metrics: WebmVideoEncodeMetrics[] = []
    await expect(
      encodeWebmVideo(
        {
          width: 4,
          height: 4,
          schedule: makeSchedule(2),
          runtime: byteLimited.runtime,
          maxEncodedBytes: 6,
          onMetrics: (value) => metrics.push(value),
        },
        makeFrames(2),
      ),
    ).rejects.toThrow(/exceeds the 6-byte encoded limit/i)
    expect(byteLimited.encoders[0].closedCalls).toBe(1)
    expect(byteLimited.frames.every((frame) => frame.closed)).toBe(true)
    expect(metrics[0].outcome).toBe('failed')

    expect(MAX_WEBM_FRAME_COUNT).toBeGreaterThan(0)
    expect(MAX_WEBM_ENCODED_BYTES).toBeGreaterThan(0)
  })
})

describe('WebM save metadata', () => {
  it('exposes actual MIME type, extension, non-looping format metadata and sanitized filename', () => {
    expect(WEBM_VIDEO_MIME_TYPE).toBe('video/webm')
    expect(WEBM_VIDEO_EXTENSION).toBe('.webm')
    expect(WEBM_VIDEO_FORMAT).toEqual({
      container: 'webm',
      mimeType: 'video/webm',
      extension: '.webm',
      loop: false,
      opaque: true,
      license: 'royalty-free',
    })
    expect(webmVideoFileName('My Project', 'Walk Cycle')).toBe(
      'My Project-Walk Cycle.webm',
    )
    expect(webmVideoFileName('a/b:c', 'd*e?f')).toBe('a-b-c-d-e-f.webm')
    expect(webmVideoFileName('   ', '...')).toBe('project-clip.webm')
    expect(webmVideoFileName('../escape', 'shot')).toBe(
      '-escape-shot.webm',
    )
  })
})
