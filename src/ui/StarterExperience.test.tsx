import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { StarterGuide, StarterSurface } from './StarterExperience'

describe('starter experience UI', () => {
  it('offers empty, open and all three editable starters with a saved skip choice', () => {
    const html = renderToStaticMarkup(createElement(StarterSurface, {
      onEmpty: vi.fn(), onOpen: vi.fn(), onStarter: vi.fn(), onClose: vi.fn(),
      skipNextTime: false, onSkipChange: vi.fn(),
    }))
    for (const text of ['Empty scene','Open project','Utility cart','Scout robot','Corner store','Don’t show this chooser on startup']) {
      expect(html).toContain(text)
    }
  })

  it('starts with a short optional first build guide and provides a skip preference', () => {
    const html = renderToStaticMarkup(createElement(StarterGuide, {
      onClose: vi.fn(), onSkipChange: vi.fn(), skipNextTime: false,
    }))
    expect(html).toContain('First build · Step 1 of 3')
    expect(html).toContain('Make one change')
    expect(html).toContain('Skip this guide for future starters')
  })
})
