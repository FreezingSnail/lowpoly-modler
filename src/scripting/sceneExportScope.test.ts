/**
 * Scoped static-group export (lowpoly-modler-aa8.7): `export_scene` with
 * `rootGroupId` in model-only mode exports exactly one subtree plus its
 * transform-only ancestor chain, with used materials/textures only.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type MappedFace,
  type Mesh,
  type ProjectDocument,
  type Rgba,
  type Transform,
} from '../editor/document'
import { createBoxMesh, createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { captureSharedRig } from '../editor/sharedRig'
import { visiblePosedBounds } from '../export/turntableFraming'
import { exportProjectGlb } from '../export/exportGlb'
import {
  SceneExportError,
  exportSceneGlb,
  parseSceneExportRequest,
  scopeDocumentToGroup,
} from './sceneExport'
import { createLiveEditorApi } from './liveEditorApi'

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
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
    callback(new Blob([new Uint8Array(bytes)], { type: mimeType }))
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
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element "${tag}"`)
      return new TestCanvas()
    },
  })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('self', globalThis)
})

afterAll(() => {
  vi.unstubAllGlobals()
})

function xform(overrides: Partial<Transform>): Transform {
  return { ...createIdentityTransform(), ...overrides }
}

function quat(axis: 'x' | 'y' | 'z', degrees: number): Transform['rotation'] {
  const half = THREE.MathUtils.degToRad(degrees / 2)
  const q = new THREE.Quaternion().setFromAxisAngle(
    axis === 'x' ? new THREE.Vector3(1, 0, 0) : axis === 'y' ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(0, 0, 1),
    THREE.MathUtils.degToRad(degrees),
  )
  void half
  return { x: q.x, y: q.y, z: q.z, w: q.w }
}

/** Vehicle: rotated+scaled root, body group, nested splitter subtree. */
function vehicleDocument(): ProjectDocument {
  const bladeMaterial: Rgba = [180, 60, 60, 255]
  const body = createPrimitivePart({
    id: 'part-body', name: 'Body', kind: 'box', baseColor: [90, 90, 200, 255],
    parentGroupId: 'g-body',
    transform: xform({ position: { x: 0, y: 0.8, z: 0 }, scale: { x: 4, y: 1, z: 2 } }),
  })
  const blade = createPrimitivePart({
    id: 'part-splitter-blade', name: 'SplitterBlade', kind: 'box', baseColor: bladeMaterial,
    parentGroupId: 'g-splitter',
    transform: xform({ position: { x: 0, y: 0.2, z: 1.8 }, scale: { x: 3.4, y: 0.15, z: 0.9 } }),
  })
  const tip = createPrimitivePart({
    id: 'part-splitter-tip', name: 'SplitterTip', kind: 'box', baseColor: bladeMaterial,
    parentGroupId: 'g-splitter-tip',
    transform: xform({ position: { x: 1.4, y: 0.1, z: 0.4 }, scale: { x: 0.8, y: 0.3, z: 0.5 } }),
  })
  const bladeBound = {
    ...blade,
    mesh: {
      ...blade.mesh,
      faces: blade.mesh.faces.map((face) => ({ ...face, materialId: 'mat-blade' })),
    },
  }
  return createProject({
    id: 'project-vehicle',
    name: 'Vehicle',
    assetExtras: { sourceContract: 'aa8.7-test' },
    groups: [
      createGroup({
        id: 'g-vehicle', name: 'Vehicle', parentGroupId: null,
        transform: xform({
          position: { x: 1, y: 0, z: -2 },
          rotation: quat('y', 30),
          scale: { x: 2, y: 1.5, z: 1 },
        }),
      }),
      createGroup({
        id: 'g-body', name: 'BodyGroup', parentGroupId: 'g-vehicle',
        transform: xform({ position: { x: 0, y: 0.4, z: 0 } }),
      }),
      createGroup({
        id: 'g-splitter', name: 'Splitter', parentGroupId: 'g-vehicle',
        transform: xform({
          position: { x: 0, y: 0.25, z: 1.4 },
          rotation: quat('x', 15),
        }),
      }),
      createGroup({
        id: 'g-splitter-tip', name: 'SplitterTipGroup', parentGroupId: 'g-splitter',
        transform: xform({ position: { x: 0.8, y: 0.05, z: 0.2 }, scale: { x: 1, y: 2, z: 1 } }),
      }),
    ],
    parts: [body, bladeBound, tip],
    materials: [
      { id: 'mat-blade', name: 'BladePaint', color: bladeMaterial },
      { id: 'mat-unused', name: 'UnusedPaint', color: [1, 2, 3, 255] },
    ],
  })
}

