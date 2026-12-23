import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import type { ProjectDocument, Vec3 } from '../editor/document'
import { EditorSession } from '../editor/session'
import { bakeTargetKeysEdit } from '../editor/animationTargetEdits'
import { AnimationWorkspaceController } from '../ui/animationWorkspace'
import { buildRigDisplay } from './rigDisplayModel'
import { createRigDisplayMechanicalArmDocument } from './rigDisplayFixtures'
import {
  buildTwoBoneCommitPlan,
  createTwoBoneDragSession,
  evaluateTwoBoneCommit,
  resolveTwoBoneDragChain,
  twoBoneBlurCancel,
  twoBoneDragCancelPayload,
  twoBoneDragPayload,
  twoBoneStatusLabel,
  type TwoBoneChainSpec,
} from './twoBoneDrag'

const v = (x: number, y: number, z = 0): Vec3 => ({ x, y, z })
const identity = new THREE.Matrix4().toArray()
const spec = (overrides: Partial<TwoBoneChainSpec> = {}): TwoBoneChainSpec => ({
  rootId: 'root', jointId: 'joint', tipId: 'tip',
  root: v(0, 0), joint: v(1, 0), tip: v(2, 0),
  parentWorld: identity,
  rootRotation: { x: 0, y: 0, z: 0, w: 1 },
  jointRotation: { x: 0, y: 0, z: 0, w: 1 },
  lengths: [1, 1],
  startPoses: {
    root: { position: v(0, 0), rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: v(1, 1, 1) },
    joint: { position: v(1, 0), rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: v(1, 1, 1) },
  },
  ...overrides,
})
const finiteResult = (r: ReturnType<TwoBoneChainSpec extends never ? never : never> | ReturnType<ReturnType<typeof createTwoBoneDragSession>['move']>) =>
  [r.error, ...Object.values(r.achieved), ...Object.values(r.rootRotation), ...Object.values(r.jointRotation)].every(Number.isFinite)

/** Mechanical arm with the gripper fingers removed so the wrist is terminal. */
function armDocument(): ProjectDocument {
  const base = createRigDisplayMechanicalArmDocument()
  const fingerIds = new Set(['arm-finger-upper', 'arm-finger-lower', 'arm-tool-tip'])
  return {
    ...base,
    parts: base.parts.filter((p) => !fingerIds.has(p.id) && !fingerIds.has(p.parentGroupId ?? '')),
    groups: base.groups.filter((g) => !fingerIds.has(g.id)),
    clips: base.clips.map((clip) => ({
      ...clip,
      tracks: clip.tracks.filter((t) => !fingerIds.has(t.nodeId)),
    })),
  }
}

