import { describe, expect, it } from 'vitest'
import { ANIMATION_FPS, type AnimationClip } from './animationTypes'
import {
  advancePlaybackFrame,
  assertSupportedClipFps,
  buildTimestampQuantizationReport,
  clampTerminalFrame,
  clipDurationRational,
  clipDurationSeconds,
  clipTimingMetadata,
  DEFAULT_CLIP_FPS,
  frameToSeconds,
  frameToSecondsRational,
  isSupportedClipFps,
  outputIndexRatioForSourceFrame,
  outputSampleCount,
  outputSourceFrames,
  PreviewCadenceTracker,
  quantizeBoundariesToCs,
  rationalsEqual,
  reduceRatio,
  resolveClipFps,
  roundRatioHalfUp,
  seekPlaybackFrame,
  secondsToFrame,
  sourceFrameForOutputIndex,
  sourceFrameRatioForOutputIndex,
  SUPPORTED_CLIP_FPS,
  tryResolveClipFps,
  validateClipFps,
  wrapLoopFrame,
} from './clipClock'

function clip(overrides: Partial<AnimationClip> = {}): AnimationClip {
  return {
    id: 'clip-clock',
    name: 'Clock',
    endFrame: 648,
    loop: true,
    tracks: [],
    ...overrides,
  }
}

describe('authored clip rate resolution (M01)', () => {
  it('defaults legacy clips without fps to exactly 24 and keeps their shape', () => {
    expect(DEFAULT_CLIP_FPS).toBe(24)
    expect(ANIMATION_FPS).toBe(24)
    const legacy = clip()
    // Old-archive round trip: no fps key appears, resolution is the legacy rate.
    const roundTripped = JSON.parse(JSON.stringify(legacy)) as AnimationClip
    expect(Object.keys(roundTripped)).not.toContain('fps')
    expect(resolveClipFps(roundTripped)).toBe(24)
    expect(tryResolveClipFps(roundTripped)).toBe(24)
    expect(clipDurationSeconds(roundTripped)).toBe(27)
    expect(frameToSeconds(12, resolveClipFps(roundTripped))).toBe(12 / 24)
  })

  it('resolves each supported rate and rejects every other value', () => {
    expect(SUPPORTED_CLIP_FPS).toEqual([24, 30, 48, 60])
    for (const fps of SUPPORTED_CLIP_FPS) {
      expect(isSupportedClipFps(fps)).toBe(true)
      expect(resolveClipFps(clip({ fps }))).toBe(fps)
      expect(validateClipFps(fps)).toBeNull()
      expect(assertSupportedClipFps(fps)).toBe(fps)
    }
    expect(validateClipFps(undefined)).toBeNull()
    for (const bad of [0, -24, 1, 23, 25, 29, 120, 24.5, Number.NaN, Number.POSITIVE_INFINITY, '24', null, true]) {
      expect(isSupportedClipFps(bad)).toBe(false)
      expect(validateClipFps(bad)).toMatch(/clip fps must be one of 24, 30, 48, 60/)
      expect(() => resolveClipFps({ fps: bad })).toThrow(/clip fps must be one of 24, 30, 48, 60/)
      expect(() => assertSupportedClipFps(bad)).toThrow(/clip fps must be one of/)
      expect(tryResolveClipFps({ fps: bad })).toBeNull()
    }
  })

  it('gives frame 648 at 24 fps and index 1620 at 60 fps the same exact 27 s', () => {
    const at24 = clip({ endFrame: 648 })
    const at60 = clip({ endFrame: 1620, fps: 60 })
    expect(clipDurationSeconds(at24)).toBe(27)
    expect(clipDurationSeconds(at60)).toBe(27)
    expect(clipDurationRational(at24)).toEqual({ numerator: 27, denominator: 1 })
    expect(clipDurationRational(at60)).toEqual({ numerator: 27, denominator: 1 })
    expect(rationalsEqual(clipDurationRational(at24), clipDurationRational(at60))).toBe(true)
    expect(sourceFrameForOutputIndex(1620, 24, 60)).toBe(648)
    expect(frameToSeconds(648, 24)).toBe(27)
    expect(frameToSeconds(1620, 60)).toBe(27)
    expect(secondsToFrame(27, 24)).toBe(648)
    expect(secondsToFrame(27, 60)).toBe(1620)
  })

  it('reduces rationals with the sign on the denominator', () => {
    expect(reduceRatio(648, 24)).toEqual({ numerator: 27, denominator: 1 })
    expect(reduceRatio(12, 30)).toEqual({ numerator: 2, denominator: 5 })
    expect(reduceRatio(6, -8)).toEqual({ numerator: -3, denominator: 4 })
    expect(reduceRatio(0, 60)).toEqual({ numerator: 0, denominator: 1 })
    expect(frameToSecondsRational(12, 30)).toEqual({ numerator: 2, denominator: 5 })
    expect(() => reduceRatio(1, 0)).toThrow(/denominator must not be zero/)
    expect(() => reduceRatio(1.5, 2)).toThrow(/safe integers/)
    expect(roundRatioHalfUp(5n, 2n)).toBe(3n) // 2.5 rounds half-up, exactly
    expect(roundRatioHalfUp(4n, 2n)).toBe(2n)
    expect(roundRatioHalfUp(1n, 3n)).toBe(0n)
  })
})

