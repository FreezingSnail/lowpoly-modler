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
import { allocateUv } from '../paint/allocateUv'
import { computeWorldVertexBounds } from '../viewport/dropToGround'
import {
  validateEditBatch,
  type EditBatchResult,
} from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

type Axis = 'x' | 'y' | 'z'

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

function setup(document: ProjectDocument, lockedPartIds: string[] = []) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({
    session,
    getPartViewState: () => createPartViewState({ lockedPartIds }),
  })
  return { session, api }
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

/** Local length per the command definition: mesh extent × |local scale|. */
function localLength(document: ProjectDocument, partId: string, axis: Axis): number {
  const part = findPart(document, partId)
  const values = part.mesh.vertices.map((v) => v.position[axis])
  const extent = Math.max(...values) - Math.min(...values)
  return extent * Math.abs(part.scale[axis])
}

function expectLength(
  document: ProjectDocument,
  partId: string,
  axis: Axis,
  target: number,
): void {
  const actual = localLength(document, partId, axis)
  expect(
    Math.abs(actual - target),
    `${partId}.${axis}: ${actual} vs ${target}`,
  ).toBeLessThanOrEqual(1e-6 * Math.max(1, target))
}

function setDimensionsCommand(overrides: Record<string, unknown> = {}) {
  return {
    type: 'set-dimensions',
    partId: 'part-box',
    dimensions: { x: 4 },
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

function boxDocument(): ProjectDocument {
  return createProject({ parts: [boxPart('part-box')] })
}

describe('set-dimensions DSL validation', () => {
  it('accepts one or more positive axes', () => {
    expect(validateEditBatch(batchOf([setDimensionsCommand()]))).toEqual([])
    expect(
      validateEditBatch(
        batchOf([
          setDimensionsCommand({ dimensions: { x: 2, y: 3, z: 0.5 } }),
        ]),
      ),
    ).toEqual([])
  })

  it('rejects empty dimensions, nonpositive and non-finite values', () => {
    expect(
      validateEditBatch(batchOf([setDimensionsCommand({ dimensions: {} })])),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-dimensions',
        path: 'commands[0].dimensions',
        field: 'dimensions',
      }),
    ])
    for (const value of [0, -1, Number.NaN, Infinity]) {
      expect(
        validateEditBatch(
          batchOf([setDimensionsCommand({ dimensions: { x: value } })]),
        ),
        `x=${String(value)}`,
      ).toEqual([
        expect.objectContaining({
          code: 'invalid-dimensions',
          path: 'commands[0].dimensions.x',
          field: 'dimensions',
        }),
      ])
    }
  })

  it('rejects unknown dimension keys and missing dimensions', () => {
    // A record with only an unknown key reports both problems.
    expect(
      validateEditBatch(
        batchOf([setDimensionsCommand({ dimensions: { w: 1 } })]),
      ),
    ).toEqual([
      expect.objectContaining({
        code: 'unknown-field',
        path: 'commands[0].dimensions.w',
        field: 'dimensions',
      }),
      expect.objectContaining({
        code: 'invalid-dimensions',
        path: 'commands[0].dimensions',
        field: 'dimensions',
      }),
    ])
    expect(
      validateEditBatch(
        batchOf([{ type: 'set-dimensions', partId: 'part-box' }]),
      ),
    ).toEqual([
      expect.objectContaining({
        code: 'missing-field',
        path: 'commands[0].dimensions',
        field: 'dimensions',
      }),
    ])
  })
})

