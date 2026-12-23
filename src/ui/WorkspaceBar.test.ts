import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import WorkspaceBar, {
  renderReturnDestinationLabel,
  workspaceBarActionForDestination,
  workspaceDestinationLabel,
  type WorkspaceBarProps,
} from './WorkspaceBar'
import { createWorkspacePanelState } from './workspaceLayout'
import { createInitialWorkspaceState, reduceWorkspace } from './workspaceState'

function renderBar(overrides: Partial<WorkspaceBarProps> = {}) {
  const props: WorkspaceBarProps = {
    workspace: createInitialWorkspaceState(),
    panelState: createWorkspacePanelState(),
    onSelectModelObject: vi.fn(),
    onSelectModelShape: vi.fn(),
    onTogglePaint: vi.fn(),
    onToggleAnimate: vi.fn(),
    onSelectRender: vi.fn(),
    onReturnFromRender: vi.fn(),
    onTogglePanel: vi.fn(),
    ...overrides,
  }
  return renderToStaticMarkup(createElement(WorkspaceBar, props))
}

function tag(markup: string, needle: string): string {
  return markup.match(new RegExp(`<[^>]*${needle}[^>]*>`))?.[0] ?? ''
}

describe('WorkspaceBar', () => {
  it('offers Model (Object/Shape), Paint, Animate and Render with shortcut hints', () => {
    const markup = renderBar()
    expect(markup).toContain('aria-label="Workspaces"')
    expect(markup).toContain('aria-label="Model workspace"')
    expect(tag(markup, 'data-mode="object"')).toContain('aria-pressed="true"')
    expect(tag(markup, 'data-mode="shape"')).toContain('aria-pressed="false"')
    expect(tag(markup, 'data-mode="shape"')).toContain('aria-keyshortcuts="4"')
    expect(tag(markup, 'data-mode="paint"')).toContain('aria-keyshortcuts="5"')
    expect(tag(markup, 'data-mode="animate"')).toContain('aria-keyshortcuts="6"')
    expect(tag(markup, 'data-workspace-tab="render"')).toContain('aria-pressed="false"')
    for (const digit of ['4', '5', '6']) {
      expect(markup).toContain(`<kbd class="mode-shortcut" aria-hidden="true">${digit}</kbd>`)
    }
    expect(markup).not.toContain('data-workspace-render-return')
  })

  it('reflects Paint, Shape and Animate workspaces without changing shortcut digits', () => {
    const shape = reduceWorkspace(createInitialWorkspaceState(), {
      type: 'toggle-shape',
    })
    expect(shape.ok).toBe(true)
    if (!shape.ok) return
    const shapeMarkup = renderBar({ workspace: shape.state })
    expect(tag(shapeMarkup, 'data-mode="shape"')).toContain('aria-pressed="true"')
    expect(tag(shapeMarkup, 'data-mode="object"')).toContain('aria-pressed="false"')
    expect(shapeMarkup).toContain('Edit shape')
    expect(shapeMarkup).toContain('data-shape-done=""')

    const paint = reduceWorkspace(shape.state, { type: 'toggle-paint' })
    if (!paint.ok) return
    const paintMarkup = renderBar({ workspace: paint.state })
    expect(tag(paintMarkup, 'data-mode="paint"')).toContain('aria-pressed="true"')
    expect(tag(paintMarkup, 'data-workspace-tab="render"')).toContain('aria-pressed="false"')

    const animate = reduceWorkspace(paint.state, { type: 'toggle-animate' })
    if (!animate.ok) return
    expect(tag(renderBar({ workspace: animate.state }), 'data-mode="animate"')).toContain(
      'aria-pressed="true"',
    )
  })

  it('labels Object as Build and offers an explicit Done action only in Shape', () => {
    const buildMarkup = renderBar()
    expect(buildMarkup).toContain('>Build</button>')
    expect(buildMarkup).not.toContain('data-shape-done=""')
    expect(buildMarkup).toContain('>Edit shape</button>')
    // X1: the panel toggle reads "Tool rail" (what it shows/hides), not the
    // ambiguous "Tools" also used for the rail's own heading.
    expect(buildMarkup).toContain('>Tool rail</button>')
    expect(buildMarkup).not.toContain('>Tools</button>')
    expect(buildMarkup).toContain('title="Build · Part actions and transforms (Model)"')
  })

  it('X1: Render entered from Build returns with the Build label', () => {
    const render = reduceWorkspace(createInitialWorkspaceState(), {
      type: 'select-workspace',
      workspace: 'render',
    })
    if (!render.ok) return
    const markup = renderBar({ workspace: render.state })
    expect(markup).toContain('Presentation · from Build')
    expect(markup).toContain('>Exit Render → Build</button>')
    expect(renderReturnDestinationLabel(render.state)).toBe('Build')
  })

  it('shows Render source, return destination and explicit exit control', () => {
    let state = createInitialWorkspaceState()
    const paint = reduceWorkspace(state, { type: 'toggle-paint' })
    if (!paint.ok) return
    state = paint.state
    const render = reduceWorkspace(state, {
      type: 'select-workspace',
      workspace: 'render',
    })
    if (!render.ok) return
    const markup = renderBar({ workspace: render.state })
    expect(tag(markup, 'data-workspace-tab="render"')).toContain('aria-pressed="true"')
    expect(markup).toContain('data-workspace-render-controls')
    expect(markup).toContain('data-workspace-render-source')
    expect(markup).toContain('Presentation · from Paint')
    expect(tag(markup, 'data-workspace-render-return')).toContain(
      'aria-label="Exit Render and return to Paint"',
    )
    expect(tag(markup, 'data-workspace-exit-render')).toContain(
      'aria-label="Exit Render and return to Paint"',
    )
    expect(markup).toContain('>Exit Render → Paint</button>')
    expect(renderReturnDestinationLabel(render.state)).toBe('Paint')

    const animateEntry = reduceWorkspace(createInitialWorkspaceState(), {
      type: 'toggle-animate',
    })
    if (!animateEntry.ok) return
    const fromAnimate = reduceWorkspace(animateEntry.state, {
      type: 'select-workspace',
      workspace: 'render',
    })
    if (!fromAnimate.ok) return
    expect(renderReturnDestinationLabel(fromAnimate.state)).toBe('Animate')
    expect(renderBar({ workspace: fromAnimate.state })).toContain(
      'Exit Render → Animate',
    )
  })

  it('reflects inspector collapse and labels panel toggles', () => {
    const base = createWorkspacePanelState()
    const collapsed = {
      ...base,
      inspector: { ...base.inspector, collapsed: true },
    }
    const markup = renderBar({ panelState: collapsed })
    const toggle = tag(markup, 'data-workspace-panel-toggle="inspector"')
    expect(toggle).toContain('aria-expanded="false"')
    expect(toggle).toContain('aria-label="Show hierarchy and inspector"')
    expect(toggle).toContain('keeps its width')
    const tools = tag(markup, 'data-workspace-panel-toggle="leftTools"')
    expect(tools).toContain('aria-expanded="true"')
    expect(tools).toContain('aria-label="Hide tool rail"')
  })

  it('exposes destination labels and pure actions for every workspace', () => {
    expect(workspaceDestinationLabel(createInitialWorkspaceState())).toBe(
      'Build',
    )
    expect(
      workspaceDestinationLabel({
        workspace: 'model',
        modelSubmode: 'shape',
        renderReturn: null,
      }),
    ).toBe('Edit shape')
    expect(workspaceBarActionForDestination('render')).toEqual({
      type: 'select-workspace',
      workspace: 'render',
    })
    expect(workspaceBarActionForDestination('shape')).toEqual({
      type: 'select-model-submode',
      submode: 'shape',
    })
  })
})
