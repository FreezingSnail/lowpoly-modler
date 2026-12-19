/**
 * GIF89a encoder written for this project (no third-party encoder code).
 *
 * Format choices, deliberately conservative for decoders:
 *
 * - One global color table built once from an aggregate sample of every
 *   captured frame, so colors never shift between frames (no flicker).
 *   Exact palettes are used when the sampled frames contain at most 256
 *   colors (the common low-poly case); otherwise a deterministic median-cut
 *   quantizer reduces to 256 (255 + transparent index when transparent).
 * - Binary transparency: pixels with alpha below `GIF_ALPHA_THRESHOLD`
 *   (128) become the reserved transparent palette index 0; pixels at or
 *   above it are opaque. Opaque output instead alpha-composites every pixel
 *   onto the selected solid background color.
 * - Disposal method 2 (restore to background) on every frame. Each frame is
 *   full-size, so restoring between frames guarantees a moving part leaves
 *   no trail in either transparent or opaque output.
 * - `NETSCAPE2.0` infinite-loop extension only when repeat is enabled;
 *   play-once output omits repetition metadata entirely.
 *
 * Threading: this module stays the canonical synchronous encoder. The GIF
 * pipeline runs it in a bundled module worker (`gifEncoder.worker.ts` /
 * `gifEncoderWorker.ts`) with bounded outstanding frames, ordered
 * acknowledgments and owned transferred RGBA buffers; hosts without Workers
 * (or explicit main-thread callers) run the same `StreamingGifEncoder` here
 * with an abort check and macrotask yield between frames. Both paths produce
 * byte-identical output. Cancellation is honored between frames and all
 * pixel buffers are caller-owned and released by the caller.
 */

export interface GifRgbaFrame {
  readonly rgba: Uint8Array
  readonly width: number
  readonly height: number
  /** Delay in GIF centiseconds (from the planner schedule). */
  readonly delayCs: number
}

/** Explicit alpha policy: binary transparency or opaque composition. */
export type GifAlphaPolicy = 'binary' | 'composite'

/** Global palette budget bounds (including the transparency slot). */
export const GIF_PALETTE_MIN_COLORS = 2
export const GIF_PALETTE_MAX_COLORS = 256

export interface GifEncodeOptions {
  /** Emit NETSCAPE2.0 infinite-loop metadata. */
  readonly repeat?: boolean
  /** Reserve palette index 0 for binary transparency. */
  readonly transparent?: boolean
  /** Solid background RGB for opaque compositing (required when opaque). */
  readonly background?: readonly [number, number, number]
  /**
   * Global palette color budget, 2..256 including the transparency slot.
   * Defaults to 256 (the legacy full palette).
   */
  readonly paletteColors?: number
  /**
   * Apply deterministic image-space ordered dithering when the global palette
   * is quantized (not when every sampled color fits exactly). Defaults false.
   * Separate from authored lighting grain.
   */
  readonly dither?: boolean
  /**
   * Explicit alpha policy. `binary` becomes transparent at alpha < 128 and
   * opaque otherwise; `composite` blends every pixel onto `background`.
   * Omitted derives from the legacy `transparent` option.
   */
  readonly alphaPolicy?: GifAlphaPolicy
  /**
   * Combine consecutive visually identical frames by adding their delays
   * (up to the 16-bit GIF delay field). Defaults false (legacy one frame per
   * captured frame).
   */
  readonly combineIdenticalFrames?: boolean
  readonly signal?: AbortSignal
  readonly onFrameEncoded?: (completedFrames: number, totalFrames: number) => void
}

/** Alpha below this value is transparent; at or above it is opaque. */
export const GIF_ALPHA_THRESHOLD = 128

/** Disposal method used by every frame: restore to background. */
export const GIF_DISPOSAL_METHOD = 2

/** Deterministic 4×4 Bayer thresholds for image-space ordered dithering. */
export const GIF_ORDERED_DITHER_BAYER: readonly (readonly number[])[] = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
]

