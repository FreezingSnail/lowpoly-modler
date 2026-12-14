import { describe, expect, it } from 'vitest'

import {
  createGroup,
  createPart,
  createProject,
  resolveEmissive,
  resolveFaceAppearanceColor,
  resolveUnlit,
  type Face,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type Transform,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState, type PartViewState } from '../editor/editability'
import { createPrimitivePart } from '../editor/primitives'
import { allocateUv, paintSlotLocation, PAINT_SLOT_SIZE } from '../paint/allocateUv'
import {
  InspectionError,
  MAX_SIMPLIFY_PREVIEW_PARTS,
  validateEditBatch,
  validateInspectionQuery,
  type GeometryInspectionResult,
  type SimplifyPreviewResult,
} from './editDsl'
import { createLiveEditorApi, type LiveEditorApi } from './liveEditorApi'

const IDENTITY_ROTATION = { x: 0, y: 0, z: 0, w: 1 }
const NEUTRAL: Rgba = [200, 200, 200, 255]
const INK: Rgba = [210, 40, 30, 255]
const OTHER: Rgba = [30, 40, 210, 255]

function solidFace(
  id: string,
  vertexIds: string[],
  color: Rgba = NEUTRAL,
  extra: Partial<Face> = {},
): Face {
  return {
    id,
    vertexIds,
    baseColor: [...color] as Rgba,
    textureId: null,
    slot: null,
    uvs: null,
    ...extra,
  } as Face
}

function transformAt(
  position: Transform['position'] = { x: 0, y: 0, z: 0 },
  scale: Transform['scale'] = { x: 1, y: 1, z: 1 },
): Transform {
  return { position, rotation: IDENTITY_ROTATION, scale, pivot: { x: 0, y: 0, z: 0 } }
}

/** Two coplanar quads sharing seam `v1-v2`: 2p/4t/6v/6e -> 1p/2t/4v/4e when simplified. */
function splitRect(
  id: string,
  parentGroupId: string | null = null,
  options: {
    colors?: [Rgba, Rgba]
    materialIds?: [string | null, string | null]
    faceExtras?: [Partial<Face>, Partial<Face>]
  } = {},
): PartRecord {
  const [lc, rc] = options.colors ?? [NEUTRAL, NEUTRAL]
  const [lm, rm] = options.materialIds ?? [null, null]
  const [le, re] = options.faceExtras ?? [{}, {}]
  const faces: Face[] = [
    solidFace(`${id}-left`, [`${id}-v0`, `${id}-v1`, `${id}-v2`, `${id}-v3`], lc, le),
    solidFace(`${id}-right`, [`${id}-v1`, `${id}-v4`, `${id}-v5`, `${id}-v2`], rc, re),
  ]
  if (lm !== null) faces[0] = { ...faces[0], materialId: lm } as Face
  if (rm !== null) faces[1] = { ...faces[1], materialId: rm } as Face
  return createPart({
    id,
    name: id,
    parentGroupId,
    mesh: {
      vertices: [
        { id: `${id}-v0`, position: { x: 0, y: 0, z: 0 } },
        { id: `${id}-v1`, position: { x: 1, y: 0, z: 0 } },
        { id: `${id}-v2`, position: { x: 1, y: 1, z: 0 } },
        { id: `${id}-v3`, position: { x: 0, y: 1, z: 0 } },
        { id: `${id}-v4`, position: { x: 2, y: 0, z: 0 } },
        { id: `${id}-v5`, position: { x: 2, y: 1, z: 0 } },
      ],
      faces,
    },
  })
}

/** Three coplanar quads in a row: 3p/6t -> 1p/2t. */
function stripPart(id: string, parentGroupId: string | null = null): PartRecord {
  const vertices: PartRecord['mesh']['vertices'] = []
  for (let y = 0; y <= 1; y += 1) {
    for (let x = 0; x <= 3; x += 1) {
      vertices.push({ id: `${id}-v-${x}-${y}`, position: { x, y, z: 0 } })
    }
  }
  const faces: Face[] = []
  for (let x = 0; x < 3; x += 1) {
    faces.push(
      solidFace(`${id}-f${x}`, [
        `${id}-v-${x}-0`,
        `${id}-v-${x + 1}-0`,
        `${id}-v-${x + 1}-1`,
        `${id}-v-${x}-1`,
      ]),
    )
  }
  return createPart({ id, name: id, parentGroupId, mesh: { vertices, faces } })
}

/** Closed unit box (no coplanar seams): unchanged by simplifyModel. */
function boxPart(id: string, parentGroupId: string | null = null, center = { x: 0, y: 0, z: 0 }, size = 1): PartRecord {
  const verts: Array<[number, number, number]> = [
    [-.5,-.5,-.5],[.5,-.5,-.5],[.5,-.5,.5],[-.5,-.5,.5],[-.5,.5,-.5],[.5,.5,-.5],[.5,.5,.5],[-.5,.5,.5],
  ]
  const loops = [[0,3,2,1],[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7]]
  return createPart({
    id,
    name: id,
    parentGroupId,
    transform: transformAt(center, { x: size, y: size, z: size }),
    mesh: {
      vertices: verts.map((p, i) => ({ id: `${id}-v${i}`, position: { x: p[0], y: p[1], z: p[2] } })),
      faces: loops.map((loop, i) => solidFace(`${id}-f${i}`, loop.map((v) => `${id}-v${v}`))),
    },
  })
}

function triPart(id: string, x: number): PartRecord {
  return createPart({
    id,
    name: id,
    transform: transformAt({ x, y: 0, z: 0 }),
    mesh: {
      vertices: [
        { id: `${id}-v0`, position: { x: 0, y: 0, z: 0 } },
        { id: `${id}-v1`, position: { x: 1, y: 0, z: 0 } },
        { id: `${id}-v2`, position: { x: 0, y: 1, z: 0 } },
      ],
      faces: [solidFace(`${id}-f0`, [`${id}-v0`, `${id}-v1`, `${id}-v2`])],
    },
  })
}

