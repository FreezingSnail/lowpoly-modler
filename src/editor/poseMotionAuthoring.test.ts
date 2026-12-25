import { describe, expect, it } from 'vitest'
import { createGroup, createProject, type ProjectDocument } from './document'
import { captureSharedRig } from './sharedRig'
import { capturePose, savedPoses } from './poseLibrary'
import { EditorSession } from './session'
import {
  bakePoseMotionEdit, classifyRootDisplacement, frameAtSecond, planPlantedPointBake,
  planTransitionBake, planTwoBoneBake, presentationSampleTimes, reviewPlantedContacts,
  reviewPoseMotion, secondsAtFrame,
} from './poseMotionAuthoring'
import { compareClipEndpoints, planPoseTransition, smoothstep01 } from './poseTransition'

const ID = { x: 0, y: 0, z: 0, w: 1 }

/** Mechanical leg: rig (animated ancestor) > hip > knee > foot, unit links. */
function legDocument(): ProjectDocument {
  const doc = createProject({
    id: 'pose-motion', name: 'Pose motion fixture',
    groups: [
      createGroup({ id: 'rig', name: 'Rig', transform: { position: { x: 0, y: 0, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } } }),
      createGroup({ id: 'hip', name: 'Hip', parentGroupId: 'rig', transform: { position: { x: 0, y: 1, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } } }),
      createGroup({ id: 'knee', name: 'Knee', parentGroupId: 'hip', transform: { position: { x: 1, y: 0, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } } }),
      createGroup({ id: 'foot', name: 'Foot', parentGroupId: 'knee', transform: { position: { x: 1, y: 0, z: 0 }, rotation: ID, scale: { x: 2, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } } }),
      createGroup({ id: 'sibling', name: 'Sibling', parentGroupId: 'rig', transform: { position: { x: -1, y: 0, z: 0 }, rotation: ID, scale: { x: 3, y: 3, z: 3 }, pivot: { x: 0, y: 0, z: 0 } } }),
      createGroup({ id: 'gripper', name: 'Gripper', transform: { position: { x: 0, y: 0, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } } }),
    ],
  })
  doc.clips = [{
    id: 'step', name: 'Step', endFrame: 24, loop: true,
    markers: [{ id: 'plant', name: 'Plant', frame: 12 }],
    tracks: [
      // Rig translates slowly; the planted foot must compensate.
      { nodeId: 'rig', keys: [
        { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 } },
        { frame: 24, position: { x: 0.24, y: 0, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 } },
      ] },
      { nodeId: 'sibling', keys: [{ frame: 0, position: { x: -1, y: 0, z: 0 }, rotation: ID, scale: { x: 3, y: 3, z: 3 } }] },
    ],
  }]
  return doc
}

const plantedTarget = { x: 1, y: 0.2, z: 0 }
const poleAt = (frame: number) => ({ x: frame * 0.01, y: 2.5, z: 0 })

function bakeLeg(document: ProjectDocument, overwrite = false) {
  const plan = planTwoBoneBake(document, {
    clipId: 'step', rootId: 'hip', jointId: 'knee', tipId: 'foot',
    startFrame: 0, endFrame: 24, target: plantedTarget, pole: poleAt,
  })
  const session = new EditorSession(document)
  const edit = bakePoseMotionEdit(plan, { baseRevision: session.revision, currentRevision: session.revision, overwrite })
  return { plan, session, edit }
}

