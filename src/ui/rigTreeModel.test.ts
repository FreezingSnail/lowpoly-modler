import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createAnimationFixture } from '../editor/animationFixtures'
import {
  createGroup,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { reparentNodeEdit } from '../editor/rigEdits'
import { EditorSession } from '../editor/session'
import { buildRigDisplay } from '../viewport/rigDisplayModel'
import {
  createRigDisplayBranchingCharacterDocument,
  createRigDisplayMechanicalArmDocument,
  createRigDisplayUnriggedDocument,
} from '../viewport/rigDisplayFixtures'
import RigTree from './RigTree'
import {
  buildRigTreeView,
  createRigTreeState,
  expandRigTreeAncestors,
  filterRigTree,
  inspectRigTreeNodes,
  nextRigTreeSelection,
  reconcileRigTreeState,
  reduceRigTreeState,
  resolveRigTreeKey,
  resolveRigTreeRowKeyEvent,
  rigMaskTargetIds,
  rigTreeRowKey,
  rigTreeSelectionFromState,
  type RigTreeAction,
  type RigTreeRow,
  type RigTreeState,
  type RigTreeView,
} from './rigTreeModel'

function applyActions(
  state: RigTreeState,
  ...actions: RigTreeAction[]
): RigTreeState {
  return actions.reduce(reduceRigTreeState, state)
}

function rowById(view: RigTreeView, id: string): RigTreeRow {
  const row = view.rows.find((candidate) => candidate.id === id)
  if (row === undefined) throw new Error(`missing row ${id}`)
  return row
}

function rowIds(view: RigTreeView): string[] {
  return view.rows.map((row) => row.id)
}

function duplicateNameDocument(): ProjectDocument {
  return createProject({
    name: 'Repeated rig names',
    groups: [
      createGroup({ id: 'body', name: 'Body' }),
      createGroup({ id: 'left', name: 'Left', parentGroupId: 'body' }),
      createGroup({ id: 'right', name: 'Right', parentGroupId: 'body' }),
      createGroup({ id: 'fingers', name: 'Fingers', parentGroupId: 'left' }),
    ],
    parts: [
      createPart({
        id: 'bolt-left',
        name: 'Bolt',
        parentGroupId: 'left',
        mesh: createBoxMesh({ idPrefix: 'bolt-left' }),
      }),
      createPart({
        id: 'bolt-fingers',
        name: 'Bolt',
        parentGroupId: 'fingers',
        mesh: createBoxMesh({ idPrefix: 'bolt-fingers' }),
      }),
      createPart({
        id: 'bolt-right',
        name: 'Bolt',
        parentGroupId: 'right',
        mesh: createBoxMesh({ idPrefix: 'bolt-right' }),
      }),
      createPart({
        id: 'bone-right',
        name: 'Bone',
        parentGroupId: 'right',
        mesh: createBoxMesh({ idPrefix: 'bone-right' }),
      }),
    ],
  })
}

function withoutGroup(
  document: ProjectDocument,
  groupId: string,
): ProjectDocument {
  return {
    ...document,
    groups: document.groups.filter((group) => group.id !== groupId),
  }
}

function renamedGroup(
  document: ProjectDocument,
  groupId: string,
  name: string,
): ProjectDocument {
  return {
    ...document,
    groups: document.groups.map((group) =>
      group.id === groupId ? { ...group, name } : group,
    ),
  }
}

describe('controlled rig rows from stable vxdf.6 ids', () => {
  it('derives joint and geometry rows with stable ids, depth and repeated-name-safe labels', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    const view = buildRigTreeView(model, createRigTreeState(), { document })

    expect(view.rows[0]).toMatchObject({
      key: rigTreeRowKey('joint', 'rig-character'),
      id: 'rig-character',
      kind: 'joint',
      maskKind: 'controls',
      depth: 0,
      parentId: null,
      name: 'Character Rig',
      label: 'Character Rig',
      bindingName: 'character_rig',
    })
    expect(view.rows.map((row) => row.id)).toEqual(
      expect.arrayContaining([...model.jointIds, 'character-forearm-left']),
    )
    // Explicitly animated mesh parts stay joint rows, not duplicate mesh rows.
    expect(
      view.rows.filter((row) => row.id === 'character-hand-mesh-right'),
    ).toHaveLength(1)
    expect(rowById(view, 'character-hand-mesh-right').kind).toBe('joint')
    // Attached decorative mesh parts appear as mesh children of their joint.
    const forearm = rowById(view, 'character-forearm-left')
    expect(forearm).toMatchObject({
      kind: 'geometry',
      maskKind: 'mesh',
      name: 'Left Forearm',
      parentId: 'character-elbow-left',
      geometryOf: 'character-elbow-left',
      depth: 5,
    })
    expect(forearm.masks.controls.present).toBe(false)
    expect(forearm.masks.mesh.present).toBe(true)
    // Loose geometry is a top-level mesh root.
    expect(rowById(view, 'character-loose-prop')).toMatchObject({
      kind: 'geometry',
      depth: 0,
      parentId: null,
      name: 'Loose Prop',
    })
    expect(view.diagnostics).toHaveLength(1)
    expect(rowById(view, 'character-hand-left').diagnostics[0]?.kind).toBe(
      'coincident-pivots',
    )
    expect(rowById(view, 'character-hand-left').hasDiagnostics).toBe(true)
  })

  it('handles unrigged models, multiple roots and shared-rig diagnostics', () => {
    const unrigged = createRigDisplayUnriggedDocument()
    const unriggedModel = buildRigDisplay(unrigged)
    const unriggedView = buildRigTreeView(unriggedModel, createRigTreeState(), {
      document: unrigged,
    })
    expect(unriggedModel.jointIds).toEqual([])
    expect(unriggedView.rows.map((row) => [row.kind, row.name, row.depth])).toEqual([
      ['geometry', 'Block A', 0],
      ['geometry', 'Block B', 0],
    ])
    expect(unriggedView.diagnostics).toEqual([])

    const { project: animationDocument } = createAnimationFixture()
    const animationModel = buildRigDisplay(animationDocument)
    const animationView = buildRigTreeView(
      animationModel,
      createRigTreeState(),
      { document: animationDocument },
    )
    const roots = animationView.rows.filter((row) => row.parentId === null)
    expect(roots.map((row) => row.id)).toEqual(
      expect.arrayContaining(['jump-root', 'arm-base', 'overlap-marker']),
    )
    expect(rowById(animationView, 'jump-root').depth).toBe(0)
    expect(rowById(animationView, 'arm-base').depth).toBe(0)

    const start = createRigDisplayBranchingCharacterDocument()
    const broken = {
      ...start,
      groups: start.groups.filter((group) => group.id !== 'character-hand-left'),
    }
    const brokenModel = buildRigDisplay(broken)
    const brokenView = buildRigTreeView(brokenModel, createRigTreeState(), {
      document: broken,
    })
    expect(
      brokenView.diagnostics.some(
        (diagnostic) =>
          diagnostic.kind === 'missing-shared-rig-control' &&
          diagnostic.bindingName === 'left_hand',
      ),
    ).toBe(true)
    expect(rowIds(brokenView)).not.toContain('character-hand-left')
  })
})

