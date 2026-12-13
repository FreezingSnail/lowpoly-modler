import { describe, expect, it } from 'vitest'

import type {
  IntersectionsInspectionResult,
  SceneInspectionIntersection,
} from '../scripting/editDsl'
import { inspectIntersections } from '../scripting/sceneIntersections'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
} from './document'
import { sceneMathStats } from '../scene/sceneMath'
import {
  buildIntersectionFeedback,
  formatSeparation,
} from './intersectionFeedback'
import type { Vec3 } from './document'
import { createBoxMesh, createPrimitivePart } from './primitives'

const PARTS = [
  { id: 'frame', name: 'Frame' },
  { id: 'wheel-front', name: 'Front Wheel' },
]

function intersection(
  overrides: Partial<SceneInspectionIntersection> = {},
): SceneInspectionIntersection {
  return {
    pairId: 'frame::wheel-front',
    partIds: ['frame', 'wheel-front'],
    status: 'intersecting',
    aabbOverlap: true,
    triangleIntersections: 12,
    point: { x: 1, y: 2, z: 3 },
    penetration: { axis: 'y', depth: 0.042 },
    ...overrides,
  }
}

function result(
  items: SceneInspectionIntersection[],
  revision = 7,
): IntersectionsInspectionResult {
  return { kind: 'intersections', revision, items, nextCursor: null }
}

