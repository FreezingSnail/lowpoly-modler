/**
 * Animated WebP adapter and pure TypeScript RIFF muxer.
 *
 * Encoder choice (no new dependency, offline, alpha-preserving):
 *
 * - Individual frames are encoded by the target's own canvas WebP encoder
 *   (`HTMLCanvasElement.toBlob('image/webp', quality)` or
 *   `OffscreenCanvas.convertToBlob({ type: 'image/webp', quality })`) behind
 *   the injectable {@link WebpStaticFrameEncoder} boundary. Modern Chromium
 *   (web and Tauri WebView) ships this encoder (libwebp, BSD-3-Clause) with
 *   lossy alpha; `cwebp` / WebCodecs are not required and nothing is bundled.
 * - The animation container is written by this module as a pure RIFF/WEBP
 *   stream: `VP8X` (animation + alpha feature flags), `ANIM` (background
 *   color and loop count 0 = infinite / 1 = once) and one `ANMF` per frame
 *   carrying the static frame's `ALPH` + `VP8 ` / `VP8L` chunks. The RIFF
 *   header, `VP8X`, `ICCP`, `EXIF` and `XMP ` chunks from the static frame
 *   are stripped safely.
 * - Capability probing runs a real 2×2 semi-transparent frame through the
 *   runtime canvas and parses the result. Missing canvas, missing encoder,
 *   non-WebP output and dropped alpha are reported with actionable messages
 *   before capture; no silent fallback is attempted.
 *
 * Timing: WebP `ANMF` frame durations are 24-bit milliseconds. Cumulative
 * presentation boundaries are quantized from the rational shot clock
 * (`round(ticks * 1000 * speedDenominator / (sourceTicksPerSecond *
 * speedNumerator))`) and consecutive boundaries are subtracted so total
 * playback duration never drifts. Zero/non-monotone/unrepresentable or
 * overflowing durations are rejected rather than clamped.
 *
 * Bounds and memory: canvas dimensions/pixels, frame count, output bytes and
 * estimated capture work are validated before capture. Capture and static
 * encoding run one frame at a time; raw RGBA frames are never retained, and
 * only compressed static frame payloads accumulate up to the byte budget.
 * Animated WebP requires at least two frames; a one-frame request is
 * rejected instead of silently falling back to a static WebP file.
 */

/** MIME type of an animated WebP file. */
export const WEBP_ANIMATION_MIME_TYPE = 'image/webp'
/** File extension of an animated WebP file (including the dot). */
export const WEBP_ANIMATION_EXTENSION = '.webp'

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
 * Sanitized `<project>-<clip>.webp` name using the same rules as the GIF and
 * APNG download names, so a format choice can reuse the same project/clip
 * inputs.
 */
export function webpExportFileName(
  projectName: string,
  clipName: string,
): string {
  const project = sanitizeBase(projectName, 'project')
  const clip = sanitizeBase(clipName, 'clip')
  const combined = `${project}-${clip}`.slice(0, 80).trim()
  return `${combined.length > 0 ? combined : 'project-clip'}${WEBP_ANIMATION_EXTENSION}`
}

/** Bounds shared by the muxer and the capture/encode pipeline. */
export const MAX_WEBP_DIMENSION = 1024
export const MAX_WEBP_PIXELS_PER_FRAME = 1024 * 1024
export const MAX_WEBP_FRAME_COUNT = 4096
export const MAX_WEBP_OUTPUT_BYTES = 64 * 1024 * 1024
export const MAX_WEBP_ESTIMATED_WORK = 512 * 1024 * 1024

/** 24-bit ANMF frame duration field maximum. */
export const MAX_WEBP_FRAME_DURATION_MS = 0xffffff

/** Default static frame quality passed to the canvas encoder (0..100). */
export const DEFAULT_WEBP_QUALITY = 80

export const WEBP_ANIMATION_DISPOSALS = ['none', 'background'] as const
export type WebpFrameDisposal = (typeof WEBP_ANIMATION_DISPOSALS)[number]

export const WEBP_ANIMATION_BLENDS = ['over', 'source'] as const
export type WebpFrameBlend = (typeof WEBP_ANIMATION_BLENDS)[number]

/** Restore the canvas to the background color between independent frames. */
export const DEFAULT_WEBP_DISPOSAL: WebpFrameDisposal = 'background'
/**
 * Replace canvas pixels with the frame (WebP blending flag "do not blend").
 * Correct for complete frames whose alpha represents transparency, even when
 * consecutive frames are composited.
 */
export const DEFAULT_WEBP_BLEND: WebpFrameBlend = 'source'

export type WebpBackground = readonly [
  red: number,
  green: number,
  blue: number,
  alpha: number,
]

export interface WebpAnimationLimits {
  readonly maxWidth: number
  readonly maxHeight: number
  readonly maxPixelsPerFrame: number
  readonly maxFrames: number
  readonly maxBytes: number
  readonly maxEstimatedWork: number
}

export const DEFAULT_WEBP_ANIMATION_LIMITS: WebpAnimationLimits = Object.freeze({
  maxWidth: MAX_WEBP_DIMENSION,
  maxHeight: MAX_WEBP_DIMENSION,
  maxPixelsPerFrame: MAX_WEBP_PIXELS_PER_FRAME,
  maxFrames: MAX_WEBP_FRAME_COUNT,
  maxBytes: MAX_WEBP_OUTPUT_BYTES,
  maxEstimatedWork: MAX_WEBP_ESTIMATED_WORK,
})

function validatePositiveIntegerLimit(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(
      `Animated WebP limit ${name} must be a positive integer; received ${value}.`,
    )
  }
  return value
}

/** Resolve optional limit overrides, validating every bound. */
export function resolveWebpAnimationLimits(
  overrides: Partial<WebpAnimationLimits> = {},
): WebpAnimationLimits {
  return {
    maxWidth: validatePositiveIntegerLimit(
      'maxWidth',
      overrides.maxWidth ?? DEFAULT_WEBP_ANIMATION_LIMITS.maxWidth,
    ),
    maxHeight: validatePositiveIntegerLimit(
      'maxHeight',
      overrides.maxHeight ?? DEFAULT_WEBP_ANIMATION_LIMITS.maxHeight,
    ),
    maxPixelsPerFrame: validatePositiveIntegerLimit(
      'maxPixelsPerFrame',
      overrides.maxPixelsPerFrame ??
        DEFAULT_WEBP_ANIMATION_LIMITS.maxPixelsPerFrame,
    ),
    maxFrames: validatePositiveIntegerLimit(
      'maxFrames',
      overrides.maxFrames ?? DEFAULT_WEBP_ANIMATION_LIMITS.maxFrames,
    ),
    maxBytes: validatePositiveIntegerLimit(
      'maxBytes',
      overrides.maxBytes ?? DEFAULT_WEBP_ANIMATION_LIMITS.maxBytes,
    ),
    maxEstimatedWork: validatePositiveIntegerLimit(
      'maxEstimatedWork',
      overrides.maxEstimatedWork ??
        DEFAULT_WEBP_ANIMATION_LIMITS.maxEstimatedWork,
    ),
  }
}

