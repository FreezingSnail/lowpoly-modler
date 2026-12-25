import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { buildRigDisplay } from '../viewport/rigDisplayModel'
import {
  createRigDisplayBranchingCharacterDocument,
  createRigDisplayMechanicalArmDocument,
  createRigDisplayUnriggedDocument,
} from '../viewport/rigDisplayFixtures'
import { resolveRigViewportMasks } from '../viewport/rigViewport'
import RigTree from './RigTree'
import {
  buildRigTreeView,
  createRigTreeState,
  reconcileRigTreeState,
  reduceRigTreeState,
  type RigTreeState,
} from './rigTreeModel'

const appSource = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8')
const rigTreeSource = readFileSync(new URL('./RigTree.tsx', import.meta.url), 'utf8')

function apply(
  state: RigTreeState,
  ...actions: Parameters<typeof reduceRigTreeState>[1][]
): RigTreeState {
  return actions.reduce(reduceRigTreeState, state)
}

describe('rig hierarchy integration in App Animate workspace (vxdf.8)', () => {
  it('mounts one searchable RigTree in the Animate workspace and wires session state', () => {
    expect(appSource).toContain("import RigTree from './ui/RigTree'")
    expect(appSource).toContain('<RigTree')
    expect(appSource).toContain('model={rigDisplayModel}')
    expect(appSource).toContain('state={rigTreeDisplayState}')
    expect(appSource).toContain('onAction={handleRigTreeAction}')
    expect(appSource).toContain('onClearPrimaryTarget={handleClearRigPrimaryTarget}')
    expect(appSource).toContain('primaryTargetReason={selectedNodeRigReason}')
    expect(appSource).toContain('data-rig-primary-target=')
    expect(appSource).toContain('buildRigDisplay(document)')
    expect(appSource).toContain('buildRigTreeView(')
    expect(appSource).toContain('reconcileRigTreeState(')
    expect(appSource).toContain("type: 'project-replaced'")
    expect(appSource).toContain("SidebarJump target=\"[data-rig-tree]\"")
  })

  it('routes tree, viewport and timeline selection through the existing node state', () => {
    expect(appSource).toContain('rigTreeSelectionFromNodeSelection(')
    expect(appSource).toContain('nodeSelectionFromRigTreeSelection(')
    expect(appSource).toContain('applyRigTreeSelectionToEditor')
    expect(appSource).toContain('setSelectedGroupId(next.selectedGroupId)')
    expect(appSource).toContain('setSelectedPartIds([...next.selectedPartIds])')
    expect(appSource).toContain('handleSelectAnimationNode')
    expect(appSource).toContain('handleSelectRigJoint')
    // Selection actions never write keys/tracks or change the frame.
    const treeActionBody = appSource.slice(
      appSource.indexOf('const handleRigTreeAction'),
      appSource.indexOf('const handleToggleHidden'),
    )
    expect(treeActionBody).not.toContain('setKeyEdit')
    expect(treeActionBody).not.toContain('setFrame')
    expect(treeActionBody).not.toContain('animationWorkspace.scrub')
    // Selecting from timeline/viewport reveals ancestors without clearing parts filters.
    expect(appSource).toContain('revealNodeInPartsTree')
    expect(appSource).toContain('revealRigTreeSelectionAncestors(')
  })

  it('wires .17 masks/locks/isolation to Viewport through resolveRigViewportMasks', () => {
    expect(appSource).toContain('resolveRigViewportMasks({')
    for (const prop of [
      'rigHiddenJointIds={rigViewportMasks.hiddenJointIds}',
      'rigHiddenSegmentIds={rigViewportMasks.hiddenSegmentIds}',
      'rigVisibleJointIds={rigViewportMasks.visibleJointIds}',
      'rigIsolatedJointId={rigViewportIsolatedJointId}',
      'rigLockedJointIds={rigViewportMasks.lockedJointIds}',
      'rigLockedSegmentIds={rigViewportMasks.lockedSegmentIds}',
      'onSelectRigJoint={handleSelectRigJoint}',
    ]) {
      expect(appSource).toContain(prop)
    }
    expect(appSource).toContain('effectiveHiddenPartIds')
    expect(appSource).toContain('baseHiddenPartIds={effectiveHiddenPartIds}')
    expect(appSource).toContain('hiddenPartIds={live.propertyHiddenPartIds}')
  })

  it('enforces rig branch locks on drag and key paths with .18 policy', () => {
    expect(appSource).toContain("import {\n  evaluateAnimationEditPolicy,")
    expect(appSource).toContain("evaluateAnimationPolicy(\n        'key-set'")
    expect(appSource).toContain("evaluateAnimationPolicy(\n        'key-move'")
    expect(appSource).toContain("evaluateAnimationPolicy(\n        'key-delete'")
    expect(appSource).toContain("evaluateAnimationPolicy(\n        'transform'")
    expect(appSource).toContain('rigTargetLocked(partId)')
    expect(appSource).toContain('rigTargetHidden(nodeId)')
    expect(appSource).toContain('cannot be manipulated or keyed')
    expect(appSource).toContain('rigTargetEditBlockReason(')
    expect(appSource).toContain('rigEditBlockReason(intent,')
    expect(appSource).toContain("'pose-preview'")
    expect(appSource).toContain("'pose-mirror-preview'")
    expect(appSource).toContain("rigEditBlockReason('pose-apply'")
    expect(appSource).toContain("'bake-preview'")
    expect(appSource).toContain("'bake-commit'")
    expect(appSource).toContain('plan.affectedNodeIds')
  })

  it('reveals the selected timeline row without changing the frame', () => {
    expect(appSource).toContain('revealTimelineRowForNode(')
    expect(appSource).toContain(
      'revealTimelineRowForNode(window.document, timelineRevealNodeId)',
    )
    const revealBody = appSource.slice(
      appSource.indexOf('const timelineRevealNodeId'),
      appSource.indexOf('const vertexSnapActive'),
    )
    expect(revealBody).toContain('revealTimelineRowForNode')
    expect(revealBody).not.toContain('setFrame')
    expect(revealBody).not.toContain('scrub')
    expect(revealBody).not.toContain('setKeyEdit')
  })
})

