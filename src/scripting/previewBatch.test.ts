/**
 * Bounded batched traversal for simplify-preview and
 * primitive-segments-preview (lowpoly-modler-aby).
 *
 * Covers deterministic paging, work/response caps, continuation identity
 * (revision + query + project), per-part totals parity, zero-savings reason
 * aggregation and read-only behavior across 512, 513 and 1,592-part scopes.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import {
  createGroup,
  createPart,
  createProject,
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
import { decodeProjectArchive } from '../storage/projectArchive'
import {
  InspectionError,
  MAX_INSPECTION_PAGE_ROWS,
  MAX_PREVIEW_BATCH_PARTS,
  MAX_PRIMITIVE_SEGMENTS_PAGE_BYTES,
  MAX_SIMPLIFY_PAGE_BYTES,
  validateInspectionQuery,
  type PrimitiveSegmentsPreviewResult,
  type SimplifyPreviewResult,
} from './editDsl'
import {
  createLiveEditorApi,
  readLiveEditorPerformanceCounters,
  resetLiveEditorPerformanceCounters,
  type LiveEditorApi,
} from './liveEditorApi'

const COLONY_PATH = fileURLToPath(
  new URL(
    '../../docs/planning/2026-12-13-meridian-viewport-performance/research/meridian-colony.lowpoly',
    import.meta.url,
  ),
)

const IDENTITY_ROTATION = { x: 0, y: 0, z: 0, w: 1 }
const NEUTRAL: Rgba = [200, 200, 200, 255]

function solidFace(id: string, vertexIds: string[], color: Rgba = NEUTRAL): Face {
  return {
    id,
    vertexIds,
    baseColor: [...color] as Rgba,
    textureId: null,
    slot: null,
    uvs: null,
  } as Face
}

function transformAt(
  position: Transform['position'] = { x: 0, y: 0, z: 0 },
): Transform {
  return {
    position,
    rotation: IDENTITY_ROTATION,
    scale: { x: 1, y: 1, z: 1 },
    pivot: { x: 0, y: 0, z: 0 },
  }
}

function tinyPart(id: string, parentGroupId: string | null = null): PartRecord {
  return createPart({
    id,
    name: id,
    parentGroupId,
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

/** Two coplanar quads sharing a seam: simplifiable 2p/4t -> 1p/2t. */
function splitRectPart(
  id: string,
  parentGroupId: string | null = null,
): PartRecord {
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
      faces: [
        solidFace(`${id}-left`, [`${id}-v0`, `${id}-v1`, `${id}-v2`, `${id}-v3`]),
        solidFace(`${id}-right`, [`${id}-v1`, `${id}-v4`, `${id}-v5`, `${id}-v2`]),
      ],
    },
  })
}

function cylinderPart(
  id: string,
  segments: 8 | 16 | 32,
  parentGroupId: string | null = null,
): PartRecord {
  return {
    ...createPrimitivePart({
      id,
      name: id,
      kind: 'cylinder',
      segments,
      transform: transformAt({ x: 0, y: 0.5, z: 0 }),
    }),
    parentGroupId,
  }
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
      createPartViewState({
        hiddenPartIds: view.hidden,
        lockedPartIds: view.locked,
      }),
  })
  return { api, session, view }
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

function utf8Bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

function scopedScene(
  count: number,
): { document: ProjectDocument; hidden: string[]; locked: string[] } {
  const groups = [group('g-root'), group('g-child', 'g-root')]
  const parts: PartRecord[] = []
  for (let index = 0; index < count; index += 1) {
    const parentGroupId =
      index % 7 === 0 ? null : index % 3 === 0 ? 'g-child' : 'g-root'
    parts.push(tinyPart(`p${index}`, parentGroupId))
  }
  const document = createProject({
    id: `scene-${count}`,
    name: `Scene ${count}`,
    groups,
    parts,
  })
  return { document, hidden: ['p1'], locked: ['p2'] }
}

function simplifyPreview(
  api: LiveEditorApi,
  query: Record<string, unknown>,
): SimplifyPreviewResult {
  return api.inspectDetails({
    kind: 'simplify-preview',
    ...query,
  }) as SimplifyPreviewResult
}

