import { describe, expect, it } from 'vitest'
import {
  ANIMATION_EDIT_INTENTS,
  DEFAULT_ANIMATION_EDIT_SUBMODE,
  NO_ANIMATION_TARGET,
  animationEditBlockReason,
  canPerformAnimationEdit,
  classifyAnimationEditIntent,
  createAnimationEditModeState,
  evaluateAnimationEditPolicy,
  reduceAnimationEditMode,
  type AnimationEditBlocker,
  type AnimationEditCategory,
  type AnimationEditDecision,
  type AnimationEditIntent,
  type AnimationEditPolicyContext,
  type AnimationEditSubmode,
  type AnimationEditTargetState,
} from './animationEditPolicy'

const NODE: AnimationEditTargetState = {
  kind: 'node',
  id: 'group-arm',
  isTopLevelGroup: true,
}
const CAMERA: AnimationEditTargetState = { kind: 'camera', id: 'cam-hero' }
const LOCKED_CAMERA: AnimationEditTargetState = {
  kind: 'camera',
  id: 'cam-hero',
  locked: true,
}

function poseContext(
  overrides: Partial<AnimationEditPolicyContext> = {},
): AnimationEditPolicyContext {
  return {
    submode: 'pose',
    intent: 'transform',
    target: NODE,
    activeClip: true,
    sharedRig: true,
    ...overrides,
  }
}

function rigContext(
  overrides: Partial<AnimationEditPolicyContext> = {},
): AnimationEditPolicyContext {
  return {
    submode: 'rig',
    intent: 'rig-move-pivot',
    target: NODE,
    activeClip: true,
    sharedRig: true,
    ...overrides,
  }
}

function expectAllowed(
  context: AnimationEditPolicyContext,
): Extract<AnimationEditDecision, { allowed: true }> {
  const decision = evaluateAnimationEditPolicy(context)
  expect(decision.allowed).toBe(true)
  if (!decision.allowed) {
    throw new Error(`expected allowed, got ${decision.blocker}: ${decision.reason}`)
  }
  expect(decision.reason).toBeNull()
  expect(decision.blocker).toBeNull()
  return decision
}

function expectBlocked(
  context: AnimationEditPolicyContext,
  blocker: AnimationEditBlocker,
  reasonPattern?: RegExp,
): Extract<AnimationEditDecision, { allowed: false }> {
  const decision = evaluateAnimationEditPolicy(context)
  expect(decision.allowed).toBe(false)
  if (decision.allowed) {
    throw new Error('expected a block')
  }
  expect(decision.blocker).toBe(blocker)
  expect(decision.reason.length).toBeGreaterThan(0)
  if (reasonPattern !== undefined) {
    expect(decision.reason).toMatch(reasonPattern)
  }
  return decision
}

