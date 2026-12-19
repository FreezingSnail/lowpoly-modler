/**
 * Versioned little-endian packed frames for the optional Rust/Wasm normal
 * bake executor (lowpoly-modler-a8h.11).
 *
 * Mirrors `src-tauri/crates/modler-normal-bake/src/lib.rs`:
 * - request magic `LPBN`, response magic `LPBR`, both version 1;
 * - bounded section lengths, checked stride/count checks and rejection of
 *   unknown versions, invalid UTF-8 and trailing bytes;
 * - inputs stay A4 packed jobs (stride-9 source triangles, stride-25
 *   ordered receiver pages, distance, supersample, gutter and usage flag).
 */

import {
  NORMAL_BAKE_DEFAULT_LIMITS,
  NORMAL_BAKE_RECEIVER_STRIDE,
  type NormalBakeErrorCode,
  type NormalBakeKernelRequest,
  type NormalBakeKernelResult,
  type NormalBakeLimits,
  type NormalBakePageStats,
} from './normalBakeKernel'

export const NORMAL_BAKE_PACKED_VERSION = 1
const REQUEST_MAGIC = [0x4c, 0x50, 0x42, 0x4e] // LPBN
const RESPONSE_MAGIC = [0x4c, 0x50, 0x42, 0x52] // LPBR
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })

class ByteWriter {
  private bytes: Uint8Array
  private view: DataView
  private offset = 0

  constructor(initial = 1024) {
    this.bytes = new Uint8Array(initial)
    this.view = new DataView(this.bytes.buffer)
  }

  private ensure(length: number): void {
    const needed = this.offset + length
    if (needed <= this.bytes.length) return
    let capacity = this.bytes.length
    while (capacity < needed) capacity *= 2
    const next = new Uint8Array(capacity)
    next.set(this.bytes.subarray(0, this.offset))
    this.bytes = next
    this.view = new DataView(this.bytes.buffer)
  }

  raw(bytes: Uint8Array): void {
    this.ensure(bytes.length)
    this.bytes.set(bytes, this.offset)
    this.offset += bytes.length
  }

  u8(value: number): void {
    this.ensure(1)
    this.view.setUint8(this.offset, value & 0xff)
    this.offset += 1
  }

  u32(value: number): void {
    this.ensure(4)
    this.view.setUint32(this.offset, value >>> 0, true)
    this.offset += 4
  }

  i32(value: number): void {
    this.ensure(4)
    this.view.setInt32(this.offset, value | 0, true)
    this.offset += 4
  }

  u64(value: number): void {
    this.ensure(8)
    this.view.setBigUint64(this.offset, BigInt(value), true)
    this.offset += 8
  }

  f64(value: number): void {
    this.ensure(8)
    this.view.setFloat64(this.offset, value, true)
    this.offset += 8
  }

  f32Array(values: Float32Array): void {
    this.ensure(values.length * 4)
    for (let i = 0; i < values.length; i += 1) {
      this.view.setFloat32(this.offset, values[i]!, true)
      this.offset += 4
    }
  }

  string(value: string): void {
    const encoded = textEncoder.encode(value)
    this.u32(encoded.length)
    this.raw(encoded)
  }

  finish(): Uint8Array {
    return this.bytes.slice(0, this.offset)
  }
}

class ByteReader {
  private readonly view: DataView
  private offset = 0

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  get remaining(): number {
    return this.bytes.length - this.offset
  }

  private take(length: number): number {
    if (length < 0 || length > this.remaining) {
      throw new Error(
        `Normal bake packed frame is truncated (need ${length} bytes, ${this.remaining} remain)`,
      )
    }
    const start = this.offset
    this.offset += length
    return start
  }

  u8(): number {
    return this.view.getUint8(this.take(1))
  }

  u32(): number {
    return this.view.getUint32(this.take(4), true)
  }

  i32(): number {
    return this.view.getInt32(this.take(4), true)
  }

