import { describe, expect, it } from 'vitest'
import type {
  AnimationClip,
  AnimationLayer,
  PoseKey,
} from './animationTypes'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from './document'
import {
  applyAnimationLayersToPoses,
  applyAnimationLayersToProperties,
  applyScalarCurvePreset,
  bakeComposedAnimationLayers,
  cloneAnimationLayers,
  composeAdditivePose,
  composeOverridePose,
  createAnimationLayerTimeRegistry,
  effectiveAnimationLayers,
  propertyLaneToScalarCurveKeys,
  remapAnimationLayerNodeIds,
  remapAnimationLayerPropertyTargets,
  removeAnimationLayersForNode,
  sampleResolvedPoseKeys,
  sampleScalarCurve,
  scalarCurveDisplayPoints,
  scalarCurveFallbackWarnings,
  scalarCurveToLegacyPropertyKeys,
  setScalarCurveKeyHandle,
  withAnimationLayerMuted,
  type ScalarCurveKeyInput,
} from './animationLayers'
import {
  bakeClipAnimationLayers,
  clipPoseOverrides,
  clipPropertyOverlay,
  resolveClipTracks,
  sampleClipPose,
  sampleClipPoseWithConstraints,
  type LocalPose,
} from './animationPose'
import {
  cloneAnimationClips,
  validateAnimationClips,
} from './animationClipValidation'
import { planTimeRemap } from './timeRemap'
import { EditorSession } from './session'
import {
  PROJECT_FORMAT_VERSION,
  parseProjectManifest,
  serializeProjectManifest,
  validateProjectManifest,
} from '../storage/projectManifest'

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

function rotationY(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

function rotationX(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: Math.sin(half), y: 0, z: 0, w: Math.cos(half) }
}

function multiply(left: Quaternion, right: Quaternion): Quaternion {
  return {
    x: left.w * right.x + left.x * right.w + left.y * right.z - left.z * right.y,
    y: left.w * right.y - left.x * right.z + left.y * right.w + left.z * right.x,
    z: left.w * right.z + left.x * right.y - left.y * right.x + left.z * right.w,
    w: left.w * right.w - left.x * right.x - left.y * right.y - left.z * right.z,
  }
}

function pose(
  position: Vec3 = { x: 0, y: 0, z: 0 },
  rotation: Quaternion = IDENTITY,
  scale?: Vec3,
): LocalPose {
  return {
    position: { ...position },
    rotation: { ...rotation },
    ...(scale === undefined ? {} : { scale: { ...scale } }),
  }
}

function key(
  frame: number,
  position: Vec3 = { x: 0, y: 0, z: 0 },
  rotation: Quaternion = IDENTITY,
  scale?: Vec3,
): PoseKey {
  return {
    frame,
    position: { ...position },
    rotation: { ...rotation },
    ...(scale === undefined ? {} : { scale: { ...scale } }),
  }
}

function makeDocument(): ProjectDocument {
  const group = createGroup({ id: 'group-root', name: 'Root' })
  const door = createPart({
    id: 'part-door',
    name: 'Door',
    parentGroupId: group.id,
    transform: { ...createIdentityTransform() },
  })
  const arm = createPart({
    id: 'part-arm',
    name: 'Arm',
    parentGroupId: group.id,
    transform: { ...createIdentityTransform(), position: { x: 1, y: 0, z: 0 } },
  })
  const document = createProject({ groups: [group], parts: [door, arm] })
  document.materials = [
    { id: 'mat-eye', name: 'Eye', color: [40, 30, 20, 255] },
  ]
  return document
}

function baseClip(layers?: AnimationLayer[]): AnimationClip {
  return {
    id: 'clip-main',
    name: 'Main',
    endFrame: 24,
    loop: false,
    tracks: [
      {
        nodeId: 'part-door',
        keys: [key(0), key(24, { x: 2, y: 0, z: 0 })],
      },
    ],
    ...(layers === undefined ? {} : { layers }),
  }
}

function expectRotationClose(actual: Quaternion, expected: Quaternion): void {
  const dot =
    actual.x * expected.x +
    actual.y * expected.y +
    actual.z * expected.z +
    actual.w * expected.w
  const sign = dot < 0 ? -1 : 1
  expect(actual.x).toBeCloseTo(expected.x * sign, 10)
  expect(actual.y).toBeCloseTo(expected.y * sign, 10)
  expect(actual.z).toBeCloseTo(expected.z * sign, 10)
  expect(actual.w).toBeCloseTo(expected.w * sign, 10)
}

function issuesFor(clip: AnimationClip) {
  return validateAnimationClips(
    [clip],
    new Set(['part-door', 'part-arm', 'group-root']),
    'clips',
    [],
    [],
    [{ id: 'mat-eye', name: 'Eye', color: [40, 30, 20, 255] }],
  )
}

