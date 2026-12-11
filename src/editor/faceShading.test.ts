import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type Face,
  type Mesh,
  type ProjectDocument,
  type Vec3,
} from './document'
import { allocateUv } from '../paint/allocateUv'
import { duplicatePart, mirrorPart } from './copyPart'
import { insetFace } from './insetFace'
import { joinFaces } from './joinFaces'
import { joinSolidFaces } from './joinFacesPreservingPaint'
import { pullFace } from './pullFace'
import {
  createBoxMesh,
  createTubeMesh,
  type PrimitiveMeshOptions,
} from './primitives'
import {
  computeFaceNormals,
  resolveFaceShadingScope,
  setFaceSmoothShading,
  setFaceSmoothShadingEdit,
} from './faceShading'
import { EditorSession } from './session'

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z
}

function length(v: Vec3): number {
  return Math.hypot(v.x, v.y, v.z)
}

function expectVecClose(actual: Vec3, expected: Vec3, tolerance = 1e-9): void {
  expect(actual.x).toBeCloseTo(expected.x, 6)
  expect(actual.y).toBeCloseTo(expected.y, 6)
  expect(actual.z).toBeCloseTo(expected.z, 6)
  expect(Math.abs(length(actual) - 1)).toBeLessThan(1e-6)
  void tolerance
}

function tubeDocument(smooth: boolean, segments: 32 | 8 = 32): ProjectDocument {
  const options: PrimitiveMeshOptions = {
    idPrefix: 'tube',
    segments,
    ...(smooth ? { smoothShading: true } : {}),
  }
  const part = createPart({
    id: 'tube',
    name: 'Tube',
    mesh: createTubeMesh(options),
  })
  return createProject({ id: 'project', name: 'Project', parts: [part] })
}

function cornerNormal(mesh: Mesh, faceId: string, corner: number): Vec3 {
  const normals = computeFaceNormals(mesh)
  const result = normals.cornerByFaceId.get(faceId)
  if (result === undefined) {
    throw new Error(`no corner normals for face ${faceId}`)
  }
  return result[corner]
}

function geometricNormal(mesh: Mesh, faceId: string): Vec3 {
  const normals = computeFaceNormals(mesh)
  const result = normals.geometricByFaceId.get(faceId)
  if (result === undefined) {
    throw new Error(`no geometric normal for face ${faceId}`)
  }
  return result
}

