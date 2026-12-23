import { parentPort } from 'node:worker_threads'
import { performance } from 'node:perf_hooks'
import { reviewMotion } from '../../src/editor/automaticMotionReview.ts'

parentPort.on('message', ({ id, document, spec, injectStale = false }) => {
  if (injectStale) parentPort.postMessage({ id: id - 1, result: { stale: true } })
  const started = performance.now()
  try {
    const result = reviewMotion(document, spec)
    parentPort.postMessage({ id, result, reviewMs: performance.now() - started })
  } catch (error) {
    parentPort.postMessage({ id, error: error instanceof Error ? error.message : String(error) })
  }
})
parentPort.postMessage({ ready: true })