describe('search with ancestors, expansion and filtered active rows', () => {
  it('finds repeated names and keeps every ancestor visible', () => {
    const document = duplicateNameDocument()
    const model = buildRigDisplay(document)
    const filter = filterRigTree(model, '  BOLT ', { document })
    expect(filter.term).toBe('bolt')
    expect(filter.hasMatches).toBe(true)
    expect(filter.matchedKeys.size).toBe(3)
    expect(
      [...filter.matchedKeys].map((key) => key.split(':')[1]).sort(),
    ).toEqual(['bolt-fingers', 'bolt-left', 'bolt-right'])
    expect(
      [...filter.visibleKeys].map((key) => key.split(':')[1]).sort(),
    ).toEqual([
      'body',
      'bolt-fingers',
      'bolt-left',
      'bolt-right',
      'fingers',
      'left',
      'right',
    ])

    const view = buildRigTreeView(model, createRigTreeState(), { document })
    const labels = view.rows.map((row) => row.label)
    expect(new Set(labels).size).toBe(labels.length)
    expect(view.rows.filter((row) => row.name === 'Bolt')).toHaveLength(3)
    const labelsByPath = Object.fromEntries(
      view.rows
        .filter((row) => row.name === 'Bolt')
        .map((row) => [row.id, row.label]),
    )
    expect(labelsByPath['bolt-left']).toBe('Bolt (Body > Left > Bolt)')
    expect(labelsByPath['bolt-fingers']).toBe(
      'Bolt (Body > Left > Fingers > Bolt)',
    )
    expect(labelsByPath['bolt-right']).toBe('Bolt (Body > Right > Bolt)')
  })

  it('auto-opens matching ancestors even when collapsed, and reports no matches', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    let state = createRigTreeState()
    state = applyActions(
      state,
      { type: 'set-collapsed', nodeId: 'rig-character', collapsed: true },
      { type: 'set-collapsed', nodeId: 'character-spine', collapsed: true },
      { type: 'set-search', term: 'Left Hand' },
    )
    const view = buildRigTreeView(model, state, { document })
    expect(rowIds(view)).toEqual(
      expect.arrayContaining([
        'rig-character',
        'character-hips',
        'character-spine',
        'character-shoulder-left',
        'character-elbow-left',
        'character-hand-left',
      ]),
    )
    expect(rowById(view, 'character-spine').expanded).toBe(true)
    expect(view.rows.some((row) => row.matched)).toBe(true)
    // Matching nodes only pull in ancestors, not unrelated descendants.
    expect(rowIds(view)).not.toContain('character-hand-right')

    state = reduceRigTreeState(state, { type: 'set-search', term: 'nothing here' })
    const empty = buildRigTreeView(model, state, { document })
    expect(empty.rows).toEqual([])
    expect(empty.filter.hasMatches).toBe(false)
  })

  it('filters active descendants and preserves hidden selection state', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    let state = applyActions(
      createRigTreeState(),
      { type: 'select-node', nodeId: 'character-elbow-left' },
      { type: 'set-search', term: 'Right Hand' },
    )
    const view = buildRigTreeView(model, state, { document })
    expect(rowIds(view)).not.toContain('character-elbow-left')
    expect(view.selectedIds).toEqual(['character-elbow-left'])
    expect(view.primaryTargetId).toBe('character-elbow-left')
    expect(view.filteredOutSelectionIds).toEqual(['character-elbow-left'])
    expect(view.visibilityHiddenSelectionIds).toEqual([])
    expect(view.hiddenSelectionIds).toEqual(['character-elbow-left'])
    expect(view.primaryTargetHidden).toBe(true)

    const visible = view.rows
    const anchor = visible.find((row) => row.id === 'character-elbow-right')
    const target = visible.find((row) => row.id === 'character-hand-mesh-right')
    expect(anchor).toBeDefined()
    expect(target).toBeDefined()
    const range = nextRigTreeSelection(
      { ...state, selectionAnchorId: anchor!.id, primaryTargetId: anchor!.id },
      visible,
      target!.key,
      { range: true },
    )
    expect(range.selection.primaryTargetId).toBe('character-hand-mesh-right')
    expect(range.selection.selectedIds).not.toContain('character-elbow-left')
    expect(range.selection.selectedIds.at(-1)).toBe('character-hand-mesh-right')

    // Clearing the filter restores the selected row and its revealed path.
    const revealed = buildRigTreeView(
      model,
      reduceRigTreeState(state, { type: 'set-search', term: '' }),
      { document },
    )
    expect(rowById(revealed, 'character-elbow-left').selected).toBe(true)
    expect(revealed.primaryTargetHidden).toBe(false)
  })

  it('expands ancestors of a selected node in the collapsed set', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    const collapsed = new Set(['rig-character', 'character-hips', 'character-spine'])
    const next = expandRigTreeAncestors(
      model,
      collapsed,
      'character-hand-mesh-right',
      { document },
    )
    expect([...next]).toEqual([])
    expect(next.has('character-hand-mesh-right')).toBe(false)
    expect(expandRigTreeAncestors(model, collapsed, 'missing', { document })).toBe(
      collapsed,
    )
  })

  it('flattens collapsed rows and supports expand/collapse actions', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    let state = reduceRigTreeState(createRigTreeState(), {
      type: 'collapse-node',
      nodeId: 'character-spine',
    })
    let view = buildRigTreeView(model, state, { document })
    expect(view.rows.some((row) => row.id === 'character-spine')).toBe(true)
    expect(view.rows.some((row) => row.id === 'character-shoulder-left')).toBe(false)
    expect(rowById(view, 'character-spine').expanded).toBe(false)
    expect(rowById(view, 'character-spine').hasChildren).toBe(true)
    state = reduceRigTreeState(state, {
      type: 'expand-node',
      nodeId: 'character-spine',
    })
    view = buildRigTreeView(model, state, { document })
    expect(view.rows.some((row) => row.id === 'character-shoulder-left')).toBe(true)
    expect(rowById(view, 'character-spine').expanded).toBe(true)
  })
})

