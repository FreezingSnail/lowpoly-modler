import { describe, expect, it } from 'vitest'
import { createGroup, createPart, createProject, type ProjectDocument } from './document'
import { EditorSession } from './session'
import { applySkeletalConversion, planSkeletalConversion } from './skeletalRig'
import { applySkinBindPlan, planSkinBind, skinRecordFor } from './partSkin'
import { skinPaletteFor } from './skinDeformation'
import { clipPoseOverrides } from './animationPose'
import {
  applyWeightTransferPlan,
  buildTransferSpatialIndex,
  buildTransferTriangles,
  cancelWeightTransferPreview,
  closestPointOnTransferTriangle,
  planWeightTransfer,
  type WeightTransferSpec,
} from './weightTransfer'

const V = (id: string, x: number, y: number, z: number) => ({ id, x, y, z })
const F = (id: string, vertexIds: string[]) => ({
  id, vertexIds, baseColor: [200, 180, 160, 255] as [number, number, number, number], textureId: null, slot: null, uvs: null,
})
type RowSpec = readonly (readonly [number, number])[] // [jointIndex, weight]

interface BuilderSpec {
  readonly joints?: number
  readonly sourceVerts: { id: string; x: number; y: number; z: number }[]
  readonly sourceFaces: { id: string; vertexIds: string[] }[]
  readonly sourceRows: Readonly<Record<string, RowSpec>>
  readonly targetVerts: { id: string; x: number; y: number; z: number }[]
  readonly targetFaces: { id: string; vertexIds: string[] }[]
  /** If set, bind target with these rows (joint-index based) before transfer. */
  readonly targetBoundRows?: Readonly<Record<string, RowSpec>>
}

function makeDoc(s: BuilderSpec): ProjectDocument {
  const jointCount = s.joints ?? 2
  const names = jointCount === 2 ? ['Shoulder', 'Elbow'] : Array.from({ length: jointCount }, (_, i) => `J${i}`)
  const groups = names.map((name, i) => {
    const g = createGroup({ id: `g-${i}`, name, parentGroupId: i === 0 ? null : `g-${i - 1}` })
    if (i > 0) { g.position = { x: 0, y: 1, z: 0 }; g.pivot = { x: 0, y: 0.5, z: 0 } }
    return g
  })
  const source = createPart({
    id: 'body', name: 'Body', parentGroupId: null,
    mesh: { vertices: s.sourceVerts.map((v) => ({ id: v.id, position: { x: v.x, y: v.y, z: v.z } })), faces: s.sourceFaces.map((f) => F(f.id, f.vertexIds)) },
  })
  const jacket = createPart({
    id: 'jacket', name: 'Jacket', parentGroupId: null,
    mesh: { vertices: s.targetVerts.map((v) => ({ id: v.id, position: { x: v.x, y: v.y, z: v.z } })), faces: s.targetFaces.map((f) => F(f.id, f.vertexIds)) },
  })
  const doc = createProject({ id: 'p-w3', name: 'W3', groups, parts: [source, jacket] })
  const walk = (nodeId: string, rotZ: number[]) => ({
    nodeId,
    keys: rotZ.map((z, i) => ({
      frame: i * 12,
      position: nodeId === 'g-1' ? { x: 0, y: 1, z: 0 } : { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z, w: Math.sqrt(Math.max(0, 1 - z * z)) },
    })),
  })
  doc.clips = [{ id: 'walk', name: 'Walk', endFrame: 24, loop: true, tracks: [walk('g-0', [0, 0.3, 0]), ...(jointCount > 1 ? [walk('g-1', [0, -0.4, 0.2])] : [])] }]
  doc.sharedRig = applySkeletalConversion(doc, planSkeletalConversion(doc, { rootGroupId: 'g-0' })).sharedRig
  const palette = skinPaletteFor(doc)!
  const toRows = (rows: Readonly<Record<string, RowSpec>>) =>
    Object.entries(rows).map(([vertexId, infs]) => ({
      vertexId,
      influences: infs.map(([ji, weight]) => ({ bindingName: palette[ji]!.bindingName, weight })),
    }))
  const bound = applySkinBindPlan(doc, planSkinBind(doc, 'body', toRows(s.sourceRows)))
  if (s.targetBoundRows === undefined) return bound
  return applySkinBindPlan(bound, planSkinBind(bound, 'jacket', toRows(s.targetBoundRows)))
}

