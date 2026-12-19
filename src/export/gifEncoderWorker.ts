/**
 * GIF encoder worker client and bounded frame handoff.
 *
 * `openGifEncoderSession` returns either a main-thread `StreamingGifEncoder`
 * session (hosts without Workers, explicit `executor: 'main'`, or an auto
 * fallback before any frame is dispatched) or a worker-backed session:
 *
 * - palette sample frames and immutable encode options initialize the worker;
 * - frames are transferred as owned RGBA buffers with monotonic sequence
 *   numbers, so the main thread never clones a captured frame;
 * - at most `maxOutstandingFrames` frames are unacknowledged; the caller
 *   waits for capacity before capturing the next frame, so peak pixel memory
 *   stays bounded independently of clip length;
 * - worker acknowledgments must arrive in strict sequence order and are
 *   validated before they advance progress or release capacity;
 * - cancellation, worker errors, malformed replies, dispatch failures and
 *   finish failures terminate the worker once and reject every waiter.
 *
 * The session produces the exact same GIF bytes as running
 * `StreamingGifEncoder` on the main thread.
 */

import {
  StreamingGifEncoder,
  type GifEncodeOptions,
  type GifRgbaFrame,
} from './gifEncoder'
import type {
  GifEncoderInitRequest,
  GifEncoderWorkerOptions,
  GifEncoderWorkerRequest,
  GifEncoderWorkerResponse,
} from './gifEncoder.worker'

export interface GifEncoderWorkerLike {
  postMessage(message: unknown, transfer?: readonly Transferable[]): void
  terminate(): void
  addEventListener(
    type: 'message' | 'error',
    listener: (event: { data?: unknown; message?: string }) => void,
  ): void
  removeEventListener(
    type: 'message' | 'error',
    listener: (event: { data?: unknown; message?: string }) => void,
  ): void
}

/** Default bound on unacknowledged frames in the worker handoff. */
export const DEFAULT_GIF_MAX_OUTSTANDING_FRAMES = 2

export type GifEncoderExecutor = 'main' | 'worker'

export interface GifEncoderSessionMetrics {
  readonly executor: GifEncoderExecutor
  readonly headerByteLength: number
  readonly paletteBuildMs: number
  readonly encodeMs: number
  readonly finishMs: number
  readonly encodedFrameByteLength: number
  readonly maxOutstandingFrames: number
  readonly maxQueueDepth: number
  readonly maxQueueBytes: number
  readonly frameBytes: number
  readonly transferredFrameBytes: number
  readonly submittedFrames: number
  readonly acknowledgedFrames: number
}

export interface GifEncoderSession {
  readonly executor: GifEncoderExecutor
  readonly headerByteLength: number
  readonly paletteBuildMs: number
  readonly encodedFrameByteLength: number
  metrics(): GifEncoderSessionMetrics
  /** Wait until another frame may be dispatched without exceeding the bound. */
  waitForCapacity(): Promise<void>
  /** Hand one owned frame to the encoder (waits for capacity if needed). */
  submitFrame(frame: GifRgbaFrame): Promise<void>
  /** Wait until every submitted frame has an ordered acknowledgment. */
  drain(): Promise<void>
  /** Finish and return the exact GIF bytes (waits for ordered acks first). */
  finish(): Promise<Uint8Array>
  /** Terminate/abandon without publishing output. Idempotent. */
  close(): void
}

export interface GifEncoderSessionTransportOptions {
  /** Worker factory; defaults to the bundled module worker. */
  readonly workerFactory?: () => GifEncoderWorkerLike
  /** Auto prefers a worker when available; main/worker force one executor. */
  readonly executor?: GifEncoderExecutor | 'auto'
  /** Bound on unacknowledged frames (default 2). */
  readonly maxOutstandingFrames?: number
  /** Total frames for progress callbacks (defaults to submitted count). */
  readonly totalFrames?: number
  /** Ordered acknowledgment progress (encode stage). */
  readonly onFrameAcknowledged?: (
    completedFrames: number,
    totalFrames: number,
  ) => void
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

function resolvePositiveInteger(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value) || value === undefined) {
    return fallback
  }
  const truncated = Math.trunc(value)
  return truncated >= 1 ? truncated : fallback
}

