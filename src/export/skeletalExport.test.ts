/**
 * S5: bundled skeletal GLB export — actual bytes validated with Khronos
 * gltf-validator and decoded through Three.js GLTFLoader (skinned
 * deformation at rest/bent/interpolated times compared against the S2
 * analytic expectations), plus refusal semantics for unsupported paths.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'
import validator from 'gltf-validator'
import { encode as encodePng } from 'fast-png'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import {
  createIdentityTransform,
  createPart,
  type ProjectDocument,
} from '../editor/document'
import { armDocument, boundArmDocument } from '../editor/partSkin.fixture'
import { clonePartSkinRecord, skinRecordFor } from '../editor/partSkin'
import {
  exportProjectGlb,
  exportProjectGlbSkeletal,
  exportProjectGlbWithConsolidationReport,
  planSkeletalExport,
  summarizeSkeletalExport,
} from './exportGlb'

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data as ArrayLike<number>)
    this.width = width
    this.height = height
  }
}

class TestCanvasContext {
  private image: TestImageData | null = null
  translate(): void {}
  scale(): void {}
  putImageData(image: TestImageData): void { this.image = image }
  encode(): Uint8Array {
    if (this.image === null) throw new Error('test canvas has no image data')
    return encodePng({ width: this.image.width, height: this.image.height, data: this.image.data, channels: 4, depth: 8 })
  }
}

class TestCanvas {
  width = 1
  height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext { return this.context }
  toBlob(callback: (blob: Blob | null) => void, mimeType = 'image/png'): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    callback(new Blob([copy], { type: mimeType }))
  }
}

class TestFileReader {
  result: ArrayBuffer | null = null
  onloadend: (() => void) | null = null
  readAsArrayBuffer(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => {
      this.result = buffer
      this.onloadend?.()
    })
  }
}
beforeAll(() => {
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected test DOM element "${tag}"`)
      return new TestCanvas()
    },
  })
})

// ── GLB byte helpers (mirrors exportGlb.test.ts) ──────────────────────────

type Json = Record<string, any>

function parseGlb(buffer: ArrayBuffer): { json: Json; bin: Uint8Array } {
  const view = new DataView(buffer)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  expect(view.getUint32(4, true)).toBe(2)
  let offset = 12
  let json: Json | null = null
  let bin: Uint8Array | null = null
  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const start = offset + 8
    if (type === 0x4e4f534a) {
      json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, start, length)).replace(/\0+$/u, ''))
    } else if (type === 0x004e4942) {
      bin = new Uint8Array(buffer, start, length)
    }
    offset = start + length
  }
  if (json === null || bin === null) throw new Error('missing GLB chunk')
  return { json, bin }
}

const TYPE_WIDTH: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }
const CT_SIZE: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }

function readAccessor(json: Json, bin: Uint8Array, index: number): number[] {
  const accessor = json.accessors[index]
  const bufferView = json.bufferViews[accessor.bufferView]
  const size = CT_SIZE[accessor.componentType]
  const width = TYPE_WIDTH[accessor.type]
  const stride = bufferView.byteStride ?? size * width
  const start = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const out: number[] = []
  for (let e = 0; e < accessor.count; e += 1) {
    for (let c = 0; c < width; c += 1) {
      const at = start + e * stride + c * size
      out.push(
        accessor.componentType === 5126 ? view.getFloat32(at, true)
        : accessor.componentType === 5125 ? view.getUint32(at, true)
        : accessor.componentType === 5123 ? view.getUint16(at, true)
        : view.getUint8(at),
      )
    }
  }
  return out
}

function parentMap(json: Json): Map<number, number> {
  const parent = new Map<number, number>()
  ;(json.nodes ?? []).forEach((node: Json, i: number) => {
    for (const child of node.children ?? []) parent.set(child, i)
  })
  return parent
}

function nodeIndexByName(json: Json, name: string): number {
  const i = (json.nodes ?? []).findIndex((n: Json) => n.name === name)
  if (i < 0) throw new Error(`node "${name}" missing; have ${(json.nodes ?? []).map((n: Json) => n.name).join(',')}`)
  return i
}

const vecNear = (a: readonly number[], b: readonly number[], tol = 1e-5): boolean =>
  a.length === b.length && a.every((v, i) => Math.abs(v - b[i]!) <= tol)

// ── Fixture variants ──────────────────────────────────────────────────────

function withCuff(doc: ProjectDocument): ProjectDocument {
  const cuff = createPart({
    id: 'part-cuff',
    name: 'Cuff',
    parentGroupId: 'g-elbow',
    transform: { ...createIdentityTransform(), position: { x: 0, y: 0.25, z: 0 } },
    mesh: {
      vertices: [
        { id: 'c-a', position: { x: 0.1, y: 0, z: 0 } },
        { id: 'c-b', position: { x: -0.1, y: 0, z: 0 } },
        { id: 'c-c', position: { x: 0, y: 0.1, z: 0 } },
      ],
      faces: [
        { id: 'c-front', vertexIds: ['c-a', 'c-b', 'c-c'], baseColor: [40, 40, 200, 255], textureId: null, slot: null, uvs: null },
      ],
    },
  })
  return { ...doc, parts: [...doc.parts, cuff] }
}

function withTexture(doc: ProjectDocument): ProjectDocument {
  const pixels = new Uint8Array(2 * 2 * 4).fill(255)
  const uvs = [
    { u: 0, v: 0 }, { u: 1, v: 0 }, { u: 0.5, v: 1 },
  ]
  const parts = doc.parts.map((part) =>
    part.id !== 'part-arm'
      ? part
      : {
          ...part,
          mesh: {
            ...part.mesh,
            faces: part.mesh.faces.map((face, i) => ({
              ...face,
              textureId: 'tex-arm',
              slot: 0,
              uvs: uvs.map((uv) => (i === 0 ? uv : { u: 1 - uv.u, v: uv.v })),
            })),
          },
        },
  )
  return {
    ...doc,
    parts,
    textures: [{ id: 'tex-arm', ownerPartId: 'part-arm', width: 2, height: 2, pixels }],
  }
}

function withSkinRows(mutate: (record: ReturnType<typeof clonePartSkinRecord>) => void): ProjectDocument {
  const bound = boundArmDocument()
  const record = clonePartSkinRecord(skinRecordFor(bound, 'part-arm')!)
  mutate(record)
  return { ...bound, skins: bound.skins!.map((s) => (s.partId === 'part-arm' ? record : s)) }
}

async function loadGltf(buffer: ArrayBuffer) {
  const gltf = await new GLTFLoader().parseAsync(buffer.slice(0), '')
  gltf.scene.updateMatrixWorld(true)
  return gltf
}

function findSkinnedMesh(scene: THREE.Object3D): THREE.SkinnedMesh {
  let found: THREE.SkinnedMesh | null = null
  scene.traverse((o) => {
    if (o instanceof THREE.SkinnedMesh && found === null) found = o
  })
  if (found === null) throw new Error('no SkinnedMesh in decoded scene')
  return found
}

/** Deformed position of the corner whose rest local position matches, via skeleton palette. */
function deformedAt(mesh: THREE.SkinnedMesh, rest: readonly [number, number, number]): THREE.Vector3 {
  const position = mesh.geometry.getAttribute('position') as THREE.BufferAttribute
  const skinIndex = mesh.geometry.getAttribute('skinIndex') as THREE.BufferAttribute
  const skinWeight = mesh.geometry.getAttribute('skinWeight') as THREE.BufferAttribute
  mesh.skeleton!.update()
  const bones = mesh.skeleton!.boneMatrices
  let corner = -1
  for (let i = 0; i < position.count; i += 1) {
    if (
      Math.abs(position.getX(i) - rest[0]) < 1e-6 &&
      Math.abs(position.getY(i) - rest[1]) < 1e-6 &&
      Math.abs(position.getZ(i) - rest[2]) < 1e-6
    ) { corner = i; break }
  }
  if (corner < 0) throw new Error(`no corner at rest ${rest.join(',')}`)
  const v = new THREE.Vector3(rest[0], rest[1], rest[2])
  const out = new THREE.Vector3()
  const tmp = new THREE.Vector3()
  for (let slot = 0; slot < 4; slot += 1) {
    const w = skinWeight.getComponent(corner, slot)
    if (w === 0) continue
    const j = skinIndex.getComponent(corner, slot)
    const m = new THREE.Matrix4().fromArray(Array.from(bones.subarray(j * 16, j * 16 + 16)))
    tmp.copy(v).applyMatrix4(m)
    out.addScaledVector(tmp, w)
  }
  return out
}

