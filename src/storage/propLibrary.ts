/** Origin-local IndexedDB repository for user-authored static props. */
import type { PropFragmentMetadata, CapturedPropFragment } from '../editor/propFragment'
import { decodeProjectArchive } from './projectArchive'
import type { ProjectDocument } from '../editor/document'

const DB_NAME = 'lowpoly-modler-props'
const DB_VERSION = 2
const META = 'metadata'
const PAYLOAD = 'payloads'
const THUMBNAIL = 'thumbnails'
export interface StoredPropMetadata extends PropFragmentMetadata {
  favorite: boolean
  collectionIds: string[]
  trashedAt?: number
}
export interface StoredProp extends StoredPropMetadata { bytes: Uint8Array }
export interface PropLibraryOptions { indexedDB?: IDBFactory; now?: () => number }
export class PropLibraryError extends Error { constructor(message: string, readonly code: string, options?: ErrorOptions) { super(message, options); this.name = 'PropLibraryError' } }

// Explicit process-lifetime fallback. It is never presented as durable storage.
const SESSION_PROPS = new Map<string, StoredProp>()
export function listSessionProps(includeTrash = false): StoredPropMetadata[] { return [...SESSION_PROPS.values()].filter((row) => includeTrash || row.trashedAt === undefined).map(({ bytes: _bytes, ...row }) => structuredClone(row)).sort((a, b) => b.createdAt - a.createdAt) }
export function saveSessionProp(capture: CapturedPropFragment, expectedRevision: number | null = null): StoredPropMetadata {
  const current = SESSION_PROPS.get(capture.metadata.id)
  if ((current?.revision ?? null) !== expectedRevision) conflict()
  const next: StoredProp = { ...capture.metadata, revision: (expectedRevision ?? 0) + 1, favorite: current?.favorite ?? false, collectionIds: current?.collectionIds ?? [], createdAt: current?.createdAt ?? capture.metadata.createdAt, bytes: new Uint8Array(capture.bytes) }
  SESSION_PROPS.set(next.id, next); const { bytes: _bytes, ...metadata } = next; return structuredClone(metadata)
}
export function loadSessionProp(id: string): ProjectDocument {
  const row = SESSION_PROPS.get(id)
  if (!row || row.trashedAt !== undefined) throw new PropLibraryError('This session-only prop is missing or is in Trash.', 'not-found')
  return decodeProjectArchive(new Uint8Array(row.bytes))
}
export function updateSessionProp(id: string, expectedRevision: number, patch: Partial<Pick<StoredPropMetadata, 'favorite' | 'collectionIds' | 'name' | 'tags' | 'trashedAt'>>): StoredPropMetadata {
  const current = SESSION_PROPS.get(id); if (!current || current.revision !== expectedRevision) conflict()
  const next = { ...current, ...patch, revision: current.revision + 1 }; SESSION_PROPS.set(id, next); const { bytes: _bytes, ...metadata } = next; return structuredClone(metadata)
}
export function replaceSessionProp(id: string, expectedRevision: number, capture: CapturedPropFragment): StoredPropMetadata {
  const current = SESSION_PROPS.get(id); if (!current || current.revision !== expectedRevision) conflict()
  const next: StoredProp = { ...capture.metadata, id, revision: current.revision + 1, favorite: current.favorite, collectionIds: current.collectionIds, createdAt: current.createdAt, bytes: new Uint8Array(capture.bytes) }
  SESSION_PROPS.set(id, next); const { bytes: _bytes, ...metadata } = next; return structuredClone(metadata)
}
export function purgeSessionProp(id: string, expectedRevision: number): void { const row = SESSION_PROPS.get(id); if (!row || row.revision !== expectedRevision) conflict(); if (row.trashedAt === undefined) throw new PropLibraryError('Move the prop to Trash before permanently removing it.', 'not-trashed'); SESSION_PROPS.delete(id) }
export function exportSessionProp(id: string): Uint8Array { const row = SESSION_PROPS.get(id); if (!row) throw new PropLibraryError('Prop not found.', 'not-found'); return new TextEncoder().encode(JSON.stringify({ format: 'lowpoly-prop-backup', version: 1, metadata: row, bytes: Array.from(row.bytes) })) }

