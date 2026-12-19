/**
 * Native Rust normal-bake client (lowpoly-modler-a8h.12, promoted on
 * desktop by a8h.13).
 *
 * Sends one bounded versioned `LPBJ` job frame as the raw Tauri request body
 * (A9 convention) and decodes one `LPRJ` response frame. The Rust command
 * runs the shared `modler-normal-bake` crate off the event loop and polls
 * cancellation between receiver rows. This client owns the per-request
 * pending state: timeout, cancellation, teardown and generation changes
 * settle the handle once, dispatch the Rust cancel frame and reject late or
 * mismatched replies without publishing partial state. No job persists after
 * settlement.
 *
 * The desktop host enables the `normal-bake-native` Cargo feature by default;
 * `NormalBakeHostRunner` falls back to the optimized TypeScript worker if the
 * command is unavailable (for example a build without the feature).
 */

import { invoke } from '@tauri-apps/api/core'
import {
  NORMAL_BAKE_DEFAULT_LIMITS,
  estimateNormalBakeWork,
  type NormalBakeErrorCode,
  type NormalBakeHandle,
  type NormalBakeKernelRequest,
  type NormalBakeKernelResult,
  type NormalBakeLimits,
  type NormalBakeWorkerDiagnostics,
} from '../paint/normalBakeKernel'
import {
  packNormalBakeJobCancel,
  packNormalBakeJobRequest,
  unpackNormalBakeJobResponse,
} from '../paint/normalBakePacked'

export type NativeBakeInvoke = (command: string, body: Uint8Array) => Promise<unknown>

export interface NormalBakeNativeOptions {
  signal?: AbortSignal
  timeoutMs?: number
  limits?: NormalBakeLimits
  /** Capture the project generation; a changed generation rejects the result. */
  generation?: number
  currentGeneration?: () => number
  /** Test seam: explicit nonzero job id (must not collide with pending). */
  jobId?: number
  onDiagnostics?: (diagnostics: NormalBakeWorkerDiagnostics) => void
  /** Test/runtime injection of the raw Tauri invoke function. */
  invoke?: NativeBakeInvoke
}

export interface NativeBakeClientOptions {
  invoke?: NativeBakeInvoke
  now?: () => number
  /** Test seam: starting job id (defaults to 1). */
  firstJobId?: number
}

interface PendingJob {
  jobId: number
  token: number
  cancelRequested: boolean
  settled: boolean
  resolve: (result: NormalBakeKernelResult) => void
  cleanup: () => void
}

const DEFAULT_TIMEOUT_MS = 120_000

/**
 * Invoke rejection text that means the optional desktop bake command (or
 * Tauri IPC bridge) is unavailable, rather than a real bake failure. The
 * host runner may select the tested TypeScript supervisor fallback only for
 * these startup/transport rejections (lowpoly-modler-a8h.13).
 */