function workerOptionsFrom(options: GifEncodeOptions): GifEncoderWorkerOptions {
  return {
    ...(options.repeat === undefined ? {} : { repeat: options.repeat }),
    ...(options.transparent === undefined
      ? {}
      : { transparent: options.transparent }),
    ...(options.background === undefined
      ? {}
      : { background: options.background }),
    ...(options.paletteColors === undefined
      ? {}
      : { paletteColors: options.paletteColors }),
    ...(options.dither === undefined ? {} : { dither: options.dither }),
    ...(options.alphaPolicy === undefined
      ? {}
      : { alphaPolicy: options.alphaPolicy }),
    ...(options.combineIdenticalFrames === undefined
      ? {}
      : { combineIdenticalFrames: options.combineIdenticalFrames }),
  }
}

/**
 * Take ownership of a captured RGBA buffer for transfer. Full independent
 * buffers transfer with zero copy; subarray/shared views are copied first so
 * a transfer can never detach an unrelated source buffer.
 */
export function takeOwnedRgbaBuffer(rgba: Uint8Array): {
  readonly rgba: Uint8Array
  readonly transfer: ArrayBuffer[]
} {
  if (
    rgba.byteOffset === 0 &&
    rgba.byteLength === rgba.buffer.byteLength &&
    rgba.buffer instanceof ArrayBuffer
  ) {
    return { rgba, transfer: [rgba.buffer] }
  }
  const copy = rgba.slice()
  return {
    rgba: copy,
    transfer: copy.buffer instanceof ArrayBuffer ? [copy.buffer] : [],
  }
}

function prepareOwnedFrames(frames: readonly GifRgbaFrame[]): {
  readonly frames: GifRgbaFrame[]
  readonly transfer: ArrayBuffer[]
} {
  const seen = new Set<ArrayBuffer>()
  const transfer: ArrayBuffer[] = []
  const prepared = frames.map((frame) => {
    let owned = frame.rgba
    let buffer =
      owned.byteOffset === 0 &&
      owned.byteLength === owned.buffer.byteLength &&
      owned.buffer instanceof ArrayBuffer
        ? owned.buffer
        : null
    if (buffer === null || seen.has(buffer)) {
      owned = frame.rgba.slice()
      buffer = owned.buffer instanceof ArrayBuffer ? owned.buffer : null
    }
    if (buffer !== null) {
      seen.add(buffer)
      transfer.push(buffer)
    }
    return {
      rgba: owned,
      width: frame.width,
      height: frame.height,
      delayCs: frame.delayCs,
    }
  })
  return { frames: prepared, transfer }
}

function defaultWorkerFactory(): GifEncoderWorkerLike {
  return new Worker(new URL('./gifEncoder.worker.ts', import.meta.url), {
    type: 'module',
  }) as unknown as GifEncoderWorkerLike
}

function reconstructWorkerError(payload: {
  readonly name?: unknown
  readonly message?: unknown
}): Error {
  const message =
    typeof payload.message === 'string'
      ? payload.message
      : 'GIF encoder worker failed'
  const error = new Error(message)
  if (typeof payload.name === 'string' && payload.name.length > 0) {
    error.name = payload.name
  }
  return error
}

class MainGifEncoderSession implements GifEncoderSession {
  readonly executor: GifEncoderExecutor = 'main'
  readonly headerByteLength: number
  readonly paletteBuildMs: number
  readonly maxOutstandingFrames = 1
  private readonly encoder: StreamingGifEncoder
  private readonly signal: AbortSignal | undefined
  private readonly totalFrames: number | undefined
  private readonly onFrameAcknowledged:
    | ((completedFrames: number, totalFrames: number) => void)
    | undefined
  private encodeMs = 0
  private finishMs = 0
  private encodedFrameByteLengthValue = 0
  private frameBytes = 0
  private completedFrames = 0
  private peakQueueDepth = 0
  private peakQueueBytes = 0
  private finished = false
  private closed = false

  constructor(
    paletteFrames: readonly GifRgbaFrame[],
    options: GifEncodeOptions,
    transport: GifEncoderSessionTransportOptions,
  ) {
    throwIfAborted(options.signal)
    this.signal = options.signal
    this.totalFrames = transport.totalFrames
    this.onFrameAcknowledged = transport.onFrameAcknowledged
    const started = nowMs()
    this.encoder = new StreamingGifEncoder(paletteFrames, options)
    this.paletteBuildMs = nowMs() - started
    this.headerByteLength = this.encoder.headerByteLength
  }

