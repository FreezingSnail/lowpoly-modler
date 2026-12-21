import { createBoxMesh } from '../editor/primitives'
import { describe, expect, it } from 'vitest'
import { createPart, createProject } from '../editor/document'
import { EditorSession } from '../editor/session'
import { classifySimplifyPart } from './simplifyClassification'
import { createLiveEditorApi } from './liveEditorApi'
import type { SimplifyPreviewRow } from './editDsl'
import type { ProjectDocument } from '../editor/document'

function rectPart() {
  const id = 'rect'
  return createPart({
    id, name: id,
    mesh: {
      vertices: [
        { id: 'v0', position: { x: 0, y: 0, z: 0 } },
        { id: 'v1', position: { x: 1, y: 0, z: 0 } },
        { id: 'v2', position: { x: 1, y: 1, z: 0 } },
        { id: 'v3', position: { x: 0, y: 1, z: 0 } },
        { id: 'v4', position: { x: 2, y: 0, z: 0 } },
        { id: 'v5', position: { x: 2, y: 1, z: 0 } },
      ],
      faces: [
        { id: 'left', vertexIds: ['v0', 'v1', 'v2', 'v3'], baseColor: [200, 200, 200, 255], textureId: null, slot: null, uvs: null },
        { id: 'right', vertexIds: ['v1', 'v4', 'v5', 'v2'], baseColor: [200, 200, 200, 255], textureId: null, slot: null, uvs: null },
      ],
    },
  })
}

function apiWithWorker(session: EditorSession) {
  return createLiveEditorApi({
    session,
    simplifyWorker: async (document, viewState, commit, signal, progress) => {
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
      if (signal.aborted) throw new DOMException('aborted', 'AbortError')
      const rows: SimplifyPreviewRow[] = []
      let next: ProjectDocument = document
      for (const part of document.parts) {
        const classified = classifySimplifyPart(next, part, viewState)
        rows.push(classified.row)
        if (commit && classified.simplifiedPart) {
          next = {
            ...next,
            parts: next.parts.map((candidate) => candidate.id === part.id ? classified.simplifiedPart! : candidate),
            ...(classified.simplifiedTextures ? { textures: classified.simplifiedTextures } : {}),
          }
        }
        progress(rows.length, document.parts.length)
      }
      return { rows, ...(commit ? { document: next } : {}) }
    },
  })
}

const command = (revision: number) => ({
  baseRevision: revision,
  dslVersion: 1 as const,
  commands: [{ type: 'simplify-parts' as const, partId: 'rect', previewRevision: revision }],
})

describe('simplify worker commit', () => {
  it('matches preview geometry and undo restores the original mesh', async () => {
    const session = new EditorSession(createProject({ id: 'simplify-worker', name: 'Simplify worker', parts: [rectPart()] }))
    const api = apiWithWorker(session)
    const preview = api.inspectDetails({ kind: 'simplify-preview', partId: 'rect' }) as { rows: SimplifyPreviewRow[] }
    const applied = await api.executeAsync(command(session.revision))
    expect(applied.ok).toBe(true)
    expect(session.committedDocument.parts[0].mesh.faces).toHaveLength(1)
    expect(preview.rows[0].after).toEqual({ polygons: 1, triangles: 2, vertices: 4, uniqueEdges: 4 })
    expect(session.undo()).toBe(true)
    expect(session.committedDocument.parts[0].mesh.faces).toHaveLength(2)
  })

  it('leaves geometry unchanged when stale or cancelled', async () => {
    const session = new EditorSession(createProject({ id: 'simplify-worker-stale', name: 'Simplify worker', parts: [rectPart()] }))
    const api = apiWithWorker(session)
    const staleRevision = session.revision
    session.apply((document) => ({ ...document, name: 'Changed' }))
    const stale = await api.executeAsync(command(staleRevision))
    expect(stale.ok).toBe(false)
    expect(session.committedDocument.parts[0].mesh.faces).toHaveLength(2)

    const controller = new AbortController()
    controller.abort()
    const canceled = await api.executeAsync(command(session.revision), { signal: controller.signal })
    expect(canceled.ok).toBe(false)
    expect(session.committedDocument.parts[0].mesh.faces).toHaveLength(2)
  })
})

it('rejects a concurrent change, worker failure or skipped target without partially publishing', async () => {
  const session = new EditorSession(createProject({ id: 'atomic', name: 'Test', parts: [rectPart()] }))
  const api = apiWithWorker(session)
  const request = api.executeAsync(command(0))
  session.apply(document => ({ ...document, name: 'Concurrent edit' }))
  expect(await request).toMatchObject({ ok: false, code: 'stale-revision' })
  expect(session.document.parts[0].mesh.faces).toHaveLength(2)
  expect(session.undo()).toBe(true)
  const before = session.document
  const failed = createLiveEditorApi({ session, simplifyWorker: async () => { throw Error('crash') } })
  expect((await failed.executeAsync(command(session.revision))).ok).toBe(false)
  expect(session.document).toBe(before)
  expect(session.canUndo).toBe(false)
})

it('keeps the original geometry when a later target is skipped', async () => {
  const part = rectPart()
  const other = createPart({ mesh: createBoxMesh({ idPrefix: 'locked' }), id: 'locked', name: 'Locked' })
  const session = new EditorSession(createProject({ id: 'mixed', name: 'Mixed', parts: [part, other] }))
  const before = session.document
  const api = createLiveEditorApi({ session, simplifyWorker: async (doc, state) => {
    const first = classifySimplifyPart(doc, doc.parts[0], state)
    const second = classifySimplifyPart(doc, doc.parts[1], { ...state, lockedPartIds: new Set(['locked']) })
    return { rows: [first.row, second.row], document: { ...doc, parts: [first.simplifiedPart!, doc.parts[1]] } }
  } })
  const response = await api.executeAsync({ dslVersion: 1, baseRevision: 0,
    commands: [{ type: 'simplify-parts', previewRevision: 0 }] })
  expect(response.ok).toBe(false)
  expect(JSON.stringify(response)).toContain('simplify-part-skipped')
  expect(session.document).toBe(before)
  expect(session.canUndo).toBe(false)
})
