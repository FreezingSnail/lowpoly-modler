import {
  Box3,
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  Mesh,
  MeshStandardMaterial,
  Vector3,
  type Object3D,
} from 'three'
import { describe, expect, it } from 'vitest'
import {
  createProject,
  validateProjectDocument,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
} from '../editor/document'
import { createNodeWorldMatrix } from '../viewport/meshGeometry'
import {
  importGltfFiles,
  type GltfSourceMetadata,
  type LoadedGltfImport,
} from './gltfImport'
import {
  convertGltfScene,
  type ConvertedGltfScene,
} from './gltfScene'

const MATERIALS: GltfSourceMetadata['materials'] = [
  {
    index: 0,
    name: 'Body',
    authoredName: 'Body',
    baseColorFactor: [0.5, 0.25, 0.125, 1],
    baseColorTextureIndex: null,
    baseColorImageIndex: null,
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
    textureSlots: [],
  },
  {
    index: 1,
    name: 'Panel',
    authoredName: 'Panel',
    baseColorFactor: [0, 1, 0, 1],
    baseColorTextureIndex: null,
    baseColorImageIndex: null,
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
    textureSlots: [],
  },
]

function metadata(
  overrides: Partial<GltfSourceMetadata> = {},
): GltfSourceMetadata {
  return {
    fileName: 'fixture.gltf',
    format: 'gltf',
    assetVersion: '2.0',
    generator: null,
    defaultScene: 0,
    sceneCount: 1,
    nodeCount: 0,
    meshCount: 0,
    materialCount: MATERIALS.length,
    vertexCount: 0,
    triangleCount: 0,
    materials: MATERIALS,
    images: [],
    buffers: [],
    ...overrides,
  }
}

function manualMesh(
  name: string,
  positions: number[],
  options: {
    indices?: number[]
    uvs?: number[]
    materialName?: string
  } = {},
): Mesh {
  const geometry = new BufferGeometry()
  geometry.setAttribute(
    'position',
    new Float32BufferAttribute(positions, 3),
  )
  if (options.uvs !== undefined) {
    geometry.setAttribute('uv', new Float32BufferAttribute(options.uvs, 2))
  }
  if (options.indices !== undefined) {
    geometry.setIndex(options.indices)
  }
  const material = new MeshStandardMaterial({
    name: options.materialName ?? '',
  })
  const mesh = new Mesh(geometry, material)
  mesh.name = name
  return mesh
}

function sceneWith(...children: Object3D[]): Group {
  const scene = new Group()
  scene.name = 'Scene'
  scene.add(...children)
  return scene
}

function documentFromScene(
  scene: ConvertedGltfScene,
): ProjectDocument {
  return createProject({
    groups: [...scene.groups],
    parts: [...scene.parts],
  })
}

function convertedBounds(scene: ConvertedGltfScene) {
  const document = documentFromScene(scene)
  const min = new Vector3(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)
  const max = new Vector3(Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY)
  for (const part of scene.parts) {
    const matrix = createNodeWorldMatrix(part, document)
    for (const vertex of part.mesh.vertices) {
      const point = new Vector3(
        vertex.position.x,
        vertex.position.y,
        vertex.position.z,
      ).applyMatrix4(matrix)
      min.min(point)
      max.max(point)
    }
  }
  return { min: min.toArray(), max: max.toArray() }
}

function nodeByName(
  scene: ConvertedGltfScene,
  name: string,
): GroupRecord | PartRecord | undefined {
  return (
    scene.groups.find((group) => group.name === name) ??
    scene.parts.find((part) => part.name === name)
  )
}

function isPart(
  node: GroupRecord | PartRecord | undefined,
): node is PartRecord {
  return node !== undefined && 'mesh' in node
}

function expectUvsClose(
  actual: readonly { u: number; v: number }[] | null,
  expected: ReadonlyArray<readonly [number, number]>,
): void {
  expect(actual).not.toBeNull()
  if (actual === null) return
  expect(actual).toHaveLength(expected.length)
  actual.forEach((uv, index) => {
    expect(uv.u).toBeCloseTo(expected[index][0], 5)
    expect(uv.v).toBeCloseTo(expected[index][1], 5)
  })
}

function expectMatrixClose(
  actual: readonly number[],
  expected: readonly number[],
  tolerance = 1e-6,
): void {
  expect(actual).toHaveLength(expected.length)
  actual.forEach((value, index) => {
    expect(Math.abs(value - expected[index])).toBeLessThanOrEqual(tolerance)
  })
}

