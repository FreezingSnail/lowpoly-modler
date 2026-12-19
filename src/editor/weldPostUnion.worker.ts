/**
 * Local post-union Weld worker.
 *
 * Runs `runWeldPostUnionJob` (exterior reconstruction, surface mapping and
 * bake rasterization) in a fresh bundled module worker per attempt. The
 * client terminates it on every terminal path; phase progress messages let
 * the caller report cancellation against the active phase. Owned input
 * buffers arrive transferred; the new bake sheet pixel buffer is transferred
 * back. Malformed requests or thrown jobs resolve as typed worker errors.
 */

import {
  runWeldPostUnionJob,
  type WeldPostUnionPhase,
  type WeldPostUnionPhaseMessage,
  type WeldPostUnionRequest,
  type WeldPostUnionResponse,
  type WeldPostUnionWorkerResult,
} from './weldPostUnion'

function postPhase(requestId: number, phase: WeldPostUnionPhase): void {
  const message: WeldPostUnionPhaseMessage = {
    type: 'weld-post-union-phase',
    requestId,
    phase,
  }
  ;(self as unknown as Worker).postMessage(message)
}

self.addEventListener(
  'message',
  (event: MessageEvent<WeldPostUnionRequest>) => {
    const request = event.data
    const requestId =
      request !== null &&
      typeof request === 'object' &&
      typeof request.requestId === 'number' &&
      Number.isFinite(request.requestId)
        ? request.requestId
        : 0
    let result: WeldPostUnionWorkerResult
    try {
      if (
        request === null ||
        typeof request !== 'object' ||
        request.type !== 'weld-post-union' ||
        typeof request.requestId !== 'number'
      ) {
        throw new Error('Malformed Weld surface request')
      }
      result = runWeldPostUnionJob(request, {
        onPhase: (phase) => postPhase(request.requestId, phase),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      result = {
        ok: false,
        kind: 'worker-error',
        stage: 'surface-worker',
        message: `Weld surface worker failed: ${message}`,
      }
    }
    const transfer: Transferable[] = []
    if (result.ok) {
      for (const texture of result.textureAdditions) {
        const pixels = texture.pixels
        if (
          pixels.buffer instanceof ArrayBuffer &&
          pixels.byteOffset === 0 &&
          pixels.byteLength === pixels.buffer.byteLength
        ) {
          transfer.push(pixels.buffer)
        }
      }
    }
    const response: WeldPostUnionResponse = {
      type: 'weld-post-union-result',
      requestId,
      result,
    }
    ;(self as unknown as Worker).postMessage(response, transfer)
  },
)