const LZW_TABLE_LIMIT = 4096

function resolveAlphaPolicy(options: GifEncodeOptions): boolean {
  const policy = options.alphaPolicy
  if (policy !== undefined) {
    if (policy !== 'binary' && policy !== 'composite') {
      throw new Error(
        `GIF alpha policy must be binary or composite; received ${String(policy)}.`,
      )
    }
    const expectedTransparent = policy === 'binary'
    if (
      options.transparent !== undefined &&
      options.transparent !== expectedTransparent
    ) {
      throw new Error(
        `GIF alpha policy "${policy}" conflicts with transparent=${String(options.transparent)}.`,
      )
    }
    return expectedTransparent
  }
  return options.transparent ?? false
}

function resolvePaletteBudget(options: GifEncodeOptions): number {
  const value = options.paletteColors ?? GIF_PALETTE_MAX_COLORS
  if (
    !Number.isSafeInteger(value) ||
    value < GIF_PALETTE_MIN_COLORS ||
    value > GIF_PALETTE_MAX_COLORS
  ) {
    throw new RangeError(
      `GIF palette budget must be an integer from ${GIF_PALETTE_MIN_COLORS} to ${GIF_PALETTE_MAX_COLORS} colors; received ${value}.`,
    )
  }
  return value
}

/** Strength of ordered dithering per palette budget (deterministic). */
function orderedDitherStrength(paletteColors: number): number {
  return Math.max(8, Math.min(48, Math.round(2048 / paletteColors)))
}

/**
 * Perturb one RGB key by the Bayer threshold at image-space (x, y). Applied
 * only on the quantized palette path; exact palettes keep authored colors.
 */
function orderedDitherKey(
  key: number,
  x: number,
  y: number,
  paletteColors: number,
): number {
  const threshold =
    (GIF_ORDERED_DITHER_BAYER[y & 3][x & 3] + 0.5) / 16 - 0.5
  const delta = threshold * orderedDitherStrength(paletteColors)
  const clamp = (value: number): number =>
    Math.max(0, Math.min(255, Math.round(value)))
  const r = clamp(((key >> 16) & 0xff) + delta)
  const g = clamp(((key >> 8) & 0xff) + delta)
  const b = clamp((key & 0xff) + delta)
  return (r << 16) | (g << 8) | b
}

