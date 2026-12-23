import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  createViewportDisplayState,
  reduceViewportDisplay,
  type MeshDisplayMode,
  type ViewportDisplayState,
} from './viewportDisplay'
import ViewportDisplayStrip, {
  EDGE_SCOPE_LABELS,
  MESH_DISPLAY_MODE_LABELS,
  MESH_DISPLAY_MODES,
  OCCLUDED_EDGE_LABELS,
  VIEWPORT_DISPLAY_MIN_WIDTH_PX,
  VIEWPORT_OVERLAY_LABELS,
  isViewportDisplayEscapeKey,
  nextViewportDisplayMenu,
  type ViewportDisplayCapabilities,
  type ViewportDisplayMenuId,
  type ViewportDisplayStripProps,
} from './ViewportDisplayStrip'

function renderStrip(
  overrides: Partial<ViewportDisplayStripProps> = {},
) {
  const onAction = overrides.onAction ?? vi.fn()
  const state = overrides.state ?? createViewportDisplayState()
  const markup = renderToStaticMarkup(
    createElement(ViewportDisplayStrip, {
      state,
      onAction,
      ...overrides,
    }),
  )
  return { markup, onAction, state }
}

function tag(markup: string, needle: string): string {
  return markup.match(new RegExp(`<[^>]*${needle}[^>]*>`))?.[0] ?? ''
}

function buttonText(markup: string, needle: string): string {
  return (
    markup.match(
      new RegExp(`<button[^>]*${needle}[^>]*>([^<]*)</button>`),
    )?.[1] ?? ''
  )
}

function withMode(mode: MeshDisplayMode): ViewportDisplayState {
  return reduceViewportDisplay(createViewportDisplayState(), {
    type: 'set-mesh-mode',
    mode,
  })
}