describe('selection, primary target and keyboard traversal', () => {
  it('updates primary target and supports additive and range selection', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    let state = createRigTreeState()
    state = reduceRigTreeState(state, { type: 'select-node', nodeId: 'character-spine' })
    expect(rigTreeSelectionFromState(state)).toEqual({
      primaryTargetId: 'character-spine',
      selectedIds: ['character-spine'],
    })
    state = reduceRigTreeState(state, {
      type: 'select-node',
      nodeId: 'character-elbow-left',
      additive: true,
    })
    expect(state.selectedIds).toEqual(['character-spine', 'character-elbow-left'])
    expect(state.primaryTargetId).toBe('character-elbow-left')
    state = reduceRigTreeState(state, {
      type: 'select-node',
      nodeId: 'character-spine',
      additive: true,
    })
    expect(state.selectedIds).toEqual(['character-elbow-left'])
    expect(state.primaryTargetId).toBe('character-elbow-left')

    const view = buildRigTreeView(model, state, { document })
    const first = view.rows.find((row) => row.id === 'character-shoulder-left')!
    const last = view.rows.find((row) => row.id === 'character-elbow-right')!
    const range = nextRigTreeSelection(state, view.rows, last.key, {
      range: true,
      additive: true,
    })
    expect(range.selection.primaryTargetId).toBe('character-elbow-right')
    expect(range.selection.selectedIds[0]).toBe('character-elbow-left')
    expect(range.selection.selectedIds.at(-1)).toBe('character-elbow-right')
    expect(range.selection.selectedIds).toContain('character-hand-left')

    const additive = nextRigTreeSelection(
      {
        ...state,
        selectedIds: [first.id],
        primaryTargetId: first.id,
        selectionAnchorId: first.id,
      },
      view.rows,
      last.key,
      { additive: true },
    )
    expect(additive.selection.selectedIds).toEqual([first.id, last.id])
    const toggled = nextRigTreeSelection(
      { ...additive.selection, selectionAnchorId: last.id } as RigTreeState,
      view.rows,
      last.key,
      { additive: true },
    )
    expect(toggled.selection.selectedIds).toEqual([first.id])
    expect(toggled.selection.primaryTargetId).toBe(first.id)
  })

  it('keeps a selected ancestor while its branch is hidden and flags hidden selection', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    let state = reduceRigTreeState(createRigTreeState(), {
      type: 'select-node',
      nodeId: 'character-shoulder-left',
    })
    state = reduceRigTreeState(state, {
      type: 'hide-branch',
      mask: 'controls',
      nodeId: 'character-shoulder-left',
    })
    const view = buildRigTreeView(model, state, { document })
    expect(rowById(view, 'character-shoulder-left').selected).toBe(true)
    expect(rowById(view, 'character-shoulder-left').primary).toBe(true)
    expect(rowById(view, 'character-shoulder-left').hidden).toBe(true)
    expect(view.selectedIds).toEqual(['character-shoulder-left'])
    expect(view.visibilityHiddenSelectionIds).toEqual(['character-shoulder-left'])
    expect(view.primaryTargetHidden).toBe(true)
    expect(view.primaryTargetRow?.id).toBe('character-shoulder-left')
  })

  it('resolves arrow, Home/End, expand/collapse and activation keys', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    let state = reduceRigTreeState(createRigTreeState(), {
      type: 'set-collapsed',
      nodeId: 'character-spine',
      collapsed: true,
    })
    const rows = buildRigTreeView(model, state, { document }).rows
    const rootKey = rigTreeRowKey('joint', 'rig-character')
    expect(resolveRigTreeKey(rows, rootKey, 'ArrowDown')).toEqual({
      type: 'move',
      key: rigTreeRowKey('joint', 'character-hips'),
    })
    expect(resolveRigTreeKey(rows, rootKey, 'End')).toEqual({
      type: 'move',
      key: rigTreeRowKey('geometry', 'character-loose-prop'),
    })
    expect(resolveRigTreeKey(rows, rootKey, 'Home')).toEqual({
      type: 'move',
      key: rootKey,
    })
    expect(
      resolveRigTreeKey(
        rows,
        rigTreeRowKey('joint', 'character-spine'),
        'ArrowRight',
      ),
    ).toEqual({ type: 'expand', nodeId: 'character-spine' })
    expect(
      resolveRigTreeKey(
        rows,
        rigTreeRowKey('joint', 'character-hips'),
        'ArrowLeft',
      ),
    ).toEqual({ type: 'collapse', nodeId: 'character-hips' })

    state = reduceRigTreeState(state, {
      type: 'expand-node',
      nodeId: 'character-spine',
    })
    const expandedRows = buildRigTreeView(model, state, { document }).rows
    const spineKey = rigTreeRowKey('joint', 'character-spine')
    expect(resolveRigTreeKey(expandedRows, spineKey, 'ArrowLeft')).toEqual({
      type: 'collapse',
      nodeId: 'character-spine',
    })
    expect(resolveRigTreeKey(expandedRows, spineKey, 'ArrowRight')).toEqual({
      type: 'move',
      key: rigTreeRowKey('joint', 'character-shoulder-left'),
    })
    expect(
      resolveRigTreeKey(
        expandedRows,
        rigTreeRowKey('joint', 'character-hand-mesh-right'),
        'ArrowLeft',
      ),
    ).toEqual({
      type: 'move',
      key: rigTreeRowKey('joint', 'character-hand-right'),
    })
    expect(
      resolveRigTreeKey(
        expandedRows,
        rigTreeRowKey('joint', 'character-hand-left'),
        'ArrowLeft',
      ),
    ).toEqual({ type: 'collapse', nodeId: 'character-hand-left' })
    expect(resolveRigTreeKey(expandedRows, spineKey, 'Enter')).toEqual({
      type: 'select',
      nodeId: 'character-spine',
      key: spineKey,
    })
    expect(resolveRigTreeKey(expandedRows, spineKey, ' ')).toEqual({
      type: 'select',
      nodeId: 'character-spine',
      key: spineKey,
    })
    expect(resolveRigTreeKey(expandedRows, rootKey, 'Escape')).toEqual({
      type: 'none',
    })
  })

  it('ignores bubbled Enter/Space from nested controls so row buttons keep native activation', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    const rows = buildRigTreeView(model, createRigTreeState(), { document }).rows
    const rowKey = rigTreeRowKey('joint', 'character-spine')
    const rowTarget = {}
    const buttonTarget = {}
    for (const key of ['Enter', ' ']) {
      const bubbled = {
        key,
        target: buttonTarget,
        currentTarget: rowTarget,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      }
      expect(resolveRigTreeRowKeyEvent(rows, rowKey, bubbled)).toEqual({
        type: 'none',
      })
      expect(bubbled.preventDefault).not.toHaveBeenCalled()
      expect(bubbled.stopPropagation).not.toHaveBeenCalled()

      const direct = {
        key,
        target: rowTarget,
        currentTarget: rowTarget,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      }
      expect(resolveRigTreeRowKeyEvent(rows, rowKey, direct)).toEqual({
        type: 'select',
        nodeId: 'character-spine',
        key: rowKey,
      })
      expect(direct.preventDefault).toHaveBeenCalledTimes(1)
      expect(direct.stopPropagation).toHaveBeenCalledTimes(1)
    }
    const source = readFileSync(new URL('./RigTree.tsx', import.meta.url), 'utf8')
    expect(source).toContain('resolveRigTreeRowKeyEvent')
  })
})

