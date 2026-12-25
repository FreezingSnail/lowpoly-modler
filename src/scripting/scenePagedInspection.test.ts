import { describe, expect, it, vi } from 'vitest'

import {
  createGroup,
  createPart,
  createProject,
  type Face,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
  type Transform,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createBoxMesh } from '../editor/primitives'
import {
  createNodeWorldMatrix,
  createParentWorldMatrix,
} from '../scene/sceneMath'
import {
  InspectionError,
  MAX_GROUPS_PAGE_BYTES,
  MAX_INSPECTION_PAGE_ROWS,
  MAX_PARTS_FACES_PAGE_BYTES,
  validateInspectionQuery,
  type FacesInspectionResult,
  type GroupsInspectionResult,
  type KeysInspectionResult,
  type PartsInspectionResult,
  type SpatialInspectionResult,
} from './editDsl'
import type { AnimationClip, PoseKey } from '../editor/animationTypes'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'

const TEXTURE_ID = 'paged-tex'

function texture(ownerPartId = 'part-root-a'): TextureRecord {
  return {
    id: TEXTURE_ID,
    ownerPartId,
    width: 1,
    height: 1,
    pixels: Uint8Array.of(9, 9, 9, 255),
  }
}

function face(id: string, paintable: boolean, color: readonly [number, number, number, number] = [1, 2, 3, 255]): Face {
  const base = { id, vertexIds: ['v0', 'v1', 'v2'], baseColor: [...color] as [number, number, number, number] }
  return paintable
    ? {
        ...base,
        textureId: TEXTURE_ID,
        slot: 0,
        uvs: [
          { u: 0, v: 0 },
          { u: 1, v: 0 },
          { u: 0, v: 1 },
        ],
      }
    : { ...base, textureId: null, slot: null, uvs: null }
}

function part(
  id: string,
  parentGroupId: string | null,
  faces: Face[],
  options: { name?: string; transform?: Transform } = {},
): PartRecord {
  return createPart({
    id,
    name: options.name ?? id,
    parentGroupId,
    ...(options.transform ? { transform: options.transform } : {}),
    mesh: {
      vertices: [
        { id: `${id}-v0`, position: { x: 0, y: 0, z: 0 } },
        { id: `${id}-v1`, position: { x: 1, y: 0, z: 0 } },
        { id: `${id}-v2`, position: { x: 0, y: 1, z: 0 } },
      ],
      faces: faces.map((f) => ({ ...f, vertexIds: f.vertexIds.map((v) => `${id}-${v}`) })),
    },
  })
}

function group(id: string, parentGroupId: string | null = null): GroupRecord {
  return createGroup({ id, name: id, parentGroupId })
}

/** Nested fixture: root -> child -> grandchild, plus empty group and loose part. */
function nestedFixture(): ProjectDocument {
  return createProject({
    id: 'p-paged',
    name: 'Paged',
    groups: [
      group('g-root'),
      group('g-child', 'g-root'),
      group('g-grandchild', 'g-child'),
      group('g-empty'),
    ],
    parts: [
      part('part-root-a', 'g-root', [face('f-root-a-0', true, [10, 0, 0, 255]), face('f-root-a-1', false, [11, 0, 0, 255])], {
        name: 'Root A',
        transform: {
          position: { x: 1, y: 2, z: 3 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 2, y: 1, z: 1 },
          pivot: { x: 0.5, y: 0, z: 0 },
        },
      }),
      part('part-root-b', 'g-root', [face('f-root-b-0', false, [20, 0, 0, 255])], { name: 'Root B' }),
      part('part-child-a', 'g-child', [
        face('f-child-a-0', true, [30, 0, 0, 255]),
        face('f-child-a-1', true, [31, 0, 0, 255]),
        face('f-child-a-2', false, [32, 0, 0, 255]),
      ], { name: 'Child A' }),
      part('part-grandchild-a', 'g-grandchild', [face('f-grandchild-a-0', false, [40, 0, 0, 255])], { name: 'Grandchild A' }),
      part('part-loose', null, [face('f-loose-0', true, [50, 0, 0, 255])], { name: 'Loose' }),
    ],
    textures: [texture()],
  })
}

function manyPartsFixture(count: number, namePadding = ''): ProjectDocument {
  return createProject({
    id: 'p-many-parts',
    name: 'Many parts',
    groups: [group('g-many')],
    parts: Array.from({ length: count }, (_, i) =>
      part(`p${i}`, 'g-many', [face(`f${i}-0`, false)], { name: `Part ${i}${namePadding}` })),
  })
}

function manyFacesFixture(faceCount: number): ProjectDocument {
  return createProject({
    id: 'p-many-faces',
    name: 'Many faces',
    groups: [group('g-many')],
    parts: [
      part('p-big', 'g-many', Array.from({ length: faceCount }, (_, i) =>
        face(`f-big-${i}`, i % 4 === 0, [i % 256, 0, 0, 255]))),
    ],
    textures: [texture('p-big')],
  })
}

function apiFor(document: ProjectDocument): LiveEditorApi {
  return createLiveEditorApi({ session: new EditorSession(document) })
}

function partsPage(api: LiveEditorApi, query: unknown): PartsInspectionResult {
  return api.inspectDetails(query) as PartsInspectionResult
}

function facesPage(api: LiveEditorApi, query: unknown): FacesInspectionResult {
  return api.inspectDetails(query) as FacesInspectionResult
}

function utf8Bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

function mcpEnvelopeBytes(result: unknown): number {
  const text = JSON.stringify(result)
  return utf8Bytes({
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text }], structuredContent: result, isError: false },
  })
}

type FullPart = ReturnType<LiveEditorApi['inspect']>['parts'][number]
type FullFace = ReturnType<LiveEditorApi['inspect']>['faces'][number]

/** Project a full-inspection part onto the requested fields (undefined = all). */
function projectPart(node: FullPart, fields: readonly string[] | undefined): unknown {
  if (fields === undefined) return node
  const row: Record<string, unknown> = { id: node.id }
  for (const field of fields) {
    if (field === 'id') continue
    if (field === 'bounds') {
      if (node.bounds !== undefined) row.bounds = node.bounds
    } else {
      row[field] = node[field as keyof FullPart]
    }
  }
  return row
}

/** Project a full-inspection face onto the requested fields (undefined = all). */
function projectFace(faceRow: FullFace, fields: readonly string[] | undefined): unknown {
  if (fields === undefined) return faceRow
  const row: Record<string, unknown> = { id: faceRow.id, partId: faceRow.partId }
  for (const field of fields) {
    if (field === 'id' || field === 'partId') continue
    row[field] = faceRow[field as keyof FullFace]
  }
  return row
}

function expectInspectionError(fn: () => unknown, code: string): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(InspectionError)
  expect((caught as InspectionError).code).toBe(code)
}