function primitivePreview(
  api: LiveEditorApi,
  query: Record<string, unknown>,
): PrimitiveSegmentsPreviewResult {
  return api.inspectDetails({
    kind: 'primitive-segments-preview',
    segments: 8,
    ...query,
  }) as PrimitiveSegmentsPreviewResult
}

function traverseSimplify(
  api: LiveEditorApi,
  query: Record<string, unknown>,
  observeCalls = false,
): SimplifyPreviewResult[] {
  const pages: SimplifyPreviewResult[] = []
  let cursor: SimplifyPreviewResult['nextCursor'] = null
  let guard = 0
  do {
    if (observeCalls) resetLiveEditorPerformanceCounters()
    const page = simplifyPreview(api, {
      ...query,
      batched: true,
      ...(cursor === null ? {} : { cursor }),
    })
    if (observeCalls) {
      const counters = readLiveEditorPerformanceCounters()
      ;(page as SimplifyPreviewResult & { _calls?: number })._calls =
        counters.simplifyPartClassifications
    }
    pages.push(page)
    expect(page.batched).toBe(true)
    expect(page.scopePartCount).toBeDefined()
    expect(page.rows.length).toBeLessThanOrEqual(MAX_INSPECTION_PAGE_ROWS)
    expect(utf8Bytes(page.rows)).toBeLessThanOrEqual(MAX_SIMPLIFY_PAGE_BYTES)
    cursor = page.nextCursor
    guard += 1
    if (guard > 500) throw new Error('paging did not terminate')
  } while (cursor !== null)
  return pages
}

function traversePrimitive(
  api: LiveEditorApi,
  query: Record<string, unknown>,
  observeCalls = false,
): PrimitiveSegmentsPreviewResult[] {
  const pages: PrimitiveSegmentsPreviewResult[] = []
  let cursor: PrimitiveSegmentsPreviewResult['nextCursor'] = null
  let guard = 0
  do {
    if (observeCalls) resetLiveEditorPerformanceCounters()
    const page = primitivePreview(api, {
      ...query,
      batched: true,
      ...(cursor === null ? {} : { cursor }),
    })
    if (observeCalls) {
      const counters = readLiveEditorPerformanceCounters()
      ;(page as PrimitiveSegmentsPreviewResult & { _calls?: number })._calls =
        counters.primitiveSegmentsPartClassifications
    }
    pages.push(page)
    expect(page.batched).toBe(true)
    expect(page.scopePartCount).toBeDefined()
    expect(page.rows.length).toBeLessThanOrEqual(MAX_INSPECTION_PAGE_ROWS)
    expect(utf8Bytes(page.rows)).toBeLessThanOrEqual(
      MAX_PRIMITIVE_SEGMENTS_PAGE_BYTES,
    )
    cursor = page.nextCursor
    guard += 1
    if (guard > 500) throw new Error('paging did not terminate')
  } while (cursor !== null)
  return pages
}

function aggregateSimplify(
  pages: readonly SimplifyPreviewResult[],
): SimplifyPreviewResult['totals'] {
  const totals: SimplifyPreviewResult['totals'] = {
    beforeTriangles: 0,
    afterTriangles: 0,
    savedTriangles: 0,
    simplifiableCount: 0,
    skippedCount: 0,
    unchangedCount: 0,
  }
  const skipReasonCounts: Record<string, number> = {}
  for (const page of pages) {
    totals.beforeTriangles += page.totals.beforeTriangles
    totals.afterTriangles += page.totals.afterTriangles
    totals.savedTriangles += page.totals.savedTriangles
    totals.simplifiableCount += page.totals.simplifiableCount
    totals.skippedCount += page.totals.skippedCount
    totals.unchangedCount += page.totals.unchangedCount
    for (const [reason, count] of Object.entries(
      page.totals.skipReasonCounts ?? {},
    )) {
      skipReasonCounts[reason] = (skipReasonCounts[reason] ?? 0) + count
    }
  }
  if (Object.keys(skipReasonCounts).length > 0) {
    totals.skipReasonCounts = skipReasonCounts as NonNullable<
      SimplifyPreviewResult['totals']['skipReasonCounts']
    >
  }
  return totals
}

