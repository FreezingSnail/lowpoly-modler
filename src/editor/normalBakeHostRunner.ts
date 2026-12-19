/**
 * Host-selected normal-bake executor (lowpoly-modler-a8h.13).
 *
 * Promotion decision (A13 evidence): the web host ships the portable Rust
 * bake crate via its locally generated Wasm worker; the desktop host ships
 * the native Rust command over the raw Tauri IPC frame. Both hosts keep the
 * optimized TypeScript kernel as a tested fallback:
 *
 * - web: the existing bake worker already reconstructs the request and runs
 *   `bakeNormalsKernel` when the local Wasm module is missing or fails to
 *   initialize (its diagnostics record the fallback reason);
 * - desktop: when the optional native command is unavailable (for example a
 *   build without the feature, or an IPC bridge that is not present), this
 *   runner selects the TypeScript worker for the still-owned request and
 *   remembers the backend is unavailable so later jobs do not retry it.
 *
 * Invalid input, cancellation, timeout and stale results are never retried
 * through the fallback; only a pre-result unavailable-backend rejection is.
 */

import {
  NativeNormalBakeClient,
  defaultNativeNormalBakeClient,
  isNativeNormalBakeUnavailableMessage,
  type NativeBakeInvoke,
} from '../desktop/normalBakeNative'
import { isDesktopRuntime } from '../desktop/runtime'
import {
  runNormalBake,
  type NormalBakeHandle,
  type NormalBakeKernelRequest,
  type NormalBakeKernelResult,
  type NormalBakeWorkerDiagnostics,
  type NormalBakeWorkerLike,
  type RunNormalBakeOptions,
} from '../paint/normalBakeKernel'

export type NormalBakeHost = 'web' | 'desktop'

export interface NormalBakeHostOptions extends RunNormalBakeOptions {
  /** Captured project generation for native stale-result rejection. */
  generation?: number
  currentGeneration?: () => number
}

export interface NormalBakeHostRunnerOptions {
  /** Host detector; defaults to the Tauri runtime check. */
  host?: () => NormalBakeHost
  /** Worker supervisor; defaults to the bundled local bake worker. */
  runWorker?: (
    request: NormalBakeKernelRequest,
    options: RunNormalBakeOptions,
  ) => NormalBakeHandle
  /** Native client factory; defaults to the process-wide desktop client. */
  createNativeClient?: () => NativeNormalBakeClient
  /** Optional shared diagnostics observer (never fails the bake). */
  onDiagnostics?: (diagnostics: NormalBakeWorkerDiagnostics) => void
  /** Test seam for the native raw IPC invoke. */
  nativeInvoke?: NativeBakeInvoke
  /** Test seam for worker construction; forwarded to the worker supervisor. */
  workerFactory?: () => NormalBakeWorkerLike
}

export function detectNormalBakeHost(): NormalBakeHost {
  return isDesktopRuntime() ? 'desktop' : 'web'
}

function cancelledResult(): NormalBakeKernelResult {
  return { ok: false, code: 'cancelled', message: 'Normal bake was cancelled' }
}

function unavailableReason(result: NormalBakeKernelResult): string | null {
  if (result.ok || result.code !== 'worker-error') return null
  return isNativeNormalBakeUnavailableMessage(result.message)
    ? result.message
    : null
}

