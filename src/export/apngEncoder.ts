/**
 * Pure TypeScript APNG encoder sink (full-frame 8-bit RGBA, color type 6).
 *
 * Format choices:
 *
 * - Every frame is a full-canvas image at `(0, 0)`, matching the rectangular
 *   export gate. No sub-rectangles, cropping or delta frames are emitted.
 * - Each `fcTL` uses `dispose_op = 0` (none) and `blend_op = 0` (source) so
 *   moving edges and partial alpha replace the previous frame without trails.
 * - The first frame's zlib stream lives in `IDAT`; later frames live in
 *   `fdAT` with a sequence number prefix. Sequence numbers increment across
 *   every `fcTL` and `fdAT`; `IDAT` carries none.
 * - `acTL.num_plays` is `0` for repeat/loop and `1` for play-once. `repeat`
 *   must be supplied explicitly so loop semantics are never guessed.
 * - Frames are top-left origin RGBA exactly as captured: rows are emitted in
 *   order with a zero ("None") filter byte and never flipped.
 * - Per-frame delays are supplied as exact rational milliseconds
 *   (`{ numerator, denominator }`), reduced by gcd and checked against the
 *   16-bit delay limit. `fcTL` stores seconds, so the reduced millisecond
 *   rational is divided by 1000 and reduced again; unrepresentable delays
 *   fail before any data is emitted. `apngDelayFromTicks` and
 *   `apngFrameDelaysFromSchedule` reuse the GIF workflow's format-neutral
 *   rational presentation clock.
 * - Frames are compressed one at a time; the encoder never retains caller
 *   RGBA buffers. `StreamingApngEncoder` keeps only compressed frame payloads
 *   until `finish()` allocates the bounded final file. Abort checks run
 *   between frames and before finishing, and cancellation drops buffered
 *   compressed frames.
 */

import { zlibSync } from 'fflate'
import type {
  GifPresentationClock,
  GifSampleSchedule,
} from './gifPlan'

/** MIME type for APNG downloads and save routes. */
export const APNG_MIME_TYPE = 'image/apng'

/** Download extension including the leading dot. */
export const APNG_FILE_EXTENSION = '.apng'

/** Explicit format descriptor for save/preview adapters. */
export interface ApngFileFormat {
  readonly mimeType: string
  readonly extension: string
}

export function apngMimeType(): string {
  return APNG_MIME_TYPE
}

export function apngFileExtension(): string {
  return APNG_FILE_EXTENSION
}

export function apngFileFormat(): ApngFileFormat {
  return { mimeType: APNG_MIME_TYPE, extension: APNG_FILE_EXTENSION }
}

