import { describe, expect, it } from 'vitest'
import { createGroup, createPart, createProject, type ProjectDocument } from '../editor/document'
import { captureSharedRig } from '../editor/sharedRig'
import { componentReplacementEdit, planComponentReplacement, RIG_SLOT_OCCUPANCY_KEY } from '../editor/componentReplacement'
import { planSkeletalConversion } from '../editor/skeletalRig'
import { EditorSession } from '../editor/session'
import {
  buildRigComponentReplacementSources,
  orderSlotsForRigReplacement,
  preferredRigSlotIdForSelection,
  rigComponentReplacementLiveContext,
  skeletalPlanSessionEdit,
} from './appRigIntegration'

function host(): ProjectDocument {
  const root = createGroup({ id: 'g-root', name: 'Car' })
  const wheel = createGroup({ id: 'g-wheel', name: 'Wheel', parentGroupId: 'g-root' })
  const door = createGroup({ id: 'g-door', name: 'Door', parentGroupId: 'g-root' })
  const old = createGroup({
    id: 'g-old', name: 'Old', parentGroupId: 'g-wheel',
    extras: { [RIG_SLOT_OCCUPANCY_KEY]: { slotId: 'wheel-mount', componentId: 'old', sourceId: 'old' } },
  })
  const tyre = createPart({ id: 'p-tyre', name: 'Tyre', parentGroupId: 'g-old' })
  const doc = createProject({
    id: 'host', name: 'Host', groups: [root, wheel, door, old], parts: [tyre],
    clips: [{ id: 'drive', name: 'Drive', endFrame: 4, loop: false, tracks: [{ nodeId: 'g-wheel', keys: [{ frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } }] }] }],
  })
  const cap = captureSharedRig(doc, 'g-root', 'car')
  return {
    ...cap,
    sharedRig: {
      ...cap.sharedRig!,
      slots: [
        { id: 'door-mount', anchorBinding: 'door', kinds: ['rigid'], required: false },
        { id: 'wheel-mount', anchorBinding: 'wheel', kinds: ['rigid'], required: true },
      ],
    },
  }
}

describe('preferredRigSlotIdForSelection', () => {
  it('prefills from occupant subtree, anchor control, or ancestor', () => {
    const doc = host()
    expect(preferredRigSlotIdForSelection(doc, 'p-tyre')).toBe('wheel-mount')
    expect(preferredRigSlotIdForSelection(doc, 'g-old')).toBe('wheel-mount')
    expect(preferredRigSlotIdForSelection(doc, 'g-door')).toBe('door-mount')
    expect(preferredRigSlotIdForSelection(doc, 'g-root')).toBeNull()
    expect(preferredRigSlotIdForSelection(doc, null)).toBeNull()
  })

  it('orders preferred slot first', () => {
    const slots = host().sharedRig!.slots!
    expect(orderSlotsForRigReplacement(slots, 'wheel-mount').map((s) => s.id)).toEqual(['wheel-mount', 'door-mount'])
    expect(orderSlotsForRigReplacement(slots, null).map((s) => s.id)).toEqual(['door-mount', 'wheel-mount'])
  })
})

describe('buildRigComponentReplacementSources', () => {
  it('project source first, props after, deduped, host excluded', () => {
    const doc = host()
    const propDoc = createProject({ id: 'wheel-prop', name: 'Wheel', clips: [] })
    const pickedDoc = createProject({ id: 'picked', name: 'Picked', clips: [] })
    const sources = buildRigComponentReplacementSources({
      hostDocument: doc,
      projectSource: { id: 'picked', name: 'Picked', kind: 'project', document: pickedDoc },
      propSources: [
        { id: 'wheel-prop', name: 'Wheel', kind: 'prop', revision: 3, document: propDoc },
        { id: 'wheel-prop', name: 'Dupe', kind: 'prop', document: propDoc },
        { id: 'host', name: 'Self', kind: 'project', document: doc },
      ],
    })
    expect(sources.map((s) => s.id)).toEqual(['picked', 'wheel-prop'])
    expect(sources[1].revision).toBe(3)
  })
})

