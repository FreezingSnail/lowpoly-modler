import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createPart,
  createProject,
  type Face,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
} from '../editor/document'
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
  MAX_FACE_SELECTOR_IDS,
  MAX_RECOLORED_FACES_PER_COMMAND,
  validateEditBatch,
  validateEditBatchTransaction,
  type ColorConsolidationProposalResult,
  type FaceSelector,
} from './editDsl'
import { createLiveEditorApi, resolveFaceSelector } from './liveEditorApi'

const ORIG: Rgba = [10, 20, 30, 255]
const NEW: Rgba = [200, 100, 50, 255]
const SLOT_A: Rgba = [1, 1, 1, 255]
const SLOT_B: Rgba = [2, 2, 2, 255]

// Unit-cube faces in mesh order with outward (local) normals:
// front +z, back -z, right +x, left -x, top +y, bottom -y.
const CUBE_FACES: Array<[string, number[]]> = [
  ['front', [4, 5, 6, 7]],
  ['back', [1, 0, 3, 2]],
  ['right', [5, 1, 2, 6]],
  ['left', [0, 4, 7, 3]],
  ['top', [7, 6, 2, 3]],
  ['bottom', [0, 1, 5, 4]],
]
const CUBE_VERTS: Array<[number, number, number]> = [
  [0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0],
  [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1],
]

function slotUvs(slot: number): Array<{ u: number; v: number }> {
  const loc = paintSlotLocation(slot)
  const corners: Array<[number, number]> = [
    [loc.x, loc.y],
    [loc.x + PAINT_SLOT_SIZE, loc.y],
    [loc.x + PAINT_SLOT_SIZE, loc.y + PAINT_SLOT_SIZE],
    [loc.x, loc.y + PAINT_SLOT_SIZE],
  ]
  return corners.map(([x, y]) => ({ u: x / PAINT_PAGE_WIDTH, v: y / PAINT_PAGE_HEIGHT }))
}

/** One cube part; faces named in `mappedSlots` become mapped faces in those slots. */
function cubePart(
  id: string,
  parentGroupId: string | null,
  mappedSlots: Readonly<Record<string, number>> = {},
  textureId: string | null = null,
  rotation: PartRecord['rotation'] = { x: 0, y: 0, z: 0, w: 1 },
  extraFaces: Face[] = [],
): PartRecord {
  const faces: Face[] = CUBE_FACES.map(([name, verts]) => {
    const base = {
      id: `${id}-face-${name}`,
      vertexIds: verts.map((v) => `${id}-v${v}`),
      baseColor: [...ORIG] as Rgba,
    }
    const slot = mappedSlots[name]
    if (slot === undefined || textureId === null) {
      return { ...base, textureId: null, slot: null, uvs: null }
    }
    return { ...base, textureId, slot, uvs: slotUvs(slot) }
  })
  return createPart({
    id,
    name: id,
    parentGroupId,
    transform: {
      position: { x: 0, y: 0, z: 0 },
      rotation,
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh: {
      vertices: CUBE_VERTS.map(([x, y, z], i) => ({
        id: `${id}-v${i}`,
        position: { x, y, z },
      })),
      faces: [...faces, ...extraFaces],
    },
  })
}

function atlasTexture(slotColors: Rgba[]): TextureRecord {
  const pixels = new Uint8Array(PAINT_PAGE_WIDTH * PAINT_PAGE_HEIGHT * 4)
  slotColors.forEach((color, slot) => {
    const loc = paintSlotLocation(slot)
    for (let y = 0; y < PAINT_SLOT_SIZE; y += 1) {
      for (let x = 0; x < PAINT_SLOT_SIZE; x += 1) {
        const offset = ((loc.y + y) * PAINT_PAGE_WIDTH + loc.x + x) * 4
        pixels[offset] = color[0]
        pixels[offset + 1] = color[1]
        pixels[offset + 2] = color[2]
        pixels[offset + 3] = color[3]
      }
    }
  })
  return {
    id: projectAtlasTextureId(0),
    ownerPartId: 'part-m',
    width: PAINT_PAGE_WIDTH,
    height: PAINT_PAGE_HEIGHT,
    pixels,
  }
}

/** g-band { part-a, g-inner { part-b } }, part-c at root. All solid. */
function bandDocument(): ProjectDocument {
  return createProject({
    id: 'p-band',
    name: 'Band',
    groups: [
      createGroup({ id: 'g-band', name: 'Band' }),
      createGroup({ id: 'g-inner', name: 'Inner', parentGroupId: 'g-band' }),
    ],
    parts: [
      cubePart('part-a', 'g-band'),
      cubePart('part-b', 'g-inner'),
      cubePart('part-c', null),
    ],
  })
}

/** part-m: front (slot 0) and top (slot 1) mapped on one atlas; rest solid. part-n solid. */
function mixedDocument(): ProjectDocument {
  const textureId = projectAtlasTextureId(0)
  return createProject({
    id: 'p-mixed',
    name: 'Mixed',
    parts: [
      cubePart('part-m', null, { front: 0, top: 1 }, textureId),
      cubePart('part-n', null),
    ],
    textures: [atlasTexture([SLOT_A, SLOT_B])],
  })
}

/** Every face mapped: part-m front/top (slots 0/1), part-n front (slot 2). */
function mappedDocument(): ProjectDocument {
  const textureId = projectAtlasTextureId(0)
  const all = { front: 0, back: 1, right: 2, left: 3, top: 4, bottom: 5 }
  return createProject({
    id: 'p-mapped',
    name: 'Mapped',
    parts: [
      cubePart('part-m', null, all, textureId),
      cubePart('part-n', null, { front: 6 }, textureId),
    ],
    textures: [atlasTexture([SLOT_A, SLOT_A, SLOT_A, SLOT_A, SLOT_A, SLOT_A, SLOT_A])],
  })
}

function setup(document: ProjectDocument, lockedPartIds: string[] = [], hiddenPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds, hiddenPartIds }),
  })
  return { session, api }
}

