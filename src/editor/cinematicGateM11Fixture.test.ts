/**
 * M11 qualification fixture (`lowpoly-modler-5pss.1.11`).
 *
 * Self-contained, deterministic discovery sequence on generated geometry,
 * independent of the user's live scene and of the I0 dressed fixture. The
 * base scaffold carries the M05 camera-cut lane and passive markers (not
 * expressible in the edit DSL); every pose key, typed property lane, M08
 * route, M09 path constraint, M10 camera rig, M04 retime and M01 rate
 * conversion is authored through native edit batches in
 * {@link m11AuthoringBatches}.
 *
 * Shared by `cinematicGateM11.test.ts` and
 * `scripts/benchmark/cinematic-motion.mjs` so both measure the same sequence.
 */
import * as THREE from 'three'
// Importable both from Vitest and from the headless Node benchmark: only
// register the smoke suite when executed inside the Vitest runner.
const vitest = process.env.VITEST === 'true' ? await import('vitest') : null
import { createBoxMesh, createSphereMesh } from './primitives'
import {
  createGroup,
  createPart,
  createProject,
  validateProjectDocument,
  type MaterialRecord,
  type NamedCameraRecord,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from './document'
import { createBezierPathRecord } from './bezierRoutes'
import type { EditCommand } from '../scripting/editDsl'

export const M11_PROJECT_ID = 'project-m11-discovery'
export const M11_CLIP_ID = 'clip-m11-discovery'
export const M11_SOURCE_CLIP_ID = 'clip-m11-pulse'
export const M11_LIGHT_ID = 'lamp-m11-search'
export const M11_ROUTE_ID = 'route-m11-curved-plate'
export const M11_CONSTRAINT_ID = 'constraint-m11-craft-curve'
export const M11_RIG_ID = 'rig-m11-discovery'
export const M11_CRAFT_ID = 'grp-m11-craft'
export const M11_PLATE_ID = 'plate-m11-scan'
export const M11_EYE_PART_ID = 'craft-m11-eye'
export const M11_EYE_MATERIAL_ID = 'mat-m11-eye'
export const M11_CAMERA_APPROACH = 'cam-m11-approach'
export const M11_CAMERA_DISCOVERY = 'cam-m11-discovery'
export const M11_CAMERA_REVEAL = 'cam-m11-reveal'

export const M11_FPS = 24 as const
export const M11_END_FRAME = 192 // 8 s @ 24 fps
export const M11_RETIME_GAP_FRAMES = 96 // 4 s @ 24 fps
export const M11_RETIME_AT_FRAME = 96
export const M11_RETIMED_END_FRAME = M11_END_FRAME + M11_RETIME_GAP_FRAMES // 288
export const M11_60FPS_END_FRAME = M11_RETIMED_END_FRAME * (60 / M11_FPS) // 720 = 12 s
export const M11_RELAY_COUNT = 4

export const M11_CUTS = [0, 72, 156] as const
export const M11_CAMERAS = [
  M11_CAMERA_APPROACH,
  M11_CAMERA_DISCOVERY,
  M11_CAMERA_REVEAL,
] as const
/** Blend windows straddling the authored hard cuts. */
export const M11_BLEND_SPANS = [
  { cut: 72, start: 68, end: 76 },
  { cut: 156, start: 152, end: 160 },
] as const

export const M11_CUE_FRAMES = {
  lampOn: 48,
  eyeRampStart: 60,
  eyePulse: 116,
  amberFirst: 96,
  reveal: 156,
} as const

export const m11RelayPartId = (index1Based: number): string =>
  `relay-m11-${String(index1Based).padStart(2, '0')}`
export const m11RelayMaterialId = (index1Based: number): string =>
  `mat-m11-amber-${String(index1Based).padStart(2, '0')}`
export const m11AmberFrame = (index1Based: number): number =>
  M11_CUE_FRAMES.amberFirst + 6 * (index1Based - 1)

export const M11_MARKERS = [
  { id: 'cue-approach', name: 'Approach', frame: 0 },
  { id: 'cue-lamp-on', name: 'Lamp ignition', frame: M11_CUE_FRAMES.lampOn },
  { id: 'cue-eye-ramp', name: 'Eye ramp', frame: M11_CUE_FRAMES.eyeRampStart },
  { id: 'cue-eye-pulse', name: 'Eye pulse', frame: M11_CUE_FRAMES.eyePulse },
  ...Array.from({ length: M11_RELAY_COUNT }, (_, i) => ({
    id: `cue-amber-${String(i + 1).padStart(2, '0')}`,
    name: `Amber relay ${i + 1}`,
    frame: m11AmberFrame(i + 1),
  })),
  { id: 'cue-reveal', name: 'Wide reveal', frame: M11_CUE_FRAMES.reveal },
] as const

/** Deterministic fractional + integer frame set for parity sampling. */
export const M11_SAMPLE_FRAMES: readonly number[] = [
  0, 0.5, 12, 24.25, 47.5, 48, 60, 60.5, 71.5, 72, 72.5, 84, 95.5, 96,
  96.5, 102, 108, 108.5, 114, 116, 124, 144, 155.5, 156, 156.5, 168,
  190.5, 192,
]

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
const v = (x: number, y: number, z: number): Vec3 => ({ x, y, z })

export function m11AttitudeQuaternion(yawDeg: number, pitchDeg: number, rollDeg: number): Quaternion {
  const q = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(
      (pitchDeg * Math.PI) / 180,
      (yawDeg * Math.PI) / 180,
      (rollDeg * Math.PI) / 180,
      'XYZ',
    ),
  ).normalize()
  return { x: q.x, y: q.y, z: q.z, w: q.w }
}

