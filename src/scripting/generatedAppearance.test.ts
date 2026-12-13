import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createPart,
  createProject,
  resolveFaceAppearanceColor,
  validateProjectDocument,
  type Face,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { buildGeneratedPart } from '../editor/generatedMesh'
import {
  PAINT_PAGE_HEIGHT,
  PAINT_PAGE_WIDTH,
  PAINT_SLOT_SIZE,
  paintSlotLocation,
  projectAtlasTextureId,
} from '../paint/allocateUv'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { exportProjectGlb } from '../export/exportGlb'
import { derivePartGeometry } from '../viewport/meshGeometry'
import { validateEditBatch } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

// G04: map generated faces to existing materials and UV slots.

const MAT_RED: Rgba = [200, 30, 90, 255]
const FACE_BLUE: Rgba = [40, 90, 200, 255]
const FACE_SOLID: Rgba = [120, 130, 140, 255]
const REPAINT: Rgba = [250, 220, 40, 255]
const SLOT_PAINT: Rgba = [1, 2, 3, 255]

const ATLAS_ID = projectAtlasTextureId(0)
const PANEL_VERTICES: [number, number, number][] = [
  [0, 0, 0],
  [2, 0, 0],
  [2, 1, 0],
  [0, 1, 0],
]

function slotUvs(slot: number): Array<{ u: number; v: number }> {
  const loc = paintSlotLocation(slot)
  const corners: Array<[number, number]> = [
    [loc.x, loc.y],
    [loc.x + PAINT_SLOT_SIZE, loc.y],
    [loc.x + PAINT_SLOT_SIZE, loc.y + PAINT_SLOT_SIZE],
    [loc.x, loc.y + PAINT_SLOT_SIZE],
  ]
  return corners.map(([x, y]) => ({
    u: x / PAINT_PAGE_WIDTH,
    v: y / PAINT_PAGE_HEIGHT,
  }))
}

function atlasTexture(): TextureRecord {
  const pixels = new Uint8Array(PAINT_PAGE_WIDTH * PAINT_PAGE_HEIGHT * 4)
  const loc = paintSlotLocation(0)
  for (let y = 0; y < PAINT_SLOT_SIZE; y += 1) {
    for (let x = 0; x < PAINT_SLOT_SIZE; x += 1) {
      const offset = ((loc.y + y) * PAINT_PAGE_WIDTH + loc.x + x) * 4
      pixels[offset] = SLOT_PAINT[0]
      pixels[offset + 1] = SLOT_PAINT[1]
      pixels[offset + 2] = SLOT_PAINT[2]
      pixels[offset + 3] = SLOT_PAINT[3]
    }
  }
  return {
    id: ATLAS_ID,
    ownerPartId: 'seed-part',
    width: PAINT_PAGE_WIDTH,
    height: PAINT_PAGE_HEIGHT,
    pixels,
  }
}

function importedTexture(): TextureRecord {
  const pixels = new Uint8Array(64 * 64 * 4)
  return {
    id: 'img-tex',
    ownerPartId: 'seed-part',
    width: 64,
    height: 64,
    pixels,
    kind: 'imported',
    source: {
      name: 'tile.png',
      uri: null,
      mimeType: 'image/png',
      width: 64,
      height: 64,
      wrap: 'clamp',
    },
  }
}

function seedPart(): PartRecord {
  return createPart({
    id: 'seed-part',
    name: 'Seed',
    parentGroupId: null,
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh: {
      vertices: [
        { id: 'seed-v0', position: { x: 0, y: 0, z: 0 } },
        { id: 'seed-v1', position: { x: 1, y: 0, z: 0 } },
        { id: 'seed-v2', position: { x: 0, y: 1, z: 0 } },
      ],
      faces: [
        {
          id: 'seed-f0',
          vertexIds: ['seed-v0', 'seed-v1', 'seed-v2'],
          baseColor: [10, 20, 30, 255] as Rgba,
          textureId: null,
          slot: null,
          uvs: null,
        },
      ],
    },
  })
}

function seededDocument(extraTextures: TextureRecord[] = []): ProjectDocument {
  return createProject({
    id: 'p-g04',
    name: 'G04',
    parts: [seedPart()],
    textures: [atlasTexture(), ...extraTextures],
    materials: [{ id: 'mat-red', name: 'Red', color: MAT_RED }],
  })
}

