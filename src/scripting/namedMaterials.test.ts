import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { encode as encodePng } from 'fast-png'
import {
  createGroup,
  createPart,
  createProject,
  resolveAlphaMode,
  resolveEmissive,
  resolveFaceAppearanceColor,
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
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import {
  parseProjectManifest,
  serializeProjectManifest,
} from '../storage/projectManifest'
import { exportProjectGlb } from '../export/exportGlb'
import { derivePartGeometry } from '../viewport/meshGeometry'
import {
  validateEditBatch,
  type ChangesInspectionResult,
  type FacesInspectionResult,
  type SummaryInspectionResult,
} from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'
import { resolveMaterialInspector } from '../ui/materialInspectorModel'

const ORIG: Rgba = [10, 20, 30, 255]
const MAT_A: Rgba = [200, 30, 90, 255]
const MAT_B: Rgba = [40, 180, 120, 255]
const PAINT: Rgba = [250, 220, 40, 255]
const SLOT_A: Rgba = [1, 1, 1, 255]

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
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 1, y: 1, z: 1 },
      pivot: { x: 0, y: 0, z: 0 },
    },
    mesh: {
      vertices: CUBE_VERTS.map(([x, y, z], i) => ({
        id: `${id}-v${i}`,
        position: { x, y, z },
      })),
      faces,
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

/** Three solid assemblies: part-a/part-b in g-band, part-c at root. */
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

/** part-m: front mapped (slot 0); rest solid. part-n solid. */
function mixedDocument(): ProjectDocument {
  const textureId = projectAtlasTextureId(0)
  return createProject({
    id: 'p-mixed',
    name: 'Mixed',
    parts: [
      cubePart('part-m', null, { front: 0 }, textureId),
      cubePart('part-n', null),
    ],
    textures: [atlasTexture([SLOT_A])],
  })
}

const TITANIUM_RGBA: Rgba = [184, 196, 206, 255]
const GRAPHITE_RGBA: Rgba = [47, 52, 56, 255]
const GLASS_RGBA: Rgba = [136, 204, 221, 128]
const NORMAL_MAP_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])

/**
 * Two assemblies (assembly-a, assembly-b) with a shared mapped/normal-mapped
 * hull part, protected glass and an emissive bridge material. Used to exercise
 * the same explicit palette finishes across separate specialist handoffs.
 */