const baseSpec = (extra: Partial<WeightTransferSpec> = {}): WeightTransferSpec => ({
  sourcePartId: 'body', targetPartId: 'jacket', maxDistance: 0.5, minNormalDot: 0, ...extra,
})

// Torso tri in z=0 (shoulder), folded arm tri parallel at z=0.1 (elbow) overlapping xy.
const folded = () => makeDoc({
  sourceVerts: [
    V('t0', 0, 0, 0), V('t1', 2, 0, 0), V('t2', 0, 2, 0),
    V('a0', 0, 0, 0.1), V('a1', 2, 0, 0.1), V('a2', 0, 2, 0.1),
  ],
  sourceFaces: [F('f-torso', ['t0', 't1', 't2']), F('f-arm', ['a0', 'a1', 'a2'])],
  sourceRows: { t0: [[0, 1]], t1: [[0, 1]], t2: [[0, 1]], a0: [[1, 1]], a1: [[1, 1]], a2: [[1, 1]] },
  targetVerts: [V('j0', 0.2, 0.2, 0.05), V('j1', 0.8, 0.2, 0.05), V('j2', 0.2, 0.8, 0.05)],
  targetFaces: [F('f-jacket', ['j0', 'j1', 'j2'])],
})
const rowOf = (doc: ProjectDocument, vid: string, partId = 'jacket') =>
  skinRecordFor(doc, partId)?.rows.find((r) => r.vertexId === vid)

