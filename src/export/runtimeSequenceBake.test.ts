import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import type { AnimationClip } from '../editor/animationTypes'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type NamedCameraRecord,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { captureSharedRig } from '../editor/sharedRig'
import { normalizeCameraRigRecord } from '../editor/cameraRigs'
import { PATH_CONSTRAINT_VERSION, type PathConstraintRecord } from '../editor/pathConstraints'
import { boundArmDocument, armRows } from '../editor/partSkin.fixture'
import { skinBindFromRecord } from '../editor/partSkin'
import { evaluateSkinPointWithMatrices, jointWorldMatrices, skinMatricesFromJointWorlds } from '../editor/skinDeformation'
import { createNodeWorldMatrix, buildGroupLookup } from '../scene/sceneMath'
import { sampleClipPoseWithConstraints, type LocalPose } from '../editor/animationPose'
import {
  canonicalCinematicJson,
  cinematicSourceFingerprint,
  planCinematicDelivery,
  PORTABLE_GLB_PROFILE,
  PROPOSED_GODOT_CINEMATIC_PROFILE,
  type CinematicFrameRate,
} from './cinematicDeliveryManifest'
import { planSkeletalExport } from './skeletalExport'
import {
  assertRuntimeBakeReady,
  planRuntimeSequenceBake,
  replayRuntimeBakeEvents,
  RUNTIME_BAKE_SIDECAR_DESTINATION,
  RUNTIME_BAKE_SIDECAR_KIND,
  RUNTIME_SEQUENCE_BAKE_SCHEMA_VERSION,
  RuntimeBakeBlockedError,
  toRuntimeBakeSidecar,
  type RuntimeBakePlan,
  type RuntimeBakeTrsKey,
} from './runtimeSequenceBake'

const RATE_24: CinematicFrameRate = { numerator: 24, denominator: 1 }
const RATE_60: CinematicFrameRate = { numerator: 60, denominator: 1 }
const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
const TIGHT_BOUNDS = { position: 1e-3, angleDegrees: 0.1, scale: 1e-3, maxKeysPerTrack: 1024 }

function v(x: number, y: number, z: number): Vec3 { return { x, y, z } }

function rotY(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}

function rotZ(degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 180 / 2
  return { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) }
}

function part(id: string, name: string, parentGroupId: string | null = null, overrides: Partial<ProjectDocument['parts'][number]> = {}): ProjectDocument['parts'][number] {
  return {
    ...createPart({
      id,
      name,
      parentGroupId,
      mesh: createBoxMesh({ idPrefix: id }),
      transform: createIdentityTransform(),
    }),
    ...overrides,
  }
}

function group(
  id: string,
  name: string,
  overrides: Omit<Parameters<typeof createGroup>[0], 'id' | 'name'> = {},
): ProjectDocument['groups'][number] {
  return createGroup({ id, name, ...overrides })
}

function camera(id: string, name: string, overrides: Partial<NamedCameraRecord> = {}): NamedCameraRecord {
  return {
    id,
    name,
    position: { x: 0, y: 1.5, z: 8 },
    target: { x: 0, y: 0.5, z: 0 },
    up: { x: 0, y: 1, z: 0 },
    projection: 'perspective',
    fovDegrees: 45,
    ...overrides,
  }
}

function constraint(partial: Partial<PathConstraintRecord> & { id: string; subjectId: string }): PathConstraintRecord {
  return { version: PATH_CONSTRAINT_VERSION, ...partial }
}

/** Interpolate a baked TRS track at an arbitrary source frame. */
function poseAt(keys: readonly RuntimeBakeTrsKey[], frame: number): LocalPose {
  let low = 0
  let high = keys.length - 1
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2)
    if (keys[mid]!.sourceFrame <= frame) low = mid
    else high = mid
  }
  const a = keys[low]!
  const b = keys[high]!
  const t = b.sourceFrame === a.sourceFrame ? 0 : (frame - a.sourceFrame) / (b.sourceFrame - a.sourceFrame)
  let q = new THREE.Quaternion(a.rotation.x, a.rotation.y, a.rotation.z, a.rotation.w)
  let qb = new THREE.Quaternion(b.rotation.x, b.rotation.y, b.rotation.z, b.rotation.w)
  if (q.dot(qb) < 0) qb.set(-qb.x, -qb.y, -qb.z, -qb.w)
  q = q.slerp(qb, t)
  return {
    position: {
      x: a.position.x + (b.position.x - a.position.x) * t,
      y: a.position.y + (b.position.y - a.position.y) * t,
      z: a.position.z + (b.position.z - a.position.z) * t,
    },
    rotation: { x: q.x, y: q.y, z: q.z, w: q.w },
    scale: {
      x: a.scale.x + (b.scale.x - a.scale.x) * t,
      y: a.scale.y + (b.scale.y - a.scale.y) * t,
      z: a.scale.z + (b.scale.z - a.scale.z) * t,
    },
  }
}