interface GlbChunks { json: Record<string, any>; bin: Uint8Array }

function parseGlb(bytes: Uint8Array): GlbChunks {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  let offset = 12
  let json: Record<string, any> | null = null
  let bin: Uint8Array | null = null
  while (offset < bytes.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const chunk = bytes.subarray(offset + 8, offset + 8 + length)
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(chunk).replace(/\0+$/u, ''))
    if (type === 0x004e4942) bin = chunk
    offset += 8 + length
  }
  if (json === null || bin === null) throw new Error('GLB missing chunks')
  return { json, bin }
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function nodeWorldMatrices(json: Record<string, any>): Map<number, THREE.Matrix4> {
  const nodes: any[] = json.nodes ?? []
  const worlds = new Map<number, THREE.Matrix4>()
  const visit = (index: number, parent: THREE.Matrix4) => {
    const node = nodes[index]
    const local = new THREE.Matrix4()
    if (node.matrix) {
      local.fromArray(node.matrix)
    } else {
      const p = node.translation ?? [0, 0, 0]
      const q = node.rotation ?? [0, 0, 0, 1]
      const s = node.scale ?? [1, 1, 1]
      local.compose(
        new THREE.Vector3(p[0], p[1], p[2]),
        new THREE.Quaternion(q[0], q[1], q[2], q[3]),
        new THREE.Vector3(s[0], s[1], s[2]),
      )
    }
    const world = parent.clone().multiply(local)
    worlds.set(index, world)
    for (const child of node.children ?? []) visit(child, world)
  }
  for (const root of json.scenes?.[json.scene ?? 0]?.nodes ?? []) visit(root, new THREE.Matrix4())
  return worlds
}

function glbWorldBounds(json: Record<string, any>): THREE.Box3 {
  const worlds = nodeWorldMatrices(json)
  const box = new THREE.Box3()
  const corner = new THREE.Vector3()
  for (const [index, world] of worlds) {
    const node = json.nodes[index]
    if (node.mesh === undefined) continue
    const mesh = json.meshes[node.mesh]
    for (const primitive of mesh.primitives) {
      const accessor = json.accessors[primitive.attributes.POSITION]
      for (const x of [accessor.min[0], accessor.max[0]])
        for (const y of [accessor.min[1], accessor.max[1]])
          for (const z of [accessor.min[2], accessor.max[2]]) {
            corner.set(x, y, z).applyMatrix4(world)
            box.expandByPoint(corner)
          }
    }
  }
  return box
}

function meshNodeNames(json: Record<string, any>): string[] {
  return (json.nodes ?? [])
    .filter((n: any) => n.mesh !== undefined)
    .map((n: any) => n.name)
}

describe('scopeDocumentToGroup builder', () => {
  it('includes subtree + ancestor chain, subsets materials, drops clips/rig', () => {
    const doc = vehicleDocument()
    const scoped = scopeDocumentToGroup(doc, 'g-splitter')
    expect(scoped.groups.map((g) => g.id)).toEqual(['g-vehicle', 'g-splitter', 'g-splitter-tip'])
    expect(scoped.parts.map((p) => p.id)).toEqual(['part-splitter-blade', 'part-splitter-tip'])
    expect(scoped.materials?.map((m) => m.id)).toEqual(['mat-blade'])
    expect(scoped.clips).toEqual([])
    expect(scoped.sharedRig).toBeUndefined()
    expect(scoped.assetExtras).toEqual({ sourceContract: 'aa8.7-test' })
    // Ancestor transforms preserved verbatim (transform-only chain).
    const vehicle = scoped.groups.find((g) => g.id === 'g-vehicle')!
    const original = doc.groups.find((g) => g.id === 'g-vehicle')!
    expect(vehicle.position).toEqual(original.position)
    expect(vehicle.rotation).toEqual(original.rotation)
    expect(vehicle.scale).toEqual(original.scale)
    // Original untouched.
    expect(doc.parts).toHaveLength(3)
    expect(doc.groups).toHaveLength(4)
  })

  it('rejects unknown group, part-shaped id, and empty scope distinctly', () => {
    const doc = vehicleDocument()
    expect(() => scopeDocumentToGroup(doc, 'g-nope')).toThrow(
      expect.objectContaining({ code: 'unknown-group' }),
    )
    expect(() => scopeDocumentToGroup(doc, 'part-body')).toThrow(
      expect.objectContaining({ code: 'invalid-root-group' }),
    )
    const emptyDoc = {
      ...doc,
      parts: doc.parts.filter((p) => p.id === 'part-body'),
    }
    expect(() => scopeDocumentToGroup(emptyDoc, 'g-splitter')).toThrow(
      expect.objectContaining({ code: 'empty-scene' }),
    )
  })
})