const INVALID_FILENAME_CHARACTERS = /[\\/:*?"<>|\u0000-\u001f]+/g

function sanitizeBase(value: string, fallback: string): string {
  const base = value
    .trim()
    .replace(INVALID_FILENAME_CHARACTERS, '-')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .slice(0, 80)
    .trim()
  return base.length > 0 ? base : fallback
}

/**
 * Sanitized `<project>-<clip>.apng` name using the same rules as the GIF
 * download name, so a format choice can reuse the same project/clip inputs.
 */
export function apngExportFileName(projectName: string, clipName: string): string {
  const project = sanitizeBase(projectName, 'project')
  const clip = sanitizeBase(clipName, 'clip')
  const combined = `${project}-${clip}`.slice(0, 80).trim()
  return `${combined.length > 0 ? combined : 'project-clip'}${APNG_FILE_EXTENSION}`
}

/** Bounds shared with the capture gate and encoder. */
export const MIN_APNG_DIMENSION = 1
export const MAX_APNG_DIMENSION = 1024
export const MAX_APNG_PIXELS_PER_FRAME = 1024 * 1024

/** Each `delay_num` / `delay_den` field is an unsigned 16-bit integer. */
export const MAX_APNG_DELAY_FIELD = 65535

/** Sequence numbers are unsigned 32-bit; N frames consume 2N-1 numbers. */
export const MAX_APNG_FRAMES = 0x80000000
export const DEFAULT_APNG_MAX_FRAMES = 100_000

/** Bounded result size for one encoded file. */
export const MAX_APNG_OUTPUT_BYTES = 256 * 1024 * 1024

/** Bounded compressed payload size for one frame chunk. */
export const DEFAULT_APNG_MAX_FRAME_CHUNK_BYTES = 16 * 1024 * 1024

export const DEFAULT_APNG_COMPRESSION_LEVEL = 6

/** APNG frame control constants. */
export const APNG_DISPOSE_OP_NONE = 0
export const APNG_BLEND_OP_SOURCE = 0
export const APNG_NUM_PLAYS_INFINITE = 0
export const APNG_NUM_PLAYS_ONCE = 1

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const MAX_UINT32 = 0xffffffff
const MIN_OUTPUT_BYTES = 61 + 54 * 1 + 1

/** Reduced rational delay in milliseconds. */
export interface ApngDelay {
  readonly numerator: number
  readonly denominator: number
}

/** One captured full-frame RGBA image and its exact rational hold. */
export interface ApngRgbaFrame {
  /** Top-left origin 8-bit RGBA pixels, length `width * height * 4`. */
  readonly rgba: Uint8Array
  readonly width: number
  readonly height: number
  /** Hold duration in milliseconds as an exact positive rational. */
  readonly delay: ApngDelay
}

export type ApngProgressCallback = (
  completedFrames: number,
  totalFrames: number | null,
) => void

export interface ApngEncodeOptions {
  /** Explicit loop semantics: `true` = infinite repeat, `false` = play once. */
  readonly repeat: boolean
  readonly signal?: AbortSignal
  readonly onProgress?: ApngProgressCallback
  /** Optional expected frame count for streaming progress and validation. */
  readonly totalFrames?: number
  readonly maxFrames?: number
  readonly maxOutputBytes?: number
  readonly maxFrameChunkBytes?: number
  readonly maxPixelsPerFrame?: number
  readonly compressionLevel?: number
}

export interface ApngEncoderStats {
  readonly frameCount: number
  readonly retainedFrameCount: number
  readonly compressedBytes: number
  readonly outputBytes: number
  readonly maxCompressedFrameBytes: number
  readonly numPlays: number
}

export type ApngDelayClock = Pick<
  GifPresentationClock,
  'sourceTicksPerSecond' | 'speedNumerator' | 'speedDenominator'
>

function greatestCommonDivisor(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left
  let b = right < 0n ? -right : right
  while (b !== 0n) {
    const next = a % b
    a = b
    b = next
  }
  return a === 0n ? 1n : a
}

function reducePositiveRational(
  numerator: bigint,
  denominator: bigint,
): { readonly numerator: bigint; readonly denominator: bigint } {
  const divisor = greatestCommonDivisor(numerator, denominator)
  return {
    numerator: numerator / divisor,
    denominator: denominator / divisor,
  }
}

function assertPositiveInteger(value: unknown, label: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1
  ) {
    throw new RangeError(
      `${label} must be a positive integer; received ${String(value)}.`,
    )
  }
  return value
}

function normalizeLimit(
  value: number | undefined,
  fallback: number,
  label: string,
  max: number,
): number {
  const resolved = value ?? fallback
  if (
    typeof resolved !== 'number' ||
    !Number.isSafeInteger(resolved) ||
    resolved < 1 ||
    resolved > max
  ) {
    throw new RangeError(
      `${label} must be an integer from 1 to ${max}; received ${String(resolved)}.`,
    )
  }
  return resolved
}

type FflateLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9

function normalizeCompressionLevel(value: number | undefined): FflateLevel {
  const resolved = value ?? DEFAULT_APNG_COMPRESSION_LEVEL
  if (
    typeof resolved !== 'number' ||
    !Number.isInteger(resolved) ||
    resolved < 0 ||
    resolved > 9
  ) {
    throw new RangeError(
      `APNG compression level must be an integer from 0 to 9; received ${String(resolved)}.`,
    )
  }
  return resolved as FflateLevel
}

/**
 * Validate and reduce one rational millisecond delay. Both numerator and
 * denominator must reduce to positive integers within the 16-bit field
 * range (`<= 65535`); zero, negative and non-integer values are rejected.
 */
