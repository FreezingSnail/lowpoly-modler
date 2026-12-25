/**
 * D7 (`lowpoly-modler-5pss.6.7`): disposable synthetic fixture generator.
 *
 * Emits a minimal valid glTF 2.0 binary (`model.glb`) plus D1–D4-shaped JSON
 * sidecars, a native reference sample set, and a +4 s retimed variant. The
 * fixture deliberately contains the probe protocol markers from `delivery.md`:
 * a 1 m reference cube, an asymmetric XYZ marker (1, 2, 3 m), a named joint,
 * duplicate prefab instances, two explicit camera cuts, ordered events
 * (including a terminal hold), animated material emission, a spot + point
 * light and one excluded rectangular area emitter.
 *
 * Pure Node.js (no editor, no engine bytes guessed, no landed module edited).
 */
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gltfPositionToUnrealCm, gltfQuaternionToUnreal, round6 } from './contract.mjs'

export const UNREAL_FIXTURE_VERSION = 'unreal-probe-fixture@1'
export const FIXTURE_FPS = 24
export const RETIME_SECONDS = 4
export const RETIME_FRAMES = RETIME_SECONDS * FIXTURE_FPS // 96 frames at 24 fps

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }
function rotY(deg) {
  const h = (deg * Math.PI) / 360
  return { x: 0, y: round6(Math.sin(h)), z: 0, w: round6(Math.cos(h)) }
}

/** Minimal indexed unit cube (1 m side), centred at the origin. */
function cubeGeometry(size = 1) {
  const h = size / 2
  const positions = [
    -h, -h, -h, h, -h, -h, h, h, -h, -h, h, -h,
    -h, -h, h, h, -h, h, h, h, h, -h, h, h,
  ]
  const indices = [
    0, 2, 1, 0, 3, 2,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    2, 3, 7, 2, 7, 6,
    0, 4, 7, 0, 7, 3,
    1, 2, 6, 1, 6, 5,
  ]
  return { positions, indices }
}

function pad4(n) {
  return (n + 3) & ~3
}

