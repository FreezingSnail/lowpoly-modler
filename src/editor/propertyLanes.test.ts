import { describe, expect, it } from 'vitest'
import type {
  AnimationClip,
  PropertyLane,
  PropertyLaneValue,
  PropertyTargetKind,
} from './animationTypes'
import {
  cloneAnimationClips,
  validateAnimationClips,
} from './animationClipValidation'
import {
  clipPropertyOverlay,
  resolvePropertyTracks as resolveViaPose,
  sampleClipProperties as sampleViaPose,
} from './animationPose'
import {
  createGroup,
  createPart,
  createProject,
  type MaterialRecord,
  type ProjectDocument,
} from './document'
import { MERGED_LOCAL_FOG_PROPERTY_REGISTRY } from '../viewport/localFogVolumes'
import {
  PROPERTY_LANE_REGISTRY,
  createPropertyRegistry,
  duplicatePropertyTracksForTarget,
  isPropertyValueValid,
  linearChannelToSrgb,
  materialConsumerPartIds,
  overlayPropertyValue,
  propertyDescriptorFor,
  remapPropertyTrackTarget,
  removePropertyTracksForTarget,
  resolvePropertyTracks,
  restPropertyValue,
  sampleClipProperties,
  samplePropertyLaneValue,
  samplePropertyTracks,
  srgbChannelToLinear,
  type PropertyDescriptor,
  type ResolvedPropertyTrack,
} from './propertyLanes'

const NODE_IDS = new Set(['group-root', 'part-door', 'part-relay', 'part-eye'])
const MATERIALS = [{ id: 'mat-eye' }, { id: 'mat-amber' }]

function fixturePart(id: string, name: string, materialId: string) {
  const part = createPart({ id, name, parentGroupId: 'group-root' })
  part.mesh.faces.push({
    id: `${id}-face-0`,
    vertexIds: [],
    baseColor: [255, 255, 255, 255],
    materialId,
    textureId: null,
    slot: null,
    uvs: null,
  })
  return part
}

const eyeMaterial: MaterialRecord = {
  id: 'mat-eye',
  name: 'Eye',
  color: [12, 10, 8, 255],
  emissive: [1, 0.6, 0.1],
  emissiveStrength: 0,
}
const amberMaterial: MaterialRecord = {
  id: 'mat-amber',
  name: 'Amber relay',
  color: [200, 120, 20, 128],
}

function makeDocument(): ProjectDocument {
  const document = createProject({
    groups: [createGroup({ id: 'group-root', name: 'Root' })],
    parts: [
      fixturePart('part-door', 'Door', 'mat-amber'),
      fixturePart('part-relay', 'Relay', 'mat-amber'),
      fixturePart('part-eye', 'Eye', 'mat-eye'),
    ],
  })
  document.materials = [eyeMaterial, amberMaterial]
  return document
}

function lane(
  targetKind: PropertyTargetKind,
  targetId: string,
  property: string,
  keys: PropertyLane['keys'],
): PropertyLane {
  return { targetKind, targetId, property, keys }
}

function clipWith(propertyTracks: PropertyLane[], overrides: Partial<AnimationClip> = {}): AnimationClip {
  return {
    id: 'clip-props',
    name: 'Awakening',
    endFrame: 24,
    loop: false,
    tracks: [],
    propertyTracks,
    ...overrides,
  }
}

function valueAt(
  document: ProjectDocument,
  clip: AnimationClip,
  frame: number,
  targetKind: PropertyTargetKind,
  targetId: string,
  property: string,
): PropertyLaneValue | undefined {
  return overlayPropertyValue(
    sampleClipProperties(document, clip, frame),
    targetKind,
    targetId,
    property,
  )
}

function validationIssues(value: unknown, withMaterials = true) {
  return validateAnimationClips(
    value,
    NODE_IDS,
    'clips',
    [],
    [],
    withMaterials ? MATERIALS : undefined,
  )
}

/** Deterministic PRNG for random-seek fixtures (never Math.random). */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

