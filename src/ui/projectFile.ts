/**
 * Thin browser file adapter for `.lowpoly` projects.
 *
 * The archive codec owns format validation; this module only moves bytes
 * between the browser's file picker/download APIs and the codec. Opening
 * always decodes the whole payload before the caller replaces the live
 * session, so a damaged file can never partially replace an open project.
 */

import type { ProjectDocument } from '../editor/document'
import { encodeProjectArchive } from '../storage/projectArchive'
import {
  decodeProjectArchiveAsync,
  encodeProjectArchiveAsync,
  type DecodeProjectArchiveAsyncOptions,
  type EncodeProjectArchiveAsyncOptions,
} from '../storage/projectArchiveWorker'

export const PROJECT_FILE_EXTENSION = '.lowpoly'

const INVALID_FILENAME_CHARACTERS = /[\\/:*?"<>|\u0000-\u001f]+/g

/** Build a safe download name from a display name and file extension. */
export function downloadFileName(
  projectName: string,
  extension: string,
): string {
  const base = projectName
    .trim()
    .replace(INVALID_FILENAME_CHARACTERS, '-')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .slice(0, 80)
    .trim()

  return `${base.length > 0 ? base : 'project'}${extension}`
}

/** Build a safe download name from the project's display name. */
export function projectFileName(projectName: string): string {
  return downloadFileName(projectName, PROJECT_FILE_EXTENSION)
}

export interface EncodedProjectFile {
  filename: string
  bytes: Uint8Array
}

/** Encode a project for download without touching browser state. */
export function encodeProjectFile(
  project: ProjectDocument,
): EncodedProjectFile {
  return {
    filename: projectFileName(project.name),
    bytes: encodeProjectArchive(project),
  }
}

export type EncodeProjectFileAsyncOptions = EncodeProjectArchiveAsyncOptions

/**
 * Encode a project for download in the archive worker. The filename is
 * pinned before awaiting so edits or replacement during encoding cannot
 * change the computed download name.
 */
export async function encodeProjectFileAsync(
  project: ProjectDocument,
  options: EncodeProjectFileAsyncOptions = {},
): Promise<EncodedProjectFile> {
  const filename = projectFileName(project.name)
  const bytes = await encodeProjectArchiveAsync(project, options)
  return { filename, bytes }
}

export interface SaveProjectFileAsyncOptions
  extends EncodeProjectFileAsyncOptions {
  /**
   * Rechecked synchronously immediately before the browser download is
   * dispatched; returning false suppresses the write (project replacement).
   */
  canDispatch?: () => boolean
}

function dispatchEncodedProjectFile(encoded: EncodedProjectFile): void {
  const payload = encoded.bytes.slice()
  const url = URL.createObjectURL(
    new Blob([payload.buffer], { type: 'application/zip' }),
  )
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = encoded.filename
  anchor.rel = 'noopener'
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}

/** Save a project as a `.lowpoly` download using the synchronous codec. */
export function saveProjectFile(project: ProjectDocument): EncodedProjectFile {
  const encoded = encodeProjectFile(project)
  dispatchEncodedProjectFile(encoded)
  return encoded
}

/**
 * Encode off the UI thread and start the browser download. Returns `null`
 * when the dispatch guard observed a replaced project, so no old write is
 * started against the new project.
 */
export async function saveProjectFileAsync(
  project: ProjectDocument,
  options: SaveProjectFileAsyncOptions = {},
): Promise<EncodedProjectFile | null> {
  const { canDispatch, ...encodeOptions } = options
  const encoded = await encodeProjectFileAsync(project, encodeOptions)
  if (canDispatch !== undefined && !canDispatch()) {
    return null
  }
  dispatchEncodedProjectFile(encoded)
  return encoded
}

export interface OpenedProjectFile {
  filename: string
  document: ProjectDocument
}

export type OpenProjectFileOptions = DecodeProjectArchiveAsyncOptions

/**
 * Decode archive bytes already in memory off the UI thread. Desktop and MCP
 * hosts use this to avoid a File/Blob copy round trip. Rejects with the
 * codec's `ProjectArchiveError` when the payload is not a valid project.
 */
export async function openProjectFileBytes(
  bytes: Uint8Array,
  filename: string,
  options: OpenProjectFileOptions = {},
): Promise<OpenedProjectFile> {
  return {
    filename,
    document: await decodeProjectArchiveAsync(bytes, options),
  }
}

/**
 * Read and fully decode a picked file. Rejects with the codec's
 * `ProjectArchiveError` when the payload is not a valid project. Decoding
 * runs in the bundled archive worker so a large project never blocks the
 * UI thread; the file bytes are transferred to the worker without a copy.
 */
export async function openProjectFile(
  file: File | Blob,
  options: OpenProjectFileOptions = {},
): Promise<OpenedProjectFile> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  return openProjectFileBytes(
    bytes,
    file instanceof File ? file.name : projectFileName('project'),
    options,
  )
}
