/**
 * Guarded MCP `new_project` replacement (lowpoly-modler-aa8.3).
 *
 * The fake host is wired exactly like the desktop App: the real project
 * lifecycle owns the guarded replacement (pending-save / editing / dirty
 * gates, then the shared commit path), and the destination is cleared only
 * after a successful replacement commit — never on a rejection path.
 */
import { describe, expect, it } from 'vitest'
import {
  createProject,
  validateProjectDocument,
  type ProjectDocument,
} from '../editor/document'
import { createSampleDocument } from '../editor/document.fixtures'
import { EditorSession } from '../editor/session'
import { ProjectLifecycle } from '../editor/projectLifecycle'
import {
  createTemplateDocument,
  PROJECT_TEMPLATE_IDS,
  PROP_STARTER_PART_IDS,
} from '../editor/projectTemplates'
import { InspectionError } from './editDsl'
import {
  createLiveEditorApi,
  type LiveEditorApi,
  type NewProjectHostOutcome,
  type NewProjectTemplate,
} from './liveEditorApi'

function renamed(document: ProjectDocument, partId: string, name: string): ProjectDocument {
  return {
    ...document,
    parts: document.parts.map((part) =>
      part.id === partId ? { ...part, name } : part,
    ),
  }
}

class FakeNewProjectHost {
  /** Destination-clear calls (the Rust active-file clear in the real app). */
  clearCalls = 0
  selection: string[] = ['part-sign']
  cancelledWork = 0

  constructor(
    readonly session: EditorSession,
    readonly lifecycle: ProjectLifecycle,
  ) {}

  replaceActiveProject = async (
    template: NewProjectTemplate,
  ): Promise<NewProjectHostOutcome> => {
    const outcome = this.lifecycle.replaceWithTemplate(() =>
      createTemplateDocument(template),
    )
    switch (outcome.status) {
      case 'replaced':
        // Success only: forget the prior destination, exactly like the
        // App's commitPreparedReplacement for a fresh project.
        this.clearCalls += 1
        return { outcome: 'created' }
      case 'busy':
        return { outcome: 'busy' }
      case 'confirmation-required':
        return { outcome: 'confirmation-required' }
      case 'failed':
        return { outcome: 'failed' }
    }
  }
}

interface Harness {
  session: EditorSession
  lifecycle: ProjectLifecycle
  host: FakeNewProjectHost
  api: LiveEditorApi
}

function setup(start: ProjectDocument = createSampleDocument()): Harness {
  const session = new EditorSession(start)
  const lifecycle = new ProjectLifecycle(session)
  const host = new FakeNewProjectHost(session, lifecycle)
  lifecycle.updateAdapters({
    cancelActiveWork: () => {
      host.cancelledWork += 1
      if (session.isEditing) {
        session.cancel()
      }
    },
    resetProjectScopedState: () => {
      host.selection = []
    },
  })
  const api = createLiveEditorApi({
    session,
    getSelection: () => ({
      partIds: [...host.selection],
      groupIds: [],
      faceIds: [],
    }),
    getProjectGeneration: () => lifecycle.generation,
    getSaveBaseline: () => ({
      savedRevision: lifecycle.savedRevision,
      dirty: lifecycle.isDirty,
    }),
    replaceActiveProject: host.replaceActiveProject,
  })
  return { session, lifecycle, host, api }
}

/** Commit one dirty edit through the session (undoable, off-baseline). */
function makeDirty(session: EditorSession): void {
  const partId = session.committedDocument.parts[0].id
  session.apply(() => renamed(session.committedDocument, partId, 'Edited name'))
}

describe('built-in project templates', () => {
  it('names exactly blank and prop-starter', () => {
    expect([...PROJECT_TEMPLATE_IDS]).toEqual(['blank', 'prop-starter'])
  })

  it('blank is the empty createProject default document', () => {
    const doc = createTemplateDocument('blank')
    expect(doc.parts).toEqual([])
    expect(doc.groups).toEqual([])
    expect(doc.name).toBe('Untitled project')
    expect(validateProjectDocument(doc)).toEqual([])
  })

  it('prop-starter is a deterministic validated stool with stable ids', () => {
    const doc = createTemplateDocument('prop-starter')
    expect(validateProjectDocument(doc)).toEqual([])
    expect(doc.groups.map((g) => g.id)).toEqual(['group-prop-starter'])
    expect(doc.parts.map((p) => p.id)).toEqual([...PROP_STARTER_PART_IDS])
    expect(doc.materials).toEqual([
      { id: 'material-prop-wood', name: 'Starter wood', color: [168, 124, 78, 255] },
    ])
    // Deterministic: a second build is identical, including mesh ids.
    expect(createTemplateDocument('prop-starter')).toEqual(doc)
  })
})