describe('animation edit intent classification', () => {
  const expected: Record<
    AnimationEditIntent,
    {
      category: AnimationEditCategory
      requiredSubmode: AnimationEditSubmode | null
    }
  > = {
    transform: { category: 'transform', requiredSubmode: 'pose' },
    'rig-add-pivot': { category: 'rig', requiredSubmode: 'rig' },
    'rig-set-pivot': { category: 'rig', requiredSubmode: 'rig' },
    'rig-move-pivot': { category: 'rig', requiredSubmode: 'rig' },
    'rig-begin-attach': { category: 'rig', requiredSubmode: 'rig' },
    'rig-attach': { category: 'rig', requiredSubmode: 'rig' },
    'rig-detach': { category: 'rig', requiredSubmode: 'rig' },
    'rig-create-shared-rig': { category: 'rig', requiredSubmode: 'rig' },
    'rig-revise-shared-rig': { category: 'rig', requiredSubmode: 'rig' },
    'rig-clear-shared-rig': { category: 'rig', requiredSubmode: 'rig' },
    'pose-preview': { category: 'pose-library', requiredSubmode: 'pose' },
    'pose-mirror-preview': {
      category: 'pose-library',
      requiredSubmode: 'pose',
    },
    'pose-apply': { category: 'pose-library', requiredSubmode: 'pose' },
    'pose-reset-branch': { category: 'transform', requiredSubmode: 'pose' },
    'pose-capture': { category: 'pose-library', requiredSubmode: 'pose' },
    'pose-remove': { category: 'pose-library', requiredSubmode: 'pose' },
    'key-set': { category: 'key', requiredSubmode: 'pose' },
    'key-delete': { category: 'key', requiredSubmode: 'pose' },
    'key-move': { category: 'key', requiredSubmode: 'pose' },
    'auto-key-enable': { category: 'key', requiredSubmode: 'pose' },
    'auto-key-disable': { category: 'key', requiredSubmode: null },
    'bake-preview': { category: 'bake', requiredSubmode: 'pose' },
    'bake-commit': { category: 'bake', requiredSubmode: 'pose' },
    cancel: { category: 'cancel', requiredSubmode: null },
    'discard-staged-pose': { category: 'cancel', requiredSubmode: null },
    'select-node': { category: 'navigation', requiredSubmode: null },
    'select-camera': { category: 'navigation', requiredSubmode: null },
    'select-clip': { category: 'navigation', requiredSubmode: null },
    scrub: { category: 'navigation', requiredSubmode: null },
    play: { category: 'navigation', requiredSubmode: null },
    pause: { category: 'navigation', requiredSubmode: null },
    'clip-edit': { category: 'clip', requiredSubmode: null },
    'camera-key': { category: 'camera', requiredSubmode: null },
    'camera-cut': { category: 'camera', requiredSubmode: null },
    'camera-motion-apply': { category: 'camera', requiredSubmode: null },
    'camera-path-edit': { category: 'camera', requiredSubmode: null },
  }

  it('classifies every transform, rig, pose-library, key, bake, cancel and unrelated intent', () => {
    expect(Object.keys(expected).sort()).toEqual([...ANIMATION_EDIT_INTENTS].sort())
    for (const intent of ANIMATION_EDIT_INTENTS) {
      expect(classifyAnimationEditIntent(intent)).toEqual(expected[intent])
    }
  })

  it('blocks branch reset during staged work and guards the selected branch like a pose transform', () => {
    expectAllowed(poseContext({ intent: 'pose-reset-branch', autoKey: false }))
    expectAllowed(poseContext({ intent: 'pose-reset-branch', autoKey: true }))
    expectBlocked(poseContext({ intent: 'pose-reset-branch', stagedPose: true }), 'staged-pose')
    expectBlocked(poseContext({ intent: 'pose-reset-branch', playing: true }), 'playback')
    expectBlocked(poseContext({ intent: 'pose-reset-branch', target: { ...NODE, locked: true } }), 'locked-target')
    expectBlocked(poseContext({ intent: 'pose-reset-branch', target: { ...NODE, hidden: true } }), 'hidden-target')
    expectBlocked(poseContext({ intent: 'pose-reset-branch', target: CAMERA }), 'camera-target')
  })

  it('defaults to Pose on entry and resets to Pose on project replacement', () => {
    expect(DEFAULT_ANIMATION_EDIT_SUBMODE).toBe('pose')
    let state = createAnimationEditModeState()
    expect(state).toEqual({ submode: 'pose' })

    const selected = reduceAnimationEditMode(state, {
      type: 'select-submode',
      submode: 'rig',
    })
    expect(selected).toMatchObject({
      ok: true,
      changed: true,
      state: { submode: 'rig' },
      reason: null,
    })
    state = selected.state

    const entered = reduceAnimationEditMode(state, { type: 'enter-animate' })
    expect(entered).toMatchObject({
      ok: true,
      changed: true,
      state: { submode: 'pose' },
    })
    state = selected.state

    const replaced = reduceAnimationEditMode(state, {
      type: 'project-replaced',
    })
    expect(replaced).toMatchObject({
      ok: true,
      changed: true,
      state: { submode: 'pose' },
    })

    // Re-selecting the current submode is an allowed no-op.
    const same = reduceAnimationEditMode(createAnimationEditModeState(), {
      type: 'select-submode',
      submode: 'pose',
    })
    expect(same).toMatchObject({ ok: true, changed: false })
  })
})