const batch = (baseRevision: number, commands: unknown[], extra: object = {}) => ({
  dslVersion: 1,
  baseRevision,
  ...extra,
  commands,
})

function recolor(selector: unknown, color: unknown = NEW): Record<string, unknown> {
  return { type: 'recolor-faces', selector, color }
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (!part) throw new Error(`missing part ${partId}`)
  return part
}

function faceColors(document: ProjectDocument, partId: string): Map<string, Rgba> {
  return new Map(
    findPart(document, partId).mesh.faces.map((face) => [face.id, face.baseColor]),
  )
}

/** Full paint-relevant state: every face record paint fields plus texture bytes. */
function paintState(document: ProjectDocument) {
  return {
    faces: document.parts.map((part) => ({
      partId: part.id,
      faces: part.mesh.faces.map((face) => ({
        id: face.id,
        baseColor: [...face.baseColor],
        textureId: face.textureId,
        slot: face.slot,
        uvs: face.uvs,
      })),
    })),
    textures: document.textures.map((texture) => ({
      id: texture.id,
      pixels: Array.from(texture.pixels),
    })),
  }
}

function slotPixels(document: ProjectDocument, textureId: string, slot: number): Rgba[] {
  const texture = document.textures.find((candidate) => candidate.id === textureId)
  if (!texture) throw new Error(`missing texture ${textureId}`)
  const loc = paintSlotLocation(slot)
  const out: Rgba[] = []
  for (let y = 0; y < PAINT_SLOT_SIZE; y += 1) {
    for (let x = 0; x < PAINT_SLOT_SIZE; x += 1) {
      const offset = ((loc.y + y) * texture.width + loc.x + x) * 4
      out.push([
        texture.pixels[offset],
        texture.pixels[offset + 1],
        texture.pixels[offset + 2],
        texture.pixels[offset + 3],
      ] as Rgba)
    }
  }
  return out
}

function expectSlotSolid(document: ProjectDocument, textureId: string, slot: number, color: Rgba) {
  for (const texel of slotPixels(document, textureId, slot)) {
    expect(texel).toEqual(color)
  }
}

function resolvedIds(document: ProjectDocument, selector: FaceSelector): string[] {
  return resolveFaceSelector(document, selector, 'commands[0]', 0).map((r) => r.faceId)
}

function planIssue(error: unknown): { code: string; path: string } {
  const issue = (error as { issue?: { code: string; path: string } }).issue
  if (!issue) throw error
  return issue
}

// --- DSL validation ----------------------------------------------------------