function abortError(): Error {
  const error = new Error('Animated WebP export cancelled.')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw abortError()
  }
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

function normalizeQuality(value: number | undefined): number {
  const quality = value ?? DEFAULT_WEBP_QUALITY
  if (!Number.isFinite(quality) || quality < 0 || quality > 100) {
    throw new RangeError(
      `Animated WebP quality must be a finite number from 0 to 100; received ${String(value)}.`,
    )
  }
  return quality
}

function normalizeBackground(
  input: WebpBackground | undefined,
  transparent: boolean,
): WebpBackground {
  const background: WebpBackground =
    input ??
    (transparent ? [0, 0, 0, 0] : [0, 0, 0, 255])
  if (!Array.isArray(background) || background.length !== 4) {
    throw new Error(
      'Animated WebP background color must be four integer channels (r, g, b, a) from 0 to 255.',
    )
  }
  for (const channel of background) {
    if (
      !Number.isInteger(channel) ||
      channel < 0 ||
      channel > 255
    ) {
      throw new Error(
        'Animated WebP background color must be four integer channels (r, g, b, a) from 0 to 255.',
      )
    }
  }
  if (!transparent && background[3] !== 255) {
    throw new Error(
      'Opaque animated WebP output requires a background color with alpha 255.',
    )
  }
  return [background[0], background[1], background[2], background[3]]
}

function normalizeTransparent(value: boolean | undefined): boolean {
  const transparent = value ?? true
  if (typeof transparent !== 'boolean') {
    throw new Error(
      `Animated WebP transparent option must be a boolean; received ${String(value)}.`,
    )
  }
  return transparent
}

function validateDisposal(value: WebpFrameDisposal): WebpFrameDisposal {
  if (value !== 'none' && value !== 'background') {
    throw new Error(
      `Animated WebP disposal must be "none" or "background"; received ${String(value)}.`,
    )
  }
  return value
}

function validateBlend(value: WebpFrameBlend): WebpFrameBlend {
  if (value !== 'over' && value !== 'source') {
    throw new Error(
      `Animated WebP blend must be "over" or "source"; received ${String(value)}.`,
    )
  }
  return value
}

/** Format-neutral sample shape accepted from the shared export schedule. */
export interface WebpScheduleSample {
  readonly sourceFrame?: number
  readonly startTicks: number
  readonly holdTicks: number
}

/** Rational presentation clock shape shared with `gifPlan.ts`. */
export interface WebpPresentationClock {
  readonly sourceTicksPerSecond: number
  readonly speedNumerator: number
  readonly speedDenominator: number
}

export interface WebpAnimationSchedule {
  readonly samples: readonly WebpScheduleSample[]
  readonly clock: WebpPresentationClock
  readonly repeat?: boolean
}

export interface WebpAnimationDurations {
  readonly durationsMs: readonly number[]
  readonly totalDurationMs: number
}

function roundPositiveRatio(numerator: bigint, denominator: bigint): bigint {
  const quotient = numerator / denominator
  const remainder = numerator % denominator
  return remainder * 2n >= denominator ? quotient + 1n : quotient
}

/**
 * Convert a rational presentation schedule to cumulative millisecond frame
 * durations. Boundaries are rounded once per sample from exact rational
 * arithmetic and consecutive boundaries are subtracted, so the sum equals
 * the rounded total output duration. Zero, non-monotone, overflow and
 * non-integer inputs are rejected instead of being clamped.
 */
export function webpScheduleDurations(
  schedule: Pick<WebpAnimationSchedule, 'samples' | 'clock'>,
): WebpAnimationDurations {
  if (!Array.isArray(schedule.samples) || schedule.samples.length === 0) {
    throw new Error('Animated WebP timing requires at least one scheduled sample.')
  }
  const {
    sourceTicksPerSecond,
    speedNumerator,
    speedDenominator,
  } = schedule.clock
  if (
    !Number.isSafeInteger(sourceTicksPerSecond) ||
    sourceTicksPerSecond <= 0 ||
    !Number.isSafeInteger(speedNumerator) ||
    speedNumerator <= 0 ||
    !Number.isSafeInteger(speedDenominator) ||
    speedDenominator <= 0
  ) {
    throw new RangeError(
      'Animated WebP presentation clock must have positive integer sourceTicksPerSecond, speedNumerator and speedDenominator.',
    )
  }
  const denominatorBase =
    BigInt(sourceTicksPerSecond) * BigInt(speedNumerator)
  const tickScale = BigInt(speedDenominator) * 1000n
  const maxFrameDuration = BigInt(MAX_WEBP_FRAME_DURATION_MS)
  const maxSafeTotal = BigInt(Number.MAX_SAFE_INTEGER)
  let cursor = 0
  let previousBoundary = 0n
  const durationsMs: number[] = []
  for (let index = 0; index < schedule.samples.length; index += 1) {
    const sample = schedule.samples[index]
    const label = sample.sourceFrame === undefined
      ? `index ${index}`
      : `source frame ${sample.sourceFrame}`
    if (
      !Number.isSafeInteger(sample.startTicks) ||
      sample.startTicks !== cursor ||
      !Number.isSafeInteger(sample.holdTicks) ||
      sample.holdTicks < 1
    ) {
      throw new RangeError(
        `Animated WebP sample at ${label} is not monotone with a positive hold in presentation ticks.`,
      )
    }
    cursor += sample.holdTicks
    const boundary = roundPositiveRatio(
      BigInt(cursor) * tickScale,
      denominatorBase,
    )
    const delay = boundary - previousBoundary
    if (delay <= 0n) {
      throw new RangeError(
        `Animated WebP frame duration is unrepresentable for ${label}: no millisecond elapses at this speed and sampling rate.`,
      )
    }
    if (delay > maxFrameDuration) {
      throw new RangeError(
        `Animated WebP frame duration ${delay.toString()} ms for ${label} exceeds the ${MAX_WEBP_FRAME_DURATION_MS} ms 24-bit ANMF limit; use a faster speed or smaller frame step.`,
      )
    }
    durationsMs.push(Number(delay))
    previousBoundary = boundary
  }
  if (previousBoundary > maxSafeTotal) {
    throw new RangeError(
      'Animated WebP total duration is too large to represent safely.',
    )
  }
  return {
    durationsMs,
    totalDurationMs: Number(previousBoundary),
  }
}

// ---------------------------------------------------------------------------
// Pure static WebP parser and RIFF animation muxer
// ---------------------------------------------------------------------------

export type WebpImageChunkFourCC = 'ALPH' | 'VP8 ' | 'VP8L'

export interface WebpImageChunk {
  readonly fourcc: WebpImageChunkFourCC
  readonly payload: Uint8Array
}

export interface ParsedStaticWebp {
  readonly width: number
  readonly height: number
  readonly hasAlpha: boolean
  readonly format: 'VP8' | 'VP8L'
  /** Image-bearing chunks in container order (ALPH + VP8/VP8L). */
  readonly imageChunks: readonly WebpImageChunk[]
}

