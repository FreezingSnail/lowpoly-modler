import { describe, expect, it } from 'vitest'
import {
  assertValidProjectDocument,
  createGroup,
  createPart,
  createProject,
  type Face,
  type PartRecord,
  type ProjectDocument,
  type Vec3,
} from '../document'
import { allocateUv } from '../../paint/allocateUv'
import { fillFaceInDocument } from '../../paint/fillFace'
import { createBoxMesh } from '../primitives'
import { faceNormal } from '../faceGeometry'
import { buildMeshAdjacency } from '../meshAdjacency'
import { createNodeWorldMatrix } from '../../scene/sceneMath'
import { EditorSession } from '../session'
import { decodeProjectArchive, encodeProjectArchive } from '../../storage/projectArchive'
import * as THREE from 'three'
import {
  SeededFractureError,
  applySeededFracture,
  planSeededFracture,
  probeSeededFracture,
  regenerateSeededFracture,
  removeSeededFractureWearLayer,
  runSeededFractureAction,
  seededFractureWearRemovalEdit,
  validateSeededFractureRecord,
  type SeededFractureErrorCode,
  type SeededFractureSpec,
} from './seededFractures'

function partOf(document: ProjectDocument, partId: string): PartRecord {
  return document.parts.find((part) => part.id === partId)!
}

function faceOf(document: ProjectDocument, partId: string, faceId: string): Face {
  return partOf(document, partId).mesh.faces.find((face) => face.id === faceId)!
}

function cornersOf(document: ProjectDocument, partId: string, faceId: string): Vec3[] {
  const part = partOf(document, partId)
  const positions = new Map(part.mesh.vertices.map((v) => [v.id, v.position]))
  return faceOf(document, partId, faceId).vertexIds.map((id) => positions.get(id)!)
}

function boxDocument(): ProjectDocument {
  return createProject({
    id: 'project-fracture-box',
    name: 'Fracture box',
    parts: [createPart({ id: 'hull', name: 'Hull', mesh: createBoxMesh({ idPrefix: 'hull' }) })],
  })
}

const GREEN = [40, 180, 80, 255] as const

function paintedBoxDocument(): ProjectDocument {
  const start = boxDocument()
  const allocated = allocateUv(start, 'hull', ['hull-face-front', 'hull-face-back']).document
  let document = fillFaceInDocument(allocated, 'hull-face-front', [...GREEN])
  document = fillFaceInDocument(document, 'hull-face-back', [30, 60, 220, 255])
  return document
}

function sampleCentroid(document: ProjectDocument, partId: string, faceId: string): readonly number[] {
  const face = faceOf(document, partId, faceId)
  expect(face.textureId).not.toBeNull()
  expect(face.uvs).not.toBeNull()
  const texture = document.textures.find((candidate) => candidate.id === face.textureId)!
  const uvs = face.uvs!
  const cu = uvs.reduce((sum, uv) => sum + uv.u, 0) / uvs.length
  const cv = uvs.reduce((sum, uv) => sum + uv.v, 0) / uvs.length
  const x = Math.min(texture.width - 1, Math.max(0, Math.floor(cu * texture.width)))
  const y = Math.min(texture.height - 1, Math.max(0, Math.floor(cv * texture.height)))
  const offset = (y * texture.width + x) * 4
  return [texture.pixels[offset], texture.pixels[offset + 1], texture.pixels[offset + 2], texture.pixels[offset + 3]]
}

const dot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z

function codeOf(run: () => unknown): SeededFractureErrorCode {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(SeededFractureError)
    return (error as SeededFractureError).code
  }
  throw new Error('expected SeededFractureError')
}

const jsonOf = (value: unknown): string => JSON.stringify(value)

const baseSpec: SeededFractureSpec = {
  partId: 'hull',
  faceId: 'hull-face-front',
  idPrefix: 'frac',
  seed: 12345,
  depth: 0.3,
  debrisCount: 5,
  wearCount: 6,
}

