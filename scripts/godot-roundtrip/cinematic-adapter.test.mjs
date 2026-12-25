/**
 * Contract tests for the D5 versioned Godot cinematic adapter.
 * Pure checks only: sidecar parsing, event replay parity, material
 * reconstruction math, camera-cut mapping, ordered fog coverage, I0
 * comparison tolerances, 4s retime, and honest host UNAVAILABLE evidence.
 * Host playback is never claimed from these tests.
 */
import { describe, expect, it } from 'vitest'
import {
  ADAPTER_CONTRACT_VERSION,
  ADAPTER_VERSION,
  CINEMATIC_TOLERANCES,
  GODOT_ADAPTER_GD,
  GODOT_PROBE_GD,
  angleDegToRad,
  buildNativeReference,
  buildSyntheticFixture,
  compareCinematicSamples,
  directionAngleDegrees,
  discoverGodotHost,
  eventsAtOutputFrame,
  forwardFromQuaternion,
  mapCameraCut,
  orderedFogParameters,
  parseCinematicSidecars,
  parseGodotCinematicReport,
  projectAimToPixels,
  quaternionAngleDegrees,
  radToAngleDeg,
  reconstructLight,
  reconstructMaterial,
  replayEvents,
  retimeSidecarsBySeconds,
  runCinematicAdapter,
} from './cinematic-adapter.mjs'

const IDENTITY = [0, 0, 0, 1]