function paletteDocument(): ProjectDocument {
  const textureId = projectAtlasTextureId(0)
  const texture = atlasTexture([SLOT_A])
  const normalMap = {
    kind: 'png' as const,
    enabled: true,
    strength: 1.25,
    sourceBytes: NORMAL_MAP_BYTES.slice(),
    width: texture.width,
    height: texture.height,
  }
  const withMaterial = (part: PartRecord, materialId: string): PartRecord => ({
    ...part,
    mesh: {
      ...part.mesh,
      faces: part.mesh.faces.map((face) => ({ ...face, materialId })),
    },
  })
  return createProject({
    id: 'p-palette',
    name: 'Palette',
    groups: [
      createGroup({ id: 'assembly-a', name: 'Assembly A' }),
      createGroup({ id: 'assembly-b', name: 'Assembly B' }),
    ],
    parts: [
      cubePart('ti-a', 'assembly-a', { front: 0 }, textureId),
      cubePart('gr-a', 'assembly-a'),
      cubePart('ti-b', 'assembly-b'),
      cubePart('gr-b', 'assembly-b'),
      withMaterial(cubePart('bridge', null), 'bridge-light-0'),
      withMaterial(cubePart('glass', null), 'glass-pane'),
    ],
    textures: [{ ...texture, ownerPartId: 'ti-a', normalMap }],
    materials: [
      {
        id: 'bridge-light-0',
        name: 'Bridge forward glass',
        color: [12, 122, 171, 255],
        emissive: [0.018, 0.48, 0.67],
        emissiveStrength: 1.55,
      },
      {
        id: 'glass-pane',
        name: 'Protected observation glass',
        color: [...GLASS_RGBA] as Rgba,
        alphaMode: 'BLEND',
      },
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

const batch = (baseRevision: number, commands: unknown[], extra: object = {}) => ({
  dslVersion: 1,
  baseRevision,
  ...extra,
  commands,
})

const createMat = (color: Rgba = MAT_A) => ({
  type: 'create-material',
  materialId: 'mat-red',
  name: 'Red',
  color,
})
const assign = (selector: unknown, materialId: unknown = 'mat-red') => ({
  type: 'assign-material',
  selector,
  materialId,
})
const detach = (selector: unknown) => ({ type: 'detach-material', selector })
const updateMat = (fields: object) => ({ type: 'update-material', materialId: 'mat-red', ...fields })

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

const materialIdOf = (document: ProjectDocument, faceId: string): string | null =>
  faceOf(document, faceId).materialId ?? null

const resolved = (document: ProjectDocument, faceId: string): Rgba =>
  resolveFaceAppearanceColor(document, faceOf(document, faceId))

function slotPixel(document: ProjectDocument, textureId: string, slot: number): Rgba {
  const texture = document.textures.find((candidate) => candidate.id === textureId)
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

// --- DSL validation ----------------------------------------------------------

describe('named material DSL validation', () => {
  it('accepts the five material commands', () => {
    expect(
      validateEditBatch(
        batch(0, [
          createMat(),
          assign({ partId: 'part-a' }),
          updateMat({ color: MAT_B }),
          detach({ partId: 'part-a' }),
          { type: 'delete-material', materialId: 'mat-red' },
        ]),
      ),
    ).toEqual([])
  })

  it('rejects malformed create-material shapes', () => {
    expect(issuesOf([{ type: 'create-material', name: 'X', color: MAT_A }])).toContainEqual({
      code: 'missing-field',
      path: 'commands[0].materialId',
    })
    expect(issuesOf([createMat()]).length).toBe(0)
    expect(
      issuesOf([{ ...createMat(), materialId: 'bad id!' }])[0].path,
    ).toBe('commands[0].materialId')
    expect(issuesOf([{ type: 'create-material', materialId: 'm1', color: MAT_A }])).toContainEqual({
      code: 'missing-field',
      path: 'commands[0].name',
    })
    expect(issuesOf([{ ...createMat(), color: [1, 2, 999, 255] }])).toContainEqual({
      code: 'invalid-color',
      path: 'commands[0].color[2]',
    })
    expect(issuesOf([{ ...createMat(), bogus: 1 }])).toContainEqual({
      code: 'unknown-field',
      path: 'commands[0].bogus',
    })
  })

  it('rejects update-material without name or color, and bad reference ids', () => {
    expect(issuesOf([{ type: 'update-material', materialId: 'mat-red' }])).toContainEqual({
      code: 'invalid-material-update',
      path: 'commands[0].type',
    })
    expect(issuesOf([updateMat({ name: '   ' })])).toContainEqual({
      code: 'invalid-name',
      path: 'commands[0].name',
    })
    expect(issuesOf([{ type: 'delete-material' }])).toContainEqual({
      code: 'missing-field',
      path: 'commands[0].materialId',
    })
    expect(issuesOf([{ type: 'delete-material', materialId: '' }])[0].code).toBe('invalid-id')
  })

  it('rejects assign/detach without selector or materialId', () => {
    expect(issuesOf([{ type: 'assign-material', materialId: 'mat-red' }])).toContainEqual({
      code: 'missing-field',
      path: 'commands[0].selector',
    })
    expect(issuesOf([{ type: 'assign-material', selector: {} }])).toContainEqual({
      code: 'missing-field',
      path: 'commands[0].materialId',
    })
    expect(issuesOf([{ type: 'detach-material' }])).toContainEqual({
      code: 'missing-field',
      path: 'commands[0].selector',
    })
    expect(issuesOf([{ ...detach({}), extra: 1 }])).toContainEqual({
      code: 'unknown-field',
      path: 'commands[0].extra',
    })
  })
})

// --- Paint allocation keeps bindings -------------------------------------------

describe('make-face-paintable preserves named-material bindings', () => {
  it('assign-material before make-face-paintable keeps the binding and inspector resolution', () => {
    const { session, api } = setup(bandDocument())
    const faceId = 'part-a-face-front'
    const result = api.execute(
      batch(0, [
        createMat(),
        assign({ faceIds: [faceId] }),
        { type: 'make-face-paintable', faceId },
      ]),
    )
    expect(result.ok).toBe(true)
    const face = faceOf(session.document, faceId)
    expect(face.textureId).not.toBeNull()
    expect(face.slot).not.toBeNull()
    expect(materialIdOf(session.document, faceId)).toBe('mat-red')
    expect(resolved(session.document, faceId)).toEqual(ORIG)

    const inspector = resolveMaterialInspector(
      session.document,
      [faceId],
      createPartViewState(),
    )
    expect(inspector.kind).toBe('bound')
    if (inspector.kind === 'bound') {
      expect(inspector.materialId).toBe('mat-red')
      expect(inspector.record.name).toBe('Red')
      expect(inspector.record.color).toEqual(MAT_A)
      expect(inspector.hasTexturedUsers).toBe(true)
    }
  })
})

// --- Shared update / detach ----------------------------------------------------

describe('shared material updates and local detach', () => {
  it('one material assigned to three assemblies updates all three resolved colours', () => {
    const { session, api } = setup(bandDocument())
    expect(api.execute(batch(0, [createMat(), assign({})])).ok).toBe(true)
    for (const partId of ['part-a', 'part-b', 'part-c']) {
      expect(resolved(session.document, `${partId}-face-front`)).toEqual(MAT_A)
      expect(faceOf(session.document, `${partId}-face-front`).baseColor).toEqual(ORIG)
    }
    expect(api.execute(batch(1, [updateMat({ color: MAT_B })])).ok).toBe(true)
    for (const partId of ['part-a', 'part-b', 'part-c']) {
      expect(resolved(session.document, `${partId}-face-top`)).toEqual(MAT_B)
    }
    expect(session.document.materials).toEqual([
      { id: 'mat-red', name: 'Red', color: MAT_B },
    ])
  })

  it('detach one assembly via selector; the next update affects only the rest', () => {
    const { session, api } = setup(bandDocument())
    expect(api.execute(batch(0, [createMat(), assign({})])).ok).toBe(true)
    const detachResult = api.execute(batch(1, [detach({ partId: 'part-b' })]))
    expect(detachResult.ok).toBe(true)
    expect(materialIdOf(session.document, 'part-b-face-front')).toBeNull()
    expect(resolved(session.document, 'part-b-face-front')).toEqual(ORIG)
    expect(materialIdOf(session.document, 'part-a-face-front')).toBe('mat-red')

    expect(api.execute(batch(2, [updateMat({ color: MAT_B })])).ok).toBe(true)
    expect(resolved(session.document, 'part-a-face-front')).toEqual(MAT_B)
    expect(resolved(session.document, 'part-c-face-front')).toEqual(MAT_B)
    expect(resolved(session.document, 'part-b-face-front')).toEqual(ORIG)
  })

  it('detach leaves unassigned faces unchanged and unrecorded', () => {
    const { session, api } = setup(bandDocument())
    const result = api.execute(batch(0, [createMat(), detach({ partId: 'part-a' })]))
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.affected.faceIds).toEqual([])
      expect(result.affected.materialIds).toEqual(['mat-red'])
    }
    expect(materialIdOf(session.document, 'part-a-face-front')).toBeNull()
  })

  it('update-material rename alone is stored and identical updates are no-ops', () => {
    const { session, api } = setup(bandDocument())
    expect(api.execute(batch(0, [createMat()])).ok).toBe(true)
    expect(api.execute(batch(1, [updateMat({ name: 'Crimson' })])).ok).toBe(true)
    expect(session.document.materials?.[0].name).toBe('Crimson')
    const before = session.document
    const result = api.execute(batch(2, [updateMat({ name: 'Crimson', color: MAT_A })]))
    expect(result.ok).toBe(true)
    expect(session.revision).toBe(2)
    expect(session.document).toBe(before)
  })
})

// --- Missing ids ----------------------------------------------------------------

describe('material id failures are atomic', () => {
  it('unknown material rejects assign/update/delete and leaves the document untouched', () => {
    const start = bandDocument()
    const { session, api } = setup(start)
    for (const command of [
      assign({ partId: 'part-a' }, 'nope'),
      { type: 'update-material', materialId: 'nope', color: MAT_B },
      { type: 'delete-material', materialId: 'nope' },
    ]) {
      const result = api.execute(batch(0, [command]))
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.issues[0].code).toBe('unknown-material')
        expect(result.issues[0].path).toBe('commands[0].materialId')
      }
      expect(session.document).toBe(start)
      expect(session.revision).toBe(0)
    }
  })

  it('duplicate create rejects with duplicate-material', () => {
    const { session, api } = setup(bandDocument())
    expect(api.execute(batch(0, [createMat()])).ok).toBe(true)
    const result = api.execute(batch(1, [createMat(MAT_B)]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues[0].code).toBe('duplicate-material')
      expect(result.issues[0].path).toBe('commands[0].materialId')
    }
    expect(session.document.materials).toHaveLength(1)
  })

  it('missing and renamed material ids fail atomically; display-name rename keeps the stored id', () => {
    const { session, api } = setup(bandDocument())
    expect(api.execute(batch(0, [createMat()])).ok).toBe(true)
    // Renaming the display name leaves the stable materialId binding intact.
    expect(api.execute(batch(1, [updateMat({ name: 'Crimson' })])).ok).toBe(true)
    expect(api.execute(batch(2, [assign({ partId: 'part-a' }, 'mat-red')])).ok).toBe(true)
    const displayNameAssign = api.execute(batch(3, [assign({ partId: 'part-b' }, 'Crimson')]))
    expect(displayNameAssign.ok).toBe(false)
    if (!displayNameAssign.ok) {
      expect(displayNameAssign.issues[0].code).toBe('unknown-material')
      expect(displayNameAssign.issues[0].path).toBe('commands[0].materialId')
    }
    expect(session.revision).toBe(3)

    // Recreating the material under a new id is a renamed id: the old palette
    // binding stops resolving and the new id works.
    expect(api.execute(batch(3, [detach({ partId: 'part-a' })])).ok).toBe(true)
    expect(api.execute(batch(4, [{ type: 'delete-material', materialId: 'mat-red' }])).ok).toBe(true)
    expect(
      api.execute(
        batch(5, [
          {
            type: 'create-material',
            materialId: 'mat-red-v2',
            name: 'Crimson',
            color: MAT_A,
          },
        ]),
      ).ok,
    ).toBe(true)
    const before = session.document
    for (const command of [
      assign({ partId: 'part-a' }, 'mat-red'),
      { type: 'update-material', materialId: 'mat-red', color: MAT_B },
    ]) {
      const failed = api.execute(batch(6, [command]))
      expect(failed.ok).toBe(false)
      if (!failed.ok) expect(failed.issues[0].code).toBe('unknown-material')
      expect(session.document).toBe(before)
      expect(session.revision).toBe(6)
    }
    expect(api.execute(batch(6, [assign({ partId: 'part-a' }, 'mat-red-v2')])).ok).toBe(true)
    expect(resolved(session.document, 'part-a-face-front')).toEqual(MAT_A)
  })

  it('incompatible emissions reject; emission-preserving palette updates keep bridge emission', () => {
    const { session, api } = setup(paletteDocument())
    const before = session.document
    // Unlit + non-black emission is an incompatible appearance combination.
    const invalid = batch(0, [
      {
        type: 'create-material',
        materialId: 'finish-emissive',
        name: 'Finish emissive',
        color: [255, 255, 255, 255],
        unlit: true,
        emissive: [0.5, 0.25, 0.1],
      },
    ])
    expect(issuesOf(invalid.commands)[0]).toEqual({
      code: 'invalid-material-appearance',
      path: 'commands[0].emissive',
    })
    expect(api.execute(invalid).ok).toBe(false)
    expect(session.document).toBe(before)

    // Updating only colour on an emissive material keeps its emission intact.
    const bridgeBefore = findPart(session.document, 'bridge')
    const emissiveBefore = resolveEmissive(
      session.document,
      findPart(session.document, 'bridge').mesh.faces[0],
    )
    expect(emissiveBefore).toEqual([0.018, 0.48, 0.67])
    expect(
      api.execute(
        batch(0, [
          {
            type: 'update-material',
            materialId: 'bridge-light-0',
            color: [20, 130, 180, 255],
          },
        ]),
      ).ok,
    ).toBe(true)
    expect(findPart(session.document, 'bridge')).toEqual(bridgeBefore)
    expect(
      resolveEmissive(
        session.document,
        findPart(session.document, 'bridge').mesh.faces[0],
      ),
    ).toEqual([0.018, 0.48, 0.67])
    const record = session.document.materials!.find(
      (material) => material.id === 'bridge-light-0',
    )!
    expect(record.color).toEqual([20, 130, 180, 255])
    expect(record.emissive).toEqual([0.018, 0.48, 0.67])
    expect(record.emissiveStrength).toBe(1.55)

    // Protected glass stays transparent under colour-only updates.
    expect(
      api.execute(
        batch(1, [
          {
            type: 'update-material',
            materialId: 'glass-pane',
            color: [...GLASS_RGBA] as Rgba,
          },
        ]),
      ).ok,
    ).toBe(true)
    const glass = session.document.materials!.find(
      (material) => material.id === 'glass-pane',
    )!
    expect(glass.alphaMode).toBe('BLEND')
    expect(resolveAlphaMode(session.document, findPart(session.document, 'glass').mesh.faces[0])).toBe(
      'BLEND',
    )
  })

  it('delete while referenced rejects with material-in-use, then succeeds after detach-all', () => {
    const { session, api } = setup(bandDocument())
    expect(api.execute(batch(0, [createMat(), assign({ partId: 'part-a' })])).ok).toBe(true)
    const blocked = api.execute(batch(1, [{ type: 'delete-material', materialId: 'mat-red' }]))
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) {
      expect(blocked.issues[0].code).toBe('material-in-use')
      expect(blocked.issues[0].path).toBe('commands[0].materialId')
    }
    expect(session.document.materials).toHaveLength(1)

    expect(
      api.execute(
        batch(1, [detach({ partId: 'part-a' }), { type: 'delete-material', materialId: 'mat-red' }]),
      ).ok,
    ).toBe(true)
    expect(session.document.materials).toEqual([])
  })
})