function expectClosedManifold(document: ProjectDocument, partId: string): void {
  const adjacency = buildMeshAdjacency(partOf(document, partId).mesh)
  for (const edge of adjacency.edges) {
    expect(edge.occurrences, `edge ${edge.vertexIds.join('-')}`).toHaveLength(2)
    const [a, b] = edge.occurrences
    expect(a!.faceId).not.toBe(b!.faceId)
    expect(a!.fromVertexId).toBe(b!.toVertexId)
    expect(a!.toVertexId).toBe(b!.fromVertexId)
  }
}

interface Aabb { min: Vec3; max: Vec3 }

function worldAabb(document: ProjectDocument, part: PartRecord): Aabb {
  const matrix = createNodeWorldMatrix(part, document)
  const min: Vec3 = { x: Infinity, y: Infinity, z: Infinity }
  const max: Vec3 = { x: -Infinity, y: -Infinity, z: -Infinity }
  const v = new THREE.Vector3()
  for (const vertex of part.mesh.vertices) {
    v.set(vertex.position.x, vertex.position.y, vertex.position.z).applyMatrix4(matrix)
    min.x = Math.min(min.x, v.x); min.y = Math.min(min.y, v.y); min.z = Math.min(min.z, v.z)
    max.x = Math.max(max.x, v.x); max.y = Math.max(max.y, v.y); max.z = Math.max(max.z, v.z)
  }
  return { min, max }
}

function aabbGap(a: Aabb, b: Aabb): number {
  const dx = Math.max(0, Math.max(a.min.x - b.max.x, b.min.x - a.max.x))
  const dy = Math.max(0, Math.max(a.min.y - b.max.y, b.min.y - a.max.y))
  const dz = Math.max(0, Math.max(a.min.z - b.max.z, b.min.z - a.max.z))
  return Math.hypot(dx, dy, dz)
}

