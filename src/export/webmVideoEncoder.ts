/**
 * Playable WebM video export: runtime capability probe, WebCodecs encoder
 * adapter and a pure TypeScript WebM/Matroska muxer.
 *
 * Codec and container choice
 * --------------------------
 * - Container: WebM (Matroska subset, DocType `webm`), MIME `video/webm`,
 *   extension `.webm`. The muxer below is written in this project with no
 *   third-party dependency and emits a completed file, never a raw encoded
 *   chunk stream.
 * - Codec: VP8 (`V_VP8`, WebCodecs string `vp8`) is preferred, with VP9
 *   (`V_VP9`, `vp09.00.10.08`) as the runtime fallback. Both are royalty-free
 *   (RFC 6386 for VP8 and the open VP9 bitstream specification) and both are
 *   supported by the WebM container and the browser/OS WebCodecs
 *   `VideoEncoder`. Production uses the host's WebCodecs implementation; it
 *   never spawns ffmpeg or another external binary and adds no package.
 *   Licensing/packaging notes are recorded in
 *   `evidence/lowpoly-modler-fl8.23/codec-output.md`.
 * - Runtime capability is probed before any renderer or encoder allocation
 *   with `probeWebmVideoSupport()`. When no VP8/VP9 encoder is available the
 *   probe returns a clear reason and an animated-GIF fallback message.
 *
 * Timing and playback contract
 * ----------------------------
 * - Frame timestamps come from the shared rational sample schedule
 *   (`GifSampleSchedule`: `samples[].startSeconds`, `clock.durationSeconds`,
 *   `effectiveFps`), accumulated and quantized to whole milliseconds. The
 *   muxer's `TimestampScale` is 1,000,000 ns, so SimpleBlock timecodes are
 *   exactly those cumulative milliseconds. Source frame indices are never
 *   used to invent timestamps.
 * - Output is a single non-looping pass in presentation order; WebM carries
 *   no infinite-loop metadata. The shared schedule is consumed once.
 * - Every RGBA frame is alpha-composited onto an explicit opaque background
 *   before it reaches `VideoFrame`, so no alpha channel is silently dropped.
 * - At most 1–2 frames are outstanding in the encoder queue (default 2).
 *   Capacity is recovered with `flush()`, and one final `flush()` completes
 *   all output before muxing. VideoFrames are closed in `finally`, the
 *   encoder is closed exactly once on success, error or cancellation, and
 *   extracted chunk references are dropped/zeroed on failure.
 */

// ---------------------------------------------------------------------------
// Format constants and bounded job limits
// ---------------------------------------------------------------------------

export const WEBM_VIDEO_MIME_TYPE = 'video/webm' as const
export const WEBM_VIDEO_EXTENSION = '.webm' as const
export const WEBM_VIDEO_CONTAINER = 'webm' as const
/** WebM is delivered as one non-looping pass; there is no loop flag. */
export const WEBM_VIDEO_LOOP = false as const
/** RFC 6386 VP8 and the open VP9 bitstream inside WebM. */
export const WEBM_VIDEO_LICENSE = 'royalty-free' as const

export type WebmVideoCodec = 'vp8' | 'vp9'
export const WEBM_VIDEO_CODECS: readonly WebmVideoCodec[] = ['vp8', 'vp9']
export const DEFAULT_WEBM_CODEC_PREFERENCE: readonly WebmVideoCodec[] = [
  'vp8',
  'vp9',
]

export const WEBM_CODEC_IDS: Readonly<Record<WebmVideoCodec, string>> = {
  vp8: 'V_VP8',
  vp9: 'V_VP9',
}

/** WebCodecs codec strings paired with the Matroska CodecIDs above. */
export const WEBM_CODEC_STRINGS: Readonly<Record<WebmVideoCodec, string>> = {
  vp8: 'vp8',
  vp9: 'vp09.00.10.08',
}

/** Matroska TimecodeScale in nanoseconds: SimpleBlock timecodes are ms. */
export const WEBM_TIMESTAMP_SCALE_NS = 1_000_000

export const WEBM_MUXING_APP = 'Lowpoly Modler'
export const WEBM_WRITING_APP = 'Lowpoly Modler'

/** Shared output gate bounds (same 1024 px / 1,048,576 px gate as GIF). */
export const MIN_WEBM_DIMENSION = 2
export const MAX_WEBM_DIMENSION = 1024
export const MAX_WEBM_PIXELS = 1_048_576

/** Bounded job limits; callers may request tighter limits, never looser. */
export const MAX_WEBM_FRAME_COUNT = 14_400
export const MAX_WEBM_ENCODED_BYTES = 256 * 1024 * 1024
export const MAX_WEBM_DURATION_SECONDS = 600
export const MAX_WEBM_BITRATE = 100_000_000
export const MAX_WEBM_EFFECTIVE_FPS = 240

/** Encoder queue bound: only 1 or 2 outstanding frames are allowed. */
export const MIN_WEBM_QUEUE_SIZE = 1
export const MAX_WEBM_QUEUE_SIZE = 2
export const DEFAULT_WEBM_MAX_QUEUE_SIZE = 2

export const DEFAULT_WEBM_OPAQUE_BACKGROUND = [0, 0, 0] as const
export type WebmOpaqueBackground = readonly [number, number, number]

/** Format metadata for future preview/save integration (no UI here yet). */
export const WEBM_VIDEO_FORMAT = {
  container: WEBM_VIDEO_CONTAINER,
  mimeType: WEBM_VIDEO_MIME_TYPE,
  extension: WEBM_VIDEO_EXTENSION,
  loop: WEBM_VIDEO_LOOP,
  opaque: true,
  license: WEBM_VIDEO_LICENSE,
} as const

/** Clear fallback shown when WebCodecs WebM encoding is unavailable. */
export const WEBM_VIDEO_FALLBACK_MESSAGE =
  'Export an animated GIF instead.'

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

export interface WebmDimensions {
  readonly width: number
  readonly height: number
}

/**
 * Validate the shared output gate for VP8/VP9 WebM. Dimensions must be even
 * integers (required by the VP8/VP9 encoders used here), from 2 to 1024 px,
 * with at most 1,048,576 pixels per frame.
 */
export function validateWebmDimensions(
  width: number,
  height: number,
): WebmDimensions {
  for (const [axis, value] of [
    ['width', width],
    ['height', height],
  ] as const) {
    if (
      !Number.isSafeInteger(value) ||
      value < MIN_WEBM_DIMENSION ||
      value > MAX_WEBM_DIMENSION
    ) {
      throw new RangeError(
        `WebM video ${axis} must be an integer from ${MIN_WEBM_DIMENSION} to ${MAX_WEBM_DIMENSION} px; received ${String(value)}.`,
      )
    }
  }
  if (width % 2 !== 0 || height % 2 !== 0) {
    throw new RangeError(
      `WebM video dimensions must be even for VP8/VP9 encoding; received ${width} x ${height}.`,
    )
  }
  if (width * height > MAX_WEBM_PIXELS) {
    throw new RangeError(
      `A ${width} x ${height} WebM video exceeds the ${MAX_WEBM_PIXELS}-pixel per-frame limit.`,
    )
  }
  return { width, height }
}

function normalizeLimit(
  value: number | undefined,
  fallback: number,
  globalMax: number,
  label: string,
): number {
  const resolved = value ?? fallback
  if (
    !Number.isSafeInteger(resolved) ||
    resolved < 1 ||
    resolved > globalMax
  ) {
    throw new RangeError(
      `${label} must be an integer from 1 to ${globalMax}; received ${String(value)}.`,
    )
  }
  return resolved
}

