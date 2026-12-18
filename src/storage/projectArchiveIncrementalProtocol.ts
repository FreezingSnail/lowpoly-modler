/**
 * Incremental archive encode protocol (A16).
 *
 * Background recovery repeatedly encodes near-identical project documents.
 * A5/A6 phase measurements show texture input cloning and PNG encoding (ZIP
 * compression is much smaller) dominate repeated saves, so the persistent
 * recovery encoder keeps canonical encoded archive entries in its worker
 * keyed by generation-scoped identity tokens. Requests carry an ordered list
 * of texture references, only the new/changed delta buffers, and a removal
 * list for tokens that disappeared from the document.
 *
 * The cache is an optimization only: a missing/evicted/restarted entry yields
 * a cache-miss response and the client reseeds with a full canonical encode.
 * The canonical serializer and v1 recovery snapshot stay unchanged.
 */
import type { ProjectDocument } from '../editor/document'

/** Default worker-side ceiling for retained canonical encoded entries. */
export const DEFAULT_ARCHIVE_ENTRY_CACHE_BUDGET_BYTES = 8 * 1024 * 1024

export interface IncrementalTextureColorInput {
  /** Generation-scoped token for this texture's RGBA PNG entry. */
  token: string
  /** Present only for a new/changed color input (owned transfer buffer). */
  bytes?: Uint8Array
}

export interface IncrementalTextureNormalInput {
  /** Generation-scoped token for this texture's normal/height source entry. */
  token: string
  kind: 'png' | 'height'
  /** Present only for a new/changed normal/height input. */
  bytes?: Uint8Array
}

export interface IncrementalTextureReference {
  /** Manifest texture id; aligned with document.textures by position. */
  id: string
  color: IncrementalTextureColorInput
  normal?: IncrementalTextureNormalInput
}

export interface EncodeProjectArchiveIncrementalRequest {
  type: 'encode-project-archive-incremental'
  requestId: number
  /** Generation key; worker drops all entries when it changes. */
  generation: string
  /**
   * Project document metadata with texture pixel/normal buffers stripped to
   * empty arrays so unchanged buffers are never structured-cloned.
   */
  document: ProjectDocument
  /** Ordered references aligned one-to-one with document.textures. */
  textures: IncrementalTextureReference[]
  /** Tokens to remove from the worker cache before resolving this request. */
  removals: string[]
  /** Worker cache budget in encoded-entry bytes (defaults to 8 MiB). */
  cacheBudgetBytes?: number
  output?: 'bytes' | 'base64'
}

export interface IncrementalArchiveErrorPayload {
  name: string
  message: string
  code?: string
  issues?: Array<{ path: string; message: string }>
}

export interface IncrementalEncodeResultFields {
  generation: string
  /** Wall-clock worker handling time for the whole request. */
  encodeMs: number
  /** Canonical manifest validation/serialization time. */
  manifestMs: number
  /** PNG encode time for new/changed color delta entries only. */
  pngMs: number
  /** Manifest JSON + ZIP assembly time (no PNG work for prepared entries). */
  zipMs: number
  /** Base64 text conversion time when requested. */
  base64Ms: number
  /** Count of canonical color PNG encodes performed on this request. */
  pngEncodes: number
  /** Count of texture/normal entries reused from the worker cache. */
  reusedEntries: number
  /** Tokens still retained after budget enforcement. */
  retainedTokens: string[]
  /** Retained encoded-entry bytes after budget enforcement. */
  retainedBytes: number
  /** Effective cache budget in encoded-entry bytes. */
  cacheBudgetBytes: number
  /** Tokens dropped to satisfy the cache budget. */
  evictedTokens: string[]
  /** Monotonic worker cache state version (guards stale/out-of-order replies). */
  stateVersion: number
}

export type EncodeProjectArchiveIncrementalResponse =
  | ({
      type: 'encode-project-archive-incremental-result'
      requestId: number
      ok: true
      bytes?: Uint8Array
      base64?: string
    } & IncrementalEncodeResultFields)
  | ({
      type: 'encode-project-archive-incremental-result'
      requestId: number
      ok: false
      error: IncrementalArchiveErrorPayload
      /** Missing locked tokens; client performs one full reseed. */
      cacheMiss?: string[]
    } & Partial<IncrementalEncodeResultFields>)

export interface EncodeProjectArchiveIncrementalMessage {
  response: EncodeProjectArchiveIncrementalResponse
  transfer: ArrayBuffer[]
}