describe('ViewportDisplayStrip', () => {
  it('permanently renders Wireframe, mode selector and Clean View with menus collapsed', () => {
    const { markup, onAction } = renderStrip()
    expect(onAction).not.toHaveBeenCalled()
    expect(markup).toContain('data-viewport-display-strip')
    expect(markup).toContain('role="group"')
    expect(markup).toContain('aria-label="Viewport display controls"')

    const wireframe = tag(markup, 'data-viewport-display-wireframe')
    expect(wireframe).toContain('type="button"')
    expect(wireframe).toContain('aria-pressed="false"')
    expect(wireframe).not.toContain('disabled')
    expect(buttonText(markup, 'data-viewport-display-wireframe')).toBe(
      'Wireframe',
    )

    const modeTrigger = tag(markup, 'data-viewport-display-mode-trigger')
    expect(modeTrigger).toContain('aria-haspopup="menu"')
    expect(modeTrigger).toContain('aria-expanded="false"')
    expect(modeTrigger).toContain('aria-label="Mesh display mode: Solid"')

    const cleanView = tag(markup, 'data-viewport-display-clean-view')
    expect(cleanView).toContain('aria-pressed="false"')
    expect(cleanView).not.toContain('disabled')
    expect(buttonText(markup, 'data-viewport-display-clean-view')).toBe(
      'Clean View',
    )

    const optionsTrigger = tag(
      markup,
      'data-viewport-display-options-trigger',
    )
    expect(optionsTrigger).toContain('aria-expanded="false"')
    expect(optionsTrigger).toContain('aria-label="Display options"')

    // Lower-priority controls stay collapsed until the options menu opens.
    expect(markup).not.toContain('data-viewport-display-options=""')
    expect(markup).not.toContain('data-viewport-display-xray')
    expect(markup).not.toContain('data-viewport-display-grid')
    expect(markup).not.toContain('data-viewport-display-bones')
    expect(markup).not.toContain('data-viewport-display-overlay=')
    expect(markup).not.toContain('data-viewport-display-edge-')
    expect(markup).not.toContain('aria-keyshortcuts')
  })

  it('reflects the app-wide Wireframe state and last wire mode', () => {
    expect(
      tag(renderStrip({ state: withMode('solid-wireframe') }).markup, 'data-viewport-display-wireframe'),
    ).toContain('aria-pressed="true"')
    expect(
      tag(renderStrip({ state: withMode('wireframe') }).markup, 'data-viewport-display-wireframe'),
    ).toContain('aria-pressed="true"')
    expect(
      renderStrip({ state: withMode('wireframe') }).markup,
    ).toContain('data-wire-mode="wireframe"')
  })

  it('checks exactly the active mode in the adjacent mode menu', () => {
    for (const mode of MESH_DISPLAY_MODES) {
      const label = MESH_DISPLAY_MODE_LABELS[mode]
      const { markup } = renderStrip({
        state: withMode(mode),
        initiallyOpenMenu: 'mode',
      })
      expect(
        tag(markup, 'data-viewport-display-mode-trigger'),
      ).toContain(`aria-label="Mesh display mode: ${label}"`)
      expect(markup).toContain('role="menu"')
      expect(markup).toContain('aria-label="Mesh display mode"')
      for (const option of MESH_DISPLAY_MODES) {
        const optionTag = tag(
          markup,
          `data-viewport-display-mode-option="${option}"`,
        )
        expect(optionTag).toContain('role="menuitemradio"')
        expect(optionTag).toContain('type="button"')
        expect(optionTag).toContain(
          `aria-checked="${option === mode ? 'true' : 'false'}"`,
        )
        expect(
          buttonText(
            markup,
            `data-viewport-display-mode-option="${option}"`,
          ),
        ).toBe(MESH_DISPLAY_MODE_LABELS[option])
      }
    }
  })

  it('offers X-Ray, grid, bones, edge controls and overlays with pressed and checked values', () => {
    let state = createViewportDisplayState()
    state = reduceViewportDisplay(state, { type: 'toggle-xray' })
    state = reduceViewportDisplay(state, { type: 'toggle-grid' })
    state = reduceViewportDisplay(state, { type: 'toggle-bones' })
    state = reduceViewportDisplay(state, {
      type: 'set-overlay',
      overlay: 'helpers',
      enabled: true,
    })
    state = reduceViewportDisplay(state, {
      type: 'set-overlay',
      overlay: 'references',
      enabled: true,
    })
    state = reduceViewportDisplay(state, {
      type: 'set-edge-style',
      patch: {
        color: '#ff5500',
        opacity: 0.5,
        width: 2,
        scope: 'selection',
        occluded: 'visible',
      },
    })
    const { markup } = renderStrip({ state, initiallyOpenMenu: 'options' })
    expect(markup).toContain('data-viewport-display-options=""')
    expect(markup).toContain('role="dialog"')
    expect(markup).toContain('aria-label="Display options"')

    expect(tag(markup, 'data-viewport-display-xray')).toContain(
      'aria-pressed="true"',
    )
    expect(tag(markup, 'data-viewport-display-grid')).toContain(
      'aria-pressed="false"',
    )
    expect(tag(markup, 'data-viewport-display-bones')).toContain(
      'aria-pressed="true"',
    )
    expect(markup).toContain('>X-Ray<')
    expect(markup).toContain('>Grid<')
    expect(markup).toContain('>Bones<')
    expect(markup).toContain('>Edge controls<')
    expect(markup).toContain('>Overlays<')

    expect(tag(markup, 'data-viewport-display-edge-color')).toContain(
      'value="#ff5500"',
    )
    expect(tag(markup, 'aria-label="Edge opacity"')).toContain(
      'value="0.5"',
    )
    expect(tag(markup, 'aria-label="Edge width"')).toContain('value="2"')
    expect(tag(markup, 'aria-label="Edge color"')).toContain(
      'type="color"',
    )
    expect(tag(markup, 'aria-label="Edge scope"')).toContain(
      'aria-label="Edge scope"',
    )
    expect(tag(markup, 'aria-label="Occluded edges"')).toContain(
      'aria-label="Occluded edges"',
    )
    expect(markup).toMatch(
      new RegExp(`<option value="selection"[^>]*selected[^>]*>${EDGE_SCOPE_LABELS.selection}</option>`),
    )
    expect(markup).toMatch(
      new RegExp(`<option value="visible"[^>]*selected[^>]*>${OCCLUDED_EDGE_LABELS.visible}</option>`),
    )
    expect(markup).toContain('>50%</output>')
    expect(markup).toContain('>2.00×</output>')

    for (const [overlay, label] of Object.entries(VIEWPORT_OVERLAY_LABELS)) {
      const overlayTag = tag(
        markup,
        `data-viewport-display-overlay="${overlay}"`,
      )
      expect(overlayTag).toContain(
        `aria-pressed="${
          overlay === 'helpers' || overlay === 'references' ? 'true' : 'false'
        }"`,
      )
      expect(
        buttonText(markup, `data-viewport-display-overlay="${overlay}"`),
      ).toBe(label)
    }
  })

  it('explains every rig mask combination and provides one keyboard-operable reveal action', () => {
    for (const bones of [false, true]) {
      for (const rig of [false, true]) {
        for (const cleanView of [false, true]) {
          let state = createViewportDisplayState()
          state = reduceViewportDisplay(state, { type: 'set-bones', enabled: bones })
          state = reduceViewportDisplay(state, {
            type: 'set-overlay', overlay: 'rig', enabled: rig,
          })
          state = reduceViewportDisplay(state, { type: 'set-clean-view', enabled: cleanView })
          const { markup } = renderStrip({ state, initiallyOpenMenu: 'options' })
          expect(markup).toContain('Animated part and group pivots (all animated targets).')
          expect(markup).toContain('separate from Shared Rig controls.')
          if (cleanView) {
            expect(markup).toContain('data-viewport-display-rig-masked="clean-view"')
            expect(markup).toContain('Exit Clean View to see it.')
            expect(markup).not.toContain('data-viewport-display-reveal-rig')
          } else if (!bones || !rig) {
            expect(markup).toContain('data-viewport-display-rig-masked="flags"')
            const reveal = tag(markup, 'data-viewport-display-reveal-rig')
            expect(reveal).toContain('type="button"')
            expect(reveal).toContain('title="Enable Bones and the Rig overlay together"')
            expect(buttonText(markup, 'data-viewport-display-reveal-rig')).toBe('Show animated pivots')
          } else {
            expect(markup).toContain('data-viewport-display-rig-visible=""')
          }
        }
      }
    }
    const unavailable = renderStrip({
      initiallyOpenMenu: 'options',
      capabilities: { overlays: false },
    }).markup
    expect(tag(unavailable, 'data-viewport-display-reveal-rig')).toContain('disabled')
  })

  it('offers pinned hierarchy and All scopes with an explicit root-pivot checkbox', () => {
    const state = reduceViewportDisplay(createViewportDisplayState(), {
      type: 'reveal-rig',
    })
    const markup = renderStrip({
      state,
      initiallyOpenMenu: 'options',
      rigDisplayScope: {
        kind: 'hierarchy',
        rootJointId: 'rig-character',
        excludeRootPivot: true,
      },
      selectedRigScope: { kind: 'hierarchy', rootJointId: 'character-hand-right', excludeRootPivot: false },
      onRigDisplayScopeChange: vi.fn(),
    }).markup
    expect(markup).toContain('Animated pivots are limited to hierarchy rig-character.')
    expect(tag(markup, 'data-viewport-display-rig-scope-all')).toContain('aria-pressed="false"')
    expect(tag(markup, 'data-viewport-display-rig-scope-selected')).toContain('aria-pressed="true"')
    expect(tag(markup, 'data-viewport-display-rig-exclude-root')).toContain('checked=""')
    expect(markup).toContain('Exclude root pivot and its links')
  })

  it('disables controls whose capability flag is not connected yet', () => {
    const capabilities: ViewportDisplayCapabilities = {
      xray: false,
      grid: false,
      edges: false,
      bones: false,
      overlays: false,
      cleanView: false,
    }
    const { markup } = renderStrip({
      initiallyOpenMenu: 'options',
      capabilities,
    })
    expect(markup).toContain('data-capability-xray="false"')
    expect(markup).toContain('data-capability-grid="false"')
    expect(markup).toContain('data-capability-edges="false"')
    expect(markup).toContain('data-capability-bones="false"')
    expect(markup).toContain('data-capability-overlays="false"')
    expect(markup).toContain('data-capability-clean-view="false"')

    expect(tag(markup, 'data-viewport-display-wireframe')).not.toContain(
      'disabled',
    )
    expect(tag(markup, 'data-viewport-display-mode-trigger')).not.toContain(
      'disabled',
    )
    expect(tag(markup, 'data-viewport-display-clean-view')).toContain(
      'disabled',
    )
    expect(tag(markup, 'data-viewport-display-xray')).toContain('disabled')
    expect(tag(markup, 'data-viewport-display-grid')).toContain('disabled')
    expect(tag(markup, 'data-viewport-display-bones')).toContain('disabled')
    expect(tag(markup, 'aria-label="Edge color"')).toContain('disabled')
    expect(tag(markup, 'aria-label="Edge opacity"')).toContain('disabled')
    expect(tag(markup, 'aria-label="Edge width"')).toContain('disabled')
    expect(tag(markup, 'aria-label="Edge scope"')).toContain('disabled')
    expect(tag(markup, 'aria-label="Occluded edges"')).toContain('disabled')
    for (const overlay of Object.keys(VIEWPORT_OVERLAY_LABELS)) {
      expect(
        tag(markup, `data-viewport-display-overlay="${overlay}"`),
      ).toContain('disabled')
    }
  })

  it('keeps Wireframe and exit Clean View permanent at the 480 px minimum viewport width', () => {
    expect(VIEWPORT_DISPLAY_MIN_WIDTH_PX).toBe(480)
    let state = createViewportDisplayState()
    state = reduceViewportDisplay(state, { type: 'toggle-clean-view' })
    const { markup } = renderStrip({
      state,
      initiallyOpenMenu: 'options',
    })
    const cleanView = tag(markup, 'data-viewport-display-clean-view')
    expect(cleanView).toContain('aria-pressed="true"')
    expect(cleanView).not.toContain('disabled')
    expect(buttonText(markup, 'data-viewport-display-clean-view')).toBe(
      'Exit Clean View',
    )
    const wireframe = tag(markup, 'data-viewport-display-wireframe')
    expect(wireframe).not.toContain('disabled')
    expect(buttonText(markup, 'data-viewport-display-wireframe')).toBe(
      'Wireframe',
    )
    const optionsStart = markup.indexOf('data-viewport-display-options=""')
    expect(optionsStart).toBeGreaterThan(0)
    expect(markup.indexOf('data-viewport-display-wireframe')).toBeLessThan(
      optionsStart,
    )
    expect(markup.indexOf('data-viewport-display-clean-view')).toBeLessThan(
      optionsStart,
    )
  })

  it('closes menus on Escape and returns focus to the owning trigger', () => {
    expect(isViewportDisplayEscapeKey('Escape')).toBe(true)
    expect(isViewportDisplayEscapeKey('Enter')).toBe(false)
    expect(isViewportDisplayEscapeKey(' ')).toBe(false)

    const menus: readonly ViewportDisplayMenuId[] = ['mode', 'options']
    for (const menu of menus) {
      expect(
        nextViewportDisplayMenu(null, { type: 'toggle', menu }),
      ).toEqual({ open: menu, returnFocus: null })
      expect(
        nextViewportDisplayMenu(menu, { type: 'toggle', menu }),
      ).toEqual({ open: null, returnFocus: null })
      expect(
        nextViewportDisplayMenu(menu, { type: 'escape' }),
      ).toEqual({ open: null, returnFocus: menu })
      expect(
        nextViewportDisplayMenu(menu, { type: 'close', menu }),
      ).toEqual({ open: null, returnFocus: menu })
    }
    expect(nextViewportDisplayMenu('mode', { type: 'toggle', menu: 'options' })).toEqual({
      open: 'options',
      returnFocus: null,
    })
    expect(nextViewportDisplayMenu(null, { type: 'escape' })).toEqual({
      open: null,
      returnFocus: null,
    })
    expect(nextViewportDisplayMenu('options', { type: 'close' })).toEqual({
      open: null,
      returnFocus: null,
    })
  })

  it('X2: exposes Frame selection/scene and Solo within one reach, with scene fallback title', () => {
    const bare = renderStrip().markup
    expect(bare).not.toContain('data-viewport-display-frame-selection')
    expect(bare).not.toContain('data-viewport-display-solo')

    const fallback = renderStrip({
      onFrameSelection: vi.fn(),
      onFrameScene: vi.fn(),
      canFrameSelection: false,
      canFrameScene: true,
      onToggleSolo: vi.fn(),
      canSolo: false,
      soloActive: false,
    }).markup
    const frameSel = tag(fallback, 'data-viewport-display-frame-selection')
    expect(frameSel).toContain('title="No selection — frames the scene instead"')
    expect(frameSel).not.toContain('disabled')
    expect(buttonText(fallback, 'data-viewport-display-frame-selection')).toBe('Frame selection')
    expect(buttonText(fallback, 'data-viewport-display-frame-scene')).toBe('Frame scene')
    expect(tag(fallback, 'data-viewport-display-frame-scene')).not.toContain('disabled')
    const solo = tag(fallback, 'data-viewport-display-solo')
    expect(solo).toContain('aria-pressed="false"')
    expect(solo).toContain('disabled')
    expect(buttonText(fallback, 'data-viewport-display-solo')).toBe('Solo')

    const active = renderStrip({
      onFrameSelection: vi.fn(),
      canFrameSelection: true,
      canFrameScene: true,
      onToggleSolo: vi.fn(),
      soloActive: true,
      soloTargetLabel: 'handL',
    }).markup
    expect(tag(active, 'data-viewport-display-frame-selection')).toContain(
      'title="Center the selected part or group in the viewport"',
    )
    expect(tag(active, 'data-viewport-display-solo')).toContain('aria-pressed="true"')
    expect(tag(active, 'data-viewport-display-solo')).not.toContain('disabled')
    expect(buttonText(active, 'data-viewport-display-solo')).toBe('Exit Solo')
    expect(active).toContain('data-solo="true"')
    // Frame/Solo sit in the permanent row: before the Options anchor.
    expect(active.indexOf('data-viewport-display-frame-selection')).toBeLessThan(
      active.indexOf('data-viewport-display-options-trigger'),
    )
    expect(active.indexOf('data-viewport-display-solo')).toBeLessThan(
      active.indexOf('data-viewport-display-options-trigger'),
    )
    // F4: masked-editability hint is shown only while solo is active.
    expect(active).toContain('data-viewport-display-solo-hint')
    expect(active).toContain('Solo masks the viewport only')
    expect(active).toContain('still be edited')
    expect(fallback).not.toContain('data-viewport-display-solo-hint')
  })

  it('X2/F1+F5: Solo disabled reasons (Render/hidden/empty) surface as titles', () => {
    for (const reason of [
      'Solo is unavailable in Render',
      'Target is hidden — unhide to solo',
      'Selected group has no parts to solo',
    ]) {
      const { markup } = renderStrip({
        onToggleSolo: vi.fn(),
        canSolo: false,
        soloDisabledReason: reason,
      })
      const solo = tag(markup, 'data-viewport-display-solo')
      expect(solo).toContain('disabled')
      expect(solo).toContain(`title="${reason}"`)
    }
  })

  it('X3: Lighting disclosure sits in permanent row, default expanded, monitor unaffected', () => {
    const open = renderStrip({ lightingDialOpen: true, onToggleLightingDial: vi.fn() }).markup
    const btn = tag(open, 'data-viewport-display-lighting')
    expect(btn).toContain('aria-expanded="true"')
    expect(btn).not.toContain('aria-pressed')
    expect(open).toContain('>Lighting<')
    expect(open).toContain('data-lighting-dial-open="true"')
    const closed = renderStrip({ lightingDialOpen: false, onToggleLightingDial: vi.fn() }).markup
    expect(tag(closed, 'data-viewport-display-lighting')).toContain('aria-expanded="false"')
    expect(closed).toContain('data-lighting-dial-open="false"')
    // Handler-gated: absent when not supplied (existing tests unchanged).
    expect(renderStrip().markup).not.toContain('data-viewport-display-lighting')
    // Disclosure does not fight X2 strip: Lighting before Frame/Solo, before Options.
    const both = renderStrip({
      lightingDialOpen: true,
      onToggleLightingDial: vi.fn(),
      onFrameSelection: vi.fn(),
      onToggleSolo: vi.fn(),
    }).markup
    expect(both.indexOf('data-viewport-display-lighting')).toBeLessThan(both.indexOf('data-viewport-display-frame-selection'))
    expect(both.indexOf('data-viewport-display-solo')).toBeLessThan(both.indexOf('data-viewport-display-options-trigger'))
  })

  it('X3: Reset workspace layout lives in Options menu only', () => {
    const collapsed = renderStrip({ onResetWorkspaceLayout: vi.fn() }).markup
    expect(collapsed).not.toContain('data-viewport-display-reset-layout')
    const open = renderStrip({ onResetWorkspaceLayout: vi.fn(), initiallyOpenMenu: 'options' }).markup
    expect(open).toContain('data-viewport-display-reset-layout')
    expect(buttonText(open, 'data-viewport-display-reset-layout')).toBe('Reset workspace layout')
    expect(tag(open, 'data-viewport-display-reset-layout')).not.toContain('disabled')
    // M1: newer-version prefs -> Reset disabled with honest reason.
    const blocked = renderStrip({
      onResetWorkspaceLayout: vi.fn(),
      resetWorkspaceLayoutDisabledReason: 'Layout prefs are from a newer version — not modified.',
      initiallyOpenMenu: 'options',
    }).markup
    const blockedBtn = tag(blocked, 'data-viewport-display-reset-layout')
    expect(blockedBtn).toContain('disabled')
    expect(blocked).toContain('Layout prefs are from a newer version')
  })

  it('registers no duplicate shortcuts or global document listeners', () => {
    const source = readFileSync(
      new URL('./ViewportDisplayStrip.tsx', import.meta.url),
      'utf8',
    )
    expect(source).not.toMatch(/addEventListener/)
    expect(source).not.toMatch(/window\./)
    expect(source).not.toMatch(/document\./)
    expect(source).not.toMatch(/aria-keyshortcuts/)
  })
})