describe('A1 unified pose motion authoring', () => {
  it('plants a foot in world space across the interval (<=1mm drift) while the rig moves', () => {
    const document = legDocument()
    const { plan, session, edit } = bakeLeg(document)
    expect(plan.diagnostics.every((d) => d.reachable)).toBe(true)
    expect(Math.max(...plan.diagnostics.map((d) => d.error))).toBeLessThan(1e-6)
    expect(plan.motionArcs[0]?.arcLength).toBeLessThan(1e-6)
    session.apply(edit)
    const reviews = reviewPlantedContacts(session.document, 'step', [
      { nodeId: 'foot', startFrame: 0, endFrame: 24, worldPoint: plantedTarget },
    ], 60)
    expect(reviews[0]?.maxDrift).toBeLessThanOrEqual(0.001)
    expect(reviews[0]?.withinTolerance).toBe(true)
    // Unrelated scale/track preserved by the bake.
    const foot = session.document.groups.find((g) => g.id === 'foot')!
    expect(foot.scale).toEqual({ x: 2, y: 1, z: 1 })
    expect(session.document.clips[0]?.tracks.find((t) => t.nodeId === 'foot')).toBeUndefined()
    expect(session.document.clips[0]?.tracks.find((t) => t.nodeId === 'sibling')?.keys[0]?.scale).toEqual({ x: 3, y: 3, z: 3 })
    // Root/joint key scales preserved from authored rest scale.
    const hipKey = session.document.clips[0]?.tracks.find((t) => t.nodeId === 'hip')?.keys[0]
    expect(hipKey?.scale).toEqual({ x: 1, y: 1, z: 1 })
  })

  it('single undo restores prior keys; overwrite requires explicit choice', () => {
    const document = legDocument()
    // Pre-existing hip key inside the interval.
    document.clips[0]!.tracks.push({ nodeId: 'hip', keys: [{ frame: 6, position: { x: 0, y: 1, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 } }] })
    const before = structuredClone(document.clips)
    const { plan, session, edit } = bakeLeg(document)
    expect(plan.replacedKeyCount).toBeGreaterThan(0)
    expect(() => session.apply(edit)).toThrow(/overwrite/)
    expect(session.revision).toBe(0)
    session.apply(bakePoseMotionEdit(plan, { baseRevision: 0, currentRevision: 0, overwrite: true }))
    expect(session.document.clips[0]?.tracks.find((t) => t.nodeId === 'hip')?.keys.map((k) => k.frame)).toContain(6)
    session.undo()
    expect(session.document.clips).toEqual(before)
  })

  it('near-straight chain reaches exactly; unreachable target clamps without stretching', () => {
    const document = legDocument()
    const straight = planTwoBoneBake(document, {
      clipId: 'step', rootId: 'hip', jointId: 'knee', tipId: 'foot',
      startFrame: 0, endFrame: 4, target: (f) => ({ x: 2 + f * 0.01, y: 1, z: 0 }), pole: { x: 0, y: 3, z: 0 },
    })
    // Frame 0 target (2,1) is exactly full reach from hip (0,1).
    expect(straight.diagnostics[0]?.status).toBe('reachable')
    expect(straight.diagnostics[0]?.error).toBeLessThan(1e-6)
    const far = planTwoBoneBake(document, {
      clipId: 'step', rootId: 'hip', jointId: 'knee', tipId: 'foot',
      startFrame: 0, endFrame: 4, target: { x: 10, y: 1, z: 0 }, pole: { x: 0, y: 3, z: 0 },
    })
    expect(far.diagnostics.every((d) => d.status === 'unreachable' && d.error > 0)).toBe(true)
    expect(Math.hypot(far.diagnostics[0]!.achieved.x - 0, far.diagnostics[0]!.achieved.y - 1)).toBeCloseTo(2, 6)
  })

  it('changed hierarchy is rejected with a named chain', () => {
    const document = legDocument()
    document.groups = document.groups.map((g) => (g.id === 'knee' ? { ...g, parentGroupId: 'rig' } : g))
    expect(() => planTwoBoneBake(document, {
      clipId: 'step', rootId: 'hip', jointId: 'knee', tipId: 'foot', startFrame: 0, endFrame: 4, target: plantedTarget, pole: poleAt,
    })).toThrow(/changed hierarchy/)
  })

  it('planted gripper point bake holds the exact world point', () => {
    const document = legDocument()
    const plan = planPlantedPointBake(document, {
      clipId: 'step', nodeId: 'gripper', startFrame: 0, endFrame: 24,
      worldPoint: { x: 2.5, y: 0, z: 0 }, localPoint: { x: 0.5, y: 0, z: 0 },
    })
    expect(plan.pointConstraint.achievedPoint).toEqual({ x: 2.5, y: 0, z: 0 })
    const session = new EditorSession(document)
    session.apply(bakePoseMotionEdit(plan, { baseRevision: 0, currentRevision: 0 }))
    const review = reviewPlantedContacts(session.document, 'step', [
      { nodeId: 'gripper', localPoint: { x: 0.5, y: 0, z: 0 }, startFrame: 0, endFrame: 24, worldPoint: { x: 2.5, y: 0, z: 0 } },
    ], 120)
    expect(review[0]?.maxDrift).toBeLessThanOrEqual(0.001)
    // Moving-parent node is refused for the point planner.
    expect(() => planPlantedPointBake(document, {
      clipId: 'step', nodeId: 'foot', startFrame: 0, endFrame: 4, worldPoint: plantedTarget,
    })).toThrow(/root-level/)
  })

  it('96-frame interval: duration/contact times unchanged at 24/30/60/120 Hz, frame 12 = 0.5s', () => {
    expect(secondsAtFrame(12)).toBe(0.5)
    expect(frameAtSecond(0.5)).toBe(12)
    for (const [hz, intervals] of [[24, 96], [30, 120], [60, 240], [120, 480]] as const) {
      const s = presentationSampleTimes(0, 96, hz)
      expect(s.durationSeconds).toBe(4)
      expect(s.intervalCount).toBe(intervals)
      expect(s.timesSeconds).toHaveLength(intervals + 1)
      expect(s.timesSeconds[s.timesSeconds.length - 1]).toBe(4)
      expect(s.startSecond).toBe(0)
    }
    const document = legDocument()
    document.clips[0] = { ...document.clips[0]!, endFrame: 96 }
    const review = reviewPoseMotion(document, 'step', { contactNodeIds: ['foot'] })
    expect(review.durationSeconds).toBe(4)
    expect(review.intervalsByHz).toEqual({ 24: 96, 30: 120, 60: 240, 120: 480 })
    expect(review.loopIntervalCount).toBe(96) // no double hold at closure
    expect(review.markerTimesSeconds).toEqual([{ id: 'plant', name: 'Plant', frame: 12, second: 0.5 }])
  })

  it('1.12 uses the clip authored fps for durations, diagnostics and contact times', () => {
    // Legacy default when no fps is passed.
    expect(secondsAtFrame(12)).toBe(0.5)
    expect(frameAtSecond(0.5)).toBe(12)
    // Authored 60 fps: frame 12 is 0.2 s; 96 frames are 1.6 s.
    expect(secondsAtFrame(12, 60)).toBeCloseTo(0.2, 12)
    expect(frameAtSecond(0.2, 60)).toBeCloseTo(12, 12)
    const sampling = presentationSampleTimes(0, 96, 60, 60)
    expect(sampling.durationSeconds).toBeCloseTo(1.6, 12)
    expect(sampling.intervalCount).toBe(96)
    expect(sampling.timesSeconds[sampling.timesSeconds.length - 1]).toBeCloseTo(1.6, 12)

    for (const fps of [30, 48, 60] as const) {
      const document = legDocument()
      document.clips[0] = { ...document.clips[0]!, fps, endFrame: fps * 4 }
      const diagnostics = planTwoBoneBake(document, {
        clipId: 'step', rootId: 'hip', jointId: 'knee', tipId: 'foot',
        startFrame: 0, endFrame: 24, target: plantedTarget, pole: poleAt,
      }).diagnostics
      expect(diagnostics[0]?.second).toBe(0)
      expect(diagnostics[12]?.second).toBeCloseTo(12 / fps, 12)
      expect(diagnostics[24]?.second).toBeCloseTo(24 / fps, 12)

      const review = reviewPoseMotion(document, 'step', { contactNodeIds: ['foot'] })
      expect(review.durationSeconds).toBeCloseTo(4, 12)
      expect(review.intervalsByHz).toEqual({ 24: 96, 30: 120, 60: 240, 120: 480 })
      expect(review.loopIntervalCount).toBe(4 * fps)
      expect(review.markerTimesSeconds).toEqual([
        { id: 'plant', name: 'Plant', frame: 12, second: 12 / fps },
      ])
      const planted = reviewPlantedContacts(document, 'step', [
        { nodeId: 'foot', startFrame: 0, endFrame: 24, worldPoint: plantedTarget },
      ], 60)
      expect(planted[0]?.startSecond).toBe(0)
      expect(planted[0]?.endSecond).toBeCloseTo(24 / fps, 12)
    }
  })

  it('loop closure, whole turns (q/-q), and root displacement classified separately', () => {
    const document = legDocument()
    // Whole turn on rig: end rotation is -identity (360°), same orientation.
    document.clips[0]!.tracks = document.clips[0]!.tracks.map((t) => t.nodeId === 'rig'
      ? { nodeId: 'rig', keys: [
          { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 } },
          { frame: 24, position: { x: 0.24, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: -1 }, scale: { x: 1, y: 1, z: 1 } },
        ] }
      : t)
    const review = reviewPoseMotion(document, 'step', { contactNodeIds: ['foot'], rootNodeId: 'rig' })
    expect(review.rootDisplacement).toBe('translating')
    expect(review.endpoints.root?.distance).toBeCloseTo(0.24, 9)
    const rigJoint = review.endpoints.joints.find((j) => j.nodeId === 'rig')!
    expect(rigJoint.rotationAngleDegrees).toBeLessThan(1e-6) // whole turn, q/-q equal
    expect(rigJoint.positionDistance).toBeCloseTo(0.24, 9)
    // Rig is a translating mismatch by position only, never by rotation.
    expect(review.loopClosure.mismatches.find((m) => m.nodeId === 'rig')).toMatchObject({ position: true, rotation: false })
    // In-place loop: endpoints equal, classification in-place.
    const inplace = legDocument()
    inplace.clips[0]!.tracks = []
    const closed = reviewPoseMotion(inplace, 'step', { rootNodeId: 'rig' })
    expect(closed.endpoints.equal).toBe(true)
    expect(closed.rootDisplacement).toBe('in-place')
    expect(classifyRootDisplacement(compareClipEndpoints(inplace, 'step', 'step', { rootNodeId: 'missing-never' }))).toBe('unclassified')
  })

  it('endpoint comparison across clips separates local joints from world contact drift', () => {
    const document = legDocument()
    document.clips.push({
      id: 'next', name: 'Next', endFrame: 24, loop: false,
      tracks: [{ nodeId: 'rig', keys: [{ frame: 0, position: { x: 0.24, y: 0, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 } }] }],
    })
    const cmp = compareClipEndpoints(document, 'step', 'next', { contactNodeIds: ['foot'] })
    expect(cmp.sameClip).toBe(false)
    expect(cmp.equal).toBe(true)
    expect(cmp.maxContactDistance).toBeLessThan(1e-9)
    expect(cmp.root?.distance).toBeLessThan(1e-9)
  })
})

