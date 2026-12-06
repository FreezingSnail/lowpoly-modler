import { encode as encodePng } from 'fast-png'
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest'
import type { Mesh } from 'three'
import {
  DEFAULT_GLTF_IMPORT_LIMITS,
  importGltfFiles,
  prepareGltfImport,
  type GltfImportFile,
  type GltfImportResult,
  type GltfImportWarning,
} from './gltfImport'

const TRIANGLE_BYTES = makeTriangleBuffer()
const TRIANGLE_BYTE_LENGTH = TRIANGLE_BYTES.byteLength
const PNG_BYTES = encodePng({
  width: 2,
  height: 2,
  data: new Uint8Array([
    255, 0, 0, 255,
    0, 255, 0, 255,
    0, 0, 255, 255,
    255, 255, 255, 255,
  ]),
  channels: 4,
  depth: 8,
})

function copyBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  return buffer
}

function base64(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

function makeTriangleBuffer(): Uint8Array {
  const positions = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    0, 1, 0,
  ])
  const indices = new Uint16Array([0, 1, 2])
  const positionBytes = new Uint8Array(
    positions.buffer,
    positions.byteOffset,
    positions.byteLength,
  )
  const indexBytes = new Uint8Array(
    indices.buffer,
    indices.byteOffset,
    indices.byteLength,
  )
  const bytes = new Uint8Array(positionBytes.byteLength + indexBytes.byteLength)
  bytes.set(positionBytes)
  bytes.set(indexBytes, positionBytes.byteLength)
  return bytes
}

interface TriangleJsonOptions {
  bufferUri?: string
  imageUri?: string
  imageMimeType?: string
  accessorCount?: number
  extra?: Record<string, unknown>
}

function triangleJson(options: TriangleJsonOptions = {}): Record<string, any> {
  const json: Record<string, any> = {
    asset: { version: '2.0', generator: 'lowpoly-modler test' },
    scene: 0,
    scenes: [{ name: 'Scene', nodes: [0] }],
    nodes: [{ name: 'Triangle', mesh: 0 }],
    meshes: [
      {
        name: 'Triangle mesh',
        primitives: [
          {
            attributes: { POSITION: 0 },
            indices: 1,
            material: 0,
          },
        ],
      },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: options.accessorCount ?? 3,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [1, 1, 0],
      },
      {
        bufferView: 1,
        componentType: 5123,
        count: options.accessorCount ?? 3,
        type: 'SCALAR',
      },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
    ],
    buffers: [
      {
        byteLength: TRIANGLE_BYTE_LENGTH,
        ...(options.bufferUri === undefined ? {} : { uri: options.bufferUri }),
      },
    ],
    materials: [
      {
        name: 'Red',
        pbrMetallicRoughness: {
          baseColorFactor: [1, 0, 0, 1],
          ...(options.imageUri === undefined
            ? {}
            : { baseColorTexture: { index: 0 } }),
        },
      },
    ],
  }

  if (options.imageUri !== undefined) {
    json.images = [
      {
        name: 'Paint',
        uri: options.imageUri,
        mimeType: options.imageMimeType ?? 'image/png',
      },
    ]
    json.textures = [{ source: 0 }]
  }

  return { ...json, ...options.extra }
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

function fileBytes(
  name: string,
  bytes: Uint8Array | ArrayBuffer | string,
  type = '',
): File {
  const part =
    typeof bytes === 'string'
      ? bytes
      : bytes instanceof ArrayBuffer
        ? bytes
        : copyBuffer(bytes)
  return new File([part], name, { type })
}

function mainGltf(
  name = 'model with spaces.gltf',
  options: TriangleJsonOptions = {},
): File {
  return fileBytes(
    name,
    JSON.stringify(triangleJson(options)),
    'model/gltf+json',
  )
}

function mainGlb(name = 'model.glb', json = triangleJson()): File {
  return fileBytes(name, buildGlb(json, TRIANGLE_BYTES), 'model/gltf-binary')
}

