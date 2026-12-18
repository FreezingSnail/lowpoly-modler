/**
 * Incremental background-recovery archive encoder (A16).
 *
 * Owns a persistent archive worker for repeated background recovery saves
 * and keeps generation-scoped identity tokens for texture inputs the worker
 * has acknowledged. An unchanged texture/normal input is referenced only by
 * token: its raw buffer is never structured-cloned or transferred again and
 * the worker reuses its cached canonical encoded entry. Changed/new records
 * send ordered delta buffers; records absent from the document send a
 * removal list. Any cache miss, eviction, malformed state or worker failure
 * triggers a full reseed or the A5 canonical full-encode fallback, and clear
 * / teardown / project replacement drops tokens and terminates the worker.
 *
 * The canonical serializer/codec and v1 recovery snapshot are unchanged; the
 * encoded archive bytes are identical to `encodeProjectArchive` for the same
 * document.
 */
import {
  ProjectDocumentValidationError,
  type ProjectDocument,
  type TextureRecord,
  type ValidationIssue,
} from '../editor/document'
import {
  ProjectArchiveError,
  type ProjectArchiveErrorCode,
} from './projectArchive'
import {
  DEFAULT_ARCHIVE_ENTRY_CACHE_BUDGET_BYTES,
  type EncodeProjectArchiveIncrementalRequest,
  type EncodeProjectArchiveIncrementalResponse,
  type IncrementalArchiveErrorPayload,
  type IncrementalTextureReference,
} from './projectArchiveIncrementalProtocol'
import {
  DEFAULT_ARCHIVE_WORKER_TIMEOUT_MS,
  ProjectArchiveEncodeCancelledError,
  ProjectArchiveWorkerError,
  runEncodeProjectArchive,
  runEncodeProjectArchiveBase64,
  type ProjectArchiveEncodeMetrics,
  type ProjectArchiveWorkerLike,
} from './projectArchiveWorker'

export interface ProjectArchiveIncrementalEncodeContext {
  generation?: number
  lifecycleGeneration?: number
  onMetrics?: (metrics: ProjectArchiveEncodeMetrics) => void
}

export interface ProjectArchiveIncrementalEncodeHandle {
  promise: Promise<Uint8Array | string>
  cancel: () => void
}

export interface ProjectArchiveIncrementalEncoderOptions {
  /** Worker factory; defaults to the bundled local module worker. */
  workerFactory?: () => ProjectArchiveWorkerLike
  /** Worker encoded-entry cache budget in bytes (defaults to 8 MiB). */
  cacheBudgetBytes?: number
  /** Per-request timeout in milliseconds (defaults to 120000). */
  timeoutMs?: number
  /** Response encoding; defaults to base64 for recovery snapshots. */
  output?: 'bytes' | 'base64'
}

interface TextureInputState {
  textureId: string
  width: number
  height: number
  pixels: Uint8Array
  colorToken: string
  normalKind?: 'png' | 'height'
  normalBytes?: Uint8Array
  normalToken?: string
}

interface BuiltIncrementalRequest {
  request: EncodeProjectArchiveIncrementalRequest
  transfer: ArrayBuffer[]
  cloneMs: number
  inputBufferBytes: number
}

interface EncodeOperation {
  document: ProjectDocument
  generationKey: string
  context: ProjectArchiveIncrementalEncodeContext
  output: 'bytes' | 'base64'
  startedAt: number
  settled: boolean
  canceled: boolean
  resolve: (value: Uint8Array | string) => void
  reject: (error: unknown) => void
  requestId: number | null
  attempt: 'incremental' | 'reseed' | 'fallback'
  reseeded: boolean
  fallbackHandle: {
    promise: Promise<Uint8Array | string>
    cancel: () => void
  } | null
  timer: ReturnType<typeof setTimeout> | null
  cloneMs: number
  postMs: number
  inputBufferBytes: number
  lastPostEndedAt: number
}