function normalizeOpaqueBackground(
  input: WebmOpaqueBackground | undefined,
): WebmOpaqueBackground {
  const color = input ?? DEFAULT_WEBM_OPAQUE_BACKGROUND
  if (
    !Array.isArray(color) ||
    color.length !== 3 ||
    !color.every(
      (channel) =>
        Number.isInteger(channel) && channel >= 0 && channel <= 255,
    )
  ) {
    throw new RangeError(
      'WebM video background must be three integer RGB channels from 0 to 255.',
    )
  }
  return [color[0], color[1], color[2]] as const
}

function normalizeBitrate(
  bitrate: number | undefined,
  width: number,
  height: number,
  effectiveFps: number,
): number {
  if (bitrate === undefined) {
    const estimate = width * height * effectiveFps * 0.12
    return Math.max(100_000, Math.min(20_000_000, Math.round(estimate)))
  }
  if (
    !Number.isSafeInteger(bitrate) ||
    bitrate < 1 ||
    bitrate > MAX_WEBM_BITRATE
  ) {
    throw new RangeError(
      `WebM video bitrate must be an integer from 1 to ${MAX_WEBM_BITRATE} bits per second; received ${String(bitrate)}.`,
    )
  }
  return bitrate
}

function validateEffectiveFps(fps: number): number {
  if (
    !Number.isFinite(fps) ||
    fps <= 0 ||
    fps > MAX_WEBM_EFFECTIVE_FPS
  ) {
    throw new RangeError(
      `WebM video effective frame rate must be greater than 0 and at most ${MAX_WEBM_EFFECTIVE_FPS} fps; received ${String(fps)}.`,
    )
  }
  return fps
}

function validateCodec(codec: WebmVideoCodec): WebmVideoCodec {
  if (codec !== 'vp8' && codec !== 'vp9') {
    throw new Error(
      `Unsupported WebM video codec ${String(codec)}; supported codecs are vp8 and vp9.`,
    )
  }
  return codec
}

function toError(value: unknown, fallbackMessage: string): Error {
  if (value instanceof Error) {
    return value
  }
  if (typeof value === 'string' && value.length > 0) {
    return new Error(value)
  }
  return new Error(fallbackMessage)
}

function abortError(): Error {
  const error = new Error('WebM video encoding cancelled.')
  error.name = 'AbortError'
  return error
}

// ---------------------------------------------------------------------------
// Opaque background composition
// ---------------------------------------------------------------------------

/**
 * Composite one top-left RGBA frame onto an opaque RGB background using
 * source-over (straight alpha, alpha 0..255). Returns a fresh RGBA buffer
 * whose alpha channel is 255 everywhere; the caller's buffer is untouched.
 */
export function compositeOpaqueRgba(
  rgba: Uint8Array,
  width: number,
  height: number,
  background: WebmOpaqueBackground,
): Uint8Array {
  validateWebmDimensions(width, height)
  const [bgR, bgG, bgB] = normalizeOpaqueBackground(background)
  const expectedLength = width * height * 4
  if (!(rgba instanceof Uint8Array)) {
    throw new TypeError('WebM video frame must be an RGBA Uint8Array.')
  }
  if (rgba.length !== expectedLength) {
    throw new RangeError(
      `RGBA buffer length ${rgba.length} does not match ${width} x ${height} (${expectedLength} bytes).`,
    )
  }
  const output = new Uint8Array(expectedLength)
  for (let offset = 0; offset < expectedLength; offset += 4) {
    const alpha = rgba[offset + 3]
    if (alpha === 255) {
      output[offset] = rgba[offset]
      output[offset + 1] = rgba[offset + 1]
      output[offset + 2] = rgba[offset + 2]
    } else if (alpha === 0) {
      output[offset] = bgR
      output[offset + 1] = bgG
      output[offset + 2] = bgB
    } else {
      const inverse = 255 - alpha
      output[offset] = Math.round(
        (rgba[offset] * alpha + bgR * inverse) / 255,
      )
      output[offset + 1] = Math.round(
        (rgba[offset + 1] * alpha + bgG * inverse) / 255,
      )
      output[offset + 2] = Math.round(
        (rgba[offset + 2] * alpha + bgB * inverse) / 255,
      )
    }
    output[offset + 3] = 255
  }
  return output
}

// ---------------------------------------------------------------------------
// Shared schedule timing (cumulative milliseconds)
// ---------------------------------------------------------------------------

export interface WebmScheduleSampleLike {
  readonly startSeconds: number
  readonly durationSeconds: number
}

export interface WebmVideoScheduleLike {
  readonly samples: readonly WebmScheduleSampleLike[]
  readonly clock: { readonly durationSeconds: number }
  readonly effectiveFps: number
  readonly repeat?: boolean
  readonly direction?: string
}

export interface WebmFrameTiming {
  readonly frameCount: number
  readonly timestampsMs: readonly number[]
  readonly durationsMs: readonly number[]
  readonly durationMs: number
}

/**
 * Quantize the shared schedule's cumulative presentation boundaries to whole
 * milliseconds (`round(startSeconds * 1000)`). Boundaries are cumulative, so
 * per-frame durations are consecutive differences and always sum exactly to
 * the container duration. Zero/negative frames or unrepresentable (colliding)
 * millisecond boundaries are rejected instead of clamped.
 */
export function webmFrameTiming(
  schedule: WebmVideoScheduleLike,
  options: { readonly maxFrames?: number } = {},
): WebmFrameTiming {
  if (
    schedule === null ||
    typeof schedule !== 'object' ||
    !Array.isArray(schedule.samples)
  ) {
    throw new RangeError('WebM video schedule must provide a samples array.')
  }
  const maxFrames = normalizeLimit(
    options.maxFrames,
    MAX_WEBM_FRAME_COUNT,
    MAX_WEBM_FRAME_COUNT,
    'WebM max frames',
  )
  const frameCount = schedule.samples.length
  if (frameCount === 0) {
    throw new RangeError('Cannot encode a WebM video without frames.')
  }
  if (frameCount > maxFrames) {
    throw new RangeError(
      `WebM video job has ${frameCount} frames, exceeding the ${maxFrames}-frame limit.`,
    )
  }
  validateEffectiveFps(schedule.effectiveFps)
  const clockDuration = schedule.clock?.durationSeconds
  if (
    !Number.isFinite(clockDuration) ||
    clockDuration <= 0 ||
    clockDuration > MAX_WEBM_DURATION_SECONDS
  ) {
    throw new RangeError(
      `WebM video duration must be greater than 0 and at most ${MAX_WEBM_DURATION_SECONDS} s; received ${String(clockDuration)}.`,
    )
  }
  const timestampsMs: number[] = []
  let lastSeconds = -1
  for (const [index, sample] of schedule.samples.entries()) {
    if (
      !Number.isFinite(sample.startSeconds) ||
      sample.startSeconds < 0 ||
      !Number.isFinite(sample.durationSeconds) ||
      sample.durationSeconds <= 0
    ) {
      throw new RangeError(
        `WebM schedule sample ${index} has invalid startSeconds/durationSeconds.`,
      )
    }
    if (sample.startSeconds <= lastSeconds) {
      throw new RangeError(
        `WebM schedule sample ${index} is not strictly ascending in presentation time.`,
      )
    }
    lastSeconds = sample.startSeconds
    const timestampMs = Math.round(sample.startSeconds * 1000)
    if (!Number.isSafeInteger(timestampMs) || timestampMs < 0) {
      throw new RangeError(
        `WebM schedule sample ${index} timestamp cannot be represented in milliseconds.`,
      )
    }
    const previous = timestampsMs[index - 1]
    if (previous !== undefined && timestampMs <= previous) {
      throw new RangeError(
        `WebM video frame timing is unrepresentable at millisecond precision near sample ${index}: boundaries ${previous} ms and ${timestampMs} ms collide.`,
      )
    }
    timestampsMs.push(timestampMs)
  }
  const durationMs = Math.round(clockDuration * 1000)
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) {
    throw new RangeError(
      'WebM video duration cannot be represented in milliseconds.',
    )
  }
  const lastSample = schedule.samples[frameCount - 1]
  if (
    Math.abs(
      lastSample.startSeconds + lastSample.durationSeconds - clockDuration,
    ) > 1e-6
  ) {
    throw new RangeError(
      'WebM video schedule samples do not end at the shared clock duration.',
    )
  }
  const lastTimestamp = timestampsMs[frameCount - 1]
  if (lastTimestamp >= durationMs) {
    throw new RangeError(
      `WebM video last frame timestamp ${lastTimestamp} ms must precede the ${durationMs} ms duration.`,
    )
  }
  const durationsMs: number[] = []
  for (let index = 0; index < frameCount; index += 1) {
    const next =
      index + 1 < frameCount ? timestampsMs[index + 1] : durationMs
    const duration = next - timestampsMs[index]
    if (!Number.isSafeInteger(duration) || duration <= 0) {
      throw new RangeError(
        `WebM video frame ${index} has an unrepresentable millisecond duration.`,
      )
    }
    durationsMs.push(duration)
  }
  return {
    frameCount,
    timestampsMs,
    durationsMs,
    durationMs,
  }
}

