/**
 * Thin browser adapters for animated GIF, APNG, WebP and WebM video downloads.
 *
 * The encoders own format correctness; this module only moves finished bytes
 * into a browser download under the planner's sanitized filename. MIME and
 * filename extension stay paired with the chosen format.
 */

import { gifExportFileName } from '../export/gifPlan'
import { APNG_MIME_TYPE } from '../export/apngEncoder'
import { WEBP_ANIMATION_MIME_TYPE } from '../export/webpAnimationEncoder'
import { WEBM_VIDEO_MIME_TYPE } from '../export/webmVideoEncoder'

export { gifExportFileName }

function downloadAnimationBytes(
  bytes: Uint8Array,
  filename: string,
  mimeType: string,
): void {
  const payload = bytes.slice()
  const url = URL.createObjectURL(
    new Blob([payload.buffer], { type: mimeType }),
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

/** Save encoded GIF bytes as a download without touching the project. */
export function downloadGif(bytes: Uint8Array, filename: string): void {
  downloadAnimationBytes(bytes, filename, 'image/gif')
}

/** Save encoded APNG bytes as an `image/apng` download. */
export function downloadApng(bytes: Uint8Array, filename: string): void {
  downloadAnimationBytes(bytes, filename, APNG_MIME_TYPE)
}

/** Save encoded animated WebP bytes as an `image/webp` download. */
export function downloadWebp(bytes: Uint8Array, filename: string): void {
  downloadAnimationBytes(bytes, filename, WEBP_ANIMATION_MIME_TYPE)
}

/** Save encoded WebM video bytes as a `video/webm` download. */
export function downloadWebm(bytes: Uint8Array, filename: string): void {
  downloadAnimationBytes(bytes, filename, WEBM_VIDEO_MIME_TYPE)
}