function abortError(): Error {
  const error = new Error('GIF encoding cancelled.')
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

function validateFrameDimensions(
  frame: GifRgbaFrame,
  width: number,
  height: number,
): void {
  if (frame.width !== width || frame.height !== height) {
    throw new Error('All GIF frames must share the same dimensions.')
  }
  if (frame.rgba.length !== width * height * 4) {
    throw new RangeError(
      `RGBA buffer length ${frame.rgba.length} does not match ${width} x ${height}.`,
    )
  }
  if (!Number.isInteger(frame.delayCs) || frame.delayCs < 0 || frame.delayCs > 65535) {
    throw new RangeError(`GIF frame delay must be from 0 to 65535 centiseconds; received ${frame.delayCs}.`)
  }
}

function validateFrames(frames: readonly GifRgbaFrame[]): { width: number; height: number } {
  if (frames.length === 0) {
    throw new Error('Cannot encode a GIF without frames.')
  }
  const { width, height } = frames[0]
  if (!Number.isInteger(width) || width < 1 || width > 65535) {
    throw new RangeError(`GIF width must be from 1 to 65535; received ${width}.`)
  }
  if (!Number.isInteger(height) || height < 1 || height > 65535) {
    throw new RangeError(`GIF height must be from 1 to 65535; received ${height}.`)
  }
  for (const frame of frames) {
    validateFrameDimensions(frame, width, height)
  }
  return { width, height }
}

/** Composited opaque RGB color key (0xRRGGBB), or -1 for transparent. */
function colorKeyAt(
  rgba: Uint8Array,
  pixelIndex: number,
  transparent: boolean,
  background: readonly [number, number, number] | undefined,
): number {
  const offset = pixelIndex * 4
  const alpha = rgba[offset + 3]
  if (transparent) {
    if (alpha < GIF_ALPHA_THRESHOLD) {
      return -1
    }
    return (rgba[offset] << 16) | (rgba[offset + 1] << 8) | rgba[offset + 2]
  }
  const bg = background ?? [0, 0, 0]
  const a = alpha / 255
  const inverse = 1 - a
  const r = Math.round(rgba[offset] * a + bg[0] * inverse)
  const g = Math.round(rgba[offset + 1] * a + bg[1] * inverse)
  const b = Math.round(rgba[offset + 2] * a + bg[2] * inverse)
  return (r << 16) | (g << 8) | b
}

interface PaletteBox {
  entries: Array<{ key: number; count: number }>
}

function channelOf(key: number, channel: number): number {
  return (key >> (16 - channel * 8)) & 0xff
}

function boxRange(box: PaletteBox, channel: number): number {
  let min = 255
  let max = 0
  for (const entry of box.entries) {
    const value = channelOf(entry.key, channel)
    if (value < min) min = value
    if (value > max) max = value
  }
  return max - min
}

function boxPopulation(box: PaletteBox): number {
  return box.entries.reduce((sum, entry) => sum + entry.count, 0)
}

/** Deterministic median-cut reduction to at most `limit` palette colors. */
function medianCutColors(
  histogram: ReadonlyMap<number, number>,
  limit: number,
): number[] {
  const boxes: PaletteBox[] = [
    {
      entries: [...histogram.entries()].map(([key, count]) => ({ key, count })),
    },
  ]

  while (boxes.length < limit) {
    let bestIndex = -1
    let bestScore = -1
    let bestChannel = 0
    for (let index = 0; index < boxes.length; index += 1) {
      const box = boxes[index]
      if (box.entries.length < 2) {
        continue
      }
      let channel = 0
      let range = -1
      for (let candidate = 0; candidate < 3; candidate += 1) {
        const candidateRange = boxRange(box, candidate)
        if (candidateRange > range) {
          range = candidateRange
          channel = candidate
        }
      }
      const score = boxPopulation(box) * range
      if (score > bestScore) {
        bestScore = score
        bestIndex = index
        bestChannel = channel
      }
    }
    if (bestIndex < 0) {
      break
    }

    const box = boxes[bestIndex]
    box.entries.sort((left, right) => {
      const byChannel = channelOf(left.key, bestChannel) - channelOf(right.key, bestChannel)
      return byChannel !== 0 ? byChannel : left.key - right.key
    })
    const total = boxPopulation(box)
    let accumulated = 0
    let splitAt = box.entries.length - 1
    for (let index = 0; index < box.entries.length - 1; index += 1) {
      accumulated += box.entries[index].count
      if (accumulated >= total / 2) {
        splitAt = index + 1
        break
      }
    }
    const right: PaletteBox = { entries: box.entries.slice(splitAt) }
    box.entries = box.entries.slice(0, splitAt)
    boxes.splice(bestIndex + 1, 0, right)
  }

  return boxes.map((box) => {
    let r = 0
    let g = 0
    let b = 0
    let total = 0
    for (const entry of box.entries) {
      r += channelOf(entry.key, 0) * entry.count
      g += channelOf(entry.key, 1) * entry.count
      b += channelOf(entry.key, 2) * entry.count
      total += entry.count
    }
    if (total === 0) {
      return 0
    }
    return (
      (Math.round(r / total) << 16) |
      (Math.round(g / total) << 8) |
      Math.round(b / total)
    )
  })
}

interface BuiltPalette {
  /** RGB triples in palette order; index 0 is transparent when transparent. */
  readonly colors: readonly (readonly [number, number, number])[]
  readonly transparentIndex: number
  /** Exact color key -> palette index (exact-palette path). */
  readonly exactIndexByKey: ReadonlyMap<number, number>
  /** Nearest-color cache over quantized colors (median-cut path). */
  readonly nearestCache: Map<number, number>
  readonly transparent: boolean
  readonly background?: readonly [number, number, number]
  /** Requested global palette color budget (including transparency slot). */
  readonly paletteColors: number
  /** Ordered image-space dithering applies on the quantized path only. */
  readonly dither: boolean
}

function buildPalette(
  frames: readonly GifRgbaFrame[],
  width: number,
  height: number,
  options: GifEncodeOptions,
): BuiltPalette {
  const transparent = resolveAlphaPolicy(options)
  const paletteColors = resolvePaletteBudget(options)
  const dither = options.dither === true
  const background = options.background
  if (!transparent && background === undefined) {
    throw new Error('Opaque GIF encoding requires a solid background color.')
  }
  const maxColors = transparent
    ? Math.max(1, paletteColors - 1)
    : paletteColors
  const pixelsPerFrame = width * height
  const totalPixels = pixelsPerFrame * frames.length
  // Deterministic aggregate sample of at most ~64k pixels across all frames.
  const stride = Math.max(1, Math.ceil(totalPixels / 65536))

  const histogram = new Map<number, number>()
  for (const frame of frames) {
    throwIfAborted(options.signal)
    for (let pixel = 0; pixel < pixelsPerFrame; pixel += stride) {
      const key = colorKeyAt(frame.rgba, pixel, transparent, background)
      if (key < 0) {
        continue
      }
      histogram.set(key, (histogram.get(key) ?? 0) + 1)
    }
  }
  const colors: Array<readonly [number, number, number]> = []
  if (transparent) {
    colors.push([0, 0, 0])
  }
  const exactIndexByKey = new Map<number, number>()

  if (histogram.size <= maxColors) {
    const sorted = [...histogram.entries()].sort((left, right) => {
      return right[1] - left[1] || left[0] - right[0]
    })
    for (const [key] of sorted) {
      exactIndexByKey.set(key, colors.length)
      colors.push([
        (key >> 16) & 0xff,
        (key >> 8) & 0xff,
        key & 0xff,
      ])
    }
  } else {
    for (const key of medianCutColors(histogram, maxColors)) {
      colors.push([(key >> 16) & 0xff, (key >> 8) & 0xff, key & 0xff])
    }
  }

  if (transparent && histogram.size === 0) {
    // Fully transparent animation: palette is just the transparent entry.
  }

  return {
    colors,
    transparentIndex: transparent ? 0 : -1,
    exactIndexByKey,
    nearestCache: new Map(),
    transparent,
    ...(background === undefined ? {} : { background }),
    paletteColors,
    dither,
  }
}

function nearestIndex(palette: BuiltPalette, key: number): number {
  const cached = palette.nearestCache.get(key)
  if (cached !== undefined) {
    return cached
  }
  const r = (key >> 16) & 0xff
  const g = (key >> 8) & 0xff
  const b = key & 0xff
  let bestIndex = palette.transparent ? 1 : 0
  let bestDistance = Number.POSITIVE_INFINITY
  for (let index = palette.transparent ? 1 : 0; index < palette.colors.length; index += 1) {
    const color = palette.colors[index]
    const dr = r - color[0]
    const dg = g - color[1]
    const db = b - color[2]
    const distance = dr * dr + dg * dg + db * db
    if (distance < bestDistance) {
      bestDistance = distance
      bestIndex = index
    }
  }
  if (palette.colors.length === 0 || (palette.transparent && palette.colors.length === 1)) {
    bestIndex = palette.transparentIndex
  }
  palette.nearestCache.set(key, bestIndex)
  return bestIndex
}

function mapFrameToIndices(
  frame: GifRgbaFrame,
  palette: BuiltPalette,
): Uint8Array {
  const pixelCount = frame.width * frame.height
  const indices = new Uint8Array(pixelCount)
  const exact = palette.exactIndexByKey.size > 0
  const applyDither = palette.dither && !exact
  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const key = colorKeyAt(frame.rgba, pixel, palette.transparent, palette.background)
    if (key < 0) {
      indices[pixel] = palette.transparentIndex
    } else if (exact) {
      const index = palette.exactIndexByKey.get(key)
      indices[pixel] = index === undefined ? nearestIndex(palette, key) : index
    } else if (applyDither) {
      const x = pixel % frame.width
      const y = (pixel - x) / frame.width
      const perturbed = orderedDitherKey(key, x, y, palette.paletteColors)
      indices[pixel] = nearestIndex(palette, perturbed)
    } else {
      indices[pixel] = nearestIndex(palette, key)
    }
  }
  return indices
}