function base64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

function floatBytes(values: number[]): Uint8Array {
  return new Uint8Array(new Float32Array(values).buffer)
}

function indexBytes(values: number[]): Uint8Array {
  return new Uint8Array(new Uint16Array(values).buffer)
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
  const result = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.byteLength
  }
  return result
}

interface Fixture {
  json: Record<string, any>
  bytes: Uint8Array
}

function nestedFixture(): Fixture {
  const position0 = floatBytes([
    0, 0, 0,
    1, 0, 0,
    1, 1, 0,
    0, 1, 0,
  ])
  const uv0 = floatBytes([
    0, 0,
    1, 0,
    1, 1,
    0, 1,
  ])
  const indices0 = indexBytes([0, 1, 2, 0, 2, 3])
  const position1 = floatBytes([
    0, 0, 0,
    1, 0, 0,
    1, 1, 0,
    1, 0, 0,
    1, 1, 0,
    2, 1, 0,
  ])
  const uv1 = floatBytes([
    0, 0,
    0.5, 0,
    0.5, 0.5,
    0.6, 0.1,
    0.6, 0.6,
    1, 0.6,
  ])
  const bytes = concatBytes([position0, uv0, indices0, position1, uv1])
  const offset0 = 0
  const offsetUv0 = position0.byteLength
  const offsetIndex0 = offsetUv0 + uv0.byteLength
  const offsetPosition1 = offsetIndex0 + indices0.byteLength
  const offsetUv1 = offsetPosition1 + position1.byteLength

  return {
    bytes,
    json: {
      asset: { version: '2.0', generator: 'lowpoly-modler test' },
      scene: 0,
      scenes: [
        { name: 'Rig scene', nodes: [0] },
        { name: 'Unused scene', nodes: [] },
      ],
      nodes: [
        {
          name: 'Rig',
          translation: [0, 1, 0],
          children: [1],
        },
        {
          name: 'Chair',
          translation: [1.5, 0, 2],
          rotation: [0, 0.3826834324, 0, 0.9238795325],
          scale: [-1, 1, 0.5],
          children: [2, 3],
        },
        { name: 'Seat', mesh: 0, translation: [0, 0.5, 0] },
        {
          name: 'Back',
          mesh: 0,
          translation: [0, 1.5, 0],
          scale: [1, 2, 1],
        },
      ],
      meshes: [
        {
          name: 'Chair mesh',
          primitives: [
            {
              attributes: { POSITION: 0, TEXCOORD_0: 1 },
              indices: 2,
              material: 0,
            },
            {
              attributes: { POSITION: 3, TEXCOORD_0: 4 },
              material: 1,
            },
          ],
        },
      ],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 4,
          type: 'VEC3',
          min: [0, 0, 0],
          max: [1, 1, 0],
        },
        {
          bufferView: 1,
          componentType: 5126,
          count: 4,
          type: 'VEC2',
        },
        {
          bufferView: 2,
          componentType: 5123,
          count: 6,
          type: 'SCALAR',
        },
        {
          bufferView: 3,
          componentType: 5126,
          count: 6,
          type: 'VEC3',
          min: [0, 0, 0],
          max: [2, 1, 0],
        },
        {
          bufferView: 4,
          componentType: 5126,
          count: 6,
          type: 'VEC2',
        },
      ],
      bufferViews: [
        { buffer: 0, byteOffset: offset0, byteLength: position0.byteLength },
        { buffer: 0, byteOffset: offsetUv0, byteLength: uv0.byteLength },
        { buffer: 0, byteOffset: offsetIndex0, byteLength: indices0.byteLength },
        {
          buffer: 0,
          byteOffset: offsetPosition1,
          byteLength: position1.byteLength,
        },
        { buffer: 0, byteOffset: offsetUv1, byteLength: uv1.byteLength },
      ],
      buffers: [
        {
          byteLength: bytes.byteLength,
          uri: `data:application/octet-stream;base64,${base64(bytes)}`,
        },
      ],
      materials: [
        {
          name: 'Body',
          pbrMetallicRoughness: {
            baseColorFactor: [0.5, 0.25, 0.125, 1],
          },
        },
        {
          name: 'Panel',
          pbrMetallicRoughness: { baseColorFactor: [0, 1, 0, 1] },
        },
      ],
      animations: [{ name: 'Idle', channels: [], samplers: [] }],
    },
  }
}

