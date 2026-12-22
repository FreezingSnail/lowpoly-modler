import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import WorkspaceStatusHints, {
  workspaceHintText,
  type WorkspaceStatusHintsProps,
} from './WorkspaceStatusHints'
import { createInitialWorkspaceState } from './workspaceState'

function renderHints(
  overrides: Partial<WorkspaceStatusHintsProps> = {},
): string {
  return renderToStaticMarkup(
    createElement(WorkspaceStatusHints, {
      workspace: createInitialWorkspaceState(),
      toolLabel: 'Move',
      selectionLabel: 'no selection',
      statusMessage: null,
      ...overrides,
    }),
  )
}

describe('WorkspaceStatusHints', () => {
  it('shows workspace label, hint, tool/selection meta and shortcut legend', () => {
    const markup = renderHints()
    expect(markup).toContain('data-workspace-status-hints=""')
    expect(markup).toContain('Model (Object)')
    expect(markup).toContain('data-workspace-status-hint=""')
    expect(markup).toContain('Move · no selection')
    expect(markup).toContain('1–3 Tools · 4 Shape · 5 Paint · 6 Animate')
    expect(markup).not.toContain('data-workspace-status-current')
  })

  it('gives each workspace a specific hint including Render return path', () => {
    expect(
      workspaceHintText({
        workspace: 'model',
        modelSubmode: 'shape',
        renderReturn: null,
      }),
    ).toContain('Shape actions are in the inspector')
    expect(
      workspaceHintText({
        workspace: 'paint',
        modelSubmode: 'object',
        renderReturn: null,
      }),
    ).toContain('normal baking is in the inspector')
    expect(
      workspaceHintText({
        workspace: 'animate',
        modelSubmode: 'object',
        renderReturn: null,
      }),
    ).toContain('lower timeline dock')
    expect(
      workspaceHintText({
        workspace: 'render',
        modelSubmode: 'shape',
        renderReturn: 'model',
      }),
    ).toContain('Model (Shape)')
    const render = renderHints({
      workspace: {
        workspace: 'render',
        modelSubmode: 'object',
        renderReturn: 'paint',
      },
      statusMessage: 'Render · presentation view',
    })
    expect(render).toContain('Render (from Paint)')
    expect(render).toContain('data-workspace-status-current=""')
    expect(render).toContain('Render · presentation view')
  })
})