// ---------------------------------------------------------------------------
// Pure TypeScript WebM/Matroska EBML muxer
// ---------------------------------------------------------------------------

const ID_EBML = [0x1a, 0x45, 0xdf, 0xa3] as const
const ID_EBML_VERSION = [0x42, 0x86] as const
const ID_EBML_READ_VERSION = [0x42, 0xf7] as const
const ID_EBML_MAX_ID_LENGTH = [0x42, 0xf2] as const
const ID_EBML_MAX_SIZE_LENGTH = [0x42, 0xf3] as const
const ID_DOC_TYPE = [0x42, 0x82] as const
const ID_DOC_TYPE_VERSION = [0x42, 0x87] as const
const ID_DOC_TYPE_READ_VERSION = [0x42, 0x85] as const

const ID_SEGMENT = [0x18, 0x53, 0x80, 0x67] as const
const ID_SEEK_HEAD = [0x11, 0x4d, 0x9b, 0x74] as const
const ID_SEEK = [0x4d, 0xbb] as const
const ID_SEEK_ID = [0x53, 0xab] as const
const ID_SEEK_POSITION = [0x53, 0xac] as const

const ID_INFO = [0x15, 0x49, 0xa9, 0x66] as const
const ID_TIMECODE_SCALE = [0x2a, 0xd7, 0xb1] as const
const ID_MUXING_APP = [0x4d, 0x80] as const
const ID_WRITING_APP = [0x57, 0x41] as const
const ID_DURATION = [0x44, 0x89] as const

const ID_TRACKS = [0x16, 0x54, 0xae, 0x6b] as const
const ID_TRACK_ENTRY = [0xae] as const
const ID_TRACK_NUMBER = [0xd7] as const
const ID_TRACK_UID = [0x73, 0xc5] as const
const ID_TRACK_TYPE = [0x83] as const
const ID_FLAG_LACING = [0x9c] as const
const ID_CODEC_ID = [0x86] as const
const ID_DEFAULT_DURATION = [0x23, 0xe3, 0x83] as const
const ID_VIDEO = [0xe0] as const
const ID_PIXEL_WIDTH = [0xb0] as const
const ID_PIXEL_HEIGHT = [0xba] as const

const ID_CLUSTER = [0x1f, 0x43, 0xb6, 0x75] as const
const ID_TIMECODE = [0xe7] as const
const ID_SIMPLE_BLOCK = [0xa3] as const

const ID_CUES = [0x1c, 0x53, 0xbb, 0x6b] as const
const ID_CUE_POINT = [0xbb] as const
const ID_CUE_TIME = [0xb3] as const
const ID_CUE_TRACK_POSITIONS = [0xb7] as const
const ID_CUE_TRACK = [0xf7] as const
const ID_CUE_CLUSTER_POSITION = [0xf1] as const

const TRACK_NUMBER = 1
const SIMPLE_BLOCK_TRACK_VINT = 0x81
const SIMPLE_BLOCK_KEYFRAME_FLAG = 0x80
const MAX_RELATIVE_TIMECODE = 32_767
const MAX_ABSOLUTE_TIMECODE = 0xffff_ffff

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let length = 0
  for (const part of parts) {
    length += part.length
  }
  const output = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    output.set(part, offset)
    offset += part.length
  }
  return output
}

/** Minimal EBML size VINT (all-one unknown size marker never emitted). */
function encodeElementSize(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new RangeError(
      `EBML element size ${String(value)} is outside the supported range.`,
    )
  }
  let length = 1
  for (; length <= 8; length += 1) {
    const capacity = 2 ** (7 * length) - 2
    if (value <= capacity) {
      break
    }
  }
  if (length > 8) {
    throw new RangeError('EBML element is too large to encode.')
  }
  const bytes = new Uint8Array(length)
  let remaining = value
  for (let index = length - 1; index >= 0; index -= 1) {
    bytes[index] = remaining % 256
    remaining = Math.floor(remaining / 256)
  }
  bytes[0] |= 0x80 >> (length - 1)
  return bytes
}

function encodeElement(
  id: readonly number[],
  payload: Uint8Array,
): Uint8Array {
  const size = encodeElementSize(payload.length)
  const output = new Uint8Array(id.length + size.length + payload.length)
  output.set(id, 0)
  output.set(size, id.length)
  output.set(payload, id.length + size.length)
  return output
}

function encodeUintPayload(value: number, fixedLength?: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(
      `EBML unsigned integer must be a non-negative safe integer; received ${String(value)}.`,
    )
  }
  let length = fixedLength
  if (length === undefined) {
    length = 1
    let limit = 256
    while (value >= limit) {
      length += 1
      limit *= 256
      if (length > 8) {
        throw new RangeError(
          `EBML unsigned integer ${value} is too large to encode.`,
        )
      }
    }
  } else if (!Number.isSafeInteger(length) || length < 1 || length > 8) {
    throw new RangeError(
      `EBML fixed unsigned integer width must be 1..8 bytes; received ${String(length)}.`,
    )
  }
  const bytes = new Uint8Array(length)
  let remaining = value
  for (let index = length - 1; index >= 0; index -= 1) {
    bytes[index] = remaining % 256
    remaining = Math.floor(remaining / 256)
  }
  if (remaining !== 0) {
    throw new RangeError(
      `EBML unsigned integer ${value} does not fit in ${length} bytes.`,
    )
  }
  return bytes
}

function encodeFloat64Payload(value: number): Uint8Array {
  if (!Number.isFinite(value)) {
    throw new RangeError(
      `EBML float must be finite; received ${String(value)}.`,
    )
  }
  const bytes = new Uint8Array(8)
  new DataView(bytes.buffer).setFloat64(0, value, false)
  return bytes
}

function encodeStringPayload(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}

function encodeUintElement(
  id: readonly number[],
  value: number,
  fixedLength?: number,
): Uint8Array {
  return encodeElement(id, encodeUintPayload(value, fixedLength))
}

function encodeStringElement(
  id: readonly number[],
  value: string,
): Uint8Array {
  return encodeElement(id, encodeStringPayload(value))
}

