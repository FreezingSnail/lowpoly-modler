import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type Face,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type TextureRecord,
  type Uv,
} from './document'
import { allocateUv } from '../paint/allocateUv'
import { fillFaceInDocument } from '../paint/fillFace'
import {
  probeSelectedEdgeLength,
  resizeCap,
  resizeCapEdit,
  resizeEdgeLength,
  resizeEdgeLengthEdit,
  selectedEdgeLength,
  translateVertices,
  translateVerticesEdit,
  moveVerticesProportionally,
} from './editCorners'
import { createBoxMesh, createCylinderMesh } from './primitives'
import { EditorSession } from './session'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'

function mappedFace(
  source: Face,
  textureId: string,
  uvs: Uv[],
): MappedFace {
  return {
    id: source.id,
    vertexIds: [...source.vertexIds],
    baseColor: source.baseColor,
    textureId,
    slot: 0,
    uvs,
  }
}

function boxUvs(): Uv[] {
  return [
    { u: 0, v: 0 },
    { u: 1, v: 0 },
    { u: 1, v: 1 },
    { u: 0, v: 1 },
  ]
}

function cylinderUvs(count: number): Uv[] {
  return Array.from({ length: count }, (_, index) => ({
    u: index / count,
    v: (index % 2) / 2,
  }))
}

function mappedBoxPart(id: string, textureId: string): PartRecord {
  const mesh = createBoxMesh({ idPrefix: id })
  const front = mesh.faces.find((face) => face.id === `${id}-face-front`)!
  return createPart({
    id,
    name: id,
    mesh: {
      vertices: mesh.vertices,
      faces: mesh.faces.map((face) =>
        face.id === front.id ? mappedFace(face, textureId, boxUvs()) : face,
      ),
    },
  })
}

function mappedCylinderPart(id: string, textureId: string): PartRecord {
  const mesh = createCylinderMesh({ idPrefix: id })
  const cap = mesh.faces.find((face) => face.id === `${id}-face-top-cap`)!
  return createPart({
    id,
    name: id,
    mesh: {
      vertices: mesh.vertices,
      faces: mesh.faces.map((face) =>
        face.id === cap.id
          ? mappedFace(face, textureId, cylinderUvs(face.vertexIds.length))
          : face,
      ),
    },
  })
}

function textureRecord(id: string, ownerPartId: string): TextureRecord {
  return {
    id,
    ownerPartId,
    width: 2,
    height: 2,
    pixels: Uint8Array.of(
      255, 255, 255, 255,
      255, 0, 0, 255,
      0, 255, 0, 255,
      0, 0, 255, 255,
    ),
  }
}

function createMappedDocument(): ProjectDocument {
  const box = mappedBoxPart('box', 'texture-shared')
  const cylinder = mappedCylinderPart('cylinder', 'texture-shared')
  return createProject({
    id: 'project-shape',
    name: 'Shape edits',
    parts: [box, cylinder],
    textures: [textureRecord('texture-shared', box.id)],
  })
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`missing part ${partId}`)
  }
  return part
}

