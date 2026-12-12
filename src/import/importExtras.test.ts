import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createProject,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb, exportProjectGlbAnimated, createAnimatedExportScene } from '../export/exportGlb'
import { appendImportedModel, importModelFiles, type ImportModelResult } from './modelImport'

/**
 * B3 (lowpoly-modler-opi.3): glTF asset.extras -> document asset contract;
 * nodes[].extras -> semantic part/group records (generated children
 * carry none); export emits node extras exactly once on semantic nodes
 * and asset extras at GLB root. Demo scene: steeringWheel, trailerPivot,
 * groundContacts, placement grid.
 */

beforeAll(() => {
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('createImageBitmap', async () => ({ width: 2, height: 2, close: () => {} }))
  vi.stubGlobal('document', { createElement: () => new TestCanvas() })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
})
afterAll(() => {
  vi.unstubAllGlobals()
})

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
  putImageData(image: TestImageData): void {
    this.image = image
  }
  encode(): Uint8Array {
    if (!this.image) throw new Error('no image')
    return encodePng({ width: this.image.width, height: this.image.height, data: this.image.data, channels: 4, depth: 8 })
  }
}
class TestCanvas {
  width = 1
  height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext {
    return this.context
  }
  toBlob(cb: (b: Blob | null) => void, _t?: string, _q?: number): void {
    const bytes = this.context.encode()
    const copy = new Uint8Array(bytes.length)
    copy.set(bytes)
    cb(new Blob([copy], { type: 'image/png' }))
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

// --- Synthetic glTF: asset extras + nested node extras ---

const PNG_PIXELS = new Uint8Array([
  255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
])

function gltfFile(json: string) {
  const bytes = new TextEncoder().encode(json)
  return {
    name: 'extras.gltf',
    size: bytes.byteLength,
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  }
}

function demoGltf(): string {
  const positions = new Float32Array([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0])
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1])
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3])
  const bufferBytes = new Uint8Array(
    positions.buffer.byteLength + uvs.buffer.byteLength + indices.buffer.byteLength,
  )
  bufferBytes.set(new Uint8Array(positions.buffer), 0)
  bufferBytes.set(new Uint8Array(uvs.buffer), positions.buffer.byteLength)
  bufferBytes.set(new Uint8Array(indices.buffer), positions.buffer.byteLength + uvs.buffer.byteLength)
  const png = encodePng({ width: 2, height: 2, data: PNG_PIXELS, channels: 4, depth: 8 })
  return JSON.stringify({
    asset: {
      version: '2.0',
      generator: 'b3-test',
      extras: {
        placementGrid: { cell: 0.5, axes: ['x', 'z'] },
        groundContacts: [[0, 0, 0], [2, 0, 0]],
        contractVersion: 3,
      },
    },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [
      {
        name: 'Vehicle',
        translation: [1, 2, 3],
        extras: { trailerPivot: { x: 1, y: 0, z: 0 }, enabled: false, count: 0 },
        children: [1, 2],
      },
      {
        name: 'WheelMesh',
        mesh: 0,
        translation: [0.5, 0, 0],
        extras: { steeringWheel: true, groundContacts: [[0, 0, 0]] },
      },
      {
        name: 'PlainMesh',
        mesh: 0,
      },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: 'VEC3', min: [-0.5, -0.5, 0], max: [0.5, 0.5, 0] },
      { bufferView: 1, componentType: 5126, count: 4, type: 'VEC2' },
      { bufferView: 2, componentType: 5123, count: 6, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 48 },
      { buffer: 0, byteOffset: 48, byteLength: 32 },
      { buffer: 0, byteOffset: 80, byteLength: 12 },
    ],
    buffers: [{ uri: `data:application/octet-stream;base64,${Buffer.from(bufferBytes).toString('base64')}`, byteLength: bufferBytes.byteLength }],
    images: [{ uri: `data:image/png;base64,${Buffer.from(png).toString('base64')}` }],
    textures: [{ source: 0 }],
    materials: [{ name: 'BodyPaint', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
  })
}

