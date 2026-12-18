import { describe, expect, it } from 'vitest'

import {
  createGroup,
  createPart,
  createProject,
  type Face,
  type PartRecord,
  type ProjectDocument,
  type Transform,
  type Vec3,
} from './document'
import { EditorSession } from './session'
import { createPartViewState } from './editability'
import { createPrimitivePart } from './primitives'
import { MAX_CONTACT_GRAPH_PAIR_CHECKS } from './contactGraph'
import {
  InspectionError,
  MAX_INSPECTION_PAGE_ROWS,
  validateInspectionQuery,
  type ContactGraphInspectionResult,
  type SceneInspection,
} from '../scripting/editDsl'
import { createLiveEditorApi, type LiveEditorApi } from '../scripting/liveEditorApi'

const IDENTITY_ROTATION = { x: 0, y: 0, z: 0, w: 1 }

function identityScale(): Vec3 {
  return { x: 1, y: 1, z: 1 }
}

function box(
  id: string,
  position: Vec3,
  options: {
    parentGroupId?: string | null
    scale?: Vec3
  } = {},
): PartRecord {
  return createPrimitivePart({
    id,
    name: id,
    kind: 'box',
    parentGroupId: options.parentGroupId ?? null,
    transform: {
      position,
      rotation: IDENTITY_ROTATION,
      scale: options.scale ?? identityScale(),
      pivot: { x: 0, y: 0, z: 0 },
    },
  })
}

function solidFace(
  id: string,
  vertexIds: string[],
): Face {
  return {
    id,
    vertexIds,
    baseColor: [1, 2, 3, 255],
    textureId: null,
    slot: null,
    uvs: null,
  }
}

/** One triangle part from explicit local vertices. */
function triangle(
  id: string,
  vertices: ReadonlyArray<readonly [number, number, number]>,
  transform?: Transform,
): PartRecord {
  return createPart({
    id,
    name: id,
    parentGroupId: null,
    ...(transform ? { transform } : {}),
    mesh: {
      vertices: vertices.map((point, index) => ({
        id: `${id}-v${index}`,
        position: { x: point[0], y: point[1], z: point[2] },
      })),
      faces: [solidFace(`${id}-f0`, vertices.map((_, index) => `${id}-v${index}`))],
    },
  })
}

function apiFor(
  document: ProjectDocument,
  hiddenPartIds: string[] = [],
): { api: LiveEditorApi; session: EditorSession } {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ hiddenPartIds }),
  })
  return { api, session }
}

function contact(
  api: LiveEditorApi,
  query: Record<string, unknown>,
): ContactGraphInspectionResult {
  return api.inspectDetails({ kind: 'contact-graph', ...query }) as ContactGraphInspectionResult
}

function relation(result: ContactGraphInspectionResult, pairId: string) {
  return result.pairs.find((row) => row.pairId === pairId)
}