const RIFF_HEADER_SIZE = 12
const CHUNK_HEADER_SIZE = 8
const VP8X_PAYLOAD_SIZE = 10
const ANIM_PAYLOAD_SIZE = 6
const ANMF_PREFIX_SIZE = 16
const CONTAINER_OVERHEAD_BYTES =
  RIFF_HEADER_SIZE +
  CHUNK_HEADER_SIZE +
  VP8X_PAYLOAD_SIZE +
  CHUNK_HEADER_SIZE +
  ANIM_PAYLOAD_SIZE

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  )
}

function writeFourCC(target: Uint8Array, offset: number, fourcc: string): void {
  target[offset] = fourcc.charCodeAt(0)
  target[offset + 1] = fourcc.charCodeAt(1)
  target[offset + 2] = fourcc.charCodeAt(2)
  target[offset + 3] = fourcc.charCodeAt(3)
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8)
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  )
}

function readUint24LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16)
}

function writeUint16LE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = value & 0xff
  target[offset + 1] = (value >>> 8) & 0xff
}

function writeUint24LE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = value & 0xff
  target[offset + 1] = (value >>> 8) & 0xff
  target[offset + 2] = (value >>> 16) & 0xff
}

function writeUint32LE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = value & 0xff
  target[offset + 1] = (value >>> 8) & 0xff
  target[offset + 2] = (value >>> 16) & 0xff
  target[offset + 3] = (value >>> 24) & 0xff
}

function parseVp8Header(payload: Uint8Array): {
  width: number
  height: number
} {
  if (payload.length < 10) {
    throw new Error('Static WebP: truncated VP8 bitstream header.')
  }
  const frameTag =
    payload[0] | (payload[1] << 8) | (payload[2] << 16)
  if ((frameTag & 1) !== 0) {
    throw new Error('Static WebP: VP8 bitstream is not a key frame.')
  }
  if (payload[3] !== 0x9d || payload[4] !== 0x01 || payload[5] !== 0x2a) {
    throw new Error('Static WebP: VP8 start code is missing.')
  }
  const width = readUint16LE(payload, 6) & 0x3fff
  const height = readUint16LE(payload, 8) & 0x3fff
  if (width < 1 || height < 1) {
    throw new Error('Static WebP: VP8 bitstream has invalid dimensions.')
  }
  return { width, height }
}

function parseVp8lHeader(payload: Uint8Array): {
  width: number
  height: number
  hasAlpha: boolean
} {
  if (payload.length < 5) {
    throw new Error('Static WebP: truncated VP8L bitstream header.')
  }
  if (payload[0] !== 0x2f) {
    throw new Error('Static WebP: VP8L signature byte is invalid.')
  }
  const bits = readUint32LE(payload, 1)
  const version = bits >>> 29
  if (version !== 0) {
    throw new Error('Static WebP: unsupported VP8L version.')
  }
  const width = (bits & 0x3fff) + 1
  const height = ((bits >>> 14) & 0x3fff) + 1
  const hasAlpha = ((bits >>> 28) & 1) === 1
  return { width, height, hasAlpha }
}

/**
 * Parse one static WebP file, validate its RIFF structure and bitstream
 * headers, and extract the image chunks needed inside an ANMF frame. Animated
 * files are rejected; metadata and VP8X wrappers are stripped. The input
 * bytes are never modified.
 */
export function parseStaticWebp(bytes: Uint8Array): ParsedStaticWebp {
  if (!(bytes instanceof Uint8Array)) {
    throw new Error('Static WebP: frame data must be a Uint8Array.')
  }
  if (bytes.length < RIFF_HEADER_SIZE + CHUNK_HEADER_SIZE + 1) {
    throw new Error('Static WebP: file is too short to be a RIFF/WEBP image.')
  }
  if (readFourCC(bytes, 0) !== 'RIFF') {
    throw new Error('Static WebP: missing RIFF header.')
  }
  const riffSize = readUint32LE(bytes, 4)
  if (riffSize + 8 !== bytes.length) {
    throw new Error(
      `Static WebP: RIFF size ${riffSize} does not match ${bytes.length - 8} payload bytes.`,
    )
  }
  if (readFourCC(bytes, 8) !== 'WEBP') {
    throw new Error('Static WebP: RIFF form type is not WEBP.')
  }

  const end = 8 + riffSize
  let offset = RIFF_HEADER_SIZE
  let sawVp8x = false
  let vp8xFlags = 0
  let vp8xWidth = 0
  let vp8xHeight = 0
  let alphaChunk: Uint8Array | null = null
  let imageChunk: { fourcc: 'VP8 ' | 'VP8L'; payload: Uint8Array } | null = null
  let imageWidth = 0
  let imageHeight = 0
  let imageHasAlpha = false
  const imageChunks: WebpImageChunk[] = []

  while (offset < end) {
    if (end - offset < CHUNK_HEADER_SIZE) {
      throw new Error('Static WebP: truncated chunk header.')
    }
    const fourcc = readFourCC(bytes, offset)
    const size = readUint32LE(bytes, offset + 4)
    const dataStart = offset + CHUNK_HEADER_SIZE
    if (size > end - dataStart) {
      throw new Error(`Static WebP: chunk "${fourcc}" is truncated.`)
    }
    const paddedSize = size + (size & 1)
    if (paddedSize > end - dataStart) {
      throw new Error(`Static WebP: chunk "${fourcc}" padding is truncated.`)
    }
    if ((size & 1) === 1 && bytes[dataStart + size] !== 0) {
      throw new Error(
        `Static WebP: chunk "${fourcc}" has a non-zero padding byte.`,
      )
    }
    const payload = bytes.subarray(dataStart, dataStart + size)

    if (fourcc === 'ANIM' || fourcc === 'ANMF' || fourcc === 'FRGM') {
      throw new Error(
        `Static WebP: expected a single static image, found animation chunk "${fourcc}".`,
      )
    }
    if (fourcc === 'VP8X') {
      if (offset !== RIFF_HEADER_SIZE) {
        throw new Error('Static WebP: VP8X must be the first chunk.')
      }
      if (sawVp8x) {
        throw new Error('Static WebP: duplicate VP8X chunk.')
      }
      if (payload.length !== VP8X_PAYLOAD_SIZE) {
        throw new Error('Static WebP: VP8X chunk must be 10 bytes.')
      }
      sawVp8x = true
      vp8xFlags = payload[0]
      if ((vp8xFlags & ~0x3e) !== 0) {
        throw new Error('Static WebP: VP8X flags contain reserved bits.')
      }
      if ((vp8xFlags & 0x02) !== 0) {
        throw new Error(
          'Static WebP: VP8X animation flag is set; expected a static image.',
        )
      }
      if ((payload[1] | payload[2] | payload[3]) !== 0) {
        throw new Error('Static WebP: VP8X reserved bytes must be zero.')
      }
      vp8xWidth = readUint24LE(payload, 4) + 1
      vp8xHeight = readUint24LE(payload, 7) + 1
    } else if (fourcc === 'ALPH') {
      if (alphaChunk !== null) {
        throw new Error('Static WebP: duplicate ALPH chunk.')
      }
      if (payload.length < 1) {
        throw new Error('Static WebP: ALPH chunk is empty.')
      }
      alphaChunk = payload
      imageChunks.push({ fourcc: 'ALPH', payload })
    } else if (fourcc === 'VP8 ' || fourcc === 'VP8L') {
      if (imageChunk !== null) {
        throw new Error('Static WebP: multiple image bitstreams are present.')
      }
      if (fourcc === 'VP8 ') {
        const header = parseVp8Header(payload)
        imageWidth = header.width
        imageHeight = header.height
        imageHasAlpha = false
      } else {
        const header = parseVp8lHeader(payload)
        imageWidth = header.width
        imageHeight = header.height
        imageHasAlpha = header.hasAlpha
      }
      imageChunk = { fourcc, payload }
      imageChunks.push({ fourcc, payload })
    } else if (
      fourcc === 'ICCP' ||
      fourcc === 'EXIF' ||
      fourcc === 'XMP '
    ) {
      // Metadata is intentionally stripped from animation frames.
    }
    offset += CHUNK_HEADER_SIZE + paddedSize
  }

  if (offset !== end) {
    throw new Error('Static WebP: chunk layout extends past the RIFF payload.')
  }
  if (imageChunk === null) {
    throw new Error('Static WebP: no VP8 or VP8L image bitstream was found.')
  }
  if (alphaChunk !== null && imageChunk.fourcc === 'VP8L') {
    throw new Error('Static WebP: ALPH chunk cannot accompany a VP8L bitstream.')
  }

  let width = imageWidth
  let height = imageHeight
  let hasAlpha = imageHasAlpha
  if (sawVp8x) {
    if (vp8xWidth !== imageWidth || vp8xHeight !== imageHeight) {
      throw new Error(
        `Static WebP: VP8X canvas ${vp8xWidth} x ${vp8xHeight} does not match bitstream ${imageWidth} x ${imageHeight}.`,
      )
    }
    const alphaFlag = (vp8xFlags & 0x10) !== 0
    if (imageChunk.fourcc === 'VP8 ') {
      const alphaPresent = alphaChunk !== null
      if (alphaFlag !== alphaPresent) {
        throw new Error(
          'Static WebP: VP8X alpha flag does not match the ALPH chunk.',
        )
      }
      hasAlpha = alphaPresent
    } else {
      if (alphaFlag !== imageHasAlpha) {
        throw new Error(
          'Static WebP: VP8X alpha flag does not match the VP8L alpha bit.',
        )
      }
      hasAlpha = imageHasAlpha
    }
    width = vp8xWidth
    height = vp8xHeight
  } else if (alphaChunk !== null) {
    throw new Error('Static WebP: ALPH chunk requires a VP8X chunk.')
  }

  return {
    width,
    height,
    hasAlpha,
    format: imageChunk.fourcc === 'VP8 ' ? 'VP8' : 'VP8L',
    imageChunks,
  }
}

