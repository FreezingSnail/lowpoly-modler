import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createPart,
  createProject,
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
import { exportProjectGlb } from '../export/exportGlb'
import {
  MAX_GRADIENT_STOPS,
  MAX_RECOLORED_FACES_PER_COMMAND,
  MAX_STRIPE_COLORS,
  validateEditBatch,
} from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

const ORIG: Rgba = [10, 20, 30, 255]
const BLACK: Rgba = [0, 0, 0, 255]
const WHITE: Rgba = [255, 255, 255, 255]
const SLOT_A: Rgba = [1, 1, 1, 255]
const SLOT_B: Rgba = [2, 2, 2, 255]
const SENTINEL: Rgba = [77, 88, 99, 255]
const RED: Rgba = [255, 0, 0, 255]
const GREEN: Rgba = [0, 255, 0, 255]
const BLUE: Rgba = [0, 0, 255, 255]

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

function cubePart(
  id: string,
  parentGroupId: string | null,
  mappedSlots: Readonly<Record<string, number>> = {},
  textureId: string | null = null,
): PartRecord {
  const faces = CUBE_FACES.map(([name, verts]) => {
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
    mesh: {
      vertices: CUBE_VERTS.map(([x, y, z], i) => ({
        id: `${id}-v${i}`,
        position: { x, y, z },
      })),
      faces,
    },
  })
}

/**
 * Row of quad faces, face k in plane x=xs[k] (centroid x exactly xs[k]),
 * each quad spanning y in [0,1], z in [0,1].
 */
