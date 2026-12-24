import type { ProjectDocument } from '../editor/document'
import {
  packAutomaticMotionReviewDocument,
  type AutomaticMotionReview,
  type AutomaticMotionReviewSpec,
} from '../editor/automaticMotionReview'
import {
  assertAnimatedClearanceFresh,
  reviewAnimatedClearance,
  type AnimatedClearanceReview,
  type AnimatedClearanceSpec,
} from '../editor/animatedClearanceReview'

let nextRequestId = 1

/** Minimal worker surface the pool needs (browser Worker, Node adapter, doubles). */
export interface MotionReviewWorkerLike {
  postMessage(message: unknown): void
  terminate(): void
  addEventListener?(type: string, listener: (event: unknown) => void): void
  removeEventListener?(type: string, listener: (event: unknown) => void): void
  // `any` handlers: DOM Worker's onmessage is contravariant in MessageEvent.
  onmessage?: ((event: any) => void) | null
  onerror?: ((event: any) => void) | null
  onmessageerror?: ((event: any) => void) | null
}

export type MotionReviewWorkerFactory = () => MotionReviewWorkerLike

export interface MotionReviewPoolOptions {
  /** Worker construction seam (tests / Node adapter); defaults to the bundled worker. */
  createWorker?: MotionReviewWorkerFactory
  /** How long a healthy worker may sit idle before termination. Default 30s; <=0 disables retention. */
  idleTimeoutMs?: number
  setTimeoutFn?: typeof setTimeout
  clearTimeoutFn?: typeof clearTimeout
}

export interface MotionReviewPoolStats {
  constructions: number
  idle: number
  leased: number
  reusedLeases: number
  freshLeases: number
}

const DEFAULT_IDLE_TIMEOUT_MS = 30_000

function defaultWorker(): MotionReviewWorkerLike {
  return new Worker(new URL('../editor/motionReview.worker.ts', import.meta.url), { type: 'module' })
}

interface IdleSlot {
  worker: MotionReviewWorkerLike
  timer: ReturnType<typeof setTimeout> | null
  /** Ticket identifying this parking; a stale timer must never kill a later lease. */
  ticket: number
  generation: number
}

interface LeasedJob {
  invalidate(): void
}

/**
 * Single-idle-slot pool (W1): at most one healthy worker is retained between
 * jobs. Concurrent jobs lease independent overflow workers that are never
 * parked (only a worker returned while the slot is empty is retained).
 * No document or result is cached — every job posts a freshly packed payload.
 */
export class MotionReviewWorkerPool {
  private idle: IdleSlot | null = null
  private readonly leased = new Set<LeasedJob>()
  private generation = 0
  private parkingTicket = 0
  private constructions = 0
  private reusedLeases = 0
  private freshLeases = 0
  private readonly createWorker: MotionReviewWorkerFactory
  private readonly idleTimeoutMs: number
  private readonly setTimer: typeof setTimeout
  private readonly clearTimer: typeof clearTimeout