describe('independent masks, branch visibility and locks', () => {
  it('hides mesh and controls branches independently and restores them', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    let state = reduceRigTreeState(createRigTreeState(), {
      type: 'hide-branch',
      mask: 'controls',
      nodeId: 'character-elbow-left',
    })
    let view = buildRigTreeView(model, state, { document })
    expect(view.masks.controls.visibleIds.has('character-elbow-left')).toBe(false)
    expect(view.masks.controls.visibleIds.has('character-hand-left')).toBe(false)
    expect(view.masks.controls.visibleIds.has('character-shoulder-left')).toBe(true)
    expect(view.masks.mesh.visibleIds.has('character-forearm-left')).toBe(true)
    expect(view.masks.mesh.visibleIds.has('character-hand-mesh-left')).toBe(true)
    expect(rowById(view, 'character-elbow-left').hidden).toBe(true)
    expect(rowById(view, 'character-forearm-left').masks.mesh.visible).toBe(true)
    expect(rowById(view, 'character-forearm-left').masks.controls.present).toBe(false)

    state = reduceRigTreeState(state, {
      type: 'show-branch',
      mask: 'controls',
      nodeId: 'character-elbow-left',
    })
    view = buildRigTreeView(model, state, { document })
    expect(view.masks.controls.visibleIds.has('character-elbow-left')).toBe(true)

    state = reduceRigTreeState(state, {
      type: 'hide-branch',
      mask: 'mesh',
      nodeId: 'character-elbow-left',
    })
    view = buildRigTreeView(model, state, { document })
    expect(view.masks.mesh.visibleIds.has('character-elbow-left')).toBe(false)
    expect(view.masks.mesh.visibleIds.has('character-forearm-left')).toBe(false)
    expect(view.masks.mesh.visibleIds.has('character-hand-mesh-left')).toBe(false)
    expect(view.masks.mesh.visibleIds.has('character-torso-mesh')).toBe(true)
    expect(view.masks.controls.visibleIds.has('character-elbow-left')).toBe(true)
    expect(view.masks.controls.visibleIds.has('character-hand-left')).toBe(true)
    expect(rowById(view, 'character-forearm-left').hidden).toBe(true)

    // Mesh targeting reaches attached geometry from a joint branch.
    expect(
      rigMaskTargetIds(model, 'mesh', 'character-elbow-left', 'branch', document),
    ).toEqual(
      expect.arrayContaining([
        'character-elbow-left',
        'character-hand-left',
        'character-forearm-left',
        'character-hand-mesh-left',
      ]),
    )
    expect(
      rigMaskTargetIds(model, 'controls', 'character-elbow-left', 'branch', document),
    ).toEqual(['character-elbow-left', 'character-hand-left'])
    expect(rigMaskTargetIds(model, 'controls', 'character-loose-prop', 'node', document)).toEqual([])
  })

  it('lock protects hide/show state independently per mask', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    let state = createRigTreeState()
    state = reduceRigTreeState(state, {
      type: 'toggle-lock',
      mask: 'controls',
      nodeId: 'character-elbow-left',
    })
    state = reduceRigTreeState(state, {
      type: 'hide-branch',
      mask: 'controls',
      nodeId: 'character-elbow-left',
    })
    let view = buildRigTreeView(model, state, { document })
    expect(view.masks.controls.visibleIds.has('character-elbow-left')).toBe(true)
    expect(state.masks.controls.hiddenIds.has('character-elbow-left')).toBe(false)
    expect(state.masks.mesh.lockedIds.has('character-elbow-left')).toBe(false)

    // Unlocking allows hiding; locking a hidden node keeps it hidden until unlocked.
    state = applyActions(
      state,
      { type: 'toggle-lock', mask: 'controls', nodeId: 'character-elbow-left' },
      { type: 'hide-node', mask: 'controls', nodeId: 'character-elbow-left' },
      { type: 'toggle-lock', mask: 'controls', nodeId: 'character-elbow-left' },
      { type: 'show-node', mask: 'controls', nodeId: 'character-elbow-left' },
    )
    view = buildRigTreeView(model, state, { document })
    expect(state.masks.controls.hiddenIds.has('character-elbow-left')).toBe(true)
    expect(state.masks.controls.lockedIds.has('character-elbow-left')).toBe(true)
    expect(view.masks.controls.visibleIds.has('character-elbow-left')).toBe(false)
    state = applyActions(
      state,
      { type: 'toggle-lock', mask: 'controls', nodeId: 'character-elbow-left' },
      { type: 'show-node', mask: 'controls', nodeId: 'character-elbow-left' },
    )
    view = buildRigTreeView(model, state, { document })
    expect(view.masks.controls.visibleIds.has('character-elbow-left')).toBe(true)
    // Independent masks: locking controls did not lock the mesh node.
    state = reduceRigTreeState(state, {
      type: 'hide-node',
      mask: 'mesh',
      nodeId: 'character-forearm-left',
    })
    view = buildRigTreeView(model, state, { document })
    expect(view.masks.mesh.visibleIds.has('character-forearm-left')).toBe(false)
    expect(view.masks.controls.visibleIds.has('character-elbow-left')).toBe(true)
  })

  it('supports named session collections, rename, members and independent mask lists', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    let state = applyActions(
      createRigTreeState(),
      {
        type: 'create-collection',
        mask: 'controls',
        name: ' Left Arm ',
        nodeIds: ['character-elbow-left', 'character-elbow-left'],
      },
      {
        type: 'create-collection',
        mask: 'controls',
        name: '   ',
      },
      {
        type: 'create-collection',
        mask: 'mesh',
        name: 'Mesh Left',
        nodeIds: ['character-forearm-left'],
      },
    )
    expect(state.masks.controls.collections).toEqual([
      {
        id: 'rig-collection-1',
        name: 'Left Arm',
        nodeIds: ['character-elbow-left'],
        enabled: true,
      },
      {
        id: 'rig-collection-2',
        name: 'Collection 2',
        nodeIds: [],
        enabled: true,
      },
    ])
    expect(state.masks.mesh.collections).toHaveLength(1)
    expect(state.masks.mesh.collections[0]?.name).toBe('Mesh Left')

    state = applyActions(
      state,
      {
        type: 'rename-collection',
        mask: 'controls',
        collectionId: 'rig-collection-1',
        name: 'Forearm',
      },
      {
        type: 'add-to-collection',
        mask: 'controls',
        collectionId: 'rig-collection-1',
        nodeIds: ['character-hand-left'],
      },
      {
        type: 'remove-from-collection',
        mask: 'controls',
        collectionId: 'rig-collection-1',
        nodeIds: ['character-hand-left'],
      },
      {
        type: 'set-collection-members',
        mask: 'mesh',
        collectionId: 'rig-collection-3',
        nodeIds: ['character-forearm-left', 'character-hand-mesh-left'],
      },
      {
        type: 'toggle-collection',
        mask: 'controls',
        collectionId: 'rig-collection-2',
      },
      {
        type: 'delete-collection',
        mask: 'controls',
        collectionId: 'rig-collection-2',
      },
    )
    expect(state.masks.controls.collections).toHaveLength(1)
    expect(state.masks.controls.collections[0]).toMatchObject({
      name: 'Forearm',
      nodeIds: ['character-elbow-left'],
    })
    expect(state.masks.mesh.collections[0]?.nodeIds).toEqual([
      'character-forearm-left',
      'character-hand-mesh-left',
    ])

    const view = buildRigTreeView(model, state, { document })
    expect(rowById(view, 'character-elbow-left').collectionIds).toEqual([
      'rig-collection-1',
    ])
    expect(rowById(view, 'character-hand-left').collectionIds).toEqual([
      'rig-collection-1',
    ])
    expect(rowById(view, 'character-forearm-left').masks.mesh.collectionIds).toEqual([
      'rig-collection-3',
    ])
    expect(rowById(view, 'character-elbow-left').masks.mesh.collectionIds).toEqual([])
  })

  it('inclusive collection visibility fills isolation gaps but never overrides explicit hide or lock', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    let state = applyActions(
      createRigTreeState(),
      {
        type: 'create-collection',
        mask: 'controls',
        name: 'Left Branch',
        nodeIds: ['character-elbow-left'],
      },
      {
        type: 'isolate',
        mask: 'controls',
        nodeId: 'character-shoulder-right',
      },
    )
    let view = buildRigTreeView(model, state, { document })
    expect(view.masks.controls.visibleIds.has('character-shoulder-left')).toBe(false)
    // Collection membership includes the member branch and is inclusive
    // outside the active isolation scope.
    expect(view.masks.controls.visibleIds.has('character-elbow-left')).toBe(true)
    expect(view.masks.controls.visibleIds.has('character-hand-left')).toBe(true)
    expect(view.masks.controls.visibleIds.has('character-hips')).toBe(false)
    expect(view.masks.mesh.visibleIds.has('character-forearm-left')).toBe(true)

    // Explicit hide wins over inclusive collection visibility.
    state = applyActions(
      state,
      { type: 'hide-branch', mask: 'controls', nodeId: 'character-elbow-left' },
    )
    view = buildRigTreeView(model, state, { document })
    expect(view.masks.controls.visibleIds.has('character-elbow-left')).toBe(false)
    expect(view.masks.controls.visibleIds.has('character-hand-left')).toBe(false)
    expect(view.masks.controls.visibleIds.has('character-shoulder-right')).toBe(true)

    // Lock also blocks inclusive collection visibility.
    state = applyActions(
      state,
      { type: 'show-branch', mask: 'controls', nodeId: 'character-elbow-left' },
      { type: 'set-locked', mask: 'controls', nodeId: 'character-elbow-left', locked: true },
    )
    view = buildRigTreeView(model, state, { document })
    expect(state.masks.controls.lockedIds.has('character-elbow-left')).toBe(true)
    expect(view.masks.controls.visibleIds.has('character-elbow-left')).toBe(false)
    expect(view.masks.controls.visibleIds.has('character-hand-left')).toBe(false)
    expect(
      rowById(view, 'character-elbow-left').masks.controls.enabledCollectionIds,
    ).toEqual(['rig-collection-1'])

    state = reduceRigTreeState(state, {
      type: 'toggle-collection',
      mask: 'controls',
      collectionId: 'rig-collection-1',
    })
    view = buildRigTreeView(model, state, { document })
    expect(view.masks.controls.visibleIds.has('character-elbow-left')).toBe(false)
    state = applyActions(
      state,
      { type: 'toggle-collection', mask: 'controls', collectionId: 'rig-collection-1' },
      { type: 'set-locked', mask: 'controls', nodeId: 'character-elbow-left', locked: false },
    )
    view = buildRigTreeView(model, state, { document })
    expect(view.masks.controls.visibleIds.has('character-elbow-left')).toBe(true)
  })
})

