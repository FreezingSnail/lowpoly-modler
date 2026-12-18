/**
 * Persistent worker state for incremental recovery archive encodes (A16).
 *
 * Keeps canonical encoded texture/normal entries for the active project
 * generation, bounded by an explicit encoded-byte ceiling. Requests supply an
 * ordered texture reference list; only new/changed delta buffers are PNG
 * encoded, reused entries are copied into the archive, and unreferenced
 * tokens are evicted after assembly when the budget requires it.
 */
import { encode as encodePng } from 'fast-png'
import type { ProjectDocument, TextureRecord } from '../editor/document'
import {
  encodeProjectArchiveFromManifest,
  type ProjectArchiveErrorCode,
} from './projectArchive'
import {
  serializeProjectManifest,
  type ProjectManifest,
} from './projectManifest'
import {
  DEFAULT_ARCHIVE_ENTRY_CACHE_BUDGET_BYTES,
  type EncodeProjectArchiveIncrementalMessage,
  type EncodeProjectArchiveIncrementalRequest,
  type EncodeProjectArchiveIncrementalResponse,
  type IncrementalArchiveErrorPayload,
} from './projectArchiveIncrementalProtocol'

interface CachedArchiveEntry {
  path: string
  bytes: Uint8Array
  byteLength: number
  lastUsed: number
}

const PNG_SIGNATURE_PLACEHOLDER = Uint8Array.of(
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
)

const MAX_PLACEHOLDER_PIXEL_BYTES = 256 * 1024 * 1024

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function nowMs(): number {
  if (
    typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
  ) {
    return performance.now()
  }
  return Date.now()
}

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

