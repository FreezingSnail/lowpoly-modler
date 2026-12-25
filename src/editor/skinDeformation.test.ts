import { describe, expect, it } from 'vitest'
import {
  createGroup, createPart, createProject,
  type PartRecord, type ProjectDocument,
} from './document'
import { clipPoseOverrides } from './animationPose'
import { applySkeletalConversion, planSkeletalConversion } from './skeletalRig'
import { encodeProjectArchive } from '../storage/projectArchive'
import {
  SkinFrameBufferCache,
  cancelSkinPreview, createSkinBind, createSkinPreviewPlan, evaluateSkinCorners,
  evaluateSkinVertex, makeRigidWeightRows, makeTwoJointBlendRows,
  restWorldPoint, skinFrameCacheKey, skinPaletteFor,
  type SkinVertexWeightRowInput,
} from './skinDeformation'

const S45 = 0.7071067811865476
const close = (p: { x: number; y: number; z: number }, x: number, y: number, z = 0) => {
  expect(p.x).toBeCloseTo(x, 9); expect(p.y).toBeCloseTo(y, 9); expect(p.z).toBeCloseTo(z, 9)
}

function armPart(overrides: { position?: {x:number;y:number;z:number}; tipLocal?: {x:number;y:number;z:number} } = {}): PartRecord {
  const tip = overrides.tipLocal ?? { x: 0, y: 2, z: 0 }
  const part = createPart({
    id: 'part-arm', name: 'Arm', parentGroupId: null,
    mesh: {
      vertices: [
        { id: 'v-base', position: { x: 1, y: 0, z: 0 } },
        { id: 'v-elbow', position: { x: 0, y: 1, z: 0 } },
        { id: 'v-tip', position: tip },
        { id: 'v-side', position: { x: 1, y: 1, z: 0 } },
      ],
      faces: [
        { id: 'f-front', vertexIds: ['v-base', 'v-elbow', 'v-tip'], baseColor: [200, 180, 160, 255], textureId: null, slot: null, uvs: null },
        // UV-seam twin face: same source vertices, different UVs (mapped face).
        { id: 'f-seam', vertexIds: ['v-elbow', 'v-tip', 'v-side'], baseColor: [255, 255, 255, 255], textureId: 'tex-1', slot: 0,
          uvs: [{ u: 0, v: 0 }, { u: 1, v: 0 }, { u: 1, v: 1 }] },
      ],
    },
  })
  if (overrides.position) part.position = overrides.position
  return part
}

