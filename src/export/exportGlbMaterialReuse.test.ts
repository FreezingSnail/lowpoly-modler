import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createProject,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
} from '../editor/document'
import { createBoxMesh, createPrimitivePart } from '../editor/primitives'
import { captureSharedRig } from '../editor/sharedRig'
import type { DerivedMaterialInfo } from '../viewport/meshGeometry'
import {
  createAnimatedExportScene,
  createExportMaterialCache,
  exportMaterialKey,
  exportProjectGlb,
} from './exportGlb'

/**
 * E3 (lowpoly-modler-xrj.3): compatible materials are reused across parts
 * within one export build. Cache identity = effective appearance +
 * texture identity + sidedness + authored material binding (xrj.2 key).
 * Distinct bindings / sidedness / textures stay distinct materials.
 */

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

// --- GLB helpers ---

function parseGlbJson(buffer: ArrayBuffer): Record<string, any> {
  const view = new DataView(buffer)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  let offset = 12
  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    if (type === 0x4e4f534a) {
      return JSON.parse(
        new TextDecoder()
          .decode(new Uint8Array(buffer, offset + 8, length))
          .replace(/\0+$/u, ''),
      ) as Record<string, any>
    }
    offset += 8 + length
  }
  throw new Error('GLB missing JSON chunk')
}

function allPrimitives(json: Record<string, any>): Record<string, any>[] {
  return (json.meshes ?? []).flatMap(
    (mesh: Record<string, any>) => mesh.primitives as Record<string, any>[],
  )
}

function nodeTranslationX(node: Record<string, any>): number {
  if (Array.isArray(node.matrix)) return node.matrix[12] as number
  if (Array.isArray(node.translation)) return node.translation[0] as number
  if (typeof node.mesh === 'number') {
    // Carrier/body: compose ancestor translations is unnecessary here —
    // tests only compare distinctness of mesh node translations.
    return Number.NaN
  }
  return Number.NaN
}

function meshNodeFor(json: Record<string, any>, name: string): Record<string, any> {
  const node = (json.nodes as Record<string, any>[]).find((c) => c.name === name)
  expect(node, `node ${name}`).toBeDefined()
  return node!
}

function primitiveMaterialIndexFor(
  json: Record<string, any>,
  nodeName: string,
): number {
  const node = meshNodeFor(json, nodeName)
  const mesh = json.meshes[node.mesh]
  expect(mesh.primitives).toHaveLength(1)
  return mesh.primitives[0].material as number
}

function triangleCount(json: Record<string, any>): number {
  let total = 0
  for (const primitive of allPrimitives(json)) {
    const accessor =
      primitive.indices === undefined
        ? json.accessors[primitive.attributes.POSITION]
        : json.accessors[primitive.indices]
    total += accessor.count / 3
  }
  return total
}

const COLOR_A: Rgba = [200, 30, 30, 255]
const COLOR_B: Rgba = [30, 160, 30, 255]
const COLOR_C: Rgba = [30, 30, 200, 255]

function boxPart(
  index: number,
  color: Rgba,
  extra: Partial<PartRecord> = {},
): PartRecord {
  const base = createPrimitivePart({
    id: `part-reuse-${index}`,
    name: `Reuse part ${index}`,
    kind: 'box',
    baseColor: color,
    transform: {
      ...createIdentityTransform(),
      position: { x: index * 2, y: 0, z: 0 },
    },
  })
  return { ...base, ...extra }
}

function demoDocument(): ProjectDocument {
  const colors = [COLOR_A, COLOR_B, COLOR_A, COLOR_C, COLOR_B, COLOR_A, COLOR_C]
  return createProject({
    id: 'project-reuse-demo',
    name: 'Reuse demo',
    parts: colors.map((color, i) => boxPart(i, color)),
  })
}

