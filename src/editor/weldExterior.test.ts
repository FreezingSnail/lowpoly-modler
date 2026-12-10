import { beforeAll, describe, expect, it } from 'vitest'
import Module from 'manifold-3d/manifold'
import type { ManifoldToplevel } from 'manifold-3d/manifold'
import {
  createPart,
  createProject,
  validateProjectDocument,
  type Face,
  type Mesh,
  type Vec3,
} from './document'
import { faceNormal, triangulateFace } from './faceGeometry'
import { prepareWeldOperands, type WeldSourceTriangle } from './weldOperands'
import {
  CAMPER_SADDLE_ID,
  CAMPER_SEAT_BACK_ID,
  createCamperWeldDocument,
} from './weldOperands.fixtures'
import { unionWeldOperands, type WeldUnionSuccess } from './weldKernel'
import {
  collectWeldSourceTrianglePositions,
  reconstructWeldExterior,
  reconstructWeldExteriorFromUnion,
  type WeldExteriorResult,
} from './weldExterior'

let api: ManifoldToplevel

beforeAll(async () => {
  api = await Module()
})

const EXPECTED_CAMPER_VOLUME_M3 = 0.086544

function expectOk(result: WeldExteriorResult) {
  expect(result.ok, result.ok ? '' : result.message).toBe(true)
  if (!result.ok) throw new Error(result.message)
  return result
}

function syntheticSourceTriangles(
  count: number,
  partIdFor: (index: number) => string = () => 'part-synthetic',
): WeldSourceTriangle[] {
  return Array.from({ length: count }, (_, index) => ({
    partId: partIdFor(index),
    faceId: `source-face-${Math.floor(index / 2)}`,
    faceTriangleIndex: index % 2,
    cornerIndices: [0, 1, 2] as [number, number, number],
    sourceVertexIds: ['source-a', 'source-b', 'source-c'] as [
      string,
      string,
      string,
    ],
    baseColor: [200, 30, 30, 255] as [number, number, number, number],
    textureId: null,
    slot: null,
    uvs: null,
  }))
}

/** Outward-wound box triangles spanning min..min+size (12 triangles). */
function boxTriangles(
  min: readonly [number, number, number],
  size: readonly [number, number, number],
) {
  const [x0, y0, z0] = min
  const [x1, y1, z1] = [min[0] + size[0], min[1] + size[1], min[2] + size[2]]
  const positions = new Float64Array([
    x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0,
    x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1,
  ])
  const triangleIndices = new Uint32Array([
    0, 2, 1, 0, 3, 2,
    4, 5, 6, 4, 6, 7,
    0, 1, 5, 0, 5, 4,
    3, 7, 6, 3, 6, 2,
    0, 4, 7, 0, 7, 3,
    1, 2, 6, 1, 6, 5,
  ])
  return { positions, triangleIndices }
}

function boxInput(
  min: readonly [number, number, number],
  size: readonly [number, number, number],
): {
  positions: Float64Array
  triangleIndices: Uint32Array
  sourceTriangleIndices: Uint32Array
  sourceTriangles: WeldSourceTriangle[]
} {
  const { positions, triangleIndices } = boxTriangles(min, size)
  return {
    positions,
    triangleIndices,
    sourceTriangleIndices: Uint32Array.from({ length: 12 }, (_, i) => i),
    sourceTriangles: syntheticSourceTriangles(12),
  }
}

/** Independent volume from the editor triangulation of a document mesh. */
function meshVolume(mesh: Mesh): number {
  const positions = new Map(mesh.vertices.map((v) => [v.id, v.position]))
  let volume = 0
  for (const face of mesh.faces) {
    const points = face.vertexIds.map((id) => positions.get(id)!)
    const normal = faceNormal(points, 0)!
    for (const [a, b, c] of triangulateFace(points, normal)) {
      const [p, q, r] = [points[a], points[b], points[c]]
      volume +=
        (p.x * (q.y * r.z - q.z * r.y) +
          p.y * (q.z * r.x - q.x * r.z) +
          p.z * (q.x * r.y - q.y * r.x)) /
        6
    }
  }
  return volume
}

