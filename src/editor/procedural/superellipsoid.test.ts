import { describe, expect, it } from 'vitest'
import { createProject, validateProjectDocument, type Mesh, type Vec3 } from '../document'
import { buildMeshAdjacency } from '../meshAdjacency'
import {
  MAX_SUPERELLIPSOID_EXPONENT as DECL_MAX_EXPONENT,
  MAX_SUPERELLIPSOID_RINGS as DECL_MAX_RINGS,
  MAX_SUPERELLIPSOID_SEGMENTS as DECL_MAX_SEGMENTS,
  MIN_SUPERELLIPSOID_EXPONENT as DECL_MIN_EXPONENT,
  MIN_SUPERELLIPSOID_RINGS as DECL_MIN_RINGS,
  MIN_SUPERELLIPSOID_SEGMENTS as DECL_MIN_SEGMENTS,
} from '../../scripting/editBatchDeclarations'
import {
  MAX_SUPERELLIPSOID_EXPONENT,
  MAX_SUPERELLIPSOID_RINGS,
  MAX_SUPERELLIPSOID_SEGMENTS,
  MIN_SUPERELLIPSOID_EXPONENT,
  MIN_SUPERELLIPSOID_RINGS,
  MIN_SUPERELLIPSOID_SEGMENTS,
  buildSuperellipsoidIndexedMesh,
  countSuperellipsoidGeometry,
  createSuperellipsoidPart,
  normalizeSuperellipsoidSpec,
  signedPower,
  type SuperellipsoidInput,
} from './superellipsoid'

const EPS = 1e-9

function spec(over: Partial<SuperellipsoidInput> = {}) {
  return normalizeSuperellipsoidSpec({
    width: 4,
    height: 2,
    depth: 6,
    segments: 8,
    rings: 4,
    ...over,
  })
}

function posById(mesh: Mesh, id: string): Vec3 {
  const vertex = mesh.vertices.find((candidate) => candidate.id === id)
  if (!vertex) throw new Error(`missing vertex ${id}`)
  return vertex.position
}

function signedVolume(mesh: Mesh): number {
  let volume = 0
  for (const face of mesh.faces) {
    const pts = face.vertexIds.map((id) => posById(mesh, id))
    for (let i = 1; i < pts.length - 1; i += 1) {
      const cx = pts[i].y * pts[i + 1].z - pts[i].z * pts[i + 1].y
      const cy = pts[i].z * pts[i + 1].x - pts[i].x * pts[i + 1].z
      const cz = pts[i].x * pts[i + 1].y - pts[i].y * pts[i + 1].x
      volume += (pts[0].x * cx + pts[0].y * cy + pts[0].z * cz) / 6
    }
  }
  return volume
}

/** Newell normal of one native face. */
function faceNormal(mesh: Mesh, faceId: string): Vec3 {
  const face = mesh.faces.find((candidate) => candidate.id === faceId)
  if (!face) throw new Error(`missing face ${faceId}`)
  const pts = face.vertexIds.map((id) => posById(mesh, id))
  const normal = { x: 0, y: 0, z: 0 }
  for (let i = 0; i < pts.length; i += 1) {
    const a = pts[i]
    const b = pts[(i + 1) % pts.length]
    normal.x += (a.y - b.y) * (a.z + b.z)
    normal.y += (a.z - b.z) * (a.x + b.x)
    normal.z += (a.x - b.x) * (a.y + b.y)
  }
  return normal
}

function faceCentroid(mesh: Mesh, faceId: string): Vec3 {
  const face = mesh.faces.find((candidate) => candidate.id === faceId)
  if (!face) throw new Error(`missing face ${faceId}`)
  const pts = face.vertexIds.map((id) => posById(mesh, id))
  return {
    x: pts.reduce((sum, p) => sum + p.x, 0) / pts.length,
    y: pts.reduce((sum, p) => sum + p.y, 0) / pts.length,
    z: pts.reduce((sum, p) => sum + p.z, 0) / pts.length,
  }
}

