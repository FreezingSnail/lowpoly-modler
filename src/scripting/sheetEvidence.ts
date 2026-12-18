/**
 * Bounded per-sheet color/normal evidence for `surface-analysis` (4m0.5).
 *
 * Digests hash canonical dimensions plus decoded bytes separately for color
 * and normal data:
 *   color  -> "surface-sheet-color:v1\0<width>x<height>\0" + decoded RGBA
 *   normal -> "surface-sheet-normal:v1\0<width>x<height>\0" + decoded bytes
 *
 * Normal PNG layers are decoded through the shared normal-map decoder, which
 * canonicalizes RGB and RGBA sources to opaque RGBA so equal decoded images
 * with different encodings/source bytes share one digest. Height layers use
 * their decoded single-channel grayscale bytes. Digests are lowercase hex
 * SHA-256 integrity fingerprints, not security hashes; raw bytes never leave
 * the measurement helpers.
 */
import type { ProjectDocument, TextureNormalMap, TextureRecord } from '../editor/document'
import { decodeHeightMapPng } from '../paint/heightMap'
import { decodeNormalMapPng } from '../paint/normalMap'

/** Bounded FIFO component cache size (color and normal entries summed). */
export const MAX_SHEET_EVIDENCE_CACHE_ENTRIES = 128

export interface SheetTexelStats {
  texelCount: number
  channelCount: number
  channelMin: number[]
  channelMax: number[]
  channelMean: number[]
  nonzeroTexelCount: number
  fullAlphaTexelCount: number | null
  transparentAlphaTexelCount: number | null
}

export interface ColorSheetEvidenceData {
  digest: string
  width: number
  height: number
  texels: SheetTexelStats
}

export interface NormalSheetEvidenceData {
  digest: string
  width: number
  height: number
  texels: SheetTexelStats
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]

/** Streaming SHA-256 over raw byte parts (lowercase hex output). */
class Sha256 {
  private state = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]
  private readonly block = new Uint8Array(64)
  private blockLength = 0
  private totalLength = 0
  private readonly words = new Array<number>(64).fill(0)

  update(data: Uint8Array): void {
    this.totalLength += data.length
    let offset = 0
    if (this.blockLength > 0) {
      const take = Math.min(64 - this.blockLength, data.length)
      this.block.set(data.subarray(0, take), this.blockLength)
      this.blockLength += take
      offset = take
      if (this.blockLength === 64) {
        this.processBlock(this.block, 0)
        this.blockLength = 0
      }
    }
    while (offset + 64 <= data.length) {
      this.processBlock(data, offset)
      offset += 64
    }
    if (offset < data.length) {
      this.block.set(data.subarray(offset), 0)
      this.blockLength = data.length - offset
    }
  }

  digestHex(): string {
    const bitLength = this.totalLength * 8
    const padLength = ((this.blockLength + 9 + 63) >> 6) << 6
    const pad = new Uint8Array(padLength)
    pad.set(this.block.subarray(0, this.blockLength))
    pad[this.blockLength] = 0x80
    const view = new DataView(pad.buffer, pad.byteOffset, pad.byteLength)
    view.setUint32(padLength - 8, Math.floor(bitLength / 0x100000000))
    view.setUint32(padLength - 4, bitLength >>> 0)
    for (let offset = 0; offset < padLength; offset += 64) {
      this.processBlock(pad, offset)
    }
    return this.state
      .map((value) => (value >>> 0).toString(16).padStart(8, '0'))
      .join('')
  }

  private processBlock(bytes: Uint8Array, offset: number): void {
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset, 64)
    const w = this.words
    for (let index = 0; index < 16; index += 1) {
      w[index] = view.getUint32(index * 4)
    }
    const rotr = (value: number, shift: number) =>
      (value >>> shift) | (value << (32 - shift))
    for (let index = 16; index < 64; index += 1) {
      const previous15 = w[index - 15]!
      const previous2 = w[index - 2]!
      const s0 = rotr(previous15, 7) ^ rotr(previous15, 18) ^ (previous15 >>> 3)
      const s1 = rotr(previous2, 17) ^ rotr(previous2, 19) ^ (previous2 >>> 10)
      w[index] = (w[index - 16]! + s0 + w[index - 7]! + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, h] = this.state
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotr(e!, 6) ^ rotr(e!, 11) ^ rotr(e!, 25)
      const ch = (e! & f!) ^ (~e! & g!)
      const temp1 = (h! + s1 + ch + SHA256_K[index]! + w[index]!) >>> 0
      const s0 = rotr(a!, 2) ^ rotr(a!, 13) ^ rotr(a!, 22)
      const maj = (a! & b!) ^ (a! & c!) ^ (b! & c!)
      const temp2 = (s0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d! + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    this.state[0] = (this.state[0]! + a!) >>> 0
    this.state[1] = (this.state[1]! + b!) >>> 0
    this.state[2] = (this.state[2]! + c!) >>> 0
    this.state[3] = (this.state[3]! + d!) >>> 0
    this.state[4] = (this.state[4]! + e!) >>> 0
    this.state[5] = (this.state[5]! + f!) >>> 0
    this.state[6] = (this.state[6]! + g!) >>> 0
    this.state[7] = (this.state[7]! + h!) >>> 0
  }
}

