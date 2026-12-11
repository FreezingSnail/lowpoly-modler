import { describe, expect, it } from 'vitest'
import {
  assertValidProjectDocument,
  createIdentityTransform,
  createProject,
  validateProjectDocument,
  type Face,
  type Mesh,
  type Vec3,
} from './document'
import {
  CHAMFER_BEVEL,
  CYLINDER_SEGMENTS,
  DEFAULT_PRIMITIVE_BASE_COLOR,
  DEFAULT_ROUND_PRIMITIVE_SEGMENTS,
  PRIMITIVE_KINDS,
  ROUND_PRIMITIVE_KINDS,
  ROUND_PRIMITIVE_SEGMENT_VALUES,
  SPHERE_SEGMENTS,
  TUBE_INNER_RADIUS,
  TUBE_OUTER_RADIUS,
  TUBE_SEGMENTS,
  TUBE_WALL_THICKNESS,
  createBoxMesh,
  createChamferedBoxMesh,
  createCylinderMesh,
  createPlaneMesh,
  createPrimitiveMesh,
  createPrimitivePart,
  createSphereMesh,
  createTubeMesh,
  isRoundPrimitiveKind,
  isRoundPrimitiveSegments,
  type RoundPrimitiveSegments,
} from './primitives'

function vertexPositions(mesh: Mesh): Map<string, Vec3> {
  return new Map(
    mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
  )
}

function subtract(left: Vec3, right: Vec3): Vec3 {
  return {
    x: left.x - right.x,
    y: left.y - right.y,
    z: left.z - right.z,
  }
}

function cross(left: Vec3, right: Vec3): Vec3 {
  return {
    x: left.y * right.z - left.z * right.y,
    y: left.z * right.x - left.x * right.z,
    z: left.x * right.y - left.y * right.x,
  }
}

function faceNormal(mesh: Mesh, face: Face): Vec3 {
  const positions = vertexPositions(mesh)
  const corners = face.vertexIds.map((vertexId) => {
    const position = positions.get(vertexId)
    if (position === undefined) {
      throw new Error(`face references unknown vertex ${vertexId}`)
    }
    return position
  })
  const [first, second, third] = corners

  return cross(subtract(second, first), subtract(third, first))
}

function faceCentroid(mesh: Mesh, face: Face): Vec3 {
  const positions = vertexPositions(mesh)
  return face.vertexIds.reduce<Vec3>(
    (centroid, vertexId) => {
      const position = positions.get(vertexId)
      if (position === undefined) {
        throw new Error(`face references unknown vertex ${vertexId}`)
      }
      return {
        x: centroid.x + position.x / face.vertexIds.length,
        y: centroid.y + position.y / face.vertexIds.length,
        z: centroid.z + position.z / face.vertexIds.length,
      }
    },
    { x: 0, y: 0, z: 0 },
  )
}

function meshCentroid(mesh: Mesh): Vec3 {
  return mesh.vertices.reduce<Vec3>(
    (centroid, vertex) => ({
      x: centroid.x + vertex.position.x / mesh.vertices.length,
      y: centroid.y + vertex.position.y / mesh.vertices.length,
      z: centroid.z + vertex.position.z / mesh.vertices.length,
    }),
    { x: 0, y: 0, z: 0 },
  )
}

function expectOutwardFaces(mesh: Mesh): void {
  const center = meshCentroid(mesh)

  for (const face of mesh.faces) {
    const normal = faceNormal(mesh, face)
    const centroid = faceCentroid(mesh, face)
    const outward =
      (centroid.x - center.x) * normal.x +
      (centroid.y - center.y) * normal.y +
      (centroid.z - center.z) * normal.z

    expect(outward).toBeGreaterThan(0)
  }
}

/** Rendered triangles for these convex faces: a fan of (corners - 2) each. */
function triangleCount(mesh: Mesh): number {
  return mesh.faces.reduce(
    (total, face) => total + Math.max(0, face.vertexIds.length - 2),
    0,
  )
}

function minY(mesh: Mesh): number {
  return Math.min(...mesh.vertices.map((vertex) => vertex.position.y))
}

