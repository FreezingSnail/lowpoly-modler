import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import validator from 'gltf-validator'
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
import { captureSharedRig } from '../editor/sharedRig'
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
  buildSceneGlb,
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
    expect(
      parseSceneExportRequest({ baseRevision: 0, mode: 'model-only' }),
    ).toEqual({ baseRevision: 0, mode: 'model-only' })
    expect(
      parseSceneExportRequest({
        baseRevision: 0,
        mode: 'model-with-animations',
      }),
    ).toEqual({ baseRevision: 0, mode: 'model-with-animations' })
    const libraryIds = ['clip-drive', 'clip-second']
    const library = parseSceneExportRequest({
      baseRevision: 3,
      mode: 'animation-library',
      clipIds: libraryIds,
    })
    expect(library).toEqual({
      baseRevision: 3,
      mode: 'animation-library',
      clipIds: ['clip-drive', 'clip-second'],
    })
    expect(library.clipIds).not.toBe(libraryIds)
    // S6: skeletal profile parses and threads through; bad values refuse.
    expect(
      parseSceneExportRequest({
        baseRevision: 5,
        mode: 'animation-library',
        profile: 'skeletal',
        clipIds: ['bend'],
      }),
    ).toEqual({
      baseRevision: 5,
      mode: 'animation-library',
      profile: 'skeletal',
      clipIds: ['bend'],
    })
    expect(() =>
      parseSceneExportRequest({ baseRevision: 0, profile: 'skinned' }),
    ).toThrow(/profile/)
    expect(
      parseSceneExportRequest({ baseRevision: 4, requestId: 'export-1' }),
    ).toEqual({ baseRevision: 4, requestId: 'export-1' })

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
      { baseRevision: 0, requestId: '' },
      { baseRevision: 0, requestId: 'x'.repeat(129) },
      { baseRevision: 0, requestId: 7 },
      { requestId: 'export-1' },
      { baseRevision: 0, mode: 'model-only', requestId: 'export-1' },
      { baseRevision: 0, rootGroupId: 'g', requestId: 'export-1' },
      { baseRevision: 0, mode: 'library' },
      { baseRevision: 0, mode: 1 },
      { baseRevision: 0, mode: null },
      { baseRevision: 0, clipIds: ['clip-drive'] },
      { baseRevision: 0, mode: 'model-only', clipIds: ['clip-drive'] },
      {
        baseRevision: 0,
        mode: 'model-with-animations',
        clipIds: ['clip-drive'],
      },
      { baseRevision: 0, mode: 'animation-library' },
      { baseRevision: 0, mode: 'animation-library', clipIds: [] },
      { baseRevision: 0, mode: 'animation-library', clipIds: 'clip-drive' },
      { baseRevision: 0, mode: 'animation-library', clipIds: [1] },
      { baseRevision: 0, mode: 'animation-library', clipIds: [''] },
      { baseRevision: 0, mode: 'animation-library', clipIds: ['  '] },
      {
        baseRevision: 0,
        mode: 'animation-library',
        clipIds: ['clip-drive', 'clip-drive'],
      },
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
    if (!('glb' in result)) {
      throw new Error('expected an inline GLB export')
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
    if (!('glb' in result)) {
      throw new Error('expected an inline GLB export')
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

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('oversized GLB native delivery', () => {
  it('keeps an at-limit payload inline and never opens the native picker', async () => {
    const artifact = await buildSceneGlb(createStaticFixture(), 0, {
      baseRevision: 0,
    })
    const session = new EditorSession(createStaticFixture())
    const host = vi.fn(async ({ filename }: { filename: string }) => ({
      filename,
    }))
    const api = createLiveEditorApi({
      session,
      exportOptions: { maxBytes: artifact.byteLength },
      exportGlbFile: host,
    })

    const result = await api.exportScene({ baseRevision: 0 })

    expect(result).toMatchObject({
      ok: true,
      revision: 0,
      byteLength: artifact.byteLength,
    })
    expect(result).not.toHaveProperty('outcome')
    expect(host).not.toHaveBeenCalled()
    if (result.ok && 'glb' in result) {
      expect(result.glb.length).toBeGreaterThan(0)
    }
  })

  it('delivers an above-limit GLB through the host and redacts every path', async () => {
    const session = new EditorSession(createStaticFixture())
    const baseline = { savedRevision: 0, dirty: false }
    const host = vi.fn(
      async ({ filename }: { filename: string; bytes: Uint8Array }) => ({
        filename: `Saved ${filename}`,
      }),
    )
    const api = createLiveEditorApi({
      session,
      exportOptions: { maxBytes: 16 },
      exportGlbFile: host,
      getSaveBaseline: () => baseline,
    })
    const before = {
      revision: session.revision,
      canUndo: session.canUndo,
      canRedo: session.canRedo,
      document: session.committedDocument,
    }

    const started = await api.exportScene({ baseRevision: 0 })
    expect(started).toMatchObject({
      ok: true,
      outcome: 'pending',
      revision: 0,
      mediaType: SCENE_EXPORT_MEDIA_TYPE,
      byteLength: expect.any(Number),
    })
    if (!started.ok || !('outcome' in started)) {
      throw new Error('expected a pending delivery')
    }
    expect(started.byteLength).toBeGreaterThan(16)
    expect(started.requestId).toMatch(/^export-\d+$/)
    expect(started).not.toHaveProperty('glb')
    expect(host).toHaveBeenCalledTimes(1)
    const handed = host.mock.calls[0][0]
    expect(handed.bytes.byteLength).toBe(started.byteLength)
    expect(handed.filename.endsWith('.glb')).toBe(true)

    await host.mock.results[0].value
    const delivered = await api.exportScene({
      baseRevision: 0,
      requestId: started.requestId,
    })
    expect(delivered).toMatchObject({
      ok: true,
      outcome: 'delivered',
      byteLength: started.byteLength,
      filename: expect.stringMatching(/^Saved .+\.glb$/),
    })
    expect(JSON.stringify(delivered)).not.toMatch(
      /(\/Users\/|\/home\/|\/private\/|\/tmp\/|\\\\|[A-Za-z]:\\\\)/,
    )

    // Exactly once: the same poll token is invalid after delivery.
    await expect(
      api.exportScene({ baseRevision: 0, requestId: started.requestId }),
    ).resolves.toMatchObject({ ok: false, code: 'invalid-arguments' })

    // Reads never touch revision, history, document identity or baseline.
    expect(session.revision).toBe(before.revision)
    expect(session.canUndo).toBe(before.canUndo)
    expect(session.canRedo).toBe(before.canRedo)
    expect(session.committedDocument).toBe(before.document)
    expect(baseline).toEqual({ savedRevision: 0, dirty: false })
  })

  it('delivers an over-limit animated textured model without localizing bytes', async () => {
    const fixture = createAnimationFixture()
    const document = {
      ...fixture.document,
      clips: commitAnimationClips(fixture.clips),
    }
    const session = new EditorSession(document)
    const host = vi.fn(
      async ({ filename }: { filename: string; bytes: Uint8Array }) => ({
        filename,
      }),
    )
    const api = createLiveEditorApi({
      session,
      exportOptions: { maxBytes: 16 },
      exportGlbFile: host,
    })

    const started = await api.exportScene({ baseRevision: 0 })
    if (!started.ok || !('outcome' in started)) {
      throw new Error('expected a pending delivery')
    }
    await host.mock.results[0].value
    const { json } = parseGlb(host.mock.calls[0][0].bytes)
    expect(json.animations.map((a: any) => a.name)).toEqual([
      ANIMATION_FIXTURE_CLIP_NAMES.loop,
      ANIMATION_FIXTURE_CLIP_NAMES.swing,
    ])
    expect(json.textures.length).toBeGreaterThan(0)
    expect(json.images[0].mimeType).toBe('image/png')

    await expect(
      api.exportScene({ baseRevision: 0, requestId: started.requestId }),
    ).resolves.toMatchObject({ ok: true, outcome: 'delivered' })
    // The protocol carries only metadata; the animated bytes stayed local.
    expect(started).not.toHaveProperty('glb')
    expect(host.mock.calls[0][0].bytes.byteLength).toBe(started.byteLength)
  })

  it('reports a canceled picker without claiming a saved file', async () => {
    const session = new EditorSession(createStaticFixture())
    const host = vi.fn(async () => null)
    const api = createLiveEditorApi({
      session,
      exportOptions: { maxBytes: 16 },
      exportGlbFile: host,
    })

    const started = await api.exportScene({ baseRevision: 0 })
    if (!started.ok || !('outcome' in started)) {
      throw new Error('expected a pending delivery')
    }
    await host.mock.results[0].value
    await expect(
      api.exportScene({ baseRevision: 0, requestId: started.requestId }),
    ).resolves.toMatchObject({ ok: true, outcome: 'canceled' })
  })

  it('reports a write failure with fixed path-free text', async () => {
    const session = new EditorSession(createStaticFixture())
    const host = vi.fn(async () => {
      throw new Error('Could not write /Users/secret/Colony.glb')
    })
    const api = createLiveEditorApi({
      session,
      exportOptions: { maxBytes: 16 },
      exportGlbFile: host,
    })

    const started = await api.exportScene({ baseRevision: 0 })
    if (!started.ok || !('outcome' in started)) {
      throw new Error('expected a pending delivery')
    }
    await host.mock.results[0].value.catch(() => undefined)
    const failed = await api.exportScene({
      baseRevision: 0,
      requestId: started.requestId,
    })
    expect(failed).toMatchObject({
      ok: true,
      outcome: 'failed',
      error: 'The GLB could not be saved.',
    })
    expect(JSON.stringify(failed)).not.toMatch(
      /(\/Users\/|\/home\/|\/private\/|\/tmp\/|\\\\|[A-Za-z]:\\\\)/,
    )
  })

  it('reports stale when the project is replaced while the picker is open', async () => {
    const session = new EditorSession(createStaticFixture())
    const pending = deferred<{ filename: string } | null>()
    const api = createLiveEditorApi({
      session,
      exportOptions: { maxBytes: 16 },
      exportGlbFile: () => pending.promise,
    })

    const started = await api.exportScene({ baseRevision: 0 })
    if (!started.ok || !('outcome' in started)) {
      throw new Error('expected a pending delivery')
    }
    session.replaceDocument(createStaticFixture())
    pending.resolve({ filename: 'Colony.glb' })
    await pending.promise
    await Promise.resolve()
    await expect(
      api.exportScene({ baseRevision: 0, requestId: started.requestId }),
    ).resolves.toMatchObject({ ok: true, outcome: 'stale' })
  })

  it('reports busy while another native picker owns the slot', async () => {
    const session = new EditorSession(createStaticFixture())
    const pending = deferred<{ filename: string } | null>()
    const api = createLiveEditorApi({
      session,
      exportOptions: { maxBytes: 16 },
      exportGlbFile: () => pending.promise,
    })

    const started = await api.exportScene({ baseRevision: 0 })
    if (!started.ok || !('outcome' in started)) {
      throw new Error('expected a pending delivery')
    }
    await expect(api.exportScene({ baseRevision: 0 })).resolves.toMatchObject({
      ok: true,
      outcome: 'busy',
      requestId: started.requestId,
      kind: 'export',
    })
    await expect(
      api.importModel({ baseRevision: 0 }),
    ).resolves.toMatchObject({
      ok: true,
      outcome: 'busy',
      requestId: started.requestId,
      kind: 'export',
    })
    pending.resolve(null)
    await pending.promise
    await api.exportScene({ baseRevision: 0, requestId: started.requestId })
  })

  it('reports busy when another native picker is already open', async () => {
    const session = new EditorSession(createStaticFixture())
    const pending = deferred<Uint8Array | null>()
    const api = createLiveEditorApi({
      session,
      exportOptions: { maxBytes: 16 },
      insertComponentFile: () => pending.promise,
    })

    const started = await api.insertComponent({ baseRevision: 0 })
    if (!started.ok || !('outcome' in started)) {
      throw new Error('expected a pending component insert')
    }
    await expect(api.exportScene({ baseRevision: 0 })).resolves.toMatchObject({
      ok: true,
      outcome: 'busy',
      requestId: started.requestId,
      kind: 'component',
    })
    pending.resolve(null)
    await pending.promise
    await api.insertComponent({
      baseRevision: 0,
      requestId: started.requestId,
    })
  })

  it('rejects a poll token with no live delivery', async () => {
    const session = new EditorSession(createStaticFixture())
    const api = createLiveEditorApi({ session })
    await expect(
      api.exportScene({ baseRevision: 0, requestId: 'export-404' }),
    ).resolves.toMatchObject({ ok: false, code: 'invalid-arguments' })
  })
})

// ---------------------------------------------------------------------------
// Export modes over the live API: a two-control Shared Rig (car -> arm) with
// one mesh part, an eligible clip per control, an empty clip and a clip
// targeting the unregistered part.
// ---------------------------------------------------------------------------

const RIG_IDENTITY = { x: 0, y: 0, z: 0, w: 1 }
const RIG_ARM_POS = { x: 0, y: 1, z: 0 }
const RIG_ROOT_POS = { x: 1, y: 0, z: 0 }

function createRigFixture(options: {
  withParts?: boolean
  withRig?: boolean
  changed?: boolean
} = {}): ProjectDocument {
  const { withParts = true, withRig = true, changed = false } = options
  const key = (
    frame: number,
    position: { x: number; y: number; z: number },
    rotation = RIG_IDENTITY,
  ) => ({
    frame,
    position: { ...position },
    rotation: { ...rotation },
  })
  const halfTurn = Math.sin(Math.PI / 8)
  const base = createProject({
    id: 'project-rig-export',
    name: 'Rig fixture',
    groups: [
      createGroup({
        id: 'g-root',
        name: 'Car',
        transform: {
          ...createIdentityTransform(),
          position: { ...RIG_ROOT_POS },
        },
      }),
      createGroup({
        id: 'g-arm',
        name: 'Arm',
        parentGroupId: 'g-root',
        transform: {
          ...createIdentityTransform(),
          position: { ...RIG_ARM_POS },
        },
      }),
    ],
    parts: withParts
      ? [
          createPart({
            id: 'part-arm',
            name: 'Arm mesh',
            parentGroupId: 'g-arm',
            transform: createIdentityTransform(),
            mesh: createBoxMesh({ idPrefix: 'part-arm' }),
          }),
        ]
      : [],
    clips: [
      {
        id: 'clip-drive',
        name: 'Drive',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: 'g-arm',
            keys: [
              key(0, RIG_ARM_POS),
              key(24, RIG_ARM_POS, { x: 0, y: halfTurn, z: 0, w: Math.cos(Math.PI / 8) }),
            ],
          },
        ],
      },
      {
        id: 'clip-second',
        name: 'Second',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: 'g-root',
            keys: [key(0, RIG_ROOT_POS), key(24, RIG_ROOT_POS)],
          },
        ],
      },
      { id: 'clip-empty', name: 'Empty', endFrame: 24, loop: false, tracks: [] },
      // The part-target clip exists only when the part does, so the
      // geometry-free rig document stays valid.
      ...(withParts
        ? [
            {
              id: 'clip-part',
              name: 'PartSpin',
              endFrame: 24,
              loop: false,
              tracks: [
                {
                  nodeId: 'part-arm',
                  keys: [
                    key(0, { x: 0, y: 0, z: 0 }),
                    key(24, { x: 0.5, y: 0, z: 0 }),
                  ],
                },
              ],
            },
          ]
        : []),
    ],
  })
  const captured = withRig ? captureSharedRig(base, 'g-root', 'car') : base
  if (!changed) {
    return captured
  }
  return {
    ...captured,
    groups: captured.groups.map((group) =>
      group.id === 'g-arm'
        ? {
            ...group,
            position: { x: 99, y: group.position.y, z: group.position.z },
          }
        : group,
    ),
  }
}

