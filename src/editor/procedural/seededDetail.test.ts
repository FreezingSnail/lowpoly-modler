import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type ProjectDocument,
  type Quaternion,
  type Transform,
  type Vec3,
} from '../document'
import { createPrimitivePart } from '../primitives'
import {
  DETAIL_PRESET_VALUES,
  MAX_DETAIL_PRESET_COPIES,
  MAX_DETAIL_DENSITY,
  createSeededDetailUint32Stream,
  planSeededDetail,
  seededDetailPresetLabel,
  type SeededDetailPlan,
  type SeededDetailPlanSuccess,
} from './seededDetail'
import {
  DETAIL_PRESET_VALUES as DECLARED_PRESET_VALUES,
  MAX_DETAIL_PRESET_COPIES as DECLARED_MAX_COPIES,
  MAX_DETAIL_DENSITY as DECLARED_MAX_DENSITY,
} from '../../scripting/editBatchDeclarations'

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }
const UNIT: Vec3 = { x: 1, y: 1, z: 1 }
const ZERO: Vec3 = { x: 0, y: 0, z: 0 }

function transform(
  position: Vec3 = ZERO,
  rotation: Quaternion = IDENTITY,
  scale: Vec3 = UNIT,
): Transform {
  return { position, rotation, scale, pivot: ZERO }
}

function wallDocument(): ProjectDocument {
  const wall = createPrimitivePart({
    id: 'part-wall',
    name: 'Wall',
    kind: 'box',
    transform: transform({ x: 0, y: 2, z: 0 }, IDENTITY, { x: 8, y: 4, z: 1 }),
  })
  return createProject({ id: 'project-detail', name: 'Detail', parts: [wall] })
}

function faceRef(
  document: ProjectDocument,
  partIndex: number,
  faceId: string,
): { faceId: string; partIndex: number; faceIndex: number } {
  const faceIndex = document.parts[partIndex].mesh.faces.findIndex(
    (face) => face.id === faceId,
  )
  return { faceId, partIndex, faceIndex }
}

function scope(document: ProjectDocument, faceId = 'part-wall-face-front') {
  return [faceRef(document, 0, faceId)]
}

function plan(
  document: ProjectDocument,
  over: Partial<Parameters<typeof planSeededDetail>[0]> = {},
): SeededDetailPlan {
  return planSeededDetail({
    document,
    faces: scope(document),
    preset: 'vent',
    seed: 7,
    density: 0.2,
    clearance: 0.1,
    maxCount: 8,
    scale: 1,
    keepOuts: [],
    hiddenPartIds: new Set<string>(),
    parentGroupId: null,
    groupId: 'detail-group',
    groupName: 'Industrial Details',
    idPrefix: 'detail',
    ...over,
  })
}

function expectPlan(value: SeededDetailPlan): SeededDetailPlanSuccess {
  expect(value.ok).toBe(true)
  if (!value.ok) throw new Error(value.message)
  return value
}

function distance(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
}

