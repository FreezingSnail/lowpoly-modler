/**
 * Native rest-pose surface evidence for focused geometry review
 * (lowpoly-modler-2uz.2). Disposable editor scenes prove:
 * - detail overhanging its support reports projected span/overhang;
 * - intentional overlap stays a measurement, not a defect claim;
 * - buried parts remain geometry enclosure candidates;
 * - near-coplanar candidates require overlapping projected faces, nearly
 *   parallel normals and small plane distance;
 * - gaps are measured without claiming a defect;
 * - bounds overlap alone does not create coplanar candidates or defects;
 * - face-pair and face-limit budgets stop explicitly;
 * - input limits and unknown/group ids reject natively.
 */
import { describe, expect, it } from 'vitest'

import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import {
  InspectionError,
  MAX_SURFACE_DETAIL_PAIRS,
  MAX_SURFACE_FACES_PER_PART,
  MAX_SURFACE_NODES,
  type GeometryInspectionResult,
  type GeometrySurfaceEvidence,
  validateInspectionQuery,
} from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

function boxPart(id: string, position: Vec3, size: Vec3): PartRecord {
  const mesh = createBoxMesh({ idPrefix: id })
  return createPart({
    id,
    name: id,
    mesh,
    transform: {
      ...createIdentityTransform(),
      position,
      scale: size,
    },
  })
}

function gridPart(
  id: string,
  count: number,
  zOffset: number,
): PartRecord {
  const vertices: Array<{ id: string; position: Vec3 }> = []
  const faces: PartRecord['mesh']['faces'] = []
  const columns = 16
  for (let index = 0; index < count; index += 1) {
    const cellX = index % columns
    const cellY = Math.floor(index / columns)
    const baseX = cellX * 2
    const baseY = cellY * 2
    const v0 = `${id}-v${index * 4}`
    const v1 = `${id}-v${index * 4 + 1}`
    const v2 = `${id}-v${index * 4 + 2}`
    const v3 = `${id}-v${index * 4 + 3}`
    vertices.push(
      { id: v0, position: { x: baseX, y: 0, z: zOffset + baseY } },
      { id: v1, position: { x: baseX + 1, y: 0, z: zOffset + baseY } },
      { id: v2, position: { x: baseX + 1, y: 0, z: zOffset + baseY + 1 } },
      { id: v3, position: { x: baseX, y: 0, z: zOffset + baseY + 1 } },
    )
    faces.push({
      id: `${id}-f${index}`,
      vertexIds: [v0, v1, v2, v3],
      baseColor: [200, 200, 200, 255],
      textureId: null,
      slot: null,
      uvs: null,
    })
  }
  return createPart({
    id,
    name: id,
    mesh: { vertices, faces },
    transform: createIdentityTransform(),
  })
}

function project(parts: PartRecord[], groups: ProjectDocument['groups'] = []): ProjectDocument {
  return createProject({ id: 'project-review-geometry', name: 'Review geometry', groups, parts })
}

function geometry(
  parts: PartRecord[],
  query: Record<string, unknown>,
  groups: ProjectDocument['groups'] = [],
): GeometryInspectionResult {
  const session = new EditorSession(project(parts, groups))
  const api = createLiveEditorApi({ session })
  return api.inspectDetails({ kind: 'geometry', ...query }) as GeometryInspectionResult
}

