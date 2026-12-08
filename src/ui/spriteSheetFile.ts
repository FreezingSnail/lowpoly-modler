/**
 * Thin browser adapter for sprite-sheet PNG downloads.
 *
 * The compositor owns PNG correctness; this module only derives a safe
 * project-based name and moves the finished bytes into a browser download.
 */

import { downloadFileName } from './projectFile'

/** Appended to the project name before the `.png` extension. */
export const SPRITE_SHEET_FILE_EXTENSION = '-sprites.png'

/** Build a safe `<project>-sprites.png` download name. */
export function spriteSheetFileName(projectName: string): string {
  return downloadFileName(projectName, SPRITE_SHEET_FILE_EXTENSION)
}

/** Save composed PNG bytes as a download without touching the project. */
export function downloadSpriteSheetPng(
  bytes: Uint8Array,
  filename: string,
): void {
  const payload = bytes.slice()
  const url = URL.createObjectURL(
    new Blob([payload.buffer], { type: 'image/png' }),
  )
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}