const KNOWN_ARCHIVE_ERROR_CODES = new Set<string>([
  'invalid-archive',
  'missing-manifest',
  'invalid-manifest',
  'missing-texture',
  'unexpected-entry',
  'invalid-texture',
  'dimension-mismatch',
])

function nowMs(): number {
  if (
    typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
  ) {
    return performance.now()
  }
  return Date.now()
}

function defaultIncrementalWorkerFactory(): ProjectArchiveWorkerLike {
  return new Worker(new URL('./projectArchive.worker.ts', import.meta.url), {
    type: 'module',
  }) as unknown as ProjectArchiveWorkerLike
}

function effectiveTimeoutMs(timeoutMs: number | undefined): number {
  return timeoutMs !== undefined &&
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0
    ? timeoutMs
    : DEFAULT_ARCHIVE_WORKER_TIMEOUT_MS
}

function effectiveBudget(budgetBytes: number | undefined): number {
  return budgetBytes !== undefined &&
    Number.isFinite(budgetBytes) &&
    budgetBytes >= 0
    ? Math.floor(budgetBytes)
    : DEFAULT_ARCHIVE_ENTRY_CACHE_BUDGET_BYTES
}

function reportMetrics(
  context: ProjectArchiveIncrementalEncodeContext,
  metrics: ProjectArchiveEncodeMetrics,
): void {
  if (context.onMetrics === undefined) return
  try {
    context.onMetrics(metrics)
  } catch {
    // Measurement hooks must never change the encode outcome.
  }
}

function reconstructionError(payload: IncrementalArchiveErrorPayload): Error {
  if (
    payload.name === 'ProjectDocumentValidationError' &&
    Array.isArray(payload.issues)
  ) {
    return new ProjectDocumentValidationError(
      payload.issues as ValidationIssue[],
    )
  }
  if (
    typeof payload.code === 'string' &&
    KNOWN_ARCHIVE_ERROR_CODES.has(payload.code)
  ) {
    return new ProjectArchiveError(
      payload.code as ProjectArchiveErrorCode,
      payload.message,
      Array.isArray(payload.issues) ? (payload.issues as ValidationIssue[]) : [],
    )
  }
  const error = new Error(payload.message)
  error.name = typeof payload.name === 'string' ? payload.name : 'Error'
  return error
}

function isCanonicalErrorPayload(
  payload: IncrementalArchiveErrorPayload,
): boolean {
  return (
    (payload.name === 'ProjectDocumentValidationError' &&
      Array.isArray(payload.issues)) ||
    (typeof payload.code === 'string' &&
      KNOWN_ARCHIVE_ERROR_CODES.has(payload.code)) ||
    payload.name === 'ProjectArchiveError'
  )
}

function isIncrementalResponse(
  value: unknown,
): value is EncodeProjectArchiveIncrementalResponse {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<EncodeProjectArchiveIncrementalResponse>
  return (
    candidate.type === 'encode-project-archive-incremental-result' &&
    typeof candidate.requestId === 'number' &&
    Number.isFinite(candidate.requestId) &&
    typeof candidate.ok === 'boolean'
  )
}

function canPrepareIncremental(document: ProjectDocument): boolean {
  if (typeof document !== 'object' || document === null) return false
  const textures = (document as { textures?: unknown }).textures
  if (!Array.isArray(textures)) return false
  for (const texture of textures) {
    if (typeof texture !== 'object' || texture === null) return false
    const record = texture as Record<string, unknown>
    if (
      typeof record.id !== 'string' ||
      typeof record.width !== 'number' ||
      typeof record.height !== 'number' ||
      !(record.pixels instanceof Uint8Array)
    ) {
      return false
    }
    const normalMap = record.normalMap
    if (normalMap !== undefined) {
      if (typeof normalMap !== 'object' || normalMap === null) return false
      const normal = normalMap as Record<string, unknown>
      if (
        (normal.kind !== 'png' && normal.kind !== 'height') ||
        !(normal.sourceBytes instanceof Uint8Array)
      ) {
        return false
      }
    }
  }
  return true
}