describe('seeded detail planner (rei.1)', () => {
  it('pins preset metadata and declarations together', () => {
    expect(DETAIL_PRESET_VALUES).toEqual(DECLARED_PRESET_VALUES)
    expect(MAX_DETAIL_PRESET_COPIES).toBe(DECLARED_MAX_COPIES)
    expect(MAX_DETAIL_DENSITY).toBe(DECLARED_MAX_DENSITY)
    expect(DETAIL_PRESET_VALUES.map(seededDetailPresetLabel)).toEqual([
      'Vent',
      'Access Cover',
      'Machinery',
      'Conduit',
    ])
  })

  it('reproduces placements for the same seed and varies with another seed', () => {
    const document = wallDocument()
    const first = expectPlan(plan(document, { seed: 11 }))
    const again = expectPlan(plan(document, { seed: 11 }))
    const second = expectPlan(plan(document, { seed: 12 }))
    expect(first.placements).toEqual(again.placements)
    expect(first.parts).toEqual(again.parts)
    expect(second.placements).not.toEqual(first.placements)
    expect(first.targetCount).toBe(Math.min(8, Math.ceil(first.eligibleArea * 0.2)))
  })

  it('keeps symmetric distances and excludes keep-out boxes', () => {
    const document = wallDocument()
    const keepOuts = [
      { min: { x: -4, y: 0, z: 0.4 }, max: { x: 0, y: 4, z: 0.7 } },
    ]
    const planned = expectPlan(
      plan(document, { density: 0.1, maxCount: 4, keepOuts }),
    )
    expect(planned.placements.length).toBeGreaterThan(0)
    for (const placement of planned.placements) {
      expect(placement.anchor.x).toBeGreaterThan(0)
    }
    const separation = 0.1 + 2 * 0.46
    for (let i = 0; i < planned.placements.length; i += 1) {
      for (let j = i + 1; j < planned.placements.length; j += 1) {
        expect(distance(planned.placements[i].anchor, planned.placements[j].anchor))
          .toBeGreaterThanOrEqual(separation - 1e-9)
      }
    }
  })

  it('reports hidden, tight and unsupported faces instead of poisoning the district', () => {
    const wide = createPrimitivePart({
      id: 'part-wide',
      name: 'Wide',
      kind: 'box',
      transform: transform({ x: 0, y: 0, z: 0 }, IDENTITY, { x: 8, y: 1, z: 8 }),
    })
    const hidden = createPrimitivePart({
      id: 'part-hidden',
      name: 'Hidden',
      kind: 'box',
      transform: transform({ x: 20, y: 0, z: 0 }),
    })
    const narrow = createPart({
      id: 'part-narrow',
      name: 'Narrow',
      mesh: {
        vertices: [
          { id: 'n0', position: { x: -0.05, y: 0, z: 0 } },
          { id: 'n1', position: { x: 0.05, y: 0, z: 0 } },
          { id: 'n2', position: { x: 0.05, y: 2, z: 0 } },
          { id: 'n3', position: { x: -0.05, y: 2, z: 0 } },
        ],
        faces: [
          {
            id: 'narrow-face',
            vertexIds: ['n0', 'n1', 'n2', 'n3'],
            baseColor: [100, 100, 100, 255],
            textureId: null,
            slot: null,
            uvs: null,
          },
        ],
      },
    })
    const degenerate = createPart({
      id: 'part-degenerate',
      name: 'Degenerate',
      mesh: {
        vertices: [
          { id: 'd0', position: { x: 0, y: 0, z: 0 } },
          { id: 'd1', position: { x: 1, y: 0, z: 0 } },
          { id: 'd2', position: { x: 2, y: 0, z: 0 } },
        ],
        faces: [
          {
            id: 'degenerate-face',
            vertexIds: ['d0', 'd1', 'd2'],
            baseColor: [100, 100, 100, 255],
            textureId: null,
            slot: null,
            uvs: null,
          },
        ],
      },
    })
    const document = createProject({
      id: 'project-skips',
      name: 'Skips',
      parts: [wide, hidden, narrow, degenerate],
    })
    const planned = expectPlan(
      planSeededDetail({
        document,
        faces: [
          faceRef(document, 0, 'part-wide-face-top'),
          faceRef(document, 1, 'part-hidden-face-top'),
          faceRef(document, 2, 'narrow-face'),
          faceRef(document, 3, 'degenerate-face'),
        ],
        preset: 'vent',
        seed: 3,
        density: 0.1,
        clearance: 0.1,
        maxCount: 4,
        scale: 1,
        keepOuts: [],
        hiddenPartIds: new Set(['part-hidden']),
        parentGroupId: null,
        groupId: 'group',
        groupName: 'Group',
        idPrefix: 'detail',
      }),
    )
    expect(planned.skippedFaces).toEqual([
      { faceId: 'part-hidden-face-top', reason: 'hidden' },
      { faceId: 'narrow-face', reason: 'tight' },
      { faceId: 'degenerate-face', reason: 'unsupported' },
    ])
    expect(planned.placements.length).toBeGreaterThan(0)
  })

  it('fails cleanly when every face is tight', () => {
    const narrow = createPart({
      id: 'part-narrow',
      name: 'Narrow',
      mesh: {
        vertices: [
          { id: 'n0', position: { x: -0.05, y: 0, z: 0 } },
          { id: 'n1', position: { x: 0.05, y: 0, z: 0 } },
          { id: 'n2', position: { x: 0.05, y: 2, z: 0 } },
          { id: 'n3', position: { x: -0.05, y: 2, z: 0 } },
        ],
        faces: [
          {
            id: 'narrow-face',
            vertexIds: ['n0', 'n1', 'n2', 'n3'],
            baseColor: [100, 100, 100, 255],
            textureId: null,
            slot: null,
            uvs: null,
          },
        ],
      },
    })
    const document = createProject({ id: 'project-tight', name: 'Tight', parts: [narrow] })
    const result = plan(document, {
      faces: [faceRef(document, 0, 'narrow-face')],
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.code).toBe('no-detail-faces')
  })

  it('builds conduit runs between consecutive anchors using the connect-points pose', () => {
    const document = wallDocument()
    const planned = expectPlan(
      plan(document, { preset: 'conduit', density: 0.2, maxCount: 6, clearance: 0.05 }),
    )
    expect(planned.placements.length).toBeGreaterThan(1)
    expect(planned.parts).toHaveLength(planned.placements.length * 2 - 1)
    expect(planned.parts.filter((part) => part.id.includes('-run-'))).toHaveLength(
      planned.placements.length - 1,
    )
    const junction = planned.parts[0]
    expect(junction.geometry.kind).toBe('primitive')
    expect(junction.name).toBe('Conduit 1')
  })

  it('stream matches the pinned mulberry32 convention', () => {
    const next = createSeededDetailUint32Stream(42)
    expect([next(), next(), next()]).toEqual([2581720956, 1925393290, 3661312704])
  })
})
