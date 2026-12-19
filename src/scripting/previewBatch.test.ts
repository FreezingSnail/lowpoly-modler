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
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'

import {
  createGroup,
  createPart,
  createProject,
  validateProjectDocument,
  type Face,
  type GroupRecord,
  type PartRecord,
  type ProjectDocument,
  type Rgba,
  type Transform,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartViewState, type PartViewState } from '../editor/editability'
import { createBoxMesh, createPrimitivePart } from '../editor/primitives'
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

// --- render_scene previewBatch deletion, replacement and hierarchy (4m0.7) ---
const PREVIEW_FIXED_CAMERA = {
  position: { x: 8, y: 6, z: 10 },
  target: { x: 0, y: 1, z: 0 },
  fovDegrees: 42,
}
const PREVIEW_SHARED_TEXTURE = 'texture-preview-shared'

class PreviewCaptureRenderer {
  outputColorSpace = ''
  signature = 0
  renders = 0
  last = {
    partIds: [] as string[],
    matrices: new Map<string, number[]>(),
    vertexCounts: new Map<string, number>(),
    colors: new Map<string, string>(),
    mapped: new Map<string, boolean>(),
  }

  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(scene: THREE.Scene): void {
    this.renders += 1
    scene.updateMatrixWorld(true)
    let hash = 2166136261 >>> 0
    const mix = (value: number): void => {
      const rounded = Number.isFinite(value) ? Math.round(value * 1000) : 0
      hash = Math.imul(hash ^ (rounded & 0xffff), 16777619) >>> 0
    }
    const partIds: string[] = []
    const matrices = new Map<string, number[]>()
    const vertexCounts = new Map<string, number>()
    const colors = new Map<string, string>()
    const mapped = new Map<string, boolean>()
    scene.traverse((object) => {
      if (!(object instanceof THREE.Mesh) || typeof object.userData.partId !== 'string') {
        return
      }
      const partId = object.userData.partId
      partIds.push(partId)
      const matrix = [...object.matrixWorld.elements]
      matrices.set(partId, matrix)
      for (const char of partId) mix(char.charCodeAt(0))
      for (const element of matrix) mix(element)
      const positions = object.geometry.getAttribute('position') as THREE.BufferAttribute | undefined
      const count = positions?.count ?? 0
      vertexCounts.set(partId, count)
      if (positions !== undefined) {
        for (let index = 0; index < positions.count; index += 1) {
          mix(positions.getX(index))
          mix(positions.getY(index))
          mix(positions.getZ(index))
        }
      }
      const materials = Array.isArray(object.material) ? object.material : [object.material]
      let colorKey = ''
      let isMapped = false
      for (const candidate of materials) {
        const shader = candidate as THREE.ShaderMaterial
        const color = shader.uniforms?.uColor?.value as THREE.Color | undefined
        if (color !== undefined) {
          const rgb = [color.r, color.g, color.b].map((channel) =>
            Math.round(channel * 255),
          )
          colorKey += rgb.join(',')
          for (const channel of rgb) mix(channel)
        }
        const material = candidate as THREE.MeshBasicMaterial & {
          uniforms?: Record<string, { value?: unknown }>
        }
        if (
          material.map !== null
          && material.map !== undefined
          || material.uniforms?.uMap?.value !== null && material.uniforms?.uMap?.value !== undefined
          || material.uniforms?.uTexture?.value !== null && material.uniforms?.uTexture?.value !== undefined
        ) {
          isMapped = true
          mix(1)
        }
      }
      colors.set(partId, colorKey)
      mapped.set(partId, isMapped)
    })
    this.signature = hash
    this.last = { partIds, matrices, vertexCounts, colors, mapped }
  }
  readRenderTargetPixels(
    _target: unknown,
    _x: number,
    _y: number,
    width: number,
    height: number,
    out: Uint8Array,
  ): void {
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const offset = pixel * 4
      out[offset] = this.signature & 0xff
      out[offset + 1] = (this.signature >>> 8) & 0xff
      out[offset + 2] = (this.signature >>> 16) & 0xff
      out[offset + 3] = 255
    }
  }
  dispose(): void {}
  forceContextLoss(): void {}
}

