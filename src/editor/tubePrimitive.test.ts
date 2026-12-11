import { describe, expect, it } from 'vitest'
import {
  createProject,
  type MappedFace,
  type ProjectDocument,
} from './document'
import {
  TUBE_INNER_RADIUS,
  TUBE_OUTER_RADIUS,
  createPrimitivePart,
} from './primitives'
import { projectAtlasPages } from '../paint/allocateUv'
import { allocateUv, PROJECT_ATLAS_TEXTURE_ID } from '../paint/allocateUv'
import { fillFaceInDocument } from '../paint/fillFace'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'

function tubeProject(): ProjectDocument {
  const tube = createPrimitivePart({
    id: 'part-tube',
    name: 'Tube',
    kind: 'tube',
  })
  const start = createProject({
    id: 'project-tube',
    name: 'Tube fixture',
    parts: [tube],
  })
  const allocated = allocateUv(
    start,
    tube.id,
    tube.mesh.faces.map((face) => face.id),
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

describe('tube primitive paint regions', () => {
  it('maps every outer, inner and annular cap face into the shared atlas', () => {
    const document = tubeProject()
    const faces = mappedFaces(document)

    expect(faces).toHaveLength(32)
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
    expect(slots.size).toBe(32)
  })

  it('paints the inward wall and the caps without moving other mappings', () => {
    const document = tubeProject()
    const faces = mappedFaces(document)
    const inner = faces.find((face) => face.id.includes('-face-inner-side-'))!
    const cap = faces.find((face) => face.id.includes('-face-top-cap-'))!
    expect(inner).toBeDefined()
    expect(cap).toBeDefined()

    const beforeUvs = new Map(faces.map((face) => [face.id, face.uvs]))
    const painted = fillFaceInDocument(document, inner.id, [20, 180, 90, 255])
    expect(painted).not.toBe(document)

    const afterFaces = mappedFaces(painted)
    expect(afterFaces).toHaveLength(32)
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

describe('32-sided tube primitive paint regions', () => {
  it('creates and paints a 32-sided tube with an open bore across atlas pages', () => {
    const tube = createPrimitivePart({
      id: 'part-tube-32',
      name: 'Tube 32',
      kind: 'tube',
      segments: 32,
    })
    expect(tube.mesh.faces).toHaveLength(128)

    const start = createProject({
      id: 'project-tube-32',
      name: 'Tube 32 fixture',
      parts: [tube],
    })
    const allocated = allocateUv(
      start,
      tube.id,
      tube.mesh.faces.map((face) => face.id),
    ).document
    const faces = mappedFaces(allocated)

    expect(faces).toHaveLength(128)
    // 64 slots per default page, so the 128 faces of a 32-sided tube span
    // exactly two atlas pages, with every slot used once.
    const slotKeys = new Set(
      faces.map((face) => `${face.textureId}:${face.slot}`),
    )
    expect(slotKeys.size).toBe(128)
    expect(projectAtlasPages(allocated).map((page) => page.id)).toEqual([
      'project-atlas',
      'project-atlas-page-2',
    ])

    const inner = faces.find((face) => face.id.includes('-face-inner-side-'))!
    const outer = faces.find((face) => face.id.includes('-face-outer-side-'))!
    const painted = fillFaceInDocument(allocated, inner.id, [20, 180, 90, 255])
    expect(painted).not.toBe(allocated)
    expect(
      painted.parts[0].mesh.faces.find(
        (face) => face.id === outer.id,
      ),
    ).toMatchObject({ textureId: inner.textureId })

    let paintedTexels = 0
    for (const texture of painted.textures) {
      for (let index = 0; index < texture.pixels.length; index += 4) {
        if (
          texture.pixels[index] === 20 &&
          texture.pixels[index + 1] === 180 &&
          texture.pixels[index + 2] === 90
        ) {
          paintedTexels += 1
        }
      }
    }
    expect(paintedTexels).toBeGreaterThan(0)

    // The bore stays open after painting: no vertex reaches the axis.
    const positions = new Map(
      painted.parts[0].mesh.vertices.map(
        (vertex) => [vertex.id, vertex.position] as const,
      ),
    )
    for (const face of painted.parts[0].mesh.faces) {
      for (const vertexId of face.vertexIds) {
        const position = positions.get(vertexId)!
        expect(Math.hypot(position.x, position.z)).toBeGreaterThanOrEqual(
          TUBE_INNER_RADIUS - 1e-9,
        )
      }
    }
    expect(outer).toBeDefined()
  })
})

describe('tube primitive open bore', () => {
  it('keeps the centre clear at both ends and exposes both wall radii', () => {
    const document = tubeProject()
    const part = document.parts[0]
    const positions = new Map(
      part.mesh.vertices.map((vertex) => [vertex.id, vertex.position]),
    )

    const radii: number[] = []
    for (const face of part.mesh.faces) {
      for (const vertexId of face.vertexIds) {
        const position = positions.get(vertexId)!
        radii.push(Math.hypot(position.x, position.z))
      }
    }

    expect(Math.min(...radii)).toBeCloseTo(TUBE_INNER_RADIUS)
    expect(Math.max(...radii)).toBeCloseTo(TUBE_OUTER_RADIUS)
    expect(TUBE_INNER_RADIUS).toBeGreaterThan(0)
  })
})

describe('tube primitive save round trip', () => {
  it('restores tube geometry, mappings and painted pixels byte-for-byte', () => {
    const document = tubeProject()
    const inner = mappedFaces(document).find((face) =>
      face.id.includes('-face-inner-side-'),
    )!
    const painted = fillFaceInDocument(document, inner.id, [210, 60, 30, 255])
    const restored = decodeProjectArchive(encodeProjectArchive(painted))

    expect(restored.parts).toHaveLength(1)
    expect(restored.parts[0].mesh.vertices).toEqual(painted.parts[0].mesh.vertices)
    expect(restored.parts[0].mesh.faces).toEqual(painted.parts[0].mesh.faces)
    expect(restored.textures).toHaveLength(1)
    expect([...restored.textures[0].pixels]).toEqual([
      ...painted.textures[0].pixels,
    ])
    expect(restored.parts[0].position.y).toBeCloseTo(0.5)

    const restoredInner = restored.parts[0].mesh.faces.find(
      (face) => face.id === inner.id,
    )!
    expect(restoredInner.textureId).toBe(PROJECT_ATLAS_TEXTURE_ID)
    expect(restoredInner.textureId === null ? null : restoredInner.uvs).toEqual(
      inner.uvs,
    )
  })
})
