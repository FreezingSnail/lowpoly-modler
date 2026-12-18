import { describe, expect, it } from 'vitest'
import {
  ProjectDocumentValidationError,
  createProject,
  type ProjectDocument,
} from './document'
import { createSampleDocument } from './document.fixtures'
import { EditorSession } from './session'
import {
  ProjectLifecycle,
  type ProjectReplacementAdapters,
  type ProjectSaveContext,
} from './projectLifecycle'
import { createAsepriteLinkTarget } from '../paint/asepriteLink'
import { createAsepriteCoordinator } from '../paint/asepriteCoordinator'

function translatePartX(
  document: ProjectDocument,
  partId: string,
  delta: number,
): ProjectDocument {
  return {
    ...document,
    parts: document.parts.map((part) =>
      part.id === partId
        ? {
            ...part,
            position: { ...part.position, x: part.position.x + delta },
          }
        : part,
    ),
  }
}

interface Harness {
  session: EditorSession
  lifecycle: ProjectLifecycle
  events: string[]
  /** Simulated host-app project-scoped state reset by the adapter. */
  viewState: { selection: string[]; pendingImport: boolean }
  /** Every document a subscriber observed, with the generation at that moment. */
  observed: Array<{ name: string; generation: number }>
  coordinator: ReturnType<typeof createAsepriteCoordinator>
}

function setup(options: {
  notifyProjectChanged?: ProjectReplacementAdapters['notifyProjectChanged']
} = {}): Harness {
  const start = createSampleDocument()
  const session = new EditorSession(start)
  const events: string[] = []
  const viewState = { selection: ['part-sign'], pendingImport: true }

  // The external texture link (61z) pinned to the lifecycle generation, in the
  // same wiring App uses: generation reads go to the lifecycle and the
  // invalidate adapter disconnects it synchronously at replacement.
  const coordinator = createAsepriteCoordinator({
    getDocument: () => session.committedDocument,
    getGeneration: () => lifecycle.generation,
    commit: (next) => session.apply(() => next),
    getIsEditing: () => session.isEditing,
  })
  const texture = start.textures[0]
  coordinator.link(createAsepriteLinkTarget(start, texture, 0))

  const lifecycle = new ProjectLifecycle(session, {
    cancelActiveWork: () => {
      events.push('cancel')
      if (session.isEditing) {
        session.cancel()
      }
    },
    invalidatePinnedWork: (generation, previousGeneration) => {
      events.push(`invalidate:${previousGeneration}->${generation}`)
      coordinator.disconnect()
    },
    notifyProjectChanged: (generation, projectName) => {
      events.push(`notify:${generation}:${projectName}`)
      return options.notifyProjectChanged?.(generation, projectName)
    },
    resetProjectScopedState: (generation) => {
      events.push(`reset:${generation}`)
      viewState.selection = []
      viewState.pendingImport = false
    },
  })
  session.subscribe((document) => {
    events.push(`publish:${document.name}`)
    observed.push({ name: document.name, generation: lifecycle.generation })
  })
  const observed: Harness['observed'] = []

  return { session, lifecycle, events, viewState, observed, coordinator }
}

function openedCandidate(name = 'Opened project') {
  return {
    filename: `${name}.lowpoly`,
    document: createProject({ id: `opened-${name}`, name }),
  }
}

