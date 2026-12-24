import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  assertValidProjectDocument,
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type TextureRecord,
  type Vec3,
} from './document'
import { createBoxMesh, createCylinderMesh } from './primitives'
import { EditorSession } from './session'
import {
  duplicateGroup,
  duplicatePart,
  duplicatePartEdit,
  mirrorGroup,
  mirrorPart,
  mirrorPartEdit,
  type MirrorAxis,
} from './copyPart'
import {
  createNodeLocalMatrix,
  createPartWorldMatrix,
} from '../viewport/meshGeometry'
import { allocateUv, PAINT_SLOT_SIZE, paintSlotLocation } from '../paint/allocateUv'

const SOURCE_ID = 'part-fin'
const SOURCE_NAME = 'Fin'
const SOURCE_TEXTURE_ID = 'texture-fin'
const GROUP_ID = 'group-body'

function quaternionFromEuler(x: number, y: number, z: number): Quaternion {
  const rotation = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(x, y, z, 'XYZ'),
  )
  return {
    x: rotation.x,
    y: rotation.y,
    z: rotation.z,
    w: rotation.w,
  }
}

function sourceTexture(): TextureRecord {
  return {
    id: SOURCE_TEXTURE_ID,
    ownerPartId: SOURCE_ID,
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

function sourcePart(): PartRecord {
  const transform = createIdentityTransform()
  transform.position = { x: 1.5, y: 2, z: -0.75 }
  transform.rotation = quaternionFromEuler(0.37, 0.71, -0.23)
  transform.scale = { x: 1.2, y: 0.7, z: 2 }
  transform.pivot = { x: 0.25, y: -0.4, z: 0.1 }

  const mesh = createBoxMesh({ idPrefix: SOURCE_ID })
  const first = mesh.faces[0]
  const mapped: MappedFace = {
    id: first.id,
    vertexIds: [...first.vertexIds],
    baseColor: first.baseColor,
    textureId: SOURCE_TEXTURE_ID,
    slot: 0,
    uvs: [
      { u: 0.05, v: 0.1 },
      { u: 0.95, v: 0.1 },
      { u: 0.95, v: 0.9 },
      { u: 0.05, v: 0.9 },
    ],
  }

  return createPart({
    id: SOURCE_ID,
    name: SOURCE_NAME,
    parentGroupId: GROUP_ID,
    transform,
    mesh: {
      vertices: mesh.vertices,
      faces: [mapped, ...mesh.faces.slice(1)],
    },
  })
}

function sourceDocument(): ProjectDocument {
  const group = createGroup({
    id: GROUP_ID,
    name: 'Body',
    transform: {
      ...createIdentityTransform(),
      position: { x: 4, y: -1, z: 2 },
    },
  })

  return createProject({
    id: 'project-submarine',
    name: 'Submarine',
    groups: [group],
    parts: [sourcePart()],
    textures: [sourceTexture()],
  })
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`missing part ${partId}`)
  }
  return part
}

function findTexture(
  document: ProjectDocument,
  textureId: string,
): TextureRecord {
  const texture = document.textures.find(
    (candidate) => candidate.id === textureId,
  )
  if (texture === undefined) {
    throw new Error(`missing texture ${textureId}`)
  }
  return texture
}

function parentPoint(node: PartRecord, value: Vec3): Vec3 {
  const point = new THREE.Vector3(value.x, value.y, value.z).applyMatrix4(
    createNodeLocalMatrix(node),
  )
  return { x: point.x, y: point.y, z: point.z }
}

function reflect(value: Vec3, axis: MirrorAxis): Vec3 {
  return {
    x: axis === 'x' ? -value.x : value.x,
    y: axis === 'y' ? -value.y : value.y,
    z: axis === 'z' ? -value.z : value.z,
  }
}

function expectVecClose(actual: Vec3, expected: Vec3): void {
  expect(actual.x).toBeCloseTo(expected.x, 10)
  expect(actual.y).toBeCloseTo(expected.y, 10)
  expect(actual.z).toBeCloseTo(expected.z, 10)
}

function worldMatrixElements(
  document: ProjectDocument,
  partId: string,
): number[] {
  return [...createPartWorldMatrix(findPart(document, partId), document).elements]
}

