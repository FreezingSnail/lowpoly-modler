import { describe, expect, it, vi } from 'vitest'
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
  allocateUv,
  paintSlotLocation,
  projectAtlasTextureId,
} from '../paint/allocateUv'
import {
  LIVE_EDITOR_API_PROPERTY,
  createLiveEditorApi,
  installLiveEditorApi,
  type LiveEditorSelection,
} from './liveEditorApi'

// Delegate to the real allocator by default so tests can inject one unexpected
// failure without replacing allocation behavior elsewhere.
vi.mock('../paint/allocateUv', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../paint/allocateUv')>()
  return { ...actual, allocateUv: vi.fn(actual.allocateUv) }
})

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

function hasColor(pixels: Uint8Array, color: Rgba): boolean {
  for (let offset = 0; offset < pixels.length; offset += 4) {
    if (
      pixels[offset] === color[0] &&
      pixels[offset + 1] === color[1] &&
      pixels[offset + 2] === color[2] &&
      pixels[offset + 3] === color[3]
    ) {
      return true
    }
  }
  return false
}

/** One triangle mapped into an imported image with no slot-window clipping. */
function importedDocument(
  faceId: string,
  uvs: Array<{ u: number; v: number }>,
  width = 8,
  height = 8,
): { document: ProjectDocument; textureId: string } {
  const textureId = 'imported-paint'
  const texture: TextureRecord = {
    id: textureId,
    ownerPartId: 'part-a',
    width,
    height,
    kind: 'imported',
    source: {
      name: 'Paint import',
      uri: null,
      mimeType: 'image/png',
      width,
      height,
      wrap: 'clamp',
    },
    pixels: new Uint8Array(width * height * 4),
  }
  const face: MappedFace = {
    id: faceId,
    vertexIds: ['v0', 'v1', 'v2'],
    baseColor: [1, 2, 3, 255],
    textureId,
    slot: 0,
    uvs,
  }
  const part = createPart({
    id: 'part-a',
    name: 'Part A',
    mesh: {
      vertices: [
        { id: 'v0', position: { x: 0, y: 0, z: 0 } },
        { id: 'v1', position: { x: 1, y: 0, z: 0 } },
        { id: 'v2', position: { x: 0, y: 1, z: 0 } },
      ],
      faces: [face],
    },
  })
  return {
    document: createProject({
      id: 'project-import',
      name: 'Import',
      parts: [part],
      textures: [texture],
    }),
    textureId,
  }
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

const DRAW: Rgba = [90, 80, 70, 255]
const IDENTITY_POSE = { x: 0, y: 0, z: 0, w: 1 }

function mixedPaintCommands(): Array<Record<string, unknown>> {
  return [
    { type: 'create-clip', clipId: 'clip-paint', name: 'Paint' },
    {
      type: 'set-key',
      clipId: 'clip-paint',
      nodeId: 'part-sign',
      frame: 0,
      position: { x: 0, y: 0, z: 0 },
      rotation: IDENTITY_POSE,
    },
    { type: 'make-face-paintable', faceId: 'face-sign-front' },
    { type: 'fill-face', faceId: 'face-sign-front', color: FILL },
    {
      type: 'draw-face-shape',
      faceId: 'face-sign-front',
      kind: 'line' as const,
      space: 'face' as const,
      start: { x: 0, y: 0 },
      end: { x: 1, y: 1 },
      color: DRAW,
    },
  ]
}

describe('live editor api paint planner', () => {
  it('commits animation, allocation, fill and face drawing as one undo step', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      label: 'paint the hinge',
      commands: mixedPaintCommands(),
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: [],
        faceIds: ['face-sign-front'],
        clipIds: ['clip-paint'],
        textureIds: ['project-atlas'],
      },
      label: 'paint the hinge',
    })

    const clip = session.document.clips[0]
    expect(clip.id).toBe('clip-paint')
    expect(clipFrames(session.document, 'clip-paint')).toEqual([0])

    const face = findPart(session.document, 'part-sign').mesh
      .faces[0] as MappedFace
    expect(face.textureId).toBe('project-atlas')
    expect(face.slot).toBe(0)
    // Allocation keeps the solid face colour; only the mapping changes.
    expect(face.baseColor).toEqual([240, 210, 80, 255])
    expect(face.uvs).toHaveLength(face.vertexIds.length)

    const atlas = findTexture(session.document, 'project-atlas')
    expect(hasColor(atlas.pixels, FILL)).toBe(true)
    expect(hasColor(atlas.pixels, DRAW)).toBe(true)
    const committedPixels = Uint8Array.from(atlas.pixels)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(2)
    expect(session.canUndo).toBe(false)
    expect(session.document.clips).toEqual([])
    expect(
      (findPart(session.document, 'part-sign').mesh.faces[0] as MappedFace)
        .textureId,
    ).toBeNull()
    expect(session.document.textures).toHaveLength(1)
    expect(session.document.textures[0].pixels).not.toEqual(committedPixels)
  })

  it('rolls back a mixed paint batch whose final endpoint is off-image', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const commands = mixedPaintCommands()
    commands[4] = {
      type: 'draw-face-shape',
      faceId: 'face-sign-front',
      kind: 'line',
      start: { x: 0, y: 0 },
      end: { x: 256, y: 0 },
      color: DRAW,
    }

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands,
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'invalid-pixel-coordinate',
          path: 'commands[4].end.x',
          commandIndex: 4,
          field: 'end',
        }),
      ],
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document.textures).toHaveLength(1)
    expect(session.document.clips).toEqual([])
  })

  it('leaves an existing imported mapping alone for make-face-paintable', () => {
    const { document, textureId } = importedDocument('face-imported', [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 0, v: 1 },
    ])
    const imported = findTexture(document, textureId)
    const pixels = imported.pixels
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'make-face-paintable', faceId: 'face-imported' }],
    })

    expect(result).toEqual({
      ok: true,
      revision: 0,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(session.document).toBe(document)
    expect(findTexture(session.document, textureId).pixels).toBe(pixels)
    const face = findPart(session.document, 'part-a').mesh.faces[0] as MappedFace
    expect(face.textureId).toBe(textureId)
    expect(face.slot).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('draws a rectangle in image space and clips it to the atlas slot', () => {
    const { document, slot, textureId } = clippingDocument()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'draw-face-shape',
          faceId: 'face-a',
          kind: 'rectangle',
          start: { x: 96, y: 0 },
          end: { x: 127, y: 19 },
          color: DRAW,
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: [],
        faceIds: ['face-a'],
        textureIds: [textureId],
      },
      label: null,
    })

    const texture = findTexture(session.document, textureId)
    const texel = (x: number, y: number) =>
      Array.from(texture.pixels.slice((y * PAINT_PAGE_WIDTH + x) * 4, (y * PAINT_PAGE_WIDTH + x) * 4 + 4))
    expect(texel(96, 0)).toEqual([...DRAW])
    expect(texel(127, 19)).toEqual([...DRAW])
    expect(texel(96, 19)).toEqual([...DRAW])
    expect(texel(127, 0)).toEqual([...DRAW])
    // The polygon spills into the next slot, but the slot window clips it.
    expect(texel(128, 0)).toEqual([0, 0, 0, 0])
    expect(texel(95, 0)).toEqual([0, 0, 0, 0])
    const face = findPart(session.document, 'part-a').mesh.faces[0]
    expect(face.baseColor).toEqual([1, 2, 3, 255])
    expect(session.document.parts).toBe(document.parts)
    expect(slot).toBe(3)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(document)
    expect(findTexture(session.document, textureId).pixels).toBe(
      findTexture(document, textureId).pixels,
    )
  })

  it('projects face-space endpoints onto a nonzero atlas slot', () => {
    const { document, textureId } = clippingDocument()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'draw-face-shape',
          faceId: 'face-a',
          kind: 'line',
          space: 'face',
          start: { x: 0, y: 0 },
          end: { x: 1, y: 1 },
          color: FILL,
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: [],
        faceIds: ['face-a'],
        textureIds: [textureId],
      },
      label: null,
    })

    const texture = findTexture(session.document, textureId)
    const texel = (x: number, y: number) =>
      Array.from(texture.pixels.slice((y * PAINT_PAGE_WIDTH + x) * 4, (y * PAINT_PAGE_WIDTH + x) * 4 + 4))
    // The slot's paintBounds start at x = 96, y = 0 and are 32 x 20 texels.
    expect(texel(96, 0)).toEqual([...FILL])
    expect(texel(127, 19)).toEqual([...FILL])
    expect(texel(128, 0)).toEqual([0, 0, 0, 0])
  })

  it('maps a one-texel face-space dimension to its sole texel', () => {
    const { document, textureId } = importedDocument(
      'face-tiny',
      [
        { u: 4.2 / 8, v: 4.2 / 8 },
        { u: 4.8 / 8, v: 4.2 / 8 },
        { u: 4.2 / 8, v: 4.8 / 8 },
      ],
      8,
      8,
    )
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    expect(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'draw-face-shape',
            faceId: 'face-tiny',
            kind: 'rectangle',
            space: 'face',
            start: { x: 0, y: 0 },
            end: { x: 1, y: 1 },
            color: DRAW,
          },
        ],
      }),
    ).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: [],
        faceIds: ['face-tiny'],
        textureIds: [textureId],
      },
      label: null,
    })

    const texture = findTexture(session.document, textureId)
    const texel = (x: number, y: number) =>
      Array.from(texture.pixels.slice((y * 8 + x) * 4, (y * 8 + x) * 4 + 4))
    expect(texel(4, 4)).toEqual([...DRAW])
    expect(texel(3, 4)).toEqual([0, 0, 0, 0])
    expect(texel(5, 4)).toEqual([0, 0, 0, 0])
  })

  it('treats identical-colour and empty-intersection draws as no-ops', () => {
    const { document } = clippingDocument()
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })

    const same = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'draw-face-shape',
          faceId: 'face-a',
          kind: 'line',
          start: { x: 96, y: 0 },
          end: { x: 96, y: 0 },
          color: BG,
        },
      ],
    })
    expect(same).toEqual({
      ok: true,
      revision: 0,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(session.document).toBe(document)

    const offImage = importedDocument('face-off', [
      { u: 20.5 / 16, v: 20.5 / 16 },
      { u: 24.5 / 16, v: 20.5 / 16 },
      { u: 20.5 / 16, v: 24.5 / 16 },
    ], 16, 16)
    const offSession = new EditorSession(offImage.document)
    const offApi = createLiveEditorApi({ session: offSession })

    const empty = offApi.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'draw-face-shape',
          faceId: 'face-off',
          kind: 'line',
          space: 'face',
          start: { x: 0, y: 0 },
          end: { x: 1, y: 1 },
          color: DRAW,
        },
      ],
    })
    expect(empty).toEqual({
      ok: true,
      revision: 0,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(offSession.document).toBe(offImage.document)
    expect(offSession.canUndo).toBe(false)
  })

  it('maps an allocation failure to paint-allocation-failed on the face', () => {
    const flat = createProject({
      id: 'project-flat',
      name: 'Flat',
      parts: [
        createPart({
          id: 'part-flat',
          name: 'Flat',
          mesh: {
            vertices: [
              { id: 'v0', position: { x: 0, y: 0, z: 0 } },
              { id: 'v1', position: { x: 1, y: 0, z: 0 } },
              { id: 'v2', position: { x: 2, y: 0, z: 0 } },
            ],
            faces: [
              {
                id: 'face-flat',
                vertexIds: ['v0', 'v1', 'v2'],
                baseColor: [1, 2, 3, 255],
                textureId: null,
                slot: null,
                uvs: null,
              },
            ],
          },
        }),
      ],
    })
    const session = new EditorSession(flat)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'make-face-paintable', faceId: 'face-flat' }],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'paint-allocation-failed',
          path: 'commands[0].faceId',
          commandIndex: 0,
          field: 'faceId',
        }),
      ],
    })
    if (!result.ok) {
      expect(result.issues[0].message).not.toMatch(/degenerate/i)
    }
    expect(session.document).toBe(flat)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('uses the generic edit-failed boundary for unexpected allocator errors', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    vi.mocked(allocateUv).mockImplementationOnce(() => {
      throw new RangeError('internal projection exploded')
    })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'make-face-paintable', faceId: 'face-sign-front' }],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'edit-failed',
          path: '$',
          commandIndex: null,
          field: '$',
        }),
      ],
    })
    if (!result.ok) {
      expect(result.issues[0].message).not.toContain('internal projection')
    }
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('uses the generic edit-failed boundary for a missing allocation result', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    vi.mocked(allocateUv).mockImplementationOnce(() => ({
      document: start,
      allocations: [],
    }))

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'make-face-paintable', faceId: 'face-sign-front' }],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'edit-failed',
          path: '$',
          commandIndex: null,
          field: '$',
        }),
      ],
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('reports a draw on an unmapped face target', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    expect(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          {
            type: 'draw-face-shape',
            faceId: 'face-sign-front',
            kind: 'line',
            start: { x: 0, y: 0 },
            end: { x: 1, y: 1 },
            color: DRAW,
          },
        ],
      }),
    ).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      issues: [
        expect.objectContaining({
          code: 'unmapped-face',
          path: 'commands[0].faceId',
          field: 'faceId',
        }),
      ],
    })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})

