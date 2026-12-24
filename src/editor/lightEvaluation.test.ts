import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import type {
  AnimationClip,
  PoseKey,
  PropertyLane,
} from './animationTypes'
import {
  resolveClipTracks,
  sampleClipPose,
} from './animationPose'
import {
  createGroup,
  createPart,
  createProject,
  createIdentityTransform,
  type ProjectPresentation,
  type Quaternion,
  type Vec3,
} from './document'
import {
  PROPERTY_LANE_REGISTRY,
  createPropertyRegistry,
  propertyDescriptorFor,
  resolvePropertyTracks,
  samplePropertyTracks,
  type SampledPropertyOverlay,
} from './propertyLanes'
import type {
  DirectionalTypedLight,
  PointTypedLight,
  RectangularTypedLight,
  SpotTypedLight,
  TypedLightRecord,
} from './typedLights'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import { resolveTypedLights } from '../viewport/typedLightShading'
import {
  LIGHT_EVALUATION_PROPERTY_DESCRIPTORS,
  LIGHT_PROPERTY_REGISTRY,
  evaluateClipLightRig,
  evaluateLightRig,
  lightRigWorldMatrix,
  lightRigWorldPosition,
  worldSpaceLightRecord,
  type EvaluatedTypedLight,
} from './lightEvaluation'

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

function rotY(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

function groupWith(
  id: string,
  overrides: Partial<{
    parentGroupId: string | null
    position: Vec3
    rotation: Quaternion
    scale: Vec3
  }> = {},
) {
  return createGroup({
    id,
    name: id,
    parentGroupId: overrides.parentGroupId ?? null,
    transform: {
      ...createIdentityTransform(),
      ...(overrides.position === undefined ? {} : { position: overrides.position }),
      ...(overrides.rotation === undefined ? {} : { rotation: overrides.rotation }),
      ...(overrides.scale === undefined ? {} : { scale: overrides.scale }),
    },
  })
}

function partWith(
  id: string,
  parentGroupId: string | null,
  position: Vec3 = { x: 0, y: 0, z: 0 },
) {
  return createPart({
    id,
    name: id,
    parentGroupId,
    transform: { ...createIdentityTransform(), position },
  })
}

const spotLight = (overrides: Partial<SpotTypedLight> = {}): SpotTypedLight => ({
  id: 'lamp-spot',
  kind: 'spot',
  parentNodeId: null,
  position: { x: 0, y: 0, z: 0 },
  rotation: { ...IDENTITY },
  enabled: true,
  intensity: 3,
  color: [255, 220, 160],
  range: 6,
  innerAngleDegrees: 10,
  outerAngleDegrees: 35,
  ...overrides,
})

const pointLight = (overrides: Partial<PointTypedLight> = {}): PointTypedLight => ({
  id: 'lamp-point',
  kind: 'point',
  parentNodeId: null,
  position: { x: 1, y: 0, z: 0 },
  rotation: { ...IDENTITY },
  enabled: true,
  intensity: 2,
  color: [255, 180, 90],
  range: 5,
  ...overrides,
})

const rectLight = (
  overrides: Partial<RectangularTypedLight> = {},
): RectangularTypedLight => ({
  id: 'lamp-panel',
  kind: 'rectangular',
  parentNodeId: null,
  position: { x: 0, y: 1, z: 0 },
  rotation: { ...IDENTITY },
  enabled: true,
  intensity: 1.5,
  color: [200, 220, 255],
  width: 2,
  height: 1,
  range: 8,
  ...overrides,
})

const directionalLight = (
  overrides: Partial<DirectionalTypedLight> = {},
): DirectionalTypedLight => ({
  id: 'lamp-sun',
  kind: 'directional',
  parentNodeId: null,
  position: { x: 0, y: 0, z: 0 },
  rotation: { ...IDENTITY },
  enabled: true,
  intensity: 1,
  color: [255, 255, 255],
  ...overrides,
})

function lane(
  targetKind: PropertyLane['targetKind'],
  targetId: string,
  property: string,
  keys: PropertyLane['keys'],
): PropertyLane {
  return { targetKind, targetId, property, keys }
}

function clipWith(
  overrides: Partial<AnimationClip> = {},
): AnimationClip {
  return {
    id: 'clip-lights',
    name: 'Lights',
    endFrame: 24,
    loop: false,
    tracks: [],
    ...overrides,
  }
}

function expectVecClose(actual: Vec3 | null, expected: Vec3, digits = 6): void {
  expect(actual).not.toBeNull()
  expect(actual!.x).toBeCloseTo(expected.x, digits)
  expect(actual!.y).toBeCloseTo(expected.y, digits)
  expect(actual!.z).toBeCloseTo(expected.z, digits)
}

function expectUnit(actual: Vec3 | null): void {
  expect(actual).not.toBeNull()
  expect(Math.hypot(actual!.x, actual!.y, actual!.z)).toBeCloseTo(1, 9)
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child)
    }
    Object.freeze(value)
  }
  return value
}

function forwardOf(rotation: Quaternion): [number, number, number] {
  const q = new THREE.Quaternion(rotation.x, rotation.y, rotation.z, rotation.w)
  const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(q)
  return [forward.x, forward.y, forward.z]
}

function entryById(
  entries: readonly EvaluatedTypedLight[],
  id: string,
): EvaluatedTypedLight {
  const entry = entries.find((candidate) => candidate.id === id)
  if (entry === undefined) throw new Error(`missing evaluated light ${id}`)
  return entry
}

/**
 * Outer group with nonuniform scale (3,1,2); inner pod group rotates
 * and travels. The spot sits in pod space pointing along pod +X, so the
 * full-matrix direction would be sheared by the outer scale while the
 * orientation-chain direction stays a pure rotation.
 */