/**
 * For a convex part, every fan triangle must face away from the part's vertex
 * centroid. This checks winding after the document transform, so a reflected
 * mesh with unreversed loops fails.
 */
function expectOutwardWinding(
  document: ProjectDocument,
  partId: string,
): void {
  const part = findPart(document, partId)
  const world = createPartWorldMatrix(part, document)
  const positions = new Map(
    part.mesh.vertices.map((vertex) => {
      const point = new THREE.Vector3(
        vertex.position.x,
        vertex.position.y,
        vertex.position.z,
      ).applyMatrix4(world)
      return [vertex.id, point] as const
    }),
  )

  const center = new THREE.Vector3()
  for (const point of positions.values()) {
    center.add(point)
  }
  center.divideScalar(positions.size)

  for (const face of part.mesh.faces) {
    const corners = face.vertexIds.map((vertexId) => {
      const point = positions.get(vertexId)
      if (point === undefined) {
        throw new Error(`missing world corner ${vertexId}`)
      }
      return point
    })

    for (let index = 1; index < corners.length - 1; index += 1) {
      const a = corners[0]
      const b = corners[index]
      const c = corners[index + 1]
      const normal = new THREE.Vector3()
        .subVectors(b, a)
        .cross(new THREE.Vector3().subVectors(c, a))
      expect(normal.length()).toBeGreaterThan(1e-9)

      const triangleCenter = new THREE.Vector3()
        .add(a)
        .add(b)
        .add(c)
        .divideScalar(3)
      expect(
        normal.dot(triangleCenter.clone().sub(center)),
      ).toBeGreaterThan(0)
    }
  }
}

describe('duplicatePart', () => {
  it('creates an independently editable copy with fresh ids and textures by value', () => {
    const start = sourceDocument()
    const originalPart = findPart(start, SOURCE_ID)
    const originalTexture = findTexture(start, SOURCE_TEXTURE_ID)
    const originalPixels = originalTexture.pixels.slice()
    const originalWorld = worldMatrixElements(start, SOURCE_ID)
    const sourceFace = originalPart.mesh.faces[0] as MappedFace

    const result = duplicatePart(start, SOURCE_ID)
    const copy = findPart(result.document, result.partId)

    assertValidProjectDocument(result.document)
    expect(result.partId).toBe(`${SOURCE_ID}-copy`)
    expect(copy.id).not.toBe(originalPart.id)
    expect(copy.name).toBe(`${SOURCE_NAME} copy`)
    expect(copy.parentGroupId).toBe(originalPart.parentGroupId)
    expect(copy.position).toEqual(originalPart.position)
    expect(copy.rotation).toEqual(originalPart.rotation)
    expect(copy.scale).toEqual(originalPart.scale)
    expect(copy.pivot).toEqual(originalPart.pivot)

    expect(copy.mesh.vertices).toHaveLength(originalPart.mesh.vertices.length)
    originalPart.mesh.vertices.forEach((vertex, index) => {
      const mappedId = result.vertexIdBySourceId.get(vertex.id)
      expect(mappedId).toBeDefined()
      expect(copy.mesh.vertices[index].id).toBe(mappedId)
      expect(copy.mesh.vertices[index].id).not.toBe(vertex.id)
      expect(copy.mesh.vertices[index].position).toEqual(vertex.position)
    })

    expect(copy.mesh.faces).toHaveLength(originalPart.mesh.faces.length)
    originalPart.mesh.faces.forEach((face, index) => {
      const copied = copy.mesh.faces[index]
      expect(copied.id).toBe(result.faceIdBySourceId.get(face.id))
      expect(copied.id).not.toBe(face.id)
      expect(copied.vertexIds).toEqual(
        face.vertexIds.map((vertexId) => {
          const mapped = result.vertexIdBySourceId.get(vertexId)
          if (mapped === undefined) {
            throw new Error(`missing vertex mapping ${vertexId}`)
          }
          return mapped
        }),
      )
    })
    const copiedFace = copy.mesh.faces[0] as MappedFace
    expect(copiedFace.uvs).toEqual(sourceFace.uvs)
    expect(copiedFace.slot).toBe(sourceFace.slot)

    const copiedTexture = findTexture(
      result.document,
      result.textureIdBySourceId.get(SOURCE_TEXTURE_ID)!,
    )
    expect(copiedTexture.id).not.toBe(originalTexture.id)
    expect(copiedTexture.ownerPartId).toBe(result.partId)
    expect(copiedTexture.width).toBe(originalTexture.width)
    expect(copiedTexture.height).toBe(originalTexture.height)
    expect(copiedTexture.pixels).not.toBe(originalTexture.pixels)
    expect(Array.from(copiedTexture.pixels)).toEqual(
      Array.from(originalTexture.pixels),
    )
    expect(copiedFace.textureId).toBe(copiedTexture.id)

    // Pixels are independent by value, not shared with the source record.
    copiedTexture.pixels[0] = 7
    copiedTexture.pixels[1] = 8
    copiedTexture.pixels[2] = 9
    expect(Array.from(originalTexture.pixels)).toEqual(
      Array.from(originalPixels),
    )

    // The source part, its record and its world placement are untouched.
    expect(findPart(result.document, SOURCE_ID)).toBe(originalPart)
    expect(worldMatrixElements(result.document, SOURCE_ID)).toEqual(
      originalWorld,
    )
    expect(result.document.textures[0]).toBe(originalTexture)
  })

  it('honours explicit ids and names and rejects collisions', () => {
    const start = sourceDocument()
    const result = duplicatePart(start, SOURCE_ID, {
      id: 'part-fin-copy-a',
      name: 'Port fin',
    })
    const copy = findPart(result.document, result.partId)

    expect(copy.id).toBe('part-fin-copy-a')
    expect(copy.name).toBe('Port fin')
    expect(result.document.parts.map((part) => part.id)).toEqual([
      SOURCE_ID,
      'part-fin-copy-a',
    ])

    expect(() =>
      duplicatePart(start, SOURCE_ID, { id: GROUP_ID }),
    ).toThrow('already exists')
  })
})

