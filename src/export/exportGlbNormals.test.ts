import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { decode as decodePng, encode as encodePng } from 'fast-png'
import validator from 'gltf-validator'
import {
  createGroup,
  createIdentityTransform,
  createProject,
  type MappedFace,
  type Mesh,
  type ProjectDocument,
} from '../editor/document'
import { createBoxMesh, createPrimitivePart } from '../editor/primitives'
import { mirrorPart } from '../editor/copyPart'
import { captureSharedRig } from '../editor/sharedRig'
import { assignNormalMap } from '../paint/normalMap'
import {
  createHeightMap,
  resolveHeightNormalsForDocument,
  withHeightPixels,
} from '../paint/heightMap'
import { countModelExport, exportProjectGlb } from './exportGlb'
import {
  computeExportTangents,
  encodeExportNormalPng,
  type ResolvedExportNormal,
} from './exportNormals'

/**
 * 7t3.6: resolved normals + explicit tangents in GLB. Synthetic fixtures
 * only; decoded GLBs are checked with the Khronos validator and against
 * `countModelExport` (decoded counts == budget, triangles unchanged).
 */

// --- canvas stubs (pattern from exportGlb.test.ts) ---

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
  toBlob(cb: (blob: Blob | null) => void, _t?: string, _q?: number): void {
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
})
afterAll(() => vi.unstubAllGlobals())

// --- GLB decoding helpers ---

interface Glb {
  json: Record<string, any>
  bin: Uint8Array
}

function parseGlb(buffer: ArrayBuffer): Glb {
  const view = new DataView(buffer)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  const jsonLen = view.getUint32(12, true)
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLen)).replace(/\0+$/u, ''))
  const binStart = 20 + jsonLen
  const binLen = view.getUint32(binStart, true)
  return { json, bin: new Uint8Array(buffer, binStart + 8, binLen) }
}

function componentSize(t: number): number {
  return t === 5126 || t === 5125 ? 4 : t === 5123 || t === 5122 ? 2 : 1
}
function itemSize(type: string): number {
  return type === 'SCALAR' ? 1 : type === 'VEC2' ? 2 : type === 'VEC3' ? 3 : 4
}
function readAccessor(glb: Glb, index: number): number[] {
  const accessor = glb.json.accessors[index]
  const view = glb.json.bufferViews[accessor.bufferView]
  const size = componentSize(accessor.componentType)
  const width = itemSize(accessor.type)
  const stride = view.byteStride ?? size * width
  const start = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
  const dv = new DataView(glb.bin.buffer, glb.bin.byteOffset, glb.bin.byteLength)
  const out: number[] = []
  for (let e = 0; e < accessor.count; e += 1) {
    for (let c = 0; c < width; c += 1) {
      const at = start + e * stride + c * size
      out.push(
        accessor.componentType === 5126
          ? dv.getFloat32(at, true)
          : accessor.componentType === 5125
            ? dv.getUint32(at, true)
            : accessor.componentType === 5123
              ? dv.getUint16(at, true)
              : dv.getUint8(at),
      )
    }
  }
  return out
}

function imageBytes(glb: Glb, imageIndex: number): Uint8Array {
  const view = glb.json.bufferViews[glb.json.images[imageIndex].bufferView]
  return new Uint8Array(glb.bin.buffer, glb.bin.byteOffset + (view.byteOffset ?? 0), view.byteLength)
}

function decodedNormalImages(glb: Glb): Map<number, Uint8Array> {
  const out = new Map<number, Uint8Array>()
  for (const material of glb.json.materials ?? []) {
    const nt = material.normalTexture
    if (!nt) continue
    const texture = glb.json.textures[nt.index]
    out.set(nt.index, imageBytes(glb, texture.source))
  }
  return out
}

/** Sorted, mode-independent normal binding summary for parity checks. */
function bindingSummary(glb: Glb): unknown[] {
  const rows: unknown[] = []
  for (const material of glb.json.materials ?? []) {
    const nt = material.normalTexture
    if (!nt) continue
    const texture = glb.json.textures[nt.index]
    const bytes = imageBytes(glb, texture.source)
    rows.push([nt.scale ?? 1, nt.texCoord ?? 0, bytes.length, [...decodePng(bytes).data].join(',')])
  }
  return rows.sort((a: any, b: any) => String(a).localeCompare(String(b)))
}