describe('superellipsoid normalization + counts', () => {
  it('resolves exponent defaults to 1 and keeps explicit exponents', () => {
    expect(spec()).toMatchObject({ latitudeExponent: 1, longitudeExponent: 1 })
    expect(spec({ latitudeExponent: 0.5, longitudeExponent: 2 })).toMatchObject({
      latitudeExponent: 0.5,
      longitudeExponent: 2,
    })
  })

  it('rejects invalid dimensions, exponents and resolutions naming the field', () => {
    const bad: Array<[Partial<SuperellipsoidInput>, string]> = [
      [{ width: 0 }, 'width'],
      [{ width: -1 }, 'width'],
      [{ width: Number.NaN }, 'width'],
      [{ height: Number.POSITIVE_INFINITY }, 'height'],
      [{ depth: 0 }, 'depth'],
      [{ latitudeExponent: 0.24 }, 'latitudeExponent'],
      [{ latitudeExponent: 4.01 }, 'latitudeExponent'],
      [{ longitudeExponent: Number.NaN }, 'longitudeExponent'],
      [{ segments: 2 }, 'segments'],
      [{ segments: 33 }, 'segments'],
      [{ segments: 2.5 }, 'segments'],
      [{ rings: 1 }, 'rings'],
      [{ rings: 65 }, 'rings'],
      [{ rings: 3.5 }, 'rings'],
    ]
    for (const [over, field] of bad) {
      expect(() => spec(over), JSON.stringify(over)).toThrow(new RegExp(field))
    }
    // Boundary-valid extremes.
    expect(() =>
      spec({
        latitudeExponent: MIN_SUPERELLIPSOID_EXPONENT,
        longitudeExponent: MAX_SUPERELLIPSOID_EXPONENT,
        segments: MIN_SUPERELLIPSOID_SEGMENTS,
        rings: MIN_SUPERELLIPSOID_RINGS,
      }),
    ).not.toThrow()
    expect(() =>
      spec({
        segments: MAX_SUPERELLIPSOID_SEGMENTS,
        rings: MAX_SUPERELLIPSOID_RINGS,
      }),
    ).not.toThrow()
  })

  it('declaration caps mirror builder caps', () => {
    expect(DECL_MIN_EXPONENT).toBe(MIN_SUPERELLIPSOID_EXPONENT)
    expect(DECL_MAX_EXPONENT).toBe(MAX_SUPERELLIPSOID_EXPONENT)
    expect(DECL_MIN_SEGMENTS).toBe(MIN_SUPERELLIPSOID_SEGMENTS)
    expect(DECL_MAX_SEGMENTS).toBe(MAX_SUPERELLIPSOID_SEGMENTS)
    expect(DECL_MIN_RINGS).toBe(MIN_SUPERELLIPSOID_RINGS)
    expect(DECL_MAX_RINGS).toBe(MAX_SUPERELLIPSOID_RINGS)
  })

  it('counts are exact arithmetic and match the built mesh at min/max/default', () => {
    for (const input of [
      { segments: 3, rings: 2 },
      { segments: 8, rings: 4 },
      { segments: 32, rings: 64 },
    ]) {
      const normalized = spec(input)
      const counts = countSuperellipsoidGeometry(normalized)
      expect(counts.vertices).toBe(2 + (input.rings - 1) * input.segments)
      expect(counts.faces).toBe(input.rings * input.segments)
      expect(counts.corners).toBe(input.segments * (4 * input.rings - 2))
      const indexed = buildSuperellipsoidIndexedMesh(normalized)
      expect(indexed.vertices).toHaveLength(counts.vertices)
      expect(indexed.faces).toHaveLength(counts.faces)
      expect(indexed.faces.reduce((sum, face) => sum + face.indices.length, 0)).toBe(counts.corners)
    }
    expect(countSuperellipsoidGeometry({ segments: 32, rings: 64 })).toEqual({
      vertices: 2018,
      faces: 2048,
      corners: 8128,
    })
  })

  it('signedPower snaps near-axis trig and preserves sign', () => {
    expect(signedPower(1e-16, 0.25)).toBe(0)
    expect(signedPower(-0.5, 2)).toBe(-0.25)
    expect(signedPower(0.5, 0.5)).toBeCloseTo(Math.SQRT1_2, EPS)
  })
})

