/**
 * Local geometry-to-normal bake worker (8ya.1 + lowpoly-modler-a8h.11).
 *
 * Runs the pure `bakeNormalsKernel` from `normalBakeKernel.ts` off the UI
 * thread. One job per worker instance: the client (`runNormalBake`)
 * terminates the worker when the job settles — success, failure, timeout
 * or cancellation — which releases the raster buffers. Malformed requests
 * resolve as typed worker-error failures; the kernel result (including
 * budget/conflict/cancellation codes) travels back verbatim.
 *
 * Web host default (a8h.13): `NormalBakeHostRunner` requests `executor:
 * 'wasm'` so the worker packs the same A4 job into the versioned binary
 * frame and runs the portable Rust crate through locally generated
 * wasm-bindgen assets. If those assets are missing or fail to initialize,
 * the worker reconstructs the TypeScript path from its still-owned request
 * buffers and records the fallback in optional diagnostics. Requests with no
 * executor keep the direct TypeScript path.
 */

import {
  NORMAL_BAKE_DEFAULT_LIMITS,
  bakeNormalsKernel,
  type NormalBakeKernelRequest,
  type NormalBakeKernelResult,
  type NormalBakeWorkerDiagnostics,
  type NormalBakeWorkerResponse,
} from './normalBakeKernel'
import {
  executePackedNormalBake,
  loadNormalBakeWasm,
} from './normalBakeWasm'

async function bakeWithWasm(
  request: NormalBakeKernelRequest,
): Promise<{ result: NormalBakeKernelResult; diagnostics: NormalBakeWorkerDiagnostics }> {
  const started = performance.now()
  try {
    const initStarted = performance.now()
    const module = await loadNormalBakeWasm()
    const initMs = performance.now() - initStarted
    const execution = executePackedNormalBake(
      request,
      module,
      NORMAL_BAKE_DEFAULT_LIMITS,
    )
    return {
      result: execution.result,
      diagnostics: {
        executor: 'wasm',
        initMs,
        packMs: execution.timings.packMs,
        copyInBytes: execution.timings.copyInBytes,
        bakeMs: execution.timings.bakeMs,
        copyOutBytes: execution.timings.copyOutBytes,
        unpackMs: execution.timings.unpackMs,
        ...(execution.wasmMemoryBytes === null
          ? {}
          : { wasmMemoryBytes: execution.wasmMemoryBytes }),
        totalMs: performance.now() - started,
      },
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const kernelStarted = performance.now()
    const result = bakeNormalsKernel(request)
    return {
      result,
      diagnostics: {
        executor: 'typescript',
        fallback: reason,
        kernelMs: performance.now() - kernelStarted,
        totalMs: performance.now() - started,
      },
    }
  }
}

function bakeWithTypeScript(
  request: NormalBakeKernelRequest,
): { result: NormalBakeKernelResult; diagnostics: NormalBakeWorkerDiagnostics } {
  const started = performance.now()
  const result = bakeNormalsKernel(request)
  const elapsed = performance.now() - started
  return {
    result,
    diagnostics: {
      executor: 'typescript',
      kernelMs: elapsed,
      totalMs: elapsed,
    },
  }
}

async function handleRequest(request: NormalBakeKernelRequest): Promise<void> {
  let response: NormalBakeWorkerResponse
  let diagnostics: NormalBakeWorkerDiagnostics | undefined
  const requestId =
    request !== null &&
    typeof request === 'object' &&
    typeof request.requestId === 'number' &&
    Number.isFinite(request.requestId)
      ? request.requestId
      : 0
  try {
    if (
      request === null ||
      typeof request !== 'object' ||
      request.type !== 'geometry-normal-bake'
    ) {
      throw new Error('Malformed Normal bake request')
    }
    const outcome =
      request.executor === 'wasm'
        ? await bakeWithWasm(request)
        : bakeWithTypeScript(request)
    diagnostics = outcome.diagnostics
    response = {
      type: 'geometry-normal-bake-result',
      requestId,
      result: outcome.result,
      diagnostics,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    response = {
      type: 'geometry-normal-bake-result',
      requestId,
      result: {
        ok: false,
        code: 'worker-error',
        message: `Normal bake worker failed: ${message}`,
      },
      ...(diagnostics === undefined ? {} : { diagnostics }),
    }
  }
  const transfer: Transferable[] = []
  if (response.result.ok) {
    for (const page of response.result.pages) {
      transfer.push(page.pixels.buffer as ArrayBuffer)
    }
  }
  ;(self as unknown as Worker).postMessage(response, transfer)
}

self.addEventListener('message', (event: MessageEvent<NormalBakeKernelRequest>) => {
  void handleRequest(event.data)
})
