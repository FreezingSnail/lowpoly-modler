import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type PartRecord,
  type ProjectDocument,
  type Transform,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createBoxMesh, createCylinderMesh } from '../editor/primitives'
import { createPartViewState } from '../editor/editability'
import { computeWorldVertexBounds } from './dropToGround'
import {
  alignPreviewEdit,
  applyAlignPlan,
  describeAlignDistributePlan,
  distributeParts,
  distributePartsEdit,
  planAlignPreview,
  planDistributePreview,
} from './alignDistributePreview'

function transform(overrides: Partial<Transform> = {}): Transform {
  return { ...createIdentityTransform(), ...overrides }
}

function boxPart(
  id: string,
  options: {
    parentGroupId?: string | null
    transform?: Transform
    scale?: { x: number; y: number; z: number }
  } = {},
): PartRecord {
  return createPart({
    id,
    name: id,
    parentGroupId: options.parentGroupId ?? null,
    transform: transform({
      ...(options.transform ?? {}),
      ...(options.scale ? { scale: options.scale } : {}),
    }),
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

function wheelPart(id: string, position: { x: number; y: number; z: number }): PartRecord {
  return createPart({
    id,
    name: id,
    transform: transform({ position }),
    mesh: createCylinderMesh({ idPrefix: id }),
  })
}

function centerOn(document: ProjectDocument, partId: string, axis: 'x' | 'y' | 'z'): number {
  const bounds = computeWorldVertexBounds(document, [partId])
  expect(bounds).not.toBeNull()
  return bounds!.center[axis]
}

describe('planAlignPreview', () => {
  it('reports per-part deltas to the last-selected anchor, anchor fixed', () => {
    const a = boxPart('part-a', { transform: transform({ position: { x: 0, y: 1, z: 0 } }) })
    const b = boxPart('part-b', { transform: transform({ position: { x: 4, y: 3, z: 0 } }) })
    const document = createProject({ parts: [a, b] })

    const result = planAlignPreview(document, [a.id, b.id], 'y')

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.plan.anchorId).toBe(b.id)
    expect(result.plan.anchorName).toBe('part-b')
    expect(result.plan.targetCenter).toBeCloseTo(3, 9)
    expect(result.plan.rows).toHaveLength(2)
    expect(result.plan.rows[0]).toMatchObject({ partId: a.id, delta: 2, fixed: false })
    expect(result.plan.rows[1]).toMatchObject({ partId: b.id, delta: 0, fixed: true })
    expect(result.plan.alreadyPlaced).toBe(false)
    expect(describeAlignDistributePlan(result.plan)).toContain('part-b')
    expect(describeAlignDistributePlan(result.plan)).toContain('last selected')
  })

  it('already aligned → zero deltas, apply returns same document, session records nothing', () => {
    const a = boxPart('part-a', { transform: transform({ position: { x: 1, y: 2, z: 0 } }) })
    const b = boxPart('part-b', { transform: transform({ position: { x: 1, y: -3, z: 5 } }) })
    const document = createProject({ parts: [a, b] })

    const result = planAlignPreview(document, [a.id, b.id], 'x')
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.plan.alreadyPlaced).toBe(true)
      expect(result.plan.rows.every((row) => row.delta === 0)).toBe(true)
    }
    expect(applyAlignPlan(document, [a.id, b.id], 'x')).toBe(document)

    const session = new EditorSession(document)
    const revisionBefore = session.revision
    expect(session.apply(alignPreviewEdit([a.id, b.id], 'x'))).toBe(false)
    expect(session.revision).toBe(revisionBefore)
    expect(session.canUndo).toBe(false)
  })

  it('different widths: centre align matches centres, not edges', () => {
    const small = boxPart('part-small', {
      transform: transform({ position: { x: 0, y: 0, z: 0 } }),
    })
    const big = boxPart('part-big', {
      transform: transform({ position: { x: 5, y: 0, z: 0 } }),
      scale: { x: 3, y: 1, z: 1 },
    })
    const document = createProject({ parts: [small, big] })

    const aligned = applyAlignPlan(document, [small.id, big.id], 'x')

    expect(centerOn(aligned, small.id, 'x')).toBeCloseTo(centerOn(aligned, big.id, 'x'), 9)
    // Widths preserved: moving to the big part's centre, not its edge.
    const smallSize = computeWorldVertexBounds(aligned, [small.id])!.size.x
    const bigSize = computeWorldVertexBounds(aligned, [big.id])!.size.x
    expect(bigSize).toBeGreaterThan(smallSize * 2)
    expect(centerOn(aligned, small.id, 'x')).toBeCloseTo(5, 9)
  })

  it('refuses fewer than two parts', () => {
    const a = boxPart('part-a')
    const document = createProject({ parts: [a] })
    const result = planAlignPreview(document, [a.id], 'x')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('two or more')
  })
})