function podFixture(lights: readonly TypedLightRecord[]) {
  const outer = groupWith('grp-outer', { scale: { x: 3, y: 1, z: 2 } })
  const pod = groupWith('grp-pod', { parentGroupId: 'grp-outer' })
  const document = createProject({
    id: 'proj-pod',
    name: 'Pod',
    groups: [outer, pod],
    parts: [],
    lights: [...lights],
  })
  const podKeys: PoseKey[] = [
    {
      frame: 0,
      position: { x: 0, y: 0, z: 0 },
      rotation: rotY(0),
      scale: { x: 1, y: 1, z: 1 },
    },
    {
      frame: 24,
      position: { x: 8, y: 0, z: 0 },
      rotation: rotY(45),
      scale: { x: 1, y: 1, z: 1 },
    },
  ]
  const clip = clipWith({ tracks: [{ nodeId: 'grp-pod', keys: podKeys }] })
  return { document, clip }
}

describe('R02 lane registration', () => {
  it('registers light and project descriptors additively', () => {
    expect(
      propertyDescriptorFor('light', 'intensity', LIGHT_PROPERTY_REGISTRY),
    ).toMatchObject({ valueKind: 'scalar', interpolation: 'linear', min: 0 })
    expect(
      propertyDescriptorFor('light', 'visible', LIGHT_PROPERTY_REGISTRY),
    ).toMatchObject({ valueKind: 'boolean', interpolation: 'stepped' })
    expect(
      propertyDescriptorFor('light', 'color', LIGHT_PROPERTY_REGISTRY),
    ).toMatchObject({ valueKind: 'rgb', rgbEncoding: 'srgb', min: 0, max: 1 })
    expect(
      propertyDescriptorFor('project', 'exposure', LIGHT_PROPERTY_REGISTRY),
    ).toMatchObject({ valueKind: 'scalar', singleton: true })
    expect(
      propertyDescriptorFor('project', 'glow', LIGHT_PROPERTY_REGISTRY),
    ).toMatchObject({ valueKind: 'boolean', interpolation: 'stepped', singleton: true })

    // Built-in registry untouched: still exactly the five M02 descriptors.
    expect(PROPERTY_LANE_REGISTRY.size).toBe(5)
    expect(propertyDescriptorFor('light', 'intensity')).toBeUndefined()
    expect(() =>
      createPropertyRegistry(LIGHT_EVALUATION_PROPERTY_DESCRIPTORS),
    ).not.toThrow()
    expect(() =>
      createPropertyRegistry([
        LIGHT_EVALUATION_PROPERTY_DESCRIPTORS[0]!,
        LIGHT_EVALUATION_PROPERTY_DESCRIPTORS[0]!,
      ]),
    ).toThrow(/Duplicate property descriptor/)
  })

  it('resolves light lanes only with the R02 registry and a light target check', () => {
    const document = createProject({
      lights: [spotLight()],
    })
    const clip = clipWith({
      propertyTracks: [
        lane('light', 'lamp-spot', 'intensity', [
          { frame: 0, value: 0 },
          { frame: 24, value: 4 },
        ]),
      ],
    })
    const resolved = resolvePropertyTracks(document, clip, {
      registry: LIGHT_PROPERTY_REGISTRY,
      targetExists: (kind, id) => kind === 'light' && id === 'lamp-spot',
    })
    expect(resolved).toHaveLength(1)
    expect(() =>
      resolvePropertyTracks(document, clip, { registry: LIGHT_PROPERTY_REGISTRY }),
    ).toThrow(/unknown light target "lamp-spot"/)
    expect(() => resolvePropertyTracks(document, clip)).toThrow(
      /unregistered property "intensity"/,
    )
  })
})

