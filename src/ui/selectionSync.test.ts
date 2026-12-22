import { describe, expect, it } from 'vitest'
import { buildRigDisplay } from '../viewport/rigDisplayModel'
import {
  createRigDisplayBranchingCharacterDocument,
  createRigDisplayMechanicalArmDocument,
  createRigDisplayUnriggedDocument,
} from '../viewport/rigDisplayFixtures'
import {
  buildTimelineRows,
  isRigNodeControlLocked,
  nodeSelectionFromRigTreeSelection,
  revealRigTreeSelectionAncestors,
  rigTargetAssociatedGeometry,
  rigTargetEditBlockReason,
  rigTreeSelectionFromNodeSelection,
  timelineRowForNode,
  withRigTreeSelection,
} from './animationTimelineRows'
import {
  evaluateAnimationEditPolicy,
  type AnimationEditIntent,
  type AnimationEditPolicyContext,
  type AnimationEditTargetState,
} from './animationEditPolicy'
import {
  buildRigTreeView,
  createRigTreeState,
  reduceRigTreeState,
  rigTreeRowKey,
} from './rigTreeModel'

describe('one shared selected-node / primary-target selection state', () => {
  it('round-trips group and ordered multi-part selections without aliasing names', () => {
    expect(rigTreeSelectionFromNodeSelection(null, [])).toEqual({
      primaryTargetId: null,
      selectedIds: [],
    })
    expect(rigTreeSelectionFromNodeSelection('right-group', [])).toEqual({
      primaryTargetId: 'right-group',
      selectedIds: ['right-group'],
    })
    expect(
      rigTreeSelectionFromNodeSelection(null, ['part-a', 'part-b', 'part-a']),
    ).toEqual({
      primaryTargetId: 'part-b',
      selectedIds: ['part-a', 'part-b'],
    })

    const document = createRigDisplayBranchingCharacterDocument()
    const groupMapping = nodeSelectionFromRigTreeSelection(document, {
      selectedIds: ['character-shoulder-left', 'character-shoulder-right'],
      primaryTargetId: 'character-shoulder-right',
    })
    expect(groupMapping).toEqual({
      selectedGroupId: 'character-shoulder-right',
      selectedPartIds: [],
    })

    const multiMapping = nodeSelectionFromRigTreeSelection(document, {
      selectedIds: [
        'character-pad-left',
        'character-pad-right',
        'missing-node',
      ],
      primaryTargetId: 'character-pad-left',
    })
    expect(multiMapping).toEqual({
      selectedGroupId: null,
      selectedPartIds: ['character-pad-right', 'character-pad-left'],
    })

    const roundTrip = nodeSelectionFromRigTreeSelection(
      document,
      rigTreeSelectionFromNodeSelection(null, [
        'character-pad-right',
        'character-pad-left',
      ]),
    )
    expect(roundTrip).toEqual({
      selectedGroupId: null,
      selectedPartIds: ['character-pad-right', 'character-pad-left'],
    })
  })

  it('overlays selection without resetting search, drafts or unrelated collapse', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    let state = reduceRigTreeState(createRigTreeState(), {
      type: 'set-search',
      term: 'left',
    })
    state = reduceRigTreeState(state, {
      type: 'set-collapsed',
      nodeId: 'rig-character',
      collapsed: true,
    })
    state = reduceRigTreeState(state, {
      type: 'set-collapsed',
      nodeId: 'character-elbow-right',
      collapsed: true,
    })

    const selected = withRigTreeSelection(
      state,
      rigTreeSelectionFromNodeSelection(null, ['character-pad-left']),
    )
    expect(selected.searchTerm).toBe('left')
    expect(selected.collapsedIds.has('rig-character')).toBe(true)
    expect(selected.selectedIds).toEqual(['character-pad-left'])
    expect(selected.primaryTargetId).toBe('character-pad-left')
    expect(withRigTreeSelection(selected, selected)).toBe(selected)

    const revealed = revealRigTreeSelectionAncestors(
      model,
      selected,
      selected.selectedIds,
      { document },
    )
    expect(revealed.collapsedIds.has('rig-character')).toBe(false)
    expect(revealed.collapsedIds.has('character-elbow-right')).toBe(true)
    expect(revealed.searchTerm).toBe('left')
    // Idempotent: a second reveal does not allocate another state.
    expect(revealRigTreeSelectionAncestors(model, revealed, selected.selectedIds, { document })).toBe(revealed)
  })

  it('keeps the same repeated-name target stable by id', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    const state = reduceRigTreeState(createRigTreeState(), {
      type: 'select-node',
      nodeId: 'character-hand-left',
    })
    const view = buildRigTreeView(model, state, { document })
    expect(view.primaryTargetRow?.key).toBe(
      rigTreeRowKey('joint', 'character-hand-left'),
    )
    expect(view.rows.filter((row) => row.primary)).toHaveLength(1)
    expect(view.rows.find((row) => row.primary)?.id).toBe('character-hand-left')
  })
})

