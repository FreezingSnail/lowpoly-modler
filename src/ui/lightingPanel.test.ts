import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import LightingPanel, {
  lightingPanelLayout,
  type LightingPanelProps,
} from './LightingPanel'
import {
  lightRigPatch,
  resolveLightingControlValues,
  type LightRigPresetId,
} from './lightingControls'
import { createProject, patchProjectPresentation } from '../editor/document'

/** Values after applying rig `id` to a custom document (world space). */
function presetRigValues(id: LightRigPresetId) {
  const document = patchProjectPresentation(
    createProject({
      presentation: {
        directional: {
          color: [200, 210, 255], intensity: 2.5, direction: { x: -1, y: 2, z: 3 },
        },
        ambient: { color: [255, 180, 90], intensity: 0.4 },
      },
    }),
    lightRigPatch(id)!,
  )
  return resolveLightingControlValues(document.presentation)
}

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

  it('five shading looks, Legacy reset and derived Custom label (P04)', () => {
    const balanced = renderPanel({ grain: { cellPx: 2, strength: 0.65, bands: 4 } })
    for (const id of ['flat', 'retro', 'balanced', 'fine', 'cel']) {
      expect(balanced, id).toContain(`data-shading-look="${id}"`)
    }
    expect(balanced).toContain('data-shading-legacy-reset=""')
    expect(balanced).toContain('Legacy reset')
    expect(balanced).toContain('data-shading-look-current="">Balanced<')
    expect(tag(balanced, 'data-shading-look="balanced"')).toContain('aria-pressed="true"')
    expect(tag(balanced, 'data-shading-look="cel"')).toContain('aria-pressed="false"')
    expect(balanced).toContain('>Cel<')

    // Legacy file (no grain record): derived look is Legacy.
    const legacy = renderPanel({ grain: null })
    expect(legacy).toContain('data-shading-look-current="">Legacy<')
    // Divergent authored profile: Custom, no preset pressed.
    const custom = renderPanel({ grain: { cellPx: 2.5, strength: 0.8, bands: 5 } })
    expect(custom).toContain('data-shading-look-current="">Custom<')
    for (const id of ['flat', 'retro', 'balanced', 'fine', 'cel']) {
      expect(tag(custom, `data-shading-look="${id}"`)).toContain('aria-pressed="false"')
    }
    // Flat (off): the preserved profile still derives Flat.
    const flat = renderPanel({
      ditheredLighting: false,
      grain: { cellPx: 2, strength: 0.65, bands: 4 },
    })
    expect(flat).toContain('data-shading-look-current="">Flat<')
    expect(tag(flat, 'data-shading-look="flat"')).toContain('aria-pressed="true"')
  })

  it('grain size/strength/bands fields + sliders share ranges and endpoints (P04)', () => {
    const markup = renderPanel({ grain: { cellPx: 1.25, strength: 0.4, bands: 6 } })
    expect(markup).toContain('data-grain-cell-size=""')
    expect(markup).toContain('aria-label="Grain size in logical pixels"')
    expect(tag(markup, 'data-grain-cell-size')).toContain('min="1"')
    expect(tag(markup, 'data-grain-cell-size')).toContain('max="6"')
    expect(tag(markup, 'data-grain-cell-size')).toContain('step="0.25"')
    expect(tag(markup, 'data-grain-cell-size')).toContain('value="1.25"')

    expect(markup).toContain('data-grain-strength=""')
    expect(markup).toContain('aria-label="Grain strength percent"')
    expect(tag(markup, 'data-grain-strength')).toContain('min="0"')
    expect(tag(markup, 'data-grain-strength')).toContain('max="100"')
    // Strength displays as percent: 0.4 -> 40.
    expect(tag(markup, 'data-grain-strength')).toContain('value="40"')
    expect(markup).toContain('>%<')

    expect(markup).toContain('data-grain-bands=""')
    expect(markup).toContain('aria-label="Grain bands"')
    expect(tag(markup, 'data-grain-bands')).toContain('min="2"')
    expect(tag(markup, 'data-grain-bands')).toContain('max="16"')
    expect(tag(markup, 'data-grain-bands')).toContain('step="1"')
    expect(tag(markup, 'data-grain-bands')).toContain('value="6"')

    for (const hook of ['cell-size', 'strength', 'bands']) {
      expect(markup, hook).toContain(`data-grain-slider="${hook}"`)
    }
    expect(tag(markup, 'data-grain-slider="cell-size"')).toContain('type="range"')
    expect(tag(markup, 'data-grain-slider="cell-size"')).toContain('min="1"')
    expect(tag(markup, 'data-grain-slider="cell-size"')).toContain('max="6"')
    expect(tag(markup, 'data-grain-slider="strength"')).toContain('min="0"')
    expect(tag(markup, 'data-grain-slider="strength"')).toContain('max="100"')
    expect(tag(markup, 'data-grain-slider="bands"')).toContain('min="2"')
    expect(tag(markup, 'data-grain-slider="bands"')).toContain('max="16"')
    // Slider committed values agree with the number fields.
    expect(tag(markup, 'data-grain-slider="cell-size"')).toContain('value="1.25"')
    expect(tag(markup, 'data-grain-slider="strength"')).toContain('value="40"')
    expect(tag(markup, 'data-grain-slider="bands"')).toContain('value="6"')
  })

  it('grain fields disable on Flat and while editing; presets disable too (P04)', () => {
    const flat = renderPanel({
      ditheredLighting: false,
      grain: { cellPx: 2, strength: 0.65, bands: 4 },
    })
    for (const hook of [
      'data-grain-cell-size',
      'data-grain-strength',
      'data-grain-bands',
      'data-grain-slider="cell-size"',
      'data-grain-slider="strength"',
      'data-grain-slider="bands"',
    ]) {
      expect(tag(flat, hook), hook).toContain('disabled')
    }
    // Presets + legacy reset stay available on Flat (they re-enable).
    expect(tag(flat, 'data-shading-look="balanced"')).not.toContain('disabled')
    expect(tag(flat, 'data-shading-legacy-reset')).not.toContain('disabled')

    const locked = renderPanel({
      disabled: true,
      grain: { cellPx: 2, strength: 0.65, bands: 4 },
    })
    for (const hook of [
      'data-grain-cell-size',
      'data-grain-strength',
      'data-grain-bands',
      'data-shading-look="flat"',
      'data-shading-look="cel"',
      'data-shading-legacy-reset',
    ]) {
      expect(tag(locked, hook), hook).toContain('disabled')
    }
  })

  it('legacy (absent grain) fields show the Balanced edit base (P04)', () => {
    const markup = renderPanel({ grain: null })
    expect(tag(markup, 'data-grain-cell-size')).toContain('value="2"')
    expect(tag(markup, 'data-grain-strength')).toContain('value="65"')
    expect(tag(markup, 'data-grain-bands')).toContain('value="4"')
  })

  it('five light rigs, derived Custom and rig reset (L06)', () => {
    // Custom authored rig matches no preset: Custom, nothing pressed.
    const custom = renderPanel()
    for (const id of ['studio', 'deep-space', 'rim-light', 'retro', 'overcast']) {
      expect(custom, id).toContain(`data-light-rig="${id}"`)
      expect(tag(custom, `data-light-rig="${id}"`)).toContain('aria-pressed="false"')
    }
    expect(custom).toContain('aria-label="Light rig"')
    expect(custom).toContain('data-light-rig-current="">Custom<')
    expect(custom).toContain('data-light-rig-reset=""')
    expect(custom).toContain('>Reset rig<')
    for (const label of ['>Studio<', '>Deep space<', '>Rim light<', '>Overcast<']) {
      expect(custom, label).toContain(label)
    }
    // Legacy untouched rig also derives Custom (no preset matches defaults).
    const legacy = renderPanel({ values: resolveLightingControlValues(undefined) })
    expect(legacy).toContain('data-light-rig-current="">Custom<')
  })

  it('applied preset derives pressed; shading look stays independent (L06)', () => {
    const rim = renderPanel({
      values: presetRigValues('rim-light'),
      grain: { cellPx: 2.5, strength: 0.8, bands: 5 },
    })
    expect(rim).toContain('data-light-rig-current="">Rim light<')
    expect(tag(rim, 'data-light-rig="rim-light"')).toContain('aria-pressed="true"')
    expect(tag(rim, 'data-light-rig="studio"')).toContain('aria-pressed="false"')
    // Edited grain still derives shading Custom while the rig stays Rim.
    expect(rim).toContain('data-shading-look-current="">Custom<')

    // Light Studio + shading Retro: both groups pressed independently —
    // light Retro and shading Retro are distinct controls.
    const both = renderPanel({
      values: presetRigValues('studio'),
      grain: { cellPx: 3, strength: 1, bands: 3 },
    })
    expect(both).toContain('data-light-rig-current="">Studio<')
    expect(tag(both, 'data-light-rig="studio"')).toContain('aria-pressed="true"')
    expect(tag(both, 'data-light-rig="retro"')).toContain('aria-pressed="false"')
    expect(both).toContain('data-shading-look-current="">Retro<')
    expect(tag(both, 'data-shading-look="retro"')).toContain('aria-pressed="true"')
    expect(tag(both, 'data-shading-look="studio"')).toBe('')

    // Camera-locked same numerics are Custom, not the world preset.
    const locked = renderPanel({
      values: presetRigValues('rim-light'),
      directionSpace: 'camera',
    })
    expect(locked).toContain('data-light-rig-current="">Custom<')
    expect(tag(locked, 'data-light-rig="rim-light"')).toContain('aria-pressed="false"')
    // Omitting directionSpace defaults to world: the preset derives.
    const world = renderPanel({ values: presetRigValues('overcast') })
    expect(world).toContain('data-light-rig-current="">Overcast<')
    expect(tag(world, 'data-light-rig="overcast"')).toContain('aria-pressed="true"')
  })

  it('rig buttons and reset disable while editing (L06)', () => {
    const locked = renderPanel({ disabled: true })
    for (const hook of [
      'data-light-rig="studio"',
      'data-light-rig="rim-light"',
      'data-light-rig="retro"',
      'data-light-rig-reset',
    ]) {
      expect(tag(locked, hook), hook).toContain('disabled')
    }
    const open = renderPanel()
    expect(tag(open, 'data-light-rig="rim-light"')).not.toContain('disabled')
    expect(tag(open, 'data-light-rig-reset')).not.toContain('disabled')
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
    // w7v: display helpers are distinguished from project settings.
    expect(shown).toContain('data-lighting-helpers-note')
    expect(shown).toContain('Display helper only')
    expect(shown).toContain('data-lighting-panel-scope-note')
    expect(shown).toContain('saved with the')
  })

  it('panel body carries no toolbar-group coupling (koe regression)', () => {
    const markup = renderPanel()
    expect(markup).toContain('class="lighting-panel-body"')
    // The general `.toolbar-group` rule gained `max-width: 100%` (aoz);
    // on the absolutely positioned body that resolved against the
    // trigger-sized `.lighting-panel` container and collapsed the
    // popover to trigger width, clipping labels and controls.
    expect(markup).not.toContain('toolbar-group')
    expect(markup).not.toContain('lighting-group')
    expect(tag(markup, 'data-lighting-panel=""')).toContain(
      'class="lighting-panel-body"',
    )
  })
})

