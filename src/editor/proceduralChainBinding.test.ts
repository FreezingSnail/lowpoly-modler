import { describe, expect, it } from 'vitest'
import {
  PROCEDURAL_FISH_INPUT,
  PROCEDURAL_HOSE_INPUT,
  attachRigidPartToJoint,
  bakeProceduralPart,
  bindProceduralChain,
  buildProceduralChainFixture,
  planChainFromCrossSections,
  planProceduralChain,
  planProceduralChainForPart,
  planRigidAttachmentForPart,
  provenanceOfRecipeParams,
  type ProceduralRemapMappingEntry,
  type ProceduralTopologyProvenance,
} from './proceduralChainBinding'
import { exportProjectGlb } from '../export/exportGlb'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { beforeAll, vi } from 'vitest'
import { skinRecordFor, persistedSkinBind, validatePartSkinRecords } from './partSkin'
import { evaluateSkinVertex, makeRigidWeightRows } from './skinDeformation'
import { validateProjectDocument } from './document'
import { clipPoseOverrides } from './animationPose'
import { proceduralChainPanelModel } from '../ui/proceduralChainPanelModel'

// Minimal canvas stubs so skeletal export can run headless (no textures in fixtures).
class TestImageData { readonly data: Uint8ClampedArray; readonly width: number; readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data as ArrayLike<number>); this.width = width; this.height = height } }
class TestCanvasContext { private image: TestImageData | null = null
  translate(): void {} scale(): void {} putImageData(image: TestImageData): void { this.image = image }
  encode(): Uint8Array { if (!this.image) throw new Error('no image data'); return new Uint8Array(8) } }
class TestCanvas { width = 1; height = 1; private readonly ctx = new TestCanvasContext()
  getContext(): TestCanvasContext { return this.ctx }
  toBlob(cb: (b: Blob | null) => void): void { cb(new Blob([new Uint8Array(8)], { type: 'image/png' })) } }
class TestFileReader { result: ArrayBuffer | null = null; onloadend: (() => void) | null = null
  readAsArrayBuffer(blob: Blob): void { void blob.arrayBuffer().then((b) => { this.result = b; this.onloadend?.() }) } }
beforeAll(() => {
  vi.stubGlobal('FileReader', TestFileReader); vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('document', { createElement: (t: string) => { if (t !== 'canvas') throw new Error(`unexpected ${t}`); return new TestCanvas() } })
})

type Json = Record<string, any>
function parseGlb(buffer: ArrayBuffer): { json: Json; bin: Uint8Array } {
  const view = new DataView(buffer); let offset = 12; let json: Json | null = null; let bin: Uint8Array | null = null
  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset, true), type = view.getUint32(offset + 4, true), start = offset + 8
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, start, length)).replace(/\0+$/u, ''))
    else if (type === 0x004e4942) bin = new Uint8Array(buffer, start, length)
    offset = start + length
  }
  if (!json || !bin) throw new Error('missing GLB chunk')
  return { json, bin }
}
const TYPE_W: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }
const CT: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }
function readAcc(json: Json, bin: Uint8Array, idx: number): number[] {
  const a = json.accessors[idx], bv = json.bufferViews[a.bufferView], size = CT[a.componentType], w = TYPE_W[a.type]
  const stride = bv.byteStride ?? size * w, start = (bv.byteOffset ?? 0) + (a.byteOffset ?? 0)
  const v = new DataView(bin.buffer, bin.byteOffset, bin.byteLength), out: number[] = []
  for (let e = 0; e < a.count; e += 1) for (let c = 0; c < w; c += 1) {
    const at = start + e * stride + c * size
    out.push(a.componentType === 5126 ? v.getFloat32(at, true) : a.componentType === 5125 ? v.getUint32(at, true) : a.componentType === 5123 ? v.getUint16(at, true) : v.getUint8(at))
  }
  return out
}
function deformedAt(mesh: THREE.SkinnedMesh, rest: readonly [number, number, number]): THREE.Vector3 {
  const position = mesh.geometry.getAttribute('position') as THREE.BufferAttribute
  const skinIndex = mesh.geometry.getAttribute('skinIndex') as THREE.BufferAttribute
  const skinWeight = mesh.geometry.getAttribute('skinWeight') as THREE.BufferAttribute
  mesh.skeleton!.update(); const bones = mesh.skeleton!.boneMatrices
  let corner = -1
  for (let i = 0; i < position.count; i += 1) {
    if (Math.abs(position.getX(i) - rest[0]) < 1e-6 && Math.abs(position.getY(i) - rest[1]) < 1e-6 && Math.abs(position.getZ(i) - rest[2]) < 1e-6) { corner = i; break }
  }
  if (corner < 0) throw new Error(`no corner at ${rest.join(',')}`)
  const v = new THREE.Vector3(...rest), out = new THREE.Vector3(), tmp = new THREE.Vector3()
  for (let s = 0; s < 4; s += 1) {
    const w = skinWeight.getComponent(corner, s); if (!w) continue
    const j = skinIndex.getComponent(corner, s)
    tmp.copy(v).applyMatrix4(new THREE.Matrix4().fromArray(Array.from(bones.subarray(j * 16, j * 16 + 16))))
    out.addScaledVector(tmp, w)
  }
  return out
}

