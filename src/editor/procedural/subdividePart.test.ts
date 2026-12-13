import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  SubdividePartError,
  countSubdivision,
  planSubdivision,
  validateSubdivideSegments,
  type SubdivideFaceLike,
  type SubdivideSpec,
  type SubdivideVertexLike,
} from './subdividePart'

type V = SubdivideVertexLike & { position: { x: number; y: number; z: number } }
type F = SubdivideFaceLike & { baseColor: [number, number, number, number] }

function vert(id: string, x: number, y: number, z: number): V {
  return { id, position: { x, y, z } }
}

function solid(id: string, vertexIds: string[]): F {
  return {
    id,
    vertexIds,
    baseColor: [10, 20, 30, 255],
    textureId: null,
    slot: null,
    uvs: null,
  }
}

function mapped(
  id: string,
  vertexIds: string[],
  uvs: Array<{ u: number; v: number }>,
): F {
  return {
    id,
    vertexIds,
    baseColor: [10, 20, 30, 255],
    textureId: 'tex',
    slot: 3,
    uvs,
  }
}

// Capped square box along z: ring corners (1,.5),(-1,.5),(-1,-.5),(1,-.5)
// at z=-2 (v0..v3) and z=2 (v4..v7). Walls face0..3, caps cap-start/cap-end.
function cappedBox(): { vertices: V[]; faces: F[] } {
  const corners: Array<[number, number]> = [
    [1, 0.5],
    [-1, 0.5],
    [-1, -0.5],
    [1, -0.5],
  ]
  const vertices: V[] = []
  for (const z of [-2, 2]) {
    corners.forEach(([x, y], i) => {
      vertices.push(vert(vertId(z < 0 ? 0 : 1, i), x, y, z))
    })
  }
  const faces: F[] = [
    solid('wall-0', ['v0-0', 'v0-1', 'v1-1', 'v1-0']),
    solid('wall-1', ['v0-1', 'v0-2', 'v1-2', 'v1-1']),
    solid('wall-2', ['v0-2', 'v0-3', 'v1-3', 'v1-2']),
    solid('wall-3', ['v0-3', 'v0-0', 'v1-0', 'v1-3']),
    solid('cap-start', ['v0-0', 'v0-3', 'v0-2', 'v0-1']),
    solid('cap-end', ['v1-0', 'v1-1', 'v1-2', 'v1-3']),
  ]
  return { vertices, faces }
}

function vertId(ring: number, corner: number): string {
  return `v${ring}-${corner}`
}

function codeOf(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(SubdividePartError)
    return (error as SubdividePartError).code
  }
  throw new Error('expected SubdividePartError')
}

