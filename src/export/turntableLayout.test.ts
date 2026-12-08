import { describe, expect, it } from 'vitest'
import {
  DEFAULT_TURNTABLE_SETTINGS,
  TURNTABLE_LIMITS,
  normalizeTurntableSettings,
  shotAngleDegrees,
  shotAngleRadians,
  shotAngles,
  spriteSheetCell,
  spriteSheetLayout,
  type TurntableSettingsInput,
} from './turntableLayout'

describe('turntable settings', () => {
  it('normalizes to eight 64 x 64 frames in four columns', () => {
    expect(normalizeTurntableSettings()).toEqual(DEFAULT_TURNTABLE_SETTINGS)

    const layout = spriteSheetLayout()
    expect(layout).toMatchObject({
      shotCount: 8,
      cellWidth: 64,
      cellHeight: 64,
      columns: 4,
      gap: 0,
      startAngleDegrees: 0,
      rows: 2,
      cellCount: 8,
      emptyCellCount: 0,
      width: 256,
      height: 128,
      pixelCount: 256 * 128,
    })
  })

  it('fills omitted fields while keeping explicit settings', () => {
    expect(normalizeTurntableSettings({ shotCount: 4 })).toEqual({
      ...DEFAULT_TURNTABLE_SETTINGS,
      shotCount: 4,
    })
  })

  it('rejects invalid and fractional dimensions and counts', () => {
    const invalidInputs: TurntableSettingsInput[] = [
      { shotCount: 1 },
      { shotCount: 129 },
      { shotCount: 4.5 },
      { cellWidth: 0 },
      { cellWidth: 1025 },
      { cellWidth: 64.5 },
      { cellHeight: 0 },
      { cellHeight: 1025 },
      { cellHeight: 64.5 },
      { columns: 0 },
      { columns: 9 },
      { columns: 2.5 },
      { gap: -1 },
      { gap: 65 },
      { gap: 1.5 },
      { startAngleDegrees: Number.NaN },
      { startAngleDegrees: Number.POSITIVE_INFINITY },
    ]

    for (const input of invalidInputs) {
      expect(() => spriteSheetLayout(input), JSON.stringify(input)).toThrow(
        RangeError,
      )
    }
  })

  it('accepts the inclusive limits', () => {
    expect(() =>
      spriteSheetLayout({
        shotCount: TURNTABLE_LIMITS.maxShotCount,
        cellWidth: 1,
        cellHeight: 1,
        columns: TURNTABLE_LIMITS.maxShotCount,
        gap: 0,
      }),
    ).not.toThrow()

    expect(() =>
      spriteSheetLayout({
        shotCount: 4,
        cellWidth: TURNTABLE_LIMITS.maxCellSize,
        cellHeight: TURNTABLE_LIMITS.maxCellSize,
        columns: 2,
        gap: TURNTABLE_LIMITS.maxGap,
      }),
    ).not.toThrow()
  })
})

describe('turntable shot angles', () => {
  it('starts at zero and advances without repeating the endpoint', () => {
    const settings = normalizeTurntableSettings()
    const angles = shotAngles(settings)

    expect(angles).toEqual([0, 45, 90, 135, 180, 225, 270, 315])
    expect(new Set(angles).size).toBe(angles.length)
    expect(angles).not.toContain(360)
  })

  it('keeps a nonzero starting angle and advances by right-hand +Y rotation', () => {
    const settings = normalizeTurntableSettings({ startAngleDegrees: 90 })
    const angles = shotAngles(settings)

    expect(angles[0]).toBe(90)
    expect(angles[1]).toBe(135)
    expect(angles.at(-1)).toBe(405)
    expect(shotAngleDegrees(settings, 2) - shotAngleDegrees(settings, 1)).toBe(
      45,
    )
    expect(shotAngleRadians(settings, 0)).toBeCloseTo(Math.PI / 2)
  })

  it('does not repeat the endpoint for a nonzero start', () => {
    const settings = normalizeTurntableSettings({
      shotCount: 12,
      startAngleDegrees: 30,
    })
    const angles = shotAngles(settings)

    expect(angles).toHaveLength(12)
    expect(new Set(angles).size).toBe(12)
    expect(angles.at(-1)).toBe(360)
    expect(angles).not.toContain(390)
  })

  it('rejects frame indexes outside the shot count', () => {
    const settings = normalizeTurntableSettings()

    expect(() => shotAngleDegrees(settings, -1)).toThrow(RangeError)
    expect(() => shotAngleDegrees(settings, 8)).toThrow(RangeError)
    expect(() => shotAngleDegrees(settings, 1.5)).toThrow(RangeError)
  })
})

describe('turntable sheet layout', () => {
  it('lays out a partial final row with transparent gaps', () => {
    const layout = spriteSheetLayout({
      shotCount: 5,
      cellWidth: 16,
      cellHeight: 24,
      columns: 3,
      gap: 2,
    })

    expect(layout).toMatchObject({
      rows: 2,
      cellCount: 6,
      emptyCellCount: 1,
      width: 52,
      height: 50,
      pixelCount: 52 * 50,
    })

    expect(spriteSheetCell(layout, 0)).toEqual({
      frameIndex: 0,
      column: 0,
      row: 0,
      x: 0,
      y: 0,
      width: 16,
      height: 24,
    })
    expect(spriteSheetCell(layout, 3)).toEqual({
      frameIndex: 3,
      column: 0,
      row: 1,
      x: 0,
      y: 26,
      width: 16,
      height: 24,
    })
    expect(spriteSheetCell(layout, 4)).toEqual({
      frameIndex: 4,
      column: 1,
      row: 1,
      x: 18,
      y: 26,
      width: 16,
      height: 24,
    })

    expect(() => spriteSheetCell(layout, 5)).toThrow(RangeError)
  })

  it('supports non-square cells', () => {
    const layout = spriteSheetLayout({
      shotCount: 6,
      cellWidth: 32,
      cellHeight: 64,
      columns: 4,
      gap: 0,
    })

    expect(layout).toMatchObject({
      rows: 2,
      width: 128,
      height: 128,
      emptyCellCount: 2,
    })
    expect(spriteSheetCell(layout, 5)).toMatchObject({
      column: 1,
      row: 1,
      x: 32,
      y: 64,
      width: 32,
      height: 64,
    })
  })

  it('rejects oversize sheets from dimensions before allocation', () => {
    expect(() =>
      spriteSheetLayout({
        shotCount: 16,
        cellWidth: 1024,
        cellHeight: 1024,
        columns: 4,
        gap: 0,
      }),
    ).toThrow(/total pixels|pixel limit/)

    expect(() =>
      spriteSheetLayout({
        shotCount: 8,
        cellWidth: 1024,
        cellHeight: 64,
        columns: 5,
        gap: 0,
      }),
    ).toThrow(/width/)

    expect(() =>
      spriteSheetLayout({
        shotCount: 8,
        cellWidth: 64,
        cellHeight: 1024,
        columns: 1,
        gap: 0,
      }),
    ).toThrow(/height/)
  })
})