  u64(): number {
    const value = this.view.getBigUint64(this.take(8), true)
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Normal bake packed frame count exceeds safe integer range')
    }
    return Number(value)
  }

  f64(): number {
    return this.view.getFloat64(this.take(8), true)
  }

  bytesSlice(length: number): Uint8Array {
    const start = this.take(length)
    return this.bytes.slice(start, start + length)
  }

  f32Array(count: number): Float32Array {
    const byteLength = count * 4
    const start = this.take(byteLength)
    const out = new Float32Array(count)
    for (let i = 0; i < count; i += 1) {
      out[i] = this.view.getFloat32(start + i * 4, true)
    }
    return out
  }

  string(): string {
    const length = this.u32()
    const start = this.take(length)
    try {
      return textDecoder.decode(this.bytes.subarray(start, start + length))
    } catch {
      throw new Error('Normal bake packed frame contains invalid UTF-8')
    }
  }

  finish(): void {
    if (this.remaining !== 0) {
      throw new Error(`Normal bake packed frame has ${this.remaining} trailing bytes`)
    }
  }
}

function validateRequestStructure(request: NormalBakeKernelRequest): void {
  if (request === null || typeof request !== 'object') {
    throw new Error('Normal bake request is malformed')
  }
  if (
    !(request.sourcePositions instanceof Float32Array) ||
    !(request.sourceNormals instanceof Float32Array)
  ) {
    throw new Error('Normal bake source arrays must be Float32Array')
  }
  if (request.sourcePositions.length % 9 !== 0) {
    throw new Error('Normal bake source positions length must be a multiple of 9')
  }
  if (!Array.isArray(request.pages)) {
    throw new Error('Normal bake needs at least one receiver page')
  }
  for (const page of request.pages) {
    if (!(page.triangles instanceof Float32Array)) {
      throw new Error('Normal bake receiver triangles must be Float32Array')
    }
    if (page.triangles.length % NORMAL_BAKE_RECEIVER_STRIDE !== 0) {
      throw new Error(
        `Normal bake page "${String(page.textureId)}" receiver triangles are malformed`,
      )
    }
  }
}

/** Pack an A4 normal-bake request into the shared versioned frame. */
export function packNormalBakeRequest(
  request: NormalBakeKernelRequest,
  limits: NormalBakeLimits = NORMAL_BAKE_DEFAULT_LIMITS,
): Uint8Array {
  validateRequestStructure(request)
  for (const key of Object.keys(limits) as Array<keyof NormalBakeLimits>) {
    const value = limits[key]
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(
        `Normal bake limit "${key}" must be a positive safe integer, received ${value}.`,
      )
    }
  }
  const writer = new ByteWriter(
    256 +
      request.sourcePositions.length * 8 +
      request.pages.reduce((sum, page) => sum + page.triangles.length * 4 + 64, 0),
  )
  writer.raw(Uint8Array.from(REQUEST_MAGIC))
  writer.u32(NORMAL_BAKE_PACKED_VERSION)
  writer.u32(request.reportSourceUsage === true ? 1 : 0)
  writer.f64(request.projectionDistance)
  writer.i32(request.supersample)
  writer.i32(request.gutter)
  writer.u64(limits.maxSourceTriangles)
  writer.u64(limits.maxReceiverTriangles)
  writer.u64(limits.maxOutputTexels)
  writer.u64(limits.maxSamples)
  writer.u64(limits.maxPages)
  writer.u32(request.sourcePositions.length / 9)
  writer.u64(request.sourcePositions.length)
  writer.u64(request.sourceNormals.length)
  writer.f32Array(request.sourcePositions)
  writer.f32Array(request.sourceNormals)
  writer.u32(request.pages.length)
  for (const page of request.pages) {
    writer.string(page.textureId)
    writer.i32(page.width)
    writer.i32(page.height)
    writer.u32(page.triangles.length / NORMAL_BAKE_RECEIVER_STRIDE)
    writer.u64(page.triangles.length)
    writer.f32Array(page.triangles)
  }
  return writer.finish()
}

function writeStats(writer: ByteWriter, stats: NormalBakePageStats): void {
  writer.string(stats.textureId)
  writer.i32(stats.width)
  writer.i32(stats.height)
  writer.u64(stats.receiverTriangles)
  writer.u64(stats.degenerateReceiverTriangles)
  writer.u64(stats.mappedTexels)
  writer.u64(stats.hitTexels)
  writer.u64(stats.missTexels)
  writer.u64(stats.gutterTexels)
  writer.u64(stats.conflictTexels)
  writer.u64(stats.equivalentOverlapTexels)
  writer.u64(stats.ambiguousSamples)
  writer.u64(stats.samples)
}

