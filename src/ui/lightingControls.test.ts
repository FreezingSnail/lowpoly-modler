import { describe, expect, it } from 'vitest'
import {
  LIGHTING_PANEL_SECTION_IDS,
  addPointLightPatch,
  ambientLightPatch,
  canAddPointLight,
  directionalLightPatch,
  hexToRgb,
  isLightingPanelEscapeKey,
  nextLightingPanelDisclosure,
  nextPointLightId,
  pointLightPatch,
  removePointLightPatch,
  resolveLightingControlValues,
  rgbToHex,
  toggleGlowPatch,
  updatePointLightPatch,
  type LightingControlValues,
} from './lightingControls'

describe('lighting control values (M11)', () => {
  it('resolves legacy defaults when presentation lighting is untouched', () => {
    const values = resolveLightingControlValues(undefined)
    expect(values.directional).toEqual({
      color: [255, 255, 255], intensity: 1,
      direction: { x: 6, y: 10, z: 8 }, customized: false,
    })
    expect(values.ambient).toEqual({
      color: [255, 255, 255], intensity: 0, customized: false,
    })
    expect(values.pointLights).toEqual([])
    expect(values.glow).toBe(false)
    expect(resolveLightingControlValues({}).directional.customized).toBe(false)
  })

  it('resolves authored values incl. point lights and glow', () => {
    const values = resolveLightingControlValues({
      glow: true,
      ambient: { color: [255, 180, 90], intensity: 0.4 },
      directional: {
        color: [200, 210, 255], intensity: 2.5,
        direction: { x: -1, y: 2, z: 3 },
      },
      pointLights: [
        { id: 'burst', color: [255, 180, 90], position: { x: 2, y: 1, z: 0 }, intensity: 3, range: 6 },
      ],
    })
    expect(values.directional.customized).toBe(true)
    expect(values.directional.intensity).toBe(2.5)
    expect(values.directional.direction).toEqual({ x: -1, y: 2, z: 3 })
    expect(values.ambient.customized).toBe(true)
    expect(values.pointLights).toHaveLength(1)
    expect(values.glow).toBe(true)
  })

  it('patch builders produce set-presentation patches; null clears', () => {
    expect(directionalLightPatch({
      color: [255, 180, 90], intensity: 3,
      direction: { x: 1, y: 0, z: 0 },
    })).toEqual({
      directional: {
        color: [255, 180, 90], intensity: 3,
        direction: { x: 1, y: 0, z: 0 },
      },
    })
    expect(ambientLightPatch({ color: [10, 20, 30], intensity: 0.5 })).toEqual({
      ambient: { color: [10, 20, 30], intensity: 0.5 },
    })
    expect(toggleGlowPatch()).toEqual({ glow: true })
    expect(toggleGlowPatch(true)).toEqual({ glow: null })
    const lights = [{
      id: 'burst', color: [255, 180, 90] as [number, number, number],
      position: { x: 2, y: 1, z: 0 }, intensity: 3, range: 6,
    }]
    expect(pointLightPatch(lights)).toEqual({ pointLights: lights })
    expect(pointLightPatch([])).toEqual({ pointLights: [] })
    expect(nextPointLightId(lights)).toBe('point-1')
    expect(nextPointLightId([{ ...lights[0], id: 'point-1' }])).toBe('point-2')
    expect(nextPointLightId([])).toBe('point-1')
  })

  it('panel disclosure: toggle/open/close and Escape returns focus (P01)', () => {
    const closed = { open: false, returnFocus: false }
    expect(nextLightingPanelDisclosure(closed, 'toggle')).toEqual({
      open: true, returnFocus: false,
    })
    expect(nextLightingPanelDisclosure({ open: true, returnFocus: false }, 'toggle')).toEqual(closed)
    expect(nextLightingPanelDisclosure(closed, 'open')).toEqual({
      open: true, returnFocus: false,
    })
    expect(nextLightingPanelDisclosure({ open: true, returnFocus: false }, 'open')).toEqual({
      open: true, returnFocus: false,
    })
    expect(nextLightingPanelDisclosure({ open: true, returnFocus: false }, 'close')).toEqual(closed)
    // Escape: closes + requests focus return to the toggle; no-op when closed.
    expect(nextLightingPanelDisclosure({ open: true, returnFocus: false }, 'escape')).toEqual({
      open: false, returnFocus: true,
    })
    expect(nextLightingPanelDisclosure(closed, 'escape')).toEqual(closed)
    expect(isLightingPanelEscapeKey('Escape')).toBe(true)
    expect(isLightingPanelEscapeKey('Enter')).toBe(false)
    expect(isLightingPanelEscapeKey('Tab')).toBe(false)
    expect(LIGHTING_PANEL_SECTION_IDS).toEqual(['shading', 'sun', 'ambient', 'points'])
  })

  it('point add/update/remove preserve other points and the 8-light cap (P01)', () => {
    const eight: LightingControlValues['pointLights'] = Array.from(
      { length: 8 },
      (_, i) => ({
        id: `point-${i + 1}`,
        color: [255, 180, 90] as [number, number, number],
        position: { x: i, y: 0, z: 0 },
        intensity: 2,
        range: 6,
      }),
    )
    const full: LightingControlValues = {
      directional: resolveLightingControlValues(undefined).directional,
      ambient: resolveLightingControlValues(undefined).ambient,
      pointLights: eight,
      glow: false,
    }
    expect(canAddPointLight(full)).toBe(false)
    // At cap, add is a no-op patch over the same list.
    expect(addPointLightPatch(full)).toEqual(pointLightPatch(eight))

    const one: LightingControlValues = { ...full, pointLights: eight.slice(0, 1) }
    expect(canAddPointLight(one)).toBe(true)
    const added = addPointLightPatch(one).pointLights!
    expect(added).toHaveLength(2)
    expect(added[1]).toEqual({
      id: 'point-2', color: [255, 180, 90],
      position: { x: 2, y: 2, z: 2 }, intensity: 2, range: 6,
    })

    // Recolor one point (demo path): only that entry changes.
    const recolored = updatePointLightPatch(
      eight, 'point-3', { color: [10, 20, 30] },
    ).pointLights!
    expect(recolored[2].color).toEqual([10, 20, 30])
    expect(recolored[2].id).toBe('point-3')
    expect(recolored[0]).toEqual(eight[0])
    expect(recolored[7]).toEqual(eight[7])
    expect(recolored).toHaveLength(8)

    const removed = removePointLightPatch(eight, 'point-3').pointLights!
    expect(removed.map((l) => l.id)).toEqual([
      'point-1', 'point-2', 'point-4', 'point-5',
      'point-6', 'point-7', 'point-8',
    ])
    expect(canAddPointLight({ ...full, pointLights: removed })).toBe(true)
  })

  it('hex helpers round-trip and reject malformed input', () => {
    expect(rgbToHex([255, 180, 90])).toBe('#ffb45a')
    expect(hexToRgb('#FFB45A')).toEqual([255, 180, 90])
    expect(hexToRgb('#zzz')).toBeNull()
    expect(hexToRgb('ffb45a')).toBeNull()
  })
})
