import { describe, expect, it } from 'vitest'
import {
  createIdentityTransform,
  createProject,
  findLayoutViolations,
  sheetLayoutDigest,
  type ProjectDocument,
  type TextureRecord,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { packTextureSheet } from '../paint/packTextureSheet'
import { setSheetLayoutDocument, SheetOpError } from '../paint/sheetOps'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { validateEditBatch, type EditBatchResult } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'
import { sheetPanelAvailability } from '../ui/sheetPanelModel'

function sheetTexture(id = 'sheet-main', owner = 'part-panel'): TextureRecord {
  const pixels = new Uint8Array(1024 * 512 * 4)
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 200
    pixels[i + 1] = 210
    pixels[i + 2] = 220
    pixels[i + 3] = 255
  }
  return {
    id,
    ownerPartId: owner,
    width: 1024,
    height: 512,
    pixels,
    kind: 'imported',
    source: {
      name: 'Main Sheet',
      uri: null,
      mimeType: 'image/png',
      width: 1024,
      height: 512,
      wrap: 'clamp',
    },
  }
}

function boxPart(id: string) {
  return createPrimitivePart({
    id,
    name: id,
    kind: 'box',
    transform: createIdentityTransform(),
  })
}

function mappedFace(
  face: ReturnType<typeof boxPart>['mesh']['faces'][number],
  textureId: string,
  uvs: Array<{ u: number; v: number }>,
) {
  return {
    id: face.id,
    vertexIds: [...face.vertexIds],
    baseColor: face.baseColor,
    textureId,
    slot: 0,
    uvs,
  }
}

const FRONT_UVS = [
  { u: 0.1, v: 0.1 },
  { u: 0.4, v: 0.1 },
  { u: 0.4, v: 0.4 },
  { u: 0.1, v: 0.4 },
]
const BACK_UVS = [
  { u: 0.5, v: 0.1 },
  { u: 0.8, v: 0.1 },
  { u: 0.8, v: 0.4 },
  { u: 0.5, v: 0.4 },
]

/** Panel with front+back arbitrarily on sheet-main; other part shares it too. */
function sheetedDocument(): ProjectDocument {
  const panel = boxPart('part-panel')
  const other = boxPart('part-other')
  const withSheet = (part: ReturnType<typeof boxPart>, mapping: Record<string, Array<{ u: number; v: number }>>) => ({
    ...part,
    mesh: {
      ...part.mesh,
      faces: part.mesh.faces.map((face) =>
        mapping[face.id] !== undefined
          ? mappedFace(face, 'sheet-main', mapping[face.id])
          : face,
      ),
    },
  })
  return createProject({
    parts: [
      withSheet(panel, {
        'part-panel-face-front': FRONT_UVS,
        'part-panel-face-back': BACK_UVS,
      }),
      withSheet(other, { 'part-other-face-front': FRONT_UVS }),
    ],
    textures: [sheetTexture()],
  })
}

const SIX_REGIONS = [
  { name: 'front', x: 0, y: 0, width: 100, height: 80 },
  { name: 'back', x: 120, y: 0, width: 100, height: 80 },
  { name: 'side-l', x: 240, y: 0, width: 60, height: 80 },
  { name: 'side-r', x: 320, y: 0, width: 60, height: 80 },
  { name: 'top', x: 0, y: 100, width: 200, height: 60 },
  { name: 'trim', x: 0, y: 180, width: 200, height: 40 },
]

