import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import CommandSearch, { rankEditorCommands, type EditorCommand } from './CommandSearch'

const commands: EditorCommand[] = [
  { id: 'frame', label: 'Frame scene', aliases: ['show all', 'focus everything'], title: 'Center the scene', run: vi.fn() },
  { id: 'bevel', label: 'Round selected edges', aliases: ['bevel', 'round edges'], title: 'Preview bevel', run: vi.fn() },
  { id: 'disabled', label: 'Duplicate selected part', aliases: ['copy part'], title: 'Select a part first', disabled: true, unavailableReason: 'Select a part first', run: vi.fn() },
]

describe('CommandSearch', () => {
  it('matches plain language aliases and prefers direct label matches', () => {
    expect(rankEditorCommands(commands, 'bevel').map(({ id }) => id)).toEqual(['bevel'])
    expect(rankEditorCommands(commands, 'show all').map(({ id }) => id)).toEqual(['frame'])
    expect(rankEditorCommands(commands, '').map(({ id }) => id)).toEqual(['frame', 'bevel', 'disabled'])
  })

  it('exposes a visible Ctrl K trigger and its focus-safe search dialog', () => {
    const markup = renderToStaticMarkup(createElement(CommandSearch, { commands }))
    expect(markup).toContain('Find <kbd>Ctrl K</kbd>')
    expect(markup).toContain('aria-haspopup="dialog"')
    expect(markup).not.toContain('role="dialog"')
  })
})