describe('mirrorPart', () => {
  it('mirrors an offset, rotated part across X with outward winding and matching UVs', () => {
    const start = sourceDocument()
    const originalPart = findPart(start, SOURCE_ID)
    const originalTexture = findTexture(start, SOURCE_TEXTURE_ID)
    const originalPixels = originalTexture.pixels.slice()
    const originalWorld = worldMatrixElements(start, SOURCE_ID)

    const result = mirrorPart(start, SOURCE_ID, 'x', { id: 'part-fin-port' })
    const copy = findPart(result.document, result.partId)

    assertValidProjectDocument(result.document)
    expect(copy.id).toBe('part-fin-port')
    expect(copy.parentGroupId).toBe(originalPart.parentGroupId)
    expect(copy.position).toEqual({
      x: -originalPart.position.x,
      y: originalPart.position.y,
      z: originalPart.position.z,
    })
    expect(copy.pivot).toEqual({
      x: -originalPart.pivot.x,
      y: originalPart.pivot.y,
      z: originalPart.pivot.z,
    })
    expect(copy.rotation).toEqual(originalPart.rotation)
    expect(copy.scale).toEqual(originalPart.scale)

    // Every reflected copy corner lands on the reflection of the source corner
    // in parent space, including through the parent group.
    originalPart.mesh.vertices.forEach((vertex) => {
      const mappedId = result.vertexIdBySourceId.get(vertex.id)
      expect(mappedId).toBeDefined()
      const copied = copy.mesh.vertices.find(
        (candidate) => candidate.id === mappedId,
      )!
      expectVecClose(
        parentPoint(copy, copied.position),
        reflect(parentPoint(originalPart, vertex.position), 'x'),
      )
    })

    const sourceFace = originalPart.mesh.faces[0] as MappedFace
    const mirroredFace = copy.mesh.faces.find(
      (face) => face.id === result.faceIdBySourceId.get(sourceFace.id),
    ) as MappedFace
    expect(mirroredFace).toBeDefined()
    expect(mirroredFace.vertexIds).toEqual(
      [...sourceFace.vertexIds]
        .map((vertexId) => result.vertexIdBySourceId.get(vertexId)!)
        .reverse(),
    )
    expect(mirroredFace.uvs).toEqual([...sourceFace.uvs].reverse())

    // Corner order and UV order reverse together, so each corner still owns
    // the exact same UV value it had on the source.
    sourceFace.vertexIds.forEach((sourceVertexId, sourceCorner) => {
      const mappedVertexId = result.vertexIdBySourceId.get(sourceVertexId)!
      const mirroredCorner = mirroredFace.vertexIds.indexOf(mappedVertexId)
      expect(mirroredCorner).toBeGreaterThanOrEqual(0)
      expect(mirroredFace.uvs[mirroredCorner]).toEqual(
        sourceFace.uvs[sourceCorner],
      )
    })

    const copiedTexture = findTexture(
      result.document,
      result.textureIdBySourceId.get(SOURCE_TEXTURE_ID)!,
    )
    expect(copiedTexture.ownerPartId).toBe(result.partId)
    expect(copiedTexture.pixels).not.toBe(originalTexture.pixels)
    expect(Array.from(copiedTexture.pixels)).toEqual(
      Array.from(originalPixels),
    )
    expect(mirroredFace.textureId).toBe(copiedTexture.id)

    expectOutwardWinding(result.document, result.partId)

    // Source part, texture and world placement remain exactly unchanged.
    expect(findPart(result.document, SOURCE_ID)).toBe(originalPart)
    expect(result.document.textures[0]).toBe(originalTexture)
    expect(Array.from(originalTexture.pixels)).toEqual(
      Array.from(originalPixels),
    )
    expect(worldMatrixElements(result.document, SOURCE_ID)).toEqual(
      originalWorld,
    )
  })

  it('reflects across each parent-space axis', () => {
    const start = sourceDocument()
    const originalPart = findPart(start, SOURCE_ID)

    for (const axis of ['x', 'y', 'z'] as const) {
      const result = mirrorPart(start, SOURCE_ID, axis)
      const copy = findPart(result.document, result.partId)

      assertValidProjectDocument(result.document)
      expect(copy.position).toEqual(reflect(originalPart.position, axis))
      expect(copy.pivot).toEqual(reflect(originalPart.pivot, axis))

      originalPart.mesh.vertices.forEach((vertex) => {
        const copied = copy.mesh.vertices.find(
          (candidate) =>
            candidate.id === result.vertexIdBySourceId.get(vertex.id),
        )!
        expectVecClose(
          parentPoint(copy, copied.position),
          reflect(parentPoint(originalPart, vertex.position), axis),
        )
      })

      expectOutwardWinding(result.document, result.partId)
    }
  })

  it('places a submarine fin on the opposite side of the model centerline', () => {
    const hull = createPart({
      id: 'part-hull',
      name: 'Hull',
      mesh: createCylinderMesh({ idPrefix: 'part-hull' }),
    })
    const finTransform = createIdentityTransform()
    finTransform.position = { x: 0.9, y: 0, z: 0 }
    finTransform.pivot = { x: 0.9, y: 0, z: 0 }
    const fin = createPart({
      id: 'part-fin-starboard',
      name: 'Starboard fin',
      transform: finTransform,
      mesh: createBoxMesh({ idPrefix: 'part-fin-starboard' }),
    })
    const start = createProject({
      id: 'project-sub',
      name: 'Sub',
      parts: [hull, fin],
    })

    const result = mirrorPart(start, fin.id, 'x', {
      id: 'part-fin-port',
      name: 'Port fin',
    })
    const mirrored = findPart(result.document, result.partId)

    assertValidProjectDocument(result.document)
    expect(result.document.parts.map((part) => part.id)).toEqual([
      'part-hull',
      'part-fin-starboard',
      'part-fin-port',
    ])
    expect(mirrored.position.x).toBeCloseTo(-fin.position.x, 12)
    expect(mirrored.pivot.x).toBeCloseTo(-fin.pivot.x, 12)
    expect(mirrored.position.y).toBe(fin.position.y)
    expect(mirrored.position.z).toBe(fin.position.z)
    expect(findPart(result.document, fin.id)).toBe(fin)
    expectOutwardWinding(result.document, result.partId)
  })
})

