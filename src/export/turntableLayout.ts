/**
 * Pure turntable planning shared by the sprite-sheet renderer, export dialog,
 * and PNG compositor.
 *
 * Angles are degrees of right-handed rotation about world +Y. Frame zero uses
 * the configured start angle, and the last frame stops one step before a full
 * turn, so looping the sheet never repeats an endpoint.
 *
 * Cells are ordered left to right, top to bottom. Gaps are transparent space
 * between cells only; the sheet has no outer padding. Dimensions are validated
 * here before a caller allocates a pixel buffer.
 */

/** Normalized inputs for one fixed-grid turntable export. */
export interface TurntableSettings {
  /** Frames in one full turn. */
  shotCount: number
  /** Width of one frame in pixels. */
  cellWidth: number
  /** Height of one frame in pixels. */
  cellHeight: number
  /** Frames per sheet row. */
  columns: number
  /** Transparent pixels between adjacent cells. */
  gap: number
  /** Frame-zero heading in degrees around world +Y. */
  startAngleDegrees: number
}

/** Settings supplied by a dialog or caller; omitted fields use the defaults. */
export type TurntableSettingsInput = Partial<TurntableSettings>

/** Accepted ranges and allocation guards for one export. */
export const TURNTABLE_LIMITS = Object.freeze({
  minShotCount: 2,
  maxShotCount: 128,
  minCellSize: 1,
  maxCellSize: 1024,
  minColumns: 1,
  maxGap: 64,
  maxSheetAxis: 4096,
  maxSheetPixels: 8_388_608,
})

/** Eight 64 x 64 frames in four columns with no spacing: 256 x 128. */
export const DEFAULT_TURNTABLE_SETTINGS: Readonly<TurntableSettings> =
  Object.freeze({
    shotCount: 8,
    cellWidth: 64,
    cellHeight: 64,
    columns: 4,
    gap: 0,
    startAngleDegrees: 0,
  })

function requireInteger(
  name: string,
  value: number,
  min: number,
  max: number,
): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(
      `${name} must be an integer from ${min} to ${max}; received ${value}.`,
    )
  }
}

/**
 * Fill omitted fields from the defaults and validate the whole contract.
 *
 * Counts and cell sizes must be integers. The start angle may be fractional
 * but must be finite; it is kept as supplied so frame zero equals it exactly.
 */
export function normalizeTurntableSettings(
  input: TurntableSettingsInput = {},
): TurntableSettings {
  const settings: TurntableSettings = {
    shotCount: input.shotCount ?? DEFAULT_TURNTABLE_SETTINGS.shotCount,
    cellWidth: input.cellWidth ?? DEFAULT_TURNTABLE_SETTINGS.cellWidth,
    cellHeight: input.cellHeight ?? DEFAULT_TURNTABLE_SETTINGS.cellHeight,
    columns: input.columns ?? DEFAULT_TURNTABLE_SETTINGS.columns,
    gap: input.gap ?? DEFAULT_TURNTABLE_SETTINGS.gap,
    startAngleDegrees:
      input.startAngleDegrees ??
      DEFAULT_TURNTABLE_SETTINGS.startAngleDegrees,
  }

  requireInteger(
    'shotCount',
    settings.shotCount,
    TURNTABLE_LIMITS.minShotCount,
    TURNTABLE_LIMITS.maxShotCount,
  )
  requireInteger(
    'cellWidth',
    settings.cellWidth,
    TURNTABLE_LIMITS.minCellSize,
    TURNTABLE_LIMITS.maxCellSize,
  )
  requireInteger(
    'cellHeight',
    settings.cellHeight,
    TURNTABLE_LIMITS.minCellSize,
    TURNTABLE_LIMITS.maxCellSize,
  )
  requireInteger(
    'columns',
    settings.columns,
    TURNTABLE_LIMITS.minColumns,
    settings.shotCount,
  )
  requireInteger('gap', settings.gap, 0, TURNTABLE_LIMITS.maxGap)

  if (!Number.isFinite(settings.startAngleDegrees)) {
    throw new RangeError(
      `startAngleDegrees must be a finite number; received ${settings.startAngleDegrees}.`,
    )
  }

  return settings
}