describe('Rig/Pose switching guards', () => {
  it('switches idle Rig/Pose in either direction without side effects', () => {
    const pose = createAnimationEditModeState()
    const toRig = reduceAnimationEditMode(pose, {
      type: 'select-submode',
      submode: 'rig',
    })
    expect(toRig).toMatchObject({ ok: true, changed: true, state: { submode: 'rig' } })

    const toPose = reduceAnimationEditMode(toRig.state, {
      type: 'select-submode',
      submode: 'pose',
    })
    expect(toPose).toMatchObject({ ok: true, changed: true, state: { submode: 'pose' } })
  })

  it('never implicitly bakes or discards pending work when switching', () => {
    const rig = { submode: 'rig' as const }
    const cases: Array<{
      context: Parameters<typeof reduceAnimationEditMode>[2]
      blocker: AnimationEditBlocker
      reason: RegExp
    }> = [
      {
        context: { activeGesture: true },
        blocker: 'active-gesture',
        reason: /active gesture|Escape/i,
      },
      {
        context: { activeEdit: true },
        blocker: 'active-gesture',
        reason: /active gesture|Escape/i,
      },
      {
        context: { stagedPose: true },
        blocker: 'staged-pose',
        reason: /Add Keyframe.*save or discard/i,
      },
      {
        context: { stagedPreview: true },
        blocker: 'staged-preview',
        reason: /Commit or cancel the IK preview/i,
      },
      {
        context: { pivotEnabled: true },
        blocker: 'pending-rig-tool',
        reason: /Cancel Set Pivot or Attach/i,
      },
      {
        context: { attachPending: true },
        blocker: 'pending-rig-tool',
        reason: /Cancel Set Pivot or Attach/i,
      },
      {
        context: { autoKey: true },
        blocker: 'auto-key-armed',
        reason: /Turn off Auto Key before switching to Rig/i,
      },
    ]

    for (const { context, blocker, reason } of cases) {
      const blocked = reduceAnimationEditMode(
        createAnimationEditModeState(),
        { type: 'select-submode', submode: 'rig' },
        context,
      )
      expect(blocked.ok).toBe(false)
      if (blocked.ok) {
        throw new Error('expected switch block')
      }
      expect(blocked.changed).toBe(false)
      expect(blocked.state).toEqual(createAnimationEditModeState())
      expect(blocked.blocker).toBe(blocker)
      expect(blocked.reason).toMatch(reason)
    }

    // The same pending pose state also blocks returning to Pose from Rig.
    const back = reduceAnimationEditMode(
      rig,
      { type: 'select-submode', submode: 'pose' },
      { stagedPose: true },
    )
    expect(back.ok).toBe(false)
    if (!back.ok) {
      expect(back.state).toEqual(rig)
    }
  })

  it('allows safe navigation to Pose from Rig and plays no mutation', () => {
    // Auto Key is a Pose switch, so leaving Rig is not blocked by it.
    const result = reduceAnimationEditMode(
      { submode: 'rig' },
      { type: 'select-submode', submode: 'pose' },
      { autoKey: true, stagedPose: false },
    )
    expect(result).toMatchObject({
      ok: true,
      changed: true,
      state: { submode: 'pose' },
    })

    // Re-selecting the current submode is safe even with pending work.
    const same = reduceAnimationEditMode(
      createAnimationEditModeState(),
      { type: 'select-submode', submode: 'pose' },
      { stagedPose: true, activeGesture: true },
    )
    expect(same).toMatchObject({ ok: true, changed: false })
  })
})