function setup(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

const batchOf = (commands: unknown[], baseRevision = 0) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

function setLayoutCommand(overrides: Record<string, unknown> = {}) {
  return {
    type: 'set-sheet-layout',
    textureId: 'sheet-main',
    regions: SIX_REGIONS,
    locked: true,
    ...overrides,
  }
}

function lockSheet(
  api: ReturnType<typeof createLiveEditorApi>,
  baseRevision: number,
): EditBatchResult {
  return api.execute(batchOf([setLayoutCommand()], baseRevision))
}

function expectIssue(
  result: EditBatchResult,
  code: string,
  messagePart?: string,
): void {
  expect(result.ok).toBe(false)
  if (result.ok) return
  expect(result.issues[0].code).toBe(code)
  if (messagePart !== undefined) {
    expect(result.issues[0].message).toContain(messagePart)
  }
}

describe('set-sheet-layout DSL validation', () => {
  it('accepts the demo shape', () => {
    expect(validateEditBatch(batchOf([setLayoutCommand()]))).toEqual([])
  })

  it('rejects duplicate names, >64 regions and bad rects', () => {
    const dup = [
      SIX_REGIONS[0],
      { ...SIX_REGIONS[1], name: SIX_REGIONS[0].name },
    ]
    expect(
      validateEditBatch(batchOf([setLayoutCommand({ regions: dup })])),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-sheet-layout',
        path: 'commands[0].regions[1].name',
      }),
    ])

    const many = Array.from({ length: 65 }, (_, i) => ({
      name: `r${i}`,
      x: 0,
      y: 0,
      width: 10,
      height: 10,
    }))
    expect(
      validateEditBatch(batchOf([setLayoutCommand({ regions: many })])),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-sheet-layout',
        path: 'commands[0].regions',
      }),
    ])

    expect(
      validateEditBatch(
        batchOf([
          setLayoutCommand({
            regions: [{ name: 'a', x: 0, y: 0, width: 0, height: 10 }],
          }),
        ]),
      ),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-paint-region',
        path: 'commands[0].regions[0].width',
      }),
    ])
  })

  it('rejects locked:true with empty regions at validation', () => {
    expect(
      validateEditBatch(
        batchOf([setLayoutCommand({ regions: [], locked: true })]),
      ),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-sheet-layout',
      }),
    ])
  })
})

describe('sheet layout digest + guard (pure)', () => {
  it('digest is stable across pixel repaint and lock-flag flip; changes on region reorder / face add', () => {
    const doc = sheetedDocument()
    const withLayout = setSheetLayoutDocument(doc, {
      textureId: 'sheet-main',
      regions: SIX_REGIONS,
      locked: true,
    }).document
    const digest1 = sheetLayoutDigest(withLayout, 'sheet-main')
    expect(digest1).not.toBeNull()

    // Repaint pixels: same digest.
    const repainted: ProjectDocument = {
      ...withLayout,
      textures: withLayout.textures.map((t) =>
        t.id === 'sheet-main'
          ? { ...t, pixels: new Uint8Array(t.pixels).fill(7) }
          : t,
      ),
    }
    expect(sheetLayoutDigest(repainted, 'sheet-main')).toBe(digest1)

    // Poisoned pixels (wrong length) still digest: pixels never read.
    const poisoned: ProjectDocument = {
      ...withLayout,
      textures: withLayout.textures.map((t) =>
        t.id === 'sheet-main' ? { ...t, pixels: new Uint8Array(4) } : t,
      ),
    }
    expect(sheetLayoutDigest(poisoned, 'sheet-main')).toBe(digest1)

    // Lock flip alone does not drift.
    const unlocked = setSheetLayoutDocument(withLayout, {
      textureId: 'sheet-main',
      regions: SIX_REGIONS,
      locked: false,
    }).document
    expect(sheetLayoutDigest(unlocked, 'sheet-main')).toBe(digest1)

    // Region reorder changes the digest (direct doc construction; the op
    // would refuse region edits on a locked layout).
    const reordered: ProjectDocument = {
      ...withLayout,
      textures: withLayout.textures.map((t) =>
        t.id === 'sheet-main' && t.layout !== undefined
          ? { ...t, layout: { ...t.layout, regions: [...t.layout.regions].reverse() } }
          : t,
      ),
    }
    expect(sheetLayoutDigest(reordered, 'sheet-main')).not.toBe(digest1)

    // Adding a face reference changes the digest.
    const faceAdded: ProjectDocument = {
      ...withLayout,
      parts: withLayout.parts.map((part) =>
        part.id === 'part-panel'
          ? {
              ...part,
              mesh: {
                ...part.mesh,
                faces: part.mesh.faces.map((face) =>
                  face.id === 'part-panel-face-top'
                    ? mappedFace(face, 'sheet-main', FRONT_UVS)
                    : face,
                ),
              },
            }
          : part,
      ),
    }
    expect(sheetLayoutDigest(faceAdded, 'sheet-main')).not.toBe(digest1)
    expect(sheetLayoutDigest(withLayout, 'sheet-missing')).toBeNull()
  })

  it('guard flags uv change, deletion and repack; passes pixel-only change', () => {
    const doc = sheetedDocument()
    const locked = setSheetLayoutDocument(doc, {
      textureId: 'sheet-main',
      regions: SIX_REGIONS,
      locked: true,
    }).document

    // Pixel-only change passes.
    const repainted: ProjectDocument = {
      ...locked,
      textures: locked.textures.map((t) =>
        t.id === 'sheet-main' ? { ...t, pixels: new Uint8Array(t.pixels).fill(9) } : t,
      ),
    }
    expect(findLayoutViolations(locked, repainted)).toEqual([])

    // UV change violates.
    const moved: ProjectDocument = {
      ...locked,
      parts: locked.parts.map((part) =>
        part.id === 'part-panel'
          ? {
              ...part,
              mesh: {
                ...part.mesh,
                faces: part.mesh.faces.map((face) =>
                  face.id === 'part-panel-face-front'
                    ? mappedFace(face, 'sheet-main', FRONT_UVS.map((uv) => ({ u: uv.u + 0.01, v: uv.v })))
                    : face,
                ),
              },
            }
          : part,
      ),
    }
    expect(findLayoutViolations(locked, moved).map((v) => v.textureId)).toEqual([
      'sheet-main',
    ])

    // Deleting a sharing part violates.
    const deleted: ProjectDocument = {
      ...locked,
      parts: locked.parts.filter((part) => part.id !== 'part-other'),
    }
    expect(findLayoutViolations(locked, deleted)).not.toEqual([])

    // Repack produces a guard violation (UVs/texture rewritten).
    const packed = packTextureSheet(locked, ['part-panel', 'part-other'])
    expect(packed.ok).toBe(true)
    if (packed.ok) {
      expect(findLayoutViolations(locked, packed.document)).not.toEqual([])
    }
  })
})