  get encodedFrameByteLength(): number {
    return this.encodedFrameByteLengthValue
  }

  metrics(): GifEncoderSessionMetrics {
    return {
      executor: this.executor,
      headerByteLength: this.headerByteLength,
      paletteBuildMs: this.paletteBuildMs,
      encodeMs: this.paletteBuildMs + this.encodeMs,
      finishMs: this.finishMs,
      encodedFrameByteLength: this.encodedFrameByteLengthValue,
      maxOutstandingFrames: this.maxOutstandingFrames,
      maxQueueDepth: this.peakQueueDepth,
      maxQueueBytes: this.peakQueueBytes,
      frameBytes: this.frameBytes,
      transferredFrameBytes: 0,
      submittedFrames: this.completedFrames,
      acknowledgedFrames: this.completedFrames,
    }
  }

  waitForCapacity(): Promise<void> {
    try {
      this.throwIfUnavailable()
      return Promise.resolve()
    } catch (error) {
      return Promise.reject(error)
    }
  }

  submitFrame(frame: GifRgbaFrame): Promise<void> {
    try {
      this.throwIfUnavailable()
      if (this.finished) {
        throw new Error('GIF encoding has already finished.')
      }
      const frameBytes = frame.rgba.byteLength
      if (this.frameBytes === 0) {
        this.frameBytes = frameBytes
      }
      this.peakQueueDepth = Math.max(this.peakQueueDepth, 1)
      this.peakQueueBytes = Math.max(this.peakQueueBytes, frameBytes)
      const started = nowMs()
      this.encoder.encodeFrame(frame)
      this.encodeMs += nowMs() - started
      this.encodedFrameByteLengthValue = this.encoder.encodedFrameByteLength
      this.completedFrames += 1
      this.onFrameAcknowledged?.(
        this.completedFrames,
        this.totalFrames ?? this.completedFrames,
      )
      return Promise.resolve()
    } catch (error) {
      return Promise.reject(error)
    }
  }

  drain(): Promise<void> {
    return Promise.resolve()
  }

  finish(): Promise<Uint8Array> {
    try {
      this.throwIfUnavailable()
      if (this.finished) {
        throw new Error('GIF encoding has already finished.')
      }
      const started = nowMs()
      const bytes = this.encoder.finish()
      this.finishMs = nowMs() - started
      this.finished = true
      return Promise.resolve(bytes)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  close(): void {
    this.closed = true
  }

  private throwIfUnavailable(): void {
    if (this.closed) {
      throw new Error('GIF encoder session has been closed.')
    }
    throwIfAborted(this.signal)
  }
}

interface CapacityWaiter {
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
}

class WorkerGifEncoderSession implements GifEncoderSession {
  readonly executor: GifEncoderExecutor = 'worker'
  readonly maxOutstandingFrames: number
  paletteBuildMs = 0
  headerByteLength = 0
  private readonly worker: GifEncoderWorkerLike
  private readonly signal: AbortSignal | undefined
  private readonly totalFrames: number | undefined
  private readonly onFrameAcknowledged:
    | ((completedFrames: number, totalFrames: number) => void)
    | undefined
  private readonly capacityWaiters: CapacityWaiter[] = []
  private readonly drainWaiters: CapacityWaiter[] = []
  private readonly onAbort: () => void
  private readonly onMessage: (event: { data?: unknown }) => void
  private readonly onError: (event: { message?: string }) => void
  private failure: unknown = null
  private finished = false
  private closed = false
  private nextAckSeq = 0
  private submittedFrames = 0
  private ackedFrames = 0
  private outstanding = 0
  private frameBytes = 0
  private peakQueueDepth = 0
  private peakQueueBytes = 0
  private transferredFrameBytes = 0
  private encodeMsTotal = 0
  private finishMsValue = 0
  private encodedFrameByteLengthValue = 0
  private finishRequestId = 0
  private finishRequested = false
  private finishResolve: ((bytes: Uint8Array) => void) | null = null
  private finishReject: ((error: unknown) => void) | null = null
  private readyResolve: (() => void) | null = null
  private readyReject: ((error: unknown) => void) | null = null
  private readonly readyPromise: Promise<void>
  private workerTerminated = false

  constructor(
    worker: GifEncoderWorkerLike,
    paletteFrames: readonly GifRgbaFrame[],
    options: GifEncodeOptions,
    transport: GifEncoderSessionTransportOptions,
  ) {
    this.worker = worker
    this.signal = options.signal
    this.totalFrames = transport.totalFrames
    this.onFrameAcknowledged = transport.onFrameAcknowledged
    this.maxOutstandingFrames = resolvePositiveInteger(
      transport.maxOutstandingFrames,
      DEFAULT_GIF_MAX_OUTSTANDING_FRAMES,
    )
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve
      this.readyReject = reject
    })
    // Avoid unhandled rejection if startup fails before the caller awaits.
    this.readyPromise.catch(() => undefined)

    this.onAbort = () => {
      this.fail(abortError())
    }
    this.onMessage = (event) => {
      this.handleMessage(event.data)
    }
    this.onError = (event) => {
      this.fail(
        new Error(
          `GIF encoder worker failed: ${event.message ?? 'unknown worker error'}`,
        ),
      )
    }

    worker.addEventListener('message', this.onMessage)
    worker.addEventListener('error', this.onError)
    options.signal?.addEventListener('abort', this.onAbort, { once: true })

    if (options.signal?.aborted === true) {
      this.fail(abortError())
      return
    }

    let prepared: { frames: GifRgbaFrame[]; transfer: ArrayBuffer[] }
    try {
      prepared = prepareOwnedFrames(paletteFrames)
    } catch (error) {
      this.fail(error)
      return
    }
    const request: GifEncoderInitRequest = {
      type: 'gif-encoder-init',
      requestId: 1,
      paletteFrames: prepared.frames,
      options: workerOptionsFrom(options),
    }
    try {
      worker.postMessage(request, prepared.transfer)
    } catch (error) {
      this.fail(
        error instanceof Error
          ? error
          : new Error(`Could not dispatch GIF encoder init: ${String(error)}`),
      )
    }
  }

