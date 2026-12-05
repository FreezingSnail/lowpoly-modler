import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
} from '../editor/document'
import { createSampleDocument } from '../editor/document.fixtures'
import { EditorSession } from '../editor/session'
import {
  PAINT_PAGE_HEIGHT,
  PAINT_PAGE_WIDTH,
  PAINT_SLOT_SIZE,
  paintSlotLocation,
  projectAtlasTextureId,
} from '../paint/allocateUv'
import {
  LIVE_EDITOR_API_PROPERTY,
  createLiveEditorApi,
  installLiveEditorApi,
  type LiveEditorSelection,
} from './liveEditorApi'

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`missing part ${partId}`)
  }
  return part
}

function findTexture(
  document: ProjectDocument,
  textureId: string,
): TextureRecord {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    throw new Error(`missing texture ${textureId}`)
  }
  return texture
}

function mixedBatch(baseRevision: number) {
  return {
    dslVersion: 1,
    baseRevision,
    label: 'warm the storefront',
    commands: [
      {
        type: 'resize-part',
        partId: 'part-sign',
        axis: 'y',
        factor: 2,
      },
      {
        type: 'fill-face',
        faceId: 'face-wall-front',
        color: [12, 34, 56, 255],
      },
    ],
  }
}

const BG: Rgba = [10, 20, 30, 255]
const FILL: Rgba = [200, 100, 50, 255]

interface ClippingDocument {
  document: ProjectDocument
  slot: number
  textureId: string
}

/**
 * One part with a 4-corner face mapped into slot 3 of a real 256 x 265 atlas.
 * The slot is pre-painted with `BG`; the UV polygon covers only the top-left
 * portion of the slot and continues into the neighbouring slot.
 */
function clippingDocument(): ClippingDocument {
  const slot = 3
  const location = paintSlotLocation(slot)
  const pixels = new Uint8Array(PAINT_PAGE_WIDTH * PAINT_PAGE_HEIGHT * 4)

  for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
    for (let column = 0; column < PAINT_SLOT_SIZE; column += 1) {
      const offset =
        ((location.y + row) * PAINT_PAGE_WIDTH + location.x + column) * 4
      pixels[offset] = BG[0]
      pixels[offset + 1] = BG[1]
      pixels[offset + 2] = BG[2]
      pixels[offset + 3] = BG[3]
    }
  }

  const atlas: TextureRecord = {
    id: projectAtlasTextureId(0),
    ownerPartId: 'part-a',
    width: PAINT_PAGE_WIDTH,
    height: PAINT_PAGE_HEIGHT,
    pixels,
  }
  const unrelated: TextureRecord = {
    id: 'unrelated',
    ownerPartId: 'part-a',
    width: 1,
    height: 1,
    pixels: Uint8Array.of(9, 8, 7, 255),
  }

  const pixelUvs: Array<[number, number]> = [
    [96, 0],
    [144, 0],
    [144, 20],
    [96, 20],
  ]
  const face: MappedFace = {
    id: 'face-a',
    vertexIds: ['v0', 'v1', 'v2', 'v3'],
    baseColor: [1, 2, 3, 255],
    textureId: atlas.id,
    slot,
    uvs: pixelUvs.map(([x, y]) => ({
      u: x / PAINT_PAGE_WIDTH,
      v: y / PAINT_PAGE_HEIGHT,
    })),
  }
  const part = createPart({
    id: 'part-a',
    name: 'Part A',
    mesh: {
      vertices: [
        { id: 'v0', position: { x: 0, y: 0, z: 0 } },
        { id: 'v1', position: { x: 1, y: 0, z: 0 } },
        { id: 'v2', position: { x: 1, y: 1, z: 0 } },
        { id: 'v3', position: { x: 0, y: 1, z: 0 } },
      ],
      faces: [face],
    },
  })

  return {
    document: createProject({
      id: 'project-clip',
      name: 'Clip',
      parts: [part],
      textures: [atlas, unrelated],
    }),
    slot,
    textureId: atlas.id,
  }
}

function setTexel(
  pixels: Uint8Array,
  width: number,
  x: number,
  y: number,
  color: Rgba,
): void {
  const offset = (y * width + x) * 4
  pixels[offset] = color[0]
  pixels[offset + 1] = color[1]
  pixels[offset + 2] = color[2]
  pixels[offset + 3] = color[3]
}

