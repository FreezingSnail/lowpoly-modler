import { describe, expect, it } from 'vitest'

import {
  createGroup,
  createPart,
  createProject,
  type PartRecord,
  type ProjectDocument,
  type SolidFace,
  type Transform,
  type Vec3,
} from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import { clipPoseOverrides } from '../editor/animationPose'
import { evaluateSkinVertex } from '../editor/skinDeformation'
import { applySkinBindPlan, persistedSkinBind, planSkinBind } from '../editor/partSkin'
import { armPart, armRows, boundArmDocument } from '../editor/partSkin.fixture'
import { measureSurfaceEvidence } from './surfaceEvidence'
import {
  PosedSurfaceEvidenceError,
  clearPosedSurfaceEvidenceCache,
  createPosedSurfaceEvidenceCache,
  measurePosedSurfaceEvidence,
  posedGeometryDigest,
  resolvePosedFrameSnapshot,
  type PosedPairRow,
  type PosedSurfaceEvidence,
  type PosedSurfaceEvidenceRequest,
} from './posedSurfaceEvidence'

const REV = 7
const identity = { x: 0, y: 0, z: 0, w: 1 }
const unit = { x: 1, y: 1, z: 1 }

function tr(
  x: number,
  y: number,
  z: number,
  scale: Vec3 = unit,
  rotation: Transform['rotation'] = identity,
): Transform {
  return { position: { x, y, z }, rotation, scale, pivot: { x: 0, y: 0, z: 0 } }
}

const quatY = (degrees: number) => {
  const half = (degrees * Math.PI) / 360
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) }
}
const quatX = (degrees: number) => {
  const half = (degrees * Math.PI) / 360
  return { x: Math.sin(half), y: 0, z: 0, w: Math.cos(half) }
}