// --- Precedence ------------------------------------------------------------------

describe('appearance precedence', () => {
  it('solid assigned resolves material over baseColor; dangling falls back to baseColor', () => {
    const solid = cubePart('part-s', null)
    const dangling = cubePart('part-d', null)
    dangling.mesh.faces[0] = { ...dangling.mesh.faces[0], materialId: 'ghost' }
    const document = createProject({
      id: 'p-prec',
      name: 'Prec',
      parts: [solid, dangling],
      materials: [{ id: 'mat-red', name: 'Red', color: MAT_A }],
    })
    const assigned = { ...solid.mesh.faces[0], materialId: 'mat-red' }
    expect(resolveFaceAppearanceColor(document, assigned)).toEqual(MAT_A)
    expect(resolveFaceAppearanceColor(document, dangling.mesh.faces[0])).toEqual(ORIG)
    expect(resolveFaceAppearanceColor(document, solid.mesh.faces[0])).toEqual(ORIG)
  })

  it('mapped assigned face resolves to baseColor (texture wins) in the shared resolver', () => {
    const { session, api } = setup(mixedDocument())
    expect(api.execute(batch(0, [createMat(), assign({ partId: 'part-m' })])).ok).toBe(true)
    const front = faceOf(session.document, 'part-m-face-front')
    expect(front.textureId).not.toBeNull()
    expect(front.materialId).toBe('mat-red')
    expect(resolveFaceAppearanceColor(session.document, front)).toEqual(ORIG)
    // Solid sibling on the same part resolves the material colour.
    expect(resolved(session.document, 'part-m-face-right')).toEqual(MAT_A)
  })

  it('derivePartGeometry carries resolved colours for editor and export', () => {
    const { session, api } = setup(mixedDocument())
    expect(api.execute(batch(0, [createMat(), assign({ partId: 'part-m' })])).ok).toBe(true)
    const part = findPart(session.document, 'part-m')
    const derived = derivePartGeometry(part, session.document.materials)
    const spanOf = (faceId: string) =>
      derived.faceSpans.find((span) => span.faceId === faceId)!
    expect(spanOf('part-m-face-right').baseColor).toEqual(MAT_A)
    expect(spanOf('part-m-face-front').baseColor).toEqual(ORIG)
    expect(spanOf('part-m-face-front').textureId).not.toBeNull()
  })

  it('set-part baseColor does not clear assignments (material still wins)', () => {
    const { session, api } = setup(bandDocument())
    expect(api.execute(batch(0, [createMat(), assign({ partId: 'part-a' })])).ok).toBe(true)
    expect(
      api.execute(batch(1, [{ type: 'set-part', partId: 'part-a', baseColor: PAINT }])).ok,
    ).toBe(true)
    const front = faceOf(session.document, 'part-a-face-front')
    expect(front.baseColor).toEqual(PAINT)
    expect(front.materialId).toBe('mat-red')
    expect(resolveFaceAppearanceColor(session.document, front)).toEqual(MAT_A)
  })
})

