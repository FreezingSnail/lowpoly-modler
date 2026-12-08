import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type MappedFace,
  type Mesh,
  type ProjectDocument,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { ANIMATION_FPS, type AnimationClip } from '../editor/animationTypes'
import { EditorSession } from '../editor/session'
import {
  ANIMATION_FIXTURE_CLIP_NAMES,
  ANIMATION_FIXTURE_NODE_IDS,
  createAnimationFixture,
} from '../export/animationFixture'
import type { AnimatedClip } from '../export/exportGlb'
import { createLiveEditorApi } from './liveEditorApi'
import {
  MAX_SCENE_EXPORT_BYTES,
  SCENE_EXPORT_MEDIA_TYPE,
  SceneExportError,
  exportSceneGlb,
  parseSceneExportRequest,
} from './sceneExport'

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
      data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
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

interface GlbChunks {
  json: Record<string, any>
  bin: Uint8Array
}

function parseGlb(bytes: Uint8Array): GlbChunks {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  expect(view.getUint32(4, true)).toBe(2)
  expect(view.getUint32(8, true)).toBe(bytes.byteLength)

  let offset = 12
  let json: Record<string, any> | null = null
  let bin: Uint8Array | null = null

  while (offset < bytes.byteLength) {
    const length = view.getUint32(offset, true)
    const type = view.getUint32(offset + 4, true)
    const start = offset + 8
    const chunk = bytes.subarray(start, start + length)

    if (type === 0x4e4f534a) {
      const text = new TextDecoder().decode(chunk).replace(/\0+$/u, '')
      json = JSON.parse(text) as Record<string, any>
    } else if (type === 0x004e4942) {
      bin = chunk
    }

    offset = start + length
  }

  if (json === null || bin === null) {
    throw new Error('GLB is missing its JSON or BIN chunk')
  }
  return { json, bin }
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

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

function createStaticFixture(): ProjectDocument {
  const textureId = 'texture-painted'
  const group = createGroup({
    id: 'group-asset',
    name: 'Asset group',
    transform: {
      ...createIdentityTransform(),
      position: { x: 3, y: 0, z: 0 },
    },
  })
  const part = createPart({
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

  return createProject({
    id: 'project-export',
    name: 'Export fixture',
    groups: [group],
    parts: [part],
    textures: [
      {
        id: textureId,
        ownerPartId: part.id,
        width: TEXTURE_WIDTH,
        height: TEXTURE_HEIGHT,
        pixels: testTexturePixels(),
      },
    ],
  })
}

/** Convert adapter-style seconds clips into committed 24 fps project clips. */
function commitAnimationClips(
  clips: readonly AnimatedClip[],
): AnimationClip[] {
  return clips.map((clip, index) => {
    const frames = clip.tracks.flatMap((track) =>
      track.keys.map((key) => Math.round(key.time * ANIMATION_FPS)),
    )
    return {
      id: `committed-clip-${index}`,
      name: clip.name,
      endFrame: frames.length === 0 ? ANIMATION_FPS : Math.max(...frames),
      loop: index === 0,
      tracks: clip.tracks.map((track) => ({
        nodeId: track.nodeId,
        keys: track.keys.map((key) => ({
          frame: Math.round(key.time * ANIMATION_FPS),
          position: { ...key.position },
          rotation: { ...key.rotation },
        })),
      })),
    }
  })
}

beforeAll(() => {
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') {
        throw new Error(`unexpected element "${tag}"`)
      }
      return new TestCanvas()
    },
  })
  vi.stubGlobal('ImageData', TestImageData)
  vi.stubGlobal('FileReader', TestFileReader)
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('createImageBitmap', async () => {
    return { width: 1, height: 1, close: () => {} }
  })
})

afterAll(() => {
  vi.unstubAllGlobals()
})

describe('export_scene request parsing', () => {
  it('accepts only a safe revision and no filesystem destination', () => {
    expect(parseSceneExportRequest({ baseRevision: 0 })).toEqual({
      baseRevision: 0,
    })
    expect(
      parseSceneExportRequest({ baseRevision: Number.MAX_SAFE_INTEGER }),
    ).toEqual({ baseRevision: Number.MAX_SAFE_INTEGER })

    for (const value of [
      {},
      null,
      [],
      { baseRevision: -1 },
      { baseRevision: 1.5 },
      { baseRevision: '1' },
      { baseRevision: Number.MAX_SAFE_INTEGER + 1 },
      { baseRevision: 0, path: '/tmp/out.glb' },
      { baseRevision: 0, filename: 'out.glb' },
    ]) {
      expect(() => parseSceneExportRequest(value)).toThrow(SceneExportError)
    }
  })
})

