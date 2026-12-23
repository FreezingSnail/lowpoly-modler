import { expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createSurfaceGeometryNode,
  createSurfaceLocalTriangleCache,
  measureSurfacePair,
  surfaceTrianglesFor,
  type SurfaceGeometryNode,
} from './surfaceDistance'
import { reviewMotion, type AutomaticMotionReviewDiagnostics } from './automaticMotionReview'
import { createAgentStressFixture } from './agentStressFixture'
import { createBoxMesh } from './primitives'
import type { Mesh } from './document'

const face = (id: string, vertexIds: string[]) => ({
  id, vertexIds, baseColor: [255, 255, 255, 255] as [number, number, number, number],
  textureId: null, slot: null, uvs: null,
})

function panelMesh(): Mesh {
  return {
    vertices: [
      { id: 'a', position: { x: 0, y: 0, z: 0 } },
      { id: 'b', position: { x: 2, y: 0, z: 0 } },
      { id: 'c', position: { x: 2, y: 1, z: 0 } },
      { id: 'd', position: { x: 1, y: 1, z: 0 } },
      { id: 'e', position: { x: 0, y: 2, z: 0 } },
    ],
    faces: [face('panel', ['a', 'b', 'c', 'd', 'e'])],
  }
}

function malformedMesh(): Mesh {
  return {
    vertices: [
      { id: 'a', position: { x: 0, y: 0, z: 0 } },
      { id: 'b', position: { x: 1, y: 0, z: 0 } },
      { id: 'c', position: { x: 2, y: 0, z: 0 } },
      { id: 'd', position: { x: 0, y: 1, z: 0 } },
    ],
    faces: [
      face('missing', ['a', 'b', 'ghost']),
      face('short', ['a', 'b']),
      face('degenerate', ['a', 'b', 'c']),
      face('good', ['a', 'b', 'd']),
    ],
  }
}

const asTuples = (node: SurfaceGeometryNode) =>
  surfaceTrianglesFor(node).map((t) => [t.a, t.b, t.c].map((p) => [p.x, p.y, p.z]))

const matrices = [
  new THREE.Matrix4(),
  new THREE.Matrix4().makeTranslation(3, -2, 5),
  new THREE.Matrix4().makeRotationY(0.7).setPosition(1, 2, 3),
  // Mirrored (negative determinant) composed with rotation/translation.
  new THREE.Matrix4().makeScale(-2, 1, 0.5).multiply(new THREE.Matrix4().makeRotationX(0.4)).setPosition(-1, 0, 2),
]

it('cached local triangles match uncached world triangles exactly, in order, for panels, shells, malformed and mirrored cases', () => {
  const meshes: Mesh[] = [createBoxMesh({ idPrefix: 'box' }), panelMesh(), malformedMesh()]
  const cache = createSurfaceLocalTriangleCache()
  for (const mesh of meshes) {
    for (const matrix of matrices) {
      const cached = createSurfaceGeometryNode(mesh, matrix, cache)
      const uncached = createSurfaceGeometryNode(mesh, matrix)
      expect(asTuples(cached)).toEqual(asTuples(uncached))
      expect(cached.bounds).toEqual(uncached.bounds)
    }
  }
  // One triangulation per distinct mesh object, despite 4 frames x repeated calls.
  expect(cache.triangulatedMeshCount).toBe(meshes.length)
})

it('malformed faces are skipped exactly as before: missing vertex, short loop, degenerate normal', () => {
  const node = createSurfaceGeometryNode(malformedMesh(), new THREE.Matrix4())
  expect(asTuples(node)).toEqual([[[0, 0, 0], [1, 0, 0], [0, 1, 0]]])
})

it('is lazy: creating nodes triangulates nothing; first surface query triangulates once per mesh identity', () => {
  const mesh = createBoxMesh({ idPrefix: 'lazy' })
  const twin = structuredClone(mesh)
  const cache = createSurfaceLocalTriangleCache()
  const nodes = matrices.map((m) => createSurfaceGeometryNode(mesh, m, cache))
  expect(cache.triangulatedMeshCount).toBe(0)
  for (const node of nodes) surfaceTrianglesFor(node)
  expect(cache.triangulatedMeshCount).toBe(1)
  // Same content, different mesh object: identity key misses, as required.
  surfaceTrianglesFor(createSurfaceGeometryNode(twin, matrices[0], cache))
  expect(cache.triangulatedMeshCount).toBe(2)
  // A fresh cache (next review/job) starts clean: no cross-job state.
  const fresh = createSurfaceLocalTriangleCache()
  surfaceTrianglesFor(createSurfaceGeometryNode(mesh, matrices[0], fresh))
  expect(fresh.triangulatedMeshCount).toBe(1)
  expect(cache.triangulatedMeshCount).toBe(2)
})

