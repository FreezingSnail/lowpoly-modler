import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { decode as decodePng, encode as encodePng } from 'fast-png'
import validator from 'gltf-validator'
import {
  createGroup,
  createPart,
  createProject,
  createIdentityTransform,
  type MappedFace,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { createPrimitivePart } from '../editor/primitives'
import { allocateUv, PROJECT_ATLAS_TEXTURE_ID } from '../paint/allocateUv'
import { mirrorPart } from '../editor/copyPart'
import { createExportScene, exportProjectGlb } from './exportGlb'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from '../scripting/liveEditorApi'

const TEXTURE_WIDTH = 4
const TEXTURE_HEIGHT = 4
const SOURCE_UVS = [
  { u: 0.1, v: 0.2 },
  { u: 0.9, v: 0.2 },
  { u: 0.8, v: 0.9 },
  { u: 0.2, v: 0.8 },
]

function testTexturePixels(): Uint8Array {
  const pixels = new Uint8Array(TEXTURE_WIDTH * TEXTURE_HEIGHT * 4)
  for (let row = 0; row < TEXTURE_HEIGHT; row += 1) {
    for (let column = 0; column < TEXTURE_WIDTH; column += 1) {
      const offset = (row * TEXTURE_WIDTH + column) * 4
      pixels[offset] = 10 + row * 50
      pixels[offset + 1] = 10 + column * 50
      pixels[offset + 2] = 200
      pixels[offset + 3] = 255
    }
  }
  return pixels
}

function paintedBoxMesh(textureId: string): Mesh {
  const mesh = createBoxMesh({ idPrefix: 'part-painted' })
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
      uvs: SOURCE_UVS.map((uv) => ({ ...uv })),
    }
    return mapped
  })

  return { vertices: mesh.vertices, faces }
}

function createFixture(): ProjectDocument {
  const textureId = 'texture-painted'
  const group = createGroup({
    id: 'group-asset',
    name: 'Asset group',
    transform: {
      ...createIdentityTransform(),
      position: { x: 3, y: 0, z: 0 },
    },
  })

  const source = createPart({
    id: 'part-painted',
    name: 'Painted box',
    parentGroupId: group.id,
    transform: {
      ...createIdentityTransform(),
      position: { x: 0, y: 0.5, z: 0 },
      scale: { x: 2, y: 1, z: 1 },
      pivot: { x: 0.5, y: 0, z: 0 },
    },
    mesh: paintedBoxMesh(textureId),
  })

  const base = createProject({
    id: 'project-export',
    name: 'Export fixture',
    groups: [group],
    parts: [source],
    textures: [
      {
        id: textureId,
        ownerPartId: source.id,
        width: TEXTURE_WIDTH,
        height: TEXTURE_HEIGHT,
        pixels: testTexturePixels(),
      },
    ],
  })

  return mirrorPart(base, source.id, 'x', {
    id: 'part-mirror',
    name: 'Mirrored box',
  }).document
}

class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number

  constructor(
    data: Uint8ClampedArray | Uint8Array | number[],
    width: number,
    height: number,
  ) {
    this.data =
      data instanceof Uint8ClampedArray
        ? data
        : new Uint8ClampedArray(data as ArrayLike<number>)
    this.width = width
    this.height = height
  }
}

/** Minimal canvas surface for GLTFExporter's DataTexture image path. */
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

interface GlbChunks {
  json: Record<string, any>
  bin: Uint8Array
}

function parseGlb(buffer: ArrayBuffer): GlbChunks {
  const view = new DataView(buffer)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  expect(view.getUint32(4, true)).toBe(2)
  expect(view.getUint32(8, true)).toBe(buffer.byteLength)

  let offset = 12
  let json: Record<string, any> | null = null
  let bin: Uint8Array | null = null

  while (offset < buffer.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const start = offset + 8
    const bytes = new Uint8Array(buffer, start, length)

    if (type === 0x4e4f534a) {
      const text = new TextDecoder().decode(bytes).replace(/\0+$/u, '')
      json = JSON.parse(text) as Record<string, any>
    } else if (type === 0x004e4942) {
      bin = bytes
    }

    offset = start + length
  }

  if (json === null || bin === null) {
    throw new Error('GLB is missing its JSON or BIN chunk')
  }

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

function readAccessor(
  json: Record<string, any>,
  bin: Uint8Array,
  index: number,
): number[] {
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

function multiplyMatrices(a: number[], b: number[]): number[] {
  const result = new Array<number>(16).fill(0)
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0
      for (let index = 0; index < 4; index += 1) {
        sum += a[index * 4 + row] * b[column * 4 + index]
      }
      result[column * 4 + row] = sum
    }
  }
  return result
}