function primitivesOf(glb: Glb): Record<string, any>[] {
  return (glb.json.meshes ?? []).flatMap((m: any) => m.primitives)
}

async function expectValid(buffer: ArrayBuffer): Promise<void> {
  const validation = await validator.validateBytes(new Uint8Array(buffer), { maxIssues: 0 })
  expect(validation.issues.numErrors).toBe(0)
}

// --- fixtures ---

const QUAD_UVS = [
  { u: 0, v: 0 },
  { u: 1, v: 0 },
  { u: 1, v: 1 },
  { u: 0, v: 1 },
]

function colorPixels(variant: number): Uint8Array {
  const pixels = new Uint8Array(4 * 4 * 4)
  for (let i = 0; i < 16; i += 1) {
    pixels.set([40 + variant * 30 + i * 3, 90 + i * 5, 140 + i * 2, 255], i * 4)
  }
  return pixels
}

/** Known asymmetric RGB normal field (alpha variant optionally 0). */
function normalPngBytes(spike: [number, number, number], withAlpha: boolean): Uint8Array {
  const data = new Uint8Array(4 * 4 * (withAlpha ? 4 : 3))
  for (let i = 0; i < 16; i += 1) {
    const off = i * (withAlpha ? 4 : 3)
    data.set(i === 6 ? spike : [128, 128, 255], off)
    if (withAlpha) data[off + 3] = i === 6 ? 0 : 255
  }
  return encodePng({ width: 4, height: 4, data, channels: withAlpha ? 4 : 3, depth: 8 })
}

function mappedBoxPart(
  id: string,
  name: string,
  textureId: string,
  opts: { unlit?: boolean; parentGroupId?: string | null } = {},
): ReturnType<typeof createPrimitivePart> {
  const mesh: Mesh = createBoxMesh({ idPrefix: id })
  const faces = mesh.faces.map((face) => {
    if (!face.id.endsWith('-face-front')) return face
    const mapped: MappedFace = {
      id: face.id,
      vertexIds: [...face.vertexIds],
      baseColor: face.baseColor,
      textureId,
      slot: 0,
      uvs: QUAD_UVS.map((uv) => ({ ...uv })),
      ...(opts.unlit ? { unlit: true as const } : {}),
    }
    return mapped
  })
  const base = createPrimitivePart({ id, name, kind: 'box' })
  return {
    ...base,
    mesh: { vertices: mesh.vertices, faces },
    ...(opts.parentGroupId !== undefined ? { parentGroupId: opts.parentGroupId } : {}),
  }
}

function docWithPage(opts: {
  textureId?: string
  partId?: string
  variant?: number
  unlit?: boolean
}): { document: ProjectDocument; textureId: string } {
  const textureId = opts.textureId ?? 'tex-page'
  const partId = opts.partId ?? 'part-a'
  const document = createProject({
    id: 'p-normals',
    name: 'Normals fixture',
    parts: [mappedBoxPart(partId, 'Box A', textureId, { unlit: opts.unlit })],
    textures: [
      { id: textureId, ownerPartId: partId, width: 4, height: 4, pixels: colorPixels(opts.variant ?? 0) },
    ],
  })
  return { document, textureId }
}