it('no stale data across reviews: mutating a mesh between reviews is seen by the next review', () => {
  const document = createAgentStressFixture()
  const spec = { clipId: 'clip-0', partIds: ['fold-0', 'marker'], start: 0, end: 24, step: 1 }
  const before: AutomaticMotionReviewDiagnostics = { exactPairMs: 0, exactPairCount: 0, triangleChecks: 0 }
  const first = reviewMotion(document, spec, before)
  expect(first.pairs[0]).toMatchObject({ confirmedFrames: [11] })
  // Both used meshes triangulated exactly once across all 25 frames.
  expect(before.localTriangulations).toBe(2)
  expect(before.triangleChecks).toBeGreaterThan(0)

  const marker = document.parts.find((p) => p.id === 'marker')!
  for (const vertex of marker.mesh.vertices) vertex.position.x += 100
  const after: AutomaticMotionReviewDiagnostics = { exactPairMs: 0, exactPairCount: 0, triangleChecks: 0 }
  const second = reviewMotion(document, spec, after)
  expect(second.pairs).toEqual([])
  // Bounds never overlap now, so lazily nothing is triangulated.
  expect(after.localTriangulations).toBe(0)
})

it('measureSurfacePair parity cached vs uncached, including budget consumption and partial completion', () => {
  const cache = createSurfaceLocalTriangleCache()
  const shared = createBoxMesh({ idPrefix: 'shared' })
  const other = createBoxMesh({ idPrefix: 'other' })
  for (const budgetLimit of [1_000_000, 3, 0]) {
    const a1 = createSurfaceGeometryNode(shared, matrices[2], cache)
    const b1 = createSurfaceGeometryNode(other, matrices[3], cache)
    const a2 = createSurfaceGeometryNode(shared, matrices[2])
    const b2 = createSurfaceGeometryNode(other, matrices[3])
    const budget1 = { remaining: budgetLimit }
    const budget2 = { remaining: budgetLimit }
    const m1 = measureSurfacePair(a1, b1, budget1, { detectIntersection: true })
    const m2 = measureSurfacePair(a2, b2, budget2, { detectIntersection: true })
    expect({ ...m1, point: m1.point && [m1.point.x, m1.point.y, m1.point.z], intersectionPoint: m1.intersectionPoint && [m1.intersectionPoint.x, m1.intersectionPoint.y, m1.intersectionPoint.z] })
      .toEqual({ ...m2, point: m2.point && [m2.point.x, m2.point.y, m2.point.z], intersectionPoint: m2.intersectionPoint && [m2.intersectionPoint.x, m2.intersectionPoint.y, m2.intersectionPoint.z] })
    expect(budget1.remaining).toBe(budget2.remaining)
  }
  expect(cache.triangulatedMeshCount).toBe(2)
})

it('review diagnostics are reset per review and budget-exhausted partial reviews stay identical', () => {
  const document = createAgentStressFixture()
  const spec = { clipId: 'clip-0', partIds: ['fold-0', 'marker'], start: 0, end: 24, step: 1 }
  const diagnostics: AutomaticMotionReviewDiagnostics = { exactPairMs: 9, exactPairCount: 9, triangleChecks: 9, localTriangulations: 9 }
  const partial = reviewMotion(document, { ...spec, triangleBudget: 5 }, diagnostics)
  expect(partial.partial).toBe(true)
  expect(partial.skipped).toContainEqual({ pair: ['fold-0', 'marker'], reason: 'triangle-budget-exhausted' })
  expect(diagnostics.localTriangulations).toBeLessThanOrEqual(2)
  const again = reviewMotion(document, { ...spec, triangleBudget: 5 })
  expect(again).toEqual(partial)
})