function rowPart(id: string, xs: number[], baseColor: Rgba = ORIG): PartRecord {
  const vertices: PartRecord['mesh']['vertices'] = []
  const faces: PartRecord['mesh']['faces'] = []
  xs.forEach((x, k) => {
    const corners: Array<[number, number, number]> = [
      [x, 0, 0], [x, 1, 0], [x, 1, 1], [x, 0, 1],
    ]
    const ids = corners.map(([cx, cy, cz], j) => {
      const vid = `${id}-v${k * 4 + j}`
      vertices.push({ id: vid, position: { x: cx, y: cy, z: cz } })
      return vid
    })
    faces.push({
      id: `${id}-face-${k}`,
      vertexIds: ids,
      baseColor: [...baseColor] as Rgba,
      textureId: null,
      slot: null,
      uvs: null,
    })
  })
  return createPart({
    id,
    name: id,
    mesh: { vertices, faces },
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

/** part-m: front (slot 0) and top (slot 1) mapped; slot 2 sentinel; rest solid. */
function mixedDocument(): ProjectDocument {
  const textureId = projectAtlasTextureId(0)
  return createProject({
    id: 'p-mixed',
    name: 'Mixed',
    parts: [cubePart('part-m', null, { front: 0, top: 1 }, textureId)],
    textures: [atlasTexture([SLOT_A, SLOT_B, SENTINEL])],
  })
}

function rowDocument(xs: number[] = [0, 1, 2, 3, 4]): ProjectDocument {
  return createProject({ id: 'p-row', name: 'Row', parts: [rowPart('part-r', xs)] })
}

function setup(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

const batch = (baseRevision: number, commands: unknown[], extra: object = {}) => ({
  dslVersion: 1,
  baseRevision,
  ...extra,
  commands,
})

function gradient(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'paint-gradient',
    selector: { partId: 'part-r' },
    direction: { x: 1, y: 0, z: 0 },
    stops: [
      { offset: 0, color: BLACK },
      { offset: 1, color: WHITE },
    ],
    ...over,
  }
}

function stripes(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'paint-stripes',
    selector: { partId: 'part-r' },
    direction: { x: 1, y: 0, z: 0 },
    colors: [RED, BLUE],
    period: 0.5,
    ...over,
  }
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (!part) throw new Error(`missing part ${partId}`)
  return part
}

function faceColor(document: ProjectDocument, partId: string, faceId: string): Rgba {
  const face = findPart(document, partId).mesh.faces.find((f) => f.id === faceId)
  if (!face) throw new Error(`missing face ${faceId}`)
  return face.baseColor
}

function rowColors(document: ProjectDocument, partId = 'part-r'): Rgba[] {
  return findPart(document, partId).mesh.faces.map((f) => f.baseColor)
}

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

// --- DSL validation ----------------------------------------------------------

describe('paint-gradient / paint-stripes DSL validation', () => {
  const wrap = (c: unknown) => batch(0, [c])

  it('accepts valid gradient and stripes commands', () => {
    const forms: unknown[] = [
      gradient(),
      gradient({ selector: { faceIds: ['part-r-face-0'] } }),
      gradient({ stops: [{ offset: 0.25, color: BLACK }, { offset: 0.75, color: WHITE }] }),
      gradient({ direction: { x: -2, y: 0.5, z: 0 } }),
      stripes(),
      stripes({ phase: 0.25 }),
      stripes({ period: 1 }),
      stripes({ colors: [RED, GREEN, BLUE], period: 0.125, phase: 0 }),
    ]
    for (const form of forms) {
      expect(validateEditBatch(wrap(form)), JSON.stringify(form)).toEqual([])
    }
  })

  it('caps are the documented constants', () => {
    expect(MAX_GRADIENT_STOPS).toBe(32)
    expect(MAX_STRIPE_COLORS).toBe(32)
    expect(MAX_RECOLORED_FACES_PER_COMMAND).toBe(4096)
  })

  it('rejects malformed gradient commands with distinct codes and paths', () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ type: 'paint-gradient', direction: { x: 1, y: 0, z: 0 }, stops: [{ offset: 0, color: BLACK }, { offset: 1, color: WHITE }] }, 'missing-field', 'commands[0].selector'],
      [{ type: 'paint-gradient', selector: {}, stops: [{ offset: 0, color: BLACK }, { offset: 1, color: WHITE }] }, 'missing-field', 'commands[0].direction'],
      [{ type: 'paint-gradient', selector: {}, direction: { x: 1, y: 0, z: 0 } }, 'missing-field', 'commands[0].stops'],
      [{ ...gradient(), bogus: 1 }, 'unknown-field', 'commands[0].bogus'],
      [gradient({ direction: { x: 0, y: 0, z: 0 } }), 'invalid-gradient-direction', 'commands[0].direction'],
      [gradient({ direction: 'x' }), 'invalid-transform', 'commands[0].direction'],
      [gradient({ direction: { x: Infinity, y: 0, z: 0 } }), 'invalid-transform', 'commands[0].direction.x'],
      [gradient({ direction: { x: 1, y: 0 } }), 'invalid-transform', 'commands[0].direction.z'],
      [gradient({ selector: 'part-r' }), 'invalid-face-selector', 'commands[0].selector'],
      [gradient({ stops: 'bw' }), 'invalid-gradient-stop', 'commands[0].stops'],
      [gradient({ stops: [] }), 'invalid-gradient-stop', 'commands[0].stops'],
      [gradient({ stops: [{ offset: 0, color: BLACK }] }), 'invalid-gradient-stop', 'commands[0].stops'],
      [gradient({ stops: Array.from({ length: MAX_GRADIENT_STOPS + 1 }, (_, i) => ({ offset: i / (MAX_GRADIENT_STOPS + 1), color: BLACK })) }), 'invalid-gradient-stop', 'commands[0].stops'],
      [gradient({ stops: ['black', { offset: 1, color: WHITE }] }), 'invalid-gradient-stop', 'commands[0].stops[0]'],
      [gradient({ stops: [{ color: BLACK }, { offset: 1, color: WHITE }] }), 'missing-field', 'commands[0].stops[0].offset'],
      [gradient({ stops: [{ offset: 0 }, { offset: 1, color: WHITE }] }), 'missing-field', 'commands[0].stops[0].color'],
      [gradient({ stops: [{ offset: 0, color: BLACK, bogus: 1 }, { offset: 1, color: WHITE }] }), 'unknown-field', 'commands[0].stops[0].bogus'],
      [gradient({ stops: [{ offset: -0.1, color: BLACK }, { offset: 1, color: WHITE }] }), 'invalid-gradient-stop', 'commands[0].stops[0].offset'],
      [gradient({ stops: [{ offset: 0, color: BLACK }, { offset: 1.1, color: WHITE }] }), 'invalid-gradient-stop', 'commands[0].stops[1].offset'],
      [gradient({ stops: [{ offset: NaN, color: BLACK }, { offset: 1, color: WHITE }] }), 'invalid-gradient-stop', 'commands[0].stops[0].offset'],
      [gradient({ stops: [{ offset: 0, color: BLACK }, { offset: 0, color: WHITE }] }), 'invalid-gradient-stop', 'commands[0].stops[1].offset'],
      [gradient({ stops: [{ offset: 0.75, color: BLACK }, { offset: 0.25, color: WHITE }] }), 'invalid-gradient-stop', 'commands[0].stops[1].offset'],
      [gradient({ stops: [{ offset: 0, color: [1, 2, 3] }, { offset: 1, color: WHITE }] }), 'invalid-color', 'commands[0].stops[0].color'],
    ]
    for (const [command, code, path] of cases) {
      const issues = validateEditBatch(wrap(command))
      expect(issues, JSON.stringify(command).slice(0, 140)).toContainEqual(
        expect.objectContaining({ code, path }),
      )
    }
  })

  it('rejects malformed stripes commands with distinct codes and paths', () => {
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{ type: 'paint-stripes', selector: {}, direction: { x: 1, y: 0, z: 0 }, period: 0.5 }, 'missing-field', 'commands[0].colors'],
      [{ type: 'paint-stripes', selector: {}, direction: { x: 1, y: 0, z: 0 }, colors: [RED, BLUE] }, 'missing-field', 'commands[0].period'],
      [{ type: 'paint-stripes', selector: {}, colors: [RED, BLUE], period: 0.5 }, 'missing-field', 'commands[0].direction'],
      [{ ...stripes(), bogus: 1 }, 'unknown-field', 'commands[0].bogus'],
      [stripes({ direction: { x: 0, y: 0, z: 0 } }), 'invalid-gradient-direction', 'commands[0].direction'],
      [stripes({ colors: 'red-blue' }), 'invalid-stripe-palette', 'commands[0].colors'],
      [stripes({ colors: [] }), 'invalid-stripe-palette', 'commands[0].colors'],
      [stripes({ colors: [RED] }), 'invalid-stripe-palette', 'commands[0].colors'],
      [stripes({ colors: Array.from({ length: MAX_STRIPE_COLORS + 1 }, () => RED) }), 'invalid-stripe-palette', 'commands[0].colors'],
      [stripes({ colors: [RED, [1, 2, 3]] }), 'invalid-color', 'commands[0].colors[1]'],
      [stripes({ period: 0 }), 'invalid-stripe-period', 'commands[0].period'],
      [stripes({ period: -0.25 }), 'invalid-stripe-period', 'commands[0].period'],
      [stripes({ period: 1.5 }), 'invalid-stripe-period', 'commands[0].period'],
      [stripes({ period: NaN }), 'invalid-stripe-period', 'commands[0].period'],
      [stripes({ period: Infinity }), 'invalid-stripe-period', 'commands[0].period'],
      [stripes({ period: '0.5' }), 'invalid-stripe-period', 'commands[0].period'],
      [stripes({ phase: -0.1 }), 'invalid-stripe-phase', 'commands[0].phase'],
      [stripes({ phase: 1 }), 'invalid-stripe-phase', 'commands[0].phase'],
      [stripes({ phase: NaN }), 'invalid-stripe-phase', 'commands[0].phase'],
      [stripes({ phase: '0' }), 'invalid-stripe-phase', 'commands[0].phase'],
    ]
    for (const [command, code, path] of cases) {
      const issues = validateEditBatch(wrap(command))
      expect(issues, JSON.stringify(command).slice(0, 140)).toContainEqual(
        expect.objectContaining({ code, path }),
      )
    }
  })
})