describe('project replacement lifecycle', () => {
  it('replaces through Open with the generation advanced before subscribers see the new document', async () => {
    const { session, lifecycle, events, viewState, observed } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    events.length = 0
    observed.length = 0

    const outcome = await lifecycle.openFromPicker(async () => openedCandidate())

    expect(outcome).toMatchObject({
      status: 'replaced',
      generation: 1,
      filename: 'Opened project.lowpoly',
    })
    expect(session.document.name).toBe('Opened project')
    expect(session.canUndo).toBe(false)
    expect(session.undo()).toBe(false)
    // Subscribers saw the new document exactly once, already at generation 1.
    expect(observed).toEqual([{ name: 'Opened project', generation: 1 }])
    // Work was cancelled, pinned integrations invalidated and notified, and
    // view state reset before the document was published.
    expect(events).toEqual([
      'cancel',
      'invalidate:0->1',
      'notify:1:Opened project',
      'reset:1',
      'publish:Opened project',
    ])
    expect(viewState.selection).toEqual([])
    expect(viewState.pendingImport).toBe(false)
    expect(lifecycle.isGenerationCurrent(0)).toBe(false)
    expect(lifecycle.isGenerationCurrent(1)).toBe(true)
  })

  it('replaces through New via the same boundary and event order', () => {
    const { session, lifecycle, events, observed } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    events.length = 0
    observed.length = 0

    const outcome = lifecycle.newProject()

    expect(outcome.status).toBe('replaced')
    expect(outcome.generation).toBe(1)
    expect(session.document).toBe(outcome.document)
    expect(session.canUndo).toBe(false)
    expect(observed).toEqual([
      { name: 'Untitled project', generation: 1 },
    ])
    expect(events).toEqual([
      'cancel',
      'invalidate:0->1',
      'notify:1:Untitled project',
      'reset:1',
      'publish:Untitled project',
    ])
  })

  it('preserves document, history, selection and pending import when the picker is cancelled', async () => {
    const { session, lifecycle, events, viewState, observed } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const before = session.document
    const revision = session.revision
    events.length = 0
    observed.length = 0

    const outcome = await lifecycle.openFromPicker(async () => null)

    expect(outcome).toEqual({ status: 'cancelled' })
    expect(session.document).toBe(before)
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(true)
    expect(lifecycle.generation).toBe(0)
    expect(viewState.selection).toEqual(['part-sign'])
    expect(viewState.pendingImport).toBe(true)
    expect(events).toEqual([])
    expect(observed).toEqual([])
  })

  it('preserves everything when the picked candidate is invalid', async () => {
    const { session, lifecycle, events, viewState } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const before = session.document
    const revision = session.revision
    events.length = 0

    const outcome = await lifecycle.openFromPicker(async () => ({
      filename: 'broken.lowpoly',
      document: { ...createSampleDocument(), name: '' },
    }))

    expect(outcome.status).toBe('failed')
    if (outcome.status === 'failed') {
      expect(outcome.error).toBeInstanceOf(ProjectDocumentValidationError)
    }
    expect(session.document).toBe(before)
    expect(session.revision).toBe(revision)
    expect(session.canUndo).toBe(true)
    expect(lifecycle.generation).toBe(0)
    expect(viewState.selection).toEqual(['part-sign'])
    expect(viewState.pendingImport).toBe(true)
    // Not even gesture cancellation ran: validation precedes replacement.
    expect(events).toEqual([])
  })

  it('preserves everything when the New factory throws or returns an invalid document', () => {
    const { session, lifecycle, events, viewState } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const before = session.document
    events.length = 0

    expect(() =>
      lifecycle.newProject(() => {
        throw new Error('factory failed')
      }),
    ).toThrow('factory failed')
    expect(() =>
      lifecycle.newProject(
        () =>
          ({ ...createSampleDocument(), name: '' }) as ProjectDocument,
      ),
    ).toThrow(ProjectDocumentValidationError)

    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(true)
    expect(lifecycle.generation).toBe(0)
    expect(viewState.pendingImport).toBe(true)
    expect(events).toEqual([])
  })

  it('rejects a late picker result after New replaced the project while it was pending', async () => {
    const { session, lifecycle, events } = setup()
    let resolvePicker: (
      candidate: ReturnType<typeof openedCandidate> | null,
    ) => void = () => undefined
    const pendingOpen = lifecycle.openFromPicker(
      () =>
        new Promise((resolve) => {
          resolvePicker = resolve
        }),
    )

    const fresh = lifecycle.newProject()
    expect(fresh.status).toBe('replaced')
    const afterNew = session.document
    events.length = 0

    resolvePicker(openedCandidate('Late open'))
    const outcome = await pendingOpen

    expect(outcome).toEqual({ status: 'stale' })
    expect(session.document).toBe(afterNew)
    expect(lifecycle.generation).toBe(1)
    // The stale candidate committed nothing and re-ran no adapter.
    expect(events).toEqual([])
  })

  it('leaves a pending import request current when the picker is cancelled or invalid', async () => {
    const { lifecycle, viewState } = setup()
    const importRequest = lifecycle.beginFileRequest()

    const cancelled = await lifecycle.openFromPicker(async () => null)
    expect(cancelled).toEqual({ status: 'cancelled' })
    expect(lifecycle.isFileRequestCurrent(importRequest)).toBe(true)

    const failed = await lifecycle.openFromPicker(async () => ({
      filename: 'broken.lowpoly',
      document: { ...createSampleDocument(), name: '' },
    }))
    expect(failed.status).toBe('failed')
    expect(lifecycle.isFileRequestCurrent(importRequest)).toBe(true)
    expect(viewState.pendingImport).toBe(true)

    // A successful replacement is what supersedes the pending import.
    const replaced = await lifecycle.openFromPicker(async () =>
      openedCandidate(),
    )
    expect(replaced.status).toBe('replaced')
    expect(lifecycle.isFileRequestCurrent(importRequest)).toBe(false)
    expect(viewState.pendingImport).toBe(false)
  })

  it('supersedes a pending file request (import or open) at replacement', () => {
    const { lifecycle } = setup()
    const importRequest = lifecycle.beginFileRequest()

    lifecycle.replaceProject(openedCandidate())

    expect(lifecycle.isFileRequestCurrent(importRequest)).toBe(false)
    expect(lifecycle.currentFileRequestId).toBeGreaterThan(importRequest)
  })

  it('cancels an active gesture so a late commit cannot land in the replacement', () => {
    const { session, lifecycle, observed } = setup()
    session.begin()
    session.preview((document) => translatePartX(document, 'part-sign', 2))
    observed.length = 0

    lifecycle.replaceProject(openedCandidate())

    expect(session.isEditing).toBe(false)
    expect(() => session.commit()).toThrow('No edit transaction is active')
    expect(session.document.name).toBe('Opened project')
    expect(session.canUndo).toBe(false)
    // The gesture's restore was published while generation 0 was current;
    // the replacement document itself was only ever published at generation 1.
    expect(observed[0]?.generation).toBe(0)
    expect(
      observed
        .filter((entry) => entry.name === 'Opened project')
        .every((entry) => entry.generation === 1),
    ).toBe(true)
    expect(observed[observed.length - 1]).toEqual({
      name: 'Opened project',
      generation: 1,
    })
  })

  it('invalidates the pinned texture link synchronously so late frames cannot commit or report', () => {
    const { session, lifecycle, coordinator } = setup()
    const texture = session.document.textures[0]

    lifecycle.replaceProject(openedCandidate())

    // Disconnected by the lifecycle adapter before the new document published.
    expect(coordinator.target).toBeNull()
    const before = session.document
    const late = coordinator.accept({
      seq: 1,
      width: texture.width,
      height: texture.height,
      pixels: Uint8Array.from(new Array(16).fill(7)),
    })
    expect(late).toMatchObject({ status: 'disconnected' })
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(false)
  })

  it('keeps the replacement when bridge notification fails', async () => {
    const { session, lifecycle } = setup({
      notifyProjectChanged: () => Promise.reject(new Error('bridge offline')),
    })

    const outcome = await lifecycle.openFromPicker(async () => openedCandidate())

    expect(outcome.status).toBe('replaced')
    expect(session.document.name).toBe('Opened project')
    expect(lifecycle.generation).toBe(1)
  })
})

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined
  let reject: (error: unknown) => void = () => undefined
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('saved snapshot and dirty state', () => {
  it('starts clean, turns dirty on edit, and saves the committed snapshot', async () => {
    const { session, lifecycle } = setup()
    const initial = session.document
    expect(lifecycle.isDirty).toBe(false)
    expect(lifecycle.savedDocument).toBe(initial)

    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const edited = session.document
    expect(lifecycle.isDirty).toBe(true)
    expect(lifecycle.savedDocument).toBe(initial)

    const outcome = await lifecycle.saveProject(async (document) => {
      expect(document).toBe(edited)
      return 'Sample.lowpoly'
    })

    expect(outcome).toMatchObject({
      status: 'saved',
      filename: 'Sample.lowpoly',
      generation: 0,
      isDirty: false,
    })
    if (outcome.status === 'saved') {
      expect(outcome.document).toBe(edited)
    }
    expect(lifecycle.isDirty).toBe(false)
    expect(lifecycle.savedDocument).toBe(edited)
    expect(lifecycle.pendingSave).toBeNull()
  })

  it('marks clean when Undo returns to the saved snapshot and dirty again on Redo', async () => {
    const { session, lifecycle } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    await lifecycle.saveProject(async () => 'Sample.lowpoly')
    const saved = session.document
    expect(lifecycle.isDirty).toBe(false)

    session.apply((document) => translatePartX(document, 'part-sign', 1))
    expect(lifecycle.isDirty).toBe(true)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(saved)
    expect(lifecycle.isDirty).toBe(false)

    expect(session.redo()).toBe(true)
    expect(lifecycle.isDirty).toBe(true)

    expect(session.undo()).toBe(true)
    expect(session.document).toBe(saved)
    expect(lifecycle.isDirty).toBe(false)
    // The monotonic revision advanced through undo/redo yet dirty tracks
    // identity, so returning to the saved object is clean.
    expect(session.revision).toBeGreaterThan(2)
  })

  it('keeps a fresh content-equal edit dirty: identity, not content, is the baseline', () => {
    const { session, lifecycle } = setup()
    const initial = session.document

    session.apply((document) => translatePartX(document, 'part-sign', 1))
    session.apply((document) => translatePartX(document, 'part-sign', -1))

    expect(session.document).not.toBe(initial)
    expect(session.document.parts[0].position.x).toBe(
      initial.parts[0].position.x,
    )
    expect(lifecycle.isDirty).toBe(true)
  })

  it('leaves the baseline and dirty state alone during gesture previews', async () => {
    const { session, lifecycle } = setup()
    const committed = session.document

    session.begin()
    session.preview((document) => translatePartX(document, 'part-sign', 2))
    expect(session.document).not.toBe(committed)
    expect(session.committedDocument).toBe(committed)
    expect(lifecycle.isDirty).toBe(false)

    // A save during a gesture captures the committed baseline, not the preview.
    let captured: ProjectDocument | null = null
    const outcome = await lifecycle.saveProject(async (document) => {
      captured = document
      return 'Sample.lowpoly'
    })
    expect(outcome.status).toBe('saved')
    expect(captured).toBe(committed)
    expect(lifecycle.isDirty).toBe(false)

    session.cancel()
    expect(session.document).toBe(committed)
    expect(lifecycle.isDirty).toBe(false)
  })

  it('keeps the baseline when the save is cancelled or fails', async () => {
    const { session, lifecycle } = setup()
    const initial = session.document
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const edited = session.document

    const cancelled = await lifecycle.saveProject(async () => null)
    expect(cancelled).toMatchObject({ status: 'cancelled', isDirty: true })
    expect(lifecycle.savedDocument).toBe(initial)
    expect(lifecycle.isDirty).toBe(true)
    expect(lifecycle.pendingSave).toBeNull()
    expect(session.document).toBe(edited)

    const failure = new Error('disk full')
    const failed = await lifecycle.saveProject(async () => {
      throw failure
    })
    expect(failed.status).toBe('failed')
    if (failed.status === 'failed') {
      expect(failed.error).toBe(failure)
      expect(failed.isDirty).toBe(true)
    }
    expect(lifecycle.savedDocument).toBe(initial)
    expect(lifecycle.isDirty).toBe(true)
    expect(lifecycle.pendingSave).toBeNull()
    expect(session.document).toBe(edited)
  })

  it('counts a synchronous browser-style writer at initiation', async () => {
    const { session, lifecycle } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))

    let initiated = false
    const pending = lifecycle.saveProject((document) => {
      // The download starts synchronously inside the writer call.
      initiated = document === session.document
      return 'Sample.lowpoly'
    })
    expect(initiated).toBe(true)

    const outcome = await pending
    expect(outcome).toMatchObject({ status: 'saved', isDirty: false })
    expect(lifecycle.isDirty).toBe(false)
  })

  it('allows one pending save per window and never invokes a second writer', async () => {
    const { session, lifecycle } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))

    const gate = deferred<string | null>()
    const first = lifecycle.saveProject(() => gate.promise)
    expect(lifecycle.isSavePending).toBe(true)
    expect(lifecycle.pendingSave?.document).toBe(session.document)

    let secondWriterCalled = false
    const second = await lifecycle.saveProject(async () => {
      secondWriterCalled = true
      return 'Other.lowpoly'
    })
    expect(second.status).toBe('already-pending')
    expect(secondWriterCalled).toBe(false)
    expect(lifecycle.isSavePending).toBe(true)

    gate.resolve('Sample.lowpoly')
    const outcome = await first
    expect(outcome).toMatchObject({ status: 'saved', isDirty: false })
    expect(lifecycle.isDirty).toBe(false)
    expect(lifecycle.pendingSave).toBeNull()
  })

  it('tracks the saved baseline revision across saves and replacements', async () => {
    const { session, lifecycle } = setup()
    expect(lifecycle.savedRevision).toBe(session.revision)

    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const outcome = await lifecycle.saveProject(async () => 'Sample.lowpoly')
    expect(outcome.status).toBe('saved')
    expect(lifecycle.savedRevision).toBe(session.revision)

    const dirtyRevision = session.revision
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    expect(lifecycle.savedRevision).toBe(dirtyRevision)
    expect(lifecycle.isDirty).toBe(true)
  })

  it('saves exactly a caller-pinned snapshot and revision', async () => {
    const { session, lifecycle } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const pinnedDocument = session.document
    const pinnedRevision = session.revision

    const gate = deferred<string | null>()
    let written: ProjectDocument | null = null
    const pending = lifecycle.saveProject(
      (document) => {
        written = document
        return gate.promise
      },
      { document: pinnedDocument, revision: pinnedRevision },
    )
    expect(written).toBe(pinnedDocument)
    expect(lifecycle.pendingSave?.revision).toBe(pinnedRevision)

    // A newer edit during the pinned write stays dirty at the pinned revision.
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    gate.resolve('Sample.lowpoly')
    const outcome = await pending
    expect(outcome.status).toBe('saved')
    expect(lifecycle.savedRevision).toBe(pinnedRevision)
    expect(lifecycle.isDirty).toBe(true)
  })

  it('marks only the captured snapshot saved when an edit commits during Save', async () => {
    const { session, lifecycle } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const captured = session.document

    const gate = deferred<string | null>()
    let written: ProjectDocument | null = null
    const pending = lifecycle.saveProject((document) => {
      written = document
      return gate.promise
    })
    expect(written).toBe(captured)

    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const newer = session.document
    expect(lifecycle.isDirty).toBe(true)

    gate.resolve('Sample.lowpoly')
    const outcome = await pending
    expect(outcome).toMatchObject({ status: 'saved', isDirty: true })
    if (outcome.status === 'saved') {
      expect(outcome.document).toBe(captured)
    }
    expect(lifecycle.savedDocument).toBe(captured)
    expect(session.document).toBe(newer)
    expect(lifecycle.isDirty).toBe(true)

    // Undoing the newer edit returns to the saved capture: clean again.
    expect(session.undo()).toBe(true)
    expect(session.document).toBe(captured)
    expect(lifecycle.isDirty).toBe(false)
  })

  it('ignores a stale save outcome after replacement instead of rewriting the new baseline', async () => {
    const { session, lifecycle } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const captured = session.document

    const gate = deferred<string | null>()
    const pending = lifecycle.saveProject(() => gate.promise)
    const replaced = lifecycle.newProject()
    expect(replaced.status).toBe('replaced')
    const fresh = session.document
    expect(lifecycle.pendingSave).toBeNull()
    expect(lifecycle.savedDocument).toBe(fresh)
    expect(lifecycle.isDirty).toBe(false)

    gate.resolve('Sample.lowpoly')
    const outcome = await pending
    expect(outcome).toEqual({ status: 'stale', generation: 0 })
    expect(session.document).toBe(fresh)
    expect(lifecycle.savedDocument).toBe(fresh)
    expect(lifecycle.savedDocument).not.toBe(captured)
    expect(lifecycle.isDirty).toBe(false)
    expect(lifecycle.generation).toBe(1)
  })

  it('ignores a stale save failure after replacement', async () => {
    const { session, lifecycle } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))

    const gate = deferred<string | null>()
    const pending = lifecycle.saveProject(() => gate.promise)
    lifecycle.replaceProject(openedCandidate())
    const fresh = session.document

    gate.reject(new Error('late failure'))
    const outcome = await pending
    expect(outcome).toEqual({ status: 'stale', generation: 0 })
    expect(session.document).toBe(fresh)
    expect(lifecycle.savedDocument).toBe(fresh)
    expect(lifecycle.isDirty).toBe(false)
  })

  it('hands the writer a pinned save context that guards dispatch across edits and replacement', async () => {
    const { session, lifecycle } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const pinnedRevision = session.revision
    const preserved = deferred<string | null>()
    let seen: ProjectSaveContext | null = null

    const pending = lifecycle.saveProject((document, context) => {
      seen = context
      expect(document).toBe(session.document)
      expect(context.generation).toBe(lifecycle.generation)
      expect(context.revision).toBe(pinnedRevision)
      expect(context.isCurrent()).toBe(true)
      return preserved.promise
    })

    expect(seen).not.toBeNull()
    expect(seen!.isCurrent()).toBe(true)

    // An edit during the async write leaves the captured save current (its
    // baseline is pinned) while the new edit stays dirty.
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    expect(seen!.isCurrent()).toBe(true)

    // A replacement flips the guard false before the new project publishes.
    const replacement = openedCandidate()
    lifecycle.replaceProject(replacement)
    expect(seen!.isCurrent()).toBe(false)
    expect(lifecycle.pendingSave).toBeNull()

    preserved.resolve('Sample.lowpoly')
    const outcome = await pending
    expect(outcome).toEqual({ status: 'stale', generation: 0 })
    expect(lifecycle.savedDocument).toBe(replacement.document)
    expect(lifecycle.isDirty).toBe(false)
  })

  it('resets the saved baseline on replacement, clean before subscribers publish', () => {
    const { session, lifecycle } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    expect(lifecycle.isDirty).toBe(true)

    const dirtyAtPublish: boolean[] = []
    session.subscribe(() => {
      dirtyAtPublish.push(lifecycle.isDirty)
    })

    const outcome = lifecycle.replaceProject(openedCandidate())
    expect(outcome.status).toBe('replaced')
    expect(dirtyAtPublish).toEqual([false])
    expect(lifecycle.savedDocument).toBe(session.document)
    expect(lifecycle.isDirty).toBe(false)
    expect(lifecycle.pendingSave).toBeNull()
    expect(lifecycle.pendingDirtyConfirmation).toBeNull()
  })
})