describe('transform pose permissions', () => {
  it('allows a selected unlocked node in Pose, including over staged staging', () => {
    expectAllowed(poseContext())
    expectAllowed(poseContext({ stagedPose: true }))
    expectAllowed(poseContext({ target: { ...NODE, hidden: false } }))
  })

  it('requires Pose and a selected node target', () => {
    expectBlocked(poseContext({ submode: 'rig' }), 'wrong-submode', /Switch to Pose/)
    expectBlocked(
      poseContext({ target: undefined }),
      'no-node-target',
      /Select a part or pivot group/,
    )
    expectBlocked(
      poseContext({ target: NO_ANIMATION_TARGET }),
      'no-node-target',
    )
    expectBlocked(
      poseContext({ target: { kind: 'node', id: null } }),
      'no-node-target',
    )
  })

  it('treats a camera target as a camera, never as a node', () => {
    expectBlocked(poseContext({ target: CAMERA }), 'camera-target', /camera is selected/i)
    expectBlocked(
      poseContext({ target: LOCKED_CAMERA }),
      'camera-target',
      /camera is selected/i,
    )
  })

  it('enforces hidden parts, locked branches and clip availability', () => {
    expectBlocked(
      poseContext({ target: { ...NODE, hidden: true } }),
      'hidden-target',
      /Hidden part/,
    )
    expectBlocked(
      poseContext({ target: { ...NODE, locked: true } }),
      'locked-target',
      /Locked branch/,
    )
    expectBlocked(poseContext({ activeClip: false }), 'no-active-clip', /animation clip/)
  })

  it('blocks playback, active gestures, IK previews and pending rig tools', () => {
    expectBlocked(poseContext({ playing: true }), 'playback', /Pause playback/)
    expectBlocked(poseContext({ activeGesture: true }), 'active-gesture', /Escape/)
    expectBlocked(poseContext({ activeEdit: true }), 'active-gesture', /Escape/)
    expectBlocked(poseContext({ stagedPreview: true }), 'staged-preview', /IK preview/)
    expectBlocked(poseContext({ pivotEnabled: true }), 'pending-rig-tool')
    expectBlocked(poseContext({ attachPending: true }), 'pending-rig-tool')
  })
})

describe('key permissions', () => {
  it('allows Set Key over staged poses and blocks key edits under previews', () => {
    expectAllowed(poseContext({ intent: 'key-set', stagedPose: true }))
    expectAllowed(poseContext({ intent: 'key-delete' }))
    expectAllowed(poseContext({ intent: 'key-move' }))

    expectBlocked(
      poseContext({ intent: 'key-set', stagedPreview: true }),
      'staged-preview',
      /IK preview/,
    )
    expectBlocked(poseContext({ intent: 'key-set', playing: true }), 'playback')
    expectBlocked(poseContext({ intent: 'key-set', activeGesture: true }), 'active-gesture')
    expectBlocked(poseContext({ intent: 'key-set', submode: 'rig' }), 'wrong-submode', /Pose/)
  })

  it('enforces selection, lock, camera target and clip for all node key actions', () => {
    for (const intent of ['key-set', 'key-delete', 'key-move'] as const) {
      expectBlocked(
        poseContext({ intent, target: undefined }),
        'no-node-target',
      )
      expectBlocked(
        poseContext({ intent, target: CAMERA }),
        'camera-target',
        /camera is selected/i,
      )
      expectBlocked(
        poseContext({ intent, target: { ...NODE, locked: true } }),
        'locked-target',
        /Locked branch.*keying/,
      )
      expectBlocked(
        poseContext({ intent, target: { ...NODE, hidden: true } }),
        'hidden-target',
      )
      expectBlocked(poseContext({ intent, activeClip: false }), 'no-active-clip')
    }
  })

  it('keeps Auto Key Pose-only, allows disarming anywhere and blocks Rig edits while armed', () => {
    expectAllowed(poseContext({ intent: 'auto-key-enable', playing: true }))
    expectAllowed(poseContext({ intent: 'auto-key-enable', stagedPose: true }))
    expectBlocked(
      poseContext({ intent: 'auto-key-enable', submode: 'rig' }),
      'wrong-submode',
      /Auto Key/,
    )
    expectAllowed(rigContext({ intent: 'auto-key-disable', playing: true }))
    expectAllowed(poseContext({ intent: 'auto-key-disable', activeGesture: true }))
    expectBlocked(
      rigContext({ intent: 'rig-move-pivot', autoKey: true }),
      'auto-key-armed',
      /Turn off Auto Key before editing the rig/,
    )
    expectBlocked(
      rigContext({ intent: 'rig-add-pivot', autoKey: true }),
      'auto-key-armed',
    )
    expectAllowed(poseContext({ intent: 'transform', autoKey: true }))
  })
})

