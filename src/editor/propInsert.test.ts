import { describe, expect, it } from 'vitest'
import { createProject } from './document'
import { EditorSession } from './session'
import { createPropStarterDocument } from './projectTemplates'
import { commitPropInsert, planPropInsert, propRootFor } from './propInsert'
import { computeWorldVertexBounds } from '../viewport/dropToGround'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'

describe('static prop insertion', () => {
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
})