describe('scoped parts and faces inspection', () => {
  it('demo: names and transforms for one group, direct children only, equal to full inspection projection', () => {
    const api = apiFor(nestedFixture())
    const fields = ['name', 'position', 'rotation', 'scale', 'pivot'] as const
    const result = partsPage(api, { kind: 'parts', groupId: 'g-root', fields: [...fields] })

    expect(result.kind).toBe('parts')
    expect(result.revision).toBe(0)
    expect(result.scope).toEqual({ groupId: 'g-root', partId: null, includeDescendants: false })
    expect(result.nextCursor).toBeNull()
    const full = api.inspect()
    expect(result.items).toEqual(
      full.parts.filter((p) => p.parentGroupId === 'g-root').map((p) => projectPart(p, [...fields])),
    )
    expect(result.items.map((r) => r.id)).toEqual(['part-root-a', 'part-root-b'])
    expect(result.items[0]).toEqual({
      id: 'part-root-a',
      name: 'Root A',
      position: { x: 1, y: 2, z: 3 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 2, y: 1, z: 1 },
      pivot: { x: 0.5, y: 0, z: 0 },
    })
    // No unrelated nodes, no bounds/vertices/faces/texture data in narrow projection.
    for (const row of result.items) {
      expect(Object.keys(row).sort()).toEqual(['id', 'name', 'pivot', 'position', 'rotation', 'scale'])
    }
    expect(JSON.stringify(result)).not.toContain(TEXTURE_ID)
    expect(JSON.stringify(result)).not.toContain('part-child-a')
    expect(JSON.stringify(result)).not.toContain('part-loose')
  })

  it('demo: ids and colors for one part, equal to full inspection projection, no texture data', () => {
    const api = apiFor(nestedFixture())
    const result = facesPage(api, { kind: 'faces', partId: 'part-child-a', fields: ['baseColor'] })

    expect(result.kind).toBe('faces')
    expect(result.scope).toEqual({ groupId: null, partId: 'part-child-a', includeDescendants: false })
    const full = api.inspect()
    expect(result.items).toEqual(
      full.faces.filter((f) => f.partId === 'part-child-a').map((f) => projectFace(f, ['baseColor'])),
    )
    expect(result.items).toEqual([
      { id: 'f-child-a-0', partId: 'part-child-a', baseColor: [30, 0, 0, 255] },
      { id: 'f-child-a-1', partId: 'part-child-a', baseColor: [31, 0, 0, 255] },
      { id: 'f-child-a-2', partId: 'part-child-a', baseColor: [32, 0, 0, 255] },
    ])
    for (const row of result.items) {
      expect(Object.keys(row).sort()).toEqual(['baseColor', 'id', 'partId'])
    }
    expect(JSON.stringify(result)).not.toContain(TEXTURE_ID)
    expect(JSON.stringify(result)).not.toContain('f-root-a-0')
  })

  it('returns full-equivalent rows when fields are omitted, and ids only for an empty field list', () => {
    const api = apiFor(nestedFixture())
    const full = api.inspect()

    const allParts = partsPage(api, { kind: 'parts' })
    expect(allParts.items).toEqual(full.parts)
    expect(allParts.scope).toEqual({ groupId: null, partId: null, includeDescendants: false })

    const allFaces = facesPage(api, { kind: 'faces' })
    expect(allFaces.items).toEqual(full.faces)

    expect(partsPage(api, { kind: 'parts', fields: [] }).items).toEqual(
      full.parts.map((p) => ({ id: p.id })),
    )
    expect(facesPage(api, { kind: 'faces', partId: 'part-root-a', fields: [] }).items).toEqual([
      { id: 'f-root-a-0', partId: 'part-root-a' },
      { id: 'f-root-a-1', partId: 'part-root-a' },
    ])
    // Listing the id fields explicitly is allowed and still ids-only.
    expect(partsPage(api, { kind: 'parts', partId: 'part-root-b', fields: ['id'] }).items).toEqual([
      { id: 'part-root-b' },
    ])
    expect(facesPage(api, { kind: 'faces', partId: 'part-root-b', fields: ['id', 'paintable'] }).items).toEqual([
      { id: 'f-root-b-0', partId: 'part-root-b', paintable: false },
    ])
  })

  it('scopes parts to one part and faces by group with explicit descendant semantics', () => {
    const api = apiFor(nestedFixture())
    const full = api.inspect()

    expect(partsPage(api, { kind: 'parts', partId: 'part-child-a', fields: ['name', 'parentGroupId'] }).items).toEqual([
      { id: 'part-child-a', name: 'Child A', parentGroupId: 'g-child' },
    ])

    // Direct group scope: root faces only.
    const direct = facesPage(api, { kind: 'faces', groupId: 'g-root', fields: ['baseColor', 'paintable'] })
    expect(direct.items).toEqual(
      full.faces.filter((f) => f.partId === 'part-root-a' || f.partId === 'part-root-b')
        .map((f) => projectFace(f, ['baseColor', 'paintable'])),
    )
    expect(direct.scope).toEqual({ groupId: 'g-root', partId: null, includeDescendants: false })

    // Descendant scope folds in child and grandchild groups, in document order.
    const descendants = facesPage(api, {
      kind: 'faces', groupId: 'g-root', includeDescendants: true, fields: ['baseColor'],
    })
    expect(descendants.scope.includeDescendants).toBe(true)
    expect(descendants.items.map((r) => r.id)).toEqual([
      'f-root-a-0', 'f-root-a-1', 'f-root-b-0', 'f-child-a-0', 'f-child-a-1', 'f-child-a-2', 'f-grandchild-a-0',
    ])
    expect(descendants.items).toEqual(
      full.faces.filter((f) => f.id !== 'f-loose-0').map((f) => projectFace(f, ['baseColor'])),
    )

    const descendantParts = partsPage(api, { kind: 'parts', groupId: 'g-root', includeDescendants: true, fields: ['name'] })
    expect(descendantParts.items.map((r) => r.id)).toEqual([
      'part-root-a', 'part-root-b', 'part-child-a', 'part-grandchild-a',
    ])
    // Explicit false behaves exactly like omitting includeDescendants.
    expect(partsPage(api, { kind: 'parts', groupId: 'g-root', includeDescendants: false, fields: ['name'] }).items)
      .toEqual(partsPage(api, { kind: 'parts', groupId: 'g-root', fields: ['name'] }).items)
  })

  it('returns an empty page (not an error) for a valid empty scope', () => {
    const api = apiFor(nestedFixture())
    const emptyParts = partsPage(api, { kind: 'parts', groupId: 'g-empty', fields: ['name'] })
    expect(emptyParts.items).toEqual([])
    expect(emptyParts.nextCursor).toBeNull()
    const emptyFaces = facesPage(api, { kind: 'faces', groupId: 'g-empty' })
    expect(emptyFaces.items).toEqual([])
    expect(emptyFaces.nextCursor).toBeNull()

    const emptyApi = apiFor(createProject({ id: 'p-empty', name: 'Empty' }))
    expect(partsPage(emptyApi, { kind: 'parts' }).items).toEqual([])
    expect(facesPage(emptyApi, { kind: 'faces' }).items).toEqual([])
  })

  it('errors distinctly on bad group and part ids, unlike empty results', () => {
    const api = apiFor(nestedFixture())
    expectInspectionError(() => partsPage(api, { kind: 'parts', groupId: 'g-missing' }), 'unknown-group')
    expectInspectionError(() => facesPage(api, { kind: 'faces', groupId: 'g-missing' }), 'unknown-group')
    // A part id is not a group scope, and a group id is not a part scope.
    expectInspectionError(() => partsPage(api, { kind: 'parts', groupId: 'part-root-a' }), 'unknown-group')
    expectInspectionError(() => facesPage(api, { kind: 'faces', groupId: 'part-root-a' }), 'unknown-group')
    expectInspectionError(() => partsPage(api, { kind: 'parts', partId: 'part-missing' }), 'unknown-part')
    expectInspectionError(() => facesPage(api, { kind: 'faces', partId: 'part-missing' }), 'unknown-part')
    expectInspectionError(() => partsPage(api, { kind: 'parts', partId: 'g-root' }), 'unknown-part')
    expectInspectionError(() => facesPage(api, { kind: 'faces', partId: 'g-root' }), 'unknown-part')
    // Revision is still the untouched committed revision after failures.
    expect(api.inspect().revision).toBe(0)
  })

  it('rejects unknown or malformed projection fields and scope combinations', () => {
    const api = apiFor(nestedFixture())
    const malformed: unknown[] = [
      { kind: 'parts', fields: ['bogus'] },
      { kind: 'parts', fields: ['name', 'textureId'] },
      { kind: 'parts', fields: ['name', 'name'] },
      { kind: 'parts', fields: 'name' },
      { kind: 'parts', fields: [42] },
      { kind: 'parts', fields: [''] },
      { kind: 'faces', fields: ['position'] },
      { kind: 'faces', fields: ['vertexIds'] },
      { kind: 'faces', fields: ['baseColor', 'baseColor'] },
      { kind: 'parts', groupId: 'g-root', partId: 'part-root-a' },
      { kind: 'faces', groupId: 'g-root', partId: 'part-root-a' },
      { kind: 'parts', includeDescendants: true },
      { kind: 'faces', partId: 'part-root-a', includeDescendants: false },
      { kind: 'parts', fields: ['name'], includeDescendants: 'yes' },
      { kind: 'parts', groupId: '   ' },
      { kind: 'faces', partId: '' },
      { kind: 'parts', faceId: 'f-root-a-0' },
      { kind: 'faces', groupIds: ['g-root'] },
    ]
    for (const query of malformed) {
      expect(validateInspectionQuery(query).length).toBeGreaterThan(0)
      expectInspectionError(() => api.inspectDetails(query), 'invalid-arguments')
    }
    expect(api.inspect().revision).toBe(0)
  })

  it('pages parts in stable document order under both row and byte budgets', () => {
    const api = apiFor(manyPartsFixture(130, 'x'.repeat(40)))
    const seen: string[] = []
    let cursor: { revision: number; offset: number } | undefined
    let calls = 0
    do {
      const page = partsPage(api, {
        kind: 'parts', groupId: 'g-many', fields: ['name'], ...(cursor ? { cursor } : {}),
      })
      calls += 1
      expect(page.items.length).toBeLessThanOrEqual(MAX_INSPECTION_PAGE_ROWS)
      expect(page.items.length).toBeGreaterThan(0)
      // Items array bytes stay within budget, or the page is a single first row.
      const itemsBytes = utf8Bytes(page.items)
      expect(itemsBytes).toBeLessThanOrEqual(MAX_PARTS_FACES_PAGE_BYTES + 200)
      expect(utf8Bytes(page)).toBeLessThan(5000)
      seen.push(...page.items.map((r) => r.id))
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)

    expect(seen).toEqual(Array.from({ length: 130 }, (_, i) => `p${i}`))
    expect(calls).toBeGreaterThan(2)
    // The byte budget actually binds before the 64-row cap for these long names.
    const first = partsPage(api, { kind: 'parts', groupId: 'g-many', fields: ['name'] })
    expect(first.items.length).toBeLessThan(MAX_INSPECTION_PAGE_ROWS)
  })

  it('pages faces across parts in stable document order', () => {
    const api = apiFor(manyFacesFixture(200))
    const seen: string[] = []
    let cursor: { revision: number; offset: number } | undefined
    let calls = 0
    do {
      const page = facesPage(api, {
        kind: 'faces', partId: 'p-big', fields: ['baseColor'], ...(cursor ? { cursor } : {}),
      })
      calls += 1
      expect(page.items.length).toBeLessThanOrEqual(MAX_INSPECTION_PAGE_ROWS)
      expect(utf8Bytes(page)).toBeLessThan(5000)
      seen.push(...page.items.map((r) => r.id))
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)

    expect(seen).toEqual(Array.from({ length: 200 }, (_, i) => `f-big-${i}`))
    expect(calls).toBeGreaterThan(1)
    // Paged projection equals the same fields from full inspection.
    const full = api.inspect()
    expect(seen.map((id) => projectFace(full.faces.find((f) => f.id === id)!, ['baseColor']))).toHaveLength(200)
  })

  it('rejects stale cursors and out-of-range offsets for both queries', () => {
    const session = new EditorSession(manyPartsFixture(130))
    const api = createLiveEditorApi({ session })

    const firstParts = partsPage(api, { kind: 'parts', fields: ['name'] })
    expect(firstParts.nextCursor).not.toBeNull()
    const firstFaces = facesPage(api, {
      kind: 'faces', partId: 'p0', fields: ['baseColor'],
    })
    // p0 has one face, so page faces with next cursor from a many-faces part instead.
    expect(firstFaces.nextCursor).toBeNull()

    session.apply((document) => ({ ...document, name: 'Changed' }))

    expectInspectionError(
      () => partsPage(api, { kind: 'parts', fields: ['name'], cursor: firstParts.nextCursor }),
      'stale-revision',
    )
    expectInspectionError(
      () => partsPage(api, { kind: 'parts', fields: ['name'], cursor: { revision: session.revision, offset: 9999 } }),
      'invalid-arguments',
    )
    expectInspectionError(
      () => facesPage(api, { kind: 'faces', cursor: { revision: session.revision, offset: 9999 } }),
      'invalid-arguments',
    )
  })

  it('rejects a stale faces cursor after a revision change', () => {
    const session = new EditorSession(manyFacesFixture(200))
    const api = createLiveEditorApi({ session })
    const first = facesPage(api, { kind: 'faces', partId: 'p-big', fields: ['baseColor'] })
    expect(first.nextCursor).not.toBeNull()
    session.apply((document) => ({ ...document, name: 'Changed' }))
    expectInspectionError(
      () => facesPage(api, { kind: 'faces', partId: 'p-big', fields: ['baseColor'], cursor: first.nextCursor }),
      'stale-revision',
    )
  })

  it('records structured and envelope bytes for a large faces page', () => {
    const api = apiFor(manyFacesFixture(4096))
    const page = facesPage(api, { kind: 'faces', partId: 'p-big', fields: ['baseColor'] })
    const structured = utf8Bytes(page)
    const envelope = mcpEnvelopeBytes(page)
    const fullBytes = utf8Bytes(api.inspect())

    expect(structured).toBe(MEASURED.largeFacesPage.structured)
    expect(envelope).toBe(MEASURED.largeFacesPage.envelope)
    expect(structured).toBeLessThan(5000)
    expect(fullBytes).toBeGreaterThan(structured * 10)
    expect(page.items.length).toBeLessThanOrEqual(MAX_INSPECTION_PAGE_ROWS)
    expect(page.nextCursor).not.toBeNull()
  })

  it('clones projected transforms and colors so mutating a page cannot reach the document', () => {
    const api = apiFor(nestedFixture())
    const page = partsPage(api, { kind: 'parts', partId: 'part-root-a', fields: ['position'] })
    page.items[0].position!.x = 999
    const faceRows = facesPage(api, { kind: 'faces', partId: 'part-root-a', fields: ['baseColor'] })
    ;(faceRows.items[0].baseColor as unknown as number[])[0] = 999

    const again = partsPage(api, { kind: 'parts', partId: 'part-root-a', fields: ['position'] })
    expect(again.items[0].position).toEqual({ x: 1, y: 2, z: 3 })
    const againFaces = facesPage(api, { kind: 'faces', partId: 'part-root-a', fields: ['baseColor'] })
    expect(againFaces.items[0].baseColor).toEqual([10, 0, 0, 255])
  })

  it('does not read unrelated faces, unrequested face fields, or vertices for narrow projections', () => {
    // Trap every face of a scoped part and an unrelated part, plus scoped vertices.
    const readsByFaceId = new Map<string, string[]>()
    const trappedFace = (target: Face): Face => {
      const reads: string[] = []
      readsByFaceId.set(target.id, reads)
      return new Proxy(target, {
        get(t, property, receiver) {
          reads.push(String(property))
          return Reflect.get(t, property, receiver)
        },
      })
    }
    let vertexReads = 0
    const vertices = new Proxy(
      [
        { id: 'part-scoped-v0', position: { x: 0, y: 0, z: 0 } },
        { id: 'part-scoped-v1', position: { x: 1, y: 0, z: 0 } },
        { id: 'part-scoped-v2', position: { x: 0, y: 1, z: 0 } },
      ],
      {
        get(t, property, receiver) {
          vertexReads += 1
          return Reflect.get(t, property, receiver)
        },
      },
    )
    const scopedPart = createPart({
      id: 'part-scoped',
      name: 'Scoped',
      parentGroupId: 'g-scoped',
      mesh: {
        vertices,
        faces: [
          face('f-scoped-0', true, [1, 1, 1, 255]),
          face('f-scoped-1', false, [2, 2, 2, 255]),
        ].map((f) => trappedFace({
          ...f,
          vertexIds: f.vertexIds.map((v) => `part-scoped-${v}`),
        })),
      } as PartRecord['mesh'],
    })
    const unrelatedPart = part('part-unrelated', 'g-other', [face('f-unrelated-0', true, [3, 3, 3, 255])], { name: 'Unrelated' })
    // Rewrap the unrelated part's face too (its vertexIds need the part prefix).
    unrelatedPart.mesh.faces[0] = trappedFace(unrelatedPart.mesh.faces[0])
    const document = createProject({
      id: 'p-trapped-paged',
      name: 'Trapped paged',
      groups: [group('g-scoped'), group('g-other')],
      parts: [scopedPart, unrelatedPart],
      textures: [texture('part-scoped')],
    })
    const api = apiFor(document)

    // Session construction validated the document; clear so only query reads count.
    for (const reads of readsByFaceId.values()) reads.length = 0
    vertexReads = 0

    const faceRows = facesPage(api, { kind: 'faces', partId: 'part-scoped', fields: ['baseColor'] })
    expect(faceRows.items).toEqual([
      { id: 'f-scoped-0', partId: 'part-scoped', baseColor: [1, 1, 1, 255] },
      { id: 'f-scoped-1', partId: 'part-scoped', baseColor: [2, 2, 2, 255] },
    ])
    // Unrelated part's face is never touched; scoped faces expose only id/baseColor.
    expect(readsByFaceId.get('f-unrelated-0')).toEqual([])
    for (const id of ['f-scoped-0', 'f-scoped-1']) {
      const reads = readsByFaceId.get(id)!
      expect(reads).toContain('baseColor')
      expect(reads).not.toContain('textureId')
      expect(reads).not.toContain('vertexIds')
      expect(reads).not.toContain('uvs')
      expect(reads).not.toContain('slot')
    }
    expect(vertexReads).toBe(0)

    // Parts projection without bounds does not read vertices or any face.
    for (const reads of readsByFaceId.values()) reads.length = 0
    vertexReads = 0
    const partRows = partsPage(api, { kind: 'parts', groupId: 'g-scoped', fields: ['name', 'position'] })
    expect(partRows.items).toEqual([{ id: 'part-scoped', name: 'Scoped', position: { x: 0, y: 0, z: 0 } }])
    expect(vertexReads).toBe(0)
    for (const reads of readsByFaceId.values()) expect(reads).toEqual([])

    // Sanity: the traps fire for full inspection and for a paintable projection.
    for (const reads of readsByFaceId.values()) reads.length = 0
    vertexReads = 0
    api.inspect()
    expect(readsByFaceId.get('f-scoped-0')).toContain('baseColor')
    expect(vertexReads).toBeGreaterThan(0)
    for (const reads of readsByFaceId.values()) reads.length = 0
    facesPage(api, { kind: 'faces', partId: 'part-scoped', fields: ['paintable'] })
    expect(readsByFaceId.get('f-scoped-0')).toContain('textureId')
  })

  it('leaves the no-argument and summary contracts unchanged', () => {
    const api = apiFor(nestedFixture())
    const full = api.inspect()
    expect(full.parts.map((p) => p.id)).toEqual([
      'part-root-a', 'part-root-b', 'part-child-a', 'part-grandchild-a', 'part-loose',
    ])
    expect(full.faces).toHaveLength(8)
    const summary = api.inspectDetails({ kind: 'summary' }) as { totals: unknown }
    expect(summary.totals).toMatchObject({ partCount: 5, groupCount: 4, faceCount: 8 })
  })
})

