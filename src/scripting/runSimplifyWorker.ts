import type { ProjectDocument } from '../editor/document'
import type { PartViewState } from '../editor/editability'
import type { SimplifyPreviewRow } from './editDsl'

export interface SimplifyWorkerOutput {
  rows: SimplifyPreviewRow[]
  document?: ProjectDocument
}

interface WorkerMessage {
  id: number
  type: 'progress' | 'result' | 'error'
  completed?: number
  total?: number
  result?: SimplifyWorkerOutput
  message?: string
}

let nextRequestId = 1

/** Run one read-only preview or prepared simplification pass off the UI thread. */
export function runSimplifyWorker(
  document: ProjectDocument,
  viewState: PartViewState,
  commit: boolean,
  signal: AbortSignal,
  progress: (completed: number, total: number) => void,
  targetRatio?: number,
): Promise<SimplifyWorkerOutput> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException('The operation was aborted', 'AbortError'))
      return
    }
    const worker = new Worker(new URL('./simplifyWorker.ts', import.meta.url), { type: 'module' })
    const id = nextRequestId++
    let settled = false
    const cleanup = (): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', abort)
      worker.terminate()
    }
    const abort = (): void => {
      cleanup()
      reject(new DOMException('The operation was aborted', 'AbortError'))
    }
    signal.addEventListener('abort', abort, { once: true })
    worker.onmessage = (event: MessageEvent<WorkerMessage>): void => {
      const message = event.data
      if (message.id !== id) return
      if (message.type === 'progress') {
        progress(message.completed ?? 0, message.total ?? 0)
        return
      }
      cleanup()
      if (message.type === 'error') {
        reject(new Error(message.message ?? 'worker-failed'))
      } else if (message.result) {
        resolve(message.result)
      } else {
        reject(new Error('worker-failed'))
      }
    }
    worker.onerror = (event): void => {
      cleanup()
      reject(new Error(event.message || 'worker-failed'))
    }
    worker.onmessageerror = () => {
      cleanup()
      reject(new Error('Invalid simplification worker response'))
    }
    try {
      worker.postMessage({ id, document, viewState, commit, targetRatio })
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}
