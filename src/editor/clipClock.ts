/**
 * Per-clip clock: authored frame rate, frame/second conversion, exact
 * rational output sampling and read-only playback timing metadata (M01).
 *
 * Legacy clips carry no `fps` and are exactly 24 fps (`ANIMATION_FPS`), so
 * old archives keep their byte meaning: omission is the legacy document.
 * The optional `fps` field and its supported-rate union are canonical in
 * `animationTypes.ts` (M02); this module re-exports them so clock
 * consumers have one import site. (M01 initially declared the field by
 * module augmentation while M02 owned that file; the augmentation was
 * removed once the identical canonical field landed there.)
 *
 * Three rates are deliberately separate concepts and are never conflated:
 * - the authored clip rate (`authoredFps`, one of 24/30/48/60);
 * - a requested output rate (export/GIF sampling, any positive integer);
 * - the measured preview cadence (actual RAF advances per second), which
 *   says nothing about either of the above. A 60 fps clip on a 30 Hz
 *   display, or a GIF whose centisecond delays alternate, is not 60 Hz.
 *
 * Output sample `k` at output rate `R_o` from a source at rate `R_s` maps
 * to source frame `k * R_s / R_o`, computed with integer ratios (BigInt
 * products, reduced) so repeated sampling has no cumulative drift:
 * frame 648 at 24 fps and output index 1620 at 60 fps are both 27 s.
 * Loop playback is half-open `[0, endFrame)` (the end wraps to zero);
 * play-once raster output holds the terminal `endFrame` pose.
 */

import {
  ANIMATION_FPS,
  SUPPORTED_CLIP_FPS,
  type AnimationClip,
  type ClipFps,
} from './animationTypes'

export { SUPPORTED_CLIP_FPS, type ClipFps }

/** Default authored rate for clips with no `fps` (all legacy archives). */
export const DEFAULT_CLIP_FPS: ClipFps = ANIMATION_FPS

/** Exact rational with positive denominator, always fully reduced. */
export interface Rational {
  readonly numerator: number
  readonly denominator: number
}

function gcdBigInt(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left
  let b = right < 0n ? -right : right
  while (b !== 0n) {
    const next = a % b
    a = b
    b = next
  }
  return a === 0n ? 1n : a
}

/** Reduce an integer ratio, normalizing the sign onto the denominator. */
export function reduceRatio(numerator: number, denominator: number): Rational {
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator)) {
    throw new Error(
      `Rational components must be safe integers; received ${numerator}/${denominator}.`,
    )
  }
  if (denominator === 0) {
    throw new Error('Rational denominator must not be zero.')
  }
  if (numerator === 0) {
    return { numerator: 0, denominator: 1 }
  }
  let num = BigInt(numerator)
  let den = BigInt(denominator)
  if (den < 0n) {
    num = -num
    den = -den
  }
  const divisor = gcdBigInt(num, den)
  num /= divisor
  den /= divisor
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER)
  if (num > maxSafe || num < -maxSafe || den > maxSafe) {
    throw new Error(`Rational ${numerator}/${denominator} exceeds safe integer range.`)
  }
  return { numerator: Number(num), denominator: Number(den) }
}

/** Exact equality of two rationals by BigInt cross-multiplication. */
export function rationalsEqual(left: Rational, right: Rational): boolean {
  return (
    BigInt(left.numerator) * BigInt(right.denominator) ===
    BigInt(right.numerator) * BigInt(left.denominator)
  )
}

/**
 * Round a non-negative integer ratio half-up with exact BigInt arithmetic:
 * `floor((2n + d) / 2d)`. Used for cumulative encoder boundaries so a
 * boundary is derived from the absolute tick count, never accumulated
 * per-frame rounding (which would drift).
 */
export function roundRatioHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new Error('roundRatioHalfUp denominator must be positive.')
  }
  if (numerator < 0n) {
    throw new Error('roundRatioHalfUp numerator must be non-negative.')
  }
  return (2n * numerator + denominator) / (2n * denominator)
}