function previewStubCanvas(): void {
  vi.stubGlobal('document', { createElement: () => ({}) })
}

function previewGroupAt(
  id: string,
  parentGroupId: string | null,
  position = { x: 0, y: 0, z: 0 },
): GroupRecord {
  return createGroup({
    id,
    name: id,
    parentGroupId,
    transform: {
      ...transformAt(position),
    },
  })
}

function previewBoxPart(
  id: string,
  options: {
    parentGroupId?: string | null
    position?: { x: number; y: number; z: number }
    baseColor?: Rgba
    textureId?: string
  } = {},
): PartRecord {
  const source = createBoxMesh({
    idPrefix: id,
    baseColor: options.baseColor ?? [120, 120, 120, 255],
  })
  const textureId = options.textureId
  const mesh =
    textureId === undefined
      ? source
      : {
          ...source,
          faces: source.faces.map((face, index) =>
            index === 0
              ? {
                  ...face,
                  textureId,
                  slot: 0,
                  uvs: [
                    { u: 0, v: 0 },
                    { u: 1, v: 0 },
                    { u: 1, v: 1 },
                    { u: 0, v: 1 },
                  ],
                }
              : face,
          ),
        }
  return createPart({
    id,
    name: id,
    parentGroupId: options.parentGroupId ?? null,
    transform: transformAt(options.position ?? { x: 0, y: 0.5, z: 0 }),
    mesh,
  })
}

function previewKey(frame: number) {
  return {
    frame,
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
  }
}

function previewScene(): ProjectDocument {
  const rock = previewBoxPart('part-rock', {
    parentGroupId: 'group-nest',
    baseColor: [90, 100, 110, 255],
    textureId: PREVIEW_SHARED_TEXTURE,
  })
  const reef = previewBoxPart('part-reef', {
    parentGroupId: 'group-west',
    position: { x: 0, y: 0.5, z: 0 },
    baseColor: [50, 120, 130, 255],
    textureId: PREVIEW_SHARED_TEXTURE,
  })
  const critter = previewBoxPart('part-critter', {
    position: { x: 1.5, y: 0.5, z: 0 },
    baseColor: [200, 180, 60, 255],
  })
  const debris = previewBoxPart('part-debris', {
    parentGroupId: 'group-scrap',
    position: { x: 0, y: 0.5, z: 0 },
    baseColor: [130, 80, 70, 255],
  })
  return createProject({
    id: 'project-preview-4m0-7',
    name: 'Preview deletion replacement hierarchy',
    groups: [
      previewGroupAt('group-root', null),
      previewGroupAt('group-east', 'group-root', { x: 2, y: 0, z: 0 }),
      previewGroupAt('group-nest', 'group-east', { x: 0.5, y: 0, z: 0 }),
      previewGroupAt('group-west', 'group-root', { x: -2, y: 0, z: 0 }),
      previewGroupAt('group-dest', 'group-root', { x: 0.5, y: 0, z: 0 }),
      previewGroupAt('group-scrap', 'group-root', { x: 0, y: 0, z: 2 }),
    ],
    parts: [rock, reef, critter, debris],
    textures: [
      {
        id: PREVIEW_SHARED_TEXTURE,
        ownerPartId: 'part-rock',
        width: 2,
        height: 2,
        pixels: Uint8Array.of(
          10, 20, 30, 255,
          40, 50, 60, 255,
          70, 80, 90, 255,
          100, 110, 120, 255,
        ),
      },
    ],
    clips: [
      {
        id: 'clip-scene',
        name: 'Scene clip',
        endFrame: 24,
        loop: false,
        tracks: [
          { nodeId: 'part-critter', keys: [previewKey(0), previewKey(12)] },
        ],
      },
      {
        id: 'clip-reef',
        name: 'Reef clip',
        endFrame: 24,
        loop: false,
        tracks: [{ nodeId: 'part-reef', keys: [previewKey(0)] }],
      },
    ],
  })
}

