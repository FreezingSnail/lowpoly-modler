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
import {
  resizeCap,
  resizeCapEdit,
  translateVertices,
  translateVerticesEdit,
} from './editCorners'
import { createBoxMesh, createCylinderMesh } from './primitives'
import { EditorSession } from './session'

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