function box(id: string, t: Transform, parentGroupId: string | null = null): PartRecord {
  return createPart({
    id,
    name: id,
    parentGroupId,
    transform: t,
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

function trianglePart(
  id: string,
  triangles: ReadonlyArray<readonly [Vec3, Vec3, Vec3]>,
  transform: Transform = tr(0, 0, 0),
): PartRecord {
  const vertices: Array<{ id: string; position: Vec3 }> = []
  const faces: SolidFace[] = []
  triangles.forEach((corners, faceIndex) => {
    const ids: string[] = []
    corners.forEach((corner, cornerIndex) => {
      const vertexId = `${id}-v${faceIndex}-${cornerIndex}`
      ids.push(vertexId)
      vertices.push({ id: vertexId, position: { ...corner } })
    })
    faces.push({
      id: `${id}-f${faceIndex}`,
      vertexIds: ids,
      baseColor: [200, 200, 200, 255],
      textureId: null,
      slot: null,
      uvs: null,
    })
  })
  return createPart({
    id,
    name: id,
    parentGroupId: null,
    transform,
    mesh: { vertices, faces },
  })
}

function project(
  parts: PartRecord[],
  options: {
    id?: string
    groups?: ProjectDocument['groups']
    clips?: ProjectDocument['clips']
  } = {},
): ProjectDocument {
  return createProject({
    id: options.id ?? 'project-posed',
    name: options.id ?? 'Posed',
    parts,
    groups: options.groups ?? [],
    clips: options.clips ?? [],
  })
}

const key = (
  frame: number,
  position: Vec3,
  rotation: Transform['rotation'] = identity,
  scale?: Vec3,
) => ({
  frame,
  position,
  rotation,
  ...(scale === undefined ? {} : { scale }),
})

/** Uncached single-shot measurement unless a cache is supplied. */
function measure(
  document: ProjectDocument,
  extra: Partial<PosedSurfaceEvidenceRequest> = {},
): PosedSurfaceEvidence {
  return measurePosedSurfaceEvidence(document, {
    revision: REV,
    cache: undefined,
    ...extra,
  } as PosedSurfaceEvidenceRequest, { cache: null })
}

function pairRow(result: PosedSurfaceEvidence, a: string, b: string): PosedPairRow {
  const sorted = a < b ? [a, b] : [b, a]
  const row = result.pairs.find(
    (candidate) => candidate.partIds[0] === sorted[0] && candidate.partIds[1] === sorted[1],
  )
  if (row === undefined) throw new Error(`no pair row for ${sorted.join('::')}`)
  return row
}

function crossingDoc(): ProjectDocument {
  return project(
    [box('wall', tr(0, 0, 0)), box('mover', tr(2, 0, 0))],
    {
      id: 'p-cross-posed',
      clips: [{
        id: 'cross',
        name: 'Cross',
        endFrame: 10,
        loop: false,
        tracks: [{
          nodeId: 'mover',
          keys: [key(0, { x: 2, y: 0, z: 0 }), key(10, { x: -2, y: 0, z: 0 })],
        }],
      }],
    },
  )
}

describe('rest preservation', () => {
  it('reproduces measureSurfaceEvidence detail/coplanar rows for rigid boxes at rest', () => {
    const support = box('support', tr(0, 0, 0))
    const detail = box('detail', tr(0, 1, 0))
    const document = project([support, detail], { id: 'p-rest-preserve' })
    const detailPairs = [{ detailId: 'detail', supportId: 'support' }]

    const rest = measureSurfaceEvidence(document, {
      surfaceNodeIds: ['detail', 'support'],
      detailPairs,
    })!
    expect(rest.pose).toBe('rest')

    const posed = measure(document, {
      surfaceNodeIds: ['detail', 'support'],
      detailPairs,
    })
    expect(posed.sample).toEqual({ kind: 'rest', revision: REV, clipId: null, frame: null })
    expect(posed.units).toEqual({
      length: 'meters',
      area: 'square-meters',
      angle: 'degrees',
    })

    const { placement, intentional, intentionalReason, witnessPoint, ...base } =
      posed.detailPairs[0]
    expect(base).toEqual(rest.detailPairs[0])
    expect(placement).toBe('contact')
    expect(intentional).toBe(false)
    expect(witnessPoint).not.toBeNull()

    expect(rest.coplanar.candidates.length).toBeGreaterThan(0)
    expect(
      posed.coplanar.candidates.map((candidate) => {
        const { witnessPoint, ...restCandidate } = candidate
        void witnessPoint
        return restCandidate
      }),
    ).toEqual(rest.coplanar.candidates)
    for (const candidate of posed.coplanar.candidates) {
      expect(candidate.defectClaim).toBe(false)
      expect(candidate.witnessPoint.y).toBeCloseTo(0.5, 6)
    }

    // Face-to-face touch: intersecting coplanar triangles at zero depth are
    // contact evidence, not penetration.
    const row = pairRow(posed, 'detail', 'support')
    expect(row.classification).toBe('contact')
    expect(row.intersecting).toBe(true)
    expect(row.gapM).toBe(0)
    expect(row.boundsPenetrationM).toBe(0)
    expect(posed.coverage.status).toBe('complete')
  })

  it('keeps rest and clip sample spaces distinct on the same document', () => {
    const document = crossingDoc()
    const rest = measure(document, {
      detailPairs: [{ detailId: 'mover', supportId: 'wall' }],
    })
    expect(rest.sample.kind).toBe('rest')
    expect(pairRow(rest, 'mover', 'wall').classification).toBe('clear')

    const posed = measure(document, {
      clipId: 'cross',
      frame: 5,
      detailPairs: [{ detailId: 'mover', supportId: 'wall' }],
    })
    expect(posed.sample).toEqual({
      kind: 'clip',
      revision: REV,
      clipId: 'cross',
      frame: 5,
    })
    expect(pairRow(posed, 'mover', 'wall').classification).toBe('penetration')
  })
})

describe('placements at rest: penetration, intentional, floating, buried, bounds-only', () => {
  it('reports penetration with a triangle witness on the support face', () => {
    const document = project(
      [box('support', tr(0, 0, 0)), box('mover', tr(0, 0.75, 0))],
      { id: 'p-penetration' },
    )
    const result = measure(document, {
      partIds: ['mover', 'support'],
      detailPairs: [{ detailId: 'mover', supportId: 'support' }],
      clearanceM: 0.05,
    })
    const row = pairRow(result, 'mover', 'support')
    expect(row.classification).toBe('penetration')
    expect(row.intersecting).toBe(true)
    expect(row.gapM).toBe(0)
    expect(row.boundsPenetrationM).toBeCloseTo(0.25, 6)
    expect(row.boundsPenetrationAxis).toBe('y')
    expect(row.witnessPoint).not.toBeNull()
    // First witness in triangle order lies in the overlap slab (here on the
    // mover's underside plane inside the support's side faces).
    expect(Math.abs(row.witnessPoint!.x)).toBeLessThanOrEqual(0.5 + 1e-9)
    expect(Math.abs(row.witnessPoint!.z)).toBeLessThanOrEqual(0.5 + 1e-9)
    expect(row.witnessPoint!.y).toBeGreaterThanOrEqual(0.25 - 1e-9)
    expect(row.witnessPoint!.y).toBeLessThanOrEqual(0.5 + 1e-9)
    expect(row.witnessFaceIds).toHaveLength(2)
    expect(result.detailPairs[0].placement).toBe('penetrating')

    const finding = result.findings.find((entry) => entry.class === 'penetration')
    expect(finding).toMatchObject({
      severity: 'collision',
      defectClaim: true,
      candidate: false,
      intentional: false,
    })
    expect(finding!.key).toContain('penetration|mover|support')
    expect(finding!.key).toContain('rest')
    expect(result.counts.penetrations).toBe(1)
    expect(result.coverage.status).toBe('complete')
  })

  it('reports a declared sunk pair as intentional contact, preserving depth evidence', () => {
    const document = project(
      [box('support', tr(0, 0, 0)), box('mover', tr(0, 0.75, 0))],
      { id: 'p-intentional' },
    )
    const result = measure(document, {
      partIds: ['mover', 'support'],
      intentionalContacts: [{ partIds: ['support', 'mover'], reason: 'seated panel' }],
      toleranceM: 0.01,
      clearanceM: 0.05,
    })
    const row = pairRow(result, 'mover', 'support')
    expect(row.classification).toBe('intentional-contact')
    expect(row.intentionalReason).toBe('seated panel')
    expect(row.boundsPenetrationM).toBeCloseTo(0.25, 6)
    expect(result.counts.penetrations).toBe(0)
    expect(result.counts.intentionalContacts).toBe(1)
    expect(result.findings).toHaveLength(1)
    expect(result.findings[0]).toMatchObject({
      class: 'intentional-contact',
      severity: 'intentional',
      defectClaim: false,
      reason: 'seated panel',
    })
  })

  it('reports floating detail placement with the plane gap as witness distance', () => {
    const document = project(
      [box('support', tr(0, 0, 0)), box('detail', tr(0, 1.5, 0))],
      { id: 'p-floating' },
    )
    const result = measure(document, {
      detailPairs: [{ detailId: 'detail', supportId: 'support' }],
      toleranceM: 0.01,
      clearanceM: 0.05,
    })
    const measured = result.detailPairs[0]
    expect(measured.placement).toBe('floating')
    expect(measured.detailPlaneDistance!.min).toBeCloseTo(0.5, 6)
    expect(measured.witnessPoint!.y).toBeCloseTo(1, 6)
    // The explicit pair is exact-tested even though its bounds are far apart.
    const row = pairRow(result, 'detail', 'support')
    expect(row.classification).toBe('clear')
    expect(row.gapM).toBeCloseTo(0.5, 6)
    expect(result.counts.floating).toBe(1)
    expect(result.findings.find((entry) => entry.class === 'floating')).toMatchObject({
      severity: 'placement',
      defectClaim: false,
      candidate: true,
    })
  })

  it('reports a fully inside detail as buried even though surface distance is clear', () => {
    const document = project(
      [box('support', tr(0, 0, 0, { x: 4, y: 4, z: 4 })), box('detail', tr(0, 0, 0, { x: 0.5, y: 0.5, z: 0.5 }))],
      { id: 'p-buried' },
    )
    const result = measure(document, {
      detailPairs: [{ detailId: 'detail', supportId: 'support' }],
      toleranceM: 0.01,
      clearanceM: 0.05,
    })
    const measured = result.detailPairs[0]
    expect(measured.status).toBe('measured')
    expect(measured.placement).toBe('buried')
    expect(measured.detailPlaneDistance!.max).toBeLessThan(-0.01)
    const row = pairRow(result, 'detail', 'support')
    // Surfaces never cross and are 1.75 m apart although the bounds nest:
    // the pair row alone reports only bounds-only — the placement
    // measurement carries the burial evidence.
    expect(row.classification).toBe('bounds-only')
    expect(row.intersecting).toBe(false)
    expect(result.counts.buried).toBe(1)
    expect(result.findings.find((entry) => entry.class === 'buried')).toMatchObject({
      severity: 'placement',
      defectClaim: false,
    })
  })

  it('never infers a defect from bounds alone (rotated thin boxes, disjoint triangles)', () => {
    const offset = 0.5 * Math.SQRT1_2
    const rotation = quatY(45)
    const document = project(
      [
        box('a', tr(0, 0, 0, { x: 2, y: 1, z: 0.2 }, rotation)),
        box('b', tr(offset, 0, offset, { x: 2, y: 1, z: 0.2 }, rotation)),
      ],
      { id: 'p-bounds-only' },
    )
    const result = measure(document, {
      partIds: ['a', 'b'],
      toleranceM: 0.001,
      clearanceM: 0.05,
    })
    const row = pairRow(result, 'a', 'b')
    expect(row.classification).toBe('bounds-only')
    expect(row.intersecting).toBe(false)
    expect(row.boundsPenetrationM).toBeGreaterThan(0)
    expect(row.gapM).not.toBeNull()
    expect(row.gapM!).toBeGreaterThan(0.05)
    expect(result.counts.boundsOnly).toBe(1)
    expect(result.findings).toEqual([])
    expect(result.coverage.status).toBe('complete')
  })

  // Follow-up (1): the first intersecting pair in triangle order is a coplanar
  // touch, but a later pair crosses non-coplanarly at zero bounds depth. The
  // classification must use the determinative crossing witness, not the
  // first touch.
  it('finds a later crossing witness past an earlier coplanar touch', () => {
    const coplanarA: readonly [Vec3, Vec3, Vec3] = [
      { x: 0, y: 0, z: 0 },
      { x: 2, y: 0, z: 0 },
      { x: 0, y: 2, z: 0 },
    ]
    const crossingA: readonly [Vec3, Vec3, Vec3] = [
      { x: 0.75, y: 0.75, z: -1 },
      { x: 0.75, y: 0.75, z: 1 },
      { x: 1.75, y: 0.75, z: 0 },
    ]
    const coplanarB: readonly [Vec3, Vec3, Vec3] = [
      { x: 0.5, y: 0.5, z: 0 },
      { x: 1.5, y: 0.5, z: 0 },
      { x: 0.5, y: 1.5, z: 0 },
    ]
    const document = project(
      [trianglePart('a', [coplanarA, crossingA]), trianglePart('b', [coplanarB])],
      { id: 'p-crossing-witness' },
    )
    const result = measure(document, {
      partIds: ['a', 'b'],
      toleranceM: 0.001,
      clearanceM: 0.05,
    })
    const row = pairRow(result, 'a', 'b')
    expect(row.boundsPenetrationM).toBe(0)
    expect(row.classification).toBe('penetration')
    expect(row.witnessFaceIds).toEqual(['a-f1', 'b-f0'])
    expect(row.witnessPoint!.x).toBeCloseTo(0.75, 6)
    expect(row.witnessPoint!.y).toBeCloseTo(0.75, 6)
    expect(row.witnessPoint!.z).toBeCloseTo(0, 6)
    expect(row.witnessComplete).toBe(true)
  })

  it('tracks floating then penetrating then buried placements across animation', () => {
    const document = project(
      [
        box('support', tr(0, 0, 0, { x: 4, y: 4, z: 4 })),
        box('detail', tr(3, 0, 0, { x: 0.5, y: 0.5, z: 0.5 })),
      ],
      {
        id: 'p-animated-placements',
        clips: [{
          id: 'sink',
          name: 'Sink',
          endFrame: 10,
          loop: false,
          tracks: [{
            nodeId: 'detail',
            keys: [
              key(0, { x: 3, y: 0, z: 0 }),
              key(10, { x: 0, y: 0, z: 0 }),
            ],
          }],
        }],
      },
    )
    const detailPairs = [{ detailId: 'detail', supportId: 'support' }]
    const base = { clipId: 'sink', detailPairs, toleranceM: 0.001, clearanceM: 0.05 }

    const start = measure(document, { ...base, frame: 0 })
    expect(start.detailPairs[0].placement).toBe('floating')
    expect(start.detailPairs[0].detailPlaneDistance!.min).toBeCloseTo(0.75, 6)

    // Frame 10/3 puts the detail centre at x=2, straddling the support face.
    const middle = measure(document, { ...base, frame: 10 / 3 })
    expect(middle.detailPairs[0].placement).toBe('penetrating')
    expect(pairRow(middle, 'detail', 'support').classification).toBe('penetration')

    const end = measure(document, { ...base, frame: 10 })
    expect(end.detailPairs[0].placement).toBe('buried')
    expect(end.counts.buried).toBe(1)
    expect(end.findings.find((entry) => entry.class === 'buried')).toBeDefined()
  })

  it('tracks contact then floating placements across animation', () => {
    const document = project(
      [box('support', tr(0, 0, 0)), box('detail', tr(0, 1, 0))],
      {
        id: 'p-animated-floating',
        clips: [{
          id: 'lift',
          name: 'Lift',
          endFrame: 10,
          loop: false,
          tracks: [{
            nodeId: 'detail',
            keys: [
              key(0, { x: 0, y: 1, z: 0 }),
              key(10, { x: 0, y: 1.5, z: 0 }),
            ],
          }],
        }],
      },
    )
    const detailPairs = [{ detailId: 'detail', supportId: 'support' }]
    const start = measure(document, { clipId: 'lift', frame: 0, detailPairs })
    expect(start.detailPairs[0].placement).toBe('contact')
    const end = measure(document, { clipId: 'lift', frame: 10, detailPairs, clearanceM: 0.05 })
    expect(end.detailPairs[0].placement).toBe('floating')
    expect(end.detailPairs[0].detailPlaneDistance!.min).toBeCloseTo(0.5, 6)
  })
})

describe('coplanar and near-parallel overlap', () => {
  const triA: readonly [Vec3, Vec3, Vec3] = [
    { x: 0, y: 0, z: 0 },
    { x: 2, y: 0, z: 0 },
    { x: 0, y: 2, z: 0 },
  ]
  const triB: readonly [Vec3, Vec3, Vec3] = [
    { x: 0.5, y: 0.5, z: 0 },
    { x: 1.5, y: 0.5, z: 0 },
    { x: 0.5, y: 1.5, z: 0 },
  ]

  it('finds the coplanar overlap at rest and after a shared rotation, with rotated witness', () => {
    const restDoc = project([trianglePart('a', [triA]), trianglePart('b', [triB])], {
      id: 'p-coplanar-rest',
    })
    const rest = measure(restDoc, { surfaceNodeIds: ['a', 'b'], toleranceM: 0.001 })
    expect(rest.coplanar.candidates).toHaveLength(1)
    expect(rest.coplanar.candidates[0]).toMatchObject({
      partIds: ['a', 'b'],
      planeDistance: 0,
      candidate: true,
      defectClaim: false,
    })
    expect(rest.coplanar.candidates[0].overlapArea).toBeCloseTo(0.5, 6)
    expect(rest.coplanar.candidates[0].witnessPoint.x).toBeCloseTo(5 / 6, 6)
    expect(rest.coplanar.candidates[0].witnessPoint.y).toBeCloseTo(5 / 6, 6)
    expect(rest.coplanar.candidates[0].witnessPoint.z).toBeCloseTo(0, 6)

    const rotation = quatY(30)
    const rotatedDoc = project(
      [trianglePart('a', [triA], tr(0, 0, 0, unit, rotation)), trianglePart('b', [triB], tr(0, 0, 0, unit, rotation))],
      { id: 'p-coplanar-rotated' },
    )
    const rotated = measure(rotatedDoc, { surfaceNodeIds: ['a', 'b'], toleranceM: 0.001 })
    expect(rotated.coplanar.candidates).toHaveLength(1)
    expect(rotated.coplanar.candidates[0].planeDistance).toBe(0)
    expect(rotated.coplanar.candidates[0].overlapArea).toBeCloseTo(0.5, 6)
    const witness = rotated.coplanar.candidates[0].witnessPoint
    expect(witness.x).toBeCloseTo((5 / 6) * Math.cos(Math.PI / 6), 6)
    expect(witness.y).toBeCloseTo(5 / 6, 6)
    expect(witness.z).toBeCloseTo(-(5 / 6) * Math.sin(Math.PI / 6), 6)
  })

  it('finds near-parallel overlap inside the angle tolerance and rejects it outside', () => {
    const angle = (2 * Math.PI) / 180
    const center = { x: 5 / 6, y: 5 / 6 }
    const tiltedB = triB.map((point) => ({
      x: point.x,
      y: center.y + (point.y - center.y) * Math.cos(angle),
      z: (point.y - center.y) * Math.sin(angle),
    })) as unknown as readonly [Vec3, Vec3, Vec3]
    const document = project([trianglePart('a', [triA]), trianglePart('b', [tiltedB])], {
      id: 'p-near-parallel',
    })

    const within = measure(document, { surfaceNodeIds: ['a', 'b'], toleranceM: 0.001 })
    expect(within.coplanar.candidates).toHaveLength(1)
    expect(within.coplanar.candidates[0].parallelDeviationDegrees).toBeGreaterThan(1.9)
    expect(within.coplanar.candidates[0].parallelDeviationDegrees).toBeLessThan(2.1)
    expect(within.coplanar.candidates[0].defectClaim).toBe(false)

    const outside = measure(document, {
      surfaceNodeIds: ['a', 'b'],
      toleranceM: 0.001,
      angleToleranceDegrees: 1,
    })
    expect(outside.coplanar.candidates).toEqual([])
    expect(outside.coplanar.totalCandidateCount).toBe(0)
  })

  it('rejects coplanar candidates beyond the plane tolerance', () => {
    const liftedB = triB.map((point) => ({ ...point, z: 0.01 })) as unknown as readonly [Vec3, Vec3, Vec3]
    const document = project([trianglePart('a', [triA]), trianglePart('b', [liftedB])], {
      id: 'p-coplanar-offset',
    })
    const result = measure(document, { surfaceNodeIds: ['a', 'b'], toleranceM: 0.001 })
    expect(result.coplanar.candidates).toEqual([])
  })
})

describe('rotation, scale and reflection at rest', () => {
  it('detects penetration only after a 45-degree rest rotation brings the corner in', () => {
    const wall = box('wall', tr(0, 0, 0))
    const detailPairs = [{ detailId: 'mover', supportId: 'wall' }]
    const clearDoc = project([wall, box('mover', tr(1.2, 0, 0))], { id: 'p-rot-rest-clear' })
    const clear = measure(clearDoc, {
      detailPairs,
      toleranceM: 0.01,
      clearanceM: 0.05,
    })
    expect(pairRow(clear, 'mover', 'wall').classification).toBe('clear')
    expect(pairRow(clear, 'mover', 'wall').gapM).toBeCloseTo(0.2, 6)

    const rotatedDoc = project(
      [wall, box('mover', tr(1.2, 0, 0, unit, quatY(45)))],
      { id: 'p-rot-rest-hit' },
    )
    const hit = measure(rotatedDoc, {
      detailPairs,
      toleranceM: 0.001,
      clearanceM: 0.05,
    })
    const row = pairRow(hit, 'mover', 'wall')
    expect(row.classification).toBe('penetration')
    // Witness lies just inside the wall's right face (the rotated corner).
    expect(row.witnessPoint!.x).toBeGreaterThan(0.49)
    expect(row.witnessPoint!.x).toBeLessThanOrEqual(0.5 + 1e-9)
    expect(hit.findings.find((entry) => entry.class === 'penetration')?.defectClaim).toBe(true)
  })

  it('detects penetration only after a rest x3 scale', () => {
    const detailPairs = [{ detailId: 'mover', supportId: 'wall' }]
    const clearDoc = project([box('wall', tr(0, 0, 0)), box('mover', tr(1.9, 0, 0))], {
      id: 'p-scale-rest-clear',
    })
    expect(
      pairRow(measure(clearDoc, { detailPairs, clearanceM: 0.05 }), 'mover', 'wall')
        .classification,
    ).toBe('clear')

    const scaledDoc = project(
      [box('wall', tr(0, 0, 0)), box('mover', tr(1.9, 0, 0, { x: 3, y: 1, z: 1 }))],
      { id: 'p-scale-rest-hit' },
    )
    const hit = measure(scaledDoc, {
      detailPairs,
      toleranceM: 0.001,
      clearanceM: 0.05,
    })
    const row = pairRow(hit, 'mover', 'wall')
    expect(row.classification).toBe('penetration')
    expect(row.boundsPenetrationM).toBeCloseTo(0.1, 6)
    expect(row.boundsPenetrationAxis).toBe('x')
  })

  it('supports reflected rest poses and reports the reflection per part', () => {
    const document = project(
      [
        box('wall', tr(0, 0, 0)),
        box('mover', tr(1, 0, 0, { x: -1, y: 1, z: 1 })),
      ],
      { id: 'p-reflected' },
    )
    const result = measure(document, {
      partIds: ['mover', 'wall'],
      surfaceNodeIds: ['mover', 'wall'],
      toleranceM: 0.001,
      clearanceM: 0.05,
    })
    const mover = result.parts.find((part) => part.partId === 'mover')!
    expect(mover.supported).toBe(true)
    expect(mover.reflected).toBe(true)
    expect(mover.determinant).toBeCloseTo(-1, 9)
    expect(pairRow(result, 'mover', 'wall').classification).toBe('contact')
    expect(result.coplanar.candidates.length).toBeGreaterThan(0)
  })
})

describe('animated poses (clip frame)', () => {
  it('samples translation at integer and fractional frames', () => {
    const document = crossingDoc()
    const detailPairs = [{ detailId: 'mover', supportId: 'wall' }]
    const base = { clipId: 'cross', detailPairs, toleranceM: 0.001, clearanceM: 0.05 }

    const start = measure(document, { ...base, frame: 0 })
    expect(pairRow(start, 'mover', 'wall').classification).toBe('clear')
    expect(pairRow(start, 'mover', 'wall').gapM).toBeCloseTo(1, 6)

    const quarter = measure(document, { ...base, frame: 2.5 })
    expect(quarter.sample.frame).toBe(2.5)
    // x = 1 at frame 2.5: faces exactly touch (fractional sample, not rounded).
    expect(pairRow(quarter, 'mover', 'wall').classification).toBe('contact')

    const middle = measure(document, { ...base, frame: 5 })
    expect(pairRow(middle, 'mover', 'wall').classification).toBe('penetration')
    expect(middle.findings[0].key).toContain('cross')
    expect(middle.findings[0].key).toContain('5')

    const end = measure(document, { ...base, frame: 10 })
    expect(pairRow(end, 'mover', 'wall').classification).toBe('clear')
  })

  it('detects penetration only at the rotated end of a rotation track', () => {
    const document = project(
      [box('wall', tr(0, 0, 0)), box('mover', tr(1.2, 0, 0))],
      {
        id: 'p-rot-anim',
        clips: [{
          id: 'turn',
          name: 'Turn',
          endFrame: 10,
          loop: false,
          tracks: [{
            nodeId: 'mover',
            keys: [
              key(0, { x: 1.2, y: 0, z: 0 }),
              key(10, { x: 1.2, y: 0, z: 0 }, quatY(45)),
            ],
          }],
        }],
      },
    )
    const detailPairs = [{ detailId: 'mover', supportId: 'wall' }]
    const start = measure(document, { clipId: 'turn', frame: 0, detailPairs, clearanceM: 0.05 })
    expect(pairRow(start, 'mover', 'wall').classification).toBe('clear')
    const end = measure(document, {
      clipId: 'turn',
      frame: 10,
      detailPairs,
      toleranceM: 0.001,
      clearanceM: 0.05,
    })
    expect(pairRow(end, 'mover', 'wall').classification).toBe('penetration')
  })

  it('detects penetration only at the grown end of a scale track', () => {
    const document = project(
      [box('wall', tr(0, 0, 0)), box('mover', tr(1.9, 0, 0))],
      {
        id: 'p-scale-anim',
        clips: [{
          id: 'grow',
          name: 'Grow',
          endFrame: 10,
          loop: false,
          tracks: [{
            nodeId: 'mover',
            keys: [
              key(0, { x: 1.9, y: 0, z: 0 }, identity, { x: 1, y: 1, z: 1 }),
              key(10, { x: 1.9, y: 0, z: 0 }, identity, { x: 3, y: 1, z: 1 }),
            ],
          }],
        }],
      },
    )
    const detailPairs = [{ detailId: 'mover', supportId: 'wall' }]
    const start = measure(document, { clipId: 'grow', frame: 0, detailPairs, clearanceM: 0.05 })
    expect(pairRow(start, 'mover', 'wall').classification).toBe('clear')
    const end = measure(document, {
      clipId: 'grow',
      frame: 10,
      detailPairs,
      toleranceM: 0.001,
      clearanceM: 0.05,
    })
    const row = pairRow(end, 'mover', 'wall')
    expect(row.classification).toBe('penetration')
    expect(row.boundsPenetrationM).toBeCloseTo(0.1, 6)
  })

  it('reports an animated scale-to-zero frame as an unsupported singular sample', () => {
    const document = project(
      [box('wall', tr(0, 0, 0)), box('mover', tr(1.9, 0, 0))],
      {
        id: 'p-singular-anim',
        clips: [{
          id: 'shrink',
          name: 'Shrink',
          endFrame: 10,
          loop: false,
          tracks: [{
            nodeId: 'mover',
            keys: [
              key(0, { x: 1.9, y: 0, z: 0 }, identity, { x: 1, y: 1, z: 1 }),
              key(10, { x: 1.9, y: 0, z: 0 }, identity, { x: 0, y: 1, z: 1 }),
            ],
          }],
        }],
      },
    )
    const start = measure(document, {
      clipId: 'shrink',
      frame: 0,
      detailPairs: [{ detailId: 'mover', supportId: 'wall' }],
      clearanceM: 0.05,
    })
    expect(start.parts.find((part) => part.partId === 'mover')!.supported).toBe(true)

    const end = measure(document, {
      clipId: 'shrink',
      frame: 10,
      detailPairs: [{ detailId: 'mover', supportId: 'wall' }],
      clearanceM: 0.05,
    })
    const mover = end.parts.find((part) => part.partId === 'mover')!
    expect(mover.supported).toBe(false)
    expect(mover.reason).toBe('singular-pose')
    expect(end.coverage.status).toBe('incomplete')
    expect(
      end.unsupportedSamples.some(
        (entry) => entry.partId === 'mover' && entry.reason === 'singular-pose',
      ),
    ).toBe(true)
    expect(end.counts.penetrations).toBe(0)
    expect(end.detailPairs[0].placement).toBe('unmeasurable')
  })

  it('samples rotation about X (edge-on collapse axis) without losing the pair', () => {
    const document = project(
      [box('wall', tr(0, 0, 0)), box('mover', tr(0, 1.2, 0))],
      {
        id: 'p-rotx-anim',
        clips: [{
          id: 'tip',
          name: 'Tip',
          endFrame: 10,
          loop: false,
          tracks: [{
            nodeId: 'mover',
            keys: [
              key(0, { x: 0, y: 1.2, z: 0 }),
              key(10, { x: 0, y: 1.2, z: 0 }, quatX(45)),
            ],
          }],
        }],
      },
    )
    const detailPairs = [{ detailId: 'mover', supportId: 'wall' }]
    const start = measure(document, { clipId: 'tip', frame: 0, detailPairs, clearanceM: 0.05 })
    expect(pairRow(start, 'mover', 'wall').classification).toBe('clear')
    const end = measure(document, {
      clipId: 'tip',
      frame: 10,
      detailPairs,
      toleranceM: 0.001,
      clearanceM: 0.05,
    })
    expect(pairRow(end, 'mover', 'wall').classification).toBe('penetration')
  })
})

describe('skinned parts', () => {
  it('tests the deformed limb at the bent frame and the rest limb at rest', () => {
    const document = boundArmDocument()
    const bindResult = persistedSkinBind(document, 'part-arm')
    if (!bindResult?.ok) throw new Error('bind failed')
    const clip = document.clips.find((candidate) => candidate.id === 'bend')!
    const tip = evaluateSkinVertex(bindResult.bind, document, 'v-tip', clipPoseOverrides(document, clip, 24))
    const shell = box('shell', tr(tip.x, tip.y, tip.z, { x: 0.6, y: 0.6, z: 0.6 }))
    document.parts = [...document.parts, shell]

    const bent = measure(document, {
      clipId: 'bend',
      frame: 24,
      partIds: ['part-arm', 'shell'],
      toleranceM: 0.01,
      clearanceM: 0.05,
    })
    const arm = bent.parts.find((part) => part.partId === 'part-arm')!
    expect(arm.supported).toBe(true)
    expect(arm.skinned).toBe(true)
    expect(arm.determinant).toBeNull()
    const row = pairRow(bent, 'part-arm', 'shell')
    expect(row.classification).toBe('penetration')
    expect(row.skinnedPartIds).toContain('part-arm')

    const rest = measure(document, {
      partIds: ['part-arm', 'shell'],
      toleranceM: 0.01,
      clearanceM: 0.05,
    })
    expect(rest.sample.kind).toBe('rest')
    expect(rest.parts.find((part) => part.partId === 'part-arm')!.skinned).toBe(true)
    expect(rest.counts.penetrations).toBe(0)

    const frame0 = measure(document, {
      clipId: 'bend',
      frame: 0,
      partIds: ['part-arm', 'shell'],
      toleranceM: 0.01,
      clearanceM: 0.05,
    })
    expect(frame0.counts.penetrations).toBe(0)
  })

  it('reports an invalid skin bind as unsupported instead of falling back to rigid', () => {
    const document = boundArmDocument()
    expect(document.skins).toBeDefined()
    document.skins![0].rows[0].influences[0].weight = 0.25
    const check = persistedSkinBind(document, 'part-arm')
    expect(check?.ok).toBe(false)

    const result = measure(document, { partIds: ['part-arm'] })
    const arm = result.parts.find((part) => part.partId === 'part-arm')!
    expect(arm.supported).toBe(false)
    expect(arm.reason).toMatch(/^invalid-skin-bind:/)
    expect(result.coverage.status).toBe('incomplete')
    expect(
      result.unsupportedSamples.some((entry) => entry.partId === 'part-arm'),
    ).toBe(true)
  })

  // B1 regression: two parts bound to the SAME rig at different rest
  // transforms. Joint worlds are shared, but skin matrices are per-bind
  // (each inverseBind includes that part's meshRestMatrix). Caching the first
  // bind's skin matrices by palette signature posed the second part at the
  // first part's rest location.
  it('derives skin matrices per bind for two parts sharing one rig at different rest transforms', () => {
    const base = boundArmDocument()
    const remap = (id: string): string => `w-${id.slice(2)}`
    const src = armPart()
    const second = createPart({
      id: 'zzz-arm',
      name: 'Arm2',
      parentGroupId: null,
      transform: tr(10, 0, 0),
      mesh: {
        vertices: src.mesh.vertices.map((vertex) => ({
          id: remap(vertex.id),
          position: { ...vertex.position },
        })),
        faces: src.mesh.faces.map((face) => ({
          ...face,
          vertexIds: face.vertexIds.map(remap),
        })),
      },
    })
    base.parts = [...base.parts, second]
    const rows2 = armRows.map((row) => ({
      vertexId: remap(row.vertexId),
      influences: row.influences,
    }))
    const bound = applySkinBindPlan(base, planSkinBind(base, 'zzz-arm', rows2))
    const bind2Result = persistedSkinBind(bound, 'zzz-arm')
    const bind1Result = persistedSkinBind(bound, 'part-arm')
    if (!bind2Result?.ok || !bind1Result?.ok) throw new Error('second bind failed')
    const clip = bound.clips.find((candidate) => candidate.id === 'bend')!

    const expectedBounds = (
      bind: typeof bind2Result.bind,
      overrides: ReturnType<typeof clipPoseOverrides> | undefined,
    ) => {
      const points = bind.sourceVertexIds.map((id) =>
        evaluateSkinVertex(bind, bound, id, overrides),
      )
      return {
        min: {
          x: Math.min(...points.map((point) => point.x)),
          y: Math.min(...points.map((point) => point.y)),
          z: Math.min(...points.map((point) => point.z)),
        },
        max: {
          x: Math.max(...points.map((point) => point.x)),
          y: Math.max(...points.map((point) => point.y)),
          z: Math.max(...points.map((point) => point.z)),
        },
      }
    }
    const expectBounds = (
      actual: { min: Vec3; max: Vec3 } | null,
      expected: { min: Vec3; max: Vec3 },
    ): void => {
      expect(actual).not.toBeNull()
      for (const axis of ['x', 'y', 'z'] as const) {
        expect(actual!.min[axis]).toBeCloseTo(expected.min[axis], 6)
        expect(actual!.max[axis]).toBeCloseTo(expected.max[axis], 6)
      }
    }
    const boundsOf = (result: PosedSurfaceEvidence, id: string) =>
      result.parts.find((part) => part.partId === id)!.bounds

    const partIds = ['part-arm', 'zzz-arm']
    const options = { partIds, toleranceM: 0.01, clearanceM: 0.05 }

    const rest = measure(bound, options)
    for (const id of partIds) {
      const diagnostic = rest.parts.find((part) => part.partId === id)!
      expect(diagnostic.supported).toBe(true)
      expect(diagnostic.skinned).toBe(true)
    }
    // The bug posed zzz-arm at the origin; correctly it rests near x=10.
    expect(boundsOf(rest, 'zzz-arm')!.min.x).toBeGreaterThan(9)
    expectBounds(boundsOf(rest, 'zzz-arm'), expectedBounds(bind2Result.bind, undefined))
    expectBounds(boundsOf(rest, 'part-arm'), expectedBounds(bind1Result.bind, undefined))

    const bentOverrides = clipPoseOverrides(bound, clip, 24)
    const bent = measure(bound, { clipId: 'bend', frame: 24, ...options })
    expectBounds(boundsOf(bent, 'zzz-arm'), expectedBounds(bind2Result.bind, bentOverrides))
    expectBounds(boundsOf(bent, 'part-arm'), expectedBounds(bind1Result.bind, bentOverrides))
  })
})

describe('snapshot sharing', () => {
  it('shares one posed snapshot object from cache and reports rotated bounds', () => {
    const document = project(
      [box('mover', tr(1.2, 0, 0, unit, quatY(45)))],
      { id: 'p-snapshot' },
    )
    const cache = createPosedSurfaceEvidenceCache()
    const sample = { kind: 'rest' as const, revision: REV, clipId: null, frame: null }
    const first = resolvePosedFrameSnapshot(document, sample, ['mover'], { cache })
    const second = resolvePosedFrameSnapshot(document, sample, ['mover'], { cache })
    expect(second).toBe(first)
    expect(cache.stats.snapshotHits).toBe(1)
    const bounds = first.parts.get('mover')!.diagnostic.bounds!
    expect(bounds.max.x).toBeCloseTo(1.2 + Math.SQRT1_2, 6)
    expect(bounds.min.x).toBeCloseTo(1.2 - Math.SQRT1_2, 6)
    expect(first.parts.get('mover')!.diagnostic.triangleCount).toBe(12)
    expect(first.parts.get('mover')!.faceIdsByTriangle).toHaveLength(12)
  })

  // Follow-up (3): result diagnostics are clones, so mutating a returned
  // result cannot poison the cached snapshot shared by later calls.
  it('clones diagnostics into results so caller mutation cannot poison the cached snapshot', () => {
    const document = project(
      [box('mover', tr(1.2, 0, 0, unit, quatY(45)))],
      { id: 'p-snapshot-alias' },
    )
    const cache = createPosedSurfaceEvidenceCache()
    const result = measurePosedSurfaceEvidence(
      document,
      { revision: REV, partIds: ['mover'] },
      { cache },
    )
    result.parts[0].supported = false
    result.parts[0].bounds!.max.x = 999

    const sample = { kind: 'rest' as const, revision: REV, clipId: null, frame: null }
    const snapshot = resolvePosedFrameSnapshot(document, sample, ['mover'], { cache })
    const diagnostic = snapshot.parts.get('mover')!.diagnostic
    expect(diagnostic.supported).toBe(true)
    expect(diagnostic.bounds!.max.x).toBeCloseTo(1.2 + Math.SQRT1_2, 6)
  })
})

describe('cache by revision/clip/frame/scope', () => {
  it('hits only on the exact pinned request and separates tolerance-only changes', () => {
    const document = crossingDoc()
    const cache = createPosedSurfaceEvidenceCache()
    const base: PosedSurfaceEvidenceRequest = {
      revision: REV,
      clipId: 'cross',
      frame: 5,
      detailPairs: [{ detailId: 'mover', supportId: 'wall' }],
      toleranceM: 0.001,
      clearanceM: 0.05,
    }
    const run = (extra: Partial<PosedSurfaceEvidenceRequest> = {}) =>
      measurePosedSurfaceEvidence(document, { ...base, ...extra }, { cache })

    const first = run()
    expect(first.cacheHit).toBe(false)
    const second = run()
    expect(second.cacheHit).toBe(true)
    expect({ ...second, cacheHit: false }).toEqual(first)
    expect(cache.stats.hits).toBe(1)
    expect(cache.stats.misses).toBe(1)

    const otherFrame = run({ frame: 6 })
    expect(otherFrame.cacheHit).toBe(false)

    const otherRevision = run({ revision: REV + 1 })
    expect(otherRevision.cacheHit).toBe(false)
    expect(otherRevision.sample.revision).toBe(REV + 1)

    const otherScope = measurePosedSurfaceEvidence(
      document,
      { revision: REV, clipId: 'cross', frame: 5, partIds: ['wall'] },
      { cache },
    )
    expect(otherScope.cacheHit).toBe(false)
    expect(otherScope.pairs).toEqual([])

    const snapshotHitsBefore = cache.stats.snapshotHits
    const otherTolerance = run({ toleranceM: 0.002 })
    expect(otherTolerance.cacheHit).toBe(false)
    expect(cache.stats.snapshotHits).toBeGreaterThan(snapshotHitsBefore)
  })

  it('evicts bounded entries and recomputes after eviction', () => {
    const document = crossingDoc()
    const cache = createPosedSurfaceEvidenceCache(2)
    const run = (frame: number) =>
      measurePosedSurfaceEvidence(
        document,
        { revision: REV, clipId: 'cross', frame },
        { cache },
      )
    run(1)
    run(2)
    run(3)
    expect(cache.stats.entries).toBeLessThanOrEqual(2)
    expect(cache.stats.evictions).toBeGreaterThan(0)
    expect(run(1).cacheHit).toBe(false)
  })

  it('pins caller revision and geometry: unchanged state hits; geometry or revision change recomputes', () => {
    const document = project(
      [box('wall', tr(0, 0, 0)), box('mover', tr(0, 0, 0))],
      { id: 'p-cache-pin' },
    )
    const cache = createPosedSurfaceEvidenceCache()
    const detailPairs = [{ detailId: 'mover', supportId: 'wall' }]
    const first = measurePosedSurfaceEvidence(
      document,
      { revision: REV, detailPairs, clearanceM: 0.05 },
      { cache },
    )
    expect(pairRow(first, 'mover', 'wall').classification).toBe('penetration')

    const repeat = measurePosedSurfaceEvidence(
      document,
      { revision: REV, detailPairs, clearanceM: 0.05 },
      { cache },
    )
    expect(repeat.cacheHit).toBe(true)
    expect(pairRow(repeat, 'mover', 'wall').classification).toBe('penetration')

    // In-place geometry edit at the same revision changes the geometry digest:
    // a repaired clone sharing id/revision can never receive the old result.
    const mover = document.parts.find((part) => part.id === 'mover')!
    mover.position = { x: 10, y: 0, z: 0 }

    const sameRevision = measurePosedSurfaceEvidence(
      document,
      { revision: REV, detailPairs, clearanceM: 0.05 },
      { cache },
    )
    expect(sameRevision.cacheHit).toBe(false)
    expect(pairRow(sameRevision, 'mover', 'wall').classification).toBe('clear')

    const bumped = measurePosedSurfaceEvidence(
      document,
      { revision: REV + 1, detailPairs, clearanceM: 0.05 },
      { cache },
    )
    expect(bumped.cacheHit).toBe(false)
    expect(pairRow(bumped, 'mover', 'wall').classification).toBe('clear')
  })

  it('uses the shared default cache when none is supplied, and clears', () => {
    clearPosedSurfaceEvidenceCache()
    const document = crossingDoc()
    const request: PosedSurfaceEvidenceRequest = { revision: REV, clipId: 'cross', frame: 5 }
    expect(measurePosedSurfaceEvidence(document, request).cacheHit).toBe(false)
    expect(measurePosedSurfaceEvidence(document, request).cacheHit).toBe(true)
    clearPosedSurfaceEvidenceCache()
    expect(measurePosedSurfaceEvidence(document, request).cacheHit).toBe(false)
    clearPosedSurfaceEvidenceCache()
  })

  it('is deterministic across partIds order and repeated runs', () => {
    const document = crossingDoc()
    const a = measure(document, {
      clipId: 'cross',
      frame: 5,
      partIds: ['wall', 'mover'],
      detailPairs: [{ detailId: 'mover', supportId: 'wall' }],
    })
    const b = measure(document, {
      clipId: 'cross',
      frame: 5,
      partIds: ['mover', 'wall'],
      detailPairs: [{ detailId: 'mover', supportId: 'wall' }],
    })
    expect(b).toEqual(a)
    expect(measure(document, {
      clipId: 'cross',
      frame: 5,
      partIds: ['wall', 'mover'],
      detailPairs: [{ detailId: 'mover', supportId: 'wall' }],
    })).toEqual(a)
  })
})

describe('geometry-digest cache guard (F-I3-4)', () => {
  it('digest tracks vertex positions, face topology, transforms and clips; ignores cosmetic rename', () => {
    const suspect = project([box('strip', tr(0, 0, 0, { x: 1, y: 0.02, z: 1 }))], { id: 'shared-id' })
    const base = posedGeometryDigest(suspect)
    expect(base).toBe(posedGeometryDigest(structuredClone(suspect)))
    expect(base).toBe(posedGeometryDigest({
      ...suspect,
      parts: suspect.parts.map((part) => ({ ...part, name: 'renamed' })),
    }))
    const movedVertex = structuredClone(suspect)
    movedVertex.parts[0].mesh.vertices[0].position.x += 0.01
    expect(posedGeometryDigest(movedVertex)).not.toBe(base)
    const movedPart = structuredClone(suspect)
    movedPart.parts[0].position.x += 0.01
    expect(posedGeometryDigest(movedPart)).not.toBe(base)
    const rewired = structuredClone(suspect)
    rewired.parts[0].mesh.faces[0].vertexIds.reverse()
    expect(posedGeometryDigest(rewired)).not.toBe(base)
    const withClip: ProjectDocument = {
      ...structuredClone(suspect),
      clips: [{
        id: 'slide', name: 'Slide', endFrame: 10, loop: false,
        tracks: [{ nodeId: 'strip', keys: [
          { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: identity },
          { frame: 10, position: { x: 1, y: 0, z: 0 }, rotation: identity },
        ] }],
      }],
    }
    expect(posedGeometryDigest(withClip)).not.toBe(base)
  })

  it('a repaired clone sharing id/revision gets a fresh snapshot, not the suspect geometry', () => {
    const cache = createPosedSurfaceEvidenceCache()
    const suspect = project([box('strip', tr(0, 0, 0, { x: 1, y: 0.02, z: 1 }))], { id: 'shared-id' })
    const repaired = project([box('strip', tr(0, 0, 0, { x: 1, y: 0.08, z: 1 }))], { id: 'shared-id' })
    expect(repaired.id).toBe(suspect.id)
    const request: PosedSurfaceEvidenceRequest = { revision: REV }
    const before = measurePosedSurfaceEvidence(suspect, request, { cache })
    const after = measurePosedSurfaceEvidence(repaired, request, { cache })
    expect(before.cacheHit).toBe(false)
    expect(after.cacheHit).toBe(false)
    const yExtent = (result: PosedSurfaceEvidence): number => {
      const bounds = result.parts.find((entry) => entry.partId === 'strip')!.bounds!
      return bounds.max.y - bounds.min.y
    }
    expect(yExtent(after)).toBeCloseTo(4 * yExtent(before), 6)

    // Same guard on the shared default cache (options.cache omitted).
    clearPosedSurfaceEvidenceCache()
    expect(measurePosedSurfaceEvidence(suspect, request).cacheHit).toBe(false)
    expect(measurePosedSurfaceEvidence(repaired, request).cacheHit).toBe(false)
    clearPosedSurfaceEvidenceCache()
  })
})

describe('budgets, cancellation and unsupported samples', () => {
  it('reports triangle-budget exhaustion as untested, never a defect or a pass', () => {
    const document = project(
      [box('wall', tr(0, 0, 0)), box('mover', tr(0, 0, 0))],
      { id: 'p-budget-tri' },
    )
    const result = measure(document, {
      detailPairs: [{ detailId: 'mover', supportId: 'wall' }],
      maxTriangleChecks: 0,
    })
    const row = pairRow(result, 'mover', 'wall')
    expect(row.classification).toBe('untested')
    expect(row.tested).toBe(false)
    expect(row.gapM).toBeNull()
    expect(result.counts.untested).toBe(1)
    expect(result.counts.penetrations).toBe(0)
    expect(result.findings).toEqual([])
    expect(result.coverage.status).toBe('incomplete')
    expect(result.coverage.budgets.triangleChecksUsed).toBe(0)
    expect(result.coverage.untestedPairs).toEqual([['mover', 'wall']])
    expect(result.coverage.incompleteReasons.join(' ')).toContain('triangle budget exhausted')
  })

  it('caps exact-tested pairs with maxPairs and names the remainder', () => {
    const document = project(
      [box('a', tr(0, 0, 0)), box('b', tr(0, 0, 0)), box('c', tr(0, 0, 0))],
      { id: 'p-budget-pairs' },
    )
    const result = measure(document, { partIds: ['a', 'b', 'c'], maxPairs: 1 })
    expect(result.coverage.candidatePairs).toBe(3)
    expect(result.coverage.exactTestedPairs).toBe(1)
    expect(result.counts.untested).toBe(2)
    expect(result.coverage.status).toBe('incomplete')
    expect(result.coverage.incompleteReasons.join(' ')).toContain('maxPairs=1')
  })

  it('truncates coplanar search at the face-pair budget, separately from candidate cap', () => {
    const triA: readonly [Vec3, Vec3, Vec3] = [
      { x: 0, y: 0, z: 0 },
      { x: 2, y: 0, z: 0 },
      { x: 0, y: 2, z: 0 },
    ]
    const triB: readonly [Vec3, Vec3, Vec3] = [
      { x: 0.5, y: 0.5, z: 0 },
      { x: 1.5, y: 0.5, z: 0 },
      { x: 0.5, y: 1.5, z: 0 },
    ]
    const document = project([trianglePart('a', [triA]), trianglePart('b', [triB])], {
      id: 'p-budget-facepair',
    })
    const exhausted = measure(document, {
      surfaceNodeIds: ['a', 'b'],
      maxFacePairChecks: 0,
    })
    expect(exhausted.coplanar.candidates).toEqual([])
    expect(exhausted.coplanar.truncated).toBe(true)
    expect(exhausted.coplanar.facePairsChecked).toBe(0)
    expect(exhausted.coverage.status).toBe('incomplete')
    expect(exhausted.coverage.incompleteReasons.join(' ')).toContain('face-pair budget')

    // Three mutually overlapping coplanar triangles: candidate cap truncates
    // the returned rows but is reported separately, not as incomplete.
    const triple = project(
      [
        trianglePart('a', [triA]),
        trianglePart('b', [triB]),
        trianglePart('c', [triB]),
      ],
      { id: 'p-budget-candidates' },
    )
    const capped = measure(triple, {
      surfaceNodeIds: ['a', 'b', 'c'],
      maxCoplanarCandidates: 1,
    })
    expect(capped.coplanar.candidates).toHaveLength(1)
    expect(capped.coplanar.totalCandidateCount).toBe(3)
    expect(capped.coplanar.candidatesTruncated).toBe(true)
    expect(capped.coverage.status).toBe('complete')
  })

  it('honours cancellation, staleness and expected revision', () => {
    const document = crossingDoc()
    const request: PosedSurfaceEvidenceRequest = { revision: REV, clipId: 'cross', frame: 5 }

    const aborted = new AbortController()
    aborted.abort()
    expect(() =>
      measurePosedSurfaceEvidence(document, request, { signal: aborted.signal, cache: null }),
    ).toThrowError(expect.objectContaining({ code: 'cancelled' }))

    expect(() =>
      measurePosedSurfaceEvidence(document, request, { isCurrent: () => false, cache: null }),
    ).toThrowError(expect.objectContaining({ code: 'stale-revision' }))

    let calls = 0
    expect(() =>
      measurePosedSurfaceEvidence(document, request, {
        isCurrent: () => {
          calls += 1
          return calls <= 2
        },
        cache: null,
      }),
    ).toThrowError(expect.objectContaining({ code: 'stale-revision' }))

    expect(() =>
      measurePosedSurfaceEvidence(document, request, {
        expectedRevision: REV + 1,
        cache: null,
      }),
    ).toThrowError(expect.objectContaining({ code: 'stale-revision' }))

    // A cancelled caller never receives a cached hit.
    const cache = createPosedSurfaceEvidenceCache()
    measurePosedSurfaceEvidence(document, request, { cache })
    const aborted2 = new AbortController()
    aborted2.abort()
    expect(() =>
      measurePosedSurfaceEvidence(document, request, { signal: aborted2.signal, cache }),
    ).toThrowError(expect.objectContaining({ code: 'cancelled' }))

    try {
      measurePosedSurfaceEvidence(document, request, { signal: aborted.signal, cache: null })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(PosedSurfaceEvidenceError)
    }
  })

  it('rejects invalid sample spaces and tolerances as invalid-input', () => {
    const document = crossingDoc()
    const invalidRequests: Array<Partial<PosedSurfaceEvidenceRequest>> = [
      { revision: -1 },
      { revision: 1.5 },
      { clipId: 'missing', frame: 0 },
      { clipId: 'cross' },
      { clipId: 'cross', frame: 11 },
      { clipId: 'cross', frame: -1 },
      { clipId: 'cross', frame: Number.NaN },
      { frame: 3 },
      { toleranceM: -0.1 },
      { clearanceM: Number.POSITIVE_INFINITY },
      { angleToleranceDegrees: 91 },
      { detailPairs: [{ detailId: 'wall', supportId: 'wall' }] },
      { intentionalContacts: [{ partIds: ['wall', 'wall'], reason: 'x' }] },
    ]
    for (const extra of invalidRequests) {
      expect(() =>
        measurePosedSurfaceEvidence(document, { revision: REV, ...extra }, { cache: null }),
      ).toThrowError(expect.objectContaining({ code: 'invalid-input' }))
    }
  })

  it('reports unknown scope ids as unsupported and expands group scopes', () => {
    const groupTransform = tr(5, 0, 0, unit, quatY(30))
    const grouped = project(
      [
        box('root', tr(0, 0, 0)),
        box('ga', tr(0, 0, 0), 'g1'),
        box('gb', tr(0.5, 0, 0), 'g1'),
      ],
      { id: 'p-group-scope', groups: [createGroup({ id: 'g1', name: 'G1', transform: groupTransform })] },
    )
    const scoped = measure(grouped, { partIds: ['g1'], clearanceM: 0.05 })
    expect(scoped.parts.map((part) => part.partId)).toEqual(['ga', 'gb'])
    expect(pairRow(scoped, 'ga', 'gb').classification).toBe('penetration')

    const withUnknown = measure(grouped, { partIds: ['missing', 'root'] })
    expect(withUnknown.unsupportedSamples).toContainEqual({
      partId: 'missing',
      reason: 'unknown-part-or-group',
    })
    expect(withUnknown.coverage.status).toBe('incomplete')
    expect(withUnknown.parts.map((part) => part.partId)).toEqual(['root'])
  })

  it('reports singular rest poses and empty meshes as unsupported parts', () => {
    const singular = project(
      [box('wall', tr(0, 0, 0)), box('flat', tr(3, 0, 0, { x: 0, y: 1, z: 1 }))],
      { id: 'p-singular-rest' },
    )
    const singularResult = measure(singular, { partIds: ['flat', 'wall'] })
    const flat = singularResult.parts.find((part) => part.partId === 'flat')!
    expect(flat.supported).toBe(false)
    expect(flat.reason).toBe('singular-pose')
    expect(flat.determinant).toBe(0)
    expect(singularResult.coverage.status).toBe('incomplete')

    const emptyPart = createPart({
      id: 'empty',
      name: 'empty',
      parentGroupId: null,
      transform: tr(5, 0, 0),
      mesh: { vertices: [], faces: [] },
    })
    const emptyDoc = project([box('wall', tr(0, 0, 0)), emptyPart], { id: 'p-empty' })
    const emptyResult = measure(emptyDoc, { partIds: ['empty', 'wall'] })
    const empty = emptyResult.parts.find((part) => part.partId === 'empty')!
    expect(empty.supported).toBe(false)
    expect(empty.reason).toBe('empty-mesh')
    expect(emptyResult.coverage.status).toBe('incomplete')
  })

  it('reports per-part face truncation against the shared cap', () => {
    const triangle: readonly [Vec3, Vec3, Vec3] = [
      { x: 0, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
      { x: 0, y: 1, z: 0 },
    ]
    const big = trianglePart('big', Array.from({ length: 600 }, () => triangle))
    const document = project([big], { id: 'p-face-truncation' })
    const result = measure(document, { partIds: ['big'] })
    const diagnostic = result.parts[0]
    expect(diagnostic.faceCountTotal).toBe(600)
    expect(diagnostic.faceCount).toBe(512)
    expect(diagnostic.facesTruncated).toBe(true)
    expect(result.coverage.truncatedFacePartIds).toEqual(['big'])
    expect(result.coverage.status).toBe('incomplete')
    expect(result.coverage.incompleteReasons.join(' ')).toContain('faces truncated')
  })

  // Follow-up (2): faces skipped in posed space (degenerate/incomplete) are
  // named incompleteness, not silently dropped from a "complete" result.
  it('reports skipped degenerate faces as incomplete with a named reason', () => {
    const mixed = trianglePart('mixed', [
      [
        { x: 0, y: 0, z: 0 },
        { x: 1, y: 0, z: 0 },
        { x: 0, y: 1, z: 0 },
      ],
      [
        { x: 2, y: 0, z: 0 },
        { x: 3, y: 0, z: 0 },
        { x: 4, y: 0, z: 0 },
      ],
    ])
    const document = project([mixed], { id: 'p-skipped-faces' })
    const result = measure(document, { partIds: ['mixed'] })
    const diagnostic = result.parts[0]
    expect(diagnostic.supported).toBe(true)
    expect(diagnostic.faceCount).toBe(1)
    expect(diagnostic.skippedFaceCount).toBe(1)
    expect(result.coverage.status).toBe('incomplete')
    expect(result.coverage.incompleteReasons.join(' ')).toContain('skipped 1 face(s)')
  })

  // Follow-up (4): cancellation is also honored inside the broad-phase loop,
  // before any exact test runs (snapshot already cached here).
  it('cancels during the broad-phase loop', () => {
    const document = project(
      [box('a', tr(0, 0, 0)), box('b', tr(3, 0, 0)), box('c', tr(6, 0, 0))],
      { id: 'p-broad-cancel' },
    )
    const cache = createPosedSurfaceEvidenceCache()
    const sample = { kind: 'rest' as const, revision: REV, clipId: null, frame: null }
    resolvePosedFrameSnapshot(document, sample, ['a', 'b', 'c'], { cache })

    let calls = 0
    expect(() =>
      measurePosedSurfaceEvidence(
        document,
        { revision: REV, partIds: ['a', 'b', 'c'] },
        {
          cache,
          isCurrent: () => {
            calls += 1
            return calls < 4
          },
        },
      ),
    ).toThrowError(expect.objectContaining({ code: 'stale-revision' }))
    // Calls: 1 = measure entry, 2 = snapshot resolve, 3+ = broad-phase rows.
    expect(calls).toBeGreaterThanOrEqual(4)
  })
})