describe('createBoxMesh', () => {
  it('creates eight vertices and six outward quad faces', () => {
    const mesh = createBoxMesh({ idPrefix: 'part-box' })

    expect(mesh.vertices).toHaveLength(8)
    expect(mesh.faces).toHaveLength(6)
    expect(new Set(mesh.vertices.map((vertex) => vertex.id)).size).toBe(8)
    expect(new Set(mesh.faces.map((face) => face.id)).size).toBe(6)

    for (const face of mesh.faces) {
      expect(face.vertexIds).toHaveLength(4)
      expect(new Set(face.vertexIds).size).toBe(4)
      expect(face.baseColor).toEqual(DEFAULT_PRIMITIVE_BASE_COLOR)
    }

    expectOutwardFaces(mesh)
  })
})

describe('createChamferedBoxMesh', () => {
  it('creates shared vertices with six planar major faces, bevels and corners', () => {
    const mesh = createChamferedBoxMesh({ idPrefix: 'part-chamfered' })

    expect(CHAMFER_BEVEL).toBeCloseTo(0.08)
    expect(mesh.vertices).toHaveLength(24)
    expect(mesh.faces).toHaveLength(26)
    expect(new Set(mesh.vertices.map((vertex) => vertex.id)).size).toBe(24)
    expect(new Set(mesh.faces.map((face) => face.id)).size).toBe(26)

    const major = mesh.faces.filter(
      (face) => !face.id.includes('-face-bevel-') && !face.id.includes('-face-corner-'),
    )
    const bevels = mesh.faces.filter((face) => face.id.includes('-face-bevel-'))
    const corners = mesh.faces.filter((face) => face.id.includes('-face-corner-'))

    expect(major).toHaveLength(6)
    expect(bevels).toHaveLength(12)
    expect(corners).toHaveLength(8)
    for (const face of [...major, ...bevels]) {
      expect(face.vertexIds).toHaveLength(4)
      expect(new Set(face.vertexIds).size).toBe(4)
    }
    for (const face of corners) {
      expect(face.vertexIds).toHaveLength(3)
      expect(new Set(face.vertexIds).size).toBe(3)
    }

    const positions = vertexPositions(mesh)
    for (const face of mesh.faces) {
      const [first, second, third] = face.vertexIds.map((id) => positions.get(id)!)
      const normal = cross(subtract(second, first), subtract(third, first))
      for (const vertexId of face.vertexIds) {
        const offset = subtract(positions.get(vertexId)!, first)
        const distance =
          normal.x * offset.x + normal.y * offset.y + normal.z * offset.z
        expect(distance).toBeCloseTo(0)
      }
    }

    const usage = new Map<string, number>()
    for (const face of mesh.faces) {
      for (const vertexId of face.vertexIds) {
        usage.set(vertexId, (usage.get(vertexId) ?? 0) + 1)
      }
    }
    expect(Math.min(...usage.values())).toBeGreaterThan(1)

    const inset = 0.5 - CHAMFER_BEVEL
    const top = major.find((face) => face.id.endsWith('-face-top'))!
    for (const vertexId of top.vertexIds) {
      const position = positions.get(vertexId)!
      expect(position.y).toBeCloseTo(0.5)
      expect(Math.abs(position.x)).toBeCloseTo(inset)
      expect(Math.abs(position.z)).toBeCloseTo(inset)
    }

    expectOutwardFaces(mesh)
  })
})

describe('createPlaneMesh', () => {
  it('creates one outward +Y quad on the local ground plane', () => {
    const mesh = createPlaneMesh({ idPrefix: 'part-plane' })

    expect(mesh.vertices).toHaveLength(4)
    expect(mesh.faces).toHaveLength(1)
    expect(mesh.faces[0].vertexIds).toHaveLength(4)

    const normal = faceNormal(mesh, mesh.faces[0])
    expect(normal.x).toBeCloseTo(0)
    expect(normal.y).toBeGreaterThan(0)
    expect(normal.z).toBeCloseTo(0)
  })
})