// --- Paint interaction -----------------------------------------------------------

describe('paint detaches solid assignments, keeps mapped ones', () => {
  it('recolor-faces on a solid assigned face clears materialId and sets baseColor', () => {
    const { session, api } = setup(bandDocument())
    expect(api.execute(batch(0, [createMat(), assign({ partId: 'part-a' })])).ok).toBe(true)
    expect(
      api.execute(
        batch(1, [
          {
            type: 'recolor-faces',
            selector: { faceIds: ['part-a-face-front'] },
            color: PAINT,
          },
        ]),
      ).ok,
    ).toBe(true)
    const front = faceOf(session.document, 'part-a-face-front')
    expect(front.baseColor).toEqual(PAINT)
    expect(front.materialId ?? null).toBeNull()
    expect(resolved(session.document, 'part-a-face-front')).toEqual(PAINT)
    // Sibling faces keep the assignment.
    expect(materialIdOf(session.document, 'part-a-face-top')).toBe('mat-red')
  })

  it('paint-gradient and paint-stripes detach solid assigned faces', () => {
    const { session, api } = setup(bandDocument())
    expect(api.execute(batch(0, [createMat(), assign({ partId: 'part-a' })])).ok).toBe(true)
    expect(
      api.execute(
        batch(1, [
          {
            type: 'paint-gradient',
            selector: { faceIds: ['part-a-face-front'] },
            direction: { x: 0, y: 1, z: 0 },
            stops: [
              { offset: 0, color: MAT_B },
              { offset: 1, color: PAINT },
            ],
          },
        ]),
      ).ok,
    ).toBe(true)
    expect(materialIdOf(session.document, 'part-a-face-front')).toBeNull()

    expect(
      api.execute(
        batch(2, [
          {
            type: 'paint-stripes',
            selector: { faceIds: ['part-a-face-top'] },
            direction: { x: 0, y: 1, z: 0 },
            colors: [MAT_B, PAINT],
            period: 0.5,
          },
        ]),
      ).ok,
    ).toBe(true)
    expect(materialIdOf(session.document, 'part-a-face-top')).toBeNull()
  })

  it('fill-face and recolor on a mapped assigned face keep materialId', () => {
    const { session, api } = setup(mixedDocument())
    const textureId = projectAtlasTextureId(0)
    expect(
      api.execute(batch(0, [createMat(), assign({ faceIds: ['part-m-face-front'] })])).ok,
    ).toBe(true)
    expect(
      api.execute(batch(1, [{ type: 'fill-face', faceId: 'part-m-face-front', color: PAINT }])).ok,
    ).toBe(true)
    expect(materialIdOf(session.document, 'part-m-face-front')).toBe('mat-red')
    expect(slotPixel(session.document, textureId, 0)).toEqual(PAINT)

    expect(
      api.execute(
        batch(2, [
          {
            type: 'recolor-faces',
            selector: { faceIds: ['part-m-face-front'] },
            color: MAT_B,
          },
        ]),
      ).ok,
    ).toBe(true)
    expect(materialIdOf(session.document, 'part-m-face-front')).toBe('mat-red')
    expect(slotPixel(session.document, textureId, 0)).toEqual(MAT_B)
  })
})