function generationKeyOf(
  context: ProjectArchiveIncrementalEncodeContext,
): string {
  const lifecycleGeneration = context.lifecycleGeneration ?? 0
  const generation = context.generation ?? 0
  return `${lifecycleGeneration}:${generation}`
}

/**
 * Persistent incremental archive encoder for repeated background recovery
 * saves. One job is in flight at a time under the recovery coordinator; the
 * returned handle cancels/reseeds safely without resolving a stale promise.
 */
export class ProjectArchiveIncrementalEncoder {
  private readonly explicitWorkerFactory:
    | (() => ProjectArchiveWorkerLike)
    | undefined
  private readonly workerFactory: (() => ProjectArchiveWorkerLike) | null
  private readonly cacheBudgetBytes: number
  private readonly timeoutMs: number
  private readonly output: 'bytes' | 'base64'
  private worker: ProjectArchiveWorkerLike | null = null
  private pendingByRequestId = new Map<number, EncodeOperation>()
  private activeOperations = new Set<EncodeOperation>()
  private requestCounter = 0
  private generationKey: string | null = null
  private generationEpoch = 0
  private tokenPrefix = ''
  private tokenCounter = 0
  private textureStates = new Map<string, TextureInputState>()
  private acknowledgedTokens = new Set<string>()
  private trackedTokens = new Set<string>()
  private lastAppliedStateVersion = -1

  constructor(options: ProjectArchiveIncrementalEncoderOptions = {}) {
    this.explicitWorkerFactory = options.workerFactory
    this.workerFactory =
      options.workerFactory ??
      (typeof Worker === 'function' ? defaultIncrementalWorkerFactory : null)
    this.cacheBudgetBytes = effectiveBudget(options.cacheBudgetBytes)
    this.timeoutMs = effectiveTimeoutMs(options.timeoutMs)
    this.output = options.output ?? 'base64'
  }

  /** Bytes currently believed retained by the persistent worker cache. */
  get retainedTokenCount(): number {
    return this.acknowledgedTokens.size
  }

  /** Whether a persistent worker is currently alive. */
  get hasWorker(): boolean {
    return this.worker !== null
  }

  /**
   * Start one background encode. Unchanged textures referenced from the
   * previous acknowledged worker state send no buffers; everything else is
   * sent as owned delta transfers. `handle.cancel()` is idempotent.
   */
  encode(
    document: ProjectDocument,
    context: ProjectArchiveIncrementalEncodeContext = {},
  ): ProjectArchiveIncrementalEncodeHandle {
    let resolvePromise: (value: Uint8Array | string) => void = () => {}
    let rejectPromise: (error: unknown) => void = () => {}
    const promise = new Promise<Uint8Array | string>((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })
    // Keep an unobserved handle from raising an unhandled rejection; callers
    // awaiting `promise` still receive the rejection unchanged.
    promise.catch(() => undefined)

    const operation: EncodeOperation = {
      document,
      generationKey: generationKeyOf(context),
      context,
      output: this.output,
      startedAt: nowMs(),
      settled: false,
      canceled: false,
      resolve: resolvePromise,
      reject: rejectPromise,
      requestId: null,
      attempt: 'incremental',
      reseeded: false,
      fallbackHandle: null,
      timer: null,
      cloneMs: 0,
      postMs: 0,
      inputBufferBytes: 0,
      lastPostEndedAt: nowMs(),
    }
    this.activeOperations.add(operation)

    if (
      this.workerFactory === null ||
      !canPrepareIncremental(document)
    ) {
      this.startFallback(operation)
      return {
        promise,
        cancel: () => this.cancelOperation(operation),
      }
    }

    try {
      this.ensureGeneration(operation.generationKey)
      const built = this.buildRequest(
        operation.document,
        operation.generationKey,
        false,
      )
      this.postIncremental(operation, built, 'incremental')
    } catch {
      this.terminateWorker()
      this.invalidateTokenState()
      this.startFallback(operation)
    }

    return {
      promise,
      cancel: () => this.cancelOperation(operation),
    }
  }