describe('copyPart validation', () => {
  it('rejects unsupported nodes and bad input without changing the document', () => {
    const start = sourceDocument()
    const originalPart = findPart(start, SOURCE_ID)
    const originalTexture = findTexture(start, SOURCE_TEXTURE_ID)
    const originalPixels = originalTexture.pixels.slice()
    const originalPartCount = start.parts.length
    const originalTextureCount = start.textures.length

    expect(() => duplicatePart(start, GROUP_ID)).toThrow(
      'groups are not mesh parts',
    )
    expect(() => duplicatePart(start, 'missing-node')).toThrow('unknown node')
    expect(() => duplicatePart(start, SOURCE_ID, { id: SOURCE_ID })).toThrow(
      'already exists',
    )
    expect(() => duplicatePart(start, SOURCE_ID, { id: ' ' })).toThrow(
      'non-empty',
    )
    expect(() => duplicatePart(start, SOURCE_ID, { name: ' ' })).toThrow(
      'non-empty',
    )
    expect(() =>
      mirrorPart(start, SOURCE_ID, 'w' as MirrorAxis),
    ).toThrow('axis must be one of')

    const zeroScale = {
      ...start,
      parts: start.parts.map((part) => ({
        ...part,
        scale: { x: 0, y: 1, z: 1 },
      })),
    }
    expect(() => mirrorPart(zeroScale, SOURCE_ID, 'x')).toThrow(
      'must be non-zero',
    )

    const invalidPart: PartRecord = {
      ...originalPart,
      mesh: {
        ...originalPart.mesh,
        faces: originalPart.mesh.faces.map((face, index) =>
          index === 0
            ? { ...face, vertexIds: ['missing-vertex', ...face.vertexIds.slice(1)] }
            : face,
        ),
      },
    }
    const invalidMesh = {
      ...start,
      parts: [invalidPart],
    }
    expect(() => duplicatePart(invalidMesh, SOURCE_ID)).toThrow(
      'unknown corner vertex',
    )

    expect(start.parts).toHaveLength(originalPartCount)
    expect(start.textures).toHaveLength(originalTextureCount)
    expect(findPart(start, SOURCE_ID)).toBe(originalPart)
    expect(findTexture(start, SOURCE_TEXTURE_ID)).toBe(originalTexture)
    expect(Array.from(originalTexture.pixels)).toEqual(
      Array.from(originalPixels),
    )
  })
})

