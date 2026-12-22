import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import PropBrowser, { type PropBrowserProps } from './PropBrowser'

const base: PropBrowserProps = {
  primitiveOptions: [
    { kind: 'box', label: 'Box' }, { kind: 'cylinder', label: 'Cylinder' },
    { kind: 'tube', label: 'Tube' }, { kind: 'sphere', label: 'Sphere' },
    { kind: 'plane', label: 'Plane' }, { kind: 'wedge', label: 'Wedge' },
    { kind: 'pyramid', label: 'Pyramid' }, { kind: 'chamfered-box', label: 'Chamfered Box' },
    { kind: 'car-body', label: 'Car Body' },
  ],
  addSegments: 8,
  addSmoothShading: false,
  setAddSegments: vi.fn(), setAddSmoothShading: vi.fn(),
  handleAdd: vi.fn(), onClose: vi.fn(),
}

describe('PropBrowser', () => {
  it('shows all basic shapes and labeled round shape options', () => {
    const html = renderToStaticMarkup(createElement(PropBrowser, base))
    for (const name of ['Box', 'Cylinder', 'Tube', 'Sphere', 'Plane', 'Wedge', 'Pyramid', 'Chamfered Box', 'Car Body']) expect(html).toContain(name)
    expect(html).toContain('Round shape sides')
    expect(html).toContain('Smooth shading')
    expect(html).toContain('Search shapes and props')
  })

  it('exposes categories and optional library entries accessibly', () => {
    const html = renderToStaticMarkup(createElement(PropBrowser, {
      ...base, entries: [{ id: 'stool', name: 'Stool', category: 'Furniture', tags: ['seat', 'wood'] }], onInsert: vi.fn(),
    }))
    expect(html).toContain('Furniture')
    expect(html).toContain('Stool')
    expect(html).toContain('aria-pressed="true"')
    expect(html).toContain('aria-live="polite"')
  })
})
