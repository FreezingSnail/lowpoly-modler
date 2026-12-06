import { describe, expect, it } from 'vitest'
import {
  assertValidProjectDocument,
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  validateProjectDocument,
  type ProjectDocument,
} from './document'
import { createSampleDocument } from './document.fixtures'

const messages = (document: ProjectDocument): string[] =>
  validateProjectDocument(document).map(
    (issue) => `${issue.path}: ${issue.message}`,
  )

describe('createProject', () => {
  it('creates an empty project that validates', () => {
    const document = createProject()

    expect(document.groups).toEqual([])
    expect(document.parts).toEqual([])
    expect(document.textures).toEqual([])
    expect(document.clips).toEqual([])
    expect(validateProjectDocument(document)).toEqual([])
    expect(() => assertValidProjectDocument(document)).not.toThrow()
  })
})

describe('createPart', () => {
  it('defaults nodes to the identity transform and an empty mesh', () => {
    const part = createPart({ id: 'part-a', name: 'Part A' })

    expect(part.position).toEqual({ x: 0, y: 0, z: 0 })
    expect(part.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 })
    expect(part.scale).toEqual({ x: 1, y: 1, z: 1 })
    expect(part.pivot).toEqual({ x: 0, y: 0, z: 0 })
    expect(part.mesh).toEqual({ vertices: [], faces: [] })
    expect(part.parentGroupId).toBeNull()
    expect(createIdentityTransform()).not.toBe(createIdentityTransform())
  })
})

describe('validateProjectDocument', () => {
  it('accepts a group with two parts and one mapped face', () => {
    const document = createSampleDocument()

    expect(validateProjectDocument(document)).toEqual([])
    expect(() => assertValidProjectDocument(document)).not.toThrow()
    expect(document.groups).toHaveLength(1)
    expect(document.parts).toHaveLength(2)
    expect(document.parts[0].mesh.faces[0].textureId).toBe('texture-sign')
  })

  it('rejects a face corner that references a dangling vertex', () => {
    const document = createSampleDocument()
    document.parts[0].mesh.faces[0].vertexIds.push('vertex-missing')

    const issues = messages(document)

    expect(issues).toContain(
      'parts[0].mesh.faces[0].vertexIds[4]: references unknown vertex "vertex-missing" in this part mesh',
    )
  })

  it('rejects a parent group cycle with the cycle path', () => {
    const groupA = createGroup({ id: 'group-a', name: 'Group A' })
    const groupB = createGroup({
      id: 'group-b',
      name: 'Group B',
      parentGroupId: groupA.id,
    })
    groupA.parentGroupId = groupB.id

    const issues = messages(createProject({ groups: [groupA, groupB] }))

    expect(issues).toContain(
      'groups[0].parentGroupId: group hierarchy cycle detected: group-a -> group-b -> group-a',
    )
  })

  it('rejects a texture whose byte count does not match its dimensions', () => {
    const document = createSampleDocument()
    document.textures[0] = {
      ...document.textures[0],
      pixels: new Uint8Array(15),
    }

    const issues = messages(document)

    expect(issues).toContain(
      'textures[0].pixels: expected 16 RGBA bytes for 2x2, received 15',
    )
  })

  it('rejects a mapped face with a mismatched UV count', () => {
    const document = createSampleDocument()
    const face = document.parts[0].mesh.faces[0]
    if (face.textureId === null) {
      throw new Error('fixture face should be mapped')
    }
    face.uvs.pop()

    const issues = messages(document)

    expect(issues).toContain(
      'parts[0].mesh.faces[0].uvs: expected 4 UV pairs for 4 corners, received 3',
    )
  })

  it('rejects non-finite coordinates', () => {
    const document = createSampleDocument()
    document.parts[1].mesh.vertices[0].position.x = Number.POSITIVE_INFINITY

    const issues = messages(document)

    expect(issues).toContain(
      'parts[1].mesh.vertices[0].position.x: expected a finite number',
    )
  })

  it('accepts clips that target its parts and rejects unknown targets', () => {
    const document = createSampleDocument()
    document.clips = [
      {
        id: 'clip-open',
        name: 'Open',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: 'part-sign',
            keys: [
              {
                frame: 0,
                position: { x: 0, y: 0, z: 0 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
              },
              {
                frame: 24,
                position: { x: 1, y: 0, z: 0 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
              },
            ],
          },
        ],
      },
    ]

    expect(validateProjectDocument(document)).toEqual([])

    document.clips[0].tracks[0].nodeId = 'part-missing'

    expect(messages(document)).toContain(
      'clips[0].tracks[0].nodeId: references unknown node "part-missing"',
    )
  })

  it('reports actionable detail when asserted', () => {
    const document = createSampleDocument()
    document.textures[0] = {
      ...document.textures[0],
      pixels: new Uint8Array(0),
    }

    expect(() => assertValidProjectDocument(document)).toThrowError(
      /Invalid project document:\n- textures\[0\]\.pixels: expected 16 RGBA bytes/,
    )
  })
})