interface StoredWebpFrame {
  readonly imageChunks: readonly WebpImageChunk[]
  readonly durationMs: number
  readonly disposal: WebpFrameDisposal
  readonly blend: WebpFrameBlend
}

export interface AnimatedWebpMuxerOptions {
  readonly width: number
  readonly height: number
  /** True = infinite loop (0), false = play once (1). Defaults true. */
  readonly repeat?: boolean
  readonly background?: WebpBackground
  /** Preserve alpha / advertise the VP8X alpha feature flag. Defaults true. */
  readonly transparent?: boolean
  readonly disposal?: WebpFrameDisposal
  readonly blend?: WebpFrameBlend
  readonly limits?: Partial<WebpAnimationLimits>
  readonly signal?: AbortSignal
}

export interface WebpFrameOptions {
  readonly disposal?: WebpFrameDisposal
  readonly blend?: WebpFrameBlend
}

function imageChunkByteLength(chunk: WebpImageChunk): number {
  return CHUNK_HEADER_SIZE + chunk.payload.length + (chunk.payload.length & 1)
}

function anmfPayloadByteLength(chunks: readonly WebpImageChunk[]): number {
  let total = ANMF_PREFIX_SIZE
  for (const chunk of chunks) {
    total += imageChunkByteLength(chunk)
  }
  return total
}

/**
 * Streaming pure RIFF/WEBP animation muxer. Frames are added as static WebP
 * bytes and stripped to their image chunks; raw pixels are never accepted or
 * retained. `finish()` writes VP8X, ANIM and every ANMF in one bounded buffer.
 */
export class AnimatedWebpMuxer {
  readonly width: number
  readonly height: number
  readonly limits: WebpAnimationLimits
  private readonly repeat: boolean
  private readonly background: WebpBackground
  private readonly transparent: boolean
  private readonly defaultDisposal: WebpFrameDisposal
  private readonly defaultBlend: WebpFrameBlend
  private readonly signal: AbortSignal | undefined
  private readonly frames: StoredWebpFrame[] = []
  private anyAlpha = false
  private durationTotalMs = 0
  private projectedBytes = CONTAINER_OVERHEAD_BYTES
  private finished = false

  constructor(options: AnimatedWebpMuxerOptions) {
    const limits = resolveWebpAnimationLimits(options.limits)
    this.limits = limits
    const { width, height } = options
    if (
      !Number.isSafeInteger(width) ||
      width < 1 ||
      width > limits.maxWidth
    ) {
      throw new RangeError(
        `Animated WebP width must be an integer from 1 to ${limits.maxWidth} px; received ${String(width)}.`,
      )
    }
    if (
      !Number.isSafeInteger(height) ||
      height < 1 ||
      height > limits.maxHeight
    ) {
      throw new RangeError(
        `Animated WebP height must be an integer from 1 to ${limits.maxHeight} px; received ${String(height)}.`,
      )
    }
    if (width * height > limits.maxPixelsPerFrame) {
      throw new RangeError(
        `A ${width} x ${height} animated WebP exceeds the ${limits.maxPixelsPerFrame}-pixel per-frame limit.`,
      )
    }
    this.width = width
    this.height = height
    const repeat = options.repeat ?? true
    if (typeof repeat !== 'boolean') {
      throw new Error(
        `Animated WebP repeat option must be a boolean; received ${String(options.repeat)}.`,
      )
    }
    this.repeat = repeat
    this.transparent = normalizeTransparent(options.transparent)
    this.background = normalizeBackground(options.background, this.transparent)
    this.defaultDisposal = validateDisposal(
      options.disposal ?? DEFAULT_WEBP_DISPOSAL,
    )
    this.defaultBlend = validateBlend(options.blend ?? DEFAULT_WEBP_BLEND)
    this.signal = options.signal
  }

  /** Frames added so far. */
  get frameCount(): number {
    return this.frames.length
  }

  /** Cumulative duration of added frames in milliseconds. */
  get totalDurationMs(): number {
    return this.durationTotalMs
  }

  /** Final container size if `finish()` were called now. */
  get byteLength(): number {
    return this.projectedBytes
  }