describe('property registry allowlist', () => {
  it('registers node visibility and shared material emission/opacity/tint first', () => {
    const visible = propertyDescriptorFor('node', 'visible')
    expect(visible).toMatchObject({
      valueKind: 'boolean',
      interpolation: 'stepped',
      overlayDestination: 'nodeVisibility',
    })

    const strength = propertyDescriptorFor('material', 'emissiveStrength')
    expect(strength).toMatchObject({
      valueKind: 'scalar',
      interpolation: 'linear',
      min: 0,
      max: 32,
      sharedScope: true,
    })

    const emissive = propertyDescriptorFor('material', 'emissive')
    expect(emissive).toMatchObject({
      valueKind: 'rgb',
      rgbEncoding: 'linear',
      min: 0,
      max: 1,
      sharedScope: true,
    })

    const opacity = propertyDescriptorFor('material', 'opacity')
    expect(opacity).toMatchObject({ valueKind: 'scalar', min: 0, max: 1 })

    const tint = propertyDescriptorFor('material', 'tint')
    expect(tint).toMatchObject({ valueKind: 'rgb', rgbEncoding: 'linear' })

    expect(PROPERTY_LANE_REGISTRY.size).toBe(5)
  })

  it('rejects arbitrary paths, unregistered properties and camera FOV lanes', () => {
    expect(propertyDescriptorFor('material', 'albedo')).toBeUndefined()
    expect(propertyDescriptorFor('node', 'position.x')).toBeUndefined()
    expect(propertyDescriptorFor('material', '__proto__')).toBeUndefined()
    // Camera FOV stays on camera lanes: no camera target kind is registered.
    expect(propertyDescriptorFor('camera' as PropertyTargetKind, 'fovDegrees')).toBeUndefined()
    expect(propertyDescriptorFor('camera' as PropertyTargetKind, 'visible')).toBeUndefined()
  })

  it('validates values against codec and domain', () => {
    const opacity = propertyDescriptorFor('material', 'opacity')!
    expect(isPropertyValueValid(opacity, 0.5)).toBe(true)
    expect(isPropertyValueValid(opacity, 1.5)).toBe(false)
    expect(isPropertyValueValid(opacity, Number.NaN)).toBe(false)
    expect(isPropertyValueValid(opacity, Number.POSITIVE_INFINITY)).toBe(false)
    expect(isPropertyValueValid(opacity, '0.5')).toBe(false)

    const tint = propertyDescriptorFor('material', 'tint')!
    expect(isPropertyValueValid(tint, [1, 0.5, 0])).toBe(true)
    expect(isPropertyValueValid(tint, [1, 0.5])).toBe(false)
    expect(isPropertyValueValid(tint, [1, 0.5, 2])).toBe(false)
    expect(isPropertyValueValid(tint, [1, Number.NaN, 0])).toBe(false)

    const visible = propertyDescriptorFor('node', 'visible')!
    expect(isPropertyValueValid(visible, false)).toBe(true)
    expect(isPropertyValueValid(visible, 'false')).toBe(false)
  })

  it('accepts extension descriptors via a custom registry and rejects duplicates', () => {
    const lightIntensity: PropertyDescriptor = {
      targetKind: 'light',
      property: 'intensity',
      valueKind: 'scalar',
      interpolation: 'linear',
      unit: 'multiplier',
      min: 0,
      max: 10,
      restSource: 'light-intensity',
      overlayDestination: 'lightIntensity',
    }
    const registry = createPropertyRegistry([lightIntensity])
    expect(propertyDescriptorFor('light', 'intensity', registry)).toBe(lightIntensity)
    // The built-in registry stays untouched.
    expect(propertyDescriptorFor('light', 'intensity')).toBeUndefined()

    expect(() => createPropertyRegistry([lightIntensity])).not.toThrow()
    expect(() =>
      createPropertyRegistry([
        lightIntensity,
        { ...lightIntensity, unit: 'other' },
      ]),
    ).toThrow(/duplicate property descriptor/i)
    expect(() =>
      createPropertyRegistry([
        {
          targetKind: 'vfx',
          property: 'broken',
          valueKind: 'scalar',
          interpolation: 'stepped',
          restSource: 'vfx-broken',
          overlayDestination: 'vfxBroken',
        },
      ]),
    ).toThrow(/stepped but its value kind/i)
  })

  it('exposes sRGB transfer helpers used by sRGB-encoded RGB lanes', () => {
    expect(srgbChannelToLinear(0)).toBe(0)
    expect(srgbChannelToLinear(1)).toBeCloseTo(1, 12)
    expect(linearChannelToSrgb(0)).toBe(0)
    expect(linearChannelToSrgb(1)).toBeCloseTo(1, 12)
    expect(linearChannelToSrgb(srgbChannelToLinear(0.35))).toBeCloseTo(0.35, 12)
  })
})

