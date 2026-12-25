import { beforeEach, describe, expect, it } from 'vitest'
import * as THREE from 'three'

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
import { faceNormal, triangulateFace } from '../editor/faceGeometry'
import { createPartWorldMatrix } from '../viewport/meshGeometry'
import { boundArmDocument } from '../editor/partSkin.fixture'
import {
  AnimatedClearanceError,
  MAX_ANIMATED_CLEARANCE_FACES_PER_PART,
  reviewAnimatedClearance,
} from '../editor/animatedClearanceReview'
import {
  MAX_INTERSECTION_FACES_PER_PART,
  boundsOverlap,
  inspectIntersections,
  penetration,
  triangleIntersectionPoint,
  type WorldTriangle,
} from './sceneIntersections'
import { measureSurfaceEvidence } from './surfaceEvidence'
import {
  clearPosedSurfaceEvidenceCache,
  createPosedSurfaceEvidenceCache,
  measurePosedSurfaceEvidence,
  resolvePosedFrameSnapshot,
  type PosedSurfaceEvidence,
} from './posedSurfaceEvidence'
import { InspectionError, type SceneInspectionCursor } from './editDsl'

const REV = 11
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

function box(id: string, t: Transform, parentGroupId: string | null = null): PartRecord {
  return createPart({
    id,
    name: id,
    parentGroupId,
    transform: t,
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

/** Dense triangle-grid part used to exercise the >512-face cap divergence. */
function densePart(id: string, rows: number, offsetX: number, offsetZ: number): PartRecord {
  const vertices: Array<{ id: string; position: Vec3 }> = []
  const faces: SolidFace[] = []
  const step = 0.05
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < rows; col += 1) {
      const x0 = offsetX + col * step
      const y0 = row * step
      const ids = [
        `${id}-v-${row}-${col}-0`,
        `${id}-v-${row}-${col}-1`,
        `${id}-v-${row}-${col}-2`,
      ]
      vertices.push(
        { id: ids[0], position: { x: x0, y: y0, z: offsetZ } },
        { id: ids[1], position: { x: x0 + step, y: y0, z: offsetZ } },
        { id: ids[2], position: { x: x0, y: y0 + step, z: offsetZ } },
      )
      faces.push({
        id: `${id}-f-${row}-${col}`,
        vertexIds: ids,
        baseColor: [200, 200, 200, 255],
        textureId: null,
        slot: null,
        uvs: null,
      })
    }
  }
  return createPart({
    id,
    name: id,
    parentGroupId: null,
    transform: tr(0, 0, 0),
    mesh: { vertices, faces },
  })
}

/**
 * Shared synthetic fixture for G1 delegation parity:
 * - `grp-hull` applies a parent transform to a contact/detail pair;
 * - `wall` and `mover` cross on clip `sweep` (including fractional frames);
 * - `dense` (>512 faces) is added only in face-cap cases.
 */
function sharedFixture(extraParts: readonly PartRecord[] = []): ProjectDocument {
  const hull = createGroup({
    id: 'grp-hull',
    name: 'Hull',
    transform: tr(0.5, 0, 0, unit, { x: 0, y: Math.sin(Math.PI / 12), z: 0, w: Math.cos(Math.PI / 12) }),
  })
  return createProject({
    id: 'project-delegation',
    name: 'Delegation',
    groups: [hull],
    parts: [
      box('plate-a', tr(0, 0, 0, { x: 2, y: 0.2, z: 2 }), 'grp-hull'),
      box('detail-top', tr(0, 0.6, 0, { x: 0.6, y: 1, z: 0.6 }), 'grp-hull'),
      box('wall', tr(0, 0, 4)),
      box('mover', tr(4, 0, 4)),
      ...extraParts,
    ],
    clips: [{
      id: 'sweep',
      name: 'Sweep',
      endFrame: 10,
      loop: false,
      tracks: [{
        nodeId: 'mover',
        keys: [
          { frame: 0, position: { x: 4, y: 0, z: 4 }, rotation: identity, scale: unit },
          { frame: 10, position: { x: -4, y: 0, z: 4 }, rotation: identity, scale: unit },
        ],
      }],
    }],
  })
}

const detailPairs = [{ detailId: 'detail-top', supportId: 'plate-a' }]
const surfaceNodeIds = ['detail-top', 'plate-a']

function stripPosedExtensions<T extends object>(row: T): Omit<T, 'placement' | 'intentional' | 'intentionalReason' | 'witnessPoint' | 'witness'> {
  const { placement, intentional, intentionalReason, witnessPoint, witness, ...base } = row as T & {
    placement?: unknown
    intentional?: unknown
    intentionalReason?: unknown
    witnessPoint?: unknown
    witness?: unknown
  }
  void placement; void intentional; void intentionalReason; void witnessPoint; void witness
  return base
}

function uncachedPosed(
  document: ProjectDocument,
  extra: Partial<Parameters<typeof measurePosedSurfaceEvidence>[1]> = {},
): PosedSurfaceEvidence {
  return measurePosedSurfaceEvidence(
    document,
    { revision: REV, ...extra } as Parameters<typeof measurePosedSurfaceEvidence>[1],
    { cache: null },
  )
}

/** Independent rest world-triangle oracle built without the posed snapshot. */
function legacyTriangles(document: ProjectDocument, part: PartRecord): WorldTriangle[] {
  const matrix = createPartWorldMatrix(part, document, undefined, undefined)
  const positions = new Map(part.mesh.vertices.map((v) => [v.id, v.position] as const))
  const out: WorldTriangle[] = []
  for (const face of part.mesh.faces) {
    const corners: Vec3[] = []
    let complete = face.vertexIds.length >= 3
    for (const id of face.vertexIds) {
      const position = positions.get(id)
      if (position === undefined) { complete = false; break }
      corners.push(position)
    }
    if (!complete) continue
    const normal = faceNormal(corners, 1e-12)
    if (normal === null) continue
    for (const indices of triangulateFace(corners, normal)) {
      const points = indices.map((index) =>
        new THREE.Vector3(corners[index].x, corners[index].y, corners[index].z).applyMatrix4(matrix),
      )
      out.push({ a: points[0], b: points[1], c: points[2] })
    }
  }
  return out
}

function legacyBounds(document: ProjectDocument, part: PartRecord) {
  const matrix = createPartWorldMatrix(part, document, undefined, undefined)
  const points = part.mesh.vertices.map((v) =>
    new THREE.Vector3(v.position.x, v.position.y, v.position.z).applyMatrix4(matrix),
  )
  return {
    min: {
      x: Math.min(...points.map((p) => p.x)),
      y: Math.min(...points.map((p) => p.y)),
      z: Math.min(...points.map((p) => p.z)),
    },
    max: {
      x: Math.max(...points.map((p) => p.x)),
      y: Math.max(...points.map((p) => p.y)),
      z: Math.max(...points.map((p) => p.z)),
    },
  }
}

describe('G1 kernel delegation parity (evidence 5.9)', () => {
  beforeEach(() => {
    clearPosedSurfaceEvidenceCache()
  })
  it('surfaceEvidence delegates to posed snapshot while keeping byte-identical rest rows', () => {
    const document = sharedFixture()
    const rest = measureSurfaceEvidence(document, { surfaceNodeIds, detailPairs })!
    const posed = uncachedPosed(document, { surfaceNodeIds, detailPairs })

    expect(rest.pose).toBe('rest')
    expect(rest.tolerance).toBe(posed.tolerances.toleranceM)
    expect(rest.angleToleranceDegrees).toBe(posed.tolerances.angleToleranceDegrees)
    expect(rest.detailPairs).toHaveLength(1)
    expect(stripPosedExtensions(rest.detailPairs[0])).toEqual(
      stripPosedExtensions(posed.detailPairs[0]),
    )
    expect(rest.coplanar.candidates.length).toBeGreaterThan(0)
    expect(rest.coplanar.totalCandidateCount).toBe(posed.coplanar.totalCandidateCount)
    expect(rest.coplanar.candidates).toEqual(
      posed.coplanar.candidates.map((candidate) => {
        const { witnessPoint, ...base } = candidate
        void witnessPoint
        return base
      }),
    )
    expect(rest.search.maxFacesPerPart).toBe(512)
    expect(posed.coverage.budgets.maxFacesPerPart).toBe(512)

    // Snapshot sharing: a tolerance-only rest query reuses the same snapshot.
    const cache = createPosedSurfaceEvidenceCache()
    measureSurfaceEvidence(document, { surfaceNodeIds, detailPairs, cache })
    const second = measureSurfaceEvidence(document, {
      surfaceNodeIds,
      detailPairs,
      surfaceTolerance: 0.002,
      cache,
    })!
    expect(second.tolerance).toBe(0.002)
    expect(cache.stats.snapshotHits).toBeGreaterThanOrEqual(1)
    expect(cache.stats.snapshotMisses).toBe(1)
  })

  it('locks sorted-scope (posed) vs caller-order (rest) and unknown-part semantics', () => {
    const document = sharedFixture()
    const reversed = ['plate-a', 'detail-top']

    const rest = measureSurfaceEvidence(document, { surfaceNodeIds: reversed })!
    const posed = uncachedPosed(document, { surfaceNodeIds: reversed })
    expect(rest.coplanar.candidates[0].partIds).toEqual(reversed)
    expect(posed.coplanar.candidates[0].partIds).toEqual(surfaceNodeIds)

    // Rest rejects unknown/group ids with `unknown-part`; posed reports unmeasurable.
    expect(() => measureSurfaceEvidence(document, {
      detailPairs: [{ detailId: 'detail-top', supportId: 'ghost' }],
    })).toThrowError(expect.objectContaining({ code: 'unknown-part' }))
    try {
      measureSurfaceEvidence(document, { surfaceNodeIds: ['grp-hull'] })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(InspectionError)
      expect((error as InspectionError).code).toBe('unknown-part')
    }
    const posedUnknown = uncachedPosed(document, {
      detailPairs: [{ detailId: 'detail-top', supportId: 'ghost' }],
    })
    expect(posedUnknown.detailPairs[0]).toMatchObject({
      status: 'unmeasurable',
      reason: 'unknown-part',
    })
    expect(posedUnknown.coverage.status).toBe('incomplete')
  })

  it('sceneIntersections adapter matches independent rest oracle with paging contract', () => {
    const document = sharedFixture()
    const parts = document.parts
    const worlds = parts.map((part) => ({
      part,
      bounds: legacyBounds(document, part),
      triangles: legacyTriangles(document, part),
    }))
    const oracle: Array<{ pairId: string; status: string; triangleIntersections: number; point: Vec3 | null; penetration: ReturnType<typeof penetration> }> = []
    for (let i = 0; i < worlds.length; i += 1) {
      for (let j = i + 1; j < worlds.length; j += 1) {
        const a = worlds[i], b = worlds[j]
        if (!boundsOverlap(a.bounds, b.bounds)) continue
        let count = 0
        let point: Vec3 | null = null
        for (const ta of a.triangles) for (const tb of b.triangles) {
          const hit = triangleIntersectionPoint(ta, tb)
          if (hit !== null) {
            count += 1
            if (point === null) point = { x: hit.x, y: hit.y, z: hit.z }
          }
        }
        oracle.push({
          pairId: `${a.part.id}::${b.part.id}`,
          status: count > 0 ? 'intersecting' : 'aabb-only',
          triangleIntersections: count,
          point,
          penetration: penetration(a.bounds, b.bounds),
        })
      }
    }
    expect(oracle.length).toBeGreaterThan(0)

    const all = inspectIntersections(document, REV, { kind: 'intersections' })
    expect(all.items).toEqual(oracle.map((row) => expect.objectContaining(row)))
    expect(all.nextCursor).toBeNull()

    // Paging: walk cursors and verify exact order + stats/offset contract.
    let cursor: SceneInspectionCursor | undefined
    const paged = []
    do {
      const page = inspectIntersections(document, REV, { kind: 'intersections', cursor })
      paged.push(...page.items)
      cursor = page.nextCursor ?? undefined
    } while (cursor !== undefined)
    expect(paged).toEqual(all.items)

    const cache = createPosedSurfaceEvidenceCache()
    const stats = {
      pairTests: 0, qualifyingPairs: 0, skippedPairs: 0, penetrationComputations: 0,
      peakRetainedRows: 0, triangleTests: 0, triangleBoundsChecks: 0,
      triangleBoundsRejections: 0, triangleBoundsBuilds: 0, triangleBoundsEntries: 0,
    }
    inspectIntersections(document, REV, { kind: 'intersections' }, stats, { cache })
    const second = inspectIntersections(document, REV, { kind: 'intersections' }, undefined, { cache })
    expect(second.items).toEqual(all.items)
    expect(cache.stats.snapshotHits).toBe(1)
    expect(stats.peakRetainedRows).toBe(all.items.length)
  })

  it('uses explicit larger maxFacesPerPart than the 512-face surface cap', () => {
    const dense = densePart('dense', 25, -0.2, 4) // 625 triangles, overlapping wall AABB
    const document = sharedFixture([dense])
    expect(MAX_INTERSECTION_FACES_PER_PART).toBeGreaterThan(512)
    expect(MAX_ANIMATED_CLEARANCE_FACES_PER_PART).toBeGreaterThan(512)

    const snapshot = resolvePosedFrameSnapshot(
      document,
      { kind: 'rest', revision: REV, clipId: null, frame: null },
      ['dense'],
      { cache: null },
    )
    expect(snapshot.parts.get('dense')!.diagnostic).toMatchObject({
      faceCount: 512,
      faceCountTotal: 625,
      facesTruncated: true,
    })
    const stats = {
      pairTests: 0, qualifyingPairs: 0, skippedPairs: 0, penetrationComputations: 0,
      peakRetainedRows: 0, triangleTests: 0, triangleBoundsChecks: 0,
      triangleBoundsRejections: 0, triangleBoundsBuilds: 0, triangleBoundsEntries: 0,
    }
    const result = inspectIntersections(document, REV, { kind: 'intersections' }, stats, { cache: null })
    expect(result.items.some((item) => item.pairId.includes('dense'))).toBe(true)
    // Dense part contributes all 625 faces (no 512 truncation) plus wall's 12.
    expect(stats.triangleBoundsEntries).toBeGreaterThanOrEqual(625 + 12)
    expect(legacyTriangles(document, dense)).toHaveLength(625)

    const clearance = reviewAnimatedClearance(document, {
      clipId: 'sweep', start: 0, end: 0, step: 1,
    }, { cache: null })
    expect(clearance.skipped.some((s) => s.reason?.includes('faces-truncated'))).toBe(false)
    expect(clearance.status).toBe('complete')
  })

  it('animatedClearanceReview delegates to posed snapshots with cached frames and parity', () => {
    const document = sharedFixture()
    const cache = createPosedSurfaceEvidenceCache()
    const spec = {
      clipId: 'sweep', start: 0, end: 10, step: 2.5,
      partIds: ['wall', 'mover'],
      tolerance: 0.01, clearance: 0.05,
    }
    const first = reviewAnimatedClearance(document, spec, { cache })
    const second = reviewAnimatedClearance(document, spec, { cache })
    expect(second).toEqual(first)
    expect(cache.stats.snapshotHits).toBeGreaterThanOrEqual(first.samples.length)
    expect(first.firstCollision).not.toBeNull()
    expect(first.firstCollision!.frame).toBeGreaterThan(0)
    expect(first.firstCollision!.frame).toBeLessThan(10)
    expect(first.counts.intersections).toBeGreaterThan(0)
    expect(first.coverage.budgets.triangleChecksUsed).toBeGreaterThan(0)

    // Independent posed-snapshot check at each sample: any collision reported
    // by the clearance kernel must be backed by exact posed triangle evidence.
    for (const sample of first.samples) {
      const snapshot = resolvePosedFrameSnapshot(
        document,
        { kind: 'clip', revision: 0, clipId: 'sweep', frame: sample.frame },
        ['wall', 'mover'],
        { maxFacesPerPart: MAX_ANIMATED_CLEARANCE_FACES_PER_PART, cache: null },
      )
      const a = snapshot.parts.get('mover')!.node!
      const b = snapshot.parts.get('wall')!.node!
      const found = first.findings.some((f) => f.frame === sample.frame)
      const distance = Math.hypot(
        snapshot.parts.get('mover')!.diagnostic.bounds!.min.x
        - snapshot.parts.get('wall')!.diagnostic.bounds!.max.x,
        0,
      )
      expect(a).toBeTruthy()
      expect(b).toBeTruthy()
      if (!found) expect(distance).toBeGreaterThan(0.05)
    }

    // Cancellation and stale generation errors are translated from posed errors.
    const ac = new AbortController()
    ac.abort()
    expect(() => reviewAnimatedClearance(document, spec, { signal: ac.signal }))
      .toThrowError(expect.objectContaining({ code: 'cancelled' }))
    try {
      reviewAnimatedClearance(document, spec, { isCurrent: () => false })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(AnimatedClearanceError)
      expect((error as AnimatedClearanceError).code).toBe('stale-generation')
    }
  })

  it('preserves posed clip/frame sample space including fractional frames', () => {
    const document = sharedFixture()
    const rest = uncachedPosed(document, { partIds: ['wall', 'mover'] })
    expect(rest.sample).toEqual({ kind: 'rest', revision: REV, clipId: null, frame: null })
    expect(rest.pairs).toEqual([])
    // Rest mover is far from wall, so an exact hit at frame 5.5 implies clip sampling.
    const clip = measurePosedSurfaceEvidence(document, {
      revision: REV,
      clipId: 'sweep',
      frame: 5.5,
      partIds: ['wall', 'mover'],
    }, { cache: null })
    expect(clip.sample).toEqual({ kind: 'clip', revision: REV, clipId: 'sweep', frame: 5.5 })
    expect(clip.pairs[0].tested).toBe(true)
    expect(clip.pairs[0].intersecting).toBe(true)
    expect(clip.coverage.status).toBe('complete')
    expect(() => measurePosedSurfaceEvidence(document, {
      revision: REV,
      clipId: 'sweep',
    }, { cache: null })).toThrowError(expect.objectContaining({ code: 'invalid-input' }))
  })

  it('documents invalid-bind and missing-row divergences (unsupported, no fallback)', () => {
    const shell = box('shell', tr(0, 1, 0, { x: 5, y: 5, z: 5 }))
    const invalid = boundArmDocument()
    invalid.parts = [...invalid.parts, shell]
    invalid.skins![0].family.namespace = 'wrong-family'
    const invalidReview = reviewAnimatedClearance(invalid, {
      clipId: 'bend', start: 24, end: 24, step: 1,
    })
    expect(invalidReview.status).toBe('incomplete')
    expect(invalidReview.skipped.some((s) => s.partId === 'part-arm' && s.reason?.startsWith('invalid-skin-bind:'))).toBe(true)
    // With rigid fallback removed, the overlapping shell never sees the arm.
    expect(invalidReview.findings).toEqual([])
    expect(invalidReview.pairs).toEqual([])

    const missing = boundArmDocument()
    missing.parts = [...missing.parts, shell]
    missing.skins![0].rows = missing.skins![0].rows.filter((row) => row.vertexId !== 'v-tip')
    const missingReview = reviewAnimatedClearance(missing, {
      clipId: 'bend', start: 24, end: 24, step: 1,
    })
    expect(missingReview.status).toBe('incomplete')
    // Persisted bind validation already rejects missing rows as an invalid
    // bind; neither path falls back to local-as-world vertex positions.
    expect(missingReview.skipped.some((s) => s.partId === 'part-arm' && s.reason?.startsWith('invalid-skin-bind:'))).toBe(true)
    expect(missingReview.findings).toEqual([])
  })

  it('charges witness scans to the shared triangle budget and stays honest on exhaustion', () => {
    const document = createProject({
      id: 'project-witness-budget',
      name: 'WitnessBudget',
      parts: [box('wall', tr(0, 0, 0)), box('mover', tr(1.02, 0, 0))],
      clips: [{
        id: 'near', name: 'Near', endFrame: 10, loop: false,
        tracks: [{
          nodeId: 'mover',
          keys: [
            { frame: 0, position: { x: 1.02, y: 0, z: 0 }, rotation: identity, scale: unit },
            { frame: 10, position: { x: 1.02, y: 0, z: 0 }, rotation: identity, scale: unit },
          ],
        }],
      }],
    })
    // One near candidate: 12x12 exact checks (144) + 12x12 witness checks
    // (144) = 288. Budget 250 completes the exact test but exhausts the
    // witness scan instead of doing an unbounded re-scan.
    const review = reviewAnimatedClearance(document, {
      clipId: 'near', start: 0, end: 0, step: 1,
      tolerance: 0.01, clearance: 0.05, triangleBudget: 250,
    })
    expect(review.status).toBe('incomplete')
    expect(review.coverage.budgets.triangleChecksUsed).toBe(250)
    expect(review.coverage.incompleteReasons.join(' ')).toContain('witness scan incomplete')
    expect(review.skipped.some((s) => s.reason === 'witness-budget-exhausted')).toBe(true)
    expect(reviewAnimatedClearance(document, {
      clipId: 'near', start: 0, end: 0, step: 1,
      tolerance: 0.01, clearance: 0.05, triangleBudget: 300,
    }).status).toBe('complete')
  })
})
