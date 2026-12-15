/**
 * Local glTF/GLB intake and GLTFLoader adapter.
 *
 * This module is intentionally independent of React, the editor session, and
 * the viewport. A browser file picker or drop target hands it the selected
 * `File` objects; it validates the complete local selection before any loader
 * runs, then hands a decoded Three.js scene back to the caller. Nothing here
 * mutates an editor document, so a failed import cannot leave a partial model
 * in the project or its undo history.
 *
 * The intake accepts exactly one `.glb` or `.gltf` plus sibling `.bin`, `.png`,
 * `.jpg`, or `.jpeg` files. External URIs are resolved only against the
 * selected files: remote URLs, absolute paths, parent-directory traversal, and
 * duplicate/ambiguous file names are rejected before loading. All loader
 * resource URLs are replaced with local Blob URLs, so a model reference never
 * causes a network request.
 *
 * Resource limits are documented against the 73 ComfyRV glTF fixtures used by
 * the design spec. The largest observed values were a 22.2 MB BIN file, 821k
 * vertices, 317k triangles, 334 nodes, 317 meshes, 47 materials, 6 images, and
 * a 2048 px image. The defaults below leave room for a modestly larger prop
 * while keeping one bad asset from exhausting a laptop tab.
 */

import {
  type AnimationClip,
  type BufferGeometry,
  type Group,
  LoadingManager,
  type Material,
  type Mesh,
  type Object3D,
  type Texture,
} from 'three'
import {
  GLTFLoader,
  type GLTF,
} from 'three/examples/jsm/loaders/GLTFLoader.js'
import { resolveGltfNormalScale } from './gltfNormals'

/** Minimal browser file shape; `File` satisfies this interface. */
export interface GltfImportFile {
  readonly name: string
  readonly size: number
  readonly type?: string
  /** Set when the browser selection came from a directory. */
  readonly webkitRelativePath?: string
  arrayBuffer(): Promise<ArrayBuffer>
}

export type GltfImportFormat = 'glb' | 'gltf'

export type GltfImportErrorCode =
  | 'no-files'
  | 'no-main-file'
  | 'multiple-main-files'
  | 'unsupported-file'
  | 'invalid-file-name'
  | 'duplicate-file-name'
  | 'file-too-large'
  | 'total-too-large'
  | 'unreadable-file'
  | 'invalid-main-file'
  | 'unsupported-version'
  | 'remote-resource'
  | 'unsafe-resource-path'
  | 'invalid-resource-uri'
  | 'unsupported-resource-type'
  | 'missing-resource'
  | 'ambiguous-resource'
  | 'invalid-resource'
  | 'unsupported-extension'
  | 'unsupported-compression'
  | 'unsupported-feature'
  | 'unsupported-geometry'
  | 'limit-exceeded'
  | 'load-failed'

export interface GltfImportIssue {
  code: GltfImportErrorCode
  message: string
  /** glTF JSON path such as `buffers[0].uri`, when applicable. */
  path?: string
  /** Resource name involved in the issue, when applicable. */
  resource?: string
}

export type GltfImportWarningCode =
  | 'animations-omitted'
  | 'additional-scenes'
  | 'simplified-material'
  | 'texture-transform-simplified'
  | 'lights-ignored'
  | 'cameras-ignored'
  | 'extension-ignored'
  | 'unused-companion'
  | 'degenerate-triangles-discarded'
  | 'ambiguous-adjacency'

export interface GltfImportWarning {
  code: GltfImportWarningCode
  message: string
  path?: string
}

/**
 * All values are inclusive maxima. Override individual fields through
 * `GltfImportOptions.limits` for tests or a different product budget.
 */
export interface GltfImportLimits {
  /** Largest single selected file. */
  maxFileBytes: number
  /** Combined size of the main file and every selected companion. */
  maxTotalBytes: number
  /** Declared or actual size of one glTF buffer. */
  maxBufferBytes: number
  maxNodes: number
  maxMeshes: number
  maxMaterials: number
  maxImages: number
  maxVertices: number
  maxTriangles: number
  maxImageDimension: number
  maxImagePixels: number
  maxDecodedImageBytes: number
}

export const DEFAULT_GLTF_IMPORT_LIMITS: Readonly<GltfImportLimits> =
  Object.freeze({
    maxFileBytes: 64 * 1024 * 1024,
    maxTotalBytes: 128 * 1024 * 1024,
    maxBufferBytes: 64 * 1024 * 1024,
    maxNodes: 2_000,
    maxMeshes: 2_000,
    maxMaterials: 512,
    maxImages: 64,
    maxVertices: 1_000_000,
    maxTriangles: 500_000,
    maxImageDimension: 4_096,
    maxImagePixels: 16_777_216,
    maxDecodedImageBytes: 128 * 1024 * 1024,
  })

export interface GltfSourceMaterialMetadata {
  index: number
  name: string
  /** Authored source name verbatim, or null when the source material is anonymous. */
  authoredName: string | null
  baseColorFactor: readonly [number, number, number, number]
  baseColorTextureIndex: number | null
  baseColorImageIndex: number | null
  baseColorImageUri: string | null
  alphaMode: 'OPAQUE' | 'MASK' | 'BLEND'
  /** True when the source declared a valid alphaMode (M4 explicitness). */
  alphaModeExplicit: boolean
  /** True when alphaCutoff was present and valid (finite, >= 0). */
  alphaCutoffExplicit: boolean
  alphaCutoff: number
  /** Validated emissiveFactor triple (linear, [0,1]); null when absent/invalid/black-normalized downstream. */
  emissiveFactor: readonly [number, number, number] | null
  /** KHR_materials_emissive_strength value (M06); 1 when absent/invalid. */
  emissiveStrength: number
  doubleSided: boolean
  unlit: boolean
  metallicFactor: number
  roughnessFactor: number
  /** Material map slots present on the source material. */
  textureSlots: readonly string[]
  /**
   * Normal binding retained for import (7t3.7). All fields are optional so
   * hand-built metadata keeps compiling; absent means no declared normal.
   * `normalScale` is already resolved onto the document range [0, 4] —
   * `normalScaleClamped` records that the declared value was adjusted.
   */
  normalTextureIndex?: number | null
  normalImageIndex?: number | null
  /** Resolved metadata (including retained bytes) of the normal image. */
  normalImage?: GltfSourceImageMetadata | null
  normalScale?: number | null
  normalScaleExplicit?: boolean
  normalScaleClamped?: boolean
  /** Declared scale was present but not a finite number (default applied). */
  normalScaleInvalid?: boolean
  /** texCoord of each binding: omitted → 0, valid → value, present-but-invalid → null. */
  baseColorTexCoord?: number | null
  normalTexCoord?: number | null
  baseColorHasTextureTransform?: boolean
  normalHasTextureTransform?: boolean
}

export interface GltfSourceImageMetadata {
  index: number
  name: string
  uri: string | null
  mimeType: string
  width: number
  height: number
  source: 'file' | 'data-uri' | 'buffer-view'
  /**
   * Validated encoded image bytes retained for the material importer. Decoding
   * these bytes keeps the original upper-left pixel orientation and avoids a
   * second browser decode for PNG textures.
   */
  bytes?: Uint8Array
}

export interface GltfSourceBufferMetadata {
  index: number
  uri: string | null
  byteLength: number
  source: 'file' | 'data-uri' | 'glb-bin'
}

/**
 * Source glTF indices attached to a loaded Three.js object by GLTFLoader.
 * Material associations survive multi-scene loading and are the reliable way
 * to recover the source material index during conversion.
 */
export interface GltfSceneAssociation {
  nodes?: number
  meshes?: number
  primitives?: number
  materials?: number
  textures?: number
}

interface GltfParserAssociations {
  associations?: ReadonlyMap<object, GltfSceneAssociation>
  json?: {
    nodes?: Array<{ mesh?: number; children?: number[] }>
    meshes?: Array<{ primitives?: unknown[] }>
  }
  nodeCache?: Record<string, Promise<Object3D>>
}

export interface GltfSourceMetadata {
  fileName: string
  format: GltfImportFormat
  assetVersion: string
  generator: string | null
  defaultScene: number | null
  sceneCount: number
  nodeCount: number
  meshCount: number
  materialCount: number
  vertexCount: number
  triangleCount: number
  materials: readonly GltfSourceMaterialMetadata[]
  images: readonly GltfSourceImageMetadata[]
  buffers: readonly GltfSourceBufferMetadata[]
  /** Raw `asset.extras` value when present (unvalidated; scene conversion validates). */
  assetExtras?: unknown
  /** Raw per-node `extras` values by source node index (unvalidated). */
  nodeExtras?: ReadonlyMap<number, unknown>
}

/**
 * Validated local intake that is ready for `GLTFLoader.parse`.
 *
 * The object owns Blob URLs for external buffers and images. Call `dispose`
 * if the import is abandoned before loading; a successful load transfers that
 * cleanup to the returned scene result.
 */
export interface GltfImportPreparation {
  readonly fileName: string
  readonly format: GltfImportFormat
  readonly metadata: GltfSourceMetadata
  readonly warnings: readonly GltfImportWarning[]
  /** `ArrayBuffer` for GLB, normalized JSON text for glTF. */
  readonly parserInput: ArrayBuffer | string
  /** Local Blob URL replacements keyed by the source URI text. */
  readonly resourceUrls: ReadonlyMap<string, string>
  dispose(): void
}

export interface GltfLoaderLike {
  parseAsync(
    data: ArrayBuffer | string,
    path: string,
  ): Promise<
    Pick<GLTF, 'scene' | 'scenes' | 'animations'> & {
      parser?: GltfParserAssociations
    }
  >
}

export type GltfLoaderFactory = (
  manager: LoadingManager,
) => GltfLoaderLike

export interface GltfPrepareOptions {
  limits?: Partial<GltfImportLimits>
}

export interface GltfLoadOptions {
  /** Override for tests or a custom GLTFLoader build. */
  loaderFactory?: GltfLoaderFactory
}

export interface GltfImportOptions
  extends GltfPrepareOptions,
    GltfLoadOptions {}