describe('moving pod under rotated nonuniform scale', () => {
  it('travels the socket by the full parent matrix but keeps range/cone undistorted', () => {
    const spot = spotLight({
      id: 'lamp-pod-spot',
      parentNodeId: 'grp-pod',
      position: { x: 1, y: 0, z: 0 },
      rotation: rotY(-90), // local forward -Z becomes pod-space +X
      range: 6,
      innerAngleDegrees: 10,
      outerAngleDegrees: 35,
    })
    const rect = rectLight({
      id: 'lamp-pod-panel',
      parentNodeId: 'grp-pod',
      position: { x: 0, y: 1, z: 0 },
      width: 2,
      height: 1,
      range: 8,
    })
    const { document, clip } = podFixture([spot, rect])

    const atStart = entryById(
      evaluateClipLightRig(document, clip, 0).lights,
      'lamp-pod-spot',
    )
    // Socket only: outer scale (3,1,2) applied to pod-local (1,0,0).
    expectVecClose(atStart.worldPosition, { x: 3, y: 0, z: 0 })

    const rig = evaluateClipLightRig(document, clip, 24)
    const entry = entryById(rig.lights, 'lamp-pod-spot')
    // Full parent matrix: (3,1,2) * ((8,0,0) + Ry45*(1,0,0))
    // = (3*8.7071, 0, 2*-0.7071) = (26.1213, 0, -1.4142).
    expectVecClose(entry.worldPosition, { x: 26.12132, y: 0, z: -1.414214 })
    // Orientation chain: Ry45 * (+X) — a pure rotation. Routing the
    // direction through the full matrix would shear it to ~(0.832,0,-0.555).
    expectVecClose(entry.direction, { x: Math.SQRT1_2, y: 0, z: -Math.SQRT1_2 })
    expectUnit(entry.direction)
    expect(entry.direction!.x).not.toBeCloseTo(0.83205, 3)
    // Range/cone are scale-independent authored/sampled values.
    expect(entry.record.kind).toBe('spot')
    if (entry.record.kind === 'spot') {
      expect(entry.record.range).toBe(6)
      expect(entry.record.innerAngleDegrees).toBe(10)
      expect(entry.record.outerAngleDegrees).toBe(35)
    }
    expect(entry.parentInverseMatrix).not.toBeNull()
    expect(rig.diagnostics).toEqual([])

    const panel = entryById(rig.lights, 'lamp-pod-panel')
    expect(panel.record.kind).toBe('rectangular')
    if (panel.record.kind === 'rectangular') {
      expect(panel.record.width).toBe(2)
      expect(panel.record.height).toBe(1)
      expect(panel.record.range).toBe(8)
    }
    // Rectangle axes are unit vectors from the orientation chain.
    expectVecClose(panel.right, { x: Math.SQRT1_2, y: 0, z: -Math.SQRT1_2 })
    expectVecClose(panel.up, { x: 0, y: 1, z: 0 })
    expectVecClose(panel.direction, { x: -Math.SQRT1_2, y: 0, z: -Math.SQRT1_2 })
    expectUnit(panel.right)
    expectUnit(panel.up)
    expectUnit(panel.direction)
  })

  it('is deterministic for paused and reverse seeks', () => {
    const { document, clip } = podFixture([
      spotLight({
        id: 'lamp-pod-spot',
        parentNodeId: 'grp-pod',
        position: { x: 1, y: 0, z: 0 },
        rotation: rotY(-90),
      }),
    ])
    const direct = evaluateClipLightRig(document, clip, 12)
    // Wander away and come back: reverse seek, pause, replay.
    evaluateClipLightRig(document, clip, 24)
    evaluateClipLightRig(document, clip, 0)
    const afterReverse = evaluateClipLightRig(document, clip, 12)
    const pausedRepeat = evaluateClipLightRig(document, clip, 12)
    expect(afterReverse).toEqual(direct)
    expect(pausedRepeat).toEqual(direct)
    expect(direct.frame).toBe(12)
  })

  it('evaluates rest pose when no clip is supplied', () => {
    const { document } = podFixture([
      spotLight({ parentNodeId: 'grp-pod', position: { x: 1, y: 0, z: 0 } }),
    ])
    const rig = evaluateLightRig(document)
    expect(rig.frame).toBeNull()
    expectVecClose(rig.lights[0]!.worldPosition, { x: 3, y: 0, z: 0 })
  })

  it('consumes pre-sampled pose + overlay identically to the clip path', () => {
    const { document, clip } = podFixture([
      spotLight({ parentNodeId: 'grp-pod', position: { x: 1, y: 0, z: 0 } }),
    ])
    const clipWithLanes: AnimationClip = {
      ...clip,
      propertyTracks: [
        lane('light', 'lamp-spot', 'intensity', [
          { frame: 0, value: 0 },
          { frame: 24, value: 4 },
        ]),
      ],
    }
    const poses = sampleClipPose(
      resolveClipTracks(document, clipWithLanes),
      12,
    )
    const tracks = resolvePropertyTracks(document, clipWithLanes, {
      registry: LIGHT_PROPERTY_REGISTRY,
      targetExists: (kind, id) => kind === 'light' && id === 'lamp-spot',
    })
    const overlay: SampledPropertyOverlay = samplePropertyTracks(tracks, 12)
    const viaCore = evaluateLightRig(document, {
      frame: 12,
      poseOverrides: poses,
      propertyOverlay: overlay,
    })
    const viaClip = evaluateClipLightRig(document, clipWithLanes, 12)
    expect(viaCore).toEqual(viaClip)
  })
})

describe('stepped startup gating', () => {
  it('contributes zero before the activation key and lights at the key frame', () => {
    const document = createProject({ lights: [spotLight({ intensity: 3 })] })
    const clip = clipWith({
      propertyTracks: [
        lane('light', 'lamp-spot', 'visible', [
          { frame: 0, value: false },
          { frame: 12, value: true },
        ]),
      ],
    })

    for (const frame of [0, 6, 11]) {
      const rig = evaluateClipLightRig(document, clip, frame)
      const entry = rig.lights[0]!
      expect(entry.effectiveEnabled).toBe(false)
      expect(entry.effectiveIntensity).toBe(0)
      expect(entry.localSlotIndex).toBeNull()
      expect(entry.record.enabled).toBe(false)
      // Authored values preserved separately from the sampled gate.
      expect(entry.authored.enabled).toBe(true)
      expect(entry.authored.intensity).toBe(3)
      expect(rig.slottedLocals).toEqual([])
    }

    const on = evaluateClipLightRig(document, clip, 12)
    expect(on.lights[0]!.effectiveEnabled).toBe(true)
    expect(on.lights[0]!.effectiveIntensity).toBe(3)
    expect(on.lights[0]!.localSlotIndex).toBe(0)
    expect(on.slottedLocals).toHaveLength(1)
  })

  it('folds parent-chain node visibility into the light', () => {
    const { document } = podFixture([
      spotLight({ parentNodeId: 'grp-pod' }),
    ])
    const clip = clipWith({
      propertyTracks: [
        lane('node', 'grp-pod', 'visible', [
          { frame: 0, value: false },
          { frame: 12, value: true },
        ]),
      ],
    })
    const hidden = evaluateClipLightRig(document, clip, 6)
    expect(hidden.lights[0]!.visible).toBe(false)
    expect(hidden.lights[0]!.effectiveEnabled).toBe(false)
    expect(hidden.lights[0]!.localSlotIndex).toBeNull()

    const shown = evaluateClipLightRig(document, clip, 12)
    expect(shown.lights[0]!.effectiveEnabled).toBe(true)

    const unlinked = evaluateClipLightRig(document, clip, 6, {
      inheritParentVisibility: false,
    })
    expect(unlinked.lights[0]!.effectiveEnabled).toBe(true)
  })
})