describe('copyPart session edits', () => {
  it('applies duplicate and mirror as one undoable step each', () => {
    const start = sourceDocument()
    const session = new EditorSession(start)

    expect(
      session.apply(duplicatePartEdit(SOURCE_ID, { id: 'part-fin-copy' })),
    ).toBe(true)
    expect(session.document.parts.map((part) => part.id)).toEqual([
      SOURCE_ID,
      'part-fin-copy',
    ])
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)

    expect(
      session.apply(
        mirrorPartEdit(SOURCE_ID, 'x', { id: 'part-fin-mirror' }),
      ),
    ).toBe(true)
    expect(session.document.parts.map((part) => part.id)).toEqual([
      SOURCE_ID,
      'part-fin-mirror',
    ])
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })
})

describe('copyPart with a shared atlas', () => {
  it('duplicates atlas-mapped faces into fresh slots without copying the atlas', () => {
    const box = createPart({
      id: 'atlas-box',
      name: 'Atlas box',
      mesh: createBoxMesh({ idPrefix: 'atlas-box' }),
    })
    const start = createProject({ parts: [box] })
    const allocated = allocateUv(
      start,
      box.id,
      box.mesh.faces.map((face) => face.id),
    )
    const atlas = allocated.document.textures[0]
    const location = paintSlotLocation(0)
    const pixels = atlas.pixels.slice()
    for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
      for (let column = 0; column < PAINT_SLOT_SIZE; column += 1) {
        const offset =
          ((location.y + row) * atlas.width + location.x + column) * 4
        pixels.set([1, row, column, 255], offset)
      }
    }
    const painted: ProjectDocument = {
      ...allocated.document,
      textures: [{ ...atlas, pixels }],
    }
    const beforeSource = findPart(painted, box.id).mesh.faces

    const result = duplicatePart(painted, box.id, { id: 'atlas-copy' })

    assertValidProjectDocument(result.document)
    expect(result.textureIdBySourceId.size).toBe(0)
    expect(result.document.textures).toHaveLength(1)
    expect(result.document.textures[0].id).toBe(atlas.id)
    // Allocation copies the page to add new slots but preserves the pixels of
    // the source's existing region.
    expect(
      Array.from(result.document.textures[0].pixels.slice(0, 32 * 4)),
    ).toEqual(Array.from(pixels.slice(0, 32 * 4)))

    const source = findPart(result.document, box.id)
    expect(source.mesh.faces).toEqual(beforeSource)

    const copyMapped = findPart(result.document, 'atlas-copy').mesh.faces.filter(
      (face) => face.textureId !== null,
    )
    expect(copyMapped).toHaveLength(6)
    expect(copyMapped.every((face) => face.textureId === atlas.id)).toBe(true)
    expect(
      copyMapped.map((face) => face.slot).sort((left, right) => left - right),
    ).toEqual([6, 7, 8, 9, 10, 11])

    // Each copied slot carries the source slot's pixels verbatim, and the
    // copied UVs shift by the same pixel offset from source to destination.
    const copiedTexture = result.document.textures[0]
    const paintedAtlas = findTexture(painted, atlas.id)
    for (const sourceFace of beforeSource as MappedFace[]) {
      const copiedFace = findPart(
        result.document,
        'atlas-copy',
      ).mesh.faces.find(
        (face) => face.id === result.faceIdBySourceId.get(sourceFace.id),
      ) as MappedFace
      expect(copiedFace).toBeDefined()
      const sourceLocation = paintSlotLocation(
        sourceFace.slot!,
        atlas.width,
        atlas.height,
      )
      const copiedLocation = paintSlotLocation(
        copiedFace.slot!,
        copiedTexture.width,
        copiedTexture.height,
      )

      for (let row = 0; row < PAINT_SLOT_SIZE; row += 1) {
        const sourceOffset =
          ((sourceLocation.y + row) * atlas.width + sourceLocation.x) * 4
        const copiedOffset =
          ((copiedLocation.y + row) * copiedTexture.width +
            copiedLocation.x) *
          4
        expect(
          Array.from(
            copiedTexture.pixels.slice(
              copiedOffset,
              copiedOffset + PAINT_SLOT_SIZE * 4,
            ),
          ),
        ).toEqual(
          Array.from(
            paintedAtlas.pixels.slice(
              sourceOffset,
              sourceOffset + PAINT_SLOT_SIZE * 4,
            ),
          ),
        )
      }

      sourceFace.uvs!.forEach((uv, corner) => {
        expect(copiedFace.uvs![corner].u * copiedTexture.width).toBeCloseTo(
          uv.u * atlas.width - sourceLocation.x + copiedLocation.x,
          9,
        )
        expect(copiedFace.uvs![corner].v * copiedTexture.height).toBeCloseTo(
          uv.v * atlas.height - sourceLocation.y + copiedLocation.y,
          9,
        )
      })
    }
  })
})

