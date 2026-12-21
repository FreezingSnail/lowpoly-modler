/**
 * Desktop byte I/O for projects and GLB exports.
 *
 * The Tauri commands own the native user-selected dialog and the matching
 * read/write. This adapter reuses the canonical archive encoder/decoder and
 * GLB exporter; it only changes where the bytes come from and go to.
 */

import { invoke } from '@tauri-apps/api/core'
import type { ProjectDocument } from '../editor/document'
import { exportProjectGlb } from '../export/exportGlb'
import type { ExportProjectGlbOptions } from '../export/sharedRigExport'
import type { EncodeProjectArchiveAsyncOptions } from '../storage/projectArchiveWorker'
import {
  encodeProjectFileAsync,
  openProjectFileBytes,
  type EncodedProjectFile,
  type OpenedProjectFile,
  type OpenProjectFileOptions,
} from '../ui/projectFile'
import { glbFileName, type ExportedGlbFile } from '../ui/exportFile'
import { spriteSheetFileName } from '../ui/spriteSheetFile'

// Read responses stay on this JSON shape for A9: profiling measured archive
// decode as dominant on open (see evidence/lowpoly-modler-a8h.9/output.md);
// writes use raw request bodies and bounded headers below.
interface PickedProjectFile {
  pendingToken?: string
  filename: string
  bytes: number[]
}

const DISPLAY_NAME_HEADER = 'x-lowpoly-display-name'
const DESTINATION_TOKEN_HEADER = 'x-lowpoly-destination-token'
const MAX_DISPLAY_NAME_BYTES = 1024
const INVALID_DISPLAY_NAME_CHARACTERS = /[\\/:*?"<>|\u0000-\u001f\u007f-\u009f]/
const DESTINATION_TOKEN_PATTERN = /^[1-9][0-9]{0,19}$/

function invokeError(cause: unknown, fallback: string): Error {
  if (typeof cause === 'string' && cause.trim().length > 0) {
    return new Error(cause)
  }
  if (cause instanceof Error) {
    return cause
  }
  return new Error(fallback)
}

/**
 * Validate and percent-encode a bounded display-name header. Tauri request
 * headers are ASCII: percent-encoded UTF-8 keeps Unicode names intact while
 * Rust decodes and rejects escapes, controls, path characters and excess
 * length independently.
 */
function displayNameHeaderMetadata(name: string): Record<string, string> {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error(
      'Could not use the suggested file name: the display name is empty',
    )
  }
  if (name === '.' || name === '..') {
    throw new Error(
      'Could not use the suggested file name: the display name is not a file name',
    )
  }
  if (INVALID_DISPLAY_NAME_CHARACTERS.test(name)) {
    throw new Error(
      'Could not use the suggested file name: the display name contains control or path characters',
    )
  }
  if (new TextEncoder().encode(name).byteLength > MAX_DISPLAY_NAME_BYTES) {
    throw new Error(
      'Could not use the suggested file name: the display name is too long',
    )
  }
  let encoded: string
  try {
    encoded = encodeURIComponent(name)
  } catch {
    throw new Error(
      'Could not use the suggested file name: the display name is not valid Unicode',
    )
  }
  return { [DISPLAY_NAME_HEADER]: encoded }
}

/**
 * Send one already-encoded buffer as the raw Tauri request body. Tauri sends
 * Uint8Array/ArrayBuffer payloads as application/octet-stream without turning
 * them into a JSON number array; bounded metadata travels in request headers.
 */
function invokeRawWrite<T>(
  command: string,
  bytes: Uint8Array | ArrayBuffer,
  headers: Record<string, string>,
): Promise<T> {
  return invoke<T>(command, bytes, { headers })
}

async function activeProjectDestinationToken(): Promise<string | null> {
  let token: string | null
  try {
    token = await invoke<string | null>('active_project_file_token')
  } catch (cause) {
    throw invokeError(cause, 'Could not check the active project file')
  }
  if (token === null) {
    return null
  }
  if (typeof token !== 'string' || !DESTINATION_TOKEN_PATTERN.test(token)) {
    throw new Error(
      'Could not check the active project file: invalid destination token metadata',
    )
  }
  return token
}