describe('moveVerticesProportionally', () => {
  it('uses connected distance falloff, mirrors local X displacement, and preserves mesh and paint', () => {
    const start = createMappedDocument()
    const part = findPart(start, 'box')
    const seed = part.mesh.vertices.find((vertex) => vertex.position.x > 0 && vertex.position.y > 0 && vertex.position.z > 0)!
    const result = moveVerticesProportionally(start, 'box', [seed.id], { x: 0.1, y: -0.2, z: 0 }, { radius: 2, symmetry: true })
    const movedPart = findPart(result.document, 'box')
    const movedSeed = movedPart.mesh.vertices.find((vertex) => vertex.id === seed.id)!
    const mirrorId = part.mesh.vertices.find((vertex) => Math.abs(vertex.position.x + seed.position.x) < 1e-9 && vertex.position.y === seed.position.y && vertex.position.z === seed.position.z)!.id
    const mirrored = movedPart.mesh.vertices.find((vertex) => vertex.id === mirrorId)!
    expect(movedSeed.position.x).toBeGreaterThan(seed.position.x)
    expect(mirrored.position.x).toBeCloseTo(-movedSeed.position.x)
    expect(movedSeed.position.y).toBeLessThan(seed.position.y)
    expect(movedPart.mesh.faces).toBe(part.mesh.faces)
    expect(result.document.textures).toBe(start.textures)
    expect(result.unmatchedSymmetryVertexIds).toEqual([])
  })

  it('reports unmatched reflected vertices and rejects invalid radius', () => {
    const start = createMappedDocument()
    const part = findPart(start, 'box')
    const seed = part.mesh.vertices.find((vertex) => vertex.position.x > 0)!
    const mirrorId = part.mesh.vertices.find((vertex) => Math.abs(vertex.position.x + seed.position.x) < 1e-9 && vertex.position.y === seed.position.y && vertex.position.z === seed.position.z)!.id
    const modified = { ...start, parts: start.parts.map((candidate) => candidate.id === 'box' ? { ...candidate, mesh: { ...candidate.mesh, vertices: candidate.mesh.vertices.filter((vertex) => vertex.id !== mirrorId) } } : candidate) }
    const result = moveVerticesProportionally(modified, 'box', [seed.id], { x: 0, y: 0.1, z: 0 }, { radius: 1, symmetry: true })
    expect(result.unmatchedSymmetryVertexIds).toContain(seed.id)
    expect(() => moveVerticesProportionally(start, 'box', [seed.id], { x: 0, y: 1, z: 0 }, { radius: 0, symmetry: false })).toThrow(/radius/)
  })
})

describe('translateVertices', () => {
  it('lowers both front top box corners in one edit and keeps identity intact', () => {
    const start = createMappedDocument()
    const beforeBox = findPart(start, 'box')
    const beforeCylinder = findPart(start, 'cylinder')
    const beforeFront = beforeBox.mesh.faces.find(
      (face) => face.id === 'box-face-front',
    )!
    const beforeUvs = beforeFront.textureId === null ? null : beforeFront.uvs

    const next = translateVertices(
      start,
      'box',
      ['box-vertex-6', 'box-vertex-7'],
      { x: 0, y: -0.25, z: 0 },
    )

    const box = findPart(next, 'box')
    const positions = new Map(
      box.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
    )

    expect(positions.get('box-vertex-6')).toEqual({ x: 0.5, y: 0.25, z: 0.5 })
    expect(positions.get('box-vertex-7')).toEqual({ x: -0.5, y: 0.25, z: 0.5 })

    // Every other corner keeps its exact position.
    for (const beforeVertex of beforeBox.mesh.vertices) {
      if (
        beforeVertex.id === 'box-vertex-6' ||
        beforeVertex.id === 'box-vertex-7'
      ) {
        continue
      }
      expect(positions.get(beforeVertex.id)).toEqual(beforeVertex.position)
    }

    // Face identity, corner order, UVs, and texture bytes are unchanged.
    expect(box.mesh.faces.map((face) => face.id)).toEqual(
      beforeBox.mesh.faces.map((face) => face.id),
    )
    const afterFront = box.mesh.faces.find(
      (face) => face.id === 'box-face-front',
    )!
    expect(afterFront.vertexIds).toEqual(beforeFront.vertexIds)
    expect(afterFront.textureId).toBe('texture-shared')
    expect(afterFront.textureId === null ? null : afterFront.uvs).toBe(beforeUvs)
    expect(next.textures).toBe(start.textures)
    expect(next.textures[0].pixels).toBe(start.textures[0].pixels)
    expect(findPart(next, 'cylinder')).toBe(beforeCylinder)
  })

  it('applies and undoes as one session step', () => {
    const start = createMappedDocument()
    const session = new EditorSession(start)

    expect(
      session.apply(
        translateVerticesEdit(
          'box',
          ['box-vertex-6', 'box-vertex-7'],
          { x: 0, y: -0.5, z: 0 },
        ),
      ),
    ).toBe(true)
    expect(session.canUndo).toBe(true)

    const moved = findPart(session.document, 'box').mesh.vertices.find(
      (vertex) => vertex.id === 'box-vertex-6',
    )!
    expect(moved.position.y).toBeCloseTo(0, 10)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })
})

