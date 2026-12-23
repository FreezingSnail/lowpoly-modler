import { describe, expect, it } from 'vitest'
import { createPart, createProject, type ProjectDocument } from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { allocateUv } from '../paint/allocateUv'
import { inspectSolidPalette } from '../scripting/solidPalette'
import { planPaletteChange } from './SolidPalettePanel'
import {
  clampPaintPanelWidth,
  describePaintScope,
  describePaintScopeReadout,
  describePaintTarget,
  filterPaintPages,
  isPaintDraftStale,
  isSolidFace,
  paintChannelLabel,
  paintDraftDiscardReason,
  pinPaintDraft,
  PAINT_PANEL_DEFAULT_WIDTH,
  PAINT_PANEL_MAX_WIDTH,
  PAINT_PANEL_MIN_WIDTH,
  textureIdForFace,
  type PaintDraftPin,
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

/** X11 fixture: shared atlas page (Alpha owner, Beta consumer), Gamma own page. */
function scopeFixture(): ProjectDocument {
  const quad = (
    id: string,
    name: string,
    faces: Array<Record<string, unknown>>,
  ) => createPart({
    id,
    name,
    mesh: {
      vertices: [
        { id: `${id}-v0`, position: { x: -1, y: -1, z: 0 } },
        { id: `${id}-v1`, position: { x: 1, y: -1, z: 0 } },
        { id: `${id}-v2`, position: { x: 1, y: 1, z: 0 } },
        { id: `${id}-v3`, position: { x: -1, y: 1, z: 0 } },
      ],
      faces: faces.map((face, i) => {
        const merged = {
          id: `${id}-f${i}`,
          vertexIds: [`${id}-v0`, `${id}-v1`, `${id}-v2`, `${id}-v3`],
          baseColor: [180, 170, 160, 255],
          textureId: null as string | null,
          slot: null as number | null,
          uvs: null as Array<{ u: number; v: number }> | null,
          ...face,
        }
        if (merged.textureId !== null) {
          merged.slot = i
          merged.uvs = [
            { u: 0, v: 0 }, { u: 1, v: 0 }, { u: 1, v: 1 }, { u: 0, v: 1 },
          ]
        }
        return merged
      }),
    },
  } as never)
  const pixels = new Uint8Array(8 * 8 * 4).fill(255)
  return createProject({
    id: 'x11-fixture',
    name: 'X11 fixture',
    parts: [
      quad('alpha', 'Alpha', [{ textureId: 'shared' }]),
      quad('beta', 'Beta', [{ textureId: 'shared' }]),
      quad('gamma', 'Gamma', [{ textureId: 'own' }]),
      quad('delta', 'Delta', [{}, {}]),
      quad('mixed', 'Mixed', [
        {}, // eligible solid
        { textureId: 'mixedpage' }, // mapped → protected
        { materialId: 'mat-1' }, // material-bound → protected
        { baseColor: [10, 20, 30, 128] }, // alpha → protected
      ]),
    ],
    textures: [
      { id: 'shared', ownerPartId: 'alpha', width: 8, height: 8, pixels },
      { id: 'own', ownerPartId: 'gamma', width: 8, height: 8, pixels },
      { id: 'mixedpage', ownerPartId: 'mixed', width: 8, height: 8, pixels },
    ],
  })
}

describe('describePaintScopeReadout (X11)', () => {
  it('shared page names the non-current owner and all affected parts', () => {
    const doc = scopeFixture()
    const readout = describePaintScopeReadout(doc, {
      partId: 'beta', faceId: 'beta-f0', channel: 'color',
    })
    expect(readout.kind).toBe('texture')
    expect(readout.scopeLabel).toBe('Texture painting')
    expect(readout.ownerPartId).toBe('alpha')
    expect(readout.ownerLabel).toBe('Alpha')
    expect(readout.ownerIsCurrentPart).toBe(false)
    expect(readout.affectedPartIds).toEqual(['alpha', 'beta'])
    expect(readout.affectedFaceCount).toBe(2)
    expect(readout.affectedPageCount).toBe(1)
    expect(readout.summary).toContain("Page 'shared' owned by Alpha")
    expect(readout.summary).toContain('shared atlas')
    expect(readout.pageReachPartCount).toBe(2)
    expect(readout.accessiblePartCount).toBe(2)
    expect(readout.summary).toContain('across 2 part(s)')
  })

  it('independent prop with its own page affects exactly one part', () => {
    const doc = scopeFixture()
    const readout = describePaintScopeReadout(doc, {
      partId: 'gamma', faceId: 'gamma-f0', channel: 'height',
    })
    expect(readout.kind).toBe('texture')
    expect(readout.ownerIsCurrentPart).toBe(true)
    expect(readout.affectedPartIds).toEqual(['gamma'])
    expect(readout.affectedFaceCount).toBe(1)
    expect(readout.channelLabel).toBe('Height')
    expect(readout.summary).toContain('Texture painting · Height')
    expect(readout.summary).toContain('(this part)')
  })

  it('Color vs Height channel labels stay correct for the same target', () => {
    const doc = scopeFixture()
    const color = describePaintScopeReadout(doc, { partId: 'gamma', faceId: 'gamma-f0', channel: 'color' })
    const height = describePaintScopeReadout(doc, { partId: 'gamma', faceId: 'gamma-f0', channel: 'height' })
    expect(color.channelLabel).toBe('Color')
    expect(height.channelLabel).toBe('Height')
    expect(color.summary).toContain('Texture painting · Color')
    expect(height.summary).toContain('Texture painting · Height')
    expect(color.affectedPartIds).toEqual(height.affectedPartIds)
  })

  it('solid scope counts match the Solid Palette oracle; mapped/material/alpha counted protected, not affected', () => {
    const doc = scopeFixture()
    const readout = describePaintScopeReadout(doc, {
      partId: 'mixed', faceId: 'mixed-f0', channel: 'color',
    })
    const inventory = inspectSolidPalette({
      ...doc,
      parts: doc.parts.filter((p) => p.id === 'mixed'),
    })
    expect(readout.kind).toBe('solid')
    expect(readout.scopeLabel).toBe('Solid palette recolor')
    expect(readout.solid).toEqual({
      eligibleFaceCount: inventory.partTotals[0]!.eligible,
      protectedFaceCount: inventory.partTotals[0]!.protected,
      examinedFaceCount: inventory.examinedFaceCount,
      colorCount: inventory.colors.length,
    })
    expect(readout.solid!.eligibleFaceCount).toBe(1)
    expect(readout.solid!.protectedFaceCount).toBe(3)
    expect(readout.affectedFaceCount).toBe(1)
    expect(readout.summary).toContain('Solid palette scope')
    expect(readout.summary).toContain('Solid Palette panel applies selection-wide — its affected count may differ')
    expect(readout.summary).toContain('(color operation)')
  })

  it('locked/hidden parts sharing a page are counted blocked, not silently affected', () => {
    const doc = scopeFixture()
    const readout = describePaintScopeReadout(doc, {
      partId: 'beta', faceId: 'beta-f0', channel: 'color',
      lockedPartIds: new Set(['alpha']),
    })
    expect(readout.blockedPartCount).toBe(1)
    expect(readout.blockedFaceCount).toBe(1)
    expect(readout.pageReachPartCount).toBe(2)
    expect(readout.pageReachFaceCount).toBe(2)
    expect(readout.accessiblePartCount).toBe(1)
    expect(readout.accessibleFaceCount).toBe(1)
    expect(readout.affectedPartIds).toEqual(['beta'])
    expect(readout.summary).toContain('1 inaccessible (locked/hidden)')
    expect(readout.summary).toContain('used by 2 face(s) across 2 part(s)')
  })

  it('invalidated targets read out safely without throwing', () => {
    const doc = scopeFixture()
    expect(() => describePaintScopeReadout(doc, { partId: 'gone', faceId: 'x', channel: 'color' })).not.toThrow()
    const deletedPart = describePaintScopeReadout(doc, { partId: 'gone', faceId: 'x', channel: 'color' })
    expect(deletedPart.kind).toBe('invalid')
    expect(deletedPart.affectedPartCount).toBe(0)
    expect(deletedPart.reason).toContain('no longer exists')
    const deletedFace = describePaintScopeReadout(doc, { partId: 'beta', faceId: 'gone', channel: 'height' })
    expect(deletedFace.kind).toBe('invalid')
    expect(deletedFace.channelLabel).toBe('Height')
    const noFace = describePaintScopeReadout(doc, { partId: 'beta', faceId: null, channel: 'color' })
    expect(noFace.kind).toBe('none')
    expect(noFace.reason).toContain('No face selected')
    const noPart = describePaintScopeReadout(doc, { partId: null, faceId: null, channel: 'color' })
    expect(noPart.kind).toBe('none')
  })

  it('M2 diverged: readout describes the ACTIVE page, not the selected face page', () => {
    const doc = scopeFixture()
    const readout = describePaintScopeReadout(doc, {
      partId: 'beta', faceId: 'beta-f0', channel: 'color',
      activePageId: 'own', pageLabel: 'Gamma page',
    })
    expect(readout.pageId).toBe('own')
    expect(readout.ownerLabel).toBe('Gamma')
    expect(readout.affectedPartIds).toEqual(['gamma'])
    expect(readout.summary).toContain("Page 'Gamma page' owned by Gamma")
    expect(readout.summary).toContain("(selected face is on page 'shared')")
  })

  it('M2/M3 deleted active page is invalid without throwing; hidden parts blocked', () => {
    const doc = scopeFixture()
    const deleted = describePaintScopeReadout(doc, {
      partId: 'beta', faceId: 'beta-f0', channel: 'color', activePageId: 'gone-page',
    })
    expect(deleted.kind).toBe('invalid')
    expect(deleted.reason).toContain('Active paint page no longer exists')
    const hidden = describePaintScopeReadout(doc, {
      partId: 'beta', faceId: 'beta-f0', channel: 'color',
      hiddenPartIds: new Set(['alpha']),
    })
    expect(hidden.blockedPartCount).toBe(1)
    expect(hidden.affectedPartIds).toEqual(['beta'])
  })

  it('demo: one finger face (texture, 1 face/page) vs assembly Solid Palette theme (whole selection)', () => {
    const doc = scopeFixture()
    // Finger: single mapped face on its own page.
    const finger = describePaintScopeReadout(doc, { partId: 'gamma', faceId: 'gamma-f0', channel: 'color' })
    expect(finger.affectedFaceCount).toBe(1)
    expect(finger.scopeLabel).toBe('Texture painting')
    // Assembly theme: Solid Palette plans across the whole selection.
    const selection = doc.parts.filter((p) => p.id === 'mixed' || p.id === 'delta')
    const inventory = inspectSolidPalette({ ...doc, parts: selection })
    const selectedColors = inventory.colors.map((c) => c.color.join(','))
    const plan = planPaletteChange(inventory, selectedColors, 1.5, 0)
    expect(plan.affected).toBeGreaterThan(finger.affectedFaceCount)
    const solidFace = describePaintScopeReadout(doc, { partId: 'mixed', faceId: 'mixed-f0', channel: 'color' })
    expect(solidFace.scopeLabel).not.toBe(finger.scopeLabel)
    expect(solidFace.scopeLabel).toContain('Solid palette')
  })
})

describe('paint draft pin (X11)', () => {
  const pin: PaintDraftPin = { partId: 'beta', textureId: 'shared', channel: 'color' }

  it('part switch during draft discards before writing to the new part; session untouched', () => {
    const doc = scopeFixture()
    const session = new EditorSession(doc)
    const revisionBefore = session.revision
    const next = pinPaintDraft({ partId: 'gamma', textureId: 'own', channel: 'color' })
    expect(isPaintDraftStale(pin, next)).toBe(true)
    expect(paintDraftDiscardReason(pin, next)).toContain('part changed')
    expect(session.revision).toBe(revisionBefore)
    expect(session.document).toBe(doc)
  })

  it('channel switch Color→Height discards; same context keeps the draft', () => {
    expect(isPaintDraftStale(pin, { ...pin, channel: 'height' })).toBe(true)
    expect(paintDraftDiscardReason(pin, { ...pin, channel: 'height' })).toContain('channel changed')
    expect(isPaintDraftStale(pin, { ...pin })).toBe(false)
    expect(paintDraftDiscardReason(pin, { ...pin })).toBeNull()
  })

  it('page switch on a shared atlas also discards', () => {
    expect(paintDraftDiscardReason(pin, { ...pin, textureId: 'own' })).toContain('page changed')
  })

  it('M4 face-scoped seed pin discards on face switch; page-scoped pin is face-agnostic', () => {
    const seedPin: PaintDraftPin = { ...pin, faceId: 'beta-f0' }
    expect(isPaintDraftStale(seedPin, { ...seedPin, faceId: 'beta-f1' })).toBe(true)
    expect(paintDraftDiscardReason(seedPin, { ...seedPin, faceId: 'beta-f1' })).toContain('selected face changed')
    expect(isPaintDraftStale(seedPin, { ...seedPin })).toBe(false)
    // Page-scoped (staged normal) pin omits faceId: face moves keep the draft.
    expect(isPaintDraftStale(pin, { ...pin, faceId: 'anything' })).toBe(false)
  })
})