describe('live editor api empty-scene creation', () => {
  function emptyProject(): ProjectDocument {
    return createProject({ id: 'project-empty', name: 'Empty' })
  }

  it('creates and places a primitive from revision zero as one undo step', () => {
    const start = emptyProject()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    expect(api.inspect()).toMatchObject({
      revision: 0,
      parts: [],
      faces: [],
    })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      label: 'Add and place a box',
      commands: [
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 1, y: 0.5, z: -2 },
        },
        {
          type: 'transform-part',
          partId: 'part-box-r0-0',
          rotation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
          scale: { x: 2, y: 1, z: 0.5 },
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-box-r0-0'], faceIds: [] },
      label: 'Add and place a box',
    })

    expect(session.revision).toBe(1)
    expect(session.document.parts).toHaveLength(1)
    const created = findPart(session.document, 'part-box-r0-0')
    expect(created).toMatchObject({
      name: 'Box',
      parentGroupId: null,
      position: { x: 1, y: 0.5, z: -2 },
      rotation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
      scale: { x: 2, y: 1, z: 0.5 },
      pivot: { x: 0, y: 0, z: 0 },
    })
    expect(created.mesh.vertices).toHaveLength(8)
    expect(created.mesh.faces).toHaveLength(6)
    expect(created.mesh.vertices[0].id).toBe('part-box-r0-0-vertex-0')
    expect(created.mesh.faces[0].id).toBe('part-box-r0-0-face-bottom')

    const after = api.inspect()
    expect(after.revision).toBe(1)
    const inspected = after.parts.find((part) => part.id === 'part-box-r0-0')
    expect(inspected?.bounds).toEqual({
      min: { x: -0.5, y: -0.5, z: -0.5 },
      max: { x: 0.5, y: 0.5, z: 0.5 },
    })
    expect(after.faces.map((face) => face.id)).toContain(
      'part-box-r0-0-face-bottom',
    )

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(2)
    expect(session.canUndo).toBe(false)

    expect(
      session.apply((document) => ({ ...document, name: 'Started again' })),
    ).toBe(true)
    expect(session.revision).toBe(3)
    expect(session.document.name).toBe('Started again')
  })

  it('resolves deterministic generated ids around existing nodes', () => {
    const start = createProject({
      id: 'project-existing',
      name: 'Existing',
      parts: [
        createPart({ id: 'part-box-r0-0', name: 'Preexisting box' }),
      ],
    })
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 0, y: 0, z: 0 },
        },
      ],
    })

    expect(result).toMatchObject({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-box-r0-0-1'] },
    })
    expect(session.document.parts.map((part) => part.id)).toEqual([
      'part-box-r0-0',
      'part-box-r0-0-1',
    ])
  })

  it('rejects a stale add batch without mutating the empty scene', () => {
    const start = emptyProject()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    expect(
      api.execute({
        dslVersion: 1,
        baseRevision: 1,
        commands: [
          {
            type: 'add-part',
            primitive: 'plane',
            position: { x: 0, y: 0, z: 0 },
          },
        ],
      }),
    ).toEqual({
      ok: false,
      code: 'stale-revision',
      revision: 0,
      issues: [],
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rejects unknown primitives and invalid transforms atomically', () => {
    const start = emptyProject()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const unknown = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          primitive: 'dodecahedron',
          position: { x: 0, y: 0, z: 0 },
        },
      ],
    })
    expect(unknown).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'unknown-primitive',
          path: 'commands[0].primitive',
          commandIndex: 0,
          field: 'primitive',
        }),
      ],
    })

    const invalid = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 0, y: 0, z: 0 },
        },
        {
          type: 'transform-part',
          partId: 'part-box-r0-0',
          scale: { x: 1, y: 0, z: 1 },
        },
      ],
    })
    expect(invalid).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'invalid-transform',
          path: 'commands[1].scale.y',
          commandIndex: 1,
          field: 'scale',
        }),
      ],
    })

    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a batch whose later transform targets a missing part', () => {
    const start = emptyProject()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'add-part',
          primitive: 'cylinder',
          position: { x: 0, y: 0.5, z: 0 },
        },
        {
          type: 'transform-part',
          partId: 'part-missing',
          position: { x: 5, y: 0, z: 0 },
        },
      ],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'unknown-part',
          path: 'commands[1].partId',
          commandIndex: 1,
          field: 'partId',
        }),
      ],
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('transforms an existing part without touching its mesh or pivot', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })
    const original = findPart(start, 'part-sign')

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'transform-part',
          partId: 'part-sign',
          position: { x: 2, y: 3, z: 4 },
          rotation: { x: 0, y: 2, z: 0, w: 2 },
          scale: { x: 2, y: 2, z: 2 },
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-sign'], faceIds: [] },
      label: null,
    })
    const transformed = findPart(session.document, 'part-sign')
    expect(transformed.position).toEqual({ x: 2, y: 3, z: 4 })
    expect(transformed.rotation.x).toBe(0)
    expect(transformed.rotation.y).toBeCloseTo(Math.SQRT1_2, 12)
    expect(transformed.rotation.z).toBe(0)
    expect(transformed.rotation.w).toBeCloseTo(Math.SQRT1_2, 12)
    expect(transformed.scale).toEqual({ x: 2, y: 2, z: 2 })
    expect(transformed.pivot).toEqual(original.pivot)
    expect(transformed.mesh).toBe(original.mesh)
  })
})

