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

interface PickedProjectFile {
  filename: string
  bytes: number[]
}

function invokeError(cause: unknown, fallback: string): Error {
  if (typeof cause === 'string' && cause.trim().length > 0) {
    return new Error(cause)
  }
  if (cause instanceof Error) {
    return cause
  }
  return new Error(fallback)
}

/** Show the native open dialog and decode the selected project. */
export async function openProjectFileDesktop(
  options: OpenProjectFileOptions = {},
): Promise<OpenedProjectFile | null> {
  let picked: PickedProjectFile | null
  try {
    picked = await invoke<PickedProjectFile | null>('open_project_file')
  } catch (cause) {
    throw invokeError(cause, 'Could not open project file')
  }

  if (picked === null) {
    return null
  }

  // The native command hands us only the bytes and display name; decode them
  // directly (off the UI thread) instead of wrapping them in a File/Blob and
  // copying through arrayBuffer() again.
  return openProjectFileBytes(
    Uint8Array.from(picked.bytes),
    picked.filename,
    options,
  )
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
  let savedName: string | null
  try {
    savedName = await invoke<string | null>('save_project_file', {
      suggestedName: encoded.filename,
      bytes: Array.from(encoded.bytes),
    })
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
  let savedName: string | null
  try {
    savedName = await invoke<string | null>('save_active_project_file', {
      bytes: Array.from(encoded.bytes),
    })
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

/**
 * Show the native open dialog and return the picked file's raw archive
 * bytes without decoding them (the MCP `open_project` picker hook). The
 * native side remembers the picked file as the active destination on
 * read, exactly like `openProjectFileDesktop`; decoding and committing
 * are the caller's lifecycle path. `null` means the user canceled.
 */
export async function pickProjectFileBytesDesktop(): Promise<{
  bytes: Uint8Array
} | null> {
  let picked: PickedProjectFile | null
  try {
    picked = await invoke<PickedProjectFile | null>('open_project_file')
  } catch (cause) {
    throw invokeError(cause, 'Could not open project file')
  }
  if (picked === null) {
    return null
  }
  return { bytes: Uint8Array.from(picked.bytes) }
}

/**
 * Restore the destination remembered before the last native-dialog read
 * (depth-1 stack, Rust-side). Used by MCP `open_project` when picked
 * bytes were read but discarded, so the previous destination survives.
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

  let savedName: string | null
  try {
    savedName = await invoke<string | null>('save_glb_file', {
      suggestedName: filename,
      bytes: Array.from(new Uint8Array(bytes)),
    })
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
  let savedName: string | null
  try {
    savedName = await invoke<string | null>('save_glb_file', {
      suggestedName: filename,
      bytes: Array.from(bytes),
    })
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

/**
 * Let the native GIF save dialog write finished animated-GIF bytes under the
 * planner's suggested filename. Cancellation returns null so the caller can
 * keep the export available for retry; any dialog or write failure is
 * rethrown with the native message intact and never reports success.
 */
export async function saveGifFileDesktop(
  filename: string,
  bytes: Uint8Array,
): Promise<SavedGifFile | null> {
  let savedName: string | null
  try {
    savedName = await invoke<string | null>('save_gif_file', {
      suggestedName: filename,
      bytes: Array.from(bytes),
    })
  } catch (cause) {
    throw invokeError(cause, 'Could not save GIF')
  }

  return savedName === null ? null : { filename: savedName, bytes }
}

export async function saveSpriteSheetPngDesktop(
  projectName: string,
  bytes: Uint8Array,
): Promise<SavedSpriteSheetPngFile | null> {
  const filename = spriteSheetFileName(projectName)

  let savedName: string | null
  try {
    savedName = await invoke<string | null>('save_sprites_file', {
      suggestedName: filename,
      bytes: Array.from(bytes),
    })
  } catch (cause) {
    throw invokeError(cause, 'Could not export sprite sheet')
  }

  return savedName === null ? null : { filename: savedName, bytes }
}
