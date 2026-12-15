import { describe, expect, it } from 'vitest'
import { createProject } from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { allocateUv } from '../paint/allocateUv'
import {
  clampPaintPanelWidth,
  describePaintScope,
  describePaintTarget,
  filterPaintPages,
  isSolidFace,
  paintChannelLabel,
  PAINT_PANEL_DEFAULT_WIDTH,
  PAINT_PANEL_MAX_WIDTH,
  PAINT_PANEL_MIN_WIDTH,
  textureIdForFace,
  type PaintPageOption,
} from './paintPanelModel'

const PAGES: PaintPageOption[] = [
  { id: 'atlas-a', label: 'Atlas page', width: 512, height: 512 },
  { id: 'atlas-b', label: 'Atlas page (2)', width: 512, height: 512 },
  { id: 'hull-diffuse', label: 'hull-diffuse.png', width: 1024, height: 256 },
]

describe('filterPaintPages', () => {
  it('returns every page for a blank query', () => {
    expect(filterPaintPages(PAGES, '  ')).toEqual(PAGES)
  })

  it('matches label, id, and dimensions case-insensitively', () => {
    expect(filterPaintPages(PAGES, 'HULL').map((p) => p.id)).toEqual(['hull-diffuse'])
    expect(filterPaintPages(PAGES, 'atlas-b').map((p) => p.id)).toEqual(['atlas-b'])
    expect(filterPaintPages(PAGES, '1024x256').map((p) => p.id)).toEqual(['hull-diffuse'])
    expect(filterPaintPages(PAGES, 'nope')).toEqual([])
  })
})

describe('clampPaintPanelWidth', () => {
  it('clamps into the supported range and defaults on non-finite input', () => {
    expect(clampPaintPanelWidth(10)).toBe(PAINT_PANEL_MIN_WIDTH)
    expect(clampPaintPanelWidth(9999)).toBe(PAINT_PANEL_MAX_WIDTH)
    expect(clampPaintPanelWidth(Number.NaN)).toBe(PAINT_PANEL_DEFAULT_WIDTH)
    expect(clampPaintPanelWidth(400.4)).toBe(400)
  })
})

describe('describePaintScope', () => {
  it('summarizes zero and one referencing parts by name', () => {
    expect(describePaintScope([]).summary).toBe('Not used by any part face')
    const one = describePaintScope([{ name: 'Hull', editable: true }])
    expect(one).toMatchObject({ count: 1, isShared: false })
    expect(one.summary).toBe('Used by Hull')
  })

  it('summarizes shared pages compactly without a full name wall', () => {
    const parts = Array.from({ length: 42 }, (_, i) => ({
      name: `Part ${i}`,
      editable: i !== 5,
    }))
    const scope = describePaintScope(parts)
    expect(scope.isShared).toBe(true)
    expect(scope.count).toBe(42)
    expect(scope.blockedCount).toBe(1)
    expect(scope.summary).toContain('affects 42 parts')
    expect(scope.summary).toContain('Part 0')
    expect(scope.summary).not.toContain('Part 41')
    expect(scope.summary).not.toContain('(inaccessible)')
  })
})

describe('face page lookup', () => {
  it('distinguishes solid from mapped faces', () => {
    const part = createPrimitivePart({ id: 'p1', name: 'Box', kind: 'box' })
    const document0 = createProject({ parts: [part] })
    const solidFaceId = part.mesh.faces[0]!.id
    expect(isSolidFace(document0, 'p1', solidFaceId)).toBe(true)
    expect(textureIdForFace(document0, 'p1', solidFaceId)).toBeNull()

    const allocated = allocateUv(document0, 'p1', [solidFaceId])
    expect(isSolidFace(allocated.document, 'p1', solidFaceId)).toBe(false)
    expect(textureIdForFace(allocated.document, 'p1', solidFaceId)).not.toBeNull()

    expect(isSolidFace(document0, null, solidFaceId)).toBe(false)
    expect(textureIdForFace(document0, 'p1', 'missing-face')).toBeNull()
  })
})

describe('describePaintTarget', () => {
  it('builds part, face, page, and channel labels', () => {
    const target = describePaintTarget({
      partName: 'Hull',
      faceId: 'face-7',
      faceIsSolid: true,
      facePageId: null,
      pageLabel: 'Atlas page',
      pageIndex: 1,
      pageCount: 42,
      channel: 'height',
    })
    expect(target.partLabel).toBe('Hull')
    expect(target.faceLabel).toBe('Face face-7 · solid')
    expect(target.pageLabel).toBe('Atlas page · page 2 / 42')
    expect(target.channelLabel).toBe('Height')
    expect(paintChannelLabel('color')).toBe('Color')
  })

  it('falls back to explicit empty labels', () => {
    const target = describePaintTarget({
      partName: null,
      faceId: null,
      faceIsSolid: false,
      facePageId: null,
      pageLabel: null,
      pageIndex: -1,
      pageCount: 0,
      channel: 'color',
    })
    expect(target.partLabel).toBe('No part selected')
    expect(target.faceLabel).toBe('No face selected')
    expect(target.pageLabel).toBe('No page')
  })
})