/** Authoring attitude is deliberately independent of the route tangent. */
export const M11_ATTITUDE_KEYS = [
  { frame: 0, yaw: 0, pitch: 0, roll: 0 },
  { frame: 48, yaw: -12, pitch: 4, roll: 8 },
  { frame: 96, yaw: 18, pitch: -6, roll: -10 },
  { frame: 144, yaw: 36, pitch: 3, roll: 6 },
  { frame: 192, yaw: 45, pitch: 0, roll: 0 },
] as const

export const M11_ROUTE_POINTS: readonly Vec3[] = [
  v(-10, 1.2, 4),
  v(-5, 1.4, 1.5),
  v(0, 1.6, 0),
  v(5, 1.4, -1.5),
  v(9, 1.2, -4),
]

function lookAtQuaternion(eye: Vec3, target: Vec3): Quaternion {
  const look = new THREE.Matrix4().lookAt(
    new THREE.Vector3(eye.x, eye.y, eye.z),
    new THREE.Vector3(target.x, target.y, target.z),
    new THREE.Vector3(0, 1, 0),
  )
  const q = new THREE.Quaternion().setFromRotationMatrix(look).normalize()
  return { x: q.x, y: q.y, z: q.z, w: q.w }
}

function material(id: string, name: string, color: readonly [number, number, number, number], emissive?: readonly [number, number, number]): MaterialRecord {
  return {
    id,
    name,
    color: [...color] as [number, number, number, number],
    ...(emissive === undefined ? {} : { emissive: [...emissive] as [number, number, number] }),
    ...(emissive === undefined ? {} : { emissiveStrength: 0 }),
  }
}