export function normalizeApngDelay(delay: ApngDelay): ApngDelay {
  if (typeof delay !== 'object' || delay === null) {
    throw new TypeError(
      'APNG frame delay must be a rational { numerator, denominator } in milliseconds.',
    )
  }
  const { numerator, denominator } = delay
  if (
    typeof numerator !== 'number' ||
    !Number.isSafeInteger(numerator) ||
    numerator <= 0
  ) {
    throw new RangeError(
      `APNG frame delay numerator must be a positive integer in milliseconds; received ${String(numerator)}.`,
    )
  }
  if (
    typeof denominator !== 'number' ||
    !Number.isSafeInteger(denominator) ||
    denominator <= 0
  ) {
    throw new RangeError(
      `APNG frame delay denominator must be a positive integer; received ${String(denominator)}.`,
    )
  }
  const reduced = reducePositiveRational(
    BigInt(numerator),
    BigInt(denominator),
  )
  if (
    reduced.numerator > BigInt(MAX_APNG_DELAY_FIELD) ||
    reduced.denominator > BigInt(MAX_APNG_DELAY_FIELD)
  ) {
    throw new RangeError(
      `APNG frame delay ${numerator}/${denominator} ms reduces to ${reduced.numerator}/${reduced.denominator}, exceeding the 16-bit delay limit of ${MAX_APNG_DELAY_FIELD}.`,
    )
  }
  return {
    numerator: Number(reduced.numerator),
    denominator: Number(reduced.denominator),
  }
}

/**
 * Convert a reduced millisecond delay to the seconds fraction stored in
 * `fcTL`. The conversion may produce a denominator above 16 bits; such a
 * delay is rejected rather than silently rounded.
 */
export function apngSecondsDelay(delay: ApngDelay): ApngDelay {
  const milliseconds = normalizeApngDelay(delay)
  const reduced = reducePositiveRational(
    BigInt(milliseconds.numerator),
    BigInt(milliseconds.denominator) * 1000n,
  )
  if (
    reduced.numerator > BigInt(MAX_APNG_DELAY_FIELD) ||
    reduced.denominator > BigInt(MAX_APNG_DELAY_FIELD)
  ) {
    throw new RangeError(
      `APNG frame delay ${milliseconds.numerator}/${milliseconds.denominator} ms is unrepresentable in fcTL seconds fields: it reduces to ${reduced.numerator}/${reduced.denominator} s, and both fields must be <= ${MAX_APNG_DELAY_FIELD}.`,
    )
  }
  return {
    numerator: Number(reduced.numerator),
    denominator: Number(reduced.denominator),
  }
}

/**
 * Convert a source-tick hold and rational speed clock to an exact reduced
 * millisecond delay accepted by `ApngRgbaFrame.delay`. Rejects values that
 * cannot be represented in either the millisecond input or `fcTL` fields.
 */
export function apngDelayFromTicks(
  holdTicks: number,
  clock: ApngDelayClock,
): ApngDelay {
  const hold = assertPositiveInteger(holdTicks, 'APNG frame hold ticks')
  if (typeof clock !== 'object' || clock === null) {
    throw new TypeError(
      'APNG presentation clock must include sourceTicksPerSecond, speedNumerator and speedDenominator.',
    )
  }
  const sourceTicksPerSecond = assertPositiveInteger(
    clock.sourceTicksPerSecond,
    'APNG source ticks per second',
  )
  const speedNumerator = assertPositiveInteger(
    clock.speedNumerator,
    'APNG speed numerator',
  )
  const speedDenominator = assertPositiveInteger(
    clock.speedDenominator,
    'APNG speed denominator',
  )
  const reduced = reducePositiveRational(
    BigInt(hold) * 1000n * BigInt(speedDenominator),
    BigInt(sourceTicksPerSecond) * BigInt(speedNumerator),
  )
  if (
    reduced.numerator > BigInt(MAX_APNG_DELAY_FIELD) ||
    reduced.denominator > BigInt(MAX_APNG_DELAY_FIELD)
  ) {
    throw new RangeError(
      `APNG delay for ${hold} source tick(s) at ${speedNumerator}/${speedDenominator} speed is ${reduced.numerator}/${reduced.denominator} ms, exceeding the 16-bit delay limit of ${MAX_APNG_DELAY_FIELD}.`,
    )
  }
  const delay: ApngDelay = {
    numerator: Number(reduced.numerator),
    denominator: Number(reduced.denominator),
  }
  // Validate the encoded seconds fraction before accepting the delay.
  apngSecondsDelay(delay)
  return delay
}

