import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import DirtyProjectDialog from './DirtyProjectDialog'

function renderDialog(
  overrides: { busy?: boolean; message?: string | null } = {},
) {
  return renderToStaticMarkup(
    createElement(DirtyProjectDialog, {
      projectName: 'Crate project',
      replacementLabel: 'opening Other.lowpoly',
      busy: overrides.busy ?? false,
      message: overrides.message ?? null,
      onSave: vi.fn(),
      onDiscard: vi.fn(),
      onCancel: vi.fn(),
    }),
  )
}

describe('dirty project dialog markup', () => {
  it('offers Save, Discard, and Cancel for the scoped replacement', () => {
    const markup = renderDialog()

    expect(markup).toContain('data-dirty-project-dialog')
    expect(markup).toContain('Unsaved changes')
    expect(markup).toContain('Crate project')
    expect(markup).toContain('opening Other.lowpoly')
    expect(markup).toContain('data-dirty-project-save')
    expect(markup).toContain('>Save<')
    expect(markup).toContain('data-dirty-project-discard')
    expect(markup).toContain('Discard changes')
    expect(markup).toContain('data-dirty-project-cancel')
    expect(markup).toContain('>Cancel<')
    expect(markup).not.toContain('data-dirty-project-message')
  })

  it('shows the dependent save outcome and disables every action while busy', () => {
    const markup = renderDialog({
      busy: true,
      message: 'Save failed · unsaved changes kept',
    })

    expect(markup).toContain('data-dirty-project-message')
    expect(markup).toContain('Save failed · unsaved changes kept')
    expect(markup).toContain('Saving…')
    expect(markup.match(/<button/g)).toHaveLength(3)
    for (const action of [
      'data-dirty-project-save',
      'data-dirty-project-discard',
      'data-dirty-project-cancel',
    ]) {
      const tag =
        markup.match(new RegExp(`<button[^>]*${action}[^>]*>`))?.[0] ?? ''
      expect(tag).toContain('disabled')
    }
  })
})