describe('computeFaceNormals', () => {
  it('keeps every face flat (corner = geometric) when nothing is tagged', () => {
    const mesh = createTubeMesh({ idPrefix: 'tube', segments: 32 })
    const normals = computeFaceNormals(mesh)
    expect(normals.cornerByFaceId.size).toBe(mesh.faces.length)
    for (const face of mesh.faces) {
      const geometric = normals.geometricByFaceId.get(face.id)!
      for (const corner of normals.cornerByFaceId.get(face.id)!) {
        expectVecClose(corner, geometric)
      }
    }
  })

  it('smooths a 32-sided tube walls while rims and caps stay flat', () => {
    const mesh = createTubeMesh({
      idPrefix: 'tube',
      segments: 32,
      smoothShading: true,
    })
    const normals = computeFaceNormals(mesh)

    // Adjacent outer walls share one fan normal at their shared vertical
    // edge. Outer loop is [bottom_i, bottom_next, top_next, top_i], so the
    // shared bottom vertex is corner 1 of side 0 and corner 0 of side 1.
    const outer0 = 'tube-face-outer-side-0'
    const outer1 = 'tube-face-outer-side-1'
    const sharedA = normals.cornerByFaceId.get(outer0)![1]
    const sharedB = normals.cornerByFaceId.get(outer1)![0]
    expectVecClose(sharedA, sharedB)
    expectVecClose(
      normals.cornerByFaceId.get(outer0)![2],
      normals.cornerByFaceId.get(outer1)![3],
    )
    // The smooth normal differs from both flat face normals and is radial.
    expect(dot(sharedA, normals.geometricByFaceId.get(outer0)!)).toBeLessThan(0.9999)
    expect(sharedA.y).toBeCloseTo(0, 6)
    expect(Math.hypot(sharedA.x, sharedA.z)).toBeCloseTo(1, 6)

    // Inner walls smooth the same way, also with a horizontal normal.
    const inner0 = cornerNormal(mesh, 'tube-face-inner-side-0', 0)
    expect(inner0.y).toBeCloseTo(0, 6)
    expect(
      dot(inner0, geometricNormal(mesh, 'tube-face-inner-side-0')),
    ).toBeLessThan(0.9999)

    // Rim caps stay exactly flat and keep their axial geometric normal.
    for (const faceId of [
      'tube-face-top-cap-0',
      'tube-face-bottom-cap-0',
      'tube-face-top-cap-7',
    ]) {
      for (const corner of normals.cornerByFaceId.get(faceId)!) {
        expectVecClose(corner, normals.geometricByFaceId.get(faceId)!)
      }
    }
    expect(Math.abs(geometricNormal(mesh, 'tube-face-top-cap-0').y)).toBeCloseTo(1, 6)
  })

  it('does not blend a 90 degree edge even when both faces are smooth', () => {
    const mesh = createTubeMesh({ idPrefix: 'tube', segments: 8 })
    const smoothMesh: Mesh = {
      vertices: mesh.vertices,
      faces: mesh.faces.map((face) => ({ ...face, smoothShading: true as const })),
    }
    // Wall-to-rim is a 90 degree crease: the cap corner stays exactly
    // geometric, and the wall corner at the rim blends only around the
    // wall (its normal stays horizontal, with no cap-axis component).
    expectVecClose(
      cornerNormal(smoothMesh, 'tube-face-top-cap-0', 0),
      geometricNormal(smoothMesh, 'tube-face-top-cap-0'),
    )
    const rimWallCorner = cornerNormal(smoothMesh, 'tube-face-outer-side-0', 3)
    expect(rimWallCorner.y).toBeCloseTo(0, 6)
    expect(
      dot(rimWallCorner, geometricNormal(smoothMesh, 'tube-face-top-cap-0')),
    ).toBeCloseTo(0, 6)

    // A box is the pure case: every adjacent pair meets at 90 degrees, so
    // tagging every face smooth changes no corner normal at all.
    const box = createBoxMesh({ idPrefix: 'box' })
    const smoothBox: Mesh = {
      vertices: box.vertices,
      faces: box.faces.map((face) => ({ ...face, smoothShading: true as const })),
    }
    const normals = computeFaceNormals(smoothBox)
    for (const face of smoothBox.faces) {
      const geometric = normals.geometricByFaceId.get(face.id)!
      for (const corner of normals.cornerByFaceId.get(face.id)!) {
        expectVecClose(corner, geometric)
      }
    }
  })
})

