import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type Face,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { INSET_FACE_SCALE, insetFace } from '../editor/insetFace'
import { insetFaceWithPaint } from '../editor/insetFacePaint'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import {
  allocateUv,
  PAINT_PAGE_HEIGHT,
  PAINT_PAGE_WIDTH,
  PAINT_SLOT_SIZE,
  paintSlotLocation,
  projectAtlasTextureId,
} from '../paint/allocateUv'
import {
  validateEditBatch,
  type EditBatchResult,
  type PartTopologyFacesInspectionResult,
} from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

const ATLAS_ID = projectAtlasTextureId(0)

function setup(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

function findFace(document: ProjectDocument, faceId: string): Face {
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
    if (face !== undefined) return face
  }
  throw new Error(`missing face ${faceId}`)
}

function positionsOf(part: PartRecord): Map<string, { x: number; y: number; z: number }> {
  return new Map(part.mesh.vertices.map((v) => [v.id, v.position]))
}

function boxFace(
  part: PartRecord,
  pred: (p: { x: number; y: number; z: number }) => boolean,
): Face {
  const pos = positionsOf(part)
  const face = part.mesh.faces.find((candidate) =>
    candidate.vertexIds.every((id) => pred(pos.get(id)!)),
  )
  if (face === undefined) throw new Error('missing box face')
  return face
}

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
  for (let y = 0; y < PAINT_SLOT_SIZE; y += 1) {
    for (let x = 0; x < PAINT_SLOT_SIZE; x += 1) {
      const offset = (y * PAINT_PAGE_WIDTH + x) * 4
      pixels[offset] = (x * 7 + y * 13) % 256
      pixels[offset + 1] = (x * 3 + y * 5) % 256
      pixels[offset + 2] = (x + y) % 256
      pixels[offset + 3] = 255
    }
  }
  return {
    id: ATLAS_ID,
    ownerPartId: 'part-panel',
    width: PAINT_PAGE_WIDTH,
    height: PAINT_PAGE_HEIGHT,
    pixels,
  }
}

function slotBytes(pixels: Uint8Array, slot: number): Uint8Array {
  const loc = paintSlotLocation(slot)
  const out = new Uint8Array(PAINT_SLOT_SIZE * PAINT_SLOT_SIZE * 4)
  for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
    const src = ((loc.y + row) * PAINT_PAGE_WIDTH + loc.x) * 4
    out.set(pixels.subarray(src, src + PAINT_SLOT_SIZE * 4), row * PAINT_SLOT_SIZE * 4)
  }
  return out
}

function boxPart(id: string, mappedTop = false): PartRecord {
  const fresh = createPrimitivePart({
    id,
    name: id,
    kind: 'box',
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
  })
  if (!mappedTop) return fresh
  const topId = boxFace(fresh, (p) => p.y === 0.5).id
  return {
    ...fresh,
    mesh: {
      ...fresh.mesh,
      faces: fresh.mesh.faces.map((face): Face =>
        face.id === topId
          ? {
              id: face.id,
              vertexIds: [...face.vertexIds],
              baseColor: face.baseColor,
              textureId: ATLAS_ID,
              slot: 0,
              uvs: slotUvs(0),
            }
          : face,
      ),
    },
  }
}

/** Cabinet-front-like panel: box top face painted into atlas slot 0, plus a solid sibling. */
function paintedPanelDocument(): ProjectDocument {
  return createProject({
    id: 'project-panel',
    name: 'Panel',
    parts: [boxPart('part-panel', true), boxPart('part-other')],
    textures: [atlasTexture()],
  })
}

function solidBoxDocument(): ProjectDocument {
  return createProject({
    id: 'project-solid',
    name: 'Solid',
    parts: [boxPart('part-panel')],
  })
}