function previewHarness(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const view = { locked: [...lockedPartIds], renders: [] as PreviewCaptureRenderer[] }
  const api = createLiveEditorApi({
    session,
    getPartViewState: () =>
      createPartViewState({ lockedPartIds: view.locked }),
    renderOptions: {
      rendererFactory: () => {
        const renderer = new PreviewCaptureRenderer()
        view.renders.push(renderer)
        return renderer as unknown as THREE.WebGLRenderer
      },
    },
  })
  const lastRenderer = (): PreviewCaptureRenderer =>
    view.renders[view.renders.length - 1]!
  return { api, session, view, lastRenderer }
}

function previewRequest(
  commands: unknown[],
  baseRevision = 0,
  over: Record<string, unknown> = {},
) {
  return {
    baseRevision,
    width: 64,
    height: 64,
    camera: PREVIEW_FIXED_CAMERA,
    previewBatch: { dslVersion: 1, baseRevision, commands },
    ...over,
  }
}

describe('render_scene previewBatch deletion, replacement and hierarchy (4m0.7)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('previews same-id delete+add replacement, rejects digest mismatch and matches commit at a fixed camera', async () => {
    previewStubCanvas()
    const start = previewScene()
    const { api, session, view, lastRenderer } = previewHarness(start)
    const commands = [
      { type: 'delete-part', partId: 'part-rock' },
      {
        type: 'add-part',
        partId: 'part-rock',
        primitive: 'box',
        position: { x: 0.6, y: 0.5, z: 0.2 },
        name: 'Replacement rock',
        baseColor: [220, 40, 20, 255],
      },
    ]
    const preview = await api.renderScene(previewRequest(commands))
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(preview.previewDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(preview.revision).toBe(0)
    expect(view.renders).toHaveLength(1)
    const previewFrame = lastRenderer().last
    expect(previewFrame.partIds).toContain('part-rock')
    expect(previewFrame.partIds).toEqual(
      expect.arrayContaining(['part-rock', 'part-reef', 'part-critter', 'part-debris']),
    )
    expect(previewFrame.colors.get('part-rock')).not.toBe('')
    expect(previewFrame.matrices.get('part-rock')![12]).toBeCloseTo(0.6, 6)
    const previewSignature = lastRenderer().signature

    // Preview leaves committed document, revision, history and digest source untouched.
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(start.parts.find((part) => part.id === 'part-rock')?.name).toBe('part-rock')

    // Changed replacement content cannot reuse the preview digest.
    const tampered = commands.map((command) =>
      command.type === 'add-part'
        ? { ...command, baseColor: [5, 6, 7, 255] }
        : command,
    )
    const mismatch = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      previewDigest: preview.previewDigest,
      commands: tampered,
    })
    expect(mismatch.ok ? [] : mismatch.issues).toContainEqual(
      expect.objectContaining({
        code: 'digest-mismatch',
        path: 'previewDigest',
        field: 'previewDigest',
      }),
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)

    // Commit the exact previewed batch, then render the same fixed camera.
    const committed = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      previewDigest: preview.previewDigest,
      commands,
    })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    if (committed.ok) {
      expect(committed.affected.partIds).toContain('part-rock')
    }
    const committedRender = await api.renderScene({
      baseRevision: session.revision,
      width: 64,
      height: 64,
      camera: PREVIEW_FIXED_CAMERA,
    })
    expect(committedRender.ok).toBe(true)
    if (!committedRender.ok) return
    const committedFrame = lastRenderer().last
    expect(committedRender.png).toBe(preview.png)
    expect(committedFrame.partIds).toEqual(previewFrame.partIds)
    expect(committedFrame.matrices).toEqual(previewFrame.matrices)
    expect(lastRenderer().signature).toBe(previewSignature)

    // One undo returns the original document object and record.
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('previews delete-group subtree and reparent hierarchy moves with indexed guards and commit parity', async () => {
    previewStubCanvas()
    const start = previewScene()
    const harness = previewHarness(start)
    const { api, session, view, lastRenderer } = harness

    // Empty-only default still rejects a non-empty group before rendering.
    const nonEmpty = await api.renderScene(
      previewRequest([{ type: 'delete-group', groupId: 'group-scrap' }]),
    )
    expect(nonEmpty).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!nonEmpty.ok) expect(nonEmpty.message).toContain('commands[0].groupId')
    expect(view.renders).toHaveLength(0)

    // Subtree requires the delete-group-preview revision pin.
    const missingPin = await api.renderScene(
      previewRequest([
        { type: 'delete-group', groupId: 'group-scrap', subtree: true },
      ]),
    )
    expect(missingPin).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!missingPin.ok) {
      expect(missingPin.message).toContain('commands[0].previewRevision')
    }
    expect(view.renders).toHaveLength(0)

    const commands = [
      {
        type: 'reparent-node',
        nodeId: 'part-rock',
        parentGroupId: 'group-dest',
      },
      {
        type: 'transform-group',
        groupId: 'group-dest',
        position: { x: 4, y: 0, z: 0 },
      },
      {
        type: 'delete-group',
        groupId: 'group-scrap',
        subtree: true,
        previewRevision: 0,
      },
    ]
    const preview = await api.renderScene(previewRequest(commands))
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(view.renders).toHaveLength(1)
    const previewFrame = lastRenderer().last
    expect(previewFrame.partIds).not.toContain('part-debris')
    expect(previewFrame.partIds).toContain('part-rock')
    // group-dest at x=4 plus reparent-local compensation x=2 -> world x=6.
    expect(previewFrame.matrices.get('part-rock')![12]).toBeCloseTo(6, 6)

    // Hierarchy and descendant remain untouched in the committed document.
    expect(session.document).toBe(start)
    expect(start.parts.find((part) => part.id === 'part-rock')?.parentGroupId).toBe(
      'group-nest',
    )
    expect(start.groups.some((group) => group.id === 'group-scrap')).toBe(true)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const committed = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      previewDigest: preview.previewDigest,
      commands,
    })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    const moved = session.document.parts.find((part) => part.id === 'part-rock')!
    expect(moved.parentGroupId).toBe('group-dest')
    expect(session.document.groups.some((group) => group.id === 'group-scrap')).toBe(false)
    expect(session.document.parts.some((part) => part.id === 'part-debris')).toBe(false)
    expect(validateProjectDocument(session.document)).toEqual([])

    const committedRender = await api.renderScene({
      baseRevision: session.revision,
      width: 64,
      height: 64,
      camera: PREVIEW_FIXED_CAMERA,
    })
    expect(committedRender.ok).toBe(true)
    if (!committedRender.ok) return
    expect(committedRender.png).toBe(preview.png)
    expect(lastRenderer().last.matrices).toEqual(previewFrame.matrices)
    expect(lastRenderer().last.partIds).toEqual(previewFrame.partIds)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('previews keyed removal and shared-texture ownership cleanup atomically', async () => {
    previewStubCanvas()
    const start = previewScene()
    const { api, session, view, lastRenderer } = previewHarness(start)
    const commands = [
      { type: 'delete-part', partId: 'part-rock' },
      { type: 'delete-part', partId: 'part-critter' },
    ]
    const preview = await api.renderScene(previewRequest(commands))
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    expect(view.renders).toHaveLength(1)
    const previewFrame = lastRenderer().last
    expect(previewFrame.partIds).not.toContain('part-rock')
    expect(previewFrame.partIds).not.toContain('part-critter')
    expect(previewFrame.partIds).toContain('part-reef')
    expect(previewFrame.mapped.get('part-reef')).toBe(true)

    // Original keys, texture owner and clip arrays are untouched by preview.
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(start.textures.find((texture) => texture.id === PREVIEW_SHARED_TEXTURE)?.ownerPartId).toBe(
      'part-rock',
    )
    expect(start.clips.find((clip) => clip.id === 'clip-scene')?.tracks).toHaveLength(1)
    expect(start.clips.find((clip) => clip.id === 'clip-reef')?.tracks).toHaveLength(1)

    const committed = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      previewDigest: preview.previewDigest,
      commands,
    })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    expect(validateProjectDocument(session.document)).toEqual([])
    expect(session.document.parts.some((part) => part.id === 'part-rock')).toBe(false)
    expect(session.document.parts.some((part) => part.id === 'part-critter')).toBe(false)
    // Shared texture re-owned by the surviving referencing part; private track stays.
    expect(session.document.textures.find((texture) => texture.id === PREVIEW_SHARED_TEXTURE)?.ownerPartId).toBe(
      'part-reef',
    )
    expect(session.document.clips.find((clip) => clip.id === 'clip-scene')?.tracks).toEqual([])
    expect(session.document.clips.find((clip) => clip.id === 'clip-reef')?.tracks).toHaveLength(1)

    const committedRender = await api.renderScene({
      baseRevision: session.revision,
      width: 64,
      height: 64,
      camera: PREVIEW_FIXED_CAMERA,
    })
    expect(committedRender.ok).toBe(true)
    if (!committedRender.ok) return
    expect(committedRender.png).toBe(preview.png)
    expect(lastRenderer().last.mapped).toEqual(previewFrame.mapped)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.document.textures.find((texture) => texture.id === PREVIEW_SHARED_TEXTURE)?.ownerPartId).toBe(
      'part-rock',
    )
    expect(session.document.clips.find((clip) => clip.id === 'clip-scene')?.tracks).toHaveLength(1)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a locked target at the indexed command without rendering or mutating', async () => {
    previewStubCanvas()
    const start = previewScene()
    const { api, session, view } = previewHarness(start, ['part-rock'])

    const lockedDelete = await api.renderScene(
      previewRequest([{ type: 'delete-part', partId: 'part-rock' }]),
    )
    expect(lockedDelete).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!lockedDelete.ok) {
      expect(lockedDelete.message).toContain('commands[0].partId')
      expect(lockedDelete.message).toContain('locked')
    }
    expect(view.renders).toHaveLength(0)

    const lockedReparent = await api.renderScene(
      previewRequest([
        {
          type: 'reparent-node',
          nodeId: 'part-rock',
          parentGroupId: 'group-dest',
        },
      ]),
    )
    expect(lockedReparent).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!lockedReparent.ok) {
      expect(lockedReparent.message).toContain('commands[0].nodeId')
      expect(lockedReparent.message).toContain('locked')
    }
    expect(view.renders).toHaveLength(0)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rejects late failures and unsupported mixtures at the indexed command before rendering', async () => {
    previewStubCanvas()
    const start = previewScene()
    const { api, session, view } = previewHarness(start)

    const lateFailure = await api.renderScene(
      previewRequest([
        { type: 'delete-part', partId: 'part-rock' },
        { type: 'delete-part', partId: 'part-missing' },
      ]),
    )
    expect(lateFailure).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!lateFailure.ok) expect(lateFailure.message).toContain('commands[1].partId')

    const unsupported = await api.renderScene(
      previewRequest([
        { type: 'delete-part', partId: 'part-rock' },
        { type: 'delete-clip', clipId: 'clip-scene' },
      ]),
    )
    expect(unsupported).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!unsupported.ok) expect(unsupported.message).toContain('commands[1].type')

    // Both fail before any renderer is created and leak no candidate state.
    expect(view.renders).toHaveLength(0)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('invalidates stale preview batches, subtree pins and generation-bound digests', async () => {
    previewStubCanvas()
    const start = previewScene()
    const { api, session, view } = previewHarness(start)
    const commands = [{ type: 'delete-part', partId: 'part-rock' }]
    const preview = await api.renderScene(previewRequest(commands))
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    const digest = preview.previewDigest

    // A committed edit advances the revision: rendering the old envelope is
    // stale before planning; reusing the old digest is stale before apply.
    const edited = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        { type: 'transform-part', partId: 'part-reef', position: { x: -3, y: 0.5, z: 0 } },
      ],
    })
    expect(edited.ok).toBe(true)
    const rendersBefore = view.renders.length
    const stalePreview = await api.renderScene(previewRequest(commands, 0))
    expect(stalePreview).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(view.renders).toHaveLength(rendersBefore)
    const staleCommit = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      previewDigest: digest,
      commands,
    })
    expect(staleCommit).toMatchObject({ ok: false, code: 'stale-revision' })

    // A delete-group subtree pin from the older revision is indexed stale.
    const stalePin = await api.renderScene(
      previewRequest(
        [
          {
            type: 'delete-group',
            groupId: 'group-scrap',
            subtree: true,
            previewRevision: 0,
          },
        ],
        session.revision,
      ),
    )
    expect(stalePin).toMatchObject({ ok: false, code: 'invalid-arguments' })
    if (!stalePin.ok) {
      expect(stalePin.message).toContain('commands[0].previewRevision')
    }

    // Project replacement changes generation: even repricing the envelope to
    // the fresh revision cannot reuse the old digest, and the document stays put.
    session.replaceDocument(previewScene())
    const replaced = session.document
    const restored = await api.renderScene(
      previewRequest(commands, session.revision),
    )
    expect(restored.ok).toBe(true)
    if (!restored.ok) return
    expect(restored.previewDigest).not.toBe(digest)
    const oldDigest = api.execute({
      dslVersion: 1,
      baseRevision: session.revision,
      previewDigest: digest,
      commands,
    })
    expect(oldDigest.ok ? [] : oldDigest.issues).toContainEqual(
      expect.objectContaining({
        code: 'digest-mismatch',
        path: 'previewDigest',
        field: 'previewDigest',
      }),
    )
    expect(session.document).toBe(replaced)
  })
})

