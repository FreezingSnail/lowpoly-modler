import { describe, expect, it } from 'vitest'
import {
  UNREAL_CANDIDATE_CONVENTION,
  UNREAL_PROBE_CONTRACT_VERSION,
  UNREAL_UNITS_PER_METRE,
  buildConversionLedger,
  buildUnrealProbeSpec,
  cameraForwardGltf,
  cameraForwardUnreal,
  compareWithReference,
  gltfPositionToUnrealCm,
  gltfQuaternionToUnreal,
  horizontalFovFromVerticalDegrees,
  mapCutsToLevelSequence,
  mapDuplicateInstances,
  mapEventsToSequencer,
  measureAxisConvention,
  quaternionAngleDegrees,
  unrealCmToGltfPosition,
} from './contract.mjs'
import { buildFixture, RETIME_FRAMES } from './fixture.mjs'

const fixture = buildFixture()
const sidecars = fixture.original

function rotY(deg) {
  const h = (deg * Math.PI) / 360
  return { x: 0, y: Math.sin(h), z: 0, w: Math.cos(h) }
}

describe('Unreal D7 sidecar→Sequencer contract: units and handedness', () => {
  it('converts metres to centimetres with the RHS→LHS reflection (det -1)', () => {
    expect(UNREAL_UNITS_PER_METRE).toBe(100)
    expect(UNREAL_CANDIDATE_CONVENTION.determinant).toBe(-1)
    expect(UNREAL_CANDIDATE_CONVENTION.handednessFlip).toBe(true)
    expect(UNREAL_CANDIDATE_CONVENTION.calibrationStatus).toBe('unverified')
    expect(gltfPositionToUnrealCm({ x: 1, y: 2, z: 3 })).toEqual({ x: -300, y: 100, z: 200 })
    expect(unrealCmToGltfPosition({ x: -300, y: 100, z: 200 })).toEqual({ x: 1, y: 2, z: 3 })
    // Basis: glTF +X right → UE +Y right; +Y up → +Z up; +Z toward view → -X backward.
    expect(gltfPositionToUnrealCm({ x: 1, y: 0, z: 0 })).toEqual({ x: 0, y: 100, z: 0 })
    expect(gltfPositionToUnrealCm({ x: 0, y: 1, z: 0 })).toEqual({ x: 0, y: 0, z: 100 })
    expect(gltfPositionToUnrealCm({ x: 0, y: 0, z: 1 })).toEqual({ x: -100, y: 0, z: 0 })
  })

  it('conjugates rotations so glTF -Z camera forward maps to Unreal +X', () => {
    const q = rotY(90)
    const qUe = gltfQuaternionToUnreal(q)
    // Conjugation by an improper orthogonal map preserves rotation magnitude (90°).
    expect((2 * Math.acos(Math.min(1, Math.abs(qUe.w))) * 180) / Math.PI).toBeCloseTo(90, 4)
    const expectedUe = cameraForwardUnreal(qUe)
    const expectedGltf = gltfPositionToUnrealCm(cameraForwardGltf(q), 1)
    expect(expectedUe.x).toBeCloseTo(expectedGltf.x, 5)
    expect(expectedUe.y).toBeCloseTo(expectedGltf.y, 5)
    expect(expectedUe.z).toBeCloseTo(expectedGltf.z, 5)
    // Identity camera: glTF forward (0,0,-1) → Unreal forward (+1,0,0).
    const identityUe = gltfQuaternionToUnreal({ x: 0, y: 0, z: 0, w: 1 })
    expect(cameraForwardUnreal(identityUe)).toEqual({ x: 1, y: 0, z: 0 })
  })

  it('derives the actual importer axis map from host marker observations and compares to candidate', () => {
    const samples = [
      { gltf: { x: 0, y: 0, z: 0 }, unrealCm: { x: 0, y: 0, z: 0 } },
      { gltf: { x: 1, y: 0, z: 0 }, unrealCm: { x: 0, y: 100, z: 0 } },
      { gltf: { x: 0, y: 1, z: 0 }, unrealCm: { x: 0, y: 0, z: 100 } },
      { gltf: { x: 0, y: 0, z: 1 }, unrealCm: { x: -100, y: 0, z: 0 } },
      { gltf: { x: 1, y: 2, z: 3 }, unrealCm: { x: -300, y: 100, z: 200 } },
    ]
    const measured = measureAxisConvention(samples)
    expect(measured.measured).toBe(true)
    expect(measured.unitsPerMetre).toBe(100)
    expect(measured.determinant).toBe(-1)
    expect(measured.handednessFlip).toBe(true)
    expect(measured.maxResidualCm).toBe(0)
    expect(measured.matchesCandidate).toBe(true)
    expect(measureAxisConvention(samples.slice(0, 2)).measured).toBe(false)

    // A different importer (e.g. no handedness flip) must NOT be accepted as candidate.
    const flipped = samples.map((s) => ({ gltf: s.gltf, unrealCm: { ...s.unrealCm, x: -s.unrealCm.x } }))
    expect(measureAxisConvention(flipped).matchesCandidate).toBe(false)
  })

  it('documents candidate vertical→horizontal FOV and unverified intensity/range units', () => {
    expect(horizontalFovFromVerticalDegrees(45, 16 / 9)).toBeGreaterThan(45)
    expect(horizontalFovFromVerticalDegrees(45, 1)).toBeCloseTo(45, 4)
    const ledger = buildConversionLedger(sidecars)
    expect(ledger.length.factor).toBe(100)
    expect(ledger.length.calibrationStatus).toBe('unverified')
    expect(ledger.lights.find((l) => l.sourceId === 'spot-key').rangeCm).toEqual([1200, 1200, 1200])
    expect(ledger.lights.every((l) => l.calibrationStatus === 'unverified')).toBe(true)
    expect(ledger.exclusions.unsupportedLights).toEqual([
      expect.objectContaining({ sourceId: 'area-fill', kind: 'rectangular', downgradedToPoint: false }),
    ])
    expect(ledger.exclusions.omittedEffects.map((e) => e.feature)).toContain('area-lights')
  })
})