// --- Gradient planner --------------------------------------------------------

describe('paint-gradient planner', () => {
  it('stops exact: extremes are the end stops, interior values are Math.round midpoints (alpha interpolated too)', () => {
    const { session, api } = setup(rowDocument())
    const result = api.execute(
      batch(0, [
        gradient({
          stops: [
            { offset: 0, color: [0, 0, 0, 0] },
            { offset: 1, color: [255, 255, 255, 255] },
          ],
        }),
      ]),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision).toBe(1)
    expect(result.affected.faceIds).toEqual([0, 1, 2, 3, 4].map((k) => `part-r-face-${k}`))
    // u = 0, .25, .5, .75, 1 -> round(255*u): 0, 64, 128, 191, 255.
    expect(rowColors(session.document)).toEqual([
      [0, 0, 0, 0],
      [64, 64, 64, 64],
      [128, 128, 128, 128],
      [191, 191, 191, 191],
      [255, 255, 255, 255],
    ])
    // Solid faces stay solid: no texture allocated.
    expect(session.document.textures).toEqual([])
    for (const face of findPart(session.document, 'part-r').mesh.faces) {
      expect(face.textureId).toBeNull()
    }
  })

  it('three stops: the middle stop is exact at its offset, quarters round per channel', () => {
    const { session, api } = setup(rowDocument())
    const result = api.execute(
      batch(0, [
        gradient({
          stops: [
            { offset: 0, color: RED },
            { offset: 0.5, color: GREEN },
            { offset: 1, color: BLUE },
          ],
        }),
      ]),
    )
    expect(result.ok).toBe(true)
    expect(rowColors(session.document)).toEqual([
      RED,
      [128, 128, 0, 255],
      GREEN,
      [0, 128, 128, 255],
      BLUE,
    ])
  })

  it('clamps outside the end offsets to the end stop colors', () => {
    const { session, api } = setup(rowDocument())
    const result = api.execute(
      batch(0, [
        gradient({
          stops: [
            { offset: 0.25, color: BLACK },
            { offset: 0.75, color: WHITE },
          ],
        }),
      ]),
    )
    expect(result.ok).toBe(true)
    // u=0 clamps to first stop; u=1 clamps to last; u=.5 is the exact midpoint.
    expect(rowColors(session.document)).toEqual([
      BLACK,
      BLACK,
      [128, 128, 128, 255],
      WHITE,
      WHITE,
    ])
  })

  it('reversed direction mirrors every face color exactly (u becomes 1-u)', () => {
    const fwd = setup(rowDocument())
    expect(fwd.api.execute(batch(0, [gradient()])).ok).toBe(true)
    const rev = setup(rowDocument())
    expect(
      rev.api.execute(batch(0, [gradient({ direction: { x: -1, y: 0, z: 0 } })])).ok,
    ).toBe(true)
    const fwdColors = rowColors(fwd.session.document)
    const revColors = rowColors(rev.session.document)
    for (let k = 0; k < 5; k += 1) {
      expect(revColors[k]).toEqual(fwdColors[4 - k])
    }
    expect(revColors[0]).toEqual(WHITE)
    expect(revColors[4]).toEqual(BLACK)
  })

  it('zero extent: a single face takes the u=0.5 colour, unchanged by reversing direction', () => {
    for (const dir of [{ x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }]) {
      const { session, api } = setup(rowDocument([3]))
      const result = api.execute(
        batch(0, [gradient({ direction: dir, selector: { partId: 'part-r' } })]),
      )
      expect(result.ok).toBe(true)
      expect(faceColor(session.document, 'part-r', 'part-r-face-0')).toEqual([128, 128, 128, 255])
    }
  })

  it('zero extent: faces on a plane perpendicular to direction all take u=0.5', () => {
    // Three faces all with centroid x=2 (a YZ plane), direction +X.
    const part = rowPart('part-p', [2, 2, 2])
    const doc = createProject({ id: 'p-plane', name: 'Plane', parts: [part] })
    const { session, api } = setup(doc)
    const result = api.execute(
      batch(0, [gradient({ selector: { partId: 'part-p' } })]),
    )
    expect(result.ok).toBe(true)
    expect(rowColors(session.document, 'part-p')).toEqual([
      [128, 128, 128, 255],
      [128, 128, 128, 255],
      [128, 128, 128, 255],
    ])
  })

  it('per-part normalization: each part extremes hit the exact end stops (documented part-boundary seam)', () => {
    const doc = createProject({
      id: 'p-seam',
      name: 'Seam',
      parts: [rowPart('part-a', [0, 1, 2, 3, 4]), rowPart('part-b', [100, 110])],
    })
    const { session, api } = setup(doc)
    const result = api.execute(batch(0, [gradient({ selector: {} })]))
    expect(result.ok).toBe(true)
    // Part-b reaches the exact end stops even though globally x=100 is far
    // past part-a's range: u is normalized per part, so a seam between parts
    // is the defined behavior.
    expect(rowColors(session.document, 'part-b')).toEqual([BLACK, WHITE])
    expect(rowColors(session.document, 'part-a')[0]).toEqual(BLACK)
    expect(rowColors(session.document, 'part-a')[4]).toEqual(WHITE)
    expect(rowColors(session.document, 'part-a')[2]).toEqual([128, 128, 128, 255])
  })

  it('mixed solid+mapped: solids take baseColor=C(u), mapped slots fill with C(u), baseColor untouched, neighbor texels intact', () => {
    const { session, api } = setup(mixedDocument())
    const textureId = projectAtlasTextureId(0)
    const sentinelBefore = slotPixels(session.document, textureId, 2)
    // Direction +Z: front centroid z=1 (u=1 -> white), top/right centroid z=0.5
    // (both the part minimum; u=0 -> black).
    const result = api.execute(
      batch(0, [
        gradient({
          selector: { faceIds: ['part-m-face-front', 'part-m-face-top', 'part-m-face-right'] },
          direction: { x: 0, y: 0, z: 1 },
        }),
      ]),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.affected.faceIds).toEqual([
      'part-m-face-front',
      'part-m-face-top',
      'part-m-face-right',
    ])
    expect(result.affected.textureIds).toEqual([textureId])
    expectSlotSolid(session.document, textureId, 0, WHITE)
    expectSlotSolid(session.document, textureId, 1, BLACK)
    // Texels outside the matched faces' UV polygons (neighbor slot 2) keep bytes.
    expect(slotPixels(session.document, textureId, 2)).toEqual(sentinelBefore)
    const byId = new Map(findPart(session.document, 'part-m').mesh.faces.map((f) => [f.id, f]))
    expect(byId.get('part-m-face-front')!.baseColor).toEqual(ORIG)
    expect(byId.get('part-m-face-top')!.baseColor).toEqual(ORIG)
    const right = byId.get('part-m-face-right')!
    expect(right.baseColor).toEqual(BLACK)
    expect(right.textureId).toBeNull()
    expect(session.document.textures).toHaveLength(1)
  })

  it('determinism: the same command on two fresh documents yields identical paint state and affected ids', () => {
    const command = gradient({
      stops: [
        { offset: 0, color: [12, 34, 56, 78] },
        { offset: 0.4, color: [200, 150, 100, 50] },
        { offset: 1, color: WHITE },
      ],
    })
    const a = setup(rowDocument())
    const b = setup(rowDocument())
    const ra = a.api.execute(batch(0, [command]))
    const rb = b.api.execute(batch(0, [command]))
    expect(ra.ok).toBe(true)
    expect(rb.ok).toBe(true)
    expect(paintState(b.session.document)).toEqual(paintState(a.session.document))
    if (ra.ok && rb.ok) expect(rb.affected).toEqual(ra.affected)
  })

  it('already-that-color and empty matches are no-ops (no revision bump, no affected ids)', () => {
    const { session, api } = setup(rowDocument([7]))
    // Single face: u=0.5; both stops equal the face's current colour ORIG.
    const same = api.execute(
      batch(0, [
        gradient({
          stops: [
            { offset: 0, color: ORIG },
            { offset: 1, color: ORIG },
          ],
        }),
      ]),
    )
    expect(same).toEqual({
      ok: true,
      revision: 0,
      affected: { partIds: [], faceIds: [] },
      label: null,
    })
    expect(session.revision).toBe(0)

    const emptyPart = createPart({ id: 'part-empty', name: 'Empty', mesh: { vertices: [], faces: [] } })
    const s2 = setup(createProject({ id: 'p-e', name: 'E', parts: [emptyPart] }))
    const empty = s2.api.execute(batch(0, [gradient({ selector: { partId: 'part-empty' } })]))
    expect(empty.ok).toBe(true)
    expect(s2.session.revision).toBe(0)
  })

  it('no partial paint: a broken mapped face mid-selection rejects the whole batch and good faces are provably unchanged', () => {
    // part-m: good mapped front (real atlas). part-x: front mapped to a
    // nonexistent texture. part-s: solid row face.
    const textureId = projectAtlasTextureId(0)
    const doc = createProject({
      id: 'p-atomic',
      name: 'Atomic',
      parts: [
        rowPart('part-s', [0]),
        cubePart('part-m', null, { front: 0 }, textureId),
        cubePart('part-x', null, { front: 0 }, textureId),
      ],
      textures: [atlasTexture([SLOT_A])],
    })
    const { session, api } = setup(doc)
    // Break the part-x mapping after construction (a document referencing
    // an unknown texture cannot be constructed directly).
    findPart(session.document, 'part-x').mesh.faces[0].textureId = 'tex-missing'
    const start = paintState(session.document)
    const result = api.execute(
      batch(0, [
        gradient({
          selector: {
            faceIds: ['part-s-face-0', 'part-m-face-front', 'part-x-face-front'],
          },
        }),
      ]),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: 'missing-texture', path: 'commands[0].selector' }),
    )
    // Committed document, revision and paint state are exactly the start state:
    // neither the good solid baseColor nor the good mapped slot moved.
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(paintState(session.document)).toEqual(start)
    expect(faceColor(session.document, 'part-s', 'part-s-face-0')).toEqual(ORIG)
    expectSlotSolid(session.document, textureId, 0, SLOT_A)
  })

  it('a face referencing a missing vertex rejects untouched (no centroid)', () => {
    const part = rowPart('part-r', [0, 1])
    const doc = createProject({ id: 'p-mv', name: 'MV', parts: [part] })
    const { session, api } = setup(doc)
    // Break the corner reference after construction (an unknown vertex
    // cannot be referenced by a freshly validated document).
    findPart(session.document, 'part-r').mesh.faces[1].vertexIds = [
      ...findPart(session.document, 'part-r').mesh.faces[1].vertexIds.slice(0, 3),
      'part-r-v-gone',
    ]
    const result = api.execute(batch(0, [gradient()]))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: 'unknown-vertex', path: 'commands[0].selector' }),
    )
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
  })

  it('nested lock: a locked part inside the scoped group rejects atomically', () => {
    const doc = createProject({
      id: 'p-lock',
      name: 'Lock',
      groups: [
        createGroup({ id: 'g-band', name: 'Band' }),
        createGroup({ id: 'g-inner', name: 'Inner', parentGroupId: 'g-band' }),
      ],
      parts: [
        (() => { const p = rowPart('part-a', [0, 1]); return { ...p, parentGroupId: 'g-band' } })(),
        (() => { const p = rowPart('part-b', [0, 1]); return { ...p, parentGroupId: 'g-inner' } })(),
      ],
    })
    const { session, api } = setup(doc, ['part-b'])
    const before = paintState(doc)
    const result = api.execute(
      batch(0, [gradient({ selector: { groupId: 'g-band', includeDescendants: true } })]),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: 'part-locked', path: 'commands[0].selector' }),
    )
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(paintState(session.document)).toEqual(before)
  })

  it('matched cap: more than MAX_RECOLORED_FACES_PER_COMMAND rejects with face-selector-too-large untouched', () => {
    const count = MAX_RECOLORED_FACES_PER_COMMAND + 1
    const part = rowPart('part-many', Array.from({ length: count }, (_, i) => i))
    const doc = createProject({ id: 'p-cap', name: 'Cap', parts: [part] })
    const { session, api } = setup(doc)
    const result = api.execute(batch(0, [gradient({ selector: { partId: 'part-many' } })]))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: 'face-selector-too-large', path: 'commands[0].selector' }),
    )
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
  })

  it('one undo step per command, executeAsync parity, compact reconcile and journal paint changes', async () => {
    const make = () => {
      const textureId = projectAtlasTextureId(0)
      const doc = createProject({
        id: 'p-mixed',
        name: 'Mixed',
        parts: [cubePart('part-m', null, { front: 0, top: 1 }, textureId)],
        textures: [atlasTexture([SLOT_A, SLOT_B, SENTINEL])],
      })
      return setup(doc)
    }
    const command = gradient({
      selector: { faceIds: ['part-m-face-front', 'part-m-face-right'] },
      direction: { x: 0, y: 0, z: 1 },
    })

    // Undo/redo: exactly one step for the gradient command.
    const s1 = make()
    const startState = paintState(s1.session.document)
    expect(s1.api.execute(batch(0, [command])).ok).toBe(true)
    const paintedState = paintState(s1.session.document)
    expect(s1.session.undo()).toBe(true)
    expect(paintState(s1.session.document)).toEqual(startState)
    expect(s1.session.redo()).toBe(true)
    expect(paintState(s1.session.document)).toEqual(paintedState)

    // executeAsync parity with execute.
    const a = make()
    const b = make()
    const ra = a.api.execute(batch(0, [command]))
    const rb = await b.api.executeAsync(batch(0, [command]))
    expect(ra.ok).toBe(true)
    expect(rb.ok).toBe(true)
    expect(paintState(b.session.document)).toEqual(paintState(a.session.document))
    if (ra.ok && rb.ok) {
      expect(rb.affected).toEqual(ra.affected)
      expect(rb.revision).toBe(ra.revision)
    }

    // Compact reconcile + journal in one pass on the sync run.
    const c = make()
    const result = c.api.execute(batch(0, [command], { includeCompactResult: true }))
    expect(result.ok).toBe(true)
    if (!result.ok || !result.compact) throw new Error('expected compact result')
    const after = c.api.inspectDetails({ kind: 'summary' }) as {
      totals: { partCount: number; groupCount: number; faceCount: number; clipCount: number }
    }
    expect(result.compact.totals).toEqual(after.totals)
    expect(result.compact.faceDelta).toBe(0)
    expect(result.compact.added.faceCount).toBe(0)
    expect(result.compact.removed.faceCount).toBe(0)
    const delta = c.api.inspectDetails({ kind: 'changes', sinceRevision: 0 }) as {
      paintChanges: Array<{ faceId: string; partId: string }>
      modifiedTextureIds: string[]
      resyncRequired?: boolean
    }
    expect(delta.resyncRequired).toBeFalsy()
    const painted = new Map(delta.paintChanges.map((ch) => [ch.faceId, ch.partId]))
    expect(painted.get('part-m-face-front')).toBe('part-m')
    expect(painted.get('part-m-face-right')).toBe('part-m')
    expect(delta.modifiedTextureIds).toContain(projectAtlasTextureId(0))
  })
})

