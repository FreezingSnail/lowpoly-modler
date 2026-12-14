import { describe, expect, it } from 'vitest'
import type {
  SimplifyGeometryProjection,
  SimplifyModelPreview,
  SimplifyPackingProjection,
  SimplifySheetAttempt,
} from '../editor/simplifyModelAction'
import {
  formatSimplifyGeometry,
  formatSimplifyPacking,
  formatSimplifySheetAttempt,
  simplifyModelControlState,
  simplifyPreviewIsStale,
  type SimplifyModelControlMode,
} from './simplifyModelControl'

const MODES: readonly SimplifyModelControlMode[] = [
  'object',
  'shape',
  'paint',
  'animate',
]

describe('simplifyModelControlState', () => {
  it('exposes the action in every editor mode', () => {
    for (const mode of MODES) {
      expect(
        simplifyModelControlState({
          mode,
          isEditing: false,
          hasEditableParts: true,
        }),
      ).toEqual({ visible: true, disabled: false })
    }
  })

  it('disables during a gesture, with no scope, or while busy', () => {
    for (const mode of MODES) {
      expect(
        simplifyModelControlState({
          mode,
          isEditing: true,
          hasEditableParts: true,
        }).disabled,
      ).toBe(true)
      expect(
        simplifyModelControlState({
          mode,
          isEditing: false,
          hasEditableParts: false,
        }).disabled,
      ).toBe(true)
      expect(
        simplifyModelControlState({
          mode,
          isEditing: false,
          hasEditableParts: true,
          busy: true,
        }).disabled,
      ).toBe(true)
    }
  })
})

function sheetAttempt(
  overrides: Partial<SimplifySheetAttempt> = {},
): SimplifySheetAttempt {
  return {
    solidIslandSize: 32,
    ok: true,
    width: 64,
    height: 128,
    rgbaBytes: 64 * 128 * 4,
    usedWidth: 60,
    usedHeight: 120,
    usedArea: 1200,
    sheetArea: 8192,
    sourceRegions: 2,
    solidIslands: 3,
    inScopeFaces: 5,
    mappedFaces: 2,
    solidFaces: 3,
    failure: null,
    ...overrides,
  }
}

function overflowAttempt(solidIslandSize: number): SimplifySheetAttempt {
  return sheetAttempt({
    solidIslandSize,
    ok: false,
    width: null,
    height: null,
    rgbaBytes: null,
    usedWidth: null,
    usedHeight: null,
    usedArea: null,
    sheetArea: null,
    sourceRegions: null,
    solidIslands: null,
    inScopeFaces: null,
    mappedFaces: null,
    solidFaces: null,
    failure: {
      ok: false,
      code: 'overflow',
      message: 'Texture sheet needs at least 2048 x 4096 px',
      required: { width: 2048, height: 4096 },
      limits: { maxAxis: 4096, maxPixels: 16_777_216 },
      retry: [],
    },
  })
}

function packingProjection(): SimplifyPackingProjection {
  return {
    sheet: sheetAttempt(),
    retries: [],
    viableRetrySizes: [],
    ok: true,
    failure: null,
    onlyTextureLayoutChanges: true,
  }
}

describe('Simplify Model preview helpers', () => {
  it('formats geometry savings separately from texture layout', () => {
    const unchanged: SimplifyGeometryProjection = {
      beforeFaces: 34_814,
      afterFaces: 34_814,
      beforeTriangles: 65_940,
      afterTriangles: 65_940,
      removedFaces: 0,
      removedTriangles: 0,
      mergedRegions: 0,
      changed: false,
    }
    expect(formatSimplifyGeometry(unchanged)).toBe(
      'Geometry: no changes · 34,814 faces · 65,940 triangles',
    )

    const merged: SimplifyGeometryProjection = {
      ...unchanged,
      beforeFaces: 2,
      afterFaces: 1,
      beforeTriangles: 4,
      afterTriangles: 2,
      removedFaces: 1,
      removedTriangles: 2,
      mergedRegions: 1,
      changed: true,
    }
    expect(formatSimplifyGeometry(merged)).toBe(
      'Geometry: 2 → 1 faces · 4 → 2 triangles · −1 faces',
    )
  })

  it('formats sheet bytes, overflow and viable retries', () => {
    expect(formatSimplifySheetAttempt(sheetAttempt())).toBe(
      '32 px: 64×128 sheet · 32,768 RGBA bytes · 3 solid islands · 2 source regions',
    )
    expect(formatSimplifySheetAttempt(overflowAttempt(16))).toBe(
      '16 px: overflow · needs 2048×4096 · limits 4096 px axis · 16,777,216 px total',
    )

    const packing: SimplifyPackingProjection = {
      ...packingProjection(),
      ok: false,
      failure: overflowAttempt(32).failure,
      sheet: overflowAttempt(32),
      retries: [
        overflowAttempt(16),
        sheetAttempt({
          solidIslandSize: 8,
          width: 2048,
          height: 4096,
          rgbaBytes: 2048 * 4096 * 4,
        }),
      ],
      viableRetrySizes: [8],
    }
    const text = formatSimplifyPacking(packing)
    expect(text).toContain('32 px: overflow')
    expect(text).toContain('8 px → 2048×4096 (33,554,432 RGBA bytes)')
    expect(text).not.toContain('16 px →')
  })

  it('detects stale previews by revision and generation', () => {
    const preview = {
      revision: 3,
      generation: 1,
    } as SimplifyModelPreview
    expect(simplifyPreviewIsStale(preview, 3, 1)).toBe(false)
    expect(simplifyPreviewIsStale(preview, 4, 1)).toBe(true)
    expect(simplifyPreviewIsStale(preview, 3, 2)).toBe(true)
  })
})