function requireFrameIndex(
  settings: Pick<TurntableSettings, 'shotCount'>,
  frameIndex: number,
): void {
  if (
    !Number.isInteger(frameIndex) ||
    frameIndex < 0 ||
    frameIndex >= settings.shotCount
  ) {
    throw new RangeError(
      `frameIndex must be an integer from 0 to ${settings.shotCount - 1}; received ${frameIndex}.`,
    )
  }
}

/** Rotation of one frame in degrees: start + 360 * index / shotCount. */
export function shotAngleDegrees(
  settings: Pick<TurntableSettings, 'shotCount' | 'startAngleDegrees'>,
  frameIndex: number,
): number {
  requireFrameIndex(settings, frameIndex)
  return (
    settings.startAngleDegrees + (360 * frameIndex) / settings.shotCount
  )
}

/** Rotation of one frame in radians, ready for a +Y rotation. */
export function shotAngleRadians(
  settings: Pick<TurntableSettings, 'shotCount' | 'startAngleDegrees'>,
  frameIndex: number,
): number {
  return (shotAngleDegrees(settings, frameIndex) * Math.PI) / 180
}

/** Every frame angle in draw order, excluding the repeated full-turn endpoint. */
export function shotAngles(
  settings: Pick<TurntableSettings, 'shotCount' | 'startAngleDegrees'>,
): number[] {
  return Array.from({ length: settings.shotCount }, (_, frameIndex) =>
    shotAngleDegrees(settings, frameIndex),
  )
}

/** Validated sheet geometry computed before any pixel buffer is allocated. */
export interface SpriteSheetLayout extends TurntableSettings {
  /** Cell rows needed for the shot count. */
  rows: number
  /** Physical grid cells, including unused cells in the final row. */
  cellCount: number
  /** Transparent cells left in the final row. */
  emptyCellCount: number
  /** Sheet width in pixels. */
  width: number
  /** Sheet height in pixels. */
  height: number
  /** Tightly packed RGBA pixels in the sheet. */
  pixelCount: number
}

/**
 * Compute the fixed grid for these settings.
 *
 * Width and height are derived from the column and row counts first. Oversize
 * sheets are rejected here, so callers can allocate only after this returns.
 */
export function spriteSheetLayout(
  input: TurntableSettingsInput = {},
): SpriteSheetLayout {
  const settings = normalizeTurntableSettings(input)
  const rows = Math.ceil(settings.shotCount / settings.columns)
  const cellCount = rows * settings.columns
  const width =
    settings.columns * settings.cellWidth +
    (settings.columns - 1) * settings.gap
  const height =
    rows * settings.cellHeight + (rows - 1) * settings.gap

  if (width > TURNTABLE_LIMITS.maxSheetAxis) {
    throw new RangeError(
      `Sprite sheet width ${width} px exceeds the ${TURNTABLE_LIMITS.maxSheetAxis} px axis limit.`,
    )
  }
  if (height > TURNTABLE_LIMITS.maxSheetAxis) {
    throw new RangeError(
      `Sprite sheet height ${height} px exceeds the ${TURNTABLE_LIMITS.maxSheetAxis} px axis limit.`,
    )
  }

  const pixelCount = width * height
  if (pixelCount > TURNTABLE_LIMITS.maxSheetPixels) {
    throw new RangeError(
      `Sprite sheet ${width} x ${height} has ${pixelCount} pixels, above the ${TURNTABLE_LIMITS.maxSheetPixels} pixel limit.`,
    )
  }

  return {
    ...settings,
    rows,
    cellCount,
    emptyCellCount: cellCount - settings.shotCount,
    width,
    height,
    pixelCount,
  }
}

/** Top-left placement of one rendered frame in the sheet. */
export interface SpriteSheetCell {
  frameIndex: number
  column: number
  row: number
  /** Left edge in sheet pixels. */
  x: number
  /** Top edge in sheet pixels. */
  y: number
  width: number
  height: number
}

/** Cell rectangle for a frame, with no resampling or outer padding. */
export function spriteSheetCell(
  layout: SpriteSheetLayout,
  frameIndex: number,
): SpriteSheetCell {
  requireFrameIndex(layout, frameIndex)
  const column = frameIndex % layout.columns
  const row = Math.floor(frameIndex / layout.columns)
  return {
    frameIndex,
    column,
    row,
    x: column * (layout.cellWidth + layout.gap),
    y: row * (layout.cellHeight + layout.gap),
    width: layout.cellWidth,
    height: layout.cellHeight,
  }
}