/** Build a valid glTF 2.0 GLB with nodes, cameras, material and TRS animation. */
export function buildSyntheticGlb() {
  const cube = cubeGeometry(1)
  const small = cubeGeometry(0.2)
  const chunks = []
  let offset = 0
  const addBufferView = (bytes, target) => {
    const paddedLen = pad4(bytes.byteLength)
    const buf = Buffer.alloc(paddedLen)
    bytes.copy(buf)
    const view = { buffer: 0, byteOffset: offset, byteLength: bytes.byteLength }
    if (target !== undefined) view.target = target
    chunks.push(buf)
    offset += paddedLen
    return { bufferView: views.length, byteOffset: 0 }
  }
  const views = []
  const addView = (bytes, target) => {
    const ref = addBufferView(bytes, target)
    views.push({ buffer: 0, byteOffset: offset - pad4(bytes.byteLength), byteLength: bytes.byteLength, ...(target === undefined ? {} : { target }) })
    return ref.bufferView
  }
  const f32 = (arr) => Buffer.from(new Float32Array(arr).buffer)
  const u16 = (arr) => Buffer.from(new Uint16Array(arr).buffer)

  const posCube = addView(f32(cube.positions), 34962)
  const idxCube = addView(u16(cube.indices), 34963)
  const posSmall = addView(f32(small.positions), 34962)
  const idxSmall = addView(u16(small.indices), 34963)
  const times = addView(f32([0, 0.5, 1]), 34962)
  const markerTranslations = addView(f32([1, 2, 3, 1.5, 2, 3, 2, 2, 3]), 34962)
  const jointTranslations = addView(f32([0, 1.5, 0, 0, 1.6, 0.1, 0, 1.5, 0.2]), 34962)

  const gltf = {
    asset: {
      version: '2.0',
      generator: 'lowpoly-modler unreal-probe fixture@1 (synthetic; no engine binary guessed)',
      extras: { modlerUnrealProbe: UNREAL_FIXTURE_VERSION, units: 'metres', axes: '+Y up, +Z toward viewer, right-handed' },
    },
    scene: 0,
    scenes: [{ name: 'UnrealProbe', nodes: [0, 1, 2, 3, 4, 5, 6, 7, 8] }],
    nodes: [
      { name: 'RefMeter', mesh: 0, translation: [0, 0.5, 0], extras: { stableId: 'ref-meter', role: 'metre-reference' } },
      { name: 'MarkerXYZ', mesh: 1, translation: [1, 2, 3], extras: { stableId: 'marker-xyz', role: 'asymmetric-xyz-marker' } },
      { name: 'JointNeck', translation: [0, 1.5, 0], extras: { stableId: 'joint-neck', role: 'named-joint' } },
      { name: 'ProbeFamily_Source', mesh: 1, translation: [-2, 0.5, 0], extras: { stableId: 'grp-source', prefabFamily: 'prefab:probe-family' } },
      { name: 'ProbeFamily_Copy', mesh: 1, translation: [2, 0.5, 0], extras: { stableId: 'grp-copy', prefabFamily: 'prefab:probe-family', instanceOf: 'grp-source' } },
      { name: 'CamWide', camera: 0, translation: [0, 1.5, 8], extras: { stableId: 'cam-wide', role: 'saved-camera' } },
      { name: 'CamClose', camera: 1, translation: [0, 1, 4], extras: { stableId: 'cam-close', role: 'saved-camera' } },
      { name: 'SpotKey', translation: [2, 3, 2], extras: { stableId: 'spot-key', role: 'punctual-spot', coneInnerDegrees: 12, coneOuterDegrees: 34, rangeMetres: 12 } },
      { name: 'PointFill', translation: [-2, 2, 1], extras: { stableId: 'point-fill', role: 'punctual-point', rangeMetres: 8 } },
    ],
    cameras: [
      { name: 'CamWide', type: 'perspective', perspective: { yfov: 45 * Math.PI / 180, znear: 0.1, zfar: 100 } },
      { name: 'CamClose', type: 'perspective', perspective: { yfov: 32 * Math.PI / 180, znear: 0.1, zfar: 100 } },
    ],
    meshes: [
      { name: 'RefMeterMesh', primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] },
      { name: 'MarkerMesh', primitives: [{ attributes: { POSITION: 2 }, indices: 3, material: 1 }] },
    ],
    materials: [
      { name: 'MatBody', pbrMetallicRoughness: { baseColorFactor: [0.78, 0.47, 0.24, 1], metallicFactor: 0, roughnessFactor: 1 } },
      { name: 'MatEmissive', emissiveFactor: [0.2, 0.6, 1], pbrMetallicRoughness: { baseColorFactor: [0.2, 0.4, 0.8, 1] } },
    ],
    accessors: [
      { bufferView: posCube, componentType: 5126, count: 8, type: 'VEC3', min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5] },
      { bufferView: idxCube, componentType: 5123, count: 36, type: 'SCALAR' },
      { bufferView: posSmall, componentType: 5126, count: 8, type: 'VEC3', min: [-0.1, -0.1, -0.1], max: [0.1, 0.1, 0.1] },
      { bufferView: idxSmall, componentType: 5123, count: 36, type: 'SCALAR' },
      { bufferView: times, componentType: 5126, count: 3, type: 'SCALAR', min: [0], max: [1] },
      { bufferView: markerTranslations, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: jointTranslations, componentType: 5126, count: 3, type: 'VEC3' },
    ],
    bufferViews: views,
    buffers: [{ byteLength: offset }],
    animations: [{
      name: 'ProbeSequence',
      channels: [
        { sampler: 0, target: { node: 1, path: 'translation' } },
        { sampler: 1, target: { node: 2, path: 'translation' } },
      ],
      samplers: [
        { input: 4, output: 5, interpolation: 'LINEAR' },
        { input: 4, output: 6, interpolation: 'LINEAR' },
      ],
    }],
  }

  const jsonBytes = Buffer.from(JSON.stringify(gltf), 'utf8')
  const jsonPadded = Buffer.alloc(pad4(jsonBytes.byteLength), 0x20)
  jsonBytes.copy(jsonPadded)
  const binBytes = Buffer.concat(chunks)
  const totalLength = 12 + 8 + jsonPadded.byteLength + 8 + binBytes.byteLength
  const header = Buffer.alloc(12)
  header.writeUInt32LE(0x46546c67, 0)
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(totalLength, 8)
  const jsonHeader = Buffer.alloc(8)
  jsonHeader.writeUInt32LE(jsonPadded.byteLength, 0)
  jsonHeader.writeUInt32LE(0x4e4f534a, 4)
  const binHeader = Buffer.alloc(8)
  binHeader.writeUInt32LE(binBytes.byteLength, 0)
  binHeader.writeUInt32LE(0x004e4942, 4)
  return Buffer.concat([header, jsonHeader, jsonPadded, binHeader, binBytes])
}

function cameraKey(outputFrame, eye, fovDegrees, focus, rot, cameraId, cutId) {
  return {
    sourceFrame: outputFrame,
    outputFrame,
    sourceSeconds: round6(outputFrame / FIXTURE_FPS),
    outputSeconds: round6(outputFrame / FIXTURE_FPS),
    position: eye,
    rotation: rot,
    scale: { x: 1, y: 1, z: 1 },
    forward: { x: 0, y: 0, z: -1 },
    aimPoint: { x: eye.x, y: eye.y, z: round6(eye.z - focus) },
    focusMeters: focus,
    fovDegrees,
    cameraId,
    cutId,
    lens: {
      sourceFrame: outputFrame,
      outputFrame,
      cameraId,
      cutId,
      projection: 'perspective',
      fovDegrees,
      orthoHeight: null,
      shift: { x: 0, y: 0 },
    },
  }
}