describe('set-sheet-layout planner', () => {
  it('lock sequence: set+lock, pure-unlock only, then change after unlock', () => {
    const start = sheetedDocument()
    const { session, api } = setup(start)

    const lockedResult = lockSheet(api, 0)
    expect(lockedResult).toMatchObject({
      ok: true,
      revision: 1,
      affected: { partIds: [], faceIds: [], textureIds: ['sheet-main'] },
    })
    expect(session.document.textures[0].layout).toEqual({
      regions: SIX_REGIONS,
      locked: true,
    })

    // Region change while locked (even with locked:false bundled) rejects.
    expectIssue(
      api.execute(
        batchOf([
          setLayoutCommand({
            regions: [...SIX_REGIONS.slice(1), { name: 'extra', x: 0, y: 300, width: 10, height: 10 }],
            locked: false,
          }),
        ], 1),
      ),
      'layout-locked',
    )
    expect(session.revision).toBe(1)

    // Pure unlock (same regions, locked:false) succeeds.
    const unlocked = api.execute(
      batchOf([setLayoutCommand({ locked: false })], 1),
    )
    expect(unlocked.ok).toBe(true)
    expect(session.document.textures[0].layout).toEqual({
      regions: SIX_REGIONS,
      locked: false,
    })

    // Now region changes succeed again.
    const changed = api.execute(
      batchOf([
        setLayoutCommand({
          regions: SIX_REGIONS.slice(0, 3),
          locked: true,
        }),
      ], 2),
    )
    expect(changed.ok).toBe(true)
    expect(session.document.textures[0].layout?.regions).toHaveLength(3)

    // Pure-unlock the 3-region layout, then clear it entirely.
    const unlockedAgain = api.execute(
      batchOf([
        setLayoutCommand({
          regions: SIX_REGIONS.slice(0, 3),
          locked: false,
        }),
      ], 3),
    )
    expect(unlockedAgain.ok).toBe(true)
    const cleared = api.execute(
      batchOf([setLayoutCommand({ regions: [], locked: false })], 4),
    )
    expect(cleared.ok).toBe(true)
    expect(session.document.textures[0].layout).toBeUndefined()
  })

  it('identical layout is a no-op; unknown texture and OOB rect reject', () => {
    const start = sheetedDocument()
    const { session, api } = setup(start)
    expect(lockSheet(api, 0).ok).toBe(true)
    const afterLock = session.document

    const again = lockSheet(api, 1)
    expect(again).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: { partIds: [], faceIds: [] },
    })
    expect(session.document).toBe(afterLock)

    expectIssue(
      api.execute(
        batchOf([setLayoutCommand({ textureId: 'sheet-missing' })], 1),
      ),
      'missing-texture',
    )
    expectIssue(
      api.execute(
        batchOf([
          setLayoutCommand({
            regions: [{ name: 'wide', x: 1000, y: 0, width: 100, height: 10 }],
          }),
        ], 1),
      ),
      'invalid-paint-region',
    )
    expect(session.document).toBe(afterLock)
  })

  it('locked: project-uv and transform-uv reject via sheetOps', () => {
    const start = sheetedDocument()
    const { session, api } = setup(start)
    expect(lockSheet(api, 0).ok).toBe(true)

    expectIssue(
      api.execute(
        batchOf([
          {
            type: 'project-uv',
            partId: 'part-panel',
            faceIds: ['part-panel-face-front'],
            textureId: 'sheet-main',
            plane: 'XY',
            rect: { x: 0, y: 0, width: 512, height: 256 },
          },
        ], 1),
      ),
      'layout-locked',
    )
    expectIssue(
      api.execute(
        batchOf([
          {
            type: 'transform-uv',
            partId: 'part-panel',
            faceIds: ['part-panel-face-front'],
            pivotPx: { x: 256, y: 128 },
            scale: { x: 1, y: 1 },
            quarterTurns: 0,
            offsetPx: { x: 1, y: 0 },
          },
        ], 1),
      ),
      'layout-locked',
    )
    expect(session.revision).toBe(1)
  })

  it('mixed batch: pure unlock + project same texture in one batch rejects whole batch', () => {
    const start = sheetedDocument()
    const { session, api } = setup(start)
    expect(lockSheet(api, 0).ok).toBe(true)
    const lockedDoc = session.document

    const result = api.execute(
      batchOf([
        setLayoutCommand({ locked: false }),
        {
          type: 'project-uv',
          partId: 'part-panel',
          faceIds: ['part-panel-face-front'],
          textureId: 'sheet-main',
          plane: 'XY',
          rect: { x: 0, y: 0, width: 512, height: 256 },
        },
      ], 1),
    )
    expect(result.ok).toBe(false)
    expect(session.document).toBe(lockedDoc)
    expect(session.revision).toBe(1)
  })

  it('delete-part sharing a locked sheet and simplify-parts reject via guard', () => {
    const start = sheetedDocument()
    const { session, api } = setup(start)
    expect(lockSheet(api, 0).ok).toBe(true)
    const lockedDoc = session.document

    expectIssue(
      api.execute(
        batchOf([{ type: 'delete-part', partId: 'part-other' }], 1),
      ),
      'layout-locked',
      'sheet-main',
    )
    expect(session.document).toBe(lockedDoc)

    const simplified = api.execute(
      batchOf(
        [
          {
            type: 'simplify-parts',
            partId: 'part-panel',
            previewRevision: 1,
          },
        ],
        1,
      ),
    )
    // Simplify may merge faces (guard) or no-op; if it changed anything on
    // the locked sheet it must have been rejected — assert either rejected
    // or document unchanged.
    if (!simplified.ok) {
      expect(session.document).toBe(lockedDoc)
    } else {
      expect(sheetLayoutDigest(session.document, 'sheet-main')).toBe(
        sheetLayoutDigest(lockedDoc, 'sheet-main'),
      )
    }
  })

  it('fill-face pixel edit on a locked layout succeeds', () => {
    const start = sheetedDocument()
    const { session, api } = setup(start)
    expect(lockSheet(api, 0).ok).toBe(true)
    const filled = api.execute(
      batchOf(
        [
          {
            type: 'fill-face',
            faceId: 'part-panel-face-front',
            color: [255, 0, 0, 255],
          },
        ],
        1,
      ),
    )
    expect(filled.ok).toBe(true)
    expect(session.revision).toBe(2)
  })

  it('undo exemption: undoing a pre-lock transform succeeds', () => {
    const start = sheetedDocument()
    const { session, api } = setup(start)
    // Transform first (rev1), then lock (rev2), then undo twice.
    const moved = api.execute(
      batchOf([
        {
          type: 'transform-uv',
          partId: 'part-panel',
          faceIds: ['part-panel-face-front'],
          pivotPx: { x: 256, y: 128 },
          scale: { x: 1, y: 1 },
          quarterTurns: 0,
          offsetPx: { x: 4, y: 0 },
        },
      ]),
    )
    expect(moved.ok).toBe(true)
    expect(lockSheet(api, 1).ok).toBe(true)
    expect(session.undo()).toBe(true) // undo the lock itself
    expect(session.undo()).toBe(true) // undo the pre-lock transform (exempt)
    expect(session.document).toEqual(start)
  })

  it('executeAsync parity for set/ pure-unlock', async () => {
    const start = sheetedDocument()
    const { session, api } = setup(start)
    const locked = await api.executeAsync(batchOf([setLayoutCommand()]))
    expect(locked).toMatchObject({
      ok: true,
      revision: 1,
      affected: { textureIds: ['sheet-main'] },
    })
    const unlocked = await api.executeAsync(
      batchOf([setLayoutCommand({ locked: false })], 1),
    )
    expect(unlocked.ok).toBe(true)
    expect(session.document.textures[0].layout?.locked).toBe(false)
  })

  it('save/reopen preserves layout and digest', () => {
    const start = sheetedDocument()
    const { session, api } = setup(start)
    expect(lockSheet(api, 0).ok).toBe(true)
    const digestBefore = sheetLayoutDigest(session.document, 'sheet-main')
    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    const texture = reopened.textures.find((t) => t.id === 'sheet-main')!
    expect(texture.layout).toEqual({ regions: SIX_REGIONS, locked: true })
    expect(sheetLayoutDigest(reopened, 'sheet-main')).toBe(digestBefore)
  })
})