describe('live editor api revision and execution', () => {
  it('applies a mixed resize and fill batch as one undo step', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute(mixedBatch(0))

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: ['part-sign'],
        faceIds: ['face-wall-front'],
      },
      label: 'warm the storefront',
    })

    const sign = findPart(session.document, 'part-sign')
    expect(sign.scale).toEqual({ x: 1, y: 2, z: 1 })

    const wallFace = findPart(session.document, 'part-wall').mesh
      .faces[0] as MappedFace
    expect(wallFace.baseColor).toEqual([180, 170, 150, 255])
    const atlas = findTexture(session.document, wallFace.textureId)
    expect(Array.from(atlas.pixels)).toEqual(
      new Array(4).fill(0).flatMap(() => [12, 34, 56, 255]),
    )

    expect(session.revision).toBe(1)
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(2)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a stale base revision without mutating or recording history', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute(mixedBatch(7))

    expect(result).toEqual({
      ok: false,
      code: 'stale-revision',
      revision: 0,
      issues: [],
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('keeps the entire document unchanged when a later command is invalid', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'resize-part',
          partId: 'part-sign',
          axis: 'x',
          factor: 3,
        },
        {
          type: 'fill-face',
          faceId: 'face-missing',
          color: [0, 0, 0, 255],
        },
      ],
    })

    expect(result.ok).toBe(false)
    if (result.ok) {
      throw new Error('expected invalid batch')
    }
    expect(result.code).toBe('invalid-batch')
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: 'unknown-face',
        path: 'commands[1].faceId',
        commandIndex: 1,
        field: 'faceId',
      }),
    ])
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('reports an unknown part without changing the document', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'resize-part',
          partId: 'part-missing',
          axis: 'y',
          factor: 2,
        },
      ],
    })

    expect(result).toEqual({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'unknown-part',
          path: 'commands[0].partId',
          commandIndex: 0,
          field: 'partId',
        }),
      ],
    })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('reports a busy editor without mutating the active preview', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    session.begin()
    session.preview((document) => ({ ...document, name: 'preview' }))

    const result = api.execute(mixedBatch(0))

    expect(result.ok).toBe(false)
    if (result.ok) {
      throw new Error('expected invalid batch')
    }
    expect(result.code).toBe('invalid-batch')
    expect(result.issues).toEqual([
      expect.objectContaining({ code: 'editor-busy' }),
    ])
    expect(session.document.name).toBe('preview')
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    session.cancel()
    expect(session.document).toBe(start)
  })

  it('replaces the project revision identity and rejects old batches', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    expect(api.execute(mixedBatch(0)).ok).toBe(true)
    expect(session.revision).toBe(1)

    const replacement = createProject({
      id: 'opened',
      name: 'Opened project',
      parts: [createPart({ id: 'opened-part', name: 'Opened part' })],
    })
    session.replaceDocument(replacement)

    expect(session.revision).toBe(2)
    expect(api.inspect().revision).toBe(2)
    expect(api.inspect().parts.map((part) => part.id)).toEqual([
      'opened-part',
    ])
    expect(api.inspect().parts[0].bounds).toBeUndefined()
    expect(api.inspect().faces).toEqual([])

    expect(api.execute(mixedBatch(1))).toEqual({
      ok: false,
      code: 'stale-revision',
      revision: 2,
      issues: [],
    })
    expect(session.document).toBe(replacement)
  })
})