describe('rig attachment and pivot permissions', () => {
  it('requires Rig and an unlocked, unkeyed, visible node for pivot edits', () => {
    expectAllowed(rigContext({ intent: 'rig-move-pivot' }))
    expectAllowed(rigContext({ intent: 'rig-set-pivot' }))
    expectAllowed(
      rigContext({ intent: 'rig-move-pivot', pivotEnabled: true }),
    )
    expectBlocked(
      rigContext({ intent: 'rig-move-pivot', submode: 'pose' }),
      'wrong-submode',
      /Switch to Rig/,
    )
    expectBlocked(
      rigContext({ intent: 'rig-move-pivot', target: undefined }),
      'no-node-target',
    )
    expectBlocked(
      rigContext({ intent: 'rig-move-pivot', target: CAMERA }),
      'camera-target',
      /camera is selected/i,
    )
    expectBlocked(
      rigContext({ intent: 'rig-set-pivot', target: { ...NODE, hidden: true } }),
      'hidden-target',
    )
    expectBlocked(
      rigContext({ intent: 'rig-set-pivot', target: { ...NODE, locked: true } }),
      'locked-target',
      /Locked branch/,
    )
    expectBlocked(
      rigContext({
        intent: 'rig-move-pivot',
        target: { ...NODE, hasAuthoredKeys: true },
      }),
      'authored-keys',
      /keyed node/,
    )
  })

  it('blocks rig edits under playback, gestures and staged pose/preview', () => {
    expectBlocked(rigContext({ playing: true }), 'playback', /Pause playback.*rig/i)
    expectBlocked(rigContext({ activeGesture: true }), 'active-gesture')
    expectBlocked(rigContext({ stagedPose: true }), 'staged-pose', /staged pose/)
    expectBlocked(rigContext({ stagedPreview: true }), 'staged-preview', /IK preview/)
  })

  it('allows turning off pending Set Pivot or Attach as cancellation', () => {
    expectAllowed(
      rigContext({
        intent: 'rig-set-pivot',
        pivotEnabled: true,
        target: undefined,
        playing: true,
        autoKey: true,
      }),
    )
    expectAllowed(
      rigContext({
        intent: 'rig-begin-attach',
        attachPending: true,
        target: undefined,
        playing: true,
        autoKey: true,
      }),
    )
  })

  it('handles attach, detach, add pivot and pending-tool conflicts', () => {
    expectAllowed(rigContext({ intent: 'rig-begin-attach' }))
    expectAllowed(
      rigContext({ intent: 'rig-attach', attachPending: true }),
    )
    expectBlocked(
      rigContext({ intent: 'rig-attach', attachPending: false }),
      'not-attach-pending',
      /Start Attach to Pivot/,
    )
    expectBlocked(
      rigContext({
        intent: 'rig-attach',
        attachPending: true,
        target: { ...NODE, locked: true },
      }),
      'locked-target',
    )
    expectAllowed(rigContext({ intent: 'rig-detach' }))
    expectBlocked(
      rigContext({ intent: 'rig-detach', target: { ...NODE, atRoot: true } }),
      'root-target',
      /scene root/,
    )
    expectAllowed(rigContext({ intent: 'rig-add-pivot', target: undefined }))
    expectBlocked(
      rigContext({ intent: 'rig-add-pivot', submode: 'pose' }),
      'wrong-submode',
    )
    expectBlocked(
      rigContext({ intent: 'rig-detach', attachPending: true }),
      'pending-rig-tool',
      /Attach/,
    )
    expectBlocked(
      rigContext({ intent: 'rig-add-pivot', pivotEnabled: true }),
      'pending-rig-tool',
      /Set Pivot/,
    )
  })

  it('gates shared-rig definition edits behind Rig and a top-level unlocked group', () => {
    expectAllowed(
      rigContext({ intent: 'rig-create-shared-rig', target: NODE }),
    )
    expectBlocked(
      rigContext({
        intent: 'rig-create-shared-rig',
        target: { ...NODE, isTopLevelGroup: false },
      }),
      'not-top-level-group',
      /top-level pivot group/,
    )
    expectBlocked(
      rigContext({
        intent: 'rig-create-shared-rig',
        target: { ...NODE, locked: true },
      }),
      'locked-target',
    )
    expectAllowed(rigContext({ intent: 'rig-revise-shared-rig' }))
    expectAllowed(rigContext({ intent: 'rig-clear-shared-rig' }))
    expectBlocked(
      rigContext({ intent: 'rig-revise-shared-rig', sharedRig: false }),
      'no-shared-rig',
      /Declare a shared rig/,
    )
    expectBlocked(
      rigContext({ intent: 'rig-clear-shared-rig', sharedRig: false }),
      'no-shared-rig',
    )
    expectBlocked(
      rigContext({ intent: 'rig-clear-shared-rig', submode: 'pose' }),
      'wrong-submode',
    )
  })
})