describe('pose composition endpoints and scale ratios', () => {
  it('override weight 0 is an exact no-op and weight 1 is exact takeover', () => {
    const current = pose({ x: 1, y: 2, z: 3 }, rotationY(30), { x: 1, y: 1, z: 1 })
    const layer = pose({ x: 4, y: 5, z: 6 }, rotationY(80), { x: 2, y: 2, z: 2 })
    expect(composeOverridePose(current, layer, 0)).toEqual(current)
    expect(composeOverridePose(current, layer, 1)).toEqual(layer)
    const mid = composeOverridePose(current, layer, 0.5)
    expect(mid.position).toEqual({ x: 2.5, y: 3.5, z: 4.5 })
    expectRotationClose(mid.rotation, rotationY(55))
  })

  it('additive weight 0 is exact and weight 1 applies the full delta vs the reference', () => {
    const current = pose({ x: 10, y: 0, z: 0 }, rotationY(20), { x: 1, y: 1, z: 1 })
    const reference = pose({ x: 1, y: 1, z: 1 }, IDENTITY, { x: 2, y: 1, z: 1 })
    const layer = pose({ x: 3, y: 1, z: 4 }, rotationY(50), { x: 4, y: 1, z: 2 })
    expect(composeAdditivePose(current, layer, reference, 0)).toEqual(current)
    const full = composeAdditivePose(current, layer, reference, 1)
    expect(full.position).toEqual({ x: 12, y: 0, z: 3 })
    // current * (ref^-1 * layer) = rotY20 * rotY50.
    expectRotationClose(full.rotation, rotationY(70))
    // Scale ratios: (4/2, 1/1, 2/1) against current scale 1.
    expect(full.scale).toEqual({ x: 2, y: 1, z: 2 })
    const half = composeAdditivePose(current, layer, reference, 0.5)
    expect(half.scale!.x).toBeCloseTo(Math.sqrt(2), 12)
    expect(half.scale!.z).toBeCloseTo(Math.sqrt(2), 12)
  })

  it('additive rotation post-multiplies the weighted delta', () => {
    const current = pose({ x: 0, y: 0, z: 0 }, rotationY(90))
    const result = composeAdditivePose(
      current,
      pose({ x: 0, y: 0, z: 0 }, rotationX(90)),
      pose({ x: 0, y: 0, z: 0 }, IDENTITY),
      1,
    )
    expectRotationClose(result.rotation, multiply(rotationY(90), rotationX(90)))
    const preMultiplied = multiply(rotationX(90), rotationY(90))
    const dot =
      result.rotation.x * preMultiplied.x +
      result.rotation.y * preMultiplied.y +
      result.rotation.z * preMultiplied.z +
      result.rotation.w * preMultiplied.w
    expect(Math.abs(dot)).toBeLessThan(0.99)
  })

  it('rejects singular reference scales and non-positive layer scales', () => {
    const current = pose()
    const layer = pose({ x: 0, y: 0, z: 0 }, IDENTITY, { x: 1, y: 1, z: 1 })
    expect(() =>
      composeAdditivePose(current, layer, pose(undefined, IDENTITY, { x: 0, y: 1, z: 1 }), 1),
    ).toThrow(/reference scale/)
    expect(() =>
      composeAdditivePose(
        current,
        pose(undefined, IDENTITY, { x: -1, y: 1, z: 1 }),
        pose(undefined, IDENTITY, { x: 1, y: 1, z: 1 }),
        1,
      ),
    ).toThrow(/scale/)
    expect(() => composeOverridePose(current, layer, 1.5)).toThrow(/weight/)
  })
})

describe('ordered layers over base tracks', () => {
  it('composes two additive rotation layers in document order (noncommutative)', () => {
    const document = makeDocument()
    const layerRotY: AnimationLayer = {
      id: 'layer-y',
      name: 'Yaw',
      mode: 'additive',
      weight: 1,
      tracks: [
        {
          nodeId: 'part-door',
          keys: [key(0, undefined, rotationY(90)), key(24, undefined, rotationY(90))],
          referencePose: pose(),
        },
      ],
    }
    const layerRotX: AnimationLayer = {
      id: 'layer-x',
      name: 'Pitch',
      mode: 'additive',
      weight: 1,
      tracks: [
        {
          nodeId: 'part-door',
          keys: [key(0, undefined, rotationX(90)), key(24, undefined, rotationX(90))],
          referencePose: pose(),
        },
      ],
    }
    const base = new Map([['part-door', pose()]])
    const yThenX = applyAnimationLayersToPoses(document, baseClip([layerRotY, layerRotX]), 12, base)
    const xThenY = applyAnimationLayersToPoses(document, baseClip([layerRotX, layerRotY]), 12, base)
    expectRotationClose(
      yThenX.poses.get('part-door')!.rotation,
      multiply(rotationY(90), rotationX(90)),
    )
    expectRotationClose(
      xThenY.poses.get('part-door')!.rotation,
      multiply(rotationX(90), rotationY(90)),
    )
    expect(yThenX.appliedLayerIds).toEqual(['layer-y', 'layer-x'])
    // Base map untouched (pure).
    expect(base.get('part-door')).toEqual(pose())
  })

  it('override layer blends over the sampled base pose at fractional frames', () => {
    const document = makeDocument()
    const clip = baseClip([
      {
        id: 'layer-lift',
        name: 'Lift',
        mode: 'override',
        weight: 0.5,
        tracks: [
          {
            nodeId: 'part-door',
            keys: [key(0, { x: 0, y: 4, z: 0 }), key(24, { x: 0, y: 4, z: 0 })],
          },
        ],
      },
    ])
    const overrides = clipPoseOverrides(document, clip, 12)
    // Base at 12 is (1,0,0); override pulls halfway to (0,4,0).
    expect(overrides.get('part-door')!.position).toEqual({ x: 0.5, y: 2, z: 0 })
  })

  it('legacy clips without layers sample identically through every path', () => {
    const document = makeDocument()
    const clip = baseClip()
    const viaOverrides = clipPoseOverrides(document, clip, 6)
    const viaBase = sampleClipPose(resolveClipTracks(document, clip), 6)
    expect(viaOverrides.get('part-door')!.position).toEqual(
      viaBase.get('part-door')!.position,
    )
    // Halfway between frame 0 (x0) and 24 (x2) is x=0.5 at frame 6.
    expect(viaOverrides.get('part-door')!.position.x).toBeCloseTo(0.5, 12)
    const withConstraints = sampleClipPoseWithConstraints(document, clip, 6)
    expect(withConstraints.poses.get('part-door')!.position).toEqual(
      viaBase.get('part-door')!.position,
    )
  })

  it('seek is deterministic: shuffled order gives identical poses', () => {
    const document = makeDocument()
    const clip = baseClip([
      {
        id: 'layer-sway',
        name: 'Sway',
        mode: 'additive',
        weight: 0.75,
        tracks: [
          {
            nodeId: 'part-door',
            keys: [key(0, { x: 0, y: 1, z: 0 }, rotationY(20)), key(24, { x: 0, y: 3, z: 0 }, rotationY(60))],
            referencePose: pose(),
          },
        ],
      },
    ])
    const forward = [0, 6, 12, 18, 24].map(
      (frame) => clipPoseOverrides(document, clip, frame).get('part-door')!,
    )
    const shuffled = [24, 6, 12, 0, 18].map(
      (frame) => clipPoseOverrides(document, clip, frame).get('part-door')!,
    )
    const byFrame = new Map([0, 6, 12, 18, 24].map((frame, i) => [frame, forward[i]]))
    const shuffledFrames = [24, 6, 12, 0, 18]
    shuffled.forEach((sampled, i) => {
      expect(sampled).toEqual(byFrame.get(shuffledFrames[i]))
    })
  })

  it('clipPoseOverrides agrees with direct layer evaluation (sampled-export parity)', () => {
    const document = makeDocument()
    const clip = baseClip([
      {
        id: 'layer-lift',
        name: 'Lift',
        mode: 'additive',
        weight: 1,
        tracks: [
          {
            nodeId: 'part-door',
            keys: [key(0, { x: 0, y: 1, z: 0 }), key(24, { x: 0, y: 1, z: 0 })],
            referencePose: pose(),
          },
        ],
      },
    ])
    for (const frame of [0, 3.5, 12, 24]) {
      const direct = applyAnimationLayersToPoses(
        document,
        clip,
        frame,
        sampleClipPose(resolveClipTracks(document, clip), frame),
      ).poses
      const viaOverrides = clipPoseOverrides(document, clip, frame)
      expect(viaOverrides.get('part-door')!.position).toEqual(
        direct.get('part-door')!.position,
      )
      expect(viaOverrides.get('part-door')!.rotation).toEqual(
        direct.get('part-door')!.rotation,
      )
    }
  })
})