/** Show the native open dialog and decode the selected project. */
export async function openProjectFileDesktop(
  options: OpenProjectFileOptions = {},
): Promise<(OpenedProjectFile & { pendingToken?: string }) | null> {
  let picked: PickedProjectFile | null
  try {
    picked = await invoke<PickedProjectFile | null>('open_project_file', { stage: true })
  } catch (cause) {
    throw invokeError(cause, 'Could not open project file')
  }

  if (picked === null) {
    return null
  }

  // The native command hands us only the bytes and display name; decode them
  // directly (off the UI thread) instead of wrapping them in a File/Blob and
  // copying through arrayBuffer() again.
  const opened = await openProjectFileBytes(
    Uint8Array.from(picked.bytes),
    picked.filename,
    options,
  )
  return { ...opened, pendingToken: picked.pendingToken }
}

/** Activate only after the lifecycle accepts a validated UI open. */
export async function activateProjectFileDesktop(token: string): Promise<void> {
  await invoke('activate_project_file', { token })
}

/**
 * Show the native PNG picker and return the picked file's display name
 * and raw bytes without decoding them (the MCP `assign_normal_map`
 * picker hook). The picked file never becomes the active project
 * destination. `null` means the user canceled.
 */
export async function pickNormalMapPngDesktop(): Promise<{
  filename: string
  bytes: Uint8Array
} | null> {
  let picked: PickedProjectFile | null
  try {
    picked = await invoke<PickedProjectFile | null>('open_png_file')
  } catch (cause) {
    throw invokeError(cause, 'Could not open PNG file')
  }
  if (picked === null) {
    return null
  }
  return { filename: picked.filename, bytes: Uint8Array.from(picked.bytes) }
}

export interface SaveProjectFileDesktopOptions
  extends EncodeProjectArchiveAsyncOptions {
  /**
   * Rechecked synchronously immediately before the native write command is
   * dispatched; returning false suppresses the write (project replaced).
   */
  canDispatch?: () => boolean
}

/** UI Save prompts once. MCP saves still require an authorized destination. */
export async function saveCurrentProjectDesktop(
  project: ProjectDocument,
  options: SaveProjectFileDesktopOptions = {},
): Promise<EncodedProjectFile | null> {
  const token = await activeProjectDestinationToken()
  if (options.canDispatch && !options.canDispatch()) return null
  if (token === null) return saveProjectFileDesktop(project, options)
  const { canDispatch, ...encodeOptions } = options
  const encoded = await encodeProjectFileAsync(project, encodeOptions)
  if (canDispatch && !canDispatch()) return null
  return writeActiveProject(encoded, token)
}

/** Encode the project and let the native save dialog write it. */
export async function saveProjectFileDesktop(
  project: ProjectDocument,
  options: SaveProjectFileDesktopOptions = {},
): Promise<EncodedProjectFile | null> {
  const { canDispatch, ...encodeOptions } = options
  const encoded = await encodeProjectFileAsync(project, encodeOptions)
  if (canDispatch !== undefined && !canDispatch()) {
    return null
  }
  const headers = displayNameHeaderMetadata(encoded.filename)
  let savedName: string | null
  try {
    savedName = await invokeRawWrite<string | null>(
      'save_project_file',
      encoded.bytes,
      headers,
    )
  } catch (cause) {
    throw invokeError(cause, 'Could not save project file')
  }

  return savedName === null ? null : { ...encoded, filename: savedName }
}

/**
 * Encode the project and write it to the active authorized destination
 * (the file opened or last dialog-saved in this process) without showing
 * a dialog. Returns `null` when no destination exists; the filename is
 * the destination's display name only — the path never reaches the
 * webview. Write failures propagate with their messages intact.
 */
export async function saveActiveProjectFileDesktop(
  project: ProjectDocument,
  options: SaveProjectFileDesktopOptions = {},
): Promise<EncodedProjectFile | null> {
  const { canDispatch, ...encodeOptions } = options
  const encoded = await encodeProjectFileAsync(project, encodeOptions)
  if (canDispatch !== undefined && !canDispatch()) {
    return null
  }
  // Capture the Rust-side destination token after encoding. The write command
  // rechecks it atomically, so a stalled save cannot target a replaced
  // project's destination (which never crosses to the webview).
  const token = await activeProjectDestinationToken()
  if (token === null) {
    return null
  }
  if (canDispatch !== undefined && !canDispatch()) {
    return null
  }
  return writeActiveProject(encoded, token)
}

