import { describe, expect, it } from 'vitest'
import { createProject, type PartRecord, type ProjectDocument } from '../editor/document'
import { EditorSession } from '../editor/session'
import { faceNormal, triangulateFace } from '../editor/faceGeometry'
import {
  MAX_GENERATED_MESH_COORDINATE,
  MAX_GENERATED_MESH_CORNERS,
  MAX_GENERATED_MESH_FACE_CORNERS,
  MAX_GENERATED_MESH_FACES,
  MAX_GENERATED_MESH_VERTICES,
  MIN_GENERATED_MESH_FACE_CORNERS,
} from '../editor/generatedMesh'
import {
  MAX_MESH_COORDINATE,
  MAX_MESH_CORNERS,
  MAX_MESH_FACE_INDICES,
  MAX_MESH_FACES,
  MAX_MESH_VERTICES,
  MIN_MESH_FACE_INDICES,
} from './editBatchDeclarations'
import { validateEditBatch } from './editDsl'
import { createLiveEditorApi } from './liveEditorApi'

// Two-triangle open panel sharing the 0-2 diagonal.
const PANEL_VERTICES = [
  [0, 0, 0],
  [2, 0, 0],
  [2, 1, 0],
  [0, 1, 0],
]
const PANEL_FACES = [{ indices: [0, 1, 2] }, { indices: [0, 2, 3] }]

function meshCommand(overrides: Record<string, unknown> = {}) {
  return {
    type: 'add-mesh',
    position: { x: 0, y: 0, z: 0 },
    vertices: PANEL_VERTICES,
    faces: PANEL_FACES,
    ...overrides,
  }
}

const batchOf = (commands: unknown[], baseRevision = 0) => ({
  dslVersion: 1,
  baseRevision,
  commands,
})

function setup(document: ProjectDocument = createProject()) {
  const session = new EditorSession(document)
  const api = createLiveEditorApi({ session })
  return { session, api }
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  const part = document.parts.find((candidate) => candidate.id === partId)
  if (part === undefined) throw new Error(`missing part ${partId}`)
  return part
}

// Consistent-winding triangle strip: `quads` quads -> 2*quads faces.
function stripMesh(quads: number) {
  const vertices: number[][] = []
  for (let i = 0; i <= quads; i += 1) vertices.push([i, 0, 0])
  for (let i = 0; i <= quads; i += 1) vertices.push([i, 1, 0])
  const faces: Array<{ indices: number[] }> = []
  for (let i = 0; i < quads; i += 1) {
    const b0 = i
    const b1 = i + 1
    const t0 = quads + 1 + i
    const t1 = quads + 1 + i + 1
    faces.push({ indices: [b0, b1, t1] }, { indices: [b0, t1, t0] })
  }
  return { vertices, faces }
}

function bigLoftCommand() {
  const points = Array.from({ length: 32 }, (_, j) => {
    const a = (j / 32) * 2 * Math.PI
    return { x: Math.cos(a), y: Math.sin(a) }
  })
  return {
    type: 'loft-profile',
    position: { x: 0, y: 0, z: 0 },
    stations: Array.from({ length: 32 }, (_, i) => ({ z: i, points })),
  }
}

describe('add-mesh constants', () => {
  it('declaration mirrors pin the generated-mesh constants equal', () => {
    expect(MAX_MESH_VERTICES).toBe(MAX_GENERATED_MESH_VERTICES)
    expect(MAX_MESH_FACES).toBe(MAX_GENERATED_MESH_FACES)
    expect(MAX_MESH_CORNERS).toBe(MAX_GENERATED_MESH_CORNERS)
    expect(MAX_MESH_COORDINATE).toBe(MAX_GENERATED_MESH_COORDINATE)
    expect(MAX_MESH_VERTICES).toBe(8192)
    expect(MAX_MESH_FACES).toBe(4096)
    expect(MAX_MESH_CORNERS).toBe(16384)
    expect(MIN_MESH_FACE_INDICES).toBe(MIN_GENERATED_MESH_FACE_CORNERS)
    expect(MAX_MESH_FACE_INDICES).toBe(MAX_GENERATED_MESH_FACE_CORNERS)
    expect(MIN_MESH_FACE_INDICES).toBe(3)
    expect(MAX_MESH_FACE_INDICES).toBe(32)
  })
})