describe('seeded fracture fixture (one bridge, visible cavity, clean debris)', () => {
  it('retains exactly one bridge, opens two mouths to floors at depth, and keeps the mesh closed', () => {
    const start = boxDocument()
    const before = jsonOf(start)
    const result = applySeededFracture(start, baseSpec)
    expect(jsonOf(start)).toBe(before)
    assertValidProjectDocument(result.document)

    const plan = result.plan
    // One bridge, on the surface plane (front face z = 0.5), spanning the band.
    const bridgeCorners = cornersOf(result.document, 'hull', plan.bridge.faceId)
    for (const corner of bridgeCorners) expect(corner.z).toBeCloseTo(0.5, 9)
    const bridgeUs = bridgeCorners.map((c) => c.x)
    expect(Math.max(...bridgeUs) - Math.min(...bridgeUs)).toBeCloseTo(0.1, 9) // fu 0.45..0.55 of width 1
    const bridgeVs = bridgeCorners.map((c) => c.y)
    expect(Math.max(...bridgeVs) - Math.min(...bridgeVs)).toBeCloseTo(0.2, 9) // band height

    // Upstream and downstream retained pieces are distinct faces.
    expect(plan.upstreamFaceId).not.toBe(plan.downstreamFaceId)
    expect(faceOf(result.document, 'hull', plan.upstreamFaceId)).toBeDefined()
    expect(faceOf(result.document, 'hull', plan.downstreamFaceId)).toBeDefined()

    // Two mouths (left/right of the bridge), each with a floor at depth.
    expect(plan.mouths).toHaveLength(2)
    for (const mouth of plan.mouths) {
      expect(mouth.sightline.clear).toBe(true)
      expect(mouth.sightline.hitFaceId).toBe(mouth.floorFaceId)
      expect(mouth.sightline.measuredDepth).toBeCloseTo(0.3, 6)
      const floorCorners = cornersOf(result.document, 'hull', mouth.floorFaceId)
      for (const corner of floorCorners) expect(corner.z).toBeCloseTo(0.2, 9)
      expect(mouth.wallFaceIds.length).toBeGreaterThan(0)
    }
    // Bridge sightline hits the retained bridge at the surface.
    expect(plan.bridgeSightline.hitFaceId).toBe(plan.bridge.faceId)
    expect(plan.bridgeSightline.distance).toBeCloseTo(0, 6)

    // Floor/retained winding faces the front (+Z); walls face their cavity.
    const frontNormal = faceNormal(cornersOf(start, 'hull', 'hull-face-front'))!
    for (const faceId of [plan.upstreamFaceId, plan.downstreamFaceId, plan.bridge.faceId, ...plan.mouths.map((m) => m.floorFaceId)]) {
      expect(dot(faceNormal(cornersOf(result.document, 'hull', faceId))!, frontNormal)).toBeGreaterThan(0.9)
    }

    expectClosedManifold(result.document, 'hull')
    expect(result.transaction.undoSteps).toBe(1)
    expect(result.record.owned.bridgeFaceId).toBe(plan.bridge.faceId)
    expect(validateSeededFractureRecord(result.record)).toBeNull()
  })

  it('exposes service internals inside the cavity, visible through the mouths', () => {
    const result = applySeededFracture(boxDocument(), baseSpec)
    expect(result.plan.internals).toHaveLength(2)
    for (const internal of result.plan.internals) {
      expect(internal.visibleThroughMouth).toBe(true)
      // Center sits inside the cavity: behind the surface, before the floor.
      expect(internal.depthAlongNormal).toBeGreaterThan(0)
      expect(internal.depthAlongNormal).toBeLessThan(0.3)
      const part = partOf(result.document, internal.partId)
      expect(part).toBeDefined()
      // World center (identity parent here) lies within the mouth band height.
      const matrix = createNodeWorldMatrix(part, result.document)
      const c = part.mesh.vertices.reduce<THREE.Vector3>(
        (sum, v) => sum.add(new THREE.Vector3(v.position.x, v.position.y, v.position.z).applyMatrix4(matrix)),
        new THREE.Vector3(),
      ).divideScalar(part.mesh.vertices.length)
      expect(c.z).toBeLessThan(0.5)
      expect(c.z).toBeGreaterThan(0.2)
      expect(Math.abs(c.y)).toBeLessThan(0.1)
    }
  })

  it('places seeded debris with no unintended scrap contacts', () => {
    const result = applySeededFracture(boxDocument(), baseSpec)
    expect(result.plan.debris).toHaveLength(5)
    const boxes = new Map<string, Aabb>()
    for (const part of result.document.parts) boxes.set(part.id, worldAabb(result.document, part))
    const hullBox = boxes.get('hull')!
    for (const debris of result.plan.debris) {
      expect(debris.minGap).toBeGreaterThanOrEqual(0.05)
      expect(aabbGap(boxes.get(debris.partId)!, hullBox)).toBeGreaterThanOrEqual(0.05 - 1e-9)
      for (const other of result.plan.debris) {
        if (other.partId === debris.partId) continue
        expect(aabbGap(boxes.get(debris.partId)!, boxes.get(other.partId)!)).toBeGreaterThanOrEqual(0.05 - 1e-9)
      }
      // Debris floats in front of the span (+Z side), not inside the hull.
      expect(debris.centerWorld.z).toBeGreaterThan(0.5)
    }
  })
})

