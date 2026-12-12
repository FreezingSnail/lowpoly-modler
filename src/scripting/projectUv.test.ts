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

function sheetTexture(id = 'sheet-main'): TextureRecord {
  const width = 1024
  const height = 512
  const pixels = new Uint8Array(width * height * 4)
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 200
    pixels[i + 1] = 210
    pixels[i + 2] = 220
    pixels[i + 3] = 255
  }
  return {
    id,
    ownerPartId: 'part-panel',
    width,
    height,
    pixels,
    kind: 'imported',
    source: {
      name: 'Main Sheet',
      uri: null,
      mimeType: 'image/png',
      width,
      height,
      wrap: 'clamp',
    },
  }
}

function quadPart(
  id: string,
  quads: Array<{ faceId: string; corners: Pt[] }>,
  mappedToSheet = false,
): PartRecord {
  const vertices: Array<{ id: string; position: Pt }> = []
  const seen = new Map<string, { id: string; position: Pt }>()
  const faces = quads.map((quad) => {
    const vertexIds = quad.corners.map((corner, index) => {
      const key = `${corner.x},${corner.y},${corner.z}`
      const existing = seen.get(key)
      if (existing !== undefined) return existing.id
      const vertexId = `${id}-v${vertices.length}`
      seen.set(key, { id: vertexId, position: corner })
      vertices.push({ id: vertexId, position: corner })
      void index
      return vertexId
    })
    return {
      id: quad.faceId,
      vertexIds,
      baseColor: [120, 130, 140, 255] as const,
      textureId: null,
      slot: null,
      uvs: null,
    }
  })
  const part = createPart({
    id,
    name: id,
    transform: createIdentityTransform(),
    mesh: { vertices, faces: faces as never },
  })
  if (!mappedToSheet) return part
  return {
    ...part,
    mesh: {
      ...part.mesh,
      faces: part.mesh.faces.map((face, index) =>
        index === 0
          ? {
              id: face.id,
              vertexIds: [...face.vertexIds],
              baseColor: face.baseColor,
              textureId: 'sheet-main',
              slot: 0,
              uvs: face.vertexIds.map(() => ({ u: 0.25, v: 0.25 })),
            }
          : face,
      ),
    },
  }
}

const Q = (x0: number, y0: number, x1: number, y1: number, z = 0): Pt[] => [
  { x: x0, y: y0, z },
  { x: x1, y: y0, z },
  { x: x1, y: y1, z },
  { x: x0, y: y1, z },
]

function twoQuadDocument(): ProjectDocument {
  const panel = quadPart('part-panel', [
    { faceId: 'face-left', corners: Q(0, 0, 1, 1) },
    { faceId: 'face-right', corners: Q(1, 0, 2, 1) },
  ])
  return createProject({
    id: 'project-two',
    name: 'Two quads',
    parts: [panel],
    textures: [sheetTexture()],
  })
}