  /**
   * Drop all retained tokens and the persistent worker. Safe to reuse: the
   * next encode performs a full canonical seed request.
   */
  reset(): void {
    for (const operation of [...this.activeOperations]) {
      if (!operation.settled && !operation.canceled) {
        this.cancelOperation(operation)
      }
    }
    this.terminateWorker()
    this.generationKey = null
    this.invalidateTokenState()
  }

  /** Alias for {@link reset} used at coordinator teardown. */
  dispose(): void {
    this.reset()
  }

  private ensureGeneration(generationKey: string): void {
    if (this.generationKey === generationKey) return
    this.generationKey = generationKey
    this.invalidateTokenState()
  }

  private invalidateTokenState(): void {
    this.textureStates.clear()
    this.acknowledgedTokens.clear()
    this.trackedTokens.clear()
    this.lastAppliedStateVersion = -1
    this.generationEpoch += 1
    this.tokenPrefix = `g${this.generationEpoch}:`
    this.tokenCounter = 0
  }

  private allocateToken(kind: 'c' | 'n'): string {
    this.tokenCounter += 1
    return `${this.tokenPrefix}${kind}${this.tokenCounter}`
  }

  private terminateWorker(): void {
    const worker = this.worker
    this.worker = null
    if (worker === null) return
    try {
      worker.removeEventListener('message', this.handleWorkerMessage)
      worker.removeEventListener('error', this.handleWorkerError)
    } catch {
      // Best-effort listener cleanup; terminate still releases the worker.
    }
    try {
      worker.terminate()
    } catch {
      // Already terminated.
    }
  }

  private ensureWorker(): ProjectArchiveWorkerLike {
    if (this.worker !== null) return this.worker
    if (this.workerFactory === null) {
      throw new ProjectArchiveWorkerError(
        'start-failed',
        'Project archive worker is unavailable',
      )
    }
    const worker = this.workerFactory()
    this.worker = worker
    worker.addEventListener('message', this.handleWorkerMessage)
    worker.addEventListener('error', this.handleWorkerError)
    return worker
  }