describe('lightingPanelLayout viewport clamp (koe)', () => {
  it('keeps the 380px panel below the toggle at normal width', () => {
    const layout = lightingPanelLayout(
      { left: 900, top: 50, bottom: 76 },
      { width: 1440, height: 900 },
    )
    expect(layout.width).toBe(380)
    expect(layout.left).toBe(0)
    expect(layout.top).toBe(30)
    expect(layout.right).toBe('auto')
    // Viewport-space panel spans 900..1280 — inside 1440.
    expect(layout.maxHeight).toBe(560)
  })

  it('shifts left when the toggle sits near the right edge', () => {
    const layout = lightingPanelLayout(
      { left: 1300, top: 50, bottom: 76 },
      { width: 1440, height: 900 },
    )
    expect(1300 + layout.left).toBe(1440 - 8 - 380)
    expect(1300 + layout.left + layout.width).toBeLessThanOrEqual(1440 - 8)
  })

  it('shrinks and clamps to the left margin on a narrow window', () => {
    const layout = lightingPanelLayout(
      { left: 300, top: 90, bottom: 116 },
      { width: 390, height: 700 },
    )
    expect(layout.width).toBe(390 - 16)
    expect(300 + layout.left).toBe(8)
    expect(300 + layout.left + layout.width).toBeLessThanOrEqual(390 - 8)
  })

  it('caps height to the space below a wrapped (lower) toggle so it scrolls', () => {
    const layout = lightingPanelLayout(
      { left: 8, top: 94, bottom: 120 },
      { width: 390, height: 420 },
    )
    // 420 - 8 (margin) - (120 + 4 gap) = 288 of usable height.
    expect(layout.maxHeight).toBe(288)
    expect(layout.top).toBe(30)
    const tall = lightingPanelLayout(
      { left: 8, top: 40, bottom: 66 },
      { width: 1280, height: 800 },
    )
    expect(tall.maxHeight).toBe(560)
  })
})