describe('GLB material reuse across parts (E3)', () => {
  it('demo: 7 parts / 3 anonymous colours → 3 materials, 7 primitives, 84 triangles', async () => {
    const json = parseGlbJson(await exportProjectGlb(demoDocument()))

    expect(json.materials).toHaveLength(3)
    expect(allPrimitives(json)).toHaveLength(7)
    expect(triangleCount(json)).toBe(84)

    // Shared material indices per colour, distinct across colours.
    const indices = Array.from({ length: 7 }, (_, i) =>
      primitiveMaterialIndexFor(json, `Reuse part ${i}`),
    )
    expect(indices[0]).toBe(indices[2])
    expect(indices[0]).toBe(indices[5])
    expect(indices[1]).toBe(indices[4])
    expect(indices[3]).toBe(indices[6])
    expect(new Set([indices[0], indices[1], indices[3]]).size).toBe(3)

    // Independent nodes/transforms (no shared nodes between parts).
    const xs = Array.from({ length: 7 }, (_, i) =>
      nodeTranslationX(meshNodeFor(json, `Reuse part ${i}`)),
    )
    expect(new Set(xs).size).toBe(7)
    expect(json.nodes).toHaveLength(7)
  })

  it('keeps same-colour distinct named-material bindings as distinct materials', async () => {
    const color: Rgba = [200, 30, 30, 255]
    const withBinding = (index: number, materialId: string | null): PartRecord => {
      const base = boxPart(index, color)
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
    const document = createProject({
      id: 'project-named-reuse',
      name: 'Named reuse',
      parts: [withBinding(0, 'mat-a'), withBinding(1, 'mat-b'), withBinding(2, null)],
      materials: [
        { id: 'mat-a', name: 'A', color },
        { id: 'mat-b', name: 'B', color },
      ],
    })
    const json = parseGlbJson(await exportProjectGlb(document))

    expect(json.materials).toHaveLength(3)
    const idxA = primitiveMaterialIndexFor(json, 'Reuse part 0')
    const idxB = primitiveMaterialIndexFor(json, 'Reuse part 1')
    const idxNone = primitiveMaterialIndexFor(json, 'Reuse part 2')
    expect(new Set([idxA, idxB, idxNone]).size).toBe(3)
    const names = [idxA, idxB, idxNone].map((i) => json.materials[i].name as string)
    expect(new Set(names).size).toBe(3)
    // B1: bound parts carry authored names; unassigned keeps the fallback.
    expect(names).toEqual(['A', 'B', 'solid:200,30,30,255'])
  })

  it('keeps opposite sidedness with equal colour as distinct materials', async () => {
    const card = createPrimitivePart({
      id: 'part-card-reuse',
      name: 'Card reuse',
      kind: 'plane',
      baseColor: COLOR_A,
    })
    const box = boxPart(1, COLOR_A)
    const document = createProject({
      id: 'project-sidedness',
      name: 'Sidedness',
      parts: [card, box],
    })
    const json = parseGlbJson(await exportProjectGlb(document))

    const cardIndex = primitiveMaterialIndexFor(json, 'Card reuse')
    const boxIndex = primitiveMaterialIndexFor(json, 'Reuse part 1')
    expect(cardIndex).not.toBe(boxIndex)
    expect(json.materials).toHaveLength(2)
    expect(json.materials[cardIndex].doubleSided).toBe(true)
    expect(json.materials[boxIndex].doubleSided).toBeUndefined()
  })

  it('keys textured materials by texture identity across parts', async () => {
    const makeTexturedPart = (index: number, textureId: string): PartRecord => {
      const mesh = createBoxMesh({ idPrefix: `part-tex-reuse-${index}` })
      const faces = mesh.faces.map((face) => {
        if (!face.id.endsWith('-face-front')) return face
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
      const base = createPrimitivePart({
        id: `part-tex-reuse-${index}`,
        name: `Textured reuse ${index}`,
        kind: 'box',
        baseColor: COLOR_A,
      })
      return {
        ...base,
        id: `part-tex-reuse-${index}`,
        name: `Textured reuse ${index}`,
        mesh: { vertices: mesh.vertices, faces },
      }
    }
    const pixels = new Uint8Array([
      255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 9, 9, 9, 255,
    ])
    const document = createProject({
      id: 'project-textured-reuse',
      name: 'Textured reuse',
      parts: [makeTexturedPart(0, 'texture-r1'), makeTexturedPart(1, 'texture-r2')],
      textures: [
        { id: 'texture-r1', ownerPartId: 'part-tex-reuse-0', width: 2, height: 2, pixels },
        { id: 'texture-r2', ownerPartId: 'part-tex-reuse-1', width: 2, height: 2, pixels },
      ],
    })
    const json = parseGlbJson(await exportProjectGlb(document))

    // 2 textured buckets (distinct textureIds) + 1 shared solid bucket.
    expect(json.materials).toHaveLength(3)
    expect(json.textures).toHaveLength(2)
    expect(allPrimitives(json)).toHaveLength(4)

    const materialByName = (name: string) =>
      (json.materials as Record<string, any>[]).find((m) => m.name === name)!
    const tex1 = materialByName('texture:texture-r1')
    const tex2 = materialByName('texture:texture-r2')
    expect(tex1).not.toBe(tex2)
    expect(tex1.pbrMetallicRoughness.baseColorTexture.index).not.toBe(
      tex2.pbrMetallicRoughness.baseColorTexture.index,
    )
    // Both parts' solid primitives share one material index.
    const solidIndices = allPrimitives(json)
      .filter((p) => json.materials[p.material].name.startsWith('solid:'))
      .map((p) => p.material)
    expect(solidIndices).toHaveLength(2)
    expect(solidIndices[0]).toBe(solidIndices[1])
  })

  it('re-exports edited colours without stale cache reuse', async () => {
    const part = boxPart(0, COLOR_A)
    const document = createProject({
      id: 'project-edit-reuse',
      name: 'Edit reuse',
      parts: [part],
    })

    const srgbToLinear = (byte: number): number => {
      const c = byte / 255
      return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
    }
    const factorOf = (json: Record<string, any>): number[] =>
      json.materials[0].pbrMetallicRoughness.baseColorFactor as number[]

    const first = parseGlbJson(await exportProjectGlb(document))
    expect(first.materials).toHaveLength(1)
    expect(Math.abs(factorOf(first)[0] - srgbToLinear(COLOR_A[0]))).toBeLessThanOrEqual(1e-6)

    const edited: PartRecord = {
      ...part,
      mesh: {
        vertices: part.mesh.vertices,
        faces: part.mesh.faces.map((face) => ({ ...face, baseColor: COLOR_B as Rgba })),
      },
    }
    const second = parseGlbJson(
      await exportProjectGlb({ ...document, parts: [edited] }),
    )
    expect(second.materials).toHaveLength(1)
    expect(Math.abs(factorOf(second)[0] - srgbToLinear(COLOR_B[0]))).toBeLessThanOrEqual(1e-6)
    expect(Math.abs(factorOf(second)[0] - factorOf(first)[0])).toBeGreaterThan(0.1)
  })

  it('disposes each cached material exactly once per export', async () => {
    const original = THREE.MeshStandardMaterial.prototype.dispose
    const disposed = new Set<THREE.MeshStandardMaterial>()
    let calls = 0
    THREE.MeshStandardMaterial.prototype.dispose = function (this: THREE.MeshStandardMaterial) {
      calls += 1
      disposed.add(this)
      return original.call(this)
    }
    try {
      const json = parseGlbJson(await exportProjectGlb(demoDocument()))
      expect(json.materials).toHaveLength(3)
      // 3 cached materials, each disposed exactly once.
      expect(disposed.size).toBe(3)
      expect(calls).toBe(3)
    } finally {
      THREE.MeshStandardMaterial.prototype.dispose = original
    }
  })

  it('shares material instances across parts in the animated export scene', () => {
    const document = createProject({
      id: 'project-animated-reuse',
      name: 'Animated reuse',
      parts: [boxPart(0, COLOR_A), boxPart(1, COLOR_A), boxPart(2, COLOR_B)],
    })
    const built = createAnimatedExportScene(document, [])
    try {
      const meshes: THREE.Mesh[] = []
      built.scene.traverse((object) => {
        if (object.type === 'Mesh') meshes.push(object as THREE.Mesh)
      })
      expect(meshes).toHaveLength(3)
      const allMaterials = meshes.flatMap((mesh) =>
        Array.isArray(mesh.material) ? mesh.material : [mesh.material],
      )
      // 2 unique cached instances for 3 meshes (A shared, B distinct).
      expect(new Set(allMaterials).size).toBe(2)
      const [first, second, third] = meshes.map(
        (mesh) => (mesh.material as THREE.Material[])[0],
      )
      expect(first).toBe(second)
      expect(first).not.toBe(third)
    } finally {
      built.dispose()
    }
  })

  it('shares materials between rig-carrier and regular parts', async () => {
    const group = createGroup({
      id: 'group-rig-reuse',
      name: 'Rig root',
      transform: createIdentityTransform(),
    })
    const inRig = { ...boxPart(0, COLOR_A), parentGroupId: group.id }
    const regular = boxPart(1, COLOR_A)
    const base = createProject({
      id: 'project-rig-reuse',
      name: 'Rig reuse',
      groups: [group],
      parts: [inRig, regular],
    })
    const document = captureSharedRig(base, group.id, 'car')
    const json = parseGlbJson(await exportProjectGlb(document))

    expect(json.materials).toHaveLength(1)
    expect(allPrimitives(json)).toHaveLength(2)
    const indices = allPrimitives(json).map((p) => p.material)
    expect(indices[0]).toBe(indices[1])
  })
})

describe('createExportMaterialCache', () => {
  const info = (overrides: Partial<DerivedMaterialInfo> = {}): DerivedMaterialInfo => ({
    key: 'solid:1,2,3,255',
    baseColor: [1, 2, 3, 255],
    textureId: null,
    slot: null,
    twoSided: false,
    materialId: null,
    ...overrides,
    unlit: overrides.unlit ?? false,
    emissive: overrides.emissive ?? null,
    mapTint: overrides.mapTint ?? null,
    alphaMode: overrides.alphaMode ?? null,
    alphaCutoff: overrides.alphaCutoff,
    metallic: overrides.metallic ?? 0,
    roughness: overrides.roughness ?? 1,
    emissiveStrength: overrides.emissiveStrength ?? 1,
  })
  const noTexture = (): null => null

  it('pins the shared key format', () => {
    expect(exportMaterialKey('solid:1,2,3,255', false, '')).toBe('solid:1,2,3,255|front|')
    expect(exportMaterialKey('solid:1,2,3,255', true, 'material:a')).toBe(
      'solid:1,2,3,255|two-sided|material:a',
    )
  })

  it('returns the same instance for equal keys and tracks ownership once', () => {
    const cache = createExportMaterialCache()
    const key = exportMaterialKey('solid:1,2,3,255', false, '')
    const first = cache.getOrCreate(key, info(), '', noTexture)
    const second = cache.getOrCreate(key, info(), '', noTexture)
    expect(second).toBe(first)
    expect(cache.materials).toEqual([first])
    cache.dispose()
  })

  it('separates distinct bindings and sidedness for equal appearance', () => {
    const cache = createExportMaterialCache([
      { id: 'a', name: 'Alpha', color: [1, 2, 3, 255] },
      { id: 'b', name: 'Beta', color: [1, 2, 3, 255] },
    ])
    const unassigned = cache.getOrCreate(
      exportMaterialKey(info().key, false, ''),
      info(),
      '',
      noTexture,
    )
    const boundA = cache.getOrCreate(
      exportMaterialKey(info().key, false, 'material:a'),
      info(),
      'material:a',
      noTexture,
    )
    const boundB = cache.getOrCreate(
      exportMaterialKey(info().key, false, 'material:b'),
      info(),
      'material:b',
      noTexture,
    )
    const twoSided = cache.getOrCreate(
      exportMaterialKey(info().key, true, ''),
      info({ key: 'solid:1,2,3,255:two-sided', twoSided: true }),
      '',
      noTexture,
    )
    expect(new Set([unassigned, boundA, boundB, twoSided]).size).toBe(4)
    expect(unassigned.name).toBe('solid:1,2,3,255')
    // B1: bound keys take authored record names (no @binding suffixes).
    expect(boundA.name).toBe('Alpha')
    expect(boundB.name).toBe('Beta')
    expect(twoSided.side).toBe(THREE.DoubleSide)
    expect(unassigned.side).toBe(THREE.FrontSide)
    cache.dispose()
  })

  it('disposes each owned material exactly once', () => {
    const cache = createExportMaterialCache()
    const a = cache.getOrCreate(exportMaterialKey('solid:1,1,1,255', false, ''), info({ key: 'solid:1,1,1,255', baseColor: [1, 1, 1, 255] }), '', noTexture)
    const b = cache.getOrCreate(exportMaterialKey('solid:2,2,2,255', false, ''), info({ key: 'solid:2,2,2,255', baseColor: [2, 2, 2, 255] }), '', noTexture)
    const spyA = vi.spyOn(a, 'dispose')
    const spyB = vi.spyOn(b, 'dispose')
    cache.dispose()
    cache.dispose()
    expect(spyA).toHaveBeenCalledTimes(1)
    expect(spyB).toHaveBeenCalledTimes(1)
  })

  it('never shares instances across cache instances (per-build lifetime)', () => {
    const key = exportMaterialKey('solid:1,2,3,255', false, '')
    const first = createExportMaterialCache().getOrCreate(key, info(), '', noTexture)
    const second = createExportMaterialCache().getOrCreate(key, info(), '', noTexture)
    expect(second).not.toBe(first)
  })
})