function companion(name = 'mesh data.bin'): File {
  return fileBytes(name, TRIANGLE_BYTES, 'application/octet-stream')
}

function image(name = 'paint with spaces.png'): File {
  return fileBytes(name, PNG_BYTES, 'image/png')
}

function warningCodes(warnings: readonly GltfImportWarning[]): string[] {
  return warnings.map((entry) => entry.code)
}

function expectResult(result: GltfImportResult) {
  if (!result.ok) {
    throw new Error(
      `fixture failed to load: ${result.errors
        .map((error) => error.message)
        .join('; ')}`,
    )
  }
  return result
}

class TestProgressEvent {
  readonly type: string
  readonly lengthComputable: boolean
  readonly loaded: number
  readonly total: number

  constructor(
    type: string,
    init: { lengthComputable?: boolean; loaded?: number; total?: number } = {},
  ) {
    this.type = type
    this.lengthComputable = init.lengthComputable ?? false
    this.loaded = init.loaded ?? 0
    this.total = init.total ?? 0
  }
}

beforeAll(() => {
  // GLTFLoader's image path reads `self.URL`; Node has no `self`.
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('ProgressEvent', TestProgressEvent)
  vi.stubGlobal(
    'createImageBitmap',
    async () => ({ width: 2, height: 2, close: () => {} }),
  )
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(() => {
  vi.unstubAllGlobals()
})

describe('prepareGltfImport', () => {
  it('lists a missing BIN companion by name', async () => {
    const result = await prepareGltfImport([
      mainGltf('chair.gltf', { bufferUri: 'mesh%20data.bin' }),
    ])

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.map((error) => error.code)).toContain(
      'missing-resource',
    )
    expect(result.errors[0].message).toContain('mesh data.bin')
  })

  it('lists a missing image companion by name', async () => {
    const result = await prepareGltfImport([
      mainGltf('chair.gltf', {
        bufferUri: 'chair.bin',
        imageUri: 'paint%20with%20spaces.png',
      }),
      companion('chair.bin'),
    ])

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.map((error) => error.code)).toContain(
      'missing-resource',
    )
    expect(result.errors[0].message).toContain('paint with spaces.png')
  })

  it('rejects remote URLs before loading', async () => {
    const result = await prepareGltfImport([
      mainGltf('remote.gltf', {
        bufferUri: 'https://example.com/chair.bin',
      }),
    ])

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors[0].code).toBe('remote-resource')
    expect(result.errors[0].message).toContain('https://example.com/chair.bin')
  })

  it('rejects unsafe parent-directory paths before loading', async () => {
    const result = await prepareGltfImport([
      mainGltf('unsafe.gltf', { bufferUri: '../chair.bin' }),
    ])

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors[0].code).toBe('unsafe-resource-path')
  })

  it('rejects duplicate selected file names', async () => {
    const result = await prepareGltfImport([
      mainGltf('chair.gltf', { bufferUri: 'chair.bin' }),
      companion('chair.bin'),
      companion('Chair.bin'),
    ])

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.map((error) => error.code)).toContain(
      'duplicate-file-name',
    )
  })

  it('rejects ambiguous basenames from different relative folders', async () => {
    const a = fileBytes('texture.png', PNG_BYTES, 'image/png')
    const b = fileBytes('texture.png', PNG_BYTES, 'image/png')
    const withPath = (file: File, path: string): GltfImportFile => ({
      name: file.name,
      size: file.size,
      type: file.type,
      webkitRelativePath: path,
      arrayBuffer: () => file.arrayBuffer(),
    })

    const result = await prepareGltfImport([
      mainGltf('chair.gltf', {
        bufferUri: 'chair.bin',
        imageUri: 'texture.png',
      }),
      companion('chair.bin'),
      withPath(a, 'one/texture.png'),
      withPath(b, 'two/texture.png'),
    ])

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.map((error) => error.code)).toContain(
      'ambiguous-resource',
    )
  })

  it('rejects malformed glTF JSON', async () => {
    const result = await prepareGltfImport([
      fileBytes('broken.gltf', '{"asset":', 'model/gltf+json'),
    ])

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors[0].code).toBe('invalid-main-file')
  })

  it('rejects malformed GLB headers', async () => {
    const bytes = new Uint8Array(20)
    bytes.set([1, 2, 3, 4], 0)
    const result = await prepareGltfImport([fileBytes('broken.glb', bytes)])

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors[0].code).toBe('invalid-main-file')
    expect(result.errors[0].message).toContain('magic')
  })

  it('rejects unsupported compression before the loader runs', async () => {
    const loaderFactory = vi.fn()
    const json = triangleJson({
      bufferUri: 'chair.bin',
      extra: { extensionsRequired: ['KHR_draco_mesh_compression'] },
    })
    const result = await importGltfFiles(
      [fileBytes('compressed.gltf', JSON.stringify(json)), companion('chair.bin')],
      { loaderFactory },
    )

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.map((error) => error.code)).toContain(
      'unsupported-compression',
    )
    expect(loaderFactory).not.toHaveBeenCalled()
  })

  it('rejects oversized files before reading them', async () => {
    const read = vi.fn(async () => copyBuffer(TRIANGLE_BYTES))
    const oversized: GltfImportFile = {
      name: 'huge.glb',
      size: DEFAULT_GLTF_IMPORT_LIMITS.maxFileBytes + 1,
      arrayBuffer: read,
    }

    const result = await prepareGltfImport([oversized])
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors[0].code).toBe('file-too-large')
    expect(read).not.toHaveBeenCalled()
  })

  it('rejects models above the geometry limits', async () => {
    const result = await prepareGltfImport(
      [
        mainGltf('dense.gltf', {
          bufferUri: 'chair.bin',
          accessorCount: 12,
        }),
        companion('chair.bin'),
      ],
      { limits: { maxVertices: 10 } },
    )

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.map((error) => error.code)).toContain('limit-exceeded')
    expect(result.errors[0].message).toContain('vertices')
  })

  it('rejects images above the decoded-image limits', async () => {
    const result = await prepareGltfImport(
      [
        mainGltf('chair.gltf', {
          bufferUri: 'chair.bin',
          imageUri: 'paint%20with%20spaces.png',
        }),
        companion('chair.bin'),
        image(),
      ],
      { limits: { maxImageDimension: 1 } },
    )

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors.map((error) => error.code)).toContain('limit-exceeded')
    expect(result.errors[0].message).toContain('2x2')
  })

  it('reports import warnings for extra scenes and animations', async () => {
    const json = triangleJson({
      bufferUri: 'chair.bin',
      extra: {
        scenes: [
          { name: 'Scene', nodes: [0] },
          { name: 'Unused scene', nodes: [] },
        ],
        animations: [
          {
            name: 'Clip',
            channels: [],
            samplers: [],
          },
        ],
      },
    })
    const result = await prepareGltfImport([
      fileBytes('chair.gltf', JSON.stringify(json)),
      companion('chair.bin'),
    ])

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(warningCodes(result.preparation.warnings)).toEqual(
      expect.arrayContaining(['animations-omitted', 'additional-scenes']),
    )
    result.preparation.dispose()
  })
})