describe('Unreal D7 sidecar→Sequencer contract: cut and level-sequence mapping', () => {
  it('maps half-open cut spans to contiguous camera cut sections with stable bindings', () => {
    const cuts = mapCutsToLevelSequence(sidecars)
    expect(cuts.ok).toBe(true)
    expect(cuts.errors).toEqual([])
    expect(cuts.displayRate).toEqual({ numerator: 24, denominator: 1 })
    expect(cuts.bindings.map((b) => b.bindingId)).toEqual(['unreal:camera:cam-wide', 'unreal:camera:cam-close'])
    expect(cuts.sections.map((s) => [s.startFrame, s.endFrameExclusive])).toEqual([[0, 12], [12, 24]])
    expect(cuts.sections[0].lensKeys[0].fovVerticalDegrees).toBe(45)
    expect(cuts.sections[0].lensKeys[0].fovHorizontalDegreesCandidate).toBeCloseTo(72.7, 1)
    expect(cuts.sections[1].lensKeys[0].fovVerticalDegrees).toBe(32)
    expect(cuts.calibrationStatus).toBe('unverified')
  })

  it('rejects gaps, overlaps, unknown cameras, duplicate cut ids and bad rates', () => {
    const bad = structuredClone(sidecars)
    bad.shot.header.conventions.outputFrameRate = { numerator: 0, denominator: 1 }
    expect(mapCutsToLevelSequence(bad).errors).toContain('missing or invalid outputFrameRate in sidecar header')

    const gap = structuredClone(sidecars)
    gap.shot.cameraSelection.spans[1].outputFrame = 13
    expect(mapCutsToLevelSequence(gap).errors.some((e) => e.includes('cut gap/overlap'))).toBe(true)

    const unknown = structuredClone(sidecars)
    unknown.shot.cameraSelection.spans[0].cameraId = 'cam-missing'
    expect(mapCutsToLevelSequence(unknown).errors.some((e) => e.includes('unknown camera'))).toBe(true)

    const dup = structuredClone(sidecars)
    dup.shot.cameraSelection.spans[1].cutId = dup.shot.cameraSelection.spans[0].cutId
    expect(mapCutsToLevelSequence(dup).errors.some((e) => e.includes('duplicate cutId'))).toBe(true)
  })

  it('carries orthographic cameras verbatim without perspective conversion', () => {
    const ortho = structuredClone(sidecars)
    ortho.shot.orthographicCameras.push({ sourceId: 'cam-ortho', runtimeName: 'CamOrtho', projection: 'orthographic', notConvertedToPerspective: true })
    const result = mapCutsToLevelSequence(ortho)
    expect(result.ok).toBe(true)
    expect(result.warnings.some((w) => w.includes('orthographic camera'))).toBe(true)
  })
})

