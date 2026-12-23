import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_KEYBOARD_STEP,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_SEPARATOR_WIDTH,
  SIDEBAR_VIEWPORT_CHROME,
  SIDEBAR_VIEWPORT_RESERVE,
  clampSidebarWidth,
  sidebarWidthBounds,
  sidebarWidthForKey,
} from './sidebarLayout'
import WorkspaceShell, {
  DEFAULT_WORKSPACE_SHELL_LABELS,
  type WorkspaceShellProps,
} from './WorkspaceShell'
import {
  DOCK_DEFAULT_HEIGHT,
  DOCK_MAX_HEIGHT,
  DOCK_MIN_HEIGHT,
  DOCK_SEPARATOR_HEIGHT,
  DOCK_VIEWPORT_RESERVE,
  INSPECTOR_DEFAULT_WIDTH,
  INSPECTOR_MAX_WIDTH,
  INSPECTOR_MIN_WIDTH,
  INSPECTOR_SEPARATOR_WIDTH,
  LEFT_TOOLS_DEFAULT_WIDTH,
  LEFT_TOOLS_MAX_WIDTH,
  LEFT_TOOLS_MIN_WIDTH,
  LEFT_TOOLS_SEPARATOR_WIDTH,
  WORKSPACE_KEYBOARD_STEP,
  WORKSPACE_PANEL_IDS,
  applyPanelDrag,
  applyPanelSeparatorKey,
  clampDockHeight,
  clampInspectorWidth,
  clampLeftToolsWidth,
  collapsePanel,
  createWorkspacePanelState,
  dockHeightBounds,
  inspectorWidthBounds,
  inspectorWidthForKey,
  leftToolsWidthBounds,
  panelDragDelta,
  remainingWidthAfterLeftTools,
  resolveWorkspacePanelLayout,
  restorePanel,
  setPanelRequestedSize,
  togglePanelCollapsed,
  type WorkspacePanelState,
} from './workspaceLayout'

function viewport(width: number, height: number) {
  return { width, height }
}

function layoutFor(state: WorkspacePanelState, width: number, height: number) {
  return resolveWorkspacePanelLayout(state, viewport(width, height))
}

function stageCellWidth(
  layout: ReturnType<typeof resolveWorkspacePanelLayout>,
): number {
  return (
    layout.viewport.width -
    layout.sizes.leftTools -
    LEFT_TOOLS_SEPARATOR_WIDTH -
    layout.sizes.inspector -
    INSPECTOR_SEPARATOR_WIDTH
  )
}

function stageCellHeight(
  layout: ReturnType<typeof resolveWorkspacePanelLayout>,
): number {
  return (
    layout.viewport.height -
    layout.sizes.dock -
    DOCK_SEPARATOR_HEIGHT
  )
}