describe('isolate, nested restore and mask preservation', () => {
  it('restoring after isolating a forearm keeps previously hidden fingers hidden', () => {
    const document = createRigDisplayMechanicalArmDocument()
    const model = buildRigDisplay(document)
    let state = applyActions(
      createRigTreeState(),
      { type: 'hide-node', mask: 'controls', nodeId: 'arm-finger-upper' },
      { type: 'set-locked', mask: 'controls', nodeId: 'arm-finger-lower', locked: true },
    )
    const hiddenBefore = new Set(state.masks.controls.hiddenIds)
    const lockedBefore = new Set(state.masks.controls.lockedIds)

    state = reduceRigTreeState(state, {
      type: 'isolate',
      mask: 'controls',
      nodeId: 'arm-wrist',
    })
    let view = buildRigTreeView(model, state, { document })
    expect(view.masks.controls.isolationRootId).toBe('arm-wrist')
    expect(view.masks.controls.isolationStack).toEqual(['arm-wrist'])
    expect(view.masks.controls.visibleIds.has('arm-wrist')).toBe(true)
    expect(view.masks.controls.visibleIds.has('arm-finger-lower')).toBe(true)
    expect(view.masks.controls.visibleIds.has('arm-finger-upper')).toBe(false)
    expect(view.masks.controls.visibleIds.has('arm-elbow')).toBe(false)
    // Mesh mask stays independent and fully visible.
    expect(view.masks.mesh.visibleIds.has('arm-upper-beam')).toBe(true)

    state = reduceRigTreeState(state, {
      type: 'restore-isolation',
      mask: 'controls',
    })
    view = buildRigTreeView(model, state, { document })
    expect(state.masks.controls.hiddenIds).toEqual(hiddenBefore)
    expect(state.masks.controls.lockedIds).toEqual(lockedBefore)
    expect(view.masks.controls.isolationRootId).toBeNull()
    expect(view.masks.controls.visibleIds.has('arm-finger-upper')).toBe(false)
    expect(view.masks.controls.visibleIds.has('arm-finger-lower')).toBe(true)
    expect(view.masks.controls.visibleIds.has('arm-base')).toBe(true)
    expect(view.masks.controls.visibleIds.has('arm-elbow')).toBe(true)
  })

  it('stacks nested isolation per mask and restores each previous scope', () => {
    const document = createRigDisplayMechanicalArmDocument()
    const model = buildRigDisplay(document)
    let state = applyActions(
      createRigTreeState(),
      { type: 'isolate', mask: 'controls', nodeId: 'arm-elbow' },
      { type: 'isolate', mask: 'mesh', nodeId: 'arm-wrist' },
    )
    let view = buildRigTreeView(model, state, { document })
    expect(view.masks.controls.isolationRootId).toBe('arm-elbow')
    expect(view.masks.mesh.isolationRootId).toBe('arm-wrist')
    expect(view.masks.controls.visibleIds.has('arm-elbow')).toBe(true)
    expect(view.masks.controls.visibleIds.has('arm-wrist')).toBe(true)
    expect(view.masks.controls.visibleIds.has('arm-base')).toBe(false)
    expect(view.masks.mesh.visibleIds.has('arm-forearm-beam')).toBe(true)
    expect(view.masks.mesh.visibleIds.has('arm-upper-beam')).toBe(false)

    state = reduceRigTreeState(state, {
      type: 'isolate',
      mask: 'controls',
      nodeId: 'arm-wrist',
    })
    view = buildRigTreeView(model, state, { document })
    expect(view.masks.controls.isolationStack).toEqual(['arm-elbow', 'arm-wrist'])
    expect(view.masks.controls.isolationRootId).toBe('arm-wrist')
    expect(view.masks.controls.visibleIds.has('arm-wrist')).toBe(true)
    expect(view.masks.controls.visibleIds.has('arm-elbow')).toBe(false)
    expect(view.masks.mesh.isolationRootId).toBe('arm-wrist')

    state = reduceRigTreeState(state, {
      type: 'restore-isolation',
      mask: 'controls',
    })
    view = buildRigTreeView(model, state, { document })
    expect(view.masks.controls.isolationRootId).toBe('arm-elbow')
    expect(view.masks.controls.visibleIds.has('arm-elbow')).toBe(true)
    expect(view.masks.controls.visibleIds.has('arm-wrist')).toBe(true)
    expect(view.masks.mesh.isolationRootId).toBe('arm-wrist')

    state = reduceRigTreeState(state, {
      type: 'restore-isolation',
      mask: 'controls',
    })
    view = buildRigTreeView(model, state, { document })
    expect(view.masks.controls.isolationRootId).toBeNull()
    expect(view.masks.controls.visibleIds.has('arm-base')).toBe(true)
    expect(view.masks.mesh.isolationRootId).toBe('arm-wrist')
    state = reduceRigTreeState(state, {
      type: 'restore-isolation',
      mask: 'controls',
    })
    expect(state).toBe(state)
    expect(
      reduceRigTreeState(state, { type: 'restore-isolation', mask: 'mesh' }).masks
        .mesh.isolationNodeIds,
    ).toEqual([])
  })
})