describe('createCylinderMesh', () => {
  it('creates eight-sided top and bottom caps with outward winding', () => {
    const mesh = createCylinderMesh({ idPrefix: 'part-cylinder' })

    expect(CYLINDER_SEGMENTS).toBe(8)
    expect(mesh.vertices).toHaveLength(16)
    expect(mesh.faces).toHaveLength(10)

    const bottomCap = mesh.faces.find(
      (face) => face.id === 'part-cylinder-face-bottom-cap',
    )
    const topCap = mesh.faces.find(
      (face) => face.id === 'part-cylinder-face-top-cap',
    )

    expect(bottomCap).toBeDefined()
    expect(topCap).toBeDefined()

    for (const cap of [bottomCap!, topCap!]) {
      expect(cap.vertexIds).toHaveLength(8)
      expect(new Set(cap.vertexIds).size).toBe(8)
    }

    expect(bottomCap!.vertexIds.every((id) => id.includes('-vertex-bottom-'))).toBe(
      true,
    )
    expect(topCap!.vertexIds.every((id) => id.includes('-vertex-top-'))).toBe(true)

    const bottomNormal = faceNormal(mesh, bottomCap!)
    const topNormal = faceNormal(mesh, topCap!)
    expect(bottomNormal.y).toBeLessThan(0)
    expect(topNormal.y).toBeGreaterThan(0)
    expect(bottomNormal.x).toBeCloseTo(0)
    expect(bottomNormal.z).toBeCloseTo(0)
    expect(topNormal.x).toBeCloseTo(0)
    expect(topNormal.z).toBeCloseTo(0)

    const sideFaces = mesh.faces.filter((face) => face.id.includes('-side-'))
    expect(sideFaces).toHaveLength(8)
    for (const side of sideFaces) {
      expect(side.vertexIds).toHaveLength(4)
      expect(new Set(side.vertexIds).size).toBe(4)
    }

    expectOutwardFaces(mesh)
  })
})

describe('createTubeMesh', () => {
  it('builds an upright eight-sided hollow tube with annular caps', () => {
    const mesh = createTubeMesh({ idPrefix: 'part-tube' })

    expect(TUBE_SEGMENTS).toBe(8)
    expect(TUBE_WALL_THICKNESS).toBeGreaterThan(0)
    expect(TUBE_INNER_RADIUS).toBeCloseTo(
      TUBE_OUTER_RADIUS - TUBE_WALL_THICKNESS,
    )
    expect(mesh.vertices).toHaveLength(TUBE_SEGMENTS * 4)
    expect(mesh.faces).toHaveLength(TUBE_SEGMENTS * 4)

    const positions = vertexPositions(mesh)
    const radii = mesh.vertices.map((vertex) => {
      const { x, z } = vertex.position
      return Math.hypot(x, z)
    })
    expect(Math.min(...radii)).toBeCloseTo(TUBE_INNER_RADIUS)
    expect(Math.max(...radii)).toBeCloseTo(TUBE_OUTER_RADIUS)
    expect(
      mesh.vertices.every((vertex) =>
        [TUBE_INNER_RADIUS, TUBE_OUTER_RADIUS].some((radius) =>
          Math.abs(Math.hypot(vertex.position.x, vertex.position.z) - radius) <
          1e-9,
        ),
      ),
    ).toBe(true)
    expect(
      mesh.vertices.every((vertex) => Math.abs(Math.abs(vertex.position.y) - 0.5) < 1e-9),
    ).toBe(true)

    // Both ends stay open: no face reaches the axis and every cap is an
    // annular quad between the inner and outer rings.
    for (const face of mesh.faces) {
      expect(face.vertexIds).toHaveLength(4)
      expect(new Set(face.vertexIds).size).toBe(4)
      for (const vertexId of face.vertexIds) {
        const position = positions.get(vertexId)!
        expect(Math.hypot(position.x, position.z)).toBeGreaterThanOrEqual(
          TUBE_INNER_RADIUS - 1e-9,
        )
      }
      expect(face.baseColor).toEqual(DEFAULT_PRIMITIVE_BASE_COLOR)
    }

    const caps = {
      bottom: mesh.faces.filter((face) => face.id.includes('-face-bottom-cap-')),
      top: mesh.faces.filter((face) => face.id.includes('-face-top-cap-')),
    }
    expect(caps.bottom).toHaveLength(TUBE_SEGMENTS)
    expect(caps.top).toHaveLength(TUBE_SEGMENTS)
    for (const cap of [...caps.bottom, ...caps.top]) {
      const centroid = faceCentroid(mesh, cap)
      expect(Math.hypot(centroid.x, centroid.z)).toBeGreaterThan(
        TUBE_INNER_RADIUS,
      )
    }

    // Outer sides face away from the axis, inner sides face toward it.
    for (const face of mesh.faces) {
      const normal = faceNormal(mesh, face)
      const centroid = faceCentroid(mesh, face)
      const radialLength = Math.hypot(centroid.x, centroid.z)
      const radial = {
        x: centroid.x / radialLength,
        y: 0,
        z: centroid.z / radialLength,
      }

      if (face.id.includes('-face-outer-side-')) {
        const dot =
          (normal.x * radial.x + normal.z * radial.z) /
          Math.hypot(normal.x, normal.y, normal.z)
        expect(dot).toBeGreaterThan(0.999)
      } else if (face.id.includes('-face-inner-side-')) {
        const dot =
          (normal.x * radial.x + normal.z * radial.z) /
          Math.hypot(normal.x, normal.y, normal.z)
        expect(dot).toBeLessThan(-0.999)
      } else if (face.id.includes('-face-top-cap-')) {
        expect(normal.y).toBeGreaterThan(0)
        expect(normal.x).toBeCloseTo(0)
        expect(normal.z).toBeCloseTo(0)
      } else {
        expect(normal.y).toBeLessThan(0)
        expect(normal.x).toBeCloseTo(0)
        expect(normal.z).toBeCloseTo(0)
      }
    }
  })
})

