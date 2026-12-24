import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createProject,
  validateProjectDocument,
  type NamedCameraRecord,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from './document'
import type { AnimationClip, PoseKey } from './animationTypes'
import {
  createBezierPathRecord,
  type BezierPathRecord,
} from './bezierRoutes'
import {
  clipPoseOverrides,
  sampleClipCamera,
  sampleSavedCamera,
} from './animationPose'
import { setCameraKey } from './animationEdits'
import { EditorSession } from './session'
import {
  planCameraMotionPreset,
} from './cameraMotionPresets'
import {
  cameraMotionPresetRigProfile,
  cameraRigProfileMotionPresetRequest,
} from './cameraMotionPresets'
import { shotCameraPoseFromSample } from '../export/shotResolution'
import type { PathConstraintRecord } from './pathConstraints'
import {
  addCameraRigToCollection,
  applyCameraRigBake,
  cameraRigOwnedChannels,
  applyCameraRigBakeEdit,
  bakeCameraRigToKeys,
  blendSampledShotPoses,
  CAMERA_RIG_PROFILE_CONTROLS,
  CAMERA_RIG_PROFILE_KINDS,
  CameraRigError,
  cloneCameraRigRecord,
  deserializeCameraRigRecord,
  diagnoseCameraRigClearance,
  diagnoseCameraRigOwnership,
  getCameraRig,
  inspectCameraRig,
  modifyCameraRigRecord,
  normalizeCameraRigRecord,
  planCameraRigBake,
  preflightCameraRigs,
  removeCameraRigFromCollection,
  replaceCameraRigInCollection,
  sampleCameraRig,
  sampleCameraRigTransition,
  sampleClipCameraWithRigs,
  sampleShotCameraRig,
  serializeCameraRigRecord,
  validateCameraRigRecord,
  validateShotBlendCompatibility,
  type CameraRigRecord,
} from './cameraRigs'

function v(x: number, y: number, z: number): Vec3 {
  return { x, y, z }
}

function yawDegrees(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

/** Vessel faces +X (node +Z forward rotated +90° about Y). */
const VESSEL_ROTATION = yawDegrees(90)

function vesselGroup(position: Vec3 = v(0, 0, 0), rotation: Quaternion = VESSEL_ROTATION) {
  return createGroup({
    id: 'vessel',
    name: 'Vessel',
    parentGroupId: null,
    transform: {
      ...createIdentityTransform(),
      position: { ...position },
      rotation: { ...rotation },
    },
  })
}

const HERO: NamedCameraRecord = {
  id: 'cam-hero',
  name: 'Hero',
  position: v(0, 2, 10),
  target: v(0, 0, 0),
  projection: 'perspective',
  fovDegrees: 50,
  shift: { x: 0.1, y: -0.05 },
}

const WIDE: NamedCameraRecord = {
  id: 'cam-wide',
  name: 'Wide',
  position: v(8, 3, 12),
  target: v(0, 0, 0),
  projection: 'perspective',
  fovDegrees: 35,
}

const ORTHO: NamedCameraRecord = {
  id: 'cam-ortho',
  name: 'Ortho',
  position: v(0, 2, 10),
  target: v(0, 0, 0),
  projection: 'orthographic',
  orthoHeight: 6,
}

function poseAt(frame: number, position: Vec3): PoseKey {
  return { frame, position: { ...position }, rotation: { ...VESSEL_ROTATION } }
}

/** Accelerating vessel: x = 0 @0, 2 @48, 10 @96, then holds to 192. */
function acceleratingClip(overrides: Partial<AnimationClip> = {}): AnimationClip {
  return {
    id: 'clip-main',
    name: 'Main',
    endFrame: 192,
    loop: false,
    tracks: [
      {
        nodeId: 'vessel',
        keys: [poseAt(0, v(0, 0, 0)), poseAt(48, v(2, 0, 0)), poseAt(96, v(10, 0, 0)), poseAt(192, v(10, 0, 0))],
      },
    ],
    ...overrides,
  }
}

function staticClip(overrides: Partial<AnimationClip> = {}): AnimationClip {
  return {
    id: 'clip-main',
    name: 'Main',
    endFrame: 192,
    loop: false,
    tracks: [{ nodeId: 'vessel', keys: [poseAt(0, v(0, 0, 0)), poseAt(192, v(0, 0, 0))] }],
    ...overrides,
  }
}

function rigDocument(
  clip: AnimationClip,
  cameras: NamedCameraRecord[] = [HERO, WIDE, ORTHO],
  vesselPosition: Vec3 = v(0, 0, 0),
): ProjectDocument {
  return createProject({
    groups: [vesselGroup(vesselPosition)],
    parts: [],
    cameras: cameras.map((camera) => ({ ...camera })),
    clips: [clip],
  })
}

function expectedVesselX(frame: number): number {
  if (frame <= 48) return (frame / 48) * 2
  if (frame <= 96) return 2 + ((frame - 48) / 48) * 8
  return 10
}

function expectVecClose(actual: Vec3, expected: Vec3, digits = 6): void {
  expect(actual.x).toBeCloseTo(expected.x, digits)
  expect(actual.y).toBeCloseTo(expected.y, digits)
  expect(actual.z).toBeCloseTo(expected.z, digits)
}

function quatDot(a: Quaternion, b: Quaternion): number {
  return Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w)
}

function vecDot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(CameraRigError)
    return (error as CameraRigError).code
  }
  throw new Error('expected CameraRigError')
}

function dollyRig(overrides: Partial<CameraRigRecord> = {}): CameraRigRecord {
  return normalizeCameraRigRecord({
    version: 1,
    id: 'rig-dolly',
    cameraId: 'cam-hero',
    profile: 'dolly',
    startFrame: 0,
    endFrame: 48,
    position: { kind: 'travel', displacement: { forward: 4, right: 0, up: 0 } },
    aim: { kind: 'saved' },
    lens: { kind: 'saved' },
    shift: { kind: 'saved' },
    ...overrides,
  })
}

function chaseRig(overrides: Partial<CameraRigRecord> = {}): CameraRigRecord {
  return normalizeCameraRigRecord({
    version: 1,
    id: 'rig-chase',
    cameraId: 'cam-hero',
    profile: 'chase',
    startFrame: 0,
    endFrame: 96,
    position: { kind: 'subject', subjectId: 'vessel', offset: v(0, 1.5, -6) },
    aim: { kind: 'subject', subjectId: 'vessel' },
    lens: { kind: 'saved' },
    shift: { kind: 'saved' },
    ...overrides,
  })
}

function railRoute(): BezierPathRecord {
  return createBezierPathRecord({
    id: 'route-rail',
    name: 'Rail',
    points: [v(-6, 2, 12), v(6, 2, 12)],
    distanceCurve: [
      { id: 'd0', timeSeconds: 0, distanceMeters: 0 },
      { id: 'd1', timeSeconds: 1, distanceMeters: 6 },
      { id: 'd2', timeSeconds: 2, distanceMeters: 6 },
      { id: 'd3', timeSeconds: 3, distanceMeters: 2 },
    ],
  })
}

