import type { ProjectDocument } from '../editor/document'
import {
  packAutomaticMotionReviewDocument,
  type AutomaticMotionReview,
  type AutomaticMotionReviewSpec,
} from '../editor/automaticMotionReview'

let nextRequestId = 1

export function runMotionReview(document: ProjectDocument, spec: AutomaticMotionReviewSpec, signal?: AbortSignal) {
  return new Promise<AutomaticMotionReview>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Review cancelled'))
    let worker: Worker
    try {
      worker = new Worker(new URL('../editor/motionReview.worker.ts', import.meta.url), { type: 'module' })
    } catch (error) {
      reject(error instanceof Error ? error : new Error('Could not start motion review worker'))
      return
    }
    const requestId = nextRequestId++
    let settled = false
    function finish() {
      if (settled) return false
      settled = true
      signal?.removeEventListener('abort', cancel)
      worker.terminate()
      return true
    }
    function cancel() {
      if (finish()) reject(new Error('Review interrupted'))
    }
    signal?.addEventListener('abort', cancel, { once: true })
    worker.onerror = worker.onmessageerror = () => cancel()
    worker.onmessage = ({ data }) => {
      if (settled) return
      if (data.requestId !== requestId) {
        if (finish()) reject(new Error('Motion review worker returned a mismatched request'))
        return
      }
      if (!finish()) return
      if (data.error) reject(new Error(data.error))
      else resolve(data.result)
    }
    try {
      worker.postMessage({ document: packAutomaticMotionReviewDocument(document, spec), spec, requestId })
    } catch (error) {
      if (finish()) reject(error instanceof Error ? error : new Error('Could not send motion review'))
    }
  })
}
