import { describe, expect, it } from 'vitest'
import { createPart, createProject, type Rgba } from '../editor/document'
import { buildRelativeBrightnessMappings, inspectSolidPalette, solidPaletteLookup, solidPaletteWindows } from './solidPalette'

describe('solid palette core', () => {
  it('uses exact original keys without cascading and rejects duplicate keys', () => {
    const a: Rgba = [1, 2, 3, 255]
    const b: Rgba = [4, 5, 6, 255]
    const c: Rgba = [7, 8, 9, 255]
    const lookup = solidPaletteLookup([{ from: a, to: b }, { from: b, to: c }])
    expect(lookup.get(a.join(','))).toEqual(b)
    expect(lookup.get(b.join(','))).toEqual(c)
    expect(() => solidPaletteLookup([{ from: a, to: b }, { from: a, to: c }])).toThrow(/duplicate/)
    expect(() => solidPaletteLookup([{ from: [1, 2, 3, 20], to: b }])).toThrow(/opaque/)
  })

  it('reports stable eligible original colors and per-part totals', () => {
    const part = createPart({ id: 'canvas', name: 'Canvas', parentGroupId: null })
    const document = createProject({ name: 'Palette' })
    document.parts.push(part)
    const inventory = inspectSolidPalette(document)
    expect(inventory.examinedFaceCount).toBe(part.mesh.faces.length)
    expect(inventory.colors.reduce((sum, row) => sum + row.eligibleFaceCount, 0)).toBe(
      inventory.partTotals[0].eligible,
    )
    expect(inventory.partTotals[0].partId).toBe(part.id)
  })

  it('builds brightness mappings from originals with clamping and alpha preservation', () => {
    const mappings = buildRelativeBrightnessMappings([[10, 20, 250, 255], [10, 20, 250, 255]], 2, 5)
    expect(mappings).toEqual([{ from: [10, 20, 250, 255], to: [25, 45, 255, 255] }])
    expect(() => buildRelativeBrightnessMappings([], 4.1, 0)).toThrow(/gain/)
    expect(() => buildRelativeBrightnessMappings([], 1, 256)).toThrow(/offset/)
  })

  it('splits large parts into disjoint bounded windows and refuses oversized atomic work', () => {
    expect(solidPaletteWindows(4097)).toEqual([{ start: 0, end: 4095 }, { start: 4096, end: 8191 }])
    expect(() => solidPaletteWindows(4096 * 256 + 1)).toThrow(/256-window/)
  })
})