// --- Duplicate semantics -----------------------------------------------------------

describe('duplicate semantics share the material by reference', () => {
  it('duplicate-part copy carries materialId; update hits both; painting the copy detaches only it', () => {
    const { session, api } = setup(bandDocument())
    expect(
      api.execute(
        batch(0, [
          createMat(),
          assign({ faceIds: ['part-a-face-front'] }),
          { type: 'duplicate-part', partId: 'part-a', newPartId: 'part-a-copy' },
        ]),
      ).ok,
    ).toBe(true)
    // Copy faces are renumbered `${newPart}-face-${index}`; index 0 is front.
    const copyFaceId = findPart(session.document, 'part-a-copy').mesh.faces[0].id
    expect(materialIdOf(session.document, copyFaceId)).toBe('mat-red')
    expect(resolved(session.document, copyFaceId)).toEqual(MAT_A)

    expect(api.execute(batch(1, [updateMat({ color: MAT_B })])).ok).toBe(true)
    expect(resolved(session.document, copyFaceId)).toEqual(MAT_B)
    expect(resolved(session.document, 'part-a-face-front')).toEqual(MAT_B)

    expect(
      api.execute(
        batch(2, [
          { type: 'recolor-faces', selector: { faceIds: [copyFaceId] }, color: PAINT },
        ]),
      ).ok,
    ).toBe(true)
    expect(materialIdOf(session.document, copyFaceId)).toBeNull()
    expect(resolved(session.document, copyFaceId)).toEqual(PAINT)
    expect(materialIdOf(session.document, 'part-a-face-front')).toBe('mat-red')
    expect(resolved(session.document, 'part-a-face-front')).toEqual(MAT_B)
  })

  it('linear-array expansion copies carry materialId by reference', () => {
    const { session, api } = setup(bandDocument())
    expect(
      api.execute(
        batch(0, [
          createMat(),
          assign({ faceIds: ['part-a-face-front'] }),
          {
            type: 'linear-array',
            partId: 'part-a',
            offset: { x: 3, y: 0, z: 0 },
            count: 2,
            idPrefix: 'part-a-step',
          },
        ]),
      ).ok,
    ).toBe(true)
    const step = findPart(session.document, 'part-a-step-1')
    const stepFace = step.mesh.faces[0]
    expect(stepFace.materialId).toBe('mat-red')
    expect(api.execute(batch(1, [updateMat({ color: MAT_B })])).ok).toBe(true)
    expect(resolveFaceAppearanceColor(session.document, stepFace)).toEqual(MAT_B)
  })
})

// --- Caps, locks, empty match, async ----------------------------------------------

