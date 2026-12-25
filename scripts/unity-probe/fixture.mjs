/**
 * D6 (`lowpoly-modler-5pss.6.6`): deterministic synthetic fixture pack for
 * Unity batch-mode probes, plus the 4-second retime transformation.
 *
 * The sidecar shapes mirror the landed D1/D2/D3/D4 schemas
 * (`cinematicDeliveryManifest.ts`, `runtimeSequenceBake.ts`,
 * `shotCameraLightExport.ts`, `prefabFamilyDelivery.ts`). A runner may instead
 * be pointed at a real sidecar directory with `--fixture <dir>`; this synthetic
 * pack is the reproducible default and covers the delivery.md probe protocol:
 * meter reference, asymmetric XYZ marker, duplicate instances, named joint,
 * camera cuts, emitted cue order, punctual lights + area-light fallback,
 * animated material emissive/opacity, and prefab family + LOD.
 */

import { UNITY_PROBE_ADAPTER_VERSION, UNITY_PROBE_PROFILE } from './profile.mjs'

export const SYNTHETIC_FIXTURE_VERSION = 1

const FRAME_KEYS = new Set([
  'sourceFrame', 'outputFrame', 'spanEndSourceFrameExclusive',
  'spanEndOutputFrameExclusive', 'cutFrame', 'cutStartOutputFrame',
  'cutEndOutputFrameExclusive', 'endFrame', 'frame',
])
const SECONDS_KEYS = new Set(['sourceSeconds', 'outputSeconds'])

function round6(n) {
  const v = Math.round(n * 1e6) / 1e6
  return Object.is(v, -0) ? 0 : v
}

/** Shift time-typed fields and embedded `${clipId}:cut:${frame}` IDs. */
export function retimeFixtureData(value, deltaFrames, fps = UNITY_PROBE_PROFILE.fps) {
  const deltaSeconds = deltaFrames / fps
  const walk = (node) => {
    if (typeof node === 'string') {
      return node.replace(/(cut:)(\d+)/gu, (_all, prefix, frame) => `${prefix}${Number(frame) + deltaFrames}`)
    }
    if (Array.isArray(node)) return node.map(walk)
    if (node !== null && typeof node === 'object') {
      const out = {}
      for (const [key, entry] of Object.entries(node)) {
        if (typeof entry === 'number' && FRAME_KEYS.has(key)) out[key] = round6(entry + deltaFrames)
        else if (typeof entry === 'number' && SECONDS_KEYS.has(key)) out[key] = round6(entry + deltaSeconds)
        else if (key === 'sampleFrames' && Array.isArray(entry)) out[key] = entry.map((f) => round6(f + deltaFrames))
        else out[key] = walk(entry)
      }
      return out
    }
    return node
  }
  return walk(value)
}

/** Minimal valid glTF 2.0 GLB: one triangle, one material, meter + marker nodes. */
export function buildSyntheticGlb() {
  const positions = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    0, 1, 0,
  ])
  const indices = new Uint16Array([0, 1, 2])
  const posBytes = Buffer.from(positions.buffer)
  const pad = (2 - (posBytes.length % 4)) % 4
  const idxBuf = Buffer.alloc(indices.byteLength + pad)
  for (let i = 0; i < indices.length; i += 1) idxBuf.writeUInt16LE(indices[i], i * 2)
  const bin = Buffer.concat([posBytes, idxBuf])
  const json = {
    asset: { version: '2.0', generator: 'modler-unity-probe@1 synthetic fixture' },
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes: [
      { name: 'Meter_Ref', translation: [0, 1, 2], mesh: 0 },
      { name: 'joint-horn', translation: [0.3, 1.2, 2.7] },
    ],
    meshes: [{ name: 'ProbeMesh', primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
    materials: [{
      name: 'Mat_Emissive',
      pbrMetallicRoughness: { baseColorFactor: [1, 0.6, 0.2, 1] },
      emissiveFactor: [0.2, 0.1, 0],
      alphaMode: 'OPAQUE',
    }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBytes.length, target: 34962 },
      { buffer: 0, byteOffset: posBytes.length, byteLength: indices.byteLength, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
  }
  const jsonBuf = Buffer.from(JSON.stringify(json), 'utf8')
  const jsonPad = (4 - (jsonBuf.length % 4)) % 4
  const jsonChunk = Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)])
  const total = 12 + 8 + jsonChunk.length + 8 + bin.length
  const header = Buffer.alloc(12)
  header.writeUInt32LE(0x46546c67, 0) // 'glTF'
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(total, 8)
  const jsonHeader = Buffer.alloc(8)
  jsonHeader.writeUInt32LE(jsonChunk.length, 0)
  jsonHeader.writeUInt32LE(0x4e4f534a, 4) // 'JSON'
  const binHeader = Buffer.alloc(8)
  binHeader.writeUInt32LE(bin.length, 0)
  binHeader.writeUInt32LE(0x004e4942, 4) // 'BIN\0'
  return Buffer.concat([header, jsonHeader, jsonChunk, binHeader, bin])
}