describe('rest values (missing lanes inherit authored values)', () => {
  it('resolves node and material rests without a lane', () => {
    const document = makeDocument()
    expect(restPropertyValue(document, 'node', 'part-door', 'visible')).toBe(true)
    expect(restPropertyValue(document, 'node', 'part-missing', 'visible')).toBeNull()
    expect(restPropertyValue(document, 'material', 'mat-eye', 'emissiveStrength')).toBe(0)
    expect(restPropertyValue(document, 'material', 'mat-amber', 'emissiveStrength')).toBe(1)
    expect(restPropertyValue(document, 'material', 'mat-eye', 'emissive')).toEqual([1, 0.6, 0.1])
    expect(restPropertyValue(document, 'material', 'mat-amber', 'emissive')).toEqual([0, 0, 0])
    expect(restPropertyValue(document, 'material', 'mat-amber', 'opacity')).toBeCloseTo(128 / 255, 12)
    expect(restPropertyValue(document, 'material', 'mat-amber', 'tint')).toEqual([1, 1, 1])
    expect(restPropertyValue(document, 'material', 'mat-missing', 'opacity')).toBeNull()
    expect(restPropertyValue(document, 'material', 'mat-missing', 'emissiveStrength')).toBeNull()
    expect(restPropertyValue(document, 'material', 'mat-missing', 'emissive')).toBeNull()
    expect(restPropertyValue(document, 'material', 'mat-missing', 'tint')).toBeNull()
    expect(restPropertyValue(document, 'material', 'mat-eye', 'albedo')).toBeNull()
    // A clip with no property lane produces no override at all.
    expect(sampleClipProperties(document, clipWith([]), 12).values).toEqual([])
  })

  it('treats lane values as absolute even when the rest value is zero', () => {
    const document = makeDocument()
    const clip = clipWith([
      lane('material', 'mat-eye', 'emissiveStrength', [{ frame: 12, value: 3 }]),
    ])
    // Rest strength is 0 (dormant eye); the key sets 3 absolutely.
    expect(valueAt(document, clip, 12, 'material', 'mat-eye', 'emissiveStrength')).toBe(3)
    expect(valueAt(document, clip, 0, 'material', 'mat-eye', 'emissiveStrength')).toBe(3)
  })
})

