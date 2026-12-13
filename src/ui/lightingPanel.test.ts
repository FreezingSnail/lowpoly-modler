import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import LightingPanel, { type LightingPanelProps } from './LightingPanel'
import { resolveLightingControlValues } from './lightingControls'

function customRigValues() {
  return resolveLightingControlValues({
    ditheredLighting: true,
    glow: true,
    ambient: { color: [255, 180, 90], intensity: 0.4 },
    directional: {
      color: [200, 210, 255], intensity: 2.5,
      direction: { x: -1, y: 2, z: 3 },
    },
    pointLights: Array.from({ length: 8 }, (_, i) => ({
      id: `point-${i + 1}`,
      color: i === 2 ? [10, 20, 30] as [number, number, number] : [255, 180, 90] as [number, number, number],
      position: { x: i, y: 1, z: 0 },
      intensity: 2 + i,
      range: 6,
    })),
  })
}

function renderPanel(overrides: Partial<LightingPanelProps> = {}) {
  const props: LightingPanelProps = {
    values: customRigValues(),
    ditheredLighting: true,
    disabled: false,
    onPatch: vi.fn(),
    initiallyOpen: true,
    ...overrides,
  }
  return renderToStaticMarkup(createElement(LightingPanel, props))
}

function tag(markup: string, needle: string): string {
  return markup.match(new RegExp(`<[^>]*${needle}[^>]*>`))?.[0] ?? ''
}

