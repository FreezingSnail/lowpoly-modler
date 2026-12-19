/**
 * In-process fake GIF encoder worker for permanent Vitest coverage.
 *
 * Runs the real `GifEncoderWorkerCore` on a cloned request (transferring
 * buffers like a real Worker, so caller buffers are detached) and delivers
 * responses asynchronously. Options can add ack latency or observe responses.
 */
import {
  GifEncoderWorkerCore,
  type GifEncoderWorkerRequest,
  type GifEncoderWorkerResponse,
} from './gifEncoder.worker'
import type { GifEncoderWorkerLike } from './gifEncoderWorker'

export interface InProcessGifEncoderWorkerOptions {
  /** Delay before each request is processed (simulates a slow worker). */
  readonly delayMs?: number
  readonly onResponse?: (
    response: GifEncoderWorkerResponse,
    request: GifEncoderWorkerRequest,
  ) => void
}

export class InProcessGifEncoderWorker implements GifEncoderWorkerLike {
  private readonly core = new GifEncoderWorkerCore()
  private readonly options: InProcessGifEncoderWorkerOptions
  private readonly messageListeners: Array<(event: { data?: unknown }) => void> =
    []
  private readonly errorListeners: Array<(event: { message?: string }) => void> =
    []
  readonly posted: Array<{
    readonly type: string
    readonly seq?: number
    readonly transfer: readonly Transferable[]
  }> = []
  terminated = false
  terminateCalls = 0
  maxPendingFrames = 0
  private pendingFrames = 0

  constructor(options: InProcessGifEncoderWorkerOptions = {}) {
    this.options = options
  }

  postMessage(message: unknown, transfer: readonly Transferable[] = []): void {
    const request = (
      transfer.length > 0
        ? structuredClone(message, { transfer: [...transfer] })
        : structuredClone(message)
    ) as GifEncoderWorkerRequest
    this.posted.push({
      type: request.type,
      ...('seq' in request ? { seq: request.seq } : {}),
      transfer: [...transfer],
    })
    const isFrame = request.type === 'gif-encoder-frame'
    if (isFrame) {
      this.pendingFrames += 1
      this.maxPendingFrames = Math.max(this.maxPendingFrames, this.pendingFrames)
    }
    const process = (): void => {
      if (this.terminated) {
        return
      }
      if (isFrame) {
        this.pendingFrames -= 1
      }
      const { response, transfer: responseTransfer } = this.core.handle(request)
      this.options.onResponse?.(response, request)
      const delivered =
        responseTransfer.length > 0
          ? structuredClone(response, { transfer: [...responseTransfer] })
          : response
      for (const listener of [...this.messageListeners]) {
        listener({ data: delivered })
      }
    }
    const delayMs = this.options.delayMs ?? 0
    if (delayMs > 0) {
      setTimeout(process, delayMs)
    } else {
      queueMicrotask(process)
    }
  }

  terminate(): void {
    this.terminateCalls += 1
    this.terminated = true
  }

  addEventListener(
    type: 'message' | 'error',
    listener: (event: { data?: unknown; message?: string }) => void,
  ): void {
    if (type === 'message') {
      this.messageListeners.push(listener)
    } else {
      this.errorListeners.push(listener)
    }
  }

  removeEventListener(
    type: 'message' | 'error',
    listener: (event: { data?: unknown; message?: string }) => void,
  ): void {
    const list = type === 'message' ? this.messageListeners : this.errorListeners
    const index = list.indexOf(listener)
    if (index >= 0) {
      list.splice(index, 1)
    }
  }

  emitError(message: string): void {
    for (const listener of [...this.errorListeners]) {
      listener({ message })
    }
  }

  /** Deliver an arbitrary raw response (for malformed/out-of-order tests). */
  emitMessage(data: unknown): void {
    for (const listener of [...this.messageListeners]) {
      listener({ data })
    }
  }
}