function database(options: PropLibraryOptions = {}): Promise<IDBDatabase> {
  const factory = options.indexedDB ?? globalThis.indexedDB
  if (!factory) return Promise.reject(new PropLibraryError('IndexedDB is unavailable in this browser profile.', 'unavailable'))
  return new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'id' })
      if (!db.objectStoreNames.contains(PAYLOAD)) db.createObjectStore(PAYLOAD, { keyPath: 'id' })
      if (!db.objectStoreNames.contains(THUMBNAIL)) db.createObjectStore(THUMBNAIL, { keyPath: 'id' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(new PropLibraryError(request.error?.message ?? 'Could not open the personal prop library.', 'open-failed', { cause: request.error ?? undefined }))
    request.onblocked = () => reject(new PropLibraryError('Close other Modler tabs to finish the library upgrade.', 'blocked'))
  })
}
function run<T>(db: IDBDatabase, stores: string[], mode: IDBTransactionMode, body: (tx: IDBTransaction) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    let result: T
    const tx = db.transaction(stores, mode)
    const request = body(tx)
    request.onsuccess = () => { result = request.result }
    request.onerror = () => reject(request.error)
    tx.oncomplete = () => resolve(result)
    tx.onerror = tx.onabort = () => reject(new PropLibraryError(tx.error?.message ?? 'Library write failed. Existing props were kept.', 'transaction-failed', { cause: tx.error ?? undefined }))
  })
}
function conflict(): never { throw new PropLibraryError('This prop changed in another tab. Reload it before saving again.', 'revision-conflict') }

