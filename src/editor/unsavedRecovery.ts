/**
 * Unsaved-work recovery snapshot for unexpected renderer reloads (fpi).
 *
 * While the committed document differs from the saved baseline, the dirty
 * state is mirrored into web storage as a versioned, checksummed payload:
 * the current document and the saved baseline, each as a `.lowpoly` archive,
 * plus session/lifecycle counters and the selection. A fresh renderer load
 * (dev HMR full-reload, manual reload, WKWebView reload) folds the snapshot
 * back into the new session/lifecycle, so the dirty document, its revision,
 * generation and dirty identity survive instead of restarting from an empty
 * revision-zero project. The user can explicitly discard the recovery from
 * the banner the host app shows for a recovered project.
 *
 * Clearing is the caller's lifecycle duty: this module removes the snapshot
 * on save (via the host app), on project replacement, on explicit discard,
 * and on any clean state. Corrupt, tampered, expired or undecodable
 * snapshots are rejected (and removed) rather than loaded, so a stale entry
 * can never resurrect into the wrong project: the decoded document name must
 * match the snapshot metadata and the checksum must verify.
 *
 * Limits are explicit. Undo/redo history is NOT preserved (only the
 * committed documents); the snapshot lives in localStorage, so whole-app
 * restarts recover too, bounded by {@link MAX_UNsavedRecoveryPayloadChars}.
 * When a payload exceeds the bound or storage refuses the write, the host
 * app falls back to blocking unload with a confirmation while dirty.
 */

import type { ProjectDocument } from './document'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import { ProjectArchiveIncrementalEncoder } from '../storage/projectArchiveIncremental'
import type {
  ProjectArchiveEncodeMetrics,
  ProjectArchiveWorkerLike,
} from '../storage/projectArchiveWorker'

export const UNSAVED_RECOVERY_STORAGE_KEY =
  'lowpoly-modler:unsaved-recovery:v1'

/** Hard payload bound (JSON characters); ~2.6 MB of archive bytes. */
export const MAX_UNsavedRecoveryPayloadChars = 3_500_000

/** Snapshots older than this are discarded instead of recovered. */
export const MAX_UNsavedRecoveryAgeMs = 7 * 24 * 60 * 60 * 1000

export const RECOVERY_SNAPSHOT_VERSION = 1

export interface UnsavedRecoverySelection {
  partIds: string[]
  groupIds: string[]
  faceIds: string[]
}

export interface UnsavedRecoveryInput {
  document: ProjectDocument
  savedDocument: ProjectDocument
  revision: number
  generation: number
  lifecycleGeneration: number
  savedRevision: number
  selection: UnsavedRecoverySelection
}

export interface LoadedUnsavedRecovery extends UnsavedRecoveryInput {
  savedAt: number
  projectName: string
}

/** Minimal synchronous storage contract (localStorage in the browser). */
export interface UnsavedRecoveryStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** Browser localStorage adapter; null when storage is unavailable. */
export function browserUnsavedRecoveryStorage():
  | UnsavedRecoveryStorage
  | null {
  try {
    const storage = globalThis.localStorage
    if (storage === undefined) return null
    return {
      getItem: (key) => storage.getItem(key),
      setItem: (key, value) => storage.setItem(key, value),
      removeItem: (key) => storage.removeItem(key),
    }
  } catch {
    return null
  }
}

interface RecoveryPayload {
  version: number
  savedAt: number
  projectName: string
  revision: number
  generation: number
  lifecycleGeneration: number
  savedRevision: number
  selection: UnsavedRecoverySelection
  documentB64: string
  savedDocumentB64: string
  checksum: string
}

function isNonnegativeSafeInt(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0
  )
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  )
}