function importedDocument(): ProjectDocument {
  const panel = boxPart('part-panel', true)
  const topId = boxFace(panel, (p) => p.y === 0.5).id
  const remapped: PartRecord = {
    ...panel,
    mesh: {
      ...panel.mesh,
      faces: panel.mesh.faces.map((face): Face =>
        face.id === topId
          ? {
              id: face.id,
              vertexIds: [...face.vertexIds],
              baseColor: face.baseColor,
              textureId: 'imported-image',
              slot: 0,
              uvs: slotUvs(0),
            }
          : face,
      ),
    },
  }
  const imported: TextureRecord = {
    id: 'imported-image',
    ownerPartId: 'part-panel',
    width: 2,
    height: 2,
    pixels: Uint8Array.of(
      10, 20, 30, 255,
      40, 50, 60, 255,
      70, 80, 90, 255,
      100, 110, 120, 255,
    ),
    kind: 'imported',
    source: {
      name: 'panel.png',
      uri: 'panel.png',
      mimeType: 'image/png',
      width: 2,
      height: 2,
      wrap: 'clamp',
    },
  } as TextureRecord
  return createProject({
    id: 'project-imported',
    name: 'Imported',
    parts: [remapped],
    textures: [imported, atlasTexture()],
  })
}

/** Nonplanar quad (kernel rejects) next to a pullable triangle. */
function skewedDocument(): ProjectDocument {
  const part = createPart({
    id: 'part-flat',
    name: 'Flat',
    mesh: {
      vertices: [
        { id: 'v0', position: { x: 0, y: 0, z: 0 } },
        { id: 'v1', position: { x: 1, y: 0, z: 0 } },
        { id: 'v2', position: { x: 1, y: 1, z: 1 } },
        { id: 'v3', position: { x: 0, y: 1, z: 0 } },
      ],
      faces: [
        {
          id: 'face-skew',
          vertexIds: ['v0', 'v1', 'v2', 'v3'],
          baseColor: [1, 2, 3, 255],
          textureId: null,
          slot: null,
          uvs: null,
        },
      ],
    },
  })
  return createProject({ id: 'project-skew', name: 'Skew', parts: [part] })
}

/** Every slot of the single atlas page occupied (kernel test pattern). */
function fullAtlasDocument(): ProjectDocument {
  const vertices = [
    { id: 'full-a', position: { x: 0, y: 0, z: 0 } },
    { id: 'full-b', position: { x: 1, y: 0, z: 0 } },
    { id: 'full-c', position: { x: 0, y: 1, z: 0 } },
  ]
  const faces = Array.from({ length: 64 }, (_, index): Face => ({
    id: `full-face-${index}`,
    vertexIds: ['full-a', 'full-b', 'full-c'],
    baseColor: [10 + index, 20, 30, 255],
    textureId: null,
    slot: null,
    uvs: null,
  }))
  const solid = createProject({
    id: 'project-full-atlas',
    name: 'Full atlas',
    parts: [createPart({ id: 'full', name: 'Full', mesh: { vertices, faces } })],
  })
  return allocateUv(solid, 'full', faces.map((face) => face.id)).document
}

/** Page size below one paint slot: allocator always fails. */
function tinyTextureDocument(): ProjectDocument {
  return createProject({
    id: 'project-tiny',
    name: 'Tiny',
    parts: [boxPart('part-panel')],
    textureSize: { width: 16, height: 16 },
  })
}

function insetCommand(overrides: Record<string, unknown> = {}) {
  return {
    type: 'inset-face',
    partId: 'part-panel',
    faceId: 'face-top',
    ...overrides,
  }
}

const batchOf = (commands: unknown[]) => ({
  dslVersion: 1,
  baseRevision: 0,
  commands,
})

function expectIssue(
  result: EditBatchResult,
  code: string,
  path: string,
  field: string,
  messagePart?: string,
): void {
  expect(result.ok).toBe(false)
  if (result.ok) return
  expect(result.issues).toEqual([
    expect.objectContaining({ code, path, field }),
  ])
  if (messagePart !== undefined) {
    expect(result.issues[0].message).toContain(messagePart)
  }
}