/** Two-triangle panel: f0 mapped+material, f1 solid+material+smooth (demo shape). */
function twoTonePanel(overrides: Record<string, unknown> = {}) {
  const slot = slotUvs(0)
  return {
    type: 'add-mesh',
    name: 'Panel',
    position: { x: 0, y: 0, z: 0 },
    baseColor: FACE_SOLID,
    vertices: PANEL_VERTICES,
    faces: [
      {
        indices: [0, 1, 2],
        baseColor: FACE_BLUE,
        materialId: 'mat-red',
        mapping: { textureId: ATLAS_ID, slot: 0, uvs: [slot[0], slot[1], slot[2]] },
      },
      { indices: [0, 2, 3], materialId: 'mat-red', smoothShading: true },
    ],
    ...overrides,
  }
}

const batch = (baseRevision: number, commands: unknown[]) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

function setup(document: ProjectDocument) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({}),
  })
  return { session, api }
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (!part) throw new Error(`missing part ${partId}`)
  return part
}

function faceOf(document: ProjectDocument, faceId: string): Face {
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
    if (face) return face
  }
  throw new Error(`missing face ${faceId}`)
}

function slotPixel(document: ProjectDocument, textureId: string, slot: number): Rgba {
  const texture = document.textures.find((c) => c.id === textureId)
  if (!texture) throw new Error(`missing texture ${textureId}`)
  const loc = paintSlotLocation(slot)
  const offset = (loc.y * texture.width + loc.x) * 4
  return [
    texture.pixels[offset],
    texture.pixels[offset + 1],
    texture.pixels[offset + 2],
    texture.pixels[offset + 3],
  ] as Rgba
}

function issuesOf(commands: unknown[]) {
  return validateEditBatch(batch(0, commands)).map((issue) => ({
    code: issue.code,
    path: issue.path,
  }))
}

// --- DSL shape validation -----------------------------------------------------

describe('add-mesh appearance DSL validation', () => {
  it('accepts materialId + mapping face shapes', () => {
    expect(validateEditBatch(batch(0, [twoTonePanel()]))).toEqual([])
  })

  it('rejects extra keys on face, mapping and UV entries', () => {
    const faceBogus = twoTonePanel({
      faces: [{ indices: [0, 1, 2], nope: 1 }],
    })
    expect(issuesOf([faceBogus])).toContainEqual({
      code: 'unknown-field',
      path: 'commands[0].faces[0].nope',
    })
    const mappingBogus = twoTonePanel({
      faces: [
        {
          indices: [0, 1, 2],
          mapping: { textureId: ATLAS_ID, slot: 0, uvs: slotUvs(0).slice(0, 3), nope: 1 },
        },
      ],
    })
    expect(issuesOf([mappingBogus])).toContainEqual({
      code: 'unknown-field',
      path: 'commands[0].faces[0].mapping.nope',
    })
    const uvBogus = twoTonePanel({
      faces: [
        {
          indices: [0, 1, 2],
          mapping: {
            textureId: ATLAS_ID,
            slot: 0,
            uvs: [{ u: 0, v: 0, w: 9 }, slotUvs(0)[1], slotUvs(0)[2]],
          },
        },
      ],
    })
    expect(issuesOf([uvBogus])).toContainEqual({
      code: 'unknown-field',
      path: 'commands[0].faces[0].mapping.uvs[0].w',
    })
  })

  it('rejects missing mapping fields', () => {
    for (const missing of ['textureId', 'slot', 'uvs'] as const) {
      const mapping: Record<string, unknown> = {
        textureId: ATLAS_ID,
        slot: 0,
        uvs: slotUvs(0).slice(0, 3),
      }
      delete mapping[missing]
      const cmd = twoTonePanel({ faces: [{ indices: [0, 1, 2], mapping }] })
      expect(issuesOf([cmd])).toContainEqual({
        code: 'missing-field',
        path: `commands[0].faces[0].mapping.${missing}`,
      })
    }
  })

  it('rejects UV count mismatch and non-finite UV coordinates', () => {
    const short = twoTonePanel({
      faces: [
        {
          indices: [0, 1, 2],
          mapping: { textureId: ATLAS_ID, slot: 0, uvs: slotUvs(0).slice(0, 2) },
        },
      ],
    })
    expect(issuesOf([short])).toContainEqual({
      code: 'invalid-mesh',
      path: 'commands[0].faces[0].mapping.uvs',
    })
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const cmd = twoTonePanel({
        faces: [
          {
            indices: [0, 1, 2],
            mapping: {
              textureId: ATLAS_ID,
              slot: 0,
              uvs: [{ u: 0, v: 0 }, { u: bad, v: 0 }, { u: 1, v: 1 }],
            },
          },
        ],
      })
      expect(issuesOf([cmd])).toContainEqual({
        code: 'invalid-mesh',
        path: 'commands[0].faces[0].mapping.uvs[1].u',
      })
    }
  })

  it('rejects bad slot and blank material/texture ids', () => {
    for (const slot of [-1, 1.5]) {
      const cmd = twoTonePanel({
        faces: [
          {
            indices: [0, 1, 2],
            mapping: { textureId: ATLAS_ID, slot, uvs: slotUvs(0).slice(0, 3) },
          },
        ],
      })
      expect(issuesOf([cmd])).toContainEqual({
        code: 'invalid-mesh',
        path: 'commands[0].faces[0].mapping.slot',
      })
    }
    const blankMaterial = twoTonePanel({
      faces: [{ indices: [0, 1, 2], materialId: '  ' }],
    })
    expect(issuesOf([blankMaterial])[0]).toEqual({
      code: 'invalid-id',
      path: 'commands[0].faces[0].materialId',
    })
    const blankTexture = twoTonePanel({
      faces: [
        {
          indices: [0, 1, 2],
          mapping: { textureId: '', slot: 0, uvs: slotUvs(0).slice(0, 3) },
        },
      ],
    })
    expect(issuesOf([blankTexture])).toContainEqual({
      code: 'invalid-id',
      path: 'commands[0].faces[0].mapping.textureId',
    })
  })
})