describe('workspace shell sizing primitives', () => {
  it('reuses sidebarLayout constants and clamping for the inspector', () => {
    expect(INSPECTOR_MIN_WIDTH).toBe(SIDEBAR_MIN_WIDTH)
    expect(INSPECTOR_MAX_WIDTH).toBe(SIDEBAR_MAX_WIDTH)
    expect(INSPECTOR_SEPARATOR_WIDTH).toBe(SIDEBAR_SEPARATOR_WIDTH)
    expect(INSPECTOR_DEFAULT_WIDTH).toBe(SIDEBAR_DEFAULT_WIDTH)
    expect(WORKSPACE_KEYBOARD_STEP).toBe(SIDEBAR_KEYBOARD_STEP)
    expect(LEFT_TOOLS_SEPARATOR_WIDTH).toBe(SIDEBAR_SEPARATOR_WIDTH)
    expect(DOCK_SEPARATOR_HEIGHT).toBe(SIDEBAR_SEPARATOR_WIDTH)
    expect(WORKSPACE_PANEL_IDS).toEqual(['leftTools', 'inspector', 'dock'])

    for (const width of [600, 1024, 1280, 1440]) {
      expect(inspectorWidthBounds(width)).toEqual(sidebarWidthBounds(width))
      expect(clampInspectorWidth(900, width)).toBe(
        clampSidebarWidth(900, width),
      )
    }
    expect(inspectorWidthForKey('ArrowLeft', 400, 1440)).toBe(
      sidebarWidthForKey('ArrowLeft', 400, 1440),
    )
    expect(inspectorWidthForKey('Home', 400, 1024)).toBe(
      sidebarWidthForKey('Home', 400, 1024),
    )
  })

  it('creates defaults and sanitizes requested sizes', () => {
    expect(createWorkspacePanelState()).toEqual({
      leftTools: { requested: LEFT_TOOLS_DEFAULT_WIDTH, collapsed: false },
      inspector: { requested: INSPECTOR_DEFAULT_WIDTH, collapsed: false },
      dock: { requested: DOCK_DEFAULT_HEIGHT, collapsed: false },
    })
    const sanitized = createWorkspacePanelState({
      leftTools: Number.NaN,
      inspector: -10,
      dock: 80.6,
    })
    expect(sanitized.leftTools.requested).toBe(LEFT_TOOLS_DEFAULT_WIDTH)
    expect(sanitized.inspector.requested).toBe(INSPECTOR_DEFAULT_WIDTH)
    expect(sanitized.dock.requested).toBe(81)
    const custom = createWorkspacePanelState({ inspector: 280 })
    expect(custom.inspector.requested).toBe(280)
  })

  it('clamps the left tool rail and dock within their limits', () => {
    expect(leftToolsWidthBounds(1440)).toEqual({
      min: LEFT_TOOLS_MIN_WIDTH,
      max: LEFT_TOOLS_MAX_WIDTH,
    })
    expect(clampLeftToolsWidth(10, 1440)).toBe(LEFT_TOOLS_MIN_WIDTH)
    expect(clampLeftToolsWidth(1000, 1440)).toBe(LEFT_TOOLS_MAX_WIDTH)
    expect(clampLeftToolsWidth(Number.NaN, 1440)).toBe(LEFT_TOOLS_MIN_WIDTH)
    expect(clampLeftToolsWidth(128, 240)).toBeLessThanOrEqual(
      240 - LEFT_TOOLS_SEPARATOR_WIDTH,
    )

    expect(dockHeightBounds(700)).toEqual({
      min: DOCK_MIN_HEIGHT,
      max: DOCK_MAX_HEIGHT,
    })
    expect(clampDockHeight(10, 700)).toBe(DOCK_MIN_HEIGHT)
    expect(clampDockHeight(1000, 700)).toBe(DOCK_MAX_HEIGHT)
    expect(clampDockHeight(Number.NaN, 700)).toBe(DOCK_MIN_HEIGHT)
    // At 400 the 240 px reserve clamps the dock below its configured max.
    expect(dockHeightBounds(400).max).toBe(153)
    expect(clampDockHeight(420, 400)).toBe(153)
    // Below 336 the reserve shrinks instead of overflowing the window.
    expect(dockHeightBounds(300).max).toBe(DOCK_MIN_HEIGHT)
    expect(
      300 - DOCK_SEPARATOR_HEIGHT - dockHeightBounds(300).max,
    ).toBeLessThan(DOCK_VIEWPORT_RESERVE)
    expect(
      300 - DOCK_SEPARATOR_HEIGHT - dockHeightBounds(300).max,
    ).toBeGreaterThanOrEqual(0)
  })

  it('preserves the existing viewport reserve at 1024, 1280 and 1440', () => {
    const cases = [
      { width: 1024, height: 700, inspector: 398, stage: 484 },
      { width: 1280, height: 800, inspector: 400, stage: 738 },
      { width: 1440, height: 900, inspector: 400, stage: 898 },
    ]
    for (const entry of cases) {
      const layout = layoutFor(
        createWorkspacePanelState(),
        entry.width,
        entry.height,
      )
      expect(layout.sizes.leftTools).toBe(LEFT_TOOLS_DEFAULT_WIDTH)
      expect(layout.sizes.inspector).toBe(entry.inspector)
      expect(stageCellWidth(layout)).toBe(entry.stage)
      expect(
        stageCellWidth(layout) - SIDEBAR_VIEWPORT_CHROME,
      ).toBeGreaterThanOrEqual(SIDEBAR_VIEWPORT_RESERVE)
      expect(layout.sizes.dock).toBe(DOCK_DEFAULT_HEIGHT)
      expect(stageCellHeight(layout)).toBeGreaterThanOrEqual(
        DOCK_VIEWPORT_RESERVE,
      )
    }
  })

  it('keeps a 280 px inspector across all three target window sizes', () => {
    const state = createWorkspacePanelState({ inspector: 280 })
    for (const target of [
      viewport(1024, 700),
      viewport(1280, 800),
      viewport(1440, 900),
    ]) {
      const layout = resolveWorkspacePanelLayout(state, target)
      expect(layout.sizes.inspector).toBe(280)
      expect(layout.state.inspector.requested).toBe(280)
      expect(layout.bounds.inspector.min).toBe(280)
      expect(
        stageCellWidth(layout) - SIDEBAR_VIEWPORT_CHROME,
      ).toBeGreaterThanOrEqual(SIDEBAR_VIEWPORT_RESERVE)
      expect(stageCellHeight(layout)).toBeGreaterThanOrEqual(
        DOCK_VIEWPORT_RESERVE,
      )
    }
  })

  it('clamps live sizes during window shrink and restores requested size on growth', () => {
    const state = createWorkspacePanelState({
      inspector: 500,
      dock: 400,
    })
    const large = layoutFor(state, 1440, 900)
    expect(large.sizes.inspector).toBe(500)
    expect(large.state.inspector.requested).toBe(500)
    expect(large.sizes.dock).toBe(400)

    const shrunk = layoutFor(state, 1024, 700)
    expect(shrunk.sizes.inspector).toBe(398)
    expect(shrunk.state.inspector.requested).toBe(500)
    expect(shrunk.sizes.dock).toBe(400)

    const tighter = layoutFor(state, 800, 400)
    expect(tighter.sizes.inspector).toBe(280)
    expect(tighter.state.inspector.requested).toBe(500)
    expect(tighter.sizes.dock).toBe(153)
    expect(tighter.state.dock.requested).toBe(400)
    expect(stageCellHeight(tighter)).toBeGreaterThanOrEqual(
      DOCK_VIEWPORT_RESERVE,
    )

    const grown = layoutFor(state, 1440, 700)
    expect(grown.sizes.inspector).toBe(500)
    expect(grown.sizes.dock).toBe(400)
    expect(grown.state.inspector.requested).toBe(500)
    expect(grown.state.dock.requested).toBe(400)
  })

  it('never overflows narrow workspaces and remaining width stays non-negative', () => {
    const wideRequest = createWorkspacePanelState({
      leftTools: 1000,
      inspector: 1000,
      dock: 1000,
    })
    for (const width of [1440, 1280, 1024, 800, 600, 480, 360, 240, 120]) {
      const layout = layoutFor(wideRequest, width, 700)
      const used =
        layout.sizes.leftTools +
        LEFT_TOOLS_SEPARATOR_WIDTH +
        layout.sizes.inspector +
        INSPECTOR_SEPARATOR_WIDTH
      expect(used).toBeLessThanOrEqual(width)
      expect(stageCellWidth(layout)).toBeGreaterThanOrEqual(0)
      expect(
        remainingWidthAfterLeftTools(width, layout.sizes.leftTools),
      ).toBeGreaterThanOrEqual(0)
      expect(layout.sizes.dock + DOCK_SEPARATOR_HEIGHT).toBeLessThanOrEqual(
        700,
      )
    }
  })

  it('keeps a collapsed panel at zero live size and restores its requested size', () => {
    let state = createWorkspacePanelState({
      leftTools: 160,
      inspector: 320,
      dock: 260,
    })
    state = collapsePanel(state, 'leftTools')
    state = collapsePanel(state, 'inspector')
    state = collapsePanel(state, 'dock')
    const collapsed = layoutFor(state, 1440, 900)
    expect(collapsed.sizes).toEqual({ leftTools: 0, inspector: 0, dock: 0 })
    expect(collapsed.state.leftTools.requested).toBe(160)
    expect(collapsed.state.inspector.requested).toBe(320)
    expect(collapsed.state.dock.requested).toBe(260)

    state = restorePanel(state, 'inspector')
    state = togglePanelCollapsed(state, 'dock')
    const restored = layoutFor(state, 1440, 900)
    expect(restored.sizes.inspector).toBe(320)
    expect(restored.sizes.dock).toBe(260)
    expect(restored.state.dock.collapsed).toBe(false)
    expect(restored.sizes.leftTools).toBe(0)
  })
})

