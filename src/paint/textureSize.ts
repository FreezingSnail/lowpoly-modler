/**
 * Supported project paint-page sizes and their slot grids.
 *
 * The project stores one page size. New shared atlas pages use it, while every
 * read or edit resolves the actual page dimensions from its texture record.
 * That keeps legacy 256 x 265 projects and any imported images untouched.
 */

import {
  DEFAULT_TEXTURE_PAGE_SIZE,
  type ProjectDocument,
  type TexturePageSize,
} from '../editor/document'

/** Side length of one square paint slot in pixels. */
export const PAINT_SLOT_SIZE = 32

/** One beginner-facing project texture size choice. */
export interface TextureSizePreset extends TexturePageSize {
  id: 'standard' | 'compact'
  label: string
  description: string
}

/** Presets offered by the editor. Standard stays first as the default. */
export const TEXTURE_SIZE_PRESETS: readonly TextureSizePreset[] = [
  {
    id: 'standard',
    label: 'Standard · 256 × 265',
    width: 256,
    height: 265,
    description: '64 paint slots per page; the original project size.',
  },
  {
    id: 'compact',
    label: 'Compact · 128 × 128',
    width: 128,
    height: 128,
    description: '16 paint slots per page; a tighter pixel budget.',
  },
]

/** Grid geometry for one square-slot paint page. */
export interface PaintPageGrid {
  /** Slots across the page. */
  columns: number
  /** Slots down the page. */
  rows: number
  /** Total usable slots, `columns * rows`. */
  capacity: number
}

/** Size used when a document predates the explicit setting. */
export function projectTextureSize(
  document: Pick<ProjectDocument, 'textureSize'>,
): TexturePageSize {
  return document.textureSize ?? DEFAULT_TEXTURE_PAGE_SIZE
}

/** Whether a size is one of the supported editor presets. */
export function isSupportedTextureSize(
  width: number,
  height: number,
): boolean {
  return TEXTURE_SIZE_PRESETS.some(
    (preset) => preset.width === width && preset.height === height,
  )
}

/** Preset for a size, or `null` for an unsupported size. */
export function textureSizePreset(
  width: number,
  height: number,
): TextureSizePreset | null {
  return (
    TEXTURE_SIZE_PRESETS.find(
      (preset) => preset.width === width && preset.height === height,
    ) ?? null
  )
}

/** Whether a size is the implicit default. */
export function isDefaultTextureSize(size: TexturePageSize): boolean {
  return (
    size.width === DEFAULT_TEXTURE_PAGE_SIZE.width &&
    size.height === DEFAULT_TEXTURE_PAGE_SIZE.height
  )
}

/**
 * Slot grid of a page. Width and height are floored to whole 32-pixel slots,
 * so a 256 x 265 page keeps its original eight-row grid with spare bottom rows.
 */
export function paintPageGrid(width: number, height: number): PaintPageGrid {
  const columns =
    Number.isSafeInteger(width) && width > 0
      ? Math.floor(width / PAINT_SLOT_SIZE)
      : 0
  const rows =
    Number.isSafeInteger(height) && height > 0
      ? Math.floor(height / PAINT_SLOT_SIZE)
      : 0
  return { columns, rows, capacity: columns * rows }
}

/** Number of paint slots a page of this size can hold. */
export function paintPageCapacity(width: number, height: number): number {
  return paintPageGrid(width, height).capacity
}
