import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import type { AnimationClip, PoseKey } from '../editor/animationTypes'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
  type Quaternion,
} from '../editor/document'
import { setKeyEdit } from '../editor/animationEdits'
import { resolveClipTracks, sampleClipPose } from '../editor/animationPose'
import { bakeTargetKeysEdit } from '../editor/animationTargetEdits'
import { planChainBake } from '../editor/chainBake'
import { attachNodeEdit } from '../editor/rigEdits'
import { EditorSession } from '../editor/session'
import { createNodeWorldMatrix } from '../viewport/meshGeometry'
import {
  DEFAULT_ANIMATION_EDIT_SUBMODE,
  NO_ANIMATION_TARGET,
  evaluateAnimationEditPolicy,
  reduceAnimationEditMode,
  type AnimationEditModeContext,
  type AnimationEditPolicyContext,
  type AnimationEditTargetState,
} from './animationEditPolicy'
import AnimationRigPanel, {
  animationAnimateExitBlockReason,
  animationRigPanelActionReasons,
} from './AnimationRigPanel'
import TwoBoneTargetPreview from './TwoBoneTargetPreview'
import {
  ANIMATION_TIMELINE_EDIT_SELECTORS,
  AnimationTimelineController,
  AnimationTimelineEditGuard,
  animationTimelineKeyTargetFromAttributes,
  createAnimationTimelineKeyActionReasonResolver,
  resolveAnimationTimelineKeyActionReason,
  type AnimationTimelineEditReasons,
  type AnimationTimelineProps,
} from './AnimationTimeline'
import { AnimationWorkspaceController } from './animationWorkspace'
import { reduceWorkspace, createInitialWorkspaceState } from './workspaceState'

const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8')

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
const NODE: AnimationEditTargetState = {
  kind: 'node',
  id: 'group-rig',
  isTopLevelGroup: true,
}

function quat(axis: 'x' | 'y' | 'z', angle: number): Quaternion {
  const vector =
    axis === 'x'
      ? new THREE.Vector3(1, 0, 0)
      : axis === 'y'
        ? new THREE.Vector3(0, 1, 0)
        : new THREE.Vector3(0, 0, 1)
  const rotation = new THREE.Quaternion().setFromAxisAngle(vector, angle)
  return { x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w }
}

function poseKey(
  frame: number,
  position: { x: number; y: number; z: number },
  rotation: Quaternion = IDENTITY,
): PoseKey {
  return { frame, position: { ...position }, rotation: { ...rotation } }
}

function documentWithClip(): ProjectDocument {
  const group = createGroup({ id: 'group-rig', name: 'Rig' })
  const part = createPart({
    id: 'part-door',
    name: 'Door',
    parentGroupId: group.id,
    transform: {
      ...createIdentityTransform(),
      position: { x: 1, y: 0, z: 0 },
    },
  })
  const clip: AnimationClip = {
    id: 'clip-open',
    name: 'Open',
    endFrame: 24,
    loop: false,
    tracks: [
      {
        nodeId: 'part-door',
        keys: [
          poseKey(0, { x: 1, y: 0, z: 0 }),
          poseKey(12, { x: 5, y: 0, z: 0 }),
        ],
      },
    ],
  }
  return createProject({
    groups: [group],
    parts: [part],
    clips: [clip],
  })
}