describe('superellipsoid geometry', () => {
  it('exponent 1 (default) yields a plain ellipsoid on the implicit surface', () => {
    const mesh = buildSuperellipsoidIndexedMesh(spec({ segments: 16, rings: 8 }))
    for (const [x, y, z] of mesh.vertices) {
      const value = (x / 2) ** 2 + (y / 1) ** 2 + (z / 3) ** 2
      expect(value).toBeCloseTo(1, 1e-9)
    }
    // Explicit 1s are identical to the defaults.
    const explicit = buildSuperellipsoidIndexedMesh(
      spec({ segments: 16, rings: 8, latitudeExponent: 1, longitudeExponent: 1 }),
    )
    expect(explicit).toEqual(mesh)
  })

  it('two shared poles, wrapped seam, no duplicated ring vertices', () => {
    const normalized = spec({ segments: 8, rings: 4 })
    const indexed = buildSuperellipsoidIndexedMesh(normalized)
    // Vertex 0 / last are the only axis vertices.
    expect(indexed.vertices[0]).toEqual([0, 1, 0])
    expect(indexed.vertices[indexed.vertices.length - 1]).toEqual([0, -1, 0])
    const axisVertices = indexed.vertices.filter(([x, , z]) => x === 0 && z === 0)
    expect(axisVertices).toHaveLength(2)
    // No duplicated seam ring: exactly the counted vertices, all distinct.
    expect(indexed.vertices).toHaveLength(2 + 3 * 8)
    const keys = new Set(indexed.vertices.map(([x, y, z]) => `${x},${y},${z}`))
    expect(keys.size).toBe(indexed.vertices.length)
    // Wrap faces connect the last longitude index back to the first by index.
    const ringStart = 1
    const wrapFaces = indexed.faces.filter(
      (face) => face.indices.includes(ringStart + 7) && face.indices.includes(ringStart + 0),
    )
    expect(wrapFaces.length).toBeGreaterThan(0)
  })

  it('pole incidence: each pole is walked by exactly `segments` fan faces', () => {
    const part = createSuperellipsoidPart({
      id: 'ball',
      position: { x: 0, y: 0, z: 0 },
      width: 2,
      height: 2,
      depth: 2,
      segments: 6,
      rings: 3,
    })
    expect(part.ok).toBe(true)
    if (!part.ok) return
    const mesh = part.part.mesh
    const topId = mesh.vertices[0].id
    const bottomId = mesh.vertices[mesh.vertices.length - 1].id
    expect(posById(mesh, topId)).toEqual({ x: 0, y: 1, z: 0 })
    expect(posById(mesh, bottomId)).toEqual({ x: 0, y: -1, z: 0 })
    const topFaces = mesh.faces.filter((face) => face.vertexIds.includes(topId))
    const bottomFaces = mesh.faces.filter((face) => face.vertexIds.includes(bottomId))
    expect(topFaces).toHaveLength(6)
    expect(bottomFaces).toHaveLength(6)
    for (const face of [...topFaces, ...bottomFaces]) expect(face.vertexIds).toHaveLength(3)
    // Adjacency agrees: pole vertices are connected fans, seam-free.
    const adjacency = buildMeshAdjacency(mesh)
    expect(adjacency.incidentFaceIdsByVertexId.get(topId)).toHaveLength(6)
    expect(adjacency.incidentFaceIdsByVertexId.get(bottomId)).toHaveLength(6)
    expect(adjacency.edges.length).toBeGreaterThan(0)
  })

  it('independent exponents: latitude squaring does not move the equator ring', () => {
    // rings=4 has an equator ring at phi=0 (ring index 2 of 1..3 -> start 17).
    const base = buildSuperellipsoidIndexedMesh(spec({ rings: 4, segments: 8 }))
    const latSquared = buildSuperellipsoidIndexedMesh(
      spec({ rings: 4, segments: 8, latitudeExponent: 0.5 }),
    )
    const equatorStart = 1 + 1 * 8 // first ring is at phi=-45; equator is second ring
    for (let j = 0; j < 8; j += 1) {
      expect(latSquared.vertices[equatorStart + j]).toEqual(base.vertices[equatorStart + j])
    }
    // The -45 degree ring rises toward the pole-equator midpoint squaring:
    // y/c = -sp(sin45, 0.5) = -2^-0.25 instead of -2^-0.5, and x/z grow too.
    const firstRingStart = 1
    expect(base.vertices[firstRingStart][1]).toBeCloseTo(-Math.SQRT1_2, EPS)
    expect(latSquared.vertices[firstRingStart][1]).toBeCloseTo(-(2 ** -0.25), EPS)
    expect(Math.abs(latSquared.vertices[firstRingStart + 2][0])).toBeGreaterThan(
      Math.abs(base.vertices[firstRingStart + 2][0]),
    )
  })

  it('independent exponents: longitude squaring fills the 45-degree corner at the equator', () => {
    const ellipse = buildSuperellipsoidIndexedMesh(spec({ rings: 4, segments: 8 }))
    const squared = buildSuperellipsoidIndexedMesh(
      spec({ rings: 4, segments: 8, longitudeExponent: 0.5 }),
    )
    const equatorStart = 1 + 1 * 8
    // j=1 is theta=45 degrees: x = a*sin^e, z = b*cos^e at the equator.
    expect(ellipse.vertices[equatorStart + 1][0]).toBeCloseTo(2 * Math.SQRT1_2, EPS)
    expect(squared.vertices[equatorStart + 1][0]).toBeCloseTo(2 * (2 ** -0.25), EPS)
    expect(squared.vertices[equatorStart + 1][2]).toBeCloseTo(3 * (2 ** -0.25), EPS)
    // Cardinal points stay on the axes extremes under either exponent.
    expect(squared.vertices[equatorStart + 2][0]).toBeCloseTo(2, EPS)
    expect(squared.vertices[equatorStart + 0][2]).toBeCloseTo(3, EPS)
    // Latitude exponent above 1 pinches the same corner inward.
    const pinched = buildSuperellipsoidIndexedMesh(
      spec({ rings: 4, segments: 8, longitudeExponent: 2 }),
    )
    expect(pinched.vertices[equatorStart + 1][0]).toBeCloseTo(2 * 0.5, EPS)
  })

  it('normals point outward and signed volume is positive (ellipsoid and squared)', () => {
    const cases: Array<{ over: Partial<SuperellipsoidInput>; checkNormals: boolean }> = [
      { over: {}, checkNormals: true },
      { over: { latitudeExponent: 0.5, longitudeExponent: 0.5 }, checkNormals: true },
      { over: { latitudeExponent: 0.5, longitudeExponent: 2 }, checkNormals: false },
      { over: { segments: 3, rings: 2 }, checkNormals: true },
    ]
    for (const { over, checkNormals } of cases) {
      const part = createSuperellipsoidPart({
        id: 'shape-under-test',
        position: { x: 0, y: 0, z: 0 },
        width: 4,
        height: 2,
        depth: 6,
        segments: 8,
        rings: 6,
        ...over,
      })
      expect(part.ok, JSON.stringify(over)).toBe(true)
      if (!part.ok) continue
      const mesh = part.part.mesh
      expect(signedVolume(mesh), JSON.stringify(over)).toBeGreaterThan(0)
      if (!checkNormals) continue
      for (const face of mesh.faces) {
        const normal = faceNormal(mesh, face.id)
        const centroid = faceCentroid(mesh, face.id)
        expect(
          normal.x * centroid.x + normal.y * centroid.y + normal.z * centroid.z,
          face.id,
        ).toBeGreaterThan(0)
      }
    }
  })

  it('bounds are exactly the explicit dimensions for cardinal sampling', () => {
    const indexed = buildSuperellipsoidIndexedMesh(
      spec({ segments: 8, rings: 4, latitudeExponent: 0.5, longitudeExponent: 0.5 }),
    )
    const xs = indexed.vertices.map(([x]) => x)
    const ys = indexed.vertices.map(([, y]) => y)
    const zs = indexed.vertices.map(([, , z]) => z)
    expect(Math.max(...xs)).toBeCloseTo(2, EPS)
    expect(Math.min(...xs)).toBeCloseTo(-2, EPS)
    expect(Math.max(...ys)).toBeCloseTo(1, EPS)
    expect(Math.min(...ys)).toBeCloseTo(-1, EPS)
    expect(Math.max(...zs)).toBeCloseTo(3, EPS)
    expect(Math.min(...zs)).toBeCloseTo(-3, EPS)
  })

  it('smoothShading flags: default flat (omitted), true tags every face', () => {
    const flat = buildSuperellipsoidIndexedMesh(spec())
    for (const face of flat.faces) expect(face.smoothShading).toBeUndefined()
    const smooth = buildSuperellipsoidIndexedMesh(spec(), { smoothShading: true })
    for (const face of smooth.faces) expect(face.smoothShading).toBe(true)
  })
})