describe('createSphereMesh', () => {
  it('creates single poles with nondegenerate outward faces', () => {
    const mesh = createSphereMesh({ idPrefix: 'part-sphere' })

    expect(SPHERE_SEGMENTS).toBe(8)
    expect(mesh.vertices).toHaveLength(26)
    expect(mesh.faces).toHaveLength(32)

    const topPoleFaces = mesh.faces.filter((face) =>
      face.vertexIds.includes('part-sphere-vertex-top-pole'),
    )
    const bottomPoleFaces = mesh.faces.filter((face) =>
      face.vertexIds.includes('part-sphere-vertex-bottom-pole'),
    )

    expect(topPoleFaces).toHaveLength(8)
    expect(bottomPoleFaces).toHaveLength(8)

    for (const face of [...topPoleFaces, ...bottomPoleFaces]) {
      expect(face.vertexIds).toHaveLength(3)
      expect(new Set(face.vertexIds).size).toBe(3)

      const normal = faceNormal(mesh, face)
      expect(Math.hypot(normal.x, normal.y, normal.z)).toBeGreaterThan(1e-6)
    }

    expect(mesh.vertices.filter((vertex) => vertex.id.includes('-pole'))).toHaveLength(
      2,
    )
    expectOutwardFaces(mesh)
  })
})

