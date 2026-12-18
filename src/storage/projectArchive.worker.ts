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
  encodeProjectArchive,
  ProjectArchiveError,
  type ProjectArchiveErrorCode,
} from './projectArchive'
import { IncrementalArchiveWorkerState } from './projectArchiveIncrementalWorker'
import type { EncodeProjectArchiveIncrementalRequest } from './projectArchiveIncrementalProtocol'

export interface DecodeProjectArchiveRequest {
  type: 'decode-project-archive'
  requestId: number
  bytes: Uint8Array
}

export interface EncodeProjectArchiveRequest {
  type: 'encode-project-archive'
  requestId: number
  document: ProjectDocument
  /**
   * Optional response encoding. `base64` asks the worker to convert the
   * archive bytes to the recovery snapshot's base64 text off the UI thread;
   * omitted/`bytes` preserves the transferable byte-buffer response.
   */
  output?: 'bytes' | 'base64'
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

export type EncodeProjectArchiveResponse =
  | {
      type: 'encode-project-archive-result'
      requestId: number
      ok: true
      bytes?: Uint8Array
      /** Base64 archive text when the request asked for `output: 'base64'`. */
      base64?: string
      /** Worker-side canonical encode time in milliseconds (optional). */
      encodeMs?: number
    }
  | {
      type: 'encode-project-archive-result'
      requestId: number
      ok: false
      error: DecodedArchiveErrorPayload
      encodeMs?: number
    }

export interface DecodeProjectArchiveMessage {
  response: DecodeProjectArchiveResponse
  transfer: ArrayBuffer[]
}

export interface EncodeProjectArchiveMessage {
  response: EncodeProjectArchiveResponse
  transfer: ArrayBuffer[]
}

function nowMs(): number {
  if (
    typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
  ) {
    return performance.now()
  }
  return Date.now()
}

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** Chunked base64 conversion used inside the encode worker. */
function archiveBytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = []
  let chunk = ''
  for (let index = 0; index < bytes.length; index += 3) {
    const remaining = bytes.length - index
    const a = bytes[index]
    const b = remaining > 1 ? bytes[index + 1] : 0
    const c = remaining > 2 ? bytes[index + 2] : 0
    chunk +=
      BASE64_ALPHABET[a >> 2] +
      BASE64_ALPHABET[((a & 0x03) << 4) | (b >> 4)] +
      (remaining > 1
        ? BASE64_ALPHABET[((b & 0x0f) << 2) | (c >> 6)]
        : '=') +
      (remaining > 2 ? BASE64_ALPHABET[c & 0x3f] : '=')
    if (chunk.length >= 8192) {
      chunks.push(chunk)
      chunk = ''
    }
  }
  if (chunk.length > 0) chunks.push(chunk)
  return chunks.join('')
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
  const issues =
    typeof error === 'object' &&
    error !== null &&
    Array.isArray((error as { issues?: unknown }).issues)
      ? ((error as { issues: ValidationIssue[] }).issues)
      : undefined
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(issues !== undefined ? { issues } : {}),
    }
  }
  return {
    name: 'Error',
    message: String(error),
    ...(issues !== undefined ? { issues } : {}),
  }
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

/** Build the worker response and its archive-buffer transfer list. */
export function encodeProjectArchiveMessage(
  request: EncodeProjectArchiveRequest,
): EncodeProjectArchiveMessage {
  const malformed = (requestId: number): EncodeProjectArchiveMessage => ({
    response: {
      type: 'encode-project-archive-result',
      requestId,
      ok: false,
      error: {
        name: 'Error',
        message: 'Malformed project archive encode request',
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
    request.type !== 'encode-project-archive' ||
    request.document === null ||
    typeof request.document !== 'object'
  ) {
    return malformed(requestId)
  }

  const started = nowMs()
  try {
    const archive = encodeProjectArchive(request.document)
    if (request.output === 'base64') {
      const base64 = archiveBytesToBase64(archive)
      return {
        response: {
          type: 'encode-project-archive-result',
          requestId,
          ok: true,
          base64,
          encodeMs: nowMs() - started,
        },
        transfer: [],
      }
    }
    // Track whether the canonical codec returned an exact owned buffer;
    // otherwise slice so the response owns a transferable ArrayBuffer.
    const bytes =
      archive.byteOffset === 0 &&
      archive.byteLength === archive.buffer.byteLength &&
      archive.buffer instanceof ArrayBuffer
        ? archive
        : archive.slice()
    const transfer: ArrayBuffer[] =
      bytes.buffer instanceof ArrayBuffer ? [bytes.buffer] : []
    return {
      response: {
        type: 'encode-project-archive-result',
        requestId,
        ok: true,
        bytes,
        encodeMs: nowMs() - started,
      },
      transfer,
    }
  } catch (error) {
    return {
      response: {
        type: 'encode-project-archive-result',
        requestId,
        ok: false,
        error: errorPayload(error),
        encodeMs: nowMs() - started,
      },
      transfer: [],
    }
  }
}

if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
  const incrementalState = new IncrementalArchiveWorkerState()
  self.addEventListener(
    'message',
    (
      event: MessageEvent<
        | DecodeProjectArchiveRequest
        | EncodeProjectArchiveRequest
        | EncodeProjectArchiveIncrementalRequest
      >,
    ) => {
      const request = event.data
      if (
        request !== null &&
        typeof request === 'object' &&
        'type' in request &&
        request.type === 'encode-project-archive-incremental'
      ) {
        const { response, transfer } = incrementalState.handle(
          request as EncodeProjectArchiveIncrementalRequest,
        )
        ;(self as unknown as Worker).postMessage(response, transfer)
        return
      }
      if (
        request !== null &&
        typeof request === 'object' &&
        'type' in request &&
        request.type === 'encode-project-archive'
      ) {
        const { response, transfer } = encodeProjectArchiveMessage(
          request as EncodeProjectArchiveRequest,
        )
        ;(self as unknown as Worker).postMessage(response, transfer)
        return
      }
      const { response, transfer } = decodeProjectArchiveMessage(
        request as DecodeProjectArchiveRequest,
      )
      ;(self as unknown as Worker).postMessage(response, transfer)
    },
  )
}
