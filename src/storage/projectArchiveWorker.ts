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
import {
  ProjectDocumentValidationError,
  type ProjectDocument,
  type ValidationIssue,
} from '../editor/document'
import {
  decodeProjectArchive,
  encodeProjectArchive,
  ProjectArchiveError,
  type ProjectArchiveErrorCode,
} from './projectArchive'
import type {
  DecodeProjectArchiveRequest,
  DecodeProjectArchiveResponse,
  DecodedArchiveErrorPayload,
  EncodeProjectArchiveRequest,
  EncodeProjectArchiveResponse,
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
  | 'timeout'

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

export class ProjectArchiveEncodeCancelledError extends Error {
  constructor(message = 'Project archive encode was cancelled') {
    super(message)
    this.name = 'AbortError'
  }
}

export const DEFAULT_ARCHIVE_WORKER_TIMEOUT_MS = 120_000

function effectiveTimeoutMs(timeoutMs: number | undefined): number {
  return timeoutMs !== undefined &&
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0
    ? timeoutMs
    : DEFAULT_ARCHIVE_WORKER_TIMEOUT_MS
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

/** Phase measurements for one asynchronous encode job (optional hook). */
export interface ProjectArchiveEncodeMetrics {
  /** Time spent cloning/owning texture bytes before dispatch. */
  dispatchCloneMs: number
  /** Time spent in the postMessage dispatch call (structured clone). */
  dispatchPostMs: number
  /**
   * Canonical encode time reported by the worker (or sync fallback). For the
   * incremental recovery encoder this is the whole worker request handling
   * time (manifest + PNG + ZIP + base64), with individual phases below.
   */
  encodeMs: number
  /** Transfer/receive residual after worker encode completed. */
  returnMs: number
  /** End-to-end elapsed time from entry to returned bytes. */
  totalMs: number
  /**
   * Unique texture/source byte length copied/transferred into the owned
   * request. For the incremental encoder this counts delta buffers only;
   * unchanged cached texture buffers are never sent.
   */
  inputBufferBytes: number
  /** Optional A16 incremental worker phase/cache measurements. */
  archiveManifestMs?: number
  archivePngMs?: number
  archivePngEncodes?: number
  archiveZipMs?: number
  archiveBase64Ms?: number
  archiveReusedEntries?: number
  archiveRetainedBytes?: number
  archiveCacheBudgetBytes?: number
  archiveEvictedEntries?: number
  archiveReseeded?: boolean
  /** True when the incremental encoder fell back to the A5 full encode. */
  archiveIncrementalFallback?: boolean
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
  /** Per-job worker timeout in milliseconds (defaults to 120000). */
  timeoutMs?: number
}

export interface EncodeProjectArchiveAsyncOptions {
  /** Worker factory; defaults to the bundled local worker. Injectable for tests. */
  workerFactory?: () => ProjectArchiveWorkerLike
  /** Cancels an in-flight encode and terminates its worker. */
  signal?: AbortSignal
  /** Per-job worker timeout in milliseconds (defaults to 120000). */
  timeoutMs?: number
  /** Optional phase measurements callback (evidence/tests). */
  onMetrics?: (metrics: ProjectArchiveEncodeMetrics) => void
}

export interface EncodeProjectArchiveHandle {
  promise: Promise<Uint8Array>
  cancel: () => void
}

export interface EncodeProjectArchiveBase64Handle {
  promise: Promise<string>
  cancel: () => void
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

function rejectedEncodeHandle<T>(error: unknown): {
  promise: Promise<T>
  cancel: () => void
} {
  const promise = Promise.reject<T>(error)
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
  if (
    payload.name === 'ProjectDocumentValidationError' &&
    Array.isArray(payload.issues)
  ) {
    return new ProjectDocumentValidationError(payload.issues)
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

function isEncodeResponse(
  value: unknown,
  requestId: number,
): value is EncodeProjectArchiveResponse {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<EncodeProjectArchiveResponse>
  return (
    candidate.type === 'encode-project-archive-result' &&
    candidate.requestId === requestId &&
    typeof candidate.ok === 'boolean'
  )
}

const ARCHIVE_BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function archiveBytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = []
  let chunk = ''
  for (let index = 0; index < bytes.length; index += 3) {
    const remaining = bytes.length - index
    const a = bytes[index]
    const b = remaining > 1 ? bytes[index + 1] : 0
    const c = remaining > 2 ? bytes[index + 2] : 0
    chunk +=
      ARCHIVE_BASE64_ALPHABET[a >> 2] +
      ARCHIVE_BASE64_ALPHABET[((a & 0x03) << 4) | (b >> 4)] +
      (remaining > 1
        ? ARCHIVE_BASE64_ALPHABET[((b & 0x0f) << 2) | (c >> 6)]
        : '=') +
      (remaining > 2 ? ARCHIVE_BASE64_ALPHABET[c & 0x3f] : '=')
    if (chunk.length >= 8192) {
      chunks.push(chunk)
      chunk = ''
    }
  }
  if (chunk.length > 0) chunks.push(chunk)
  return chunks.join('')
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
  let timer: ReturnType<typeof setTimeout> | null = null

  const cleanup = (): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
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
  const timeoutMs = effectiveTimeoutMs(options.timeoutMs)
  timer = setTimeout(() => {
    fail(
      new ProjectArchiveWorkerError(
        'timeout',
        `Project archive decode timed out after ${timeoutMs} ms`,
      ),
    )
  }, timeoutMs)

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

interface OwnedEncodeInput {
  document: ProjectDocument
  transfer: ArrayBuffer[]
  inputBufferBytes: number
}

/**
 * Clone only the mutable `Uint8Array` sources (color pixels, normal/height
 * PNG bytes) into a request the worker may own and receive without
 * detaching any buffer still referenced by the editor snapshot. The rest of
 * the document is structured-cloned once by `postMessage`.
 */
function ownEncodeInput(document: ProjectDocument): OwnedEncodeInput {
  if (typeof document !== 'object' || document === null) {
    return { document, transfer: [], inputBufferBytes: 0 }
  }
  const textures = (document as { textures?: unknown }).textures
  if (!Array.isArray(textures)) {
    return { document, transfer: [], inputBufferBytes: 0 }
  }
  const transfer: ArrayBuffer[] = []
  const seen = new Set<ArrayBuffer>()
  let inputBufferBytes = 0
  const ownBuffer = (bytes: Uint8Array): Uint8Array => {
    const copy = bytes.slice()
    if (copy.buffer instanceof ArrayBuffer && !seen.has(copy.buffer)) {
      seen.add(copy.buffer)
      transfer.push(copy.buffer)
      inputBufferBytes += copy.buffer.byteLength
    }
    return copy
  }
  const ownedTextures = textures.map((texture: unknown) => {
    if (typeof texture !== 'object' || texture === null) return texture
    const record = texture as Record<string, unknown>
    let owned: Record<string, unknown> = record
    if (record.pixels instanceof Uint8Array) {
      owned = { ...owned, pixels: ownBuffer(record.pixels) }
    }
    const normalMap = record.normalMap
    if (
      typeof normalMap === 'object' &&
      normalMap !== null &&
      (normalMap as { sourceBytes?: unknown }).sourceBytes instanceof Uint8Array
    ) {
      const sourceBytes = ownBuffer(
        (normalMap as { sourceBytes: Uint8Array }).sourceBytes,
      )
      owned = {
        ...owned,
        normalMap: { ...(normalMap as Record<string, unknown>), sourceBytes },
      }
    }
    return owned
  })
  return {
    document: { ...document, textures: ownedTextures } as ProjectDocument,
    transfer,
    inputBufferBytes,
  }
}

function reportEncodeMetrics(
  options: EncodeProjectArchiveAsyncOptions,
  metrics: ProjectArchiveEncodeMetrics,
): void {
  if (options.onMetrics === undefined) return
  try {
    options.onMetrics(metrics)
  } catch {
    // Measurement hooks must never change the encode outcome.
  }
}

/**
 * Start one off-thread archive encode. The captured document's texture
 * buffers are copied into an owned request before transfer so no snapshot
 * buffer is ever detached; the canonical codec runs in a fresh worker and
 * the returned archive bytes belong to the caller. Falls back to a
 * synchronous canonical encode (still asynchronous promise contract) on
 * hosts without Web Workers.
 */
function runEncodeProjectArchiveCore(
  document: ProjectDocument,
  options: EncodeProjectArchiveAsyncOptions,
  output: 'bytes' | 'base64',
): { promise: Promise<Uint8Array | string>; cancel: () => void } {
  const startedAt = nowMs()
  if (options.signal?.aborted) {
    return rejectedEncodeHandle<Uint8Array | string>(
      new ProjectArchiveEncodeCancelledError(),
    )
  }

  const factory =
    options.workerFactory ??
    (typeof Worker === 'function' ? defaultWorkerFactory : null)
  if (factory === null) {
    const promise = Promise.resolve().then(() => {
      if (options.signal?.aborted) {
        throw new ProjectArchiveEncodeCancelledError()
      }
      const encodeStartedAt = nowMs()
      const archive = encodeProjectArchive(document)
      const encoded =
        output === 'base64' ? archiveBytesToBase64(archive) : archive
      const encodeMs = nowMs() - encodeStartedAt
      if (options.signal?.aborted) {
        throw new ProjectArchiveEncodeCancelledError()
      }
      const totalMs = nowMs() - startedAt
      reportEncodeMetrics(options, {
        dispatchCloneMs: 0,
        dispatchPostMs: 0,
        encodeMs,
        returnMs: Math.max(0, totalMs - encodeMs),
        totalMs,
        inputBufferBytes: 0,
      })
      return encoded
    })
    promise.catch(() => undefined)
    return { promise, cancel: () => {} }
  }

  let owned: OwnedEncodeInput
  let cloneMs = 0
  try {
    const cloneStartedAt = nowMs()
    owned = ownEncodeInput(document)
    cloneMs = nowMs() - cloneStartedAt
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return rejectedEncodeHandle<Uint8Array | string>(
      new ProjectArchiveWorkerError(
        'dispatch-failed',
        `Could not prepare the project archive encode: ${message}`,
        { cause: error },
      ),
    )
  }

  let resolvePromise: (value: Uint8Array | string) => void = () => {}
  let rejectPromise: (error: unknown) => void = () => {}
  const promise = new Promise<Uint8Array | string>((resolve, reject) => {
    resolvePromise = resolve
    rejectPromise = reject
  })
  promise.catch(() => undefined)

  let requestId = 0
  let worker: ProjectArchiveWorkerLike | null = null
  let settled = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let postEndedAt = startedAt
  let postMs = 0

  const cleanup = (): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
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
  const succeed = (
    value: Uint8Array | string,
    encodeMs: number,
  ): void => {
    if (settled) return
    const receivedAt = nowMs()
    settled = true
    cleanup()
    const totalMs = receivedAt - startedAt
    reportEncodeMetrics(options, {
      dispatchCloneMs: cloneMs,
      dispatchPostMs: postMs,
      encodeMs,
      returnMs: Math.max(0, receivedAt - postEndedAt - encodeMs),
      totalMs,
      inputBufferBytes: owned.inputBufferBytes,
    })
    resolvePromise(value)
  }
  const fail = (error: unknown): void => {
    if (settled) return
    settled = true
    cleanup()
    rejectPromise(error)
  }
  const onAbort = (): void => {
    fail(new ProjectArchiveEncodeCancelledError())
  }
  const onMessage = (event: { data?: unknown }): void => {
    const data = event.data
    if (!isEncodeResponse(data, requestId)) {
      fail(
        new ProjectArchiveWorkerError(
          'malformed-response',
          'Project archive worker returned a malformed response',
        ),
      )
      return
    }
    if (data.ok) {
      let value: Uint8Array | string
      if (output === 'base64') {
        if (typeof data.base64 !== 'string' || data.base64.length === 0) {
          fail(
            new ProjectArchiveWorkerError(
              'malformed-response',
              'Project archive worker returned a malformed response',
            ),
          )
          return
        }
        value = data.base64
      } else {
        if (!(data.bytes instanceof Uint8Array) || data.bytes.byteLength === 0) {
          fail(
            new ProjectArchiveWorkerError(
              'malformed-response',
              'Project archive worker returned a malformed response',
            ),
          )
          return
        }
        value = data.bytes
      }
      const encodeMs =
        typeof data.encodeMs === 'number' &&
        Number.isFinite(data.encodeMs) &&
        data.encodeMs >= 0
          ? data.encodeMs
          : 0
      succeed(value, encodeMs)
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
  const timeoutMs = effectiveTimeoutMs(options.timeoutMs)
  timer = setTimeout(() => {
    fail(
      new ProjectArchiveWorkerError(
        'timeout',
        `Project archive encode timed out after ${timeoutMs} ms`,
      ),
    )
  }, timeoutMs)

  requestCounter += 1
  requestId = requestCounter
  const request: EncodeProjectArchiveRequest = {
    type: 'encode-project-archive',
    requestId,
    document: owned.document,
    ...(output === 'base64' ? { output: 'base64' as const } : {}),
  }
  const postStartedAt = nowMs()
  try {
    worker.postMessage(request, owned.transfer)
  } catch (error) {
    postEndedAt = nowMs()
    postMs = postEndedAt - postStartedAt
    const message = error instanceof Error ? error.message : String(error)
    fail(
      new ProjectArchiveWorkerError(
        'dispatch-failed',
        `Could not dispatch the project archive encode: ${message}`,
        { cause: error },
      ),
    )
    return {
      promise,
      cancel: () => {
        fail(new ProjectArchiveEncodeCancelledError())
      },
    }
  }
  postEndedAt = nowMs()
  postMs = postEndedAt - postStartedAt

  return {
    promise,
    cancel: () => {
      fail(new ProjectArchiveEncodeCancelledError())
    },
  }
}

/**
 * Start one off-thread archive encode. The captured document's texture
 * buffers are copied into an owned request before transfer so no snapshot
 * buffer is ever detached; the canonical codec runs in a fresh worker and
 * the returned archive bytes belong to the caller. Falls back to a
 * synchronous canonical encode (still asynchronous promise contract) on
 * hosts without Web Workers.
 */
export function runEncodeProjectArchive(
  document: ProjectDocument,
  options: EncodeProjectArchiveAsyncOptions = {},
): EncodeProjectArchiveHandle {
  const core = runEncodeProjectArchiveCore(document, options, 'bytes')
  return {
    promise: core.promise as Promise<Uint8Array>,
    cancel: core.cancel,
  }
}

/**
 * Off-thread archive encode that returns the snapshot-ready base64 text.
 * The worker performs the byte-to-base64 conversion so large recovery
 * archives do not block the UI thread after encoding.
 */
export function runEncodeProjectArchiveBase64(
  document: ProjectDocument,
  options: EncodeProjectArchiveAsyncOptions = {},
): EncodeProjectArchiveBase64Handle {
  const core = runEncodeProjectArchiveCore(document, options, 'base64')
  return {
    promise: core.promise as Promise<string>,
    cancel: core.cancel,
  }
}

/** Promise-shaped form of {@link runEncodeProjectArchive}. */
export function encodeProjectArchiveAsync(
  document: ProjectDocument,
  options: EncodeProjectArchiveAsyncOptions = {},
): Promise<Uint8Array> {
  return runEncodeProjectArchive(document, options).promise
}

/** Promise-shaped form of {@link runEncodeProjectArchiveBase64}. */
export function encodeProjectArchiveBase64Async(
  document: ProjectDocument,
  options: EncodeProjectArchiveAsyncOptions = {},
): Promise<string> {
  return runEncodeProjectArchiveBase64(document, options).promise
}

/** Promise-shaped form of {@link runDecodeProjectArchive}. */
export function decodeProjectArchiveAsync(
  bytes: Uint8Array,
  options: DecodeProjectArchiveAsyncOptions = {},
): Promise<ProjectDocument> {
  return runDecodeProjectArchive(bytes, options).promise
}