describe('stepped and continuous sampling', () => {
  it('steps visibility at exact key boundaries with sparse endpoint clamps', () => {
    const document = makeDocument()
    const clip = clipWith([
      lane('node', 'part-door', 'visible', [
        { frame: 6, value: false },
        { frame: 18, value: true },
      ]),
    ])
    // Before the first key the endpoint clamps (false), it does not use rest.
    expect(valueAt(document, clip, 0, 'node', 'part-door', 'visible')).toBe(false)
    expect(valueAt(document, clip, 5.5, 'node', 'part-door', 'visible')).toBe(false)
    expect(valueAt(document, clip, 6, 'node', 'part-door', 'visible')).toBe(false)
    expect(valueAt(document, clip, 17.999, 'node', 'part-door', 'visible')).toBe(false)
    // The new value applies exactly at its frame.
    expect(valueAt(document, clip, 18, 'node', 'part-door', 'visible')).toBe(true)
    expect(valueAt(document, clip, 24, 'node', 'part-door', 'visible')).toBe(true)
  })

  it('steps enum keys exactly at boundaries on an extension registry', () => {
    const document = makeDocument()
    const registry = createPropertyRegistry([
      {
        targetKind: 'vfx',
        property: 'mode',
        valueKind: 'enum',
        interpolation: 'stepped',
        enumValues: ['off', 'pulse', 'on'],
        restSource: 'vfx-mode',
        overlayDestination: 'vfxMode',
      },
    ])
    const clip = clipWith([
      lane('vfx', 'vfx-relay', 'mode', [
        { frame: 0, value: 'off' },
        { frame: 12, value: 'pulse' },
        { frame: 20, value: 'on' },
      ]),
    ])
    const options = { registry, targetExists: () => true }
    const at = (frame: number) =>
      overlayPropertyValue(
        sampleClipProperties(document, clip, frame, options),
        'vfx',
        'vfx-relay',
        'mode',
      )
    expect(at(0)).toBe('off')
    expect(at(11.999)).toBe('off')
    expect(at(12)).toBe('pulse')
    expect(at(19.5)).toBe('pulse')
    expect(at(20)).toBe('on')
    expect(at(24)).toBe('on')
    expect(() =>
      resolvePropertyTracks(document, clipWith([
        lane('vfx', 'vfx-relay', 'mode', [{ frame: 0, value: 'blink' }]),
      ]), options),
    ).toThrow(/expected one of off, pulse, on/)
    // Without an existence predicate an extension target cannot resolve.
    expect(() => resolvePropertyTracks(document, clip, { registry })).toThrow(
      /unknown vfx target "vfx-relay"/,
    )
  })

  it('registers a singleton project property on the extension path', () => {
    const document = makeDocument()
    const registry = createPropertyRegistry([
      {
        targetKind: 'project',
        property: 'brightness',
        valueKind: 'scalar',
        interpolation: 'linear',
        min: 0,
        max: 2,
        singleton: true,
        restSource: 'project-brightness',
        overlayDestination: 'projectBrightness',
      },
    ])
    const clip = clipWith([
      lane('project', 'project', 'brightness', [
        { frame: 0, value: 0.5 },
        { frame: 24, value: 1.5 },
      ]),
    ])
    expect(
      overlayPropertyValue(
        sampleClipProperties(document, clip, 12, { registry }),
        'project',
        'project',
        'brightness',
      ),
    ).toBeCloseTo(1, 12)
    expect(() =>
      resolvePropertyTracks(
        document,
        clipWith([
          lane('project', 'not-the-singleton', 'brightness', [
            { frame: 0, value: 1 },
          ]),
        ]),
        { registry },
      ),
    ).toThrow(/unknown project target/)
  })

  it('interpolates scalars linearly, supports easing and clamps sparse endpoints', () => {
    const document = makeDocument()
    const clip = clipWith([
      lane('material', 'mat-amber', 'opacity', [
        { frame: 6, value: 0.2 },
        { frame: 18, value: 0.8 },
      ]),
    ])
    expect(valueAt(document, clip, 0, 'material', 'mat-amber', 'opacity')).toBeCloseTo(0.2, 12)
    expect(valueAt(document, clip, 12, 'material', 'mat-amber', 'opacity')).toBeCloseTo(0.5, 12)
    expect(valueAt(document, clip, 24, 'material', 'mat-amber', 'opacity')).toBeCloseTo(0.8, 12)

    const eased = clipWith([
      lane('material', 'mat-eye', 'emissiveStrength', [
        { frame: 0, value: 0, easing: 'eased' },
        { frame: 8, value: 8 },
      ]),
    ])
    expect(valueAt(document, eased, 2, 'material', 'mat-eye', 'emissiveStrength')).toBeCloseTo(8 * 0.15625, 12)
    expect(valueAt(document, eased, 4, 'material', 'mat-eye', 'emissiveStrength')).toBeCloseTo(4, 12)
  })

  it('clamps sampled scalars to the descriptor domain', () => {
    const descriptor = propertyDescriptorFor('material', 'opacity')!
    const handBuilt: ResolvedPropertyTrack = {
      targetKind: 'material',
      targetId: 'mat-amber',
      property: 'opacity',
      descriptor,
      keys: [
        { frame: 0, value: -5 },
        { frame: 24, value: 20 },
      ],
    }
    const overlay = samplePropertyTracks([handBuilt], 12)
    expect(overlay.values[0].value).toBe(1)
    expect(samplePropertyTracks([handBuilt], 0).values[0].value).toBe(0)
  })

  it('interpolates linear-encoded RGB in linear light', () => {
    const document = makeDocument()
    const clip = clipWith([
      lane('material', 'mat-amber', 'tint', [
        { frame: 0, value: [0, 0, 0] },
        { frame: 24, value: [1, 0.5, 0] },
      ]),
      lane('material', 'mat-eye', 'emissive', [
        { frame: 0, value: [0, 0, 0] },
        { frame: 24, value: [1, 0.6, 0.1] },
      ]),
    ])
    expect(valueAt(document, clip, 12, 'material', 'mat-amber', 'tint')).toEqual([0.5, 0.25, 0])
    expect(valueAt(document, clip, 12, 'material', 'mat-eye', 'emissive')).toEqual([0.5, 0.3, 0.05])
    // Sparse endpoint clamp keeps the exact authored triple.
    expect(valueAt(document, clip, 99, 'material', 'mat-amber', 'tint')).toEqual([1, 0.5, 0])
  })

  it('interpolates sRGB-encoded RGB through linear light and back', () => {
    const document = makeDocument()
    const registry = createPropertyRegistry([
      {
        targetKind: 'vfx',
        property: 'glowTint',
        valueKind: 'rgb',
        interpolation: 'linear',
        min: 0,
        max: 1,
        rgbEncoding: 'srgb',
        restSource: 'vfx-glow-tint',
        overlayDestination: 'vfxGlowTint',
      },
    ])
    const clip = clipWith([
      lane('vfx', 'vfx-glow', 'glowTint', [
        { frame: 0, value: [0, 0, 0] },
        { frame: 24, value: [1, 1, 1] },
      ]),
    ])
    const options = { registry, targetExists: () => true }
    const mid = overlayPropertyValue(
      sampleClipProperties(document, clip, 12, options),
      'vfx',
      'vfx-glow',
      'glowTint',
    ) as readonly [number, number, number]
    // Linear midpoint 0.5 re-encoded to sRGB, not the naive sRGB midpoint 0.5.
    const expected = linearChannelToSrgb(0.5)
    expect(expected).toBeCloseTo(0.7353569830524495, 12)
    for (const channel of mid) {
      expect(channel).toBeCloseTo(expected, 12)
    }
  })

  it('samples a lone key as a constant and sorts overlay entries deterministically', () => {
    const document = makeDocument()
    const clip = clipWith([
      lane('node', 'part-relay', 'visible', [{ frame: 10, value: false }]),
      lane('material', 'mat-eye', 'emissiveStrength', [{ frame: 3, value: 2 }]),
    ])
    const overlay = sampleClipProperties(document, clip, 22)
    expect(overlay.values.map((e) => [e.targetKind, e.targetId, e.property])).toEqual([
      ['material', 'mat-eye', 'emissiveStrength'],
      ['node', 'part-relay', 'visible'],
    ])
    expect(overlay.values[1].value).toBe(false)
  })
})