/**
 * Derive one reduced millisecond delay per scheduled sample from the shared
 * format-neutral rational presentation schedule.
 */
export function apngFrameDelaysFromSchedule(
  schedule: Pick<GifSampleSchedule, 'samples' | 'clock'>,
): ApngDelay[] {
  if (typeof schedule !== 'object' || schedule === null) {
    throw new TypeError('APNG sample schedule must be provided.')
  }
  if (!Array.isArray(schedule.samples) || schedule.samples.length === 0) {
    throw new RangeError('APNG sample schedule must not be empty.')
  }
  if (typeof schedule.clock !== 'object' || schedule.clock === null) {
    throw new TypeError('APNG sample schedule is missing its presentation clock.')
  }
  let cursor = 0
  const delays: ApngDelay[] = []
  for (const sample of schedule.samples) {
    if (
      typeof sample !== 'object' ||
      sample === null ||
      !Number.isSafeInteger(sample.startTicks) ||
      sample.startTicks !== cursor ||
      !Number.isSafeInteger(sample.holdTicks) ||
      sample.holdTicks < 1
    ) {
      throw new RangeError(
        'APNG sample schedule is not monotone in presentation ticks.',
      )
    }
    delays.push(apngDelayFromTicks(sample.holdTicks, schedule.clock))
    cursor += sample.holdTicks
  }
  if (
    typeof schedule.clock.totalTicks === 'number' &&
    schedule.clock.totalTicks !== cursor
  ) {
    throw new RangeError(
      `APNG sample schedule total ticks ${schedule.clock.totalTicks} does not match summed holds ${cursor}.`,
    )
  }
  return delays
}

/** Resolve explicit loop semantics to `acTL.num_plays`. */
export function apngNumPlays(repeat: boolean): number {
  if (typeof repeat !== 'boolean') {
    throw new TypeError(
      `APNG repeat setting must be explicitly true or false; received ${String(repeat)}.`,
    )
  }
  return repeat ? APNG_NUM_PLAYS_INFINITE : APNG_NUM_PLAYS_ONCE
}

const CRC_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value =
        (value & 1) !== 0
          ? 0xedb88320 ^ (value >>> 1)
          : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function crcUpdate(crc: number, bytes: Uint8Array): number {
  let value = crc
  for (let index = 0; index < bytes.length; index += 1) {
    value = (CRC_TABLE[(value ^ bytes[index]) & 0xff] ^ (value >>> 8)) >>> 0
  }
  return value
}

function asciiBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length)
  for (let index = 0; index < text.length; index += 1) {
    bytes[index] = text.charCodeAt(index) & 0xff
  }
  return bytes
}

function writeUint16BE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 8) & 0xff
  target[offset + 1] = value & 0xff
}

function writeUint32BE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff
  target[offset + 1] = (value >>> 16) & 0xff
  target[offset + 2] = (value >>> 8) & 0xff
  target[offset + 3] = value & 0xff
}

function writeChunk(
  target: Uint8Array,
  offset: number,
  type: string,
  parts: readonly Uint8Array[],
): number {
  const typeBytes = asciiBytes(type)
  let dataLength = 0
  for (const part of parts) {
    dataLength += part.length
  }
  if (dataLength > MAX_UINT32) {
    throw new RangeError(
      `PNG ${type} chunk data length ${dataLength} exceeds the 32-bit chunk limit.`,
    )
  }
  let cursor = offset
  writeUint32BE(target, cursor, dataLength)
  cursor += 4
  target.set(typeBytes, cursor)
  cursor += 4
  let crc = 0xffffffff
  crc = crcUpdate(crc, typeBytes)
  for (const part of parts) {
    target.set(part, cursor)
    crc = crcUpdate(crc, part)
    cursor += part.length
  }
  writeUint32BE(target, cursor, (crc ^ 0xffffffff) >>> 0)
  cursor += 4
  return cursor
}

function abortError(): Error {
  const error = new Error('APNG encoding cancelled.')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw abortError()
  }
}

interface FrameGeometry {
  readonly width: number
  readonly height: number
}