/**
 * GIF LZW compression of one frame's palette indices.
 *
 * Code width is governed by a simulation of the decoder's dictionary: a
 * decoder adds an entry one code later than the encoder assigns it, so the
 * width grows only after the decoder has added the entry whose code equals
 * the current width limit. Emitting with the encoder-side assignment time
 * would desynchronize by one code at every width boundary.
 */
function lzwEncode(indices: Uint8Array, minCodeSize: number): Uint8Array {
  const clearCode = 1 << minCodeSize
  const eoiCode = clearCode + 1
  const bytes: number[] = []
  let accumulator = 0
  let accumulatorBits = 0
  let codeSize = minCodeSize + 1
  let nextCode = eoiCode + 1
  let dictionary = new Map<number, number>()
  // Decoder-side simulation: next code the decoder will assign, and whether
  // a data code has been emitted since the last clear (the decoder adds its
  // first entry only when it reads the second code).
  let decoderNextCode = eoiCode + 1
  let havePreviousCode = false

  const pack = (code: number, width: number): void => {
    accumulator |= code << accumulatorBits
    accumulatorBits += width
    while (accumulatorBits >= 8) {
      bytes.push(accumulator & 0xff)
      accumulator >>= 8
      accumulatorBits -= 8
    }
  }

  const emitClear = (): void => {
    pack(clearCode, codeSize)
    dictionary = new Map()
    nextCode = eoiCode + 1
    decoderNextCode = eoiCode + 1
    codeSize = minCodeSize + 1
    havePreviousCode = false
  }

  const emitData = (code: number): void => {
    pack(code, codeSize)
    if (havePreviousCode) {
      const assigned = decoderNextCode
      decoderNextCode += 1
      // The decoder bumps its read width once its dictionary holds
      // `1 << codeSize` entries (next assigned code is that limit), which
      // is exactly when `assigned` reaches the limit minus one.
      if (assigned === (1 << codeSize) - 1 && codeSize < 12) {
        codeSize += 1
      }
    }
    havePreviousCode = true
  }

  emitClear()

  if (indices.length > 0) {
    let prefix = indices[0]
    for (let index = 1; index < indices.length; index += 1) {
      const pixel = indices[index]
      const key = (prefix << 8) | pixel
      const extended = dictionary.get(key)
      if (extended !== undefined) {
        prefix = extended
        continue
      }
      emitData(prefix)
      if (nextCode < LZW_TABLE_LIMIT) {
        dictionary.set(key, nextCode)
        nextCode += 1
      } else {
        emitClear()
      }
      prefix = pixel
    }
    emitData(prefix)
  }
  pack(eoiCode, codeSize)
  if (accumulatorBits > 0) {
    bytes.push(accumulator & 0xff)
  }
  return Uint8Array.from(bytes)
}