function projectCommand(overrides: Record<string, unknown> = {}) {
  return {
    type: 'project-uv',
    partId: 'part-panel',
    faceIds: ['face-left', 'face-right'],
    textureId: 'sheet-main',
    plane: 'XY',
    rect: { x: 0, y: 0, width: 1024, height: 512 },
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

/** Independent formula from the documented mapping rule (plane XY). */
function expectedUv(
  p: Pt,
  min: Pt,
  extent: Pt,
  rect: { x: number; y: number; width: number; height: number },
  texW: number,
  texH: number,
  flipU = false,
  flipV = false,
): { u: number; v: number } {
  let normU = (p.x - min.x) / extent.x
  const normV = (p.y - min.y) / extent.y
  if (flipU) normU = 1 - normU
  const px = rect.x + normU * (rect.width - 1) + 0.5
  const py = rect.y + (flipV ? normV : 1 - normV) * (rect.height - 1) + 0.5
  return { u: px / texW, v: py / texH }
}

function uvAt(document: ProjectDocument, faceId: string, cornerIndex: number) {
  return (findFace(document, faceId) as MappedFace).uvs[cornerIndex]
}

describe('project-uv DSL validation', () => {
  it('accepts the demo shape and flips', () => {
    expect(validateEditBatch(batchOf([projectCommand()]))).toEqual([])
    expect(
      validateEditBatch(
        batchOf([projectCommand({ flipU: true, flipV: true })]),
      ),
    ).toEqual([])
  })

  it('rejects bad plane, empty/oversized/duplicate faceIds and bad rect', () => {
    expect(
      validateEditBatch(batchOf([projectCommand({ plane: 'YZ' })])),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-plane',
        path: 'commands[0].plane',
        field: 'plane',
      }),
    ])
    expect(
      validateEditBatch(batchOf([projectCommand({ faceIds: [] })])),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-face-ids',
        path: 'commands[0].faceIds',
        field: 'faceIds',
      }),
    ])
    const many = Array.from({ length: 257 }, (_, i) => `face-${i}`)
    expect(
      validateEditBatch(batchOf([projectCommand({ faceIds: many })])),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-face-ids',
        path: 'commands[0].faceIds',
        field: 'faceIds',
      }),
    ])
    expect(
      validateEditBatch(
        batchOf([projectCommand({ faceIds: ['face-left', 'face-left'] })]),
      ),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-face-ids',
        path: 'commands[0].faceIds[1]',
        field: 'faceIds',
      }),
    ])
    expect(
      validateEditBatch(
        batchOf([
          projectCommand({ rect: { x: -1, y: 0, width: 10, height: 10 } }),
        ]),
      ),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-paint-region',
        path: 'commands[0].rect.x',
        field: 'rect',
      }),
    ])
    expect(
      validateEditBatch(
        batchOf([
          projectCommand({ rect: { x: 0, y: 0, width: 0, height: 10 } }),
        ]),
      ),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-paint-region',
        path: 'commands[0].rect.width',
        field: 'rect',
      }),
    ])
  })
})

