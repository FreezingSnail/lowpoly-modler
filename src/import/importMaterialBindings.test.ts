import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { decode as decodePng, encode as encodePng } from 'fast-png'
import {
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb } from '../export/exportGlb'
import { appendImportedModel, importModelFiles, type ImportModelResult } from './modelImport'

/**
 * B2 (lowpoly-modler-opi.2): named source glTF materials become editable
 * MaterialRecords (one per import prefix + source index); every face
 * built from that source material is bound via `materialId`; anonymous
 * materials stay unbound. Re-export emits the authored name (opi.1).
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

// --- Synthetic glTF builder ---

const PNG_PIXELS = new Uint8Array([
  255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
])

function pngBytes(): Uint8Array {
  return encodePng({ width: 2, height: 2, data: PNG_PIXELS, channels: 4, depth: 8 })
}

function quadBuffer(): { uri: string; byteLength: number } {
  const positions = new Float32Array([
    -0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0,
  ])
  const uvs = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1])
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3])
  const bytes = new Uint8Array(
    positions.buffer.byteLength + uvs.buffer.byteLength + indices.buffer.byteLength,
  )
  bytes.set(new Uint8Array(positions.buffer), 0)
  bytes.set(new Uint8Array(uvs.buffer), positions.buffer.byteLength)
  bytes.set(
    new Uint8Array(indices.buffer),
    positions.buffer.byteLength + uvs.buffer.byteLength,
  )
  return {
    uri: `data:application/octet-stream;base64,${Buffer.from(bytes).toString('base64')}`,
    byteLength: bytes.byteLength,
  }
}

interface MaterialSpec {
  name?: string
  factor?: [number, number, number, number]
  textured?: boolean
  doubleSided?: boolean
}

function gltfJson(materials: MaterialSpec[], primitiveMaterials: number[]): string {
  const buffer = quadBuffer()
  const png = pngBytes()
  return JSON.stringify({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes: [{ mesh: 0, name: 'NodeA' }, { mesh: 0, name: 'NodeB' }],
    meshes: [
      {
        primitives: primitiveMaterials.map((material) => ({
          attributes: { POSITION: 0, TEXCOORD_0: 1 },
          indices: 2,
          material,
        })),
      },
    ],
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
    buffers: [buffer],
    images: [{ uri: `data:image/png;base64,${Buffer.from(png).toString('base64')}` }],
    textures: [{ source: 0 }],
    materials: materials.map((m) => ({
      ...(m.name !== undefined ? { name: m.name } : {}),
      ...(m.doubleSided === true ? { doubleSided: true } : {}),
      pbrMetallicRoughness: {
        baseColorFactor: m.factor ?? [1, 1, 1, 1],
        ...(m.textured === true ? { baseColorTexture: { index: 0 } } : {}),
      },
    })),
  })
}

function gltfFile(json: string) {
  const bytes = new TextEncoder().encode(json)
  return {
    name: 'model.gltf',
    size: bytes.byteLength,
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  }
}

async function importGltf(json: string, idPrefix: string): Promise<ImportModelResult> {
  return importModelFiles([gltfFile(json)], { idPrefix })
}

function materialsOf(result: ImportModelResult) {
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error('import failed')
  return (result.model as unknown as { materials?: { id: string; name: string; color: number[] }[] }).materials ?? []
}

function boundFaceIds(result: ImportModelResult, materialId: string): string[] {
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error('import failed')
  return result.model.parts.flatMap((part) =>
    part.mesh.faces.filter((f) => f.materialId === materialId).map((f) => f.id),
  )
}

function appendTo(document: ProjectDocument, result: ImportModelResult): ProjectDocument {
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error('import failed')
  return appendImportedModel(document, result.model)
}

function parseGlb(buffer: ArrayBuffer) {
  const view = new DataView(buffer)
  const jsonLen = view.getUint32(12, true)
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLen)).replace(/\0+$/u, ''))
  const binStart = 20 + jsonLen
  const binLen = view.getUint32(binStart, true)
  return { json, bin: new Uint8Array(buffer, binStart + 8, binLen) }
}

describe('imported named material bindings (B2)', () => {
  it('creates one record per named source index and binds its faces; anonymous stays unbound', async () => {
    const result = await importGltf(
      gltfJson(
        [
          { name: 'Body', factor: [0.3231, 0.1529, 0.0648, 1] },
          { factor: [1, 0, 0, 1] },
        ],
        [0],
      ),
      'imp1',
    )
    const materials = materialsOf(result)
    expect(materials).toHaveLength(1)
    expect(materials[0].name).toBe('Body')
    // Linear [0.3231,0.1529,0.0648] -> sRGB bytes via existing conversion (~#9a6d48)
    expect(materials[0].color[0]).toBeGreaterThanOrEqual(153)
    expect(materials[0].color[0]).toBeLessThanOrEqual(155)
    expect(materials[0].color[3]).toBe(255)
    const bound = boundFaceIds(result, materials[0].id)
    expect(result.ok && result.model.parts.every((p) => p.mesh.faces.every((f) => bound.includes(f.id)))).toBe(true)
    expect(bound.length).toBeGreaterThan(0)
    expect(materials[0].id).toContain('imp1')
  })

  it('same name on different source indices yields two records bound per index', async () => {
    const result = await importGltf(
      gltfJson(
        [
          { name: 'Paint', factor: [1, 0, 0, 1] },
          { name: 'Paint', factor: [0, 0, 1, 1] },
        ],
        [0, 1],
      ),
      'imp2',
    )
    const materials = materialsOf(result)
    expect(materials).toHaveLength(2)
    expect(materials.map((m) => m.name)).toEqual(['Paint', 'Paint'])
    expect(materials[0].id).not.toBe(materials[1].id)
    expect(boundFaceIds(result, materials[0].id).length).toBeGreaterThan(0)
    expect(boundFaceIds(result, materials[1].id).length).toBeGreaterThan(0)
    // Multi-primitive mesh: faces split by primitive binding.
    const allBound = [...boundFaceIds(result, materials[0].id), ...boundFaceIds(result, materials[1].id)]
    const totalFaces = result.ok ? result.model.parts.reduce((s, p) => s + p.mesh.faces.length, 0) : 0
    expect(allBound).toHaveLength(totalFaces)
  })

  it('one source material shared across two meshes yields one record', async () => {
    const result = await importGltf(
      gltfJson([{ name: 'Shared', factor: [0, 1, 0, 1] }], [0]),
      'imp3',
    )
    const materials = materialsOf(result)
    expect(materials).toHaveLength(1)
    // Two nodes use the same mesh -> parts for both, faces bound to same record.
    const bound = boundFaceIds(result, materials[0].id)
    const partCount = result.ok ? result.model.parts.length : 0
    expect(partCount).toBeGreaterThanOrEqual(1)
    expect(bound.length).toBeGreaterThan(0)
  })

  it('two imports into one project never collide or coalesce', async () => {
    const json = gltfJson([{ name: 'Body', factor: [1, 1, 1, 1] }], [0])
    const first = await importGltf(json, 'imp-a')
    const second = await importGltf(json, 'imp-b')
    let document = createProject({ id: 'p-two-imports', name: 'Two imports' })
    document = appendTo(document, first)
    const firstIds = (document.materials ?? []).map((m) => m.id)
    document = appendTo(document, second)
    const all = document.materials ?? []
    expect(all).toHaveLength(2)
    expect(all.map((m) => m.name)).toEqual(['Body', 'Body'])
    expect(all[0].id).not.toBe(all[1].id)
    expect((document.materials ?? []).slice(0, 1).map((m) => m.id)).toEqual(firstIds)
  })

  it('textured named material binds faces, keeps texture/uvs, records factor color', async () => {
    const named = await importGltf(
      gltfJson([{ name: 'TexBody', factor: [0.5, 0.25, 0.125, 1], textured: true }], [0]),
      'imp-tex-named',
    )
    const anonymous = await importGltf(
      gltfJson([{ factor: [0.5, 0.25, 0.125, 1], textured: true }], [0]),
      'imp-tex-anon',
    )
    expect(materialsOf(named)).toHaveLength(1)
    expect(materialsOf(anonymous)).toHaveLength(0)
    expect(named.ok && anonymous.ok).toBe(true)
    if (!named.ok || !anonymous.ok) return
    const strip = (doc: unknown) => JSON.stringify(doc, (k, v) => (k === 'materialId' || k === 'id' ? undefined : v))
    // Pixels/uvs/slots identical modulo ids + bindings + records.
    expect(strip(named.model.parts.map((p) => p.mesh.faces.map((f) => ({ baseColor: f.baseColor, textureId: f.textureId !== null, slot: f.slot, uvs: f.uvs }))))).toBe(
      strip(anonymous.model.parts.map((p) => p.mesh.faces.map((f) => ({ baseColor: f.baseColor, textureId: f.textureId !== null, slot: f.slot, uvs: f.uvs })))),
    )
    expect(named.model.textures).toHaveLength(1)
    expect([...named.model.textures[0].pixels]).toEqual([...anonymous.model.textures[0].pixels])
    const bound = named.model.parts.flatMap((p) => p.mesh.faces).filter((f) => f.materialId !== undefined && f.materialId !== null)
    expect(bound.length).toBeGreaterThan(0)
    expect(bound.every((f) => f.textureId !== null)).toBe(true)
  })

  it('doubleSided named textured material preserves two-sided through re-export', async () => {
    const result = await importGltf(
      gltfJson([{ name: 'DoubleTex', textured: true, doubleSided: true }], [0]),
      'imp-double',
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const faces = result.model.parts.flatMap((p) => p.mesh.faces)
    expect(faces.length).toBeGreaterThan(0)
    expect(faces.every((f) => f.twoSided === true)).toBe(true)

    const document = appendTo(createProject({ id: 'p-double', name: 'Double' }), result)
    const { json } = parseGlb(await exportProjectGlb(document, { mode: 'model-only' }))
    const names = (json.materials ?? []).map((m: any) => m.name)
    expect(names).toContain('DoubleTex')
    const mat = (json.materials as any[]).find((m) => m.name === 'DoubleTex')
    expect(mat.doubleSided).toBe(true)
    expect(mat.pbrMetallicRoughness.baseColorTexture).toBeDefined()
  })

  it('rejected import leaves target document deep-equal including materials', async () => {
    const document = createProject({
      id: 'p-reject',
      name: 'Reject',
      materials: [{ id: 'mat-keep', name: 'Keep', color: [1, 2, 3, 255] }],
    })
    const before = JSON.parse(JSON.stringify(document))
    const result = await importGltf('{"asset":{"version":"2.0"}}', 'imp-bad')
    expect(result.ok).toBe(false)
    if (result.ok) return
    const after = result.ok ? appendTo(document, result) : document
    expect(JSON.parse(JSON.stringify(after))).toEqual(before)
  })

  it('save/reopen preserves records and bindings', async () => {
    const result = await importGltf(
      gltfJson([{ name: 'Body', factor: [0.3231, 0.1529, 0.0648, 1] }], [0]),
      'imp-save',
    )
    const document = appendTo(createProject({ id: 'p-save', name: 'Save' }), result)
    const reopened = decodeProjectArchive(encodeProjectArchive(document))
    expect(reopened.materials).toEqual(document.materials)
    const bindingOf = (doc: ProjectDocument) =>
      doc.parts.flatMap((p) => p.mesh.faces.map((f) => f.materialId ?? null))
    expect(bindingOf(reopened)).toEqual(bindingOf(document))
  })

  it('demo: independently built textured named body re-exports with exact name and image bytes', async () => {
    // White factor: no tint baking, so exported PNG bytes match the source.
    const result = await importGltf(
      gltfJson([{ name: 'Roadliner_BodyPaint', factor: [1, 1, 1, 1], textured: true }], [0]),
      'imp-demo',
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const document = appendTo(createProject({ id: 'p-demo-b2', name: 'Demo' }), result)
    const { json, bin } = parseGlb(await exportProjectGlb(document, { mode: 'model-only' }))

    expect(json.materials).toHaveLength(1)
    expect(json.materials[0].name).toBe('Roadliner_BodyPaint')
    expect(json.materials[0].pbrMetallicRoughness.baseColorTexture).toBeDefined()

    const image = json.images[json.textures[json.materials[0].pbrMetallicRoughness.baseColorTexture.index].source]
    const view = json.bufferViews[image.bufferView]
    const exportedPng = bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength)
    const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
    // Export re-encodes PNG (bytes may differ); decoded image bytes must match.
    const decodedPixels = new Uint8Array(decodePng(exportedPng).data as Uint8Array)
    expect(sha(decodedPixels)).toBe(sha(PNG_PIXELS))
    expect([...decodedPixels]).toEqual([...PNG_PIXELS])

    // Single-material parts: one primitive per part mesh.
    const totalPrimitives = (json.meshes ?? []).reduce((s: number, m: any) => s + m.primitives.length, 0)
    expect(totalPrimitives).toBe((json.meshes ?? []).length)
  })
})
