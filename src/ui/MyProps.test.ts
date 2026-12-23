import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createProject } from '../editor/document'
import type { StoredPropMetadata } from '../storage/propLibrary'
import { capturePropFragment } from '../editor/propFragment'
import { saveSessionProp } from '../storage/propLibrary'
import { buildProp } from '../editor/propCatalog'
import MyProps, { personalPropBrowserEntry } from './MyProps'

describe('MyProps entry point', () => {
  it('shows the manager opener and keeps saving unavailable without a selection', () => {
    const markup = renderToStaticMarkup(createElement(MyProps, {
      document: createProject(), selectedIds: [], onInsert: vi.fn(), onStatus: vi.fn(),
    }))
    expect(markup).toContain('Manage My Props')
    expect(markup).not.toContain('aria-modal="true"')
  })

  it('maps metadata without decoding the payload or trusting a thumbnail field', () => {
    const entry = personalPropBrowserEntry({
      id: 'saved-wheel', name: 'Saved Wheel', tags: ['wheel'], partCount: 3, groupCount: 1,
      createdAt: 10, revision: 4, favorite: true, collectionIds: [],
      thumbnail: '<svg onload="alert(1)">not trusted</svg>',
    } as unknown as StoredPropMetadata)
    expect(entry).toMatchObject({ id: 'saved-wheel', name: 'Saved Wheel', provider: 'my-prop', revision: 4, favorite: true })
    expect(entry).not.toHaveProperty('thumbnail')
  })

  it('keeps session-only props available for lazy preview lookup by revision', () => {
    const source = buildProp('wheel')
    const root = source.groups[0]!.id
    const row = saveSessionProp(capturePropFragment(source, [root], { id: `session-preview-${Date.now()}` }))
    const entry = personalPropBrowserEntry(row)
    expect(entry).toMatchObject({ provider: 'my-prop', revision: row.revision, name: row.name })
    expect(entry).not.toHaveProperty('thumbnail')
  })
})