// --- Stripes planner ---------------------------------------------------------

describe('paint-stripes planner', () => {
  const A: Rgba = [200, 0, 0, 255]
  const B: Rgba = [0, 0, 200, 255]
  const C: Rgba = [0, 200, 0, 255]

  it('two colours: floor((u+phase)/period) cycles exactly on the known-u row', () => {
    const { session, api } = setup(rowDocument())
    const result = api.execute(batch(0, [stripes({ colors: [A, B], period: 0.5 })]))
    expect(result.ok).toBe(true)
    // u = 0,.25,.5,.75,1 -> stripes 0,0,1,1,2 -> A A B B A (2 mod 2 = 0).
    expect(rowColors(session.document)).toEqual([A, A, B, B, A])
  })

  it('three colours cycle, and u exactly on a period multiple takes the higher stripe (floor)', () => {
    const { session, api } = setup(rowDocument())
    const result = api.execute(batch(0, [stripes({ colors: [A, B, C], period: 0.25 })]))
    expect(result.ok).toBe(true)
    // u = 0,.25,.5,.75,1 -> stripes 0,1,2,3,4 -> A B C A B. The u=0.5 face
    // sits exactly on 2*period and takes stripe 2 (C), not stripe 1.
    expect(rowColors(session.document)).toEqual([A, B, C, A, B])
    expect(faceColor(session.document, 'part-r', 'part-r-face-2')).toEqual(C)
  })

  it('phase shifts the assignment across the boundary', () => {
    const { session, api } = setup(rowDocument())
    const result = api.execute(
      batch(0, [stripes({ colors: [A, B], period: 0.5, phase: 0.25 })]),
    )
    expect(result.ok).toBe(true)
    // (u+0.25)/0.5 floors: 0,1,1,2,2 -> A B B A A.
    expect(rowColors(session.document)).toEqual([A, B, B, A, A])
  })

  it('period 1 with phase 0 paints every face colors[0]', () => {
    const { session, api } = setup(rowDocument())
    const result = api.execute(batch(0, [stripes({ colors: [A, B, C], period: 1 })]))
    expect(result.ok).toBe(true)
    expect(rowColors(session.document)).toEqual([A, A, A, A, A])
  })

  it('reversed direction mirrors the stripe assignment', () => {
    const { session, api } = setup(rowDocument())
    const result = api.execute(
      batch(0, [stripes({ colors: [A, B], period: 0.5, direction: { x: -1, y: 0, z: 0 } })]),
    )
    expect(result.ok).toBe(true)
    // u' = 1, .75, .5, .25, 0 -> stripes 2,1,1,0,0 -> A B B A A.
    expect(rowColors(session.document)).toEqual([A, B, B, A, A])
  })

  it('stripes share recolor semantics: mapped slots fill flat, solids take baseColor, mapped baseColor untouched', () => {
    const { session, api } = setup(mixedDocument())
    const textureId = projectAtlasTextureId(0)
    // Direction +Z, period 0.5: front u=1 -> stripe 2 -> colors[0]; top u=0 -> stripe 0; right u=0.
    const result = api.execute(
      batch(0, [
        stripes({
          selector: { faceIds: ['part-m-face-front', 'part-m-face-top', 'part-m-face-right'] },
          direction: { x: 0, y: 0, z: 1 },
          colors: [RED, BLUE],
          period: 0.5,
        }),
      ]),
    )
    expect(result.ok).toBe(true)
    expectSlotSolid(session.document, textureId, 0, RED)
    expectSlotSolid(session.document, textureId, 1, RED)
    expect(faceColor(session.document, 'part-m', 'part-m-face-front')).toEqual(ORIG)
    expect(faceColor(session.document, 'part-m', 'part-m-face-right')).toEqual(RED)
  })

  it('stripes atomicity: broken mapped texture mid-selection leaves committed paint unchanged', () => {
    const textureId = projectAtlasTextureId(0)
    const doc = createProject({
      id: 'p-atomic2',
      name: 'Atomic2',
      parts: [
        rowPart('part-s', [0]),
        cubePart('part-m', null, { front: 0 }, textureId),
        cubePart('part-x', null, { front: 0 }, textureId),
      ],
      textures: [atlasTexture([SLOT_A])],
    })
    const { session, api } = setup(doc)
    findPart(session.document, 'part-x').mesh.faces[0].textureId = 'tex-missing'
    const start = paintState(session.document)
    const result = api.execute(
      batch(0, [
        stripes({
          selector: { faceIds: ['part-s-face-0', 'part-m-face-front', 'part-x-face-front'] },
        }),
      ]),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: 'missing-texture', path: 'commands[0].selector' }),
    )
    expect(session.document).toBe(doc)
    expect(session.revision).toBe(0)
    expect(paintState(session.document)).toEqual(start)
  })
})

