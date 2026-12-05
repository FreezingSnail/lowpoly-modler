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
import { createBoxMesh } from '../editor/primitives'
import {
  computeWorldVertexBounds,
  type WorldVertexBounds,
} from './dropToGround'
import {
  ALIGN_AXES,
  alignPartsToAnchor,
  alignPartsToAnchorEdit,
  orderedSelectedPartIds,
  resolveAlignAnchorId,
} from './alignParts'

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

function boundsOf(
  document: ProjectDocument,
  partId: string,
): WorldVertexBounds {
  const bounds = computeWorldVertexBounds(document, [partId])
  expect(bounds).not.toBeNull()
  return bounds!
}

function expectAlignedOn(
  document: ProjectDocument,
  partIds: readonly string[],
  axis: 'x' | 'y' | 'z',
): void {
  const centers = partIds.map((partId) => boundsOf(document, partId).center[axis])
  for (const center of centers) {
    expect(center).toBeCloseTo(centers[0], 9)
  }
}

describe('orderedSelectedPartIds / resolveAlignAnchorId', () => {
  it('keeps click order, drops unknown ids and deduplicates', () => {
    const first = boxPart('part-first')
    const second = boxPart('part-second')
    const document = createProject({ parts: [first, second] })

    expect(
      orderedSelectedPartIds(document, [
        second.id,
        'part-missing',
        first.id,
        second.id,
      ]),
    ).toEqual([second.id, first.id])
  })

  it('uses the last selected part as the anchor only with two or more parts', () => {
    const first = boxPart('part-first')
    const second = boxPart('part-second')
    const document = createProject({ parts: [first, second] })

    expect(resolveAlignAnchorId(document, [])).toBeNull()
    expect(resolveAlignAnchorId(document, [first.id])).toBeNull()
    expect(
      resolveAlignAnchorId(document, ['part-missing', first.id]),
    ).toBeNull()
    expect(resolveAlignAnchorId(document, [first.id, second.id])).toBe(
      second.id,
    )
    expect(
      resolveAlignAnchorId(document, [first.id, second.id, 'part-missing']),
    ).toBe(second.id)
  })
})