describe('Unreal D7 sidecar→Sequencer contract: event order and retime', () => {
  it('preserves deterministic order, half-open ownership and exactly one terminal hold', () => {
    const events = mapEventsToSequencer(sidecars)
    expect(events.ok).toBe(true)
    expect(events.keys.map((k) => [k.eventId, k.outputFrame, k.boundaryOrder, k.dispatchOrder])).toEqual([
      ['seq-probe:evt:alpha', 0, 0, 0],
      ['seq-probe:evt:beta', 12, 0, 1],
      ['seq-probe:evt:gamma', 12, 1, 2],
      ['seq-probe:evt:terminal', 24, 0, 3],
    ])
    expect(events.keys.filter((k) => k.terminalHoldOwner)).toHaveLength(1)
    expect(events.keys[3].terminalHoldFrames).toBe(1)
  })

  it('shifts cuts, events and reference by exactly +96 frames for a four-second retime', () => {
    expect(RETIME_FRAMES).toBe(96)
    const retimed = mapEventsToSequencer({ bake: fixture.retimed.bake }, { retimeFrames: 0 })
    expect(retimed.ok).toBe(true)
    expect(retimed.keys.map((k) => k.outputFrame)).toEqual([96, 108, 108, 120])
    expect(retimed.keys.map((k) => k.eventId)).toEqual(mapEventsToSequencer(sidecars).keys.map((k) => k.eventId))
    expect(mapEventsToSequencer(sidecars, { retimeFrames: 96 }).keys.map((k) => k.outputFrame)).toEqual([96, 108, 108, 120])
    const cuts = mapCutsToLevelSequence(fixture.retimed)
    expect(cuts.sections.map((s) => [s.startFrame, s.endFrameExclusive])).toEqual([[96, 108], [108, 120]])
  })

  it('rejects duplicate terminal holds, out-of-cut events and bad boundary order', () => {
    const twoTerminals = structuredClone(sidecars)
    twoTerminals.bake.events[2].terminalHoldOwner = true
    expect(mapEventsToSequencer(twoTerminals).errors.some((e) => e.includes('exactly 1 terminalHoldOwner'))).toBe(true)

    const wrongBoundary = structuredClone(sidecars)
    wrongBoundary.bake.events[2].boundaryOrder = 0
    expect(mapEventsToSequencer(wrongBoundary).errors.some((e) => e.includes('boundaryOrder'))).toBe(true)

    const outside = structuredClone(sidecars)
    outside.bake.events[1].outputFrame = 30
    expect(mapEventsToSequencer(outside).errors.some((e) => e.includes('outside owning cut'))).toBe(true)
  })
})