describe('dirty replacement confirmation', () => {
  it('gates clean replacements straight through and dirty ones behind scoped consent', () => {
    const { session, lifecycle } = setup()
    expect(lifecycle.gateReplacement()).toEqual({ status: 'clean' })
    expect(lifecycle.pendingDirtyConfirmation).toBeNull()

    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const edited = session.document
    const gate = lifecycle.gateReplacement()
    expect(gate.status).toBe('confirmation-required')
    if (gate.status !== 'confirmation-required') {
      return
    }
    expect(gate.confirmation.generation).toBe(0)
    expect(gate.confirmation.document).toBe(edited)
    expect(lifecycle.isDirtyConfirmationCurrent(gate.confirmation)).toBe(true)

    expect(lifecycle.discardDirtyConfirmation(gate.confirmation)).toBe(true)
    expect(lifecycle.pendingDirtyConfirmation).toBeNull()
    expect(lifecycle.isDirtyConfirmationCurrent(gate.confirmation)).toBe(false)
  })

  it('makes consent stale after a newer edit and requires a fresh confirmation', () => {
    const { session, lifecycle } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const firstGate = lifecycle.gateReplacement()
    expect(firstGate.status).toBe('confirmation-required')
    if (firstGate.status !== 'confirmation-required') {
      return
    }
    const first = firstGate.confirmation

    session.apply((document) => translatePartX(document, 'part-sign', 1))
    expect(lifecycle.isDirtyConfirmationCurrent(first)).toBe(false)
    expect(lifecycle.discardDirtyConfirmation(first)).toBe(false)

    const secondGate = lifecycle.gateReplacement()
    expect(secondGate.status).toBe('confirmation-required')
    if (secondGate.status !== 'confirmation-required') {
      return
    }
    const second = secondGate.confirmation
    expect(second.id).not.toBe(first.id)
    expect(second.document).toBe(session.document)
    // The superseded confirmation stays rejected; the fresh one discards.
    expect(lifecycle.discardDirtyConfirmation(first)).toBe(false)
    expect(lifecycle.discardDirtyConfirmation(second)).toBe(true)
  })

  it('drops consent when Undo returns to the saved snapshot', () => {
    const { session, lifecycle } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const gate = lifecycle.gateReplacement()
    expect(gate.status).toBe('confirmation-required')
    if (gate.status !== 'confirmation-required') {
      return
    }

    expect(session.undo()).toBe(true)
    expect(lifecycle.isDirty).toBe(false)
    expect(lifecycle.isDirtyConfirmationCurrent(gate.confirmation)).toBe(false)
    expect(lifecycle.discardDirtyConfirmation(gate.confirmation)).toBe(false)
    expect(lifecycle.gateReplacement()).toEqual({ status: 'clean' })
    expect(lifecycle.pendingDirtyConfirmation).toBeNull()
  })

  it('drops consent at replacement so a stale Discard cannot commit twice', () => {
    const { session, lifecycle } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const gate = lifecycle.gateReplacement()
    expect(gate.status).toBe('confirmation-required')
    if (gate.status !== 'confirmation-required') {
      return
    }

    lifecycle.newProject()
    expect(lifecycle.pendingDirtyConfirmation).toBeNull()
    expect(lifecycle.isDirtyConfirmationCurrent(gate.confirmation)).toBe(false)
    expect(lifecycle.discardDirtyConfirmation(gate.confirmation)).toBe(false)
    expect(session.document.name).toBe('Untitled project')
  })

  it('cancels consent without touching the current project', () => {
    const { session, lifecycle, events, viewState } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const before = session.document
    const gate = lifecycle.gateReplacement()
    expect(gate.status).toBe('confirmation-required')
    if (gate.status !== 'confirmation-required') {
      return
    }
    events.length = 0

    lifecycle.cancelDirtyConfirmation(gate.confirmation)

    expect(lifecycle.pendingDirtyConfirmation).toBeNull()
    expect(session.document).toBe(before)
    expect(session.canUndo).toBe(true)
    expect(lifecycle.generation).toBe(0)
    expect(lifecycle.isDirty).toBe(true)
    expect(viewState.selection).toEqual(['part-sign'])
    expect(events).toEqual([])
  })

  it('keeps the prepared Open candidate uncommitted until Discard is confirmed', async () => {
    const { session, lifecycle } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const before = session.document

    const preparedOutcome = await lifecycle.prepareOpenFromPicker(async () =>
      openedCandidate(),
    )
    expect(preparedOutcome.status).toBe('prepared')
    if (preparedOutcome.status !== 'prepared') {
      return
    }
    // Preparing validated the candidate but replaced nothing.
    expect(session.document).toBe(before)
    expect(lifecycle.generation).toBe(0)
    expect(session.canUndo).toBe(true)

    const gate = lifecycle.gateReplacement()
    expect(gate.status).toBe('confirmation-required')
    if (gate.status !== 'confirmation-required') {
      return
    }
    expect(lifecycle.discardDirtyConfirmation(gate.confirmation)).toBe(true)

    const outcome = lifecycle.commitPreparedReplacement(
      preparedOutcome.prepared,
    )
    expect(outcome.status).toBe('replaced')
    expect(session.document.name).toBe('Opened project')
    expect(lifecycle.isDirty).toBe(false)
    expect(lifecycle.savedDocument).toBe(session.document)
  })

  it('requires fresh confirmation when an edit lands during the dependent Save', async () => {
    const { session, lifecycle } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const prepared = lifecycle.prepareNewProject()

    const gate = lifecycle.gateReplacement()
    expect(gate.status).toBe('confirmation-required')
    if (gate.status !== 'confirmation-required') {
      return
    }
    const confirmation = gate.confirmation

    const saveGate = deferred<string | null>()
    const pendingSave = lifecycle.saveProject(() => saveGate.promise)
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    saveGate.resolve('Sample.lowpoly')
    const saveOutcome = await pendingSave

    // The save marked its capture saved, but the newer edit is dirty and
    // the original confirmation no longer scopes the current snapshot.
    expect(saveOutcome).toMatchObject({ status: 'saved', isDirty: true })
    expect(lifecycle.isDirtyConfirmationCurrent(confirmation)).toBe(false)
    expect(lifecycle.discardDirtyConfirmation(confirmation)).toBe(false)
    expect(session.document).toBe(session.committedDocument)
    expect(session.document.name).toBe('Storefront study')
    expect(lifecycle.generation).toBe(0)

    const freshGate = lifecycle.gateReplacement()
    expect(freshGate.status).toBe('confirmation-required')
    if (freshGate.status !== 'confirmation-required') {
      return
    }
    expect(freshGate.confirmation.document).toBe(session.document)
    expect(lifecycle.discardDirtyConfirmation(freshGate.confirmation)).toBe(
      true,
    )

    const outcome = lifecycle.commitPreparedReplacement(prepared)
    expect(outcome.status).toBe('replaced')
    expect(session.document.name).toBe('Untitled project')
    expect(lifecycle.isDirty).toBe(false)
    expect(lifecycle.savedDocument).toBe(session.document)
  })

  it('proceeds through a dependent Save that leaves the project clean, and blocks one that is cancelled', async () => {
    const { session, lifecycle } = setup()
    session.apply((document) => translatePartX(document, 'part-sign', 1))
    const prepared = lifecycle.prepareNewProject()
    const gate = lifecycle.gateReplacement()
    expect(gate.status).toBe('confirmation-required')
    if (gate.status !== 'confirmation-required') {
      return
    }

    // Cancelled dependent save: baseline kept, replacement not committed.
    const cancelled = await lifecycle.saveProject(async () => null)
    expect(cancelled.status).toBe('cancelled')
    expect(lifecycle.isDirty).toBe(true)
    expect(session.document.name).not.toBe('Untitled project')
    expect(lifecycle.generation).toBe(0)

    // Successful dependent save of the same snapshot: clean, so the
    // prepared replacement may commit without a Discard.
    const saved = await lifecycle.saveProject(async () => 'Sample.lowpoly')
    expect(saved).toMatchObject({ status: 'saved', isDirty: false })
    expect(lifecycle.gateReplacement()).toEqual({ status: 'clean' })
    const outcome = lifecycle.commitPreparedReplacement(prepared)
    expect(outcome.status).toBe('replaced')
    expect(session.document.name).toBe('Untitled project')
    expect(lifecycle.isDirty).toBe(false)
  })
})