function armDocument(partOverrides: Parameters<typeof armPart>[0] = {}): ProjectDocument {
  const shoulder = createGroup({ id: 'g-shoulder', name: 'Shoulder' })
  const elbow = createGroup({ id: 'g-elbow', name: 'Elbow', parentGroupId: 'g-shoulder' })
  elbow.position = { x: 0, y: 1, z: 0 }
  elbow.pivot = { x: 0, y: 0.5, z: 0 } // nonzero pivot exercised throughout
  const doc = createProject({
    id: 'project-skin', name: 'Skin Arm',
    groups: [shoulder, elbow],
    parts: [armPart(partOverrides)],
  })
  doc.textures = [{ id: 'tex-1', ownerPartId: 'part-arm', width: 2, height: 2, pixels: new Uint8Array(16) }]
  doc.clips = [{
    id: 'bend', name: 'Bend', endFrame: 24, loop: false,
    tracks: [
      { nodeId: 'g-elbow', keys: [
        { frame: 0, position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
        { frame: 24, position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: S45, w: S45 } },
      ]},
      { nodeId: 'g-shoulder', keys: [
        { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
        { frame: 24, position: { x: 1, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
      ]},
    ],
  }]
  doc.sharedRig = applySkeletalConversion(doc, planSkeletalConversion(doc, { rootGroupId: 'g-shoulder' })).sharedRig
  return doc
}

const bentOverrides = (doc: ProjectDocument) => clipPoseOverrides(doc, doc.clips[0], 24)
const restOverrides = (doc: ProjectDocument) => clipPoseOverrides(doc, doc.clips[0], 0)

function rigidRows(doc: ProjectDocument, binding = 'elbow'): SkinVertexWeightRowInput[] {
  return makeRigidWeightRows(doc.parts[0], binding)
}

describe('skin palette bind (S2)', () => {
  it('resolves palette from skeletal rig in parent-first order', () => {
    const doc = armDocument()
    expect(skinPaletteFor(doc)?.map((j) => [j.bindingName, j.groupId, j.parentBinding])).toEqual([
      ['shoulder', 'g-shoulder', null],
      ['elbow', 'g-elbow', 'shoulder'],
    ])
  })

  it('analytic bend: fully-weighted tip (0,2,0) -> (-1,1,0) at +90°Z elbow, shoulder still', () => {
    const doc = armDocument()
    // Shoulder track moves root; use elbow-only overrides for the analytic case.
    const elbowOnly = new Map(bentOverrides(doc))
    elbowOnly.set('g-shoulder', { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } })
    const res = createSkinBind(doc, 'part-arm', rigidRows(doc))
    expect(res.ok).toBe(true)
    if (!res.ok) return
    close(evaluateSkinVertex(res.bind, doc, 'v-tip', restOverrides(doc)), 0, 2) // rest = M0·v
    close(evaluateSkinVertex(res.bind, doc, 'v-tip', elbowOnly), -1, 1)
    close(restWorldPoint(res.bind, { x: 0, y: 2, z: 0 }), 0, 2)
  })

  it('analytic blend: 50/50 shoulder+elbow point starting at tip -> (-0.5,1.5,0)', () => {
    const doc = armDocument()
    const elbowOnly = new Map(bentOverrides(doc))
    elbowOnly.set('g-shoulder', { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } })
    // Complete deterministic table: blend only v-tip, others rigid shoulder.
    const clean = makeTwoJointBlendRows(doc.parts[0], { bindingA: 'shoulder', bindingB: 'elbow', weightA: 0.5, vertexIds: ['v-tip'] })
    const res = createSkinBind(doc, 'part-arm', clean)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    close(evaluateSkinVertex(res.bind, doc, 'v-tip', elbowOnly), -0.5, 1.5)
    close(evaluateSkinVertex(res.bind, doc, 'v-tip', restOverrides(doc)), 0, 2)
  })

  it('nonidentity mesh rest (translated part) still lands analytic tip; rest matches M0·v', () => {
    const doc = armDocument({ position: { x: 1, y: 0, z: 0 }, tipLocal: { x: -1, y: 2, z: 0 } })
    // Other vertices are authored in local space; only tip is asserted.
    const res = createSkinBind(doc, 'part-arm', rigidRows(doc))
    expect(res.ok).toBe(true)
    if (!res.ok) return
    close(restWorldPoint(res.bind, { x: -1, y: 2, z: 0 }), 0, 2)
    const elbowOnly = new Map(bentOverrides(doc))
    elbowOnly.set('g-shoulder', { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } })
    close(evaluateSkinVertex(res.bind, doc, 'v-tip', elbowOnly), -1, 1)
  })

  it('moving root translates the rigid tip with the elbow joint', () => {
    const doc = armDocument()
    const res = createSkinBind(doc, 'part-arm', rigidRows(doc))
    expect(res.ok).toBe(true)
    if (!res.ok) return
    // Full bent pose: shoulder key moves root +1x, elbow +90°Z about (1,1,0).
    close(evaluateSkinVertex(res.bind, doc, 'v-tip', bentOverrides(doc)), 0, 1)
  })

  it('one-weight rigid transform equals direct J·inv(J0)·M0·v', () => {
    const doc = armDocument()
    const res = createSkinBind(doc, 'part-arm', rigidRows(doc, 'shoulder'))
    expect(res.ok).toBe(true)
    if (!res.ok) return
    // Shoulder-only rigid at rest clip frame 0 == rest world point for every vertex.
    for (const v of doc.parts[0].mesh.vertices) {
      const got = evaluateSkinVertex(res.bind, doc, v.id, restOverrides(doc))
      const want = restWorldPoint(res.bind, v.position)
      close(got, want.x, want.y, want.z)
    }
  })
})

describe('skin bind validation (atomic, structured)', () => {
  const codes = (rows: SkinVertexWeightRowInput[], doc = armDocument()) => {
    const res = createSkinBind(doc, 'part-arm', rows)
    expect(res.ok).toBe(false)
    expect(res.bind).toBeNull()
    return res.ok ? [] : res.errors
  }

  it('missing row and unknown vertex are named', () => {
    const rows = rigidRows(armDocument())
    const doc = armDocument()
    const missing = codes(rows.slice(1), doc)
    expect(missing.some((e) => e.code === 'missing-row' && e.partId === 'part-arm' && e.vertexId === 'v-base')).toBe(true)
    const unknown = codes([...rigidRows(doc), { vertexId: 'v-nope', influences: [{ bindingName: 'elbow', weight: 1 }] }], doc)
    expect(unknown.some((e) => e.code === 'unknown-vertex' && e.vertexId === 'v-nope')).toBe(true)
  })

  it('weight sum / NaN / negative / zero / duplicate / >4 influences rejected', () => {
    const doc = armDocument()
    const base = rigidRows(doc)
    const withTip = (influences: SkinVertexWeightRowInput['influences']) =>
      base.map((r) => r.vertexId === 'v-tip' ? { vertexId: 'v-tip', influences } : r)
    expect(codes(withTip([{ bindingName: 'elbow', weight: 0.5 }]), doc).some((e) => e.code === 'weight-sum')).toBe(true)
    expect(codes(withTip([{ bindingName: 'elbow', weight: Number.NaN }]), doc).some((e) => e.code === 'non-finite-weight')).toBe(true)
    expect(codes(withTip([{ bindingName: 'elbow', weight: -0.5 }, { bindingName: 'shoulder', weight: 1.5 }]), doc).some((e) => e.code === 'non-positive-weight')).toBe(true)
    expect(codes(withTip([{ bindingName: 'elbow', weight: 0 }, { bindingName: 'shoulder', weight: 1 }]), doc).some((e) => e.code === 'non-positive-weight')).toBe(true)
    expect(codes(withTip([{ bindingName: 'elbow', weight: 0.5 }, { bindingName: 'elbow', weight: 0.5 }]), doc).some((e) => e.code === 'duplicate-influence')).toBe(true)
    const five = codes(withTip([0, 1, 2, 3, 4].map((jointIndex) => ({ jointIndex, weight: 0.2 }))), doc)
    expect(five.some((e) => e.code === 'too-many-influences')).toBe(true)
  })

  it('unknown binding and out-of-range joint index rejected with vertex named', () => {
    const doc = armDocument()
    const base = rigidRows(doc)
    const withTip = (influences: SkinVertexWeightRowInput['influences']) =>
      base.map((r) => r.vertexId === 'v-tip' ? { vertexId: 'v-tip', influences } : r)
    const unknown = codes(withTip([{ bindingName: 'ghost', weight: 1 }]), doc)
    expect(unknown.some((e) => e.code === 'unknown-binding' && e.bindingName === 'ghost' && e.vertexId === 'v-tip')).toBe(true)
    const oor = codes(withTip([{ jointIndex: 99, weight: 1 }]), doc)
    expect(oor.some((e) => e.code === 'joint-index-out-of-range' && e.jointIndex === 99)).toBe(true)
  })

  it('duplicate row and empty row rejected; unknown part rejected', () => {
    const doc = armDocument()
    const rows = rigidRows(doc)
    expect(codes([...rows, rows[0]], doc).some((e) => e.code === 'duplicate-row')).toBe(true)
    expect(codes(rows.map((r, i) => i === 0 ? { vertexId: r.vertexId, influences: [] } : r), doc).some((e) => e.code === 'empty-row')).toBe(true)
    const res = createSkinBind(doc, 'part-nope', rows)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.errors[0].code).toBe('missing-part')
  })
})

