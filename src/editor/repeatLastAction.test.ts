import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createBoxMesh,
} from './primitives'
import { quaternionToEulerDegrees } from '../viewport/transformFields'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
} from './document'
import { EditorSession } from './session'
import { EMPTY_PART_VIEW_STATE, createPartViewState } from './editability'
import {
  describeRepeatAvailability,
  executeRepeatAction,
  initialRepeatState,
  recordRepeatAction,
  repeatActionLabel,
  repeatCommandEntry,
  syncRepeatGeneration,
  validateRepeatableAction,
  type RepeatableAction,
} from './repeatLastAction'

function fixture(): ProjectDocument {
  const group = createGroup({
    id: 'group-main', name: 'Main',
    transform: { ...createIdentityTransform(), position: { x: 0, y: 0, z: 0 } },
  })
  const make = (id: string, name: string, x: number) =>
    createPart({
      id, name, parentGroupId: 'group-main',
      transform: { ...createIdentityTransform(), position: { x, y: 0, z: 0 } },
      mesh: createBoxMesh({ idPrefix: id }),
    })
  return createProject({
    id: 'p', name: 'P',
    groups: [group],
    parts: [make('part-a', 'A', 0), make('part-b', 'B', 5)],
  })
}

function state(action: RepeatableAction | null, generation = 0) {
  return action === null
    ? initialRepeatState(generation)
    : recordRepeatAction(initialRepeatState(generation), action, generation)
}

