import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  validateProjectDocument,
  type GroupRecord,
  type NodeRecord,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type Vec3,
} from './document'
import { groupSiblings } from './partEdits'
import {
  attachNode,
  attachNodeEdit,
  detachNode,
  reparentNode,
  setNodePivot,
  setNodePivotEdit,
} from './rigEdits'
import { EditorSession } from './session'
import { createNodeWorldMatrix } from '../viewport/meshGeometry'

function transformWith(
  overrides: Partial<ReturnType<typeof createIdentityTransform>>,
): ReturnType<typeof createIdentityTransform> {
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

function findNode(document: ProjectDocument, nodeId: string): NodeRecord {
  const node =
    document.parts.find((part) => part.id === nodeId) ??
    document.groups.find((group) => group.id === nodeId)
  if (node === undefined) {
    throw new Error(`missing node ${nodeId}`)
  }
  return node
}

function expectWorldUnchanged(
  before: ProjectDocument,
  after: ProjectDocument,
  nodeIds: readonly string[],
): void {
  for (const nodeId of nodeIds) {
    const expected = createNodeWorldMatrix(findNode(before, nodeId), before)
    const actual = createNodeWorldMatrix(findNode(after, nodeId), after)
    for (let index = 0; index < 16; index += 1) {
      expect(actual.elements[index]).toBeCloseTo(expected.elements[index], 9)
    }
  }
}

function keyedClip(nodeId: string, position: Vec3): ProjectDocument['clips'][number] {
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
            position: { ...position },
            rotation: { x: 0, y: 0, z: 0, w: 1 },
          },
        ],
      },
    ],
  }
}

function nestedRig(): {
  document: ProjectDocument
  part: PartRecord
  nested: GroupRecord
} {
  const root = createGroup({
    id: 'group-root',
    name: 'Root',
    transform: transformWith({
      position: { x: 1, y: -2, z: 0.5 },
      rotation: quat('y', Math.PI / 6),
      scale: { x: 1.5, y: 1.5, z: 1.5 },
    }),
  })
  const nested = createGroup({
    id: 'group-nested',
    name: 'Nested',
    parentGroupId: root.id,
    transform: transformWith({
      position: { x: -0.25, y: 1, z: 0.5 },
      rotation: quat('z', -Math.PI / 5),
      scale: { x: 0.75, y: 0.75, z: 0.75 },
    }),
  })
  const part = createPart({
    id: 'part-door',
    name: 'Door',
    parentGroupId: nested.id,
    transform: transformWith({
      position: { x: 0.4, y: -0.3, z: 0.9 },
      rotation: quat('y', Math.PI / 3),
      scale: { x: 1.25, y: 0.6, z: 2 },
      pivot: { x: 0.1, y: -0.2, z: 0.05 },
    }),
  })

  return {
    document: createProject({ groups: [root, nested], parts: [part] }),
    part,
    nested,
  }
}