describe('mute, solo and lifecycle', () => {
  const liftLayer: AnimationLayer = {
    id: 'layer-lift',
    name: 'Lift',
    mode: 'override',
    weight: 1,
    tracks: [
      {
        nodeId: 'part-door',
        keys: [key(0, { x: 0, y: 5, z: 0 }), key(24, { x: 0, y: 5, z: 0 })],
      },
    ],
  }
  const swayLayer: AnimationLayer = {
    id: 'layer-sway',
    name: 'Sway',
    mode: 'override',
    weight: 1,
    tracks: [
      {
        nodeId: 'part-arm',
        keys: [key(0, { x: 9, y: 0, z: 0 }), key(24, { x: 9, y: 0, z: 0 })],
      },
    ],
  }

  it('persisted mute excludes the layer and survives clone; unmuting is pure', () => {
    const document = makeDocument()
    const clip = baseClip([{ ...liftLayer, muted: true }])
    expect(clipPoseOverrides(document, clip, 12).get('part-door')!.position.y).toBe(0)
    const cloned = cloneAnimationClips([clip])[0]
    expect(cloned.layers?.[0].muted).toBe(true)
    const unmuted = withAnimationLayerMuted(clip, 'layer-lift', false)
    expect(unmuted.layers?.[0].muted).toBeUndefined()
    expect(clip.layers?.[0].muted).toBe(true)
    expect(clipPoseOverrides(document, unmuted, 12).get('part-door')!.position.y).toBe(5)
    expect(() => withAnimationLayerMuted(clip, 'nope', true)).toThrow(/no animation layer/)
  })

  it('solo is session-only: filters evaluation without touching the clip', () => {
    const document = makeDocument()
    const clip = baseClip([liftLayer, swayLayer])
    const soloSway = clipPoseOverrides(document, clip, 12, {
      soloLayerIds: ['layer-sway'],
    })
    expect(soloSway.get('part-door')!.position.y).toBe(0)
    expect(soloSway.get('part-arm')!.position.x).toBe(9)
    const disabled = clipPoseOverrides(document, clip, 12, {
      disableAnimationLayers: true,
    })
    expect(disabled.has('part-arm')).toBe(false)
    expect(JSON.stringify(clip)).not.toContain('solo')
    expect(effectiveAnimationLayers(clip, { soloLayerIds: ['layer-lift'] }).map((l) => l.id)).toEqual([
      'layer-lift',
    ])
  })

  it('mute transition applies as one undoable session edit', () => {
    const document = makeDocument()
    document.clips = [baseClip([liftLayer])]
    const session = new EditorSession(document)
    const muted = withAnimationLayerMuted(session.document.clips[0], 'layer-lift', true)
    expect(
      session.apply((doc) => ({
        ...doc,
        clips: doc.clips.map((clip) => (clip.id === muted.id ? muted : clip)),
      })),
    ).toBe(true)
    expect(session.document.clips[0].layers?.[0].muted).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document.clips[0].layers?.[0].muted).toBeUndefined()
  })

  it('clone is deep and remaps are pure with collision refusal', () => {
    const layers = cloneAnimationLayers([liftLayer])
    layers[0].tracks![0].keys[0].position.x = 99
    layers[0].tracks![0].keys[0].rotation.x = 0.5
    expect(liftLayer.tracks![0].keys[0].position.x).toBe(0)
    expect(liftLayer.tracks![0].keys[0].rotation.x).toBe(0)

    const remapped = remapAnimationLayerNodeIds([liftLayer], 'part-door', 'part-arm')
    expect(remapped[0].tracks![0].nodeId).toBe('part-arm')
    expect(liftLayer.tracks![0].nodeId).toBe('part-door')
    const both: AnimationLayer[] = [
      {
        ...liftLayer,
        tracks: [
          { nodeId: 'part-door', keys: [key(0)] },
          { nodeId: 'part-arm', keys: [key(0)] },
        ],
      },
    ]
    expect(() => remapAnimationLayerNodeIds(both, 'part-door', 'part-arm')).toThrow(/already writes/)

    const propLayers: AnimationLayer[] = [
      {
        id: 'layer-prop',
        name: 'Prop',
        mode: 'override',
        weight: 1,
        propertyTracks: [
          {
            targetKind: 'material',
            targetId: 'mat-eye',
            property: 'emissiveStrength',
            keys: [{ frame: 0, value: 4 }],
          },
        ],
      },
    ]
    const propRemapped = remapAnimationLayerPropertyTargets(
      propLayers,
      'material',
      'mat-eye',
      'mat-arm',
    )
    expect(propRemapped[0].propertyTracks![0].targetId).toBe('mat-arm')
    const removed = removeAnimationLayersForNode([liftLayer, ...propLayers], 'part-door')
    expect(removed[0].tracks).toEqual([])
    expect(removed[1].propertyTracks).toHaveLength(1)
  })
})