function paletteTableSize(colorCount: number): number {
  let size = 2
  while (size < colorCount) {
    size *= 2
  }
  return size
}

function minCodeSizeFor(colorCount: number): number {
  let bits = 1
  while ((1 << bits) < colorCount) {
    bits += 1
  }
  return Math.max(2, bits)
}

function headerBytes(
  width: number,
  height: number,
  palette: BuiltPalette,
  options: GifEncodeOptions,
): Uint8Array {
  const tableSize = paletteTableSize(Math.max(2, palette.colors.length))
  const sizeBits = Math.log2(tableSize) - 1
  const bytes: number[] = []

  // Header + logical screen descriptor.
  for (const char of 'GIF89a') {
    bytes.push(char.charCodeAt(0))
  }
  bytes.push(width & 0xff, (width >> 8) & 0xff, height & 0xff, (height >> 8) & 0xff)
  bytes.push(0x80 | (7 << 4) | sizeBits)

  let backgroundIndex = 0
  if (!palette.transparent && palette.background !== undefined) {
    const bgKey =
      (palette.background[0] << 16) |
      (palette.background[1] << 8) |
      palette.background[2]
    backgroundIndex =
      palette.exactIndexByKey.get(bgKey) ?? nearestIndex(palette, bgKey)
  }
  bytes.push(backgroundIndex, 0)

  // Global color table, padded with black.
  for (let index = 0; index < tableSize; index += 1) {
    const color = palette.colors[index] ?? [0, 0, 0]
    bytes.push(color[0], color[1], color[2])
  }

  if (options.repeat === true) {
    bytes.push(0x21, 0xff, 11)
    for (const char of 'NETSCAPE2.0') {
      bytes.push(char.charCodeAt(0))
    }
    bytes.push(3, 1, 0, 0, 0)
  }

  return Uint8Array.from(bytes)
}

