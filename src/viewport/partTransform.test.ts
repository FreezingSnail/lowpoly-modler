import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { createPartWorldMatrix } from './meshGeometry'
import {
  setNodeLocalTransform,
  worldMatrixToLocalTransform,
} from './partTransform'

function transformWith(
  overrides: Partial<ReturnType<typeof createIdentityTransform>>,
): ReturnType<typeof createIdentityTransform> {
  return { ...createIdentityTransform(), ...overrides }
}

function expectMatrixClose(actual: THREE.Matrix4, expected: THREE.Matrix4): void {
  const actualElements = actual.elements
  const expectedElements = expected.elements
  for (let index = 0; index < 16; index += 1) {
    expect(actualElements[index]).toBeCloseTo(expectedElements[index], 10)
  }
}

function documentWithGroupedPart(): ProjectDocument {
  const group = createGroup({
    id: 'group-rig',
    name: 'Rig',
    transform: transformWith({ position: { x: 2, y: -1, z: 0.5 } }),
  })
  const part = createPart({
    id: 'part-button',
    name: 'Button',
    parentGroupId: group.id,
    transform: transformWith({
      position: { x: 1, y: 0.5, z: 0 },
      pivot: { x: 0.25, y: 0.15, z: -0.1 },
    }),
  })

  return createProject({ groups: [group], parts: [part] })
}

describe('worldMatrixToLocalTransform', () => {
  it('removes a translated parent group from a moved world handle', () => {
    const document = documentWithGroupedPart()
    const part = document.parts[0]
    const targetWorld = new THREE.Matrix4().makeTranslation(5, 1, -0.5)

    const local = worldMatrixToLocalTransform(part, document, targetWorld)

    expect(local.position.x).toBeCloseTo(3, 10)
    expect(local.position.y).toBeCloseTo(2, 10)
    expect(local.position.z).toBeCloseTo(-1, 10)
    expect(local.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 })
    expect(local.scale).toEqual({ x: 1, y: 1, z: 1 })
  })

  it('keeps the saved pivot while converting rotation and scale', () => {
    const document = documentWithGroupedPart()
    const part = document.parts[0]
    const worldPivot = new THREE.Vector3(4, 2, 1)
    const worldRotation = new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(0, 1, 0),
      Math.PI / 2,
    )
    const targetWorld = new THREE.Matrix4().compose(
      worldPivot,
      worldRotation,
      new THREE.Vector3(2, 3, 0.5),
    )

    const local = worldMatrixToLocalTransform(part, document, targetWorld)
    const next = setNodeLocalTransform(document, part.id, local)
    const composed = createPartWorldMatrix(next.parts[0], next).multiply(
      new THREE.Matrix4().makeTranslation(
        next.parts[0].pivot.x,
        next.parts[0].pivot.y,
        next.parts[0].pivot.z,
      ),
    )

    expect(next.parts[0].pivot).toEqual(part.pivot)
    expectMatrixClose(composed, targetWorld)
  })

  it('round-trips an unchanged node handle matrix', () => {
    const document = documentWithGroupedPart()
    const part = document.parts[0]
    const world = createPartWorldMatrix(part, document)
    const handleWorld = world.multiply(
      new THREE.Matrix4().makeTranslation(
        part.pivot.x,
        part.pivot.y,
        part.pivot.z,
      ),
    )

    const local = worldMatrixToLocalTransform(part, document, handleWorld)
    const next = setNodeLocalTransform(document, part.id, local)

    expect(next.parts[0].position.x).toBeCloseTo(part.position.x, 10)
    expect(next.parts[0].position.y).toBeCloseTo(part.position.y, 10)
    expect(next.parts[0].position.z).toBeCloseTo(part.position.z, 10)
    expectMatrixClose(
      createPartWorldMatrix(next.parts[0], next).multiply(
        new THREE.Matrix4().makeTranslation(
          next.parts[0].pivot.x,
          next.parts[0].pivot.y,
          next.parts[0].pivot.z,
        ),
      ),
      handleWorld,
    )
  })

  it('can update a group transform as well as a part', () => {
    const document = documentWithGroupedPart()
    const group = document.groups[0]
    const targetWorld = new THREE.Matrix4().makeTranslation(-3, 0, 2)

    const local = worldMatrixToLocalTransform(group, document, targetWorld)
    const next = setNodeLocalTransform(document, group.id, local)

    expect(next.groups[0].position).toEqual({ x: -3, y: 0, z: 2 })
    expect(next.parts[0]).toEqual(document.parts[0])
  })
})

describe('one completed handle gesture', () => {
  it('records exactly one undo step for many previews', () => {
    const document = documentWithGroupedPart()
    const session = new EditorSession(document)
    const start = session.document.parts[0]
    const startX = start.position.x

    session.begin()
    for (const x of [1.25, 1.75, 2.5, 3]) {
      session.preview((current) =>
        setNodeLocalTransform(current, 'part-button', {
          position: { x, y: start.position.y, z: start.position.z },
          rotation: start.rotation,
          scale: start.scale,
        }),
      )
    }

    expect(session.document.parts[0].position.x).toBe(3)
    expect(session.commit()).toBe(true)
    expect(session.document.parts[0].position.x).toBe(3)

    expect(session.undo()).toBe(true)
    expect(session.document.parts[0].position.x).toBe(startX)
    expect(session.canUndo).toBe(false)
  })

  it('records no undo step for an unchanged gesture', () => {
    const document = documentWithGroupedPart()
    const session = new EditorSession(document)
    const part = session.document.parts[0]

    session.begin()
    session.preview((current) =>
      setNodeLocalTransform(current, part.id, {
        position: part.position,
        rotation: part.rotation,
        scale: part.scale,
      }),
    )

    expect(session.commit()).toBe(false)
    expect(session.canUndo).toBe(false)
  })
})
