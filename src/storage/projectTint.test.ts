import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import { createPrimitivePart } from '../editor/primitives'
import {
  createProject,
  type PartRecord,
  type ProjectDocument,
} from '../editor/document'
import {
  parseProjectManifest,
  serializeProjectManifest,
  validateProjectManifest,
} from './projectManifest'
import { decodeProjectArchive, encodeProjectArchive } from './projectArchive'
import { exportProjectGlb } from '../export/exportGlb'

/**
 * M3 archive v10 + baked-archive identity: tinted docs emit v10 only
 * when a non-identity mapTint is present; pre-M3 baked documents
 * (tinted pixels, no fields) load at identity tint unchanged.
 */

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
beforeAll(() => {
  vi.stubGlobal('document', { createElement: () => new TestCanvas() })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('self', globalThis)
})
afterAll(() => {
  vi.unstubAllGlobals()
})

const COLOR = [154, 109, 72, 255] as [number, number, number, number]

function tintedDocument(): ProjectDocument {
  const base = createPrimitivePart({ id: 'p1', name: 'Panel', kind: 'box', baseColor: COLOR })
  const part: PartRecord = {
    ...base,
    mesh: {
      vertices: base.mesh.vertices,
      faces: base.mesh.faces.map((face, i) =>
        i === 0
          ? { ...face, materialId: 'mat-tint' }
          : i === 1
            ? { ...face, mapTint: [0.5, 0.25, 0.125] as [number, number, number] }
            : face,
      ),
    },
  }
  return createProject({
    id: 'ptint',
    name: 'Tint',
    parts: [part],
    materials: [{ id: 'mat-tint', name: 'Tinted', color: COLOR, mapTint: [0.5, 0.25, 0.125] }],
  })
}

describe('mapTint archive v10', () => {
  it('round-trips record + face tints exactly at v10', () => {
    const document = tintedDocument()
    expect(serializeProjectManifest(document).formatVersion).toBe(10)
    const reopened = decodeProjectArchive(encodeProjectArchive(document))
    expect(reopened.materials).toEqual(document.materials)
    const faces = reopened.parts[0].mesh.faces
    expect(faces[0].mapTint).toBeUndefined()
    expect(faces[1].mapTint).toEqual([0.5, 0.25, 0.125])
    expect(faces[2].mapTint).toBeUndefined()
  })

  it('tint-free document encodes ≤9 with no mapTint keys', () => {
    const manifest = serializeProjectManifest(
      createProject({
        id: 'pplain2',
        name: 'Plain',
        parts: [createPrimitivePart({ id: 'p2', name: 'P2', kind: 'box', baseColor: COLOR })],
      }),
    )
    expect(manifest.formatVersion).toBeLessThan(10)
    expect(JSON.stringify(manifest)).not.toContain('"mapTint"')
  })

  it('rejects mapTint fields in a formatVersion 9 manifest', () => {
    const manifest = serializeProjectManifest(tintedDocument()) as unknown as Record<string, any>
    manifest.formatVersion = 9
    expect(validateProjectManifest(manifest).some((i) => i.path.includes('mapTint'))).toBe(true)

    const recordOnly = serializeProjectManifest(tintedDocument()) as unknown as Record<string, any>
    recordOnly.formatVersion = 9
    for (const part of recordOnly.parts) {
      for (const face of part.mesh.faces) delete face.mapTint
    }
    expect(validateProjectManifest(recordOnly).some((i) => i.path.includes('mapTint'))).toBe(true)
  })

  it('pre-M3 baked-style document loads at identity tint, pixels unchanged, export factor white', async () => {
    // Old-style: shared-looking texture whose pixels were tint-baked at
    // import time, faces mapped with no mapTint fields anywhere.
    const bakedPixels = new Uint8Array([128, 64, 32, 255])
    const base = createPrimitivePart({ id: 'pold', name: 'Old', kind: 'box', baseColor: COLOR })
    const part: PartRecord = {
      ...base,
      mesh: {
        vertices: base.mesh.vertices,
        faces: base.mesh.faces.map((face) => ({
          ...face,
          textureId: 'texture-old',
          slot: 0,
          uvs: [
            { u: 0, v: 0 },
            { u: 1, v: 0 },
            { u: 1, v: 1 },
            { u: 0, v: 1 },
          ],
        })),
      },
    }
    const document = createProject({
      id: 'pold-doc',
      name: 'Old baked',
      parts: [part],
      textures: [{
        id: 'texture-old',
        ownerPartId: 'pold',
        width: 1,
        height: 1,
        pixels: bakedPixels,
        kind: 'imported',
        source: { name: 'old.png', uri: 'old.png', mimeType: 'image/png', width: 1, height: 1, wrap: 'clamp' },
      }],
    })
    const reopened = decodeProjectArchive(encodeProjectArchive(document))
    expect([...reopened.textures[0].pixels]).toEqual([128, 64, 32, 255])
    expect(reopened.parts[0].mesh.faces.every((f) => f.mapTint === undefined)).toBe(true)
    expect(serializeProjectManifest(reopened).formatVersion).toBeLessThan(10)

    const buffer = await exportProjectGlb(reopened, { mode: 'model-only' })
    const view = new DataView(buffer)
    const jsonLen = view.getUint32(12, true)
    const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLen)).replace(/\0+$/u, ''))
    expect(json.materials[0].pbrMetallicRoughness.baseColorFactor).toBeUndefined()
    expect(json.materials[0].pbrMetallicRoughness.baseColorTexture).toBeDefined()
  })

  it('v9-style manifest without tint fields loads (parsed defaults)', () => {
    const manifest = serializeProjectManifest(
      createProject({
        id: 'pv9',
        name: 'V9',
        parts: [createPrimitivePart({ id: 'pv', name: 'PV', kind: 'box', baseColor: COLOR })],
      }),
    )
    const parsed = parseProjectManifest(manifest, () => new Uint8Array(0))
    expect(parsed.parts[0].mesh.faces.every((f) => f.mapTint === undefined)).toBe(true)
  })
})
