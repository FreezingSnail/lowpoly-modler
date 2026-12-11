import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
  type Quaternion,
  type Transform,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { captureSharedRig } from '../editor/sharedRig'
import { SharedRigExportError } from '../export/sharedRigExport'
import {
  GLB_FILE_EXTENSION,
  downloadGlbBytes,
  exportProjectGlbFile,
  glbFileName,
} from './exportFile'

describe('glbFileName', () => {
  it('uses the project name with the glb extension', () => {
    expect(GLB_FILE_EXTENSION).toBe('.glb')
    expect(glbFileName('Storefront')).toBe('Storefront.glb')
  })

  it('uses the documented filename for each export mode', () => {
    expect(glbFileName('Car', 'model-with-animations')).toBe('Car.glb')
    expect(glbFileName('Car', 'model-only')).toBe('Car-model.glb')
    expect(glbFileName('Car', 'animation-library')).toBe('Car-animations.glb')
  })

  it('keeps the mode suffix after sanitizing the project name', () => {
    expect(glbFileName('  ../my:car?"  ', 'model-only')).toBe(
      '-my-car--model.glb',
    )
    expect(glbFileName('   ', 'animation-library')).toBe(
      'project-animations.glb',
    )
  })

  it('sanitizes path and reserved characters', () => {
    expect(glbFileName('  ../my:project?"<>|  ')).toBe(
      '-my-project-.glb',
    )
  })

  it('falls back when the name has no usable base', () => {
    expect(glbFileName('   ')).toBe('project.glb')
    expect(glbFileName('...')).toBe('project.glb')
  })
})

interface BrowserStubs {
  anchor: {
    href: string
    download: string
    rel: string
    click: () => void
    remove: () => void
  }
  events: string[]
  append: ReturnType<typeof vi.fn>
  createObjectURL: ReturnType<typeof vi.fn>
  revokeObjectURL: ReturnType<typeof vi.fn>
  blobs: Array<{ parts: unknown; options: unknown }>
}

function installBrowserStubs(): BrowserStubs {
  const events: string[] = []
  const anchor = {
    href: '',
    download: '',
    rel: '',
    click: () => events.push('click'),
    remove: () => events.push('remove'),
  }
  const append = vi.fn()
  const createObjectURL = vi.fn(() => 'blob:test-glb')
  const revokeObjectURL = vi.fn()
  const blobs: Array<{ parts: unknown; options: unknown }> = []

  class TestBlob {
    parts: unknown
    options: unknown

    constructor(parts: unknown, options: unknown) {
      this.parts = parts
      this.options = options
      blobs.push(this)
    }
  }

  vi.stubGlobal('Blob', TestBlob)
  vi.stubGlobal('URL', { createObjectURL, revokeObjectURL })
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      expect(tag).toBe('a')
      return anchor
    },
    body: { append },
  })

  return { anchor, events, append, createObjectURL, revokeObjectURL, blobs }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('downloadGlbBytes', () => {
  it('saves the bytes as a named model/gltf-binary download', () => {
    const stubs = installBrowserStubs()
    const bytes = new Uint8Array([1, 2, 3]).buffer

    downloadGlbBytes(bytes, 'Storefront.glb')

    expect(stubs.blobs).toHaveLength(1)
    expect(stubs.blobs[0].parts).toEqual([bytes])
    expect(stubs.blobs[0].options).toEqual({ type: 'model/gltf-binary' })
    expect(stubs.createObjectURL).toHaveBeenCalledWith(stubs.blobs[0])
    expect(stubs.anchor.href).toBe('blob:test-glb')
    expect(stubs.anchor.download).toBe('Storefront.glb')
    expect(stubs.anchor.rel).toBe('noopener')
    expect(stubs.append).toHaveBeenCalledWith(stubs.anchor)
    expect(stubs.events).toEqual(['click', 'remove'])
    expect(stubs.revokeObjectURL).toHaveBeenCalledWith('blob:test-glb')
  })
})