function aggregatePrimitive(
  pages: readonly PrimitiveSegmentsPreviewResult[],
): PrimitiveSegmentsPreviewResult['totals'] {
  const totals: PrimitiveSegmentsPreviewResult['totals'] = {
    beforeTriangles: 0,
    afterTriangles: 0,
    savedTriangles: 0,
    eligibleCount: 0,
    skippedCount: 0,
    unchangedCount: 0,
  }
  const skipReasonCounts: Record<string, number> = {}
  for (const page of pages) {
    totals.beforeTriangles += page.totals.beforeTriangles
    totals.afterTriangles += page.totals.afterTriangles
    totals.savedTriangles += page.totals.savedTriangles
    totals.eligibleCount += page.totals.eligibleCount
    totals.skippedCount += page.totals.skippedCount
    totals.unchangedCount += page.totals.unchangedCount
    for (const [reason, count] of Object.entries(
      page.totals.skipReasonCounts ?? {},
    )) {
      skipReasonCounts[reason] = (skipReasonCounts[reason] ?? 0) + count
    }
  }
  if (Object.keys(skipReasonCounts).length > 0) {
    totals.skipReasonCounts = skipReasonCounts as NonNullable<
      PrimitiveSegmentsPreviewResult['totals']['skipReasonCounts']
    >
  }
  return totals
}

let decodedMeridian: ProjectDocument | null = null
function meridianDocument(): ProjectDocument {
  if (decodedMeridian === null) {
    decodedMeridian = decodeProjectArchive(
      new Uint8Array(readFileSync(COLONY_PATH)),
    )
  }
  return decodedMeridian
}

function descendantGroupIds(document: ProjectDocument, rootGroupId: string): Set<string> {
  const children = new Map<string, string[]>()
  for (const candidate of document.groups) {
    if (candidate.parentGroupId === null) continue
    const list = children.get(candidate.parentGroupId) ?? []
    list.push(candidate.id)
    children.set(candidate.parentGroupId, list)
  }
  const result = new Set<string>()
  const stack = [rootGroupId]
  while (stack.length > 0) {
    const id = stack.pop()!
    if (result.has(id)) continue
    result.add(id)
    for (const child of children.get(id) ?? []) stack.push(child)
  }
  return result
}

