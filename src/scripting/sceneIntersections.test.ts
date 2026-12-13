import { describe, expect, it } from 'vitest'
import * as THREE from 'three'

import {
  createGroup,
  createIdentityTransform,
  createProject,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from '../editor/document'
import { createPrimitivePart } from '../editor/primitives'
import { createPartWorldMatrix } from '../viewport/meshGeometry'
import {
  InspectionError,
  MAX_INSPECTION_PAGE_ROWS,
  type IntersectionsInspectionResult,
  type SceneInspectionCursor,
} from './editDsl'
import {
  inspectIntersections,
  type IntersectionInspectionStats,
} from './sceneIntersections'

const REV = 3

function boxPart(
  id: string,
  position: Vec3,
  options: {
    rotationY?: number
    scale?: Vec3
    parentGroupId?: string | null
  } = {},
): PartRecord {
  const transform = createIdentityTransform()
  transform.position = position
  if (options.scale !== undefined) {
    transform.scale = options.scale
  }
  if (options.rotationY !== undefined && options.rotationY !== 0) {
    const half = (options.rotationY * Math.PI) / 360
    transform.rotation = { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
  }
  return createPrimitivePart({
    id,
    name: id,
    kind: 'box',
    transform,
    parentGroupId: options.parentGroupId ?? null,
  })
}

function project(
  parts: PartRecord[],
  groups: ProjectDocument['groups'] = [],
): ProjectDocument {
  return createProject({ id: 'project-f07', name: 'F07', groups, parts })
}

function denseProject(count: number): ProjectDocument {
  return project(
    Array.from({ length: count }, (_, index) =>
      boxPart(`p${index}`, { x: 0, y: 0, z: 0 }),
    ),
  )
}

function separatedProject(count: number): ProjectDocument {
  return project(
    Array.from({ length: count }, (_, index) =>
      boxPart(`p${index}`, { x: index * 3, y: 0, z: 0 }),
    ),
  )
}

function freshStats(): IntersectionInspectionStats {
  return {
    pairTests: 0,
    qualifyingPairs: 0,
    skippedPairs: 0,
    penetrationComputations: 0,
    peakRetainedRows: 0,
  }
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

interface OracleRow {
  pairId: string
  penetration: { axis: 'x' | 'y' | 'z'; depth: number }
}

/**
 * Brute-force oracle: every scoped first/second pair in lexicographic
 * order whose exact world AABBs overlap (same definition as the broad
 * phase), with penetration recomputed from those AABBs.
 */
function oracleRows(
  document: ProjectDocument,
  nodeIds?: string[],
): OracleRow[] {
  const bounds = document.parts.map((part) => {
    const matrix = createPartWorldMatrix(part, document)
    const min = { x: Infinity, y: Infinity, z: Infinity }
    const max = { x: -Infinity, y: -Infinity, z: -Infinity }
    for (const vertex of part.mesh.vertices) {
      const point = new THREE.Vector3(
        vertex.position.x,
        vertex.position.y,
        vertex.position.z,
      ).applyMatrix4(matrix)
      min.x = Math.min(min.x, point.x)
      min.y = Math.min(min.y, point.y)
      min.z = Math.min(min.z, point.z)
      max.x = Math.max(max.x, point.x)
      max.y = Math.max(max.y, point.y)
      max.z = Math.max(max.z, point.z)
    }
    return { min, max }
  })
  const selected =
    nodeIds === undefined
      ? null
      : new Set(
          nodeIds.map((id) =>
            document.parts.findIndex((part) => part.id === id),
          ),
        )
  const rows: OracleRow[] = []
  for (let first = 0; first < bounds.length; first += 1) {
    for (let second = first + 1; second < bounds.length; second += 1) {
      if (
        selected !== null &&
        !selected.has(first) &&
        !selected.has(second)
      ) {
        continue
      }
      const a = bounds[first]
      const b = bounds[second]
      const eps = 1e-7
      const overlaps =
        a.max.x >= b.min.x - eps &&
        b.max.x >= a.min.x - eps &&
        a.max.y >= b.min.y - eps &&
        b.max.y >= a.min.y - eps &&
        a.max.z >= b.min.z - eps &&
        b.max.z >= a.min.z - eps
      if (!overlaps) {
        continue
      }
      const depth = {
        x: Math.max(0, Math.min(a.max.x, b.max.x) - Math.max(a.min.x, b.min.x)),
        y: Math.max(0, Math.min(a.max.y, b.max.y) - Math.max(a.min.y, b.min.y)),
        z: Math.max(0, Math.min(a.max.z, b.max.z) - Math.max(a.min.z, b.min.z)),
      }
      const penetration =
        depth.x <= depth.y && depth.x <= depth.z
          ? { axis: 'x' as const, depth: depth.x }
          : depth.y <= depth.z
            ? { axis: 'y' as const, depth: depth.y }
            : { axis: 'z' as const, depth: depth.z }
      rows.push({
        pairId: `${document.parts[first].id}::${document.parts[second].id}`,
        penetration,
      })
    }
  }
  return rows
}

function collectPages(
  document: ProjectDocument,
  nodeIds?: string[],
): {
  pages: IntersectionsInspectionResult[]
  statsList: IntersectionInspectionStats[]
} {
  const pages: IntersectionsInspectionResult[] = []
  const statsList: IntersectionInspectionStats[] = []
  let cursor: SceneInspectionCursor | undefined
  for (let guard = 0; guard < 10000; guard += 1) {
    const stats = freshStats()
    const page = inspectIntersections(
      document,
      REV,
      {
        kind: 'intersections',
        ...(nodeIds !== undefined ? { nodeIds } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
      },
      stats,
    )
    pages.push(page)
    statsList.push(stats)
    if (page.nextCursor === null) {
      return { pages, statsList }
    }
    cursor = page.nextCursor
  }
  throw new Error('pagination did not terminate')
}

/**
 * Walk every page and require exact equality with the brute-force oracle:
 * pair order, penetration, next cursors, and bounded retention counts.
 */
function expectPagesMatchOracle(
  document: ProjectDocument,
  nodeIds?: string[],
): ReturnType<typeof collectPages> & { oracle: OracleRow[] } {
  const oracle = oracleRows(document, nodeIds)
  const { pages, statsList } = collectPages(document, nodeIds)
  const items = pages.flatMap((page) => page.items)

  expect(items.map((item) => item.pairId)).toEqual(
    oracle.map((row) => row.pairId),
  )
  expect(items.map((item) => item.penetration)).toEqual(
    oracle.map((row) => row.penetration),
  )

  let offset = 0
  pages.forEach((page, pageIndex) => {
    expect(page.kind).toBe('intersections')
    expect(page.revision).toBe(REV)
    expect(page.items.map((item) => item.pairId)).toEqual(
      oracle
        .slice(offset, offset + MAX_INSPECTION_PAGE_ROWS)
        .map((row) => row.pairId),
    )
    const encountered = Math.min(oracle.length, offset + MAX_INSPECTION_PAGE_ROWS + 1)
    const stats = statsList[pageIndex]
    expect(stats.qualifyingPairs).toBe(encountered)
    expect(stats.skippedPairs).toBe(Math.min(offset, encountered))
    expect(stats.penetrationComputations).toBe(page.items.length)
    expect(stats.peakRetainedRows).toBe(page.items.length)
    expect(stats.peakRetainedRows).toBeLessThanOrEqual(
      MAX_INSPECTION_PAGE_ROWS + 1,
    )
    expect(page.nextCursor).toEqual(
      offset + page.items.length < oracle.length
        ? { revision: REV, offset: offset + page.items.length }
        : null,
    )
    offset += page.items.length
  })
  expect(offset).toBe(oracle.length)
  return { pages, statsList, oracle }
}

describe('inspectIntersections bounded paging (F07)', () => {
  it('bounds first/middle/last dense pages to page+1 stops and matches oracle', () => {
    const document = denseProject(24) // 276 overlapping pairs
    const { pages, statsList, oracle } = expectPagesMatchOracle(document)
    expect(oracle).toHaveLength(276)
    expect(pages).toHaveLength(5)
    expect(pages.map((page) => page.items.length)).toEqual([
      64, 64, 64, 64, 20,
    ])

    // First page stops after page plus one extra qualifying hit.
    expect(statsList[0]).toEqual({
      pairTests: 65,
      qualifyingPairs: 65,
      skippedPairs: 0,
      penetrationComputations: 64,
      peakRetainedRows: 64,
    })
    // Middle page (offset 128) counts skipped rows without retaining
    // them or computing penetration for them.
    expect(statsList[2].pairTests).toBe(193)
    expect(statsList[2].qualifyingPairs).toBe(193)
    expect(statsList[2].skippedPairs).toBe(128)
    expect(statsList[2].penetrationComputations).toBe(64)
    expect(statsList[2].peakRetainedRows).toBe(64)
    // Last page exhausts the enumeration counting all prior pairs.
    expect(statsList[4].pairTests).toBe(276)
    expect(statsList[4].qualifyingPairs).toBe(276)
    expect(statsList[4].skippedPairs).toBe(256)
    expect(statsList[4].penetrationComputations).toBe(20)
    expect(statsList[4].peakRetainedRows).toBe(20)

    for (const page of pages) {
      for (const item of page.items) {
        expect(item.status).toBe('intersecting')
        expect(item.triangleIntersections).toBeGreaterThan(0)
        expect(item.point).not.toBeNull()
      }
    }
  })

  it('returns empty/single results and exhausts separated grids', () => {
    expectPagesMatchOracle(project([]))
    expectPagesMatchOracle(project([boxPart('only', { x: 0, y: 0, z: 0 })]))

    const separated = separatedProject(30)
    const { pages, statsList, oracle } = expectPagesMatchOracle(separated)
    expect(oracle).toHaveLength(0)
    expect(pages).toHaveLength(1)
    expect(pages[0].items).toEqual([])
    expect(pages[0].nextCursor).toBeNull()
    expect(statsList[0].pairTests).toBe((30 * 29) / 2)
    expect(statsList[0].qualifyingPairs).toBe(0)
    expect(statsList[0].peakRetainedRows).toBe(0)

    // Empty scope: no pair is enumerated at all.
    const emptyScope = collectPages(separated, [])
    expect(emptyScope.pages[0].items).toEqual([])
    expect(emptyScope.statsList[0].pairTests).toBe(0)
  })

  it('tests at most n-1 pairs for one selected index at any position', () => {
    const separated = separatedProject(30)
    for (const id of ['p0', 'p15', 'p29']) {
      const { statsList } = collectPages(separated, [id])
      expect(statsList[0].pairTests).toBeLessThanOrEqual(29)
      expect(statsList[0].pairTests).toBe(29)
      expect(statsList[0].qualifyingPairs).toBe(0)
    }

    const dense = denseProject(30)
    const scoped = expectPagesMatchOracle(dense, ['p15'])
    expect(scoped.oracle).toHaveLength(29)
    expect(scoped.statsList[0].pairTests).toBe(29)

    // A later scoped page still never exceeds n-1 pair tests.
    const stats = freshStats()
    const last = inspectIntersections(
      dense,
      REV,
      {
        kind: 'intersections',
        nodeIds: ['p0'],
        cursor: { revision: REV, offset: 20 },
      },
      stats,
    )
    expect(last.items).toHaveLength(9)
    expect(last.nextCursor).toBeNull()
    expect(stats.pairTests).toBe(29)
    expect(stats.skippedPairs).toBe(20)
    expect(stats.penetrationComputations).toBe(9)
    expect(stats.peakRetainedRows).toBe(9)
  })

  it('scopes multiple ids with deduped lexicographic order', () => {
    const document = project([
      boxPart('p0', { x: 0, y: 0, z: 0 }),
      boxPart('p1', { x: 0.5, y: 0, z: 0 }),
      boxPart('p2', { x: 0, y: 0, z: 0 }),
      boxPart('p3', { x: 10, y: 0, z: 0 }),
    ])
    const scoped = expectPagesMatchOracle(document, ['p2', 'p0'])
    expect(scoped.oracle.map((row) => row.pairId)).toEqual([
      'p0::p1',
      'p0::p2',
      'p1::p2',
    ])

    const isolated = collectPages(document, ['p3'])
    expect(isolated.pages[0].items).toEqual([])
    expect(isolated.statsList[0].pairTests).toBe(3)
  })

  it('handles exact page-size and page-size-plus-one totals', () => {
    // Scoped to p0: exactly 64 qualifying pairs, no extra hit exists.
    const exact = denseProject(65)
    const exactStats = freshStats()
    const exactPage = inspectIntersections(
      exact,
      REV,
      { kind: 'intersections', nodeIds: ['p0'] },
      exactStats,
    )
    expect(exactPage.items).toHaveLength(MAX_INSPECTION_PAGE_ROWS)
    expect(exactPage.nextCursor).toBeNull()
    expect(exactStats).toEqual({
      pairTests: 64,
      qualifyingPairs: 64,
      skippedPairs: 0,
      penetrationComputations: 64,
      peakRetainedRows: 64,
    })

    // 65 qualifying pairs: the extra hit ends page one at 65 tests.
    const plusOne = denseProject(66)
    const firstStats = freshStats()
    const firstPage = inspectIntersections(
      plusOne,
      REV,
      { kind: 'intersections', nodeIds: ['p0'] },
      firstStats,
    )
    expect(firstPage.items).toHaveLength(MAX_INSPECTION_PAGE_ROWS)
    expect(firstPage.nextCursor).toEqual({
      revision: REV,
      offset: MAX_INSPECTION_PAGE_ROWS,
    })
    expect(firstStats.pairTests).toBe(65)
    expect(firstStats.peakRetainedRows).toBe(MAX_INSPECTION_PAGE_ROWS)

    const second = expectPagesMatchOracle(plusOne, ['p0'])
    expect(second.oracle).toHaveLength(65)
    expect(second.pages[1].items).toHaveLength(1)
    expect(second.statsList[1].pairTests).toBe(65)
    expect(second.statsList[1].skippedPairs).toBe(64)
  })

  it('reports touching pairs as intersecting with zero depth', () => {
    const document = project([
      boxPart('a', { x: 0, y: 0, z: 0 }),
      boxPart('b', { x: 1, y: 0, z: 0 }),
      boxPart('c', { x: 2, y: 0, z: 0 }),
    ])
    const { oracle, pages } = expectPagesMatchOracle(document)
    expect(oracle.map((row) => row.pairId)).toEqual(['a::b', 'b::c'])
    for (const item of pages[0].items) {
      expect(item.status).toBe('intersecting')
      expect(item.penetration).toEqual({ axis: 'x', depth: 0 })
      expect(item.triangleIntersections).toBeGreaterThan(0)
      expect(item.point).not.toBeNull()
    }
  })

  it('matches oracle for rotated, scaled and grouped transforms', () => {
    // Rotated, differently oriented overlapping boxes.
    const rotated = project([
      boxPart('a', { x: 0, y: 0, z: 0 }, { rotationY: 30 }),
      boxPart('b', { x: 0.4, y: 0, z: 0 }, { rotationY: -20 }),
    ])
    const rotatedResult = expectPagesMatchOracle(rotated)
    expect(rotatedResult.oracle).toHaveLength(1)
    expect(rotatedResult.pages[0].items[0].status).toBe('intersecting')

    // Scaled box overlapping its neighbour.
    const scaled = project([
      boxPart('a', { x: 0, y: 0, z: 0 }, { scale: { x: 3, y: 1, z: 1 } }),
      boxPart('b', { x: 1.9, y: 0, z: 0 }),
    ])
    const scaledResult = expectPagesMatchOracle(scaled)
    expect(scaledResult.oracle).toHaveLength(1)
    expect(scaledResult.pages[0].items[0].status).toBe('intersecting')

    // Rotated thin boxes whose AABBs overlap without triangle contact:
    // narrow phase still runs on the returned row and reports aabb-only.
    const offset = 0.5 * Math.SQRT1_2
    const thin = project([
      boxPart(
        'a',
        { x: 0, y: 0, z: 0 },
        { rotationY: 45, scale: { x: 2, y: 1, z: 0.2 } },
      ),
      boxPart(
        'b',
        { x: offset, y: 0, z: offset },
        { rotationY: 45, scale: { x: 2, y: 1, z: 0.2 } },
      ),
    ])
    const thinResult = expectPagesMatchOracle(thin)
    expect(thinResult.oracle).toHaveLength(1)
    expect(thinResult.pages[0].items[0]).toMatchObject({
      status: 'aabb-only',
      triangleIntersections: 0,
      point: null,
    })

    // Group-transformed children overlap each other, not the root part.
    const groupTransform = createIdentityTransform()
    groupTransform.position = { x: 5, y: 0, z: 0 }
    const half = (30 * Math.PI) / 360
    groupTransform.rotation = {
      x: 0,
      y: Math.sin(half),
      z: 0,
      w: Math.cos(half),
    }
    const grouped = project(
      [
        boxPart('root', { x: 0, y: 0, z: 0 }),
        boxPart('ga', { x: 0, y: 0, z: 0 }, { parentGroupId: 'g1' }),
        boxPart('gb', { x: 0.5, y: 0, z: 0 }, { parentGroupId: 'g1' }),
      ],
      [createGroup({ id: 'g1', name: 'G1', transform: groupTransform })],
    )
    const groupedResult = expectPagesMatchOracle(grouped)
    expect(groupedResult.oracle.map((row) => row.pairId)).toEqual(['ga::gb'])
    expect(groupedResult.pages[0].items[0].status).toBe('intersecting')

    const rootScope = collectPages(grouped, ['root'])
    expect(rootScope.pages[0].items).toEqual([])
    expect(rootScope.statsList[0].pairTests).toBe(2)
  })

  it('rejects stale and out-of-range cursors under the historical rule', () => {
    const document = denseProject(6) // 15 pairs
    expectInspectionError(
      () =>
        inspectIntersections(document, REV, {
          kind: 'intersections',
          cursor: { revision: REV + 1, offset: 1 },
        }),
      'stale-revision',
    )
    // Stale revision wins even when the offset is also out of range.
    expectInspectionError(
      () =>
        inspectIntersections(document, REV, {
          kind: 'intersections',
          cursor: { revision: REV + 1, offset: 9999 },
        }),
      'stale-revision',
    )
    for (const offset of [15, 16, 9999]) {
      expectInspectionError(
        () =>
          inspectIntersections(document, REV, {
            kind: 'intersections',
            cursor: { revision: REV, offset },
          }),
        'invalid-arguments',
      )
    }
    const last = inspectIntersections(document, REV, {
      kind: 'intersections',
      cursor: { revision: REV, offset: 14 },
    })
    expect(last.items).toHaveLength(1)
    expect(last.nextCursor).toBeNull()

    // Scoped totals use the same rule.
    expectInspectionError(
      () =>
        inspectIntersections(document, REV, {
          kind: 'intersections',
          nodeIds: ['p0'],
          cursor: { revision: REV, offset: 5 },
        }),
      'invalid-arguments',
    )

    // A cursor at offset 0 on an empty result set is out of range,
    // while omitting the cursor returns the empty page.
    const separated = separatedProject(4)
    expectInspectionError(
      () =>
        inspectIntersections(separated, REV, {
          kind: 'intersections',
          cursor: { revision: REV, offset: 0 },
        }),
      'invalid-arguments',
    )
    expect(
      inspectIntersections(separated, REV, { kind: 'intersections' }).items,
    ).toEqual([])
  })

  it('rejects unknown nodes and group ids as scopes', () => {
    const grouped = project(
      [boxPart('a', { x: 0, y: 0, z: 0 }, { parentGroupId: 'g1' })],
      [createGroup({ id: 'g1', name: 'G1' })],
    )
    expectInspectionError(
      () =>
        inspectIntersections(grouped, REV, {
          kind: 'intersections',
          nodeIds: ['missing'],
        }),
      'unknown-node',
    )
    expectInspectionError(
      () =>
        inspectIntersections(grouped, REV, {
          kind: 'intersections',
          nodeIds: ['g1'],
        }),
      'unknown-node',
    )
  })
})