function topologyFaceIds(
  api: ReturnType<typeof createLiveEditorApi>,
  partId: string,
): string[] {
  const result = api.inspectDetails({
    kind: 'part-topology',
    partId,
    element: 'faces',
  }) as PartTopologyFacesInspectionResult
  return result.items.map((row) => row.faceId)
}

describe('inset-face DSL validation', () => {
  it('accepts the exact {partId, faceId} shape', () => {
    expect(validateEditBatch(batchOf([insetCommand()]))).toEqual([])
  })

  it('rejects extra fields and missing ids', () => {
    expect(
      validateEditBatch(batchOf([insetCommand({ scale: 0.5 })])),
    ).toEqual([
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].scale',
        field: 'scale',
      }),
    ])
    const missing = validateEditBatch(
      batchOf([{ type: 'inset-face', partId: 'part-panel' }]),
    )
    expect(missing).toEqual([
      expect.objectContaining({
        code: 'missing-field',
        path: 'commands[0].faceId',
        field: 'faceId',
      }),
    ])
  })
})

describe('inset-face planner', () => {
  it('kernel-compare: mapped panel inset deep-equals insetFaceWithPaint', () => {
    const start = paintedPanelDocument()
    const topId = boxFace(findPart(start, 'part-panel'), (p) => p.y === 0.5).id
    const kernel = insetFaceWithPaint(start, 'part-panel', topId)
    expect(kernel.centerFaceId).toBe(topId)
    expect(kernel.borderFaceIds).toHaveLength(4)

    const { session, api } = setup(start)
    const result = api.execute(batchOf([insetCommand({ faceId: topId })]))
    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: {
        partIds: ['part-panel'],
        // Center first (original id retained), then borders in loop order.
        faceIds: [topId, ...kernel.borderFaceIds],
        textureIds: [ATLAS_ID],
        vertexIds: kernel.centerVertexIds,
      },
    })
    expect(session.document).toEqual(kernel.document)
  })

  it('mapped quad: center keeps slot paint, borders own slots, outer ring retained', () => {
    const start = paintedPanelDocument()
    const panelBefore = findPart(start, 'part-panel')
    const topId = boxFace(panelBefore, (p) => p.y === 0.5).id
    const capBefore = findFace(start, topId) as MappedFace
    const slotBefore = slotBytes(start.textures[0].pixels, 0)
    const outerVertexIds = [...capBefore.vertexIds]

    const { session, api } = setup(start)
    expect(api.execute(batchOf([insetCommand({ faceId: topId })])).ok).toBe(true)

    const panelAfter = findPart(session.document, 'part-panel')
    const center = findFace(session.document, topId) as MappedFace
    // Center retains the original slot and texture; its UVs crop by INSET_FACE_SCALE.
    expect(center.textureId).toBe(ATLAS_ID)
    expect(center.slot).toBe(0)
    expect(center.baseColor).toEqual(capBefore.baseColor)
    const centroid = capBefore.uvs!.reduce(
      (acc, uv) => ({ u: acc.u + uv.u / 4, v: acc.v + uv.v / 4 }),
      { u: 0, v: 0 },
    )
    center.uvs!.forEach((uv, index) => {
      const original = capBefore.uvs![index]
      expect(uv.u).toBeCloseTo(
        centroid.u + (original.u - centroid.u) * INSET_FACE_SCALE,
        12,
      )
      expect(uv.v).toBeCloseTo(
        centroid.v + (original.v - centroid.v) * INSET_FACE_SCALE,
        12,
      )
    })

    // Original slot pixels (the center paint region) are byte-identical;
    // border sampling writes only into the borders' own fresh slots.
    const atlasAfter = session.document.textures.find((t) => t.id === ATLAS_ID)!
    expect(slotBytes(atlasAfter.pixels, 0)).toEqual(slotBefore)

    const kernel = insetFaceWithPaint(start, 'part-panel', topId)
    const borders = kernel.borderFaceIds.map(
      (id) => findFace(session.document, id) as MappedFace,
    )
    expect(borders).toHaveLength(4)
    const borderSlots = borders.map((border) => border.slot)
    expect(new Set(borderSlots).size).toBe(4)
    expect(borderSlots).not.toContain(0)
    expect(borders.every((border) => border.textureId === ATLAS_ID)).toBe(true)

    // Outer ring vertices remain (neighbours/topology undisturbed) and the
    // center shrank toward the face centroid (0, 0.5, 0) by the scale.
    const pos = positionsOf(panelAfter)
    for (const vertexId of outerVertexIds) {
      expect(pos.get(vertexId)).toBeDefined()
    }
    const centerPos = positionsOf(panelAfter)
    expect(center.vertexIds).toEqual(kernel.centerVertexIds)
    for (const vertexId of kernel.centerVertexIds) {
      const p = centerPos.get(vertexId)!
      expect(Math.abs(p.x)).toBeLessThan(0.5)
      expect(Math.abs(p.z)).toBeLessThan(0.5)
      expect(p.y).toBe(0.5)
    }
    // Geometry matches the base kernel scale exactly on one corner.
    const base = insetFace(start, 'part-panel', topId)
    expect(findFace(base.document, topId).vertexIds).toEqual(
      kernel.centerVertexIds,
    )
  })

  it('solid quad: center and borders allocated with preserved colors', () => {
    const start = solidBoxDocument()
    const panelBefore = findPart(start, 'part-panel')
    const topId = boxFace(panelBefore, (p) => p.y === 0.5).id
    const capBefore = findFace(start, topId)

    const { session, api } = setup(start)
    const result = api.execute(batchOf([insetCommand({ faceId: topId })]))
    expect(result.ok).toBe(true)

    const center = findFace(session.document, topId) as MappedFace
    expect(center.textureId).not.toBeNull()
    expect(center.baseColor).toEqual(capBefore.baseColor)

    const faces = topologyFaceIds(api, 'part-panel')
    const borders = faces.filter((id) => id.startsWith(`${topId}-inset-border-`))
    expect(borders).toHaveLength(4)
    for (const borderId of borders) {
      const border = findFace(session.document, borderId)
      expect(border.textureId).not.toBeNull()
      expect(border.baseColor).toEqual(capBefore.baseColor)
    }
    if (!result.ok) throw new Error('expected success')
    const slots = [
      center.slot,
      ...borders.map((id) => (findFace(session.document, id) as MappedFace).slot),
    ]
    expect(new Set(slots).size).toBe(5)
    expect(result.affected.textureIds).toEqual([
      session.document.textures[0].id,
    ])
  })

  it('imported mapping is refused as unsupported-geometry (kernel policy)', () => {
    const start = importedDocument()
    const topId = boxFace(findPart(start, 'part-panel'), (p) => p.y === 0.5).id
    const direct = () =>
      insetFaceWithPaint(start, 'part-panel', topId)
    expect(direct).toThrow(/legacy|unsupported/i)

    const { session, api } = setup(start)
    expectIssue(
      api.execute(batchOf([insetCommand({ faceId: topId })])),
      'unsupported-geometry',
      'commands[0].faceId',
      'faceId',
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('unsupported geometry (nonplanar quad) rejects atomically', () => {
    const start = skewedDocument()
    const { session, api } = setup(start)
    expectIssue(
      api.execute(
        batchOf([insetCommand({ partId: 'part-flat', faceId: 'face-skew' })]),
      ),
      'unsupported-geometry',
      'commands[0].faceId',
      'faceId',
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('full atlas: paint-allocation-failed, sibling command rolled back', () => {
    const start = fullAtlasDocument()
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf([
        { type: 'set-part', partId: 'full', name: 'Renamed' },
        insetCommand({ partId: 'full', faceId: 'full-face-0' }),
      ]),
    )
    expectIssue(
      result,
      'paint-allocation-failed',
      'commands[1].faceId',
      'faceId',
    )
    if (!result.ok) {
      expect(result.issues[0].message).not.toMatch(/degenerate/i)
    }
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(findPart(session.document, 'full').name).toBe('Full')
  })

  it('allocator capacity failure (tiny page size) maps to paint-allocation-failed', () => {
    const start = tinyTextureDocument()
    const topId = boxFace(findPart(start, 'part-panel'), (p) => p.y === 0.5).id
    const { session, api } = setup(start)
    expectIssue(
      api.execute(batchOf([insetCommand({ faceId: topId })])),
      'paint-allocation-failed',
      'commands[0].faceId',
      'faceId',
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rollback of a subsequent failure: inset in candidate, next command fails', () => {
    const start = paintedPanelDocument()
    const topId = boxFace(findPart(start, 'part-panel'), (p) => p.y === 0.5).id
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf([
        insetCommand({ faceId: topId }),
        {
          type: 'transform-part',
          partId: 'part-missing',
          position: { x: 1, y: 0, z: 0 },
        },
      ]),
    )
    expect(result.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(findPart(session.document, 'part-panel').mesh.faces).toHaveLength(6)
  })

  it('rejects unknown, foreign and sequentially deleted faces', () => {
    const start = paintedPanelDocument()
    const topId = boxFace(findPart(start, 'part-panel'), (p) => p.y === 0.5).id
    const otherTopId = boxFace(findPart(start, 'part-other'), (p) => p.y === 0.5).id
    const { session, api } = setup(start)

    expectIssue(
      api.execute(batchOf([insetCommand({ faceId: 'face-missing' })])),
      'unknown-face',
      'commands[0].faceId',
      'faceId',
      'unknown face "face-missing" on part "part-panel"',
    )
    expectIssue(
      api.execute(batchOf([insetCommand({ faceId: otherTopId })])),
      'unknown-face',
      'commands[0].faceId',
      'faceId',
      `face "${otherTopId}" is not on part "part-panel"`,
    )
    expectIssue(
      api.execute(
        batchOf([
          { type: 'delete-part', partId: 'part-other' },
          insetCommand({ faceId: otherTopId }),
        ]),
      ),
      'unknown-face',
      'commands[1].faceId',
      'faceId',
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(findPart(session.document, 'part-other')).toBeDefined()
    expect(topId).toBeTruthy()
  })

  it('rejects missing part, group-as-part and locked part', () => {
    const start = paintedPanelDocument()
    const topId = boxFace(findPart(start, 'part-panel'), (p) => p.y === 0.5).id

    const { session, api } = setup(start)
    expectIssue(
      api.execute(batchOf([insetCommand({ partId: 'part-missing', faceId: topId })])),
      'unknown-part',
      'commands[0].partId',
      'partId',
      'unknown part "part-missing"',
    )
    expect(session.document).toBe(start)

    const withGroup = createProject({
      ...start,
      groups: [
        {
          id: 'group-g',
          name: 'G',
          parentGroupId: null,
          position: { x: 0, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 1, y: 1, z: 1 },
          pivot: { x: 0, y: 0, z: 0 },
        },
      ],
    })
    const grouped = setup(withGroup)
    expectIssue(
      grouped.api.execute(
        batchOf([insetCommand({ partId: 'group-g', faceId: topId })]),
      ),
      'unknown-part',
      'commands[0].partId',
      'partId',
      'is a group, not a part',
    )

    const locked = setup(start, ['part-panel'])
    expectIssue(
      locked.api.execute(batchOf([insetCommand({ faceId: topId })])),
      'part-locked',
      'commands[0].partId',
      'partId',
    )
    expect(locked.session.document).toBe(start)
    expect(locked.session.canUndo).toBe(false)
  })

  it('undo/redo restores pixels and topology in both directions', () => {
    const start = paintedPanelDocument()
    const topId = boxFace(findPart(start, 'part-panel'), (p) => p.y === 0.5).id
    const kernel = insetFaceWithPaint(start, 'part-panel', topId)
    const slotBefore = slotBytes(start.textures[0].pixels, 0)
    const { session, api } = setup(start)

    expect(api.execute(batchOf([insetCommand({ faceId: topId })])).ok).toBe(true)
    expect(session.document).toEqual(kernel.document)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    const atlasUndone = session.document.textures.find((t) => t.id === ATLAS_ID)!
    expect(slotBytes(atlasUndone.pixels, 0)).toEqual(slotBefore)
    expect(findPart(session.document, 'part-panel').mesh.faces).toHaveLength(6)

    expect(session.redo()).toBe(true)
    expect(session.document).toEqual(kernel.document)
    const atlasRedone = session.document.textures.find((t) => t.id === ATLAS_ID)!
    expect(slotBytes(atlasRedone.pixels, 0)).toEqual(slotBefore)
    expect(findPart(session.document, 'part-panel').mesh.faces).toHaveLength(10)
  })

  it('executeAsync parity: same affected ids and document', async () => {
    const start = paintedPanelDocument()
    const topId = boxFace(findPart(start, 'part-panel'), (p) => p.y === 0.5).id
    const kernel = insetFaceWithPaint(start, 'part-panel', topId)
    const { session, api } = setup(start)

    const result = await api.executeAsync(batchOf([insetCommand({ faceId: topId })]))
    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: {
        partIds: ['part-panel'],
        faceIds: [topId, ...kernel.borderFaceIds],
        textureIds: [ATLAS_ID],
        vertexIds: kernel.centerVertexIds,
      },
    })
    expect(session.document).toEqual(kernel.document)
  })

  it('demo two revisions: inset, then pull the returned center id', () => {
    const start = paintedPanelDocument()
    const topId = boxFace(findPart(start, 'part-panel'), (p) => p.y === 0.5).id
    const { session, api } = setup(start)

    // Revision 1: inset the cabinet front; consume the center id from affected.
    const insetResult = api.execute(batchOf([insetCommand({ faceId: topId })]))
    expect(insetResult.ok).toBe(true)
    if (!insetResult.ok) throw new Error('inset failed')
    expect(session.revision).toBe(1)
    const centerId = insetResult.affected.faceIds[0]
    const borderIds = insetResult.affected.faceIds.slice(1)
    expect(centerId).toBe(topId)
    expect(borderIds).toHaveLength(4)
    for (const borderId of borderIds) {
      expect(borderId).toBe(`${topId}-inset-border-${borderIds.indexOf(borderId)}`)
    }
    const centerSlotBytes = slotBytes(
      session.document.textures.find((t) => t.id === ATLAS_ID)!.pixels,
      0,
    )

    // Revision 2: pull the returned center id; its cap texels stay fixed.
    const pullResult = api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [
        {
          type: 'pull-face',
          partId: 'part-panel',
          faceId: centerId,
          distance: 0.5,
        },
      ],
    })
    expect(pullResult).toMatchObject({
      ok: true,
      revision: 2,
      affected: {
        partIds: ['part-panel'],
        faceIds: expect.arrayContaining([
          centerId,
          ...Array.from({ length: 4 }, (_, i) => `${centerId}-pull-side-${i}`),
        ]),
        vertexIds: expect.arrayContaining([
          `${centerId}-pull-vertex-0`,
          `${centerId}-pull-vertex-1`,
          `${centerId}-pull-vertex-2`,
          `${centerId}-pull-vertex-3`,
        ]),
      },
    })
    expect(session.revision).toBe(2)

    const atlasAfter = session.document.textures.find((t) => t.id === ATLAS_ID)!
    expect(slotBytes(atlasAfter.pixels, 0)).toEqual(centerSlotBytes)

    const faces = topologyFaceIds(api, 'part-panel')
    expect(faces).toContain(centerId)
    for (const borderId of borderIds) {
      expect(faces).toContain(borderId)
    }
    for (let i = 0; i < 4; i += 1) {
      expect(faces).toContain(`${centerId}-pull-side-${i}`)
    }
    // Pulled center corners now sit at y = 0.5 (inset plane) + 0.5 pull.
    const center = findFace(session.document, centerId)
    const pos = positionsOf(findPart(session.document, 'part-panel'))
    for (const vertexId of center.vertexIds) {
      expect(pos.get(vertexId)!.y).toBe(1)
    }
  })
})