describe('poseTransition easing + endpoint bake (A1)', () => {
  function rigDocument(): ProjectDocument {
    const root = createGroup({ id: 'root', name: 'Root' })
    const arm = createGroup({ id: 'arm', name: 'Arm', parentGroupId: 'root' })
    const base = createProject({ id: 'pose-transition', name: 'Pose transition', groups: [root, arm] })
    base.clips = [{ id: 'clip-1', name: 'Clip', endFrame: 24, loop: false, tracks: [] }]
    const rigged = captureSharedRig(base, 'root', 'character')
    const poses = new Map([
      ['arm', { position: { x: 0, y: 0, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 } }],
    ])
    const a = capturePose(rigged, 'A', poses, 'pose-a')
    const b = capturePose(a, 'B', new Map([
      ['arm', { position: { x: 2, y: 0, z: 0 }, rotation: { x: 0, y: 1, z: 0, w: 0 }, scale: { x: 1, y: 1, z: 1 } }],
    ]), 'pose-b')
    return b
  }

  it('smoothstep is exact at endpoints and linear remains the default', () => {
    expect(smoothstep01(0)).toBe(0)
    expect(smoothstep01(1)).toBe(1)
    expect(smoothstep01(0.25)).toBeCloseTo(0.15625, 12)
    const document = rigDocument()
    const linear = planPoseTransition(document, { fromPoseId: 'pose-a', toPoseId: 'pose-b', clipId: 'clip-1', start: 0, end: 24 })
    const eased = planPoseTransition(document, { fromPoseId: 'pose-a', toPoseId: 'pose-b', clipId: 'clip-1', start: 0, end: 24, easing: 'eased' })
    const at6 = (doc: ProjectDocument) => doc.clips[0]?.tracks.find((t) => t.nodeId === 'arm')?.keys.find((k) => k.frame === 6)
    expect(at6(linear)?.position.x).toBeCloseTo(0.5, 12)
    expect(at6(eased)?.position.x).toBeCloseTo(2 * smoothstep01(0.25), 12)
    for (const doc of [linear, eased]) {
      const track = doc.clips[0]?.tracks.find((t) => t.nodeId === 'arm')!
      expect(track.keys[0]).toMatchObject({ frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: ID })
      expect(track.keys[track.keys.length - 1]).toMatchObject({ frame: 24, position: { x: 2, y: 0, z: 0 }, rotation: { x: 0, y: 1, z: 0, w: 0 } })
    }
    // Overwrite guard preserved under easing.
    expect(() => planPoseTransition(linear, { fromPoseId: 'pose-a', toPoseId: 'pose-b', clipId: 'clip-1', start: 0, end: 24, easing: 'eased' })).toThrow(/overlaps/)
    expect(planPoseTransition(linear, { fromPoseId: 'pose-a', toPoseId: 'pose-b', clipId: 'clip-1', start: 0, end: 24, easing: 'eased', overwrite: true })).toBeDefined()
  })

  it('transition planner bakes saved poses as ordinary keys with overwrite guard', () => {
    const document = rigDocument()
    expect(savedPoses(document)).toHaveLength(2)
    const plan = planTransitionBake(document, { fromPoseId: 'pose-a', toPoseId: 'pose-b', clipId: 'clip-1', start: 0, end: 24, easing: 'eased' })
    expect(plan.easing).toBe('eased')
    expect(plan.keys).toHaveLength(25)
    const session = new EditorSession(document)
    session.apply(bakePoseMotionEdit(plan, { baseRevision: 0, currentRevision: 0 }))
    expect(session.document.clips[0]?.tracks.find((t) => t.nodeId === 'arm')?.keys).toHaveLength(25)
    // Re-planning over the baked keys without explicit overwrite rejects.
    expect(() => planTransitionBake(session.document, { fromPoseId: 'pose-a', toPoseId: 'pose-b', clipId: 'clip-1', start: 0, end: 24 })).toThrow(/overlaps|overwrite/)
    session.undo()
    expect(session.document.clips[0]?.tracks).toEqual([])
  })
})

