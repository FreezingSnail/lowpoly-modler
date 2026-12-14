/**
 * Async `.lowpoly` archive decode client.
 *
 * Mirrors the Weld worker client (`src/editor/weldKernel.ts`): one fresh
 * bundled module worker per job, terminated exactly once on success, codec
 * failure, worker error, cancellation or timeout-free abandonment. The
 * canonical codec still performs all untrusted archive validation inside the
 * worker; the caller receives either the validated document or the same
 * `ProjectArchiveError` shape (code, message, issues).
 *
 * Input bytes whose buffer is a full independent `ArrayBuffer` are transferred
 * (zero-copy) to the worker by default. Pass `transferInput: false` to keep
 * the caller's bytes intact (the message then structured-clones them).
 * Decoded texture pixel buffers are transferred back from the worker.
 */
import type { ProjectDocument, ValidationIssue } from '../editor/document'
import {
  decodeProjectArchive,
  ProjectArchiveError,
  type ProjectArchiveErrorCode,
} from './projectArchive'
import type {
  DecodeProjectArchiveRequest,
  DecodeProjectArchiveResponse,
  DecodedArchiveErrorPayload,
} from './projectArchive.worker'

export interface ProjectArchiveWorkerLike {
  postMessage(message: unknown, transfer?: readonly Transferable[]): void
  terminate(): void
  addEventListener(
    type: 'message' | 'error',
    listener: (event: { data?: unknown; message?: string }) => void,
  ): void
  removeEventListener(
    type: 'message' | 'error',
    listener: (event: { data?: unknown; message?: string }) => void,
  ): void
}

export type ProjectArchiveWorkerErrorKind =
  | 'start-failed'
  | 'dispatch-failed'
  | 'worker-error'
  | 'malformed-response'

export class ProjectArchiveWorkerError extends Error {
  readonly kind: ProjectArchiveWorkerErrorKind

  constructor(
    kind: ProjectArchiveWorkerErrorKind,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'ProjectArchiveWorkerError'
    this.kind = kind
  }
}

export class ProjectArchiveDecodeCancelledError extends Error {
  constructor(message = 'Project archive decode was cancelled') {
    super(message)
    this.name = 'AbortError'
  }
}

export interface DecodeProjectArchiveAsyncOptions {
  /** Worker factory; defaults to the bundled local worker. Injectable for tests. */
  workerFactory?: () => ProjectArchiveWorkerLike
  /** Cancels an in-flight decode and terminates its worker. */
  signal?: AbortSignal
  /**
   * Transfer a full independent input buffer to the worker instead of
   * cloning it. Defaults to true; pass false when the caller keeps the bytes.
   */
  transferInput?: boolean
}

export interface DecodeProjectArchiveHandle {
  promise: Promise<ProjectDocument>
  cancel: () => void
}

const KNOWN_ARCHIVE_ERROR_CODES = new Set<ProjectArchiveErrorCode>([
  'invalid-archive',
  'missing-manifest',
  'invalid-manifest',
  'missing-texture',
  'unexpected-entry',
  'invalid-texture',
  'dimension-mismatch',
])

let requestCounter = 0

function defaultWorkerFactory(): ProjectArchiveWorkerLike {
  return new Worker(new URL('./projectArchive.worker.ts', import.meta.url), {
    type: 'module',
  }) as unknown as ProjectArchiveWorkerLike
}

function rejectedHandle(error: unknown): DecodeProjectArchiveHandle {
  const promise = Promise.reject(error)
  // Attach a sink so callers that inspect the handle later do not trigger an
  // unhandled rejection before they await the returned promise.
  promise.catch(() => undefined)
  return { promise, cancel: () => {} }
}

function reconstructError(payload: DecodedArchiveErrorPayload): Error {
  if (
    typeof payload.code === 'string' &&
    KNOWN_ARCHIVE_ERROR_CODES.has(payload.code as ProjectArchiveErrorCode)
  ) {
    const issues: ValidationIssue[] = Array.isArray(payload.issues)
      ? payload.issues
      : []
    return new ProjectArchiveError(
      payload.code as ProjectArchiveErrorCode,
      payload.message,
      issues,
    )
  }
  const error = new Error(payload.message)
  error.name = typeof payload.name === 'string' ? payload.name : 'Error'
  return error
}

function isDecodeResponse(
  value: unknown,
  requestId: number,
): value is DecodeProjectArchiveResponse {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<DecodeProjectArchiveResponse>
  return (
    candidate.type === 'decode-project-archive-result' &&
    candidate.requestId === requestId &&
    typeof candidate.ok === 'boolean'
  )
}

function isValidErrorPayload(value: unknown): value is DecodedArchiveErrorPayload {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<DecodedArchiveErrorPayload>
  return (
    typeof candidate.message === 'string' &&
    (candidate.code === undefined || typeof candidate.code === 'string')
  )
}

