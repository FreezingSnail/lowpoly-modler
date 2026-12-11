import { describe, expect, it } from 'vitest'
import {
  buildMeshAdjacency,
  canonicalEdgeVertexIds,
  findMeshEdge,
  getMeshAdjacency,
  meshEdgeKey,
  probeSelectedEdge,
} from './meshAdjacency'
import { createBoxMesh, createPlaneMesh } from './primitives'

describe('buildMeshAdjacency', () => {
  it('derives the twelve box edges with oriented occurrences', () => {
    const mesh = createBoxMesh({ idPrefix: 'box' })
    const adjacency = buildMeshAdjacency(mesh)

    expect(adjacency.edges).toHaveLength(12)
    for (const edge of adjacency.edges) {
      expect(edge.occurrences).toHaveLength(2)
      const [first, second] = edge.occurrences
      // A closed solid walks each shared edge once in each direction.
      expect(first.fromVertexId).toBe(second.toVertexId)
      expect(first.toVertexId).toBe(second.fromVertexId)
      expect(new Set(edge.faceIds).size).toBe(2)
    }

    const topFront = findMeshEdge(adjacency, 'box-vertex-7', 'box-vertex-6')!
    expect(topFront.vertexIds).toEqual(['box-vertex-6', 'box-vertex-7'])
    expect(topFront.faceIds).toEqual(['box-face-top', 'box-face-front'])
    expect(topFront.occurrences).toContainEqual({
      faceId: 'box-face-top',
      cornerIndex: 1,
      nextCornerIndex: 2,
      fromVertexId: 'box-vertex-7',
      toVertexId: 'box-vertex-6',
    })
    expect(topFront.occurrences).toContainEqual({
      faceId: 'box-face-front',
      cornerIndex: 2,
      nextCornerIndex: 3,
      fromVertexId: 'box-vertex-6',
      toVertexId: 'box-vertex-7',
    })
  })

  it('indexes incident edges and faces per vertex', () => {
    const adjacency = buildMeshAdjacency(createBoxMesh({ idPrefix: 'box' }))

    const incident = adjacency.incidentEdgesByVertexId.get('box-vertex-6')!
    expect(incident).toHaveLength(3)
    expect(
      incident.map((edge) => edge.vertexIds.join('/')).sort(),
    ).toEqual([
      'box-vertex-2/box-vertex-6',
      'box-vertex-5/box-vertex-6',
      'box-vertex-6/box-vertex-7',
    ])
    expect(
      adjacency.incidentFaceIdsByVertexId.get('box-vertex-6'),
    ).toEqual(['box-face-top', 'box-face-front', 'box-face-right'])
  })

  it('keeps boundary edges single-occurrence on an open plane', () => {
    const adjacency = buildMeshAdjacency(createPlaneMesh({ idPrefix: 'plane' }))

    expect(adjacency.edges).toHaveLength(4)
    for (const edge of adjacency.edges) {
      expect(edge.occurrences).toHaveLength(1)
      expect(edge.faceIds).toEqual(['plane-face-top'])
    }
  })

  it('canonicalizes endpoint order and keys without separator collisions', () => {
    expect(canonicalEdgeVertexIds('b', 'a')).toEqual(['a', 'b'])
    expect(meshEdgeKey('b', 'a')).toBe(meshEdgeKey('a', 'b'))
    expect(meshEdgeKey('a-b', 'c')).not.toBe(meshEdgeKey('a', 'b-c'))
  })

  it('caches by immutable mesh reference', () => {
    const mesh = createBoxMesh({ idPrefix: 'box' })
    expect(getMeshAdjacency(mesh)).toBe(getMeshAdjacency(mesh))
    expect(buildMeshAdjacency(mesh)).not.toBe(getMeshAdjacency(mesh))
  })
})

describe('probeSelectedEdge', () => {
  it('resolves exactly two points on one edge, in either order', () => {
    const mesh = createBoxMesh({ idPrefix: 'box' })
    const forward = probeSelectedEdge(mesh, ['box-vertex-6', 'box-vertex-7'])
    const reversed = probeSelectedEdge(mesh, ['box-vertex-7', 'box-vertex-6'])

    expect(forward.ok).toBe(true)
    expect(reversed.ok).toBe(true)
    if (forward.ok && reversed.ok) {
      expect(reversed.edge).toBe(forward.edge)
      expect(forward.vertexIds).toEqual(['box-vertex-6', 'box-vertex-7'])
    }
  })

  it('rejects diagonals, wrong counts, duplicates, and unknowns', () => {
    const mesh = createBoxMesh({ idPrefix: 'box' })
    const rejected: string[][] = [
      ['box-vertex-3', 'box-vertex-6'], // front-face diagonal
      ['box-vertex-6'], // too few
      ['box-vertex-6', 'box-vertex-7', 'box-vertex-5'], // too many
      ['box-vertex-6', 'box-vertex-6'], // same point twice
      ['box-vertex-6', 'box-vertex-missing'],
    ]
    for (const selection of rejected) {
      const probe = probeSelectedEdge(mesh, selection)
      expect(probe.ok).toBe(false)
      if (!probe.ok) {
        expect(probe.reason).toBe('Select two points on one edge')
      }
    }
    expect(
      findMeshEdge(buildMeshAdjacency(mesh), 'box-vertex-6', 'box-vertex-6'),
    ).toBeUndefined()
  })
})