describe('corner mapping, seams, split normals', () => {
  it('derives indexed buffers: seam twins equal positions, joints/weights in key, flat normals consistent', () => {
    const doc = armDocument()
    const res = createSkinBind(doc, 'part-arm', rigidRows(doc))
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const elbowOnly = new Map(bentOverrides(doc))
    elbowOnly.set('g-shoulder', { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } })
    const buffers = evaluateSkinCorners(res.bind, doc, elbowOnly)
    expect(buffers.triangleCount).toBe(2)
    expect(buffers.indices.length).toBe(6)
    expect(buffers.vertices.length).toBeGreaterThan(3) // seam/split corners replicated
    // Joint indices/weights per emitted vertex: rigid elbow = palette 1, all slots padded.
    for (let i = 0; i < buffers.vertexCount; i += 1) {
      expect(buffers.jointIndices[i * 4]).toBe(1)
      expect(buffers.weights[i * 4]).toBeCloseTo(1, 6)
      expect(buffers.weights[i * 4 + 1]).toBe(0)
    }
    // Seam twins: same source vertex emitted more than once; positions identical.
    const bySource = new Map<string, number[]>()
    buffers.vertices.forEach((rec, i) => bySource.set(rec.sourceVertexId, [...(bySource.get(rec.sourceVertexId) ?? []), i]))
    const tipEmissions = bySource.get('v-tip') ?? []
    expect(tipEmissions.length).toBeGreaterThan(1) // f-front + f-seam twins
    const pos = (i: number) => [buffers.positions[i * 3], buffers.positions[i * 3 + 1], buffers.positions[i * 3 + 2]]
    for (const i of tipEmissions) {
      const [x, y, z] = pos(i)
      expect(x).toBeCloseTo(-1, 5); expect(y).toBeCloseTo(1, 5); expect(z).toBeCloseTo(0, 5)
    }
    // Triangulated index positions equal source evaluation.
    close(evaluateSkinVertex(res.bind, doc, 'v-tip', elbowOnly), -1, 1)
    // Flat faceNormals: three corners of a triangle share one geometric normal.
    for (let t = 0; t < buffers.triangleCount; t += 1) {
      const a = t * 9
      expect(buffers.faceNormals[a]).toBe(buffers.faceNormals[a + 3])
      expect(buffers.faceNormals[a + 1]).toBe(buffers.faceNormals[a + 4])
      expect(buffers.faceNormals[a + 2]).toBe(buffers.faceNormals[a + 5])
      const len = Math.hypot(buffers.faceNormals[a], buffers.faceNormals[a + 1], buffers.faceNormals[a + 2])
      expect(len).toBeCloseTo(1, 5)
    }
    // Authored normals normalized per emitted vertex; winding/provenance preserved.
    for (let i = 0; i < buffers.vertexCount; i += 1) {
      const len = Math.hypot(buffers.normals[i * 3], buffers.normals[i * 3 + 1], buffers.normals[i * 3 + 2])
      expect(len).toBeCloseTo(1, 5)
    }
    expect(buffers.triangles.map((t) => t.faceId)).toEqual(['f-front', 'f-seam'])
    expect(buffers.faceSpans.map((s) => s.faceId)).toEqual(['f-front', 'f-seam'])
    expect(buffers.materials.length).toBeGreaterThanOrEqual(1)
    expect(buffers.sourcePositions.get('v-tip')).toBeDefined()
    close(buffers.sourcePositions.get('v-tip')!, -1, 1)
  })

  it('rest corner evaluation reproduces rest world positions', () => {
    const doc = armDocument()
    const res = createSkinBind(doc, 'part-arm', rigidRows(doc, 'shoulder'))
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const buffers = evaluateSkinCorners(res.bind, doc, restOverrides(doc))
    const tip = buffers.sourcePositions.get('v-tip')!
    close(tip, 0, 2)
  })
})

