import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb } from '../export/exportGlb'
import { createPartObject } from '../viewport/sceneObjects'
import { appendImportedModel, importModelFiles, type ImportModelResult } from './modelImport'

/**
 * M2 (lowpoly-modler-cyp.2): emissiveFactor retention on import
 * (record when named, face flag when anonymous; black = absent;
 * invalid → warning + absent), preview precedence (unlit wins), and
 * export emissiveFactor within 1e-6 on lit materials only.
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
const FACTOR = [0.3231, 0.1529, 0.0648, 1] as const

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
    extensionsUsed: ['KHR_materials_unlit', 'KHR_materials_emissive_strength'],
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

function warningMessages(result: ImportModelResult): string {
  expect(result.ok).toBe(true)
  if (!result.ok) return ''
  return result.model.warnings.map((w) => w.message).join('\n')
}

const namedEmissive = { name: 'GlowBody', emissiveFactor: [0.25, 0.5, 1], pbrMetallicRoughness: { baseColorFactor: [...FACTOR] } }
const anonEmissive = { emissiveFactor: [0.25, 0.5, 1], pbrMetallicRoughness: { baseColorFactor: [...FACTOR] } }
const namedPlain = { name: 'PlainBody', pbrMetallicRoughness: { baseColorFactor: [...FACTOR] } }

describe('emissive import (M2)', () => {
  it('named emissive → record.emissive; unnamed emissive → face flags', async () => {
    const named = await importGltf(gltfJson([namedEmissive]), 'imp-em-named')
    expect(named.ok).toBe(true)
    if (!named.ok) return
    expect(named.model.materials).toEqual([
      expect.objectContaining({ name: 'GlowBody', emissive: [0.25, 0.5, 1] }),
    ])
    expect(named.model.parts.flatMap((p) => p.mesh.faces).every((f) => f.emissive === undefined)).toBe(true)

    const anon = await importGltf(gltfJson([anonEmissive]), 'imp-em-anon')
    expect(anon.ok).toBe(true)
    if (!anon.ok) return
    expect(anon.model.materials).toEqual([])
    const faces = anon.model.parts.flatMap((p) => p.mesh.faces)
    expect(faces.length).toBeGreaterThan(0)
    expect(faces.every((f) => JSON.stringify(f.emissive) === '[0.25,0.5,1]')).toBe(true)
  })

  it('absent and black emissive store nothing', async () => {
    const absent = await importGltf(gltfJson([namedPlain]), 'imp-em-absent')
    expect(absent.ok).toBe(true)
    if (!absent.ok) return
    expect(absent.model.materials[0]).not.toHaveProperty('emissive')

    const black = await importGltf(
      gltfJson([{ name: 'Black', emissiveFactor: [0, 0, 0], pbrMetallicRoughness: { baseColorFactor: [...FACTOR] } }]),
      'imp-em-black',
    )
    expect(black.ok).toBe(true)
    if (!black.ok) return
    expect(black.model.materials[0]).not.toHaveProperty('emissive')
    const document = appendTo(createProject({ id: 'p-black', name: 'Black' }), black)
    const json = parseGlb(await exportProjectGlb(document, { mode: 'model-only' }))
    expect(json.materials[0].emissiveFactor).toBeUndefined()
  })

  it('invalid emissive variants warn and store nothing (import succeeds)', async () => {
    const variants: unknown[] = [[0.5, 0.5], ['0.5', 0.5, 1], [1.5, 0, 0], [-0.1, 0, 0], 'nope', 42]
    for (const [i, emissiveFactor] of variants.entries()) {
      const result = await importGltf(
        gltfJson([{ name: 'BadGlow', emissiveFactor, pbrMetallicRoughness: { baseColorFactor: [...FACTOR] } }]),
        `imp-em-bad-${i}`,
      )
      expect(result.ok, JSON.stringify(emissiveFactor)).toBe(true)
      if (!result.ok) continue
      expect(result.model.materials).toHaveLength(1)
      expect(result.model.materials[0]).not.toHaveProperty('emissive')
      expect(warningMessages(result)).toContain('invalid emissiveFactor')
    }
  })

  it('emissiveTexture warns unsupported while factor is carried', async () => {
    const result = await importGltf(
      gltfJson([{
        name: 'MapGlow',
        emissiveFactor: [0.25, 0.5, 1],
        emissiveTexture: { index: 0 },
        pbrMetallicRoughness: { baseColorFactor: [...FACTOR] },
      }]),
      'imp-em-map',
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.model.materials[0].emissive).toEqual([0.25, 0.5, 1])
    expect(warningMessages(result)).toContain('emissive map')
  })

  it('emissive_strength extension warns unsupported, factor unscaled', async () => {
    const result = await importGltf(
      gltfJson([{
        name: 'StrongGlow',
        emissiveFactor: [0.25, 0.5, 1],
        extensions: { KHR_materials_emissive_strength: { emissiveStrength: 4 } },
        pbrMetallicRoughness: { baseColorFactor: [...FACTOR] },
      }]),
      'imp-em-strength',
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.model.materials[0].emissive).toEqual([0.25, 0.5, 1])
    expect(warningMessages(result)).toContain('emissive_strength')
  })

  it('unlit+emissive warns; emissive retained in doc but unlit wins export/preview', async () => {
    const result = await importGltf(
      gltfJson([{
        name: 'BothGlow',
        emissiveFactor: [0.25, 0.5, 1],
        extensions: { KHR_materials_unlit: {} },
        pbrMetallicRoughness: { baseColorFactor: [...FACTOR] },
      }]),
      'imp-em-both',
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(warningMessages(result)).toContain('both unlit and emissive')
    expect(result.model.materials[0]).toMatchObject({ unlit: true, emissive: [0.25, 0.5, 1] })

    const document = appendTo(createProject({ id: 'p-both', name: 'Both' }), result)
    const json = parseGlb(await exportProjectGlb(document, { mode: 'model-only' }))
    expect(json.materials[0].extensions.KHR_materials_unlit).toEqual({})
    expect(json.materials[0].emissiveFactor).toBeUndefined()

    const part = document.parts[0]
    const built = createPartObject(part, { document })
    try {
      const materials = built.object.material as any[]
      expect(materials.every((m) => m.isMeshBasicMaterial)).toBe(true)
    } finally {
      built.dispose()
    }
  })
})

describe('emissive export (M2)', () => {
  it('twins same albedo diff emissive → 2 materials, factor within 1e-6', async () => {
    const result = await importGltf(gltfJson([namedPlain, namedEmissive]), 'imp-em-twins')
    const document = appendTo(createProject({ id: 'p-twins', name: 'Twins' }), result)
    const json = parseGlb(await exportProjectGlb(document, { mode: 'model-only' }))
    expect(json.materials).toHaveLength(2)
    const glow = json.materials.find((m: any) => m.name === 'GlowBody')!
    const plain = json.materials.find((m: any) => m.name === 'PlainBody')!
    expect(plain.emissiveFactor).toBeUndefined()
    const factor = glow.emissiveFactor as number[]
    expect(factor).toHaveLength(3)
    ;[0.25, 0.5, 1].forEach((expected, i) => {
      expect(Math.abs(factor[i] - expected)).toBeLessThanOrEqual(1e-6)
    })
    expect(glow.pbrMetallicRoughness.baseColorFactor).toEqual(
      plain.pbrMetallicRoughness.baseColorFactor,
    )
  })

  it('demo two-tone lamp: lit emissive retained after reopen, unlit panel clean', async () => {
    const texturedLitGlow = {
      name: 'LampGlow',
      emissiveFactor: [0.25, 0.5, 1],
      pbrMetallicRoughness: { baseColorFactor: [...FACTOR], baseColorTexture: { index: 0 } },
    }
    const texturedUnlit = {
      name: 'LampPanel',
      extensions: { KHR_materials_unlit: {} },
      emissiveFactor: [0.25, 0.5, 1],
      pbrMetallicRoughness: { baseColorFactor: [...FACTOR], baseColorTexture: { index: 0 } },
    }
    const result = await importGltf(gltfJson([texturedLitGlow, texturedUnlit]), 'imp-lamp')
    const document = appendTo(createProject({ id: 'p-lamp', name: 'Lamp' }), result)
    const reopened = decodeProjectArchive(encodeProjectArchive(document))

    // Preview toggles: lit part shader carries emissive; panel part basic.
    const litPart = reopened.parts.find((p) =>
      p.mesh.faces.some((f) => f.materialId === reopened.materials!.find((m) => m.name === 'LampGlow')!.id),
    )!
    const litBuilt = createPartObject(litPart, { document: reopened })
    try {
      const shader = (litBuilt.object.material as any[]).find((m) => m.uniforms?.uEmissive)
      const v = shader.uniforms.uEmissive.value as { r: number; g: number; b: number }
      expect([v.r, v.g, v.b]).toEqual([0.25, 0.5, 1])
    } finally {
      litBuilt.dispose()
    }

    const json = parseGlb(await exportProjectGlb(reopened, { mode: 'model-only' }))
    const glow = json.materials.find((m: any) => m.name === 'LampGlow')!
    const panel = json.materials.find((m: any) => m.name === 'LampPanel')!
    const factor = glow.emissiveFactor as number[]
    ;[0.25, 0.5, 1].forEach((expected, i) => {
      expect(Math.abs(factor[i] - expected)).toBeLessThanOrEqual(1e-6)
    })
    expect(glow.pbrMetallicRoughness.baseColorTexture).toBeDefined()
    expect(glow.extensions?.KHR_materials_unlit).toBeUndefined()
    expect(panel.extensions.KHR_materials_unlit).toEqual({})
    expect(panel.emissiveFactor).toBeUndefined()
  })
})