describe('mask translation from .17 tree resolution into .7 viewport masks', () => {
  it('keeps control hide/lock/isolation and mesh branches independent', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    let state = apply(
      createRigTreeState(),
      { type: 'hide-branch', mask: 'controls', nodeId: 'character-elbow-left' },
      { type: 'set-locked', mask: 'controls', nodeId: 'character-shoulder-right', locked: true },
      { type: 'hide-branch', mask: 'mesh', nodeId: 'character-elbow-left' },
      { type: 'isolate', mask: 'controls', nodeId: 'character-spine' },
    )
    const view = buildRigTreeView(model, state, { document })
    const masks = resolveRigViewportMasks({
      document,
      model,
      hiddenPartIds: new Set(),
      lockedPartIds: new Set(),
      hiddenJointIds: view.masks.controls.hiddenIds,
      isolatedJointId: view.masks.controls.isolationRootId,
      lockedJointIds: view.masks.controls.lockedIds,
    })
    expect(masks.hiddenJointIds).toEqual(
      expect.arrayContaining([
        'character-elbow-left',
        'character-hand-left',
        'character-shoulder-right',
      ]),
    )
    expect(masks.lockedJointIds).toEqual(
      expect.arrayContaining([
        'character-shoulder-right',
        'character-elbow-right',
        'character-hand-right',
        'character-hand-mesh-right',
      ]),
    )
    expect(masks.visibleJointIds).toEqual(
      expect.arrayContaining(['character-spine', 'character-shoulder-left']),
    )
    // Mesh mask hidden ids stay on the mesh mask; control resolution is unchanged.
    expect(view.masks.mesh.hiddenIds.has('character-forearm-left')).toBe(true)
    expect(view.masks.mesh.hiddenIds.has('character-shoulder-right')).toBe(false)
    expect(view.masks.controls.hiddenIds.has('character-forearm-left')).toBe(false)
    expect(view.masks.mesh.lockedIds.has('character-shoulder-right')).toBe(false)

    const restored = reduceRigTreeState(state, {
      type: 'restore-isolation',
      mask: 'controls',
    })
    const restoredView = buildRigTreeView(model, restored, { document })
    expect(restoredView.masks.controls.isolationRootId).toBeNull()
    expect(restoredView.masks.controls.hiddenIds.has('character-elbow-left')).toBe(true)
    expect(restoredView.masks.controls.hiddenIds.has('character-hips')).toBe(false)
    expect(restoredView.masks.controls.lockedIds.has('character-shoulder-right')).toBe(true)
  })

  it('prunes stale ids on reconciliation and resets session masks on project replacement', () => {
    const document = createRigDisplayMechanicalArmDocument()
    let state = apply(
      createRigTreeState(),
      { type: 'set-search', term: 'wrist' },
      { type: 'set-collapsed', nodeId: 'arm-elbow', collapsed: true },
      { type: 'hide-branch', mask: 'controls', nodeId: 'arm-wrist' },
      { type: 'set-locked', mask: 'controls', nodeId: 'arm-elbow', locked: true },
      {
        type: 'create-collection',
        mask: 'mesh',
        name: 'Grip',
        nodeIds: ['arm-gripper-upper', 'arm-missing'],
      },
      { type: 'isolate', mask: 'controls', nodeId: 'arm-elbow' },
      { type: 'select-node', nodeId: 'arm-wrist' },
    )
    const broken = {
      ...document,
      parts: document.parts.filter((part) => part.id !== 'arm-gripper-upper'),
    }
    const brokenModel = buildRigDisplay(broken)
    const reconciled = reconcileRigTreeState(brokenModel, state, { document: broken })
    expect(reconciled.masks.mesh.collections[0]?.nodeIds).toEqual([])
    expect(reconciled.searchTerm).toBe('wrist')
    expect(reconciled.collapsedIds.has('arm-elbow')).toBe(true)
    expect(reconciled.masks.controls.lockedIds.has('arm-elbow')).toBe(true)
    expect(reconciled.masks.controls.isolationNodeIds).toEqual(['arm-elbow'])

    const replaced = reduceRigTreeState(reconciled, { type: 'project-replaced' })
    expect(replaced).toEqual(createRigTreeState())
  })

  it('renders unrigged parts as mesh roots without fabricated controls', () => {
    const document = createRigDisplayUnriggedDocument()
    const model = buildRigDisplay(document)
    const view = buildRigTreeView(model, createRigTreeState(), { document })
    expect(view.masks.controls.nodeIds).toEqual([])
    expect(view.rows.map((row) => row.id)).toEqual(['prop-block-a', 'prop-block-b'])
  })
})

