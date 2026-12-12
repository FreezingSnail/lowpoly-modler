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
import { createBoxMesh, createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import { createClip, setKey } from '../editor/animationEdits'
import { alignPartsToAnchor } from '../viewport/alignParts'
import { computeWorldVertexBounds } from '../viewport/dropToGround'
import {
  MAX_ALIGN_PARTS,
  validateEditBatch,
  type EditBatchResult,
} from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

function transform(overrides: Partial<Transform> = {}): Transform {
  return { ...createIdentityTransform(), ...overrides }
}

function boxPart(
  id: string,
  options: { parentGroupId?: string | null; transform?: Transform } = {},
): PartRecord {
  return createPart({
    id,
    name: id,
    parentGroupId: options.parentGroupId ?? null,
    transform: options.transform ?? transform(),
    mesh: createBoxMesh({ idPrefix: id }),
  })
}

function setup(
  document: ProjectDocument,
  viewState?: ReturnType<typeof createPartViewState>,
) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    ...(viewState === undefined ? {} : { getPartViewState: () => viewState }),
  })
  return { session, api }
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

function centerOf(document: ProjectDocument, partId: string) {
  const bounds = computeWorldVertexBounds(document, [partId])
  if (bounds === null) throw new Error(`no bounds for ${partId}`)
  return bounds.center
}

function alignCommand(overrides: Record<string, unknown> = {}) {
  return {
    type: 'align-parts',
    partIds: ['part-a', 'part-anchor'],
    anchorId: 'part-anchor',
    axis: 'y',
    ...overrides,
  }
}

const batchOf = (commands: unknown[], baseRevision = 0) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

function expectIssue(
  result: EditBatchResult,
  code: string,
  path: string,
  field: string,
  messagePart?: string,
): void {
  expect(result.ok).toBe(false)
  if (result.ok) return
  expect(result.issues).toEqual([
    expect.objectContaining({ code, path, field }),
  ])
  if (messagePart !== undefined) {
    expect(result.issues[0].message).toContain(messagePart)
  }
}

/** Four axle-X cylinders at varying heights (demo fixture). */
function wheelsDocument(): ProjectDocument {
  const axleX = {
    x: 0,
    y: 0,
    z: Math.SQRT1_2,
    w: Math.SQRT1_2,
  }
  const wheels = [0.3, 0.9, 1.4, 2.0].map((y, index) =>
    createPrimitivePart({
      id: `wheel-${index}`,
      name: `Wheel ${index}`,
      kind: 'cylinder',
      transform: transform({
        position: { x: index * 2 - 3, y, z: index - 1.5 },
        rotation: axleX,
      }),
    }),
  )
  return createProject({ id: 'project-wheels', name: 'Wheels', parts: wheels })
}

function twoBoxesDocument(): ProjectDocument {
  return createProject({
    parts: [
      boxPart('part-a', {
        transform: transform({ position: { x: -2, y: 1, z: 4 } }),
      }),
      boxPart('part-anchor', {
        transform: transform({ position: { x: 3, y: -1, z: -2 } }),
      }),
    ],
  })
}

describe('align-parts DSL validation', () => {
  it('accepts 2..MAX distinct partIds with anchor and axis', () => {
    expect(validateEditBatch(batchOf([alignCommand()]))).toEqual([])
    const atCap = Array.from(
      { length: MAX_ALIGN_PARTS },
      (_, i) => `part-${i}`,
    )
    expect(
      validateEditBatch(
        batchOf([
          alignCommand({
            partIds: atCap,
            anchorId: atCap[atCap.length - 1],
          }),
        ]),
      ),
    ).toEqual([])
  })

  it('rejects one part, over-cap lists and duplicates', () => {
    expect(
      validateEditBatch(
        batchOf([alignCommand({ partIds: ['part-a'], anchorId: 'part-a' })]),
      ),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-part-ids',
        path: 'commands[0].partIds',
        field: 'partIds',
      }),
    ])

    const overCap = Array.from(
      { length: MAX_ALIGN_PARTS + 1 },
      (_, i) => `part-${i}`,
    )
    expect(
      validateEditBatch(batchOf([alignCommand({ partIds: overCap })])),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-part-ids',
        path: 'commands[0].partIds',
        field: 'partIds',
      }),
    ])

    expect(
      validateEditBatch(
        batchOf([alignCommand({ partIds: ['part-a', 'part-a'] })]),
      ),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-part-ids',
        path: 'commands[0].partIds[1]',
        field: 'partIds',
      }),
    ])
  })

  it('rejects an invalid axis', () => {
    expect(
      validateEditBatch(batchOf([alignCommand({ axis: 'w' })])),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-axis',
        path: 'commands[0].axis',
        field: 'axis',
      }),
    ])
  })
})