async function loadFixture(fixture: Fixture): Promise<LoadedGltfImport> {
  const file = new File(
    [JSON.stringify(fixture.json)],
    'nested-fixture.gltf',
    { type: 'model/gltf+json' },
  )
  const result = await importGltfFiles([file])
  if (!result.ok) {
    throw new Error(
      result.errors.map((error) => error.message).join('; '),
    )
  }
  return result
}

describe('convertGltfScene', () => {
  it('preserves nested placement, signed scale, reused meshes, UV seams, and primitive boundaries', async () => {
    const loaded = await loadFixture(nestedFixture())
    try {
      loaded.scene.updateMatrixWorld(true)
      const conversion = convertGltfScene(loaded, {
        idPrefix: 'import-1',
        rootName: 'Chair import',
      })
      expect(conversion.ok).toBe(true)
      if (!conversion.ok) return
      const scene = conversion.scene

      expect(scene.rootGroupId).toBe('import-1-root')
      const roots = scene.groups.filter(
        (group) => group.parentGroupId === null,
      )
      expect(roots).toHaveLength(1)
      expect(roots[0].id).toBe(scene.rootGroupId)
      expect(roots[0].name).toBe('Chair import')

      const rig = nodeByName(scene, 'Rig')
      const chair = nodeByName(scene, 'Chair')
      const seat = nodeByName(scene, 'Seat')
      const back = nodeByName(scene, 'Back')
      expect(rig?.id).toBeDefined()
      expect(chair?.id).toBeDefined()
      expect(seat?.id).toBeDefined()
      expect(back?.id).toBeDefined()
      if (rig === undefined || chair === undefined) return
      if (!isPart(seat) || !isPart(back)) return

      expect(chair.parentGroupId).toBe(rig.id)
      expect(seat.parentGroupId).toBe(chair.id)
      expect(back.parentGroupId).toBe(chair.id)
      expect(chair.scale.x).toBeCloseTo(-1)
      expect(chair.scale.y).toBeCloseTo(1)
      expect(chair.scale.z).toBeCloseTo(0.5)

      const document = documentFromScene(scene)
      for (const name of ['Rig', 'Chair', 'Seat', 'Back']) {
        const source = loaded.scene.getObjectByName(name)
        const converted = nodeByName(scene, name)
        expect(source).toBeDefined()
        expect(converted).toBeDefined()
        if (source === undefined || converted === undefined) continue
        expectMatrixClose(
          createNodeWorldMatrix(converted, document).elements,
          source.matrixWorld.elements,
        )
      }

      expect(seat.mesh.vertices).toHaveLength(8)
      expect(seat.mesh.faces).toHaveLength(4)
      expect(back.mesh.vertices).toHaveLength(8)
      expect(back.mesh.faces).toHaveLength(4)

      const seatIds = new Set(seat.mesh.vertices.map((vertex) => vertex.id))
      for (const vertex of back.mesh.vertices) {
        expect(seatIds.has(vertex.id)).toBe(false)
      }
      const seatFaces = new Set(seat.mesh.faces.map((face) => face.id))
      for (const face of back.mesh.faces) {
        expect(seatFaces.has(face.id)).toBe(false)
      }
      expect(seat.mesh.vertices.map((vertex) => vertex.position)).toEqual(
        back.mesh.vertices.map((vertex) => vertex.position),
      )

      // Indexed primitive: two triangles share the loop start and diagonal.
      const indexedFaces = seat.mesh.faces.slice(0, 2)
      expect(indexedFaces[0].vertexIds[0]).toBe(
        indexedFaces[1].vertexIds[0],
      )
      expect(indexedFaces[0].vertexIds[2]).toBe(
        indexedFaces[1].vertexIds[1],
      )

      // Non-indexed primitive: shared positions are welded, UVs stay per corner.
      const seamFaces = seat.mesh.faces.slice(2)
      expect(seamFaces).toHaveLength(2)
      expect(seamFaces[0].vertexIds[1]).toBe(seamFaces[1].vertexIds[0])
      expect(seamFaces[0].vertexIds[2]).toBe(seamFaces[1].vertexIds[1])
      const seamAppearances = scene.appearances.filter(
        (entry) => entry.partId === seat.id && entry.sourcePrimitiveIndex === 1,
      )
      expect(seamAppearances).toHaveLength(2)
      expectUvsClose(seamAppearances[0].uvs, [
        [0, 0],
        [0.5, 0],
        [0.5, 0.5],
      ])
      expectUvsClose(seamAppearances[1].uvs, [
        [0.6, 0.1],
        [0.6, 0.6],
        [1, 0.6],
      ])

      const appearances = scene.appearances.filter(
        (entry) => entry.partId === seat.id,
      )
      expect(appearances.map((entry) => entry.sourceMaterialIndex)).toEqual([
        0,
        0,
        1,
        1,
      ])
      expect(
        appearances.map((entry) => entry.sourceMaterial?.name),
      ).toEqual(['Body', 'Body', 'Panel', 'Panel'])

      const sourceBounds = new Box3().setFromObject(loaded.scene)
      const bounds = convertedBounds(scene)
      expectMatrixClose(
        bounds.min,
        [sourceBounds.min.x, sourceBounds.min.y, sourceBounds.min.z],
      )
      expectMatrixClose(
        bounds.max,
        [sourceBounds.max.x, sourceBounds.max.y, sourceBounds.max.z],
      )

      expect(scene.warnings.map((warning) => warning.code)).toEqual(
        expect.arrayContaining(['additional-scenes', 'animations-omitted']),
      )
      expect(validateProjectDocument(document)).toEqual([])
      expect(scene.stats).toMatchObject({
        partCount: 2,
        faceCount: 8,
        vertexCount: 16,
        discardedDegenerateTriangles: 0,
        ambiguousNonIndexedEdges: 0,
      })
    } finally {
      loaded.dispose()
    }
  })

  it('drops degenerate triangles, reports them, and keeps a valid mesh', () => {
    const mesh = manualMesh(
      'Weird',
      [
        0, 0, 0,
        1, 0, 0,
        0, 1, 0,
        1, 1, 0,
      ],
      {
        indices: [0, 1, 2, 0, 0, 1, 1, 1, 3],
        uvs: [0, 0, 1, 0, 0, 1, 1, 1],
        materialName: 'Body',
      },
    )
    const scene = sceneWith(mesh)
    const result = convertGltfScene(
      { scene, metadata: metadata() },
      { idPrefix: 'degenerate' },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(result.scene.parts).toHaveLength(1)
    expect(result.scene.parts[0].mesh.faces).toHaveLength(1)
    expect(result.scene.stats.discardedDegenerateTriangles).toBe(2)
    expect(
      result.scene.warnings.map((warning) => warning.code),
    ).toContain('degenerate-triangles-discarded')
    expect(
      validateProjectDocument(documentFromScene(result.scene)),
    ).toEqual([])
  })

  it('leaves ambiguous non-indexed shared edges unwelded', () => {
    const mesh = manualMesh(
      'Ambiguous',
      [
        0, 0, 0,
        1, 0, 0,
        0, 1, 0,

        0, 0, 0,
        1, 0, 0,
        0, -1, 0,

        0, 0, 0,
        1, 0, 0,
        0, 0, 1,
      ],
      { materialName: 'Body' },
    )
    const scene = sceneWith(mesh)
    const result = convertGltfScene(
      { scene, metadata: metadata() },
      { idPrefix: 'ambiguous' },
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(result.scene.stats.ambiguousNonIndexedEdges).toBeGreaterThan(0)
    expect(result.scene.stats.vertexCount).toBe(9)
    expect(result.scene.parts[0].mesh.faces).toHaveLength(3)
    expect(
      result.scene.warnings.map((warning) => warning.code),
    ).toContain('ambiguous-adjacency')
    expect(
      validateProjectDocument(documentFromScene(result.scene)),
    ).toEqual([])
  })

  it('rejects unsupported morph-target geometry', () => {
    const mesh = manualMesh(
      'Morph',
      [0, 0, 0, 1, 0, 0, 0, 1, 0],
      { indices: [0, 1, 2] },
    )
    mesh.geometry.morphAttributes.position = [
      new Float32BufferAttribute(
        [0, 0, 0, 0, 0, 0, 0, 0, 0],
        3,
      ),
    ]
    const result = convertGltfScene(
      { scene: sceneWith(mesh), metadata: metadata() },
      { idPrefix: 'unsupported' },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.map((error) => error.code)).toContain(
      'unsupported-geometry',
    )
    expect(result.errors[0].message).toContain('morph')
  })
})