describe('copyPart with imported images owned outside the part', () => {
  function importedDocument(): ProjectDocument {
    const source = sourcePart()
    const second = source.mesh.faces[1]
    const mappedSecond: MappedFace = {
      id: second.id,
      vertexIds: [...second.vertexIds],
      baseColor: second.baseColor,
      textureId: SOURCE_TEXTURE_ID,
      slot: 0,
      uvs: [
        { u: 0, v: 0 },
        { u: 1, v: 0 },
        { u: 1, v: 1 },
        { u: 0, v: 1 },
      ],
    }
    source.mesh.faces[1] = mappedSecond

    const owner = createPart({
      id: 'part-owner',
      name: 'Owner',
      mesh: { vertices: [], faces: [] },
    })
    const imported: TextureRecord = {
      ...sourceTexture(),
      ownerPartId: owner.id,
      kind: 'imported',
      source: {
        name: 'fin-paint.png',
        uri: 'fin-paint.png',
        mimeType: 'image/png',
        width: 2,
        height: 2,
        wrap: 'clamp',
      },
    }
    const base = sourceDocument()

    return createProject({
      id: base.id,
      name: base.name,
      groups: base.groups,
      parts: [source, owner],
      textures: [imported],
    })
  }

  it('copies a referenced imported image once and preserves sharing in the copy', () => {
    const start = importedDocument()
    const original = findTexture(start, SOURCE_TEXTURE_ID)

    const result = duplicatePart(start, SOURCE_ID, { id: 'part-copy' })

    assertValidProjectDocument(result.document)
    expect(result.textureIdBySourceId.size).toBe(1)
    const copiedId = result.textureIdBySourceId.get(SOURCE_TEXTURE_ID)
    expect(copiedId).toBeDefined()
    expect(copiedId).not.toBe(SOURCE_TEXTURE_ID)

    const copiedFaces = findPart(result.document, 'part-copy').mesh.faces
    expect(copiedFaces).toHaveLength(start.parts[0].mesh.faces.length)
    expect(
      copiedFaces
        .filter((face) => face.textureId !== null)
        .every((face) => face.textureId === copiedId),
    ).toBe(true)

    const copied = findTexture(result.document, copiedId!)
    expect(copied.ownerPartId).toBe('part-copy')
    expect(copied.kind).toBe('imported')
    expect(copied.source).toEqual(original.source)
    expect(copied.pixels).toEqual(original.pixels)
    expect(copied.pixels).not.toBe(original.pixels)

    const retained = findTexture(result.document, SOURCE_TEXTURE_ID)
    expect(retained).toBe(original)
    expect(retained.ownerPartId).toBe('part-owner')
  })

  it('copies imported images once for a mirror and reverses per-corner UVs', () => {
    const start = importedDocument()
    const original = findTexture(start, SOURCE_TEXTURE_ID)

    const result = mirrorPart(start, SOURCE_ID, 'x', { id: 'part-mirror' })

    assertValidProjectDocument(result.document)
    expect(result.textureIdBySourceId.size).toBe(1)
    const copiedId = result.textureIdBySourceId.get(SOURCE_TEXTURE_ID)!
    const copied = findTexture(result.document, copiedId)
    expect(copied.kind).toBe('imported')
    expect(copied.ownerPartId).toBe('part-mirror')
    expect(findTexture(result.document, SOURCE_TEXTURE_ID)).toBe(original)

    const sourceMapped = start.parts[0].mesh.faces.filter(
      (face) => face.textureId !== null,
    )
    const mirrorFaces = findPart(result.document, 'part-mirror').mesh.faces
    expect(mirrorFaces).toHaveLength(start.parts[0].mesh.faces.length)
    expect(
      mirrorFaces
        .filter((face) => face.textureId !== null)
        .every((face) => face.textureId === copiedId),
    ).toBe(true)

    for (const sourceFace of sourceMapped) {
      const copiedFaceId = result.faceIdBySourceId.get(sourceFace.id)
      expect(copiedFaceId).toBeDefined()
      const copiedFace = mirrorFaces.find(
        (face) => face.id === copiedFaceId,
      )
      expect(copiedFace).toBeDefined()
      if (copiedFace === undefined) continue
      expect(copiedFace.uvs).toEqual([...sourceFace.uvs].reverse())
    }
  })
})

