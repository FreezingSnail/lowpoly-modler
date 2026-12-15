import { readFileSync } from 'node:fs'
import {
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  Mesh,
  MeshStandardMaterial,
} from 'three'
import { encode as encodePng } from 'fast-png'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  createProject,
  type GroupRecord,
  type MappedFace,
  type Mesh as DocumentMesh,
  type PartRecord,
  type ProjectDocument,
  type TextureNormalMap,
  type TextureRecord,
} from '../editor/document'
import { createBoxMesh, createPrimitivePart } from '../editor/primitives'
import { mirrorPart } from '../editor/copyPart'
import { assignNormalMap } from '../paint/normalMap'
import { createHeightMap, withHeightPixels } from '../paint/heightMap'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { serializeProjectManifest } from '../storage/projectManifest'
import { exportProjectGlb } from '../export/exportGlb'
import type {
  GltfImportFile,
  GltfSourceImageMetadata,
  GltfSourceMaterialMetadata,
  GltfSourceMetadata,
} from './gltfImport'
import { convertGltfScene } from './gltfScene'
import { importGltfMaterials } from './gltfMaterials'
import { importModelFiles } from './modelImport'

/**
 * 7t3.7: supported glTF normal bindings survive import joined to their
 * base-colour page; unsupported bindings warn once, targeted by material,
 * and are skipped — never attached to misaligned UVs. Synthetic fixtures
 * only (embedded bufferView PNGs, companion PNGs, corrupt bytes).
 */

