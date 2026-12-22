import { describe, expect, it } from 'vitest'
import {
  createPart,
  type Face,
  type MappedFace,
  type Mesh,
  type MeshVertex,
  type PartRecord,
  type Vec3,
} from '../editor/document'
import { derivePartGeometry } from './meshGeometry'
import {
  deriveModelEdgeConnectivity,
  deriveModelEdgePositions,
  resolveModelEdgePositions,
  type ModelEdgeConnectivity,
  type ModelEdgePositions,
} from './modelEdges'

function vertex(id: string, x: number, y: number, z = 0): MeshVertex {
  return { id, position: { x, y, z } }
}

function solidFace(id: string, vertexIds: string[]): Face {
  return {
    id,
    vertexIds,
    baseColor: [200, 200, 200, 255],
    textureId: null,
    slot: null,
    uvs: null,
  }
}

function mappedFace(id: string, vertexIds: string[]): MappedFace {
  return {
    id,
    vertexIds,
    baseColor: [255, 255, 255, 255],
    textureId: 'texture-0',
    slot: 0,
    uvs: vertexIds.map((_, index) => ({ u: index * 0.25, v: index * 0.25 })),
  }
}

function partWithMesh(
  vertices: MeshVertex[],
  faces: Face[],
  id = 'part-edges',
): PartRecord {
  return createPart({ id, name: 'Edges', mesh: { vertices, faces } })
}

function partWith(id: string, vertices: MeshVertex[], faces: Face[]): PartRecord {
  return partWithMesh(vertices, faces, id)
}

function edgeKey(a: string, b: string): string {
  return a < b ? `${a.length}:${a}\u0000${b}` : `${b.length}:${b}\u0000${a}`
}

function connectivityKeys(connectivity: ModelEdgeConnectivity): string[] {
  return connectivity.edges.map((edge) => edgeKey(edge.a, edge.b))
}

function canonicalTriangleEdgeKeys(part: PartRecord): string[] {
  const faceById = new Map(part.mesh.faces.map((face) => [face.id, face]))
  const keys = new Set<string>()
  for (const triangle of derivePartGeometry(part).triangles) {
    const face = faceById.get(triangle.faceId)
    expect(face).toBeDefined()
    const ids = triangle.cornerIndices.map(
      (corner) => face!.vertexIds[corner]!,
    )
    for (const [a, b] of [
      [ids[0]!, ids[1]!],
      [ids[1]!, ids[2]!],
      [ids[2]!, ids[0]!],
    ] as const) {
      if (a !== b) {
        keys.add(edgeKey(a, b))
      }
    }
  }
  return [...keys].sort()
}

function expectPositionsMatchSegments(result: ModelEdgePositions): void {
  expect(result.positions).toBeInstanceOf(Float32Array)
  expect(result.positions.length).toBe(result.segments.length * 6)
  result.segments.forEach((segment, index) => {
    const base = index * 6
    expect(result.positions[base]).toBeCloseTo(segment.start.x, 5)
    expect(result.positions[base + 1]).toBeCloseTo(segment.start.y, 5)
    expect(result.positions[base + 2]).toBeCloseTo(segment.start.z, 5)
    expect(result.positions[base + 3]).toBeCloseTo(segment.end.x, 5)
    expect(result.positions[base + 4]).toBeCloseTo(segment.end.y, 5)
    expect(result.positions[base + 5]).toBeCloseTo(segment.end.z, 5)
  })
}

function segmentFor(
  result: ModelEdgePositions,
  a: string,
  b: string,
) {
  return result.segments.find(
    (segment) =>
      (segment.a === a && segment.b === b) ||
      (segment.a === b && segment.b === a),
  )
}

function expectVec3Close(actual: Vec3, expected: Vec3): void {
  expect(actual.x).toBeCloseTo(expected.x, 5)
  expect(actual.y).toBeCloseTo(expected.y, 5)
  expect(actual.z).toBeCloseTo(expected.z, 5)
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
    Object.freeze(value)
  }
  return value
}

