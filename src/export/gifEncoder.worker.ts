/**
 * Streaming GIF encoder worker.
 *
 * Runs the canonical `StreamingGifEncoder` off the UI thread for long or
 * expensive exports while keeping byte-for-byte parity with the main-thread
 * encoder. One worker owns one encoder session:
 *
 * - `gif-encoder-init` sends the bounded palette sample frames and immutable
 *   encode options; the worker builds the global palette once and replies
 *   with the header length and palette build timing.
 * - `gif-encoder-frame` carries one owned RGBA frame with a monotonic
 *   sequence number; the worker encodes it in order and replies with an
 *   ordered `gif-encoder-ack` carrying the frame encode timing.
 * - `gif-encoder-finish` concatenates header, chunks and trailer and
 *   transfers the final GIF bytes back to the caller.
 *
 * The client bounds outstanding frames and terminates the worker on
 * cancellation, so pixel buffers never accumulate beyond the configured
 * queue depth. The context is not a signal: cancellation never waits for the
 * worker to process a message; the client terminates it immediately.
 */

import {
  StreamingGifEncoder,
  type GifEncodeOptions,
  type GifRgbaFrame,
} from './gifEncoder'

/** Encode options that cross the worker boundary (no signal callbacks). */
export type GifEncoderWorkerOptions = Pick<
  GifEncodeOptions,
  | 'repeat'
  | 'transparent'
  | 'background'
  | 'paletteColors'
  | 'dither'
  | 'alphaPolicy'
  | 'combineIdenticalFrames'
>

export interface GifEncoderInitRequest {
  readonly type: 'gif-encoder-init'
  readonly requestId: number
  readonly paletteFrames: readonly GifRgbaFrame[]
  readonly options: GifEncoderWorkerOptions
}

export interface GifEncoderFrameRequest {
  readonly type: 'gif-encoder-frame'
  readonly seq: number
  readonly frame: GifRgbaFrame
}

export interface GifEncoderFinishRequest {
  readonly type: 'gif-encoder-finish'
  readonly requestId: number
}

export type GifEncoderWorkerRequest =
  | GifEncoderInitRequest
  | GifEncoderFrameRequest
  | GifEncoderFinishRequest

export interface GifEncoderErrorPayload {
  readonly name: string
  readonly message: string
}

export type GifEncoderWorkerResponse =
  | {
      readonly type: 'gif-encoder-ready'
      readonly requestId: number
      readonly headerByteLength: number
      readonly paletteBuildMs: number
    }
  | {
      readonly type: 'gif-encoder-ack'
      readonly seq: number
      readonly chunkBytes: number
      readonly encodedFrameByteLength: number
      readonly encodeMs: number
    }
  | {
      readonly type: 'gif-encoder-finished'
      readonly requestId: number
      readonly bytes: Uint8Array
      readonly finishMs: number
      readonly encodeMs: number
      readonly encodedFrameByteLength: number
    }
  | {
      readonly type: 'gif-encoder-error'
      readonly requestId: number
      readonly seq?: number
      readonly error: GifEncoderErrorPayload
    }

export interface GifEncoderWorkerMessage {
  readonly response: GifEncoderWorkerResponse
  readonly transfer: ArrayBuffer[]
}

function nowMs(): number {
  if (
    typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
  ) {
    return performance.now()
  }
  return Date.now()
}

function errorPayload(error: unknown): GifEncoderErrorPayload {
  if (error instanceof Error) {
    return { name: error.name, message: error.message }
  }
  return { name: 'Error', message: String(error) }
}

function fullOwnedBytes(bytes: Uint8Array): Uint8Array {
  if (
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
  ) {
    return bytes
  }
  return bytes.slice()
}

/**
 * Pure, testable worker core: one encoder session per instance, strictly
 * ordered frame sequence and a single terminal finish/error response.
 */
export class GifEncoderWorkerCore {
  private encoder: StreamingGifEncoder | null = null
  private requestId = 0
  private nextSeq = 0
  private encodeMsTotal = 0
  private finished = false

  handle(request: GifEncoderWorkerRequest): GifEncoderWorkerMessage {
    if (request === null || typeof request !== 'object') {
      return this.error(0, undefined, new Error('Malformed GIF encoder request'))
    }
    if (request.type === 'gif-encoder-init') {
      return this.handleInit(request)
    }
    if (request.type === 'gif-encoder-frame') {
      return this.handleFrame(request)
    }
    if (request.type === 'gif-encoder-finish') {
      return this.handleFinish(request)
    }
    return this.error(
      this.requestIdFor(request),
      undefined,
      new Error('Unknown GIF encoder request'),
    )
  }

  private requestIdFor(request: unknown): number {
    if (
      typeof request === 'object' &&
      request !== null &&
      typeof (request as { requestId?: unknown }).requestId === 'number' &&
      Number.isFinite((request as { requestId: number }).requestId)
    ) {
      return (request as { requestId: number }).requestId
    }
    return this.requestId
  }