describe('recolor-faces DSL validation', () => {
  const wrap = (c: unknown) => batch(0, [c])

  it('accepts explicit, scoped, ranged, oriented, unscoped and empty selectors', () => {
    const forms: unknown[] = [
      recolor({ faceIds: ['part-a-face-top'] }),
      recolor({ groupId: 'g-band', includeDescendants: true, faceIndexRange: { start: 1, end: 4 }, orientation: { axis: 'y', sign: 'positive' } }),
      recolor({ partId: 'part-a', faceIndexRange: { start: 0 } }),
      recolor({ orientation: { axis: 'x', sign: 'negative' } }),
      recolor({}),
      recolor({ groupId: 'g-band' }, [0, 0, 0, 0]),
    ]
    for (const form of forms) {
      expect(validateEditBatch(wrap(form))).toEqual([])
    }
  })

  it('rejects malformed commands/selectors with distinct codes and paths', () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ type: 'recolor-faces', color: NEW }, 'missing-field', 'commands[0].selector'],
      [{ type: 'recolor-faces', selector: {} }, 'missing-field', 'commands[0].color'],
      [{ ...recolor({}), bogus: 1 }, 'unknown-field', 'commands[0].bogus'],
      [recolor('nope'), 'invalid-face-selector', 'commands[0].selector'],
      [recolor([]), 'invalid-face-selector', 'commands[0].selector'],
      [recolor(null), 'invalid-face-selector', 'commands[0].selector'],
      [recolor({ bogus: 1 }), 'unknown-field', 'commands[0].selector.bogus'],
      [recolor({ faceIds: [] }), 'invalid-face-selector', 'commands[0].selector.faceIds'],
      [recolor({ faceIds: 'part-a-face-top' }), 'invalid-face-selector', 'commands[0].selector.faceIds'],
      [recolor({ faceIds: ['a', 'a'] }), 'invalid-face-selector', 'commands[0].selector.faceIds[1]'],
      [recolor({ faceIds: [' '] }), 'invalid-id', 'commands[0].selector.faceIds[0]'],
      [recolor({ faceIds: [7] }), 'invalid-id', 'commands[0].selector.faceIds[0]'],
      [recolor({ faceIds: Array.from({ length: MAX_FACE_SELECTOR_IDS + 1 }, (_, i) => `f${i}`) }), 'invalid-face-selector', 'commands[0].selector.faceIds'],
      [recolor({ faceIds: ['a'], groupId: 'g' }), 'invalid-face-selector', 'commands[0].selector.faceIds'],
      [recolor({ faceIds: ['a'], orientation: { axis: 'x', sign: 'positive' } }), 'invalid-face-selector', 'commands[0].selector.faceIds'],
      [recolor({ faceIds: ['a'], faceIndexRange: { start: 0 } }), 'invalid-face-selector', 'commands[0].selector.faceIds'],
      [recolor({ groupId: 'g', partId: 'p' }), 'invalid-face-selector', 'commands[0].selector.partId'],
      [recolor({ partId: 'p', includeDescendants: true }), 'invalid-face-selector', 'commands[0].selector.includeDescendants'],
      [recolor({ includeDescendants: false }), 'invalid-face-selector', 'commands[0].selector.includeDescendants'],
      [recolor({ groupId: 'g', includeDescendants: 'yes' }), 'invalid-face-selector', 'commands[0].selector.includeDescendants'],
      [recolor({ groupId: '' }), 'invalid-id', 'commands[0].selector.groupId'],
      [recolor({ partId: 3 }), 'invalid-id', 'commands[0].selector.partId'],
      [recolor({ faceIndexRange: 'x' }), 'invalid-face-selector', 'commands[0].selector.faceIndexRange'],
      [recolor({ faceIndexRange: {} }), 'missing-field', 'commands[0].selector.faceIndexRange.start'],
      [recolor({ faceIndexRange: { start: -1 } }), 'invalid-face-selector', 'commands[0].selector.faceIndexRange.start'],
      [recolor({ faceIndexRange: { start: 0.5 } }), 'invalid-face-selector', 'commands[0].selector.faceIndexRange.start'],
      [recolor({ faceIndexRange: { start: 3, end: 2 } }), 'invalid-face-selector', 'commands[0].selector.faceIndexRange.end'],
      [recolor({ faceIndexRange: { start: 0, end: -2 } }), 'invalid-face-selector', 'commands[0].selector.faceIndexRange.end'],
      [recolor({ faceIndexRange: { start: 0, bogus: 1 } }), 'unknown-field', 'commands[0].selector.faceIndexRange.bogus'],
      [recolor({ orientation: 'x' }), 'invalid-face-selector', 'commands[0].selector.orientation'],
      [recolor({ orientation: { sign: 'positive' } }), 'missing-field', 'commands[0].selector.orientation.axis'],
      [recolor({ orientation: { axis: 'y' } }), 'missing-field', 'commands[0].selector.orientation.sign'],
      [recolor({ orientation: { axis: 'w', sign: 'positive' } }), 'invalid-face-selector', 'commands[0].selector.orientation.axis'],
      [recolor({ orientation: { axis: 'y', sign: 'up' } }), 'invalid-face-selector', 'commands[0].selector.orientation.sign'],
      [recolor({ orientation: { axis: 'y', sign: 'positive', bogus: 1 } }), 'unknown-field', 'commands[0].selector.orientation.bogus'],
      [recolor({ partId: 'p' }, [1, 2, 3]), 'invalid-color', 'commands[0].color'],
    ]
    for (const [command, code, path] of cases) {
      const issues = validateEditBatch(wrap(command))
      expect(issues, JSON.stringify(command).slice(0, 120)).toContainEqual(
        expect.objectContaining({ code, path }),
      )
    }
  })

  it('caps are the documented constants', () => {
    expect(MAX_RECOLORED_FACES_PER_COMMAND).toBe(4096)
    expect(MAX_FACE_SELECTOR_IDS).toBe(4096)
  })
})

// --- Selector resolution -----------------------------------------------------

