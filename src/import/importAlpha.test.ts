import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb } from '../export/exportGlb'
import { appendImportedModel, importModelFiles, type ImportModelResult } from './modelImport'

/**
 * M4 (lowpoly-modler-cyp.4): explicit glTF alphaMode/alphaCutoff import
 * (MASK/BLEND no longer rejected), dual-carrier storage, export
 * derivation (MASK via alphaTest, BLEND via transparent, explicit
 * OPAQUE opaque), legacy unspecified behaviour pinned.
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
  drawImage(): void {}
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

// 2x2: texels alpha 0, 102 (~0.4), 153 (~0.6), 255.
const PNG_PIXELS = new Uint8Array([
  255, 0, 0, 0, 0, 255, 0, 102, 0, 0, 255, 153, 255, 255, 255, 255,
])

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
    nodes: [{ mesh: 0, name: 'Sign' }],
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

const FACTOR = [1, 1, 1, 1] as const
const maskMat = (name?: string, cutoff?: number) => ({
  ...(name !== undefined ? { name } : {}),
  alphaMode: 'MASK',
  ...(cutoff !== undefined ? { alphaCutoff: cutoff } : {}),
  doubleSided: true,
  pbrMetallicRoughness: { baseColorFactor: [...FACTOR], baseColorTexture: { index: 0 } },
})
const blendMat = (name?: string) => ({
  ...(name !== undefined ? { name } : {}),
  alphaMode: 'BLEND',
  pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 0.5], baseColorTexture: { index: 0 } },
})
const opaqueMat = (name?: string) => ({
  ...(name !== undefined ? { name } : {}),
  alphaMode: 'OPAQUE',
  pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 0.5], baseColorTexture: { index: 0 } },
})
const legacyMat = (name?: string) => ({
  ...(name !== undefined ? { name } : {}),
  pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 0.5], baseColorTexture: { index: 0 } },
})

describe('alphaMode import (M4)', () => {
  it('MASK named → record mode+default cutoff resolution; faces bound, twoSided kept', async () => {
    const result = await importGltf(gltfJson([maskMat('SignMask')]), 'imp-mask')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const record = result.model.materials[0]
    expect(record).toMatchObject({ name: 'SignMask', alphaMode: 'MASK' })
    expect(record.alphaCutoff).toBeUndefined()
    const faces = result.model.parts.flatMap((p) => p.mesh.faces)
    expect(faces.length).toBeGreaterThan(0)
    expect(faces.every((f) => f.materialId === record.id && f.twoSided === true)).toBe(true)
  })

  it('MASK custom cutoff + anonymous MASK face carriers', async () => {
    const named = await importGltf(gltfJson([maskMat('Cut025', 0.25)]), 'imp-cut')
    expect(named.ok).toBe(true)
    if (!named.ok) return
    expect(named.model.materials[0]).toMatchObject({ alphaMode: 'MASK', alphaCutoff: 0.25 })

    const anon = await importGltf(gltfJson([maskMat(undefined, 0.25)]), 'imp-cut-anon')
    expect(anon.ok).toBe(true)
    if (!anon.ok) return
    expect(anon.model.materials).toEqual([])
    const faces = anon.model.parts.flatMap((p) => p.mesh.faces)
    expect(faces.every((f) => f.alphaMode === 'MASK' && f.alphaCutoff === 0.25)).toBe(true)
  })

  it('explicit OPAQUE stored verbatim; unspecified stores nothing', async () => {
    const opaque = await importGltf(gltfJson([opaqueMat('Solid')]), 'imp-opaque')
    expect(opaque.ok).toBe(true)
    if (!opaque.ok) return
    expect(opaque.model.materials[0].alphaMode).toBe('OPAQUE')

    const legacy = await importGltf(gltfJson([legacyMat('Legacy')]), 'imp-legacy')
    expect(legacy.ok).toBe(true)
    if (!legacy.ok) return
    expect(legacy.model.materials[0]).not.toHaveProperty('alphaMode')
    expect(legacy.model.parts.flatMap((p) => p.mesh.faces).every((f) => f.alphaMode === undefined)).toBe(true)
  })

  it('invalid alphaMode string and invalid cutoff warn + treat as unspecified/default', async () => {
    const badMode = await importGltf(
      gltfJson([{ name: 'Bad', alphaMode: 'WEIRD', pbrMetallicRoughness: { baseColorFactor: [...FACTOR] } }]),
      'imp-badmode',
    )
    expect(badMode.ok).toBe(true)
    if (!badMode.ok) return
    expect(badMode.model.materials[0]).not.toHaveProperty('alphaMode')
    expect(badMode.model.warnings.map((w) => w.message).join('\n')).toContain('invalid alphaMode')

    for (const [i, cutoff] of [[-1], ['0.5']].entries()) {
      const badCutoff = await importGltf(
        gltfJson([maskMat('BadCut', cutoff as never)]),
        `imp-badcut-${i}`,
      )
      expect(badCutoff.ok).toBe(true)
      if (!badCutoff.ok) continue
      expect(badCutoff.model.materials[0]).toMatchObject({ alphaMode: 'MASK' })
      expect(badCutoff.model.materials[0].alphaCutoff).toBeUndefined()
      expect(badCutoff.model.warnings.map((w) => w.message).join('\n')).toContain('invalid alphaCutoff')
    }
  })

  it('cutoff on non-MASK warns (ignored) and is not stored', async () => {
    const result = await importGltf(
      gltfJson([{
        name: 'BlendCut',
        alphaMode: 'BLEND',
        alphaCutoff: 0.25,
        pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 0.5], baseColorTexture: { index: 0 } },
      }]),
      'imp-blendcut',
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.model.materials[0]).toMatchObject({ alphaMode: 'BLEND' })
    expect(result.model.materials[0]).not.toHaveProperty('alphaCutoff')
    expect(result.model.warnings.map((w) => w.message).join('\n')).toContain('alphaCutoff')
  })
})

describe('alphaMode export (M4)', () => {
  it('MASK exports alphaMode+cutoff (default 0.5), no BLEND; legacy alpha<1 stays BLEND', async () => {
    const masked = await importGltf(gltfJson([maskMat('SignMask', 0.25)]), 'imp-exp-mask')
    const maskDoc = appendTo(createProject({ id: 'p-mask', name: 'Mask' }), masked)
    const maskJson = parseGlb(await exportProjectGlb(maskDoc, { mode: 'model-only' }))
    expect(maskJson.materials[0].alphaMode).toBe('MASK')
    expect(maskJson.materials[0].alphaCutoff).toBeCloseTo(0.25, 6)
    expect(maskJson.materials[0].doubleSided).toBe(true)

    const legacy = await importGltf(gltfJson([legacyMat('Legacy')]), 'imp-exp-legacy')
    const legacyDoc = appendTo(createProject({ id: 'p-legacy', name: 'Legacy' }), legacy)
    const legacyJson = parseGlb(await exportProjectGlb(legacyDoc, { mode: 'model-only' }))
    // Legacy unspecified alpha<1 → transparent → exporter BLEND (unchanged).
    expect(legacyJson.materials[0].alphaMode).toBe('BLEND')
    expect(Math.abs(legacyJson.materials[0].pbrMetallicRoughness.baseColorFactor[3] - 0.5)).toBeLessThanOrEqual(1 / 255)
    expect(legacyJson.materials[0].alphaCutoff).toBeUndefined()
  })

  it('MASK default cutoff resolves 0.5 on export', async () => {
    const result = await importGltf(gltfJson([maskMat('DefCut')]), 'imp-exp-defcut')
    const document = appendTo(createProject({ id: 'p-defcut', name: 'DefCut' }), result)
    const json = parseGlb(await exportProjectGlb(document, { mode: 'model-only' }))
    expect(json.materials[0].alphaMode).toBe('MASK')
    expect(json.materials[0].alphaCutoff).toBeCloseTo(0.5, 6)
  })

  it('BLEND exports BLEND + factor alpha; explicit OPAQUE exports opaque despite alpha<1', async () => {
    const blend = await importGltf(gltfJson([blendMat('Smoke')]), 'imp-exp-blend')
    const blendDoc = appendTo(createProject({ id: 'p-blend', name: 'Blend' }), blend)
    const blendJson = parseGlb(await exportProjectGlb(blendDoc, { mode: 'model-only' }))
    expect(blendJson.materials[0].alphaMode).toBe('BLEND')
    expect(Math.abs(blendJson.materials[0].pbrMetallicRoughness.baseColorFactor[3] - 0.5)).toBeLessThanOrEqual(1 / 255)

    const opaque = await importGltf(gltfJson([opaqueMat('Solid')]), 'imp-exp-opaque')
    const opaqueDoc = appendTo(createProject({ id: 'p-opaque', name: 'Opaque' }), opaque)
    const opaqueJson = parseGlb(await exportProjectGlb(opaqueDoc, { mode: 'model-only' }))
    expect(opaqueJson.materials[0].alphaMode).toBeUndefined()
    expect(opaqueJson.materials[0].alphaCutoff).toBeUndefined()
  })

  it('demo: MASK sign + BLEND smoke card survive archive reopen with modes intact', async () => {
    const result = await importGltf(gltfJson([maskMat('SignMask', 0.25), blendMat('SmokeCard')]), 'imp-demo-alpha')
    const document = appendTo(createProject({ id: 'p-alpha-demo', name: 'AlphaDemo' }), result)
    const reopened = decodeProjectArchive(encodeProjectArchive(document))
    expect(reopened.materials!.find((m) => m.name === 'SignMask')).toMatchObject({
      alphaMode: 'MASK',
      alphaCutoff: 0.25,
    })
    expect(reopened.materials!.find((m) => m.name === 'SmokeCard')).toMatchObject({ alphaMode: 'BLEND' })

    const json = parseGlb(await exportProjectGlb(reopened, { mode: 'model-only' }))
    expect(json.materials).toHaveLength(2)
    const sign = json.materials.find((m: any) => m.name === 'SignMask')!
    const smoke = json.materials.find((m: any) => m.name === 'SmokeCard')!
    expect(sign.alphaMode).toBe('MASK')
    expect(sign.alphaCutoff).toBeCloseTo(0.25, 6)
    expect(smoke.alphaMode).toBe('BLEND')
    expect(smoke.pbrMetallicRoughness.baseColorTexture).toBeDefined()
  })
})