describe('workspace shell separator controls', () => {
  const desktop = viewport(1440, 900)

  it('resizes every panel with Home, End, arrows and page keys', () => {
    const base = createWorkspacePanelState()
    const leftRight = applyPanelSeparatorKey(
      'leftTools',
      'ArrowRight',
      base,
      desktop,
    )
    expect(leftRight?.kind).toBe('resize')
    expect(leftRight?.state.leftTools.requested).toBe(
      LEFT_TOOLS_DEFAULT_WIDTH + WORKSPACE_KEYBOARD_STEP,
    )
    expect(leftRight?.size).toBe(LEFT_TOOLS_DEFAULT_WIDTH + WORKSPACE_KEYBOARD_STEP)
    expect(
      applyPanelSeparatorKey('leftTools', 'ArrowLeft', base, desktop)?.state
        .leftTools.requested,
    ).toBe(LEFT_TOOLS_DEFAULT_WIDTH - WORKSPACE_KEYBOARD_STEP)
    expect(
      applyPanelSeparatorKey('leftTools', 'Home', base, desktop)?.state
        .leftTools.requested,
    ).toBe(LEFT_TOOLS_MIN_WIDTH)
    expect(
      applyPanelSeparatorKey('leftTools', 'End', base, desktop)?.state
        .leftTools.requested,
    ).toBe(LEFT_TOOLS_MAX_WIDTH)
    expect(applyPanelSeparatorKey('leftTools', 'ArrowUp', base, desktop)).toBeNull()

    expect(
      applyPanelSeparatorKey('inspector', 'ArrowLeft', base, desktop)?.state
        .inspector.requested,
    ).toBe(INSPECTOR_DEFAULT_WIDTH + WORKSPACE_KEYBOARD_STEP)
    expect(
      applyPanelSeparatorKey('inspector', 'ArrowRight', base, desktop)?.state
        .inspector.requested,
    ).toBe(INSPECTOR_DEFAULT_WIDTH - WORKSPACE_KEYBOARD_STEP)
    expect(
      applyPanelSeparatorKey('inspector', 'Home', base, desktop)?.state
        .inspector.requested,
    ).toBe(INSPECTOR_MIN_WIDTH)
    expect(
      applyPanelSeparatorKey('inspector', 'End', base, desktop)?.state
        .inspector.requested,
    ).toBe(INSPECTOR_MAX_WIDTH)
    expect(
      applyPanelSeparatorKey('inspector', 'PageUp', base, desktop)?.state
        .inspector.requested,
    ).toBe(INSPECTOR_DEFAULT_WIDTH + WORKSPACE_KEYBOARD_STEP * 4)
    expect(
      applyPanelSeparatorKey('inspector', 'PageDown', base, desktop)?.state
        .inspector.requested,
    ).toBe(INSPECTOR_DEFAULT_WIDTH - WORKSPACE_KEYBOARD_STEP * 4)
    expect(applyPanelSeparatorKey('inspector', 'ArrowDown', base, desktop)).toBeNull()
    expect(applyPanelSeparatorKey('inspector', 'Tab', base, desktop)).toBeNull()
    expect(applyPanelSeparatorKey('inspector', 'Escape', base, desktop)).toBeNull()

    expect(
      applyPanelSeparatorKey('dock', 'ArrowUp', base, desktop)?.state.dock
        .requested,
    ).toBe(DOCK_DEFAULT_HEIGHT + WORKSPACE_KEYBOARD_STEP)
    expect(
      applyPanelSeparatorKey('dock', 'ArrowDown', base, desktop)?.state.dock
        .requested,
    ).toBe(DOCK_DEFAULT_HEIGHT - WORKSPACE_KEYBOARD_STEP)
    expect(
      applyPanelSeparatorKey('dock', 'Home', base, desktop)?.state.dock
        .requested,
    ).toBe(DOCK_MIN_HEIGHT)
    expect(
      applyPanelSeparatorKey('dock', 'End', base, desktop)?.state.dock
        .requested,
    ).toBe(DOCK_MAX_HEIGHT)
    expect(applyPanelSeparatorKey('dock', 'ArrowLeft', base, desktop)).toBeNull()

    // Shift widens the per-key step in the component.
    expect(
      applyPanelSeparatorKey('inspector', 'ArrowLeft', base, desktop, {
        step: WORKSPACE_KEYBOARD_STEP * 4,
      })?.state.inspector.requested,
    ).toBe(INSPECTOR_DEFAULT_WIDTH + WORKSPACE_KEYBOARD_STEP * 4)
  })

  it('clamps keyboard resizing to the current window limits', () => {
    const state = createWorkspacePanelState({ inspector: 400 })
    const target = viewport(1024, 700)
    const end = applyPanelSeparatorKey('inspector', 'End', state, target)
    expect(end?.requested).toBe(398)
    expect(end?.size).toBe(398)

    const widest = applyPanelSeparatorKey(
      'inspector',
      'ArrowLeft',
      state,
      target,
    )
    expect(widest?.kind).toBe('resize')
    expect(widest?.state.inspector.requested).toBe(398)
    expect(widest?.size).toBe(398)

    const home = applyPanelSeparatorKey('inspector', 'Home', state, target)
    expect(home?.state.inspector.requested).toBe(280)
    expect(home?.size).toBe(280)

    const dockEnd = applyPanelSeparatorKey(
      'dock',
      'End',
      createWorkspacePanelState(),
      viewport(1440, 400),
    )
    expect(dockEnd?.requested).toBe(153)
    expect(dockEnd?.size).toBe(153)
  })

  it('toggles collapse with Enter and Space, preserving requested size', () => {
    const state = createWorkspacePanelState({ inspector: 320 })
    const collapsed = applyPanelSeparatorKey(
      'inspector',
      'Enter',
      state,
      desktop,
    )
    expect(collapsed?.kind).toBe('collapse')
    expect(collapsed?.state.inspector.collapsed).toBe(true)
    expect(collapsed?.state.inspector.requested).toBe(320)
    expect(collapsed?.size).toBe(0)
    expect(collapsed?.requested).toBe(320)

    const restored = applyPanelSeparatorKey(
      'inspector',
      ' ',
      collapsed!.state,
      desktop,
    )
    expect(restored?.kind).toBe('restore')
    expect(restored?.state.inspector.collapsed).toBe(false)
    expect(restored?.state.inspector.requested).toBe(320)
    expect(restored?.size).toBe(320)

    const collapsedState = collapsed!.state
    // Collapsed shrink/page keys are ignored; the expanding arrow restores.
    expect(
      applyPanelSeparatorKey('inspector', 'ArrowRight', collapsedState, desktop),
    ).toBeNull()
    expect(
      applyPanelSeparatorKey('inspector', 'PageUp', collapsedState, desktop),
    ).toBeNull()
    const arrowRestore = applyPanelSeparatorKey(
      'inspector',
      'ArrowLeft',
      collapsedState,
      desktop,
    )
    expect(arrowRestore?.kind).toBe('restore')
    expect(arrowRestore?.size).toBe(320)
    expect(arrowRestore?.requested).toBe(320)

    const homeRestore = applyPanelSeparatorKey(
      'inspector',
      'Home',
      collapsedState,
      desktop,
    )
    expect(homeRestore?.kind).toBe('restore')
    expect(homeRestore?.state.inspector.collapsed).toBe(false)
    expect(homeRestore?.requested).toBe(INSPECTOR_MIN_WIDTH)

    const endRestore = applyPanelSeparatorKey(
      'inspector',
      'End',
      collapsedState,
      desktop,
    )
    expect(endRestore?.kind).toBe('restore')
    expect(endRestore?.requested).toBe(INSPECTOR_MAX_WIDTH)

    const leftCollapsed = applyPanelSeparatorKey(
      'leftTools',
      'Enter',
      createWorkspacePanelState(),
      desktop,
    )!.state
    expect(
      applyPanelSeparatorKey('leftTools', 'ArrowLeft', leftCollapsed, desktop),
    ).toBeNull()
    expect(
      applyPanelSeparatorKey('leftTools', 'ArrowRight', leftCollapsed, desktop)
        ?.kind,
    ).toBe('restore')

    const dockCollapsed = applyPanelSeparatorKey(
      'dock',
      'Enter',
      createWorkspacePanelState(),
      desktop,
    )!.state
    expect(
      applyPanelSeparatorKey('dock', 'ArrowDown', dockCollapsed, desktop),
    ).toBeNull()
    expect(
      applyPanelSeparatorKey('dock', 'ArrowUp', dockCollapsed, desktop)?.kind,
    ).toBe('restore')
  })

  it('updates requested sizes without losing them to collapse or shrink', () => {
    let state = createWorkspacePanelState({ inspector: 500 })
    expect(state.inspector.requested).toBe(500)
    state = setPanelRequestedSize(state, 'inspector', 900, desktop)
    expect(state.inspector.requested).toBe(INSPECTOR_MAX_WIDTH)

    state = collapsePanel(state, 'inspector')
    expect(state.inspector).toEqual({
      requested: INSPECTOR_MAX_WIDTH,
      collapsed: true,
    })
    expect(layoutFor(state, 1440, 900).sizes.inspector).toBe(0)
    state = restorePanel(state, 'inspector')
    expect(layoutFor(state, 1440, 900).sizes.inspector).toBe(
      INSPECTOR_MAX_WIDTH,
    )
    state = togglePanelCollapsed(state, 'inspector')
    expect(state.inspector.collapsed).toBe(true)

    const small = setPanelRequestedSize(
      createWorkspacePanelState({ inspector: 500 }),
      'inspector',
      560,
      viewport(1024, 700),
    )
    expect(small.inspector.requested).toBe(398)
    expect(layoutFor(small, 1440, 900).sizes.inspector).toBe(398)
    const invalid = setPanelRequestedSize(
      createWorkspacePanelState(),
      'dock',
      Number.NaN,
      viewport(1024, 700),
    )
    expect(invalid.dock.requested).toBe(DOCK_MIN_HEIGHT)
  })

  it('maps pointer drags to clamped requested sizes for every separator', () => {
    expect(panelDragDelta('leftTools', 100, 150)).toBe(50)
    expect(panelDragDelta('inspector', 500, 450)).toBe(50)
    expect(panelDragDelta('inspector', 500, 550)).toBe(-50)
    expect(panelDragDelta('dock', 500, 450)).toBe(50)

    const base = createWorkspacePanelState()
    const left = applyPanelDrag(
      base,
      'leftTools',
      100,
      140,
      LEFT_TOOLS_DEFAULT_WIDTH,
      desktop,
    )
    expect(left.leftTools.requested).toBe(LEFT_TOOLS_DEFAULT_WIDTH + 40)
    expect(layoutFor(left, 1440, 900).sizes.leftTools).toBe(
      LEFT_TOOLS_DEFAULT_WIDTH + 40,
    )

    const inspector = applyPanelDrag(
      base,
      'inspector',
      500,
      420,
      INSPECTOR_DEFAULT_WIDTH,
      desktop,
    )
    expect(inspector.inspector.requested).toBe(INSPECTOR_DEFAULT_WIDTH + 80)

    const dock = applyPanelDrag(
      base,
      'dock',
      500,
      440,
      DOCK_DEFAULT_HEIGHT,
      desktop,
    )
    expect(dock.dock.requested).toBe(DOCK_DEFAULT_HEIGHT + 60)

    const clamped = applyPanelDrag(
      base,
      'inspector',
      500,
      0,
      INSPECTOR_DEFAULT_WIDTH,
      desktop,
    )
    expect(clamped.inspector.requested).toBe(INSPECTOR_MAX_WIDTH)

    const inSmallWindow = applyPanelDrag(
      base,
      'inspector',
      500,
      420,
      INSPECTOR_DEFAULT_WIDTH,
      viewport(1024, 700),
    )
    expect(inSmallWindow.inspector.requested).toBe(398)
  })
})