describe('setNodePivot', () => {
  it('preserves the world pose of an off-center part under nested rotated parents', () => {
    const { document, part } = nestedRig()
    const nextPivot = { x: 0.6, y: 0.35, z: -0.45 }

    const moved = setNodePivot(document, part.id, nextPivot)

    expect(moved.parts[0].pivot).toEqual(nextPivot)
    expect(moved.parts[0].position).not.toEqual(part.position)
    expectWorldUnchanged(document, moved, [part.id])
    expect(validateProjectDocument(moved)).toEqual([])
  })

  it('preserves a group and its descendants when the group pivot moves', () => {
    const { document, part, nested } = nestedRig()
    const next = setNodePivot(document, nested.id, { x: -0.4, y: 0.2, z: 0.15 })

    expect(next.groups[1].pivot).toEqual({ x: -0.4, y: 0.2, z: 0.15 })
    expectWorldUnchanged(document, next, [nested.id, part.id])
    expect(validateProjectDocument(next)).toEqual([])
  })

  it('rejects a keyed target and leaves the project untouched', () => {
    const { document, part } = nestedRig()
    const keyed = { ...document, clips: [keyedClip(part.id, part.position)] }
    expect(validateProjectDocument(keyed)).toEqual([])

    expect(() =>
      setNodePivot(keyed, part.id, { x: 0.5, y: 0.5, z: 0.5 }),
    ).toThrow('keyed')
    expect(keyed.parts[0]).toBe(part)
  })

  it('rejects a compensation that overflows the local transform', () => {
    const { document, part } = nestedRig()
    const oversized = {
      ...document,
      parts: [{ ...part, scale: { x: 10, y: 10, z: 10 } }],
    }

    expect(() =>
      setNodePivot(oversized, part.id, { x: 1e308, y: 0, z: 0 }),
    ).toThrow('not representable')
    expect(oversized.parts[0]).not.toBe(part)
    expect(oversized.parts[0].pivot).toEqual(part.pivot)
  })

  it('returns the same snapshot for an unchanged pivot', () => {
    const { document, part } = nestedRig()
    expect(setNodePivot(document, part.id, part.pivot)).toBe(document)
  })

  it('returns the same snapshot for an unchanged pivot even when keyed', () => {
    const { document, part } = nestedRig()
    const keyed = { ...document, clips: [keyedClip(part.id, part.position)] }
    expect(setNodePivot(keyed, part.id, part.pivot)).toBe(keyed)
  })
})

