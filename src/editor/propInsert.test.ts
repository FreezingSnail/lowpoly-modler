import { describe, expect, it } from 'vitest'
import { createIdentityTransform, createPart, createProject } from './document'
import { createBoxMesh } from './primitives'
import { annotatePalettePart, applyPropPalette, PROP_PALETTE_ROLE_KEY } from './propPalette'
import { EditorSession } from './session'
import { createPropStarterDocument } from './projectTemplates'
import { commitPropInsert, planPropInsert, propRootFor, propSelectionTarget } from './propInsert'
import { computeWorldVertexBounds } from '../viewport/dropToGround'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { buildProp } from './propCatalog'
import { capturePropFragment } from './propFragment'

describe('static prop insertion', () => {
  it('selects a prop root first, then its exact nested component, preserving additive picks', () => {
    const inserted = planPropInsert(createProject(), buildProp('left-support-hand'), 'selection-hand')
    const littleTip = inserted.document.parts.find((part) => part.name === 'Little tip')!
    const rootId = inserted.rootId
    expect(propSelectionTarget(inserted.document, littleTip.id, null, null, false)).toEqual({
      kind: 'group', id: rootId,
    })
    expect(propSelectionTarget(inserted.document, littleTip.id, rootId, rootId, false)).toEqual({
      kind: 'group', id: rootId,
    })
    expect(propSelectionTarget(inserted.document, littleTip.id, rootId, null, false)).toEqual({
      kind: 'part', id: littleTip.id,
    })
    expect(propSelectionTarget(inserted.document, littleTip.id, rootId, null, true)).toEqual({
      kind: 'part', id: littleTip.id,
    })
  })

  it('keeps same-name components distinct by remapped node id', () => {
    const first = planPropInsert(createProject(), buildProp('left-support-hand'), 'same-name-a')
    const second = planPropInsert(first.document, buildProp('left-support-hand'), 'same-name-b')
    const tips = second.document.parts.filter((part) => part.name === 'Little tip')
    expect(tips).toHaveLength(2)
    expect(tips[0].id).not.toBe(tips[1].id)
    expect(propSelectionTarget(second.document, tips[1].id, first.rootId, null, false)).toEqual({
      kind: 'group', id: second.rootId,
    })
  })

  it('places independent editable copies on the ground and leaves project metadata alone', () => {
    const source = createPropStarterDocument()
    source.assetExtras = { author: 'source' }
    const target = createProject({ name: 'Room' })
    target.assetExtras = { author: 'target' }
    const first = planPropInsert(target, source, 'chair')
    const second = planPropInsert(first.document, source, 'chair')
    expect(second.rootId).not.toEqual(first.rootId)
    expect(second.document.assetExtras).toEqual(target.assetExtras)
    const a = computeWorldVertexBounds(second.document, [first.rootId])!
    const b = computeWorldVertexBounds(second.document, [second.rootId])!
    expect(a.min.y).toBeCloseTo(0)
    expect(b.min.x).toBeGreaterThan(a.max.x)
    expect(second.document.parts).toHaveLength(10)
    expect(second.document.materials![1].color).not.toBe(second.document.materials![0].color)
    const reopened = decodeProjectArchive(encodeProjectArchive(second.document))
    expect(propRootFor(reopened, reopened.parts[0].id)).toEqual(first.rootId)
    expect(propRootFor(reopened, reopened.parts[5].id)).toEqual(second.rootId)
    expect(target.parts).toEqual([])
  })
  it('keeps one wrapper on reinsert and preserves one-step history', () => {
    const session = new EditorSession(createProject())
    const first = planPropInsert(session.committedDocument, createPropStarterDocument(), 'a')
    const next = planPropInsert(session.committedDocument, first.document, 'b')
    expect(next.document.groups.length).toBe(first.document.groups.length)
    commitPropInsert(session, next)
    expect(session.document.parts).toHaveLength(5)
    session.undo()
    expect(session.document.parts).toHaveLength(0)
    session.redo()
    expect(session.document.parts).toHaveLength(5)
    expect(() => commitPropInsert(session, first)).toThrow(/changed/)
    session.begin()
    expect(() => commitPropInsert(session, first)).toThrow(/edit/)
    session.cancel()
  })

  it('remaps annotated palette face ids on insert so themes still target the inserted copy', () => {
    const authored = annotatePalettePart(createPart({
      id: 'authored-part', name: 'Lamp housing', transform: createIdentityTransform(),
      mesh: createBoxMesh({ idPrefix: 'authored-part', baseColor: [20, 30, 40, 128] }),
    }))
    const source = createProject({ id: 'palette-prop', name: 'Palette prop', parts: [authored] })
    const inserted = planPropInsert(createProject({ id: 'target', name: 'Target' }), source, 'copy')
    const insertedPart = inserted.document.parts[0]
    const roles = insertedPart.extras?.[PROP_PALETTE_ROLE_KEY]
    expect(typeof roles).toBe('object')
    expect(Object.keys(roles as object).every((faceId) => insertedPart.mesh.faces.some((face) => face.id === faceId))).toBe(true)
    const recolored = applyPropPalette(inserted.document, [insertedPart.id], 'retro')
    expect(recolored.summary.changedFaces).toBe(insertedPart.mesh.faces.length)
    expect(recolored.document.parts[0].mesh.faces[0].baseColor[3]).toBe(128)
  })

  it('retains a complete native prop rig through capture and two independent insertions', () => {
    const first = planPropInsert(createProject(), buildProp('left-support-hand'), 'hand')
    const captured = capturePropFragment(first.document, [first.rootId], { id: 'saved-hand' })
    expect(captured.document.clips).toEqual([])
    expect(captured.document.sharedRig).toBeUndefined()
    expect(captured.warnings.some(warning => warning.includes('Shared Rig'))).toBe(true)
    const target = createProject()
    const handA = planPropInsert(target, captured.document, 'saved-hand')
    const handB = planPropInsert(handA.document, captured.document, 'saved-hand')
    const reopened = decodeProjectArchive(encodeProjectArchive(handB.document))
    expect(reopened.groups.filter(group => group.name === 'Little finger')).toHaveLength(2)
    expect(reopened.groups.filter(group => group.name === 'Thumb tip')).toHaveLength(2)
    expect(reopened.parts).toHaveLength(first.document.parts.length * 2)
    expect(handB.document.groups.length - handA.document.groups.length).toBe(captured.document.groups.length)
    expect(captured.document.parts).toEqual(first.document.parts)
  })

  it('keeps one root when an unrigged personal mesh is saved and inserted twice', () => {
    const source = createProject({ parts: [createPart({ id: 'mesh', name: 'Mesh', transform: createIdentityTransform(), mesh: createBoxMesh({ idPrefix: 'mesh' }) })] })
    const inserted = planPropInsert(createProject(), source, 'original')
    const captured = capturePropFragment(inserted.document, [inserted.rootId], { id: 'single-mesh' })
    const twice = planPropInsert(planPropInsert(createProject(), captured.document, 'mesh').document, captured.document, 'mesh')
    expect(twice.document.groups.filter(group => group.extras?.modlerProp === 1)).toHaveLength(2)
    expect(twice.document.parts).toHaveLength(2)
  })
})
