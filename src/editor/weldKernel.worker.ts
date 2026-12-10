/**
 * Local Weld union worker.
 *
 * Loads the pinned Manifold WASM module from bundled local assets only
 * (Vite emits `manifold.wasm` next to this chunk via the `?url` import) and
 * runs `unionWeldOperands` from `weldKernel.ts`. One job per worker instance
 * in production: the client terminates the worker when the job settles,
 * which also releases the WASM heap. Manifold handles are deleted inside
 * `unionWeldOperands` on every path.
 */

import Module from 'manifold-3d/manifold'
import type { ManifoldToplevel } from 'manifold-3d/manifold'
import wasmUrl from 'manifold-3d/manifold.wasm?url'
import {
  unionWeldOperands,
  type WeldUnionRequest,
  type WeldUnionResponse,
} from './weldKernel'

let apiPromise: Promise<ManifoldToplevel> | null = null

function loadApi(): Promise<ManifoldToplevel> {
  apiPromise ??= Module({
    locateFile: () => wasmUrl,
  })
  return apiPromise
}

self.addEventListener('message', async (event: MessageEvent<WeldUnionRequest>) => {
  const request = event.data
  let response: WeldUnionResponse
  try {
    if (request === null || typeof request !== 'object' || request.type !== 'weld-union') {
      throw new Error('Malformed Weld union request')
    }
    const api = await loadApi()
    const result = unionWeldOperands(api, request.operands, request.tolerance)
    response = { type: 'weld-union-result', result }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    response = {
      type: 'weld-union-result',
      result: {
        ok: false,
        kind: 'kernel-error',
        message: `Weld worker failed: ${message}`,
      },
    }
  }
  const transfer: Transferable[] = []
  if (response.result.ok) {
    transfer.push(
      response.result.positions.buffer,
      response.result.triangleIndices.buffer,
      response.result.sourceTriangleIndices.buffer,
    )
  }
  ;(self as unknown as Worker).postMessage(response, transfer)
})
