import type { ProjectDocument } from '../editor/document'
import type { AutomaticMotionReview, AutomaticMotionReviewSpec } from '../editor/automaticMotionReview'

export function runMotionReview(document: ProjectDocument, spec: AutomaticMotionReviewSpec, signal?: AbortSignal) {
  return new Promise<AutomaticMotionReview>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Review cancelled'))
    const worker = new Worker(new URL('../editor/motionReview.worker.ts', import.meta.url), { type: 'module' })
    function finish() {
      signal?.removeEventListener('abort', cancel)
      worker.terminate()
    }
    function cancel() {
      finish()
      reject(new Error('Review interrupted'))
    }
    signal?.addEventListener('abort', cancel, { once: true })
    worker.onerror = worker.onmessageerror = cancel
    worker.onmessage = ({ data }) => {
      finish()
      if (data.error) reject(new Error(data.error))
      else resolve(data.result)
    }
    try { worker.postMessage({ document, spec }) } catch { cancel() }
  })
}