describe('animated typed fields', () => {
  it('samples intensity, colour (linear-light), range, angles and shadow', () => {
    const document = createProject({
      lights: [
        spotLight({
          intensity: 9,
          color: [10, 20, 30],
          range: 99,
          innerAngleDegrees: 1,
          outerAngleDegrees: 80,
          shadowWeight: 0.1,
        }),
      ],
    })
    const clip = clipWith({
      propertyTracks: [
        lane('light', 'lamp-spot', 'intensity', [
          { frame: 0, value: 0 },
          { frame: 24, value: 4 },
        ]),
        lane('light', 'lamp-spot', 'color', [
          { frame: 0, value: [1, 0, 0] },
          { frame: 24, value: [0, 0, 1] },
        ]),
        lane('light', 'lamp-spot', 'range', [
          { frame: 0, value: 4 },
          { frame: 24, value: 8 },
        ]),
        lane('light', 'lamp-spot', 'innerAngleDegrees', [
          { frame: 0, value: 5 },
          { frame: 24, value: 15 },
        ]),
        lane('light', 'lamp-spot', 'outerAngleDegrees', [
          { frame: 0, value: 15 },
          { frame: 24, value: 25 },
        ]),
        lane('light', 'lamp-spot', 'shadowWeight', [
          { frame: 0, value: 0 },
          { frame: 24, value: 1 },
        ]),
      ],
    })
    const entry = evaluateClipLightRig(document, clip, 12).lights[0]!
    expect(entry.record.intensity).toBe(2)
    if (entry.record.kind === 'spot') {
      expect(entry.record.range).toBe(6)
      expect(entry.record.innerAngleDegrees).toBe(10)
      expect(entry.record.outerAngleDegrees).toBe(20)
    }
    expect(entry.record.shadowWeight).toBe(0.5)
    // sRGB red→blue midpoint interpolates in linear light: both
    // surviving channels land near sRGB 0.735 → byte ~188.
    expect(Math.abs(entry.record.color[0] - 188)).toBeLessThanOrEqual(1)
    expect(entry.record.color[1]).toBe(0)
    expect(Math.abs(entry.record.color[2] - 188)).toBeLessThanOrEqual(1)
    // Byte quantization: 188/255 in sRGB is linear ~0.503, not exact 0.5.
    expect(entry.colorLinear[0]).toBeCloseTo(0.5, 2)
    expect(entry.colorLinear[2]).toBeCloseTo(0.5, 2)
    // Authored record untouched by the sampled overrides.
    expect(entry.authored.intensity).toBe(9)
    expect(entry.authored.color).toEqual([10, 20, 30])
  })

  it('clamps a crossed inner/outer pair and reports it', () => {
    const document = createProject({
      lights: [spotLight({ innerAngleDegrees: 25, outerAngleDegrees: 20 })],
    })
    const rig = evaluateLightRig(document)
    const entry = rig.lights[0]!
    expect(entry.record.kind).toBe('spot')
    if (entry.record.kind === 'spot') {
      expect(entry.record.innerAngleDegrees).toBe(20)
      expect(entry.record.outerAngleDegrees).toBe(20)
    }
    expect(rig.diagnostics.map((d) => d.code)).toContain('spot-angle-order')
  })

  it('rejects a zero sampled range with a diagnostic and no slot', () => {
    const document = createProject({ lights: [pointLight()] })
    const overlay: SampledPropertyOverlay = {
      frame: 0,
      values: [
        {
          targetKind: 'light',
          targetId: 'lamp-point',
          property: 'range',
          value: 0,
          overlayDestination: 'lightRange',
        },
      ],
    }
    const rig = evaluateLightRig(document, { frame: 0, propertyOverlay: overlay })
    expect(rig.lights[0]!.localSlotIndex).toBeNull()
    expect(rig.diagnostics.map((d) => d.code)).toContain('invalid-field')
  })
})

describe('aim resolution', () => {
  function aimFixture(extra: Partial<SpotTypedLight> = {}) {
    const aimParent = groupWith('grp-aim-parent', {
      position: { x: 5, y: 0, z: 0 },
      scale: { x: 2, y: 1, z: 1 },
    })
    const target = partWith('part-target', 'grp-aim-parent', { x: 1, y: 0, z: 0 })
    const light = spotLight({
      parentNodeId: null,
      position: { x: 0, y: 0, z: 0 },
      aimTargetNodeId: 'part-target',
      aimOffset: { x: 1, y: 0, z: 0 },
      ...extra,
    })
    const document = createProject({
      groups: [aimParent],
      parts: [target],
      lights: [light],
    })
    return document
  }

  it('aims through the parent-of-target chain including aimOffset', () => {
    const rig = evaluateLightRig(aimFixture())
    const entry = rig.lights[0]!
    // aimParent world (5,0,0)+scale2 * (target local (1,0,0) + offset (1,0,0))
    expectVecClose(entry.aimPoint, { x: 9, y: 0, z: 0 })
    expect(entry.aiming).toBe(true)
    expectVecClose(entry.direction, { x: 1, y: 0, z: 0 })
    expectVecClose(entry.up, { x: 0, y: 1, z: 0 })
    expectVecClose(entry.right, { x: 0, y: 0, z: 1 })
    expectUnit(entry.direction)
    // Un-offset target pivot is what R03 lookups expect.
    expectVecClose(lightRigWorldPosition(rig, 'part-target'), { x: 7, y: 0, z: 0 })
    expect(lightRigWorldMatrix(rig, 'part-target')).not.toBeNull()
    expect(rig.diagnostics).toEqual([])
  })

  it('falls back to free rotation for unresolved and cyclic aims', () => {
    const unresolved = evaluateLightRig(
      aimFixture({ aimTargetNodeId: 'part-gone' }),
    )
    expect(unresolved.lights[0]!.aiming).toBe(false)
    expectVecClose(unresolved.lights[0]!.direction, { x: 0, y: 0, z: -1 })
    expect(
      unresolved.diagnostics.some((d) => d.code === 'unresolved-aim'),
    ).toBe(true)

    const pod = groupWith('grp-pod2')
    const cyclicDoc = createProject({
      groups: [pod],
      lights: [
        spotLight({ parentNodeId: 'grp-pod2', aimTargetNodeId: 'grp-pod2' }),
      ],
    })
    const cyclic = evaluateLightRig(cyclicDoc)
    expect(cyclic.lights[0]!.aiming).toBe(false)
    expect(cyclic.diagnostics.some((d) => d.code === 'cyclic-aim')).toBe(true)
  })
})