describe('newProject guards', () => {
  it('rejects malformed arguments before any host call or mutation', async () => {
    const { api, session, host } = setup()
    const before = session.committedDocument
    for (const value of [
      {},
      { baseRevision: 0 },
      { template: 'blank' },
      { baseRevision: 0, template: 'nope' },
      { baseRevision: 0, template: 'blank', force: true },
      { baseRevision: 0, template: 'blank', path: '/tmp/x.lowpoly' },
      { baseRevision: -1, template: 'blank' },
      { baseRevision: 0.5, template: 'blank' },
      null,
      []
    ]) {
      const result = await api.newProject(value)
      expect(result).toEqual({
        ok: false,
        code: 'invalid-arguments',
        message: 'new_project arguments are invalid.',
      })
    }
    expect(session.committedDocument).toBe(before)
    expect(session.revision).toBe(0)
    expect(host.clearCalls).toBe(0)
  })

  it('rejects a stale baseRevision without touching anything', async () => {
    const { api, session, host } = setup()
    const before = session.committedDocument
    const result = await api.newProject({ baseRevision: 99, template: 'blank' })
    expect(result.ok).toBe(false)
    expect(result).toMatchObject({ code: 'stale-revision' })
    expect(session.committedDocument).toBe(before)
    expect(host.clearCalls).toBe(0)
  })

  it('reports unsupported-host when no host hook is installed', async () => {
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({ session })
    const result = await api.newProject({ baseRevision: 0, template: 'blank' })
    expect(result).toMatchObject({ ok: true, outcome: 'unsupported-host' })
    if (result.ok) {
      expect(result.revision).toBe(0)
    }
  })

  it('requires confirmation on a dirty project and mutates nothing', async () => {
    const { api, session, lifecycle, host } = setup()
    makeDirty(session)
    const dirtyDoc = session.committedDocument
    const revision = session.revision
    host.selection = ['part-sign']

    const result = await api.newProject({ baseRevision: revision, template: 'blank' })
    expect(result).toMatchObject({ ok: true, outcome: 'confirmation-required' })
    if (result.ok) {
      expect(result.revision).toBe(revision)
      expect(result.template).toBe('blank')
    }
    // Doc, history, selection and destination all untouched.
    expect(session.committedDocument).toBe(dirtyDoc)
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(true)
    expect(host.selection).toEqual(['part-sign'])
    expect(host.clearCalls).toBe(0)
    expect(lifecycle.pendingDirtyConfirmation).toBeNull()
    // The dirty work is still undoable afterwards.
    session.undo()
    expect(session.committedDocument).not.toBe(dirtyDoc)
  })

  it('reports busy while an edit gesture is active', async () => {
    const { api, session, host } = setup()
    session.begin()
    try {
      const result = await api.newProject({ baseRevision: session.revision, template: 'blank' })
      expect(result).toMatchObject({ ok: true, outcome: 'busy' })
      expect(host.clearCalls).toBe(0)
    } finally {
      session.cancel()
    }
    expect(session.revision).toBe(0)
  })

  it('reports busy while a save is pending, ahead of the dirty gate', async () => {
    const { api, session, lifecycle, host } = setup()
    makeDirty(session)
    let release!: () => void
    const gate = new Promise<string | null>((resolve) => {
      release = () => resolve('Saved.lowpoly')
    })
    const saving = lifecycle.saveProject(() => gate)
    try {
      const result = await api.newProject({
        baseRevision: session.revision,
        template: 'prop-starter',
      })
      expect(result).toMatchObject({ ok: true, outcome: 'busy' })
      expect(host.clearCalls).toBe(0)
    } finally {
      release()
      await saving
    }
  })
})