function meshFaceArea(mesh: Mesh, face: Face): number {
  const positions = new Map(mesh.vertices.map((v) => [v.id, v.position]))
  const points = face.vertexIds.map((id) => positions.get(id)!)
  const normal = faceNormal(points, 0)!
  let area = 0
  for (const [a, b, c] of triangulateFace(points, normal)) {
    const [p, q, r] = [points[a], points[b], points[c]]
    const ux = q.x - p.x
    const uy = q.y - p.y
    const uz = q.z - p.z
    const vx = r.x - p.x
    const vy = r.y - p.y
    const vz = r.z - p.z
    area += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2
  }
  return area
}

/** Every loop edge segment paired exactly once, in the opposite direction. */
function expectClosedPairedShell(mesh: Mesh): void {
  const uses = new Map<string, { from: string; to: string }[]>()
  for (const face of mesh.faces) {
    face.vertexIds.forEach((from, index) => {
      const to = face.vertexIds[(index + 1) % face.vertexIds.length]
      const key = from < to ? `${from}|${to}` : `${to}|${from}`
      const list = uses.get(key) ?? []
      list.push({ from, to })
      uses.set(key, list)
    })
  }
  expect(uses.size).toBeGreaterThan(0)
  for (const list of uses.values()) {
    expect(list).toHaveLength(2)
    expect(list[0].from).toBe(list[1].to)
    expect(list[0].to).toBe(list[1].from)
  }
}

function facePositions(mesh: Mesh, face: Face): Vec3[] {
  const positions = new Map(mesh.vertices.map((v) => [v.id, v.position]))
  return face.vertexIds.map((id) => positions.get(id)!)
}

function pointInPolygon(points: readonly Vec3[], x: number, y: number): boolean {
  let inside = false
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const xi = points[i].x
    const yi = points[i].y
    const xj = points[j].x
    const yj = points[j].y
    const crosses =
      yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi
    if (crosses) inside = !inside
  }
  return inside
}

function unionCamper() {
  const document = createCamperWeldDocument()
  const prepared = prepareWeldOperands(
    document,
    [CAMPER_SADDLE_ID, CAMPER_SEAT_BACK_ID],
    CAMPER_SADDLE_ID,
  )
  if (!prepared.ok) throw new Error('camper fixture must prepare successfully')
  const union = unionWeldOperands(api, prepared.operands, prepared.tolerance)
  if (!union.ok) throw new Error(union.message)
  return { prepared, union }
}

function unionBoxes(
  operands: readonly {
    partId: string
    min: readonly [number, number, number]
    size: readonly [number, number, number]
  }[],
): { union: WeldUnionSuccess; sourceTriangles: WeldSourceTriangle[] } {
  const kernelOperands = operands.map((operand) => ({
    partId: operand.partId,
    ...boxTriangles(operand.min, operand.size),
  }))
  const union = unionWeldOperands(api, kernelOperands, 1e-6)
  if (!union.ok) throw new Error(union.message)
  const sourceTriangles = syntheticSourceTriangles(
    operands.length * 12,
    (index) => operands[Math.floor(index / 12)].partId,
  )
  return { union, sourceTriangles }
}

function reconstructUnion(
  union: WeldUnionSuccess,
  sourceTriangles: readonly WeldSourceTriangle[],
  options: Parameters<typeof reconstructWeldExterior>[1] = {},
) {
  return expectOk(reconstructWeldExteriorFromUnion(union, sourceTriangles, options))
}

