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
import { pullFaceWithUvs } from '../editor/pullFaceUv'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import {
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
  type PartTopologyVerticesInspectionResult,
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

function positionsOf(part: PartRecord): Map<string, { x: number; y: number; z: number }> {
  return new Map(part.mesh.vertices.map((v) => [v.id, v.position]))
}

/** Box face whose corners all satisfy `pred` on their local positions. */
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

/** Atlas page 256x265 with a deterministic painted pattern in slot 0. */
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

/** Bytes of one 32x32 slot, row by row. */
function slotBytes(pixels: Uint8Array, slot: number): Uint8Array {
  const loc = paintSlotLocation(slot)
  const out = new Uint8Array(PAINT_SLOT_SIZE * PAINT_SLOT_SIZE * 4)
  for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
    const src = ((loc.y + row) * PAINT_PAGE_WIDTH + loc.x) * 4
    out.set(pixels.subarray(src, src + PAINT_SLOT_SIZE * 4), row * PAINT_SLOT_SIZE * 4)
  }
  return out
}

function boxPart(id: string, mutate?: (part: PartRecord) => PartRecord): PartRecord {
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
  return mutate === undefined ? fresh : mutate(fresh)
}

function withMappedFace(part: PartRecord, faceId: string, textureId: string, slot: number): PartRecord {
  return {
    ...part,
    mesh: {
      ...part.mesh,
      faces: part.mesh.faces.map((face): Face =>
        face.id === faceId
          ? {
              id: face.id,
              vertexIds: [...face.vertexIds],
              baseColor: face.baseColor,
              textureId,
              slot,
              uvs: slotUvs(slot),
            }
          : face,
      ),
    },
  }
}

