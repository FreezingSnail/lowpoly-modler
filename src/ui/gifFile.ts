/**
 * Thin browser adapter for animated-GIF downloads.
 *
 * The encoder owns GIF correctness; this module only moves finished bytes
 * into a browser download under the planner's sanitized filename.
 */

import { gifExportFileName } from '../export/gifPlan'

export { gifExportFileName }

/** Save encoded GIF bytes as a download without touching the project. */
export function downloadGif(bytes: Uint8Array, filename: string): void {
  const payload = bytes.slice()
  const url = URL.createObjectURL(
    new Blob([payload.buffer], { type: 'image/gif' }),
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