const NATIVE_UNAVAILABLE_PATTERN =
  /(?:command\s+[`'"]?normal_bake_job\b|normal_bake_job[`'"]?\s+(?:is\s+)?(?:not found|not registered|unavailable)|unknown command|command .*not found|not registered|reading\s+[`'"]invoke|__TAURI_INTERNALS__|normal bake native backend (?:is )?unavailable)/iu

export function isNativeNormalBakeUnavailableMessage(message: string): boolean {
  return NATIVE_UNAVAILABLE_PATTERN.test(message)
}

function defaultInvoke(command: string, body: Uint8Array): Promise<unknown> {
  // Raw `Uint8Array` payload: Tauri sends it as application/octet-stream,
  // matching the A9 project/export raw request convention.
  return invoke<unknown>(command, body as never)
}

function responseBytes(value: unknown): Uint8Array {
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  }
  throw new Error('Normal bake native executor returned a malformed response')
}

function failure(code: NormalBakeErrorCode, message: string): NormalBakeKernelResult {
  return { ok: false, code, message }
}

/**
 * One desktop window's native bake client. Pending entries are keyed by job
 * id and a monotonic token; each settles at most once and removes itself.
 */
export class NativeNormalBakeClient {
  readonly #invoke: NativeBakeInvoke
  readonly #now: () => number
  readonly #pending = new Map<number, PendingJob>()
  #nextJobId: number
  #token = 0
  #disposed = false

  constructor(options: NativeBakeClientOptions = {}) {
    this.#invoke = options.invoke ?? defaultInvoke
    this.#now = options.now ?? (() => performance.now())
    if (
      options.firstJobId !== undefined &&
      (!Number.isSafeInteger(options.firstJobId) || options.firstJobId < 1)
    ) {
      throw new Error('Normal bake native client firstJobId must be a positive safe integer')
    }
    this.#nextJobId = options.firstJobId ?? 1
  }

  /** Number of unsettled jobs; always zero after settlement/teardown. */
  pendingCount(): number {
    return this.#pending.size
  }

  #allocateJobId(requested?: number): number {
    if (requested !== undefined) {
      if (!Number.isSafeInteger(requested) || requested < 1) {
        throw new Error('Normal bake native job id must be a positive safe integer')
      }
      if (this.#pending.has(requested)) {
        throw new Error(`Normal bake job ${requested} is already active in this window`)
      }
      return requested
    }
    for (let attempts = 0; attempts < 1024; attempts += 1) {
      const candidate = this.#nextJobId
      this.#nextJobId =
        this.#nextJobId >= Number.MAX_SAFE_INTEGER ? 1 : this.#nextJobId + 1
      if (!this.#pending.has(candidate)) return candidate
    }
    throw new Error('Normal bake native client has no free job id')
  }

  #sendCancel(jobId: number): void {
    try {
      const frame = packNormalBakeJobCancel(jobId)
      void Promise.resolve(this.#invoke('normal_bake_cancel', frame)).catch(() => {
        // Cancellation is best effort; a settled client ignores late replies
        // and the Rust lease cleans up on its next row check.
      })
    } catch {
      // A malformed local job id can never cancel a real Rust job.
    }
  }

  /** Tear down the client: cancel and settle every pending job once. */
  teardown(): void {
    this.#disposed = true
    this.#token += 1
    const entries = [...this.#pending.values()]
    this.#pending.clear()
    for (const pending of entries) {
      if (pending.settled) continue
      pending.settled = true
      pending.cancelRequested = true
      pending.cleanup()
      pending.resolve(failure('cancelled', 'Normal bake cancelled · native executor torn down'))
    }
    for (const pending of entries) this.#sendCancel(pending.jobId)
  }

  /** Run one packed native bake job; never rejects. */
  run(
    request: NormalBakeKernelRequest,
    options: NormalBakeNativeOptions = {},
  ): NormalBakeHandle {
    let resolvePromise: (result: NormalBakeKernelResult) => void = () => {}
    const promise = new Promise<NormalBakeKernelResult>((resolve) => {
      resolvePromise = resolve
    })
    const invokeFn = options.invoke ?? this.#invoke
    const now = this.#now

    if (this.#disposed) {
      resolvePromise(failure('cancelled', 'Normal bake native executor is torn down'))
      return { promise, cancel: () => {} }
    }
    const limits = options.limits ?? NORMAL_BAKE_DEFAULT_LIMITS
    const estimateError = estimateNormalBakeWork(request, limits)
    if (estimateError !== null) {
      const code: NormalBakeErrorCode =
        estimateError.includes('limit is') || estimateError.includes('limit')
          ? 'budget-exceeded'
          : 'invalid-input'
      resolvePromise(failure(code, estimateError))
      return { promise, cancel: () => {} }
    }
    if (options.signal?.aborted) {
      resolvePromise(
        failure('cancelled', 'Normal bake was cancelled before it started'),
      )
      return { promise, cancel: () => {} }
    }
    if (
      options.generation !== undefined &&
      options.currentGeneration !== undefined &&
      options.currentGeneration() !== options.generation
    ) {
      resolvePromise(
        failure('stale', 'Normal bake result discarded · generation changed before start'),
      )
      return { promise, cancel: () => {} }
    }

    let jobId: number
    try {
      jobId = this.#allocateJobId(options.jobId)
    } catch (error) {
      resolvePromise(
        failure(
          'worker-error',
          error instanceof Error ? error.message : 'Normal bake job could not start',
        ),
      )
      return { promise, cancel: () => {} }
    }

    const started = now()
    const token = (this.#token += 1)
    let timer: ReturnType<typeof setTimeout> | null = null
    let settled = false
    const pending: PendingJob = {
      jobId,
      token,
      cancelRequested: false,
      settled: false,
      resolve: resolvePromise,
      cleanup: () => {
        if (timer !== null) clearTimeout(timer)
        timer = null
        options.signal?.removeEventListener('abort', onAbort)
      },
    }
    this.#pending.set(jobId, pending)

    const settle = (result: NormalBakeKernelResult, dispatchCancel: boolean): void => {
      if (settled) return
      settled = true
      pending.settled = true
      pending.cleanup()
      if (this.#pending.get(jobId) === pending) {
        this.#pending.delete(jobId)
      }
      if (dispatchCancel && !pending.cancelRequested) {
        pending.cancelRequested = true
        this.#sendCancel(jobId)
      }
      resolvePromise(result)
    }

    function onAbort(): void {
      settle(failure('cancelled', 'Normal bake was cancelled'), true)
    }

    const timeoutMs =
      options.timeoutMs !== undefined &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_TIMEOUT_MS
    timer = setTimeout(() => {
      settle(failure('timeout', 'Normal bake timed out in the native executor'), true)
    }, timeoutMs)
    options.signal?.addEventListener('abort', onAbort, { once: true })

    let packed: Uint8Array
    try {
      packed = packNormalBakeJobRequest(jobId, request, limits)
    } catch (error) {
      settle(
        failure(
          'invalid-input',
          error instanceof Error ? error.message : 'Normal bake request could not be packed',
        ),
        false,
      )
      return { promise, cancel: () => settle(failure('cancelled', 'Normal bake was cancelled'), true) }
    }

    const invokeStarted = now()
    void Promise.resolve()
      .then(() => invokeFn('normal_bake_job', packed))
      .then(
      (rawResponse) => {
        const invokeMs = now() - invokeStarted
        // Late replies after timeout/cancel/teardown are discarded by token
        // and pending-map ownership; nothing is published or logged as state.
        if (settled || this.#pending.get(jobId)?.token !== token) return
        let decoded: ReturnType<typeof unpackNormalBakeJobResponse>
        try {
          decoded = unpackNormalBakeJobResponse(responseBytes(rawResponse))
        } catch (error) {
          settle(
            failure(
              'worker-error',
              error instanceof Error
                ? `Normal bake native response is malformed: ${error.message}`
                : 'Normal bake native response is malformed',
            ),
            false,
          )
          return
        }
        if (decoded.jobId !== jobId) {
          settle(
            failure(
              'stale',
              `Normal bake native result job id ${decoded.jobId} does not match active job ${jobId}`,
            ),
            false,
          )
          return
        }
        if (
          options.generation !== undefined &&
          options.currentGeneration !== undefined &&
          options.currentGeneration() !== options.generation
        ) {
          settle(
            failure(
              'stale',
              'Normal bake native result discarded · project generation changed while baking',
            ),
            true,
          )
          return
        }
        if (decoded.status === 'rejected') {
          const message = decoded.message ?? 'Normal bake native job was rejected'
          settle(
            failure(
              /stale|superseded/iu.test(message) ? 'stale' : 'worker-error',
              message,
            ),
            false,
          )
          return
        }
        const unpackFinished = now()
        const result: NormalBakeKernelResult =
          decoded.status === 'cancelled'
            ? failure('cancelled', 'Normal bake was cancelled')
            : decoded.result ?? failure('worker-error', 'Normal bake native response is missing its result')
        const diagnostics: NormalBakeWorkerDiagnostics = {
          executor: 'native',
          jobId,
          packMs: invokeStarted - started,
          transportInBytes: packed.byteLength,
          ipcMs: invokeMs,
          bakeMs: decoded.kernelNanos / 1_000_000,
          kernelNanos: decoded.kernelNanos,
          transportOutBytes: responseBytes(rawResponse).byteLength,
          unpackMs: now() - unpackFinished,
          totalMs: now() - started,
        }
        try {
          options.onDiagnostics?.(diagnostics)
        } catch {
          // Diagnostics are observational; never fail the bake.
        }
        settle(result, false)
      },
      (cause: unknown) => {
        if (settled || this.#pending.get(jobId)?.token !== token) return
        const message =
          typeof cause === 'string'
            ? cause
            : cause instanceof Error
              ? cause.message
              : 'Normal bake native executor invocation failed'
        const code: NormalBakeErrorCode = /Normal bake job frame/u.test(message)
          ? 'invalid-input'
          : 'worker-error'
        settle(failure(code, message), false)
      },
    )

    return {
      promise,
      cancel: () => {
        settle(failure('cancelled', 'Normal bake was cancelled'), true)
      },
    }
  }
}

let defaultClient: NativeNormalBakeClient | null = null

export function defaultNativeNormalBakeClient(): NativeNormalBakeClient {
  if (defaultClient === null) defaultClient = new NativeNormalBakeClient()
  return defaultClient
}

/** Tear down the process-wide client (tests / window teardown). */
export function teardownDefaultNativeNormalBakeClient(): void {
  defaultClient?.teardown()
  defaultClient = null
}

/** Run one native bake on the process-wide client (web comparison/desktop). */
export function runNormalBakeNative(
  request: NormalBakeKernelRequest,
  options: NormalBakeNativeOptions = {},
): NormalBakeHandle {
  return defaultNativeNormalBakeClient().run(request, options)
}
