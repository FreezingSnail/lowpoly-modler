import { describe, expect, it } from 'vitest'
import {
  createGroup, createIdentityTransform, createPart, createProject,
} from '../../src/editor/document.ts'
import { createBoxMesh } from '../../src/editor/primitives.ts'
import { planCinematicDelivery } from '../../src/export/cinematicDeliveryManifest.ts'
import { planRuntimeSequenceBake, toRuntimeBakeSidecar } from '../../src/export/runtimeSequenceBake.ts'
import {
  PUNCTUAL_CHANNEL_SHOT_PROFILE,
  planShotCameraLightExport,
  toShotCameraLightSidecar,
} from '../../src/export/shotCameraLightExport.ts'
import { planPrefabFamilyDelivery } from '../../src/export/prefabFamilyDelivery.ts'
import {
  buildConversionLedger,
  buildUnrealProbeSpec,
  mapCutsToLevelSequence,
  mapDuplicateInstances,
  mapEventsToSequencer,
} from './contract.mjs'

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }
const v = (x, y, z) => ({ x, y, z })
function part(id, name, parentGroupId = null) {
  return createPart({ id, name, parentGroupId, mesh: createBoxMesh({ idPrefix: id }), transform: createIdentityTransform() })
}
function camera(id, name, overrides = {}) {
  return {
    id, name, position: v(0, 1.5, 8), target: v(0, 0.5, 0), up: v(0, 1, 0),
    projection: 'perspective', fovDegrees: 45, ...overrides,
  }
}

function landedDocument() {
  return createProject({
    id: 'project-unreal-parity',
    name: 'Unreal D7 parity fixture',
    groups: [
      createGroup({ id: 'g-source', name: 'ProbeSource', transform: createIdentityTransform() }),
      createGroup({ id: 'g-copy', name: 'ProbeCopy', transform: { ...createIdentityTransform(), position: v(2, 0, 0) } }),
    ],
    parts: [
      part('part-source', 'SourceCube', 'g-source'),
      part('part-copy', 'CopyCube', 'g-copy'),
    ],
    materials: [{ id: 'mat-body', name: 'Body', color: [200, 120, 60, 255], emissive: [0.2, 0.1, 0.05], emissiveStrength: 1.5 }],
    cameras: [
      camera('cam-wide', 'Wide'),
      camera('cam-close', 'Close', { position: v(0, 1, 4), target: v(0, 0.5, 0), fovDegrees: 32 }),
    ],
    clips: [{
      id: 'seq-parity', name: 'Parity', endFrame: 24, fps: 24, loop: false,
      tracks: [{
        nodeId: 'part-source',
        keys: [
          { frame: 0, position: v(0, 0, 0), rotation: { ...IDENTITY } },
          { frame: 24, position: v(0.6, 0.2, 0), rotation: { ...IDENTITY } },
        ],
      }],
      cameraCuts: [{ frame: 0, cameraId: 'cam-wide' }, { frame: 12, cameraId: 'cam-close' }],
      cameraTracks: [
        { cameraId: 'cam-wide', keys: [{ frame: 0, eye: v(0, 1.5, 8), rotation: { ...IDENTITY }, focus: 8, fovDegrees: 45 }] },
        { cameraId: 'cam-close', keys: [{ frame: 12, eye: v(0, 1, 4), rotation: { ...IDENTITY }, focus: 4, fovDegrees: 32 }] },
      ],
      markers: [
        { id: 'm-start', name: 'start', frame: 0 },
        { id: 'm-cut', name: 'cut', frame: 12 },
        { id: 'm-end', name: 'end', frame: 24 },
      ],
    }],
    lights: [
      { id: 'spot-key', kind: 'spot', parentNodeId: null, position: v(2, 3, 2), rotation: { ...IDENTITY }, enabled: true, intensity: 2.5, color: [255, 210, 150], aimTargetNodeId: 'part-source', range: 12, innerAngleDegrees: 12, outerAngleDegrees: 34 },
      { id: 'point-fill', kind: 'point', parentNodeId: null, position: v(-2, 2, 1), rotation: { ...IDENTITY }, enabled: true, intensity: 1.5, color: [120, 160, 255], range: 8 },
      { id: 'area-panel', kind: 'rectangular', parentNodeId: null, position: v(1, 2, -1), rotation: { ...IDENTITY }, enabled: true, intensity: 2, color: [200, 220, 255], width: 1.2, height: 0.6, range: 10 },
    ],
    instanceLinks: [{
      id: 'link-copy', sourceGroupId: 'g-source', copyRootId: 'g-copy',
      nodeIds: { 'g-source': 'g-copy', 'part-source': 'part-copy' },
    }],
  })
}