describe('seeded fracture determinism and regeneration', () => {
  it('is deep-equal for the same seed and differs (ids stable) for another seed', () => {
    const start = boxDocument()
    const planA = planSeededFracture(start, baseSpec)
    const planB = planSeededFracture(start, baseSpec)
    expect(planB).toEqual(planA)
    const resultA = applySeededFracture(start, baseSpec)
    const resultB = applySeededFracture(start, baseSpec)
    expect(jsonOf(resultB.document)).toBe(jsonOf(resultA.document))
    expect(resultB.record.signature).toBe(resultA.record.signature)

    const other = applySeededFracture(start, { ...baseSpec, seed: 777 })
    // Stable ids, different jagged geometry.
    expect(other.record.owned.derivedFaceIds).toEqual(resultA.record.owned.derivedFaceIds)
    expect(other.record.owned.debrisPartIds).toEqual(resultA.record.owned.debrisPartIds)
    expect(jsonOf(cornersOf(other.document, 'hull', other.plan.upstreamFaceId)))
      .not.toBe(jsonOf(cornersOf(resultA.document, 'hull', resultA.plan.upstreamFaceId)))
    expect(other.record.signature).not.toBe(resultA.record.signature)
  })

  it('regenerates from a JSON round-tripped record onto a resized pristine support with the same signature', () => {
    const first = applySeededFracture(boxDocument(), baseSpec)
    const roundTripped = JSON.parse(JSON.stringify(first.record)) as typeof first.record
    expect(validateSeededFractureRecord(roundTripped)).toBeNull()
    expect(roundTripped).toEqual(first.record)

    // Pristine support resized 2x in world space (part transform scale).
    const resized = boxDocument()
    const hull = partOf(resized, 'hull')
    hull.scale = { x: 2, y: 2, z: 2 }
    const regenerated = regenerateSeededFracture(resized, roundTripped)
    expect(regenerated.record.signature).toBe(first.record.signature)
    expect(regenerated.record.owned.derivedFaceIds).toEqual(first.record.owned.derivedFaceIds)
    // Bridge keeps its parameter-space span in local mesh space.
    const bridgeCorners = cornersOf(regenerated.document, 'hull', regenerated.plan.bridge.faceId)
    const us = bridgeCorners.map((c) => c.x)
    expect(Math.max(...us) - Math.min(...us)).toBeCloseTo(0.1, 9)
    // Debris world positions scale with the support.
    const firstDebris = first.plan.debris[0]!.centerWorld
    const regenDebris = regenerated.plan.debris[0]!.centerWorld
    expect(regenDebris.x).toBeCloseTo(firstDebris.x * 2, 6)
    expect(regenDebris.z).toBeCloseTo(firstDebris.z * 2, 6)
    expectClosedManifold(regenerated.document, 'hull')
  })

  it('regeneration with a new exclusion changes mouths/signature and keeps the bridge', () => {
    const first = applySeededFracture(boxDocument(), baseSpec)
    const regenerated = regenerateSeededFracture(boxDocument(), first.record, {
      exclusions: [{ kind: 'uv-window', uMin: 0.1, uMax: 0.44, vMin: 0.3, vMax: 0.7 }],
    })
    expect(regenerated.plan.mouths).toHaveLength(1)
    expect(regenerated.plan.toothFaceIds.length).toBeGreaterThan(0)
    expect(regenerated.record.signature).not.toBe(first.record.signature)
    expect(faceOf(regenerated.document, 'hull', regenerated.plan.bridge.faceId)).toBeDefined()
    expectClosedManifold(regenerated.document, 'hull')
  })
})

