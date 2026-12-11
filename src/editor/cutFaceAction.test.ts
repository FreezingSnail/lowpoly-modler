import { describe, expect, it } from 'vitest'
import {
  createPart,
  createProject,
  type ProjectDocument,
} from './document'
import { allocateUv } from '../paint/allocateUv'
import { fillFaceInDocument } from '../paint/fillFace'
import { createPartViewState } from './editability'
import { createPlaneMesh } from './primitives'
import { EditorSession } from './session'
import { runCutFaceAction } from './cutFaceAction'

function paintedSignDocument(): ProjectDocument {
  const part = createPart({
    id: 'sign',
    name: 'Sign',
    mesh: createPlaneMesh({ idPrefix: 'sign' }),
  })
  const start = createProject({
    id: 'project-sign-action',
    name: 'Sign action',
    parts: [part],
  })
  const allocated = allocateUv(start, 'sign', ['sign-face-top']).document
  return fillFaceInDocument(allocated, 'sign-face-top', [40, 180, 80, 255])
}

function run(
  session: EditorSession,
  overrides: Partial<Parameters<typeof runCutFaceAction>[0]> = {},
) {
  return runCutFaceAction({
    session,
    partId: 'sign',
    faceId: 'sign-face-top',
    direction: 0,
    fraction: 0.5,
    viewState: createPartViewState(),
    expectedRevision: session.revision,
    ...overrides,
  })
}

describe('runCutFaceAction', () => {
  it('cuts a painted sign as one undoable step and keeps the retained half', () => {
    const session = new EditorSession(paintedSignDocument())
    const before = session.document
    const revisionBefore = session.revision

    const result = run(session)

    expect(result.applied).toBe(true)
    expect(result.retainedFaceId).toBe('sign-face-top')
    expect(result.newFaceId).toBe('sign-face-top-cut-face')
    expect(result.status).toContain('Cmd/Ctrl+Z to undo')
    expect(session.revision).toBe(revisionBefore + 1)
    expect(session.document.parts[0].mesh.faces).toHaveLength(2)
    for (const face of session.document.parts[0].mesh.faces) {
      expect(face.twoSided).toBe(true)
    }
    expect(session.document.textures).toBe(before.textures)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(before)
    expect(session.redo()).toBe(true)
    expect(session.document.parts[0].mesh.faces).toHaveLength(2)
  })

  it('cancels a stale preview revision without touching the session', () => {
    const session = new EditorSession(paintedSignDocument())
    const before = session.document
    // A competing edit advances the revision after the preview opened.
    session.apply((document) => ({ ...document, name: 'Renamed' }))

    const result = run(session, { expectedRevision: 0 })

    expect(result.applied).toBe(false)
    expect(result.status).toContain('Cut preview cancelled')
    expect(session.revision).toBe(1)
    expect(session.document.parts[0].mesh.faces).toHaveLength(1)
    expect(session.document).not.toBe(before)
  })

  it('blocks a locked part through the shared lock policy', () => {
    const session = new EditorSession(paintedSignDocument())
    const before = session.document

    const result = run(session, {
      viewState: createPartViewState({ lockedPartIds: ['sign'] }),
    })

    expect(result.applied).toBe(false)
    expect(result.status).toContain('Locked part')
    expect(session.revision).toBe(0)
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(false)
  })

  it('rejects hidden parts and missing selections with useful status', () => {
    const session = new EditorSession(paintedSignDocument())

    const hidden = run(session, {
      viewState: createPartViewState({ hiddenPartIds: ['sign'] }),
    })
    expect(hidden.applied).toBe(false)
    expect(hidden.status).toContain('Hidden part')

    expect(run(session, { partId: null }).status).toContain('Select a face')
    expect(run(session, { faceId: null }).status).toContain('Select a face')
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })

  it('refuses to run during an active edit gesture', () => {
    const session = new EditorSession(paintedSignDocument())
    session.begin()

    const result = run(session)

    expect(result.applied).toBe(false)
    expect(result.status).toContain('Finish the current edit')
    expect(session.revision).toBe(0)
    session.cancel()
  })

  it('reports an out-of-range position without touching the session', () => {
    const session = new EditorSession(paintedSignDocument())
    const before = session.document

    const result = run(session, { fraction: 0.01 })

    expect(result.applied).toBe(false)
    expect(result.status).toContain('Cut Face failed')
    expect(result.status).toContain('between 5% and 95%')
    expect(session.document).toBe(before)
    expect(session.revision).toBe(0)
    expect(session.canUndo).toBe(false)
  })
})