describe('exact rational output sampling', () => {
  it('maps sample k to k * sourceRate / outputRate with no cumulative drift', () => {
    // 24 -> 60: every fifth sample lands on an integer source frame, and
    // the mapping is derived from the absolute index, so sample 100000
    // is exact rather than accumulated step error.
    for (const k of [0, 1, 2, 3, 4, 5, 1619, 1620, 100_000]) {
      const ratio = sourceFrameRatioForOutputIndex(k, 24, 60)
      expect(rationalsEqual(ratio, reduceRatio(k * 24, 60))).toBe(true)
      expect(sourceFrameForOutputIndex(k, 24, 60)).toBe((k * 24) / 60)
    }
    expect(sourceFrameRatioForOutputIndex(1619, 24, 60)).toEqual({
      numerator: 3238,
      denominator: 5,
    })
    expect(sourceFrameForOutputIndex(100_000, 24, 60)).toBe(40_000)
    // Odd 24 fps frames land halfway between 60 fps output indexes (M04 note).
    expect(outputIndexRatioForSourceFrame(1, 24, 60)).toEqual({
      numerator: 5,
      denominator: 2,
    })
    expect(outputIndexRatioForSourceFrame(648, 24, 60)).toEqual({
      numerator: 1620,
      denominator: 1,
    })
  })

  it('counts half-open samples and appends the terminal sample only on request', () => {
    // 648 frames @24 sampled at 60: exactly 1620 half-open samples.
    expect(
      outputSampleCount({ endFrame: 648, sourceRate: 24, outputRate: 60 }),
    ).toBe(1620)
    expect(
      outputSampleCount({ endFrame: 648, sourceRate: 24, outputRate: 60, includeTerminal: true }),
    ).toBe(1621)

    const halfOpen = outputSourceFrames({ endFrame: 48, sourceRate: 24, outputRate: 24 })
    expect(halfOpen).toHaveLength(48)
    expect(halfOpen[0]).toBe(0)
    expect(halfOpen[47]).toBe(47)
    expect(halfOpen).not.toContain(48)

    const terminal = outputSourceFrames({
      endFrame: 48,
      sourceRate: 24,
      outputRate: 24,
      includeTerminal: true,
    })
    expect(terminal).toHaveLength(49)
    expect(terminal[48]).toBe(48)

    // Downsampling 24 -> 12 and a trimmed range start.
    expect(outputSourceFrames({ startFrame: 4, endFrame: 28, sourceRate: 24, outputRate: 12 })).toEqual([
      4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26,
    ])
    // Upsampling to a fractional terminal approach keeps exact fractions.
    const up = outputSourceFrames({ endFrame: 25, sourceRate: 24, outputRate: 12 })
    expect(up).toHaveLength(13)
    expect(up[12]).toBe(24)
  })

  it('rejects invalid rates, indexes and ranges', () => {
    expect(() => sourceFrameForOutputIndex(0, 0, 60)).toThrow(/source rate/)
    expect(() => sourceFrameForOutputIndex(0, 24, 0)).toThrow(/output rate/)
    expect(() => sourceFrameForOutputIndex(-1, 24, 60)).toThrow(/output index/)
    expect(() => sourceFrameForOutputIndex(1.5, 24, 60)).toThrow(/output index/)
    expect(() => sourceFrameForOutputIndex(0, 24.5, 60)).toThrow(/source rate/)
    expect(() => frameToSeconds(Number.NaN, 24)).toThrow(/finite/)
    expect(() => secondsToFrame(1, -60)).toThrow(/positive integer/)
    expect(() =>
      outputSampleCount({ startFrame: 10, endFrame: 10, sourceRate: 24, outputRate: 24 }),
    ).toThrow(/must exceed start frame/)
    expect(() =>
      outputSourceFrames({ endFrame: 24, sourceRate: 24, outputRate: Number.NaN }),
    ).toThrow(/output rate/)
  })

  it('inverts frame/second conversion at every supported rate', () => {
    for (const fps of SUPPORTED_CLIP_FPS) {
      for (const frame of [0, 1, fps, 648 % fps === 0 ? 648 : fps * 3]) {
        expect(secondsToFrame(frameToSeconds(frame, fps), fps)).toBeCloseTo(frame, 9)
      }
    }
  })
})

