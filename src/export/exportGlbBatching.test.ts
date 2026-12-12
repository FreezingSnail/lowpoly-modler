import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createIdentityTransform,
  createProject,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { allocateUv } from '../paint/allocateUv'
import { derivePartGeometry } from '../viewport/meshGeometry'
import { createAnimatedExportScene, exportProjectGlb } from './exportGlb'

/**
 * E2 (lowpoly-modler-xrj.2): one GLB primitive per compatible surface per
 * part mesh. Triangles are bucketed by resolved material identity +
 * sidedness in first-use order; corner attributes and within-bucket
 * triangle order are preserved bit-for-bit vs the viewport derivation.
 *
 * Material-key study: `materialKeyForFace` (meshGeometry.ts) is
 * `solid:<resolvedColor>` / `texture:<id>` plus `:two-sided`, and does NOT
 * encode a named-material `materialId`. Export bucket keys therefore extend
 * the derived key with the resolved binding id export-side only (viewport
 * derivation untouched), so distinct named-material bindings with equal
 * colours stay separate surfaces per the shared contract.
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

// --- GLB decoding helpers ---

function parseGlb(buffer: ArrayBuffer): { json: Record<string, any>; bin: Uint8Array } {
  const view = new DataView(buffer)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  let offset = 12
  let json: Record<string, any> | null = null
  let bin: Uint8Array | null = null
  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const start = offset + 8
    if (type === 0x4e4f534a) {
      json = JSON.parse(
        new TextDecoder().decode(new Uint8Array(buffer, start, length)).replace(/\0+$/u, ''),
      ) as Record<string, any>
    } else if (type === 0x004e4942) {
      bin = new Uint8Array(buffer, start, length)
    }
    offset = start + length
  }
  if (json === null || bin === null) throw new Error('GLB missing JSON/BIN chunk')
  return { json, bin }
}

function componentSize(componentType: number): number {
  switch (componentType) {
    case 5121:
    case 5120:
      return 1
    case 5123:
    case 5122:
      return 2
    case 5125:
    case 5126:
      return 4
    default:
      throw new Error(`unsupported component type ${componentType}`)
  }
}

function itemSize(type: string): number {
  switch (type) {
    case 'SCALAR':
      return 1
    case 'VEC2':
      return 2
    case 'VEC3':
      return 3
    case 'VEC4':
      return 4
    default:
      throw new Error(`unsupported accessor type ${type}`)
  }
}

function readAccessor(json: Record<string, any>, bin: Uint8Array, index: number): number[] {
  const accessor = json.accessors[index]
  const bufferView = json.bufferViews[accessor.bufferView]
  const size = componentSize(accessor.componentType)
  const width = itemSize(accessor.type)
  const stride = bufferView.byteStride ?? size * width
  const start = (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
  const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  const values: number[] = []
  for (let element = 0; element < accessor.count; element += 1) {
    for (let component = 0; component < width; component += 1) {
      const at = start + element * stride + component * size
      switch (accessor.componentType) {
        case 5126:
          values.push(view.getFloat32(at, true))
          break
        case 5125:
          values.push(view.getUint32(at, true))
          break
        case 5123:
          values.push(view.getUint16(at, true))
          break
        case 5121:
          values.push(view.getUint8(at))
          break
        default:
          throw new Error(`unsupported component type ${accessor.componentType}`)
      }
    }
  }
  return values
}

interface DecodedTriangle {
  positions: [number, number, number][]
  normals: [number, number, number][]
  uvs: [number, number][]
}

function primitiveTriangles(
  json: Record<string, any>,
  bin: Uint8Array,
  primitive: Record<string, any>,
): DecodedTriangle[] {
  const positions = readAccessor(json, bin, primitive.attributes.POSITION)
  const normals = readAccessor(json, bin, primitive.attributes.NORMAL)
  const uvs =
    primitive.attributes.TEXCOORD_0 === undefined
      ? []
      : readAccessor(json, bin, primitive.attributes.TEXCOORD_0)
  const indices =
    primitive.indices === undefined
      ? positions.map((_, i) => i)
      : readAccessor(json, bin, primitive.indices)
  const triangles: DecodedTriangle[] = []
  for (let i = 0; i < indices.length; i += 3) {
    const corners = [indices[i], indices[i + 1], indices[i + 2]]
    triangles.push({
      positions: corners.map((c) => [
        positions[c * 3],
        positions[c * 3 + 1],
        positions[c * 3 + 2],
      ]) as DecodedTriangle['positions'],
      normals: corners.map((c) => [
        normals[c * 3],
        normals[c * 3 + 1],
        normals[c * 3 + 2],
      ]) as DecodedTriangle['normals'],
      uvs: corners.map((c) =>
        uvs.length === 0 ? [0, 0] : [uvs[c * 2], uvs[c * 2 + 1]],
      ) as DecodedTriangle['uvs'],
    })
  }
  return triangles
}

function primitivesForNode(
  json: Record<string, any>,
  name: string,
): Record<string, any>[] {
  const node = json.nodes.find((candidate: Record<string, any>) => candidate.name === name)
  expect(node, `node ${name}`).toBeDefined()
  return json.meshes[node.mesh].primitives as Record<string, any>[]
}

function triangleKey(triangle: DecodedTriangle): string {
  const fmt = (values: readonly number[]) => values.map((v) => v.toFixed(4)).join(',')
  return [
    ...triangle.positions.map(fmt),
    ...triangle.normals.map(fmt),
    ...triangle.uvs.map(fmt),
  ].join('|')
}

function sortedMultiset(triangles: readonly DecodedTriangle[]): string[] {
  return triangles.map(triangleKey).sort()
}

/** Expected triangles straight from the viewport derivation (export UV rewrite = imageUvs). */
function expectedTriangles(part: PartRecord, materials?: ProjectDocument['materials']): DecodedTriangle[] {
  const derived = derivePartGeometry(part, materials)
  return derived.triangles.map((triangle) => ({
    positions: triangle.positions.map((p) => [p.x, p.y, p.z]) as DecodedTriangle['positions'],
    normals: triangle.cornerNormals.map((n) => [n.x, n.y, n.z]) as DecodedTriangle['normals'],
    uvs: (triangle.imageUvs === null
      ? [
          [0, 0],
          [0, 0],
          [0, 0],
        ]
      : triangle.imageUvs.map((uv) => [uv.u, uv.v])) as DecodedTriangle['uvs'],
  }))
}