describe('transient preview plan + cancel (no mutation)', () => {
  it('plan samples rest vs bent frames with bounds/samples; cancel leaves document+archive unchanged', () => {
    const doc = armDocument()
    const beforeJson = JSON.stringify(doc)
    const beforeArchive = encodeProjectArchive(doc)
    const rows = makeRigidWeightRows(doc.parts[0], 'elbow')
    rows[2] = { vertexId: 'v-tip', influences: [{ bindingName: 'shoulder', weight: 0.5 }, { bindingName: 'elbow', weight: 0.5 }] }
    const plan = createSkinPreviewPlan(doc, 'part-arm', rows, { clipId: 'bend', frames: [0, 24], sampleVertexIds: ['v-tip'] })
    expect(plan.ok).toBe(true)
    expect(plan.mutatesDocument).toBe(false)
    expect(plan.bindingNames).toEqual(['shoulder', 'elbow'])
    expect(plan.frames).toHaveLength(2)
    const rest = plan.frames[0]; const bent = plan.frames[1]
    close(rest.samples[0].world, 0, 2)
    // Bent frame also moves root (+1x): blend = 0.5*(1,2) + 0.5*(0,1) = (0.5,1.5)
    close(bent.samples[0].world, 0.5, 1.5)
    expect(rest.bounds).not.toBeNull(); expect(bent.bounds).not.toBeNull()
    expect(bent.jointWorldPositions[1].x).toBeCloseTo(1, 9)
    const cancelled = cancelSkinPreview(plan)
    expect(cancelled).toEqual({ cancelled: true, partId: 'part-arm', documentChanged: false })
    expect(JSON.stringify(doc)).toBe(beforeJson)
    expect(encodeProjectArchive(doc)).toEqual(beforeArchive)
  })

  it('invalid preview table returns structured errors and no frames', () => {
    const doc = armDocument()
    const plan = createSkinPreviewPlan(doc, 'part-arm', [{ vertexId: 'v-tip', influences: [{ bindingName: 'ghost', weight: 1 }] }], { clipId: 'bend' })
    expect(plan.ok).toBe(false)
    expect(plan.frames).toEqual([])
    expect(plan.errors.some((e) => e.code === 'unknown-binding')).toBe(true)
    expect(plan.errors.some((e) => e.code === 'missing-row')).toBe(true)
  })
})

describe('two-joint rows subset contract (deterministic, complete)', () => {
  it('includes every vertex in part order; non-selected rigid to fallback', () => {
    const doc = armDocument()
    const rows = makeTwoJointBlendRows(doc.parts[0], { bindingA: 'shoulder', bindingB: 'elbow', weightA: 0.25, vertexIds: ['v-tip', 'v-elbow'] })
    expect(rows.map((r) => r.vertexId)).toEqual(['v-base', 'v-elbow', 'v-tip', 'v-side'])
    expect(rows[0].influences).toEqual([{ bindingName: 'shoulder', weight: 1 }])
    expect(rows[2].influences).toEqual([{ bindingName: 'shoulder', weight: 0.25 }, { bindingName: 'elbow', weight: 0.75 }])
    expect(createSkinBind(doc, 'part-arm', rows).ok).toBe(true)
    const fb = makeTwoJointBlendRows(doc.parts[0], { bindingA: 'shoulder', bindingB: 'elbow', weightA: 0.5, vertexIds: ['v-tip'], fallbackBindingName: 'elbow' })
    expect(fb[0].influences).toEqual([{ bindingName: 'elbow', weight: 1 }])
    expect(() => makeTwoJointBlendRows(doc.parts[0], { bindingA: 'shoulder', bindingB: 'elbow', weightA: 1 })).toThrow(RangeError)
  })
})

