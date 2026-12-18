import { IncrementalArchiveWorkerState } from './projectArchiveIncrementalWorker'
import type {
  EncodeProjectArchiveIncrementalRequest,
  EncodeProjectArchiveIncrementalResponse,
} from './projectArchiveIncrementalProtocol'
import {
  encodeProjectArchiveMessage,
  type EncodeProjectArchiveRequest,
  type EncodeProjectArchiveResponse,
} from './projectArchive.worker'
import type { ProjectArchiveWorkerLike } from './projectArchiveWorker'

/**
 * In-process persistent worker fake for A16 incremental recovery tests.
 * Emulates message/transfer structured clone through the real worker state
 * handler, with deferred/out-of-order, reset, malformed and error modes.
 */
export class FakeIncrementalArchiveWorker implements ProjectArchiveWorkerLike {
  mode:
    | 'reply'
    | 'deferred'
    | 'silent'
    | 'malformed'
    | 'error'
    | 'throw-post' = 'reply'
  terminated = 0
  requests: EncodeProjectArchiveIncrementalRequest[] = []
  transfers: Array<readonly Transferable[]> = []
  encodeRequests: EncodeProjectArchiveRequest[] = []
  encodeTransfers: Array<readonly Transferable[]> = []
  responseTransfers: number[] = []
  pending: EncodeProjectArchiveIncrementalRequest[] = []
  readonly state: IncrementalArchiveWorkerState
  private listeners = new Map<string, Set<(event: never) => void>>()

  constructor(options: { cacheBudgetBytes?: number } = {}) {
    this.state = new IncrementalArchiveWorkerState(options)
  }

  addEventListener(
    type: 'message' | 'error',
    listener: (event: never) => void,
  ): void {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }

  removeEventListener(
    type: 'message' | 'error',
    listener: (event: never) => void,
  ): void {
    this.listeners.get(type)?.delete(listener)
  }

  listenerCount(type: 'message' | 'error'): number {
    return this.listeners.get(type)?.size ?? 0
  }

  terminate(): void {
    this.terminated += 1
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      ;(listener as (value: unknown) => void)(event)
    }
  }

  postMessage(
    message: unknown,
    transfer: readonly Transferable[] = [],
  ): void {
    if (this.mode === 'throw-post') {
      throw new Error('synthetic post failure')
    }
    const type =
      typeof message === 'object' && message !== null
        ? (message as { type?: unknown }).type
        : undefined
    if (type === 'encode-project-archive') {
      const encodeRequest = message as EncodeProjectArchiveRequest
      this.encodeRequests.push(encodeRequest)
      this.encodeTransfers.push([...transfer])
      if (this.mode === 'silent') return
      if (this.mode === 'error') {
        queueMicrotask(() =>
          this.emit('error', {
            message: 'synthetic incremental worker failure',
          }),
        )
        return
      }
      if (this.mode === 'malformed') {
        queueMicrotask(() => this.emit('message', { data: { bogus: true } }))
        return
      }
      queueMicrotask(() => this.replyEncode(encodeRequest))
      return
    }
    const request = message as EncodeProjectArchiveIncrementalRequest
    this.requests.push(request)
    this.transfers.push([...transfer])
    if (this.mode === 'silent') return
    if (this.mode === 'error') {
      queueMicrotask(() =>
        this.emit('error', { message: 'synthetic incremental worker failure' }),
      )
      return
    }
    if (this.mode === 'malformed') {
      queueMicrotask(() => this.emit('message', { data: { bogus: true } }))
      return
    }
    if (this.mode === 'deferred') {
      this.pending.push(request)
      return
    }
    queueMicrotask(() => this.reply(request))
  }

  private replyEncode(request: EncodeProjectArchiveRequest): void {
    const { response, transfer } = encodeProjectArchiveMessage(request)
    this.emitEncodeResponse(response, transfer)
  }

  private emitEncodeResponse(
    response: EncodeProjectArchiveResponse,
    transfer: ArrayBuffer[] = [],
  ): void {
    this.responseTransfers.push(transfer.length)
    const data = structuredClone(response, {
      transfer: transfer as unknown as Transferable[],
    }) as EncodeProjectArchiveResponse
    this.emit('message', { data })
  }

  release(requestId?: number): boolean {
    const index =
      requestId === undefined
        ? 0
        : this.pending.findIndex((request) => request.requestId === requestId)
    if (index < 0 || index >= this.pending.length) return false
    const [request] = this.pending.splice(index, 1)
    if (request === undefined) return false
    queueMicrotask(() => this.reply(request))
    return true
  }

  releaseLast(): boolean {
    const request = this.pending.pop()
    if (request === undefined) return false
    queueMicrotask(() => this.reply(request))
    return true
  }

  reply(request: EncodeProjectArchiveIncrementalRequest): void {
    const { response, transfer } = this.state.handle(request)
    this.emitResponse(response, transfer)
  }

  emitResponse(
    response: EncodeProjectArchiveIncrementalResponse,
    transfer: ArrayBuffer[] = [],
  ): void {
    this.responseTransfers.push(transfer.length)
    const data = structuredClone(response, {
      transfer: transfer as unknown as Transferable[],
    }) as EncodeProjectArchiveIncrementalResponse
    this.emit('message', { data })
  }

  emitMalformed(data: unknown): void {
    this.emit('message', { data })
  }

  emitError(message = 'synthetic incremental worker failure'): void {
    this.emit('error', { message })
  }

  /** Simulate a worker restart that lost its in-memory entry cache. */
  loseCache(): void {
    this.state.resetCache()
  }
}