function encodeSimpleBlock(
  relativeTimecode: number,
  keyframe: boolean,
  data: Uint8Array,
): Uint8Array {
  if (
    !Number.isInteger(relativeTimecode) ||
    relativeTimecode < 0 ||
    relativeTimecode > MAX_RELATIVE_TIMECODE
  ) {
    throw new RangeError(
      `SimpleBlock relative timecode must be from 0 to ${MAX_RELATIVE_TIMECODE} ms; received ${String(relativeTimecode)}.`,
    )
  }
  const payload = new Uint8Array(4 + data.length)
  payload[0] = SIMPLE_BLOCK_TRACK_VINT
  payload[1] = (relativeTimecode >> 8) & 0xff
  payload[2] = relativeTimecode & 0xff
  payload[3] = keyframe ? SIMPLE_BLOCK_KEYFRAME_FLAG : 0
  payload.set(data, 4)
  return encodeElement(ID_SIMPLE_BLOCK, payload)
}

export interface WebmMuxerConfig {
  readonly codec: WebmVideoCodec
  readonly width: number
  readonly height: number
  /** Effective output cadence after speed scaling (for DefaultDuration). */
  readonly effectiveFps: number
  /** Shared plan duration in seconds (Info Duration in TimestampScale units). */
  readonly durationSeconds: number
  readonly appName?: string
  readonly maxFrames?: number
  readonly maxEncodedBytes?: number
}

export interface WebmMuxFrame {
  /** Encoded VP8/VP9 frame payload (never returned directly as a file). */
  readonly data: Uint8Array
  /** Cumulative presentation timestamp in milliseconds from the shared plan. */
  readonly timestampMs: number
  readonly keyframe: boolean
}

interface StoredWebmFrame {
  readonly data: Uint8Array
  readonly timestampMs: number
  readonly keyframe: boolean
}

interface EncodedCluster {
  readonly startMs: number
  readonly startsWithKeyframe: boolean
  readonly bytes: Uint8Array
}

function seekHeadBytes(
  positions: {
    readonly info: number
    readonly tracks: number
    readonly cues: number
  },
): Uint8Array {
  const entry = (id: readonly number[], position: number): Uint8Array =>
    encodeElement(
      ID_SEEK,
      concatBytes([
        encodeElement(ID_SEEK_ID, Uint8Array.from(id)),
        encodeUintElement(ID_SEEK_POSITION, position, 8),
      ]),
    )
  return encodeElement(
    ID_SEEK_HEAD,
    concatBytes([
      entry(ID_INFO, positions.info),
      entry(ID_TRACKS, positions.tracks),
      entry(ID_CUES, positions.cues),
    ]),
  )
}

/**
 * In-memory WebM muxer. `finalize()` returns a complete EBML/WebM file:
 * EBML header, known-size Segment, SeekHead, Info (TimestampScale 1,000,000,
 * Duration), Tracks (track 1 video, CodecID, Video pixel size,
 * DefaultDuration), Clusters of SimpleBlocks, and Cues pointing at clusters
 * that start on a keyframe.
 */
export class WebmMuxer {
  private readonly codec: WebmVideoCodec
  private readonly width: number
  private readonly height: number
  private readonly effectiveFps: number
  private readonly durationMs: number
  private readonly appName: string
  private readonly maxFrames: number
  private readonly maxEncodedBytes: number
  private readonly frames: StoredWebmFrame[] = []
  private totalEncodedBytes = 0
  private finalized = false

  constructor(config: WebmMuxerConfig) {
    this.codec = validateCodec(config.codec)
    const dimensions = validateWebmDimensions(config.width, config.height)
    this.width = dimensions.width
    this.height = dimensions.height
    this.effectiveFps = validateEffectiveFps(config.effectiveFps)
    if (
      !Number.isFinite(config.durationSeconds) ||
      config.durationSeconds <= 0 ||
      config.durationSeconds > MAX_WEBM_DURATION_SECONDS
    ) {
      throw new RangeError(
        `WebM video duration must be greater than 0 and at most ${MAX_WEBM_DURATION_SECONDS} s; received ${String(config.durationSeconds)}.`,
      )
    }
    const durationMs = Math.round(config.durationSeconds * 1000)
    if (!Number.isSafeInteger(durationMs) || durationMs <= 0) {
      throw new RangeError(
        'WebM video duration cannot be represented in milliseconds.',
      )
    }
    this.durationMs = durationMs
    this.appName = config.appName ?? WEBM_MUXING_APP
    if (this.appName.trim().length === 0) {
      throw new RangeError('WebM muxer app name must not be blank.')
    }
    this.maxFrames = normalizeLimit(
      config.maxFrames,
      MAX_WEBM_FRAME_COUNT,
      MAX_WEBM_FRAME_COUNT,
      'WebM max frames',
    )
    this.maxEncodedBytes = normalizeLimit(
      config.maxEncodedBytes,
      MAX_WEBM_ENCODED_BYTES,
      MAX_WEBM_ENCODED_BYTES,
      'WebM max encoded bytes',
    )
  }

  get frameCount(): number {
    return this.frames.length
  }

  /** Add one encoded frame in presentation order. Data is copied. */
  addFrame(frame: WebmMuxFrame): void {
    if (this.finalized) {
      throw new Error('WebM muxer is already finalized.')
    }
    if (frame === null || typeof frame !== 'object') {
      throw new TypeError('WebM muxer frame must be an object.')
    }
    if (!(frame.data instanceof Uint8Array)) {
      throw new TypeError('WebM muxer frame data must be a Uint8Array.')
    }
    if (frame.data.length === 0) {
      throw new RangeError('WebM muxer frame payload must not be empty.')
    }
    if (typeof frame.keyframe !== 'boolean') {
      throw new TypeError('WebM muxer frame keyframe must be a boolean.')
    }
    if (
      !Number.isSafeInteger(frame.timestampMs) ||
      frame.timestampMs < 0 ||
      frame.timestampMs > MAX_ABSOLUTE_TIMECODE
    ) {
      throw new RangeError(
        `WebM frame timestamp must be a non-negative integer up to ${MAX_ABSOLUTE_TIMECODE} ms; received ${String(frame.timestampMs)}.`,
      )
    }
    if (frame.timestampMs >= this.durationMs) {
      throw new RangeError(
        `WebM frame timestamp ${frame.timestampMs} ms must precede the ${this.durationMs} ms duration.`,
      )
    }
    const previous = this.frames[this.frames.length - 1]
    if (previous !== undefined && frame.timestampMs <= previous.timestampMs) {
      throw new RangeError(
        `WebM frame timestamps must strictly ascend; received ${frame.timestampMs} ms after ${previous.timestampMs} ms.`,
      )
    }
    if (this.frames.length === 0 && !frame.keyframe) {
      throw new Error(
        'WebM video must start with a keyframe chunk; missing keyframe.',
      )
    }
    if (this.frames.length >= this.maxFrames) {
      throw new RangeError(
        `WebM video job exceeds the ${this.maxFrames}-frame limit.`,
      )
    }
    if (this.totalEncodedBytes + frame.data.length > this.maxEncodedBytes) {
      throw new RangeError(
        `WebM video job exceeds the ${this.maxEncodedBytes}-byte encoded limit.`,
      )
    }
    const copy = new Uint8Array(frame.data.length)
    copy.set(frame.data)
    this.frames.push({
      data: copy,
      timestampMs: frame.timestampMs,
      keyframe: frame.keyframe,
    })
    this.totalEncodedBytes += copy.length
  }