  private buildRequest(
    document: ProjectDocument,
    generationKey: string,
    forceReseed: boolean,
  ): BuiltIncrementalRequest {
    const cloneStartedAt = nowMs()
    const textures = (document as { textures: TextureRecord[] }).textures
    const previousTracked = new Set(this.trackedTokens)
    let forceRemovals: string[] = []
    if (forceReseed) {
      forceRemovals = [...new Set([...this.trackedTokens, ...this.acknowledgedTokens])]
      this.textureStates.clear()
      this.acknowledgedTokens.clear()
      this.trackedTokens.clear()
      this.lastAppliedStateVersion = -1
    }
    const transfer: ArrayBuffer[] = []
    let inputBufferBytes = 0
    const ownBytes = (bytes: Uint8Array): Uint8Array => {
      const copy = bytes.slice()
      inputBufferBytes += copy.byteLength
      if (
        copy.byteLength > 0 &&
        copy.buffer instanceof ArrayBuffer &&
        copy.byteOffset === 0 &&
        copy.byteLength === copy.buffer.byteLength
      ) {
        transfer.push(copy.buffer)
      }
      return copy
    }

    const empty = new Uint8Array(0)
    const strippedTextures: TextureRecord[] = []
    const refs: IncrementalTextureReference[] = []
    const referencedTokens = new Set<string>()
    const presentIds = new Set<string>()

    for (const texture of textures) {
      presentIds.add(texture.id)
      const previousState = this.textureStates.get(texture.id)
      const colorIdentityMatches =
        previousState !== undefined &&
        previousState.width === texture.width &&
        previousState.height === texture.height &&
        previousState.pixels === texture.pixels
      let colorToken: string
      let colorBytes: Uint8Array | undefined
      if (
        !forceReseed &&
        colorIdentityMatches &&
        this.acknowledgedTokens.has(previousState!.colorToken)
      ) {
        colorToken = previousState!.colorToken
      } else {
        colorToken = this.allocateToken('c')
        colorBytes = ownBytes(texture.pixels)
      }
      referencedTokens.add(colorToken)

      const normalMap = texture.normalMap
      let normalToken: string | undefined
      let normalBytes: Uint8Array | undefined
      if (normalMap !== undefined) {
        const normalIdentityMatches =
          previousState !== undefined &&
          previousState.normalKind === normalMap.kind &&
          previousState.normalBytes === normalMap.sourceBytes
        if (
          !forceReseed &&
          normalIdentityMatches &&
          previousState!.normalToken !== undefined &&
          this.acknowledgedTokens.has(previousState!.normalToken)
        ) {
          normalToken = previousState!.normalToken
        } else {
          normalToken = this.allocateToken('n')
          normalBytes = ownBytes(normalMap.sourceBytes)
        }
        referencedTokens.add(normalToken)
      }

      this.textureStates.set(texture.id, {
        textureId: texture.id,
        width: texture.width,
        height: texture.height,
        pixels: texture.pixels,
        colorToken,
        ...(normalMap !== undefined
          ? {
              normalKind: normalMap.kind,
              normalBytes: normalMap.sourceBytes,
              normalToken,
            }
          : {}),
      })

      strippedTextures.push({
        ...texture,
        pixels: empty,
        ...(normalMap !== undefined
          ? {
              normalMap: {
                ...normalMap,
                sourceBytes: empty,
              },
            }
          : {}),
      })
      const reference: IncrementalTextureReference = {
        id: texture.id,
        color: {
          token: colorToken,
          ...(colorBytes !== undefined ? { bytes: colorBytes } : {}),
        },
        ...(normalMap !== undefined
          ? {
              normal: {
                token: normalToken!,
                kind: normalMap.kind,
                ...(normalBytes !== undefined ? { bytes: normalBytes } : {}),
              },
            }
          : {}),
      }
      refs.push(reference)
    }

    for (const id of [...this.textureStates.keys()]) {
      if (!presentIds.has(id)) this.textureStates.delete(id)
    }

    const removals = forceReseed
      ? forceRemovals
      : [...previousTracked].filter((token) => !referencedTokens.has(token))
    this.trackedTokens = referencedTokens

    const request: EncodeProjectArchiveIncrementalRequest = {
      type: 'encode-project-archive-incremental',
      requestId: 0,
      generation: generationKey,
      document: {
        ...document,
        textures: strippedTextures,
      } as ProjectDocument,
      textures: refs,
      removals,
      cacheBudgetBytes: this.cacheBudgetBytes,
      output: this.output,
    }
    return {
      request,
      transfer,
      cloneMs: Math.max(0, nowMs() - cloneStartedAt),
      inputBufferBytes,
    }
  }

  private postIncremental(
    operation: EncodeOperation,
    built: BuiltIncrementalRequest,
    attempt: 'incremental' | 'reseed',
  ): void {
    operation.cloneMs += built.cloneMs
    operation.inputBufferBytes += built.inputBufferBytes
    let worker: ProjectArchiveWorkerLike
    try {
      worker = this.ensureWorker()
    } catch {
      this.terminateWorker()
      this.invalidateTokenState()
      this.startFallback(operation)
      return
    }
    this.requestCounter += 1
    const requestId = this.requestCounter
    built.request.requestId = requestId
    operation.requestId = requestId
    operation.attempt = attempt
    this.pendingByRequestId.set(requestId, operation)
    this.clearTimer(operation)
    operation.timer = setTimeout(() => {
      operation.timer = null
      this.failWorkerOperations()
    }, this.timeoutMs)
    const postStartedAt = nowMs()
    try {
      worker.postMessage(built.request, built.transfer)
    } catch {
      const postEndedAt = nowMs()
      operation.postMs += Math.max(0, postEndedAt - postStartedAt)
      operation.lastPostEndedAt = postEndedAt
      this.failWorkerOperations()
      return
    }
    const postEndedAt = nowMs()
    operation.postMs += Math.max(0, postEndedAt - postStartedAt)
    operation.lastPostEndedAt = postEndedAt
  }