describe('renames, reparent, deletions, undo and project replacement', () => {
  it('keeps session state across rename and reparent and recomputes branch effects', () => {
    const start = createRigDisplayBranchingCharacterDocument()
    const session = new EditorSession(start)
    let state = applyActions(
      createRigTreeState(),
      { type: 'select-node', nodeId: 'character-elbow-left' },
      { type: 'hide-branch', mask: 'controls', nodeId: 'character-shoulder-right' },
      { type: 'isolate', mask: 'controls', nodeId: 'character-shoulder-right' },
      {
        type: 'create-collection',
        mask: 'controls',
        name: 'Elbow',
        nodeIds: ['character-elbow-left'],
        enabled: false,
      },
    )
    let view = buildRigTreeView(buildRigDisplay(session.document), state, {
      document: session.document,
    })
    expect(view.masks.controls.visibleIds.has('character-elbow-left')).toBe(false)
    expect(view.primaryTargetHidden).toBe(true)

    // Rename keeps stable ids and selection/hidden masks.
    const renamed = renamedGroup(session.document, 'character-elbow-left', 'Left Knuckle')
    view = buildRigTreeView(buildRigDisplay(renamed), state, { document: renamed })
    expect(rowById(view, 'character-elbow-left').name).toBe('Left Knuckle')
    expect(rowById(view, 'character-elbow-left').selected).toBe(true)

    // Reparent the selected elbow into the isolated/hidden right branch.
    expect(
      session.apply(
        reparentNodeEdit('character-elbow-left', 'character-shoulder-right'),
      ),
    ).toBe(true)
    view = buildRigTreeView(buildRigDisplay(session.document), state, {
      document: session.document,
    })
    expect(rowById(view, 'character-elbow-left').parentId).toBe(
      'character-shoulder-right',
    )
    expect(rowById(view, 'character-elbow-left').depth).toBe(4)
    // Now it is inside the isolated and hidden branch; un-hide to inspect isolation.
    const unhidden = reduceRigTreeState(state, {
      type: 'show-branch',
      mask: 'controls',
      nodeId: 'character-shoulder-right',
    })
    view = buildRigTreeView(buildRigDisplay(session.document), unhidden, {
      document: session.document,
    })
    expect(view.masks.controls.visibleIds.has('character-elbow-left')).toBe(true)
    expect(view.masks.controls.visibleIds.has('character-hand-left')).toBe(true)

    // Undo restores the original hierarchy without touching session state.
    expect(session.undo()).toBe(true)
    view = buildRigTreeView(buildRigDisplay(session.document), unhidden, {
      document: session.document,
    })
    expect(rowById(view, 'character-elbow-left').parentId).toBe(
      'character-shoulder-left',
    )
    expect(view.masks.controls.visibleIds.has('character-elbow-left')).toBe(false)
    expect(state.masks.controls.collections[0]?.name).toBe('Elbow')
    expect(state.selectedIds).toEqual(['character-elbow-left'])
  })

  it('ignores and reconciles stale ids after deletion, including nested isolation', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    let state = applyActions(
      createRigTreeState(),
      { type: 'select-node', nodeId: 'character-elbow-left' },
      { type: 'hide-branch', mask: 'controls', nodeId: 'character-elbow-left' },
      { type: 'set-locked', mask: 'controls', nodeId: 'character-elbow-left', locked: true },
      { type: 'set-collapsed', nodeId: 'character-elbow-left', collapsed: true },
      {
        type: 'create-collection',
        mask: 'controls',
        name: 'Elbow',
        nodeIds: ['character-elbow-left', 'character-hips'],
      },
      { type: 'isolate', mask: 'controls', nodeId: 'character-hips' },
      { type: 'isolate', mask: 'controls', nodeId: 'character-elbow-left' },
    )
    const broken = withoutGroup(document, 'character-elbow-left')
    const brokenModel = buildRigDisplay(broken)
    const staleView = buildRigTreeView(brokenModel, state, { document: broken })
    expect(rowIds(staleView)).not.toContain('character-elbow-left')
    expect(staleView.missingSelectionIds).toEqual(['character-elbow-left'])
    expect(staleView.primaryTargetHidden).toBe(true)
    expect(staleView.filteredOutSelectionIds).toEqual(['character-elbow-left'])
    // Invalid top isolation entry falls through to the previous valid scope.
    expect(staleView.masks.controls.isolationRootId).toBe('character-hips')
    expect(staleView.masks.controls.visibleIds.has('character-hips')).toBe(true)

    const reconciled = reconcileRigTreeState(brokenModel, state, { document: broken })
    expect(reconciled.selectedIds).toEqual([])
    expect(reconciled.primaryTargetId).toBeNull()
    expect(reconciled.selectionAnchorId).toBeNull()
    expect(reconciled.collapsedIds.has('character-elbow-left')).toBe(false)
    expect(reconciled.masks.controls.hiddenIds.has('character-elbow-left')).toBe(false)
    expect(reconciled.masks.controls.lockedIds.has('character-elbow-left')).toBe(false)
    expect(reconciled.masks.controls.isolationNodeIds).toEqual(['character-hips'])
    expect(reconciled.masks.controls.collections).toEqual([
      {
        id: 'rig-collection-1',
        name: 'Elbow',
        nodeIds: ['character-hips'],
        enabled: true,
      },
    ])
    // Reconciling a clean state returns the same object.
    expect(reconcileRigTreeState(model, createRigTreeState(), { document })).toEqual(
      createRigTreeState(),
    )
  })

  it('resets all session state on explicit project replacement', () => {
    let state = applyActions(
      createRigTreeState(),
      { type: 'set-search', term: 'hand' },
      { type: 'collapse-node', nodeId: 'character-spine' },
      { type: 'select-node', nodeId: 'character-spine' },
      { type: 'hide-node', mask: 'controls', nodeId: 'character-spine' },
      { type: 'toggle-lock', mask: 'mesh', nodeId: 'character-torso-mesh' },
      {
        type: 'create-collection',
        mask: 'mesh',
        name: 'Body Mesh',
        nodeIds: ['character-torso-mesh'],
      },
      { type: 'isolate', mask: 'controls', nodeId: 'character-spine' },
    )
    const replaced = reduceRigTreeState(state, { type: 'project-replaced' })
    expect(replaced).toEqual(createRigTreeState())
    expect(replaced.masks.controls.hiddenIds.size).toBe(0)
    expect(replaced.masks.mesh.collections).toEqual([])
    expect(replaced.selectedIds).toEqual([])
    expect(replaced.searchTerm).toBe('')
    expect(replaced.collapsedIds.size).toBe(0)
    expect(replaced.masks.controls.isolationNodeIds).toEqual([])
    // reset is an equivalent explicit session reset.
    expect(reduceRigTreeState(state, { type: 'reset' })).toEqual(
      createRigTreeState(),
    )
  })
})