  get encodedFrameByteLength(): number {
    return this.encodedFrameByteLengthValue
  }

  async waitReady(): Promise<void> {
    await this.readyPromise
  }

  metrics(): GifEncoderSessionMetrics {
    return {
      executor: this.executor,
      headerByteLength: this.headerByteLength,
      paletteBuildMs: this.paletteBuildMs,
      encodeMs: this.paletteBuildMs + this.encodeMsTotal,
      finishMs: this.finishMsValue,
      encodedFrameByteLength: this.encodedFrameByteLengthValue,
      maxOutstandingFrames: this.maxOutstandingFrames,
      maxQueueDepth: this.peakQueueDepth,
      maxQueueBytes: this.peakQueueBytes,
      frameBytes: this.frameBytes,
      transferredFrameBytes: this.transferredFrameBytes,
      submittedFrames: this.submittedFrames,
      acknowledgedFrames: this.ackedFrames,
    }
  }

  waitForCapacity(): Promise<void> {
    if (this.failure !== null) {
      return Promise.reject(this.failure)
    }
    if (this.outstanding < this.maxOutstandingFrames) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      this.capacityWaiters.push({ resolve, reject })
    })
  }

  async submitFrame(frame: GifRgbaFrame): Promise<void> {
    await this.waitForCapacity()
    if (this.failure !== null) {
      throw this.failure
    }
    if (this.closed || this.finished || this.finishRequested) {
      throw new Error('GIF encoder session is unavailable.')
    }
    if (this.signal?.aborted === true) {
      const error = abortError()
      this.fail(error)
      throw error
    }
    const seq = this.submittedFrames
    const { rgba, transfer } = takeOwnedRgbaBuffer(frame.rgba)
    if (this.frameBytes === 0) {
      this.frameBytes = frame.rgba.byteLength
    }
    this.submittedFrames += 1
    this.outstanding += 1
    this.peakQueueDepth = Math.max(this.peakQueueDepth, this.outstanding)
    this.peakQueueBytes = Math.max(
      this.peakQueueBytes,
      this.outstanding * this.frameBytes,
    )
    this.transferredFrameBytes += rgba.byteLength
    const request: GifEncoderWorkerRequest = {
      type: 'gif-encoder-frame',
      seq,
      frame: {
        rgba,
        width: frame.width,
        height: frame.height,
        delayCs: frame.delayCs,
      },
    }
    try {
      this.worker.postMessage(request, transfer)
    } catch (error) {
      this.fail(
        error instanceof Error
          ? error
          : new Error(`Could not dispatch GIF encoder frame: ${String(error)}`),
      )
      throw this.failure
    }
  }

  drain(): Promise<void> {
    if (this.failure !== null) {
      return Promise.reject(this.failure)
    }
    if (this.ackedFrames === this.submittedFrames) {
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      this.drainWaiters.push({ resolve, reject })
    })
  }

  finish(): Promise<Uint8Array> {
    if (this.failure !== null) {
      return Promise.reject(this.failure)
    }
    if (this.finished) {
      return Promise.reject(new Error('GIF encoding has already finished.'))
    }
    if (this.closed) {
      return Promise.reject(new Error('GIF encoder session has been closed.'))
    }
    return (async () => {
      await this.drain()
      if (this.failure !== null) {
        throw this.failure
      }
      if (this.signal?.aborted === true) {
        const error = abortError()
        this.fail(error)
        throw error
      }
      const requestId = 2
      this.finishRequestId = requestId
      this.finishRequested = true
      const bytesPromise = new Promise<Uint8Array>((resolve, reject) => {
        this.finishResolve = resolve
        this.finishReject = reject
      })
      const request: GifEncoderWorkerRequest = {
        type: 'gif-encoder-finish',
        requestId,
      }
      try {
        this.worker.postMessage(request)
      } catch (error) {
        this.fail(
          error instanceof Error
            ? error
            : new Error(`Could not dispatch GIF encoder finish: ${String(error)}`),
        )
        throw this.failure
      }
      return await bytesPromise
    })()
  }

  close(): void {
    if (this.finished || this.closed) {
      return
    }
    this.closed = true
    if (this.failure === null) {
      this.fail(abortError())
    } else {
      this.cleanup()
    }
  }

  private handleMessage(data: unknown): void {
    if (this.failure !== null) {
      return
    }
    if (typeof data !== 'object' || data === null) {
      this.fail(
        new Error('GIF encoder worker returned a malformed response.'),
      )
      return
    }
    const response = data as GifEncoderWorkerResponse
    if (response.type === 'gif-encoder-error') {
      this.fail(reconstructWorkerError(response.error ?? { message: '' }))
      return
    }
    if (response.type === 'gif-encoder-ready') {
      if (
        response.requestId !== 1 ||
        typeof response.headerByteLength !== 'number' ||
        !Number.isFinite(response.headerByteLength) ||
        response.headerByteLength < 0 ||
        typeof response.paletteBuildMs !== 'number' ||
        !Number.isFinite(response.paletteBuildMs) ||
        response.paletteBuildMs < 0
      ) {
        this.fail(
          new Error('GIF encoder worker returned a malformed ready response.'),
        )
        return
      }
      this.paletteBuildMs = response.paletteBuildMs
      this.headerByteLength = response.headerByteLength
      const resolve = this.readyResolve
      this.readyResolve = null
      this.readyReject = null
      resolve?.()
      return
    }
    if (response.type === 'gif-encoder-ack') {
      if (
        !Number.isSafeInteger(response.seq) ||
        response.seq !== this.nextAckSeq ||
        typeof response.chunkBytes !== 'number' ||
        response.chunkBytes < 0 ||
        typeof response.encodedFrameByteLength !== 'number' ||
        response.encodedFrameByteLength < 0 ||
        typeof response.encodeMs !== 'number' ||
        !Number.isFinite(response.encodeMs) ||
        response.encodeMs < 0
      ) {
        this.fail(
          new Error(
            'GIF encoder worker acknowledged frames out of order or malformed.',
          ),
        )
        return
      }
      this.nextAckSeq += 1
      this.ackedFrames += 1
      this.outstanding -= 1
      this.encodeMsTotal += response.encodeMs
      this.encodedFrameByteLengthValue = response.encodedFrameByteLength
      this.releaseCapacity()
      if (this.ackedFrames === this.submittedFrames) {
        this.resolveDrainWaiters()
      }
      this.onFrameAcknowledged?.(
        this.ackedFrames,
        this.totalFrames ?? this.ackedFrames,
      )
      return
    }
    if (response.type === 'gif-encoder-finished') {
      if (
        response.requestId !== this.finishRequestId ||
        !(response.bytes instanceof Uint8Array) ||
        typeof response.finishMs !== 'number' ||
        !Number.isFinite(response.finishMs) ||
        response.finishMs < 0 ||
        typeof response.encodeMs !== 'number' ||
        !Number.isFinite(response.encodeMs) ||
        response.encodeMs < 0 ||
        typeof response.encodedFrameByteLength !== 'number' ||
        response.encodedFrameByteLength < 0
      ) {
        this.fail(
          new Error(
            'GIF encoder worker returned a malformed finish response.',
          ),
        )
        return
      }
      this.finished = true
      this.finishMsValue = response.finishMs
      this.encodeMsTotal = response.encodeMs
      this.encodedFrameByteLengthValue = response.encodedFrameByteLength
      this.cleanup()
      const resolve = this.finishResolve
      this.finishResolve = null
      this.finishReject = null
      resolve?.(response.bytes)
      return
    }
    this.fail(new Error('GIF encoder worker returned a malformed response.'))
  }

  private releaseCapacity(): void {
    while (
      this.capacityWaiters.length > 0 &&
      this.outstanding < this.maxOutstandingFrames
    ) {
      const waiter = this.capacityWaiters.shift()
      waiter?.resolve()
    }
  }

  private resolveDrainWaiters(): void {
    if (this.outstanding > 0) {
      return
    }
    const waiters = this.drainWaiters.splice(0)
    for (const waiter of waiters) {
      waiter.resolve()
    }
  }

  private fail(error: unknown, notify = true): void {
    if (this.failure !== null) {
      return
    }
    this.failure = error
    const capacity = this.capacityWaiters.splice(0)
    const drain = this.drainWaiters.splice(0)
    const finishReject = this.finishReject
    const readyReject = this.readyReject
    this.finishReject = null
    this.finishResolve = null
    this.readyReject = null
    this.readyResolve = null
    this.cleanup()
    if (notify) {
      for (const waiter of capacity) {
        waiter.reject(error)
      }
      for (const waiter of drain) {
        waiter.reject(error)
      }
      finishReject?.(error)
      readyReject?.(error)
    }
  }

  private cleanup(): void {
    this.signal?.removeEventListener('abort', this.onAbort)
    this.worker.removeEventListener('message', this.onMessage)
    this.worker.removeEventListener('error', this.onError)
    if (!this.workerTerminated) {
      this.workerTerminated = true
      this.worker.terminate()
    }
  }
}