describe('diagnostics: unresolved parent, singular transform, unknown targets', () => {
  it('reports a dangling parent and produces no pose or slot', () => {
    const document = createProject({ lights: [pointLight()] })
    document.lights![0]!.parentNodeId = 'part-gone'
    const rig = evaluateLightRig(document)
    const entry = rig.lights[0]!
    expect(entry.worldPosition).toBeNull()
    expect(entry.direction).toBeNull()
    expect(entry.parentWorldMatrix).toBeNull()
    expect(entry.localSlotIndex).toBeNull()
    expect(rig.diagnostics.map((d) => d.code)).toEqual(['unresolved-parent'])
    expect(rig.diagnostics[0]!.lightId).toBe('lamp-point')
    expect(rig.diagnostics[0]!.nodeId).toBe('part-gone')
    // Unresolved poses never reach the R03 world-record input either.
    expect(entry.worldPoseResolved).toBe(false)
    expect(worldSpaceLightRecord(entry)).toBeNull()
    expect(rig.worldRecords).toEqual([])
  })

  it('reports a singular parent inverse and withholds the slot', () => {
    const flat = groupWith('grp-flat', { scale: { x: 0, y: 1, z: 1 } })
    const document = createProject({
      groups: [flat],
      lights: [pointLight({ parentNodeId: 'grp-flat' })],
    })
    const rig = evaluateLightRig(document)
    const entry = rig.lights[0]!
    expect(entry.parentInverseMatrix).toBeNull()
    expect(entry.localSlotIndex).toBeNull()
    expect(rig.diagnostics.map((d) => d.code)).toEqual([
      'singular-parent-transform',
    ])

    // F1: the collapsed socket is still computed for inspection, but
    // the light must not leak into worldRecords (the R03 slot input) —
    // a parent-null record at the collapsed finite position would
    // otherwise be slotted downstream.
    expect(entry.worldPosition).not.toBeNull()
    expect(entry.worldPoseResolved).toBe(false)
    expect(worldSpaceLightRecord(entry)).toBeNull()
    expect(rig.worldRecords).toEqual([])
    expect(lightRigWorldMatrix(rig, 'grp-flat')).toBeNull()
    const downstream = resolveTypedLights(rig.worldRecords, {
      legacyPointCount: rig.legacyPointCount,
    })
    expect(downstream.locals).toHaveLength(0)
    expect(downstream.directionals).toHaveLength(0)
  })

  it('still produces world records under non-singular anisotropic ancestry', () => {
    const stretched = groupWith('grp-stretched', {
      scale: { x: 3, y: 0.5, z: 2 },
      rotation: rotY(30),
    })
    const document = createProject({
      groups: [stretched],
      lights: [pointLight({ parentNodeId: 'grp-stretched' })],
    })
    const rig = evaluateLightRig(document)
    const entry = rig.lights[0]!
    expect(entry.worldPoseResolved).toBe(true)
    expect(worldSpaceLightRecord(entry)).not.toBeNull()
    expect(rig.worldRecords).toHaveLength(1)
    expect(rig.worldRecords[0]!.id).toBe('lamp-point')
    const downstream = resolveTypedLights(rig.worldRecords, {
      legacyPointCount: rig.legacyPointCount,
    })
    expect(downstream.locals).toHaveLength(1)
  })

  it('drops the world record when an animated scale key reaches zero', () => {
    const pod = groupWith('grp-shrink')
    const document = createProject({
      groups: [pod],
      lights: [pointLight({ parentNodeId: 'grp-shrink' })],
    })
    const clip = clipWith({
      tracks: [
        {
          nodeId: 'grp-shrink',
          keys: [
            {
              frame: 0,
              position: { x: 0, y: 0, z: 0 },
              rotation: { ...IDENTITY },
              scale: { x: 1, y: 1, z: 1 },
            },
            {
              frame: 24,
              position: { x: 0, y: 0, z: 0 },
              rotation: { ...IDENTITY },
              scale: { x: 0, y: 1, z: 1 },
            },
          ],
        },
      ],
    })
    const alive = evaluateClipLightRig(document, clip, 0)
    expect(alive.lights[0]!.worldPoseResolved).toBe(true)
    expect(alive.worldRecords).toHaveLength(1)

    const collapsed = evaluateClipLightRig(document, clip, 24)
    expect(collapsed.lights[0]!.worldPoseResolved).toBe(false)
    expect(collapsed.lights[0]!.localSlotIndex).toBeNull()
    expect(worldSpaceLightRecord(collapsed.lights[0]!)).toBeNull()
    expect(collapsed.worldRecords).toEqual([])
    expect(collapsed.diagnostics.map((d) => d.code)).toContain(
      'singular-parent-transform',
    )
    const downstream = resolveTypedLights(collapsed.worldRecords, {
      legacyPointCount: collapsed.legacyPointCount,
    })
    expect(downstream.locals).toHaveLength(0)
  })

  it('reports overlay entries for unknown light targets', () => {
    const document = createProject({ lights: [pointLight()] })
    const overlay: SampledPropertyOverlay = {
      frame: 3,
      values: [
        {
          targetKind: 'light',
          targetId: 'ghost',
          property: 'intensity',
          value: 5,
          overlayDestination: 'lightIntensity',
        },
      ],
    }
    const rig = evaluateLightRig(document, { propertyOverlay: overlay })
    expect(rig.diagnostics.map((d) => d.code)).toContain('unresolved-target')
    expect(rig.frame).toBe(3)
  })
})