describe('camera rig records: validation, clone, serialization, collections, modify', () => {
  it('round-trips JSON with omitted optionals and clones deeply', () => {
    const rig = chaseRig({ name: 'Chase' })
    const serialized = serializeCameraRigRecord(rig)
    expect(serialized).not.toHaveProperty('secondary')
    expect(serialized).not.toHaveProperty('clipId')
    const restored = deserializeCameraRigRecord(JSON.parse(JSON.stringify(serialized)))
    expect(restored).toEqual(rig)
    const clone = cloneCameraRigRecord(rig, 'rig-chase-copy', 'Copy')
    expect(clone.id).toBe('rig-chase-copy')
    expect(clone.name).toBe('Copy')
    ;(clone.position as { offset: Vec3 }).offset.x = 999
    expect((rig.position as { offset: Vec3 }).offset.x).toBe(0)
  })

  it('reports profile/channel rule violations without throwing', () => {
    // Chase with a path position: position channel mismatch.
    const badChase = validateCameraRigRecord({
      version: 1, id: 'bad', cameraId: 'cam-hero', profile: 'chase',
      startFrame: 0, endFrame: 24,
      position: { kind: 'path', routeId: 'route-rail' },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    expect(badChase.some((issue) => issue.includes('Chase rig position'))).toBe(true)
    // Shoulder without rig-owned framing shift and with zero lateral offset.
    const badShoulder = validateCameraRigRecord({
      version: 1, id: 'bad2', cameraId: 'cam-hero', profile: 'shoulder',
      startFrame: 0, endFrame: 24,
      position: { kind: 'subject', subjectId: 'vessel', offset: v(0, 1, -4) },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    expect(badShoulder.some((issue) => issue.includes('lateral'))).toBe(true)
    expect(badShoulder.some((issue) => issue.includes('shift channel'))).toBe(true)
    // Handheld profile without seeded secondary motion.
    const badHandheld = validateCameraRigRecord({
      version: 1, id: 'bad3', cameraId: 'cam-hero', profile: 'handheld',
      startFrame: 0, endFrame: 24,
      position: { kind: 'saved' }, aim: { kind: 'saved' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    expect(badHandheld.some((issue) => issue.includes('seeded handheld'))).toBe(true)
    // Lens driver declaring both pairs, and out-of-domain fov.
    const badLens = validateCameraRigRecord({
      version: 1, id: 'bad4', cameraId: 'cam-hero', profile: 'dolly',
      startFrame: 0, endFrame: 24,
      position: { kind: 'travel', displacement: { forward: 1, right: 0, up: 0 } },
      aim: { kind: 'saved' },
      lens: { kind: 'fixed', fovDegrees: 200, orthoHeight: 5 },
      shift: { kind: 'saved' },
    })
    expect(badLens.some((issue) => issue.includes('exactly one'))).toBe(true)
    expect(badLens.some((issue) => issue.includes('fovDegrees'))).toBe(true)
    expect(validateCameraRigRecord(null)[0]).toContain('must be an object')
    expect(() => normalizeCameraRigRecord({ version: 1, id: 'x' })).toThrow(CameraRigError)
  })

  it('collection edits are immutable with legacy-shaped empty removal', () => {
    const first = dollyRig()
    const second = chaseRig()
    let collection = addCameraRigToCollection({}, first)
    collection = addCameraRigToCollection(collection, second)
    expect(getCameraRig(collection, 'rig-chase')?.profile).toBe('chase')
    expect(() => addCameraRigToCollection(collection, first)).toThrow(CameraRigError)
    expect(() => replaceCameraRigInCollection(collection, dollyRig({ id: 'rig-missing' }))).toThrow(/no rig/)
    const modified = modifyCameraRigRecord(first, { id: undefined } as never)
    void modified
    const replaced = replaceCameraRigInCollection(
      collection,
      modifyCameraRigRecord(first, { startFrame: 4 }),
    )
    expect(getCameraRig(replaced, 'rig-dolly')?.startFrame).toBe(4)
    expect(getCameraRig(collection, 'rig-dolly')?.startFrame).toBe(0)
    expect(removeCameraRigFromCollection({ rigs: [first] }, 'rig-dolly')).toEqual({})
  })

  it('modify validates the whole record and leaves the source untouched on rejection', () => {
    const rig = dollyRig()
    const moved = modifyCameraRigRecord(rig, {
      position: { kind: 'travel', displacement: { forward: 2, right: 0, up: 0 } },
    })
    expect(moved.position).toEqual({ kind: 'travel', displacement: { forward: 2, right: 0, up: 0 } })
    expect(rig.position).toEqual({ kind: 'travel', displacement: { forward: 4, right: 0, up: 0 } })
    // A patch breaking the dolly rule (lateral travel) rejects coded.
    expect(codeOf(() => modifyCameraRigRecord(rig, {
      position: { kind: 'travel', displacement: { forward: 1, right: 3, up: 0 } },
    }))).toBe('RIG_INVALID_RECORD')
  })

  it('profile control table covers all eight M10 profiles', () => {
    expect(Object.keys(CAMERA_RIG_PROFILE_CONTROLS).sort()).toEqual([...CAMERA_RIG_PROFILE_KINDS].sort())
    for (const kind of CAMERA_RIG_PROFILE_KINDS) {
      expect(CAMERA_RIG_PROFILE_CONTROLS[kind].length).toBeGreaterThanOrEqual(2)
    }
  })
})

describe('camera rigs: all eight profiles frame the subject', () => {
  it('chase keeps the accelerating subject framed at its origin', () => {
    const clip = acceleratingClip()
    const document = rigDocument(clip)
    const rig = chaseRig()
    for (const frame of [0, 24, 48, 72, 96]) {
      const sampled = sampleCameraRig(document, rig, clip, frame)
      expect(sampled).not.toBeNull()
      const expected = v(expectedVesselX(frame), 0, 0)
      expectVecClose(sampled!.target, expected, 6)
      expectVecClose(sampled!.eye, v(expected.x - 6, 1.5, 0), 6)
      expect(sampled!.focus).toBeCloseTo(Math.hypot(6, 1.5), 9)
      expect(sampled!.channelOwners.position).toBe('rig:rig-chase')
    }
    // Outside the active range / disabled rigs yield no pose.
    expect(sampleCameraRig(document, rig, clip, 120)).toBeNull()
    expect(sampleCameraRig(document, modifyCameraRigRecord(rig, { enabled: false }), clip, 24)).toBeNull()
  })

  it('shoulder occupies the chosen side with framing shift and aim lead, without clipping', () => {
    const clip = acceleratingClip()
    const document = rigDocument(clip)
    const rig = normalizeCameraRigRecord({
      version: 1, id: 'rig-shoulder', cameraId: 'cam-hero', profile: 'shoulder',
      startFrame: 0, endFrame: 96,
      position: { kind: 'subject', subjectId: 'vessel', offset: v(2.4, 1.2, -4) },
      aim: { kind: 'subject', subjectId: 'vessel', leadMeters: 1.5 },
      lens: { kind: 'saved' },
      shift: { kind: 'fixed', shift: { x: -0.18, y: 0.04 } },
    })
    const sampled = sampleCameraRig(document, rig, clip, 48, { subjectRadiusMeters: 1, nearPlaneMeters: 0.1 })!
    const subject = v(2, 0, 0)
    // Local +x maps to world -Z (chosen side), local -z trails the vessel.
    expectVecClose(sampled.eye, v(subject.x - 4, 1.2, -2.4), 6)
    expectVecClose(sampled.target, v(subject.x + 1.5, 0, 0), 6)
    expect(sampled.shift).toEqual({ x: -0.18, y: 0.04 })
    expect(sampled.diagnostics).toEqual([])
    const distance = Math.hypot(sampled.eye.x - subject.x, sampled.eye.y - subject.y, sampled.eye.z - subject.z)
    expect(distance).toBeGreaterThan(1 + 0.1)
  })

  it('dolly keeps heading/focus while the lens ramp edits independently of travel', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const rig = normalizeCameraRigRecord({
      version: 1, id: 'rig-dolly-lens', cameraId: 'cam-hero', profile: 'dolly',
      startFrame: 0, endFrame: 48,
      position: { kind: 'travel', displacement: { forward: 4, right: 0, up: 0 } },
      aim: { kind: 'saved' },
      lens: { kind: 'ramp', startFovDegrees: 30, endFovDegrees: 60 },
      shift: { kind: 'saved' },
    })
    const base = sampleSavedCamera(document, HERO, { clip, frame: 0 })
    const baseFocus = Math.hypot(0, 2, 10)
    const samples = [0, 12, 24, 36, 48].map((frame) => sampleCameraRig(document, rig, clip, frame)!)
    for (const sampled of samples) {
      expect(quatDot(sampled.rotation, base.rotation)).toBeCloseTo(1, 12)
      expect(sampled.focus).toBeCloseTo(baseFocus, 9)
      expect(sampled.fovDegrees).toBeGreaterThanOrEqual(30 - 1e-9)
      expect(sampled.fovDegrees).toBeLessThanOrEqual(60 + 1e-9)
    }
    expect(samples[0].fovDegrees).toBeCloseTo(30, 9)
    expect(samples[2].fovDegrees).toBeCloseTo(45, 9)
    expect(samples[4].fovDegrees).toBeCloseTo(60, 9)
    // Monotonic lens, monotonic approach along the view axis.
    for (let index = 1; index < samples.length; index += 1) {
      expect(samples[index].fovDegrees!).toBeGreaterThan(samples[index - 1].fovDegrees!)
      expect(Math.hypot(samples[index].eye.x, samples[index].eye.y, samples[index].eye.z))
        .toBeLessThan(Math.hypot(samples[index - 1].eye.x, samples[index - 1].eye.y, samples[index - 1].eye.z))
    }
    // Same travel, different lens driver: eye path identical, lens differs.
    const fixedLens = modifyCameraRigRecord(rig, { lens: { kind: 'fixed', fovDegrees: 40 } })
    const fixed = sampleCameraRig(document, fixedLens, clip, 24)!
    expectVecClose(fixed.eye, samples[2].eye, 9)
    expect(fixed.fovDegrees).toBe(40)
    expect(samples[2].fovDegrees).not.toBe(40)
  })

  it('orbit sweeps at constant radius, aims at the pivot and rolls on request', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const rig = normalizeCameraRigRecord({
      version: 1, id: 'rig-orbit', cameraId: 'cam-hero', profile: 'orbit',
      startFrame: 0, endFrame: 96,
      position: { kind: 'orbit', pivotNodeId: 'vessel', radiusMeters: 8, sweepDegrees: 180 },
      aim: { kind: 'subject', subjectId: 'vessel', rollDegrees: 20 },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    const start = sampleCameraRig(document, rig, clip, 0)!
    const quarter = sampleCameraRig(document, rig, clip, 48)!
    const end = sampleCameraRig(document, rig, clip, 96)!
    expectVecClose(start.eye, v(0, 2, 8), 6)
    expectVecClose(quarter.eye, v(8, 2, 0), 6)
    expectVecClose(end.eye, v(0, 2, -8), 6)
    expectVecClose(start.target, v(0, 0, 0), 6)
    for (const sampled of [start, quarter, end]) {
      expect(Math.hypot(sampled.eye.x, sampled.eye.z)).toBeCloseTo(8, 9)
    }
    // Roll: a 20° twist separates this rotation from the unrolled rig.
    const unrolled = modifyCameraRigRecord(rig, { aim: { kind: 'subject', subjectId: 'vessel' } })
    const plain = sampleCameraRig(document, unrolled, clip, 0)!
    const angle = 2 * Math.acos(Math.min(1, quatDot(start.rotation, plain.rotation))) * (180 / Math.PI)
    expect(angle).toBeCloseTo(20, 6)
  })

  it('orbit has no seam at angle wrap (360° start equals end, near-seam steps are small)', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const rig = normalizeCameraRigRecord({
      version: 1, id: 'rig-orbit-loop', cameraId: 'cam-hero', profile: 'orbit',
      startFrame: 0, endFrame: 192,
      position: { kind: 'orbit', pivotNodeId: 'vessel', radiusMeters: 8, sweepDegrees: 360 },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    const start = sampleCameraRig(document, rig, clip, 0)!
    const end = sampleCameraRig(document, rig, clip, 192)!
    expectVecClose(end.eye, start.eye, 9)
    expect(quatDot(end.rotation, start.rotation)).toBeCloseTo(1, 12)
    const before = sampleCameraRig(document, rig, clip, 191)!
    const step = Math.hypot(before.eye.x - start.eye.x, before.eye.y - start.eye.y, before.eye.z - start.eye.z)
    expect(step).toBeLessThan(0.5)
  })

  it('crane lifts monotonically with a consistent up vector and weighted aim', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const rig = normalizeCameraRigRecord({
      version: 1, id: 'rig-crane', cameraId: 'cam-hero', profile: 'crane',
      startFrame: 0, endFrame: 48,
      position: { kind: 'travel', displacement: { forward: -3, right: 0, up: 4 } },
      aim: {
        kind: 'blend',
        primary: { kind: 'saved' },
        secondary: { kind: 'subject', subjectId: 'vessel' },
        weight: 0.5,
      },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    const samples = [0, 12, 24, 36, 48].map((frame) => sampleCameraRig(document, rig, clip, frame)!)
    for (let index = 1; index < samples.length; index += 1) {
      expect(samples[index].eye.y).toBeGreaterThan(samples[index - 1].eye.y)
    }
    for (const sampled of samples) {
      expect(sampled.up.y).toBeGreaterThan(0.5)
      expect(Math.hypot(sampled.up.x, sampled.up.y, sampled.up.z)).toBeCloseTo(1, 9)
      // Saved target and subject origin coincide here, so the weighted
      // aim point is the origin at every frame.
      expectVecClose(sampled.target, v(0, 0, 0), 6)
    }
    expect(samples[4].eye.y).toBeGreaterThan(5.5)
  })

  it('look-at keeps the saved eye and aims at the subject offset', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const rig = normalizeCameraRigRecord({
      version: 1, id: 'rig-look', cameraId: 'cam-hero', profile: 'look-at',
      startFrame: 0, endFrame: 48,
      position: { kind: 'saved' },
      aim: { kind: 'subject', subjectId: 'vessel', offset: v(0, 0, 2) },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    const sampled = sampleCameraRig(document, rig, clip, 24)!
    expectVecClose(sampled.eye, HERO.position, 12)
    // Subject local +z (forward) is world +X: offset (0,0,2) -> (2,0,0).
    expectVecClose(sampled.target, v(2, 0, 0), 6)
    expect(sampled.focus).toBeCloseTo(Math.hypot(2, 2, 10), 9)
  })

  it('rail travels, pauses and reverses along the path without rotating', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const route = railRoute()
    const rig = normalizeCameraRigRecord({
      version: 1, id: 'rig-rail', cameraId: 'cam-hero', profile: 'rail',
      startFrame: 0, endFrame: 72,
      position: { kind: 'path', routeId: 'route-rail' },
      aim: { kind: 'saved' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    const options = { routes: [route] }
    const at0 = sampleCameraRig(document, rig, clip, 0, options)!
    const at24 = sampleCameraRig(document, rig, clip, 24, options)!
    const at36 = sampleCameraRig(document, rig, clip, 36, options)!
    const at48 = sampleCameraRig(document, rig, clip, 48, options)!
    const at60 = sampleCameraRig(document, rig, clip, 60, options)!
    const at72 = sampleCameraRig(document, rig, clip, 72, options)!
    expectVecClose(at0.eye, v(-6, 2, 12), 6)
    expect(at24.pathDistanceMeters).toBeCloseTo(6, 9)
    expect(at24.eye.x).toBeCloseTo(0, 6)
    // Pause: identical eye and rotation across the stopped interval.
    expectVecClose(at36.eye, at24.eye, 9)
    expectVecClose(at48.eye, at24.eye, 9)
    expect(at36.pathSpeedMetersPerSecond).toBeCloseTo(0, 9)
    // Reverse: distance shrinks, speed is negative, heading is unchanged.
    expect(at60.pathDistanceMeters!).toBeLessThan(6)
    expect(at60.pathSpeedMetersPerSecond!).toBeLessThan(0)
    expect(at72.pathDistanceMeters).toBeCloseTo(2, 9)
    for (const sampled of [at24, at36, at48, at60, at72]) {
      expect(quatDot(sampled.rotation, at0.rotation)).toBeCloseTo(1, 12)
    }
  })

  it('handheld offsets are bounded and the base pose is recovered without the secondary', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const rig = normalizeCameraRigRecord({
      version: 1, id: 'rig-hand', cameraId: 'cam-hero', profile: 'handheld',
      startFrame: 0, endFrame: 96,
      position: { kind: 'saved' },
      aim: { kind: 'saved' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
      secondary: {
        handheld: { seed: 42, positionAmplitudeMeters: 0.15, rotationAmplitudeDegrees: 2.5 },
      },
    })
    const baseRig = modifyCameraRigRecord(rig, {
      secondary: { handheld: { seed: 42, positionAmplitudeMeters: 0, rotationAmplitudeDegrees: 0 } },
    })
    let maxOffset = 0
    let maxAngle = 0
    for (let frame = 0; frame <= 96; frame += 4) {
      const shaken = sampleCameraRig(document, rig, clip, frame)!
      const base = sampleCameraRig(document, baseRig, clip, frame)!
      maxOffset = Math.max(maxOffset, Math.hypot(
        shaken.eye.x - base.eye.x, shaken.eye.y - base.eye.y, shaken.eye.z - base.eye.z,
      ))
      const angle = 2 * Math.acos(Math.min(1, quatDot(shaken.rotation, base.rotation))) * (180 / Math.PI)
      maxAngle = Math.max(maxAngle, angle)
    }
    expect(maxOffset).toBeLessThanOrEqual(0.15 * 1.5 + 1e-9)
    expect(maxOffset).toBeGreaterThan(0.05)
    expect(maxAngle).toBeLessThanOrEqual(3 * 2.5 + 1e-6)
    expect(maxAngle).toBeGreaterThan(0.5)
  })
})

describe('camera rigs: damped seek equivalence and cut reset', () => {
  function dampedChase(carry: boolean): CameraRigRecord {
    return normalizeCameraRigRecord({
      version: 1, id: 'rig-chase-damped', cameraId: 'cam-hero', profile: 'chase',
      startFrame: 0, endFrame: 96,
      position: { kind: 'subject', subjectId: 'vessel', offset: v(0, 1.5, -6) },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
      secondary: { damping: { lambdaPerSecond: 1.5, carryThroughCuts: carry } },
    })
  }

  it('random-access and reverse samples equal continuous playback exactly', () => {
    const clip = acceleratingClip()
    const document = rigDocument(clip)
    const rig = dampedChase(false)
    const frames = [0, 8, 16, 24, 32, 40, 48, 56, 64, 72, 80, 88, 96]
    const sequential = new Map(frames.map((frame) => [frame, sampleCameraRig(document, rig, clip, frame)!]))
    const shuffled = [96, 0, 48, 24, 88, 8, 64, 16, 80, 32, 56, 40, 72]
    for (const frame of shuffled) {
      const again = sampleCameraRig(document, rig, clip, frame)!
      const expected = sequential.get(frame)!
      expectVecClose(again.eye, expected.eye, 12)
      expectVecClose(again.target, expected.target, 12)
      expect(quatDot(again.rotation, expected.rotation)).toBeCloseTo(1, 12)
    }
    // Lag is real: halfway through the chase the damped eye trails the
    // undamped subject-relative eye.
    const undamped = sampleCameraRig(document, chaseRig(), clip, 48)!
    const damped = sequential.get(48)!
    expect(Math.hypot(damped.eye.x - undamped.eye.x, damped.eye.y - undamped.eye.y, damped.eye.z - undamped.eye.z))
      .toBeGreaterThan(0.05)
  })

  it('damping resets at a cut unless carryThroughCuts is set', () => {
    const cutClip = acceleratingClip({
      cameraCuts: [
        { frame: 0, cameraId: 'cam-hero', id: 'shot-1' },
        { frame: 48, cameraId: 'cam-hero', id: 'shot-2' },
      ],
    })
    const cutDocument = rigDocument(cutClip)
    const plainClip = acceleratingClip()
    const plainDocument = rigDocument(plainClip)
    const reset = sampleCameraRig(cutDocument, dampedChase(false), cutClip, 72)!
    const carried = sampleCameraRig(cutDocument, dampedChase(true), cutClip, 72)!
    const plain = sampleCameraRig(plainDocument, dampedChase(false), plainClip, 72)!
    // Carry-through equals the no-cut replay; reset differs.
    expectVecClose(carried.eye, plain.eye, 12)
    expectVecClose(carried.target, plain.target, 12)
    const drift = Math.hypot(reset.eye.x - plain.eye.x, reset.eye.y - plain.eye.y, reset.eye.z - plain.eye.z)
    expect(drift).toBeGreaterThan(0.01)
    // The reset sample equals replaying only from the cut: at the cut
    // frame itself the damped eye is the undamped eye at the cut.
    const atCut = sampleCameraRig(cutDocument, dampedChase(false), cutClip, 48)!
    const undampedAtCut = sampleCameraRig(cutDocument, chaseRig(), cutClip, 48)!
    expectVecClose(atCut.eye, undampedAtCut.eye, 9)
  })

  it('seeded handheld repeats exactly under shuffled seeks; a different seed differs', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const mk = (seed: number) => normalizeCameraRigRecord({
      version: 1, id: 'rig-hand', cameraId: 'cam-hero', profile: 'handheld',
      startFrame: 0, endFrame: 96,
      position: { kind: 'saved' }, aim: { kind: 'saved' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
      secondary: { handheld: { seed, positionAmplitudeMeters: 0.2, rotationAmplitudeDegrees: 3 } },
    })
    const rig = mk(42)
    const frames = [0, 12, 24, 36, 48, 60, 72, 84, 96]
    const sequential = new Map(frames.map((frame) => [frame, sampleCameraRig(document, rig, clip, frame)!]))
    for (const frame of [96, 24, 0, 72, 48, 12, 84, 36, 60]) {
      const again = sampleCameraRig(document, rig, clip, frame)!
      expect(again.eye).toEqual(sequential.get(frame)!.eye)
      expect(again.rotation).toEqual(sequential.get(frame)!.rotation)
    }
    const other = sampleCameraRig(document, mk(43), clip, 36)!
    const mine = sequential.get(36)!
    const differs = Math.hypot(other.eye.x - mine.eye.x, other.eye.y - mine.eye.y, other.eye.z - mine.eye.z)
    expect(differs).toBeGreaterThan(1e-4)
    // Handheld segment time also resets at cuts by default.
    const cutClip = staticClip({
      cameraCuts: [
        { frame: 0, cameraId: 'cam-hero', id: 'shot-1' },
        { frame: 48, cameraId: 'cam-hero', id: 'shot-2' },
      ],
    })
    const cutDocument = rigDocument(cutClip)
    const carriedRig = normalizeCameraRigRecord({
      ...rig,
      secondary: { handheld: { seed: 42, positionAmplitudeMeters: 0.2, rotationAmplitudeDegrees: 3, carryThroughCuts: true } },
    })
    const resetAt = sampleCameraRig(cutDocument, rig, cutClip, 60)!
    const carriedAt = sampleCameraRig(cutDocument, carriedRig, cutClip, 60)!
    // Reset segment time at frame 60 (0.5 s after the cut) equals the
    // no-cut segment time at frame 12; carry-through equals frame 60.
    const plain = rigDocument(clip)
    const resetPeer = sampleCameraRig(plain, rig, clip, 12)!
    const carriedPeer = sampleCameraRig(plain, rig, clip, 60)!
    expectVecClose(resetAt.eye, resetPeer.eye, 12)
    expect(resetAt.rotation).toEqual(resetPeer.rotation)
    expectVecClose(carriedAt.eye, carriedPeer.eye, 12)
    expect(Math.hypot(carriedAt.eye.x - resetAt.eye.x, carriedAt.eye.y - resetAt.eye.y, carriedAt.eye.z - resetAt.eye.z))
      .toBeGreaterThan(1e-4)
  })
})

describe('camera rigs: transitions, hard cuts and shot regions', () => {
  it('lateral entry to shoulder chase to pullback stays continuous in heading and horizon', () => {
    const clip = acceleratingClip()
    const document = rigDocument(clip)
    const shoulder = normalizeCameraRigRecord({
      version: 1, id: 'rig-shoulder', cameraId: 'cam-hero', profile: 'shoulder',
      startFrame: 0, endFrame: 96,
      position: { kind: 'subject', subjectId: 'vessel', offset: v(2.2, 1.2, -4.5) },
      aim: { kind: 'subject', subjectId: 'vessel', leadMeters: 1 },
      lens: { kind: 'saved' },
      shift: { kind: 'fixed', shift: { x: -0.15, y: 0 } },
    })
    const pullback = normalizeCameraRigRecord({
      version: 1, id: 'rig-pullback', cameraId: 'cam-hero', profile: 'chase',
      startFrame: 0, endFrame: 96,
      position: { kind: 'subject', subjectId: 'vessel', offset: v(0, 2.5, -11) },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    const request = {
      outgoingRigId: 'rig-shoulder', outgoingCameraId: 'cam-hero',
      incomingRigId: 'rig-pullback', incomingCameraId: 'cam-hero',
      startFrame: 48, endFrame: 72, easing: 'eased' as const,
    }
    const options = { rigs: [shoulder, pullback] }
    // Endpoints pass through verbatim.
    const atStart = sampleCameraRigTransition(document, clip, request, 48, options)
    const shoulderAt48 = sampleCameraRig(document, shoulder, clip, 48)!
    expectVecClose(atStart.eye, shoulderAt48.eye, 12)
    const atEnd = sampleCameraRigTransition(document, clip, request, 72, options)
    const pullbackAt72 = sampleCameraRig(document, pullback, clip, 72)!
    expectVecClose(atEnd.eye, pullbackAt72.eye, 12)
    // Continuity across the blended span (heading + horizon stable).
    let previous: ReturnType<typeof sampleCameraRigTransition> | null = null
    for (let frame = 40; frame <= 80; frame += 4) {
      const sampled = sampleCameraRigTransition(document, clip, request, frame, options)
      expect(sampled.up.y).toBeGreaterThan(0.7)
      if (previous !== null) {
        const eyeStep = Math.hypot(
          sampled.eye.x - previous.eye.x, sampled.eye.y - previous.eye.y, sampled.eye.z - previous.eye.z,
        )
        expect(eyeStep).toBeLessThan(3)
        const rotationStep = 2 * Math.acos(Math.min(1, quatDot(sampled.rotation, previous.rotation))) * (180 / Math.PI)
        expect(rotationStep).toBeLessThan(15)
        const headingDot = vecDot(sampled.up, previous.up)
        expect(headingDot).toBeGreaterThan(0.98)
      }
      previous = sampled
    }
    // Mid-blend lens/shift stay bounded between the endpoints.
    const mid = sampleCameraRigTransition(document, clip, request, 60, options)
    expect(mid.shift.x).toBeGreaterThanOrEqual(-0.15 - 1e-9)
    expect(mid.shift.x).toBeLessThanOrEqual(0.1 + 1e-9)
  })

  it('rejects projection changes inside blends but supports them at hard cuts', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const persp = sampleSavedCamera(document, HERO, { clip, frame: 0 })
    const ortho = sampleSavedCamera(document, ORTHO, { clip, frame: 0 })
    expect(codeOf(() => blendSampledShotPoses(persp, ortho, 0.5))).toBe('RIG_PROJECTION_BLEND_INCOMPATIBLE')
    expect(codeOf(() => validateShotBlendCompatibility(persp, ortho))).toBe('RIG_PROJECTION_BLEND_INCOMPATIBLE')
    // Endpoint blends are hard-cut passes, not interpolations.
    expect(blendSampledShotPoses(persp, ortho, 0).projection).toBe('perspective')
    expect(blendSampledShotPoses(persp, ortho, 1).projection).toBe('orthographic')
    // A transition request crossing projections rejects inside the span.
    const cutClip = staticClip({
      cameraCuts: [
        { frame: 0, cameraId: 'cam-hero', id: 'shot-1' },
        { frame: 48, cameraId: 'cam-ortho', id: 'shot-2' },
      ],
    })
    const cutDocument = rigDocument(cutClip)
    const request = {
      outgoingCameraId: 'cam-hero', incomingCameraId: 'cam-ortho',
      startFrame: 24, endFrame: 48,
    }
    expect(codeOf(() => sampleCameraRigTransition(cutDocument, cutClip, request, 36))).toBe(
      'RIG_PROJECTION_BLEND_INCOMPATIBLE',
    )
    // The same change at the hard cut resolves cleanly per shot region.
    const before = sampleShotCameraRig(cutDocument, cutClip, 24)
    const after = sampleShotCameraRig(cutDocument, cutClip, 48)
    expect(before.pose.projection).toBe('perspective')
    expect(after.pose.projection).toBe('orthographic')
  })

  it('bounded lens interpolation across a blend stays between endpoints', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const a = sampleSavedCamera(document, HERO, { clip, frame: 0 }) // fov 50
    const b = sampleSavedCamera(document, WIDE, { clip, frame: 0 }) // fov 35
    for (const blend of [0.25, 0.5, 0.75]) {
      const blended = blendSampledShotPoses(a, b, blend)
      expect(blended.fovDegrees!).toBeGreaterThanOrEqual(35 - 1e-9)
      expect(blended.fovDegrees!).toBeLessThanOrEqual(50 + 1e-9)
      expect(blended.fovDegrees).toBeCloseTo(50 + (35 - 50) * blend, 9)
    }
  })

  it('sampleShotCameraRig resolves rigs per M05 region with viewport parity', () => {
    const clip = staticClip({
      cameraCuts: [
        { frame: 0, cameraId: 'cam-hero', id: 'shot-open' },
        { frame: 48, cameraId: 'cam-wide', id: 'shot-wide' },
      ],
    })
    const document = rigDocument(clip)
    const dolly = dollyRig({ endFrame: 96 })
    const look = normalizeCameraRigRecord({
      version: 1, id: 'rig-look-wide', cameraId: 'cam-wide', profile: 'look-at',
      startFrame: 0, endFrame: 96,
      position: { kind: 'saved' },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    const options = { rigs: [dolly, look] }
    const first = sampleShotCameraRig(document, clip, 24, options)
    expect(first.rigId).toBe('rig-dolly')
    expect(first.shotId).toBe('shot-open')
    const directFirst = sampleCameraRig(document, dolly, clip, 24)!
    expectVecClose(first.pose.eye, directFirst.eye, 12)
    expect(first.pose.rotation).toEqual(directFirst.rotation)
    const viaHook = sampleClipCameraWithRigs(document, clip, 'cam-hero', 24, options)
    expectVecClose(viaHook!.eye, directFirst.eye, 12)
    const second = sampleShotCameraRig(document, clip, 60, options)
    expect(second.rigId).toBe('rig-look-wide')
    expect(second.cameraId).toBe('cam-wide')
    // Shot-resolution conversion carries the same pose (parity).
    const converted = shotCameraPoseFromSample(WIDE, second.pose as never)
    expectVecClose(converted.position, second.pose.eye, 12)
    expectVecClose(converted.target, second.pose.target, 12)
  })
})

describe('camera rigs: look-at diagnostics', () => {
  it('coincident target keeps the base orientation with a stable diagnostic', () => {
    // Vessel sits exactly at the hero eye for the whole clip.
    const clip = staticClip({
      tracks: [{ nodeId: 'vessel', keys: [poseAt(0, v(0, 2, 10)), poseAt(192, v(0, 2, 10))] }],
    })
    const document = rigDocument(clip, [HERO], v(0, 2, 10))
    const rig = normalizeCameraRigRecord({
      version: 1, id: 'rig-look-coincident', cameraId: 'cam-hero', profile: 'look-at',
      startFrame: 0, endFrame: 48,
      position: { kind: 'saved' },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    const sampled = sampleCameraRig(document, rig, clip, 12)!
    expect(sampled.diagnostics.map((entry) => entry.code)).toContain('RIG_LOOK_AT_COINCIDENT')
    const base = sampleSavedCamera(document, HERO, { clip, frame: 12 })
    expect(quatDot(sampled.rotation, base.rotation)).toBeCloseTo(1, 12)
    expect(Number.isFinite(sampled.rotation.x + sampled.rotation.y + sampled.rotation.z + sampled.rotation.w)).toBe(true)
  })

  it('up hint parallel to the view reports a diagnostic and uses a deterministic up', () => {
    // Vessel directly below the hero eye: view direction is -Y.
    const clip = staticClip({
      tracks: [{ nodeId: 'vessel', keys: [poseAt(0, v(0, -5, 10)), poseAt(192, v(0, -5, 10))] }],
    })
    const document = rigDocument(clip, [HERO], v(0, -5, 10))
    const rig = normalizeCameraRigRecord({
      version: 1, id: 'rig-look-down', cameraId: 'cam-hero', profile: 'look-at',
      startFrame: 0, endFrame: 48,
      position: { kind: 'saved' },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    const first = sampleCameraRig(document, rig, clip, 12)!
    const again = sampleCameraRig(document, rig, clip, 12)!
    expect(first.diagnostics.map((entry) => entry.code)).toContain('RIG_LOOK_AT_UP_PARALLEL')
    expect(first.rotation).toEqual(again.rotation)
    expect(Math.hypot(first.up.x, first.up.y, first.up.z)).toBeCloseTo(1, 9)
    expect(first.up.y).toBeLessThan(0.5)
  })
})

describe('camera rigs: clearance diagnostics', () => {
  it('warns on subject clipping and near-plane approach, and stays quiet when clear', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const tinyShoulder = normalizeCameraRigRecord({
      version: 1, id: 'rig-shoulder-tiny', cameraId: 'cam-hero', profile: 'shoulder',
      startFrame: 0, endFrame: 48,
      position: { kind: 'subject', subjectId: 'vessel', offset: v(0.3, 0.1, -0.4) },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' },
      shift: { kind: 'fixed', shift: { x: -0.1, y: 0 } },
    })
    const clipped = sampleCameraRig(document, tinyShoulder, clip, 12, { subjectRadiusMeters: 2, nearPlaneMeters: 0.1 })!
    expect(clipped.diagnostics.map((entry) => entry.code)).toContain('RIG_CLEARANCE_SUBJECT_CLIPPING')

    const nearChase = normalizeCameraRigRecord({
      version: 1, id: 'rig-chase-near', cameraId: 'cam-hero', profile: 'chase',
      startFrame: 0, endFrame: 48,
      position: { kind: 'subject', subjectId: 'vessel', offset: v(0, 0.5, -6) },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    const nearSample = sampleCameraRig(document, nearChase, clip, 12, { subjectRadiusMeters: 5.9, nearPlaneMeters: 0.2 })!
    const codes = nearSample.diagnostics.map((entry) => entry.code)
    expect(codes).toContain('RIG_CLEARANCE_NEAR_PLANE')
    expect(codes).not.toContain('RIG_CLEARANCE_SUBJECT_CLIPPING')

    const clear = sampleCameraRig(document, chaseRig(), clip, 12, { subjectRadiusMeters: 1, nearPlaneMeters: 0.1 })!
    expect(clear.diagnostics).toEqual([])

    const report = diagnoseCameraRigClearance(document, tinyShoulder, clip, {
      subjectRadiusMeters: 2,
      nearPlaneMeters: 0.1,
      frames: [0, 24, 48],
    })
    expect(report.diagnostics.length).toBeGreaterThan(0)
    expect(report.minSubjectDistanceMeters).toBeCloseTo(Math.hypot(0.3, 0.1, 0.4), 6)
    expect(report.minSurfaceDistanceMeters!).toBeLessThan(0)
  })
})

describe('camera rigs: ownership conflicts', () => {
  it('reports binding conflicts against the saved camera record', () => {
    const clip = staticClip()
    const bound: NamedCameraRecord = {
      ...HERO,
      id: 'cam-bound',
      binding: {
        attachment: { nodeId: 'vessel', offset: v(0, 2, -8), space: 'local' },
        aim: { nodeId: 'vessel', offset: v(0, 0, 0), space: 'local' },
      },
    }
    const document = rigDocument(clip, [bound])
    const rig = normalizeCameraRigRecord({
      version: 1, id: 'rig-chase-bound', cameraId: 'cam-bound', profile: 'chase',
      startFrame: 0, endFrame: 48,
      position: { kind: 'subject', subjectId: 'vessel', offset: v(0, 1.5, -6) },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    const diagnostics = diagnoseCameraRigOwnership(document, rig, { clip })
    const codes = diagnostics.map((entry) => entry.code)
    expect(codes).toContain('RIG_CHANNEL_CONFLICT_BINDING_POSITION')
    expect(codes).toContain('RIG_CHANNEL_CONFLICT_BINDING_AIM')
    expect(codeOf(() => preflightCameraRigs(document, [rig], { clip }))).toBe('RIG_CHANNEL_CONFLICT_BINDING')
  })

  it('previews existing camera-key ownership and gates replacement on confirmation', () => {
    const clip = staticClip()
    let document = rigDocument(clip)
    const saved = sampleSavedCamera(document, HERO, { clip, frame: 24 })
    document = setCameraKey(document, 'clip-main', 'cam-hero', {
      frame: 24,
      eye: { ...saved.eye },
      rotation: { ...saved.rotation },
      focus: saved.focus,
      fovDegrees: 50,
    })
    const currentClip = document.clips[0]
    const rig = dollyRig()
    const inspection = inspectCameraRig(document, rig, { clip: currentClip })
    expect(inspection.replacement?.conflicts).toEqual([24])
    const keyDiagnostics = inspection.diagnostics.filter(
      (entry) => entry.code === 'RIG_CHANNEL_CONFLICT_CAMERA_KEYS',
    )
    expect(keyDiagnostics).toHaveLength(1)
    expect(keyDiagnostics[0].channel).toBe('position')
    expect(keyDiagnostics[0].frames).toEqual([24])
    expect(keyDiagnostics[0].severity).toBe('warning')
    expect(() => applyCameraRigBake(document, rig, currentClip)).toThrow(/confirm replacement/)
    const applied = applyCameraRigBake(document, rig, currentClip, { confirmReplace: true })
    expect(validateProjectDocument(applied)).toEqual([])
    expect(applied.clips[0].cameraTracks?.[0].keys.length).toBeGreaterThanOrEqual(2)
  })

  it('rejects duplicate channel owners for overlapping sibling rigs, allows disjoint ownership', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const first = chaseRig()
    const overlapping = chaseRig({ id: 'rig-chase-2' })
    const diagnostics = diagnoseCameraRigOwnership(document, first, { clip, peers: [overlapping] })
    expect(diagnostics.some((entry) => entry.code === 'RIG_DUPLICATE_OWNER')).toBe(true)
    expect(codeOf(() => preflightCameraRigs(document, [first, overlapping], { clip }))).toBe('RIG_DUPLICATE_OWNER')
    // Non-overlapping ranges on the same camera are fine.
    const later = chaseRig({ id: 'rig-chase-later', startFrame: 120, endFrame: 180 })
    expect(() => preflightCameraRigs(document, [first, later], { clip })).not.toThrow()
    // Complementary ownership (dolly position vs look-at aim) overlaps cleanly.
    const dolly = dollyRig({ endFrame: 48 })
    const look = normalizeCameraRigRecord({
      version: 1, id: 'rig-look', cameraId: 'cam-hero', profile: 'look-at',
      startFrame: 0, endFrame: 48,
      position: { kind: 'saved' },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    expect(() => preflightCameraRigs(document, [dolly, look], { clip })).not.toThrow()
  })

  it('rejects unknown subjects and routes with coded errors', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const ghost = chaseRig({ position: { kind: 'subject', subjectId: 'ghost', offset: v(0, 1, -6) }, aim: { kind: 'subject', subjectId: 'ghost' } })
    expect(codeOf(() => preflightCameraRigs(document, [ghost], { clip }))).toBe('RIG_UNKNOWN_SUBJECT')
    const rail = normalizeCameraRigRecord({
      version: 1, id: 'rig-rail-x', cameraId: 'cam-hero', profile: 'rail',
      startFrame: 0, endFrame: 48,
      position: { kind: 'path', routeId: 'route-missing' },
      aim: { kind: 'saved' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    expect(codeOf(() => sampleCameraRig(document, rail, clip, 12, { routes: [] }))).toBe('RIG_UNKNOWN_ROUTE')
  })
})

describe('camera rigs: bake materialization', () => {
  function orbitRig(sweep = 360, radius = 8): CameraRigRecord {
    return normalizeCameraRigRecord({
      version: 1, id: 'rig-orbit-bake', cameraId: 'cam-hero', profile: 'orbit',
      startFrame: 0, endFrame: 192,
      position: { kind: 'orbit', pivotNodeId: 'vessel', radiusMeters: radius, sweepDegrees: sweep },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
  }

  it('bakes within tolerance and rotation budget, refuses over-budget coded', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const rig = orbitRig()
    const baked = bakeCameraRigToKeys(document, rig, clip, {
      toleranceMeters: 0.05,
      maxRotationStepDegrees: 45,
      maxKeys: 64,
    })
    expect(baked.keys.length).toBeLessThanOrEqual(64)
    expect(baked.keys.length).toBeGreaterThan(8)
    expect(baked.maxDeviationMeters).toBeLessThanOrEqual(0.05 + 1e-9)
    expect(baked.maxRotationStepDegrees).toBeLessThanOrEqual(45 + 1e-9)
    expect(baked.keyFrames[0]).toBe(0)
    expect(baked.keyFrames[baked.keyFrames.length - 1]).toBe(192)
    // Recompute midpoint deviation of accepted segments against live rig.
    for (let index = 1; index < baked.keys.length; index += 1) {
      const a = baked.keys[index - 1]
      const b = baked.keys[index]
      if (b.frame - a.frame < 2) continue
      const midFrame = a.frame + Math.floor((b.frame - a.frame) / 2)
      const live = sampleCameraRig(document, rig, clip, midFrame)!
      const t = (midFrame - a.frame) / (b.frame - a.frame)
      const interp = {
        x: a.eye.x + (b.eye.x - a.eye.x) * t,
        y: a.eye.y + (b.eye.y - a.eye.y) * t,
        z: a.eye.z + (b.eye.z - a.eye.z) * t,
      }
      const deviation = Math.hypot(live.eye.x - interp.x, live.eye.y - interp.y, live.eye.z - interp.z)
      expect(deviation).toBeLessThanOrEqual(0.05 + 1e-6)
    }
    // Over-budget refuses coded and produces nothing.
    expect(codeOf(() => bakeCameraRigToKeys(document, rig, clip, { maxKeys: 3 }))).toBe(
      'RIG_BAKE_BUDGET_EXCEEDED',
    )
    // Endpoints of a 360° orbit bake close the loop.
    const first = baked.keys[0]
    const last = baked.keys[baked.keys.length - 1]
    expectVecClose(last.eye, first.eye, 9)
    expect(quatDot(last.rotation, first.rotation)).toBeCloseTo(1, 12)
  })

  it('applies as one undoable edit, retains the rig source and leaves keys editable', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const rig = orbitRig(180, 8)
    const before = JSON.stringify(rig)
    const session = new EditorSession(document)
    expect(session.apply(applyCameraRigBakeEdit(rig, clip, { toleranceMeters: 0.05 }))).toBe(true)
    const after = session.document
    const keys = after.clips[0].cameraTracks?.find((track) => track.cameraId === 'cam-hero')?.keys ?? []
    expect(keys.length).toBeGreaterThan(2)
    expect(validateProjectDocument(after)).toEqual([])
    // Source retained independently of generated keys.
    expect(JSON.stringify(rig)).toBe(before)
    // Viewport/sampled-shot parity: baked keys sampled through the
    // landed camera evaluator match the live rig at key frames.
    const bakedClip = after.clips[0]
    for (const keyFrame of [keys[0].frame, keys[Math.floor(keys.length / 2)].frame, keys[keys.length - 1].frame]) {
      const live = sampleCameraRig(document, rig, clip, keyFrame)!
      const sampled = sampleClipCamera(after, bakedClip, 'cam-hero', keyFrame)!
      expectVecClose(sampled.eye, live.eye, 9)
      expect(quatDot(sampled.rotation, live.rotation)).toBeCloseTo(1, 12)
    }
    // Generated keys remain ordinary editable keys.
    const tweaked = setCameraKey(after, 'clip-main', 'cam-hero', {
      ...keys[1],
      eye: { x: keys[1].eye.x + 0.5, y: keys[1].eye.y, z: keys[1].eye.z },
    })
    const sampledTweak = sampleClipCamera(tweaked, tweaked.clips[0], 'cam-hero', keys[1].frame)!
    expect(sampledTweak.eye.x).toBeCloseTo(keys[1].eye.x + 0.5, 9)
    // One undo restores the exact pre-bake document.
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(document)
    // Editing the rig source and re-baking materializes the new radius
    // without touching the earlier baked document.
    const wider = modifyCameraRigRecord(rig, {
      position: { kind: 'orbit', pivotNodeId: 'vessel', radiusMeters: 10, sweepDegrees: 180 },
    })
    const rebaked = bakeCameraRigToKeys(document, wider, clip, { toleranceMeters: 0.05 })
    const startEye = rebaked.keys[0].eye
    expect(Math.hypot(startEye.x, startEye.z)).toBeCloseTo(10, 9)
  })

  it('bake plan previews ownership, replacement and clearance before writing', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const tiny = normalizeCameraRigRecord({
      version: 1, id: 'rig-shoulder-bake', cameraId: 'cam-hero', profile: 'shoulder',
      startFrame: 0, endFrame: 48,
      position: { kind: 'subject', subjectId: 'vessel', offset: v(0.3, 0.1, -0.4) },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' },
      shift: { kind: 'fixed', shift: { x: -0.1, y: 0 } },
    })
    const plan = planCameraRigBake(document, tiny, clip, { subjectRadiusMeters: 2, nearPlaneMeters: 0.1 })
    expect(plan.clearance.diagnostics.map((entry) => entry.code)).toContain('RIG_CLEARANCE_SUBJECT_CLIPPING')
    expect(plan.replacement.conflicts).toEqual([])
    expect(plan.keys.length).toBeGreaterThanOrEqual(2)
    // Plan is read-only.
    expect(document.clips[0].cameraTracks).toBeUndefined()
  })

  it('bakes orthographic rigs with orthoHeight-only lens fields; seeded handheld bake repeats', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const orthoRig = normalizeCameraRigRecord({
      version: 1, id: 'rig-orbit-ortho', cameraId: 'cam-ortho', profile: 'orbit',
      startFrame: 0, endFrame: 48,
      position: { kind: 'orbit', pivotNodeId: 'vessel', radiusMeters: 5, sweepDegrees: 90 },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    const baked = bakeCameraRigToKeys(document, orthoRig, clip, { toleranceMeters: 0.05 })
    expect(baked.keys.every((key) => key.orthoHeight === 6 && key.fovDegrees === undefined)).toBe(true)

    const handheld = normalizeCameraRigRecord({
      version: 1, id: 'rig-hand-bake', cameraId: 'cam-hero', profile: 'handheld',
      startFrame: 0, endFrame: 48,
      position: { kind: 'saved' }, aim: { kind: 'saved' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
      secondary: { handheld: { seed: 7, positionAmplitudeMeters: 0.1, rotationAmplitudeDegrees: 1.5 } },
    })
    const first = bakeCameraRigToKeys(document, handheld, clip, { toleranceMeters: 1e-6, maxFrameStep: 6 })
    const second = bakeCameraRigToKeys(document, handheld, clip, { toleranceMeters: 1e-6, maxFrameStep: 6 })
    expect(second.keys).toEqual(first.keys)
    // Export parity: sampled baked keys equal the live rig at key frames.
    const applied = applyCameraRigBake(document, handheld, clip, { toleranceMeters: 1e-6, maxFrameStep: 6 })
    for (const key of first.keys) {
      const live = sampleCameraRig(document, handheld, clip, key.frame)!
      const sampled = sampleClipCamera(applied, applied.clips[0], 'cam-hero', key.frame)!
      expectVecClose(sampled.eye, live.eye, 9)
      expect(sampled.rotation).toEqual(live.rotation)
    }
  })
})

describe('camera rigs: motion preset adapters', () => {
  it('maps preset kinds to rig profiles and builds equivalent requests', () => {
    expect(cameraMotionPresetRigProfile('dolly')).toBe('dolly')
    expect(cameraMotionPresetRigProfile('orbit')).toBe('orbit')
    expect(cameraMotionPresetRigProfile('crane')).toBe('crane')
    expect(cameraMotionPresetRigProfile('truck')).toBe('rail')
    expect(cameraMotionPresetRigProfile('drift')).toBe('handheld')
    expect(cameraRigProfileMotionPresetRequest({
      rigProfile: 'chase', startFrame: 0, endFrame: 48, amplitude: 6,
    })).toBeNull()
    expect(cameraRigProfileMotionPresetRequest({
      rigProfile: 'rail', startFrame: 0, endFrame: 48, amplitude: 6,
    })).toBeNull()
  })

  it('dolly and orbit rigs reproduce their preset endpoints', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    // Dolly: travel forward 4 == preset dolly amplitude 4 along forward.
    const dolly = dollyRig()
    const request = cameraRigProfileMotionPresetRequest({
      rigProfile: 'dolly', startFrame: 0, endFrame: 48, amplitude: 4,
    })!
    const plan = planCameraMotionPreset(document, 'clip-main', 'cam-hero', request)
    const rigEnd = sampleCameraRig(document, dolly, clip, 48)!
    expectVecClose(rigEnd.eye, plan.keys[plan.keys.length - 1].eye, 9)
    expect(quatDot(rigEnd.rotation, plan.keys[plan.keys.length - 1].rotation)).toBeCloseTo(1, 12)
    // Orbit: world pivot at the origin, radius 10, full sweep.
    const orbit = normalizeCameraRigRecord({
      version: 1, id: 'rig-orbit-world', cameraId: 'cam-hero', profile: 'orbit',
      startFrame: 0, endFrame: 192,
      position: { kind: 'orbit', pivotPoint: v(0, 0, 0), radiusMeters: 10, sweepDegrees: 360 },
      aim: { kind: 'world', point: v(0, 0, 0) },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    const orbitRequest = cameraRigProfileMotionPresetRequest({
      rigProfile: 'orbit', startFrame: 0, endFrame: 192, amplitude: 10,
      pivot: v(0, 0, 0), sweepDegrees: 360, loop: true,
    })!
    const orbitPlan = planCameraMotionPreset(document, 'clip-main', 'cam-hero', orbitRequest)
    const rigStart = sampleCameraRig(document, orbit, clip, 0)!
    const rigEndOrbit = sampleCameraRig(document, orbit, clip, 192)!
    expectVecClose(rigStart.eye, orbitPlan.keys[0].eye, 9)
    expectVecClose(rigEndOrbit.eye, orbitPlan.keys[orbitPlan.keys.length - 1].eye, 9)
  })
})

describe('camera rigs: M09-constrained subject poses flow through rigs', () => {
  it('chase follows a path-constrained subject identically to the clip pose sampler', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const route = railRoute()
    const constraints: PathConstraintRecord[] = [{
      version: 1,
      id: 'vessel-rail',
      subjectId: 'vessel',
      pathRouteId: 'route-rail',
      attitude: 'keep',
    }]
    // The vessel's base track is static; the M09 constraint carries it
    // along the rail route, and the chase rig must observe that pose.
    const rig = normalizeCameraRigRecord({
      version: 1, id: 'rig-chase-constrained', cameraId: 'cam-hero', profile: 'chase',
      startFrame: 0, endFrame: 72,
      position: { kind: 'subject', subjectId: 'vessel', offset: v(0, 1.5, -6) },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    const options = { routes: [route], pathConstraints: constraints }
    const sampled = sampleCameraRig(document, rig, clip, 24, options)!
    const overrides = clipPoseOverrides(document, clip, 24, options)
    const vesselPose = overrides.get('vessel')!
    // Aim target is the constrained vessel origin.
    expectVecClose(sampled.target, vesselPose.position, 6)
    expect(vesselPose.position.x).toBeCloseTo(0, 6)
    // Without constraints the same rig aims at the static origin instead.
    const unconstrained = sampleCameraRig(document, rig, clip, 24)!
    expectVecClose(unconstrained.target, v(0, 0, 0), 6)
  })
})

describe('camera rigs: 1.17 wiring fixes F1-F4', () => {
  it('F1: undefined damping channels own both position and aim; explicit list narrows', () => {
    const clip = acceleratingClip()
    const document = rigDocument(clip)
    const both = normalizeCameraRigRecord({
      version: 1, id: 'rig-damped-both', cameraId: 'cam-hero', profile: 'look-at',
      startFrame: 0, endFrame: 96,
      position: { kind: 'saved' },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
      secondary: { damping: { lambdaPerSecond: 1.5 } },
    })
    expect(cameraRigOwnedChannels(both)).toContain('position')
    expect(cameraRigOwnedChannels(both)).toContain('aim')
    const aimOnly = normalizeCameraRigRecord({
      version: 1, id: 'rig-damped-aim', cameraId: 'cam-hero', profile: 'look-at',
      startFrame: 0, endFrame: 96,
      position: { kind: 'saved' },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
      secondary: { damping: { lambdaPerSecond: 1.5, channels: ['aim'] } },
    })
    expect(cameraRigOwnedChannels(aimOnly)).not.toContain('position')
    expect(cameraRigOwnedChannels(aimOnly)).toContain('aim')
    // Moving subject keys: the damped eye trails the undamped target eye.
    const chaseBoth = normalizeCameraRigRecord({
      version: 1, id: 'rig-chase-both', cameraId: 'cam-hero', profile: 'chase',
      startFrame: 0, endFrame: 96,
      position: { kind: 'subject', subjectId: 'vessel', offset: v(0, 1.5, -6) },
      aim: { kind: 'subject', subjectId: 'vessel' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
      secondary: { damping: { lambdaPerSecond: 1.5 } },
    })
    const damped = sampleCameraRig(document, chaseBoth, clip, 48)!
    const undamped = sampleCameraRig(document, chaseRig(), clip, 48)!
    expect(Math.hypot(
      damped.eye.x - undamped.eye.x,
      damped.eye.y - undamped.eye.y,
      damped.eye.z - undamped.eye.z,
    )).toBeGreaterThan(0.05)
    expect(damped.channelOwners.position).toBe('rig:rig-chase-both')
    expect(damped.channelOwners.aim).toBe('rig:rig-chase-both')
  })

  it('F2: hooks honour clipId scope, refuse mismatches and duplicate owners', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const scopedHere = chaseRig({ id: 'rig-scoped-here', clipId: 'clip-main' })
    const sampled = sampleClipCameraWithRigs(document, clip, 'cam-hero', 24, { rigs: [scopedHere] })
    expect(sampled).not.toBeNull()
    expect('rigId' in sampled!).toBe(true)

    const scopedElsewhere = chaseRig({ id: 'rig-scoped-elsewhere', clipId: 'clip-other' })
    expect(
      codeOf(() => sampleClipCameraWithRigs(document, clip, 'cam-hero', 24, { rigs: [scopedElsewhere] })),
    ).toBe('RIG_CLIP_MISMATCH')
    const diagnostics = diagnoseCameraRigOwnership(document, scopedElsewhere, { clip })
    expect(diagnostics.some((d) => d.code === 'RIG_CLIP_MISMATCH' && d.severity === 'error')).toBe(true)

    const duplicate = chaseRig({ id: 'rig-duplicate' })
    expect(
      codeOf(() => sampleClipCameraWithRigs(document, clip, 'cam-hero', 24, { rigs: [scopedHere, duplicate] })),
    ).toBe('RIG_DUPLICATE_OWNER')

    // Shot hook honours the same scope filter.
    const shotClip = staticClip({
      cameraCuts: [{ frame: 0, cameraId: 'cam-hero' }],
    })
    const shotDocument = rigDocument(shotClip)
    expect(
      codeOf(() => sampleShotCameraRig(shotDocument, shotClip, 24, { rigs: [scopedElsewhere] })),
    ).toBe('RIG_CLIP_MISMATCH')
  })

  it('F3: path driver start/end validation is pairwise and effective', () => {
    const base = {
      version: 1, id: 'rig-rail-range', cameraId: 'cam-hero', profile: 'rail',
      startFrame: 0, endFrame: 48,
      aim: { kind: 'saved' },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    }
    const inverted = validateCameraRigRecord({
      ...base,
      position: { kind: 'path', routeId: 'route-rail', startFrame: 40, endFrame: 10 },
    })
    expect(inverted.some((issue) => issue.includes('path endFrame must be at or after startFrame'))).toBe(true)
    const effectiveInverted = validateCameraRigRecord({
      ...base,
      position: { kind: 'path', routeId: 'route-rail', startFrame: 60 },
    })
    expect(effectiveInverted.some((issue) => issue.includes('effective range'))).toBe(true)
    const ordered = validateCameraRigRecord({
      ...base,
      position: { kind: 'path', routeId: 'route-rail', startFrame: 10, endFrame: 40 },
    })
    expect(ordered).toEqual([])
  })

  it('F4: path-tangent aim follows the position path driver frames, not the rig range', () => {
    const clip = staticClip()
    const document = rigDocument(clip)
    const route = createBezierPathRecord({
      id: 'route-plain',
      name: 'Plain',
      points: [v(-6, 2, 12), v(6, 2, 12)],
    })
    const rig = normalizeCameraRigRecord({
      version: 1, id: 'rig-rail-aim', cameraId: 'cam-hero', profile: 'rail',
      startFrame: 0, endFrame: 144,
      position: { kind: 'path', routeId: 'route-plain', startFrame: 0, endFrame: 72 },
      aim: { kind: 'path-tangent', routeId: 'route-plain', lookAheadMeters: 3 },
      lens: { kind: 'saved' }, shift: { kind: 'saved' },
    })
    const sampled = sampleCameraRig(document, rig, clip, 36, { routes: [route] })!
    // Driver frames 0..72 (3 s): at frame 36 the eye is halfway (x=0) and
    // the tangent aim point sits 3 m ahead (x=3). Rig-range timing (6 s)
    // would put the eye at x=-3 and the aim at x=0 instead.
    expectVecClose(sampled.eye, v(0, 2, 12), 6)
    expectVecClose(sampled.target, v(3, 2, 12), 6)
  })
})