describe('resolveFaceSelector', () => {
  it('scopes group direct-only by default and folds descendants on request, document order', () => {
    const doc = bandDocument()
    expect(resolvedIds(doc, { groupId: 'g-band' })).toEqual(
      CUBE_FACES.map(([name]) => `part-a-face-${name}`),
    )
    expect(resolvedIds(doc, { groupId: 'g-band', includeDescendants: true })).toEqual([
      ...CUBE_FACES.map(([name]) => `part-a-face-${name}`),
      ...CUBE_FACES.map(([name]) => `part-b-face-${name}`),
    ])
    expect(resolvedIds(doc, { partId: 'part-c' })).toEqual(
      CUBE_FACES.map(([name]) => `part-c-face-${name}`),
    )
    expect(resolvedIds(doc, {})).toHaveLength(18)
  })

  it('AND-intersects face index range (per part, inclusive) with orientation', () => {
    const doc = bandDocument()
    // Indices 0..2 are front(+z), back(-z), right(+x): no +y face inside.
    expect(
      resolvedIds(doc, {
        groupId: 'g-band',
        includeDescendants: true,
        faceIndexRange: { start: 0, end: 2 },
        orientation: { axis: 'y', sign: 'positive' },
      }),
    ).toEqual([])
    expect(
      resolvedIds(doc, {
        groupId: 'g-band',
        includeDescendants: true,
        faceIndexRange: { start: 4 },
        orientation: { axis: 'y', sign: 'positive' },
      }),
    ).toEqual(['part-a-face-top', 'part-b-face-top'])
    // Range past the end clamps to existing faces.
    expect(resolvedIds(doc, { partId: 'part-a', faceIndexRange: { start: 4, end: 99 } })).toEqual([
      'part-a-face-top',
      'part-a-face-bottom',
    ])
    expect(resolvedIds(doc, { partId: 'part-a', faceIndexRange: { start: 99 } })).toEqual([])
  })

  it('orientation uses LOCAL normals: a +90deg Z-rotated part still matches local +y top', () => {
    const s = Math.SQRT1_2
    const doc = createProject({
      id: 'p-rot',
      name: 'Rot',
      parts: [cubePart('part-r', null, {}, null, { x: 0, y: 0, z: s, w: s })],
    })
    // Local +y (world -x after the rotation) still matches the y selector...
    expect(resolvedIds(doc, { partId: 'part-r', orientation: { axis: 'y', sign: 'positive' } })).toEqual([
      'part-r-face-top',
    ])
    // ...and local -x (world -y) matches x-negative, not the world direction.
    expect(resolvedIds(doc, { partId: 'part-r', orientation: { axis: 'x', sign: 'negative' } })).toEqual([
      'part-r-face-left',
    ])
    expect(resolvedIds(doc, { partId: 'part-r', orientation: { axis: 'y', sign: 'negative' } })).toEqual([
      'part-r-face-bottom',
    ])
  })

  it('degenerate faces never match orientation; dominant-axis ties break x then y then z', () => {
    // Extra face 6: collinear corners (zero area -> no normal).
    // Extra face 7: triangle with normal (+1, 0, -1)/sqrt(2): x/z tie.
    const doc = createProject({
      id: 'p-degen',
      name: 'Degen',
      parts: [
        cubePart('part-d', null, {}, null, { x: 0, y: 0, z: 0, w: 1 }, [
          {
            id: 'part-d-face-flat',
            vertexIds: ['part-d-v0', 'part-d-v1', 'part-d-v1', 'part-d-v0'],
            baseColor: [...ORIG] as Rgba,
            textureId: null,
            slot: null,
            uvs: null,
          },
          {
            id: 'part-d-face-tie',
            vertexIds: ['part-d-v0', 'part-d-v3', 'part-d-v5'],
            baseColor: [...ORIG] as Rgba,
            textureId: null,
            slot: null,
            uvs: null,
          },
        ]),
      ],
    })
    for (const axis of ['x', 'y', 'z'] as const) {
      for (const sign of ['positive', 'negative'] as const) {
        expect(resolvedIds(doc, { partId: 'part-d', orientation: { axis, sign } })).not.toContain(
          'part-d-face-flat',
        )
      }
    }
    // Tie between +x and -z: x wins (earliest axis attaining the max).
    expect(resolvedIds(doc, { partId: 'part-d', orientation: { axis: 'x', sign: 'positive' } })).toContain(
      'part-d-face-tie',
    )
    expect(resolvedIds(doc, { partId: 'part-d', orientation: { axis: 'z', sign: 'negative' } })).not.toContain(
      'part-d-face-tie',
    )
    // Without an orientation filter the degenerate face is still selectable by range.
    expect(resolvedIds(doc, { partId: 'part-d', faceIndexRange: { start: 6, end: 6 } })).toEqual([
      'part-d-face-flat',
    ])
  })

  it('explicit order is preserved verbatim', () => {
    const doc = bandDocument()
    expect(
      resolvedIds(doc, { faceIds: ['part-b-face-top', 'part-a-face-front', 'part-c-face-left'] }),
    ).toEqual(['part-b-face-top', 'part-a-face-front', 'part-c-face-left'])
  })

  it('unknown explicit face / group / part throw distinct codes and paths', () => {
    const doc = bandDocument()
    expect(() =>
      resolveFaceSelector(doc, { faceIds: ['part-a-face-top', 'nope'] }, 'commands[0]', 0),
    ).toThrow()
    try {
      resolveFaceSelector(doc, { faceIds: ['nope'] }, 'commands[0]', 0)
      expect.unreachable()
    } catch (error) {
      expect(planIssue(error)).toMatchObject({
        code: 'unknown-face',
        path: 'commands[0].selector.faceIds[0]',
      })
    }
    try {
      resolveFaceSelector(doc, { groupId: 'nope' }, 'commands[0]', 0)
      expect.unreachable()
    } catch (error) {
      expect(planIssue(error)).toMatchObject({ code: 'unknown-group', path: 'commands[0].selector.groupId' })
    }
    try {
      resolveFaceSelector(doc, { groupId: 'part-a' }, 'commands[0]', 0)
      expect.unreachable()
    } catch (error) {
      expect(planIssue(error).code).toBe('unknown-group')
    }
    try {
      resolveFaceSelector(doc, { partId: 'g-band' }, 'commands[0]', 0)
      expect.unreachable()
    } catch (error) {
      expect(planIssue(error)).toMatchObject({ code: 'unknown-part', path: 'commands[0].selector.partId' })
    }
  })

  it('resolution is pure: the document is untouched', () => {
    const doc = bandDocument()
    const before = paintState(doc)
    resolvedIds(doc, { groupId: 'g-band', includeDescendants: true, orientation: { axis: 'y', sign: 'positive' } })
    resolvedIds(doc, { faceIds: ['part-a-face-top'] })
    expect(paintState(doc)).toEqual(before)
  })
})

// --- Planner -----------------------------------------------------------------