  /**
   * Validate and append one static WebP frame with an explicit millisecond
   * duration. Throws for malformed static bytes, wrong dimensions, duplicate
   * or oversized frames, invalid flags, output-byte overflow and abort.
   */
  addFrame(
    staticWebp: Uint8Array,
    durationMs: number,
    options: WebpFrameOptions = {},
  ): void {
    if (this.finished) {
      throw new Error('Animated WebP muxer is already finished.')
    }
    throwIfAborted(this.signal)
    if (
      !Number.isSafeInteger(durationMs) ||
      durationMs < 1 ||
      durationMs > MAX_WEBP_FRAME_DURATION_MS
    ) {
      throw new RangeError(
        `Animated WebP frame duration must be an integer from 1 to ${MAX_WEBP_FRAME_DURATION_MS} ms; received ${String(durationMs)}.`,
      )
    }
    if (this.frames.length >= this.limits.maxFrames) {
      throw new RangeError(
        `Animated WebP exceeds the ${this.limits.maxFrames}-frame limit.`,
      )
    }
    let parsed: ParsedStaticWebp
    try {
      parsed = parseStaticWebp(staticWebp)
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'invalid static WebP data'
      throw new Error(
        `Animated WebP frame ${this.frames.length + 1} is invalid: ${message}`,
      )
    }
    if (parsed.width !== this.width || parsed.height !== this.height) {
      throw new Error(
        `Animated WebP frame ${this.frames.length + 1} is ${parsed.width} x ${parsed.height}, which does not match the ${this.width} x ${this.height} canvas.`,
      )
    }
    const disposal = validateDisposal(options.disposal ?? this.defaultDisposal)
    const blend = validateBlend(options.blend ?? this.defaultBlend)
    const copiedChunks = parsed.imageChunks.map((chunk) => ({
      fourcc: chunk.fourcc,
      payload: chunk.payload.slice(),
    }))
    const frameChunkSize =
      CHUNK_HEADER_SIZE + anmfPayloadByteLength(copiedChunks)
    const nextBytes = this.projectedBytes + frameChunkSize
    if (nextBytes > this.limits.maxBytes) {
      throw new RangeError(
        `Animated WebP output would exceed the ${this.limits.maxBytes}-byte limit.`,
      )
    }
    this.frames.push({
      imageChunks: copiedChunks,
      durationMs,
      disposal,
      blend,
    })
    if (parsed.hasAlpha) {
      this.anyAlpha = true
    }
    this.durationTotalMs += durationMs
    this.projectedBytes = nextBytes
  }

  /**
   * Write the complete RIFF/WEBP animation. Requires at least two frames;
   * a one-frame animated WebP is rejected rather than falling back to a
   * static image.
   */
  finish(): Uint8Array {
    if (this.finished) {
      throw new Error('Animated WebP muxer is already finished.')
    }
    throwIfAborted(this.signal)
    if (this.frames.length === 0) {
      throw new Error('Cannot encode an animated WebP without frames.')
    }
    if (this.frames.length === 1) {
      throw new Error(
        'Animated WebP requires at least 2 frames; refusing a one-frame animated fallback. Use static WebP or GIF export for a single frame.',
      )
    }
    const totalBytes = this.projectedBytes
    if (totalBytes > this.limits.maxBytes) {
      throw new RangeError(
        `Animated WebP output would exceed the ${this.limits.maxBytes}-byte limit.`,
      )
    }
    const output = new Uint8Array(totalBytes)
    let offset = 0
    writeFourCC(output, offset, 'RIFF')
    writeUint32LE(output, offset + 4, totalBytes - 8)
    writeFourCC(output, offset + 8, 'WEBP')
    offset += RIFF_HEADER_SIZE

    // VP8X: animation flag (0x02) plus alpha flag (0x10) when transparency.
    writeFourCC(output, offset, 'VP8X')
    writeUint32LE(output, offset + 4, VP8X_PAYLOAD_SIZE)
    const payloadStart = offset + CHUNK_HEADER_SIZE
    const alphaFlag = this.transparent || this.anyAlpha
    output[payloadStart] = 0x02 | (alphaFlag ? 0x10 : 0x00)
    output[payloadStart + 1] = 0
    output[payloadStart + 2] = 0
    output[payloadStart + 3] = 0
    writeUint24LE(output, payloadStart + 4, this.width - 1)
    writeUint24LE(output, payloadStart + 7, this.height - 1)
    offset += CHUNK_HEADER_SIZE + VP8X_PAYLOAD_SIZE

    // ANIM: background color in BGRA little-endian bytes, loop 0 / 1.
    writeFourCC(output, offset, 'ANIM')
    writeUint32LE(output, offset + 4, ANIM_PAYLOAD_SIZE)
    const animStart = offset + CHUNK_HEADER_SIZE
    output[animStart] = this.background[2]
    output[animStart + 1] = this.background[1]
    output[animStart + 2] = this.background[0]
    output[animStart + 3] = this.background[3]
    writeUint16LE(output, animStart + 4, this.repeat ? 0 : 1)
    offset += CHUNK_HEADER_SIZE + ANIM_PAYLOAD_SIZE

    for (const frame of this.frames) {
      const anmfPayload = anmfPayloadByteLength(frame.imageChunks)
      writeFourCC(output, offset, 'ANMF')
      writeUint32LE(output, offset + 4, anmfPayload)
      const frameStart = offset + CHUNK_HEADER_SIZE
      // Frame X / Frame Y are 0 (stored divided by two).
      writeUint24LE(output, frameStart, 0)
      writeUint24LE(output, frameStart + 3, 0)
      writeUint24LE(output, frameStart + 6, this.width - 1)
      writeUint24LE(output, frameStart + 9, this.height - 1)
      writeUint24LE(output, frameStart + 12, frame.durationMs)
      const disposalBit = frame.disposal === 'background' ? 0x01 : 0x00
      const blendBit = frame.blend === 'source' ? 0x02 : 0x00
      output[frameStart + 15] = disposalBit | blendBit
      let frameOffset = frameStart + ANMF_PREFIX_SIZE
      for (const chunk of frame.imageChunks) {
        writeFourCC(output, frameOffset, chunk.fourcc)
        writeUint32LE(output, frameOffset + 4, chunk.payload.length)
        output.set(chunk.payload, frameOffset + CHUNK_HEADER_SIZE)
        frameOffset += CHUNK_HEADER_SIZE + chunk.payload.length
        if ((chunk.payload.length & 1) === 1) {
          output[frameOffset] = 0
          frameOffset += 1
        }
      }
      offset = frameStart + anmfPayload
    }
    if (offset !== totalBytes) {
      throw new Error(
        `Animated WebP muxer internal error: wrote ${offset} of ${totalBytes} bytes.`,
      )
    }
    this.finished = true
    this.frames.length = 0
    return output
  }
}

export interface WebpMuxFrame {
  /** Complete static WebP file bytes for this frame. */
  readonly webp: Uint8Array
  readonly durationMs: number
  readonly disposal?: WebpFrameDisposal
  readonly blend?: WebpFrameBlend
}

