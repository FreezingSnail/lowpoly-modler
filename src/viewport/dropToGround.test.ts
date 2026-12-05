import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type PartRecord,
  type ProjectDocument,
  type Transform,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { allocateUv, PROJECT_ATLAS_TEXTURE_ID } from '../paint/allocateUv'
import { createBoxMesh } from '../editor/primitives'
import {
  computeWorldVertexBounds,
  dropNodesToGround,
  dropNodesToGroundEdit,
  translateNodesInWorld,
} from './dropToGround'

function transform(overrides: Partial<Transform> = {}): Transform {
  return { ...createIdentityTransform(), ...overrides }
}

function boxPart(
  id: string,
  options: {
    parentGroupId?: string | null
    transform?: Transform
  } = {},
): PartRecord {
  return createPart({
    id,
    name: id,
    parentGroupId: options.parentGroupId ?? null,
    transform: options.transform ?? transform(),
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

function expectGround(document: ProjectDocument, nodeIds: readonly string[]): void {
  const bounds = computeWorldVertexBounds(document, nodeIds)
  expect(bounds).not.toBeNull()
  expect(bounds!.min.y).toBeCloseTo(0, 10)
}

describe('computeWorldVertexBounds', () => {
  it('uses transformed vertices below a nested group', () => {
    const root = createGroup({
      id: 'group-root',
      name: 'Root',
      transform: transform({ position: { x: 2, y: -1, z: 0.5 } }),
    })
    const nested = createGroup({
      id: 'group-nested',
      name: 'Nested',
      parentGroupId: root.id,
      transform: transform({ position: { x: 4, y: 2, z: 0 } }),
    })
    const part = boxPart('part-box', {
      parentGroupId: nested.id,
      transform: transform({ position: { x: 0, y: 1, z: 0 } }),
    })
    const document = createProject({ groups: [root, nested], parts: [part] })

    const bounds = computeWorldVertexBounds(document, [root.id])

    expect(bounds).not.toBeNull()
    expect(bounds!.min.x).toBeCloseTo(5.5, 10)
    expect(bounds!.min.y).toBeCloseTo(1.5, 10)
    expect(bounds!.max.x).toBeCloseTo(6.5, 10)
    expect(bounds!.max.y).toBeCloseTo(2.5, 10)
    expect(bounds!.center.z).toBeCloseTo(0.5, 10)
  })

  it('returns null for empty parts and rejects stale ids', () => {
    const empty = createPart({ id: 'part-empty', name: 'Empty' })
    const document = createProject({ parts: [empty] })

    expect(computeWorldVertexBounds(document, [empty.id])).toBeNull()
    expect(() => computeWorldVertexBounds(document, ['part-missing'])).toThrow(
      'unknown node',
    )
  })
})

describe('dropNodesToGround', () => {
  it('lands an elevated part with its lowest vertex at Y=0', () => {
    const part = boxPart('part-box', {
      transform: transform({ position: { x: 3, y: 2, z: -1 } }),
    })
    const document = createProject({ parts: [part] })

    const dropped = dropNodesToGround(document, [part.id])

    expect(dropped.parts[0].position).toEqual({ x: 3, y: 0.5, z: -1 })
    expectGround(dropped, [part.id])
  })

  it('lifts a partly buried part onto the ground', () => {
    const part = boxPart('part-box', {
      transform: transform({ position: { x: -2, y: -1.5, z: 4 } }),
    })
    const document = createProject({ parts: [part] })

    const dropped = dropNodesToGround(document, [part.id])

    expect(dropped.parts[0].position).toEqual({ x: -2, y: 0.5, z: 4 })
    expectGround(dropped, [part.id])
  })

  it('handles a rotated part under a translated, rotated and scaled parent', () => {
    const parent = createGroup({
      id: 'group-rig',
      name: 'Rig',
      transform: transform({
        position: { x: 2, y: -1, z: 0.5 },
        rotation: { x: 0.2, y: 0.6, z: -0.3, w: 0.718 },
        scale: { x: 2, y: 0.5, z: 1.75 },
      }),
    })
    const part = boxPart('part-box', {
      parentGroupId: parent.id,
      transform: transform({
        position: { x: 1, y: 0.75, z: -0.25 },
        rotation: { x: 0.4, y: -0.2, z: 0.1, w: 0.887 },
        scale: { x: 1.25, y: 0.8, z: 0.6 },
        pivot: { x: 0.2, y: -0.1, z: 0.3 },
      }),
    })
    const document = createProject({ groups: [parent], parts: [part] })
    const before = computeWorldVertexBounds(document, [part.id])!

    const dropped = dropNodesToGround(document, [part.id])
    const after = computeWorldVertexBounds(dropped, [part.id])!
    const droppedPart = dropped.parts[0]

    expectGround(dropped, [part.id])
    expect(after.min.x).toBeCloseTo(before.min.x, 10)
    expect(after.max.x).toBeCloseTo(before.max.x, 10)
    expect(after.min.z).toBeCloseTo(before.min.z, 10)
    expect(after.max.z).toBeCloseTo(before.max.z, 10)
    expect(droppedPart.rotation).toEqual(part.rotation)
    expect(droppedPart.scale).toEqual(part.scale)
    expect(droppedPart.pivot).toEqual(part.pivot)
    expect(dropped.groups[0]).toEqual(parent)
  })

  it('moves a multi-selection by one delta and preserves spacing and paint', () => {
    const first = boxPart('part-first', {
      transform: transform({ position: { x: -1, y: 2, z: 3 } }),
    })
    const second = boxPart('part-second', {
      transform: transform({ position: { x: 4, y: -1, z: -2 } }),
    })
    const allocated = allocateUv(
      createProject({ parts: [first, second] }),
      second.id,
      second.mesh.faces.map((face) => face.id),
    )
    const document = allocated.document
    const beforeTexture = document.textures.find(
      (texture) => texture.id === PROJECT_ATLAS_TEXTURE_ID,
    )!
    const beforeSecond = document.parts[1]

    const dropped = dropNodesToGround(document, [first.id, second.id])

    expectGround(dropped, [first.id, second.id])
    expect(dropped.parts[0].position).toEqual({ x: -1, y: 3.5, z: 3 })
    expect(dropped.parts[1].position).toEqual({ x: 4, y: 0.5, z: -2 })
    expect(dropped.parts[1].position.y - dropped.parts[0].position.y).toBeCloseTo(
      second.position.y - first.position.y,
      10,
    )
    expect(dropped.parts[0].mesh).toBe(first.mesh)
    expect(dropped.parts[1].mesh).toBe(beforeSecond.mesh)
    expect(dropped.parts[1].mesh.faces).toBe(beforeSecond.mesh.faces)
    expect(
      dropped.parts[1].mesh.faces.filter((face) => face.textureId !== null),
    ).toHaveLength(6)
    expect(dropped.textures).toBe(document.textures)
    expect(
      dropped.textures.find(
        (texture) => texture.id === PROJECT_ATLAS_TEXTURE_ID,
      ),
    ).toBe(beforeTexture)
  })

  it('moves a selected group once and leaves descendant transforms alone', () => {
    const group = createGroup({
      id: 'group-parts',
      name: 'Parts',
      transform: transform({ position: { x: 1, y: 3, z: -2 } }),
    })
    const part = boxPart('part-box', { parentGroupId: group.id })
    const document = createProject({ groups: [group], parts: [part] })

    const dropped = dropNodesToGround(document, [group.id])

    expectGround(dropped, [group.id])
    expect(dropped.groups[0].position).toEqual({ x: 1, y: 0.5, z: -2 })
    expect(dropped.parts[0]).toBe(part)
  })

  it('treats an already-grounded selection as a no-op', () => {
    const part = boxPart('part-box', {
      transform: transform({ position: { x: 2, y: 0.5, z: -1 } }),
    })
    const document = createProject({ parts: [part] })

    expect(dropNodesToGround(document, [part.id])).toBe(document)
  })
})

describe('translateNodesInWorld', () => {
  it('converts one world delta into a scaled parent space', () => {
    const group = createGroup({
      id: 'group-scale',
      name: 'Scale',
      transform: transform({
        position: { x: 5, y: 7, z: 9 },
        scale: { x: 2, y: 4, z: 0.5 },
      }),
    })
    const part = boxPart('part-box', {
      parentGroupId: group.id,
      transform: transform({ position: { x: 1, y: 2, z: 3 } }),
    })
    const document = createProject({ groups: [group], parts: [part] })

    const moved = translateNodesInWorld(document, [part.id], {
      x: 0,
      y: 2,
      z: 0,
    })

    expect(moved.parts[0].position).toEqual({ x: 1, y: 2.5, z: 3 })
    expect(moved.parts[0].rotation).toBe(part.rotation)
    expect(moved.parts[0].scale).toBe(part.scale)
    expect(moved.parts[0].pivot).toBe(part.pivot)
  })
})

describe('Drop to Ground as one edit', () => {
  it('records no history when the selection is already grounded', () => {
    const part = boxPart('part-box', {
      transform: transform({ position: { x: 0, y: 0.5, z: 0 } }),
    })
    const session = new EditorSession(createProject({ parts: [part] }))

    expect(session.apply(dropNodesToGroundEdit([part.id]))).toBe(false)
    expect(session.canUndo).toBe(false)
  })

  it('records one undo step for a whole multi-selection drop', () => {
    const first = boxPart('part-first', {
      transform: transform({ position: { x: 1, y: 2, z: 0 } }),
    })
    const second = boxPart('part-second', {
      transform: transform({ position: { x: 3, y: 1, z: 0 } }),
    })
    const start = createProject({ parts: [first, second] })
    const session = new EditorSession(start)

    expect(
      session.apply(dropNodesToGroundEdit([first.id, second.id])),
    ).toBe(true)
    expectGround(session.document, [first.id, second.id])
    expect(session.canUndo).toBe(true)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})