describe('resizeCap', () => {
  it('scales a cylinder cap toward its centre and leaves the opposite end', () => {
    const start = createMappedDocument()
    const beforeCylinder = findPart(start, 'cylinder')
    const beforeBox = findPart(start, 'box')
    const beforeCap = beforeCylinder.mesh.faces.find(
      (face) => face.id === 'cylinder-face-top-cap',
    )!
    const beforeUvs = beforeCap.textureId === null ? null : beforeCap.uvs

    const next = resizeCap(start, 'cylinder', 'cylinder-face-top-cap', 0.5)

    const cylinder = findPart(next, 'cylinder')
    const vertices = new Map(
      cylinder.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
    )

    for (let index = 0; index < 8; index += 1) {
      const top = vertices.get(`cylinder-vertex-top-${index}`)!
      expect(Math.hypot(top.x, top.z)).toBeCloseTo(0.25, 10)
      expect(top.y).toBeCloseTo(0.5, 10)

      const beforeBottom = beforeCylinder.mesh.vertices.find(
        (vertex) => vertex.id === `cylinder-vertex-bottom-${index}`,
      )!
      // The opposite cap is the exact same vertex record.
      expect(cylinder.mesh.vertices.find((vertex) => vertex.id === beforeBottom.id)).toBe(
        beforeBottom,
      )
    }

    expect(cylinder.mesh.faces.map((face) => face.id)).toEqual(
      beforeCylinder.mesh.faces.map((face) => face.id),
    )
    const afterCap = cylinder.mesh.faces.find(
      (face) => face.id === 'cylinder-face-top-cap',
    )!
    expect(afterCap.vertexIds).toEqual(beforeCap.vertexIds)
    expect(afterCap.textureId === null ? null : afterCap.uvs).toBe(beforeUvs)
    expect(next.textures).toBe(start.textures)
    expect(next.textures[0].pixels).toBe(start.textures[0].pixels)
    expect(findPart(next, 'box')).toBe(beforeBox)
  })

  it('keeps a textured cap mapping identical through both edits', () => {
    const start = createMappedDocument()
    const beforeUvs = findPart(start, 'box').mesh.faces.find(
      (face) => face.id === 'box-face-front',
    )!.uvs
    const beforePixels = start.textures[0].pixels

    const moved = translateVertices(start, 'box', ['box-vertex-6'], {
      x: 0,
      y: -0.1,
      z: 0,
    })
    const scaled = resizeCap(
      moved,
      'cylinder',
      'cylinder-face-top-cap',
      0.75,
    )

    expect(
      findPart(scaled, 'box').mesh.faces.find(
        (face) => face.id === 'box-face-front',
      )!.uvs,
    ).toBe(beforeUvs)
    expect(scaled.textures[0].pixels).toBe(beforePixels)
    expect([...scaled.textures[0].pixels]).toEqual([...beforePixels])
  })

  it('applies and undoes as one session step', () => {
    const start = createMappedDocument()
    const session = new EditorSession(start)

    expect(
      session.apply(
        resizeCapEdit('cylinder', 'cylinder-face-top-cap', 0.5),
      ),
    ).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })
})