// --- GLB export canvas stubs (pattern from createArc.test.ts) ----------------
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
    return encodePng({ width: this.image.width, height: this.image.height, data: this.image.data, channels: 4, depth: 8 })
  }
}
class TestCanvas {
  width = 1
  height = 1
  private readonly context = new TestCanvasContext()
  getContext(): TestCanvasContext { return this.context }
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
    void blob.arrayBuffer().then((buffer) => { this.result = buffer; this.onloadend?.() })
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

// --- Demo --------------------------------------------------------------------

describe('bulk paint demo', () => {
  it('shades a 512-face planet and stripes a second sphere in <=5 authored commands (612-command baseline avoided)', async () => {
    // Baseline: the original one-command-per-face workflow needed 612
    // authored commands for one gradient. This demo authors 4 commands:
    // create planet, gradient, create stripe sphere, stripes.
    const doc = createProject({ id: 'p-planet', name: 'Planet' })
    const { session, api } = setup(doc)
    const commands: unknown[] = [
      {
        type: 'add-part',
        primitive: 'sphere',
        segments: 32,
        position: { x: 0, y: 0, z: 0 },
        name: 'Planet',
      },
      {
        type: 'paint-gradient',
        selector: { partId: 'part-sphere-r0-0' },
        direction: { x: 0, y: 1, z: 0 },
        stops: [
          { offset: 0, color: [10, 10, 40, 255] },
          { offset: 1, color: [255, 200, 80, 255] },
        ],
      },
      {
        type: 'add-part',
        primitive: 'sphere',
        segments: 8,
        position: { x: 3, y: 0, z: 0 },
        name: 'Stripeball',
      },
      {
        type: 'paint-stripes',
        selector: { partId: 'part-sphere-r0-2' },
        direction: { x: 0, y: 1, z: 0 },
        colors: [RED, WHITE],
        period: 0.25,
      },
    ]
    expect(commands.length).toBeLessThanOrEqual(5)
    const result = api.execute(batch(0, commands))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision).toBe(1)

    const planet = findPart(session.document, 'part-sphere-r0-0')
    // segments=32 sphere: 32 top + 32 bottom pole fans + 14 bands * 32 = 512.
    expect(planet.mesh.faces).toHaveLength(512)
    const south: Rgba = [10, 10, 40, 255]
    const north: Rgba = [255, 200, 80, 255]
    const colorOf = (part: PartRecord, faceId: string) =>
      part.mesh.faces.find((f) => f.id === faceId)!.baseColor
    // North pole fan = max projection (u=1, exact last stop); south = min.
    expect(colorOf(planet, 'part-sphere-r0-0-face-top-0')).toEqual(north)
    expect(colorOf(planet, 'part-sphere-r0-0-face-bottom-0')).toEqual(south)
    expect(north).not.toEqual(south)

    const stripeball = findPart(session.document, 'part-sphere-r0-2')
    const stripeColors = new Set(stripeball.mesh.faces.map((f) => f.baseColor.join(',')))
    expect(stripeColors).toEqual(new Set([RED.join(','), WHITE.join(',')]))
    // Alternation along +Y: top fan (u=1 -> stripe 4 -> colors[0]) vs the
    // lowest band (u~0.28 -> stripe 1 -> colors[1]).
    expect(colorOf(stripeball, 'part-sphere-r0-2-face-top-0')).toEqual(RED)
    expect(colorOf(stripeball, 'part-sphere-r0-2-face-band-0-0')).toEqual(WHITE)

    // Exported GLB carries both planet nodes.
    const bytes = new Uint8Array(await exportProjectGlb(session.document))
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    expect(view.getUint32(0, true)).toBe(0x46546c67)
    const jsonLen = view.getUint32(12, true)
    const json = JSON.parse(
      new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)).replace(/\0+$/u, ''),
    )
    const names = (json.nodes ?? []).map((n: { name?: string }) => n.name)
    expect(names).toContain('Planet')
    expect(names.some((n: string) => n !== undefined && n.startsWith('Stripeball'))).toBe(true)
  })
})