function minimalSidecars() {
  const d1 = {
    schemaVersion: 1,
    kind: 'cinematic-delivery-manifest',
    header: { conventions: { outputFrameRate: { numerator: 24, denominator: 1 } } },
    sequence: { clipId: 'clip-seq', duration: { outputFrame: 24 } },
    events: [],
    cuts: [],
    features: [],
    evidence: { sourceFingerprint: 'fp-1', planFingerprint: 'd1-fp' },
  }
  const d2 = {
    schemaVersion: 1,
    kind: 'runtime-sequence-bake-sidecar',
    destination: 'cinematic/runtime-bake.json',
    header: { conventions: { outputFrameRate: { numerator: 24, denominator: 1 } } },
    sequence: { clipId: 'clip-seq', duration: { outputFrame: 24 } },
    clips: [{
      clipId: 'clip-seq',
      sampleFrames: [0, 12, 23, 24],
      forcedFrames: [0, 12, 24],
      tracks: [],
      cameraTracks: [],
      lensKeys: [],
    }],
    events: [
      {
        eventId: 'clip-seq:m-start', sourceId: 'm-start', clipId: 'clip-seq', name: 'start',
        outputFrame: 0, spanEndOutputFrameExclusive: 12, terminalHoldOwner: false,
        boundaryOrder: 0, boundarySize: 1, cutId: 'clip-seq:cut:0', cameraId: 'cam-wide',
      },
      {
        eventId: 'clip-seq:m-cut', sourceId: 'm-cut', clipId: 'clip-seq', name: 'cut',
        outputFrame: 12, spanEndOutputFrameExclusive: 24, terminalHoldOwner: false,
        boundaryOrder: 0, boundarySize: 1, cutId: 'clip-seq:cut:12', cameraId: 'cam-close',
      },
      {
        eventId: 'clip-seq:m-end', sourceId: 'm-end', clipId: 'clip-seq', name: 'end',
        outputFrame: 24, spanEndOutputFrameExclusive: 25, terminalHoldOwner: true,
        boundaryOrder: 0, boundarySize: 1, cutId: 'clip-seq:cut:12', cameraId: 'cam-close',
      },
    ],
    cuts: [
      {
        cutId: 'clip-seq:cut:0', clipId: 'clip-seq', cameraId: 'cam-wide',
        outputFrame: 0, spanEndOutputFrameExclusive: 12,
      },
      {
        cutId: 'clip-seq:cut:12', clipId: 'clip-seq', cameraId: 'cam-close',
        outputFrame: 12, spanEndOutputFrameExclusive: 25,
      },
    ],
    features: [],
    parity: {},
    evidence: { sourceFingerprint: 'fp-1', planFingerprint: 'd2-fp' },
  }
  const d3 = {
    schemaVersion: 1,
    kind: 'shot-camera-light-sidecar',
    destination: 'cinematic/shot-camera-light.json',
    header: {
      conventions: {
        outputFrameRate: { numerator: 24, denominator: 1 },
        timeRoundingRule: 'sourceSeconds = round6(sourceFrame / 24)',
      },
      d1PlanFingerprint: 'd1-fp',
      d2PlanFingerprint: 'd2-fp',
    },
    sequence: d1.sequence,
    cameras: [
      {
        sourceId: 'cam-wide', cameraRecordId: 'cam-wide', runtimeName: 'Wide',
        clipId: 'clip-seq', cutId: 'clip-seq:cut:0', projection: 'perspective',
        keys: [
          { outputFrame: 0, position: [0, 1.5, 8], rotation: [...IDENTITY], scale: [1, 1, 1] },
          { outputFrame: 12, position: [0.4, 1.6, 7.6], rotation: [0, -Math.sin(angleDegToRad(3) / 2), 0, Math.cos(angleDegToRad(3) / 2)], scale: [1, 1, 1] },
        ],
        focusKeys: [
          { outputFrame: 0, focusMeters: 8, forward: [0, 0, -1], aimPoint: [0, 0.5, 0] },
          { outputFrame: 12, focusMeters: 7.6, forward: [0, 0, -1], aimPoint: [0, 0.5, 0] },
        ],
        lensKeys: [
          { outputFrame: 0, cameraId: 'cam-wide', cutId: 'clip-seq:cut:0', projection: 'perspective', fovDegrees: 45, orthoHeight: null, shift: { x: 0, y: 0 } },
        ],
        binding: {},
      },
      {
        sourceId: 'cam-close', cameraRecordId: 'cam-close', runtimeName: 'Close',
        clipId: 'clip-seq', cutId: 'clip-seq:cut:12', projection: 'perspective',
        keys: [
          { outputFrame: 12, position: [0, 1, 4], rotation: [...IDENTITY], scale: [1, 1, 1] },
          { outputFrame: 24, position: [0.2, 1.1, 3.6], rotation: [...IDENTITY], scale: [1, 1, 1] },
        ],
        focusKeys: [
          { outputFrame: 12, focusMeters: 4, forward: [0, 0, -1], aimPoint: [0, 0.5, 0] },
          { outputFrame: 24, focusMeters: 3.6, forward: [0, 0, -1], aimPoint: [0, 0.5, 0] },
        ],
        lensKeys: [
          { outputFrame: 12, cameraId: 'cam-close', cutId: 'clip-seq:cut:12', projection: 'perspective', fovDegrees: 32, orthoHeight: null, shift: { x: 0, y: 0 } },
        ],
        binding: {},
      },
    ],
    orthographicCameras: [],
    cameraSelection: {
      placement: 'sidecar', basis: 'explicit-cut-spans', clipId: 'clip-seq',
      cutIds: ['clip-seq:cut:0', 'clip-seq:cut:12'],
      spans: d2.cuts.map((c) => ({ ...c, projection: 'perspective', runtimeName: c.cameraId })),
      note: '',
    },
    lens: {
      placement: 'sidecar', basis: 'per-cut-lens-keys',
      keys: [...d3CamerasLens()],
      note: '',
    },
    cuts: d2.cuts,
    lights: [
      {
        sourceId: 'spot-key', sourceKind: 'typed', kind: 'spot', status: 'sidecar',
        keys: [
          {
            outputFrame: 0, position: [0.4, 2, 0.3], rotation: [...IDENTITY],
            forward: [0, 0, -1], aimPoint: [0, 0.5, 0], aiming: true,
            intensity: 3.5, range: 12, colorSrgb: [255, 210, 150],
            colorLinear: [1, 0.644, 0.305],
            innerConeAngleDegrees: 12, outerConeAngleDegrees: 34,
            innerConeAngleTarget: angleDegToRad(12), outerConeAngleTarget: angleDegToRad(34),
            enabled: true,
          },
        ],
        conversion: { targetConeAngleUnit: 'radians', calibrationStatus: 'unverified', intensityTargetUnit: 'engine Light3D energy' },
      },
      {
        sourceId: 'point-fill', sourceKind: 'typed', kind: 'point', status: 'sidecar',
        keys: [{
          outputFrame: 0, position: [-2, 1.5, 1], rotation: [...IDENTITY], forward: [0, 0, -1],
          intensity: 1.2, range: 8, colorSrgb: [120, 160, 255], colorLinear: [0.188, 0.351, 1],
          innerConeAngleTarget: null, outerConeAngleTarget: null, enabled: true,
        }],
        conversion: { targetConeAngleUnit: 'radians', calibrationStatus: 'unverified' },
      },
    ],
    unsupportedLights: [
      { sourceId: 'area-panel', kind: 'rectangular', status: 'omitted', reason: 'area', downgradedToPoint: false },
    ],
    materials: [
      {
        sourceId: 'mat-glow', name: 'Glow', colorSpace: 'linear-rgb', blending: 'alpha-blend',
        rest: { emissive: [0.2, 0.1, 0.05], emissiveStrength: 1.5, opacity: 1, tint: [1, 1, 1] },
        keys: [
          { outputFrame: 0, emissive: [0.1, 0.1, 0.1], emissiveStrength: 1, opacity: 1, tint: [1, 1, 1], emission: [0.1, 0.1, 0.1] },
          { outputFrame: 12, emissive: [0.3, 0.2, 0.1], emissiveStrength: 4, opacity: 0.4, tint: [1, 1, 1], emission: [1.2, 0.8, 0.4] },
        ],
      },
    ],
    effects: [],
    atmosphere: [
      { feature: 'dithered-lighting', sourceId: 'presentation:ditheredLighting', destination: 'cinematic/atmosphere.json', status: 'sidecar', authored: { ditheredLighting: true }, reconstruction: '' },
      { feature: 'glow-post-pass', sourceId: 'presentation:glow', destination: 'cinematic/atmosphere.json', status: 'sidecar', authored: { glow: true }, reconstruction: '' },
      { feature: 'ordered-fog', sourceId: 'presentation:orderedFog', destination: 'cinematic/atmosphere.json', status: 'sidecar', authored: { density: 0.06, levels: 4, orderedStrength: 0.9 }, reconstruction: '' },
    ],
    nativeOnlyLighting: [],
    lightingSummary: {},
    validation: {},
    evidence: { sourceFingerprint: 'fp-1', planFingerprint: 'd3-fp', d1PlanFingerprint: 'd1-fp', d2PlanFingerprint: 'd2-fp', playbackVerified: false },
  }
  const d4 = {
    schemaVersion: 1,
    deliverySchemaVersion: 1,
    kind: 'prefab-family-delivery-plan',
    header: { engineBinaryGuessed: false },
    families: [{ familyId: 'widget', assetId: 'prefab:widget', sharedAsset: {} }],
    instances: [
      { instanceId: 'g-prefab-a', familyId: 'widget', assetId: 'prefab:widget', nodeMap: [], socketBindings: [], clipBindings: [] },
      { instanceId: 'g-prefab-b', familyId: 'widget', assetId: 'prefab:widget', nodeMap: [], socketBindings: [], clipBindings: [] },
    ],
    sharedMaterials: [], sharedTextures: [], shots: [], worstCase: {}, artifacts: [],
    exclusions: [], losses: [], issues: [],
    evidence: { sourceFingerprint: 'fp-1', planFingerprint: 'd4-fp', playbackVerified: false },
    integrity: {},
  }
  return { d1, d2, d3, d4 }
}

