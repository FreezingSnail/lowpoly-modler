import { describe, expect, it } from 'vitest'
import {
  createIdentityTransform,
  createPart,
  createProject,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { allocateUv } from '../paint/allocateUv'
import {
  createAsepriteCoordinator,
  type AsepriteCoordinator,
} from '../paint/asepriteCoordinator'
import { createAsepriteLinkTarget } from '../paint/asepriteLink'
import { validateEditBatch, type EditBatchResult } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

type Pt = { x: number; y: number; z: number }
type Uv = { u: number; v: number }

const TEX_W = 64
const TEX_H = 32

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

function findFace(document: ProjectDocument, faceId: string) {
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
    if (face !== undefined) return face
  }
  throw new Error(`missing face ${faceId}`)
}

function sheetTexture(id: string, owner = 'part-panel'): TextureRecord {
  const pixels = new Uint8Array(TEX_W * TEX_H * 4)
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 200
    pixels[i + 1] = 210
    pixels[i + 2] = 220
    pixels[i + 3] = 255
  }
  return {
    id,
    ownerPartId: owner,
    width: TEX_W,
    height: TEX_H,
    pixels,
    kind: 'imported',
    source: {
      name: id,
      uri: null,
      mimeType: 'image/png',
      width: TEX_W,
      height: TEX_H,
      wrap: 'clamp',
    },
  }
}

function quadPart(
  id: string,
  quads: Array<{ faceId: string; corners: Pt[]; uvs?: Uv[] | null; textureId?: string | null }>,
): PartRecord {
  const vertices: Array<{ id: string; position: Pt }> = []
  const seen = new Map<string, string>()
  const faces = quads.map((quad) => {
    const vertexIds = quad.corners.map((corner) => {
      const key = `${corner.x},${corner.y},${corner.z}`
      const existing = seen.get(key)
      if (existing !== undefined) return existing
      const vertexId = `${id}-v${vertices.length}`
      seen.set(key, vertexId)
      vertices.push({ id: vertexId, position: corner })
      return vertexId
    })
    const base = {
      id: quad.faceId,
      vertexIds,
      baseColor: [120, 130, 140, 255] as const,
    }
    if (quad.uvs == null) {
      return { ...base, textureId: null, slot: null, uvs: null }
    }
    return {
      ...base,
      textureId: quad.textureId ?? 'sheet-main',
      slot: 0,
      uvs: quad.uvs,
    }
  })
  return createPart({
    id,
    name: id,
    transform: createIdentityTransform(),
    mesh: { vertices, faces: faces as never },
  })
}

const Q = (x0: number, y0: number, x1: number, y1: number): Pt[] => [
  { x: x0, y: 0, z: y0 },
  { x: x1, y: 0, z: y0 },
  { x: x1, y: 0, z: y1 },
  { x: x0, y: 0, z: y1 },
]

const ISLAND_UVS: Uv[] = [
  { u: 0.25, v: 0.25 },
  { u: 0.75, v: 0.25 },
  { u: 0.75, v: 0.75 },
  { u: 0.25, v: 0.75 },
]

/** Panel with face-a/face-b arbitrary on sheet-main; face-solid unmapped. */
function panelDocument(): ProjectDocument {
  const panel = quadPart('part-panel', [
    { faceId: 'face-a', corners: Q(0, 0, 1, 1), uvs: ISLAND_UVS },
    {
      faceId: 'face-b',
      corners: Q(1, 0, 2, 1),
      uvs: ISLAND_UVS.map((uv) => ({ u: uv.u, v: uv.v })),
    },
    { faceId: 'face-solid', corners: Q(2, 0, 3, 1) },
  ])
  return createProject({
    parts: [panel],
    textures: [sheetTexture('sheet-main')],
  })
}

function transformCommand(overrides: Record<string, unknown> = {}) {
  return {
    type: 'transform-uv',
    partId: 'part-panel',
    faceIds: ['face-a'],
    pivotPx: { x: 31.5, y: 15.5 },
    scale: { x: 1.5, y: 0.5 },
    quarterTurns: 0,
    offsetPx: { x: 0, y: 0 },
    ...overrides,
  }
}