function group(id: string, parentGroupId: string | null = null): GroupRecord {
  return createGroup({ id, name: id, parentGroupId })
}

interface Harness {
  api: LiveEditorApi
  session: EditorSession
  view: { hidden: string[]; locked: string[] }
}

function apiFor(document: ProjectDocument): Harness {
  const session = new EditorSession(document)
  const view = { hidden: [] as string[], locked: [] as string[] }
  const api = createLiveEditorApi({
    session,
    getPartViewState: (): PartViewState =>
      createPartViewState({ hiddenPartIds: view.hidden, lockedPartIds: view.locked }),
  })
  return { api, session, view }
}

function preview(api: LiveEditorApi, query: Record<string, unknown>): SimplifyPreviewResult {
  return api.inspectDetails({ kind: 'simplify-preview', ...query }) as SimplifyPreviewResult
}

function allRows(api: LiveEditorApi, query: Record<string, unknown>): SimplifyPreviewResult['rows'] {
  const rows: SimplifyPreviewResult['rows'] = []
  let cursor: { revision: number; offset: number } | undefined
  let guard = 0
  do {
    const page = preview(api, { ...query, ...(cursor ? { cursor } : {}) })
    rows.push(...page.rows)
    cursor = page.nextCursor ?? undefined
    guard += 1
    if (guard > 500) throw new Error('paging did not terminate')
  } while (cursor !== undefined)
  return rows
}

function applySimplify(
  api: LiveEditorApi,
  baseRevision: number,
  command: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  return api.execute({
    dslVersion: 1,
    baseRevision,
    ...extra,
    commands: [{ type: 'simplify-parts', previewRevision: baseRevision, ...command }],
  })
}

function partOf(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (!part) throw new Error(`missing part ${partId}`)
  return part
}

function countsOf(part: PartRecord) {
  return {
    polygons: part.mesh.faces.length,
    triangles: part.mesh.faces.reduce((sum, f) => sum + Math.max(0, f.vertexIds.length - 2), 0),
    vertices: part.mesh.vertices.length,
  }
}

function expectInspectionError(fn: () => unknown, code: string): void {
  let caught: unknown
  try { fn() } catch (error) { caught = error }
  expect(caught).toBeInstanceOf(InspectionError)
  expect((caught as InspectionError).code).toBe(code)
}

function mappedFaceOf(part: PartRecord, faceId: string) {
  const face = part.mesh.faces.find((candidate) => candidate.id === faceId)
  if (!face || face.textureId === null) throw new Error(`missing mapped face ${faceId}`)
  return face
}

function fillSlot(
  document: ProjectDocument,
  face: ReturnType<typeof mappedFaceOf>,
  color: Rgba,
): ProjectDocument {
  const texture = document.textures.find((candidate) => candidate.id === face.textureId)!
  const location = paintSlotLocation(face.slot, texture.width, texture.height)
  const pixels = texture.pixels.slice()
  for (let y = location.y; y < location.y + PAINT_SLOT_SIZE; y += 1) {
    for (let x = location.x; x < location.x + PAINT_SLOT_SIZE; x += 1) {
      pixels.set(color, (y * texture.width + x) * 4)
    }
  }
  return {
    ...document,
    textures: document.textures.map((candidate) =>
      candidate.id === texture.id ? { ...candidate, pixels } : candidate,
    ),
  }
}

function slotHasColor(document: ProjectDocument, face: ReturnType<typeof mappedFaceOf>, color: Rgba): boolean {
  const texture = document.textures.find((candidate) => candidate.id === face.textureId)!
  const location = paintSlotLocation(face.slot, texture.width, texture.height)
  for (let y = location.y; y < location.y + PAINT_SLOT_SIZE; y += 1) {
    for (let x = location.x; x < location.x + PAINT_SLOT_SIZE; x += 1) {
      const offset = (y * texture.width + x) * 4
      if (
        texture.pixels[offset] === color[0] &&
        texture.pixels[offset + 1] === color[1] &&
        texture.pixels[offset + 2] === color[2] &&
        texture.pixels[offset + 3] === color[3]
      ) {
        return true
      }
    }
  }
  return false
}

