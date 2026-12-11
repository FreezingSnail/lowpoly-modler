import { describe, expect, it } from 'vitest'
import { allocateUv } from '../paint/allocateUv'
import { fillFaceInDocument } from '../paint/fillFace'
import {
  createPart,
  createProject,
  type PartRecord,
  type ProjectDocument,
} from './document'
import { createPartViewState } from './editability'
import { runEdgeLengthAction } from './edgeLengthAction'
import { selectedEdgeLength } from './editCorners'
import { EditorSession } from './session'

const FRONT: readonly [string, string] = [
  'awning-vertex-front-left',
  'awning-vertex-front-right',
]

function paintedAwningDocument(): ProjectDocument {
  const vertices = [
    { id: 'awning-vertex-front-left', position: { x: -1, y: 0, z: 0.5 } },
    { id: 'awning-vertex-front-right', position: { x: 1, y: 0, z: 0.5 } },
    { id: 'awning-vertex-back-right', position: { x: 1, y: 0, z: -0.5 } },
    { id: 'awning-vertex-back-left', position: { x: -1, y: 0, z: -0.5 } },
  ]
  const start = createProject({
    id: 'project-awning-action',
    name: 'Awning action',
    parts: [
      createPart({
        id: 'awning',
        name: 'Awning',
        mesh: {
          vertices,
          faces: [
            {
              id: 'awning-face-top',
              vertexIds: vertices.map((vertex) => vertex.id),
              baseColor: [200, 200, 200, 255],
              textureId: null,
              slot: null,
              uvs: null,
            },
          ],
        },
      }),
    ],
  })
  const allocated = allocateUv(start, 'awning', ['awning-face-top']).document
  return fillFaceInDocument(allocated, 'awning-face-top', [220, 40, 30, 255])
}

function findPart(document: ProjectDocument, partId: string): PartRecord {
  return document.parts.find((part) => part.id === partId)!
}

function run(
  session: EditorSession,
  overrides: Partial<Parameters<typeof runEdgeLengthAction>[0]> = {},
) {
  return runEdgeLengthAction({
    session,
    partId: 'awning',
    vertexIds: [...FRONT].reverse(),
    length: 1,
    viewState: createPartViewState(),
    ...overrides,
  })
}

describe('runEdgeLengthAction', () => {
  it('resizes a painted awning edge 2 to 1 as one undoable step', () => {
    const session = new EditorSession(paintedAwningDocument())
    const before = session.document
    const revisionBefore = session.revision
    const backBefore = findPart(before, 'awning').mesh.vertices.find(
      (vertex) => vertex.id === 'awning-vertex-back-left',
    )

    const result = run(session)

    expect(result.applied).toBe(true)
    expect(result.status).toContain('Edge resized to 1')
    expect(result.status).toContain('Cmd/Ctrl+Z to undo')
    // The canonical pair is returned so the dock keeps the points selected.
    expect(result.vertexIds).toEqual([...FRONT].sort())
    expect(session.revision).toBe(revisionBefore + 1)
    expect(session.canUndo).toBe(true)
    expect(selectedEdgeLength(session.document, 'awning', FRONT)).toBe(1)
    expect(
      findPart(session.document, 'awning').mesh.vertices.find(
        (vertex) => vertex.id === 'awning-vertex-back-left',
      ),
    ).toBe(backBefore)
    expect(session.document.textures).toBe(before.textures)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(before)
    expect(session.redo()).toBe(true)
    expect(selectedEdgeLength(session.document, 'awning', FRONT)).toBe(1)
  })

  it('keeps a no-op resize out of revision and history', () => {
    const session = new EditorSession(paintedAwningDocument())
    const before = session.document

    const result = run(session, { length: 2 })

    expect(result.applied).toBe(false)
    expect(result.status).toBe('Edge length unchanged')
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document).toBe(before)
  })

  it('blocks a locked part through the shared lock policy', () => {
    const session = new EditorSession(paintedAwningDocument())
    const before = session.document

    const result = run(session, {
      viewState: createPartViewState({ lockedPartIds: ['awning'] }),
    })

    expect(result.applied).toBe(false)
    expect(result.status).toContain('Locked part')
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
    expect(session.document).toBe(before)
  })

  it('rejects hidden parts and missing selections with useful status', () => {
    const session = new EditorSession(paintedAwningDocument())
    const revisionBefore = session.revision

    const hidden = run(session, {
      viewState: createPartViewState({ hiddenPartIds: ['awning'] }),
    })
    expect(hidden.applied).toBe(false)
    expect(hidden.status).toContain('Hidden part')

    const noPart = run(session, { partId: null })
    expect(noPart.applied).toBe(false)
    expect(noPart.status).toContain('Select a part')

    const onePoint = run(session, { vertexIds: [FRONT[0]] })
    expect(onePoint.applied).toBe(false)
    expect(onePoint.status).toBe('Select two points on one edge')
    expect(onePoint.vertexIds).toBeNull()

    expect(session.revision).toBe(revisionBefore)
    expect(session.canUndo).toBe(false)
  })

  it('refuses to run during an active edit gesture', () => {
    const session = new EditorSession(paintedAwningDocument())
    session.begin()
    const revisionBefore = session.revision

    const result = run(session)

    expect(result.applied).toBe(false)
    expect(result.status).toContain('Finish the current edit')
    expect(session.revision).toBe(revisionBefore)
    session.cancel()
  })

  it('reports a non-edge selection without touching the session', () => {
    const session = new EditorSession(paintedAwningDocument())
    const before = session.document

    const result = run(session, {
      vertexIds: [FRONT[0], 'awning-vertex-back-right'],
    })

    expect(result.applied).toBe(false)
    expect(result.status).toContain('Edge Length failed')
    expect(result.status).toContain('do not form an edge')
    expect(session.document).toBe(before)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})