describe('live editor api inspection', () => {
  it('reports revision, selection, hierarchy, bounds and stable face ids', () => {
    const selection: LiveEditorSelection = {
      partIds: ['part-sign'],
      groupIds: ['group-building'],
      faceIds: ['face-sign-front'],
    }
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({
      session,
      getSelection: () => selection,
    })

    const before = api.inspect()

    expect(before.revision).toBe(0)
    expect(before.selection).toEqual(selection)
    expect(before.selection).not.toBe(selection)

    expect(before.groups).toHaveLength(1)
    expect(before.groups[0]).toMatchObject({
      id: 'group-building',
      name: 'Building',
      parentGroupId: null,
      position: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
    })
    expect('bounds' in before.groups[0]).toBe(false)

    const wall = before.parts.find((part) => part.id === 'part-wall')!
    expect(wall).toMatchObject({
      name: 'Wall',
      parentGroupId: 'group-building',
    })
    expect(wall.bounds).toEqual({
      min: { x: -1, y: 0, z: 0 },
      max: { x: 1, y: 2, z: 0 },
    })

    const sign = before.parts.find((part) => part.id === 'part-sign')!
    expect(sign.bounds).toEqual({
      min: { x: -0.5, y: 1, z: 0.1 },
      max: { x: 0.5, y: 1.4, z: 0.1 },
    })

    expect(before.faces).toEqual([
      {
        id: 'face-wall-front',
        partId: 'part-wall',
        baseColor: [180, 170, 150, 255],
        textureId: 'texture-sign',
      },
      {
        id: 'face-sign-front',
        partId: 'part-sign',
        baseColor: [240, 210, 80, 255],
        textureId: null,
      },
    ])

    // Inspection owns cloned transforms, so callers cannot mutate the project.
    wall.position.x = 99
    expect(findPart(session.document, 'part-wall').position.x).toBe(0)

    expect(
      session.apply((document) => ({
        ...document,
        parts: document.parts.map((part) =>
          part.id === 'part-sign' ? { ...part, name: 'Renamed sign' } : part,
        ),
      })),
    ).toBe(true)

    const afterHumanEdit = api.inspect()
    expect(afterHumanEdit.revision).toBe(1)
    expect(
      afterHumanEdit.parts.find((part) => part.id === 'part-sign')?.name,
    ).toBe('Renamed sign')

    expect(session.undo()).toBe(true)
    expect(api.inspect().revision).toBe(2)
    expect(
      api.inspect().parts.find((part) => part.id === 'part-sign')?.name,
    ).toBe('Sign')
  })

  it('omits bounds for an empty part', () => {
    const document = createProject({
      id: 'project-empty',
      name: 'Empty',
      parts: [createPart({ id: 'empty-part', name: 'Empty part' })],
    })
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    expect(api.inspect().parts).toEqual([
      expect.objectContaining({ id: 'empty-part' }),
    ])
    expect(api.inspect().parts[0].bounds).toBeUndefined()
  })
})

describe('live editor api fill-face clipping', () => {
  it('paints only texel centres inside both the UV polygon and the slot', () => {
    const { document, slot, textureId } = clippingDocument()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })
    const originalTexture = findTexture(document, textureId)
    const originalPixels = Uint8Array.from(originalTexture.pixels)
    const unrelated = findTexture(document, 'unrelated')

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'fill-face',
          faceId: 'face-a',
          color: FILL,
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: [], faceIds: ['face-a'] },
      label: null,
    })

    const location = paintSlotLocation(slot)
    const expected = Uint8Array.from(originalPixels)
    // Polygon x 96..144, y 0..20; slot x 96..128, y 0..32. Only the top 20
    // rows of the slot are covered, and the polygon's spill into the next slot
    // is clipped away.
    for (let y = 0; y < 20; y += 1) {
      for (let x = location.x; x < location.x + PAINT_SLOT_SIZE; x += 1) {
        setTexel(expected, PAINT_PAGE_WIDTH, x, y, FILL)
      }
    }

    const afterTexture = findTexture(session.document, textureId)
    expect(afterTexture.pixels).not.toBe(originalTexture.pixels)
    expect(Array.from(afterTexture.pixels)).toEqual(Array.from(expected))

    // The face keeps its base colour; only its mapped texture record changed.
    const face = findPart(session.document, 'part-a').mesh.faces[0]
    expect(face.baseColor).toEqual([1, 2, 3, 255])
    expect(session.document.parts).toBe(document.parts)
    expect(findTexture(session.document, 'unrelated')).toBe(unrelated)
  })
})

describe('live editor api installation', () => {
  it('publishes and cleans up the global property', () => {
    const host: Record<string, unknown> = {}
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({ session })

    const cleanup = installLiveEditorApi(api, host)
    expect(host[LIVE_EDITOR_API_PROPERTY]).toBe(api)

    cleanup()
    expect(LIVE_EDITOR_API_PROPERTY in host).toBe(false)
  })
})