describe('invalid edits', () => {
  it('rejects malformed translations before changing the document', () => {
    const start = createMappedDocument()
    const session = new EditorSession(start)

    expect(() =>
      translateVertices(start, 'box', [], { x: 0, y: -1, z: 0 }),
    ).toThrow('empty vertex selection')
    expect(() =>
      translateVertices(start, 'box', ['box-vertex-6', 'box-vertex-6'], {
        x: 0,
        y: -1,
        z: 0,
      }),
    ).toThrow('duplicate vertex ids')
    expect(() =>
      translateVertices(start, 'missing', ['box-vertex-6'], {
        x: 0,
        y: -1,
        z: 0,
      }),
    ).toThrow('unknown part')
    expect(() =>
      translateVertices(start, 'box', ['box-vertex-missing'], {
        x: 0,
        y: -1,
        z: 0,
      }),
    ).toThrow('unknown vertex')
    expect(() =>
      translateVertices(start, 'box', ['box-vertex-6'], {
        x: Number.NaN,
        y: 0,
        z: 0,
      }),
    ).toThrow('finite number')

    expect(() =>
      session.apply(
        translateVerticesEdit('box', ['box-vertex-missing'], {
          x: 0,
          y: -1,
          z: 0,
        }),
      ),
    ).toThrow('unknown vertex')
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects malformed cap resizes before changing the document', () => {
    const start = createMappedDocument()
    const session = new EditorSession(start)

    expect(() =>
      resizeCap(start, 'missing', 'cylinder-face-top-cap', 0.5),
    ).toThrow('unknown part')
    expect(() =>
      resizeCap(start, 'cylinder', 'missing-face', 0.5),
    ).toThrow('unknown face')
    expect(() =>
      resizeCap(start, 'cylinder', 'cylinder-face-top-cap', 0),
    ).toThrow('greater than zero')
    expect(() =>
      resizeCap(start, 'cylinder', 'cylinder-face-top-cap', -0.5),
    ).toThrow('greater than zero')
    expect(() =>
      resizeCap(start, 'cylinder', 'cylinder-face-top-cap', Number.POSITIVE_INFINITY),
    ).toThrow('finite number')

    expect(() =>
      session.apply(
        resizeCapEdit('cylinder', 'cylinder-face-top-cap', Number.NaN),
      ),
    ).toThrow('finite number')
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})

const AWNING_FRONT: readonly [string, string] = [
  'awning-vertex-front-left',
  'awning-vertex-front-right',
]

/** Painted 2 x 1 horizontal awning quad; the front edge is 2 units long. */
function paintedAwningDocument(): ProjectDocument {
  const vertices = [
    { id: 'awning-vertex-front-left', position: { x: -1, y: 0, z: 0.5 } },
    { id: 'awning-vertex-front-right', position: { x: 1, y: 0, z: 0.5 } },
    { id: 'awning-vertex-back-right', position: { x: 1, y: 0, z: -0.5 } },
    { id: 'awning-vertex-back-left', position: { x: -1, y: 0, z: -0.5 } },
  ]
  const start = createProject({
    id: 'project-awning',
    name: 'Awning',
    parts: [
      createPart({
        id: 'awning',
        name: 'Awning',
        mesh: {
          vertices,
          faces: [
            {
              id: 'awning-face-top',
              vertexIds: vertices.map((vertex) => vertex.id),
              baseColor: [200, 200, 200, 255],
              textureId: null,
              slot: null,
              uvs: null,
            },
          ],
        },
      }),
    ],
  })
  const allocated = allocateUv(start, 'awning', ['awning-face-top']).document
  return fillFaceInDocument(allocated, 'awning-face-top', [220, 40, 30, 255])
}

function awningWithExtraFace(
  extraVertexId: string,
  extraPosition: { x: number; y: number; z: number },
  extraLoop: string[],
): ProjectDocument {
  const base = paintedAwningDocument()
  const part = findPart(base, 'awning')
  return createProject({
    ...base,
    parts: [
      {
        ...part,
        mesh: {
          vertices: [
            ...part.mesh.vertices,
            { id: extraVertexId, position: extraPosition },
          ],
          faces: [
            ...part.mesh.faces,
            {
              id: 'awning-face-extra',
              vertexIds: extraLoop,
              baseColor: [200, 200, 200, 255],
              textureId: null,
              slot: null,
              uvs: null,
            },
          ],
        },
      },
    ],
  })
}

function vertexPosition(
  document: ProjectDocument,
  partId: string,
  vertexId: string,
): { x: number; y: number; z: number } {
  return findPart(document, partId).mesh.vertices.find(
    (vertex) => vertex.id === vertexId,
  )!.position
}

describe('resizeEdgeLength', () => {
  it('narrows a painted awning front edge 2 to 1 about its midpoint', () => {
    const start = paintedAwningDocument()
    const beforePart = findPart(start, 'awning')
    const beforeFace = beforePart.mesh.faces[0]

    // Reversed selection order canonicalizes to the same centered edit.
    const next = resizeEdgeLength(
      start,
      'awning',
      [AWNING_FRONT[1], AWNING_FRONT[0]],
      1,
    )

    expect(vertexPosition(next, 'awning', AWNING_FRONT[0])).toEqual({
      x: -0.5,
      y: 0,
      z: 0.5,
    })
    expect(vertexPosition(next, 'awning', AWNING_FRONT[1])).toEqual({
      x: 0.5,
      y: 0,
      z: 0.5,
    })
    // The opposite (back) edge keeps its exact vertex records and length.
    expect(
      findPart(next, 'awning').mesh.vertices.find(
        (vertex) => vertex.id === 'awning-vertex-back-right',
      ),
    ).toBe(
      beforePart.mesh.vertices.find(
        (vertex) => vertex.id === 'awning-vertex-back-right',
      ),
    )
    expect(
      selectedEdgeLength(next, 'awning', [
        'awning-vertex-back-left',
        'awning-vertex-back-right',
      ]),
    ).toBe(2)

    // Identity, UVs, paint bytes, and the part transform are untouched.
    const afterFace = findPart(next, 'awning').mesh.faces[0]
    expect(afterFace.id).toBe(beforeFace.id)
    expect(afterFace.vertexIds).toEqual(beforeFace.vertexIds)
    expect(afterFace.textureId).toBe(beforeFace.textureId)
    expect(
      afterFace.textureId === null ? null : afterFace.uvs,
    ).toBe(beforeFace.textureId === null ? null : beforeFace.uvs)
    expect(next.textures).toBe(start.textures)
    const afterPart = findPart(next, 'awning')
    expect(afterPart.rotation).toBe(beforePart.rotation)
    expect(afterPart.scale).toBe(beforePart.scale)
    expect(afterPart.position).toBe(beforePart.position)
  })

  it('reports the current length through the non-throwing probe', () => {
    const start = paintedAwningDocument()
    const probe = probeSelectedEdgeLength(start, 'awning', AWNING_FRONT)
    expect(probe.ok).toBe(true)
    if (probe.ok) {
      expect(probe.currentLength).toBe(2)
      expect(probe.midpoint).toEqual({ x: 0, y: 0, z: 0.5 })
    }
    expect(selectedEdgeLength(start, 'awning', AWNING_FRONT)).toBe(2)
    const diagonal = probeSelectedEdgeLength(start, 'awning', [
      'awning-vertex-front-left',
      'awning-vertex-back-right',
    ])
    expect(diagonal.ok).toBe(false)
  })

  it('returns the input document for a no-op length', () => {
    const start = paintedAwningDocument()
    expect(resizeEdgeLength(start, 'awning', AWNING_FRONT, 2)).toBe(start)

    const session = new EditorSession(start)
    expect(
      session.apply(resizeEdgeLengthEdit('awning', AWNING_FRONT, 2)),
    ).toBe(false)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document).toBe(start)
  })

  it('applies as one session step and undoes and redoes cleanly', () => {
    const start = paintedAwningDocument()
    const session = new EditorSession(start)

    expect(
      session.apply(resizeEdgeLengthEdit('awning', AWNING_FRONT, 1)),
    ).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.canUndo).toBe(true)
    expect(selectedEdgeLength(session.document, 'awning', AWNING_FRONT)).toBe(1)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)

    expect(session.redo()).toBe(true)
    expect(selectedEdgeLength(session.document, 'awning', AWNING_FRONT)).toBe(1)
  })

  it('reshapes every face sharing a box corner pair', () => {
    const start = createMappedDocument()
    const beforeBox = findPart(start, 'box')

    const next = resizeEdgeLength(
      start,
      'box',
      ['box-vertex-6', 'box-vertex-7'],
      0.5,
    )

    expect(vertexPosition(next, 'box', 'box-vertex-6')).toEqual({
      x: 0.25,
      y: 0.5,
      z: 0.5,
    })
    expect(vertexPosition(next, 'box', 'box-vertex-7')).toEqual({
      x: -0.25,
      y: 0.5,
      z: 0.5,
    })
    // Unselected corners keep their exact records; loops keep their ids.
    for (const beforeVertex of beforeBox.mesh.vertices) {
      if (
        beforeVertex.id === 'box-vertex-6' ||
        beforeVertex.id === 'box-vertex-7'
      ) {
        continue
      }
      expect(
        findPart(next, 'box').mesh.vertices.find(
          (vertex) => vertex.id === beforeVertex.id,
        ),
      ).toBe(beforeVertex)
    }
    expect(findPart(next, 'box').mesh.faces.map((face) => face.id)).toEqual(
      beforeBox.mesh.faces.map((face) => face.id),
    )
    expect(findPart(next, 'box').mesh.faces.map((face) => face.vertexIds)).toEqual(
      beforeBox.mesh.faces.map((face) => face.vertexIds),
    )
  })

  it('edits in part-local units on a rotated and scaled part', () => {
    const start = paintedAwningDocument()
    const rotated: ProjectDocument = {
      ...start,
      parts: start.parts.map((candidate) =>
        candidate.id === 'awning'
          ? {
              ...candidate,
              rotation: {
                x: 0,
                y: Math.sin(Math.PI / 8),
                z: 0,
                w: Math.cos(Math.PI / 8),
              },
              scale: { x: 2, y: 3, z: 4 },
              position: { x: 5, y: 6, z: 7 },
            }
          : candidate,
      ),
    }

    const next = resizeEdgeLength(rotated, 'awning', AWNING_FRONT, 1)

    // Local endpoints match the unrotated edit exactly...
    expect(vertexPosition(next, 'awning', AWNING_FRONT[0])).toEqual({
      x: -0.5,
      y: 0,
      z: 0.5,
    })
    expect(vertexPosition(next, 'awning', AWNING_FRONT[1])).toEqual({
      x: 0.5,
      y: 0,
      z: 0.5,
    })
    // ...and the world placement is carried untouched.
    const afterPart = findPart(next, 'awning')
    expect(afterPart.rotation).toEqual(
      findPart(rotated, 'awning').rotation,
    )
    expect(afterPart.scale).toEqual({ x: 2, y: 3, z: 4 })
    expect(afterPart.position).toEqual({ x: 5, y: 6, z: 7 })
  })

  it('scales its tolerances with a tiny patch', () => {
    const start = paintedAwningDocument()
    const tiny: ProjectDocument = {
      ...start,
      parts: start.parts.map((part) => ({
        ...part,
        mesh: {
          ...part.mesh,
          vertices: part.mesh.vertices.map((vertex) => ({
            ...vertex,
            position: {
              x: vertex.position.x * 0.001,
              y: vertex.position.y * 0.001,
              z: vertex.position.z * 0.001,
            },
          })),
        },
      })),
    }

    const next = resizeEdgeLength(tiny, 'awning', AWNING_FRONT, 0.001)

    expect(
      selectedEdgeLength(next, 'awning', AWNING_FRONT),
    ).toBeCloseTo(0.001, 12)
  })

  it('survives a save and reopen round trip', () => {
    const start = paintedAwningDocument()
    const session = new EditorSession(start)
    expect(
      session.apply(resizeEdgeLengthEdit('awning', AWNING_FRONT, 1)),
    ).toBe(true)

    const reopened = decodeProjectArchive(
      encodeProjectArchive(session.document),
    )

    expect(vertexPosition(reopened, 'awning', AWNING_FRONT[0])).toEqual({
      x: -0.5,
      y: 0,
      z: 0.5,
    })
    expect(selectedEdgeLength(reopened, 'awning', AWNING_FRONT)).toBe(1)
    expect(reopened.textures[0].pixels).toEqual(
      session.document.textures[0].pixels,
    )
    expect(new EditorSession(reopened).canUndo).toBe(false)
  })

  it('rejects non-edge and malformed selections before changing anything', () => {
    const start = paintedAwningDocument()
    const session = new EditorSession(start)
    const back = 'awning-vertex-back-right'

    expect(() => resizeEdgeLength(start, 'awning', [AWNING_FRONT[0]], 1)).toThrow(
      'Select two points on one edge',
    )
    expect(() =>
      resizeEdgeLength(start, 'awning', [...AWNING_FRONT, back], 1),
    ).toThrow('Select two points on one edge')
    expect(() =>
      resizeEdgeLength(
        start,
        'awning',
        [AWNING_FRONT[0], AWNING_FRONT[0]],
        1,
      ),
    ).toThrow('distinct points on one edge')
    expect(() =>
      resizeEdgeLength(start, 'awning', ['awning-vertex-missing', AWNING_FRONT[1]], 1),
    ).toThrow('unknown vertex')
    expect(() => resizeEdgeLength(start, 'missing', AWNING_FRONT, 1)).toThrow(
      'unknown part',
    )
    // Diagonal corners of the awning quad are not an edge.
    expect(() =>
      resizeEdgeLength(
        start,
        'awning',
        [AWNING_FRONT[0], back],
        1,
      ),
    ).toThrow('do not form an edge')

    expect(() =>
      session.apply(
        resizeEdgeLengthEdit('awning', [AWNING_FRONT[0], back], 1),
      ),
    ).toThrow('do not form an edge')
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects non-finite and non-positive lengths', () => {
    const start = paintedAwningDocument()
    for (const length of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        resizeEdgeLength(start, 'awning', AWNING_FRONT, length),
      ).toThrow(/edge length/)
    }
  })

  it('rejects a collapsed current edge', () => {
    const collapsed = createProject({
      parts: [
        createPart({
          id: 'flat',
          name: 'Flat',
          mesh: {
            vertices: [
              { id: 'flat-a', position: { x: 0, y: 0, z: 0 } },
              { id: 'flat-b', position: { x: 0, y: 0, z: 0 } },
              { id: 'flat-c', position: { x: 1, y: 0, z: 0 } },
            ],
            faces: [
              {
                id: 'flat-face',
                vertexIds: ['flat-a', 'flat-b', 'flat-c'],
                baseColor: [200, 200, 200, 255],
                textureId: null,
                slot: null,
                uvs: null,
              },
            ],
          },
        }),
      ],
    })

    expect(() =>
      resizeEdgeLength(collapsed, 'flat', ['flat-a', 'flat-b'], 1),
    ).toThrow('collapsed edge')
  })

  it('rejects a resize that collapses a neighboring face', () => {
    // The extra vertex sits where the front-right corner lands at length 4.
    const start = awningWithExtraFace(
      'awning-vertex-extra',
      { x: 2, y: 0, z: 0.5 },
      [
        'awning-vertex-front-right',
        'awning-vertex-back-right',
        'awning-vertex-extra',
      ],
    )

    expect(() =>
      resizeEdgeLength(start, 'awning', AWNING_FRONT, 4),
    ).toThrow('collapse face "awning-face-extra"')
  })

  it('rejects a resize that flips a neighboring triangle', () => {
    // Shrinking the front edge to 0.5 carries the front-right corner past
    // the extra vertex on its line, flipping the extra triangle.
    const start = awningWithExtraFace(
      'awning-vertex-extra',
      { x: 0.5, y: 0, z: 0.5 },
      [
        'awning-vertex-front-right',
        'awning-vertex-back-right',
        'awning-vertex-extra',
      ],
    )

    expect(() =>
      resizeEdgeLength(start, 'awning', AWNING_FRONT, 0.5),
    ).toThrow('flip face "awning-face-extra"')
  })

  it('rejects a resize that makes a neighboring loop self-crossing', () => {
    const base = paintedAwningDocument()
    const part = findPart(base, 'awning')
    const start: ProjectDocument = {
      ...base,
      parts: [
        {
          ...part,
          mesh: {
            vertices: [
              ...part.mesh.vertices,
              {
                id: 'awning-vertex-mid-back',
                position: { x: 0, y: 0, z: -0.5 },
              },
              {
                id: 'awning-vertex-mid-front',
                position: { x: 0.5, y: 0, z: 0.5 },
              },
            ],
            faces: [
              ...part.mesh.faces,
              {
                id: 'awning-face-extra',
                vertexIds: [
                  'awning-vertex-front-right',
                  'awning-vertex-back-right',
                  'awning-vertex-mid-back',
                  'awning-vertex-mid-front',
                ],
                baseColor: [200, 200, 200, 255],
                textureId: null,
                slot: null,
                uvs: null,
              },
            ],
          },
        },
      ],
    }

    expect(() =>
      resizeEdgeLength(start, 'awning', AWNING_FRONT, 0.5),
    ).toThrow('self-crossing')
  })
})
