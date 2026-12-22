/** Portable, bounded collection packs. Payloads stay native .lowpoly archives. */
import type { CapturedPropFragment, PropFragmentMetadata } from '../editor/propFragment'
import { decodeProjectArchive } from './projectArchive'
import { getProp, listProps, publishPropPack, type PropLibraryOptions, type StoredPropMetadata } from './propLibrary'

export const PROP_PACK_FORMAT = 'lowpoly-prop-pack'
export const PROP_PACK_VERSION = 1
export const PROP_PACK_MAX_ENTRIES = 100
export const PROP_PACK_MAX_ENTRY_BYTES = 64 * 1024 * 1024
export const PROP_PACK_MAX_TOTAL_BYTES = 256 * 1024 * 1024
export const PROP_PACK_MAX_ENCODED_BYTES = 360 * 1024 * 1024
export interface PropPackCollection { id: string; name: string }
export interface PropPack { format: typeof PROP_PACK_FORMAT; version: typeof PROP_PACK_VERSION; collection: PropPackCollection; entries: Array<{ metadata: PropFragmentMetadata; payloadBase64: string }> }
export class PropPackError extends Error { constructor(message: string, readonly code: string) { super(message); this.name = 'PropPackError' } }
function safeCollection(value: string): boolean { return /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(value) }
function toMetadata(row: StoredPropMetadata): PropFragmentMetadata {
  return { id: row.id, name: row.name, tags: [...row.tags], partCount: row.partCount, groupCount: row.groupCount, createdAt: row.createdAt, revision: row.revision }
}
function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  const stride = 0x8000
  for (let offset = 0; offset < bytes.length; offset += stride) binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + stride, bytes.length)))
  return btoa(binary)
}
function decodeBase64(value: string): Uint8Array {
  if (value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw new PropPackError('Pack payload encoding is invalid.', 'invalid-payload')
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/** Create a portable pack from all live props assigned to a collection. */
export async function exportPropCollectionPack(collection: PropPackCollection, options: PropLibraryOptions = {}): Promise<Uint8Array> {
  if (!safeCollection(collection.id) || !collection.name.trim()) throw new PropPackError('Collection needs a safe ID and a name.', 'invalid-collection')
  const rows = (await listProps(options)).filter((row) => row.collectionIds.includes(collection.id))
  if (!rows.length) throw new PropPackError('This collection has no props to export.', 'empty')
  if (rows.length > PROP_PACK_MAX_ENTRIES) throw new PropPackError(`A pack can contain at most ${PROP_PACK_MAX_ENTRIES} props.`, 'too-many')
  let total = 0
  const entries = []
  for (const row of rows) {
    const prop = await getProp(row.id, options)
    if (!prop) throw new PropPackError(`Prop ${row.id} is missing its archive payload.`, 'missing-payload')
    if (prop.bytes.byteLength > PROP_PACK_MAX_ENTRY_BYTES) throw new PropPackError(`Prop ${row.name} exceeds the per-entry size limit.`, 'entry-too-large')
    total += prop.bytes.byteLength
    if (total > PROP_PACK_MAX_TOTAL_BYTES) throw new PropPackError('This collection exceeds the expanded pack size limit.', 'pack-too-large')
    entries.push({ metadata: toMetadata(row), payloadBase64: encodeBase64(prop.bytes) })
  }
  const pack: PropPack = { format: PROP_PACK_FORMAT, version: PROP_PACK_VERSION, collection: { ...collection, name: collection.name.trim() }, entries }
  return new TextEncoder().encode(JSON.stringify(pack))
}

/** Parse and validate every member before any library write is attempted. */
export function parsePropPack(bytes: Uint8Array): { collection: PropPackCollection; captures: CapturedPropFragment[] } {
  if (bytes.byteLength > PROP_PACK_MAX_ENCODED_BYTES) throw new PropPackError('Pack file exceeds the encoded size limit.', 'pack-too-large')
  let value: unknown
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch { throw new PropPackError('Pack is not valid UTF-8 JSON.', 'invalid-json') }
  if (!value || typeof value !== 'object') throw new PropPackError('Pack manifest is missing.', 'invalid-manifest')
  const pack = value as Partial<PropPack>
  if (pack.format !== PROP_PACK_FORMAT || pack.version !== PROP_PACK_VERSION) throw new PropPackError('This prop pack version is unsupported.', 'unsupported-version')
  if (!pack.collection || !safeCollection(pack.collection.id) || typeof pack.collection.name !== 'string' || !pack.collection.name.trim() || pack.collection.name.length > 120) throw new PropPackError('Pack collection metadata is invalid.', 'invalid-collection')
  if (!Array.isArray(pack.entries) || !pack.entries.length || pack.entries.length > PROP_PACK_MAX_ENTRIES) throw new PropPackError('Pack entry count is invalid.', 'invalid-count')
  const ids = new Set<string>(); let total = 0
  const captures = pack.entries.map((entry) => {
    if (!entry || typeof entry !== 'object' || !entry.metadata || typeof entry.payloadBase64 !== 'string') throw new PropPackError('Pack entry is malformed.', 'invalid-entry')
    const metadata = entry.metadata
    if (!safeCollection(metadata.id) || !metadata.name?.trim() || metadata.name.length > 120 || ids.has(metadata.id) || !Array.isArray(metadata.tags) || metadata.tags.length > 64 || metadata.tags.some((tag) => typeof tag !== 'string' || tag.length > 80) || !Number.isSafeInteger(metadata.partCount) || metadata.partCount < 1 || !Number.isSafeInteger(metadata.groupCount) || metadata.groupCount < 0 || !Number.isFinite(metadata.createdAt)) throw new PropPackError('Pack contains invalid or duplicate prop metadata.', 'invalid-entry')
    ids.add(metadata.id)
    if (entry.payloadBase64.length > Math.ceil(PROP_PACK_MAX_ENTRY_BYTES * 4 / 3) + 4) throw new PropPackError(`Payload for ${metadata.name} is too large.`, 'invalid-payload')
    const payload = decodeBase64(entry.payloadBase64)
    if (payload.byteLength > PROP_PACK_MAX_ENTRY_BYTES) throw new PropPackError(`Payload for ${metadata.name} is too large.`, 'invalid-payload')
    total += payload.byteLength
    if (total > PROP_PACK_MAX_TOTAL_BYTES) throw new PropPackError('Expanded pack exceeds the total size limit.', 'pack-too-large')
    let document
    try { document = decodeProjectArchive(payload) } catch { throw new PropPackError(`Payload for ${metadata.name} is not a valid native archive.`, 'invalid-payload') }
    return { metadata: { ...metadata, tags: [...metadata.tags] }, document, bytes: payload, warnings: [] }
  })
  return { collection: { id: pack.collection.id, name: pack.collection.name.trim() }, captures }
}

/** Atomically import all entries; duplicate IDs abort the complete transaction. */
export async function importPropCollectionPack(bytes: Uint8Array, options: PropLibraryOptions = {}): Promise<{ collection: PropPackCollection; entries: StoredPropMetadata[] }> {
  const parsed = parsePropPack(bytes)
  const entries = await publishPropPack(parsed.captures, options, [parsed.collection.id])
  return { collection: parsed.collection, entries }
}
