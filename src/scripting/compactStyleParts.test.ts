import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createProject,
  resolveFaceAppearanceColor,
  type Face,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createNodeWorldMatrix } from '../scene/sceneMath'
import {
  PAINT_PAGE_WIDTH,
  PAINT_SLOT_SIZE,
  paintSlotLocation,
} from '../paint/allocateUv'
import { validateEditBatch } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

const ORIG: Rgba = [10, 20, 30, 255]
const TRIM: Rgba = [45, 49, 56, 255]
const ACCENT: Rgba = [200, 150, 60, 255]
const BLACK: Rgba = [0, 0, 0, 255]
const WHITE: Rgba = [255, 255, 255, 255]

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }
const ZERO = { x: 0, y: 0, z: 0 }

function boxPart(
  id: string,
  parentGroupId: string | null = null,
  scale = { x: 1, y: 1, z: 1 },
  position = { x: 0, y: 0.5, z: 0 },
): PartRecord {
  return createPrimitivePart({
    id,
    name: id,
    kind: 'box',
    parentGroupId,
    transform: { position, rotation: IDENTITY, scale, pivot: ZERO },
    baseColor: [...ORIG] as Rgba,
  })
}

function sceneDocument(): ProjectDocument {
  return createProject({
    id: 'p-compact-style',
    name: 'Compact Style',
    groups: [createGroup({ id: 'g-crates', name: 'Crates' })],
    parts: [
      boxPart('crate-1', 'g-crates'),
      boxPart('crate-2', 'g-crates'),
      boxPart('crate-3', null),
    ],
  })
}

function detailDocument(): ProjectDocument {
  return createProject({
    id: 'p-compact-detail',
    name: 'Compact Detail',
    parts: [
      boxPart('part-wall', null, { x: 8, y: 4, z: 1 }, { x: 0, y: 2, z: 0 }),
      boxPart('window-neighbor', null, { x: 1, y: 1.4, z: 0.1 }, { x: 2, y: 2, z: 0.56 }),
    ],
  })
}

function setup(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

const batch = (commands: unknown[], baseRevision = 0) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

function findFace(document: ProjectDocument, faceId: string): Face {
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
    if (face) return face
  }
  throw new Error(`missing face ${faceId}`)
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (!part) throw new Error(`missing part ${partId}`)
  return part
}

function worldDimensions(part: PartRecord, document: ProjectDocument) {
  const min = { x: Infinity, y: Infinity, z: Infinity }
  const max = { x: -Infinity, y: -Infinity, z: -Infinity }
  for (const vertex of part.mesh.vertices) {
    min.x = Math.min(min.x, vertex.position.x)
    min.y = Math.min(min.y, vertex.position.y)
    min.z = Math.min(min.z, vertex.position.z)
    max.x = Math.max(max.x, vertex.position.x)
    max.y = Math.max(max.y, vertex.position.y)
    max.z = Math.max(max.z, vertex.position.z)
  }
  const e = createNodeWorldMatrix(part, document).elements
  return {
    x: (max.x - min.x) * Math.hypot(e[0], e[1], e[2]),
    y: (max.y - min.y) * Math.hypot(e[4], e[5], e[6]),
    z: (max.z - min.z) * Math.hypot(e[8], e[9], e[10]),
  }
}

function colorOf(document: ProjectDocument, faceId: string): Rgba {
  return resolveFaceAppearanceColor(document, findFace(document, faceId))
}

function slotCenterPixel(document: ProjectDocument, faceId: string): Rgba {
  const face = findFace(document, faceId) as Extract<Face, { textureId: string }>
  if (face.textureId === null || face.slot === null) {
    throw new Error(`face ${faceId} is not mapped`)
  }
  const texture = document.textures.find((candidate) => candidate.id === face.textureId)
  if (!texture) throw new Error(`missing texture ${face.textureId}`)
  const location = paintSlotLocation(face.slot)
  const x = location.x + Math.floor(PAINT_SLOT_SIZE / 2)
  const y = location.y + Math.floor(PAINT_SLOT_SIZE / 2)
  const offset = (y * PAINT_PAGE_WIDTH + x) * 4
  return [
    texture.pixels[offset],
    texture.pixels[offset + 1],
    texture.pixels[offset + 2],
    texture.pixels[offset + 3],
  ] as Rgba
}