describe('two-bone drag session (X16 trial)', () => {
  it('poses a straight (180°) limb to an off-axis target with finite rotations and rest lengths', () => {
    const session = createTwoBoneDragSession(spec())
    const result = session.move(v(1, 1))
    expect(result.status).toBe('reachable')
    expect(result.achieved.x).toBeCloseTo(1, 8)
    expect(result.achieved.y).toBeCloseTo(1, 8)
    expect(result.lengths).toEqual([1, 1])
    expect(finiteResult(result)).toBe(true)
    // Collinear straight target: bend anchor is degenerate but height is 0.
    const straight = createTwoBoneDragSession(spec()).move(v(2, 0))
    expect(straight.status).toBe('reachable')
    expect(straight.achieved).toEqual(v(2, 0))
    expect(finiteResult(straight)).toBe(true)
  })

  it('keeps mirrored left/right chains symmetric with preserved segment lengths', () => {
    const right = createTwoBoneDragSession(spec()).move(v(1, 1))
    const left = createTwoBoneDragSession(spec({
      root: v(0, 0), joint: v(-1, 0), tip: v(-2, 0),
    })).move(v(-1, 1))
    expect(left.status).toBe('reachable')
    expect(left.lengths).toEqual(right.lengths)
    expect(left.achieved.x).toBeCloseTo(-right.achieved.x, 8)
    expect(left.achieved.y).toBeCloseTo(right.achieved.y, 8)
    expect(finiteResult(left)).toBe(true)
  })

  it('previews an impossible target clamped at reach, preserves lengths, and rejects on release', () => {
    const session = createTwoBoneDragSession(spec())
    const preview = session.move(v(9, 0))
    expect(preview.status).toBe('unreachable')
    expect(Math.hypot(preview.achieved.x, preview.achieved.y)).toBeCloseTo(2, 6)
    expect(preview.lengths).toEqual([1, 1])
    expect(finiteResult(preview)).toBe(true)
    const outcome = session.release()
    expect(outcome.kind).toBe('reject')
    if (outcome.kind === 'reject') expect(outcome.reason).toContain('Beyond reach')
  })

  it('commits exactly once after a reachable move and never after cancel or no-move', () => {
    const session = createTwoBoneDragSession(spec())
    expect(session.release()).toEqual({ kind: 'none', reason: 'no-move' })
    session.move(v(1, 1))
    const outcome = session.release()
    expect(outcome.kind).toBe('commit')
    if (outcome.kind === 'commit') {
      expect(outcome.preview.status).toBe('reachable')
      expect(outcome.preview.lengths).toEqual([1, 1])
    }
    const cancelled = createTwoBoneDragSession(spec())
    cancelled.move(v(1, 1))
    expect(cancelled.cancel()).toEqual({ kind: 'none', reason: 'cancelled' })
    expect(cancelled.lastPreview()).toBeNull()
    expect(cancelled.release()).toEqual({ kind: 'none', reason: 'no-move' })
    // A move back onto the rest tip counts as no move.
    const unmoved = createTwoBoneDragSession(spec())
    unmoved.move(v(2, 0))
    expect(unmoved.release()).toEqual({ kind: 'none', reason: 'no-move' })
  })

  it('solves in world space under rotated and translated parents', () => {
    const parent = new THREE.Matrix4().makeRotationZ(Math.PI / 2).setPosition(5, -2, 1)
    const world = (p: Vec3) => {
      const t = new THREE.Vector3(p.x, p.y, p.z).applyMatrix4(parent)
      return v(t.x, t.y, t.z)
    }
    const session = createTwoBoneDragSession(spec({
      root: world(v(0, 0)), joint: world(v(1, 0)), tip: world(v(2, 0)),
      parentWorld: parent.toArray(),
    }))
    const target = world(v(1, 1))
    const result = session.move(target)
    expect(result.status).toBe('reachable')
    expect(result.error).toBeLessThan(1e-8)
    expect(result.lengths).toEqual([1, 1])
    expect(finiteResult(result)).toBe(true)
  })
})