function renderShell(overrides: Partial<WorkspaceShellProps> = {}): string {
  const props: WorkspaceShellProps = {
    header: createElement('span', null, 'HEADER_SLOT_TOKEN'),
    leftTools: createElement('span', null, 'LEFT_TOOLS_SLOT_TOKEN'),
    viewportStrip: createElement('span', null, 'VIEWPORT_STRIP_SLOT_TOKEN'),
    stage: createElement('div', null, 'STAGE_SLOT_TOKEN'),
    inspector: createElement('span', null, 'INSPECTOR_SLOT_TOKEN'),
    dock: createElement('span', null, 'DOCK_SLOT_TOKEN'),
    status: createElement('span', null, 'STATUS_SLOT_TOKEN'),
    viewportSize: { width: 1024, height: 700 },
    ...overrides,
  }
  return renderToStaticMarkup(createElement(WorkspaceShell, props))
}

function rootTag(html: string): string {
  const match = /<div[^>]*data-workspace-shell=""[^>]*>/.exec(html)
  if (match === null) {
    throw new Error('missing workspace shell root')
  }
  return match[0]
}

function slotTag(html: string, tagName: string, slot: string): string {
  const match = new RegExp(
    `<${tagName}[^>]*data-workspace-slot="${slot}"[^>]*>`,
  ).exec(html)
  if (match === null) {
    throw new Error(`missing slot ${slot}`)
  }
  return match[0]
}