function frameBytes(
  indices: Uint8Array,
  frame: GifRgbaFrame,
  palette: BuiltPalette,
): Uint8Array {
  const bytes: number[] = []
  // Graphic control extension.
  const packed = (GIF_DISPOSAL_METHOD << 2) | (palette.transparent ? 1 : 0)
  bytes.push(
    0x21, 0xf9, 4, packed,
    frame.delayCs & 0xff, (frame.delayCs >> 8) & 0xff,
    palette.transparent ? palette.transparentIndex : 0,
    0,
  )
  // Image descriptor (full frame, global color table).
  bytes.push(
    0x2c, 0, 0, 0, 0,
    frame.width & 0xff, (frame.width >> 8) & 0xff,
    frame.height & 0xff, (frame.height >> 8) & 0xff,
    0,
  )
  const minCodeSize = minCodeSizeFor(Math.max(2, palette.colors.length))
  bytes.push(minCodeSize)
  const compressed = lzwEncode(indices, minCodeSize)
  for (let offset = 0; offset < compressed.length; offset += 255) {
    const chunk = compressed.subarray(offset, offset + 255)
    bytes.push(chunk.length)
    for (const byte of chunk) {
      bytes.push(byte)
    }
  }
  bytes.push(0)
  return Uint8Array.from(bytes)
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

function sameIndices(left: Uint8Array, right: Uint8Array): boolean {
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

/**
 * Streaming GIF encoder for long exports.
 *
 * The palette is built once from caller-supplied sample frames (typically an
 * evenly spaced subset of the clip), then each captured frame is encoded to a
 * single chunk and its RGBA buffer can be released immediately. Consecutive
 * visually identical frames are combined by extending the previous chunk's
 * delay (up to the 16-bit delay limit), in which case `encodeFrame` returns an
 * empty chunk. With the same palette sample, the bytes produced by
 * `encodeFrame`/`finish` are identical to `encodeGifSync` over the same frames.
 */
export class StreamingGifEncoder {
  private readonly width: number
  private readonly height: number
  private readonly palette: BuiltPalette
  private readonly chunks: Uint8Array[]
  private readonly signal: AbortSignal | undefined
  private readonly combineIdenticalFrames: boolean
  private readonly headerChunk: Uint8Array
  private lastIndices: Uint8Array | null = null
  private lastChunk: Uint8Array | null = null
  private lastDelayCs = 0
  private frameChunkBytes = 0
  private finished = false

  constructor(
    paletteSampleFrames: readonly GifRgbaFrame[],
    options: GifEncodeOptions = {},
  ) {
    const { width, height } = validateFrames(paletteSampleFrames)
    throwIfAborted(options.signal)
    this.width = width
    this.height = height
    this.signal = options.signal
    this.combineIdenticalFrames = options.combineIdenticalFrames === true
    this.palette = buildPalette(paletteSampleFrames, width, height, options)
    this.headerChunk = headerBytes(width, height, this.palette, options)
    this.chunks = [this.headerChunk]
  }

  /** Header + global color table + optional loop extension byte length. */
  get headerByteLength(): number {
    return this.headerChunk.length
  }

  /** Compressed frame bytes emitted so far (excludes header and trailer). */
  get encodedFrameByteLength(): number {
    return this.frameChunkBytes
  }

  /**
   * Encode one captured frame and return its GIF chunk. Consecutive identical
   * frames extend the previous chunk's delay and return an empty chunk, or a
   * new chunk once the 16-bit delay limit would overflow.
   */
  encodeFrame(frame: GifRgbaFrame): Uint8Array {
    throwIfAborted(this.signal)
    if (this.finished) {
      throw new Error('GIF encoding has already finished.')
    }
    validateFrameDimensions(frame, this.width, this.height)
    const indices = mapFrameToIndices(frame, this.palette)
    if (
      this.combineIdenticalFrames &&
      this.lastIndices !== null &&
      this.lastChunk !== null &&
      this.lastDelayCs + frame.delayCs <= 65535 &&
      sameIndices(indices, this.lastIndices)
    ) {
      this.lastDelayCs += frame.delayCs
      this.lastChunk[4] = this.lastDelayCs & 0xff
      this.lastChunk[5] = (this.lastDelayCs >> 8) & 0xff
      return new Uint8Array(0)
    }
    const chunk = frameBytes(indices, frame, this.palette)
    this.chunks.push(chunk)
    this.frameChunkBytes += chunk.length
    if (this.combineIdenticalFrames) {
      this.lastIndices = indices
      this.lastChunk = chunk
      this.lastDelayCs = frame.delayCs
    }
    return chunk
  }

  /** Concatenate the header, every encoded frame and the trailer. */
  finish(): Uint8Array {
    throwIfAborted(this.signal)
    if (this.finished) {
      throw new Error('GIF encoding has already finished.')
    }
    this.finished = true
    this.chunks.push(Uint8Array.from([0x3b]))
    return concatBytes(this.chunks)
  }
}

/**
 * Encode captured RGBA frames synchronously. Checks the abort signal
 * between frames and reports progress after each frame.
 */
export function encodeGifSync(
  frames: readonly GifRgbaFrame[],
  options: GifEncodeOptions = {},
): Uint8Array {
  validateFrames(frames)
  const encoder = new StreamingGifEncoder(frames, options)
  for (let index = 0; index < frames.length; index += 1) {
    throwIfAborted(options.signal)
    encoder.encodeFrame(frames[index])
    options.onFrameEncoded?.(index + 1, frames.length)
  }
  throwIfAborted(options.signal)
  return encoder.finish()
}

/**
 * Async encoding entry point: identical bytes to `encodeGifSync`, but yields
 * to the event loop between frames so cancellation and UI updates stay
 * responsive on the main thread (see the threading note above).
 */
export async function encodeGif(
  frames: readonly GifRgbaFrame[],
  options: GifEncodeOptions = {},
): Promise<Uint8Array> {
  validateFrames(frames)
  const encoder = new StreamingGifEncoder(frames, options)
  for (let index = 0; index < frames.length; index += 1) {
    throwIfAborted(options.signal)
    encoder.encodeFrame(frames[index])
    options.onFrameEncoded?.(index + 1, frames.length)
    await nextTask()
  }
  throwIfAborted(options.signal)
  return encoder.finish()
}