describe('W2 procedural chain planner', () => {
  it('fish: 8 controls, tapered continuous loft, adjacent weights only', () => {
    const plan = planProceduralChain(PROCEDURAL_FISH_INPUT)
    expect(plan.ok).toBe(true)
    expect(plan.core!.frames).toHaveLength(8)
    expect(plan.provenance!.rings).toBe(15)
    expect(plan.expectedVertexCount).toBe(15 * 8)
    // station widths taper was authored; ring 0 rigid to first, last ring rigid to last
    expect(plan.core!.ringWeights[0].influences).toEqual([{ bindingName: 'joint_0', weight: 1 }])
    const last = plan.core!.ringWeights.at(-1)!
    expect(last.influences).toEqual([{ bindingName: 'joint_7', weight: 1 }])
    // every ring: ≤2 adjacent joints, sums to 1
    for (const r of plan.core!.ringWeights) {
      expect(r.influences.length).toBeLessThanOrEqual(2)
      expect(r.influences.reduce((a, i) => a + i.weight, 0)).toBeCloseTo(1, 9)
      const idx = r.influences.map((i) => Number(i.bindingName.split('_')[1]))
      if (idx.length === 2) expect(idx[1] - idx[0]).toBe(1)
    }
    // uneven sections respected: ring at authored station 3 is rigid joint_3
    // (longitudinal is now cumulative arc length, not axial at)
    const atStation3 = plan.core!.ringWeights.find((r) => Math.abs(r.longitudinal - plan.core!.frames[3].longitudinal) < 1e-9)
    expect(atStation3?.influences).toEqual([{ bindingName: 'joint_3', weight: 1 }])
  })

  it('deterministic reruns are identical', () => {
    const a = planProceduralChain(PROCEDURAL_FISH_INPUT)
    const b = planProceduralChain(PROCEDURAL_FISH_INPUT)
    expect(JSON.stringify(a)).toBe(JSON.stringify(b))
  })

  it('repeated stations refuse cleanly (no frames, explicit issue)', () => {
    const dup = {
      ...PROCEDURAL_FISH_INPUT,
      stations: PROCEDURAL_FISH_INPUT.stations.map((s, i) => (i === 2 ? { ...s, at: PROCEDURAL_FISH_INPUT.stations[1].at } : s)),
    }
    const plan = planProceduralChain(dup)
    expect(plan.ok).toBe(false)
    expect(plan.core).toBeNull()
    expect(plan.issues.some((i) => i.code === 'repeated-station')).toBe(true)
  })

  it('folded chain: far station gets no weight from spatially near segments', () => {
    // U-fold centerline: leg A at y=0, hairpin at x=2, leg B at y=0.2
    // returning to x≈0 — end ring is 0.2m from the start ring in space.
    const sections = [
      { center: { x: 0, y: 0, z: 0 } },
      { center: { x: 2, y: 0, z: 0 } },
      { center: { x: 2, y: 0.2, z: 0 } },
      { center: { x: 0, y: 0.2, z: 0 } },
    ]
    const core = planChainFromCrossSections(sections, [0, 2, 2.1, 2.2, 4.2])
    expect(core.ok).toBe(true)
    const endRing = core.ringWeights.at(-1)!
    expect(endRing.influences).toEqual([{ bindingName: 'joint_3', weight: 1 }])
    const startRing = core.ringWeights[0]
    expect(startRing.influences).toEqual([{ bindingName: 'joint_0', weight: 1 }])
    // rapid curvature at the hairpin is reported, not hidden
    expect(Math.max(...core.frames.map((f) => f.curvatureDegrees))).toBeGreaterThan(80)
    // no ring mentions both fold legs
    for (const r of core.ringWeights) {
      const names = r.influences.map((i) => i.bindingName)
      expect(names.includes('joint_0') && names.includes('joint_3')).toBe(false)
    }
  })

  it('controlCount override respaces controls longitudinally', () => {
    const plan = planProceduralChain(PROCEDURAL_FISH_INPUT, { controlCount: 4 })
    expect(plan.ok).toBe(true)
    expect(plan.core!.frames).toHaveLength(4)
    expect(plan.core!.frames[0].longitudinal).toBe(0)
    expect(plan.core!.frames.at(-1)!.longitudinal).toBeCloseTo(plan.core!.totalLongitudinal, 9)
    expect(plan.core!.totalLongitudinal).toBeGreaterThan(4.6) // arc length incl. offsets > axial span
  })
})