function validateDimensions(
  width: unknown,
  height: unknown,
  maxPixelsPerFrame: number,
): FrameGeometry {
  for (const [axis, value] of [
    ['width', width],
    ['height', height],
  ] as const) {
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < MIN_APNG_DIMENSION ||
      value > MAX_APNG_DIMENSION
    ) {
      throw new RangeError(
        `APNG ${axis} must be an integer from ${MIN_APNG_DIMENSION} to ${MAX_APNG_DIMENSION} px; received ${String(value)}.`,
      )
    }
  }
  const resolvedWidth = width as number
  const resolvedHeight = height as number
  const pixels = resolvedWidth * resolvedHeight
  if (pixels > maxPixelsPerFrame) {
    throw new RangeError(
      `A ${resolvedWidth} x ${resolvedHeight} APNG frame has ${pixels} pixels, exceeding the ${maxPixelsPerFrame}-pixel per-frame limit.`,
    )
  }
  return { width: resolvedWidth, height: resolvedHeight }
}

/**
 * Prefix every RGBA scanline with filter type 0 ("None"). Rows stay in the
 * supplied top-left order: input row 0 becomes PNG row 0, never flipped.
 */
function buildFilteredScanlines(
  rgba: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const rowBytes = width * 4
  const stride = rowBytes + 1
  const raw = new Uint8Array(stride * height)
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * rowBytes
    const targetOffset = y * stride
    raw[targetOffset] = 0
    raw.set(rgba.subarray(rowOffset, rowOffset + rowBytes), targetOffset + 1)
  }
  return raw
}

interface StoredFrame {
  readonly compressed: Uint8Array
  readonly delaySeconds: ApngDelay
}

type EncoderState = 'open' | 'finished' | 'cancelled' | 'failed'

/**
 * Streaming APNG sink: push one captured RGBA frame at a time, then call
 * `finish()` once for the complete file bytes. RGBA input is compressed
 * synchronously and never retained; only compressed payloads are buffered
 * until finish. All numeric limits are enforced before output allocation.
 */
export class StreamingApngEncoder {
  private readonly numPlays: number
  private readonly signal: AbortSignal | undefined
  private readonly onProgress: ApngProgressCallback | undefined
  private readonly totalFrames: number | undefined
  private readonly maxFrames: number
  private readonly maxOutputBytes: number
  private readonly maxFrameChunkBytes: number
  private readonly maxPixelsPerFrame: number
  private readonly compressionLevel: FflateLevel

  private state: EncoderState = 'open'
  private width = 0
  private height = 0
  private frameCount = 0
  private compressedBytes = 0
  private maxCompressedFrameBytes = 0
  private outputBytes = 0
  private frames: StoredFrame[] = []

  constructor(options: ApngEncodeOptions) {
    if (typeof options !== 'object' || options === null) {
      throw new TypeError(
        'APNG encoder options must be provided with an explicit repeat boolean.',
      )
    }
    this.numPlays = apngNumPlays(options.repeat)
    if (options.signal !== undefined) {
      if (
        typeof options.signal !== 'object' ||
        options.signal === null ||
        typeof options.signal.aborted !== 'boolean'
      ) {
        throw new TypeError('APNG abort signal must be an AbortSignal.')
      }
    }
    this.signal = options.signal
    if (
      options.onProgress !== undefined &&
      typeof options.onProgress !== 'function'
    ) {
      throw new TypeError('APNG progress callback must be a function.')
    }
    this.onProgress = options.onProgress
    this.maxFrames = normalizeLimit(
      options.maxFrames,
      DEFAULT_APNG_MAX_FRAMES,
      'APNG max frames',
      MAX_APNG_FRAMES,
    )
    this.maxOutputBytes = normalizeLimit(
      options.maxOutputBytes,
      MAX_APNG_OUTPUT_BYTES,
      'APNG max output bytes',
      Number.MAX_SAFE_INTEGER,
    )
    if (this.maxOutputBytes < MIN_OUTPUT_BYTES) {
      throw new RangeError(
        `APNG max output bytes must be at least ${MIN_OUTPUT_BYTES} to hold a one-frame file; received ${this.maxOutputBytes}.`,
      )
    }
    this.maxFrameChunkBytes = normalizeLimit(
      options.maxFrameChunkBytes,
      DEFAULT_APNG_MAX_FRAME_CHUNK_BYTES,
      'APNG max frame chunk bytes',
      MAX_UINT32,
    )
    this.maxPixelsPerFrame = normalizeLimit(
      options.maxPixelsPerFrame,
      MAX_APNG_PIXELS_PER_FRAME,
      'APNG max pixels per frame',
      MAX_APNG_PIXELS_PER_FRAME,
    )
    this.compressionLevel = normalizeCompressionLevel(options.compressionLevel)
    if (options.totalFrames !== undefined) {
      const totalFrames = assertPositiveInteger(
        options.totalFrames,
        'APNG total frames',
      )
      if (totalFrames > this.maxFrames) {
        throw new RangeError(
          `APNG total frames ${totalFrames} exceeds the configured maximum of ${this.maxFrames}.`,
        )
      }
      this.totalFrames = totalFrames
    } else {
      this.totalFrames = undefined
    }
    if (this.signal?.aborted === true) {
      this.cancel()
      throw abortError()
    }
  }

