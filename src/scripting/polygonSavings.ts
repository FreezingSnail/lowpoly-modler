import type { SimplifyPreviewRow } from './editDsl'

export interface PolygonSavingsRank {
  partId: string
  name: string
  beforeTriangles: number
  afterTriangles: number | null
  actualTriangleSavings: number | null
  keyed: boolean
  weld: null | {
    beforeTriangles: number
    afterTriangles: number
    triangleDelta: number
    increasing: boolean
  }
  status: SimplifyPreviewRow['status']
  caveat: string | null
  deletesGeometry: false
}

/** Rank measured simplify deltas while keeping weld evidence separate. */
export function rankPolygonSavings(
  rows: SimplifyPreviewRow[],
  keyed: Set<string>,
  welds: { partIds: string[]; beforeTriangles: number; afterTriangles: number }[] = [],
): PolygonSavingsRank[] {
  const weldByPart = new Map<string, PolygonSavingsRank['weld']>()
  for (const item of welds) {
    const evidence = {
      beforeTriangles: item.beforeTriangles,
      afterTriangles: item.afterTriangles,
      triangleDelta: item.afterTriangles - item.beforeTriangles,
      increasing: item.afterTriangles > item.beforeTriangles,
    }
    for (const id of item.partIds) weldByPart.set(id, evidence)
  }
  return rows.map((row) => {
    const weld = weldByPart.get(row.partId) ?? null
    return {
      partId: row.partId,
      name: row.name,
      beforeTriangles: row.before.triangles,
      afterTriangles: row.after?.triangles ?? null,
      actualTriangleSavings: row.after ? row.before.triangles - row.after.triangles : null,
      keyed: keyed.has(row.partId),
      weld,
      status: row.status,
      caveat: row.status === 'skipped' ? `simplify skipped: ${row.skipReason ?? 'unknown'}` : weld?.increasing ? 'weld increases triangle count' : keyed.has(row.partId) ? 'part has animation keys' : null,
      deletesGeometry: false as const,
    }
  }).sort((a, b) => (b.actualTriangleSavings ?? Number.NEGATIVE_INFINITY) - (a.actualTriangleSavings ?? Number.NEGATIVE_INFINITY) || b.beforeTriangles - a.beforeTriangles || (a.partId < b.partId ? -1 : a.partId === b.partId ? 0 : 1))
}