function nodeLocalMatrix(node: Record<string, any>): number[] {
  if (Array.isArray(node.matrix)) {
    return node.matrix as number[]
  }

  const [tx, ty, tz] = (node.translation as number[] | undefined) ?? [0, 0, 0]
  const [x, y, z, w] = (node.rotation as number[] | undefined) ?? [0, 0, 0, 1]
  const [sx, sy, sz] = (node.scale as number[] | undefined) ?? [1, 1, 1]
  const xx = x * x
  const yy = y * y
  const zz = z * z
  const xy = x * y
  const xz = x * z
  const yz = y * z
  const wx = w * x
  const wy = w * y
  const wz = w * z

  return [
    (1 - 2 * (yy + zz)) * sx,
    2 * (xy + wz) * sx,
    2 * (xz - wy) * sx,
    0,
    2 * (xy - wz) * sy,
    (1 - 2 * (xx + zz)) * sy,
    2 * (yz + wx) * sy,
    0,
    2 * (xz + wy) * sz,
    2 * (yz - wx) * sz,
    (1 - 2 * (xx + yy)) * sz,
    0,
    tx,
    ty,
    tz,
    1,
  ]
}

function transformPoint(matrix: number[], point: [number, number, number]) {
  const [x, y, z] = point
  return [
    matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12],
    matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13],
    matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14],
  ]
}

function worldMatrices(json: Record<string, any>): number[][] {
  const matrices: number[][] = []
  const visit = (nodeIndex: number, parent: number[]): void => {
    const node = json.nodes[nodeIndex]
    const matrix = multiplyMatrices(parent, nodeLocalMatrix(node))
    matrices[nodeIndex] = matrix
    for (const child of (node.children as number[] | undefined) ?? []) {
      visit(child, matrix)
    }
  }

  for (const root of (json.scenes[json.scene].nodes as number[] | undefined) ??
    []) {
    visit(root, [
      1, 0, 0, 0,
      0, 1, 0, 0,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ])
  }

  return matrices
}

function primitiveTriangles(
  json: Record<string, any>,
  bin: Uint8Array,
  primitive: Record<string, any>,
): { positions: number[][]; normals: number[][]; uvs: number[][] } {
  const positions = readAccessor(json, bin, primitive.attributes.POSITION)
  const normals = readAccessor(json, bin, primitive.attributes.NORMAL)
  const uvs =
    primitive.attributes.TEXCOORD_0 === undefined
      ? []
      : readAccessor(json, bin, primitive.attributes.TEXCOORD_0)
  const indices =
    primitive.indices === undefined
      ? positions.map((_, index) => index)
      : readAccessor(json, bin, primitive.indices)

  const positionTriples = indices.map((index) => [
    positions[index * 3],
    positions[index * 3 + 1],
    positions[index * 3 + 2],
  ])
  const normalTriples = indices.map((index) => [
    normals[index * 3],
    normals[index * 3 + 1],
    normals[index * 3 + 2],
  ])
  const uvPairs = indices.map((index) => [
    uvs.length === 0 ? 0 : uvs[index * 2],
    uvs.length === 0 ? 0 : uvs[index * 2 + 1],
  ])

  return { positions: positionTriples, normals: normalTriples, uvs: uvPairs }
}

function expectedFanUvs(part: PartRecord): number[][] {
  const face = part.mesh.faces.find((candidate) => candidate.textureId !== null)
  if (face === undefined || face.textureId === null) {
    throw new Error('fixture part has no mapped face')
  }

  const corners = face.uvs
  const order = [0, 1, 2, 0, 2, 3]
  return order.map((corner) => [corners[corner].u, corners[corner].v])
}

