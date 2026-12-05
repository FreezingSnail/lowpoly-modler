import { describe, expect, it } from 'vitest'
import {
  createProject,
  type MappedFace,
  type ProjectDocument,
} from './document'
import { CHAMFER_BEVEL, createPrimitivePart } from './primitives'
import { allocateUv, PROJECT_ATLAS_TEXTURE_ID } from '../paint/allocateUv'
import { fillFaceInDocument } from '../paint/fillFace'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'

function chamferedProject(): ProjectDocument {
  const part = createPrimitivePart({
    id: 'part-chamfered',
    name: 'Chamfered Box',
    kind: 'chamfered-box',
  })
  const start = createProject({
    id: 'project-chamfered',
    name: 'Chamfered fixture',
    parts: [part],
  })
  const allocated = allocateUv(
    start,
    part.id,
    part.mesh.faces.map((face) => face.id),
  )

  return allocated.document
}

function mappedFaces(document: ProjectDocument): MappedFace[] {
  const faces: MappedFace[] = []
  for (const part of document.parts) {
    for (const face of part.mesh.faces) {
      if (face.textureId !== null) {
        faces.push(face)
      }
    }
  }
  return faces
}

describe('chamfered box paint regions', () => {
  it('maps every major, bevel and corner face into the shared atlas', () => {
    const document = chamferedProject()
    const faces = mappedFaces(document)

    expect(faces).toHaveLength(26)
    expect(document.textures).toHaveLength(1)
    expect(document.textures[0].id).toBe(PROJECT_ATLAS_TEXTURE_ID)

    const slots = new Set<number>()
    for (const face of faces) {
      expect(face.textureId).toBe(PROJECT_ATLAS_TEXTURE_ID)
      expect(face.uvs).toHaveLength(face.vertexIds.length)
      expect(slots.has(face.slot)).toBe(false)
      slots.add(face.slot)

      for (const uv of face.uvs) {
        expect(Number.isFinite(uv.u)).toBe(true)
        expect(Number.isFinite(uv.v)).toBe(true)
        expect(uv.u).toBeGreaterThanOrEqual(0)
        expect(uv.u).toBeLessThanOrEqual(1)
        expect(uv.v).toBeGreaterThanOrEqual(0)
        expect(uv.v).toBeLessThanOrEqual(1)
      }
    }
    expect(slots.size).toBe(26)
  })

  it('paints a major face, a bevel and a corner without moving other mappings', () => {
    const document = chamferedProject()
    const faces = mappedFaces(document)
    const major = faces.find((face) => face.id.endsWith('-face-top'))!
    const bevel = faces.find((face) => face.id.includes('-face-bevel-'))!
    const corner = faces.find((face) => face.id.includes('-face-corner-'))!
    expect(major).toBeDefined()
    expect(bevel).toBeDefined()
    expect(corner).toBeDefined()

    const beforeUvs = new Map(faces.map((face) => [face.id, face.uvs]))
    const painted = fillFaceInDocument(document, major.id, [20, 180, 90, 255])
    expect(painted).not.toBe(document)

    const afterFaces = mappedFaces(painted)
    expect(afterFaces).toHaveLength(26)
    for (const face of afterFaces) {
      expect(face.uvs).toEqual(beforeUvs.get(face.id))
    }

    const texture = painted.textures[0]
    let changed = 0
    for (let index = 0; index < texture.pixels.length; index += 4) {
      if (
        texture.pixels[index] === 20 &&
        texture.pixels[index + 1] === 180 &&
        texture.pixels[index + 2] === 90
      ) {
        changed += 1
      }
    }
    expect(changed).toBeGreaterThan(0)
  })
})