describe('rigComponentReplacementLiveContext', () => {
  it('supplies live revision/generation/source + expectedSourceRevision; stale source revision rejects via session untouched; missing source returns null', () => {
    const doc = host()
    const srcDoc = createProject({ id: 'wheel-prop', name: 'Wheel', groups: [createGroup({ id: 's-root', name: 'W' })], clips: [] })
    const session = new EditorSession(doc)
    const res = planComponentReplacement(doc, {
      slotId: 'door-mount', sourceDocument: srcDoc, sourceKind: 'prop', sourceId: 'wheel-prop',
      sourceRevision: 3, expectedSourceRevision: 3,
      hostRevision: session.revision, previewRevision: session.revision, generation: session.generation,
    })
    expect(res.ok, JSON.stringify(res.diagnostics)).toBe(true)
    const plan = res.plan!
    const sources = [{ id: 'wheel-prop', name: 'Wheel', kind: 'prop' as const, revision: 3, document: srcDoc }]
    const ctx = rigComponentReplacementLiveContext({ plan, revision: session.revision, generation: session.generation, sources })
    expect(ctx).toEqual({
      revision: session.revision, generation: session.generation,
      sourceDocument: srcDoc, sourceRevision: 3, expectedSourceRevision: 3,
    })
    // Stale live source revision rejects atomically.
    const revBefore = session.revision
    expect(() => session.apply(componentReplacementEdit(plan, { ...ctx!, sourceRevision: 99 }), 'Swap')).toThrow(/stale source/)
    expect(session.document).toBe(doc); expect(session.revision).toBe(revBefore)
    // Live ctx accepts.
    expect(session.apply(componentReplacementEdit(plan, ctx!), 'Swap')).toBe(true)
    // Source no longer available -> null (App refuses before apply).
    expect(rigComponentReplacementLiveContext({ plan, revision: 0, generation: 0, sources: [] })).toBeNull()
  })
})

function arm(): ProjectDocument {
  const shoulder = createGroup({ id: 'g-shoulder', name: 'Shoulder' })
  const elbow = createGroup({ id: 'g-elbow', name: 'Elbow', parentGroupId: 'g-shoulder' })
  elbow.position = { x: 0, y: 1, z: 0 }
  elbow.pivot = { x: 0, y: 0.5, z: 0 }
  const a = createProject({ id: 'arm', name: 'Arm', groups: [shoulder, elbow] })
  return { ...a, sharedRig: captureSharedRig(a, 'g-shoulder', 'arm').sharedRig }
}

describe('skeletalPlanSessionEdit', () => {
  it('applies a ready plan as one undoable session edit; stale root rejects untouched', () => {
    const doc = arm()
    const plan = planSkeletalConversion(doc, { rootGroupId: 'g-shoulder' })
    expect(plan.ok).toBe(true)
    const session = new EditorSession(doc)
    expect(session.apply(skeletalPlanSessionEdit(plan), 'Apply skeletal profile')).toBe(true)
    expect(session.document.sharedRig?.profile).toBe('skin-v1')
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(doc)

    const withoutElbow: ProjectDocument = { ...doc, groups: doc.groups.filter((g) => g.id !== 'g-elbow') }
    expect(() => skeletalPlanSessionEdit(plan)(withoutElbow)).toThrow(/stale/i)
  })

  it('blocked plan rejects with first diagnostic', () => {
    const doc = host()
    const blocked = planSkeletalConversion({ ...doc, sharedRig: undefined }, { rootGroupId: 'missing' })
    expect(blocked.ok).toBe(false)
    expect(() => skeletalPlanSessionEdit(blocked)(doc)).toThrow(/not applicable/i)
  })
})