describe('seeded fracture exclusions', () => {
  it('turns excluded band segments into retained teeth and keeps the other mouth', () => {
    const result = applySeededFracture(boxDocument(), {
      ...baseSpec,
      exclusions: [{ kind: 'uv-window', uMin: 0.1, uMax: 0.44, vMin: 0.3, vMax: 0.7 }],
    })
    expect(result.plan.mouths).toHaveLength(1)
    // Remaining mouth is right of the bridge (center fu > 0.55).
    expect(result.plan.mouths[0]!.centerUv.u).toBeGreaterThan(0.55)
    expect(result.plan.toothFaceIds).toHaveLength(4)
    for (const toothId of result.plan.toothFaceIds) {
      const corners = cornersOf(result.document, 'hull', toothId)
      for (const corner of corners) expect(corner.z).toBeCloseTo(0.5, 9)
    }
    expect(result.record.toothSegmentIndices).toHaveLength(4)
    expectClosedManifold(result.document, 'hull')
  })

  it('reports (but does not obey over) an exclusion covering the reserved bridge', () => {
    const result = applySeededFracture(boxDocument(), {
      ...baseSpec,
      exclusions: [{ kind: 'uv-window', uMin: 0.4, uMax: 0.6, vMin: 0.45, vMax: 0.55 }],
    })
    expect(result.plan.conflicts.some((c) => c.code === 'exclusion-overlaps-bridge')).toBe(true)
    expect(faceOf(result.document, 'hull', result.plan.bridge.faceId)).toBeDefined()
  })

  it('keeps debris and wear out of excluded uv regions', () => {
    const result = applySeededFracture(boxDocument(), {
      ...baseSpec,
      exclusions: [{ kind: 'uv-window', uMin: 0, uMax: 0.5, vMin: 0.35, vMax: 0.65 }],
    })
    // Reconstruct debris (fu, fv) approximately from world centers on the
    // unit front face (x = fu-0.5, y = fv-0.5 for this box face).
    for (const debris of result.plan.debris) {
      const fu = debris.centerWorld.x + 0.5
      const fv = debris.centerWorld.y + 0.5
      const inside = fu >= 0 && fu <= 0.5 && fv >= 0.35 && fv <= 0.65
      expect(inside, `debris ${debris.partId} at (${fu}, ${fv})`).toBe(false)
    }
    expect(result.plan.debris).toHaveLength(5)
  })

  it('places edge-wear/corrosion as a removable layer that never touches paint', () => {
    const start = paintedBoxDocument()
    const result = applySeededFracture(start, baseSpec)
    expect(result.plan.wear.placed).toBeGreaterThan(0)
    expect(result.plan.wear.partIds).toEqual(result.record.owned.wearPartIds)
    const withWear = jsonOf(result.document)
    const removed = removeSeededFractureWearLayer(result.document, result.record)
    expect(removed.removedPartIds).toEqual(result.record.owned.wearPartIds)
    for (const id of removed.removedPartIds) {
      expect(partOf(removed.document, id)).toBeUndefined()
    }
    // Paint on retained pieces survives wear removal (and was never overwritten).
    expect(sampleCentroid(removed.document, 'hull', result.plan.upstreamFaceId)).toEqual(
      sampleCentroid(result.document, 'hull', result.plan.upstreamFaceId),
    )
    expect(withWear).not.toBe(jsonOf(removed.document))
    expect(codeOf(() => removeSeededFractureWearLayer(removed.document, result.record))).toBe('wear-layer-absent')
  })

  it('rejects tampered records: wear ids pointing at the support, edited wearOffset/budget', () => {
    const result = applySeededFracture(boxDocument(), baseSpec)
    expect(validateSeededFractureRecord(result.record)).toBeNull()

    // Wear layer repointed at the support part: must not validate and
    // must not delete anything on a removal attempt.
    const tamperedWear = JSON.parse(JSON.stringify(result.record)) as typeof result.record
    tamperedWear.owned.wearPartIds = ['hull']
    const wearIssue = validateSeededFractureRecord(tamperedWear)
    expect(wearIssue?.code).toBe('invalid-record')
    const docBefore = jsonOf(result.document)
    expect(codeOf(() => removeSeededFractureWearLayer(result.document, tamperedWear))).toBe('invalid-record')
    expect(jsonOf(result.document)).toBe(docBefore)
    expect(partOf(result.document, 'hull')).toBeDefined()

    // Spec edits that were previously outside the signature.
    const tamperedOffset = JSON.parse(JSON.stringify(result.record)) as typeof result.record
    tamperedOffset.spec.wearOffset = (tamperedOffset.spec.wearOffset ?? 0.004) + 1
    expect(validateSeededFractureRecord(tamperedOffset)?.code).toBe('invalid-record')

    const tamperedBudget = JSON.parse(JSON.stringify(result.record)) as typeof result.record
    tamperedBudget.spec.budget = { ...(tamperedBudget.spec.budget ?? {}), maxNewParts: 7 }
    expect(validateSeededFractureRecord(tamperedBudget)?.code).toBe('invalid-record')

    const tamperedDebris = JSON.parse(JSON.stringify(result.record)) as typeof result.record
    tamperedDebris.owned.debrisPartIds = ['hull']
    expect(validateSeededFractureRecord(tamperedDebris)?.code).toBe('invalid-record')

    const tamperedColors = JSON.parse(JSON.stringify(result.record)) as typeof result.record
    tamperedColors.spec.wearColors = { edgeWear: [1, 2, 3, 4], corrosion: [5, 6, 7, 8] }
    expect(validateSeededFractureRecord(tamperedColors)?.code).toBe('invalid-record')
  })
})