describe('lighting panel local fog section (R07 authoring, 3.21)', () => {
  const fogConfig = {
    enabled: true,
    volumes: [
      {
        id: 'bank-1',
        kind: 'box' as const,
        density: 0.2,
        softness: 0.4,
        center: { x: 0, y: 1, z: 0 },
        halfExtents: { x: 2, y: 1, z: 2 },
      },
      {
        id: 'shaft-1',
        kind: 'cone' as const,
        density: 0.05,
        lightId: 'spot-1',
        range: 9,
      },
    ],
  }

  it('is absent without the prop (legacy panel unchanged)', () => {
    const markup = renderPanel()
    expect(markup).not.toContain('data-local-fog-volume')
    expect(markup).not.toContain('<legend>Local fog</legend>')
  })

  it('lists volumes with enable/density/softness controls and cone range', () => {
    const markup = renderPanel({
      localFogVolumes: fogConfig,
      onPatchLocalFogVolume: vi.fn(),
      onPatchLocalFogConfig: vi.fn(),
    })
    expect(markup).toContain('<legend>Local fog</legend>')
    expect(markup).toContain('data-local-fog-volume="bank-1"')
    expect(markup).toContain('data-local-fog-volume-enabled="bank-1"')
    expect(markup).toContain('data-local-fog-density="bank-1"')
    expect(markup).toContain('data-local-fog-softness="bank-1"')
    expect(markup).toContain('data-local-fog-volume="shaft-1"')
    expect(markup).toContain('data-local-fog-range="shaft-1"')
    // Box volumes carry no cone range input.
    expect(markup).not.toContain('data-local-fog-range="bank-1"')
    expect(markup).toContain('data-local-fog-enabled=""')
  })

  it('shows the empty state for a null config and disables controls without handlers', () => {
    expect(renderPanel({ localFogVolumes: null })).toContain(
      'data-local-fog-empty=""',
    )
    const readOnly = renderPanel({ localFogVolumes: fogConfig })
    expect(tag(readOnly, 'data-local-fog-density="bank-1"')).toContain(
      'disabled=""',
    )
  })
})