describe('Unreal D7 contract parity with landed D1–D4 sidecar schemas', () => {
  it('consumes real D1–D4 planners without field mismatch', () => {
    const document = landedDocument()
    const d1 = planCinematicDelivery({
      document,
      profile: PUNCTUAL_CHANNEL_SHOT_PROFILE.d1,
      sequence: { clipId: 'seq-parity' },
    })
    expect(d1.ok).toBe(true)
    expect(d1.cuts).toHaveLength(2)
    expect(d1.events).toHaveLength(3)

    const d2 = planRuntimeSequenceBake({ document, profile: PUNCTUAL_CHANNEL_SHOT_PROFILE.d1, sequence: { clipId: 'seq-parity' } })
    expect(d2.ok).toBe(true)
    const bake = toRuntimeBakeSidecar(d2)

    const d3 = planShotCameraLightExport({
      document,
      profile: PUNCTUAL_CHANNEL_SHOT_PROFILE,
      sequence: { clipId: 'seq-parity' },
      bake: d2,
    })
    expect(d3.ok).toBe(true)
    expect(d3.validation.ok).toBe(true)
    const shot = toShotCameraLightSidecar(d3)

    const d4 = planPrefabFamilyDelivery({
      document,
      families: [{ familyId: 'probe-family', sourceRootId: 'g-source' }],
    })
    expect(d4.ok).toBe(true)
    expect(d4.instances).toHaveLength(2)

    const sidecars = { manifest: d1, bake, shot, prefabs: d4 }
    const cuts = mapCutsToLevelSequence(sidecars)
    const events = mapEventsToSequencer(sidecars)
    const instances = mapDuplicateInstances(sidecars.prefabs)
    const ledger = buildConversionLedger(sidecars)
    const spec = buildUnrealProbeSpec(sidecars, { retimeSeconds: 4 })

    expect(cuts.ok).toBe(true)
    expect(cuts.errors).toEqual([])
    expect(cuts.sections.map((s) => [s.startFrame, s.endFrameExclusive])).toEqual([[0, 12], [12, 24]])
    expect(cuts.sections.map((s) => s.bindingId)).toEqual(['unreal:camera:cam-wide', 'unreal:camera:cam-close'])
    expect(events.ok).toBe(true)
    expect(events.errors).toEqual([])
    expect(events.keys.map((k) => k.eventId)).toEqual(['seq-parity:m-start', 'seq-parity:m-cut', 'seq-parity:m-end'])
    expect(events.keys.map((k) => k.outputFrame)).toEqual([0, 12, 24])
    expect(events.keys[2].terminalHoldOwner).toBe(true)
    expect(instances.ok).toBe(true)
    expect(instances.duplicates[0].instanceCount).toBe(2)
    expect(spec.contractOk).toBe(true)
    expect(spec.retimeFramesAtOutputRate).toBe(96)
    expect(ledger.exclusions.unsupportedLights.map((l) => l.sourceId)).toEqual(['area-panel'])
    expect(ledger.length.factor).toBe(100)
    expect(ledger.warnings.some((w) => w.includes('targetDistanceUnit is metres'))).toBe(true)
  })
})
