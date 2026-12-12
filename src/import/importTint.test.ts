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
 * M3 (lowpoly-modler-cyp.3): source tints are separate linear mapTint
 * factors (never baked); one pristine texture record shared across
 * tints; export writes distinct factors over one GLB image.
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
  const binStart = 20 + jsonLen
  const binLen = view.getUint32(binStart, true)
  return {
    json: JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLen)).replace(/\0+$/u, '')),
    bin: new Uint8Array(buffer, binStart + 8, binLen),
  }
}

const tintA = { name: 'TintA', pbrMetallicRoughness: { baseColorFactor: [0.5, 0.25, 0.125, 1], baseColorTexture: { index: 0 } } }
const tintB = { name: 'TintB', pbrMetallicRoughness: { baseColorFactor: [1, 0.5, 0.25, 1], baseColorTexture: { index: 0 } } }
const anonTintA = { pbrMetallicRoughness: { baseColorFactor: [0.5, 0.25, 0.125, 1], baseColorTexture: { index: 0 } } }
const whiteTint = { name: 'WhiteTint', pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], baseColorTexture: { index: 0 } } }

describe('mapTint import (M3)', () => {
  it('two tints on one PNG share one pristine texture record; no bake warning', async () => {
    const result = await importGltf(gltfJson([tintA, tintB]), 'imp-tint2')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.model.textures).toHaveLength(1)
    expect([...result.model.textures[0].pixels]).toEqual([...PNG_PIXELS])
    const warnings = result.model.warnings.map((w) => w.message).join('\n')
    expect(warnings).not.toContain('Baked the base-colour tint')
    expect(result.model.materials.find((m) => m.name === 'TintA')!.mapTint).toEqual([0.5, 0.25, 0.125])
    expect(result.model.materials.find((m) => m.name === 'TintB')!.mapTint).toEqual([1, 0.5, 0.25])
    const faces = result.model.parts.flatMap((p) => p.mesh.faces)
    expect(faces.every((f) => f.textureId === result.model.textures[0].id)).toBe(true)
    expect(faces.every((f) => f.mapTint === undefined)).toBe(true)
  })

  it('unnamed tint rides faces; white tint stores nothing anywhere', async () => {
    const anon = await importGltf(gltfJson([anonTintA]), 'imp-tint-anon')
    expect(anon.ok).toBe(true)
    if (!anon.ok) return
    expect(anon.model.materials).toEqual([])
    const anonFaces = anon.model.parts.flatMap((p) => p.mesh.faces)
    expect(anonFaces.every((f) => JSON.stringify(f.mapTint) === '[0.5,0.25,0.125]')).toBe(true)

    const white = await importGltf(gltfJson([whiteTint]), 'imp-tint-white')
    expect(white.ok).toBe(true)
    if (!white.ok) return
    expect(white.model.materials[0]).not.toHaveProperty('mapTint')
    const document = appendTo(createProject({ id: 'p-white', name: 'White' }), white)
    const json = parseGlb(await exportProjectGlb(document, { mode: 'model-only' })).json
    expect(json.materials[0].pbrMetallicRoughness.baseColorFactor).toBeUndefined()
  })

  it('exports two materials over one image with distinct linear factors', async () => {
    const result = await importGltf(gltfJson([tintA, tintB]), 'imp-tint-exp')
    const document = appendTo(createProject({ id: 'p-tint-exp', name: 'TintExp' }), result)
    const { json } = parseGlb(await exportProjectGlb(document, { mode: 'model-only' }))
    expect(json.images).toHaveLength(1)
    expect(json.materials).toHaveLength(2)
    const a = json.materials.find((m: any) => m.name === 'TintA')!
    const b = json.materials.find((m: any) => m.name === 'TintB')!
    const fa = a.pbrMetallicRoughness.baseColorFactor as number[]
    const fb = b.pbrMetallicRoughness.baseColorFactor as number[]
    ;[0.5, 0.25, 0.125].forEach((expected, i) => {
      expect(Math.abs(fa[i] - expected)).toBeLessThanOrEqual(1e-6)
    })
    ;[1, 0.5, 0.25].forEach((expected, i) => {
      expect(Math.abs(fb[i] - expected)).toBeLessThanOrEqual(1e-6)
    })
    expect(a.pbrMetallicRoughness.baseColorTexture.index).toBe(
      b.pbrMetallicRoughness.baseColorTexture.index,
    )
  })

  it('factor alpha is preserved on export (RGB tint separate)', async () => {
    const halfAlpha = {
      name: 'HalfAlpha',
      pbrMetallicRoughness: { baseColorFactor: [0.5, 0.25, 0.125, 0.5], baseColorTexture: { index: 0 } },
    }
    const result = await importGltf(gltfJson([halfAlpha]), 'imp-tint-alpha')
    const document = appendTo(createProject({ id: 'p-alpha', name: 'Alpha' }), result)
    const { json } = parseGlb(await exportProjectGlb(document, { mode: 'model-only' }))
    const factor = json.materials[0].pbrMetallicRoughness.baseColorFactor as number[]
    // Alpha rides the face byte (quantized to 1/255), as in the baked path.
    expect(Math.abs(factor[3] - 0.5)).toBeLessThanOrEqual(1 / 255)
    expect(factor.slice(0, 3)).toEqual([0.5, 0.25, 0.125])
  })

  it('demo: repaint one texel in shared texture; both shades change proportionally after reopen', async () => {
    const result = await importGltf(gltfJson([tintA, tintB]), 'imp-tint-demo')
    const document = appendTo(createProject({ id: 'p-tint-demo', name: 'TintDemo' }), result)
    // Repaint texel 0 (red -> [0,128,255,255]) on the shared texture.
    const texture = document.textures[0]
    texture.pixels.set([0, 128, 255, 255], 0)
    const reopened = decodeProjectArchive(encodeProjectArchive(document))
    expect(reopened.materials!.find((m) => m.name === 'TintA')!.mapTint).toEqual([0.5, 0.25, 0.125])

    const { json, bin } = parseGlb(await exportProjectGlb(reopened, { mode: 'model-only' }))
    expect(json.images).toHaveLength(1)
    const image = json.images[0]
    const view = json.bufferViews[image.bufferView]
    const png = bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength)
    const decoded = decodePng(png)
    expect([...decoded.data.slice(0, 4)]).toEqual([0, 128, 255, 255])
    const texelLinear = [0, 128 / 255, 1].map((c) => {
      const s = c
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
    })
    const shadeA = texelLinear.map((v, i) => v * [0.5, 0.25, 0.125][i])
    const shadeB = texelLinear.map((v, i) => v * [1, 0.5, 0.25][i])
    expect(shadeA[1] / shadeB[1]).toBeCloseTo(0.5, 10)
    expect(shadeA[2] / shadeB[2]).toBeCloseTo(0.5, 10)
    const factorA = json.materials.find((m: any) => m.name === 'TintA').pbrMetallicRoughness.baseColorFactor
    const factorB = json.materials.find((m: any) => m.name === 'TintB').pbrMetallicRoughness.baseColorFactor
    expect(factorA.slice(0, 3)).toEqual([0.5, 0.25, 0.125])
    expect(factorB.slice(0, 3)).toEqual([1, 0.5, 0.25])
  })

  it('update-material color does not clear mapTint; solid faces use new color', async () => {
    const { EditorSession: Session } = await import('../editor/session')
    const { createLiveEditorApi } = await import('../scripting/liveEditorApi')
    const session = new Session(createProject({ id: 'p-upd', name: 'Upd' }))
    const api = createLiveEditorApi({ session })
    const result = await importGltf(gltfJson([tintA]), 'imp-tint-upd')
    const document = appendTo(session.document, result)
    expect(session.apply(() => document)).toBe(true)
    const record = session.document.materials!.find((m) => m.name === 'TintA')!
    const executed = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [{ type: 'update-material', materialId: record.id, color: [9, 9, 9, 255] }],
    })
    expect(executed.ok).toBe(true)
    const updated = session.document.materials!.find((m) => m.name === 'TintA')!
    expect(updated.color).toEqual([9, 9, 9, 255])
    expect(updated.mapTint).toEqual([0.5, 0.25, 0.125])
  })
})