describe('property layers: scalar composition, domains and stepped restrictions', () => {
  function clipWithPropertyLayer(layer: AnimationLayer, baseValue = 20): AnimationClip {
    return {
      ...baseClip([layer]),
      propertyTracks: [
        {
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'emissiveStrength',
          keys: [
            { frame: 0, value: baseValue },
            { frame: 24, value: baseValue },
          ],
        },
      ],
    }
  }

  it('override scalar blends and clamps to the descriptor domain (overshoot)', () => {
    const document = makeDocument()
    const layer: AnimationLayer = {
      id: 'layer-glow',
      name: 'Glow',
      mode: 'override',
      weight: 1,
      propertyTracks: [
        {
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'emissiveStrength',
          keys: [{ frame: 0, value: 31 }, { frame: 24, value: 31 }],
        },
      ],
    }
    const overlay = clipPropertyOverlay(document, clipWithPropertyLayer(layer), 12)
    expect(overlay.values[0].value).toBe(31)

    const additive: AnimationLayer = {
      ...layer,
      id: 'layer-glow-add',
      mode: 'additive',
    }
    // Rest emissiveStrength is 1; delta 30 over base 20 overshoots the
    // domain max 32 and must clamp instead of exceeding it.
    const clamped = clipPropertyOverlay(document, clipWithPropertyLayer(additive), 12)
    expect(clamped.values[0].value).toBe(32)
  })

  it('stepped lanes take ownership wholesale and are never blended', () => {
    const document = makeDocument()
    const makeVisibleLayer = (weight: number): AnimationLayer => ({
      id: 'layer-vis',
      name: 'Vis',
      mode: 'override',
      weight,
      propertyTracks: [
        {
          targetKind: 'node',
          targetId: 'part-door',
          property: 'visible',
          keys: [{ frame: 0, value: false }, { frame: 24, value: false }],
        },
      ],
    })
    const clipFor = (weight: number): AnimationClip => ({
      ...baseClip([makeVisibleLayer(weight)]),
      propertyTracks: [
        {
          targetKind: 'node',
          targetId: 'part-door',
          property: 'visible',
          keys: [{ frame: 0, value: true }, { frame: 24, value: true }],
        },
      ],
    })
    expect(clipPropertyOverlay(document, clipFor(0), 12).values[0].value).toBe(true)
    // Any positive weight steps wholesale; there is no boolean blend.
    expect(clipPropertyOverlay(document, clipFor(0.25), 12).values[0].value).toBe(false)
    expect(clipPropertyOverlay(document, clipFor(1), 12).values[0].value).toBe(false)
  })

  it('additive stepped layers and duplicate stepped ownership are rejected', () => {
    const document = makeDocument()
    const additive: AnimationLayer = {
      id: 'layer-vis-add',
      name: 'VisAdd',
      mode: 'additive',
      weight: 1,
      propertyTracks: [
        {
          targetKind: 'node',
          targetId: 'part-door',
          property: 'visible',
          keys: [{ frame: 0, value: false }],
        },
      ],
    }
    const clip = baseClip([additive])
    const baseOverlay = clipPropertyOverlay(document, baseClip(), 0)
    expect(() =>
      applyAnimationLayersToProperties(document, clip, 0, baseOverlay),
    ).toThrow(/stepped/)

    const second: AnimationLayer = { ...additive, id: 'layer-vis-2', mode: 'override' }
    const twoOwners = baseClip([additive, second])
    const issues = issuesFor(twoOwners)
    expect(
      issues.some((issue) => issue.message.includes('stepped ownership is exclusive')),
    ).toBe(true)
    expect(() =>
      applyAnimationLayersToProperties(document, twoOwners, 0, baseOverlay),
    ).toThrow(/stepped channel/)
  })

  it('legacy property overlay is unchanged without layers', () => {
    const document = makeDocument()
    const clip: AnimationClip = {
      ...baseClip(),
      propertyTracks: [
        {
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'emissiveStrength',
          keys: [
            { frame: 0, value: 0, easing: 'eased' },
            { frame: 24, value: 16 },
          ],
        },
      ],
    }
    const overlay = clipPropertyOverlay(document, clip, 12)
    // Legacy smoothstep at the midpoint is exactly half the span.
    expect(overlay.values[0].value).toBe(8)
  })
})