describe('reconstructWeldExterior camper fixture', () => {
  it('recovers 10 editable faces forming the closed union exterior', () => {
    const { prepared, union } = unionCamper()
    const result = reconstructUnion(union, prepared.sourceTriangles, {
      idPrefix: CAMPER_SADDLE_ID,
      destinationPartId: CAMPER_SADDLE_ID,
    })

    // 12 source polygons become 10 exterior polygons.
    expect(new Set(prepared.sourceTriangles.map((s) => s.faceId)).size).toBe(12)
    expect(result.faceCount).toBe(10)
    expect(result.mesh.faces).toHaveLength(10)
    expect(result.faces).toHaveLength(10)

    // Closed oriented shell with every shared outline edge paired, and all
    // ids globally unique within the candidate mesh.
    expectClosedPairedShell(result.mesh)
    const allIds = [
      ...result.mesh.vertices.map((v) => v.id),
      ...result.mesh.faces.map((f) => f.id),
    ]
    expect(new Set(allIds).size).toBe(allIds.length)
    for (const face of result.mesh.faces) {
      expect(face.vertexIds.length).toBeGreaterThanOrEqual(3)
      expect(new Set(face.vertexIds).size).toBe(face.vertexIds.length)
    }

    // Volume and bounds match the kernel union, in destination space and
    // scaled back to world space.
    expect(result.signedVolume).toBeCloseTo(union.signedVolume, 9)
    expect(result.signedVolume * (0.72 * 0.14 * 0.52)).toBeCloseTo(
      EXPECTED_CAMPER_VOLUME_M3,
      8,
    )
    expect(meshVolume(result.mesh)).toBeCloseTo(union.signedVolume, 9)
    expect(result.bounds.min.x).toBeCloseTo(union.bounds.min.x, 12)
    expect(result.bounds.max.y).toBeCloseTo(union.bounds.max.y, 12)
    expect(result.bounds.max.z).toBeCloseTo(union.bounds.max.z, 12)

    // Every kernel triangle is attributed to exactly one face, with the
    // provenance table entry the kernel recorded for it.
    const attributed = result.faces.flatMap((face) =>
      face.fragments.map((fragment) => fragment.triangleIndex),
    )
    expect([...attributed].sort((a, b) => a - b)).toEqual(
      Array.from({ length: union.triangleIndices.length / 3 }, (_, i) => i),
    )
    for (const face of result.faces) {
      for (const fragment of face.fragments) {
        expect(fragment.sourceTriangleIndex).toBe(
          union.sourceTriangleIndices[fragment.triangleIndex],
        )
        const source = prepared.sourceTriangles[fragment.sourceTriangleIndex]
        expect(fragment.source.partId).toBe(source.partId)
        expect(fragment.source.faceId).toBe(source.faceId)
      }
      expect(new Set(face.sourceTriangleIndices)).toEqual(
        new Set(face.fragments.map((f) => f.sourceTriangleIndex)),
      )
    }
    expect(
      new Set(
        result.faces.flatMap((face) =>
          face.fragments.map((f) => f.source.partId),
        ),
      ),
    ).toEqual(new Set([CAMPER_SADDLE_ID, CAMPER_SEAT_BACK_ID]))

    // No simplification across a hard edge: every paired edge joins faces
    // with different planes, and each face's fragments are coplanar with it.
    const edgeFaces = new Map<string, number[]>()
    result.mesh.faces.forEach((face, faceIndex) => {
      face.vertexIds.forEach((from, index) => {
        const to = face.vertexIds[(index + 1) % face.vertexIds.length]
        const key = from < to ? `${from}|${to}` : `${to}|${from}`
        const list = edgeFaces.get(key) ?? []
        list.push(faceIndex)
        edgeFaces.set(key, list)
      })
    })
    for (const [faceA, faceB] of edgeFaces.values()) {
      expect(faceA).not.toBe(faceB)
      const normalA = result.faces[faceA].normal
      const normalB = result.faces[faceB].normal
      const dotValue =
        normalA.x * normalB.x + normalA.y * normalB.y + normalA.z * normalB.z
      expect(dotValue).toBeLessThan(1 - 1e-6)
    }
    for (const face of result.faces) {
      for (const fragment of face.fragments) {
        for (const point of fragment.positions) {
          const origin = fragment.positions[0]
          const distance = Math.abs(
            (point.x - origin.x) * face.normal.x +
              (point.y - origin.y) * face.normal.y +
              (point.z - origin.z) * face.normal.z,
          )
          expect(distance).toBeLessThan(1e-7)
        }
      }
    }

    // The candidate mesh is a valid document mesh on its own.
    const part = createPart({
      id: CAMPER_SADDLE_ID,
      name: 'Saddle',
      mesh: result.mesh,
    })
    const document = createProject({ parts: [part] })
    expect(validateProjectDocument(document)).toEqual([])
  })

  it('keeps destination placeholder colour and source attribution without source geometry', () => {
    const { prepared, union } = unionCamper()
    const result = reconstructUnion(union, prepared.sourceTriangles, {
      idPrefix: CAMPER_SADDLE_ID,
      destinationPartId: CAMPER_SADDLE_ID,
    })
    for (const [index, face] of result.mesh.faces.entries()) {
      const detail = result.faces[index]
      const preferred = detail.fragments.find(
        (fragment) => fragment.source.partId === CAMPER_SADDLE_ID,
      )
      expect(face.baseColor).toEqual(
        preferred === undefined
          ? detail.fragments[0].source.baseColor
          : preferred.source.baseColor,
      )
      for (const fragment of detail.fragments) {
        expect(fragment.sourcePositions).toBeNull()
        expect(fragment.uvs).toBeNull()
      }
    }
  })

  it('interpolates source UVs per fragment when source geometry is supplied', () => {
    const { prepared, union } = unionCamper()
    const result = reconstructUnion(union, prepared.sourceTriangles, {
      idPrefix: CAMPER_SADDLE_ID,
      sourceTrianglePositions: collectWeldSourceTrianglePositions(prepared.operands),
    })
    const textured = result.faces.flatMap((face) =>
      face.fragments.filter((fragment) => fragment.source.textureId !== null),
    )
    expect(textured.length).toBeGreaterThan(0)
    let checkedCoincidentCorner = false
    for (const fragment of textured) {
      expect(fragment.sourcePositions).not.toBeNull()
      expect(fragment.uvs).not.toBeNull()
      const uvs = fragment.uvs!
      const sourcePositions = fragment.sourcePositions!
      for (const uv of uvs) {
        expect(uv.u).toBeGreaterThanOrEqual(0)
        expect(uv.u).toBeLessThanOrEqual(1)
        expect(uv.v).toBeGreaterThanOrEqual(0)
        expect(uv.v).toBeLessThanOrEqual(1)
      }
      // A fragment corner sitting exactly on a source corner must carry
      // that corner's source UV.
      fragment.positions.forEach((point, corner) => {
        sourcePositions.forEach((sourcePoint, sourceCorner) => {
          const distance = Math.hypot(
            point.x - sourcePoint.x,
            point.y - sourcePoint.y,
            point.z - sourcePoint.z,
          )
          if (distance < 1e-9) {
            checkedCoincidentCorner = true
            expect(uvs[corner].u).toBeCloseTo(
              fragment.source.uvs![sourceCorner].u,
              9,
            )
            expect(uvs[corner].v).toBeCloseTo(
              fragment.source.uvs![sourceCorner].v,
              9,
            )
          }
        })
      }
      )
    }
    expect(checkedCoincidentCorner).toBe(true)
  })
})

