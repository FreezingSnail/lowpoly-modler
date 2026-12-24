import { beforeAll, describe, expect, it, vi } from 'vitest'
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
import {
  assertValidProjectDocument, createGroup, createPart, createProject,
  type Face, type PartRecord, type ProjectDocument,
} from './document'
import { createBoxMesh } from './primitives'
import { boundArmDocument } from './partSkin.fixture'
import { countModelExport, exportProjectGlb } from '../export/exportGlb'
vi.mock('./reduceSolidMesh', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./reduceSolidMesh')>()
  return {
    ...actual,
    reduceSolidMesh: async (part: PartRecord, ratio: number) => {
      if (part.id === 'boom') throw new Error('reducer boom')
      return actual.reduceSolidMesh(part, ratio)
    },
  }
})
import { planLodVariant, verifyLodVariant } from './lodVariant'
import { compareSkeletalModelAndLibrary } from '../export/skeletalExport'

const NEUTRAL = [200, 200, 200, 255] as const
function rectFace(id: string, vertexIds: string[], color: readonly [number, number, number, number] = NEUTRAL): Face {
  return { id, vertexIds, baseColor: color, textureId: null, slot: null, uvs: null }
}
function splitRect(id: string, dx = 0, colorB: readonly [number, number, number, number] = NEUTRAL): PartRecord {
  const v = (name: string, x: number, y: number) => ({ id: `${id}-${name}`, position: { x: x + dx, y, z: 0 } })
  return createPart({
    id, name: id, mesh: {
      vertices: [v('a', 0, 0), v('b', 1, 0), v('c', 2, 0), v('d', 2, 1), v('e', 1, 1), v('f', 0, 1)],
      faces: [rectFace(`${id}-left`, [`${id}-a`, `${id}-b`, `${id}-e`, `${id}-f`]), rectFace(`${id}-right`, [`${id}-b`, `${id}-c`, `${id}-d`, `${id}-e`], colorB)],
    },
  })
}
function docWith(...parts: PartRecord[]): ProjectDocument {
  return createProject({ id: 'lod', name: 'LOD', parts })
}
function part(doc: ProjectDocument, id: string): PartRecord {
  const p = doc.parts.find(x => x.id === id); if (!p) throw new Error(`missing ${id}`); return p
}
const bytes = (b: ArrayBuffer) => Buffer.from(b).toString('base64')