describe('pose library permissions', () => {
  it('allows preview/apply/capture in Pose with a shared rig and clip', () => {
    expectAllowed(poseContext({ intent: 'pose-preview' }))
    expectAllowed(
      poseContext({ intent: 'pose-mirror-preview', stagedPose: true }),
    )
    expectAllowed(poseContext({ intent: 'pose-apply' }))
    expectAllowed(
      poseContext({ intent: 'pose-apply', target: CAMERA, stagedPose: true }),
    )
    expectAllowed(poseContext({ intent: 'pose-capture', activeClip: false }))
    expectAllowed(
      poseContext({ intent: 'pose-capture', target: undefined, stagedPose: true }),
    )
    expectAllowed(poseContext({ intent: 'pose-remove', sharedRig: false }))
  })

  it('requires Pose, shared rig, clip and unlocked branches as needed', () => {
    for (const intent of [
      'pose-preview',
      'pose-mirror-preview',
      'pose-apply',
      'pose-capture',
      'pose-remove',
    ] as const) {
      expectBlocked(
        poseContext({ intent, submode: 'rig' }),
        'wrong-submode',
        /Switch to Pose/,
      )
      expectBlocked(poseContext({ intent, playing: true }), 'playback')
      expectBlocked(poseContext({ intent, activeGesture: true }), 'active-gesture')
      expectBlocked(poseContext({ intent, pivotEnabled: true }), 'pending-rig-tool')
    }

    for (const intent of [
      'pose-preview',
      'pose-mirror-preview',
      'pose-apply',
    ] as const) {
      expectBlocked(poseContext({ intent, activeClip: false }), 'no-active-clip')
      expectBlocked(poseContext({ intent, sharedRig: false }), 'no-shared-rig')
      // Library actions are rig-wide, not selection-dependent.
      expectAllowed(poseContext({ intent, target: undefined }))
      expectAllowed(poseContext({ intent, target: CAMERA }))
    }
  })

  it('blocks previews on locked branches and pending IK previews', () => {
    for (const intent of [
      'pose-preview',
      'pose-mirror-preview',
      'pose-apply',
      'pose-capture',
    ] as const) {
      expectBlocked(
        poseContext({ intent, target: { ...NODE, locked: true } }),
        'locked-target',
        /Locked branch.*reusable poses/,
      )
      expectBlocked(
        poseContext({ intent, stagedPreview: true }),
        'staged-preview',
        /IK preview/,
      )
    }
    expectAllowed(poseContext({ intent: 'pose-capture', sharedRig: true }))
    expectBlocked(
      poseContext({ intent: 'pose-capture', sharedRig: false }),
      'no-shared-rig',
      /saving a reusable pose/,
    )
  })

  it('does not discard staging by removing a saved pose', () => {
    expectBlocked(
      poseContext({ intent: 'pose-remove', stagedPose: true }),
      'staged-pose',
      /staged pose/,
    )
    expectBlocked(
      poseContext({ intent: 'pose-remove', stagedPreview: true }),
      'staged-preview',
    )
    expectAllowed(poseContext({ intent: 'pose-capture', stagedPose: true }))
  })
})