describe('two-bone drag chain eligibility (X16 trial)', () => {
  const document = armDocument()
  const model = buildRigDisplay(document)
  const resolve = (overrides: Partial<Parameters<typeof resolveTwoBoneDragChain>[0]> = {}) =>
    resolveTwoBoneDragChain({
      document, model, tipJointId: 'arm-wrist', poseSubmode: true, ...overrides,
    })

  it('resolves the mechanical-arm wrist chain in Pose', () => {
    const resolved = resolve()
    expect(resolved.ok).toBe(true)
    if (!resolved.ok) return
    expect(resolved.chain.rootId).toBe('arm-base')
    expect(resolved.chain.jointId).toBe('arm-elbow')
    expect(resolved.chain.tipId).toBe('arm-wrist')
    expect(resolved.chain.lengths[0]).toBeCloseTo(0.8, 8)
    expect(resolved.chain.lengths[1]).toBeCloseTo(0.8, 8)
  })

  it('blocks wrong submode, non-terminal joints and locked rotating joints', () => {
    expect(resolve({ poseSubmode: false })).toMatchObject({ ok: false, reason: 'wrong-submode' })
    expect(resolve({ tipJointId: 'arm-elbow' })).toMatchObject({ ok: false, reason: 'not-a-terminal-joint' })
    expect(resolve({ tipJointId: 'arm-base' })).toMatchObject({ ok: false, reason: 'not-a-terminal-joint' })
    expect(resolve({ lockedJointIds: ['arm-elbow'] })).toMatchObject({ ok: false, reason: 'locked-joint' })
    expect(resolve({ lockedJointIds: ['arm-base'] })).toMatchObject({ ok: false, reason: 'locked-joint' })
    expect(resolve({ tipJointId: 'missing' })).toMatchObject({ ok: false, reason: 'missing-node' })
  })

  it('blocks a chain that is too short (root endpoint)', () => {
    const rootOnly = buildRigDisplay({
      ...document,
      groups: document.groups.filter((g) => g.id === 'rig-arm'),
      parts: [],
      clips: [],
    })
    expect(resolveTwoBoneDragChain({
      document: { ...document, groups: document.groups.filter((g) => g.id === 'rig-arm'), parts: [], clips: [] },
      model: rootOnly,
      tipJointId: 'rig-arm',
      poseSubmode: true,
    })).toMatchObject({ ok: false, reason: 'chain-too-short' })
    expect(resolve({ lockedJointIds: [] }).ok).toBe(true)
  })

  it('commits once from the captured snapshot and one undo restores the original document', () => {
    // Real workspace: preview staging on root+joint exists at commit time
    // (the BLOCKER condition — bake-commit policy reads stale flags there;
    // the fresh-snapshot decision must still commit).
    const workspace = new AnimationWorkspaceController()
    workspace.syncDocument(document, 1)
    workspace.setActive(true)
    workspace.setActiveClip(document.clips[0].id)
    const session = new EditorSession(document)
    const resolved = resolve()
    if (!resolved.ok) throw new Error('chain must resolve')
    const drag = createTwoBoneDragSession(resolved.chain, 0, document.clips[0].id, session.revision)
    const target = v(resolved.chain.tip.x + 0.3, resolved.chain.tip.y + 0.3, resolved.chain.tip.z)
    const preview = drag.move(target)
    expect(preview.status).toBe('reachable')
    const outcome = drag.release()
    expect(outcome.kind).toBe('commit')
    if (outcome.kind !== 'commit') return
    const payload = twoBoneDragPayload(resolved.chain, outcome.target, outcome.preview, drag.capturedFrame, drag.capturedClipId, drag.capturedRevision)
    expect(payload.clipId).toBe(document.clips[0].id)
    expect(payload.revision).toBe(0)
    // Stage like the App preview handler + unrelated manual staging.
    workspace.stagePoses([
      { nodeId: payload.rootId, pose: { position: payload.startPoses.root.position, rotation: payload.rootRotation, scale: payload.startPoses.root.scale } },
      { nodeId: payload.jointId, pose: { position: payload.startPoses.joint.position, rotation: payload.jointRotation, scale: payload.startPoses.joint.scale } },
    ])
    workspace.stagePose('arm-pedestal', {
      position: v(9, 9, 9), rotation: { x: 0, y: 0, z: 0, w: 1 },
    })
    expect(workspace.getSnapshot().stagedNodeIds).toContain('arm-base')
    const snapshot = workspace.getSnapshot()
    const decision = evaluateTwoBoneCommit({
      capturedFrame: payload.frame,
      currentFrame: snapshot.frame,
      playing: snapshot.playing,
      hasClip: snapshot.activeClipId !== null,
      sessionEditing: false,
      status: payload.status,
      chainLockedOrHidden: false,
      capturedClipId: payload.clipId,
      currentClipId: snapshot.activeClipId,
      capturedRevision: payload.revision,
      currentRevision: session.revision,
    })
    expect(decision).toEqual({ decision: 'commit' })
    // Scoped clear: unrelated manual staging survives the commit too.
    workspace.clearStagedNodeIds([payload.rootId, payload.jointId])
    expect(workspace.getSnapshot().stagedNodeIds).toEqual(['arm-pedestal'])
    const plan = buildTwoBoneCommitPlan(payload, snapshot.activeClipId!, session.revision)
    expect(plan.keys.map((k) => [k.nodeId, k.key.frame])).toEqual([
      ['arm-base', 0], ['arm-elbow', 0],
    ])
    expect(plan.keys[0].key.rotation).toEqual(preview.rootRotation)
    expect(plan.keys[1].key.rotation).toEqual(preview.jointRotation)
    expect(plan.keys[0].key.position).toEqual(resolved.chain.startPoses.root.position)
    expect(plan.keys[1].key.position).toEqual(resolved.chain.startPoses.joint.position)
    expect(session.revision).toBe(0)
    expect(session.apply(bakeTargetKeysEdit(plan, session.revision))).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(document)
  })

  it('rejects stale-frame, locked, playing and non-reachable commits without touching unrelated staging', () => {
    const base = {
      capturedFrame: 3, currentFrame: 3, playing: false, hasClip: true,
      sessionEditing: false, status: 'reachable' as const, chainLockedOrHidden: false,
      capturedClipId: 'clip-a', currentClipId: 'clip-a' as string | null,
      capturedRevision: 7, currentRevision: 7,
    }
    expect(evaluateTwoBoneCommit(base)).toEqual({ decision: 'commit' })
    expect(evaluateTwoBoneCommit({ ...base, currentFrame: 4 })).toMatchObject({
      decision: 'reject', reason: expect.stringContaining('Frame changed during the drag'),
    })
    expect(evaluateTwoBoneCommit({ ...base, currentClipId: 'clip-b' })).toMatchObject({
      decision: 'reject',
      reason: 'Clip or document changed during the drag · limb drag not keyed',
    })
    expect(evaluateTwoBoneCommit({ ...base, currentRevision: 8 })).toMatchObject({
      decision: 'reject',
      reason: 'Clip or document changed during the drag · limb drag not keyed',
    })
    expect(evaluateTwoBoneCommit({ ...base, chainLockedOrHidden: true })).toMatchObject({
      decision: 'reject', reason: expect.stringContaining('Locked or hidden joint'),
    })
    expect(evaluateTwoBoneCommit({ ...base, playing: true })).toMatchObject({
      decision: 'reject', reason: expect.stringContaining('Playback is running'),
    })
    expect(evaluateTwoBoneCommit({ ...base, hasClip: false }).decision).toBe('reject')
    expect(evaluateTwoBoneCommit({ ...base, sessionEditing: true }).decision).toBe('reject')
    expect(evaluateTwoBoneCommit({ ...base, status: 'unreachable' })).toMatchObject({
      decision: 'reject', reason: expect.stringContaining('Beyond reach'),
    })
    // Scoped-clear survival on a real workspace (cancel + no-move click):
    const workspace = new AnimationWorkspaceController()
    workspace.syncDocument(document, 1)
    workspace.setActive(true)
    workspace.setActiveClip(document.clips[0].id)
    const manual = { position: v(7, 7, 7), rotation: { x: 0, y: 0, z: 0, w: 1 } }
    workspace.stagePose('arm-pedestal', manual)
    const resolved = resolve()
    if (!resolved.ok) throw new Error('chain must resolve')
    // No-move click: previewed=false → App skips the clear entirely.
    const clickDrag = createTwoBoneDragSession(resolved.chain, 0)
    const clickPayload = twoBoneDragCancelPayload(resolved.chain, 'Two-joint drag cancelled', clickDrag.hasPreviewed())
    expect(clickPayload.previewed).toBe(false)
    if (clickPayload.previewed) {
      workspace.clearStagedNodeIds([clickPayload.rootId, clickPayload.jointId])
    }
    expect(workspace.getSnapshot().stagedNodeIds).toEqual(['arm-pedestal'])
    // Esc after preview moves: scoped clear removes only root+joint.
    const escDrag = createTwoBoneDragSession(resolved.chain, 0)
    escDrag.move(v(resolved.chain.tip.x + 0.2, resolved.chain.tip.y, resolved.chain.tip.z))
    workspace.stagePose('arm-base', manual)
    workspace.stagePose('arm-elbow', manual)
    const escPayload = twoBoneDragCancelPayload(resolved.chain, 'Two-joint drag cancelled', escDrag.hasPreviewed())
    expect(escPayload.previewed).toBe(true)
    workspace.clearStagedNodeIds([escPayload.rootId, escPayload.jointId])
    expect(workspace.getSnapshot().stagedNodeIds).toEqual(['arm-pedestal'])
  })

  it('maps solver statuses to distinct labels and blur-cancels exactly once', () => {
    expect(twoBoneStatusLabel('reachable')).toBe('Within reach')
    expect(twoBoneStatusLabel('unreachable')).toContain('Beyond reach')
    expect(twoBoneStatusLabel('ambiguous-pole')).toBe('Cannot pose here (ambiguous bend)')
    expect(twoBoneStatusLabel('singular-transform')).toContain('singular')
    expect(twoBoneStatusLabel('unsupported-shear')).toContain('sheared')
    expect(twoBoneStatusLabel('zero-length')).toContain('zero-length')
    const resolved = resolve()
    if (!resolved.ok) throw new Error('chain must resolve')
    let session: ReturnType<typeof createTwoBoneDragSession> | null =
      createTwoBoneDragSession(resolved.chain, 0)
    session.move(v(resolved.chain.tip.x + 0.2, resolved.chain.tip.y, resolved.chain.tip.z))
    const first = twoBoneBlurCancel(session)
    session = null // Viewport endDrag nulls it — a second blur is a no-op.
    expect(first).toMatchObject({ rootId: 'arm-base', jointId: 'arm-elbow', previewed: true })
    expect(twoBoneBlurCancel(session)).toBeNull()
    expect(twoBoneBlurCancel(createTwoBoneDragSession(resolved.chain, 0))).toMatchObject({ previewed: false })
  })

  it('wires Viewport drag routing behind Pose and preserves the Shift-orbit reservation', () => {
    const viewport = readFileSync(new URL('./Viewport.tsx', import.meta.url), 'utf8')
    const shiftBranch = viewport.indexOf('if (reservedShift)')
    const twoBoneBranch = viewport.indexOf("mode: 'two-bone'")
    expect(shiftBranch).toBeGreaterThan(0)
    expect(twoBoneBranch).toBeGreaterThan(shiftBranch)
    expect(viewport).toContain('resolveTwoBoneDragChain(')
    expect(viewport).toContain('createTwoBoneDragSession(chain, dragContext.frame, dragContext.clipId, dragContext.revision)')
    expect(viewport).toContain("drag.mode === 'two-bone'")
    expect(viewport).toContain("escapeEvent.key !== 'Escape'")
    // Pose gate: animateTool is non-null only in the Pose submode (App),
    // and a playing workspace never starts the trial drag.
    expect(viewport).toContain('animateToolRef.current !== null')
    expect(viewport).toContain('!twoBoneDragContextRef.current.playing')
    expect(viewport).toContain('twoBoneBlurCancel(twoBoneSession)')
    expect(viewport).toContain('onCameraWindowBlur')
    const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8')
    expect(app).toContain('onTwoBoneDragPreview={handleTwoBoneDragPreview}')
    expect(app).toContain('onTwoBoneDragCommit={handleTwoBoneDragCommit}')
    expect(app).toContain('onTwoBoneDragCancel={handleTwoBoneDragCancel}')
    expect(app).toContain('twoBoneDragContext={')
    expect(app).toContain('evaluateTwoBoneCommit({')
    expect(app).toContain('buildTwoBoneCommitPlan(payload, clipId, session.revision)')
    expect(app).toContain('bakeTargetKeysEdit(plan, session.revision)')
    expect(app).toContain('clearStagedNodeIds([payload.rootId, payload.jointId])')
    // The stale bake-commit intent must NOT gate this path any more.
    expect(app).not.toContain("rigEditBlockReason('bake-commit', [\n      payload.rootId")
    expect(app).toContain('Auto Key is off — key written by drag commit')
  })
})