// ---------------------------------------------------------------------------
// Real exporter runs through the browser entry point. The fixture mirrors
// the dialog-model fixture: a car/wheel rig, a loose panel outside it, an
// eligible Drive clip, a panel-only clip, and an empty clip. Meshes are
// untextured so the exporter needs no image encoding in these tests.
// ---------------------------------------------------------------------------

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
const CAR_POS: Vec3 = { x: 1, y: 0, z: 0 }
const WHEEL_POS: Vec3 = { x: 0.8, y: -0.4, z: 0 }

function tf(position: Vec3, overrides: Partial<Transform> = {}): Transform {
  return {
    ...createIdentityTransform(),
    position: { ...position },
    ...overrides,
  }
}

function keyAt(frame: number, position: Vec3) {
  return { frame, position: { ...position }, rotation: { ...IDENTITY } }
}

function buildCarProject(): ProjectDocument {
  const document = createProject({
    id: 'project-car',
    name: 'Car',
    groups: [
      createGroup({
        id: 'g-car',
        name: 'Car',
        transform: tf(CAR_POS, { pivot: { x: 0.5, y: 0, z: 0 } }),
      }),
      createGroup({
        id: 'g-wheel',
        name: 'Front Left Wheel',
        parentGroupId: 'g-car',
        transform: tf(WHEEL_POS, {
          scale: { x: -1, y: 1, z: 1 },
          pivot: { x: 0, y: 0.1, z: 0 },
        }),
      }),
    ],
    parts: [
      createPart({
        id: 'part-wheel',
        name: 'Wheel Mesh',
        parentGroupId: 'g-wheel',
        mesh: createBoxMesh({ idPrefix: 'part-wheel' }),
      }),
      createPart({
        id: 'part-loose',
        name: 'Loose Panel',
        transform: tf({ x: 3, y: 0, z: 0 }),
        mesh: createBoxMesh({ idPrefix: 'part-loose' }),
      }),
    ],
    clips: [
      {
        id: 'clip-drive',
        name: 'Drive',
        endFrame: 24,
        loop: false,
        tracks: [
          { nodeId: 'g-car', keys: [keyAt(0, CAR_POS), keyAt(24, CAR_POS)] },
          {
            nodeId: 'g-wheel',
            keys: [keyAt(0, WHEEL_POS), keyAt(24, WHEEL_POS)],
          },
        ],
      },
      {
        id: 'clip-panel',
        name: 'Panel Flap',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: 'part-loose',
            keys: [keyAt(0, { x: 3, y: 0, z: 0 }), keyAt(24, { x: 3, y: 1, z: 0 })],
          },
        ],
      },
      { id: 'clip-empty', name: 'Empty', endFrame: 24, loop: false, tracks: [] },
    ],
  })
  return captureSharedRig(document, 'g-car', 'car')
}

class TestCanvasContext {
  translate(): void {}
  scale(): void {}
  putImageData(): void {}
}

class TestCanvas {
  width = 1
  height = 1
  getContext(): TestCanvasContext {
    return new TestCanvasContext()
  }
  toBlob(callback: (blob: Blob | null) => void, mimeType = 'image/png'): void {
    callback(new Blob([new Uint8Array(0)], { type: mimeType }))
  }
}

/** Captured before any test stubs Blob; the exporter needs real Blobs. */
const NativeBlob = globalThis.Blob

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

function installExporterBrowserStubs(): BrowserStubs {
  const stubs = installBrowserStubs()
  vi.stubGlobal('document', {
    createElement: (tag: string) =>
      tag === 'a' ? stubs.anchor : new TestCanvas(),
    body: { append: stubs.append },
  })
  vi.stubGlobal('Blob', NativeBlob)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('self', globalThis)
  return stubs
}