function nodeNames(json: Record<string, any>): string[] {
  return (json.nodes ?? [])
    .map((node: Record<string, any>) => node.name)
    .filter((name: unknown): name is string => typeof name === 'string')
}

function animationNames(json: Record<string, any>): string[] {
  return (json.animations ?? []).map(
    (animation: Record<string, any>) => animation.name as string,
  )
}

describe('export_scene modes', () => {
  it('keeps the legacy request byte-identical to the explicit bundled mode', async () => {
    const document = createRigFixture()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    const legacy = await api.exportScene({ baseRevision: 0 })
    const explicit = await api.exportScene({
      baseRevision: 0,
      mode: 'model-with-animations',
    })

    expect(legacy.ok && explicit.ok).toBe(true)
    if (!legacy.ok || !explicit.ok) {
      throw new Error('bundled exports must succeed')
    }
    if (!('glb' in legacy) || !('glb' in explicit)) {
      throw new Error('bundled exports must be inline')
    }
    expect(legacy.filename).toBe('Rig fixture.glb')
    expect(explicit.filename).toBe('Rig fixture.glb')
    expect(explicit.glb).toBe(legacy.glb)
    expect(explicit).toMatchObject({
      revision: 0,
      mediaType: SCENE_EXPORT_MEDIA_TYPE,
      byteLength: legacy.byteLength,
    })

    const { json } = parseGlb(decodeBase64(legacy.glb))
    expect(animationNames(json)).toEqual(['Drive', 'Second', 'PartSpin'])
    expect((json.meshes ?? []).length).toBeGreaterThan(0)
    expect(nodeNames(json)).toContain('car_Rig')
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document).toBe(document)
  })

  it('exports model-only with shared paths, meshes and no animations', async () => {
    const session = new EditorSession(createRigFixture())
    const api = createLiveEditorApi({ session })

    const result = await api.exportScene({ baseRevision: 0, mode: 'model-only' })

    expect(result.ok).toBe(true)
    if (!result.ok) {
      throw new Error(result.message)
    }
    if (!('glb' in result)) {
      throw new Error('expected an inline GLB export')
    }
    expect(result.filename).toBe('Rig fixture-model.glb')
    expect(result.revision).toBe(0)
    const { json } = parseGlb(decodeBase64(result.glb))
    expect(animationNames(json)).toEqual([])
    expect((json.meshes ?? []).length).toBeGreaterThan(0)
    const names = nodeNames(json)
    expect(names).toContain('car_Rig')
    expect(names.some((name) => name.endsWith('_Pivot'))).toBe(true)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('exports a selected animation library with no meshes or images', async () => {
    const session = new EditorSession(createRigFixture())
    const api = createLiveEditorApi({ session })

    const result = await api.exportScene({
      baseRevision: 0,
      mode: 'animation-library',
      clipIds: ['clip-second', 'clip-drive'],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) {
      throw new Error(result.message)
    }
    if (!('glb' in result)) {
      throw new Error('expected an inline GLB export')
    }
    expect(result.filename).toBe('Rig fixture-animations.glb')
    expect(result.revision).toBe(0)
    const { json } = parseGlb(decodeBase64(result.glb))
    // Document order, not request order, and only the selected clips.
    expect(animationNames(json)).toEqual(['Drive', 'Second'])
    expect(json.meshes ?? []).toEqual([])
    expect(json.images ?? []).toEqual([])
    expect(json.textures ?? []).toEqual([])
    expect(nodeNames(json)).toContain('car_Rig')
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('exports a geometry-free rig library while model modes stay empty-scene', async () => {
    const session = new EditorSession(createRigFixture({ withParts: false }))
    const api = createLiveEditorApi({ session })

    const library = await api.exportScene({
      baseRevision: 0,
      mode: 'animation-library',
      clipIds: ['clip-drive'],
    })
    expect(library.ok).toBe(true)
    if (!library.ok) {
      throw new Error(library.message)
    }
    if (!('glb' in library)) {
      throw new Error('expected an inline GLB export')
    }
    expect(library.filename).toBe('Rig fixture-animations.glb')
    const { json } = parseGlb(decodeBase64(library.glb))
    expect(animationNames(json)).toEqual(['Drive'])
    expect(json.meshes ?? []).toEqual([])
    expect(nodeNames(json)).toContain('car_Rig')

    await expect(
      api.exportScene({ baseRevision: 0, mode: 'model-only' }),
    ).resolves.toMatchObject({ ok: false, code: 'empty-scene' })
    await expect(api.exportScene({ baseRevision: 0 })).resolves.toMatchObject({
      ok: false,
      code: 'empty-scene',
    })
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rejects unknown and incompatible library selections in request order', async () => {
    const session = new EditorSession(createRigFixture())
    const api = createLiveEditorApi({ session })
    const library = (clipIds: string[]) =>
      api.exportScene({ baseRevision: 0, mode: 'animation-library', clipIds })

    await expect(library(['clip-drive', 'clip-missing'])).resolves.toMatchObject({
      ok: false,
      code: 'unknown-clip',
    })
    const unknownFirst = await library(['clip-missing', 'clip-empty'])
    expect(unknownFirst).toMatchObject({ ok: false, code: 'unknown-clip' })
    if (!unknownFirst.ok) {
      expect(unknownFirst.message).toContain('clip-missing')
    }

    await expect(library(['clip-empty'])).resolves.toMatchObject({
      ok: false,
      code: 'incompatible-clip',
    })
    const unregistered = await library(['clip-part'])
    expect(unregistered).toMatchObject({ ok: false, code: 'incompatible-clip' })
    if (!unregistered.ok) {
      expect(unregistered.message).toContain('part-arm')
    }

    await expect(library(['clip-drive', 'clip-drive'])).resolves.toMatchObject({
      ok: false,
      code: 'invalid-arguments',
    })
    await expect(
      api.exportScene({ baseRevision: 0, mode: 'animation-library' }),
    ).resolves.toMatchObject({ ok: false, code: 'invalid-arguments' })
    await expect(
      api.exportScene({
        baseRevision: 0,
        mode: 'model-only',
        clipIds: ['clip-drive'],
      }),
    ).resolves.toMatchObject({ ok: false, code: 'invalid-arguments' })
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('validates shape before revision and revision before clip resolution', async () => {
    const session = new EditorSession(createRigFixture())
    const api = createLiveEditorApi({ session })

    await expect(
      api.exportScene({
        baseRevision: 99,
        mode: 'animation-library',
        clipIds: ['clip-drive', 'clip-drive'],
      }),
    ).resolves.toMatchObject({ ok: false, code: 'invalid-arguments' })
    await expect(
      api.exportScene({
        baseRevision: 99,
        mode: 'animation-library',
        clipIds: ['clip-missing'],
      }),
    ).resolves.toMatchObject({ ok: false, code: 'stale-revision' })
    expect(session.revision).toBe(0)
  })

  it('reports missing and changed rigs for library and bundled exports', async () => {
    const noRig = createLiveEditorApi({
      session: new EditorSession(createRigFixture({ withRig: false })),
    })
    await expect(
      noRig.exportScene({
        baseRevision: 0,
        mode: 'animation-library',
        clipIds: ['clip-drive'],
      }),
    ).resolves.toMatchObject({ ok: false, code: 'shared-rig-required' })

    const changedSession = new EditorSession(createRigFixture({ changed: true }))
    const changed = createLiveEditorApi({ session: changedSession })
    await expect(
      changed.exportScene({
        baseRevision: 0,
        mode: 'animation-library',
        clipIds: ['clip-drive'],
      }),
    ).resolves.toMatchObject({ ok: false, code: 'shared-rig-changed' })
    await expect(changed.exportScene({ baseRevision: 0 })).resolves.toMatchObject({
      ok: false,
      code: 'shared-rig-changed',
    })
    await expect(
      changed.exportScene({ baseRevision: 0, mode: 'model-only' }),
    ).resolves.toMatchObject({ ok: false, code: 'shared-rig-changed' })
    expect(changedSession.revision).toBe(0)
    expect(changedSession.canUndo).toBe(false)
  })

  it('bounds library exports by the same 8 MiB limit', async () => {
    const session = new EditorSession(createRigFixture({ withParts: false }))
    const api = createLiveEditorApi({
      session,
      exportOptions: { maxBytes: 16 },
    })

    await expect(
      api.exportScene({
        baseRevision: 0,
        mode: 'animation-library',
        clipIds: ['clip-drive'],
      }),
    ).resolves.toMatchObject({ ok: false, code: 'scene-too-large' })
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})

describe('emissive strength GLB mapping (M06)', () => {
  function lampDocument(strength: number | undefined): ProjectDocument {
    const part = createPart({
      id: 'part-lamp',
      name: 'Lamp',
      transform: createIdentityTransform(),
      mesh: createBoxMesh({ idPrefix: 'part-lamp' }),
    })
    const document = createProject({
      id: 'project-m06',
      name: 'M06 lamp',
      parts: [part],
      materials: [{
        id: 'mat-lamp',
        name: 'LampGlow',
        color: [255, 200, 120, 255],
        emissive: [0.25, 0.5, 1],
        ...(strength === undefined ? {} : { emissiveStrength: strength }),
      }],
    })
    for (const face of document.parts[0].mesh.faces) {
      face.materialId = 'mat-lamp'
    }
    return document
  }

  async function lampMaterial(strength: number | undefined) {
    const session = new EditorSession(lampDocument(strength))
    const api = createLiveEditorApi({ session })
    const result = await api.exportScene({ baseRevision: 0 })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.message)
    if (!('glb' in result)) throw new Error('expected an inline GLB export')
    const bytes = decodeBase64(result.glb)
    const { json } = parseGlb(bytes)
    const material = json.materials.find(
      (entry: Record<string, any>) => entry.name === 'LampGlow',
    )!
    return { bytes, json, material }
  }

  it('strength 3: factor clamped ≤1 in range, extension carries 3, effective == color×3, validator-clean', async () => {
    const { bytes, json, material } = await lampMaterial(3)
    expect(material.emissiveFactor).toEqual([0.25, 0.5, 1])
    expect(material.emissiveFactor.every((c: number) => c >= 0 && c <= 1)).toBe(true)
    expect(material.extensions.KHR_materials_emissive_strength.emissiveStrength).toBe(3)
    expect(json.extensionsUsed).toContain('KHR_materials_emissive_strength')
    const effective = material.emissiveFactor.map((c: number) => c * 3)
    expect(effective).toEqual([0.75, 1.5, 3])
    const validation = await validator.validateBytes(bytes, { maxIssues: 0 })
    expect(validation.issues.numErrors).toBe(0)
  })

  it('unit strength (absent or explicit 1) emits no extension; zero emits strength 0', async () => {
    for (const strength of [undefined, 1] as const) {
      const { json, material } = await lampMaterial(strength)
      expect(material.emissiveFactor).toEqual([0.25, 0.5, 1])
      expect(material.extensions?.KHR_materials_emissive_strength).toBeUndefined()
      expect(json.extensionsUsed ?? []).not.toContain('KHR_materials_emissive_strength')
    }
    const zero = await lampMaterial(0)
    expect(zero.material.extensions.KHR_materials_emissive_strength.emissiveStrength).toBe(0)
    expect(zero.material.emissiveFactor.map((c: number) => c * 0)).toEqual([0, 0, 0])
  })
})

describe('double-sided state in GLB export (M04)', () => {
  function sidedDocument(): ProjectDocument {
    const mkPart = (id: string, materialId: string) => {
      const part = createPart({
        id,
        name: id,
        transform: { ...createIdentityTransform(), position: { x: 0, y: 0, z: 0 } },
        mesh: createBoxMesh({ idPrefix: id }),
      })
      return {
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face) => ({ ...face, materialId })),
        },
      }
    }
    return createProject({
      id: 'project-m04',
      name: 'M04 sidedness',
      parts: [
        mkPart('part-double', 'mat-double'),
        mkPart('part-front', 'mat-front'),
        mkPart('part-legacy', 'mat-legacy'),
      ],
      materials: [
        { id: 'mat-double', name: 'DoubleMatte', color: [200, 30, 30, 255], doubleSided: true },
        { id: 'mat-front', name: 'FrontMatte', color: [200, 30, 30, 255], doubleSided: false },
        { id: 'mat-legacy', name: 'LegacyMatte', color: [200, 30, 30, 255] },
      ],
    })
  }

  it('true exports doubleSided, explicit false and absent stay front-only, bindings split', async () => {
    const session = new EditorSession(sidedDocument())
    const api = createLiveEditorApi({ session })
    const result = await api.exportScene({ baseRevision: 0 })
    expect(result.ok).toBe(true)
    if (!result.ok || !('glb' in result)) return
    const { json } = parseGlb(decodeBase64(result.glb))
    const byName = (name: string) =>
      json.materials.find((m: Record<string, any>) => m.name === name)!
    expect(byName('DoubleMatte').doubleSided).toBe(true)
    expect(byName('FrontMatte').doubleSided ?? false).toBe(false)
    expect(byName('LegacyMatte').doubleSided ?? false).toBe(false)
    // Equal colours, different sidedness: distinct GLB materials.
    const names = new Set(json.materials.map((m: Record<string, any>) => m.name))
    expect(names.size).toBeGreaterThanOrEqual(3)
  })
})