function withClip(document: ProjectDocument): ProjectDocument {
  return {
    ...document,
    clips: [
      {
        id: 'clip-1',
        name: 'Move',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: 'part-a',
            keys: [
              { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
              { frame: 24, position: { x: 1, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
            ],
          },
        ],
      },
    ],
  }
}

function decodedCounts(glb: Glb) {
  const prims = primitivesOf(glb)
  let triangles = 0
  const tangentAccessors = new Set<number>()
  for (const prim of prims) {
    triangles +=
      (prim.indices === undefined
        ? glb.json.accessors[prim.attributes.POSITION].count
        : glb.json.accessors[prim.indices].count) / 3
    if (prim.attributes.TANGENT !== undefined) tangentAccessors.add(prim.attributes.TANGENT)
  }
  const ihdrBytes = (imageIndex: number): number => {
    const bytes = imageBytes(glb, imageIndex)
    const dv = new DataView(bytes.buffer, bytes.byteOffset, 24)
    return dv.getUint32(16, false) * dv.getUint32(20, false) * 4
  }
  let textureBytes = 0
  for (const texture of glb.json.textures ?? []) textureBytes += ihdrBytes(texture.source)
  const normalTextureIdx = new Set<number>()
  for (const m of glb.json.materials ?? []) {
    if (m.normalTexture) normalTextureIdx.add(m.normalTexture.index)
  }
  let normalTextureBytes = 0
  const normalImages = new Set<number>()
  for (const idx of normalTextureIdx) {
    const source = glb.json.textures[idx].source
    normalImages.add(source)
    normalTextureBytes += ihdrBytes(source)
  }
  let accessorBytes = 0
  for (const accessor of glb.json.accessors ?? []) {
    accessorBytes += glb.json.bufferViews[accessor.bufferView].byteLength
  }
  return {
    meshes: (glb.json.meshes ?? []).length,
    primitives: prims.length,
    triangles,
    materials: (glb.json.materials ?? []).length,
    textures: (glb.json.textures ?? []).length,
    textureBytes,
    images: (glb.json.images ?? []).length,
    normalTextures: normalTextureIdx.size,
    normalImages: normalImages.size,
    normalTextureBytes,
    tangentAccessors: tangentAccessors.size,
    tangentBufferViews: tangentAccessors.size,
    accessors: (glb.json.accessors ?? []).length,
    bufferViews: (glb.json.bufferViews ?? []).length,
    bufferBytes: accessorBytes + textureBytes,
  }
}

function expectCountsEqualBudget(document: ProjectDocument, glb: Glb): void {
  expect(decodedCounts(glb)).toEqual(countModelExport(document))
}

/** Independently recompute the expected per-corner tangent for a decoded triangle. */
function expectedTangent(
  p: number[][],
  n: number[],
  uv: number[][],
): [number, number, number, number] {
  const e1 = p[1].map((v, i) => v - p[0][i])
  const e2 = p[2].map((v, i) => v - p[0][i])
  const du1 = uv[1][0] - uv[0][0]
  const dv1 = uv[1][1] - uv[0][1]
  const du2 = uv[2][0] - uv[0][0]
  const dv2 = uv[2][1] - uv[0][1]
  const det = du1 * dv2 - du2 * dv1
  const t = e1.map((v, i) => (v * dv2 - e2[i] * dv1) / det)
  const b = e1.map((v, i) => (e2[i] * du1 - v * du2) / det)
  const dot = t[0] * n[0] + t[1] * n[1] + t[2] * n[2]
  const ortho = t.map((v, i) => v - n[i] * dot)
  const len = Math.hypot(...ortho)
  const unit = ortho.map((v) => v / len)
  const cross = [n[1] * unit[2] - n[2] * unit[1], n[2] * unit[0] - n[0] * unit[2], n[0] * unit[1] - n[1] * unit[0]]
  const w = cross[0] * b[0] + cross[1] * b[1] + cross[2] * b[2] < 0 ? -1 : 1
  return [...unit, w] as [number, number, number, number]
}

function expectTangentsConsistent(glb: Glb): void {
  for (const prim of primitivesOf(glb)) {
    const tangentIdx = prim.attributes.TANGENT
    if (tangentIdx === undefined) continue
    const accessor = glb.json.accessors[tangentIdx]
    expect(accessor.type).toBe('VEC4')
    expect(accessor.componentType).toBe(5126)
    const positions = readAccessor(glb, prim.attributes.POSITION)
    const normals = readAccessor(glb, prim.attributes.NORMAL)
    const uvs = readAccessor(glb, prim.attributes.TEXCOORD_0)
    const tangents = readAccessor(glb, tangentIdx)
    const order =
      prim.indices === undefined
        ? uvs.map((_, i) => i)
        : readAccessor(glb, prim.indices)
    for (let t = 0; t < order.length; t += 3) {
      const corners = order.slice(t, t + 3)
      const p = corners.map((c) => [positions[c * 3], positions[c * 3 + 1], positions[c * 3 + 2]])
      const uv = corners.map((c) => [uvs[c * 2], uvs[c * 2 + 1]])
      corners.forEach((c, k) => {
        const n = [normals[c * 3], normals[c * 3 + 1], normals[c * 3 + 2]]
        const tang = [tangents[c * 4], tangents[c * 4 + 1], tangents[c * 4 + 2]]
        expect(Math.hypot(...tang)).toBeCloseTo(1, 5)
        expect(Math.abs(tang[0] * n[0] + tang[1] * n[1] + tang[2] * n[2])).toBeLessThan(1e-5)
        expect(Math.abs(Math.abs(tangents[c * 4 + 3]) - 1)).toBeLessThan(1e-6)
        const du1 = uv[1][0] - uv[0][0], dv1 = uv[1][1] - uv[0][1]
        const du2 = uv[2][0] - uv[0][0], dv2 = uv[2][1] - uv[0][1]
        if (Math.abs(du1 * dv2 - du2 * dv1) > 1e-12) {
          const expected = expectedTangent(p, n, uv)
          tang.forEach((v, i) => expect(v).toBeCloseTo(expected[i], 5))
          expect(tangents[c * 4 + 3]).toBe(expected[3])
        }
        void k
      })
    }
  }
}

// --- tests ---

describe('computeExportTangents (unit goldens)', () => {
  it('maps +u to +x with w=+1 on a plain triangle', () => {
    const out = computeExportTangents(
      [0, 0, 0, 1, 0, 0, 0, 1, 0],
      [0, 0, 1, 0, 0, 1, 0, 0, 1],
      [0, 0, 1, 0, 1, 1],
      3,
    )
    for (let c = 0; c < 3; c += 1) {
      expect([...out.slice(c * 4, c * 4 + 4)]).toEqual([1, 0, 0, 1])
    }
  })

  it('flips tangent and handedness for mirrored UVs', () => {
    const out = computeExportTangents(
      [0, 0, 0, 1, 0, 0, 0, 1, 0],
      [0, 0, 1, 0, 0, 1, 0, 0, 1],
      [1, 0, 0, 0, 1, 1],
      3,
    )
    for (let c = 0; c < 3; c += 1) {
      expect([...out.slice(c * 4, c * 4 + 4)]).toEqual([-1, 0, 0, -1])
    }
  })

  it('falls back to a unit perpendicular tangent for degenerate UVs', () => {
    const out = computeExportTangents(
      [0, 0, 0, 1, 0, 0, 0, 1, 0],
      [0, 0, 1, 0, 0, 1, 0, 0, 1],
      [0.5, 0.5, 0.5, 0.5, 0.5, 0.5],
      3,
    )
    for (let c = 0; c < 3; c += 1) {
      const t = [...out.slice(c * 4, c * 4 + 3)]
      expect(Math.hypot(...t)).toBeCloseTo(1, 5)
      expect(Math.abs(t[2])).toBeLessThan(1e-6) // perpendicular to +z normal
      expect(out[c * 4 + 3]).toBe(1)
    }
  })

  it('encodes a resolved field as RGB PNG without strength or alpha', () => {
    const resolved: ResolvedExportNormal = {
      textureId: 't',
      kind: 'png',
      strength: 2.5,
      width: 2,
      height: 1,
      pixels: new Uint8Array([200, 90, 40, 0, 128, 128, 255, 255]),
    }
    const png = decodePng(encodeExportNormalPng(resolved))
    expect(png.channels).toBe(3)
    expect([...png.data]).toEqual([200, 90, 40, 128, 128, 255])
  })
})

describe('GLB normal export — imported PNG', () => {
  it('emits linear normalTexture with scale once, verbatim bytes, tangents, valid GLB', async () => {
    const { document: plain, textureId } = docWithPage({})
    const document = assignNormalMap(plain, textureId, normalPngBytes([200, 90, 40], true), {
      strength: 2.5,
    })
    const buffer = await exportProjectGlb(document, { mode: 'model-only' })
    await expectValid(buffer)
    const glb = parseGlb(buffer)

    const normals = decodedNormalImages(glb)
    expect(normals.size).toBe(1)
    const [bytes] = [...normals.values()]
    const png = decodePng(bytes!)
    expect(png.width).toBe(4)
    expect(png.height).toBe(4)
    // Source RGB verbatim in row order (alpha of the RGBA source ignored).
    for (let i = 0; i < 16; i += 1) {
      const expected = i === 6 ? [200, 90, 40] : [128, 128, 255]
      expect([...png.data.slice(i * png.channels, i * png.channels + 3)]).toEqual(expected)
      if (png.channels === 4) expect(png.data[i * 4 + 3]).toBe(255)
    }
    const material = (glb.json.materials as any[]).find((m) => m.normalTexture)
    expect(material.normalTexture.scale).toBeCloseTo(2.5, 6)
    expect(material.normalTexture.texCoord ?? 0).toBe(0)
    expect(material.extensions).toBeUndefined()

    // Textured primitive: document UVs + explicit tangent accessor.
    // (Tangents are geometry-wide, so pick the primitive by material.)
    const prim = primitivesOf(glb).find(
      (p) => glb.json.materials[p.material]?.normalTexture !== undefined,
    )
    expect(prim).toBeDefined()
    const uvs = readAccessor(glb, prim!.attributes.TEXCOORD_0)
    const order = readAccessor(glb, prim!.indices)
    const fan = [0, 1, 2, 0, 2, 3].map((c) => [QUAD_UVS[c].u, QUAD_UVS[c].v])
    order.forEach((vertex, i) => {
      expect(uvs[vertex * 2]).toBeCloseTo(fan[i][0], 6)
      expect(uvs[vertex * 2 + 1]).toBeCloseTo(fan[i][1], 6)
    })
    expectTangentsConsistent(glb)
    expectCountsEqualBudget(document, glb)
    // Triangle total identical to the plain control.
    expect(countModelExport(document).triangles).toBe(countModelExport(plain).triangles)
    expect(countModelExport(document).triangles).toBe(12)
  })

  it('omits scale at unit strength (glTF default)', async () => {
    const { document: base, textureId } = docWithPage({})
    const document = assignNormalMap(base, textureId, normalPngBytes([10, 20, 30], false), {
      strength: 1,
    })
    const glb = parseGlb(await exportProjectGlb(document, { mode: 'model-only' }))
    const material = (glb.json.materials as any[]).find((m) => m.normalTexture)
    expect(material.normalTexture).toBeDefined()
    expect(material.normalTexture.scale).toBeUndefined()
  })

  it('reuses one normal texture/material for two parts sharing the page', async () => {
    const { document: base, textureId } = docWithPage({})
    const document = assignNormalMap(base, textureId, normalPngBytes([200, 90, 40], false), {
      strength: 1.5,
    })
    const withSecond: ProjectDocument = {
      ...document,
      parts: [...document.parts, mappedBoxPart('part-b', 'Box B', textureId)],
    }
    const buffer = await exportProjectGlb(withSecond, { mode: 'model-only' })
    await expectValid(buffer)
    const glb = parseGlb(buffer)
    expect(decodedNormalImages(glb).size).toBe(1)
    expect(countModelExport(withSecond).normalTextures).toBe(1)
    expect(countModelExport(withSecond).normalImages).toBe(1)
    expectCountsEqualBudget(withSecond, glb)
  })

  it('keeps shared colour with divergent normals/strengths distinct; pixels strength-independent', async () => {
    const variant = 0
    const mk = (id: string, tex: string) => mappedBoxPart(id, id, tex)
    const base = createProject({
      id: 'p-divergent',
      name: 'Divergent',
      parts: [mk('part-a', 'tex-a'), mk('part-b', 'tex-b')],
      textures: [
        { id: 'tex-a', ownerPartId: 'part-a', width: 4, height: 4, pixels: colorPixels(variant) },
        { id: 'tex-b', ownerPartId: 'part-b', width: 4, height: 4, pixels: colorPixels(variant) },
      ],
    })
    const bytes = normalPngBytes([200, 90, 40], false)
    let document = assignNormalMap(base, 'tex-a', bytes, { strength: 0.5 })
    document = assignNormalMap(document, 'tex-b', bytes, { strength: 2.5 })
    const buffer = await exportProjectGlb(document, { mode: 'model-only' })
    await expectValid(buffer)
    const glb = parseGlb(buffer)
    const textured = (glb.json.materials as any[]).filter((m) => m.normalTexture)
    expect(textured).toHaveLength(2)
    // Distinct materials carrying distinct scales; identical normal pixels
    // prove strength is applied once (material scale), never to the bytes.
    expect(textured.map((m) => m.normalTexture.scale).sort()).toEqual([0.5, 2.5])
    const images = decodedNormalImages(glb)
    expect(images.size).toBe(2)
    const decoded = [...images.values()].map((b) => [...decodePng(b).data].join(','))
    expect(decoded[0]).toBe(decoded[1])
    expectCountsEqualBudget(document, glb)
    expect(countModelExport(document).triangles).toBe(24)
  })
})

describe('GLB normal export — height-derived', () => {
  function heightDocument(strength: number): ProjectDocument {
    const textureId = 'tex-height'
    const partId = 'part-a'
    const pixels = new Uint8Array(8 * 8 * 4)
    for (let y = 0; y < 8; y += 1) {
      for (let x = 0; x < 8; x += 1) pixels.set([180, 60, 60, 255], (y * 8 + x) * 4)
    }
    let document = createProject({
      id: 'p-height',
      name: 'Height fixture',
      parts: [mappedBoxPart(partId, 'Box A', textureId)],
      textures: [{ id: textureId, ownerPartId: partId, width: 8, height: 8, pixels }],
    })
    document = createHeightMap(document, textureId, { strength })
    // Ramp increasing to the right: interior texels tilt toward -x.
    const heights = new Uint8Array(64)
    for (let y = 0; y < 8; y += 1) {
      for (let x = 0; x < 8; x += 1) heights[y * 8 + x] = 96 + x * 16
    }
    return withHeightPixels(document, textureId, heights)
  }

  it('embeds derived normal bytes (strength only in scale) and validates', async () => {
    const document = heightDocument(1.5)
    const buffer = await exportProjectGlb(document, { mode: 'model-only' })
    await expectValid(buffer)
    const glb = parseGlb(buffer)
    const [bytes] = [...decodedNormalImages(glb).values()]
    expect(bytes).toBeDefined()
    const png = decodePng(bytes!)
    expect([png.width, png.height]).toEqual([8, 8])
    // Byte-equal to the island-aware resolver field for this document.
    const expected = resolveHeightNormalsForDocument(document, 'tex-height')!
    for (let i = 0; i < 64; i += 1) {
      expect([...png.data.slice(i * png.channels, i * png.channels + 3)]).toEqual([
        expected[i * 4],
        expected[i * 4 + 1],
        expected[i * 4 + 2],
      ])
    }
    // Golden interior texel (x=3,y=4): centered slope 32/255 -> [112,128,254].
    const at = (4 * 8 + 3) * png.channels
    expect([...png.data.slice(at, at + 3)]).toEqual([112, 128, 254])
    const material = (glb.json.materials as any[]).find((m) => m.normalTexture)
    expect(material.normalTexture.scale).toBeCloseTo(1.5, 6)
    expectTangentsConsistent(glb)
    expectCountsEqualBudget(document, glb)

    // Same height at another strength: identical bytes, different scale.
    const other = heightDocument(0.5)
    const glb2 = parseGlb(await exportProjectGlb(other, { mode: 'model-only' }))
    const [bytes2] = [...decodedNormalImages(glb2).values()]
    expect([...decodePng(bytes2!).data]).toEqual([...png.data])
    const material2 = (glb2.json.materials as any[]).find((m) => m.normalTexture)
    expect(material2.normalTexture.scale).toBeCloseTo(0.5, 6)
  })
})

describe('GLB normal export — omissions and controls', () => {
  it('omits normalTexture and tangents for disabled, zero-strength and absent layers', async () => {
    const { document: plain, textureId } = docWithPage({})
    const bytes = normalPngBytes([200, 90, 40], false)
    const variants: ProjectDocument[] = [
      plain,
      assignNormalMap(plain, textureId, bytes, { enabled: false }),
      assignNormalMap(plain, textureId, bytes, { strength: 0 }),
    ]
    for (const document of variants) {
      const buffer = await exportProjectGlb(document, { mode: 'model-only' })
      await expectValid(buffer)
      const glb = parseGlb(buffer)
      expect((glb.json.materials as any[]).some((m) => m.normalTexture)).toBe(false)
      expect(primitivesOf(glb).some((p) => p.attributes.TANGENT !== undefined)).toBe(false)
      // Colour image only.
      expect(glb.json.images).toHaveLength(1)
      const counts = countModelExport(document)
      expect(counts.normalTextures).toBe(0)
      expect(counts.tangentAccessors).toBe(0)
      expect(counts.triangles).toBe(countModelExport(plain).triangles)
      expectCountsEqualBudget(document, glb)
    }
  })

  it('omits the binding on unlit textured surfaces', async () => {
    const { document: base, textureId } = docWithPage({ unlit: true })
    const document = assignNormalMap(base, textureId, normalPngBytes([200, 90, 40], false), {
      strength: 2,
    })
    const buffer = await exportProjectGlb(document, { mode: 'model-only' })
    await expectValid(buffer)
    const glb = parseGlb(buffer)
    const unlit = (glb.json.materials as any[]).find((m) => m.extensions?.KHR_materials_unlit)
    expect(unlit).toBeDefined()
    expect(unlit.normalTexture).toBeUndefined()
    expect(primitivesOf(glb).some((p) => p.attributes.TANGENT !== undefined)).toBe(false)
    expect(countModelExport(document).normalTextures).toBe(0)
    expectCountsEqualBudget(document, glb)
  })

  it('keeps mirrored geometry tangents consistent with its UV gradient', async () => {
    const { document: base, textureId } = docWithPage({})
    const assigned = assignNormalMap(base, textureId, normalPngBytes([200, 90, 40], false), {
      strength: 1.25,
    })
    const document = mirrorPart(assigned, 'part-a', 'x', {
      id: 'part-mirror',
      name: 'Mirrored',
    }).document
    const buffer = await exportProjectGlb(document, { mode: 'model-only' })
    await expectValid(buffer)
    const glb = parseGlb(buffer)
    expectTangentsConsistent(glb)
    expect(glb.json.meshes.length).toBeGreaterThanOrEqual(2)
    expect(countModelExport(document).normalTextures).toBeGreaterThanOrEqual(1)
    expectCountsEqualBudget(document, glb)
  })
})

describe('GLB normal export — mode parity', () => {
  function pngDocument(): ProjectDocument {
    const { document: base, textureId } = docWithPage({})
    return assignNormalMap(base, textureId, normalPngBytes([200, 90, 40], false), {
      strength: 1.75,
    })
  }

  it('matches bindings across model-only, animated and shared-rig builds', async () => {
    const document = withClip(pngDocument())
    const modelOnly = parseGlb(await exportProjectGlb(document, { mode: 'model-only' }))
    const animated = parseGlb(await exportProjectGlb(document))
    expect(bindingSummary(animated)).toEqual(bindingSummary(modelOnly))
    expect((animated.json.animations ?? []).length).toBeGreaterThan(0)
    expectTangentsConsistent(animated)
    expectCountsEqualBudget(document, modelOnly)

    const group = createGroup({
      id: 'group-rig',
      name: 'Rig',
      transform: createIdentityTransform(),
    })
    const rigBase: ProjectDocument = {
      ...document,
      groups: [group],
      parts: document.parts.map((p) => ({ ...p, parentGroupId: group.id })),
    }
    const rig = captureSharedRig(rigBase, group.id, 'car')
    const rigModel = parseGlb(await exportProjectGlb(rig, { mode: 'model-only' }))
    const rigAnimated = parseGlb(await exportProjectGlb(rig))
    expect(bindingSummary(rigModel)).toEqual(bindingSummary(modelOnly))
    expect(bindingSummary(rigAnimated)).toEqual(bindingSummary(modelOnly))
    expectTangentsConsistent(rigModel)
    expectCountsEqualBudget(rig, rigModel)
  })

  it('keeps animation-library exports free of images, textures and materials', async () => {
    const document = withClip(pngDocument())
    const group = createGroup({
      id: 'group-rig',
      name: 'Rig',
      transform: createIdentityTransform(),
    })
    const rigBase: ProjectDocument = {
      ...document,
      groups: [group],
      parts: document.parts.map((p) => ({ ...p, parentGroupId: group.id })),
      // Library clips must target registered controls (the rig group).
      clips: (document.clips ?? []).map((clip) => ({
        ...clip,
        tracks: clip.tracks.map((track) => ({ ...track, nodeId: group.id })),
      })),
    }
    const rig = captureSharedRig(rigBase, group.id, 'car')
    const buffer = await exportProjectGlb(rig, {
      mode: 'animation-library',
      clipIds: ['clip-1'],
    })
    await expectValid(buffer)
    const glb = parseGlb(buffer)
    expect(glb.json.images ?? []).toHaveLength(0)
    expect(glb.json.textures ?? []).toHaveLength(0)
    expect(glb.json.materials ?? []).toHaveLength(0)
    expect(glb.json.meshes ?? []).toHaveLength(0)
    expect((glb.json.animations ?? []).length).toBeGreaterThan(0)
  })
})
