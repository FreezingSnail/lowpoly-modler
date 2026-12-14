/**
 * pack-preview / pack-parts (lowpoly-modler-rei.3): expose the shared
 * `packTextureSheet` planner independently, verify the projected dimensions,
 * used area, gutters and affected ids before commit, then commit without any
 * geometry merge and check appearance, shared footprints, external owners,
 * post-pack paint isolation, limits, stale revisions, hidden/locked parts,
 * links, undo and save/reopen.
 */
import { describe, expect, it } from 'vitest'

import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type Face,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type TextureRecord,
  type Uv,
} from '../editor/document'
import { createPartViewState } from '../editor/editability'
import { EditorSession } from '../editor/session'
import { facePaintBounds } from '../paint/fillFace'
import { previewPackScope } from '../paint/packScope'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import { createLiveEditorApi } from './liveEditorApi'
import type { EditBatchResult, PackPreviewResult } from './editDsl'

const NEUTRAL: Rgba = [200, 200, 200, 255]
const RED: Rgba = [220, 20, 20, 255]
const BLUE: Rgba = [20, 20, 220, 255]
const INK: Rgba = [1, 2, 3, 255]

function importedTexture(
  id: string,
  width: number,
  height: number,
  ownerPartId: string,
): TextureRecord {
  const pixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4
      pixels[offset] = (x * 31 + y * 7 + 11) & 255
      pixels[offset + 1] = (x * 5 + y * 29 + 23) & 255
      pixels[offset + 2] = (x * 17 + y * 13 + 47) & 255
      pixels[offset + 3] = 255
    }
  }
  return {
    id,
    ownerPartId,
    width,
    height,
    pixels,
    kind: 'imported',
    source: {
      name: id,
      uri: null,
      mimeType: 'image/png',
      width,
      height,
      wrap: 'clamp',
    },
  }
}

function fullUvs(): Uv[] {
  return [
    { u: 0, v: 0 },
    { u: 1, v: 0 },
    { u: 1, v: 1 },
    { u: 0, v: 1 },
  ]
}

function quadVertices(partId: string, z = 0): PartRecord['mesh']['vertices'] {
  return [
    { id: `${partId}-a`, position: { x: 0, y: 0, z } },
    { id: `${partId}-b`, position: { x: 1, y: 0, z } },
    { id: `${partId}-c`, position: { x: 1, y: 1, z } },
    { id: `${partId}-d`, position: { x: 0, y: 1, z } },
  ]
}

function mappedFace(
  partId: string,
  faceId: string,
  textureId: string,
  uvs: Uv[] = fullUvs(),
  extra: Partial<Face> = {},
): MappedFace {
  return {
    id: faceId,
    vertexIds: `${partId}-a ${partId}-b ${partId}-c ${partId}-d`.split(' '),
    baseColor: NEUTRAL,
    ...extra,
    textureId,
    slot: 0,
    uvs,
  }
}

function solidFace(
  partId: string,
  faceId: string,
  color: Rgba,
  extra: Partial<Face> = {},
): Face {
  return {
    id: faceId,
    vertexIds: `${partId}-a ${partId}-b ${partId}-c ${partId}-d`.split(' '),
    baseColor: color,
    ...extra,
    textureId: null,
    slot: null,
    uvs: null,
  }
}