function readStats(reader: ByteReader): NormalBakePageStats {
  return {
    textureId: reader.string(),
    width: reader.i32(),
    height: reader.i32(),
    receiverTriangles: reader.u64(),
    degenerateReceiverTriangles: reader.u64(),
    mappedTexels: reader.u64(),
    hitTexels: reader.u64(),
    missTexels: reader.u64(),
    gutterTexels: reader.u64(),
    conflictTexels: reader.u64(),
    equivalentOverlapTexels: reader.u64(),
    ambiguousSamples: reader.u64(),
    samples: reader.u64(),
  }
}

export function unpackNormalBakeResponse(bytes: Uint8Array): NormalBakeKernelResult {
  const reader = new ByteReader(bytes)
  const magic = reader.bytesSlice(4)
  if (
    magic.length !== 4 ||
    magic[0] !== RESPONSE_MAGIC[0] ||
    magic[1] !== RESPONSE_MAGIC[1] ||
    magic[2] !== RESPONSE_MAGIC[2] ||
    magic[3] !== RESPONSE_MAGIC[3]
  ) {
    throw new Error('Normal bake packed response has an unknown magic')
  }
  const version = reader.u32()
  if (version !== NORMAL_BAKE_PACKED_VERSION) {
    throw new Error(
      `Normal bake packed response version ${version} is unsupported (expected ${NORMAL_BAKE_PACKED_VERSION})`,
    )
  }
  const status = reader.u8()
  let result: NormalBakeKernelResult
  if (status === 1) {
    const sourceTriangles = reader.u64()
    const sourceTrianglesUsed = reader.u64()
    const degenerateSourceTriangles = reader.u64()
    const ambiguousSamples = reader.u64()
    const pageCount = reader.u32()
    const pages: Array<{
      textureId: string
      width: number
      height: number
      pixels: Uint8ClampedArray
      stats: NormalBakePageStats
    }> = []
    for (let i = 0; i < pageCount; i += 1) {
      const textureId = reader.string()
      const width = reader.i32()
      const height = reader.i32()
      const pixelBytes = reader.u64()
      const expected = width > 0 && height > 0 ? width * height * 4 : -1
      if (pixelBytes !== expected) {
        throw new Error(
          'Normal bake packed response pixel length does not match dimensions',
        )
      }
      const rawPixels = reader.bytesSlice(pixelBytes)
      const stats = readStats(reader)
      if (
        stats.textureId !== textureId ||
        stats.width !== width ||
        stats.height !== height
      ) {
        throw new Error('Normal bake packed response page metadata mismatch')
      }
      pages.push({
        textureId,
        width,
        height,
        pixels: new Uint8ClampedArray(rawPixels),
        stats,
      })
    }
    const hasUsage = reader.u8()
    let usage:
      | {
          usedSourceTriangleIndices: number[]
          ambiguousSourceTriangleIndices: number[]
          sourceTriangleFirstHitCounts: number[]
          sourceTriangleThroughCounts: number[]
        }
      | undefined
    if (hasUsage === 1) {
      const readU32Array = (): number[] => {
        const length = reader.u32()
        const out = new Array<number>(length)
        for (let i = 0; i < length; i += 1) out[i] = reader.u32()
        return out
      }
      usage = {
        usedSourceTriangleIndices: readU32Array(),
        ambiguousSourceTriangleIndices: readU32Array(),
        sourceTriangleFirstHitCounts: readU32Array(),
        sourceTriangleThroughCounts: readU32Array(),
      }
    } else if (hasUsage !== 0) {
      throw new Error('Normal bake packed response has invalid usage flag')
    }
    result = {
      ok: true,
      pages,
      sourceTriangles,
      sourceTrianglesUsed,
      degenerateSourceTriangles,
      ambiguousSamples,
      ...usage,
    }
  } else if (status === 0) {
    const code = reader.string()
    const message = reader.string()
    const hasPages = reader.u8()
    let pages: NormalBakePageStats[] | undefined
    if (hasPages === 1) {
      const count = reader.u32()
      pages = []
      for (let i = 0; i < count; i += 1) pages.push(readStats(reader))
    } else if (hasPages !== 0) {
      throw new Error('Normal bake packed response has invalid pages flag')
    }
    result =
      pages === undefined
        ? { ok: false, code: code as NormalBakeErrorCode, message }
        : { ok: false, code: code as NormalBakeErrorCode, message, pages }
  } else {
    throw new Error('Normal bake packed response has invalid status byte')
  }
  reader.finish()
  return result
}