async function writeActiveProject(
  encoded: EncodedProjectFile,
  token: string,
): Promise<EncodedProjectFile | null> {
  let savedName: string | null
  try {
    savedName = await invokeRawWrite<string | null>(
      'save_active_project_file',
      encoded.bytes,
      { [DESTINATION_TOKEN_HEADER]: token },
    )
  } catch (cause) {
    throw invokeError(cause, 'Could not save project file')
  }

  return savedName === null ? null : { ...encoded, filename: savedName }
}

/** Whether an authorized active project destination exists (path-free). */
export async function hasActiveProjectFileDesktop(): Promise<boolean> {
  try {
    return await invoke<boolean>('has_active_project_file')
  } catch (cause) {
    throw invokeError(cause, 'Could not check the active project file')
  }
}

/** Only a project open stages a destination. Components are read-only. */
export async function pickProjectFileBytesDesktop(stage = true): Promise<{
  bytes: Uint8Array
  pendingToken?: string
} | null> {
  let picked: PickedProjectFile | null
  try {
    picked = await invoke<PickedProjectFile | null>('open_project_file', { stage })
  } catch (cause) {
    throw invokeError(cause, 'Could not open project file')
  }
  if (picked === null) {
    return null
  }
  return { bytes: Uint8Array.from(picked.bytes), pendingToken: picked.pendingToken }
}

/**
 * Restore the previous native dialog destination. Staged opens leave the
 * active destination untouched until commit and do not need this fallback.
 * No path crosses to the webview.
 */
export async function restoreActiveProjectFileDesktop(): Promise<void> {
  try {
    await invoke('restore_active_project_file')
  } catch (cause) {
    throw invokeError(cause, 'Could not restore the active project file')
  }
}

/** Forget the active project destination (a fresh New project). */
export async function clearActiveProjectFileDesktop(): Promise<void> {
  try {
    await invoke('clear_active_project_file')
  } catch (cause) {
    throw invokeError(cause, 'Could not clear the active project file')
  }
}

/**
 * Export GLB bytes and let the native save dialog write them.
 *
 * `options` selects one of the three GLB shapes (bundled default, model
 * only, or an animation library with `clipIds`) and is forwarded unchanged
 * to the shared exporter — the same validation and bytes as the browser
 * download path in `ui/exportFile.ts`. The exporter runs before the native
 * dialog opens, so a rejected export never prompts for a destination.
 * Cancelling the dialog returns `null`; exporter and native write failures
 * propagate with their messages intact.
 */
export async function exportProjectGlbFileDesktop(
  project: ProjectDocument,
  options: ExportProjectGlbOptions = {},
): Promise<ExportedGlbFile | null> {
  const bytes = await exportProjectGlb(project, options)
  const filename = glbFileName(project.name, options.mode)
  const headers = displayNameHeaderMetadata(filename)

  let savedName: string | null
  try {
    savedName = await invokeRawWrite<string | null>(
      'save_glb_file',
      bytes,
      headers,
    )
  } catch (cause) {
    throw invokeError(cause, 'Could not export GLB')
  }

  return savedName === null ? null : { filename: savedName, bytes }
}

/**
 * Write already-encoded GLB bytes through the native save dialog.
 *
 * Used by MCP `export_scene` delivery: the exporter already ran against a
 * pinned committed snapshot, so this only picks a destination and performs
 * the atomic native write. The returned `filename` is the saved display name
 * only — the path never reaches the webview or an MCP caller. Cancelling the
 * dialog returns `null`; write failures propagate so the caller can report a
 * fixed, path-free `failed` outcome.
 */
export interface SavedGlbFile {
  filename: string
  bytes: Uint8Array
}

export async function saveGlbFileDesktop(
  filename: string,
  bytes: Uint8Array,
): Promise<SavedGlbFile | null> {
  const headers = displayNameHeaderMetadata(filename)
  let savedName: string | null
  try {
    savedName = await invokeRawWrite<string | null>(
      'save_glb_file',
      bytes,
      headers,
    )
  } catch (cause) {
    throw invokeError(cause, 'Could not export GLB')
  }

  return savedName === null ? null : { filename: savedName, bytes }
}