function allAssemblies(
  api: LiveEditorApi,
  query: Record<string, unknown>,
): ContactGraphInspectionResult['assemblies'] {
  const rows: ContactGraphInspectionResult['assemblies'] = []
  let cursor: ContactGraphInspectionResult['nextCursor'] = null
  let guard = 0
  do {
    const page = contact(api, cursor === null ? query : { ...query, cursor })
    rows.push(...page.assemblies)
    cursor = page.nextCursor
    guard += 1
    if (guard > 100) throw new Error('paging did not terminate')
  } while (cursor !== null)
  return rows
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

describe('contact graph diagnostic', () => {
  it('reports a touching spoke as exact contact and connects the graph', () => {
    const document = createProject({
      id: 'p-touch',
      name: 'Touch',
      parts: [box('hub', { x: 0, y: 0, z: 0 }), box('spoke', { x: 1, y: 0, z: 0 })],
    })
    const { api } = apiFor(document)
    const result = contact(api, {})

    const pair = relation(result, 'hub::spoke')
    expect(pair).toMatchObject({
      relation: 'contact',
      boundsOverlap: true,
      gap: 0,
      complete: true,
      hiddenPartIds: [],
    })
    expect(pair!.contactPoint).not.toBeNull()
    expect(result.measurements).toMatchObject({
      measured: true,
      scopedPartCount: 2,
      contactPairCount: 1,
      nearGapPairCount: 0,
      clearancePairCount: 0,
      isolatedPartCount: 0,
      componentCount: 1,
      anchoredPartCount: 0,
    })
    expect(result.components).toEqual([
      expect.objectContaining({
        componentId: 'hub',
        partIds: ['hub', 'spoke'],
        partCount: 2,
        contactPairCount: 1,
        anchored: false,
      }),
    ])
    expect(result.search).toMatchObject({
      truncated: false,
      incompleteReason: null,
    })
  })

  it('distinguishes a separated spoke near gap from exact contact', () => {
    const document = createProject({
      id: 'p-near',
      name: 'Near',
      parts: [box('hub', { x: 0, y: 0, z: 0 }), box('spoke', { x: 1.02, y: 0, z: 0 })],
    })
    const { api } = apiFor(document)
    const result = contact(api, { nearGap: 0.05 })

    const pair = relation(result, 'hub::spoke')!
    expect(pair.relation).toBe('near-gap')
    expect(pair.gap).toBeCloseTo(0.02, 9)
    expect(result.measurements).toMatchObject({
      contactPairCount: 0,
      nearGapPairCount: 1,
      isolatedPartCount: 2,
      componentCount: 2,
    })
    expect(result.isolatedPartIds).toEqual(['hub', 'spoke'])
  })

  it('honours an explicit tolerance and nearGap threshold', () => {
    const document = createProject({
      id: 'p-threshold',
      name: 'Threshold',
      parts: [box('hub', { x: 0, y: 0, z: 0 }), box('spoke', { x: 1.02, y: 0, z: 0 })],
    })
    const { api } = apiFor(document)
    expect(relation(contact(api, { tolerance: 0.03 }), 'hub::spoke')!.relation).toBe('contact')
    expect(relation(contact(api, { nearGap: 0.02 }), 'hub::spoke')!.relation).toBe('near-gap')
    expect(relation(contact(api, { tolerance: 0, nearGap: 0.05 }), 'hub::spoke')!.relation).toBe('near-gap')
  })

  it('measures the exact separated triangle distance inside overlapping bounds', () => {
    const document = createProject({
      id: 'p-exact-triangles',
      name: 'Exact triangles',
      parts: [
        triangle('plate-a', [[0, 0, 0], [1, 0, 0], [0, 1, 0]]),
        triangle('plate-b', [[0.9, 0.9, 0], [1.9, 0.9, 0], [1.9, 1.9, 0]]),
      ],
    })
    const { api } = apiFor(document)
    const result = contact(api, { nearGap: 0.5 })
    const pair = relation(result, 'plate-a::plate-b')!
    expect(pair.boundsOverlap).toBe(true)
    expect(pair.relation).toBe('clearance')
    expect(pair.gap).toBeCloseTo(0.8 / Math.SQRT2, 9)
    expect(pair.complete).toBe(true)
  })

  it('reports overlapping bounds without mesh contact as a deliberate clearance', () => {
    // Disjoint triangles inside a shared AABB corner: A sits under x+y<=1,
    // B starts at (0.9,0.9), so the boxes overlap while the surfaces clear.
    const document = createProject({
      id: 'p-clearance',
      name: 'Clearance',
      parts: [
        triangle('plate-a', [[0, 0, 0], [1, 0, 0], [0, 1, 0]]),
        triangle('plate-b', [[0.9, 0.9, 0], [1.9, 0.9, 0], [1.9, 1.9, 0]]),
      ],
    })
    const { api } = apiFor(document)
    const result = contact(api, { nearGap: 0.05 })

    const pair = relation(result, 'plate-a::plate-b')!
    expect(pair.relation).toBe('clearance')
    expect(pair.boundsOverlap).toBe(true)
    expect(pair.gap).toBeGreaterThan(0.05)
    expect(result.measurements).toMatchObject({
      contactPairCount: 0,
      nearGapPairCount: 0,
      clearancePairCount: 1,
    })
  })

  it('flags a free-flying shuttle as isolated and unanchored', () => {
    const document = createProject({
      id: 'p-shuttle',
      name: 'Shuttle',
      groups: [createGroup({ id: 'g-ship', name: 'Ship' })],
      parts: [
        box('hull', { x: 0, y: 0, z: 0 }, { parentGroupId: 'g-ship' }),
        box('wing', { x: 1, y: 0, z: 0 }, { parentGroupId: 'g-ship' }),
        box('shuttle', { x: 6, y: 0, z: 0 }),
      ],
    })
    const { api } = apiFor(document)
    const result = contact(api, { anchorIds: ['hull'] })

    expect(result.anchors).toMatchObject({
      provided: true,
      anchorIds: ['hull'],
      anchoredPartCount: 2,
      unanchoredPartCount: 1,
      unanchoredComponentCount: 1,
      unanchoredPartIds: ['shuttle'],
    })
    expect(result.isolatedPartIds).toEqual(['shuttle'])
    expect(result.assemblies.find((row) => row.groupId === 'g-ship')).toMatchObject({
      partCount: 2,
      contactPairCount: 1,
      componentCount: 1,
      isolatedPartCount: 0,
      anchored: true,
    })
  })

  it('measures nested group transforms in world space', () => {
    const document = createProject({
      id: 'p-nested',
      name: 'Nested',
      groups: [
        createGroup({
          id: 'g-a',
          name: 'A',
          transform: {
            position: { x: 10, y: 0, z: 0 },
            rotation: IDENTITY_ROTATION,
            scale: identityScale(),
            pivot: { x: 0, y: 0, z: 0 },
          },
        }),
        createGroup({
          id: 'g-b',
          name: 'B',
          transform: {
            position: { x: 10, y: 0, z: 0 },
            rotation: IDENTITY_ROTATION,
            scale: identityScale(),
            pivot: { x: 0, y: 0, z: 0 },
          },
        }),
      ],
      parts: [
        box('part-a', { x: 0, y: 0, z: 0 }, { parentGroupId: 'g-a' }),
        box('part-b', { x: 1, y: 0, z: 0 }, { parentGroupId: 'g-b' }),
      ],
    })
    const { api } = apiFor(document)
    const result = contact(api, {})
    expect(relation(result, 'part-a::part-b')!.relation).toBe('contact')
    expect(allAssemblies(api, {}).map((row) => row.groupId)).toEqual(['g-a', 'g-b'])
  })

  it('ranks a high-cost district above a light one with labeled estimates', () => {
    const document = createProject({
      id: 'p-district',
      name: 'District',
      groups: [
        createGroup({ id: 'g-heavy', name: 'Heavy' }),
        createGroup({ id: 'g-light', name: 'Light' }),
      ],
      parts: [
        box('heavy-a', { x: 0, y: 0, z: 0 }, { parentGroupId: 'g-heavy' }),
        box('heavy-b', { x: 1, y: 0, z: 0 }, { parentGroupId: 'g-heavy' }),
        box('light-a', { x: 5, y: 0, z: 0 }, { parentGroupId: 'g-light' }),
      ],
    })
    const { api } = apiFor(document)
    const assemblies = allAssemblies(api, {})
    expect(assemblies.map((row) => row.groupId)).toEqual(['g-heavy', 'g-light'])
    expect(assemblies[0]).toMatchObject({
      partCount: 2,
      triangleCount: 24,
      contactPairCount: 1,
      estimate: {
        label: 'estimated-submission',
        measured: false,
        basis: 'geometry-counts',
        triangleCount: 24,
      },
    })
    expect(assemblies[1]).toMatchObject({
      partCount: 1,
      triangleCount: 12,
      isolatedPartCount: 1,
    })
  })

  it('keeps hidden parts in geometry while flagging them actionably', () => {
    const document = createProject({
      id: 'p-hidden',
      name: 'Hidden',
      parts: [box('hub', { x: 0, y: 0, z: 0 }), box('spoke', { x: 1, y: 0, z: 0 })],
    })
    const { api } = apiFor(document, ['spoke'])
    const result = contact(api, {})
    expect(result.measurements.hiddenPartCount).toBe(1)
    expect(result.hiddenPartIds).toEqual(['spoke'])
    expect(result.pairs[0].hiddenPartIds).toEqual(['spoke'])
    expect(result.measurements.contactPairCount).toBe(1)
  })

  it('samples clip frames without mutating the committed document', () => {
    const document = createProject({
      id: 'p-frame',
      name: 'Frame',
      parts: [box('hub', { x: 0, y: 0, z: 0 }), box('spoke', { x: 1, y: 0, z: 0 })],
      clips: [{
        id: 'clip-retract',
        name: 'Retract',
        endFrame: 10,
        loop: false,
        tracks: [{
          nodeId: 'spoke',
          keys: [
            { frame: 0, position: { x: 1, y: 0, z: 0 }, rotation: IDENTITY_ROTATION },
            { frame: 10, position: { x: 4, y: 0, z: 0 }, rotation: IDENTITY_ROTATION },
          ],
        }],
      }],
    })
    const { api, session } = apiFor(document)
    const before = JSON.stringify(session.committedDocument)
    const atZero = contact(api, { clipId: 'clip-retract', frame: 0 })
    const atTen = contact(api, { clipId: 'clip-retract', frame: 10 })

    expect(atZero.pose).toEqual({ clipId: 'clip-retract', frame: 0 })
    expect(relation(atZero, 'hub::spoke')!.relation).toBe('contact')
    expect(atTen.pose).toEqual({ clipId: 'clip-retract', frame: 10 })
    expect(relation(atTen, 'hub::spoke')).toBeUndefined()
    expect(atTen.measurements.isolatedPartCount).toBe(2)
    expect(JSON.stringify(session.committedDocument)).toBe(before)
    expect(session.revision).toBe(0)
  })

  it('truncates the bounded pair search with an explicit reason', () => {
    const count = Math.ceil(
      (Math.sqrt(1 + 8 * MAX_CONTACT_GRAPH_PAIR_CHECKS) + 1) / 2,
    )
    const document = createProject({
      id: 'p-budget',
      name: 'Budget',
      parts: Array.from({ length: count }, (_, index) =>
        box(`p${index}`, { x: 0, y: 0, z: 0 }),
      ),
    })
    const { api } = apiFor(document)
    const result = contact(api, {})
    expect(result.search).toMatchObject({
      pairChecksPerformed: MAX_CONTACT_GRAPH_PAIR_CHECKS,
      pairCheckBudget: MAX_CONTACT_GRAPH_PAIR_CHECKS,
      truncated: true,
      incompleteReason: 'pair-budget',
    })
    expect(result.pairs.length).toBe(MAX_INSPECTION_PAGE_ROWS)
    expect(result.nextCursor).not.toBeNull()
    expect(result.measurements.candidatePairCount).toBe(MAX_CONTACT_GRAPH_PAIR_CHECKS)
  })

  it('pages pairs and ranked assemblies together and rejects stale cursors', () => {
    const parts = Array.from({ length: 12 }, (_, index) =>
      box(`p${index}`, { x: 0, y: 0, z: 0 }),
    )
    const document = createProject({
      id: 'p-page',
      name: 'Page',
      groups: [createGroup({ id: 'g-dense', name: 'Dense' })],
      parts: parts.map((part) => ({ ...part, parentGroupId: 'g-dense' })),
    })
    const { api, session } = apiFor(document)
    const pages: ContactGraphInspectionResult[] = []
    let cursor: ContactGraphInspectionResult['nextCursor'] = null
    do {
      const page = contact(api, cursor === null ? {} : { cursor })
      pages.push(page)
      cursor = page.nextCursor
    } while (cursor !== null)

    expect(pages[0].pairs.length).toBe(1)
    expect(pages.flatMap((page) => page.pairs)).toHaveLength(66)
    expect(new Set(pages.flatMap((page) => page.pairs.map((row) => row.pairId))).size).toBe(66)
    expect(pages.every((page) => page.assemblies.length <= 1)).toBe(true)

    expectInspectionError(
      () => api.inspectDetails({
        kind: 'contact-graph',
        cursor: { revision: 9, offset: 1 },
      }),
      'stale-revision',
    )
    expect(session.revision).toBe(0)
  })

  it('validates the exact query shape and rejects unknown anchors', () => {
    expect(validateInspectionQuery({
      kind: 'contact-graph',
      groupId: 'g-ship',
      includeDescendants: true,
      anchorIds: ['hull'],
      tolerance: 0.001,
      nearGap: 0.02,
      clipId: 'clip-retract',
      frame: 3,
      cursor: { revision: 1, offset: 1 },
    })).toEqual([])
    for (const query of [
      { kind: 'contact-graph', limit: 1 },
      { kind: 'contact-graph', tolerance: -1 },
      { kind: 'contact-graph', nearGap: Number.POSITIVE_INFINITY },
      { kind: 'contact-graph', tolerance: 0.05, nearGap: 0.01 },
      { kind: 'contact-graph', includeDescendants: true },
      { kind: 'contact-graph', clipId: 'clip-retract' },
      { kind: 'contact-graph', anchorIds: 'hull' },
    ]) {
      expect(validateInspectionQuery(query).length, JSON.stringify(query)).toBeGreaterThan(0)
    }

    const document = createProject({
      id: 'p-anchor',
      name: 'Anchor',
      groups: [createGroup({ id: 'g-ship', name: 'Ship' })],
      parts: [box('hull', { x: 0, y: 0, z: 0 }, { parentGroupId: 'g-ship' })],
    })
    const { api } = apiFor(document)
    expectInspectionError(
      () => contact(api, { anchorIds: ['missing'] }),
      'unknown-part',
    )
    expectInspectionError(
      () => contact(api, { groupId: 'missing' }),
      'unknown-group',
    )
  })

  it('never mutates document, revision or selection', () => {
    const document = createProject({
      id: 'p-readonly',
      name: 'Read only',
      parts: [box('hub', { x: 0, y: 0, z: 0 }), box('spoke', { x: 1, y: 0, z: 0 })],
    })
    const session = new EditorSession(document)
    const selection = { partIds: ['hub'], groupIds: [], faceIds: [] }
    const api = createLiveEditorApi({
      session,
      getSelection: () => selection,
    })
    const beforeSnapshot = JSON.stringify(api.inspect() as SceneInspection)
    const result = contact(api, { anchorIds: ['hub'] })
    const afterSnapshot = JSON.stringify(api.inspect() as SceneInspection)

    expect(result.kind).toBe('contact-graph')
    expect(afterSnapshot).toBe(beforeSnapshot)
    expect(session.revision).toBe(0)
    expect((api.inspect() as SceneInspection).selection).toEqual(selection)
  })
})