describe('assign caps, locks, empty match and async parity', () => {
  it('locked matched part rejects assign atomically with part-locked on selector', () => {
    const start = bandDocument()
    const { session, api } = setup(start, ['part-a'])
    const result = api.execute(batch(0, [createMat(), assign({ partId: 'part-a' })]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues[0].code).toBe('part-locked')
      expect(result.issues[0].path).toBe('commands[1].selector')
    }
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
  })

  it('locked matched part rejects detach atomically', () => {
    const doc = bandDocument()
    doc.parts[0] = {
      ...doc.parts[0],
      mesh: {
        ...doc.parts[0].mesh,
        faces: doc.parts[0].mesh.faces.map((face) => ({ ...face, materialId: 'mat-red' })),
      },
    }
    doc.materials = [{ id: 'mat-red', name: 'Red', color: MAT_A }]
    const { session, api } = setup(doc, ['part-a'])
    const result = api.execute(batch(0, [detach({ partId: 'part-a' })]))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.issues[0].code).toBe('part-locked')
    expect(session.document).toBe(doc)
  })

  it('palette apply batch rolls back atomically when a target face is locked; shared update rejects locked users', () => {
    const start = paletteDocument()
    const locked = setup(start, ['gr-b'])
    const before = locked.session.document
    const result = locked.api.execute(
      batch(0, [
        {
          type: 'create-material',
          materialId: 'finish-titanium',
          name: 'Titanium',
          color: [...TITANIUM_RGBA] as Rgba,
        },
        {
          type: 'assign-material',
          selector: { partId: 'ti-a' },
          materialId: 'finish-titanium',
        },
        {
          type: 'assign-material',
          selector: { partId: 'gr-b' },
          materialId: 'finish-titanium',
        },
      ]),
    )
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues[0].code).toBe('part-locked')
      expect(result.issues[0].path).toBe('commands[2].selector')
    }
    expect(locked.session.document).toBe(before)
    expect(locked.session.revision).toBe(0)
    expect(locked.session.document.materials).toHaveLength(2)

    // Assigning the shared finish on unlocked parts works, then updating the
    // shared material rejects when a locked part still references it.
    const unlocked = setup(start)
    expect(
      unlocked.api.execute(
        batch(0, [
          {
            type: 'create-material',
            materialId: 'finish-titanium',
            name: 'Titanium',
            color: [...TITANIUM_RGBA] as Rgba,
          },
          {
            type: 'assign-material',
            selector: { partId: 'ti-a' },
            materialId: 'finish-titanium',
          },
          {
            type: 'assign-material',
            selector: { partId: 'ti-b' },
            materialId: 'finish-titanium',
          },
        ]),
      ).ok,
    ).toBe(true)
    const lockedDoc = unlocked.session.document
    // Recreate a session over the committed document with gr-b? Shared finish
    // is on ti-a/ti-b; lock ti-b instead by setting up a fresh locked view.
    const sharedLocked = setup(lockedDoc, ['ti-b'])
    const beforeUpdate = sharedLocked.session.document
    const updateResult = sharedLocked.api.execute(
      batch(0, [
        {
          type: 'update-material',
          materialId: 'finish-titanium',
          color: [198, 208, 216, 255],
        },
      ]),
    )
    expect(updateResult.ok).toBe(false)
    if (!updateResult.ok) expect(updateResult.issues[0].code).toBe('part-locked')
    expect(sharedLocked.session.document).toBe(beforeUpdate)
    expect(sharedLocked.session.revision).toBe(0)
  })

  it('selector matching more than 4096 faces rejects with face-selector-too-large', () => {
    const faces: Face[] = Array.from({ length: 4097 }, (_, index) => ({
      id: `part-big-face-${index}`,
      vertexIds: ['part-big-v0', 'part-big-v1', 'part-big-v2'],
      baseColor: [...ORIG] as Rgba,
      textureId: null,
      slot: null,
      uvs: null,
    }))
    const big = createPart({
      id: 'part-big',
      name: 'Big',
      mesh: {
        vertices: [0, 1, 2].map((i) => ({
          id: `part-big-v${i}`,
          position: { x: i, y: 0, z: 0 },
        })),
        faces,
      },
    })
    const start = createProject({ id: 'p-big', name: 'Big', parts: [big] })
    const { session, api } = setup(start)
    const result = api.execute(batch(0, [createMat(), assign({})]))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.issues[0].code).toBe('face-selector-too-large')
      expect(result.issues[0].path).toBe('commands[1].selector')
    }
    expect(session.document).toBe(start)
  })

  it('empty-match assign is a successful no-op with no revision bump', () => {
    const empty = createPart({ id: 'part-empty', name: 'Empty', mesh: { vertices: [], faces: [] } })
    const start = createProject({ id: 'p-empty', name: 'Empty', parts: [empty] })
    const { session, api } = setup(start)
    expect(api.execute(batch(0, [createMat()])).ok).toBe(true)
    const before = session.document
    const result = api.execute(batch(1, [assign({ partId: 'part-empty' })]))
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.affected.faceIds).toEqual([])
    expect(session.revision).toBe(1)
    expect(session.document).toBe(before)
  })

  it('executeAsync parity for create + assign + update', async () => {
    const { session, api } = setup(bandDocument())
    const result = await api.executeAsync(
      batch(0, [createMat(), assign({ partId: 'part-a' }), updateMat({ color: MAT_B })]),
    )
    expect(result.ok).toBe(true)
    expect(resolved(session.document, 'part-a-face-front')).toEqual(MAT_B)
    expect(result.ok && result.affected.materialIds).toEqual(['mat-red'])
  })
})

// --- Undo -----------------------------------------------------------------------------

describe('material undo chain', () => {
  it('create/assign/update/delete undo restores stepwise', () => {
    const { session, api } = setup(bandDocument())
    expect(api.execute(batch(0, [createMat()])).ok).toBe(true)
    expect(api.execute(batch(1, [assign({ partId: 'part-a' })])).ok).toBe(true)
    expect(api.execute(batch(2, [updateMat({ color: MAT_B })])).ok).toBe(true)
    expect(api.execute(batch(3, [detach({ partId: 'part-a' })])).ok).toBe(true)
    expect(api.execute(batch(4, [{ type: 'delete-material', materialId: 'mat-red' }])).ok).toBe(true)
    expect(session.document.materials).toEqual([])

    expect(session.undo()).toBe(true) // delete undone
    expect(session.document.materials).toEqual([{ id: 'mat-red', name: 'Red', color: MAT_B }])
    expect(materialIdOf(session.document, 'part-a-face-front')).toBeNull()

    expect(session.undo()).toBe(true) // detach undone
    expect(materialIdOf(session.document, 'part-a-face-front')).toBe('mat-red')
    expect(resolved(session.document, 'part-a-face-front')).toEqual(MAT_B)

    expect(session.undo()).toBe(true) // update undone
    expect(resolved(session.document, 'part-a-face-front')).toEqual(MAT_A)

    expect(session.undo()).toBe(true) // assign undone
    expect(materialIdOf(session.document, 'part-a-face-front')).toBeNull()
    expect(session.document.materials).toHaveLength(1)

    expect(session.undo()).toBe(true) // create undone
    expect(session.document.materials ?? []).toEqual([])
  })
})

// --- Inspection ----------------------------------------------------------------------------