describe('effective nonzero parent pivot + rotated nested root', () => {
  it('parent (shoulder) pivot (1,0,0) shifts bent tip to (-2,2,0) — T(-c_parent) path', () => {
    const doc = armDocument()
    doc.groups.find((g) => g.id === 'g-shoulder')!.pivot = { x: 1, y: 0, z: 0 }
    const res = createSkinBind(doc, 'part-arm', makeRigidWeightRows(doc.parts[0], 'elbow'))
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const elbowOnly = new Map(bentOverrides(doc))
    elbowOnly.set('g-shoulder', { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } })
    close(evaluateSkinVertex(res.bind, doc, 'v-tip', restOverrides(doc)), 0, 2)
    // J_e = T(-1,0)·T(0,1)·R90; invBind*T(1,-1)·(0,2)=(1,1) -> (-1,1)+(-1,1)=(-2,2)
    close(evaluateSkinVertex(res.bind, doc, 'v-tip', elbowOnly), -2, 2)
  })

  it('rotated root above shoulder (nonidentity parent): bent tip -> (-4,0,0)', () => {
    const doc = armDocument()
    doc.groups.find((g) => g.id === 'g-shoulder')!.pivot = { x: 1, y: 0, z: 0 }
    const root = createGroup({ id: 'g-root', name: 'Root' })
    root.rotation = { x: 0, y: 0, z: S45, w: S45 }
    doc.groups.unshift(root)
    doc.groups.find((g) => g.id === 'g-shoulder')!.parentGroupId = 'g-root'
    const res = createSkinBind(doc, 'part-arm', makeRigidWeightRows(doc.parts[0], 'elbow'))
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const elbowOnly = new Map(bentOverrides(doc))
    elbowOnly.set('g-shoulder', { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } })
    close(evaluateSkinVertex(res.bind, doc, 'v-tip', restOverrides(doc)), 0, 2)
    close(evaluateSkinVertex(res.bind, doc, 'v-tip', elbowOnly), -4, 0)
  })
})

describe('split normals, handedness, no-double-transform', () => {
  it('shared source vertex on two planes keeps distinct split normals; winding handedness preserved under rigid bend', () => {
    const doc = armDocument()
    const part = doc.parts[0]
    part.mesh.vertices.push({ id: 'v-out', position: { x: 0, y: 1, z: 1 } })
    part.mesh.faces[1] = { id: 'f-side', vertexIds: ['v-tip', 'v-elbow', 'v-out'], baseColor: [255, 255, 255, 255], textureId: null, slot: null, uvs: null }
    const rows = [...makeRigidWeightRows(part, 'elbow')]
    const res = createSkinBind(doc, 'part-arm', rows)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const elbowOnly = new Map(bentOverrides(doc))
    elbowOnly.set('g-shoulder', { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } })
    const buffers = evaluateSkinCorners(res.bind, doc, elbowOnly)
    const tipIdx = buffers.vertices.flatMap((v, i) => (v.sourceVertexId === 'v-tip' ? [i] : []))
    expect(tipIdx.length).toBeGreaterThanOrEqual(2)
    const nOf = (i: number) => [buffers.normals[i * 3]!, buffers.normals[i * 3 + 1]!, buffers.normals[i * 3 + 2]!]
    const normals = tipIdx.map(nOf)
    const unique = new Set(normals.map((n) => n.map((v) => v.toFixed(4)).join(',')))
    expect(unique.size).toBeGreaterThanOrEqual(2) // split normals stay distinct
    // Same source+row => identical positions for every emission.
    for (const i of tipIdx) close({ x: buffers.positions[i * 3]!, y: buffers.positions[i * 3 + 1]!, z: buffers.positions[i * 3 + 2]! }, -1, 1)
    // f-front winding (1,0),(0,1),(0,2) gives rest normal -Z, invariant under Z-rotation; f-side rest -X -> -Y.
    expect(normals.some((n) => Math.abs(n[2] + 1) < 1e-6)).toBe(true)
    expect(normals.some((n) => Math.abs(n[1] + 1) < 1e-6 && Math.abs(n[0]) < 1e-6)).toBe(true)
    // Handedness: cross(e1,e2) of evaluated winding == emitted faceNormal
    // (positive-determinant rigid transform never flips winding).
    for (let t = 0; t < buffers.triangleCount; t += 1) {
      const [a, b, c] = [buffers.indices[t * 3]!, buffers.indices[t * 3 + 1]!, buffers.indices[t * 3 + 2]!]
      const P = (i: number) => [buffers.positions[i * 3]!, buffers.positions[i * 3 + 1]!, buffers.positions[i * 3 + 2]!] as const
      const [ax, ay, az] = P(a); const [bx, by, bz] = P(b); const [cx, cy, cz] = P(c)
      const e1 = [bx - ax, by - ay, bz - az]; const e2 = [cx - ax, cy - ay, cz - az]
      const cr = [e1[1]! * e2[2]! - e1[2]! * e2[1]!, e1[2]! * e2[0]! - e1[0]! * e2[2]!, e1[0]! * e2[1]! - e1[1]! * e2[0]!]
      const len = Math.hypot(...cr)
      const fn = [buffers.faceNormals[t * 9]!, buffers.faceNormals[t * 9 + 1]!, buffers.faceNormals[t * 9 + 2]!]
      expect(len).toBeGreaterThan(1e-9)
      for (let k = 0; k < 3; k += 1) expect(fn[k]).toBeCloseTo(cr[k]! / len, 6)
      // Face normal agrees with (transformed) authored corner normal: dot = 1 rigid.
      const an = nOf(a)
      const dot = an[0]! * fn[0]! + an[1]! * fn[1]! + an[2]! * fn[2]!
      expect(dot).toBeCloseTo(1, 5)
    }
  })

  it('nonidentity part corner mapping: buffers equal M0·local exactly once (no double transform)', () => {
    const doc = armDocument()
    const part = doc.parts[0]
    part.position = { x: 1, y: 2, z: 0 }
    part.rotation = { x: 0, y: 0, z: S45, w: S45 }
    part.scale = { x: 2, y: 1, z: 1 }
    const res = createSkinBind(doc, 'part-arm', makeRigidWeightRows(part, 'shoulder'))
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const buffers = evaluateSkinCorners(res.bind, doc, restOverrides(doc))
    for (const v of part.mesh.vertices) {
      const want = restWorldPoint(res.bind, v.position)
      const got = buffers.sourcePositions.get(v.id)!
      close(got, want.x, want.y, want.z)
      // Emitted corner positions for this source equal the same single-M0 point.
      buffers.vertices.forEach((rec, i) => {
        if (rec.sourceVertexId !== v.id) return
        close({ x: buffers.positions[i * 3]!, y: buffers.positions[i * 3 + 1]!, z: buffers.positions[i * 3 + 2]! }, want.x, want.y, want.z)
      })
    }
  })
})