function errorPayload(error: unknown): IncrementalArchiveErrorPayload {
  const code =
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: ProjectArchiveErrorCode }).code
      : undefined
  const issues =
    typeof error === 'object' &&
    error !== null &&
    Array.isArray((error as { issues?: unknown }).issues)
      ? ((error as { issues: Array<{ path: string; message: string }> }).issues)
      : undefined
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(code !== undefined ? { code } : {}),
      ...(issues !== undefined ? { issues } : {}),
    }
  }
  return {
    name: 'Error',
    message: String(error),
    ...(code !== undefined ? { code } : {}),
    ...(issues !== undefined ? { issues } : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validBudget(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback
}

/** One worker's persistent incremental cache + canonical request handler. */
export class IncrementalArchiveWorkerState {
  private readonly entries = new Map<string, CachedArchiveEntry>()
  private totalBytesValue = 0
  private generationValue: string | null = null
  private touchClock = 0
  private stateVersionValue = 0
  private zeroPool: Uint8Array = new Uint8Array(0)

  constructor(
    private readonly options: { cacheBudgetBytes?: number } = {},
  ) {}

  get retainedBytes(): number {
    return this.totalBytesValue
  }

  get retainedTokens(): string[] {
    return [...this.entries.keys()]
  }

  get generation(): string | null {
    return this.generationValue
  }

  get stateVersion(): number {
    return this.stateVersionValue
  }

  /** Drop all cached entries (tests / worker reset). */
  resetCache(): void {
    this.entries.clear()
    this.totalBytesValue = 0
    this.generationValue = null
    this.touchClock = 0
  }

  private placeholderPixels(length: number): Uint8Array {
    if (length <= 0) return new Uint8Array(0)
    if (length > this.zeroPool.length) {
      this.zeroPool = new Uint8Array(length)
    }
    return this.zeroPool.subarray(0, length)
  }

  private failure(
    requestId: number,
    startedAt: number,
    error: IncrementalArchiveErrorPayload,
    extra: {
      generation?: string
      manifestMs?: number
      cacheBudgetBytes?: number
      cacheMiss?: string[]
    } = {},
  ): EncodeProjectArchiveIncrementalMessage {
    const response: EncodeProjectArchiveIncrementalResponse = {
      type: 'encode-project-archive-incremental-result',
      requestId,
      ok: false,
      error,
      generation: extra.generation ?? this.generationValue ?? '',
      encodeMs: Math.max(0, nowMs() - startedAt),
      manifestMs: extra.manifestMs ?? 0,
      pngMs: 0,
      zipMs: 0,
      base64Ms: 0,
      pngEncodes: 0,
      reusedEntries: 0,
      retainedTokens: [...this.entries.keys()],
      retainedBytes: this.totalBytesValue,
      cacheBudgetBytes: extra.cacheBudgetBytes ?? this.effectiveBudget(),
      evictedTokens: [],
      stateVersion: this.stateVersionValue,
      ...(extra.cacheMiss !== undefined ? { cacheMiss: extra.cacheMiss } : {}),
    }
    return { response, transfer: [] }
  }

  private effectiveBudget(): number {
    return validBudget(
      this.options.cacheBudgetBytes,
      DEFAULT_ARCHIVE_ENTRY_CACHE_BUDGET_BYTES,
    )
  }

  handle(
    request: EncodeProjectArchiveIncrementalRequest,
  ): EncodeProjectArchiveIncrementalMessage {
    const startedAt = nowMs()
    if (!isRecord(request)) {
      return this.failure(0, startedAt, {
        name: 'Error',
        message: 'Malformed project archive incremental encode request',
      })
    }
    const rawRequest = request as unknown as Record<string, unknown>
    const requestId =
      typeof rawRequest.requestId === 'number' &&
      Number.isFinite(rawRequest.requestId)
        ? rawRequest.requestId
        : 0
    const malformed = (message: string) =>
      this.failure(requestId, startedAt, { name: 'Error', message })

    if (
      rawRequest.type !== 'encode-project-archive-incremental' ||
      typeof rawRequest.generation !== 'string' ||
      !isRecord(rawRequest.document) ||
      !Array.isArray(rawRequest.textures) ||
      !Array.isArray(rawRequest.removals) ||
      !rawRequest.removals.every((token) => typeof token === 'string')
    ) {
      return malformed('Malformed project archive incremental encode request')
    }
    const generation = rawRequest.generation
    const document = rawRequest.document as unknown as ProjectDocument
    const documentTextures = (document as { textures?: unknown }).textures
    if (
      !Array.isArray(documentTextures) ||
      documentTextures.length !== rawRequest.textures.length
    ) {
      return malformed(
        'Malformed project archive incremental encode request: texture references do not match the document',
      )
    }
    const refs = rawRequest.textures as unknown[]
    for (let index = 0; index < refs.length; index += 1) {
      const meta = documentTextures[index]
      const ref = refs[index]
      if (
        !isRecord(meta) ||
        !isRecord(ref) ||
        typeof ref.id !== 'string' ||
        meta.id !== ref.id ||
        !isRecord(ref.color) ||
        typeof ref.color.token !== 'string' ||
        ref.color.token.length === 0 ||
        (ref.color.bytes !== undefined &&
          !(ref.color.bytes instanceof Uint8Array))
      ) {
        return malformed(
          'Malformed project archive incremental encode request: invalid texture reference',
        )
      }
      const metaNormal = isRecord(meta.normalMap) ? meta.normalMap : undefined
      if (metaNormal === undefined && ref.normal !== undefined) {
        return malformed(
          'Malformed project archive incremental encode request: unexpected normal reference',
        )
      }
      if (metaNormal !== undefined) {
        if (
          !isRecord(ref.normal) ||
          typeof ref.normal.token !== 'string' ||
          ref.normal.token.length === 0 ||
          (ref.normal.kind !== 'png' && ref.normal.kind !== 'height') ||
          ref.normal.kind !== metaNormal.kind ||
          (ref.normal.bytes !== undefined &&
            !(ref.normal.bytes instanceof Uint8Array))
        ) {
          return malformed(
            'Malformed project archive incremental encode request: invalid normal reference',
          )
        }
      }
    }

    const budget = validBudget(rawRequest.cacheBudgetBytes, this.effectiveBudget())
    const reconstructedTextures: TextureRecord[] = []
    for (let index = 0; index < documentTextures.length; index += 1) {
      const meta = documentTextures[index] as unknown as TextureRecord
      const ref = refs[index] as unknown as {
        color: { bytes?: Uint8Array }
        normal?: { bytes?: Uint8Array }
      }
      let pixels: Uint8Array
      if (ref.color.bytes !== undefined) {
        pixels = ref.color.bytes
      } else {
        const width = (meta as { width?: unknown }).width
        const height = (meta as { height?: unknown }).height
        const length =
          typeof width === 'number' &&
          typeof height === 'number' &&
          Number.isSafeInteger(width) &&
          Number.isSafeInteger(height) &&
          width > 0 &&
          height > 0
            ? width * height * 4
            : 0
        if (length > MAX_PLACEHOLDER_PIXEL_BYTES) {
          return malformed(
            'Malformed project archive incremental encode request: texture dimensions exceed the placeholder limit',
          )
        }
        pixels = this.placeholderPixels(length)
      }
      let normalMap = meta.normalMap
      if (normalMap !== undefined) {
        normalMap = {
          ...normalMap,
          sourceBytes: ref.normal?.bytes ?? PNG_SIGNATURE_PLACEHOLDER,
        } as TextureRecord['normalMap']
      }
      reconstructedTextures.push({
        ...meta,
        pixels,
        ...(normalMap !== undefined ? { normalMap } : {}),
      } as TextureRecord)
    }
    const reconstructedDocument = {
      ...document,
      textures: reconstructedTextures,
    } as ProjectDocument

    let manifestMs = 0
    let manifest: ProjectManifest
    try {
      const manifestStartedAt = nowMs()
      manifest = serializeProjectManifest(reconstructedDocument)
      manifestMs = Math.max(0, nowMs() - manifestStartedAt)
    } catch (error) {
      return this.failure(requestId, startedAt, errorPayload(error), {
        generation,
        manifestMs,
        cacheBudgetBytes: budget,
      })
    }

    if (this.generationValue !== generation) {
      this.resetCache()
      this.generationValue = generation
    }

    const removals = rawRequest.removals as string[]
    const removalSet = new Set(removals)
    const referenceTokens = new Set<string>()
    const missingTokens: string[] = []
    const entriesPlan: Array<{
      index: number
      colorPath: string
      colorToken: string
      colorReusable: boolean
      normal:
        | {
            path: string
            token: string
            reusable: boolean
          }
        | undefined
    }> = []

    for (let index = 0; index < refs.length; index += 1) {
      const meta = reconstructedTextures[index]
      const manifestEntry = manifest.textures[index]
      const ref = refs[index] as unknown as {
        color: { token: string; bytes?: Uint8Array }
        normal?: { token: string; kind: string; bytes?: Uint8Array }
      }
      if (meta === undefined || manifestEntry === undefined) {
        return malformed(
          'Malformed project archive incremental encode request: manifest texture order diverged',
        )
      }
      const colorPath = manifestEntry.image
      const colorToken = ref.color.token
      referenceTokens.add(colorToken)
      const colorCached = this.entries.get(colorToken)
      const colorReusable =
        colorCached !== undefined &&
        !removalSet.has(colorToken) &&
        colorCached.path === colorPath
      if (!colorReusable && ref.color.bytes === undefined) {
        missingTokens.push(colorToken)
      }
      let normalPlan:
        | { path: string; token: string; reusable: boolean }
        | undefined
      if (manifestEntry.normalMap !== undefined) {
        if (ref.normal === undefined) {
          return malformed(
            'Malformed project archive incremental encode request: missing normal reference',
          )
        }
        const normalPath = manifestEntry.normalMap.image
        const normalToken = ref.normal.token
        referenceTokens.add(normalToken)
        const normalCached = this.entries.get(normalToken)
        const normalReusable =
          normalCached !== undefined &&
          !removalSet.has(normalToken) &&
          normalCached.path === normalPath
        if (!normalReusable && ref.normal.bytes === undefined) {
          missingTokens.push(normalToken)
        }
        normalPlan = {
          path: normalPath,
          token: normalToken,
          reusable: normalReusable,
        }
      }
      entriesPlan.push({
        index,
        colorPath,
        colorToken,
        colorReusable,
        normal: normalPlan,
      })
    }

    if (missingTokens.length > 0) {
      const failure = this.failure(
        requestId,
        startedAt,
        {
          name: 'ArchiveCacheMissError',
          message: `Incremental archive cache miss for ${missingTokens.length} token(s)`,
        },
        {
          generation,
          manifestMs,
          cacheBudgetBytes: budget,
          cacheMiss: missingTokens,
        },
      )
      return failure
    }

    for (const token of removals) {
      const existing = this.entries.get(token)
      if (existing !== undefined) {
        this.totalBytesValue -= existing.byteLength
        this.entries.delete(token)
      }
    }

    const preparedEntries = new Map<string, Uint8Array>()
    let pngEncodes = 0
    let pngMs = 0
    let reusedEntries = 0
    let zipMs = 0
    let base64Ms = 0
    try {
      for (const plan of entriesPlan) {
        const meta = reconstructedTextures[plan.index]!
        const ref = refs[plan.index] as unknown as {
          color: { token: string; bytes?: Uint8Array }
          normal?: { token: string; kind: 'png' | 'height'; bytes?: Uint8Array }
        }
        let colorEntry: Uint8Array
        if (plan.colorReusable) {
          const cached = this.entries.get(plan.colorToken)!
          cached.lastUsed = ++this.touchClock
          colorEntry = cached.bytes
          reusedEntries += 1
        } else {
          const pngStartedAt = nowMs()
          colorEntry = encodePng({
            width: meta.width,
            height: meta.height,
            data: ref.color.bytes!,
            channels: 4,
            depth: 8,
          })
          pngMs += Math.max(0, nowMs() - pngStartedAt)
          pngEncodes += 1
          this.storeEntry(plan.colorToken, plan.colorPath, colorEntry)
        }
        preparedEntries.set(plan.colorPath, colorEntry)

        if (plan.normal !== undefined) {
          let normalEntry: Uint8Array
          if (plan.normal.reusable) {
            const cached = this.entries.get(plan.normal.token)!
            cached.lastUsed = ++this.touchClock
            normalEntry = cached.bytes
            reusedEntries += 1
          } else {
            normalEntry = ref.normal!.bytes!
            this.storeEntry(plan.normal.token, plan.normal.path, normalEntry)
          }
          preparedEntries.set(plan.normal.path, normalEntry)
        }
      }

      const zipStartedAt = nowMs()
      const archive = encodeProjectArchiveFromManifest(
        reconstructedDocument,
        manifest,
        preparedEntries,
      )
      zipMs = Math.max(0, nowMs() - zipStartedAt)

      const evictedTokens: string[] = []
      while (this.totalBytesValue > budget && this.entries.size > 0) {
        let oldestToken: string | null = null
        let oldestUsed = Number.POSITIVE_INFINITY
        for (const [token, entry] of this.entries) {
          if (
            entry.lastUsed < oldestUsed ||
            (entry.lastUsed === oldestUsed &&
              (oldestToken === null || token < oldestToken))
          ) {
            oldestUsed = entry.lastUsed
            oldestToken = token
          }
        }
        if (oldestToken === null) break
        const entry = this.entries.get(oldestToken)!
        this.totalBytesValue -= entry.byteLength
        this.entries.delete(oldestToken)
        evictedTokens.push(oldestToken)
      }

      const output = rawRequest.output === 'base64' ? 'base64' : 'bytes'
      let responseBytes: Uint8Array | undefined
      let responseBase64: string | undefined
      const transfer: ArrayBuffer[] = []
      if (output === 'base64') {
        const base64StartedAt = nowMs()
        responseBase64 = archiveBytesToBase64(archive)
        base64Ms = Math.max(0, nowMs() - base64StartedAt)
      } else {
        responseBytes =
          archive.byteOffset === 0 &&
          archive.byteLength === archive.buffer.byteLength &&
          archive.buffer instanceof ArrayBuffer
            ? archive
            : archive.slice()
        if (responseBytes.buffer instanceof ArrayBuffer) {
          transfer.push(responseBytes.buffer)
        }
      }

      this.stateVersionValue += 1
      const response: EncodeProjectArchiveIncrementalResponse = {
        type: 'encode-project-archive-incremental-result',
        requestId,
        ok: true,
        ...(responseBytes !== undefined ? { bytes: responseBytes } : {}),
        ...(responseBase64 !== undefined ? { base64: responseBase64 } : {}),
        generation,
        encodeMs: Math.max(0, nowMs() - startedAt),
        manifestMs,
        pngMs,
        zipMs,
        base64Ms,
        pngEncodes,
        reusedEntries,
        retainedTokens: [...this.entries.keys()],
        retainedBytes: this.totalBytesValue,
        cacheBudgetBytes: budget,
        evictedTokens,
        stateVersion: this.stateVersionValue,
      }
      return { response, transfer }
    } catch (error) {
      return this.failure(requestId, startedAt, errorPayload(error), {
        generation,
        manifestMs,
        cacheBudgetBytes: budget,
      })
    }
  }

  private storeEntry(token: string, path: string, bytes: Uint8Array): void {
    const existing = this.entries.get(token)
    if (existing !== undefined) {
      this.totalBytesValue -= existing.byteLength
    }
    const entry: CachedArchiveEntry = {
      path,
      bytes,
      byteLength: bytes.byteLength,
      lastUsed: ++this.touchClock,
    }
    this.entries.set(token, entry)
    this.totalBytesValue += entry.byteLength
  }
}