describe('bake preview and commit permissions', () => {
  it('allows preview in Pose with an active clip, including re-preview', () => {
    expectAllowed(poseContext({ intent: 'bake-preview', target: undefined }))
    expectAllowed(poseContext({ intent: 'bake-preview', stagedPreview: true }))
    expectAllowed(poseContext({ intent: 'bake-preview', target: CAMERA }))
  })

  it('requires the staged IK preview and no staged pose for commit', () => {
    expectAllowed(poseContext({ intent: 'bake-commit', stagedPreview: true }))
    expectBlocked(
      poseContext({ intent: 'bake-commit', stagedPreview: false }),
      'no-preview',
      /Preview a range/,
    )
    expectBlocked(
      poseContext({
        intent: 'bake-commit',
        stagedPreview: true,
        stagedPose: true,
      }),
      'staged-pose',
      /staged pose/,
    )
    expectBlocked(
      poseContext({ intent: 'bake-preview', stagedPose: true }),
      'staged-pose',
    )
  })

  it('blocks wrong submode, playback, gestures, locks and missing clips', () => {
    for (const intent of ['bake-preview', 'bake-commit'] as const) {
      const base = { intent, stagedPreview: true }
      expectBlocked(
        poseContext({ ...base, submode: 'rig' }),
        'wrong-submode',
        /Switch to Pose/,
      )
      expectBlocked(poseContext({ ...base, playing: true }), 'playback')
      expectBlocked(poseContext({ ...base, activeGesture: true }), 'active-gesture')
      expectBlocked(
        poseContext({ ...base, target: { ...NODE, locked: true } }),
        'locked-target',
        /bake/,
      )
      expectBlocked(poseContext({ ...base, activeClip: false }), 'no-active-clip')
    }
  })
})

