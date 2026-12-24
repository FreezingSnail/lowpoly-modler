import { describe, expect, it } from 'vitest'
import { boundArmDocument } from './partSkin.fixture'
import { EditorSession } from './session'
import { skinRecordFor, skinUnbindEdit } from './partSkin'
import {
  applyBindSpaceEditPlan, bindSpaceEdit, canEditBindSpace,
  planBindSpaceVertexEdit,
} from './bindSpaceEdit'

const tipEdit = { vertexId: 'v-tip', position: { x: 0, y: 2.5, z: 0 } }

describe('bind-space editing mode (S3)', () => {
  it('plans a preview and commits rest-space vertex moves keeping weight rows', () => {
    const bound = boundArmDocument()
    const plan = planBindSpaceVertexEdit(bound, 'part-arm', [tipEdit])
    expect(plan.ok).toBe(true)
    expect(plan.mode).toBe('bind-space')
    expect(plan.previewDocument).not.toBeNull()
    const previewPart = plan.previewDocument!.parts.find((p) => p.id === 'part-arm')!
    expect(previewPart.mesh.vertices.find((v) => v.id === 'v-tip')!.position).toEqual({ x: 0, y: 2.5, z: 0 })

    const applied = applyBindSpaceEditPlan(bound, plan)
    expect(applied.parts.find((p) => p.id === 'part-arm')!.mesh.vertices
      .find((v) => v.id === 'v-tip')!.position).toEqual({ x: 0, y: 2.5, z: 0 })
    expect(skinRecordFor(applied, 'part-arm')).toEqual(skinRecordFor(bound, 'part-arm'))
    // Input untouched.
    expect(bound.parts.find((p) => p.id === 'part-arm')!.mesh.vertices
      .find((v) => v.id === 'v-tip')!.position).toEqual({ x: 0, y: 2, z: 0 })
  })

  it('commits through the session as one undoable edit', () => {
    const session = new EditorSession(boundArmDocument())
    const plan = planBindSpaceVertexEdit(session.document, 'part-arm', [tipEdit])
    expect(session.apply(bindSpaceEdit(plan), 'Bind-space edit v-tip')).toBe(true)
    expect(session.document.parts.find((p) => p.id === 'part-arm')!.mesh.vertices
      .find((v) => v.id === 'v-tip')!.position.y).toBe(2.5)
    expect(session.undo()).toBe(true)
    expect(session.document.parts.find((p) => p.id === 'part-arm')!.mesh.vertices
      .find((v) => v.id === 'v-tip')!.position.y).toBe(2)
  })

  it('refuses rest edits in posed preview (mode or posed flag)', () => {
    const bound = boundArmDocument()
    for (const options of [{ mode: 'posed-preview' as const }, { posed: true }, { mode: 'posed-preview' as const, posed: true }]) {
      const plan = planBindSpaceVertexEdit(bound, 'part-arm', [tipEdit], options)
      expect(plan.ok).toBe(false)
      expect(plan.previewDocument).toBeNull()
      expect(plan.errors.join('; ')).toMatch(/posed preview|bind-space/)
      expect(() => applyBindSpaceEditPlan(bound, plan)).toThrow(/bind-space edit plan/)
    }
    expect(canEditBindSpace(bound, 'part-arm', 'bind-space')).toBe(true)
    expect(canEditBindSpace(bound, 'part-arm', 'posed-preview')).toBe(false)
  })

  it('refuses unknown vertices, duplicate edits and unskinned parts', () => {
    const bound = boundArmDocument()
    expect(planBindSpaceVertexEdit(bound, 'part-arm', [
      { vertexId: 'v-nope', position: { x: 0, y: 0, z: 0 } },
    ]).errors.join('; ')).toMatch(/no vertex "v-nope"/)
    expect(planBindSpaceVertexEdit(bound, 'part-arm', [tipEdit, tipEdit]).ok).toBe(false)
    expect(planBindSpaceVertexEdit(bound, 'part-arm', [
      { vertexId: 'v-tip', position: { x: NaN, y: 0, z: 0 } },
    ]).errors.join('; ')).toMatch(/finite/)
    const { skins: _drop, ...unskinned } = bound
    expect(planBindSpaceVertexEdit(unskinned as typeof bound, 'part-arm', [tipEdit])
      .errors.join('; ')).toMatch(/no native skin/)
  })

  it('rejects a stale plan after the vertex or skin changed', () => {
    const bound = boundArmDocument()
    const plan = planBindSpaceVertexEdit(bound, 'part-arm', [tipEdit])
    const moved = applyBindSpaceEditPlan(bound, plan)
    expect(() => applyBindSpaceEditPlan(moved, plan)).toThrow(/stale bind-space edit plan/)
    const unbound = { ...bound }
    delete unbound.skins
    expect(() => applyBindSpaceEditPlan(unbound, plan)).toThrow(/stale bind-space edit plan/)
  })

  it('session checkpoints preserve skin rows and matrix across restore and undo', () => {
    const session = new EditorSession(boundArmDocument())
    const before = skinRecordFor(session.document, 'part-arm')!
    const checkpoint = session.createCheckpoint('Bound arm')

    expect(session.apply(skinUnbindEdit('part-arm'))).toBe(true)
    expect(session.document.skins).toBeUndefined()

    const restored = session.restoreCheckpoint(checkpoint.id, session.revision)
    expect(restored.applied).toBe(true)
    expect(skinRecordFor(session.document, 'part-arm')).toEqual(before)
    expect(skinRecordFor(session.document, 'part-arm')!.meshToRigAtBind)
      .toEqual(before.meshToRigAtBind)
    expect(skinRecordFor(session.document, 'part-arm')!.rows).toEqual(before.rows)

    // Restore is one ordinary edit: undo returns to the unbound document.
    expect(session.undo()).toBe(true)
    expect(session.document.skins).toBeUndefined()
    expect(session.redo()).toBe(true)
    expect(skinRecordFor(session.document, 'part-arm')).toEqual(before)
  })
})