describe('simplify preview (read-only)', () => {
  it('reports per-part before/after counts in document order and mutates nothing', () => {
    const document = createProject({
      id: 'p-preview',
      name: 'Preview',
      groups: [group('g1')],
      parts: [stripPart('strip', 'g1'), boxPart('box', 'g1'), splitRect('rect', 'g1')],
    })
    const { api, session } = apiFor(document)
    const beforeDoc = session.document
    const revision = session.revision

    const result = preview(api, {})

    expect(result.kind).toBe('simplify-preview')
    expect(result.revision).toBe(revision)
    expect(result.scope).toEqual({ groupId: null, partId: null, includeDescendants: false })
    expect(result.rows.map((row) => row.partId)).toEqual(['strip', 'box', 'rect'])
    const [strip, box, rect] = result.rows
    expect(strip).toMatchObject({
      status: 'simplifiable',
      before: { polygons: 3, triangles: 6 },
      after: { polygons: 1, triangles: 2 },
      savedTriangles: 4,
    })
    expect(box.status).toBe('unchanged')
    expect(box.before).toEqual(box.after)
    expect(box.savedTriangles).toBe(0)
    expect(rect).toMatchObject({
      status: 'simplifiable',
      before: { polygons: 2, triangles: 4, vertices: 6, uniqueEdges: 7 },
      after: { polygons: 1, triangles: 2, vertices: 4, uniqueEdges: 4 },
      savedTriangles: 2,
    })
    // Totals are over non-skipped parts; here every part is non-skipped.
    expect(result.totals).toEqual({
      beforeTriangles: 6 + 12 + 4,
      afterTriangles: 2 + 12 + 2,
      savedTriangles: 6,
      simplifiableCount: 2,
      skippedCount: 0,
      unchangedCount: 1,
    })
    expect(result.nextCursor).toBeNull()
    // Zero mutation: same document object, revision, and no undo step.
    expect(session.document).toBe(beforeDoc)
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(false)
  })

  it('respects .2 scope semantics (group direct children, descendants, part) and unknown codes', () => {
    const document = createProject({
      id: 'p-scope',
      name: 'Scope',
      groups: [group('outer'), group('inner', 'outer')],
      parts: [
        splitRect('outer-part', 'outer'),
        splitRect('inner-part', 'inner'),
        splitRect('loose', null),
      ],
    })
    const { api } = apiFor(document)

    expect(preview(api, { groupId: 'outer' }).rows.map((r) => r.partId)).toEqual(['outer-part'])
    expect(
      preview(api, { groupId: 'outer', includeDescendants: true }).rows.map((r) => r.partId),
    ).toEqual(['outer-part', 'inner-part'])
    const one = preview(api, { partId: 'loose' })
    expect(one.rows.map((r) => r.partId)).toEqual(['loose'])
    expect(one.scope).toEqual({ groupId: null, partId: 'loose', includeDescendants: false })

    expectInspectionError(() => preview(api, { groupId: 'nope' }), 'unknown-group')
    expectInspectionError(() => preview(api, { partId: 'nope' }), 'unknown-part')
    expectInspectionError(() => preview(api, { partId: 'outer' }), 'unknown-part')
    expectInspectionError(() => preview(api, { groupId: 'outer-part' }), 'unknown-group')
    expect(validateInspectionQuery({ kind: 'simplify-preview', groupId: 'g', partId: 'p' }).length).toBeGreaterThan(0)
    expect(validateInspectionQuery({ kind: 'simplify-preview', includeDescendants: true }).length).toBeGreaterThan(0)
    expect(validateInspectionQuery({ kind: 'simplify-preview', rankBy: 'triangles' }).length).toBeGreaterThan(0)
  })

  it('pages rows with a revision-pinned cursor while totals stay full-scope', () => {
    const parts: PartRecord[] = []
    for (let i = 0; i < 130; i += 1) parts.push(i % 2 === 0 ? splitRect(`p${i}`) : triPart(`p${i}`, i * 10))
    const document = createProject({ id: 'p-page', name: 'Page', parts })
    const { api, session } = apiFor(document)
    const revision = session.revision

    const first = preview(api, {})
    expect(first.rows.length).toBeGreaterThan(0)
    expect(first.rows.length).toBeLessThanOrEqual(64)
    expect(JSON.stringify(first.rows).length).toBeLessThanOrEqual(4000 + 512)
    expect(first.nextCursor).not.toBeNull()
    expect(first.totals.simplifiableCount + first.totals.unchangedCount).toBe(130)

    const rows = allRows(api, {})
    expect(rows).toHaveLength(130)
    expect(rows.map((r) => r.partId)).toEqual(parts.map((p) => p.id))

    // Stale cursor (other revision) and out-of-range offset reject like other paged queries.
    expectInspectionError(
      () => preview(api, { cursor: { revision: revision + 1, offset: 1 } }),
      'stale-revision',
    )
    expectInspectionError(
      () => preview(api, { cursor: { revision, offset: 130 } }),
      'invalid-arguments',
    )
  })

  it('rejects scopes over MAX_SIMPLIFY_PREVIEW_PARTS with a distinct typed error', () => {
    expect(MAX_SIMPLIFY_PREVIEW_PARTS).toBe(512)
    const parts: PartRecord[] = []
    for (let i = 0; i <= MAX_SIMPLIFY_PREVIEW_PARTS; i += 1) parts.push(triPart(`t${i}`, i * 3))
    const { api } = apiFor(createProject({ id: 'p-cap', name: 'Cap', parts }))
    expectInspectionError(() => preview(api, {}), 'simplify-scope-too-large')
  })

  it('empty scope previews zeros and applies as a no-op', () => {
    const document = createProject({
      id: 'p-empty',
      name: 'Empty',
      groups: [group('empty-group')],
      parts: [boxPart('box')],
    })
    const { api, session } = apiFor(document)
    const result = preview(api, { groupId: 'empty-group' })
    expect(result.rows).toEqual([])
    expect(result.totals).toEqual({
      beforeTriangles: 0,
      afterTriangles: 0,
      savedTriangles: 0,
      simplifiableCount: 0,
      skippedCount: 0,
      unchangedCount: 0,
    })
    const applied = applySimplify(api, session.revision, { groupId: 'empty-group' })
    expect(applied.ok).toBe(true)
    if (applied.ok) expect(applied.affected).toEqual({ partIds: [], faceIds: [] })
  })
})