describe('render_scene previewBatch demo (4m0.7)', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('replaces a static rock in one transaction: candidate and untouched scene, matching fixed view, one undo', async () => {
    previewStubCanvas()
    const start = previewScene()
    const { api, session, view, lastRenderer } = previewHarness(start)
    const pngHash = (png: string): string =>
      createHash('sha256').update(Buffer.from(png, 'base64')).digest('hex')

    const untouched = await api.renderScene({
      baseRevision: 0,
      width: 64,
      height: 64,
      camera: PREVIEW_FIXED_CAMERA,
    })
    expect(untouched.ok).toBe(true)
    if (!untouched.ok) return
    const untouchedHash = pngHash(untouched.png)
    const untouchedFrame = lastRenderer().last

    const commands = [
      { type: 'delete-part', partId: 'part-rock' },
      {
        type: 'add-part',
        partId: 'part-rock',
        primitive: 'box',
        position: { x: 0.6, y: 0.5, z: 0.2 },
        name: 'Replacement rock',
        baseColor: [220, 40, 20, 255],
      },
    ]
    const preview = await api.renderScene(previewRequest(commands))
    expect(preview.ok).toBe(true)
    if (!preview.ok) return
    const candidateHash = pngHash(preview.png)
    const candidateFrame = lastRenderer().last
    expect(candidateHash).not.toBe(untouchedHash)
    expect(new Set(candidateFrame.partIds)).toEqual(new Set(untouchedFrame.partIds))
    expect(candidateFrame.matrices.get('part-rock')).not.toEqual(
      untouchedFrame.matrices.get('part-rock'),
    )
    // The committed scene is still the untouched original before acceptance.
    expect(session.document).toBe(start)
    expect(start.parts.find((part) => part.id === 'part-rock')?.name).toBe('part-rock')
    expect(start.parts.find((part) => part.id === 'part-rock')?.position).toEqual({
      x: 0,
      y: 0.5,
      z: 0,
    })
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)

    const committed = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      previewDigest: preview.previewDigest,
      commands,
    })
    expect(committed).toMatchObject({ ok: true, revision: 1 })
    const committedRender = await api.renderScene({
      baseRevision: session.revision,
      width: 64,
      height: 64,
      camera: PREVIEW_FIXED_CAMERA,
    })
    expect(committedRender.ok).toBe(true)
    if (!committedRender.ok) return
    const committedHash = pngHash(committedRender.png)
    expect(committedHash).toBe(candidateHash)
    expect(lastRenderer().last.matrices).toEqual(candidateFrame.matrices)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)

    console.log(
      `demo 4m0.7: static rock replaced in one transaction; previewDigest=${preview.previewDigest}; ` +
      `untouchedScenePngSha256=${untouchedHash}; candidatePngSha256=${candidateHash}; ` +
      `committedFixedViewPngSha256=${committedHash}; committedViewMatchesPreview=${committedHash === candidateHash}; ` +
      `rendersCaptured=${view.renders.length}; oneUndoRestoredOriginal=${session.document === start}`,
    )
  })
})
