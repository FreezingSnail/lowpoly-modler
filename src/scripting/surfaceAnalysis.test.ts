/**
 * 4m0.4 surface-analysis: scoped world-area accounting, base RGBA vs resolved
 * solid color rankings, named material bindings, appearance flags, mapped /
 * enabled-normal coverage, unique shared sheets, bounds/paging and read-only
 * validation. Also compares coverage totals with render/review baselines.
 */
import { createHash } from 'node:crypto'
import { encode as encodePng } from 'fast-png'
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
  MAX_SURFACE_ANALYSIS_EVIDENCE_DECODED_BYTES,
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
    pixels?: Uint8Array
  } = {},
): TextureRecord {
  const width = options.width ?? 4
  const height = options.height ?? 4
  return {
    id,
    ownerPartId: options.ownerPartId ?? 'p1',
    width,
    height,
    pixels:
      options.pixels
      ?? new Uint8Array(width * height * 4).fill(options.fill ?? 7),
    ...(options.normalMap === undefined ? {} : { normalMap: options.normalMap }),
  }
}

function uniformPixels(
  width: number,
  height: number,
  rgba: readonly [number, number, number, number],
): Uint8Array {
  const pixels = new Uint8Array(width * height * 4)
  for (let offset = 0; offset < pixels.length; offset += 4) {
    pixels[offset] = rgba[0]
    pixels[offset + 1] = rgba[1]
    pixels[offset + 2] = rgba[2]
    pixels[offset + 3] = rgba[3]
  }
  return pixels
}

function normalPngBytes(
  width: number,
  height: number,
  rgba: ReadonlyArray<readonly number[]>,
  channels: 3 | 4 = 3,
): Uint8Array {
  const data = new Uint8Array(width * height * channels)
  for (let texel = 0; texel < width * height; texel += 1) {
    const pixel = rgba[texel]!
    for (let channel = 0; channel < channels; channel += 1) {
      data[texel * channels + channel] = pixel[channel]!
    }
  }
  return encodePng({ width, height, data, channels, depth: 8 })
}

function pngNormalLayer(
  bytes: Uint8Array,
  width: number,
  height: number,
  options: Partial<Pick<TextureNormalMap, 'kind' | 'enabled' | 'strength'>> = {},
): TextureNormalMap {
  return {
    kind: options.kind ?? 'png',
    enabled: options.enabled ?? true,
    strength: options.strength ?? 1,
    sourceBytes: bytes,
    width,
    height,
  }
}

function expectedSheetDigest(
  domain: 'color' | 'normal',
  width: number,
  height: number,
  bytes: Uint8Array,
): string {
  return createHash('sha256')
    .update(Buffer.from(`surface-sheet-${domain}:v1\0${width}x${height}\0`, 'utf8'))
    .update(Buffer.from(bytes))
    .digest('hex')
}

function rgbaTexels(rgba: readonly [number, number, number, number][]): Uint8Array {
  const bytes = new Uint8Array(rgba.length * 4)
  rgba.forEach((pixel, index) => {
    bytes.set(pixel, index * 4)
  })
  return bytes
}



function material(
  id: string,
  name: string,
  color: Rgba,
  extra: Partial<MaterialRecord> = {},
): MaterialRecord {
  return { id, name, color: [...color] as Rgba, ...extra }
}

function setup(
  document: ProjectDocument,
  options: { getProjectGeneration?: () => number } = {},
) {
  const session = new EditorSession(document)
  const selection = { partIds: ['p1'], groupIds: [], faceIds: [] }
  const getSelection = vi.fn(() => selection)
  const api = createLiveEditorApi({
    session,
    getSelection,
    ...(options.getProjectGeneration === undefined
      ? {}
      : { getProjectGeneration: options.getProjectGeneration }),
  })
  return { session, api, getSelection, selection }
}

