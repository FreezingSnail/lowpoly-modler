import { describe, expect, it } from 'vitest'
import {
  glbAssetExtrasForDocument,
  summarizeNativeOnlyLightingEffects,
} from './lightingLimitations'
import type { ProjectDocument } from '../editor/document'

function docWith(
  presentation: ProjectDocument['presentation'],
  assetExtras?: ProjectDocument['assetExtras'],
): Pick<ProjectDocument, 'presentation' | 'assetExtras'> {
  return {
    ...(presentation === undefined ? {} : { presentation }),
    ...(assetExtras === undefined ? {} : { assetExtras }),
  }
}

describe('native-only lighting export summary (M11)', () => {
  it('legacy/untouched presentation reports nothing (export bytes preserved)', () => {
    expect(summarizeNativeOnlyLightingEffects(docWith(undefined))).toEqual([])
    expect(summarizeNativeOnlyLightingEffects(docWith({}))).toEqual([])
    expect(
      summarizeNativeOnlyLightingEffects(docWith({ ditheredLighting: false })),
    ).toEqual([])
    expect(summarizeNativeOnlyLightingEffects(docWith({ glow: false }))).toEqual([])
    expect(summarizeNativeOnlyLightingEffects(docWith({ pointLights: [] }))).toEqual([])
    expect(glbAssetExtrasForDocument(docWith(undefined))).toBeUndefined()
    expect(
      glbAssetExtrasForDocument(docWith(undefined, { studio: 'x' })),
    ).toEqual({ studio: 'x' })
  })

  it('states each authored effect in deterministic order', () => {
    const lines = summarizeNativeOnlyLightingEffects(
      docWith({
        ditheredLighting: true,
        glow: true,
        ambient: { color: [255, 180, 90], intensity: 0.4 },
        directional: {
          color: [255, 255, 255], intensity: 2,
          direction: { x: -1, y: 2, z: 3 },
        },
        pointLights: [
          { id: 'burst', color: [255, 180, 90], position: { x: 2, y: 1, z: 0 }, intensity: 3, range: 6 },
        ],
      }),
    )
    expect(lines).toHaveLength(5)
    expect(lines[0].toLowerCase()).toContain('dithered')
    expect(lines[1]).toContain('ambient')
    expect(lines[2]).toContain('directional')
    expect(lines[3]).toContain('point light')
    expect(lines[3]).toContain('burst')
    expect(lines[4]).toContain('Glow')
    for (const line of lines) expect(line).toContain('not exported')
  })

  it('reports grain profile and camera direction space (P02) in fixed order', () => {
    const lines = summarizeNativeOnlyLightingEffects(
      docWith({
        ditheredLighting: true,
        grain: { cellPx: 2, strength: 0.65, bands: 4 },
        ambient: { color: [255, 180, 90], intensity: 0.4 },
        directional: {
          color: [255, 255, 255], intensity: 2,
          direction: { x: -1, y: 2, z: 3 },
        },
        directionSpace: 'camera',
        pointLights: [
          { id: 'burst', color: [255, 180, 90], position: { x: 2, y: 1, z: 0 }, intensity: 3, range: 6 },
        ],
        glow: true,
      }),
    )
    expect(lines).toHaveLength(7)
    expect(lines[0].toLowerCase()).toContain('dithered')
    expect(lines[1].toLowerCase()).toContain('grain')
    expect(lines[2]).toContain('ambient')
    expect(lines[3]).toContain('directional')
    expect(lines[4].toLowerCase()).toContain('camera-relative')
    expect(lines[5]).toContain('point light')
    expect(lines[6]).toContain('Glow')
    for (const line of lines) expect(line).toContain('not exported')

    // Grain-only and camera-only profiles still report (authored effects).
    expect(
      summarizeNativeOnlyLightingEffects(
        docWith({ grain: { cellPx: 1, strength: 0, bands: 2 } }),
      ),
    ).toEqual([expect.stringContaining('grain')])
    const cameraOnly = summarizeNativeOnlyLightingEffects(
      docWith({
        directionSpace: 'camera',
        directional: {
          color: [255, 255, 255], intensity: 1,
          direction: { x: 0, y: 1, z: 0 },
        },
      }),
    )
    expect(cameraOnly).toHaveLength(2)
    expect(cameraOnly[1].toLowerCase()).toContain('camera-relative')

    const extras = glbAssetExtrasForDocument(
      docWith({ grain: { cellPx: 3, strength: 1, bands: 3 } }, { studio: 'x' }),
    )
    expect(extras?.studio).toBe('x')
    expect(extras?.lightingLimitations).toEqual([
      expect.stringContaining('grain'),
    ])
  })

  it('merges limitations into asset extras without clobbering authored keys', () => {
    const extras = glbAssetExtrasForDocument(
      docWith({ glow: true }, { studio: 'x', nested: { a: 1 } }),
    )
    expect(extras?.studio).toBe('x')
    expect(extras?.nested).toEqual({ a: 1 })
    expect(extras?.lightingLimitations).toEqual([
      expect.stringContaining('Glow'),
    ])
    // Authored limitation text wins verbatim (B3 contract).
    const authored = glbAssetExtrasForDocument(
      docWith({ glow: true }, { lightingLimitations: ['authored'] }),
    )
    expect(authored).toEqual({ lightingLimitations: ['authored'] })
  })
})