  private assertOpen(action: string): void {
    if (this.state === 'finished') {
      throw new Error(`APNG encoder cannot ${action} after finish().`)
    }
    if (this.state === 'cancelled') {
      throw abortError()
    }
    if (this.state === 'failed') {
      throw new Error(
        `APNG encoder cannot ${action} after an earlier encoding failure.`,
      )
    }
  }

  private checkAbort(): void {
    if (this.signal?.aborted === true) {
      this.cancel()
      throw abortError()
    }
  }

  private fail(): void {
    this.frames = []
    this.state = 'failed'
  }

  /** Release buffered compressed frames without publishing output. */
  cancel(): void {
    if (this.state === 'finished') {
      return
    }
    this.frames = []
    this.state = 'cancelled'
  }

  stats(): ApngEncoderStats {
    return {
      frameCount: this.frameCount,
      retainedFrameCount: this.frames.length,
      compressedBytes: this.compressedBytes,
      outputBytes: this.outputBytes,
      maxCompressedFrameBytes: this.maxCompressedFrameBytes,
      numPlays: this.numPlays,
    }
  }

  push(frame: ApngRgbaFrame): void {
    this.assertOpen('push frames')
    this.checkAbort()
    if (this.totalFrames !== undefined && this.frameCount >= this.totalFrames) {
      throw new RangeError(
        `APNG encoder expected ${this.totalFrames} frames, but another frame was supplied.`,
      )
    }
    if (this.frameCount >= this.maxFrames) {
      throw new RangeError(
        `APNG frame count exceeds the configured maximum of ${this.maxFrames} frames.`,
      )
    }
    if (typeof frame !== 'object' || frame === null) {
      throw new TypeError(
        'APNG frame must include rgba, width, height and delay.',
      )
    }
    const geometry = validateDimensions(
      frame.width,
      frame.height,
      this.maxPixelsPerFrame,
    )
    if (
      this.frameCount > 0 &&
      (geometry.width !== this.width || geometry.height !== this.height)
    ) {
      throw new RangeError(
        `All APNG frames must share the same dimensions; expected ${this.width} x ${this.height}, received ${geometry.width} x ${geometry.height}.`,
      )
    }
    if (!(frame.rgba instanceof Uint8Array)) {
      throw new TypeError('APNG frame rgba must be a Uint8Array.')
    }
    const expectedBytes = geometry.width * geometry.height * 4
    if (frame.rgba.length !== expectedBytes) {
      throw new RangeError(
        `APNG RGBA buffer length ${frame.rgba.length} does not match ${geometry.width} x ${geometry.height} (${expectedBytes} bytes).`,
      )
    }
    const delaySeconds = apngSecondsDelay(frame.delay)
    const filtered = buildFilteredScanlines(
      frame.rgba,
      geometry.width,
      geometry.height,
    )
    let compressed: Uint8Array
    try {
      compressed = zlibSync(filtered, { level: this.compressionLevel })
    } catch (error) {
      this.fail()
      throw error
    }
    this.checkAbort()
    if (compressed.length < 1) {
      this.fail()
      throw new Error('APNG compression produced an empty frame stream.')
    }
    if (compressed.length > this.maxFrameChunkBytes) {
      throw new RangeError(
        `APNG compressed frame ${this.frameCount + 1} is ${compressed.length} bytes, exceeding the ${this.maxFrameChunkBytes}-byte chunk limit.`,
      )
    }
    const sequencePrefixBytes = this.frameCount === 0 ? 0 : 4
    if (compressed.length + sequencePrefixBytes > MAX_UINT32) {
      throw new RangeError(
        `APNG frame ${this.frameCount + 1} exceeds the 32-bit PNG chunk length limit.`,
      )
    }
    const nextFrameCount = this.frameCount + 1
    const nextCompressedBytes = this.compressedBytes + compressed.length
    const projectedOutputBytes =
      61 + 54 * nextFrameCount + nextCompressedBytes
    if (projectedOutputBytes > this.maxOutputBytes) {
      throw new RangeError(
        `APNG output would be ${projectedOutputBytes} bytes, exceeding the ${this.maxOutputBytes}-byte output limit.`,
      )
    }
    if (nextFrameCount === 1) {
      this.width = geometry.width
      this.height = geometry.height
    }
    this.frameCount = nextFrameCount
    this.compressedBytes = nextCompressedBytes
    if (compressed.length > this.maxCompressedFrameBytes) {
      this.maxCompressedFrameBytes = compressed.length
    }
    this.frames.push({ compressed, delaySeconds })
    if (this.onProgress !== undefined) {
      this.onProgress(this.frameCount, this.totalFrames ?? null)
    }
  }