describe('scalar curve editing', () => {
  const linearKeys: ScalarCurveKeyInput[] = [
    { frame: 0, value: 0 },
    { frame: 24, value: 10 },
  ]

  it('cubic segments warn (never silently) on the legacy linear path', () => {
    const cubicKeys: ScalarCurveKeyInput[] = [
      { frame: 0, value: 0, easing: 'cubic' },
      { frame: 24, value: 10 },
    ]
    const legacy = sampleScalarCurve(cubicKeys, 12, { legacyLinearCubic: true })
    expect(legacy.value).toBe(5)
    expect(legacy.warnings.map((w) => w.code)).toEqual(['cubic-to-linear-fallback'])
    const converted = scalarCurveToLegacyPropertyKeys(cubicKeys)
    expect(converted.keys).toEqual([
      { frame: 0, value: 0, easing: 'linear' },
      { frame: 24, value: 10 },
    ])
    expect(converted.warnings.map((w) => w.code)).toEqual(['cubic-to-linear-fallback'])
    const holdKeys: ScalarCurveKeyInput[] = [
      { frame: 0, value: 3, easing: 'hold' },
      { frame: 24, value: 9 },
    ]
    expect(scalarCurveFallbackWarnings(holdKeys).map((w) => w.code)).toEqual([
      'hold-to-linear-fallback',
    ])
    expect(sampleScalarCurve(holdKeys, 23.9).value).toBe(3)
    expect(sampleScalarCurve(holdKeys, 24).value).toBe(9)
  })

  it('non-monotone handles fall back to linear with a named warning', () => {
    const keys: ScalarCurveKeyInput[] = [
      { frame: 0, value: 0, easing: 'cubic', outHandle: { frame: 30, value: 5 } },
      { frame: 24, value: 10 },
    ]
    const sampled = sampleScalarCurve(keys, 12)
    expect(sampled.value).toBe(5)
    expect(sampled.warnings.map((w) => w.code)).toEqual(['handle-monotone-fallback'])
  })

  it('handle editing clamps to monotone time and the domain, deterministically', () => {
    const edited = setScalarCurveKeyHandle(
      linearKeys,
      0,
      'out',
      { frame: 100, value: 999 },
      { domain: { min: 0, max: 10 } },
    )
    expect(edited[0].outHandle!.frame).toBeLessThan(24)
    expect(edited[0].outHandle!.frame).toBeGreaterThan(0)
    expect(edited[0].outHandle!.value).toBe(10)
    // Input untouched.
    expect(linearKeys[0].outHandle).toBeUndefined()
    expect(() => setScalarCurveKeyHandle(linearKeys, 24, 'out', { frame: 25, value: 0 })).toThrow(
      /last scalar key/,
    )
    expect(() => setScalarCurveKeyHandle(linearKeys, 0, 'in', { frame: -1, value: 0 })).toThrow(
      /first scalar key/,
    )
  })

  it('tangent edits change interpolation and repeated seeks agree', () => {
    const flatStart: ScalarCurveKeyInput[] = [
      { frame: 0, value: 0, easing: 'cubic', outHandle: { frame: 6, value: 0 } },
      { frame: 24, value: 10, inHandle: { frame: 18, value: 10 } },
    ]
    const forward = [3, 6, 12, 18, 21].map((f) => sampleScalarCurve(flatStart, f).value)
    const shuffled = [21, 3, 18, 6, 12].map((f) => sampleScalarCurve(flatStart, f).value)
    const frames = [3, 6, 12, 18, 21]
    shuffled.forEach((value, i) => {
      expect(value).toBe(forward[frames.indexOf([21, 3, 18, 6, 12][i])])
    })
    // Flattened start handle lags the default-thirds cubic and linear.
    expect(sampleScalarCurve(flatStart, 12).value).toBeLessThan(5)
    expect(sampleScalarCurve([...linearKeys], 12).value).toBe(5)
  })

  it('presets are reusable and domain-clamped', () => {
    const hold = applyScalarCurvePreset(linearKeys, 'hold')
    expect(hold[0].easing).toBe('hold')
    expect(sampleScalarCurve(hold, 12).value).toBe(0)
    const easeIn = applyScalarCurvePreset(linearKeys, 'ease-in', {
      domain: { min: 0, max: 10 },
    })
    expect(easeIn[0].easing).toBe('cubic')
    expect(sampleScalarCurve(easeIn, 12).value).toBeLessThan(5)
    const easeOut = applyScalarCurvePreset(linearKeys, 'ease-out')
    expect(sampleScalarCurve(easeOut, 12).value).toBeGreaterThan(5)
    const linear = applyScalarCurvePreset(easeIn, 'linear')
    expect(linear[0]).toEqual({ frame: 0, value: 0, easing: 'linear' })
    expect(sampleScalarCurve(linear, 12).value).toBe(5)
    // Input untouched by preset application.
    expect(linearKeys[0].easing).toBeUndefined()
  })

  it('curve output clamps overshoot to the domain', () => {
    const keys: ScalarCurveKeyInput[] = [
      { frame: 0, value: 0, easing: 'cubic', outHandle: { frame: 4, value: 40 } },
      { frame: 24, value: 10 },
    ]
    expect(sampleScalarCurve(keys, 6, { domain: { min: 0, max: 10 } }).value).toBeLessThanOrEqual(10)
    expect(sampleScalarCurve(keys, 6).value).toBeGreaterThan(10)
  })

  it('display points match sampled values (UI-data parity)', () => {
    const keys = applyScalarCurvePreset(linearKeys, 'smooth')
    const points = scalarCurveDisplayPoints(keys, { min: 0, max: 10 }, 24)
    expect(points.map((point) => point.frame)).toEqual([0, 24])
    for (const point of points) {
      const sampled = sampleScalarCurve(keys, point.frame, { domain: { min: 0, max: 10 } })
      expect(point.value01).toBeCloseTo(sampled.value / 10, 12)
    }
    const converted = propertyLaneToScalarCurveKeys({
      keys: [
        { frame: 0, value: 2 },
        { frame: 24, value: 8, easing: 'eased' },
      ],
    })
    expect(converted).toEqual([
      { frame: 0, value: 2 },
      { frame: 24, value: 8, easing: 'eased' },
    ])
  })
})

describe('repair moderates', () => {
  it('additive weight 0 is an exact no-op even with a singular reference scale', () => {
    const current = pose({ x: 1, y: 2, z: 3 }, rotationY(15), { x: 2, y: 2, z: 2 })
    const singular = pose(undefined, IDENTITY, { x: 0, y: 1, z: 1 })
    const layer = pose({ x: 9, y: 9, z: 9 }, rotationY(80), { x: 0, y: 1, z: 1 })
    expect(composeAdditivePose(current, layer, singular, 0)).toEqual(current)
    // Positive weights still reject the singular reference.
    expect(() => composeAdditivePose(current, layer, singular, 0.5)).toThrow(/reference scale/)
  })

  it('setting a handle on a linear key propagates cubic and changes output', () => {
    const keys: ScalarCurveKeyInput[] = [
      { frame: 0, value: 0 },
      { frame: 24, value: 10 },
    ]
    const edited = setScalarCurveKeyHandle(keys, 0, 'out', { frame: 6, value: 0 })
    expect(edited[0].easing).toBe('cubic')
    expect(sampleScalarCurve(edited, 6).value).not.toBeCloseTo(2.5, 9)
    expect(sampleScalarCurve(edited, 6).value).toBeLessThan(2.5)
    // Incoming-handle edits propagate cubic to the previous key.
    const editedIn = setScalarCurveKeyHandle(keys, 24, 'in', { frame: 18, value: 10 })
    expect(editedIn[0].easing).toBe('cubic')
    expect(sampleScalarCurve(editedIn, 18).value).toBeGreaterThan(7.5)
  })

  it('smooth preset is symmetric (midpoint = linear) but bends quarter points', () => {
    const keys: ScalarCurveKeyInput[] = [
      { frame: 0, value: 0 },
      { frame: 24, value: 10 },
    ]
    const smooth = applyScalarCurvePreset(keys, 'smooth')
    expect(sampleScalarCurve(smooth, 12).value).toBeCloseTo(5, 9)
    expect(sampleScalarCurve(smooth, 6).value).not.toBeCloseTo(2.5, 6)
    expect(sampleScalarCurve(smooth, 6).value).toBeLessThan(2.5)
  })

  it('sRGB RGB composition happens in linear light (black->white w0.5)', async () => {
    const { createPropertyRegistry, linearChannelToSrgb } = await import('./propertyLanes')
    const registry = createPropertyRegistry([
      {
        targetKind: 'material',
        property: 'tintSrgb',
        valueKind: 'rgb',
        interpolation: 'linear',
        rgbEncoding: 'srgb',
        min: 0,
        max: 1,
        restSource: 'material-map-tint',
        overlayDestination: 'materialTint',
      },
    ])
    const document = makeDocument()
    const clip: AnimationClip = {
      ...baseClip([
        {
          id: 'layer-tint',
          name: 'Tint',
          mode: 'override',
          weight: 0.5,
          propertyTracks: [
            {
              targetKind: 'material',
              targetId: 'mat-eye',
              property: 'tintSrgb',
              keys: [
                { frame: 0, value: [1, 1, 1] },
                { frame: 24, value: [1, 1, 1] },
              ],
            },
          ],
        },
      ]),
      propertyTracks: [
        {
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'tintSrgb',
          keys: [
            { frame: 0, value: [0, 0, 0] },
            { frame: 24, value: [0, 0, 0] },
          ],
        },
      ],
    }
    const overlay = clipPropertyOverlay(document, clip, 12, { registry })
    const value = overlay.values[0].value as [number, number, number]
    // Encoded-space lerp would give 0.5; linear-light gives ~0.735.
    expect(value[0]).toBeCloseTo(linearChannelToSrgb(0.5), 9)
    expect(value[0]).toBeGreaterThan(0.6)
  })
})