export interface WebpMuxOptions {
  readonly width: number
  readonly height: number
  readonly frames: readonly WebpMuxFrame[]
  readonly repeat?: boolean
  readonly background?: WebpBackground
  readonly transparent?: boolean
  readonly disposal?: WebpFrameDisposal
  readonly blend?: WebpFrameBlend
  readonly limits?: Partial<WebpAnimationLimits>
  readonly signal?: AbortSignal
}

/**
 * Pure helper for muxing already-encoded static WebP frames into an animated
 * WebP file. The streaming pipeline uses `AnimatedWebpMuxer` directly.
 */
export function muxAnimatedWebp(options: WebpMuxOptions): Uint8Array {
  const muxer = new AnimatedWebpMuxer({
    width: options.width,
    height: options.height,
    repeat: options.repeat,
    background: options.background,
    transparent: options.transparent,
    disposal: options.disposal,
    blend: options.blend,
    limits: options.limits,
    signal: options.signal,
  })
  for (const frame of options.frames) {
    muxer.addFrame(frame.webp, frame.durationMs, {
      disposal: frame.disposal,
      blend: frame.blend,
    })
  }
  return muxer.finish()
}

// ---------------------------------------------------------------------------
// Runtime canvas static-frame encoder and capability probes
// ---------------------------------------------------------------------------

export interface WebpStaticFrameInput {
  readonly rgba: Uint8Array
  readonly width: number
  readonly height: number
  /** Quality from 0 to 100. */
  readonly quality: number
  /** Whether transparent pixels must be preserved. */
  readonly transparent: boolean
  readonly signal?: AbortSignal
}

/** Injectable static-frame WebP encoder boundary. */
export interface WebpStaticFrameEncoder {
  readonly id: string
  /** False when the encoder cannot preserve alpha; omitted means unknown. */
  readonly alphaSupported?: boolean
  encode(input: WebpStaticFrameInput): Promise<Uint8Array> | Uint8Array
}

export interface WebpCanvasImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
}

export interface WebpCanvas2DContext {
  putImageData(imageData: WebpCanvasImageData, dx: number, dy: number): void
}

export interface WebpCanvas {
  width: number
  height: number
  getContext(contextId: '2d'): WebpCanvas2DContext | null
  toBlob?(
    callback: (blob: Blob | null) => void,
    type?: string,
    quality?: number,
  ): void
  convertToBlob?(options?: {
    type?: string
    quality?: number
  }): Promise<Blob>
}

/** Injectable canvas runtime used by capability probes and the encoder. */
export interface WebpCanvasHost {
  createCanvas(width: number, height: number): WebpCanvas | null
  createImageData(
    data: Uint8ClampedArray,
    width: number,
    height: number,
  ): WebpCanvasImageData
}

interface WebpCanvasGlobals {
  OffscreenCanvas?: new (width: number, height: number) => unknown
  ImageData?: new (
    data: Uint8ClampedArray,
    width: number,
    height: number,
  ) => unknown
  document?: {
    createElement(tagName: string): unknown
  }
}

function detectCanvasHost(): WebpCanvasHost | null {
  const globals = globalThis as unknown as WebpCanvasGlobals
  const createImageData = (
    data: Uint8ClampedArray,
    width: number,
    height: number,
  ): WebpCanvasImageData => {
    const ImageDataCtor = globals.ImageData
    if (typeof ImageDataCtor === 'function') {
      return new ImageDataCtor(
        data,
        width,
        height,
      ) as unknown as WebpCanvasImageData
    }
    return { data, width, height }
  }
  const OffscreenCanvasCtor = globals.OffscreenCanvas
  if (typeof OffscreenCanvasCtor === 'function') {
    return {
      createCanvas(width, height) {
        try {
          return new OffscreenCanvasCtor(
            width,
            height,
          ) as unknown as WebpCanvas
        } catch {
          return null
        }
      },
      createImageData,
    }
  }
  const documentLike = globals.document
  if (documentLike && typeof documentLike.createElement === 'function') {
    return {
      createCanvas(width, height) {
        try {
          const canvas = documentLike.createElement('canvas') as WebpCanvas | null
          if (!canvas) {
            return null
          }
          canvas.width = width
          canvas.height = height
          return canvas
        } catch {
          return null
        }
      },
      createImageData,
    }
  }
  return null
}

function canvasRequestBlob(
  canvas: WebpCanvas,
  type: string,
  quality: number,
): Promise<Blob | null> {
  if (typeof canvas.convertToBlob === 'function') {
    try {
      return canvas.convertToBlob({ type, quality }).then((blob) => blob ?? null)
    } catch (error) {
      return Promise.reject(error)
    }
  }
  if (typeof canvas.toBlob === 'function') {
    return new Promise((resolve, reject) => {
      try {
        canvas.toBlob!((blob) => resolve(blob ?? null), type, quality)
      } catch (error) {
        reject(error)
      }
    })
  }
  return Promise.reject(
    new Error(
      'Canvas static frame encoding is unavailable: toBlob/convertToBlob is missing.',
    ),
  )
}

function validateCanvasInput(
  input: WebpStaticFrameInput,
): number {
  if (
    !Number.isSafeInteger(input.width) ||
    input.width < 1 ||
    !Number.isSafeInteger(input.height) ||
    input.height < 1
  ) {
    throw new RangeError(
      `WebP canvas frame dimensions must be positive integers; received ${input.width} x ${input.height}.`,
    )
  }
  if (input.rgba.length !== input.width * input.height * 4) {
    throw new RangeError(
      `WebP RGBA buffer length ${input.rgba.length} does not match ${input.width} x ${input.height}.`,
    )
  }
  return normalizeQuality(input.quality)
}

async function encodeCanvasFrame(
  host: WebpCanvasHost,
  canvas: WebpCanvas,
  input: WebpStaticFrameInput,
): Promise<Uint8Array> {
  throwIfAborted(input.signal)
  const quality = validateCanvasInput(input)
  if (canvas.width !== input.width) {
    canvas.width = input.width
  }
  if (canvas.height !== input.height) {
    canvas.height = input.height
  }
  const context = canvas.getContext('2d')
  if (!context || typeof context.putImageData !== 'function') {
    throw new Error(
      'Canvas 2D putImageData is unavailable on this target; cannot encode WebP frames.',
    )
  }
  const clamped =
    input.rgba instanceof Uint8ClampedArray
      ? input.rgba
      : new Uint8ClampedArray(
          input.rgba.buffer,
          input.rgba.byteOffset,
          input.rgba.byteLength,
        )
  context.putImageData(
    host.createImageData(clamped, input.width, input.height),
    0,
    0,
  )
  throwIfAborted(input.signal)
  const blob = await canvasRequestBlob(
    canvas,
    WEBP_ANIMATION_MIME_TYPE,
    quality / 100,
  )
  throwIfAborted(input.signal)
  if (blob === null) {
    throw new Error(
      'Canvas returned no WebP data; this target cannot encode image/webp.',
    )
  }
  const blobType = typeof blob.type === 'string' ? blob.type.toLowerCase() : ''
  if (blobType.length > 0 && blobType !== WEBP_ANIMATION_MIME_TYPE) {
    throw new Error(
      `Canvas encoder returned "${blob.type}" instead of "${WEBP_ANIMATION_MIME_TYPE}"; WebP encoding is unsupported on this target.`,
    )
  }
  const bytes = new Uint8Array(await blob.arrayBuffer())
  if (bytes.length === 0) {
    throw new Error('Canvas WebP encoder returned an empty file.')
  }
  return bytes
}