/** Encode a response frame (test/demo helper mirroring the Rust writer). */
export function packNormalBakeResponse(result: NormalBakeKernelResult): Uint8Array {
  const writer = new ByteWriter()
  writer.raw(Uint8Array.from(RESPONSE_MAGIC))
  writer.u32(NORMAL_BAKE_PACKED_VERSION)
  if (result.ok) {
    writer.u8(1)
    writer.u64(result.sourceTriangles)
    writer.u64(result.sourceTrianglesUsed)
    writer.u64(result.degenerateSourceTriangles)
    writer.u64(result.ambiguousSamples)
    writer.u32(result.pages.length)
    for (const page of result.pages) {
      writer.string(page.textureId)
      writer.i32(page.width)
      writer.i32(page.height)
      writer.u64(page.pixels.length)
      writer.raw(new Uint8Array(page.pixels.buffer, page.pixels.byteOffset, page.pixels.byteLength))
      writeStats(writer, page.stats)
    }
    if (result.usedSourceTriangleIndices !== undefined) {
      writer.u8(1)
      const writeU32Array = (values: number[]): void => {
        writer.u32(values.length)
        for (const value of values) writer.u32(value)
      }
      writeU32Array(result.usedSourceTriangleIndices)
      writeU32Array(result.ambiguousSourceTriangleIndices ?? [])
      writeU32Array(result.sourceTriangleFirstHitCounts ?? [])
      writeU32Array(result.sourceTriangleThroughCounts ?? [])
    } else {
      writer.u8(0)
    }
  } else {
    writer.u8(0)
    writer.string(result.code)
    writer.string(result.message)
    if (result.pages === undefined) {
      writer.u8(0)
    } else {
      writer.u8(1)
      writer.u32(result.pages.length)
      for (const stats of result.pages) writeStats(writer, stats)
    }
  }
  return writer.finish()
}

/** Decode a packed request frame back to a request (round-trip tests/tools). */
export function unpackNormalBakeRequest(bytes: Uint8Array): {
  request: NormalBakeKernelRequest
  limits: NormalBakeLimits
} {
  const reader = new ByteReader(bytes)
  const magic = reader.bytesSlice(4)
  if (
    magic.length !== 4 ||
    magic[0] !== REQUEST_MAGIC[0] ||
    magic[1] !== REQUEST_MAGIC[1] ||
    magic[2] !== REQUEST_MAGIC[2] ||
    magic[3] !== REQUEST_MAGIC[3]
  ) {
    throw new Error('Normal bake packed request has an unknown magic')
  }
  const version = reader.u32()
  if (version !== NORMAL_BAKE_PACKED_VERSION) {
    throw new Error(
      `Normal bake packed request version ${version} is unsupported (expected ${NORMAL_BAKE_PACKED_VERSION})`,
    )
  }
  const flags = reader.u32()
  if ((flags & ~1) !== 0) {
    throw new Error('Normal bake packed request has unknown flags')
  }
  const projectionDistance = reader.f64()
  const supersample = reader.i32()
  const gutter = reader.i32()
  const limits: NormalBakeLimits = {
    maxSourceTriangles: reader.u64(),
    maxReceiverTriangles: reader.u64(),
    maxOutputTexels: reader.u64(),
    maxSamples: reader.u64(),
    maxPages: reader.u64(),
  }
  const sourceTriangles = reader.u32()
  const positionFloats = reader.u64()
  const normalFloats = reader.u64()
  if (
    positionFloats !== sourceTriangles * 9 ||
    normalFloats !== sourceTriangles * 9
  ) {
    throw new Error('Normal bake packed source strides do not match triangle count')
  }
  if (positionFloats * 4 + normalFloats * 4 > reader.remaining) {
    throw new Error('Normal bake packed frame is truncated in source arrays')
  }
  const sourcePositions = reader.f32Array(positionFloats)
  const sourceNormals = reader.f32Array(normalFloats)
  const pageCount = reader.u32()
  if (pageCount === 0) {
    throw new Error('Normal bake needs at least one receiver page')
  }
  const pages: NormalBakeKernelRequest['pages'] = []
  for (let i = 0; i < pageCount; i += 1) {
    const textureId = reader.string()
    if (textureId === '') {
      throw new Error('Normal bake page is missing its texture id')
    }
    const width = reader.i32()
    const height = reader.i32()
    if (width < 1 || height < 1) {
      throw new Error(
        `Normal bake page "${textureId}" has invalid dimensions ${width}x${height}`,
      )
    }
    const triangleCount = reader.u32()
    const triangleFloats = reader.u64()
    if (triangleFloats !== triangleCount * NORMAL_BAKE_RECEIVER_STRIDE) {
      throw new Error(
        `Normal bake page "${textureId}" receiver triangles are malformed`,
      )
    }
    if (triangleFloats * 4 > reader.remaining) {
      throw new Error(`Normal bake packed page "${textureId}" is truncated`)
    }
    const triangles = reader.f32Array(triangleFloats)
    pages.push({ textureId, width, height, triangles })
  }
  reader.finish()
  return {
    request: {
      type: 'geometry-normal-bake',
      requestId: 0,
      projectionDistance,
      supersample,
      gutter,
      sourcePositions,
      sourceNormals,
      pages,
      reportSourceUsage: (flags & 1) === 1,
    },
    limits,
  }
}