  /** Mux all added frames into a complete WebM file. Destroys stored frames. */
  finalize(): Uint8Array {
    if (this.finalized) {
      throw new Error('WebM muxer is already finalized.')
    }
    if (this.frames.length === 0) {
      throw new Error('Cannot mux an empty WebM video.')
    }
    this.finalized = true

    const ebmlHeader = encodeElement(
      ID_EBML,
      concatBytes([
        encodeUintElement(ID_EBML_VERSION, 1),
        encodeUintElement(ID_EBML_READ_VERSION, 1),
        encodeUintElement(ID_EBML_MAX_ID_LENGTH, 4),
        encodeUintElement(ID_EBML_MAX_SIZE_LENGTH, 8),
        encodeStringElement(ID_DOC_TYPE, 'webm'),
        encodeUintElement(ID_DOC_TYPE_VERSION, 4),
        encodeUintElement(ID_DOC_TYPE_READ_VERSION, 2),
      ]),
    )

    const info = encodeElement(
      ID_INFO,
      concatBytes([
        encodeUintElement(ID_TIMECODE_SCALE, WEBM_TIMESTAMP_SCALE_NS),
        encodeStringElement(ID_MUXING_APP, this.appName),
        encodeStringElement(ID_WRITING_APP, WEBM_WRITING_APP),
        encodeElement(
          ID_DURATION,
          encodeFloat64Payload(this.durationMs),
        ),
      ]),
    )

    const defaultDurationNs = Math.max(1, Math.round(1e9 / this.effectiveFps))
    if (!Number.isSafeInteger(defaultDurationNs)) {
      throw new RangeError('WebM DefaultDuration cannot be represented.')
    }
    const tracks = encodeElement(
      ID_TRACKS,
      encodeElement(
        ID_TRACK_ENTRY,
        concatBytes([
          encodeUintElement(ID_TRACK_NUMBER, TRACK_NUMBER),
          encodeUintElement(ID_TRACK_UID, TRACK_NUMBER),
          encodeUintElement(ID_TRACK_TYPE, 1),
          encodeUintElement(ID_FLAG_LACING, 0),
          encodeStringElement(ID_CODEC_ID, WEBM_CODEC_IDS[this.codec]),
          encodeUintElement(ID_DEFAULT_DURATION, defaultDurationNs),
          encodeElement(
            ID_VIDEO,
            concatBytes([
              encodeUintElement(ID_PIXEL_WIDTH, this.width),
              encodeUintElement(ID_PIXEL_HEIGHT, this.height),
            ]),
          ),
        ]),
      ),
    )

    // Build clusters: split at keyframes and whenever the signed 16-bit
    // relative SimpleBlock timecode would overflow.
    const clusters: EncodedCluster[] = []
    let clusterStart = -1
    let clusterStartsWithKeyframe = false
    let blocks: Uint8Array[] = []
    const flushCluster = (): void => {
      if (clusterStart < 0 || blocks.length === 0) {
        return
      }
      clusters.push({
        startMs: clusterStart,
        startsWithKeyframe: clusterStartsWithKeyframe,
        bytes: encodeElement(
          ID_CLUSTER,
          concatBytes([
            encodeUintElement(ID_TIMECODE, clusterStart),
            ...blocks,
          ]),
        ),
      })
      blocks = []
      clusterStart = -1
      clusterStartsWithKeyframe = false
    }
    for (const frame of this.frames) {
      if (clusterStart < 0) {
        clusterStart = frame.timestampMs
        clusterStartsWithKeyframe = frame.keyframe
      } else {
        const relative = frame.timestampMs - clusterStart
        if (
          relative > MAX_RELATIVE_TIMECODE ||
          (frame.keyframe && blocks.length > 0)
        ) {
          flushCluster()
          clusterStart = frame.timestampMs
          clusterStartsWithKeyframe = frame.keyframe
        }
      }
      const relative = frame.timestampMs - clusterStart
      blocks.push(
        encodeSimpleBlock(relative, frame.keyframe, frame.data),
      )
    }
    flushCluster()

    const clustersBytes = concatBytes(clusters.map((cluster) => cluster.bytes))

    // Fixed-width SeekHead positions keep its byte length independent of the
    // offsets, so Info/Tracks/Cues positions can be solved without iteration.
    const seekHeadLength = seekHeadBytes({
      info: 0,
      tracks: 0,
      cues: 0,
    }).length
    const infoPosition = seekHeadLength
    const tracksPosition = infoPosition + info.length
    const clustersPosition = tracksPosition + tracks.length
    const cuesPosition = clustersPosition + clustersBytes.length

    const cuePoints: Uint8Array[] = []
    let clusterOffset = 0
    for (const cluster of clusters) {
      if (cluster.startsWithKeyframe) {
        cuePoints.push(
          encodeElement(
            ID_CUE_POINT,
            concatBytes([
              encodeUintElement(ID_CUE_TIME, cluster.startMs),
              encodeElement(
                ID_CUE_TRACK_POSITIONS,
                concatBytes([
                  encodeUintElement(ID_CUE_TRACK, TRACK_NUMBER),
                  encodeUintElement(
                    ID_CUE_CLUSTER_POSITION,
                    clustersPosition + clusterOffset,
                  ),
                ]),
              ),
            ]),
          ),
        )
      }
      clusterOffset += cluster.bytes.length
    }
    const cues = encodeElement(ID_CUES, concatBytes(cuePoints))
    const seekHead = seekHeadBytes({
      info: infoPosition,
      tracks: tracksPosition,
      cues: cuesPosition,
    })
    if (seekHead.length !== seekHeadLength) {
      throw new Error('Internal WebM SeekHead size changed unexpectedly.')
    }

    const segment = encodeElement(
      ID_SEGMENT,
      concatBytes([
        seekHead,
        info,
        tracks,
        clustersBytes,
        cues,
      ]),
    )
    const file = concatBytes([ebmlHeader, segment])

    // Release staged frame/chunk payload copies now that the file is built.
    this.frames.length = 0
    this.totalEncodedBytes = 0
    return file
  }
}

/** Convenience wrapper: mux a complete frame list into one WebM file. */
export function muxWebmVideo(
  config: WebmMuxerConfig,
  frames: readonly WebmMuxFrame[],
): Uint8Array {
  if (!Array.isArray(frames)) {
    throw new TypeError('WebM mux frames must be an array.')
  }
  const muxer = new WebmMuxer(config)
  for (const frame of frames) {
    muxer.addFrame(frame)
  }
  return muxer.finalize()
}

// ---------------------------------------------------------------------------
// Runtime capability probe
// ---------------------------------------------------------------------------

export interface WebmVideoEncoderConfig {
  readonly codec: string
  readonly width: number
  readonly height: number
  readonly bitrate: number
  readonly framerate: number
}

export interface WebmVideoEncoderInit {
  readonly output: (chunk: WebmEncodedChunkLike, metadata?: unknown) => void
  readonly error: (error: unknown) => void
}

export interface WebmEncodedChunkLike {
  readonly type: 'key' | 'delta'
  readonly timestamp: number
  readonly duration?: number | null
  readonly byteLength: number
  copyTo(destination: Uint8Array): void
}

export interface WebmVideoEncoderInstance {
  readonly state?: string
  readonly encodeQueueSize: number
  configure(config: WebmVideoEncoderConfig): void
  encode(frame: WebmVideoFrameInstance, options?: { keyFrame?: boolean }): void
  flush(): Promise<void>
  close(): void
}

export interface WebmVideoFrameInit {
  readonly format: 'RGBA'
  readonly codedWidth: number
  readonly codedHeight: number
  readonly timestamp: number
  readonly duration?: number
}

export interface WebmVideoFrameInstance {
  readonly timestamp: number
  readonly duration?: number
  close(): void
}

export interface WebmVideoEncoderConstructor {
  new (init: WebmVideoEncoderInit): WebmVideoEncoderInstance
  isConfigSupported(
    config: WebmVideoEncoderConfig,
  ): Promise<{ readonly supported?: boolean } | null | undefined>
}

export interface WebmVideoFrameConstructor {
  new (data: Uint8Array, init: WebmVideoFrameInit): WebmVideoFrameInstance
}