/**
 * Create an injectable static-frame encoder backed by the runtime canvas
 * WebP capability (`toBlob('image/webp', quality)` or
 * `OffscreenCanvas.convertToBlob`). Capability probing is separate so callers
 * can report missing support before capture.
 */
export function createCanvasWebpStaticEncoder(
  host: WebpCanvasHost,
  options: { readonly alphaSupported?: boolean } = {},
): WebpStaticFrameEncoder {
  let canvas: WebpCanvas | null = null
  return {
    id: 'canvas-webp',
    ...(options.alphaSupported === undefined
      ? {}
      : { alphaSupported: options.alphaSupported }),
    async encode(input: WebpStaticFrameInput): Promise<Uint8Array> {
      if (canvas === null) {
        canvas = host.createCanvas(input.width, input.height)
        if (canvas === null) {
          throw new Error(
            'Canvas static WebP encoder is unavailable: the runtime could not create a canvas.',
          )
        }
      }
      return encodeCanvasFrame(host, canvas, input)
    },
  }
}

export type WebpAnimationCapabilityReason =
  | 'no-canvas-runtime'
  | 'missing-encoder'
  | 'webp-encode-unavailable'
  | 'alpha-unsupported'

export type WebpAnimationCapabilityStatus =
  | 'supported'
  | 'opaque-only'
  | 'unavailable'

export interface WebpAnimationCapability {
  readonly mimeType: typeof WEBP_ANIMATION_MIME_TYPE
  readonly extension: typeof WEBP_ANIMATION_EXTENSION
  /** Base animated WebP output is possible (opaque at minimum). */
  readonly supported: boolean
  /** Encoded frames preserve alpha. */
  readonly alphaSupported: boolean
  readonly status: WebpAnimationCapabilityStatus
  readonly reason: WebpAnimationCapabilityReason | null
  /** Actionable message explaining support or the required fallback. */
  readonly message: string
  readonly encoder: WebpStaticFrameEncoder | null
}

const WEBP_UNAVAILABLE_MESSAGES: Record<
  Exclude<WebpAnimationCapabilityReason, 'alpha-unsupported'>,
  string
> = {
  'no-canvas-runtime':
    'Animated WebP is unavailable on this target: no canvas runtime (OffscreenCanvas or HTMLCanvasElement) is available. Use GIF export or open this project in a browser/WebView with WebP canvas encoding.',
  'missing-encoder':
    'Animated WebP is unavailable on this target: the canvas runtime cannot encode static WebP frames (toBlob/convertToBlob is missing). Use GIF export or a browser/WebView with WebP canvas encoding.',
  'webp-encode-unavailable':
    'Animated WebP is unavailable on this target: canvas WebP encoding (image/webp) failed or is unsupported. Use GIF export or a browser/WebView with WebP canvas encoding.',
}

const WEBP_ALPHA_UNAVAILABLE_MESSAGE =
  'Animated WebP transparency is unavailable on this target: the canvas WebP encoder did not preserve alpha. Disable transparency for opaque animated WebP, use GIF export, or use a target with WebP alpha encoding.'

function unavailableCapability(
  reason: Exclude<WebpAnimationCapabilityReason, 'alpha-unsupported'>,
): WebpAnimationCapability {
  return {
    mimeType: WEBP_ANIMATION_MIME_TYPE,
    extension: WEBP_ANIMATION_EXTENSION,
    supported: false,
    alphaSupported: false,
    status: 'unavailable',
    reason,
    message: WEBP_UNAVAILABLE_MESSAGES[reason],
    encoder: null,
  }
}

/**
 * Probe the runtime canvas for static WebP encoding and alpha preservation.
 * Injection lets hosts and tests simulate missing canvas, missing encoder,
 * non-WebP output and alpha-dropping encoders without claiming support.
 */
export async function probeWebpAnimationCapability(
  host?: WebpCanvasHost | null,
): Promise<WebpAnimationCapability> {
  const resolvedHost = host === undefined ? detectCanvasHost() : host
  if (resolvedHost === null) {
    return unavailableCapability('no-canvas-runtime')
  }
  let canvas: WebpCanvas | null
  try {
    canvas = resolvedHost.createCanvas(2, 2)
  } catch {
    canvas = null
  }
  if (canvas === null) {
    return unavailableCapability('no-canvas-runtime')
  }
  if (
    typeof canvas.toBlob !== 'function' &&
    typeof canvas.convertToBlob !== 'function'
  ) {
    return unavailableCapability('missing-encoder')
  }
  let context: WebpCanvas2DContext | null
  try {
    context = canvas.getContext('2d')
  } catch {
    context = null
  }
  if (
    context === null ||
    typeof context.putImageData !== 'function'
  ) {
    return unavailableCapability('missing-encoder')
  }
  // One semi-transparent green pixel and one transparent blue pixel verify
  // alpha retention as well as basic image/webp support.
  const probeRgba = new Uint8Array([
    255, 0, 0, 255,
    0, 255, 0, 128,
    0, 0, 255, 64,
    255, 255, 255, 0,
  ])
  let bytes: Uint8Array
  try {
    bytes = await encodeCanvasFrame(resolvedHost, canvas, {
      rgba: probeRgba,
      width: 2,
      height: 2,
      quality: DEFAULT_WEBP_QUALITY,
      transparent: true,
    })
  } catch {
    return unavailableCapability('webp-encode-unavailable')
  }
  let parsed: ParsedStaticWebp
  try {
    parsed = parseStaticWebp(bytes)
  } catch {
    return unavailableCapability('webp-encode-unavailable')
  }
  if (parsed.width !== 2 || parsed.height !== 2) {
    return unavailableCapability('webp-encode-unavailable')
  }
  const alphaSupported = parsed.hasAlpha
  return {
    mimeType: WEBP_ANIMATION_MIME_TYPE,
    extension: WEBP_ANIMATION_EXTENSION,
    supported: true,
    alphaSupported,
    status: alphaSupported ? 'supported' : 'opaque-only',
    reason: alphaSupported ? null : 'alpha-unsupported',
    message: alphaSupported
      ? 'Animated WebP encoding is available on this target.'
      : WEBP_ALPHA_UNAVAILABLE_MESSAGE,
    encoder: createCanvasWebpStaticEncoder(resolvedHost, {
      alphaSupported,
    }),
  }
}

export interface WebpAnimationRequirement {
  /** Transparency is required by default; opaque jobs may accept no alpha. */
  readonly transparent?: boolean
}

/**
 * Throw an actionable error when a probed capability cannot satisfy the job
 * before any capture begins; return the usable encoder otherwise.
 */