describe('loop, terminal and seek policy', () => {
  it('wraps the half-open loop domain and clamps the terminal domain', () => {
    expect(wrapLoopFrame(48, 48)).toBe(0)
    expect(wrapLoopFrame(49, 48)).toBe(1)
    expect(wrapLoopFrame(-1, 48)).toBe(47)
    expect(wrapLoopFrame(47.5, 48)).toBe(47.5)
    expect(clampTerminalFrame(48, 48)).toBe(48)
    expect(clampTerminalFrame(99, 48)).toBe(48)
    expect(clampTerminalFrame(-3, 48)).toBe(0)
    // Seek: looping end is the next loop's zero; terminal seek holds the pose.
    expect(seekPlaybackFrame(48, 48, true)).toBe(0)
    expect(seekPlaybackFrame(99, 48, true)).toBe(3)
    expect(seekPlaybackFrame(48, 48, false)).toBe(48)
    expect(seekPlaybackFrame(99, 48, false)).toBe(48)
    expect(seekPlaybackFrame(6.6, 48, false)).toBe(6.6)
  })

  it('plays terminal clips to a hold and wraps looping clips, exactly at the end', () => {
    const terminal = advancePlaybackFrame({
      frame: 40, elapsedSeconds: 8 / 24, fps: 24, endFrame: 48, loop: false,
    })
    expect(terminal).toEqual({
      frame: 48, playing: false, reachedTerminal: true, loopCount: 0, wrapped: false,
    })
    const looping = advancePlaybackFrame({
      frame: 40, elapsedSeconds: 8 / 24, fps: 24, endFrame: 48, loop: true,
    })
    expect(looping.frame).toBe(0)
    expect(looping.playing).toBe(true)
    expect(looping.loopCount).toBe(1)
    expect(looping.wrapped).toBe(true)

    const mid = advancePlaybackFrame({
      frame: 10, elapsedSeconds: 0.5, fps: 60, endFrame: 48, loop: false,
    })
    expect(mid.frame).toBe(40)
    expect(mid.playing).toBe(true)
    expect(mid.reachedTerminal).toBe(false)
  })

  it('resumes from a hidden-tab-sized elapsed by absolute time, not by a clamped step', () => {
    // 5 s hidden at 24 fps from frame 10 of a 48-frame loop: 10 + 120 = 130.
    const looping = advancePlaybackFrame({
      frame: 10, elapsedSeconds: 5, fps: 24, endFrame: 48, loop: true,
    })
    expect(looping.frame).toBe(34)
    expect(looping.loopCount).toBe(2)
    expect(looping.playing).toBe(true)

    const terminal = advancePlaybackFrame({
      frame: 10, elapsedSeconds: 5, fps: 24, endFrame: 48, loop: false,
    })
    expect(terminal.frame).toBe(48)
    expect(terminal.playing).toBe(false)
    expect(terminal.reachedTerminal).toBe(true)

    expect(() =>
      advancePlaybackFrame({ frame: 0, elapsedSeconds: -1, fps: 24, endFrame: 48, loop: true }),
    ).toThrow(/elapsed seconds/)
    expect(() =>
      advancePlaybackFrame({ frame: 0, elapsedSeconds: 1, fps: 25 as never, endFrame: 48, loop: true }),
    ).toThrow(/clip fps must be one of/)
  })
})