describe('reparentNode', () => {
  it('keeps the world pose across rotated nested parents', () => {
    const root = createGroup({
      id: 'group-root',
      name: 'Root',
      transform: transformWith({
        position: { x: 1, y: 0, z: 0 },
        rotation: quat('y', Math.PI / 6),
        scale: { x: 1.5, y: 1.5, z: 1.5 },
      }),
    })
    const oldParent = createGroup({
      id: 'group-old',
      name: 'Old',
      parentGroupId: root.id,
      transform: transformWith({
        position: { x: 0, y: 1, z: 0 },
        rotation: quat('z', -Math.PI / 5),
        scale: { x: 0.75, y: 0.75, z: 0.75 },
      }),
    })
    const newParent = createGroup({
      id: 'group-new',
      name: 'New',
      parentGroupId: root.id,
      transform: transformWith({
        position: { x: 2, y: 0, z: 1 },
        rotation: quat('x', Math.PI / 3),
        scale: { x: 1.25, y: 1.25, z: 1.25 },
      }),
    })
    const part = createPart({
      id: 'part-wheel',
      name: 'Wheel',
      parentGroupId: oldParent.id,
      transform: transformWith({
        position: { x: 0.5, y: 0.5, z: 0 },
        rotation: quat('y', Math.PI / 7),
        pivot: { x: 0.1, y: 0.2, z: -0.05 },
      }),
    })
    const document = createProject({
      groups: [root, oldParent, newParent],
      parts: [part],
    })

    const moved = reparentNode(document, part.id, newParent.id)

    expect(moved.parts[0].parentGroupId).toBe(newParent.id)
    expectWorldUnchanged(document, moved, [part.id])
    expect(validateProjectDocument(moved)).toEqual([])
  })

  it('preserves the world pose with nonuniform old and new parent scales', () => {
    const oldParent = createGroup({
      id: 'group-old',
      name: 'Old',
      transform: transformWith({ scale: { x: 1.5, y: 0.75, z: 2 } }),
    })
    const newParent = createGroup({
      id: 'group-new',
      name: 'New',
      transform: transformWith({
        position: { x: 2, y: -1, z: 0.5 },
        scale: { x: 0.5, y: 2, z: 1 },
      }),
    })
    const part = createPart({
      id: 'part-panel',
      name: 'Panel',
      parentGroupId: oldParent.id,
      transform: transformWith({
        position: { x: 0.4, y: 0.5, z: -0.2 },
        pivot: { x: 0.15, y: -0.25, z: 0.3 },
      }),
    })
    const document = createProject({
      groups: [oldParent, newParent],
      parts: [part],
    })

    const moved = reparentNode(document, part.id, newParent.id)

    expect(moved.parts[0].parentGroupId).toBe(newParent.id)
    expectWorldUnchanged(document, moved, [part.id])
    expect(validateProjectDocument(moved)).toEqual([])
  })

  it('detaches a node to the root and preserves its world pose', () => {
    const parent = createGroup({
      id: 'group-parent',
      name: 'Parent',
      transform: transformWith({
        position: { x: -1, y: 2, z: 0.5 },
        rotation: quat('z', Math.PI / 4),
        scale: { x: 1.5, y: 0.75, z: 1.25 },
      }),
    })
    const part = createPart({
      id: 'part-hinge',
      name: 'Hinge',
      parentGroupId: parent.id,
      transform: transformWith({
        position: { x: 0.5, y: -0.5, z: 0 },
        pivot: { x: 0.25, y: 0.1, z: -0.1 },
      }),
    })
    const document = createProject({ groups: [parent], parts: [part] })

    const detached = detachNode(document, part.id)

    expect(detached.parts[0].parentGroupId).toBeNull()
    expectWorldUnchanged(document, detached, [part.id])
    expect(validateProjectDocument(detached)).toEqual([])
  })

  it('rejects a group attached under its own descendant', () => {
    const a = createGroup({ id: 'group-a', name: 'A' })
    const b = createGroup({ id: 'group-b', name: 'B', parentGroupId: a.id })
    const c = createGroup({ id: 'group-c', name: 'C', parentGroupId: b.id })
    const document = createProject({ groups: [a, b, c] })

    expect(() => reparentNode(document, a.id, b.id)).toThrow('descendant')
    expect(() => reparentNode(document, a.id, a.id)).toThrow('descendant')
    expect(() => reparentNode(document, b.id, c.id)).toThrow('descendant')
  })

  it('rejects missing nodes and missing parent groups', () => {
    const part = createPart({ id: 'part-free', name: 'Free' })
    const other = createPart({ id: 'part-other', name: 'Other' })
    const document = createProject({ parts: [part, other] })

    expect(() => reparentNode(document, part.id, 'group-missing')).toThrow(
      'unknown parent group',
    )
    expect(() => reparentNode(document, 'part-missing', null)).toThrow(
      'unknown node',
    )
    expect(() => reparentNode(document, part.id, other.id)).toThrow(
      'unknown parent group',
    )
  })

  it('rejects a non-invertible parent transform', () => {
    const zeroScale = createGroup({
      id: 'group-zero',
      name: 'Zero',
      transform: transformWith({ scale: { x: 0, y: 1, z: 1 } }),
    })
    const part = createPart({ id: 'part-free', name: 'Free' })
    const document = createProject({ groups: [zeroScale], parts: [part] })

    expect(() => reparentNode(document, part.id, zeroScale.id)).toThrow(
      'non-invertible',
    )
  })

  it('rejects a reparent whose local transform would require shear', () => {
    const shearedParent = createGroup({
      id: 'group-sheared',
      name: 'Sheared',
      transform: transformWith({ scale: { x: 2, y: 1, z: 0.5 } }),
    })
    const part = createPart({
      id: 'part-rotated',
      name: 'Rotated',
      transform: transformWith({
        position: { x: 0.5, y: 0.25, z: 0 },
        rotation: quat('z', Math.PI / 4),
      }),
    })
    const document = createProject({
      groups: [shearedParent],
      parts: [part],
    })
    const session = new EditorSession(document)

    expect(() => reparentNode(document, part.id, shearedParent.id)).toThrow(
      'shear',
    )
    expect(() =>
      session.apply(attachNodeEdit(part.id, shearedParent.id)),
    ).toThrow('shear')
    expect(session.document).toBe(document)
    expect(session.canUndo).toBe(false)
    expect(validateProjectDocument(document)).toEqual([])
  })

  it('rejects a subtree that already contains authored keys', () => {
    const group = createGroup({ id: 'group-arm', name: 'Arm' })
    const keyedPart = createPart({
      id: 'part-forearm',
      name: 'Forearm',
      parentGroupId: group.id,
    })
    const target = createGroup({ id: 'group-body', name: 'Body' })
    const document = createProject({
      groups: [group, target],
      parts: [keyedPart],
      clips: [keyedClip(keyedPart.id, keyedPart.position)],
    })
    expect(validateProjectDocument(document)).toEqual([])

    expect(() => reparentNode(document, group.id, target.id)).toThrow(
      'subtree contains animation keys',
    )
  })

  it('returns the same snapshot for an unchanged parent', () => {
    const part = createPart({ id: 'part-free', name: 'Free' })
    const document = createProject({ parts: [part] })
    expect(reparentNode(document, part.id, null)).toBe(document)
  })
})