/** Generated scaffold only; all motion/cue/record authoring uses native batches. */
export function createM11BaseDocument(): ProjectDocument {
  const cameras: NamedCameraRecord[] = [
    { id: M11_CAMERA_APPROACH, name: 'Approach', position: v(-12, 5, 8), target: v(-4, 0, 0), projection: 'perspective', fovDegrees: 45 },
    { id: M11_CAMERA_DISCOVERY, name: 'Discovery', position: v(0, 4, 10), target: v(0, 0, 0), projection: 'perspective', fovDegrees: 50 },
    { id: M11_CAMERA_REVEAL, name: 'Reveal', position: v(14, 9, 14), target: v(0, 0, 0), projection: 'perspective', fovDegrees: 38 },
  ]
  const materials: MaterialRecord[] = [
    material('mat-m11-hull', 'Hull', [42, 52, 66, 255]),
    material(M11_EYE_MATERIAL_ID, 'Dormant eye', [10, 12, 16, 255], [1, 0.72, 0.28]),
    material('mat-m11-plate', 'Scan plate', [62, 70, 82, 255]),
    ...Array.from({ length: M11_RELAY_COUNT }, (_, i) =>
      material(m11RelayMaterialId(i + 1), `Amber relay ${i + 1}`, [24, 18, 12, 255], [1, 0.52, 0.08])),
  ]
  const partOf = (id: string, name: string, parentGroupId: string, position: Vec3, scale: Vec3, matId: string, sphere = false) => {
    const part = createPart({
      id,
      name,
      parentGroupId,
      mesh: sphere
        ? createSphereMesh({ idPrefix: id, segments: 8 })
        : createBoxMesh({ idPrefix: id }),
    })
    part.position = position
    part.scale = scale
    // Assign the named material to every face of the generated part.
    part.mesh = {
      ...part.mesh,
      faces: part.mesh.faces.map((face) => ({ ...face, materialId: matId })),
    }
    return part
  }
  const parts = [
    partOf('craft-m11-hull', 'Craft hull', M11_CRAFT_ID, v(0, 0, 0), v(2.4, 0.8, 4), 'mat-m11-hull'),
    partOf(M11_EYE_PART_ID, 'Craft eye', M11_CRAFT_ID, v(0, 0.25, 1.6), v(0.5, 0.5, 0.5), M11_EYE_MATERIAL_ID, true),
    partOf('craft-m11-lamp', 'Lamp housing', M11_CRAFT_ID, v(0, 0.35, 1.9), v(0.25, 0.25, 0.25), 'mat-m11-hull', true),
    partOf(M11_PLATE_ID, 'Curved scan plate', 'grp-m11-plate', v(0, -1.2, 0), v(4, 0.2, 6), 'mat-m11-plate'),
    ...Array.from({ length: M11_RELAY_COUNT }, (_, i) =>
      partOf(m11RelayPartId(i + 1), `Amber relay ${i + 1}`, 'grp-m11-relays',
        v((i - (M11_RELAY_COUNT - 1) / 2) * 1.6, -1.0, -2), v(0.6, 0.6, 0.6),
        m11RelayMaterialId(i + 1))),
  ]
  return createProject({
    id: M11_PROJECT_ID,
    name: 'M11 Deterministic Discovery',
    groups: [
      createGroup({ id: M11_CRAFT_ID, name: 'Craft' }),
      createGroup({ id: 'grp-m11-plate', name: 'Scan plate' }),
      createGroup({ id: 'grp-m11-relays', name: 'Amber relays' }),
    ],
    parts,
    materials,
    cameras,
    lights: [{
      id: M11_LIGHT_ID,
      name: 'Discovery searchlight',
      kind: 'spot',
      parentNodeId: M11_CRAFT_ID,
      position: v(0, 0.4, 2),
      rotation: { ...IDENTITY },
      enabled: true,
      intensity: 0,
      color: [255, 205, 140],
      range: 24,
      innerAngleDegrees: 12,
      outerAngleDegrees: 28,
      aimTargetNodeId: M11_PLATE_ID,
    }],
    clips: [
      {
        id: M11_CLIP_ID,
        name: 'Discovery sequence',
        endFrame: M11_END_FRAME,
        loop: false,
        tracks: [],
        cameraCuts: [
          { frame: 0, cameraId: M11_CAMERA_APPROACH, id: 'shot-approach', name: 'Approach' },
          { frame: 72, cameraId: M11_CAMERA_DISCOVERY, id: 'shot-discovery', name: 'Discovery' },
          { frame: 156, cameraId: M11_CAMERA_REVEAL, id: 'shot-reveal', name: 'Reveal' },
        ],
        markers: M11_MARKERS.map((m) => ({ ...m })),
      },
      {
        id: M11_SOURCE_CLIP_ID,
        name: 'Relay pulse source',
        endFrame: 48,
        loop: false,
        tracks: [],
        markers: [{ id: 'cue-source-pulse', name: 'Source pulse', frame: 24 }],
      },
    ],
  })
}

