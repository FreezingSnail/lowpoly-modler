/**
 * 4m0.4 surface-analysis: scoped world-area accounting, base RGBA vs resolved
 * solid color rankings, named material bindings, appearance flags, mapped /
 * enabled-normal coverage, unique shared sheets, bounds/paging and read-only
 * validation. Also compares coverage totals with render/review baselines.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  PNG_SIGNATURE,
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type Face,
  type GroupRecord,
  type MappedFace,
  type MaterialRecord,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type SolidFace,
  type TextureNormalMap,
  type TextureRecord,
  type Transform,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { collectBaselineMetrics } from './sceneRender'
import {
  InspectionError,
  MAX_SURFACE_ANALYSIS_SHEETS_PAGE_BYTES,
  MAX_SURFACE_ANALYSIS_TOP_ROWS,
  validateInspectionQuery,
  type SurfaceAnalysisInspectionResult,
} from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'
import { measureWorldSurface } from './worldSurfaceArea'

const IDENTITY = createIdentityTransform()

function quadVertexIds(partId: string): string[] {
  return [0, 1, 2, 3].map((index) => `${partId}-v${index}`)
}

function quadVertices(partId: string): PartRecord['mesh']['vertices'] {
  return [
    { id: `${partId}-v0`, position: { x: 0, y: 0, z: 0 } },
    { id: `${partId}-v1`, position: { x: 1, y: 0, z: 0 } },
    { id: `${partId}-v2`, position: { x: 1, y: 1, z: 0 } },
    { id: `${partId}-v3`, position: { x: 0, y: 1, z: 0 } },
  ]
}

function quadUvs(vertexIds: readonly string[]) {
  return vertexIds.map((_, index) => ({
    u: index === 0 || index === 3 ? 0 : 1,
    v: index < 2 ? 0 : 1,
  }))
}

function solidFace(
  partId: string,
  faceId: string,
  color: Rgba,
  extras: Partial<Omit<SolidFace, 'textureId' | 'slot' | 'uvs'>> = {},
): SolidFace {
  const { vertexIds = quadVertexIds(partId), ...rest } = extras
  return {
    ...rest,
    id: faceId,
    vertexIds,
    baseColor: [...color] as Rgba,
    textureId: null,
    slot: null,
    uvs: null,
  }
}

function mappedFace(
  partId: string,
  faceId: string,
  textureId: string,
  color: Rgba,
  extras: Partial<Omit<MappedFace, 'textureId'>> = {},
): MappedFace {
  const { vertexIds = quadVertexIds(partId), ...rest } = extras
  return {
    id: faceId,
    baseColor: [...color] as Rgba,
    textureId,
    slot: 0,
    uvs: quadUvs(vertexIds),
    ...rest,
    vertexIds,
  }
}

function makePart(
  id: string,
  faces: Face[],
  options: {
    parentGroupId?: string | null
    transform?: Transform
    extraVertices?: PartRecord['mesh']['vertices']
  } = {},
): PartRecord {
  return createPart({
    id,
    name: id,
    parentGroupId: options.parentGroupId ?? null,
    ...(options.transform === undefined ? {} : { transform: options.transform }),
    mesh: {
      vertices: [...quadVertices(id), ...(options.extraVertices ?? [])],
      faces,
    },
  })
}

function makeGroup(
  id: string,
  parentGroupId: string | null = null,
  scale = { x: 1, y: 1, z: 1 },
): GroupRecord {
  return createGroup({
    id,
    name: id,
    parentGroupId,
    transform: { ...IDENTITY, scale },
  })
}

function normalLayer(
  width: number,
  height: number,
  options: Partial<Pick<TextureNormalMap, 'kind' | 'enabled' | 'strength'>> = {},
): TextureNormalMap {
  return {
    kind: options.kind ?? 'png',
    enabled: options.enabled ?? true,
    strength: options.strength ?? 1,
    sourceBytes: Uint8Array.from([...PNG_SIGNATURE, 1, 2, 3]),
    width,
    height,
  }
}

function makeTexture(
  id: string,
  options: {
    ownerPartId?: string
    width?: number
    height?: number
    normalMap?: TextureNormalMap
    fill?: number
  } = {},
): TextureRecord {
  const width = options.width ?? 4
  const height = options.height ?? 4
  return {
    id,
    ownerPartId: options.ownerPartId ?? 'p1',
    width,
    height,
    pixels: new Uint8Array(width * height * 4).fill(options.fill ?? 7),
    ...(options.normalMap === undefined ? {} : { normalMap: options.normalMap }),
  }
}

function material(
  id: string,
  name: string,
  color: Rgba,
  extra: Partial<MaterialRecord> = {},
): MaterialRecord {
  return { id, name, color: [...color] as Rgba, ...extra }
}

function setup(document: ProjectDocument) {
  const session = new EditorSession(document)
  const selection = { partIds: ['p1'], groupIds: [], faceIds: [] }
  const getSelection = vi.fn(() => selection)
  const api = createLiveEditorApi({ session, getSelection })
  return { session, api, getSelection, selection }
}

function analyze(
  api: LiveEditorApi,
  scope: {
    groupId?: string
    partId?: string
    includeDescendants?: boolean
    cursor?: { revision: number; offset: number }
  } = {},
): SurfaceAnalysisInspectionResult {
  return api.inspectDetails({
    kind: 'surface-analysis',
    ...scope,
  }) as SurfaceAnalysisInspectionResult
}

function collectForbiddenKeys(
  value: unknown,
  found: string[] = [],
  path = '$',
): string[] {
  if (value === null || typeof value !== 'object') return found
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
    found.push(`${path}:binary`)
    return found
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) =>
      collectForbiddenKeys(entry, found, `${path}[${index}]`),
    )
    return found
  }
  for (const [key, entry] of Object.entries(value)) {
    if (/pixels|sourceBytes|base64|pngData|arrayBuffer/i.test(key)) {
      found.push(`${path}.${key}`)
    }
    collectForbiddenKeys(entry, found, `${path}.${key}`)
  }
  return found
}

function errorCode(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof InspectionError) return error.code
    throw error
  }
  throw new Error('expected InspectionError')
}

describe('surface-analysis scope, validation and read-only behavior', () => {
  function fixture(): ProjectDocument {
    return createProject({
      id: 'p-surface-scope',
      name: 'Surface scope',
      groups: [
        makeGroup('g-root'),
        makeGroup('g-child', 'g-root'),
        makeGroup('g-grandchild', 'g-child'),
        makeGroup('g-empty'),
      ],
      parts: [
        makePart('p1', [solidFace('p1', 'f1', [10, 0, 0, 255])]),
        makePart('p-root', [solidFace('p-root', 'f-root', [20, 0, 0, 255])], {
          parentGroupId: 'g-root',
        }),
        makePart('p-child', [solidFace('p-child', 'f-child', [30, 0, 0, 255])], {
          parentGroupId: 'g-child',
        }),
        makePart(
          'p-grand',
          [solidFace('p-grand', 'f-grand', [40, 0, 0, 255])],
          { parentGroupId: 'g-grandchild' },
        ),
      ],
    })
  }

  it('resolves whole scene, part, direct group children and descendant subtrees', () => {
    const { api } = setup(fixture())
    expect(analyze(api)).toMatchObject({
      kind: 'surface-analysis',
      revision: 0,
      scope: { groupId: null, partId: null, includeDescendants: false },
      partCount: 4,
      faceCount: 4,
    })
    expect(analyze(api, { partId: 'p1' })).toMatchObject({
      scope: { groupId: null, partId: 'p1', includeDescendants: false },
      partCount: 1,
      faceCount: 1,
    })
    expect(analyze(api, { groupId: 'g-root' })).toMatchObject({
      scope: { groupId: 'g-root', partId: null, includeDescendants: false },
      partCount: 1,
      faceCount: 1,
    })
    expect(
      analyze(api, { groupId: 'g-root', includeDescendants: true }),
    ).toMatchObject({
      scope: { groupId: 'g-root', partId: null, includeDescendants: true },
      partCount: 3,
      faceCount: 3,
    })
    const empty = analyze(api, { groupId: 'g-empty' })
    expect(empty.partCount).toBe(0)
    expect(empty.faceCount).toBe(0)
    expect(empty.sheetCount).toBe(0)
    expect(empty.coverage.unmeasuredReason).toBe('no-member-parts')
    expect(empty.coverage.mapped.fraction).toBeNull()
    expect(empty.coverage.mapped.denominator).toBe(0)
  })

  it('validates scope, cursor and read-only state (revision/document/selection/history unchanged)', () => {
    const { api, session, selection, getSelection } = setup(fixture())
    const document = session.document
    expect(
      validateInspectionQuery({
        kind: 'surface-analysis',
        groupId: 'g-root',
        partId: 'p-root',
      }),
    ).not.toEqual([])
    expect(
      validateInspectionQuery({
        kind: 'surface-analysis',
        includeDescendants: true,
      }),
    ).not.toEqual([])
    expect(
      validateInspectionQuery({ kind: 'surface-analysis', extra: true }),
    ).not.toEqual([])
    expect(
      validateInspectionQuery({ kind: 'surface-analysis', cursor: { revision: 0, offset: 0 } }),
    ).not.toEqual([])
    expect(
      validateInspectionQuery({
        kind: 'surface-analysis',
        groupId: 'g-root',
        includeDescendants: true,
        cursor: { revision: 0, offset: 1 },
      }),
    ).toEqual([])

    expect(errorCode(() => analyze(api, { partId: 'missing' }))).toBe('unknown-part')
    expect(errorCode(() => analyze(api, { groupId: 'missing' }))).toBe('unknown-group')
    expect(
      errorCode(() =>
        analyze(api, { groupId: 'g-root', cursor: { revision: 9, offset: 1 } }),
      ),
    ).toBe('stale-revision')
    expect(
      errorCode(() =>
        analyze(api, { groupId: 'g-root', cursor: { revision: 0, offset: 1 } }),
      ),
    ).toBe('invalid-arguments')

    const revision = session.revision
    const beforeUndo = session.canUndo
    const beforeRedo = session.canRedo
    const result = analyze(api)
    expect(result.revision).toBe(revision)
    expect(session.revision).toBe(revision)
    expect(session.document).toBe(document)
    expect(session.committedDocument).toBe(document)
    expect(session.canUndo).toBe(beforeUndo)
    expect(session.canRedo).toBe(beforeRedo)
    expect(selection).toEqual({ partIds: ['p1'], groupIds: [], faceIds: [] })
    expect(getSelection).toHaveBeenCalledTimes(0)
  })
})

describe('surface-analysis color, material and appearance separation', () => {
  it('separates stored base RGBA from visible solid overrides and named/dangling bindings', () => {
    const document = createProject({
      id: 'p-surface-colors',
      name: 'Surface colors',
      parts: [
        makePart('p1', [
          solidFace('p1', 'f-override', [10, 20, 30, 255], {
            materialId: 'mat-red',
          }),
          solidFace('p1', 'f-plain', [10, 20, 30, 255]),
          mappedFace('p1', 'f-mapped', 'sheet-a', [10, 20, 30, 255], {
            materialId: 'mat-missing',
          }),
          solidFace('p1', 'f-last', [99, 99, 99, 255]),
        ]),
      ],
      textures: [makeTexture('sheet-a')],
      materials: [material('mat-red', 'Red', [200, 10, 10, 255])],
    })
    const { api } = setup(document)
    const result = analyze(api)
    expect(result.faceCount).toBe(4)
    expect(result.baseColors.distinctCount).toBe(2)
    expect(result.baseColors.top).toEqual([
      { color: [10, 20, 30, 255], faceCount: 3, area: 3, partCount: 1 },
      { color: [99, 99, 99, 255], faceCount: 1, area: 1, partCount: 1 },
    ])
    // Solid colors exclude mapped faces and resolve the material override.
    expect(result.solidColors.top).toEqual([
      { color: [10, 20, 30, 255], faceCount: 1, area: 1, partCount: 1 },
      { color: [99, 99, 99, 255], faceCount: 1, area: 1, partCount: 1 },
      { color: [200, 10, 10, 255], faceCount: 1, area: 1, partCount: 1 },
    ])
    expect(result.materials).toMatchObject({
      assignedFaceCount: 2,
      unassignedFaceCount: 2,
      danglingBindingFaceCount: 1,
      distinctBindingCount: 2,
      returnedCount: 2,
      omittedCount: 0,
      omittedFaceCount: 0,
    })
    expect(result.materials.top).toEqual([
      {
        materialId: 'mat-missing',
        name: null,
        resolved: false,
        faceCount: 1,
        solidFaceCount: 0,
        mappedFaceCount: 1,
        partCount: 1,
        color: null,
      },
      {
        materialId: 'mat-red',
        name: 'Red',
        resolved: true,
        faceCount: 1,
        solidFaceCount: 1,
        mappedFaceCount: 0,
        partCount: 1,
        color: [200, 10, 10, 255],
      },
    ])
  })

  it('reports emissive glass alpha/transparency, unlit and sided flags with shared resolvers', () => {
    const document = createProject({
      id: 'p-surface-flags',
      name: 'Surface flags',
      groups: [],
      parts: [
        makePart('p1', [
          solidFace('p1', 'f-glass', [200, 220, 255, 255], {
            materialId: 'mat-glass',
          }),
          solidFace('p1', 'f-unlit', [255, 255, 255, 255], {
            materialId: 'mat-unlit',
          }),
          solidFace('p1', 'f-front', [255, 255, 255, 255], {
            materialId: 'mat-front',
            twoSided: true,
          }),
          solidFace('p1', 'f-face-two', [255, 255, 255, 255], {
            twoSided: true,
          }),
          solidFace('p1', 'f-mask', [255, 255, 255, 255], {
            alphaMode: 'MASK',
          }),
          solidFace('p1', 'f-opaque', [10, 20, 30, 80], {
            alphaMode: 'OPAQUE',
          }),
          solidFace('p1', 'f-legacy-alpha', [10, 20, 30, 100]),
        ]),
        makePart('p-plane', [solidFace('p-plane', 'f-plane', [1, 2, 3, 255])]),
      ],
      materials: [
        material('mat-glass', 'Glass', [200, 220, 255, 80], {
          emissive: [0.2, 0.5, 0.8],
          emissiveStrength: 2,
          alphaMode: 'BLEND',
          doubleSided: true,
        }),
        material('mat-unlit', 'Unlit', [255, 255, 255, 255], {
          unlit: true,
        }),
        material('mat-front', 'Front', [255, 255, 255, 255], {
          doubleSided: false,
        }),
      ],
    })
    const { api } = setup(document)
    const result = analyze(api)
    expect(result.faceCount).toBe(8)
    expect(result.appearance).toEqual({
      unlitFaceCount: 1,
      emissiveFaceCount: 1,
      // Glass (BLEND), mask (MASK) and unspecified low-alpha legacy face.
      transparentFaceCount: 3,
      // Glass doubleSided true, face-two true, one-face plane legacy rule.
      twoSidedFaceCount: 3,
      alphaModeFaceCounts: {
        unspecified: 5,
        opaque: 1,
        mask: 1,
        blend: 1,
      },
    })
    // Material explicit doubleSided false overrides face twoSided true.
    expect(result.materials.top.find((row) => row.materialId === 'mat-front'))
      .toMatchObject({ faceCount: 1, solidFaceCount: 1, mappedFaceCount: 0 })
  })
})

describe('surface-analysis sheets, normal coverage and no pixel payloads', () => {
  it('dedupes shared sheets by id, keeps stored normal metadata separate and returns no pixels', () => {
    const sharedNormal = normalLayer(8, 4, { enabled: true, strength: 1.5 })
    const zeroStrengthNormal = normalLayer(4, 4, { enabled: true, strength: 0 })
    const disabledNormal = normalLayer(4, 4, { enabled: false, strength: 1 })
    const document = createProject({
      id: 'p-surface-sheets',
      name: 'Surface sheets',
      parts: [
        makePart('p1', [
          mappedFace('p1', 'f-shared-1', 'shared-sheet', [1, 2, 3, 255]),
          mappedFace('p1', 'f-zero', 'zero-sheet', [1, 2, 3, 255]),
          solidFace('p1', 'f-solid', [4, 5, 6, 255]),
        ]),
        makePart('p2', [
          mappedFace('p2', 'f-shared-2', 'shared-sheet', [7, 8, 9, 255]),
          mappedFace('p2', 'f-disabled', 'disabled-sheet', [7, 8, 9, 255]),
        ]),
      ],
      textures: [
        makeTexture('shared-sheet', {
          ownerPartId: 'p1',
          width: 8,
          height: 4,
          normalMap: sharedNormal,
          fill: 17,
        }),
        makeTexture('zero-sheet', {
          ownerPartId: 'p1',
          width: 4,
          height: 4,
          normalMap: zeroStrengthNormal,
          fill: 33,
        }),
        makeTexture('disabled-sheet', {
          ownerPartId: 'p2',
          width: 4,
          height: 4,
          normalMap: disabledNormal,
          fill: 49,
        }),
      ],
    })
    const { api } = setup(document)
    const result = analyze(api)
    expect(result.sheetCount).toBe(3)
    expect(result.sheets.map((sheet) => sheet.textureId)).toEqual([
      'disabled-sheet',
      'shared-sheet',
      'zero-sheet',
    ])
    expect(result.sheets.find((sheet) => sheet.textureId === 'shared-sheet'))
      .toEqual({
        textureId: 'shared-sheet',
        ownerPartId: 'p1',
        width: 8,
        height: 4,
        kind: 'legacy-slot',
        faceCount: 2,
        mappedFaceCount: 2,
        mappedArea: 2,
        normalMappedFaceCount: 2,
        normalMappedArea: 2,
        normalMap: {
          kind: 'png',
          enabled: true,
          strength: 1.5,
          width: 8,
          height: 4,
          effective: true,
        },
      })
    expect(result.sheets.find((sheet) => sheet.textureId === 'zero-sheet'))
      .toMatchObject({
        mappedFaceCount: 1,
        normalMappedFaceCount: 0,
        normalMap: { enabled: true, strength: 0, effective: false },
      })
    expect(result.sheets.find((sheet) => sheet.textureId === 'disabled-sheet'))
      .toMatchObject({
        mappedFaceCount: 1,
        normalMappedFaceCount: 0,
        normalMap: { enabled: false, strength: 1, effective: false },
      })
    expect(result.coverage.mapped).toMatchObject({
      faceCount: 4,
      paintableFaceCount: 4,
      area: 4,
      fraction: 4 / 5,
      denominator: 5,
    })
    expect(result.coverage.normalMapped).toMatchObject({
      faceCount: 2,
      area: 2,
      fraction: 2 / 5,
      denominator: 5,
    })
    expect(result.coverage.unmapped).toMatchObject({
      faceCount: 1,
      area: 1,
      solidFaceCount: 1,
      solidArea: 1,
      missingTextureFaceCount: 0,
      unmappedPaintableFaceCount: 0,
    })

    expect(collectForbiddenKeys(result)).toEqual([])
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('base64')
    expect(serialized).not.toContain('data:image')
    expect(serialized).not.toContain('iVBORw0KGgo')
    for (const texture of document.textures) {
      expect(serialized).not.toContain(Buffer.from(texture.pixels).toString('base64'))
      const layer = texture.normalMap
      if (layer !== undefined) {
        expect(serialized).not.toContain(
          Buffer.from(layer.sourceBytes).toString('base64'),
        )
      }
    }
  })
})

describe('surface-analysis area accounting, scaling and baseline parity', () => {
  it('matches review/render baseline totals under nonuniform parent and part scaling', () => {
    const document = createProject({
      id: 'p-surface-scale',
      name: 'Surface scale',
      groups: [makeGroup('g-parent', null, { x: 1.5, y: 0.5, z: 1 })],
      parts: [
        makePart(
          'p-scaled',
          [mappedFace('p-scaled', 'f-scaled', 'sheet-map', [1, 2, 3, 255])],
          {
            parentGroupId: 'g-parent',
            transform: {
              ...IDENTITY,
              scale: { x: 2, y: 3, z: 1 },
            },
          },
        ),
        makePart('p-solid', [solidFace('p-solid', 'f-solid', [4, 5, 6, 255])], {
          transform: { ...IDENTITY, scale: { x: 2, y: 1, z: 1 } },
        }),
      ],
      textures: [
        makeTexture('sheet-map', {
          ownerPartId: 'p-scaled',
          normalMap: normalLayer(4, 4, { kind: 'height', enabled: true, strength: 1 }),
        }),
      ],
    })
    const { api } = setup(document)

    const scaled = analyze(api, { partId: 'p-scaled' })
    // Local 1x1 quad scaled by (2*1.5, 3*0.5) in world XY = 4.5 m^2.
    expect(scaled.coverage).toMatchObject({
      unit: 'square-meters',
      faceCount: 1,
      measuredFaceCount: 1,
      unmeasuredFaceCount: 0,
      degenerateFaceCount: 0,
      mapped: {
        faceCount: 1,
        paintableFaceCount: 1,
        area: 4.5,
        fraction: 1,
        denominator: 4.5,
      },
      normalMapped: {
        faceCount: 1,
        area: 4.5,
        fraction: 1,
        denominator: 4.5,
      },
    })

    const baselineTargets = collectBaselineMetrics(document, undefined, [
      'p-scaled',
      'g-parent',
      'p-solid',
    ])
    const scaledBaseline = baselineTargets.targets['p-scaled'].surface
    expect(scaled.coverage.mapped.area).toBe(scaledBaseline.mappedArea)
    expect(scaled.coverage.mapped.fraction).toBe(scaledBaseline.mappedAreaFraction)
    expect(scaled.coverage.normalMapped.area).toBe(scaledBaseline.normalMappedArea)
    expect(scaled.coverage.normalMapped.fraction).toBe(
      scaledBaseline.normalMappedAreaFraction,
    )
    expect(scaled.coverage.mapped.denominator).toBe(scaledBaseline.measuredArea)

    const whole = analyze(api)
    const sceneBaseline = baselineTargets.scene.surface
    expect(whole.partCount).toBe(2)
    expect(whole.faceCount).toBe(sceneBaseline.faceCount)
    expect(whole.coverage.measuredFaceCount).toBe(2)
    expect(whole.coverage.mapped.area).toBe(sceneBaseline.mappedArea)
    expect(whole.coverage.mapped.fraction).toBe(sceneBaseline.mappedAreaFraction)
    expect(whole.coverage.normalMapped.area).toBe(sceneBaseline.normalMappedArea)
    expect(whole.coverage.normalMapped.fraction).toBe(
      sceneBaseline.normalMappedAreaFraction,
    )
    expect(whole.coverage.measuredArea).toBe(2 + 4.5)
    expect(whole.coverage.mapped.denominator).toBe(6.5)

    const parent = analyze(api, { groupId: 'g-parent', includeDescendants: true })
    const parentBaseline = baselineTargets.targets['g-parent'].surface
    expect(parent.coverage.mapped.area).toBe(parentBaseline.mappedArea)
    expect(parent.coverage.normalMapped.area).toBe(parentBaseline.normalMappedArea)
    expect(parent.coverage.mapped.fraction).toBe(parentBaseline.mappedAreaFraction)
  })

  it('counts unmapped solids, degenerate faces and empty denominators explicitly', () => {
    const document = createProject({
      id: 'p-surface-degenerate',
      name: 'Surface degenerate',
      parts: [
        makePart(
          'p1',
          [
            solidFace('p1', 'f-solid-ok', [10, 0, 0, 255]),
            solidFace('p1', 'f-solid-deg', [20, 0, 0, 255], {
              vertexIds: ['p1-d0', 'p1-d1', 'p1-d2'],
            }),
            mappedFace('p1', 'f-mapped', 'sheet-a', [30, 0, 0, 255]),
          ],
          {
            extraVertices: [
              { id: 'p1-d0', position: { x: 0, y: 0, z: 0 } },
              { id: 'p1-d1', position: { x: 1, y: 0, z: 0 } },
              { id: 'p1-d2', position: { x: 2, y: 0, z: 0 } },
            ],
          },
        ),
        makePart('p-deg', [
          solidFace('p-deg', 'f-deg-only', [40, 0, 0, 255], {
            vertexIds: ['p-deg-d0', 'p-deg-d1', 'p-deg-d2'],
          }),
        ], {
          extraVertices: [
            { id: 'p-deg-d0', position: { x: 0, y: 0, z: 0 } },
            { id: 'p-deg-d1', position: { x: 1, y: 0, z: 0 } },
            { id: 'p-deg-d2', position: { x: 2, y: 0, z: 0 } },
          ],
        }),
      ],
      textures: [makeTexture('sheet-a')],
    })
    const { api } = setup(document)
    const result = analyze(api, { partId: 'p1' })
    expect(result.faceCount).toBe(3)
    expect(result.coverage).toMatchObject({
      faceCount: 3,
      measuredFaceCount: 3,
      unmeasuredFaceCount: 0,
      degenerateFaceCount: 1,
      unmeasuredReason: null,
      mapped: {
        faceCount: 1,
        paintableFaceCount: 1,
        area: 1,
        fraction: 0.5,
        denominator: 2,
      },
      normalMapped: { faceCount: 0, area: 0, fraction: 0, denominator: 2 },
      unmapped: {
        faceCount: 2,
        area: 1,
        solidFaceCount: 2,
        solidArea: 1,
        missingTextureFaceCount: 0,
        missingTextureArea: 0,
        unmappedPaintableFaceCount: 0,
        unmappedPaintableArea: 0,
      },
    })
    // Degenerate face still counts in stored base-color ranking with zero area.
    expect(result.baseColors.top).toContainEqual({
      color: [20, 0, 0, 255],
      faceCount: 1,
      area: 0,
      partCount: 1,
    })

    const zeroArea = analyze(api, { partId: 'p-deg' })
    expect(zeroArea.coverage).toMatchObject({
      measuredFaceCount: 1,
      unmeasuredFaceCount: 0,
      degenerateFaceCount: 1,
      unmeasuredReason: 'zero-surface-area',
      mapped: { area: 0, fraction: null, denominator: 0 },
      normalMapped: { area: 0, fraction: null, denominator: 0 },
    })
  })

  it('keeps incomplete world-surface faces unmeasured in the shared helper', () => {
    const raw: ProjectDocument = createProject({
      id: 'p-raw-surface',
      name: 'Raw surface helper',
      parts: [
        makePart('p1', [
          solidFace('p1', 'f-ok', [1, 2, 3, 255]),
          {
            id: 'f-missing-vertex',
            vertexIds: ['p1-v0', 'p1-v1', 'missing-v'],
            baseColor: [1, 2, 3, 255],
            textureId: null,
            slot: null,
            uvs: null,
          },
        ]),
      ],
    })
    const totals = measureWorldSurface(raw, raw.parts, undefined, (sample) => {
      if (sample.face.id === 'f-missing-vertex') {
        expect(sample).toMatchObject({
          measured: false,
          degenerate: false,
          area: 0,
        })
      }
    })
    expect(totals).toMatchObject({
      faceCount: 2,
      measuredFaceCount: 1,
      unmeasuredFaceCount: 1,
      degenerateFaceCount: 0,
      measuredArea: 1,
    })
  })
})

describe('surface-analysis bounds and paging', () => {
  it('caps top color and material rows at 32 with exact omitted counts and deterministic ordering', () => {
    const faces: Face[] = []
    for (let index = 1; index <= 40; index += 1) {
      faces.push(
        solidFace('p1', `f-color-${index}`, [index, 0, 0, 255], {
          materialId: `mat-${String(index).padStart(2, '0')}`,
        }),
      )
    }
    // Extra repeat of color 40 makes the lexicographically highest color
    // rank first by count; ties then sort by RGBA ascending.
    faces.push(
      solidFace('p1', 'f-color-40-repeat', [40, 0, 0, 255], {
        materialId: 'mat-01',
      }),
    )
    const materials = Array.from({ length: 40 }, (_, index) => {
      const number = index + 1
      return material(
        `mat-${String(number).padStart(2, '0')}`,
        `Material ${number}`,
        [number, 0, 0, 255],
      )
    })
    const document = createProject({
      id: 'p-surface-bounds',
      name: 'Surface bounds',
      parts: [makePart('p1', faces)],
      materials,
    })
    const { api } = setup(document)
    const result = analyze(api)
    expect(MAX_SURFACE_ANALYSIS_TOP_ROWS).toBe(32)
    expect(result.baseColors.distinctCount).toBe(40)
    expect(result.baseColors.returnedCount).toBe(32)
    expect(result.baseColors.omittedCount).toBe(8)
    expect(result.baseColors.omittedFaceCount).toBe(8)
    expect(result.baseColors.top).toHaveLength(32)
    expect(result.baseColors.top[0]).toMatchObject({
      color: [40, 0, 0, 255],
      faceCount: 2,
      area: 2,
    })
    expect(result.baseColors.top[1].color).toEqual([1, 0, 0, 255])
    expect(result.baseColors.top[31].color).toEqual([31, 0, 0, 255])

    expect(result.materials.distinctBindingCount).toBe(40)
    expect(result.materials.returnedCount).toBe(32)
    expect(result.materials.omittedCount).toBe(8)
    expect(result.materials.omittedFaceCount).toBe(8)
    expect(result.materials.top).toHaveLength(32)
    expect(result.materials.top[0]).toMatchObject({
      materialId: 'mat-01',
      faceCount: 2,
    })
    // Ties sort materialId ascending; mat-33..mat-40 are omitted.
    expect(result.materials.top[1].materialId).toBe('mat-02')
    expect(result.materials.top[31].materialId).toBe('mat-32')
    expect(
      result.materials.top.some((row) => row.materialId === 'mat-40'),
    ).toBe(false)
  })

  it('pages unique sheets with bounded rows/bytes and revision-pinned cursors', () => {
    const textures: TextureRecord[] = []
    const faces: Face[] = []
    for (let index = 0; index < 70; index += 1) {
      const id = `sheet-${String(index).padStart(3, '0')}`
      textures.push(makeTexture(id, { ownerPartId: 'p1', width: 2, height: 2 }))
      faces.push(mappedFace('p1', `f-sheet-${index}`, id, [index, 0, 0, 255]))
    }
    const document = createProject({
      id: 'p-surface-paging',
      name: 'Surface paging',
      parts: [makePart('p1', faces)],
      textures,
    })
    const { api } = setup(document)
    const seen: string[] = []
    let cursor: { revision: number; offset: number } | undefined
    let pages = 0
    for (;;) {
      pages += 1
      expect(pages).toBeLessThan(200)
      const page = analyze(api, cursor === undefined ? {} : { cursor })
      expect(page.sheetCount).toBe(70)
      expect(page.sheets.length).toBeGreaterThan(0)
      expect(page.sheets.length).toBeLessThanOrEqual(64)
      const bytes = new TextEncoder().encode(JSON.stringify(page.sheets)).length
      expect(bytes).toBeLessThanOrEqual(MAX_SURFACE_ANALYSIS_SHEETS_PAGE_BYTES)
      seen.push(...page.sheets.map((sheet) => sheet.textureId))
      if (page.nextCursor === null) break
      expect(page.nextCursor.revision).toBe(0)
      expect(page.nextCursor.offset).toBeGreaterThan(0)
      cursor = page.nextCursor
    }
    expect(seen).toEqual(textures.map((texture) => texture.id))
    expect(new Set(seen).size).toBe(70)
    expect(pages).toBeGreaterThan(1)

    const first = analyze(api)
    expect(first.nextCursor).not.toBeNull()
    expect(
      errorCode(() =>
        analyze(api, {
          cursor: {
            revision: 5,
            offset: first.nextCursor!.offset,
          },
        }),
      ),
    ).toBe('stale-revision')
    expect(
      errorCode(() =>
        analyze(api, {
          cursor: { revision: 0, offset: 10_000 },
        }),
      ),
    ).toBe('invalid-arguments')
  })
})