describe('modelEdges boundary mode', () => {
  it('shows 4 loop edges for a quad with no triangulation diagonal', () => {
    const part = partWithMesh(
      [
        vertex('q0', 0, 0),
        vertex('q1', 1, 0),
        vertex('q2', 1, 1),
        vertex('q3', 0, 1),
      ],
      [solidFace('quad', ['q0', 'q1', 'q2', 'q3'])],
    )

    const connectivity = deriveModelEdgeConnectivity(part, 'boundary')
    expect(connectivity.partId).toBe('part-edges')
    expect(connectivity.mode).toBe('boundary')
    expect(connectivity.edges).toEqual([
      { a: 'q0', b: 'q1' },
      { a: 'q1', b: 'q2' },
      { a: 'q2', b: 'q3' },
      { a: 'q3', b: 'q0' },
    ])
    expect(connectivityKeys(connectivity)).not.toContain(edgeKey('q0', 'q2'))
    expect(connectivityKeys(connectivity)).not.toContain(edgeKey('q1', 'q3'))

    const result = deriveModelEdgePositions(part, 'boundary')
    expect(result.segments).toHaveLength(4)
    expect(result.positions).toHaveLength(24)
    expectPositionsMatchSegments(result)
    expectVec3Close(segmentFor(result, 'q3', 'q0')!.start, { x: 0, y: 1, z: 0 })
    expectVec3Close(segmentFor(result, 'q3', 'q0')!.end, { x: 0, y: 0, z: 0 })
  })

  it('includes the closing loop pair and dedupes adjoining quad edges', () => {
    const part = partWithMesh(
      [
        vertex('g0', 0, 0),
        vertex('g1', 1, 0),
        vertex('g2', 1, 1),
        vertex('g3', 0, 1),
        vertex('g4', 2, 0),
        vertex('g5', 2, 1),
      ],
      [
        solidFace('left', ['g0', 'g1', 'g2', 'g3']),
        solidFace('right', ['g1', 'g4', 'g5', 'g2']),
      ],
    )

    const connectivity = deriveModelEdgeConnectivity(part, 'boundary')
    expect(connectivity.edges).toHaveLength(7)
    expect(new Set(connectivityKeys(connectivity)).size).toBe(7)
    expect(connectivityKeys(connectivity)).toContain(edgeKey('g1', 'g2'))
    expect(connectivityKeys(connectivity)).not.toContain(edgeKey('g1', 'g5'))
    expect(connectivityKeys(connectivity)).not.toContain(edgeKey('g0', 'g2'))

    const result = deriveModelEdgePositions(part, 'boundary')
    expect(result.segments).toHaveLength(7)
    expect(result.positions).toHaveLength(42)
    expectPositionsMatchSegments(result)
  })
})