describe('validation', () => {
  it('accepts a well-formed layered clip', () => {
    const clip = baseClip([
      {
        id: 'layer-lift',
        name: 'Lift',
        mode: 'additive',
        weight: 0.5,
        tracks: [
          {
            nodeId: 'part-door',
            keys: [key(0, { x: 0, y: 1, z: 0 }, IDENTITY, { x: 1, y: 1, z: 1 }), key(24)],
            referencePose: pose(undefined, IDENTITY, { x: 1, y: 1, z: 1 }),
          },
        ],
        propertyTracks: [
          {
            targetKind: 'material',
            targetId: 'mat-eye',
            property: 'emissiveStrength',
            keys: [{ frame: 0, value: 8, easing: 'cubic', outHandle: { frame: 8, value: 9 } }, { frame: 24, value: 4 }],
          },
        ],
      },
    ])
    expect(issuesFor(clip)).toEqual([])
  })

  it('rejects bad weights, duplicate ids, within-layer duplicates and unknown nodes', () => {
    const layer: AnimationLayer = {
      id: 'layer-a',
      name: 'A',
      mode: 'override',
      weight: 2,
      tracks: [
        { nodeId: 'part-gone', keys: [key(0)] },
        { nodeId: 'part-gone', keys: [key(0)] },
      ],
    }
    const issues = issuesFor(baseClip([layer, { ...layer, weight: 1 }]))
    const messages = issues.map((issue) => issue.message).join('\n')
    expect(messages).toContain('weight')
    expect(messages).toContain('duplicate animation layer id')
    expect(messages).toContain('duplicate layer track')
    expect(messages).toContain('unknown node')
    expect(issues.some((issue) => issue.path === 'clips[0].layers[0].weight')).toBe(true)
  })

  it('rejects singular references, override references and non-positive additive scales', () => {
    const badRef: AnimationLayer = {
      id: 'layer-bad',
      name: 'Bad',
      mode: 'additive',
      weight: 1,
      tracks: [
        {
          nodeId: 'part-door',
          keys: [key(0, undefined, IDENTITY, { x: 0, y: 1, z: 1 })],
          referencePose: pose(undefined, IDENTITY, { x: 0, y: 1, z: 1 }),
        },
      ],
    }
    const messages = issuesFor(baseClip([badRef])).map((i) => i.message).join('\n')
    expect(messages).toContain('reference scale must be positive')
    expect(messages).toContain('additive layer scale must be positive')

    const overrideRef: AnimationLayer = {
      ...badRef,
      id: 'layer-ovr',
      mode: 'override',
      tracks: [
        {
          nodeId: 'part-door',
          keys: [key(0)],
          referencePose: pose(undefined, IDENTITY, { x: 1, y: 1, z: 1 }),
        },
      ],
    }
    expect(
      issuesFor(baseClip([overrideRef])).some((i) =>
        i.message.includes('only applies to additive'),
      ),
    ).toBe(true)
  })

  it('rejects non-monotone handles, handles on RGB lanes and cubic on RGB', () => {
    const layer: AnimationLayer = {
      id: 'layer-curve',
      name: 'Curve',
      mode: 'override',
      weight: 1,
      propertyTracks: [
        {
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'emissiveStrength',
          keys: [
            { frame: 0, value: 1, easing: 'cubic', outHandle: { frame: 99, value: 2 } },
            { frame: 24, value: 3 },
          ],
        },
        {
          targetKind: 'material',
          targetId: 'mat-eye',
          property: 'emissive',
          keys: [
            { frame: 0, value: [0, 0, 0], easing: 'cubic' },
            { frame: 24, value: [1, 1, 1] },
          ],
        },
      ],
    }
    const messages = issuesFor(baseClip([layer])).map((i) => i.message).join('\n')
    expect(messages).toContain('monotone time')
    expect(messages).toContain('requires a scalar lane')
  })
})