describe('shared material scope', () => {
  it('reports every consumer part of a shared material', () => {
    const document = makeDocument()
    expect(materialConsumerPartIds(document, 'mat-amber')).toEqual(['part-door', 'part-relay'])
    expect(materialConsumerPartIds(document, 'mat-eye')).toEqual(['part-eye'])
    expect(materialConsumerPartIds(document, 'mat-missing')).toEqual([])

    // One lane on the shared material samples as a single override that
    // every consumer inherits; the descriptor marks the scope shared.
    const clip = clipWith([
      lane('material', 'mat-amber', 'emissiveStrength', [
        { frame: 0, value: 0 },
        { frame: 24, value: 2 },
      ]),
    ])
    const overlay = sampleClipProperties(document, clip, 24)
    expect(overlay.values).toHaveLength(1)
    expect(overlay.values[0].overlayDestination).toBe('materialEmissiveStrength')
    expect(
      propertyDescriptorFor('material', 'emissiveStrength')?.sharedScope,
    ).toBe(true)
  })
})

describe('target lifecycle: duplicate, delete, remap', () => {
  const tracks: PropertyLane[] = [
    lane('node', 'part-door', 'visible', [{ frame: 0, value: false }]),
    lane('material', 'mat-amber', 'opacity', [{ frame: 0, value: 0.5 }]),
  ]

  it('duplicates lanes onto a copied target without touching the source', () => {
    const before = structuredClone(tracks)
    const duplicated = duplicatePropertyTracksForTarget(tracks, 'node', 'part-door', 'part-copy')
    expect(duplicated).toHaveLength(3)
    expect(duplicated[2]).toEqual({
      targetKind: 'node',
      targetId: 'part-copy',
      property: 'visible',
      keys: [{ frame: 0, value: false }],
    })
    expect(tracks).toEqual(before)
    // The copy must share no keys array or key object with the source lane.
    expect(duplicated[2].keys).not.toBe(duplicated[0].keys)
    expect(duplicated[2].keys[0]).not.toBe(duplicated[0].keys[0])
    // Mutating the copy must leak neither into the source lane in the
    // result nor into the input tracks.
    duplicated[2].keys[0].value = true
    duplicated[2].keys[0].frame = 99
    expect(duplicated[0].keys[0]).toEqual({ frame: 0, value: false })
    expect(tracks).toEqual(before)
    expect(() =>
      duplicatePropertyTracksForTarget(duplicated, 'node', 'part-door', 'part-copy'),
    ).toThrow(/already has the same property lane/)
  })

  it('deletes lanes of a removed target only', () => {
    const remaining = removePropertyTracksForTarget(tracks, 'material', 'mat-amber')
    expect(remaining.map((t) => t.property)).toEqual(['visible'])
    expect(tracks).toHaveLength(2)
    const document = makeDocument()
    const clip = clipWith(remaining)
    expect(sampleClipProperties(document, clip, 0).values).toHaveLength(1)
  })

  it('remaps lanes on rename and refuses collisions instead of merging', () => {
    const remapped = remapPropertyTrackTarget(tracks, 'node', 'part-door', 'part-panel')
    expect(remapped[0].targetId).toBe('part-panel')
    expect(remapped[1].targetId).toBe('mat-amber')
    expect(tracks[0].targetId).toBe('part-door')

    const occupied: PropertyLane[] = [
      ...tracks,
      lane('node', 'part-panel', 'visible', [{ frame: 2, value: true }]),
    ]
    expect(() =>
      remapPropertyTrackTarget(occupied, 'node', 'part-door', 'part-panel'),
    ).toThrow(/already has the same property lane/)
    expect(() =>
      remapPropertyTrackTarget(tracks, 'node', 'part-door', ''),
    ).toThrow(/empty target id/)
    // Same-kind filter: remapping a material does not touch node lanes.
    const materialRemapped = remapPropertyTrackTarget(tracks, 'material', 'mat-amber', 'mat-new')
    expect(materialRemapped.map((t) => t.targetId)).toEqual(['part-door', 'mat-new'])
  })
})