describe('slot accounting (R01 budget rule, evaluated)', () => {
  it('counts legacy points first and reports local overflow', () => {
    const presentation: ProjectPresentation = {
      pointLights: Array.from({ length: 7 }, (_, index) => ({
        id: `legacy-${index}`,
        color: [255, 255, 255] as [number, number, number],
        position: { x: index, y: 0, z: 0 },
        intensity: 1,
        range: 4,
      })),
    }
    const document = createProject({
      presentation,
      lights: [
        pointLight({ id: 'lamp-a' }),
        pointLight({ id: 'lamp-b' }),
        pointLight({ id: 'lamp-off', enabled: false }),
      ],
    })
    const rig = evaluateLightRig(document)
    expect(rig.legacyPointCount).toBe(7)
    expect(entryById(rig.lights, 'lamp-a').localSlotIndex).toBe(7)
    expect(entryById(rig.lights, 'lamp-b').localSlotIndex).toBeNull()
    expect(entryById(rig.lights, 'lamp-off').localSlotIndex).toBeNull()
    expect(rig.localSlotsUsed).toBe(8)
    expect(rig.localSlotCapacity).toBe(8)
    expect(rig.diagnostics.map((d) => d.code)).toEqual(['local-slot-overflow'])
    expect(rig.diagnostics[0]!.lightId).toBe('lamp-b')
  })

  it('bounds the directional pool without consuming local slots', () => {
    const lights = Array.from({ length: 5 }, (_, index) =>
      directionalLight({ id: `sun-${index}` }),
    )
    const document = createProject({ lights })
    const rig = evaluateLightRig(document)
    expect(rig.directionalSlotsUsed).toBe(4)
    expect(rig.directionalSlotCapacity).toBe(4)
    expect(entryById(rig.lights, 'sun-4').directionalSlotIndex).toBeNull()
    expect(rig.diagnostics.map((d) => d.code)).toEqual([
      'directional-slot-overflow',
    ])
    expect(rig.localSlotsUsed).toBe(0)
    expect(rig.slottedDirectionals).toHaveLength(4)
  })
})

describe('global illumination and legacy presentation', () => {
  const legacyPresentation: ProjectPresentation = {
    ambient: { color: [10, 20, 30], intensity: 0.5 },
    directional: {
      color: [200, 210, 220],
      intensity: 2,
      direction: { x: 1, y: 2, z: 3 },
    },
    glow: true,
    ditheredLighting: false,
    grain: { cellPx: 2, strength: 0.25, bands: 4 },
    pointLights: [
      {
        id: 'legacy-0',
        color: [255, 255, 255],
        position: { x: 0, y: 0, z: 0 },
        intensity: 1,
        range: 4,
      },
    ],
  }

  it('leaves legacy presentation unchanged with no typed lights or clip', () => {
    const document = createProject({ presentation: legacyPresentation })
    const rig = evaluateLightRig(document)
    expect(rig.lights).toEqual([])
    expect(rig.diagnostics).toEqual([])
    expect(rig.globals.presentation).toEqual(legacyPresentation)
    expect(rig.globals.ambientColor).toEqual([10, 20, 30])
    expect(rig.globals.ambientIntensity).toBe(0.5)
    expect(rig.globals.directionalColor).toEqual([200, 210, 220])
    expect(rig.globals.directionalIntensity).toBe(2)
    expect(rig.globals.directionalDirection).toEqual({ x: 1, y: 2, z: 3 })
    expect(rig.globals.exposure).toBe(1)
    expect(rig.globals.glow).toBe(true)
    expect(rig.globals.ditheredLighting).toBe(false)
    expect(rig.globals.grain).toEqual({ cellPx: 2, strength: 0.25, bands: 4 })
    expect(rig.legacyPointCount).toBe(1)

    const viaClip = evaluateClipLightRig(document, clipWith(), 5)
    expect(viaClip.globals.presentation).toEqual(legacyPresentation)
    expect(viaClip.lights).toEqual([])
  })

  it('resolves legacy defaults when presentation is absent', () => {
    const rig = evaluateLightRig(createProject())
    expect(rig.globals.ambientIntensity).toBe(0)
    expect(rig.globals.directionalIntensity).toBe(1)
    expect(rig.globals.directionalDirection).toBeNull()
    expect(rig.globals.exposure).toBe(1)
    expect(rig.globals.glow).toBe(false)
    expect(rig.globals.ditheredLighting).toBe(true)
    expect(rig.globals.grain).toBeNull()
    expect(rig.globals.presentation).toBeUndefined()
  })

  it('samples ambient, directional, exposure, glow and grain lanes', () => {
    const document = createProject({
      presentation: {
        ambient: { color: [255, 0, 0], intensity: 1 },
        directional: {
          color: [255, 255, 255],
          intensity: 1,
          direction: { x: 0, y: 1, z: 0 },
        },
        grain: { cellPx: 2, strength: 0.25, bands: 4 },
      },
    })
    const clip = clipWith({
      propertyTracks: [
        lane('project', 'project', 'ambientIntensity', [
          { frame: 0, value: 0 },
          { frame: 24, value: 2 },
        ]),
        lane('project', 'project', 'ambientColor', [
          { frame: 0, value: [1, 0, 0] },
          { frame: 24, value: [0, 1, 0] },
        ]),
        lane('project', 'project', 'exposure', [
          { frame: 0, value: 1 },
          { frame: 24, value: 2 },
        ]),
        lane('project', 'project', 'glow', [
          { frame: 0, value: false },
          { frame: 12, value: true },
        ]),
        lane('project', 'project', 'grainStrength', [
          { frame: 0, value: 0.25 },
          { frame: 24, value: 0.75 },
        ]),
        lane('project', 'project', 'directionalIntensity', [
          { frame: 0, value: 3 },
        ]),
      ],
    })

    const early = evaluateClipLightRig(document, clip, 6)
    expect(early.globals.glow).toBe(false)
    expect(early.globals.exposure).toBe(1.25)

    const rig = evaluateClipLightRig(document, clip, 12)
    expect(rig.globals.ambientIntensity).toBe(1)
    expect(rig.globals.exposure).toBe(1.5)
    expect(rig.globals.glow).toBe(true)
    expect(rig.globals.grainStrength).toBe(0.5)
    expect(rig.globals.grain).toEqual({ cellPx: 2, strength: 0.5, bands: 4 })
    expect(rig.globals.directionalIntensity).toBe(3)
    expect(Math.abs(rig.globals.ambientColor[0]! - 188)).toBeLessThanOrEqual(1)
    expect(Math.abs(rig.globals.ambientColor[1]! - 188)).toBeLessThanOrEqual(1)
    // Document fields that exist are overridden in the presentation clone.
    expect(rig.globals.presentation?.ambient?.intensity).toBe(1)
    expect(rig.globals.presentation?.directional?.intensity).toBe(3)
    expect(rig.globals.presentation?.grain?.strength).toBe(0.5)
    expect(rig.globals.presentation?.glow).toBe(true)
  })
})