describe('RigTree active target, associated geometry and clear control', () => {
  it('shows target path, associated geometry, hidden/locked notes and clear action', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    const state = apply(
      createRigTreeState(),
      { type: 'select-node', nodeId: 'character-shoulder-left' },
      { type: 'hide-branch', mask: 'controls', nodeId: 'character-shoulder-left' },
      { type: 'set-locked', mask: 'controls', nodeId: 'character-shoulder-left', locked: true },
    )
    const onClear = vi.fn()
    const markup = renderToStaticMarkup(
      createElement(RigTree, {
        model,
        document,
        state,
        onClearPrimaryTarget: onClear,
        primaryTargetReason: 'Locked branch · unlock it before transforming or keying.',
      }),
    )
    expect(markup).toContain('data-rig-primary-target-id="character-shoulder-left"')
    expect(markup).toContain('data-rig-primary-target-path="Character Rig &gt; Hips &gt; Spine &gt; Left Shoulder"')
    expect(markup).toContain('data-rig-associated-geometry="character-pad-left"')
    expect(markup).toContain('Geometry: Left Shoulder Pad')
    expect(markup).toContain('data-rig-hidden-selection-note=""')
    expect(markup).toContain('data-rig-locked-selection-note=""')
    expect(markup).toContain('Locked branch · unlock it before transforming or keying.')
    expect(markup).toContain('data-rig-clear-primary-target=""')
    expect(markup).toContain('aria-label="Clear primary target"')
    expect(onClear).not.toHaveBeenCalled()
    expect(rigTreeSource).toContain('rigTargetAssociatedGeometry')
    expect(rigTreeSource).toContain('scrollIntoView')
  })

  it('renders shared-rig diagnostics, repeated names and multiple roots accessibly', () => {
    const start = createRigDisplayBranchingCharacterDocument()
    const broken = {
      ...start,
      groups: start.groups.filter((group) => group.id !== 'character-hand-left'),
    }
    const model = buildRigDisplay(broken)
    const markup = renderToStaticMarkup(
      createElement(RigTree, {
        model,
        document: broken,
        state: createRigTreeState(),
      }),
    )
    expect(markup).toContain('data-rig-diagnostics=""')
    expect(markup).toContain('data-rig-diagnostic-kind=')
    // Missing joint id is not rendered; other roots stay reachable.
    expect(markup).not.toContain('data-rig-row-id="character-hand-left"')

    const { project: animationDocument } = {
      project: {
        ...createRigDisplayUnriggedDocument(),
      },
    }
    const looseModel = buildRigDisplay(animationDocument)
    const looseMarkup = renderToStaticMarkup(
      createElement(RigTree, {
        model: looseModel,
        document: animationDocument,
        state: createRigTreeState(),
      }),
    )
    expect(looseMarkup.match(/aria-level="1"/g)?.length).toBe(2)
  })
})