describe('alignPartsToAnchor', () => {
  it.each(ALIGN_AXES)(
    'matches the world-bounds centre on %s and keeps the anchor intact',
    (axis) => {
      const mover = boxPart('part-mover', {
        transform: transform({ position: { x: -2, y: 1, z: 4 } }),
      })
      const anchor = boxPart('part-anchor', {
        transform: transform({ position: { x: 3, y: -1, z: -2 } }),
      })
      const document = createProject({ parts: [mover, anchor] })
      const anchorBefore = boundsOf(document, anchor.id)

      const aligned = alignPartsToAnchor(document, [mover.id, anchor.id], axis)

      expectAlignedOn(aligned, [mover.id, anchor.id], axis)
      expect(aligned.parts[1]).toBe(anchor)
      expect(boundsOf(aligned, anchor.id).center).toEqual(anchorBefore.center)

      const moverAfter = boundsOf(aligned, mover.id).center
      const moverBefore = boundsOf(document, mover.id).center
      for (const other of ALIGN_AXES) {
        if (other === axis) {
          continue
        }
        expect(moverAfter[other]).toBeCloseTo(moverBefore[other], 9)
      }
    },
  )

  it('treats the last selected part as the anchor regardless of document order', () => {
    const first = boxPart('part-first', {
      transform: transform({ position: { x: -4, y: 0, z: 0 } }),
    })
    const second = boxPart('part-second', {
      transform: transform({ position: { x: 6, y: 0, z: 0 } }),
    })
    const document = createProject({ parts: [first, second] })

    const aligned = alignPartsToAnchor(document, [second.id, first.id], 'x')

    expect(boundsOf(aligned, first.id).center.x).toBeCloseTo(-4, 9)
    expect(boundsOf(aligned, second.id).center.x).toBeCloseTo(-4, 9)
    expect(aligned.parts.find((part) => part.id === first.id)).toBe(first)
  })

  it('aligns differently sized and pivoted parts by bounds centre', () => {
    const pivoted = boxPart('part-pivoted', {
      transform: transform({ pivot: { x: 0.5, y: 0, z: 0 } }),
    })
    const large = boxPart('part-large', {
      transform: transform({
        position: { x: 2, y: 0, z: 0 },
        scale: { x: 2, y: 2, z: 2 },
      }),
    })
    const document = createProject({ parts: [pivoted, large] })
    const pivotedBefore = boundsOf(document, pivoted.id)

    const aligned = alignPartsToAnchor(
      document,
      [pivoted.id, large.id],
      'x',
    )

    expect(boundsOf(aligned, pivoted.id).center.x).toBeCloseTo(
      boundsOf(aligned, large.id).center.x,
      9,
    )
    expect(boundsOf(aligned, pivoted.id).size.x).toBeCloseTo(
      pivotedBefore.size.x,
      9,
    )
    const pivotedAfter = aligned.parts.find((part) => part.id === pivoted.id)!
    expect(pivotedAfter.scale).toEqual(pivoted.scale)
    expect(pivotedAfter.pivot).toEqual(pivoted.pivot)
    expect(pivotedAfter.rotation).toEqual(pivoted.rotation)
  })

  it('converts the world delta through a scaled and translated parent', () => {
    const parent = createGroup({
      id: 'group-parent',
      name: 'Parent',
      transform: transform({
        position: { x: 10, y: 0, z: 0 },
        scale: { x: 2, y: 1, z: 1 },
      }),
    })
    const mover = boxPart('part-mover', {
      parentGroupId: parent.id,
      transform: transform({ position: { x: 0, y: 0, z: 0 } }),
    })
    const anchor = boxPart('part-anchor', {
      parentGroupId: parent.id,
      transform: transform({ position: { x: 1, y: 0, z: 0 } }),
    })
    const document = createProject({ groups: [parent], parts: [mover, anchor] })

    const aligned = alignPartsToAnchor(document, [mover.id, anchor.id], 'x')

    // A two-world-unit gap under a ×2 parent is a one-unit local move.
    expect(aligned.parts[0].position).toEqual({ x: 1, y: 0, z: 0 })
    expect(aligned.parts[1]).toBe(anchor)
    expect(aligned.groups[0]).toBe(parent)
    expectAlignedOn(aligned, [mover.id, anchor.id], 'x')
  })

  it('aligns parts under a rotated, non-uniformly scaled parent without touching other axes', () => {
    const parent = createGroup({
      id: 'group-rig',
      name: 'Rig',
      transform: transform({
        position: { x: 2, y: -1, z: 0.5 },
        rotation: { x: 0.2, y: 0.6, z: -0.3, w: 0.718 },
        scale: { x: 2, y: 0.5, z: 1.75 },
      }),
    })
    const mover = boxPart('part-mover', {
      parentGroupId: parent.id,
      transform: transform({
        position: { x: -0.5, y: 0.25, z: 0.5 },
        rotation: { x: 0.4, y: -0.2, z: 0.1, w: 0.887 },
        scale: { x: 1.25, y: 0.8, z: 0.6 },
        pivot: { x: 0.2, y: -0.1, z: 0.3 },
      }),
    })
    const anchor = boxPart('part-anchor', {
      parentGroupId: parent.id,
      transform: transform({
        position: { x: 1, y: 0.5, z: -0.25 },
        scale: { x: 0.5, y: 1.5, z: 1 },
      }),
    })
    const document = createProject({ groups: [parent], parts: [mover, anchor] })
    const moverBefore = boundsOf(document, mover.id).center
    const anchorBefore = boundsOf(document, anchor.id).center

    const aligned = alignPartsToAnchor(document, [mover.id, anchor.id], 'x')

    expectAlignedOn(aligned, [mover.id, anchor.id], 'x')
    const moverAfter = boundsOf(aligned, mover.id).center
    expect(moverAfter.y).toBeCloseTo(moverBefore.y, 9)
    expect(moverAfter.z).toBeCloseTo(moverBefore.z, 9)
    expect(boundsOf(aligned, anchor.id).center).toEqual(anchorBefore)

    const moverPart = aligned.parts[0]
    expect(moverPart.rotation).toEqual(mover.rotation)
    expect(moverPart.scale).toEqual(mover.scale)
    expect(moverPart.pivot).toEqual(mover.pivot)
    expect(aligned.groups[0]).toBe(parent)
  })

  it('returns the same document with fewer than two usable parts', () => {
    const part = boxPart('part-one')
    const document = createProject({ parts: [part] })

    expect(alignPartsToAnchor(document, [part.id], 'x')).toBe(document)
    expect(alignPartsToAnchor(document, [part.id, 'part-missing'], 'x')).toBe(
      document,
    )
    expect(alignPartsToAnchor(document, [part.id, part.id], 'y')).toBe(
      document,
    )
  })

  it('treats an empty anchor or an already-aligned selection as a no-op', () => {
    const part = boxPart('part-one', {
      transform: transform({ position: { x: 1, y: 0, z: 0 } }),
    })
    const empty = createPart({ id: 'part-empty', name: 'Empty' })
    const withEmptyAnchor = createProject({ parts: [part, empty] })
    expect(
      alignPartsToAnchor(withEmptyAnchor, [part.id, empty.id], 'x'),
    ).toBe(withEmptyAnchor)

    const siblings = createProject({
      parts: [
        boxPart('part-a', {
          transform: transform({ position: { x: 1, y: 2, z: 3 } }),
        }),
        boxPart('part-b', {
          transform: transform({ position: { x: 1, y: -2, z: 5 } }),
        }),
      ],
    })
    expect(
      alignPartsToAnchor(siblings, [siblings.parts[0].id, siblings.parts[1].id], 'x'),
    ).toBe(siblings)
  })
})

describe('Align as one edit', () => {
  it('records one undo step for a whole multi-part alignment', () => {
    const first = boxPart('part-first', {
      transform: transform({ position: { x: -3, y: 0, z: 0 } }),
    })
    const second = boxPart('part-second', {
      transform: transform({ position: { x: 0, y: 0, z: 0 } }),
    })
    const third = boxPart('part-third', {
      transform: transform({ position: { x: 5, y: 0, z: 0 } }),
    })
    const start = createProject({ parts: [first, second, third] })
    const session = new EditorSession(start)

    expect(
      session.apply(
        alignPartsToAnchorEdit([first.id, third.id, second.id], 'x'),
      ),
    ).toBe(true)
    expectAlignedOn(
      session.document,
      [first.id, third.id, second.id],
      'x',
    )
    expect(session.canUndo).toBe(true)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('records no history when alignment changes nothing', () => {
    const first = boxPart('part-first', {
      transform: transform({ position: { x: 2, y: 4, z: 0 } }),
    })
    const second = boxPart('part-second', {
      transform: transform({ position: { x: 2, y: -1, z: 3 } }),
    })
    const session = new EditorSession(createProject({ parts: [first, second] }))

    expect(
      session.apply(alignPartsToAnchorEdit([first.id, second.id], 'x')),
    ).toBe(false)
    expect(session.canUndo).toBe(false)
  })
})
