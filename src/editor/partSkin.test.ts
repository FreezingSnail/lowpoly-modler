import { describe, expect, it } from 'vitest'
import { validateProjectDocument, type ProjectDocument } from './document'
import { armDocument, armRows, boundArmDocument } from './partSkin.fixture'
import { clipPoseOverrides } from './animationPose'
import { EditorSession } from './session'
import { deleteNode } from './partEdits'
import { moveVerticesProportionally } from './editCorners'
import { encodeProjectArchive, decodeProjectArchive } from '../storage/projectArchive'
import {
  applySkinBindPlan, applySkinUnbindPlan, duplicateSkinRecordForPart,
  moveSkinBoundVertex, partSkinsEqual, persistedSkinBind, planSkinBind,
  planSkinUnbind, remapSkinRowsWithProvenance, skinBindEdit, skinEditBlockReason,
  skinRecordFor, skinUnbindEdit, skinnedExportBlockReason, splitEdgeProvenance,
  validatePartSkinRecords, type PartSkinRecord,
} from './partSkin'
import {
  createSkinBind, evaluateSkinVertex,
} from './skinDeformation'

function elbowBent(doc: ProjectDocument) {
  return clipPoseOverrides(doc, doc.clips[0], 24)
}
function rest(doc: ProjectDocument) {
  return clipPoseOverrides(doc, doc.clips[0], 0)
}
const close = (p: { x: number; y: number; z: number }, x: number, y: number, z = 0) => {
  expect(p.x).toBeCloseTo(x, 9); expect(p.y).toBeCloseTo(y, 9); expect(p.z).toBeCloseTo(z, 9)
}