describe('simplify apply (simplify-parts)', () => {
  it('predicted == actual: preview totals match geometry query and per-part counts after apply', () => {
    const document = createProject({
      id: 'p-actual',
      name: 'Actual',
      groups: [group('g1')],
      parts: [stripPart('strip', 'g1'), boxPart('box', 'g1'), splitRect('rect', 'g1')],
    })
    const { api, session } = apiFor(document)
    const rev = session.revision
    const before = preview(api, { groupId: 'g1' })
    expect(before.totals.savedTriangles).toBeGreaterThan(0)

    const applied = applySimplify(api, rev, { groupId: 'g1' }, { includeCompactResult: true })
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    expect(applied.affected.partIds).toEqual(['strip', 'rect'])
    // Compact face delta is negative and reconciles with preview polygon savings.
    expect(applied.compact?.faceDelta).toBe(-3)
    expect(applied.compact?.removed.faceCount).toBe(3)
    expect(applied.compact?.added.faceCount).toBe(0)

    const geometry = api.inspectDetails({ kind: 'geometry', groupId: 'g1' }) as GeometryInspectionResult
    expect(geometry.totals.triangleCount).toBe(before.totals.afterTriangles)
    // Geometry pages parts/groups in parallel; collect every part row.
    const geoRows: GeometryInspectionResult['parts'] = []
    let geoCursor = geometry.nextCursor ?? undefined
    geoRows.push(...geometry.parts)
    while (geoCursor !== null && geoCursor !== undefined) {
      const page = api.inspectDetails({
        kind: 'geometry',
        groupId: 'g1',
        cursor: geoCursor,
      }) as GeometryInspectionResult
      geoRows.push(...page.parts)
      geoCursor = page.nextCursor ?? undefined
    }
    for (const row of before.rows) {
      const geoRow = geoRows.find((candidate) => candidate.partId === row.partId)!
      expect(geoRow.polygonCount).toBe(row.after!.polygons)
      expect(geoRow.triangleCount).toBe(row.after!.triangles)
      expect(geoRow.vertexCount).toBe(row.after!.vertices)
      expect(geoRow.uniqueEdgeCount).toBe(row.after!.uniqueEdges)
    }
    // Part identity, name, parent and transform preserved.
    const strip = partOf(session.document, 'strip')
    expect(strip.name).toBe('strip')
    expect(strip.parentGroupId).toBe('g1')
    expect(countsOf(strip)).toEqual({ polygons: 1, triangles: 2, vertices: 4 })
  })

  it('demo: two calls on a sphere-32 + box group fixture, then one Undo restores', () => {
    const sphere = createPrimitivePart({ id: 'ball', name: 'Ball', kind: 'sphere', segments: 32 })
    const document = createProject({
      id: 'p-demo',
      name: 'Demo',
      groups: [group('g1')],
      parts: [sphere, stripPart('strip', 'g1'), boxPart('box', 'g1')],
    })
    const { api, session } = apiFor(document)
    const originalParts = structuredClone(session.document.parts)

    const first = preview(api, { groupId: 'g1' })
    expect(first.totals.savedTriangles).toBeGreaterThan(0)
    expect(first.rows.find((r) => r.partId === 'strip')?.status).toBe('simplifiable')

    const rev = session.revision
    const applied = api.execute({
      dslVersion: 1,
      baseRevision: rev,
      commands: [
        { type: 'simplify-parts', groupId: 'g1', previewRevision: first.revision },
      ],
    })
    expect(applied.ok).toBe(true)
    expect(partOf(session.document, 'strip').mesh.faces).toHaveLength(1)
    // Sphere and box preserved exactly (unchanged rows are untouched).
    expect(partOf(session.document, 'ball').mesh.faces).toHaveLength(sphere.mesh.faces.length)

    expect(session.undo()).toBe(true)
    expect(session.document.parts).toEqual(originalParts)
    expect(session.redo()).toBe(true)
    expect(partOf(session.document, 'strip').mesh.faces).toHaveLength(1)
  })

  it('stale preview rejects distinctly from envelope-stale and future previewRevision', () => {
    const document = createProject({ id: 'p-stale', name: 'Stale', parts: [stripPart('strip')] })
    const { api, session } = apiFor(document)
    const stalePreview = preview(api, { partId: 'strip' })
    const oldRevision = session.revision

    // Unrelated edit bumps the revision.
    const rename = api.execute({
      dslVersion: 1,
      baseRevision: oldRevision,
      commands: [{ type: 'set-part', partId: 'strip', name: 'Renamed' }],
    })
    expect(rename.ok).toBe(true)
    const current = session.revision
    expect(current).toBe(oldRevision + 1)
    const docBefore = session.document

    // previewRevision=old, baseRevision=current -> stale-preview.
    const stale = api.execute({
      dslVersion: 1,
      baseRevision: current,
      commands: [{ type: 'simplify-parts', partId: 'strip', previewRevision: oldRevision }],
    })
    expect(stale.ok).toBe(false)
    if (!stale.ok) {
      expect(stale.code).toBe('invalid-batch')
      expect(stale.issues[0].code).toBe('stale-preview')
      expect(stale.issues[0].field).toBe('previewRevision')
    }
    expect(session.document).toBe(docBefore)
    expect(partOf(session.document, 'strip').mesh.faces).toHaveLength(3)

    // previewRevision ahead of baseRevision -> invalid-preview-revision.
    const future = api.execute({
      dslVersion: 1,
      baseRevision: current,
      commands: [{ type: 'simplify-parts', partId: 'strip', previewRevision: current + 1 }],
    })
    expect(future.ok).toBe(false)
    if (!future.ok) expect(future.issues[0].code).toBe('invalid-preview-revision')
    expect(session.document).toBe(docBefore)

    // Envelope stale (baseRevision old) is the pre-existing stale-revision result.
    const envelope = api.execute({
      dslVersion: 1,
      baseRevision: oldRevision,
      commands: [{ type: 'simplify-parts', partId: 'strip', previewRevision: oldRevision }],
    })
    expect(envelope.ok).toBe(false)
    if (!envelope.ok) expect(envelope.code).toBe('stale-revision')
    expect(session.document).toBe(docBefore)
    void stalePreview
  })

  it('validator requires a safe-integer previewRevision and mirrors scope exclusion', () => {
    const missing = validateEditBatch({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'simplify-parts', partId: 'strip' }],
    })
    expect(missing).toEqual([
      expect.objectContaining({ code: 'missing-field', field: 'previewRevision' }),
    ])
    for (const bad of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '3']) {
      const issues = validateEditBatch({
        dslVersion: 1,
        baseRevision: 0,
        commands: [{ type: 'simplify-parts', previewRevision: bad }],
      })
      expect(issues[0].code).toBe('invalid-preview-revision')
      expect(issues[0].field).toBe('previewRevision')
    }
    const both = validateEditBatch({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'simplify-parts', groupId: 'g', partId: 'p', previewRevision: 0 }],
    })
    expect(both.some((issue) => issue.message.includes('mutually exclusive'))).toBe(true)
    const descendants = validateEditBatch({
      dslVersion: 1,
      baseRevision: 0,
      commands: [{ type: 'simplify-parts', includeDescendants: true, previewRevision: 0 }],
    })
    expect(descendants.some((issue) => issue.message.includes('groupId'))).toBe(true)
  })

  it('all-unchanged scope applies as a successful no-op (no revision bump)', () => {
    const document = createProject({ id: 'p-noop', name: 'Noop', parts: [boxPart('box')] })
    const { api, session } = apiFor(document)
    const rev = session.revision
    const result = preview(api, {})
    expect(result.totals.unchangedCount).toBe(1)
    const applied = applySimplify(api, rev, {})
    expect(applied.ok).toBe(true)
    if (applied.ok) expect(applied.affected).toEqual({ partIds: [], faceIds: [] })
    expect(session.revision).toBe(rev)
    expect(session.canUndo).toBe(false)
  })

  it('rollback: simplify-parts plus a failing sibling leaves the document untouched', () => {
    const document = createProject({ id: 'p-rollback', name: 'Rollback', parts: [stripPart('strip')] })
    const { api, session } = apiFor(document)
    const rev = session.revision
    const beforeDoc = session.document
    const result = api.execute({
      dslVersion: 1,
      baseRevision: rev,
      commands: [
        { type: 'simplify-parts', partId: 'strip', previewRevision: rev },
        { type: 'transform-part', partId: 'missing-part', position: { x: 1, y: 0, z: 0 } },
      ],
    })
    expect(result.ok).toBe(false)
    expect(session.document).toBe(beforeDoc)
    expect(partOf(session.document, 'strip').mesh.faces).toHaveLength(3)
    expect(session.canUndo).toBe(false)
  })

  it('executeAsync parity for the demo shape', async () => {
    const document = createProject({
      id: 'p-async',
      name: 'Async',
      groups: [group('g1')],
      parts: [stripPart('strip', 'g1')],
    })
    const { api, session } = apiFor(document)
    const rev = session.revision
    const result = await api.executeAsync({
      dslVersion: 1,
      baseRevision: rev,
      commands: [{ type: 'simplify-parts', groupId: 'g1', previewRevision: rev }],
    })
    expect(result.ok).toBe(true)
    expect(partOf(session.document, 'strip').mesh.faces).toHaveLength(1)
    expect(session.undo()).toBe(true)
    expect(partOf(session.document, 'strip').mesh.faces).toHaveLength(3)
  })

  it('unknown group/part in apply reject with unknown-group / unknown-part', () => {
    const document = createProject({ id: 'p-unknown', name: 'Unknown', parts: [stripPart('strip')] })
    const { api, session } = apiFor(document)
    const rev = session.revision
    const badGroup = applySimplify(api, rev, { groupId: 'nope' })
    expect(badGroup.ok).toBe(false)
    if (!badGroup.ok) expect(badGroup.issues[0].code).toBe('unknown-group')
    const badPart = applySimplify(api, rev, { partId: 'nope' })
    expect(badPart.ok).toBe(false)
    if (!badPart.ok) expect(badPart.issues[0].code).toBe('unknown-part')
    expect(partOf(session.document, 'strip').mesh.faces).toHaveLength(3)
  })
})