export async function listProps(options: PropLibraryOptions = {}, includeTrash = false): Promise<StoredPropMetadata[]> {
  const db = await database(options)
  try { const rows = await run(db, [META], 'readonly', (tx) => tx.objectStore(META).getAll() as IDBRequest<StoredPropMetadata[]>); return rows.filter((row) => includeTrash || row.trashedAt === undefined).sort((a, b) => b.createdAt - a.createdAt) }
  finally { db.close() }
}
export async function getProp(id: string, options: PropLibraryOptions = {}): Promise<StoredProp | undefined> {
  const db = await database(options)
  try { return await new Promise((resolve, reject) => { const tx = db.transaction([META, PAYLOAD], 'readonly'); const mr = tx.objectStore(META).get(id); const pr = tx.objectStore(PAYLOAD).get(id); tx.oncomplete = () => resolve(mr.result && pr.result ? { ...mr.result, bytes: new Uint8Array(pr.result.bytes) } : undefined); tx.onerror = () => reject(tx.error) }) }
  finally { db.close() }
}
export async function loadPropDocument(id: string, options: PropLibraryOptions = {}): Promise<ProjectDocument> {
  const prop = await getProp(id, options)
  if (!prop || prop.trashedAt !== undefined) throw new PropLibraryError('This prop is missing or is in Trash.', 'not-found')
  try { return decodeProjectArchive(prop.bytes) } catch (error) { throw new PropLibraryError('This prop payload is damaged. Other library entries are still available.', 'corrupt', { cause: error }) }
}
/** Generate deterministic thumbnail markup from an isolated decoded prop payload. */
export function createPropThumbnail(document: ProjectDocument): string {
  const points = document.parts.flatMap((part) => part.mesh.vertices.map((vertex) => ({ x: vertex.position.x, y: vertex.position.y })))
  if (!points.length) return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 96"><rect width="128" height="96" fill="#d8d0b9"/><text x="64" y="52" text-anchor="middle">Prop</text></svg>'
  const minX = Math.min(...points.map((point) => point.x)), maxX = Math.max(...points.map((point) => point.x))
  const minY = Math.min(...points.map((point) => point.y)), maxY = Math.max(...points.map((point) => point.y))
  const width = Math.max(maxX - minX, 1e-6), height = Math.max(maxY - minY, 1e-6)
  const projected = points.map((point) => `${(18 + (point.x - minX) / width * 92).toFixed(1)},${(78 - (point.y - minY) / height * 60).toFixed(1)}`).join(' ')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 96"><rect width="128" height="96" fill="#d8d0b9"/><polygon points="${projected}" fill="#34445c" stroke="#151e2b" stroke-width="2"/></svg>`
}
/** Lazy cache keyed by prop revision; stale generation is discarded. */
export async function getPropThumbnail(id: string, options: PropLibraryOptions = {}): Promise<string> {
  const db = await database(options)
  try {
    const [prop, cached] = await Promise.all([
      getProp(id, options),
      new Promise<{ revision: number; svg: string } | undefined>((resolve, reject) => { const tx = db.transaction([THUMBNAIL], 'readonly'); const request = tx.objectStore(THUMBNAIL).get(id); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error) }),
    ])
    if (!prop) throw new PropLibraryError('Prop not found.', 'not-found')
    if (cached?.revision === prop.revision) return cached.svg
    const svg = createPropThumbnail(decodeProjectArchive(prop.bytes))
    await new Promise<void>((resolve, reject) => { const tx = db.transaction([THUMBNAIL, META], 'readwrite'); const request = tx.objectStore(META).get(id); request.onsuccess = () => { if (request.result?.revision === prop.revision) tx.objectStore(THUMBNAIL).put({ id, revision: prop.revision, svg }) }; tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error) })
    return svg
  } finally { db.close() }
}
export async function saveProp(capture: CapturedPropFragment, expectedRevision: number | null = null, options: PropLibraryOptions = {}): Promise<StoredPropMetadata> {
  const db = await database(options)
  const metadata: StoredPropMetadata = { ...capture.metadata, revision: (expectedRevision ?? 0) + 1, favorite: false, collectionIds: [] }
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction([META, PAYLOAD], 'readwrite'); const store = tx.objectStore(META); const read = store.get(metadata.id)
      read.onsuccess = () => {
        const current = read.result as StoredPropMetadata | undefined
        if ((current?.revision ?? null) !== expectedRevision) { tx.abort(); reject(new PropLibraryError('This prop changed in another tab. Reload it before saving again.', 'revision-conflict')); return }
        const next = current ? { ...metadata, favorite: current.favorite, collectionIds: current.collectionIds, createdAt: current.createdAt } : metadata
        store.put(next); tx.objectStore(PAYLOAD).put({ id: metadata.id, bytes: new Uint8Array(capture.bytes) });
        tx.oncomplete = () => resolve(next)
      }
      read.onerror = () => { tx.abort(); reject(read.error) }
      tx.onabort = () => { if (tx.error) reject(new PropLibraryError(tx.error.message, 'transaction-failed', { cause: tx.error })) }
      tx.onerror = () => reject(new PropLibraryError(tx.error?.message ?? 'Library write failed.', 'transaction-failed'))
    })
  } catch (error) { if (error instanceof PropLibraryError) throw error; throw new PropLibraryError('Could not save the prop. Check available storage and try again.', 'write-failed', { cause: error }) }
  finally { db.close() }
}
/** Publish an imported pack as one all-or-nothing metadata+payload transaction. */
export async function publishPropPack(captures: readonly CapturedPropFragment[], options: PropLibraryOptions = {}, collectionIds: readonly string[] = []): Promise<StoredPropMetadata[]> {
  if (!captures.length) return []
  const ids = captures.map((capture) => capture.metadata.id)
  if (new Set(ids).size !== ids.length) throw new PropLibraryError('The pack contains duplicate prop IDs.', 'duplicate-id')
  for (const capture of captures) decodeProjectArchive(capture.bytes)
  const db = await database(options)
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction([META, PAYLOAD], 'readwrite')
      const metadata = tx.objectStore(META), payloads = tx.objectStore(PAYLOAD)
      const existing = metadata.getAllKeys()
      existing.onsuccess = () => {
        const existingIds = new Set(existing.result.map(String))
        const collision = ids.find((id) => existingIds.has(id))
        if (collision) { tx.abort(); reject(new PropLibraryError(`A prop named ${collision} already exists. Import was canceled without changing the library.`, 'duplicate-id')); return }
        for (const capture of captures) {
          metadata.put({ ...capture.metadata, revision: 1, favorite: false, collectionIds: [...new Set(collectionIds)] } satisfies StoredPropMetadata)
          payloads.put({ id: capture.metadata.id, bytes: new Uint8Array(capture.bytes) })
        }
      tx.oncomplete = () => resolve(captures.map((capture) => ({ ...capture.metadata, revision: 1, favorite: false, collectionIds: [...new Set(collectionIds)] })))
      }
      existing.onerror = () => { tx.abort(); reject(existing.error) }
      tx.onerror = () => { if (tx.error) reject(new PropLibraryError('The collection import failed. No entries were published.', 'transaction-failed', { cause: tx.error })) }
    })
  } finally { db.close() }
}
/** Explicit compare-and-swap replacement. Stable ID and prior preferences survive. */
export async function replaceProp(id: string, expectedRevision: number, capture: CapturedPropFragment, options: PropLibraryOptions = {}): Promise<StoredPropMetadata> {
  const existing = await getProp(id, options)
  if (!existing || existing.revision !== expectedRevision) conflict()
  return saveProp({ ...capture, metadata: { ...capture.metadata, id, revision: expectedRevision } }, expectedRevision, options)
}
async function update(id: string, expectedRevision: number, mutate: (row: StoredPropMetadata) => StoredPropMetadata, options: PropLibraryOptions): Promise<StoredPropMetadata> {
  const db = await database(options)
  try { return await new Promise((resolve, reject) => { const tx = db.transaction([META], 'readwrite'); const store = tx.objectStore(META); const request = store.get(id); request.onsuccess = () => { const row = request.result as StoredPropMetadata | undefined; if (!row || row.revision !== expectedRevision) { tx.abort(); reject(new PropLibraryError('This prop changed in another tab. Reload it before saving again.', 'revision-conflict')); return } const next = { ...mutate(row), revision: row.revision + 1 }; store.put(next); tx.oncomplete = () => resolve(next) }; request.onerror = () => reject(request.error); tx.onerror = () => reject(new PropLibraryError('The library update failed.', 'transaction-failed', { cause: tx.error ?? undefined })) }) }
  finally { db.close() }
}
export const setFavorite = (id: string, expectedRevision: number, favorite: boolean, options: PropLibraryOptions = {}) => update(id, expectedRevision, (row) => ({ ...row, favorite }), options)
export const setCollections = (id: string, expectedRevision: number, collectionIds: readonly string[], options: PropLibraryOptions = {}) => update(id, expectedRevision, (row) => ({ ...row, collectionIds: [...new Set(collectionIds)] }), options)
export const renameProp = (id: string, expectedRevision: number, name: string, tags: readonly string[], options: PropLibraryOptions = {}) => update(id, expectedRevision, (row) => ({ ...row, name: name.trim(), tags: [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))] }), options)
export const moveToTrash = (id: string, expectedRevision: number, options: PropLibraryOptions = {}) => update(id, expectedRevision, (row) => ({ ...row, trashedAt: (options.now ?? Date.now)() }), options)
export const restoreFromTrash = (id: string, expectedRevision: number, options: PropLibraryOptions = {}) => update(id, expectedRevision, (row) => { const { trashedAt: _removed, ...rest } = row; return rest }, options)
export async function purgeProp(id: string, expectedRevision: number, options: PropLibraryOptions = {}): Promise<void> {
  const row = await getProp(id, options); if (!row || row.revision !== expectedRevision) conflict()
  if (row.trashedAt === undefined) throw new PropLibraryError('Move the prop to Trash before permanently removing it.', 'not-trashed')
  const db = await database(options); try { await new Promise<void>((resolve, reject) => { const tx = db.transaction([META, PAYLOAD], 'readwrite'); tx.objectStore(META).delete(id); tx.objectStore(PAYLOAD).delete(id); tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error) }) } finally { db.close() }
}
export async function exportPropBackup(id: string, options: PropLibraryOptions = {}): Promise<Uint8Array> { const row = await getProp(id, options); if (!row) throw new PropLibraryError('Prop not found.', 'not-found'); const data = new TextEncoder().encode(JSON.stringify({ format: 'lowpoly-prop-backup', version: 1, metadata: row, bytes: Array.from(row.bytes) })); return data }
/** Native archive backup for direct `.lowpoly` download. */
export async function exportNativeProp(id: string, options: PropLibraryOptions = {}): Promise<Uint8Array> { const row = await getProp(id, options); if (!row) throw new PropLibraryError('Prop not found.', 'not-found'); return new Uint8Array(row.bytes) }
export function captureNativeProp(bytes: Uint8Array, name: string, tags: readonly string[] = [], now = Date.now()): CapturedPropFragment {
  if (bytes.byteLength > 128_000_000) throw new PropLibraryError('Native prop archives are limited to 128 MB.', 'oversized')
  let document: ProjectDocument
  try { document = decodeProjectArchive(new Uint8Array(bytes)) } catch (error) { throw new PropLibraryError('The selected native prop archive is invalid.', 'invalid-backup', { cause: error }) }
  const id = globalThis.crypto?.randomUUID?.() ?? `prop-${now}-${Math.random().toString(36).slice(2)}`
  return { metadata: { id, name: name.trim() || 'Imported Prop', tags: [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))], partCount: document.parts.length, groupCount: document.groups.length, createdAt: now, revision: 1 }, document, bytes: new Uint8Array(bytes), warnings: [] }
}
export async function importPropBackup(bytes: Uint8Array, options: PropLibraryOptions = {}): Promise<StoredPropMetadata> {
  let value: any; try { value = JSON.parse(new TextDecoder().decode(bytes)) } catch { throw new PropLibraryError('This backup is not valid JSON.', 'invalid-backup') }
  if (value?.format !== 'lowpoly-prop-backup' || value.version !== 1 || !value.metadata?.id || typeof value.metadata.name !== 'string' || !Array.isArray(value.bytes) || value.bytes.length > 128_000_000 || value.bytes.some((byte: unknown) => !Number.isInteger(byte) || Number(byte) < 0 || Number(byte) > 255)) throw new PropLibraryError('This backup uses an unsupported or invalid format.', 'invalid-backup')
  let document: ProjectDocument; try { document = decodeProjectArchive(Uint8Array.from(value.bytes)) } catch (error) { throw new PropLibraryError('The backup payload is invalid.', 'invalid-backup', { cause: error }) }
  const metadata = value.metadata as StoredPropMetadata
  const capture: CapturedPropFragment = { metadata: { ...metadata, partCount: document.parts.length, groupCount: document.groups.length }, document, bytes: Uint8Array.from(value.bytes), warnings: [] }
  return saveProp(capture, null, options)
}

/** Cheap capability probe used to label device-local storage before a save. */
export async function checkPropLibrary(options: PropLibraryOptions = {}): Promise<{ available: boolean; message: string }> {
  try {
    const db = await database(options)
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([META], 'readwrite'); const store = tx.objectStore(META)
      const id = `__health__${globalThis.crypto?.randomUUID?.() ?? Date.now()}`
      store.put({ id, _healthProbe: true }); store.delete(id)
      tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(tx.error)
    })
    db.close(); return { available: true, message: 'Saved on this device and browser profile.' }
  }
  catch (error) { return { available: false, message: error instanceof Error ? error.message : 'Personal storage is unavailable.' } }
}