describe('timeline row reveal without creating keys or tracks', () => {
  it('finds existing keyed rows and shows selected unkeyed targets ephemerally', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const clip = document.clips.find((candidate) => candidate.id === 'character-wave')!
    const originalTracks = clip.tracks.length
    const originalClips = document.clips

    const keyedRows = buildTimelineRows(document, clip, null)
    expect(timelineRowForNode(keyedRows, 'character-shoulder-left')?.keyed).toBe(true)
    expect(timelineRowForNode(keyedRows, 'character-spine')).toBeUndefined()

    const selectedRows = buildTimelineRows(document, clip, 'character-spine')
    const selectedRow = timelineRowForNode(selectedRows, 'character-spine')
    expect(selectedRow).toMatchObject({
      nodeId: 'character-spine',
      kind: 'group',
      keyed: false,
      frames: [],
    })
    expect(selectedRow?.name).toBe('Spine')
    expect(clip.tracks).toHaveLength(originalTracks)
    expect(document.clips).toBe(originalClips)
    expect(timelineRowForNode(selectedRows, null)).toBeUndefined()
  })

  it('resolves associated geometry for joints, geometry rows and unrigged parts', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    expect(rigTargetAssociatedGeometry(model, document, 'character-elbow-left')).toEqual([
      { id: 'character-forearm-left', name: 'Left Forearm' },
    ])
    expect(rigTargetAssociatedGeometry(model, document, 'character-forearm-left')).toEqual([
      { id: 'character-forearm-left', name: 'Left Forearm' },
    ])
    expect(rigTargetAssociatedGeometry(model, document, null)).toEqual([])

    const unrigged = createRigDisplayUnriggedDocument()
    const unriggedModel = buildRigDisplay(unrigged)
    expect(rigTargetAssociatedGeometry(unriggedModel, unrigged, 'prop-block-a')).toEqual([
      { id: 'prop-block-a', name: 'Block A' },
    ])
  })
})

describe('locked and hidden rig branches block drag/key policy', () => {
  it('locks attached geometry through its locked control branch and ancestor groups', () => {
    const document = createRigDisplayMechanicalArmDocument()
    const model = buildRigDisplay(document)
    let state = reduceRigTreeState(createRigTreeState(), {
      type: 'set-locked',
      mask: 'controls',
      nodeId: 'arm-elbow',
      locked: true,
    })
    const view = buildRigTreeView(model, state, { document })
    const locked = view.masks.controls.lockedIds
    expect(locked.has('arm-elbow')).toBe(true)
    expect(locked.has('arm-wrist')).toBe(true)
    expect(locked.has('arm-base')).toBe(false)
    expect(isRigNodeControlLocked(model, locked, 'arm-wrist')).toBe(true)
    expect(isRigNodeControlLocked(model, locked, 'arm-forearm-beam')).toBe(true)
    expect(isRigNodeControlLocked(model, locked, 'arm-upper-beam')).toBe(true)
    expect(isRigNodeControlLocked(model, locked, 'arm-pedestal')).toBe(false)
    expect(isRigNodeControlLocked(model, locked, 'arm-decor-bolt')).toBe(true)
    expect(view.masks.controls.lockedIds.has('arm-finger-upper')).toBe(true)
    expect(view.masks.mesh.lockedIds.has('arm-elbow')).toBe(false)

    const lockedTarget = {
      kind: 'node' as const,
      id: 'arm-forearm-beam',
      locked: isRigNodeControlLocked(model, locked, 'arm-forearm-beam'),
    }
    for (const intent of ['key-set', 'key-move', 'key-delete', 'transform'] as const) {
      const decision = evaluateAnimationEditPolicy({
        submode: 'pose',
        intent,
        target: lockedTarget,
        activeClip: true,
      })
      expect(decision.allowed).toBe(false)
      expect(decision.reason).toMatch(/Locked branch/)
    }
    const unlockedDecision = evaluateAnimationEditPolicy({
      submode: 'pose',
      intent: 'key-set',
      target: {
        kind: 'node',
        id: 'arm-pedestal',
        locked: isRigNodeControlLocked(model, locked, 'arm-pedestal'),
      },
      activeClip: true,
    })
    expect(unlockedDecision.allowed).toBe(true)

    const hiddenState = reduceRigTreeState(state, {
      type: 'hide-branch',
      mask: 'controls',
      nodeId: 'arm-wrist',
    })
    const hiddenView = buildRigTreeView(model, hiddenState, { document })
    const hiddenDecision = evaluateAnimationEditPolicy({
      submode: 'pose',
      intent: 'key-set',
      target: {
        kind: 'node',
        id: 'arm-wrist',
        hidden: hiddenView.masks.controls.hiddenIds.has('arm-wrist'),
      },
      activeClip: true,
    })
    expect(hiddenDecision.allowed).toBe(false)
    expect(hiddenDecision.blocker).toBe('hidden-target')
  })
})