describe('recolor-faces planner', () => {
  it('demo: one band command recolors +y tops across nested parts, copy and surroundings intact, one undo step', () => {
    const { session, api } = setup(bandDocument())

    // Independent copy of part-a moved to the root (duplicate-part: fresh
    // ids, source parent kept, then reparented out of the band scope).
    const dup = api.execute(
      batch(0, [
        { type: 'duplicate-part', partId: 'part-a', newPartId: 'part-a-copy' },
        { type: 'reparent-node', nodeId: 'part-a-copy', parentGroupId: null },
      ]),
    )
    expect(dup.ok).toBe(true)
    const afterDup = paintState(session.document)

    const result = api.execute(
      batch(1, [
        recolor({
          groupId: 'g-band',
          includeDescendants: true,
          orientation: { axis: 'y', sign: 'positive' },
        }),
      ]),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision).toBe(2)
    expect(result.affected).toEqual({
      partIds: [],
      faceIds: ['part-a-face-top', 'part-b-face-top'],
    })

    // Band faces recolored; every surrounding face keeps the original colour.
    for (const partId of ['part-a', 'part-b']) {
      const colors = faceColors(session.document, partId)
      for (const [name] of CUBE_FACES) {
        expect(colors.get(`${partId}-face-${name}`)).toEqual(name === 'top' ? NEW : ORIG)
      }
    }
    // The independent copy is untouched.
    const copy = findPart(session.document, 'part-a-copy')
    for (const face of copy.mesh.faces) {
      expect(face.baseColor).toEqual(ORIG)
    }
    expect(faceColors(session.document, 'part-c').get('part-c-face-top')).toEqual(ORIG)

    // One undo restores the pre-recolor paint exactly; redo reapplies it.
    const afterRecolor = paintState(session.document)
    expect(session.undo()).toBe(true)
    expect(paintState(session.document)).toEqual(afterDup)
    expect(session.redo()).toBe(true)
    expect(paintState(session.document)).toEqual(afterRecolor)
  })

  it('mixed solid+mapped: solid baseColor set, mapped pixels filled with baseColor untouched', () => {
    const { session, api } = setup(mixedDocument())
    const textureId = projectAtlasTextureId(0)
    const result = api.execute(
      batch(0, [
        recolor({
          faceIds: ['part-m-face-front', 'part-m-face-top', 'part-m-face-right', 'part-n-face-bottom'],
        }),
      ]),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.affected.faceIds).toEqual([
      'part-m-face-front',
      'part-m-face-top',
      'part-m-face-right',
      'part-n-face-bottom',
    ])
    expect(result.affected.textureIds).toEqual([textureId])

    const partM = findPart(session.document, 'part-m')
    const byId = new Map(partM.mesh.faces.map((f) => [f.id, f]))
    // Mapped: pixels painted, baseColor/register untouched.
    expect(byId.get('part-m-face-front')!.baseColor).toEqual(ORIG)
    expect(byId.get('part-m-face-front')!.textureId).toBe(textureId)
    expect(byId.get('part-m-face-top')!.baseColor).toEqual(ORIG)
    expectSlotSolid(session.document, textureId, 0, NEW)
    expectSlotSolid(session.document, textureId, 1, NEW)
    // Solid on the same part: baseColor set, still unmapped, no texture allocated.
    const right = byId.get('part-m-face-right')!
    expect(right.baseColor).toEqual(NEW)
    expect(right.textureId).toBeNull()
    expect(right.slot).toBeNull()
    expect(right.uvs).toBeNull()
    expect(faceColors(session.document, 'part-n').get('part-n-face-bottom')).toEqual(NEW)
    expect(session.document.textures).toHaveLength(1)
  })

  it('atlas neighbors: recoloring one slot leaves the neighboring slot bytes and face untouched', () => {
    const { session, api } = setup(mixedDocument())
    const textureId = projectAtlasTextureId(0)
    const neighborBefore = slotPixels(session.document, textureId, 1)
    const neighborFaceBefore = findPart(session.document, 'part-m').mesh.faces.find(
      (f) => f.id === 'part-m-face-top',
    )!

    const result = api.execute(batch(0, [recolor({ faceIds: ['part-m-face-front'] })]))
    expect(result.ok).toBe(true)
    expectSlotSolid(session.document, textureId, 0, NEW)
    // fill-face's own invariant, inherited exactly: writes clip to the face's
    // slot window and UV polygon, so the neighboring slot keeps its bytes.
    expect(slotPixels(session.document, textureId, 1)).toEqual(neighborBefore)
    const neighborAfter = findPart(session.document, 'part-m').mesh.faces.find(
      (f) => f.id === 'part-m-face-top',
    )!
    expect(neighborAfter.baseColor).toEqual(neighborFaceBefore.baseColor)
    expect(neighborAfter.slot).toBe(neighborFaceBefore.slot)
    expect(neighborAfter.uvs).toEqual(neighborFaceBefore.uvs)
  })

  it('equivalence: scoped selector result equals explicit-IDs result (final paint state deep-equal)', () => {
    const scoped = setup(mixedDocument())
    const explicit = setup(mixedDocument())
    const selector: FaceSelector = {
      partId: 'part-m',
      faceIndexRange: { start: 4, end: 5 },
      orientation: { axis: 'y', sign: 'positive' },
    }
    // part-m index 4 is top (+y, mapped slot 1); index 5 bottom is -y, excluded by orientation.
    const r1 = scoped.api.execute(batch(0, [recolor(selector)]))
    expect(r1.ok).toBe(true)
    const r2 = explicit.api.execute(batch(0, [recolor({ faceIds: ['part-m-face-top'] })]))
    expect(r2.ok).toBe(true)
    expect(paintState(scoped.session.document)).toEqual(paintState(explicit.session.document))
  })

  it('equivalence: bulk recolor of mapped faces equals sequential fill-face commands', () => {
    const bulk = setup(mappedDocument())
    const sequential = setup(mappedDocument())
    const targets = ['part-m-face-front', 'part-m-face-top', 'part-n-face-front']

    const r1 = bulk.api.execute(batch(0, [recolor({ faceIds: targets })]))
    expect(r1.ok).toBe(true)
    const r2 = sequential.api.execute(
      batch(0, targets.map((faceId) => ({ type: 'fill-face', faceId, color: NEW }))),
    )
    expect(r2.ok).toBe(true)
    expect(paintState(bulk.session.document)).toEqual(paintState(sequential.session.document))
  })

  it('remaps exact original solid colors simultaneously and preserves mapped faces', () => {
    const start = mixedDocument()
    const { session, api } = setup(start)
    const result = api.execute(batch(0, [{
      type: 'remap-solid-palette',
      selector: { partId: 'part-m' },
      mappings: [{ from: ORIG, to: NEW }],
    }]))
    expect(result.ok).toBe(true)
    const after = session.document
    const solid = findPart(after, 'part-m').mesh.faces.find((face) => face.id === 'part-m-face-back')
    const mapped = findPart(after, 'part-m').mesh.faces.find((face) => face.id === 'part-m-face-front')
    expect(solid?.baseColor).toEqual(NEW)
    expect(mapped?.baseColor).toEqual(ORIG)
    expect(mapped?.textureId).not.toBeNull()
    expect(session.undo()).toBe(true)
    expect(session.document).toEqual(start)
  })

  it('pages original solid palette inventory with stable protected counts', () => {
    const { api } = setup(mixedDocument())
    const result = api.inspectDetails({ kind: 'solid-palette', partId: 'part-m' }) as {
      kind: string
      examinedFaceCount: number
      protectedFaceCount: number
      exclusions: { mapped: number; materialBound: number; alpha: number }
      colors: Array<{ color: Rgba; eligibleFaceCount: number }>
      nextCursor: unknown
    }
    expect(result.kind).toBe('solid-palette')
    expect(result.examinedFaceCount).toBe(6)
    expect(result.exclusions.mapped).toBe(2)
    expect(result.exclusions.materialBound).toBe(0)
    expect(result.protectedFaceCount).toBe(2)
    expect(result.colors.reduce((count, row) => count + row.eligibleFaceCount, 0)).toBe(4)
    expect(result.nextCursor).toBeNull()
  })

  it('rejects overlapping palette ranges across transaction chunks', () => {
    const issues = validateEditBatchTransaction({
      dslVersion: 1,
      baseRevision: 0,
      chunks: [
        { commands: [{ type: 'remap-solid-palette', selector: { partId: 'p', faceIndexRange: { start: 0, end: 10 } }, mappings: [{ from: ORIG, to: NEW }] }] },
        { commands: [{ type: 'remap-solid-palette', selector: { partId: 'p', faceIndexRange: { start: 10, end: 20 } }, mappings: [{ from: NEW, to: ORIG }] }] },
      ],
    })
    expect(issues).toContainEqual(expect.objectContaining({ code: 'overlapping-palette-ranges' }))
  })

  it('keeps palette identity as a no-op and aborts hidden selections', () => {
    const start = mixedDocument()
    const identity = setup(start)
    const noOp = identity.api.execute(batch(0, [{
      type: 'remap-solid-palette', selector: { partId: 'part-m' }, mappings: [{ from: ORIG, to: ORIG }],
    }]))
    expect(noOp.ok).toBe(true)
    expect(identity.session.document).toBe(start)
    expect(identity.session.canUndo).toBe(false)
    const hidden = setup(start, [], ['part-m'])
    const rejected = hidden.api.execute(batch(0, [{
      type: 'remap-solid-palette', selector: { partId: 'part-m' }, mappings: [{ from: ORIG, to: NEW }],
    }]))
    expect(rejected.ok).toBe(false)
    expect(hidden.session.document).toBe(start)
    expect(hidden.session.canUndo).toBe(false)
  })

  it('stale explicit id rejects the whole batch untouched (even after an earlier good command)', () => {
    const start = bandDocument()
    const { session, api } = setup(start)
    const result = api.execute(
      batch(0, [
        { type: 'add-part', primitive: 'box', position: { x: 9, y: 9, z: 9 } },
        recolor({ faceIds: ['part-a-face-top', 'part-a-face-gone'] }),
      ]),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        code: 'unknown-face',
        path: 'commands[1].selector.faceIds[1]',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
  })

  it('unknown group/part scopes reject at the planner with distinct codes', () => {
    const start = bandDocument()
    const { session, api } = setup(start)
    const badGroup = api.execute(batch(0, [recolor({ groupId: 'nope' })]))
    expect(badGroup.ok).toBe(false)
    if (!badGroup.ok) {
      expect(badGroup.issues).toContainEqual(
        expect.objectContaining({ code: 'unknown-group', path: 'commands[0].selector.groupId' }),
      )
    }
    const badPart = api.execute(batch(0, [recolor({ partId: 'nope' })]))
    expect(badPart.ok).toBe(false)
    if (!badPart.ok) {
      expect(badPart.issues).toContainEqual(
        expect.objectContaining({ code: 'unknown-part', path: 'commands[0].selector.partId' }),
      )
    }
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
  })

  it('nested lock: any matched face on a locked part rejects atomically; unlocked scope proceeds', () => {
    const start = bandDocument()
    // Locking is per-part in the view state; a locked group locks its
    // descendant part ids (part-b, nested in g-inner inside g-band).
    const { session, api } = setup(start, ['part-b'])
    const result = api.execute(
      batch(0, [
        recolor({ groupId: 'g-band', includeDescendants: true, orientation: { axis: 'y', sign: 'positive' } }),
      ]),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: 'part-locked', path: 'commands[0].selector' }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)

    // A scope matching only the unlocked part proceeds despite the lock elsewhere.
    const ok = api.execute(batch(0, [recolor({ partId: 'part-a', faceIndexRange: { start: 4, end: 4 } })]))
    expect(ok.ok).toBe(true)
    expect(faceColors(session.document, 'part-a').get('part-a-face-top')).toEqual(NEW)
    expect(faceColors(session.document, 'part-b').get('part-b-face-top')).toEqual(ORIG)
  })

  it('empty scope match is a successful no-op: no revision bump, empty affected', () => {
    const empty = createPart({
      id: 'part-empty',
      name: 'Empty',
      mesh: { vertices: [], faces: [] },
    })
    const start = createProject({
      id: 'p-empty',
      name: 'Empty',
      parts: [empty, cubePart('part-a', null)],
    })
    const { session, api } = setup(start)
    const result = api.execute(batch(0, [recolor({ partId: 'part-empty' })]))
    expect(result).toEqual({
      ok: true,
      revision: 0,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(session.document).toBe(start)

    // Range past the last face also matches nothing.
    const ranged = api.execute(batch(0, [recolor({ partId: 'part-a', faceIndexRange: { start: 99 } })]))
    expect(ranged.ok).toBe(true)
    expect(session.revision).toBe(0)
    expect(session.document).toBe(start)
  })

  it('already-colored selection is a no-op (no affected faces, no revision bump)', () => {
    const { session, api } = setup(bandDocument())
    const first = api.execute(batch(0, [recolor({ faceIds: ['part-a-face-top'] })]))
    expect(first.ok).toBe(true)
    expect(session.revision).toBe(1)
    const second = api.execute(batch(1, [recolor({ faceIds: ['part-a-face-top'] })]))
    expect(second).toEqual({
      ok: true,
      revision: 1,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
  })

  it('matched-cap: more than MAX_RECOLORED_FACES_PER_COMMAND rejects untouched; exactly the cap succeeds', () => {
    const manyPart = (count: number): PartRecord =>
      createPart({
        id: 'part-many',
        name: 'Many',
        mesh: {
          vertices: CUBE_VERTS.slice(0, 4).map(([x, y, z], i) => ({
            id: `part-many-v${i}`,
            position: { x, y, z },
          })),
          faces: Array.from({ length: count }, (_, i) => ({
            id: `part-many-face-${i}`,
            vertexIds: ['part-many-v0', 'part-many-v1', 'part-many-v2', 'part-many-v3'],
            baseColor: [...ORIG] as Rgba,
            textureId: null,
            slot: null,
            uvs: null,
          })),
        },
      })

    const overStart = createProject({ id: 'p-cap', name: 'Cap', parts: [manyPart(MAX_RECOLORED_FACES_PER_COMMAND + 1)] })
    const over = setup(overStart)
    const rejected = over.api.execute(batch(0, [recolor({ partId: 'part-many' })]))
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.issues).toContainEqual(
        expect.objectContaining({ code: 'face-selector-too-large', path: 'commands[0].selector' }),
      )
    }
    expect(over.session.document).toBe(overStart)
    expect(over.session.revision).toBe(0)

    const atStart = createProject({ id: 'p-cap', name: 'Cap', parts: [manyPart(MAX_RECOLORED_FACES_PER_COMMAND)] })
    const at = setup(atStart)
    const accepted = at.api.execute(batch(0, [recolor({ partId: 'part-many' })]))
    expect(accepted.ok).toBe(true)
    if (accepted.ok) {
      expect(accepted.affected.faceIds).toHaveLength(MAX_RECOLORED_FACES_PER_COMMAND)
    }
    const faces = findPart(at.session.document, 'part-many').mesh.faces
    expect(faces[0].baseColor).toEqual(NEW)
    expect(faces[faces.length - 1].baseColor).toEqual(NEW)
  })

  it('executeAsync parity with execute', async () => {
    const sync = setup(mixedDocument())
    const asyncRun = setup(mixedDocument())
    const command = recolor({ partId: 'part-m', faceIndexRange: { start: 0, end: 5 } })
    const r1 = sync.api.execute(batch(0, [command]))
    expect(r1.ok).toBe(true)
    const r2 = await asyncRun.api.executeAsync(batch(0, [command]))
    expect(r2.ok).toBe(true)
    expect(paintState(asyncRun.session.document)).toEqual(paintState(sync.session.document))
    if (r1.ok && r2.ok) {
      expect(r2.affected).toEqual(r1.affected)
      expect(r2.revision).toBe(r1.revision)
    }
  })

  it('compact result reconciles with summary totals (face counts unchanged by a recolor)', () => {
    const { api } = setup(mixedDocument())
    const before = api.inspectDetails({ kind: 'summary' }) as {
      totals: { partCount: number; groupCount: number; faceCount: number; clipCount: number }
    }
    const result = api.execute(
      batch(0, [recolor({ faceIds: ['part-m-face-front', 'part-m-face-right'] })], {
        includeCompactResult: true,
      }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok || !result.compact) return
    const after = api.inspectDetails({ kind: 'summary' }) as typeof before
    expect(result.compact.totals).toEqual(after.totals)
    expect(result.compact.faceDelta).toBe(0)
    expect(result.compact.added.faceCount).toBe(0)
    expect(result.compact.removed.faceCount).toBe(0)
    expect(result.compact.totals.faceCount).toBe(before.totals.faceCount)
    expect(result.compact.revision).toBe(result.revision)
  })

  it('changes journal reconciles paint changes for solid and mapped faces', () => {
    const { api } = setup(mixedDocument())
    const result = api.execute(
      batch(0, [recolor({ faceIds: ['part-m-face-front', 'part-m-face-right'] })]),
    )
    expect(result.ok).toBe(true)
    const delta = api.inspectDetails({ kind: 'changes', sinceRevision: 0 }) as {
      paintChanges: Array<{ faceId: string; partId: string }>
      modifiedTextureIds: string[]
      resyncRequired?: boolean
    }
    expect(delta.resyncRequired).toBeFalsy()
    const painted = new Map(delta.paintChanges.map((c) => [c.faceId, c.partId]))
    // Solid face: baseColor diff. Mapped face: its texture changed.
    expect(painted.get('part-m-face-right')).toBe('part-m')
    expect(painted.get('part-m-face-front')).toBe('part-m')
    expect(delta.modifiedTextureIds).toContain(projectAtlasTextureId(0))
  })
})

// --- Solid-color consolidation proposal (4m0.11) -----------------------------

function nearMixedDocument(): ProjectDocument {
  const start = mixedDocument()
  return {
    ...start,
    parts: start.parts.map((part) =>
      part.id !== 'part-n'
        ? part
        : {
            ...part,
            mesh: {
              ...part.mesh,
              faces: part.mesh.faces.map((face) =>
                face.id === 'part-n-face-top'
                  ? { ...face, baseColor: [12, 22, 32, 255] as Rgba }
                  : face,
              ),
            },
          },
    ),
  }
}

describe('color-consolidation-proposal (4m0.11)', () => {
  it('produces repeatable recolor-faces batches, protects mapped faces and is undoable/redoable', () => {
    const start = nearMixedDocument()
    const { session, api } = setup(start)
    const textureId = projectAtlasTextureId(0)
    const bytesBefore = Array.from(findPart(start, 'part-m') ? start.textures[0].pixels : [])
    const query = {
      kind: 'color-consolidation-proposal' as const,
      maxChannelDelta: 2,
    }
    const first = api.inspectDetails(query) as ColorConsolidationProposalResult
    const second = api.inspectDetails(query) as ColorConsolidationProposalResult
    expect(first).toEqual(second)
    expect(first.status).toBe('ready')
    expect(first.batch?.commands).toEqual([
      {
        type: 'recolor-faces',
        selector: { faceIds: ['part-n-face-top'] },
        color: ORIG,
      },
    ])
    expect(first.exclusions.reasons.mapped).toBe(2)
    expect(first.changedFaceCount).toBe(1)
    expect(first.prospective?.modelCost.before.primitives).toBeGreaterThan(
      first.prospective?.modelCost.after.primitives ?? Infinity,
    )

    const mappedBefore = findPart(session.document, 'part-m').mesh.faces
    const beforePaint = paintState(session.document)
    const result = api.execute({ ...first.batch!, label: 'consolidate solids' })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision).toBe(1)
    expect(result.affected.faceIds).toEqual(['part-n-face-top'])
    expect(faceColors(session.document, 'part-n').get('part-n-face-top')).toEqual(ORIG)
    expect(faceColors(session.document, 'part-n').get('part-n-face-bottom')).toEqual(ORIG)
    // Mapped faces keep their baseColor, mapping and pixels.
    expect(findPart(session.document, 'part-m').mesh.faces).toEqual(mappedBefore)
    expect(Array.from(session.document.textures[0].pixels)).toEqual(bytesBefore)
    expectSlotSolid(session.document, textureId, 0, SLOT_A)
    expectSlotSolid(session.document, textureId, 1, SLOT_B)

    expect(session.undo()).toBe(true)
    expect(paintState(session.document)).toEqual(beforePaint)
    expect(session.redo()).toBe(true)
    expect(faceColors(session.document, 'part-n').get('part-n-face-top')).toEqual(ORIG)

    // Old proposal remains stale after history movement; rebasing it onto the
    // current revision still mismatches the generation/revision-bound digest.
    const stale = api.execute(first.batch!)
    expect(stale.ok).toBe(false)
    if (!stale.ok) expect(stale.code).toBe('stale-revision')
    const revisionBeforeMismatch = session.revision
    const rebased = api.execute({
      ...first.batch!,
      baseRevision: revisionBeforeMismatch,
    })
    expect(rebased.ok).toBe(false)
    if (!rebased.ok) {
      expect(rebased.issues).toContainEqual(
        expect.objectContaining({ code: 'digest-mismatch', path: 'previewDigest' }),
      )
    }
    expect(session.revision).toBe(revisionBeforeMismatch)
  })

  it('rejects selector-overflow plans atomically without mutation', () => {
    const overflowCount = MAX_RECOLORED_FACES_PER_COMMAND + 1
    const faces: Face[] = [
      ...Array.from({ length: overflowCount + 1 }, (_, i) => ({
        id: `rep-${i}`,
        vertexIds: ['part-big-v0', 'part-big-v1', 'part-big-v2', 'part-big-v3'],
        baseColor: [10, 10, 10, 255] as Rgba,
        textureId: null,
        slot: null,
        uvs: null,
      })),
      ...Array.from({ length: overflowCount }, (_, i) => ({
        id: `near-${i}`,
        vertexIds: ['part-big-v0', 'part-big-v1', 'part-big-v2', 'part-big-v3'],
        baseColor: [12, 10, 10, 255] as Rgba,
        textureId: null,
        slot: null,
        uvs: null,
      })),
    ]
    const start = createProject({
      id: 'p-big-proposal',
      name: 'Big proposal',
      parts: [
        createPart({
          id: 'part-big',
          name: 'Big',
          mesh: {
            vertices: CUBE_VERTS.slice(0, 4).map(([x, y, z], i) => ({
              id: `part-big-v${i}`,
              position: { x, y, z },
            })),
            faces,
          },
        }),
      ],
    })
    const { session, api } = setup(start)
    const result = api.inspectDetails({
      kind: 'color-consolidation-proposal',
      maxChannelDelta: 2,
    }) as ColorConsolidationProposalResult
    expect(result.status).toBe('blocked')
    expect(result.batch).toBeNull()
    expect(result.proposalDigest).toBeNull()
    expect(result.prospective).toBeNull()
    expect(result.blockers).toContainEqual(
      expect.objectContaining({ code: 'face-selector-too-large', path: 'commands[0].selector' }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})
