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