  private clearTimer(operation: EncodeOperation): void {
    if (operation.timer !== null) {
      clearTimeout(operation.timer)
      operation.timer = null
    }
  }

  private readonly handleWorkerMessage = (event: { data?: unknown }): void => {
    const data = event.data
    if (!isIncrementalResponse(data)) {
      this.failWorkerOperations()
      return
    }
    const operation = this.pendingByRequestId.get(data.requestId)
    if (operation === undefined) {
      // Stale/out-of-order/canceled reply: never settle or mutate state.
      return
    }
    this.pendingByRequestId.delete(data.requestId)
    operation.requestId = null
    this.clearTimer(operation)
    if (operation.settled || operation.canceled) return
    if (data.ok) {
      this.handleIncrementalSuccess(operation, data)
    } else {
      this.handleIncrementalFailure(operation, data)
    }
  }

  private readonly handleWorkerError = (): void => {
    this.failWorkerOperations()
  }

  private handleIncrementalSuccess(
    operation: EncodeOperation,
    data: Extract<
      EncodeProjectArchiveIncrementalResponse,
      { ok: true }
    >,
  ): void {
    let value: Uint8Array | string
    if (operation.output === 'base64') {
      if (typeof data.base64 !== 'string' || data.base64.length === 0) {
        this.failWorkerOperations(operation)
        return
      }
      value = data.base64
    } else {
      if (!(data.bytes instanceof Uint8Array) || data.bytes.byteLength === 0) {
        this.failWorkerOperations(operation)
        return
      }
      value = data.bytes
    }
    const receivedAt = nowMs()
    const encodeMs = numberOrZero(data.encodeMs)
    if (
      operation.generationKey === this.generationKey &&
      data.generation === operation.generationKey &&
      typeof data.stateVersion === 'number' &&
      Number.isFinite(data.stateVersion) &&
      data.stateVersion >= this.lastAppliedStateVersion
    ) {
      this.lastAppliedStateVersion = data.stateVersion
      this.acknowledgedTokens = new Set(
        Array.isArray(data.retainedTokens)
          ? data.retainedTokens.filter(
              (token): token is string => typeof token === 'string',
            )
          : [],
      )
    }
    reportMetrics(operation.context, {
      dispatchCloneMs: operation.cloneMs,
      dispatchPostMs: operation.postMs,
      encodeMs,
      returnMs: Math.max(
        0,
        receivedAt - operation.lastPostEndedAt - encodeMs,
      ),
      totalMs: Math.max(0, receivedAt - operation.startedAt),
      inputBufferBytes: operation.inputBufferBytes,
      archiveManifestMs: numberOrZero(data.manifestMs),
      archivePngMs: numberOrZero(data.pngMs),
      archivePngEncodes: numberOrZero(data.pngEncodes),
      archiveZipMs: numberOrZero(data.zipMs),
      archiveBase64Ms: numberOrZero(data.base64Ms),
      archiveReusedEntries: numberOrZero(data.reusedEntries),
      archiveRetainedBytes: numberOrZero(data.retainedBytes),
      archiveCacheBudgetBytes: numberOrZero(data.cacheBudgetBytes),
      archiveEvictedEntries: Array.isArray(data.evictedTokens)
        ? data.evictedTokens.length
        : 0,
      archiveReseeded: operation.reseeded,
    })
    this.finishSuccess(operation, value)
  }

  private handleIncrementalFailure(
    operation: EncodeOperation,
    data: Extract<
      EncodeProjectArchiveIncrementalResponse,
      { ok: false }
    >,
  ): void {
    if (
      Array.isArray(data.cacheMiss) &&
      data.cacheMiss.length > 0 &&
      !operation.reseeded &&
      operation.generationKey === this.generationKey
    ) {
      operation.reseeded = true
      try {
        const built = this.buildRequest(
          operation.document,
          operation.generationKey,
          true,
        )
        this.postIncremental(operation, built, 'reseed')
      } catch {
        this.failWorkerOperations(operation)
      }
      return
    }
    if (data.error !== undefined && isCanonicalErrorPayload(data.error)) {
      this.finishFailure(operation, reconstructionError(data.error))
      return
    }
    this.failWorkerOperations(operation)
  }