describe('W2 bind to generated loft part (S3 transaction)', () => {
  it('fish: verified bind, rigid fin separate, bend evaluates, save/reopen survives', () => {
    const { document: doc, chain, partId, finPartId } = buildProceduralChainFixture(PROCEDURAL_FISH_INPUT)
    const partPlan = planProceduralChainForPart(doc, partId, PROCEDURAL_FISH_INPUT)
    expect(partPlan.ok).toBe(true)
    expect(partPlan.mode).toBe('verified')
    expect(partPlan.rows).toHaveLength(120)

    const bound = bindProceduralChain(doc, partPlan)
    expect(bound.ok).toBe(true)
    const record = skinRecordFor(bound.document, partId)!
    expect(record.rows).toHaveLength(120)
    // cap vertices: first/last ring rows are rigid end joints
    expect(record.rows[0].influences).toEqual([{ joint: 'joint_0', weight: 1 }])
    expect(record.rows.at(-1)!.influences).toEqual([{ joint: 'joint_7', weight: 1 }])
    expect(validatePartSkinRecords(bound.document)).toEqual([])

    // rigid fin: supported rigid attachment (parented under last joint), NO fabricated skin
    const finAttach = attachRigidPartToJoint(bound.document, finPartId!, 'joint_7')
    expect(finAttach.ok).toBe(true)
    expect(skinRecordFor(finAttach.document, finPartId!)).toBeUndefined()
    const finPlan = planRigidAttachmentForPart(bound.document, finPartId!, 'joint_7')
    expect(finPlan.mode).toBe('rigid-attachment')
    const finPlanBind = bindProceduralChain(bound.document, finPlan)
    expect(finPlanBind.ok).toBe(true)
    expect(skinRecordFor(finPlanBind.document, finPartId!)).toBeUndefined()
    // a forged verified fin plan (old fabrication) is rejected by the binder
    const finPart = bound.document.parts.find((p) => p.id === finPartId)!
    const forged = bindProceduralChain(bound.document, {
      ok: true, mode: 'verified', issues: [], chain, partId: finPartId!,
      rows: makeRigidWeightRows(finPart, 'joint_7'), remapReport: null, hasRecipe: false,
    })
    expect(forged.ok).toBe(false)
    expect(forged.document).toBe(bound.document)

    // scrub the Swim clip's bend via pose overrides; tip moves, base stays
    const bindResult = persistedSkinBind(finPlanBind.document, partId)
    expect(bindResult?.ok).toBe(true)
    if (!bindResult?.ok) return
    const skinBind = bindResult.bind
    const tipId = finPlanBind.document.parts.find((p) => p.id === partId)!.mesh.vertices.at(-1)!.id
    const baseId = finPlanBind.document.parts.find((p) => p.id === partId)!.mesh.vertices[0].id
    const restPose = clipPoseOverrides(finPlanBind.document, finPlanBind.document.clips[0], 0)
    const bentPose = clipPoseOverrides(finPlanBind.document, finPlanBind.document.clips[0], 24)
    const rest = evaluateSkinVertex(skinBind, finPlanBind.document, tipId, restPose)
    const bent = evaluateSkinVertex(skinBind, finPlanBind.document, tipId, bentPose)
    const bentBase = evaluateSkinVertex(skinBind, finPlanBind.document, baseId, bentPose)
    const restBase = evaluateSkinVertex(skinBind, finPlanBind.document, baseId, restPose)
    expect(Math.hypot(bent.x - rest.x, bent.y - rest.y, bent.z - rest.z)).toBeGreaterThan(0.01)
    expect(Math.hypot(bentBase.x - restBase.x, bentBase.y - restBase.y, bentBase.z - restBase.z)).toBeCloseTo(0, 6)

    // save/reopen equivalent: JSON round-trip keeps skin valid + bindable
    const reopened = JSON.parse(JSON.stringify(finPlanBind.document))
    expect(validateProjectDocument(reopened)).toEqual([])
    expect(persistedSkinBind(reopened, partId)?.ok).toBe(true)
  })

  it('second shape (hose) reuses the same binding logic', () => {
    const { document: doc, partId } = buildProceduralChainFixture(PROCEDURAL_HOSE_INPUT, { clipBendDegrees: 60 })
    const partPlan = planProceduralChainForPart(doc, partId, PROCEDURAL_HOSE_INPUT)
    expect(partPlan.ok).toBe(true)
    expect(partPlan.mode).toBe('verified')
    const bound = bindProceduralChain(doc, partPlan)
    expect(bound.ok).toBe(true)
    // abrupt bend detected in frames
    const model = proceduralChainPanelModel(partPlan.chain!, partPlan)
    expect(model.canPersist).toBe(true)
    expect(model.maxInfluences).toBeLessThanOrEqual(2)
    expect(model.maxCurvatureDegrees).toBeGreaterThan(10)
  })

  it('ring-count change refuses without reviewed remap; rollback leaves document untouched', () => {
    const { document: doc, chain, partId } = buildProceduralChainFixture(PROCEDURAL_FISH_INPUT)
    const expected: ProceduralTopologyProvenance = chain.provenance!
    // Regenerated part with different subdivisions => different ring count.
    const regenInput = { ...PROCEDURAL_FISH_INPUT, subdivisions: 3 }
    const regen = buildProceduralChainFixture(regenInput, { partId: 'part-regen' })
    const regenDoc = { ...regen.document, recipes: doc.recipes }
    // plan new spec against the recipe-bearing (old topology) document
    const partPlan = planProceduralChainForPart(
      { ...regenDoc, parts: regen.document.parts.map((p) => p.id === 'part-regen' ? { ...p, id: partId } : p) },
      partId, regenInput, { expectedProvenance: expected },
    )
    expect(partPlan.ok).toBe(false)
    expect(partPlan.issues.some((i) => i.code === 'topology-changed' || i.code === 'ambiguous-mapping' || i.code === 'topology-mismatch')).toBe(true)
    expect(partPlan.rows).toHaveLength(0)
    const before = JSON.stringify(doc)
    const refused = bindProceduralChain(doc, partPlan)
    expect(refused.ok).toBe(false)
    expect(refused.document).toBe(doc)
    expect(JSON.stringify(doc)).toBe(before)

    // bare reviewedRemap:true no longer bypasses: mapping required
    const oldVerts = doc.parts.find((p) => p.id === partId)!.mesh.vertices
    const barePlan = planProceduralChainForPart(regen.document, 'part-regen', regenInput,
      { expectedProvenance: expected, reviewedRemap: true as never, expectedVertexIds: oldVerts.map((v) => v.id) })
    expect(barePlan.ok).toBe(false)

    // verified mapping: per new vertex, interpolate bracketing old rings (same segment index)
    const mapping: ProceduralRemapMappingEntry[] = regen.document.parts.find((p) => p.id === 'part-regen')!.mesh.vertices.map((nv, idx) => {
      const j = idx % 8
      const at = nv.position.z
      const oldRings = 15
      let lo = 0
      for (let r = 0; r < oldRings; r += 1) if (oldVerts[r * 8 + j].position.z <= at + 1e-12) lo = r
      const hi = Math.min(lo + 1, oldRings - 1)
      const a = oldVerts[lo * 8 + j], b = oldVerts[hi * 8 + j]
      if (lo === hi || Math.abs(b.position.z - a.position.z) < 1e-12) return { newVertexId: nv.id, sources: [{ vertexId: a.id, weight: 1 }] }
      const f = (at - a.position.z) / (b.position.z - a.position.z)
      if (f <= 1e-12) return { newVertexId: nv.id, sources: [{ vertexId: a.id, weight: 1 }] }
      if (f >= 1 - 1e-12) return { newVertexId: nv.id, sources: [{ vertexId: b.id, weight: 1 }] }
      return { newVertexId: nv.id, sources: [{ vertexId: a.id, weight: 1 - f }, { vertexId: b.id, weight: f }] }
    })
    const expectedPositions = oldVerts.map((v) => ({ id: v.id, position: v.position }))
    const regenPartPlan = planProceduralChainForPart(
      regen.document, 'part-regen', regenInput,
      { expectedProvenance: expected, reviewedRemap: { mapping }, expectedVertexIds: oldVerts.map((v) => v.id), expectedVertexPositions: expectedPositions },
    )
    expect(regenPartPlan.ok).toBe(true)
    expect(regenPartPlan.mode).toBe('reviewed-remap')
    expect(regenPartPlan.remapReport!.currentVertexCount).toBeGreaterThan(regenPartPlan.remapReport!.previousVertexCount!)
    expect(regenPartPlan.remapReport!.addedVertexIds.length).toBeGreaterThan(0)
    expect(regenPartPlan.remapReport!.mapping).toHaveLength(regenPartPlan.remapReport!.currentVertexCount)
    expect(regenPartPlan.remapReport!.lossFraction).toBeGreaterThanOrEqual(0)
    expect(regenPartPlan.remapReport!.lossFraction).toBeLessThanOrEqual(1)
    const bound = bindProceduralChain(regen.document, regenPartPlan)
    expect(bound.ok).toBe(true)
  })

  it('ambiguous mapping (drifted vertex order) refuses; transient needs explicit allow', () => {
    const { document: doc, partId } = buildProceduralChainFixture(PROCEDURAL_FISH_INPUT)
    const drifted = {
      ...doc,
      parts: doc.parts.map((p) => p.id === partId
        ? { ...p, mesh: { ...p.mesh, vertices: [...p.mesh.vertices].reverse() } }
        : p),
    }
    const plan = planProceduralChainForPart(drifted, partId, PROCEDURAL_FISH_INPUT)
    expect(plan.ok).toBe(false)
    expect(plan.issues.some((i) => i.code === 'ambiguous-mapping')).toBe(true)
    const refused = bindProceduralChain(drifted, plan)
    expect(refused.document).toBe(drifted)

    // transient (no recipe/provenance): rows exist, persistence refused by default
    const noRecipe = { ...doc, recipes: undefined }
    const tPlan = planProceduralChainForPart(noRecipe, partId, PROCEDURAL_FISH_INPUT)
    expect(tPlan.ok).toBe(true)
    expect(tPlan.mode).toBe('transient')
    const tBind = bindProceduralChain(noRecipe, tPlan)
    expect(tBind.ok).toBe(false)
    expect(tBind.document).toBe(noRecipe)
    // allowTransient NEVER persists (preview only)
    const tBound = bindProceduralChain(noRecipe, tPlan, { allowTransient: true })
    expect(tBound.ok).toBe(false)
    expect(tBound.document).toBe(noRecipe)
  })

  it('bake detaches recipe and freezes geometry/skin rows', () => {
    const { document: doc, partId } = buildProceduralChainFixture(PROCEDURAL_FISH_INPUT)
    const partPlan = planProceduralChainForPart(doc, partId, PROCEDURAL_FISH_INPUT)
    const bound = bindProceduralChain(doc, partPlan)
    expect(bound.ok).toBe(true)
    const baked = bakeProceduralPart(bound.document, partId)
    expect(baked.baked).toBe(true)
    expect(baked.document.recipes?.some((r) => (r as { partId?: string }).partId === partId)).toBe(false)
    expect(skinRecordFor(baked.document, partId)?.rows).toHaveLength(120)
    expect(persistedSkinBind(baked.document, partId)?.ok).toBe(true)
  })

  it('provenance hashes expanded subdivision schedule: [2,1,3,1] vs [3,1,2,1] differ', () => {
    const a = planProceduralChain(PROCEDURAL_HOSE_INPUT)
    const b = planProceduralChain({ ...PROCEDURAL_HOSE_INPUT, subdivisions: [3, 1, 2, 1] })
    expect(a.ok && b.ok).toBe(true)
    expect(a.provenance!.signature).not.toBe(b.provenance!.signature)
    expect(a.provenance!.subdivisions).toEqual([2, 1, 3, 1])
    expect(b.provenance!.subdivisions).toEqual([3, 1, 2, 1])
    // ring weights genuinely differ (same totals/stations, different distribution)
    const diff = a.core!.ringWeights.some((r, i) => JSON.stringify(r.influences) !== JSON.stringify(b.core!.ringWeights[i].influences))
    expect(diff).toBe(true)
    // recipe provenance agrees with plan provenance for the same spec
    const { document: doc, partId } = buildProceduralChainFixture(PROCEDURAL_HOSE_INPUT)
    const recipe = (doc.recipes ?? []).find((r): r is Extract<typeof r, { kind: 'longitudinal-loft' }> => r.kind === 'longitudinal-loft' && r.partId === partId)!
    expect(provenanceOfRecipeParams(recipe.params).signature).toBe(a.provenance!.signature)
  })

  it('arc-length weights: smooth offset loft ring fraction is smoothstep, not axial fraction', () => {
    const input = {
      axis: 'z' as const, segments: 6, subdivisions: [4, 1], caps: true, interpolation: 'smooth' as const,
      stations: [
        { at: 0, width: 0.5, height: 0.5, offsetX: 0, offsetY: 0 },
        { at: 1, width: 0.5, height: 0.5, offsetX: 2, offsetY: 0 },
        { at: 2, width: 0.5, height: 0.5, offsetX: 2, offsetY: 0 },
      ],
    }
    const plan = planProceduralChain(input)
    expect(plan.ok).toBe(true)
    // station 1 arc distance ≈ chord sqrt(1^2+2^2) (discrete ring polyline ≥ chord), not axial 1
    expect(plan.core!.frames[1].longitudinal).toBeGreaterThan(Math.sqrt(5))
    expect(plan.core!.frames[1].longitudinal).toBeLessThan(2.4)
    // ring 1 is at axial t=0.25 in gap 0; arc fraction ≈ smoothstep(0.25)=0.15625, not axial 0.25
    const ring1 = plan.core!.ringWeights[1]
    const w1 = ring1.influences.find((i) => i.bindingName === 'joint_1')!.weight
    expect(w1).toBeGreaterThan(0.1)
    expect(w1).toBeLessThan(0.2)
    expect(Math.abs(w1 - 0.25)).toBeGreaterThan(0.05) // axial weighting would give 0.25
  })

  it('arc-length weights: folded-back offset loft station distance exceeds axial span', () => {
    const input = {
      axis: 'z' as const, segments: 6, subdivisions: 2, caps: true, interpolation: 'linear' as const,
      stations: [
        { at: 0, width: 0.5, height: 0.5, offsetX: 0, offsetY: 0 },
        { at: 1, width: 0.5, height: 0.5, offsetX: 2, offsetY: 0 },
        { at: 2, width: 0.5, height: 0.5, offsetX: 0, offsetY: 0 },
      ],
    }
    const plan = planProceduralChain(input)
    expect(plan.core!.frames[1].longitudinal).toBeCloseTo(Math.sqrt(5), 6)
    expect(plan.core!.frames[2].longitudinal).toBeCloseTo(2 * Math.sqrt(5), 6)
    expect(plan.core!.totalLongitudinal).toBeGreaterThan(2)
  })

  it('binder rejects forged/tampered verified plans; transient never persists', () => {
    const { document: doc, partId } = buildProceduralChainFixture(PROCEDURAL_FISH_INPUT)
    const good = planProceduralChainForPart(doc, partId, PROCEDURAL_FISH_INPUT)
    expect(bindProceduralChain(doc, good).ok).toBe(true)
    // tampered rows
    const tampered = { ...good, rows: good.rows.map((r, i) => i === 0 ? { ...r, influences: [{ bindingName: 'joint_0', weight: 0 }] } : r) }
    const t = bindProceduralChain(doc, tampered)
    expect(t.ok).toBe(false); expect(t.document).toBe(doc)
    // dropped bindRequest (caller-built)
    const { bindRequest: _drop, ...noReq } = good
    const n = bindProceduralChain(doc, noReq)
    expect(n.ok).toBe(false); expect(n.document).toBe(doc)
    // no-recipe doc: plan is transient, cannot persist even with allowTransient
    const noRecipe = { ...doc, recipes: undefined }
    const tp = planProceduralChainForPart(noRecipe, partId, PROCEDURAL_FISH_INPUT)
    expect(tp.mode).toBe('transient')
    expect(bindProceduralChain(noRecipe, tp, { allowTransient: true }).ok).toBe(false)
  })

  it('coincident-count reordered rings reject without verified geometric mapping', () => {
    const { document: doc, partId } = buildProceduralChainFixture(PROCEDURAL_FISH_INPUT)
    const part = doc.parts.find((p) => p.id === partId)!
    // reverse vertex order, keep ids attached to slots (ownership drift, same count)
    const drifted = { ...doc, parts: doc.parts.map((p) => p.id === partId ? { ...p, mesh: { ...p.mesh, vertices: [...p.mesh.vertices].reverse() } } : p) }
    const identityMapping = part.mesh.vertices.map((v) => ({ newVertexId: v.id, sources: [{ vertexId: v.id, weight: 1 }] }))
    const plan = planProceduralChainForPart(drifted, partId, PROCEDURAL_FISH_INPUT, {
      reviewedRemap: { mapping: identityMapping },
      expectedVertexIds: part.mesh.vertices.map((v) => v.id),
      expectedVertexPositions: part.mesh.vertices.map((v) => ({ id: v.id, position: v.position })),
    })
    expect(plan.ok).toBe(false)
    expect(plan.issues.some((i) => i.code === 'ambiguous-mapping')).toBe(true)
  })

  it('exported skeletal GLB (fish + hose): bend deformation, taper, frame continuity, rigid fin motion', async () => {
    for (const [label, input, bendDeg] of [['fish', PROCEDURAL_FISH_INPUT, 35], ['hose', PROCEDURAL_HOSE_INPUT, 60]] as const) {
      const { document: doc0, partId, finPartId, chain } = buildProceduralChainFixture(input, { clipBendDegrees: bendDeg })
      const partPlan = planProceduralChainForPart(doc0, partId, input)
      expect(partPlan.ok).toBe(true)
      const bound = bindProceduralChain(doc0, partPlan)
      expect(bound.ok).toBe(true)
      const doc = bound.document
      // frame orientation continuity: successive normals/tangents never flip
      const frames = chain.core!.frames
      for (let i = 1; i < frames.length; i += 1) {
        const nDot = frames[i].normal.x * frames[i - 1].normal.x + frames[i].normal.y * frames[i - 1].normal.y + frames[i].normal.z * frames[i - 1].normal.z
        expect(nDot, `${label} frame ${i} normal continuity`).toBeGreaterThan(0)
      }
      const buffer = await exportProjectGlb(doc, { profile: 'skeletal', mode: 'model-with-animations' })
      const { json, bin } = parseGlb(buffer)
      expect(json.skins?.length).toBeGreaterThanOrEqual(1)
      expect(json.animations?.length).toBeGreaterThanOrEqual(1)
      const skinnedNode = json.nodes.find((n: Json) => n.skin !== undefined)
      expect(skinnedNode).toBeDefined()
      const prim = json.meshes[skinnedNode.mesh].primitives[0]
      expect(prim.attributes.JOINTS_0).toBeDefined()
      expect(prim.attributes.WEIGHTS_0).toBeDefined()
      const positions = readAcc(json, bin, prim.attributes.POSITION)
      // taper: unique ring spans (by axial coord) — middle wider than both ends
      const axialIdx = input.axis === 'x' ? 0 : 2
      const ringsByAxial = new Map<number, number[]>()
      const seen = new Set<string>()
      for (let i = 0; i < positions.length / 3; i += 1) {
        const p = positions.slice(i * 3, i * 3 + 3)
        const key = p.map((x) => x.toFixed(6)).join(',')
        if (seen.has(key)) continue; seen.add(key)
        const ax = Number(p[axialIdx].toFixed(6))
        const arr = ringsByAxial.get(ax) ?? []; arr.push(p[1 - axialIdx] ?? p[0]); ringsByAxial.set(ax, arr)
      }
      const spans = [...ringsByAxial.entries()].sort((a, b) => a[0] - b[0]).map(([, vs]) => Math.max(...vs) - Math.min(...vs))
      // width axis span is only meaningful for fish (axis z, width=x); for hose axis x the cross axes are y/z — use overall max pairwise-ish via y span fallback handled by spans>0
      expect(Math.max(...spans), `${label} ring spans positive`).toBeGreaterThan(0)
      if (label === 'fish') {
        expect(spans[0]).toBeLessThan(Math.max(...spans))
        expect(spans.at(-1)!).toBeLessThan(Math.max(...spans))
      }
      // decode through THREE: bend at end vs rest; fin node world motion
      const gltf = await new GLTFLoader().parseAsync(buffer.slice(0), '')
      gltf.scene.updateMatrixWorld(true)
      let mesh: THREE.SkinnedMesh | null = null
      gltf.scene.traverse((o) => { if (!mesh && o instanceof THREE.SkinnedMesh) mesh = o })
      expect(mesh).not.toBeNull()
      const skinned = mesh as unknown as THREE.SkinnedMesh
      const tipRestPos = (doc.parts.find((p) => p.id === partId)!.mesh.vertices.at(-1)!.position)
      const baseRestPos = (doc.parts.find((p) => p.id === partId)!.mesh.vertices[0].position)
      const tip0 = deformedAt(skinned, [tipRestPos.x, tipRestPos.y, tipRestPos.z])
      const base0 = deformedAt(skinned, [baseRestPos.x, baseRestPos.y, baseRestPos.z])
      let finObj: THREE.Object3D | undefined
      gltf.scene.traverse((o) => { if (o.name.startsWith('Fin') && o.name !== 'Fin') finObj = o })
      const fin0 = finObj ? finObj.getWorldPosition(new THREE.Vector3()).clone() : null
      const clip = gltf.animations[0]
      expect(clip).toBeDefined()
      const mixer = new THREE.AnimationMixer(gltf.scene)
      const action = mixer.clipAction(clip); action.setLoop(THREE.LoopOnce, 1); action.clampWhenFinished = true; action.play()
      mixer.setTime(clip.duration + 1); gltf.scene.updateMatrixWorld(true)
      const tip1 = deformedAt(skinned, [tipRestPos.x, tipRestPos.y, tipRestPos.z])
      const base1 = deformedAt(skinned, [baseRestPos.x, baseRestPos.y, baseRestPos.z])
      expect(tip1.distanceTo(tip0), `${label} exported tip bends`).toBeGreaterThan(0.01)
      expect(base1.distanceTo(base0), `${label} exported base stays`).toBeLessThan(1e-4)
      if (finObj && fin0) {
        const fin1 = finObj.getWorldPosition(new THREE.Vector3())
        expect(fin1.distanceTo(fin0), `${label} rigid fin moves with bend`).toBeGreaterThan(0.01)
      } else if (finPartId) {
        throw new Error(`${label}: fin node not found in exported GLB`)
      }
    }
  })

  it('panel model contract', () => {
    const { document: doc, partId } = buildProceduralChainFixture(PROCEDURAL_FISH_INPUT)
    const chain = planProceduralChain(PROCEDURAL_FISH_INPUT)
    const partPlan = planProceduralChainForPart(doc, partId, PROCEDURAL_FISH_INPUT)
    const model = proceduralChainPanelModel(chain, partPlan)
    expect(model.canPersist).toBe(true)
    expect(model.rows).toHaveLength(10)
    expect(model.issues).toEqual([])
  })
})