describe('rig edit policy guard for reusable poses and target bakes (vxdf.8)', () => {
  const baseContext: Omit<AnimationEditPolicyContext, 'intent' | 'target'> = {
    submode: 'pose',
    activeClip: true,
    sharedRig: true,
    playing: false,
    stagedPose: false,
    stagedPreview: false,
    pivotEnabled: false,
    attachPending: false,
    autoKey: false,
  }
  const targetFor =
    (blocked: { locked?: boolean; hidden?: boolean }) =>
    (nodeId: string): AnimationEditTargetState => ({
      kind: 'node',
      id: nodeId,
      ...(nodeId === 'blocked-node' ? blocked : { locked: false, hidden: false }),
    })

  it('denies locked branches for pose preview/mirror/apply and bake preview/commit', () => {
    const cases: Array<{
      intent: AnimationEditIntent
      context: Omit<AnimationEditPolicyContext, 'intent' | 'target'>
    }> = [
      { intent: 'pose-preview', context: baseContext },
      { intent: 'pose-mirror-preview', context: baseContext },
      { intent: 'pose-apply', context: baseContext },
      { intent: 'bake-preview', context: baseContext },
      {
        intent: 'bake-commit',
        context: { ...baseContext, stagedPreview: true },
      },
    ]
    for (const { intent, context } of cases) {
      const reason = rigTargetEditBlockReason(
        intent,
        ['free-node', 'blocked-node'],
        targetFor({ locked: true }),
        context,
      )
      expect(reason, intent).not.toBeNull()
      expect(reason, intent).toMatch(/Locked branch/)
      expect(
        rigTargetEditBlockReason(
          intent,
          ['free-node'],
          targetFor({ locked: true }),
          context,
        ),
        intent,
      ).toBeNull()
    }
  })

  it('denies hidden branches for the same reusable pose and bake paths', () => {
    const cases: Array<{
      intent: AnimationEditIntent
      context: Omit<AnimationEditPolicyContext, 'intent' | 'target'>
    }> = [
      { intent: 'pose-preview', context: baseContext },
      { intent: 'pose-mirror-preview', context: baseContext },
      { intent: 'pose-apply', context: baseContext },
      { intent: 'bake-preview', context: baseContext },
      {
        intent: 'bake-commit',
        context: { ...baseContext, stagedPreview: true },
      },
    ]
    for (const { intent, context } of cases) {
      const reason = rigTargetEditBlockReason(
        intent,
        ['free-node', 'blocked-node'],
        targetFor({ hidden: true }),
        context,
      )
      expect(reason, intent).not.toBeNull()
      expect(reason, intent).toMatch(/Hidden target/)
      expect(
        rigTargetEditBlockReason(
          intent,
          ['free-node'],
          targetFor({ hidden: true }),
          context,
        ),
        intent,
      ).toBeNull()
    }
  })

  it('allows visible unlocked targets', () => {
    for (const intent of [
      'pose-preview',
      'pose-mirror-preview',
      'pose-apply',
    ] as const) {
      expect(
        rigTargetEditBlockReason(
          intent,
          ['free-node'],
          targetFor({}),
          baseContext,
        ),
      ).toBeNull()
    }
    expect(
      rigTargetEditBlockReason(
        'bake-preview',
        ['free-node'],
        targetFor({}),
        baseContext,
      ),
    ).toBeNull()
    expect(
      rigTargetEditBlockReason(
        'bake-commit',
        ['free-node'],
        targetFor({}),
        { ...baseContext, stagedPreview: true },
      ),
    ).toBeNull()
  })
})