describe('lighting panel cinematic tone section (R05 authoring, 3.14)', () => {
  const toneRecord = {
    enabled: true,
    blackPoint: 0.05,
    shadowFloor: 0.1,
    exposure: 1.4,
    shoulder: 0.6,
    bands: 12,
    strength: 0.8,
    cellPx: 3,
    restCellSize: 0.05,
    anchor: 'screen' as const,
    localCoupling: 'legacy' as const,
  }

  it('is absent without the prop (legacy panel unchanged)', () => {
    const markup = renderPanel()
    expect(markup).not.toContain('data-cinematic-tone')
    expect(markup).not.toContain('<legend>Cinematic tone</legend>')
  })

  it('renders every record field control for an authored record', () => {
    const markup = renderPanel({
      cinematicTone: toneRecord,
      onPatchCinematicTone: vi.fn(),
    })
    expect(markup).toContain('<legend>Cinematic tone</legend>')
    expect(markup).toContain('data-cinematic-tone-enabled=""')
    expect(markup).toContain('data-cinematic-tone-clear=""')
    for (const slug of [
      'black-point',
      'shadow-floor',
      'exposure',
      'shoulder',
      'bands',
      'strength',
      'cell-px',
      'rest-cell-size',
    ]) {
      expect(markup).toContain(`data-cinematic-tone="${slug}"`)
    }
    expect(markup).toContain('data-cinematic-tone-anchor=""')
    expect(markup).toContain('data-cinematic-tone-local-coupling=""')
    // Authored values are controlled inputs (exposure 1.4, bands 12).
    expect(tag(markup, 'data-cinematic-tone="exposure"')).toContain(
      'value="1.4"',
    )
    expect(tag(markup, 'data-cinematic-tone="bands"')).toContain('value="12"')
    // SSR renders the controlled select's chosen option as selected.
    expect(markup).toMatch(/<option value="screen" selected=""/)
    expect(markup).toMatch(/<option value="legacy" selected=""/)
  })

  it('renders creation controls (no clear) for a null record, disabled without handlers', () => {
    const markup = renderPanel({
      cinematicTone: null,
      onPatchCinematicTone: vi.fn(),
    })
    expect(markup).toContain('<legend>Cinematic tone</legend>')
    expect(markup).toContain('data-cinematic-tone="exposure"')
    expect(markup).not.toContain('data-cinematic-tone-clear')

    const readOnly = renderPanel({ cinematicTone: toneRecord })
    expect(tag(readOnly, 'data-cinematic-tone="exposure"')).toContain(
      'disabled=""',
    )
    expect(tag(readOnly, 'data-cinematic-tone-enabled=""')).toContain(
      'disabled=""',
    )
  })
})