  private readonly failWorkerOperations = (
    extraOperation?: EncodeOperation,
  ): void => {
    const operations = new Set<EncodeOperation>(this.pendingByRequestId.values())
    if (extraOperation !== undefined) operations.add(extraOperation)
    this.pendingByRequestId.clear()
    this.terminateWorker()
    this.invalidateTokenState()
    for (const operation of operations) {
      operation.requestId = null
      this.clearTimer(operation)
      if (!operation.settled && !operation.canceled) {
        this.startFallback(operation)
      }
    }
  }

  private startFallback(operation: EncodeOperation): void {
    if (operation.settled || operation.canceled) return
    operation.attempt = 'fallback'
    if (operation.requestId !== null) {
      this.pendingByRequestId.delete(operation.requestId)
      operation.requestId = null
    }
    this.clearTimer(operation)
    if (this.workerFactory === null) {
      this.terminateWorker()
      this.invalidateTokenState()
    }
    const fallbackOptions = {
      ...(this.explicitWorkerFactory !== undefined
        ? { workerFactory: this.explicitWorkerFactory }
        : {}),
      timeoutMs: this.timeoutMs,
      onMetrics: (metrics: ProjectArchiveEncodeMetrics) => {
        reportMetrics(operation.context, {
          ...metrics,
          archiveIncrementalFallback: true,
        })
      },
    }
    let handle: { promise: Promise<Uint8Array | string>; cancel: () => void }
    try {
      handle =
        operation.output === 'base64'
          ? runEncodeProjectArchiveBase64(
              operation.document,
              fallbackOptions,
            )
          : runEncodeProjectArchive(operation.document, fallbackOptions)
    } catch (error) {
      this.finishFailure(operation, error)
      return
    }
    operation.fallbackHandle = handle
    handle.promise.then(
      (value) => {
        if (operation.settled || operation.canceled) return
        this.finishSuccess(operation, value)
      },
      (error: unknown) => {
        if (operation.settled || operation.canceled) return
        this.finishFailure(operation, error)
      },
    )
  }

  private finishSuccess(
    operation: EncodeOperation,
    value: Uint8Array | string,
  ): void {
    if (operation.settled) return
    operation.settled = true
    this.clearTimer(operation)
    if (operation.requestId !== null) {
      this.pendingByRequestId.delete(operation.requestId)
      operation.requestId = null
    }
    this.activeOperations.delete(operation)
    operation.resolve(value)
  }

  private finishFailure(operation: EncodeOperation, error: unknown): void {
    if (operation.settled) return
    operation.settled = true
    this.clearTimer(operation)
    if (operation.requestId !== null) {
      this.pendingByRequestId.delete(operation.requestId)
      operation.requestId = null
    }
    this.activeOperations.delete(operation)
    operation.reject(error)
  }

  private cancelOperation(operation: EncodeOperation): void {
    if (operation.settled) return
    operation.canceled = true
    operation.settled = true
    this.clearTimer(operation)
    if (operation.requestId !== null) {
      this.pendingByRequestId.delete(operation.requestId)
      operation.requestId = null
    }
    const fallback = operation.fallbackHandle
    operation.fallbackHandle = null
    if (fallback !== null) {
      try {
        fallback.cancel()
      } catch {
        // Cancellation is best-effort; the outcome is already ignored.
      }
    }
    this.activeOperations.delete(operation)
    operation.reject(new ProjectArchiveEncodeCancelledError())
  }
}

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** Convenience factory for the default background recovery encoder. */
export function createProjectArchiveIncrementalEncoder(
  options: ProjectArchiveIncrementalEncoderOptions = {},
): ProjectArchiveIncrementalEncoder {
  return new ProjectArchiveIncrementalEncoder(options)
}
