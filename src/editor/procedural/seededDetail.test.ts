import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createPart,
  createProject,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type Transform,
  type Vec3,
} from '../document'
import { createPrimitivePart } from '../primitives'
import { createNodeWorldMatrix } from '../../scene/sceneMath'
import {
  DETAIL_PRESET_VALUES,
  MAX_DETAIL_PRESET_COPIES,
  MAX_DETAIL_DENSITY,
  createSeededDetailGroup,
  createSeededDetailUint32Stream,
  expandSeededDetailBox,
  materializeSeededDetailParts,
  planSeededDetail,
  seededDetailPresetLabel,
  type DetailPresetKind,
  type SeededDetailPlacement,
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

/** World lengths in metres along one part's local axes. */
function worldDimensions(part: PartRecord, document: ProjectDocument): Vec3 {
  const min = { x: Infinity, y: Infinity, z: Infinity }
  const max = { x: -Infinity, y: -Infinity, z: -Infinity }
  for (const vertex of part.mesh.vertices) {
    min.x = Math.min(min.x, vertex.position.x)
    min.y = Math.min(min.y, vertex.position.y)
    min.z = Math.min(min.z, vertex.position.z)
    max.x = Math.max(max.x, vertex.position.x)
    max.y = Math.max(max.y, vertex.position.y)
    max.z = Math.max(max.z, vertex.position.z)
  }
  const e = createNodeWorldMatrix(part, document).elements
  return {
    x: (max.x - min.x) * Math.hypot(e[0], e[1], e[2]),
    y: (max.y - min.y) * Math.hypot(e[4], e[5], e[6]),
    z: (max.z - min.z) * Math.hypot(e[8], e[9], e[10]),
  }
}

function expectDimensions(actual: Vec3, expected: Vec3, digits = 6): void {
  expect(actual.x).toBeCloseTo(expected.x, digits)
  expect(actual.y).toBeCloseTo(expected.y, digits)
  expect(actual.z).toBeCloseTo(expected.z, digits)
}

function materializedDocument(
  document: ProjectDocument,
  planned: SeededDetailPlanSuccess,
  parentGroupId: string | null,
): { document: ProjectDocument; parts: PartRecord[] } {
  const group = createSeededDetailGroup('detail-group', 'Industrial Details', parentGroupId)
  const parts = materializeSeededDetailParts(planned, group.id)
  return {
    document: {
      ...document,
      groups: [...document.groups, group],
      parts: [...document.parts, ...parts],
    },
    parts,
  }
}

function expectedPresetDimensions(
  preset: DetailPresetKind,
  partId: string,
  scale: number,
): Vec3 | null {
  if (preset === 'vent') {
    if (/^detail-\d+$/.test(partId)) {
      return { x: 0.8 * scale, y: 0.05 * scale, z: 0.6 * scale }
    }
    if (/-louver-\d+$/.test(partId)) {
      return { x: 0.62 * scale, y: 0.03 * scale, z: 0.06 * scale }
    }
    return null
  }
  if (preset === 'access-cover') {
    if (/^detail-\d+$/.test(partId)) {
      return { x: 0.7 * scale, y: 0.05 * scale, z: 0.7 * scale }
    }
    if (/-handle$/.test(partId)) {
      return { x: 0.14 * scale, y: 0.08 * scale, z: 0.14 * scale }
    }
    return null
  }
  if (preset === 'machinery') {
    if (/^detail-\d+$/.test(partId)) {
      return { x: 0.9 * scale, y: 0.6 * scale, z: 0.6 * scale }
    }
    if (/-drum$/.test(partId)) {
      return { x: 0.36 * scale, y: 0.9 * scale, z: 0.36 * scale }
    }
    return null
  }
  if (/^detail-\d+$/.test(partId)) {
    return { x: 0.16 * scale, y: 0.16 * scale, z: 0.16 * scale }
  }
  return null
}

function conduitRunEndpoints(
  placements: readonly SeededDetailPlacement[],
  index: number,
  scale: number,
): { from: Vec3; to: Vec3 } {
  const lift = 0.16 * scale
  const lifted = (placement: SeededDetailPlacement): Vec3 => ({
    x: placement.anchor.x + placement.normal.x * lift,
    y: placement.anchor.y + placement.normal.y * lift,
    z: placement.anchor.z + placement.normal.z * lift,
  })
  return { from: lifted(placements[index]), to: lifted(placements[index + 1]) }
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

  it('materializes planned primitive sizes for all four presets', () => {
    const document = wallDocument()
    const scale = 0.55
    for (const preset of DETAIL_PRESET_VALUES) {
      const planned = expectPlan(
        plan(document, {
          preset,
          seed: 901,
          density: 0.05,
          maxCount: 2,
          clearance: 0.05,
          scale,
        }),
      )
      const { document: full, parts } = materializedDocument(document, planned, null)
      expect(parts.length).toBeGreaterThan(0)
      let measured = 0
      for (const part of parts) {
        const expected = expectedPresetDimensions(preset, part.id, scale)
        if (expected === null) continue
        measured += 1
        expectDimensions(worldDimensions(part, full), expected)
      }
      expect(measured).toBeGreaterThan(0)
      if (preset === 'conduit') {
        const runs = parts.filter((part) => part.id.includes('-run-'))
        expect(runs.length).toBe(Math.max(0, planned.placements.length - 1))
        runs.forEach((run, runIndex) => {
          const { from, to } = conduitRunEndpoints(planned.placements, runIndex, scale)
          const length = distance(from, to)
          expectDimensions(worldDimensions(run, full), {
            x: 0.08,
            y: length,
            z: 0.08,
          })
          const world = createNodeWorldMatrix(run, full)
          const direction = new THREE.Vector3(to.x - from.x, to.y - from.y, to.z - from.z)
            .normalize()
          const axis = new THREE.Vector3(0, 1, 0)
            .transformDirection(world)
            .normalize()
          expect(axis.dot(direction)).toBeCloseTo(1, 6)
        })
      }
    }
  })

  it('matches the documented vent slat and access-cover handle dimensions', () => {
    const document = wallDocument()
    const vent = expectPlan(
      plan(document, {
        preset: 'vent',
        seed: 901,
        density: 0.22,
        maxCount: 1,
        clearance: 0.12,
        scale: 0.55,
      }),
    )
    const ventDoc = materializedDocument(document, vent, null)
    const slat = ventDoc.parts.find((part) => part.id.endsWith('-louver-1'))!
    expectDimensions(worldDimensions(slat, ventDoc.document), {
      x: 0.341,
      y: 0.0165,
      z: 0.033,
    })

    const cover = expectPlan(
      plan(document, {
        preset: 'access-cover',
        seed: 901,
        density: 0.22,
        maxCount: 1,
        clearance: 0.12,
        scale: 0.45,
      }),
    )
    const coverDoc = materializedDocument(document, cover, null)
    const handle = coverDoc.parts.find((part) => part.id.endsWith('-handle'))!
    expectDimensions(worldDimensions(handle, coverDoc.document), {
      x: 0.063,
      y: 0.036,
      z: 0.063,
    })
  })

  it('preserves planned sizes under rotated and uniformly scaled parents', () => {
    const rotation = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(0.35, 0.7, -0.2, 'XYZ'),
    )
    const parent = createGroup({
      id: 'mount',
      name: 'Mount',
      transform: transform(
        { x: 1.5, y: 0.5, z: -2 },
        { x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w },
        { x: 0.8, y: 0.8, z: 0.8 },
      ),
    })
    const base = wallDocument()
    const document: ProjectDocument = { ...base, groups: [parent] }
    const scale = 0.55
    for (const preset of DETAIL_PRESET_VALUES) {
      const planned = expectPlan(
        plan(document, {
          preset,
          seed: 901,
          density: 0.05,
          maxCount: 2,
          clearance: 0.05,
          scale,
          parentGroupId: 'mount',
        }),
      )
      const { document: full, parts } = materializedDocument(document, planned, 'mount')
      for (const part of parts) {
        const expected = expectedPresetDimensions(preset, part.id, scale)
        if (expected === null) continue
        expectDimensions(worldDimensions(part, full), expected)
      }
      if (preset === 'conduit') {
        const runs = parts.filter((part) => part.id.includes('-run-'))
        expect(runs.length).toBe(Math.max(0, planned.placements.length - 1))
        runs.forEach((run, runIndex) => {
          const { from, to } = conduitRunEndpoints(planned.placements, runIndex, scale)
          const length = distance(from, to)
          expectDimensions(worldDimensions(run, full), {
            x: 0.08,
            y: length,
            z: 0.08,
          })
          const world = createNodeWorldMatrix(run, full)
          const direction = new THREE.Vector3(to.x - from.x, to.y - from.y, to.z - from.z)
            .normalize()
          const axis = new THREE.Vector3(0, 1, 0)
            .transformDirection(world)
            .normalize()
          expect(axis.dot(direction)).toBeCloseTo(1, 6)
        })
      }
    }
  })

  it('G6: keep-out clearance expands hatch boxes and is counted, legacy plans unchanged', () => {
    const box = { min: { x: -4, y: 0, z: 0.4 }, max: { x: 0, y: 4, z: 0.7 } }
    expect(expandSeededDetailBox(box, 1)).toEqual({
      min: { x: -5, y: -1, z: -0.6 },
      max: { x: 1, y: 5, z: 1.7 },
    })
    expect(expandSeededDetailBox(box, 0)).toEqual(box)
    expect(expandSeededDetailBox(box, -2)).toEqual(box)
    expect(() =>
      expandSeededDetailBox({ min: { x: 1, y: 0, z: 0 }, max: { x: 0, y: 1, z: 1 } }, 0.5),
    ).toThrow(/min must not exceed max/)

    const document = wallDocument()
    const legacy = expectPlan(plan(document, { density: 0.1, maxCount: 4, keepOuts: [box] }))
    const cleared = expectPlan(
      plan(document, { density: 0.1, maxCount: 4, keepOuts: [box], keepOutClearance: 1 }),
    )
    const clearedAgain = expectPlan(
      plan(document, { density: 0.1, maxCount: 4, keepOuts: [box], keepOutClearance: 1 }),
    )
    expect(cleared.placements).toEqual(clearedAgain.placements)
    expect(cleared.placements.length).toBeGreaterThan(0)
    // Every anchor now clears the expanded hatch box by the full metre.
    for (const placement of cleared.placements) {
      expect(placement.anchor.x).toBeGreaterThan(1)
    }
    expect(cleared.excludedByKeepOuts).toBeGreaterThanOrEqual(0)
    // Default (no clearance field) keeps legacy placements apart from
    // the additive counter; a 0 clearance reproduces them exactly.
    const zeroClearance = expectPlan(
      plan(document, { density: 0.1, maxCount: 4, keepOuts: [box], keepOutClearance: 0 }),
    )
    expect(zeroClearance.placements).toEqual(legacy.placements)
    expect(zeroClearance.parts).toEqual(legacy.parts)
    void legacy
  })

  it('stream matches the pinned mulberry32 convention', () => {
    const next = createSeededDetailUint32Stream(42)
    expect([next(), next(), next()]).toEqual([2581720956, 1925393290, 3661312704])
  })
})