describe('chamfered box geometry', () => {
  it('keeps major faces convex and the fixed bevel narrow', () => {
    const document = chamferedProject()
    const part = document.parts[0]
    const positions = new Map(
      part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
    )
    const major = part.mesh.faces.filter(
      (face) => face.vertexIds.length === 4 && !face.id.includes('-face-bevel-'),
    )

    expect(part.mesh.vertices).toHaveLength(24)
    expect(part.mesh.faces).toHaveLength(26)
    expect(major).toHaveLength(6)
    expect(CHAMFER_BEVEL).toBeGreaterThan(0)
    expect(CHAMFER_BEVEL).toBeLessThan(0.25)

    const inset = 0.5 - CHAMFER_BEVEL
    for (const face of major) {
      const points = face.vertexIds.map((id) => positions.get(id)!)
      const faceEdgeA = {
        x: points[1].x - points[0].x,
        y: points[1].y - points[0].y,
        z: points[1].z - points[0].z,
      }
      const faceEdgeB = {
        x: points[2].x - points[0].x,
        y: points[2].y - points[0].y,
        z: points[2].z - points[0].z,
      }
      const faceNormal = {
        x: faceEdgeA.y * faceEdgeB.z - faceEdgeA.z * faceEdgeB.y,
        y: faceEdgeA.z * faceEdgeB.x - faceEdgeA.x * faceEdgeB.z,
        z: faceEdgeA.x * faceEdgeB.y - faceEdgeA.y * faceEdgeB.x,
      }

      for (let index = 0; index < points.length; index += 1) {
        const current = points[index]
        const next = points[(index + 1) % points.length]
        const after = points[(index + 2) % points.length]
        const edgeA = {
          x: next.x - current.x,
          y: next.y - current.y,
          z: next.z - current.z,
        }
        const edgeB = {
          x: after.x - next.x,
          y: after.y - next.y,
          z: after.z - next.z,
        }
        const cross = {
          x: edgeA.y * edgeB.z - edgeA.z * edgeB.y,
          y: edgeA.z * edgeB.x - edgeA.x * edgeB.z,
          z: edgeA.x * edgeB.y - edgeA.y * edgeB.x,
        }
        // A convex corner turns the same way as the outward face normal.
        expect(
          cross.x * faceNormal.x +
            cross.y * faceNormal.y +
            cross.z * faceNormal.z,
        ).toBeGreaterThan(0)
      }

      for (const point of points) {
        const axesAtHalf = [point.x, point.y, point.z].filter(
          (value) => Math.abs(Math.abs(value) - 0.5) < 1e-9,
        )
        expect(axesAtHalf).toHaveLength(1)
        const axesAtInset = [point.x, point.y, point.z].filter(
          (value) => Math.abs(Math.abs(value) - inset) < 1e-9,
        )
        expect(axesAtInset).toHaveLength(2)
      }
    }
  })
})

describe('chamfered box save round trip', () => {
  it('restores geometry, mappings and painted pixels byte-for-byte', () => {
    const document = chamferedProject()
    const bevel = mappedFaces(document).find((face) =>
      face.id.includes('-face-bevel-xy-'),
    )!
    const painted = fillFaceInDocument(document, bevel.id, [210, 60, 30, 255])
    const restored = decodeProjectArchive(encodeProjectArchive(painted))

    expect(restored.parts).toHaveLength(1)
    expect(restored.parts[0].mesh.vertices).toEqual(painted.parts[0].mesh.vertices)
    expect(restored.parts[0].mesh.faces).toEqual(painted.parts[0].mesh.faces)
    expect(restored.textures).toHaveLength(1)
    expect([...restored.textures[0].pixels]).toEqual([
      ...painted.textures[0].pixels,
    ])
    expect(restored.parts[0].position.y).toBeCloseTo(0.5)

    const restoredBevel = restored.parts[0].mesh.faces.find(
      (face) => face.id === bevel.id,
    )!
    expect(restoredBevel.textureId).toBe(PROJECT_ATLAS_TEXTURE_ID)
    expect(restoredBevel.textureId === null ? null : restoredBevel.uvs).toEqual(
      bevel.uvs,
    )
  })
})