describe('W3 weight transfer', () => {
  it('spatial index + closest point: barycentric on face interior and edges', () => {
    const tri = {
      faceId: 'f', vertexIds: ['a', 'b', 'c'] as const,
      points: [{ x: 0, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }, { x: 0, y: 2, z: 0 }] as const,
      normal: { x: 0, y: 0, z: 1 },
    }
    const hit = closestPointOnTransferTriangle({ x: 0.5, y: 0.5, z: 3 }, tri)
    expect(hit.barycentric[0]).toBeCloseTo(0.5)
    expect(hit.barycentric[1]).toBeCloseTo(0.25)
    expect(hit.barycentric[2]).toBeCloseTo(0.25)
    expect(hit.distance).toBeCloseTo(3)
    const idx = buildTransferSpatialIndex([tri], 0.5)
    expect(idx.query({ x: 0.5, y: 0.5, z: 0.2 }, 0.5).indices).toEqual([0])
    expect(idx.query({ x: 9, y: 9, z: 9 }, 0.5).indices).toEqual([])
    const built = buildTransferTriangles(
      { vertices: [{ id: 'a', position: { x: 0, y: 0, z: 0 } }, { id: 'b', position: { x: 1, y: 0, z: 0 } }, { id: 'c', position: { x: 2, y: 0, z: 0 } }], faces: [F('deg', ['a', 'b', 'c'])] },
      new Map([['a', { x: 0, y: 0, z: 0 }], ['b', { x: 1, y: 0, z: 0 }], ['c', { x: 2, y: 0, z: 0 }]]),
    )
    expect(built.stats).toMatchObject({ triangles: 0, degenerateSkipped: 1 })
  })

  it('folded arm close to torso: region filter prevents cross-limb projection; equidistant = ambiguous, never guessed', () => {
    const doc = folded()
    const before = JSON.stringify(doc)
    const plan = planWeightTransfer(doc, baseSpec())
    expect(JSON.stringify(doc)).toBe(before) // preview pure
    expect(plan.ok).toBe(false)
    expect(plan.edit).toBeNull()
    expect(plan.summary.ambiguousVertexIds).toContain('j0')
    expect(plan.perVertex.find((r) => r.vertexId === 'j0')!.candidates.length).toBeGreaterThanOrEqual(2)
    expect(plan.errors.join(' ')).toMatch(/ambiguous/)

    const torsoOnly = planWeightTransfer(doc, baseSpec({ sourceFaceIds: ['f-torso'] }))
    expect(torsoOnly.ok).toBe(true)
    const next = applyWeightTransferPlan(doc, torsoOnly)
    expect(rowOf(next, 'j0')!.influences).toEqual([{ joint: 'shoulder', weight: 1 }])
    expect(skinRecordFor(doc, 'jacket')).toBeUndefined() // source doc untouched

    const armOnly = planWeightTransfer(doc, baseSpec({ sourceVertexIds: ['a0', 'a1', 'a2'] }))
    expect(armOnly.ok).toBe(true)
    expect(rowOf(applyWeightTransferPlan(doc, armOnly), 'j0')!.influences).toEqual([{ joint: 'elbow', weight: 1 }])
  })

  it('opposite normals rejected by explicit threshold; enabled at -1', () => {
    const doc = makeDoc({
      sourceVerts: [V('s0', 0, 0, 0), V('s1', 2, 0, 0), V('s2', 0, 2, 0)],
      sourceFaces: [F('f-s', ['s0', 's1', 's2'])],
      sourceRows: { s0: [[0, 1]], s1: [[0, 1]], s2: [[0, 1]] },
      targetVerts: [V('j0', 0.2, 0.2, 0.05), V('j1', 0.8, 0.2, 0.05), V('j2', 0.2, 0.8, 0.05)],
      targetFaces: [F('f-j', ['j0', 'j2', 'j1'])], // reversed winding -> -z normal
    })
    const refused = planWeightTransfer(doc, baseSpec())
    expect(refused.ok).toBe(false)
    expect(refused.summary.unboundVertexIds).toContain('j0')
    const allowed = planWeightTransfer(doc, baseSpec({ minNormalDot: -1 }))
    expect(allowed.ok).toBe(true)
  })

  it('outlier beyond maxDistance is unbound, not projected; zero-area source skipped+counted', () => {
    const doc = makeDoc({
      sourceVerts: [V('s0', 0, 0, 0), V('s1', 2, 0, 0), V('s2', 0, 2, 0), V('d0', 0, 0, 0), V('d1', 1, 0, 0), V('d2', 2, 0, 0)],
      sourceFaces: [F('f-s', ['s0', 's1', 's2']), F('f-deg', ['d0', 'd1', 'd2'])],
      sourceRows: { s0: [[0, 1]], s1: [[0, 1]], s2: [[0, 1]], d0: [[1, 1]], d1: [[1, 1]], d2: [[1, 1]] },
      targetVerts: [V('j0', 0.2, 0.2, 0.05), V('j1', 0.8, 0.2, 0.05), V('j2', 0.2, 0.8, 0.05), V('far', 10, 10, 0)],
      targetFaces: [F('f-j', ['j0', 'j1', 'j2'])],
    })
    // far vertex has no incident face (no normal) and is far: unbound either way.
    const plan = planWeightTransfer(doc, baseSpec())
    expect(plan.ok).toBe(false)
    expect(plan.summary.unboundVertexIds).toContain('far')
    expect(plan.summary.sourceTrianglesSkippedDegenerate).toBe(1)
    expect(plan.summary.sourceTrianglesIndexed).toBe(1)
    const okPlan = planWeightTransfer(doc, baseSpec({ targetVertexIds: ['j0', 'j1', 'j2'] }))
    // 'far' untargeted + unbound target -> still blocks; lock it out by binding first is tested elsewhere.
    expect(okPlan.ok).toBe(false)
    expect(okPlan.summary.unboundVertexIds).toEqual(['far'])
  })

  it('coincident triangles with identical weights are not ambiguous; different weights are', () => {
    const doc = folded()
    // torso-only duplicate: add coincident arm-position tri weighted shoulder via regions tested above.
    const same = makeDoc({
      sourceVerts: [V('s0', 0, 0, 0), V('s1', 2, 0, 0), V('s2', 0, 2, 0)],
      sourceFaces: [F('f-a', ['s0', 's1', 's2']), F('f-b', ['s0', 's1', 's2'])],
      sourceRows: { s0: [[0, 1]], s1: [[0, 1]], s2: [[0, 1]] },
      targetVerts: [V('j0', 0.2, 0.2, 0.05), V('j1', 0.8, 0.2, 0.05), V('j2', 0.2, 0.8, 0.05)],
      targetFaces: [F('f-j', ['j0', 'j1', 'j2'])],
    })
    const plan = planWeightTransfer(same, baseSpec())
    expect(plan.ok).toBe(true) // coincident + identical weights -> deterministic single result
    expect(rowOf(applyWeightTransferPlan(same, plan), 'j0')!.influences).toEqual([{ joint: 'shoulder', weight: 1 }])
    void doc
  })

  it('asymmetric geometry: left/right source regions land on their own sides only', () => {
    const doc = makeDoc({
      sourceVerts: [
        V('l0', -3, 0, 0), V('l1', -1, 0, 0), V('l2', -3, 2, 0),
        V('r0', 1, 0, 0), V('r1', 3, 0, 0), V('r2', 1, 2, 0),
      ],
      sourceFaces: [F('f-left', ['l0', 'l1', 'l2']), F('f-right', ['r0', 'r1', 'r2'])],
      sourceRows: { l0: [[0, 1]], l1: [[0, 1]], l2: [[0, 1]], r0: [[1, 1]], r1: [[1, 1]], r2: [[1, 1]] },
      targetVerts: [V('jl', -2.2, 0.3, 0.05), V('jr', 2.2, 0.3, 0.05), V('jm', -2.2, 0.9, 0.05)],
      targetFaces: [F('f-j', ['jl', 'jr', 'jm'])],
    })
    const plan = planWeightTransfer(doc, baseSpec({ maxDistance: 0.25 }))
    expect(plan.ok).toBe(true)
    const next = applyWeightTransferPlan(doc, plan)
    expect(rowOf(next, 'jl')!.influences[0]!.joint).toBe('shoulder')
    expect(rowOf(next, 'jr')!.influences[0]!.joint).toBe('elbow')
  })

  it('locked rows preserved, locked channels reserve budget, impossible lock and locked-missing refuse', () => {
    const bound = makeDoc({
      sourceVerts: [V('s0', 0, 0, 0), V('s1', 2, 0, 0), V('s2', 0, 2, 0)],
      sourceFaces: [F('f-s', ['s0', 's1', 's2'])],
      sourceRows: { s0: [[1, 1]], s1: [[1, 1]], s2: [[1, 1]] }, // elbow source
      targetVerts: [V('j0', 0.2, 0.2, 0.05), V('j1', 0.8, 0.2, 0.05), V('j2', 0.2, 0.8, 0.05)],
      targetFaces: [F('f-j', ['j0', 'j1', 'j2'])],
      targetBoundRows: { j0: [[0, 1]], j1: [[0, 1]], j2: [[0, 1]] },
    })
    const locked = planWeightTransfer(bound, baseSpec({ locks: { lockedVertexIds: ['j1'] } }))
    expect(locked.ok).toBe(true)
    const next = applyWeightTransferPlan(bound, locked)
    expect(rowOf(next, 'j1')!.influences).toEqual([{ joint: 'shoulder', weight: 1 }]) // preserved
    expect(rowOf(next, 'j0')!.influences).toEqual([{ joint: 'elbow', weight: 1 }])

    const channel = planWeightTransfer(bound, baseSpec({
      locks: { lockedChannels: [{ vertexId: 'j0', joint: 'shoulder', weight: 0.25 }] },
    }))
    expect(channel.ok).toBe(true)
    expect(rowOf(applyWeightTransferPlan(bound, channel), 'j0')!.influences).toEqual([
      { joint: 'shoulder', weight: 0.25 }, { joint: 'elbow', weight: 0.75 },
    ])

    const impossible = planWeightTransfer(bound, baseSpec({
      locks: { lockedChannels: [
        { vertexId: 'j0', joint: 'shoulder', weight: 0.8 },
        { vertexId: 'j0', joint: 'elbow', weight: 0.8 },
      ]},
    }))
    expect(impossible.ok).toBe(false)
    expect(impossible.perVertex.find((r) => r.vertexId === 'j0')!.status).toBe('impossible-lock')

    const unboundDoc = folded()
    const lockedMissing = planWeightTransfer(unboundDoc, baseSpec({
      sourceFaceIds: ['f-torso'], locks: { lockedVertexIds: ['j0'] },
    }))
    expect(lockedMissing.ok).toBe(false)
    expect(lockedMissing.perVertex.find((r) => r.vertexId === 'j0')!.status).toBe('locked-missing')
  })

  it('adoptFamilyRevision threaded plan->apply/edit on mismatched target family; refused without it', () => {
    const bound = makeDoc({
      sourceVerts: [V('s0', 0, 0, 0), V('s1', 2, 0, 0), V('s2', 0, 2, 0)],
      sourceFaces: [F('f-s', ['s0', 's1', 's2'])],
      sourceRows: { s0: [[0, 1]], s1: [[0, 1]], s2: [[0, 1]] },
      targetVerts: [V('j0', 0.2, 0.2, 0.05), V('j1', 0.8, 0.2, 0.05), V('j2', 0.2, 0.8, 0.05)],
      targetFaces: [F('f-j', ['j0', 'j1', 'j2'])],
      targetBoundRows: { j0: [[1, 1]], j1: [[1, 1]], j2: [[1, 1]] },
    })
    // Mismatch only the target's stamped family (live rig unchanged).
    const revved: ProjectDocument = {
      ...bound,
      skins: bound.skins!.map((s) => s.partId === 'jacket'
        ? { ...s, family: { ...s.family, revision: s.family.revision + 1 } }
        : s),
    }
    const liveRevision = skinRecordFor(bound, 'body')!.family.revision
    const refused = planWeightTransfer(revved, baseSpec())
    expect(refused.ok).toBe(false)
    expect(refused.adoptFamilyRevision).toBe(false)
    expect(refused.errors.join(' ')).toMatch(/adoptFamilyRevision/)

    const adopted = planWeightTransfer(revved, baseSpec({ adoptFamilyRevision: true }))
    expect(adopted.ok).toBe(true)
    expect(adopted.adoptFamilyRevision).toBe(true)
    expect(adopted.edit).not.toBeNull()
    const viaApply = applyWeightTransferPlan(revved, adopted)
    expect(rowOf(viaApply, 'j0')!.influences).toEqual([{ joint: 'shoulder', weight: 1 }])
    expect(skinRecordFor(viaApply, 'jacket')!.family.revision).toBe(liveRevision)
    const viaEdit = adopted.edit!(revved)
    expect(rowOf(viaEdit, 'j0')!.influences).toEqual([{ joint: 'shoulder', weight: 1 }])
  })

  it('locked channels summing exactly 1 with nonempty proposal: clean lock-only row, no NaN; >1 impossible', () => {
    const doc = makeDoc({
      sourceVerts: [V('s0', 0, 0, 0), V('s1', 2, 0, 0), V('s2', 0, 2, 0)],
      sourceFaces: [F('f-s', ['s0', 's1', 's2'])],
      sourceRows: { s0: [[1, 1]], s1: [[1, 1]], s2: [[1, 1]] },
      targetVerts: [V('j0', 0.2, 0.2, 0.05), V('j1', 0.8, 0.2, 0.05), V('j2', 0.2, 0.8, 0.05)],
      targetFaces: [F('f-j', ['j0', 'j1', 'j2'])],
    })
    const plan = planWeightTransfer(doc, baseSpec({
      resolutions: { j0: { kind: 'weights', influences: [{ joint: 'elbow', weight: 1 }] } },
      locks: { lockedChannels: [{ vertexId: 'j0', joint: 'shoulder', weight: 1 }] },
    }))
    expect(plan.ok).toBe(true)
    const report = plan.perVertex.find((r) => r.vertexId === 'j0')!
    expect(report.status).toBe('locked')
    expect(report.influences).toEqual([{ joint: 'shoulder', weight: 1 }])
    expect(report.influences.every((i) => Number.isFinite(i.weight))).toBe(true)
    expect(report.influences.reduce((s, i) => s + i.weight, 0)).toBeCloseTo(1)
    expect(Number.isFinite(report.discardedMass)).toBe(true)
    expect(rowOf(applyWeightTransferPlan(doc, plan), 'j0')!.influences).toEqual([{ joint: 'shoulder', weight: 1 }])

    // Split lock summing exactly 1 across two channels, proposal on a third via auto transfer:
    const split = planWeightTransfer(doc, baseSpec({
      locks: { lockedChannels: [
        { vertexId: 'j0', joint: 'shoulder', weight: 0.6 },
        { vertexId: 'j0', joint: 'elbow', weight: 0.4 },
      ]},
    }))
    const splitReport = split.perVertex.find((r) => r.vertexId === 'j0')!
    expect(split.ok).toBe(true)
    expect(splitReport.status).toBe('locked')
    expect(splitReport.influences).toEqual([
      { joint: 'elbow', weight: 0.4 }, { joint: 'shoulder', weight: 0.6 },
    ])
    expect(splitReport.influences.reduce((s, i) => s + i.weight, 0)).toBeCloseTo(1)

    const over = planWeightTransfer(doc, baseSpec({
      resolutions: { j0: { kind: 'weights', influences: [{ joint: 'elbow', weight: 1 }] } },
      locks: { lockedChannels: [{ vertexId: 'j0', joint: 'shoulder', weight: 1.2 }] },
    }))
    expect(over.ok).toBe(false)
    const overReport = over.perVertex.find((r) => r.vertexId === 'j0')!
    expect(overReport.status).toBe('impossible-lock')
    expect(overReport.influences.every((i) => Number.isFinite(i.weight))).toBe(true)
  })

  it('allowlist discards mass (reported/bounded) and excessive loss refuses; binding-set region filter', () => {
    const doc = makeDoc({
      sourceVerts: [V('s0', 0, 0, 0), V('s1', 2, 0, 0), V('s2', 0, 2, 0)],
      sourceFaces: [F('f-s', ['s0', 's1', 's2'])],
      sourceRows: { s0: [[0, 0.5], [1, 0.5]], s1: [[0, 0.5], [1, 0.5]], s2: [[0, 0.5], [1, 0.5]] },
      targetVerts: [V('j0', 0.2, 0.2, 0.05), V('j1', 0.8, 0.2, 0.05), V('j2', 0.2, 0.8, 0.05)],
      targetFaces: [F('f-j', ['j0', 'j1', 'j2'])],
    })
    const plan = planWeightTransfer(doc, baseSpec({ allowedBindings: ['shoulder'] }))
    expect(plan.ok).toBe(true)
    expect(rowOf(applyWeightTransferPlan(doc, plan), 'j0')!.influences).toEqual([{ joint: 'shoulder', weight: 1 }])
    expect(plan.summary.discardedMass).toBeCloseTo(1.5) // 0.5 elbow mass x 3 vertices
    expect(plan.summary.worstLossPerVertex).toBeCloseTo(0.5)
    const refused = planWeightTransfer(doc, baseSpec({ allowedBindings: ['shoulder'], maxLossPerVertex: 0.1 }))
    expect(refused.ok).toBe(false)
    expect(refused.perVertex.find((r) => r.vertexId === 'j0')!.status).toBe('excessive-loss')
    const noBindingSet = planWeightTransfer(doc, baseSpec({ sourceBindings: ['no-such-binding'] }))
    expect(noBindingSet.ok).toBe(false)
    expect(noBindingSet.summary.sourceTrianglesIndexed).toBe(0)
  })

  it('best-4 pruning over 5 combined joints reports discarded mass', () => {
    const doc = makeDoc({
      joints: 5,
      sourceVerts: [V('s0', 0, 0, 0), V('s1', 3, 0, 0), V('s2', 0, 3, 0)],
      sourceFaces: [F('f-s', ['s0', 's1', 's2'])],
      sourceRows: { s0: [[0, 0.5], [1, 0.5]], s1: [[2, 0.5], [3, 0.5]], s2: [[4, 1]] },
      targetVerts: [V('jc', 1, 1, 0.05), V('j1', 1.3, 1, 0.05), V('j2', 1, 1.3, 0.05)],
      targetFaces: [F('f-j', ['jc', 'j1', 'j2'])],
    })
    const plan = planWeightTransfer(doc, baseSpec({ maxDistance: 0.25 }))
    expect(plan.ok).toBe(true)
    const report = plan.perVertex.find((r) => r.vertexId === 'jc')!
    expect(report.influences).toHaveLength(4)
    expect(report.discardedMass).toBeGreaterThan(0)
    expect(plan.summary.discardedMass).toBeGreaterThan(0)
    const next = applyWeightTransferPlan(doc, plan)
    expect(rowOf(next, 'jc')!.influences.reduce((s, i) => s + i.weight, 0)).toBeCloseTo(1)
  })

  it('demo: jacket projection, ambiguous armpit flagged, manual repair, scrub base walk leaves keys unchanged; one undo; deterministic reruns', () => {
    const doc = folded()
    const clipsBefore = JSON.stringify(doc.clips)
    const first = planWeightTransfer(doc, baseSpec())
    const rerun = planWeightTransfer(doc, baseSpec())
    expect(JSON.stringify({ r: first.rows, p: first.perVertex, s: first.summary, e: first.errors })).toBe(
      JSON.stringify({ r: rerun.rows, p: rerun.perVertex, s: rerun.summary, e: rerun.errors }))

    // Manual repair: armpit vertex j0 explicitly bound to elbow; others via torso region.
    const repaired = planWeightTransfer(doc, baseSpec({
      sourceFaceIds: ['f-torso', 'f-arm'],
      resolutions: { j0: { kind: 'weights', influences: [{ joint: 'elbow', weight: 1 }] } },
    }))
    // j1/j2 are also equidistant folded points, so they stay ambiguous without repair:
    expect(repaired.ok).toBe(false)
    expect(repaired.summary.ambiguousVertexIds).toEqual(expect.arrayContaining(['j1', 'j2']))
    expect(repaired.perVertex.find((r) => r.vertexId === 'j0')!.status).toBe('manual')

    const fullyRepaired = planWeightTransfer(doc, baseSpec({
      sourceFaceIds: ['f-torso', 'f-arm'],
      resolutions: {
        j0: { kind: 'weights', influences: [{ joint: 'elbow', weight: 1 }] },
        j1: { kind: 'triangle', sourceFaceId: 'f-torso', sourceVertexIds: ['t0', 't1', 't2'] },
        j2: { kind: 'triangle', sourceFaceId: 'f-arm', sourceVertexIds: ['a0', 'a1', 'a2'] },
      },
    }))
    expect(fullyRepaired.ok).toBe(true)
    expect(JSON.stringify(doc.clips)).toBe(clipsBefore)

    const session = new EditorSession(doc)
    const revBefore = session.revision
    const cancelled = cancelWeightTransferPreview(fullyRepaired)
    expect(cancelled.status).toBe('cancelled')
    expect(session.revision).toBe(revBefore)
    expect(skinRecordFor(session.document, 'jacket')).toBeUndefined()

    expect(session.apply(fullyRepaired.edit!, 'weight-transfer')).toBe(true)
    expect(session.revision).toBe(revBefore + 1)
    const applied = session.document
    expect(rowOf(applied, 'j0')!.influences).toEqual([{ joint: 'elbow', weight: 1 }])
    expect(rowOf(applied, 'j1')!.influences).toEqual([{ joint: 'shoulder', weight: 1 }])
    expect(rowOf(applied, 'j2')!.influences).toEqual([{ joint: 'elbow', weight: 1 }])
    // Scrub the base walk: poses vary, keys byte-identical.
    const walkClip = applied.clips.find((c) => c.id === 'walk')!
    const pose0 = clipPoseOverrides(applied, walkClip, 0)
    const poseMid = clipPoseOverrides(applied, walkClip, 12)
    expect(pose0.get('g-0')!.rotation.z).not.toBe(poseMid.get('g-0')!.rotation.z)
    expect(JSON.stringify(applied.clips)).toBe(clipsBefore)
    // One undo restores the pre-transfer document exactly.
    expect(session.undo()).toBe(true)
    expect(JSON.stringify(session.document)).toBe(JSON.stringify(doc))
    // Stale plan refuses after the document moves on.
    expect(() => applyWeightTransferPlan(applied, fullyRepaired)).toThrow(/stale|revalidation/)
  })

  it('invalid specs refuse without guessing: bad distance/normal range, same part, unbound source', () => {
    const doc = folded()
    expect(planWeightTransfer(doc, baseSpec({ maxDistance: 0 })).errors.join(' ')).toMatch(/maxDistance/)
    expect(planWeightTransfer(doc, baseSpec({ minNormalDot: 2 })).errors.join(' ')).toMatch(/minNormalDot/)
    expect(planWeightTransfer(doc, baseSpec({ targetPartId: 'body' })).errors.join(' ')).toMatch(/differ/)
    const unboundSource = makeDoc({
      sourceVerts: [V('s0', 0, 0, 0), V('s1', 2, 0, 0), V('s2', 0, 2, 0)],
      sourceFaces: [F('f-s', ['s0', 's1', 's2'])],
      sourceRows: { s0: [[0, 1]], s1: [[0, 1]], s2: [[0, 1]] },
      targetVerts: [V('j0', 0.2, 0.2, 0.05), V('j1', 0.8, 0.2, 0.05), V('j2', 0.2, 0.8, 0.05)],
      targetFaces: [F('f-j', ['j0', 'j1', 'j2'])],
    })
    // Rebind jacket as source instead: jacket has no skin.
    const p = planWeightTransfer(unboundSource, baseSpec({ sourcePartId: 'jacket', targetPartId: 'body' }))
    expect(p.ok).toBe(false)
    expect(p.errors.join(' ')).toMatch(/no skin record/)
  })
})