function materialName(
  json: Record<string, any>,
  primitive: Record<string, any>,
): string {
  return json.materials[primitive.material].name as string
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

describe('createExportScene', () => {
  it('builds an asset-only hierarchy with pivots, flat normals and image UVs', () => {
    const document = createFixture()
    const built = createExportScene(document)

    try {
      expect(built.scene.name).toBe('Export fixture')
      expect(built.scene.children).toHaveLength(1)
      const group = built.scene.children[0]
      expect(group.name).toBe('Asset group')
      expect(group.children).toHaveLength(2)
      expect(group.children.map((child) => child.name).sort()).toEqual([
        'Mirrored box',
        'Painted box',
      ])

      const painted = group.children.find(
        (child) => child.name === 'Painted box',
      ) as import('three').Mesh
      const mirrored = group.children.find(
        (child) => child.name === 'Mirrored box',
      ) as import('three').Mesh

      // Rendered pivot transform: the part origin sits at position - scale*pivot.
      expect(painted.matrix.elements[12]).toBeCloseTo(-1)
      expect(painted.matrix.elements[13]).toBeCloseTo(0.5)
      expect(painted.matrix.elements[14]).toBeCloseTo(0)
      expect(mirrored.matrix.elements[12]).toBeCloseTo(1)

      const uv = painted.geometry.getAttribute('uv')
      const materials = painted.material as import('three').MeshStandardMaterial[]
      const mappedGroup = painted.geometry.groups.find(
        (group) => materials[group.materialIndex!].name === 'texture:texture-painted',
      )
      expect(mappedGroup).toBeDefined()
      // Geometry is indexed (one index buffer, bucket-contiguous groups):
      // group offsets are index-buffer positions, resolved to attribute
      // vertices through the index.
      const index = painted.geometry.index
      expect(index).not.toBeNull()
      const uvStart = index!.getX(mappedGroup!.start)
      expect(uv.getX(uvStart)).toBeCloseTo(SOURCE_UVS[0].u)
      expect(uv.getY(uvStart)).toBeCloseTo(SOURCE_UVS[0].v)
      expect(uv.getX(index!.getX(mappedGroup!.start + 2))).toBeCloseTo(SOURCE_UVS[2].u)
      expect(uv.getY(index!.getX(mappedGroup!.start + 2))).toBeCloseTo(SOURCE_UVS[2].v)

      const normals = painted.geometry.getAttribute('normal')
      const positions = painted.geometry.getAttribute('position')
      for (let triangle = 0; triangle < normals.count / 3; triangle += 1) {
        const base = triangle * 3
        expect(normals.getX(base)).toBeCloseTo(normals.getX(base + 1))
        expect(normals.getY(base)).toBeCloseTo(normals.getY(base + 1))
        expect(normals.getZ(base)).toBeCloseTo(normals.getZ(base + 1))

        const a = [0, 1, 2].map((corner) => [
          positions.getX(base + corner),
          positions.getY(base + corner),
          positions.getZ(base + corner),
        ])
        const edge1 = a[1].map((value, axis) => value - a[0][axis])
        const edge2 = a[2].map((value, axis) => value - a[0][axis])
        const cross = [
          edge1[1] * edge2[2] - edge1[2] * edge2[1],
          edge1[2] * edge2[0] - edge1[0] * edge2[2],
          edge1[0] * edge2[1] - edge1[1] * edge2[0],
        ]
        const length = Math.hypot(...cross)
        for (let corner = 0; corner < 3; corner += 1) {
          const dot =
            (cross[0] * normals.getX(base + corner) +
              cross[1] * normals.getY(base + corner) +
              cross[2] * normals.getZ(base + corner)) /
            length
          expect(dot).toBeGreaterThan(0.999)
        }
      }

      const texture = (painted.material as import('three').MeshStandardMaterial[])
        .find((material) => material.map !== null)?.map
      expect(texture).not.toBeNull()
      expect(texture!.flipY).toBe(false)
      expect(texture!.image).toMatchObject({
        width: TEXTURE_WIDTH,
        height: TEXTURE_HEIGHT,
      })
      expect(
        (texture!.image as { data: Uint8Array }).data.slice(0, 4),
      ).toEqual(testTexturePixels().slice(0, 4))
    } finally {
      built.dispose()
    }
  })
})

describe('exportProjectGlb', () => {
  it('writes a self-contained GLB with hierarchy, units, normals, UVs and images', async () => {
    const document = createFixture()
    const buffer = await exportProjectGlb(document)
    const { json, bin } = parseGlb(buffer)

    expect(json.asset.version).toBe('2.0')
    expect(json.buffers).toHaveLength(1)
    expect(json.buffers[0].uri).toBeUndefined()
    expect(json.images).toHaveLength(document.textures.length)
    for (const image of json.images) {
      expect(image.uri).toBeUndefined()
      expect(image.bufferView).toBeTypeOf('number')
      expect(image.mimeType).toBe('image/png')
    }

    // No editor-only cameras, helpers or grid objects leaked into the asset.
    expect(json.cameras).toBeUndefined()
    expect(json.meshes).toHaveLength(document.parts.length)
    const nodeNames = json.nodes.map((node: Record<string, any>) => node.name)
    for (const forbidden of ['Grid', 'Camera', 'Helper', 'Selection', 'Viewport']) {
      expect(nodeNames.some((name: string) => name?.includes(forbidden))).toBe(
        false,
      )
    }
    expect(nodeNames).toContain('Asset group')
    expect(nodeNames).toContain('Painted box')
    expect(nodeNames).toContain('Mirrored box')
    expect(json.scenes[json.scene].name).toBe('Export fixture')

    const matrices = worldMatrices(json)
    const nodeIndexByName = new Map<string, number>(
      json.nodes.map((node: Record<string, any>, index: number) => [
        node.name as string,
        index,
      ]),
    )

    const worldBounds: Record<string, number[]> = {}
    for (const [name, nodeIndex] of nodeIndexByName) {
      const node = json.nodes[nodeIndex]
      if (node.mesh === undefined) {
        continue
      }

      const bounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
      for (const primitive of json.meshes[node.mesh].primitives) {
        const positions = readAccessor(json, bin, primitive.attributes.POSITION)
        for (let index = 0; index < positions.length; index += 3) {
          const world = transformPoint(matrices[nodeIndex], [
            positions[index],
            positions[index + 1],
            positions[index + 2],
          ])
          for (let axis = 0; axis < 3; axis += 1) {
            bounds[axis] = Math.min(bounds[axis], world[axis])
            bounds[axis + 3] = Math.max(bounds[axis + 3], world[axis])
          }
        }
      }
      worldBounds[name] = bounds
    }

    expect(worldBounds['Painted box'][0]).toBeCloseTo(1)
    expect(worldBounds['Painted box'][3]).toBeCloseTo(3)
    expect(worldBounds['Painted box'][1]).toBeCloseTo(0)
    expect(worldBounds['Painted box'][4]).toBeCloseTo(1)
    expect(worldBounds['Painted box'][2]).toBeCloseTo(-0.5)
    expect(worldBounds['Painted box'][5]).toBeCloseTo(0.5)
    expect(worldBounds['Mirrored box'][0]).toBeCloseTo(3)
    expect(worldBounds['Mirrored box'][3]).toBeCloseTo(5)
    expect(worldBounds['Mirrored box'][1]).toBeCloseTo(0)
    expect(worldBounds['Mirrored box'][4]).toBeCloseTo(1)
    expect(worldBounds['Mirrored box'][2]).toBeCloseTo(-0.5)
    expect(worldBounds['Mirrored box'][5]).toBeCloseTo(0.5)

    // The authored group and part nodes are preserved as a hierarchy.
    const groupNode = json.nodes[nodeIndexByName.get('Asset group')!]
    expect(groupNode.children).toHaveLength(2)
    const groupMatrix = nodeLocalMatrix(groupNode)
    expect(groupMatrix[12]).toBeCloseTo(3)

    // Part matrices carry the offset pivot rather than flattening geometry.
    const paintedMatrix = nodeLocalMatrix(
      json.nodes[nodeIndexByName.get('Painted box')!],
    )
    expect(paintedMatrix[12]).toBeCloseTo(-1)
    expect(paintedMatrix[13]).toBeCloseTo(0.5)
    expect(paintedMatrix[0]).toBeCloseTo(2)
    expect(paintedMatrix[5]).toBeCloseTo(1)
    expect(paintedMatrix[10]).toBeCloseTo(1)

    const expectedUvs = new Map<string, number[][]>()
    for (const part of document.parts) {
      const face = part.mesh.faces.find(
        (candidate) => candidate.textureId !== null,
      )
      if (face !== undefined && face.textureId !== null) {
        expectedUvs.set(face.textureId, expectedFanUvs(part))
      }
    }

    let texturedPrimitiveCount = 0
    for (const [meshIndex, mesh] of json.meshes.entries()) {
      const node = json.nodes.find(
        (candidate: Record<string, any>) => candidate.mesh === meshIndex,
      )
      expect(node.name).toBeTruthy()

      for (const primitive of mesh.primitives) {
        const arrays = primitiveTriangles(json, bin, primitive)
        expect(arrays.positions.length % 3).toBe(0)

        for (let index = 0; index < arrays.positions.length; index += 3) {
          const [a, b, c] = arrays.positions.slice(index, index + 3)
          const edge1 = b.map((value, axis) => value - a[axis])
          const edge2 = c.map((value, axis) => value - a[axis])
          const cross = [
            edge1[1] * edge2[2] - edge1[2] * edge2[1],
            edge1[2] * edge2[0] - edge1[0] * edge2[2],
            edge1[0] * edge2[1] - edge1[1] * edge2[0],
          ]
          const length = Math.hypot(...cross)
          expect(length).toBeGreaterThan(0)

          for (const normal of arrays.normals.slice(index, index + 3)) {
            const dot =
              (cross[0] * normal[0] +
                cross[1] * normal[1] +
                cross[2] * normal[2]) /
              length
            expect(dot).toBeGreaterThan(0.999)
          }
        }

        const material = json.materials[primitive.material] as Record<string, any>
        if (material.pbrMetallicRoughness?.baseColorTexture === undefined) {
          continue
        }

        texturedPrimitiveCount += 1
        const name = materialName(json, primitive)
        const textureId = name.slice('texture:'.length)
        const expected = expectedUvs.get(textureId)
        expect(expected).toBeDefined()
        expect(arrays.uvs).toHaveLength(expected!.length)
        arrays.uvs.forEach((uv, index) => {
          expect(uv[0]).toBeCloseTo(expected![index][0], 6)
          expect(uv[1]).toBeCloseTo(expected![index][1], 6)
        })
      }
    }
    expect(texturedPrimitiveCount).toBe(2)
    expect(expectedUvs.size).toBe(2)

    // Embedded images decode independently to the document's top-row-first
    // pixels, so face UVs and pixels describe the same painted surface.
    for (const image of json.images) {
      const view = json.bufferViews[image.bufferView]
      const bytes = new Uint8Array(
        bin.buffer,
        bin.byteOffset + (view.byteOffset ?? 0),
        view.byteLength,
      )
      const png = decodePng(bytes)
      expect(png.width).toBe(TEXTURE_WIDTH)
      expect(png.height).toBe(TEXTURE_HEIGHT)
      expect([...png.data]).toEqual([...testTexturePixels()])
    }
  })

  it('round trips an open tube with both wall radii, flat normals and UVs', async () => {
    const tube = createPrimitivePart({
      id: 'part-tube',
      name: 'Tube',
      kind: 'tube',
    })
    const start = createProject({
      id: 'project-tube-export',
      name: 'Tube export',
      parts: [tube],
    })
    const mapped = allocateUv(
      start,
      tube.id,
      tube.mesh.faces.map((face) => face.id),
    ).document
    const buffer = await exportProjectGlb(mapped)
    const { json, bin } = parseGlb(buffer)

    expect(json.images).toHaveLength(1)
    expect(json.textures).toHaveLength(1)
    const node = json.nodes.find(
      (candidate: Record<string, any>) => candidate.name === 'Tube',
    )
    expect(node).toBeDefined()
    const primitives = json.meshes[node!.mesh].primitives as Record<
      string,
      any
    >[]

    const radii: number[] = []
    let triangleCount = 0
    for (const primitive of primitives) {
      const material = json.materials[primitive.material]
      expect(
        material.pbrMetallicRoughness.baseColorTexture.index,
      ).toBe(0)
      expect(primitive.attributes.TEXCOORD_0).toBeTypeOf('number')

      const arrays = primitiveTriangles(json, bin, primitive)
      triangleCount += arrays.positions.length / 3
      expect(arrays.uvs.every((uv) => uv.every(Number.isFinite))).toBe(true)

      for (let index = 0; index < arrays.positions.length; index += 3) {
        const [a, b, c] = arrays.positions.slice(index, index + 3)
        for (const point of [a, b, c]) {
          radii.push(Math.hypot(point[0], point[2]))
        }

        const edge1 = b.map((value, axis) => value - a[axis])
        const edge2 = c.map((value, axis) => value - a[axis])
        const cross = [
          edge1[1] * edge2[2] - edge1[2] * edge2[1],
          edge1[2] * edge2[0] - edge1[0] * edge2[2],
          edge1[0] * edge2[1] - edge1[1] * edge2[0],
        ]
        const length = Math.hypot(...cross)
        expect(length).toBeGreaterThan(0)
        for (const normal of arrays.normals.slice(index, index + 3)) {
          const dot =
            (cross[0] * normal[0] +
              cross[1] * normal[1] +
              cross[2] * normal[2]) /
            length
          expect(dot).toBeGreaterThan(0.999)
        }
      }
    }

    // 32 quads export as 64 triangles. The bore stays open at both ends: no
    // exported corner reaches the axis, while both wall radii are present.
    expect(triangleCount).toBe(64)
    expect(Math.min(...radii)).toBeCloseTo(0.38)
    expect(Math.max(...radii)).toBeCloseTo(0.5)
  })

  it('exports one-face cards double-sided and multi-face solids front-sided', async () => {
    const card = createPrimitivePart({
      id: 'part-card',
      name: 'Flame card',
      kind: 'plane',
    })
    const solid = createPrimitivePart({
      id: 'part-solid',
      name: 'Solid box',
      kind: 'box',
    })
    const document = createProject({
      id: 'project-side-export',
      name: 'Side export',
      parts: [card, solid],
    })

    const buffer = await exportProjectGlb(document)
    const { json } = parseGlb(buffer)

    const materialsFor = (name: string): Record<string, any>[] => {
      const node = json.nodes.find(
        (candidate: Record<string, any>) => candidate.name === name,
      )
      expect(node).toBeDefined()
      return (json.meshes[node!.mesh].primitives as Record<string, any>[]).map(
        (primitive) => json.materials[primitive.material],
      )
    }

    // A plane is a one-face part, so the exporter emits doubleSided true and
    // the card is visible from either side just like the editor viewport.
    expect(card.mesh.faces).toHaveLength(1)
    const cardMaterials = materialsFor('Flame card')
    expect(cardMaterials.length).toBeGreaterThan(0)
    for (const material of cardMaterials) {
      expect(material.doubleSided).toBe(true)
    }

    // Ordinary solids keep the glTF default (front side only); the exporter
    // omits doubleSided for them, which also validates the false case.
    expect(solid.mesh.faces.length).toBeGreaterThan(1)
    for (const material of materialsFor('Solid box')) {
      expect(material.doubleSided).toBeUndefined()
    }

    const validation = await validator.validateBytes(new Uint8Array(buffer), {
      maxIssues: 0,
    })
    expect(validation.issues.numErrors).toBe(0)
  })

  it('round trips a chamfered box with flat outward normals and UVs', async () => {
    const part = createPrimitivePart({
      id: 'part-chamfered',
      name: 'Chamfered Box',
      kind: 'chamfered-box',
    })
    const start = createProject({
      id: 'project-chamfered-export',
      name: 'Chamfered export',
      parts: [part],
    })
    const mapped = allocateUv(
      start,
      part.id,
      part.mesh.faces.map((face) => face.id),
    ).document
    const buffer = await exportProjectGlb(mapped)
    const { json, bin } = parseGlb(buffer)

    expect(json.images).toHaveLength(1)
    expect(json.textures).toHaveLength(1)
    const node = json.nodes.find(
      (candidate: Record<string, any>) => candidate.name === 'Chamfered Box',
    )
    expect(node).toBeDefined()
    const primitives = json.meshes[node!.mesh].primitives as Record<
      string,
      any
    >[]

    const bounds = {
      min: [Infinity, Infinity, Infinity],
      max: [-Infinity, -Infinity, -Infinity],
    }
    let triangleCount = 0
    for (const primitive of primitives) {
      const material = json.materials[primitive.material]
      expect(
        material.pbrMetallicRoughness.baseColorTexture.index,
      ).toBe(0)
      expect(primitive.attributes.TEXCOORD_0).toBeTypeOf('number')

      const arrays = primitiveTriangles(json, bin, primitive)
      triangleCount += arrays.positions.length / 3
      expect(arrays.uvs.every((uv) => uv.every(Number.isFinite))).toBe(true)

      for (let index = 0; index < arrays.positions.length; index += 3) {
        const [a, b, c] = arrays.positions.slice(index, index + 3)
        for (const point of [a, b, c]) {
          for (let axis = 0; axis < 3; axis += 1) {
            bounds.min[axis] = Math.min(bounds.min[axis], point[axis])
            bounds.max[axis] = Math.max(bounds.max[axis], point[axis])
          }
        }

        const edge1 = b.map((value, axis) => value - a[axis])
        const edge2 = c.map((value, axis) => value - a[axis])
        const cross = [
          edge1[1] * edge2[2] - edge1[2] * edge2[1],
          edge1[2] * edge2[0] - edge1[0] * edge2[2],
          edge1[0] * edge2[1] - edge1[1] * edge2[0],
        ]
        const length = Math.hypot(...cross)
        expect(length).toBeGreaterThan(0)
        for (const normal of arrays.normals.slice(index, index + 3)) {
          const dot =
            (cross[0] * normal[0] +
              cross[1] * normal[1] +
              cross[2] * normal[2]) /
            length
          expect(dot).toBeGreaterThan(0.999)
        }

        const centroid = [
          (a[0] + b[0] + c[0]) / 3,
          (a[1] + b[1] + c[1]) / 3,
          (a[2] + b[2] + c[2]) / 3,
        ]
        const normal = arrays.normals[index]
        expect(
          centroid[0] * normal[0] +
            centroid[1] * normal[1] +
            centroid[2] * normal[2],
        ).toBeGreaterThan(0)
      }
    }

    // Six major quads and twelve bevel quads export as 36 triangles; the
    // eight corner triangles add eight more.
    expect(triangleCount).toBe(44)
    for (let axis = 0; axis < 3; axis += 1) {
      expect(bounds.min[axis]).toBeCloseTo(-0.5)
      expect(bounds.max[axis]).toBeCloseTo(0.5)
    }
  })

  it('embeds one colour image for a multi-part shared atlas', async () => {
    const box = createPrimitivePart({
      id: 'atlas-box',
      name: 'Atlas box',
      kind: 'box',
    })
    const cylinder = createPrimitivePart({
      id: 'atlas-cylinder',
      name: 'Atlas cylinder',
      kind: 'cylinder',
    })
    const start = createProject({
      id: 'project-atlas-export',
      name: 'Atlas export',
      parts: [box, cylinder],
    })
    const first = allocateUv(
      start,
      box.id,
      box.mesh.faces.map((face) => face.id),
    )
    const second = allocateUv(
      first.document,
      cylinder.id,
      cylinder.mesh.faces.map((face) => face.id),
    )
    const atlas = second.document.textures[0]
    expect(atlas.id).toBe(PROJECT_ATLAS_TEXTURE_ID)
    expect(second.document.textures).toHaveLength(1)

    const buffer = await exportProjectGlb(second.document)
    const { json, bin } = parseGlb(buffer)

    expect(json.images).toHaveLength(1)
    expect(json.textures).toHaveLength(1)
    const texturedMaterials = (json.materials as Record<string, any>[]).filter(
      (material) =>
        material.pbrMetallicRoughness?.baseColorTexture !== undefined,
    )
    expect(texturedMaterials.length).toBeGreaterThan(0)
    for (const material of texturedMaterials) {
      expect(
        material.pbrMetallicRoughness.baseColorTexture.index,
      ).toBe(0)
    }

    const image = json.images[0]
    const view = json.bufferViews[image.bufferView]
    const bytes = new Uint8Array(
      bin.buffer,
      bin.byteOffset + (view.byteOffset ?? 0),
      view.byteLength,
    )
    const png = decodePng(bytes)
    expect(png.width).toBe(256)
    expect(png.height).toBe(265)
    expect([...png.data]).toEqual([...atlas.pixels])
  })

  it('embeds a compact atlas at its actual 128 x 128 dimensions', async () => {
    const box = createPrimitivePart({
      id: 'compact-box',
      name: 'Compact box',
      kind: 'box',
    })
    const start = createProject({
      id: 'project-compact-export',
      name: 'Compact export',
      parts: [box],
      textureSize: { width: 128, height: 128 },
    })
    const allocated = allocateUv(
      start,
      box.id,
      box.mesh.faces.map((face) => face.id),
    )
    const atlas = allocated.document.textures[0]
    expect(atlas.width).toBe(128)
    expect(atlas.height).toBe(128)

    const buffer = await exportProjectGlb(allocated.document)
    const { json, bin } = parseGlb(buffer)

    expect(json.images).toHaveLength(1)
    const image = json.images[0]
    const view = json.bufferViews[image.bufferView]
    const bytes = new Uint8Array(
      bin.buffer,
      bin.byteOffset + (view.byteOffset ?? 0),
      view.byteLength,
    )
    const png = decodePng(bytes)
    expect(png.width).toBe(128)
    expect(png.height).toBe(128)
    expect([...png.data]).toEqual([...atlas.pixels])
  })

  it('exports a DSL-built group hierarchy with the transformed nested placement', async () => {
    const box = createPrimitivePart({
      id: 'part-weevil',
      name: 'Weevil',
      kind: 'box',
    })
    const start = createProject({
      id: 'project-dsl-rig',
      name: 'DSL rig',
      parts: [box],
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const applied = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-group', groupId: 'group-body', name: 'Body' },
        {
          type: 'create-group',
          groupId: 'group-head',
          name: 'Head',
          parentGroupId: 'group-body',
          position: { x: 0, y: 1, z: 0 },
        },
        {
          type: 'reparent-node',
          nodeId: 'part-weevil',
          parentGroupId: 'group-head',
        },
        {
          type: 'transform-group',
          groupId: 'group-body',
          position: { x: 4, y: 0, z: 0 },
        },
      ],
    })
    expect(applied.ok).toBe(true)

    const buffer = await exportProjectGlb(session.document)
    const { json } = parseGlb(buffer)
    const nodeIndexByName = new Map<string, number>(
      json.nodes.map((node: Record<string, any>, index: number) => [
        node.name as string,
        index,
      ]),
    )

    const bodyIndex = nodeIndexByName.get('Body')!
    const headIndex = nodeIndexByName.get('Head')!
    const partIndex = nodeIndexByName.get('Weevil')!
    expect(bodyIndex).toBeTypeOf('number')
    expect(json.nodes[bodyIndex].children).toEqual([headIndex])
    expect(json.nodes[headIndex].children).toEqual([partIndex])
    expect(nodeLocalMatrix(json.nodes[bodyIndex])[12]).toBeCloseTo(4)
    expect(nodeLocalMatrix(json.nodes[headIndex])[13]).toBeCloseTo(1)
  })

  it('exports smooth 32-tube corner normals with crisp rims and no viewport-only attribute', async () => {
    const tube = createPrimitivePart({
      id: 'part-tube',
      name: 'Tube',
      kind: 'tube',
      segments: 32,
      smoothShading: true,
    })
    const start = createProject({
      id: 'project-smooth-tube',
      name: 'Smooth tube',
      parts: [tube],
    })
    const mapped = allocateUv(
      start,
      tube.id,
      tube.mesh.faces.map((face) => face.id),
    ).document
    expect(
      mapped.parts[0].mesh.faces.filter((face) => face.smoothShading === true),
    ).toHaveLength(64)

    // Export-scene materials must not re-impose native flat shading, and
    // the viewport-only geometricNormal attribute must not reach GLB.
    const built = createExportScene(mapped)
    try {
      const mesh = built.scene.children[0] as import('three').Mesh
      expect(mesh.geometry.getAttribute('geometricNormal')).toBeUndefined()
      const materials = mesh.material as import('three').MeshStandardMaterial[]
      for (const material of materials) {
        expect(material.flatShading).toBe(false)
      }
    } finally {
      built.dispose()
    }

    const buffer = await exportProjectGlb(mapped)
    const { json, bin } = parseGlb(buffer)
    const node = json.nodes.find(
      (candidate: Record<string, any>) => candidate.name === 'Tube',
    )
    expect(node).toBeDefined()
    const primitives = json.meshes[node!.mesh].primitives as Record<
      string,
      any
    >[]

    const wallNormalByPosition = new Map<string, number[]>()
    let wallTriangles = 0
    let rimTriangles = 0
    for (const primitive of primitives) {
      expect(Object.keys(primitive.attributes).sort()).toEqual([
        'NORMAL',
        'POSITION',
        'TEXCOORD_0',
      ])
      const arrays = primitiveTriangles(json, bin, primitive)
      for (let index = 0; index < arrays.positions.length; index += 3) {
        const trianglePositions = arrays.positions.slice(index, index + 3)
        const triangleNormals = arrays.normals.slice(index, index + 3)
        const heights = trianglePositions.map((point) => point[1])
        const isRim = heights.every((y) => Math.abs(y - heights[0]) < 1e-6)
        if (isRim) {
          rimTriangles += 1
          for (const normal of triangleNormals) {
            expect(Math.abs(normal[1])).toBeCloseTo(1, 5)
          }
          continue
        }
        wallTriangles += 1
        const outer = Math.hypot(trianglePositions[0][0], trianglePositions[0][2]) > 0.44
        for (let corner = 0; corner < 3; corner += 1) {
          const position = trianglePositions[corner]
          const normal = triangleNormals[corner]
          expect(normal[1]).toBeCloseTo(0, 5)
          expect(Math.hypot(...normal)).toBeCloseTo(1, 5)
          const radial = [position[0], 0, position[2]]
          const radialLength = Math.hypot(radial[0], radial[2])
          const radialDot =
            (normal[0] * radial[0] + normal[2] * radial[2]) / radialLength
          if (outer) {
            expect(radialDot).toBeGreaterThan(0.9)
          } else {
            expect(radialDot).toBeLessThan(-0.9)
          }
          const key = position.map((value) => value.toFixed(4)).join(',')
          const previous = wallNormalByPosition.get(key)
          if (previous !== undefined) {
            // Adjacent walls (and fan corners) agree at a shared vertex.
            expect(Math.abs(previous[0] - normal[0])).toBeLessThan(1e-4)
            expect(Math.abs(previous[2] - normal[2])).toBeLessThan(1e-4)
          } else {
            wallNormalByPosition.set(key, normal)
          }
        }
        // Within a smooth wall triangle, corner normals are not all the
        // flat face normal repeated.
        const first = triangleNormals[0]
        const varies = triangleNormals.some(
          (normal) =>
            Math.abs(normal[0] - first[0]) > 1e-4 ||
            Math.abs(normal[2] - first[2]) > 1e-4,
        )
        expect(varies).toBe(true)
      }
    }
    expect(wallTriangles).toBe(128)
    expect(rimTriangles).toBe(128)
  })

  it('exports explicit two-sided faces double-sided while neighbours stay front-sided', async () => {
    const base = createPrimitivePart({
      id: 'part-tube',
      name: 'Tube',
      kind: 'tube',
    })
    const tube = {
      ...base,
      mesh: {
        ...base.mesh,
        faces: base.mesh.faces.map((face) =>
          face.id === 'part-tube-face-outer-side-0'
            ? { ...face, twoSided: true as const }
            : face,
        ),
      },
    }
    const document = createProject({
      id: 'project-mixed-sided',
      name: 'Mixed sidedness',
      parts: [tube],
    })
    const buffer = await exportProjectGlb(document)
    const { json, bin } = parseGlb(buffer)
    const node = json.nodes.find(
      (candidate: Record<string, any>) => candidate.name === 'Tube',
    )
    const primitives = json.meshes[node!.mesh].primitives as Record<
      string,
      any
    >[]

    const doubleSided = primitives.filter(
      (primitive) => json.materials[primitive.material].doubleSided === true,
    )
    const frontSided = primitives.filter(
      (primitive) => json.materials[primitive.material].doubleSided !== true,
    )
    expect(doubleSided).toHaveLength(1)
    expect(frontSided.length).toBeGreaterThan(0)
    expect(
      json.materials[doubleSided[0].material].name,
    ).toContain(':two-sided')

    const arrays = primitiveTriangles(json, bin, doubleSided[0])
    // Exactly the two triangles of outer-side-0, at the outer radius.
    expect(arrays.positions).toHaveLength(6)
    for (const point of arrays.positions) {
      expect(Math.hypot(point[0], point[2])).toBeCloseTo(0.5, 5)
    }
  })
})