// --- Builder ------------------------------------------------------------------

describe('generated-mesh builder appearance binding', () => {
  const builderInput = (faceOverrides: Record<string, unknown> = {}) => ({
    name: 'Panel',
    position: { x: 0, y: 0, z: 0 },
    vertices: PANEL_VERTICES,
    faces: [
      {
        indices: [0, 1, 2],
        baseColor: FACE_BLUE,
        materialId: 'mat-red',
        mapping: { textureId: ATLAS_ID, slot: 0, uvs: slotUvs(0).slice(0, 3) },
        ...faceOverrides,
      },
      { indices: [0, 2, 3] },
    ],
  })
  const refs = {
    materialIds: ['mat-red'],
    textureIds: [ATLAS_ID],
    validateTextureSlot: (textureId: string, slot: number) =>
      textureId === ATLAS_ID && slot === 0,
  }

  it('stores material + mapping verbatim (copied) and nulls when unmapped', () => {
    const input = builderInput()
    const built = buildGeneratedPart(input, { id: 'bp', path: 'commands[0]', ...refs })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    const [mapped, solid] = built.part.mesh.faces
    expect(mapped.textureId).toBe(ATLAS_ID)
    expect(mapped.slot).toBe(0)
    expect(mapped.uvs).toEqual(slotUvs(0).slice(0, 3))
    expect(mapped.materialId).toBe('mat-red')
    expect(mapped.baseColor).toEqual(FACE_BLUE)
    expect(solid.textureId).toBeNull()
    expect(solid.slot).toBeNull()
    expect(solid.uvs).toBeNull()
    // Independent copies: mutating the input cannot reach the part.
    const firstFace = input.faces[0] as { mapping: { uvs: Array<{ u: number; v: number }> } }
    firstFace.mapping.uvs[0].u = 99
    expect(mapped.textureId !== null && mapped.uvs?.[0].u).not.toBe(99)
    expect(validateProjectDocumentFromPart(built.part)).toEqual([])
  })

  it('rejects unknown material/texture and invalid slot with rooted paths', () => {
    const badMaterial = buildGeneratedPart(builderInput({ materialId: 'ghost' }), {
      id: 'bp',
      path: 'commands[0]',
      ...refs,
    })
    expect(badMaterial.ok).toBe(false)
    if (!badMaterial.ok) {
      expect(badMaterial.issues[0].path).toBe('commands[0].faces[0].materialId')
    }
    const badTexture = buildGeneratedPart(
      builderInput({
        mapping: { textureId: 'nope', slot: 0, uvs: slotUvs(0).slice(0, 3) },
      }),
      { id: 'bp', path: 'commands[0]', ...refs },
    )
    expect(badTexture.ok).toBe(false)
    if (!badTexture.ok) {
      expect(badTexture.issues[0].path).toBe('commands[0].faces[0].mapping.textureId')
    }
    const badSlot = buildGeneratedPart(
      builderInput({
        mapping: { textureId: ATLAS_ID, slot: 7, uvs: slotUvs(0).slice(0, 3) },
      }),
      { id: 'bp', path: 'commands[0]', ...refs },
    )
    expect(badSlot.ok).toBe(false)
    if (!badSlot.ok) {
      expect(badSlot.issues[0].path).toBe('commands[0].faces[0].mapping.slot')
    }
  })

  it('rejects UV count mismatch and non-finite UVs in the builder', () => {
    const short = buildGeneratedPart(
      builderInput({
        mapping: { textureId: ATLAS_ID, slot: 0, uvs: slotUvs(0).slice(0, 2) },
      }),
      { id: 'bp', ...refs },
    )
    expect(short.ok).toBe(false)
    if (!short.ok) expect(short.issues[0].path).toBe('faces[0].mapping.uvs')
    const nonFinite = buildGeneratedPart(
      builderInput({
        mapping: {
          textureId: ATLAS_ID,
          slot: 0,
          uvs: [{ u: 0, v: 0 }, { u: 0, v: Number.NaN }, { u: 1, v: 1 }],
        },
      }),
      { id: 'bp', ...refs },
    )
    expect(nonFinite.ok).toBe(false)
    if (!nonFinite.ok) expect(nonFinite.issues[0].path).toBe('faces[0].mapping.uvs[1].v')
  })
})

