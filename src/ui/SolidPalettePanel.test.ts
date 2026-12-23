import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createProject, type ProjectDocument } from '../editor/document'
import { createSampleDocument } from '../editor/document.fixtures'
import { createPartViewState } from '../editor/editability'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from '../scripting/liveEditorApi'
import { inspectSolidPalette } from '../scripting/solidPalette'
import {
  isSolidPaletteDraftStale,
  pinSolidPaletteDraft,
  planPaletteChange,
  SolidPalettePanel,
} from './SolidPalettePanel'

describe('SolidPalettePanel', () => {
  it('starts collapsed with a single palette disclosure', () => {
    const api = { inspectDetails: vi.fn(), execute: vi.fn() }
    const markup = renderToStaticMarkup(createElement(SolidPalettePanel, {
      api,
      revision: 7,
      partIds: ['sail'], document: createProject({ id: 'p', name: 'Test' }),
      onApplied: vi.fn(),
    }))
    expect(markup).toContain('Solid palette')
    expect(markup).toContain('<details')
    expect(markup).not.toContain('Apply palette change')
    expect(api.inspectDetails).not.toHaveBeenCalled()
  })

  it('renders the Paint entry point scoped to the current selection', () => {
    const markup = renderToStaticMarkup(createElement(SolidPalettePanel, {
      api: { execute: vi.fn() },
      revision: 3,
      partIds: ['sail', 'trim'],
      document: createProject({ id: 'p', name: 'Test' }),
      onApplied: vi.fn(),
    }))
    expect(markup).toContain('data-solid-palette-panel')
    expect(markup).toContain('data-solid-palette-selection-count="2"')
    expect(markup).toContain('Solid palette')
  })

  it('invalidates a draft pin on revision, selection or document change', () => {
    const document: ProjectDocument = createProject({ id: 'p', name: 'Test' })
    const pin = pinSolidPaletteDraft(7, ['sail'], document)
    expect(isSolidPaletteDraftStale(pin, 7, ['sail'], document)).toBe(false)
    expect(isSolidPaletteDraftStale(pin, 8, ['sail'], document)).toBe(true)
    expect(isSolidPaletteDraftStale(pin, 7, ['trim'], document)).toBe(true)
    expect(isSolidPaletteDraftStale(pin, 7, ['sail'], createProject({ id: 'p2', name: 'Other' }))).toBe(true)
  })
})

describe('SolidPalettePanel session application (oxt0)', () => {
  const faceColors = (document: ProjectDocument) =>
    JSON.stringify(document.parts.flatMap(part => part.mesh.faces.map(face => face.baseColor)))

  function setup(viewState?: ReturnType<typeof createPartViewState>) {
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({
      session,
      ...(viewState ? { getPartViewState: () => viewState } : {}),
    })
    const document = session.document
    const inventory = inspectSolidPalette(document)
    const plan = planPaletteChange(inventory, ['240,210,80,255'], 2, 0)
    return { session, api, document, inventory, plan }
  }

  it('applies a solid-only remap in one undo step and skips mapped faces', () => {
    const { session, api, document, inventory, plan } = setup()
    expect(inventory.exclusions.mapped).toBe(1)
    expect(plan.affected).toBe(1)
    const before = faceColors(document)
    const result = api.execute({ dslVersion: 1, baseRevision: session.revision, chunks: plan.chunks })
    expect(result.ok).toBe(true)
    const applied = session.document
    const sign = applied.parts.find(part => part.id === 'part-sign')!
    const wall = applied.parts.find(part => part.id === 'part-wall')!
    expect(sign.mesh.faces[0].baseColor).toEqual([255, 255, 160, 255])
    expect(wall.mesh.faces[0].baseColor).toEqual([180, 170, 150, 255])
    expect(session.undo()).toBe(true)
    expect(faceColors(session.document)).toBe(before)
  })

  it('rejects applying a stale-revision plan without changing colors', () => {
    const { session, api, plan } = setup()
    expect(api.execute({ dslVersion: 1, baseRevision: session.revision, chunks: plan.chunks }).ok).toBe(true)
    const afterFirst = faceColors(session.document)
    // The pin (revision) captured before the first apply is now stale.
    const stale = api.execute({ dslVersion: 1, baseRevision: session.revision - 1, chunks: plan.chunks })
    expect(stale.ok).toBe(false)
    expect(faceColors(session.document)).toBe(afterFirst)
  })

  it('refuses locked and hidden parts through the existing api guards', () => {
    for (const viewState of [
      createPartViewState({ lockedPartIds: ['part-sign'] }),
      createPartViewState({ hiddenPartIds: ['part-sign'] }),
    ]) {
      const { session, api, document, plan } = setup(viewState)
      const before = faceColors(document)
      const result = api.execute({ dslVersion: 1, baseRevision: session.revision, chunks: plan.chunks })
      expect(result.ok).toBe(false)
      expect(faceColors(session.document)).toBe(before)
    }
  })
})

it('previews both sides from originals, leaves trim alone and rounds only once', () => {
  const inventory = {
    examinedFaceCount: 4100, protectedFaceCount: 1,
    exclusions: { mapped: 1, materialBound: 0, alpha: 0 },
    partTotals: [{ partId: 'front', eligible: 4096, protected: 1 }, { partId: 'back', eligible: 3, protected: 0 }],
    colors: [
      { color: [5,5,5,255] as const, eligibleFaceCount: 4098, partIds: ['front','back'] },
      { color: [47,31,11,255] as const, eligibleFaceCount: 1, partIds: ['front'] },
    ],
  }
  const selected = ['5,5,5,255']
  const plan = planPaletteChange(inventory, selected, 1.5, 0)
  expect(plan.affected).toBe(4098)
  expect(plan.targets.get(selected[0])).toEqual([8,8,8,255])
  expect(plan.chunks[0].commands.map(c => c.selector.partId)).toEqual(['front','front','back'])
  expect(planPaletteChange(inventory, selected, 1, 0).chunks).toEqual([])
  expect(planPaletteChange(inventory, [], 1.5, 0).affected).toBe(0)
})