describe('repeat last action (X6 trial)', () => {
  it('duplicates three independent parts via Repeat, each repeat nested on the latest copy with fresh ids', () => {
    const action: RepeatableAction = { kind: 'duplicate-part', nodeId: 'part-a' }
    const session = new EditorSession(fixture())
    const doc = () => session.document
    const availabilityFor = (selection: string) =>
      describeRepeatAvailability(state(action), doc(), {
        selectionNodeId: selection,
        viewState: EMPTY_PART_VIEW_STATE,
      })

    // Original duplicate of part-a.
    const first = availabilityFor('part-a')
    expect(first.available).toBe(true)
    const r1 = executeRepeatAction(doc(), action, 'part-a', EMPTY_PART_VIEW_STATE)
    expect(session.apply(() => r1.document)).toBe(true)
    // Repeat on the copy App would now select, twice more.
    const r2 = executeRepeatAction(doc(), action, r1.newNodeId, EMPTY_PART_VIEW_STATE)
    expect(session.apply(() => r2.document)).toBe(true)
    const r3 = executeRepeatAction(doc(), action, r2.newNodeId, EMPTY_PART_VIEW_STATE)
    expect(session.apply(() => r3.document)).toBe(true)

    const copyIds = [r1.newNodeId, r2.newNodeId, r3.newNodeId]
    expect(new Set(copyIds).size).toBe(3)
    expect(copyIds).not.toContain('part-a')
    for (const id of copyIds) {
      expect(doc().parts.some((p) => p.id === id)).toBe(true)
    }

    // Independence: moving one copy touches neither the others nor the source.
    const moved = {
      ...doc(),
      parts: doc().parts.map((p) =>
        p.id === r2.newNodeId
          ? { ...p, position: { ...p.position, x: 99 } }
          : p,
      ),
    }
    expect(moved.parts.find((p) => p.id === r1.newNodeId)?.position.x).toBe(0)
    expect(moved.parts.find((p) => p.id === r3.newNodeId)?.position.x).toBe(0)
    expect(moved.parts.find((p) => p.id === 'part-a')?.position.x).toBe(0)

    // Undo removes only the last repeat.
    expect(session.undo()).toBe(true)
    expect(doc().parts.some((p) => p.id === r3.newNodeId)).toBe(false)
    expect(doc().parts.some((p) => p.id === r2.newNodeId)).toBe(true)
    expect(doc().parts.some((p) => p.id === r1.newNodeId)).toBe(true)
    expect(session.canRedo).toBe(true)
  })

  it('labels from recorded params', () => {
    expect(repeatActionLabel({ kind: 'duplicate-part', nodeId: 'part-a' })).toBe('Repeat duplicate')
    expect(repeatActionLabel({ kind: 'duplicate-group', nodeId: 'group-main' })).toBe('Repeat duplicate group')
    expect(
      repeatActionLabel({ kind: 'duplicate-along-axis', nodeId: 'part-a', nodeKind: 'part', axis: 'x', spacing: 1, count: 3 }),
    ).toBe('Repeat duplicate along X ×3')
    expect(
      repeatActionLabel({ kind: 'numeric-move', nodeId: 'part-a', field: 'position-x', delta: 0.25 }),
    ).toBe('Repeat move +0.25 m X')
    expect(
      repeatActionLabel({ kind: 'numeric-move', nodeId: 'part-a', field: 'rotation-y', delta: -15 }),
    ).toBe('Repeat rotate -15° Y')
  })

  it('refuses locked and hidden targets with a reason and no partial apply', () => {
    const doc = fixture()
    const action: RepeatableAction = { kind: 'duplicate-part', nodeId: 'part-a' }
    const locked = createPartViewState({ lockedPartIds: ['part-a'] })
    const availability = describeRepeatAvailability(state(action), doc, {
      selectionNodeId: 'part-a', viewState: locked,
    })
    expect(availability.available).toBe(false)
    if (!availability.available) expect(availability.reason).toMatch(/Locked/)
    expect(() => executeRepeatAction(doc, action, 'part-a', locked)).toThrow(/Locked/)
    expect(doc.parts.map((p) => p.id)).toEqual(['part-a', 'part-b'])

    const hidden = createPartViewState({ hiddenPartIds: ['part-a'] })
    const hiddenAvailability = describeRepeatAvailability(state(action), doc, {
      selectionNodeId: 'part-a', viewState: hidden,
    })
    expect(hiddenAvailability.available).toBe(false)
    if (!hiddenAvailability.available) expect(hiddenAvailability.reason).toMatch(/Hidden/)
  })

  it('mixed locked+free group selection refuses the whole group repeat', () => {
    const doc = fixture()
    const action: RepeatableAction = { kind: 'duplicate-group', nodeId: 'group-main' }
    const mixed = createPartViewState({ lockedPartIds: ['part-b'] })
    const availability = describeRepeatAvailability(state(action), doc, {
      selectionNodeId: 'group-main', viewState: mixed,
    })
    expect(availability.available).toBe(false)
    if (!availability.available) expect(availability.reason).toMatch(/Locked/)
    expect(() => executeRepeatAction(doc, action, 'group-main', mixed)).toThrow()
    expect(doc.groups.map((g) => g.id)).toEqual(['group-main'])
  })

  it('duplicate-group repeat copies the subtree with fresh ids', () => {
    const doc = fixture()
    const action: RepeatableAction = { kind: 'duplicate-group', nodeId: 'group-main' }
    const result = executeRepeatAction(doc, action, 'group-main', EMPTY_PART_VIEW_STATE)
    expect(result.newNodeId).not.toBe('group-main')
    expect(result.document.groups.some((g) => g.id === result.newNodeId)).toBe(true)
    expect(result.document.parts).toHaveLength(4)
    const again = executeRepeatAction(result.document, action, result.newNodeId, EMPTY_PART_VIEW_STATE)
    expect(again.newNodeId).not.toBe(result.newNodeId)
  })

  it('clears on generation change and refuses to record across generations silently', () => {
    const action: RepeatableAction = { kind: 'duplicate-part', nodeId: 'part-a' }
    const recorded = state(action, 3)
    const cleared = syncRepeatGeneration(recorded, 4)
    expect(cleared).toEqual({ generation: 4, action: null })
    const availability = describeRepeatAvailability(cleared, fixture(), {
      selectionNodeId: 'part-a', viewState: EMPTY_PART_VIEW_STATE,
    })
    expect(availability.available).toBe(false)
    if (!availability.available) expect(availability.reason).toMatch(/No recorded action/)
    // Same generation is a no-op (identical object).
    expect(syncRepeatGeneration(recorded, 3)).toBe(recorded)
  })

  it('refuses during an active preview/drag gesture', () => {
    const action: RepeatableAction = { kind: 'duplicate-part', nodeId: 'part-a' }
    const availability = describeRepeatAvailability(state(action), fixture(), {
      selectionNodeId: 'part-a',
      viewState: EMPTY_PART_VIEW_STATE,
      gestureActive: true,
    })
    expect(availability.available).toBe(false)
    if (!availability.available) expect(availability.reason).toMatch(/Finish the current preview/)
  })

  it('refuses stale (deleted) and kind-mismatched targets', () => {
    const doc = fixture()
    const dupPart: RepeatableAction = { kind: 'duplicate-part', nodeId: 'part-a' }
    const stale = describeRepeatAvailability(state(dupPart), doc, {
      selectionNodeId: 'part-deleted', viewState: EMPTY_PART_VIEW_STATE,
    })
    expect(stale.available).toBe(false)
    if (!stale.available) expect(stale.reason).toMatch(/no longer exists/)

    const mismatch = describeRepeatAvailability(state(dupPart), doc, {
      selectionNodeId: 'group-main', viewState: EMPTY_PART_VIEW_STATE,
    })
    expect(mismatch.available).toBe(false)
    if (!mismatch.available) expect(mismatch.reason).toMatch(/select a part/)

    const move: RepeatableAction = { kind: 'numeric-move', nodeId: 'part-a', field: 'position-x', delta: 1 }
    const moveOnGroup = describeRepeatAvailability(state(move), doc, {
      selectionNodeId: 'group-main', viewState: EMPTY_PART_VIEW_STATE,
    })
    expect(moveOnGroup.available).toBe(false)
  })

  it('repeats a numeric move as a signed delta on the current part', () => {
    const doc = fixture()
    const action: RepeatableAction = { kind: 'numeric-move', nodeId: 'part-a', field: 'position-x', delta: 0.25 }
    const onB = executeRepeatAction(doc, action, 'part-b', EMPTY_PART_VIEW_STATE)
    expect(onB.document.parts.find((p) => p.id === 'part-b')?.position.x).toBe(5.25)
    expect(onB.document.parts.find((p) => p.id === 'part-a')?.position.x).toBe(0)
    // Same part again advances by the same delta.
    const again = executeRepeatAction(onB.document, action, 'part-b', EMPTY_PART_VIEW_STATE)
    expect(again.document.parts.find((p) => p.id === 'part-b')?.position.x).toBe(5.5)
  })

  it('rotation repeat applies the signed delta cumulatively (+15° twice = +30° orientation)', () => {
    const doc = fixture()
    const action: RepeatableAction = { kind: 'numeric-move', nodeId: 'part-a', field: 'rotation-y', delta: 15 }
    const once = executeRepeatAction(doc, action, 'part-b', EMPTY_PART_VIEW_STATE)
    const twice = executeRepeatAction(once.document, action, 'part-b', EMPTY_PART_VIEW_STATE)
    const rotation = twice.document.parts.find((p) => p.id === 'part-b')!.rotation
    const expected = new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(0, 1, 0),
      THREE.MathUtils.degToRad(30),
    )
    const actual = new THREE.Quaternion(rotation.x, rotation.y, rotation.z, rotation.w)
    // Quaternion compare up to sign: |dot| ≈ 1 means same orientation.
    expect(Math.abs(actual.dot(expected))).toBeCloseTo(1, 10)
    expect(quaternionToEulerDegrees(rotation).y).toBeCloseTo(30, 8)
    // Source part untouched.
    expect(doc.parts.find((p) => p.id === 'part-b')?.rotation).toEqual({
      x: 0, y: 0, z: 0, w: 1,
    })
  })

  it('repeats duplicate-along-axis through the X9 guarded path with fresh ids', () => {
    const doc = fixture()
    const action: RepeatableAction = {
      kind: 'duplicate-along-axis', nodeId: 'part-a', nodeKind: 'part',
      axis: 'x', spacing: 2, count: 3,
    }
    const first = executeRepeatAction(doc, action, 'part-a', EMPTY_PART_VIEW_STATE)
    expect(first.document.parts).toHaveLength(4)
    const second = executeRepeatAction(first.document, action, first.newNodeId, EMPTY_PART_VIEW_STATE)
    expect(second.document.parts).toHaveLength(6)
    expect(second.newNodeId).not.toBe(first.newNodeId)
  })

  it('redo branching: undo then a different recorded action replaces the record and clears redo', () => {
    const session = new EditorSession(fixture())
    const dup: RepeatableAction = { kind: 'duplicate-part', nodeId: 'part-a' }
    const r = executeRepeatAction(session.document, dup, 'part-a', EMPTY_PART_VIEW_STATE)
    session.apply(() => r.document)
    expect(session.undo()).toBe(true)
    expect(session.canRedo).toBe(true)

    const move: RepeatableAction = { kind: 'numeric-move', nodeId: 'part-a', field: 'position-x', delta: 1 }
    const recorded = recordRepeatAction(state(dup), move, 0)
    expect(recorded.action).toEqual(move)
    const moved = executeRepeatAction(session.document, move, 'part-a', EMPTY_PART_VIEW_STATE)
    session.apply(() => moved.document)
    // Session branching semantics untouched: the new edit cleared redo.
    expect(session.canRedo).toBe(false)
    expect(session.document.parts.find((p) => p.id === 'part-a')?.position.x).toBe(1)
  })

  it('record shape is JSON round-trippable and rejects callbacks, face indices and extra fields', () => {
    const actions: RepeatableAction[] = [
      { kind: 'duplicate-part', nodeId: 'part-a' },
      { kind: 'duplicate-group', nodeId: 'group-main' },
      { kind: 'duplicate-along-axis', nodeId: 'part-a', nodeKind: 'part', axis: 'y', spacing: -1.5, count: 4 },
      { kind: 'numeric-move', nodeId: 'part-a', field: 'rotation-z', delta: 30 },
    ]
    for (const action of actions) {
      const roundTripped = JSON.parse(JSON.stringify(action)) as unknown
      expect(roundTripped).toEqual(action)
      expect(() => validateRepeatableAction(roundTripped)).not.toThrow()
      // Only ids/numbers/strings — no function values anywhere.
      expect(Object.values(action).every((v) => typeof v !== 'function')).toBe(true)
    }
    expect(() =>
      validateRepeatableAction({ kind: 'duplicate-part', nodeId: 'part-a', run: () => {} }),
    ).toThrow(/unsupported field/)
    expect(() =>
      validateRepeatableAction({ kind: 'duplicate-part', nodeId: 'part-a', faceIndex: 2 }),
    ).toThrow(/unsupported field/)
    expect(() =>
      validateRepeatableAction({ kind: 'numeric-move', nodeId: 'part-a', field: 'position-x', delta: Number.NaN }),
    ).toThrow(/delta/)
    expect(() =>
      validateRepeatableAction({ kind: 'teleport', nodeId: 'part-a' }),
    ).toThrow(/Unsupported/)
  })

  it('Find entry carries no keyboard shortcut (accidental key repeat impossible)', () => {
    const available = describeRepeatAvailability(
      state({ kind: 'duplicate-part', nodeId: 'part-a' }),
      fixture(),
      { selectionNodeId: 'part-a', viewState: EMPTY_PART_VIEW_STATE },
    )
    const entry = repeatCommandEntry(available)
    expect(entry.id).toBe('repeat-last')
    expect(entry.label).toBe('Repeat duplicate')
    expect(entry.disabled).toBe(false)
    expect(Object.keys(entry)).not.toContain('shortcut')
    expect(Object.keys(entry)).not.toContain('keybinding')

    const unavailable = repeatCommandEntry(describeRepeatAvailability(
      initialRepeatState(0),
      fixture(),
      { selectionNodeId: 'part-a', viewState: EMPTY_PART_VIEW_STATE },
    ))
    expect(unavailable.disabled).toBe(true)
    expect(unavailable.unavailableReason).toMatch(/No recorded action/)
    expect(Object.keys(unavailable)).not.toContain('shortcut')
  })
})
