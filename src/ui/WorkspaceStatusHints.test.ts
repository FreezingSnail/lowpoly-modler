import { readFileSync } from 'node:fs'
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
    expect(markup).toContain('data-workspace-status-label="">Build</span>')
    expect(markup).toContain('data-workspace-status-hint=""')
    expect(markup).toContain('Move · no selection')
    expect(markup).toContain('1–3 Tool rail · 4 Edit shape · 5 Paint · 6 Animate')
    expect(markup).not.toContain('data-workspace-status-current')
    // X1: exactly one operation live region, mounted even when idle.
    expect(markup.match(/aria-live=/g)).toHaveLength(1)
    expect(markup).toContain('data-operation-live-region=""')
  })

  it('gives each workspace a specific hint including Render return path', () => {
    expect(
      workspaceHintText({
        workspace: 'model',
        modelSubmode: 'shape',
        renderReturn: null,
      }),
    ).toContain('Edit shape actions are in the inspector')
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
    ).toContain('Edit shape')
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

  it('X1: one operation live region; rapid operations replace, not stack', () => {
    const first = renderHints({ statusMessage: 'First operation failed · retry' })
    const second = renderHints({ statusMessage: 'Second operation done' })
    for (const markup of [first, second]) {
      expect(markup.match(/data-operation-live-region=/g)).toHaveLength(1)
      expect(markup.match(/aria-live=/g)).toHaveLength(1)
    }
    expect(first).toContain('First operation failed · retry')
    expect(first).not.toContain('Second operation done')
    expect(second).toContain('Second operation done')
    expect(second).not.toContain('First operation failed')
  })

  it('X1 repair: no second operation-result live region in App/RenderBar/Shell sources', () => {
    // Surfaces whose handlers also setStatus (or whose text operationFeedback
    // routes into the hints region) must be visual-only echoes: no
    // role=status/alert and no aria-live on their element.
    const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8')
    const renderBar = readFileSync(
      new URL('./WorkspaceRenderBar.tsx', import.meta.url),
      'utf8',
    )
    const shell = readFileSync(
      new URL('./WorkspaceShell.tsx', import.meta.url),
      'utf8',
    )
    const forbidNear = (source: string, marker: string) => {
      const at = source.indexOf(marker)
      expect(at, marker).toBeGreaterThan(-1)
      const window = source.slice(Math.max(0, at - 400), at + 400)
      expect(window, marker).not.toMatch(/role="(status|alert)"/)
      expect(window, marker).not.toMatch(/aria-live=/)
    }
    for (const marker of [
      'data-align-distribute-reason',
      'data-join-outcome',
      'data-weld-outcome',
      'data-import-progress',
      'data-import-error-inline',
      'data-file-error-inline',
      'data-camera-pilot-banner=',
    ]) {
      forbidNear(app, marker)
    }
    forbidNear(renderBar, 'data-export-error-inline')
    // Shell footer is not a live region (its status slot holds the hints).
    const footerAt = shell.indexOf('data-workspace-slot="status"')
    expect(footerAt).toBeGreaterThan(-1)
    expect(shell.slice(footerAt - 200, footerAt + 200)).not.toMatch(
      /aria-live=|role="status"/,
    )
    // The only operation-result live region is the hints span itself.
    const hints = readFileSync(
      new URL('./WorkspaceStatusHints.tsx', import.meta.url),
      'utf8',
    )
    expect(hints.match(/aria-live=/g)).toHaveLength(1)
    expect(hints).toContain('data-operation-live-region')
  })
})