function assertPositiveRate(rate: number, label: string): number {
  if (!Number.isSafeInteger(rate) || rate < 1) {
    throw new Error(`${label} must be a positive integer rate; received ${rate}.`)
  }
  return rate
}

function assertFiniteFrame(frame: number, label: string): number {
  if (!Number.isFinite(frame)) {
    throw new Error(`${label} must be a finite number; received ${frame}.`)
  }
  return frame
}

function assertNonNegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer; received ${value}.`)
  }
  return value
}

/** Whether a value is one of the supported authored clip rates. */
export function isSupportedClipFps(value: unknown): value is ClipFps {
  return (
    typeof value === 'number' &&
    (SUPPORTED_CLIP_FPS as readonly number[]).includes(value)
  )
}

/** Validate an authored rate, returning a readable issue or null when valid. */
export function validateClipFps(value: unknown): string | null {
  if (value === undefined) {
    return null
  }
  if (isSupportedClipFps(value)) {
    return null
  }
  return `clip fps must be one of ${SUPPORTED_CLIP_FPS.join(', ')}; received ${String(value)}.`
}

/** Assert a supported authored rate for a field that must be present. */
export function assertSupportedClipFps(value: unknown, label = 'clip fps'): ClipFps {
  if (isSupportedClipFps(value)) {
    return value
  }
  throw new Error(
    `${label} must be one of ${SUPPORTED_CLIP_FPS.join(', ')}; received ${String(value)}.`,
  )
}

/**
 * Resolve a clip's authored rate: omitted `fps` means the legacy 24 fps,
 * a supported value passes through, anything else throws. Callers that
 * must not throw during publish use {@link tryResolveClipFps}.
 */
export function resolveClipFps(clip: { readonly fps?: unknown }): ClipFps {
  if (clip.fps === undefined) {
    return DEFAULT_CLIP_FPS
  }
  return assertSupportedClipFps(clip.fps)
}

/** Like {@link resolveClipFps} but returns null for an invalid stored rate. */
export function tryResolveClipFps(clip: { readonly fps?: unknown }): ClipFps | null {
  if (clip.fps === undefined) {
    return DEFAULT_CLIP_FPS
  }
  return isSupportedClipFps(clip.fps) ? clip.fps : null
}

function assertEndFrame(endFrame: number): number {
  if (!Number.isSafeInteger(endFrame) || endFrame < 1) {
    throw new Error(`clip end frame must be a positive integer; received ${endFrame}.`)
  }
  return endFrame
}

/** Frames to seconds at an explicit rate (`frame / rate`). */
export function frameToSeconds(frame: number, rate: number): number {
  assertFiniteFrame(frame, 'frame')
  return frame / assertPositiveRate(rate, 'frame rate')
}

/** Seconds to (possibly fractional) frames at an explicit rate. */
export function secondsToFrame(seconds: number, rate: number): number {
  assertFiniteFrame(seconds, 'seconds')
  return seconds * assertPositiveRate(rate, 'frame rate')
}

/** Exact `frame / rate` as a reduced rational. */
export function frameToSecondsRational(frame: number, rate: number): Rational {
  assertNonNegativeInteger(frame, 'frame')
  return reduceRatio(frame, assertPositiveRate(rate, 'frame rate'))
}

/** Authored duration of a clip in seconds (`endFrame / authoredFps`). */
export function clipDurationSeconds(
  clip: Pick<AnimationClip, 'endFrame'> & { readonly fps?: unknown },
): number {
  return assertEndFrame(clip.endFrame) / resolveClipFps(clip)
}

/** Authored duration as an exact rational (648@24 and 1620@60 are both 27/1). */
export function clipDurationRational(
  clip: Pick<AnimationClip, 'endFrame'> & { readonly fps?: unknown },
): Rational {
  return reduceRatio(assertEndFrame(clip.endFrame), resolveClipFps(clip))
}

/**
 * Source frame for output index `k`: `k * sourceRate / outputRate` as an
 * exact reduced rational. Computed from the absolute index `k` each time,
 * so sampling any number of frames cannot accumulate drift.
 */
export function sourceFrameRatioForOutputIndex(
  outputIndex: number,
  sourceRate: number,
  outputRate: number,
): Rational {
  assertNonNegativeInteger(outputIndex, 'output index')
  const source = BigInt(assertPositiveRate(sourceRate, 'source rate'))
  const output = BigInt(assertPositiveRate(outputRate, 'output rate'))
  const numerator = BigInt(outputIndex) * source
  const divisor = gcdBigInt(numerator, output)
  const num = numerator / divisor
  const den = output / divisor
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER)
  if (num > maxSafe || den > maxSafe) {
    throw new Error('Output sampling ratio exceeds safe integer range.')
  }
  return { numerator: Number(num), denominator: Number(den) }
}

/** Numeric source frame for output index `k` (see the rational form). */
export function sourceFrameForOutputIndex(
  outputIndex: number,
  sourceRate: number,
  outputRate: number,
): number {
  const ratio = sourceFrameRatioForOutputIndex(outputIndex, sourceRate, outputRate)
  return ratio.numerator / ratio.denominator
}

/** Output index for an integer source frame: `frame * outputRate / sourceRate`. */
export function outputIndexRatioForSourceFrame(
  sourceFrame: number,
  sourceRate: number,
  outputRate: number,
): Rational {
  assertNonNegativeInteger(sourceFrame, 'source frame')
  return reduceRatio(
    sourceFrame * assertPositiveRate(outputRate, 'output rate'),
    assertPositiveRate(sourceRate, 'source rate'),
  )
}

export interface OutputSamplingOptions {
  /** First source frame sampled (default 0). */
  readonly startFrame?: number
  /** Source end frame: exclusive for half-open sampling, terminal pose when `includeTerminal`. */
  readonly endFrame: number
  /** Authored source rate in frames per second. */
  readonly sourceRate: number
  /** Requested output rate in samples per second (any positive integer). */
  readonly outputRate: number
  /**
   * Append the terminal source frame after the half-open samples (the
   * play-once raster policy). Defaults false (half-open loop sampling).
   */
  readonly includeTerminal?: boolean
}

function normalizeSamplingRange(options: OutputSamplingOptions): {
  startFrame: number
  endFrame: number
  sourceRate: number
  outputRate: number
} {
  const startFrame = assertNonNegativeInteger(options.startFrame ?? 0, 'start frame')
  const endFrame = assertNonNegativeInteger(options.endFrame, 'end frame')
  if (endFrame <= startFrame) {
    throw new Error(
      `Output sampling end frame ${endFrame} must exceed start frame ${startFrame}.`,
    )
  }
  return {
    startFrame,
    endFrame,
    sourceRate: assertPositiveRate(options.sourceRate, 'source rate'),
    outputRate: assertPositiveRate(options.outputRate, 'output rate'),
  }
}

/**
 * Number of output samples for a source range at a requested output rate.
 * Half-open policy: samples `k = 0..` while the mapped source frame is
 * `< endFrame`, i.e. `ceil(span * outputRate / sourceRate)`. With
 * `includeTerminal` one extra terminal sample at `endFrame` is appended.
 */
export function outputSampleCount(options: OutputSamplingOptions): number {
  const { startFrame, endFrame, sourceRate, outputRate } = normalizeSamplingRange(options)
  const span = BigInt(endFrame - startFrame) * BigInt(outputRate)
  const divisor = BigInt(sourceRate)
  const halfOpen = Number((span + divisor - 1n) / divisor)
  return options.includeTerminal ? halfOpen + 1 : halfOpen
}

/**
 * Source frames (ints or fractions) sampled at a requested output rate,
 * in presentation order. Half-open by default; `includeTerminal` appends
 * the exact terminal frame once, mirroring play-once raster output.
 */
export function outputSourceFrames(options: OutputSamplingOptions): number[] {
  const { startFrame, endFrame, sourceRate, outputRate } = normalizeSamplingRange(options)
  const count = outputSampleCount(options)
  const frames: number[] = []
  for (let k = 0; k < count; k += 1) {
    if (options.includeTerminal && k === count - 1) {
      frames.push(endFrame)
      break
    }
    const ratio = sourceFrameRatioForOutputIndex(k, sourceRate, outputRate)
    frames.push(startFrame + ratio.numerator / ratio.denominator)
  }
  return frames
}

/** Wrap a frame into the half-open loop domain `[0, endFrame)`. */
export function wrapLoopFrame(frame: number, endFrame: number): number {
  assertFiniteFrame(frame, 'frame')
  const end = assertEndFrame(endFrame)
  const wrapped = ((frame % end) + end) % end
  return wrapped === end || Object.is(wrapped, -0) ? 0 : wrapped
}

/** Clamp a frame into the terminal domain `[0, endFrame]` (plays once, holds). */
export function clampTerminalFrame(frame: number, endFrame: number): number {
  assertFiniteFrame(frame, 'frame')
  const end = assertEndFrame(endFrame)
  return Math.min(Math.max(frame, 0), end)
}

/**
 * Resolve a seek target: looping clips seek on the half-open domain (the
 * end frame is frame zero of the next loop), play-once clips clamp to the
 * inclusive terminal frame so the final pose stays reachable while paused.
 */
export function seekPlaybackFrame(
  frame: number,
  endFrame: number,
  loop: boolean,
): number {
  return loop ? wrapLoopFrame(frame, endFrame) : clampTerminalFrame(frame, endFrame)
}

export interface AdvancePlaybackInput {
  /** Current (possibly fractional, while playing) source frame. */
  readonly frame: number
  /** Elapsed wall-clock seconds since the previous advance. */
  readonly elapsedSeconds: number
  /** Authored clip rate. */
  readonly fps: ClipFps
  readonly endFrame: number
  readonly loop: boolean
}

export interface PlaybackAdvance {
  readonly frame: number
  readonly playing: boolean
  /** Play-once playback reached (or passed) `endFrame` and now holds it. */
  readonly reachedTerminal: boolean
  /** Whole loop boundaries crossed by this advance (0 when not looping). */
  readonly loopCount: number
  readonly wrapped: boolean
}

/**
 * Advance playback by absolute elapsed seconds at the authored rate.
 * A large elapsed (hidden tab, suspended RAF) lands on the same absolute
 * position a continuous clock would show: modulo the loop for looping
 * clips, clamped terminal hold for play-once clips. This function takes
 * the authored rate as a supported `ClipFps` and rejects anything else.
 */
export function advancePlaybackFrame(input: AdvancePlaybackInput): PlaybackAdvance {
  const fps = assertSupportedClipFps(input.fps)
  assertFiniteFrame(input.frame, 'frame')
  if (!Number.isFinite(input.elapsedSeconds) || input.elapsedSeconds < 0) {
    throw new Error(
      `elapsed seconds must be finite and non-negative; received ${input.elapsedSeconds}.`,
    )
  }
  const end = assertEndFrame(input.endFrame)
  const next = input.frame + input.elapsedSeconds * fps
  if (input.loop) {
    const loopCount = next >= end ? Math.floor(next / end) : 0
    return {
      frame: wrapLoopFrame(next, end),
      playing: true,
      reachedTerminal: false,
      loopCount,
      wrapped: loopCount > 0,
    }
  }
  if (next >= end) {
    return {
      frame: end,
      playing: false,
      reachedTerminal: true,
      loopCount: 0,
      wrapped: false,
    }
  }
  return {
    frame: Math.max(next, 0),
    playing: true,
    reachedTerminal: false,
    loopCount: 0,
    wrapped: false,
  }
}

/**
 * Measured preview cadence over presented advances. This is deliberately
 * NOT the authored rate and NOT any requested output rate: it is how many
 * advances were actually presented per elapsed second, plus how many
 * nominal presentations were skipped (e.g. while a tab was hidden). The
 * nominal interval is learned as the smallest observed advance interval
 * unless an expected interval is supplied.
 */
export interface PreviewCadenceSnapshot {
  readonly presentedCount: number
  readonly droppedPresentationCount: number
  readonly totalElapsedSeconds: number
  readonly nominalIntervalSeconds: number | null
  /** Presented advances per elapsed second; null before any advance. */
  readonly measuredFps: number | null
}

export class PreviewCadenceTracker {
  private presented = 0
  private dropped = 0
  private totalElapsed = 0
  private nominalInterval: number | null

  constructor(options: { readonly expectedIntervalSeconds?: number } = {}) {
    if (
      options.expectedIntervalSeconds !== undefined &&
      (!Number.isFinite(options.expectedIntervalSeconds) ||
        options.expectedIntervalSeconds <= 0)
    ) {
      throw new Error(
        `expected presentation interval must be finite and positive; received ${options.expectedIntervalSeconds}.`,
      )
    }
    this.nominalInterval = options.expectedIntervalSeconds ?? null
  }

  /** Record one presented advance spanning `elapsedSeconds`. */
  record(elapsedSeconds: number): void {
    if (!Number.isFinite(elapsedSeconds) || elapsedSeconds <= 0) {
      throw new Error(
        `presentation elapsed seconds must be finite and positive; received ${elapsedSeconds}.`,
      )
    }
    if (this.nominalInterval !== null) {
      const expected = Math.round(elapsedSeconds / this.nominalInterval)
      if (expected > 1) {
        this.dropped += expected - 1
      }
    }
    if (this.nominalInterval === null || elapsedSeconds < this.nominalInterval) {
      this.nominalInterval = elapsedSeconds
    }
    this.presented += 1
    this.totalElapsed += elapsedSeconds
  }

  reset(): void {
    this.presented = 0
    this.dropped = 0
    this.totalElapsed = 0
    // Keep a supplied/learning nominal interval: resetting the epoch must
    // not make the next (possibly large) interval look dropped-free by
    // relearning it as nominal. A fresh tracker constructed with no
    // expected interval starts at null again only via a new instance.
  }

  snapshot(): PreviewCadenceSnapshot {
    return {
      presentedCount: this.presented,
      droppedPresentationCount: this.dropped,
      totalElapsedSeconds: this.totalElapsed,
      nominalIntervalSeconds: this.nominalInterval,
      measuredFps: this.totalElapsed > 0 ? this.presented / this.totalElapsed : null,
    }
  }

  get presentedCount(): number {
    return this.presented
  }

  get droppedPresentationCount(): number {
    return this.dropped
  }

  get measuredFps(): number | null {
    return this.totalElapsed > 0 ? this.presented / this.totalElapsed : null
  }
}

/**
 * Read-only timing metadata for one clip. `requestedOutputFps` is null
 * when no output rate was requested (e.g. interactive preview);
 * `measuredPreviewFps` is null until an advance has been presented.
 * The three rates are reported side by side and never merged.
 */
export interface ClipTimingMetadata {
  readonly clipId: string
  readonly authoredFps: ClipFps
  readonly requestedOutputFps: number | null
  readonly measuredPreviewFps: number | null
  readonly droppedPresentationCount: number
  readonly presentedCount: number
  readonly endFrame: number
  readonly durationSeconds: number
  readonly loop: boolean
}

export function clipTimingMetadata(
  clip: AnimationClip,
  options: {
    readonly requestedOutputFps?: number | null
    readonly measuredPreviewFps?: number | null
    readonly droppedPresentationCount?: number
    readonly presentedCount?: number
  } = {},
): ClipTimingMetadata {
  const requested = options.requestedOutputFps ?? null
  if (requested !== null) {
    assertPositiveRate(requested, 'requested output rate')
  }
  const measured = options.measuredPreviewFps ?? null
  if (measured !== null && !(Number.isFinite(measured) && measured >= 0)) {
    throw new Error(`measured preview fps must be finite and non-negative; received ${measured}.`)
  }
  return {
    clipId: clip.id,
    authoredFps: resolveClipFps(clip),
    requestedOutputFps: requested,
    measuredPreviewFps: measured,
    droppedPresentationCount: options.droppedPresentationCount ?? 0,
    presentedCount: options.presentedCount ?? 0,
    endFrame: assertEndFrame(clip.endFrame),
    durationSeconds: clipDurationSeconds(clip),
    loop: clip.loop,
  }
}

/**
 * Encoder timestamp quantization report. Boundaries are quantized
 * cumulatively (each from its absolute exact time) and delays are the
 * subtraction of consecutive quantized boundaries, so the total never
 * drifts beyond the final boundary's rounding. `uniformRateGuaranteed`
 * is always false: quantized delays (e.g. GIF centiseconds at 24 fps
 * alternating 4/5 cs, or alternating 1/2 cs at 60 fps) are not a uniform
 * frame rate, and no consumer may claim one from this report.
 */
export interface TimestampQuantizationReport {
  /** Encoder quantum in seconds (0.01 for GIF centiseconds). */
  readonly quantumSeconds: number
  readonly exactTotalSeconds: number
  readonly quantizedTotalSeconds: number
  /** `quantizedTotalSeconds - exactTotalSeconds`. */
  readonly totalErrorSeconds: number
  /** Largest absolute per-boundary error, in seconds (<= quantum/2 + float noise). */
  readonly maxBoundaryErrorSeconds: number
  readonly uniformRateGuaranteed: false
}

export function buildTimestampQuantizationReport(
  exactBoundariesSeconds: readonly number[],
  quantizedBoundariesSeconds: readonly number[],
  quantumSeconds: number,
): TimestampQuantizationReport {
  if (
    exactBoundariesSeconds.length === 0 ||
    exactBoundariesSeconds.length !== quantizedBoundariesSeconds.length
  ) {
    throw new Error(
      'Quantization report needs matching, non-empty exact and quantized boundary lists.',
    )
  }
  if (!Number.isFinite(quantumSeconds) || quantumSeconds <= 0) {
    throw new Error(`quantization quantum must be finite and positive; received ${quantumSeconds}.`)
  }
  let maxError = 0
  for (let index = 0; index < exactBoundariesSeconds.length; index += 1) {
    const exact = exactBoundariesSeconds[index]
    const quantized = quantizedBoundariesSeconds[index]
    if (!Number.isFinite(exact) || !Number.isFinite(quantized)) {
      throw new Error('Quantization boundaries must be finite numbers.')
    }
    maxError = Math.max(maxError, Math.abs(quantized - exact))
  }
  const lastIndex = exactBoundariesSeconds.length - 1
  const exactTotal = exactBoundariesSeconds[lastIndex]
  const quantizedTotal = quantizedBoundariesSeconds[lastIndex]
  return {
    quantumSeconds,
    exactTotalSeconds: exactTotal,
    quantizedTotalSeconds: quantizedTotal,
    totalErrorSeconds: quantizedTotal - exactTotal,
    maxBoundaryErrorSeconds: maxError,
    uniformRateGuaranteed: false,
  }
}

export interface QuantizedBoundariesCs {
  readonly boundariesCs: readonly number[]
  readonly delaysCs: readonly number[]
  readonly report: TimestampQuantizationReport
}

/**
 * Quantize cumulative exact boundary times to GIF centiseconds. Each
 * boundary is `round(seconds * 100)` from its absolute exact time, so
 * delays telescope to the final quantized boundary with no drift.
 */
export function quantizeBoundariesToCs(
  exactBoundariesSeconds: readonly number[],
): QuantizedBoundariesCs {
  const boundariesCs = exactBoundariesSeconds.map((seconds) => {
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new Error(`boundary seconds must be finite and non-negative; received ${seconds}.`)
    }
    return Math.round(seconds * 100)
  })
  const delaysCs: number[] = []
  let previous = 0
  for (const boundary of boundariesCs) {
    delaysCs.push(boundary - previous)
    previous = boundary
  }
  const quantizedSeconds = boundariesCs.map((cs) => cs / 100)
  return {
    boundariesCs,
    delaysCs,
    report: buildTimestampQuantizationReport(
      exactBoundariesSeconds,
      quantizedSeconds,
      0.01,
    ),
  }
}