describe('set-dimensions planner', () => {
  it('basic: set x length exactly via scale, other axes untouched', () => {
    const start = boxDocument()
    const before = findPart(start, 'part-box')
    // Unit box mesh: local extent 1 on every axis at scale 1.
    const { session, api } = setup(start)

    const result = api.execute(batchOf([setDimensionsCommand()]))
    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: { partIds: ['part-box'], faceIds: [] },
    })

    const after = findPart(session.document, 'part-box')
    expect(after.scale).toEqual({ x: 4, y: 1, z: 1 })
    expectLength(session.document, 'part-box', 'x', 4)
    expectLength(session.document, 'part-box', 'y', 1)
    expectLength(session.document, 'part-box', 'z', 1)
    // Only scale changed: position/rotation/pivot/mesh records preserved.
    expect(after.position).toBe(before.position)
    expect(after.rotation).toBe(before.rotation)
    expect(after.pivot).toBe(before.pivot)
    expect(after.mesh).toBe(before.mesh)
  })

  it('multi-axis set with unspecified axes preserved', () => {
    const start = createProject({
      parts: [
        boxPart('part-box', {
          transform: transform({ scale: { x: 2, y: 3, z: 4 } }),
        }),
      ],
    })
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf([
        setDimensionsCommand({ dimensions: { x: 6, z: 2 } }),
      ]),
    )
    expect(result.ok).toBe(true)
    const after = findPart(session.document, 'part-box')
    // Extent 1: x length was 2 → target 6 (factor 3); z was 4 → target 2
    // (factor 0.5); y untouched at scale 3.
    expect(after.scale).toEqual({ x: 6, y: 3, z: 2 })
    expectLength(session.document, 'part-box', 'x', 6)
    expectLength(session.document, 'part-box', 'y', 3)
    expectLength(session.document, 'part-box', 'z', 2)
  })

  it('negative scale mirror: sign preserved, length uses absolute scale', () => {
    const start = createProject({
      parts: [
        boxPart('part-box', {
          transform: transform({ scale: { x: -1, y: 1, z: 1 } }),
        }),
      ],
    })
    const { session, api } = setup(start)
    expect(
      api.execute(
        batchOf([setDimensionsCommand({ dimensions: { x: 3 } })]),
      ).ok,
    ).toBe(true)
    expect(findPart(session.document, 'part-box').scale.x).toBe(-3)
    expectLength(session.document, 'part-box', 'x', 3)
  })

  it('nested rotated+scaled parent: LOCAL definition stays exact', () => {
    const parent = createGroup({
      id: 'group-rig',
      name: 'Rig',
      transform: transform({
        position: { x: 2, y: -1, z: 0.5 },
        rotation: { x: 0.2, y: 0.6, z: -0.3, w: 0.718 },
        scale: { x: 2, y: 0.5, z: 1.75 },
      }),
    })
    const child = boxPart('part-box', {
      parentGroupId: parent.id,
      transform: transform({
        position: { x: -0.5, y: 0.25, z: 0.5 },
        pivot: { x: 0.2, y: -0.1, z: 0.3 },
      }),
    })
    const start = createProject({ groups: [parent], parts: [child] })
    const { session, api } = setup(start)

    expect(
      api.execute(
        batchOf([setDimensionsCommand({ dimensions: { x: 3 } })]),
      ).ok,
    ).toBe(true)

    // Local definition (before ancestors): extent 1 × |scale.x| = 3.
    expect(findPart(session.document, 'part-box').scale.x).toBe(3)
    expectLength(session.document, 'part-box', 'x', 3)
    expect(findPart(session.document, 'part-box').pivot).toEqual(
      child.pivot,
    )
    expect(session.document.groups[0]).toBe(parent)

    // Consequence of the definition: the world length differs (parent
    // scale/rotation apply on top) — document, don't "fix".
    const world = computeWorldVertexBounds(session.document, ['part-box'])!
    expect(Math.abs(world.size.x - 3)).toBeGreaterThan(0.1)
  })

  it('zero-depth plane: y rejects zero-extent, x succeeds', () => {
    const plane = createPrimitivePart({
      id: 'part-plane',
      name: 'Plane',
      kind: 'plane',
      transform: transform(),
    })
    const start = createProject({ parts: [plane] })
    const { session, api } = setup(start)

    expectIssue(
      api.execute(
        batchOf([
          setDimensionsCommand({
            partId: 'part-plane',
            dimensions: { y: 1 },
          }),
        ]),
      ),
      'zero-extent',
      'commands[0].dimensions.y',
      'dimensions',
    )
    expect(session.document).toBe(start)

    const ok = api.execute(
      batchOf([
        setDimensionsCommand({
          partId: 'part-plane',
          dimensions: { x: 2 },
        }),
      ]),
    )
    expect(ok.ok).toBe(true)
    expectLength(session.document, 'part-plane', 'x', 2)
  })

  it('degenerate point-cloud axis and vertex-less part reject zero-extent', () => {
    const flat = createPart({
      id: 'part-flat',
      name: 'Flat',
      mesh: {
        vertices: [
          { id: 'v0', position: { x: 1, y: 0, z: 0 } },
          { id: 'v1', position: { x: 1, y: 1, z: 0 } },
          { id: 'v2', position: { x: 1, y: 0, z: 1 } },
        ],
        faces: [
          {
            id: 'face-tri',
            vertexIds: ['v0', 'v1', 'v2'],
            baseColor: [1, 2, 3, 255],
            textureId: null,
            slot: null,
            uvs: null,
          },
        ],
      },
    })
    const empty = createPart({ id: 'part-empty', name: 'Empty' })
    const start = createProject({ parts: [flat, empty] })
    const { session, api } = setup(start)

    expectIssue(
      api.execute(
        batchOf([
          setDimensionsCommand({
            partId: 'part-flat',
            dimensions: { x: 2 },
          }),
        ]),
      ),
      'zero-extent',
      'commands[0].dimensions.x',
      'dimensions',
    )
    expectIssue(
      api.execute(
        batchOf([
          setDimensionsCommand({
            partId: 'part-empty',
            dimensions: { y: 2 },
          }),
        ]),
      ),
      'zero-extent',
      'commands[0].dimensions.y',
      'dimensions',
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('out-of-range factors reject (resize bounds 0.001..1000 reused)', () => {
    const start = boxDocument()
    const { session, api } = setup(start)

    // Factor 2000 > MAX_RESIZE_FACTOR.
    expectIssue(
      api.execute(
        batchOf([setDimensionsCommand({ dimensions: { x: 2000 } })]),
      ),
      'invalid-factor',
      'commands[0].dimensions.x',
      'dimensions',
    )
    // Factor 0.0005 < MIN_RESIZE_FACTOR.
    expectIssue(
      api.execute(
        batchOf([setDimensionsCommand({ dimensions: { x: 0.0005 } })]),
      ),
      'invalid-factor',
      'commands[0].dimensions.x',
      'dimensions',
    )
    expect(session.document).toBe(start)

    // Boundary factors are accepted.
    const edge = setup(boxDocument())
    expect(
      edge.api.execute(
        batchOf([setDimensionsCommand({ dimensions: { x: 1000 } })]),
      ).ok,
    ).toBe(true)
    expectLength(edge.session.document, 'part-box', 'x', 1000)
  })

  it('nonfinite factor from a huge target rejects', () => {
    const start = boxDocument()
    const { session, api } = setup(start)
    expectIssue(
      api.execute(
        batchOf([setDimensionsCommand({ dimensions: { x: 1e308 } })]),
      ),
      'invalid-factor',
      'commands[0].dimensions.x',
      'dimensions',
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('zero current length (zero scale) rejects as invalid-factor', () => {
    const start = createProject({
      parts: [
        boxPart('part-box', {
          transform: transform({ scale: { x: 0, y: 1, z: 1 } }),
        }),
      ],
    })
    const { session, api } = setup(start)
    expectIssue(
      api.execute(
        batchOf([setDimensionsCommand({ dimensions: { x: 2 } })]),
      ),
      'invalid-factor',
      'commands[0].dimensions.x',
      'dimensions',
    )
    expect(session.document).toBe(start)
  })

  it('already-exact dimensions are a no-op', () => {
    const start = boxDocument()
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf([setDimensionsCommand({ dimensions: { x: 1 } })]),
    )
    expect(result).toEqual({
      ok: true,
      revision: 0,
      label: null,
      affected: { partIds: [], faceIds: [] },
    })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects missing part, group-as-part and locked part', () => {
    const start = boxDocument()
    const { session, api } = setup(start)
    expectIssue(
      api.execute(
        batchOf([setDimensionsCommand({ partId: 'part-missing' })]),
      ),
      'unknown-part',
      'commands[0].partId',
      'partId',
      'unknown part "part-missing"',
    )
    expect(session.document).toBe(start)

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
        batchOf([setDimensionsCommand({ partId: 'group-g' })]),
      ),
      'unknown-part',
      'commands[0].partId',
      'partId',
      'is a group, not a part',
    )

    const locked = setup(start, ['part-box'])
    expectIssue(
      locked.api.execute(batchOf([setDimensionsCommand()])),
      'part-locked',
      'commands[0].partId',
      'partId',
    )
    expect(locked.session.document).toBe(start)
    expect(locked.session.canUndo).toBe(false)
  })

  it('stale baseRevision rejects without touching the document', () => {
    const start = boxDocument()
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf([setDimensionsCommand()], 99),
    )
    expect(result).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rollback: failing sibling discards the dimension change', () => {
    const start = boxDocument()
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf([
        setDimensionsCommand(),
        {
          type: 'transform-part',
          partId: 'part-missing',
          position: { x: 1, y: 0, z: 0 },
        },
      ]),
    )
    expect(result.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(findPart(session.document, 'part-box').scale).toEqual({
      x: 1,
      y: 1,
      z: 1,
    })
  })

  it('undo/redo restores scale deep-equal; UVs untouched throughout', () => {
    const allocated = allocateUv(boxDocument(), 'part-box', [
      findPart(boxDocument(), 'part-box').mesh.faces[0].id,
    ]).document
    const start = allocated
    const before = findPart(start, 'part-box')
    const { session, api } = setup(start)

    expect(api.execute(batchOf([setDimensionsCommand()])).ok).toBe(true)
    const after = findPart(session.document, 'part-box')
    expect(after.mesh).toBe(before.mesh)
    expect(after.mesh).toEqual(before.mesh)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(findPart(session.document, 'part-box').scale).toEqual({
      x: 1,
      y: 1,
      z: 1,
    })

    expect(session.redo()).toBe(true)
    expect(findPart(session.document, 'part-box').scale.x).toBe(4)
    expectLength(session.document, 'part-box', 'x', 4)
  })

  it('executeAsync parity', async () => {
    const start = boxDocument()
    const { session, api } = setup(start)
    const result = await api.executeAsync(batchOf([setDimensionsCommand()]))
    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: { partIds: ['part-box'], faceIds: [] },
    })
    expect(findPart(session.document, 'part-box').scale.x).toBe(4)
  })

  it('demo: wheel diameter/width exact, pivot and axle rotation unchanged', () => {
    const wheel = createPrimitivePart({
      id: 'wheel-0',
      name: 'Wheel',
      kind: 'cylinder',
      transform: transform({
        position: { x: 1, y: 0.5, z: -2 },
        // Rotate the cylinder Y axle onto world X.
        rotation: {
          x: 0,
          y: 0,
          z: Math.SQRT1_2,
          w: Math.SQRT1_2,
        },
        pivot: { x: 0.1, y: 0.2, z: 0 },
      }),
    })
    const start = createProject({ parts: [wheel] })
    const { session, api } = setup(start)

    const result = api.execute(
      batchOf([
        setDimensionsCommand({
          partId: 'wheel-0',
          // Local definition: x/z are the diameter axes (extent 1 each),
          // y is the axle/width axis (extent 1). Targets below are the
          // exact requested local lengths.
          dimensions: { y: 2, z: 2, x: 0.5 },
        }),
      ]),
    )
    expect(result.ok).toBe(true)

    const after = findPart(session.document, 'wheel-0')
    expectLength(session.document, 'wheel-0', 'x', 0.5)
    expectLength(session.document, 'wheel-0', 'y', 2)
    expectLength(session.document, 'wheel-0', 'z', 2)
    // Measured errors are far tighter than the 1e-6 tolerance here.
    expect(
      Math.abs(localLength(session.document, 'wheel-0', 'y') - 2),
    ).toBeLessThan(1e-12)
    // Pivot, position and axle rotation records unchanged.
    expect(after.pivot).toBe(wheel.pivot)
    expect(after.position).toBe(wheel.position)
    expect(after.rotation).toBe(wheel.rotation)
    expect(after.mesh).toBe(wheel.mesh)
  })

  it('compact create_part equivalent: box, non-unit primitive and rotated child match exact dimensions', () => {
    const parent = createGroup({
      id: 'group-cargo',
      name: 'Cargo',
      transform: transform({ position: { x: 2, y: 0, z: 0 } }),
    })
    const start = createProject({ groups: [parent] })
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf([
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 1, y: 0.5, z: -2 },
          partId: 'crate-1',
          rotation: { x: 0, y: 0, z: 0, w: 1 },
          name: 'Crate',
          baseColor: [200, 150, 60, 255],
          parentGroupId: 'group-cargo',
        },
        {
          type: 'set-dimensions',
          partId: 'crate-1',
          dimensions: { x: 1.2, y: 0.8, z: 1 },
        },
      ]),
    )
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.revision).toBe(1)
    expect(session.revision).toBe(1)
    const box = findPart(session.document, 'crate-1')
    expect(box.parentGroupId).toBe('group-cargo')
    expect(box.name).toBe('Crate')
    expect(box.position).toEqual({ x: 1, y: 0.5, z: -2 })
    expect(box.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 })
    expect(box.mesh.faces.every((face) => face.baseColor.join(',') === '200,150,60,255')).toBe(true)
    expectLength(session.document, 'crate-1', 'x', 1.2)
    expectLength(session.document, 'crate-1', 'y', 0.8)
    expectLength(session.document, 'crate-1', 'z', 1)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)

    const nonUnitStart = createProject()
    const nonUnit = setup(nonUnitStart)
    expect(
      nonUnit.api.execute(
        batchOf([
          {
            type: 'add-part',
            primitive: 'car-body',
            position: { x: 0, y: 0, z: 0 },
            partId: 'vehicle-body',
            baseColor: [10, 20, 30, 255],
          },
          {
            type: 'set-dimensions',
            partId: 'vehicle-body',
            dimensions: { x: 1.6, y: 1.34, z: 2.92 },
          },
        ]),
      ).ok,
    ).toBe(true)
    expectLength(nonUnit.session.document, 'vehicle-body', 'x', 1.6)
    expectLength(nonUnit.session.document, 'vehicle-body', 'y', 1.34)
    expectLength(nonUnit.session.document, 'vehicle-body', 'z', 2.92)

    const childStart = createProject({ groups: [parent] })
    const child = setup(childStart)
    expect(
      child.api.execute(
        batchOf([
          {
            type: 'add-part',
            primitive: 'wedge',
            position: { x: 0.5, y: 1, z: -0.25 },
            partId: 'roof-child',
            parentGroupId: 'group-cargo',
            rotation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
          },
          {
            type: 'set-dimensions',
            partId: 'roof-child',
            dimensions: { x: 2, y: 1, z: 3 },
          },
        ]),
      ).ok,
    ).toBe(true)
    const roof = findPart(child.session.document, 'roof-child')
    expect(roof.parentGroupId).toBe('group-cargo')
    expect(roof.rotation.y).toBeCloseTo(Math.SQRT1_2, 12)
    expect(roof.rotation.w).toBeCloseTo(Math.SQRT1_2, 12)
    expectLength(child.session.document, 'roof-child', 'x', 2)
    expectLength(child.session.document, 'roof-child', 'y', 1)
    expectLength(child.session.document, 'roof-child', 'z', 3)
  })

  it('compact create_part equivalent: flat-axis sizing, stale revision and duplicate id leave the document unchanged', () => {
    const start = createProject()
    const flat = setup(start)
    const flatResult = flat.api.execute(
      batchOf([
        {
          type: 'add-part',
          primitive: 'plane',
          position: { x: 0, y: 0, z: 0 },
          partId: 'ground-plane',
        },
        {
          type: 'set-dimensions',
          partId: 'ground-plane',
          dimensions: { x: 2, y: 1, z: 2 },
        },
      ]),
    )
    expect(flatResult.ok).toBe(false)
    if (!flatResult.ok) {
      expect(
        flatResult.issues.some(
          (entry) =>
            entry.code === 'zero-extent' &&
            entry.path === 'commands[1].dimensions.y',
        ),
      ).toBe(true)
    }
    expect(flat.session.document).toBe(start)
    expect(flat.session.revision).toBe(0)
    expect(flat.session.canUndo).toBe(false)

    const stale = setup(start)
    const staleResult = stale.api.execute(
      batchOf(
        [
          {
            type: 'add-part',
            primitive: 'box',
            position: { x: 0, y: 0, z: 0 },
            partId: 'fresh-box',
          },
          {
            type: 'set-dimensions',
            partId: 'fresh-box',
            dimensions: { x: 1 },
          },
        ],
        99,
      ),
    )
    expect(staleResult).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(stale.session.document).toBe(start)
    expect(stale.session.revision).toBe(0)
    expect(stale.session.canUndo).toBe(false)

    const duplicateStart = createProject({
      parts: [boxPart('taken-part')],
    })
    const duplicate = setup(duplicateStart)
    const duplicateResult = duplicate.api.execute(
      batchOf([
        {
          type: 'add-part',
          primitive: 'box',
          position: { x: 0, y: 0, z: 0 },
          partId: 'taken-part',
        },
        {
          type: 'set-dimensions',
          partId: 'taken-part',
          dimensions: { x: 1 },
        },
      ]),
    )
    expect(duplicateResult.ok).toBe(false)
    if (!duplicateResult.ok) {
      expect(
        duplicateResult.issues.some(
          (entry) =>
            entry.code === 'duplicate-id' &&
            entry.path === 'commands[0].partId',
        ),
      ).toBe(true)
    }
    expect(duplicate.session.document).toBe(duplicateStart)
    expect(duplicate.session.revision).toBe(0)
    expect(duplicate.session.canUndo).toBe(false)
  })
})