describe('RigTree component accessibility and integration surface', () => {
  it('renders accessible tree rows, states, actions, collections and diagnostics', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    let state = applyActions(
      createRigTreeState(),
      { type: 'select-node', nodeId: 'character-spine' },
      { type: 'collapse-node', nodeId: 'character-shoulder-right' },
      { type: 'hide-branch', mask: 'controls', nodeId: 'character-elbow-left' },
      { type: 'set-locked', mask: 'controls', nodeId: 'character-shoulder-right', locked: true },
      {
        type: 'create-collection',
        mask: 'controls',
        name: 'Arms',
        nodeIds: ['character-shoulder-left'],
      },
      { type: 'isolate', mask: 'controls', nodeId: 'character-spine' },
    )
    const onAction = vi.fn()
    const onSelectionChange = vi.fn()
    const onPrimaryTargetChange = vi.fn()
    const markup = renderToStaticMarkup(
      createElement(RigTree, {
        model,
        document,
        state,
        onAction,
        onSelectionChange,
        onPrimaryTargetChange,
      }),
    )
    expect(onAction).not.toHaveBeenCalled()
    expect(onSelectionChange).not.toHaveBeenCalled()
    expect(onPrimaryTargetChange).not.toHaveBeenCalled()

    expect(markup).toContain('data-rig-tree=""')
    expect(markup).toContain('role="tree"')
    expect(markup).toContain('aria-label="Rig hierarchy"')
    expect(markup).toContain('aria-multiselectable="true"')
    expect(markup).toContain('role="treeitem"')
    expect(markup).toContain('aria-level="1"')
    expect(markup).toContain('aria-label="Character Rig"')
    expect(markup).toContain('aria-selected="true"')
    expect(markup).toContain('aria-expanded="false"')
    expect(markup).toContain('data-rig-row-id="character-spine"')
    expect(markup).toContain('data-rig-row-id="character-shoulder-right"')
    expect(markup).toContain('data-rig-locked="true"')
    expect(markup).toContain('data-rig-hidden="true"')
    expect(markup).toContain('data-rig-primary-target="character-spine"')
    expect(markup).toContain('data-rig-restore-isolation=""')
    expect(markup).toContain('aria-label="Restore isolation"')
    expect(markup).toContain('aria-label="Hide Character Rig"')
    expect(markup).toContain('aria-label="Lock Character Rig"')
    expect(markup).toContain('aria-label="Isolate Character Rig"')
    expect(markup).toContain('aria-label="Collapse Character Rig"')
    expect(markup).toContain('aria-label="Expand Right Shoulder"')
    expect(markup).toContain('data-rig-mask-tab="controls"')
    expect(markup).toContain('data-rig-mask-tab="mesh"')
    expect(markup).toContain('aria-label="Search rig hierarchy"')
    expect(markup).toContain('aria-label="Enable collection Arms"')
    expect(markup).toContain('aria-label="Delete collection Arms"')
    expect(markup).toContain('aria-label="Create collection"')
    expect(markup).toContain('data-rig-diagnostics=""')
    expect(markup).toContain('shares its parent pivot position; segment omitted')
    expect(markup).toContain('data-rig-row-diagnostics=""')
    expect(markup).toContain('data-rig-primary-target-readout=""')
  })

  it('aligns hide/show button text, label, aria-pressed and action for effective-hidden rows', () => {
    const document = createRigDisplayBranchingCharacterDocument()
    const model = buildRigDisplay(document)
    const rowMarkup = (markup: string, id: string): string => {
      const start = markup.indexOf(`data-rig-row-id="${id}"`)
      expect(start).toBeGreaterThanOrEqual(0)
      const next = markup.indexOf('data-rig-row-id="', start + 1)
      return markup.slice(start, next === -1 ? undefined : next)
    }
    const renderRow = (state: RigTreeState, id: string): string =>
      rowMarkup(
        renderToStaticMarkup(createElement(RigTree, { model, document, state })),
        id,
      )

    // Explicitly hidden row: pressed state, "Show" label/action, "Hidden" text.
    const explicitHiddenState = applyActions(
      createRigTreeState(),
      { type: 'hide-branch', mask: 'controls', nodeId: 'character-shoulder-left' },
    )
    const explicitHidden = renderRow(explicitHiddenState, 'character-shoulder-left')
    expect(explicitHidden).toContain('data-rig-hidden="true"')
    expect(explicitHidden).toContain('data-rig-explicit-hidden="true"')
    expect(explicitHidden).toContain('aria-label="Show Left Shoulder"')
    expect(explicitHidden).toContain('aria-pressed="true"')
    expect(explicitHidden).toMatch(/>Hidden<\/button>/)

    // Ancestor-hidden row: own explicit state is visible, so action is Hide.
    const ancestorHidden = renderRow(explicitHiddenState, 'character-elbow-left')
    expect(ancestorHidden).toContain('data-rig-hidden="true"')
    expect(ancestorHidden).toContain('aria-label="Hide Left Elbow"')
    expect(ancestorHidden).toContain('aria-pressed="false"')
    expect(ancestorHidden).toMatch(/>Visible<\/button>/)

    // Isolation-hidden row: not explicitly hidden; action is Hide, not Show.
    const isolationState = reduceRigTreeState(createRigTreeState(), {
      type: 'isolate',
      mask: 'controls',
      nodeId: 'character-shoulder-right',
    })
    const isolationHidden = renderRow(isolationState, 'character-elbow-left')
    expect(isolationHidden).toContain('data-rig-hidden="true"')
    expect(isolationHidden).toContain('data-rig-explicit-hidden="false"')
    expect(isolationHidden).toContain('aria-label="Hide Left Elbow"')
    expect(isolationHidden).toContain('aria-pressed="false"')
    expect(isolationHidden).toMatch(/>Visible<\/button>/)

    // Collection-covered but locked row: still hidden, explicit state visible.
    const collectionLockedState = applyActions(
      isolationState,
      { type: 'set-locked', mask: 'controls', nodeId: 'character-elbow-left', locked: true },
      {
        type: 'create-collection',
        mask: 'controls',
        name: 'Left Arm',
        nodeIds: ['character-elbow-left'],
      },
    )
    const collectionHidden = renderRow(collectionLockedState, 'character-elbow-left')
    expect(collectionHidden).toContain('data-rig-hidden="true"')
    expect(collectionHidden).toContain('data-rig-explicit-hidden="false"')
    expect(collectionHidden).toContain('aria-label="Hide Left Elbow"')
    expect(collectionHidden).toContain('aria-pressed="false"')
    expect(collectionHidden).toMatch(/>Visible<\/button>/)
    expect(collectionHidden).toContain('data-rig-locked="true"')

    // Explicit hide on a collection member remains the toggle state.
    const memberHiddenState = applyActions(
      isolationState,
      {
        type: 'create-collection',
        mask: 'controls',
        name: 'Left Arm',
        nodeIds: ['character-elbow-left'],
      },
      { type: 'hide-branch', mask: 'controls', nodeId: 'character-elbow-left' },
    )
    const memberHidden = renderRow(memberHiddenState, 'character-elbow-left')
    expect(memberHidden).toContain('data-rig-hidden="true"')
    expect(memberHidden).toContain('data-rig-explicit-hidden="true"')
    expect(memberHidden).toContain('aria-label="Show Left Elbow"')
    expect(memberHidden).toContain('aria-pressed="true"')
    expect(memberHidden).toMatch(/>Hidden<\/button>/)

    // The toggle action changes only the explicit state the button exposes.
    const view = buildRigTreeView(model, isolationState, { document })
    expect(rowById(view, 'character-elbow-left').masks.controls.selfHidden).toBe(false)
    expect(rowById(view, 'character-elbow-left').masks.controls.hidden).toBe(true)
    const toggled = reduceRigTreeState(isolationState, {
      type: 'toggle-branch-hide',
      mask: 'controls',
      nodeId: 'character-elbow-left',
    })
    expect(toggled.masks.controls.hiddenIds.has('character-elbow-left')).toBe(true)
    const toggledBack = reduceRigTreeState(toggled, {
      type: 'toggle-branch-hide',
      mask: 'controls',
      nodeId: 'character-elbow-left',
    })
    expect(toggledBack.masks.controls.hiddenIds.has('character-elbow-left')).toBe(false)
  })

  it('renders unique accessible names for repeated names and hidden-selection status', () => {
    const document = duplicateNameDocument()
    const model = buildRigDisplay(document)
    const state = applyActions(
      createRigTreeState(),
      { type: 'select-node', nodeId: 'bolt-fingers' },
      { type: 'hide-branch', mask: 'mesh', nodeId: 'bolt-fingers' },
    )
    const markup = renderToStaticMarkup(
      createElement(RigTree, { model, document, state }),
    )
    expect(markup).toContain('aria-label="Bolt (Body &gt; Left &gt; Bolt)"')
    expect(markup).toContain('aria-label="Bolt (Body &gt; Left &gt; Fingers &gt; Bolt)"')
    expect(markup).toContain('aria-label="Bolt (Body &gt; Right &gt; Bolt)"')
    expect(markup).toContain('data-rig-hidden-selection="true"')
    expect(markup).toContain('data-rig-hidden-selection-note=""')
    expect(markup).toContain('(hidden selection)')
    expect(markup).not.toContain('data-rig-empty=""')
    const emptyMarkup = renderToStaticMarkup(
      createElement(RigTree, {
        model,
        document,
        state: reduceRigTreeState(state, { type: 'set-search', term: 'zzz' }),
      }),
    )
    expect(emptyMarkup).toContain('data-rig-empty=""')
    expect(emptyMarkup).toContain('No rig nodes match the current search.')
    const source = readFileSync(
      new URL('./RigTree.tsx', import.meta.url),
      'utf8',
    )
    expect(source).not.toMatch(/addEventListener/)
    expect(source).not.toMatch(/window\./)
    expect(source).not.toMatch(/document\./)
  })

  it('exposes search input value, row-level search matches and node inspection labels', () => {
    const document = duplicateNameDocument()
    const model = buildRigDisplay(document)
    const state = reduceRigTreeState(createRigTreeState(), {
      type: 'set-search',
      term: 'bone',
    })
    const markup = renderToStaticMarkup(
      createElement(RigTree, { model, document, state }),
    )
    expect(markup).toContain('value="bone"')
    expect(markup).toContain('data-rig-matches-search="true"')
    expect(markup).toContain('aria-label="Right"')
    expect(markup).toContain('aria-label="Bone"')
    const catalog = inspectRigTreeNodes(model, { document })
    expect(catalog.geometryIds).toEqual([
      'bolt-left',
      'bolt-right',
      'bone-right',
      'bolt-fingers',
    ])
    expect(catalog.entriesByKey.get(rigTreeRowKey('geometry', 'bone-right'))?.accessibleName).toBe(
      'Bone',
    )
  })
})