describe('time remap registration', () => {
  it('layer lanes remap with the registered registry (fps conversion)', () => {
    const clip = baseClip([
      {
        id: 'layer-lift',
        name: 'Lift',
        mode: 'override',
        weight: 1,
        tracks: [
          {
            nodeId: 'part-arm',
            keys: [key(0, { x: 5, y: 0, z: 0 }), key(24, { x: 5, y: 0, z: 0 })],
          },
        ],
        propertyTracks: [
          {
            targetKind: 'material',
            targetId: 'mat-eye',
            property: 'emissiveStrength',
            keys: [
              { frame: 0, value: 2, easing: 'cubic', outHandle: { frame: 8, value: 3 } },
              { frame: 24, value: 6 },
            ],
          },
        ],
      },
    ])
    // Built-in registration: the default registry already carries layers,
    // and the helper registry is the same built-in map.
    expect(createAnimationLayerTimeRegistry().has('animation-layer')).toBe(true)
    const plan = planTimeRemap(clip, { kind: 'convert-fps', targetFps: 48 })
    expect(plan.ok).toBe(true)
    expect(plan.errors).toEqual([])
    expect(plan.nextClip?.fps).toBe(48)
    expect(plan.nextClip?.layers?.[0].tracks?.[0].keys.map((k) => k.frame)).toEqual([0, 48])
    const propKeys = plan.nextClip?.layers?.[0].propertyTracks?.[0].keys
    expect(propKeys?.map((k) => k.frame)).toEqual([0, 48])
    // The handle rode the same absolute mapping (8 -> 16), still monotone.
    expect(propKeys?.[0].outHandle?.frame).toBe(16)
    expect(plan.lanes.some((lane) => lane.laneId === 'layer:layer-lift:pose:part-arm')).toBe(true)
  })

  it('stretch remap moves layer keys and handles together (default registry)', () => {
    const clip = baseClip([
      {
        id: 'layer-lift',
        name: 'Lift',
        mode: 'override',
        weight: 1,
        tracks: [
          {
            nodeId: 'part-arm',
            keys: [key(0, { x: 5, y: 0, z: 0 }), key(12, { x: 6, y: 0, z: 0 }), key(24, { x: 7, y: 0, z: 0 })],
          },
        ],
        propertyTracks: [
          {
            targetKind: 'material',
            targetId: 'mat-eye',
            property: 'emissiveStrength',
            keys: [
              { frame: 0, value: 2, easing: 'cubic', outHandle: { frame: 4, value: 3 } },
              { frame: 12, value: 4 },
              { frame: 24, value: 6 },
            ],
          },
        ],
      },
    ])
    // Stretch [0,12) to 24 frames: keys at 12 -> 24, keys at 24 shift +12.
    const plan = planTimeRemap(clip, {
      kind: 'stretch-interval',
      startFrame: 0,
      endFrameExclusive: 12,
      durationFrames: 24,
    })
    expect(plan.ok).toBe(true)
    expect(plan.nextClip?.endFrame).toBe(36)
    expect(plan.nextClip?.layers?.[0].tracks?.[0].keys.map((k) => k.frame)).toEqual([0, 24, 36])
    const propKeys = plan.nextClip?.layers?.[0].propertyTracks?.[0].keys
    expect(propKeys?.map((k) => k.frame)).toEqual([0, 24, 36])
    expect(propKeys?.[0].outHandle?.frame).toBe(8)
  })

  it('selected scope leaves layer lanes untouched; locked layer lanes refuse by name', () => {
    const clip = baseClip([
      {
        id: 'layer-lift',
        name: 'Lift',
        mode: 'override',
        weight: 1,
        tracks: [
          {
            nodeId: 'part-arm',
            keys: [key(0, { x: 5, y: 0, z: 0 }), key(24, { x: 5, y: 0, z: 0 })],
          },
        ],
      },
    ])
    const scoped = planTimeRemap(
      clip,
      { kind: 'stretch-interval', startFrame: 0, endFrameExclusive: 12, durationFrames: 24 },
      { scope: { kind: 'selected', laneIds: ['pose:part-door'] } },
    )
    expect(scoped.ok).toBe(true)
    expect(scoped.nextClip?.layers?.[0].tracks?.[0].keys.map((k) => k.frame)).toEqual([0, 24])
    expect(scoped.untouchedLaneIds).toContain('layer:layer-lift:pose:part-arm')

    const locked = planTimeRemap(
      clip,
      { kind: 'convert-fps', targetFps: 48 },
      { lockedLaneIds: ['layer:layer-lift:pose:part-arm'] },
    )
    expect(locked.ok).toBe(false)
    expect(
      locked.errors.some(
        (error) =>
          error.code === 'locked-dependency' &&
          error.laneId === 'layer:layer-lift:pose:part-arm',
      ),
    ).toBe(true)
  })

  it('stretch boundaries crossing layer cubic/hold segments warn by lane', () => {
    const clip = baseClip([
      {
        id: 'layer-glow',
        name: 'Glow',
        mode: 'override',
        weight: 1,
        propertyTracks: [
          {
            targetKind: 'material',
            targetId: 'mat-eye',
            property: 'emissiveStrength',
            keys: [
              { frame: 0, value: 0, easing: 'cubic' },
              { frame: 24, value: 10 },
            ],
          },
          {
            targetKind: 'material',
            targetId: 'mat-eye',
            property: 'opacity',
            keys: [
              { frame: 0, value: 0, easing: 'hold' },
              { frame: 24, value: 1 },
            ],
          },
        ],
      },
    ])
    const plan = planTimeRemap(clip, {
      kind: 'stretch-interval',
      startFrame: 12,
      endFrameExclusive: 24,
      durationFrames: 24,
    })
    expect(plan.ok).toBe(true)
    const crossing = plan.warnings.filter((w) => w.code === 'crossing-eased-segment')
    expect(crossing.map((w) => w.laneId).sort()).toEqual([
      'layer:layer-glow:property:material:mat-eye:emissiveStrength',
      'layer:layer-glow:property:material:mat-eye:opacity',
    ])
  })
})