// ---------------------------------------------------------------------------
// Native desktop job frame codec (lowpoly-modler-a8h.12)
// ---------------------------------------------------------------------------
//
// Mirrors the Rust `LPBJ`/`LPRJ` envelope around the A11 `LPBN`/`LPBR`
// packed frames:
//   request:  magic "LPBJ" | version u32 | operation u32 | flags u32 |
//             jobId u64 | payloadLen u64 | payload
//   response: magic "LPRJ" | version u32 | operation u32 | status u32 |
//             jobId u64 | kernelNanos u64 | payloadLen u64 | payload
// operation 1 = bake (payload LPBN), 2 = cancel (empty payload);
// response status 0 = completed (payload LPBR), 1 = cancelled, 2 = rejected.

export const NORMAL_BAKE_JOB_VERSION = 1
export const NORMAL_BAKE_JOB_MAX_BYTES = 64 * 1024 * 1024
export const NORMAL_BAKE_JOB_OPERATION_BAKE = 1
export const NORMAL_BAKE_JOB_OPERATION_CANCEL = 2
const JOB_REQUEST_MAGIC = [0x4c, 0x50, 0x42, 0x4a] // LPBJ
const JOB_RESPONSE_MAGIC = [0x4c, 0x50, 0x52, 0x4a] // LPRJ
const MAX_REJECT_MESSAGE_BYTES = 4096

export interface NormalBakeJobResponse {
  jobId: number
  status: 'completed' | 'cancelled' | 'rejected'
  kernelNanos: number
  result?: NormalBakeKernelResult
  message?: string
}

function validateJobId(jobId: number): void {
  if (!Number.isSafeInteger(jobId) || jobId < 1) {
    throw new Error('Normal bake job id must be a positive safe integer')
  }
}

function writeJobHeader(
  writer: ByteWriter,
  magic: number[],
  operation: number,
  jobId: number,
  payloadLength: number,
): void {
  writer.raw(Uint8Array.from(magic))
  writer.u32(NORMAL_BAKE_JOB_VERSION)
  writer.u32(operation)
  writer.u32(0)
  writer.u64(jobId)
  writer.u64(payloadLength)
}

/** Pack one bounded native bake job request (payload is the A11 LPBN frame). */
export function packNormalBakeJobRequest(
  jobId: number,
  request: NormalBakeKernelRequest,
  limits: NormalBakeLimits = NORMAL_BAKE_DEFAULT_LIMITS,
): Uint8Array {
  validateJobId(jobId)
  const payload = packNormalBakeRequest(request, limits)
  if (payload.byteLength + 32 > NORMAL_BAKE_JOB_MAX_BYTES) {
    throw new Error(
      `Normal bake job frame is ${payload.byteLength + 32} bytes; the limit is ${NORMAL_BAKE_JOB_MAX_BYTES}`,
    )
  }
  const writer = new ByteWriter(32 + payload.byteLength)
  writeJobHeader(writer, JOB_REQUEST_MAGIC, NORMAL_BAKE_JOB_OPERATION_BAKE, jobId, payload.byteLength)
  writer.raw(payload)
  return writer.finish()
}

/** Pack one bounded native cancel job frame (operation 2, empty payload). */
export function packNormalBakeJobCancel(jobId: number): Uint8Array {
  validateJobId(jobId)
  const writer = new ByteWriter(32)
  writeJobHeader(writer, JOB_REQUEST_MAGIC, NORMAL_BAKE_JOB_OPERATION_CANCEL, jobId, 0)
  return writer.finish()
}

