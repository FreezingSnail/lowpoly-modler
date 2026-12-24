import { describe, expect, it } from 'vitest'
import {
  glbAssetExtrasForDocument,
  summarizeNativeOnlyLightingEffects,
} from './lightingLimitations'
import { createProject, type ProjectDocument } from '../editor/document'
import { planArtProfile } from '../viewport/artProfiles'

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

  it('D04: locked grain shading reports native-only in GLB extras, guides/helpers never listed as exported', () => {
    const presentation: ProjectDocument['presentation'] = {
      ditheredLighting: true,
      grain: { cellPx: 2, strength: 0.65, bands: 4 },
      directional: {
        color: [255, 244, 230], intensity: 0.9,
        direction: { x: 0.3, y: 0.6, z: 0.8 },
      },
      directionSpace: 'camera',
    }
    const lines = summarizeNativeOnlyLightingEffects(docWith(presentation))
    // Grain profile and camera-relative space are native renderer state:
    // both must be reported as not exported, in the fixed order.
    const grainLine = lines.find((line) => line.toLowerCase().includes('grain'))
    const cameraLine = lines.find((line) =>
      line.toLowerCase().includes('camera-relative'),
    )
    expect(grainLine).toContain('native-only')
    expect(grainLine).toContain('not exported')
    expect(cameraLine).toContain('native presentation')
    expect(cameraLine).toContain('not exported')
    expect(lines.indexOf(grainLine!)).toBeLessThan(lines.indexOf(cameraLine!))
    // Nothing in the report claims editor guides/helpers ship in the GLB:
    // guides are DocumentScene siblings built from editor state, never
    // document/export data, so they are absent by construction.
    for (const line of lines) {
      expect(line.toLowerCase()).not.toContain('guide')
      expect(line.toLowerCase()).not.toContain('helper')
      expect(line.toLowerCase()).not.toContain('socket')
    }

    const extras = glbAssetExtrasForDocument(docWith(presentation))
    expect(extras?.lightingLimitations).toEqual([...lines])
  })

  it('reports an active cinematic tone record (R05) after grain, and skips disabled/absent', () => {
    const lines = summarizeNativeOnlyLightingEffects(
      docWith({
        ditheredLighting: true,
        grain: { cellPx: 2, strength: 0.65, bands: 4 },
        cinematicTone: { exposure: 2, bands: 5, anchor: 'screen' },
        ambient: { color: [255, 180, 90], intensity: 0.4 },
        glow: true,
      }),
    )
    expect(lines).toHaveLength(5)
    expect(lines[0].toLowerCase()).toContain('dithered')
    expect(lines[1].toLowerCase()).toContain('grain')
    expect(lines[2].toLowerCase()).toContain('cinematic tone')
    expect(lines[2]).toContain('not exported')
    expect(lines[2]).toContain('native-only')
    expect(lines[3]).toContain('ambient')
    expect(lines[4]).toContain('Glow')

    // Absent and explicitly disabled records report nothing.
    expect(summarizeNativeOnlyLightingEffects(docWith({}))).toEqual([])
    expect(
      summarizeNativeOnlyLightingEffects(
        docWith({ cinematicTone: { enabled: false, exposure: 3 } }),
      ),
    ).toEqual([])
    // An empty record still resolves active (library defaults) and reports.
    expect(
      summarizeNativeOnlyLightingEffects(docWith({ cinematicTone: {} })),
    ).toEqual([expect.stringContaining('Cinematic tone')])

    const extras = glbAssetExtrasForDocument(
      docWith({ cinematicTone: { exposure: 2 } }, { studio: 'x' }),
    )
    expect(extras?.studio).toBe('x')
    expect(extras?.lightingLimitations).toEqual([
      expect.stringContaining('Cinematic tone'),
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

describe('property lane export limitations (M03)', () => {
  it('reports property lanes under animationPropertyLimitations and stays silent without lanes', () => {
    const withLanes = {
      clips: [
        {
          id: 'clip-wake',
          name: 'Wake',
          endFrame: 24,
          loop: false,
          tracks: [],
          propertyTracks: [
            { targetKind: 'material', targetId: 'mat-eye', property: 'emissiveStrength', keys: [{ frame: 0, value: 2 }] },
            { targetKind: 'node', targetId: 'part-door', property: 'visible', keys: [{ frame: 12, value: false }] },
          ],
        },
      ],
    } as unknown as Parameters<typeof glbAssetExtrasForDocument>[0]
    const extras = glbAssetExtrasForDocument(withLanes)!
    expect(extras.animationPropertyLimitations).toEqual([
      'Clip "clip-wake" property lane(s) (material.emissiveStrength on "mat-eye"; node.visible on "part-door") are not represented in glTF animation export; exported animations contain pose tracks only — native/rendered delivery consumes these lanes, GLB consumers must recreate them.',
    ])
    expect(extras).not.toHaveProperty('lightingLimitations')
    const without = glbAssetExtrasForDocument({ clips: [] } as unknown as Parameters<typeof glbAssetExtrasForDocument>[0])
    expect(without).toBeUndefined()
  })
})

describe('ordered fog export limitation (R06 wiring)', () => {
  it('reports fog after cinematic tone and stays silent when absent or disabled', () => {
    const lines = summarizeNativeOnlyLightingEffects(
      docWith({
        cinematicTone: { exposure: 2 },
        orderedFog: { density: 0.06, farDistance: 40 },
        glow: true,
      }),
    )
    expect(lines).toHaveLength(3)
    expect(lines[0].toLowerCase()).toContain('cinematic tone')
    expect(lines[1].toLowerCase()).toContain('fog')
    expect(lines[1]).toContain('not exported')
    expect(lines[2]).toContain('Glow')

    expect(
      summarizeNativeOnlyLightingEffects(docWith({ orderedFog: { enabled: false, density: 1 } })),
    ).toEqual([])
    expect(glbAssetExtrasForDocument(docWith({ orderedFog: { density: 0.1 } }))).toEqual({
      lightingLimitations: [
        'Ordered distance and height fog (analytic density with ordered dithered coverage, tinted scattering, screen/world anchoring and background policy) is native-only and is not exported; recreate the fog factor and ordered coverage in the runtime renderer.',
      ],
    })
  })
})

describe('local fog volumes export limitation (R07 wiring)', () => {
  const bank = {
    volumes: [
      {
        id: 'bank-1',
        kind: 'sphere' as const,
        center: { x: 0, y: 0, z: 0 },
        radius: 3,
        density: 0.15,
      },
    ],
  }

  it('reports local fog after ordered fog and stays silent when absent or disabled', () => {
    const lines = summarizeNativeOnlyLightingEffects(
      docWith({
        orderedFog: { density: 0.06 },
        localFogVolumes: bank,
        glow: true,
      }),
    )
    expect(lines).toHaveLength(3)
    expect(lines[0].toLowerCase()).toContain('fog')
    expect(lines[1].toLowerCase()).toContain('local fog')
    expect(lines[1]).toContain('not exported')
    expect(lines[1]).toContain('native-only')
    expect(lines[2]).toContain('Glow')

    expect(
      summarizeNativeOnlyLightingEffects(
        docWith({ localFogVolumes: { ...bank, enabled: false } }),
      ),
    ).toEqual([])
    expect(summarizeNativeOnlyLightingEffects(docWith({}))).toEqual([])
    expect(glbAssetExtrasForDocument(docWith({ localFogVolumes: bank }))).toEqual({
      lightingLimitations: [
        'Local fog banks and spotlight shafts (depth-clipped density volumes with ordered coverage and lamp-cone scattering) are native-only and are not exported; recreate the local volumes and shaft scattering in the runtime renderer.',
      ],
    })
  })
})

describe('seeded particles export limitation (R10 wiring)', () => {
  const seeded = {
    emitters: [
      { id: 'dust-1', preset: 'dust' as const },
      { id: 'jet-1', preset: 'exhaust' as const },
    ],
  }

  it('reports particles after local fog, before glow; silent when absent/disabled', () => {
    const lines = summarizeNativeOnlyLightingEffects(
      docWith({
        orderedFog: { density: 0.06 },
        localFogVolumes: {
          volumes: [{ id: 'bank-1', kind: 'sphere', center: { x: 0, y: 0, z: 0 }, radius: 3, density: 0.15 }],
        },
        seededParticles: seeded,
        glow: true,
      }),
    )
    expect(lines).toHaveLength(4)
    expect(lines[1].toLowerCase()).toContain('local fog')
    expect(lines[2]).toContain('Seeded particle emitters (2: dust-1, jet-1)')
    expect(lines[2]).toContain('native-only and are not exported')
    expect(lines[3]).toContain('Glow')
    expect(summarizeNativeOnlyLightingEffects(docWith({ seededParticles: { ...seeded, enabled: false } }))).toEqual([])
    expect(summarizeNativeOnlyLightingEffects(docWith({}))).toEqual([])
    expect(glbAssetExtrasForDocument(docWith({ seededParticles: seeded }))).toEqual({
      lightingLimitations: [
        'Seeded particle emitters (2: dust-1, jet-1) are native-only and are not exported; recreate the deterministic dust/exhaust/haze particle pools in the runtime renderer.',
      ],
    })
  })
})

describe('contact AO export limitation (R09 wiring)', () => {
  it('reports contact AO after seeded particles, before ambient; silent when absent/disabled', () => {
    const lines = summarizeNativeOnlyLightingEffects(
      docWith({
        seededParticles: { emitters: [{ id: 'dust-1', preset: 'dust' }] },
        contactAO: { radiusMeters: 0.5 },
        ambient: { color: [255, 180, 90], intensity: 0.4 },
      }),
    )
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('Seeded particle emitters (1: dust-1)')
    expect(lines[1]).toBe(
      'Contact shadows / ambient occlusion / baked vertex occlusion are native-only and are not exported; recreate the horizon AO and contact response in the runtime renderer.',
    )
    expect(lines[2].toLowerCase()).toContain('ambient')
    expect(summarizeNativeOnlyLightingEffects(docWith({ contactAO: { enabled: false } }))).toEqual([])
    expect(summarizeNativeOnlyLightingEffects(docWith({}))).toEqual([])
    expect(glbAssetExtrasForDocument(docWith({ contactAO: {} }))).toEqual({
      lightingLimitations: [
        'Contact shadows / ambient occlusion / baked vertex occlusion are native-only and are not exported; recreate the horizon AO and contact response in the runtime renderer.',
      ],
    })
  })
})

describe('art profile export limitation (R11 wiring)', () => {
  it('appends the matched-profile line last; partial matches stay silent', () => {
    const applied = planArtProfile(
      createProject({ id: 'profile-export', name: 'Profile export' }),
      'deep-space',
    )
    expect(applied.ok).toBe(true)
    const lines = summarizeNativeOnlyLightingEffects(applied.nextDocument!)
    expect(lines.length).toBeGreaterThan(1)
    const profileLine = lines[lines.length - 1]
    expect(profileLine).toContain('Art profile "deep-space" (library v1')
    expect(profileLine).toContain('cinematic tone')
    expect(profileLine).toContain('not exported')
    // Everything before it is the pre-existing per-effect reporting.
    expect(lines.slice(0, -1)).toContainEqual(expect.stringContaining('Cinematic tone'))
    const extras = glbAssetExtrasForDocument(applied.nextDocument!)
    expect(extras?.lightingLimitations).toEqual([...lines])

    // A hand-picked subset that merely resembles a profile matches nothing.
    const partial = summarizeNativeOnlyLightingEffects(
      docWith({ cinematicTone: { bands: 6, exposure: 1.15 } }),
    )
    expect(partial.some((line) => line.startsWith('Art profile'))).toBe(false)
    expect(summarizeNativeOnlyLightingEffects(docWith({}))).toEqual([])
  })
})