function buildSidecars(offsetFrames = 0) {
  const shift = (f) => f + offsetFrames
  const durationFrames = shift(24)
  const durationSeconds = round6(durationFrames / FIXTURE_FPS)
  const cut0 = { frame: shift(0), cameraId: 'cam-wide' }
  const cut1 = { frame: shift(12), cameraId: 'cam-close' }
  const cuts = [
    {
      cutId: `seq-probe:cut:${cut0.frame}`,
      d1CutId: `seq-probe:cut:${cut0.frame}`,
      clipId: 'seq-probe',
      cameraId: 'cam-wide',
      runtimeName: 'CamWide',
      projection: 'perspective',
      rigId: null,
      shotId: `seq-probe:cut:${cut0.frame}`,
      sourceFrame: cut0.frame,
      spanEndSourceFrameExclusive: cut1.frame,
      outputFrame: cut0.frame,
      spanEndOutputFrameExclusive: cut1.frame,
      terminalHold: false,
      ownedEventIds: ['seq-probe:evt:alpha'],
    },
    {
      cutId: `seq-probe:cut:${cut1.frame}`,
      d1CutId: `seq-probe:cut:${cut1.frame}`,
      clipId: 'seq-probe',
      cameraId: 'cam-close',
      runtimeName: 'CamClose',
      projection: 'perspective',
      rigId: null,
      shotId: `seq-probe:cut:${cut1.frame}`,
      sourceFrame: cut1.frame,
      spanEndSourceFrameExclusive: durationFrames,
      outputFrame: cut1.frame,
      spanEndOutputFrameExclusive: durationFrames,
      terminalHold: true,
      ownedEventIds: ['seq-probe:evt:beta', 'seq-probe:evt:gamma', 'seq-probe:evt:terminal'],
    },
  ]
  const events = [
    {
      eventId: 'seq-probe:evt:alpha', sourceId: 'evt-alpha', clipId: 'seq-probe', name: 'alpha',
      outputFrame: shift(0), outputSeconds: round6(shift(0) / FIXTURE_FPS),
      spanEndOutputFrameExclusive: shift(12), spanEndSourceFrameExclusive: shift(12),
      cutId: cuts[0].cutId, cameraId: 'cam-wide', cutFrame: cut0.frame,
      cutStartOutputFrame: cut0.frame, cutEndOutputFrameExclusive: cut1.frame,
      boundaryOrder: 0, boundarySize: 1, terminalHold: false, terminalHoldOwner: false,
    },
    {
      eventId: 'seq-probe:evt:beta', sourceId: 'evt-beta', clipId: 'seq-probe', name: 'beta',
      outputFrame: shift(12), outputSeconds: round6(shift(12) / FIXTURE_FPS),
      spanEndOutputFrameExclusive: durationFrames, spanEndSourceFrameExclusive: durationFrames,
      cutId: cuts[1].cutId, cameraId: 'cam-close', cutFrame: cut1.frame,
      cutStartOutputFrame: cut1.frame, cutEndOutputFrameExclusive: durationFrames,
      boundaryOrder: 0, boundarySize: 2, terminalHold: false, terminalHoldOwner: false,
    },
    {
      eventId: 'seq-probe:evt:gamma', sourceId: 'evt-gamma', clipId: 'seq-probe', name: 'gamma',
      outputFrame: shift(12), outputSeconds: round6(shift(12) / FIXTURE_FPS),
      spanEndOutputFrameExclusive: durationFrames, spanEndSourceFrameExclusive: durationFrames,
      cutId: cuts[1].cutId, cameraId: 'cam-close', cutFrame: cut1.frame,
      cutStartOutputFrame: cut1.frame, cutEndOutputFrameExclusive: durationFrames,
      boundaryOrder: 1, boundarySize: 2, terminalHold: false, terminalHoldOwner: false,
    },
    {
      eventId: 'seq-probe:evt:terminal', sourceId: 'evt-terminal', clipId: 'seq-probe', name: 'terminal-hold',
      outputFrame: durationFrames, outputSeconds: durationSeconds,
      spanEndOutputFrameExclusive: durationFrames + 1, spanEndSourceFrameExclusive: durationFrames + 1,
      cutId: cuts[1].cutId, cameraId: 'cam-close', cutFrame: cut1.frame,
      cutStartOutputFrame: cut1.frame, cutEndOutputFrameExclusive: durationFrames,
      boundaryOrder: 0, boundarySize: 1, terminalHold: true, terminalHoldOwner: true,
    },
  ]
  const lensKeys = cuts.flatMap((cut) => [cut.outputFrame, cut.spanEndOutputFrameExclusive - 1].map((f) => ({
    sourceFrame: f,
    outputFrame: f,
    sourceSeconds: round6(f / FIXTURE_FPS),
    outputSeconds: round6(f / FIXTURE_FPS),
    cameraId: cut.cameraId,
    cutId: cut.cutId,
    projection: 'perspective',
    fovDegrees: cut.cameraId === 'cam-wide' ? 45 : 32,
    orthoHeight: null,
    shift: { x: 0, y: 0 },
  })))
  const cameras = [
    {
      sourceId: 'cam-wide', runtimeName: 'CamWide', exportPath: 'CamWide', clipId: 'seq-probe',
      cutId: cuts[0].cutId, cameraRecordId: 'cam-wide', projection: 'perspective',
      keys: [
        cameraKey(cut0.frame, { x: 0, y: 1.5, z: 8 }, 45, 8, { ...IDENTITY }, 'cam-wide', cuts[0].cutId),
        cameraKey(cut1.frame - 1, { x: 0.5, y: 1.6, z: 7.5 }, 40, 7.5, rotY(-3), 'cam-wide', cuts[0].cutId),
      ],
      focusKeys: [],
      lensKeys: lensKeys.filter((k) => k.cutId === cuts[0].cutId),
      binding: { cameraRecordId: 'cam-wide', savedCameraBinding: null, rigId: null, shotId: cuts[0].cutId, worldAimPreserved: true },
    },
    {
      sourceId: 'cam-close', runtimeName: 'CamClose', exportPath: 'CamClose', clipId: 'seq-probe',
      cutId: cuts[1].cutId, cameraRecordId: 'cam-close', projection: 'perspective',
      keys: [
        cameraKey(cut1.frame, { x: 0, y: 1, z: 4 }, 32, 4, rotY(2), 'cam-close', cuts[1].cutId),
        cameraKey(durationFrames - 1, { x: 0.2, y: 1.1, z: 3.6 }, 28, 3.6, rotY(4), 'cam-close', cuts[1].cutId),
      ],
      focusKeys: [],
      lensKeys: lensKeys.filter((k) => k.cutId === cuts[1].cutId),
      binding: { cameraRecordId: 'cam-close', savedCameraBinding: null, rigId: null, shotId: cuts[1].cutId, worldAimPreserved: true },
    },
  ]
  for (const camera of cameras) {
    camera.focusKeys = camera.keys.map((k) => ({
      sourceFrame: k.sourceFrame, outputFrame: k.outputFrame,
      sourceSeconds: k.outputSeconds, outputSeconds: k.outputSeconds,
      focusMeters: k.focusMeters, forward: { x: 0, y: 0, z: -1 }, aimPoint: k.aimPoint,
    }))
  }
  const spot = {
    sourceId: 'spot-key', sourceKind: 'typed', kind: 'spot', status: 'exact',
    parentNodeId: null, aimTargetNodeId: 'marker-xyz', worldAimPreserved: true,
    keys: [cut0.frame, cut1.frame, durationFrames - 1].map((f) => ({
      sourceFrame: f, outputFrame: f, sourceSeconds: round6(f / FIXTURE_FPS), outputSeconds: round6(f / FIXTURE_FPS),
      position: { x: 2, y: 3, z: 2 }, rotation: { ...IDENTITY },
      forward: { x: 0, y: 0, z: -1 }, aimPoint: { x: 1, y: 2, z: 3 }, aiming: true,
      intensity: 2.5, range: 12, rangeTarget: 1200,
      colorSrgb: [255, 220, 180], colorLinear: [1, 0.715, 0.456],
      innerConeAngleDegrees: 12, outerConeAngleDegrees: 34,
      innerConeAngleTarget: 12, outerConeAngleTarget: 34,
      enabled: true, diagnostics: [],
    })),
  }
  const point = {
    sourceId: 'point-fill', sourceKind: 'typed', kind: 'point', status: 'exact',
    parentNodeId: null, aimTargetNodeId: null, worldAimPreserved: true,
    keys: [cut0.frame, durationFrames - 1].map((f) => ({
      sourceFrame: f, outputFrame: f, sourceSeconds: round6(f / FIXTURE_FPS), outputSeconds: round6(f / FIXTURE_FPS),
      position: { x: -2, y: 2, z: 1 }, rotation: { ...IDENTITY },
      forward: { x: 0, y: 0, z: -1 }, aimPoint: null, aiming: false,
      intensity: 1.5, range: 8, rangeTarget: 800,
      colorSrgb: [180, 210, 255], colorLinear: [0.456, 0.658, 1],
      innerConeAngleDegrees: null, outerConeAngleDegrees: null,
      innerConeAngleTarget: null, outerConeAngleTarget: null,
      enabled: true, diagnostics: [],
    })),
  }
  const materials = [{
    sourceId: 'mat-emissive', name: 'MatEmissive', colorSpace: 'linear-rgb', blending: 'opaque',
    laneProperties: ['emissiveStrength', 'opacity'],
    rest: { emissive: [0.2, 0.6, 1], emissiveStrength: 1, opacity: 1, tint: [1, 1, 1] },
    keys: [cut0.frame, cut1.frame, durationFrames - 1].map((f) => ({
      sourceFrame: f, outputFrame: f, sourceSeconds: round6(f / FIXTURE_FPS), outputSeconds: round6(f / FIXTURE_FPS),
      emissive: [0.2, 0.6, 1], emissiveStrength: f === cut1.frame ? 4 : 1,
      opacity: f === cut1.frame ? 0.7 : 1, tint: [1, 1, 1],
      emission: [0.2, 0.6, 1].map((c) => round6(c * (f === cut1.frame ? 4 : 1))),
    })),
    fogOrdering: 'surface shading → emissive response → ordered fog → glow/display pass',
    glowResponse: 'native bloom is a post pass; not baked',
  }]
  const shot = {
    schemaVersion: 1,
    kind: 'shot-camera-light-sidecar',
    destination: 'cinematic/shot-camera-light.json',
    header: {
      plannerVersion: 'shot-camera-light-export@1',
      profileId: 'candidate-punctual-channel',
      profileEvidenceStatus: 'unverified',
      conventions: {
        outputFrameRate: { numerator: FIXTURE_FPS, denominator: 1 },
        sourceFrameRate: { numerator: FIXTURE_FPS, denominator: 1 },
        cameraForward: 'local -Z unit forward; focus = distance along -Z (metres)',
        units: {
          position: 'metres', focus: 'metres', range: 'metres',
          fov: 'degrees (vertical)', intensity: 'linear-multiplier (renderer-relative)',
        },
        timeRoundingRule: 'half-open [frame, nextFrame); terminal hold at endFrame',
        eventOwnership: 'half-open',
      },
      conversions: {
        sourceIntensityUnit: 'linear-multiplier',
        targetConeAngleUnit: 'degrees',
        targetDistanceUnit: 'centimetres',
        distanceRule: 'targetCm = sourceMetres × 100 (candidate; Unreal 1 uu = 1 cm)',
        intensityTargetUnit: 'candela (point/spot), lux (directional) × unverified K',
        intensityRule: 'targetIntensity = sourceLinearIntensity × K(profile, renderer)',
        calibrationStatus: 'unverified',
        rendererRelativeWarning: 'Intensity is renderer-relative; requires host calibration.',
      },
      materialNotes: {
        colorSpace: 'linear-rgb emissive / linear-rgb tint; authored sRGB base colour',
        blending: 'opaque when opacity = 1, alpha-blend otherwise',
        emissiveResponse: 'linear emissive × emissiveStrength',
        fogOrdering: 'surface → emissive → ordered fog → glow/display',
        glowResponse: 'native bloom is a post pass',
      },
    },
    cameras,
    orthographicCameras: [],
    cameraSelection: {
      placement: 'sidecar', basis: 'explicit-cut-spans', clipId: 'seq-probe',
      cutIds: cuts.map((c) => c.cutId), spans: cuts,
      note: 'Adapter must author MovieSceneCameraCutSection spans; selection is not a GLB channel.',
    },
    lens: { placement: 'sidecar', basis: 'per-cut-lens-keys', keys: lensKeys, note: 'Vertical FOV; UE horizontal candidate conversion unverified.' },
    cuts,
    lights: [spot, point],
    unsupportedLights: [
      { sourceId: 'area-fill', kind: 'rectangular', status: 'omitted', reason: 'native area emitter has no exact Unreal point fallback', downgradedToPoint: false, width: 2, height: 1, range: 6 },
    ],
    materials,
    effects: [
      { feature: 'camera-cuts', required: true, status: 'sidecar', sourceIds: ['seq-probe'], reason: 'camera selection is sidecar data', reconstruction: 'MovieSceneCameraCutTrack sections from half-open cut spans', sidecarDestination: 'cinematic/camera-cuts.json', emitted: true },
      { feature: 'point-lights', required: false, status: 'exact', sourceIds: ['point-fill'], reason: 'candidate punctual channel', reconstruction: 'Unreal PointLight actor', sidecarDestination: null, emitted: true },
      { feature: 'spot-lights', required: false, status: 'exact', sourceIds: ['spot-key'], reason: 'candidate punctual channel', reconstruction: 'Unreal SpotLight actor with cone degrees', sidecarDestination: null, emitted: true },
      { feature: 'area-lights', required: false, status: 'omitted', sourceIds: ['area-fill'], reason: 'no silent area-to-point downgrade', reconstruction: 'requires tested RectLight adapter', sidecarDestination: null, emitted: false },
      { feature: 'glow-post-pass', required: false, status: 'omitted', sourceIds: ['presentation:glow'], reason: 'native bloom post pass not baked into emission', reconstruction: 'runtime post process volume', sidecarDestination: null, emitted: false },
    ],
    atmosphere: [],
    nativeOnlyLighting: [],
    lightingSummary: {
      emittedPointLights: ['point-fill'], emittedSpotLights: ['spot-key'], emittedDirectionalLights: [],
      unsupportedAreaLights: ['area-fill'], animatedMaterialIds: ['mat-emissive'],
      sidecarEffectIds: ['camera-cuts'], omittedEffectIds: ['area-lights', 'glow-post-pass'], errorEffectIds: [],
      nativeOnlyLineCount: 0,
    },
    validation: { ok: true, errors: [], warnings: [] },
    evidence: { planner: 'shot-camera-light-export@1', playbackVerified: false },
  }

  const bake = {
    schemaVersion: 1,
    kind: 'runtime-sequence-bake-sidecar',
    destination: 'cinematic/runtime-bake.json',
    header: {
      conventions: {
        sourceFrameRate: { numerator: FIXTURE_FPS, denominator: 1 },
        outputFrameRate: { numerator: FIXTURE_FPS, denominator: 1 },
        eventOwnership: 'half-open [outputFrame, spanEndOutputFrameExclusive); one terminal hold at endFrame',
      },
    },
    sequence: { clipId: 'seq-probe', clipName: 'Probe', runtimeName: 'Probe', endFrame: durationFrames, loop: false, duration: { outputFrame: durationFrames, outputSeconds: durationSeconds } },
    clips: [{
      clipId: 'seq-probe', name: 'Probe', runtimeName: 'Probe', outputFrameRate: { numerator: FIXTURE_FPS, denominator: 1 },
      sourceEndFrame: durationFrames, duration: { outputFrame: durationFrames, outputSeconds: durationSeconds },
    }],
    cuts,
    events,
    features: [],
    parity: { parentedRigid: { applicable: false, pass: false }, skinned: { applicable: false, pass: false } },
    evidence: { playbackVerified: false },
  }

  const prefabs = {
    schemaVersion: 1,
    deliverySchemaVersion: 1,
    kind: 'prefab-family-delivery-plan',
    plannerVersion: 'prefab-family-delivery@1',
    status: 'ready',
    ok: true,
    readyToWrite: true,
    header: { conventions: { source: { units: 'metres', axes: '+Y up, +Z front, right-handed' }, export: { units: 'metres', axes: '+Y up, +Z toward viewer' } } },
    families: [{
      familyId: 'probe-family', assetId: 'prefab:probe-family', sourceRootId: 'grp-source', rootKind: 'group', name: 'ProbeFamily',
      sharedAsset: {
        partIds: ['part-source'], groupIds: ['grp-source'],
        estimatedTriangles: 12, measuredTriangles: null, estimatedPrimitives: 1, measuredPrimitives: null,
        materialIds: ['mat-emissive'], textureIds: [], textureMemoryEstimatedBytes: 0, texturesMeasuredBytes: null,
        sockets: [{ groupId: 'grp-source', name: 'mount', role: 'socket', spanM: 0.2 }],
        clips: [{ clipId: 'seq-probe', trackNodeIds: ['part-source', 'part-copy'] }],
      },
      lodVariants: [], savings: { sharingSavingsEstimatedTriangles: 12, lodSavingsEstimatedTriangles: 0, textureSharingSavingsEstimatedBytes: 0 },
    }],
    instances: [
      {
        instanceId: 'inst-source', familyId: 'probe-family', assetId: 'prefab:probe-family', rootId: 'grp-source',
        rootKind: 'group', isSource: true, lodId: 'lod0', lodVariantId: 'probe-family:lod0',
        nodeMap: [
          { sourceNodeId: 'grp-source', instanceNodeId: 'grp-source', sourceKind: 'group', name: 'ProbeFamily_Source', relativePath: 'ProbeFamily_Source' },
          { sourceNodeId: 'part-source', instanceNodeId: 'part-source', sourceKind: 'part', name: 'MarkerMesh', relativePath: 'ProbeFamily_Source/MarkerMesh' },
        ],
        socketBindings: [{ sourceGroupId: 'grp-source', instanceGroupId: 'grp-source', name: 'mount', role: 'socket', spanM: 0.2, preserved: true }],
        clipBindings: [{ clipId: 'seq-probe', instanceNodeId: 'part-source', sourceNodeId: 'part-source' }],
        materialIds: ['mat-emissive'], textureIds: [],
      },
      {
        instanceId: 'inst-copy', familyId: 'probe-family', assetId: 'prefab:probe-family', rootId: 'grp-copy',
        rootKind: 'group', isSource: false, lodId: 'lod0', lodVariantId: 'probe-family:lod0',
        nodeMap: [
          { sourceNodeId: 'grp-source', instanceNodeId: 'grp-copy', sourceKind: 'group', name: 'ProbeFamily_Copy', relativePath: 'ProbeFamily_Copy' },
          { sourceNodeId: 'part-source', instanceNodeId: 'part-copy', sourceKind: 'part', name: 'MarkerMesh', relativePath: 'ProbeFamily_Copy/MarkerMesh' },
        ],
        socketBindings: [{ sourceGroupId: 'grp-source', instanceGroupId: 'grp-copy', name: 'mount', role: 'socket', spanM: 0.2, preserved: true }],
        clipBindings: [{ clipId: 'seq-probe', instanceNodeId: 'part-copy', sourceNodeId: 'part-source' }],
        materialIds: ['mat-emissive'], textureIds: [],
      },
    ],
    sharedMaterials: [{ materialId: 'mat-emissive', name: 'MatEmissive', familyIds: ['probe-family'], instanceIds: ['inst-source', 'inst-copy'], partIds: ['part-source', 'part-copy'] }],
    sharedTextures: [], shots: [], worstCase: { estimatedTrianglesByInstance: null, measuredTrianglesByInstance: null, estimatedDrawCalls: null, estimatedTextureMemoryBytes: null, measuredTextureMemoryBytes: null },
    artifacts: [], exclusions: [], losses: [], issues: [],
    evidence: { planner: 'prefab-family-delivery@1', playbackVerified: false, notes: [] },
    integrity: { writesAttempted: false, sourcesMutated: false, previousOutputsIntact: true, previousOutputIds: [], note: 'planning only' },
  }

  const manifest = {
    schemaVersion: 1, kind: 'cinematic-delivery-plan', plannerVersion: 'cinematic-delivery-manifest@1',
    status: 'ready-with-losses', ok: true, readyToWrite: true,
    header: {
      adapterVersion: 'unreal-probe@1 (candidate; host unverified)',
      profileId: 'candidate-unreal-cinematic', profileVersion: 1, profileEvidenceStatus: 'unverified',
      conventions: {
        source: { units: 'metres', axes: '+Y up, +Z front, right-handed' },
        export: { units: 'metres', axes: '+Y up, +Z toward viewer (glTF asset space)' },
        sourceFrameRate: { numerator: FIXTURE_FPS, denominator: 1 },
        outputFrameRate: { numerator: FIXTURE_FPS, denominator: 1 },
        timeRoundingRule: 'half-open [frame, nextFrame); terminal hold at endFrame',
      },
    },
    sequence: { clipId: 'seq-probe', clipName: 'Probe', endFrame: durationFrames, loop: false, duration: { outputFrame: durationFrames, outputSeconds: durationSeconds } },
    assets: { nodes: [], materials: [{ sourceId: 'mat-emissive', name: 'MatEmissive' }], cameras: [], prefabRoots: ['grp-source', 'grp-copy'], socketGroupIds: ['grp-source', 'grp-copy'], skinPartIds: [], sharedRig: null, counts: { groups: 2, parts: 2, materials: 1, textures: 0, cameras: 2, clips: 1, estimatedTriangles: 24 } },
    clips: [], events: events.map((e) => ({ eventId: e.eventId, sourceId: e.sourceId, clipId: e.clipId, name: e.name, time: { outputFrame: e.outputFrame, outputSeconds: e.outputSeconds, sourceFrame: e.outputFrame, sourceSeconds: e.outputSeconds }, spanEndFrameExclusive: e.spanEndOutputFrameExclusive, terminalHold: e.terminalHold })),
    cuts: cuts.map((c) => ({ cutId: c.cutId, clipId: c.clipId, cameraId: c.cameraId, time: { outputFrame: c.outputFrame, outputSeconds: c.outputSeconds, sourceFrame: c.sourceFrame, sourceSeconds: c.outputSeconds } })),
    features: [], artifacts: [], losses: [], issues: [],
    evidence: { planner: 'cinematic-delivery-manifest@1', playbackVerified: false },
  }

  /** Native reference samples: first/last of each cut, random seeks, sequential replay. */
  const sampleFrames = [shift(0), shift(11), shift(12), shift(23), shift(5), shift(17)]
  const sampleIds = ['cut0-first', 'cut0-last', 'cut1-first', 'cut1-last', 'seek-5', 'seek-17']
  const samples = sampleFrames.map((frame, i) => {
    const t = (frame - offsetFrames) / FIXTURE_FPS
    const markerGlTF = { x: round6(1 + t), y: 2, z: 3 }
    const rotation = rotY(frame >= cut1.frame ? 20 * ((frame - cut1.frame) / 12) : 0)
    const cam = frame < cut1.frame ? cameras[0] : cameras[1]
    const camKey = [...cam.keys].reverse().find((k) => k.outputFrame <= frame) ?? cam.keys[0]
    return {
      sampleId: sampleIds[i],
      role: i < 4 ? 'cut-boundary' : 'random-seek',
      outputFrame: frame,
      outputSeconds: round6(frame / FIXTURE_FPS),
      cameraId: cam.sourceId,
      markerGlTF,
      markerCm: gltfPositionToUnrealCm(markerGlTF),
      rotation,
      rotationUnreal: gltfQuaternionToUnreal(rotation),
      // Native camera pose used only as the comparator for editor-measured aim/framing.
      cameraEyeGlTF: camKey.position,
      cameraEyeCm: gltfPositionToUnrealCm(camKey.position),
      cameraRotationGlTF: camKey.rotation,
      cameraRotationUnreal: gltfQuaternionToUnreal(camKey.rotation),
      fovVerticalDegrees: camKey.fovDegrees,
    }
  })
  const reference = {
    fixtureId: 'unreal-cinematic-probe',
    offsetFrames,
    outputFrameRate: FIXTURE_FPS,
    durationFrames,
    durationSeconds,
    retimeFrames: offsetFrames,
    sampleSchedule: { cutBoundaries: sampleIds.slice(0, 4), randomSeeks: sampleIds.slice(4), sequentialReplay: [...sampleIds] },
    samples,
    events: events.map((e, i) => ({ eventId: e.eventId, outputFrame: e.outputFrame, dispatchOrder: i, cutId: e.cutId, terminalHoldOwner: e.terminalHoldOwner })),
    tolerances: { framingPixels: 1, aimDegrees: 0.1, positionCm: 0.1, eventTimingSamples: 0.5 },
  }
  return { manifest, bake, shot, prefabs, reference }
}