describe('lighting panel (P01)', () => {
  it('one disclosure wraps Shading/Sun/Ambient/Points in order (custom rig + 8 points)', () => {
    const markup = renderPanel()
    expect(markup).toContain('id="lighting-panel-toggle"')
    expect(markup).toContain('data-lighting-panel-toggle=""')
    expect(markup).toContain('aria-expanded="true"')
    expect(markup).toContain('aria-controls="lighting-panel"')
    expect(markup).toContain('id="lighting-panel"')
    expect(markup).toContain('data-lighting-panel=""')
    expect(markup).toContain('role="group"')
    expect(markup).toContain('aria-label="Lighting"')

    const order = ['>Shading<', '>Sun<', '>Ambient<', '>Points<'].map((s) =>
      markup.indexOf(s),
    )
    expect(order.every((i) => i >= 0)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    // All sections live inside the single panel, after the toggle.
    expect(markup.indexOf('id="lighting-panel-toggle"')).toBeLessThan(order[0])
    expect(markup.indexOf('id="lighting-panel"')).toBeLessThan(order[0])
  })

  it('preserves every legacy data hook, aria label and limit', () => {
    const markup = renderPanel()
    for (const hook of [
      'data-dithered-lighting-toggle=""',
      'data-directional-color=""',
      'data-directional-intensity=""',
      'data-directional-reset=""',
      'data-ambient-color=""',
      'data-ambient-intensity=""',
      'data-ambient-reset=""',
      'data-glow-toggle=""',
      'data-point-add=""',
    ]) {
      expect(markup, hook).toContain(hook)
    }
    for (const axis of ['x', 'y', 'z']) {
      expect(markup).toContain(`data-directional-direction="${axis}"`)
      expect(markup).toContain(`aria-label="Directional light direction ${axis}"`)
    }
    for (let i = 1; i <= 8; i += 1) {
      expect(markup).toContain(`data-point-color="point-${i}"`)
      expect(markup).toContain(`data-point-intensity="point-${i}"`)
      expect(markup).toContain(`data-point-range="point-${i}"`)
      expect(markup).toContain(`data-point-remove="point-${i}"`)
      expect(markup).toContain(`aria-label="Point light point-${i} color"`)
      expect(markup).toContain(`aria-label="Remove point light point-${i}"`)
    }
    expect(markup).toContain('aria-label="Directional light color"')
    expect(markup).toContain('aria-label="Directional light intensity"')
    expect(markup).toContain('aria-label="Ambient light color"')
    expect(markup).toContain('aria-label="Ambient light intensity"')
    expect(markup).toContain('min="0"')
    expect(markup).toContain('step="0.1"')
    expect(markup).toContain('step="0.5"')
    // Authored values flow through: sun color/intensity, point-3 recolor.
    expect(tag(markup, 'data-directional-color')).toContain('value="#c8d2ff"')
    expect(tag(markup, 'data-directional-intensity')).toContain('value="2.5"')
    expect(tag(markup, 'data-point-color="point-3"')).toContain('value="#0a141e"')
    expect(tag(markup, 'data-point-color="point-1"')).toContain('value="#ffb45a"')
    expect(tag(markup, 'data-glow-toggle')).toContain('aria-pressed="true"')
    expect(tag(markup, 'data-dithered-lighting-toggle')).toContain('aria-pressed="true"')
  })

  it('disables add at eight points and every control while editing', () => {
    const open = renderPanel()
    expect(tag(open, 'data-point-add')).toContain('disabled')

    const locked = renderPanel({ disabled: true })
    for (const hook of [
      'data-dithered-lighting-toggle',
      'data-directional-color',
      'data-directional-intensity',
      'data-directional-reset',
      'data-ambient-color',
      'data-ambient-intensity',
      'data-ambient-reset',
      'data-glow-toggle',
      'data-point-add',
      'data-point-color="point-1"',
      'data-point-remove="point-8"',
    ]) {
      expect(tag(locked, hook), hook).toContain('disabled')
    }
  })

  it('closed panel exposes only the toggle (inputs leave the tab order)', () => {
    const markup = renderPanel({ initiallyOpen: false })
    expect(markup).toContain('aria-expanded="false"')
    expect(markup).toContain('data-lighting-panel-toggle=""')
    expect(markup).not.toContain('data-lighting-panel=""')
    expect(markup).not.toContain('data-directional-color')
    expect(markup).not.toContain('data-point-color')
    expect(markup).not.toContain('data-point-add')
  })

  it('demo path: controlled values survive recolor, undo and reopen', () => {
    // Open panel shows the recolored point-3 from the controlled rig.
    const recolored = renderPanel()
    expect(tag(recolored, 'data-point-color="point-3"')).toContain('value="#0a141e"')
    // Undo in App reverts the presentation; a fresh open renders the
    // restored value because the panel holds no local copy of rig values.
    const original = resolveLightingControlValues({
      pointLights: [{
        id: 'point-3', color: [255, 180, 90],
        position: { x: 2, y: 1, z: 0 }, intensity: 4, range: 6,
      }],
    })
    const reopened = renderPanel({ values: original })
    expect(tag(reopened, 'data-point-color="point-3"')).toContain('value="#ffb45a"')
    expect(tag(reopened, 'data-point-intensity="point-3"')).toContain('value="4"')
  })

  it('brightness sliders sit beside the intensity numbers (P03 drag)', () => {
    const markup = renderPanel()
    for (const hook of [
      'data-lighting-intensity-slider="directional"',
      'data-lighting-intensity-slider="ambient"',
      'data-lighting-intensity-slider="point-point-1"',
      'type="range"',
    ]) {
      expect(markup, hook).toContain(hook)
    }
    expect(markup).toContain('aria-label="Directional light brightness"')
    expect(markup).toContain('aria-label="Ambient light brightness"')
    expect(markup).toContain('aria-label="Point light point-1 brightness"')
    // Number fields keep their legacy hooks alongside the sliders.
    expect(markup).toContain('data-directional-intensity=""')
    expect(markup).toContain('data-ambient-intensity=""')
    expect(markup).toContain('data-point-intensity="point-1"')
  })

  it('labeled XYZ position inputs by stable point id (L02)', () => {
    const markup = renderPanel()
    // 8 points × 3 axes, each with stable-id hooks and an axis attribute.
    expect(markup.match(/data-point-position=/g)).toHaveLength(24)
    for (let i = 1; i <= 8; i += 1) {
      expect(markup).toContain(`data-point-position="point-${i}"`)
      for (const axis of ['x', 'y', 'z']) {
        expect(markup).toContain(`data-point-position-axis="${axis}"`)
        expect(markup).toContain(
          `aria-label="Point light point-${i} position ${axis}"`,
        )
      }
    }
    // Authored positions flow through per point/axis (fixture: x=i-1,y=1,z=0).
    const inputs = markup.split('<input')
    const positionTag = (id: string, axis: string): string =>
      inputs.find(
        (t) =>
          t.includes(`data-point-position="${id}"`) &&
          t.includes(`data-point-position-axis="${axis}"`),
      ) ?? ''
    expect(positionTag('point-3', 'x')).toContain('value="2"')
    expect(positionTag('point-3', 'y')).toContain('value="1"')
    expect(positionTag('point-3', 'z')).toContain('value="0"')
    expect(positionTag('point-8', 'x')).toContain('value="7"')
    expect(positionTag('point-1', 'x')).toContain('value="0"')
  })

  it('XYZ inputs disable while editing; add re-enables after removal (L02)', () => {
    const locked = renderPanel({ disabled: true })
    const inputs = locked.split('<input')
    const xyz = inputs.filter((t) => t.includes('data-point-position='))
    expect(xyz).toHaveLength(24)
    for (const tagText of xyz) {
      expect(tagText).toContain('disabled')
    }
    // Seven points: add is enabled again (previously-full rig minus one).
    const seven = renderPanel({
      values: resolveLightingControlValues({
        pointLights: Array.from({ length: 7 }, (_, i) => ({
          id: `point-${i + 1}`,
          color: [255, 180, 90] as [number, number, number],
          position: { x: i, y: 1, z: 0 },
          intensity: 2,
          range: 6,
        })),
      }),
    })
    expect(tag(seven, 'data-point-add')).not.toContain('disabled')
  })

  it('placement-context prop is accepted without a camera (L02 fallback SSR)', () => {
    const markup = renderPanel({
      getPointLightPlacementContext: () => ({
        target: { x: 100, y: -50, z: 200 },
        boundsRadius: 10,
      }),
    })
    expect(markup).toContain('data-point-add=""')
  })

  it('session-only Helpers toggle defaults visible (L03 wiring)', () => {
    // Uncontrolled: panel-local session state starts visible.
    expect(tag(renderPanel(), 'data-lighting-helpers-toggle')).toContain(
      'aria-pressed="true"',
    )
    const withHelpers = renderPanel({ helpersVisible: false })
    expect(tag(withHelpers, 'data-lighting-helpers-toggle')).toContain(
      'aria-pressed="false"',
    )
    const shown = renderPanel({ helpersVisible: true })
    expect(tag(shown, 'data-lighting-helpers-toggle')).toContain(
      'aria-pressed="true"',
    )
  })
})
