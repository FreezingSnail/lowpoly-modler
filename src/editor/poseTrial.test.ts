import { describe, expect, it } from 'vitest'
import { createGroup, createProject, type ProjectDocument } from './document'
import { captureSharedRig } from './sharedRig'
import { capturePose, savedPoses, mirrorPose, type SavedPose } from './poseLibrary'
import {
  compatibleSavedPoses,
  counterpartBinding,
  deriveCounterpartPairs,
  planPoseTrial,
  poseTrialKeyEdit,
  sharedRigSetupHelp,
} from './poseTrial'
import { EditorSession } from './session'
import { resolveClipTracks } from './animationPose'

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }
function fixture(): ProjectDocument {
  const root = createGroup({ id: 'root', name: 'Root' })
  const left = createGroup({ id: 'left', name: 'Left Arm', parentGroupId: 'root' })
  const right = createGroup({ id: 'right', name: 'Right Arm', parentGroupId: 'root' })
  const tool = createGroup({ id: 'tool', name: 'Tool', parentGroupId: 'root' })
  const base = createProject({ id: 'pose-trial', name: 'Pose Trial', groups: [root, left, right, tool] })
  base.clips = [{ id: 'clip-1', name: 'Clip', endFrame: 24, loop: false, tracks: [] }]
  return captureSharedRig(base, 'root', 'character')
}
function handPose(document: ProjectDocument): SavedPose {
  const captured = capturePose(document, 'Wave', new Map([
    ['left', { position: { x: 2, y: 3, z: 4 }, rotation: { x: 0.1, y: 0.2, z: 0.3, w: 0.9 }, scale: { x: 1, y: 1, z: 1 } }],
    ['right', { position: { x: -2, y: 3, z: 4 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } }],
    ['tool', { position: { x: 5, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } }],
  ]), 'wave')
  return savedPoses(captured)[0]!
}