/** Expected triangles for one derived materialKey, in derivation order. */
function expectedTrianglesForKey(
  part: PartRecord,
  materialKey: string,
  materials?: ProjectDocument['materials'],
): DecodedTriangle[] {
  const derived = derivePartGeometry(part, materials)
  const byIndex = new Map(derived.triangles.map((t, i) => [t.triangleIndex, i] as const))
  const expected = expectedTriangles(part, materials)
  const picked: DecodedTriangle[] = []
  for (const span of derived.faceSpans) {
    if (span.materialKey !== materialKey) continue
    for (let t = span.start; t < span.start + span.count; t += 1) {
      picked.push(expected[byIndex.get(t)!])
    }
  }
  return picked
}

const COLOR_A: Rgba = [200, 30, 30, 255]
const COLOR_B: Rgba = [30, 30, 200, 255]

function alternatingBoxPart(): PartRecord {
  const base = createPrimitivePart({
    id: 'part-interleaved',
    name: 'Interleaved box',
    kind: 'box',
  })
  // Box face order: bottom, top, front, back, right, left -> A B A B A B spans.
  return {
    ...base,
    mesh: {
      vertices: base.mesh.vertices,
      faces: base.mesh.faces.map((face, i) => ({
        ...face,
        baseColor: (i % 2 === 0 ? COLOR_A : COLOR_B) as Rgba,
      })),
    },
  }
}