describe('planLodVariant (O2)', () => {
  it('reduces a rigid split rectangle, records source map/counts, leaves source untouched', async () => {
    const source = docWith(splitRect('rect'))
    const snapshot = JSON.stringify(source)
    const plan = await planLodVariant(source)
    expect(JSON.stringify(source)).toBe(snapshot)
    expect(plan.ok).toBe(true)
    const r = plan.reports[0]
    expect(r.disposition).toBe('reduced')
    expect(r.before).toEqual({ vertices: 6, faces: 2, triangles: 4 })
    expect(r.after.faces).toBe(1)
    expect(r.sourceMap.faceMap[`${'rect-left'}`]).toContain('rect-left')
    expect(plan.before.faces).toBe(2); expect(plan.after.faces).toBe(1)
    expect(plan.verification.stableBindingPaths).toBe(true)
    expect(plan.verification.sourceUntouched).toBe(true)
    assertValidProjectDocument(plan.document)
  })

  it('deterministic reruns produce identical plans', async () => {
    const source = docWith(splitRect('rect'))
    const a = await planLodVariant(source); const b = await planLodVariant(source)
    expect(JSON.stringify(a.document.parts)).toBe(JSON.stringify(b.document.parts))
    expect(a.reports).toEqual(b.reports)
  })

  it('merges disconnected islands independently', async () => {
    const base = splitRect('isl')
    const shifted: PartRecord = {
      ...splitRect('isl2', 10),
    }
    const merged: PartRecord = createPart({
      id: 'isl', name: 'isl', mesh: {
        vertices: [...base.mesh.vertices, ...shifted.mesh.vertices],
        faces: [...base.mesh.faces, ...shifted.mesh.faces],
      },
    })
    const plan = await planLodVariant(docWith(merged))
    expect(plan.reports[0].disposition).toBe('reduced')
    expect(plan.reports[0].after.faces).toBe(2)
    expect(plan.reports[0].after.vertices).toBe(8)
  })

  it('preserves small pieces with a too-small exclusion', async () => {
    const tiny = createPart({
      id: 'tiny', name: 'tiny', mesh: {
        vertices: [{ id: 'a', position: { x: 0, y: 0, z: 0 } }, { id: 'b', position: { x: 1, y: 0, z: 0 } }, { id: 'c', position: { x: 0, y: 1, z: 0 } }],
        faces: [rectFace('f', ['a', 'b', 'c'])],
      },
    })
    const plan = await planLodVariant(docWith(tiny), { targetTriangleRatio: 0.5 })
    expect(plan.reports[0].disposition).toBe('preserved')
    expect(plan.reports[0].reason).toBe('too-small')
    expect(plan.diagnostics[0].message).toContain('too small')
    expect(part(plan.document, 'tiny').mesh.faces).toHaveLength(1)
  })

  it('protects seams/materials: conflicting coplanar faces stay unmerged', async () => {
    const source = docWith(splitRect('seam', 0, [10, 20, 30, 255]))
    const plan = await planLodVariant(source)
    expect(plan.reports[0].disposition).toBe('preserved')
    expect(plan.reports[0].reason).toBe('seam-or-material-conflict')
    expect(part(plan.document, 'seam').mesh.faces).toHaveLength(2)
    expect(plan.verification.materialErrors).toBe(0)
  })

  it('rejects an impossible target with a bounded diagnostic and no partial reduction', async () => {
    const box = createPart({ id: 'box', name: 'box', mesh: createBoxMesh({ idPrefix: 'box', baseColor: NEUTRAL }) })
    const plan = await planLodVariant(docWith(box), { targetTriangleRatio: 0.01 })
    const r = plan.reports[0]
    expect(r.disposition).toBe('preserved')
    expect(r.reason).toBe('impossible-target')
    expect(r.message).toContain('cannot reach')
    // Unapplied: geometry identical to source.
    expect(part(plan.document, 'box').mesh.faces).toHaveLength(part(docWith(box), 'box').mesh.faces.length)
    const bad = await planLodVariant(docWith(box), { targetTriangleRatio: 0 })
    expect(bad.ok).toBe(false)
    expect(bad.diagnostics[0].code).toBe('invalid-target')
  })

  it('preserves a weighted elbow (sleeve) unchanged with a reason, even when reduction is requested', async () => {
    const source = boundArmDocument()
    const before = JSON.stringify(part(source, 'part-arm'))
    const plan = await planLodVariant(source, { targetTriangleRatio: 0.5 })
    const r = plan.reports.find(x => x.partId === 'part-arm')!
    expect(r.disposition).toBe('preserved')
    expect(r.reason).toBe('skinned-piece-preserved')
    expect(r.message).toContain('provenance')
    expect(JSON.stringify(part(plan.document, 'part-arm'))).toBe(before)
    // Skins byte-identical, deformation at sampled extremes identical.
    expect(JSON.stringify(plan.document.skins)).toBe(JSON.stringify(source.skins))
    expect(r.deformationExtremeDelta).toBeDefined()
    expect(r.deformationExtremeDelta!).toBeLessThanOrEqual(1e-9)
    expect(plan.verification.skinErrors).toBe(0)
  })

  it('skin remap opt-in still refuses when weighted vertices would be dropped', async () => {
    const source = boundArmDocument()
    const plan = await planLodVariant(source, { targetTriangleRatio: 0.5, allowSkinRemap: true })
    const r = plan.reports.find(x => x.partId === 'part-arm')!
    expect(r.disposition).toBe('preserved')
    expect(r.reason).toBe('skinned-piece-preserved')
    expect(r.message).toContain('provenance')
  })

  it('preserves socket-boundary parts and slot contracts, and honors explicit protection', async () => {
    const sock = createGroup({ id: 'Hub', name: 'Hub', parentGroupId: null, extras: { socket: { version: 1, name: 'Hub', role: 'hitch' } } })
    const inner = splitRect('inner'); inner.parentGroupId = 'Hub'
    const guarded = splitRect('guarded')
    const source = createProject({ id: 'lod-sock', name: 'Sock', groups: [sock], parts: [inner, guarded] })
    const plan = await planLodVariant(source, { protectedPartIds: ['guarded'] })
    expect(plan.reports.find(r => r.partId === 'inner')?.reason).toBe('socket-boundary')
    expect(plan.reports.find(r => r.partId === 'guarded')?.reason).toBe('protected-part')
    expect(plan.verification.slotContractsPreserved).toBe(true)
    expect(plan.verification.socketErrors).toBe(0)
  })

  it('demo: cheaper rigid variant exports with the same animation library; damaging sleeve reduction stays unapplied', async () => {
    const boxPart = createPart({ id: 'box', name: 'box', mesh: createBoxMesh({ idPrefix: 'box', baseColor: NEUTRAL }) })
    const source = docWith(boxPart, splitRect('panel'))
    const plan = await planLodVariant(source, { targetTriangleRatio: 0.6 })
    assertValidProjectDocument(plan.document)
    const beforeCounts = countModelExport(source)
    const afterCounts = countModelExport(plan.document)
    // At least the panel face-merge shrinks exported faces; meshes unchanged.
    expect(afterCounts.meshes).toBe(beforeCounts.meshes)
    expect(afterCounts.triangles).toBeLessThanOrEqual(beforeCounts.triangles)
    const srcGlb = await exportProjectGlb(source, { mode: 'model-only' })
    const lodGlb = await exportProjectGlb(plan.document, { mode: 'model-only' })
    expect(lodGlb.byteLength).toBeGreaterThan(0)
    expect(bytes(lodGlb)).not.toBe(bytes(srcGlb))
    // Same library: skeletal library export from source and variant pair.
    const arm = boundArmDocument()
    const armPlan = await planLodVariant(arm, { targetTriangleRatio: 0.5 })
    const srcLib = await exportProjectGlb(arm, { profile: 'skeletal', mode: 'animation-library', clipIds: ['bend'] })
    const lodLib = await exportProjectGlb(armPlan.document, { profile: 'skeletal', mode: 'animation-library', clipIds: ['bend'] })
    expect(lodLib.byteLength).toBe(srcLib.byteLength)
    expect(bytes(lodLib)).toBe(bytes(srcLib))
    // And the bundled skeletal model still exports from the variant.
    const bundled = await exportProjectGlb(armPlan.document, { profile: 'skeletal', mode: 'model-with-animations' })
    expect(bundled.byteLength).toBeGreaterThan(0)
    // Production pair verification (not byte equality alone).
    const pair = compareSkeletalModelAndLibrary(new Uint8Array(bundled), new Uint8Array(lodLib), { model: 'lod-arm.glb', library: 'lod-lib.glb' })
    expect(pair.ok, pair.issues.join('; ')).toBe(true)
    const rigidLib = await exportProjectGlb(armPlan.document, { profile: 'skeletal', mode: 'model-only' })
    expect(compareSkeletalModelAndLibrary(new Uint8Array(bundled), new Uint8Array(rigidLib)).ok).toBe(false)
  })

  it('failed simplification: throwing reducer preserves only that part', async () => {
    const boom = createPart({ id: 'boom', name: 'boom', mesh: createBoxMesh({ idPrefix: 'boom', baseColor: NEUTRAL }) })
    const source = docWith(boom, splitRect('okpanel'))
    const plan = await planLodVariant(source, { targetTriangleRatio: 0.5 })
    const r = plan.reports.find(x => x.partId === 'boom')!
    expect(r.disposition).toBe('preserved')
    expect(r.reason).toBe('simplification-failed')
    expect(r.message).toContain('reducer boom')
    expect(JSON.stringify(part(plan.document, 'boom'))).toBe(JSON.stringify(part(source, 'boom')))
    expect(plan.reports.find(x => x.partId === 'okpanel')?.disposition).toBe('reduced')
  })

  it('nested socket descendants, protected groups, rig-slot occupancy, recipe and instance protection', async () => {
    const sock = createGroup({ id: 'Hub', name: 'Hub', parentGroupId: null, extras: { socket: { version: 1, name: 'Hub', role: 'hitch' } } })
    const mid = createGroup({ id: 'Mid', name: 'Mid', parentGroupId: 'Hub' })
    const inner = splitRect('nested-inner'); inner.parentGroupId = 'Mid'
    const prot = createGroup({ id: 'Prot', name: 'Prot', parentGroupId: null })
    const protSub = createGroup({ id: 'ProtSub', name: 'ProtSub', parentGroupId: 'Prot' })
    const guarded = splitRect('guarded2'); guarded.parentGroupId = 'ProtSub'
    const occ = createGroup({ id: 'Occ', name: 'Occ', parentGroupId: null, extras: { rigSlotOccupancy: { slotId: 'slot-1' } } })
    const occPart = splitRect('occpart'); occPart.parentGroupId = 'Occ'
    const recipePart = splitRect('recipepart')
    const instPart = splitRect('instpart')
    const keyedPart = splitRect('keyedpart')
    const source = createProject({ id: 'lod-prot', name: 'Prot', groups: [sock, mid, prot, protSub, occ], parts: [inner, guarded, occPart, recipePart, instPart, keyedPart] })
    ;(source as unknown as { recipes: unknown[] }).recipes = [{ id: 'r1', kind: 'annular-sector', params: { hullPartId: 'recipepart' } }]
    ;(source as unknown as { instanceLinks: unknown[] }).instanceLinks = [{ sourceGroupId: 'somewhere', copyRootId: 'elsewhere', signature: 'x', nodeIds: { instpart: 'inst-copy' }, faceIds: {} }]
    source.clips = [{ id: 'c1', name: 'c1', tracks: [{ nodeId: 'keyedpart', keys: [{ frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } }] }] }] as never
    const plan = await planLodVariant(source, { protectedGroupIds: ['Prot'] })
    const byId = (id: string) => plan.reports.find(x => x.partId === id)
    expect(byId('nested-inner')?.reason).toBe('socket-boundary')
    expect(byId('guarded2')?.reason).toBe('protected-group')
    expect(byId('occpart')?.reason).toBe('rig-slot-boundary')
    expect(byId('recipepart')?.reason).toBe('recipe-owned')
    expect(byId('instpart')?.reason).toBe('instance-linked')
    expect(byId('keyedpart')?.reason).toBe('keyed-boundary')
    for (const id of ['nested-inner', 'guarded2', 'occpart', 'recipepart', 'instpart', 'keyedpart']) {
      expect(JSON.stringify(part(plan.document, id))).toBe(JSON.stringify(part(source, id)))
    }
  })

  it('real socket/module errors and seam errors fail verification', async () => {
    const sock = createGroup({ id: 'Hub', name: 'Hub', parentGroupId: null, extras: { socket: { version: 1, name: 'Hub', role: 'hitch' } } })
    const inner = splitRect('inner2'); inner.parentGroupId = 'Hub'
    inner.extras = { rigSlotOccupancy: { slotId: 'slot-9' } }
    const source = createProject({ id: 'lod-sockerr', name: 'SE', groups: [sock], parts: [inner] })
    const tamperedSocket = structuredClone(source)
    tamperedSocket.groups[0]!.position.x += 1
    const v1 = verifyLodVariant(source, tamperedSocket)
    expect(v1.socketErrors).toBeGreaterThan(0); expect(v1.ok).toBe(false)
    const tamperedOcc = structuredClone(source)
    tamperedOcc.parts[0]!.extras = { rigSlotOccupancy: { slotId: 'other' } }
    const v2 = verifyLodVariant(source, tamperedOcc)
    expect(v2.socketErrors).toBeGreaterThan(0); expect(v2.ok).toBe(false)
    // Seam: merging across an appearance seam is detected even though boundary geometry is unchanged.
    const seamSource = docWith(splitRect('seam2', 0, [10, 20, 30, 255]))
    const mergedPart = createPart({
      id: 'seam2', name: 'seam2', mesh: {
        vertices: [
          { id: 'seam2-a', position: { x: 0, y: 0, z: 0 } }, { id: 'seam2-c', position: { x: 2, y: 0, z: 0 } },
          { id: 'seam2-d', position: { x: 2, y: 1, z: 0 } }, { id: 'seam2-f', position: { x: 0, y: 1, z: 0 } },
        ],
        faces: [rectFace('seam2-left', ['seam2-a', 'seam2-c', 'seam2-d', 'seam2-f'])],
      },
    })
    const seamVariant = structuredClone(seamSource); seamVariant.parts = [mergedPart]
    const v3 = verifyLodVariant(seamSource, seamVariant)
    expect(v3.seamErrors).toBeGreaterThan(0); expect(v3.ok).toBe(false)
    // Ratio bound: a reduced part above the requested ratio fails verification.
    const rectSource = docWith(splitRect('ratioRect'))
    const rectPlan = await planLodVariant(rectSource)
    const v4 = verifyLodVariant(rectSource, rectPlan.document, { targetTriangleRatio: 0.1 })
    expect(v4.ok).toBe(false)
  })

  it('moved/rotated part or changed extras under a socket fails verification (per-part socket errors)', () => {
    const sock = createGroup({ id: 'Hub', name: 'Hub', parentGroupId: null, extras: { socket: { version: 1, name: 'Hub', role: 'hitch' } } })
    const inner = splitRect('inner3'); inner.parentGroupId = 'Hub'; inner.extras = { note: 'a' }
    const source = createProject({ id: 'lod-sockpart', name: 'SP', groups: [sock], parts: [inner] })
    expect(verifyLodVariant(source, structuredClone(source)).socketErrors).toBe(0)
    const moved = structuredClone(source); moved.parts[0]!.position.x += 1
    const vm = verifyLodVariant(source, moved)
    expect(vm.socketErrors, 'moved').toBeGreaterThan(0); expect(vm.ok).toBe(false); expect(vm.slotContractsPreserved).toBe(false)
    const rotated = structuredClone(source); rotated.parts[0]!.rotation = { x: 0, y: 0.5, z: 0, w: 0.8660254 }
    const vr = verifyLodVariant(source, rotated)
    expect(vr.socketErrors, 'rotated').toBeGreaterThan(0); expect(vr.ok).toBe(false)
    const extras = structuredClone(source); extras.parts[0]!.extras = { note: 'changed' }
    const ve = verifyLodVariant(source, extras)
    expect(ve.socketErrors, 'extras').toBeGreaterThan(0); expect(ve.ok).toBe(false)
  })

  it('added/removed/changed rigSlotOccupancy markers (part and module group) fail verification symmetrically', () => {
    const plain = splitRect('plain')
    const occPart = splitRect('occ3'); occPart.extras = { rigSlotOccupancy: { slotId: 'slot-1' } }
    const occGroup = createGroup({ id: 'Mod', name: 'Mod', parentGroupId: null, extras: { rigSlotOccupancy: { slotId: 'slot-m' } } })
    const modPart = splitRect('modpart'); modPart.parentGroupId = 'Mod'
    const source = createProject({ id: 'lod-occ', name: 'Occ', groups: [occGroup], parts: [plain, occPart, modPart] })
    expect(verifyLodVariant(source, structuredClone(source)).socketErrors).toBe(0)
    const addedPart = structuredClone(source); addedPart.parts[0]!.extras = { rigSlotOccupancy: { slotId: 'slot-new' } }
    const va = verifyLodVariant(source, addedPart)
    expect(va.socketErrors, 'added part marker').toBeGreaterThan(0); expect(va.ok).toBe(false)
    const removedPart = structuredClone(source); delete removedPart.parts[1]!.extras
    const vr = verifyLodVariant(source, removedPart)
    expect(vr.socketErrors, 'removed part marker').toBeGreaterThan(0); expect(vr.ok).toBe(false)
    const changedPart = structuredClone(source); changedPart.parts[1]!.extras = { rigSlotOccupancy: { slotId: 'slot-2' } }
    const vc = verifyLodVariant(source, changedPart)
    expect(vc.socketErrors, 'changed part marker').toBeGreaterThan(0); expect(vc.ok).toBe(false)
    const plainGroupDoc = structuredClone(source)
    plainGroupDoc.groups[0]!.extras = { rigSlotOccupancy: { slotId: 'slot-m2' } }
    const vg = verifyLodVariant(source, plainGroupDoc)
    expect(vg.socketErrors, 'changed module marker').toBeGreaterThan(0); expect(vg.ok).toBe(false)
    const removedGroup = structuredClone(source); delete removedGroup.groups[0]!.extras
    const vrg = verifyLodVariant(source, removedGroup)
    expect(vrg.socketErrors, 'removed module marker').toBeGreaterThan(0); expect(vrg.ok).toBe(false)
    // Added module marker: source group without marker gains one in variant.
    const bare = createGroup({ id: 'Bare', name: 'Bare', parentGroupId: null })
    const barePart = splitRect('barepart'); barePart.parentGroupId = 'Bare'
    const bareSource = createProject({ id: 'lod-occ2', name: 'Occ2', groups: [bare], parts: [barePart] })
    const addedModule = structuredClone(bareSource); addedModule.groups[0]!.extras = { rigSlotOccupancy: { slotId: 'slot-x' } }
    const vam = verifyLodVariant(bareSource, addedModule)
    expect(vam.socketErrors, 'added module marker').toBeGreaterThan(0); expect(vam.ok).toBe(false)
  })

  it('preserved skin rows changed (ids survive) fail verification; remap options are honored exactly', async () => {
    const source = boundArmDocument()
    const tampered = structuredClone(source)
    const row = tampered.skins![0]!.rows[0]!
    row.influences = row.influences.map((inf, i) => ({ joint: inf.joint, weight: i === 0 ? inf.weight * 0.5 : inf.weight * 1.5 }))
    const v = verifyLodVariant(source, tampered)
    expect(v.skinErrors).toBeGreaterThan(0); expect(v.ok).toBe(false)
    // includeSolidReduction=false blocks remap even when allowed.
    const p1 = await planLodVariant(source, { targetTriangleRatio: 0.5, allowSkinRemap: true, includeSolidReduction: false })
    expect(p1.reports.find(x => x.partId === 'part-arm')?.reason).toBe('skinned-piece-preserved')
    expect(p1.reports.find(x => x.partId === 'part-arm')?.message).toContain('includeSolidReduction')
    // No ratio: no invented default.
    const p2 = await planLodVariant(source, { allowSkinRemap: true })
    expect(p2.reports.find(x => x.partId === 'part-arm')?.message).toContain('targetTriangleRatio')
  })
})
