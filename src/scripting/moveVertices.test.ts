import { describe, expect, it } from 'vitest'
import {
  createGroup,
  createIdentityTransform,
  createPart,
  createProject,
  type MappedFace,
  type PartRecord,
  type ProjectDocument,
} from '../editor/document'
import { createSampleDocument } from '../editor/document.fixtures'
import { translateVertices } from '../editor/editCorners'
import { createPrimitivePart } from '../editor/primitives'
import { EditorSession } from '../editor/session'
import { createPartViewState } from '../editor/editability'
import {
  MAX_MOVE_VERTICES,
  validateEditBatch,
  type EditBatchResult,
  type PartTopologyVerticesInspectionResult,
} from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

const DELTA = { x: 0, y: 0.5, z: 0.25 }

function setup(
  document: ProjectDocument,
  lockedPartIds: string[] = [],
) {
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

function positionOf(document: ProjectDocument, partId: string, vertexId: string) {
  const vertex = findPart(document, partId).mesh.vertices.find(
    (candidate) => candidate.id === vertexId,
  )
  if (vertex === undefined) throw new Error(`missing vertex ${vertexId}`)
  return vertex.position
}

function topologyVertices(
  api: ReturnType<typeof createLiveEditorApi>,
  partId: string,
): PartTopologyVerticesInspectionResult {
  return api.inspectDetails({
    kind: 'part-topology',
    partId,
    element: 'vertices',
  }) as PartTopologyVerticesInspectionResult
}

function moveCommand(overrides: Record<string, unknown> = {}) {
  return {
    type: 'move-vertices',
    partId: 'part-wall',
    vertexIds: ['vertex-wall-2', 'vertex-wall-3'],
    delta: { ...DELTA },
    ...overrides,
  }
}

const batchOf = (commands: unknown[], extra: object = {}) => ({
  dslVersion: 1,
  baseRevision: 0,
  ...extra,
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

describe('move-vertices DSL validation', () => {
  it('accepts one distinct vertex and caps the list at MAX_MOVE_VERTICES', () => {
    expect(
      validateEditBatch(batchOf([moveCommand({ vertexIds: ['vertex-wall-2'] })])),
    ).toEqual([])
    const atCap = Array.from(
      { length: MAX_MOVE_VERTICES },
      (_, index) => `vertex-cap-${index}`,
    )
    expect(
      validateEditBatch(batchOf([moveCommand({ vertexIds: atCap })])),
    ).toEqual([])
  })

  it('rejects empty, oversized and duplicate vertex lists', () => {
    const empty = validateEditBatch(
      batchOf([moveCommand({ vertexIds: [] })]),
    )
    expect(empty).toEqual([
      expect.objectContaining({
        code: 'invalid-vertex-ids',
        path: 'commands[0].vertexIds',
        field: 'vertexIds',
      }),
    ])

    const oversized = Array.from(
      { length: MAX_MOVE_VERTICES + 1 },
      (_, index) => `vertex-cap-${index}`,
    )
    const tooMany = validateEditBatch(
      batchOf([moveCommand({ vertexIds: oversized })]),
    )
    expect(tooMany).toEqual([
      expect.objectContaining({
        code: 'invalid-vertex-ids',
        path: 'commands[0].vertexIds',
        field: 'vertexIds',
      }),
    ])

    const duplicate = validateEditBatch(
      batchOf([
        moveCommand({ vertexIds: ['vertex-wall-2', 'vertex-wall-2'] }),
      ]),
    )
    expect(duplicate).toEqual([
      expect.objectContaining({
        code: 'invalid-vertex-ids',
        path: 'commands[0].vertexIds[1]',
        field: 'vertexIds',
      }),
    ])
  })

  it('rejects non-finite delta components and missing fields', () => {
    const nonfinite = validateEditBatch(
      batchOf([moveCommand({ delta: { x: Infinity, y: 0, z: 0 } })]),
    )
    expect(nonfinite).toEqual([
      expect.objectContaining({
        code: 'invalid-delta',
        path: 'commands[0].delta.x',
        field: 'delta',
      }),
    ])

    expect(
      validateEditBatch(
        batchOf([moveCommand({ delta: { x: 0, y: Number.NaN, z: 0 } })]),
      ),
    ).toEqual([
      expect.objectContaining({ code: 'invalid-delta' }),
    ])

    const missing = validateEditBatch(
      batchOf([{ type: 'move-vertices', partId: 'part-wall' }]),
    )
    expect(missing.map((issue) => issue.code)).toContain('missing-field')
    expect(missing.map((issue) => issue.field)).toEqual(
      expect.arrayContaining(['vertexIds', 'delta']),
    )
  })
})

describe('move-vertices planner', () => {
  it('demo: moves the two upper wall corners together, verified by part-topology', () => {
    const start = createSampleDocument()
    const { session, api } = setup(start)

    const discovered = topologyVertices(api, 'part-wall')
    const maxY = Math.max(
      ...discovered.items.map((item) => item.position.y),
    )
    const upperIds = discovered.items
      .filter((item) => item.position.y === maxY)
      .map((item) => item.vertexId)
    expect(upperIds).toEqual(['vertex-wall-2', 'vertex-wall-3'])

    const result = api.execute(
      batchOf([moveCommand({ vertexIds: upperIds })]),
    )
    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: {
        partIds: ['part-wall'],
        faceIds: ['face-wall-front'],
        vertexIds: ['vertex-wall-2', 'vertex-wall-3'],
      },
    })

    const after = topologyVertices(api, 'part-wall')
    const byId = new Map(
      after.items.map((item) => [item.vertexId, item.position]),
    )
    expect(byId.get('vertex-wall-2')).toEqual({ x: 1, y: 2.5, z: 0.25 })
    expect(byId.get('vertex-wall-3')).toEqual({ x: -1, y: 2.5, z: 0.25 })
    // Untouched corners keep their exact positions.
    expect(byId.get('vertex-wall-0')).toEqual({ x: -1, y: 0, z: 0 })
    expect(byId.get('vertex-wall-1')).toEqual({ x: 1, y: 0, z: 0 })
    expect(session.revision).toBe(1)
  })

  it('matches the GUI translateVertices kernel output exactly', () => {
    const start = createSampleDocument()
    const { session, api } = setup(start)
    const expected = translateVertices(
      start,
      'part-wall',
      ['vertex-wall-2', 'vertex-wall-3'],
      DELTA,
    )

    const result = api.execute(batchOf([moveCommand()]))
    expect(result.ok).toBe(true)
    expect(session.document).toEqual(expected)
    expect(positionOf(session.document, 'part-wall', 'vertex-wall-2')).toEqual(
      expected.parts[0].mesh.vertices[2].position,
    )
  })

  it('keeps painted quad UVs, baseColor and texture bytes intact', () => {
    const start = createSampleDocument()
    const { session, api } = setup(start)
    const before = findPart(start, 'part-wall').mesh.faces[0] as MappedFace
    const pixelsBefore = start.textures.find(
      (texture) => texture.id === before.textureId,
    )!.pixels

    const result = api.execute(batchOf([moveCommand()]))
    expect(result.ok).toBe(true)

    const after = findPart(session.document, 'part-wall').mesh
      .faces[0] as MappedFace
    expect(after.id).toBe(before.id)
    expect(after.vertexIds).toEqual(before.vertexIds)
    expect(after.uvs).toEqual(before.uvs)
    expect(after.baseColor).toEqual(before.baseColor)
    expect(after.textureId).toBe(before.textureId)
    expect(after.slot).toBe(before.slot)
    const texture = session.document.textures.find(
      (candidate) => candidate.id === after.textureId,
    )!
    expect(texture.pixels).toBe(pixelsBefore)
    // Shading flags untouched (none authored on the sample quad).
    expect(after.smoothShading).toBeUndefined()
  })

  it('reports incident faces once for shared vertices, in mesh order', () => {
    const box = createPrimitivePart({
      id: 'part-box',
      name: 'Box',
      kind: 'box',
      transform: createIdentityTransform(),
    })
    const start = createProject({
      id: 'project-box',
      name: 'Box',
      parts: [box],
    })
    const { session, api } = setup(start)
    const vertexIds = ['part-box-vertex-6', 'part-box-vertex-7']

    // Independent expectation from the pre-edit mesh: every face touching a
    // moved vertex, in mesh order, each exactly once.
    const expectedFaces = box.mesh.faces
      .filter((face) =>
        face.vertexIds.some((vertexId) => vertexIds.includes(vertexId)),
      )
      .map((face) => face.id)
    expect(new Set(expectedFaces).size).toBe(expectedFaces.length)
    expect(expectedFaces.length).toBeGreaterThan(1)

    const result = api.execute({
      dslVersion: 1,
      baseRevision: 0,
      commands: [
        {
          type: 'move-vertices',
          partId: 'part-box',
          vertexIds,
          delta: { x: 0.25, y: 0, z: 0 },
        },
      ],
    })
    expect(result).toMatchObject({
      ok: true,
      affected: {
        partIds: ['part-box'],
        faceIds: expectedFaces,
        vertexIds,
      },
    })
    expect(positionOf(session.document, 'part-box', 'part-box-vertex-6')).toEqual(
      { x: 0.75, y: 0.5, z: 0.5 },
    )
  })

  it('treats a zero delta as a no-op: revision, document and history unchanged', () => {
    const start = createSampleDocument()
    const { session, api } = setup(start)

    const result = api.execute(
      batchOf([moveCommand({ delta: { x: 0, y: 0, z: 0 } })]),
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

  it('still validates targets for a zero delta', () => {
    const start = createSampleDocument()
    const locked = setup(start, ['part-wall'])
    expectIssue(
      locked.api.execute(
        batchOf([moveCommand({ delta: { x: 0, y: 0, z: 0 } })]),
      ),
      'part-locked',
      'commands[0].partId',
      'partId',
    )
    expect(locked.session.document).toBe(start)

    const { api } = setup(start)
    expectIssue(
      api.execute(
        batchOf([
          moveCommand({
            vertexIds: ['vertex-missing'],
            delta: { x: 0, y: 0, z: 0 },
          }),
        ]),
      ),
      'unknown-vertex',
      'commands[0].vertexIds[0]',
      'vertexIds',
    )
  })

  it('rejects missing part, group-as-part, missing vertex and foreign vertex', () => {
    const start = createSampleDocument()
    const { session, api } = setup(start)

    expectIssue(
      api.execute(batchOf([moveCommand({ partId: 'part-missing' })])),
      'unknown-part',
      'commands[0].partId',
      'partId',
      'unknown part "part-missing"',
    )
    expectIssue(
      api.execute(batchOf([moveCommand({ partId: 'group-building' })])),
      'unknown-part',
      'commands[0].partId',
      'partId',
      'is a group, not a part',
    )
    expectIssue(
      api.execute(
        batchOf([moveCommand({ vertexIds: ['vertex-wall-0', 'vertex-nope'] })]),
      ),
      'unknown-vertex',
      'commands[0].vertexIds[1]',
      'vertexIds',
      'unknown vertex "vertex-nope" in part "part-wall"',
    )
    // vertex-sign-0 exists, but on part-sign: a distinct foreign reject.
    expectIssue(
      api.execute(
        batchOf([
          moveCommand({ vertexIds: ['vertex-wall-0', 'vertex-sign-0'] }),
        ]),
      ),
      'unknown-vertex',
      'commands[0].vertexIds[1]',
      'vertexIds',
      'vertex "vertex-sign-0" is not on part "part-wall"',
    )
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rejects a locked part with part-locked on partId', () => {
    const start = createSampleDocument()
    const { session, api } = setup(start, ['part-wall'])
    expectIssue(
      api.execute(batchOf([moveCommand()])),
      'part-locked',
      'commands[0].partId',
      'partId',
    )
    expect(session.document).toBe(start)
    expect(session.canUndo).toBe(false)
  })

  it('rejects duplicate and empty vertex lists through execute', () => {
    const start = createSampleDocument()
    const { session, api } = setup(start)
    expectIssue(
      api.execute(
        batchOf([moveCommand({ vertexIds: ['vertex-wall-2', 'vertex-wall-2'] })]),
      ),
      'invalid-vertex-ids',
      'commands[0].vertexIds[1]',
      'vertexIds',
    )
    expectIssue(
      api.execute(batchOf([moveCommand({ vertexIds: [] })])),
      'invalid-vertex-ids',
      'commands[0].vertexIds',
      'vertexIds',
    )
    expect(session.document).toBe(start)
  })

  it('applies part-local delta under a rotated parent group', () => {
    const sample = createSampleDocument()
    const wallMesh = findPart(sample, 'part-wall').mesh
    const group = createGroup({
      id: 'group-rotated',
      name: 'Rotated',
      transform: {
        position: { x: 2, y: 0, z: -1 },
        rotation: {
          x: 0,
          y: Math.SQRT1_2,
          z: 0,
          w: Math.SQRT1_2,
        },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
    })
    const wall = createPart({
      id: 'part-wall',
      name: 'Wall',
      parentGroupId: group.id,
      transform: {
        position: { x: 1, y: 0.5, z: 0 },
        rotation: { x: 0, y: 0, z: 0, w: 1 },
        scale: { x: 1, y: 1, z: 1 },
        pivot: { x: 0, y: 0, z: 0 },
      },
      mesh: wallMesh,
    })
    const start = createProject({
      id: 'project-rotated',
      name: 'Rotated parent',
      groups: [group],
      parts: [wall],
      textures: sample.textures,
    })
    const { session, api } = setup(start)

    const result = api.execute(batchOf([moveCommand()]))
    expect(result.ok).toBe(true)

    // Topology positions are part-local mesh positions: exactly before+delta,
    // unaffected by the rotated parent (or the part's own transform).
    expect(positionOf(session.document, 'part-wall', 'vertex-wall-2')).toEqual({
      x: 1,
      y: 2.5,
      z: 0.25,
    })
    expect(positionOf(session.document, 'part-wall', 'vertex-wall-3')).toEqual({
      x: -1,
      y: 2.5,
      z: 0.25,
    })
    const afterPart = findPart(session.document, 'part-wall')
    expect(afterPart.position).toEqual({ x: 1, y: 0.5, z: 0 })
    expect(afterPart.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 })
    expect(session.document.groups[0].rotation.y).toBeCloseTo(Math.SQRT1_2, 12)
  })

  it('rolls back the whole batch when a later command fails', () => {
    const start = createSampleDocument()
    const { session, api } = setup(start)
    const result = api.execute(
      batchOf([
        moveCommand(),
        { type: 'transform-part', partId: 'part-missing', position: { x: 1, y: 0, z: 0 } },
      ]),
    )
    expect(result.ok).toBe(false)
    expect(session.document).toBe(start)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(positionOf(session.document, 'part-wall', 'vertex-wall-2')).toEqual({
      x: 1,
      y: 2,
      z: 0,
    })
  })

  it('is one undo step; undo restores the start and redo reapplies the move', () => {
    const start = createSampleDocument()
    const { session, api } = setup(start)
    const expected = translateVertices(
      start,
      'part-wall',
      ['vertex-wall-2', 'vertex-wall-3'],
      DELTA,
    )

    expect(api.execute(batchOf([moveCommand()])).ok).toBe(true)
    expect(session.canUndo).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(start)

    expect(session.redo()).toBe(true)
    expect(session.document).toEqual(expected)
    expect(positionOf(session.document, 'part-wall', 'vertex-wall-3')).toEqual({
      x: -1,
      y: 2.5,
      z: 0.25,
    })
  })

  it('executeAsync parity: same affected ids and positions', async () => {
    const start = createSampleDocument()
    const { session, api } = setup(start)
    const result = await api.executeAsync(batchOf([moveCommand()]))
    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: {
        partIds: ['part-wall'],
        faceIds: ['face-wall-front'],
        vertexIds: ['vertex-wall-2', 'vertex-wall-3'],
      },
    })
    expect(positionOf(session.document, 'part-wall', 'vertex-wall-2')).toEqual({
      x: 1,
      y: 2.5,
      z: 0.25,
    })
  })

  it('compact counts reconcile: no parts or faces added or removed', () => {
    const start = createSampleDocument()
    const { api } = setup(start)
    const result = api.execute(
      batchOf([moveCommand()], { includeCompactResult: true }),
    )
    expect(result.ok).toBe(true)
    if (!result.ok || result.compact === undefined) {
      throw new Error('expected compact result')
    }
    expect(result.compact.added).toEqual({
      partCount: 0,
      groupCount: 0,
      clipCount: 0,
      faceCount: 0,
    })
    expect(result.compact.removed).toEqual({
      partCount: 0,
      groupCount: 0,
      clipCount: 0,
      faceCount: 0,
    })
    expect(result.compact.faceDelta).toBe(0)
  })
})