describe('S5 skeletal GLB export', () => {
  it('plans canonical parent-first joints and family-rest inverse binds', () => {
    const plan = planSkeletalExport(boundArmDocument())
    expect(plan.joints.map((j) => j.bindingName)).toEqual(['shoulder', 'elbow'])
    expect(plan.joints[1]!.parentBinding).toBe('shoulder')
    // elbow joint-local translation = rest position (0,1,0) - shoulder pivot (0,0,0)
    expect(plan.joints[1]!.localPosition).toEqual({ x: 0, y: 1, z: 0 })
    const ib = plan.parts[0]!.inverseBindMatrices
    // M0 = identity here: IB_shoulder = I, IB_elbow = T(0,-1,0)
    expect([...ib[0]!]).toEqual(expect.arrayContaining([1]))
    expect(ib[1]![13]).toBeCloseTo(-1, 6)
    const counts = summarizeSkeletalExport(withCuff(boundArmDocument()))
    expect(counts).toMatchObject({ joints: 2, skins: 1, skinnedParts: 1, skinnedRows: 4, skinnedTriangles: 2, skinnedCorners: 6 })
  })

  it('emits skinned bytes passing Khronos with joint attributes, binds and textured seams', async () => {
    const buffer = await exportProjectGlb(withTexture(withCuff(boundArmDocument())), { profile: 'skeletal' })
    const report = await validator.validateBytes(new Uint8Array(buffer), { maxIssues: 1000 })
    expect(report.issues.numErrors).toBe(0)
    expect(report.issues.numWarnings).toBe(0)

    const { json, bin } = parseGlb(buffer)
    expect(json.skins).toHaveLength(1)
    const skin = json.skins[0]
    const jointNames = skin.joints.map((i: number) => json.nodes[i].name)
    expect(jointNames).toEqual(['shoulder', 'elbow'])
    expect(json.nodes[skin.skeleton].name).toBe('shoulder')
    const ibAccessor = json.accessors[skin.inverseBindMatrices]
    expect(ibAccessor).toMatchObject({ componentType: 5126, type: 'MAT4', count: 2 })
    const ib = readAccessor(json, bin, skin.inverseBindMatrices)
    expect(ib[13]).toBeCloseTo(0, 6) // shoulder IB translation y
    expect(ib[16 + 13]).toBeCloseTo(-1, 6) // elbow IB translation y

    const skinnedNode = json.nodes.find((n: Json) => n.skin !== undefined)
    expect(skinnedNode).toBeDefined()
    const mesh = json.meshes[skinnedNode.mesh]
    const prim = mesh.primitives[0]
    const jointsAccessor = json.accessors[prim.attributes.JOINTS_0]
    const weightsAccessor = json.accessors[prim.attributes.WEIGHTS_0]
    expect(jointsAccessor.componentType).toBe(5123) // unsigned short
    expect(jointsAccessor.type).toBe('VEC4')
    expect(weightsAccessor.componentType).toBe(5126) // float
    const positions = readAccessor(json, bin, prim.attributes.POSITION)
    const joints = readAccessor(json, bin, prim.attributes.JOINTS_0)
    const weights = readAccessor(json, bin, prim.attributes.WEIGHTS_0)
    const uvs = readAccessor(json, bin, prim.attributes.TEXCOORD_0)
    // Geometry is part-local (no double transform): rest tip present verbatim.
    let tipCorners = 0
    const tipUvs: number[] = []
    for (let c = 0; c < positions.length / 3; c += 1) {
      const p = positions.slice(c * 3, c * 3 + 3)
      let sum = 0
      for (let s = 0; s < 4; s += 1) sum += weights[c * 4 + s]!
      expect(sum).toBeCloseTo(1, 5)
      if (vecNear(p, [0, 2, 0])) {
        tipCorners += 1
        tipUvs.push(uvs[c * 2]!)
        // 50/50 shoulder/elbow blend, zero padded with valid joint 0.
        expect(weights.slice(c * 4, c * 4 + 4)).toEqual([0.5, 0.5, 0, 0])
        expect(joints.slice(c * 4, c * 4 + 4).sort()).toEqual([0, 0, 0, 1])
      }
    }
    expect(tipCorners).toBe(2) // one per face: seam twins kept distinct
    expect(new Set(tipUvs).size).toBe(2) // …with their own UVs

    // Winding preserved: index triples reproduce face vertex order positions.
    const indices = readAccessor(json, bin, prim.indices)
    const expectedFaces = [
      [[1, 0, 0], [0, 1, 0], [0, 2, 0]],
      [[0, 1, 0], [0, 2, 0], [1, 1, 0]],
    ]
    const triples: number[][][] = []
    for (let t = 0; t < indices.length; t += 3) {
      triples.push(indices.slice(t, t + 3).map((vi) => positions.slice(vi * 3, vi * 3 + 3)))
    }
    expect(triples).toHaveLength(2)
    for (const face of expectedFaces) {
      expect(triples.some((tri) => tri.every((p, i) => vecNear(p, face[i]!)))).toBe(true)
    }

    // Skinned mesh node: identity/absent TRS and NOT under any joint.
    expect(skinnedNode.translation ?? [0, 0, 0]).toEqual([0, 0, 0])
    expect(skinnedNode.rotation ?? [0, 0, 0, 1]).toEqual([0, 0, 0, 1])
    const parents = parentMap(json)
    let cursor: number | undefined = json.nodes.indexOf(skinnedNode)
    const chain: string[] = []
    while (cursor !== undefined) {
      chain.push(json.nodes[cursor].name ?? '')
      cursor = parents.get(cursor)
    }
    expect(chain).not.toContain('elbow')
    expect(chain).not.toContain('shoulder')

    // Rigid cuff hangs under the elbow joint contents node.
    const cuffBody = nodeIndexByName(json, 'Cuff body')
    const cuffCarrier = parents.get(cuffBody)!
    expect(json.nodes[cuffCarrier].name).toBe('Cuff')
    expect(json.nodes[parents.get(cuffCarrier)!].name).toBe('elbow_Contents')
    expect(json.nodes[parents.get(parents.get(cuffCarrier)!)!].name).toBe('elbow')

    // Animation channels target joint nodes only for control tracks.
    const bend = json.animations.find((a: Json) => a.name === 'Bend')
    expect(bend).toBeDefined()
    const targets = bend.channels.map((c: Json) => json.nodes[c.target.node].name)
    expect(new Set(targets)).toEqual(new Set(['shoulder', 'elbow']))
  })

  it('deforms identically to S2 analytic expectations through GLTFLoader (rest, bent, interpolated)', async () => {
    const buffer = await exportProjectGlb(withCuff(boundArmDocument()), { profile: 'skeletal' })
    const gltf = await loadGltf(buffer)
    const mesh = findSkinnedMesh(gltf.scene)
    expect(mesh.skeleton!.bones.map((b) => b.name)).toEqual(['shoulder', 'elbow'])

    const mixer = new THREE.AnimationMixer(gltf.scene)
    const action = mixer.clipAction(gltf.animations.find((a) => a.name === 'Bend')!)
    action.setLoop(THREE.LoopOnce, 1)
    action.clampWhenFinished = true
    action.play()

    mixer.setTime(0)
    gltf.scene.updateMatrixWorld(true)
    expect(deformedAt(mesh, [0, 2, 0]).toArray()).toEqual(expect.arrayContaining([expect.closeTo(0, 4), expect.closeTo(2, 4), expect.closeTo(0, 4)]))
    expect(deformedAt(mesh, [1, 0, 0]).toArray()).toEqual(expect.arrayContaining([expect.closeTo(1, 4), expect.closeTo(0, 4)]))

    // Interpolated 45° at t=0.5s: elbow-only vertex (1,1,0) -> (√½, 1+√½, 0)
    mixer.setTime(0.5)
    gltf.scene.updateMatrixWorld(true)
    const mid = deformedAt(mesh, [1, 1, 0])
    expect(mid.x).toBeCloseTo(Math.SQRT1_2, 4)
    expect(mid.y).toBeCloseTo(1 + Math.SQRT1_2, 4)

    // Bent 90° at t=1s: 50/50 tip -> (-0.5, 1.5, 0); elbow-only (1,1,0) -> (0,2,0)
    mixer.setTime(1)
    gltf.scene.updateMatrixWorld(true)
    const tip = deformedAt(mesh, [0, 2, 0])
    expect(tip.x).toBeCloseTo(-0.5, 4)
    expect(tip.y).toBeCloseTo(1.5, 4)
    const side = deformedAt(mesh, [1, 1, 0])
    expect(side.x).toBeCloseTo(0, 4)
    expect(side.y).toBeCloseTo(2, 4)

    // Rigid cuff follows the elbow joint: rest world y 0.75 -> bent (0.25, 1, 0).
    let cuffBody: THREE.Object3D | undefined
    gltf.scene.traverse((o) => {
      if (o.name.startsWith('Cuff') && o.name !== 'Cuff') cuffBody = o
    })
    expect(cuffBody).toBeDefined()
    const wp = new THREE.Vector3()
    cuffBody!.getWorldPosition(wp)
    expect(wp.x).toBeCloseTo(0.25, 4)
    expect(wp.y).toBeCloseTo(1, 4)
  })

  it('animated root translation moves the deformed tip rigidly', async () => {
    const doc = boundArmDocument()
    const moved = {
      ...doc,
      clips: doc.clips.map((clip) => ({
        ...clip,
        tracks: clip.tracks.map((track) =>
          track.nodeId === 'g-shoulder'
            ? {
                ...track,
                keys: track.keys.map((key, i) =>
                  i === track.keys.length - 1
                    ? { ...key, position: { x: 2, y: 0, z: 0 } }
                    : key,
                ),
              }
            : track,
        ),
      })),
    } as ProjectDocument
    const buffer = await exportProjectGlb(moved, { profile: 'skeletal' })
    const gltf = await loadGltf(buffer)
    const mesh = findSkinnedMesh(gltf.scene)
    const mixer = new THREE.AnimationMixer(gltf.scene)
    const act = mixer.clipAction(gltf.animations.find((a) => a.name === 'Bend')!)
    act.setLoop(THREE.LoopOnce, 1)
    act.clampWhenFinished = true
    act.play()
    mixer.setTime(1)
    gltf.scene.updateMatrixWorld(true)
    const tip = deformedAt(mesh, [0, 2, 0])
    expect(tip.x).toBeCloseTo(1.5, 4) // -0.5 bend + 2 root
    expect(tip.y).toBeCloseTo(1.5, 4)
  })

  it('model-only skeletal export keeps skin and binds with no animation channels', async () => {
    const buffer = await exportProjectGlb(withCuff(boundArmDocument()), {
      profile: 'skeletal',
      mode: 'model-only',
    })
    const { json } = parseGlb(buffer)
    expect(json.animations ?? []).toEqual([])
    expect(json.skins).toHaveLength(1)
    const report = await validator.validateBytes(new Uint8Array(buffer), { maxIssues: 1000 })
    expect(report.issues.numErrors).toBe(0)
  })

  it('refuses unsupported skeletal modes and invalid weights naming part/vertex/joint', async () => {
    // S6: the skeletal animation library is now available (mesh-free
    // skin-declared); covered in skeletalLibraryExport.test.ts. A library
    // selection naming an unknown clip still refuses.
    await expect(
      exportProjectGlb(boundArmDocument(), { profile: 'skeletal', mode: 'animation-library', clipIds: ['nope'] }),
    ).rejects.toThrow(/nope/)
    await expect(exportProjectGlb(armDocument(), { profile: 'skeletal' })).rejects.toThrow(/skin/)
    await expect(
      exportProjectGlb(boundArmDocument(), { profile: 'skeletal', consolidateRigidGeometry: true }),
    ).rejects.toThrow(/consolidation/)
    await expect(
      exportProjectGlb(boundArmDocument(), {
        profile: 'skeletal',
        consolidateRigidGeometry: { protectedPartIds: ['part-arm'] },
      }),
    ).rejects.toThrow(/Rigid geometry consolidation cannot be combined with the skeletal export/)

    const badSum = withSkinRows((r) => {
      r.rows.find((row) => row.vertexId === 'v-tip')!.influences[0]!.weight = 0.25
    })
    await expect(exportProjectGlb(badSum, { profile: 'skeletal' })).rejects.toThrow(/part-arm.*v-tip|v-tip/)

    const badJoint = withSkinRows((r) => {
      r.rows.find((row) => row.vertexId === 'v-side')!.influences[0]!.joint = 'nope'
    })
    await expect(exportProjectGlb(badJoint, { profile: 'skeletal' })).rejects.toThrow(/part-arm.*v-side.*nope|nope/)
  })

  it('consolidation-report and skeletal wrappers refuse consolidation before projecting', async () => {
    const message =
      /Rigid geometry consolidation cannot be combined with the skeletal export; export without consolidation or use the rigid profile/
    // Boolean form.
    await expect(
      exportProjectGlbWithConsolidationReport(boundArmDocument(), {
        profile: 'skeletal',
        consolidateRigidGeometry: true,
      }),
    ).rejects.toThrow(message)
    // Structured options form (must not be projected then cleared for the
    // inner export, unlike the rigid report path).
    await expect(
      exportProjectGlbWithConsolidationReport(boundArmDocument(), {
        profile: 'skeletal',
        consolidateRigidGeometry: { protectedPartIds: ['part-arm'] },
      }),
    ).rejects.toThrow(message)
    await expect(
      exportProjectGlbWithConsolidationReport(boundArmDocument(), {
        profile: 'skeletal',
        mode: 'model-only',
        consolidateRigidGeometry: {},
      }),
    ).rejects.toThrow(message)
    await expect(
      exportProjectGlbWithConsolidationReport(boundArmDocument(), {
        profile: 'skeletal',
        mode: 'animation-library',
        clipIds: [],
        consolidateRigidGeometry: true,
      }),
    ).rejects.toThrow(message)
    // The skeletal convenience wrapper delegates the same gate.
    await expect(
      exportProjectGlbSkeletal(boundArmDocument(), { consolidateRigidGeometry: true }),
    ).rejects.toThrow(message)
    // Explicitly off stays allowed through the report wrapper.
    const off = await exportProjectGlbWithConsolidationReport(boundArmDocument(), {
      profile: 'skeletal',
      mode: 'model-only',
      consolidateRigidGeometry: false,
    })
    expect(off.consolidation).toBeNull()
    expect(off.comparison).toBeNull()
    expect(parseGlb(off.buffer).json.skins).toHaveLength(1)
  })

  it('keeps the rigid default path unchanged: static export still refuses skinned documents', async () => {
    await expect(exportProjectGlb(boundArmDocument())).rejects.toThrow(/silently drop/)
    await expect(exportProjectGlb(boundArmDocument(), { mode: 'model-only' })).rejects.toThrow(/silently drop/)
    const rigid = await exportProjectGlb(armDocument(), { profile: 'skeletal', mode: 'model-only' }).catch((e) => e)
    expect(rigid).toBeInstanceOf(Error)
    const plain = parseGlb(await exportProjectGlb(armDocument()))
    expect(plain.json.skins ?? []).toEqual([])
  })
})