describe('batched simplify-preview traversal', () => {
  it('covers 512, 513 and 1,592-part whole scopes including ungrouped, descendant, hidden and locked parts', () => {
    for (const count of [512, 513, 1592]) {
      const scene = scopedScene(count)
      const { api, session, view } = apiFor(scene.document)
      view.hidden = scene.hidden
      view.locked = scene.locked
      const beforeDoc = session.document
      const revision = session.revision

      const pages = traverseSimplify(api, {})
      const rows = pages.flatMap((page) => page.rows)
      expect(rows.map((row) => row.partId)).toEqual(
        scene.document.parts.map((part) => part.id),
      )
      expect(new Set(rows.map((row) => row.partId)).size).toBe(count)
      expect(pages.every((page) => page.scopePartCount === count)).toBe(true)
      expect(rows.find((row) => row.partId === 'p1')?.skipReason).toBe('hidden')
      expect(rows.find((row) => row.partId === 'p2')?.skipReason).toBe('locked')
      expect(
        rows.filter(
          (row) => row.partId !== 'p1' && row.partId !== 'p2',
        ).every((row) => row.status === 'unchanged'),
      ).toBe(true)
      const totals = aggregateSimplify(pages)
      expect(totals.skippedCount).toBe(2)
      expect(totals.unchangedCount).toBe(count - 2)
      expect(totals.skipReasonCounts).toEqual({
        locked: 1,
        hidden: 1,
      })
      expect(totals.savedTriangles).toBe(0)
      // Read-only: same document reference, revision and no history.
      expect(session.document).toBe(beforeDoc)
      expect(session.revision).toBe(revision)
      expect(session.canUndo).toBe(false)
    }
  })

  it('scopes descendants and single parts with batched traversal, excluding ungrouped parts', () => {
    const scene = scopedScene(513)
    const { api, view } = apiFor(scene.document)
    view.hidden = scene.hidden
    view.locked = scene.locked
    const rootIds = descendantGroupIds(scene.document, 'g-root')
    const expectedRoot = scene.document.parts.filter(
      (part) => part.parentGroupId !== null && rootIds.has(part.parentGroupId),
    )
    const rootPages = traverseSimplify(api, {
      groupId: 'g-root',
      includeDescendants: true,
    })
    expect(rootPages.flatMap((page) => page.rows.map((row) => row.partId))).toEqual(
      expectedRoot.map((part) => part.id),
    )
    expect(rootPages[0]!.scopePartCount).toBe(expectedRoot.length)
    expect(expectedRoot.some((part) => part.parentGroupId === null)).toBe(false)

    const directPages = traverseSimplify(api, { groupId: 'g-root' })
    const directIds = scene.document.parts
      .filter((part) => part.parentGroupId === 'g-root')
      .map((part) => part.id)
    expect(directPages.flatMap((page) => page.rows.map((row) => row.partId))).toEqual(
      directIds,
    )
    expect(directIds.length).toBeLessThan(expectedRoot.length)

    const one = traverseSimplify(api, { partId: 'p2' })
    expect(one.flatMap((page) => page.rows)).toHaveLength(1)
    expect(one[0]!.rows[0]).toMatchObject({
      partId: 'p2',
      status: 'skipped',
      skipReason: 'locked',
    })
  })

  it('pages deterministically with bounded rows, bytes and classifier calls, and totals match per-part probes', () => {
    const count = 513
    const groups = [group('g-root'), group('g-child', 'g-root')]
    const parts: PartRecord[] = []
    for (let index = 0; index < count; index += 1) {
      const parentGroupId =
        index % 5 === 0 ? null : index % 2 === 0 ? 'g-child' : 'g-root'
      parts.push(
        index % 3 === 0
          ? splitRectPart(`s${index}`, parentGroupId)
          : tinyPart(`t${index}`, parentGroupId),
      )
    }
    const document = createProject({
      id: 'mixed-simplify',
      name: 'Mixed simplify',
      groups,
      parts,
    })
    const scene = apiFor(document)
    scene.view.hidden = ['s0']
    scene.view.locked = ['t1']
    const firstRun = traverseSimplify(scene.api, {}, true)
    const secondRun = traverseSimplify(scene.api, {}, true)

    const rows = firstRun.flatMap((page) => page.rows)
    expect(rows.map((row) => row.partId)).toEqual(parts.map((part) => part.id))
    expect(new Set(rows.map((row) => row.partId)).size).toBe(count)
    expect(firstRun.map((page) => ({
      rows: page.rows,
      totals: page.totals,
      nextCursor: page.nextCursor,
    }))).toEqual(secondRun.map((page) => ({
      rows: page.rows,
      totals: page.totals,
      nextCursor: page.nextCursor,
    })))
    for (const page of firstRun) {
      const calls = (page as SimplifyPreviewResult & { _calls?: number })._calls!
      expect(calls).toBeGreaterThan(0)
      expect(calls).toBeLessThanOrEqual(MAX_PREVIEW_BATCH_PARTS)
      expect(page.rows.length).toBeLessThanOrEqual(MAX_INSPECTION_PAGE_ROWS)
      expect(utf8Bytes(page.rows)).toBeLessThanOrEqual(MAX_SIMPLIFY_PAGE_BYTES)
    }
    const totalCalls = firstRun.reduce(
      (sum, page) =>
        sum +
        ((page as SimplifyPreviewResult & { _calls?: number })._calls ?? 0),
      0,
    )
    expect(totalCalls).toBeGreaterThanOrEqual(count)
    expect(totalCalls).toBeLessThanOrEqual(count + firstRun.length)

    const aggregate = aggregateSimplify(firstRun)
    // Per-part probes are the reference classification.
    const probeRows = parts.map(
      (part) =>
        simplifyPreview(scene.api, { partId: part.id }).rows[0]!,
    )
    expect(aggregate.simplifiableCount).toBe(
      probeRows.filter((row) => row.status === 'simplifiable').length,
    )
    expect(aggregate.unchangedCount).toBe(
      probeRows.filter((row) => row.status === 'unchanged').length,
    )
    expect(aggregate.skippedCount).toBe(
      probeRows.filter((row) => row.status === 'skipped').length,
    )
    const probeTotals = probeRows.reduce(
      (totals, row) => {
        if (row.status === 'skipped') {
          const reason = row.skipReason!
          totals.skipReasonCounts[reason] =
            (totals.skipReasonCounts[reason] ?? 0) + 1
        } else {
          totals.beforeTriangles += row.before.triangles
          totals.afterTriangles += row.after!.triangles
        }
        return totals
      },
      {
        beforeTriangles: 0,
        afterTriangles: 0,
        skipReasonCounts: {} as Record<string, number>,
      },
    )
    expect(aggregate.beforeTriangles).toBe(probeTotals.beforeTriangles)
    expect(aggregate.afterTriangles).toBe(probeTotals.afterTriangles)
    expect(aggregate.skipReasonCounts).toEqual(probeTotals.skipReasonCounts)
    expect(aggregate.savedTriangles).toBe(
      aggregate.beforeTriangles - aggregate.afterTriangles,
    )
  })

  it('rejects stale, query-mismatched, project-mismatched and malformed continuations', () => {
    const scene = scopedScene(513)
    const harness = apiFor(scene.document)
    harness.view.hidden = scene.hidden
    harness.view.locked = scene.locked
    const first = simplifyPreview(harness.api, { batched: true })
    const cursor = first.nextCursor!
    expect(cursor.token).toBeDefined()

    expectInspectionError(
      () =>
        simplifyPreview(harness.api, {
          batched: true,
          cursor: { ...cursor, revision: cursor.revision + 1 },
        }),
      'stale-revision',
    )
    expectInspectionError(
      () =>
        simplifyPreview(harness.api, {
          batched: true,
          groupId: 'g-root',
          includeDescendants: true,
          cursor,
        }),
      'invalid-arguments',
    )
    expectInspectionError(
      () =>
        simplifyPreview(harness.api, {
          batched: true,
          partId: 'p0',
          cursor,
        }),
      'invalid-arguments',
    )
    expectInspectionError(
      () =>
        simplifyPreview(harness.api, {
          batched: true,
          cursor: { ...cursor, offset: 99999 },
        }),
      'invalid-arguments',
    )
    expectInspectionError(
      () =>
        simplifyPreview(harness.api, {
          batched: true,
          cursor: { ...cursor, token: 'bogus' },
        }),
      'invalid-arguments',
    )

    // Same document and revision in another project incarnation rejects.
    const other = apiFor(scene.document)
    expectInspectionError(
      () =>
        simplifyPreview(other.api, {
          batched: true,
          cursor,
        }),
      'stale-revision',
    )

    // A committed edit advances the revision and invalidates the cursor.
    const applied = harness.api.execute({
      dslVersion: 1,
      baseRevision: harness.session.revision,
      commands: [
        {
          type: 'transform-part',
          partId: 'p0',
          position: { x: 1, y: 0, z: 0 },
        },
      ],
    })
    expect(applied.ok).toBe(true)
    expectInspectionError(
      () =>
        simplifyPreview(harness.api, {
          batched: true,
          cursor,
        }),
      'stale-revision',
    )
  })

  it('validates batched fields and continuation tokens', () => {
    expect(validateInspectionQuery({ kind: 'simplify-preview', batched: true })).toEqual([])
    expect(validateInspectionQuery({ kind: 'simplify-preview', batched: false })).toEqual([])
    expect(
      validateInspectionQuery({
        kind: 'simplify-preview',
        batched: true,
        cursor: { revision: 0, offset: 64, token: 'v1.a.b' },
      }),
    ).toEqual([])
    expect(
      validateInspectionQuery({ kind: 'simplify-preview', batched: 'yes' }).length,
    ).toBeGreaterThan(0)
    expect(
      validateInspectionQuery({
        kind: 'simplify-preview',
        batched: true,
        cursor: { revision: 0, offset: 64 },
      }).length,
    ).toBeGreaterThan(0)
    expect(
      validateInspectionQuery({
        kind: 'simplify-preview',
        cursor: { revision: 0, offset: 64, token: 'v1.a.b' },
      }).length,
    ).toBeGreaterThan(0)
    expect(
      validateInspectionQuery({
        kind: 'primitive-segments-preview',
        segments: 8,
        batched: true,
        cursor: { revision: 0, offset: 64 },
      }).length,
    ).toBeGreaterThan(0)
  })
})