describe('add-mesh DSL validation', () => {
  const wrap = (c: unknown) => batchOf([c])

  it('accepts the demo panel shape', () => {
    expect(validateEditBatch(wrap(meshCommand()))).toEqual([])
  })

  it('rejects missing position/vertices/faces', () => {
    const noPos = meshCommand()
    delete (noPos as Record<string, unknown>).position
    expect(validateEditBatch(wrap(noPos))).toEqual([
      expect.objectContaining({ code: 'missing-field', path: 'commands[0].position' }),
    ])
    const noVerts = meshCommand()
    delete (noVerts as Record<string, unknown>).vertices
    expect(validateEditBatch(wrap(noVerts))).toEqual([
      expect.objectContaining({ code: 'missing-field', path: 'commands[0].vertices' }),
    ])
    const noFaces = meshCommand()
    delete (noFaces as Record<string, unknown>).faces
    expect(validateEditBatch(wrap(noFaces))).toEqual([
      expect.objectContaining({ code: 'missing-field', path: 'commands[0].faces' }),
    ])
  })

  it('rejects unknown command and face fields (strict keys)', () => {
    expect(validateEditBatch(wrap(meshCommand({ bogus: 1 })))).toEqual([
      expect.objectContaining({ code: 'unknown-field', path: 'commands[0].bogus' }),
    ])
    expect(
      validateEditBatch(wrap(meshCommand({ faces: [{ indices: [0, 1, 2], bogus: 1 }] }))),
    ).toEqual([
      expect.objectContaining({ code: 'unknown-field', path: 'commands[0].faces[0].bogus' }),
    ])
  })

  it('rejects faces outside the 3-32 loop range and accepts a quad loop shape', () => {
    for (const indices of [
      [0, 1],
      [],
      Array.from({ length: 33 }, (_, i) => i),
    ]) {
      expect(validateEditBatch(wrap(meshCommand({ faces: [{ indices }] })))).toEqual([
        expect.objectContaining({ code: 'invalid-mesh', path: 'commands[0].faces[0].indices' }),
      ])
    }
    expect(
      validateEditBatch(wrap(meshCommand({ faces: [{ indices: [0, 1, 2, 3] }] }))),
    ).toEqual([])
  })

  it('rejects non-integer, negative and non-finite index/vertex data', () => {
    expect(
      validateEditBatch(wrap(meshCommand({ faces: [{ indices: [0, 1.5, 2] }] }))),
    ).toEqual([
      expect.objectContaining({ code: 'invalid-mesh', path: 'commands[0].faces[0].indices[1]' }),
    ])
    expect(
      validateEditBatch(wrap(meshCommand({ faces: [{ indices: [0, -1, 2] }] }))),
    ).toEqual([
      expect.objectContaining({ code: 'invalid-mesh', path: 'commands[0].faces[0].indices[1]' }),
    ])
    expect(
      validateEditBatch(wrap(meshCommand({ vertices: [[0, 0], [1, 0, 0], [0, 1, 0]] }))),
    ).toEqual([
      expect.objectContaining({ code: 'invalid-mesh', path: 'commands[0].vertices[0]' }),
    ])
    expect(
      validateEditBatch(
        wrap(meshCommand({ vertices: [[0, 0, Infinity], [1, 0, 0], [0, 1, 0]] })),
      ),
    ).toEqual([
      expect.objectContaining({ code: 'invalid-mesh', path: 'commands[0].vertices[0][2]' }),
    ])
  })

  it('rejects bad face colour / smooth flag and invalid scale', () => {
    expect(
      validateEditBatch(
        wrap(meshCommand({ faces: [{ indices: [0, 1, 2], baseColor: [255, 0, 0] }] })),
      ),
    ).toEqual([
      expect.objectContaining({ code: 'invalid-color', path: 'commands[0].faces[0].baseColor' }),
    ])
    expect(
      validateEditBatch(
        wrap(meshCommand({ faces: [{ indices: [0, 1, 2], smoothShading: 'yes' }] })),
      ),
    ).toEqual([
      expect.objectContaining({
        code: 'invalid-mesh',
        path: 'commands[0].faces[0].smoothShading',
      }),
    ])
    expect(
      validateEditBatch(wrap(meshCommand({ scale: { x: 0, y: 1, z: 1 } }))),
    ).toEqual([
      expect.objectContaining({ code: 'invalid-transform', path: 'commands[0].scale.x' }),
    ])
  })

  it('does not cap-count at DSL stage (cap+1 faces stay shape-valid)', () => {
    const { vertices, faces } = stripMesh(2049) // 4098 faces > cap
    expect(validateEditBatch(wrap(meshCommand({ vertices, faces })))).toEqual([])
  })
})