describe('rig edit undo', () => {
  it('records one undo step for a pivot move', () => {
    const { document, part } = nestedRig()
    const session = new EditorSession(document)
    const start = session.document

    expect(
      session.apply(setNodePivotEdit(part.id, { x: 0.3, y: -0.1, z: 0.4 })),
    ).toBe(true)
    expectWorldUnchanged(start, session.document, [part.id])
    expect(session.document).not.toBe(start)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('records one undo step for an attachment', () => {
    const oldParent = createGroup({ id: 'group-old', name: 'Old' })
    const newParent = createGroup({
      id: 'group-new',
      name: 'New',
      transform: transformWith({
        position: { x: 2, y: 1, z: 0 },
        rotation: quat('y', Math.PI / 5),
      }),
    })
    const part = createPart({
      id: 'part-arm',
      name: 'Arm',
      parentGroupId: oldParent.id,
      transform: transformWith({
        position: { x: 0.5, y: 0, z: 0 },
        rotation: quat('z', Math.PI / 6),
        pivot: { x: 0.2, y: 0, z: 0 },
      }),
    })
    const start = createProject({
      groups: [oldParent, newParent],
      parts: [part],
    })
    const session = new EditorSession(start)

    expect(session.apply(attachNodeEdit(part.id, newParent.id))).toBe(true)
    expect(session.document.parts[0].parentGroupId).toBe(newParent.id)
    expectWorldUnchanged(start, session.document, [part.id])

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })
})

describe('identity grouping compatibility', () => {
  it('attaches to the identity group created by groupSiblings without moving anything', () => {
    const parent = createGroup({ id: 'group-root', name: 'Root' })
    const left = createPart({
      id: 'part-left',
      name: 'Left',
      parentGroupId: parent.id,
      transform: transformWith({ position: { x: -1, y: 0.5, z: 2 } }),
    })
    const right = createPart({
      id: 'part-right',
      name: 'Right',
      parentGroupId: parent.id,
      transform: transformWith({ position: { x: 3, y: 1, z: -2 } }),
    })
    const outside = createPart({
      id: 'part-outside',
      name: 'Outside',
      transform: transformWith({
        position: { x: 0.5, y: 2, z: 0.25 },
        rotation: quat('x', Math.PI / 4),
        pivot: { x: 0.1, y: -0.2, z: 0.3 },
      }),
    })
    const start = createProject({
      groups: [parent],
      parts: [left, right, outside],
    })

    const grouped = groupSiblings(start, [left.id, right.id], {
      id: 'group-pair',
      name: 'Pair',
    })
    const pair = grouped.groups.find((group) => group.id === 'group-pair')!
    expect(pair.position).toEqual(pair.pivot)
    expect(pair.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 })
    expect(pair.scale).toEqual({ x: 1, y: 1, z: 1 })
    expectWorldUnchanged(start, grouped, [left.id, right.id])

    const attached = attachNode(grouped, outside.id, pair.id)
    expect(attached.parts.find((part) => part.id === outside.id)!.parentGroupId).toBe(
      pair.id,
    )
    expectWorldUnchanged(start, attached, [outside.id])
    expect(validateProjectDocument(attached)).toEqual([])
  })
})