describe('seeded fracture paint preservation', () => {
  it('preserves retained/floor paint ownership and allocates wall slots', () => {
    const start = paintedBoxDocument()
    const result = applySeededFracture(start, baseSpec)
    assertValidProjectDocument(result.document)
    // Retained pieces + floors sample the original green front paint.
    expect(sampleCentroid(result.document, 'hull', result.plan.upstreamFaceId)).toEqual([...GREEN])
    expect(sampleCentroid(result.document, 'hull', result.plan.downstreamFaceId)).toEqual([...GREEN])
    expect(sampleCentroid(result.document, 'hull', result.plan.bridge.faceId)).toEqual([...GREEN])
    for (const mouth of result.plan.mouths) {
      expect(sampleCentroid(result.document, 'hull', mouth.floorFaceId)).toEqual([...GREEN])
      for (const wallId of mouth.wallFaceIds) {
        expect(faceOf(result.document, 'hull', wallId).textureId).not.toBeNull()
      }
    }
    // Untouched back face keeps its exact paint.
    expect(sampleCentroid(result.document, 'hull', 'hull-face-back')).toEqual([30, 60, 220, 255])
    expect(result.allocations.map((a) => a.faceId).sort()).toEqual(
      result.record.owned.wallFaceIds.slice().sort(),
    )
    expectClosedManifold(result.document, 'hull')
  })

  it('survives an archive round-trip (save/export shape) with paint and record intact', () => {
    const result = applySeededFracture(paintedBoxDocument(), baseSpec)
    const decoded = decodeProjectArchive(encodeProjectArchive(result.document))
    expect(sampleCentroid(decoded, 'hull', result.plan.bridge.faceId)).toEqual([...GREEN])
    expect(faceOf(decoded, 'hull', result.plan.bridge.faceId)).toBeDefined()
    expect(decoded.parts.map((p) => p.id)).toEqual(result.document.parts.map((p) => p.id))
    const roundTripped = JSON.parse(JSON.stringify(result.record)) as typeof result.record
    expect(validateSeededFractureRecord(roundTripped)).toBeNull()
  })
})