describe('reconstructWeldExterior synthetic exteriors', () => {
  it('rebuilds a triangulated box as six quad faces', () => {
    const result = expectOk(
      reconstructWeldExterior(boxInput([0, 0, 0], [1, 1, 1]), {
        idPrefix: 'part-box',
      }),
    )
    expect(result.faceCount).toBe(6)
    for (const face of result.mesh.faces) {
      expect(face.vertexIds).toHaveLength(4)
    }
    expectClosedPairedShell(result.mesh)
    expect(result.signedVolume).toBeCloseTo(1, 12)
    expect(meshVolume(result.mesh)).toBeCloseTo(1, 12)
    for (const face of result.faces) {
      expect(face.fragments).toHaveLength(2)
    }
    const part = createPart({ id: 'part-box', name: 'Box', mesh: result.mesh })
    expect(
      validateProjectDocument(createProject({ parts: [part] })),
    ).toEqual([])
  })

  it('avoids reserved ids when allocating output ids', () => {
    const result = expectOk(
      reconstructWeldExterior(boxInput([0, 0, 0], [1, 1, 1]), {
        idPrefix: 'part-box',
        reservedIds: ['part-box-vertex-0', 'part-box-face-0'],
      }),
    )
    const ids = [
      ...result.mesh.vertices.map((v) => v.id),
      ...result.mesh.faces.map((f) => f.id),
    ]
    expect(ids).not.toContain('part-box-vertex-0')
    expect(ids).not.toContain('part-box-face-0')
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('merges adjacent coplanar faces from both operands and drops the seam', () => {
    const { union, sourceTriangles } = unionBoxes([
      { partId: 'left', min: [0, 0, 0], size: [1, 1, 1] },
      { partId: 'right', min: [1, 0, 0], size: [1, 1, 1] },
    ])
    const result = reconstructUnion(union, sourceTriangles, {
      idPrefix: 'weld-side-by-side',
    })
    expect(result.faceCount).toBe(6)
    expect(result.signedVolume).toBeCloseTo(2, 9)
    expectClosedPairedShell(result.mesh)
    expect(meshVolume(result.mesh)).toBeCloseTo(2, 9)

    // No vertex remains on the internal seam plane x=1.
    for (const vertex of result.mesh.vertices) {
      expect(Math.abs(vertex.position.x - 1)).toBeGreaterThan(1e-9)
    }
    // The four faces spanning the seam carry fragments from both parts;
    // the two end caps carry only their own part.
    const spanning = result.faces.filter((face) =>
      new Set(face.fragments.map((f) => f.source.partId)).size === 2,
    )
    expect(spanning).toHaveLength(4)
    const caps = result.faces.filter(
      (face) => new Set(face.fragments.map((f) => f.source.partId)).size === 1,
    )
    expect(caps).toHaveLength(2)
  })

  it('recovers concave L-prism caps as single hexagonal faces', () => {
    const { union, sourceTriangles } = unionBoxes([
      { partId: 'bar', min: [0, 0, 0], size: [2, 1, 1] },
      { partId: 'upright', min: [0, 1, 0], size: [1, 1, 1] },
    ])
    const result = reconstructUnion(union, sourceTriangles, {
      idPrefix: 'weld-l-prism',
    })
    expect(result.faceCount).toBe(8)
    expect(result.signedVolume).toBeCloseTo(3, 9)
    expectClosedPairedShell(result.mesh)
    expect(meshVolume(result.mesh)).toBeCloseTo(3, 9)

    const caps = result.faces.filter(
      (face) => Math.abs(face.normal.z) > 1 - 1e-9,
    )
    expect(caps).toHaveLength(2)
    for (const cap of caps) {
      expect(cap.vertexIds).toHaveLength(6)
    }
    const sides = result.faces.filter(
      (face) => Math.abs(face.normal.z) <= 1 - 1e-9,
    )
    expect(sides).toHaveLength(6)
    for (const side of sides) {
      expect(side.vertexIds).toHaveLength(4)
    }
  })

  it('keeps the opening in a holed region by partitioning it into simple polygons', () => {
    // Rectangular frame [0,3]x[0,3]x[0,1] with a [1,2]x[1,2] through-hole:
    // the top and bottom planar regions each have a square hole.
    const vertices: Vec3[] = [
      { x: 0, y: 0, z: 0 }, { x: 3, y: 0, z: 0 },
      { x: 3, y: 3, z: 0 }, { x: 0, y: 3, z: 0 },
      { x: 0, y: 0, z: 1 }, { x: 3, y: 0, z: 1 },
      { x: 3, y: 3, z: 1 }, { x: 0, y: 3, z: 1 },
      { x: 1, y: 1, z: 0 }, { x: 2, y: 1, z: 0 },
      { x: 2, y: 2, z: 0 }, { x: 1, y: 2, z: 0 },
      { x: 1, y: 1, z: 1 }, { x: 2, y: 1, z: 1 },
      { x: 2, y: 2, z: 1 }, { x: 1, y: 2, z: 1 },
    ]
    const quads: readonly (readonly number[])[] = [
      [0, 1, 5, 4],
      [1, 2, 6, 5],
      [2, 3, 7, 6],
      [3, 0, 4, 7],
      [1, 0, 8, 9],
      [2, 1, 9, 10],
      [3, 2, 10, 11],
      [0, 3, 11, 8],
      [4, 5, 13, 12],
      [5, 6, 14, 13],
      [6, 7, 15, 14],
      [7, 4, 12, 15],
      [9, 8, 12, 13],
      [10, 9, 13, 14],
      [11, 10, 14, 15],
      [8, 11, 15, 12],
    ]
    const triangleIndices: number[] = []
    for (const [a, b, c, d] of quads) {
      triangleIndices.push(a, b, c, a, c, d)
    }
    const triCount = triangleIndices.length / 3
    const result = expectOk(
      reconstructWeldExterior(
        {
          positions: Float64Array.from(vertices.flatMap((v) => [v.x, v.y, v.z])),
          triangleIndices: Uint32Array.from(triangleIndices),
          sourceTriangleIndices: Uint32Array.from(
            { length: triCount },
            (_, i) => i,
          ),
          sourceTriangles: syntheticSourceTriangles(triCount, () => 'frame'),
        },
        { idPrefix: 'part-frame' },
      ),
    )
    expect(result.signedVolume).toBeCloseTo(8, 9)
    expect(meshVolume(result.mesh)).toBeCloseTo(8, 9)
    expectClosedPairedShell(result.mesh)
    expect(result.bounds).toEqual({
      min: { x: 0, y: 0, z: 0 },
      max: { x: 3, y: 3, z: 1 },
    })

    for (const sign of [1, -1] as const) {
      const bandFaces = result.mesh.faces.filter((face) => {
        const points = facePositions(result.mesh, face)
        return points.every((point) => point.z === (sign > 0 ? 1 : 0))
      })
      // The holed annulus cannot be one simple polygon: it is partitioned.
      expect(bandFaces.length).toBeGreaterThanOrEqual(2)
      const bandArea = bandFaces.reduce(
        (sum, face) => sum + meshFaceArea(result.mesh, face),
        0,
      )
      expect(bandArea).toBeCloseTo(8, 9)
      // The centre of the hole is covered by no polygon.
      for (const face of bandFaces) {
        expect(
          pointInPolygon(facePositions(result.mesh, face), 1.5, 1.5),
        ).toBe(false)
      }
    }
    // Outer walls and inner hole walls survive as their own faces.
    const horizontalWallFaces = result.faces.filter(
      (face) =>
        Math.abs(face.normal.z) < 1e-9 &&
        facePositions(result.mesh, result.mesh.faces[result.faces.indexOf(face)])
          .every((point) => point.z === 0 || point.z === 1),
    )
    expect(horizontalWallFaces.length).toBeGreaterThanOrEqual(8)
  })

  it('keeps the hole opening when the frame comes from the kernel union', () => {
    const { union, sourceTriangles } = unionBoxes([
      { partId: 'bottom-bar', min: [0, 0, 0], size: [3, 1, 1] },
      { partId: 'top-bar', min: [0, 2, 0], size: [3, 1, 1] },
      { partId: 'left-bar', min: [0, 0, 0], size: [1, 3, 1] },
      { partId: 'right-bar', min: [2, 0, 0], size: [1, 3, 1] },
    ])
    const result = reconstructUnion(union, sourceTriangles, {
      idPrefix: 'weld-frame',
    })
    expect(result.signedVolume).toBeCloseTo(8, 9)
    expect(meshVolume(result.mesh)).toBeCloseTo(8, 9)
    expectClosedPairedShell(result.mesh)

    const topFaces = result.mesh.faces.filter((face) =>
      facePositions(result.mesh, face).every(
        (point) => Math.abs(point.z - 1) < 1e-9,
      ),
    )
    expect(topFaces.length).toBeGreaterThanOrEqual(2)
    expect(
      topFaces.reduce((sum, face) => sum + meshFaceArea(result.mesh, face), 0),
    ).toBeCloseTo(8, 9)
    for (const face of topFaces) {
      expect(pointInPolygon(facePositions(result.mesh, face), 1.5, 1.5)).toBe(
        false,
      )
    }
    expect(
      new Set(
        result.faces.flatMap((face) =>
          face.fragments.map((fragment) => fragment.source.partId),
        ),
      ),
    ).toEqual(new Set(['bottom-bar', 'top-bar', 'left-bar', 'right-bar']))
  })

  it('reconstructs a rotated box exterior', () => {
    const input = boxInput([0, 0, 0], [2, 1, 0.5])
    const rotateX = 0.35
    const rotateZ = 0.7
    const rotated = new Float64Array(input.positions.length)
    for (let i = 0; i < input.positions.length; i += 3) {
      const x = input.positions[i]
      const y = input.positions[i + 1]
      const z = input.positions[i + 2]
      const yAfterX = y * Math.cos(rotateX) - z * Math.sin(rotateX)
      const zAfterX = y * Math.sin(rotateX) + z * Math.cos(rotateX)
      rotated[i] = x * Math.cos(rotateZ) - yAfterX * Math.sin(rotateZ) + 1
      rotated[i + 1] = x * Math.sin(rotateZ) + yAfterX * Math.cos(rotateZ) - 2
      rotated[i + 2] = zAfterX + 0.5
    }
    const result = expectOk(
      reconstructWeldExterior(
        { ...input, positions: rotated },
        { idPrefix: 'part-rotated-box' },
      ),
    )
    expect(result.faceCount).toBe(6)
    expect(result.signedVolume).toBeCloseTo(1, 9)
    expect(meshVolume(result.mesh)).toBeCloseTo(1, 9)
    expectClosedPairedShell(result.mesh)
  })

  it('preserves a boundary vertex that is a corner for the neighbouring faces', () => {
    // Closed solid whose front surface bends along the ridge edge from
    // V(1.5,0,0) to W(1.5,0,2): the left front face is the y=0 plane, the
    // right front surface is two triangles in other planes meeting at the
    // ridge. V lies straight along the bottom face front edge but is a
    // corner of both front surfaces, so the split must survive in the
    // bottom loop for every edge to stay paired.
    const vertices: Vec3[] = [
      { x: 0, y: 0, z: 0 },
      { x: 3, y: 0, z: 0 },
      { x: 3, y: 3, z: 0 },
      { x: 0, y: 3, z: 0 },
      { x: 1.5, y: 0, z: 0 },
      { x: 0, y: 0, z: 2 },
      { x: 1.5, y: 0, z: 2 },
      { x: 3, y: 1, z: 2 },
      { x: 0, y: 3, z: 2 },
      { x: 3, y: 3, z: 2 },
    ]
    const triangles: readonly (readonly number[])[] = [
      [1, 4, 3], [4, 0, 3], [1, 3, 2],
      [0, 4, 6], [0, 6, 5],
      [4, 1, 7], [4, 7, 6],
      [5, 6, 9], [6, 7, 9], [5, 9, 8],
      [3, 0, 5], [3, 5, 8],
      [1, 2, 9], [1, 9, 7],
      [2, 3, 8], [2, 8, 9],
    ]
    const result = expectOk(
      reconstructWeldExterior(
        {
          positions: Float64Array.from(vertices.flatMap((v) => [v.x, v.y, v.z])),
          triangleIndices: Uint32Array.from(triangles.flat()),
          sourceTriangleIndices: Uint32Array.from(
            { length: triangles.length },
            (_, i) => i,
          ),
          sourceTriangles: syntheticSourceTriangles(
            triangles.length,
            () => 'part-ridge',
          ),
        },
        { idPrefix: 'part-ridge' },
      ),
    )
    // Bottom, left front, two right-front triangles, top, left, right, back.
    expect(result.faceCount).toBe(8)
    expectClosedPairedShell(result.mesh)
    const hasPoint = (faceIndex: number, point: Vec3): boolean =>
      facePositions(result.mesh, result.mesh.faces[faceIndex]).some(
        (candidate) =>
          Math.abs(candidate.x - point.x) < 1e-12 &&
          Math.abs(candidate.y - point.y) < 1e-12 &&
          Math.abs(candidate.z - point.z) < 1e-12,
      )
    const bottomIndex = result.faces.findIndex(
      (face) => face.normal.z < -1 + 1e-9,
    )
    const topIndex = result.faces.findIndex((face) => face.normal.z > 1 - 1e-9)
    expect(bottomIndex).toBeGreaterThanOrEqual(0)
    expect(topIndex).toBeGreaterThanOrEqual(0)
    // The required splits survive in the faces where they are straight.
    expect(hasPoint(bottomIndex, { x: 1.5, y: 0, z: 0 })).toBe(true)
    expect(result.mesh.faces[bottomIndex].vertexIds).toHaveLength(5)
    expect(hasPoint(topIndex, { x: 1.5, y: 0, z: 2 })).toBe(true)
    expect(result.mesh.faces[topIndex].vertexIds).toHaveLength(5)
  })
})

describe('reconstructWeldExterior failures', () => {
  it('rejects an open shell', () => {
    const input = boxInput([0, 0, 0], [1, 1, 1])
    const result = reconstructWeldExterior({
      ...input,
      triangleIndices: input.triangleIndices.slice(0, -3),
      sourceTriangleIndices: input.sourceTriangleIndices.slice(0, -1),
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.kind).toBe('open-shell')
  })

  it('rejects a non-manifold duplicated triangle', () => {
    const input = boxInput([0, 0, 0], [1, 1, 1])
    const result = reconstructWeldExterior({
      ...input,
      triangleIndices: Uint32Array.from([
        ...input.triangleIndices,
        ...input.triangleIndices.slice(0, 3),
      ]),
      sourceTriangleIndices: Uint32Array.from([
        ...input.sourceTriangleIndices,
        0,
      ]),
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.kind).toBe('non-manifold')
  })

  it('rejects inconsistently wound triangles', () => {
    const input = boxInput([0, 0, 0], [1, 1, 1])
    const indices = Uint32Array.from(input.triangleIndices)
    const second = indices[1]
    indices[1] = indices[2]
    indices[2] = second
    const result = reconstructWeldExterior({ ...input, triangleIndices: indices })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.kind).toBe('non-manifold')
  })

  it('rejects disconnected exteriors', () => {
    const first = boxTriangles([0, 0, 0], [1, 1, 1])
    const second = boxTriangles([3, 0, 0], [1, 1, 1])
    const positions = Float64Array.from([
      ...first.positions,
      ...second.positions,
    ])
    const triangleIndices = Uint32Array.from([
      ...first.triangleIndices,
      ...second.triangleIndices.map((index) => index + 8),
    ])
    const result = reconstructWeldExterior({
      positions,
      triangleIndices,
      sourceTriangleIndices: Uint32Array.from(
        { length: 24 },
        (_, i) => i,
      ),
      sourceTriangles: syntheticSourceTriangles(24),
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.kind).toBe('disconnected')
  })

  it('rejects inward-wound exteriors with no positive volume', () => {
    const input = boxInput([0, 0, 0], [1, 1, 1])
    const flipped = Uint32Array.from(input.triangleIndices)
    for (let t = 0; t < flipped.length; t += 3) {
      const second = flipped[t + 1]
      flipped[t + 1] = flipped[t + 2]
      flipped[t + 2] = second
    }
    const result = reconstructWeldExterior({ ...input, triangleIndices: flipped })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.kind).toBe('invalid-result')
  })

  it('rejects unattributable and degenerate input triangles', () => {
    const input = boxInput([0, 0, 0], [1, 1, 1])
    const badSource = Uint32Array.from(input.sourceTriangleIndices)
    badSource[0] = 999
    const unattributable = reconstructWeldExterior({
      ...input,
      sourceTriangleIndices: badSource,
    })
    expect(unattributable.ok).toBe(false)
    if (!unattributable.ok) expect(unattributable.kind).toBe('invalid-input')

    const degenerate = Uint32Array.from(input.triangleIndices)
    degenerate[1] = degenerate[0]
    const degenerateResult = reconstructWeldExterior({
      ...input,
      triangleIndices: degenerate,
    })
    expect(degenerateResult.ok).toBe(false)
    if (!degenerateResult.ok) {
      expect(degenerateResult.kind).toBe('invalid-input')
    }
  })
})