describe('add-mesh planner', () => {
  it('demo: two triangles via execute, shared edge via part-topology, then undo', () => {
    const { session, api } = setup()
    const result = api.execute(batchOf([meshCommand({ name: 'Panel' })]))
    expect(result).toEqual({
      ok: true,
      revision: 1,
      label: null,
      affected: { partIds: ['part-mesh-r0-0'], faceIds: [] },
    })
    const part = findPart(session.document, 'part-mesh-r0-0')
    expect(part.name).toBe('Panel')
    expect(part.parentGroupId).toBeNull()
    expect(part.mesh.vertices.map((v) => v.id)).toEqual([
      'part-mesh-r0-0-v0',
      'part-mesh-r0-0-v1',
      'part-mesh-r0-0-v2',
      'part-mesh-r0-0-v3',
    ])
    expect(part.mesh.faces.map((f) => f.id)).toEqual([
      'part-mesh-r0-0-f0',
      'part-mesh-r0-0-f1',
    ])
    expect(part.mesh.faces[0].vertexIds).toEqual([
      'part-mesh-r0-0-v0',
      'part-mesh-r0-0-v1',
      'part-mesh-r0-0-v2',
    ])

    const topology = api.inspectDetails({
      kind: 'part-topology',
      partId: 'part-mesh-r0-0',
      element: 'edges',
    }) as { items: Array<{ vertexIds: string[]; faceIds: string[]; length: number }> }
    const shared = topology.items.filter((edge) => edge.faceIds.length === 2)
    expect(shared).toEqual([
      {
        vertexIds: ['part-mesh-r0-0-v0', 'part-mesh-r0-0-v2'],
        faceIds: ['part-mesh-r0-0-f0', 'part-mesh-r0-0-f1'],
        length: Math.hypot(2, 1, 0),
      },
    ])
    console.log(
      `demo shared edge: ${shared[0].vertexIds.join(' <-> ')} faces=${shared[0].faceIds.join(',')} length=${shared[0].length}`,
    )

    expect(session.undo()).toBe(true)
    expect(session.document.parts).toHaveLength(0)
    expect(session.redo()).toBe(true)
    expect(findPart(session.document, 'part-mesh-r0-0').mesh).toEqual(part.mesh)
  })

  it('defaults: name Mesh, identity rotation, unit scale; face colour overrides fallback, smooth only when true', () => {
    const { session, api } = setup()
    const result = api.execute(
      batchOf([
        meshCommand({
          baseColor: [10, 20, 30, 255],
          faces: [
            { indices: [0, 1, 2], baseColor: [200, 0, 0, 255], smoothShading: true },
            { indices: [0, 2, 3] },
          ],
        }),
      ]),
    )
    expect(result.ok).toBe(true)
    const part = findPart(session.document, 'part-mesh-r0-0')
    expect(part.name).toBe('Mesh')
    expect(part.rotation).toEqual({ x: 0, y: 0, z: 0, w: 1 })
    expect(part.scale).toEqual({ x: 1, y: 1, z: 1 })
    expect(part.mesh.faces[0].baseColor).toEqual([200, 0, 0, 255])
    expect(part.mesh.faces[0].smoothShading).toBe(true)
    expect(part.mesh.faces[1].baseColor).toEqual([10, 20, 30, 255])
    expect(part.mesh.faces[1].smoothShading).toBeUndefined()
  })

  it('unknown parent and part-as-parent reject untouched', () => {
    const { session, api } = setup()
    const unknown = api.execute(batchOf([meshCommand({ parentGroupId: 'nope' })]))
    expect(unknown).toMatchObject({
      ok: false,
      code: 'invalid-batch',
      issues: [
        expect.objectContaining({ code: 'unknown-group', path: 'commands[0].parentGroupId' }),
      ],
    })
    const seeded = setup()
    expect(
      seeded.api.execute(
        batchOf([{ type: 'add-part', primitive: 'box', position: { x: 0, y: 0, z: 0 }, partId: 'seed-box' }]),
      ).ok,
    ).toBe(true)
    const wrongKind = seeded.api.execute(
      batchOf([meshCommand({ parentGroupId: 'seed-box' })], 1),
    )
    expect(wrongKind).toMatchObject({
      ok: false,
      issues: [
        expect.objectContaining({ code: 'invalid-parent', path: 'commands[0].parentGroupId' }),
      ],
    })
    expect(session.document.parts).toHaveLength(0)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('parents under a group created earlier in the same batch', () => {
    const { session, api } = setup()
    const result = api.execute(
      batchOf([
        { type: 'create-group', groupId: 'panel-host', name: 'Host', position: { x: 0, y: 0, z: 0 } },
        meshCommand({ parentGroupId: 'panel-host' }),
      ]),
    )
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok')
    expect(result.revision).toBe(1)
    expect(result.affected.partIds).toEqual(['part-mesh-r0-1'])
    expect(result.affected.groupIds).toContain('panel-host')
    expect(findPart(session.document, 'part-mesh-r0-1').parentGroupId).toBe('panel-host')
  })

  it('invalid scale rejects untouched', () => {
    const { session, api } = setup()
    const result = api.execute(batchOf([meshCommand({ scale: { x: -1, y: 1, z: 1 } })]))
    expect(result).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ code: 'invalid-transform', path: 'commands[0].scale.x' })],
    })
    expect(session.document.parts).toHaveLength(0)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rollback: valid triangle followed by an invalid edit leaves the session untouched', () => {
    const { session, api } = setup()
    const before = session.document
    const result = api.execute(
      batchOf([
        meshCommand(),
        { type: 'transform-part', partId: 'missing', position: { x: 1, y: 0, z: 0 } },
      ]),
    )
    expect(result.ok).toBe(false)
    expect(session.document).toBe(before)
    expect(session.document.parts).toHaveLength(0)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rollback: valid mesh followed by a topologically invalid mesh publishes nothing', () => {
    const { session, api } = setup()
    const duplicate = meshCommand({
      faces: [
        { indices: [0, 1, 2] },
        { indices: [2, 1, 0] }, // reversed duplicate of faces[0]
      ],
      vertices: PANEL_VERTICES.slice(0, 3),
    })
    const result = api.execute(batchOf([meshCommand(), duplicate]))
    expect(result).toMatchObject({
      ok: false,
      issues: [
        expect.objectContaining({ code: 'invalid-topology', path: 'commands[1].faces[1].indices' }),
      ],
    })
    expect(session.document.parts).toHaveLength(0)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('planner rejects bad index, unreferenced vertex and oversized coordinate with builder paths', () => {
    const { session, api } = setup()
    expect(
      api.execute(batchOf([meshCommand({ faces: [{ indices: [0, 1, 9] }] })])),
    ).toMatchObject({
      ok: false,
      issues: [
        expect.objectContaining({ code: 'invalid-mesh', path: 'commands[0].faces[0].indices[2]' }),
      ],
    })
    expect(
      api.execute(
        batchOf([
          meshCommand({
            vertices: [...PANEL_VERTICES, [9, 9, 9]],
            faces: [{ indices: [0, 1, 2] }],
          }),
        ]),
      ),
    ).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ code: 'invalid-topology' })],
    })
    expect(
      api.execute(
        batchOf([
          meshCommand({
            vertices: [
              [2_000_000, 0, 0],
              [2, 0, 0],
              [0, 2, 0],
            ],
            faces: [{ indices: [0, 1, 2] }],
          }),
        ]),
      ),
    ).toMatchObject({
      ok: false,
      issues: [
        expect.objectContaining({ code: 'invalid-mesh', path: 'commands[0].vertices[0][0]' }),
      ],
    })
    expect(session.document.parts).toHaveLength(0)
    expect(session.revision).toBe(0)
  })

  it('stale revision rejects untouched', () => {
    const { session, api } = setup()
    expect(api.execute(batchOf([meshCommand()], 7))).toMatchObject({
      ok: false,
      code: 'stale-revision',
    })
    expect(session.document.parts).toHaveLength(0)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('busy session (active gesture) rejects untouched', () => {
    const { session, api } = setup()
    session.begin()
    try {
      const result = api.execute(batchOf([meshCommand()]))
      expect(result).toMatchObject({
        ok: false,
        code: 'invalid-batch',
        issues: [expect.objectContaining({ code: 'editor-busy' })],
      })
      expect(session.document.parts).toHaveLength(0)
      expect(session.revision).toBe(0)
    } finally {
      session.cancel()
    }
    expect(session.canUndo).toBe(false)
  })

  it('cap: 4096 faces pass; cap+1 faces and 8192+1 vertices reject expansion-budget-exceeded (count-first)', () => {
    const atCap = setup()
    const capMesh = stripMesh(2048) // 4096 faces, 4098 vertices
    const ok = atCap.api.execute(batchOf([meshCommand({ vertices: capMesh.vertices, faces: capMesh.faces })]))
    expect(ok.ok).toBe(true)
    expect(findPart(atCap.session.document, 'part-mesh-r0-0').mesh.faces).toHaveLength(4096)

    const over = setup()
    const overMesh = stripMesh(2049) // 4098 faces > 4096 cap
    const rejected = over.api.execute(
      batchOf([meshCommand({ vertices: overMesh.vertices, faces: overMesh.faces })]),
    )
    expect(rejected).toMatchObject({
      ok: false,
      issues: [
        expect.objectContaining({
          code: 'expansion-budget-exceeded',
          path: 'commands[0].faces',
          field: 'faces',
        }),
      ],
    })
    expect(over.session.document.parts).toHaveLength(0)
    expect(over.session.revision).toBe(0)
    expect(over.session.canUndo).toBe(false)

    // Count-first: 8193 vertices reject on the vertex cap before the
    // (also invalid) unreferenced-vertex topology is ever checked.
    const manyVerts = setup()
    const vertices = Array.from({ length: 8193 }, (_, i) => [i, 0, 0])
    const vertexRejected = manyVerts.api.execute(
      batchOf([meshCommand({ vertices, faces: [{ indices: [0, 1, 2] }] })]),
    )
    expect(vertexRejected).toMatchObject({
      ok: false,
      issues: [
        expect.objectContaining({
          code: 'expansion-budget-exceeded',
          path: 'commands[0].vertices',
          field: 'vertices',
        }),
      ],
    })
    expect(manyVerts.session.document.parts).toHaveLength(0)
  })

  it('mixed loft overflow: eight maximal lofts + add-mesh over the batch face cap rejects untouched', () => {
    const { session, api } = setup()
    const mesh = stripMesh(150) // 300 faces; 8*994 + 300 = 8252 > 8192
    const commands = [
      ...Array.from({ length: 8 }, () => bigLoftCommand()),
      meshCommand({ vertices: mesh.vertices, faces: mesh.faces }),
    ]
    const result = api.execute(batchOf(commands))
    expect(result).toMatchObject({
      ok: false,
      issues: [
        expect.objectContaining({
          code: 'expansion-budget-exceeded',
          path: 'commands[8].faces',
          field: 'faces',
        }),
      ],
    })
    expect(session.document.parts).toHaveLength(0)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('accounting charged once: batch landing exactly on the 8192-face cap passes', () => {
    const { session, api } = setup()
    const mesh = stripMesh(120) // 240 faces; 8*994 + 240 = 8192 exactly
    const commands = [
      ...Array.from({ length: 8 }, () => bigLoftCommand()),
      meshCommand({ vertices: mesh.vertices, faces: mesh.faces }),
    ]
    const result = api.execute(batchOf(commands))
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected ok')
    expect(result.revision).toBe(1) // single revision for the whole batch
    expect(result.affected.partIds).toHaveLength(9)
    expect(session.document.parts).toHaveLength(9)
  })

  it('stable ids across replay and element-prefix collision suffixing', () => {
    const a = setup()
    const b = setup()
    expect(a.api.execute(batchOf([meshCommand()])).ok).toBe(true)
    expect(b.api.execute(batchOf([meshCommand()])).ok).toBe(true)
    expect(findPart(b.session.document, 'part-mesh-r0-0').mesh).toEqual(
      findPart(a.session.document, 'part-mesh-r0-0').mesh,
    )

    // Occupy the first element candidate of the next generated part id:
    // rev1 + index0 -> part-mesh-r1-0, whose -v1 candidate is taken, so
    // the whole element prefix shifts to part-mesh-r1-0-1.
    const c = setup()
    expect(
      c.api.execute(
        batchOf([
          {
            type: 'add-part',
            primitive: 'box',
            position: { x: 0, y: 0, z: 0 },
            partId: 'part-mesh-r1-0-v1',
          },
        ]),
      ).ok,
    ).toBe(true)
    expect(c.api.execute(batchOf([meshCommand()], 1)).ok).toBe(true)
    const part = findPart(c.session.document, 'part-mesh-r1-0')
    expect(part.mesh.vertices.map((v) => v.id)).toEqual([
      'part-mesh-r1-0-1-v0',
      'part-mesh-r1-0-1-v1',
      'part-mesh-r1-0-1-v2',
      'part-mesh-r1-0-1-v3',
    ])
    expect(part.mesh.faces.map((f) => f.id)).toEqual([
      'part-mesh-r1-0-1-f0',
      'part-mesh-r1-0-1-f1',
    ])
  })

  it('undo/redo round-trips the built mesh in one step', () => {
    const { session, api } = setup()
    expect(api.execute(batchOf([meshCommand()])).ok).toBe(true)
    const built = findPart(session.document, 'part-mesh-r0-0').mesh
    expect(session.undo()).toBe(true)
    expect(session.document.parts).toHaveLength(0)
    expect(session.redo()).toBe(true)
    expect(findPart(session.document, 'part-mesh-r0-0').mesh).toEqual(built)
  })

  it('executeAsync parity with execute (success, compact counts, and rejection)', async () => {
    const syncSide = setup()
    const asyncSide = setup()
    const syncResult = syncSide.api.execute(batchOf([meshCommand()]))
    const asyncResult = await asyncSide.api.executeAsync({
      ...batchOf([meshCommand()]),
      includeCompactResult: true,
    })
    expect(syncResult.ok).toBe(true)
    expect(asyncResult).toMatchObject({
      ok: true,
      revision: 1,
      affected: { partIds: ['part-mesh-r0-0'], faceIds: [] },
    })
    if (!asyncResult.ok || asyncResult.compact === undefined) {
      throw new Error('expected compact async result')
    }
    expect(asyncResult.compact.added.partCount).toBe(1)
    expect(asyncResult.compact.added.faceCount).toBe(2)
    expect(asyncResult.compact.faceDelta).toBe(2)
    expect(findPart(asyncSide.session.document, 'part-mesh-r0-0').mesh).toEqual(
      findPart(syncSide.session.document, 'part-mesh-r0-0').mesh,
    )

    const badSync = setup()
    const badAsync = setup()
    const bad = meshCommand({ faces: [{ indices: [0, 1, 2] }, { indices: [0, 2, 1] }] })
    const syncReject = badSync.api.execute(batchOf([bad]))
    const asyncReject = await badAsync.api.executeAsync(batchOf([bad]))
    expect(syncReject).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ code: 'invalid-topology' })],
    })
    expect(asyncReject).toEqual(syncReject)
    expect(badAsync.session.document.parts).toHaveLength(0)
    expect(badAsync.session.revision).toBe(0)
  })

  it('demo: concave pentagon via execute stays one native face, triangulates to n-2, stays editable', () => {
    const { session, api } = setup()
    const vertices = [
      [0, 0, 0],
      [3, 0, 0],
      [3, 2, 0],
      [1, 1, 0],
      [0, 2, 0],
    ]
    const result = api.execute(
      batchOf([
        meshCommand({
          name: 'ConcavePanel',
          vertices,
          faces: [{ indices: [0, 1, 2, 3, 4] }],
        }),
      ]),
    )
    expect(result.ok).toBe(true)
    const part = findPart(session.document, 'part-mesh-r0-0')
    expect(part.mesh.faces).toHaveLength(1)
    expect(part.mesh.faces[0].id).toBe('part-mesh-r0-0-f0')
    expect(part.mesh.faces[0].vertexIds).toEqual([
      'part-mesh-r0-0-v0',
      'part-mesh-r0-0-v1',
      'part-mesh-r0-0-v2',
      'part-mesh-r0-0-v3',
      'part-mesh-r0-0-v4',
    ])

    // Render/export triangulation evidence: n-2 = 3 non-degenerate
    // triangles whose double areas sum to the loop double area (9).
    const points = vertices.map(([x, y, z]) => ({ x, y, z }))
    const normal = faceNormal(points)
    expect(normal).not.toBeNull()
    const triangles = triangulateFace(points, normal!)
    expect(triangles).toHaveLength(3)
    let doubleAreaSum = 0
    for (const [a, b, c] of triangles) {
      const cross =
        (points[b].x - points[a].x) * (points[c].y - points[a].y) -
        (points[b].y - points[a].y) * (points[c].x - points[a].x)
      expect(cross).toBeGreaterThan(0)
      doubleAreaSum += cross
    }
    expect(doubleAreaSum).toBeCloseTo(9)
    console.log(
      `demo concave panel: faces=${part.mesh.faces.length} corners=${part.mesh.faces[0].vertexIds.length} triangles=${triangles.length} doubleAreaSum=${doubleAreaSum}`,
    )

    // The imported/generated loop stays editable: a later transform edits
    // the part in place and leaves the single native face untouched.
    const moved = api.execute(
      batchOf(
        [
          {
            type: 'transform-part',
            partId: 'part-mesh-r0-0',
            position: { x: 5, y: 0, z: 0 },
          },
        ],
        1,
      ),
    )
    expect(moved.ok).toBe(true)
    const movedPart = findPart(session.document, 'part-mesh-r0-0')
    expect(movedPart.position).toEqual({ x: 5, y: 0, z: 0 })
    expect(movedPart.mesh.faces[0].vertexIds).toEqual(part.mesh.faces[0].vertexIds)

    expect(session.undo()).toBe(true)
    expect(session.undo()).toBe(true)
    expect(session.document.parts).toHaveLength(0)
  })

  it('planner rejects a 33-corner loop untouched', () => {
    const { session, api } = setup()
    const vertices = Array.from({ length: 33 }, (_, i) => {
      const angle = (i / 33) * 2 * Math.PI
      return [2 * Math.cos(angle), 2 * Math.sin(angle), 0]
    })
    const result = api.execute(
      batchOf([
        meshCommand({
          vertices,
          faces: [{ indices: Array.from({ length: 33 }, (_, i) => i) }],
        }),
      ]),
    )
    expect(result).toMatchObject({
      ok: false,
      issues: [
        expect.objectContaining({
          code: 'invalid-mesh',
          path: 'commands[0].faces[0].indices',
        }),
      ],
    })
    expect(session.document.parts).toHaveLength(0)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('planner rejects a self-intersecting bow-tie loop untouched', () => {
    const { session, api } = setup()
    const result = api.execute(
      batchOf([
        meshCommand({
          vertices: [
            [0, 0, 0],
            [3, 3, 0],
            [3, 0, 0],
            [0, 1, 0],
          ],
          faces: [{ indices: [0, 1, 2, 3] }],
        }),
      ]),
    )
    expect(result).toMatchObject({
      ok: false,
      issues: [
        expect.objectContaining({
          code: 'invalid-topology',
          path: 'commands[0].faces[0].indices',
        }),
      ],
    })
    expect(session.document.parts).toHaveLength(0)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})