/** Injectable WebCodecs runtime; production defaults to globalThis. */
export interface WebmVideoRuntime {
  readonly VideoEncoder?: WebmVideoEncoderConstructor
  readonly VideoFrame?: WebmVideoFrameConstructor
}

export interface WebmCapabilityProbeOptions {
  readonly runtime?: WebmVideoRuntime
  readonly width?: number
  readonly height?: number
  readonly frameRate?: number
  readonly bitrate?: number
  readonly preferredCodecs?: readonly WebmVideoCodec[]
}

export interface WebmVideoCapability {
  readonly supported: boolean
  readonly container: typeof WEBM_VIDEO_CONTAINER
  readonly mimeType: typeof WEBM_VIDEO_MIME_TYPE
  readonly extension: typeof WEBM_VIDEO_EXTENSION
  readonly codec?: WebmVideoCodec
  readonly codecString?: string
  readonly codecId?: string
  /** Machine-readable reason when unsupported. */
  readonly reason?: string
  /** Clear user-facing explanation when unsupported. */
  readonly fallback: string
  /** Complete message suitable for pre-render UI. */
  readonly message: string
}

function resolveRuntime(runtime?: WebmVideoRuntime): WebmVideoRuntime {
  if (runtime !== undefined) {
    return runtime
  }
  const scope = globalThis as unknown as {
    readonly VideoEncoder?: unknown
    readonly VideoFrame?: unknown
  }
  return {
    ...(scope.VideoEncoder === undefined
      ? {}
      : {
          VideoEncoder:
            scope.VideoEncoder as WebmVideoEncoderConstructor,
        }),
    ...(scope.VideoFrame === undefined
      ? {}
      : {
          VideoFrame: scope.VideoFrame as WebmVideoFrameConstructor,
        }),
  }
}

function unsupportedCapability(
  reason: string,
): WebmVideoCapability {
  return {
    supported: false,
    container: WEBM_VIDEO_CONTAINER,
    mimeType: WEBM_VIDEO_MIME_TYPE,
    extension: WEBM_VIDEO_EXTENSION,
    reason,
    fallback: WEBM_VIDEO_FALLBACK_MESSAGE,
    message: `WebM video export is unavailable on this target (${reason}). ${WEBM_VIDEO_FALLBACK_MESSAGE}`,
  }
}

/**
 * Probe runtime WebCodecs support for VP8/VP9 WebM before rendering. The
 * runtime is injectable for tests; production probes `globalThis`. Missing
 * WebCodecs globals, missing `isConfigSupported`, throwing probes and
 * unsupported codec configs all return `supported: false` with a clear
 * `reason`, `fallback` and pre-render `message`.
 */
export async function probeWebmVideoSupport(
  options: WebmCapabilityProbeOptions = {},
): Promise<WebmVideoCapability> {
  const preferred = options.preferredCodecs ?? DEFAULT_WEBM_CODEC_PREFERENCE
  if (!Array.isArray(preferred) || preferred.length === 0) {
    throw new RangeError(
      'WebM capability probe requires at least one preferred codec.',
    )
  }
  const codecs: WebmVideoCodec[] = []
  for (const codec of preferred) {
    validateCodec(codec)
    if (!codecs.includes(codec)) {
      codecs.push(codec)
    }
  }
  const width = options.width ?? 960
  const height = options.height ?? 540
  validateWebmDimensions(width, height)
  const frameRate = validateEffectiveFps(options.frameRate ?? 24)
  const bitrate = normalizeBitrate(
    options.bitrate,
    width,
    height,
    frameRate,
  )
  const runtime = resolveRuntime(options.runtime)
  const encoderConstructor = runtime.VideoEncoder
  const frameConstructor = runtime.VideoFrame
  if (
    typeof encoderConstructor !== 'function' ||
    typeof frameConstructor !== 'function'
  ) {
    const missing: string[] = []
    if (typeof encoderConstructor !== 'function') {
      missing.push('VideoEncoder')
    }
    if (typeof frameConstructor !== 'function') {
      missing.push('VideoFrame')
    }
    return unsupportedCapability(
      `WebCodecs ${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} unavailable`,
    )
  }
  if (typeof encoderConstructor.isConfigSupported !== 'function') {
    return unsupportedCapability(
      'WebCodecs VideoEncoder.isConfigSupported is unavailable',
    )
  }
  const rejected: string[] = []
  for (const codec of codecs) {
    const codecString = WEBM_CODEC_STRINGS[codec]
    const config: WebmVideoEncoderConfig = {
      codec: codecString,
      width,
      height,
      bitrate,
      framerate: frameRate,
    }
    try {
      const support = await encoderConstructor.isConfigSupported(config)
      if (support?.supported === true) {
        return {
          supported: true,
          container: WEBM_VIDEO_CONTAINER,
          mimeType: WEBM_VIDEO_MIME_TYPE,
          extension: WEBM_VIDEO_EXTENSION,
          codec,
          codecString,
          codecId: WEBM_CODEC_IDS[codec],
          fallback: WEBM_VIDEO_FALLBACK_MESSAGE,
          message: `WebM video export is supported (${codec.toUpperCase()}, ${WEBM_VIDEO_MIME_TYPE}, ${width} x ${height}).`,
        }
      }
      rejected.push(`${codec} (${codecString}) is not supported`)
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error)
      rejected.push(`${codec} (${codecString}) probe failed: ${message}`)
    }
  }
  return unsupportedCapability(
    `no supported VP8/VP9 WebCodecs encoder: ${rejected.join('; ')}`,
  )
}

// ---------------------------------------------------------------------------
// WebCodecs encoder adapter
// ---------------------------------------------------------------------------

export interface WebmSourceFrame {
  readonly rgba: Uint8Array
  readonly width: number
  readonly height: number
}

export interface WebmVideoEncodeMetrics {
  readonly codec: WebmVideoCodec | null
  readonly width: number
  readonly height: number
  readonly frameCount: number
  readonly createdVideoFrames: number
  readonly releasedVideoFrames: number
  readonly maxEncodeQueueSize: number
  readonly flushCount: number
  readonly encodedChunks: number
  readonly encodedBytes: number
  readonly outputBytes: number
  readonly outcome: 'completed' | 'cancelled' | 'failed'
}

export interface WebmVideoEncodeOptions {
  readonly width: number
  readonly height: number
  /** Shared schedule (for example `GifSampleSchedule`). */
  readonly schedule: WebmVideoScheduleLike
  readonly background?: WebmOpaqueBackground
  /** Explicit codec, or omitted to let the probe choose VP8 then VP9. */
  readonly codec?: WebmVideoCodec
  readonly bitrate?: number
  /** Keyframe cadence in frames; defaults to one keyframe per second. */
  readonly keyframeIntervalFrames?: number
  /** Outstanding encoder queue bound; only 1 or 2 is accepted (default 2). */
  readonly maxQueueSize?: number
  /** Tighter job limits than the global defaults. */
  readonly maxFrames?: number
  readonly maxEncodedBytes?: number
  readonly signal?: AbortSignal
  readonly runtime?: WebmVideoRuntime
  /** Pre-probed capability; omitted probes the runtime before encoding. */
  readonly capability?: WebmVideoCapability
  readonly onProgress?: (completedFrames: number, totalFrames: number) => void
  readonly onMetrics?: (metrics: WebmVideoEncodeMetrics) => void
}

