/**
 * Permanent benchmark worker fixture (lowpoly-modler-a8h.4), NOT
 * production code. Hosts the real `bakeNormalsKernel` inside a
 * `node:worker_threads` worker so benchmark evidence can exercise the
 * actual kernel off the caller thread with real message transfer and
 * termination while toggling the test-only spatial bucket cache and
 * returning deterministic query counters.
 */

import { parentPort } from 'node:worker_threads'
import {
  bakeNormalsKernel,
  type NormalBakeKernelRequest,
  type NormalBakeKernelResult,
  type NormalBakeQueryCounters,
} from './normalBakeKernel'

interface FixtureWorkerRequest {
  request: NormalBakeKernelRequest
  cacheSpatialBuckets: boolean
}

interface FixtureWorkerResponse {
  result: NormalBakeKernelResult
  counters: NormalBakeQueryCounters
  kernelMs: number
}

if (parentPort !== null) {
  const port = parentPort
  port.on('message', (message: FixtureWorkerRequest) => {
    let counters: NormalBakeQueryCounters | null = null
    const started = performance.now()
    const result = bakeNormalsKernel(message.request, {
      cacheSpatialBuckets: message.cacheSpatialBuckets,
      onQueryCounters: (value) => {
        counters = value
      },
    })
    const kernelMs = performance.now() - started
    if (counters === null) {
      throw new Error('Fixture worker did not capture query counters')
    }
    const response: FixtureWorkerResponse = { result, counters, kernelMs }
    const transfer: ArrayBuffer[] = []
    if (result.ok) {
      for (const page of result.pages) transfer.push(page.pixels.buffer as ArrayBuffer)
    }
    port.postMessage(response, transfer)
  })
}