/**
 * Start one off-thread archive decode. The returned promise settles with the
 * validated document or rejects with the reconstructed `ProjectArchiveError`
 * / worker error / cancellation error. `cancel()` is idempotent.
 */
export function runDecodeProjectArchive(
  bytes: Uint8Array,
  options: DecodeProjectArchiveAsyncOptions = {},
): DecodeProjectArchiveHandle {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    return rejectedHandle(
      new ProjectArchiveError(
        'invalid-archive',
        'Project archive is empty or not a ZIP payload.',
      ),
    )
  }
  if (options.signal?.aborted) {
    return rejectedHandle(new ProjectArchiveDecodeCancelledError())
  }

  const factory =
    options.workerFactory ??
    (typeof Worker === 'function' ? defaultWorkerFactory : null)
  if (factory === null) {
    // Hosts without Web Workers (Node tests/tools) keep an asynchronous API
    // contract but decode inline. Browser and Tauri webviews use the worker.
    try {
      return {
        promise: Promise.resolve(decodeProjectArchive(bytes)),
        cancel: () => {},
      }
    } catch (error) {
      return rejectedHandle(error)
    }
  }

  let resolvePromise: (document: ProjectDocument) => void = () => {}
  let rejectPromise: (error: unknown) => void = () => {}
  const promise = new Promise<ProjectDocument>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  // Keep an unobserved handle from raising an unhandled rejection; callers
  // awaiting `promise` still receive the rejection unchanged.
  promise.catch(() => undefined)

  let requestId = 0
  let worker: ProjectArchiveWorkerLike | null = null
  let settled = false

  const cleanup = (): void => {
    if (options.signal) {
      options.signal.removeEventListener('abort', onAbort)
    }
    if (worker !== null) {
      worker.removeEventListener('message', onMessage)
      worker.removeEventListener('error', onError)
      worker.terminate()
      worker = null
    }
  }
  const succeed = (document: ProjectDocument): void => {
    if (settled) return
    settled = true
    cleanup()
    resolvePromise(document)
  }
  const fail = (error: unknown): void => {
    if (settled) return
    settled = true
    cleanup()
    rejectPromise(error)
  }
  const onAbort = (): void => {
    fail(new ProjectArchiveDecodeCancelledError())
  }
  const onMessage = (event: { data?: unknown }): void => {
    const data = event.data
    if (!isDecodeResponse(data, requestId)) {
      fail(
        new ProjectArchiveWorkerError(
          'malformed-response',
          'Project archive worker returned a malformed response',
        ),
      )
      return
    }
    if (data.ok) {
      if (typeof data.document !== 'object' || data.document === null) {
        fail(
          new ProjectArchiveWorkerError(
            'malformed-response',
            'Project archive worker returned a malformed response',
          ),
        )
        return
      }
      succeed(data.document)
      return
    }
    if (!isValidErrorPayload(data.error)) {
      fail(
        new ProjectArchiveWorkerError(
          'malformed-response',
          'Project archive worker returned a malformed response',
        ),
      )
      return
    }
    fail(reconstructError(data.error))
  }
  const onError = (event: { message?: string }): void => {
    fail(
      new ProjectArchiveWorkerError(
        'worker-error',
        `Project archive worker failed: ${event.message ?? 'unknown worker error'}`,
      ),
    )
  }

  try {
    worker = factory()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    fail(
      new ProjectArchiveWorkerError(
        'start-failed',
        `Could not start the project archive worker: ${message}`,
        { cause: error },
      ),
    )
    return { promise, cancel: () => {} }
  }

  worker.addEventListener('message', onMessage)
  worker.addEventListener('error', onError)
  if (options.signal) {
    options.signal.addEventListener('abort', onAbort, { once: true })
  }

  requestCounter += 1
  requestId = requestCounter
  const request: DecodeProjectArchiveRequest = {
    type: 'decode-project-archive',
    requestId,
    bytes,
  }
  const transfer: Transferable[] = []
  if (
    options.transferInput !== false &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
  ) {
    transfer.push(bytes.buffer)
  }
  try {
    worker.postMessage(request, transfer)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    fail(
      new ProjectArchiveWorkerError(
        'dispatch-failed',
        `Could not dispatch the project archive decode: ${message}`,
        { cause: error },
      ),
    )
  }

  return {
    promise,
    cancel: () => {
      fail(new ProjectArchiveDecodeCancelledError())
    },
  }
}

/** Promise-shaped form of {@link runDecodeProjectArchive}. */
export function decodeProjectArchiveAsync(
  bytes: Uint8Array,
  options: DecodeProjectArchiveAsyncOptions = {},
): Promise<ProjectDocument> {
  return runDecodeProjectArchive(bytes, options).promise
}