function separatorTag(html: string, panel: string): string {
  const match = new RegExp(
    `<div[^>]*data-workspace-separator="${panel}"[^>]*>`,
  ).exec(html)
  if (match === null) {
    throw new Error(`missing separator ${panel}`)
  }
  return match[0]
}

function attr(tag: string, name: string): string | null {
  const match = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)
  return match?.[1] ?? null
}

function hasAttr(tag: string, name: string): boolean {
  return new RegExp(`\\s${name}(?:="[^"]*")?`).test(tag)
}

function slotCount(html: string, token: string): number {
  return html.split(token).length - 1
}

function stageMarkup(html: string): string {
  const match =
    /<section[^>]*data-workspace-slot="stage"[^>]*>[\s\S]*?<\/section>/.exec(
      html,
    )
  if (match === null) {
    throw new Error('missing stage slot')
  }
  return match[0]
}

function stageShape(html: string): string {
  return stageMarkup(html).replace(/\sid="[^"]*"/, '')
}

const shellCss = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'WorkspaceShell.css'),
  'utf8',
)

describe('workspace shell component semantics', () => {
  it('renders all seven slots once with landmarks and an unchanged stage element', () => {
    const expanded = renderShell()
    const allCollapsed = collapsePanel(
      collapsePanel(
        collapsePanel(createWorkspacePanelState(), 'leftTools'),
        'inspector',
      ),
      'dock',
    )
    const collapsed = renderShell({ panelState: allCollapsed })

    for (const token of [
      'HEADER_SLOT_TOKEN',
      'LEFT_TOOLS_SLOT_TOKEN',
      'VIEWPORT_STRIP_SLOT_TOKEN',
      'STAGE_SLOT_TOKEN',
      'INSPECTOR_SLOT_TOKEN',
      'DOCK_SLOT_TOKEN',
      'STATUS_SLOT_TOKEN',
    ]) {
      expect(slotCount(expanded, token)).toBe(1)
      expect(slotCount(collapsed, token)).toBe(1)
    }
    const slots: Array<[string, string]> = [
      ['header', 'header'],
      ['aside', 'leftTools'],
      ['div', 'viewportStrip'],
      ['section', 'stage'],
      ['aside', 'inspector'],
      ['section', 'dock'],
      ['footer', 'status'],
    ]
    for (const [tag, slot] of slots) {
      expect(slotTag(expanded, tag, slot)).toBeTruthy()
    }
    expect(slotTag(expanded, 'div', 'viewportStrip')).toContain('role="group"')
    expect(slotTag(expanded, 'section', 'stage')).toContain(
      'data-workspace-stage=""',
    )
    // X1: the shell footer is not itself a live region; the single operation
    // live region lives inside WorkspaceStatusHints (see its test).
    expect(slotTag(expanded, 'footer', 'status')).not.toContain('role="status"')
    expect(slotTag(expanded, 'footer', 'status')).not.toContain(
      'aria-live=',
    )

    // Fixed DOM order keeps the stage in one stable tree position.
    const order = [
      'HEADER_SLOT_TOKEN',
      'LEFT_TOOLS_SLOT_TOKEN',
      'VIEWPORT_STRIP_SLOT_TOKEN',
      'STAGE_SLOT_TOKEN',
      'INSPECTOR_SLOT_TOKEN',
      'DOCK_SLOT_TOKEN',
      'STATUS_SLOT_TOKEN',
    ]
    let cursor = -1
    for (const token of order) {
      const index = expanded.indexOf(token)
      expect(index).toBeGreaterThan(cursor)
      cursor = index
    }
    // Collapsing panels does not replace or reorder the stage element.
    expect(stageShape(collapsed)).toBe(stageShape(expanded))
    expect(slotCount(stageMarkup(collapsed), 'STAGE_SLOT_TOKEN')).toBe(1)
  })

  it('renders focusable keyboard/pointer separators with ARIA values', () => {
    const html = renderShell({ viewportSize: viewport(1024, 700) })
    const left = separatorTag(html, 'leftTools')
    const inspector = separatorTag(html, 'inspector')
    const dock = separatorTag(html, 'dock')

    expect(attr(left, 'role')).toBe('separator')
    expect(attr(inspector, 'role')).toBe('separator')
    expect(attr(dock, 'role')).toBe('separator')
    expect(attr(left, 'tabindex')).toBe('0')
    expect(attr(inspector, 'tabindex')).toBe('0')
    expect(attr(dock, 'tabindex')).toBe('0')

    expect(attr(left, 'aria-orientation')).toBe('vertical')
    expect(attr(inspector, 'aria-orientation')).toBe('vertical')
    expect(attr(dock, 'aria-orientation')).toBe('horizontal')
    expect(attr(left, 'aria-label')).toBe(
      DEFAULT_WORKSPACE_SHELL_LABELS.leftToolsSeparator,
    )
    expect(attr(inspector, 'aria-label')).toBe(
      DEFAULT_WORKSPACE_SHELL_LABELS.inspectorSeparator,
    )
    expect(attr(dock, 'aria-label')).toBe(
      DEFAULT_WORKSPACE_SHELL_LABELS.dockSeparator,
    )

    expect(attr(left, 'aria-valuemin')).toBe('56')
    expect(attr(left, 'aria-valuemax')).toBe('220')
    expect(attr(left, 'aria-valuenow')).toBe('128')
    expect(attr(left, 'aria-valuetext')).toBe('128 pixels')
    expect(attr(inspector, 'aria-valuemin')).toBe('280')
    expect(attr(inspector, 'aria-valuemax')).toBe('398')
    expect(attr(inspector, 'aria-valuenow')).toBe('398')
    expect(attr(inspector, 'aria-valuetext')).toBe('398 pixels')
    expect(attr(dock, 'aria-valuemin')).toBe('96')
    expect(attr(dock, 'aria-valuemax')).toBe('420')
    expect(attr(dock, 'aria-valuenow')).toBe('220')
    expect(attr(dock, 'aria-valuetext')).toBe('220 pixels')

    for (const tag of [left, inspector, dock]) {
      expect(attr(tag, 'aria-expanded')).toBe('true')
      expect(attr(tag, 'title')).toContain('drag')
      expect(attr(tag, 'title')).toContain('collapse')
    }

    const stageId = attr(slotTag(html, 'section', 'stage'), 'id')
    expect(attr(left, 'aria-controls')).toBe(
      `${stageId} ${attr(slotTag(html, 'aside', 'leftTools'), 'id')}`,
    )
    expect(attr(inspector, 'aria-controls')).toBe(
      `${stageId} ${attr(slotTag(html, 'aside', 'inspector'), 'id')}`,
    )
    expect(attr(dock, 'aria-controls')).toBe(
      `${stageId} ${attr(slotTag(html, 'section', 'dock'), 'id')}`,
    )
  })

  it('exposes requested and actual inspector widths at 1024, 1280 and 1440', () => {
    const cases = [
      { width: 1024, height: 700, actual: 398 },
      { width: 1280, height: 800, actual: 400 },
      { width: 1440, height: 900, actual: 400 },
    ]
    for (const entry of cases) {
      const html = renderShell({
        viewportSize: viewport(entry.width, entry.height),
      })
      const root = rootTag(html)
      expect(attr(root, 'data-workspace-width')).toBe(String(entry.width))
      expect(attr(root, 'data-inspector-width')).toBe(String(entry.actual))
      expect(attr(root, 'data-inspector-requested')).toBe('400')
      expect(attr(root, 'data-left-tools-width')).toBe('128')
      expect(attr(root, 'data-dock-height')).toBe('220')
      expect(attr(root, 'style')).toMatch(
        new RegExp(`--workspace-inspector-width:\\s*${entry.actual}px`),
      )
      expect(attr(separatorTag(html, 'inspector'), 'aria-valuenow')).toBe(
        String(entry.actual),
      )
      const stageWidth =
        entry.width - 128 - LEFT_TOOLS_SEPARATOR_WIDTH - entry.actual - INSPECTOR_SEPARATOR_WIDTH
      expect(
        stageWidth - SIDEBAR_VIEWPORT_CHROME,
      ).toBeGreaterThanOrEqual(SIDEBAR_VIEWPORT_RESERVE)
      expect(
        entry.height - 220 - DOCK_SEPARATOR_HEIGHT,
      ).toBeGreaterThanOrEqual(DOCK_VIEWPORT_RESERVE)
    }
  })

  it('renders a 280 px inspector at every target size without squeezing the stage', () => {
    const cases = [
      { width: 1024, height: 700, max: 398 },
      { width: 1280, height: 800, max: 560 },
      { width: 1440, height: 900, max: 560 },
    ]
    for (const entry of cases) {
      const html = renderShell({
        viewportSize: viewport(entry.width, entry.height),
        defaultPanelSizes: { inspector: 280 },
      })
      const root = rootTag(html)
      expect(attr(root, 'data-inspector-width')).toBe('280')
      expect(attr(root, 'data-inspector-requested')).toBe('280')
      const separator = separatorTag(html, 'inspector')
      expect(attr(separator, 'aria-valuemin')).toBe('280')
      expect(attr(separator, 'aria-valuemax')).toBe(String(entry.max))
      expect(attr(separator, 'aria-valuenow')).toBe('280')
      expect(attr(separator, 'aria-valuetext')).toBe('280 pixels')
      const stageWidth =
        entry.width - 128 - LEFT_TOOLS_SEPARATOR_WIDTH - 280 - INSPECTOR_SEPARATOR_WIDTH
      expect(stageWidth - SIDEBAR_VIEWPORT_CHROME).toBeGreaterThanOrEqual(
        SIDEBAR_VIEWPORT_RESERVE,
      )
    }
  })

  it('keeps requested width separate during shrink and grow renders', () => {
    const requested = { inspector: 500, dock: 400 }
    const large = renderShell({
      viewportSize: viewport(1440, 700),
      defaultPanelSizes: requested,
    })
    expect(attr(rootTag(large), 'data-inspector-width')).toBe('500')
    expect(attr(rootTag(large), 'data-inspector-requested')).toBe('500')
    expect(attr(rootTag(large), 'data-dock-height')).toBe('400')

    const shrunk = renderShell({
      viewportSize: viewport(1024, 400),
      defaultPanelSizes: requested,
    })
    const shrunkRoot = rootTag(shrunk)
    expect(attr(shrunkRoot, 'data-inspector-width')).toBe('398')
    expect(attr(shrunkRoot, 'data-inspector-requested')).toBe('500')
    expect(attr(shrunkRoot, 'data-dock-height')).toBe('153')
    expect(attr(shrunkRoot, 'data-dock-requested')).toBe('400')
    expect(attr(separatorTag(shrunk, 'inspector'), 'aria-valuenow')).toBe('398')
    expect(attr(separatorTag(shrunk, 'inspector'), 'aria-valuemax')).toBe('398')

    const grown = renderShell({
      viewportSize: viewport(1440, 700),
      defaultPanelSizes: requested,
    })
    expect(attr(rootTag(grown), 'data-inspector-width')).toBe('500')
    expect(attr(rootTag(grown), 'data-inspector-requested')).toBe('500')
    expect(attr(rootTag(grown), 'data-dock-height')).toBe('400')
    expect(attr(rootTag(grown), 'data-dock-requested')).toBe('400')
  })

  it('renders collapsed panels hidden at zero size while keeping requested state', () => {
    const expandedState = createWorkspacePanelState({
      leftTools: 128,
      inspector: 280,
      dock: 220,
    })
    let collapsedState = collapsePanel(expandedState, 'leftTools')
    collapsedState = collapsePanel(collapsedState, 'inspector')
    collapsedState = collapsePanel(collapsedState, 'dock')
    const expandedHtml = renderShell({
      panelState: expandedState,
      viewportSize: viewport(1024, 700),
    })
    const collapsedHtml = renderShell({
      panelState: collapsedState,
      viewportSize: viewport(1024, 700),
    })

    const expandedRoot = rootTag(expandedHtml)
    expect(attr(expandedRoot, 'data-inspector-collapsed')).toBe('false')
    expect(attr(expandedRoot, 'data-left-tools-collapsed')).toBe('false')
    expect(attr(expandedRoot, 'data-dock-collapsed')).toBe('false')
    expect(hasAttr(slotTag(expandedHtml, 'aside', 'inspector'), 'hidden')).toBe(
      false,
    )

    const root = rootTag(collapsedHtml)
    const panels = [
      {
        id: 'leftTools',
        sizeAttr: 'data-left-tools-width',
        requestedAttr: 'data-left-tools-requested',
        collapsedAttr: 'data-left-tools-collapsed',
        requested: '128',
        cssVar: '--workspace-left-width',
        slot: 'leftTools',
        tag: 'aside',
        max: '220',
      },
      {
        id: 'inspector',
        sizeAttr: 'data-inspector-width',
        requestedAttr: 'data-inspector-requested',
        collapsedAttr: 'data-inspector-collapsed',
        requested: '280',
        cssVar: '--workspace-inspector-width',
        slot: 'inspector',
        tag: 'aside',
        max: '526',
      },
      {
        id: 'dock',
        sizeAttr: 'data-dock-height',
        requestedAttr: 'data-dock-requested',
        collapsedAttr: 'data-dock-collapsed',
        requested: '220',
        cssVar: '--workspace-dock-height',
        slot: 'dock',
        tag: 'section',
        max: '420',
      },
    ]
    for (const panel of panels) {
      expect(attr(root, panel.sizeAttr)).toBe('0')
      expect(attr(root, panel.requestedAttr)).toBe(panel.requested)
      expect(attr(root, panel.collapsedAttr)).toBe('true')
      expect(attr(root, 'style')).toMatch(
        new RegExp(`${panel.cssVar}:\\s*0px`),
      )
      const panelTag = slotTag(collapsedHtml, panel.tag, panel.slot)
      expect(hasAttr(panelTag, 'hidden')).toBe(true)
      expect(attr(panelTag, 'data-collapsed')).toBe('true')
      const separator = separatorTag(collapsedHtml, panel.id)
      expect(attr(separator, 'data-collapsed')).toBe('true')
      expect(attr(separator, 'aria-expanded')).toBe('false')
      expect(attr(separator, 'aria-valuemin')).toBe('0')
      expect(attr(separator, 'aria-valuemax')).toBe(panel.max)
      expect(attr(separator, 'aria-valuenow')).toBe('0')
      expect(attr(separator, 'aria-valuetext')).toBe('Collapsed')
      expect(attr(separator, 'title')).toContain('restore')
    }
    // Slot content stays mounted under the hidden panel and the stage is intact.
    expect(slotCount(collapsedHtml, 'INSPECTOR_SLOT_TOKEN')).toBe(1)
    expect(slotCount(collapsedHtml, 'LEFT_TOOLS_SLOT_TOKEN')).toBe(1)
    expect(slotCount(collapsedHtml, 'DOCK_SLOT_TOKEN')).toBe(1)
    expect(stageShape(collapsedHtml)).toBe(stageShape(expandedHtml))
  })

  it('merges partial label overrides with the defaults', () => {
    const html = renderShell({
      labels: {
        inspector: 'Rig inspector',
        inspectorSeparator: 'Resize rig inspector',
        stage: 'Viewport stage',
      },
    })
    expect(attr(slotTag(html, 'aside', 'inspector'), 'aria-label')).toBe(
      'Rig inspector',
    )
    expect(attr(separatorTag(html, 'inspector'), 'aria-label')).toBe(
      'Resize rig inspector',
    )
    expect(attr(slotTag(html, 'section', 'stage'), 'aria-label')).toBe(
      'Viewport stage',
    )
    expect(attr(slotTag(html, 'header', 'header'), 'aria-label')).toBe(
      DEFAULT_WORKSPACE_SHELL_LABELS.header,
    )
    expect(DEFAULT_WORKSPACE_SHELL_LABELS.inspector).toBe('Inspector')
  })

  it('scopes overflow-safe layout and separator styles under the shell class', () => {
    expect(shellCss).toContain('.workspace-shell {')
    expect(shellCss).toMatch(
      /\.workspace-shell\s*\{[^}]*overflow:\s*hidden/s,
    )
    expect(shellCss).toMatch(
      /\.workspace-shell\s*\{[^}]*grid-template-rows:\s*auto minmax\(0, 1fr\) auto/s,
    )
    expect(shellCss).toMatch(
      /\.workspace-shell__body\s*\{[^}]*minmax\(0, 1fr\)/s,
    )
    expect(shellCss).toMatch(
      /\.workspace-shell__stage-row\s*\{[^}]*minmax\(0, 1fr\)/s,
    )
    expect(shellCss).toMatch(
      /\.workspace-shell__viewport-strip\s*\{[^}]*position:\s*relative/s,
    )
    expect(shellCss).toMatch(
      /\.workspace-shell__viewport-strip\s*\{[^}]*overflow:\s*visible/s,
    )
    expect(shellCss).toMatch(
      /\.workspace-shell__viewport-strip\s*\{[^}]*z-index:\s*\d+/s,
    )
    expect(shellCss).toMatch(
      /\.workspace-shell__panel\[hidden\]\s*\{[^}]*display:\s*none/s,
    )
    expect(shellCss).toMatch(
      /\.workspace-shell__separator\s*\{[^}]*touch-action:\s*none/s,
    )
    expect(shellCss).toMatch(
      /\.workspace-shell__separator:focus-visible\s*\{[^}]*outline:/s,
    )
    expect(shellCss).toContain(
      ".workspace-shell[data-workspace-resizing='dock']",
    )

    const stripped = shellCss.replace(/\/\*[\s\S]*?\*\//g, '')
    for (const block of stripped.split('}')) {
      const selectorPart = block.split('{')[0]?.trim()
      if (selectorPart === undefined || selectorPart === '') {
        continue
      }
      for (const selector of selectorPart.split(',')) {
        expect(selector.trim().startsWith('.workspace-shell')).toBe(true)
      }
    }
  })
})
