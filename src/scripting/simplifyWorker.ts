import { classifyReduction } from './reductionCandidate'
import type { ProjectDocument } from '../editor/document'
import type { PartViewState } from '../editor/editability'
import { classifySimplifyPart } from './simplifyClassification'

interface SimplifyWorkerRequest {
  id: number
  document: ProjectDocument
  viewState: PartViewState
  commit: boolean
  targetRatio?: number
}

interface SimplifyWorkerResult {
  rows: unknown[]
  document?: ProjectDocument
}

const workerScope = self as unknown as { onmessage: (event: MessageEvent<SimplifyWorkerRequest>) => void; postMessage(message: unknown): void }

workerScope.onmessage = async (event: MessageEvent<SimplifyWorkerRequest>) => {
  const { id, document, viewState, commit } = event.data
  try {
    let nextDocument = document
    const rows = []
    for (let index = 0; index < document.parts.length; index += 1) {
      const part = document.parts[index]
      const classified = event.data.targetRatio === undefined ? classifySimplifyPart(nextDocument, part, viewState)
        : await classifyReduction(nextDocument, part, viewState, event.data.targetRatio)
      rows.push(classified.row)
      if (commit && classified.simplifiedPart) {
        nextDocument = {
          ...nextDocument,
          parts: nextDocument.parts.map((candidate) =>
            candidate.id === part.id ? classified.simplifiedPart! : candidate),
          ...(classified.simplifiedTextures
            ? { textures: classified.simplifiedTextures }
            : {}),
        }
      }
      workerScope.postMessage({ id, type: 'progress', completed: index + 1, total: document.parts.length })
    }
    const result: SimplifyWorkerResult = { rows, ...(commit ? { document: nextDocument } : {}) }
    workerScope.postMessage({ id, type: 'result', result })
  } catch (error) {
    workerScope.postMessage({ id, type: 'error', message: error instanceof Error ? error.message : 'worker-failed' })
  }
}
