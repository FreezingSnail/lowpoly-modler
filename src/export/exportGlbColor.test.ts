import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createProject,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
} from '../editor/document'
import { createBoxMesh, createPrimitivePart } from '../editor/primitives'
import { exportProjectGlb } from './exportGlb'

/**
 * Solid-colour GLB export conversion (E1 / lowpoly-modler-xrj.1).
 *
 * Document colours are sRGB bytes; glTF `baseColorFactor` is linear. The
 * viewport converts bytes once via `Color.setRGB(..., SRGBColorSpace)`
 * (sceneObjects.ts); export must apply that same single conversion.
 *
 * Regression: solid swatch #9a6d48 previously exported with its sRGB byte
 * ratios written as the linear factor, so reading the factor back as sRGB
 * gave #ccaf91 instead of #9a6d48.
 */

// --- Independent sRGB <-> linear formulas (not shared with implementation) ---

function srgbByteToLinear(byte: number): number {
  const c = byte / 255
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
}

function linearToSrgbByte(linear: number): number {
  const c = Math.min(1, Math.max(0, linear))
  const srgb =
    c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055
  return Math.round(srgb * 255)
}

function expectedLinearFactor(color: Rgba): [number, number, number, number] {
  return [
    srgbByteToLinear(color[0]),
    srgbByteToLinear(color[1]),
    srgbByteToLinear(color[2]),
    color[3] / 255,
  ]
}

function decodedSrgbBytes(factor: readonly number[]): [number, number, number] {
  return [
    linearToSrgbByte(factor[0]),
    linearToSrgbByte(factor[1]),
    linearToSrgbByte(factor[2]),
  ]
}

function toHex(bytes: readonly [number, number, number]): string {
  return (
    '#' +
    bytes.map((b) => b.toString(16).padStart(2, '0')).join('')
  )
}

// --- Minimal canvas stubs (same shape as exportGlb.test.ts) for PNG encode ---

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number

  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data =
      data instanceof Uint8ClampedArray
        ? data
        : new Uint8ClampedArray(data as ArrayLike<number>)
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
    if (this.image === null) {
      throw new Error('test canvas has no image data')
    }
    return encodePng({
      width: this.image.width,
      height: this.image.height,
      data: this.image.data,
      channels: 4,
      depth: 8,
    })
  }
}

class TestCanvas {
  width = 1
  height = 1
  private readonly context = new TestCanvasContext()

  getContext(): TestCanvasContext {
    return this.context
  }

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
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') {
        throw new Error(`unexpected test DOM element "${tag}"`)
      }
      return new TestCanvas()
    },
  })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
})

afterAll(() => {
  vi.unstubAllGlobals()
})

// --- GLB parsing helpers ---

interface GlbJson {
  materials?: Array<Record<string, any>>
  [key: string]: any
}

function parseGlbJson(buffer: ArrayBuffer): GlbJson {
  const view = new DataView(buffer)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  expect(view.getUint32(4, true)).toBe(2)
  let offset = 12
  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const start = offset + 8
    if (type === 0x4e4f534a) {
      const text = new TextDecoder()
        .decode(new Uint8Array(buffer, start, length))
        .replace(/\0+$/u, '')
      return JSON.parse(text) as GlbJson
    }
    offset = start + length
  }
  throw new Error('GLB is missing its JSON chunk')
}

/** glTF default factor is [1,1,1,1]; GLTFExporter omits that exact value. */
function factorOf(material: Record<string, any>): number[] {
  return (material.pbrMetallicRoughness?.baseColorFactor ??
    [1, 1, 1, 1]) as number[]
}

function materialByName(json: GlbJson, name: string): Record<string, any> {
  const material = (json.materials ?? []).find((m) => m.name === name)
  if (material === undefined) {
    throw new Error(
      `missing material "${name}"; have ${JSON.stringify((json.materials ?? []).map((m) => m.name))}`,
    )
  }
  return material
}

function solidBoxPart(id: string, name: string, baseColor: Rgba): PartRecord {
  return createPrimitivePart({ id, name, kind: 'box', baseColor })
}

function expectSolidFactor(
  json: GlbJson,
  materialName: string,
  color: Rgba,
): void {
  const factor = factorOf(materialByName(json, materialName))
  const expected = expectedLinearFactor(color)
  for (let channel = 0; channel < 3; channel += 1) {
    expect(
      Math.abs(factor[channel] - expected[channel]),
      `channel ${channel} factor ${factor[channel]} vs linear ${expected[channel]}`,
    ).toBeLessThanOrEqual(1e-6)
  }
  // Alpha is linear passthrough: byte/255 exactly.
  expect(Math.abs(factor[3] - expected[3])).toBeLessThanOrEqual(1e-12)
  const decoded = decodedSrgbBytes(factor)
  for (let channel = 0; channel < 3; channel += 1) {
    expect(Math.abs(decoded[channel] - color[channel])).toBeLessThanOrEqual(1)
  }
}

const SWATCH: Rgba = [0x9a, 0x6d, 0x48, 255] // #9a6d48
const SWATCH_MATERIAL = 'solid:154,109,72,255'