describe('computeFaceNormals angle gate and fans', () => {
  function bookMesh(angleDegrees: number): Mesh {
    const theta = (angleDegrees * Math.PI) / 180
    // Face B traverses the hinge(v0-v1) downward and extends at 180-theta
    // degrees, so its outward normal sits theta degrees from face A's.
    const phi = Math.PI - theta
    const c = { x: Math.cos(phi), y: Math.sin(phi), z: 0 }
    const faces: Face[] = [
      {
        id: 'face-a',
        vertexIds: ['v0', 'v1', 'a', 'b'],
        baseColor: [200, 200, 200, 255],
        textureId: null,
        slot: null,
        uvs: null,
        smoothShading: true,
      },
      {
        id: 'face-b',
        vertexIds: ['v1', 'v0', 'c', 'd'],
        baseColor: [200, 200, 200, 255],
        textureId: null,
        slot: null,
        uvs: null,
        smoothShading: true,
      },
    ]
    return {
      vertices: [
        { id: 'v0', position: { x: 0, y: 0, z: 0 } },
        { id: 'v1', position: { x: 0, y: 0, z: 1 } },
        { id: 'a', position: { x: 1, y: 0, z: 1 } },
        { id: 'b', position: { x: 1, y: 0, z: 0 } },
        { id: 'c', position: c },
        { id: 'd', position: { x: c.x, y: c.y, z: 1 } },
      ],
      faces,
    }
  }

  it('blends across a shared edge at 50 degrees in one shared fan normal', () => {
    const mesh = bookMesh(50)
    const fromA = cornerNormal(mesh, 'face-a', 0)
    const fromB = cornerNormal(mesh, 'face-b', 1)
    expectVecClose(fromA, fromB)
    expect(dot(fromA, geometricNormal(mesh, 'face-a'))).toBeLessThan(0.99)
    expect(dot(fromA, geometricNormal(mesh, 'face-b'))).toBeLessThan(0.99)
  })

  it('keeps a hard crease at 70 degrees', () => {
    const mesh = bookMesh(70)
    expectVecClose(
      cornerNormal(mesh, 'face-a', 0),
      geometricNormal(mesh, 'face-a'),
    )
    expectVecClose(
      cornerNormal(mesh, 'face-b', 1),
      geometricNormal(mesh, 'face-b'),
    )
  })

  it('blends at exactly the 60 degree gate', () => {
    const mesh = bookMesh(60)
    expectVecClose(
      cornerNormal(mesh, 'face-a', 0),
      cornerNormal(mesh, 'face-b', 1),
    )
  })

  it('does not blend into an untagged neighbour', () => {
    const mesh = bookMesh(50)
    const untagged: Mesh = {
      vertices: mesh.vertices,
      faces: mesh.faces.map((face) =>
        face.id === 'face-b'
          ? { ...face, smoothShading: undefined }
          : face,
      ),
    }
    // Deleting via spread keeps the key; compute treats !== true as flat.
    expectVecClose(
      cornerNormal(untagged, 'face-a', 0),
      geometricNormal(untagged, 'face-a'),
    )
  })

  it('blends across a paint seam (different textures, same edge)', () => {
    const mesh = bookMesh(50)
    const seam: Mesh = {
      vertices: mesh.vertices,
      faces: mesh.faces.map((face) =>
        face.id === 'face-a'
          ? {
              ...face,
              textureId: 'tex-a',
              slot: 0,
              uvs: face.vertexIds.map(() => ({ u: 0, v: 0 })),
            }
          : {
              ...face,
              textureId: 'tex-b',
              slot: 1,
              uvs: face.vertexIds.map(() => ({ u: 1, v: 1 })),
            },
      ),
    }
    expectVecClose(
      cornerNormal(seam, 'face-a', 0),
      cornerNormal(seam, 'face-b', 1),
    )
  })

  it('does not blend faces that only touch at a point', () => {
    const mesh = bookMesh(50)
    const split: Mesh = {
      vertices: [
        ...mesh.vertices,
        { id: 'e', position: { x: 2, y: 0, z: 1 } },
        { id: 'f', position: { x: 2, y: 0, z: 0 } },
      ],
      faces: [
        mesh.faces[0],
        {
          id: 'face-c',
          vertexIds: ['v0', 'e', 'f', 'b'],
          baseColor: [200, 200, 200, 255],
          textureId: null,
          slot: null,
          uvs: null,
          smoothShading: true,
        },
      ],
    }
    // face-c shares only v0 (and a coincident b) with face-a and shares no
    // mesh edge with it, so its v0 corner keeps its own geometric normal
    // unless it links through an actual shared edge (v0-b is not an edge
    // of face-a: face-a walks b->v0, face-c walks f->b and v0->e).
    expectVecClose(
      cornerNormal(split, 'face-c', 0),
      geometricNormal(split, 'face-c'),
    )
  })

  it('weights a collinear corner by its straight interior angle', () => {
    const theta = (60 * Math.PI) / 180
    const phi = Math.PI - theta
    const mesh: Mesh = {
      vertices: [
        { id: 'v0', position: { x: 0, y: 0, z: 0 } },
        { id: 'v1', position: { x: 0, y: 0, z: 1 } },
        { id: 'a', position: { x: 1, y: 0, z: 1 } },
        { id: 'b', position: { x: 1, y: 0, z: -1 } },
        { id: 'c', position: { x: 0, y: 0, z: -1 } },
        {
          id: 'd',
          position: { x: Math.cos(phi), y: Math.sin(phi), z: 0 },
        },
        {
          id: 'e',
          position: { x: Math.cos(phi), y: Math.sin(phi), z: 1 },
        },
      ],
      faces: [
        {
          id: 'face-a',
          vertexIds: ['v0', 'v1', 'a', 'b', 'c'],
          baseColor: [200, 200, 200, 255],
          textureId: null,
          slot: null,
          uvs: null,
          smoothShading: true,
        },
        {
          id: 'face-b',
          vertexIds: ['v1', 'v0', 'd', 'e'],
          baseColor: [200, 200, 200, 255],
          textureId: null,
          slot: null,
          uvs: null,
          smoothShading: true,
        },
      ],
    }
    const shared = cornerNormal(mesh, 'face-a', 0)
    expectVecClose(shared, cornerNormal(mesh, 'face-b', 1))
    // Equal weights would sit 30 degrees from face-a; the straight-angle
    // weight (pi vs pi/2) pulls the fan normal closer to face-a.
    const angleFromA = Math.acos(
      Math.min(1, Math.max(-1, dot(shared, geometricNormal(mesh, 'face-a')))),
    )
    expect(angleFromA).toBeGreaterThan(0)
    expect(angleFromA).toBeLessThan((25 * Math.PI) / 180)
  })

  it('falls back to geometric normals for a degenerate zero-weight fan', () => {
    const theta = (50 * Math.PI) / 180
    const phi = Math.PI - theta
    const c = { x: Math.cos(phi), y: Math.sin(phi), z: 0 }
    const mesh: Mesh = {
      vertices: [
        { id: 'v0', position: { x: 0, y: 0, z: 0 } },
        { id: 'v1', position: { x: 0, y: 0, z: 1 } },
        { id: 'a', position: { x: 1, y: 0, z: 1 } },
        { id: 'b', position: { x: 1, y: 0, z: 0 } },
        { id: 'c', position: c },
        { id: 'd', position: { x: c.x, y: c.y, z: 1 } },
      ],
      faces: [
        {
          id: 'face-a',
          // Duplicated v0: both v0 corners have a zero-length neighbour
          // edge, so their interior-angle weights are zero.
          vertexIds: ['v0', 'v0', 'v1', 'a', 'b'],
          baseColor: [200, 200, 200, 255],
          textureId: null,
          slot: null,
          uvs: null,
          smoothShading: true,
        },
        {
          id: 'face-b',
          vertexIds: ['v1', 'v0', 'v0', 'c', 'd'],
          baseColor: [200, 200, 200, 255],
          textureId: null,
          slot: null,
          uvs: null,
          smoothShading: true,
        },
      ],
    }
    expectVecClose(
      cornerNormal(mesh, 'face-a', 1),
      geometricNormal(mesh, 'face-a'),
    )
    expectVecClose(
      cornerNormal(mesh, 'face-b', 1),
      geometricNormal(mesh, 'face-b'),
    )
  })
})