describe('round primitive segment presets', () => {
  it('presets 8, 16 and 32 with 8 as the default', () => {
    expect([...ROUND_PRIMITIVE_SEGMENT_VALUES]).toEqual([8, 16, 32])
    expect(DEFAULT_ROUND_PRIMITIVE_SEGMENTS).toBe(8)
    expect([...ROUND_PRIMITIVE_KINDS]).toEqual(['cylinder', 'tube', 'sphere'])
    expect(isRoundPrimitiveKind('tube')).toBe(true)
    expect(isRoundPrimitiveKind('box')).toBe(false)
    expect(isRoundPrimitiveSegments(16)).toBe(true)
    expect(isRoundPrimitiveSegments(12)).toBe(false)
    expect(isRoundPrimitiveSegments('16')).toBe(false)
  })

  it('preserves the default mesh exactly when segments is omitted or 8', () => {
    const creators = [
      ['cylinder', createCylinderMesh],
      ['tube', createTubeMesh],
      ['sphere', createSphereMesh],
    ] as const
    for (const [kind, create] of creators) {
      const omitted = create({ idPrefix: 'part-round' })
      expect(create({ idPrefix: 'part-round', segments: 8 })).toEqual(omitted)
      expect(createPrimitiveMesh(kind, { idPrefix: 'part-round' })).toEqual(
        omitted,
      )
      expect(
        createPrimitiveMesh(kind, {
          idPrefix: 'part-round',
          segments: DEFAULT_ROUND_PRIMITIVE_SEGMENTS,
        }),
      ).toEqual(omitted)
    }
  })

  it.each(ROUND_PRIMITIVE_SEGMENT_VALUES)(
    'builds a valid %i-sided cylinder shell',
    (segments) => {
      const mesh = createCylinderMesh({
        idPrefix: 'part-cylinder',
        segments,
      })
      expect(mesh.vertices).toHaveLength(segments * 2)
      expect(mesh.faces).toHaveLength(segments + 2)
      expect(triangleCount(mesh)).toBe(segments * 4 - 4)

      const caps = mesh.faces.filter((face) => face.id.includes('-cap'))
      expect(caps).toHaveLength(2)
      for (const cap of caps) {
        expect(cap.vertexIds).toHaveLength(segments)
        expect(new Set(cap.vertexIds).size).toBe(segments)
      }
      const sides = mesh.faces.filter((face) => face.id.includes('-side-'))
      expect(sides).toHaveLength(segments)
      for (const side of sides) {
        expect(side.vertexIds).toHaveLength(4)
      }
      expectOutwardFaces(mesh)
      expect(
        validateProjectDocument(
          createProject({
            parts: [
              createPrimitivePart({
                id: 'part-cylinder',
                name: 'Cylinder',
                kind: 'cylinder',
                segments,
              }),
            ],
          }),
        ),
      ).toEqual([])
    },
  )

  it.each(ROUND_PRIMITIVE_SEGMENT_VALUES)(
    'builds a valid %i-sided tube with an open bore',
    (segments) => {
      const mesh = createTubeMesh({ idPrefix: 'part-tube', segments })
      expect(mesh.vertices).toHaveLength(segments * 4)
      expect(mesh.faces).toHaveLength(segments * 4)
      expect(triangleCount(mesh)).toBe(segments * 8)

      const positions = vertexPositions(mesh)
      for (const vertex of mesh.vertices) {
        const radius = Math.hypot(vertex.position.x, vertex.position.z)
        // Open bore: nothing reaches the axis; both walls are present.
        expect(radius).toBeGreaterThanOrEqual(TUBE_INNER_RADIUS - 1e-9)
        expect(
          [TUBE_INNER_RADIUS, TUBE_OUTER_RADIUS].some(
            (expected) => Math.abs(radius - expected) < 1e-9,
          ),
        ).toBe(true)
      }
      for (const prefix of [
        '-face-outer-side-',
        '-face-inner-side-',
        '-face-bottom-cap-',
        '-face-top-cap-',
      ]) {
        expect(
          mesh.faces.filter((face) => face.id.includes(prefix)),
        ).toHaveLength(segments)
      }
      for (const face of mesh.faces) {
        const normal = faceNormal(mesh, face)
        const centroid = faceCentroid(mesh, face)
        const radialLength = Math.hypot(centroid.x, centroid.z)
        const dot =
          (normal.x * (centroid.x / radialLength) +
            normal.z * (centroid.z / radialLength)) /
          Math.hypot(normal.x, normal.y, normal.z)
        if (face.id.includes('-face-outer-side-')) {
          expect(dot).toBeGreaterThan(0.999)
        } else if (face.id.includes('-face-inner-side-')) {
          expect(dot).toBeLessThan(-0.999)
        } else if (face.id.includes('-face-top-cap-')) {
          expect(normal.y).toBeGreaterThan(0)
        } else {
          expect(normal.y).toBeLessThan(0)
        }
        for (const vertexId of face.vertexIds) {
          const position = positions.get(vertexId)!
          expect(Math.hypot(position.x, position.z)).toBeGreaterThanOrEqual(
            TUBE_INNER_RADIUS - 1e-9,
          )
        }
      }
    },
  )

  it.each(ROUND_PRIMITIVE_SEGMENT_VALUES)(
    'builds a valid %i-sided sphere with single poles and segments/2-1 rings',
    (segments) => {
      const mesh = createSphereMesh({ idPrefix: 'part-sphere', segments })
      const rings = segments / 2 - 1
      expect(mesh.vertices).toHaveLength(2 + segments * rings)
      expect(mesh.faces).toHaveLength(segments * (rings + 1))
      expect(triangleCount(mesh)).toBe(segments * rings * 2)

      const poles = mesh.vertices.filter((vertex) =>
        vertex.id.includes('-pole'),
      )
      expect(poles).toHaveLength(2)
      expect(
        poles.map((pole) => pole.position).sort((a, b) => a.y - b.y),
      ).toEqual([
        { x: 0, y: -0.5, z: 0 },
        { x: 0, y: 0.5, z: 0 },
      ])
      for (const [poleId, label] of [
        ['part-sphere-vertex-top-pole', 'top'],
        ['part-sphere-vertex-bottom-pole', 'bottom'],
      ] as const) {
        const poleFaces = mesh.faces.filter((face) =>
          face.vertexIds.includes(poleId),
        )
        expect(poleFaces).toHaveLength(segments)
        for (const face of poleFaces) {
          expect(face.vertexIds).toHaveLength(3)
          expect(face.vertexIds.filter((id) => id === poleId)).toHaveLength(1)
          expect(face.id).toContain(`-face-${label}-`)
        }
      }

      // Every vertex lies on the radius-0.5 sphere; each ring sits at its
      // evenly spaced latitude between -45° and +45° (3 rings at 8 segments).
      for (const vertex of mesh.vertices) {
        const { x, y, z } = vertex.position
        expect(Math.hypot(x, y, z)).toBeCloseTo(0.5, 9)
      }
      for (let ring = 0; ring < rings; ring += 1) {
        const latitude =
          rings === 1 ? 0 : -Math.PI / 4 + (ring * (Math.PI / 2)) / (rings - 1)
        const ringVertices = mesh.vertices.filter((vertex) =>
          vertex.id.includes(`-vertex-ring-${ring}-`),
        )
        expect(ringVertices).toHaveLength(segments)
        for (const vertex of ringVertices) {
          expect(vertex.position.y).toBeCloseTo(Math.sin(latitude) * 0.5, 12)
          expect(
            Math.hypot(vertex.position.x, vertex.position.z),
          ).toBeCloseTo(Math.cos(latitude) * 0.5, 12)
        }
      }
      for (const face of mesh.faces) {
        const normal = faceNormal(mesh, face)
        expect(Math.hypot(normal.x, normal.y, normal.z)).toBeGreaterThan(1e-9)
      }
      expectOutwardFaces(mesh)
    },
  )

  it('rejects invalid segment values and non-round pairings in the builder', () => {
    const bad = 12 as unknown as RoundPrimitiveSegments
    expect(() => createCylinderMesh({ idPrefix: 'x', segments: bad })).toThrow(
      /segments must be one of 8, 16, 32/,
    )
    expect(() => createTubeMesh({ idPrefix: 'x', segments: bad })).toThrow(
      /segments must be one of 8, 16, 32/,
    )
    expect(() => createSphereMesh({ idPrefix: 'x', segments: bad })).toThrow(
      /segments must be one of 8, 16, 32/,
    )
    for (const kind of PRIMITIVE_KINDS) {
      if (isRoundPrimitiveKind(kind)) continue
      expect(() =>
        createPrimitiveMesh(kind, { idPrefix: 'x', segments: 32 }),
      ).toThrow(/only supported for cylinder, tube and sphere/)
      expect(() =>
        createPrimitivePart({
          id: 'part-x',
          name: 'X',
          kind,
          segments: 16,
        }),
      ).toThrow(/only supported for cylinder, tube and sphere/)
    }
  })

  it('carries segments through createPrimitivePart', () => {
    const part = createPrimitivePart({
      id: 'part-tube',
      name: 'Tube',
      kind: 'tube',
      segments: 32,
    })
    expect(part.mesh.vertices).toHaveLength(128)
    expect(part.mesh.faces).toHaveLength(128)
    expect(triangleCount(part.mesh)).toBe(256)
  })

  it('tags only curved round-primitive faces smooth when opted in', () => {
    const cylinder = createCylinderMesh({
      idPrefix: 'c',
      segments: 32,
      smoothShading: true,
    })
    expect(
      cylinder.faces.filter((face) => face.smoothShading === true),
    ).toHaveLength(32)
    expect(
      cylinder.faces
        .filter((face) => face.smoothShading === true)
        .every((face) => face.id.includes('-face-side-')),
    ).toBe(true)
    for (const cap of cylinder.faces.filter((face) => face.id.includes('-cap'))) {
      expect('smoothShading' in cap).toBe(false)
    }

    const tube = createTubeMesh({
      idPrefix: 't',
      segments: 32,
      smoothShading: true,
    })
    const smoothTube = tube.faces.filter((face) => face.smoothShading === true)
    expect(smoothTube).toHaveLength(64)
    expect(
      smoothTube.every(
        (face) =>
          face.id.includes('-face-outer-side-') ||
          face.id.includes('-face-inner-side-'),
      ),
    ).toBe(true)
    for (const rim of tube.faces.filter((face) => face.id.includes('-cap-'))) {
      expect('smoothShading' in rim).toBe(false)
    }

    const sphere = createSphereMesh({
      idPrefix: 's',
      segments: 16,
      smoothShading: true,
    })
    expect(sphere.faces.every((face) => face.smoothShading === true)).toBe(true)

    // Omission and explicit false both reproduce the original flat meshes
    // exactly, key for key.
    expect(createTubeMesh({ idPrefix: 't', segments: 32 })).toEqual(
      createTubeMesh({ idPrefix: 't', segments: 32, smoothShading: false }),
    )
    expect(createTubeMesh({ idPrefix: 't', segments: 32 })).toEqual(tubeSmoothedOff(tube))
  })

  it('rejects smoothShading for non-round primitives and bad types', () => {
    for (const kind of PRIMITIVE_KINDS) {
      if (isRoundPrimitiveKind(kind)) continue
      expect(() =>
        createPrimitiveMesh(kind, { idPrefix: 'x', smoothShading: true }),
      ).toThrow(/only supported for cylinder, tube and sphere/)
      expect(() =>
        createPrimitivePart({
          id: 'part-x',
          name: 'X',
          kind,
          smoothShading: true,
        }),
      ).toThrow(/only supported for cylinder, tube and sphere/)
    }
    expect(() =>
      createTubeMesh({
        idPrefix: 'x',
        smoothShading: 'yes' as unknown as boolean,
      }),
    ).toThrow(/must be a boolean/)
  })

  it('carries smoothShading through createPrimitivePart', () => {
    const part = createPrimitivePart({
      id: 'part-tube',
      name: 'Tube',
      kind: 'tube',
      segments: 32,
      smoothShading: true,
    })
    expect(
      part.mesh.faces.filter((face) => face.smoothShading === true),
    ).toHaveLength(64)
    expect(validateProjectDocument(createProject({ parts: [part] }))).toEqual([])
  })
})