describe('resolver rejection', () => {
  it('throws for unknown targets, unregistered properties and malformed keys', () => {
    const document = makeDocument()
    expect(() =>
      resolvePropertyTracks(document, clipWith([
        lane('node', 'part-missing', 'visible', [{ frame: 0, value: true }]),
      ])),
    ).toThrow(/unknown node target "part-missing"/)
    expect(() =>
      resolvePropertyTracks(document, clipWith([
        lane('material', 'mat-missing', 'opacity', [{ frame: 0, value: 1 }]),
      ])),
    ).toThrow(/unknown material target "mat-missing"/)
    expect(() =>
      resolvePropertyTracks(document, clipWith([
        lane('material', 'mat-eye', 'albedo', [{ frame: 0, value: 1 }]),
      ])),
    ).toThrow(/unregistered property "albedo"/)
    expect(() =>
      resolvePropertyTracks(document, clipWith([
        lane('material', 'mat-eye', 'opacity', [
          { frame: 0, value: 1 },
          { frame: 0, value: 0 },
        ]),
      ])),
    ).toThrow(/repeats frame 0/)
    expect(() =>
      resolvePropertyTracks(document, clipWith([
        lane('material', 'mat-eye', 'opacity', [{ frame: 30, value: 1 }]),
      ])),
    ).toThrow(/outside 0-24/)
    expect(() =>
      resolvePropertyTracks(document, clipWith([
        lane('material', 'mat-eye', 'opacity', [{ frame: 0, value: 2 }]),
      ])),
    ).toThrow(/expected a value <= 1/)
    expect(() =>
      resolvePropertyTracks(document, clipWith([
        lane('node', 'part-door', 'visible', [
          { frame: 0, value: true, easing: 'eased' },
        ]),
      ])),
    ).toThrow(/incompatible with stepped/)
    expect(() =>
      resolvePropertyTracks(document, clipWith([
        lane('node', 'part-door', 'visible', [{ frame: 0, value: true }]),
        lane('node', 'part-door', 'visible', [{ frame: 4, value: false }]),
      ])),
    ).toThrow(/duplicate property track/i)
  })

  it('sorts unsorted keys in resolved copies without mutating the clip', () => {
    const document = makeDocument()
    const clip = clipWith([
      lane('material', 'mat-eye', 'emissiveStrength', [
        { frame: 24, value: 2 },
        { frame: 0, value: 0 },
      ]),
    ])
    const before = structuredClone(clip)
    const resolved = resolvePropertyTracks(document, clip)
    expect(resolved[0].keys.map((key) => key.frame)).toEqual([0, 24])
    expect(clip).toEqual(before)
  })
})

describe('archive validation of property lanes', () => {
  it('accepts sparse valid lanes and rejects unknown/duplicate targets', () => {
    const valid = clipWith([
      lane('node', 'part-door', 'visible', [{ frame: 6, value: false }]),
      lane('material', 'mat-eye', 'emissiveStrength', [
        { frame: 0, value: 0 },
        { frame: 24, value: 4 },
      ]),
    ], { tracks: [] })
    expect(validationIssues([valid])).toEqual([])

    const unknownNode = validationIssues([clipWith([
      lane('node', 'part-missing', 'visible', [{ frame: 0, value: true }]),
    ])])
    expect(unknownNode).toContainEqual({
      path: 'clips[0].propertyTracks[0].targetId',
      message: 'references unknown node "part-missing"',
    })

    const unknownMaterial = validationIssues([clipWith([
      lane('material', 'mat-missing', 'opacity', [{ frame: 0, value: 1 }]),
    ])])
    expect(unknownMaterial).toContainEqual({
      path: 'clips[0].propertyTracks[0].targetId',
      message: 'references unknown material "mat-missing"',
    })

    // Older call sites that cannot attest material ids skip only the
    // existence check; the resolver still rejects the unknown material.
    const skipped = validationIssues([clipWith([
      lane('material', 'mat-missing', 'opacity', [{ frame: 0, value: 1 }]),
    ])], false)
    expect(skipped).toEqual([])

    const duplicate = validationIssues([clipWith([
      lane('node', 'part-door', 'visible', [{ frame: 0, value: true }]),
      lane('node', 'part-door', 'visible', [{ frame: 4, value: false }]),
    ])])
    expect(duplicate.map((issue) => issue.message)).toEqual(
      expect.arrayContaining([
        'duplicate property track for node target "part-door" property "visible"',
      ]),
    )
  })

  it('rejects unregistered properties, camera FOV lanes and malformed keys', () => {
    const cases: Array<{ tracks: unknown; path: string }> = [
      {
        tracks: [lane('material', 'mat-eye', 'albedo', [{ frame: 0, value: 1 }])],
        path: 'clips[0].propertyTracks[0].property',
      },
      {
        tracks: [{ targetKind: 'camera', targetId: 'cam-1', property: 'fovDegrees', keys: [{ frame: 0, value: 50 }] }],
        path: 'clips[0].propertyTracks[0].property',
      },
      {
        tracks: [lane('material', 'mat-eye', 'opacity', [{ frame: 0, value: 1.5 }])],
        path: 'clips[0].propertyTracks[0].keys[0].value',
      },
      {
        tracks: [lane('material', 'mat-eye', 'opacity', [{ frame: 0, value: Number.POSITIVE_INFINITY }])],
        path: 'clips[0].propertyTracks[0].keys[0].value',
      },
      {
        tracks: [lane('material', 'mat-eye', 'tint', [{ frame: 0, value: [1, 2] as unknown as PropertyLaneValue }])],
        path: 'clips[0].propertyTracks[0].keys[0].value',
      },
      {
        tracks: [lane('node', 'part-door', 'visible', [{ frame: 0, value: 'yes' as unknown as PropertyLaneValue }])],
        path: 'clips[0].propertyTracks[0].keys[0].value',
      },
      {
        tracks: [lane('node', 'part-door', 'visible', [{ frame: 0, value: true, easing: 'eased' }])],
        path: 'clips[0].propertyTracks[0].keys[0].easing',
      },
      {
        tracks: [lane('node', 'part-door', 'visible', [])],
        path: 'clips[0].propertyTracks[0].keys',
      },
      {
        tracks: [lane('node', 'part-door', 'visible', [
          { frame: 12, value: true },
          { frame: 12, value: false },
        ])],
        path: 'clips[0].propertyTracks[0].keys[1].frame',
      },
      {
        tracks: [lane('node', 'part-door', 'visible', [{ frame: 99, value: true }])],
        path: 'clips[0].propertyTracks[0].keys[0].frame',
      },
    ]
    for (const testCase of cases) {
      const issues = validationIssues([clipWith(testCase.tracks as PropertyLane[])])
      expect(issues.map((issue) => issue.path)).toContain(testCase.path)
    }
  })

  it('accepts supported fps values and rejects unsupported rates', () => {
    for (const fps of [24, 30, 48, 60] as const) {
      expect(validationIssues([clipWith([], { fps })])).toEqual([])
    }
    expect(validationIssues([clipWith([])])).toEqual([])
    const rejected = validationIssues([
      clipWith([], { fps: 25 as never }),
    ])
    expect(rejected).toContainEqual({
      path: 'clips[0].fps',
      message: 'expected a supported clip rate (24, 30, 48, 60)',
    })
  })
})