/** Painted panel: box whose top face is mapped into atlas slot 0. */
function paintedPanelDocument(): ProjectDocument {
  const panel = boxPart('part-panel', (fresh) =>
    withMappedFace(fresh, boxFace(fresh, (p) => p.y === 0.5).id, ATLAS_ID, 0),
  )
  return createProject({
    id: 'project-panel',
    name: 'Panel',
    parts: [panel],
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

function importedTexture(): TextureRecord {
  return {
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
}

/** Top and front share one imported texture/slot; an atlas page also exists. */
function importedSharedDocument(): ProjectDocument {
  const panel = boxPart('part-panel', (fresh) => {
    const top = withMappedFace(fresh, boxFace(fresh, (p) => p.y === 0.5).id, 'imported-image', 0)
    return withMappedFace(top, boxFace(top, (p) => p.z === 0.5).id, 'imported-image', 0)
  })
  return createProject({
    id: 'project-imported',
    name: 'Imported',
    parts: [panel],
    textures: [importedTexture(), atlasTexture()],
  })
}

/** Collinear triangle face (degenerate normal) next to a pullable triangle. */
function degenerateDocument(): ProjectDocument {
  const part = createPart({
    id: 'part-flat',
    name: 'Flat',
    mesh: {
      vertices: [
        { id: 'v0', position: { x: 0, y: 0, z: 0 } },
        { id: 'v1', position: { x: 1, y: 0, z: 0 } },
        { id: 'v2', position: { x: 2, y: 0, z: 0 } },
        { id: 'v3', position: { x: 0, y: 1, z: 0 } },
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
        {
          id: 'face-tri',
          vertexIds: ['v0', 'v1', 'v3'],
          baseColor: [4, 5, 6, 255],
          textureId: null,
          slot: null,
          uvs: null,
        },
      ],
    },
  })
  return createProject({
    id: 'project-flat',
    name: 'Flat',
    parts: [part],
  })
}

/** Page size below one paint slot: side allocation always fails. */
function exhaustedDocument(): ProjectDocument {
  return createProject({
    id: 'project-exhausted',
    name: 'Exhausted',
    parts: [boxPart('part-panel')],
    textureSize: { width: 16, height: 16 },
  })
}

function pullCommand(overrides: Record<string, unknown> = {}) {
  return {
    type: 'pull-face',
    partId: 'part-panel',
    faceId: 'face-top',
    distance: 0.5,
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

function topologyFaces(
  api: ReturnType<typeof createLiveEditorApi>,
  partId: string,
): PartTopologyFacesInspectionResult {
  return api.inspectDetails({
    kind: 'part-topology',
    partId,
    element: 'faces',
  }) as PartTopologyFacesInspectionResult
}

function topologyVertices(
  api: ReturnType<typeof createLiveEditorApi>,
  partId: string,
): PartTopologyVerticesInspectionResult {
  return api.inspectDetails({
    kind: 'part-topology',
    partId,
    element: 'vertices',
  }) as PartTopologyVerticesInspectionResult
}

function signedVolume(document: ProjectDocument, partId: string): number {
  const part = findPart(document, partId)
  const pos = positionsOf(part)
  let volume = 0
  for (const face of part.mesh.faces) {
    const pts = face.vertexIds.map((id) => pos.get(id)!)
    for (let i = 1; i + 1 < pts.length; i += 1) {
      const a = pts[0]
      const b = pts[i]
      const c = pts[i + 1]
      const cross = {
        x: b.y * c.z - b.z * c.y,
        y: b.z * c.x - b.x * c.z,
        z: b.x * c.y - b.y * c.x,
      }
      volume += (a.x * cross.x + a.y * cross.y + a.z * cross.z) / 6
    }
  }
  return volume
}

describe('pull-face DSL validation', () => {
  it('accepts a finite nonzero distance', () => {
    expect(validateEditBatch(batchOf([pullCommand()]))).toEqual([])
    expect(
      validateEditBatch(batchOf([pullCommand({ distance: 2.5 })])),
    ).toEqual([])
  })

  it('rejects zero and non-finite distances with invalid-distance', () => {
    for (const distance of [0, Number.NaN, Infinity, -Infinity]) {
      expect(
        validateEditBatch(batchOf([pullCommand({ distance })])),
        `distance=${String(distance)}`,
      ).toEqual([
        expect.objectContaining({
          code: 'invalid-distance',
          path: 'commands[0].distance',
          field: 'distance',
        }),
      ])
    }
  })

  it('rejects a missing distance as missing-field', () => {
    const issues = validateEditBatch(
      batchOf([{ type: 'pull-face', partId: 'part-panel', faceId: 'face-top' }]),
    )
    expect(issues).toEqual([
      expect.objectContaining({
        code: 'missing-field',
        path: 'commands[0].distance',
        field: 'distance',
      }),
    ])
  })
})

describe('pull-face planner', () => {
  it('demo: pulls a painted panel face, cap texels stay byte-identical', () => {
    const start = paintedPanelDocument()
    const panelBefore = findPart(start, 'part-panel')
    const topId = boxFace(panelBefore, (p) => p.y === 0.5).id
    const capBefore = panelBefore.mesh.faces.find(
      (face) => face.id === topId,
    ) as MappedFace
    const pixelsBefore = start.textures[0].pixels
    const slotBefore = slotBytes(pixelsBefore, 0)
    expect(slotBefore.some((byte) => byte !== 0)).toBe(true)

    const kernel = pullFaceWithUvs(start, 'part-panel', topId, 0.5)
    expect(kernel.uvAllocated).toBe(true)

    const { session, api } = setup(start)
    const result = api.execute(
      batchOf([pullCommand({ faceId: topId })]),
    )
    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: {
        partIds: ['part-panel'],
        faceIds: [topId, ...kernel.sideFaceIds],
        textureIds: [ATLAS_ID],
        vertexIds: kernel.capVertexIds,
      },
    })

    // Kernel-compare: whole document deep-equals the direct kernel result.
    expect(session.document).toEqual(kernel.document)

    const panelAfter = findPart(session.document, 'part-panel')
    const capAfter = panelAfter.mesh.faces.find(
      (face) => face.id === topId,
    ) as MappedFace
    expect(capAfter.textureId).toBe(ATLAS_ID)
    expect(capAfter.slot).toBe(0)
    expect(capAfter.uvs).toEqual(capBefore.uvs)
    expect(capAfter.baseColor).toEqual(capBefore.baseColor)
    expect(capAfter.vertexIds).toEqual(kernel.capVertexIds)

    // Cap texels byte-identical after the pull.
    const atlasAfter = session.document.textures.find(
      (texture) => texture.id === ATLAS_ID,
    )!
    expect(slotBytes(atlasAfter.pixels, 0)).toEqual(slotBefore)

    // Sides own distinct atlas slots, never the cap slot.
    const sides = kernel.sideFaceIds.map(
      (faceId) => panelAfter.mesh.faces.find((face) => face.id === faceId)!,
    )
    expect(sides).toHaveLength(4)
    const sideSlots = sides.map((face) => face.slot)
    expect(new Set(sideSlots).size).toBe(4)
    expect(sideSlots).not.toContain(0)
    expect(sides.every((face) => face.textureId === ATLAS_ID)).toBe(true)

    // Cap corners sit one distance above the original top plane (y=0.5→1.0).
    const pos = positionsOf(panelAfter)
    for (const vertexId of kernel.capVertexIds) {
      expect(pos.get(vertexId)!.y).toBe(1)
    }

    // Topology query retains the cap id and lists the new side ids.
    const faces = topologyFaces(api, 'part-panel').items.map((row) => row.faceId)
    expect(faces).toContain(topId)
    for (const sideId of kernel.sideFaceIds) {
      expect(faces).toContain(sideId)
    }
    const verts = topologyVertices(api, 'part-panel').items
    for (const vertexId of kernel.capVertexIds) {
      expect(verts.find((v) => v.vertexId === vertexId)?.position.y).toBe(1)
    }
  })

  it('kernel purity: input document is not mutated by a pull', () => {
    const start = paintedPanelDocument()
    const faceCountBefore = findPart(start, 'part-panel').mesh.faces.length
    const { session, api } = setup(start)
    const topId = boxFace(findPart(start, 'part-panel'), (p) => p.y === 0.5).id
    expect(api.execute(batchOf([pullCommand({ faceId: topId })])).ok).toBe(true)
    // The pre-batch snapshot still describes the unpulled mesh.
    expect(findPart(start, 'part-panel').mesh.faces.length).toBe(faceCountBefore)
    expect(session.document).not.toBe(start)
  })

  it('imported shared cap: neighbor and imported pixels unchanged, sides on atlas', () => {
    const start = importedSharedDocument()
    const panelBefore = findPart(start, 'part-panel')
    const topId = boxFace(panelBefore, (p) => p.y === 0.5).id
    const frontId = boxFace(panelBefore, (p) => p.z === 0.5).id
    const frontBefore = panelBefore.mesh.faces.find((f) => f.id === frontId)!
    const importedPixels = start.textures.find(
      (t) => t.id === 'imported-image',
    )!.pixels

    const { session, api } = setup(start)
    const result = api.execute(batchOf([pullCommand({ faceId: topId })]))
    expect(result.ok).toBe(true)

    const panelAfter = findPart(session.document, 'part-panel')
    const capAfter = panelAfter.mesh.faces.find((f) => f.id === topId) as MappedFace
    expect(capAfter.textureId).toBe('imported-image')
    expect(capAfter.uvs).toEqual(
      (panelBefore.mesh.faces.find((f) => f.id === topId) as MappedFace).uvs,
    )

    const frontAfter = panelAfter.mesh.faces.find((f) => f.id === frontId)!
    expect(frontAfter).toEqual(frontBefore)

    const importedAfter = session.document.textures.find(
      (t) => t.id === 'imported-image',
    )!
    expect(importedAfter.pixels).toBe(importedPixels)

    const sideIds = panelAfter.mesh.faces
      .map((f) => f.id)
      .filter((id) => id.startsWith(`${topId}-pull-side-`))
    expect(sideIds).toHaveLength(4)
    for (const sideId of sideIds) {
      const side = panelAfter.mesh.faces.find((f) => f.id === sideId)!
      expect(side.textureId).toBe(ATLAS_ID)
      expect(side.slot).not.toBeNull()
      expect(side.uvs).not.toBeNull()
    }
    expect(result).toMatchObject({
      ok: true,
      affected: { partIds: ['part-panel'], faceIds: expect.arrayContaining(sideIds) },
    })
  })

  it('solid cap: baseColor preserved, sides mapped with the cap color', () => {
    const start = solidBoxDocument()
    const panelBefore = findPart(start, 'part-panel')
    const topId = boxFace(panelBefore, (p) => p.y === 0.5).id
    const capBefore = panelBefore.mesh.faces.find((f) => f.id === topId)!

    const { session, api } = setup(start)
    const result = api.execute(batchOf([pullCommand({ faceId: topId })]))
    expect(result.ok).toBe(true)

    const panelAfter = findPart(session.document, 'part-panel')
    const capAfter = panelAfter.mesh.faces.find((f) => f.id === topId)!
    expect(capAfter.textureId).toBeNull()
    expect(capAfter.baseColor).toEqual(capBefore.baseColor)

    const sides = panelAfter.mesh.faces.filter((f) =>
      f.id.startsWith(`${topId}-pull-side-`),
    )
    expect(sides).toHaveLength(4)
    for (const side of sides) {
      expect(side.textureId).not.toBeNull()
      expect(side.baseColor).toEqual(capBefore.baseColor)
    }
  })

  it('winding: signed volume grows by distance along the outward normal', () => {
    const start = solidBoxDocument()
    const topId = boxFace(findPart(start, 'part-panel'), (p) => p.y === 0.5).id
    const before = signedVolume(start, 'part-panel')
    expect(before).toBeCloseTo(1, 9)

    const { session, api } = setup(start)
    expect(api.execute(batchOf([pullCommand({ faceId: topId })])).ok).toBe(true)
    const after = signedVolume(session.document, 'part-panel')
    // Unit square top pulled +0.5 along +Y: +0.5 * 1x1 base.
    expect(after - before).toBeCloseTo(0.5, 9)
  })

  it('rejects degenerate geometry as unsupported-geometry, atomically', () => {
    const start = degenerateDocument()
    const { session, api } = setup(start)
    expectIssue(
      api.execute(
        batchOf([pullCommand({ partId: 'part-flat', faceId: 'face-flat' })]),
      ),
      'unsupported-geometry',
      'commands[0].faceId',
      'faceId',
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rejects exhausted side allocation and rolls back a good sibling', () => {
    const start = exhaustedDocument()
    const topId = boxFace(findPart(start, 'part-panel'), (p) => p.y === 0.5).id
    const { session, api } = setup(start)

    const result = api.execute(
      batchOf([
        { type: 'set-part', partId: 'part-panel', name: 'Renamed' },
        pullCommand({ faceId: topId }),
      ]),
    )
    expectIssue(
      result,
      'paint-allocation-failed',
      'commands[1].faceId',
      'faceId',
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(findPart(session.document, 'part-panel').name).toBe('part-panel')
    if (!result.ok) {
      expect(result.issues[0].message).not.toMatch(/degenerate/i)
    }
  })

  it('rejects unknown, foreign and sequentially deleted faces', () => {
    const start = paintedPanelDocument()
    const panel = findPart(start, 'part-panel')
    const topId = boxFace(panel, (p) => p.y === 0.5).id
    const other = boxPart('part-other')
    const doc = createProject({
      id: 'project-two',
      name: 'Two',
      parts: [panel, other],
      textures: start.textures,
    })
    const otherTopId = boxFace(other, (p) => p.y === 0.5).id
    const { session, api } = setup(doc)

    expectIssue(
      api.execute(batchOf([pullCommand({ faceId: 'face-missing' })])),
      'unknown-face',
      'commands[0].faceId',
      'faceId',
      'unknown face "face-missing" on part "part-panel"',
    )
    expectIssue(
      api.execute(batchOf([pullCommand({ faceId: otherTopId })])),
      'unknown-face',
      'commands[0].faceId',
      'faceId',
      `face "${otherTopId}" is not on part "part-panel"`,
    )
    // Face deleted by an earlier command in the same batch: stale reject,
    // and the delete itself rolls back.
    expectIssue(
      api.execute(
        batchOf([
          { type: 'delete-part', partId: 'part-other' },
          pullCommand({ faceId: otherTopId }),
        ]),
      ),
      'unknown-face',
      'commands[1].faceId',
      'faceId',
    )
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(findPart(session.document, 'part-other')).toBeDefined()
    expect(topId).toBeTruthy()
  })

  it('rejects missing part, group-as-part and locked part', () => {
    const start = paintedPanelDocument()
    const topId = boxFace(findPart(start, 'part-panel'), (p) => p.y === 0.5).id

    const { session, api } = setup(start)
    expectIssue(
      api.execute(batchOf([pullCommand({ partId: 'part-missing', faceId: topId })])),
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
        batchOf([pullCommand({ partId: 'group-g', faceId: topId })]),
      ),
      'unknown-part',
      'commands[0].partId',
      'partId',
      'is a group, not a part',
    )

    const locked = setup(start, ['part-panel'])
    expectIssue(
      locked.api.execute(batchOf([pullCommand({ faceId: topId })])),
      'part-locked',
      'commands[0].partId',
      'partId',
    )
    expect(locked.session.document).toBe(start)
    expect(locked.session.canUndo).toBe(false)
  })

  it('rejects negative distance at planning (kernel requires positive)', () => {
    const start = solidBoxDocument()
    const topId = boxFace(findPart(start, 'part-panel'), (p) => p.y === 0.5).id
    const { session, api } = setup(start)
    expectIssue(
      api.execute(batchOf([pullCommand({ faceId: topId, distance: -0.5 })])),
      'invalid-distance',
      'commands[0].distance',
      'distance',
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('is one undo step; undo restores start and redo reapplies the pull', () => {
    const start = paintedPanelDocument()
    const topId = boxFace(findPart(start, 'part-panel'), (p) => p.y === 0.5).id
    const kernel = pullFaceWithUvs(start, 'part-panel', topId, 0.5)
    const { session, api } = setup(start)

    expect(api.execute(batchOf([pullCommand({ faceId: topId })])).ok).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo()).toBe(true)
    expect(session.document).toEqual(kernel.document)
  })

  it('executeAsync parity: same affected ids and document', async () => {
    const start = paintedPanelDocument()
    const topId = boxFace(findPart(start, 'part-panel'), (p) => p.y === 0.5).id
    const kernel = pullFaceWithUvs(start, 'part-panel', topId, 0.5)
    const { session, api } = setup(start)

    const result = await api.executeAsync(batchOf([pullCommand({ faceId: topId })]))
    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: {
        partIds: ['part-panel'],
        faceIds: [topId, ...kernel.sideFaceIds],
        textureIds: [ATLAS_ID],
        vertexIds: kernel.capVertexIds,
      },
    })
    expect(session.document).toEqual(kernel.document)
  })

  it('compact counts reconcile: faces added equals the side count', () => {
    const start = solidBoxDocument()
    const topId = boxFace(findPart(start, 'part-panel'), (p) => p.y === 0.5).id
    const kernel = pullFaceWithUvs(start, 'part-panel', topId, 0.5)
    const { api } = setup(start)

    const result = api.execute({
      ...batchOf([pullCommand({ faceId: topId })]),
      includeCompactResult: true,
    })
    expect(result.ok).toBe(true)
    if (!result.ok || result.compact === undefined) {
      throw new Error('expected compact result')
    }
    expect(result.compact.added.partCount).toBe(0)
    expect(result.compact.removed.partCount).toBe(0)
    expect(result.compact.added.faceCount).toBe(kernel.sideFaceIds.length)
    expect(result.compact.removed.faceCount).toBe(0)
    expect(result.compact.faceDelta).toBe(kernel.sideFaceIds.length)
  })
})
