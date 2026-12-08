import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  validateProjectDocument,
  type MappedFace,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type Rgba,
  type TextureRecord,
  type Transform,
} from './document'
import { createSampleDocument } from './document.fixtures'
import { joinParts, joinPartsEdit } from './joinParts'
import { createBoxMesh, createPlaneMesh } from './primitives'
import { EditorSession } from './session'
import { createNodeWorldMatrix } from '../viewport/meshGeometry'

function transformWith(overrides: Partial<Transform>): Transform {
  return { ...createIdentityTransform(), ...overrides }
}

function quat(axis: 'x' | 'y' | 'z', angle: number): Quaternion {
  const vector =
    axis === 'x'
      ? new THREE.Vector3(1, 0, 0)
      : axis === 'y'
        ? new THREE.Vector3(0, 1, 0)
        : new THREE.Vector3(0, 0, 1)
  const rotation = new THREE.Quaternion().setFromAxisAngle(vector, angle)
  return { x: rotation.x, y: rotation.y, z: rotation.z, w: rotation.w }
}

function boxPart(
  id: string,
  parentGroupId: string | null = null,
  transform?: Transform,
): PartRecord {
  return createPart({
    id,
    name: id,
    parentGroupId,
    transform,
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

function triangleMesh(
  vertexIds: readonly [string, string, string],
  faceId: string,
): Mesh {
  const baseColor: Rgba = [120, 130, 140, 255]
  return {
    vertices: [
      { id: vertexIds[0], position: { x: 0, y: 0, z: 0 } },
      { id: vertexIds[1], position: { x: 1, y: 0, z: 0 } },
      { id: vertexIds[2], position: { x: 0, y: 1, z: 0 } },
    ],
    faces: [
      {
        id: faceId,
        vertexIds: [...vertexIds],
        baseColor,
        textureId: null,
        slot: null,
        uvs: null,
      },
    ],
  }
}

function mappedPlanePart(id: string, textureId: string): PartRecord {
  const plane = createPlaneMesh({ idPrefix: id })
  const source = plane.faces[0]
  const face: MappedFace = {
    id: source.id,
    vertexIds: [...source.vertexIds],
    baseColor: source.baseColor,
    textureId,
    slot: 3,
    uvs: [
      { u: 0, v: 0 },
      { u: 0.5, v: 0 },
      { u: 0.5, v: 1 },
      { u: 0, v: 1 },
    ],
  }

  return createPart({
    id,
    name: id,
    mesh: { vertices: plane.vertices, faces: [face] },
  })
}

function textureRecord(id: string, ownerPartId: string): TextureRecord {
  return {
    id,
    ownerPartId,
    width: 1,
    height: 1,
    pixels: Uint8Array.of(10, 20, 30, 255),
  }
}

function requirePart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) {
    throw new Error(`missing part ${partId}`)
  }
  return part
}

function worldVertexPositions(
  document: ProjectDocument,
  partId: string,
): Map<string, THREE.Vector3> {
  const part = requirePart(document, partId)
  const world = createNodeWorldMatrix(part, document)
  return new Map(
    part.mesh.vertices.map((vertex) => [
      vertex.id,
      new THREE.Vector3(
        vertex.position.x,
        vertex.position.y,
        vertex.position.z,
      ).applyMatrix4(world),
    ]),
  )
}

function expectWorldPositionsMatch(
  expectedByVertexId: ReadonlyMap<string, THREE.Vector3>,
  actualByVertexId: ReadonlyMap<string, THREE.Vector3>,
): void {
  for (const [vertexId, expected] of expectedByVertexId) {
    const actual = actualByVertexId.get(vertexId)
    expect(actual).toBeDefined()
    expect(actual!.x).toBeCloseTo(expected.x, 9)
    expect(actual!.y).toBeCloseTo(expected.y, 9)
    expect(actual!.z).toBeCloseTo(expected.z, 9)
  }
}

function keyedClip(nodeId: string): ProjectDocument['clips'][number] {
  return {
    id: 'clip-test',
    name: 'Test clip',
    endFrame: 24,
    loop: false,
    tracks: [
      {
        nodeId,
        keys: [
          {
            frame: 0,
            position: { x: 0, y: 0, z: 0 },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
        ],
      },
    ],
  }
}

describe('joinParts', () => {
  it('keeps the destination transform and preserves world-space vertices under a transformed parent', () => {
    const parent = createGroup({
      id: 'group-rig',
      name: 'Rig',
      transform: transformWith({
        position: { x: 1.25, y: -2, z: 0.5 },
        rotation: quat('y', Math.PI / 5),
        scale: { x: 1.25, y: 0.8, z: 1.6 },
        pivot: { x: -0.2, y: 0.3, z: 0.1 },
      }),
    })
    const destination = boxPart(
      'part-destination',
      parent.id,
      transformWith({
        position: { x: 0.4, y: -0.3, z: 0.9 },
        rotation: quat('y', Math.PI / 3),
        scale: { x: 1.1, y: 0.7, z: 1.8 },
        pivot: { x: 0.15, y: -0.25, z: 0.05 },
      }),
    )
    const source = boxPart(
      'part-source',
      parent.id,
      transformWith({
        position: { x: -1.2, y: 0.6, z: 0.35 },
        rotation: quat('z', -Math.PI / 4),
        scale: { x: 0.6, y: 1.4, z: 0.9 },
        pivot: { x: -0.1, y: 0.2, z: -0.3 },
      }),
    )
    const start = createProject({
      groups: [parent],
      parts: [destination, source],
    })
    const session = new EditorSession(start)
    const destinationBefore = worldVertexPositions(start, destination.id)
    const sourceBefore = worldVertexPositions(start, source.id)

    expect(
      session.apply(
        joinPartsEdit([source.id, destination.id], destination.id),
      ),
    ).toBe(true)

    const after = session.document
    expect(after.parts.map((part) => part.id)).toEqual([destination.id])
    const joined = requirePart(after, destination.id)
    expect(joined.name).toBe(destination.name)
    expect(joined.parentGroupId).toBe(destination.parentGroupId)
    expect(joined.position).toEqual(destination.position)
    expect(joined.rotation).toEqual(destination.rotation)
    expect(joined.scale).toEqual(destination.scale)
    expect(joined.pivot).toEqual(destination.pivot)
    expect(joined.mesh.vertices).toHaveLength(
      destination.mesh.vertices.length + source.mesh.vertices.length,
    )
    expect(joined.mesh.faces).toHaveLength(
      destination.mesh.faces.length + source.mesh.faces.length,
    )
    expect(validateProjectDocument(after)).toEqual([])

    const joinedWorld = worldVertexPositions(after, destination.id)
    expectWorldPositionsMatch(destinationBefore, joinedWorld)
    expectWorldPositionsMatch(sourceBefore, joinedWorld)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
  })

  it('keeps destination ids stable and remaps colliding incoming vertex and face ids', () => {
    const destination = createPart({
      id: 'part-destination',
      name: 'Destination',
      mesh: triangleMesh(
        ['vertex-destination-0', 'vertex-destination-1', 'vertex-destination-2'],
        'face-destination',
      ),
    })
    const firstSource = createPart({
      id: 'part-first',
      name: 'First',
      mesh: triangleMesh(
        ['vertex-shared-0', 'vertex-shared-1', 'vertex-shared-2'],
        'face-shared',
      ),
    })
    const secondSource = createPart({
      id: 'part-second',
      name: 'Second',
      mesh: triangleMesh(
        ['vertex-shared-0', 'vertex-shared-1', 'vertex-shared-2'],
        'face-shared',
      ),
    })
    const untouched = createPart({
      id: 'part-untouched',
      name: 'Untouched',
      mesh: triangleMesh(
        ['vertex-shared-0', 'vertex-untouched-1', 'vertex-untouched-2'],
        'face-shared',
      ),
    })
    const start = createProject({
      parts: [destination, firstSource, secondSource, untouched],
    })
    expect(validateProjectDocument(start)).not.toEqual([])

    const after = joinParts(
      start,
      [destination.id, firstSource.id, secondSource.id],
      destination.id,
    )

    expect(validateProjectDocument(after)).toEqual([])
    expect(after.parts.map((part) => part.id)).toEqual([
      destination.id,
      untouched.id,
    ])

    const joined = requirePart(after, destination.id)
    expect(joined.mesh.vertices.slice(0, 3).map((vertex) => vertex.id)).toEqual([
      'vertex-destination-0',
      'vertex-destination-1',
      'vertex-destination-2',
    ])
    expect(joined.mesh.faces[0].id).toBe('face-destination')

    const vertexIds = joined.mesh.vertices.map((vertex) => vertex.id)
    const faceIds = joined.mesh.faces.map((face) => face.id)
    expect(new Set(vertexIds).size).toBe(vertexIds.length)
    expect(new Set(faceIds).size).toBe(faceIds.length)
    expect(vertexIds).not.toContain('vertex-shared-0')
    expect(faceIds).not.toContain('face-shared')
    expect(joined.mesh.vertices).toHaveLength(9)
    expect(joined.mesh.faces).toHaveLength(3)
  })

  it('preserves solid and textured face paint while moving texture ownership to the destination', () => {
    const destination = boxPart('part-destination')
    const source = mappedPlanePart('part-mapped', 'texture-source')
    const texture = textureRecord('texture-source', source.id)
    const start = createProject({
      parts: [destination, source],
      textures: [texture],
    })

    const after = joinParts(
      start,
      [destination.id, source.id],
      destination.id,
    )
    expect(validateProjectDocument(after)).toEqual([])
    expect(after.textures).toHaveLength(1)
    expect(after.textures[0].ownerPartId).toBe(destination.id)
    expect(after.textures[0].pixels).toBe(texture.pixels)

    const joined = requirePart(after, destination.id)
    const mappedFace = joined.mesh.faces.find(
      (face) => face.textureId === 'texture-source',
    ) as MappedFace
    expect(mappedFace).toBeDefined()
    expect(mappedFace.baseColor).toEqual(source.mesh.faces[0].baseColor)
    expect(mappedFace.slot).toBe(3)
    expect(mappedFace.uvs).toEqual([
      { u: 0, v: 0 },
      { u: 0.5, v: 0 },
      { u: 0.5, v: 1 },
      { u: 0, v: 1 },
    ])

    const solidFace = joined.mesh.faces.find(
      (face) => face.id === destination.mesh.faces[0].id,
    )
    expect(solidFace?.textureId).toBeNull()
    expect(solidFace?.slot).toBeNull()
    expect(solidFace?.uvs).toBeNull()
  })

  it('moves ownership of a source texture that an untouched part still references', () => {
    const destination = boxPart('part-destination')
    const owner = boxPart('part-owner')
    const borrower = mappedPlanePart('part-borrower', 'texture-shared')
    const texture = textureRecord('texture-shared', owner.id)
    const start = createProject({
      parts: [destination, owner, borrower],
      textures: [texture],
    })

    const after = joinParts(start, [destination.id, owner.id], destination.id)

    expect(validateProjectDocument(after)).toEqual([])
    expect(after.textures).toHaveLength(1)
    expect(after.textures[0].ownerPartId).toBe(destination.id)
    expect(after.textures[0].pixels).toBe(texture.pixels)
    expect(requirePart(after, borrower.id)).toBe(borrower)
    expect(requirePart(after, borrower.id).mesh.faces[0].textureId).toBe(
      'texture-shared',
    )
  })

  it('rejects invalid and non-invertible selections without changing the document', () => {
    const start = createSampleDocument()
    const outside = boxPart('part-outside')
    const nonSiblings = createProject({
      ...start,
      parts: [...start.parts, outside],
    })
    expect(validateProjectDocument(nonSiblings)).toEqual([])

    const destination = boxPart('part-destination')
    const source = boxPart('part-source')
    const nonInvertible = createProject({
      parts: [
        { ...destination, scale: { x: 0, y: 1, z: 1 } },
        source,
      ],
    })
    expect(validateProjectDocument(nonInvertible)).toEqual([])

    const cases: Array<{
      document: ProjectDocument
      partIds: string[]
      destinationId: string
      message: string
    }> = [
      {
        document: start,
        partIds: ['part-wall'],
        destinationId: 'part-wall',
        message: 'at least two parts',
      },
      {
        document: start,
        partIds: ['part-wall', 'part-wall'],
        destinationId: 'part-wall',
        message: 'duplicate part ids',
      },
      {
        document: start,
        partIds: ['part-wall', 'part-missing'],
        destinationId: 'part-wall',
        message: 'unknown part',
      },
      {
        document: start,
        partIds: ['part-wall', 'part-sign'],
        destinationId: 'part-missing',
        message: 'destination must be one of the selected parts',
      },
      {
        document: nonSiblings,
        partIds: ['part-wall', 'part-outside'],
        destinationId: 'part-wall',
        message: 'not siblings',
      },
      {
        document: nonInvertible,
        partIds: [destination.id, source.id],
        destinationId: destination.id,
        message: 'not invertible',
      },
    ]

    for (const testCase of cases) {
      expect(() =>
        joinParts(
          testCase.document,
          testCase.partIds,
          testCase.destinationId,
        ),
      ).toThrow(testCase.message)
      expect(validateProjectDocument(testCase.document)).toEqual([])
    }
  })

  it('rejects directly keyed selected parts but leaves ancestor animation intact', () => {
    const start = createSampleDocument()
    const keyed = { ...start, clips: [keyedClip('part-sign')] }
    expect(validateProjectDocument(keyed)).toEqual([])

    expect(() =>
      joinParts(keyed, ['part-wall', 'part-sign'], 'part-wall'),
    ).toThrow('remove its animation keys first')
    expect(keyed.parts.map((part) => part.id)).toEqual([
      'part-wall',
      'part-sign',
    ])
    expect(keyed.clips[0].tracks[0].nodeId).toBe('part-sign')

    const parentAnimated = {
      ...start,
      clips: [keyedClip('group-building')],
    }
    expect(validateProjectDocument(parentAnimated)).toEqual([])

    const joined = joinParts(
      parentAnimated,
      ['part-wall', 'part-sign'],
      'part-wall',
    )
    expect(validateProjectDocument(joined)).toEqual([])
    expect(joined.clips).toBe(parentAnimated.clips)
    expect(joined.clips[0].tracks[0].nodeId).toBe('group-building')
  })

  it('applies through EditorSession as one undo step', () => {
    const start = createSampleDocument()
    const session = new EditorSession(start)
    const revision = session.revision

    expect(
      session.apply(joinPartsEdit(['part-wall', 'part-sign'], 'part-wall')),
    ).toBe(true)
    expect(session.document.parts).toHaveLength(1)
    expect(session.revision).toBe(revision + 1)
    expect(session.canUndo).toBe(true)
    expect(validateProjectDocument(session.document)).toEqual([])

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.undo()).toBe(false)
  })
})