/**
 * Build the synthetic fixture pack. `retimeFrames` shifts every time point
 * (clean = 0, reimport = 96 frames / 4 seconds at 24 fps).
 */
export function buildSyntheticFixturePack(options = {}) {
  const {
    retimeFrames = 0,
    fps = UNITY_PROBE_PROFILE.fps,
    deltaFrames = retimeFrames,
  } = options
  const shift = (value) => (deltaFrames === 0
    ? structuredClone(value)
    : retimeFixtureData(value, deltaFrames, fps))

  // --- D1 manifest -------------------------------------------------------
  const manifest = {
    schemaVersion: 1,
    kind: 'cinematic-delivery-plan',
    plannerVersion: 'cinematic-delivery-manifest@1',
    header: {
      adapterVersion: UNITY_PROBE_PROFILE.adapterVersion,
      profileId: 'unity-probe',
      profileVersion: 1,
      source: { documentId: 'project-unity-probe', documentName: 'Unity Probe Fixture', documentVersion: 1, fingerprint: 'synthetic-unity-probe-v1' },
      conventions: {
        source: { units: 'metres', axes: '+Y up, +Z front, right-handed (editor document space)' },
        export: { units: 'metres', axes: '+Y up, +Z toward viewer (glTF asset space); one document unit is one metre, no root scale' },
        sourceFrameRate: { numerator: 24, denominator: 1 },
        outputFrameRate: { numerator: fps, denominator: 1 },
      },
    },
    sequence: { clipId: 'seq-probe', clipName: 'Probe Sequence', endFrame: 72, duration: { outputFrame: 72, outputSeconds: 3 } },
    assets: {
      nodes: [
        { sourceId: 'meter-ref', sourceKind: 'part', name: 'Meter_Ref', runtimeName: 'Meter_Ref', exportPath: 'Meter_Ref' },
        { sourceId: 'joint-horn', sourceKind: 'group', name: 'joint-horn', runtimeName: 'joint-horn', exportPath: 'joint-horn' },
      ],
      materials: [{ sourceId: 'mat-emissive', name: 'Mat_Emissive' }],
      cameras: [
        { sourceId: 'cam-wide', name: 'Cam_Wide', projection: 'perspective' },
        { sourceId: 'cam-close', name: 'Cam_Close', projection: 'perspective' },
      ],
      prefabRoots: ['grp-src', 'grp-copy'],
    },
    events: [
      { eventId: 'seq-probe:asym-xyz', sourceId: 'asym-xyz', clipId: 'seq-probe', name: 'Asymmetric XYZ Cue', time: { sourceFrame: 0, sourceSeconds: 0, outputFrame: 0, outputSeconds: 0 }, spanEndFrameExclusive: 24, terminalHold: false },
      { eventId: 'seq-probe:relay-hold', sourceId: 'relay-hold', clipId: 'seq-probe', name: 'Relay Hold Cue', time: { sourceFrame: 24, sourceSeconds: 1, outputFrame: 24, outputSeconds: 1 }, spanEndFrameExclusive: 72, terminalHold: false },
      { eventId: 'seq-probe:end-hold', sourceId: 'end-hold', clipId: 'seq-probe', name: 'Terminal Hold', time: { sourceFrame: 72, sourceSeconds: 3, outputFrame: 72, outputSeconds: 3 }, spanEndFrameExclusive: 72, terminalHold: true },
    ],
    cuts: [
      { cutId: 'seq-probe:cut:0', clipId: 'seq-probe', cameraId: 'cam-wide', time: { sourceFrame: 0, sourceSeconds: 0, outputFrame: 0, outputSeconds: 0 } },
      { cutId: 'seq-probe:cut:36', clipId: 'seq-probe', cameraId: 'cam-close', time: { sourceFrame: 36, sourceSeconds: 1.5, outputFrame: 36, outputSeconds: 1.5 } },
    ],
    features: [
      { feature: 'camera-cuts', required: true, result: 'sidecar', profileSupport: 'sidecar', emission: 'planned', sourceIds: ['seq-probe'], reason: 'sidecar', reconstruction: 'Unity Timeline control track' },
      { feature: 'area-lights', required: false, result: 'omitted', profileSupport: 'unsupported', emission: 'planned', sourceIds: ['area-relay'], reason: 'no rectangle adapter', reconstruction: 'explicit loss report' },
    ],
    evidence: { planner: 'cinematic-delivery-manifest@1', sourceFingerprint: 'synthetic-unity-probe-v1', planFingerprint: 'synthetic-d1-plan', playbackVerified: false },
  }

  // --- D2 runtime bake sidecar ------------------------------------------
  const bake = {
    schemaVersion: 1,
    kind: 'runtime-sequence-bake-sidecar',
    destination: 'cinematic/runtime-bake.json',
    header: {
      planner: 'runtime-sequence-bake@1',
      profileId: 'unity-probe',
      conventions: {
        source: { units: 'metres', axes: '+Y up, +Z front, right-handed' },
        export: { units: 'metres', axes: '+Y up, +Z toward viewer (glTF)', quaternions: 'XYZW' },
        sourceFrameRate: { numerator: 24, denominator: 1 },
        outputFrameRate: { numerator: fps, denominator: 1 },
        eventOwnership: 'half-open [outputFrame, spanEndOutputFrameExclusive); terminal hold at end',
      },
      errorBounds: { position: 1e-4, angleDegrees: 0.1, scale: 1e-4 },
      terminalHoldFrames: 1,
    },
    sequence: { clipId: 'seq-probe', clipName: 'Probe Sequence', runtimeName: 'ProbeSequence', endFrame: 72, duration: { sourceFrame: 72, sourceSeconds: 3, outputFrame: 72, outputSeconds: 3 } },
    clips: [{
      clipId: 'seq-probe',
      name: 'Probe Sequence',
      runtimeName: 'ProbeSequence',
      sourceFrameRate: 24,
      outputFrameRate: { numerator: fps, denominator: 1 },
      sourceEndFrame: 72,
      duration: { sourceFrame: 72, sourceSeconds: 3, outputFrame: 72, outputSeconds: 3 },
      sampleFrames: [0, 12, 24, 36, 48, 60, 72],
      forcedFrames: [0, 24, 36, 72],
      tracks: [{
        sourceId: 'joint-horn',
        runtimeName: 'joint-horn',
        exportPath: 'joint-horn',
        keys: [
          { sourceFrame: 0, outputFrame: 0, sourceSeconds: 0, outputSeconds: 0, position: { x: 0.3, y: 1.2, z: 2.7 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, reason: 'start' },
          { sourceFrame: 72, outputFrame: 72, sourceSeconds: 3, outputSeconds: 3, position: { x: 0.6, y: 1.5, z: 3.1 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, reason: 'end' },
        ],
      }],
      cameraTracks: [{
        sourceId: 'cam-wide',
        runtimeName: 'Camera:cam-wide',
        exportPath: 'Camera:cam-wide',
        keys: [
          { sourceFrame: 0, outputFrame: 0, sourceSeconds: 0, outputSeconds: 0, position: { x: 0, y: 1.5, z: 8 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, reason: 'start' },
          { sourceFrame: 36, outputFrame: 36, sourceSeconds: 1.5, outputSeconds: 1.5, position: { x: 0, y: 1.5, z: 8 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, reason: 'cut' },
        ],
      }, {
        sourceId: 'cam-close',
        runtimeName: 'Camera:cam-close',
        exportPath: 'Camera:cam-close',
        keys: [
          { sourceFrame: 36, outputFrame: 36, sourceSeconds: 1.5, outputSeconds: 1.5, position: { x: 0, y: 1, z: 4 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, reason: 'cut' },
          { sourceFrame: 72, outputFrame: 72, sourceSeconds: 3, outputSeconds: 3, position: { x: 0, y: 1, z: 4 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, reason: 'end' },
        ],
      }],
      lensKeys: [
        { sourceFrame: 0, outputFrame: 0, cameraId: 'cam-wide', cutId: 'seq-probe:cut:0', projection: 'perspective', fovDegrees: 45, orthoHeight: null, shift: { x: 0, y: 0 } },
        { sourceFrame: 36, outputFrame: 36, cameraId: 'cam-close', cutId: 'seq-probe:cut:36', projection: 'perspective', fovDegrees: 32, orthoHeight: null, shift: { x: 0, y: 0 } },
      ],
      measurement: { sampleCount: 7, maxPositionErrorMeters: 0, maxAngleDegrees: 0, maxScaleError: 0, maxAimErrorDegrees: 0, budgetMet: true },
    }],
    events: [
      { eventId: 'seq-probe:asym-xyz', sourceId: 'asym-xyz', clipId: 'seq-probe', name: 'Asymmetric XYZ Cue', time: { sourceFrame: 0, sourceSeconds: 0, outputFrame: 0, outputSeconds: 0 }, spanEndSourceFrameExclusive: 24, terminalHold: false, outputFrame: 0, outputSeconds: 0, spanEndOutputFrameExclusive: 24, cutId: 'seq-probe:cut:0', cameraId: 'cam-wide', cutFrame: 0, cutStartOutputFrame: 0, cutEndOutputFrameExclusive: 36, boundaryOrder: 0, boundarySize: 1, terminalHoldOwner: false },
      { eventId: 'seq-probe:relay-hold', sourceId: 'relay-hold', clipId: 'seq-probe', name: 'Relay Hold Cue', time: { sourceFrame: 24, sourceSeconds: 1, outputFrame: 24, outputSeconds: 1 }, spanEndSourceFrameExclusive: 72, terminalHold: false, outputFrame: 24, outputSeconds: 1, spanEndOutputFrameExclusive: 72, cutId: 'seq-probe:cut:0', cameraId: 'cam-wide', cutFrame: 0, cutStartOutputFrame: 0, cutEndOutputFrameExclusive: 36, boundaryOrder: 0, boundarySize: 1, terminalHoldOwner: false },
      { eventId: 'seq-probe:end-hold', sourceId: 'end-hold', clipId: 'seq-probe', name: 'Terminal Hold', time: { sourceFrame: 72, sourceSeconds: 3, outputFrame: 72, outputSeconds: 3 }, spanEndSourceFrameExclusive: 72, terminalHold: true, outputFrame: 72, outputSeconds: 3, spanEndOutputFrameExclusive: 73, cutId: 'seq-probe:cut:36', cameraId: 'cam-close', cutFrame: 36, cutStartOutputFrame: 36, cutEndOutputFrameExclusive: 72, boundaryOrder: 0, boundarySize: 1, terminalHoldOwner: true },
    ],
    cuts: [
      { cutId: 'seq-probe:cut:0', clipId: 'seq-probe', cameraId: 'cam-wide', rigId: null, shotId: 'shot-wide', sourceFrame: 0, spanEndSourceFrameExclusive: 36, time: { sourceFrame: 0, sourceSeconds: 0, outputFrame: 0, outputSeconds: 0 }, outputFrame: 0, spanEndOutputFrameExclusive: 36, terminalHold: false, ownedEventIds: ['seq-probe:asym-xyz', 'seq-probe:relay-hold'] },
      { cutId: 'seq-probe:cut:36', clipId: 'seq-probe', cameraId: 'cam-close', rigId: null, shotId: 'shot-close', sourceFrame: 36, spanEndSourceFrameExclusive: 72, time: { sourceFrame: 36, sourceSeconds: 1.5, outputFrame: 36, outputSeconds: 1.5 }, outputFrame: 36, spanEndOutputFrameExclusive: 72, terminalHold: true, ownedEventIds: ['seq-probe:end-hold'] },
    ],
    features: [
      { feature: 'timeline-markers', status: 'sidecar', required: true, sourceIds: ['seq-probe:asym-xyz', 'seq-probe:relay-hold', 'seq-probe:end-hold'], reason: 'sidecar events', reconstruction: 'Unity Timeline SignalEmitter' },
      { feature: 'area-lights', status: 'omitted', required: false, sourceIds: ['area-relay'], reason: 'no rectangle light adapter', reconstruction: 'report loss' },
    ],
    parity: { parentedRigid: { applicable: true, pass: true, probeCount: 2, maxPositionErrorMeters: 0, maxAngleDegrees: 0 }, skinned: { applicable: false, pass: true, probeCount: 0 } },
    evidence: { sourceFingerprint: 'synthetic-unity-probe-v1', planFingerprint: 'synthetic-d2-plan', playbackVerified: false },
  }

  // --- D3 shot camera / light sidecar ------------------------------------
  const shot = {
    schemaVersion: 1,
    kind: 'shot-camera-light-sidecar',
    destination: 'cinematic/shot-camera-light.json',
    header: {
      plannerVersion: 'shot-camera-light-export@1',
      adapterVersion: UNITY_PROBE_PROFILE.adapterVersion,
      profileId: 'unity-probe',
      conventions: {
        cameraForward: 'local -Z unit forward; focus = distance along -Z (metres)',
        sourceFrameRate: { numerator: 24, denominator: 1 },
        outputFrameRate: { numerator: fps, denominator: 1 },
        units: { position: 'metres', focus: 'metres', range: 'metres', fov: 'degrees (vertical)', coneHalfAngles: 'degrees in source, 0 <= inner <= outer < 90', intensity: 'linear-multiplier (renderer-relative)' },
      },
      conversions: {
        targetConeAngleUnit: 'degrees',
        coneHalfAngleRule: 'Unity Light.spotAngle = 2 x source outer cone half angle (degrees)',
        targetDistanceUnit: 'metres',
        distanceRule: 'Source metres -> Unity metres (scale 1); Z negated for left-handedness',
        intensityTargetUnit: 'Unity Light.intensity (renderer-relative)',
        intensityRule: 'targetIntensity = sourceLinearIntensity x K_unity; K_unity unverified',
        calibrationStatus: 'unverified',
      },
      d1PlanFingerprint: 'synthetic-d1-plan',
      d2PlanFingerprint: 'synthetic-d2-plan',
    },
    cameras: [{
      sourceId: 'cam-wide', runtimeName: 'Camera:cam-wide', exportPath: 'Camera:cam-wide',
      clipId: 'seq-probe', cutId: 'seq-probe:cut:0', cameraRecordId: 'cam-wide', projection: 'perspective',
      keys: [
        { sourceFrame: 0, outputFrame: 0, sourceSeconds: 0, outputSeconds: 0, position: { x: 0, y: 1.5, z: 8 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, reason: 'start' },
        { sourceFrame: 36, outputFrame: 36, sourceSeconds: 1.5, outputSeconds: 1.5, position: { x: 0, y: 1.5, z: 8 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, reason: 'cut' },
      ],
      focusKeys: [
        { sourceFrame: 0, outputFrame: 0, sourceSeconds: 0, outputSeconds: 0, focusMeters: 8, forward: { x: 0, y: 0, z: -1 }, aimPoint: { x: 0, y: 1.5, z: 0 } },
        { sourceFrame: 36, outputFrame: 36, sourceSeconds: 1.5, outputSeconds: 1.5, focusMeters: 8, forward: { x: 0, y: 0, z: -1 }, aimPoint: { x: 0, y: 1.5, z: 0 } },
      ],
      lensKeys: [{ sourceFrame: 0, outputFrame: 0, cameraId: 'cam-wide', cutId: 'seq-probe:cut:0', projection: 'perspective', fovDegrees: 45, orthoHeight: null, shift: { x: 0, y: 0 } }],
      binding: { cameraRecordId: 'cam-wide', savedCameraBinding: null, rigId: null, shotId: 'shot-wide', worldAimPreserved: true },
    }, {
      sourceId: 'cam-close', runtimeName: 'Camera:cam-close', exportPath: 'Camera:cam-close',
      clipId: 'seq-probe', cutId: 'seq-probe:cut:36', cameraRecordId: 'cam-close', projection: 'perspective',
      keys: [
        { sourceFrame: 36, outputFrame: 36, sourceSeconds: 1.5, outputSeconds: 1.5, position: { x: 0, y: 1, z: 4 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, reason: 'cut' },
        { sourceFrame: 72, outputFrame: 72, sourceSeconds: 3, outputSeconds: 3, position: { x: 0, y: 1, z: 4 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, reason: 'end' },
      ],
      focusKeys: [
        { sourceFrame: 36, outputFrame: 36, sourceSeconds: 1.5, outputSeconds: 1.5, focusMeters: 4, forward: { x: 0, y: 0, z: -1 }, aimPoint: { x: 0, y: 1, z: 0 } },
        { sourceFrame: 72, outputFrame: 72, sourceSeconds: 3, outputSeconds: 3, focusMeters: 4, forward: { x: 0, y: 0, z: -1 }, aimPoint: { x: 0, y: 1, z: 0 } },
      ],
      lensKeys: [{ sourceFrame: 36, outputFrame: 36, cameraId: 'cam-close', cutId: 'seq-probe:cut:36', projection: 'perspective', fovDegrees: 32, orthoHeight: null, shift: { x: 0, y: 0 } }],
      binding: { cameraRecordId: 'cam-close', savedCameraBinding: null, rigId: null, shotId: 'shot-close', worldAimPreserved: true },
    }],
    orthographicCameras: [],
    cameraSelection: {
      placement: 'sidecar', basis: 'explicit-cut-spans', clipId: 'seq-probe',
      cutIds: ['seq-probe:cut:0', 'seq-probe:cut:36'],
      spans: [
        { cutId: 'seq-probe:cut:0', cameraId: 'cam-wide', outputFrame: 0, spanEndOutputFrameExclusive: 36, terminalHold: false },
        { cutId: 'seq-probe:cut:36', cameraId: 'cam-close', outputFrame: 36, spanEndOutputFrameExclusive: 72, terminalHold: true },
      ],
      note: 'Target lacks a camera-selection channel; adapter binds cut spans to Unity Timeline control track.',
    },
    lens: {
      placement: 'sidecar', basis: 'per-cut-lens-keys',
      keys: [
        { sourceFrame: 0, outputFrame: 0, cameraId: 'cam-wide', cutId: 'seq-probe:cut:0', projection: 'perspective', fovDegrees: 45, orthoHeight: null, shift: { x: 0, y: 0 } },
        { sourceFrame: 36, outputFrame: 36, cameraId: 'cam-close', cutId: 'seq-probe:cut:36', projection: 'perspective', fovDegrees: 32, orthoHeight: null, shift: { x: 0, y: 0 } },
      ],
      note: 'Lens keys stay separate from camera TRS tracks.',
    },
    cuts: [
      { cutId: 'seq-probe:cut:0', d1CutId: 'seq-probe:cut:0', clipId: 'seq-probe', cameraId: 'cam-wide', outputFrame: 0, spanEndOutputFrameExclusive: 36, projection: 'perspective', runtimeName: 'Camera:cam-wide:seq-probe:cut:0' },
      { cutId: 'seq-probe:cut:36', d1CutId: 'seq-probe:cut:36', clipId: 'seq-probe', cameraId: 'cam-close', outputFrame: 36, spanEndOutputFrameExclusive: 72, projection: 'perspective', runtimeName: 'Camera:cam-close:seq-probe:cut:36' },
    ],
    lights: [{
      sourceId: 'spot-relay', sourceKind: 'typed', kind: 'spot', status: 'sidecar',
      parentNodeId: null, aimTargetNodeId: 'meter-ref', worldAimPreserved: true,
      keys: [{
        sourceFrame: 0, outputFrame: 0, sourceSeconds: 0, outputSeconds: 0,
        position: { x: 0, y: 3, z: 2 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        forward: { x: 0, y: 0, z: -1 },
        aimPoint: { x: 0, y: 1, z: 2 },
        aiming: true,
        intensity: 2.0,
        range: 6.0,
        rangeTarget: 6.0,
        colorSrgb: [255, 220, 180],
        colorLinear: [1, 0.716, 0.456],
        innerConeAngleDegrees: 12,
        outerConeAngleDegrees: 28,
        innerConeAngleTarget: 12,
        outerConeAngleTarget: 28,
        enabled: true,
        diagnostics: [],
      }],
    }],
    unsupportedLights: [{
      sourceId: 'area-relay', kind: 'rectangular', status: 'omitted',
      reason: 'Unity built-in/glTFast punctual import cannot represent a rectangular area emitter without a rectangle-light adapter',
      width: 2.0, height: 0.5, range: 5.0, downgradedToPoint: false,
    }],
    materials: [{
      sourceId: 'mat-emissive', name: 'Mat_Emissive', colorSpace: 'linear-rgb', blending: 'opaque',
      laneProperties: ['emissiveStrength', 'opacity'],
      rest: { emissive: [0.2, 0.1, 0], emissiveStrength: 1, opacity: 1, tint: [1, 1, 1] },
      keys: [
        { sourceFrame: 0, outputFrame: 0, sourceSeconds: 0, outputSeconds: 0, emissive: [0.2, 0.1, 0], emissiveStrength: 1, opacity: 1, tint: [1, 1, 1], emission: [0.2, 0.1, 0] },
        { sourceFrame: 24, outputFrame: 24, sourceSeconds: 1, outputSeconds: 1, emissive: [0.2, 0.1, 0], emissiveStrength: 4, opacity: 0.4, tint: [1, 1, 1], emission: [0.8, 0.4, 0] },
      ],
      fogOrdering: 'surface -> emissive -> ordered fog -> glow/display post pass',
      glowResponse: 'native bloom is a post pass; profile carries authored flag',
    }],
    effects: [
      { feature: 'area-lights', required: false, status: 'omitted', sourceIds: ['area-relay'], reason: 'no rectangle adapter', reconstruction: 'explicit loss report', sidecarDestination: 'cinematic/lighting.json', emitted: false },
      { feature: 'glow-post-pass', required: false, status: 'omitted', sourceIds: ['presentation:glow'], reason: 'no URP bloom calibration', reconstruction: 'runtime post pass', sidecarDestination: 'cinematic/lighting.json', emitted: false },
      { feature: 'fog', required: false, status: 'omitted', sourceIds: ['presentation:fog'], reason: 'ordered fog requires shader reconstruction', reconstruction: 'runtime shader', sidecarDestination: 'cinematic/atmosphere.json', emitted: false },
    ],
    atmosphere: [],
    nativeOnlyLighting: [],
    lightingSummary: {
      emittedPointLights: [], emittedSpotLights: ['spot-relay'], emittedDirectionalLights: [],
      unsupportedAreaLights: ['area-relay'], animatedMaterialIds: ['mat-emissive'],
      sidecarEffectIds: [], omittedEffectIds: ['area-lights', 'glow-post-pass', 'fog'], errorEffectIds: [],
      nativeOnlyLineCount: 0,
    },
    evidence: { planner: 'shot-camera-light-export@1', sourceFingerprint: 'synthetic-unity-probe-v1', planFingerprint: 'synthetic-d3-plan', d1PlanFingerprint: 'synthetic-d1-plan', d2PlanFingerprint: 'synthetic-d2-plan', playbackVerified: false },
  }

  // --- D4 prefab family manifest ----------------------------------------
  const prefabIndex = {
    schemaVersion: 1,
    deliverySchemaVersion: 1,
    kind: 'prefab-family-delivery-plan',
    plannerVersion: 'prefab-family-delivery@1',
    header: {
      adapterVersion: UNITY_PROBE_ADAPTER_VERSION,
      source: { documentId: 'project-unity-probe', fingerprint: 'synthetic-unity-probe-v1' },
      engineBinaryGuessed: false,
    },
    families: [{
      familyId: 'probe-family', assetId: 'prefab:probe-family', sourceRootId: 'grp-src', rootKind: 'group', name: 'Probe Family',
      sharedAsset: {
        partIds: ['meter-ref'], groupIds: ['grp-src', 'grp-copy'],
        estimatedTriangles: 1, measuredTriangles: null, estimatedPrimitives: 1, measuredPrimitives: null,
        materialIds: ['mat-emissive'], textureIds: [], textureMemoryEstimatedBytes: 0,
        sockets: [{ groupId: 'grp-src', name: 'mount-horn', role: 'socket', spanM: 0.25 }],
        clips: [{ clipId: 'seq-probe', trackNodeIds: ['joint-horn'] }],
      },
      lodVariants: [
        { lodId: 'lod0', level: 0, variantId: 'probe-family:lod0', isSource: true, qualified: true, counts: { estimatedTriangles: 1 } },
        { lodId: 'lod1', level: 1, variantId: 'probe-family:lod1', isSource: false, qualified: true, counts: { estimatedTriangles: 1 } },
      ],
    }],
    instances: [
      { instanceId: 'grp-src', familyId: 'probe-family', assetId: 'prefab:probe-family', rootId: 'grp-src', lodId: 'lod0', lodVariantId: 'probe-family:lod0', materialIds: ['mat-emissive'] },
      { instanceId: 'grp-copy', familyId: 'probe-family', assetId: 'prefab:probe-family', rootId: 'grp-copy', lodId: 'lod1', lodVariantId: 'probe-family:lod1', materialIds: ['mat-emissive'] },
    ],
    exclusions: [],
    evidence: { planner: 'prefab-family-delivery@1', sourceFingerprint: 'synthetic-unity-probe-v1', planFingerprint: 'synthetic-d4-plan', playbackVerified: false },
  }
  const prefabFamily = {
    schemaVersion: 1,
    kind: 'prefab-family-manifest',
    familyId: 'probe-family', assetId: 'prefab:probe-family', sourceRootId: 'grp-src',
    instances: prefabIndex.instances,
    socketBindings: [{ sourceGroupId: 'grp-src', instanceGroupId: 'grp-copy', name: 'mount-horn', role: 'socket', spanM: 0.25, preserved: true }],
    clipBindings: [{ clipId: 'seq-probe', instanceNodeId: 'joint-horn', sourceNodeId: 'joint-horn' }],
  }

  const shifted = {
    'cinematic-manifest.json': shift(manifest),
    'cinematic/runtime-bake.json': shift(bake),
    'cinematic/shot-camera-light.json': shift(shot),
    'cinematic/camera-cuts.json': shift({ cuts: shot.cuts, cameraSelection: shot.cameraSelection, lens: shot.lens }),
    'cinematic/lighting.json': shift({ lights: shot.lights, unsupportedLights: shot.unsupportedLights, materials: shot.materials, effects: shot.effects }),
    'cinematic/atmosphere.json': shift({ atmosphere: shot.atmosphere, effects: shot.effects.filter((e) => e.feature === 'fog') }),
    'prefabs/prefab-families.json': shift(prefabIndex),
    'prefabs/probe-family.json': shift(prefabFamily),
  }

  const files = {}
  for (const [destination, data] of Object.entries(shifted)) {
    files[destination] = `${JSON.stringify(data, null, 2)}\n`
  }
  files['models/model.glb'] = buildSyntheticGlb()

  return {
    schemaVersion: SYNTHETIC_FIXTURE_VERSION,
    retimeFrames: deltaFrames,
    retimeSeconds: round6(deltaFrames / fps),
    fps,
    files,
    data: shifted,
  }
}