describe('createSuperellipsoidPart', () => {
  it('builds a valid native part with deterministic element ids', () => {
    const result = createSuperellipsoidPart({
      id: 'squircle',
      name: 'Squircle',
      position: { x: 1, y: 2, z: 3 },
      width: 2,
      height: 2,
      depth: 2,
      latitudeExponent: 0.5,
      segments: 8,
      rings: 4,
      smoothShading: true,
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const part = result.part
    expect(part.id).toBe('squircle')
    expect(part.name).toBe('Squircle')
    expect(part.position).toEqual({ x: 1, y: 2, z: 3 })
    expect(part.mesh.vertices[0].id).toBe('squircle-v0')
    expect(part.mesh.faces[0].id).toBe('squircle-f0')
    expect(part.mesh.faces.every((face) => face.smoothShading === true)).toBe(true)
    expect(validateProjectDocument(createProject({ parts: [part] }))).toEqual([])
  })

  it('defaults name and rejects beyond the generated-mesh coordinate cap without a part', () => {
    const ok = createSuperellipsoidPart({
      id: 'plain',
      position: { x: 0, y: 0, z: 0 },
      width: 2,
      height: 2,
      depth: 2,
      segments: 4,
      rings: 2,
    })
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.part.name).toBe('Superellipsoid')

    const huge = createSuperellipsoidPart({
      id: 'huge',
      position: { x: 0, y: 0, z: 0 },
      width: 3_000_000,
      height: 2,
      depth: 2,
      segments: 4,
      rings: 2,
    })
    expect(huge.ok).toBe(false)
    if (!huge.ok) {
      expect(huge.issues[0].reason).toBe('invalid-mesh')
    }
  })
})