  finish(): Uint8Array {
    if (this.state === 'finished') {
      throw new Error('APNG encoder has already finished.')
    }
    if (this.state === 'cancelled') {
      throw abortError()
    }
    if (this.state === 'failed') {
      throw new Error('APNG encoder failed earlier and cannot finish.')
    }
    this.checkAbort()
    if (this.frameCount === 0) {
      throw new Error('Cannot encode an APNG without frames.')
    }
    if (
      this.totalFrames !== undefined &&
      this.frameCount !== this.totalFrames
    ) {
      throw new RangeError(
        `APNG expected ${this.totalFrames} frames, received ${this.frameCount}.`,
      )
    }
    const totalBytes = 61 + 54 * this.frameCount + this.compressedBytes
    if (totalBytes > this.maxOutputBytes) {
      throw new RangeError(
        `APNG output is ${totalBytes} bytes, exceeding the ${this.maxOutputBytes}-byte output limit.`,
      )
    }
    const output = new Uint8Array(totalBytes)
    let offset = 0
    output.set(PNG_SIGNATURE, offset)
    offset += PNG_SIGNATURE.length

    const ihdr = new Uint8Array(13)
    writeUint32BE(ihdr, 0, this.width)
    writeUint32BE(ihdr, 4, this.height)
    ihdr[8] = 8
    ihdr[9] = 6
    ihdr[10] = 0
    ihdr[11] = 0
    ihdr[12] = 0
    offset = writeChunk(output, offset, 'IHDR', [ihdr])

    const actl = new Uint8Array(8)
    writeUint32BE(actl, 0, this.frameCount)
    writeUint32BE(actl, 4, this.numPlays)
    offset = writeChunk(output, offset, 'acTL', [actl])

    let sequence = 0
    for (let index = 0; index < this.frameCount; index += 1) {
      const stored = this.frames[index]
      const fctl = new Uint8Array(26)
      writeUint32BE(fctl, 0, sequence)
      sequence += 1
      writeUint32BE(fctl, 4, this.width)
      writeUint32BE(fctl, 8, this.height)
      writeUint32BE(fctl, 12, 0)
      writeUint32BE(fctl, 16, 0)
      writeUint16BE(fctl, 20, stored.delaySeconds.numerator)
      writeUint16BE(fctl, 22, stored.delaySeconds.denominator)
      fctl[24] = APNG_DISPOSE_OP_NONE
      fctl[25] = APNG_BLEND_OP_SOURCE
      offset = writeChunk(output, offset, 'fcTL', [fctl])
      if (index === 0) {
        offset = writeChunk(output, offset, 'IDAT', [stored.compressed])
      } else {
        const frameSequence = new Uint8Array(4)
        writeUint32BE(frameSequence, 0, sequence)
        sequence += 1
        offset = writeChunk(output, offset, 'fdAT', [
          frameSequence,
          stored.compressed,
        ])
      }
    }
    offset = writeChunk(output, offset, 'IEND', [])
    if (offset !== totalBytes) {
      this.fail()
      throw new Error(
        `Internal APNG size mismatch: wrote ${offset} of ${totalBytes} bytes.`,
      )
    }
    this.outputBytes = totalBytes
    this.state = 'finished'
    this.frames = []
    return output
  }
}