function d3CamerasLens() {
  return [
    { outputFrame: 0, cameraId: 'cam-wide', cutId: 'clip-seq:cut:0', projection: 'perspective', fovDegrees: 45, shift: { x: 0, y: 0 } },
    { outputFrame: 12, cameraId: 'cam-close', cutId: 'clip-seq:cut:12', projection: 'perspective', fovDegrees: 32, shift: { x: 0, y: 0 } },
  ]
}

function engineReportFromReference(parsed, sampleFrames) {
  const reference = buildNativeReference(parsed, sampleFrames)
  const events = sampleFrames.map((outputFrame) => ({
    outputFrame,
    cueIds: eventsAtOutputFrame(parsed.normalized.events, outputFrame).map((e) => e.eventId),
  }))
  const eventLog = []
  for (const ev of parsed.normalized.events) {
    if (ev.terminalHoldOwner === true) eventLog.push({ outputFrame: ev.outputFrame, eventId: ev.eventId })
    else for (let f = ev.outputFrame; f < ev.spanEndOutputFrameExclusive; f += 1) {
      eventLog.push({ outputFrame: f, eventId: ev.eventId })
    }
  }
  return {
    ok: true,
    sampleFrames,
    viewport: [640, 360],
    endFrame: 24,
    samples: reference.samples,
    eventLog,
    orderedFog: reference.orderedFog,
    unsupportedLights: parsed.normalized.unsupportedLights,
    instanceReuse: { ok: true, sharedResource: true, distinctRoots: true, instances: parsed.normalized.instances.map((i) => ({ instanceId: i.instanceId, assetId: i.assetId, nodeMapResolved: true })) },
    glb: { loaded: true, clips: ['Sequence'], replayFrames: sampleFrames.length },
    errors: [],
  }
}