describe('sheet-layout inspection query', () => {
  it('returns layout + digest; unknown texture errors', () => {
    const start = sheetedDocument()
    const { session, api } = setup(start)
    expect(lockSheet(api, 0).ok).toBe(true)

    const result = api.inspectDetails({
      kind: 'sheet-layout',
      textureId: 'sheet-main',
    })
    expect(result).toMatchObject({
      kind: 'sheet-layout',
      revision: 1,
      textureId: 'sheet-main',
      layout: { regions: SIX_REGIONS, locked: true },
    })
    if (result.kind === 'sheet-layout') {
      expect(result.digest).toBe(sheetLayoutDigest(session.document, 'sheet-main'))
    }
    expect(() =>
      api.inspectDetails({ kind: 'sheet-layout', textureId: 'sheet-nope' }),
    ).toThrow()
  })
})

describe('session guard (GUI path)', () => {
  it('direct session.apply mutating locked UVs rejects; pixel-only passes; undo exempt', () => {
    const start = sheetedDocument()
    const session = new EditorSession(start)
    session.setEditGuard((before, after) => {
      const violations = findLayoutViolations(before, after)
      return violations.length > 0
        ? `Locked paint layout changed · ${violations[0].textureId}: ${violations[0].reason}`
        : null
    })
    const api = createLiveEditorApi({ session })
    expect(lockSheet(api, 0).ok).toBe(true)
    const lockedDoc = session.document

    // Pixel-only apply passes (digest excludes pixels).
    const pixelApplied = session.apply((doc) => ({
      ...doc,
      textures: doc.textures.map((t) =>
        t.id === 'sheet-main' ? { ...t, pixels: new Uint8Array(t.pixels).fill(3) } : t,
      ),
    }))
    expect(pixelApplied).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(lockedDoc)

    // UV-mutating apply rejects and leaves the session untouched.
    expect(() =>
      session.apply((doc) => ({
        ...doc,
        parts: doc.parts.map((part) =>
          part.id === 'part-panel'
            ? {
                ...part,
                mesh: {
                  ...part.mesh,
                  faces: part.mesh.faces.map((face) =>
                    face.id === 'part-panel-face-front'
                      ? mappedFace(
                          face,
                          'sheet-main',
                          FRONT_UVS.map((uv) => ({ u: uv.u + 0.05, v: uv.v })),
                        )
                      : face,
                  ),
                },
              }
            : part,
        ),
      })),
    ).toThrow(/Locked paint layout/)
    expect(session.document).toBe(lockedDoc)

    // Undo of the lock commit itself is exempt.
    expect(session.undo()).toBe(true)
    expect(session.document).toEqual(start)
  })

  it('panel model disables project/transform for a locked layout', () => {
    const doc = setSheetLayoutDocument(sheetedDocument(), {
      textureId: 'sheet-main',
      regions: SIX_REGIONS,
      locked: true,
    }).document
    const state = sheetPanelAvailability(
      doc,
      {
        partId: 'part-panel',
        partIds: ['part-panel'],
        faceIds: ['part-panel-face-front'],
      },
      createPartViewState({ lockedPartIds: [], hiddenPartIds: [] }),
    )
    expect(state.projectEnabled).toBe(false)
    expect(state.transformEnabled).toBe(false)
    expect(state.projectReason).toMatch(/locked/i)
  })
})