/** Camera key orientation helper for native `set-camera-key` commands. */
function cameraKey(frame: number, eye: Vec3, target: Vec3, fovDegrees: number, focus: number) {
  return {
    frame,
    eye,
    rotation: lookAtQuaternion(eye, target),
    focus,
    fovDegrees,
  }
}

export interface M11AuthoringBatch {
  readonly label: string
  readonly commands: readonly EditCommand[]
}

/**
 * Native edit batches that author the full M11 sequence on the scaffold.
 * Every batch stays under `MAX_BATCH_COMMANDS` (64) and commits as one undo.
 */
export function m11AuthoringBatches(): readonly M11AuthoringBatch[] {
  const poseCommands: EditCommand[] = [
    ...M11_ATTITUDE_KEYS.map((k) => ({
      type: 'set-key' as const,
      clipId: M11_CLIP_ID,
      nodeId: M11_CRAFT_ID,
      frame: k.frame,
      position: v(-10 + (19 * k.frame) / M11_END_FRAME, 1.2 + 0.4 * Math.sin((k.frame * Math.PI) / M11_END_FRAME), 4 - (8 * k.frame) / M11_END_FRAME),
      rotation: m11AttitudeQuaternion(k.yaw, k.pitch, k.roll),
    })),
    // Camera lens/focus keys on approach + reveal (discovery is rig-owned).
    ...[0, 72].map((frame) => ({
      type: 'set-camera-key' as const,
      clipId: M11_CLIP_ID,
      cameraId: M11_CAMERA_APPROACH,
      ...cameraKey(frame, v(-12 + frame * 0.04, 5, 8 - frame * 0.02), v(-4 + frame * 0.05, 0, 0), 45, 14),
    })),
    ...[156, 192].map((frame) => ({
      type: 'set-camera-key' as const,
      clipId: M11_CLIP_ID,
      cameraId: M11_CAMERA_REVEAL,
      ...cameraKey(frame, v(14 + (frame - 156) * 0.03, 9 + (frame - 156) * 0.01, 14 + (frame - 156) * 0.03), v(0, 0, 0), 38, 22),
    })),
    // Source clip: a relay bob to be nested across a mixed-rate boundary.
    ...[0, 24, 48].map((frame) => ({
      type: 'set-key' as const,
      clipId: M11_SOURCE_CLIP_ID,
      nodeId: m11RelayPartId(M11_RELAY_COUNT),
      frame,
      position: v((M11_RELAY_COUNT - 1 - (M11_RELAY_COUNT - 1) / 2) * 1.6, -1.0 + 0.4 * Math.sin((frame * Math.PI) / 48), -2),
      rotation: { ...IDENTITY },
    })),
  ]

  const propCommands: EditCommand[] = [
    // Dormant eye -> slow rise -> short pulse -> settled glow.
    ...([[0, 0], [60, 0], [84, 0.25], [108, 1.2], [116, 1.6], [124, 0.9], [192, 0.9]] as const)
      .map(([frame, value]) => ({
        type: 'set-property-key' as const,
        clipId: M11_CLIP_ID,
        targetKind: 'material' as const,
        targetId: M11_EYE_MATERIAL_ID,
        property: 'emissiveStrength' as const,
        frame,
        value,
        easing: 'linear' as const,
      })),
    // Lamp ignition and intensity ramp.
    { type: 'set-property-key', clipId: M11_CLIP_ID, targetKind: 'light', targetId: M11_LIGHT_ID, property: 'enabled', frame: 47, value: false },
    { type: 'set-property-key', clipId: M11_CLIP_ID, targetKind: 'light', targetId: M11_LIGHT_ID, property: 'enabled', frame: 48, value: true },
    ...([[0, 0], [48, 0], [84, 0.5], [108, 2.4], [192, 2.4]] as const)
      .map(([frame, value]) => ({
        type: 'set-property-key' as const,
        clipId: M11_CLIP_ID,
        targetKind: 'light' as const,
        targetId: M11_LIGHT_ID,
        property: 'intensity' as const,
        frame,
        value,
        easing: 'linear' as const,
      })),
    // Delayed amber holds: stepped visibility + held emission.
    ...Array.from({ length: M11_RELAY_COUNT }, (_, i) => {
      const n = i + 1
      const start = m11AmberFrame(n)
      return [
        { type: 'set-property-key' as const, clipId: M11_CLIP_ID, targetKind: 'node' as const, targetId: m11RelayPartId(n), property: 'visible' as const, frame: 0, value: false },
        { type: 'set-property-key' as const, clipId: M11_CLIP_ID, targetKind: 'node' as const, targetId: m11RelayPartId(n), property: 'visible' as const, frame: start, value: true },
        { type: 'set-property-key' as const, clipId: M11_CLIP_ID, targetKind: 'material' as const, targetId: m11RelayMaterialId(n), property: 'emissiveStrength' as const, frame: 0, value: 0, easing: 'linear' as const },
        { type: 'set-property-key' as const, clipId: M11_CLIP_ID, targetKind: 'material' as const, targetId: m11RelayMaterialId(n), property: 'emissiveStrength' as const, frame: start - 1, value: 0, easing: 'linear' as const },
        { type: 'set-property-key' as const, clipId: M11_CLIP_ID, targetKind: 'material' as const, targetId: m11RelayMaterialId(n), property: 'emissiveStrength' as const, frame: start, value: 1, easing: 'linear' as const },
        { type: 'set-property-key' as const, clipId: M11_CLIP_ID, targetKind: 'material' as const, targetId: m11RelayMaterialId(n), property: 'emissiveStrength' as const, frame: M11_END_FRAME, value: 1 },
      ]
    }).flat(),
  ]

  const route = createBezierPathRecord({
    id: M11_ROUTE_ID,
    name: 'Curved plate sweep',
    points: M11_ROUTE_POINTS,
    space: 'world',
  })
  const recordCommands: EditCommand[] = [
    { type: 'create-bezier-route', route },
    {
      type: 'create-path-constraint',
      constraint: {
        version: 1,
        id: M11_CONSTRAINT_ID,
        name: 'Craft independent attitude on curved sweep',
        subjectId: M11_CRAFT_ID,
        clipId: M11_CLIP_ID,
        forwardAxis: '+z',
        upAxis: '+y',
        pathRouteId: M11_ROUTE_ID,
        pathStartFrame: 0,
        pathEndFrame: M11_END_FRAME,
        attitude: 'keep',
      },
    },
    {
      type: 'create-camera-rig',
      rig: {
        version: 1,
        id: M11_RIG_ID,
        name: 'Discovery chase',
        cameraId: M11_CAMERA_DISCOVERY,
        clipId: M11_CLIP_ID,
        profile: 'chase',
        startFrame: 72,
        endFrame: M11_END_FRAME,
        position: { kind: 'subject', subjectId: M11_CRAFT_ID, offset: v(2.5, 2.2, -5.5) },
        aim: { kind: 'subject', subjectId: M11_CRAFT_ID },
        lens: { kind: 'saved' },
        shift: { kind: 'saved' },
      },
    },
  ]

  return [
    { label: 'M11 authored craft attitude and camera keys', commands: poseCommands },
    { label: 'M11 eye ramp, lamp target and amber holds', commands: propCommands },
    { label: 'M11 curved route, independent attitude constraint and chase rig', commands: recordCommands },
  ]
}

/** Deterministic sample-frame selector shared by the gate and benchmark. */
export function m11SampleFrames(endFrame = M11_END_FRAME, stride = 7): number[] {
  const frames = new Set<number>(M11_SAMPLE_FRAMES.filter((f) => f <= endFrame))
  for (let frame = 0; frame < endFrame; frame += stride) frames.add(frame + 0.5)
  frames.add(endFrame)
  return [...frames].sort((a, b) => a - b)
}

if (vitest !== null) {
  const { describe, expect, it } = vitest
  describe('M11 fixture scaffold', () => {
    it('is a valid generated document with bounded authoring batches', () => {
      const doc = createM11BaseDocument()
      expect(validateProjectDocument(doc)).toEqual([])
      const batches = m11AuthoringBatches()
      expect(batches.length).toBeGreaterThan(0)
      for (const batch of batches) expect(batch.commands.length).toBeLessThanOrEqual(64)
    })
  })
}