describe('newProject success', () => {
  it('replaces a clean project with the blank template through the lifecycle', async () => {
    const { api, session, lifecycle, host } = setup()
    const generationBefore = lifecycle.generation
    const result = await api.newProject({ baseRevision: 0, template: 'blank' })

    expect(result).toMatchObject({ ok: true, outcome: 'created', template: 'blank' })
    if (result.ok) {
      expect(result.revision).toBe(session.revision)
      expect(result.generation).not.toBe('')
      expect(result.dirty).toBe(false)
    }
    expect(lifecycle.generation).toBeGreaterThan(generationBefore)
    expect(session.committedDocument.parts).toEqual([])
    expect(session.canUndo).toBe(false)
    expect(session.canRedo).toBe(false)
    expect(host.selection).toEqual([])
    expect(host.clearCalls).toBe(1)
    // The replacement is the new saved baseline (UI New semantics).
    expect(lifecycle.isDirty).toBe(false)
    expect(lifecycle.savedRevision).toBe(session.revision)
  })

  it('replaces a clean project with the deterministic prop starter', async () => {
    const { api, session, host } = setup()
    const result = await api.newProject({ baseRevision: 0, template: 'prop-starter' })
    expect(result).toMatchObject({ ok: true, outcome: 'created', template: 'prop-starter' })
    expect(session.committedDocument.parts.map((p) => p.id)).toEqual([
      ...PROP_STARTER_PART_IDS,
    ])
    expect(validateProjectDocument(session.committedDocument)).toEqual([])
    expect(host.clearCalls).toBe(1)
  })

  it('resets undo history: undo after replacement is a no-op', async () => {
    const { api, session } = setup()
    makeDirty(session)
    // Clean the baseline again by undoing to the saved snapshot.
    session.undo()
    expect(session.canUndo).toBe(false)
    const revision = session.revision
    const result = await api.newProject({ baseRevision: revision, template: 'blank' })
    expect(result).toMatchObject({ outcome: 'created' })
    const after = session.revision
    session.undo()
    expect(session.revision).toBe(after)
    expect(session.committedDocument.parts).toEqual([])
  })

  it('invalidates pre-replacement cursors and journals', async () => {
    const { api, session } = setup()
    const before = api.inspectDetails({ kind: 'changes', sinceRevision: 0 }) as {
      generation: string
      revision: number
    }
    const result = await api.newProject({ baseRevision: 0, template: 'prop-starter' })
    expect(result).toMatchObject({ outcome: 'created' })

    // Old changes token → project-replaced resync, never stale ids.
    const replaced = api.inspectDetails({
      kind: 'changes',
      sinceRevision: 0,
      generation: before.generation,
    }) as { resyncRequired: boolean; reason?: string }
    expect(replaced.resyncRequired).toBe(true)
    expect(replaced.reason).toBe('project-replaced')

    // A revision-pinned page cursor from before the replacement is stale.
    let caught: unknown
    try {
      api.inspectDetails({
        kind: 'clips',
        cursor: { revision: before.revision, offset: 1 },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(InspectionError)
    expect((caught as InspectionError).code).toBe('stale-revision')
    expect(session.revision).toBeGreaterThan(0)
  })
})

describe('demo: starter work cannot be silently discarded', () => {
  it('creates the starter, edits it, then refuses a second replacement', async () => {
    const { api, session, host } = setup(createProject({ name: 'Before' }))

    const created = await api.newProject({ baseRevision: 0, template: 'prop-starter' })
    expect(created).toMatchObject({ ok: true, outcome: 'created' })
    expect(host.clearCalls).toBe(1)
    const starterRevision = session.revision
    const starterDoc = session.committedDocument
    expect(starterDoc.parts.map((p) => p.id)).toContain('part-prop-seat')

    // Edit the starter (dirty), then try to replace it again.
    makeDirty(session)
    const dirtyRevision = session.revision
    const refused = await api.newProject({
      baseRevision: dirtyRevision,
      template: 'blank',
    })
    expect(refused).toMatchObject({ ok: true, outcome: 'confirmation-required' })

    // Starter work intact: parts, revision and destination untouched.
    expect(session.revision).toBe(dirtyRevision)
    expect(session.committedDocument.parts.map((p) => p.id)).toEqual(
      starterDoc.parts.map((p) => p.id),
    )
    expect(starterRevision).toBeLessThan(dirtyRevision)
    expect(host.clearCalls).toBe(1)
  })
})