describe('revision-pinned GLB export', () => {
  it('returns a parseable static GLB with hierarchy, geometry and atlas paint', async () => {
    const document = createStaticFixture()
    const session = new EditorSession(document)
    const selection = {
      partIds: ['part-painted'],
      groupIds: [],
      faceIds: ['part-painted-face-front'],
    }
    const api = createLiveEditorApi({
      session,
      getSelection: () => selection,
    })
    const beforeUndo = session.canUndo
    const beforeRedo = session.canRedo

    const result = await api.exportScene({ baseRevision: 0 })

    expect(result.ok).toBe(true)
    if (!result.ok) {
      throw new Error(result.message)
    }
    expect(result.revision).toBe(0)
    expect(result.filename).toBe('Export fixture.glb')
    expect(result.mediaType).toBe(SCENE_EXPORT_MEDIA_TYPE)
    expect(result.byteLength).toBeLessThanOrEqual(MAX_SCENE_EXPORT_BYTES)

    const bytes = decodeBase64(result.glb)
    expect(result.byteLength).toBe(bytes.byteLength)
    const { json } = parseGlb(bytes)

    const nodeNames = json.nodes
      .map((node: Record<string, any>) => node.name)
      .filter((name: unknown): name is string => typeof name === 'string')
    expect(nodeNames).toContain('Asset group')
    expect(nodeNames).toContain('Painted box')

    const groupNode = json.nodes.find(
      (node: Record<string, any>) => node.name === 'Asset group',
    )
    expect(groupNode.matrix[12]).toBeCloseTo(3)
    expect(groupNode.matrix[13]).toBeCloseTo(0)
    expect(groupNode.matrix[14]).toBeCloseTo(0)

    const meshNode = json.nodes.find(
      (node: Record<string, any>) => node.name === 'Painted box',
    )
    const primitive = json.meshes[meshNode.mesh].primitives[0]
    const positions = json.accessors[primitive.attributes.POSITION]
    expect(positions.type).toBe('VEC3')
    expect(positions.count).toBeGreaterThan(0)
    expect(positions.min).toHaveLength(3)
    expect(positions.max).toHaveLength(3)
    expect(json.textures.length).toBeGreaterThan(0)
    expect(json.images[0].mimeType).toBe('image/png')

    expect(session.revision).toBe(0)
    expect(session.document).toBe(document)
    expect(session.canUndo).toBe(beforeUndo)
    expect(session.canRedo).toBe(beforeRedo)
    expect(selection).toEqual({
      partIds: ['part-painted'],
      groupIds: [],
      faceIds: ['part-painted-face-front'],
    })
  })

  it('exports committed rigid clips for an animated document', async () => {
    const fixture = createAnimationFixture()
    const document = {
      ...fixture.document,
      clips: commitAnimationClips(fixture.clips),
    }
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    const result = await api.exportScene({ baseRevision: 0 })

    expect(result.ok).toBe(true)
    if (!result.ok) {
      throw new Error(result.message)
    }
    const { json } = parseGlb(decodeBase64(result.glb))
    const animations = json.animations.map(
      (animation: Record<string, any>) => animation.name,
    )
    expect(animations).toEqual([
      ANIMATION_FIXTURE_CLIP_NAMES.loop,
      ANIMATION_FIXTURE_CLIP_NAMES.swing,
    ])
    for (const animation of json.animations) {
      expect(animation.channels.length).toBeGreaterThan(0)
      expect(animation.samplers.length).toBeGreaterThan(0)
      const target = animation.channels[0].target
      expect(target.node).toBeGreaterThanOrEqual(0)
      expect(['translation', 'rotation']).toContain(target.path)
    }
    expect(json.skins ?? []).toEqual([])
    const nodeNames = json.nodes
      .map((node: Record<string, any>) => node.name)
      .filter((name: unknown): name is string => typeof name === 'string')
    expect(nodeNames).toEqual(
      expect.arrayContaining([
        'Fixture',
        'Carriage',
        'Hinge',
        expect.stringContaining('Base body'),
        expect.stringContaining('Door body'),
      ]),
    )
    expect(ANIMATION_FIXTURE_NODE_IDS.door).toBe('part-door')
  })

  it('rejects a stale revision without exporting or touching history', async () => {
    const session = new EditorSession(createStaticFixture())
    const api = createLiveEditorApi({ session })

    await expect(api.exportScene({ baseRevision: 1 })).resolves.toMatchObject({
      ok: false,
      code: 'stale-revision',
    })
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('reports an empty committed project as a stable failure', async () => {
    const session = new EditorSession(
      createProject({ id: 'empty', name: 'Empty' }),
    )
    const api = createLiveEditorApi({ session })

    await expect(api.exportScene({ baseRevision: 0 })).resolves.toMatchObject({
      ok: false,
      code: 'empty-scene',
    })
    expect(session.revision).toBe(0)
  })

  it('reports an oversize GLB as scene-too-large without returning bytes', async () => {
    const session = new EditorSession(createStaticFixture())
    const api = createLiveEditorApi({
      session,
      exportOptions: { maxBytes: 16 },
    })

    const result = await api.exportScene({ baseRevision: 0 })
    expect(result).toMatchObject({ ok: false, code: 'scene-too-large' })
    if (!result.ok) {
      expect(result.message).not.toContain('glb"')
    }
    expect(session.canUndo).toBe(false)
  })

  it('bounds the helper directly against the documented default', async () => {
    const document = createStaticFixture()
    await expect(
      exportSceneGlb(
        document,
        0,
        { baseRevision: 0 },
        { maxBytes: 16 },
      ),
    ).rejects.toMatchObject({ code: 'scene-too-large' })
    expect(MAX_SCENE_EXPORT_BYTES).toBe(8 * 1024 * 1024)
  })
})