describe('lighting panel seeded particles section (R10 authoring, 3.24)', () => {
  const seededConfig = {
    enabled: true,
    emitters: [
      {
        id: 'dust-1',
        preset: 'dust' as const,
        spawnRate: 24,
        lifetimeSeconds: 6,
        drag: 0.05,
        peakAlpha: 0.35,
        startSize: 0.015,
        endSize: 0.03,
      },
      { id: 'jet-1', preset: 'exhaust' as const, parentId: null },
    ],
  }

  it('is absent without the prop (legacy panel unchanged)', () => {
    const markup = renderPanel()
    expect(markup).not.toContain('data-seeded-particle')
    expect(markup).not.toContain('<legend>Seeded particles</legend>')
  })

  it('renders config + per-emitter controls for an authored config', () => {
    const markup = renderPanel({
      seededParticles: seededConfig,
      onPatchSeededParticleEmitter: vi.fn(),
      onPatchSeededParticlesConfig: vi.fn(),
    })
    expect(markup).toContain('<legend>Seeded particles</legend>')
    expect(markup).toContain('data-seeded-particles-enabled=""')
    expect(markup).toContain('data-seeded-particle-emitter="dust-1"')
    expect(markup).toContain('data-seeded-particle-name="dust-1"')
    expect(markup).toContain('data-seeded-particle-enabled="dust-1"')
    expect(markup).toContain('data-seeded-particle-preset="dust-1"')
    expect(markup).toContain('data-seeded-particle-emitter="jet-1"')
    for (const slug of [
      'spawn-rate',
      'lifetime',
      'drag',
      'peak-alpha',
      'start-size',
      'end-size',
    ]) {
      expect(markup).toContain(`data-seeded-particle-kind="${slug}"`)
    }
    // Authored values are controlled inputs; unset fields show the
    // preset placeholder (exhaust lifetime 1.2 on jet-1).
    expect(
      tag(markup, 'data-seeded-particle-field="dust-1"'),
    ).toBeTruthy()
    expect(markup).toContain('value="24"')
    expect(markup).toContain('value="6"')
    expect(markup).toContain('placeholder="1.2"')
    // SSR renders the controlled preset select's chosen option.
    expect(markup).toMatch(/<option value="dust" selected=""/)
    expect(markup).toMatch(/<option value="exhaust" selected=""/)
  })

  it('shows the empty state for a null config and disables controls without handlers', () => {
    expect(renderPanel({ seededParticles: null })).toContain(
      'data-seeded-particles-empty=""',
    )
    const readOnly = renderPanel({ seededParticles: seededConfig })
    expect(
      tag(readOnly, 'data-seeded-particle-enabled="dust-1"'),
    ).toContain('disabled=""')
    expect(
      tag(readOnly, 'data-seeded-particle-preset="dust-1"'),
    ).toContain('disabled=""')
    expect(tag(readOnly, 'data-seeded-particles-enabled=""')).toContain(
      'disabled=""',
    )
  })
})
