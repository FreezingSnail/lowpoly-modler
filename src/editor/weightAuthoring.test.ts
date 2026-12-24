import { describe, expect, it } from 'vitest'
import { createGroup, createPart, createProject, type ProjectDocument } from './document'
import { EditorSession } from './session'
import { applySkeletalConversion, planSkeletalConversion } from './skeletalRig'
import { applySkinBindPlan, clonePartSkinRecord, moveSkinBoundVertex, persistedSkinBind, planSkinBind, skinRecordFor } from './partSkin'
import { evaluateSkinVertex, skinPaletteFor, type SkinVertexWeightRowInput } from './skinDeformation'
import { armDocument, boundArmDocument } from './partSkin.fixture'
import {
  applyWeightPreview,
  distanceToSegment,
  falloffValue,
  jointSegmentsForPart,
  previewBrushStroke,
  previewEnvelope,
  previewMirrorWeights,
  previewNearestSegment,
  previewNormalize,
  previewNumericAssignment,
  previewRigidAssignment,
  previewSmooth,
  previewTwoJointBlend,
  scoreSegments,
  validateMirrorMap,
  weightHeatmap,
  weightRowFor,
  type WeightAuthoringOptions,
  type WeightLocks,
} from './weightAuthoring'

const opts = (ids: readonly string[], extra: Partial<WeightAuthoringOptions> = {}): WeightAuthoringOptions => ({
  provenance: { operationId: 'test-op', sourceVertexIds: ids }, ...extra,
})
const rowOf = (doc: ProjectDocument, vid: string) => weightRowFor(doc, 'part-arm', vid)

/** Five-joint chain doc with one vertex at origin (five-way tie / prune). */
function fiveJointDoc(): ProjectDocument {
  const names = ['Ja', 'Jb', 'Jc', 'Jd', 'Je']
  const groups = names.map((name, i) => {
    const g = createGroup({ id: `g-${i}`, name, parentGroupId: i === 0 ? null : `g-${i - 1}` })
    if (i > 0) g.position = { x: 0, y: 1, z: 0 }
    return g
  })
  const part = createPart({
    id: 'part-arm', name: 'Arm', parentGroupId: null,
    mesh: {
      vertices: [{ id: 'v0', position: { x: 0, y: 0, z: 0 } }],
      faces: [],
    },
  })
  const doc = createProject({ id: 'p5', name: 'Five', groups, parts: [part] })
  doc.sharedRig = applySkeletalConversion(doc, planSkeletalConversion(doc, { rootGroupId: 'g-0' })).sharedRig
  const palette = skinPaletteFor(doc)!
  const rows: SkinVertexWeightRowInput[] = [
    { vertexId: 'v0', influences: [{ bindingName: palette[0]!.bindingName, weight: 1 }] },
  ]
  return applySkinBindPlan(doc, planSkinBind(doc, 'part-arm', rows))
}