describe('setFaceSmoothShading', () => {
  it('toggles a 32-sided tube between flat and smooth and back', () => {
    const flat = tubeDocument(false)
    const sideIds = flat.parts[0].mesh.faces
      .filter((face) => face.id.includes('-side-'))
      .map((face) => face.id)

    const smooth = setFaceSmoothShading(flat, 'tube', sideIds, true)
    expect(smooth).not.toBe(flat)
    for (const face of smooth.parts[0].mesh.faces) {
      if (sideIds.includes(face.id)) {
        expect(face.smoothShading).toBe(true)
      } else {
        expect(face.smoothShading).toBeUndefined()
        expect('smoothShading' in face).toBe(false)
      }
    }
    // Loops, colours and vertex order are untouched by the toggle.
    expect(smooth.parts[0].mesh.faces.map((f) => f.vertexIds)).toEqual(
      flat.parts[0].mesh.faces.map((f) => f.vertexIds),
    )
    expect(smooth.parts[0].mesh.vertices).toBe(flat.parts[0].mesh.vertices)

    const direct = tubeDocument(true)
    expect(computeFaceNormals(smooth.parts[0].mesh).cornerByFaceId).toEqual(
      computeFaceNormals(direct.parts[0].mesh).cornerByFaceId,
    )

    const back = setFaceSmoothShading(smooth, 'tube', sideIds, false)
    for (const face of back.parts[0].mesh.faces) {
      expect('smoothShading' in face).toBe(false)
    }
    expect(back.parts[0].mesh.faces).toEqual(flat.parts[0].mesh.faces)

    // No-op requests return the identical snapshot.
    expect(setFaceSmoothShading(back, 'tube', sideIds, false)).toBe(back)
    expect(setFaceSmoothShading(smooth, 'tube', sideIds, true)).toBe(smooth)
  })

  it('preserves twoSided while toggling smooth, and paints identically', () => {
    const flat = tubeDocument(false)
    const withTwoSided: ProjectDocument = {
      ...flat,
      parts: flat.parts.map((part) => ({
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face, index) =>
            index === 0 ? { ...face, twoSided: true as const } : face,
          ),
        },
      })),
    }
    const painted = allocateUv(withTwoSided, 'tube', [
      withTwoSided.parts[0].mesh.faces[4].id,
    ]).document
    const pixelsBefore = painted.textures.map((t) => [...t.pixels])
    const uvsBefore = painted.parts[0].mesh.faces.map((f) =>
      f.uvs === null ? null : f.uvs.map((uv) => ({ ...uv })),
    )

    const toggled = setFaceSmoothShading(
      painted,
      'tube',
      painted.parts[0].mesh.faces.map((f) => f.id),
      true,
    )
    expect(toggled.parts[0].mesh.faces[0].twoSided).toBe(true)
    expect(toggled.parts[0].mesh.faces[0].smoothShading).toBe(true)
    expect(toggled.textures).toBe(painted.textures)
    expect(toggled.textures.map((t) => [...t.pixels])).toEqual(pixelsBefore)
    expect(
      toggled.parts[0].mesh.faces.map((f) =>
        f.uvs === null ? null : f.uvs.map((uv) => ({ ...uv })),
      ),
    ).toEqual(uvsBefore)

    const session = new EditorSession(painted)
    expect(session.apply(setFaceSmoothShadingEdit('tube', ['tube-face-outer-side-0'], true))).toBe(true)
    expect(session.revision).toBe(1)
    session.undo()
    expect(session.document).toBe(painted)
  })

  it('rejects unknown parts, faces and empty selections', () => {
    const doc = tubeDocument(false)
    expect(() => setFaceSmoothShading(doc, 'nope', ['x'], true)).toThrow(
      'unknown part',
    )
    expect(() => setFaceSmoothShading(doc, 'tube', [], true)).toThrow(
      'at least one face',
    )
    expect(() =>
      setFaceSmoothShading(doc, 'tube', ['missing-face'], true),
    ).toThrow('unknown face')
  })

  it('resolves whole-part scope only when no faces are selected', () => {
    const doc = tubeDocument(false)
    const part = doc.parts[0]
    expect(resolveFaceShadingScope(part, ['tube-face-top-cap-0'])).toEqual([
      'tube-face-top-cap-0',
    ])
    expect(resolveFaceShadingScope(part, [])).toEqual(
      part.mesh.faces.map((f) => f.id),
    )
    expect(resolveFaceShadingScope(part, ['gone'])).toEqual(
      part.mesh.faces.map((f) => f.id),
    )
  })
})