function frameIterator(
  frames: Iterable<WebmSourceFrame> | AsyncIterable<WebmSourceFrame>,
): AsyncIterator<WebmSourceFrame> {
  const asyncIterable = frames as AsyncIterable<WebmSourceFrame>
  if (typeof asyncIterable[Symbol.asyncIterator] === 'function') {
    return asyncIterable[Symbol.asyncIterator]()
  }
  const syncIterable = frames as Iterable<WebmSourceFrame>
  if (typeof syncIterable[Symbol.iterator] !== 'function') {
    throw new TypeError(
      'WebM video frames must be an iterable or async iterable.',
    )
  }
  const iterator = syncIterable[Symbol.iterator]()
  return {
    next: async () => iterator.next(),
    return: async () => {
      if (typeof iterator.return === 'function') {
        return iterator.return()
      }
      return { value: undefined, done: true }
    },
  }
}

function encoderQueueSize(encoder: WebmVideoEncoderInstance): number {
  const size = encoder.encodeQueueSize
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error(
      `WebCodecs VideoEncoder reported an invalid encodeQueueSize (${String(size)}).`,
    )
  }
  return size
}

/**
 * Encode RGBA frames with WebCodecs and mux them into one playable WebM file.
 * The returned bytes are always a completed EBML/WebM container; raw chunks
 * are internal only and discarded on success, failure and cancellation.
 */
