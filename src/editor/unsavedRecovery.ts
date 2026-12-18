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

interface RecoveryArchiveRequest {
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
): UnsavedRecoveryCapture {
  if (session.isEditing) return { status: 'editing' }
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
export function createUnsavedRecoverySnapshot(
  input: UnsavedRecoveryInput,
  options: {
    savedAt?: number
    maxPayloadChars?: number
    cache?: UnsavedRecoveryArchiveCache
  } = {},
): string | null {
  const maxPayloadChars =
    options.maxPayloadChars ?? MAX_UNsavedRecoveryPayloadChars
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
  const documentB64 = archives.currentBase64
  const savedDocumentB64 = archives.savedBase64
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
    documentB64,
    savedDocumentB64,
  }
  const payload: RecoveryPayload = {
    ...draft,
    checksum: checksumOf(checksumParts(draft)),
  }
  const serialized = JSON.stringify(payload)
  return serialized.length <= maxPayloadChars ? serialized : null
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
