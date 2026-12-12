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
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb } from './exportGlb'

/**
 * B1 (lowpoly-modler-opi.1): GLB materials for faces bound to a named
 * MaterialRecord carry the authored name; distinct bindings stay
 * distinct; collisions allocate `#2`, `#3`… in first-use order.
 * Anonymous/dangling bindings keep derived-key fallback names.
 */

// --- Minimal canvas stubs (same shape as exportGlb.test.ts) for PNG encode ---

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data =
      data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data as ArrayLike<number>)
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
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected ${tag}`)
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

// --- GLB helpers ---

function parseGlbJson(buffer: ArrayBuffer): Record<string, any> {
  const view = new DataView(buffer)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  const jsonLen = view.getUint32(12, true)
  return JSON.parse(
    new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLen)).replace(/\0+$/u, ''),
  ) as Record<string, any>
}

function primitivesForNode(json: Record<string, any>, name: string): Record<string, any>[] {
  const node = (json.nodes as Record<string, any>[]).find((c) => c.name === name)
  expect(node, `node ${name}`).toBeDefined()
  return json.meshes[node!.mesh].primitives as Record<string, any>[]
}

function materialForNode(json: Record<string, any>, name: string): Record<string, any> {
  const primitives = primitivesForNode(json, name)
  expect(primitives).toHaveLength(1)
  return json.materials[primitives[0].material]
}

function boundBox(
  id: string,
  name: string,
  materialId: string | null,
  baseColor: Rgba = [200, 30, 30, 255],
): PartRecord {
  const base = createPrimitivePart({ id, name, kind: 'box', baseColor })
  return {
    ...base,
    mesh: {
      vertices: base.mesh.vertices,
      faces: base.mesh.faces.map((face) =>
        materialId === null ? face : { ...face, materialId },
      ),
    },
  }
}

const COLOR: Rgba = [200, 30, 30, 255]

describe('authored GLB material names (B1)', () => {
  it('Body/Trim same colour: exact authored names, distinct indices', async () => {
    const document = createProject({
      id: 'p-body-trim',
      name: 'Body Trim',
      parts: [boundBox('part-body', 'Body part', 'mat-body'), boundBox('part-trim', 'Trim part', 'mat-trim')],
      materials: [
        { id: 'mat-body', name: 'Body', color: COLOR },
        { id: 'mat-trim', name: 'Trim', color: COLOR },
      ],
    })
    const json = parseGlbJson(await exportProjectGlb(document))
    expect(json.materials).toHaveLength(2)
    expect(materialForNode(json, 'Body part').name).toBe('Body')
    expect(materialForNode(json, 'Trim part').name).toBe('Trim')
    const bodyIndex = primitivesForNode(json, 'Body part')[0].material
    const trimIndex = primitivesForNode(json, 'Trim part')[0].material
    expect(bodyIndex).not.toBe(trimIndex)
  })

  it('repeated binding across 3 parts shares one authored material', async () => {
    const document = createProject({
      id: 'p-repeat-bind',
      name: 'Repeat bind',
      parts: [
        boundBox('part-r0', 'Repeat 0', 'mat-paint'),
        boundBox('part-r1', 'Repeat 1', 'mat-paint'),
        boundBox('part-r2', 'Repeat 2', 'mat-paint'),
      ],
      materials: [{ id: 'mat-paint', name: 'Paint', color: COLOR }],
    })
    const json = parseGlbJson(await exportProjectGlb(document))
    expect(json.materials).toHaveLength(1)
    expect(json.materials[0].name).toBe('Paint')
    const indices = ['Repeat 0', 'Repeat 1', 'Repeat 2'].map(
      (name) => primitivesForNode(json, name)[0].material,
    )
    expect(new Set(indices).size).toBe(1)
  })

  it('duplicate display names allocate Paint then Paint#2 in part order', async () => {
    const document = createProject({
      id: 'p-dup-names',
      name: 'Dup names',
      parts: [boundBox('part-p0', 'Paint part 0', 'mat-p1'), boundBox('part-p1', 'Paint part 1', 'mat-p2')],
      materials: [
        { id: 'mat-p1', name: 'Paint', color: COLOR },
        { id: 'mat-p2', name: 'Paint', color: COLOR },
      ],
    })
    const json = parseGlbJson(await exportProjectGlb(document))
    expect(json.materials).toHaveLength(2)
    expect(materialForNode(json, 'Paint part 0').name).toBe('Paint')
    expect(materialForNode(json, 'Paint part 1').name).toBe('Paint#2')
  })

  it('same binding solid + textured variants get authored and authored#2', async () => {
    const textureId = 'texture-b1'
    const solid = boundBox('part-solid-bind', 'Solid bound', 'mat-flex')
    const mesh = createBoxMesh({ idPrefix: 'part-tex-bind' })
    const faces = mesh.faces.map((face) => {
      const mapped: MappedFace = {
        id: face.id,
        vertexIds: [...face.vertexIds],
        baseColor: face.baseColor,
        textureId,
        slot: 0,
        materialId: 'mat-flex',
        uvs: [
          { u: 0, v: 0 },
          { u: 1, v: 0 },
          { u: 1, v: 1 },
          { u: 0, v: 1 },
        ],
      }
      return mapped
    })
    const texBase = createPrimitivePart({
      id: 'part-tex-bind',
      name: 'Textured bound',
      kind: 'box',
      baseColor: COLOR,
    })
    const textured: PartRecord = {
      ...texBase,
      mesh: { vertices: mesh.vertices, faces },
    }
    const document = createProject({
      id: 'p-variants',
      name: 'Variants',
      parts: [solid, textured],
      materials: [{ id: 'mat-flex', name: 'Flex', color: COLOR }],
      textures: [
        {
          id: textureId,
          ownerPartId: 'part-tex-bind',
          width: 2,
          height: 2,
          pixels: new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 9, 9, 9, 255]),
        },
      ],
    })
    const json = parseGlbJson(await exportProjectGlb(document))
    expect(json.materials).toHaveLength(2)
    const solidMaterial = materialForNode(json, 'Solid bound')
    const texturedMaterial = materialForNode(json, 'Textured bound')
    expect(solidMaterial.name).toBe('Flex')
    expect(texturedMaterial.name).toBe('Flex#2')
    expect(texturedMaterial.pbrMetallicRoughness.baseColorTexture).toBeDefined()
    const factor = texturedMaterial.pbrMetallicRoughness.baseColorFactor ?? [1, 1, 1, 1]
    expect(factor.slice(0, 3)).toEqual([1, 1, 1])
  })

  it('anonymous faces keep derived-key fallback; dangling falls back too', async () => {
    const dangling: PartRecord = {
      ...boundBox('part-dangling', 'Dangling', 'mat-missing', [10, 20, 30, 255]),
    }
    const document = createProject({
      id: 'p-fallback',
      name: 'Fallback',
      parts: [boundBox('part-anon', 'Anon', null, [10, 20, 30, 255]), dangling],
      materials: [{ id: 'mat-other', name: 'Other', color: COLOR }],
    })
    const json = parseGlbJson(await exportProjectGlb(document))
    expect(json.materials).toHaveLength(1)
    expect(json.materials[0].name).toBe('solid:10,20,30,255')
    expect(materialForNode(json, 'Dangling')).toBe(json.materials[0])
  })

  it('demo: Roadliner_BodyPaint bound mapped part survives archive reopen with exact name', async () => {
    const textureId = 'texture-roadliner'
    const mesh = createBoxMesh({ idPrefix: 'part-roadliner' })
    const faces = mesh.faces.map((face) => {
      const mapped: MappedFace = {
        id: face.id,
        vertexIds: [...face.vertexIds],
        baseColor: face.baseColor,
        textureId,
        slot: 0,
        materialId: 'mat-roadliner',
        uvs: [
          { u: 0, v: 0 },
          { u: 1, v: 0 },
          { u: 1, v: 1 },
          { u: 0, v: 1 },
        ],
      }
      return mapped
    })
    const base = createPrimitivePart({
      id: 'part-roadliner',
      name: 'Roadliner body',
      kind: 'box',
      baseColor: COLOR,
    })
    const part: PartRecord = { ...base, mesh: { vertices: mesh.vertices, faces } }
    const document: ProjectDocument = createProject({
      id: 'p-roadliner',
      name: 'Roadliner',
      parts: [part],
      materials: [{ id: 'mat-roadliner', name: 'Roadliner_BodyPaint', color: COLOR }],
      textures: [
        {
          id: textureId,
          ownerPartId: 'part-roadliner',
          width: 2,
          height: 2,
          pixels: new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 9, 9, 9, 255]),
        },
      ],
    })

    const reopened = decodeProjectArchive(encodeProjectArchive(document))
    const json = parseGlbJson(await exportProjectGlb(reopened))
    const primitives = primitivesForNode(json, 'Roadliner body')
    expect(primitives).toHaveLength(1)
    expect(json.materials).toHaveLength(1)
    expect(json.materials[0].name).toBe('Roadliner_BodyPaint')
    expect(json.materials[0].pbrMetallicRoughness.baseColorTexture).toBeDefined()
  })
})