describe('batched primitive-segments-preview traversal and Meridian fixture', () => {
  it('covers 512, 513 and 1,592-part whole scopes including ungrouped, descendant, hidden and locked parts', () => {
    for (const count of [512, 513, 1592]) {
      const scene = scopedScene(count)
      const { api, session, view } = apiFor(scene.document)
      view.hidden = scene.hidden
      view.locked = scene.locked
      const beforeDoc = session.document
      const revision = session.revision

      const pages = traversePrimitive(api, { segments: 8 })
      const rows = pages.flatMap((page) => page.rows)
      expect(rows.map((row) => row.partId)).toEqual(
        scene.document.parts.map((part) => part.id),
      )
      expect(new Set(rows.map((row) => row.partId)).size).toBe(count)
      expect(pages.every((page) => page.scopePartCount === count)).toBe(true)
      expect(rows.find((row) => row.partId === 'p1')?.skipReason).toBe('hidden')
      expect(rows.find((row) => row.partId === 'p2')?.skipReason).toBe('locked')
      const totals = aggregatePrimitive(pages)
      expect(totals.skippedCount).toBe(count)
      expect(totals.skipReasonCounts).toEqual({
        hidden: 1,
        locked: 1,
        'unsupported-kind': count - 2,
      })
      expect(totals.savedTriangles).toBe(0)
      expect(session.document).toBe(beforeDoc)
      expect(session.revision).toBe(revision)
      expect(session.canUndo).toBe(false)
    }
  })

  it('pages deterministically, pins continuation and matches per-part probes on 1,592 Meridian parts at 8 segments', () => {
    const document = meridianDocument()
    expect(document.parts).toHaveLength(1592)
    const { api, session } = apiFor(document)
    const beforeDoc = session.document
    const revision = session.revision

    const firstRun = traversePrimitive(api, { segments: 8 })
    // Reset after the calibration pass and verify counters per page separately.
    const secondRun = traversePrimitive(api, { segments: 8 }, true)
    expect(
      firstRun.map((page) => ({
        rows: page.rows,
        totals: page.totals,
        nextCursor: page.nextCursor,
      })),
    ).toEqual(
      secondRun.map((page) => ({
        rows: page.rows,
        totals: page.totals,
        nextCursor: page.nextCursor,
      })),
    )
    for (const page of secondRun) {
      const calls = (
        page as PrimitiveSegmentsPreviewResult & { _calls?: number }
      )._calls!
      expect(calls).toBeGreaterThan(0)
      expect(calls).toBeLessThanOrEqual(MAX_PREVIEW_BATCH_PARTS)
      expect(page.rows.length).toBeLessThanOrEqual(MAX_INSPECTION_PAGE_ROWS)
      expect(utf8Bytes(page.rows)).toBeLessThanOrEqual(
        MAX_PRIMITIVE_SEGMENTS_PAGE_BYTES,
      )
    }
    const totalCalls = secondRun.reduce(
      (sum, page) =>
        sum +
        ((page as PrimitiveSegmentsPreviewResult & { _calls?: number })._calls ??
          0),
      0,
    )
    expect(totalCalls).toBeGreaterThanOrEqual(1592)
    expect(totalCalls).toBeLessThanOrEqual(1592 + secondRun.length)

    const rows = secondRun.flatMap((page) => page.rows)
    expect(rows).toHaveLength(1592)
    expect(new Set(rows.map((row) => row.partId)).size).toBe(1592)
    expect(secondRun.every((page) => page.scopePartCount === 1592)).toBe(true)

    const aggregate = aggregatePrimitive(secondRun)
    expect(aggregate).toMatchObject({
      savedTriangles: 0,
      eligibleCount: 0,
      skippedCount: 1490,
      unchangedCount: 102,
      skipReasonCounts: {
        'mapped-paint': 118,
        'unsupported-kind': 1341,
        'edited-mesh': 31,
      },
    })
    expect(
      Object.values(aggregate.skipReasonCounts ?? {}).reduce(
        (sum, count) => sum + count,
        0,
      ),
    ).toBe(aggregate.skippedCount)
    expect(aggregate.skippedCount + aggregate.unchangedCount).toBe(1592)
    expect(aggregate.beforeTriangles).toBe(aggregate.afterTriangles)

    // Per-part probes agree row for row and in every aggregate.
    const probeRows = document.parts.map(
      (part) =>
        primitivePreview(api, { partId: part.id, segments: 8 }).rows[0]!,
    )
    expect(probeRows.map((row) => row.partId)).toEqual(rows.map((row) => row.partId))
    expect(probeRows.map((row) => row.status)).toEqual(rows.map((row) => row.status))
    expect(probeRows.map((row) => row.skipReason)).toEqual(rows.map((row) => row.skipReason))
    // Explicit aggregate parity from rows (independent of paging).
    const probeTotals = probeRows.reduce(
      (totals, row) => {
        if (row.status === 'skipped') {
          const reason = row.skipReason!
          totals.skipReasonCounts[reason] =
            (totals.skipReasonCounts[reason] ?? 0) + 1
        } else {
          totals.beforeTriangles += row.before.triangles
          totals.afterTriangles += row.after!.triangles
        }
        return totals
      },
      {
        beforeTriangles: 0,
        afterTriangles: 0,
        skipReasonCounts: {} as Record<string, number>,
      },
    )
    expect(aggregate.beforeTriangles).toBe(probeTotals.beforeTriangles)
    expect(aggregate.afterTriangles).toBe(probeTotals.afterTriangles)
    expect(aggregate.skipReasonCounts).toEqual(probeTotals.skipReasonCounts)

    // Read-only: no document, revision or history movement.
    expect(session.document).toBe(beforeDoc)
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(false)
  })

  it('covers the 1,592-part Meridian fixture for simplify-preview with zero savings and all unchanged', () => {
    const document = meridianDocument()
    expect(document.parts).toHaveLength(1592)
    const { api, session } = apiFor(document)
    const beforeDoc = session.document
    const revision = session.revision
    const pages = traverseSimplify(api, {})
    const rows = pages.flatMap((page) => page.rows)
    expect(rows).toHaveLength(1592)
    expect(new Set(rows.map((row) => row.partId)).size).toBe(1592)
    expect(pages.every((page) => page.scopePartCount === 1592)).toBe(true)
    expect(rows.every((row) => row.status === 'unchanged')).toBe(true)
    const aggregate = aggregateSimplify(pages)
    expect(aggregate).toEqual({
      beforeTriangles: 65940,
      afterTriangles: 65940,
      savedTriangles: 0,
      simplifiableCount: 0,
      skippedCount: 0,
      unchangedCount: 1592,
    })
    expect(session.document).toBe(beforeDoc)
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(false)
  })

  it('rejects query, revision and project mismatches for primitive continuations', () => {
    const scene = scopedScene(513)
    const harness = apiFor(scene.document)
    const first = primitivePreview(harness.api, { batched: true, segments: 8 })
    const cursor = first.nextCursor!
    expect(cursor.token).toBeDefined()
    expectInspectionError(
      () =>
        primitivePreview(harness.api, {
          batched: true,
          segments: 16,
          cursor,
        }),
      'invalid-arguments',
    )
    expectInspectionError(
      () =>
        primitivePreview(harness.api, {
          batched: true,
          segments: 8,
          cursor: { ...cursor, revision: cursor.revision + 1 },
        }),
      'stale-revision',
    )
    const other = apiFor(scene.document)
    expectInspectionError(
      () =>
        primitivePreview(other.api, {
          batched: true,
          segments: 8,
          cursor,
        }),
      'stale-revision',
    )
  })

  it('preserves existing history while traversing both batched analyses', () => {
    const document = createProject({
      id: 'history-preview',
      name: 'History preview',
      parts: [splitRectPart('rect'), cylinderPart('cyl', 16)],
    })
    const { api, session } = apiFor(document)
    const applied = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      commands: [
        {
          type: 'transform-part',
          partId: 'rect',
          position: { x: 2, y: 0, z: 0 },
        },
      ],
    })
    expect(applied.ok).toBe(true)
    const beforeDoc = session.document
    const revision = session.revision
    expect(session.canUndo).toBe(true)
    traverseSimplify(api, {})
    traversePrimitive(api, { segments: 8 })
    expect(session.document).toBe(beforeDoc)
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(false)
    expect(session.document).toEqual(document)
  })
})