/**
 * Open one encoder session for a bounded palette sample. Uses a worker when
 * available and allowed; falls back to the canonical main-thread encoder on
 * hosts without Workers (or in auto mode if startup fails before frames are
 * dispatched). Startup/validation errors with an explicit worker executor
 * reject unchanged.
 */
export async function openGifEncoderSession(
  paletteFrames: readonly GifRgbaFrame[],
  options: GifEncodeOptions,
  transport: GifEncoderSessionTransportOptions = {},
): Promise<GifEncoderSession> {
  throwIfAborted(options.signal)
  const executor = transport.executor ?? 'auto'
  if (executor === 'main') {
    return new MainGifEncoderSession(paletteFrames, options, transport)
  }
  const factory =
    transport.workerFactory ??
    (typeof Worker === 'function' ? defaultWorkerFactory : null)
  if (factory === null) {
    if (executor === 'worker') {
      throw new Error('GIF encoder worker is not available on this host.')
    }
    return new MainGifEncoderSession(paletteFrames, options, transport)
  }

  let worker: GifEncoderWorkerLike
  try {
    worker = factory()
  } catch (error) {
    if (executor === 'worker') {
      throw error
    }
    return new MainGifEncoderSession(paletteFrames, options, transport)
  }

  const session = new WorkerGifEncoderSession(
    worker,
    paletteFrames,
    options,
    transport,
  )
  try {
    await session.waitReady()
    return session
  } catch (error) {
    session.close()
    // Auto fallback is only safe before the palette buffers were transferred.
    // A worker that failed during/after dispatch rejects instead of silently
    // re-reading possibly detached frames; hosts without Worker support use
    // the main-thread path chosen above.
    throw error
  }
}