describe('solid GLB colour conversion (E1)', () => {
  it('exports #9a6d48 swatch as linear factor (regression: was #ccaf91)', async () => {
    const document = createProject({
      id: 'project-swatch',
      name: 'Swatch',
      parts: [solidBoxPart('part-swatch', 'Chair swatch', SWATCH)],
    })
    const json = parseGlbJson(await exportProjectGlb(document))

    expectSolidFactor(json, SWATCH_MATERIAL, SWATCH)

    const factor = factorOf(materialByName(json, SWATCH_MATERIAL))
    // Demo assert: reloaded swatch bytes are #9a6d48, previously #ccaf91.
    expect(toHex(decodedSrgbBytes(factor))).toBe('#9a6d48')
  })

  it('exports middle gray (128) as linear factor', async () => {
    const document = createProject({
      id: 'project-gray',
      name: 'Gray',
      parts: [solidBoxPart('part-gray', 'Gray box', [128, 128, 128, 255])],
    })
    const json = parseGlbJson(await exportProjectGlb(document))
    expectSolidFactor(json, 'solid:128,128,128,255', [128, 128, 128, 255])
  })

  it('covers channel extremes 0 and 255', async () => {
    const document = createProject({
      id: 'project-extremes',
      name: 'Extremes',
      parts: [
        solidBoxPart('part-extreme', 'Extreme box', [0, 255, 0, 255]),
        solidBoxPart('part-white', 'White box', [255, 255, 255, 255]),
        solidBoxPart('part-black', 'Black box', [0, 0, 0, 255]),
      ],
    })
    const json = parseGlbJson(await exportProjectGlb(document))

    expectSolidFactor(json, 'solid:0,255,0,255', [0, 255, 0, 255])
    // Pure white is the glTF default factor; exporter may omit it.
    expectSolidFactor(json, 'solid:255,255,255,255', [255, 255, 255, 255])
    expectSolidFactor(json, 'solid:0,0,0,255', [0, 0, 0, 255])

    const extreme = factorOf(materialByName(json, 'solid:0,255,0,255'))
    expect(extreme[0]).toBe(0)
    expect(extreme[1]).toBe(1)
  })

  it('passes partial alpha through linearly (byte/255) with converted RGB', async () => {
    const color: Rgba = [154, 109, 72, 128]
    const document = createProject({
      id: 'project-alpha',
      name: 'Alpha',
      parts: [solidBoxPart('part-alpha', 'Alpha box', color)],
    })
    const json = parseGlbJson(await exportProjectGlb(document))

    expectSolidFactor(json, 'solid:154,109,72,128', color)
    const factor = factorOf(materialByName(json, 'solid:154,109,72,128'))
    expect(factor[3]).toBe(128 / 255)
  })

  it('keeps textured (PNG) material factor RGB white', async () => {
    const textureId = 'texture-color-test'
    const mesh = createBoxMesh({ idPrefix: 'part-painted-color' })
    const faces = mesh.faces.map((face) => {
      if (!face.id.endsWith('-face-front')) {
        return face
      }
      const mapped: MappedFace = {
        id: face.id,
        vertexIds: [...face.vertexIds],
        baseColor: face.baseColor,
        textureId,
        slot: 0,
        uvs: [
          { u: 0, v: 0 },
          { u: 1, v: 0 },
          { u: 1, v: 1 },
          { u: 0, v: 1 },
        ],
      }
      return mapped
    })
    const part = createPrimitivePart({
      id: 'part-painted-color',
      name: 'Painted color box',
      kind: 'box',
    })
    const paintedPart: PartRecord = {
      ...part,
      mesh: { vertices: mesh.vertices, faces },
    }
    const document: ProjectDocument = createProject({
      id: 'project-textured',
      name: 'Textured',
      parts: [paintedPart],
      textures: [
        {
          id: textureId,
          ownerPartId: paintedPart.id,
          width: 2,
          height: 2,
          pixels: new Uint8Array([
            255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 9, 9, 9, 255,
          ]),
        },
      ],
    })
    const json = parseGlbJson(await exportProjectGlb(document))

    const material = materialByName(json, `texture:${textureId}`)
    expect(material.pbrMetallicRoughness?.baseColorTexture).toBeDefined()
    const factor = factorOf(material)
    expect(factor[0]).toBe(1)
    expect(factor[1]).toBe(1)
    expect(factor[2]).toBe(1)
    expect(factor[3]).toBe(1)
  })

  it('exports named-material solid faces with converted colour', async () => {
    const base = solidBoxPart('part-named', 'Named box', [0, 0, 255, 255])
    const part: PartRecord = {
      ...base,
      mesh: {
        vertices: base.mesh.vertices,
        faces: base.mesh.faces.map((face) => ({
          ...face,
          materialId: 'mat-swatch',
        })),
      },
    }
    const document = createProject({
      id: 'project-named',
      name: 'Named',
      parts: [part],
      materials: [{ id: 'mat-swatch', name: 'Swatch', color: SWATCH }],
    })
    const json = parseGlbJson(await exportProjectGlb(document))

    // Named material wins over the face baseColor ([0,0,255,255]) and goes
    // through the same solid conversion in createExportMaterial. B1: the
    // exported material carries the authored name instead of the derived key.
    expectSolidFactor(json, 'Swatch', SWATCH)
    const factor = factorOf(materialByName(json, 'Swatch'))
    expect(toHex(decodedSrgbBytes(factor))).toBe('#9a6d48')
  })
})