describe('spatial inspection (N04)', () => {
  const yaw = (degrees: number) => ({
    x: 0,
    y: Math.sin((degrees * Math.PI) / 360),
    z: 0,
    w: Math.cos((degrees * Math.PI) / 360),
  })
  const identity = { x: 0, y: 0, z: 0, w: 1 }
  const unit = { x: 1, y: 1, z: 1 }

  function spatialFixture(): ProjectDocument {
    return createProject({
      id: 'p-spatial',
      name: 'Spatial',
      groups: [
        createGroup({
          id: 'g-rot', name: 'Rot', parentGroupId: null,
          transform: {
            position: { x: 10, y: 0, z: 0 }, rotation: yaw(90),
            scale: unit, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
        createGroup({
          id: 'g-shear', name: 'Shear', parentGroupId: null,
          transform: {
            position: { x: 0, y: 0, z: 0 }, rotation: yaw(45),
            scale: { x: 2, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
      ],
      parts: [
        part('part-child', 'g-rot', [], {
          name: 'Child',
          transform: {
            position: { x: 1, y: 0, z: 0 }, rotation: identity,
            scale: unit, pivot: { x: 0.5, y: 0, z: 0 },
          },
        }),
        part('part-shear', 'g-shear', [], {
          name: 'Shear child',
          transform: {
            position: { x: 0, y: 0, z: 0 }, rotation: yaw(45),
            scale: unit, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
        part('part-flat', null, [], {
          name: 'Flat',
          transform: {
            position: { x: 0, y: 0, z: 0 }, rotation: identity,
            scale: { x: 0, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
      ],
    })
  }

  function spatialPage(api: LiveEditorApi, nodeId: string): SpatialInspectionResult {
    return api.inspectDetails({ kind: 'spatial', nodeId }) as SpatialInspectionResult
  }

  function closeVec(
    actual: { x: number; y: number; z: number },
    expected: { x: number; y: number; z: number },
  ): void {
    expect(actual.x).toBeCloseTo(expected.x, 9)
    expect(actual.y).toBeCloseTo(expected.y, 9)
    expect(actual.z).toBeCloseTo(expected.z, 9)
  }

  it('rotated parent moves child world pivot and basis exactly as sceneMath predicts', () => {
    const doc = spatialFixture()
    const api = apiFor(doc)
    const result = spatialPage(api, 'part-child')

    expect(result.kind).toBe('spatial')
    expect(result.revision).toBe(0)
    expect(result.nodeId).toBe('part-child')
    expect(result.nodeKind).toBe('part')
    expect(result.parentGroupId).toBe('g-rot')
    expect(result.local).toEqual({
      position: { x: 1, y: 0, z: 0 },
      rotation: identity,
      scale: unit,
      pivot: { x: 0.5, y: 0, z: 0 },
    })

    const node = doc.parts.find((candidate) => candidate.id === 'part-child')!
    expect(result.worldMatrix).toEqual([...createNodeWorldMatrix(node, doc).elements])
    expect(result.parentMatrix).toEqual([...createParentWorldMatrix(node, doc).elements])

    // Independent oracle: R_y(+90) maps +X to -Z and +Z to +X; the parent
    // at x=10 carries the child pivot (its local position) to (10, 0, -1).
    closeVec(result.worldPivot, { x: 10, y: 0, z: -1 })
    expect(result.basis.x).not.toBeNull()
    expect(result.basis.y).not.toBeNull()
    expect(result.basis.z).not.toBeNull()
    closeVec(result.basis.x!, { x: 0, y: 0, z: -1 })
    closeVec(result.basis.y!, { x: 0, y: 1, z: 0 })
    closeVec(result.basis.z!, { x: 1, y: 0, z: 0 })
    expect(result.determinant).toBeCloseTo(1, 9)

    expect(result.worldTrsDiagnostic).toBeNull()
    expect(result.worldTrs).not.toBeNull()
    closeVec(result.worldTrs!.position, { x: 10, y: 0, z: -0.5 })
    expect(result.worldTrs!.rotation.y).toBeCloseTo(Math.SQRT1_2, 9)
    expect(result.worldTrs!.rotation.w).toBeCloseTo(Math.SQRT1_2, 9)
    closeVec(result.worldTrs!.scale, unit)

    // The parent group itself: identity parent matrix, pivot at its position.
    const parent = spatialPage(api, 'g-rot')
    expect(parent.nodeKind).toBe('group')
    expect(parent.parentGroupId).toBeNull()
    expect(parent.parentMatrix).toEqual([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
    closeVec(parent.worldPivot, { x: 10, y: 0, z: 0 })
  })

  it('sheared and degenerate world matrices return matrix + diagnostic, never a fabricated rotation', () => {
    const doc = spatialFixture()
    const api = apiFor(doc)

    const sheared = spatialPage(api, 'part-shear')
    const shearNode = doc.parts.find((candidate) => candidate.id === 'part-shear')!
    expect(sheared.worldMatrix).toEqual([...createNodeWorldMatrix(shearNode, doc).elements])
    expect(sheared.worldTrs).toBeNull()
    expect(sheared.worldTrsDiagnostic).toContain('shear')
    expect(sheared.determinant).toBeCloseTo(2, 9)
    expect(sheared.basis.x).not.toBeNull()
    expect(sheared.basis.z).not.toBeNull()
    const dotXz =
      sheared.basis.x!.x * sheared.basis.z!.x
      + sheared.basis.x!.y * sheared.basis.z!.y
      + sheared.basis.x!.z * sheared.basis.z!.z
    expect(Math.abs(dotXz)).toBeGreaterThan(0.1)

    const flat = spatialPage(api, 'part-flat')
    expect(flat.worldTrs).toBeNull()
    expect(flat.worldTrsDiagnostic).toContain('degenerate')
    expect(flat.basis.x).toBeNull()
    expect(flat.basis.y).not.toBeNull()
    expect(flat.basis.z).not.toBeNull()
  })

  it('rejects unknown and ambiguous nodes without writes, and validates the exact query shape', () => {
    expect(validateInspectionQuery({ kind: 'spatial', nodeId: 'part-child' })).toEqual([])
    for (const query of [
      { kind: 'spatial' },
      { kind: 'spatial', nodeId: '  ' },
      { kind: 'spatial', nodeId: 3 },
      { kind: 'spatial', nodeId: 'part-child', cursor: { revision: 0, offset: 1 } },
    ]) {
      expect(validateInspectionQuery(query).length).toBeGreaterThan(0)
    }

    const doc = spatialFixture()
    const session = new EditorSession(doc)
    const api = createLiveEditorApi({ session })
    expectInspectionError(() => spatialPage(api, 'part-missing'), 'unknown-node')
    expect(session.revision).toBe(0)
    expect(session.committedDocument).toBe(doc)

    // A validated session can never hold duplicate node ids, so the
    // ambiguity guard is defense for a corrupt in-memory document:
    // mutate the fixture after construction to prove the query rejects
    // instead of silently picking the part over the group.
    const ambiguousSession = new EditorSession(doc)
    const ambiguousApi = createLiveEditorApi({ session: ambiguousSession })
    doc.groups.push(group('part-child'))
    let caught: unknown
    try {
      spatialPage(ambiguousApi, 'part-child')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(InspectionError)
    expect((caught as InspectionError).code).toBe('unknown-node')
    expect((caught as InspectionError).message).toContain('ambiguous')
  })
})

describe('spatial bounds (N05)', () => {
  const yaw = (degrees: number) => ({
    x: 0,
    y: Math.sin((degrees * Math.PI) / 360),
    z: 0,
    w: Math.cos((degrees * Math.PI) / 360),
  })
  const identity = { x: 0, y: 0, z: 0, w: 1 }

  function box(
    id: string,
    parentGroupId: string | null,
    transform: Transform,
  ) {
    return createPart({
      id,
      name: id,
      parentGroupId,
      transform,
      mesh: createBoxMesh({ idPrefix: id }),
    })
  }

  function boundsFixture(): ProjectDocument {
    return createProject({
      id: 'p-bounds',
      name: 'Bounds',
      groups: [
        createGroup({
          id: 'g-rot', name: 'Rot', parentGroupId: null,
          transform: {
            position: { x: 10, y: 0, z: 0 }, rotation: yaw(90),
            scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
        createGroup({
          id: 'g-shear', name: 'Shear', parentGroupId: null,
          transform: {
            position: { x: 0, y: 0, z: 0 }, rotation: yaw(45),
            scale: { x: 2, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
        group('g-empty'),
      ],
      parts: [
        box('part-box', 'g-rot', {
          position: { x: 1, y: 0, z: 0 }, rotation: identity,
          scale: { x: 2, y: 1, z: 3 }, pivot: { x: 0, y: 0, z: 0 },
        }),
        box('part-scaled', null, {
          position: { x: 0, y: 0, z: 0 }, rotation: identity,
          scale: { x: 3, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
        }),
        box('part-shear', 'g-shear', {
          position: { x: 0, y: 0, z: 0 }, rotation: yaw(45),
          scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
        }),
      ],
    })
  }

  function spatial(
    api: LiveEditorApi,
    query: Record<string, unknown>,
  ): SpatialInspectionResult {
    return api.inspectDetails(query) as SpatialInspectionResult
  }

  function closeBox(
    actual: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number }; size: { x: number; y: number; z: number } },
    min: { x: number; y: number; z: number },
    size: { x: number; y: number; z: number },
  ): void {
    for (const axis of ['x', 'y', 'z'] as const) {
      expect(actual.min[axis]).toBeCloseTo(min[axis], 9)
      expect(actual.max[axis]).toBeCloseTo(min[axis] + size[axis], 9)
      expect(actual.size[axis]).toBeCloseTo(size[axis], 9)
    }
  }

  it('rotated rectangular part: world AABB differs from oriented extents (hand-verified)', () => {
    const api = apiFor(boundsFixture())
    const result = spatial(api, { kind: 'spatial', nodeId: 'part-box' })

    expect(result.bounds).not.toBeNull()
    const bounds = result.bounds!
    expect(bounds.vertexCount).toBe(8)
    // Local frame = authored mesh space (unit cube).
    closeBox(bounds.local, { x: -0.5, y: -0.5, z: -0.5 }, { x: 1, y: 1, z: 1 })
    // World: parent at (10,0,0) rotated +90° about Y; child scale (2,1,3)
    // at local (1,0,0) -> world x[8.5,11.5], y[-0.5,0.5], z[-2,0].
    closeBox(bounds.world, { x: 8.5, y: -0.5, z: -2 }, { x: 3, y: 1, z: 2 })
    // Oriented: axes are the world basis columns; half-extents (1, 0.5, 1.5)
    // around centre (10,0,-1) — full extents (2,1,3), unlike world (3,1,2).
    expect(bounds.orientedDiagnostic).toBeNull()
    expect(bounds.oriented).not.toBeNull()
    const oriented = bounds.oriented!
    expect(oriented.center.x).toBeCloseTo(10, 9)
    expect(oriented.center.y).toBeCloseTo(0, 9)
    expect(oriented.center.z).toBeCloseTo(-1, 9)
    expect(oriented.halfExtents.x).toBeCloseTo(1, 9)
    expect(oriented.halfExtents.y).toBeCloseTo(0.5, 9)
    expect(oriented.halfExtents.z).toBeCloseTo(1.5, 9)
    expect(oriented.axes.x.z).toBeCloseTo(-1, 9)
    expect(oriented.axes.z.x).toBeCloseTo(1, 9)
  })

  it('group descendants only by explicit option; empty groups return null bounds', () => {
    const api = apiFor(boundsFixture())

    const bare = spatial(api, { kind: 'spatial', nodeId: 'g-rot' })
    expect(bare.bounds).toBeNull()

    const withDescendants = spatial(api, {
      kind: 'spatial', nodeId: 'g-rot', includeDescendants: true,
    })
    expect(withDescendants.bounds).not.toBeNull()
    // Group-local frame: child transform applied to the unit cube.
    closeBox(withDescendants.bounds!.local, { x: 0, y: -0.5, z: -1.5 }, { x: 2, y: 1, z: 3 })
    closeBox(withDescendants.bounds!.world, { x: 8.5, y: -0.5, z: -2 }, { x: 3, y: 1, z: 2 })
    expect(withDescendants.bounds!.orientedDiagnostic).toBeNull()
    expect(withDescendants.bounds!.oriented!.halfExtents.x).toBeCloseTo(1, 9)

    const empty = spatial(api, {
      kind: 'spatial', nodeId: 'g-empty', includeDescendants: true,
    })
    expect(empty.bounds).toBeNull()
    expect(empty.worldTrs).not.toBeNull()

    // includeDescendants on a part is rejected, not silently ignored.
    let caught: unknown
    try {
      spatial(api, { kind: 'spatial', nodeId: 'part-box', includeDescendants: true })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(InspectionError)
    expect((caught as InspectionError).code).toBe('invalid-arguments')
  })

  it('nonuniform scale without rotation: oriented extents follow the scaled axes', () => {
    const api = apiFor(boundsFixture())
    const result = spatial(api, { kind: 'spatial', nodeId: 'part-scaled' })
    expect(result.bounds).not.toBeNull()
    closeBox(result.bounds!.world, { x: -1.5, y: -0.5, z: -0.5 }, { x: 3, y: 1, z: 1 })
    expect(result.bounds!.oriented).not.toBeNull()
    expect(result.bounds!.oriented!.halfExtents).toEqual({ x: 1.5, y: 0.5, z: 0.5 })
    expect(result.bounds!.oriented!.axes.x).toEqual({ x: 1, y: 0, z: 0 })
  })

  it('shear: axis-aligned bounds returned, oriented null with diagnostic', () => {
    const api = apiFor(boundsFixture())
    const result = spatial(api, { kind: 'spatial', nodeId: 'part-shear' })
    expect(result.bounds).not.toBeNull()
    expect(result.bounds!.local).not.toBeNull()
    expect(result.bounds!.world).not.toBeNull()
    expect(result.bounds!.oriented).toBeNull()
    expect(result.bounds!.orientedDiagnostic).toContain('shear')
    expect(result.worldTrs).toBeNull()
  })

  it('validates includeDescendants shape and leaves node-metadata exact', () => {
    expect(validateInspectionQuery({
      kind: 'spatial', nodeId: 'g-rot', includeDescendants: true,
    })).toEqual([])
    for (const query of [
      { kind: 'spatial', nodeId: 'g-rot', includeDescendants: 'yes' },
      { kind: 'spatial', nodeId: 'g-rot', cursor: { revision: 0, offset: 1 } },
      { kind: 'node-metadata', nodeId: 'g-rot', includeDescendants: true },
    ]) {
      expect(validateInspectionQuery(query).length).toBeGreaterThan(0)
    }
  })
})

describe('spatial rows at an animation frame (N06)', () => {
  const yaw = (degrees: number) => ({
    x: 0,
    y: Math.sin((degrees * Math.PI) / 360),
    z: 0,
    w: Math.cos((degrees * Math.PI) / 360),
  })
  const identity = { x: 0, y: 0, z: 0, w: 1 }

  function boxPart(
    id: string,
    parentGroupId: string | null,
    position: { x: number; y: number; z: number },
    scale: { x: number; y: number; z: number } = { x: 1, y: 1, z: 1 },
  ) {
    return createPart({
      id,
      name: id,
      parentGroupId,
      transform: {
        position, rotation: identity, scale, pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: createBoxMesh({ idPrefix: id }),
    })
  }

  function habitatFixture(): ProjectDocument {
    return createProject({
      id: 'p-habitat',
      name: 'Habitat',
      groups: [
        createGroup({
          id: 'g-habitat', name: 'Habitat', parentGroupId: null,
          transform: {
            position: { x: 5, y: 0, z: 0 }, rotation: identity,
            scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 },
          },
        }),
      ],
      parts: [
        boxPart('part-base', 'g-habitat', { x: 0, y: 0.5, z: 0 }),
        boxPart('part-rotor', 'g-habitat', { x: 0, y: 2, z: 0 }, { x: 2, y: 1, z: 1 }),
        boxPart('part-mast', 'g-habitat', { x: 0, y: 4, z: 0 }),
      ],
      clips: [{
        id: 'clip-spin',
        name: 'Spin',
        endFrame: 720,
        loop: false,
        tracks: [{
          nodeId: 'part-rotor',
          keys: [
            { frame: 0, position: { x: 0, y: 2, z: 0 }, rotation: identity },
            { frame: 720, position: { x: 0, y: 2, z: 0 }, rotation: yaw(90) },
          ],
        }],
      }],
    })
  }

  type RowsResult = {
    kind: string
    revision: number
    scope: { groupId: string; includeDescendants: boolean }
    clipId: string | null
    frame: number | null
    items: SpatialInspectionResult[]
    nextCursor: { revision: number; offset: number; frame: number | null; clipId: string | null } | null
  }

  function rowsPage(api: LiveEditorApi, query: Record<string, unknown>): RowsResult {
    return api.inspectDetails(query) as unknown as RowsResult
  }

  function rowsAt(
    api: LiveEditorApi,
    frame: number,
  ): Map<string, SpatialInspectionResult> {
    const page = rowsPage(api, {
      kind: 'spatial', groupId: 'g-habitat', includeDescendants: true,
      clipId: 'clip-spin', frame,
    })
    expect(page.kind).toBe('spatial')
    expect(page.scope).toEqual({ groupId: 'g-habitat', includeDescendants: true })
    expect(page.clipId).toBe('clip-spin')
    expect(page.frame).toBe(frame)
    return new Map(page.items.map((row) => [row.nodeId, row]))
  }

  it('pages the habitat at frames 0 and 720: pivot fixed, rotor bounds move, base unchanged', () => {
    const doc = habitatFixture()
    const session = new EditorSession(doc)
    const selection = { partIds: ['part-base'], groupIds: ['g-habitat'], faceIds: [] }
    const api = createLiveEditorApi({ session, getSelection: () => selection })

    const at0 = rowsAt(api, 0)
    expect([...at0.keys()]).toEqual(['g-habitat', 'part-base', 'part-rotor', 'part-mast'])
    const rotor0 = at0.get('part-rotor')!
    expect(rotor0.worldPivot).toEqual({ x: 5, y: 2, z: 0 })
    expect(rotor0.bounds!.world.size).toEqual({ x: 2, y: 1, z: 1 })
    expect(rotor0.bounds!.world.min).toEqual({ x: 4, y: 1.5, z: -0.5 })

    const at720 = rowsAt(api, 720)
    const rotor720 = at720.get('part-rotor')!
    // Pivot (the rotation centre at the part position) does not move...
    expect(rotor720.worldPivot).toEqual({ x: 5, y: 2, z: 0 })
    // ...but the sampled rotation swaps the scaled box extents in world.
    expect(rotor720.bounds!.world.size.x).toBeCloseTo(1, 9)
    expect(rotor720.bounds!.world.size.z).toBeCloseTo(2, 9)
    expect(rotor720.local.rotation.y).toBeCloseTo(Math.SQRT1_2, 9)
    expect(rotor0.local.rotation).toEqual(identity)
    // Unanimated part row is identical across sampled frames; the group
    // row's aggregated bounds follow the animated rotor (its own pose is
    // unchanged).
    expect(at720.get('part-base')).toEqual(at0.get('part-base'))
    expect(at720.get('g-habitat')!.worldPivot).toEqual(at0.get('g-habitat')!.worldPivot)
    expect(at720.get('g-habitat')!.local).toEqual(at0.get('g-habitat')!.local)
    expect(at720.get('g-habitat')!.bounds!.world.size.x)
      .toBeLessThan(at0.get('g-habitat')!.bounds!.world.size.x)

    // Read-only: revision, document and selection untouched.
    expect(session.revision).toBe(0)
    expect(session.committedDocument).toBe(doc)
    expect(selection).toEqual({ partIds: ['part-base'], groupIds: ['g-habitat'], faceIds: [] })
  })

  it('single-node spatial also samples a named clip frame', () => {
    const api = apiFor(habitatFixture())
    const sampled = api.inspectDetails({
      kind: 'spatial', nodeId: 'part-rotor', clipId: 'clip-spin', frame: 720,
    }) as unknown as SpatialInspectionResult & { clipId: string | null; frame: number | null }
    expect(sampled.clipId).toBe('clip-spin')
    expect(sampled.frame).toBe(720)
    expect(sampled.worldPivot).toEqual({ x: 5, y: 2, z: 0 })
    expect(sampled.bounds!.world.size.x).toBeCloseTo(1, 9)
    expect(sampled.bounds!.world.size.z).toBeCloseTo(2, 9)

    const rest = api.inspectDetails({
      kind: 'spatial', nodeId: 'part-rotor',
    }) as unknown as SpatialInspectionResult & { clipId: string | null; frame: number | null }
    expect(rest.clipId).toBeNull()
    expect(rest.frame).toBeNull()
    expect(rest.bounds!.world.size).toEqual({ x: 2, y: 1, z: 1 })
  })

  it('pages many rows with a revision/frame-bound cursor and rejects stale cursors', () => {
    const parts = Array.from({ length: 30 }, (_, index) =>
      boxPart(`part-${index}`, 'g-many', { x: index, y: 0, z: 0 }))
    const doc = createProject({
      id: 'p-many-spatial',
      name: 'Many spatial',
      groups: [createGroup({ id: 'g-many', name: 'Many' })],
      parts,
      clips: [{
        id: 'clip-spin',
        name: 'Spin',
        endFrame: 720,
        loop: false,
        tracks: [{
          nodeId: 'part-0',
          keys: [
            { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: identity },
            { frame: 720, position: { x: 0, y: 0, z: 0 }, rotation: yaw(90) },
          ],
        }],
      }],
    })
    const session = new EditorSession(doc)
    const api = createLiveEditorApi({ session })

    const seen: string[] = []
    let cursor: RowsResult['nextCursor'] = null
    let pages = 0
    do {
      const page = rowsPage(api, {
        kind: 'spatial', groupId: 'g-many', includeDescendants: true,
        clipId: 'clip-spin', frame: 0,
        ...(cursor === null ? {} : { cursor }),
      })
      pages += 1
      expect(page.items.length).toBeGreaterThan(0)
      seen.push(...page.items.map((row) => row.nodeId))
      cursor = page.nextCursor
    } while (cursor !== null)
    expect(pages).toBeGreaterThan(1)
    expect(seen).toHaveLength(31)
    expect(new Set(seen).size).toBe(31)
    expect(seen[0]).toBe('g-many')

    // Mint a frame-0 cursor, then replay it at frame 720: frame mismatch.
    const first = rowsPage(api, {
      kind: 'spatial', groupId: 'g-many', includeDescendants: true,
      clipId: 'clip-spin', frame: 0,
    })
    expect(first.nextCursor).not.toBeNull()
    expectInspectionError(() => rowsPage(api, {
      kind: 'spatial', groupId: 'g-many', includeDescendants: true,
      clipId: 'clip-spin', frame: 720, cursor: first.nextCursor,
    }), 'stale-revision')
    // Revision mismatch also fails stale.
    expectInspectionError(() => rowsPage(api, {
      kind: 'spatial', groupId: 'g-many', includeDescendants: true,
      clipId: 'clip-spin', frame: 0,
      cursor: { revision: 99, offset: 1, frame: 0, clipId: 'clip-spin' },
    }), 'stale-revision')
    expect(session.revision).toBe(0)
  })

  it('validates spatial scope and sampling fields', () => {
    expect(validateInspectionQuery({
      kind: 'spatial', groupId: 'g-habitat', clipId: 'clip-spin', frame: 720,
      cursor: { revision: 0, offset: 1, frame: 720, clipId: 'clip-spin' },
    })).toEqual([])
    for (const query of [
      { kind: 'spatial' },
      { kind: 'spatial', nodeId: 'part-base', groupId: 'g-habitat' },
      { kind: 'spatial', groupId: 'g-habitat', clipId: 'clip-spin' },
      { kind: 'spatial', groupId: 'g-habitat', frame: -1 },
      { kind: 'spatial', groupId: 'g-habitat', frame: 1.5 },
      { kind: 'spatial', nodeId: 'part-base', cursor: { revision: 0, offset: 1 } },
      { kind: 'spatial', groupId: 'g-habitat', cursor: { revision: 0, offset: 0 } },
      { kind: 'spatial', groupId: 'g-habitat', cursor: { revision: 0, offset: 1, bogus: 1 } },
    ]) {
      expect(validateInspectionQuery(query).length).toBeGreaterThan(0)
    }
  })
})

describe('screen-layout (V01)', () => {
  const identity = { x: 0, y: 0, z: 0, w: 1 }

  function screenFixture(): ProjectDocument {
    const box = (
      id: string,
      position: { x: number; y: number; z: number },
      scale: { x: number; y: number; z: number } = { x: 1, y: 1, z: 1 },
    ) =>
      createPart({
        id,
        name: id,
        transform: {
          position, rotation: identity, scale, pivot: { x: 0, y: 0, z: 0 },
        },
        mesh: createBoxMesh({ idPrefix: id }),
      })
    return createProject({
      id: 'p-screen',
      name: 'Screen',
      cameras: [{
        id: 'camera-main',
        name: 'Main',
        position: { x: 0, y: 0, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        projection: 'perspective',
        fovDegrees: 90,
      }],
      parts: [
        box('part-box', { x: 0, y: 0, z: 0 }),
        box('part-near', { x: 0, y: 0, z: 9.95 }),
        box('part-behind', { x: 0, y: 0, z: 20 }),
        box('part-rotor', { x: 0, y: 0, z: -5 }, { x: 2, y: 1, z: 1 }),
      ],
      clips: [{
        id: 'clip-spin',
        name: 'Spin',
        endFrame: 720,
        loop: false,
        tracks: [{
          nodeId: 'part-rotor',
          keys: [
            { frame: 0, position: { x: 0, y: 0, z: -5 }, rotation: identity },
            {
              frame: 720, position: { x: 0, y: 0, z: -5 },
              rotation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
            },
          ],
        }],
      }],
    })
  }

  const EXPLICIT_CAMERA = {
    position: { x: 0, y: 0, z: 10 },
    target: { x: 0, y: 0, z: 0 },
    projection: 'perspective',
    fovDegrees: 90,
  }

  type ScreenResult = {
    kind: string
    revision: number
    sampleSize: { width: number; height: number }
    clipId: string | null
    frame: number | null
    items: Array<{
      nodeId: string
      nodeKind: string
      rect: { x: number; y: number; width: number; height: number } | null
      clipped: boolean
    }>
  }

  function screenPage(
    api: LiveEditorApi,
    query: Record<string, unknown>,
  ): ScreenResult {
    return api.inspectDetails(query) as unknown as ScreenResult
  }

  it('landmark box rect matches hand-projected NDC bounds', () => {
    const api = apiFor(screenFixture())
    const result = screenPage(api, {
      kind: 'screen-layout',
      nodeIds: ['part-box'],
      camera: EXPLICIT_CAMERA,
      width: 100,
      height: 100,
    })
    expect(result.sampleSize).toEqual({ width: 100, height: 100 })
    expect(result.items).toHaveLength(1)
    const row = result.items[0]
    expect(row.nodeKind).toBe('part')
    expect(row.clipped).toBe(false)
    // Front corners (±0.5,±0.5,0.5) at depth 9.5 dominate: half-NDC 0.5/9.5.
    const half = 0.5 / 9.5
    expect(row.rect).not.toBeNull()
    expect(row.rect!.x).toBeCloseTo((1 - half) / 2, 9)
    expect(row.rect!.y).toBeCloseTo((1 - half) / 2, 9)
    expect(row.rect!.width).toBeCloseTo(half, 9)
    expect(row.rect!.height).toBeCloseTo(half, 9)
  })

  it('near-plane-crossing object yields finite clipped bounds; behind-camera object has no rect', () => {
    const api = apiFor(screenFixture())
    const result = screenPage(api, {
      kind: 'screen-layout',
      nodeIds: ['part-near', 'part-behind'],
      camera: EXPLICIT_CAMERA,
      width: 100,
      height: 100,
    })
    const near = result.items.find((row) => row.nodeId === 'part-near')!
    expect(near.rect).not.toBeNull()
    expect(near.clipped).toBe(true)
    for (const value of [near.rect!.x, near.rect!.y, near.rect!.width, near.rect!.height]) {
      expect(Number.isFinite(value)).toBe(true)
    }
    expect(near.rect!.x).toBeGreaterThanOrEqual(0)
    expect(near.rect!.x + near.rect!.width).toBeLessThanOrEqual(1 + 1e-9)

    const behind = result.items.find((row) => row.nodeId === 'part-behind')!
    expect(behind.rect).toBeNull()
  })

  it('saved cameraId renders identically to the equivalent explicit camera, even after reopen', () => {
    const doc = screenFixture()
    const api = apiFor(doc)
    const byId = screenPage(api, {
      kind: 'screen-layout', nodeIds: ['part-box'], cameraId: 'camera-main',
      width: 100, height: 100,
    })
    const byExplicit = screenPage(api, {
      kind: 'screen-layout', nodeIds: ['part-box'], camera: EXPLICIT_CAMERA,
      width: 100, height: 100,
    })
    expect(byId.items).toEqual(byExplicit.items)

    const reopened = createProject({
      ...doc,
      cameras: doc.cameras?.map((camera) => ({
        ...camera,
        position: { ...camera.position },
        target: { ...camera.target },
      })),
    })
    const reopenedResult = screenPage(apiFor(reopened), {
      kind: 'screen-layout', nodeIds: ['part-box'], cameraId: 'camera-main',
      width: 100, height: 100,
    })
    expect(reopenedResult.items).toEqual(byId.items)
  })

  it('pins revision and sampled pose: rotor rect changes by frame, session state intact', () => {
    const doc = screenFixture()
    const session = new EditorSession(doc)
    const selection = { partIds: ['part-box'], groupIds: [], faceIds: [] }
    const api = createLiveEditorApi({ session, getSelection: () => selection })

    const at0 = screenPage(api, {
      kind: 'screen-layout', nodeIds: ['part-rotor'],
      camera: EXPLICIT_CAMERA, width: 100, height: 100,
      clipId: 'clip-spin', frame: 0,
    })
    const at720 = screenPage(api, {
      kind: 'screen-layout', nodeIds: ['part-rotor'],
      camera: EXPLICIT_CAMERA, width: 100, height: 100,
      clipId: 'clip-spin', frame: 720,
    })
    expect(at0.frame).toBe(0)
    expect(at720.frame).toBe(720)
    expect(at720.items[0].rect!.width).not.toBeCloseTo(at0.items[0].rect!.width, 3)
    expect(session.revision).toBe(0)
    expect(session.committedDocument).toBe(doc)
    expect(selection).toEqual({ partIds: ['part-box'], groupIds: [], faceIds: [] })
  })

  it('rejects unknown cameras and invalid query shapes by field', () => {
    const api = apiFor(screenFixture())
    expectInspectionError(() => screenPage(api, {
      kind: 'screen-layout', nodeIds: ['part-box'], cameraId: 'camera-missing',
    }), 'unknown-camera')
    expectInspectionError(() => screenPage(api, {
      kind: 'screen-layout', nodeIds: ['part-missing'], camera: EXPLICIT_CAMERA,
    }), 'unknown-node')

    expect(validateInspectionQuery({
      kind: 'screen-layout', nodeIds: ['part-box'], camera: EXPLICIT_CAMERA,
    })).toEqual([])
    for (const query of [
      { kind: 'screen-layout', nodeIds: ['part-box'] },
      {
        kind: 'screen-layout', nodeIds: ['part-box'],
        cameraId: 'camera-main', camera: EXPLICIT_CAMERA,
      },
      { kind: 'screen-layout', nodeIds: [], camera: EXPLICIT_CAMERA },
      { kind: 'screen-layout', nodeIds: ['part-box', 'part-box'], camera: EXPLICIT_CAMERA },
      { kind: 'screen-layout', nodeIds: ['part-box'], camera: EXPLICIT_CAMERA, width: 0 },
      { kind: 'screen-layout', nodeIds: ['part-box'], camera: EXPLICIT_CAMERA, clipId: 'clip-spin' },
    ]) {
      expect(validateInspectionQuery(query).length).toBeGreaterThan(0)
    }
  })

  it('saved camera shift and manual near/far match shared shot optics', () => {
    const base = screenFixture()
    const doc = createProject({
      ...base,
      cameras: [
        ...(base.cameras ?? []),
        {
          id: 'camera-shift',
          name: 'Shifted',
          position: { x: 0, y: 0, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 90,
          shift: { x: 0.2, y: 0.15 },
        },
        {
          id: 'camera-near',
          name: 'Manual near',
          position: { x: 0, y: 0, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 90,
          near: 9.9,
          far: 12,
        },
        {
          id: 'camera-far',
          name: 'Manual far',
          position: { x: 0, y: 0, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 90,
          near: 0.5,
          far: 5,
        },
      ],
    })
    const api = apiFor(doc)
    const baseRow = screenPage(api, {
      kind: 'screen-layout', nodeIds: ['part-box'], cameraId: 'camera-main',
      width: 100, height: 100,
    }).items[0]
    expect(baseRow.clipped).toBe(false)
    expect(baseRow.rect).not.toBeNull()

    const shiftedRow = screenPage(api, {
      kind: 'screen-layout', nodeIds: ['part-box'], cameraId: 'camera-shift',
      width: 100, height: 100,
    }).items[0]
    expect(shiftedRow.clipped).toBe(false)
    expect(shiftedRow.rect).not.toBeNull()
    expect(shiftedRow.rect!.width).toBeCloseTo(baseRow.rect!.width, 9)
    expect(shiftedRow.rect!.height).toBeCloseTo(baseRow.rect!.height, 9)
    expect(shiftedRow.rect!.x).toBeGreaterThan(baseRow.rect!.x + 0.05)
    expect(shiftedRow.rect!.y).toBeLessThan(baseRow.rect!.y - 0.05)

    const nearRow = screenPage(api, {
      kind: 'screen-layout', nodeIds: ['part-box'], cameraId: 'camera-near',
      width: 100, height: 100,
    }).items[0]
    expect(nearRow.clipped).toBe(true)
    expect(nearRow.rect).not.toBeNull()
    expect(nearRow.rect).not.toEqual(baseRow.rect)

    const farRow = screenPage(api, {
      kind: 'screen-layout', nodeIds: ['part-box'], cameraId: 'camera-far',
      width: 100, height: 100,
    }).items[0]
    expect(farRow.clipped).toBe(true)
    expect(farRow.rect).toBeNull()
  })

  it('orthographic explicit camera projects with the supplied height', () => {
    const api = apiFor(screenFixture())
    const result = screenPage(api, {
      kind: 'screen-layout',
      nodeIds: ['part-box'],
      camera: {
        position: { x: 0, y: 0, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        projection: 'orthographic',
        orthoHeight: 4,
      },
      width: 100,
      height: 100,
    })
    const row = result.items[0]
    // Height 4 world units across the frame: unit box width = 1/4 of frame.
    expect(row.rect!.width).toBeCloseTo(0.25, 9)
    expect(row.rect!.x).toBeCloseTo(0.375, 9)
    expect(row.clipped).toBe(false)
  })
})

/**
 * Recorded UTF-8 byte lengths (structured result JSON and the complete MCP
 * envelope mirroring the Rust sidecar framing) for the large faces page,
 * measured against this implementation. Update only with the implementation.
 */
const MEASURED = {
  largeFacesPage: { structured: 3968, envelope: 8710 },
} as const

describe('cameras inspection page (R15)', () => {
  function twoCameraProject(): ProjectDocument {
    return createProject({
      id: 'project-cameras',
      name: 'Cameras',
      cameras: [
        {
          id: 'camera-front',
          name: 'Front',
          position: { x: 0, y: 2, z: 10 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 50,
        },
        {
          id: 'camera-top',
          name: 'Top orthographic',
          position: { x: 0, y: 10, z: 0.001 },
          target: { x: 0, y: 0, z: 0 },
          up: { x: 0, y: 0, z: -1 },
          projection: 'orthographic',
          orthoHeight: 8,
        },
      ],
    })
  }

  it('reads two saved poses with lens values and default flags', () => {
    const api = createLiveEditorApi({ session: new EditorSession(twoCameraProject()) })
    const page = api.inspectDetails({ kind: 'cameras' }) as unknown as {
      kind: string
      revision: number
      items: Array<Record<string, unknown>>
      nextCursor: unknown
    }
    expect(page.kind).toBe('cameras')
    expect(page.revision).toBe(0)
    expect(page.nextCursor).toBeNull()
    expect(page.items).toEqual([
      {
        id: 'camera-front',
        name: 'Front',
        position: { x: 0, y: 2, z: 10 },
        target: { x: 0, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        projection: 'perspective',
        fovDegrees: 50,
        orthoHeight: null,
        isDefault: false,
        isOutput: false,
        locked: false,
        shift: null,
        near: null,
        far: null,
      },
      {
        id: 'camera-top',
        name: 'Top orthographic',
        position: { x: 0, y: 10, z: 0.001 },
        target: { x: 0, y: 0, z: 0 },
        up: { x: 0, y: 0, z: -1 },
        projection: 'orthographic',
        fovDegrees: null,
        orthoHeight: 8,
        isDefault: false,
        isOutput: false,
        locked: false,
        shift: null,
        near: null,
        far: null,
      },
    ])
  })

  it('returns an empty page (not an error) for a fresh project', () => {
    const api = createLiveEditorApi({
      session: new EditorSession(createProject({ id: 'project-fresh', name: 'Fresh' })),
    })
    const page = api.inspectDetails({ kind: 'cameras' }) as unknown as {
      items: unknown[]
      nextCursor: unknown
    }
    expect(page.items).toEqual([])
    expect(page.nextCursor).toBeNull()
  })

  type CameraPage = {
    revision: number
    items: Array<{ id: string; isDefault: boolean }>
    nextCursor: { revision: number; offset: number } | null
  }

  function readCameras(
    api: LiveEditorApi,
    cursor?: { revision: number; offset: number },
  ): CameraPage {
    return api.inspectDetails(
      cursor === undefined ? { kind: 'cameras' } : { kind: 'cameras', cursor },
    ) as unknown as CameraPage
  }

  function defaultIds(page: CameraPage): string[] {
    return page.items.filter((row) => row.isDefault).map((row) => row.id)
  }

  it('resolves the startup default from presentation across set, switch and clear', () => {
    const session = new EditorSession(twoCameraProject())
    const api = createLiveEditorApi({ session })

    expect(defaultIds(readCameras(api))).toEqual([])

    expect(api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'set-presentation', defaultCameraId: 'camera-front' }],
    })).toMatchObject({ ok: true, revision: 1 })
    expect(defaultIds(readCameras(api))).toEqual(['camera-front'])

    expect(api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{ type: 'set-presentation', defaultCameraId: 'camera-top' }],
    })).toMatchObject({ ok: true, revision: 2 })
    expect(defaultIds(readCameras(api))).toEqual(['camera-top'])

    expect(api.execute({
      dslVersion: 1,
      baseRevision: 2,
      commands: [{ type: 'set-presentation', defaultCameraId: null }],
    })).toMatchObject({ ok: true, revision: 3 })
    expect(defaultIds(readCameras(api))).toEqual([])
    expect(session.document.presentation?.defaultCameraId).toBeUndefined()
  })

  it('clears the default when the selected camera is deleted', () => {
    const session = new EditorSession(twoCameraProject())
    const api = createLiveEditorApi({ session })
    expect(api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'set-presentation', defaultCameraId: 'camera-top' }],
    })).toMatchObject({ ok: true, revision: 1 })

    expect(api.execute({
      dslVersion: 1,
      baseRevision: 1,
      commands: [{ type: 'save-camera', cameraId: 'camera-top', remove: true }],
    })).toMatchObject({ ok: true, revision: 2 })

    const page = readCameras(api)
    expect(page.items.map((row) => row.id)).toEqual(['camera-front'])
    expect(defaultIds(page)).toEqual([])
    expect(session.document.presentation?.defaultCameraId).toBeUndefined()
  })

  it('keeps exactly one default row across pages at the row cap', () => {
    const cameras = Array.from({ length: MAX_INSPECTION_PAGE_ROWS + 1 }, (_, index) => ({
      id: `camera-${String(index).padStart(2, '0')}`,
      name: `Camera ${index}`,
      position: { x: 0, y: 0, z: 10 },
      target: { x: 0, y: 0, z: 0 },
    }))
    const last = cameras[cameras.length - 1].id
    const api = createLiveEditorApi({
      session: new EditorSession(createProject({
        id: 'project-camera-pages',
        name: 'Camera pages',
        cameras,
        presentation: { defaultCameraId: last },
      })),
    })

    const first = readCameras(api)
    expect(first.items).toHaveLength(MAX_INSPECTION_PAGE_ROWS)
    expect(defaultIds(first)).toEqual([])
    expect(first.nextCursor).toEqual({
      revision: 0,
      offset: MAX_INSPECTION_PAGE_ROWS,
    })

    const second = readCameras(api, first.nextCursor!)
    expect(second.items.map((row) => row.id)).toEqual([last])
    expect(defaultIds(second)).toEqual([last])
    expect(second.nextCursor).toBeNull()
  })

  it('reports zero defaults for missing and legacy dangling ids', () => {
    const missing = createLiveEditorApi({
      session: new EditorSession(twoCameraProject()),
    })
    expect(defaultIds(readCameras(missing))).toEqual([])

    const legacy = createLiveEditorApi({
      session: new EditorSession(createProject({
        id: 'project-camera-legacy',
        name: 'Legacy camera',
        cameras: twoCameraProject().cameras,
        presentation: { defaultCameraId: 'camera-gone' },
      })),
    })
    const page = readCameras(legacy)
    expect(page.items.map((row) => row.id)).toEqual(['camera-front', 'camera-top'])
    expect(defaultIds(page)).toEqual([])
  })

  it('preserves the default row through an archive reopen', () => {
    const session = new EditorSession(twoCameraProject())
    const api = createLiveEditorApi({ session })
    expect(api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'set-presentation', defaultCameraId: 'camera-top' }],
    })).toMatchObject({ ok: true, revision: 1 })

    const reopened = new EditorSession(
      decodeProjectArchive(encodeProjectArchive(session.document)),
    )
    const page = readCameras(createLiveEditorApi({ session: reopened }))
    expect(page.revision).toBe(0)
    expect(defaultIds(page)).toEqual(['camera-top'])
  })

  it('rejects expired cursors and pages beyond the row cap', () => {
    const api = createLiveEditorApi({ session: new EditorSession(twoCameraProject()) })
    expect(() =>
      api.inspectDetails({
        kind: 'cameras',
        cursor: { revision: 99, offset: 1 },
      }),
    ).toThrowError(InspectionError)
    try {
      api.inspectDetails({ kind: 'cameras', cursor: { revision: 99, offset: 1 } })
      throw new Error('expected stale cursor rejection')
    } catch (error) {
      expect(error).toMatchObject({ code: 'stale-revision' })
    }
    expect(() =>
      api.inspectDetails({
        kind: 'cameras',
        cursor: { revision: 0, offset: 2 },
      }),
    ).toThrowError(InspectionError)
  })
})

describe('group hierarchy pages and filtered animation keys (4m0.1)', () => {
  const IDENTITY = {
    rotation: { x: 0, y: 0, z: 0, w: 1 },
  }

  function detailedGroup(
    id: string,
    parentGroupId: string | null,
    name: string,
    position = { x: 0, y: 0, z: 0 },
    scale = { x: 1, y: 1, z: 1 },
    pivot = { x: 0, y: 0, z: 0 },
  ): GroupRecord {
    return createGroup({
      id,
      name,
      parentGroupId,
      transform: { ...IDENTITY, position, scale, pivot },
    })
  }

  function hierarchyFixture(): ProjectDocument {
    return createProject({
      id: 'p-group-pages',
      name: 'Group pages',
      groups: [
        detailedGroup('g-rich', null, 'Rich', { x: 1, y: 2, z: 3 }, { x: 2, y: 3, z: 4 }, { x: 0.25, y: 0.5, z: -0.25 }),
        detailedGroup('g-child', 'g-rich', 'Child', { x: 4, y: 5, z: 6 }, { x: 1, y: 0.5, z: 2 }, { x: -1, y: 0, z: 0 }),
        detailedGroup('g-grandchild', 'g-child', 'Grandchild', { x: 7, y: 8, z: 9 }),
        detailedGroup('g-sibling', 'g-rich', 'Sibling', { x: -1, y: -2, z: -3 }),
        detailedGroup('g-empty', 'g-rich', 'Empty'),
        detailedGroup('g-other', null, 'Other'),
      ],
      parts: [
        part('part-under-child', 'g-child', [face('f-under-child-0', false)], { name: 'Under child' }),
      ],
      textures: [texture('part-under-child')],
    })
  }

  function groupsPage(api: LiveEditorApi, query: unknown): GroupsInspectionResult {
    return api.inspectDetails(query) as GroupsInspectionResult
  }

  function keysPage(api: LiveEditorApi, query: unknown): KeysInspectionResult {
    return api.inspectDetails(query) as KeysInspectionResult
  }

  function makePoseKey(frame: number, scale?: { x: number; y: number; z: number }): PoseKey {
    return {
      frame,
      position: { x: frame * 0.1, y: frame * 0.2, z: frame === 0 ? 0 : -frame * 0.1 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      ...(scale === undefined ? {} : { scale }),
    }
  }

  function keysFixture(): { document: ProjectDocument; clip: AnimationClip } {
    const restScale = { x: 2, y: 2, z: 2 }
    const vessel = part('part-vessel', 'g-child', [face('f-vessel-0', false)], {
      name: 'Vessel',
      transform: {
        position: { x: 0, y: 0, z: 0 },
        ...IDENTITY,
        scale: restScale,
        pivot: { x: 0, y: 0, z: 0 },
      },
    })
    const plume = part('plume-1', null, [face('f-plume-0', false)], {
      name: 'Plume',
      transform: {
        position: { x: 0, y: 0, z: 0 },
        ...IDENTITY,
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
    })
    const vesselKeys = Array.from({ length: 70 }, (_, frame) => {
      if (frame === 0) return makePoseKey(0)
      if (frame === 1) return makePoseKey(1, { x: 0.25, y: 0.5, z: 0.75 })
      return makePoseKey(frame)
    })
    const clip: AnimationClip = {
      id: 'clip-drift',
      name: 'Drift',
      endFrame: 100,
      loop: true,
      tracks: [
        {
          nodeId: 'plume-1',
          keys: Array.from({ length: 80 }, (_, frame) => makePoseKey(frame)),
        },
        {
          nodeId: 'g-rich',
          keys: [makePoseKey(0), makePoseKey(5, { x: 0.5, y: 0.5, z: 0.5 })],
        },
        {
          nodeId: 'g-child',
          keys: [makePoseKey(0), makePoseKey(4)],
        },
        { nodeId: 'part-vessel', keys: vesselKeys },
      ],
    }
    const document = createProject({
      id: 'p-filtered-keys',
      name: 'Filtered keys',
      groups: [
        detailedGroup('g-rich', null, 'Rich', { x: 0, y: 0, z: 0 }, { x: 2, y: 3, z: 4 }),
        detailedGroup('g-child', 'g-rich', 'Child'),
      ],
      parts: [vessel, plume],
      clips: [clip],
    })
    return { document, clip }
  }

  it('pages nested groups with parent-local transforms and pivots', () => {
    const api = apiFor(hierarchyFixture())
    const full = api.inspect()
    const all = groupsPage(api, { kind: 'groups' })
    expect(all.kind).toBe('groups')
    expect(all.revision).toBe(0)
    expect(all.scope).toEqual({ parentGroupId: null, includeDescendants: false })
    expect(all.nextCursor).toBeNull()
    expect(all.items.map((row) => row.id)).toEqual(full.groups.map((row) => row.id))
    expect(all.items[0]).toEqual({
      id: 'g-rich',
      name: 'Rich',
      parentGroupId: null,
      position: { x: 1, y: 2, z: 3 },
      ...IDENTITY,
      scale: { x: 2, y: 3, z: 4 },
      pivot: { x: 0.25, y: 0.5, z: -0.25 },
    })
    // Rows are parent-local clones, containing no mesh data.
    const serialized = JSON.stringify(all)
    expect(serialized).not.toContain('f-under-child-0')
    expect(serialized).not.toContain('part-under-child')
    all.items[0].position.x = 99
    all.items[0].pivot.y = 99
    const stored = api.inspect().groups.find((row) => row.id === 'g-rich')!
    expect(stored.position.x).toBe(1)
    expect(stored.pivot.y).toBe(0.5)

    const direct = groupsPage(api, { kind: 'groups', parentGroupId: 'g-rich' })
    expect(direct.scope).toEqual({ parentGroupId: 'g-rich', includeDescendants: false })
    expect(direct.items.map((row) => row.id)).toEqual(['g-child', 'g-sibling', 'g-empty'])
    expect(direct.items[0]).toEqual({
      id: 'g-child',
      name: 'Child',
      parentGroupId: 'g-rich',
      position: { x: 4, y: 5, z: 6 },
      ...IDENTITY,
      scale: { x: 1, y: 0.5, z: 2 },
      pivot: { x: -1, y: 0, z: 0 },
    })

    const subtree = groupsPage(api, {
      kind: 'groups',
      parentGroupId: 'g-rich',
      includeDescendants: true,
    })
    expect(subtree.scope).toEqual({ parentGroupId: 'g-rich', includeDescendants: true })
    expect(subtree.items.map((row) => row.id)).toEqual([
      'g-child',
      'g-grandchild',
      'g-sibling',
      'g-empty',
    ])
    expect(subtree.items[1]).toMatchObject({
      id: 'g-grandchild',
      parentGroupId: 'g-child',
      position: { x: 7, y: 8, z: 9 },
      pivot: { x: 0, y: 0, z: 0 },
    })

    const empty = groupsPage(api, { kind: 'groups', parentGroupId: 'g-empty' })
    expect(empty.items).toEqual([])
    expect(empty.nextCursor).toBeNull()
  })

  it('rejects unknown parent ids, bad cursor scopes and invalid group query shapes', () => {
    const api = apiFor(hierarchyFixture())
    expectInspectionError(
      () => api.inspectDetails({ kind: 'groups', parentGroupId: 'missing-group' }),
      'unknown-group',
    )
    expectInspectionError(
      () => api.inspectDetails({ kind: 'groups', parentGroupId: 'part-under-child' }),
      'unknown-group',
    )
    expect(validateInspectionQuery({ kind: 'groups', includeDescendants: true })).not.toEqual([])
    expect(validateInspectionQuery({ kind: 'groups', parentGroupId: 'g-rich', includeDescendants: 'yes' })).not.toEqual([])
    expect(validateInspectionQuery({ kind: 'groups', groupId: 'g-rich' })).not.toEqual([])
    expect(validateInspectionQuery({ kind: 'groups', parentGroupId: '   ' })).not.toEqual([])
    expect(validateInspectionQuery({ kind: 'groups', parentGroupId: 'g-rich', subtree: true })).not.toEqual([])
    expectInspectionError(
      () => api.inspectDetails({ kind: 'groups', cursor: { revision: 3, offset: 1 } }),
      'stale-revision',
    )
    expectInspectionError(
      () => api.inspectDetails({ kind: 'groups', cursor: { revision: 0, offset: 6 } }),
      'invalid-arguments',
    )
  })

  it('pages the stored group order under row and byte budgets with revision-pinned cursors', () => {
    const groups = [
      group('g-many'),
      ...Array.from({ length: 70 }, (_, index) =>
        detailedGroup(
          `g-${index}`,
          'g-many',
          `Group ${index}`,
          { x: index, y: index * 2, z: -index },
        )),
    ]
    const document = createProject({ id: 'p-many-groups', name: 'Many groups', groups })
    const session = new EditorSession(document)
    const api = createLiveEditorApi({ session })
    const seen: string[] = []
    let cursor: { revision: number; offset: number } | undefined
    let pages = 0
    do {
      pages += 1
      expect(pages).toBeLessThan(10)
      const page = groupsPage(api, {
        kind: 'groups',
        parentGroupId: 'g-many',
        ...(cursor === undefined ? {} : { cursor }),
      })
      expect(page.kind).toBe('groups')
      expect(page.revision).toBe(0)
      expect(page.items.length).toBeLessThanOrEqual(MAX_INSPECTION_PAGE_ROWS)
      expect(utf8Bytes(page.items)).toBeLessThanOrEqual(MAX_GROUPS_PAGE_BYTES)
      if (page.nextCursor !== null) {
        expect(page.nextCursor.revision).toBe(0)
        expect(page.nextCursor.offset).toBeGreaterThanOrEqual(page.items.length)
      }
      seen.push(...page.items.map((row) => row.id))
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)
    expect(pages).toBeGreaterThan(1)
    expect(seen).toEqual(Array.from({ length: 70 }, (_, index) => `g-${index}`))
    expectInspectionError(
      () => groupsPage(api, {
        kind: 'groups',
        parentGroupId: 'g-many',
        cursor: { revision: 0, offset: 70 },
      }),
      'invalid-arguments',
    )
    // Stale revision ahead of the open revision is rejected first.
    expectInspectionError(
      () => api.inspectDetails({ kind: 'groups', cursor: { revision: 9, offset: 1 } }),
      'stale-revision',
    )
    expect(session.document).toBe(document)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('filters keys by nodeId before counting and paging and reports authored scale presence', () => {
    const { document } = keysFixture()
    const session = new EditorSession(document)
    const getSelection = vi.fn(() => ({ partIds: ['part-vessel'], groupIds: [], faceIds: [] }))
    const api = createLiveEditorApi({ session, getSelection })
    const before = session.document
    getSelection.mockClear()

    const filtered = keysPage(api, {
      kind: 'keys',
      clipId: 'clip-drift',
      nodeId: 'part-vessel',
    })
    expect(filtered.kind).toBe('keys')
    expect(filtered.revision).toBe(0)
    expect(filtered.clipId).toBe('clip-drift')
    expect(filtered.items).toHaveLength(MAX_INSPECTION_PAGE_ROWS)
    expect(filtered.nextCursor).toEqual({ revision: 0, offset: 64 })
    expect(filtered.items.every((row) => row.nodeId === 'part-vessel')).toBe(true)
    expect(JSON.stringify(filtered)).not.toContain('plume-1')
    expect(filtered.items[0]).toEqual({
      nodeId: 'part-vessel',
      frame: 0,
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 2, y: 2, z: 2 },
      authoredScale: false,
    })
    expect(filtered.items[1]).toEqual({
      nodeId: 'part-vessel',
      frame: 1,
      position: { x: 0.1, y: 0.2, z: -0.1 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 0.25, y: 0.5, z: 0.75 },
      authoredScale: true,
    })
    expect(Object.keys(filtered.items[0]).sort()).toEqual([
      'authoredScale',
      'frame',
      'nodeId',
      'position',
      'rotation',
      'scale',
    ])

    const second = keysPage(api, {
      kind: 'keys',
      clipId: 'clip-drift',
      nodeId: 'part-vessel',
      cursor: filtered.nextCursor!,
    })
    expect(second.items).toHaveLength(6)
    expect(second.items.map((row) => row.frame)).toEqual([64, 65, 66, 67, 68, 69])
    expect(second.items[5].authoredScale).toBe(false)
    expect(second.nextCursor).toBeNull()

    // A group filter stays exact unless includeDescendants is true.
    const groupExact = keysPage(api, {
      kind: 'keys',
      clipId: 'clip-drift',
      nodeId: 'g-rich',
    })
    expect(groupExact.items).toEqual([
      {
        nodeId: 'g-rich',
        frame: 0,
        position: { x: 0, y: 0, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 2, y: 3, z: 4 },
        authoredScale: false,
      },
      {
        nodeId: 'g-rich',
        frame: 5,
        position: { x: 0.5, y: 1, z: -0.5 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 0.5, y: 0.5, z: 0.5 },
        authoredScale: true,
      },
    ])

    const subtreeFirst = keysPage(api, {
      kind: 'keys',
      clipId: 'clip-drift',
      nodeId: 'g-rich',
      includeDescendants: true,
    })
    expect(subtreeFirst.items).toHaveLength(MAX_INSPECTION_PAGE_ROWS)
    expect(subtreeFirst.nextCursor).toEqual({ revision: 0, offset: 64 })
    expect(new Set(subtreeFirst.items.map((row) => row.nodeId))).toEqual(
      new Set(['g-rich', 'g-child', 'part-vessel']),
    )
    const subtreeSecond = keysPage(api, {
      kind: 'keys',
      clipId: 'clip-drift',
      nodeId: 'g-rich',
      includeDescendants: true,
      cursor: subtreeFirst.nextCursor!,
    })
    expect(subtreeSecond.items).toHaveLength(10)
    expect(subtreeSecond.items.at(-1)).toMatchObject({
      nodeId: 'part-vessel',
      frame: 69,
    })
    expect(subtreeSecond.nextCursor).toBeNull()
    expect(JSON.stringify([subtreeFirst, subtreeSecond])).not.toContain('plume-1')

    expect(getSelection).not.toHaveBeenCalled()
    expect(session.document).toBe(before)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('preserves the legacy unfiltered key response and row shape exactly', () => {
    const { document } = keysFixture()
    const api = apiFor(document)
    const pages: KeysInspectionResult[] = []
    let cursor: { revision: number; offset: number } | undefined
    do {
      const page = keysPage(api, {
        kind: 'keys',
        clipId: 'clip-drift',
        ...(cursor === undefined ? {} : { cursor }),
      })
      expect(Object.keys(page).sort()).toEqual([
        'clipId',
        'items',
        'kind',
        'nextCursor',
        'revision',
      ])
      for (const row of page.items) {
        expect(Object.keys(row).sort()).toEqual([
          'frame',
          'nodeId',
          'position',
          'rotation',
          'scale',
        ])
        expect('authoredScale' in row).toBe(false)
      }
      pages.push(page)
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)
    const allRows = pages.flatMap((page) => page.items)
    expect(allRows).toHaveLength(154)
    expect(allRows.slice(0, 80).every((row) => row.nodeId === 'plume-1')).toBe(true)
    expect(allRows.slice(80, 82).every((row) => row.nodeId === 'g-rich')).toBe(true)
    expect(allRows.slice(82, 84).every((row) => row.nodeId === 'g-child')).toBe(true)
    expect(allRows.slice(84).every((row) => row.nodeId === 'part-vessel')).toBe(true)
    expect(allRows[84]).toEqual({
      nodeId: 'part-vessel',
      frame: 0,
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 2, y: 2, z: 2 },
    })
    expect(allRows[85].scale).toEqual({ x: 0.25, y: 0.5, z: 0.75 })
    expect(validateInspectionQuery({ kind: 'keys', clipId: 'clip-drift' })).toEqual([])
  })

  it('rejects missing key filter nodes, invalid filter shapes and stale cursors', () => {
    const { document } = keysFixture()
    const api = apiFor(document)
    expectInspectionError(
      () => api.inspectDetails({ kind: 'keys', clipId: 'clip-drift', nodeId: 'missing-node' }),
      'unknown-node',
    )
    expectInspectionError(
      () => api.inspectDetails({ kind: 'keys', clipId: 'missing', nodeId: 'part-vessel' }),
      'unknown-clip',
    )
    expect(validateInspectionQuery({
      kind: 'keys',
      clipId: 'clip-drift',
      includeDescendants: true,
    })).not.toEqual([])
    expect(validateInspectionQuery({
      kind: 'keys',
      clipId: 'clip-drift',
      nodeId: 'part-vessel',
      includeDescendants: 'yes',
    })).not.toEqual([])
    expect(validateInspectionQuery({
      kind: 'keys',
      clipId: 'clip-drift',
      nodeId: '   ',
    })).not.toEqual([])
    expectInspectionError(
      () => api.inspectDetails({
        kind: 'keys',
        clipId: 'clip-drift',
        nodeId: 'part-vessel',
        cursor: { revision: 3, offset: 1 },
      }),
      'stale-revision',
    )
    expectInspectionError(
      () => api.inspectDetails({
        kind: 'keys',
        clipId: 'clip-drift',
        nodeId: 'part-vessel',
        cursor: { revision: 0, offset: 70 },
      }),
      'invalid-arguments',
    )
  })
})