export interface SavedSpriteSheetPngFile {
  filename: string
  bytes: Uint8Array
}

/**
 * Let the native PNG save dialog write finished sprite-sheet bytes.
 *
 * Cancellation returns null so the caller can keep the dialog open. Any
 * dialog or write failure is rethrown with the native message intact.
 */
export interface SavedGifFile {
  filename: string
  bytes: Uint8Array
}

export interface SavedAnimatedExportFile {
  filename: string
  bytes: Uint8Array
}

export interface SavedApngFile {
  filename: string
  bytes: Uint8Array
}

export interface SavedWebpFile {
  filename: string
  bytes: Uint8Array
}

export interface SavedWebmFile {
  filename: string
  bytes: Uint8Array
}

/**
 * Shared non-overwriting native save route for animated-export formats
 * (GIF, APNG, WebP and later video commands). The Rust command refuses an
 * existing destination with a path-free error, enforces the format extension
 * in the picker and keeps cancel (`null`) distinct from failure.
 */
async function saveAnimatedExportFileDesktop(
  command: string,
  filename: string,
  bytes: Uint8Array,
  fallbackError: string,
): Promise<SavedAnimatedExportFile | null> {
  const headers = displayNameHeaderMetadata(filename)
  let savedName: string | null
  try {
    savedName = await invokeRawWrite<string | null>(command, bytes, headers)
  } catch (cause) {
    throw invokeError(cause, fallbackError)
  }

  return savedName === null ? null : { filename: savedName, bytes }
}

/**
 * Let the native GIF save dialog write finished animated-GIF bytes under the
 * planner's suggested filename. Cancellation returns null so the caller can
 * keep the export available for retry; an existing destination is rejected
 * without overwriting, and any dialog or write failure is rethrown with the
 * native path-free message intact and never reports success.
 */
export async function saveGifFileDesktop(
  filename: string,
  bytes: Uint8Array,
): Promise<SavedGifFile | null> {
  return saveAnimatedExportFileDesktop(
    'save_gif_file',
    filename,
    bytes,
    'Could not save GIF',
  )
}

/**
 * Let the native APNG save dialog write finished animated-PNG bytes under
 * the planner's suggested `.apng` filename. Shares the non-overwriting
 * animated-export route: cancel returns null, existing destinations are
 * rejected without overwriting, and native failures stay path-free.
 */
export async function saveApngFileDesktop(
  filename: string,
  bytes: Uint8Array,
): Promise<SavedApngFile | null> {
  return saveAnimatedExportFileDesktop(
    'save_apng_file',
    filename,
    bytes,
    'Could not save APNG',
  )
}

/**
 * Let the native WebP save dialog write finished animated-WebP bytes under
 * the planner's suggested `.webp` filename. Shares the non-overwriting
 * animated-export route: cancel returns null, existing destinations are
 * rejected without overwriting, and native failures stay path-free.
 */
export async function saveWebpFileDesktop(
  filename: string,
  bytes: Uint8Array,
): Promise<SavedWebpFile | null> {
  return saveAnimatedExportFileDesktop(
    'save_webp_file',
    filename,
    bytes,
    'Could not save WebP',
  )
}

/**
 * Let the native WebM video save dialog write finished video bytes under the
 * planner's suggested `.webm` filename. Shares the non-overwriting
 * animated-export route: cancel returns null, existing destinations are
 * rejected without overwriting, and native failures stay path-free.
 */
export async function saveWebmFileDesktop(
  filename: string,
  bytes: Uint8Array,
): Promise<SavedWebmFile | null> {
  return saveAnimatedExportFileDesktop(
    'save_webm_file',
    filename,
    bytes,
    'Could not save WebM video',
  )
}

export async function saveSpriteSheetPngDesktop(
  projectName: string,
  bytes: Uint8Array,
): Promise<SavedSpriteSheetPngFile | null> {
  const filename = spriteSheetFileName(projectName)
  const headers = displayNameHeaderMetadata(filename)

  let savedName: string | null
  try {
    savedName = await invokeRawWrite<string | null>(
      'save_sprites_file',
      bytes,
      headers,
    )
  } catch (cause) {
    throw invokeError(cause, 'Could not export sprite sheet')
  }

  return savedName === null ? null : { filename: savedName, bytes }
}