function surface(
  parts: PartRecord[],
  query: Record<string, unknown>,
): GeometrySurfaceEvidence {
  const result = geometry(parts, query)
  expect(result.surfaceEvidence).toBeDefined()
  return result.surfaceEvidence!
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

describe('native surface evidence for focused geometry review', () => {
  it('measures overhanging detail spans in the support face plane', () => {
    const support = boxPart('plate', { x: 0, y: 0, z: 0 }, { x: 2, y: 0.2, z: 2 })
    const detail = boxPart('detail', { x: 0.75, y: 0.25, z: 0 }, { x: 1, y: 0.3, z: 1 })
    const evidence = surface([support, detail], {
      detailPairs: [{ detailId: 'detail', supportId: 'plate' }],
      surfaceNodeIds: ['plate', 'detail'],
    })
    expect(evidence.pose).toBe('rest')
    expect(evidence.tolerance).toBe(0.001)
    expect(evidence.detailPairs).toHaveLength(1)
    const pair = evidence.detailPairs[0]
    expect(pair.status).toBe('measured')
    expect(pair.supportFaceId).not.toBeNull()
    expect(pair.supportNormal!.y).toBeCloseTo(1, 6)
    expect(pair.withinSupport).toBe(false)
    expect(pair.overhang!.max).toBeCloseTo(0.25, 6)
    expect(
      pair.overhang!.sides.uMin
        + pair.overhang!.sides.uMax
        + pair.overhang!.sides.vMin
        + pair.overhang!.sides.vMax,
    ).toBeCloseTo(0.25, 6)
    expect(pair.detailPlaneDistance!.min).toBeCloseTo(0, 6)
    expect(pair.tolerance).toBe(0.001)
    // Touching bottom/top faces are a coplanar candidate warning, not a defect.
    for (const candidate of evidence.coplanar.candidates) {
      expect(candidate.candidate).toBe(true)
      expect(candidate.defectClaim).toBe(false)
    }
  })

  it('keeps intentional overlap as a measured crossing, not a defect claim', () => {
    const support = boxPart('plate', { x: 0, y: 0, z: 0 }, { x: 2, y: 0.2, z: 2 })
    const detail = boxPart('detail', { x: 0, y: 0.1, z: 0 }, { x: 0.8, y: 0.3, z: 0.8 })
    const evidence = surface([support, detail], {
      detailPairs: [{ detailId: 'detail', supportId: 'plate' }],
    })
    const pair = evidence.detailPairs[0]
    expect(pair.status).toBe('measured')
    expect(pair.withinSupport).toBe(true)
    expect(pair.overhang!.max).toBeCloseTo(0, 6)
    expect(pair.detailPlaneDistance!.min).toBeLessThan(0)
    expect(pair.detailPlaneDistance!.max).toBeGreaterThan(0)
    expect('defectClaim' in pair).toBe(false)
  })

  it('returns buried parts as geometry enclosure candidates without calling them defects', () => {
    const outer = boxPart('outer', { x: 0, y: 0, z: 0 }, { x: 2, y: 2, z: 2 })
    const inner = boxPart('inner', { x: 0, y: 0, z: 0 }, { x: 0.5, y: 0.5, z: 0.5 })
    const result = geometry([outer, inner], {})
    const enclosed = result.candidates.find(
      (candidate) =>
        candidate.kind === 'enclosed-part' && candidate.partId === 'inner',
    )
    expect(enclosed).toBeDefined()
    if (enclosed?.kind !== 'enclosed-part') throw new Error('missing enclosure')
    expect(enclosed.containerPartId).toBe('outer')
    expect(enclosed.confidence).toBe('likely')
    expect(enclosed.possiblyVisibleRisk).toBe(false)
    expect(result.surfaceEvidence).toBeUndefined()
  })

  it('emits possible near-coplanar candidates only with overlapping faces, parallel normals and small plane distance', () => {
    const deck = boxPart('deck', { x: 0, y: 0, z: 0 }, { x: 2, y: 0.2, z: 2 })
    const decal = boxPart('decal', { x: 0.5, y: 0.15, z: 0 }, { x: 1, y: 0.1, z: 1 })
    const far = boxPart('far', { x: 4, y: 0.15, z: 0 }, { x: 1, y: 0.1, z: 1 })
    const high = boxPart('high', { x: 0.5, y: 0.3, z: 0 }, { x: 1, y: 0.1, z: 1 })
    const evidence = surface([deck, decal, far, high], {
      surfaceNodeIds: ['deck', 'decal'],
      surfaceTolerance: 0.002,
      surfaceAngleToleranceDegrees: 2,
    })
    expect(evidence.tolerance).toBe(0.002)
    expect(evidence.angleToleranceDegrees).toBe(2)
    expect(evidence.coplanar.totalCandidateCount).toBeGreaterThan(0)
    const candidate = evidence.coplanar.candidates.find(
      (row) =>
        row.partIds.includes('deck')
        && row.partIds.includes('decal')
        && row.planeDistance <= 0.002
        && row.overlapArea > 0.1,
    )
    expect(candidate).toBeDefined()
    expect(candidate!.candidate).toBe(true)
    expect(candidate!.defectClaim).toBe(false)
    expect(candidate!.parallelDeviationDegrees).toBeLessThanOrEqual(2)
    expect(candidate!.overlapArea).toBeCloseTo(1, 6)
    expect(candidate!.tolerance).toBe(0.002)
    expect(candidate!.angleToleranceDegrees).toBe(2)

    // Parallel faces whose projections do not overlap are not candidates.
    const disjoint = surface([deck, far], { surfaceNodeIds: ['deck', 'far'] })
    expect(
      disjoint.coplanar.candidates.filter((row) =>
        row.partIds.includes('far') && row.partIds.includes('deck'),
      ),
    ).toEqual([])

    // Overlapping projections separated by more than tolerance are not candidates.
    const separated = surface([deck, high], { surfaceNodeIds: ['deck', 'high'] })
    expect(
      separated.coplanar.candidates.filter((row) =>
        row.partIds.includes('high') && row.partIds.includes('deck'),
      ),
    ).toEqual([])
  })

  it('reports support-plane gaps as measurements without overhang or defect claims', () => {
    const support = boxPart('plate', { x: 0, y: 0, z: 0 }, { x: 2, y: 0.2, z: 2 })
    const detail = boxPart('detail', { x: 0, y: 0.3, z: 0 }, { x: 0.8, y: 0.3, z: 0.8 })
    const evidence = surface([support, detail], {
      detailPairs: [{ detailId: 'detail', supportId: 'plate' }],
      surfaceNodeIds: ['plate', 'detail'],
    })
    const pair = evidence.detailPairs[0]
    expect(pair.status).toBe('measured')
    expect(pair.withinSupport).toBe(true)
    expect(pair.overhang!.max).toBeCloseTo(0, 6)
    expect(pair.detailPlaneDistance!.min).toBeCloseTo(0.05, 6)
    expect(evidence.coplanar.candidates).toEqual([])
  })

  it('never treats overlapping bounds alone as coplanar defect evidence', () => {
    const first = boxPart('first', { x: 0, y: 0, z: 0 }, { x: 2, y: 2, z: 2 })
    const rotated = createPart({
      id: 'rotated',
      name: 'Rotated',
      mesh: createBoxMesh({ idPrefix: 'rotated' }),
      transform: {
        ...createIdentityTransform(),
        position: { x: 0, y: 0, z: 0 },
        rotation: {
          x: 0,
          y: Math.sin(Math.PI / 8),
          z: 0,
          w: Math.cos(Math.PI / 8),
        },
        scale: { x: 1.5, y: 1.5, z: 1.5 },
      },
    })
    const result = geometry([first, rotated], { surfaceNodeIds: ['first', 'rotated'] })
    expect(result.candidates.some((candidate) =>
      candidate.kind === 'enclosed-part',
    )).toBe(false)
    expect(result.surfaceEvidence!.coplanar.candidates).toEqual([])
    expect(result.surfaceEvidence!.detailPairs).toEqual([])
  })

  it('stops explicitly on face-pair and per-part face budgets', () => {
    const first = gridPart('grid-a', 230, 0)
    const second = gridPart('grid-b', 230, 1000)
    const pairBudget = geometry([first, second], {
      surfaceNodeIds: ['grid-a', 'grid-b'],
    }).surfaceEvidence!
    expect(pairBudget.search.truncated).toBe(true)
    expect(pairBudget.search.incompleteReason).toBe('face-pair-budget')
    expect(pairBudget.search.facePairsChecked).toBe(50_000)
    expect(pairBudget.search.facePairBudget).toBe(50_000)
    expect(pairBudget.coplanar.candidates).toEqual([])

    const huge = gridPart('huge', MAX_SURFACE_FACES_PER_PART + 1, 0)
    const faceLimit = geometry([huge], { surfaceNodeIds: ['huge'] }).surfaceEvidence!
    expect(faceLimit.search.truncated).toBe(true)
    expect(faceLimit.search.incompleteReason).toBe('face-limit')
    expect(faceLimit.search.truncatedFacePartIds).toEqual(['huge'])
    expect(faceLimit.search.facesScanned).toBe(MAX_SURFACE_FACES_PER_PART)
  })

  it('rejects malformed queries and unknown or group ids natively', () => {
    const part = boxPart('part-a', { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 })
    const other = boxPart('part-b', { x: 2, y: 0, z: 0 }, { x: 1, y: 1, z: 1 })
    const group = createGroup({ id: 'group-a', name: 'Group' })
    const valid = {
      kind: 'geometry',
      surfaceNodeIds: ['part-a'],
      detailPairs: [{ detailId: 'part-a', supportId: 'part-b' }],
      surfaceTolerance: 0.01,
      surfaceAngleToleranceDegrees: 3,
    }
    expect(validateInspectionQuery(valid)).toEqual([])
    const invalid = [
      { kind: 'geometry', surfaceNodeIds: [] },
      { kind: 'geometry', surfaceNodeIds: Array.from({ length: MAX_SURFACE_NODES + 1 }, (_, index) => `p-${index}`) },
      { kind: 'geometry', surfaceNodeIds: ['part-a', 'part-a'] },
      { kind: 'geometry', detailPairs: [] },
      { kind: 'geometry', detailPairs: Array.from({ length: MAX_SURFACE_DETAIL_PAIRS + 1 }, () => ({ detailId: 'part-a', supportId: 'part-b' })) },
      { kind: 'geometry', detailPairs: [{ detailId: 'part-a', supportId: 'part-a' }] },
      { kind: 'geometry', detailPairs: [{ detailId: 'part-a', supportId: 'part-b', extra: 1 }] },
      { kind: 'geometry', surfaceTolerance: 0.01 },
      { kind: 'geometry', surfaceNodeIds: ['part-a'], surfaceTolerance: -1 },
      { kind: 'geometry', surfaceNodeIds: ['part-a'], surfaceAngleToleranceDegrees: 91 },
    ]
    for (const query of invalid) {
      expect(validateInspectionQuery(query).length, JSON.stringify(query)).toBeGreaterThan(0)
    }
    const session = new EditorSession(project([part, other], [group]))
    const api = createLiveEditorApi({ session })
    expectInspectionError(
      () => api.inspectDetails({ kind: 'geometry', surfaceNodeIds: ['missing'] }),
      'unknown-part',
    )
    expectInspectionError(
      () => api.inspectDetails({ kind: 'geometry', detailPairs: [{ detailId: 'part-a', supportId: 'group-a' }] }),
      'unknown-part',
    )
  })
})
