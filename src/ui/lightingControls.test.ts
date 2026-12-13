import { describe, expect, it } from 'vitest'
import {
  ambientLightPatch,
  directionalLightPatch,
  hexToRgb,
  nextPointLightId,
  pointLightPatch,
  resolveLightingControlValues,
  rgbToHex,
  toggleGlowPatch,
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

  it('hex helpers round-trip and reject malformed input', () => {
    expect(rgbToHex([255, 180, 90])).toBe('#ffb45a')
    expect(hexToRgb('#FFB45A')).toEqual([255, 180, 90])
    expect(hexToRgb('#zzz')).toBeNull()
    expect(hexToRgb('ffb45a')).toBeNull()
  })
})
