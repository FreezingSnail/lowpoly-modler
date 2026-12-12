import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createProject,
  type PartRecord,
  type ProjectDocument,
} from '../editor/document'
import { duplicatePart } from '../editor/copyPart'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb } from '../export/exportGlb'
import { appendImportedModel, importModelFiles, type ImportModelResult } from './modelImport'

/**
 * M1 (lowpoly-modler-cyp.1): KHR_materials_unlit round-trips on import
 * (record when named, face flag when anonymous), archive v8, and export
 * (extension only on unlit materials). Demo: lantern frame lit + panel
 * unlit textured, same colour.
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

const PNG_PIXELS = new Uint8Array([
  255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255,
])
const FACTOR: [number, number, number, number] = [0.3231, 0.1529, 0.0648, 1]

function gltfJson(materials: Record<string, unknown>[]): string {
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
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'NodeA' }],
    meshes: [
      {
        primitives: materials.map((_, i) => ({
          attributes: { POSITION: 0, TEXCOORD_0: 1 },
          indices: 2,
          material: i,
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
    buffers: [{ uri: `data:application/octet-stream;base64,${Buffer.from(bufferBytes).toString('base64')}`, byteLength: bufferBytes.byteLength }],
    images: [{ uri: `data:image/png;base64,${Buffer.from(png).toString('base64')}` }],
    textures: [{ source: 0 }],
    extensionsUsed: ['KHR_materials_unlit'],
    materials,
  })
}

async function importGltf(json: string, idPrefix: string): Promise<ImportModelResult> {
  const bytes = new TextEncoder().encode(json)
  return importModelFiles(
    [{
      name: 'model.gltf',
      size: bytes.byteLength,
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    }],
    { idPrefix },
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
  return JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLen)).replace(/\0+$/u, ''))
}

const namedUnlit = { name: 'GlowPanel', extensions: { KHR_materials_unlit: {} }, pbrMetallicRoughness: { baseColorFactor: FACTOR } }
const namedLit = { name: 'FrameLit', pbrMetallicRoughness: { baseColorFactor: FACTOR } }
const anonUnlit = { extensions: { KHR_materials_unlit: {} }, pbrMetallicRoughness: { baseColorFactor: FACTOR } }
const anonLit = { pbrMetallicRoughness: { baseColorFactor: FACTOR } }

describe('unlit import quadrants (M1)', () => {
  it('named+unlit → record.unlit=true, faces bound without face flag', async () => {
    const result = await importGltf(gltfJson([namedUnlit]), 'imp-nu')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.model.materials).toHaveLength(1)
    expect(result.model.materials[0]).toMatchObject({ name: 'GlowPanel', unlit: true })
    const faces = result.model.parts.flatMap((p) => p.mesh.faces)
    expect(faces.every((f) => f.materialId === result.model.materials[0].id)).toBe(true)
    expect(faces.every((f) => f.unlit === undefined)).toBe(true)
  })

  it('named+lit → record without unlit field', async () => {
    const result = await importGltf(gltfJson([namedLit]), 'imp-nl')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.model.materials).toHaveLength(1)
    expect(result.model.materials[0]).not.toHaveProperty('unlit')
  })

  it('unnamed+unlit → no record, faces carry unlit=true', async () => {
    const result = await importGltf(gltfJson([anonUnlit]), 'imp-au')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.model.materials).toEqual([])
    const faces = result.model.parts.flatMap((p) => p.mesh.faces)
    expect(faces.length).toBeGreaterThan(0)
    expect(faces.every((f) => f.unlit === true && (f.materialId ?? null) === null)).toBe(true)
  })

  it('unnamed+lit → no record, no face flag (byte-identical legacy shape)', async () => {
    const result = await importGltf(gltfJson([anonLit]), 'imp-al')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.model.materials).toEqual([])
    const faces = result.model.parts.flatMap((p) => p.mesh.faces)
    expect(faces.every((f) => f.unlit === undefined)).toBe(true)
  })
})

describe('unlit export (M1)', () => {
  it('equal swatches diff lighting → 2 materials, extension only on unlit, same factor/map/sides', async () => {
    const result = await importGltf(gltfJson([namedLit, namedUnlit]), 'imp-exp')
    const document = appendTo(createProject({ id: 'p-exp', name: 'Exp' }), result)
    const json = parseGlb(await exportProjectGlb(document, { mode: 'model-only' }))

    expect(json.extensionsUsed).toContain('KHR_materials_unlit')
    expect(json.materials).toHaveLength(2)
    const unlit = json.materials.find((m: any) => m.name === 'GlowPanel')!
    const lit = json.materials.find((m: any) => m.name === 'FrameLit')!
    expect(unlit.extensions.KHR_materials_unlit).toEqual({})
    expect(lit.extensions?.KHR_materials_unlit).toBeUndefined()
    expect(unlit.pbrMetallicRoughness.baseColorFactor).toEqual(
      lit.pbrMetallicRoughness.baseColorFactor,
    )
    expect(unlit.doubleSided ?? false).toBe(lit.doubleSided ?? false)
  })

  it('demo lantern: unlit textured panel + lit frame survive archive reopen', async () => {
    const texturedUnlit = {
      name: 'LanternPanel',
      extensions: { KHR_materials_unlit: {} },
      pbrMetallicRoughness: { baseColorFactor: FACTOR, baseColorTexture: { index: 0 } },
    }
    const texturedLit = {
      name: 'LanternFrame',
      pbrMetallicRoughness: { baseColorFactor: FACTOR, baseColorTexture: { index: 0 } },
    }
    const result = await importGltf(gltfJson([texturedLit, texturedUnlit]), 'imp-lantern')
    const document = appendTo(createProject({ id: 'p-lantern', name: 'Lantern' }), result)
    const reopened = decodeProjectArchive(encodeProjectArchive(document))
    expect(reopened.materials!.find((m) => m.name === 'LanternPanel')!.unlit).toBe(true)
    expect(reopened.materials!.find((m) => m.name === 'LanternFrame')).not.toHaveProperty('unlit')

    const json = parseGlb(await exportProjectGlb(reopened, { mode: 'model-only' }))
    const panel = json.materials.find((m: any) => m.name === 'LanternPanel')!
    const frame = json.materials.find((m: any) => m.name === 'LanternFrame')!
    expect(panel.extensions.KHR_materials_unlit).toEqual({})
    expect(panel.pbrMetallicRoughness.baseColorTexture).toBeDefined()
    // M3: the shared source tint now rides as mapTint factor on both.
    const factorOf = (m: any) => m.pbrMetallicRoughness.baseColorFactor ?? [1, 1, 1, 1]
    expect(factorOf(panel).slice(0, 3)).toEqual([0.3231, 0.1529, 0.0648])
    expect(factorOf(panel)).toEqual(factorOf(frame))
    expect(frame.extensions?.KHR_materials_unlit).toBeUndefined()
    expect(json.extensionsUsed).toContain('KHR_materials_unlit')
  })

  it('duplicate part keeps face unlit flag; bound record shared', async () => {
    const result = await importGltf(gltfJson([anonUnlit, namedUnlit]), 'imp-copy')
    const document = appendTo(createProject({ id: 'p-copy', name: 'Copy' }), result)
    const source = document.parts[0]
    const copied = duplicatePart(document, source.id, { id: 'part-copy-unlit' }).document
    const copyPart: PartRecord = copied.parts.find((p) => p.id === 'part-copy-unlit')!
    const unlitFaces = copyPart.mesh.faces.filter((f) => f.unlit === true)
    const boundFaces = copyPart.mesh.faces.filter((f) => f.materialId !== undefined && f.materialId !== null)
    expect(unlitFaces.length).toBeGreaterThan(0)
    expect(boundFaces.length).toBeGreaterThan(0)
    expect(copied.materials).toEqual(document.materials)
  })
})