describe('seeded fracture budgets and invalid cuts (source intact)', () => {
  it('refuses over-budget plans before geometry', () => {
    const start = boxDocument()
    const before = jsonOf(start)
    expect(codeOf(() => applySeededFracture(start, {
      ...baseSpec, debrisCount: 10, budget: { maxNewParts: 4 },
    }))).toBe('budget-exceeded')
    expect(jsonOf(start)).toBe(before)
    expect(codeOf(() => applySeededFracture(start, {
      ...baseSpec, jaggedSegments: { left: 40, right: 40 }, budget: { maxNewFaces: 30 },
    }))).toBe('budget-exceeded')
    expect(jsonOf(start)).toBe(before)
  })

  it('refuses a face budget between the dead-code estimate (4) and the actual count (27) BEFORE geometry', () => {
    const start = boxDocument()
    const before = jsonOf(start)
    // Actual derived faces for baseSpec: 27. The pre-build estimate
    // (with the conservative +2 neighbour budgeting) is 29. A limit of
    // 20 sits above the old ASI-truncated estimate (4) and below both,
    // so only the restored pre-build check can refuse with the
    // budget.maxNewFaces path and the "would create" message; the
    // post-build totals check uses path 'budget' and a "built" message.
    const spec: SeededFractureSpec = { ...baseSpec, budget: { maxNewFaces: 20 } }
    const probe = probeSeededFracture(start, spec)
    expect(probe.ok).toBe(false)
    if (!probe.ok) {
      expect(probe.code).toBe('budget-exceeded')
      expect(probe.path).toBe('budget.maxNewFaces')
      expect(probe.reason).toContain('would create 29 new faces')
    }
    expect(codeOf(() => applySeededFracture(start, spec))).toBe('budget-exceeded')
    expect(jsonOf(start)).toBe(before)
    // Sanity: the same spec under a sufficient face budget succeeds and
    // really derives the 27 faces the estimate is guarding.
    const ok = applySeededFracture(start, { ...baseSpec, budget: { maxNewFaces: 29 } })
    expect(ok.record.owned.derivedFaceIds).toHaveLength(27)
  })

  it('rejects invalid cuts atomically with named codes', () => {
    const start = boxDocument()
    const cases: { name: string; spec: SeededFractureSpec; code: SeededFractureErrorCode }[] = [
      { name: 'depth through the part', spec: { ...baseSpec, depth: 1.5 }, code: 'insufficient-clearance' },
      { name: 'depth zero', spec: { ...baseSpec, depth: 0 }, code: 'invalid-depth' },
      { name: 'inverted band', spec: { ...baseSpec, band: { v0: 0.7, v1: 0.3 } }, code: 'invalid-band' },
      { name: 'bridge outside span', spec: { ...baseSpec, bridge: { u0: 0.8, u1: 0.9 } }, code: 'invalid-bridge' },
      { name: 'span touching edge', spec: { ...baseSpec, span: { u0: 0, u1: 0.85 } }, code: 'invalid-span' },
      { name: 'jitter crossing chains', spec: { ...baseSpec, jitter: 0.6 }, code: 'invalid-jitter' },
      { name: 'jitter leaving the face', spec: { ...baseSpec, band: { v0: 0.05, v1: 0.2 }, jitter: 0.4 }, code: 'invalid-band' },
      { name: 'zero segments', spec: { ...baseSpec, jaggedSegments: { left: 0 } }, code: 'invalid-segments' },
      { name: 'unknown face', spec: { ...baseSpec, faceId: 'hull-face-nope' }, code: 'unknown-face' },
      { name: 'unknown part', spec: { ...baseSpec, partId: 'nope' }, code: 'unknown-part' },
    ]
    for (const { name, spec, code } of cases) {
      const before = jsonOf(start)
      expect(codeOf(() => applySeededFracture(start, spec)), name).toBe(code)
      expect(jsonOf(start), `${name}: source intact`).toBe(before)
      const probe = probeSeededFracture(start, spec)
      expect(probe.ok, name).toBe(false)
      if (!probe.ok) expect(probe.code).toBe(code)
    }
  })

  it('rejects locked parts, non-quad faces and double fractures, source intact', () => {
    const start = boxDocument()
    const before = jsonOf(start)
    expect(codeOf(() => applySeededFracture(start, baseSpec, { lockedPartIds: ['hull'] }))).toBe('locked-part')
    expect(jsonOf(start)).toBe(before)

    const applied = applySeededFracture(start, baseSpec)
    const appliedJson = jsonOf(applied.document)
    expect(codeOf(() => applySeededFracture(applied.document, baseSpec))).toBe('already-fractured')
    expect(jsonOf(applied.document)).toBe(appliedJson)

    // A triangular face is an unsupported patch.
    const tri = createProject({
      id: 'project-fracture-tri',
      name: 'Tri',
      parts: [createPart({
        id: 'fin', name: 'Fin',
        mesh: {
          vertices: [
            { id: 'fin-v0', position: { x: 0, y: 0, z: 0 } },
            { id: 'fin-v1', position: { x: 1, y: 0, z: 0 } },
            { id: 'fin-v2', position: { x: 0, y: 1, z: 0 } },
          ],
          faces: [{
            id: 'fin-face', vertexIds: ['fin-v0', 'fin-v1', 'fin-v2'],
            baseColor: [200, 200, 200, 255], textureId: null, slot: null, uvs: null,
          }],
        },
      })],
    })
    expect(codeOf(() => applySeededFracture(tri, {
      ...baseSpec, partId: 'fin', faceId: 'fin-face',
    }))).toBe('unsupported-patch')
  })

  it('fails atomically when debris cannot clear an all-covering exclusion', () => {
    const start = boxDocument()
    const before = jsonOf(start)
    expect(codeOf(() => applySeededFracture(start, {
      ...baseSpec,
      exclusions: [{ kind: 'uv-window', uMin: -1, uMax: 2, vMin: -1, vMax: 2 }],
    }))).toBe('debris-placement-failed')
    expect(jsonOf(start)).toBe(before)
  })
})