export function buildFixture() {
  const glb = buildSyntheticGlb()
  const original = buildSidecars(0)
  const retimed = buildSidecars(RETIME_FRAMES)
  const markerRef = {
    refMeter: { gltf: { x: 0, y: 0, z: 0 }, sizeMetres: 1, sizeCm: 100 },
    asymmetricMarker: { gltf: { x: 1, y: 2, z: 3 }, expectedCm: gltfPositionToUnrealCm({ x: 1, y: 2, z: 3 }) },
    namedJoint: { gltf: { x: 0, y: 1.5, z: 0 }, expectedCm: gltfPositionToUnrealCm({ x: 0, y: 1.5, z: 0 }) },
    meterReferenceGlbSha256: createHash('sha256').update(glb).digest('hex'),
  }
  return {
    fixtureVersion: UNREAL_FIXTURE_VERSION,
    glb,
    glbSha256: markerRef.meterReferenceGlbSha256,
    markerRef,
    original,
    retimed,
    retimeSeconds: RETIME_SECONDS,
    retimeFrames: RETIME_FRAMES,
  }
}

/** Write the disposable fixture tree under `outDir`. Returns relative paths + hashes. */
export function writeFixture(outDir) {
  const fixture = buildFixture()
  mkdirSync(outDir, { recursive: true })
  const files = []
  const write = (relPath, content) => {
    const abs = join(outDir, relPath)
    mkdirSync(join(abs, '..'), { recursive: true })
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n', 'utf8')
    writeFileSync(abs, buf)
    files.push({ path: relPath, sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.byteLength })
    return relPath
  }
  write('model.glb', fixture.glb)
  write('marker-reference.json', fixture.markerRef)
  for (const [label, data] of [['original', fixture.original], ['retimed', fixture.retimed]]) {
    const base = label === 'original' ? '.' : 'retimed'
    write(`${base}/cinematic-manifest.json`, data.manifest)
    write(`${base}/cinematic/runtime-bake.json`, data.bake)
    write(`${base}/cinematic/shot-camera-light.json`, data.shot)
    write(`${base}/prefabs/prefab-families.json`, data.prefabs)
    write(`${base}/native-reference.json`, data.reference)
    if (label === 'retimed') write('retimed/model.glb', fixture.glb)
  }
  return {
    fixtureVersion: fixture.fixtureVersion,
    glbSha256: fixture.glbSha256,
    retimeSeconds: fixture.retimeSeconds,
    retimeFrames: fixture.retimeFrames,
    files,
    sourceFiles: files.filter((f) => f.path === 'model.glb' || f.path === 'retimed/model.glb'),
  }
}