function validateProjectDocumentFromPart(part: PartRecord): string[] {
  const document = createProject({
    id: 'p-builder',
    name: 'Builder',
    parts: [part],
    textures: [{ ...atlasTexture(), ownerPartId: part.id }],
    materials: [{ id: 'mat-red', name: 'Red', color: MAT_RED }],
  })
  return validateProjectDocument(document).map((issue) => issue.path)
}

// --- Planner ------------------------------------------------------------------

describe('add-mesh appearance planner', () => {
  it('demo: two-tone panel, one mapped face applies with seams/materials/smooth intact', () => {
    const start = seededDocument()
    const { session, api } = setup(start)
    const result = api.execute(batch(0, [twoTonePanel()]))
    expect(result.ok).toBe(true)
    const part = findPart(session.document, 'part-mesh-r0-0')
    const [mapped, solid] = part.mesh.faces
    expect(mapped.id).toBe('part-mesh-r0-0-f0')
    expect(mapped.textureId).toBe(ATLAS_ID)
    expect(mapped.slot).toBe(0)
    expect(mapped.uvs).toEqual(slotUvs(0).slice(0, 3))
    expect(mapped.materialId).toBe('mat-red')
    expect(mapped.baseColor).toEqual(FACE_BLUE)
    expect(mapped.smoothShading).toBeUndefined()
    expect(solid.id).toBe('part-mesh-r0-0-f1')
    expect(solid.textureId).toBeNull()
    expect(solid.slot).toBeNull()
    expect(solid.uvs).toBeNull()
    expect(solid.materialId).toBe('mat-red')
    expect(solid.baseColor).toEqual(FACE_SOLID)
    expect(solid.smoothShading).toBe(true)
    // No textures/materials created implicitly; references untouched.
    expect(session.document.textures).toEqual(start.textures)
    expect(session.document.materials).toEqual(start.materials)
    expect(validateProjectDocument(session.document)).toEqual([])
    console.log(
      `demo two-tone panel: mapped=${mapped.id} tex=${mapped.textureId}/${mapped.slot} uvs=${JSON.stringify(mapped.uvs)} solid=${solid.id} mat=${solid.materialId} smooth=${solid.smoothShading}`,
    )
  })

  it('per-corner seams: shared vertices carry distinct UVs on adjacent mapped faces', () => {
    const { session, api } = setup(seededDocument())
    const s0 = slotUvs(0)
    const s1 = slotUvs(1)
    const cmd = {
      type: 'add-mesh',
      position: { x: 0, y: 0, z: 0 },
      vertices: PANEL_VERTICES,
      faces: [
        { indices: [0, 1, 2], mapping: { textureId: ATLAS_ID, slot: 0, uvs: [s0[0], s0[1], s0[2]] } },
        { indices: [0, 2, 3], mapping: { textureId: ATLAS_ID, slot: 1, uvs: [s1[0], s1[2], s1[3]] } },
      ],
    }
    expect(api.execute(batch(0, [cmd])).ok).toBe(true)
    const part = findPart(session.document, 'part-mesh-r0-0')
    const [f0, f1] = part.mesh.faces
    // Same native vertex ids on the shared diagonal...
    expect(f0.vertexIds[0]).toBe(f1.vertexIds[0])
    expect(f0.vertexIds[2]).toBe(f1.vertexIds[1])
    // ...but distinct stored UVs per face at those corners.
    expect(f0.textureId !== null && f1.textureId !== null).toBe(true)
    if (f0.textureId !== null && f1.textureId !== null) {
      expect(f0.uvs[0]).toEqual(s0[0])
      expect(f1.uvs[0]).toEqual(s1[0])
      expect(f0.uvs[0]).not.toEqual(f1.uvs[0])
      expect(f0.uvs[2]).not.toEqual(f1.uvs[1])
    }
  })

  it('tiling UVs outside 0-1 are preserved verbatim on an imported texture', () => {
    const { session, api } = setup(seededDocument([importedTexture()]))
    const tiled = [
      { u: -0.25, v: 0 },
      { u: 1.25, v: 0 },
      { u: 1.25, v: 2.5 },
    ]
    const cmd = {
      type: 'add-mesh',
      position: { x: 0, y: 0, z: 0 },
      vertices: PANEL_VERTICES,
      faces: [
        { indices: [0, 1, 2], mapping: { textureId: 'img-tex', slot: 0, uvs: tiled } },
        { indices: [0, 2, 3] },
      ],
    }
    expect(api.execute(batch(0, [cmd])).ok).toBe(true)
    const face = faceOf(session.document, 'part-mesh-r0-0-f0')
    expect(face.textureId).toBe('img-tex')
    expect(face.uvs).toEqual(tiled)
  })

  it('rejects ENTIRE batch when final face references a missing texture', () => {
    const start = seededDocument()
    const { session, api } = setup(start)
    const badFaces = [
      { indices: [0, 1, 2] },
      {
        indices: [0, 2, 3],
        mapping: { textureId: 'missing-tex', slot: 0, uvs: slotUvs(0).slice(0, 3) },
      },
    ]
    const result = api.execute(
      batch(0, [
        { type: 'add-part', primitive: 'box', position: { x: 0, y: 0, z: 0 }, partId: 'seed-box' },
        {
          type: 'add-mesh',
          position: { x: 0, y: 0, z: 0 },
          vertices: PANEL_VERTICES,
          faces: badFaces,
        },
      ]),
    )
    expect(result).toMatchObject({
      ok: false,
      issues: [
        expect.objectContaining({
          code: 'missing-texture',
          path: 'commands[1].faces[1].mapping.textureId',
        }),
      ],
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rejects missing material and wrong-atlas-page slot atomically', () => {
    const start = seededDocument()
    const { session, api } = setup(start)
    const badMaterial = twoTonePanel({
      faces: [{ indices: [0, 1, 2], materialId: 'ghost' }],
    })
    const materialResult = api.execute(batch(0, [badMaterial]))
    expect(materialResult).toMatchObject({
      ok: false,
      issues: [
        expect.objectContaining({
          code: 'unknown-material',
          path: 'commands[0].faces[0].materialId',
        }),
      ],
    })
    // Slot 64 belongs to atlas page 2 (64 slots/page), not project-atlas.
    const badSlot = twoTonePanel({
      faces: [
        {
          indices: [0, 1, 2],
          mapping: { textureId: ATLAS_ID, slot: 64, uvs: slotUvs(0).slice(0, 3) },
        },
        { indices: [0, 2, 3] },
      ],
    })
    const slotResult = api.execute(batch(0, [badSlot]))
    expect(slotResult).toMatchObject({
      ok: false,
      issues: [
        expect.objectContaining({
          code: 'invalid-mesh',
          path: 'commands[0].faces[0].mapping.slot',
        }),
      ],
    })
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('resolves same-batch material creation; forward reference rejects', () => {
    const { session, api } = setup(seededDocument())
    const createMat = {
      type: 'create-material',
      materialId: 'mat-new',
      name: 'New',
      color: [1, 2, 3, 255],
    }
    const mesh = twoTonePanel({
      faces: [{ indices: [0, 1, 2], materialId: 'mat-new' }, { indices: [0, 2, 3] }],
    })
    const forward = api.execute(batch(0, [mesh, createMat]))
    expect(forward.ok).toBe(false)
    if (!forward.ok) expect(forward.issues[0].code).toBe('unknown-material')
    expect(session.revision).toBe(0)
    const backward = api.execute(batch(0, [createMat, mesh]))
    expect(backward.ok).toBe(true)
    expect(faceOf(session.document, 'part-mesh-r0-1-f0').materialId).toBe('mat-new')
  })

  it('precedence: solid+material resolves material; mapped+material resolves baseColor', () => {
    const { session, api } = setup(seededDocument())
    expect(api.execute(batch(0, [twoTonePanel()])).ok).toBe(true)
    const document = session.document
    const mapped = faceOf(document, 'part-mesh-r0-0-f0')
    const solid = faceOf(document, 'part-mesh-r0-0-f1')
    expect(resolveFaceAppearanceColor(document, solid)).toEqual(MAT_RED)
    expect(resolveFaceAppearanceColor(document, mapped)).toEqual(FACE_BLUE)
    const derived = derivePartGeometry(findPart(document, 'part-mesh-r0-0'), document.materials)
    const spanOf = (faceId: string) => derived.faceSpans.find((s) => s.faceId === faceId)!
    expect(spanOf(solid.id).baseColor).toEqual(MAT_RED)
    expect(spanOf(mapped.id).baseColor).toEqual(FACE_BLUE)
    expect(spanOf(mapped.id).textureId).toBe(ATLAS_ID)
  })
})

// --- Paint edit, undo, archive, GLB ------------------------------------------

// --- GLB export canvas stubs (pattern from namedMaterials.test.ts) ----------
class TestImageData {
  readonly data: Uint8ClampedArray
  readonly width: number
  readonly height: number
  constructor(data: Uint8ClampedArray | Uint8Array | number[], width: number, height: number) {
    this.data = data instanceof Uint8ClampedArray ? data : new Uint8ClampedArray(data)
    this.width = width
    this.height = height
  }
}
class TestCanvasContext {
  private image: TestImageData | null = null
  translate(): void {}
  scale(): void {}
  putImageData(image: TestImageData): void { this.image = image }
  encode(): Uint8Array {
    if (!this.image) throw new Error('no image')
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
  toBlob(cb: (b: Blob | null) => void, _t?: string, _q?: number): void {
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
  vi.stubGlobal('self', globalThis)
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close: () => {} }))
})
afterAll(() => {
  vi.unstubAllGlobals()
})

function parseGlb(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  const jsonLen = view.getUint32(12, true)
  const json = JSON.parse(
    new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)).replace(/\0+$/u, ''),
  ) as {
    materials?: Array<Record<string, any>>
    meshes?: Array<{ primitives: Array<Record<string, any>> }>
    accessors?: Array<Record<string, any>>
    bufferViews?: Array<Record<string, any>>
  }
  return { json, view, binStart: 20 + jsonLen + 8 }
}