describe('seeded fracture single undo', () => {
  it('commits as exactly one undo step and restores the source on undo', () => {
    const start = boxDocument()
    const session = new EditorSession(start)
    const action = runSeededFractureAction({ session, spec: baseSpec, expectedRevision: session.revision })
    expect(action.applied).toBe(true)
    expect(session.undoDepth).toBe(1)
    expect(action.result?.transaction.undoSteps).toBe(1)
    expect(session.undo()).toBe(true)
    expect(jsonOf(session.document)).toBe(jsonOf(start))
    expect(session.redo()).toBe(true)
    expect(session.undoDepth).toBe(1)
  })

  it('refuses a stale preview revision without touching history', () => {
    const session = new EditorSession(boxDocument())
    const stale = runSeededFractureAction({ session, spec: baseSpec, expectedRevision: 99 })
    expect(stale.applied).toBe(false)
    expect(stale.code).toBe('stale-revision')
    expect(session.undoDepth).toBe(0)
  })

  it('wear removal is its own single undoable edit', () => {
    const start = boxDocument()
    const applied = applySeededFracture(start, baseSpec)
    const session = new EditorSession(applied.document)
    const ok = session.apply(seededFractureWearRemovalEdit(applied.record))
    expect(ok).toBe(true)
    expect(session.undoDepth).toBe(1)
    for (const id of applied.record.owned.wearPartIds) {
      expect(partOf(session.document, id)).toBeUndefined()
    }
    expect(faceOf(session.document, 'hull', applied.plan.bridge.faceId)).toBeDefined()
    expect(session.undo()).toBe(true)
    expect(jsonOf(session.document)).toBe(jsonOf(applied.document))
  })
})

describe('seeded fracture on a transformed support', () => {
  it('places debris on the outward side of a yawed, grouped hull', () => {
    const doc = createProject({
      id: 'project-fracture-grouped',
      name: 'Grouped hull',
      groups: [createGroup({ id: 'grp', name: 'Group', transform: { position: { x: 10, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } } })],
      parts: [createPart({
        id: 'hull', name: 'Hull', parentGroupId: 'grp',
        transform: { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 }, scale: { x: 1, y: 1, z: 1 }, pivot: { x: 0, y: 0, z: 0 } },
        mesh: createBoxMesh({ idPrefix: 'hull' }),
      })],
    })
    const result = applySeededFracture(doc, baseSpec, {})
    assertValidProjectDocument(result.document)
    // Yaw +90 about Y maps local +Z (front normal) to world +X.
    for (const debris of result.plan.debris) {
      expect(debris.centerWorld.x).toBeGreaterThan(10.5)
      expect(debris.minGap).toBeGreaterThanOrEqual(0.05)
    }
    expectClosedManifold(result.document, 'hull')
  })
})