describe('purity', () => {
  it('never mutates a deep-frozen document or clip', () => {
    const { document, clip } = podFixture([
      spotLight({ parentNodeId: 'grp-pod', position: { x: 1, y: 0, z: 0 } }),
    ])
    document.presentation = {
      ambient: { color: [1, 2, 3], intensity: 0.25 },
      glow: true,
    }
    const animated: AnimationClip = {
      ...clip,
      propertyTracks: [
        lane('light', 'lamp-spot', 'intensity', [
          { frame: 0, value: 0 },
          { frame: 24, value: 4 },
        ]),
        lane('project', 'project', 'exposure', [{ frame: 0, value: 2 }]),
      ],
    }
    const documentSnapshot = JSON.stringify(document)
    const clipSnapshot = JSON.stringify(animated)
    deepFreeze(document)
    deepFreeze(animated)

    for (const frame of [0, 6, 12, 24]) {
      expect(() => evaluateClipLightRig(document, animated, frame)).not.toThrow()
    }
    expect(() => evaluateLightRig(document)).not.toThrow()
    expect(JSON.stringify(document)).toBe(documentSnapshot)
    expect(JSON.stringify(animated)).toBe(clipSnapshot)
  })
})

describe('orthonormal basis invariants (R03 review)', () => {
  const dotVec = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z
  const plainQuat = (q: THREE.Quaternion): Quaternion => ({
    x: q.x,
    y: q.y,
    z: q.z,
    w: q.w,
  })
  const axisAngle = (axis: Vec3, degrees: number): THREE.Quaternion =>
    new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(axis.x, axis.y, axis.z),
      (degrees * Math.PI) / 180,
    )

  it('re-orthonormalizes right/up for an aimed rectangle', () => {
    const target = partWith('part-corner', null, { x: 10, y: 5, z: 0 })
    const document = createProject({
      parts: [target],
      lights: [
        rectLight({
          id: 'lamp-aimed-panel',
          parentNodeId: null,
          position: { x: 0, y: 0, z: 0 },
          rotation: { ...IDENTITY },
          aimTargetNodeId: 'part-corner',
        }),
      ],
    })
    const rig = evaluateLightRig(document)
    const entry = rig.lights[0]!
    expect(entry.aiming).toBe(true)
    // Aim replaces the free forward; the rectangle normal must be
    // perpendicular to its plane axes, not the stale free rotation's.
    expect(Math.abs(dotVec(entry.direction!, entry.right!))).toBeLessThan(1e-9)
    expect(Math.abs(dotVec(entry.direction!, entry.up!))).toBeLessThan(1e-9)
    expect(Math.abs(dotVec(entry.right!, entry.up!))).toBeLessThan(1e-9)
    expectUnit(entry.direction)
    expectUnit(entry.right)
    expectUnit(entry.up)
    expectVecClose(entry.direction, { x: 0.894427, y: 0.447214, z: 0 })
    expectVecClose(entry.right, { x: 0, y: 0, z: 1 })
    expectVecClose(entry.up, { x: -0.447214, y: 0.894427, z: 0 })

    // The world record handed to R03 carries the same orthonormal basis.
    const record = rig.worldRecords[0]!
    const q = new THREE.Quaternion(
      record.rotation.x,
      record.rotation.y,
      record.rotation.z,
      record.rotation.w,
    )
    const recordForward = new THREE.Vector3(0, 0, -1).applyQuaternion(q)
    const recordRight = new THREE.Vector3(1, 0, 0).applyQuaternion(q)
    expect(recordForward.dot(recordRight)).toBeCloseTo(0, 9)
    expect(recordForward.x).toBeCloseTo(entry.direction!.x, 9)
    expect(recordForward.y).toBeCloseTo(entry.direction!.y, 9)
    expect(recordForward.z).toBeCloseTo(entry.direction!.z, 9)
    expect(recordRight.z).toBeCloseTo(1, 9)
  })

  it('keeps an orthonormal basis under arbitrary rotation and anisotropic scale', () => {
    const qOuter = axisAngle({ x: 0, y: 1, z: 0 }, 30).multiply(
      axisAngle({ x: 1, y: 0, z: 0 }, 20),
    )
    const qPodEnd = axisAngle({ x: 0, y: 0, z: 1 }, 40).multiply(
      axisAngle({ x: 0, y: 1, z: 0 }, -15),
    )
    const qLight = axisAngle({ x: 1, y: 0, z: 0 }, 25)
    const outer = groupWith('grp-arb-outer', {
      position: { x: 1, y: 2, z: 3 },
      rotation: plainQuat(qOuter),
      scale: { x: 3, y: 0.5, z: 2 },
    })
    const pod = groupWith('grp-arb-pod', { parentGroupId: 'grp-arb-outer' })
    const light = rectLight({
      id: 'lamp-arb-panel',
      parentNodeId: 'grp-arb-pod',
      position: { x: 0.5, y: 0, z: 0 },
      rotation: plainQuat(qLight),
      width: 2.5,
      height: 0.75,
      range: 7,
    })
    const document = createProject({
      groups: [outer, pod],
      parts: [],
      lights: [light],
    })
    const clip = clipWith({
      tracks: [
        {
          nodeId: 'grp-arb-pod',
          keys: [
            {
              frame: 0,
              position: { x: 0, y: 0, z: 0 },
              rotation: { ...IDENTITY },
              scale: { x: 1, y: 1, z: 1 },
            },
            {
              frame: 24,
              position: { x: 2, y: 0, z: 1 },
              rotation: plainQuat(qPodEnd),
              scale: { x: 1, y: 2, z: 1 },
            },
          ],
        },
      ],
    })

    const rig = evaluateClipLightRig(document, clip, 24)
    const entry = rig.lights[0]!
    expect(rig.diagnostics).toEqual([])

    // Pairwise orthogonality + unit length through arbitrary rotation
    // composed with anisotropic scale on multiple ancestors — not just
    // an axis-permuting turn.
    expect(Math.abs(dotVec(entry.direction!, entry.right!))).toBeLessThan(1e-9)
    expect(Math.abs(dotVec(entry.direction!, entry.up!))).toBeLessThan(1e-9)
    expect(Math.abs(dotVec(entry.right!, entry.up!))).toBeLessThan(1e-9)
    expectUnit(entry.direction)
    expectUnit(entry.right)
    expectUnit(entry.up)

    // Exact chain expectation: outer * pod * light quaternions.
    const expected = qOuter.clone().multiply(qPodEnd).multiply(qLight)
    const expectedDirection = new THREE.Vector3(0, 0, -1).applyQuaternion(expected)
    const expectedRight = new THREE.Vector3(1, 0, 0).applyQuaternion(expected)
    const expectedUp = new THREE.Vector3(0, 1, 0).applyQuaternion(expected)
    expectVecClose(entry.direction, {
      x: expectedDirection.x,
      y: expectedDirection.y,
      z: expectedDirection.z,
    })
    expectVecClose(entry.right, {
      x: expectedRight.x,
      y: expectedRight.y,
      z: expectedRight.z,
    })
    expectVecClose(entry.up, {
      x: expectedUp.x,
      y: expectedUp.y,
      z: expectedUp.z,
    })

    // Socket position still rides the full parent matrix (shared helper).
    const poses = sampleClipPose(resolveClipTracks(document, clip), 24)
    const podNode = document.groups.find((group) => group.id === 'grp-arb-pod')!
    const expectedSocket = new THREE.Vector3(0.5, 0, 0).applyMatrix4(
      createNodeWorldMatrix(podNode, document, poses),
    )
    expectVecClose(entry.worldPosition, {
      x: expectedSocket.x,
      y: expectedSocket.y,
      z: expectedSocket.z,
    })

    // Emitter dimensions/range untouched by ancestor anisotropic scale.
    if (entry.record.kind === 'rectangular') {
      expect(entry.record.width).toBe(2.5)
      expect(entry.record.height).toBe(0.75)
      expect(entry.record.range).toBe(7)
    } else {
      throw new Error('expected rectangular record')
    }
  })
})