describe('measured preview cadence (separate from authored and output rates)', () => {
  it('measures presented advances per second and counts skipped presentations', () => {
    const tracker = new PreviewCadenceTracker()
    expect(tracker.snapshot()).toMatchObject({
      presentedCount: 0, droppedPresentationCount: 0, measuredFps: null,
    })
    for (let tick = 0; tick < 10; tick += 1) {
      tracker.record(1 / 60)
    }
    expect(tracker.presentedCount).toBe(10)
    expect(tracker.droppedPresentationCount).toBe(0)
    expect(tracker.measuredFps).toBeCloseTo(60, 9)

    // Hidden tab: one presented advance spanning 30 nominal intervals.
    tracker.record(0.5)
    expect(tracker.presentedCount).toBe(11)
    expect(tracker.droppedPresentationCount).toBe(29)
    expect(tracker.measuredFps).toBeCloseTo(11 / (10 / 60 + 0.5), 9)
    expect(tracker.measuredFps).not.toBe(60)

    tracker.reset()
    expect(tracker.presentedCount).toBe(0)
    expect(tracker.droppedPresentationCount).toBe(0)
    expect(tracker.measuredFps).toBeNull()
    // Nominal interval survives reset, so the next suspension still counts.
    tracker.record(0.5)
    expect(tracker.droppedPresentationCount).toBe(29)
  })

  it('accepts an explicit expected interval and rejects bad intervals', () => {
    const tracker = new PreviewCadenceTracker({ expectedIntervalSeconds: 1 / 30 })
    tracker.record(3 / 30)
    expect(tracker.droppedPresentationCount).toBe(2)
    expect(tracker.snapshot().nominalIntervalSeconds).toBeCloseTo(1 / 30, 12)
    expect(() => tracker.record(0)).toThrow(/finite and positive/)
    expect(() => new PreviewCadenceTracker({ expectedIntervalSeconds: 0 })).toThrow(
      /finite and positive/,
    )
  })

  it('keeps authored, requested, measured and dropped timing in separate fields', () => {
    const metadata = clipTimingMetadata(clip({ fps: 60, endFrame: 1620 }), {
      requestedOutputFps: 24,
      measuredPreviewFps: 59.94,
      droppedPresentationCount: 7,
      presentedCount: 1000,
    })
    expect(metadata).toEqual({
      clipId: 'clip-clock',
      authoredFps: 60,
      requestedOutputFps: 24,
      measuredPreviewFps: 59.94,
      droppedPresentationCount: 7,
      presentedCount: 1000,
      endFrame: 1620,
      durationSeconds: 27,
      loop: true,
    })
    // Preview asks for no output rate: null, not the authored rate repeated.
    expect(clipTimingMetadata(clip()).requestedOutputFps).toBeNull()
    expect(clipTimingMetadata(clip()).authoredFps).toBe(24)
    expect(() => clipTimingMetadata(clip({ fps: 25 as never }))).toThrow(/clip fps/)
    expect(() => clipTimingMetadata(clip(), { requestedOutputFps: 0 })).toThrow(/output rate/)
  })
})

describe('encoder timestamp quantization reporting', () => {
  it('quantizes cumulative boundaries so totals never drift (24 fps)', () => {
    const exact = Array.from({ length: 24 }, (_, k) => (k + 1) / 24)
    const { boundariesCs, delaysCs, report } = quantizeBoundariesToCs(exact)
    expect(delaysCs.reduce((sum, delay) => sum + delay, 0)).toBe(100)
    expect(new Set(delaysCs)).toEqual(new Set([4, 5]))
    expect(boundariesCs[23]).toBe(100)
    expect(report).toMatchObject({
      quantumSeconds: 0.01,
      exactTotalSeconds: 1,
      quantizedTotalSeconds: 1,
      totalErrorSeconds: 0,
      uniformRateGuaranteed: false,
    })
    expect(report.maxBoundaryErrorSeconds).toBeLessThanOrEqual(0.005 + 1e-12)
    expect(report.maxBoundaryErrorSeconds).toBeGreaterThan(0)
  })

  it('reports alternating 1/2 cs delays at 60 fps without promising 60 Hz', () => {
    const exact = Array.from({ length: 60 }, (_, k) => (k + 1) / 60)
    const { delaysCs, report } = quantizeBoundariesToCs(exact)
    expect(delaysCs.reduce((sum, delay) => sum + delay, 0)).toBe(100)
    expect(new Set(delaysCs)).toEqual(new Set([1, 2]))
    expect(report.exactTotalSeconds).toBe(1)
    expect(report.quantizedTotalSeconds).toBe(1)
    expect(report.uniformRateGuaranteed).toBe(false)
  })

  it('reports a non-zero total error when the exact total is not a whole centisecond', () => {
    // 25 frames at 24 fps = 1.041666... s -> quantized total 104 cs = 1.04 s.
    const { report } = quantizeBoundariesToCs([25 / 24])
    expect(report.quantizedTotalSeconds).toBe(1.04)
    expect(report.totalErrorSeconds).toBeCloseTo(1.04 - 25 / 24, 12)
    expect(buildTimestampQuantizationReport([1], [1], 0.01).totalErrorSeconds).toBe(0)
    expect(() => quantizeBoundariesToCs([])).toThrow(/non-empty/)
    expect(() => quantizeBoundariesToCs([-1])).toThrow(/non-negative/)
    expect(() => buildTimestampQuantizationReport([1], [1, 2], 0.01)).toThrow(/matching/)
  })
})