describe('lighting export limitations (M11)', () => {
  function litDocument(): ProjectDocument {
    const part = createPrimitivePart({
      id: 'part-lit',
      name: 'Lit',
      kind: 'box',
    })
    return createProject({
      id: 'project-lit',
      name: 'Lit',
      parts: [part],
      presentation: {
        glow: true,
        ambient: { color: [255, 180, 90], intensity: 0.4 },
        pointLights: [
          { id: 'burst', color: [255, 180, 90], position: { x: 2, y: 1, z: 0 }, intensity: 3, range: 6 },
        ],
      },
    })
  }

  it('records native-only effects under asset.extras.lightingLimitations', async () => {
    const { json } = parseGlb(await exportProjectGlb(litDocument()))
    const extras = json.asset.extras as Record<string, unknown>
    const lines = extras.lightingLimitations as string[]
    expect(lines).toHaveLength(3)
    expect(lines[0]).toContain('ambient')
    expect(lines[1]).toContain('point light')
    expect(lines[2]).toContain('Glow')
    for (const line of lines) expect(line).toContain('not exported')
  })

  it('legacy document exports without lightingLimitations extras', async () => {
    const document = litDocument()
    delete document.presentation
    const { json } = parseGlb(await exportProjectGlb(document))
    expect(json.asset.extras?.lightingLimitations).toBeUndefined()
  })
})
