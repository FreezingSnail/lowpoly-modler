import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import PropBrowser, { filterPropBrowserEntries, propBrowserThumbnailKey, thumbnailFallbackAfterError, withBoundedThumbnailOverride, type PropBrowserProps } from './PropBrowser'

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

  it('filters built-ins, My Props, Favorites and Recent independently', () => {
    const entries = [
      { id: 'stool', name: 'Stool', category: 'Furniture', tags: ['wood'], provider: 'built-in' as const, recent: true },
      { id: 'wheel', name: 'Wheel', category: 'Transport', tags: ['rubber'], provider: 'built-in' as const, favorite: true },
      { id: 'lamp', name: 'Lamp', category: 'Lighting', tags: ['metal'], provider: 'my-prop' as const, favorite: true, recent: true },
    ]
    expect(filterPropBrowserEntries(entries, 'Built-in', '').map((entry) => entry.id)).toEqual(['stool', 'wheel'])
    expect(filterPropBrowserEntries(entries, 'My Props', '').map((entry) => entry.id)).toEqual(['lamp'])
    expect(filterPropBrowserEntries(entries, 'Favorites', '').map((entry) => entry.id)).toEqual(['wheel', 'lamp'])
    expect(filterPropBrowserEntries(entries, 'Recent', '').map((entry) => entry.id)).toEqual(['stool', 'lamp'])
    expect(filterPropBrowserEntries(entries, 'Favorites', 'metal').map((entry) => entry.id)).toEqual(['lamp'])
  })

  it('includes virtual provider categories and marks favorites in the browser', () => {
    const html = renderToStaticMarkup(createElement(PropBrowser, {
      ...base,
      entries: [{ id: 'lamp', name: 'Lamp', category: 'Lighting', tags: [], provider: 'my-prop', favorite: true, recent: true }],
      onInsert: vi.fn(),
    }))
    for (const category of ['Built-in', 'My Props', 'Favorites', 'Recent']) expect(html).toContain(category)
    expect(html).toContain('aria-label="Favorite"')
  })

  it('offers an explicit Place action alongside insertion for catalog entries', () => {
    const html = renderToStaticMarkup(createElement(PropBrowser, {
      ...base,
      entries: [{ id: 'wheel', name: 'Wheel', category: 'Transport', tags: ['cart'] }],
      onInsert: vi.fn(),
      onPlace: vi.fn(),
    }))
    expect(html).toContain('data-prop-card="wheel"')
    expect(html).toContain('Place')
    expect(html).toContain('prop-browser__card-add')
  })

  it('browses without committing and requires an explicit Build transition', () => {
    const html = renderToStaticMarkup(createElement(PropBrowser, {
      ...base,
      entries: [{ id: 'wheel', name: 'Wheel', category: 'Transport', tags: ['cart'] }],
      browseOnly: true,
      selectedBrowseId: 'wheel',
      onChooseForBuild: vi.fn(),
      onSwitchToBuild: vi.fn(),
    }))
    expect(html).toContain('Browse props')
    expect(html).toContain('Switch to Build')
    expect(html).toContain('aria-pressed="true"')
    expect(html).not.toContain('>Place</button>')
    expect(html).toContain('disabled=""')
  })

  it('keeps quick-copy controls and an optional frame action available', () => {
    const html = renderToStaticMarkup(createElement(PropBrowser, {
      ...base,
      entries: [{ id: 'wheel', name: 'Wheel', category: 'Transport', tags: [], provider: 'built-in', motionDescription: 'The wheel turns at its axle.' }],
      query: 'wheel',
      category: 'Transport',
      keepOpen: true,
      onKeepOpenChange: vi.fn(),
      recentlyAddedName: 'Wheel',
      onFrameAddedProp: vi.fn(),
    }))
    expect(html).toContain('Clear filters')
    expect(html).toContain('Keep open for quick copies')
    expect(html).toContain('Frame added prop · Wheel')
    expect(html).toContain('data-prop-key="built-in:wheel"')
    expect(html).toContain('The wheel turns at its axle.')
  })

  it('falls back from failed generated art to the catalog thumbnail and then to a silhouette', () => {
    expect(thumbnailFallbackAfterError('data:image/svg+xml,generated', 'data:image/svg+xml,fallback', false)).toBe('data:image/svg+xml,fallback')
    expect(thumbnailFallbackAfterError('data:image/svg+xml,fallback', 'data:image/svg+xml,fallback', true)).toBeNull()
    expect(thumbnailFallbackAfterError('data:image/svg+xml,generated', undefined, false)).toBeNull()
  })

  it('separates preview cache entries by provider, saved revision and format revision', () => {
    const first = propBrowserThumbnailKey({ id: 'wheel', name: 'Wheel', category: 'My Props', tags: [], provider: 'my-prop', revision: 1 }, 'geometry-v1')
    const nextRevision = propBrowserThumbnailKey({ id: 'wheel', name: 'Wheel', category: 'My Props', tags: [], provider: 'my-prop', revision: 2 }, 'geometry-v1')
    const nextFormat = propBrowserThumbnailKey({ id: 'wheel', name: 'Wheel', category: 'My Props', tags: [], provider: 'my-prop', revision: 1 }, 'geometry-v2')
    expect(new Set([first, nextRevision, nextFormat]).size).toBe(3)
  })

  it('bounds mounted thumbnail overrides while retaining the latest entries', () => {
    let cache: ReadonlyMap<string, string> = new Map()
    for (let index = 0; index < 100; index += 1) cache = withBoundedThumbnailOverride(cache, `preview-${index}`, `data:${index}`)
    expect(cache.size).toBe(64)
    expect(cache.has('preview-0')).toBe(false)
    expect(cache.get('preview-99')).toBe('data:99')
  })
})