const batchOf = (commands: unknown[], baseRevision = 0) => ({
  dslVersion: 1,
  baseRevision,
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

/** Independent formula implementation (scale → CW quarter turns → offset). */
function expectedTransform(
  uv: Uv,
  pivot: { x: number; y: number },
  scale: { x: number; y: number },
  quarterTurns: number,
  offset: { x: number; y: number },
): Uv {
  let px = uv.u * TEX_W - 0.5
  let py = uv.v * TEX_H - 0.5
  let dx = scale.x * (px - pivot.x)
  let dy = scale.y * (py - pivot.y)
  const turns = ((quarterTurns % 4) + 4) % 4
  for (let i = 0; i < turns; i += 1) {
    const next = { x: -dy, y: dx }
    dx = next.x
    dy = next.y
  }
  px = pivot.x + dx + offset.x
  py = pivot.y + dy + offset.y
  return { u: (px + 0.5) / TEX_W, v: (py + 0.5) / TEX_H }
}

function expectUvs(document: ProjectDocument, faceId: string, expected: Uv[]): void {
  const actual = (findFace(document, faceId) as MappedFace).uvs
  expect(actual).toHaveLength(expected.length)
  actual.forEach((uv, i) => {
    expect(uv.u, `${faceId}[${i}].u`).toBeCloseTo(expected[i].u, 12)
    expect(uv.v, `${faceId}[${i}].v`).toBeCloseTo(expected[i].v, 12)
  })
}

describe('transform-uv DSL validation', () => {
  it('accepts the demo shape and negative quarter turns', () => {
    expect(validateEditBatch(batchOf([transformCommand()]))).toEqual([])
    expect(
      validateEditBatch(batchOf([transformCommand({ quarterTurns: -5 })])),
    ).toEqual([])
  })

  it('rejects non-integer offset, bad scale and non-integer turns', () => {
    expect(
      validateEditBatch(
        batchOf([transformCommand({ offsetPx: { x: 0.5, y: 0 } })]),
      ),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-transform',
        path: 'commands[0].offsetPx.x',
        field: 'offsetPx',
      }),
    ])
    for (const scale of [{ x: 0, y: 1 }, { x: -1, y: 1 }, { x: Infinity, y: 1 }, { x: 1001, y: 1 }]) {
      const issues = validateEditBatch(
        batchOf([transformCommand({ scale })]),
      )
      expect(issues, JSON.stringify(scale)).toEqual([
        expect.objectContaining({
          code: 'invalid-transform',
          path: 'commands[0].scale.x',
          field: 'scale',
        }),
      ])
    }
    expect(
      validateEditBatch(batchOf([transformCommand({ quarterTurns: 1.5 })])),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-transform',
        path: 'commands[0].quarterTurns',
        field: 'quarterTurns',
      }),
    ])
  })

  it('rejects empty/duplicate/oversized faceIds like project-uv', () => {
    expect(
      validateEditBatch(batchOf([transformCommand({ faceIds: [] })])),
    ).toEqual([
      expect.objectContaining({ code: 'invalid-face-ids' }),
    ])
    expect(
      validateEditBatch(
        batchOf([transformCommand({ faceIds: ['face-a', 'face-a'] })]),
      ),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-face-ids',
        path: 'commands[0].faceIds[1]',
      }),
    ])
    const many = Array.from({ length: 257 }, (_, i) => `face-${i}`)
    expect(
      validateEditBatch(batchOf([transformCommand({ faceIds: many })])),
    ).toEqual([expect.objectContaining({ code: 'invalid-face-ids' })])
  })
})