describe('compact style_parts native equivalence', () => {
  it('applies a consistent solid palette to repeated parts, leaving the neighbor untouched and undoable', () => {
    const start = sceneDocument()
    const { session, api } = setup(start)
    const commands = [
      { type: 'set-part', partId: 'crate-1', baseColor: TRIM },
      { type: 'set-part', partId: 'crate-2', baseColor: TRIM },
    ]
    expect(validateEditBatch(batch(commands))).toEqual([])

    const result = api.execute(batch(commands))
    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (!result.ok) return
    expect(result.affected.partIds).toEqual(['crate-1', 'crate-2'])
    for (const partId of ['crate-1', 'crate-2']) {
      for (const face of findPart(session.document, partId).mesh.faces) {
        expect(colorOf(session.document, face.id)).toEqual(TRIM)
      }
    }
    for (const face of findPart(session.document, 'crate-3').mesh.faces) {
      expect(colorOf(session.document, face.id)).toEqual(ORIG)
    }
    expect(session.document.parts.find((part) => part.id === 'crate-3')).toEqual(
      start.parts.find((part) => part.id === 'crate-3'),
    )
    expect(session.undo()).toBe(true)
    expect(session.document).toEqual(start)
    expect(session.canUndo).toBe(false)
  })

  it('creates, reuses and updates one named material across repeated parts', () => {
    const start = sceneDocument()
    const { session, api } = setup(start)
    const createAndAssign = [
      {
        type: 'create-material',
        materialId: 'mat-trim',
        name: 'Trim',
        color: TRIM,
      },
      {
        type: 'assign-material',
        selector: { partId: 'crate-1' },
        materialId: 'mat-trim',
      },
    ]
    expect(validateEditBatch(batch(createAndAssign))).toEqual([])
    expect(api.execute(batch(createAndAssign))).toMatchObject({ ok: true, revision: 1 })
    expect(colorOf(session.document, 'crate-1-face-front')).toEqual(TRIM)

    const reuse = [
      {
        type: 'assign-material',
        selector: { partId: 'crate-2' },
        materialId: 'mat-trim',
      },
    ]
    expect(validateEditBatch(batch(reuse, 1))).toEqual([])
    expect(api.execute(batch(reuse, 1))).toMatchObject({ ok: true, revision: 2 })
    for (const partId of ['crate-1', 'crate-2']) {
      const face = findFace(session.document, `${partId}-face-front`)
      expect(face.materialId).toBe('mat-trim')
      expect(colorOf(session.document, face.id)).toEqual(TRIM)
      expect(face.baseColor).toEqual(ORIG)
    }
    expect(findFace(session.document, 'crate-3-face-front').materialId ?? null).toBeNull()
    expect(colorOf(session.document, 'crate-3-face-front')).toEqual(ORIG)

    const update = [
      {
        type: 'update-material',
        materialId: 'mat-trim',
        name: 'Trim Paint',
        color: ACCENT,
      },
    ]
    expect(validateEditBatch(batch(update, 2))).toEqual([])
    expect(api.execute(batch(update, 2))).toMatchObject({ ok: true, revision: 3 })
    expect(colorOf(session.document, 'crate-1-face-front')).toEqual(ACCENT)
    expect(colorOf(session.document, 'crate-2-face-front')).toEqual(ACCENT)
    expect(colorOf(session.document, 'crate-3-face-front')).toEqual(ORIG)

    expect(session.undo()).toBe(true)
    expect(colorOf(session.document, 'crate-1-face-front')).toEqual(TRIM)
    expect(colorOf(session.document, 'crate-2-face-front')).toEqual(TRIM)
    expect(session.undo()).toBe(true)
    expect(findFace(session.document, 'crate-2-face-front').materialId ?? null).toBeNull()
    expect(session.undo()).toBe(true)
    expect(session.document).toEqual(start)
  })

  it('plans make-face-paintable plus paint-stripes on an initially unmapped face in one undo', () => {
    const start = sceneDocument()
    const { session, api } = setup(start)
    const faceId = 'crate-1-face-front'
    expect(findFace(session.document, faceId).textureId).toBeNull()
    expect(findFace(session.document, 'crate-1-face-top').textureId).toBeNull()

    const commands = [
      { type: 'make-face-paintable', faceId },
      {
        type: 'paint-stripes',
        selector: { faceIds: [faceId] },
        direction: { x: 0, y: 1, z: 0 },
        colors: [ACCENT, TRIM],
        period: 0.5,
      },
    ]
    expect(validateEditBatch(batch(commands))).toEqual([])
    const result = api.execute(batch(commands))
    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (!result.ok) return
    expect(result.affected.faceIds).toContain(faceId)
    const front = findFace(session.document, faceId)
    expect(front.textureId).not.toBeNull()
    expect(front.slot).toBe(0)
    expect(front.baseColor).toEqual(ORIG)
    // One selected face normalizes to u=0.5; period 0.5 selects colors[1].
    expect(slotCenterPixel(session.document, faceId)).toEqual(TRIM)

    const top = findFace(session.document, 'crate-1-face-top')
    expect(top.textureId).toBeNull()
    expect(top.baseColor).toEqual(ORIG)
    expect(session.document.parts.find((part) => part.id === 'crate-3')).toEqual(
      start.parts.find((part) => part.id === 'crate-3'),
    )

    expect(session.undo()).toBe(true)
    expect(session.document).toEqual(start)
    expect(session.canUndo).toBe(false)
  })

  it('plans make-face-paintable plus paint-gradient on unmapped faces and keeps neighbors', () => {
    const start = sceneDocument()
    const { session, api } = setup(start)
    const faceIds = ['crate-1-face-top', 'crate-1-face-bottom']
    expect(findFace(session.document, faceIds[0]).textureId).toBeNull()
    expect(findFace(session.document, faceIds[1]).textureId).toBeNull()
    const commands = [
      ...faceIds.map((faceId) => ({ type: 'make-face-paintable', faceId })),
      {
        type: 'paint-gradient',
        selector: { faceIds },
        direction: { x: 0, y: 1, z: 0 },
        stops: [
          { offset: 0, color: BLACK },
          { offset: 1, color: WHITE },
        ],
      },
    ]
    expect(validateEditBatch(batch(commands))).toEqual([])
    const result = api.execute(batch(commands))
    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (!result.ok) return
    expect(findFace(session.document, faceIds[0]).textureId).not.toBeNull()
    expect(findFace(session.document, faceIds[1]).textureId).not.toBeNull()
    expect(slotCenterPixel(session.document, 'crate-1-face-top')).toEqual(WHITE)
    expect(slotCenterPixel(session.document, 'crate-1-face-bottom')).toEqual(BLACK)
    expect(findFace(session.document, 'crate-1-face-front').textureId).toBeNull()
    expect(colorOf(session.document, 'crate-1-face-front')).toEqual(ORIG)
    expect(session.undo()).toBe(true)
    expect(session.document).toEqual(start)
  })

  it('runs the equivalent detail-preset batch on the target face and leaves neighbors/undo intact', () => {
    const start = detailDocument()
    const { session, api } = setup(start)
    const commands = [
      {
        type: 'detail-preset',
        preset: 'vent',
        groupId: 'detail-group',
        idPrefix: 'detail',
        faceIds: ['part-wall-face-front'],
        seed: 19,
        density: 0.12,
        clearance: 0.1,
        maxCount: 4,
      },
    ]
    expect(validateEditBatch(batch(commands))).toEqual([])
    const result = api.execute(batch(commands))
    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (!result.ok) return
    expect(session.document.groups.find((group) => group.id === 'detail-group')).toBeDefined()
    const details = session.document.parts.filter((part) => part.id.startsWith('detail-'))
    expect(details.length).toBeGreaterThan(0)
    expect(details.every((part) => part.parentGroupId === 'detail-group')).toBe(true)
    expect(findPart(session.document, 'part-wall')).toEqual(findPart(start, 'part-wall'))
    expect(findPart(session.document, 'window-neighbor')).toEqual(
      findPart(start, 'window-neighbor'),
    )
    expect(session.undo()).toBe(true)
    expect(session.document).toEqual(start)
  })

  it('applies compact detail style at planned world dimensions for vent slats and cover handles', () => {
    const start = detailDocument()
    const { session, api } = setup(start)
    // Native output of compact style_parts detail requests (outputGroupId maps
    // to groupId; preset/seed/density/maxCount/scale/clearance/faceIds pass through).
    const commands = [
      {
        type: 'detail-preset',
        preset: 'vent',
        groupId: 'detail-vent',
        idPrefix: 'vent',
        faceIds: ['part-wall-face-front'],
        seed: 901,
        density: 0.22,
        clearance: 0.12,
        maxCount: 1,
        scale: 0.55,
      },
      {
        type: 'detail-preset',
        preset: 'access-cover',
        groupId: 'detail-cover',
        idPrefix: 'cover',
        faceIds: ['part-wall-face-front'],
        seed: 901,
        density: 0.22,
        clearance: 0.12,
        maxCount: 1,
        scale: 0.45,
      },
    ]
    expect(validateEditBatch(batch(commands))).toEqual([])
    const result = api.execute(batch(commands))
    expect(result).toMatchObject({ ok: true, revision: 1 })
    if (!result.ok) return

    const slat = worldDimensions(findPart(session.document, 'vent-1-louver-1'), session.document)
    expect(slat.x).toBeCloseTo(0.341, 6)
    expect(slat.y).toBeCloseTo(0.0165, 6)
    expect(slat.z).toBeCloseTo(0.033, 6)
    const ventPlate = worldDimensions(findPart(session.document, 'vent-1'), session.document)
    expect(ventPlate.x).toBeCloseTo(0.44, 6)
    expect(ventPlate.y).toBeCloseTo(0.0275, 6)
    expect(ventPlate.z).toBeCloseTo(0.33, 6)
    const handle = worldDimensions(findPart(session.document, 'cover-1-handle'), session.document)
    expect(handle.x).toBeCloseTo(0.063, 6)
    expect(handle.y).toBeCloseTo(0.036, 6)
    expect(handle.z).toBeCloseTo(0.063, 6)
    const coverPlate = worldDimensions(findPart(session.document, 'cover-1'), session.document)
    expect(coverPlate.x).toBeCloseTo(0.315, 6)
    expect(coverPlate.y).toBeCloseTo(0.0225, 6)
    expect(coverPlate.z).toBeCloseTo(0.315, 6)
    expect(findPart(session.document, 'part-wall')).toEqual(findPart(start, 'part-wall'))
    expect(findPart(session.document, 'window-neighbor')).toEqual(
      findPart(start, 'window-neighbor'),
    )
    expect(session.undo()).toBe(true)
    expect(session.document).toEqual(start)
    expect(session.redo()).toBe(true)
    const redoSlat = worldDimensions(findPart(session.document, 'vent-1-louver-1'), session.document)
    expect(redoSlat.x).toBeCloseTo(0.341, 6)
  })

  it('rejects invalid references, locks and atlas limits with no partial changes', () => {
    // Invalid reference: an earlier sibling command rolls back too.
    const start = sceneDocument()
    const invalid = setup(start)
    const badBatch = batch([
      { type: 'set-part', partId: 'crate-1', baseColor: TRIM },
      { type: 'make-face-paintable', faceId: 'missing-face' },
    ])
    expect(validateEditBatch(badBatch)).toEqual([])
    const badResult = invalid.api.execute(badBatch)
    expect(badResult.ok).toBe(false)
    if (!badResult.ok) {
      expect(badResult.issues).toContainEqual(
        expect.objectContaining({
          code: 'unknown-face',
          path: 'commands[1].faceId',
          commandIndex: 1,
        }),
      )
    }
    expect(invalid.session.document).toBe(start)
    expect(invalid.session.revision).toBe(0)
    expect(invalid.session.canUndo).toBe(false)
    expect(colorOf(invalid.session.document, 'crate-1-face-front')).toEqual(ORIG)

    // Locked part: material creation and assignment roll back together.
    const locked = setup(start, ['crate-1'])
    const lockedBatch = batch([
      {
        type: 'create-material',
        materialId: 'mat-trim',
        name: 'Trim',
        color: TRIM,
      },
      {
        type: 'assign-material',
        selector: { partId: 'crate-1' },
        materialId: 'mat-trim',
      },
    ])
    expect(validateEditBatch(lockedBatch)).toEqual([])
    const lockedResult = locked.api.execute(lockedBatch)
    expect(lockedResult.ok).toBe(false)
    if (!lockedResult.ok) {
      expect(lockedResult.issues).toContainEqual(
        expect.objectContaining({ code: 'part-locked', path: 'commands[1].selector' }),
      )
    }
    expect(locked.session.document).toBe(start)
    expect(locked.session.document.materials ?? []).toEqual([])
    expect(locked.session.canUndo).toBe(false)

    // Atlas limit: a page below one slot rejects make-face-paintable and rolls
    // back the earlier set-part in the same batch.
    const tiny = createProject({
      id: 'p-compact-tiny',
      name: 'Tiny Atlas',
      parts: [boxPart('tiny-part')],
      textureSize: { width: 16, height: 16 },
    })
    const atlas = setup(tiny)
    const atlasBatch = batch([
      { type: 'set-part', partId: 'tiny-part', baseColor: TRIM },
      { type: 'make-face-paintable', faceId: 'tiny-part-face-front' },
      {
        type: 'paint-stripes',
        selector: { faceIds: ['tiny-part-face-front'] },
        direction: { x: 0, y: 1, z: 0 },
        colors: [ACCENT, TRIM],
        period: 0.5,
      },
    ])
    expect(validateEditBatch(atlasBatch)).toEqual([])
    const atlasResult = atlas.api.execute(atlasBatch)
    expect(atlasResult.ok).toBe(false)
    if (!atlasResult.ok) {
      expect(atlasResult.issues).toContainEqual(
        expect.objectContaining({
          code: 'paint-allocation-failed',
          path: 'commands[1].faceId',
          commandIndex: 1,
        }),
      )
    }
    expect(atlas.session.document).toBe(tiny)
    expect(atlas.session.revision).toBe(0)
    expect(atlas.session.canUndo).toBe(false)
    expect(colorOf(atlas.session.document, 'tiny-part-face-front')).toEqual(ORIG)
  })
})