function analyze(
  api: LiveEditorApi,
  scope: {
    groupId?: string
    partId?: string
    includeDescendants?: boolean
    includeSheetEvidence?: boolean
    cursor?: { revision: number; offset: number }
  } = {},
  execution?: Parameters<LiveEditorApi['inspectDetails']>[1],
): SurfaceAnalysisInspectionResult {
  return api.inspectDetails({
    kind: 'surface-analysis',
    ...scope,
  }, execution) as SurfaceAnalysisInspectionResult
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

describe('surface-analysis sheet evidence (4m0.5)', () => {
  it('accepts opt-in validation and keeps omitted/false responses legacy-identical', () => {
    const document = createProject({
      id: 'p-evidence-legacy',
      name: 'Evidence legacy',
      parts: [
        makePart('p1', [mappedFace('p1', 'f1', 'sheet', [1, 2, 3, 255])]),
      ],
      textures: [makeTexture('sheet', { ownerPartId: 'p1' })],
    })
    const { api, session } = setup(document)
    const legacy = analyze(api)
    expect(Object.keys(legacy)).not.toContain('sheetEvidence')
    expect(legacy.sheets).toHaveLength(1)
    expect(legacy.sheets[0]).not.toHaveProperty('evidence')
    const explicitFalse = analyze(api, { includeSheetEvidence: false })
    expect(explicitFalse).toEqual(legacy)
    expect(JSON.stringify(explicitFalse)).toBe(JSON.stringify(legacy))

    expect(validateInspectionQuery({
      kind: 'surface-analysis',
      includeSheetEvidence: true,
    })).toEqual([])
    expect(validateInspectionQuery({
      kind: 'surface-analysis',
      includeSheetEvidence: 'yes',
    })).not.toEqual([])
    expect(errorCode(() =>
      analyze(api, { includeSheetEvidence: 'yes' as unknown as boolean }),
    )).toBe('invalid-arguments')
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('measures uniform and partially filled UV sheets with canonical digests and stored full-sheet statistics', () => {
    const uniformSheetPixels = uniformPixels(4, 4, [12, 34, 56, 255])
    const partialPixels = new Uint8Array(4 * 4 * 4)
    for (let y = 0; y < 4; y += 1) {
      for (let x = 0; x < 4; x += 1) {
        const offset = (y * 4 + x) * 4
        if (x < 2) {
          partialPixels.set([255, 0, 0, 255], offset)
        } else {
          partialPixels.set([0, 0, 255, 0], offset)
        }
      }
    }
    const uniformNormalPixels: Array<[number, number, number, number]> =
      Array.from({ length: 16 }, () => [128, 128, 255, 255])
    const uniformNormalBytes = normalPngBytes(
      4,
      4,
      Array.from({ length: 16 }, () => [128, 128, 255, 255]),
      3,
    )
    const document = createProject({
      id: 'p-evidence-stats',
      name: 'Evidence stats',
      parts: [
        makePart('p1', [
          mappedFace('p1', 'f-uniform', 'uniform-sheet', [1, 2, 3, 255]),
          mappedFace('p1', 'f-partial', 'partial-sheet', [1, 2, 3, 255], {
            uvs: [
              { u: 0, v: 0 },
              { u: 0.5, v: 0 },
              { u: 0.5, v: 1 },
              { u: 0, v: 1 },
            ],
          }),
        ]),
      ],
      textures: [
        makeTexture('uniform-sheet', {
          ownerPartId: 'p1',
          width: 4,
          height: 4,
          pixels: uniformSheetPixels,
          normalMap: pngNormalLayer(uniformNormalBytes, 4, 4),
        }),
        makeTexture('partial-sheet', {
          ownerPartId: 'p1',
          width: 4,
          height: 4,
          pixels: partialPixels,
        }),
      ],
    })
    const { api, session } = setup(document)
    const result = analyze(api, { includeSheetEvidence: true })
    expect(result.sheetEvidence).toMatchObject({
      status: 'complete',
      partial: false,
      reason: null,
      caps: {
        decodedBytes: MAX_SURFACE_ANALYSIS_EVIDENCE_DECODED_BYTES,
        pageBytes: MAX_SURFACE_ANALYSIS_SHEETS_PAGE_BYTES,
        pageRows: 64,
      },
      work: {
        decodedBytes: 4 * 4 * 4 + 4 * 4 * 4 + 4 * 4 * 4,
        colorBytes: 4 * 4 * 4 + 4 * 4 * 4,
        normalBytes: 4 * 4 * 4,
        decodedSheetCount: 2,
        cachedSheetCount: 0,
        unmeasuredSheetCount: 0,
      },
    })
    expect(result.sheets.map((sheet) => sheet.textureId)).toEqual([
      'partial-sheet',
      'uniform-sheet',
    ])
    const uniform = result.sheets.find((sheet) => sheet.textureId === 'uniform-sheet')!
    expect(uniform.mappedFaceCount).toBe(1)
    expect(uniform.mappedArea).toBe(1)
    expect(uniform.evidence).toMatchObject({
      status: 'measured',
      reason: null,
      cached: false,
    })
    expect(uniform.evidence!.color).toEqual({
      digest: expectedSheetDigest('color', 4, 4, uniformSheetPixels),
      width: 4,
      height: 4,
      texels: {
        texelCount: 16,
        channelCount: 4,
        channelMin: [12, 34, 56, 255],
        channelMax: [12, 34, 56, 255],
        channelMean: [12, 34, 56, 255],
        nonzeroTexelCount: 16,
        fullAlphaTexelCount: 16,
        transparentAlphaTexelCount: 0,
      },
    })
    expect(uniform.evidence!.normal).toEqual({
      stored: true,
      kind: 'png',
      enabled: true,
      effective: true,
      digest: expectedSheetDigest(
        'normal',
        4,
        4,
        rgbaTexels(uniformNormalPixels),
      ),
      width: 4,
      height: 4,
      texels: {
        texelCount: 16,
        channelCount: 4,
        channelMin: [128, 128, 255, 255],
        channelMax: [128, 128, 255, 255],
        channelMean: [128, 128, 255, 255],
        nonzeroTexelCount: 16,
        fullAlphaTexelCount: 16,
        transparentAlphaTexelCount: 0,
      },
    })

    const partial = result.sheets.find((sheet) => sheet.textureId === 'partial-sheet')!
    // UVs cover half the sheet, but stored statistics cover every stored texel.
    expect(partial.mappedFaceCount).toBe(1)
    expect(partial.mappedArea).toBe(1)
    expect(partial.evidence!.color).toEqual({
      digest: expectedSheetDigest('color', 4, 4, partialPixels),
      width: 4,
      height: 4,
      texels: {
        texelCount: 16,
        channelCount: 4,
        channelMin: [0, 0, 0, 0],
        channelMax: [255, 0, 255, 255],
        channelMean: [127.5, 0, 127.5, 127.5],
        nonzeroTexelCount: 16,
        fullAlphaTexelCount: 8,
        transparentAlphaTexelCount: 8,
      },
    })
    expect(partial.evidence!.normal).toEqual({
      stored: false,
      kind: null,
      enabled: false,
      effective: false,
      digest: null,
      width: null,
      height: null,
      texels: null,
    })
    expect(collectForbiddenKeys(result)).toEqual([])
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('dedupes duplicate consumers and shares cached evidence for immutable content', () => {
    const pixels = uniformPixels(4, 4, [15, 25, 35, 255])
    const document = createProject({
      id: 'p-evidence-shared',
      name: 'Evidence shared',
      parts: [
        makePart('p1', [
          mappedFace('p1', 'f1', 'shared', [1, 2, 3, 255]),
          mappedFace('p1', 'f2', 'shared', [1, 2, 3, 255]),
        ]),
        makePart('p2', [mappedFace('p2', 'f3', 'shared', [4, 5, 6, 255])]),
      ],
      textures: [makeTexture('shared', {
        ownerPartId: 'p1',
        width: 4,
        height: 4,
        pixels,
      })],
    })
    const { api, session } = setup(document)
    const first = analyze(api, { includeSheetEvidence: true })
    expect(first.sheetCount).toBe(1)
    expect(first.sheets).toHaveLength(1)
    const firstRow = first.sheets[0]
    expect(firstRow.faceCount).toBe(3)
    expect(firstRow.mappedFaceCount).toBe(3)
    expect(firstRow.mappedArea).toBe(3)
    expect(firstRow.evidence).toMatchObject({
      status: 'measured',
      cached: false,
      color: {
        digest: expectedSheetDigest('color', 4, 4, pixels),
        texels: { texelCount: 16 },
      },
    })
    expect(first.sheetEvidence!.work).toMatchObject({
      decodedBytes: 64,
      colorBytes: 64,
      normalBytes: 0,
      decodedSheetCount: 1,
      cachedSheetCount: 0,
      unmeasuredSheetCount: 0,
    })

    const second = analyze(api, { includeSheetEvidence: true })
    expect(second.sheets).toHaveLength(1)
    expect(second.sheets[0].evidence).toMatchObject({
      status: 'measured',
      cached: true,
      color: {
        digest: expectedSheetDigest('color', 4, 4, pixels),
      },
    })
    expect(second.sheetEvidence!.work).toMatchObject({
      decodedBytes: 0,
      colorBytes: 0,
      normalBytes: 0,
      decodedSheetCount: 0,
      cachedSheetCount: 1,
      unmeasuredSheetCount: 0,
    })
    expect(collectForbiddenKeys(second)).toEqual([])
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('hashes equal decoded normal images equally across different encodings, and supports height layers', () => {
    const normalPixels: Array<[number, number, number, number]> = [
      [128, 128, 255, 255],
      [130, 126, 255, 255],
      [129, 127, 255, 255],
      [131, 125, 255, 255],
    ]
    const rgbBytes = normalPngBytes(2, 2, normalPixels, 3)
    const rgbaBytes = normalPngBytes(
      2,
      2,
      normalPixels.map((pixel, index) => [
        pixel[0],
        pixel[1],
        pixel[2],
        index % 2 === 0 ? 0 : 19,
      ] as [number, number, number, number]),
      4,
    )
    expect(Array.from(rgbBytes)).not.toEqual(Array.from(rgbaBytes))
    const heightPixels = Uint8Array.from([128, 130, 129, 127])
    const heightBytes = encodePng({
      width: 2,
      height: 2,
      data: heightPixels,
      channels: 1,
      depth: 8,
    })
    const colorPixels = uniformPixels(2, 2, [50, 60, 70, 255])
    const document = createProject({
      id: 'p-evidence-encodings',
      name: 'Evidence encodings',
      parts: [
        makePart('p1', [
          mappedFace('p1', 'f-rgb', 'normal-rgb', [1, 2, 3, 255]),
          mappedFace('p1', 'f-rgba', 'normal-rgba', [1, 2, 3, 255]),
          mappedFace('p1', 'f-height', 'height-sheet', [1, 2, 3, 255]),
        ]),
      ],
      textures: [
        makeTexture('normal-rgb', {
          ownerPartId: 'p1',
          width: 2,
          height: 2,
          pixels: colorPixels,
          normalMap: pngNormalLayer(rgbBytes, 2, 2),
        }),
        makeTexture('normal-rgba', {
          ownerPartId: 'p1',
          width: 2,
          height: 2,
          pixels: new Uint8Array(colorPixels),
          normalMap: pngNormalLayer(rgbaBytes, 2, 2),
        }),
        makeTexture('height-sheet', {
          ownerPartId: 'p1',
          width: 2,
          height: 2,
          pixels: colorPixels,
          normalMap: pngNormalLayer(heightBytes, 2, 2, {
            kind: 'height',
            strength: 2,
          }),
        }),
      ],
    })
    const { api } = setup(document)
    const result = analyze(api, { includeSheetEvidence: true })
    const rgb = result.sheets.find((sheet) => sheet.textureId === 'normal-rgb')!
    const rgba = result.sheets.find((sheet) => sheet.textureId === 'normal-rgba')!
    const height = result.sheets.find((sheet) => sheet.textureId === 'height-sheet')!
    expect(rgb.evidence!.color!.digest).toBe(rgba.evidence!.color!.digest)
    expect(rgb.evidence!.normal.digest).toBe(rgba.evidence!.normal.digest)
    expect(rgb.evidence!.normal.digest).toBe(
      expectedSheetDigest('normal', 2, 2, rgbaTexels(normalPixels)),
    )
    expect(rgb.evidence!.normal.texels).toEqual(rgba.evidence!.normal.texels)
    expect(rgb.evidence!.normal.texels).toMatchObject({
      texelCount: 4,
      channelCount: 4,
      channelMin: [128, 125, 255, 255],
      channelMax: [131, 128, 255, 255],
      fullAlphaTexelCount: 4,
      transparentAlphaTexelCount: 0,
    })
    expect(height.evidence!.normal).toEqual({
      stored: true,
      kind: 'height',
      enabled: true,
      effective: true,
      digest: expectedSheetDigest('normal', 2, 2, heightPixels),
      width: 2,
      height: 2,
      texels: {
        texelCount: 4,
        channelCount: 1,
        channelMin: [127],
        channelMax: [130],
        channelMean: [128.5],
        nonzeroTexelCount: 4,
        fullAlphaTexelCount: null,
        transparentAlphaTexelCount: null,
      },
    })
  })

  it('separates color-only, normal-only, enablement and undo behavior with cache invalidation', () => {
    const initialPixels = uniformPixels(2, 2, [10, 20, 30, 255])
    const initialNormal = normalPngBytes(
      2,
      2,
      Array.from({ length: 4 }, () => [128, 128, 255]),
      3,
    )
    const editedNormal = normalPngBytes(
      2,
      2,
      [
        [129, 128, 255],
        [128, 128, 255],
        [128, 128, 255],
        [128, 128, 255],
      ],
      3,
    )
    const document = createProject({
      id: 'p-evidence-changes',
      name: 'Evidence changes',
      parts: [
        makePart('p1', [mappedFace('p1', 'f1', 'sheet', [1, 2, 3, 255])]),
      ],
      textures: [makeTexture('sheet', {
        ownerPartId: 'p1',
        width: 2,
        height: 2,
        pixels: initialPixels,
        normalMap: pngNormalLayer(initialNormal, 2, 2),
      })],
    })
    const { api, session } = setup(document)
    const query = { partId: 'p1', includeSheetEvidence: true }
    const baseline = analyze(api, query)
    const baselineRow = baseline.sheets[0]
    const colorDigest = baselineRow.evidence!.color!.digest
    const normalDigest = baselineRow.evidence!.normal.digest
    expect(colorDigest).toBe(expectedSheetDigest('color', 2, 2, initialPixels))
    expect(normalDigest).toBe(
      expectedSheetDigest(
        'normal',
        2,
        2,
        rgbaTexels(Array.from({ length: 4 }, () => [128, 128, 255, 255])),
      ),
    )
    expect(baselineRow.evidence).toMatchObject({
      status: 'measured',
      cached: false,
      normal: { stored: true, enabled: true, effective: true },
    })
    expect(baseline.sheetEvidence!.work).toMatchObject({
      decodedBytes: 32,
      colorBytes: 16,
      normalBytes: 16,
      decodedSheetCount: 1,
      cacheEntries: 2,
    })

    const cached = analyze(api, query)
    expect(cached.sheets[0].evidence!.cached).toBe(true)
    expect(cached.sheetEvidence!.work).toMatchObject({
      decodedBytes: 0,
      cachedSheetCount: 1,
      decodedSheetCount: 0,
    })

    // Stored-enablement changes do not alter stored-data digests or statistics.
    session.apply((current) => ({
      ...current,
      textures: current.textures.map((texture) =>
        texture.id === 'sheet'
          ? {
              ...texture,
              normalMap: { ...texture.normalMap!, strength: 0 },
            }
          : texture,
      ),
    }))
    const zeroStrength = analyze(api, query)
    expect(zeroStrength.sheets[0].evidence).toMatchObject({
      cached: false,
      color: { digest: colorDigest },
      normal: { enabled: true, effective: false, digest: normalDigest },
    })

    session.apply((current) => ({
      ...current,
      textures: current.textures.map((texture) =>
        texture.id === 'sheet'
          ? {
              ...texture,
              normalMap: { ...texture.normalMap!, enabled: false, strength: 1 },
            }
          : texture,
      ),
    }))
    const disabled = analyze(api, query)
    expect(disabled.sheets[0].evidence).toMatchObject({
      color: { digest: colorDigest },
      normal: { stored: true, enabled: false, effective: false, digest: normalDigest },
    })

    session.apply((current) => ({
      ...current,
      textures: current.textures.map((texture) =>
        texture.id === 'sheet'
          ? {
              ...texture,
              normalMap: { ...texture.normalMap!, enabled: true, strength: 1 },
            }
          : texture,
      ),
    }))

    // One-pixel color repaint changes only the color digest.
    const repaintedPixels = new Uint8Array(initialPixels)
    repaintedPixels[0] = 200
    session.apply((current) => ({
      ...current,
      textures: current.textures.map((texture) =>
        texture.id === 'sheet' ? { ...texture, pixels: repaintedPixels } : texture,
      ),
    }))
    const repainted = analyze(api, query)
    expect(repainted.sheets[0].evidence).toMatchObject({
      status: 'measured',
      cached: false,
      normal: { digest: normalDigest },
    })
    expect(repainted.sheets[0].evidence!.color!.digest).not.toBe(colorDigest)
    expect(repainted.sheets[0].evidence!.color!.digest).toBe(
      expectedSheetDigest('color', 2, 2, repaintedPixels),
    )
    expect(repainted.sheets[0].evidence!.color!.texels).toMatchObject({
      channelMin: [10, 20, 30, 255],
      channelMax: [200, 20, 30, 255],
    })
    expect(repainted.sheetEvidence!.work).toMatchObject({
      decodedBytes: 32,
      colorBytes: 16,
      normalBytes: 16,
    })

    // Undo restores the old content and clears cached evidence (fresh decode).
    expect(session.undo()).toBe(true)
    const undone = analyze(api, query)
    expect(undone.sheets[0].evidence!.cached).toBe(false)
    expect(undone.sheets[0].evidence!.color!.digest).toBe(colorDigest)
    expect(undone.sheets[0].evidence!.normal.digest).toBe(normalDigest)
    expect(undone.sheetEvidence!.work).toMatchObject({
      decodedBytes: 32,
      decodedSheetCount: 1,
      cachedSheetCount: 0,
    })

    // Normal-only edit changes only the normal digest.
    session.apply((current) => ({
      ...current,
      textures: current.textures.map((texture) =>
        texture.id === 'sheet'
          ? {
              ...texture,
              normalMap: pngNormalLayer(editedNormal, 2, 2),
            }
          : texture,
      ),
    }))
    const normalEdited = analyze(api, query)
    expect(normalEdited.sheets[0].evidence!.color!.digest).toBe(colorDigest)
    expect(normalEdited.sheets[0].evidence!.normal.digest).not.toBe(normalDigest)
    expect(normalEdited.sheets[0].evidence!.normal.digest).toBe(
      expectedSheetDigest(
        'normal',
        2,
        2,
        rgbaTexels([
          [129, 128, 255, 255],
          [128, 128, 255, 255],
          [128, 128, 255, 255],
          [128, 128, 255, 255],
        ]),
      ),
    )
    expect(normalEdited.sheets[0].evidence!.normal.texels).toMatchObject({
      channelMin: [128, 128, 255, 255],
      channelMax: [129, 128, 255, 255],
    })
    expect(collectForbiddenKeys(normalEdited)).toEqual([])
  })

  it('bounds decoded-byte work with explicit partial status and reason', () => {
    const smallPixels = uniformPixels(4, 4, [1, 2, 3, 255])
    const largeWidth = 1025
    const largeHeight = 1024
    const largePixels = new Uint8Array(largeWidth * largeHeight * 4)
    largePixels.fill(9)
    expect(largePixels.length).toBeGreaterThan(
      MAX_SURFACE_ANALYSIS_EVIDENCE_DECODED_BYTES,
    )
    const document = createProject({
      id: 'p-evidence-budget',
      name: 'Evidence budget',
      parts: [
        makePart('p1', [
          mappedFace('p1', 'f-small', 'a-small', [1, 2, 3, 255]),
          mappedFace('p1', 'f-large', 'b-large', [1, 2, 3, 255]),
        ]),
      ],
      textures: [
        makeTexture('a-small', {
          ownerPartId: 'p1',
          width: 4,
          height: 4,
          pixels: smallPixels,
        }),
        makeTexture('b-large', {
          ownerPartId: 'p1',
          width: largeWidth,
          height: largeHeight,
          pixels: largePixels,
        }),
      ],
    })
    const { api, session } = setup(document)
    const result = analyze(api, { includeSheetEvidence: true, partId: 'p1' })
    expect(result.sheets.map((sheet) => sheet.textureId)).toEqual([
      'a-small',
      'b-large',
    ])
    const small = result.sheets[0]
    const large = result.sheets[1]
    expect(small.evidence).toMatchObject({
      status: 'measured',
      cached: false,
      color: { digest: expectedSheetDigest('color', 4, 4, smallPixels) },
    })
    expect(large.evidence).toEqual({
      status: 'unmeasured',
      reason: 'decode-budget',
      cached: false,
      color: null,
      normal: {
        stored: false,
        kind: null,
        enabled: false,
        effective: false,
        digest: null,
        width: null,
        height: null,
        texels: null,
      },
    })
    expect(result.sheetEvidence).toMatchObject({
      status: 'partial',
      partial: true,
      reason: 'decode-budget',
      work: {
        decodedBytes: 64,
        colorBytes: 64,
        normalBytes: 0,
        decodedSheetCount: 1,
        cachedSheetCount: 0,
        unmeasuredSheetCount: 1,
      },
    })
    expect(result.sheetEvidence!.caps.decodedBytes).toBe(
      MAX_SURFACE_ANALYSIS_EVIDENCE_DECODED_BYTES,
    )
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('respects cancellation, stale generation/replacement and clears cache on grant loss', () => {
    const pixels = uniformPixels(4, 4, [7, 8, 9, 255])
    const document = createProject({
      id: 'p-evidence-cancel',
      name: 'Evidence cancel',
      parts: [
        makePart('p1', [
          mappedFace('p1', 'f-a', 'a-sheet', [1, 2, 3, 255]),
          mappedFace('p1', 'f-b', 'b-sheet', [1, 2, 3, 255]),
        ]),
      ],
      textures: [
        makeTexture('a-sheet', { ownerPartId: 'p1', pixels }),
        makeTexture('b-sheet', { ownerPartId: 'p1', pixels: new Uint8Array(pixels) }),
      ],
    })

    const preAborted = new AbortController()
    preAborted.abort()
    const { api, session } = setup(document)
    const preAbortedResult = analyze(
      api,
      { partId: 'p1', includeSheetEvidence: true },
      { signal: preAborted.signal },
    )
    expect(preAbortedResult.sheets).toHaveLength(2)
    expect(preAbortedResult.sheets.every((sheet) =>
      sheet.evidence!.status === 'unmeasured'
      && sheet.evidence!.reason === 'cancelled'
      && sheet.evidence!.color === null
      && sheet.evidence!.normal.digest === null,
    )).toBe(true)
    expect(preAbortedResult.sheetEvidence).toMatchObject({
      status: 'partial',
      partial: true,
      reason: 'cancelled',
      work: {
        decodedBytes: 0,
        decodedSheetCount: 0,
        cachedSheetCount: 0,
        unmeasuredSheetCount: 2,
      },
    })

    let checks = 0
    const partial = analyze(
      api,
      { partId: 'p1', includeSheetEvidence: true },
      {
        isCurrent: () => {
          checks += 1
          return checks <= 1
        },
      },
    )
    expect(partial.sheets[0].evidence!.status).toBe('measured')
    expect(partial.sheets[0].evidence!.color!.digest).toBe(
      expectedSheetDigest('color', 4, 4, pixels),
    )
    expect(partial.sheets[1].evidence).toMatchObject({
      status: 'unmeasured',
      reason: 'cancelled',
      color: null,
    })
    expect(partial.sheetEvidence).toMatchObject({
      status: 'partial',
      partial: true,
      reason: 'cancelled',
      work: {
        decodedBytes: 64,
        decodedSheetCount: 1,
        unmeasuredSheetCount: 1,
        cacheEntries: 0,
      },
    })

    // Grant loss during a call clears previously cached entries.
    const warmed = analyze(api, { partId: 'p1', includeSheetEvidence: true })
    expect(warmed.sheets.every((sheet) => sheet.evidence!.cached === false)).toBe(true)
    const cachedBeforeLoss = analyze(api, { partId: 'p1', includeSheetEvidence: true })
    expect(cachedBeforeLoss.sheets.every((sheet) => sheet.evidence!.cached)).toBe(true)
    const grantLost = analyze(
      api,
      { partId: 'p1', includeSheetEvidence: true },
      { isCurrent: () => false },
    )
    expect(grantLost.sheetEvidence).toMatchObject({
      status: 'partial',
      reason: 'cancelled',
      work: { cacheEntries: 0, decodedBytes: 0 },
    })
    const afterGrantLoss = analyze(api, { partId: 'p1', includeSheetEvidence: true })
    expect(afterGrantLoss.sheets.every((sheet) => sheet.evidence!.cached === false)).toBe(true)
    expect(afterGrantLoss.sheetEvidence!.work.decodedBytes).toBe(2 * 64)

    // Stale host project generation rejects during measurement.
    let generation = 7
    const generationApi = setup(document, {
      getProjectGeneration: () => generation,
    }).api
    let generationChecks = 0
    expect(errorCode(() =>
      analyze(
        generationApi,
        { partId: 'p1', includeSheetEvidence: true },
        {
          isCurrent: () => {
            generationChecks += 1
            generation = 8
            return true
          },
        },
      ),
    )).toBe('stale-revision')
    expect(generationChecks).toBeGreaterThanOrEqual(1)

    // Ordinary revision/document change during measurement rejects stale-revision.
    const edited = setup(document)
    let editedOnce = false
    expect(errorCode(() =>
      analyze(
        edited.api,
        { partId: 'p1', includeSheetEvidence: true },
        {
          isCurrent: () => {
            if (!editedOnce) {
              editedOnce = true
              edited.session.apply((current) => ({
                ...current,
                parts: current.parts.map((part) => ({
                  ...part,
                  name: `${part.name}-edited`,
                })),
              }))
            }
            return true
          },
        },
      ),
    )).toBe('stale-revision')
    expect(edited.session.revision).toBe(1)

    // Replacement during measurement rejects stale-revision.
    const replacement = setup(document)
    let replaced = false
    expect(errorCode(() =>
      analyze(
        replacement.api,
        { partId: 'p1', includeSheetEvidence: true },
        {
          isCurrent: () => {
            if (!replaced) {
              replaced = true
              replacement.session.replaceDocument(document)
            }
            return true
          },
        },
      ),
    )).toBe('stale-revision')
    expect(replacement.session.generation).toBe(1)
    expect(replacement.session.revision).toBe(1)

    // Replacement clears cached evidence for the new project incarnation.
    const replacementCached = analyze(
      replacement.api,
      { partId: 'p1', includeSheetEvidence: true },
    )
    expect(replacementCached.sheets.every((sheet) => sheet.evidence!.cached === false)).toBe(true)
    const replacementAgain = analyze(
      replacement.api,
      { partId: 'p1', includeSheetEvidence: true },
    )
    expect(replacementAgain.sheets.every((sheet) => sheet.evidence!.cached === true)).toBe(true)
    replacement.session.replaceDocument(document)
    const afterReplacement = analyze(
      replacement.api,
      { partId: 'p1', includeSheetEvidence: true },
    )
    expect(afterReplacement.sheets.every((sheet) => sheet.evidence!.cached === false)).toBe(true)
    expect(afterReplacement.sheetEvidence!.work.decodedBytes).toBe(2 * 64)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('pages evidence rows within byte/row caps with revision-pinned cursors', () => {
    const textures: TextureRecord[] = []
    const faces: Face[] = []
    for (let index = 0; index < 70; index += 1) {
      const id = `sheet-${String(index).padStart(3, '0')}`
      textures.push(makeTexture(id, {
        ownerPartId: 'p1',
        width: 2,
        height: 2,
        pixels: uniformPixels(2, 2, [index, 0, 0, 255]),
      }))
      faces.push(mappedFace('p1', `f-sheet-${index}`, id, [index, 0, 0, 255]))
    }
    const document = createProject({
      id: 'p-evidence-paging',
      name: 'Evidence paging',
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
      const page = analyze(
        api,
        cursor === undefined
          ? { includeSheetEvidence: true }
          : { includeSheetEvidence: true, cursor },
      )
      expect(page.sheetCount).toBe(70)
      expect(page.sheets.length).toBeGreaterThan(0)
      expect(page.sheets.length).toBeLessThanOrEqual(64)
      expect(page.sheetEvidence).toBeDefined()
      expect(page.sheetEvidence!.caps).toEqual({
        decodedBytes: MAX_SURFACE_ANALYSIS_EVIDENCE_DECODED_BYTES,
        pageBytes: MAX_SURFACE_ANALYSIS_SHEETS_PAGE_BYTES,
        pageRows: 64,
      })
      expect(page.sheetEvidence!.work.unmeasuredSheetCount).toBe(0)
      expect(page.sheets.every((sheet) => sheet.evidence?.status === 'measured')).toBe(true)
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

    const first = analyze(api, { includeSheetEvidence: true })
    expect(first.nextCursor).not.toBeNull()
    expect(errorCode(() =>
      analyze(api, {
        includeSheetEvidence: true,
        cursor: {
          revision: first.nextCursor!.revision + 5,
          offset: first.nextCursor!.offset,
        },
      }),
    )).toBe('stale-revision')
  })
})