describe('persistent skin bind transactions (S3)', () => {
  it('binds atomically: record stamped with family, rest snapshot, bind-space mode', () => {
    const doc = armDocument()
    const plan = planSkinBind(doc, 'part-arm', armRows)
    expect(plan.ok).toBe(true)
    expect(plan.editSpace).toBe('bind-space')
    expect(plan.record?.meshToRigAtBind).toHaveLength(16)
    const bound = applySkinBindPlan(doc, plan)
    const record = skinRecordFor(bound, 'part-arm')!
    expect(record.family.namespace).toBe(bound.sharedRig!.exportNamespace)
    expect(record.family.profile).toBe('skin-v1')
    expect(record.family.layoutDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(record.editSpace).toBe('bind-space')
    expect(record.rows.find((r) => r.vertexId === 'v-tip')?.influences)
      .toEqual([{ joint: 'shoulder', weight: 0.5 }, { joint: 'elbow', weight: 0.5 }])
    // Input untouched (pure transaction).
    expect(doc.skins).toBeUndefined()
    expect(validateProjectDocument(bound)).toEqual([])
  })

  it('persisted skin evaluates the same bend as the transient S2 bind', () => {
    const bound = boundArmDocument()
    const persisted = persistedSkinBind(bound, 'part-arm')!
    expect(persisted.ok).toBe(true)
    const transient = createSkinBind(bound, 'part-arm', armRows)
    expect(transient.ok).toBe(true)
    if (!persisted.ok || !transient.ok) return
    for (const vertexId of ['v-base', 'v-elbow', 'v-tip', 'v-side']) {
      const a = evaluateSkinVertex(persisted.bind, bound, vertexId, elbowBent(bound))
      const b = evaluateSkinVertex(transient.bind, bound, vertexId, elbowBent(bound))
      close(a, b.x, b.y, b.z)
    }
    // Analytic: 50/50 tip lands at (-0.5, 1.5, 0).
    close(evaluateSkinVertex(persisted.bind, bound, 'v-tip', elbowBent(bound)), -0.5, 1.5)
  })

  it('stale plan fails atomically with no partial mutation', () => {
    const doc = armDocument()
    const plan = planSkinBind(doc, 'part-arm', armRows)
    const moved = {
      ...doc,
      parts: doc.parts.map((p) => ({ ...p, position: { x: 5, y: 0, z: 0 } })),
    }
    expect(() => applySkinBindPlan(moved, plan)).toThrow(/stale skin bind plan/)
    expect(moved.skins).toBeUndefined()
    // Applying twice: second application sees the existing skin → stale.
    const once = applySkinBindPlan(doc, plan)
    expect(() => applySkinBindPlan(once, plan)).toThrow(/stale/)
  })

  it('unbind removes the record safely and rebind requires explicit adoption after family change', () => {
    const bound = boundArmDocument()
    const unbound = applySkinUnbindPlan(bound, planSkinUnbind(bound, 'part-arm'))
    expect(unbound.skins).toBeUndefined()
    expect(validateProjectDocument(unbound)).toEqual([])

    // Simulate a live family revision bump.
    const revved: ProjectDocument = {
      ...bound,
      sharedRig: {
        ...bound.sharedRig!,
        family: { namespace: bound.sharedRig!.exportNamespace, revision: 2, profile: 'skin-v1' },
      },
    }
    const issues = validatePartSkinRecords(revved)
    expect(issues.some((i) => /rebind/.test(i.message))).toBe(true)
    const refused = planSkinBind(revved, 'part-arm', armRows)
    expect(refused.ok).toBe(false)
    expect(refused.errors.join(' ')).toMatch(/adoptFamilyRevision/)
    const adopted = planSkinBind(revved, 'part-arm', armRows, { adoptFamilyRevision: true })
    expect(adopted.ok).toBe(true)
    expect(adopted.record?.family.revision).toBe(2)
  })

  it('undo/redo through the session restores the exact skin state', () => {
    const doc = armDocument()
    const session = new EditorSession(doc)
    const plan = planSkinBind(doc, 'part-arm', armRows)
    expect(session.apply(skinBindEdit(plan))).toBe(true)
    const afterBind = session.document
    expect(afterBind.skins).toHaveLength(1)
    expect(session.undo()).toBe(true)
    expect(session.document.skins).toBeUndefined()
    expect(session.redo()).toBe(true)
    expect(partSkinsEqual(session.document.skins, afterBind.skins)).toBe(true)
    expect(session.apply(skinUnbindEdit('part-arm'))).toBe(true)
    expect(session.document.skins).toBeUndefined()
    expect(session.undo()).toBe(true)
    expect(partSkinsEqual(session.document.skins, afterBind.skins)).toBe(true)
  })
})

describe('malformed persisted weights', () => {
  const mutations: Array<[string, (r: PartSkinRecord) => void, RegExp]> = [
    ['NaN weight', (r) => { r.rows[0].influences[0].weight = NaN }, /v-base.*non-finite|non-finite.*shoulder/],
    ['negative weight', (r) => { r.rows[0].influences[0].weight = -0.5 }, /non-positive/],
    ['bad sum', (r) => { r.rows[0].influences[0].weight = 0.5 }, /sum to 0\.5/],
    ['unknown binding', (r) => { r.rows[0].influences[0].joint = 'nope' }, /unregistered binding "nope"/],
    ['duplicate influence', (r) => { r.rows[2].influences.push({ joint: 'shoulder', weight: 0.1 }) }, /duplicates joint "shoulder"/],
    ['too many influences', (r) => { r.rows[2].influences = ['shoulder', 'elbow', 'shoulder', 'elbow', 'shoulder'].map((joint) => ({ joint, weight: 0.2 })) }, /max is 4/],
    ['missing row', (r) => { r.rows = r.rows.filter((x) => x.vertexId !== 'v-side') }, /vertex "v-side" has no skin row/],
    ['unknown vertex row', (r) => { r.rows.push({ vertexId: 'v-ghost', influences: [{ joint: 'elbow', weight: 1 }] }) }, /unknown source vertex "v-ghost"/],
    ['bad matrix', (r) => { r.meshToRigAtBind = [1, 2, 3] }, /16 finite numbers/],
    ['singular matrix', (r) => { r.meshToRigAtBind = new Array(16).fill(0) }, /singular/],
  ]
  for (const [name, mutate, pattern] of mutations) {
    it(`rejects ${name} naming part/vertex/joint`, () => {
      const bound = boundArmDocument()
      const record = structuredClone(skinRecordFor(bound, 'part-arm')!)
      mutate(record)
      const bad: ProjectDocument = { ...bound, skins: [record] }
      const issues = validatePartSkinRecords(bad)
      expect(issues.length).toBeGreaterThan(0)
      expect(issues.map((i) => i.message).join('\n')).toMatch(pattern)
      expect(issues[0].message).toContain('part-arm')
    })
  }
})

describe('edit protection and provenance (S3)', () => {
  it('moving a vertex (id preserved) keeps weights, incl. through moveVerticesProportionally', () => {
    const bound = boundArmDocument()
    const moved = moveSkinBoundVertex(bound, 'part-arm', 'v-tip', { x: 0, y: 3, z: 0 })
    expect(partSkinsEqual(moved.skins, bound.skins)).toBe(true)
    expect(moved.parts[0].mesh.vertices.find((v) => v.id === 'v-tip')?.position).toEqual({ x: 0, y: 3, z: 0 })
    const proportional = moveVerticesProportionally(bound, 'part-arm', ['v-tip'], { x: 0, y: 1, z: 0 }, { radius: 0.5 }).document
    expect(partSkinsEqual(proportional.skins, bound.skins)).toBe(true)
    expect(() => moveSkinBoundVertex(bound, 'part-arm', 'v-ghost', { x: 0, y: 0, z: 0 })).toThrow(/no vertex/)
  })

  it('UV/material edits do not change weights', () => {
    const bound = boundArmDocument()
    const edited = structuredClone(bound)
    for (const face of edited.parts[0].mesh.faces) {
      face.baseColor = [1, 2, 3, 255]
      face.uvs = face.vertexIds.map(() => ({ u: 0.25, v: 0.75 }))
    }
    expect(partSkinsEqual(edited.skins, bound.skins)).toBe(true)
    expect(skinEditBlockReason(bound, 'part-arm', 'uv-edit')).toBeNull()
    expect(skinEditBlockReason(bound, 'part-arm', 'material-edit')).toBeNull()
    expect(skinEditBlockReason(bound, 'part-arm', 'vertex-move')).toBeNull()
  })

  it('topology operations without provenance are refused naming the loss', () => {
    const bound = boundArmDocument()
    for (const op of ['weld', 'generator-refresh', 'linked-refresh', 'boolean', 'simplify', 'face-delete'] as const) {
      const reason = skinEditBlockReason(bound, 'part-arm', op)
      expect(reason, op).toMatch(/part-arm/)
      expect(reason).toMatch(/would be lost|no tested/)
    }
    expect(skinEditBlockReason(bound, 'part-arm', 'split-edge')).toMatch(/provenance/)
    expect(skinEditBlockReason(bound, 'part-arm', 'rest-move')).toMatch(/fixed|rebind/)
    expect(skinEditBlockReason(bound, 'part-arm', 'component-insert')).toMatch(/weighted/)
    // Unskinned parts are unaffected.
    const plain = armDocument()
    expect(skinEditBlockReason(plain, 'part-arm', 'weld')).toBeNull()
  })

  it('split-edge provenance interpolates endpoint weights and prunes with reported loss', () => {
    const bound = boundArmDocument()
    // Simulate the split: new vertex v-mid exists on the part.
    const withMid: ProjectDocument = {
      ...bound,
      parts: bound.parts.map((p) => ({
        ...p,
        mesh: { ...p.mesh, vertices: [...p.mesh.vertices, { id: 'v-mid', position: { x: 0, y: 1.5, z: 0 } }] },
      })),
    }
    const identity = ['v-base', 'v-elbow', 'v-tip', 'v-side'].map((vertexId) => ({
      newVertexId: vertexId,
      sources: [{ vertexId, coefficient: 1 }],
    }))
    // Without full coverage (v-mid missing) the remap refuses atomically.
    expect(() => remapSkinRowsWithProvenance(withMid, 'part-arm', identity)).toThrow(/does not cover vertex "v-mid"/)
    // v-mid = midpoint of v-elbow (elbow 1) and v-tip (.5/.5) → elbow .75, shoulder .25.
    const { document: remapped, report } = remapSkinRowsWithProvenance(withMid, 'part-arm', [
      ...identity,
      splitEdgeProvenance('v-elbow', 'v-tip', 'v-mid', 0.5),
    ])
    const row = skinRecordFor(remapped, 'part-arm')!.rows.find((r) => r.vertexId === 'v-mid')!
    expect(row.influences).toEqual([
      { joint: 'elbow', weight: 0.75 },
      { joint: 'shoulder', weight: 0.25 },
    ])
    expect(report.rowsWritten).toBe(5)
    expect(validateProjectDocument(remapped)).toEqual([])
    // Pruning below .3 drops shoulder .25, reports loss, renormalizes to elbow 1.
    const pruned = remapSkinRowsWithProvenance(withMid, 'part-arm', [
      ...identity,
      splitEdgeProvenance('v-elbow', 'v-tip', 'v-mid', 0.5),
    ], { pruneBelow: 0.3 })
    expect(pruned.report.prunedLoss).toBeCloseTo(0.25, 12)
    expect(pruned.report.prunedInfluences).toBe(1)
    expect(skinRecordFor(pruned.document, 'part-arm')!.rows.find((r) => r.vertexId === 'v-mid')!.influences)
      .toEqual([{ joint: 'elbow', weight: 1 }])
    // Excessive prune loss refuses.
    expect(() => remapSkinRowsWithProvenance(withMid, 'part-arm', [
      ...identity,
      splitEdgeProvenance('v-elbow', 'v-tip', 'v-mid', 0.5),
    ], { pruneBelow: 0.3, maxPruneLoss: 0.1 })).toThrow(/would prune/)
    // Unknown source refuses.
    expect(() => remapSkinRowsWithProvenance(withMid, 'part-arm', [
      ...identity,
      { newVertexId: 'v-mid', sources: [{ vertexId: 'v-ghost', coefficient: 1 }] },
    ])).toThrow(/no weight row/)
  })

  it('duplication rekeys every row and refuses an incomplete map', () => {
    const bound = boundArmDocument()
    const record = skinRecordFor(bound, 'part-arm')!
    const map = new Map(record.rows.map((r) => [r.vertexId, `${r.vertexId}-copy`]))
    const copy = duplicateSkinRecordForPart(record, 'part-arm-copy', map)
    expect(copy.partId).toBe('part-arm-copy')
    expect(copy.rows.map((r) => r.vertexId)).toEqual(['v-base-copy', 'v-elbow-copy', 'v-tip-copy', 'v-side-copy'])
    expect(copy.rows[2].influences).toEqual(record.rows[2].influences)
    expect(() => duplicateSkinRecordForPart(record, 'x', new Map())).toThrow(/no new vertex id/)
    expect(skinEditBlockReason(bound, 'part-arm', 'duplicate')).toMatch(/rekey/)
  })

  it('deleting the bound part or a rig control is blocked; deletion works after unbind', () => {
    const bound = boundArmDocument()
    expect(() => deleteNode(bound, 'part-arm')).toThrow(/would drop its skin/)
    expect(() => deleteNode(bound, 'g-elbow')).toThrow(/unbind|unregistered/)
    const unbound = applySkinUnbindPlan(bound, planSkinUnbind(bound, 'part-arm'))
    const after = deleteNode(unbound, 'part-arm')
    expect(after.parts).toHaveLength(0)
    expect(after.skins).toBeUndefined()
  })

  it('rest placement change is caught by validation and persisted evaluation refuses', () => {
    const bound = boundArmDocument()
    const rescaled: ProjectDocument = {
      ...bound,
      parts: bound.parts.map((p) => ({ ...p, position: { x: 2, y: 0, z: 0 } })),
    }
    const issues = validatePartSkinRecords(rescaled)
    expect(issues.some((i) => /rest placement changed/.test(i.message))).toBe(true)
    const evalResult = persistedSkinBind(rescaled, 'part-arm')!
    expect(evalResult.ok).toBe(false)
    // Generator refresh on the bound part is blocked with its reason.
    expect(skinEditBlockReason(bound, 'part-arm', 'generator-refresh')).toMatch(/blocked/)
  })

  it('static export of a skinned project is refused with a reason; legacy docs pass', () => {
    expect(skinnedExportBlockReason(boundArmDocument())).toMatch(/silently drop/)
    expect(skinnedExportBlockReason(armDocument())).toBeNull()
  })
})

describe('wrong-family persisted skins (S3 drift)', () => {
  function withFamily(mutate: (f: PartSkinRecord['family']) => void): ProjectDocument {
    const bound = boundArmDocument()
    const record = skinRecordFor(bound, 'part-arm')!
    const family = { ...record.family }
    mutate(family)
    return {
      ...bound,
      skins: bound.skins!.map((s) => s.partId === 'part-arm' ? { ...s, family } : s),
    }
  }
  it.each([
    ['namespace', (f: PartSkinRecord['family']) => { f.namespace = 'other-namespace' }, /family\.namespace.*part "part-arm".*other-namespace/],
    ['profile', (f: PartSkinRecord['family']) => { f.profile = 'rigid-v1' }, /family\.profile.*part "part-arm".*rigid-v1/],
    ['revision', (f: PartSkinRecord['family']) => { f.revision += 1 }, /family\.revision.*part "part-arm".*revision/],
    ['digest', (f: PartSkinRecord['family']) => { f.layoutDigest = '0'.repeat(64) }, /family\.layoutDigest.*part "part-arm".*does not match/],
  ])('validate + persistedSkinBind refuse mismatched %s', (_label, mutate, pattern) => {
    const doc = withFamily(mutate)
    const issues = validatePartSkinRecords(doc)
    expect(issues.some((i) => pattern.test(`${i.path} ${i.message}`))).toBe(true)
    const bind = persistedSkinBind(doc, 'part-arm')
    expect(bind?.ok).toBe(false)
    expect(bind?.errors.map((e) => e.message).join('; ')).toMatch(/"part-arm".*mismatched rig family|does not match/)
  })
  it('matching family validates and binds', () => {
    const bound = boundArmDocument()
    expect(validatePartSkinRecords(bound).filter((i) => i.path.startsWith('skins'))).toEqual([])
    expect(persistedSkinBind(bound, 'part-arm')?.ok).toBe(true)
  })
})

describe('S3 demo: commit, save/reopen, move vertex in rest, same bend', () => {
  it('committed arm skin survives archive round-trip and bends identically after a rest vertex move', () => {
    const bound = boundArmDocument()
    const reopened = decodeProjectArchive(encodeProjectArchive(bound))
    expect(partSkinsEqual(reopened.skins, bound.skins)).toBe(true)
    // Move the tip vertex in bind/rest space (id preserved).
    const moved = moveSkinBoundVertex(reopened, 'part-arm', 'v-tip', { x: 0, y: 3, z: 0 })
    expect(partSkinsEqual(moved.skins, reopened.skins)).toBe(true)
    const persisted = persistedSkinBind(moved, 'part-arm')!
    const transient = createSkinBind(moved, 'part-arm', armRows)
    expect(persisted.ok && transient.ok).toBe(true)
    if (!persisted.ok || !transient.ok) return
    const a = evaluateSkinVertex(persisted.bind, moved, 'v-tip', elbowBent(moved))
    const b = evaluateSkinVertex(transient.bind, moved, 'v-tip', elbowBent(moved))
    close(a, b.x, b.y, b.z)
    // Rest pose: moved tip sits at its new local position; bend differs from rest.
    const restTip = evaluateSkinVertex(persisted.bind, moved, 'v-tip', rest(moved))
    close(restTip, 0, 3)
    expect(Math.hypot(a.x - restTip.x, a.y - restTip.y)).toBeGreaterThan(0.1)
  })
})