describe('R03 handoff', () => {
  it('feeds effective records and world lookups into the R03 slot resolver', () => {
    const { document, clip } = podFixture([
      spotLight({
        id: 'lamp-pod-spot',
        parentNodeId: 'grp-pod',
        position: { x: 1, y: 0, z: 0 },
        rotation: rotY(-90),
      }),
    ])
    const rig = evaluateClipLightRig(document, clip, 24)
    // World records carry the orientation-chain direction verbatim.
    // (The local-records + parent-matrix lookup path re-derives the
    // direction through the parent 3x3 and shears it in this fixture.)
    const worldForward = forwardOf(rig.worldRecords[0]!.rotation)
    expect(worldForward[0]).toBeCloseTo(Math.SQRT1_2, 6)
    expect(worldForward[1]).toBeCloseTo(0, 6)
    expect(worldForward[2]).toBeCloseTo(-Math.SQRT1_2, 6)
    const resolved = resolveTypedLights(rig.worldRecords, {
      legacyPointCount: rig.legacyPointCount,
      worldMatrixForNodeId: (nodeId) => lightRigWorldMatrix(rig, nodeId),
      worldPositionForNodeId: (nodeId) => lightRigWorldPosition(rig, nodeId),
    })
    expect(resolved.locals).toHaveLength(1)
    expect(resolved.report.slottedLocalCount).toBe(1)
    const local = resolved.locals[0]!
    expect(local.position[0]).toBeCloseTo(26.12132, 4)
    expect(local.position[2]).toBeCloseTo(-1.414214, 4)
    expect(local.direction[0]).toBeCloseTo(Math.SQRT1_2, 6)
    expect(local.direction[2]).toBeCloseTo(-Math.SQRT1_2, 6)
    expect(local.range).toBe(6)

    // Before a stepped activation the R03 resolver sees a disabled record.
    const gated = createProject({
      lights: [spotLight({ parentNodeId: null })],
    })
    const gatedClip = clipWith({
      propertyTracks: [
        lane('light', 'lamp-spot', 'visible', [
          { frame: 0, value: false },
          { frame: 12, value: true },
        ]),
      ],
    })
    const dark = evaluateClipLightRig(gated, gatedClip, 6)
    const darkResolved = resolveTypedLights(dark.worldRecords, {
      legacyPointCount: dark.legacyPointCount,
    })
    expect(darkResolved.locals).toHaveLength(0)
    expect(darkResolved.report.disabledCount).toBe(1)
  })
})