export async function encodeWebmVideo(
  options: WebmVideoEncodeOptions,
  frames: Iterable<WebmSourceFrame> | AsyncIterable<WebmSourceFrame>,
): Promise<Uint8Array> {
  const { width, height } = validateWebmDimensions(
    options.width,
    options.height,
  )
  const maxFrames = normalizeLimit(
    options.maxFrames,
    MAX_WEBM_FRAME_COUNT,
    MAX_WEBM_FRAME_COUNT,
    'WebM max frames',
  )
  const maxEncodedBytes = normalizeLimit(
    options.maxEncodedBytes,
    MAX_WEBM_ENCODED_BYTES,
    MAX_WEBM_ENCODED_BYTES,
    'WebM max encoded bytes',
  )
  const timing = webmFrameTiming(options.schedule, { maxFrames })
  const effectiveFps = validateEffectiveFps(options.schedule.effectiveFps)
  const codecPreference: readonly WebmVideoCodec[] | undefined =
    options.codec === undefined
      ? undefined
      : [validateCodec(options.codec)]
  const background = normalizeOpaqueBackground(options.background)
  const bitrate = normalizeBitrate(
    options.bitrate,
    width,
    height,
    effectiveFps,
  )
  const maxQueueSize = options.maxQueueSize ?? DEFAULT_WEBM_MAX_QUEUE_SIZE
  if (
    !Number.isSafeInteger(maxQueueSize) ||
    maxQueueSize < MIN_WEBM_QUEUE_SIZE ||
    maxQueueSize > MAX_WEBM_QUEUE_SIZE
  ) {
    throw new RangeError(
      `WebM encoder queue bound must be ${MIN_WEBM_QUEUE_SIZE} or ${MAX_WEBM_QUEUE_SIZE}; received ${String(options.maxQueueSize)}.`,
    )
  }
  const keyframeInterval =
    options.keyframeIntervalFrames ??
    Math.min(
      timing.frameCount,
      Math.max(1, Math.round(effectiveFps)),
    )
  if (
    !Number.isSafeInteger(keyframeInterval) ||
    keyframeInterval < 1 ||
    keyframeInterval > MAX_WEBM_FRAME_COUNT
  ) {
    throw new RangeError(
      `WebM keyframe interval must be an integer from 1 to ${MAX_WEBM_FRAME_COUNT}; received ${String(options.keyframeIntervalFrames)}.`,
    )
  }

  const signal = options.signal
  const isAborted = (): boolean => signal?.aborted === true
  if (isAborted()) {
    throw abortError()
  }

  let iterator: AsyncIterator<WebmSourceFrame> | null = null
  let encoder: WebmVideoEncoderInstance | null = null
  let encoderClosed = false
  let selectedCodec: WebmVideoCodec | null = null
  let createdVideoFrames = 0
  let releasedVideoFrames = 0
  let maxEncodeQueueSize = 0
  let flushCount = 0
  let encodedBytes = 0
  let outputBytes = 0
  let outcome: 'completed' | 'cancelled' | 'failed' = 'failed'
  let failure: Error | null = null
  let acceptingOutput = true
  let removeAbortListener: () => void = () => {}
  const expectedTimestampsUs = new Set(
    timing.timestampsMs.map((ms) => ms * 1000),
  )
  const chunkMap = new Map<
    number,
    { readonly keyframe: boolean; readonly data: Uint8Array }
  >()

  let rejectFailure!: (reason: unknown) => void
  const failurePromise = new Promise<never>((_, reject) => {
    rejectFailure = reject
  })
  failurePromise.catch(() => {})
  const abortPromise = new Promise<never>((_, reject) => {
    if (signal === undefined) {
      return
    }
    const onAbort = (): void => {
      reject(abortError())
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    removeAbortListener = () => {
      signal.removeEventListener('abort', onAbort)
    }
  })
  abortPromise.catch(() => {})

  const markFailure = (value: unknown, fallbackMessage: string): Error => {
    const error = toError(value, fallbackMessage)
    if (failure === null) {
      failure = error
      rejectFailure(error)
    }
    return failure
  }
  const throwIfStopped = (): void => {
    if (isAborted()) {
      throw abortError()
    }
    if (failure !== null) {
      throw failure
    }
  }
  const raceStopped = async <T>(work: Promise<T>): Promise<T> => {
    return await Promise.race([work, abortPromise, failurePromise])
  }
  const flushEncoder = async (
    active: WebmVideoEncoderInstance,
  ): Promise<void> => {
    flushCount += 1
    let pending: Promise<void>
    try {
      pending = Promise.resolve(active.flush())
    } catch (error) {
      throw markFailure(error, 'WebCodecs VideoEncoder.flush failed.')
    }
    await raceStopped(pending)
    throwIfStopped()
  }
  const closeEncoder = (): void => {
    if (encoder === null || encoderClosed) {
      return
    }
    encoderClosed = true
    try {
      if (encoder.state !== 'closed') {
        encoder.close()
      }
    } catch {
      // Closing is best-effort during cleanup; the original error wins.
    }
  }

  try {
    iterator = frameIterator(frames)
    const capability =
      options.capability !== undefined
        ? options.capability
        : await raceStopped(
            probeWebmVideoSupport({
              ...(options.runtime === undefined
                ? {}
                : { runtime: options.runtime }),
              width,
              height,
              frameRate: effectiveFps,
              bitrate,
              ...(codecPreference === undefined
                ? {}
                : { preferredCodecs: codecPreference }),
            }),
          )
    throwIfStopped()
    if (
      !capability.supported ||
      capability.codec === undefined ||
      capability.codecString === undefined
    ) {
      throw new Error(capability.message)
    }
    selectedCodec = capability.codec
    const runtime = resolveRuntime(options.runtime)
    const EncoderConstructor = runtime.VideoEncoder
    const FrameConstructor = runtime.VideoFrame
    if (
      typeof EncoderConstructor !== 'function' ||
      typeof FrameConstructor !== 'function'
    ) {
      throw new Error(
        `WebCodecs VideoEncoder/VideoFrame disappeared after capability probe. ${WEBM_VIDEO_FALLBACK_MESSAGE}`,
      )
    }
    const output = (chunk: WebmEncodedChunkLike): void => {
      try {
        if (!acceptingOutput || failure !== null) {
          return
        }
        if (chunk === null || typeof chunk !== 'object') {
          throw new Error('WebCodecs encoder emitted an invalid chunk.')
        }
        if (chunk.type !== 'key' && chunk.type !== 'delta') {
          throw new Error(
            `WebCodecs encoder emitted chunk with invalid type ${String(chunk.type)}.`,
          )
        }
        if (
          !Number.isSafeInteger(chunk.timestamp) ||
          chunk.timestamp < 0
        ) {
          throw new Error(
            `WebCodecs encoder emitted chunk with invalid timestamp ${String(chunk.timestamp)}.`,
          )
        }
        if (!expectedTimestampsUs.has(chunk.timestamp)) {
          throw new Error(
            `WebCodecs encoder emitted chunk timestamp ${chunk.timestamp} µs that does not match any shared schedule timestamp.`,
          )
        }
        if (chunkMap.has(chunk.timestamp)) {
          throw new Error(
            `WebCodecs encoder emitted duplicate chunk timestamp ${chunk.timestamp} µs.`,
          )
        }
        if (
          !Number.isSafeInteger(chunk.byteLength) ||
          chunk.byteLength <= 0
        ) {
          throw new Error(
            `WebCodecs encoder emitted chunk with invalid byteLength ${String(chunk.byteLength)}.`,
          )
        }
        if (encodedBytes + chunk.byteLength > maxEncodedBytes) {
          throw new Error(
            `WebM video job exceeds the ${maxEncodedBytes}-byte encoded limit.`,
          )
        }
        const data = new Uint8Array(chunk.byteLength)
        chunk.copyTo(data)
        encodedBytes += data.length
        chunkMap.set(chunk.timestamp, {
          keyframe: chunk.type === 'key',
          data,
        })
      } catch (error) {
        markFailure(error, 'WebCodecs encoder output failed.')
      }
    }
    const onEncoderError = (error: unknown): void => {
      markFailure(error, 'WebCodecs VideoEncoder error.')
    }
    encoder = new EncoderConstructor({
      output,
      error: onEncoderError,
    })
    if (!Number.isSafeInteger(bitrate) || bitrate <= 0) {
      throw new RangeError('WebM video bitrate is invalid.')
    }
    encoder.configure({
      codec: capability.codecString,
      width,
      height,
      bitrate,
      framerate: effectiveFps,
    })
    throwIfStopped()

    for (let index = 0; index < timing.frameCount; index += 1) {
      throwIfStopped()
      const nextResult = await raceStopped(
        Promise.resolve(iterator.next()),
      )
      throwIfStopped()
      if (nextResult.done === true) {
        throw new Error(
          `WebM video encoding expected ${timing.frameCount} frames but received ${index}.`,
        )
      }
      const source = nextResult.value
      if (
        source === null ||
        typeof source !== 'object' ||
        !(source.rgba instanceof Uint8Array)
      ) {
        throw new TypeError(
          `WebM video frame ${index} must provide an RGBA Uint8Array.`,
        )
      }
      if (source.width !== width || source.height !== height) {
        throw new RangeError(
          `WebM video frame ${index} is ${source.width} x ${source.height}; expected ${width} x ${height}.`,
        )
      }
      if (source.rgba.length !== width * height * 4) {
        throw new RangeError(
          `WebM video frame ${index} RGBA length ${source.rgba.length} does not match ${width} x ${height}.`,
        )
      }

      let queued = encoderQueueSize(encoder)
      maxEncodeQueueSize = Math.max(maxEncodeQueueSize, queued)
      if (queued >= maxQueueSize) {
        await flushEncoder(encoder)
        throwIfStopped()
        queued = encoderQueueSize(encoder)
      }
      if (queued >= maxQueueSize) {
        throw new Error(
          `WebCodecs encoder queue did not drain below ${maxQueueSize}.`,
        )
      }

      const timestampMs = timing.timestampsMs[index]
      const durationMs = timing.durationsMs[index]
      const composited = compositeOpaqueRgba(
        source.rgba,
        width,
        height,
        background,
      )
      let videoFrame: WebmVideoFrameInstance | null = null
      try {
        videoFrame = new FrameConstructor(composited, {
          format: 'RGBA',
          codedWidth: width,
          codedHeight: height,
          timestamp: timestampMs * 1000,
          duration: durationMs * 1000,
        })
        createdVideoFrames += 1
        encoder.encode(videoFrame, {
          keyFrame: index % keyframeInterval === 0,
        })
        maxEncodeQueueSize = Math.max(
          maxEncodeQueueSize,
          encoderQueueSize(encoder),
        )
      } finally {
        if (videoFrame !== null) {
          try {
            videoFrame.close()
          } finally {
            releasedVideoFrames += 1
          }
        }
      }
      throwIfStopped()
      options.onProgress?.(index + 1, timing.frameCount)
      throwIfStopped()
    }

    const extra = await raceStopped(Promise.resolve(iterator.next()))
    throwIfStopped()
    if (extra.done !== true) {
      throw new Error(
        `WebM video encoding received more frames than the ${timing.frameCount} schedule samples.`,
      )
    }
    await flushEncoder(encoder)
    throwIfStopped()

    if (chunkMap.size !== timing.frameCount) {
      const missing = timing.timestampsMs.find(
        (ms) => !chunkMap.has(ms * 1000),
      )
      throw new Error(
        `WebCodecs encoder produced ${chunkMap.size} of ${timing.frameCount} chunks` +
          (missing === undefined
            ? '.'
            : ` (missing timestamp ${missing} ms).`),
      )
    }
    const orderedFrames: WebmMuxFrame[] = timing.timestampsMs.map(
      (timestampMs) => {
        const chunk = chunkMap.get(timestampMs * 1000)
        if (chunk === undefined) {
          throw new Error(
            `WebCodecs encoder did not produce a chunk for timestamp ${timestampMs} ms.`,
          )
        }
        return {
          data: chunk.data,
          timestampMs,
          keyframe: chunk.keyframe,
        }
      },
    )
    if (orderedFrames[0]?.keyframe !== true) {
      throw new Error(
        'WebCodecs encoder did not produce a keyframe for the first frame; missing keyframe.',
      )
    }
    const file = muxWebmVideo(
      {
        codec: selectedCodec,
        width,
        height,
        effectiveFps,
        durationSeconds: options.schedule.clock.durationSeconds,
        maxFrames,
        maxEncodedBytes,
      },
      orderedFrames,
    )
    outputBytes = file.length
    outcome = 'completed'
    return file
  } catch (error) {
    const normalized = toError(error, 'WebM video encoding failed.')
    outcome =
      normalized.name === 'AbortError' || isAborted()
        ? 'cancelled'
        : 'failed'
    throw normalized
  } finally {
    acceptingOutput = false
    removeAbortListener()
    closeEncoder()
    if (iterator !== null && typeof iterator.return === 'function') {
      try {
        await iterator.return()
      } catch {
        // Iterator cleanup is best-effort after the outcome is decided.
      }
    }
    for (const chunk of chunkMap.values()) {
      if (outcome !== 'completed') {
        chunk.data.fill(0)
      }
    }
    const receivedChunks = chunkMap.size
    chunkMap.clear()
    try {
      options.onMetrics?.({
        codec: selectedCodec,
        width,
        height,
        frameCount: timing.frameCount,
        createdVideoFrames,
        releasedVideoFrames,
        maxEncodeQueueSize,
        flushCount,
        encodedChunks: receivedChunks,
        encodedBytes,
        outputBytes,
        outcome,
      })
    } catch {
      // Metrics reporting must never replace the encode outcome.
    }
  }
}

// ---------------------------------------------------------------------------
// Save metadata and filename helper (UI/save integration arrives separately)
// ---------------------------------------------------------------------------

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

/** Sanitized `<project>-<clip>.webm` save/preview filename. */
export function webmVideoFileName(
  projectName: string,
  clipName: string,
): string {
  const project = sanitizeBase(projectName, 'project')
  const clip = sanitizeBase(clipName, 'clip')
  const combined = `${project}-${clip}`.slice(0, 80).trim()
  return `${combined.length > 0 ? combined : 'project-clip'}${WEBM_VIDEO_EXTENSION}`
}