function tubeSmoothedOff(mesh: Mesh): Mesh {
  return {
    vertices: mesh.vertices,
    faces: mesh.faces.map((face) => {
      const { smoothShading: _dropped, ...rest } = face
      void _dropped
      return rest
    }),
  }
}

describe('createPrimitivePart', () => {
  it('inserts every primitive into a valid document on the ground grid', () => {
    const parts = PRIMITIVE_KINDS.map((kind) =>
      createPrimitivePart({
        id: `part-${kind}`,
        name: kind,
        kind,
      }),
    )
    const document = createProject({ parts })

    expect(validateProjectDocument(document)).toEqual([])
    expect(() => assertValidProjectDocument(document)).not.toThrow()

    for (const part of parts) {
      expect(minY(part.mesh) + part.position.y).toBeCloseTo(0)
      expect(part.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 })
      expect(part.scale).toEqual({ x: 1, y: 1, z: 1 })
      expect(part.pivot).toEqual({ x: 0, y: 0, z: 0 })
    }

    expect(parts.map((part) => part.position.y)).toEqual([0.5, 0.5, 0, 0.5, 0.5, 0.5, 0.5, 0.5, 0.32])
  })

  it('keeps a supplied transform and base colour', () => {
    const transform = {
      ...createIdentityTransform(),
      position: { x: 2, y: 3, z: 4 },
    }
    const part = createPrimitivePart({
      id: 'part-box',
      name: 'Box',
      kind: 'box',
      baseColor: [10, 20, 30, 255],
      transform,
    })

    expect(part.position).toEqual({ x: 2, y: 3, z: 4 })
    expect(part.mesh.faces[0].baseColor).toEqual([10, 20, 30, 255])
    expect(validateProjectDocument(createProject({ parts: [part] }))).toEqual([])
  })

  it('produces stable ids across repeated creation', () => {
    for (const kind of PRIMITIVE_KINDS) {
      const create = () => createPrimitiveMesh(kind, { idPrefix: 'stable' })
      expect(create()).toEqual(create())
    }
  })
})