describe('authored flags through existing edits', () => {
  it('duplicate and mirror keep flags and smooth topology', () => {
    const smoothPainted = allocateUv(tubeDocument(true), 'tube', [
      'tube-face-outer-side-0',
    ]).document
    // Mark one rim two-sided to prove both flags travel.
    const source: ProjectDocument = {
      ...smoothPainted,
      parts: smoothPainted.parts.map((part) => ({
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face) =>
            face.id === 'tube-face-top-cap-0'
              ? { ...face, twoSided: true as const }
              : face,
          ),
        },
      })),
    }

    const copy = duplicatePart(source, 'tube')
    const copied = copy.document.parts.find((p) => p.id === copy.partId)!
    expect(
      copied.mesh.faces.filter((f) => f.smoothShading === true),
    ).toHaveLength(source.parts[0].mesh.faces.filter((f) => f.smoothShading === true).length)
    expect(
      copied.mesh.faces.find((f) => f.twoSided === true)?.id,
    ).toBeDefined()
    // Duplicate geometry is identical, so derived normals match the source
    // face-for-face in document order (ids differ, values must not).
    expect(
      [...computeFaceNormals(copied.mesh).cornerByFaceId.values()],
    ).toEqual(
      [...computeFaceNormals(source.parts[0].mesh).cornerByFaceId.values()],
    )

    const mirrored = mirrorPart(source, 'tube', 'x')
    const mirror = mirrored.document.parts.find((p) => p.id === mirrored.partId)!
    expect(
      mirror.mesh.faces.filter((f) => f.smoothShading === true),
    ).toHaveLength(source.parts[0].mesh.faces.filter((f) => f.smoothShading === true).length)
    expect(mirror.mesh.faces.some((f) => f.twoSided === true)).toBe(true)
    // Mirrored smooth normals stay horizontal/radial on the outer wall and
    // adjacent walls still share a fan normal at their shared edge.
    const normals = computeFaceNormals(mirror.mesh)
    const bySource = new Map(
      source.parts[0].mesh.faces.map((face) => [
        mirrored.faceIdBySourceId.get(face.id),
        face.id,
      ]),
    )
    void bySource
    const outerId = mirrored.faceIdBySourceId.get('tube-face-outer-side-0')!
    const outerNextId = mirrored.faceIdBySourceId.get('tube-face-outer-side-1')!
    const outer = normals.cornerByFaceId.get(outerId)!
    const outerNext = normals.cornerByFaceId.get(outerNextId)!
    expect(outer[0].y).toBeCloseTo(0, 6)
    expect(outerNext[0].y).toBeCloseTo(0, 6)
    // Mirrored loops are reversed ([top_i, top_next, bottom_next,
    // bottom_i]), so the shared ring vertices are corner 1/0 (top) and
    // corner 2/3 (bottom) across the two sides, and fan normals agree.
    expectVecClose(outer[1], outerNext[0])
    expectVecClose(outer[2], outerNext[3])
  })

  it('pull and inset keep flags on the retained face and start new faces flat', () => {
    const base = tubeDocument(true)
    const faceId = 'tube-face-outer-side-0'
    const pulled = pullFace(base, 'tube', faceId, 0.25)
    const pulledPart = pulled.document.parts[0]
    const cap = pulledPart.mesh.faces.find((f) => f.id === faceId)!
    expect(cap.smoothShading).toBe(true)
    // Pull still travels along the geometric face normal (radial here),
    // never along a smoothed corner normal.
    const geometric = geometricNormal(base.parts[0].mesh, faceId)
    const original = base.parts[0].mesh.vertices.find(
      (vertex) =>
        vertex.id ===
        base.parts[0].mesh.faces.find((face) => face.id === faceId)!.vertexIds[0],
    )!.position
    const capVertex = pulledPart.mesh.vertices.find(
      (vertex) => vertex.id === cap.vertexIds[0],
    )!.position
    expect(capVertex.x).toBeCloseTo(original.x + geometric.x * 0.25, 6)
    expect(capVertex.y).toBeCloseTo(original.y + geometric.y * 0.25, 6)
    expect(capVertex.z).toBeCloseTo(original.z + geometric.z * 0.25, 6)
    for (const sideId of pulled.sideFaceIds) {
      const side = pulledPart.mesh.faces.find((f) => f.id === sideId)!
      expect('smoothShading' in side).toBe(false)
    }

    const inset = insetFace(base, 'tube', faceId)
    const insetPart = inset.document.parts[0]
    expect(
      insetPart.mesh.faces.find((f) => f.id === faceId)!.smoothShading,
    ).toBe(true)
    for (const borderId of inset.borderFaceIds) {
      expect(
        'smoothShading' in insetPart.mesh.faces.find((f) => f.id === borderId)!,
      ).toBe(false)
    }
  })

  it('join faces preserves agreed flags and rejects mixed merges', () => {
    const smooth = tubeDocument(true)
    // Two coplanar rim caps on a cylinder merge cleanly; use tube top caps
    // 0 and 1 (adjacent annular quads are coplanar).
    const doc: ProjectDocument = {
      ...smooth,
      parts: smooth.parts.map((part) => ({
        ...part,
        mesh: {
          ...part.mesh,
          faces: part.mesh.faces.map((face) =>
            face.id === 'tube-face-top-cap-0' ||
            face.id === 'tube-face-top-cap-1'
              ? { ...face, smoothShading: true as const }
              : face,
          ),
        },
      })),
    }
    const joined = joinFaces(doc, 'tube', [
      'tube-face-top-cap-0',
      'tube-face-top-cap-1',
    ])
    const merged = joined.parts[0].mesh.faces.find(
      (f) => f.id === 'tube-face-top-cap-0',
    )!
    expect(merged.smoothShading).toBe(true)
    expect(merged.textureId).not.toBeNull()

    expect(() =>
      joinFaces(doc, 'tube', ['tube-face-top-cap-0', 'tube-face-top-cap-2']),
    ).toThrow(/different authored shading/)

    // The paint-preserving automatic merge path shares the same gate, so
    // Simplify skips mixed components instead of merging them.
    expect(() =>
      joinSolidFaces(doc, 'tube', [
        'tube-face-top-cap-0',
        'tube-face-top-cap-2',
      ]),
    ).toThrow(/different authored shading/)
    const solidJoined = joinSolidFaces(doc, 'tube', [
      'tube-face-top-cap-0',
      'tube-face-top-cap-1',
    ])
    expect(
      solidJoined.parts[0].mesh.faces.find(
        (f) => f.id === 'tube-face-top-cap-0',
      )!.smoothShading,
    ).toBe(true)
  })
})
