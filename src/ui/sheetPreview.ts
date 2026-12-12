/**
 * Transient alternate-PNG preview against a locked sheet (U7).
 *
 * The controller owns exactly one decoded preview at a time: it pins
 * the sheet layout digest at start, requires exact dimensions, and
 * builds a viewport-only THREE texture from the decoded pixels. It
 * never touches the document, session revision, history or pixels —
 * reset paths (cancel, project replacement, live-link change, layout
 * drift) dispose the GPU texture and clear state. Decode is
 * token-gated so a slow earlier pick can never overwrite a newer one.
 */

import * as THREE from 'three'
import {
  sheetLayoutDigest,
  type ProjectDocument,
} from '../editor/document'
import { createSheetPreviewTexture } from '../viewport/sceneObjects'

export interface DecodedPng {
  width: number
  height: number
  /** Top-row-first RGBA bytes, width*height*4 long. */
  pixels: Uint8Array
}

export type PngDecoder = (source: Blob | Uint8Array) => Promise<DecodedPng>

/**
 * Browser PNG decode via createImageBitmap + canvas. Throws when the
 * host lacks either API (tests inject a fake decoder instead).
 */
export async function decodePngImage(
  source: Blob | Uint8Array,
): Promise<DecodedPng> {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') {
    throw new Error('PNG decoding is not available in this host')
  }
  const blob =
    source instanceof Uint8Array
      ? new Blob([source.slice()], { type: 'image/png' })
      : source
  const bitmap = await createImageBitmap(blob)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const context = canvas.getContext('2d')
    if (context === null) {
      throw new Error('PNG decoding is not available in this host')
    }
    context.drawImage(bitmap, 0, 0)
    const data = context.getImageData(0, 0, bitmap.width, bitmap.height)
    return {
      width: bitmap.width,
      height: bitmap.height,
      pixels: new Uint8Array(data.data),
    }
  } finally {
    bitmap.close()
  }
}

export interface SheetPreviewState {
  textureId: string
  digest: string
  texture: THREE.DataTexture
  label: string
  width: number
  height: number
  pixels: Uint8Array
}

const PALETTE: Array<{ name: string; rgb: [number, number, number] }> = [
  { name: 'cream', rgb: [255, 240, 220] },
  { name: 'sage', rgb: [170, 200, 160] },
]

function previewLabel(pixels: Uint8Array): string {
  let r = 0
  let g = 0
  let b = 0
  const step = Math.max(4, Math.floor(pixels.length / 4000 / 4) * 4)
  let count = 0
  for (let i = 0; i + 2 < pixels.length; i += step) {
    r += pixels[i]
    g += pixels[i + 1]
    b += pixels[i + 2]
    count += 1
  }
  if (count === 0) return 'alternate PNG'
  const avg: [number, number, number] = [r / count, g / count, b / count]
  let best = PALETTE[0]
  let bestDistance = Infinity
  for (const candidate of PALETTE) {
    const distance =
      (candidate.rgb[0] - avg[0]) ** 2 +
      (candidate.rgb[1] - avg[1]) ** 2 +
      (candidate.rgb[2] - avg[2]) ** 2
    if (distance < bestDistance) {
      bestDistance = distance
      best = candidate
    }
  }
  return `${best.name} preview`
}

export class SheetPreviewController {
  private token = 0
  private current: SheetPreviewState | null = null
  notice: string | null = null

  get preview(): SheetPreviewState | null {
    return this.current
  }

  /**
   * Decode and activate a preview for one locked sheet. Resolves null
   * when a newer start/cancel superseded this decode. Throws (without
   * touching state) for unknown textures, unlocked layouts, decode
   * failures, or dimension mismatches.
   */
  async start(
    document: ProjectDocument,
    textureId: string,
    decode: () => Promise<DecodedPng>,
  ): Promise<SheetPreviewState | null> {
    const texture = document.textures.find(
      (candidate) => candidate.id === textureId,
    )
    if (texture === undefined) {
      throw new Error(`unknown texture "${textureId}"`)
    }
    if (texture.layout?.locked !== true) {
      throw new Error(
        `texture "${textureId}" has no locked layout to preview against`,
      )
    }
    const digest = sheetLayoutDigest(document, textureId)
    if (digest === null) {
      throw new Error(`unknown texture "${textureId}"`)
    }
    const myToken = ++this.token
    const decoded = await decode()
    if (myToken !== this.token) {
      return null
    }
    if (decoded.width !== texture.width || decoded.height !== texture.height) {
      throw new Error(
        `preview PNG dimensions ${decoded.width}x${decoded.height} do not match sheet ${texture.width}x${texture.height}`,
      )
    }
    const state: SheetPreviewState = {
      textureId,
      digest,
      texture: createSheetPreviewTexture(
        decoded.pixels,
        decoded.width,
        decoded.height,
      ),
      label: previewLabel(decoded.pixels),
      width: decoded.width,
      height: decoded.height,
      pixels: decoded.pixels,
    }
    const previous = this.current
    this.current = state
    this.notice = null
    previous?.texture.dispose()
    return state
  }

  /** Cancel the active preview and dispose its GPU texture. */
  cancel(): void {
    this.token += 1
    this.current?.texture.dispose()
    this.current = null
    this.notice = null
  }

  /** Project replacement: same teardown as cancel, with a notice. */
  resetForReplacement(): void {
    this.cancel()
    this.notice = 'Project replaced; preview ended'
  }

  /** Live-link change for the previewed texture ends the preview. */
  resetForLinkChange(textureId: string): void {
    if (this.current !== null && this.current.textureId === textureId) {
      this.cancel()
      this.notice = 'Live link changed; preview ended'
    }
  }

  /**
   * Recompute the pinned digest against a newer document. On drift the
   * preview resets and true is returned; otherwise nothing changes.
   */
  checkDrift(document: ProjectDocument): boolean {
    if (this.current === null) {
      return false
    }
    if (sheetLayoutDigest(document, this.current.textureId) !== this.current.digest) {
      this.cancel()
      this.notice = 'Layout changed; preview ended'
      return true
    }
    return false
  }

  dispose(): void {
    this.cancel()
  }
}
