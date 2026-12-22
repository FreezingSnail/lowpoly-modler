import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createProject } from '../editor/document'
import MyProps from './MyProps'

describe('MyProps entry point', () => {
  it('shows the manager opener and keeps saving unavailable without a selection', () => {
    const markup = renderToStaticMarkup(createElement(MyProps, {
      document: createProject(), selectedIds: [], onInsert: vi.fn(), onStatus: vi.fn(),
    }))
    expect(markup).toContain('Manage My Props')
    expect(markup).not.toContain('aria-modal="true"')
  })
})