const IDENTITY_ROTATION = { x: 0, y: 0, z: 0, w: 1 }

function clipFrames(document: ProjectDocument, clipId: string): number[] {
  const clip = document.clips.find((candidate) => candidate.id === clipId)
  const track = clip?.tracks.find((candidate) => candidate.nodeId === 'part-sign')
  return track?.keys.map((key) => key.frame) ?? []
}

function seedAnimation(): {
  session: EditorSession
  api: ReturnType<typeof createLiveEditorApi>
} {
  const session = new EditorSession(createSampleDocument())
  const api = createLiveEditorApi({ session })
  const result = api.execute({
    dslVersion: 1,
    baseRevision: 0,
    commands: [
      { type: 'create-clip', clipId: 'clip-a', name: 'A', endFrame: 24 },
      {
        type: 'set-key',
        clipId: 'clip-a',
        nodeId: 'part-sign',
        frame: 0,
        position: { x: 1, y: 0, z: 0 },
        rotation: IDENTITY_ROTATION,
      },
      {
        type: 'set-key',
        clipId: 'clip-a',
        nodeId: 'part-sign',
        frame: 12,
        position: { x: 2, y: 0, z: 0 },
        rotation: IDENTITY_ROTATION,
      },
      {
        type: 'set-key',
        clipId: 'clip-a',
        nodeId: 'part-sign',
        frame: 24,
        position: { x: 3, y: 0, z: 0 },
        rotation: IDENTITY_ROTATION,
      },
      {
        type: 'set-key',
        clipId: 'clip-a',
        nodeId: 'group-building',
        frame: 0,
        position: { x: 0, y: 0, z: 0 },
        rotation: IDENTITY_ROTATION,
      },
    ],
  })
  if (!result.ok) {
    throw new Error('expected the animation seed batch to succeed')
  }
  return { session, api }
}

