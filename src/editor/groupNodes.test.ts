import { describe, expect, it } from 'vitest'
import { createGroup, createIdentityTransform, createPart, createProject } from './document'
import { collectGroupPartIds, computeNodesBounds } from './groupNodes'
import { createBoxMesh } from './primitives'

function boxPart(id: string, parentGroupId: string | null = null) {
  return createPart({
    id,
    name: id,
    parentGroupId,
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

function translated(x: number, y: number, z: number) {
  const transform = createIdentityTransform()
  transform.position = { x, y, z }
  return transform
}

describe('collectGroupPartIds', () => {
  it('walks nested groups and excludes outside parts', () => {
    const root = createGroup({ id: 'group-root', name: 'Root' })
    const nested = createGroup({
      id: 'group-nested',
      name: 'Nested',
      parentGroupId: root.id,
    })
    const direct = boxPart('part-direct', root.id)
    const inside = boxPart('part-inside', nested.id)
    const outside = boxPart('part-outside')
    const document = createProject({
      groups: [root, nested],
      parts: [direct, inside, outside],
    })

    expect(collectGroupPartIds(document, root.id)).toEqual([
      direct.id,
      inside.id,
    ])
    expect(collectGroupPartIds(document, nested.id)).toEqual([inside.id])
  })
})

describe('computeNodesBounds', () => {
  it('centres a nested selection in the shared parent space', () => {
    const root = createGroup({ id: 'group-root', name: 'Root' })
    const body = {
      ...boxPart('part-body', root.id),
      ...translated(1, 1, 0),
    }
    const nested = createGroup({
      id: 'group-nested',
      name: 'Nested',
      parentGroupId: root.id,
      transform: translated(4, 0, 0),
    })
    const wheel = {
      ...boxPart('part-wheel', nested.id),
      ...translated(0, 2, 0),
    }
    const document = createProject({
      groups: [root, nested],
      parts: [body, wheel],
    })

    const bounds = computeNodesBounds(document, [body.id, nested.id])

    expect(bounds).not.toBeNull()
    expect(bounds!.center.x).toBeCloseTo(2.5, 10)
    expect(bounds!.center.y).toBeCloseTo(1.5, 10)
    expect(bounds!.center.z).toBeCloseTo(0, 10)
    expect(bounds!.size.x).toBeCloseTo(4, 10)
    expect(bounds!.size.y).toBeCloseTo(2, 10)
    expect(bounds!.size.z).toBeCloseTo(1, 10)
  })

  it('returns null for a selection with no mesh vertices', () => {
    const empty = createPart({ id: 'part-empty', name: 'Empty' })
    const document = createProject({ parts: [empty] })

    expect(computeNodesBounds(document, [empty.id])).toBeNull()
  })

  it('rejects a stale node id', () => {
    const document = createProject()

    expect(() => computeNodesBounds(document, ['part-missing'])).toThrow(
      'unknown node',
    )
  })
})