interface GlbJson {
  nodes?: Array<{ name?: string; translation?: number[] }>
  meshes?: unknown[]
  materials?: unknown[]
  textures?: unknown[]
  images?: unknown[]
  animations?: Array<{
    name?: string
    channels: Array<{ sampler: number; target: { node: number; path: string } }>
    samplers: Array<{ output: number }>
  }>
  accessors?: Array<{
    bufferView: number
    byteOffset?: number
    componentType: number
    count: number
    type: string
  }>
  bufferViews?: Array<{ byteOffset?: number; byteStride?: number }>
}

function parseGlb(bytes: ArrayBuffer): { json: GlbJson; binStart: number } {
  const view = new DataView(bytes)
  const jsonLength = view.getUint32(12, true)
  const json = JSON.parse(
    new TextDecoder().decode(new Uint8Array(bytes, 20, jsonLength)),
  ) as GlbJson
  return { json, binStart: 20 + jsonLength + 8 }
}

function readAccessor(
  bytes: ArrayBuffer,
  json: GlbJson,
  binStart: number,
  accessorIndex: number,
): number[] {
  const accessor = json.accessors![accessorIndex]
  const bufferView = json.bufferViews![accessor.bufferView]
  const components = { SCALAR: 1, VEC3: 3, VEC4: 4 }[accessor.type] ?? 1
  const stride = bufferView.byteStride ?? components * 4
  const start =
    binStart +
    (bufferView.byteOffset ?? 0) +
    (accessor.byteOffset ?? 0)
  const view = new DataView(bytes)
  const values: number[] = []
  for (let index = 0; index < accessor.count; index += 1) {
    for (let component = 0; component < components; component += 1) {
      values.push(view.getFloat32(start + index * stride + component * 4, true))
    }
  }
  return values
}

function nodeByName(json: GlbJson, name: string) {
  return (json.nodes ?? []).find((node) => node.name === name)
}

function animationSamplerValues(
  bytes: ArrayBuffer,
  json: GlbJson,
  binStart: number,
  clipName: string,
  nodeName: string,
  path: string,
): number[] {
  const clip = (json.animations ?? []).find(
    (candidate) => candidate.name === clipName,
  )
  expect(clip, `clip ${clipName}`).toBeDefined()
  const nodeIndex = (json.nodes ?? []).findIndex(
    (node) => node.name === nodeName,
  )
  expect(nodeIndex, `node ${nodeName}`).toBeGreaterThanOrEqual(0)
  const channel = clip!.channels.find(
    (candidate) =>
      candidate.target.node === nodeIndex && candidate.target.path === path,
  )
  expect(channel, `${clipName} ${path} channel`).toBeDefined()
  return readAccessor(
    bytes,
    json,
    binStart,
    clip!.samplers[channel!.sampler].output,
  )
}