describe('bake', () => {
  const liftClip: AnimationClip = {
    ...baseClip([
      {
        id: 'layer-lift',
        name: 'Lift',
        mode: 'override',
        weight: 0.5,
        tracks: [
          {
            nodeId: 'part-door',
            keys: [key(0, { x: 0, y: 4, z: 0 }), key(24, { x: 0, y: 4, z: 0 })],
          },
        ],
      },
    ]),
    propertyTracks: [
      {
        targetKind: 'material',
        targetId: 'mat-eye',
        property: 'emissiveStrength',
        keys: [
          { frame: 0, value: 0 },
          { frame: 24, value: 10 },
        ],
      },
    ],
  }

  it('bakes composed poses and properties to a layer-free clip with small residuals', () => {
    const document = makeDocument()
    const baked = bakeClipAnimationLayers(document, liftClip, {
      id: 'clip-baked',
      name: 'Baked',
    })
    expect(baked.clip.id).toBe('clip-baked')
    expect(baked.clip.layers).toBeUndefined()
    expect(baked.clip.tracks[0].keys).toHaveLength(25)
    expect(baked.clip.propertyTracks?.[0].keys).toHaveLength(25)
    expect(baked.appliedLayerIds).toEqual(['layer-lift'])
    expect(baked.residuals.samplesCompared).toBeGreaterThan(0)
    expect(baked.residuals.maxPositionComponentError).toBeLessThan(1e-6)
    expect(baked.residuals.maxRotationErrorRadians).toBeLessThan(1e-6)
    expect(baked.keyCount).toBe(25 + 25)
    // Baked != source clip: the baked midpoint carries the layer lift.
    const bakedMid = sampleResolvedPoseKeys(baked.clip.tracks[0].keys, 12)
    expect(bakedMid.position).toEqual({ x: 0.5, y: 2, z: 0 })
    // Legacy sampling of the baked clip reproduces composed integer frames.
    const legacyMid = clipPoseOverrides(document, baked.clip, 12)
    expect(legacyMid.get('part-door')!.position).toEqual({ x: 0.5, y: 2, z: 0 })
    const overlay = clipPropertyOverlay(document, baked.clip, 12)
    expect(overlay.values[0].value).toBe(5)
  })

  it('refuses over-budget bakes without producing a clip', () => {
    const document = makeDocument()
    expect(() =>
      bakeClipAnimationLayers(document, liftClip, {
        id: 'clip-baked',
        name: 'Baked',
        maxKeys: 10,
      }),
    ).toThrow(/key budget/)
  })

  it('direct bake API reports cubic residuals honestly', () => {
    const document = makeDocument()
    const clip: AnimationClip = {
      ...baseClip([
        {
          id: 'layer-glow',
          name: 'Glow',
          mode: 'override',
          weight: 1,
          propertyTracks: [
            {
              targetKind: 'material',
              targetId: 'mat-eye',
              property: 'emissiveStrength',
              keys: [
                { frame: 0, value: 0, easing: 'cubic' },
                { frame: 24, value: 10 },
              ],
            },
          ],
        },
      ]),
      tracks: [],
    }
    const baked = bakeComposedAnimationLayers(document, clip, {
      id: 'clip-baked-2',
      name: 'Baked2',
      sampleBasePoses: () => new Map(),
    })
    expect(baked.clip.tracks).toEqual([])
    expect(baked.clip.propertyTracks?.[0].keys).toHaveLength(25)
    // Dense linear bake of a cubic differs between integer keys: the
    // residual is reported (non-zero, bounded), never hidden.
    expect(baked.residuals.maxPropertyError).toBeGreaterThan(0)
    expect(baked.residuals.maxPropertyError).toBeLessThan(1)
    expect(baked.residuals.samplesCompared).toBeGreaterThan(0)
  })
})

describe('archive round-trip and the v44 gate', () => {
  const layeredClip = (): AnimationClip =>
    baseClip([
      {
        id: 'layer-lift',
        name: 'Lift',
        mode: 'additive',
        weight: 0.5,
        muted: true,
        tracks: [
          {
            nodeId: 'part-door',
            keys: [
              key(0, { x: 0, y: 1, z: 0 }, IDENTITY, { x: 1, y: 1, z: 1 }),
              key(24, { x: 0, y: 2, z: 0 }),
            ],
            referencePose: pose(undefined, IDENTITY, { x: 1, y: 1, z: 1 }),
          },
        ],
        propertyTracks: [
          {
            targetKind: 'material',
            targetId: 'mat-eye',
            property: 'emissiveStrength',
            keys: [
              { frame: 0, value: 2, easing: 'cubic', outHandle: { frame: 8, value: 3 } },
              { frame: 24, value: 6 },
            ],
          },
        ],
      },
    ])

  it('ladder: layers gate at v44 (constant-relative above shot metadata 43)', () => {
    expect(PROJECT_FORMAT_VERSION).toBeGreaterThanOrEqual(44)
    expect(PROJECT_FORMAT_VERSION).toBeGreaterThan(43)
    const document = makeDocument()
    document.clips = [layeredClip()]
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(44)
    // M07 shared-v45: layers-only documents gate at 44 below the current
    // maximum (45, shared with routes/constraints/rigs).
    expect(PROJECT_FORMAT_VERSION).toBeGreaterThan(manifest.formatVersion)
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => new Uint8Array(4),
    )
    expect(parsed.clips[0].layers).toEqual(layeredClip().layers)
    // Deep round-trip: parsed layers share nothing with the manifest copy.
    parsed.clips[0].layers![0].tracks![0].keys[0].position.x = 42
    expect(manifest.clips?.[0].layers?.[0].tracks?.[0].keys[0].position.x).toBe(0)
  })

  it('rejects layers below v44 at the exact path (downgrade rejection)', () => {
    const document = makeDocument()
    document.clips = [layeredClip()]
    const manifest = serializeProjectManifest(document) as unknown as {
      formatVersion: number
      clips: Array<Record<string, unknown>>
    }
    for (const version of [43, 38]) {
      const lowered = JSON.parse(JSON.stringify(manifest)) as typeof manifest
      lowered.formatVersion = version
      const issues = validateProjectManifest(lowered)
      expect(
        issues.some(
          (issue) =>
            issue.path === 'clips[0].layers' &&
            issue.message.includes('formatVersion 44'),
        ),
      ).toBe(true)
    }
  })

  it('legacy layerless documents stay below v44 with no layers bytes', () => {
    const document = makeDocument()
    document.clips = [baseClip()]
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBeLessThan(44)
    expect(JSON.stringify(manifest)).not.toContain('"layers"')
    const parsed = parseProjectManifest(
      JSON.parse(JSON.stringify(manifest)),
      () => new Uint8Array(4),
    )
    expect(parsed.clips[0].layers).toBeUndefined()
    expect(serializeProjectManifest(parsed)).toEqual(manifest)
  })

  it('clone omits absent layers (legacy byte identity)', () => {
    const cloned = cloneAnimationClips([baseClip()])[0]
    expect('layers' in cloned).toBe(false)
    const clonedLayered = cloneAnimationClips([layeredClip()])[0]
    expect(clonedLayered.layers).toEqual(layeredClip().layers)
  })
})