describe('batched GLB primitives per compatible surface (E2)', () => {
  it('batches interleaved A/B/A spans into 2 primitives in first-use order', async () => {
    const part = alternatingBoxPart()
    const document = createProject({
      id: 'project-interleaved',
      name: 'Interleaved',
      parts: [part],
    })
    const { json, bin } = parseGlb(await exportProjectGlb(document))
    const primitives = primitivesForNode(json, 'Interleaved box')

    expect(primitives).toHaveLength(2)
    const materialNames = primitives.map(
      (primitive) => json.materials[primitive.material].name,
    )
    expect(materialNames).toEqual([
      `solid:${COLOR_A.join(',')}`,
      `solid:${COLOR_B.join(',')}`,
    ])

    // Within-bucket ordered corners (winding preserved) match derivation subsequence.
    const expectedA = expectedTrianglesForKey(part, `solid:${COLOR_A.join(',')}`)
    const expectedB = expectedTrianglesForKey(part, `solid:${COLOR_B.join(',')}`)
    expect(expectedA).toHaveLength(6)
    expect(expectedB).toHaveLength(6)
    expect(sortedMultiset(primitiveTriangles(json, bin, primitives[0]))).toEqual(
      sortedMultiset(expectedA),
    )
    expect(primitiveTriangles(json, bin, primitives[0]).map(triangleKey)).toEqual(
      expectedA.map(triangleKey),
    )
    expect(primitiveTriangles(json, bin, primitives[1]).map(triangleKey)).toEqual(
      expectedB.map(triangleKey),
    )

    // Overall triangle multiset identical to derivation.
    const decodedAll = primitives.flatMap((primitive) =>
      primitiveTriangles(json, bin, primitive),
    )
    expect(sortedMultiset(decodedAll)).toEqual(sortedMultiset(expectedTriangles(part)))
  })

  it('exports a single-colour box as 1 primitive / 12 triangles', async () => {
    const part = createPrimitivePart({
      id: 'part-box',
      name: 'Box',
      kind: 'box',
      baseColor: COLOR_A,
    })
    const document = createProject({
      id: 'project-box',
      name: 'Box project',
      parts: [part],
    })
    const { json, bin } = parseGlb(await exportProjectGlb(document))
    const primitives = primitivesForNode(json, 'Box')
    expect(primitives).toHaveLength(1)
    const triangles = primitiveTriangles(json, bin, primitives[0])
    expect(triangles).toHaveLength(12)
    expect(sortedMultiset(triangles)).toEqual(sortedMultiset(expectedTriangles(part)))
  })

  it('exports a single-quad card as 1 two-sided primitive / 2 triangles', async () => {
    const part = createPrimitivePart({
      id: 'part-card',
      name: 'Card',
      kind: 'plane',
      baseColor: COLOR_A,
    })
    const document = createProject({
      id: 'project-card',
      name: 'Card project',
      parts: [part],
    })
    const { json, bin } = parseGlb(await exportProjectGlb(document))
    const primitives = primitivesForNode(json, 'Card')
    expect(primitives).toHaveLength(1)
    const material = json.materials[primitives[0].material]
    expect(material.name).toContain(':two-sided')
    expect(material.doubleSided).toBe(true)
    expect(primitiveTriangles(json, bin, primitives[0])).toHaveLength(2)
  })

  it('preserves winding and normals for a negative-scale part', async () => {
    const base = createPrimitivePart({
      id: 'part-neg',
      name: 'Negative box',
      kind: 'box',
      baseColor: COLOR_A,
    })
    const part: PartRecord = {
      ...base,
      scale: { x: -1, y: 1, z: 1 },
    }
    const document = createProject({
      id: 'project-neg',
      name: 'Negative project',
      parts: [part],
    })
    const { json, bin } = parseGlb(await exportProjectGlb(document))
    const primitives = primitivesForNode(json, 'Negative box')
    expect(primitives).toHaveLength(1)
    const decoded = primitiveTriangles(json, bin, primitives[0])
    // Ordered corners preserved vs derivation (index order untouched by node scale).
    expect(decoded.map(triangleKey)).toEqual(expectedTriangles(part).map(triangleKey))
  })

  it('preserves per-corner UVs at cylinder seams', async () => {
    const part = createPrimitivePart({
      id: 'part-cylinder',
      name: 'Cylinder',
      kind: 'cylinder',
      segments: 8,
    })
    const start = createProject({
      id: 'project-cylinder',
      name: 'Cylinder project',
      parts: [part],
    })
    const document = allocateUv(
      start,
      part.id,
      part.mesh.faces.map((face) => face.id),
    ).document
    const mappedPart = document.parts.find((candidate) => candidate.id === part.id)!
    const { json, bin } = parseGlb(await exportProjectGlb(document))
    const primitives = primitivesForNode(json, 'Cylinder')

    const decodedAll = primitives.flatMap((primitive) =>
      primitiveTriangles(json, bin, primitive),
    )
    const expected = expectedTriangles(mappedPart)
    expect(decodedAll.length).toBe(expected.length)
    expect(sortedMultiset(decodedAll)).toEqual(sortedMultiset(expected))

    // Seam: duplicated seam corners share a position but carry different
    // u values (atlas-slot extremes, not literal 0/1).
    const usByPosition = new Map<string, Set<string>>()
    for (const triangle of decodedAll) {
      triangle.positions.forEach((position, corner) => {
        const key = position.map((v) => v.toFixed(4)).join(',')
        const us = usByPosition.get(key) ?? new Set<string>()
        us.add(triangle.uvs[corner][0].toFixed(4))
        usByPosition.set(key, us)
      })
    }
    expect([...usByPosition.values()].some((us) => us.size > 1)).toBe(true)
  })

  it('keeps distinct named-material bindings with equal colours separate', async () => {
    const color: Rgba = [200, 30, 30, 255]
    const base = createPrimitivePart({
      id: 'part-named-batch',
      name: 'Named batch box',
      kind: 'box',
      baseColor: color,
    })
    // Face order bottom, top, front, back, right, left:
    // mat-a, mat-b, mat-a, mat-b, unassigned, unassigned (all same colour bytes).
    const bindingByIndex = ['mat-a', 'mat-b', 'mat-a', 'mat-b', null, null] as const
    const part: PartRecord = {
      ...base,
      mesh: {
        vertices: base.mesh.vertices,
        faces: base.mesh.faces.map((face, i) => ({
          ...face,
          ...(bindingByIndex[i] === null ? {} : { materialId: bindingByIndex[i]! }),
        })),
      },
    }
    const document = createProject({
      id: 'project-named-batch',
      name: 'Named batch',
      parts: [part],
      materials: [
        { id: 'mat-a', name: 'A', color },
        { id: 'mat-b', name: 'B', color },
      ],
    })
    const { json, bin } = parseGlb(await exportProjectGlb(document))
    const primitives = primitivesForNode(json, 'Named batch box')

    // Binding identity preserved: mat-a bucket, mat-b bucket, unassigned bucket.
    expect(primitives).toHaveLength(3)
    const materialIndices = primitives.map((primitive) => primitive.material)
    expect(new Set(materialIndices).size).toBe(3)
    for (const primitive of primitives) {
      expect(primitiveTriangles(json, bin, primitive)).toHaveLength(4)
    }
    const decodedAll = primitives.flatMap((primitive) =>
      primitiveTriangles(json, bin, primitive),
    )
    expect(sortedMultiset(decodedAll)).toEqual(
      sortedMultiset(expectedTriangles(part, document.materials)),
    )
  })

  it('demo: seven single-material parts give seven primitives and 84 triangles', async () => {
    const parts = Array.from({ length: 7 }, (_, i) =>
      createPrimitivePart({
        id: `part-chair-${i}`,
        name: `Chair part ${i}`,
        kind: 'box',
        baseColor: [40 + i * 20, 90, 60, 255] as Rgba,
      }),
    )
    const document = createProject({
      id: 'project-chair',
      name: 'Chair',
      parts,
    })
    const { json, bin } = parseGlb(await exportProjectGlb(document))

    let primitiveCount = 0
    let triangleCount = 0
    for (const mesh of json.meshes as Record<string, any>[]) {
      primitiveCount += mesh.primitives.length
      for (const primitive of mesh.primitives) {
        triangleCount += primitiveTriangles(json, bin, primitive).length
      }
    }
    expect(primitiveCount).toBe(7)
    expect(triangleCount).toBe(84)
  })

  it('batches groups in the animated export scene builder', () => {
    const part = alternatingBoxPart()
    const document = createProject({
      id: 'project-animated-batch',
      name: 'Animated batch',
      parts: [part],
    })
    const built = createAnimatedExportScene(document, [])
    try {
      const bodies = built.scene.children.flatMap((carrier) =>
        (carrier.children ?? []).filter((child) => child.type === 'Mesh'),
      )
      expect(bodies).toHaveLength(1)
      const mesh = bodies[0] as import('three').Mesh
      const materials = mesh.material as import('three').Material[]
      expect(materials).toHaveLength(2)
      expect(mesh.geometry.groups).toHaveLength(2)
      expect(mesh.geometry.index).not.toBeNull()
      const groupTriangles = mesh.geometry.groups.map((group) => group.count / 3)
      expect(groupTriangles).toEqual([6, 6])
    } finally {
      built.dispose()
    }
  })

  it('preserves zero primitives for an empty part', async () => {
    const identity = createIdentityTransform()
    const part: PartRecord = {
      id: 'part-empty',
      name: 'Empty part',
      parentGroupId: null,
      position: identity.position,
      rotation: identity.rotation,
      scale: identity.scale,
      pivot: identity.pivot,
      mesh: { vertices: [], faces: [] },
    }
    const document = createProject({
      id: 'project-empty',
      name: 'Empty project',
      parts: [part],
    })
    const { json } = parseGlb(await exportProjectGlb(document))
    const node = json.nodes?.find(
      (candidate: Record<string, any>) => candidate.name === 'Empty part',
    )
    const mesh =
      node?.mesh === undefined ? undefined : json.meshes[node.mesh]
    // Current behaviour: exporter skips the group-less multi-material mesh.
    expect(mesh?.primitives?.length ?? 0).toBe(0)
  })
})