describe('exportProjectGlbFile modes', () => {
  it('exports the bundled model with every nonempty clip by default', async () => {
    const stubs = installExporterBrowserStubs()
    const exported = await exportProjectGlbFile(buildCarProject())

    expect(exported.filename).toBe('Car.glb')
    expect(stubs.anchor.download).toBe('Car.glb')
    expect(stubs.events).toEqual(['click', 'remove'])

    const { json } = parseGlb(exported.bytes)
    expect((json.animations ?? []).map((clip) => clip.name)).toEqual([
      'Drive',
      'Panel Flap',
    ])
    expect(json.meshes?.length).toBeGreaterThan(0)
    expect(nodeByName(json, 'front_left_wheel_Pivot')?.translation).toEqual([
      WHEEL_POS.x,
      WHEEL_POS.y,
      WHEEL_POS.z,
    ])
  })

  it('exports model only with no clips under the -model filename', async () => {
    const stubs = installExporterBrowserStubs()
    const exported = await exportProjectGlbFile(buildCarProject(), {
      mode: 'model-only',
    })

    expect(exported.filename).toBe('Car-model.glb')
    expect(stubs.anchor.download).toBe('Car-model.glb')

    const { json } = parseGlb(exported.bytes)
    expect(json.animations).toBeUndefined()
    expect(json.meshes?.length).toBeGreaterThan(0)
    // The same stable rig hierarchy as the bundled export.
    expect(nodeByName(json, 'car_Pivot')?.translation).toEqual([
      CAR_POS.x,
      CAR_POS.y,
      CAR_POS.z,
    ])
    expect(nodeByName(json, 'front_left_wheel_Pivot')?.translation).toEqual([
      WHEEL_POS.x,
      WHEEL_POS.y,
      WHEEL_POS.z,
    ])
  })

  it('exports a mesh-free animation library with only the selected clips', async () => {
    const stubs = installExporterBrowserStubs()
    const exported = await exportProjectGlbFile(buildCarProject(), {
      mode: 'animation-library',
      clipIds: ['clip-drive'],
    })

    expect(exported.filename).toBe('Car-animations.glb')
    expect(stubs.anchor.download).toBe('Car-animations.glb')

    const { json } = parseGlb(exported.bytes)
    expect((json.animations ?? []).map((clip) => clip.name)).toEqual(['Drive'])
    expect(json.meshes).toBeUndefined()
    expect(json.materials).toBeUndefined()
    expect(json.textures).toBeUndefined()
    expect(json.images).toBeUndefined()
    expect(nodeByName(json, 'car_Rig')).toBeDefined()
    expect(nodeByName(json, 'front_left_wheel_Pivot')?.translation).toEqual([
      WHEEL_POS.x,
      WHEEL_POS.y,
      WHEEL_POS.z,
    ])
  })

  it('leaves rest model and keys unchanged while a staged pose exists', async () => {
    installExporterBrowserStubs()
    const document = buildCarProject()
    // A staged viewport pose lives outside the committed document (the
    // animation workspace overrides). The export entry point only receives
    // the document, so this pose must not leak into rest or key data.
    const stagedPoseOverrides = new Map([
      ['g-wheel', { position: { x: 999, y: 999, z: 999 } }],
    ])
    const committedBefore = JSON.stringify({
      groups: document.groups,
      clips: document.clips,
    })

    const exported = await exportProjectGlbFile(document, {
      mode: 'animation-library',
      clipIds: ['clip-drive'],
    })

    expect(stagedPoseOverrides.get('g-wheel')?.position.x).toBe(999)
    expect(
      JSON.stringify({ groups: document.groups, clips: document.clips }),
    ).toBe(committedBefore)

    const { json, binStart } = parseGlb(exported.bytes)
    expect(nodeByName(json, 'front_left_wheel_Pivot')?.translation).toEqual([
      WHEEL_POS.x,
      WHEEL_POS.y,
      WHEEL_POS.z,
    ])
    const positions = animationSamplerValues(
      exported.bytes,
      json,
      binStart,
      'Drive',
      'front_left_wheel_Pivot',
      'translation',
    )
    const expectedKeyframe = [WHEEL_POS.x, WHEEL_POS.y, WHEEL_POS.z]
    expect(positions).toHaveLength(6)
    positions.forEach((value, index) => {
      // GLB stores Float32 samples, so 0.8 reads back as its Float32 value.
      expect(value).toBeCloseTo(expectedKeyframe[index % 3]!, 6)
    })
    expect(positions).not.toContain(999)
  })

  it('rejects an ineligible library clip before any download starts', async () => {
    const stubs = installExporterBrowserStubs()

    const failure = await exportProjectGlbFile(buildCarProject(), {
      mode: 'animation-library',
      clipIds: ['clip-panel'],
    }).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(SharedRigExportError)
    expect(failure).toMatchObject({ code: 'incompatible-clip' })
    expect((failure as Error).message).toContain('"Loose Panel" (part-loose)')
    expect(stubs.events).toEqual([])
  })

  it('rejects an empty library selection before any download starts', async () => {
    const stubs = installExporterBrowserStubs()

    const failure = await exportProjectGlbFile(buildCarProject(), {
      mode: 'animation-library',
      clipIds: [],
    }).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(SharedRigExportError)
    expect(failure).toMatchObject({ code: 'invalid-clip-selection' })
    expect(stubs.events).toEqual([])
  })
})