describe('material inspection visibility', () => {
  it('faces projection exposes materialId; summary totals carry materialCount', () => {
    const { api } = setup(bandDocument())
    expect(
      api.execute(batch(0, [createMat(), assign({ faceIds: ['part-a-face-front'] })])).ok,
    ).toBe(true)

    const page = api.inspectDetails({
      kind: 'faces',
      partId: 'part-a',
      fields: ['id', 'materialId'],
    }) as FacesInspectionResult
    const front = page.items.find((row) => row.id === 'part-a-face-front')!
    const top = page.items.find((row) => row.id === 'part-a-face-top')!
    expect(front.materialId).toBe('mat-red')
    expect(top.materialId).toBeNull()

    const full = api.inspect()
    expect(
      full.faces.find((face) => face.id === 'part-a-face-front')!.materialId,
    ).toBe('mat-red')

    const summary = api.inspectDetails({ kind: 'summary' }) as SummaryInspectionResult
    expect(summary.totals.materialCount).toBe(1)
  })

  it('changes journal lists assigned faces as modified', () => {
    const { api } = setup(bandDocument())
    expect(api.execute(batch(0, [createMat()])).ok).toBe(true)
    expect(api.execute(batch(1, [assign({ faceIds: ['part-a-face-front'] })])).ok).toBe(true)
    const delta = api.inspectDetails({
      kind: 'changes',
      sinceRevision: 1,
    }) as ChangesInspectionResult
    expect(delta.modifiedFaceIds).toContain('part-a-face-front')
    expect(delta.modifiedFaceIds).not.toContain('part-a-face-top')
  })
})

// --- Project palette across specialist handoffs ------------------------------------------------

describe('explicit palette shared across two specialist handoffs', () => {
  it('applies titanium and graphite through separate handoffs, shares one update and preserves bridge emission, glass and normal maps', () => {
    const start = paletteDocument()
    const { session, api } = setup(start)
    const bridgeBefore = start.materials!.find((material) => material.id === 'bridge-light-0')!
    const glassBefore = start.materials!.find((material) => material.id === 'glass-pane')!
    const textureBefore = start.textures[0]
    const normalBytesBefore = Array.from(textureBefore.normalMap!.sourceBytes)

    // Handoff A: geometry -> surface applies the explicit palette finishes to
    // assembly-a and creates the shared named materials at stable ids.
    const handoffA = api.execute(
      batch(0, [
        {
          type: 'create-material',
          materialId: 'finish-titanium',
          name: 'Titanium',
          color: [...TITANIUM_RGBA] as Rgba,
          metallic: 0.85,
          roughness: 0.28,
        },
        {
          type: 'create-material',
          materialId: 'finish-graphite',
          name: 'Graphite',
          color: [...GRAPHITE_RGBA] as Rgba,
          roughness: 0.65,
        },
        {
          type: 'assign-material',
          selector: { partId: 'ti-a' },
          materialId: 'finish-titanium',
        },
        {
          type: 'assign-material',
          selector: { partId: 'gr-a' },
          materialId: 'finish-graphite',
        },
      ]),
    )
    expect(handoffA).toMatchObject({ ok: true, revision: 1 })
    expect(session.document.materials?.map((material) => material.id)).toEqual([
      'bridge-light-0',
      'glass-pane',
      'finish-titanium',
      'finish-graphite',
    ])

    // Handoff B: a separate surface handoff resolves the same palette ids and
    // reuses them on assembly-b without creating additional materials.
    const handoffB = api.execute(
      batch(1, [
        {
          type: 'assign-material',
          selector: { partId: 'ti-b' },
          materialId: 'finish-titanium',
        },
        {
          type: 'assign-material',
          selector: { partId: 'gr-b' },
          materialId: 'finish-graphite',
        },
      ]),
    )
    expect(handoffB).toMatchObject({ ok: true, revision: 2 })
    expect(session.document.materials?.map((material) => material.id)).toEqual([
      'bridge-light-0',
      'glass-pane',
      'finish-titanium',
      'finish-graphite',
    ])
    expect(resolved(session.document, 'ti-a-face-right')).toEqual(TITANIUM_RGBA)
    expect(resolved(session.document, 'ti-b-face-front')).toEqual(TITANIUM_RGBA)
    expect(resolved(session.document, 'gr-a-face-front')).toEqual(GRAPHITE_RGBA)
    expect(resolved(session.document, 'gr-b-face-front')).toEqual(GRAPHITE_RGBA)
    expect(materialIdOf(session.document, 'ti-a-face-front')).toBe('finish-titanium')
    expect(materialIdOf(session.document, 'gr-b-face-back')).toBe('finish-graphite')

    // One shared update recolours both assemblies; protected bridge emission,
    // glass and the normal-mapped sheet stay unchanged.
    expect(
      api.execute(
        batch(2, [{ type: 'update-material', materialId: 'finish-titanium', color: [198, 208, 216, 255] }]),
      ),
    ).toMatchObject({ ok: true, revision: 3 })
    expect(resolved(session.document, 'ti-a-face-right')).toEqual([198, 208, 216, 255])
    expect(resolved(session.document, 'ti-b-face-front')).toEqual([198, 208, 216, 255])
    expect(resolved(session.document, 'gr-a-face-front')).toEqual(GRAPHITE_RGBA)
    expect(resolved(session.document, 'gr-b-face-front')).toEqual(GRAPHITE_RGBA)
    expect(session.document.materials!.find((material) => material.id === 'bridge-light-0')).toEqual(
      bridgeBefore,
    )
    expect(session.document.materials!.find((material) => material.id === 'glass-pane')).toEqual(
      glassBefore,
    )
    expect(resolveEmissive(session.document, faceOf(session.document, 'bridge-face-front'))).toEqual(
      [0.018, 0.48, 0.67],
    )
    expect(resolveAlphaMode(session.document, faceOf(session.document, 'glass-face-front'))).toBe(
      'BLEND',
    )
    const textureAfter = session.document.textures[0]
    expect(Array.from(textureAfter.normalMap!.sourceBytes)).toEqual(normalBytesBefore)
    expect(Array.from(textureAfter.pixels)).toEqual(Array.from(textureBefore.pixels))
    expect(textureAfter.normalMap).toEqual({
      kind: 'png',
      enabled: true,
      strength: 1.25,
      sourceBytes: textureBefore.normalMap!.sourceBytes,
      width: textureBefore.width,
      height: textureBefore.height,
    })

    // One undo restores the previous shared finish on both assemblies.
    expect(session.undo()).toBe(true)
    expect(resolved(session.document, 'ti-a-face-right')).toEqual(TITANIUM_RGBA)
    expect(resolved(session.document, 'ti-b-face-front')).toEqual(TITANIUM_RGBA)
  })
})

