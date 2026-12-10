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