describe('live editor api animation planner', () => {
  it('creates a clip and keys parts and groups in one batch with defaults', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-clip', clipId: 'clip-wave', name: 'Wave' },
        {
          type: 'set-key',
          clipId: 'clip-wave',
          nodeId: 'part-sign',
          frame: 12,
          position: { x: 1, y: 2, z: 3 },
          rotation: IDENTITY_ROTATION,
        },
        {
          type: 'set-key',
          clipId: 'clip-wave',
          nodeId: 'part-sign',
          frame: 0,
          position: { x: 0, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
        {
          type: 'set-key',
          clipId: 'clip-wave',
          nodeId: 'part-sign',
          frame: 24,
          position: { x: 2, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
        {
          type: 'set-key',
          clipId: 'clip-wave',
          nodeId: 'group-building',
          frame: 0,
          position: { x: 0, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: [],
        faceIds: [],
        clipIds: ['clip-wave'],
      },
      label: null,
    })

    const clip = session.document.clips[0]
    expect(clip).toMatchObject({
      id: 'clip-wave',
      name: 'Wave',
      endFrame: 24,
      loop: false,
    })
    expect(clip.tracks.map((track) => track.nodeId)).toEqual([
      'part-sign',
      'group-building',
    ])
    expect(clipFrames(session.document, 'clip-wave')).toEqual([0, 12, 24])
    // Animation edits only change the clip, never the target's rest transform.
    expect(findPart(session.document, 'part-sign').position).toEqual(
      findPart(start, 'part-sign').position,
    )

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(2)
  })

  it('allows duplicate display names and dedups clip ids in first-touch order', () => {
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-clip', clipId: 'clip-b', name: 'Take' },
        { type: 'create-clip', clipId: 'clip-a', name: 'Take' },
        {
          type: 'set-key',
          clipId: 'clip-b',
          nodeId: 'part-sign',
          frame: 0,
          position: { x: 0, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
        {
          type: 'set-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          frame: 0,
          position: { x: 1, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
        {
          type: 'set-key',
          clipId: 'clip-b',
          nodeId: 'part-sign',
          frame: 1,
          position: { x: 2, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 1,
      affected: {
        partIds: [],
        faceIds: [],
        clipIds: ['clip-b', 'clip-a'],
      },
      label: null,
    })
    expect(session.document.clips.map((clip) => [clip.id, clip.name])).toEqual([
      ['clip-b', 'Take'],
      ['clip-a', 'Take'],
    ])
  })

  it('runs replace, move, update and delete as one revision and one undo', () => {
    const { session, api } = seedAnimation()
    const afterSeed = session.document

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      label: 'retime the wave',
      commands: [
        {
          type: 'set-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          frame: 12,
          position: { x: 9, y: 1, z: 2 },
          rotation: IDENTITY_ROTATION,
        },
        {
          type: 'move-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          fromFrame: 0,
          toFrame: 6,
        },
        {
          type: 'update-clip',
          clipId: 'clip-a',
          name: 'Wave 2',
          endFrame: 30,
          loop: true,
        },
        {
          type: 'delete-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          frame: 24,
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 2,
      affected: {
        partIds: [],
        faceIds: [],
        clipIds: ['clip-a'],
      },
      label: 'retime the wave',
    })

    const clip = session.document.clips[0]
    expect(clip).toMatchObject({ name: 'Wave 2', endFrame: 30, loop: true })
    expect(clipFrames(session.document, 'clip-a')).toEqual([6, 12])

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(afterSeed)
    expect(session.revision).toBe(3)
    expect(session.document.clips[0]).toMatchObject({
      name: 'A',
      endFrame: 24,
      loop: false,
    })
    expect(clipFrames(session.document, 'clip-a')).toEqual([0, 12, 24])
  })

  it('treats exact repeats, sign-equivalent poses and same-frame moves as no-ops', () => {
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({ session })

    expect(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          { type: 'create-clip', clipId: 'clip-a', name: 'A' },
          {
            type: 'set-key',
            clipId: 'clip-a',
            nodeId: 'part-sign',
            frame: 0,
            position: { x: 1, y: 2, z: 3 },
            // A raw scale is normalized to the identity rotation.
            rotation: { x: 0, y: 0, z: 0, w: 2 },
          },
        ],
      }).ok,
    ).toBe(true)
    const before = session.document
    const storedRotation = session.document.clips[0].tracks[0].keys[0].rotation
    expect(storedRotation).toEqual(IDENTITY_ROTATION)

    const noop = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        {
          type: 'set-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          frame: 0,
          position: { x: 1, y: 2, z: 3 },
          // Sign-negated spelling of the stored identity pose.
          rotation: { x: 0, y: 0, z: 0, w: -1 },
        },
        {
          type: 'update-clip',
          clipId: 'clip-a',
          name: 'A',
          endFrame: 24,
          loop: false,
        },
        {
          type: 'move-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          fromFrame: 0,
          toFrame: 0,
        },
      ],
    })

    expect(noop).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(session.document).toBe(before)
    expect(session.revision).toBe(1)
    expect(session.document.clips[0].tracks[0].keys[0].rotation).toEqual(
      IDENTITY_ROTATION,
    )
  })

  it('does not report a clip for near-unit or sign-equivalent rekeys', () => {
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({ session })
    const position = { x: 1, y: 2, z: 3 }

    expect(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          { type: 'create-clip', clipId: 'clip-a', name: 'A' },
          {
            type: 'set-key',
            clipId: 'clip-a',
            nodeId: 'part-sign',
            frame: 0,
            position,
            rotation: IDENTITY_ROTATION,
          },
        ],
      }).ok,
    ).toBe(true)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        {
          type: 'set-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          frame: 0,
          position,
          // Just outside the legacy normalizer's skip threshold, but the
          // full animation normalizer still yields the exact stored pose.
          rotation: { x: 0, y: 0, z: 0, w: 1 + 1e-13 },
        },
        {
          type: 'set-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          frame: 0,
          position,
          rotation: { x: 0, y: 0, z: 0, w: -(1 + 1e-13) },
        },
        {
          type: 'resize-part',
          partId: 'part-sign',
          axis: 'y',
          factor: 2,
        },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 2,
      affected: { partIds: ['part-sign'], faceIds: [] },
      label: null,
    })
    expect(findPart(session.document, 'part-sign').scale.y).toBe(2)
    expect(session.document.clips[0].tracks[0].keys[0].rotation).toEqual(
      IDENTITY_ROTATION,
    )
  })

  it('returns the committed revision for a fully reverted batch', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-clip', clipId: 'clip-temp', name: 'Temp' },
        { type: 'delete-clip', clipId: 'clip-temp' },
      ],
    })

    expect(result).toEqual({
      ok: true,
      revision: 0,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('maps every documented animation failure to its indexed field', () => {
    const { session, api } = seedAnimation()
    const before = session.document

    const cases: Array<{
      name: string
      command: Record<string, unknown>
      code: string
      path: string
      field: string
      message?: RegExp
    }> = [
      {
        name: 'duplicate clip',
        command: { type: 'create-clip', clipId: 'clip-a', name: 'Again' },
        code: 'duplicate-clip',
        path: 'commands[0].clipId',
        field: 'clipId',
      },
      {
        name: 'unknown update clip',
        command: { type: 'update-clip', clipId: 'clip-missing', name: 'X' },
        code: 'unknown-clip',
        path: 'commands[0].clipId',
        field: 'clipId',
      },
      {
        name: 'unknown delete clip',
        command: { type: 'delete-clip', clipId: 'clip-missing' },
        code: 'unknown-clip',
        path: 'commands[0].clipId',
        field: 'clipId',
      },
      {
        name: 'set-key unknown clip',
        command: {
          type: 'set-key',
          clipId: 'clip-missing',
          nodeId: 'part-sign',
          frame: 0,
          position: { x: 0, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
        code: 'unknown-clip',
        path: 'commands[0].clipId',
        field: 'clipId',
      },
      {
        name: 'set-key unknown node',
        command: {
          type: 'set-key',
          clipId: 'clip-a',
          nodeId: 'node-missing',
          frame: 0,
          position: { x: 0, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
        code: 'unknown-node',
        path: 'commands[0].nodeId',
        field: 'nodeId',
      },
      {
        name: 'set-key frame out of range',
        command: {
          type: 'set-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          frame: 25,
          position: { x: 0, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
        code: 'frame-out-of-range',
        path: 'commands[0].frame',
        field: 'frame',
      },
      {
        name: 'move unknown clip',
        command: {
          type: 'move-key',
          clipId: 'clip-missing',
          nodeId: 'part-sign',
          fromFrame: 0,
          toFrame: 1,
        },
        code: 'unknown-clip',
        path: 'commands[0].clipId',
        field: 'clipId',
      },
      {
        name: 'move unknown node',
        command: {
          type: 'move-key',
          clipId: 'clip-a',
          nodeId: 'node-missing',
          fromFrame: 0,
          toFrame: 1,
        },
        code: 'unknown-node',
        path: 'commands[0].nodeId',
        field: 'nodeId',
      },
      {
        name: 'move source frame out of range',
        command: {
          type: 'move-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          fromFrame: 25,
          toFrame: 0,
        },
        code: 'frame-out-of-range',
        path: 'commands[0].fromFrame',
        field: 'fromFrame',
      },
      {
        name: 'move destination frame out of range',
        command: {
          type: 'move-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          fromFrame: 0,
          toFrame: 25,
        },
        code: 'frame-out-of-range',
        path: 'commands[0].toFrame',
        field: 'toFrame',
      },
      {
        name: 'move missing key',
        command: {
          type: 'move-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          fromFrame: 5,
          toFrame: 6,
        },
        code: 'missing-key',
        path: 'commands[0].fromFrame',
        field: 'fromFrame',
      },
      {
        name: 'move onto occupied frame',
        command: {
          type: 'move-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          fromFrame: 0,
          toFrame: 12,
        },
        code: 'key-collision',
        path: 'commands[0].toFrame',
        field: 'toFrame',
      },
      {
        name: 'delete unknown clip',
        command: {
          type: 'delete-key',
          clipId: 'clip-missing',
          nodeId: 'part-sign',
          frame: 0,
        },
        code: 'unknown-clip',
        path: 'commands[0].clipId',
        field: 'clipId',
      },
      {
        name: 'delete unknown node',
        command: {
          type: 'delete-key',
          clipId: 'clip-a',
          nodeId: 'node-missing',
          frame: 0,
        },
        code: 'unknown-node',
        path: 'commands[0].nodeId',
        field: 'nodeId',
      },
      {
        name: 'delete frame out of range',
        command: {
          type: 'delete-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          frame: 25,
        },
        code: 'frame-out-of-range',
        path: 'commands[0].frame',
        field: 'frame',
      },
      {
        name: 'delete missing key',
        command: {
          type: 'delete-key',
          clipId: 'clip-a',
          nodeId: 'part-sign',
          frame: 5,
        },
        code: 'missing-key',
        path: 'commands[0].frame',
        field: 'frame',
      },
      {
        name: 'shorten past a surviving key',
        command: {
          type: 'update-clip',
          clipId: 'clip-a',
          endFrame: 10,
        },
        code: 'clip-truncates-keys',
        path: 'commands[0].endFrame',
        field: 'endFrame',
        message: /part-sign.*frame 12/,
      },
    ]

    for (const testCase of cases) {
      const result = api.execute({
        dslVersion: 1,
        baseRevision: 1,
        commands: [testCase.command],
      })

      expect(result, testCase.name).toMatchObject({
        ok: false,
        code: 'invalid-batch',
        revision: 1,
        issues: [
          expect.objectContaining({
            code: testCase.code,
            path: testCase.path,
            commandIndex: 0,
            field: testCase.field,
          }),
        ],
      })
      if (testCase.message !== undefined && !result.ok) {
        expect(result.issues[0].message).toMatch(testCase.message)
      }
      // Invalid planning leaves the committed snapshot and history untouched.
      expect(session.document, testCase.name).toBe(before)
      expect(session.revision, testCase.name).toBe(1)
    }
  })

  it('rolls back a batch that fails late on a key collision', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const api = createLiveEditorApi({ session })

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'create-clip', clipId: 'clip-late', name: 'Late' },
        {
          type: 'set-key',
          clipId: 'clip-late',
          nodeId: 'part-sign',
          frame: 0,
          position: { x: 0, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
        {
          type: 'set-key',
          clipId: 'clip-late',
          nodeId: 'part-sign',
          frame: 12,
          position: { x: 1, y: 0, z: 0 },
          rotation: IDENTITY_ROTATION,
        },
        {
          type: 'move-key',
          clipId: 'clip-late',
          nodeId: 'part-sign',
          fromFrame: 0,
          toFrame: 12,
        },
      ],
    })

    expect(result).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      revision: 0,
      issues: [
        expect.objectContaining({
          code: 'key-collision',
          path: 'commands[3].toFrame',
          commandIndex: 3,
          field: 'toFrame',
        }),
      ],
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('shortens after earlier commands remove the blocking keys', () => {
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({ session })
    expect(
      api.execute({
        dslVersion: 1,
        baseRevision: 0,
        commands: [
          { type: 'create-clip', clipId: 'clip-a', name: 'A' },
          {
            type: 'set-key',
            clipId: 'clip-a',
            nodeId: 'part-sign',
            frame: 20,
            position: { x: 1, y: 0, z: 0 },
            rotation: IDENTITY_ROTATION,
          },
        ],
      }).ok,
    ).toBe(true)

    expect(
      api.execute({
        dslVersion: 1,
        baseRevision: 1,
        commands: [
          {
            type: 'move-key',
            clipId: 'clip-a',
            nodeId: 'part-sign',
            fromFrame: 20,
            toFrame: 16,
          },
          { type: 'update-clip', clipId: 'clip-a', endFrame: 16 },
        ],
      }).ok,
    ).toBe(true)
    expect(session.document.clips[0].endFrame).toBe(16)
    expect(clipFrames(session.document, 'clip-a')).toEqual([16])

    expect(
      api.execute({
        dslVersion: 1,
        baseRevision: 2,
        commands: [
          {
            type: 'delete-key',
            clipId: 'clip-a',
            nodeId: 'part-sign',
            frame: 16,
          },
          { type: 'update-clip', clipId: 'clip-a', endFrame: 8 },
        ],
      }).ok,
    ).toBe(true)
    expect(session.document.clips[0].endFrame).toBe(8)
    expect(session.document.clips[0].tracks).toEqual([])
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
