import { describe, expect, it } from 'vitest'
import { rankPolygonSavings } from './polygonSavings'
import type { SimplifyPreviewRow } from './editDsl'

const row = (partId: string, savedTriangles: number, status: SimplifyPreviewRow['status'] = 'simplifiable'): SimplifyPreviewRow => ({
  partId,
  name: partId,
  status,
  before: { vertices: 8, uniqueEdges: 12, polygons: 6, triangles: 12 },
  after: status === 'skipped' ? undefined : { vertices: 4, uniqueEdges: 6, polygons: 3, triangles: 12 - savedTriangles },
  savedTriangles,
})

describe('rankPolygonSavings', () => {
  it('ranks measured triangle savings, preserves caveats, and does not mutate input', () => {
    const rows = [row('b', 0), row('a', 0), row('keyed', 2), row('skip', 0, 'skipped')]
    const original = structuredClone(rows)
    const ranked = rankPolygonSavings(rows, new Set(['keyed']), [
      { partIds: ['a', 'b'], beforeTriangles: 10, afterTriangles: 12 },
    ])

    expect(ranked.map(({ partId }) => partId)).toEqual(['keyed', 'a', 'b', 'skip'])
    expect(ranked.find(({ partId }) => partId === 'b')).toMatchObject({ actualTriangleSavings: 0, deletesGeometry: false })
    expect(ranked.find(({ partId }) => partId === 'a')?.weld).toMatchObject({ triangleDelta: 2, increasing: true })
    expect(ranked.find(({ partId }) => partId === 'keyed')?.keyed).toBe(true)
    expect(ranked.find(({ partId }) => partId === 'skip')?.actualTriangleSavings).toBeNull()
    expect(rows).toEqual(original)
  })
})