describe('W1 weight authoring', () => {
  it('rigid + two-joint tools produce valid single-edit rows; preview never mutates', () => {
    const doc = boundArmDocument()
    const before = JSON.stringify(doc)
    const rigid = previewRigidAssignment(doc, 'part-arm', { bindingName: 'elbow', vertexIds: ['v-tip'] }, opts(['v-tip']))
    expect(rigid.ok).toBe(true)
    expect(JSON.stringify(doc)).toBe(before)
    expect(rowOf(applyWeightPreview(doc, rigid), 'v-tip')?.influences).toEqual([{ joint: 'elbow', weight: 1 }])

    const blend = previewTwoJointBlend(doc, 'part-arm', { bindingA: 'shoulder', bindingB: 'elbow', weightA: 0.25, vertexIds: ['v-tip'] }, opts(['v-tip']))
    expect(blend.ok).toBe(true)
    expect(rowOf(applyWeightPreview(doc, blend), 'v-tip')?.influences).toEqual([
      { joint: 'elbow', weight: 0.75 }, { joint: 'shoulder', weight: 0.25 },
    ])
    expect(previewTwoJointBlend(doc, 'part-arm', { bindingA: 'shoulder', bindingB: 'elbow', weightA: 1, vertexIds: ['v-tip'] }, opts(['v-tip'])).ok).toBe(false)
  })

  it('zero-length segment is a point; nearest tie resolves by binding name, refuse policy flags ambiguity', () => {
    expect(distanceToSegment({ x: 3, y: 4, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 })).toBeCloseTo(5)
    expect(distanceToSegment({ x: 0.5, y: 2, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 })).toBeCloseTo(Math.hypot(0.5, 1))
    // v-tip (0,2,0) rig space: equidistant point-segments for elbow/shoulder (reversed order input)
    const doc = boundArmDocument()
    const segments = [
      { bindingName: 'shoulder', from: { x: 0, y: 2, z: 0 }, to: { x: 0, y: 2, z: 0 } },
      { bindingName: 'elbow', from: { x: 0, y: 2, z: 0 }, to: { x: 0, y: 2, z: 0 } },
    ]
    const scored = scoreSegments({ x: 0, y: 2, z: 0 }, segments)
    expect(scored[0]!.bindingName).toBe('elbow') // binding-name tie-break
    const det = previewNearestSegment(doc, 'part-arm', { segments, vertexIds: ['v-tip'] }, opts(['v-tip']))
    expect(det.ok).toBe(true)
    expect(det.report.ambiguous.vertexIds).toEqual(['v-tip'])
    expect(rowOf(applyWeightPreview(doc, det), 'v-tip')?.influences).toEqual([{ joint: 'elbow', weight: 1 }])
    const refuse = previewNearestSegment(doc, 'part-arm', { segments, vertexIds: ['v-tip'], ambiguousPolicy: 'refuse' }, opts(['v-tip']))
    expect(refuse.ok).toBe(false)
    expect(refuse.edit).toBeNull()
  })

  it('envelope: explicit radius, falloff, unbound outside radius reported bounded', () => {
    const doc = boundArmDocument()
    const segments = jointSegmentsForPart(doc, 'part-arm')
    expect(segments.map((s) => s.bindingName)).toEqual(expect.arrayContaining(['shoulder', 'elbow']))
    const inside = previewEnvelope(doc, 'part-arm', { segments, radius: 10, vertexIds: ['v-tip'], falloff: 'linear' }, opts(['v-tip']))
    expect(inside.ok).toBe(true)
    const tiny = previewEnvelope(doc, 'part-arm', { segments, radius: 0.001, vertexIds: ['v-tip'] }, opts(['v-tip']))
    expect(tiny.ok).toBe(false)
    expect(tiny.report.unbound).toMatchObject({ vertexIds: ['v-tip'], total: 1 })
    expect(falloffValue(0, 2, 'linear')).toBe(1)
    expect(falloffValue(2, 2, 'linear')).toBe(0)
    expect(falloffValue(3, 2, 'smooth')).toBe(0)
    // bounded report truncates ids but keeps total
    const many = previewEnvelope(doc, 'part-arm',
      { segments, radius: 0.001, vertexIds: ['v-base', 'v-elbow', 'v-tip', 'v-side'] },
      opts(['v-base', 'v-elbow', 'v-tip', 'v-side'], { reportLimit: 2 }))
    expect(many.report.unbound.total).toBeGreaterThan(2)
    expect(many.report.unbound.truncated).toBe(true)
    expect(many.report.unbound.vertexIds).toHaveLength(2)
  })

  it('five-way envelope tie prunes to 4 deterministically by binding name with reported loss', () => {
    const doc = fiveJointDoc()
    const palette = skinPaletteFor(doc)!.map((j) => j.bindingName)
    expect(palette).toHaveLength(5)
    const at = (x: number) => ({ x, y: 0, z: 0 })
    const segments = palette.map((bindingName, i) => ({
      bindingName, from: at(i % 2 === 0 ? 1 : -1), to: at(i % 2 === 0 ? 1 : -1),
    })) // all distance 1 from v0 at origin
    const p = previewEnvelope(doc, 'part-arm', { segments, radius: 2, vertexIds: ['v0'] }, opts(['v0'], { pruneBelow: 0 }))
    expect(p.ok).toBe(true)
    const row = rowOf(applyWeightPreview(doc, p), 'v0')!
    expect(row.influences).toHaveLength(4)
    const kept = row.influences.map((i) => i.joint).sort()
    expect(kept).toEqual([...palette].sort().slice(0, 4))
    expect(p.report.discardedMass).toBeCloseTo(0.2)
    expect(p.report.worstLossPerVertex).toBeCloseTo(0.2)
    // rerun determinism
    const again = previewEnvelope(doc, 'part-arm', { segments, radius: 2, vertexIds: ['v0'] }, opts(['v0']))
    expect(again.rows).toEqual(p.rows)
    // excessive-loss refusal
    const refused = previewEnvelope(doc, 'part-arm', { segments, radius: 2, vertexIds: ['v0'] }, opts(['v0'], { maxLossPerVertex: 0.1 }))
    expect(refused.ok).toBe(false)
    expect(refused.report.excessiveLoss.vertexIds).toEqual(['v0'])
  })

  it('numeric assignment normalizes, combines duplicates, refuses unregistered/zero', () => {
    const doc = boundArmDocument()
    const p = previewNumericAssignment(doc, 'part-arm', {
      assignments: [{ vertexId: 'v-tip', influences: [{ joint: 'shoulder', weight: 2 }, { joint: 'shoulder', weight: 2 }, { joint: 'elbow', weight: 4 }] }],
    }, opts(['v-tip']))
    expect(p.ok).toBe(true)
    expect(rowOf(applyWeightPreview(doc, p), 'v-tip')?.influences).toEqual([
      { joint: 'elbow', weight: 0.5 }, { joint: 'shoulder', weight: 0.5 },
    ])
    const bad = previewNumericAssignment(doc, 'part-arm', {
      assignments: [{ vertexId: 'v-tip', influences: [{ joint: 'nope', weight: 1 }] }],
    }, opts(['v-tip']))
    expect(bad.ok).toBe(false)
    const zero = previewNumericAssignment(doc, 'part-arm', {
      assignments: [{ vertexId: 'v-tip', influences: [] }],
    }, opts(['v-tip']))
    expect(zero.ok).toBe(false)
    expect(zero.report.unbound.vertexIds).toEqual(['v-tip'])
  })

  it('brush stroke dedups shared-vertex stamps once, respects selection scope, preview pure', () => {
    const doc = boundArmDocument()
    const before = JSON.stringify(doc)
    // two stamps on the same shared seam vertex v-elbow (used by both faces)
    const p = previewBrushStroke(doc, 'part-arm', {
      stamps: [{ x: 0, y: 1, z: 0 }, { x: 0.1, y: 1, z: 0 }],
      radius: 0.5, strength: 1, falloff: 'linear',
      target: [{ joint: 'shoulder', weight: 1 }],
      vertexIds: ['v-elbow'],
    }, opts(['v-elbow']))
    expect(p.ok).toBe(true)
    expect(p.report.changedVertexIds).toEqual(['v-elbow'])
    expect(JSON.stringify(doc)).toBe(before)
    const next = applyWeightPreview(doc, p)
    expect(rowOf(next, 'v-elbow')?.influences[0]!.joint).toBe('shoulder')
    // vertices outside radius untouched
    expect(rowOf(next, 'v-base')).toEqual(rowOf(doc, 'v-base'))
    expect(rowOf(next, 'v-tip')).toEqual(rowOf(doc, 'v-tip'))
  })

  it('normalize + smooth over adjacency; disconnected island reported unchanged', () => {
    const doc = boundArmDocument()
    const norm = previewNormalize(doc, 'part-arm', { vertexIds: ['v-tip'] }, opts(['v-tip']))
    expect(norm.ok).toBe(true)
    const smooth = previewSmooth(doc, 'part-arm', { vertexIds: ['v-elbow'], factor: 1 }, opts(['v-elbow']))
    expect(smooth.ok).toBe(true)
    // v-elbow neighbors from faces: v-base, v-tip, v-side → average of their rows
    const row = rowOf(applyWeightPreview(doc, smooth), 'v-elbow')!
    const sum = row.influences.reduce((s, i) => s + i.weight, 0)
    expect(sum).toBeCloseTo(1)
  })

  it('disconnected island (no faces) is reported by smooth and left unchanged', () => {
    const doc = fiveJointDoc()
    const p = previewSmooth(doc, 'part-arm', { vertexIds: ['v0'], factor: 1 }, opts(['v0']))
    expect(p.report.disconnected.vertexIds).toEqual(['v0'])
    expect(p.rows).toEqual(p.priorRows)
  })

  it('locks: reservation fills remainder; impossible budget and locked vertices refuse/skip', () => {
    const doc = boundArmDocument()
    const locks: WeightLocks = { lockedChannels: [{ vertexId: 'v-tip', joint: 'elbow', weight: 0.25 }] }
    const p = previewNumericAssignment(doc, 'part-arm', {
      assignments: [{ vertexId: 'v-tip', influences: [{ joint: 'shoulder', weight: 1 }, { joint: 'elbow', weight: 1 }] }],
    }, opts(['v-tip'], { locks }))
    expect(p.ok).toBe(true)
    expect(rowOf(applyWeightPreview(doc, p), 'v-tip')?.influences).toEqual([
      { joint: 'elbow', weight: 0.25 }, { joint: 'shoulder', weight: 0.75 },
    ])
    const impossible = previewNumericAssignment(doc, 'part-arm', {
      assignments: [{ vertexId: 'v-tip', influences: [{ joint: 'shoulder', weight: 1 }] }],
    }, opts(['v-tip'], { locks: { lockedChannels: [
      { vertexId: 'v-tip', joint: 'elbow', weight: 0.7 }, { vertexId: 'v-tip', joint: 'shoulder', weight: 0.7 },
    ] } }))
    expect(impossible.ok).toBe(false)
    expect(impossible.errors.join(' ')).toMatch(/impossible lock budget.*v-tip/)
    const lockedVertex = previewRigidAssignment(doc, 'part-arm', { bindingName: 'elbow', vertexIds: ['v-tip'] },
      opts(['v-tip'], { locks: { lockedVertexIds: ['v-tip'] } }))
    expect(lockedVertex.ok).toBe(true)
    expect(lockedVertex.report.lockedSkipped.vertexIds).toEqual(['v-tip'])
    expect(rowOf(applyWeightPreview(doc, lockedVertex), 'v-tip')).toEqual(rowOf(doc, 'v-tip'))
  })

  it('locked sum = 1: finite lock-only row, unlocked mass reported, changed tracked for provenance', () => {
    const doc = boundArmDocument()
    const locks: WeightLocks = { lockedChannels: [{ vertexId: 'v-tip', joint: 'elbow', weight: 1 }] }
    // Unlocked proposal present but zero budget remains (was 0/0 → NaN).
    const covered = previewNumericAssignment(doc, 'part-arm', {
      assignments: [{ vertexId: 'v-tip', influences: [{ joint: 'shoulder', weight: 1 }] }],
    }, opts(['v-tip'], { locks }))
    expect(covered.ok).toBe(true)
    expect(covered.report.changedVertexIds).toEqual(['v-tip'])
    expect(covered.report.discardedMass).toBeCloseTo(1)
    const row = rowOf(applyWeightPreview(doc, covered), 'v-tip')!
    expect(row.influences).toEqual([{ joint: 'elbow', weight: 1 }])
    expect(row.influences.every((i) => Number.isFinite(i.weight))).toBe(true)
    // Same rewrite without provenance coverage must refuse.
    const uncovered = previewNumericAssignment(doc, 'part-arm', {
      assignments: [{ vertexId: 'v-tip', influences: [{ joint: 'shoulder', weight: 1 }] }],
    }, opts(['v-base'], { locks }))
    expect(uncovered.ok).toBe(false)
    expect(uncovered.edit).toBeNull()
    expect(uncovered.errors.join(' ')).toMatch(/lacks provenance.*v-tip/)
    expect(uncovered.report.changedVertexIds).toEqual(['v-tip'])
    // Empty/filtered proposal under saturated locks still rewrites via locks:
    // provenance bypass regression — must be tracked + refused when uncovered.
    const emptyUncovered = previewNumericAssignment(doc, 'part-arm', {
      assignments: [{ vertexId: 'v-tip', influences: [] }],
    }, opts(['v-base'], { locks }))
    expect(emptyUncovered.ok).toBe(false)
    expect(emptyUncovered.errors.join(' ')).toMatch(/lacks provenance.*v-tip/)
    expect(emptyUncovered.report.changedVertexIds).toEqual(['v-tip'])
    const emptyCovered = previewNumericAssignment(doc, 'part-arm', {
      assignments: [{ vertexId: 'v-tip', influences: [] }],
    }, opts(['v-tip'], { locks }))
    expect(emptyCovered.ok).toBe(true)
    expect(emptyCovered.report.changedVertexIds).toEqual(['v-tip'])
    expect(rowOf(applyWeightPreview(doc, emptyCovered), 'v-tip')?.influences).toEqual([{ joint: 'elbow', weight: 1 }])
    // Proposal naming only the locked joint filters to empty unlocked entries.
    const lockedOnly = previewNumericAssignment(doc, 'part-arm', {
      assignments: [{ vertexId: 'v-tip', influences: [{ joint: 'elbow', weight: 2 }] }],
    }, opts(['v-tip'], { locks }))
    expect(lockedOnly.ok).toBe(true)
    expect(lockedOnly.report.changedVertexIds).toEqual(['v-tip'])
    expect(lockedOnly.report.discardedMass).toBe(0)
    expect(rowOf(applyWeightPreview(doc, lockedOnly), 'v-tip')?.influences).toEqual([{ joint: 'elbow', weight: 1 }])
  })

  it('provenance: missing operationId or uncovered changed vertex rejects the edit', () => {
    const doc = boundArmDocument()
    const noProv = previewRigidAssignment(doc, 'part-arm', { bindingName: 'elbow', vertexIds: ['v-tip'] },
      { provenance: { operationId: '', sourceVertexIds: ['v-tip'] } })
    expect(noProv.ok).toBe(false)
    expect(noProv.errors.join(' ')).toMatch(/provenance/)
    const uncovered = previewRigidAssignment(doc, 'part-arm', { bindingName: 'elbow', vertexIds: ['v-tip'] },
      opts(['v-base']))
    expect(uncovered.ok).toBe(false)
    expect(uncovered.errors.join(' ')).toMatch(/lacks provenance.*v-tip/)
    expect(uncovered.edit).toBeNull()
  })

  it('single-stroke undo via EditorSession restores prior rows exactly; stale preview refused', () => {
    const doc = boundArmDocument()
    const session = new EditorSession(doc)
    const prior = clonePartSkinRecord(skinRecordFor(doc, 'part-arm')!)
    const p = previewBrushStroke(doc, 'part-arm', {
      stamps: [{ x: 0, y: 1, z: 0 }], radius: 0.5, strength: 1, falloff: 'linear',
      target: [{ joint: 'shoulder', weight: 1 }], vertexIds: ['v-elbow'],
    }, opts(['v-elbow']))
    expect(p.ok).toBe(true)
    expect(session.apply(p.edit!, 'brush')).toBe(true)
    expect(JSON.stringify(skinRecordFor(session.document, 'part-arm')!.rows)).not.toBe(JSON.stringify(prior.rows))
    expect(session.undo()).toBe(true)
    expect(skinRecordFor(session.document, 'part-arm')).toEqual(prior)
    // stale: preview pinned to old revision refused after another edit
    const stale = previewRigidAssignment(doc, 'part-arm', { bindingName: 'shoulder', vertexIds: ['v-tip'] }, opts(['v-tip']))
    session.apply(previewRigidAssignment(session.document, 'part-arm', { bindingName: 'shoulder', vertexIds: ['v-side'] }, opts(['v-side'])).edit!)
    expect(() => applyWeightPreview(session.document, stale)).toThrow(/stale/)
  })

  it('vertex ids preserved through supported move keep their (possibly edited) weights', () => {
    const doc = boundArmDocument()
    const p = previewRigidAssignment(doc, 'part-arm', { bindingName: 'shoulder', vertexIds: ['v-tip'] }, opts(['v-tip']))
    const edited = applyWeightPreview(doc, p)
    const moved = moveSkinBoundVertex(edited, 'part-arm', 'v-tip', { x: 0, y: 2.5, z: 0 })
    expect(moved.parts.find((x) => x.id === 'part-arm')!.mesh.vertices.find((v) => v.id === 'v-tip')!.position).toEqual({ x: 0, y: 2.5, z: 0 })
    expect(rowOf(moved, 'v-tip')).toEqual(rowOf(edited, 'v-tip'))
    expect(skinRecordFor(moved, 'part-arm')!.rows.map((r) => r.vertexId)).toEqual(
      skinRecordFor(edited, 'part-arm')!.rows.map((r) => r.vertexId))
  })

  it('mirror: explicit pairs+binding map transfer; ambiguous maps refused; outside region unchanged', () => {
    const doc = boundArmDocument()
    const palette = skinPaletteFor(doc)!
    const dup = validateMirrorMap(
      [{ sourceVertexId: 'v-elbow', targetVertexId: 'v-side' }, { sourceVertexId: 'v-base', targetVertexId: 'v-side' }],
      { elbow: 'elbow', shoulder: 'shoulder' }, palette)
    expect(dup.join(' ')).toMatch(/ambiguous mirror/)
    const missing = validateMirrorMap([{ sourceVertexId: 'v-elbow', targetVertexId: 'v-side' }],
      { elbow: 'elbow' }, palette, ['v-base'])
    expect(missing.join(' ')).toMatch(/no explicit counterpart/)
    const p = previewMirrorWeights(doc, 'part-arm', {
      pairs: [{ sourceVertexId: 'v-tip', targetVertexId: 'v-side' }],
      bindingMap: { shoulder: 'elbow', elbow: 'shoulder' },
      sourceVertexIds: ['v-tip'],
    }, opts(['v-tip', 'v-side'])) // provenance authorizes source + target
    expect(p.ok).toBe(true)
    const next = applyWeightPreview(doc, p)
    expect(rowOf(next, 'v-side')?.influences).toEqual([
      { joint: 'elbow', weight: 0.5 }, { joint: 'shoulder', weight: 0.5 },
    ])
    expect(rowOf(next, 'v-base')).toEqual(rowOf(doc, 'v-base'))
    expect(rowOf(next, 'v-elbow')).toEqual(rowOf(doc, 'v-elbow'))
    expect(rowOf(next, 'v-tip')).toEqual(rowOf(doc, 'v-tip'))
    // missing binding in map → ambiguous/refused
    const unmapped = previewMirrorWeights(doc, 'part-arm', {
      pairs: [{ sourceVertexId: 'v-tip', targetVertexId: 'v-side' }],
      bindingMap: { shoulder: 'elbow' },
      sourceVertexIds: ['v-tip'],
    }, opts(['v-tip', 'v-side']))
    expect(unmapped.ok).toBe(false)
    expect(unmapped.report.ambiguous.vertexIds).toEqual(['v-tip'])
  })

  it('heatmap data is per-joint scalar with deterministic ramp', () => {
    const doc = boundArmDocument()
    const heat = weightHeatmap(doc, 'part-arm', 'elbow')
    expect(heat.find((h) => h.vertexId === 'v-tip')!.value).toBeCloseTo(0.5)
    expect(heat.find((h) => h.vertexId === 'v-base')!.value).toBe(0)
    expect(heat.find((h) => h.vertexId === 'v-tip')!.color).toEqual(weightHeatmap(doc, 'part-arm', 'elbow').find((h) => h.vertexId === 'v-tip')!.color)
  })

  it('demo: elbow crease repair in posed preview, mirrored, no change outside selected region', () => {
    const doc = boundArmDocument()
    // Repair: v-elbow rigid-elbow → 50/50 crease blend (brush toward shoulder).
    const repair = previewBrushStroke(doc, 'part-arm', {
      stamps: [{ x: 0, y: 1, z: 0 }], radius: 0.25, strength: 0.5, falloff: 'linear',
      target: [{ joint: 'shoulder', weight: 1 }], vertexIds: ['v-elbow'],
    }, opts(['v-elbow']))
    expect(repair.ok).toBe(true)
    const repaired = applyWeightPreview(doc, repair)
    expect(rowOf(repaired, 'v-elbow')?.influences).toEqual([
      { joint: 'elbow', weight: 0.5 }, { joint: 'shoulder', weight: 0.5 },
    ])
    // Mirror repaired v-elbow row onto v-side (explicit pair, identity bindings).
    const mirror = previewMirrorWeights(repaired, 'part-arm', {
      pairs: [{ sourceVertexId: 'v-elbow', targetVertexId: 'v-side' }],
      bindingMap: { shoulder: 'shoulder', elbow: 'elbow' },
      sourceVertexIds: ['v-elbow'],
    }, opts(['v-elbow', 'v-side']))
    expect(mirror.ok).toBe(true)
    const mirrored = applyWeightPreview(repaired, mirror)
    expect(rowOf(mirrored, 'v-side')!.influences).toEqual(rowOf(repaired, 'v-elbow')!.influences)
    // No influence change outside the selected+m mirrored region {v-elbow, v-side}.
    for (const vid of ['v-base', 'v-tip']) expect(rowOf(mirrored, vid)).toEqual(rowOf(doc, vid))
    // Determinism on rerun
    const again = previewMirrorWeights(repaired, 'part-arm', {
      pairs: [{ sourceVertexId: 'v-elbow', targetVertexId: 'v-side' }],
      bindingMap: { shoulder: 'shoulder', elbow: 'elbow' },
      sourceVertexIds: ['v-elbow'],
    }, opts(['v-elbow', 'v-side']))
    expect(again.rows).toEqual(mirror.rows)
  })

  it('posed evaluation sanity: repaired row interpolates between rigid extremes', () => {
    const doc = boundArmDocument()
    const repair = previewNumericAssignment(doc, 'part-arm', {
      assignments: [{ vertexId: 'v-elbow', influences: [{ joint: 'shoulder', weight: 0.5 }, { joint: 'elbow', weight: 0.5 }] }],
    }, opts(['v-elbow']))
    const repaired = applyWeightPreview(doc, repair)
    const rows: SkinVertexWeightRowInput[] = skinRecordFor(repaired, 'part-arm')!.rows.map((r) => ({
      vertexId: r.vertexId, influences: r.influences.map((i) => ({ bindingName: i.joint, weight: i.weight })),
    }))
    const plan = planSkinBind(armDocument(), 'part-arm', rows)
    const rebased = applySkinBindPlan(armDocument(), plan)
    const bindRes = persistedSkinBind(rebased, 'part-arm')!
    expect(bindRes.ok).toBe(true)
    const posed = evaluateSkinVertex(bindRes.bind!, rebased, 'v-elbow', new Map([
      ['g-elbow', { position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 }, scale: { x: 1, y: 1, z: 1 } }],
    ]))
    expect(Number.isFinite(posed.x)).toBe(true)
    expect(Number.isFinite(posed.y)).toBe(true)
    // Rest evaluation matches the rest vertex
    const rest = evaluateSkinVertex(bindRes.bind!, rebased, 'v-elbow')
    expect(rest.x).toBeCloseTo(0); expect(rest.y).toBeCloseTo(1)
  })
})