// --- Archive compat ---------------------------------------------------------------------------

describe('archive compatibility', () => {
  it('old document without materials/materialId loads normalized and stays editable', async () => {
    const { session, api } = setup(bandDocument())
    expect(api.execute(batch(0, [createMat(), assign({ partId: 'part-a' })])).ok).toBe(true)
    const manifest = serializeProjectManifest(session.document) as unknown as Record<
      string,
      unknown
    >
    // Strip every material trace, as an older writer would have.
    delete manifest.materials
    for (const part of manifest.parts as Array<Record<string, unknown>>) {
      const mesh = part.mesh as Record<string, unknown>
      for (const face of mesh.faces as Array<Record<string, unknown>>) {
        delete face.materialId
      }
    }
    // Older documents predate format 6; they stay on their original version.
    const downgraded = { ...manifest, formatVersion: 5 }
    const loaded = parseProjectManifest(downgraded, () => new Uint8Array(0))
    expect(loaded.materials).toEqual([])
    for (const part of loaded.parts) {
      for (const face of part.mesh.faces) {
        expect(face.materialId ?? null).toBeNull()
      }
    }

    const reopened = setup(loaded)
    expect(
      reopened.api.execute(
        batch(0, [createMat(), assign({ partId: 'part-a' }), updateMat({ color: MAT_B })]),
      ).ok,
    ).toBe(true)
    expect(resolved(reopened.session.document, 'part-a-face-front')).toEqual(MAT_B)
    const bytes = new Uint8Array(await exportProjectGlb(reopened.session.document))
    expect(new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true)).toBe(0x46546c67)
  })

  it('new document round-trips materials and assignments exactly through the archive', () => {
    const { session, api } = setup(mixedDocument())
    expect(
      api.execute(
        batch(0, [
          createMat(),
          assign({ partId: 'part-m' }),
          assign({ faceIds: ['part-n-face-top'] }, 'mat-red'),
        ]),
      ).ok,
    ).toBe(true)
    const decoded = decodeProjectArchive(encodeProjectArchive(session.document))
    expect(decoded.materials).toEqual([{ id: 'mat-red', name: 'Red', color: MAT_A }])
    expect(materialIdOf(decoded, 'part-m-face-front')).toBe('mat-red')
    expect(materialIdOf(decoded, 'part-m-face-right')).toBe('mat-red')
    expect(materialIdOf(decoded, 'part-n-face-top')).toBe('mat-red')
    expect(materialIdOf(decoded, 'part-n-face-back')).toBeNull()
    const manifest = serializeProjectManifest(decoded)
    expect(manifest.formatVersion).toBe(6)
  })
})

// --- GLB + demo ---------------------------------------------------------------------------------

// --- GLB export canvas stubs (pattern from bulkPaintGradient.test.ts) ----------------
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

function parseGlb(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  expect(view.getUint32(0, true)).toBe(0x46546c67)
  const jsonLen = view.getUint32(12, true)
  return JSON.parse(
    new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)).replace(/\0+$/u, ''),
  ) as {
    materials?: Array<Record<string, any>>
    nodes?: Array<Record<string, any>>
    meshes?: Array<{ primitives: Array<{ material?: number }> }>
  }
}

describe('named material demo: assign three assemblies, detach one, reopen, export', () => {
  it('shared update, local detach and GLB resolution survive an archive reopen', async () => {
    const { session, api } = setup(mixedDocument())
    // part-m + part-n are the assemblies; duplicate part-n to make three,
    // then assign one material across all three, detach part-n, update.
    expect(
      api.execute(
        batch(0, [
          createMat(),
          { type: 'duplicate-part', partId: 'part-n', newPartId: 'part-n-copy' },
          assign({ partId: 'part-m' }),
          assign({ partId: 'part-n' }),
          assign({ partId: 'part-n-copy' }),
        ]),
      ).ok,
    ).toBe(true)
    expect(api.execute(batch(1, [detach({ partId: 'part-n' })])).ok).toBe(true)
    expect(api.execute(batch(2, [updateMat({ color: MAT_B })])).ok).toBe(true)

    expect(resolved(session.document, 'part-m-face-right')).toEqual(MAT_B)
    const copyFront = findPart(session.document, 'part-n-copy').mesh.faces[0].id
    expect(resolved(session.document, copyFront)).toEqual(MAT_B)
    // Detached part-n falls back to its own base colours.
    expect(resolved(session.document, 'part-n-face-front')).toEqual(ORIG)
    // Mapped assigned face keeps its assignment but renders its texture.
    expect(materialIdOf(session.document, 'part-m-face-front')).toBe('mat-red')
    expect(resolveFaceAppearanceColor(session.document, faceOf(session.document, 'part-m-face-front'))).toEqual(ORIG)

    // Reopen through the native archive.
    const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
    expect(reopened.materials).toEqual([{ id: 'mat-red', name: 'Red', color: MAT_B }])
    expect(materialIdOf(reopened, 'part-m-face-right')).toBe('mat-red')
    expect(materialIdOf(reopened, 'part-n-face-front')).toBeNull()

    // GLB: bound faces export under the authored material name (B1),
    // detached faces under their base colour key, mapped faces carry a texture.
    const json = parseGlb(new Uint8Array(await exportProjectGlb(reopened)))
    const materialNames = (json.materials ?? []).map((material) => String(material.name))
    expect(materialNames).toContain('Red')
    expect(materialNames).not.toContain(`solid:${MAT_B.join(',')}`)
    expect(materialNames).toContain(`solid:${ORIG.join(',')}`)
    const textured = (json.materials ?? []).filter(
      (material) => material.pbrMetallicRoughness?.baseColorTexture !== undefined,
    )
    expect(textured.length).toBeGreaterThan(0)
    // No exported solid material carries the pre-update material colour.
    expect(materialNames).not.toContain(`solid:${MAT_A.join(',')}`)
  })
})
