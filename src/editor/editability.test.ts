import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createPart,
  createProject,
  createIdentityTransform,
} from './document'
import {
  canTransformNode,
  createPartViewState,
  editableBlockReason,
  findPartContainingFace,
  groupHasLockedPart,
  groupIdsWithLockedDescendantParts,
  isFacePaintable,
  isPartEditable,
  isPartHidden,
  isPartLocked,
} from './editability'
import { createBoxMesh, createPrimitivePart } from './primitives'
import { EditorSession } from './session'
import { allocateUv } from '../paint/allocateUv'
import { fillFaceInSession } from '../paint/fillFace'
import { encodeProjectArchive, decodeProjectArchive } from '../storage/projectArchive'
import { createExportScene } from '../export/exportGlb'

function flatPart(id: string, name: string) {
  return createPart({
    id,
    name,
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

describe('session part view state', () => {
  it('starts empty and treats every part as editable', () => {
    const state = createPartViewState()
    expect(isPartHidden('part-a', state)).toBe(false)
    expect(isPartLocked('part-a', state)).toBe(false)
    expect(isPartEditable('part-a', state)).toBe(true)
  })

  it('makes hidden and locked parts non-editable without changing the document', () => {
    const state = createPartViewState({
      hiddenPartIds: ['part-hidden'],
      lockedPartIds: ['part-locked'],
    })

    expect(isPartHidden('part-hidden', state)).toBe(true)
    expect(isPartHidden('part-locked', state)).toBe(false)
    expect(isPartLocked('part-locked', state)).toBe(true)
    expect(isPartLocked('part-hidden', state)).toBe(false)
    expect(isPartEditable('part-hidden', state)).toBe(false)
    expect(isPartEditable('part-locked', state)).toBe(false)
    expect(isPartEditable('part-free', state)).toBe(true)
    expect(editableBlockReason('part-hidden', state)).toContain('Hidden')
    expect(editableBlockReason('part-locked', state)).toContain('Locked')
    expect(editableBlockReason('part-free', state)).toBeNull()
  })

  it('resolves a face target through its owning part', () => {
    const part = createPrimitivePart({
      id: 'part-face',
      name: 'Face owner',
      kind: 'box',
    })
    const faceId = part.mesh.faces[0].id
    const document = createProject({ parts: [part] })

    expect(findPartContainingFace(document, faceId)?.id).toBe(part.id)
    expect(findPartContainingFace(document, 'missing-face')).toBeNull()
    expect(
      isFacePaintable(document, faceId, createPartViewState()),
    ).toBe(true)
    expect(
      isFacePaintable(
        document,
        faceId,
        createPartViewState({ lockedPartIds: [part.id] }),
      ),
    ).toBe(false)
    expect(
      isFacePaintable(
        document,
        faceId,
        createPartViewState({ hiddenPartIds: [part.id] }),
      ),
    ).toBe(false)
  })
})

describe('group and transform rules', () => {
  const group = createGroup({
    id: 'group-root',
    name: 'Root',
    transform: createIdentityTransform(),
  })
  const nested = createGroup({
    id: 'group-nested',
    name: 'Nested',
    parentGroupId: group.id,
    transform: createIdentityTransform(),
  })
  const part = createPart({
    id: 'part-child',
    name: 'Child',
    parentGroupId: nested.id,
    mesh: createBoxMesh({ idPrefix: 'child' }),
  })
  const emptyGroup = createGroup({
    id: 'group-empty',
    name: 'Empty',
    transform: createIdentityTransform(),
  })
  const document = createProject({
    groups: [group, nested, emptyGroup],
    parts: [part],
  })

  it('rejects movement of any group containing a locked descendant', () => {
    const locked = createPartViewState({
      lockedPartIds: [part.id],
    })

    expect(groupHasLockedPart(document, group.id, locked)).toBe(true)
    expect(groupHasLockedPart(document, nested.id, locked)).toBe(true)
    expect(groupHasLockedPart(document, emptyGroup.id, locked)).toBe(false)
    expect(canTransformNode(document, group.id, locked)).toBe(false)
    expect(canTransformNode(document, part.id, locked)).toBe(false)
    expect(canTransformNode(document, emptyGroup.id, locked)).toBe(true)
  })

  it('lets a hidden part travel with its group because hiding is view-only', () => {
    const hidden = createPartViewState({
      hiddenPartIds: [part.id],
    })

    expect(groupHasLockedPart(document, group.id, hidden)).toBe(false)
    expect(canTransformNode(document, group.id, hidden)).toBe(true)
    expect(canTransformNode(document, part.id, hidden)).toBe(false)
  })
})

describe('memoized locked-descendant scan', () => {
  function hierarchyDocument() {
    const root = createGroup({
      id: 'memo-root',
      name: 'Memo Root',
      transform: createIdentityTransform(),
    })
    const left = createGroup({
      id: 'memo-left',
      name: 'Memo Left',
      parentGroupId: root.id,
      transform: createIdentityTransform(),
    })
    const right = createGroup({
      id: 'memo-right',
      name: 'Memo Right',
      parentGroupId: root.id,
      transform: createIdentityTransform(),
    })
    const leftPart = createPart({
      id: 'memo-part-left',
      name: 'Left Part',
      parentGroupId: left.id,
      mesh: createBoxMesh({ idPrefix: 'memo-left' }),
    })
    const rightPart = createPart({
      id: 'memo-part-right',
      name: 'Right Part',
      parentGroupId: right.id,
      mesh: createBoxMesh({ idPrefix: 'memo-right' }),
    })
    return {
      document: createProject({
        groups: [root, left, right],
        parts: [leftPart, rightPart],
      }),
      root,
      left,
      right,
      leftPart,
      rightPart,
    }
  }

  it('returns identical results across repeated calls and fresh equal sets', () => {
    const { document, root, left, right, leftPart } = hierarchyDocument()
    const first = groupIdsWithLockedDescendantParts(
      document,
      new Set([leftPart.id]),
    )
    expect([...first].sort()).toEqual(['memo-left', 'memo-root'])
    // Fresh Set object, same contents: cache hit, same answer.
    expect(groupIdsWithLockedDescendantParts(document, new Set([leftPart.id]))).toBe(first)
    expect(groupHasLockedPart(document, root.id, createPartViewState({ lockedPartIds: [leftPart.id] }))).toBe(true)
    expect(groupHasLockedPart(document, left.id, createPartViewState({ lockedPartIds: [leftPart.id] }))).toBe(true)
    expect(groupHasLockedPart(document, right.id, createPartViewState({ lockedPartIds: [leftPart.id] }))).toBe(false)
    expect(canTransformNode(document, right.id, createPartViewState({ lockedPartIds: [leftPart.id] }))).toBe(true)
  })

  it('invalidates when the locked set contents change in place or by replacement', () => {
    const { document, left, rightPart } = hierarchyDocument()
    const locked = new Set<string>(['memo-part-left'])
    expect(groupIdsWithLockedDescendantParts(document, locked).has(left.id)).toBe(true)
    locked.delete('memo-part-left')
    locked.add(rightPart.id)
    const after = groupIdsWithLockedDescendantParts(document, locked)
    expect(after.has(left.id)).toBe(false)
    expect(after.has('memo-right')).toBe(true)
    // Replacement set with previous contents returns to the old answer.
    expect(
      groupIdsWithLockedDescendantParts(document, new Set(['memo-part-left'])).has(left.id),
    ).toBe(true)
    // Hidden ids are not part of the locked profile and never lock a group.
    expect(
      groupHasLockedPart(document, left.id, createPartViewState({ hiddenPartIds: ['memo-part-left'] })),
    ).toBe(false)
  })

  it('invalidates on in-place hierarchy mutation of the same document object', () => {
    const { document, left, right, leftPart } = hierarchyDocument()
    expect(groupIdsWithLockedDescendantParts(document, new Set([leftPart.id])).has(left.id)).toBe(true)
    // Reparent in place: same document object, same arrays, changed parent.
    ;(leftPart as { parentGroupId: string | null }).parentGroupId = right.id
    const after = groupIdsWithLockedDescendantParts(document, new Set([leftPart.id]))
    expect(after.has(left.id)).toBe(false)
    expect(after.has(right.id)).toBe(true)
    expect(groupHasLockedPart(document, left.id, createPartViewState({ lockedPartIds: [leftPart.id] }))).toBe(false)
  })

  it('does not leak results across document identity replacement', () => {
    const first = hierarchyDocument()
    const second = hierarchyDocument()
    // Same ids, different document object and different hierarchy: move the
    // left part under the right group in the second document only.
    ;(second.leftPart as { parentGroupId: string | null }).parentGroupId = second.right.id
    const locked = new Set([first.leftPart.id])
    expect(groupIdsWithLockedDescendantParts(first.document, locked).has('memo-left')).toBe(true)
    expect(groupIdsWithLockedDescendantParts(second.document, locked).has('memo-left')).toBe(false)
    expect(groupIdsWithLockedDescendantParts(second.document, locked).has('memo-right')).toBe(true)
    // Interleaving back to the first document still yields its own answer.
    expect(groupIdsWithLockedDescendantParts(first.document, locked).has('memo-left')).toBe(true)
  })

  it('matches collectGroupPartIds semantics for missing, cyclic and empty groups', () => {
    const { document, left, leftPart } = hierarchyDocument()
    const lockedState = createPartViewState({ lockedPartIds: [leftPart.id] })
    expect(groupHasLockedPart(document, 'memo-missing', lockedState)).toBe(false)
    expect(groupHasLockedPart(document, left.id, createPartViewState())).toBe(false)
    // A part whose ancestor chain names a missing group id counts for it,
    // exactly as collectGroupPartIds does.
    const orphanPart = createPart({
      id: 'memo-part-orphan',
      name: 'Orphan',
      parentGroupId: 'memo-ghost',
      mesh: createBoxMesh({ idPrefix: 'memo-orphan' }),
    })
    const orphanDoc = createProject({ parts: [orphanPart] })
    expect(groupHasLockedPart(orphanDoc, 'memo-ghost', createPartViewState({ lockedPartIds: [orphanPart.id] }))).toBe(true)
    expect(groupHasLockedPart(orphanDoc, 'memo-ghost', createPartViewState())).toBe(false)
    // Parent cycle terminates and still reports the locked descendant.
    const cycleA = createGroup({
      id: 'memo-cycle-a',
      name: 'Cycle A',
      parentGroupId: 'memo-cycle-b',
      transform: createIdentityTransform(),
    })
    const cycleB = createGroup({
      id: 'memo-cycle-b',
      name: 'Cycle B',
      parentGroupId: cycleA.id,
      transform: createIdentityTransform(),
    })
    const cyclePart = createPart({
      id: 'memo-part-cycle',
      name: 'Cycle Part',
      parentGroupId: cycleA.id,
      mesh: createBoxMesh({ idPrefix: 'memo-cycle' }),
    })
    const cycleDoc = createProject({ groups: [cycleA, cycleB], parts: [cyclePart] })
    const cycleState = createPartViewState({ lockedPartIds: [cyclePart.id] })
    expect(groupHasLockedPart(cycleDoc, cycleA.id, cycleState)).toBe(true)
    expect(groupHasLockedPart(cycleDoc, cycleB.id, cycleState)).toBe(true)
    expect(groupHasLockedPart(cycleDoc, cycleA.id, cycleState)).toBe(true)
  })
})

describe('paint integration', () => {
  it('rejects a locked Fill Face before any history step', () => {
    const part = createPrimitivePart({
      id: 'part-fill',
      name: 'Fill part',
      kind: 'box',
    })
    const allocated = allocateUv(
      createProject({ parts: [part] }),
      part.id,
      part.mesh.faces.map((face) => face.id),
    )
    const session = new EditorSession(allocated.document)
    const faceId = allocated.allocations[0].faceId
    const color = [12, 34, 56, 255] as const

    expect(
      fillFaceInSession(session, faceId, color, {
        viewState: createPartViewState({ lockedPartIds: [part.id] }),
      }),
    ).toBe(false)
    expect(session.revision).toBe(0)

    expect(
      fillFaceInSession(session, faceId, color, {
        viewState: createPartViewState(),
      }),
    ).toBe(true)
    expect(session.revision).toBe(1)
  })
})

describe('project and export persistence', () => {
  it('keeps a hidden part in the saved project and the GLB scene', () => {
    const hidden = flatPart('part-hidden', 'Hidden body')
    const shown = flatPart('part-shown', 'Shown body')
    const document = createProject({
      id: 'project-persist',
      name: 'Persist hidden',
      parts: [hidden, shown],
    })
    const viewState = createPartViewState({
      hiddenPartIds: [hidden.id],
    })

    expect(isPartEditable(hidden.id, viewState)).toBe(false)
    expect(document.parts).toHaveLength(2)

    const decoded = decodeProjectArchive(encodeProjectArchive(document))
    expect(decoded.parts.map((part) => part.name)).toEqual([
      'Hidden body',
      'Shown body',
    ])

    const exported = createExportScene(document)
    try {
      expect(exported.scene.getObjectByName('Hidden body')).toBeDefined()
      expect(exported.scene.getObjectByName('Shown body')).toBeDefined()
    } finally {
      exported.dispose()
    }
  })
})