export function requireWebpAnimationSupport(
  capability: WebpAnimationCapability,
  requirement: WebpAnimationRequirement = {},
): WebpStaticFrameEncoder {
  const transparent = normalizeTransparent(requirement.transparent)
  if (!capability.supported || capability.encoder === null) {
    throw new Error(
      capability.message.length > 0
        ? capability.message
        : WEBP_UNAVAILABLE_MESSAGES['webp-encode-unavailable'],
    )
  }
  if (transparent && !capability.alphaSupported) {
    throw new Error(
      capability.message.length > 0
        ? capability.message
        : WEBP_ALPHA_UNAVAILABLE_MESSAGE,
    )
  }
  return capability.encoder
}

// ---------------------------------------------------------------------------
// Bounded capture -> static encode -> mux pipeline
// ---------------------------------------------------------------------------

export type WebpFrameCapture = (
  sampleIndex: number,
  sample: WebpScheduleSample,
) => Uint8Array | Promise<Uint8Array>

export interface WebpAnimationProgress {
  readonly completedFrames: number
  readonly totalFrames: number
  readonly encodedBytes: number
}

export interface EncodeWebpAnimationOptions {
  readonly width: number
  readonly height: number
  readonly schedule: WebpAnimationSchedule
  /** On-demand top-left RGBA capture for one scheduled sample. */
  readonly captureFrame: WebpFrameCapture
  /** Injected static-frame encoder when no probed capability is supplied. */
  readonly encoder?: WebpStaticFrameEncoder | null
  /** Probed runtime capability; checked before capture. */
  readonly capability?: WebpAnimationCapability
  /** Static frame quality from 0 to 100. Defaults to 80. */
  readonly quality?: number
  /** Preserve alpha and advertise the VP8X alpha flag. Defaults true. */
  readonly transparent?: boolean
  readonly background?: WebpBackground
  readonly repeat?: boolean
  readonly disposal?: WebpFrameDisposal
  readonly blend?: WebpFrameBlend
  readonly signal?: AbortSignal
  readonly onProgress?: (progress: WebpAnimationProgress) => void
  readonly limits?: Partial<WebpAnimationLimits>
}

function compositeRgbaOverOpaqueBackground(
  rgba: Uint8Array,
  background: WebpBackground,
): Uint8Array {
  const output = new Uint8Array(rgba.length)
  const [red, green, blue] = background
  for (let offset = 0; offset < rgba.length; offset += 4) {
    const alpha = rgba[offset + 3]
    if (alpha === 255) {
      output[offset] = rgba[offset]
      output[offset + 1] = rgba[offset + 1]
      output[offset + 2] = rgba[offset + 2]
    } else {
      const inverse = 255 - alpha
      output[offset] = Math.round(
        (rgba[offset] * alpha + red * inverse) / 255,
      )
      output[offset + 1] = Math.round(
        (rgba[offset + 1] * alpha + green * inverse) / 255,
      )
      output[offset + 2] = Math.round(
        (rgba[offset + 2] * alpha + blue * inverse) / 255,
      )
    }
    output[offset + 3] = 255
  }
  return output
}

/**
 * Stream one animated WebP job: validate capability, timing, bounds and
 * encoder availability before capture; capture, encode and mux one frame at
 * a time without retaining raw RGBA; report progress; honor cancellation;
 * reject malformed frames and one-frame fallbacks.
 */
export async function encodeWebpAnimation(
  options: EncodeWebpAnimationOptions,
): Promise<Uint8Array> {
  throwIfAborted(options.signal)
  const transparent = normalizeTransparent(options.transparent)
  const quality = normalizeQuality(options.quality)
  const repeatOption = options.repeat ?? options.schedule.repeat ?? true
  if (typeof repeatOption !== 'boolean') {
    throw new Error(
      `Animated WebP repeat option must be a boolean; received ${String(repeatOption)}.`,
    )
  }
  const limits = resolveWebpAnimationLimits(options.limits)

  const muxer = new AnimatedWebpMuxer({
    width: options.width,
    height: options.height,
    repeat: repeatOption,
    background: options.background,
    transparent,
    disposal: options.disposal,
    blend: options.blend,
    limits,
    signal: options.signal,
  })
  const background = normalizeBackground(options.background, transparent)

  const totalFrames = options.schedule.samples.length
  if (totalFrames === 0) {
    throw new Error('Cannot encode an animated WebP without frames.')
  }
  if (totalFrames === 1) {
    throw new Error(
      'Animated WebP requires at least 2 frames; refusing a one-frame animated fallback. Use static WebP or GIF export for a single frame.',
    )
  }
  if (totalFrames > limits.maxFrames) {
    throw new RangeError(
      `Animated WebP job has ${totalFrames} frames, exceeding the ${limits.maxFrames}-frame limit.`,
    )
  }
  const pixelsPerFrame = options.width * options.height
  const estimatedWork = pixelsPerFrame * totalFrames
  if (estimatedWork > limits.maxEstimatedWork) {
    throw new RangeError(
      `Animated WebP job estimated work ${estimatedWork} pixel-frames exceeds the ${limits.maxEstimatedWork} pixel-frame limit.`,
    )
  }

  const capabilityEncoder =
    options.capability === undefined
      ? null
      : requireWebpAnimationSupport(options.capability, { transparent })
  const encoder = options.encoder ?? capabilityEncoder
  if (encoder === null || encoder === undefined) {
    throw new Error(
      'Animated WebP is unavailable: no static WebP frame encoder was provided. Probe the target canvas capability first, or use GIF export.',
    )
  }
  if (transparent && encoder.alphaSupported === false) {
    throw new Error(WEBP_ALPHA_UNAVAILABLE_MESSAGE)
  }

  const { durationsMs } = webpScheduleDurations(options.schedule)
  throwIfAborted(options.signal)

  for (let index = 0; index < totalFrames; index += 1) {
    throwIfAborted(options.signal)
    const sample = options.schedule.samples[index]
    const captured = await options.captureFrame(index, sample)
    throwIfAborted(options.signal)
    if (!(captured instanceof Uint8Array)) {
      throw new Error(
        `Animated WebP capture for frame ${index + 1} did not return a Uint8Array RGBA buffer.`,
      )
    }
    const expectedLength = pixelsPerFrame * 4
    if (captured.length !== expectedLength) {
      throw new RangeError(
        `Animated WebP frame ${index + 1} RGBA buffer length ${captured.length} does not match ${options.width} x ${options.height}.`,
      )
    }
    const encodeRgba = transparent
      ? captured
      : compositeRgbaOverOpaqueBackground(captured, background)
    throwIfAborted(options.signal)
    const staticBytes = await encoder.encode({
      rgba: encodeRgba,
      width: options.width,
      height: options.height,
      quality,
      transparent,
      signal: options.signal,
    })
    throwIfAborted(options.signal)
    if (!(staticBytes instanceof Uint8Array)) {
      throw new Error(
        `Animated WebP static frame encoder returned no bytes for frame ${index + 1}.`,
      )
    }
    muxer.addFrame(staticBytes, durationsMs[index], {
      disposal: options.disposal,
      blend: options.blend,
    })
    options.onProgress?.({
      completedFrames: index + 1,
      totalFrames,
      encodedBytes: muxer.byteLength,
    })
    await nextTask()
  }
  throwIfAborted(options.signal)
  return muxer.finish()
}