describe('importGltfFiles', () => {
  it('loads a minimal GLB and reports source metadata', async () => {
    const result = expectResult(await importGltfFiles([mainGlb()]))

    try {
      expect(result.metadata.format).toBe('glb')
      expect(result.metadata.vertexCount).toBe(3)
      expect(result.metadata.triangleCount).toBe(1)
      expect(result.metadata.materials[0].baseColorFactor).toEqual([
        1, 0, 0, 1,
      ])
      expect(result.scene.children.length).toBeGreaterThan(0)
    } finally {
      result.dispose()
    }
  })

  it('loads glTF with sibling BIN and image names containing spaces without network access', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const result = expectResult(
      await importGltfFiles([
        mainGltf('model with spaces.gltf', {
          bufferUri: 'mesh data.bin',
          imageUri: 'paint with spaces.png',
        }),
        companion('mesh data.bin'),
        image('paint with spaces.png'),
      ]),
    )

    try {
      expect(result.metadata.images).toHaveLength(1)
      expect(result.metadata.images[0]).toMatchObject({
        width: 2,
        height: 2,
        source: 'file',
        uri: 'paint with spaces.png',
      })
      expect(result.metadata.materials[0].baseColorImageUri).toBe(
        'paint with spaces.png',
      )

      let mapped = false
      result.scene.traverse((object) => {
        const mesh = object as Mesh
        const material = Array.isArray(mesh.material)
          ? mesh.material[0]
          : mesh.material
        if (material !== undefined && material !== null && 'map' in material) {
          mapped = mapped || (material as { map?: unknown }).map !== null
        }
      })
      expect(mapped).toBe(true)

      for (const [input] of fetchSpy.mock.calls) {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : (input as Request).url
        expect(url).toMatch(/^(blob|data):/)
        expect(url).not.toMatch(/^https?:/i)
      }
    } finally {
      result.dispose()
    }
  })

  it('loads embedded buffer and image data URIs', async () => {
    const bufferBase64 = base64(TRIANGLE_BYTES)
    const imageBase64 = base64(PNG_BYTES)
    const result = expectResult(
      await importGltfFiles([
        mainGltf('embedded.gltf', {
          bufferUri: `data:application/octet-stream;base64,${bufferBase64}`,
          imageUri: `data:image/png;base64,${imageBase64}`,
        }),
      ]),
    )

    try {
      expect(result.metadata.buffers[0].source).toBe('data-uri')
      expect(result.metadata.images[0].source).toBe('data-uri')
    } finally {
      result.dispose()
    }
  })

  it('rejects remote references without making a network request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const result = await importGltfFiles([
      mainGltf('remote.gltf', {
        bufferUri: 'https://example.com/model.bin',
      }),
    ])

    expect(result.ok).toBe(false)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('disposes decoded geometries, materials, textures and local URLs', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL')
    const result = expectResult(
      await importGltfFiles([
        mainGltf('model with spaces.gltf', {
          bufferUri: 'mesh%20data.bin',
          imageUri: 'paint%20with%20spaces.png',
        }),
        companion('mesh data.bin'),
        image('paint with spaces.png'),
      ]),
    )

    let geometryDispose: ReturnType<typeof vi.fn> | null = null
    let materialDispose: ReturnType<typeof vi.fn> | null = null
    let textureDispose: ReturnType<typeof vi.fn> | null = null

    result.scene.traverse((object) => {
      const mesh = object as Mesh
      if (mesh.geometry !== undefined && geometryDispose === null) {
        geometryDispose = vi.spyOn(mesh.geometry, 'dispose')
      }
      const material = Array.isArray(mesh.material)
        ? mesh.material[0]
        : mesh.material
      if (material !== undefined && material !== null) {
        materialDispose ??= vi.spyOn(material, 'dispose')
        const map = (material as { map?: { dispose(): void } }).map
        if (map !== undefined && map !== null) {
          textureDispose ??= vi.spyOn(map, 'dispose')
        }
      }
    })

    expect(geometryDispose).not.toBeNull()
    expect(materialDispose).not.toBeNull()
    expect(textureDispose).not.toBeNull()

    result.dispose()
    result.dispose()

    expect(geometryDispose).toHaveBeenCalledTimes(1)
    expect(materialDispose).toHaveBeenCalledTimes(1)
    expect(textureDispose).toHaveBeenCalledTimes(1)
    expect(revoke).toHaveBeenCalled()
  })
})