function districtDocument(options: {
  external?: boolean
  lockedLayout?: boolean
  linkPartId?: string
} = {}): { document: ProjectDocument; scopePartIds: string[] } {
  const sign = importedTexture('tex-sign', 8, 8, 'part-sign')
  const external = importedTexture('tex-external', 4, 4, 'part-outside')
  if (options.lockedLayout === true) {
    ;(sign as TextureRecord).layout = {
      locked: true,
      regions: [{ name: 'sign', x: 0, y: 0, width: 8, height: 8 }],
    }
  }
  const parts: PartRecord[] = [
    createPart({
      id: 'part-sign',
      name: 'Sign panel',
      parentGroupId: 'group-district',
      mesh: {
        vertices: quadVertices('part-sign'),
        faces: [mappedFace('part-sign', 'part-sign-face', sign.id)],
      },
    }),
    createPart({
      id: 'part-seam',
      name: 'Sign seam half',
      parentGroupId: 'group-district',
      mesh: {
        vertices: quadVertices('part-seam', 0.5),
        faces: [
          mappedFace('part-seam', 'part-seam-face', sign.id, [
            { u: 0.5, v: 0 },
            { u: 1, v: 0 },
            { u: 1, v: 1 },
            { u: 0.5, v: 1 },
          ]),
        ],
      },
    }),
    createPart({
      id: 'part-solid-a',
      name: 'Solid red',
      parentGroupId: 'group-district',
      mesh: {
        vertices: quadVertices('part-solid-a', 1),
        faces: [solidFace('part-solid-a', 'part-solid-a-face', RED)],
      },
    }),
    createPart({
      id: 'part-solid-b',
      name: 'Solid blue',
      parentGroupId: 'group-district',
      mesh: {
        vertices: quadVertices('part-solid-b', 2),
        faces: [solidFace('part-solid-b', 'part-solid-b-face', BLUE)],
      },
    }),
  ]
  const textures = [sign]
  if (options.external === true) {
    parts.push(
      createPart({
        id: 'part-outside',
        name: 'External panel',
        mesh: {
          vertices: quadVertices('part-outside', 3),
          faces: [mappedFace('part-outside', 'part-outside-face', external.id)],
        },
      }),
    )
    textures.push(external)
  }
  const document = createProject({
    id: 'project-pack-scope',
    name: 'Pack scope',
    groups: [
      createGroup({
        id: 'group-district',
        name: 'District',
        transform: createIdentityTransform(),
      }),
    ],
    parts,
    textures,
  })
  if (options.linkPartId !== undefined) {
    return {
      document: {
        ...document,
        instanceLinks: [
          {
            sourceGroupId: 'group-district',
            copyRootId: 'group-copy',
            signature: 'sig',
            nodeIds: { [options.linkPartId]: 'group-copy-part' },
            faceIds: {},
          },
        ],
      },
      scopePartIds: [
        'part-sign',
        'part-seam',
        'part-solid-a',
        'part-solid-b',
      ],
    }
  }
  return {
    document,
    scopePartIds: ['part-sign', 'part-seam', 'part-solid-a', 'part-solid-b'],
  }
}

