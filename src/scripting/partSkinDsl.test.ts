import { describe, expect, it } from 'vitest'
import { boundArmDocument } from '../editor/partSkin.fixture'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { skinRecordFor } from '../editor/partSkin'
import { createLiveEditorApi } from './liveEditorApi'

function setup() {
  const session = new EditorSession(boundArmDocument())
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({}),
  })
  return { session, api }
}

const batchOf = (commands: unknown[]) => ({ dslVersion: 1, baseRevision: 0, commands })

describe('S3 skin guards in the DSL mutation paths', () => {
  it('transform-part on a bound part is refused atomically with the skin reason', () => {
    const { session, api } = setup()
    const result = api.execute(batchOf([
      { type: 'transform-part', partId: 'part-arm', position: { x: 1, y: 0, z: 0 } },
    ]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues[0].code).toBe('skinned-edit-blocked')
      expect(result.issues[0].message).toMatch(/"part-arm".*fixed|rebind/)
    }
    expect(session.revision).toBe(0)
    expect(skinRecordFor(session.document, 'part-arm')).toBeDefined()
  })

  it('resize-part (rescale) on a bound part is refused', () => {
    const { session, api } = setup()
    const result = api.execute(batchOf([
      { type: 'resize-part', partId: 'part-arm', axis: 'x', factor: 2 },
    ]))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.issues[0].code).toBe('skinned-edit-blocked')
    expect(session.revision).toBe(0)
  })

  it('reparent-node and set-pivot on a bound part are refused', () => {
    const { session, api } = setup()
    const reparent = api.execute(batchOf([
      { type: 'reparent-node', nodeId: 'part-arm', parentGroupId: 'g-shoulder' },
    ]))
    expect(reparent.ok).toBe(false)
    if (!reparent.ok) expect(reparent.issues[0].message).toMatch(/reparenting bound part "part-arm"/)
    const pivot = api.execute(batchOf([
      { type: 'set-pivot', partId: 'part-arm', pivot: { x: 0.5, y: 0, z: 0 } },
    ]))
    expect(pivot.ok).toBe(false)
    expect(session.revision).toBe(0)
  })

  it('clear-shared-rig is refused while skins reference its bindings', () => {
    const { session, api } = setup()
    const result = api.execute(batchOf([{ type: 'clear-shared-rig' }]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues[0].code).toBe('skinned-edit-blocked')
      expect(result.issues[0].message).toMatch(/"part-arm".*unregistered bindings/)
    }
    expect(session.document.sharedRig).toBeDefined()
  })

  it('delete-part on a bound part is refused naming the weight loss', () => {
    const { session, api } = setup()
    const result = api.execute(batchOf([{ type: 'delete-part', partId: 'part-arm' }]))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.issues[0].message).toMatch(/deleting bound part "part-arm".*weight rows/)
    expect(session.document.parts.some((p) => p.id === 'part-arm')).toBe(true)
  })

  it('duplicate-part rekeys skin rows onto the copy', () => {
    const { session, api } = setup()
    const result = api.execute(batchOf([
      { type: 'duplicate-part', partId: 'part-arm', newPartId: 'part-arm-copy' },
    ]))
    expect(result.ok).toBe(true)
    const copy = skinRecordFor(session.document, 'part-arm-copy')
    expect(copy).toBeDefined()
    expect(copy!.rows).toHaveLength(4)
    const copyPart = session.document.parts.find((p) => p.id === 'part-arm-copy')!
    const copyVertexIds = new Set(copyPart.mesh.vertices.map((v) => v.id))
    expect(copy!.rows.every((r) => copyVertexIds.has(r.vertexId))).toBe(true)
    expect(skinRecordFor(session.document, 'part-arm')!.rows).toHaveLength(4)
  })

  it('cut-face on a bound part is refused atomically (partId field)', () => {
    const { session, api } = setup()
    const before = session.document
    const result = api.execute(batchOf([
      { type: 'cut-face', partId: 'part-arm', faceId: 'f-front', direction: 0, fraction: 0.5 },
    ]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues[0].code).toBe('skinned-edit-blocked')
      expect(result.issues[0].message).toMatch(/cut-face on skinned part "part-arm".*weight rows/)
    }
    expect(session.revision).toBe(0)
    expect(session.document).toBe(before)
  })

  it('inset-face on a bound part is refused atomically (partId field)', () => {
    const { session, api } = setup()
    const before = session.document
    const result = api.execute(batchOf([
      { type: 'inset-face', partId: 'part-arm', faceId: 'f-front' },
    ]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues[0].code).toBe('skinned-edit-blocked')
      expect(result.issues[0].message).toMatch(/face-inset on skinned part "part-arm".*weight rows/)
    }
    expect(session.revision).toBe(0)
    expect(session.document).toBe(before)
  })

  it('pull-face on a bound part is refused atomically', () => {
    const { session, api } = setup()
    const before = session.document
    const result = api.execute(batchOf([
      { type: 'pull-face', partId: 'part-arm', faceId: 'f-front', distance: 0.5 },
    ]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues[0].code).toBe('skinned-edit-blocked')
      expect(result.issues[0].message).toMatch(/pull-face on skinned part "part-arm".*weight rows/)
    }
    expect(session.revision).toBe(0)
    expect(session.document).toBe(before)
  })

  it('set-part name/baseColor metadata stays allowed on bound parts', () => {
    const { session, api } = setup()
    const renamed = api.execute(batchOf([
      { type: 'set-part', partId: 'part-arm', name: 'Arm Renamed' },
    ]))
    expect(renamed.ok).toBe(true)
    expect(session.document.parts.find((p) => p.id === 'part-arm')!.name).toBe('Arm Renamed')
    expect(skinRecordFor(session.document, 'part-arm')).toBeDefined()
    const revision = session.revision
    const recolored = api.execute({ dslVersion: 1, baseRevision: revision, commands: [
      { type: 'set-part', partId: 'part-arm', baseColor: [10, 20, 30, 255] },
    ]})
    expect(recolored.ok).toBe(true)
    expect(skinRecordFor(session.document, 'part-arm')!.rows).toHaveLength(4)
  })

  it('move-vertices (bind-space vertex moves) stay allowed on bound parts', () => {
    const { session, api } = setup()
    const result = api.execute(batchOf([
      { type: 'move-vertices', partId: 'part-arm', vertexIds: ['v-tip'], delta: { x: 0, y: 0.5, z: 0 } },
    ]))
    expect(result.ok).toBe(true)
    expect(skinRecordFor(session.document, 'part-arm')!.rows).toHaveLength(4)
  })
})