describe('planDistributePreview / distributeParts', () => {
  it('equal centre spacing with endpoints fixed, endpoints byte-identical', () => {
    const first = boxPart('part-first', { transform: transform({ position: { x: 0, y: 0, z: 0 } }) })
    const middle = boxPart('part-middle', { transform: transform({ position: { x: 1, y: 0, z: 0 } }) })
    const last = boxPart('part-last', { transform: transform({ position: { x: 10, y: 0, z: 0 } }) })
    const document = createProject({ parts: [first, middle, last] })

    const result = planDistributePreview(document, [first.id, middle.id, last.id], 'x')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.plan.spacing).toBeCloseTo(5, 9)
    expect(result.plan.rows.map((r) => r.partId)).toEqual([first.id, middle.id, last.id])
    expect(result.plan.rows[1].targetCenter).toBeCloseTo(5, 9)
    expect(result.plan.rows[0].fixed && result.plan.rows[2].fixed).toBe(true)

    const distributed = distributeParts(document, [first.id, middle.id, last.id], 'x')
    expect(centerOn(distributed, middle.id, 'x')).toBeCloseTo(5, 9)
    // Endpoint records unchanged (same object reference in session terms).
    expect(distributed.parts.find((p) => p.id === first.id)).toBe(first)
    expect(distributed.parts.find((p) => p.id === last.id)).toBe(last)
  })

  it('stable ordering: shuffled selection input yields the same plan', () => {
    const a = boxPart('part-a', { transform: transform({ position: { x: 0, y: 0, z: 0 } }) })
    const b = boxPart('part-b', { transform: transform({ position: { x: 2, y: 0, z: 0 } }) })
    const c = boxPart('part-c', { transform: transform({ position: { x: 9, y: 0, z: 0 } }) })
    const document = createProject({ parts: [a, b, c] })

    const inOrder = planDistributePreview(document, [a.id, b.id, c.id], 'x')
    const shuffled = planDistributePreview(document, [c.id, a.id, b.id], 'x')
    expect(inOrder.ok && shuffled.ok).toBe(true)
    if (!inOrder.ok || !shuffled.ok) return
    expect(shuffled.plan.rows).toEqual(inOrder.plan.rows)

    const d1 = distributeParts(document, [a.id, b.id, c.id], 'x')
    const d2 = distributeParts(document, [c.id, a.id, b.id], 'x')
    expect(d2.parts).toEqual(d1.parts)
  })

  it('refuses fewer than three parts while align still allows two', () => {
    const a = boxPart('part-a', { transform: transform({ position: { x: 0, y: 0, z: 0 } }) })
    const b = boxPart('part-b', { transform: transform({ position: { x: 3, y: 0, z: 0 } }) })
    const document = createProject({ parts: [a, b] })

    const refused = planDistributePreview(document, [a.id, b.id], 'x')
    expect(refused.ok).toBe(false)
    if (!refused.ok) expect(refused.reason).toContain('three or more')
    expect(distributeParts(document, [a.id, b.id], 'x')).toBe(document)
    expect(planAlignPreview(document, [a.id, b.id], 'x').ok).toBe(true)
  })

  it('all centres equal → spacing 0 degenerate no-op disclosed, no NaN', () => {
    const parts = [0, 1, 2].map((i) =>
      boxPart(`part-${i}`, { transform: transform({ position: { x: 4, y: i * 3, z: 0 } }) }),
    )
    const document = createProject({ parts })
    const result = planDistributePreview(document, parts.map((p) => p.id), 'x')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.plan.degenerateZeroSpacing).toBe(true)
    expect(result.plan.alreadyPlaced).toBe(true)
    expect(result.plan.rows.every((row) => Number.isFinite(row.delta) && row.delta === 0)).toBe(true)
    expect(describeAlignDistributePlan(result.plan)).toContain('spacing 0')
    expect(distributeParts(document, parts.map((p) => p.id), 'x')).toBe(document)
  })

  it('already evenly distributed → apply is a no-op revision-wise', () => {
    const parts = [0, 2, 4].map((x, i) =>
      boxPart(`part-${i}`, { transform: transform({ position: { x, y: 0, z: 0 } }) }),
    )
    const document = createProject({ parts })
    const session = new EditorSession(document)
    const revisionBefore = session.revision
    expect(session.apply(distributePartsEdit(parts.map((p) => p.id), 'x'))).toBe(false)
    expect(session.revision).toBe(revisionBefore)
    expect(session.canUndo).toBe(false)
  })
})