describe('continuous scrub + palette caching (S2 drift 2/3)', () => {
  const blendedRows = (doc: ProjectDocument) => makeTwoJointBlendRows(doc.parts[0], { bindingA: 'shoulder', bindingB: 'elbow', weightA: 0.5, vertexIds: ['v-tip'] })

  it('evaluateAtFrame: rest / mid / bent / fractional are true continuous poses, not sampled-frame fallback', () => {
    const doc = armDocument()
    const rows = blendedRows(doc)
    const plan = createSkinPreviewPlan(doc, 'part-arm', rows, { clipId: 'bend' }) // default frames [0,24] only
    expect(plan.frames.map((f) => f.frame)).toEqual([0, 24])
    expect(plan.evaluateAtFrame).toBeDefined()
    const at = (f: number | null) => plan.evaluateAtFrame!(f)
    const tip = (f: number | null) => at(f).samples.find((s) => s.vertexId === 'v-tip')!.world
    close(tip(0), 0, 2)
    close(tip(24), 0.5, 1.5) // bent + root +1x (existing analytic)
    // Mid-frame 12: elbow 45° slerp, shoulder x=0.5. Shoulder contribution (0.5,2);
    // elbow contribution: pivot (0,1+0.5?) — compute via direct clip overrides as oracle,
    // but assert it is strictly between endpoints componentwise-ish + differs from both.
    const mid = tip(12)
    expect(Math.abs(mid.x - 0.5)).toBeGreaterThan(0.05)
    expect(Math.abs(mid.y - 1.5)).toBeGreaterThan(0.05)
    // Oracle equality with fresh clip sampling (continuous, not nearest sampled plan frame):
    const res = createSkinBind(doc, 'part-arm', rows)
    if (!res.ok) throw new Error('bind failed')
    for (const f of [0, 6, 12, 12.5, 18.25, 24]) {
      const want = evaluateSkinVertex(res.bind, doc, 'v-tip', clipPoseOverrides(doc, doc.clips[0], f))
      close(tip(f), want.x, want.y)
      expect(at(f).buffers).toBeDefined()
      expect(at(f).buffers!.triangleCount).toBeGreaterThan(0)
    }
    // Fractional differs from neighbouring integers (true interpolation).
    const a = tip(12.5); const b = tip(12)
    expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(1e-4)
    // Out-of-range clamps via clip sampler boundary pose, still finite.
    close(tip(-5), tip(0).x, tip(0).y)
    expect(() => at(Number.NaN)).toThrow()
  })

  it('palette computed once per frame/miss; cache reuse across scrub, invalidation on revision/topology/weights', () => {
    const doc = armDocument()
    const rows = blendedRows(doc)
    let paletteCount = 0
    const cache = new SkinFrameBufferCache()
    const plan = createSkinPreviewPlan(doc, 'part-arm', rows, {
      clipId: 'bend', frames: [], cache, revision: 1,
      onPaletteComputed: () => { paletteCount += 1 },
    })
    expect(plan.ok).toBe(true)
    const at = plan.evaluateAtFrame!
    at(12); expect(paletteCount).toBe(1); expect(cache.stats.paletteComputations).toBe(1)
    const firstBuffers = at(12).buffers
    at(12); at(12)
    expect(paletteCount).toBe(1) // scrub within same frame: cache hit, no palette rebuild
    expect(at(12).buffers).toBe(firstBuffers)
    expect(cache.stats.hits).toBeGreaterThanOrEqual(2)
    at(18); expect(paletteCount).toBe(2) // new frame: exactly one more palette
    // Revision change: new key -> miss + recompute.
    const plan2 = createSkinPreviewPlan(doc, 'part-arm', rows, { clipId: 'bend', frames: [], cache, revision: 2, onPaletteComputed: () => { paletteCount += 1 } })
    plan2.evaluateAtFrame!(12)
    expect(paletteCount).toBe(3)
    // Weights change: different key.
    const rows2 = makeRigidWeightRows(doc.parts[0], 'elbow')
    const plan3 = createSkinPreviewPlan(doc, 'part-arm', rows2, { clipId: 'bend', frames: [], cache, revision: 2, onPaletteComputed: () => { paletteCount += 1 } })
    plan3.evaluateAtFrame!(12)
    expect(paletteCount).toBe(4)
    // Topology change: key differs.
    const bind = createSkinBind(doc, 'part-arm', rows)
    if (!bind.ok) throw new Error('bind failed')
    const keyA = skinFrameCacheKey(bind.bind, doc, 1, 12)
    doc.parts[0].mesh.faces[0].vertexIds = ['v-elbow', 'v-tip', 'v-base']
    expect(skinFrameCacheKey(bind.bind, doc, 1, 12)).not.toBe(keyA)
    doc.parts[0].mesh.faces[0].vertexIds = ['v-base', 'v-elbow', 'v-tip']
    // Explicit invalidation drops entries and forces recompute.
    cache.invalidate()
    expect(cache.stats.entries).toBe(0)
    const before = paletteCount
    plan.evaluateAtFrame!(12)
    expect(paletteCount).toBe(before + 1)
  })

  it('shared cache: two clips at same frame+revision never reuse stale buffers (S2 drift regression)', () => {
    const doc = armDocument()
    doc.clips.push({
      id: 'bend-reverse', name: 'Bend Reverse', endFrame: 24, loop: false,
      tracks: [
        { nodeId: 'g-elbow', keys: [
          { frame: 0, position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
          { frame: 24, position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: -S45, w: S45 } },
        ]},
        { nodeId: 'g-shoulder', keys: [
          { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
          { frame: 24, position: { x: 1, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
        ]},
      ],
    })
    const rows = makeRigidWeightRows(doc.parts[0], 'elbow')
    const cache = new SkinFrameBufferCache()
    const fwd = createSkinPreviewPlan(doc, 'part-arm', rows, { clipId: 'bend', frames: [], cache, revision: 5 })
    const rev = createSkinPreviewPlan(doc, 'part-arm', rows, { clipId: 'bend-reverse', frames: [], cache, revision: 5 })
    const fwdTip = fwd.evaluateAtFrame!(24).buffers!.sourcePositions.get('v-tip')!
    const revTip = rev.evaluateAtFrame!(24).buffers!.sourcePositions.get('v-tip')!
    expect(rev.evaluateAtFrame!(24).buffers).not.toBe(fwd.evaluateAtFrame!(24).buffers)
    expect(Math.hypot(revTip.x - fwdTip.x, revTip.y - fwdTip.y)).toBeGreaterThan(0.5)
    // Same clip + frame + revision still hits the shared cache.
    const hitsBefore = cache.stats.hits
    expect(fwd.evaluateAtFrame!(24).buffers).toBe(fwd.evaluateAtFrame!(24).buffers)
    expect(cache.stats.hits).toBeGreaterThan(hitsBefore)
    // Key level: clip identity alone (no resolved overrides) separates keys.
    const bind = createSkinBind(doc, 'part-arm', rows)
    if (!bind.ok) throw new Error('bind failed')
    expect(skinFrameCacheKey(bind.bind, doc, 5, 24, { clipId: 'bend' }))
      .not.toBe(skinFrameCacheKey(bind.bind, doc, 5, 24, { clipId: 'bend-reverse' }))
    expect(skinFrameCacheKey(bind.bind, doc, 5, 24, { clipId: 'bend' }))
      .toBe(skinFrameCacheKey(bind.bind, doc, 5, 24, { clipId: 'bend' }))
  })

  it('shared cache: explicit poseOverrides (plan-level and per-call) never reuse stale buffers', () => {
    const doc = armDocument()
    const rows = makeRigidWeightRows(doc.parts[0], 'elbow')
    const cache = new SkinFrameBufferCache()
    const restPlan = createSkinPreviewPlan(doc, 'part-arm', rows, { frames: [], cache, revision: 5, poseOverrides: restOverrides(doc) })
    const bentPlan = createSkinPreviewPlan(doc, 'part-arm', rows, { frames: [], cache, revision: 5, poseOverrides: bentOverrides(doc) })
    const restTip = restPlan.evaluateAtFrame!(12).buffers!.sourcePositions.get('v-tip')!
    const bentTip = bentPlan.evaluateAtFrame!(12).buffers!.sourcePositions.get('v-tip')!
    close(restTip, 0, 2); close(bentTip, 0, 1)
    expect(bentPlan.evaluateAtFrame!(12).buffers).not.toBe(restPlan.evaluateAtFrame!(12).buffers)
    // Identical explicit overrides share safely.
    expect(createSkinPreviewPlan(doc, 'part-arm', rows, { frames: [], cache, revision: 5, poseOverrides: restOverrides(doc) }).evaluateAtFrame!(12).buffers)
      .toBe(restPlan.evaluateAtFrame!(12).buffers)
    // Per-call overrides on one plan key differently from its plan-level pose.
    const perCall = restPlan.evaluateAtFrame!(12, bentOverrides(doc))
    expect(perCall.buffers).not.toBe(restPlan.evaluateAtFrame!(12).buffers)
    close(perCall.buffers!.sourcePositions.get('v-tip')!, 0, 1)
    // Key level: override signature separates keys at same frame+revision.
    const bind = createSkinBind(doc, 'part-arm', rows)
    if (!bind.ok) throw new Error('bind failed')
    expect(skinFrameCacheKey(bind.bind, doc, 5, 12, { poseOverrides: restOverrides(doc) }))
      .not.toBe(skinFrameCacheKey(bind.bind, doc, 5, 12, { poseOverrides: bentOverrides(doc) }))
  })

  it('shared cache: project replacement / generation never reuses stale buffers', () => {
    const doc = armDocument()
    const rows = makeRigidWeightRows(doc.parts[0], 'elbow')
    const cache = new SkinFrameBufferCache()
    const gen1 = createSkinPreviewPlan(doc, 'part-arm', rows, { clipId: 'bend', frames: [], cache, revision: 5, projectGeneration: 1 })
    const first = gen1.evaluateAtFrame!(24).buffers
    // Same doc, next project generation, same frame+revision: miss, distinct buffers.
    const gen2 = createSkinPreviewPlan(doc, 'part-arm', rows, { clipId: 'bend', frames: [], cache, revision: 5, projectGeneration: 2 })
    expect(gen2.evaluateAtFrame!(24).buffers).not.toBe(first)
    expect(gen2.evaluateAtFrame!(24).buffers!.sourcePositions.get('v-tip')).toEqual(first!.sourcePositions.get('v-tip'))
    // Replaced project (new document id), no generation supplied: document id keys it apart.
    const replacement = armDocument()
    replacement.id = 'project-skin-replacement'
    const replPlan = createSkinPreviewPlan(replacement, 'part-arm', makeRigidWeightRows(replacement.parts[0], 'elbow'), { clipId: 'bend', frames: [], cache, revision: 5 })
    const plainPlan = createSkinPreviewPlan(doc, 'part-arm', rows, { clipId: 'bend', frames: [], cache, revision: 5 })
    expect(replPlan.evaluateAtFrame!(24).buffers).not.toBe(plainPlan.evaluateAtFrame!(24).buffers)
    // Key level: documentId / projectGeneration each separate keys.
    const bind = createSkinBind(doc, 'part-arm', rows)
    if (!bind.ok) throw new Error('bind failed')
    const base = skinFrameCacheKey(bind.bind, doc, 5, 24, { clipId: 'bend', projectGeneration: 1 })
    expect(skinFrameCacheKey(bind.bind, doc, 5, 24, { clipId: 'bend', projectGeneration: 2 })).not.toBe(base)
    expect(skinFrameCacheKey(bind.bind, replacement, 5, 24, { clipId: 'bend', projectGeneration: 1 })).not.toBe(base)
    expect(skinFrameCacheKey(bind.bind, doc, 5, 24, { clipId: 'bend', projectGeneration: 1 })).toBe(base)
  })

  it('1.12 reports frame seconds from the clip authored rate (legacy 24 when omitted)', () => {
    const doc = armDocument()
    const rows = makeRigidWeightRows(doc.parts[0], 'elbow')
    const legacy = createSkinPreviewPlan(doc, 'part-arm', rows, { clipId: 'bend', frames: [0, 12, 24] })
    expect(legacy.frames.map((f) => f.seconds)).toEqual([0, 0.5, 1])

    const at60 = armDocument()
    at60.clips[0] = { ...at60.clips[0]!, fps: 60, endFrame: 120 }
    const plan60 = createSkinPreviewPlan(at60, 'part-arm', makeRigidWeightRows(at60.parts[0], 'elbow'), { clipId: 'bend', frames: [0, 12, 24] })
    expect(plan60.frames.map((f) => f.seconds)).toEqual([0, 0.2, 0.4])

    const at30 = armDocument()
    at30.clips[0] = { ...at30.clips[0]!, fps: 30, endFrame: 60 }
    const plan30 = createSkinPreviewPlan(at30, 'part-arm', makeRigidWeightRows(at30.parts[0], 'elbow'), { clipId: 'bend', frames: [0, 12, 24] })
    expect(plan30.frames.map((f) => f.seconds)).toEqual([0, 0.4, 0.8])
  })

  it('cancel after continuous scrub leaves document + archive untouched', () => {
    const doc = armDocument()
    const archiveBefore = encodeProjectArchive(doc)
    const jsonBefore = JSON.stringify(doc)
    const plan = createSkinPreviewPlan(doc, 'part-arm', blendedRows(doc), { clipId: 'bend', revision: 7 })
    plan.evaluateAtFrame!(12.5); plan.evaluateAtFrame!(3)
    expect(cancelSkinPreview(plan).documentChanged).toBe(false)
    expect(JSON.stringify(doc)).toBe(jsonBefore)
    expect(encodeProjectArchive(doc)).toEqual(archiveBefore)
  })
})