  constructor(options: MotionReviewPoolOptions = {}) {
    this.createWorker = options.createWorker ?? defaultWorker
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    // Wrap timer functions: a bare extracted `setTimeout` invoked as a method
    // (`this.setTimer(...)`) throws "Illegal invocation" in browsers. Arrow
    // wrappers also pick up fake timers installed after construction.
    const st = options.setTimeoutFn
    const ct = options.clearTimeoutFn
    this.setTimer = ((fn: TimerHandler, ms?: number, ...args: unknown[]) =>
      (st ?? ((f: TimerHandler, m?: number, ...a: unknown[]) => globalThis.setTimeout(f, m, ...a)))(fn, ms, ...args)) as typeof setTimeout
    this.clearTimer = ((id: ReturnType<typeof setTimeout>) =>
      (ct ?? ((i: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(i)))(id)) as typeof clearTimeout
  }

  private safeClearTimer(timer: ReturnType<typeof setTimeout> | null): void {
    if (timer === null) return
    try { this.clearTimer(timer) } catch { /* stale-timer ticket guard covers a failed clear */ }
  }

  stats(): MotionReviewPoolStats {
    return {
      constructions: this.constructions,
      idle: this.idle ? 1 : 0,
      leased: this.leased.size,
      reusedLeases: this.reusedLeases,
      freshLeases: this.freshLeases,
    }
  }

  /** Terminate the idle worker and reject every in-flight lease. Pool stays usable fresh. */
  dispose(): void {
    this.generation += 1
    if (this.idle) {
      const slot = this.idle
      this.idle = null
      this.safeClearTimer(slot.timer)
      try { slot.worker.terminate() } catch { /* already gone */ }
    }
    for (const job of [...this.leased]) job.invalidate()
  }

  /** Alias: lifecycle boundaries (project replacement / host disposal) call this. */
  invalidate(): void {
    this.dispose()
  }

  run(document: ProjectDocument, spec: AutomaticMotionReviewSpec, signal?: AbortSignal): Promise<AutomaticMotionReview> {
    return this.runKind('automatic', document, spec, signal) as Promise<AutomaticMotionReview>
  }

  /**
   * A2: clearance on the actual animated configuration via the same pool.
   * A response whose generation differs from the spec is rejected as stale;
   * pool dispose/abort and request-id mismatch behave as in `run`.
   */
  runAnimatedClearance(document: ProjectDocument, spec: AnimatedClearanceSpec, signal?: AbortSignal): Promise<AnimatedClearanceReview> {
    return this.runKind('animated-clearance', document, spec, signal) as Promise<AnimatedClearanceReview>
  }

  private runKind(kind: 'automatic' | 'animated-clearance', document: ProjectDocument, spec: AutomaticMotionReviewSpec | AnimatedClearanceSpec, signal?: AbortSignal): Promise<AutomaticMotionReview | AnimatedClearanceReview> {
    return new Promise<AutomaticMotionReview | AnimatedClearanceReview>((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('Review cancelled'))

      const generation = this.generation
      let worker: MotionReviewWorkerLike
      // Slot-bound leases may park their worker on validated success: a
      // reused idle worker, or a fresh worker started while the slot was
      // completely empty. Overflow workers (started while another lease is
      // in flight) are one-shot and always terminate (plan W1.1).
      let slotBound = false
      if (this.idle && this.idle.generation === generation) {
        slotBound = true
        const slot = this.idle
        this.idle = null
        this.safeClearTimer(slot.timer)
        worker = slot.worker
        this.reusedLeases += 1
      } else {
        if (this.idle) { // stale-generation idle (paranoia; dispose clears eagerly)
          const slot = this.idle
          this.idle = null
          this.safeClearTimer(slot.timer)
          try { slot.worker.terminate() } catch { /* already gone */ }
        }
        try {
          worker = this.createWorker()
        } catch (error) {
          reject(error instanceof Error ? error : new Error('Could not start motion review worker'))
          return
        }
        this.constructions += 1
        this.freshLeases += 1
        slotBound = this.leased.size === 0
      }

      const requestId = nextRequestId++
      const ticket = { id: requestId, generation }
      let settled = false

      const onMessage = (event: unknown) => {
        if (settled || ticket.generation !== this.generation) return
        const data = (event as { data?: unknown })?.data as
          { requestId?: unknown; result?: unknown; error?: unknown } | null | undefined
        if (!data || typeof data !== 'object' || data.requestId !== requestId) {
          fail(new Error('Motion review worker returned a mismatched request'))
          return
        }
        if (data.error) {
          fail(typeof data.error === 'string'
            ? new Error(data.error)
            : new Error('Motion review worker returned a malformed response'))
          return
        }
        if (!data.result || typeof data.result !== 'object' || Array.isArray(data.result)) {
          fail(new Error('Motion review worker returned a malformed response'))
          return
        }
        try {
          if (kind === 'animated-clearance') {
            succeed(assertAnimatedClearanceFresh(data.result as AnimatedClearanceReview, (spec as AnimatedClearanceSpec).generation))
          } else {
            succeed(data.result as AutomaticMotionReview)
          }
        } catch (error) {
          fail(error instanceof Error ? error : new Error('Motion review worker returned a stale result'))
        }
      }
      const onError = () => fail(new Error('Review interrupted'))
      const onAbort = () => fail(new Error('Review interrupted'))

      const detach = () => {
        signal?.removeEventListener('abort', onAbort)
        if (typeof worker.addEventListener === 'function' && typeof worker.removeEventListener === 'function') {
          worker.removeEventListener('message', onMessage as (e: unknown) => void)
          worker.removeEventListener('error', onError as (e: unknown) => void)
          worker.removeEventListener('messageerror', onError as (e: unknown) => void)
        } else {
          if (worker.onmessage === (onMessage as never)) worker.onmessage = null
          if (worker.onerror === (onError as never)) worker.onerror = null
          if (worker.onmessageerror === (onError as never)) worker.onmessageerror = null
        }
      }

      const pool = this
      const job: LeasedJob = { invalidate: () => fail(new Error('Review interrupted')) }
      this.leased.add(job)

      const parkOrTerminate = (healthy: boolean) => {
        if (!healthy || !slotBound || ticket.generation !== this.generation || this.idleTimeoutMs <= 0 || this.idle) {
          try { worker.terminate() } catch { /* already gone */ }
          return
        }
        const myTicket = ++this.parkingTicket
        const slot: IdleSlot = { worker, timer: null, generation: ticket.generation, ticket: myTicket }
        slot.timer = this.setTimer(() => {
          // Generation/ticket guard: only expire if this exact parking is still idle.
          if (this.idle === slot && slot.ticket === myTicket && slot.generation === this.generation) {
            this.idle = null
            try { worker.terminate() } catch { /* already gone */ }
          }
        }, this.idleTimeoutMs)
        // Do not keep a Node process alive solely for an idle worker.
        const t = slot.timer as unknown as { unref?: () => void }
        try { t.unref?.() } catch { /* fake timers may reject */ }
        this.idle = slot
      }

      const succeed = (result: AutomaticMotionReview | AnimatedClearanceReview) => {
        if (settled) return
        settled = true
        detach()
        pool.leased.delete(job)
        // Parking must never swallow the resolution (a throwing timer in a
        // browser previously hung every review): terminate on any failure.
        try { parkOrTerminate(true) } catch {
          try { worker.terminate() } catch { /* already gone */ }
        }
        resolve(result)
      }
      const fail = (error: Error) => {
        if (settled) return
        settled = true
        detach()
        pool.leased.delete(job)
        try { worker.terminate() } catch { /* already gone */ }
        reject(error)
      }

      if (typeof worker.addEventListener === 'function' && typeof worker.removeEventListener === 'function') {
        worker.addEventListener('message', onMessage as (e: unknown) => void)
        worker.addEventListener('error', onError as (e: unknown) => void)
        worker.addEventListener('messageerror', onError as (e: unknown) => void)
      } else {
        worker.onmessage = onMessage as (e: { data: unknown }) => void
        worker.onerror = onError as (e: unknown) => void
        worker.onmessageerror = onError as (e: unknown) => void
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      try {
        worker.postMessage({ kind, document: packAutomaticMotionReviewDocument(document, spec), spec, requestId })
      } catch (error) {
        fail(error instanceof Error ? error : new Error('Could not send motion review'))
      }
    })
  }
}

/** Shared default pool for standalone callers; editor APIs own a private pool. */
let sharedPool: MotionReviewWorkerPool | null = null
export function getSharedMotionReviewPool(): MotionReviewWorkerPool {
  sharedPool ??= new MotionReviewWorkerPool()
  return sharedPool
}

/** Terminate/reset the shared standalone pool (tests, host teardown). */
export function disposeSharedMotionReviewPool(): void {
  sharedPool?.dispose()
  sharedPool = null
}

export function runMotionReview(
  document: ProjectDocument,
  spec: AutomaticMotionReviewSpec,
  signal?: AbortSignal,
  options?: MotionReviewPoolOptions & { pool?: MotionReviewWorkerPool },
) {
  if (options?.pool) return options.pool.run(document, spec, signal)
  if (options?.createWorker || options?.idleTimeoutMs !== undefined) {
    // One-shot with caller-supplied factory/timeout: dispose after settle so
    // a parked worker in the throwaway pool is terminated, never retained.
    const pool = new MotionReviewWorkerPool(options)
    return pool.run(document, spec, signal).finally(() => pool.dispose())
  }
  return getSharedMotionReviewPool().run(document, spec, signal)
}

/**
 * Direct (non-worker) A2 review for hosts without a Worker: shares the
 * pool's signal/generation contract — aborted or stale-generation calls
 * throw `AnimatedClearanceError` instead of returning a false all-clear.
 */
export function runAnimatedClearanceReview(
  document: ProjectDocument,
  spec: AnimatedClearanceSpec,
  signal?: AbortSignal,
  expectedGeneration?: number | string,
): AnimatedClearanceReview {
  return reviewAnimatedClearance(document, spec, { signal, expectedGeneration })
}

export function runAnimatedClearanceInWorker(
  document: ProjectDocument,
  spec: AnimatedClearanceSpec,
  signal?: AbortSignal,
  options?: MotionReviewPoolOptions & { pool?: MotionReviewWorkerPool },
): Promise<AnimatedClearanceReview> {
  if (options?.pool) return options.pool.runAnimatedClearance(document, spec, signal)
  if (options?.createWorker || options?.idleTimeoutMs !== undefined) {
    const pool = new MotionReviewWorkerPool(options)
    return pool.runAnimatedClearance(document, spec, signal).finally(() => pool.dispose())
  }
  return getSharedMotionReviewPool().runAnimatedClearance(document, spec, signal)
}