describe('simplify guards', () => {
  it('locked part is skipped in preview and strict-rejects apply', () => {
    const document = createProject({ id: 'p-locked', name: 'Locked', parts: [stripPart('strip')] })
    const { api, session, view } = apiFor(document)
    view.locked = ['strip']
    const result = preview(api, { partId: 'strip' })
    expect(result.rows[0]).toMatchObject({ status: 'skipped', skipReason: 'locked' })
    expect(result.rows[0].after).toBeUndefined()
    expect(result.rows[0].savedTriangles).toBe(0)
    // Skipped parts are excluded from triangle totals.
    expect(result.totals).toMatchObject({ skippedCount: 1, beforeTriangles: 0, afterTriangles: 0 })

    const rev = session.revision
    const applied = applySimplify(api, rev, { partId: 'strip' })
    expect(applied.ok).toBe(false)
    if (!applied.ok) {
      expect(applied.issues[0].code).toBe('simplify-part-skipped')
      expect(applied.issues[0].message).toContain('strip')
      expect(applied.issues[0].message).toContain('locked')
    }
    expect(partOf(session.document, 'strip').mesh.faces).toHaveLength(3)
  })

  it('hidden part is skipped in preview and strict-rejects apply', () => {
    const document = createProject({ id: 'p-hidden2', name: 'Hidden2', parts: [stripPart('strip')] })
    const { api, session, view } = apiFor(document)
    view.hidden = ['strip']
    const result = preview(api, { partId: 'strip' })
    expect(result.rows[0]).toMatchObject({ status: 'skipped', skipReason: 'hidden' })
    const applied = applySimplify(api, session.revision, { partId: 'strip' })
    expect(applied.ok).toBe(false)
    if (!applied.ok) {
      expect(applied.issues[0].code).toBe('simplify-part-skipped')
      expect(applied.issues[0].message).toContain('hidden')
    }
    expect(partOf(session.document, 'strip').mesh.faces).toHaveLength(3)
  })

  it('split mesh: two disjoint shells simplify safely inside simplifyModel (never deletes a shell)', () => {
    // Shell A: two quads at x 0..2. Shell B: two quads at x 10..12, same part mesh, disjoint vertices.
    const vertices: PartRecord['mesh']['vertices'] = []
    const faces: Face[] = []
    for (const base of [0, 10]) {
      const p = (x: number, y: number) => ({ x: base + x, y, z: 0 })
      const ids = [0, 1, 2, 3, 4, 5].map((i) => `split-v${base}-${i}`)
      vertices.push(
        { id: ids[0], position: p(0, 0) },
        { id: ids[1], position: p(1, 0) },
        { id: ids[2], position: p(1, 1) },
        { id: ids[3], position: p(0, 1) },
        { id: ids[4], position: p(2, 0) },
        { id: ids[5], position: p(2, 1) },
      )
      faces.push(solidFace(`split-f${base}-a`, [ids[0], ids[1], ids[2], ids[3]]))
      faces.push(solidFace(`split-f${base}-b`, [ids[1], ids[4], ids[5], ids[2]]))
    }
    const part = createPart({ id: 'split', name: 'split', mesh: { vertices, faces } })
    const { api, session } = apiFor(createProject({ id: 'p-split', name: 'Split', parts: [part] }))

    const result = preview(api, { partId: 'split' })
    expect(result.rows[0]).toMatchObject({
      status: 'simplifiable',
      before: { polygons: 4, triangles: 8 },
      after: { polygons: 2, triangles: 4 },
    })
    const applied = applySimplify(api, session.revision, { partId: 'split' })
    expect(applied.ok).toBe(true)
    const after = partOf(session.document, 'split')
    expect(after.mesh.faces).toHaveLength(2)
    // Both shells survive: surviving corners span x 0..2 and x 10..12.
    const xs = after.mesh.vertices.map((v) => v.position.x)
    expect(Math.min(...xs)).toBe(0)
    expect(Math.max(...xs)).toBe(12)
  })

  it('nonmanifold seam is left untouched while a clean seam elsewhere still merges', () => {
    // Clean strip on the left (x 0..2) merges. At the bottom edge v0-v1 of the first
    // strip quad, two extra faces stack (3 uses of that edge): simplifyModel only
    // considers clean two-face seams, so those faces stay separate.
    const vertices: Array<[number, number, number]> = [
      [0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0],
      [2, 0, 0], [2, 1, 0],
      [0, -1, 0], [1, -1, 0],
      [0, -2, 0], [1, -2, 0],
    ]
    const part = createPart({
      id: 'nm',
      name: 'nm',
      mesh: {
        vertices: vertices.map((p, i) => ({ id: `nm-v${i}`, position: { x: p[0], y: p[1], z: p[2] } })),
        faces: [
          solidFace('nm-a', ['nm-v0', 'nm-v1', 'nm-v2', 'nm-v3']),
          solidFace('nm-b', ['nm-v1', 'nm-v4', 'nm-v5', 'nm-v2']),
          solidFace('nm-c', ['nm-v6', 'nm-v7', 'nm-v1', 'nm-v0']),
          solidFace('nm-d', ['nm-v8', 'nm-v9', 'nm-v1', 'nm-v0']),
        ],
      },
    })
    const { api, session } = apiFor(createProject({ id: 'p-nm', name: 'NM', parts: [part] }))
    const result = preview(api, { partId: 'nm' })
    expect(result.rows[0].status).toBe('simplifiable')
    expect(result.rows[0].after?.polygons).toBe(3)

    const applied = applySimplify(api, session.revision, { partId: 'nm' })
    expect(applied.ok).toBe(true)
    const after = partOf(session.document, 'nm')
    const ids = after.mesh.faces.map((f) => f.id)
    // Merged survivor keeps the earliest face id; the nonmanifold stack stays.
    expect(ids).toContain('nm-a')
    expect(ids).not.toContain('nm-b')
    expect(ids).toContain('nm-c')
    expect(ids).toContain('nm-d')
    expect(after.mesh.faces).toHaveLength(3)
  })

  it('nonuniform solid paint: unchanged, effective colors preserved, apply is a no-op', () => {
    const part = splitRect('paint', null, { colors: [INK, OTHER] })
    const document = createProject({ id: 'p-nupaint', name: 'NU', parts: [part] })
    const { api, session } = apiFor(document)
    const result = preview(api, { partId: 'paint' })
    expect(result.rows[0].status).toBe('unchanged')
    expect(result.rows[0].before).toEqual(result.rows[0].after)

    const rev = session.revision
    const applied = applySimplify(api, rev, { partId: 'paint' })
    expect(applied.ok).toBe(true)
    expect(session.revision).toBe(rev)
    const after = partOf(session.document, 'paint')
    expect(resolveFaceAppearanceColor(session.document, after.mesh.faces[0])).toEqual([...INK])
    expect(resolveFaceAppearanceColor(session.document, after.mesh.faces[1])).toEqual([...OTHER])
  })

  it('uniform mapped paint simplifies and keeps its paint; detailed mapped paint is unchanged', () => {
    const start = createProject({ id: 'p-mapped', name: 'Mapped', parts: [splitRect('rect')] })
    const allocated = allocateUv(start, 'rect', ['rect-left', 'rect-right'])
    let painted = fillSlot(allocated.document, mappedFaceOf(partOf(allocated.document, 'rect'), 'rect-left'), INK)
    painted = fillSlot(painted, mappedFaceOf(partOf(painted, 'rect'), 'rect-right'), INK)
    const { api, session } = apiFor(painted)

    const result = preview(api, { partId: 'rect' })
    expect(result.rows[0].status).toBe('simplifiable')
    const applied = applySimplify(api, session.revision, { partId: 'rect' })
    expect(applied.ok).toBe(true)
    const after = partOf(session.document, 'rect')
    expect(after.mesh.faces).toHaveLength(1)
    const joined = mappedFaceOf(after, 'rect-left')
    expect(joined.uvs).toHaveLength(4)
    expect(slotHasColor(session.document, joined, INK)).toBe(true)

    // Detailed (non-uniform) paint in one slot: simplifyModel refuses the merge.
    const detailedStart = createProject({ id: 'p-detailed', name: 'Detailed', parts: [splitRect('rect')] })
    const alloc2 = allocateUv(detailedStart, 'rect', ['rect-left', 'rect-right'])
    let uniform = fillSlot(alloc2.document, mappedFaceOf(partOf(alloc2.document, 'rect'), 'rect-left'), INK)
    uniform = fillSlot(uniform, mappedFaceOf(partOf(uniform, 'rect'), 'rect-right'), INK)
    const left = mappedFaceOf(partOf(uniform, 'rect'), 'rect-left')
    const texture = uniform.textures.find((candidate) => candidate.id === left.textureId)!
    const location = paintSlotLocation(left.slot, texture.width, texture.height)
    const pixels = texture.pixels.slice()
    pixels.set([1, 2, 3, 255], (location.y * texture.width + location.x) * 4)
    const detailed: ProjectDocument = {
      ...uniform,
      textures: uniform.textures.map((candidate) =>
        candidate.id === texture.id ? { ...candidate, pixels } : candidate,
      ),
    }
    const harness2 = apiFor(detailed)
    expect(preview(harness2.api, { partId: 'rect' }).rows[0].status).toBe('unchanged')
  })

  it('uniform materialId survives a merge; conflicting materialIds skip the part', () => {
    const materials = [
      { id: 'mat-a', name: 'A', color: [200, 30, 90, 255] as Rgba },
      { id: 'mat-b', name: 'B', color: [40, 180, 120, 255] as Rgba },
    ]
    const uniformPart = splitRect('matrect', null, { materialIds: ['mat-a', 'mat-a'] })
    const uniformDoc = createProject({ id: 'p-mat', name: 'Mat', parts: [uniformPart], materials })
    const harness = apiFor(uniformDoc)
    expect(preview(harness.api, { partId: 'matrect' }).rows[0].status).toBe('simplifiable')
    const applied = applySimplify(harness.api, harness.session.revision, { partId: 'matrect' })
    expect(applied.ok).toBe(true)
    const survivor = partOf(harness.session.document, 'matrect').mesh.faces[0]
    expect(survivor.id).toBe('matrect-left')
    expect(survivor.materialId).toBe('mat-a')
    expect(resolveFaceAppearanceColor(harness.session.document, survivor)).toEqual([...materials[0].color])

    const conflictPart = splitRect('matrect', null, { materialIds: ['mat-a', 'mat-b'] })
    const conflictDoc = createProject({ id: 'p-mat2', name: 'Mat2', parts: [conflictPart], materials })
    const harness2 = apiFor(conflictDoc)
    const result = preview(harness2.api, { partId: 'matrect' })
    expect(result.rows[0].status).toBe('skipped')
    expect(result.rows[0].skipReason).toBe('nonuniform-material')
    const rejected = applySimplify(harness2.api, harness2.session.revision, { partId: 'matrect' })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.issues[0].code).toBe('simplify-part-skipped')
      expect(rejected.issues[0].message).toContain('nonuniform-material')
    }
    expect(partOf(harness2.session.document, 'matrect').mesh.faces).toHaveLength(2)
  })

  it('uniform material, emission, unlit and flags survive; preview matches apply and undo restores', () => {
    const materials = [
      { id: 'mat-a', name: 'A', color: [200, 30, 90, 255] as Rgba },
    ]
    const extras: Partial<Face> = {
      materialId: 'mat-a',
      emissive: [0.25, 0.5, 0.75],
      unlit: true,
      mapTint: [0.5, 0.75, 1],
      alphaMode: 'MASK',
      alphaCutoff: 0.3,
    }
    const part = splitRect('rect', null, {
      materialIds: ['mat-a', 'mat-a'],
      faceExtras: [
        { ...extras, emissive: [0.25, 0.5, 0.75] },
        { ...extras, emissive: [0.25, 0.5, 0.75] },
      ],
    })
    const document = createProject({
      id: 'p-uniform-appearance',
      name: 'Uniform appearance',
      parts: [part],
      materials,
    })
    const { api, session } = apiFor(document)
    const original = session.document

    const result = preview(api, { partId: 'rect' })
    expect(result.rows[0].status).toBe('simplifiable')
    expect(result.rows[0].before.polygons).toBe(2)
    expect(result.rows[0].after).toEqual({
      ...result.rows[0].before,
      polygons: 1,
      triangles: 2,
      vertices: 4,
      uniqueEdges: 4,
    })

    const applied = applySimplify(api, session.revision, { partId: 'rect' })
    expect(applied.ok).toBe(true)
    const after = partOf(session.document, 'rect')
    expect(countsOf(after)).toEqual({
      polygons: result.rows[0].after!.polygons,
      triangles: result.rows[0].after!.triangles,
      vertices: result.rows[0].after!.vertices,
    })
    const survivor = after.mesh.faces[0]
    expect(survivor.id).toBe('rect-left')
    expect(survivor.materialId).toBe('mat-a')
    expect(survivor.emissive).toEqual([0.25, 0.5, 0.75])
    expect(survivor.unlit).toBe(true)
    expect(survivor.mapTint).toEqual([0.5, 0.75, 1])
    expect(survivor.alphaMode).toBe('MASK')
    expect(survivor.alphaCutoff).toBe(0.3)
    expect(resolveFaceAppearanceColor(session.document, survivor)).toEqual(
      [...materials[0].color],
    )
    expect(resolveEmissive(session.document, survivor)).toEqual([
      0.25, 0.5, 0.75,
    ])
    expect(resolveUnlit(session.document, survivor)).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(original)
  })

  it('conflicting material, emission including absent-vs-present and flags skip; apply rejects', () => {
    const materials = [
      { id: 'mat-a', name: 'A', color: [200, 30, 90, 255] as Rgba },
      { id: 'mat-b', name: 'B', color: [40, 180, 120, 255] as Rgba },
    ]
    const cases: Array<{
      name: string
      options: Parameters<typeof splitRect>[2]
      reason: string
    }> = [
      {
        name: 'conflicting materials',
        options: { materialIds: ['mat-a', 'mat-b'] },
        reason: 'nonuniform-material',
      },
      {
        name: 'material present vs absent',
        options: { materialIds: ['mat-a', null] },
        reason: 'nonuniform-material',
      },
      {
        name: 'conflicting emission',
        options: {
          faceExtras: [
            { emissive: [1, 0, 0] },
            { emissive: [0, 1, 0] },
          ],
        },
        reason: 'nonuniform-appearance',
      },
      {
        name: 'emission absent vs present',
        options: {
          faceExtras: [{}, { emissive: [0, 1, 0] }],
        },
        reason: 'nonuniform-appearance',
      },
      {
        name: 'conflicting unlit',
        options: {
          faceExtras: [{ unlit: true }, {}],
        },
        reason: 'nonuniform-appearance',
      },
      {
        name: 'conflicting alpha flags',
        options: {
          faceExtras: [
            { alphaMode: 'MASK', alphaCutoff: 0.2 },
            { alphaMode: 'BLEND' },
          ],
        },
        reason: 'nonuniform-appearance',
      },
      {
        name: 'conflicting shading flags',
        options: {
          faceExtras: [{ smoothShading: true }, {}],
        },
        reason: 'nonuniform-appearance',
      },
    ]

    for (const testCase of cases) {
      const document = createProject({
        id: 'p-conflict-appearance',
        name: 'Conflict appearance',
        parts: [splitRect('rect', null, testCase.options)],
        materials,
      })
      const { api, session } = apiFor(document)
      const before = session.document
      const revision = session.revision
      const result = preview(api, { partId: 'rect' })
      expect(result.rows[0].status, testCase.name).toBe('skipped')
      expect(result.rows[0].skipReason, testCase.name).toBe(testCase.reason)
      const applied = applySimplify(api, session.revision, { partId: 'rect' })
      expect(applied.ok, testCase.name).toBe(false)
      if (!applied.ok) {
        expect(applied.issues[0].code, testCase.name).toBe(
          'simplify-part-skipped',
        )
        expect(applied.issues[0].message, testCase.name).toContain(
          testCase.reason,
        )
      }
      expect(session.document, testCase.name).toBe(before)
      expect(session.revision, testCase.name).toBe(revision)
      expect(session.canUndo, testCase.name).toBe(false)
      const faces = partOf(session.document, 'rect').mesh.faces
      expect(faces, testCase.name).toHaveLength(2)
      expect(faces[0], testCase.name).toEqual(before.parts[0].mesh.faces[0])
      expect(faces[1], testCase.name).toEqual(before.parts[0].mesh.faces[1])
    }
  })

  it('apply over the 512-part cap rejects with simplify-scope-too-large', () => {
    const parts: PartRecord[] = []
    for (let i = 0; i <= MAX_SIMPLIFY_PREVIEW_PARTS; i += 1) parts.push(triPart(`cap${i}`, i * 3))
    const { api, session } = apiFor(createProject({ id: 'p-applycap', name: 'ApplyCap', parts }))
    const applied = applySimplify(api, session.revision, {})
    expect(applied.ok).toBe(false)
    if (!applied.ok) expect(applied.issues[0].code).toBe('simplify-scope-too-large')
  })

  it('enclosure candidates are reported separately: simplify never deletes the enclosed part', () => {
    const inner = createPrimitivePart({
      id: 'inner',
      name: 'Inner',
      kind: 'sphere',
      segments: 16,
      transform: transformAt({ x: 0, y: 0, z: 0 }, { x: 0.4, y: 0.4, z: 0.4 }),
    })
    const document = createProject({
      id: 'p-enclosed',
      name: 'Enclosed',
      groups: [group('g1')],
      parts: [
        boxPart('container', 'g1', { x: 0, y: 0, z: 0 }, 4),
        { ...inner, parentGroupId: 'g1' },
        stripPart('strip', 'g1'),
      ],
    })
    const { api, session } = apiFor(document)

    const geometry = api.inspectDetails({ kind: 'geometry' }) as GeometryInspectionResult
    expect(
      geometry.candidates.some((c) => c.kind === 'enclosed-part' && c.partId === 'inner'),
    ).toBe(true)

    const result = preview(api, {})
    expect(result.rows.map((r) => r.partId)).toContain('inner')
    const applied = applySimplify(api, session.revision, {})
    expect(applied.ok).toBe(true)
    // No part is deleted by simplification, enclosed or not.
    expect(session.document.parts.map((p) => p.id)).toEqual(['container', 'inner', 'strip'])
    expect(partOf(session.document, 'inner').mesh.faces).toHaveLength(inner.mesh.faces.length)
    expect(partOf(session.document, 'strip').mesh.faces).toHaveLength(1)
  })
})