function documentWithNodeAndCameraKeys(): {
  document: ProjectDocument
  clip: AnimationClip
} {
  const base = documentWithClip()
  const clip: AnimationClip = {
    ...base.clips[0],
    cameraTracks: [
      {
        cameraId: 'camera-hero',
        keys: [
          {
            frame: 0,
            eye: { x: 0, y: 2, z: 10 },
            rotation: { ...IDENTITY },
            focus: 10,
            fovDegrees: 45,
          },
          {
            frame: 12,
            eye: { x: 1, y: 2, z: 10 },
            rotation: { ...IDENTITY },
            focus: 10,
            fovDegrees: 45,
          },
        ],
      },
    ],
  }
  return {
    document: {
      ...base,
      cameras: [
        {
          id: 'camera-hero',
          name: 'Hero',
          position: { x: 0, y: 2, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 45,
        },
      ],
      clips: [clip],
    },
    clip,
  }
}

function workspaceFor(document: ProjectDocument, revision = 1) {
  const workspace = new AnimationWorkspaceController()
  workspace.syncDocument(document, revision)
  workspace.setActive(true)
  workspace.setActiveClip('clip-open')
  return workspace
}

function policyBase(
  overrides: Partial<Omit<AnimationEditPolicyContext, 'intent' | 'target'>> = {},
): Omit<AnimationEditPolicyContext, 'intent' | 'target'> {
  return {
    submode: 'pose',
    activeClip: true,
    sharedRig: true,
    ...overrides,
  }
}

function renderPanel(
  overrides: Partial<Parameters<typeof AnimationRigPanel>[0]> = {},
): string {
  return renderToStaticMarkup(
    createElement(AnimationRigPanel, {
      document: documentWithClip(),
      selectedNodeId: 'part-door',
      setPivotEnabled: false,
      attachPending: false,
      preserveMotionOnReparent: false,
      onPreserveMotionOnReparentChange: vi.fn(),
      onToggleSetPivot: vi.fn(),
      onAddPivot: vi.fn(),
      onBeginAttach: vi.fn(),
      onCancelAttach: vi.fn(),
      onDetach: vi.fn(),
      sharedRigNamespace: '',
      onSharedRigNamespaceChange: vi.fn(),
      onCreateSharedRig: vi.fn(),
      onReviseSharedRig: vi.fn(),
      onClearSharedRig: vi.fn(),
      onToggleAutoKey: vi.fn(),
      onSetKey: vi.fn(),
      onDiscardStagedPose: vi.fn(),
      ...overrides,
    }),
  )
}

function chainFixture(): { document: ProjectDocument; clip: AnimationClip } {
  const root = createGroup({ id: 'chain-root', name: 'Root' })
  const joint = createGroup({
    id: 'chain-joint',
    name: 'Joint',
    parentGroupId: root.id,
    transform: {
      ...createIdentityTransform(),
      position: { x: 1, y: 0, z: 0 },
    },
  })
  const tip = createGroup({
    id: 'chain-tip',
    name: 'Tip',
    parentGroupId: joint.id,
    transform: {
      ...createIdentityTransform(),
      position: { x: 1, y: 0, z: 0 },
    },
  })
  const clip: AnimationClip = {
    id: 'clip-chain',
    name: 'Chain',
    endFrame: 24,
    loop: false,
    tracks: [
      {
        nodeId: 'chain-joint',
        keys: [
          poseKey(0, { x: 1, y: 0, z: 0 }),
          poseKey(4, { x: 1, y: 0.1, z: 0 }),
        ],
      },
    ],
  }
  return {
    document: createProject({
      groups: [root, joint, tip],
      clips: [clip],
    }),
    clip,
  }
}

function sampleWorld(
  document: ProjectDocument,
  clipId: string,
  nodeId: string,
  frame: number,
): THREE.Matrix4 {
  const clip = document.clips.find((candidate) => candidate.id === clipId)!
  const tracks = resolveClipTracks(document, clip)
  const poses = sampleClipPose(tracks, frame)
  const node =
    document.parts.find((candidate) => candidate.id === nodeId) ??
    document.groups.find((candidate) => candidate.id === nodeId)!
  return createNodeWorldMatrix(node, document, poses)
}

function expectMatricesClose(actual: THREE.Matrix4, expected: THREE.Matrix4) {
  for (let index = 0; index < 16; index += 1) {
    expect(actual.elements[index]).toBeCloseTo(expected.elements[index], 8)
  }
}

describe('Rig and Pose control permissions (vxdf.9)', () => {
  it('defaults to Pose and exposes explicit Pose/Rig choices with reasons', () => {
    expect(DEFAULT_ANIMATION_EDIT_SUBMODE).toBe('pose')
    const poseMarkup = renderPanel({
      editSubmode: 'pose',
      switchBlockReason: 'Turn off Auto Key before switching to Rig.',
      autoKey: true,
    })
    expect(poseMarkup).toContain('data-animation-edit-submode="pose"')
    expect(poseMarkup).toContain('data-animation-edit-submode-choice="pose"')
    expect(poseMarkup).toContain('data-animation-edit-submode-choice="rig"')
    expect(poseMarkup).toMatch(
      /data-animation-edit-submode-choice="rig"[^>]*disabled=""/,
    )
    expect(poseMarkup).toContain('Turn off Auto Key before switching to Rig.')
    expect(poseMarkup).toContain('data-animation-edit-switch-reason=""')
    expect(poseMarkup).toContain('data-rig-pose-set-key=""')
    expect(poseMarkup).toMatch(/data-add-pivot=""[^>]*disabled=""/)
    expect(poseMarkup).toContain('Switch to Rig to edit the rig.')
  })

  it('disables Auto Key and keying in Rig with visible reasons', () => {
    const rigMarkup = renderPanel({
      editSubmode: 'rig',
      autoKey: false,
      actionReasons: {
        autoKey: 'Switch to Pose to enable Auto Key.',
        setKey: 'Switch to Pose to edit animation keys.',
        addPivot: null,
        setPivot: null,
        beginAttach: null,
        detach: 'Node is already at the scene root.',
      },
    })
    expect(rigMarkup).toContain('data-animation-edit-submode="rig"')
    expect(rigMarkup).toContain('data-animation-edit-submode-choice="rig"')
    expect(rigMarkup).toMatch(/data-rig-pose-auto-key=""[^>]*disabled=""/)
    expect(rigMarkup).toContain('Switch to Pose to enable Auto Key.')
    expect(rigMarkup).toMatch(/data-rig-pose-set-key=""[^>]*disabled=""/)
    expect(rigMarkup).toContain('Switch to Pose to edit animation keys.')
    expect(rigMarkup).toContain('data-rig-rig-action-reasons=""')
    expect(rigMarkup).toContain('Node is already at the scene root.')
  })

  it('offers a guarded branch reset and a summary before keying its staged rest pose', () => {
    const markup = renderPanel({
      onStageBranchReset: vi.fn(),
      onApplyBranchReset: vi.fn(),
      branchResetSummary: 'Reset Shoulder, Wrist at frame 4.',
      actionReasons: { resetBranch: null, setKey: null },
    })
    expect(markup).toContain('data-rig-pose-reset-branch=""')
    expect(markup).toContain('data-rig-branch-reset-summary=""')
    expect(markup).toContain('Reset Shoulder, Wrist at frame 4.')
    expect(markup).toContain('data-rig-pose-apply-branch-reset=""')
  })

  it('keeps Rig controls blocked in Pose and keying blocked in Rig at the policy layer', () => {
    const pose = policyBase({ submode: 'pose' })
    const rig = policyBase({ submode: 'rig' })

    for (const intent of [
      'rig-add-pivot',
      'rig-set-pivot',
      'rig-move-pivot',
      'rig-begin-attach',
      'rig-attach',
      'rig-detach',
      'rig-create-shared-rig',
      'rig-revise-shared-rig',
      'rig-clear-shared-rig',
    ] as const) {
      const decision = evaluateAnimationEditPolicy({
        ...pose,
        intent,
        target: { ...NODE, isTopLevelGroup: true },
      })
      expect(decision.allowed).toBe(false)
      if (!decision.allowed) {
        expect(decision.reason).toMatch(/Switch to Rig/)
      }
    }

    for (const intent of [
      'transform',
      'pose-preview',
      'pose-apply',
      'pose-capture',
      'pose-remove',
      'key-set',
      'key-move',
      'key-delete',
      'auto-key-enable',
      'bake-preview',
      'bake-commit',
    ] as const) {
      const decision = evaluateAnimationEditPolicy({
        ...rig,
        intent,
        target: NODE,
        stagedPreview: true,
      })
      expect(decision.allowed).toBe(false)
      if (!decision.allowed) {
        expect(decision.reason).toMatch(/Switch to Pose/)
      }
    }

    // Auto Key armed blocks Rig rest edits (the first failing example).
    const armed = evaluateAnimationEditPolicy({
      ...rig,
      intent: 'rig-move-pivot',
      target: NODE,
      autoKey: true,
    })
    expect(armed.allowed).toBe(false)
    if (!armed.allowed) {
      expect(armed.reason).toMatch(/Turn off Auto Key before editing the rig/)
    }
  })

  it('derives panel control reasons from the shared .18 policy', () => {
    const poseReasons = animationRigPanelActionReasons(
      policyBase(),
      NODE,
    )
    expect(poseReasons.addPivot).toBe('Switch to Rig to add a pivot.')
    expect(poseReasons.setKey).toBeNull()
    expect(poseReasons.autoKey).toBeNull()

    const rigReasons = animationRigPanelActionReasons(
      policyBase({ submode: 'rig' }),
      NODE,
    )
    expect(rigReasons.addPivot).toBeNull()
    expect(rigReasons.setKey).toMatch(/Switch to Pose to edit animation keys/)
    expect(rigReasons.autoKey).toMatch(/Switch to Pose to enable Auto Key/)
    expect(rigReasons.poseApply).toMatch(/Switch to Pose/)
  })

  it('renders target preview disabled with reasons in Rig while Cancel stays available', () => {
    const { document, clip } = chainFixture()
    const plan = planChainBake(document, 1, {
      clipId: clip.id,
      rootId: 'chain-root',
      jointId: 'chain-joint',
      tipId: 'chain-tip',
      startFrame: 0,
      endFrame: 1,
      target: { x: 1.5, y: 0.5, z: 0 },
      pole: { x: 0, y: 1, z: 0 },
      offset: { x: 0, y: 0, z: 0 },
    })
    const baseProps = {
      document,
      clip,
      frame: 0,
      selectedNodeId: 'chain-root',
      revision: 1,
      preview: plan,
      onPreview: vi.fn(),
      onCommit: vi.fn(),
    }
    const poseMarkup = renderToStaticMarkup(
      createElement(TwoBoneTargetPreview, {
        ...baseProps,
        disabled: false,
      }),
    )
    expect(poseMarkup).toContain('data-rig-target-preview-state="staged"')
    expect(poseMarkup).not.toMatch(
      /data-rig-target-preview-button=""[^>]*disabled=""/,
    )
    expect(poseMarkup).not.toMatch(
      /data-rig-target-commit=""[^>]*disabled=""/,
    )
    expect(poseMarkup).not.toMatch(/data-rig-target-cancel=""[^>]*disabled=""/)

    const rigMarkup = renderToStaticMarkup(
      createElement(TwoBoneTargetPreview, {
        ...baseProps,
        disabled: true,
        disabledReason: 'Switch to Pose to preview a target bake.',
        commitDisabledReason: 'Switch to Pose to commit a target bake.',
      }),
    )
    expect(rigMarkup).toMatch(
      /data-rig-target-preview-button=""[^>]*disabled=""/,
    )
    expect(rigMarkup).toContain('Switch to Pose to preview a target bake.')
    expect(rigMarkup).toMatch(/data-rig-target-commit=""[^>]*disabled=""/)
    expect(rigMarkup).toContain('Switch to Pose to commit a target bake.')
    expect(rigMarkup).toMatch(
      /data-rig-target-cancel=""(?![^>]*disabled)/,
    )
  })

  it('renders a visible timeline guard notice for blocked key controls', () => {
    expect(ANIMATION_TIMELINE_EDIT_SELECTORS.autoKey).toBe(
      '[data-animation-auto-key]',
    )
    expect(ANIMATION_TIMELINE_EDIT_SELECTORS.setKey).toBe(
      '[data-animation-set-key], [data-transport-key]',
    )
    const markup = renderToStaticMarkup(
      createElement(AnimationTimelineEditGuard, {
        reasons: {
          autoKey: 'Switch to Pose to enable Auto Key.',
          setKey: 'Switch to Pose to edit animation keys.',
        },
        notice:
          'Rig editing · Auto Key and animation key actions are unavailable.',
        onBlockedAction: vi.fn(),
        children: createElement(
          'button',
          { type: 'button', 'data-animation-auto-key': '' },
          'Auto Key',
        ),
      }),
    )
    expect(markup).toContain('data-animation-edit-guard-state="blocked"')
    expect(markup).toContain('data-animation-edit-guard-notice=""')
    expect(markup).toContain(
      'Rig editing · Auto Key and animation key actions are unavailable.',
    )
  })
})

describe('target-scoped timeline key permissions (vxdf.9)', () => {
  const cameraTarget = { kind: 'camera' as const, id: 'camera-hero' }
  const nodeTarget = { kind: 'node' as const, id: 'part-door' }

  function resolverFor(
    submode: 'pose' | 'rig',
    options: {
      readonly locked?: boolean
      readonly hidden?: boolean
      readonly cameraLocked?: boolean
    } = {},
  ) {
    return createAnimationTimelineKeyActionReasonResolver({
      evaluate: (intent, target) =>
        evaluateAnimationEditPolicy({
          ...policyBase({ submode }),
          intent,
          target,
        }),
      targetForNode: (nodeId) => ({
        kind: 'node',
        id: nodeId,
        locked: options.locked === true,
        hidden: options.hidden === true,
      }),
      isCameraLocked: () => options.cameraLocked === true,
    })
  }

  it('keeps camera key move/delete available in Rig while scoping node blocks to the key row', () => {
    const rig = resolverFor('rig')
    expect(rig('move', cameraTarget)).toBeNull()
    expect(rig('delete', cameraTarget)).toBeNull()
    expect(rig('move', nodeTarget)).toMatch(
      /Switch to Pose to edit animation keys/,
    )
    expect(rig('delete', nodeTarget)).toMatch(
      /Switch to Pose to edit animation keys/,
    )
    // No selected key target never blanket-blocks shared controls.
    expect(rig('move', null)).toBeNull()
    expect(rig('delete', null)).toBeNull()

    const rigLockedCamera = resolverFor('rig', { cameraLocked: true })
    expect(rigLockedCamera('move', cameraTarget)).toMatch(/Unlock the camera/)
    expect(rigLockedCamera('delete', cameraTarget)).toMatch(
      /Unlock the camera/,
    )
  })

  it('does not block node or camera key targets in Pose from another missing or locked selection', () => {
    const pose = resolverFor('pose')
    expect(pose('move', cameraTarget)).toBeNull()
    expect(pose('delete', cameraTarget)).toBeNull()
    expect(pose('move', nodeTarget)).toBeNull()
    expect(pose('delete', nodeTarget)).toBeNull()

    const hiddenNode = resolverFor('pose', { hidden: true })
    expect(hiddenNode('move', nodeTarget)).toMatch(/Hidden part/)
    expect(hiddenNode('delete', nodeTarget)).toMatch(/Hidden part/)
    const lockedNode = resolverFor('pose', { locked: true })
    expect(lockedNode('move', nodeTarget)).toMatch(/Locked branch/)
    expect(lockedNode('delete', nodeTarget)).toMatch(/Locked branch/)
  })

  it('resolves guard key reasons per key target and parses key frame target attributes', () => {
    const guardReasons: AnimationTimelineEditReasons = {
      autoKey: 'Switch to Pose to enable Auto Key.',
      setKey: 'Switch to Pose to edit animation keys.',
      deleteKey: null,
      moveKey: null,
    }
    const rig = resolverFor('rig')
    expect(
      resolveAnimationTimelineKeyActionReason('move', cameraTarget, {
        reasons: guardReasons,
        keyActionReason: rig,
      }),
    ).toBeNull()
    expect(
      resolveAnimationTimelineKeyActionReason('delete', cameraTarget, {
        reasons: guardReasons,
        keyActionReason: rig,
      }),
    ).toBeNull()
    expect(
      resolveAnimationTimelineKeyActionReason('delete', nodeTarget, {
        reasons: guardReasons,
        keyActionReason: rig,
      }),
    ).toMatch(/Switch to Pose to edit animation keys/)
    expect(
      resolveAnimationTimelineKeyActionReason('move', nodeTarget, {
        reasons: { moveKey: 'static fallback reason' },
      }),
    ).toBe('static fallback reason')

    expect(
      animationTimelineKeyTargetFromAttributes(
        'camera',
        '',
        'camera-hero',
      ),
    ).toEqual(cameraTarget)
    expect(
      animationTimelineKeyTargetFromAttributes('node', 'part-door', ''),
    ).toEqual(nodeTarget)
    expect(
      animationTimelineKeyTargetFromAttributes('node', '', 'camera-hero'),
    ).toBeNull()
  })

  it('routes selected camera and node key move/delete to the matching controller callbacks', () => {
    const { document, clip } = documentWithNodeAndCameraKeys()
    const onMoveKey = vi.fn()
    const onDeleteKey = vi.fn()
    const onMoveCameraKey = vi.fn()
    const onDeleteCameraKey = vi.fn()
    const props: AnimationTimelineProps = {
      document,
      activeClip: clip,
      selectedNodeId: null,
      selectedNodeName: null,
      selectedNodeEditable: false,
      selectedScale: null,
      frame: 0,
      playing: false,
      staged: false,
      autoKey: false,
      onToggleAutoKey: vi.fn(),
      onCreateClip: vi.fn(),
      onRenameClip: vi.fn(),
      onDeleteClip: vi.fn(),
      onSelectClip: vi.fn(),
      onSelectNode: vi.fn(),
      onScrub: vi.fn(),
      onTogglePlay: vi.fn(),
      onToggleLoop: vi.fn(),
      onCloseLoop: vi.fn(),
      vertexSnapEnabled: false,
      onToggleVertexSnap: vi.fn(),
      onSetLength: vi.fn(),
      onSetKey: vi.fn(),
      onMoveKey,
      onDeleteKey,
      selectedCameraId: 'camera-hero',
      selectedCameraName: 'Hero',
      selectedCameraLocked: false,
      onSelectCamera: vi.fn(),
      onSetCameraKey: vi.fn(),
      onMoveCameraKey,
      onDeleteCameraKey,
    }
    const controller = new AnimationTimelineController(props)
    const rig = resolverFor('rig')
    const guardReasons: AnimationTimelineEditReasons = {
      autoKey: 'Switch to Pose to enable Auto Key.',
      setKey: 'Switch to Pose to edit animation keys.',
    }

    // Rig: selected camera key stays editable and dispatches camera callbacks.
    controller.selectKey('camera', 'camera-hero', 0)
    controller.setDraft('moveTarget', '6')
    expect(
      resolveAnimationTimelineKeyActionReason('move', cameraTarget, {
        reasons: guardReasons,
        keyActionReason: rig,
      }),
    ).toBeNull()
    controller.moveSelectedKey()
    expect(onMoveCameraKey).toHaveBeenCalledWith('camera-hero', 0, 6)
    expect(onMoveKey).not.toHaveBeenCalled()
    expect(
      resolveAnimationTimelineKeyActionReason('delete', cameraTarget, {
        reasons: guardReasons,
        keyActionReason: rig,
      }),
    ).toBeNull()
    controller.deleteSelectedKey()
    expect(onDeleteCameraKey).toHaveBeenCalledWith('camera-hero', 6)
    expect(onDeleteKey).not.toHaveBeenCalled()

    // Pose with no selected node: a node row key still moves/deletes.
    const pose = resolverFor('pose')
    controller.selectKey('node', 'part-door', 0)
    controller.setDraft('moveTarget', '6')
    expect(
      resolveAnimationTimelineKeyActionReason('move', nodeTarget, {
        reasons: guardReasons,
        keyActionReason: pose,
      }),
    ).toBeNull()
    controller.moveSelectedKey()
    expect(onMoveKey).toHaveBeenCalledWith('part-door', 0, 6)
    controller.deleteSelectedKey()
    expect(onDeleteKey).toHaveBeenCalledWith('part-door', 6)

    // Rig: node row key remains blocked with the shared .18 reason.
    expect(
      resolveAnimationTimelineKeyActionReason('delete', nodeTarget, {
        reasons: guardReasons,
        keyActionReason: rig,
      }),
    ).toMatch(/Switch to Pose to edit animation keys/)
  })
})

describe('Animate workflow permissions and explicit resolution', () => {
  it('Auto Key works in Pose but is refused in Rig, with undo and redo', () => {
    const document = documentWithClip()
    const session = new EditorSession(document)
    const workspace = workspaceFor(document, session.revision)

    const rigEnable = evaluateAnimationEditPolicy({
      ...policyBase({ submode: 'rig' }),
      intent: 'auto-key-enable',
      target: NODE,
    })
    expect(rigEnable.allowed).toBe(false)
    if (!rigEnable.allowed) {
      expect(rigEnable.reason).toMatch(/Switch to Pose to enable Auto Key/)
    }

    const poseEnable = evaluateAnimationEditPolicy({
      ...policyBase(),
      intent: 'auto-key-enable',
      target: NODE,
    })
    expect(poseEnable.allowed).toBe(true)
    workspace.setAutoKey(true)
    const gesture = workspace.beginAutoKeyGesture('part-door')!
    workspace.stagePose('part-door', {
      position: { x: 9, y: 0, z: 0 },
      rotation: IDENTITY,
    })
    const outcome = workspace.endAutoKeyGesture(gesture.id)
    expect(outcome.status).toBe('commit')
    if (outcome.status !== 'commit') throw new Error('expected Auto Key commit')
    expect(
      session.apply(
        setKeyEdit(outcome.clipId, outcome.nodeId, {
          frame: outcome.frame,
          position: { ...outcome.pose.position },
          rotation: { ...outcome.pose.rotation },
        }),
      ),
    ).toBe(true)
    expect(
      session.document.clips[0].tracks[0].keys[0].position.x,
    ).toBe(9)
    expect(session.revision).toBe(1)

    expect(session.undo()).toBe(true)
    expect(
      session.document.clips[0].tracks[0].keys[0].position.x,
    ).toBe(1)
    expect(session.redo()).toBe(true)
    expect(
      session.document.clips[0].tracks[0].keys[0].position.x,
    ).toBe(9)
  })

  it('explicit key saves staged pose only in Pose; Rig refuses with a reason', () => {
    const document = documentWithClip()
    const session = new EditorSession(document)
    const workspace = workspaceFor(document, session.revision)
    const gesture = workspace.beginAutoKeyGesture('part-door')!
    workspace.stagePose('part-door', {
      position: { x: 7, y: 0, z: 0 },
      rotation: IDENTITY,
    })
    expect(workspace.endAutoKeyGesture(gesture.id).status).toBe('off')
    expect(workspace.getSnapshot().stagedNodeIds).toEqual(['part-door'])

    const rigKey = evaluateAnimationEditPolicy({
      ...policyBase({ submode: 'rig' }),
      intent: 'key-set',
      target: NODE,
    })
    expect(rigKey.allowed).toBe(false)
    if (!rigKey.allowed) {
      expect(rigKey.reason).toMatch(/Switch to Pose to edit animation keys/)
    }

    const poseKey = evaluateAnimationEditPolicy({
      ...policyBase(),
      intent: 'key-set',
      target: NODE,
    })
    expect(poseKey.allowed).toBe(true)
    const pose = workspace.poseForNode('part-door')!
    const frame = Math.round(workspace.getSnapshot().frame)
    expect(
      session.apply(
        setKeyEdit('clip-open', 'part-door', {
          frame,
          position: { ...pose.position },
          rotation: { ...pose.rotation },
        }),
      ),
    ).toBe(true)
    expect(
      session.document.clips[0].tracks[0].keys[0].position.x,
    ).toBe(7)
    expect(session.undo()).toBe(true)
    expect(
      session.document.clips[0].tracks[0].keys[0].position.x,
    ).toBe(1)
  })

  it('two-bone preview can be cancelled or committed explicitly in Pose', () => {
    const { document, clip } = chainFixture()
    const session = new EditorSession(document)
    const plan = planChainBake(document, session.revision, {
      clipId: clip.id,
      rootId: 'chain-root',
      jointId: 'chain-joint',
      tipId: 'chain-tip',
      startFrame: 0,
      endFrame: 1,
      target: { x: 1.5, y: 0.5, z: 0 },
      pole: { x: 0, y: 1, z: 0 },
      offset: { x: 0, y: 0, z: 0 },
    })
    expect(session.revision).toBe(0)
    expect(session.document.clips).toBe(document.clips)
    expect(
      evaluateAnimationEditPolicy({
        ...policyBase(),
        intent: 'bake-preview',
        target: NO_ANIMATION_TARGET,
      }).allowed,
    ).toBe(true)
    expect(
      evaluateAnimationEditPolicy({
        ...policyBase({ submode: 'rig' }),
        intent: 'bake-preview',
        target: NO_ANIMATION_TARGET,
      }).allowed,
    ).toBe(false)

    // Cancel is explicit: dropping the plan writes nothing.
    const chainPlan: typeof plan | null = null
    expect(chainPlan).toBeNull()
    expect(() =>
      session.apply(
        bakeTargetKeysEdit({ ...plan, cancelled: true }, session.revision),
      ),
    ).toThrow(/cancelled/)
    expect(session.revision).toBe(0)

    expect(
      evaluateAnimationEditPolicy({
        ...policyBase(),
        intent: 'bake-commit',
        target: NO_ANIMATION_TARGET,
        stagedPreview: true,
      }).allowed,
    ).toBe(true)
    expect(session.apply(bakeTargetKeysEdit(plan, session.revision))).toBe(true)
    expect(session.revision).toBe(1)
    expect(
      session.document.clips[0].tracks.some(
        (track) => track.nodeId === 'chain-root' && track.keys.length >= 2,
      ),
    ).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(document)
    expect(session.redo()).toBe(true)
    expect(
      session.document.clips[0].tracks.some(
        (track) => track.nodeId === 'chain-root' && track.keys.length >= 2,
      ),
    ).toBe(true)
  })

  it('switching to Rig or Model is blocked by staged edits/previews/tools until resolved', () => {
    const workspace = workspaceFor(documentWithClip())
    const pose = { submode: 'pose' as const }
    const poseContext: AnimationEditModeContext = {
      stagedPose: true,
      stagedPreview: true,
      pivotEnabled: true,
      attachPending: true,
      autoKey: true,
    }

    const toRig = reduceAnimationEditMode(
      pose,
      { type: 'select-submode', submode: 'rig' },
      poseContext,
    )
    expect(toRig.ok).toBe(false)
    if (!toRig.ok) {
      expect(toRig.reason).toMatch(/Add Keyframe.*save or discard/)
    }
    expect(animationAnimateExitBlockReason(poseContext)?.reason).toMatch(
      /Add Keyframe.*save or discard/,
    )

    // Explicit discard/cancel resolves staged pose and allows the switch.
    workspace.beginAutoKeyGesture('part-door')
    workspace.stagePose('part-door', {
      position: { x: 9, y: 0, z: 0 },
      rotation: IDENTITY,
    })
    workspace.cancelAutoKeyGesture()
    workspace.clearStaging()
    const noStaged = { ...poseContext, stagedPose: false }
    expect(
      reduceAnimationEditMode(
        pose,
        { type: 'select-submode', submode: 'rig' },
        noStaged,
      ).ok,
    ).toBe(false) // staged preview still needs explicit cancel
    expect(animationAnimateExitBlockReason(noStaged)?.blocker).toBe(
      'staged-preview',
    )

    const noPreview = { ...noStaged, stagedPreview: false }
    expect(animationAnimateExitBlockReason(noPreview)?.blocker).toBe(
      'pending-rig-tool',
    )
    expect(
      reduceAnimationEditMode(
        pose,
        { type: 'select-submode', submode: 'rig' },
        noPreview,
      ).ok,
    ).toBe(false)

    const noTools = { ...noPreview, pivotEnabled: false, attachPending: false }
    const armed = reduceAnimationEditMode(
      pose,
      { type: 'select-submode', submode: 'rig' },
      noTools,
    )
    expect(armed.ok).toBe(false)
    if (!armed.ok) {
      expect(armed.reason).toMatch(/Turn off Auto Key before switching to Rig/)
    }
    const disarmed = reduceAnimationEditMode(
      pose,
      { type: 'select-submode', submode: 'rig' },
      { ...noTools, autoKey: false },
    )
    expect(disarmed.ok).toBe(true)

    // Returning to Model refuses a staged pose, then succeeds after discard.
    const animateWorkspace = createInitialWorkspaceState()
    const toModelBlocked = reduceWorkspace(
      { ...animateWorkspace, workspace: 'animate' },
      { type: 'select-workspace', workspace: 'model' },
      { stagedPose: true },
    )
    expect(toModelBlocked.ok).toBe(false)
    const toModel = reduceWorkspace(
      { ...animateWorkspace, workspace: 'animate' },
      { type: 'select-workspace', workspace: 'model' },
      { stagedPose: false },
    )
    expect(toModel.ok).toBe(true)
    if (toModel.ok) {
      expect(toModel.state.workspace).toBe('model')
    }
    expect(
      reduceAnimationEditMode(
        { submode: 'rig' },
        { type: 'enter-animate' },
      ).state,
    ).toEqual({ submode: 'pose' })
  })

  it('attaches with motion preservation and keeps one undo/redo boundary', () => {
    const oldParent = createGroup({ id: 'old-parent', name: 'Old' })
    const newParent = createGroup({
      id: 'new-parent',
      name: 'New',
      transform: {
        ...createIdentityTransform(),
        position: { x: 2, y: 0.5, z: -1 },
        rotation: quat('y', Math.PI / 5),
      },
    })
    const part = createPart({
      id: 'part-arm',
      name: 'Arm',
      parentGroupId: oldParent.id,
      transform: {
        ...createIdentityTransform(),
        position: { x: 0.5, y: 0.2, z: 0 },
        pivot: { x: 0.2, y: 0, z: 0 },
      },
    })
    const clip: AnimationClip = {
      id: 'clip-arm',
      name: 'Arm swing',
      endFrame: 24,
      loop: false,
      tracks: [
        {
          nodeId: part.id,
          keys: [
            poseKey(0, { x: 0.5, y: 0.2, z: 0 }),
            poseKey(12, { x: 0.9, y: 0.4, z: 0.1 }, quat('z', 0.4)),
          ],
        },
      ],
    }
    const document = createProject({
      groups: [oldParent, newParent],
      parts: [part],
      clips: [clip],
    })
    const frames = [0, 6, 12]
    const before = frames.map((frame) =>
      sampleWorld(document, clip.id, part.id, frame),
    )

    const session = new EditorSession(document)
    expect(
      session.apply(
        attachNodeEdit(part.id, newParent.id, { preserveMotion: true }),
      ),
    ).toBe(true)
    const attached = session.document
    expect(attached.parts[0].parentGroupId).toBe(newParent.id)
    expect(attached.clips[0].tracks[0].keys[0].position.x).not.toBeCloseTo(
      clip.tracks[0].keys[0].position.x,
    )
    frames.forEach((frame, index) => {
      expectMatricesClose(
        sampleWorld(attached, clip.id, part.id, frame),
        before[index],
      )
    })

    // Undo restores the original rest hierarchy and keys; redo restores the attach.
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(document)
    expect(session.redo()).toBe(true)
    expect(session.document).toBe(attached)
    frames.forEach((frame, index) => {
      expectMatricesClose(
        sampleWorld(session.document, clip.id, part.id, frame),
        before[index],
      )
    })
  })

  it('wires App handlers and timeline surfaces through the shared mode decisions', () => {
    expect(appSource).toContain('createAnimationEditModeState')
    expect(appSource).toContain('reduceAnimationEditMode')
    expect(appSource).toContain("type: 'enter-animate'")
    expect(appSource).toContain("type: 'project-replaced'")
    expect(appSource).toContain('selectAnimationEditSubmode')
    expect(appSource).toContain('animationAnimateExitBlockReason')
    expect(appSource).toContain('animationRigPanelActionReasons')
    expect(appSource).toContain('editSubmode={animationEditSubmode}')
    expect(appSource).toContain('switchBlockReason={animationEditSwitchReason}')
    expect(appSource).toContain('onSelectEditSubmode={selectAnimationEditSubmode}')
    expect(appSource).toContain('actionReasons={animationPanelActionReasons}')
    expect(appSource).toContain('disabledReason={twoBoneDisabledReason}')
    expect(appSource).toContain('commitDisabledReason={twoBoneCommitDisabledReason}')
    expect(appSource).toContain('onSetKey={handleAnimationSetKey}')
    expect(appSource).toContain('onToggleAutoKey={handleAnimationToggleAutoKey}')
    expect(appSource).toContain('<AnimationTimelineEditGuard')
    expect(appSource).toContain('showNotice={false}')
    expect(appSource).toContain('notice={animationTimelineBlockNotice}')
    expect(appSource).toContain(
      'animationEditSubmode === \'pose\'',
    )
    expect(appSource).toContain('rigEditBlockReason(')
    expect(appSource).toContain('data-animation-edit-submode=')

    const handlerSnippets: Array<[string, string, RegExp]> = [
      ['handleTransformStart', 'const handleTransformStart', /evaluateAnimationPolicy\(\s*'transform'/],
      ['chooseTransformTool', 'const chooseTransformTool', /evaluateAnimationPolicy\(\s*'transform'/],
      ['handlePivotStart', 'const handlePivotStart', /evaluateAnimationPolicy\(\s*'rig-move-pivot'/],
      ['handleAddPivot', 'const handleAddPivot', /evaluateAnimationPolicy\(\s*'rig-add-pivot'/],
      ['toggleSetPivot', 'const toggleSetPivot', /evaluateAnimationPolicy\(\s*'rig-set-pivot'/],
      ['handleBeginAttach', 'const handleBeginAttach', /evaluateAnimationPolicy\(\s*'rig-begin-attach'/],
      ['attachSelectedNodeToGroup', 'const attachSelectedNodeToGroup', /evaluateAnimationPolicy\(\s*'rig-attach'/],
      ['handleDetach', 'const handleDetach', /evaluateAnimationPolicy\(\s*'rig-detach'/],
      ['handleCreateSharedRig', 'const handleCreateSharedRig', /evaluateAnimationPolicy\(\s*'rig-create-shared-rig'/],
      ['handleReviseSharedRig', 'const handleReviseSharedRig', /evaluateAnimationPolicy\(\s*'rig-revise-shared-rig'/],
      ['handleClearSharedRig', 'const handleClearSharedRig', /evaluateAnimationPolicy\(\s*'rig-clear-shared-rig'/],
      ['handleCaptureReusablePose', 'const handleCaptureReusablePose', /animationActionBlockReason\('pose-capture'\)/],
      ['handleRemoveReusablePose', 'const handleRemoveReusablePose', /animationActionBlockReason\('pose-remove'\)/],
      ['handleAnimationToggleAutoKey', 'const handleAnimationToggleAutoKey', /evaluateAnimationPolicy\(/],
      ['handleAnimationSetKey', 'const handleAnimationSetKey', /evaluateAnimationPolicy\(/],
      ['handleAnimationMoveKey', 'const handleAnimationMoveKey', /evaluateAnimationPolicy\(/],
      ['handleAnimationDeleteKey', 'const handleAnimationDeleteKey', /evaluateAnimationPolicy\(/],
    ]
    for (const [, start, pattern] of handlerSnippets) {
      const index = appSource.indexOf(start)
      expect(index, start).toBeGreaterThan(-1)
      expect(appSource.slice(index, index + 900)).toMatch(pattern)
    }

    // Pose cannot mutate rest hierarchy through Rig controls; Rig cannot write keys.
    const rigMarkup = renderPanel({
      editSubmode: 'rig',
      actionReasons: animationRigPanelActionReasons(
        policyBase({ submode: 'rig' }),
        NODE,
      ),
    })
    expect(rigMarkup).toMatch(/data-rig-pose-set-key=""[^>]*disabled=""/)
    const poseMarkup = renderPanel({
      editSubmode: 'pose',
      actionReasons: animationRigPanelActionReasons(policyBase(), NODE),
    })
    expect(poseMarkup).toMatch(/data-add-pivot=""[^>]*disabled=""/)
  })
})