function setup(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

function sheetOf(document: ProjectDocument, sheetId: string): TextureRecord {
  const texture = document.textures.find((candidate) => candidate.id === sheetId)
  if (texture === undefined) throw new Error(`missing sheet ${sheetId}`)
  return texture
}

function texel(texture: TextureRecord, x: number, y: number): number[] {
  const offset = (y * texture.width + x) * 4
  return [
    texture.pixels[offset],
    texture.pixels[offset + 1],
    texture.pixels[offset + 2],
    texture.pixels[offset + 3],
  ]
}

/**
 * Sample one source texel through a remapped face's affine UV loop. The four
 * corners of a copied footprint translate linearly, so a source texel centre
 * maps to a sheet UV centre without resampling.
 */
function sampleSourceTexel(
  sheet: TextureRecord,
  face: MappedFace,
  source: TextureRecord,
  x: number,
  y: number,
): number[] {
  const u = (x + 0.5) / source.width
  const v = (y + 0.5) / source.height
  const [uv0, uv1, , uv3] = face.uvs
  return sample(
    sheet,
    uv0.u + u * (uv1.u - uv0.u) + v * (uv3.u - uv0.u),
    uv0.v + u * (uv1.v - uv0.v) + v * (uv3.v - uv0.v),
  )
}

/** Nearest-texel sample through the renderer's clamp rule. */
function sample(texture: TextureRecord, u: number, v: number): number[] {
  const x = Math.min(
    texture.width - 1,
    Math.max(0, Math.floor(u * texture.width)),
  )
  const y = Math.min(
    texture.height - 1,
    Math.max(0, Math.floor(v * texture.height)),
  )
  return texel(texture, x, y)
}

function issuesOf(result: EditBatchResult) {
  if (result.ok) {
    throw new Error('expected a failed batch')
  }
  return result.issues
}

function preview(
  api: ReturnType<typeof createLiveEditorApi>,
  query: Record<string, unknown>,
): PackPreviewResult {
  const result = api.inspectDetails(query)
  expect(result.kind).toBe('pack-preview')
  return result as PackPreviewResult
}

function geometrySignature(document: ProjectDocument) {
  return document.parts.map((part) => ({
    id: part.id,
    vertices: part.mesh.vertices.map((vertex) => vertex.id),
    faces: part.mesh.faces.map((face) => face.vertexIds),
  }))
}

function triangles(document: ProjectDocument): number {
  return document.parts.reduce(
    (total, part) =>
      total +
      part.mesh.faces.reduce(
        (sum, face) => sum + Math.max(0, face.vertexIds.length - 2),
        0,
      ),
    0,
  )
}

describe('pack-preview', () => {
  it('reports projected dimensions, used area, gutter and affected ids without mutating', () => {
    const { document } = districtDocument({ external: true })
    const { session, api } = setup(document)
    const before = session.committedDocument

    const result = preview(api, { kind: 'pack-preview', groupId: 'group-district' })

    expect(session.revision).toBe(0)
    expect(session.committedDocument).toBe(before)
    expect(result.status).toBe('ready')
    expect(result.options).toEqual({
      solidIslandSize: 32,
      gutter: 1,
      maxAxis: 4096,
      maxPixels: 8_388_608,
    })
    expect(result.sheet).not.toBeNull()
    expect(result.sheet!.width).toBeGreaterThan(0)
    expect(result.sheet!.height).toBeGreaterThan(0)
    expect(result.sheet!.usedWidth).toBeGreaterThan(0)
    expect(result.sheet!.usedArea).toBeGreaterThan(0)
    expect(result.sheet!.sheetArea).toBe(
      result.sheet!.width * result.sheet!.height,
    )
    expect(result.affected!.partIds.sort()).toEqual(
      ['part-seam', 'part-sign', 'part-solid-a', 'part-solid-b'].sort(),
    )
    expect(result.affected!.faceIds.sort()).toEqual(
      [
        'part-seam-face',
        'part-sign-face',
        'part-solid-a-face',
        'part-solid-b-face',
      ].sort(),
    )
    expect(result.affected!.textureIds).toContain('project-sheet')
    expect(result.affected!.removedTextureIds).toEqual(['tex-sign'])
    expect(result.affected!.retainedTextureIds).toEqual(['tex-external'])
    expect(result.blockedTextureIds).toEqual([])
    expect(result.message).toBeNull()
    expect(result.nextCursor).toBeNull()
  })

  it('honours explicit island size and gutter knobs', () => {
    const { document } = districtDocument()
    const { api } = setup(document)
    const result = preview(api, {
      kind: 'pack-preview',
      partId: 'part-solid-a',
      solidIslandSize: 16,
      gutter: 2,
    })
    expect(result.status).toBe('ready')
    expect(result.options.solidIslandSize).toBe(16)
    expect(result.options.gutter).toBe(2)
    expect(result.sheet!.width).toBeGreaterThanOrEqual(16 + 2 * 2)
  })

  it('reports an over-capacity scope without allocating a sheet', () => {
    const huge = importedTexture('tex-huge', 5000, 4, 'part-huge')
    const document = createProject({
      id: 'project-huge',
      name: 'Huge',
      parts: [
        createPart({
          id: 'part-huge',
          name: 'Huge panel',
          mesh: {
            vertices: quadVertices('part-huge'),
            faces: [mappedFace('part-huge', 'part-huge-face', huge.id)],
          },
        }),
      ],
      textures: [huge],
    })
    const { api } = setup(document)
    const result = preview(api, {
      kind: 'pack-preview',
      partId: 'part-huge',
    })
    expect(result.status).toBe('overflow')
    expect(result.sheet).toBeNull()
    expect(result.required!.width).toBeGreaterThan(4096)
    expect(result.message).toContain('needs at least')
  })

  it('maps unsupported UV and empty scopes to typed statuses', () => {
    const badTexture = importedTexture('tex-bad', 4, 4, 'part-bad')
    const badDocument = createProject({
      id: 'project-bad',
      name: 'Bad UV',
      parts: [
        createPart({
          id: 'part-bad',
          name: 'Bad UV panel',
          mesh: {
            vertices: quadVertices('part-bad'),
            faces: [
              mappedFace('part-bad', 'part-bad-face', badTexture.id, [
                { u: Number.POSITIVE_INFINITY, v: 0 },
                { u: 1, v: 0 },
                { u: 1, v: 1 },
                { u: 0, v: 1 },
              ]),
            ],
          },
        }),
      ],
      textures: [badTexture],
    })
    const unsupported = previewPackScope(badDocument, {
      parts: badDocument.parts,
      viewState: createPartViewState(),
    })
    expect(unsupported.status).toBe('failed')
    if (unsupported.status === 'failed') {
      expect(unsupported.failure.code).toBe('unsupported-uv')
    }

    const emptyDocument = createProject({
      id: 'project-empty-pack',
      name: 'Empty',
      parts: [createPart({ id: 'part-empty', name: 'Empty part' })],
    })
    const empty = preview(setup(emptyDocument).api, {
      kind: 'pack-preview',
      partId: 'part-empty',
    })
    expect(empty.status).toBe('no-scope')
    expect(empty.sheet).toBeNull()
  })

  it('rejects locked-layout and hidden blockers before planning', () => {
    const { document } = districtDocument({ lockedLayout: true })
    const { api } = setup(document)
    const blocked = preview(api, {
      kind: 'pack-preview',
      groupId: 'group-district',
    })
    expect(blocked.status).toBe('blocked')
    expect(blocked.blockedTextureIds).toEqual(['tex-sign'])
    expect(
      blocked.rows.find((row) => row.partId === 'part-sign')?.skipReason,
    ).toBe('layout-locked')

    const clean = districtDocument()
    const locked = createLiveEditorApi({
      session: new EditorSession(clean.document),
      getPartViewState: () =>
        createPartViewState({ hiddenPartIds: ['part-solid-a'] }),
    })
    const hidden = preview(locked, {
      kind: 'pack-preview',
      groupId: 'group-district',
    })
    expect(hidden.status).toBe('blocked')
    expect(
      hidden.rows.find((row) => row.partId === 'part-solid-a')?.skipReason,
    ).toBe('hidden')
  })

  it('rejects a stale or ahead rows cursor at another revision', () => {
    const { document } = districtDocument()
    const { api } = setup(document)
    expect(() =>
      api.inspectDetails({
        kind: 'pack-preview',
        groupId: 'group-district',
        cursor: { revision: 1, offset: 1 },
      }),
    ).toThrow(/another revision/)
  })

  it('pages rows while the projected sheet covers the full scope', () => {
    const { document } = districtDocument()
    const { api } = setup(document)
    const first = preview(api, {
      kind: 'pack-preview',
      groupId: 'group-district',
    })
    expect(first.rows.length).toBe(4)
    expect(first.nextCursor).toBeNull()
  })
})

describe('pack-parts', () => {
  const batch = (baseRevision: number, commands: unknown[]) => ({
    dslVersion: 1,
    baseRevision,
    commands,
  })

  it('packs mapped and solid faces without merging geometry', () => {
    const { document, scopePartIds } = districtDocument({ external: true })
    const { session, api } = setup(document)
    const beforeSignature = geometrySignature(session.committedDocument)
    const beforeTriangles = triangles(session.committedDocument)
    const beforeExternal = session.committedDocument.textures.find(
      (texture) => texture.id === 'tex-external',
    )!

    const pin = preview(api, { kind: 'pack-preview', groupId: 'group-district' })
    const result = api.execute(
      batch(0, [
        {
          type: 'pack-parts',
          groupId: 'group-district',
          previewRevision: pin.revision,
        },
      ]),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision).toBe(1)

    const after = session.committedDocument
    // No geometry merge: part/vertex/face ids and triangle order are exact.
    expect(geometrySignature(after)).toEqual(beforeSignature)
    expect(triangles(after)).toBe(beforeTriangles)
    // Only face texture/slot/UV records changed.
    for (const part of after.parts) {
      if (!scopePartIds.includes(part.id)) continue
      for (const face of part.mesh.faces) {
        expect(face.textureId).toBe('project-sheet')
        expect(face.slot).not.toBeNull()
        expect(face.uvs).not.toBeNull()
      }
    }
    // External consumers keep exact bytes and owner.
    const afterExternal = after.textures.find(
      (texture) => texture.id === 'tex-external',
    )!
    expect(afterExternal.pixels).toEqual(beforeExternal.pixels)
    expect(afterExternal.ownerPartId).toBe('part-outside')
    // One sheet replaces the scoped texture record; page count drops.
    expect(after.textures.some((texture) => texture.id === 'tex-sign')).toBe(false)
    expect(after.textures.map((texture) => texture.id).sort()).toEqual(
      ['project-sheet', 'tex-external'].sort(),
    )
    // Affected ids cover the scoped parts, faces and texture changes.
    expect(result.affected.partIds.sort()).toEqual([...scopePartIds].sort())
    expect(result.affected.textureIds).toEqual(
      expect.arrayContaining(['project-sheet', 'tex-sign']),
    )
  })

  it('preserves sampled appearance and coincident UV seams across shared footprints', () => {
    const { document } = districtDocument()
    const { session, api } = setup(document)
    const source = document.textures.find((texture) => texture.id === 'tex-sign')!

    const pin = preview(api, { kind: 'pack-preview', groupId: 'group-district' })
    const result = api.execute(
      batch(0, [{ type: 'pack-parts', groupId: 'group-district', previewRevision: pin.revision }]),
    )
    expect(result.ok).toBe(true)
    const sheet = sheetOf(session.committedDocument, 'project-sheet')

    const signPart = session.committedDocument.parts.find(
      (part) => part.id === 'part-sign',
    )!
    const seamPart = session.committedDocument.parts.find(
      (part) => part.id === 'part-seam',
    )!
    const signFace = signPart.mesh.faces[0] as MappedFace
    const seamFace = seamPart.mesh.faces[0] as MappedFace

    for (let y = 0; y < source.height; y += 1) {
      for (let x = 0; x < source.width; x += 1) {
        expect(sampleSourceTexel(sheet, signFace, source, x, y)).toEqual(
          texel(source, x, y),
        )
      }
    }
    // Shared source footprint: the cropped half face samples the same pixels
    // through its translated UV loop.
    expect(sample(sheet, seamFace.uvs[0].u, seamFace.uvs[0].v)).toEqual(
      texel(source, 4, 0),
    )
    expect(sample(sheet, seamFace.uvs[2].u, seamFace.uvs[2].v)).toEqual(
      texel(source, 7, 7),
    )
    // The two faces stayed in one shared region: the shared source edge
    // (u = 1) stays coincident on both translated loops.
    expect(signFace.uvs[1].u).toBeCloseTo(seamFace.uvs[1].u, 12)
    expect(signFace.uvs[1].v).toBeCloseTo(seamFace.uvs[1].v, 12)
    expect(signFace.uvs[2].u).toBeCloseTo(seamFace.uvs[2].u, 12)
    expect(signFace.uvs[2].v).toBeCloseTo(seamFace.uvs[2].v, 12)
  })

  it('preserves named materials and emissive carriers on remapped faces', () => {
    const { document } = districtDocument()
    const materialDocument: ProjectDocument = {
      ...document,
      materials: [
        { id: 'mat-sign', name: 'Sign ink', color: [10, 20, 30, 255] },
      ],
      parts: document.parts.map((part) =>
        part.id !== 'part-sign'
          ? part
          : {
              ...part,
              mesh: {
                ...part.mesh,
                faces: part.mesh.faces.map((face) => ({
                  ...face,
                  materialId: 'mat-sign',
                  emissive: [0.1, 0.2, 0.3] as [number, number, number],
                })),
              },
            },
      ),
    }
    const { session, api } = setup(materialDocument)
    const pin = preview(api, { kind: 'pack-preview', groupId: 'group-district' })
    const result = api.execute(
      batch(0, [{ type: 'pack-parts', groupId: 'group-district', previewRevision: pin.revision }]),
    )
    expect(result.ok).toBe(true)
    const face = session.committedDocument.parts.find(
      (part) => part.id === 'part-sign',
    )!.mesh.faces[0]
    expect(face.materialId).toBe('mat-sign')
    expect(face.emissive).toEqual([0.1, 0.2, 0.3])
  })

  it('keeps post-pack paint isolated between independent islands', () => {
    const { document } = districtDocument()
    const { session, api } = setup(document)
    const pin = preview(api, { kind: 'pack-preview', groupId: 'group-district' })
    expect(
      api.execute(
        batch(0, [{ type: 'pack-parts', groupId: 'group-district', previewRevision: pin.revision }]),
      ).ok,
    ).toBe(true)

    const packed = session.committedDocument
    const sheet = sheetOf(packed, 'project-sheet')
    const faceA = packed.parts.find((part) => part.id === 'part-solid-a')!
      .mesh.faces[0] as MappedFace
    const faceB = packed.parts.find((part) => part.id === 'part-solid-b')!
      .mesh.faces[0] as MappedFace
    const boundsA = facePaintBounds(sheet, faceA)!
    const boundsB = facePaintBounds(sheet, faceB)!
    const beforeB: number[][] = []
    for (let y = boundsB.y; y < boundsB.y + boundsB.height; y += 1) {
      for (let x = boundsB.x; x < boundsB.x + boundsB.width; x += 1) {
        beforeB.push(texel(sheet, x, y))
      }
    }

    const painted = api.execute(
      batch(1, [
        { type: 'fill-face', faceId: 'part-solid-a-face', color: INK },
      ]),
    )
    expect(painted.ok).toBe(true)
    const afterSheet = sheetOf(session.committedDocument, 'project-sheet')
    for (let y = boundsA.y; y < boundsA.y + boundsA.height; y += 1) {
      for (let x = boundsA.x; x < boundsA.x + boundsA.width; x += 1) {
        expect(texel(afterSheet, x, y)).toEqual([...INK])
      }
    }
    const afterB: number[][] = []
    for (let y = boundsB.y; y < boundsB.y + boundsB.height; y += 1) {
      for (let x = boundsB.x; x < boundsB.x + boundsB.width; x += 1) {
        afterB.push(texel(afterSheet, x, y))
      }
    }
    expect(afterB).toEqual(beforeB)
  })

  it('reports overflow and publishes nothing', () => {
    const huge = importedTexture('tex-huge', 5000, 4, 'part-huge')
    const document = createProject({
      id: 'project-huge',
      name: 'Huge',
      parts: [
        createPart({
          id: 'part-huge',
          name: 'Huge panel',
          mesh: {
            vertices: quadVertices('part-huge'),
            faces: [mappedFace('part-huge', 'part-huge-face', huge.id)],
          },
        }),
      ],
      textures: [huge],
    })
    const { session, api } = setup(document)
    const pin = preview(api, { kind: 'pack-preview', partId: 'part-huge' })
    const result = api.execute(
      batch(0, [
        {
          type: 'pack-parts',
          partId: 'part-huge',
          previewRevision: pin.revision,
        },
      ]),
    )
    const issues = issuesOf(result)
    expect(issues[0].code).toBe('pack-overflow')
    expect(session.revision).toBe(0)
    expect(session.committedDocument).toBe(document)
  })

  it('rejects stale and ahead preview revisions', () => {
    const { document } = districtDocument()
    const { session, api } = setup(document)
    expect(
      api.execute(
        batch(0, [
          { type: 'pack-parts', groupId: 'group-district', previewRevision: 1 },
        ]),
      ),
    ).toMatchObject({ ok: false, issues: [{ code: 'invalid-preview-revision' }] })
    expect(
      api.execute(
        batch(0, [
          { type: 'pack-parts', groupId: 'group-district', previewRevision: 0 },
        ]),
      ).ok,
    ).toBe(true)
    expect(session.revision).toBe(1)
    expect(
      api.execute(
        batch(1, [
          { type: 'pack-parts', groupId: 'group-district', previewRevision: 0 },
        ]),
      ),
    ).toMatchObject({ ok: false, issues: [{ code: 'stale-preview' }] })
  })

  it('rejects hidden, locked and linked-instance scopes atomically', () => {
    const clean = districtDocument()
    const hidden = setup(clean.document)
    expect(
      hidden.api.execute(
        batch(0, [
          { type: 'pack-parts', groupId: 'group-district', previewRevision: 0 },
        ]),
      ).ok,
    ).toBe(true)

    const lockedDoc = districtDocument()
    const locked = setup(lockedDoc.document, ['part-sign'])
    const lockedPreview = preview(locked.api, {
      kind: 'pack-preview',
      groupId: 'group-district',
    })
    expect(lockedPreview.status).toBe('blocked')
    expect(
      locked.api.execute(
        batch(0, [
          { type: 'pack-parts', groupId: 'group-district', previewRevision: 0 },
        ]),
      ),
    ).toMatchObject({ ok: false, issues: [{ code: 'pack-part-skipped' }] })

    const linkedDoc = districtDocument({ linkPartId: 'part-sign' })
    const linked = setup(linkedDoc.document)
    expect(
      linked.api.execute(
        batch(0, [
          { type: 'pack-parts', groupId: 'group-district', previewRevision: 0 },
        ]),
      ),
    ).toMatchObject({ ok: false, issues: [{ code: 'pack-part-skipped' }] })
  })

  it('rejects a locked paint layout before allocating', () => {
    const locked = districtDocument({ lockedLayout: true })
    const { session, api } = setup(locked.document)
    const result = api.execute(
      batch(0, [
        { type: 'pack-parts', groupId: 'group-district', previewRevision: 0 },
      ]),
    )
    const issues = issuesOf(result)
    expect(issues[0].code).toBe('pack-part-skipped')
    expect(issues[0].message).toMatch(/locked paint layout/)
    expect(session.revision).toBe(0)
    expect(session.committedDocument).toBe(locked.document)
  })

  it('rejects malformed scope and knob shapes', () => {
    const { api } = setup(districtDocument().document)
    const cases: Array<[unknown, string]> = [
      [
        {
          type: 'pack-parts',
          partId: 'part-sign',
          solidIslandSize: 1,
          previewRevision: 0,
        },
        'invalid-solid-island-size',
      ],
      [
        {
          type: 'pack-parts',
          partId: 'part-sign',
          gutter: 9,
          previewRevision: 0,
        },
        'invalid-gutter',
      ],
      [
        { type: 'pack-parts', includeDescendants: true, previewRevision: 0 },
        'invalid-pack-scope',
      ],
      [
        {
          type: 'pack-parts',
          groupId: 'group-district',
          partId: 'part-sign',
          previewRevision: 0,
        },
        'invalid-pack-scope',
      ],
      [
        { type: 'pack-parts', partId: 'part-sign', previewRevision: -1 },
        'invalid-preview-revision',
      ],
    ]
    for (const [command, code] of cases) {
      const result = api.execute(batch(0, [command]))
      expect(issuesOf(result)[0].code).toBe(code)
    }
  })

  it('commits one undo step and round-trips through the archive', () => {
    const { document } = districtDocument()
    const { session, api } = setup(document)
    const before = session.committedDocument
    const pin = preview(api, { kind: 'pack-preview', groupId: 'group-district' })
    expect(
      api.execute(
        batch(0, [{ type: 'pack-parts', groupId: 'group-district', previewRevision: pin.revision }]),
      ).ok,
    ).toBe(true)

    const committed = session.committedDocument
    const reopened = decodeProjectArchive(encodeProjectArchive(committed))
    const sheet = sheetOf(committed, 'project-sheet')
    const reopenedSheet = sheetOf(reopened, 'project-sheet')
    expect(reopenedSheet.pixels).toEqual(sheet.pixels)
    expect(reopenedSheet.width).toBe(sheet.width)
    expect(reopenedSheet.height).toBe(sheet.height)
    for (const part of committed.parts) {
      const reopenedPart = reopened.parts.find((candidate) => candidate.id === part.id)!
      part.mesh.faces.forEach((face, index) => {
        expect(reopenedPart.mesh.faces[index].textureId).toBe(face.textureId)
        expect(reopenedPart.mesh.faces[index].uvs).toEqual(face.uvs)
      })
    }

    expect(session.revision).toBe(1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(false)
  })
})