describe('demo: lock six regions, repaint, rejected projection', () => {
  it('digest stable across repaint; projection rejected; revision/history unchanged', () => {
    const start = sheetedDocument()
    const { session, api } = setup(start)

    expect(lockSheet(api, 0).ok).toBe(true)
    const inspect1 = api.inspectDetails({
      kind: 'sheet-layout',
      textureId: 'sheet-main',
    })
    expect(inspect1.kind).toBe('sheet-layout')
    if (inspect1.kind !== 'sheet-layout') return
    const digest1 = inspect1.digest
    expect(digest1).not.toBeNull()
    expect(inspect1.layout?.regions).toHaveLength(6)

    const filled = api.execute(
      batchOf(
        [
          {
            type: 'fill-face',
            faceId: 'part-panel-face-front',
            color: [255, 0, 0, 255],
          },
        ],
        1,
      ),
    )
    expect(filled.ok).toBe(true)

    const inspect2 = api.inspectDetails({
      kind: 'sheet-layout',
      textureId: 'sheet-main',
    })
    if (inspect2.kind !== 'sheet-layout') throw new Error('expected sheet-layout')
    expect(inspect2.digest).toBe(digest1)
    expect(session.revision).toBe(2)

    const projected = api.execute(
      batchOf(
        [
          {
            type: 'project-uv',
            partId: 'part-panel',
            faceIds: ['part-panel-face-front'],
            textureId: 'sheet-main',
            plane: 'XY',
            rect: { x: 0, y: 0, width: 512, height: 256 },
          },
        ],
        2,
      ),
    )
    expectIssue(projected, 'layout-locked', 'sheet-main')
    expect(session.revision).toBe(2)
    // History depth unchanged: one undo returns to the locked state.
    expect(session.undo()).toBe(true)
    const back = api.inspectDetails({
      kind: 'sheet-layout',
      textureId: 'sheet-main',
    })
    if (back.kind !== 'sheet-layout') throw new Error('expected sheet-layout')
    expect(back.digest).toBe(digest1)
    expect(back.layout?.locked).toBe(true)
  })
})

describe('sheetOps locked rejects', () => {
  it('project/transform ops throw layout-locked on a locked sheet', () => {
    const locked = setSheetLayoutDocument(sheetedDocument(), {
      textureId: 'sheet-main',
      regions: SIX_REGIONS,
      locked: true,
    }).document
    expect(() =>
      setSheetLayoutDocument(locked, {
        textureId: 'sheet-main',
        regions: SIX_REGIONS.slice(0, 2),
        locked: true,
      }),
    ).toThrowError(SheetOpError)
    try {
      setSheetLayoutDocument(locked, {
        textureId: 'sheet-main',
        regions: SIX_REGIONS.slice(0, 2),
        locked: true,
      })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(SheetOpError)
      expect((error as SheetOpError).code).toBe('layout-locked')
    }
  })
})