describe('modelEdges triangle mode', () => {
  it('produces 5 canonical triangle edges for a quad', () => {
    const part = partWithMesh(
      [
        vertex('q0', 0, 0),
        vertex('q1', 1, 0),
        vertex('q2', 1, 1),
        vertex('q3', 0, 1),
      ],
      [solidFace('quad', ['q0', 'q1', 'q2', 'q3'])],
    )

    const connectivity = deriveModelEdgeConnectivity(part, 'triangles')
    expect(connectivity.edges).toHaveLength(5)
    const keys = connectivityKeys(connectivity)
    expect(new Set(keys).size).toBe(5)
    expect(keys).toContain(edgeKey('q0', 'q2'))
    expect(keys.sort()).toEqual(canonicalTriangleEdgeKeys(part))

    const result = deriveModelEdgePositions(part, 'triangles')
    expect(result.segments).toHaveLength(5)
    expect(result.positions).toHaveLength(30)
    expectPositionsMatchSegments(result)
  })

  it('keeps 3 edges for a triangle and matches canonical triangle identities', () => {
    const part = partWithMesh(
      [vertex('t0', 0, 0), vertex('t1', 1, 0), vertex('t2', 0, 1)],
      [solidFace('tri', ['t0', 't1', 't2'])],
    )
    const connectivity = deriveModelEdgeConnectivity(part, 'triangles')
    expect(connectivity.edges).toHaveLength(3)
    expect(connectivityKeys(connectivity).sort()).toEqual(
      canonicalTriangleEdgeKeys(part),
    )
    expect(deriveModelEdgePositions(part, 'triangles').segments).toHaveLength(3)
  })

  it('matches rendered earcut triangulation for a concave polygon', () => {
    const vertices = [
      vertex('c0', 0, 0),
      vertex('c1', 2, 0),
      vertex('c2', 2, 0.5),
      vertex('c3', 0.5, 0.5),
      vertex('c4', 0.5, 2),
      vertex('c5', 0, 2),
    ]
    const part = partWithMesh(
      vertices,
      [solidFace('concave', ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'])],
    )

    const boundary = deriveModelEdgeConnectivity(part, 'boundary')
    expect(boundary.edges).toHaveLength(6)

    const canonical = canonicalTriangleEdgeKeys(part)
    const triangles = deriveModelEdgeConnectivity(part, 'triangles')
    expect(connectivityKeys(triangles).sort()).toEqual(canonical)
    expect(triangles.edges.length).toBeGreaterThan(6)
    expect(connectivityKeys(triangles).sort()).not.toEqual(
      connectivityKeys(boundary).sort(),
    )

    const result = deriveModelEdgePositions(part, 'triangles')
    expect(result.segments).toHaveLength(triangles.edges.length)
    expectPositionsMatchSegments(result)
  })

  it('dedupes shared triangle edges across adjoining quads including diagonals', () => {
    const part = partWithMesh(
      [
        vertex('g0', 0, 0),
        vertex('g1', 1, 0),
        vertex('g2', 1, 1),
        vertex('g3', 0, 1),
        vertex('g4', 2, 0),
        vertex('g5', 2, 1),
      ],
      [
        solidFace('left', ['g0', 'g1', 'g2', 'g3']),
        solidFace('right', ['g1', 'g4', 'g5', 'g2']),
      ],
    )
    const triangles = deriveModelEdgeConnectivity(part, 'triangles')
    expect(triangles.edges).toHaveLength(9)
    expect(new Set(connectivityKeys(triangles)).size).toBe(9)
    expect(connectivityKeys(triangles).sort()).toEqual(
      canonicalTriangleEdgeKeys(part),
    )
  })
})

describe('modelEdges identity and degeneracy', () => {
  it('never welds coincident distinct vertices at mapped seams or disconnected faces', () => {
    const vertices = [
      vertex('l0', 0, 0),
      vertex('l1', 1, 0),
      vertex('l2', 1, 1),
      vertex('l3', 0, 1),
      vertex('r0', 1, 0),
      vertex('r1', 2, 0),
      vertex('r2', 2, 1),
      vertex('r3', 1, 1),
    ]
    const part = partWithMesh(
      vertices,
      [
        mappedFace('left-map', ['l0', 'l1', 'l2', 'l3']),
        mappedFace('right-map', ['r0', 'r1', 'r2', 'r3']),
      ],
    )

    const boundary = deriveModelEdgeConnectivity(part, 'boundary')
    expect(boundary.edges).toHaveLength(8)
    const keys = connectivityKeys(boundary)
    expect(keys).toContain(edgeKey('l1', 'l2'))
    expect(keys).toContain(edgeKey('r0', 'r3'))
    expect(keys).not.toContain(edgeKey('l1', 'r0'))
    expect(keys).not.toContain(edgeKey('l2', 'r3'))

    const result = deriveModelEdgePositions(part, 'boundary')
    expect(result.segments).toHaveLength(8)
    const seamSegments = result.segments.filter((segment) => {
      const sameEndpoints =
        (segment.start.x === 1 && segment.start.y === 0 &&
          segment.end.x === 1 && segment.end.y === 1) ||
        (segment.start.x === 1 && segment.start.y === 1 &&
          segment.end.x === 1 && segment.end.y === 0)
      return sameEndpoints
    })
    expect(seamSegments).toHaveLength(2)
    expect(new Set(seamSegments.map((segment) => edgeKey(segment.a, segment.b))).size).toBe(2)
    expectPositionsMatchSegments(result)

    const triangles = deriveModelEdgeConnectivity(part, 'triangles')
    expect(triangles.edges).toHaveLength(10)
  })

  it('skips empty faces, short loops, incomplete faces and zero-area triangles', () => {
    const vertices = [
      vertex('a', 0, 0),
      vertex('b', 1, 0),
      vertex('c', 0, 1),
      vertex('d', 2, 0),
    ]
    const part = partWithMesh(vertices, [
      solidFace('empty', []),
      solidFace('short', ['a', 'b']),
      solidFace('missing', ['a', 'b', 'ghost', 'c']),
      solidFace('collinear', ['a', 'b', 'd']),
      solidFace('valid', ['a', 'b', 'c']),
    ])

    const boundary = deriveModelEdgeConnectivity(part, 'boundary')
    // Collinear face is still a native loop for boundary mode; no ghost edges.
    expect(connectivityKeys(boundary).sort()).toEqual(
      [edgeKey('a', 'b'), edgeKey('b', 'd'), edgeKey('d', 'a'), edgeKey('b', 'c'), edgeKey('c', 'a')].sort(),
    )

    const triangles = deriveModelEdgeConnectivity(part, 'triangles')
    expect(connectivityKeys(triangles).sort()).toEqual(
      [edgeKey('a', 'b'), edgeKey('b', 'c'), edgeKey('c', 'a')].sort(),
    )
    expect(canonicalTriangleEdgeKeys(part)).toEqual(
      connectivityKeys(triangles).sort(),
    )
  })

  it('handles parts with no faces or no vertices', () => {
    const noFaces = partWithMesh([vertex('a', 0, 0)], [])
    expect(deriveModelEdgePositions(noFaces, 'boundary')).toMatchObject({
      partId: 'part-edges',
      mode: 'boundary',
      segments: [],
    })
    expect(deriveModelEdgePositions(noFaces, 'boundary').positions).toHaveLength(0)
    expect(deriveModelEdgePositions(noFaces, 'triangles').positions).toHaveLength(0)
    expect(deriveModelEdgeConnectivity(noFaces, 'triangles').edges).toEqual([])

    const empty = partWithMesh([], [])
    expect(deriveModelEdgePositions(empty, 'boundary').segments).toEqual([])
    expect(deriveModelEdgePositions(empty, 'triangles').segments).toEqual([])
  })

  it('skips degenerate zero-length segments while keeping distinct coincident vertices', () => {
    const part = partWithMesh(
      [
        vertex('v0', 0, 0),
        vertex('v1', 1, 0),
        vertex('v1-twin', 1, 0),
      ],
      [solidFace('s', ['v0', 'v1', 'v1-twin'])],
    )
    const connectivity = deriveModelEdgeConnectivity(part, 'boundary')
    expect(connectivity.edges).toHaveLength(3)
    expect(connectivityKeys(connectivity)).toContain(edgeKey('v1', 'v1-twin'))

    const result = deriveModelEdgePositions(part, 'boundary')
    expect(result.segments).toHaveLength(2)
    expect(result.positions).toHaveLength(12)
    expect(segmentFor(result, 'v1', 'v1-twin')).toBeUndefined()
    expect(segmentFor(result, 'v0', 'v1')).toBeDefined()
    expect(segmentFor(result, 'v0', 'v1-twin')).toBeDefined()
    expectPositionsMatchSegments(result)

    const repeated = partWithMesh(
      [vertex('r0', 0, 0), vertex('r1', 1, 0), vertex('r2', 0, 1)],
      [solidFace('repeat', ['r0', 'r1', 'r1', 'r2'])],
    )
    const repeatedConnectivity = deriveModelEdgeConnectivity(repeated, 'boundary')
    expect(connectivityKeys(repeatedConnectivity)).not.toContain(edgeKey('r1', 'r1'))
    expect(repeatedConnectivity.edges).toHaveLength(3)
  })
})

describe('modelEdges coordinate updates and immutability', () => {
  it('updates moved corner positions without changing connectivity', () => {
    const part = partWithMesh(
      [
        vertex('q0', 0, 0),
        vertex('q1', 1, 0),
        vertex('q2', 1, 1),
        vertex('q3', 0, 1),
      ],
      [solidFace('quad', ['q0', 'q1', 'q2', 'q3'])],
    )
    const connectivity = deriveModelEdgeConnectivity(part, 'boundary')
    const edgesBefore = connectivity.edges.map((edge) => ({ ...edge }))

    const movedVertices = part.mesh.vertices.map((entry) =>
      entry.id === 'q2'
        ? { id: entry.id, position: { x: 1, y: 2, z: 0.5 } }
        : entry,
    )
    const moved = resolveModelEdgePositions(connectivity, movedVertices)
    expect(connectivity.edges).toEqual(edgesBefore)
    expect(moved.segments).toHaveLength(4)
    expectVec3Close(segmentFor(moved, 'q1', 'q2')!.end, { x: 1, y: 2, z: 0.5 })
    expectVec3Close(segmentFor(moved, 'q2', 'q3')!.start, { x: 1, y: 2, z: 0.5 })

    const mapSource = new Map(
      movedVertices.map((entry) => [entry.id, entry.position] as const),
    )
    const fromMap = resolveModelEdgePositions(connectivity, mapSource)
    expect(fromMap.segments).toHaveLength(4)
    expectVec3Close(segmentFor(fromMap, 'q1', 'q2')!.end, { x: 1, y: 2, z: 0.5 })

    // Moving a corner onto its neighbour degenerates that edge at resolve time.
    const collapsed = resolveModelEdgePositions(
      connectivity,
      movedVertices.map((entry) =>
        entry.id === 'q1'
          ? { id: entry.id, position: { x: 1, y: 2, z: 0.5 } }
          : entry,
      ),
    )
    expect(collapsed.segments).toHaveLength(3)
    expect(segmentFor(collapsed, 'q1', 'q2')).toBeUndefined()
    expect(collapsed.positions).toHaveLength(18)
  })

  it('leaves deeply frozen meshes and connectivity untouched', () => {
    const mesh: Mesh = deepFreeze({
      vertices: [
        vertex('q0', 0, 0),
        vertex('q1', 1, 0),
        vertex('q2', 1, 1),
        vertex('q3', 0, 1),
      ],
      faces: [solidFace('quad', ['q0', 'q1', 'q2', 'q3'])],
    })
    const part = deepFreeze(
      createPart({ id: 'frozen-part', name: 'Frozen', mesh }),
    )

    const boundary = deriveModelEdgeConnectivity(part, 'boundary')
    const triangles = deriveModelEdgeConnectivity(part, 'triangles')
    expect(boundary.edges).toHaveLength(4)
    expect(triangles.edges).toHaveLength(5)

    Object.freeze(boundary.edges)
    boundary.edges.forEach((edge) => Object.freeze(edge))
    const resolved = resolveModelEdgePositions(boundary, mesh.vertices)
    expect(resolved.segments).toHaveLength(4)
    expect(resolved.positions).toHaveLength(24)

    // Mutating returned snapshots cannot leak into the frozen input mesh.
    resolved.segments[0]!.start.x = 99
    resolved.positions[0] = 99
    expect(part.mesh.vertices[0]!.position.x).toBe(0)
  })

  it('keeps parts independent when deriving the same vertex ids in separate parts', () => {
    const vertices = [
      vertex('shared', 0, 0),
      vertex('b', 1, 0),
      vertex('c', 0, 1),
    ]
    const first = partWith('part-a', vertices, [solidFace('f', ['shared', 'b', 'c'])])
    const second = partWith('part-b', vertices, [solidFace('f', ['shared', 'b', 'c'])])
    const firstEdges = deriveModelEdgeConnectivity(first, 'boundary')
    const secondEdges = deriveModelEdgeConnectivity(second, 'boundary')
    expect(firstEdges.partId).toBe('part-a')
    expect(secondEdges.partId).toBe('part-b')
    expect(firstEdges.edges).toHaveLength(3)
    expect(secondEdges.edges).toHaveLength(3)
  })
})
