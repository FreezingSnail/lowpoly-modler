/**
 * Local geometry-to-normal bake worker (8ya.1).
 *
 * Runs the pure `bakeNormalsKernel` from `normalBakeKernel.ts` off the UI
 * thread. One job per worker instance: the client (`runNormalBake`)
 * terminates the worker when the job settles — success, failure, timeout
 * or cancellation — which releases the raster buffers. Malformed requests
 * resolve as typed worker-error failures; the kernel result (including
 * budget/conflict/cancellation codes) travels back verbatim.
 */

import {
  bakeNormalsKernel,
  type NormalBakeKernelRequest,
  type NormalBakeWorkerResponse,
} from './normalBakeKernel'

self.addEventListener(
  'message',
  (event: MessageEvent<NormalBakeKernelRequest>) => {
    const request = event.data
    let response: NormalBakeWorkerResponse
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
      const result = bakeNormalsKernel(request)
      response = { type: 'geometry-normal-bake-result', requestId, result }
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
      }
    }
    const transfer: Transferable[] = []
    if (response.result.ok) {
      for (const page of response.result.pages) {
        transfer.push(page.pixels.buffer as ArrayBuffer)
      }
    }
    ;(self as unknown as Worker).postMessage(response, transfer)
  },
)