describe('Unreal D7 sidecar→Sequencer contract: duplicate instances and honesty', () => {
  it('confirms one shared prefab asset with distinct per-instance possessable bindings', () => {
    const instances = mapDuplicateInstances(sidecars.prefabs)
    expect(instances.ok).toBe(true)
    expect(instances.assets).toHaveLength(1)
    expect(instances.assets[0].assetId).toBe('prefab:probe-family')
    expect(instances.duplicates).toEqual([
      expect.objectContaining({
        assetId: 'prefab:probe-family',
        instanceCount: 2,
        instanceIds: ['inst-source', 'inst-copy'],
        sharedAssetOk: true,
        distinctBindingsOk: true,
        clipIdentityOk: true,
        socketIdentityOk: true,
      }),
    ])
    expect(new Set(instances.actors.map((a) => a.bindingId)).size).toBe(2)
  })

  it('rejects mismatched asset ids and broken clip/socket targets', () => {
    const bad = structuredClone(sidecars.prefabs)
    bad.instances[1].assetId = 'prefab:other'
    bad.instances[1].clipBindings[0].instanceNodeId = 'ghost-node'
    expect(mapDuplicateInstances(bad).errors.some((e) => e.includes('disagrees with family assetId'))).toBe(true)
    expect(mapDuplicateInstances(bad).errors.some((e) => e.includes('unknown node'))).toBe(true)
  })

  it('builds a complete probe spec and never claims host verification locally', () => {
    const spec = buildUnrealProbeSpec(sidecars, { fixtureDir: '/tmp/probe', retimeSeconds: 4 })
    expect(spec.contractVersion).toBe(UNREAL_PROBE_CONTRACT_VERSION)
    expect(spec.contractOk).toBe(true)
    expect(spec.contractErrors).toEqual([])
    expect(spec.retimeFramesAtOutputRate).toBe(96)
    expect(spec.hostVerified).toBe(false)
    const comparison = compareWithReference({
      observed: { source: 'contract-only', hostVerified: false, samples: [], events: [] },
      reference: sidecars.reference,
    })
    expect(comparison.status).toBe('UNVERIFIED')
    expect(comparison.pass).toBe(false)
    expect(comparison.hostVerified).toBe(false)
  })

  it('fails closed when a host-labeled observation lacks framing, aim or editor observation', () => {
    const ref = sidecars.reference
    const baseSample = (s) => ({
      sampleId: s.sampleId,
      positionCm: s.markerCm,
      rotation: s.rotationUnreal,
      observedFromEditor: true,
      aimErrorDegrees: 0.05,
      framingErrorPixels: 0.5,
    })
    const baseEvents = ref.events.map((e, i) => ({
      eventId: e.eventId, outputFrame: e.outputFrame, dispatchOrder: i,
      keyHandle: 'MovieSceneEventKey_' + i, readbackOk: true,
    }))
    const missingFraming = compareWithReference({
      observed: {
        source: 'host', hostVerified: true,
        samples: ref.samples.map((s) => ({ ...baseSample(s), framingErrorPixels: null })),
        events: baseEvents,
      },
      reference: ref,
    })
    expect(missingFraming.pass).toBe(false)
    expect(missingFraming.poseErrors.every((e) => e.reason?.includes('missing measured framing'))).toBe(true)

    const missingAim = compareWithReference({
      observed: {
        source: 'host', hostVerified: true,
        samples: ref.samples.map((s) => ({ ...baseSample(s), aimErrorDegrees: null, rotation: null })),
        events: baseEvents,
      },
      reference: ref,
    })
    expect(missingAim.pass).toBe(false)
    expect(missingAim.poseErrors.every((e) => e.reason?.includes('missing measured aim'))).toBe(true)

    const notObserved = compareWithReference({
      observed: {
        source: 'host', hostVerified: true,
        samples: ref.samples.map((s) => ({ ...baseSample(s), observedFromEditor: false })),
        events: baseEvents,
      },
      reference: ref,
    })
    expect(notObserved.pass).toBe(false)
    expect(notObserved.poseErrors.every((e) => e.reason?.includes('not observed from editor'))).toBe(true)

    const missingReadback = compareWithReference({
      observed: {
        source: 'host', hostVerified: true,
        samples: ref.samples.map(baseSample),
        events: baseEvents.map((e) => ({ ...e, readbackOk: false, keyHandle: 'None' })),
      },
      reference: ref,
    })
    expect(missingReadback.pass).toBe(false)
    expect(missingReadback.eventErrors.every((e) => e.reason?.includes('Sequencer readback'))).toBe(true)
  })
})