function hashCanonical(
  domain: 'color' | 'normal',
  width: number,
  height: number,
  bytes: Uint8Array,
): string {
  const header = `surface-sheet-${domain}:v1\0${width}x${height}\0`
  const digest = new Sha256()
  digest.update(new TextEncoder().encode(header))
  digest.update(bytes)
  return digest.digestHex()
}

function roundStat(value: number): number {
  const rounded = Math.round(value * 1_000_000) / 1_000_000
  return rounded === 0 ? 0 : rounded
}

/** Exact counts and per-channel byte ranges over decoded texel bytes. */
export function texelStatistics(
  bytes: Uint8Array,
  texelCount: number,
  channelCount: number,
): SheetTexelStats {
  const min = new Array<number>(channelCount).fill(255)
  const max = new Array<number>(channelCount).fill(0)
  const sums = new Array<number>(channelCount).fill(0)
  let nonzeroTexelCount = 0
  let fullAlphaTexelCount: number | null = channelCount === 4 ? 0 : null
  let transparentAlphaTexelCount: number | null = channelCount === 4 ? 0 : null
  for (let texel = 0; texel < texelCount; texel += 1) {
    let anyNonzero = false
    const base = texel * channelCount
    for (let channel = 0; channel < channelCount; channel += 1) {
      const value = bytes[base + channel]!
      if (value < min[channel]!) min[channel] = value
      if (value > max[channel]!) max[channel] = value
      sums[channel] = sums[channel]! + value
      if (value !== 0) anyNonzero = true
    }
    if (anyNonzero) nonzeroTexelCount += 1
    if (channelCount === 4) {
      const alpha = bytes[base + 3]!
      if (alpha === 255) fullAlphaTexelCount = (fullAlphaTexelCount ?? 0) + 1
      if (alpha === 0) transparentAlphaTexelCount = (transparentAlphaTexelCount ?? 0) + 1
    }
  }
  return {
    texelCount,
    channelCount,
    channelMin: min,
    channelMax: max,
    channelMean: sums.map((sum) =>
      texelCount > 0 ? roundStat(sum / texelCount) : 0,
    ),
    nonzeroTexelCount,
    fullAlphaTexelCount,
    transparentAlphaTexelCount,
  }
}

export function cloneTexelStatistics(stats: SheetTexelStats): SheetTexelStats {
  return {
    texelCount: stats.texelCount,
    channelCount: stats.channelCount,
    channelMin: [...stats.channelMin],
    channelMax: [...stats.channelMax],
    channelMean: [...stats.channelMean],
    nonzeroTexelCount: stats.nonzeroTexelCount,
    fullAlphaTexelCount: stats.fullAlphaTexelCount,
    transparentAlphaTexelCount: stats.transparentAlphaTexelCount,
  }
}

/** Expected decoded byte count for one sheet's color and normal data. */
export function expectedSheetDecodedBytes(
  texture: Pick<TextureRecord, 'width' | 'height' | 'normalMap'>,
): { colorBytes: number; normalBytes: number } {
  const pixels = texture.width * texture.height
  const layer = texture.normalMap
  const colorBytes = pixels * 4
  const normalBytes =
    layer === undefined
      ? 0
      : layer.kind === 'height'
        ? pixels
        : pixels * 4
  return { colorBytes, normalBytes }
}