describe('transform-uv planner', () => {
  it('non-square sheet: scale {1.5, 0.5} about pivot matches formula', () => {
    const start = panelDocument()
    const { session, api } = setup(start)
    const result = api.execute(batchOf([transformCommand()]))
    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: {
        partIds: ['part-panel'],
        faceIds: ['face-a'],
      },
    })
    const expected = ISLAND_UVS.map((uv) =>
      expectedTransform(uv, { x: 31.5, y: 15.5 }, { x: 1.5, y: 0.5 }, 0, { x: 0, y: 0 }),
    )
    expectUvs(session.document, 'face-a', expected)
    // Hand-pinned first corner: px 15.5→7.5, py 7.5→11.5.
    const first = (findFace(session.document, 'face-a') as MappedFace).uvs[0]
    expect(first.u).toBeCloseTo(8 / 64, 12)
    expect(first.v).toBeCloseTo(12 / 32, 12)
  })

  it('four quarter turns (and -1 == 3) rotate CW in screen coords', () => {
    const pivot = { x: 31.5, y: 15.5 }
    for (const turns of [0, 1, 2, 3, -1, 4, 5]) {
      const start = panelDocument()
      const { session, api } = setup(start)
      const result = api.execute(
        batchOf([
          transformCommand({
            scale: { x: 1, y: 1 },
            quarterTurns: turns,
            offsetPx: { x: 0, y: 0 },
          }),
        ]),
      )
      expect(result.ok, `turns=${turns}`).toBe(true)
      const expected = ISLAND_UVS.map((uv) =>
        expectedTransform(uv, pivot, { x: 1, y: 1 }, turns, { x: 0, y: 0 }),
      )
      expectUvs(session.document, 'face-a', expected)
    }
    // CW pin: corner0 offset (-16,-8) rotated once CW → (8,-16).
    const start = panelDocument()
    const { session, api } = setup(start)
    expect(
      api.execute(
        batchOf([
          transformCommand({
            scale: { x: 1, y: 1 },
            quarterTurns: 1,
            offsetPx: { x: 0, y: 0 },
          }),
        ]),
      ).ok,
    ).toBe(true)
    const first = (findFace(session.document, 'face-a') as MappedFace).uvs[0]
    expect(first.u).toBeCloseTo(40 / 64, 12) // px 39.5
    expect(first.v).toBeCloseTo(0, 12) // py -0.5 → v=0 (edge, allowed)
  })

  it('shared-loop seam: agreed UVs stay agreed exactly after transform', () => {
    // face-a and face-b share the x=1 edge with identical corner UVs by
    // construction (same ISLAND_UVS arrays at corners 1,2 / 0,3 differ),
    // so instead build a true shared-edge pair with equal seam UVs:
    const seamUvsLeft: Uv[] = [
      { u: 0.35, v: 0.3 }, { u: 0.5, v: 0.3 }, { u: 0.5, v: 0.7 }, { u: 0.35, v: 0.7 },
    ]
    const seamUvsRight: Uv[] = [
      { u: 0.5, v: 0.3 }, { u: 0.65, v: 0.3 }, { u: 0.65, v: 0.7 }, { u: 0.5, v: 0.7 },
    ]
    const panel = quadPart('part-panel', [
      { faceId: 'face-a', corners: Q(0, 0, 1, 1), uvs: seamUvsLeft },
      { faceId: 'face-b', corners: Q(1, 0, 2, 1), uvs: seamUvsRight },
    ])
    const start = createProject({ parts: [panel], textures: [sheetTexture('sheet-main')] })
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf([
        transformCommand({
          faceIds: ['face-a', 'face-b'],
          scale: { x: 1, y: 1 },
          quarterTurns: 1,
          offsetPx: { x: 0, y: 0 },
        }),
      ]),
    )
    expect(result.ok).toBe(true)
    const a1 = (findFace(session.document, 'face-a') as MappedFace).uvs[1]
    const b0 = (findFace(session.document, 'face-b') as MappedFace).uvs[0]
    const a2 = (findFace(session.document, 'face-a') as MappedFace).uvs[2]
    const b3 = (findFace(session.document, 'face-b') as MappedFace).uvs[3]
    expect(a1).toEqual(b0)
    expect(a2).toEqual(b3)
  })

  it('pixels and texture record untouched; geometry deep-equal', () => {
    const start = panelDocument()
    const textureBefore = start.textures[0]
    const geometryBefore = findPart(start, 'part-panel').mesh.vertices
    const { session, api } = setup(start)
    expect(api.execute(batchOf([transformCommand()])).ok).toBe(true)
    const textureAfter = session.document.textures.find((t) => t.id === 'sheet-main')!
    expect(textureAfter).toBe(textureBefore)
    expect(textureAfter.pixels).toBe(textureBefore.pixels)
    expect(findPart(session.document, 'part-panel').mesh.vertices).toEqual(geometryBefore)
    expect(findPart(session.document, 'part-panel').mesh.faces.map((f) => f.vertexIds)).toEqual(
      findPart(start, 'part-panel').mesh.faces.map((f) => f.vertexIds),
    )
    // Texture id NOT in affected (pixels/reference unchanged).
    const again = api.execute(
      batchOf([
        transformCommand({
          scale: { x: 1, y: 1 },
          offsetPx: { x: 1, y: 0 },
        }),
      ], 1),
    )
    expect(again).toMatchObject({
      affected: { partIds: ['part-panel'], faceIds: ['face-a'] },
    })
    expect((again as { affected: { textureIds?: string[] } }).affected.textureIds).toBeUndefined()
  })

  it('mixed refusals: solid face, atlas-slot face, two sheets', () => {
    const start = panelDocument()
    const { session, api } = setup(start)
    expectIssue(
      api.execute(
        batchOf([transformCommand({ faceIds: ['face-a', 'face-solid'] })]),
      ),
      'mismatched-sheet',
      'commands[0].faceIds[1]',
      'faceIds',
    )
    expect(session.document).toBe(start)

    // Atlas-slot mapped face (face-b starts solid here, then allocate).
    const solidB = quadPart('part-panel', [
      { faceId: 'face-a', corners: Q(0, 0, 1, 1), uvs: ISLAND_UVS },
      { faceId: 'face-b', corners: Q(1, 0, 2, 1) },
    ])
    const atlasDoc = allocateUv(
      createProject({ parts: [solidB], textures: [sheetTexture('sheet-main')] }),
      'part-panel',
      ['face-b'],
    ).document
    const atlasSetup = setup(atlasDoc)
    // face-b is now atlas-mapped; face-a still on sheet-main → mismatched at [1]... sheet derived from face-a, atlas face differs.
    expectIssue(
      atlasSetup.api.execute(batchOf([transformCommand({ faceIds: ['face-a', 'face-b'] })])),
      'mismatched-sheet',
      'commands[0].faceIds[1]',
      'faceIds',
    )
    expect(atlasSetup.session.document).toBe(atlasDoc)

    // Two different sheets.
    const panel = quadPart('part-panel', [
      { faceId: 'face-a', corners: Q(0, 0, 1, 1), uvs: ISLAND_UVS },
      {
        faceId: 'face-b',
        corners: Q(1, 0, 2, 1),
        uvs: ISLAND_UVS,
        textureId: 'sheet-other',
      },
    ])
    const twoSheets = createProject({
      parts: [panel],
      textures: [sheetTexture('sheet-main'), sheetTexture('sheet-other')],
    })
    const twoSetup = setup(twoSheets)
    expectIssue(
      twoSetup.api.execute(
        batchOf([transformCommand({ faceIds: ['face-a', 'face-b'] })]),
      ),
      'mismatched-sheet',
      'commands[0].faceIds[1]',
      'faceIds',
    )
    expect(twoSetup.session.document).toBe(twoSheets)
  })

  it('overlapping islands allowed: transform onto neighbour region succeeds', () => {
    const start = panelDocument()
    const { session, api } = setup(start)
    // face-a/face-b already share the identical UV region (full overlap);
    // a further shift keeps them overlapping.
    const result = api.execute(
      batchOf([transformCommand({ scale: { x: 1, y: 1 }, offsetPx: { x: 4, y: 0 } })]),
    )
    expect(result.ok).toBe(true)
    const shifted = api.execute(
      batchOf([transformCommand({ scale: { x: 1, y: 1 }, offsetPx: { x: 4, y: 0 } })], 1),
    )
    expect(shifted.ok).toBe(true)
    // Pixels still the original sheet bytes.
    expect(session.document.textures[0].pixels).toBe(start.textures[0].pixels)
  })

  it('bounds: pushing one face out rejects naming only the offender', () => {
    const panel = quadPart('part-panel', [
      {
        faceId: 'face-near',
        corners: Q(0, 0, 1, 1),
        uvs: [
          { u: 0.4, v: 0.4 }, { u: 0.6, v: 0.4 }, { u: 0.6, v: 0.6 }, { u: 0.4, v: 0.6 },
        ],
      },
      {
        faceId: 'face-far',
        corners: Q(1, 0, 2, 1),
        uvs: [
          { u: 0.8, v: 0.4 }, { u: 0.98, v: 0.4 }, { u: 0.98, v: 0.6 }, { u: 0.8, v: 0.6 },
        ],
      },
    ])
    const start = createProject({
      parts: [panel],
      textures: [sheetTexture('sheet-main')],
    })
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf([
        transformCommand({
          faceIds: ['face-near', 'face-far'],
          scale: { x: 1, y: 1 },
          offsetPx: { x: 8, y: 0 },
        }),
      ]),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.issues[0].code).toBe('uv-out-of-bounds')
    expect(result.issues[0].message).toContain('face-far')
    expect(result.issues[0].message).not.toContain('face-near')
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('pre-existing OOB: unselected untouched; selected brought back in succeeds', () => {
    const oobUvs: Uv[] = [
      { u: 1.2, v: 0.25 }, { u: 1.8, v: 0.25 }, { u: 1.8, v: 0.75 }, { u: 1.2, v: 0.75 },
    ]
    const panel = quadPart('part-panel', [
      { faceId: 'face-a', corners: Q(0, 0, 1, 1), uvs: ISLAND_UVS },
      { faceId: 'face-oob', corners: Q(1, 0, 2, 1), uvs: oobUvs },
    ])
    const start = createProject({
      parts: [panel],
      textures: [sheetTexture('sheet-main')],
    })
    const oobBefore = findFace(start, 'face-oob')
    const { session, api } = setup(start)

    // Transform only face-a: OOB sharer untouched, still readable values.
    expect(api.execute(batchOf([transformCommand()])).ok).toBe(true)
    expect(findFace(session.document, 'face-oob')).toEqual(oobBefore)

    // Transform the OOB face back into range (scale 0.5 about centre 32,16
    // sends u 1.2→px76.3→54.2/64≈0.85, u 1.8→115→73.5/64>1 still out) —
    // scale 0.25: px→(76.3-32)*.25+32=43.1 ✓, (114.7-32)*.25+32=52.7 ✓.
    const fixed = api.execute(
      batchOf(
        [
          transformCommand({
            faceIds: ['face-oob'],
            scale: { x: 0.25, y: 1 },
            offsetPx: { x: 0, y: 0 },
          }),
        ],
        1,
      ),
    )
    expect(fixed.ok).toBe(true)
    for (const uv of (findFace(session.document, 'face-oob') as MappedFace).uvs) {
      expect(uv.u).toBeGreaterThanOrEqual(0)
      expect(uv.u).toBeLessThanOrEqual(1)
    }
  })

  it('stale, foreign, locked rejects', () => {
    const start = panelDocument()
    const other = quadPart('part-other', [
      { faceId: 'face-other', corners: Q(5, 5, 6, 6), uvs: ISLAND_UVS },
    ])
    const doc = createProject({
      parts: [...start.parts, other],
      textures: start.textures,
    })
    const { session, api } = setup(doc)
    expectIssue(
      api.execute(batchOf([transformCommand({ faceIds: ['face-nope'] })])),
      'unknown-face',
      'commands[0].faceIds[0]',
      'faceIds',
    )
    expectIssue(
      api.execute(
        batchOf([transformCommand({ faceIds: ['face-a', 'face-other'] })]),
      ),
      'unknown-face',
      'commands[0].faceIds[1]',
      'faceIds',
      'is not on part "part-panel"',
    )
    expect(session.document).toBe(doc)

    const locked = setup(doc, ['part-panel'])
    expectIssue(
      locked.api.execute(batchOf([transformCommand()])),
      'part-locked',
      'commands[0].partId',
      'partId',
    )
    expect(locked.session.document).toBe(doc)
  })

  it('live link: success ends link via observe; failure leaves it intact', () => {
    const start = panelDocument()
    const { session, api } = setup(start)
    let doc = session.document
    const coordinator: AsepriteCoordinator = createAsepriteCoordinator({
      getDocument: () => doc,
      getGeneration: () => 0,
      commit: (next) => session.apply(() => next),
    })
    const sheet = doc.textures.find((t) => t.id === 'sheet-main')!
    coordinator.link(createAsepriteLinkTarget(doc, sheet, 0))
    expect(coordinator.observe()).toBeNull()

    const failed = api.execute(
      batchOf([transformCommand({ faceIds: ['face-solid'] })]),
    )
    expect(failed.ok).toBe(false)
    doc = session.document
    expect(coordinator.observe()).toBeNull()
    expect(coordinator.target).not.toBeNull()

    expect(api.execute(batchOf([transformCommand()])).ok).toBe(true)
    doc = session.document
    expect(coordinator.observe()).toEqual({
      status: 'disconnected',
      reason: 'uv-changed',
    })
  })

  it('rollback of subsequent failure; undo/redo deep-equal', () => {
    const start = panelDocument()
    const { session, api } = setup(start)
    const failed = api.execute(
      batchOf([
        transformCommand(),
        {
          type: 'transform-part',
          partId: 'part-missing',
          position: { x: 1, y: 0, z: 0 },
        },
      ]),
    )
    expect(failed.ok).toBe(false)
    expect(session.document).toBe(start)

    expect(api.execute(batchOf([transformCommand()])).ok).toBe(true)
    const applied = session.document
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo()).toBe(true)
    expect(session.document).toEqual(applied)
  })

  it('executeAsync parity', async () => {
    const start = panelDocument()
    const { session, api } = setup(start)
    const result = await api.executeAsync(batchOf([transformCommand()]))
    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: { partIds: ['part-panel'], faceIds: ['face-a'] },
    })
    expect(session.document.textures[0]).toBe(start.textures[0])
  })

  it('demo: door island scale+rotate+offset; geometry and pixels unchanged', () => {
    const doorUvs: Uv[] = [
      { u: 0.4, v: 0.4 }, { u: 0.6, v: 0.4 }, { u: 0.6, v: 0.6 }, { u: 0.4, v: 0.6 },
    ]
    const panel = quadPart('part-panel', [
      {
        faceId: 'door-a',
        corners: [
          { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 0, z: 1 }, { x: 0, y: 0, z: 1 },
        ],
        uvs: doorUvs,
      },
      {
        faceId: 'door-b',
        corners: [
          { x: 1, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }, { x: 2, y: 0, z: 1 }, { x: 1, y: 0, z: 1 },
        ],
        uvs: doorUvs.map((uv) => ({ ...uv })),
      },
    ])
    const start = createProject({ parts: [panel], textures: [sheetTexture('sheet-main')] })
    const geometryBefore = findPart(start, 'part-panel').mesh.vertices
    const { session, api } = setup(start)

    const result = api.execute(
      batchOf([
        transformCommand({
          faceIds: ['door-a', 'door-b'],
          pivotPx: { x: 31.5, y: 15.5 },
          scale: { x: 1.5, y: 1.5 },
          quarterTurns: 1,
          offsetPx: { x: 2, y: -1 },
        }),
      ]),
    )
    expect(result.ok).toBe(true)
    expect(result).toMatchObject({
      affected: { partIds: ['part-panel'], faceIds: ['door-a', 'door-b'] },
    })

    const expected = doorUvs.map((uv) =>
      expectedTransform(uv, { x: 31.5, y: 15.5 }, { x: 1.5, y: 1.5 }, 1, { x: 2, y: -1 }),
    )
    expectUvs(session.document, 'door-a', expected)
    expectUvs(session.document, 'door-b', expected)
    // Geometry never moved and pixels never touched.
    expect(findPart(session.document, 'part-panel').mesh.vertices).toEqual(geometryBefore)
    expect(session.document.textures[0].pixels).toBe(start.textures[0].pixels)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })
})