function bakedPoseMap(plan: RuntimeBakePlan, clipId: string, frame: number): Map<string, LocalPose> {
  const clip = plan.clips.find((c) => c.clipId === clipId)!
  return new Map(clip.tracks.map((t) => [t.sourceId, poseAt(t.keys, frame)]))
}

function sourceClip(): AnimationClip {
  return {
    id: 'clip-source',
    name: 'Source',
    endFrame: 24,
    loop: false,
    tracks: [{
      nodeId: 'part-constrained',
      keys: [
        { frame: 0, position: v(0, 0, 0), rotation: { ...IDENTITY } },
        { frame: 12, position: v(0.2, 0.1, 0), rotation: rotY(15) },
        { frame: 24, position: v(0.4, 0, 0), rotation: rotY(30) },
      ],
    }],
  }
}

function sequenceClip(): AnimationClip {
  return {
    id: 'clip-sequence',
    name: 'Sequence',
    endFrame: 96,
    fps: 24,
    loop: false,
    // Four repeats of the 24-frame source → seams at 24, 48, 72, terminal at 96.
    instances: [{ id: 'inst-1', sourceClipId: 'clip-source', startFrame: 0, repeatCount: 4 }],
    tracks: [
      {
        nodeId: 'g-uniform',
        keys: [
          { frame: 0, position: v(0, 0, 0), rotation: { ...IDENTITY } },
          { frame: 48, position: v(0.6, 0, 0), rotation: rotY(12) },
          { frame: 96, position: v(1.2, 0, 0), rotation: rotY(24) },
        ],
      },
      {
        nodeId: 'part-scaled',
        keys: [
          { frame: 0, position: v(0, 0, 0), rotation: { ...IDENTITY }, scale: v(1, 1, 1) },
          { frame: 96, position: v(0.3, 0.2, 0), rotation: rotZ(18), scale: v(1.05, 0.95, 1.02) },
        ],
      },
    ],
    cameraCuts: [
      { frame: 0, cameraId: 'cam-wide' },
      { frame: 48, cameraId: 'cam-close' },
    ],
    cameraTracks: [{
      cameraId: 'cam-wide',
      keys: [
        { frame: 0, eye: v(0, 1.5, 8), rotation: { ...IDENTITY }, focus: 8, fovDegrees: 45, hold: 6 },
        { frame: 48, eye: v(1.5, 1.8, 7), rotation: rotY(-4), focus: 7, fovDegrees: 40 },
      ],
    }],
    markers: [
      { id: 'm-start', name: 'start', frame: 0 },
      { id: 'm-cut', name: 'cut', frame: 48 },
      { id: 'm-hold', name: 'terminal hold', frame: 96 },
    ],
    textureKeys: [{ frame: 48, textureId: 'tex-1', variantId: null }],
  }
}

function denseDocument(): ProjectDocument {
  return createProject({
    id: 'project-d2',
    name: 'D2 dense fixture',
    groups: [
      group('g-uniform', 'UniformPivot', {
        transform: { ...createIdentityTransform(), scale: v(1.5, 1.5, 1.5), rotation: rotY(20) },
      }),
      group('g-scaled', 'NonUniformPivot', {
        transform: { ...createIdentityTransform(), scale: v(2, 1, 0.5), rotation: rotY(25) },
      }),
    ],
    parts: [
      part('part-constrained', 'Constrained', 'g-uniform'),
      part('part-scaled', 'ScaledChild', 'g-scaled'),
    ],
    materials: [{ id: 'mat-body', name: 'Body', color: [200, 120, 60, 255] }],
    cameras: [camera('cam-wide', 'Wide'), camera('cam-close', 'Close', { position: v(0, 1, 4), fovDegrees: 35 })],
    clips: [sourceClip(), sequenceClip()],
    pathConstraints: [
      constraint({
        id: 'aim-constrained',
        subjectId: 'part-constrained',
        clipId: 'clip-sequence',
        attitude: 'look-at',
        lookAt: { kind: 'world', point: v(8, 2, 6) },
      }),
    ],
    cameraRigs: [
      normalizeCameraRigRecord({
        version: 1,
        id: 'rig-close',
        cameraId: 'cam-close',
        profile: 'chase',
        startFrame: 48,
        endFrame: 96,
        position: { kind: 'subject', subjectId: 'part-scaled', offset: v(0, 1.2, -5) },
        aim: { kind: 'subject', subjectId: 'part-scaled' },
        lens: { kind: 'saved' },
        shift: { kind: 'saved' },
      }),
    ],
  })
}

