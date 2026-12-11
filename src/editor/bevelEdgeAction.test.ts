import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type ProjectDocument,
} from './document'
import { allocateUv } from '../paint/allocateUv'
import { fillFaceInDocument } from '../paint/fillFace'
import { createPartViewState } from './editability'
import { createBoxMesh } from './primitives'
import { EditorSession } from './session'
import { runBevelEdgeAction } from './bevelEdgeAction'

const EDGE = ['box-vertex-6', 'box-vertex-7'] as const

function paintedBoxDocument(): ProjectDocument {
  const part = createPart({
    id: 'box',
    name: 'Box',
    mesh: createBoxMesh({ idPrefix: 'box' }),
  })
  const start = createProject({
    id: 'project-box-action',
    name: 'Box action',
    parts: [part],
  })
  const allocated = allocateUv(start, 'box', [
    'box-face-front',
    'box-face-bottom',
    'box-face-top',
  ]).document
  let document = fillFaceInDocument(allocated, 'box-face-front', [220, 40, 30, 255])
  document = fillFaceInDocument(document, 'box-face-top', [240, 200, 40, 255])
  return document
}

function run(
  session: EditorSession,
  overrides: Partial<Parameters<typeof runBevelEdgeAction>[0]> = {},
) {
  return runBevelEdgeAction({
    session,
    partId: 'box',
    vertexIds: [...EDGE],
    width: 0.25,
    segments: 3,
    viewState: createPartViewState(),
    expectedRevision: session.revision,
    ...overrides,
  })
}

describe('runBevelEdgeAction', () => {
  it('bevels a painted box edge as one undoable step and returns the strip', () => {
    const session = new EditorSession(paintedBoxDocument())
    const before = session.document
    const revisionBefore = session.revision

    const result = run(session)

    expect(result.applied).toBe(true)
    expect(result.stripFaceIds).toEqual([
      'box-face-top-bevel-strip-0',
      'box-face-top-bevel-strip-1',
      'box-face-top-bevel-strip-2',
    ])
    expect(result.status).toContain('strip selected')
    expect(result.status).toContain('Cmd/Ctrl+Z to undo')
    expect(session.revision).toBe(revisionBefore + 1)
    expect(session.document.parts[0].mesh.faces).toHaveLength(9)
    expect(session.document.parts[0].mesh.vertices).toHaveLength(14)
    for (const faceId of result.stripFaceIds) {
      const strip = session.document.parts[0].mesh.faces.find((face) => face.id === faceId)!
      expect(strip.textureId).not.toBeNull()
      expect(strip.smoothShading).toBe(true)
    }
    // Retained paint bindings are untouched by the allocation.
    const top = session.document.parts[0].mesh.faces.find(
      (face) => face.id === 'box-face-top',
    )!
    const beforeTop = before.parts[0].mesh.faces.find((face) => face.id === 'box-face-top')!
    expect(top.textureId).toBe(beforeTop.textureId)
    expect(top.slot).toBe(beforeTop.slot)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(before)
    expect(session.redo()).toBe(true)
    expect(session.document.parts[0].mesh.faces).toHaveLength(9)
  })

  it('accepts the selection in either point order', () => {
    const session = new EditorSession(paintedBoxDocument())
    const result = run(session, { vertexIds: ['box-vertex-7', 'box-vertex-6'] })
    expect(result.applied).toBe(true)
    expect(session.document.parts[0].mesh.faces).toHaveLength(9)
  })

  it('cancels a stale preview revision without touching the session', () => {
    const session = new EditorSession(paintedBoxDocument())
    session.apply((document) => ({ ...document, name: 'Renamed' }))

    const result = run(session, { expectedRevision: 0 })

    expect(result.applied).toBe(false)
    expect(result.stripFaceIds).toEqual([])
    expect(result.status).toContain('Bevel preview cancelled')
    expect(session.revision).toBe(1)
    expect(session.document.parts[0].mesh.faces).toHaveLength(6)
  })

  it('blocks a locked part through the shared lock policy', () => {
    const session = new EditorSession(paintedBoxDocument())
    const before = session.document

    const result = run(session, {
      viewState: createPartViewState({ lockedPartIds: ['box'] }),
    })

    expect(result.applied).toBe(false)
    expect(result.status).toContain('Locked part')
    expect(session.revision).toBe(0)
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(false)
  })

  it('rejects hidden parts and missing selections with useful status', () => {
    const session = new EditorSession(paintedBoxDocument())

    const hidden = run(session, {
      viewState: createPartViewState({ hiddenPartIds: ['box'] }),
    })
    expect(hidden.applied).toBe(false)
    expect(hidden.status).toContain('Hidden part')

    expect(run(session, { partId: null }).status).toContain('Select a part')
    expect(run(session, { vertexIds: [] }).status).toContain('two points on one edge')
    expect(run(session, { vertexIds: ['box-vertex-6'] }).status).toContain(
      'two points on one edge',
    )
    expect(
      run(session, { vertexIds: ['box-vertex-6', 'box-vertex-6'] }).status,
    ).toContain('two points on one edge')
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('refuses to run during an active edit gesture', () => {
    const session = new EditorSession(paintedBoxDocument())
    session.begin()

    const result = run(session)

    expect(result.applied).toBe(false)
    expect(result.status).toContain('Finish the current edit')
    expect(session.revision).toBe(0)
    session.cancel()
  })

  it('reports an excessive width without touching the session', () => {
    const session = new EditorSession(paintedBoxDocument())
    const before = session.document

    const result = run(session, { width: 10 })

    expect(result.applied).toBe(false)
    expect(result.status).toContain('Bevel Edge failed')
    expect(result.status).toContain('reduce the width')
    expect(session.document).toBe(before)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('rolls back atomically when strip allocation cannot use the project texture', () => {
    const part = createPart({
      id: 'box',
      name: 'Box',
      mesh: createBoxMesh({ idPrefix: 'box' }),
    })
    const tiny = createProject({
      id: 'project-tiny-action',
      name: 'Tiny action',
      parts: [part],
      textureSize: { width: 16, height: 16 },
    })
    const session = new EditorSession(tiny)

    const result = run(session, { segments: 1 })

    expect(result.applied).toBe(false)
    expect(result.status).toContain('Bevel Edge failed')
    expect(session.document).toBe(tiny)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})
