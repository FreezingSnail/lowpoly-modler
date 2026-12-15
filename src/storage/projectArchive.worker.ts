/**
 * `.lowpoly` archive decode worker.
 *
 * Runs the canonical synchronous decoder (`decodeProjectArchive`) off the UI
 * thread so unzip, UTF-8/JSON parsing, PNG decoding and document validation
 * cannot stall React, input or the viewport. One job per worker instance: the
 * client terminates the worker when the job settles, which releases all
 * decoded buffers. The response transfers each texture's pixel buffer back so
 * no texture byte copy is added on the main thread.
 *
 * Validation stays exactly where it was — the worker calls the same untrusted
 * archive codec and returns either the validated document or the typed error
 * payload (`code`, `message`, `issues`) for the client to reconstruct.
 */
import type { ProjectDocument, ValidationIssue } from '../editor/document'
import {
  decodeProjectArchive,
  ProjectArchiveError,
  type ProjectArchiveErrorCode,
} from './projectArchive'

export interface DecodeProjectArchiveRequest {
  type: 'decode-project-archive'
  requestId: number
  bytes: Uint8Array
}

export interface DecodedArchiveErrorPayload {
  name: string
  message: string
  code?: ProjectArchiveErrorCode
  issues?: ValidationIssue[]
}

export type DecodeProjectArchiveResponse =
  | {
      type: 'decode-project-archive-result'
      requestId: number
      ok: true
      document: ProjectDocument
    }
  | {
      type: 'decode-project-archive-result'
      requestId: number
      ok: false
      error: DecodedArchiveErrorPayload
    }

export interface DecodeProjectArchiveMessage {
  response: DecodeProjectArchiveResponse
  transfer: ArrayBuffer[]
}

function errorPayload(error: unknown): DecodedArchiveErrorPayload {
  if (error instanceof ProjectArchiveError) {
    return {
      name: error.name,
      message: error.message,
      code: error.code,
      issues: error.issues,
    }
  }
  if (error instanceof Error) {
    return { name: error.name, message: error.message }
  }
  return { name: 'Error', message: String(error) }
}

/** Build the worker response and its pixel-buffer transfer list. */
export function decodeProjectArchiveMessage(
  request: DecodeProjectArchiveRequest,
): DecodeProjectArchiveMessage {
  const malformed = (requestId: number): DecodeProjectArchiveMessage => ({
    response: {
      type: 'decode-project-archive-result',
      requestId,
      ok: false,
      error: {
        name: 'Error',
        message: 'Malformed project archive decode request',
      },
    },
    transfer: [],
  })
  if (request === null || typeof request !== 'object') {
    return malformed(0)
  }
  const requestId =
    typeof request.requestId === 'number' && Number.isFinite(request.requestId)
      ? request.requestId
      : 0
  if (
    request.type !== 'decode-project-archive' ||
    !(request.bytes instanceof Uint8Array)
  ) {
    return malformed(requestId)
  }

  try {
    const document = decodeProjectArchive(request.bytes)
    const transfer: ArrayBuffer[] = []
    const seen = new Set<ArrayBuffer>()
    for (const texture of document.textures) {
      const buffer = texture.pixels.buffer
      if (buffer instanceof ArrayBuffer && !seen.has(buffer)) {
        seen.add(buffer)
        transfer.push(buffer)
      }
      const normalBuffer = texture.normalMap?.sourceBytes.buffer
      if (normalBuffer instanceof ArrayBuffer && !seen.has(normalBuffer)) {
        seen.add(normalBuffer)
        transfer.push(normalBuffer)
      }
    }
    return {
      response: {
        type: 'decode-project-archive-result',
        requestId,
        ok: true,
        document,
      },
      transfer,
    }
  } catch (error) {
    return {
      response: {
        type: 'decode-project-archive-result',
        requestId,
        ok: false,
        error: errorPayload(error),
      },
      transfer: [],
    }
  }
}

if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
  self.addEventListener(
    'message',
    (event: MessageEvent<DecodeProjectArchiveRequest>) => {
      const request = event.data
          const { response, transfer } = decodeProjectArchiveMessage(request)
      ;(self as unknown as Worker).postMessage(response, transfer)
    },
  )
}