describe('exportSceneGlb scoped export', () => {
  it('mode rule: rootGroupId requires explicit model-only', async () => {
    const doc = vehicleDocument()
    for (const request of [
      { baseRevision: 0, rootGroupId: 'g-splitter' },
      { baseRevision: 0, rootGroupId: 'g-splitter', mode: 'model-with-animations' as const },
      { baseRevision: 0, rootGroupId: 'g-splitter', mode: 'animation-library' as const, clipIds: ['c'] },
    ]) {
      expect(() => parseSceneExportRequest(request)).toThrow(
        expect.objectContaining({ code: 'invalid-arguments' }),
      )
    }
    expect(parseSceneExportRequest({
      baseRevision: 0, rootGroupId: 'g-splitter', mode: 'model-only',
    })).toMatchObject({ rootGroupId: 'g-splitter', mode: 'model-only' })
    void doc
  })

  it('demo: splitter-only GLB matches original splitter world bounds', async () => {
    const doc = vehicleDocument()
    const before = JSON.stringify(doc)
    const result = await exportSceneGlb(doc, 7, {
      baseRevision: 7, mode: 'model-only', rootGroupId: 'g-splitter',
    })
    expect(JSON.stringify(doc)).toBe(before)

    const { json } = parseGlb(decodeBase64(result.glb))
    const names = meshNodeNames(json)
    expect(names).toEqual(expect.arrayContaining(['SplitterBlade', 'SplitterTip']))
    expect(names).not.toContain('Body')
    expect(json.meshes).toHaveLength(2)
    // Asset extras published at GLB root.
    expect(json.asset?.extras).toEqual({ sourceContract: 'aa8.7-test' })
    // Ancestor chain present as transform-only nodes.
    const byName = new Map<string, any>((json.nodes ?? []).map((n: any) => [n.name, n]))
    expect(byName.get('Vehicle')?.mesh).toBeUndefined()
    expect(byName.get('Splitter')?.mesh).toBeUndefined()
    expect(byName.get('BodyGroup')).toBeUndefined()

    // World AABB of scoped GLB == original splitter subtree world bounds.
    const hidden = new Set(doc.parts.filter((p) => !p.id.includes('splitter')).map((p) => p.id))
    const original = visiblePosedBounds(doc, hidden)!
    const scoped = glbWorldBounds(json)
    expect(scoped.min.x).toBeCloseTo(original.min.x, 4)
    expect(scoped.min.y).toBeCloseTo(original.min.y, 4)
    expect(scoped.min.z).toBeCloseTo(original.min.z, 4)
    expect(scoped.max.x).toBeCloseTo(original.max.x, 4)
    expect(scoped.max.y).toBeCloseTo(original.max.y, 4)
    expect(scoped.max.z).toBeCloseTo(original.max.z, 4)
  })

  it('stale revision is enforced by the live api before scoping', async () => {
    const session = new EditorSession(vehicleDocument())
    const api = createLiveEditorApi({ session })
    const result = await api.exportScene({
      baseRevision: 99, mode: 'model-only', rootGroupId: 'g-splitter',
    })
    expect(result).toMatchObject({ ok: false, code: 'stale-revision' })
  })

  it('legacy export is byte-stable and unchanged without rootGroupId', async () => {
    const doc = vehicleDocument()
    const a = await exportSceneGlb(doc, 0, { baseRevision: 0 })
    const b = await exportSceneGlb(doc, 0, { baseRevision: 0 })
    expect(a.glb).toBe(b.glb)
    const direct = new Uint8Array(await exportProjectGlb(doc, {}))
    expect(decodeBase64(a.glb)).toEqual(direct)
    const { json } = parseGlb(direct)
    expect(meshNodeNames(json)).toContain('Body')
  })

  it('scoped size bound still applies (scene-too-large)', async () => {
    const doc = vehicleDocument()
    await expect(exportSceneGlb(
      doc, 0,
      { baseRevision: 0, mode: 'model-only', rootGroupId: 'g-splitter' },
      { maxBytes: 64 },
    )).rejects.toMatchObject({ code: 'scene-too-large' })
  })
})