/** Decode + digest one sheet's raw RGBA color bytes. */
export function measureColorSheetEvidence(
  width: number,
  height: number,
  pixels: Uint8Array,
): ColorSheetEvidenceData {
  const expectedLength = width * height * 4
  if (pixels.length !== expectedLength) {
    throw new Error(
      `invalid color bytes: expected ${expectedLength} decoded RGBA bytes, received ${pixels.length}`,
    )
  }
  return {
    digest: hashCanonical('color', width, height, pixels),
    width,
    height,
    texels: texelStatistics(pixels, width * height, 4),
  }
}

/**
 * Decode + digest one sheet's stored normal layer bytes. PNG layers decode
 * through the shared normal-map decoder (RGB/RGBA canonicalized to opaque
 * RGBA); height layers decode to single-channel grayscale bytes.
 */
export function measureNormalSheetEvidence(
  layer: TextureNormalMap,
  width: number,
  height: number,
): NormalSheetEvidenceData {
  if (layer.kind === 'height') {
    const decoded = decodeHeightMapPng(layer.sourceBytes, { width, height })
    return {
      digest: hashCanonical('normal', decoded.width, decoded.height, decoded.pixels),
      width: decoded.width,
      height: decoded.height,
      texels: texelStatistics(
        decoded.pixels,
        decoded.width * decoded.height,
        1,
      ),
    }
  }
  const decoded = decodeNormalMapPng(layer.sourceBytes, { width, height })
  return {
    digest: hashCanonical('normal', decoded.width, decoded.height, decoded.pixels),
    width: decoded.width,
    height: decoded.height,
    texels: texelStatistics(
      decoded.pixels,
      decoded.width * decoded.height,
      4,
    ),
  }
}

/**
 * Per-API sheet-evidence cache: entries are keyed on project generation plus
 * immutable committed buffer identity/dimensions (pixels and normal source
 * bytes are replaced, never mutated, on edits). The cache holds only digest
 * statistics, never raw bytes, and is explicitly cleared after edits, undo,
 * project replacement and grant loss.
 */
export class SheetEvidenceCache {
  private colorEntries = new Map<string, ColorSheetEvidenceData>()
  private normalEntries = new Map<string, NormalSheetEvidenceData>()
  private bufferIds = new WeakMap<Uint8Array, number>()
  private nextBufferId = 1
  private generationToken: string | null = null
  private revision: number | null = null
  private document: ProjectDocument | null = null

  prepare(
    generationToken: string,
    revision: number,
    document: ProjectDocument,
  ): void {
    if (
      this.generationToken !== generationToken
      || this.revision !== revision
      || this.document !== document
    ) {
      this.clear()
      this.generationToken = generationToken
      this.revision = revision
      this.document = document
    }
  }

  clear(): void {
    this.colorEntries.clear()
    this.normalEntries.clear()
    this.generationToken = null
    this.revision = null
    this.document = null
  }

  get size(): number {
    return this.colorEntries.size + this.normalEntries.size
  }

  contentIdentity(bytes: Uint8Array): number {
    let id = this.bufferIds.get(bytes)
    if (id === undefined) {
      id = this.nextBufferId
      this.nextBufferId += 1
      this.bufferIds.set(bytes, id)
    }
    return id
  }

  getColor(key: string): ColorSheetEvidenceData | undefined {
    return this.colorEntries.get(key)
  }

  setColor(key: string, data: ColorSheetEvidenceData): void {
    this.evictIfNeeded()
    this.colorEntries.set(key, data)
  }

  getNormal(key: string): NormalSheetEvidenceData | undefined {
    return this.normalEntries.get(key)
  }

  setNormal(key: string, data: NormalSheetEvidenceData): void {
    this.evictIfNeeded()
    this.normalEntries.set(key, data)
  }

  private evictIfNeeded(): void {
    while (this.size >= MAX_SHEET_EVIDENCE_CACHE_ENTRIES) {
      if (this.colorEntries.size > 0) {
        const oldest = this.colorEntries.keys().next().value
        if (oldest !== undefined) this.colorEntries.delete(oldest)
      } else if (this.normalEntries.size > 0) {
        const oldest = this.normalEntries.keys().next().value
        if (oldest !== undefined) this.normalEntries.delete(oldest)
      } else {
        break
      }
    }
  }
}