export interface GltfImportPreparationSuccess {
  ok: true
  preparation: GltfImportPreparation
}

export interface GltfImportFailure {
  ok: false
  errors: GltfImportIssue[]
}

export type GltfImportPreparationResult =
  | GltfImportPreparationSuccess
  | GltfImportFailure

export interface LoadedGltfImport {
  ok: true
  scene: Group
  scenes: readonly Group[]
  animations: readonly AnimationClip[]
  metadata: GltfSourceMetadata
  warnings: readonly GltfImportWarning[]
  /** Source glTF indices for loaded objects and materials, when available. */
  associations: ReadonlyMap<object, GltfSceneAssociation>
  /** Dispose the decoded scene and any local resource URLs. */
  dispose(): void
}

export type GltfImportResult = LoadedGltfImport | GltfImportFailure

type JsonObject = Record<string, any>

interface SelectedFileEntry {
  file: GltfImportFile
  name: string
  path: string
  extension: string
  lowerKey: string
}

interface FileIndex {
  byPath: Map<string, SelectedFileEntry[]>
  byLowerPath: Map<string, SelectedFileEntry[]>
  byName: Map<string, SelectedFileEntry[]>
  byLowerName: Map<string, SelectedFileEntry[]>
}

interface ParsedMainFile {
  json: JsonObject
  binChunk: Uint8Array | null
  jsonText: string | null
}

interface ExternalResource {
  /** Original URI text used as the loader lookup key. */
  uri: string
  /** Decoded path used to find the selected file. */
  path: string
  bytes: Uint8Array
  mimeType: string
}

interface BufferReadResult {
  data: Map<number, Uint8Array>
  metadata: GltfSourceBufferMetadata[]
  external: ExternalResource[]
}

interface ImageReadResult {
  metadata: GltfSourceImageMetadata[]
  external: ExternalResource[]
}

interface GeometryMetrics {
  vertices: number
  triangles: number
}

const MAIN_EXTENSIONS = new Set(['.glb', '.gltf'])
const COMPANION_EXTENSIONS = new Set([
  '.bin',
  '.png',
  '.jpg',
  '.jpeg',
])
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg'])

const COMPRESSION_EXTENSIONS = new Set([
  'KHR_draco_mesh_compression',
  'EXT_meshopt_compression',
  'KHR_texture_basisu',
  'EXT_texture_webp',
  'EXT_texture_avif',
])

/**
 * Extensions that GLTFLoader decodes without an external decoder. Some are
 * still simplified by the editor; those produce warnings rather than errors.
 */
const LOADER_EXTENSIONS = new Set([
  'KHR_materials_clearcoat',
  'KHR_materials_dispersion',
  'KHR_materials_emissive_strength',
  'KHR_materials_ior',
  'KHR_materials_sheen',
  'KHR_materials_specular',
  'KHR_materials_transmission',
  'KHR_materials_unlit',
  'KHR_materials_volume',
  'KHR_materials_iridescence',
  'KHR_mesh_quantization',
  'KHR_texture_transform',
  'KHR_lights_punctual',
  'EXT_mesh_gpu_instancing',
])

const BUFFER_MIME_TYPES = new Set([
  'application/octet-stream',
  'application/gltf-buffer',
  'model/gltf-buffer',
  'binary/octet-stream',
])

const IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
])

/**
 * A deliberately empty local data URL. Unknown loader URLs resolve here
 * instead of reaching the network if a resource ever slips past intake.
 */
const BLOCKED_RESOURCE_URL =
  'data:application/octet-stream;base64,'

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const asArray = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : []

const asString = (value: unknown): string | null =>
  typeof value === 'string' ? value : null

const asFiniteNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null

const asNonNegativeInteger = (value: unknown): number | null =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0
    ? value
    : null

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

function issue(
  code: GltfImportErrorCode,
  message: string,
  extra: { path?: string; resource?: string } = {},
): GltfImportIssue {
  return { code, message, ...extra }
}

function warning(
  code: GltfImportWarningCode,
  message: string,
  path?: string,
): GltfImportWarning {
  return { code, message, ...(path === undefined ? {} : { path }) }
}

function normalizeName(value: string): string {
  return value.normalize('NFC')
}

function lowerKey(value: string): string {
  return normalizeName(value).toLowerCase()
}

function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot < 0 || dot === name.length - 1) {
    return ''
  }
  return name.slice(dot).toLowerCase()
}

function basename(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash < 0 ? path : path.slice(slash + 1)
}