describe('textured siblings + outside-owner texture', () => {
  function texturedVehicle(): ProjectDocument {
    const pixels = new Uint8Array(4 * 4 * 4).fill(128)
    const meshWithTextureFace = (id: string): Mesh => {
      const base = createBoxMesh({ idPrefix: id, baseColor: [255, 255, 255, 255] })
      const face: MappedFace = {
        ...base.faces[2],
        textureId: 'tex-shared',
        slot: 0,
        uvs: [
          { u: 0, v: 0 }, { u: 1, v: 0 }, { u: 1, v: 1 }, { u: 0, v: 1 },
        ],
      }
      base.faces[2] = face
      return base
    }
    const inside = createPart({
      id: 'part-inside', name: 'Inside', parentGroupId: 'g-scope',
      mesh: meshWithTextureFace('part-inside'),
    })
    const outside = createPart({
      id: 'part-outside', name: 'Outside', parentGroupId: 'g-outside',
      mesh: meshWithTextureFace('part-outside'),
    })
    return createProject({
      id: 'project-textured', name: 'Textured',
      groups: [
        createGroup({ id: 'g-root', name: 'Root', parentGroupId: null }),
        createGroup({ id: 'g-scope', name: 'Scope', parentGroupId: 'g-root' }),
        createGroup({ id: 'g-outside', name: 'Outside', parentGroupId: 'g-root' }),
      ],
      parts: [inside, outside],
      textures: [{
        id: 'tex-shared',
        // Owner is the EXCLUDED part; the included face references it.
        ownerPartId: 'part-outside',
        width: 4, height: 4, pixels,
      }],
    })
  }

  it('exports the shared page once for the included textured part only', async () => {
    const doc = texturedVehicle()
    const scoped = scopeDocumentToGroup(doc, 'g-scope')
    expect(scoped.textures?.map((t) => t.id)).toEqual(['tex-shared'])
    expect(scoped.parts.map((p) => p.id)).toEqual(['part-inside'])

    const result = await exportSceneGlb(doc, 0, {
      baseRevision: 0, mode: 'model-only', rootGroupId: 'g-scope',
    })
    const { json } = parseGlb(decodeBase64(result.glb))
    expect(json.textures).toHaveLength(1)
    expect(json.images).toHaveLength(1)
    expect(meshNodeNames(json)).toEqual(['Inside'])
  })
})

describe('shared rig intersection', () => {
  function riggedVehicle(): ProjectDocument {
    const inner = vehicleDocument()
    return captureSharedRig(inner, 'g-vehicle', 'car')
  }

  it('rejects when a rig control is inside the scope', async () => {
    const doc = riggedVehicle()
    await expect(exportSceneGlb(doc, 0, {
      baseRevision: 0, mode: 'model-only', rootGroupId: 'g-splitter',
    })).rejects.toMatchObject({ code: 'incompatible-shared-rig' })
  })

  it('rejects when scope is inside the rig (control in ancestor chain)', async () => {
    const doc = riggedVehicle()
    expect(() => scopeDocumentToGroup(doc, 'g-vehicle')).toThrow(
      expect.objectContaining({ code: 'incompatible-shared-rig' }),
    )
  })

  it('proceeds when the rig is entirely disjoint from scope+ancestors', async () => {
    const base = riggedVehicle()
    const extra = createPrimitivePart({
      id: 'part-lone', name: 'Lone', kind: 'box', baseColor: [10, 200, 10, 255],
      parentGroupId: 'g-lone',
      transform: xform({ position: { x: 9, y: 0, z: 9 } }),
    })
    const doc: ProjectDocument = {
      ...base,
      groups: [
        ...base.groups,
        createGroup({ id: 'g-lone', name: 'LoneGroup', parentGroupId: null }),
      ],
      parts: [...base.parts, extra],
    }
    const result = await exportSceneGlb(doc, 0, {
      baseRevision: 0, mode: 'model-only', rootGroupId: 'g-lone',
    })
    const { json } = parseGlb(decodeBase64(result.glb))
    expect(meshNodeNames(json)).toEqual(['Lone'])
  })
})

describe('parse validation', () => {
  it('rejects non-string/blank rootGroupId and unknown fields', () => {
    for (const value of [
      { baseRevision: 0, mode: 'model-only', rootGroupId: 42 },
      { baseRevision: 0, mode: 'model-only', rootGroupId: '  ' },
      { baseRevision: 0, mode: 'model-only', rootGroupId: 'g-x', bogus: 1 },
    ]) {
      try {
        parseSceneExportRequest(value)
        expect.unreachable('expected rejection')
      } catch (error) {
        expect(error).toBeInstanceOf(SceneExportError)
        expect((error as SceneExportError).code).toBe('invalid-arguments')
      }
    }
  })
})