/** Encode a native job response envelope (tests/demo helper mirroring Rust). */
export function packNormalBakeJobResponse(
  jobId: number,
  response:
    | { status: 'completed'; result: NormalBakeKernelResult; kernelNanos?: number }
    | { status: 'cancelled'; kernelNanos?: number }
    | { status: 'rejected'; message: string; kernelNanos?: number },
): Uint8Array {
  validateJobId(jobId)
  const status =
    response.status === 'completed' ? 0 : response.status === 'cancelled' ? 1 : 2
  const payload =
    response.status === 'completed'
      ? packNormalBakeResponse(response.result)
      : response.status === 'rejected'
        ? textEncoder.encode(response.message)
        : new Uint8Array(0)
  if (response.status === 'rejected' && (payload.length === 0 || payload.length > MAX_REJECT_MESSAGE_BYTES)) {
    throw new Error('Normal bake rejected job response message length is invalid')
  }
  const writer = new ByteWriter(40 + payload.length)
  writer.raw(Uint8Array.from(JOB_RESPONSE_MAGIC))
  writer.u32(NORMAL_BAKE_JOB_VERSION)
  writer.u32(NORMAL_BAKE_JOB_OPERATION_BAKE)
  writer.u32(status)
  writer.u64(jobId)
  writer.u64(response.kernelNanos ?? 0)
  writer.u64(payload.length)
  writer.raw(payload)
  return writer.finish()
}

/** Strictly decode one native job response envelope. */
export function unpackNormalBakeJobResponse(bytes: Uint8Array): NormalBakeJobResponse {
  if (bytes.byteLength > NORMAL_BAKE_JOB_MAX_BYTES) {
    throw new Error(
      `Normal bake job response is ${bytes.byteLength} bytes; the limit is ${NORMAL_BAKE_JOB_MAX_BYTES}`,
    )
  }
  const reader = new ByteReader(bytes)
  const magic = reader.bytesSlice(4)
  if (
    magic.length !== 4 ||
    magic[0] !== JOB_RESPONSE_MAGIC[0] ||
    magic[1] !== JOB_RESPONSE_MAGIC[1] ||
    magic[2] !== JOB_RESPONSE_MAGIC[2] ||
    magic[3] !== JOB_RESPONSE_MAGIC[3]
  ) {
    throw new Error('Normal bake job response has an unknown magic')
  }
  const version = reader.u32()
  if (version !== NORMAL_BAKE_JOB_VERSION) {
    throw new Error(
      `Normal bake job response version ${version} is unsupported (expected ${NORMAL_BAKE_JOB_VERSION})`,
    )
  }
  const operation = reader.u32()
  if (operation !== NORMAL_BAKE_JOB_OPERATION_BAKE) {
    throw new Error(`Normal bake job response operation ${operation} is unsupported`)
  }
  const status = reader.u32()
  const jobId = reader.u64()
  const kernelNanos = reader.u64()
  const payloadLength = reader.u64()
  if (payloadLength > NORMAL_BAKE_JOB_MAX_BYTES) {
    throw new Error(
      `Normal bake job response payload is ${payloadLength} bytes; the limit is ${NORMAL_BAKE_JOB_MAX_BYTES}`,
    )
  }
  if (payloadLength !== reader.remaining) {
    throw new Error(
      payloadLength > reader.remaining
        ? `Normal bake job response payload is truncated (need ${payloadLength} bytes, ${reader.remaining} remain)`
        : `Normal bake job response has ${reader.remaining - payloadLength} trailing bytes`,
    )
  }
  const payload = reader.bytesSlice(payloadLength)
  reader.finish()
  if (status === 0) {
    if (payload.byteLength === 0) {
      throw new Error('Normal bake completed job response is missing its packed result')
    }
    return { jobId, status: 'completed', kernelNanos, result: unpackNormalBakeResponse(payload) }
  }
  if (status === 1) {
    if (payload.byteLength !== 0) {
      throw new Error('Normal bake cancelled job response must not carry a payload')
    }
    return { jobId, status: 'cancelled', kernelNanos }
  }
  if (status === 2) {
    if (payload.byteLength === 0 || payload.byteLength > MAX_REJECT_MESSAGE_BYTES) {
      throw new Error('Normal bake rejected job response message length is invalid')
    }
    let message: string
    try {
      message = textDecoder.decode(payload)
    } catch {
      throw new Error('Normal bake job response contains invalid UTF-8')
    }
    return { jobId, status: 'rejected', kernelNanos, message }
  }
  throw new Error(`Normal bake job response has invalid status ${status}`)
}