describe('legacy bytes and cloning', () => {
  it('clones legacy clips byte-identically (no propertyTracks or fps keys)', () => {
    const legacy: AnimationClip = {
      id: 'clip-legacy',
      name: 'Legacy',
      endFrame: 24,
      loop: false,
      tracks: [
        {
          nodeId: 'part-door',
          keys: [
            {
              frame: 0,
              position: { x: 0, y: 0, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
            },
          ],
        },
      ],
    }
    const cloned = cloneAnimationClips([legacy])
    expect(JSON.stringify(cloned)).toBe(JSON.stringify([legacy]))
    expect(JSON.stringify(cloned)).not.toContain('propertyTracks')
    expect(JSON.stringify(cloned)).not.toContain('"fps"')
    // An explicitly empty lane list is omitted on write, like cameraCuts.
    const emptied = cloneAnimationClips([{ ...legacy, propertyTracks: [] }])
    expect(emptied[0]).not.toHaveProperty('propertyTracks')
  })

  it('deep-clones property lanes and preserves fps without sharing arrays', () => {
    const source = clipWith([
      lane('material', 'mat-eye', 'emissive', [
        { frame: 0, value: [1, 0.6, 0.1], easing: 'linear' },
      ]),
    ], { fps: 60 })
    const cloned = cloneAnimationClips([source])
    expect(cloned).toEqual([source])
    expect(cloned[0].fps).toBe(60)
    expect(cloned[0].propertyTracks).not.toBe(source.propertyTracks)
    expect(cloned[0].propertyTracks![0].keys).not.toBe(source.propertyTracks![0].keys)
    expect(cloned[0].propertyTracks![0].keys[0].value).not.toBe(
      source.propertyTracks![0].keys[0].value,
    )
    ;(cloned[0].propertyTracks![0].keys[0].value as unknown as number[])[0] = 0
    expect(
      (source.propertyTracks![0].keys[0].value as readonly number[])[0],
    ).toBe(1)
  })
})

describe('no base mutation, deterministic seeks and worker serialization', () => {
  const clip = clipWith([
    lane('node', 'part-door', 'visible', [
      { frame: 6, value: false },
      { frame: 18, value: true },
    ]),
    lane('material', 'mat-eye', 'emissiveStrength', [
      { frame: 0, value: 0, easing: 'eased' },
      { frame: 12, value: 3 },
      { frame: 24, value: 1 },
    ]),
    lane('material', 'mat-amber', 'tint', [
      { frame: 0, value: [0.2, 0.4, 0.6] },
      { frame: 24, value: [1, 1, 1] },
    ]),
  ])

  it('never mutates the document or clip while sampling', () => {
    const document = makeDocument()
    const documentBefore = structuredClone(document)
    const clipBefore = structuredClone(clip)
    const resolved = resolvePropertyTracks(document, clip)
    for (let frame = -2; frame <= 26; frame += 0.25) {
      const overlay = samplePropertyTracks(resolved, frame)
      // Mutating a returned RGB array must not poison later samples.
      const tint = overlay.values.find((entry) => entry.property === 'tint')
      if (tint !== undefined && Array.isArray(tint.value)) {
        ;(tint.value as unknown as number[])[0] = 999
      }
    }
    expect(document).toEqual(documentBefore)
    expect(clip).toEqual(clipBefore)
    const again = sampleClipProperties(document, clip, 12)
    const tintAgain = overlayPropertyValue(again, 'material', 'mat-amber', 'tint')
    expect((tintAgain as readonly number[])[0]).not.toBe(999)
  })

  it('is deterministic under repeated random seeks in any order', () => {
    const document = makeDocument()
    const resolved = resolvePropertyTracks(document, clip)
    const rng = mulberry32(0x5eed)
    const frames = Array.from({ length: 64 }, () => rng() * 24)
    const firstPass = frames.map((frame) => samplePropertyTracks(resolved, frame))

    // Shuffle deterministically, re-seek, and replay once more.
    const order = frames.map((_, index) => index)
    for (let index = order.length - 1; index > 0; index -= 1) {
      const swap = Math.floor(rng() * (index + 1))
      ;[order[index], order[swap]] = [order[swap], order[index]]
    }
    for (const index of order) {
      expect(samplePropertyTracks(resolved, frames[index])).toEqual(firstPass[index])
    }
    for (let index = 0; index < frames.length; index += 1) {
      expect(samplePropertyTracks(resolved, frames[index])).toEqual(firstPass[index])
    }
    // One-shot sampling through a fresh resolve agrees with the cached plan.
    for (const frame of [0, 3.5, 12, 24]) {
      expect(sampleClipProperties(document, clip, frame)).toEqual(
        samplePropertyTracks(resolved, frame),
      )
    }
  })

  it('survives structuredClone (worker postMessage) and JSON round trips', () => {
    const document = makeDocument()
    const resolved = resolvePropertyTracks(document, clip)
    const payload = { requestId: 'job-1', resolved, frame: 9.5 }
    const clonedPayload = structuredClone(payload)
    const fromClone = samplePropertyTracks(clonedPayload.resolved, clonedPayload.frame)
    expect(fromClone).toEqual(samplePropertyTracks(resolved, 9.5))

    const jsonResolved = JSON.parse(JSON.stringify(resolved)) as ResolvedPropertyTrack[]
    expect(samplePropertyTracks(jsonResolved, 9.5)).toEqual(fromClone)

    const jsonOverlay = JSON.parse(JSON.stringify(fromClone)) as typeof fromClone
    expect(jsonOverlay).toEqual(fromClone)
    // The overlay payload is plain data: no Map/Set/functions anywhere.
    expect(JSON.stringify(fromClone)).not.toContain('function')
  })

  it('is reachable through the animationPose sampling surface', () => {
    const document = makeDocument()
    expect(clipPropertyOverlay(document, clip, 12)).toEqual(
      sampleClipProperties(document, clip, 12),
    )
    expect(sampleViaPose(document, clip, 12)).toEqual(
      sampleClipProperties(document, clip, 12),
    )
    expect(resolveViaPose(document, clip)).toEqual(resolvePropertyTracks(document, clip))
  })

  it('forwards registry/targetExists options through clipPropertyOverlay (3.21)', () => {
    const document = makeDocument()
    const fogClip: AnimationClip = {
      ...clip,
      propertyTracks: [
        {
          targetKind: 'vfx',
          targetId: 'bank-1',
          property: 'localFogDensity',
          keys: [
            { frame: 0, value: 0.1 },
            { frame: 24, value: 0.3 },
          ],
        },
      ],
    }
    // Default registry has no local-fog descriptor: sampling rejects.
    expect(() => clipPropertyOverlay(document, fogClip, 12)).toThrow()
    const overlay = clipPropertyOverlay(document, fogClip, 12, {
      registry: MERGED_LOCAL_FOG_PROPERTY_REGISTRY,
      targetExists: (targetKind) => targetKind === 'vfx',
    })
    const entry = overlay.values.find(
      (candidate) => candidate.property === 'localFogDensity',
    )
    expect(entry).toMatchObject({ targetKind: 'vfx', targetId: 'bank-1' })
    expect(entry!.value).toBeCloseTo(0.2, 12)
  })

  it('samples one lane directly with endpoint clamps', () => {
    const emissive = propertyDescriptorFor('material', 'emissive')!
    const keys = [
      { frame: 4, value: [0, 0, 0] as PropertyLaneValue },
      { frame: 20, value: [1, 1, 1] as PropertyLaneValue },
    ]
    expect(samplePropertyLaneValue(emissive, keys, 0)).toEqual([0, 0, 0])
    expect(samplePropertyLaneValue(emissive, keys, 12)).toEqual([0.5, 0.5, 0.5])
    expect(samplePropertyLaneValue(emissive, keys, 40)).toEqual([1, 1, 1])
    expect(() => samplePropertyLaneValue(emissive, keys, Number.NaN)).toThrow(
      /finite/,
    )
  })
})
