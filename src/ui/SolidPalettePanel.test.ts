import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createProject } from '../editor/document'
import { planPaletteChange, SolidPalettePanel } from './SolidPalettePanel'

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
