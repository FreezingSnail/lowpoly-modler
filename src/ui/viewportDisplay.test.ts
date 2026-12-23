import { describe, expect, it } from 'vitest'
import {
  createViewportDisplayState,
  DEFAULT_EDGE_DISPLAY_STYLE,
  desiredViewportDisplay,
  EDGE_WIDTH_MAX,
  EDGE_WIDTH_MIN,
  effectiveViewportDisplay,
  reduceViewportDisplay,
  VIEWPORT_OVERLAYS,
  type ViewportDisplayAction,
} from './viewportDisplay'

function apply(
  state: ReturnType<typeof createViewportDisplayState>,
  action: ViewportDisplayAction,
) {
  return reduceViewportDisplay(state, action)
}

describe('session viewport display', () => {
  it('defaults to Solid, grid on, and editor overrides off', () => {
    const state = createViewportDisplayState()
    expect(state.meshMode).toBe('solid')
    expect(state.lastWireMode).toBe('solid-wireframe')
    expect(state.grid).toBe(true)
    expect(state.xray).toBe(false)
    expect(state.bones).toBe(false)
    expect(state.editorOverrides).toBe(false)
    expect(state.cleanView).toBe(false)
    expect(state.edge).toEqual(DEFAULT_EDGE_DISPLAY_STYLE)
    expect(VIEWPORT_OVERLAYS).toEqual([
      'helpers',
      'references',
      'selection',
      'rig',
      'motion',
    ])
    for (const overlay of VIEWPORT_OVERLAYS) {
      expect(state.overlays[overlay]).toBe(false)
    }
  })

  it('toggles one-click wireframe between Solid and the last wire mode', () => {
    let state = createViewportDisplayState()
    state = apply(state, { type: 'toggle-wireframe' })
    expect(state.meshMode).toBe('solid-wireframe')
    expect(state.lastWireMode).toBe('solid-wireframe')

    state = apply(state, { type: 'toggle-wireframe' })
    expect(state.meshMode).toBe('solid')
    expect(state.lastWireMode).toBe('solid-wireframe')

    state = apply(state, { type: 'set-mesh-mode', mode: 'wireframe' })
    expect(state).toMatchObject({ meshMode: 'wireframe', lastWireMode: 'wireframe' })
    state = apply(state, { type: 'toggle-wireframe' })
    expect(state).toMatchObject({ meshMode: 'solid', lastWireMode: 'wireframe' })

    state = apply(state, { type: 'toggle-wireframe' })
    expect(state).toMatchObject({ meshMode: 'wireframe', lastWireMode: 'wireframe' })
  })

  it('does not lose last wire mode when setting Solid explicitly', () => {
    let state = createViewportDisplayState()
    state = apply(state, { type: 'set-mesh-mode', mode: 'wireframe' })
    state = apply(state, { type: 'set-mesh-mode', mode: 'solid' })
    expect(state.meshMode).toBe('solid')
    expect(state.lastWireMode).toBe('wireframe')
    const again = apply(state, { type: 'set-mesh-mode', mode: 'solid' })
    expect(again).toBe(state)
    state = apply(state, { type: 'toggle-wireframe' })
    expect(state.meshMode).toBe('wireframe')
  })

  it('toggles grid, x-ray, bones, overlays and editor overrides', () => {
    let state = createViewportDisplayState()
    state = apply(state, { type: 'toggle-grid' })
    expect(state.grid).toBe(false)
    state = apply(state, { type: 'toggle-xray' })
    expect(state.xray).toBe(true)
    state = apply(state, { type: 'toggle-bones' })
    expect(state.bones).toBe(true)
    state = apply(state, { type: 'toggle-editor-overrides' })
    expect(state.editorOverrides).toBe(true)
    for (const overlay of VIEWPORT_OVERLAYS) {
      state = apply(state, { type: 'toggle-overlay', overlay })
      expect(state.overlays[overlay]).toBe(true)
    }
    state = apply(state, { type: 'set-overlay', overlay: 'rig', enabled: false })
    expect(state.overlays.rig).toBe(false)
    state = apply(state, { type: 'set-grid', enabled: true })
    expect(state.grid).toBe(true)
    expect(apply(state, { type: 'set-grid', enabled: true })).toBe(state)

    const reset = apply(state, { type: 'reset-display' })
    expect(reset).toEqual(createViewportDisplayState())
  })

  it('reveals both rig prerequisites in one action and preserves other preferences', () => {
    let state = createViewportDisplayState()
    state = apply(state, { type: 'set-xray', enabled: true })
    state = apply(state, { type: 'set-grid', enabled: false })
    state = apply(state, { type: 'reveal-rig' })
    expect(state.bones).toBe(true)
    expect(state.overlays.rig).toBe(true)
    expect(state.xray).toBe(true)
    expect(state.grid).toBe(false)
    expect(state.cleanView).toBe(false)
    expect(apply(state, { type: 'reveal-rig' })).toBe(state)

    state = apply(state, { type: 'set-clean-view', enabled: true })
    const masked = effectiveViewportDisplay(state)
    expect(masked.bones).toBe(false)
    expect(masked.overlays.rig).toBe(false)
    state = apply(state, { type: 'toggle-clean-view' })
    expect(effectiveViewportDisplay(state).bones).toBe(true)
    expect(effectiveViewportDisplay(state).overlays.rig).toBe(true)
  })

  it('keeps desired settings and masks effective values under Clean View', () => {
    let state = createViewportDisplayState()
    state = apply(state, { type: 'set-mesh-mode', mode: 'solid-wireframe' })
    state = apply(state, { type: 'set-xray', enabled: true })
    state = apply(state, { type: 'set-bones', enabled: true })
    state = apply(state, { type: 'set-editor-overrides', enabled: true })
    for (const overlay of VIEWPORT_OVERLAYS) {
      state = apply(state, { type: 'set-overlay', overlay, enabled: true })
    }
    state = apply(state, {
      type: 'set-edge-style',
      patch: { color: '#ff5500', opacity: 0.5, width: 2, scope: 'selection', occluded: 'visible' },
    })
    const desired = desiredViewportDisplay(state)
    expect(desired.xray).toBe(true)

    state = apply(state, { type: 'set-clean-view', enabled: true })
    const effective = effectiveViewportDisplay(state)
    expect(effective.cleanView).toBe(true)
    expect(effective.meshMode).toBe('solid-wireframe')
    expect(effective.edge.color).toBe('#ff5500')
    expect(effective.xray).toBe(false)
    expect(effective.grid).toBe(false)
    expect(effective.bones).toBe(false)
    expect(effective.editorOverrides).toBe(false)
    for (const overlay of VIEWPORT_OVERLAYS) {
      expect(effective.overlays[overlay]).toBe(false)
    }
    // Desired remains intact, so exiting restores the exact previous values.
    expect(desiredViewportDisplay(state)).toEqual(desired)
    expect(state.grid).toBe(true)
    expect(state.xray).toBe(true)
    expect(state.bones).toBe(true)

    state = apply(state, { type: 'toggle-clean-view' })
    expect(state.cleanView).toBe(false)
    const restored = effectiveViewportDisplay(state)
    expect(restored).toEqual({ ...desired, cleanView: false })
    expect(restored.xray).toBe(true)
    expect(restored.grid).toBe(true)
    expect(restored.bones).toBe(true)
    expect(restored.editorOverrides).toBe(true)
    for (const overlay of VIEWPORT_OVERLAYS) {
      expect(restored.overlays[overlay]).toBe(true)
    }
  })

  it('keeps repeated Clean View round trips lossless', () => {
    let state = createViewportDisplayState()
    state = apply(state, { type: 'set-xray', enabled: true })
    state = apply(state, { type: 'set-overlay', overlay: 'references', enabled: true })
    const desired = desiredViewportDisplay(state)
    for (let i = 0; i < 4; i += 1) {
      state = apply(state, { type: 'toggle-clean-view' })
      expect(effectiveViewportDisplay(state).xray).toBe(false)
      expect(effectiveViewportDisplay(state).overlays.references).toBe(false)
      state = apply(state, { type: 'toggle-clean-view' })
      expect(effectiveViewportDisplay(state)).toEqual({ ...desired, cleanView: false })
    }
  })

  it('retains wireframe while Clean View is active', () => {
    let state = createViewportDisplayState()
    state = apply(state, { type: 'set-mesh-mode', mode: 'wireframe' })
    state = apply(state, { type: 'set-clean-view', enabled: true })
    expect(effectiveViewportDisplay(state).meshMode).toBe('wireframe')
    state = apply(state, { type: 'toggle-wireframe' })
    expect(state.meshMode).toBe('solid')
    expect(effectiveViewportDisplay(state).meshMode).toBe('solid')
    state = apply(state, { type: 'toggle-wireframe' })
    expect(effectiveViewportDisplay(state).meshMode).toBe('wireframe')
  })

  it('sanitizes and clamps edge style patches', () => {
    let state = createViewportDisplayState()
    state = apply(state, {
      type: 'set-edge-style',
      patch: { color: '   ', opacity: 5, width: 100 },
    })
    expect(state.edge.color).toBe(DEFAULT_EDGE_DISPLAY_STYLE.color)
    expect(state.edge.opacity).toBe(1)
    expect(state.edge.width).toBe(EDGE_WIDTH_MAX)

    state = apply(state, {
      type: 'set-edge-style',
      patch: { opacity: -2, width: 0.01 },
    })
    expect(state.edge.opacity).toBe(0)
    expect(state.edge.width).toBe(EDGE_WIDTH_MIN)

    state = apply(state, {
      type: 'set-edge-style',
      patch: { color: '#abcdef', scope: 'selection', occluded: 'dimmed' },
    })
    expect(state.edge).toMatchObject({
      color: '#abcdef',
      scope: 'selection',
      occluded: 'dimmed',
    })
    expect(
      apply(state, { type: 'set-edge-style', patch: { opacity: Number.NaN } }),
    ).toBe(state)
  })

  it('ignores unknown runtime overlay names and never mutates prior state', () => {
    const state = createViewportDisplayState()
    const next = apply(state, { type: 'toggle-grid' })
    expect(next).not.toBe(state)
    expect(state.grid).toBe(true)
    const unknown = reduceViewportDisplay(state, {
      type: 'toggle-overlay',
      overlay: 'unknown' as never,
    })
    expect(unknown).toBe(state)
  })
})