describe('D5 Godot cinematic adapter contract', () => {
  it('parses D1–D4 sidecars and rejects wrong kinds, versions, fingerprints and silent area downgrades', () => {
    const ok = parseCinematicSidecars(minimalSidecars())
    expect(ok.ok).toBe(true)
    expect(ok.errors).toEqual([])
    expect(ok.normalized.events).toHaveLength(3)
    expect(ok.normalized.cuts).toHaveLength(2)
    expect(ok.normalized.sourceFingerprint).toBe('fp-1')

    const wrongVersion = minimalSidecars()
    wrongVersion.d2.schemaVersion = 2
    expect(parseCinematicSidecars(wrongVersion).errors.some((e) => e.includes('d2: schemaVersion'))).toBe(true)

    const wrongKind = minimalSidecars()
    wrongKind.d4.kind = 'unknown'
    expect(parseCinematicSidecars(wrongKind).errors.some((e) => e.includes('d4: kind'))).toBe(true)

    const wrongFp = minimalSidecars()
    wrongFp.d3.evidence.sourceFingerprint = 'fp-other'
    expect(parseCinematicSidecars(wrongFp).errors.some((e) => e.includes('fingerprint mismatch'))).toBe(true)

    const wrongParentFp = minimalSidecars()
    wrongParentFp.d3.header.d1PlanFingerprint = 'drift'
    expect(parseCinematicSidecars(wrongParentFp).errors.some((e) => e.includes('d1PlanFingerprint'))).toBe(true)

    const downgraded = minimalSidecars()
    downgraded.d3.unsupportedLights[0].downgradedToPoint = true
    expect(parseCinematicSidecars(downgraded).errors.some((e) => e.includes('silently downgraded'))).toBe(true)
  })

  it('replays half-open marker events with exact boundary order and single terminal hold', () => {
    const events = minimalSidecars().d2.events
    expect(eventsAtOutputFrame(events, 0).map((e) => e.eventId)).toEqual(['clip-seq:m-start'])
    expect(eventsAtOutputFrame(events, 11).map((e) => e.eventId)).toEqual(['clip-seq:m-start'])
    expect(eventsAtOutputFrame(events, 12).map((e) => e.eventId)).toEqual(['clip-seq:m-cut'])
    expect(eventsAtOutputFrame(events, 23).map((e) => e.eventId)).toEqual(['clip-seq:m-cut'])
    expect(eventsAtOutputFrame(events, 24).map((e) => e.eventId)).toEqual(['clip-seq:m-end'])
    const replay = replayEvents(events, [0, 11, 12, 23, 24])
    expect(replay.map((r) => r.cueIds)).toEqual([
      ['clip-seq:m-start'],
      ['clip-seq:m-start'],
      ['clip-seq:m-cut'],
      ['clip-seq:m-cut'],
      ['clip-seq:m-end'],
    ])
  })

  it('maps camera cuts on half-open spans and resolves XYZW forward', () => {
    const cuts = minimalSidecars().d3.cameraSelection.spans
    expect(mapCameraCut(cuts, 0).cameraId).toBe('cam-wide')
    expect(mapCameraCut(cuts, 11).cutId).toBe('clip-seq:cut:0')
    expect(mapCameraCut(cuts, 12).cameraId).toBe('cam-close')
    expect(mapCameraCut(cuts, 24).cameraId).toBe('cam-close')
    expect(forwardFromQuaternion(IDENTITY)).toEqual([0, 0, -1])
    const yaw90 = [0, Math.SQRT1_2, 0, Math.SQRT1_2]
    const fwd = forwardFromQuaternion(yaw90)
    expect(fwd[0]).toBeCloseTo(-1, 6)
    expect(fwd[2]).toBeCloseTo(0, 6)
    expect(directionAngleDegrees([0, 0, -1], fwd)).toBeCloseTo(90, 5)
    expect(quaternionAngleDegrees(IDENTITY, IDENTITY)).toBe(0)
    expect(quaternionAngleDegrees(IDENTITY, yaw90)).toBeCloseTo(90, 5)
    expect(radToAngleDeg(angleDegToRad(34))).toBeCloseTo(34, 9)
  })

  it('reconstructs material emission/opacity and punctual cone/energy with measured unit conversion', () => {
    const sidecars = minimalSidecars()
    const behavior = sidecars.d3.materials[0]
    const mat = reconstructMaterial(behavior, behavior.keys[1])
    expect(mat.emission).toEqual([1.2, 0.8, 0.4])
    expect(mat.opacity).toBe(0.4)
    expect(mat.transparency).toBe('TRANSPARENCY_ALPHA')
    expect(mat.emissionEnabled).toBe(true)
    const opaque = reconstructMaterial(behavior, behavior.keys[0])
    expect(opaque.transparency).toBe('TRANSPARENCY_DISABLED')

    const spot = sidecars.d3.lights[0]
    const light = reconstructLight(spot, spot.keys[0])
    expect(light.godotClass).toBe('SpotLight3D')
    expect(light.spotAngleDegrees).toBeCloseTo(34, 6)
    expect(light.spotInnerDegrees).toBeCloseTo(12, 6)
    expect(light.spotAttenuation).toBeCloseTo(1 - 12 / 34, 6)
    expect(light.energy).toBe(3.5)
    expect(light.range).toBe(12)
    expect(light.calibrationStatus).toBe('unverified')
    const point = reconstructLight(sidecars.d3.lights[1], sidecars.d3.lights[1].keys[0])
    expect(point.godotClass).toBe('OmniLight3D')
    expect(point.range).toBe(8)
    expect(reconstructLight({ kind: 'rectangular' }, {}).ok).toBe(false)
  })

  it('consumes ordered fog coverage parameters in D3 order', () => {
    const fog = orderedFogParameters(minimalSidecars().d3.atmosphere)
    expect(fog.map((f) => f.feature)).toEqual(['dithered-lighting', 'glow-post-pass', 'ordered-fog'])
    expect(fog[2].authored).toEqual({ density: 0.06, levels: 4, orderedStrength: 0.9 })
    expect(fog[2].destination).toBe('cinematic/atmosphere.json')
  })

  it('compares transforms, framing, aim, cone, event timing and materials to I0 tolerances', () => {
    const sidecars = minimalSidecars()
    const parsed = parseCinematicSidecars(sidecars)
    const frames = [0, 12, 24]
    const reference = buildNativeReference(parsed, frames)
    const engine = engineReportFromReference(parsed, frames)
    const compare = compareCinematicSamples(reference, {
      ...engine,
      events: frames.map((outputFrame) => ({ outputFrame, cueIds: eventsAtOutputFrame(parsed.normalized.events, outputFrame).map((e) => e.eventId) })),
    })
    expect(compare.failures).toEqual([])
    expect(compare.pass).toBe(true)
    expect(compare.metrics['framing-px'].checked).toBe(3)
    expect(CINEMATIC_TOLERANCES.framingOutputPixels).toBe(1)
    expect(CINEMATIC_TOLERANCES.aimDegrees).toBe(0.1)
    expect(CINEMATIC_TOLERANCES.eventTimingOutputSamples).toBe(0.5)

    // Inject a one-pixel framing error, 0.2deg aim error, cone drift,
    // material drift and a misordered cue: all deviations are recorded.
    const bad = structuredClone(engine)
    bad.samples[0].framingPx[0] += 1.5
    bad.samples[0].forward = [Math.sin(angleDegToRad(0.2)), 0, -Math.cos(angleDegToRad(0.2))]
    bad.samples[0].lights['spot-key'].spotAngleDegrees += 0.25
    bad.samples[1].materials['mat-glow'].opacity += 0.01
    bad.eventLog[0].eventId = 'wrong-cue'
    const failedCompare = compareCinematicSamples(reference, {
      ...bad,
      events: frames.map((outputFrame) => ({ outputFrame, cueIds: bad.eventLog.filter((e) => e.outputFrame === outputFrame).map((e) => e.eventId) })),
    })
    expect(failedCompare.pass).toBe(false)
    expect(failedCompare.failures.map((f) => f.kind)).toEqual(expect.arrayContaining([
      'framing-px', 'aim-degrees', 'cone-degrees', 'material-opacity', 'event-timing',
    ]))
  })

  it('retimes sidecars by four seconds and re-parses cleanly', () => {
    const original = minimalSidecars()
    const retimed = retimeSidecarsBySeconds(original, 4, 24)
    expect(retimed.shiftFrames).toBe(96)
    expect(retimed.d1.sequence.duration.outputFrame).toBe(120)
    expect(retimed.d2.events[1].outputFrame).toBe(108)
    expect(retimed.d2.events[2].outputFrame).toBe(120)
    expect(retimed.d2.cuts[1].outputFrame).toBe(108)
    expect(retimed.d3.cameraSelection.spans[1].outputFrame).toBe(108)
    expect(retimed.d3.materials[0].keys[1].outputFrame).toBe(108)
    expect(retimed.d2.events[0].outputFrame).toBe(0) // lead-in hold
    expect(parseCinematicSidecars(retimed).ok).toBe(true)
  })

  it('reports UNAVAILABLE with exact probe commands when no Godot binary resolves', async () => {
    const runner = () => ({ status: 127, stdout: '', stderr: 'not found' })
    const host = discoverGodotHost({ platform: 'darwin', pathExists: () => false, commandExists: () => false, runCommand: runner })
    expect(host.available).toBe(false)
    expect(host.status).toBe('UNAVAILABLE')
    expect(host.versionCommand).toContain('godot --version')
    const result = await runCinematicAdapter({}, { host, runCommand: runner })
    expect(result.ok).toBe(false)
    expect(result.status).toBe('UNAVAILABLE')
    expect(result.unavailable.length).toBeGreaterThan(0)
    expect(result.probeCommands).toBeUndefined()
    expect(result.contractTestsRequired).toBe(true)
  })

  it('parses the structured Godot report marker and declares versioned GDScript sources', () => {
    const report = { ok: true, adapterVersion: ADAPTER_VERSION, samples: [] }
    expect(parseGodotCinematicReport(`noise\n${'GODOT_CINEMATIC_JSON:' + JSON.stringify(report)}\n`)).toEqual(report)
    expect(parseGodotCinematicReport('no marker')).toBeNull()
    expect(parseGodotCinematicReport('GODOT_CINEMATIC_JSON:{bad')).toBeNull()
    expect(GODOT_ADAPTER_GD).toContain('const ADAPTER_VERSION := "' + ADAPTER_VERSION + '"')
    expect(GODOT_ADAPTER_GD).toContain('CONTRACT_VERSION := ' + ADAPTER_CONTRACT_VERSION)
    expect(GODOT_PROBE_GD).toContain('GODOT_CINEMATIC_JSON:')
    expect(GODOT_ADAPTER_GD).toContain('spot_angle = rad_to_deg')
    expect(GODOT_ADAPTER_GD).toContain('unproject_position')
    expect(GODOT_PROBE_GD).toContain('Adapter.ordered_fog_coverage')
  })

  it('projects native aim points into output pixels consistently', () => {
    const px = projectAimToPixels(
      { position: [0, 1.5, 8], rotation: IDENTITY },
      [0, 0.5, 0],
      45,
      640,
      360,
    )
    // Aim is 1 m below camera at 8 m depth: vertical screen below centre.
    expect(px[0]).toBeCloseTo(320, 3)
    expect(px[1]).toBeGreaterThan(180)
    expect(px[1]).toBeLessThan(360)
    expect(projectAimToPixels({ position: [0, 0, 0], rotation: [1, 0, 0, 0] }, [0, 0, -1], 45, 640, 360)).toBeNull()
  })

  it('dispatches clean-import, replay, 4s retime reimport and reuse checks with an injected runner', async () => {
    const fixture = await buildSyntheticFixture()
    const retimedFixture = await buildSyntheticFixture({ retimeSeconds: 4 })
    const host = {
      available: true, status: 'AVAILABLE', binary: '/fake/godot',
      editorVersion: '4.7.2-test', importerVersion: '4.7.2-test',
      versionCommand: '/fake/godot --version', attempted: [],
    }
    const calls = []
    let mode = 'clean'
    const runner = (bin, args) => {
      calls.push(args.join(' '))
      if (args.includes('--version')) return { status: 0, stdout: '4.7.2-test', stderr: '' }
      if (args.includes('--import')) return { status: 0, stdout: '', stderr: '' }
      const sidecars = mode === 'clean' ? fixture.sidecars : retimedFixture.sidecars
      const parsed = parseCinematicSidecars(sidecars)
      const endFrame = parsed.normalized.endFrame
      const svc = [...new Set([0, ...parsed.normalized.sampleFrames.map(Math.round)])]
        .filter((f) => f >= 0 && f < endFrame).sort((a, b) => a - b)
      const ref = buildNativeReference(parsed, svc)
      const eventLog = []
      for (const ev of parsed.normalized.events) {
        if (ev.terminalHoldOwner === true) eventLog.push({ outputFrame: ev.outputFrame, eventId: ev.eventId })
        else for (let f = ev.outputFrame; f < ev.spanEndOutputFrameExclusive; f += 1) {
          eventLog.push({ outputFrame: f, eventId: ev.eventId })
        }
      }
      const report = {
        ok: true, adapterVersion: ADAPTER_VERSION, engineVersion: '4.7.2-test',
        viewport: [640, 360], endFrame: parsed.normalized.endFrame,
        sampleFrames: svc, samples: ref.samples, eventLog,
        orderedFog: ref.orderedFog, unsupportedLights: parsed.normalized.unsupportedLights,
        nativeOnlyLighting: parsed.normalized.nativeOnlyLighting,
        instanceReuse: {
          ok: true, sharedResource: true, distinctRoots: true,
          instances: parsed.normalized.instances.map((i) => ({ instanceId: i.instanceId, assetId: i.assetId, nodeMapResolved: true })),
        },
        glb: { loaded: true, clips: ['Sequence'], replayFrames: svc.length },
        errors: [], sourceFingerprint: parsed.normalized.sourceFingerprint,
      }
      mode = 'retime'
      return { status: 0, stdout: 'GODOT_CINEMATIC_JSON:' + JSON.stringify(report) + '\n', stderr: '' }
    }
    const result = await runCinematicAdapter({}, {
      host,
      runCommand: runner,
      fixture,
      retimedFixture,
    })
    expect(result.failures).toEqual([])
    expect(result.status).toBe('TESTED')
    expect(result.ok).toBe(true)
    expect(calls.filter((c) => c.includes('--import'))).toHaveLength(2)
    expect(calls.filter((c) => c.includes('--script cinematic-probe.gd'))).toHaveLength(2)
    expect(result.retime.parityWithShiftRule).toEqual({ eventsMatch: true, cutsMatch: true })
    expect(result.phases.retimeReimport.coverage.sampleFrames.some((f) => f >= 96)).toBe(true)
  })
})