/**
 * Encode an in-memory frame list. Still compresses one frame at a time and
 * releases RGBA references immediately; callers with large clips should use
 * `StreamingApngEncoder` or `encodeApngAsync` so the caller does not retain
 * every frame either.
 */
export function encodeApng(
  frames: readonly ApngRgbaFrame[],
  options: ApngEncodeOptions,
): Uint8Array {
  if (!Array.isArray(frames)) {
    throw new TypeError('APNG frames must be an array.')
  }
  if (frames.length === 0) {
    throw new Error('Cannot encode an APNG without frames.')
  }
  if (typeof options !== 'object' || options === null) {
    throw new TypeError(
      'APNG encoder options must be provided with an explicit repeat boolean.',
    )
  }
  if (
    options.totalFrames !== undefined &&
    options.totalFrames !== frames.length
  ) {
    throw new RangeError(
      `APNG expected totalFrames ${options.totalFrames} to match the ${frames.length} supplied frames.`,
    )
  }
  const encoder = new StreamingApngEncoder({
    ...options,
    totalFrames: frames.length,
  })
  try {
    for (const frame of frames) {
      encoder.push(frame)
    }
    return encoder.finish()
  } catch (error) {
    encoder.cancel()
    throw error
  }
}

function hasAsyncIterator(
  source: Iterable<ApngRgbaFrame> | AsyncIterable<ApngRgbaFrame>,
): source is AsyncIterable<ApngRgbaFrame> {
  return (
    typeof (source as AsyncIterable<ApngRgbaFrame>)[Symbol.asyncIterator] ===
    'function'
  )
}

/**
 * Encode frames supplied lazily by a sync or async iterable, checking the
 * abort signal between frames and closing the source on failure/cancellation.
 */
export async function encodeApngAsync(
  source: Iterable<ApngRgbaFrame> | AsyncIterable<ApngRgbaFrame>,
  options: ApngEncodeOptions,
): Promise<Uint8Array> {
  if (typeof source !== 'object' || source === null) {
    throw new TypeError('APNG frame source must be iterable or async iterable.')
  }
  if (typeof options !== 'object' || options === null) {
    throw new TypeError(
      'APNG encoder options must be provided with an explicit repeat boolean.',
    )
  }
  const resolvedOptions: ApngEncodeOptions = Array.isArray(source)
    ? {
        ...options,
        totalFrames: options.totalFrames ?? source.length,
      }
    : options
  const encoder = new StreamingApngEncoder(resolvedOptions)
  const signal = resolvedOptions.signal
  try {
    if (hasAsyncIterator(source)) {
      const iterator = source[Symbol.asyncIterator]()
      let completed = false
      try {
        for (;;) {
          throwIfAborted(signal)
          const next = await iterator.next()
          throwIfAborted(signal)
          if (next.done === true) {
            completed = true
            break
          }
          encoder.push(next.value)
        }
      } finally {
        if (!completed && typeof iterator.return === 'function') {
          try {
            await iterator.return()
          } catch {
            // Source cleanup failure must not hide the encoding error.
          }
        }
      }
    } else if (typeof source[Symbol.iterator] === 'function') {
      const iterator = source[Symbol.iterator]()
      let completed = false
      try {
        for (;;) {
          throwIfAborted(signal)
          const next = iterator.next()
          throwIfAborted(signal)
          if (next.done === true) {
            completed = true
            break
          }
          encoder.push(next.value)
        }
      } finally {
        if (!completed && typeof iterator.return === 'function') {
          try {
            iterator.return()
          } catch {
            // Source cleanup failure must not hide the encoding error.
          }
        }
      }
    } else {
      throw new TypeError(
        'APNG frame source must be iterable or async iterable.',
      )
    }
    return encoder.finish()
  } catch (error) {
    encoder.cancel()
    throw error
  }
}