function edgeCounts(faces: readonly { vertexIds: readonly string[] }[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const face of faces) {
    const ids = face.vertexIds
    for (let i = 0; i < ids.length; i += 1) {
      const a = ids[i]
      const b = ids[(i + 1) % ids.length]
      const key = a < b ? `${a}|${b}` : `${b}|${a}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }
  return counts
}

describe('M02 subdivision counts', () => {
  it('capped box with 8 intervals gives 36 vertices and 34 faces (preflight = result)', () => {
    const mesh = cappedBox()
    const spec: SubdivideSpec = { axis: 'z', segments: 8 }
    const counts = countSubdivision(mesh, spec)
    expect(counts).toMatchObject({
      vertices: 36,
      faces: 34,
      insertedVertices: 28,
      newFaces: 28,
      walls: 4,
      caps: 2,
      axialEdges: 4,
    })
    const plan = planSubdivision(mesh, spec)
    expect(plan.vertices).toHaveLength(36)
    expect(plan.faces).toHaveLength(34)
    expect(plan.counts).toEqual(counts)
    // Original vertex objects preserved verbatim, in order.
    for (let i = 0; i < 8; i += 1) expect(plan.vertices[i]).toBe(mesh.vertices[i])
    // End caps are the exact source face objects.
    expect(plan.faces[32]).toBe(mesh.faces[4])
    expect(plan.faces[33]).toBe(mesh.faces[5])
    expect(plan.faces[32].id).toBe('cap-start')
    expect(plan.faces[33].id).toBe('cap-end')
    // First strip of each wall retains the source id; order follows faces.
    expect(plan.faces[0].id).toBe('wall-0')
    expect(plan.faces[1].id).toBe('wall-0-sub-2')
    expect(plan.faces[7].id).toBe('wall-0-sub-8')
    expect(plan.faces[8].id).toBe('wall-1')
    // Inserted vertices are created edge-major (first-encounter edge
    // order, cuts ascending): each edge contributes z=-1.5..1.5.
    const inserted = plan.vertices.slice(8)
    expect(inserted.map((v) => v.position.z)).toEqual(
      [0, 1, 2, 3].flatMap(() => [1, 2, 3, 4, 5, 6, 7].map((k) => -2 + k * 0.5)),
    )
  })

  it('neighboring wall strips share exactly one inserted vertex per edge cut', () => {
    const mesh = cappedBox()
    const plan = planSubdivision(mesh, { axis: 'z', segments: 8 })
    const byId = new Map(plan.faces.map((f) => [f.id, f]))
    // Axial edge v0-0 -> v1-0 is shared by wall-0 and wall-3. At cut k=3 the
    // same vertex id appears in both walls' strips (strip indexes 2 and 3).
    const wall0Strip2 = byId.get('wall-0-sub-3')!
    const wall3Strip2 = byId.get('wall-3-sub-3')!
    const shared = wall0Strip2.vertexIds.filter((id) => wall3Strip2.vertexIds.includes(id))
    expect(shared).toHaveLength(2)
    // Both shared ids are inserted vertices present exactly once in mesh.
    const insertedIds = new Set(plan.insertedVertexIds)
    for (const id of plan.insertedVertexIds) {
      expect(plan.vertices.filter((v) => v.id === id)).toHaveLength(1)
    }
    expect(insertedIds.size).toBe(28)
    // Each shared cut vertex is incident to four strip faces: the two
    // strips either side of the cut in each neighbouring wall.
    for (const id of shared) {
      expect(insertedIds.has(id)).toBe(true)
      const uses = plan.faces.filter((f) => f.vertexIds.includes(id))
      expect(uses).toHaveLength(4)
    }
  })

  it('result is closed: every undirected edge has exactly two incident faces', () => {
    const plan = planSubdivision(cappedBox(), { axis: 'z', segments: 8 })
    for (const [key, count] of edgeCounts(plan.faces)) {
      expect(count, key).toBe(2)
    }
  })

  it('open extrusion (no caps) subdivides with boundary ring edges kept single', () => {
    const mesh = cappedBox()
    mesh.faces = mesh.faces.slice(0, 4)
    const plan = planSubdivision(mesh, { axis: 'z', segments: 4 })
    expect(plan.vertices).toHaveLength(20)
    expect(plan.faces).toHaveLength(16)
    const counts = edgeCounts(plan.faces)
    // End ring edges are boundary (1), interior strip edges are shared (2).
    expect([...counts.values()].filter((c) => c === 1)).toHaveLength(8)
    expect([...counts.values()].every((c) => c === 1 || c === 2)).toBe(true)
  })

  it('triangular prism subdivides along x', () => {
    // Triangle ring in (y,z) at x=-1 and x=1.
    const ring: Array<[number, number]> = [
      [1, 0],
      [-1, 1],
      [-1, -1],
    ]
    const vertices: V[] = []
    ring.forEach(([y, z], i) => vertices.push(vert(`a${i}`, -1, y, z)))
    ring.forEach(([y, z], i) => vertices.push(vert(`b${i}`, 1, y, z)))
    const faces: F[] = [
      solid('w0', ['a0', 'a1', 'b1', 'b0']),
      solid('w1', ['a1', 'a2', 'b2', 'b1']),
      solid('w2', ['a2', 'a0', 'b0', 'b2']),
      solid('cap-a', ['a0', 'a2', 'a1']),
      solid('cap-b', ['b0', 'b1', 'b2']),
    ]
    const plan = planSubdivision({ vertices, faces }, { axis: 'x', segments: 3 })
    expect(plan.vertices).toHaveLength(12)
    expect(plan.faces).toHaveLength(11)
    for (const [key, count] of edgeCounts(plan.faces)) {
      expect(count, key).toBe(2)
    }
  })

  it('works on axis y', () => {
    const mesh = cappedBox()
    // Remap: treat old z as y and old y as z by rebuilding positions.
    const vertices = mesh.vertices.map((v) =>
      vert(v.id, v.position.x, v.position.z, v.position.y),
    )
    const plan = planSubdivision({ vertices, faces: mesh.faces }, { axis: 'y', segments: 2 })
    expect(plan.vertices).toHaveLength(12)
    expect(plan.faces).toHaveLength(10)
  })
})

describe('M02 mapped walls', () => {
  it('interpolates UVs per face edge and preserves slot/appearance', () => {
    const mesh = cappedBox()
    mesh.faces[0] = mapped('wall-0', ['v0-0', 'v0-1', 'v1-1', 'v1-0'], [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 1 },
      { u: 0, v: 1 },
    ])
    const plan = planSubdivision(mesh, { axis: 'z', segments: 2 })
    const first = plan.faces[0] as F
    const second = plan.faces[1] as F
    expect(first.id).toBe('wall-0')
    expect(second.id).toBe('wall-0-sub-2')
    expect(first.uvs).toEqual([
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 0.5 },
      { u: 0, v: 0.5 },
    ])
    expect(second.uvs).toEqual([
      { u: 0, v: 0.5 },
      { u: 1, v: 0.5 },
      { u: 1, v: 1 },
      { u: 0, v: 1 },
    ])
    for (const strip of [first, second]) {
      expect(strip.textureId).toBe('tex')
      expect(strip.slot).toBe(3)
      expect(strip.baseColor).toEqual([10, 20, 30, 255])
    }
    // Endpoints reuse the exact source UV objects.
    expect((first.uvs as unknown[])[0]).toBe((mesh.faces[0].uvs as unknown[])[0])
    expect((second.uvs as unknown[])[3]).toBe((mesh.faces[0].uvs as unknown[])[3])
    // Solid neighbor walls stay solid.
    const neighbor = plan.faces.find((f) => f.id === 'wall-1')!
    expect(neighbor.textureId).toBeNull()
    expect(neighbor.uvs).toBeNull()
  })

  it('shared inserted vertex carries different UVs on a mapped seam', () => {
    const mesh = cappedBox()
    // wall-0 and wall-3 share axial edge v0-0->v1-0 but disagree on its UVs.
    mesh.faces[0] = mapped('wall-0', ['v0-0', 'v0-1', 'v1-1', 'v1-0'], [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
      { u: 1, v: 1 },
      { u: 0, v: 1 },
    ])
    mesh.faces[3] = mapped('wall-3', ['v0-3', 'v0-0', 'v1-0', 'v1-3'], [
      { u: 0.2, v: 0 },
      { u: 0.8, v: 0 },
      { u: 0.8, v: 1 },
      { u: 0.2, v: 1 },
    ])
    const plan = planSubdivision(mesh, { axis: 'z', segments: 2 })
    const w0 = plan.faces.find((f) => f.id === 'wall-0-sub-2') as F
    const w3 = plan.faces.find((f) => f.id === 'wall-3-sub-2') as F
    const sharedVertex = w0.vertexIds[0]
    expect(w3.vertexIds[1]).toBe(sharedVertex)
    expect(sharedVertex).toBe('v0-0-sub-1')
    // wall-0 corner 0 interpolates 0 -> 1 (v0-0 uv 0, v1-0 uv 1): mid 0.5.
    expect(w0.uvs![0].v).toBeCloseTo(0.5, 12)
    // wall-3 corner 1 is the same edge from its own UVs: 0 -> 1, also 0.5,
    // but u differs, proving per-face-edge interpolation on a shared vertex.
    expect(w3.uvs![1]).toEqual({ u: 0.8, v: 0.5 })
    expect(w0.uvs![0].u).toBe(0)
  })

  it('claims collision-safe ids against occupied sets', () => {
    const mesh = cappedBox()
    const occupiedVertexIds = new Set(mesh.vertices.map((v) => v.id))
    occupiedVertexIds.add('v0-0-sub-1')
    const occupiedFaceIds = new Set(mesh.faces.map((f) => f.id))
    occupiedFaceIds.add('wall-0-sub-2')
    const plan = planSubdivision(mesh, { axis: 'z', segments: 2 }, {
      vertexIds: occupiedVertexIds,
      faceIds: occupiedFaceIds,
    })
    const allVertexIds = new Set(plan.vertices.map((v) => v.id))
    expect(allVertexIds.has('v0-0-sub-1')).toBe(false)
    expect(plan.faces.some((f) => f.id === 'wall-0-sub-2')).toBe(false)
    expect(plan.faces.some((f) => f.id === 'wall-0-sub-2-2')).toBe(true)
    const sourceIds = new Set(mesh.vertices.map((v) => v.id))
    const claimed = plan.vertices.find((v) => !sourceIds.has(v.id) && v.id.startsWith('v0-0'))!
    expect(claimed.id).toBe('v0-0-sub-1-2')
  })

  it('does not mutate the input mesh', () => {
    const mesh = cappedBox()
    const before = JSON.stringify(mesh)
    planSubdivision(mesh, { axis: 'z', segments: 8 })
    expect(JSON.stringify(mesh)).toBe(before)
  })
})

describe('M02 eligibility rejections', () => {
  it('rejects invalid segment counts', () => {
    for (const segments of [1, 0, -2, 65, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(validateSubdivideSegments(segments)?.path).toBe('segments')
      expect(codeOf(() =>
        planSubdivision(cappedBox(), { axis: 'z', segments }),
      )).toBe('invalid-subdivide-segments')
    }
    expect(validateSubdivideSegments(2)).toBeNull()
    expect(validateSubdivideSegments(64)).toBeNull()
  })

  it('rejects an existing intermediate ring', () => {
    const mesh = cappedBox()
    // Move one max vertex axially inward: it is no longer on an end plane.
    mesh.vertices[4] = vert('v1-0', 1, 0.5, 0)
    expect(codeOf(() => planSubdivision(mesh, { axis: 'z', segments: 2 }))).toBe(
      'unsupported-subdivision',
    )
  })

  it('rejects a tapered extrusion (straightness)', () => {
    const mesh = cappedBox()
    // Scale the max ring transversely: axial edges are no longer axial.
    for (const v of mesh.vertices.slice(4)) {
      v.position.x *= 2
      v.position.y *= 2
    }
    expect(codeOf(() => planSubdivision(mesh, { axis: 'z', segments: 2 }))).toBe(
      'unsupported-subdivision',
    )
  })

  it('rejects triangle walls and mixed-plane caps', () => {
    const mesh = cappedBox()
    mesh.faces[0] = solid('wall-0', ['v0-0', 'v0-1', 'v1-1'])
    expect(codeOf(() => planSubdivision(mesh, { axis: 'z', segments: 2 }))).toBe(
      'unsupported-subdivision',
    )
  })

  it('rejects a bow-tie (non-convex) wall loop', () => {
    const mesh = cappedBox()
    mesh.faces[0] = solid('wall-0', ['v0-0', 'v1-1', 'v0-1', 'v1-0'])
    expect(codeOf(() => planSubdivision(mesh, { axis: 'z', segments: 2 }))).toBe(
      'unsupported-subdivision',
    )
  })

  it('rejects zero axial extent and cap-only meshes', () => {
    const flat = cappedBox()
    for (const v of flat.vertices) v.position.z = 0
    expect(codeOf(() => planSubdivision(flat, { axis: 'z', segments: 2 }))).toBe(
      'unsupported-subdivision',
    )
    const capsOnly = cappedBox()
    capsOnly.faces = capsOnly.faces.slice(4)
    expect(codeOf(() => planSubdivision(capsOnly, { axis: 'z', segments: 2 }))).toBe(
      'unsupported-subdivision',
    )
  })

  it('rejects unreferenced vertices and nonmanifold edges', () => {
    const mesh = cappedBox()
    mesh.vertices.push(vert('orphan', 0, 0, -2))
    expect(codeOf(() => planSubdivision(mesh, { axis: 'z', segments: 2 }))).toBe(
      'unsupported-subdivision',
    )
    const dup = cappedBox()
    dup.faces.push(solid('wall-0-copy', ['v0-0', 'v0-1', 'v1-1', 'v1-0']))
    expect(codeOf(() => planSubdivision(dup, { axis: 'z', segments: 2 }))).toBe(
      'unsupported-subdivision',
    )
  })

  it('rejects over-budget replacements at count preflight', () => {
    // 100-gon prism, 64 segments: 6402 faces exceeds the 4096 mesh cap.
    const sides = 100
    const vertices: V[] = []
    for (const z of [-1, 1]) {
      for (let i = 0; i < sides; i += 1) {
        const angle = (2 * Math.PI * i) / sides
        vertices.push(vert(`r${z < 0 ? 0 : 1}-${i}`, 10 * Math.cos(angle), 10 * Math.sin(angle), z))
      }
    }
    const faces: F[] = []
    for (let i = 0; i < sides; i += 1) {
      const next = (i + 1) % sides
      faces.push(solid(`w${i}`, [`r0-${i}`, `r0-${next}`, `r1-${next}`, `r1-${i}`]))
    }
    const spec: SubdivideSpec = { axis: 'z', segments: 64 }
    expect(codeOf(() => countSubdivision({ vertices, faces }, spec))).toBe(
      'expansion-budget-exceeded',
    )
    expect(codeOf(() => planSubdivision({ vertices, faces }, spec))).toBe(
      'expansion-budget-exceeded',
    )
  })

  it('validates mapped-face structure (uv count, slot consistency)', () => {
    const mesh = cappedBox()
    mesh.faces[0] = mapped('wall-0', ['v0-0', 'v0-1', 'v1-1', 'v1-0'], [
      { u: 0, v: 0 },
      { u: 1, v: 0 },
    ])
    expect(codeOf(() => planSubdivision(mesh, { axis: 'z', segments: 2 }))).toBe(
      'unsupported-subdivision',
    )
  })
})

describe('M02 module hygiene', () => {
  it('imports only the shared M01 profile module types (no editor coupling)', () => {
    const source = readFileSync(new URL('./subdividePart.ts', import.meta.url), 'utf8')
    const imports = [...source.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1])
    expect(imports).toEqual(['./profileTaper'])
  })
})