function normalizeResourcePath(path: string): string {
  return path
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/')
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`
  }
  return `${bytes} bytes`
}

function selectedFileEntry(
  file: GltfImportFile,
  index: number,
): SelectedFileEntry | GltfImportIssue {
  const name = typeof file.name === 'string' ? normalizeName(file.name) : ''
  if (name.trim().length === 0) {
    return issue(
      'invalid-file-name',
      `Selected file ${index + 1} has no usable file name.`,
    )
  }

  if (name.includes('/') || name.includes('\\') || name.includes('\u0000')) {
    return issue(
      'invalid-file-name',
      `Selected file "${name}" must be a local file name, not a path.`,
      { resource: name },
    )
  }

  const selectedPath = normalizeName(
    file.webkitRelativePath && file.webkitRelativePath.trim().length > 0
      ? file.webkitRelativePath
      : name,
  )

  if (selectedPath.includes('\\') || selectedPath.includes('\u0000')) {
    return issue(
      'invalid-file-name',
      `Selected file path "${selectedPath}" is not a safe local path.`,
      { resource: selectedPath },
    )
  }

  if (
    selectedPath.startsWith('/') ||
    /^[A-Za-z]:/.test(selectedPath) ||
    selectedPath.split('/').includes('..')
  ) {
    return issue(
      'invalid-file-name',
      `Selected file path "${selectedPath}" is not a safe local path.`,
      { resource: selectedPath },
    )
  }

  const extension = fileExtension(name)
  return {
    file,
    name,
    path: selectedPath,
    extension,
    lowerKey: lowerKey(selectedPath),
  }
}

function buildFileIndex(entries: readonly SelectedFileEntry[]): FileIndex {
  const index: FileIndex = {
    byPath: new Map(),
    byLowerPath: new Map(),
    byName: new Map(),
    byLowerName: new Map(),
  }

  for (const entry of entries) {
    const path = normalizeName(entry.path)
    const name = normalizeName(entry.name)

    addIndexEntry(index.byPath, path, entry)
    addIndexEntry(index.byLowerPath, lowerKey(path), entry)
    addIndexEntry(index.byName, name, entry)
    addIndexEntry(index.byLowerName, lowerKey(name), entry)
  }

  return index
}

function addIndexEntry(
  map: Map<string, SelectedFileEntry[]>,
  key: string,
  entry: SelectedFileEntry,
): void {
  const existing = map.get(key)
  if (existing === undefined) {
    map.set(key, [entry])
  } else {
    existing.push(entry)
  }
}

/**
 * Resolve a local glTF resource name against the selected files. Exact paths
 * win; a unique basename is accepted for browsers that only expose `File.name`.
 */
function resolveSelectedFile(
  index: FileIndex,
  resourcePath: string,
  path: string,
  errors: GltfImportIssue[],
): SelectedFileEntry | null {
  const normalized = normalizeResourcePath(normalizeName(resourcePath))
  if (normalized.length === 0) {
    errors.push(
      issue('invalid-resource-uri', 'A glTF resource has an empty file name.', {
        path,
      }),
    )
    return null
  }

  const exact = lookupUnique(
    index.byPath.get(normalized) ?? index.byLowerPath.get(lowerKey(normalized)),
  )
  if (exact.kind === 'ambiguous') {
    errors.push(
      issue(
        'ambiguous-resource',
        `More than one selected file matches "${resourcePath}". Rename or remove the duplicates.`,
        { path, resource: resourcePath },
      ),
    )
    return null
  }
  if (exact.kind === 'unique') {
    return exact.entry
  }

  const base = basename(normalized)
  const byBase = lookupUnique(
    index.byName.get(base) ?? index.byLowerName.get(lowerKey(base)),
  )
  if (byBase.kind === 'ambiguous') {
    errors.push(
      issue(
        'ambiguous-resource',
        `More than one selected file matches "${base}". Rename or remove the duplicates.`,
        { path, resource: base },
      ),
    )
    return null
  }
  if (byBase.kind === 'unique') {
    return byBase.entry
  }

  errors.push(
    issue(
      'missing-resource',
      `Missing local file "${resourcePath}". Add it to the selection and try again.`,
      { path, resource: resourcePath },
    ),
  )
  return null
}

type LookupResult =
  | { kind: 'unique'; entry: SelectedFileEntry }
  | { kind: 'ambiguous' }
  | { kind: 'none' }

function lookupUnique(
  entries: SelectedFileEntry[] | undefined,
): LookupResult {
  if (entries === undefined || entries.length === 0) {
    return { kind: 'none' }
  }
  if (entries.length > 1) {
    return { kind: 'ambiguous' }
  }
  return { kind: 'unique', entry: entries[0] }
}

function parseDataUri(
  raw: string,
  role: 'buffer' | 'image',
  path: string,
  errors: GltfImportIssue[],
): { mimeType: string; bytes: Uint8Array } | null {
  const match = /^data:([^,]*),(.*)$/is.exec(raw)
  if (match === null) {
    errors.push(
      issue('invalid-resource-uri', 'The embedded data URI is malformed.', {
        path,
      }),
    )
    return null
  }

  const metadata = match[1]
  const payload = match[2]
  const parts = metadata.split(';')
  const mimeType = (parts[0] ?? '').trim().toLowerCase() || 'text/plain'
  const base64 = parts.some((part) => part.trim().toLowerCase() === 'base64')

  if (role === 'image' && !IMAGE_MIME_TYPES.has(mimeType)) {
    errors.push(
      issue(
        'unsupported-resource-type',
        `Embedded image type "${mimeType}" is not supported. Use PNG or JPEG.`,
        { path },
      ),
    )
    return null
  }

  if (
    role === 'buffer' &&
    mimeType !== 'text/plain' &&
    !BUFFER_MIME_TYPES.has(mimeType)
  ) {
    errors.push(
      issue(
        'unsupported-resource-type',
        `Embedded buffer type "${mimeType}" is not a binary glTF buffer.`,
        { path },
      ),
    )
    return null
  }

  let bytes: Uint8Array
  try {
    bytes = base64
      ? decodeBase64(payload)
      : decodePercentBytes(payload)
  } catch (error) {
    errors.push(
      issue(
        'invalid-resource',
        `The embedded data URI payload could not be decoded: ${describeError(error)}`,
        { path },
      ),
    )
    return null
  }

  return { mimeType, bytes }
}

function decodeBase64(payload: string): Uint8Array {
  const text = atob(payload)
  const bytes = new Uint8Array(text.length)
  for (let index = 0; index < text.length; index += 1) {
    bytes[index] = text.charCodeAt(index)
  }
  return bytes
}

function decodePercentBytes(payload: string): Uint8Array {
  const bytes: number[] = []
  for (let index = 0; index < payload.length; index += 1) {
    const character = payload[index]
    if (character === '%') {
      const hex = payload.slice(index + 1, index + 3)
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
        throw new Error(`invalid percent escape at offset ${index}`)
      }
      bytes.push(Number.parseInt(hex, 16))
      index += 2
    } else {
      const code = payload.charCodeAt(index)
      if (code < 0x80) {
        bytes.push(code)
      } else {
        const encoded = new TextEncoder().encode(character)
        bytes.push(...encoded)
      }
    }
  }
  return new Uint8Array(bytes)
}

interface ExternalUriInfo {
  kind: 'external'
  raw: string
  path: string
}

interface DataUriInfo {
  kind: 'data'
  mimeType: string
  bytes: Uint8Array
}

type ClassifiedUri = ExternalUriInfo | DataUriInfo

function classifyResourceUri(
  raw: unknown,
  role: 'buffer' | 'image',
  path: string,
  errors: GltfImportIssue[],
): ClassifiedUri | null {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    errors.push(
      issue('invalid-resource-uri', 'The glTF resource has no URI.', { path }),
    )
    return null
  }

  if (/^data:/i.test(raw)) {
    const data = parseDataUri(raw, role, path, errors)
    return data === null
      ? null
      : { kind: 'data', mimeType: data.mimeType, bytes: data.bytes }
  }

  if (/^(https?:)?\/\//i.test(raw) || /^blob:/i.test(raw)) {
    errors.push(
      issue(
        'remote-resource',
        `External URL "${raw}" is not allowed. Download the file and select it with the model.`,
        { path, resource: raw },
      ),
    )
    return null
  }

  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw)) {
    errors.push(
      issue(
        'remote-resource',
        `External URL "${raw}" is not allowed. Only local selected files and embedded data are supported.`,
        { path, resource: raw },
      ),
    )
    return null
  }

  if (
    raw.includes('\\') ||
    raw.includes('\u0000') ||
    raw.startsWith('/') ||
    /^[A-Za-z]:/.test(raw) ||
    raw.includes('?') ||
    raw.includes('#')
  ) {
    errors.push(
      issue(
        'unsafe-resource-path',
        `Resource path "${raw}" is unsafe. Use a plain relative file name.`,
        { path, resource: raw },
      ),
    )
    return null
  }

  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    errors.push(
      issue(
        'invalid-resource-uri',
        `Resource URI "${raw}" has invalid percent encoding.`,
        { path, resource: raw },
      ),
    )
    return null
  }

  if (
    decoded.includes('\\') ||
    decoded.includes('\u0000') ||
    decoded.startsWith('/') ||
    /^[A-Za-z]:/.test(decoded) ||
    decoded.split('/').includes('..')
  ) {
    errors.push(
      issue(
        'unsafe-resource-path',
        `Resource path "${raw}" is unsafe. Parent-directory and absolute paths are not allowed.`,
        { path, resource: raw },
      ),
    )
    return null
  }

  const extension = fileExtension(basename(decoded))
  if (role === 'buffer' && extension !== '.bin') {
    errors.push(
      issue(
        'unsupported-resource-type',
        `Buffer "${raw}" must be a .bin file.`,
        { path, resource: raw },
      ),
    )
    return null
  }
  if (role === 'image' && !IMAGE_EXTENSIONS.has(extension)) {
    errors.push(
      issue(
        'unsupported-resource-type',
        `Image "${raw}" must be a .png, .jpg, or .jpeg file.`,
        { path, resource: raw },
      ),
    )
    return null
  }

  return { kind: 'external', raw, path: normalizeResourcePath(decoded) }
}

function decodeJsonText(bytes: Uint8Array): string {
  const text = new TextDecoder().decode(bytes)
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function copyArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  return buffer
}

function parseGlb(bytes: Uint8Array): ParsedMainFile {
  if (bytes.byteLength < 20) {
    throw new Error('GLB file is too short to contain a header and JSON chunk.')
  }

  const view = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  )

  if (view.getUint32(0, true) !== 0x46546c67) {
    throw new Error('GLB file is missing the "glTF" magic header.')
  }
  if (view.getUint32(4, true) !== 2) {
    throw new Error(
      `GLB version ${view.getUint32(4, true)} is not supported; expected version 2.`,
    )
  }

  const declaredLength = view.getUint32(8, true)
  if (declaredLength !== bytes.byteLength) {
    throw new Error(
      `GLB header declares ${declaredLength} bytes but the file has ${bytes.byteLength}.`,
    )
  }

  let offset = 12
  let json: JsonObject | null = null
  let binChunk: Uint8Array | null = null
  let chunkIndex = 0

  while (offset < bytes.byteLength) {
    if (offset + 8 > bytes.byteLength) {
      throw new Error('GLB chunk header is truncated.')
    }

    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const start = offset + 8
    const end = start + length

    if (length % 4 !== 0) {
      throw new Error('GLB chunk length is not 4-byte aligned.')
    }
    if (end > bytes.byteLength) {
      throw new Error('GLB chunk extends past the end of the file.')
    }

    if (chunkIndex === 0 && type !== 0x4e4f534a) {
      throw new Error('GLB first chunk is not the JSON chunk.')
    }

    if (type === 0x4e4f534a) {
      if (json !== null) {
        throw new Error('GLB contains more than one JSON chunk.')
      }
      const text = new TextDecoder()
        .decode(bytes.subarray(start, end))
        .replace(/\u0000+$/u, '')
      try {
        const value: unknown = JSON.parse(text)
        if (!isRecord(value)) {
          throw new Error('top-level JSON value is not an object')
        }
        json = value
      } catch (error) {
        throw new Error(`GLB JSON chunk is invalid: ${describeError(error)}`)
      }
    } else if (type === 0x004e4942) {
      if (binChunk !== null) {
        throw new Error('GLB contains more than one BIN chunk.')
      }
      binChunk = bytes.subarray(start, end)
    }

    offset = end
    chunkIndex += 1
  }

  if (json === null) {
    throw new Error('GLB is missing its JSON chunk.')
  }

  return { json, binChunk, jsonText: null }
}

function parseGltf(text: string): ParsedMainFile {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new Error(`glTF JSON is invalid: ${describeError(error)}`)
  }
  if (!isRecord(value)) {
    throw new Error('glTF JSON root must be an object.')
  }
  return { json: value, binChunk: null, jsonText: text }
}

function validateAsset(json: JsonObject): string | GltfImportIssue {
  if (!isRecord(json.asset)) {
    return issue('invalid-main-file', 'The file has no glTF asset block.')
  }

  const version = asString(json.asset.version)
  if (version === null) {
    return issue(
      'invalid-main-file',
      'The glTF asset block is missing a version string.',
    )
  }

  const major = Number.parseInt(version.split('.')[0] ?? '', 10)
  if (!Number.isFinite(major) || major < 2) {
    return issue(
      'unsupported-version',
      `glTF version "${version}" is not supported; expected version 2.0 or newer.`,
      { path: 'asset.version' },
    )
  }

  return version
}

function scanExtensions(
  json: JsonObject,
  errors: GltfImportIssue[],
  warnings: GltfImportWarning[],
): void {
  const used = asArray(json.extensionsUsed)
  const required = asArray(json.extensionsRequired)
  const compressionReported = new Set<string>()

  for (let index = 0; index < required.length; index += 1) {
    const name = asString(required[index])
    if (name === null) {
      continue
    }

    if (COMPRESSION_EXTENSIONS.has(name)) {
      compressionReported.add(name)
      errors.push(
        issue(
          'unsupported-compression',
          `Required extension "${name}" uses compressed data that this importer cannot decode. Export an uncompressed glTF/GLB.`,
          { path: `extensionsRequired[${index}]` },
        ),
      )
    } else if (!LOADER_EXTENSIONS.has(name)) {
      errors.push(
        issue(
          'unsupported-extension',
          `Required extension "${name}" is not supported. Remove it or export a core glTF 2.0 file.`,
          { path: `extensionsRequired[${index}]` },
        ),
      )
    }
  }

  for (let index = 0; index < used.length; index += 1) {
    const name = asString(used[index])
    if (name === null) {
      continue
    }

    if (COMPRESSION_EXTENSIONS.has(name)) {
      if (!compressionReported.has(name)) {
        compressionReported.add(name)
        errors.push(
          issue(
            'unsupported-compression',
            `Extension "${name}" uses compressed data that this importer cannot decode. Export an uncompressed glTF/GLB.`,
            { path: `extensionsUsed[${index}]` },
          ),
        )
      }
    } else if (!LOADER_EXTENSIONS.has(name)) {
      warnings.push(
        warning(
          'extension-ignored',
          `Extension "${name}" is not supported and will be ignored.`,
          `extensionsUsed[${index}]`,
        ),
      )
    }
  }

  if (used.includes('KHR_materials_unlit')) {
    warnings.push(
      warning(
        'simplified-material',
        'Unlit materials are preserved as unlit.',
        'extensionsUsed',
      ),
    )
  }
  if (used.includes('KHR_texture_transform')) {
    warnings.push(
      warning(
        'texture-transform-simplified',
        'Texture transforms are simplified; source UVs are retained.',
        'extensionsUsed',
      ),
    )
  }
  if (used.includes('EXT_mesh_gpu_instancing')) {
    errors.push(
      issue(
        'unsupported-feature',
        'GPU-instanced meshes are not supported; export separate mesh nodes instead.',
        { path: 'extensionsUsed' },
      ),
    )
  }
}

function scanConversionFeatures(
  json: JsonObject,
  errors: GltfImportIssue[],
  warnings: GltfImportWarning[],
): void {
  const skins = asArray(json.skins)
  if (skins.length > 0) {
    errors.push(
      issue(
        'unsupported-feature',
        'Skinned meshes are not supported in this import. Export the model in its rest pose without a skin.',
        { path: 'skins' },
      ),
    )
  } else {
    const nodes = asArray(json.nodes)
    const skinnedNode = nodes.findIndex(
      (node) => isRecord(node) && node.skin !== undefined,
    )
    if (skinnedNode >= 0) {
      errors.push(
        issue(
          'unsupported-feature',
          'A node uses a skin, which is not supported in this import.',
          { path: `nodes[${skinnedNode}].skin` },
        ),
      )
    }
  }

  const meshes = asArray(json.meshes)
  for (let meshIndex = 0; meshIndex < meshes.length; meshIndex += 1) {
    const mesh = meshes[meshIndex]
    if (!isRecord(mesh)) {
      continue
    }
    const primitives = asArray(mesh.primitives)
    for (
      let primitiveIndex = 0;
      primitiveIndex < primitives.length;
      primitiveIndex += 1
    ) {
      const primitive = primitives[primitiveIndex]
      if (
        isRecord(primitive) &&
        Array.isArray(primitive.targets) &&
        primitive.targets.length > 0
      ) {
        errors.push(
          issue(
            'unsupported-feature',
            'Morph targets are not supported in this import. Export the desired shape as static geometry.',
            {
              path: `meshes[${meshIndex}].primitives[${primitiveIndex}].targets`,
            },
          ),
        )
      }
    }
  }

  const animations = asArray(json.animations)
  if (animations.length > 0) {
    warnings.push(
      warning(
        'animations-omitted',
        `${animations.length} animation clip${animations.length === 1 ? '' : 's'} will be omitted; the rest pose is imported.`,
        'animations',
      ),
    )
  }

  const scenes = asArray(json.scenes)
  if (scenes.length > 1) {
    warnings.push(
      warning(
        'additional-scenes',
        `${scenes.length - 1} additional scene${scenes.length === 2 ? '' : 's'} will not be imported.`,
        'scenes',
      ),
    )
  }

  const materials = asArray(json.materials)
  for (let index = 0; index < materials.length; index += 1) {
    const material = materials[index]
    if (!isRecord(material)) {
      continue
    }

    const alphaModeValue = asString(material.alphaMode)
    const alphaModeValid =
      alphaModeValue === 'OPAQUE' || alphaModeValue === 'MASK' || alphaModeValue === 'BLEND'
    if (material.alphaMode !== undefined && !alphaModeValid) {
      warnings.push(
        warning(
          'simplified-material',
          `Material "${asString(material.name) ?? index}" has an invalid alphaMode; treated as unspecified.`,
          `materials[${index}].alphaMode`,
        ),
      )
    }
    const cutoffValid =
      typeof material.alphaCutoff === 'number' &&
      Number.isFinite(material.alphaCutoff) &&
      material.alphaCutoff >= 0
    if (material.alphaCutoff !== undefined && !cutoffValid) {
      warnings.push(
        warning(
          'simplified-material',
          `Material "${asString(material.name) ?? index}" has an invalid alphaCutoff; ignored.`,
          `materials[${index}].alphaCutoff`,
        ),
      )
    } else if (material.alphaCutoff !== undefined && alphaModeValue !== 'MASK') {
      warnings.push(
        warning(
          'simplified-material',
          `Material "${asString(material.name) ?? index}" alphaCutoff is only meaningful for MASK; ignored.`,
          `materials[${index}].alphaCutoff`,
        ),
      )
    }

    const pbr = isRecord(material.pbrMetallicRoughness)
      ? material.pbrMetallicRoughness
      : {}
    // 7t3.7: supported normal bindings are retained by the material
    // importer, so a normal map alone never triggers this warning.
    // Unsupported normal bindings get one targeted warning there.
    const simplifiedMaps = [
      pbr.metallicRoughnessTexture,
      material.occlusionTexture,
      material.emissiveTexture,
    ].filter((value) => value !== undefined)

    if (simplifiedMaps.length > 0) {
      warnings.push(
        warning(
          'simplified-material',
          `Material "${asString(material.name) ?? index}" uses PBR maps that are simplified to base colour and base colour texture.`,
          `materials[${index}]`,
        ),
      )
    }

    if (
      isRecord(material.extensions) &&
      material.extensions.KHR_materials_unlit !== undefined
    ) {
      warnings.push(
        warning(
          'simplified-material',
          `Material "${asString(material.name) ?? index}" is unlit; preserved as unlit.`,
          `materials[${index}]`,
        ),
      )
    }

    const emissiveFactorValid = parseEmissiveFactor(material.emissiveFactor)
    if (material.emissiveFactor !== undefined && emissiveFactorValid === null) {
      warnings.push(
        warning(
          'simplified-material',
          `Material "${asString(material.name) ?? index}" has an invalid emissiveFactor; ignored.`,
          `materials[${index}].emissiveFactor`,
        ),
      )
    }
    if (material.emissiveTexture !== undefined) {
      warnings.push(
        warning(
          'simplified-material',
          `Material "${asString(material.name) ?? index}" uses an emissive map; emissive map is unsupported and ignored.`,
          `materials[${index}].emissiveTexture`,
        ),
      )
    }
    if (
      isRecord(material.extensions) &&
      material.extensions.KHR_materials_emissive_strength !== undefined
    ) {
      warnings.push(
        warning(
          'simplified-material',
          `Material "${asString(material.name) ?? index}" uses KHR_materials_emissive_strength; strength is unsupported and ignored.`,
          `materials[${index}].extensions.KHR_materials_emissive_strength`,
        ),
      )
    }
    if (
      emissiveFactorValid !== null &&
      !(emissiveFactorValid[0] === 0 && emissiveFactorValid[1] === 0 && emissiveFactorValid[2] === 0) &&
      isRecord(material.extensions) &&
      material.extensions.KHR_materials_unlit !== undefined
    ) {
      warnings.push(
        warning(
          'simplified-material',
          `Material "${asString(material.name) ?? index}" is both unlit and emissive; emissive is retained but ignored on unlit surfaces.`,
          `materials[${index}]`,
        ),
      )
    }
  }

  if (asArray(json.cameras).length > 0) {
    warnings.push(
      warning('cameras-ignored', 'Source cameras are ignored.', 'cameras'),
    )
  }
  if (
    isRecord(json.extensions) &&
    json.extensions.KHR_lights_punctual !== undefined
  ) {
    warnings.push(
      warning(
        'lights-ignored',
        'Source lights are ignored.',
        'extensions.KHR_lights_punctual',
      ),
    )
  }
}

function collectGeometryMetrics(
  json: JsonObject,
  limits: GltfImportLimits,
  errors: GltfImportIssue[],
): GeometryMetrics {
  const accessors = asArray(json.accessors)
  const meshes = asArray(json.meshes)
  const nodes = asArray(json.nodes)
  const materials = asArray(json.materials)
  const images = asArray(json.images)

  if (nodes.length > limits.maxNodes) {
    errors.push(
      issue(
        'limit-exceeded',
        `Model has ${nodes.length} nodes; the import limit is ${limits.maxNodes}.`,
        { path: 'nodes' },
      ),
    )
  }
  if (meshes.length > limits.maxMeshes) {
    errors.push(
      issue(
        'limit-exceeded',
        `Model has ${meshes.length} meshes; the import limit is ${limits.maxMeshes}.`,
        { path: 'meshes' },
      ),
    )
  }
  if (materials.length > limits.maxMaterials) {
    errors.push(
      issue(
        'limit-exceeded',
        `Model has ${materials.length} materials; the import limit is ${limits.maxMaterials}.`,
        { path: 'materials' },
      ),
    )
  }
  if (images.length > limits.maxImages) {
    errors.push(
      issue(
        'limit-exceeded',
        `Model has ${images.length} images; the import limit is ${limits.maxImages}.`,
        { path: 'images' },
      ),
    )
  }

  let vertices = 0
  let triangles = 0

  for (let meshIndex = 0; meshIndex < meshes.length; meshIndex += 1) {
    const mesh = meshes[meshIndex]
    if (!isRecord(mesh)) {
      errors.push(
        issue('invalid-resource', 'Mesh entry is not an object.', {
          path: `meshes[${meshIndex}]`,
        }),
      )
      continue
    }

    const primitives = asArray(mesh.primitives)
    for (
      let primitiveIndex = 0;
      primitiveIndex < primitives.length;
      primitiveIndex += 1
    ) {
      const primitive = primitives[primitiveIndex]
      const path = `meshes[${meshIndex}].primitives[${primitiveIndex}]`
      if (!isRecord(primitive)) {
        errors.push(
          issue('invalid-resource', 'Mesh primitive is not an object.', {
            path,
          }),
        )
        continue
      }

      const mode =
        primitive.mode === undefined ? 4 : asNonNegativeInteger(primitive.mode)
      if (mode !== 4) {
        errors.push(
          issue(
            'unsupported-feature',
            'Only TRIANGLES (mode 4) primitives are supported. Export the mesh with triangle primitives.',
            { path: `${path}.mode` },
          ),
        )
        continue
      }

      const attributes = isRecord(primitive.attributes)
        ? primitive.attributes
        : {}
      const positionIndex = asNonNegativeInteger(attributes.POSITION)
      const positionAccessor =
        positionIndex === null ? null : accessors[positionIndex]
      if (!isRecord(positionAccessor)) {
        errors.push(
          issue(
            'invalid-resource',
            'Triangle primitive is missing a valid POSITION accessor.',
            { path: `${path}.attributes.POSITION` },
          ),
        )
        continue
      }

      const positionCount = asNonNegativeInteger(positionAccessor.count)
      if (positionCount === null) {
        errors.push(
          issue('invalid-resource', 'POSITION accessor has no valid count.', {
            path,
          }),
        )
        continue
      }
      vertices += positionCount

      let cornerCount = positionCount
      if (primitive.indices !== undefined) {
        const indexAccessor = accessors[
          asNonNegativeInteger(primitive.indices) ?? -1
        ]
        const indexCount = isRecord(indexAccessor)
          ? asNonNegativeInteger(indexAccessor.count)
          : null
        if (indexCount === null) {
          errors.push(
            issue('invalid-resource', 'Primitive indices are invalid.', {
              path: `${path}.indices`,
            }),
          )
          continue
        }
        cornerCount = indexCount
      }

      if (cornerCount % 3 !== 0) {
        errors.push(
          issue(
            'invalid-resource',
            `Triangle primitive has ${cornerCount} corners, which is not divisible by three.`,
            { path },
          ),
        )
        continue
      }

      triangles += cornerCount / 3
    }
  }

  if (vertices > limits.maxVertices) {
    errors.push(
      issue(
        'limit-exceeded',
        `Model has ${vertices} vertices; the import limit is ${limits.maxVertices}.`,
        { path: 'accessors' },
      ),
    )
  }
  if (triangles > limits.maxTriangles) {
    errors.push(
      issue(
        'limit-exceeded',
        `Model has ${triangles} triangles; the import limit is ${limits.maxTriangles}.`,
        { path: 'meshes' },
      ),
    )
  }

  return { vertices, triangles }
}

interface ImageInfo {
  format: 'png' | 'jpeg'
  width: number
  height: number
}

function inspectImage(
  bytes: Uint8Array,
  mimeType: string | null,
  extension: string,
  path: string,
  limits: GltfImportLimits,
  errors: GltfImportIssue[],
): ImageInfo | null {
  const detected = detectImageInfo(bytes)
  if (detected === null) {
    errors.push(
      issue(
        'invalid-resource',
        'Image data is not a readable PNG or JPEG. Re-export the texture as an 8-bit PNG or JPEG.',
        { path },
      ),
    )
    return null
  }

  if (extension === '.png' && detected.format !== 'png') {
    errors.push(
      issue(
        'invalid-resource',
        'Image file name ends with .png but the image data is not a PNG.',
        { path },
      ),
    )
    return null
  }
  if (
    (extension === '.jpg' || extension === '.jpeg') &&
    detected.format !== 'jpeg'
  ) {
    errors.push(
      issue(
        'invalid-resource',
        'Image file name ends with .jpg/.jpeg but the image data is not a JPEG.',
        { path },
      ),
    )
    return null
  }

  if (mimeType !== null) {
    const normalized =
      mimeType.toLowerCase() === 'image/jpg'
        ? 'image/jpeg'
        : mimeType.toLowerCase()
    const expected = detected.format === 'png' ? 'image/png' : 'image/jpeg'
    if (normalized !== expected) {
      errors.push(
        issue(
          'invalid-resource',
          `Image data is ${detected.format.toUpperCase()} but declares "${mimeType}".`,
          { path },
        ),
      )
      return null
    }
  }

  if (detected.width <= 0 || detected.height <= 0) {
    errors.push(
      issue('invalid-resource', 'Image has invalid zero dimensions.', { path }),
    )
    return null
  }

  if (
    detected.width > limits.maxImageDimension ||
    detected.height > limits.maxImageDimension
  ) {
    errors.push(
      issue(
        'limit-exceeded',
        `Image is ${detected.width}x${detected.height}; each side must be at most ${limits.maxImageDimension} px.`,
        { path },
      ),
    )
    return null
  }

  const pixels = detected.width * detected.height
  if (pixels > limits.maxImagePixels) {
    errors.push(
      issue(
        'limit-exceeded',
        `Image is ${detected.width}x${detected.height} (${pixels} pixels); the import limit is ${limits.maxImagePixels} pixels.`,
        { path },
      ),
    )
    return null
  }

  const decodedBytes = pixels * 4
  if (decodedBytes > limits.maxDecodedImageBytes) {
    errors.push(
      issue(
        'limit-exceeded',
        `Image decodes to ${formatBytes(decodedBytes)} of RGBA pixels; the import limit is ${formatBytes(limits.maxDecodedImageBytes)}.`,
        { path },
      ),
    )
    return null
  }

  return detected
}

function detectImageInfo(bytes: Uint8Array): ImageInfo | null {
  return detectPngInfo(bytes) ?? detectJpegInfo(bytes)
}

function detectPngInfo(bytes: Uint8Array): ImageInfo | null {
  if (bytes.byteLength < 24) {
    return null
  }

  const signature = [137, 80, 78, 71, 13, 10, 26, 10]
  for (let index = 0; index < signature.length; index += 1) {
    if (bytes[index] !== signature[index]) {
      return null
    }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const chunkLength = view.getUint32(8)
  const chunkType = String.fromCharCode(
    bytes[12],
    bytes[13],
    bytes[14],
    bytes[15],
  )
  if (chunkLength < 13 || chunkType !== 'IHDR') {
    return null
  }

  return {
    format: 'png',
    width: view.getUint32(16),
    height: view.getUint32(20),
  }
}

function detectJpegInfo(bytes: Uint8Array): ImageInfo | null {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return null
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 2

  while (offset + 4 <= bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      offset += 1
      continue
    }

    let marker = bytes[offset + 1]
    while (marker === 0xff && offset + 2 < bytes.byteLength) {
      offset += 1
      marker = bytes[offset + 1]
    }

    if (marker === 0xd8 || marker === 0xd9) {
      offset += 2
      continue
    }
    if (marker === 0xda) {
      return null
    }

    const length = view.getUint16(offset + 2)
    if (length < 2 || offset + 2 + length > bytes.byteLength) {
      return null
    }

    const isStartOfFrame =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc
    if (isStartOfFrame) {
      return {
        format: 'jpeg',
        height: view.getUint16(offset + 5),
        width: view.getUint16(offset + 7),
      }
    }

    offset += 2 + length
  }

  return null
}

async function readFileBytes(
  entry: SelectedFileEntry,
  limits: GltfImportLimits,
  cache: Map<SelectedFileEntry, Uint8Array>,
  path: string,
  errors: GltfImportIssue[],
): Promise<Uint8Array | null> {
  const cached = cache.get(entry)
  if (cached !== undefined) {
    return cached
  }

  if (entry.file.size > limits.maxFileBytes) {
    errors.push(
      issue(
        'file-too-large',
        `"${entry.name}" is ${formatBytes(entry.file.size)}; the per-file limit is ${formatBytes(limits.maxFileBytes)}.`,
        { path, resource: entry.name },
      ),
    )
    return null
  }

  let buffer: ArrayBuffer
  try {
    buffer = await entry.file.arrayBuffer()
  } catch (error) {
    errors.push(
      issue(
        'unreadable-file',
        `Could not read "${entry.name}": ${describeError(error)}`,
        { path, resource: entry.name },
      ),
    )
    return null
  }

  const bytes = new Uint8Array(buffer)
  if (bytes.byteLength > limits.maxFileBytes) {
    errors.push(
      issue(
        'file-too-large',
        `"${entry.name}" is ${formatBytes(bytes.byteLength)}; the per-file limit is ${formatBytes(limits.maxFileBytes)}.`,
        { path, resource: entry.name },
      ),
    )
    return null
  }

  cache.set(entry, bytes)
  return bytes
}

function readBufferUri(
  raw: string | undefined,
  index: number,
  parsed: ParsedMainFile,
  limits: GltfImportLimits,
  indexOfFiles: FileIndex,
  cache: Map<SelectedFileEntry, Uint8Array>,
  errors: GltfImportIssue[],
): Promise<{
  bytes: Uint8Array | null
  source: GltfSourceBufferMetadata['source'] | null
  uri: string | null
  external: ExternalResource | null
}> {
  const path = `buffers[${index}].uri`

  if (raw === undefined) {
    if (parsed.binChunk !== null && index === 0) {
      return Promise.resolve({
        bytes: parsed.binChunk,
        source: 'glb-bin',
        uri: null,
        external: null,
      })
    }
    errors.push(
      issue(
        'missing-resource',
        index === 0
          ? 'The GLB has no embedded BIN chunk or external buffer URI.'
          : `Buffer ${index} has no URI. Add the selected .bin companion file.`,
        { path },
      ),
    )
    return Promise.resolve({
      bytes: null,
      source: null,
      uri: null,
      external: null,
    })
  }

  const classified = classifyResourceUri(raw, 'buffer', path, errors)
  if (classified === null) {
    return Promise.resolve({
      bytes: null,
      source: null,
      uri: raw,
      external: null,
    })
  }

  if (classified.kind === 'data') {
    if (classified.bytes.byteLength > limits.maxBufferBytes) {
      errors.push(
        issue(
          'limit-exceeded',
          `Embedded buffer is ${formatBytes(classified.bytes.byteLength)}; the limit is ${formatBytes(limits.maxBufferBytes)}.`,
          { path },
        ),
      )
      return Promise.resolve({
        bytes: null,
        source: null,
        uri: null,
        external: null,
      })
    }
    return Promise.resolve({
      bytes: classified.bytes,
      source: 'data-uri',
      uri: null,
      external: null,
    })
  }

  const entry = resolveSelectedFile(indexOfFiles, classified.path, path, errors)
  if (entry === null) {
    return Promise.resolve({
      bytes: null,
      source: null,
      uri: classified.path,
      external: null,
    })
  }

  return readFileBytes(entry, limits, cache, path, errors).then((bytes) => ({
    bytes,
    source: bytes === null ? null : 'file',
    uri: classified.path,
    external:
      bytes === null
        ? null
        : {
            uri: classified.raw,
            path: classified.path,
            bytes,
            mimeType: 'application/octet-stream',
          },
  }))
}

async function readBuffers(
  json: JsonObject,
  parsed: ParsedMainFile,
  limits: GltfImportLimits,
  indexOfFiles: FileIndex,
  cache: Map<SelectedFileEntry, Uint8Array>,
  errors: GltfImportIssue[],
): Promise<BufferReadResult> {
  const buffers = asArray(json.buffers)
  const data = new Map<number, Uint8Array>()
  const metadata: GltfSourceBufferMetadata[] = []
  const external: ExternalResource[] = []

  for (let index = 0; index < buffers.length; index += 1) {
    const definition = buffers[index]
    const path = `buffers[${index}]`
    if (!isRecord(definition)) {
      errors.push(
        issue('invalid-resource', 'Buffer entry is not an object.', { path }),
      )
      continue
    }

    const declared = asNonNegativeInteger(definition.byteLength)
    if (declared === null) {
      errors.push(
        issue(
          'invalid-resource',
          'Buffer is missing a valid byteLength.',
          { path: `${path}.byteLength` },
        ),
      )
      continue
    }
    if (declared > limits.maxBufferBytes) {
      errors.push(
        issue(
          'limit-exceeded',
          `Buffer declares ${formatBytes(declared)}; the limit is ${formatBytes(limits.maxBufferBytes)}.`,
          { path: `${path}.byteLength` },
        ),
      )
      continue
    }

    const rawUri =
      definition.uri === undefined ? undefined : asString(definition.uri)
    if (definition.uri !== undefined && rawUri === null) {
      errors.push(
        issue('invalid-resource', 'Buffer URI is not a string.', {
          path: `${path}.uri`,
        }),
      )
      continue
    }

    const result = await readBufferUri(
      rawUri ?? undefined,
      index,
      parsed,
      limits,
      indexOfFiles,
      cache,
      errors,
    )
    if (result.bytes === null || result.source === null) {
      continue
    }

    const actual = result.bytes.byteLength
    if (result.source === 'glb-bin') {
      if (actual < declared || actual - declared > 3) {
        errors.push(
          issue(
            'invalid-resource',
            `GLB BIN chunk has ${actual} bytes but the buffer declares ${declared}.`,
            { path: `${path}.byteLength` },
          ),
        )
        continue
      }
    } else if (actual !== declared) {
      errors.push(
        issue(
          'invalid-resource',
          `Buffer "${result.uri ?? index}" has ${actual} bytes but the glTF declares ${declared}.`,
          { path: `${path}.byteLength`, resource: result.uri ?? undefined },
        ),
      )
      continue
    }

    if (actual > limits.maxBufferBytes) {
      errors.push(
        issue(
          'limit-exceeded',
          `Buffer is ${formatBytes(actual)}; the limit is ${formatBytes(limits.maxBufferBytes)}.`,
          { path },
        ),
      )
      continue
    }

    data.set(index, result.bytes)
    metadata.push({
      index,
      uri: result.uri,
      byteLength: actual,
      source: result.source,
    })
    if (result.external !== null) {
      external.push(result.external)
    }
  }

  return { data, metadata, external }
}

async function readImages(
  json: JsonObject,
  bufferData: Map<number, Uint8Array>,
  limits: GltfImportLimits,
  indexOfFiles: FileIndex,
  cache: Map<SelectedFileEntry, Uint8Array>,
  errors: GltfImportIssue[],
): Promise<ImageReadResult> {
  const images = asArray(json.images)
  const bufferViews = asArray(json.bufferViews)
  const metadata: GltfSourceImageMetadata[] = []
  const external: ExternalResource[] = []

  for (let index = 0; index < images.length; index += 1) {
    const definition = images[index]
    const path = `images[${index}]`
    if (!isRecord(definition)) {
      errors.push(
        issue('invalid-resource', 'Image entry is not an object.', { path }),
      )
      continue
    }

    let bytes: Uint8Array | null = null
    let source: GltfSourceImageMetadata['source'] | null = null
    let mimeType = asString(definition.mimeType)
    let uri: string | null = null
    let extension = ''
    let externalResource: ExternalResource | null = null

    if (definition.bufferView !== undefined) {
      const bufferViewIndex = asNonNegativeInteger(definition.bufferView)
      const bufferView =
        bufferViewIndex === null ? null : bufferViews[bufferViewIndex]
      if (!isRecord(bufferView)) {
        errors.push(
          issue('invalid-resource', 'Image bufferView is invalid.', {
            path: `${path}.bufferView`,
          }),
        )
        continue
      }

      const bufferIndex = asNonNegativeInteger(bufferView.buffer)
      const buffer =
        bufferIndex === null ? null : bufferData.get(bufferIndex)
      const byteOffset = asNonNegativeInteger(bufferView.byteOffset) ?? 0
      const byteLength = asNonNegativeInteger(bufferView.byteLength)
      if (buffer === null || buffer === undefined) {
        errors.push(
          issue(
            'invalid-resource',
            'Image bufferView refers to a missing or invalid buffer.',
            { path: `${path}.bufferView` },
          ),
        )
        continue
      }
      if (byteLength === null || byteOffset + byteLength > buffer.byteLength) {
        errors.push(
          issue(
            'invalid-resource',
            'Image bufferView extends past the end of its buffer.',
            { path: `${path}.bufferView` },
          ),
        )
        continue
      }

      bytes = buffer.subarray(byteOffset, byteOffset + byteLength)
      source = 'buffer-view'
    } else {
      const rawUri =
        definition.uri === undefined ? undefined : asString(definition.uri)
      if (definition.uri !== undefined && rawUri === null) {
        errors.push(
          issue('invalid-resource', 'Image URI is not a string.', {
            path: `${path}.uri`,
          }),
        )
        continue
      }
      if (rawUri === undefined) {
        errors.push(
          issue('missing-resource', 'Image has no URI or bufferView.', {
            path,
          }),
        )
        continue
      }

      const classified = classifyResourceUri(
        rawUri,
        'image',
        `${path}.uri`,
        errors,
      )
      if (classified === null) {
        continue
      }

      if (classified.kind === 'data') {
        bytes = classified.bytes
        mimeType = classified.mimeType
        source = 'data-uri'
      } else {
        uri = classified.path
        extension = fileExtension(basename(classified.path))
        const entry = resolveSelectedFile(
          indexOfFiles,
          classified.path,
          `${path}.uri`,
          errors,
        )
        if (entry === null) {
          continue
        }

        const fileBytes = await readFileBytes(
          entry,
          limits,
          cache,
          `${path}.uri`,
          errors,
        )
        if (fileBytes === null) {
          continue
        }

        bytes = fileBytes
        source = 'file'
        mimeType =
          (entry.file.type && entry.file.type.trim().length > 0
            ? entry.file.type
            : extension === '.png'
              ? 'image/png'
              : 'image/jpeg')
        externalResource = {
          uri: classified.raw,
          path: classified.path,
          bytes: fileBytes,
          mimeType,
        }
      }
    }

    if (bytes === null || source === null) {
      continue
    }

    if (bytes.byteLength > limits.maxFileBytes) {
      errors.push(
        issue(
          'limit-exceeded',
          `Image data is ${formatBytes(bytes.byteLength)}; the per-file limit is ${formatBytes(limits.maxFileBytes)}.`,
          { path },
        ),
      )
      continue
    }

    const info = inspectImage(
      bytes,
      mimeType,
      extension,
      path,
      limits,
      errors,
    )
    if (info === null) {
      continue
    }

    const metadataMimeType =
      info.format === 'png' ? 'image/png' : 'image/jpeg'
    metadata.push({
      index,
      name: asString(definition.name) ?? `Image ${index}`,
      uri: source === 'file' ? uri : null,
      mimeType: metadataMimeType,
      width: info.width,
      height: info.height,
      source,
      bytes,
    })
    if (externalResource !== null) {
      external.push(externalResource)
    }
  }

  return { metadata, external }
}

interface TextureInfoDetails {
  textureIndex: number | null
  imageIndex: number | null
  /** Omitted texCoord → 0; valid → value; present-but-invalid → null. */
  texCoord: number | null
  hasTextureTransform: boolean
}

function readTextureInfoDetails(
  json: JsonObject,
  textureInfo: unknown,
): TextureInfoDetails {
  if (!isRecord(textureInfo)) {
    return {
      textureIndex: null,
      imageIndex: null,
      texCoord: 0,
      hasTextureTransform: false,
    }
  }

  const texCoord =
    textureInfo.texCoord === undefined
      ? 0
      : asNonNegativeInteger(textureInfo.texCoord)
  const hasTextureTransform =
    isRecord(textureInfo.extensions) &&
    textureInfo.extensions.KHR_texture_transform !== undefined

  const textureIndex = asNonNegativeInteger(textureInfo.index)
  if (textureIndex === null) {
    return { textureIndex: null, imageIndex: null, texCoord, hasTextureTransform }
  }

  const textures = asArray(json.textures)
  const texture = textures[textureIndex]
  const imageIndex = isRecord(texture)
    ? asNonNegativeInteger(texture.source)
    : null
  return { textureIndex, imageIndex, texCoord, hasTextureTransform }
}

/** Valid emissiveFactor triple (3 finite components in [0,1]), else null. */
export function parseEmissiveFactor(
  value: unknown,
): readonly [number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 3) {
    return null
  }
  const components = value.map((entry) =>
    typeof entry === 'number' && Number.isFinite(entry) && entry >= 0 && entry <= 1
      ? entry
      : null,
  )
  if (components.some((entry) => entry === null)) {
    return null
  }
  return components as [number, number, number]
}

/**
 * KHR_materials_emissive_strength inverse (M06): finite nonnegative
 * strength clamped to the record range [0, 32]; absent/invalid → 1.
 */
export function parseEmissiveStrength(material: JsonObject): number {
  const extensions = isRecord(material.extensions)
    ? material.extensions
    : undefined
  const strengthExtension = extensions?.KHR_materials_emissive_strength
  const raw = isRecord(strengthExtension)
    ? strengthExtension.emissiveStrength
    : undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return 1
  }
  return Math.min(32, raw)
}

function readMaterials(
  json: JsonObject,
  images: readonly GltfSourceImageMetadata[],
): GltfSourceMaterialMetadata[] {
  const materials = asArray(json.materials)
  const imagesByIndex = new Map(images.map((image) => [image.index, image]))

  return materials.map((value, index) => {
    const material = isRecord(value) ? value : {}
    const pbr = isRecord(material.pbrMetallicRoughness)
      ? material.pbrMetallicRoughness
      : {}

    const factor = asArray(pbr.baseColorFactor)
    const baseColorFactor: [number, number, number, number] = [
      asFiniteNumber(factor[0]) ?? 1,
      asFiniteNumber(factor[1]) ?? 1,
      asFiniteNumber(factor[2]) ?? 1,
      asFiniteNumber(factor[3]) ?? 1,
    ]

    const base = readTextureInfoDetails(json, pbr.baseColorTexture)
    const baseImage =
      base.imageIndex === null
        ? null
        : imagesByIndex.get(base.imageIndex) ?? null

    const normal = readTextureInfoDetails(json, material.normalTexture)
    const normalImage =
      normal.imageIndex === null
        ? null
        : imagesByIndex.get(normal.imageIndex) ?? null
    const normalScaleResolution =
      material.normalTexture === undefined
        ? null
        : resolveGltfNormalScale(
            isRecord(material.normalTexture)
              ? material.normalTexture.scale
              : undefined,
          )

    const textureSlots: string[] = []
    if (pbr.baseColorTexture !== undefined) textureSlots.push('baseColor')
    if (pbr.metallicRoughnessTexture !== undefined) {
      textureSlots.push('metallicRoughness')
    }
    if (material.normalTexture !== undefined) textureSlots.push('normal')
    if (material.occlusionTexture !== undefined) textureSlots.push('occlusion')
    if (material.emissiveTexture !== undefined) textureSlots.push('emissive')

    const alphaModeValue = asString(material.alphaMode)
    const alphaModeExplicit =
      alphaModeValue === 'OPAQUE' || alphaModeValue === 'MASK' || alphaModeValue === 'BLEND'
    const alphaMode = alphaModeExplicit ? alphaModeValue : 'OPAQUE'
    const alphaCutoffExplicit =
      typeof material.alphaCutoff === 'number' &&
      Number.isFinite(material.alphaCutoff) &&
      material.alphaCutoff >= 0

    return {
      index,
      name: asString(material.name) ?? `Material ${index}`,
      authoredName: asString(material.name) ?? null,
      baseColorFactor,
      baseColorTextureIndex: base.textureIndex,
      baseColorImageIndex: base.imageIndex,
      baseColorImageUri: baseImage?.uri ?? null,
      alphaMode,
      alphaModeExplicit,
      alphaCutoffExplicit,
      alphaCutoff: alphaCutoffExplicit
        ? (material.alphaCutoff as number)
        : 0.5,
      emissiveFactor: parseEmissiveFactor(material.emissiveFactor),
      emissiveStrength: parseEmissiveStrength(material),
      doubleSided: material.doubleSided === true,
      unlit:
        isRecord(material.extensions) &&
        material.extensions.KHR_materials_unlit !== undefined,
      metallicFactor: asFiniteNumber(pbr.metallicFactor) ?? 1,
      roughnessFactor: asFiniteNumber(pbr.roughnessFactor) ?? 1,
      textureSlots,
      normalTextureIndex: normal.textureIndex,
      normalImageIndex: normal.imageIndex,
      normalImage,
      normalScale:
        normalScaleResolution === null ? null : normalScaleResolution.strength,
      normalScaleExplicit: normalScaleResolution?.explicit ?? false,
      normalScaleClamped:
        normalScaleResolution === null
          ? false
          : normalScaleResolution.clamped || normalScaleResolution.invalid,
      normalScaleInvalid: normalScaleResolution?.invalid ?? false,
      baseColorTexCoord: base.texCoord,
      normalTexCoord: normal.texCoord,
      baseColorHasTextureTransform: base.hasTextureTransform,
      normalHasTextureTransform: normal.hasTextureTransform,
    }
  })
}

function createSourceMetadata(
  fileName: string,
  format: GltfImportFormat,
  version: string,
  json: JsonObject,
  geometry: GeometryMetrics,
  buffers: readonly GltfSourceBufferMetadata[],
  images: readonly GltfSourceImageMetadata[],
): GltfSourceMetadata {
  const sceneIndex = asNonNegativeInteger(json.scene)
  const nodeExtras = new Map<number, unknown>()
  asArray(json.nodes).forEach((node, index) => {
    if (
      typeof node === 'object' &&
      node !== null &&
      'extras' in node &&
      (node as { extras?: unknown }).extras !== undefined
    ) {
      nodeExtras.set(index, (node as { extras?: unknown }).extras)
    }
  })
  return {
    fileName,
    format,
    assetVersion: version,
    generator: asString(json.asset.generator),
    defaultScene: sceneIndex,
    sceneCount: asArray(json.scenes).length,
    nodeCount: asArray(json.nodes).length,
    meshCount: asArray(json.meshes).length,
    materialCount: asArray(json.materials).length,
    vertexCount: geometry.vertices,
    triangleCount: geometry.triangles,
    materials: readMaterials(json, images),
    images,
    buffers,
    ...(typeof json.asset === 'object' &&
    json.asset !== null &&
    'extras' in json.asset &&
    (json.asset as { extras?: unknown }).extras !== undefined
      ? { assetExtras: (json.asset as { extras?: unknown }).extras }
      : {}),
    ...(nodeExtras.size > 0 ? { nodeExtras } : {}),
  }
}

function createResourceUrls(
  external: readonly ExternalResource[],
): { urls: Map<string, string>; revoke: () => void } {
  const urls = new Map<string, string>()
  const created: string[] = []

  for (const resource of external) {
    if (urls.has(resource.uri)) {
      continue
    }
    const url = createLocalUrl(resource.bytes, resource.mimeType)
    urls.set(resource.uri, url)
    if (url.startsWith('blob:')) {
      created.push(url)
    }
  }

  let disposed = false
  return {
    urls,
    revoke: () => {
      if (disposed) {
        return
      }
      disposed = true
      for (const url of created) {
        URL.revokeObjectURL(url)
      }
    },
  }
}

function createLocalUrl(bytes: Uint8Array, mimeType: string): string {
  if (
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  ) {
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    return URL.createObjectURL(new Blob([copy], { type: mimeType }))
  }
  return `data:${mimeType};base64,${encodeBase64(bytes)}`
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.byteLength; offset += chunk) {
    const slice = bytes.subarray(offset, offset + chunk)
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

/**
 * Validate a browser selection and prepare local resources without invoking
 * GLTFLoader. Callers that only need validation can stop here and dispose.
 */
export async function prepareGltfImport(
  files: readonly GltfImportFile[],
  options: GltfPrepareOptions = {},
): Promise<GltfImportPreparationResult> {
  const limits: GltfImportLimits = {
    ...DEFAULT_GLTF_IMPORT_LIMITS,
    ...options.limits,
  }
  const errors: GltfImportIssue[] = []
  const warnings: GltfImportWarning[] = []

  if (files.length === 0) {
    return {
      ok: false,
      errors: [
        issue(
          'no-files',
          'Select one .glb or .gltf model and its companion .bin/image files.',
        ),
      ],
    }
  }

  const entries: SelectedFileEntry[] = []
  for (let index = 0; index < files.length; index += 1) {
    const entry = selectedFileEntry(files[index], index)
    if ('code' in entry) {
      errors.push(entry)
    } else {
      entries.push(entry)
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }

  const mains = entries.filter((entry) =>
    MAIN_EXTENSIONS.has(entry.extension),
  )
  if (mains.length === 0) {
    return {
      ok: false,
      errors: [
        issue(
          'no-main-file',
          'The selection must include one .glb or .gltf model file.',
        ),
      ],
    }
  }
  if (mains.length > 1) {
    return {
      ok: false,
      errors: [
        issue(
          'multiple-main-files',
          `Select only one model file; found ${mains.map((entry) => entry.name).join(', ')}.`,
        ),
      ],
    }
  }

  const main = mains[0]
  for (const entry of entries) {
    if (entry === main) {
      continue
    }
    if (!COMPANION_EXTENSIONS.has(entry.extension)) {
      errors.push(
        issue(
          'unsupported-file',
          `"${entry.name}" is not a supported companion. Select only .bin, .png, .jpg, or .jpeg files with the model.`,
          { resource: entry.name },
        ),
      )
    }
  }

  const byLowerKey = new Map<string, SelectedFileEntry[]>()
  for (const entry of entries) {
    addIndexEntry(byLowerKey, entry.lowerKey, entry)
  }
  for (const group of byLowerKey.values()) {
    if (group.length > 1) {
      errors.push(
        issue(
          'duplicate-file-name',
          `More than one selected file is named "${group[0].name}". Keep one copy of each companion file.`,
          { resource: group[0].name },
        ),
      )
    }
  }

  let totalBytes = 0
  for (const entry of entries) {
    if (!Number.isFinite(entry.file.size) || entry.file.size < 0) {
      errors.push(
        issue(
          'unreadable-file',
          `"${entry.name}" does not report a usable file size.`,
          { resource: entry.name },
        ),
      )
      continue
    }
    totalBytes += entry.file.size
    if (entry.file.size > limits.maxFileBytes) {
      errors.push(
        issue(
          'file-too-large',
          `"${entry.name}" is ${formatBytes(entry.file.size)}; the per-file limit is ${formatBytes(limits.maxFileBytes)}.`,
          { resource: entry.name },
        ),
      )
    }
  }
  if (totalBytes > limits.maxTotalBytes) {
    errors.push(
      issue(
        'total-too-large',
        `The selection is ${formatBytes(totalBytes)}; the combined limit is ${formatBytes(limits.maxTotalBytes)}.`,
      ),
    )
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }

  let mainBytes: Uint8Array
  try {
    mainBytes = new Uint8Array(await main.file.arrayBuffer())
  } catch (error) {
    return {
      ok: false,
      errors: [
        issue(
          'unreadable-file',
          `Could not read "${main.name}": ${describeError(error)}`,
          { resource: main.name },
        ),
      ],
    }
  }

  if (mainBytes.byteLength > limits.maxFileBytes) {
    return {
      ok: false,
      errors: [
        issue(
          'file-too-large',
          `"${main.name}" is ${formatBytes(mainBytes.byteLength)}; the per-file limit is ${formatBytes(limits.maxFileBytes)}.`,
          { resource: main.name },
        ),
      ],
    }
  }

  let parsed: ParsedMainFile
  try {
    parsed =
      main.extension === '.glb'
        ? parseGlb(mainBytes)
        : parseGltf(decodeJsonText(mainBytes))
  } catch (error) {
    return {
      ok: false,
      errors: [
        issue(
          'invalid-main-file',
          `${main.name}: ${describeError(error)}`,
          { resource: main.name },
        ),
      ],
    }
  }

  const version = validateAsset(parsed.json)
  if (typeof version !== 'string') {
    return { ok: false, errors: [version] }
  }

  scanExtensions(parsed.json, errors, warnings)
  scanConversionFeatures(parsed.json, errors, warnings)
  const geometry = collectGeometryMetrics(parsed.json, limits, errors)

  const fileIndex = buildFileIndex(entries)
  const fileCache = new Map<SelectedFileEntry, Uint8Array>()
  const buffers = await readBuffers(
    parsed.json,
    parsed,
    limits,
    fileIndex,
    fileCache,
    errors,
  )
  const images = await readImages(
    parsed.json,
    buffers.data,
    limits,
    fileIndex,
    fileCache,
    errors,
  )

  const referenced = new Set<SelectedFileEntry>()
  for (const resource of [...buffers.external, ...images.external]) {
    const entry = resolveSelectedFile(
      fileIndex,
      resource.path,
      'resources',
      [],
    )
    if (entry !== null) {
      referenced.add(entry)
    }
  }
  for (const entry of entries) {
    if (entry === main || referenced.has(entry)) {
      continue
    }
    warnings.push(
      warning(
        'unused-companion',
        `"${entry.name}" is not referenced by the model and will be ignored.`,
        entry.path,
      ),
    )
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }

  const resource = createResourceUrls([
    ...buffers.external,
    ...images.external,
  ])
  const metadata = createSourceMetadata(
    main.name,
    main.extension === '.glb' ? 'glb' : 'gltf',
    version,
    parsed.json,
    geometry,
    buffers.metadata,
    images.metadata,
  )
  const parserInput: ArrayBuffer | string =
    main.extension === '.glb'
      ? copyArrayBuffer(mainBytes)
      : parsed.jsonText ?? decodeJsonText(mainBytes)

  return {
    ok: true,
    preparation: {
      fileName: main.name,
      format: main.extension === '.glb' ? 'glb' : 'gltf',
      metadata,
      warnings,
      parserInput,
      resourceUrls: resource.urls,
      dispose: resource.revoke,
    },
  }
}

class LocalProgressEvent {
  readonly type: string
  readonly lengthComputable: boolean
  readonly loaded: number
  readonly total: number

  constructor(
    type: string,
    init: { lengthComputable?: boolean; loaded?: number; total?: number } = {},
  ) {
    this.type = type
    this.lengthComputable = init.lengthComputable ?? false
    this.loaded = init.loaded ?? 0
    this.total = init.total ?? 0
  }
}

/**
 * GLTFLoader is written for a browser. Its FileLoader constructs
 * `ProgressEvent` while streaming local Blob URLs, and its image path reads
 * `self.URL`. Test runners and other non-DOM hosts lack both, so supply the
 * minimal browser globals the loader expects without changing browser output.
 */
function ensureLoaderEnvironment(): void {
  const runtime = globalThis as unknown as {
    ProgressEvent?: unknown
    self?: unknown
  }
  if (typeof runtime.ProgressEvent === 'undefined') {
    runtime.ProgressEvent = LocalProgressEvent
  }
  if (typeof runtime.self === 'undefined') {
    runtime.self = globalThis
  }
}

/**
 * GLTFLoader keeps node associations only for whichever scene finished last
 * when several scenes load in parallel. Rebuild every node, mesh, and primitive
 * association from the parser's node cache so conversion can rely on source
 * material, mesh, and hierarchy boundaries even when extra scenes are dropped.
 */
async function restoreSceneAssociations(
  parser: GltfParserAssociations | undefined,
): Promise<Map<object, GltfSceneAssociation>> {
  const associations = new Map<object, GltfSceneAssociation>()
  for (const [object, association] of parser?.associations ?? []) {
    associations.set(object, association)
  }

  const nodeCache = parser?.nodeCache
  const nodesJson = parser?.json?.nodes
  if (nodeCache === undefined || nodesJson === undefined) {
    return associations
  }

  const objects = new Map<number, Object3D>()
  for (const [key, promise] of Object.entries(nodeCache)) {
    const index = Number(key)
    if (!Number.isInteger(index) || index < 0) {
      continue
    }
    try {
      objects.set(index, await promise)
    } catch {
      // A failed node is reported by the loader itself; leave it out.
    }
  }

  for (const [index, object] of objects) {
    const nodeDef = nodesJson[index]
    const existing = associations.get(object) ?? {}
    const association: GltfSceneAssociation = {
      ...existing,
      nodes: index,
    }
    if (nodeDef?.mesh === undefined) {
      associations.set(object, association)
      continue
    }

    association.meshes = nodeDef.mesh
    const primitiveCount =
      parser?.json?.meshes?.[nodeDef.mesh]?.primitives?.length ?? 1
    if (primitiveCount === 1) {
      association.primitives = 0
      associations.set(object, association)
      continue
    }

    const childObjects = new Set<Object3D>()
    for (const childIndex of nodeDef.children ?? []) {
      const child = objects.get(childIndex)
      if (child !== undefined) {
        childObjects.add(child)
      }
    }
    let primitiveIndex = 0
    for (const child of object.children) {
      if (
        (child as Mesh).isMesh !== true ||
        childObjects.has(child)
      ) {
        continue
      }
      associations.set(child, {
        ...(associations.get(child) ?? {}),
        meshes: nodeDef.mesh,
        primitives: primitiveIndex,
      })
      primitiveIndex += 1
    }
    associations.set(object, association)
  }

  return associations
}

/**
 * Load a prepared local selection. Validation failures never reach GLTFLoader.
 * Every external URI is mapped to a Blob URL; unknown URLs resolve to an empty
 * local data URL, so a loader reference cannot trigger a network request.
 */
export async function loadPreparedGltfImport(
  preparation: GltfImportPreparation,
  options: GltfLoadOptions = {},
): Promise<GltfImportResult> {
  ensureLoaderEnvironment()
  const manager = new LoadingManager()
  manager.setURLModifier((url: string): string => {
    const local = preparation.resourceUrls.get(url)
    if (local !== undefined) {
      return local
    }
    if (/^(data|blob):/i.test(url)) {
      return url
    }
    return BLOCKED_RESOURCE_URL
  })

  let gltf: Pick<GLTF, 'scene' | 'scenes' | 'animations'> & {
    parser?: GltfParserAssociations
  }
  try {
    const loader =
      options.loaderFactory === undefined
        ? new GLTFLoader(manager)
        : options.loaderFactory(manager)
    gltf = await loader.parseAsync(preparation.parserInput, '')
  } catch (error) {
    preparation.dispose()
    return {
      ok: false,
      errors: [
        issue(
          'load-failed',
          `The model passed intake but GLTFLoader could not decode it: ${describeError(error)}`,
          { resource: preparation.fileName },
        ),
      ],
    }
  }

  if (gltf.scene === undefined || gltf.scene === null) {
    preparation.dispose()
    return {
      ok: false,
      errors: [
        issue(
          'load-failed',
          'GLTFLoader returned no scene for this model.',
          { resource: preparation.fileName },
        ),
      ],
    }
  }

  let disposed = false
  const associations = await restoreSceneAssociations(gltf.parser)
  return {
    ok: true,
    scene: gltf.scene,
    scenes: gltf.scenes ?? [gltf.scene],
    animations: gltf.animations ?? [],
    metadata: preparation.metadata,
    warnings: preparation.warnings,
    associations,
    dispose: () => {
      if (disposed) {
        return
      }
      disposed = true
      disposeGltfScene(gltf.scene)
      preparation.dispose()
    },
  }
}

/** Validate and load a browser file selection in one call. */
export async function importGltfFiles(
  files: readonly GltfImportFile[],
  options: GltfImportOptions = {},
): Promise<GltfImportResult> {
  const prepared = await prepareGltfImport(files, options)
  if (!prepared.ok) {
    return prepared
  }
  return loadPreparedGltfImport(prepared.preparation, options)
}

/** Release every geometry, material, and texture reachable from a scene. */
export function disposeGltfScene(root: Object3D): void {
  const geometries = new Set<BufferGeometry>()
  const materials = new Set<Material>()
  const textures = new Set<Texture>()

  root.traverse((object) => {
    const mesh = object as Mesh
    if (mesh.geometry !== undefined && mesh.geometry !== null) {
      geometries.add(mesh.geometry)
    }

    const material = mesh.material
    if (Array.isArray(material)) {
      for (const entry of material) {
        if (entry !== undefined && entry !== null) {
          materials.add(entry)
        }
      }
    } else if (material !== undefined && material !== null) {
      materials.add(material)
    }
  })

  for (const material of materials) {
    const values = Object.values(
      material as unknown as Record<string, unknown>,
    )
    for (const value of values) {
      if (
        value !== null &&
        typeof value === 'object' &&
        (value as Texture).isTexture === true
      ) {
        textures.add(value as Texture)
      }
    }
  }

  for (const texture of textures) {
    texture.dispose()
  }
  for (const material of materials) {
    material.dispose()
  }
  for (const geometry of geometries) {
    geometry.dispose()
  }
}