describe('project-uv planner', () => {
  it('two coplanar quads: shared-edge UV agreement and exact formula values', () => {
    const start = twoQuadDocument()
    const pixelsBefore = start.textures[0].pixels
    const { session, api } = setup(start)

    const result = api.execute(batchOf([projectCommand()]))
    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: {
        partIds: ['part-panel'],
        faceIds: ['face-left', 'face-right'],
        textureIds: ['sheet-main'],
      },
    })

    // Shared edge vertices (x=1): left face corners 1,2 == right face 0,3.
    const sharedA = uvAt(session.document, 'face-left', 1)
    const sharedB = uvAt(session.document, 'face-right', 0)
    const sharedC = uvAt(session.document, 'face-left', 2)
    const sharedD = uvAt(session.document, 'face-right', 3)
    expect(Math.abs(sharedA.u - sharedB.u)).toBeLessThanOrEqual(1e-6)
    expect(Math.abs(sharedA.v - sharedB.v)).toBeLessThanOrEqual(1e-6)
    expect(Math.abs(sharedC.u - sharedD.u)).toBeLessThanOrEqual(1e-6)
    expect(Math.abs(sharedC.v - sharedD.v)).toBeLessThanOrEqual(1e-6)

    // Exact values: AABB x[0,2] y[0,1]; rect full sheet 1024x512.
    const min = { x: 0, y: 0, z: 0 }
    const extent = { x: 2, y: 1, z: 0 }
    const rect = { x: 0, y: 0, width: 1024, height: 512 }
    const cornersLeft = Q(0, 0, 1, 1)
    cornersLeft.forEach((corner, i) => {
      const expected = expectedUv(corner, min, extent, rect, 1024, 512)
      const actual = uvAt(session.document, 'face-left', i)
      expect(actual.u).toBeCloseTo(expected.u, 12)
      expect(actual.v).toBeCloseTo(expected.v, 12)
    })

    // Pixels untouched (same buffer reference and bytes).
    const sheet = session.document.textures.find((t) => t.id === 'sheet-main')!
    expect(sheet.pixels).toBe(pixelsBefore)
    expect(sheet).toBe(start.textures[0])

    // Faces now arbitrary-mapped on the sheet.
    const face = findFace(session.document, 'face-left') as MappedFace
    expect(face.textureId).toBe('sheet-main')
    expect(face.slot).toBe(0)
    expect(face.baseColor).toEqual([120, 130, 140, 255])
  })

  it('angled panel (45° about X): XY and XZ planes match independent formula', () => {
    const tilted = quadPart('part-panel', [
      {
        faceId: 'face-tilt',
        corners: [
          { x: 0, y: 0, z: 0 },
          { x: 2, y: 0, z: 0 },
          { x: 2, y: 1, z: 1 },
          { x: 0, y: 1, z: 1 },
        ],
      },
    ])
    const start = createProject({
      parts: [tilted],
      textures: [sheetTexture()],
    })
    const { session, api } = setup(start)
    expect(
      api.execute(
        batchOf([projectCommand({ faceIds: ['face-tilt'], plane: 'XZ' })]),
      ).ok,
    ).toBe(true)
    // XZ: u=x in [0,2], vcoord=z in [0,1]; positive v up → z=1 at top (small py).
    const corners = [
      { x: 0, y: 0, z: 0 },
      { x: 2, y: 0, z: 0 },
      { x: 2, y: 1, z: 1 },
      { x: 0, y: 1, z: 1 },
    ]
    corners.forEach((corner, i) => {
      const normU = corner.x / 2
      const normV = corner.z / 1
      const expected = {
        u: (normU * 1023 + 0.5) / 1024,
        v: ((1 - normV) * 511 + 0.5) / 512,
      }
      const actual = uvAt(session.document, 'face-tilt', i)
      expect(actual.u).toBeCloseTo(expected.u, 12)
      expect(actual.v).toBeCloseTo(expected.v, 12)
    })
  })

  it('flipU and flipV each mirror their axis (asymmetric L arrangement)', () => {
    const mk = () => {
      const panel = quadPart('part-panel', [
        { faceId: 'face-a', corners: Q(0, 0, 2, 1) },
        { faceId: 'face-b', corners: Q(0, 1, 1, 3) },
      ])
      return createProject({
        parts: [panel],
        textures: [sheetTexture()],
      })
    }
    const rect = { x: 10, y: 20, width: 100, height: 50 }
    const run = (extra: object) => {
      const { session, api } = setup(mk())
      const result = api.execute(
        batchOf([
          projectCommand({
            faceIds: ['face-a', 'face-b'],
            rect,
            ...extra,
          }),
        ]),
      )
      expect(result.ok).toBe(true)
      return session.document
    }
    // AABB x[0,2] y[0,3]. Corner (0,0) of face-a:
    const plain = run({})
    const base = uvAt(plain, 'face-a', 0)
    expect(base.u).toBeCloseTo((10 + 0.5) / 1024, 12)
    expect(base.v).toBeCloseTo((20 + 49 + 0.5) / 512, 12)

    const flippedU = run({ flipU: true })
    const fu = uvAt(flippedU, 'face-a', 0)
    expect(fu.u).toBeCloseTo((10 + 99 + 0.5) / 1024, 12)
    expect(fu.v).toBeCloseTo(base.v, 12)

    const flippedV = run({ flipV: true })
    const fv = uvAt(flippedV, 'face-a', 0)
    expect(fv.v).toBeCloseTo((20 + 0.5) / 512, 12)
    expect(fv.u).toBeCloseTo(base.u, 12)

    // All UVs stay inside the rect's texel-centre bounds.
    for (const doc of [plain, flippedU, flippedV]) {
      for (const faceId of ['face-a', 'face-b']) {
        for (const uv of (findFace(doc, faceId) as MappedFace).uvs) {
          expect(uv.u * 1024).toBeGreaterThanOrEqual(10)
          expect(uv.u * 1024).toBeLessThanOrEqual(10 + 99 + 1)
          expect(uv.v * 512).toBeGreaterThanOrEqual(20)
          expect(uv.v * 512).toBeLessThanOrEqual(20 + 49 + 1)
        }
      }
    }
  })

  it('rect out of texture bounds rejects with the document untouched', () => {
    const start = twoQuadDocument()
    const { session, api } = setup(start)
    expectIssue(
      api.execute(
        batchOf([
          projectCommand({
            rect: { x: 1000, y: 0, width: 100, height: 10 },
          }),
        ]),
      ),
      'invalid-paint-region',
      'commands[0].rect',
      'rect',
    )
    expect(session.document).toBe(start)
  })

  it('mismatched sheets: other-texture face, atlas-slot face, atlas target', () => {
    const start = twoQuadDocument()
    const { session } = setup(start)
    // Face mapped to a DIFFERENT texture than the target.
    const otherSheet = sheetTexture('sheet-other')
    otherSheet.ownerPartId = 'part-panel'
    const docOther = createProject({
      parts: [findPart(start, 'part-panel')],
      textures: [sheetTexture(), otherSheet],
    })
    // Manually map face-left onto sheet-other (arbitrary shape, wrong sheet).
    const left = findFace(docOther, 'face-left') as never as Record<string, unknown>
    void left
    const remapped: ProjectDocument = {
      ...docOther,
      parts: docOther.parts.map((part) => ({
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face) =>
            face.id === 'face-left'
              ? {
                  id: face.id,
                  vertexIds: [...face.vertexIds],
                  baseColor: face.baseColor,
                  textureId: 'sheet-other',
                  slot: 0,
                  uvs: face.vertexIds.map(() => ({ u: 0.5, v: 0.5 })),
                }
              : face,
          ),
        },
      })),
    }
    const otherSetup = setup(remapped)
    expectIssue(
      otherSetup.api.execute(batchOf([projectCommand()])),
      'mismatched-sheet',
      'commands[0].faceIds[0]',
      'faceIds',
    )
    expect(otherSetup.session.document).toBe(remapped)

    // Atlas-slot mapped face on the part (target is the sheet): mismatched.
    const atlasDoc = allocateUv(twoQuadDocument(), 'part-panel', ['face-left']).document
    const atlasSetup = setup(atlasDoc)
    expectIssue(
      atlasSetup.api.execute(batchOf([projectCommand()])),
      'mismatched-sheet',
      'commands[0].faceIds[0]',
      'faceIds',
    )
    expect(atlasSetup.session.document).toBe(atlasDoc)

    // Atlas page as TARGET texture: distinct reject.
    const atlasId = atlasDoc.textures.find((t) => t.id !== 'sheet-main')!.id
    const freshSetup = setup(twoQuadDocument())
    expectIssue(
      freshSetup.api.execute(
        batchOf([projectCommand({ textureId: atlasId })]),
      ),
      'missing-texture',
      'commands[0].textureId',
      'textureId',
    )
    const atlasTargetSetup = setup(atlasDoc)
    expectIssue(
      atlasTargetSetup.api.execute(
        batchOf([
          projectCommand({
            textureId: atlasId,
            faceIds: ['face-right'],
          }),
        ]),
      ),
      'atlas-texture-target',
      'commands[0].textureId',
      'textureId',
    )
    expect(session.document).toBe(start)
  })

  it('collapsed face (edge-on for the plane) rejects naming the face', () => {
    // Quad in XZ plane (y constant): XY projection has zero V extent.
    const panel = quadPart('part-panel', [
      {
        faceId: 'face-edge',
        corners: [
          { x: 0, y: 1, z: 0 },
          { x: 2, y: 1, z: 0 },
          { x: 2, y: 1, z: 2 },
          { x: 0, y: 1, z: 2 },
        ],
      },
    ])
    const start = createProject({
      parts: [panel],
      textures: [sheetTexture()],
    })
    const { session, api } = setup(start)
    expectIssue(
      api.execute(
        batchOf([projectCommand({ faceIds: ['face-edge'], plane: 'XY' })]),
      ),
      'collapsed-face',
      'commands[0].faceIds[0]',
      'faceIds',
      'face-edge',
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('stale, foreign, unknown texture and locked part rejects', () => {
    const start = twoQuadDocument()
    const other = quadPart('part-other', [
      { faceId: 'face-other', corners: Q(5, 5, 6, 6) },
    ])
    const doc = createProject({
      parts: [...start.parts, other],
      textures: start.textures,
    })
    const { session, api } = setup(doc)

    expectIssue(
      api.execute(
        batchOf([projectCommand({ textureId: 'sheet-missing' })]),
      ),
      'missing-texture',
      'commands[0].textureId',
      'textureId',
    )
    expectIssue(
      api.execute(
        batchOf([projectCommand({ faceIds: ['face-left', 'face-nope'] })]),
      ),
      'unknown-face',
      'commands[0].faceIds[1]',
      'faceIds',
    )
    expectIssue(
      api.execute(
        batchOf([
          projectCommand({ faceIds: ['face-left', 'face-other'] }),
        ]),
      ),
      'unknown-face',
      'commands[0].faceIds[1]',
      'faceIds',
      'is not on part "part-panel"',
    )
    expect(session.document).toBe(doc)

    const locked = setup(doc, ['part-panel'])
    expectIssue(
      locked.api.execute(batchOf([projectCommand()])),
      'part-locked',
      'commands[0].partId',
      'partId',
    )
    expect(locked.session.document).toBe(doc)
  })

  it('locked sharer on another part is untouched; affected texture only when newly mapped', () => {
    // part-panel face-left already on sheet-main (slot 0 arbitrary);
    // part-other (locked) also references the sheet and must not change.
    const panel = quadPart(
      'part-panel',
      [
        { faceId: 'face-left', corners: Q(0, 0, 1, 1) },
        { faceId: 'face-right', corners: Q(1, 0, 2, 1) },
      ],
      true,
    )
    const otherQuad = quadPart('part-other', [
      { faceId: 'face-other', corners: Q(5, 5, 6, 6) },
    ])
    const otherMapped: PartRecord = {
      ...otherQuad,
      mesh: {
        ...otherQuad.mesh,
        faces: otherQuad.mesh.faces.map((face) => ({
          id: face.id,
          vertexIds: [...face.vertexIds],
          baseColor: face.baseColor,
          textureId: 'sheet-main',
          slot: 0,
          uvs: face.vertexIds.map(() => ({ u: 0.1, v: 0.2 })),
        })),
      },
    }
    const start = createProject({
      parts: [panel, otherMapped],
      textures: [sheetTexture()],
    })
    const sharerBefore = findFace(start, 'face-other')
    const { session, api } = setup(start, ['part-other'])

    // Re-project both panel faces: face-left is same-sheet (eligible),
    // face-right is solid→mapped, so texture IS reported.
    const result = api.execute(batchOf([projectCommand()]))
    expect(result).toMatchObject({
      ok: true,
      affected: {
        partIds: ['part-panel'],
        faceIds: ['face-left', 'face-right'],
        textureIds: ['sheet-main'],
      },
    })
    expect(findFace(session.document, 'face-other')).toEqual(sharerBefore)

    // Second projection of already-mapped same-sheet faces: no texture id.
    const again = api.execute(
      batchOf(
        [projectCommand({ rect: { x: 0, y: 0, width: 512, height: 256 } })],
        1,
      ),
    )
    expect(again).toEqual({
      ok: true,
      revision: 2,
      label: null,
      affected: {
        partIds: ['part-panel'],
        faceIds: ['face-left', 'face-right'],
      },
    })
  })

  it('live link: successful reproject ends the link via observe; failure leaves it intact', () => {
    const start = twoQuadDocument()
    const { session, api } = setup(start)
    // Create + project the sheet once so both faces reference it arbitrarily.
    expect(api.execute(batchOf([projectCommand()])).ok).toBe(true)

    let doc = session.document
    const coordinator: AsepriteCoordinator = createAsepriteCoordinator({
      getDocument: () => doc,
      getGeneration: () => 0,
      commit: (next) => session.apply(() => next),
    })
    const sheet = doc.textures.find((t) => t.id === 'sheet-main')!
    coordinator.link(createAsepriteLinkTarget(doc, sheet, 0))
    expect(coordinator.target).not.toBeNull()
    expect(coordinator.observe()).toBeNull()

    // Failed batch (foreign face): signature unchanged → link intact.
    const failed = api.execute(
      batchOf([projectCommand({ faceIds: ['face-nope'] })], 1),
    )
    expect(failed.ok).toBe(false)
    doc = session.document
    expect(coordinator.observe()).toBeNull()
    expect(coordinator.target).not.toBeNull()
    expect(coordinator.pausedReason).toBeNull()

    // Successful reproject changes the UV signature → observe ends the link.
    const ok = api.execute(
      batchOf(
        [projectCommand({ rect: { x: 0, y: 0, width: 512, height: 256 } })],
        1,
      ),
    )
    expect(ok.ok).toBe(true)
    doc = session.document
    expect(coordinator.observe()).toEqual({
      status: 'disconnected',
      reason: 'uv-changed',
    })
  })

  it('rollback of a subsequent failure and undo/redo deep-equal', () => {
    const start = twoQuadDocument()
    const { session, api } = setup(start)

    const failed = api.execute(
      batchOf([
        projectCommand(),
        {
          type: 'transform-part',
          partId: 'part-missing',
          position: { x: 1, y: 0, z: 0 },
        },
      ]),
    )
    expect(failed.ok).toBe(false)
    expect(session.document).toBe(start)

    expect(api.execute(batchOf([projectCommand()])).ok).toBe(true)
    const applied = session.document
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo()).toBe(true)
    expect(session.document).toEqual(applied)
    // Texture record still the exact same object after redo.
    expect(session.document.textures[0]).toBe(applied.textures[0])
  })

  it('executeAsync parity', async () => {
    const start = twoQuadDocument()
    const { session, api } = setup(start)
    const result = await api.executeAsync(batchOf([projectCommand()]))
    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: {
        partIds: ['part-panel'],
        faceIds: ['face-left', 'face-right'],
        textureIds: ['sheet-main'],
      },
    })
    expect(
      (findFace(session.document, 'face-left') as MappedFace).textureId,
    ).toBe('sheet-main')
  })

  it('demo: three panels, continuous stripe across shared seams', () => {
    const panel = quadPart('part-panel', [
      { faceId: 'face-0', corners: Q(0, 0, 1, 1) },
      { faceId: 'face-1', corners: Q(1, 0, 2, 1) },
      { faceId: 'face-2', corners: Q(2, 0, 3, 1) },
    ])
    const start = createProject({
      parts: [panel],
      textures: [sheetTexture()],
    })
    const { session, api } = setup(start)

    const projected = api.execute(
      batchOf([
        projectCommand({
          faceIds: ['face-0', 'face-1', 'face-2'],
          rect: { x: 0, y: 0, width: 768, height: 256 },
        }),
      ]),
    )
    expect(projected.ok).toBe(true)

    // Seam corners agree exactly (shared vertices, one AABB).
    const seam = (a: string, ai: number, b: string, bi: number) => {
      const ua = uvAt(session.document, a, ai)
      const ub = uvAt(session.document, b, bi)
      expect(Math.abs(ua.u - ub.u)).toBeLessThanOrEqual(1e-6)
      expect(Math.abs(ua.v - ub.v)).toBeLessThanOrEqual(1e-6)
      return ua
    }
    const seam1 = seam('face-0', 1, 'face-1', 0)
    const seam2 = seam('face-1', 1, 'face-2', 0)
    const seam1Px = Math.round(seam1.u * 1024)
    const seam2Px = Math.round(seam2.u * 1024)

    // One continuous horizontal stripe drawn in image space across the
    // middle face, extending to both seam edges.
    const midRow = 128
    const drawn = api.execute(
      batchOf(
        [
          {
            type: 'draw-face-shape',
            faceId: 'face-1',
            kind: 'line',
            space: 'image',
            start: { x: seam1Px, y: midRow },
            end: { x: seam1Px + 512, y: midRow },
            color: [255, 0, 0, 255],
          },
        ],
        1,
      ),
    )
    expect(drawn.ok).toBe(true)

    const sheet = session.document.textures.find((t) => t.id === 'sheet-main')!
    const px = (x: number, y: number) => {
      const o = (y * 1024 + x) * 4
      return [sheet.pixels[o], sheet.pixels[o + 1], sheet.pixels[o + 2], sheet.pixels[o + 3]]
    }
    // Stripe texels inside the middle panel, adjacent to both seams.
    expect(px(seam1Px + 2, midRow)).toEqual([255, 0, 0, 255])
    expect(px(seam2Px - 2, midRow)).toEqual([255, 0, 0, 255])
    expect(px(seam2Px + 2, midRow)).toEqual([200, 210, 220, 255])
    // The seam column itself belongs to the shared edge; the pixel just
    // left of it (first panel's region) was not painted by this face's
    // line (clipped to face-1), proving clip + continuity geometry.
    expect(px(seam1Px - 2, midRow)).toEqual([200, 210, 220, 255])
    // Rows away from the stripe stay background across all panels.
    expect(px(seam1Px + 100, midRow - 40)).toEqual([200, 210, 220, 255])
  })
})