// --- canvas stubs (exporter) + loader stubs (importer), as in peer suites ---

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
  toBlob(cb: (blob: Blob | null) => void): void {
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
class TestProgressEvent {
  readonly type: string
  readonly lengthComputable: boolean
  readonly loaded: number
  readonly total: number
  constructor(type: string, init: { lengthComputable?: boolean; loaded?: number; total?: number } = {}) {
    this.type = type
    this.lengthComputable = init.lengthComputable ?? false
    this.loaded = init.loaded ?? 0
    this.total = init.total ?? 0
  }
}

beforeAll(() => {
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('ProgressEvent', TestProgressEvent)
  vi.stubGlobal('createImageBitmap', async () => ({ width: 2, height: 2, close: () => {} }))
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected ${tag}`)
      return new TestCanvas()
    },
  })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
})
afterAll(() => vi.unstubAllGlobals())

// --- synthetic images ---

function rgbaPng(width: number, height: number, seed: number): Uint8Array {
  const data = new Uint8Array(width * height * 4)
  for (let i = 0; i < data.length; i += 1) data[i] = (seed + i * 37) & 0xff
  for (let p = 3; p < data.length; p += 4) data[p] = 255
  return encodePng({ width, height, data, channels: 4, depth: 8 })
}

function rgbNormalPng(width: number, height: number, tilt: number): Uint8Array {
  const data = new Uint8Array(width * height * 3)
  for (let p = 0; p < width * height; p += 1) {
    data[p * 3] = (128 + tilt + p) & 0xff
    data[p * 3 + 1] = (128 - tilt + p * 2) & 0xff
    data[p * 3 + 2] = 255
  }
  return encodePng({ width, height, data, channels: 3, depth: 8 })
}

function greyPng(width: number, height: number): Uint8Array {
  return encodePng({
    width,
    height,
    data: new Uint8Array(width * height).fill(128),
    channels: 1,
    depth: 8,
  })
}

interface ImageSpec {
  name: string
  uri: string | null
  width: number
  height: number
  bytes: Uint8Array
  mimeType?: string
}

function imageMeta(spec: ImageSpec, index: number): GltfSourceImageMetadata {
  return {
    index,
    name: spec.name,
    uri: spec.uri,
    mimeType: spec.mimeType ?? 'image/png',
    width: spec.width,
    height: spec.height,
    source: spec.uri === null ? 'buffer-view' : 'file',
    bytes: spec.bytes,
  }
}

interface NormalSpec {
  imageIndex: number
  image: GltfSourceImageMetadata
  scale?: number
  texCoord?: number
  baseTexCoord?: number
  normalTransform?: boolean
  baseTransform?: boolean
}

function materialMeta(
  index: number,
  name: string,
  baseImageIndex: number | null,
  normal?: NormalSpec,
  extra: Partial<GltfSourceMaterialMetadata> = {},
): GltfSourceMaterialMetadata {
  const slots = [
    ...(baseImageIndex === null ? [] : ['baseColor']),
    ...(normal === undefined ? [] : ['normal']),
  ]
  return {
    index,
    name,
    authoredName: name,
    baseColorFactor: [1, 1, 1, 1],
    baseColorTextureIndex: baseImageIndex,
    baseColorImageIndex: baseImageIndex,
    baseColorImageUri: null,
    alphaMode: 'OPAQUE',
    alphaModeExplicit: false,
    alphaCutoffExplicit: false,
    alphaCutoff: 0.5,
    emissiveFactor: null,
    emissiveStrength: 1,
    doubleSided: false,
    unlit: false,
    metallicFactor: 1,
    roughnessFactor: 1,
    textureSlots: slots,
    ...(normal === undefined
      ? {}
      : {
          normalTextureIndex: normal.imageIndex,
          normalImageIndex: normal.imageIndex,
          normalImage: normal.image,
          normalScale: normal.scale ?? 1,
          normalScaleExplicit: normal.scale !== undefined,
          baseColorTexCoord: normal.baseTexCoord ?? 0,
          normalTexCoord: normal.texCoord ?? 0,
          normalHasTextureTransform: normal.normalTransform ?? false,
          baseColorHasTextureTransform: normal.baseTransform ?? false,
        }),
    ...extra,
  }
}

function metadataFor(
  images: readonly GltfSourceImageMetadata[],
  materials: readonly GltfSourceMaterialMetadata[],
): GltfSourceMetadata {
  return {
    fileName: 'normal-fixture.gltf',
    format: 'gltf',
    assetVersion: '2.0',
    generator: 'lowpoly-modler test',
    defaultScene: 0,
    sceneCount: 1,
    nodeCount: materials.length,
    meshCount: materials.length,
    materialCount: materials.length,
    vertexCount: materials.length * 3,
    triangleCount: materials.length,
    materials,
    images,
    buffers: [],
  }
}

function triangleMesh(name: string, materialName: string, withUv = true): Mesh {
  const geometry = new BufferGeometry()
  geometry.setAttribute(
    'position',
    new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3),
  )
  if (withUv) {
    geometry.setAttribute('uv', new Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2))
  }
  geometry.setIndex([0, 1, 2])
  const mesh = new Mesh(geometry, new MeshStandardMaterial({ name: materialName }))
  mesh.name = name
  return mesh
}

async function importScene(
  scene: Group,
  metadata: GltfSourceMetadata,
  idPrefix: string,
) {
  const converted = convertGltfScene({ scene, metadata }, { idPrefix })
  if (!converted.ok) {
    throw new Error(converted.errors.map((e) => e.message).join('; '))
  }
  return importGltfMaterials(converted.scene, { idPrefix })
}

function sceneWith(...meshes: Mesh[]): Group {
  const scene = new Group()
  scene.name = 'Scene'
  for (const mesh of meshes) scene.add(mesh)
  return scene
}

const COLOR = { name: 'color.png', uri: null, width: 2, height: 2, bytes: rgbaPng(2, 2, 7) }
const NORMAL_A = { name: 'normal-a.png', uri: null, width: 2, height: 2, bytes: rgbNormalPng(2, 2, 40) }
const NORMAL_B = { name: 'normal-b.png', uri: null, width: 2, height: 2, bytes: rgbNormalPng(2, 2, -60) }

function normalOf(texture: TextureRecord): TextureNormalMap {
  if (texture.normalMap === undefined) {
    throw new Error(`texture ${texture.id} has no normalMap`)
  }
  return texture.normalMap
}

// --- materials-level retention ---

describe('importGltfMaterials normal retention (7t3.7)', () => {
  it('retains an embedded bufferView normal PNG with its scale', async () => {
    const color = imageMeta(COLOR, 0)
    const normal = imageMeta(NORMAL_A, 1)
    const metadata = metadataFor([color, normal], [
      materialMeta(0, 'Panel', 0, { imageIndex: 1, image: normal, scale: 1.75 }),
    ])
    const result = await importScene(sceneWith(triangleMesh('Panel', 'Panel')), metadata, 'imp-embedded')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.textures).toHaveLength(1)
    const texture = result.textures[0]
    expect(texture.source?.uri).toBeNull()
    const layer = normalOf(texture)
    expect(layer.kind).toBe('png')
    expect(layer.strength).toBeCloseTo(1.75, 6)
    expect(layer.width).toBe(2)
    expect(layer.height).toBe(2)
    expect([...layer.sourceBytes]).toEqual([...NORMAL_A.bytes])
    expect(result.parts[0].mesh.faces[0].textureId).toBe(texture.id)
    expect(result.warnings).toEqual([])
    expect(result.stats.normalTextureCount).toBe(1)
    expect(result.stats.normalOnlyTextureCount).toBe(0)
  })

  it('retains a companion PNG normal on its colour page', async () => {
    const color = imageMeta({ ...COLOR, uri: 'color.png' }, 0)
    const normal = imageMeta({ ...NORMAL_A, uri: 'normal-a.png' }, 1)
    const metadata = metadataFor([color, normal], [
      materialMeta(0, 'Panel', 0, { imageIndex: 1, image: normal, scale: 0.5 }),
    ])
    const result = await importScene(sceneWith(triangleMesh('Panel', 'Panel')), metadata, 'imp-companion')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.textures).toHaveLength(1)
    expect(normalOf(result.textures[0]).strength).toBeCloseTo(0.5, 6)
    expect(result.warnings).toEqual([])
  })

  it('splits shared colour with divergent normals into distinct pages', async () => {
    const color = imageMeta(COLOR, 0)
    const normalA = imageMeta(NORMAL_A, 1)
    const normalB = imageMeta(NORMAL_B, 2)
    const metadata = metadataFor([color, normalA, normalB], [
      materialMeta(0, 'First', 0, { imageIndex: 1, image: normalA, scale: 1 }),
      materialMeta(1, 'Second', 0, { imageIndex: 2, image: normalB, scale: 1 }),
      materialMeta(2, 'Third', 0, { imageIndex: 1, image: normalA, scale: 2.5 }),
      materialMeta(3, 'PlainTwin', 0),
    ])
    const scene = sceneWith(
      triangleMesh('First', 'First'),
      triangleMesh('Second', 'Second'),
      triangleMesh('Third', 'Third'),
      triangleMesh('PlainTwin', 'PlainTwin'),
    )
    const result = await importScene(scene, metadata, 'imp-joint')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.textures).toHaveLength(4)
    const ids = result.parts.map((part) => part.mesh.faces[0].textureId)
    expect(new Set(ids).size).toBe(4)
    const byFace = (i: number) =>
      result.textures.find((t) => t.id === ids[i])!
    expect([...normalOf(byFace(0)).sourceBytes]).toEqual([...NORMAL_A.bytes])
    expect(normalOf(byFace(0)).strength).toBe(1)
    expect([...normalOf(byFace(1)).sourceBytes]).toEqual([...NORMAL_B.bytes])
    expect(normalOf(byFace(2)).strength).toBeCloseTo(2.5, 6)
    expect(byFace(3).normalMap).toBeUndefined()
    // Colour pixels stay pristine and identical on every split page.
    const colourBytes = result.textures.map((t) => [...t.pixels])
    for (const bytes of colourBytes) expect(bytes).toEqual(colourBytes[0])
    expect(result.stats.normalTextureCount).toBe(3)
    expect(result.warnings).toEqual([])
  })

  it('opens quietly with no normal assignment: no warnings, no extra pages', async () => {
    const color = imageMeta(COLOR, 0)
    const metadata = metadataFor([color], [materialMeta(0, 'Plain', 0)])
    const result = await importScene(sceneWith(triangleMesh('Plain', 'Plain')), metadata, 'imp-plain')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.textures).toHaveLength(1)
    expect(result.textures[0].normalMap).toBeUndefined()
    expect(result.warnings).toEqual([])
    expect(result.stats.normalTextureCount).toBe(0)
  })

  it('creates a neutral colour page for a supported normal-only material', async () => {
    const normal = imageMeta(
      { name: 'relief.png', uri: null, width: 3, height: 2, bytes: rgbNormalPng(3, 2, 25) },
      0,
    )
    const metadata = metadataFor([normal], [
      materialMeta(0, 'Relief', null, { imageIndex: 0, image: normal, scale: 0.75 }, {
        baseColorFactor: [1, 0.5, 0.25, 1],
      }),
    ])
    const result = await importScene(sceneWith(triangleMesh('Relief', 'Relief')), metadata, 'imp-normal-only')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.textures).toHaveLength(1)
    const texture = result.textures[0]
    expect(texture.width).toBe(3)
    expect(texture.height).toBe(2)
    expect([...texture.pixels]).toEqual(
      Array.from({ length: 3 * 2 * 4 }, (_, i) => (i % 4 === 3 ? 255 : 255)),
    )
    expect(normalOf(texture).strength).toBeCloseTo(0.75, 6)
    const face = result.parts[0].mesh.faces[0]
    expect(face.textureId).toBe(texture.id)
    expect(face.uvs).not.toBeNull()
    expect(result.materials[0].mapTint).toEqual([1, 0.5, 0.25])
    expect(result.stats.normalOnlyTextureCount).toBe(1)
    expect(result.warnings).toEqual([])
  })

  it('skips the normal with a targeted warning when UVs are absent', async () => {
    const color = imageMeta(COLOR, 0)
    const normal = imageMeta(NORMAL_A, 1)
    const metadata = metadataFor([color, normal], [
      materialMeta(0, 'Panel', 0, { imageIndex: 1, image: normal }),
    ])
    const scene = sceneWith(triangleMesh('Panel', 'Panel', false))
    const result = await importScene(scene, metadata, 'imp-no-uv')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.textures).toEqual([])
    expect(result.parts[0].mesh.faces[0].textureId).toBeNull()
    expect(
      result.warnings.some((w) => w.message.includes('normal map without UVs')),
    ).toBe(true)
  })

  it('skips a normal-only material without UVs instead of inventing a page', async () => {
    const normal = imageMeta(NORMAL_A, 0)
    const metadata = metadataFor([normal], [
      materialMeta(0, 'Relief', null, { imageIndex: 0, image: normal }),
    ])
    const scene = sceneWith(triangleMesh('Relief', 'Relief', false))
    const result = await importScene(scene, metadata, 'imp-normal-only-no-uv')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.textures).toEqual([])
    expect(
      result.warnings.some((w) => w.message.includes('normal map without UVs')),
    ).toBe(true)
  })

  it('rejects incompatible UV sets with a targeted warning, keeping the colour page', async () => {
    const color = imageMeta(COLOR, 0)
    const normal = imageMeta(NORMAL_A, 1)
    const metadata = metadataFor([color, normal], [
      materialMeta(0, 'Panel', 0, { imageIndex: 1, image: normal, texCoord: 1 }),
    ])
    const result = await importScene(sceneWith(triangleMesh('Panel', 'Panel')), metadata, 'imp-texcoord1')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.textures).toHaveLength(1)
    expect(result.textures[0].normalMap).toBeUndefined()
    expect(result.parts[0].mesh.faces[0].textureId).toBe(result.textures[0].id)
    expect(
      result.warnings.some((w) => w.message.includes('TEXCOORD_1') && w.message.includes('normal')),
    ).toBe(true)
  })

  it('rejects a base/normal UV-set mismatch (base TEXCOORD_1 vs normal TEXCOORD_0)', async () => {
    const color = imageMeta(COLOR, 0)
    const normal = imageMeta(NORMAL_A, 1)
    const metadata = metadataFor([color, normal], [
      materialMeta(0, 'Panel', 0, { imageIndex: 1, image: normal, baseTexCoord: 1 }),
    ])
    const result = await importScene(sceneWith(triangleMesh('Panel', 'Panel')), metadata, 'imp-uv-mismatch')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.textures[0].normalMap).toBeUndefined()
    expect(
      result.warnings.some((w) => w.message.includes('different UV sets')),
    ).toBe(true)
  })

  it('skips normals under texture transforms with a targeted warning', async () => {
    const color = imageMeta(COLOR, 0)
    const normal = imageMeta(NORMAL_A, 1)
    const onNormal = metadataFor([color, normal], [
      materialMeta(0, 'Panel', 0, { imageIndex: 1, image: normal, normalTransform: true }),
    ])
    const first = await importScene(sceneWith(triangleMesh('Panel', 'Panel')), onNormal, 'imp-transform-n')
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.textures[0].normalMap).toBeUndefined()
    expect(
      first.warnings.some((w) => w.message.includes('texture transform') && w.message.includes('normal map')),
    ).toBe(true)

    const onBase = metadataFor([color, normal], [
      materialMeta(0, 'Panel', 0, { imageIndex: 1, image: normal, baseTransform: true }),
    ])
    const second = await importScene(sceneWith(triangleMesh('Panel', 'Panel')), onBase, 'imp-transform-b')
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.textures[0].normalMap).toBeUndefined()
    expect(
      second.warnings.some((w) => w.message.includes('transform to its base colour')),
    ).toBe(true)
  })

  it('skips unsupported normal image formats (JPEG, greyscale PNG) with warnings', async () => {
    const color = imageMeta(COLOR, 0)
    const jpeg = imageMeta(
      { name: 'normal.jpg', uri: 'normal.jpg', width: 2, height: 2, bytes: Uint8Array.of(0xff, 0xd8, 1, 2), mimeType: 'image/jpeg' },
      1,
    )
    const jpegMeta = metadataFor([color, jpeg], [
      materialMeta(0, 'Panel', 0, { imageIndex: 1, image: jpeg }),
    ])
    const first = await importScene(sceneWith(triangleMesh('Panel', 'Panel')), jpegMeta, 'imp-jpeg-normal')
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.textures).toHaveLength(1)
    expect(first.textures[0].normalMap).toBeUndefined()
    expect(
      first.warnings.some((w) => w.message.includes('image/jpeg') && w.message.includes('normal')),
    ).toBe(true)

    const grey = imageMeta({ name: 'grey.png', uri: null, width: 2, height: 2, bytes: greyPng(2, 2) }, 1)
    const greyMeta = metadataFor([color, grey], [
      materialMeta(0, 'Panel', 0, { imageIndex: 1, image: grey }),
    ])
    const second = await importScene(sceneWith(triangleMesh('Panel', 'Panel')), greyMeta, 'imp-grey-normal')
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.textures[0].normalMap).toBeUndefined()
    expect(
      second.warnings.some((w) => w.message.includes('could not be retained')),
    ).toBe(true)
  })

  it('skips corrupt and dimension-mismatched normals without a partial record', async () => {
    const color = imageMeta(COLOR, 0)
    const corruptBytes = new Uint8Array([
      ...rgbNormalPng(2, 2, 10).subarray(0, 33),
      9, 9, 9, 9, 9, 9, 9, 9,
    ])
    const corrupt = imageMeta({ name: 'broken.png', uri: null, width: 2, height: 2, bytes: corruptBytes }, 1)
    const corruptMeta = metadataFor([color, corrupt], [
      materialMeta(0, 'Panel', 0, { imageIndex: 1, image: corrupt }),
    ])
    const first = await importScene(sceneWith(triangleMesh('Panel', 'Panel')), corruptMeta, 'imp-corrupt')
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.textures).toHaveLength(1)
    expect(first.textures[0].normalMap).toBeUndefined()
    expect(first.parts[0].mesh.faces[0].textureId).toBe(first.textures[0].id)
    expect(
      first.warnings.some((w) => w.message.includes('could not be retained') && w.message.includes('broken.png')),
    ).toBe(true)

    const big = imageMeta(
      { name: 'big.png', uri: null, width: 4, height: 4, bytes: rgbNormalPng(4, 4, 5) },
      1,
    )
    const bigMeta = metadataFor([color, big], [
      materialMeta(0, 'Panel', 0, { imageIndex: 1, image: big }),
    ])
    const second = await importScene(sceneWith(triangleMesh('Panel', 'Panel')), bigMeta, 'imp-mismatch')
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.textures[0].normalMap).toBeUndefined()
    expect(
      second.warnings.some((w) => w.message.includes('4x4') && w.message.includes('2x2')),
    ).toBe(true)
  })

  it('clamps out-of-range scale to [0, 4] with a warning and defaults invalid scales', async () => {
    const color = imageMeta(COLOR, 0)
    const normal = imageMeta(NORMAL_A, 1)
    const cases: { scale: number; strength: number; fragment: string }[] = [
      { scale: 6, strength: 4, fragment: 'clamped to 4' },
      { scale: -2, strength: 0, fragment: 'clamped to 0' },
      { scale: Number.NaN, strength: 1, fragment: 'non-finite' },
    ]
    for (const [index, entry] of cases.entries()) {
      const metadata = metadataFor([color, normal], [
        materialMeta(0, 'Panel', 0, { imageIndex: 1, image: normal, scale: entry.scale }),
      ])
      const result = await importScene(
        sceneWith(triangleMesh('Panel', 'Panel')),
        metadata,
        `imp-scale-${index}`,
      )
      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(normalOf(result.textures[0]).strength).toBe(entry.strength)
      expect(
        result.warnings.some((w) => w.message.includes(entry.fragment)),
      ).toBe(true)
    }
  })

  it('skips normals on unlit materials with a targeted warning', async () => {
    const color = imageMeta(COLOR, 0)
    const normal = imageMeta(NORMAL_A, 1)
    const metadata = metadataFor([color, normal], [
      materialMeta(0, 'Glow', 0, { imageIndex: 1, image: normal }, { unlit: true }),
    ])
    const result = await importScene(sceneWith(triangleMesh('Glow', 'Glow')), metadata, 'imp-unlit-normal')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.textures[0].normalMap).toBeUndefined()
    expect(
      result.warnings.some((w) => w.message.includes('unlit') && w.message.includes('normal')),
    ).toBe(true)
  })

  it('round-trips a retained normal through the project archive', async () => {
    const color = imageMeta(COLOR, 0)
    const normal = imageMeta(NORMAL_A, 1)
    const metadata = metadataFor([color, normal], [
      materialMeta(0, 'Panel', 0, { imageIndex: 1, image: normal, scale: 1.5 }),
    ])
    const scene = sceneWith(triangleMesh('Panel', 'Panel'))
    const converted = convertGltfScene({ scene, metadata }, { idPrefix: 'imp-archive' })
    expect(converted.ok).toBe(true)
    if (!converted.ok) return
    const result = await importScene(scene, metadata, 'imp-archive')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const groups: GroupRecord[] = [...converted.scene.groups]
    const parts: PartRecord[] = [...result.parts]
    const document: ProjectDocument = createProject({
      id: 'project-normal-import',
      name: 'Normal import fixture',
      groups,
      parts,
      textures: [...result.textures],
      materials: [...result.materials],
    })
    const manifest = serializeProjectManifest(document)
    expect(manifest.formatVersion).toBe(26)
    const decoded = decodeProjectArchive(encodeProjectArchive(document))
    expect(decoded.textures).toEqual(document.textures)
    expect(normalOf(decoded.textures[0]).kind).toBe('png')
  })
})

// --- end-to-end through importModelFiles (real GLTFLoader path) ---

function makeFile(name: string, bytes: Uint8Array, type: string): GltfImportFile {
  return {
    name,
    size: bytes.byteLength,
    type,
    arrayBuffer: async () => {
      const buffer = new ArrayBuffer(bytes.byteLength)
      new Uint8Array(buffer).set(bytes)
      return buffer
    },
  }
}

function buildGlb(json: Record<string, any>, bin: Uint8Array): ArrayBuffer {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json))
  const jsonPad = (4 - (jsonBytes.byteLength % 4)) % 4
  const binPad = (4 - (bin.byteLength % 4)) % 4
  const jsonLength = jsonBytes.byteLength + jsonPad
  const binLength = bin.byteLength + binPad
  const totalLength = 12 + 8 + jsonLength + 8 + binLength
  const buffer = new ArrayBuffer(totalLength)
  const view = new DataView(buffer)
  const bytes = new Uint8Array(buffer)
  view.setUint32(0, 0x46546c67, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, totalLength, true)
  view.setUint32(12, jsonLength, true)
  view.setUint32(16, 0x4e4f534a, true)
  bytes.set(jsonBytes, 20)
  bytes.fill(0x20, 20 + jsonBytes.byteLength, 20 + jsonLength)
  view.setUint32(20 + jsonLength, binLength, true)
  view.setUint32(24 + jsonLength, 0x004e4942, true)
  bytes.set(bin, 28 + jsonLength)
  return buffer
}

interface SyntheticOptions {
  withNormal?: boolean
  normalBytes?: Uint8Array
  normalScale?: number
  normalTransform?: boolean
  companion?: boolean
  extensionTransform?: boolean
}

function syntheticModel(opts: SyntheticOptions = {}): { files: GltfImportFile[] } {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])
  const uvs = new Float32Array([0, 0, 1, 0, 0, 1])
  const indices = new Uint16Array([0, 1, 2])
  const colorBytes = rgbaPng(2, 2, 11)
  const normalBytes = opts.normalBytes ?? rgbNormalPng(2, 2, 30)

  const chunks: { bytes: Uint8Array; view: Record<string, unknown> }[] = []
  const addChunk = (bytes: Uint8Array) => {
    const viewIndex = chunks.length
    chunks.push({ bytes, view: { buffer: 0, byteLength: bytes.byteLength } })
    return viewIndex
  }
  const posView = addChunk(new Uint8Array(positions.buffer))
  const uvView = addChunk(new Uint8Array(uvs.buffer))
  const idxView = addChunk(new Uint8Array(indices.buffer))
  const colorView = opts.companion ? -1 : addChunk(colorBytes)
  const normalView = opts.withNormal || opts.normalBytes !== undefined
    ? (opts.companion ? -1 : addChunk(normalBytes))
    : -1

  const binParts: Uint8Array[] = []
  const bufferViews: Record<string, unknown>[] = []
  let offset = 0
  for (const chunk of chunks) {
    const pad = (4 - (offset % 4)) % 4
    if (pad > 0) {
      binParts.push(new Uint8Array(pad))
      offset += pad
    }
    chunk.view.byteOffset = offset
    bufferViews.push(chunk.view)
    binParts.push(chunk.bytes)
    offset += chunk.bytes.byteLength
  }
  const bin = new Uint8Array(offset)
  let at = 0
  for (const part of binParts) {
    bin.set(part, at)
    at += part.byteLength
  }

  const hasNormal = normalView >= 0 || opts.companion
  const images: Record<string, unknown>[] = [
    opts.companion
      ? { name: 'color', uri: 'color.png', mimeType: 'image/png' }
      : { name: 'color', bufferView: colorView, mimeType: 'image/png' },
  ]
  if (hasNormal) {
    images.push(
      opts.companion
        ? { name: 'normal', uri: 'normal.png', mimeType: 'image/png' }
        : { name: 'normal', bufferView: normalView, mimeType: 'image/png' },
    )
  }

  const normalTextureInfo: Record<string, unknown> = { index: 1, texCoord: 0 }
  if (opts.normalScale !== undefined) normalTextureInfo.scale = opts.normalScale
  if (opts.normalTransform) {
    normalTextureInfo.extensions = {
      KHR_texture_transform: { offset: [0.25, 0], scale: [1, 1] },
    }
  }

  const json: Record<string, any> = {
    asset: { version: '2.0', generator: 'lowpoly-modler test' },
    scene: 0,
    scenes: [{ name: 'Scene', nodes: [0] }],
    nodes: [{ name: 'Triangle', mesh: 0 }],
    meshes: [
      {
        name: 'Mesh',
        primitives: [
          {
            attributes: { POSITION: 0, TEXCOORD_0: 1 },
            indices: 2,
            material: 0,
          },
        ],
      },
    ],
    accessors: [
      { bufferView: posView, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: uvView, componentType: 5126, count: 3, type: 'VEC2' },
      { bufferView: idxView, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    bufferViews,
    buffers: [
      opts.companion
        ? { byteLength: bin.byteLength, uri: 'mesh.bin' }
        : { byteLength: bin.byteLength },
    ],
    materials: [
      {
        name: 'Panel',
        pbrMetallicRoughness: {
          baseColorFactor: [1, 1, 1, 1],
          baseColorTexture: { index: 0, texCoord: 0 },
        },
        ...(hasNormal ? { normalTexture: normalTextureInfo } : {}),
      },
    ],
    images,
    textures: hasNormal ? [{ source: 0 }, { source: 1 }] : [{ source: 0 }],
    ...(opts.extensionTransform || opts.normalTransform
      ? { extensionsUsed: ['KHR_texture_transform'] }
      : {}),
  }

  if (opts.companion) {
    const files = [
      makeFile('model.gltf', new TextEncoder().encode(JSON.stringify(json)), 'model/gltf+json'),
      makeFile('mesh.bin', bin, 'application/octet-stream'),
      makeFile('color.png', colorBytes, 'image/png'),
    ]
    if (hasNormal) files.push(makeFile('normal.png', normalBytes, 'image/png'))
    return { files }
  }
  return { files: [makeFile('model.glb', new Uint8Array(buildGlb(json, bin)), 'model/gltf-binary')] }
}

describe('importModelFiles normal retention end-to-end (7t3.7)', () => {
  it('retains embedded GLB normals and stays quiet (no PBR simplification warning)', async () => {
    const { files } = syntheticModel({ withNormal: true, normalScale: 1.5 })
    const model = await importModelFiles(files, { idPrefix: 'e2e-embedded' })
    if (!model.ok) {
      throw new Error(model.errors.map((e) => e.message).join('; '))
    }
    const textures = model.model.textures.filter((t) => t.normalMap !== undefined)
    expect(textures).toHaveLength(1)
    expect(normalOf(textures[0]).strength).toBeCloseTo(1.5, 6)
    expect(normalOf(textures[0]).kind).toBe('png')
    expect(
      model.model.warnings.filter((w) => w.message.toLowerCase().includes('normal')),
    ).toEqual([])
    expect(
      model.model.warnings.some((w) => w.message.includes('PBR maps')),
    ).toBe(false)
  })

  it('retains companion PNG normals from a .gltf selection', async () => {
    const { files } = syntheticModel({ companion: true, normalScale: 2 })
    const model = await importModelFiles(files, { idPrefix: 'e2e-companion' })
    if (!model.ok) {
      throw new Error(model.errors.map((e) => e.message).join('; '))
    }
    const textures = model.model.textures.filter((t) => t.normalMap !== undefined)
    expect(textures).toHaveLength(1)
    expect(normalOf(textures[0]).strength).toBeCloseTo(2, 6)
  })

  it('opens a plain file quietly: no warnings, no normal pages', async () => {
    const { files } = syntheticModel({})
    const model = await importModelFiles(files, { idPrefix: 'e2e-plain' })
    if (!model.ok) {
      throw new Error(model.errors.map((e) => e.message).join('; '))
    }
    expect(model.model.textures).toHaveLength(1)
    expect(model.model.textures[0].normalMap).toBeUndefined()
    expect(model.model.warnings).toEqual([])
  })

  it('gives a targeted warning for a transformed normal binding', async () => {
    const { files } = syntheticModel({
      withNormal: true,
      normalTransform: true,
      normalScale: 1.5,
    })
    const model = await importModelFiles(files, { idPrefix: 'e2e-transform' })
    if (!model.ok) {
      throw new Error(model.errors.map((e) => e.message).join('; '))
    }
    expect(model.model.textures.every((t) => t.normalMap === undefined)).toBe(true)
    expect(
      model.model.warnings.some(
        (w) => w.message.includes('texture transform') && w.message.includes('normal'),
      ),
    ).toBe(true)
  })

  it('clamps an out-of-range embedded scale at intake with a targeted warning', async () => {
    const { files } = syntheticModel({ withNormal: true, normalScale: 6 })
    const model = await importModelFiles(files, { idPrefix: 'e2e-scale-clamp' })
    if (!model.ok) {
      throw new Error(model.errors.map((e) => e.message).join('; '))
    }
    const textures = model.model.textures.filter((t) => t.normalMap !== undefined)
    expect(textures).toHaveLength(1)
    expect(normalOf(textures[0]).strength).toBe(4)
    expect(
      model.model.warnings.some((w) => w.message.includes('clamped to 4')),
    ).toBe(true)
  })

  it('rejects compressed-texture extensions clearly at intake', async () => {
    const { files } = syntheticModel({ companion: true, withNormal: true })
    const [main, ...companions] = files
    const json = JSON.parse(
      new TextDecoder().decode(new Uint8Array(await main.arrayBuffer())),
    ) as Record<string, unknown>
    json.extensionsUsed = ['EXT_texture_webp']
    const rebuilt = [
      makeFile(
        main.name,
        new TextEncoder().encode(JSON.stringify(json)),
        'model/gltf+json',
      ),
      ...companions,
    ]
    const model = await importModelFiles(rebuilt, { idPrefix: 'e2e-compressed' })
    expect(model.ok).toBe(false)
    if (model.ok) return
    expect(
      model.errors.some((e) => e.code === 'unsupported-compression'),
    ).toBe(true)
  })

  it('warns and skips a corrupt embedded normal PNG without failing the import', async () => {
    const corrupt = new Uint8Array([
      ...rgbNormalPng(2, 2, 10).subarray(0, 33),
      7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
    ])
    const { files } = syntheticModel({ normalBytes: corrupt })
    const model = await importModelFiles(files, { idPrefix: 'e2e-corrupt' })
    if (!model.ok) {
      throw new Error(model.errors.map((e) => e.message).join('; '))
    }
    expect(model.model.textures).toHaveLength(1)
    expect(model.model.textures[0].normalMap).toBeUndefined()
    expect(
      model.model.warnings.some((w) => w.message.includes('could not be retained')),
    ).toBe(true)
  })
})

// --- export → import roundtrips (7t3.6 exporter, in-memory) ---

const QUAD_UVS = [
  { u: 0, v: 0 },
  { u: 1, v: 0 },
  { u: 1, v: 1 },
  { u: 0, v: 1 },
]
const SIZE = 8

function exportDocument(textureId: string): ProjectDocument {
  const mesh: DocumentMesh = createBoxMesh({ idPrefix: 'part-a' })
  const faces = mesh.faces.map((face) => {
    if (!face.id.endsWith('-face-front')) return face
    const mapped: MappedFace = {
      id: face.id,
      vertexIds: [...face.vertexIds],
      baseColor: face.baseColor,
      textureId,
      slot: 0,
      uvs: QUAD_UVS.map((uv) => ({ ...uv })),
    }
    return mapped
  })
  const base = createPrimitivePart({ id: 'part-a', name: 'Patch', kind: 'box' })
  const pixels = new Uint8Array(SIZE * SIZE * 4)
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      pixels.set([70 + x * 12, 90 + y * 12, 160, 255], (y * SIZE + x) * 4)
    }
  }
  return createProject({
    id: 'roundtrip-7t3.7',
    name: 'Roundtrip fixture',
    parts: [{ ...base, mesh: { vertices: mesh.vertices, faces } }],
    textures: [
      {
        id: textureId,
        ownerPartId: 'part-a',
        width: SIZE,
        height: SIZE,
        pixels,
        kind: 'imported',
        source: {
          name: 'page.png',
          uri: null,
          mimeType: 'image/png',
          width: SIZE,
          height: SIZE,
          wrap: 'clamp',
        },
      },
    ],
  })
}

function ridgeNormalBytes(): Uint8Array {
  const data = new Uint8Array(SIZE * SIZE * 3)
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      let rgb: [number, number, number] = [128, 128, 255]
      if (x === 3) rgb = [96, 128, 220]
      if (x === 4) rgb = [170, 128, 235]
      if (y === 5) rgb = [128, 84, 220]
      data.set(rgb, (y * SIZE + x) * 3)
    }
  }
  return encodePng({ width: SIZE, height: SIZE, data, channels: 3, depth: 8 })
}

async function importGlbBuffer(buffer: ArrayBuffer | Uint8Array, prefix: string) {
  const file = makeFile(
    `${prefix}.glb`,
    buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer),
    'model/gltf-binary',
  )
  const model = await importModelFiles([file], { idPrefix: prefix })
  if (!model.ok) {
    throw new Error(model.errors.map((e) => e.message).join('; '))
  }
  return model.model
}

describe('export/import roundtrips (7t3.7)', () => {
  it('retains a PNG normal through export → import on a mirrored patch', async () => {
    const assigned = assignNormalMap(exportDocument('tex-page'), 'tex-page', ridgeNormalBytes(), {
      strength: 1.25,
    })
    const mirrored = mirrorPart(assigned, 'part-a', 'x', {
      id: 'part-mirror',
      name: 'Mirrored patch',
    }).document
    const buffer = await exportProjectGlb(mirrored, { mode: 'model-only' })
    const model = await importGlbBuffer(buffer, 'rt-mirror')
    const mapped = model.textures.filter((t) => t.normalMap !== undefined)
    expect(mapped.length).toBeGreaterThanOrEqual(1)
    for (const texture of mapped) {
      const layer = normalOf(texture)
      expect(layer.kind).toBe('png')
      expect(layer.strength).toBeCloseTo(1.25, 6)
      expect(layer.width).toBe(SIZE)
      expect(layer.height).toBe(SIZE)
    }
    expect(model.parts.length).toBeGreaterThanOrEqual(2)
  })

  it('resolves a height source to an imported PNG normal on reimport', async () => {
    let document = createHeightMap(exportDocument('tex-height'), 'tex-height', {
      strength: 1.25,
    })
    const heights = new Uint8Array(SIZE * SIZE).fill(144)
    for (let y = 2; y <= 5; y += 1) {
      for (let x = 2; x <= 5; x += 1) heights[y * SIZE + x] = 200
    }
    document = withHeightPixels(document, 'tex-height', heights)
    const buffer = await exportProjectGlb(document, { mode: 'model-only' })
    const model = await importGlbBuffer(buffer, 'rt-height')
    const mapped = model.textures.filter((t) => t.normalMap !== undefined)
    expect(mapped.length).toBeGreaterThanOrEqual(1)
    const layer = normalOf(mapped[0])
    // The GLB carries resolved directions only: reimport lands as a PNG
    // normal source; editable native height stays a Modler-only authoring
    // source and is not reconstructed from the exported map.
    expect(layer.kind).toBe('png')
    expect(layer.strength).toBeCloseTo(1.25, 6)
  })

  it('reopens the 7t3.6 evidence GLBs with both relief bindings retained', async () => {
    const read = (name: string) =>
      readFileSync(new URL(`../../evidence/lowpoly-modler-7t3.6/${name}`, import.meta.url))

    const pngModel = await importGlbBuffer(read('png-source.glb'), 'evidence-png')
    const pngTextures = pngModel.textures.filter((t) => t.normalMap !== undefined)
    expect(pngTextures).toHaveLength(1)
    expect(normalOf(pngTextures[0]).strength).toBeCloseTo(1.75, 6)
    expect(normalOf(pngTextures[0]).kind).toBe('png')

    const heightModel = await importGlbBuffer(
      read('height-source.glb'),
      'evidence-height',
    )
    const heightTextures = heightModel.textures.filter((t) => t.normalMap !== undefined)
    expect(heightTextures).toHaveLength(1)
    expect(normalOf(heightTextures[0]).kind).toBe('png')
    expect(normalOf(heightTextures[0]).strength).toBeCloseTo(1.25, 6)

    const plainModel = await importGlbBuffer(
      read('plain-control.glb'),
      'evidence-plain',
    )
    expect(plainModel.textures.every((t) => t.normalMap === undefined)).toBe(true)
    expect(
      plainModel.warnings.some((w) => w.message.toLowerCase().includes('normal')),
    ).toBe(false)
  })
})