describe('copyPart modlerCinematic routing (A1 phase 1)', () => {
  const cinematicAnnotation = {
    version: 1,
    role: 'fin',
    ownerId: GROUP_ID,
    targetIds: [SOURCE_ID, 'outside-part'],
    cueId: 'cue-1',
    fixture: 'cinematic-i0',
    semanticId: 'fin',
  }

  function cinematicDocument() {
    const document = sourceDocument()
    const part = document.parts[0]
    return {
      ...document,
      parts: [{ ...part, extras: { keep: 1, modlerCinematic: cinematicAnnotation } }],
    }
  }

  it('duplicatePart remaps self-references to the copy by default; other refs stay verbatim', () => {
    const start = cinematicDocument()
    const result = duplicatePart(start, SOURCE_ID)

    assertValidProjectDocument(result.document)
    expect(result.partId).toBe(`${SOURCE_ID}-copy`)
    expect(findPart(result.document, result.partId).extras).toEqual({
      keep: 1,
      modlerCinematic: {
        ...cinematicAnnotation,
        targetIds: [`${SOURCE_ID}-copy`, 'outside-part'],
      },
    })
    // Source record untouched.
    expect(findPart(start, SOURCE_ID).extras).toEqual({
      keep: 1,
      modlerCinematic: cinematicAnnotation,
    })
  })

  it('duplicatePart applies a caller idMap, with the self-mapping winning conflicts', () => {
    const start = cinematicDocument()
    const result = duplicatePart(start, SOURCE_ID, {
      id: 'part-fin-copy2',
      idMap: {
        [GROUP_ID]: 'group-copy',
        'outside-part': 'outside-copy',
        [SOURCE_ID]: 'wrong-id',
      },
    })

    expect(findPart(result.document, 'part-fin-copy2').extras).toEqual({
      keep: 1,
      modlerCinematic: {
        ...cinematicAnnotation,
        ownerId: 'group-copy',
        targetIds: ['part-fin-copy2', 'outside-copy'],
      },
    })
  })

  it('mirrorPart remaps self-references the same way', () => {
    const start = cinematicDocument()
    const result = mirrorPart(start, SOURCE_ID, 'x', { id: 'part-fin-mirror' })

    expect(findPart(result.document, 'part-fin-mirror').extras).toEqual({
      keep: 1,
      modlerCinematic: {
        ...cinematicAnnotation,
        targetIds: ['part-fin-mirror', 'outside-part'],
      },
    })
  })

  it('duplicateGroup/mirrorGroup remap subtree-internal references on groups and parts', () => {
    const start = {
      ...cinematicDocument(),
      groups: [{
        ...sourceDocument().groups[0],
        extras: {
          modlerCinematic: {
            version: 1, role: 'body', targetIds: [SOURCE_ID, 'outside-part'],
          },
        },
      }],
    }
    const idBySourceId = new Map<string, string>([
      [GROUP_ID, 'group-copy'],
      [SOURCE_ID, 'part-copy'],
    ])

    const duplicated = duplicateGroup(start, GROUP_ID, { idBySourceId })
    assertValidProjectDocument(duplicated.document)
    expect(duplicated.document.groups.find((g) => g.id === 'group-copy')!.extras).toEqual({
      modlerCinematic: {
        version: 1, role: 'body', targetIds: ['part-copy', 'outside-part'],
      },
    })
    expect(findPart(duplicated.document, 'part-copy').extras).toEqual({
      keep: 1,
      modlerCinematic: {
        ...cinematicAnnotation,
        ownerId: 'group-copy',
        targetIds: ['part-copy', 'outside-part'],
      },
    })

    const mirrored = mirrorGroup(start, GROUP_ID, 'y', {
      idBySourceId: new Map<string, string>([
        [GROUP_ID, 'group-mirror'],
        [SOURCE_ID, 'part-mirror'],
      ]),
    })
    expect(findPart(mirrored.document, 'part-mirror').extras).toEqual({
      keep: 1,
      modlerCinematic: {
        ...cinematicAnnotation,
        ownerId: 'group-mirror',
        targetIds: ['part-mirror', 'outside-part'],
      },
    })
    // Sources untouched by either copy.
    expect(findPart(start, SOURCE_ID).extras).toEqual({
      keep: 1,
      modlerCinematic: cinematicAnnotation,
    })
  })

  it('invalid annotations and annotation-free copies keep the previous verbatim behaviour', () => {
    const invalid = {
      ...cinematicDocument(),
      parts: [{
        ...sourceDocument().parts[0],
        extras: {
          keep: 2,
          modlerCinematic: { version: 2, role: 'fin', targetIds: SOURCE_ID },
        },
      }],
    }
    const invalidCopy = duplicatePart(invalid, SOURCE_ID, { id: 'part-invalid-copy' })
    expect(findPart(invalidCopy.document, 'part-invalid-copy').extras).toEqual({
      keep: 2,
      modlerCinematic: { version: 2, role: 'fin', targetIds: SOURCE_ID },
    })

    const plain = duplicatePart(sourceDocument(), SOURCE_ID)
    expect(findPart(plain.document, plain.partId).extras).toBeUndefined()
  })
})
