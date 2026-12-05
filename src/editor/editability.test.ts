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