  private error(
    requestId: number,
    seq: number | undefined,
    error: unknown,
  ): GifEncoderWorkerMessage {
    return {
      response: {
        type: 'gif-encoder-error',
        requestId,
        ...(seq === undefined ? {} : { seq }),
        error: errorPayload(error),
      },
      transfer: [],
    }
  }

  private handleInit(request: GifEncoderInitRequest): GifEncoderWorkerMessage {
    const requestId =
      typeof request.requestId === 'number' && Number.isFinite(request.requestId)
        ? request.requestId
        : 0
    if (this.encoder !== null || this.finished) {
      return this.error(
        requestId,
        undefined,
        new Error('GIF encoder session has already been initialized'),
      )
    }
    if (!Array.isArray(request.paletteFrames) || request.paletteFrames.length === 0) {
      return this.error(
        requestId,
        undefined,
        new Error('GIF encoder worker requires palette sample frames'),
      )
    }
    const started = nowMs()
    try {
      const options = request.options ?? {}
      this.encoder = new StreamingGifEncoder(request.paletteFrames, options)
      const paletteBuildMs = nowMs() - started
      this.requestId = requestId
      this.nextSeq = 0
      return {
        response: {
          type: 'gif-encoder-ready',
          requestId,
          headerByteLength: this.encoder.headerByteLength,
          paletteBuildMs,
        },
        transfer: [],
      }
    } catch (error) {
      return this.error(requestId, undefined, error)
    }
  }

  private handleFrame(request: GifEncoderFrameRequest): GifEncoderWorkerMessage {
    if (this.encoder === null) {
      return this.error(
        this.requestId,
        typeof request.seq === 'number' ? request.seq : undefined,
        new Error('GIF encoder worker received a frame before init'),
      )
    }
    if (this.finished) {
      return this.error(
        this.requestId,
        typeof request.seq === 'number' ? request.seq : undefined,
        new Error('GIF encoder session has already finished'),
      )
    }
    const seq = request.seq
    if (!Number.isSafeInteger(seq) || seq < 0) {
      return this.error(
        this.requestId,
        undefined,
        new Error('GIF encoder frame sequence must be a non-negative integer'),
      )
    }
    if (seq !== this.nextSeq) {
      return this.error(
        this.requestId,
        seq,
        new Error(
          `GIF encoder frame sequence ${seq} is out of order; expected ${this.nextSeq}`,
        ),
      )
    }
    const frame = request.frame
    if (
      frame === null ||
      typeof frame !== 'object' ||
      !(frame.rgba instanceof Uint8Array) ||
      !Number.isInteger(frame.width) ||
      !Number.isInteger(frame.height) ||
      typeof frame.delayCs !== 'number'
    ) {
      return this.error(
        this.requestId,
        seq,
        new Error('Malformed GIF encoder frame request'),
      )
    }
    const started = nowMs()
    try {
      const chunk = this.encoder.encodeFrame(frame)
      const encodeMs = nowMs() - started
      this.encodeMsTotal += encodeMs
      this.nextSeq += 1
      return {
        response: {
          type: 'gif-encoder-ack',
          seq,
          chunkBytes: chunk.length,
          encodedFrameByteLength: this.encoder.encodedFrameByteLength,
          encodeMs,
        },
        transfer: [],
      }
    } catch (error) {
      return this.error(this.requestId, seq, error)
    }
  }

  private handleFinish(
    request: GifEncoderFinishRequest,
  ): GifEncoderWorkerMessage {
    const requestId =
      typeof request.requestId === 'number' && Number.isFinite(request.requestId)
        ? request.requestId
        : this.requestId
    if (this.encoder === null) {
      return this.error(
        requestId,
        undefined,
        new Error('GIF encoder worker received finish before init'),
      )
    }
    if (this.finished) {
      return this.error(
        requestId,
        undefined,
        new Error('GIF encoder session has already finished'),
      )
    }
    const started = nowMs()
    try {
      const bytes = fullOwnedBytes(this.encoder.finish())
      const finishMs = nowMs() - started
      this.finished = true
      return {
        response: {
          type: 'gif-encoder-finished',
          requestId,
          bytes,
          finishMs,
          encodeMs: this.encodeMsTotal,
          encodedFrameByteLength: this.encoder.encodedFrameByteLength,
        },
        transfer: bytes.buffer instanceof ArrayBuffer ? [bytes.buffer] : [],
      }
    } catch (error) {
      return this.error(requestId, undefined, error)
    }
  }
}

/** Handle one request message for tests and the bundled worker entry. */
export function handleGifEncoderRequest(
  request: GifEncoderWorkerRequest,
): GifEncoderWorkerMessage {
  return new GifEncoderWorkerCore().handle(request)
}

if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
  const core = new GifEncoderWorkerCore()
  self.addEventListener('message', (event: MessageEvent<GifEncoderWorkerRequest>) => {
    const { response, transfer } = core.handle(event.data)
    ;(self as unknown as Worker).postMessage(response, transfer)
  })
}