describe('intersection feedback mapping', () => {
  it('names a confirmed pair and keeps triangle, axis and depth data', () => {
    const feedback = buildIntersectionFeedback(
      result([intersection()]),
      PARTS,
      'selection',
    )

    expect(feedback.revision).toBe(7)
    expect(feedback.scope).toBe('selection')
    expect(feedback.aabbOnlyCount).toBe(0)
    expect(feedback.pairs).toEqual([
      {
        pairId: 'frame::wheel-front',
        partIds: ['frame', 'wheel-front'],
        names: ['Frame', 'Front Wheel'],
        label: 'Frame × Front Wheel',
        triangleIntersections: 12,
        axis: 'y',
        depth: 0.042,
        point: { x: 1, y: 2, z: 3 },
      },
    ])
    expect(feedback.status).toBe(
      '1 intersecting pair · Frame × Front Wheel · 12 triangles · separate on Y by 0.042 m',
    )
  })

  it('drops AABB-only rows from highlights but reports their count', () => {
    const feedback = buildIntersectionFeedback(
      result([
        intersection(),
        intersection({
          pairId: 'frame::wheel-rear',
          partIds: ['frame', 'wheel-rear'],
          status: 'aabb-only',
          triangleIntersections: 0,
          point: null,
        }),
      ]),
      PARTS,
      'scene',
    )

    expect(feedback.pairs).toHaveLength(1)
    expect(feedback.aabbOnlyCount).toBe(1)
    expect(feedback.status).toContain('1 AABB-only overlap ignored')
  })

  it('reports a clean selection and a clean scene without warnings', () => {
    expect(
      buildIntersectionFeedback(result([]), PARTS, 'selection').status,
    ).toBe('No intersecting parts in selection')
    expect(buildIntersectionFeedback(result([]), PARTS, 'scene').status).toBe(
      'No intersecting parts in scene',
    )
  })

  it('falls back to the part id when a document name is unavailable', () => {
    const feedback = buildIntersectionFeedback(
      result([
        intersection({
          pairId: 'frame::ghost',
          partIds: ['frame', 'ghost'],
        }),
      ]),
      PARTS,
      'selection',
    )

    expect(feedback.pairs[0].names).toEqual(['Frame', 'ghost'])
    expect(feedback.pairs[0].label).toBe('Frame × ghost')
  })

  it('keeps query order and summarises additional confirmed pairs', () => {
    const feedback = buildIntersectionFeedback(
      result([
        intersection(),
        intersection({
          pairId: 'frame::wheel-rear',
          partIds: ['frame', 'wheel-rear'],
          triangleIntersections: 4,
          penetration: { axis: 'x', depth: 0.5 },
        }),
      ]),
      PARTS,
      'selection',
    )

    expect(feedback.pairs.map((pair) => pair.pairId)).toEqual([
      'frame::wheel-front',
      'frame::wheel-rear',
    ])
    expect(feedback.status).toContain('+1 more')
    expect(feedback.status).toContain('Front Wheel')
  })

  it('formats the suggested separation axis and depth', () => {
    expect(formatSeparation({ axis: 'z', depth: 1 })).toBe(
      'separate on Z by 1.000 m',
    )
  })

  it('defaults missing penetration to a stable read-only suggestion', () => {
    const point: Vec3 = { x: 0, y: 0, z: 0 }
    const feedback = buildIntersectionFeedback(
      result([intersection({ penetration: null, point })]),
      PARTS,
      'selection',
    )

    expect(feedback.pairs[0].axis).toBe('x')
    expect(feedback.pairs[0].depth).toBe(0)
  })

  it('maps a front-wheel/frame overlap from the shared intersection query', () => {
    // The car body rests on the ground; the wheel sits at the front-left
    // corner so their world bounds and real triangles both overlap.
    const frame = createPrimitivePart({
      id: 'frame',
      name: 'Frame',
      kind: 'car-body',
    })
    const wheel = {
      ...createPrimitivePart({
        id: 'front-wheel',
        name: 'Front Wheel',
        kind: 'cylinder',
      }),
      position: { x: 0.32, y: 0.1, z: 0.62 },
      scale: { x: 0.25, y: 0.25, z: 0.25 },
    }
    const document: ProjectDocument = createProject({
      id: 'front-wheel-frame',
      parts: [frame, wheel],
    })

    const detail = inspectIntersections(document, 0, {
      kind: 'intersections',
      nodeIds: ['frame', 'front-wheel'],
    })
    const feedback = buildIntersectionFeedback(detail, document.parts, 'selection')

    expect(feedback.pairs).toHaveLength(1)
    expect(feedback.pairs[0].label).toBe('Frame × Front Wheel')
    expect(feedback.pairs[0].triangleIntersections).toBeGreaterThan(0)
    expect(feedback.pairs[0].axis).toMatch(/^[xyz]$/)
    expect(feedback.pairs[0].depth).toBeGreaterThan(0)
    expect(feedback.status).toContain('Frame × Front Wheel')
    expect(feedback.status).toContain('triangles')
    expect(feedback.status).toContain(
      `separate on ${feedback.pairs[0].axis.toUpperCase()}`,
    )
    // The check is read-only: the committed document keeps both transforms.
    expect(document.parts[1].position).toEqual({ x: 0.32, y: 0.1, z: 0.62 })
  })

  it('shares one group lookup per intersections query, including scoped and later pages (F06)', () => {
    const groups = [
      createGroup({
        id: 'f06-root',
        name: 'Root',
        transform: {
          position: { x: 1, y: 0, z: 0 },
          rotation: { x: 0, y: 0.2588190451, z: 0, w: 0.9659258263 },
          scale: { x: 2, y: 1, z: 1 },
          pivot: { x: 0, y: 0, z: 0 },
        },
      }),
      createGroup({
        id: 'f06-leaf',
        name: 'Leaf',
        parentGroupId: 'f06-root',
        transform: {
          position: { x: 0, y: 1, z: 0 },
          rotation: { x: 0, y: 0, z: 0.3826834324, w: 0.9238795325 },
          scale: { x: 1, y: 1, z: 3 },
          pivot: { x: 0, y: 0, z: 0 },
        },
      }),
    ]
    const box = (
      id: string,
      parentGroupId: string | null,
      position: { x: number; y: number; z: number },
      scale = 1,
    ) =>
      createPart({
        id,
        name: id,
        parentGroupId,
        transform: {
          ...createIdentityTransform(),
          position,
          scale: { x: scale, y: scale, z: scale },
        },
        mesh: createBoxMesh({ idPrefix: id }),
      })
    const document: ProjectDocument = createProject({
      id: 'f06-intersections',
      groups,
      parts: [
        box('grouped-a', 'f06-leaf', { x: 0, y: 0, z: 0 }, 1.5),
        box('grouped-b', 'f06-leaf', { x: 0.4, y: 0, z: 0 }, 1),
        box('root-a', null, { x: 20, y: 0, z: 0 }),
        box('root-b', null, { x: 20.4, y: 0, z: 0 }),
      ],
    })

    sceneMathStats.parentLookupBuilds = 0
    const all = inspectIntersections(document, 0, { kind: 'intersections' })
    expect(sceneMathStats.parentLookupBuilds).toBeLessThanOrEqual(1)
    expect(all.items.map((item) => item.pairId)).toEqual([
      'grouped-a::grouped-b',
      'root-a::root-b',
    ])
    const rootPair = all.items.find((item) => item.pairId === 'root-a::root-b')
    expect(rootPair?.status).toBe('intersecting')
    expect(rootPair?.penetration?.axis).toBe('x')
    expect(rootPair?.penetration?.depth).toBeCloseTo(0.6, 9)

    sceneMathStats.parentLookupBuilds = 0
    const scoped = inspectIntersections(document, 0, {
      kind: 'intersections',
      nodeIds: ['grouped-b'],
    })
    expect(sceneMathStats.parentLookupBuilds).toBeLessThanOrEqual(1)
    expect(scoped.items.map((item) => item.pairId)).toEqual(['grouped-a::grouped-b'])

    // Later pages rebuild worlds from a fresh single lookup, never the document.
    const many: ProjectDocument = createProject({
      id: 'f06-intersections-pages',
      groups,
      parts: Array.from({ length: 13 }, (_, index) =>
        box(`page-${index}`, 'f06-leaf', { x: 0, y: 0, z: 0 }),
      ),
    })
    const expectedPairs: string[] = []
    for (let first = 0; first < 13; first += 1) {
      for (let second = first + 1; second < 13; second += 1) {
        expectedPairs.push(`page-${first}::page-${second}`)
      }
    }
    const collected: string[] = []
    let cursor: { revision: number; offset: number } | null = null
    let guard = 0
    do {
      sceneMathStats.parentLookupBuilds = 0
      const page = inspectIntersections(many, 0, {
        kind: 'intersections',
        ...(cursor ? { cursor } : {}),
      })
      expect(sceneMathStats.parentLookupBuilds).toBeLessThanOrEqual(1)
      collected.push(...page.items.map((item) => item.pairId))
      cursor = page.nextCursor
      guard += 1
    } while (cursor !== null && guard < 10)
    expect(collected).toEqual(expectedPairs)
  })
})