describe('guards', () => {
  it('mixed visibility / locked: whole-op refusal with disclosed reason (existing align guard)', () => {
    const a = boxPart('part-a', { transform: transform({ position: { x: 0, y: 0, z: 0 } }) })
    const b = boxPart('part-b', { transform: transform({ position: { x: 3, y: 0, z: 0 } }) })
    const c = boxPart('part-c', { transform: transform({ position: { x: 6, y: 0, z: 0 } }) })
    const document = createProject({ parts: [a, b, c] })

    const hidden = createPartViewState({ hiddenPartIds: [b.id] })
    const alignResult = planAlignPreview(document, [a.id, b.id], 'x', hidden)
    expect(alignResult.ok).toBe(false)
    if (!alignResult.ok) expect(alignResult.reason).toContain('Hidden')

    const locked = createPartViewState({ lockedPartIds: [c.id] })
    const distResult = planDistributePreview(document, [a.id, b.id, c.id], 'x', locked)
    expect(distResult.ok).toBe(false)
    if (!distResult.ok) expect(distResult.reason).toContain('Locked')

    // Anchor (last selected) locked also refuses, matching handleAlign.
    const lockedAnchor = planAlignPreview(document, [a.id, b.id], 'x', createPartViewState({ lockedPartIds: [b.id] }))
    expect(lockedAnchor.ok).toBe(false)
  })

  it('nested rotated parents: align and distribute land on world targets within tolerance', () => {
    const parent = createGroup({
      id: 'group-rig',
      name: 'Rig',
      transform: transform({
        position: { x: 2, y: -1, z: 0.5 },
        rotation: { x: 0.2, y: 0.6, z: -0.3, w: 0.718 },
        scale: { x: 2, y: 0.5, z: 1.75 },
      }),
    })
    const mover = boxPart('part-mover', {
      parentGroupId: parent.id,
      transform: transform({ position: { x: -0.5, y: 0.25, z: 0.5 } }),
    })
    const middle = boxPart('part-middle', {
      parentGroupId: parent.id,
      transform: transform({ position: { x: 0.75, y: 0, z: 0 } }),
    })
    const anchor = boxPart('part-anchor', {
      parentGroupId: parent.id,
      transform: transform({ position: { x: 1.5, y: 0.5, z: -0.25 } }),
    })
    const document = createProject({ groups: [parent], parts: [mover, middle, anchor] })
    const ids = [mover.id, middle.id, anchor.id]
    const anchorXBefore = centerOn(document, anchor.id, 'x')
    const firstX = centerOn(document, mover.id, 'x')
    const lastX = centerOn(document, anchor.id, 'x')

    const aligned = applyAlignPlan(document, ids, 'x')
    for (const id of ids) {
      expect(centerOn(aligned, id, 'x')).toBeCloseTo(anchorXBefore, 6)
    }

    const distributed = distributeParts(document, ids, 'x')
    const centers = ids.map((id) => centerOn(distributed, id, 'x')).sort((p, q) => p - q)
    const expectedMiddle = (firstX + lastX) / 2
    expect(centers[1]).toBeCloseTo(expectedMiddle, 6)
    expect(centerOn(distributed, mover.id, 'x')).toBeCloseTo(firstX, 9)
    expect(centerOn(distributed, anchor.id, 'x')).toBeCloseTo(lastX, 9)
  })

  it('singular parent: would-be mover refuses AT PLAN TIME (apply defense-in-depth kept), no NaN', () => {
    const parent = createGroup({
      id: 'group-singular',
      name: 'Singular',
      transform: transform({ scale: { x: 0, y: 1, z: 1 } }),
    })
    const mover = boxPart('part-mover', {
      parentGroupId: parent.id,
      transform: transform({ position: { x: 0, y: 0, z: 0 } }),
    })
    const anchor = boxPart('part-anchor', {
      transform: transform({ position: { x: 3, y: 0, z: 0 } }),
    })
    const document = createProject({ groups: [parent], parts: [mover, anchor] })

    // M1: plan refuses up front, naming the singular mover.
    const planned = planAlignPreview(document, [mover.id, anchor.id], 'x')
    expect(planned.ok).toBe(false)
    if (!planned.ok) {
      expect(planned.reason).toContain('part-mover')
      expect(planned.reason).toContain('singular')
    }
    // Apply remains safe (defense-in-depth): unchanged document, no NaN.
    const result = applyAlignPlan(document, [mover.id, anchor.id], 'x')
    expect(result).toBe(document)
    for (const part of result.parts) {
      expect(Number.isFinite(part.position.x)).toBe(true)
    }

    // Distribute: singular MIDDLE (would move) also refuses at plan time.
    // (A singular endpoint is fixed and must not refuse — covered below.)
    const start = boxPart('part-start', {
      transform: transform({ position: { x: -5, y: 0, z: 0 } }),
    })
    const singularMid = boxPart('part-singular-mid', {
      parentGroupId: parent.id,
      transform: transform({ position: { x: 1, y: 0, z: 0 } }),
    })
    const end = boxPart('part-end', {
      transform: transform({ position: { x: 10, y: 0, z: 0 } }),
    })
    const doc3 = createProject({ groups: [parent], parts: [start, singularMid, end] })
    const dist = planDistributePreview(doc3, [start.id, singularMid.id, end.id], 'x')
    expect(dist.ok).toBe(false)
    if (!dist.ok) expect(dist.reason).toContain('part-singular-mid')
  })

  it('singular fixed parts do not refuse: singular anchor (align) and singular endpoint (distribute)', () => {
    const parent = createGroup({
      id: 'group-singular',
      name: 'Singular',
      transform: transform({
        position: { x: 3, y: 0, z: 0 },
        scale: { x: 0, y: 1, z: 1 },
      }),
    })
    // Singular anchor never moves → align plans and applies.
    const anchor = boxPart('part-anchor', {
      parentGroupId: parent.id,
      transform: transform({ position: { x: 3, y: 0, z: 0 } }),
    })
    const mover = boxPart('part-mover', {
      transform: transform({ position: { x: 0, y: 0, z: 0 } }),
    })
    const document = createProject({ groups: [parent], parts: [mover, anchor] })
    expect(planAlignPreview(document, [mover.id, anchor.id], 'x').ok).toBe(true)
    const aligned = applyAlignPlan(document, [mover.id, anchor.id], 'x')
    expect(centerOn(aligned, mover.id, 'x')).toBeCloseTo(centerOn(aligned, anchor.id, 'x'), 9)

    // Singular distribute endpoint (first by centre, fixed) does not refuse;
    // the healthy middle still moves to the midpoint. Separate origin parent
    // keeps centres at 0 / 1 / 10.
    const startParent = createGroup({
      id: 'group-singular-start',
      name: 'SingularStart',
      transform: transform({ scale: { x: 0, y: 1, z: 1 } }),
    })
    const start = boxPart('part-start', {
      parentGroupId: startParent.id,
      transform: transform({ position: { x: 0, y: 0, z: 0 } }),
    })
    const middle = boxPart('part-middle', {
      transform: transform({ position: { x: 1, y: 0, z: 0 } }),
    })
    const end = boxPart('part-end', {
      transform: transform({ position: { x: 10, y: 0, z: 0 } }),
    })
    const doc3 = createProject({ groups: [startParent], parts: [start, middle, end] })
    const planned = planDistributePreview(doc3, [start.id, middle.id, end.id], 'x')
    expect(planned.ok).toBe(true)
    const distributed = distributeParts(doc3, [start.id, middle.id, end.id], 'x')
    expect(distributed.parts.find((p) => p.id === start.id)).toBe(start)
    expect(centerOn(distributed, middle.id, 'x')).toBeCloseTo(5, 9)
  })

  it('singular already-placed mover (|delta| < EPS) plans ok', () => {
    const parent = createGroup({
      id: 'group-singular',
      name: 'Singular',
      transform: transform({ scale: { x: 0, y: 1, z: 1 } }),
    })
    // The ×0 parent collapses the mover's world X centre to the parent
    // origin (0); the anchor sits at X 0 too → nothing would move.
    const mover = boxPart('part-mover', {
      parentGroupId: parent.id,
      transform: transform({ position: { x: 2, y: 0, z: 0 } }),
    })
    const anchor = boxPart('part-anchor', {
      transform: transform({ position: { x: 0, y: 5, z: 0 } }),
    })
    const document = createProject({ groups: [parent], parts: [mover, anchor] })
    const planned = planAlignPreview(document, [mover.id, anchor.id], 'x')
    expect(planned.ok).toBe(true)
    if (planned.ok) expect(planned.plan.alreadyPlaced).toBe(true)
    expect(applyAlignPlan(document, [mover.id, anchor.id], 'x')).toBe(document)
  })

  it('endpoint ties: selection order decides the fixed endpoint (documented choice)', () => {
    const a = boxPart('part-a', { transform: transform({ position: { x: 0, y: 0, z: 0 } }) })
    const b = boxPart('part-b', { transform: transform({ position: { x: 0, y: 0, z: 0 } }) })
    const c = boxPart('part-c', { transform: transform({ position: { x: 10, y: 0, z: 0 } }) })
    const document = createProject({ parts: [a, b, c] })

    // [A,B,C]: A selected first among the tied starts → A fixed, B moves to 5.
    const ab = planDistributePreview(document, [a.id, b.id, c.id], 'x')
    expect(ab.ok).toBe(true)
    if (!ab.ok) return
    expect(ab.plan.startEndpointTieName).toBe('part-a')
    expect(ab.plan.rows[0]).toMatchObject({ partId: a.id, fixed: true })
    expect(ab.plan.rows[1]).toMatchObject({ partId: b.id, fixed: false })
    expect(ab.plan.rows[1].targetCenter).toBeCloseTo(5, 9)
    expect(describeAlignDistributePlan(ab.plan)).toContain('Endpoint tie: part-a fixed')

    const distributedAB = distributeParts(document, [a.id, b.id, c.id], 'x')
    expect(distributedAB.parts.find((p) => p.id === a.id)).toBe(a)
    expect(centerOn(distributedAB, b.id, 'x')).toBeCloseTo(5, 9)

    // [B,A,C]: B selected first among the tied starts → B fixed, A moves to 5.
    const ba = planDistributePreview(document, [b.id, a.id, c.id], 'x')
    expect(ba.ok).toBe(true)
    if (!ba.ok) return
    expect(ba.plan.startEndpointTieName).toBe('part-b')
    expect(ba.plan.rows[0]).toMatchObject({ partId: b.id, fixed: true })
    expect(describeAlignDistributePlan(ba.plan)).toContain('Endpoint tie: part-b fixed')

    const distributedBA = distributeParts(document, [b.id, a.id, c.id], 'x')
    expect(distributedBA.parts.find((p) => p.id === b.id)).toBe(b)
    expect(centerOn(distributedBA, a.id, 'x')).toBeCloseTo(5, 9)
  })

  it('vertex-less part: preview refuses with reason instead of NaN', () => {
    const empty = createPart({ id: 'part-empty', name: 'Empty' })
    const a = boxPart('part-a', { transform: transform({ position: { x: 0, y: 0, z: 0 } }) })
    const document = createProject({ parts: [a, empty] })
    const result = planAlignPreview(document, [a.id, empty.id], 'x')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('no measurable bounds')
  })
})