describe('cancellation, navigation, clip and camera operations', () => {
  const hostile: Partial<AnimationEditPolicyContext> = {
    target: { ...NODE, locked: true },
    activeClip: false,
    sharedRig: false,
    activeGesture: true,
    activeEdit: true,
    playing: true,
    stagedPose: true,
    stagedPreview: true,
    pivotEnabled: true,
    attachPending: true,
    autoKey: true,
  }

  it('always allows cancellation and explicit staging discard in both submodes', () => {
    for (const submode of ['pose', 'rig'] as const) {
      for (const intent of ['cancel', 'discard-staged-pose'] as const) {
        const decision = expectAllowed(
          poseContext({ ...hostile, submode, intent }),
        )
        expect(decision.category).toBe('cancel')
        expect(decision.requiredSubmode).toBeNull()
      }
    }
    expect(animationEditBlockReason(poseContext({ ...hostile, intent: 'cancel' }))).toBeNull()
  })

  it('keeps navigation and clip editing available in both submodes', () => {
    for (const submode of ['pose', 'rig'] as const) {
      for (const intent of [
        'select-node',
        'select-camera',
        'select-clip',
        'scrub',
        'play',
        'pause',
        'clip-edit',
      ] as const) {
        const decision = expectAllowed(
          poseContext({ ...hostile, submode, intent }),
        )
        expect(decision.requiredSubmode).toBeNull()
      }
    }
  })

  it('does not blanket-disable camera operations in Rig or with staged previews', () => {
    const cameraEditingHostile: Partial<AnimationEditPolicyContext> = {
      target: CAMERA,
      activeClip: true,
      sharedRig: false,
      activeGesture: true,
      activeEdit: true,
      playing: false,
      stagedPose: true,
      stagedPreview: true,
      pivotEnabled: true,
      attachPending: true,
      autoKey: true,
    }
    for (const submode of ['pose', 'rig'] as const) {
      expectAllowed(
        poseContext({ ...cameraEditingHostile, submode, intent: 'camera-key' }),
      )
      expectAllowed(
        poseContext({
          ...cameraEditingHostile,
          submode,
          intent: 'camera-motion-apply',
        }),
      )
      expectAllowed(
        poseContext({
          ...cameraEditingHostile,
          submode,
          intent: 'camera-cut',
          target: NO_ANIMATION_TARGET,
        }),
      )
      expectAllowed(
        poseContext({
          ...cameraEditingHostile,
          submode,
          intent: 'camera-path-edit',
          target: undefined,
        }),
      )
    }
  })

  it('keeps camera target and lock rules local to camera actions', () => {
    expectBlocked(
      poseContext({ intent: 'camera-key', target: LOCKED_CAMERA }),
      'locked-camera',
      /Unlock the camera before keying/,
    )
    expectBlocked(
      poseContext({ intent: 'camera-key', target: NODE }),
      'no-camera-target',
    )
    expectBlocked(
      poseContext({ intent: 'camera-key', target: CAMERA, playing: true }),
      'playback',
      /Pause playback/,
    )
    expectBlocked(
      rigContext({
        intent: 'camera-motion-apply',
        target: LOCKED_CAMERA,
      }),
      'locked-camera',
      /Unlock the camera/,
    )
    expectBlocked(
      rigContext({ intent: 'camera-motion-apply', target: NODE }),
      'no-camera-target',
    )
    expectBlocked(
      poseContext({
        intent: 'camera-cut',
        target: LOCKED_CAMERA,
        playing: true,
      }),
      'playback',
    )
    expectBlocked(
      poseContext({ intent: 'camera-path-edit', playing: true }),
      'playback',
    )
  })
})

describe('pure decision contract', () => {
  it('does not mutate a frozen context or target and returns stable metadata', () => {
    const target = Object.freeze({ ...NODE, locked: true })
    const context = Object.freeze({
      ...poseContext({ intent: 'key-set', target }),
    })
    const before = JSON.stringify(context)
    const first = expectBlocked(context, 'locked-target')
    const second = expectBlocked(context, 'locked-target')
    expect(first).toEqual(second)
    expect(first.category).toBe('key')
    expect(first.requiredSubmode).toBe('pose')
    expect(JSON.stringify(context)).toBe(before)
  })

  it('exposes matching boolean and reason helpers', () => {
    const allowed = poseContext({ intent: 'transform' })
    expect(canPerformAnimationEdit(allowed)).toBe(true)
    expect(animationEditBlockReason(allowed)).toBeNull()

    const blocked = poseContext({ intent: 'transform', playing: true })
    expect(canPerformAnimationEdit(blocked)).toBe(false)
    expect(animationEditBlockReason(blocked)).toMatch(/Pause playback/)
  })
})