describe('generated appearance demo: repaint mapped face, undo, archive, GLB', () => {
  it('repaints the mapped face, undoes, reopens the archive with UVs intact, exports GLB UVs/materials', async () => {
    const { session, api } = setup(seededDocument())
    expect(api.execute(batch(0, [twoTonePanel()])).ok).toBe(true)
    const mappedId = 'part-mesh-r0-0-f0'
    const uvsBefore = faceOf(session.document, mappedId).uvs
    expect(slotPixel(session.document, ATLAS_ID, 0)).toEqual(SLOT_PAINT)

    // Paint edit on the mapped generated face.
    expect(
      api.execute(batch(1, [{ type: 'fill-face', faceId: mappedId, color: REPAINT }])).ok,
    ).toBe(true)
    expect(slotPixel(session.document, ATLAS_ID, 0)).toEqual(REPAINT)
    expect(faceOf(session.document, mappedId).uvs).toEqual(uvsBefore)

    // Undo repaint, then undo creation; redo restores identically.
    expect(session.undo()).toBe(true)
    expect(slotPixel(session.document, ATLAS_ID, 0)).toEqual(SLOT_PAINT)
    expect(session.undo()).toBe(true)
    expect(session.document.parts.map((p) => p.id)).toEqual(['seed-part'])
    expect(session.redo()).toBe(true)
    expect(session.redo()).toBe(true)
    expect(slotPixel(session.document, ATLAS_ID, 0)).toEqual(REPAINT)
    expect(faceOf(session.document, mappedId).uvs).toEqual(uvsBefore)

    // Native archive round trip.
    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    expect(validateProjectDocument(reopened)).toEqual([])
    const reopenedMapped = faceOf(reopened, mappedId)
    expect(reopenedMapped.textureId).toBe(ATLAS_ID)
    expect(reopenedMapped.slot).toBe(0)
    expect(reopenedMapped.uvs).toEqual(uvsBefore)
    expect(reopenedMapped.materialId).toBe('mat-red')
    const reopenedSolid = faceOf(reopened, 'part-mesh-r0-0-f1')
    expect(reopenedSolid.textureId).toBeNull()
    expect(reopenedSolid.uvs).toBeNull()
    expect(reopenedSolid.materialId).toBe('mat-red')
    expect(reopenedSolid.smoothShading).toBe(true)
    expect(reopened.materials).toEqual([{ id: 'mat-red', name: 'Red', color: MAT_RED }])
    expect(slotPixel(reopened, ATLAS_ID, 0)).toEqual(REPAINT)
    console.log(
      `demo reopened archive: mapped uvs=${JSON.stringify(reopenedMapped.uvs)} slotPixel=${JSON.stringify(slotPixel(reopened, ATLAS_ID, 0))}`,
    )

    // GLB: mapped primitive carries a base-color texture + stored UVs;
    // the solid material-bound face exports under the authored material.
    const { json, view, binStart } = parseGlb(
      new Uint8Array(await exportProjectGlb(reopened)),
    )
    const materials = json.materials ?? []
    const texturedIndex = materials.findIndex(
      (m) => m.pbrMetallicRoughness?.baseColorTexture !== undefined,
    )
    expect(texturedIndex).toBeGreaterThanOrEqual(0)
    expect(materials.some((m) => m.name === 'Red')).toBe(true)
    const prims = (json.meshes ?? []).flatMap((mesh) => mesh.primitives)
    const texturedPrim = prims.find((p) => p.material === texturedIndex)
    expect(texturedPrim).toBeDefined()
    const texcoordIndex = texturedPrim!.attributes.TEXCOORD_0 as number
    expect(texcoordIndex).toBeDefined()
    const accessor = json.accessors![texcoordIndex]
    const bufferView = json.bufferViews![accessor.bufferView]
    const base = binStart + (bufferView.byteOffset ?? 0) + (accessor.byteOffset ?? 0)
    const coords: Array<[number, number]> = []
    for (let i = 0; i < accessor.count; i += 1) {
      coords.push([view.getFloat32(base + i * 8, true), view.getFloat32(base + i * 8 + 4, true)])
    }
    const expected = (uvsBefore as Array<{ u: number; v: number }>).map(
      (uv) => [uv.u, uv.v] as [number, number],
    )
    for (const uv of expected) {
      expect(coords.some(([u, v]) => Math.abs(u - uv[0]) < 1e-6 && Math.abs(v - uv[1]) < 1e-6)).toBe(
        true,
      )
    }
    console.log(
      `demo GLB: texturedMaterial=${materials[texturedIndex].name} texcoords=${JSON.stringify(coords)} materials=${materials.map((m) => String(m.name)).join(',')}`,
    )
  })
})