async function importDemo(idPrefix: string): Promise<ImportModelResult> {
  return importModelFiles([gltfFile(demoGltf())], { idPrefix })
}

function appendTo(document: ProjectDocument, result: ImportModelResult): ProjectDocument {
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error('import failed')
  return appendImportedModel(document, result.model)
}

function parseGlb(buffer: ArrayBuffer) {
  const view = new DataView(buffer)
  const jsonLen = view.getUint32(12, true)
  return JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLen)).replace(/\0+$/u, ''))
}

describe('imported extras (B3)', () => {
  it('lands asset + node extras on semantic records only', async () => {
    const result = await importDemo('imp-extras')
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(result.model.assetExtras).toEqual({
      placementGrid: { cell: 0.5, axes: ['x', 'z'] },
      groundContacts: [[0, 0, 0], [2, 0, 0]],
      contractVersion: 3,
    })

    const groups = result.model.groups
    const vehicle = groups.find((g) => g.name === 'Vehicle')!
    expect(vehicle.extras).toEqual({ trailerPivot: { x: 1, y: 0, z: 0 }, enabled: false, count: 0 })
    // Import root generated group carries none.
    const root = groups.find((g) => g.id === result.model.rootGroupId)!
    expect(root.extras).toBeUndefined()

    const parts = result.model.parts
    const wheel = parts.find((p) => p.name === 'WheelMesh')!
    expect(wheel.extras).toEqual({ steeringWheel: true, groundContacts: [[0, 0, 0]] })
    const plain = parts.find((p) => p.name === 'PlainMesh')!
    expect(plain.extras).toBeUndefined()
  })

  it('mesh node with children keeps extras once on the semantic part', async () => {
    const json = JSON.parse(demoGltf()) as Record<string, any>
    // WheelMesh gains a child node -> converter makes group + identity part.
    json.nodes[1].children = [2]
    json.nodes[2].name = 'WheelChild'
    delete json.nodes[2].mesh
    const result = await importModelFiles([gltfFile(JSON.stringify(json))], { idPrefix: 'imp-extras2' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // Loader/converter shape for mesh+children here: the semantic mesh
    // node itself becomes the part (extras land there, exactly once);
    // no generated group/part copy carries them.
    const part = result.model.parts.find((p) => p.name === 'WheelMesh')!
    expect(part.extras).toEqual({ steeringWheel: true, groundContacts: [[0, 0, 0]] })
    const carriers = result.model.groups.filter((g) => g.extras?.steeringWheel === true)
    expect(carriers).toEqual([])
  })

  it('extras-free import produces absent fields (byte-identical shape)', async () => {
    const json = JSON.parse(demoGltf()) as Record<string, any>
    delete json.asset.extras
    for (const node of json.nodes) delete node.extras
    const result = await importModelFiles([gltfFile(JSON.stringify(json))], { idPrefix: 'imp-none' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.model.assetExtras).toBeUndefined()
    expect(result.model.groups.every((g: GroupRecord) => g.extras === undefined)).toBe(true)
    expect(result.model.parts.every((p: PartRecord) => p.extras === undefined)).toBe(true)
  })

  it('two imports merge assetExtras per-top-level-key later-wins', async () => {
    const first = await importDemo('imp-m1')
    const secondJson = JSON.parse(demoGltf()) as Record<string, any>
    secondJson.asset.extras = { groundContacts: [[9, 9, 9]], extraKey: true }
    const second = await importModelFiles([gltfFile(JSON.stringify(secondJson))], { idPrefix: 'imp-m2' })
    let document = createProject({ id: 'p-merge', name: 'Merge' })
    document = appendTo(document, first)
    document = appendTo(document, second)
    expect(document.assetExtras).toEqual({
      placementGrid: { cell: 0.5, axes: ['x', 'z'] },
      groundContacts: [[9, 9, 9]],
      contractVersion: 3,
      extraKey: true,
    })
  })

  it('over-limit/unsafe source extras reject the import atomically', async () => {
    const json = JSON.parse(demoGltf()) as Record<string, any>
    json.nodes[1].extras = { ['__proto__']: { polluted: true } }
    const session = new EditorSession(createProject({ id: 'p-atomic', name: 'Atomic' }))
    const before = session.document
    const result = await importModelFiles([gltfFile(JSON.stringify(json))], { idPrefix: 'imp-bad' })
    expect(result.ok).toBe(false)
    expect(session.document).toBe(before)
    // Deep-merge pollution guard: no prototype pollution leaked.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})

describe('demo: import -> save v7 -> reopen -> export exact JSON (B3)', () => {
  it('round-trips extras and transforms exactly; export emits once', async () => {
    const result = await importDemo('imp-demo-b3')
    const document = appendTo(createProject({ id: 'p-demo-b3', name: 'Demo B3' }), result)

    const reopened = decodeProjectArchive(encodeProjectArchive(document))
    expect(reopened.assetExtras).toEqual(document.assetExtras)
    expect(reopened.groups.map((g) => g.extras)).toEqual(document.groups.map((g) => g.extras))
    expect(reopened.parts.map((p) => p.extras)).toEqual(document.parts.map((p) => p.extras))
    expect(reopened.parts.map((p) => p.position)).toEqual(document.parts.map((p) => p.position))
    expect(reopened.parts.map((p) => p.rotation)).toEqual(document.parts.map((p) => p.rotation))

    const json = parseGlb(await exportProjectGlb(reopened, { mode: 'model-only' }))
    expect(json.asset.extras).toEqual(document.assetExtras)

    const extrasByNodeName = new Map<string, unknown[]>()
    for (const node of json.nodes as any[]) {
      if (node.extras !== undefined) {
        const list = extrasByNodeName.get(node.name) ?? []
        list.push(node.extras)
        extrasByNodeName.set(node.name, list)
      }
    }
    // Vehicle group + WheelMesh part each exactly once; PlainMesh/root none.
    expect(extrasByNodeName.get('Vehicle')).toEqual([
      { trailerPivot: { x: 1, y: 0, z: 0 }, enabled: false, count: 0 },
    ])
    expect(extrasByNodeName.get('WheelMesh')).toEqual([
      { steeringWheel: true, groundContacts: [[0, 0, 0]] },
    ])
    expect(extrasByNodeName.has('PlainMesh')).toBe(false)
  })

  it('animated export puts part extras on the body node, not the carrier', async () => {
    const result = await importDemo('imp-anim-b3')
    const document = appendTo(createProject({ id: 'p-anim-b3', name: 'Anim B3' }), result)
    const built = createAnimatedExportScene(document, [])
    try {
      const extrasNodes: string[] = []
      built.scene.traverse((object) => {
        if (object.userData !== undefined && Object.keys(object.userData).length > 0) {
          extrasNodes.push(object.name)
        }
      })
      // Body mesh nodes carry extras; carrier wrappers (same base name) do not.
      expect(extrasNodes).toContain('WheelMesh body')
      expect(extrasNodes).not.toContain('WheelMesh')
      expect(extrasNodes).toContain('Vehicle')
    } finally {
      built.dispose()
    }
    const json = parseGlb(await exportProjectGlbAnimated(document, []))
    expect(json.asset.extras).toEqual(document.assetExtras)
    const wheelNodes = (json.nodes as any[]).filter((n) => n.name?.startsWith('WheelMesh'))
    expect(wheelNodes.filter((n) => n.extras !== undefined)).toHaveLength(1)
    expect(wheelNodes.find((n) => n.extras !== undefined).name).toContain('body')
  })
})