describe('one undo per op, cancel = no commit (demo: three wheels)', () => {
  it('align Y centres → distribute X equally → switch axis preview → undo once per op', () => {
    const w1 = wheelPart('wheel-1', { x: 0, y: 0.4, z: 0 })
    const w2 = wheelPart('wheel-2', { x: 1.2, y: 0.9, z: 0 })
    const w3 = wheelPart('wheel-3', { x: 5, y: 0.2, z: 0 })
    const start = createProject({ parts: [w1, w2, w3] })
    const ids = [w1.id, w2.id, w3.id]
    const session = new EditorSession(start)

    // Cancel: planning alone must not commit or record history.
    const revisionBefore = session.revision
    expect(planAlignPreview(session.document, ids, 'y').ok).toBe(true)
    expect(session.revision).toBe(revisionBefore)
    expect(session.canUndo).toBe(false)
    expect(session.document).toBe(start)

    // Align Y centres to the last-selected wheel (wheel-3).
    expect(session.apply(alignPreviewEdit(ids, 'y'))).toBe(true)
    for (const id of ids) {
      expect(centerOn(session.document, id, 'y')).toBeCloseTo(centerOn(session.document, w3.id, 'y'), 9)
    }
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)

    // Re-apply align, then distribute X with endpoints fixed.
    expect(session.apply(alignPreviewEdit(ids, 'y'))).toBe(true)
    const alignedAgain = session.document
    const w3BeforeDistribute = session.document.parts.find((p) => p.id === w3.id)
    expect(session.apply(distributePartsEdit(ids, 'x'))).toBe(true)
    const centers = ids.map((id) => centerOn(session.document, id, 'x'))
    expect(centers[1]).toBeCloseTo((centers[0] + centers[2]) / 2, 9)
    expect(session.document.parts.find((p) => p.id === w3.id)).toBe(w3BeforeDistribute)
    expect(session.document.parts.find((p) => p.id === w1.id)).toBe(
      alignedAgain.parts.find((p) => p.id === w1.id),
    )

    // Switch axis preview (Z) — read-only, no commit from planning.
    const revisionAfterDistribute = session.revision
    const zPlan = planDistributePreview(session.document, ids, 'z')
    expect(zPlan.ok).toBe(true)
    expect(session.revision).toBe(revisionAfterDistribute)

    // Undo once per op: first undo removes distribute only.
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(alignedAgain)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})
