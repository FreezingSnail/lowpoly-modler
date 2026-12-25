/**
 * D6 (`lowpoly-modler-5pss.6.6`): pinned importer contract tests.
 *
 * Runnable without a Unity host (`npx vitest run scripts/unity-probe`), using
 * REAL landed D1/D2/D3 sidecar payloads from the pinned source planners.
 * These tests verify contract mapping only; they never claim host playback or
 * import success (see evidence/6.6.md for UNAVAILABLE host evidence).
 */

import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createGroup, createIdentityTransform, createPart, createProject,
} from '../../src/editor/document.ts'
import { createBoxMesh } from '../../src/editor/primitives.ts'
import {
  planCinematicDelivery, PORTABLE_GLB_PROFILE,
} from '../../src/export/cinematicDeliveryManifest.ts'
import {
  planRuntimeSequenceBake, replayRuntimeBakeEvents, toRuntimeBakeSidecar,
} from '../../src/export/runtimeSequenceBake.ts'
import {
  planShotCameraLightExport, toShotCameraLightSidecar,
  PUNCTUAL_CHANNEL_SHOT_PROFILE,
} from '../../src/export/shotCameraLightExport.ts'
import {
  buildSyntheticFixturePack, retimeFixtureData,
} from './fixture.mjs'
import {
  angleDegrees, convertGlbPositionToUnity, convertGlbQuaternionToUnity,
  expectedFromFixturePack, evaluateCombinedProbe, evaluateUnityProbeReport,
  dispatchUnityMarkerEvents, expectedMarkerDispatchOrder, mapLightFallbacksToUnity,
  mapPrefabFamiliesToUnity, mapSidecarToUnityTimeline, meanCameraAimErrorDegrees,
  unityCameraForward,
} from './contract.mjs'
import {
  detectUnityHost, EXIT_CODES, HOST_DETECTION_COMMANDS,
  UNITY_PROBE_PROFILE,
} from './profile.mjs'
import { parseProbeMarker, runProbe } from './unity-probe-runner.mjs'

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }
const v = (x, y, z) => ({ x, y, z })
const rotY = (degrees) => {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

function part(id, name, parentGroupId = null) {
  return createPart({
    id, name, parentGroupId,
    mesh: createBoxMesh({ idPrefix: id }),
    transform: createIdentityTransform(),
  })
}

function camera(id, name, overrides = {}) {
  return {
    id, name, position: v(0, 1.5, 8), target: v(0, 0.5, 0), up: v(0, 1, 0),
    projection: 'perspective', fovDegrees: 45, ...overrides,
  }
}

function landedFixtureDocument() {
  const clip = {
    id: 'seq-unity', name: 'Unity Sequence', endFrame: 24, fps: 24, loop: false,
    tracks: [{
      nodeId: 'grp-src',
      keys: [
        { frame: 0, position: v(0, 0, 0), rotation: { ...IDENTITY } },
        { frame: 24, position: v(0.6, 0.2, 0), rotation: rotY(20) },
      ],
    }],
    cameraCuts: [
      { frame: 0, cameraId: 'cam-wide' },
      { frame: 12, cameraId: 'cam-close' },
    ],
    cameraTracks: [
      {
        cameraId: 'cam-wide',
        keys: [
          { frame: 0, eye: v(0, 1.5, 8), rotation: { ...IDENTITY }, focus: 8, fovDegrees: 45, hold: 2 },
          { frame: 12, eye: v(0.5, 1.6, 7.5), rotation: rotY(-3), focus: 7.5, fovDegrees: 40 },
        ],
      },
      {
        cameraId: 'cam-close',
        keys: [
          { frame: 12, eye: v(0, 1, 4), rotation: rotY(2), focus: 4, fovDegrees: 32 },
          { frame: 24, eye: v(0.2, 1.1, 3.6), rotation: rotY(4), focus: 3.6, fovDegrees: 28 },
        ],
      },
    ],
    propertyTracks: [{
      targetKind: 'material', targetId: 'mat-glow', property: 'emissiveStrength',
      keys: [{ frame: 0, value: 1 }, { frame: 12, value: 4 }, { frame: 24, value: 1.5 }],
    }],
    markers: [
      { id: 'asym-xyz', name: 'Asymmetric XYZ Cue', frame: 0 },
      { id: 'relay-hold', name: 'Relay Hold', frame: 12 },
      { id: 'terminal', name: 'Terminal Hold', frame: 24 },
    ],
  }

  return createProject({
    id: 'project-unity-contract', name: 'Unity contract fixture',
    groups: [createGroup({ id: 'grp-src', name: 'MeterRig' })],
    parts: [part('meter-ref', 'Meter_Ref', 'grp-src'), part('joint-horn', 'joint-horn', 'grp-src')],
    materials: [{ id: 'mat-glow', name: 'Mat_Emissive', color: [180, 90, 40, 255], emissive: [0.2, 0.1, 0.05], emissiveStrength: 1.5 }],
    cameras: [camera('cam-wide', 'Wide'), camera('cam-close', 'Close', { position: v(0, 1, 4), fovDegrees: 32 })],
    clips: [clip],
    lights: [{
      id: 'spot-relay', kind: 'spot', name: 'Relay spot', parentNodeId: null,
      position: v(0, 3, 2), rotation: { ...IDENTITY }, enabled: true,
      intensity: 2, color: [255, 220, 180], aimTargetNodeId: 'meter-ref',
      range: 6, innerAngleDegrees: 12, outerAngleDegrees: 28,
    }, {
      id: 'area-relay', kind: 'rectangular', name: 'Area panel', parentNodeId: null,
      position: v(1, 2, -1), rotation: { ...IDENTITY }, enabled: true,
      intensity: 2, color: [200, 220, 255], width: 2, height: 0.5, range: 5,
    }],
    presentation: { glow: true },
  })
}

const UNITY_PROFILE = {
  ...PUNCTUAL_CHANNEL_SHOT_PROFILE,
  d1: {
    ...PUNCTUAL_CHANNEL_SHOT_PROFILE.d1,
    profileId: 'unity-probe',
    adapterVersion: UNITY_PROBE_PROFILE.adapterVersion,
    capabilities: {
      ...PUNCTUAL_CHANNEL_SHOT_PROFILE.d1.capabilities,
      'area-lights': 'unsupported',
      'glow-post-pass': 'unsupported',
    },
  },
  lightEncoding: {
    ...PUNCTUAL_CHANNEL_SHOT_PROFILE.lightEncoding,
    coneAngleUnit: 'degrees',
    distanceUnit: 'metres',
    distanceConversion: 'Source metres -> Unity metres (scale 1); Z negated for left-handedness',
    intensity: {
      targetUnit: 'Unity Light.intensity (renderer-relative)',
      conversion: 'targetIntensity = sourceLinearIntensity x K_unity; K_unity unverified',
      calibrationStatus: 'unverified',
    },
  },
}

function landedSidecars() {
  const document = landedFixtureDocument()
  const d1 = planCinematicDelivery({ document, profile: UNITY_PROFILE.d1, sequence: { clipId: 'seq-unity' } })
  const bake = planRuntimeSequenceBake({ document, sequence: { clipId: 'seq-unity' }, profile: UNITY_PROFILE.d1 })
  const shot = planShotCameraLightExport({ document, profile: UNITY_PROFILE, sequence: { clipId: 'seq-unity' }, bake })
  expect(d1.ok && bake.ok && shot.ok).toBe(true)
  expect(shot.validation.ok).toBe(true)
  return { document, d1, bake, shot, bakeData: toRuntimeBakeSidecar(bake), shotData: toShotCameraLightSidecar(shot) }
}

function synthesizeHostReport(expected, variant) {
  const cs = expected.timeline
  const selected = {}
  for (let frame = 0; frame <= expected.durationFrames; frame += 1) {
    selected[frame] = cs.activeCameraAtFrame(frame) ?? ''
  }
  return {
    status: 'PASS',
    variant,
    adapterVersion: UNITY_PROBE_PROFILE.adapterVersion,
    versions: { editor: '2022.3.67f2', importer: 'com.unity.cloud.gltfast@6.18.0', renderPipeline: 'built-in' },
    invocation: '<recorded on real host>',
    coordinateConversion: {
      positionRule: UNITY_PROBE_PROFILE.unityConventions.positionConversion,
      quaternionRule: UNITY_PROBE_PROFILE.unityConventions.quaternionConversion,
      cameraForwardRule: 'glTF local -Z -> Unity local +Z',
      meterRefUnity: expected.meterRefUnity,
      meterRefSource: 'imported-transform',
      asymmetricMarkerUnity: expected.asymmetricMarkerUnity,
      asymmetricMarkerSource: 'imported-transform',
      aimErrorDegrees: expected.aimErrorDegrees,
      importMethod: 'GLTFast.GltfImport.Load(string)',
      framingPixelErrorStatus: 'UNAVAILABLE',
      framingPixelError: -1,
    },
    cameraSelection: {
      controlClips: cs.controlClips,
      activeCameraByFrame: Object.entries(selected).map(([frame, cameraId]) => ({ frame: Number(frame), cameraId })),
      timelineAssetCreated: true,
      signalMarkers: cs.signalMarkers.length,
    },
    markerDispatch: {
      sequence: expected.markerDispatch,
      duplicates: 0,
      missed: 0,
    },
    materials: {
      names: expected.materialNames,
      importedMaterialNames: expected.materialNames,
      emissiveOpacitySampled: true,
    },
    prefabs: {
      sharedAssetCount: expected.prefabs.sharedAssetCount,
      instanceCount: expected.prefabs.instanceCount,
      instanceRootIds: expected.prefabs.instanceRootIds,
      lodsByInstance: expected.prefabs.lodsByInstance,
      sharedUnityPrefabAsset: true,
    },
    lightFallbacks: {
      spotAngleDegrees: expected.lights.emittedLights[0].spotAngleDegrees,
      rangeMeters: expected.lights.emittedLights[0].rangeMeters,
      intensity: expected.lights.emittedLights[0].intensity,
      calibrationStatus: 'unverified',
      unsupported: expected.lights.unsupported,
      losses: expected.lights.losses,
      silentDowngrades: expected.lights.silentDowngrades,
    },
    sampleErrors: [],
    unsupportedCapabilities: ['rendered-framing-pixel-parity:UNAVAILABLE(-nographics)', 'area-light-rectangle-adapter', 'glow-post-pass', 'fog'],
  }
}

describe('D6 pinned importer contract', () => {
  it('maps landed D2/D3 sidecars to a Unity Timeline with half-open camera cuts and converted lanes', () => {
    const { bakeData, shotData, bake } = landedSidecars()
    const timeline = mapSidecarToUnityTimeline(bakeData, shotData)
    expect(timeline.spans.map((s) => [s.startFrame, s.endFrameExclusive, s.cameraId])).toEqual([
      [0, 12, 'cam-wide'], [12, 24, 'cam-close'],
    ])
    // Half-open ownership: frame 12 belongs to cam-close, not cam-wide.
    expect(timeline.activeCameraAtFrame(11)).toBe('cam-wide')
    expect(timeline.activeCameraAtFrame(12)).toBe('cam-close')
    expect(timeline.activeCameraAtFrame(24)).toBeNull()
    expect(timeline.controlClips).toHaveLength(2)
    expect(timeline.signalMarkers.map((m) => m.eventId)).toEqual(bake.events.map((e) => e.eventId))
    // Camera lane conversion negates Z for Unity left-handedness.
    const wide = timeline.cameraLanes.find((l) => l.cameraId === 'cam-wide')
    expect(wide.keys[0].positionUnity).toEqual({ x: 0, y: 1.5, z: -8 })
    expect(wide.keys[0].rotationUnity).toEqual({ x: 0, y: 0, z: 0, w: 1 })
    expect(timeline.lensKeys[0].fovDegreesUnityVertical).toBe(45)
  })

  it('matches native D2 marker replay event order and preserves exactly-once boundary ownership', () => {
    const { bakeData, bake } = landedSidecars()
    const native = replayRuntimeBakeEvents(bake)
    expect(native.ok).toBe(true)
    const observed = expectedMarkerDispatchOrder(bakeData.events, bake.sequence.duration.outputFrame)
    const nativeOrdinary = native.dispatches
      .map((d) => ({ outputFrame: d.outputTick, eventId: d.eventId }))
    expect(observed).toEqual(nativeOrdinary)
    expect(dispatchUnityMarkerEvents(bakeData.events, 0)).toEqual(['seq-unity:asym-xyz'])
    expect(dispatchUnityMarkerEvents(bakeData.events, 12)).toEqual(['seq-unity:relay-hold'])
    expect(dispatchUnityMarkerEvents(bakeData.events, 24)).toEqual(['seq-unity:terminal'])

    // 4-second retime on the synthetic fixture shifts cuts and events by +96 frames.
    const clean = buildSyntheticFixturePack({ retimeFrames: 0 })
    const retimed = buildSyntheticFixturePack({ retimeFrames: 96 })
    const cleanEvents = expectedFromFixturePack(clean).markerDispatch
    const retimedEvents = expectedFromFixturePack(retimed).markerDispatch
    expect(retimedEvents).toEqual(cleanEvents.map((d) => ({ outputFrame: d.outputFrame + 96, eventId: d.eventId })))
    const cleanCuts = expectedFromFixturePack(clean).timeline.spans
    const retimedCuts = expectedFromFixturePack(retimed).timeline.spans
    expect(retimedCuts.map((s) => [s.startFrame, s.endFrameExclusive])).toEqual(
      cleanCuts.map((s) => [s.startFrame + 96, s.endFrameExclusive + 96]),
    )
    // Retiming only touches time-typed fields: geometry and cone angles stay unchanged.
    expect(retimeFixtureData({ position: { x: 1, y: 2, z: 3 }, outerConeAngleDegrees: 28 }, 96).files).toBeUndefined()
    expect(retimeFixtureData({ position: { x: 1, y: 2, z: 3 }, outerConeAngleDegrees: 28 }, 96)).toEqual(
      { position: { x: 1, y: 2, z: 3 }, outerConeAngleDegrees: 28 },
    )
  })

  it('maps landed D3 lights and reports area/glow losses without silent point downgrade', () => {
    const { shotData } = landedSidecars()
    const lights = mapLightFallbacksToUnity(shotData)
    expect(lights.calibrationStatus).toBe('unverified')
    expect(lights.coneAngleUnit).toBe('degrees')
    const spot = lights.emittedLights.find((l) => l.sourceId === 'spot-relay')
    expect(spot.spotAngleDegrees).toBe(56) // 2 x 28° source half angle
    expect(spot.rangeMeters).toBe(shotData.lights.find((l) => l.sourceId === 'spot-relay').keys[0].range)
    expect(spot.rangeMeters).toBeGreaterThan(0)
    expect(spot.positionUnity).toEqual({ x: 0, y: 3, z: -2 })
    expect(lights.unsupported.map((u) => u.sourceId)).toContain('area-relay')
    expect(lights.unsupported.find((u) => u.sourceId === 'area-relay').downgradedToPoint).toBe(false)
    expect(lights.silentDowngrades).toEqual([])
    expect(lights.losses.map((l) => l.feature ?? l.sourceId)).toEqual(expect.arrayContaining(['area-relay', 'glow-post-pass']))
  })

  it('converts glTF right-handed positions/quaternions/camera aim to Unity left-handed space', () => {
    expect(convertGlbPositionToUnity({ x: 0, y: 1, z: 2 })).toEqual({ x: 0, y: 1, z: -2 })
    expect(convertGlbPositionToUnity({ x: 0.3, y: 1.2, z: 2.7 })).toEqual({ x: 0.3, y: 1.2, z: -2.7 })
    const rot = rotY(90)
    const converted = convertGlbQuaternionToUnity(rot)
    expect(converted).toEqual({ x: 0, y: -Math.sin(Math.PI / 4), z: 0, w: Math.cos(Math.PI / 4) })
    // glTF local -Z forward with identity rotation => Unity local +Z forward.
    expect(unityCameraForward({ ...IDENTITY })).toEqual({ x: 0, y: 0, z: 1 })
    // 90° glTF yaw maps to opposite Unity yaw after reflection.
    const forward = unityCameraForward(rot)
    expect(angleDegrees(forward, { x: -1, y: 0, z: 0 })).toBeCloseTo(0, 4)

    const { shotData } = landedSidecars()
    expect(meanCameraAimErrorDegrees(shotData.cameras)).toBeLessThanOrEqual(UNITY_PROBE_PROFILE.tolerances.aimDegrees)
    const prefabs = mapPrefabFamiliesToUnity(buildSyntheticFixturePack().data['prefabs/prefab-families.json'])
    expect(prefabs.sharedAssetCount).toBe(1)
    expect(prefabs.instanceCount).toBe(2)
    expect(prefabs.socketsPreserved && prefabs.clipsPreserved).toBe(true)
  })

  it('evaluates clean + 4s reimport contract reports and localizes deliberate violations', () => {
    const cleanExpected = expectedFromFixturePack(buildSyntheticFixturePack({ retimeFrames: 0 }))
    const reimportExpected = expectedFromFixturePack(buildSyntheticFixturePack({ retimeFrames: 96 }))
    const cleanReport = synthesizeHostReport(cleanExpected, 'clean')
    const reimportReport = synthesizeHostReport(reimportExpected, 'reimport')
    const combined = evaluateCombinedProbe({
      cleanReport, reimportReport, expectedClean: cleanExpected, expectedReimport: reimportExpected,
    })
    expect(combined.pass).toBe(true)
    expect(combined.retime).toEqual({ seconds: 4, frames: 96, fps: 24 })

    const bad = structuredClone(cleanReport)
    bad.lightFallbacks.silentDowngrades = ['area-relay']
    bad.coordinateConversion.meterRefUnity = { x: 0, y: 1, z: 2 }
    const failures = evaluateUnityProbeReport(bad, { ...cleanExpected, variant: 'clean' }).failures
    expect(failures.join(' ')).toMatch(/silent light downgrades/)
    expect(failures.join(' ')).toMatch(/meter reference mismatch/)

    // Framing cannot silently pass when UNAVAILABLE is omitted from losses.
    const framing = structuredClone(cleanReport)
    framing.unsupportedCapabilities = []
    expect(evaluateUnityProbeReport(framing, { ...cleanExpected, variant: 'clean' }).failures.join(' '))
      .toMatch(/framing parity status/)
  })

  it('requires observed imported Unity state instead of sidecar echoes', () => {
    const cleanExpected = expectedFromFixturePack(buildSyntheticFixturePack({ retimeFrames: 0 }))
    const echo = synthesizeHostReport(cleanExpected, 'clean')
    echo.coordinateConversion.meterRefSource = 'config-conversion'
    echo.coordinateConversion.asymmetricMarkerSource = 'config-conversion'
    echo.coordinateConversion.asymmetricMarkerUnity = { x: 0.3, y: 1.2, z: 2.7 }
    echo.coordinateConversion.importMethod = 'unavailable'
    echo.cameraSelection.timelineAssetCreated = false
    echo.cameraSelection.signalMarkers = 0
    echo.materials.importedMaterialNames = []
    echo.prefabs.sharedUnityPrefabAsset = false
    echo.lightFallbacks.rangeMeters = -1
    echo.lightFallbacks.intensity = -1
    // downgradedToPoint:false in sidecar means no silent downgrade; only true is a violation.
    echo.lightFallbacks.silentDowngrades = []
    const failures = evaluateUnityProbeReport(echo, { ...cleanExpected, variant: 'clean' }).failures.join(' ')
    expect(failures).toMatch(/imported Unity Transform/)
    expect(failures).toMatch(/asymmetric XYZ marker mismatch/)
    expect(failures).toMatch(/importMethod/)
    expect(failures).toMatch(/TimelineAsset/)
    expect(failures).toMatch(/signalMarkers/)
    expect(failures).toMatch(/importedMaterialNames/)
    expect(failures).toMatch(/sharedUnityPrefabAsset/)
    expect(failures).toMatch(/Unity Light\.range/)
    expect(failures).toMatch(/Unity Light\.intensity/)
    expect(failures).not.toMatch(/silent light downgrades/)
  })

  it('records explicit UNAVAILABLE host evidence with exact detection commands (never PASS)', async () => {
    const host = await detectUnityHost({
      env: {},
      platform: 'darwin',
      runCommand: async (command) => ({ command, exitCode: 0, stdout: '', stderr: '' }),
      fs: { existsSync: () => false, accessSync: () => { throw new Error('ENOENT') } },
    })
    expect(host.status).toBe('UNAVAILABLE')
    expect(host.commands.map((c) => c.command).slice(0, HOST_DETECTION_COMMANDS.length))
      .toEqual([...HOST_DETECTION_COMMANDS])
    expect(host.reason).toBe('unity-editor-not-installed-or-not-executable')

    const { exitCode, report } = await runProbe({
      args: { unity: null, fixture: null, out: null, stage: null, keep: false, retimeSeconds: 4 },
      host,
    })
    expect(exitCode).toBe(EXIT_CODES.UNAVAILABLE)
    expect(report.status).toBe('UNAVAILABLE')
    expect(report.ranImport).toBe(false)
    expect(report.ranReimport).toBe(false)
    expect(report.sampleErrors).toEqual([])
    expect(report.contractClaim).toMatch(/NONE/)
    expect(report.invocation.clean).toContain('-executeMethod ModlerCinematicProbe.RunFromCommandLine')
    expect(report.pinnedProfile.importer.packageId).toBe('com.unity.cloud.gltfast')
  })

  it('ships the pinned C# editor probe template with handedness and explicit fallback reporting', () => {
    const cs = readFileSync(join(process.cwd(), 'scripts', 'unity-probe', 'template', 'ModlerCinematicProbe.cs'), 'utf8')
    expect(cs).toContain('MODLER_UNITY_PROBE_JSON:')
    expect(cs).toContain('RunFromCommandLine')
    expect(cs).toContain('z = -p.z')
    expect(cs).toContain('x = -q.x, y = -q.y, z = q.z, w = q.w')
    expect(cs).toContain('LightType.Spot')
    expect(cs).toContain('unsupported.Where(u => u.downgradedToPoint)')
    expect(cs).not.toContain('!u.downgradedToPoint')
    expect(cs).toContain('status = "PENDING"')
    expect(cs).toContain('Report.status = Report.sampleErrors.Length == 0 ? "PASS" : "FAIL"')
    expect(cs).not.toContain('float? innerConeAngleDegrees')
    expect(cs).not.toContain('float? outerConeAngleDegrees')
    expect(cs).toContain('ps.Skip(1).Any(p => !p.HasDefaultValue)')
    expect(cs).toContain('ps[i].ParameterType.IsValueType ? Type.Missing : null')
    expect(cs).not.toContain('ps[i].DefaultValue ?? Type.Missing')
    expect(cs).toContain('framingPixelErrorStatus = "UNAVAILABLE"')
    expect(parseProbeMarker('noise\nMODLER_UNITY_PROBE_JSON:{"status":"PASS"}\n')).toEqual({ status: 'PASS' })
    expect(parseProbeMarker('no marker')).toBeNull()
  })

  it('C# Fail appends reason without self-recursion and runner parses failure reports', async () => {
    const cs = readFileSync(join(process.cwd(), 'scripts', 'unity-probe', 'template', 'ModlerCinematicProbe.cs'), 'utf8')
    const failBody = cs.match(/private void Fail\(string reason\)\s*\{([\s\S]*?)\n\s*\}/)?.[1]
    expect(failBody).toBeDefined()
    expect(failBody).toContain('Report.status = "FAIL";')
    expect(failBody).toContain('Report.sampleErrors = Append(Report.sampleErrors, reason);')
    expect(failBody).not.toMatch(/\bFail\s*\(/)

    const stage = mkdtempSync(join(tmpdir(), 'modler-unity-probe-fail-'))
    const reason = 'gltf-import-unavailable: compatible GltfImport.Load(string, ...) overload missing'
    try {
      const { exitCode, report } = await runProbe({
        args: { unity: null, fixture: null, out: null, stage, keep: false, retimeSeconds: 4 },
        host: { status: 'AVAILABLE', executable: '<fake-unity>', editorVersion: '2022.3.67f2', reason: 'injected-test-host', commands: [], license: { status: 'INDICATED' } },
        runUnity: async (argv) => {
          const reportPath = argv[argv.indexOf('-modlerProbeReport') + 1]
          writeFileSync(reportPath, JSON.stringify({
            status: 'FAIL',
            variant: 'clean',
            adapterVersion: UNITY_PROBE_PROFILE.adapterVersion,
            sampleErrors: [reason],
            unsupportedCapabilities: ['gltf-import-unavailable'],
          }))
          return { exitCode: 1, stdout: '', stderr: '' }
        },
      })
      expect(exitCode).toBe(EXIT_CODES.IMPORT_FAIL)
      expect(report.status).toBe('IMPORT_FAIL')
      expect(report.ranImport).toBe(true)
      expect(report.ranReimport).toBe(false)
      expect(report.sampleErrors).toContain(reason)
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
  })

  it('stages and evaluates clean + 4s reimport against an injected fake runner (pipeline self-test, NOT host evidence)', async () => {
    const stage = mkdtempSync(join(tmpdir(), 'modler-unity-probe-test-'))
    const cleanExpected = expectedFromFixturePack(buildSyntheticFixturePack({ retimeFrames: 0 }))
    const reimportExpected = expectedFromFixturePack(buildSyntheticFixturePack({ retimeFrames: 96 }))
    const invocations = []
    try {
      const { exitCode, report } = await runProbe({
        args: { unity: null, fixture: null, out: null, stage, keep: false, retimeSeconds: 4 },
        host: { status: 'AVAILABLE', executable: '<fake-unity>', editorVersion: '2022.3.67f2', reason: 'injected-test-host', commands: [], license: { status: 'INDICATED' } },
        runUnity: async (argv, variant) => {
          invocations.push({ variant, argv })
          const configPath = argv[argv.indexOf('-modlerProbeConfig') + 1]
          const reportPath = argv[argv.indexOf('-modlerProbeReport') + 1]
          const config = JSON.parse(readFileSync(configPath, 'utf8'))
          const expected = variant === 'clean' ? cleanExpected : reimportExpected
          const fake = synthesizeHostReport(expected, config.variant)
          fake.versions.editor = '<fake-unity>'
          fake.invocation = argv.join(' ')
          writeFileSync(reportPath, JSON.stringify(fake))
          return { exitCode: 0, stdout: '', stderr: '' }
        },
      })
      expect(exitCode).toBe(EXIT_CODES.PASS)
      expect(report.status).toBe('PASS')
      expect(invocations.map((i) => i.variant)).toEqual(['clean', 'reimport'])
      expect(report.evaluation.pass).toBe(true)
      expect(report.sampleErrors).toEqual([])
      expect(report.unsupportedCapabilities.some((c) => c.includes('rendered-framing-pixel-parity'))).toBe(true)
      // Fake runner must not be mistaken for real host evidence in this suite.
      expect(report.invocation.clean).toContain('<fake-unity>')
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
  })
})