export class NormalBakeHostRunner {
  readonly #host: () => NormalBakeHost
  readonly #runWorker: (
    request: NormalBakeKernelRequest,
    options: RunNormalBakeOptions,
  ) => NormalBakeHandle
  readonly #createNativeClient: () => NativeNormalBakeClient
  readonly #onDiagnostics?: (diagnostics: NormalBakeWorkerDiagnostics) => void
  readonly #workerFactory?: () => NormalBakeWorkerLike
  #native: NativeNormalBakeClient | null = null
  #nativeUnavailableReason: string | null = null

  constructor(options: NormalBakeHostRunnerOptions = {}) {
    this.#host = options.host ?? detectNormalBakeHost
    this.#runWorker = options.runWorker ?? runNormalBake
    this.#onDiagnostics = options.onDiagnostics
    this.#workerFactory = options.workerFactory
    if (options.createNativeClient !== undefined) {
      this.#createNativeClient = options.createNativeClient
    } else if (options.nativeInvoke !== undefined) {
      const invoke = options.nativeInvoke
      this.#createNativeClient = () => new NativeNormalBakeClient({ invoke })
    } else {
      this.#createNativeClient = defaultNativeNormalBakeClient
    }
  }

  /** Last recorded native-unavailable reason, or null while native is usable. */
  nativeUnavailableReason(): string | null {
    return this.#nativeUnavailableReason
  }

  /** Tear down the desktop client and forget a recorded unavailable state. */
  teardown(): void {
    this.#native?.teardown()
    this.#native = null
    this.#nativeUnavailableReason = null
  }

  /** Run one bake on the host-selected executor with its tested fallback. */
  run(
    request: NormalBakeKernelRequest,
    options: NormalBakeHostOptions = {},
  ): NormalBakeHandle {
    if (options.executor !== undefined && options.executor !== 'native') {
      return this.#startWorker(request, options, options.executor)
    }
    if (options.executor === 'native' || this.#host() === 'desktop') {
      return this.#runDesktop(request, options)
    }
    return this.#startWorker(request, options, 'wasm')
  }

  #startWorker(
    request: NormalBakeKernelRequest,
    options: NormalBakeHostOptions,
    executor: 'typescript' | 'wasm',
    fallbackReason?: string,
  ): NormalBakeHandle {
    const userObserver = options.onDiagnostics
    const runnerObserver = this.#onDiagnostics
    const observer =
      userObserver === undefined && runnerObserver === undefined
        ? undefined
        : (diagnostics: NormalBakeWorkerDiagnostics): void => {
            const reported =
              fallbackReason === undefined
                ? diagnostics
                : {
                    ...diagnostics,
                    fallback: diagnostics.fallback ?? fallbackReason,
                  }
            try {
              userObserver?.(reported)
            } catch {
              // Diagnostics are observational; never fail the bake.
            }
            if (runnerObserver !== userObserver) {
              try {
                runnerObserver?.(reported)
              } catch {
                // Diagnostics are observational; never fail the bake.
              }
            }
          }
    const workerFactory = options.workerFactory ?? this.#workerFactory
    const workerOptions: RunNormalBakeOptions = {
      ...options,
      executor,
      ...(workerFactory === undefined ? {} : { workerFactory }),
      ...(observer === undefined ? {} : { onDiagnostics: observer }),
    }
    return this.#runWorker(request, workerOptions)
  }

  #runDesktop(
    request: NormalBakeKernelRequest,
    options: NormalBakeHostOptions,
  ): NormalBakeHandle {
    if (this.#nativeUnavailableReason !== null) {
      return this.#startWorker(
        request,
        options,
        'typescript',
        `Native backend unavailable: ${this.#nativeUnavailableReason}`,
      )
    }
    if (this.#native === null) {
      this.#native = this.#createNativeClient()
    }
    const client = this.#native
    let current: NormalBakeHandle | null = null
    let settled = false
    let cancelRequested = false
    let resolveOuter: (result: NormalBakeKernelResult) => void = () => {}
    const promise = new Promise<NormalBakeKernelResult>((resolve) => {
      resolveOuter = resolve
    })
    const finish = (result: NormalBakeKernelResult): void => {
      if (settled) return
      settled = true
      resolveOuter(result)
    }
    const observer = (diagnostics: NormalBakeWorkerDiagnostics): void => {
      try {
        options.onDiagnostics?.(diagnostics)
      } catch {
        // Diagnostics are observational; never fail the bake.
      }
      if (this.#onDiagnostics !== options.onDiagnostics) {
        try {
          this.#onDiagnostics?.(diagnostics)
        } catch {
          // Diagnostics are observational; never fail the bake.
        }
      }
    }
    const nativeHandle = client.run(request, {
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.limits === undefined ? {} : { limits: options.limits }),
      ...(options.generation === undefined ? {} : { generation: options.generation }),
      ...(options.currentGeneration === undefined
        ? {}
        : { currentGeneration: options.currentGeneration }),
      ...(options.onDiagnostics === undefined && this.#onDiagnostics === undefined
        ? {}
        : { onDiagnostics: observer }),
    })
    current = nativeHandle

    void nativeHandle.promise.then(
      (nativeResult) => {
        if (settled) return
        if (cancelRequested || options.signal?.aborted) {
          finish(cancelledResult())
          return
        }
        const reason = unavailableReason(nativeResult)
        if (reason === null) {
          finish(nativeResult)
          return
        }
        this.#nativeUnavailableReason = reason
        if (cancelRequested) {
          finish(cancelledResult())
          return
        }
        const fallback = this.#startWorker(
          request,
          options,
          'typescript',
          `Native backend unavailable: ${reason}`,
        )
        current = fallback
        void fallback.promise.then(
          (result) => finish(result),
          (error: unknown) =>
            finish({
              ok: false,
              code: 'worker-error',
              message:
                error instanceof Error
                  ? error.message
                  : 'Normal bake fallback worker failed',
            }),
        )
      },
      (error: unknown) => {
        const message =
          error instanceof Error
            ? error.message
            : 'Normal bake native executor failed before returning a result'
        if (cancelRequested || options.signal?.aborted) {
          finish(cancelledResult())
          return
        }
        if (isNativeNormalBakeUnavailableMessage(message)) {
          this.#nativeUnavailableReason = message
          const fallback = this.#startWorker(
            request,
            options,
            'typescript',
            `Native backend unavailable: ${message}`,
          )
          current = fallback
          void fallback.promise.then(
            (result) => finish(result),
            (fallbackError: unknown) =>
              finish({
                ok: false,
                code: 'worker-error',
                message:
                  fallbackError instanceof Error
                    ? fallbackError.message
                    : 'Normal bake fallback worker failed',
              }),
          )
          return
        }
        finish({ ok: false, code: 'worker-error', message })
      },
    )

    return {
      promise,
      cancel: () => {
        cancelRequested = true
        if (current !== null) current.cancel()
        else finish(cancelledResult())
      },
    }
  }
}

let defaultRunner: NormalBakeHostRunner | null = null

export function defaultNormalBakeHostRunner(): NormalBakeHostRunner {
  if (defaultRunner === null) {
    defaultRunner = new NormalBakeHostRunner()
  }
  return defaultRunner
}