describe('A1 planted contact at presentation rates (96f) + mechanical reach demo', () => {
  function leg96Document(): ProjectDocument {
    const doc = legDocument()
    doc.clips[0] = {
      ...doc.clips[0]!, endFrame: 96,
      tracks: [
        { nodeId: 'rig', keys: [
          { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 } },
          { frame: 96, position: { x: 0.96, y: 0, z: 0 }, rotation: ID, scale: { x: 1, y: 1, z: 1 } },
        ] },
      ],
    }
    doc.groups = doc.groups.map((g) => (g.id === 'foot' ? { ...g, scale: { x: 1, y: 1, z: 1 } } : g))
    return doc
  }

  function bake96(document: ProjectDocument) {
    const plan = planTwoBoneBake(document, {
      clipId: 'step', rootId: 'hip', jointId: 'knee', tipId: 'foot',
      startFrame: 0, endFrame: 96, target: plantedTarget, pole: poleAt,
    })
    const session = new EditorSession(document)
    session.apply(bakePoseMotionEdit(plan, { baseRevision: 0, currentRevision: 0 }))
    return { plan, session }
  }

  it('truly planted over 96 frames at 24/30/60/120 Hz: 4.000s, same contact times, drift <=1mm, only density changes', () => {
    const { plan, session } = bake96(leg96Document())
    expect(plan.diagnostics).toHaveLength(97)
    expect(plan.diagnostics.every((d) => d.reachable)).toBe(true)
    const expectedSamples = { 24: 97, 30: 121, 60: 241, 120: 481 } as const
    for (const hz of [24, 30, 60, 120] as const) {
      const [review] = reviewPlantedContacts(session.document, 'step', [
        { nodeId: 'foot', startFrame: 0, endFrame: 96, worldPoint: plantedTarget },
      ], hz)
      const r = review!
      expect(r.startSecond).toBe(0)
      expect(r.endSecond).toBe(4)
      expect(r.endSecond - r.startSecond).toBe(4)
      expect(r.samples).toHaveLength(expectedSamples[hz])
      expect(r.samples[0]!.second).toBe(0)
      expect(r.samples[r.samples.length - 1]!.second).toBe(4)
      // Planted: every sampled world point is the fixed contact point.
      expect(r.maxDrift).toBeLessThanOrEqual(0.001)
      expect(r.withinTolerance).toBe(true)
      for (const s of r.samples) {
        expect(Math.hypot(s.world.x - plantedTarget.x, s.world.y - plantedTarget.y, s.world.z - plantedTarget.z)).toBeLessThanOrEqual(0.001)
      }
      // Contact times identical at every rate: frame 48 (2s) is a sample at all rates.
      expect(r.samples.some((s) => s.second === 2)).toBe(true)
    }
    // Sampling invariance is density-only: reviews agree on times/drift, differ in count.
    const at24 = reviewPlantedContacts(session.document, 'step', [{ nodeId: 'foot', startFrame: 0, endFrame: 96, worldPoint: plantedTarget }], 24)[0]!
    const at120 = reviewPlantedContacts(session.document, 'step', [{ nodeId: 'foot', startFrame: 0, endFrame: 96, worldPoint: plantedTarget }], 120)[0]!
    expect(at120.samples.length).toBeGreaterThan(at24.samples.length)
    expect([at24.startSecond, at24.endSecond, at120.startSecond, at120.endSecond]).toEqual([0, 4, 0, 4])
    expect(at24.maxDrift).toBeLessThanOrEqual(0.001)
    expect(at120.maxDrift).toBeLessThanOrEqual(0.001)
  })

  it('mechanical reach + planted step demo: root translates while foot stays planted', () => {
    const { session } = bake96(leg96Document())
    const review = reviewPoseMotion(session.document, 'step', {
      rootNodeId: 'rig', contactNodeIds: ['foot'],
      planted: [{ nodeId: 'foot', startFrame: 0, endFrame: 96, worldPoint: plantedTarget }], hz: 60,
    })
    // Root/rig displacement is real and classified separately...
    expect(review.rootDisplacement).toBe('translating')
    expect(review.endpoints.root?.distance).toBeCloseTo(0.96, 9)
    // ...while the planted foot contact does not move at all.
    expect(review.planted[0]?.maxDrift).toBeLessThanOrEqual(0.001)
    expect(review.planted[0]?.startSecond).toBe(0)
    expect(review.planted[0]?.endSecond).toBe(4)
    expect(review.durationSeconds).toBe(4)
    expect(review.intervalsByHz).toEqual({ 24: 96, 30: 120, 60: 240, 120: 480 })
    expect(review.markerTimesSeconds).toEqual([{ id: 'plant', name: 'Plant', frame: 12, second: 0.5 }])
    // The hip/knee solved motion is the mechanism: tip arc ~0 despite rig travel.
    // (Fractional-frame key interpolation wiggles at sub-mm scale, so arc sums
    // slightly above the per-sample 1mm drift bound; both are orders below travel.)
    expect(review.motionArcs.find((a) => a.nodeId === 'foot')?.arcLength).toBeLessThan(0.01)
    const hipKeys = session.document.clips[0]?.tracks.find((t) => t.nodeId === 'hip')?.keys ?? []
    expect(hipKeys).toHaveLength(97)
    expect(hipKeys[0]?.frame).toBe(0)
    expect(hipKeys[hipKeys.length - 1]?.frame).toBe(96)
  })
})