function feature(plan: RuntimeBakePlan, name: string) {
  return plan.features.find((f) => f.feature === name)
}

describe('D2 runtime sequence bake', () => {
  it('reuses D1 header/fingerprint/IDs, emits portable sidecar JSON and never mutates the source', () => {
    const document = denseDocument()
    const before = canonicalCinematicJson(document)
    const withDither: ProjectDocument = { ...document, presentation: { ditheredLighting: true } }
    const beforeDither = canonicalCinematicJson(withDither)
    const d1 = planCinematicDelivery({
      document: withDither,
      profile: PORTABLE_GLB_PROFILE,
      sequence: { clipId: 'clip-sequence' },
      outputFrameRate: RATE_60,
    })
    const plan = planRuntimeSequenceBake({
      document: withDither,
      profile: PORTABLE_GLB_PROFILE,
      sequence: { clipId: 'clip-sequence' },
      outputFrameRate: RATE_60,
      errorBounds: TIGHT_BOUNDS,
    })
    expect(plan.schemaVersion).toBe(RUNTIME_SEQUENCE_BAKE_SCHEMA_VERSION)
    expect(plan.kind).toBe('runtime-sequence-bake-plan')
    expect(plan.header.source.fingerprint).toBe(cinematicSourceFingerprint(withDither))
    expect(plan.evidence.sourceFingerprint).toBe(d1.evidence.sourceFingerprint)
    expect(plan.evidence.playbackVerified).toBe(false)
    expect(plan.evidence.planFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(plan.sequence?.duration).toEqual(d1.sequence?.duration)
    expect(plan.events.map((e) => e.eventId)).toEqual(d1.events.map((e) => e.eventId))
    expect(plan.events.map((e) => e.time)).toEqual(d1.events.map((e) => e.time))
    expect(plan.cuts.map((c) => c.cutId)).toEqual(d1.cuts.map((c) => c.cutId))
    expect(plan.header.conventions.timeRoundingRule).toBe(d1.header.conventions.timeRoundingRule)
    expect(plan.header.conventions.export).toEqual(d1.header.conventions.export)
    expect(feature(plan, 'model-geometry')?.status).toBe('exact')
    expect(feature(plan, 'rigid-trs-animation')?.status).toBe('baked')
    expect(feature(plan, 'timeline-markers')?.status).toBe('sidecar')
    expect(feature(plan, 'camera-pose-animation')?.status).toBe('baked')
    expect(feature(plan, 'dithered-lighting')?.status).toBe('omitted')
    expect(plan.legacy.legacyExportsUnchanged).toBe(true)

    // Pure, deterministic, JSON-portable.
    expect(planRuntimeSequenceBake({
      document: structuredClone(withDither),
      profile: PORTABLE_GLB_PROFILE,
      sequence: { clipId: 'clip-sequence' },
      outputFrameRate: RATE_60,
      errorBounds: TIGHT_BOUNDS,
    })).toEqual(plan)
    const sidecar = toRuntimeBakeSidecar(plan)
    expect(sidecar.kind).toBe(RUNTIME_BAKE_SIDECAR_KIND)
    expect(sidecar.destination).toBe(RUNTIME_BAKE_SIDECAR_DESTINATION)
    expect(JSON.parse(JSON.stringify(sidecar))).toEqual(sidecar)
    expect(canonicalCinematicJson(document)).toBe(before)
    expect(canonicalCinematicJson(withDither)).toBe(beforeDither)
  })

  it('bakes parented rigid + constrained + rigged + nested/repeat poses at 24 and 60 fps with verified parity', () => {
    const document = denseDocument()
    for (const rate of [RATE_24, RATE_60]) {
      const plan = planRuntimeSequenceBake({
        document,
        sequence: { clipId: 'clip-sequence' },
        outputFrameRate: rate,
        errorBounds: TIGHT_BOUNDS,
      })
      expect(plan.ok, JSON.stringify(plan.issues)).toBe(true)
      expect(assertRuntimeBakeReady(plan)).toBeUndefined()
      expect(plan.parity.parentedRigid.applicable).toBe(true)
      expect(plan.parity.parentedRigid.pass).toBe(true)
      expect(plan.parity.skinned.applicable).toBe(false)
      expect(plan.clips).toHaveLength(1)
      const clip = plan.clips[0]!
      expect(clip.measurement.budgetMet).toBe(true)
      expect(clip.measurement.keyLimitMet).toBe(true)
      expect(clip.cameraTracks.length).toBeGreaterThan(0)
      expect(clip.lensKeys.length).toBeGreaterThan(0)

      // Quaternion sign continuity per track and forced cut/marker/repeat samples.
      for (const track of clip.tracks) {
        for (let i = 1; i < track.keys.length; i += 1) {
          const a = track.keys[i - 1]!.rotation
          const b = track.keys[i]!.rotation
          const dot = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w
          expect(dot).toBeGreaterThanOrEqual(-1e-9)
        }
      }
      const forced = new Set(clip.forcedFrames)
      for (const frame of [0, 24, 48, 72, 96, 6, 54]) {
        expect([...forced].some((f) => Math.abs(f - frame) < 1e-6), `forced frame ${frame}`).toBe(true)
      }
      expect(forced.has(48 - 24 / (rate.numerator / rate.denominator))).toBe(true)

      // Direct parented rigid world-probe comparison at fractional frames.
      const baked = bakedPoseMap(plan, 'clip-sequence', 0)
      const native = sampleClipPoseWithConstraints(document, document.clips[1]!, 0)
      expect(baked.size).toBe(native.poses.size)
      for (let frame = 0; frame <= 96; frame += 1.5) {
        const bPoses = bakedPoseMap(plan, 'clip-sequence', frame)
        const nPoses = sampleClipPoseWithConstraints(document, document.clips[1]!, frame).poses
        const part = document.parts.find((p) => p.id === 'part-scaled')!
        const bw = createNodeWorldMatrix(part, document, bPoses, buildGroupLookup(document))
        const nw = createNodeWorldMatrix(part, document, nPoses, buildGroupLookup(document))
        for (const vertex of part.mesh.vertices) {
          const a = new THREE.Vector3(vertex.position.x, vertex.position.y, vertex.position.z).applyMatrix4(bw)
          const b = new THREE.Vector3(vertex.position.x, vertex.position.y, vertex.position.z).applyMatrix4(nw)
          expect(a.distanceTo(b)).toBeLessThanOrEqual(TIGHT_BOUNDS.position * 2)
        }
      }
      // Every lens key must name an owning cut from plan.cuts, with its source
      // tick inside that cut's half-open span.
      const cutIds = new Set(plan.cuts.map((c) => c.cutId))
      expect(cutIds.size).toBe(2)
      expect(new Set(clip.lensKeys.map((k) => k.cutId))).toEqual(cutIds)
      for (const key of clip.lensKeys) {
        expect(cutIds.has(key.cutId)).toBe(true)
        const owner = plan.cuts.find((c) => c.cutId === key.cutId)!
        expect(key.sourceFrame).toBeGreaterThanOrEqual(owner.sourceFrame)
        expect(
          key.sourceFrame < owner.spanEndSourceFrameExclusive
          || (owner.terminalHold && key.sourceFrame === owner.spanEndSourceFrameExclusive),
        ).toBe(true)
      }
      // Resolved shot camera TRS tracks include the rigged close camera.
      expect(clip.cameraTracks.some((t) => t.sourceId === 'cam-close')).toBe(true)
      expect(plan.playback.every((p) => p.pass)).toBe(true)
      expect(plan.playback.map((p) => p.mode).sort()).toEqual(['forward', 'repeat', 'reverse', 'terminal-hold'])
      expect(plan.playback.every((p) => p.outputFrameRate === rate)).toBe(true)
    }
  })

  it('compares skinned sample parity against native S2 evaluation at 24 and 60 fps', () => {
    const base = boundArmDocument()
    const clip: AnimationClip = {
      ...base.clips[0]!,
      endFrame: 48,
      tracks: base.clips[0]!.tracks.map((t) => ({
        ...t,
        keys: [
          ...t.keys,
          { frame: 48, position: t.keys[t.keys.length - 1]!.position, rotation: t.keys[t.keys.length - 1]!.rotation },
        ],
      })),
      cameraCuts: [{ frame: 0, cameraId: 'cam-skin' }],
      markers: [{ id: 'm-end', name: 'end', frame: 48 }],
    }
    const document: ProjectDocument = {
      ...base,
      cameras: [camera('cam-skin', 'Skin cam')],
      clips: [clip],
    }
    expect(planSkeletalExport(document).joints.length).toBeGreaterThan(0)
    expect(armRows.length).toBe(4)

    for (const rate of [RATE_24, RATE_60]) {
      const plan = planRuntimeSequenceBake({
        document,
        sequence: { clipId: 'bend' },
        outputFrameRate: rate,
        errorBounds: TIGHT_BOUNDS,
      })
      expect(plan.ok, JSON.stringify(plan.issues)).toBe(true)
      expect(plan.parity.skinned.applicable).toBe(true)
      expect(plan.parity.skinned.pass).toBe(true)
      expect(plan.parity.skinned.probeCount).toBeGreaterThan(0)
      expect(feature(plan, 'skeletal-animation')?.status).toBe('baked')
      expect(plan.assets.skinPartIds).toEqual(['part-arm'])
      expect(plan.legacy.paths.join(' ')).toContain('skin-v1 skeletal')

      // Independent skinned vertex comparison using S2 analytic evaluator.
      const bindResult = skinBindFromRecord(document, document.skins![0]!)
      expect(bindResult.ok).toBe(true)
      if (!bindResult.ok) continue
      const bind = bindResult.bind
      const part = document.parts.find((p) => p.id === 'part-arm')!
      const baked = plan.clips[0]!
      for (const frame of [0, 4.5, 12, 18.75, 24, 36.4, 48]) {
        const nPoses = sampleClipPoseWithConstraints(document, clip, frame).poses
        const bPoses = bakedPoseMap(plan, 'bend', frame)
        const nativeMatrices = skinMatricesFromJointWorlds(bind, jointWorldMatrices(bind, document, nPoses))
        const bakedMatrices = skinMatricesFromJointWorlds(bind, jointWorldMatrices(bind, document, bPoses))
        for (const [vertexId, row] of bind.rowsByVertexId) {
          const vertex = part.mesh.vertices.find((vp) => vp.id === vertexId)!
          const a = evaluateSkinPointWithMatrices(row, vertex.position, nativeMatrices)
          const b = evaluateSkinPointWithMatrices(row, vertex.position, bakedMatrices)
          expect(Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)).toBeLessThanOrEqual(TIGHT_BOUNDS.position * 2)
        }
      }
      expect(baked.tracks.find((t) => t.sourceId === 'g-elbow')!.quaternionSignCorrections).toBeGreaterThanOrEqual(0)
    }
  })

  it('serializes ordered half-open retimed events with cut ownership and exactly-once replay', () => {
    const clip: AnimationClip = {
      ...sequenceClip(),
      markers: [
        { id: 'm-start', name: 'start', frame: 0 },
        { id: 'm-cut-a', name: 'cut simultaneous a', frame: 48 },
        { id: 'm-cut-b', name: 'cut simultaneous b', frame: 48 },
        { id: 'm-mid', name: 'mid', frame: 72 },
        { id: 'm-end', name: 'end hold', frame: 96 },
      ],
    }
    const document: ProjectDocument = { ...denseDocument(), clips: [sourceClip(), clip] }

    for (const rate of [RATE_24, RATE_60]) {
      const plan = planRuntimeSequenceBake({
        document,
        sequence: { clipId: 'clip-sequence' },
        outputFrameRate: rate,
        errorBounds: TIGHT_BOUNDS,
        terminalHoldFrames: 2,
      })
      expect(plan.ok, JSON.stringify(plan.issues)).toBe(true)
      expect(plan.events.map((e) => e.eventId)).toEqual([
        'clip-sequence:m-start',
        'clip-sequence:m-cut-a',
        'clip-sequence:m-cut-b',
        'clip-sequence:m-mid',
        'clip-sequence:m-end',
      ])
      expect(plan.events.map((e) => e.outputFrame)).toEqual([0, 48 * rate.numerator / 24, 48 * rate.numerator / 24, 72 * rate.numerator / 24, 96 * rate.numerator / 24])
      expect(plan.events.map((e) => e.time.sourceFrame)).toEqual([0, 48, 48, 72, 96])
      expect(plan.events[1]!.boundarySize).toBe(2)
      expect(plan.events[1]!.boundaryOrder).toBe(0)
      expect(plan.events[2]!.boundaryOrder).toBe(1)
      expect(plan.events[0]!.cutId).toBe('clip-sequence:cut:0')
      expect(plan.events[2]!.cutId).toBe('clip-sequence:cut:48')
      expect(plan.events[2]!.cameraId).toBe('cam-close')
      expect(plan.events[3]!.cutId).toBe('clip-sequence:cut:48')
      expect(plan.events[4]!.terminalHold).toBe(true)
      expect(plan.events.filter((e) => e.terminalHoldOwner)).toHaveLength(1)
      expect(plan.events[4]!.spanEndOutputFrameExclusive).toBe(plan.sequence!.duration.outputFrame + 2)
      expect(plan.cuts[0]!.spanEndOutputFrameExclusive).toBe(plan.cuts[1]!.outputFrame)
      expect(plan.cuts[1]!.terminalHold).toBe(true)

      const replay = replayRuntimeBakeEvents(plan, { repeat: 3 })
      expect(replay.ok).toBe(true)
      expect(replay.spanPartitionOk).toBe(true)
      expect(replay.cutOwnershipOk).toBe(true)
      expect(replay.duplicates).toEqual([])
      expect(replay.missed).toEqual([])
      expect(replay.countsByEventId['clip-sequence:m-start']).toBe(3)
      expect(replay.countsByEventId['clip-sequence:m-cut-a']).toBe(3)
      expect(replay.countsByEventId['clip-sequence:m-mid']).toBe(3)
      expect(replay.countsByEventId['clip-sequence:m-end']).toBe(1)
      expect(replay.dispatches.length).toBe(4 * 3 + 1)
      expect(replay.dispatches).toEqual([...replay.dispatches].sort((a, b) =>
        a.iteration - b.iteration || a.outputTick - b.outputTick || (a.eventId < b.eventId ? -1 : 1)))

      const reversed = replayRuntimeBakeEvents(plan, { repeat: 2, reverse: true })
      expect(reversed.ok).toBe(true)
      expect(reversed.countsByEventId).toEqual({
        'clip-sequence:m-start': 2,
        'clip-sequence:m-cut-a': 2,
        'clip-sequence:m-cut-b': 2,
        'clip-sequence:m-mid': 2,
        'clip-sequence:m-end': 1,
      })
      const withoutHold = replayRuntimeBakeEvents(plan, { repeat: 2, includeTerminalHold: false })
      expect(withoutHold.ok).toBe(true)
      expect(withoutHold.countsByEventId['clip-sequence:m-end']).toBeUndefined()
    }
  })

  it('diagnoses constraint cycles and parent shear by failing node, blocking before writes', () => {
    const clip: AnimationClip = {
      id: 'clip-cycle',
      name: 'Cycle',
      endFrame: 24,
      loop: false,
      tracks: [],
    }
    const cyclic = createProject({
      id: 'project-cycle',
      name: 'Cycle',
      groups: [group('node-a', 'A'), group('node-b', 'B')],
      clips: [clip],
      pathConstraints: [
        constraint({ id: 'a-aims-b', subjectId: 'node-a', attitude: 'look-at', lookAt: { kind: 'node', nodeId: 'node-b' } }),
        constraint({ id: 'b-aims-a', subjectId: 'node-b', attitude: 'look-at', lookAt: { kind: 'node', nodeId: 'node-a' } }),
      ],
    })
    const cyclePlan = planRuntimeSequenceBake({ document: cyclic, sequence: { clipId: 'clip-cycle' } })
    expect(cyclePlan.ok).toBe(false)
    expect(cyclePlan.readyToWrite).toBe(false)
    const cycleIssue = cyclePlan.issues.find((i) => i.code === 'constraint-cycle')!
    expect(cycleIssue).toBeDefined()
    expect(['node-a', 'node-b']).toContain(cycleIssue.nodeId)
    expect(cycleIssue.message).toContain('node-a')
    expect(cycleIssue.message).toContain('node-b')
    expect(() => assertRuntimeBakeReady(cyclePlan)).toThrow(RuntimeBakeBlockedError)

    const sheared = createProject({
      id: 'project-shear',
      name: 'Shear',
      groups: [
        group('shear-grandparent', 'GP', { transform: { ...createIdentityTransform(), scale: v(3, 1, 1) } }),
        group('shear-parent', 'P', {
          parentGroupId: 'shear-grandparent',
          transform: { ...createIdentityTransform(), rotation: rotY(45) },
        }),
        group('subject', 'Subject', { parentGroupId: 'shear-parent' }),
      ],
      clips: [clip],
      pathConstraints: [
        constraint({ id: 'aim-sheared', subjectId: 'subject', attitude: 'look-at', lookAt: { kind: 'world', point: v(10, 2, 0) } }),
      ],
    })
    const shearPlan = planRuntimeSequenceBake({ document: sheared, sequence: { clipId: 'clip-cycle' } })
    expect(shearPlan.ok).toBe(false)
    const shearIssue = shearPlan.issues.find((i) => i.code === 'parent-shear')!
    expect(shearIssue).toBeDefined()
    expect(shearIssue.nodeId).toBe('subject')
    expect(shearIssue.constraintId).toBe('aim-sheared')
    expect(shearIssue.message).toContain('sheared')
  })

  it('diagnoses group parent cycles, hard key limits and required unsupported features', () => {
    const clip: AnimationClip = {
      id: 'clip-linear',
      name: 'Linear',
      endFrame: 48,
      loop: false,
      tracks: [{
        nodeId: 'part-body',
        keys: [
          { frame: 0, position: v(0, 0, 0), rotation: { ...IDENTITY } },
          { frame: 48, position: v(2, 0, 0), rotation: rotY(40) },
        ],
      }],
    }
    const doc = createProject({
      id: 'project-limits',
      name: 'Limits',
      parts: [part('part-body', 'Body')],
      clips: [clip],
    })
    // Group parent cycle (reported even though clip only targets a part).
    const cycGroups = createProject({
      ...doc,
      groups: [group('g-a', 'A', { parentGroupId: 'g-b' }), group('g-b', 'B', { parentGroupId: 'g-a' })],
    })
    const cyclic = planRuntimeSequenceBake({ document: cycGroups, sequence: { clipId: 'clip-linear' } })
    expect(cyclic.ok).toBe(false)
    expect(cyclic.issues.find((i) => i.code === 'group-parent-cycle')?.nodeId).toMatch(/^g-[ab]$/)

    // Hard key limit + error budget unmet names the failing node.
    const limited = planRuntimeSequenceBake({
      document: doc,
      sequence: { clipId: 'clip-linear' },
      errorBounds: { ...TIGHT_BOUNDS, maxKeysPerTrack: 2, maxSubdivisionDepth: 1 },
    })
    expect(limited.ok).toBe(false)
    expect(limited.issues.some((i) => (i.code === 'bake-error-budget-unmet' || i.code === 'key-budget-exceeded') && i.nodeId === 'part-body')).toBe(true)

    // Required omission fails before writes (D1 parity).
    const withAreaLight: ProjectDocument = {
      ...doc,
      lights: [{ id: 'area-1', kind: 'rectangular', enabled: true } as unknown as NonNullable<ProjectDocument['lights']>[number]],
    }
    const blocked = planRuntimeSequenceBake({
      document: withAreaLight,
      sequence: { clipId: 'clip-linear' },
      profile: PROPOSED_GODOT_CINEMATIC_PROFILE,
      requiredFeatures: ['area-lights'],
    })
    expect(blocked.ok).toBe(false)
    expect(feature(blocked, 'area-lights')?.status).toBe('error')
  })

  it('preserves skeletal/library GLB eligibility and rejects ineligible library clips by node', () => {
    const driveClip: AnimationClip = {
      id: 'clip-drive',
      name: 'Drive',
      endFrame: 24,
      loop: false,
      tracks: [{
        nodeId: 'g-root',
        keys: [
          { frame: 0, position: v(0, 0, 0), rotation: { ...IDENTITY } },
          { frame: 24, position: v(0.5, 0, 0), rotation: rotY(20) },
        ],
      }],
    }
    const looseClip: AnimationClip = {
      id: 'clip-loose',
      name: 'Loose',
      endFrame: 24,
      loop: false,
      tracks: [{
        nodeId: 'part-body',
        keys: [
          { frame: 0, position: v(0, 0, 0), rotation: { ...IDENTITY } },
          { frame: 24, position: v(0.2, 0, 0), rotation: { ...IDENTITY } },
        ],
      }],
    }
    const withRig = captureSharedRig(createProject({
      id: 'project-lib',
      name: 'Library fixture',
      groups: [group('g-root', 'Root')],
      parts: [part('part-body', 'Body', 'g-root')],
      clips: [driveClip, looseClip],
    }), 'g-root', 'rig_d2')
    expect(withRig.sharedRig).toBeDefined()
    const library = planRuntimeSequenceBake({
      document: withRig,
      sequence: { clipId: 'clip-drive' },
      libraryClipIds: ['clip-drive'],
      outputFrameRate: RATE_24,
      errorBounds: TIGHT_BOUNDS,
    })
    expect(library.ok, JSON.stringify(library.issues)).toBe(true)
    expect(feature(library, 'animation-library')?.status).toBe('exact')
    expect(library.assets.libraryEligibility.find((e) => e.clipId === 'clip-drive')?.eligible).toBe(true)
    expect(library.legacy.paths).toContain('animations/library.glb (rigid carrier or mesh-free skin-declared library)')

    const ineligible = planRuntimeSequenceBake({
      document: withRig,
      sequence: { clipId: 'clip-drive' },
      libraryClipIds: ['clip-loose'],
      errorBounds: TIGHT_BOUNDS,
    })
    expect(ineligible.ok).toBe(false)
    expect(ineligible.issues.some((i) => i.code === 'ineligible-library-clip' && i.clipId === 'clip-loose' && i.nodeId === 'part-body')).toBe(true)
  })

  it('accepts clips without a frame-0 marker via the implicit initial span, preserving exactly-once replay', () => {
    const clip: AnimationClip = {
      id: 'clip-no-start',
      name: 'No start marker',
      endFrame: 48,
      loop: false,
      tracks: [{
        nodeId: 'part-body',
        keys: [
          { frame: 0, position: v(0, 0, 0), rotation: { ...IDENTITY } },
          { frame: 48, position: v(1, 0, 0), rotation: { ...IDENTITY } },
        ],
      }],
      cameraCuts: [{ frame: 0, cameraId: 'cam-wide' }, { frame: 24, cameraId: 'cam-close' }],
      markers: [
        { id: 'm-12', name: 'beat 12', frame: 12 },
        { id: 'm-48', name: 'end', frame: 48 },
      ],
    }
    const document = createProject({
      id: 'project-no-start',
      name: 'No start marker',
      parts: [part('part-body', 'Body')],
      cameras: [camera('cam-wide', 'Wide'), camera('cam-close', 'Close')],
      clips: [clip],
    })
    for (const rate of [RATE_24, RATE_60]) {
      const plan = planRuntimeSequenceBake({
        document,
        sequence: { clipId: 'clip-no-start' },
        outputFrameRate: rate,
        errorBounds: TIGHT_BOUNDS,
      })
      expect(plan.ok, JSON.stringify(plan.issues)).toBe(true)
      expect(plan.events.map((e) => e.eventId)).toEqual(['clip-no-start:m-12', 'clip-no-start:m-48'])
      expect(plan.events[0]!.outputFrame).toBe(12 * rate.numerator / 24)
      expect(plan.events[0]!.spanEndOutputFrameExclusive).toBe(plan.sequence!.duration.outputFrame)
      const replay = replayRuntimeBakeEvents(plan, { repeat: 3 })
      expect(replay.ok).toBe(true)
      expect(replay.spanPartitionOk).toBe(true)
      expect(replay.cutOwnershipOk).toBe(true)
      expect(replay.countsByEventId['clip-no-start:m-12']).toBe(3)
      expect(replay.countsByEventId['clip-no-start:m-48']).toBe(1)
      expect(replay.dispatches.length).toBe(4)
      // With an explicit frame-0 marker the partition still holds.
      const withStart: ProjectDocument = {
        ...document,
        clips: [{ ...clip, markers: [{ id: 'm-0', name: 'start', frame: 0 }, ...(clip.markers ?? [])] }],
      }
      const withStartPlan = planRuntimeSequenceBake({
        document: withStart,
        sequence: { clipId: 'clip-no-start' },
        outputFrameRate: rate,
        errorBounds: TIGHT_BOUNDS,
      })
      expect(withStartPlan.ok, JSON.stringify(withStartPlan.issues)).toBe(true)
      expect(replayRuntimeBakeEvents(withStartPlan, { repeat: 3 }).ok).toBe(true)
    }
  })

  it('diagnoses parent shear appearing mid-clip with failing node and constraint id', () => {
    const clip: AnimationClip = {
      id: 'clip-mid-shear',
      name: 'Mid shear',
      endFrame: 48,
      loop: false,
      tracks: [{
        nodeId: 'shear-parent',
        keys: [
          { frame: 0, position: v(0, 0, 0), rotation: { ...IDENTITY } },
          { frame: 48, position: v(0, 0, 0), rotation: rotY(45) },
        ],
      }],
    }
    const document = createProject({
      id: 'project-mid-shear',
      name: 'Mid shear',
      groups: [
        group('shear-grandparent', 'GP', { transform: { ...createIdentityTransform(), scale: v(3, 1, 1) } }),
        group('shear-parent', 'P', { parentGroupId: 'shear-grandparent' }),
        group('subject', 'Subject', { parentGroupId: 'shear-parent' }),
      ],
      clips: [clip],
      pathConstraints: [
        constraint({
          id: 'aim-sheared',
          subjectId: 'subject',
          attitude: 'look-at',
          lookAt: { kind: 'world', point: v(10, 2, 0) },
        }),
      ],
    })
    const plan = planRuntimeSequenceBake({
      document,
      sequence: { clipId: 'clip-mid-shear' },
      errorBounds: TIGHT_BOUNDS,
    })
    expect(plan.ok).toBe(false)
    expect(plan.readyToWrite).toBe(false)
    expect(plan.issues).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'bake-evaluation-failed' }),
    ]))
    const shear = plan.issues.find((i) => i.code === 'parent-shear')!
    expect(shear).toBeDefined()
    expect(shear.nodeId).toBe('subject')
    expect(shear.constraintId).toBe('aim-sheared')
    expect(shear.message).toContain('sheared')
  })
})