describe('poseTrial (X14)', () => {
  it('derives matched counterpart pairs from left/right binding names', () => {
    expect(counterpartBinding('left_arm')).toBe('right_arm')
    expect(counterpartBinding('hand_left')).toBe('hand_right')
    expect(counterpartBinding('tool')).toBeNull()
    expect(deriveCounterpartPairs(['left_arm', 'right_arm', 'tool', 'left_hand'])).toEqual([['left_arm', 'right_arm']])
  })

  it('demo: preview mirrored side, discard (zero commits), then apply subset in one undoable commit', () => {
    const document = fixture()
    const pose = handPose(document)
    const session = new EditorSession(document)
    const before = session.revision
    // Preview mirrored side: plan only, stage-equivalent, no commit.
    const mirrored = planPoseTrial(document, pose, { mirror: true })
    expect(mirrored.rejectedReason).toBeNull()
    expect(mirrored.updates.get('right')?.position).toEqual({ x: -2, y: 3, z: 4 })
    expect(mirrored.updates.get('left')).toBeDefined()
    // Discard: nothing applied.
    expect(session.revision).toBe(before)
    // Apply subset (left arm only) as ONE session.apply.
    const subset = planPoseTrial(document, pose, { subsetBindings: ['left_arm'] })
    expect([...subset.updates.keys()]).toEqual(['left'])
    const changed = session.apply(poseTrialKeyEdit('clip-1', 6, subset))
    expect(changed).toBe(true)
    expect(session.revision).toBe(before + 1)
    const tracks = resolveClipTracks(session.document, session.document.clips[0]!)
    expect(tracks.find((t) => t.nodeId === 'left')?.keys.map((k) => k.frame)).toContain(6)
    expect(tracks.find((t) => t.nodeId === 'right')).toBeUndefined()
    // One undo restores.
    session.undo()
    expect(resolveClipTracks(session.document, session.document.clips[0]!)).toEqual([])
    expect(session.document).toEqual(document)
  })

  it('mirrored handedness matches existing mirrorPose helper and never mutates the stored original', () => {
    const document = fixture()
    const pose = handPose(document)
    const snapshot = structuredClone(pose)
    const plan = planPoseTrial(document, pose, { mirror: true, subsetBindings: ['left_arm', 'right_arm'] })
    const expected = mirrorPose(pose, { left_arm: 'right_arm', right_arm: 'left_arm' })
    for (const entry of expected.poses) {
      const groupId = entry.binding === 'left_arm' ? 'left' : 'right'
      expect(plan.updates.get(groupId)?.rotation).toEqual(entry.rotation)
      expect(plan.updates.get(groupId)?.position).toEqual(entry.position)
    }
    expect(pose).toEqual(snapshot)
    expect(plan.effectivePose).not.toBe(pose)
  })

  it('missing counterpart in subset mirror: skip + signal, no crash, others still apply-ready', () => {
    const document = fixture()
    const pose = handPose(document)
    const plan = planPoseTrial(document, pose, { mirror: true, subsetBindings: ['left_arm'] })
    expect(plan.rejectedReason).toBeNull()
    expect(plan.updates.size).toBe(0)
    expect(plan.skipped).toContainEqual(expect.objectContaining({ binding: 'left_arm' }))
    expect(plan.skipped[0]!.reason).toMatch(/counterpart/i)
    // Unpaired binding mirrors to nothing with a signal too.
    const toolPlan = planPoseTrial(document, pose, { mirror: true, subsetBindings: ['tool', 'left_arm', 'right_arm'] })
    expect(toolPlan.updates.has('tool')).toBe(false)
    expect(toolPlan.skipped).toContainEqual(expect.objectContaining({ binding: 'tool' }))
    expect(pose).toEqual(handPose(document))
  })

  it('stale namespace: rejected with reason, compatible filter excludes it', () => {
    const document = fixture()
    const pose = handPose(document)
    const stale: SavedPose = { ...pose, rigNamespace: 'other-rig' }
    const plan = planPoseTrial(document, stale)
    expect(plan.rejectedReason).toMatch(/incompatible|namespace/i)
    expect(plan.updates.size).toBe(0)
    const { compatible, excluded } = compatibleSavedPoses({ ...document, assetExtras: document.assetExtras }, [pose, stale] as unknown as SavedPose[])
    expect(compatible.map((p) => p.id)).toEqual([pose.id])
    expect(excluded).toHaveLength(1)
  })

  it('locked targets: caller-resolved blocked ids are skipped per binding (planner does no ancestor walk)', () => {
    const document = fixture()
    const pose = handPose(document)
    const plan = planPoseTrial(document, pose, { lockedNodeIds: new Set(['left']) })
    expect(plan.updates.has('left')).toBe(false)
    expect(plan.updates.has('right')).toBe(true)
    expect(plan.skipped).toContainEqual(expect.objectContaining({ binding: 'left_arm' }))
    // Contract: the host ancestor-resolves branch locks before calling, so a
    // lone ancestor id alone does not block descendants here; the expanded
    // resolved set does.
    const unresolved = planPoseTrial(document, pose, { lockedNodeIds: new Set(['root']) })
    expect(unresolved.updates.size).toBeGreaterThan(0)
    const resolved = planPoseTrial(document, pose, { lockedNodeIds: new Set(['root', 'left', 'right', 'tool']) })
    expect(resolved.updates.size).toBe(0)
  })

  it('explicit mirror pairs: custom names arm_l/arm_r mirror both sides', () => {
    const root = createGroup({ id: 'root', name: 'Root' })
    const l = createGroup({ id: 'l', name: 'Arm L', parentGroupId: 'root' })
    const r = createGroup({ id: 'r', name: 'Arm R', parentGroupId: 'root' })
    const doc = captureSharedRig(createProject({ id: 'custom', name: 'Custom', groups: [root, l, r] }), 'root', 'character')
    const pose = savedPoses(capturePose(doc, 'Custom', new Map([
      ['l', { position: { x: 2, y: 0, z: 0 }, rotation: { x: 0.1, y: 0.2, z: 0.3, w: 0.9 }, scale: { x: 1, y: 1, z: 1 } }],
      ['r', { position: { x: -3, y: 0, z: 0 }, rotation: IDENTITY, scale: { x: 1, y: 1, z: 1 } }],
    ]), 'custom'))[0]!
    expect(pose.poses.map((e) => e.binding)).toEqual(['arm_l', 'arm_r'])
    const plan = planPoseTrial(doc, pose, { mirror: true, counterpartPairs: [['arm_l', 'arm_r']] })
    expect([...plan.updates.keys()].sort()).toEqual(['l', 'r'])
    expect(plan.updates.get('r')?.position).toEqual({ x: -2, y: 0, z: 0 })
    expect(plan.updates.get('l')?.position).toEqual({ x: 3, y: 0, z: 0 })
    expect(plan.skipped).toEqual([])
  })

  it('explicit mirror pairs: cross pair left_arm:right_leg mirrors using the explicit mapping', () => {
    const root = createGroup({ id: 'root', name: 'Root' })
    const la = createGroup({ id: 'la', name: 'Left Arm', parentGroupId: 'root' })
    const rl = createGroup({ id: 'rl', name: 'Right Leg', parentGroupId: 'root' })
    const doc = captureSharedRig(createProject({ id: 'cross', name: 'Cross', groups: [root, la, rl] }), 'root', 'character')
    const pose = savedPoses(capturePose(doc, 'Cross', new Map([
      ['la', { position: { x: 4, y: 1, z: 0 }, rotation: IDENTITY, scale: { x: 1, y: 1, z: 1 } }],
      ['rl', { position: { x: -4, y: 2, z: 0 }, rotation: IDENTITY, scale: { x: 1, y: 1, z: 1 } }],
    ]), 'cross'))[0]!
    const plan = planPoseTrial(doc, pose, { mirror: true, counterpartPairs: [['left_arm', 'right_leg']] })
    expect(plan.updates.get('rl')?.position).toEqual({ x: -4, y: 1, z: 0 })
    expect(plan.updates.get('la')?.position).toEqual({ x: 4, y: 2, z: 0 })
  })

  it('asymmetric explicit mapping surfaces an accurate reason, not a false "no pair"', () => {
    const document = fixture()
    const pose = handPose(document)
    const plan = planPoseTrial(document, pose, {
      mirror: true,
      subsetBindings: ['left_arm', 'right_arm', 'tool'],
      counterpartPairs: [['left_arm', 'right_arm'], ['right_arm', 'tool']],
    })
    const leftSkip = plan.skipped.find((s) => s.binding === 'left_arm')!
    expect(leftSkip.reason).toMatch(/not symmetric/)
    expect(leftSkip.reason).not.toMatch(/No matched counterpart/)
  })

  it('explicit pairs REPLACE derived seeding: only the explicit pair mirrors, derived legs untouched and unskipped', () => {
    const root = createGroup({ id: 'root', name: 'Root' })
    const al = createGroup({ id: 'al', name: 'Arm L', parentGroupId: 'root' })
    const ar = createGroup({ id: 'ar', name: 'Arm R', parentGroupId: 'root' })
    const ll = createGroup({ id: 'll', name: 'Left Leg', parentGroupId: 'root' })
    const lr = createGroup({ id: 'lr', name: 'Right Leg', parentGroupId: 'root' })
    const doc = captureSharedRig(createProject({ id: 'replace', name: 'Replace', groups: [root, al, ar, ll, lr] }), 'root', 'character')
    const entry = (x: number) => ({ position: { x, y: 0, z: 0 }, rotation: IDENTITY, scale: { x: 1, y: 1, z: 1 } })
    const pose = savedPoses(capturePose(doc, 'All', new Map([
      ['al', entry(2)], ['ar', entry(-2)], ['ll', entry(3)], ['lr', entry(-3)],
    ]), 'all'))[0]!
    const plan = planPoseTrial(doc, pose, { mirror: true, counterpartPairs: [['arm_l', 'arm_r']] })
    // Only the explicit arm pair is mirrored; derived leg pair is OUT of scope.
    expect([...plan.updates.keys()].sort()).toEqual(['al', 'ar'])
    expect(plan.updates.get('al')?.position).toEqual({ x: 2, y: 0, z: 0 })
    expect(plan.counterpartPairs).toEqual([['arm_l', 'arm_r']])
    expect(plan.skipped.filter((s) => s.binding === 'left_leg' || s.binding === 'right_leg')).toEqual([])
    // Empty explicit → derived pairs (incl. legs) are the effective set.
    const derived = planPoseTrial(doc, pose, { mirror: true, counterpartPairs: [] })
    expect(derived.updates.has('ll')).toBe(true)
    expect(derived.updates.has('lr')).toBe(true)
    expect(derived.counterpartPairs).toContainEqual(['left_leg', 'right_leg'])
  })

  it('empty explicit pairs fall back to derived left/right pairs', () => {
    const document = fixture()
    const pose = handPose(document)
    const plan = planPoseTrial(document, pose, { mirror: true, counterpartPairs: [] })
    expect(plan.updates.has('left')).toBe(true)
    expect(plan.updates.has('right')).toBe(true)
  })

  it('widening subset after preview: re-planning from the SOURCE pose keys exactly the widened set', () => {
    const document = fixture()
    const source = handPose(document)
    const session = new EditorSession(document)
    // Preview [left_arm] only (staged; nothing committed).
    const preview = planPoseTrial(document, source, { subsetBindings: ['left_arm'] })
    expect([...preview.updates.keys()]).toEqual(['left'])
    expect(session.revision).toBe(0)
    // Host stores source+intent at preview and re-plans at Apply with the
    // widened subset — not the subset-truncated preview pose.
    const widened = planPoseTrial(document, source, { subsetBindings: ['left_arm', 'right_arm'] })
    session.apply(poseTrialKeyEdit('clip-1', 6, widened))
    const tracks = resolveClipTracks(session.document, session.document.clips[0]!)
    expect(tracks.map((tr) => tr.nodeId).sort()).toEqual(['left', 'right'])
    // Mirror preview widening likewise: single-side mirror is a no-op plan,
    // widened both-side mirror applies both.
    const mirrorPreview = planPoseTrial(document, source, { mirror: true, subsetBindings: ['left_arm'] })
    expect(mirrorPreview.updates.size).toBe(0)
    const mirrorWidened = planPoseTrial(document, source, { mirror: true, subsetBindings: ['left_arm', 'right_arm'] })
    expect([...mirrorWidened.updates.keys()].sort()).toEqual(['left', 'right'])
  })

  it('incomplete mappings: unmapped bindings are skipped, mapped ones still planned', () => {
    const document = fixture()
    const pose: SavedPose = {
      ...handPose(document),
      poses: [
        ...handPose(document).poses,
        { binding: 'ghost_joint', position: { x: 9, y: 9, z: 9 }, rotation: IDENTITY, scale: { x: 1, y: 1, z: 1 } },
      ],
    }
    const plan = planPoseTrial(document, pose)
    expect(plan.rejectedReason).toBeNull()
    expect(plan.updates.has('left')).toBe(true)
    expect(plan.skipped).toContainEqual(expect.objectContaining({ binding: 'ghost_joint' }))
  })

  it('project scoping: poses live in document assetExtras only and do not leak to a fresh project', () => {
    const document = fixture()
    const withPose = capturePose(fixture(), 'Wave', new Map([
      ['left', { position: { x: 1, y: 0, z: 0 }, rotation: IDENTITY, scale: { x: 1, y: 1, z: 1 } }],
    ]), 'wave')
    expect(savedPoses(withPose)).toHaveLength(1)
    expect(savedPoses(document)).toEqual([])
    expect(savedPoses(fixture())).toEqual([])
  })

  it('shared rig help explains setup when no rig is declared', () => {
    const bare = createProject({ id: 'bare', name: 'Bare', groups: [createGroup({ id: 'g', name: 'G' })] })
    expect(sharedRigSetupHelp(bare)).toMatch(/Shared Rig/i)
    expect(sharedRigSetupHelp(bare)).toMatch(/Rig/i)
    expect(sharedRigSetupHelp(fixture())).toBeNull()
  })
})