describe('align-parts planner', () => {
  it('demo: aligns four wheel centers on Y, lateral coords and anchor untouched', () => {
    const start = wheelsDocument()
    const ids = ['wheel-0', 'wheel-1', 'wheel-2', 'wheel-3']
    const centersBefore = ids.map((id) => centerOf(start, id))
    const anchorBefore = findPart(start, 'wheel-0')
    const { session, api } = setup(start)

    const result = api.execute(
      batchOf([
        alignCommand({ partIds: ids, anchorId: 'wheel-0', axis: 'y' }),
      ]),
    )
    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: { partIds: ['wheel-1', 'wheel-2', 'wheel-3'], faceIds: [] },
    })

    const targetY = centersBefore[0].y
    ids.forEach((id, index) => {
      const center = centerOf(session.document, id)
      expect(center.y).toBeCloseTo(targetY, 9)
      expect(center.x).toBeCloseTo(centersBefore[index].x, 9)
      expect(center.z).toBeCloseTo(centersBefore[index].z, 9)
    })
    // Anchor record byte-identical (same object) and excluded from affected.
    expect(findPart(session.document, 'wheel-0')).toBe(anchorBefore)
    expect(findPart(session.document, 'wheel-0')).toEqual(anchorBefore)
  })

  it('kernel-compare: deep-equals alignPartsToAnchor with anchor last', () => {
    const start = twoBoxesDocument()
    const expected = alignPartsToAnchor(
      start,
      ['part-a', 'part-anchor'],
      'x',
    )
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf([alignCommand({ axis: 'x' })]),
    )
    expect(result).toMatchObject({
      ok: true,
      affected: { partIds: ['part-a'], faceIds: [] },
    })
    expect(session.document).toEqual(expected)
    expect(centerOf(session.document, 'part-a').x).toBeCloseTo(
      centerOf(session.document, 'part-anchor').x,
      9,
    )
    expect(centerOf(session.document, 'part-a').y).toBeCloseTo(1, 9)
    expect(centerOf(session.document, 'part-a').z).toBeCloseTo(4, 9)
  })

  it('nested rotated parent (45°): world centers match, other axes unchanged', () => {
    const parent = createGroup({
      id: 'group-rot',
      name: 'Rot',
      transform: transform({
        position: { x: 2, y: -1, z: 0.5 },
        rotation: { x: 0.2, y: Math.SQRT1_2, z: -0.3, w: 0.66 },
        scale: { x: 2, y: 0.5, z: 1.75 },
      }),
    })
    const mover = boxPart('part-a', {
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
      transform: transform({ position: { x: 1, y: 0.5, z: -0.25 } }),
    })
    const start = createProject({
      groups: [parent],
      parts: [mover, anchor],
    })
    const moverBefore = centerOf(start, 'part-a')
    const { session, api } = setup(start)

    const result = api.execute(batchOf([alignCommand({ axis: 'x' })]))
    expect(result.ok).toBe(true)
    expect(centerOf(session.document, 'part-a').x).toBeCloseTo(
      centerOf(session.document, 'part-anchor').x,
      9,
    )
    const moverAfter = centerOf(session.document, 'part-a')
    expect(moverAfter.y).toBeCloseTo(moverBefore.y, 9)
    expect(moverAfter.z).toBeCloseTo(moverBefore.z, 9)
    const moved = findPart(session.document, 'part-a')
    expect(moved.rotation).toEqual(mover.rotation)
    expect(moved.scale).toEqual(mover.scale)
    expect(moved.pivot).toEqual(mover.pivot)
    expect(session.document.groups[0]).toBe(parent)
    expect(findPart(session.document, 'part-anchor')).toBe(anchor)
  })

  it('nested scaled parent: local move is world delta divided by parent scale', () => {
    const parent = createGroup({
      id: 'group-parent',
      name: 'Parent',
      transform: transform({
        position: { x: 10, y: 0, z: 0 },
        scale: { x: 2, y: 1, z: 1 },
      }),
    })
    const mover = boxPart('part-a', { parentGroupId: parent.id })
    const anchor = boxPart('part-anchor', {
      parentGroupId: parent.id,
      transform: transform({ position: { x: 1, y: 0, z: 0 } }),
    })
    const start = createProject({ groups: [parent], parts: [mover, anchor] })
    const { session, api } = setup(start)

    expect(api.execute(batchOf([alignCommand({ axis: 'x' })])).ok).toBe(true)
    // Two world units under a ×2 parent = one local unit (kernel scenario).
    expect(findPart(session.document, 'part-a').position).toEqual({
      x: 1,
      y: 0,
      z: 0,
    })
    expect(findPart(session.document, 'part-anchor')).toBe(anchor)
  })

  it('idempotence: aligning an aligned set is a no-op (revision unchanged)', () => {
    const start = twoBoxesDocument()
    const { session, api } = setup(start)
    const first = api.execute(batchOf([alignCommand({ axis: 'y' })]))
    expect(first).toMatchObject({ ok: true, revision: 1 })
    const afterFirst = session.document

    const second = api.execute(batchOf([alignCommand({ axis: 'y' })], 1))
    expect(second).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: { partIds: [], faceIds: [] },
    })
    expect(session.document).toBe(afterFirst)
  })

  it('rejects anchor not included in partIds (planner, distinct message)', () => {
    const start = twoBoxesDocument()
    const extra = boxPart('part-extra')
    const doc = createProject({ parts: [...start.parts, extra] })
    const { session, api } = setup(doc)
    expectIssue(
      api.execute(
        batchOf([
          alignCommand({
            partIds: ['part-a', 'part-anchor'],
            anchorId: 'part-extra',
          }),
        ]),
      ),
      'invalid-part-ids',
      'commands[0].anchorId',
      'anchorId',
      'is not one of partIds',
    )
    expect(session.document).toBe(doc)
  })

  it('rejects missing part, missing anchor and group ids per member', () => {
    const start = twoBoxesDocument()
    const { session, api } = setup(start)

    expectIssue(
      api.execute(
        batchOf([
          alignCommand({ partIds: ['part-a', 'part-missing'], anchorId: 'part-missing' }),
        ]),
      ),
      'unknown-part',
      'commands[0].partIds[1]',
      'partIds',
      'unknown part "part-missing"',
    )

    const withGroup = createProject({
      ...start,
      groups: [
        {
          id: 'group-g',
          name: 'G',
          parentGroupId: null,
          position: { x: 0, y: 0, z: 0 },
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          scale: { x: 1, y: 1, z: 1 },
          pivot: { x: 0, y: 0, z: 0 },
        },
      ],
    })
    const grouped = setup(withGroup)
    expectIssue(
      grouped.api.execute(
        batchOf([
          alignCommand({ partIds: ['part-a', 'group-g'], anchorId: 'group-g' }),
        ]),
      ),
      'unknown-part',
      'commands[0].partIds[1]',
      'partIds',
      'is a group, not a part',
    )
    expect(session.document).toBe(start)
  })

  it('locked non-anchor and locked anchor both reject (UI checks every part)', () => {
    const start = twoBoxesDocument()

    const lockedMover = setup(
      start,
      createPartViewState({ lockedPartIds: ['part-a'] }),
    )
    expectIssue(
      lockedMover.api.execute(batchOf([alignCommand()])),
      'part-locked',
      'commands[0].partIds[0]',
      'partIds',
    )
    expect(lockedMover.session.document).toBe(start)

    const lockedAnchor = setup(
      start,
      createPartViewState({ lockedPartIds: ['part-anchor'] }),
    )
    expectIssue(
      lockedAnchor.api.execute(batchOf([alignCommand()])),
      'part-locked',
      'commands[0].partIds[1]',
      'partIds',
    )
    expect(lockedAnchor.session.document).toBe(start)
    expect(lockedAnchor.session.canUndo).toBe(false)
  })

  it('hidden parts reject like the UI action (part-hidden)', () => {
    const start = twoBoxesDocument()
    const hidden = setup(
      start,
      createPartViewState({ hiddenPartIds: ['part-a'] }),
    )
    expectIssue(
      hidden.api.execute(batchOf([alignCommand()])),
      'part-hidden',
      'commands[0].partIds[0]',
      'partIds',
    )
    expect(hidden.session.document).toBe(start)
  })

  it('keyed parts align at rest like transform-part (keys preserved)', () => {
    const base = twoBoxesDocument()
    const withClip = createClip(base, {
      id: 'clip-a',
      name: 'Clip',
      endFrame: 24,
    })
    const keyed = setKey(withClip, 'clip-a', 'part-a', {
      frame: 0,
      position: { x: -2, y: 1, z: 4 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
    })
    const { session, api } = setup(keyed)

    const result = api.execute(batchOf([alignCommand()]))
    expect(result).toMatchObject({
      ok: true,
      affected: { partIds: ['part-a'], faceIds: [] },
    })
    expect(centerOf(session.document, 'part-a').y).toBeCloseTo(
      centerOf(session.document, 'part-anchor').y,
      9,
    )
    // Animation track untouched: still keyed at the original rest pose.
    expect(session.document.clips).toEqual(keyed.clips)
    expect(session.document.clips[0].tracks[0].keys).toHaveLength(1)
  })

  it('singular parent (zero-scale ancestor) rejects distinctly', () => {
    const parent = createGroup({
      id: 'group-flat',
      name: 'Flat',
      transform: transform({
        position: { x: 5, y: 0, z: 0 },
        scale: { x: 0, y: 1, z: 1 },
      }),
    })
    const mover = boxPart('part-a', { parentGroupId: parent.id })
    const anchor = boxPart('part-anchor', {
      transform: transform({ position: { x: 3, y: 0, z: 0 } }),
    })
    const start = createProject({ groups: [parent], parts: [mover, anchor] })
    const { session, api } = setup(start)

    expectIssue(
      api.execute(batchOf([alignCommand({ axis: 'x' })])),
      'singular-parent',
      'commands[0].partIds[0]',
      'partIds',
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('empty anchor / empty member follow kernel no-op semantics', () => {
    const empty = createPart({
      id: 'part-empty',
      name: 'Empty',
      transform: transform({ position: { x: 9, y: 9, z: 9 } }),
    })
    const mover = boxPart('part-a', {
      transform: transform({ position: { x: -2, y: 1, z: 4 } }),
    })
    const start = createProject({ parts: [mover, empty] })
    const { session, api } = setup(start)

    // Empty anchor: kernel returns the same document → planner no-op.
    const result = api.execute(
      batchOf([
        alignCommand({
          partIds: ['part-a', 'part-empty'],
          anchorId: 'part-empty',
          axis: 'x',
        }),
      ]),
    )
    expect(result).toEqual({
      ok: true,
      revision: 0,
      label: null,
      affected: { partIds: [], faceIds: [] },
    })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)

    // Empty non-anchor member is skipped, the rest still align.
    const doc2 = createProject({
      parts: [
        mover,
        empty,
        boxPart('part-anchor', {
          transform: transform({ position: { x: 3, y: -1, z: -2 } }),
        }),
      ],
    })
    const second = setup(doc2)
    const result2 = second.api.execute(
      batchOf([
        alignCommand({
          partIds: ['part-a', 'part-empty', 'part-anchor'],
          anchorId: 'part-anchor',
          axis: 'x',
        }),
      ]),
    )
    expect(result2).toMatchObject({
      ok: true,
      affected: { partIds: ['part-a'], faceIds: [] },
    })
  })

  it('rollback: align in candidate, failing sibling discards whole batch', () => {
    const start = twoBoxesDocument()
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf([
        alignCommand(),
        {
          type: 'transform-part',
          partId: 'part-missing',
          position: { x: 1, y: 0, z: 0 },
        },
      ]),
    )
    expect(result.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('undo/redo deep-equal the kernel result', () => {
    const start = wheelsDocument()
    const ids = ['wheel-0', 'wheel-1', 'wheel-2', 'wheel-3']
    const expected = alignPartsToAnchor(
      start,
      ['wheel-1', 'wheel-2', 'wheel-3', 'wheel-0'],
      'y',
    )
    const { session, api } = setup(start)

    expect(
      api.execute(
        batchOf([alignCommand({ partIds: ids, anchorId: 'wheel-0' })]),
      ).ok,
    ).toBe(true)
    expect(session.document).toEqual(expected)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.redo()).toBe(true)
    expect(session.document).toEqual(expected)
  })

  it('executeAsync parity: same affected ids', async () => {
    const start = twoBoxesDocument()
    const { api } = setup(start)
    const result = await api.executeAsync(batchOf([alignCommand()]))
    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: { partIds: ['part-a'], faceIds: [] },
    })
  })
})
