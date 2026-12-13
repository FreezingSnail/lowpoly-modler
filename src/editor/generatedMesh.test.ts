import { describe, expect, it } from 'vitest'
import {
  createProject,
  validateProjectDocument,
  type Mesh,
} from './document'
import { buildMeshAdjacency } from './meshAdjacency'
import { DEFAULT_PRIMITIVE_BASE_COLOR } from './primitives'
import {
  MAX_GENERATED_MESH_CORNERS,
  MAX_GENERATED_MESH_FACES,
  MAX_GENERATED_MESH_VERTICES,
  buildGeneratedMesh,
  buildGeneratedPart,
  countGeneratedMeshInput,
  type GeneratedMeshIssue,
  type MeshInput,
} from './generatedMesh'

const SLATE = [112, 128, 144, 255] as const

/** Open two-triangle rectangle in the z=0 plane, consistently wound. */
function panelInput(): MeshInput {
  return {
    name: 'Panel',
    position: { x: 0, y: 0, z: 0 },
    baseColor: [...SLATE],
    vertices: [
      [0, 0, 0],
      [2, 0, 0],
      [2, 1, 0],
      [0, 1, 0],
    ],
    faces: [{ indices: [0, 1, 2] }, { indices: [0, 2, 3] }],
  }
}

/** Closed tetrahedron, outward wound (positive signed volume). */
function tetrahedronInput(): MeshInput {
  return {
    name: 'Tetrahedron',
    position: { x: 0, y: 0, z: 0 },
    vertices: [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
    faces: [
      { indices: [1, 2, 3] },
      { indices: [0, 3, 2] },
      { indices: [0, 1, 3] },
      { indices: [0, 2, 1] },
    ],
  }
}

function bad(input: unknown): GeneratedMeshIssue[] {
  const result = buildGeneratedPart(input as MeshInput, { id: 'panel' })
  expect(result.ok).toBe(false)
  if (result.ok) throw new Error('expected failure')
  expect('part' in result).toBe(false)
  return result.issues
}

function expectIssue(
  input: unknown,
  path: string,
  reason: GeneratedMeshIssue['reason'],
  message?: RegExp,
): void {
  const issues = bad(input)
  expect(issues).toHaveLength(1)
  expect(issues[0].path).toBe(path)
  expect(issues[0].reason).toBe(reason)
  if (message) expect(issues[0].message).toMatch(message)
}

/** Ordered boundary loop (walked in each boundary occurrence's direction). */
function orderedBoundary(mesh: Mesh): string[] {
  const adjacency = buildMeshAdjacency(mesh)
  const boundary = adjacency.edges.filter(
    (edge) => edge.occurrences.length === 1,
  )
  if (boundary.length === 0) return []
  const byFrom = new Map(
    boundary.map((edge) => [edge.occurrences[0].fromVertexId, edge]),
  )
  const loop: string[] = []
  let current = boundary[0].occurrences[0].fromVertexId
  for (let step = 0; step < boundary.length; step += 1) {
    loop.push(current)
    const edge = byFrom.get(current)
    if (!edge) break
    current = edge.occurrences[0].toVertexId
  }
  return loop
}

function sharedEdges(mesh: Mesh): string[] {
  return buildMeshAdjacency(mesh)
    .edges.filter((edge) => edge.occurrences.length === 2)
    .map((edge) => edge.vertexIds.join('/'))
    .sort()
}

describe('buildGeneratedPart', () => {
  it('builds a two-triangle rectangle sharing four vertex IDs', () => {
    const result = buildGeneratedPart(panelInput(), { id: 'panel' })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected success')
    const part = result.part

    expect(part.id).toBe('panel')
    expect(part.name).toBe('Panel')
    expect(part.parentGroupId).toBeNull()
    expect(part.position).toEqual({ x: 0, y: 0, z: 0 })
    expect(part.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 })
    expect(part.scale).toEqual({ x: 1, y: 1, z: 1 })
    expect(part.pivot).toEqual({ x: 0, y: 0, z: 0 })

    expect(part.mesh.vertices.map((v) => v.id)).toEqual([
      'panel-v0',
      'panel-v1',
      'panel-v2',
      'panel-v3',
    ])
    expect(part.mesh.vertices.map((v) => v.position)).toEqual([
      { x: 0, y: 0, z: 0 },
      { x: 2, y: 0, z: 0 },
      { x: 2, y: 1, z: 0 },
      { x: 0, y: 1, z: 0 },
    ])
    // Both triangles reference the same four generated vertex ids.
    expect(part.mesh.faces.map((f) => f.id)).toEqual([
      'panel-f0',
      'panel-f1',
    ])
    expect(part.mesh.faces.map((f) => f.vertexIds)).toEqual([
      ['panel-v0', 'panel-v1', 'panel-v2'],
      ['panel-v0', 'panel-v2', 'panel-v3'],
    ])
    for (const face of part.mesh.faces) {
      expect(face.baseColor).toEqual([...SLATE])
      expect(face.textureId).toBeNull()
      expect(face.slot).toBeNull()
      expect(face.uvs).toBeNull()
      expect('smoothShading' in face).toBe(false)
    }

    expect(validateProjectDocument(createProject({ parts: [part] }))).toEqual(
      [],
    )

    // Mesh adjacency: the diagonal is the one shared edge, walked both ways.
    const adjacency = buildMeshAdjacency(part.mesh)
    const diagonal = adjacency.edges.find(
      (edge) => edge.vertexIds.join('/') === 'panel-v0/panel-v2',
    )
    expect(diagonal?.faceIds).toEqual(['panel-f0', 'panel-f1'])
    expect(diagonal?.occurrences).toHaveLength(2)
    expect(diagonal?.occurrences[0].fromVertexId).toBe('panel-v2')
    expect(diagonal?.occurrences[0].toVertexId).toBe('panel-v0')
    expect(diagonal?.occurrences[1].fromVertexId).toBe('panel-v0')
    expect(diagonal?.occurrences[1].toVertexId).toBe('panel-v2')
    expect(sharedEdges(part.mesh)).toEqual(['panel-v0/panel-v2'])
  })

  it('returns a path and no part for a bad last index', () => {
    const input = panelInput()
    input.faces[1].indices[2] = 99
    expectIssue(input, 'faces[1].indices[2]', 'invalid-mesh', /99|out of range/)

    const prefixed = buildGeneratedPart(input, {
      id: 'panel',
      path: 'commands[0]',
    })
    expect(prefixed.ok).toBe(false)
    if (prefixed.ok) throw new Error('expected failure')
    expect(prefixed.issues[0].path).toBe('commands[0].faces[1].indices[2]')
  })

  it('demo: open panel and closed tetrahedron print boundary and shared edges', () => {
    const panel = buildGeneratedPart(panelInput(), { id: 'panel' })
    const tetra = buildGeneratedPart(tetrahedronInput(), { id: 'tetra' })
    expect(panel.ok && tetra.ok).toBe(true)
    if (!panel.ok || !tetra.ok) throw new Error('expected success')

    const panelBoundary = orderedBoundary(panel.part.mesh)
    const panelShared = sharedEdges(panel.part.mesh)
    const tetraBoundary = orderedBoundary(tetra.part.mesh)
    const tetraShared = sharedEdges(tetra.part.mesh)

    const lines = [
      `demo panel boundary: ${[...panelBoundary, panelBoundary[0]].join(' -> ')}`,
      `demo panel shared edges: ${panelShared.join(', ')}`,
      `demo tetrahedron boundary: ${tetraBoundary.length ? tetraBoundary.join(' -> ') : '(none)'}`,
      `demo tetrahedron shared edges (${tetraShared.length}): ${tetraShared.join(', ')}`,
    ]
    for (const line of lines) console.log(line)

    expect(panelBoundary).toEqual([
      'panel-v0',
      'panel-v1',
      'panel-v2',
      'panel-v3',
    ])
    expect(panelShared).toEqual(['panel-v0/panel-v2'])
    expect(tetraBoundary).toEqual([])
    expect(tetraShared).toHaveLength(6)
    expect(
      validateProjectDocument(createProject({ parts: [panel.part, tetra.part] })),
    ).toEqual([])

    // Tetrahedron faces wind outward: signed volume is +1/6.
    const byId = new Map(
      tetra.part.mesh.vertices.map((v) => [v.id, v.position]),
    )
    let volume6 = 0
    for (const face of tetra.part.mesh.faces) {
      const [a, b, c] = face.vertexIds.map((id) => byId.get(id)!)
      volume6 +=
        a.x * (b.y * c.z - b.z * c.y) -
        a.y * (b.x * c.z - b.z * c.x) +
        a.z * (b.x * c.y - b.y * c.x)
    }
    expect(volume6 / 6).toBeCloseTo(1 / 6)
  })

  it('rejects reversed and rotated duplicate faces', () => {
    for (const duplicate of [
      [0, 2, 1],
      [1, 2, 0],
      [0, 1, 2],
    ]) {
      const input = panelInput()
      input.faces.push({ indices: duplicate })
      expectIssue(input, 'faces[2].indices', 'invalid-topology', /duplicate/)
    }
  })

  it('rejects one edge with three incident faces', () => {
    const input: MeshInput = {
      position: { x: 0, y: 0, z: 0 },
      vertices: [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
        [1, 1, 1],
      ],
      faces: [
        { indices: [0, 1, 2] },
        { indices: [1, 0, 3] },
        { indices: [0, 1, 4] },
      ],
    }
    expectIssue(input, 'faces[2].indices[0]', 'invalid-topology', /at most 2/)
  })

  it('rejects a shared edge walked in the same direction twice', () => {
    const input: MeshInput = {
      position: { x: 0, y: 0, z: 0 },
      vertices: [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
      faces: [{ indices: [0, 1, 2] }, { indices: [0, 1, 3] }],
    }
    expectIssue(
      input,
      'faces[1].indices[0]',
      'invalid-topology',
      /same direction/,
    )
  })

  it('rejects a bow-tie vertex with disconnected fans', () => {
    const input: MeshInput = {
      position: { x: 0, y: 0, z: 0 },
      vertices: [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
        [-1, 0, 0],
        [0, -1, 0],
      ],
      faces: [{ indices: [0, 1, 2] }, { indices: [0, 3, 4] }],
    }
    expectIssue(input, 'vertices[0]', 'invalid-topology', /fan/)
  })

  it('allows disjoint islands with disjoint indices', () => {
    const input: MeshInput = {
      position: { x: 0, y: 0, z: 0 },
      vertices: [
        [0, 0, 0],
        [2, 0, 0],
        [2, 1, 0],
        [0, 1, 0],
        [5, 0, 0],
        [7, 0, 0],
        [7, 1, 0],
      ],
      faces: [{ indices: [0, 1, 2] }, { indices: [0, 2, 3] }, { indices: [4, 5, 6] }],
    }

    const result = buildGeneratedPart(input, { id: 'islands' })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected success')
    expect(result.part.mesh.vertices).toHaveLength(7)
    expect(result.part.mesh.faces).toHaveLength(3)
    expect(
      validateProjectDocument(createProject({ parts: [result.part] })),
    ).toEqual([])
  })

  it('rejects unused vertices', () => {
    const input = panelInput()
    input.vertices.push([9, 9, 9])
    expectIssue(input, 'vertices[4]', 'invalid-topology', /not referenced|unused/)
  })

  it('suffixes element ids deterministically on occupied collisions', () => {
    const occupied = new Set(['panel-v0', 'other-v1'])
    const first = buildGeneratedPart(panelInput(), {
      id: 'panel',
      occupiedIds: occupied,
    })
    const second = buildGeneratedPart(panelInput(), {
      id: 'panel',
      occupiedIds: occupied,
    })
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) throw new Error('expected success')
    expect(first.part.mesh.vertices.map((v) => v.id)).toEqual([
      'panel-1-v0',
      'panel-1-v1',
      'panel-1-v2',
      'panel-1-v3',
    ])
    expect(first.part.mesh.faces.map((f) => f.id)).toEqual([
      'panel-1-f0',
      'panel-1-f1',
    ])
    expect(first.part.mesh.faces[1].vertexIds[0]).toBe('panel-1-v0')
    expect(second.part).toEqual(first.part)
    // Caller-owned occupied set is not mutated.
    expect([...occupied]).toEqual(['panel-v0', 'other-v1'])
  })

  it('rejects an occupied part id', () => {
    const result = buildGeneratedPart(panelInput(), {
      id: 'panel',
      occupiedIds: ['panel'],
    })
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected failure')
    expect(result.issues[0].path).toBe('id')
    expect(result.issues[0].reason).toBe('invalid-mesh')
    expect(result.issues[0].message).toMatch(/already in use/)
  })

  it('copies input so later mutation cannot change the part', () => {
    const input = panelInput()
    const result = buildGeneratedPart(input, { id: 'panel' })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected success')

    input.vertices[0][0] = 999
    input.faces[0].indices[0] = 3
    input.faces[0].baseColor = [1, 2, 3, 4]
    ;(input.baseColor as unknown as number[])[0] = 7
    input.position.x = 999

    expect(result.part.mesh.vertices[0].position).toEqual({ x: 0, y: 0, z: 0 })
    expect(result.part.mesh.faces[0].vertexIds[0]).toBe('panel-v0')
    expect(result.part.mesh.faces[0].baseColor).toEqual([...SLATE])
    expect(result.part.position).toEqual({ x: 0, y: 0, z: 0 })
    expect(result.part.mesh.vertices[0].position).not.toBe(input.position)
  })

  it('applies defaults, face colour override, smooth flag and parent', () => {
    const input: MeshInput = {
      position: { x: 1, y: 2, z: 3 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 2, y: 1, z: 1 },
      vertices: panelInput().vertices,
      faces: [
        { indices: [0, 1, 2], baseColor: [255, 0, 0, 255], smoothShading: true },
        { indices: [0, 2, 3], smoothShading: false },
      ],
    }
    const result = buildGeneratedPart(input, {
      id: 'panel',
      parentGroupId: 'group-a',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected success')
    expect(result.part.name).toBe('Mesh')
    expect(result.part.parentGroupId).toBe('group-a')
    expect(result.part.position).toEqual({ x: 1, y: 2, z: 3 })
    expect(result.part.scale).toEqual({ x: 2, y: 1, z: 1 })
    expect(result.part.mesh.faces[0].baseColor).toEqual([255, 0, 0, 255])
    expect(result.part.mesh.faces[0].smoothShading).toBe(true)
    expect(result.part.mesh.faces[1].baseColor).toEqual([
      ...DEFAULT_PRIMITIVE_BASE_COLOR,
    ])
    expect('smoothShading' in result.part.mesh.faces[1]).toBe(false)
    expect(
      validateProjectDocument(
        createProject({
          groups: [
            {
              id: 'group-a',
              name: 'Group',
              parentGroupId: null,
              position: { x: 0, y: 0, z: 0 },
              rotation: { x: 0, y: 0, z: 0, w: 1 },
              scale: { x: 1, y: 1, z: 1 },
              pivot: { x: 0, y: 0, z: 0 },
            },
          ],
          parts: [result.part],
        }),
      ),
    ).toEqual([])
  })

  it('validates finite triples, ranges, indices, corners and colours', () => {
    const cases: Array<{
      mutate: (input: MeshInput) => void
      path: string
      reason: GeneratedMeshIssue['reason']
    }> = [
      { mutate: (i) => { i.vertices[0][1] = Number.NaN }, path: 'vertices[0][1]', reason: 'invalid-mesh' },
      { mutate: (i) => { i.vertices[0][0] = 1_000_001 }, path: 'vertices[0][0]', reason: 'invalid-mesh' },
      { mutate: (i) => { i.vertices[0][0] = Number.POSITIVE_INFINITY }, path: 'vertices[0][0]', reason: 'invalid-mesh' },
      { mutate: (i) => { i.faces[0].indices[1] = 1.5 }, path: 'faces[0].indices[1]', reason: 'invalid-mesh' },
      { mutate: (i) => { i.faces[0].indices[1] = -1 }, path: 'faces[0].indices[1]', reason: 'invalid-mesh' },
      { mutate: (i) => { i.faces[0].indices = [0, 1, 2, 3] }, path: 'faces[0].indices', reason: 'invalid-mesh' },
      { mutate: (i) => { i.faces[0].indices[1] = 0 }, path: 'faces[0].indices[1]', reason: 'invalid-topology' },
      { mutate: (i) => { i.faces[0].baseColor = [256, 0, 0, 255] }, path: 'faces[0].baseColor[0]', reason: 'invalid-mesh' },
      { mutate: (i) => { i.baseColor = [0, 0, 0] as unknown as MeshInput['baseColor'] }, path: 'baseColor', reason: 'invalid-mesh' },
      { mutate: (i) => { i.scale = { x: 0, y: 1, z: 1 } }, path: 'scale.x', reason: 'invalid-mesh' },
      { mutate: (i) => { i.rotation = { x: 0, y: 0, z: 0, w: 0 } }, path: 'rotation', reason: 'invalid-mesh' },
      { mutate: (i) => { delete (i as Partial<MeshInput>).position }, path: 'position', reason: 'invalid-mesh' },
      { mutate: (i) => { i.name = '  ' }, path: 'name', reason: 'invalid-mesh' },
      { mutate: (i) => { i.faces[0].smoothShading = 'yes' as unknown as boolean }, path: 'faces[0].smoothShading', reason: 'invalid-mesh' },
    ]
    for (const { mutate, path, reason } of cases) {
      const input = panelInput()
      mutate(input)
      expectIssue(input, path, reason)
    }
    expectIssue(null, 'mesh', 'invalid-mesh')
    expectIssue({ position: { x: 0, y: 0, z: 0 } }, 'vertices', 'invalid-mesh')
    const noFaces = panelInput()
    noFaces.faces = []
    expectIssue(noFaces, 'faces', 'invalid-mesh')
  })

  it('rejects degenerate triangles and zero-length edges', () => {
    const collinear: MeshInput = {
      position: { x: 0, y: 0, z: 0 },
      vertices: [
        [0, 0, 0],
        [1, 0, 0],
        [2, 0, 0],
      ],
      faces: [{ indices: [0, 1, 2] }],
    }
    expectIssue(collinear, 'faces[0].indices', 'invalid-topology', /degenerate/)

    const coincident: MeshInput = {
      position: { x: 0, y: 0, z: 0 },
      vertices: [
        [0, 0, 0],
        [0, 0, 0],
        [0, 1, 0],
      ],
      faces: [{ indices: [0, 1, 2] }],
    }
    expectIssue(coincident, 'faces[0].indices', 'invalid-topology', /zero-length/)
  })

  it('preflights B counts before element validation or allocation', () => {
    // Over-budget vertices win over non-finite vertex data (count first).
    const manyVertices: MeshInput = {
      position: { x: 0, y: 0, z: 0 },
      vertices: Array.from({ length: MAX_GENERATED_MESH_VERTICES + 1 }, () => [
        Number.NaN,
        0,
        0,
      ] as [number, number, number]),
      faces: [{ indices: [0, 1, 2] }],
    }
    expectIssue(manyVertices, 'vertices', 'expansion-budget-exceeded')

    const manyFaces = panelInput()
    manyFaces.faces = Array.from(
      { length: MAX_GENERATED_MESH_FACES + 1 },
      () => ({ indices: [0, 1, 2] }),
    )
    expectIssue(manyFaces, 'faces', 'expansion-budget-exceeded')

    // Corners are charged from the raw index lists before face shape checks:
    // 4,096 faces would fit, but one oversized index list blows 16,384.
    const manyCorners = panelInput()
    manyCorners.faces = Array.from(
      { length: MAX_GENERATED_MESH_FACES },
      () => ({ indices: [0, 1, 2] }),
    )
    manyCorners.faces[0] = {
      indices: Array.from({ length: MAX_GENERATED_MESH_CORNERS }, () => 0),
    }
    expectIssue(manyCorners, 'faces', 'expansion-budget-exceeded')

    expect(countGeneratedMeshInput(panelInput())).toEqual({
      vertices: 4,
      faces: 2,
      corners: 6,
    })
    expect(countGeneratedMeshInput(null)).toBeNull()
    expect(countGeneratedMeshInput({ vertices: [] })).toBeNull()
  })

  it('builds a mesh without a part through buildGeneratedMesh', () => {
    const ok = buildGeneratedMesh(panelInput(), { idPrefix: 'panel' })
    expect(ok.ok).toBe(true)
    if (!ok.ok) throw new Error('expected success')
    expect(ok.mesh.vertices.map((v) => v.id)).toEqual([
      'panel-v0',
      'panel-v1',
      'panel-v2',
      'panel-v3',
    ])
    expect('part' in ok).toBe(false)

    const badResult = buildGeneratedMesh(
      { ...panelInput(), faces: [{ indices: [0, 1, 42] }] },
      { idPrefix: 'panel' },
    )
    expect(badResult.ok).toBe(false)
    expect('mesh' in badResult).toBe(false)
  })
})