/** FNV-1a (32-bit) over UTF-16 code units; tamper/corruption detector. */
function checksumOf(parts: readonly string[]): string {
  let hash = 0x811c9dc5
  for (const part of parts) {
    for (let index = 0; index < part.length; index += 1) {
      hash ^= part.charCodeAt(index)
      hash = Math.imul(hash, 0x01000193) >>> 0
    }
    hash ^= 0xff
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

export function bytesToBase64(bytes: Uint8Array): string {
  let out = ''
  for (let index = 0; index < bytes.length; index += 3) {
    const remaining = bytes.length - index
    const a = bytes[index]
    const b = remaining > 1 ? bytes[index + 1] : 0
    const c = remaining > 2 ? bytes[index + 2] : 0
    out += BASE64_ALPHABET[a >> 2]
    out += BASE64_ALPHABET[((a & 0x03) << 4) | (b >> 4)]
    out +=
      remaining > 1 ? BASE64_ALPHABET[((b & 0x0f) << 2) | (c >> 6)] : '='
    out += remaining > 2 ? BASE64_ALPHABET[c & 0x3f] : '='
  }
  return out
}

export function base64ToBytes(text: string): Uint8Array | null {
  if (text.length % 4 !== 0) return null
  const lookup = new Map<string, number>()
  BASE64_ALPHABET.split('').forEach((char, index) => lookup.set(char, index))
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0
  const bytes = new Uint8Array((text.length / 4) * 3 - padding)
  let offset = 0
  for (let index = 0; index < text.length; index += 4) {
    const values: number[] = []
    for (let at = index; at < index + 4; at += 1) {
      const char = text[at]
      if (char === '=') {
        values.push(0)
      } else {
        const value = lookup.get(char)
        if (value === undefined) return null
        values.push(value)
      }
    }
    const triple =
      (values[0] << 18) | (values[1] << 12) | (values[2] << 6) | values[3]
    if (offset < bytes.length) bytes[offset++] = (triple >> 16) & 0xff
    if (offset < bytes.length) bytes[offset++] = (triple >> 8) & 0xff
    if (offset < bytes.length) bytes[offset++] = triple & 0xff
  }
  return bytes
}

export interface RecoveryArchiveRequest {
  document: ProjectDocument
  generation: number
  lifecycleGeneration: number
}

interface CachedRecoveryArchive extends RecoveryArchiveRequest {
  base64: string
}

/**
 * Bounded (at most two entries) archive-encoding cache for the debounced
 * recovery path. Entries are keyed by immutable document identity plus the
 * session/lifecycle project generation; the cache keeps only the saved and
 * latest committed encodings and reuses an existing entry when a save moves
 * that document from current to saved. Metadata, selection, checksum, size
 * check and serialization are always rebuilt by the snapshot writer.
 */
export class UnsavedRecoveryArchiveCache {
  private entries: CachedRecoveryArchive[] = []
  private encodeCountValue = 0
  private reuseCountValue = 0
  private readonly encode: (document: ProjectDocument) => Uint8Array

  constructor(
    options: {
      encode?: (document: ProjectDocument) => Uint8Array
    } = {},
  ) {
    this.encode = options.encode ?? encodeProjectArchive
  }

  /** Number of archive encodes performed by this cache instance. */
  get encodeCount(): number {
    return this.encodeCountValue
  }

  /** Number of document archive lookups served from retained entries. */
  get reuseCount(): number {
    return this.reuseCountValue
  }

  /** Number of retained archive encodings (always 0, 1 or 2). */
  get size(): number {
    return this.entries.length
  }

  /** Drop retained encodings while keeping cumulative diagnostics. */
  invalidate(): void {
    this.entries = []
  }

  /**
   * Resolve one retained archive without encoding. Counts a reuse only on a
   * hit; the caller uses this for worker-backed recovery so an uncached slot
   * never falls back to the synchronous codec on the normal debounced path.
   */
  peekArchive(request: RecoveryArchiveRequest): string | null {
    const hit = this.entries.find((entry) =>
      matchesArchiveRequest(entry, request),
    )
    if (hit === undefined) return null
    this.reuseCountValue += 1
    return hit.base64
  }

  /**
   * Retain one encoded result, replacing any matching identity and keeping
   * the bounded two-slot LRU (most recently remembered first).
   */
  rememberArchive(request: RecoveryArchiveRequest, base64: string): void {
    const existing = this.entries.findIndex((entry) =>
      matchesArchiveRequest(entry, request),
    )
    if (existing >= 0) this.entries.splice(existing, 1)
    this.entries.unshift({ ...request, base64 })
    if (this.entries.length > 2) this.entries.length = 2
  }

  /** Replace the retained set with exactly the distinct supplied slots. */
  retainArchives(
    entries: ReadonlyArray<{
      request: RecoveryArchiveRequest
      base64: string
    }>,
  ): void {
    const next: CachedRecoveryArchive[] = []
    for (const { request, base64 } of entries) {
      if (
        next.some((entry) => matchesArchiveRequest(entry, request))
      ) {
        continue
      }
      next.push({ ...request, base64 })
      if (next.length === 2) break
    }
    this.entries = next
  }

  /**
   * Resolve base64 archives for the current and saved documents, encoding
   * only identities absent from the cache. The retained set becomes exactly
   * the distinct documents requested here (at most two).
   */
  archivesFor(
    current: RecoveryArchiveRequest,
    saved: RecoveryArchiveRequest,
  ): { currentBase64: string; savedBase64: string } {
    const nextEntries: CachedRecoveryArchive[] = []
    const resolve = (request: RecoveryArchiveRequest): string => {
      const hit =
        this.entries.find((entry) => matchesArchiveRequest(entry, request)) ??
        nextEntries.find((entry) => matchesArchiveRequest(entry, request))
      if (hit !== undefined) {
        this.reuseCountValue += 1
        if (!nextEntries.includes(hit)) nextEntries.push(hit)
        return hit.base64
      }
      this.encodeCountValue += 1
      const base64 = bytesToBase64(this.encode(request.document))
      const entry: CachedRecoveryArchive = { ...request, base64 }
      nextEntries.push(entry)
      return base64
    }
    const currentBase64 = resolve(current)
    const savedBase64 = resolve(saved)
    this.entries = nextEntries
    return { currentBase64, savedBase64 }
  }
}

function matchesArchiveRequest(
  entry: RecoveryArchiveRequest,
  request: RecoveryArchiveRequest,
): boolean {
  return (
    entry.document === request.document &&
    entry.generation === request.generation &&
    entry.lifecycleGeneration === request.lifecycleGeneration
  )
}

export interface UnsavedRecoverySessionView {
  readonly isEditing: boolean
  readonly committedDocument: ProjectDocument
  readonly revision: number
  readonly generation: number
}

export interface UnsavedRecoveryLifecycleView {
  readonly isDirty: boolean
  readonly savedDocument: ProjectDocument
  readonly savedRevision: number
  readonly generation: number
}

export type UnsavedRecoveryCapture =
  | { status: 'editing' }
  | { status: 'clean' }
  | { status: 'dirty'; input: UnsavedRecoveryInput }

/**
 * Decide whether the current session/lifecycle state is recoverable. Active
 * gesture previews are never captured (the committed snapshot is their
 * baseline), and clean states report `clean` so callers remove any snapshot.
 */
export function captureUnsavedRecoveryState(
  session: UnsavedRecoverySessionView,
  lifecycle: UnsavedRecoveryLifecycleView,
  selection: UnsavedRecoverySelection,
  options: { committedWhileEditing?: boolean } = {},
): UnsavedRecoveryCapture {
  if (session.isEditing && options.committedWhileEditing !== true) {
    return { status: 'editing' }
  }
  if (!lifecycle.isDirty) return { status: 'clean' }
  return {
    status: 'dirty',
    input: {
      document: session.committedDocument,
      savedDocument: lifecycle.savedDocument,
      revision: session.revision,
      generation: session.generation,
      lifecycleGeneration: lifecycle.generation,
      savedRevision: lifecycle.savedRevision,
      selection: {
        partIds: [...selection.partIds],
        groupIds: [...selection.groupIds],
        faceIds: [...selection.faceIds],
      },
    },
  }
}

/**
 * Serialize a dirty state, or null when the payload would exceed the bound.
 * The saved baseline is always stored separately (even when its bytes equal
 * the current document), so a recovered project keeps its exact dirty
 * identity: undoing back to the recovered baseline is clean again.
 */
export interface ResolvedRecoveryArchives {
  currentBase64: string
  savedBase64: string
}

/**
 * Serialize a dirty state from already-resolved archive base64 strings,
 * rebuilding checksum, bounded size check and metadata every time. Used by
 * the worker-backed coordinator so metadata/selection refreshes never touch
 * the canonical encoder on the UI thread.
 */
export function serializeUnsavedRecoverySnapshot(
  input: UnsavedRecoveryInput,
  archives: ResolvedRecoveryArchives,
  options: {
    savedAt?: number
    maxPayloadChars?: number
  } = {},
): string | null {
  const maxPayloadChars =
    options.maxPayloadChars ?? MAX_UNsavedRecoveryPayloadChars
  const draft = {
    version: RECOVERY_SNAPSHOT_VERSION,
    savedAt: options.savedAt ?? Date.now(),
    projectName: input.document.name,
    revision: input.revision,
    generation: input.generation,
    lifecycleGeneration: input.lifecycleGeneration,
    savedRevision: input.savedRevision,
    selection: {
      partIds: [...input.selection.partIds],
      groupIds: [...input.selection.groupIds],
      faceIds: [...input.selection.faceIds],
    },
    documentB64: archives.currentBase64,
    savedDocumentB64: archives.savedBase64,
  }
  const payload: RecoveryPayload = {
    ...draft,
    checksum: checksumOf(checksumParts(draft)),
  }
  const serialized = JSON.stringify(payload)
  return serialized.length <= maxPayloadChars ? serialized : null
}

export function createUnsavedRecoverySnapshot(
  input: UnsavedRecoveryInput,
  options: {
    savedAt?: number
    maxPayloadChars?: number
    cache?: UnsavedRecoveryArchiveCache
  } = {},
): string | null {
  const archives = (
    options.cache ?? new UnsavedRecoveryArchiveCache()
  ).archivesFor(
    {
      document: input.document,
      generation: input.generation,
      lifecycleGeneration: input.lifecycleGeneration,
    },
    {
      document: input.savedDocument,
      generation: input.generation,
      lifecycleGeneration: input.lifecycleGeneration,
    },
  )
  return serializeUnsavedRecoverySnapshot(input, archives, options)
}

function checksumParts(payload: Omit<RecoveryPayload, 'checksum'>): string[] {
  return [
    String(payload.version),
    String(payload.savedAt),
    payload.projectName,
    String(payload.revision),
    String(payload.generation),
    String(payload.lifecycleGeneration),
    String(payload.savedRevision),
    payload.selection.partIds.join('\n'),
    payload.selection.groupIds.join('\n'),
    payload.selection.faceIds.join('\n'),
    payload.documentB64,
    payload.savedDocumentB64,
  ]
}

/** Persist a dirty state; false when bounded out or storage refuses. */
export function writeUnsavedRecovery(
  storage: UnsavedRecoveryStorage | null,
  input: UnsavedRecoveryInput,
  options: {
    savedAt?: number
    maxPayloadChars?: number
    cache?: UnsavedRecoveryArchiveCache
  } = {},
): boolean {
  if (storage === null) return false
  let serialized: string | null
  try {
    serialized = createUnsavedRecoverySnapshot(input, options)
  } catch {
    return false
  }
  if (serialized === null) return false
  try {
    storage.setItem(UNSAVED_RECOVERY_STORAGE_KEY, serialized)
    return true
  } catch {
    return false
  }
}

export function clearUnsavedRecovery(
  storage: UnsavedRecoveryStorage | null,
  cache: UnsavedRecoveryArchiveCache | null = null,
): void {
  cache?.invalidate()
  if (storage === null) return
  try {
    storage.removeItem(UNSAVED_RECOVERY_STORAGE_KEY)
  } catch {
    // A refusing store must never break save/open flows.
  }
}

export type UnsavedRecoveryPersistStatus =
  | 'persisted'
  | 'failed'
  | 'stale'

export type UnsavedRecoveryFailureReason =
  | 'storage-unavailable'
  | 'storage-refused'
  | 'oversized'
  | 'encode-failed'
  | 'write-failed'
  | 'superseded'

export interface UnsavedRecoveryWriteTiming {
  dispatchMs: number
  encodeMs: number
  returnMs: number
  serializeMs: number
  storageMs: number
  totalMs: number
  encodes: number
  /** Optional A16 incremental worker phase/cache measurements. */
  manifestMs?: number
  pngMs?: number
  pngEncodes?: number
  zipMs?: number
  base64Ms?: number
  reusedEntries?: number
  retainedBytes?: number
  cacheBudgetBytes?: number
  /** Unique texture/source bytes cloned/transferred for this write. */
  transferBytes?: number
  reseeded?: boolean
  incrementalFallback?: boolean
}

export interface UnsavedRecoveryPersistResult {
  status: UnsavedRecoveryPersistStatus
  persisted: boolean
  reason?: UnsavedRecoveryFailureReason
  encodes: number
  timing?: UnsavedRecoveryWriteTiming
}

/** X13 trial: honest recovery health, kept distinct from explicit Save. */
export type RecoveryHealthState =
  | 'clean'
  | 'current'
  | 'pending'
  | 'unavailable'

export interface RecoveryHealthInput {
  /** Explicit-save dirty state (project lifecycle), never inferred here. */
  isDirty: boolean
  hasPersistedState: boolean
  pendingCount: number
  inFlight: boolean
  storageFailureCount: number
  /** False only when storage is known unavailable (null adapter). */
  storageAvailable?: boolean
  /** Epoch-ms of the last successful recovery persist, when known. */
  lastPersistedAt?: number | null
  /** Epoch-ms of the last failed recovery persist finish, when known (X13 F1). */
  lastFailureAt?: number | null
  /**
   * Monotonic outcome sequence of the last successful persist, when known.
   * Compared against {@link lastFailureSequence} (not timestamps) so a
   * success and a failure landing in the same millisecond still order
   * deterministically by completion order.
   */
  lastPersistedSequence?: number | null
  /** Monotonic outcome sequence of the last failed persist, when known. */
  lastFailureSequence?: number | null
}

export interface RecoveryHealth {
  state: RecoveryHealthState
  label: string
}

/** Null-safe ISO stamp (F7): non-finite/out-of-range epochs yield ''. */
function recoveryHealthStamp(at: number | null | undefined): string {
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return ''
  try {
    const date = new Date(at)
    if (!Number.isFinite(date.getTime())) return ''
    return ` · recovery saved ${date.toISOString()}`
  } catch {
    return ''
  }
}

/**
 * Pure read-only health projection (X13): reads coordinator counters only,
 * performs no writes, and never reports an unsaved-but-recovered change as
 * saved. `clean` means explicitly saved/no dirty work; `current` means a
 * recovery snapshot exists but the project is still unsaved.
 *
 * Precedence (F1/F3, pinned by tests):
 *  1. clean when not dirty;
 *  2. pending while a write is queued/in flight — even when storage is
 *     unavailable or the latest settled outcome failed (transient: the
 *     in-flight write may still succeed);
 *  3. unavailable when the latest settled outcome failed, even if an older
 *     persisted snapshot exists, or storage is known unavailable. Latest
 *     is decided by outcome sequence (`lastFailureSequence` vs
 *     `lastPersistedSequence`) when either is known — completion order,
 *     immune to same-millisecond timestamp ties; only when neither
 *     sequence is known does it fall back to timestamps
 *     (`lastFailureAt > lastPersistedAt`, so an exact timestamp tie with
 *     no sequences reports the success, the pre-sequence behavior);
 *  4. current only when a persisted state exists and no later failure;
 *  5. unavailable on recorded failures with nothing persisted;
 *  6. otherwise pending (debounce window before the first write settles).
 */
export function describeRecoveryHealth(input: RecoveryHealthInput): RecoveryHealth {
  if (!input.isDirty) {
    return { state: 'clean', label: 'Saved · no recovery snapshot needed' }
  }
  if (input.pendingCount > 0 || input.inFlight) {
    return { state: 'pending', label: 'Recovery pending…' }
  }
  const persistedAt =
    typeof input.lastPersistedAt === 'number' && Number.isFinite(input.lastPersistedAt)
      ? input.lastPersistedAt
      : null
  const failureAt =
    typeof input.lastFailureAt === 'number' && Number.isFinite(input.lastFailureAt)
      ? input.lastFailureAt
      : null
  const persistedSeq =
    typeof input.lastPersistedSequence === 'number' &&
    Number.isFinite(input.lastPersistedSequence)
      ? input.lastPersistedSequence
      : null
  const failureSeq =
    typeof input.lastFailureSequence === 'number' &&
    Number.isFinite(input.lastFailureSequence)
      ? input.lastFailureSequence
      : null
  const latestFailed =
    persistedSeq !== null || failureSeq !== null
      ? failureSeq !== null && (persistedSeq === null || failureSeq > persistedSeq)
      : failureAt !== null && (persistedAt === null || failureAt > persistedAt)
  if (latestFailed || input.storageAvailable === false) {
    return { state: 'unavailable', label: 'Recovery unavailable (storage)' }
  }
  if (input.hasPersistedState) {
    return {
      state: 'current',
      label: `Recovery current${recoveryHealthStamp(persistedAt)} · unsaved`,
    }
  }
  if (input.storageFailureCount > 0) {
    return { state: 'unavailable', label: 'Recovery unavailable (storage)' }
  }
  return { state: 'pending', label: 'Recovery pending…' }
}

export interface UnsavedRecoveryEncodeHandle {
  /** Worker path returns base64 text; injected/test encoders may return bytes. */
  promise: Promise<Uint8Array | string>
  cancel: () => void
}

export interface UnsavedRecoveryEncodeContext {
  onMetrics?: (metrics: ProjectArchiveEncodeMetrics) => void
  /** Session project generation supplied to the default incremental encoder. */
  generation?: number
  /** Lifecycle project generation supplied to the default incremental encoder. */
  lifecycleGeneration?: number
}

export type UnsavedRecoveryAsyncEncoder = (
  document: ProjectDocument,
  context: UnsavedRecoveryEncodeContext,
) => UnsavedRecoveryEncodeHandle

export interface UnsavedRecoveryScheduleOptions {
  /** Overrides the coordinator's default storage for this request. */
  storage?: UnsavedRecoveryStorage | null
  savedAt?: number
  maxPayloadChars?: number
}

export interface UnsavedRecoveryCoordinatorOptions {
  cache?: UnsavedRecoveryArchiveCache
  encode?: UnsavedRecoveryAsyncEncoder
  /**
   * Worker factory for the default background incremental encoder (A16).
   * Injectable for tests; defaults to the bundled local archive worker.
   */
  workerFactory?: () => ProjectArchiveWorkerLike
  /** Encoded-entry cache budget for the default incremental worker (bytes). */
  cacheBudgetBytes?: number
  /** Per-encode timeout for the default incremental/fallback path. */
  encodeTimeoutMs?: number
  /**
   * Whether worker-backed async encoding is available. Defaults to true
   * when an encoder or worker factory is injected and to
   * `typeof Worker === 'function'` otherwise; false uses the synchronous
   * canonical fallback.
   */
  supportsWorker?: boolean
  storage?: UnsavedRecoveryStorage | null
  now?: () => number
  timestamp?: () => number
  onTiming?: (timing: UnsavedRecoveryWriteTiming) => void
  onWrite?: (result: UnsavedRecoveryPersistResult) => void
}

interface PersistedRecoveryState {
  document: ProjectDocument
  savedDocument: ProjectDocument
  revision: number
  generation: number
  lifecycleGeneration: number
  savedRevision: number
  partIds: string[]
  groupIds: string[]
  faceIds: string[]
}

interface RecoveryWaiter {
  input: UnsavedRecoveryInput
  resolve: (result: UnsavedRecoveryPersistResult) => void
}

interface ActiveRecoveryRun {
  epoch: number
  input: UnsavedRecoveryInput
  latestInput: UnsavedRecoveryInput
  latestOptions: UnsavedRecoveryScheduleOptions
  storage: UnsavedRecoveryStorage | null
  waiters: RecoveryWaiter[]
}

interface PendingRecoveryRun {
  input: UnsavedRecoveryInput
  options: UnsavedRecoveryScheduleOptions
  storage: UnsavedRecoveryStorage
  waiters: RecoveryWaiter[]
}

function defaultNowMs(): number {
  if (
    typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
  ) {
    return performance.now()
  }
  return Date.now()
}

function sameArchiveDocuments(
  left: UnsavedRecoveryInput,
  right: UnsavedRecoveryInput,
): boolean {
  return (
    left.document === right.document &&
    left.savedDocument === right.savedDocument &&
    left.generation === right.generation &&
    left.lifecycleGeneration === right.lifecycleGeneration
  )
}

function sameStringArray(left: readonly string[], right: readonly string[]) {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function sameSelection(
  state: PersistedRecoveryState,
  input: UnsavedRecoveryInput,
): boolean {
  return (
    sameStringArray(state.partIds, input.selection.partIds) &&
    sameStringArray(state.groupIds, input.selection.groupIds) &&
    sameStringArray(state.faceIds, input.selection.faceIds)
  )
}

function stampOf(input: UnsavedRecoveryInput): PersistedRecoveryState {
  return {
    document: input.document,
    savedDocument: input.savedDocument,
    revision: input.revision,
    generation: input.generation,
    lifecycleGeneration: input.lifecycleGeneration,
    savedRevision: input.savedRevision,
    partIds: [...input.selection.partIds],
    groupIds: [...input.selection.groupIds],
    faceIds: [...input.selection.faceIds],
  }
}

function staleRecoveryResult(): UnsavedRecoveryPersistResult {
  return {
    status: 'stale',
    persisted: false,
    reason: 'superseded',
    encodes: 0,
  }
}

/**
 * Recovery write coordinator built on the bounded A1 archive slots and the
 * A5 worker encoder.
 *
 * At most one worker encode is in flight; while it runs, newer states
 * collapse into one latest pending request (selection-only updates merge
 * into the active request and refresh metadata without re-encoding). Clear,
 * discard, baseline changes, replacement and teardown advance the write epoch
 * and cancel/ignore late completions, so an old encode can never resurrect a
 * cleared snapshot or overwrite a newer dirty revision. The synchronous
 * canonical path is retained for lifecycle boundaries and hosts without
 * workers.
 */
export class UnsavedRecoveryCoordinator {
  readonly cache: UnsavedRecoveryArchiveCache
  private readonly encode: UnsavedRecoveryAsyncEncoder
  private readonly defaultEncoder: ProjectArchiveIncrementalEncoder | null
  private readonly supportsWorker: boolean
  private readonly defaultStorage: UnsavedRecoveryStorage | null
  private readonly nowMs: () => number
  private readonly timestamp: () => number
  private epochValue = 0
  private active: ActiveRecoveryRun | null = null
  private activeHandle: UnsavedRecoveryEncodeHandle | null = null
  private pending: PendingRecoveryRun | null = null
  private persistedStateValue: PersistedRecoveryState | null = null
  private lastPersistedAtValue: number | null = null
  private lastFailureAtValue: number | null = null
  /** Monotonic completion counter shared by success/failure notes (X13). */
  private persistOutcomeSequenceValue = 0
  private lastPersistedSequenceValue: number | null = null
  private lastFailureSequenceValue: number | null = null
  private asyncEncodeCountValue = 0
  private storageWriteCountValue = 0
  /**
   * Consecutive persist failures since the last successful persist (X13
   * health semantics): reset to 0 by every success and by a
   * clear-persisted invalidation. Lifetime diagnostics live in
   * {@link lifetimeStorageFailureCount} instead.
   */
  private storageFailureCountValue = 0
  /** Lifetime persist failures since the last clear-persisted reset (X13). */
  private lifetimeStorageFailureCountValue = 0
  private lastTimingValue: UnsavedRecoveryWriteTiming | null = null
  private onTimingValue: ((timing: UnsavedRecoveryWriteTiming) => void) | null
  private onWriteValue:
    | ((result: UnsavedRecoveryPersistResult) => void)
    | null

  constructor(options: UnsavedRecoveryCoordinatorOptions = {}) {
    this.cache = options.cache ?? new UnsavedRecoveryArchiveCache()
    if (options.encode !== undefined) {
      this.encode = options.encode
      this.defaultEncoder = null
    } else {
      const encoder = new ProjectArchiveIncrementalEncoder({
        ...(options.workerFactory !== undefined
          ? { workerFactory: options.workerFactory }
          : {}),
        ...(options.cacheBudgetBytes !== undefined
          ? { cacheBudgetBytes: options.cacheBudgetBytes }
          : {}),
        ...(options.encodeTimeoutMs !== undefined
          ? { timeoutMs: options.encodeTimeoutMs }
          : {}),
      })
      this.defaultEncoder = encoder
      this.encode = (document, context) => encoder.encode(document, context)
    }
    this.supportsWorker =
      options.supportsWorker ??
      (options.encode !== undefined ||
        options.workerFactory !== undefined ||
        typeof Worker === 'function')
    this.defaultStorage = options.storage ?? null
    this.nowMs = options.now ?? defaultNowMs
    this.timestamp = options.timestamp ?? (() => Date.now())
    this.onTimingValue = options.onTiming ?? null
    this.onWriteValue = options.onWrite ?? null
  }

  /** Monotonic write epoch; references from older epochs are stale. */
  get epoch(): number {
    return this.epochValue
  }

  get asyncEncodeCount(): number {
    return this.asyncEncodeCountValue
  }

  get storageWriteCount(): number {
    return this.storageWriteCountValue
  }

  /**
   * Consecutive persist failures since the last successful persist (or the
   * last clear-persisted reset). This is the count health projections
   * should read as "currently failing"; use
   * {@link lifetimeStorageFailureCount} for cumulative diagnostics.
   */
  get storageFailureCount(): number {
    return this.storageFailureCountValue
  }

  /**
   * Lifetime persist failures since the last clear-persisted reset
   * (`clear`/`dispose`/`invalidate({clearPersisted:true})`). Successes do
   * not reset it; it is diagnostics only and never drives health alone.
   */
  get lifetimeStorageFailureCount(): number {
    return this.lifetimeStorageFailureCountValue
  }

  /** Outcome sequence of the last successful persist, or null (X13). */
  get lastPersistedSequence(): number | null {
    return this.persistedStateValue === null
      ? null
      : this.lastPersistedSequenceValue
  }

  /** Outcome sequence of the last failed persist finish, or null (X13). */
  get lastFailureSequence(): number | null {
    return this.lastFailureSequenceValue
  }

  get pendingCount(): number {
    return this.pending === null ? 0 : 1
  }

  get inFlight(): boolean {
    return this.active !== null || this.activeHandle !== null
  }

  get lastTiming(): UnsavedRecoveryWriteTiming | null {
    return this.lastTimingValue
  }

  get hasPersistedState(): boolean {
    return this.persistedStateValue !== null
  }

  /** Epoch-ms of the last successful recovery persist, or null (X13). */
  get lastPersistedAt(): number | null {
    return this.persistedStateValue === null ? null : this.lastPersistedAtValue
  }

  /** Epoch-ms of the last failed recovery persist finish, or null (X13 F1). */
  get lastFailureAt(): number | null {
    return this.lastFailureAtValue
  }

  private notePersistSuccess(): void {
    this.lastPersistedAtValue = this.timestamp()
    this.lastPersistedSequenceValue = ++this.persistOutcomeSequenceValue
    // Health semantics (X13): a success clears the consecutive-failure
    // streak; the lifetime diagnostic counter is untouched.
    this.storageFailureCountValue = 0
  }

  /** Stamp + count one failed persist finish (single accounting point, F1). */
  private notePersistFailure(): void {
    this.lastFailureAtValue = this.timestamp()
    this.lastFailureSequenceValue = ++this.persistOutcomeSequenceValue
    this.storageFailureCountValue += 1
    this.lifetimeStorageFailureCountValue += 1
  }

  /** Reset outcome stamps/sequences/counts with a clear-persisted wipe (X13). */
  private resetPersistOutcomeState(): void {
    this.lastPersistedAtValue = null
    this.lastFailureAtValue = null
    this.persistOutcomeSequenceValue = 0
    this.lastPersistedSequenceValue = null
    this.lastFailureSequenceValue = null
    this.storageFailureCountValue = 0
    this.lifetimeStorageFailureCountValue = 0
  }

  setListeners(listeners: {
    onTiming?: (timing: UnsavedRecoveryWriteTiming) => void
    onWrite?: (result: UnsavedRecoveryPersistResult) => void
  }): void {
    this.onTimingValue = listeners.onTiming ?? null
    this.onWriteValue = listeners.onWrite ?? null
  }

  /**
   * Mark a state as already durable (used right after loading a recovered
   * snapshot).
   */
  markPersisted(input: UnsavedRecoveryInput): void {
    this.persistedStateValue = stampOf(input)
    this.notePersistSuccess()
  }

  /** Whether the exact supplied state is the last durably persisted one. */
  isPersistedFor(input: UnsavedRecoveryInput): boolean {
    const persisted = this.persistedStateValue
    if (persisted === null) return false
    return (
      persisted.document === input.document &&
      persisted.savedDocument === input.savedDocument &&
      persisted.revision === input.revision &&
      persisted.generation === input.generation &&
      persisted.lifecycleGeneration === input.lifecycleGeneration &&
      persisted.savedRevision === input.savedRevision &&
      sameSelection(persisted, input)
    )
  }

  /**
   * Advance the epoch, cancel an in-flight encode and drop pending work.
   * Cache retention and persisted stamp are opt-out because an explicit save
   * must yield the worker without discarding reusable archive slots or the
   * still-valid stored snapshot.
   */
  invalidate(
    options: { clearCache?: boolean; clearPersisted?: boolean } = {},
  ): void {
    this.epochValue += 1
    const active = this.active
    this.active = null
    const handle = this.activeHandle
    this.activeHandle = null
    if (handle !== null) {
      try {
        handle.cancel()
      } catch {
        // Cancellation is best-effort; the epoch check still rejects replies.
      }
    }
    if (active !== null) {
      const stale = staleRecoveryResult()
      for (const waiter of active.waiters) waiter.resolve(stale)
    }
    if (this.pending !== null) {
      const stale = staleRecoveryResult()
      const pending = this.pending
      this.pending = null
      for (const waiter of pending.waiters) waiter.resolve(stale)
    }
    if (options.clearCache === true) {
      this.cache.invalidate()
      this.defaultEncoder?.reset()
    }
    if (options.clearPersisted === true) {
      this.persistedStateValue = null
      this.resetPersistOutcomeState()
    }
  }

  /** Yield the async slot to an explicit save without clearing recovery. */
  yieldToExplicitSave(): void {
    this.invalidate({ clearCache: false, clearPersisted: false })
  }

  /**
   * Clear stored recovery, retained archives and outstanding work. Used on
   * clean transitions, discard, undo-to-baseline and project replacement.
   */
  clear(
    storage: UnsavedRecoveryStorage | null | undefined = undefined,
  ): void {
    const target =
      storage !== undefined ? storage : this.defaultStorage
    this.invalidate({ clearCache: true, clearPersisted: true })
    clearUnsavedRecovery(target, this.cache)
  }

  /** Invalidate all work and retained archives on component teardown. */
  dispose(): void {
    this.invalidate({ clearCache: true, clearPersisted: true })
  }

  /**
   * Persist one dirty state through the bounded slots: worker-backed when
   * supported, otherwise the synchronous canonical fallback. The returned
   * promise resolves with the outcome for this request (or `stale` if a
   * newer pending state replaced it).
   */
  schedule(
    input: UnsavedRecoveryInput,
    options: UnsavedRecoveryScheduleOptions = {},
  ): Promise<UnsavedRecoveryPersistResult> {
    const storage =
      options.storage !== undefined ? options.storage : this.defaultStorage
    if (!this.supportsWorker) {
      const before = this.cache.encodeCount
      const persisted = this.flushSync(input, options)
      const encodes = this.cache.encodeCount - before
      const result: UnsavedRecoveryPersistResult = {
        status: persisted ? 'persisted' : 'failed',
        persisted,
        ...(persisted ? {} : { reason: 'write-failed' as const }),
        encodes,
      }
      this.notifyWrite(result)
      return Promise.resolve(result)
    }
    if (storage === null) {
      const result: UnsavedRecoveryPersistResult = {
        status: 'failed',
        persisted: false,
        reason: 'storage-unavailable',
        encodes: 0,
      }
      this.notePersistFailure()
      this.notifyWrite(result)
      return Promise.resolve(result)
    }

    if (this.active !== null && sameArchiveDocuments(this.active.input, input)) {
      this.active.latestInput = input
      this.active.latestOptions = options
      this.active.storage = storage
      return new Promise((resolve) => {
        this.active!.waiters.push({ input, resolve })
      })
    }
    if (this.active !== null) {
      const waiter = this.waitForPending(input, options, storage)
      return waiter
    }
    if (this.pending !== null) {
      // Defensive: an active run normally owns pending draining.
      return this.waitForPending(input, options, storage)
    }
    const promise = new Promise<UnsavedRecoveryPersistResult>((resolve) => {
      const waiter: RecoveryWaiter = { input, resolve }
      this.startRun(input, options, storage, [waiter], this.epochValue)
    })
    return promise
  }

  private waitForPending(
    input: UnsavedRecoveryInput,
    options: UnsavedRecoveryScheduleOptions,
    storage: UnsavedRecoveryStorage,
  ): Promise<UnsavedRecoveryPersistResult> {
    if (this.pending !== null) {
      const stale = staleRecoveryResult()
      for (const waiter of this.pending.waiters) waiter.resolve(stale)
    }
    return new Promise<UnsavedRecoveryPersistResult>((resolve) => {
      this.pending = {
        input,
        options,
        storage,
        waiters: [{ input, resolve }],
      }
    })
  }

  /**
   * Synchronous lifecycle-boundary flush (hidden/pagehide/beforeunload or
   * hosts without worker support). Invalidates any outstanding async work so
   * a late completion cannot overwrite this synchronous write; cache hits
   * still avoid a redundant canonical encode.
   */
  flushSync(
    input: UnsavedRecoveryInput,
    options: UnsavedRecoveryScheduleOptions = {},
  ): boolean {
    const storage =
      options.storage !== undefined ? options.storage : this.defaultStorage
    this.invalidate({ clearCache: false, clearPersisted: false })
    if (storage === null) {
      this.notePersistFailure()
      return false
    }
    const startedAt = this.nowMs()
    const currentRequest: RecoveryArchiveRequest = {
      document: input.document,
      generation: input.generation,
      lifecycleGeneration: input.lifecycleGeneration,
    }
    const savedRequest: RecoveryArchiveRequest = {
      document: input.savedDocument,
      generation: input.generation,
      lifecycleGeneration: input.lifecycleGeneration,
    }
    const encodesBefore = this.cache.encodeCount
    const archiveStartedAt = this.nowMs()
    let archives: ResolvedRecoveryArchives
    try {
      archives = this.cache.archivesFor(currentRequest, savedRequest)
    } catch {
      this.notePersistFailure()
      return false
    }
    const archiveMs = this.nowMs() - archiveStartedAt
    const encodes = this.cache.encodeCount - encodesBefore
    const attempt = this.attemptWrite(storage, input, archives, {
      savedAt: options.savedAt ?? this.timestamp(),
      maxPayloadChars: options.maxPayloadChars,
    })
    const timing: UnsavedRecoveryWriteTiming = {
      dispatchMs: 0,
      encodeMs: archiveMs,
      returnMs: 0,
      serializeMs: attempt.serializeMs,
      storageMs: attempt.storageMs,
      totalMs: this.nowMs() - startedAt,
      encodes,
    }
    this.lastTimingValue = timing
    this.notifyTiming(timing)
    if (attempt.persisted) {
      this.persistedStateValue = stampOf(input)
      this.notePersistSuccess()
    } else {
      this.notePersistFailure()
    }
    const result: UnsavedRecoveryPersistResult = {
      status: attempt.persisted ? 'persisted' : 'failed',
      persisted: attempt.persisted,
      ...(attempt.reason !== undefined ? { reason: attempt.reason } : {}),
      encodes,
      timing,
    }
    this.notifyWrite(result)
    return attempt.persisted
  }

  private startRun(
    input: UnsavedRecoveryInput,
    options: UnsavedRecoveryScheduleOptions,
    storage: UnsavedRecoveryStorage,
    waiters: RecoveryWaiter[],
    epoch: number,
  ): void {
    const run: ActiveRecoveryRun = {
      epoch,
      input,
      latestInput: input,
      latestOptions: options,
      storage,
      waiters,
    }
    this.active = run
    void this.processRun(run)
  }

  private async processRun(run: ActiveRecoveryRun): Promise<void> {
    const startedAt = this.nowMs()
    const timing: UnsavedRecoveryWriteTiming = {
      dispatchMs: 0,
      encodeMs: 0,
      returnMs: 0,
      serializeMs: 0,
      storageMs: 0,
      totalMs: 0,
      encodes: 0,
    }
    try {
      const storage = run.storage
      if (storage === null) {
        this.finishRun(run, {
          status: 'failed',
          persisted: false,
          reason: 'storage-unavailable',
          encodes: 0,
        })
        return
      }
      const currentRequest: RecoveryArchiveRequest = {
        document: run.input.document,
        generation: run.input.generation,
        lifecycleGeneration: run.input.lifecycleGeneration,
      }
      const savedRequest: RecoveryArchiveRequest = {
        document: run.input.savedDocument,
        generation: run.input.generation,
        lifecycleGeneration: run.input.lifecycleGeneration,
      }
      const resolved: Array<{
        request: RecoveryArchiveRequest
        base64: string
      }> = []
      const findResolved = (
        request: RecoveryArchiveRequest,
      ): string | null =>
        resolved.find((entry) =>
          matchesArchiveRequest(entry.request, request),
        )?.base64 ?? null

      let currentBase64 = this.cache.peekArchive(currentRequest)
      if (currentBase64 !== null) {
        resolved.push({ request: currentRequest, base64: currentBase64 })
      }
      let savedBase64: string | null
      if (matchesArchiveRequest(savedRequest, currentRequest)) {
        savedBase64 = currentBase64
      } else {
        savedBase64 = this.cache.peekArchive(savedRequest)
        if (savedBase64 !== null) {
          resolved.push({ request: savedRequest, base64: savedBase64 })
        }
      }
      const missing: RecoveryArchiveRequest[] = []
      if (currentBase64 === null) missing.push(currentRequest)
      if (
        savedBase64 === null &&
        !matchesArchiveRequest(savedRequest, currentRequest)
      ) {
        missing.push(savedRequest)
      }

      for (const request of missing) {
        if (this.active !== run || run.epoch !== this.epochValue) return
        const dispatchStartedAt = this.nowMs()
        let metrics: ProjectArchiveEncodeMetrics | null = null
        let handle: UnsavedRecoveryEncodeHandle
        try {
          handle = this.encode(request.document, {
            onMetrics: (measured) => {
              metrics = measured
            },
            generation: request.generation,
            lifecycleGeneration: request.lifecycleGeneration,
          })
        } catch {
          const dispatchMs = this.nowMs() - dispatchStartedAt
          timing.dispatchMs += dispatchMs
          timing.totalMs = this.nowMs() - startedAt
          this.emitTiming(timing)
          this.finishRun(run, {
            status: 'failed',
            persisted: false,
            reason: 'encode-failed',
            encodes: timing.encodes,
            timing,
          })
          return
        }
        const fallbackDispatchMs = this.nowMs() - dispatchStartedAt
        this.activeHandle = handle
        const waitStartedAt = this.nowMs()
        let encoded: Uint8Array | string
        try {
          encoded = await handle.promise
        } catch {
          if (this.active !== run || run.epoch !== this.epochValue) return
          if (this.activeHandle === handle) this.activeHandle = null
          const failedMetrics = metrics as ProjectArchiveEncodeMetrics | null
          timing.dispatchMs +=
            failedMetrics !== null
              ? failedMetrics.dispatchCloneMs + failedMetrics.dispatchPostMs
              : fallbackDispatchMs
          timing.totalMs = this.nowMs() - startedAt
          this.emitTiming(timing)
          this.finishRun(run, {
            status: 'failed',
            persisted: false,
            reason: 'encode-failed',
            encodes: timing.encodes,
            timing,
          })
          return
        }
        if (this.activeHandle === handle) this.activeHandle = null
        if (this.active !== run || run.epoch !== this.epochValue) return
        const waitMs = this.nowMs() - waitStartedAt
        const measured = metrics as ProjectArchiveEncodeMetrics | null
        if (measured !== null) {
          timing.dispatchMs +=
            measured.dispatchCloneMs + measured.dispatchPostMs
          timing.encodeMs += measured.encodeMs
          timing.returnMs += measured.returnMs
          if (measured.archiveManifestMs !== undefined) {
            timing.manifestMs =
              (timing.manifestMs ?? 0) + measured.archiveManifestMs
          }
          if (measured.archivePngMs !== undefined) {
            timing.pngMs = (timing.pngMs ?? 0) + measured.archivePngMs
          }
          if (measured.archivePngEncodes !== undefined) {
            timing.pngEncodes =
              (timing.pngEncodes ?? 0) + measured.archivePngEncodes
          }
          if (measured.archiveZipMs !== undefined) {
            timing.zipMs = (timing.zipMs ?? 0) + measured.archiveZipMs
          }
          if (measured.archiveBase64Ms !== undefined) {
            timing.base64Ms =
              (timing.base64Ms ?? 0) + measured.archiveBase64Ms
          }
          if (measured.archiveReusedEntries !== undefined) {
            timing.reusedEntries =
              (timing.reusedEntries ?? 0) + measured.archiveReusedEntries
          }
          if (measured.archiveRetainedBytes !== undefined) {
            timing.retainedBytes = Math.max(
              timing.retainedBytes ?? 0,
              measured.archiveRetainedBytes,
            )
          }
          if (measured.archiveCacheBudgetBytes !== undefined) {
            timing.cacheBudgetBytes = measured.archiveCacheBudgetBytes
          }
          timing.transferBytes =
            (timing.transferBytes ?? 0) + measured.inputBufferBytes
          if (measured.archiveReseeded === true) timing.reseeded = true
          if (measured.archiveIncrementalFallback === true) {
            timing.incrementalFallback = true
          }
        } else {
          timing.dispatchMs += fallbackDispatchMs
          timing.encodeMs += Math.max(0, waitMs)
        }
        timing.encodes += 1
        this.asyncEncodeCountValue += 1
        const base64 =
          typeof encoded === 'string' ? encoded : bytesToBase64(encoded)
        resolved.push({ request, base64 })
        this.cache.rememberArchive(request, base64)
      }

      if (this.active !== run || run.epoch !== this.epochValue) return
      if (currentBase64 === null) currentBase64 = findResolved(currentRequest)
      if (savedBase64 === null) {
        savedBase64 = matchesArchiveRequest(savedRequest, currentRequest)
          ? currentBase64
          : findResolved(savedRequest)
      }
      if (currentBase64 === null || savedBase64 === null) {
        timing.totalMs = this.nowMs() - startedAt
        this.emitTiming(timing)
        this.finishRun(run, {
          status: 'failed',
          persisted: false,
          reason: 'encode-failed',
          encodes: timing.encodes,
          timing,
        })
        return
      }
      this.cache.retainArchives([
        { request: currentRequest, base64: currentBase64 },
        { request: savedRequest, base64: savedBase64 },
      ])
      // Selection/revision-only changes merge into latestInput while the
      // archives stay pinned to the same document identities.
      const writeInput = run.latestInput
      const attempt = this.attemptWrite(
        storage,
        writeInput,
        { currentBase64, savedBase64 },
        {
          savedAt:
            run.latestOptions.savedAt ?? this.timestamp(),
          maxPayloadChars: run.latestOptions.maxPayloadChars,
        },
      )
      timing.serializeMs += attempt.serializeMs
      timing.storageMs += attempt.storageMs
      timing.totalMs = this.nowMs() - startedAt
      this.lastTimingValue = timing
      this.emitTiming(timing)
      if (attempt.persisted) {
        this.persistedStateValue = stampOf(writeInput)
        this.notePersistSuccess()
      }
      const result: UnsavedRecoveryPersistResult = {
        status: attempt.persisted ? 'persisted' : 'failed',
        persisted: attempt.persisted,
        ...(attempt.reason !== undefined ? { reason: attempt.reason } : {}),
        encodes: timing.encodes,
        timing,
      }
      this.finishRun(run, result)
    } catch {
      if (this.active !== run || run.epoch !== this.epochValue) return
      timing.totalMs = this.nowMs() - startedAt
      this.emitTiming(timing)
      this.finishRun(run, {
        status: 'failed',
        persisted: false,
        reason: 'encode-failed',
        encodes: timing.encodes,
        timing,
      })
    }
  }

  private finishRun(
    run: ActiveRecoveryRun,
    result: UnsavedRecoveryPersistResult,
  ): void {
    if (this.active !== run) return
    if (result.status === 'failed') this.notePersistFailure()
    const currentHandle = this.activeHandle
    this.activeHandle = null
    if (currentHandle !== null) {
      try {
        currentHandle.cancel()
      } catch {
        // Already settled.
      }
    }
    this.active = null
    for (const waiter of run.waiters) waiter.resolve(result)
    this.notifyWrite(result)
    const next = this.pending
    this.pending = null
    if (next === null) return
    if (run.epoch !== this.epochValue) {
      const stale = staleRecoveryResult()
      for (const waiter of next.waiters) waiter.resolve(stale)
      return
    }
    this.startRun(
      next.input,
      next.options,
      next.storage,
      next.waiters,
      this.epochValue,
    )
  }

  private attemptWrite(
    storage: UnsavedRecoveryStorage,
    input: UnsavedRecoveryInput,
    archives: ResolvedRecoveryArchives,
    options: { savedAt: number; maxPayloadChars?: number },
  ): {
    persisted: boolean
    reason?: UnsavedRecoveryFailureReason
    serializeMs: number
    storageMs: number
  } {
    const serializeStartedAt = this.nowMs()
    let serialized: string | null
    try {
      serialized = serializeUnsavedRecoverySnapshot(input, archives, {
        savedAt: options.savedAt,
        maxPayloadChars: options.maxPayloadChars,
      })
    } catch {
      return {
        persisted: false,
        reason: 'write-failed',
        serializeMs: this.nowMs() - serializeStartedAt,
        storageMs: 0,
      }
    }
    const serializeMs = this.nowMs() - serializeStartedAt
    if (serialized === null) {
      return {
        persisted: false,
        reason: 'oversized',
        serializeMs,
        storageMs: 0,
      }
    }
    const storageStartedAt = this.nowMs()
    try {
      storage.setItem(UNSAVED_RECOVERY_STORAGE_KEY, serialized)
      const storageMs = this.nowMs() - storageStartedAt
      this.storageWriteCountValue += 1
      return { persisted: true, serializeMs, storageMs }
    } catch {
      const storageMs = this.nowMs() - storageStartedAt
      return {
        persisted: false,
        reason: 'storage-refused',
        serializeMs,
        storageMs,
      }
    }
  }

  private emitTiming(timing: UnsavedRecoveryWriteTiming): void {
    try {
      this.onTimingValue?.(timing)
    } catch {
      // Measurement hooks never change recovery outcome.
    }
  }

  private notifyTiming(timing: UnsavedRecoveryWriteTiming): void {
    this.emitTiming(timing)
  }

  private notifyWrite(result: UnsavedRecoveryPersistResult): void {
    try {
      this.onWriteValue?.(result)
    } catch {
      // Host UI callbacks never change recovery outcome.
    }
  }
}

/**
 * Load and validate a stored snapshot. Any defect (absent, corrupt,
 * tampered, expired, undecodable, name mismatch) yields null and removes
 * the entry, so a bad snapshot is never retried on the next load.
 */
export function loadUnsavedRecovery(
  storage: UnsavedRecoveryStorage | null,
  options: {
    now?: number
    maxAgeMs?: number
    cache?: UnsavedRecoveryArchiveCache
  } = {},
): LoadedUnsavedRecovery | null {
  if (storage === null) return null
  let raw: string | null
  try {
    raw = storage.getItem(UNSAVED_RECOVERY_STORAGE_KEY)
  } catch {
    return null
  }
  if (raw === null) return null
  const loaded = parseUnsavedRecoverySnapshot(raw, options)
  if (loaded === null) {
    clearUnsavedRecovery(storage, options.cache ?? null)
  }
  return loaded
}

export function parseUnsavedRecoverySnapshot(
  raw: string,
  options: { now?: number; maxAgeMs?: number } = {},
): LoadedUnsavedRecovery | null {
  const now = options.now ?? Date.now()
  const maxAgeMs = options.maxAgeMs ?? MAX_UNsavedRecoveryAgeMs
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }
  const record = value as Record<string, unknown>
  const selection = record.selection as
    | Record<string, unknown>
    | undefined
  if (
    record.version !== RECOVERY_SNAPSHOT_VERSION ||
    typeof record.savedAt !== 'number' ||
    !Number.isFinite(record.savedAt) ||
    typeof record.projectName !== 'string' ||
    record.projectName.length === 0 ||
    !isNonnegativeSafeInt(record.revision) ||
    !isNonnegativeSafeInt(record.generation) ||
    !isNonnegativeSafeInt(record.lifecycleGeneration) ||
    !isNonnegativeSafeInt(record.savedRevision) ||
    selection === undefined ||
    !isStringArray(selection.partIds) ||
    !isStringArray(selection.groupIds) ||
    !isStringArray(selection.faceIds) ||
    typeof record.documentB64 !== 'string' ||
    typeof record.savedDocumentB64 !== 'string' ||
    typeof record.checksum !== 'string'
  ) {
    return null
  }
  const age = now - record.savedAt
  if (age < -60_000 || age > maxAgeMs) return null
  const payload: Omit<RecoveryPayload, 'checksum'> = {
    version: record.version,
    savedAt: record.savedAt,
    projectName: record.projectName,
    revision: record.revision,
    generation: record.generation,
    lifecycleGeneration: record.lifecycleGeneration,
    savedRevision: record.savedRevision,
    selection: {
      partIds: selection.partIds,
      groupIds: selection.groupIds,
      faceIds: selection.faceIds,
    },
    documentB64: record.documentB64,
    savedDocumentB64: record.savedDocumentB64,
  }
  if (checksumOf(checksumParts(payload)) !== record.checksum) return null
  const documentBytes = base64ToBytes(record.documentB64)
  const savedBytes = base64ToBytes(record.savedDocumentB64)
  if (documentBytes === null || savedBytes === null) return null
  let document: ProjectDocument
  let savedDocument: ProjectDocument
  try {
    document = decodeProjectArchive(documentBytes)
    savedDocument = decodeProjectArchive(savedBytes)
  } catch {
    return null
  }
  if (document.name !== record.projectName) return null
  return {
    document,
    savedDocument,
    revision: record.revision,
    generation: record.generation,
    lifecycleGeneration: record.lifecycleGeneration,
    savedRevision: record.savedRevision,
    selection: payload.selection,
    savedAt: record.savedAt,
    projectName: record.projectName,
  }
}

/** Keep only ids that exist in the recovered document (ids survive bytes). */
export function sanitizeUnsavedRecoverySelection(
  selection: UnsavedRecoverySelection,
  document: ProjectDocument,
): UnsavedRecoverySelection {
  const partIds = new Set(document.parts.map((part) => part.id))
  const groupIds = new Set(document.groups.map((group) => group.id))
  const faceIds = new Set(
    document.parts.flatMap((part) => part.mesh.faces.map((face) => face.id)),
  )
  const keep = (ids: string[], valid: Set<string>): string[] => [
    ...new Set(ids.filter((id) => valid.has(id))),
  ]
  return {
    partIds: keep(selection.partIds, partIds),
    groupIds: keep(selection.groupIds, groupIds),
    faceIds: keep(selection.faceIds, faceIds),
  }
}

/**
 * Whether an unload must be blocked with the browser/WKWebView confirmation:
 * only while dirty AND no recovery snapshot is persisted. A persisted
 * snapshot recovers silently, so blocking would be pure friction.
 */
export function shouldBlockUnloadWhileDirty(
  isDirty: boolean,
  recoveryPersisted: boolean,
): boolean {
  return isDirty && !recoveryPersisted
}
