/**
 * MCP `open_project` async picker state machine (lowpoly-modler-aa8.4).
 *
 * The fake host mirrors the desktop App wiring: the picker hook returns
 * raw archive bytes (or null on cancel), the commit hook performs the
 * lifecycle prepare → gate → commit sequence for kind 'open' (destination
 * remembered Rust-side, never cleared), and restore is recorded whenever
 * the api asks for the previous destination back.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProjectDocument } from '../editor/document'
import { createSampleDocument } from '../editor/document.fixtures'
import { EditorSession } from '../editor/session'
import { ProjectLifecycle } from '../editor/projectLifecycle'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import type { ProjectArchiveWorkerLike } from '../storage/projectArchiveWorker'
import {
  decodeProjectArchiveMessage,
  type DecodeProjectArchiveRequest,
} from '../storage/projectArchive.worker'
import {
  createLiveEditorApi,
  type LiveEditorApi,
  type OpenCommitOutcome,
  type OpenProjectPick,
} from './liveEditorApi'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function renamed(document: ProjectDocument, partId: string, name: string): ProjectDocument {
  return {
    ...document,
    parts: document.parts.map((part) =>
      part.id === partId ? { ...part, name } : part,
    ),
  }
}

class FakeOpenHost {
  pickCalls = 0
  restoreCalls = 0
  clearCalls = 0
  selection: string[] = ['part-sign']
  picker: Deferred<OpenProjectPick | null> = deferred()

  constructor(
    readonly session: EditorSession,
    readonly lifecycle: ProjectLifecycle,
  ) {}

  openProjectFile = async (): Promise<OpenProjectPick | null> => {
    this.pickCalls += 1
    return this.picker.promise
  }

  commitOpenedProject = (document: ProjectDocument): OpenCommitOutcome => {
    try {
      const prepared = this.lifecycle.prepareReplacement({ filename: '', document })
      const gate = this.lifecycle.gateReplacement()
      if (gate.status === 'confirmation-required') {
        this.lifecycle.cancelDirtyConfirmation(gate.confirmation)
        return { outcome: 'confirmation-required' }
      }
      this.lifecycle.commitPreparedReplacement(prepared)
      // Kind 'open': the picked file is already the remembered destination;
      // nothing is cleared (clearCalls must stay 0 on the open path).
      return { outcome: 'opened' }
    } catch {
      return { outcome: 'failed' }
    }
  }

  restoreProjectDestination = (): void => {
    this.restoreCalls += 1
  }

  isSavePending = (): boolean => this.lifecycle.isSavePending
}

interface Harness {
  session: EditorSession
  lifecycle: ProjectLifecycle
  host: FakeOpenHost
  api: LiveEditorApi
}

function setup(start: ProjectDocument = createSampleDocument()): Harness {
  const session = new EditorSession(start)
  const lifecycle = new ProjectLifecycle(session)
  const host = new FakeOpenHost(session, lifecycle)
  lifecycle.updateAdapters({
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
    openProjectFile: host.openProjectFile,
    commitOpenedProject: host.commitOpenedProject,
    restoreProjectDestination: host.restoreProjectDestination,
    isSavePending: host.isSavePending,
  })
  return { session, lifecycle, host, api }
}

function chairDocument(): ProjectDocument {
  return { ...createSampleDocument(), id: 'project-chair', name: 'Chair' }
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

async function flushAsync(turns = 10): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await Promise.resolve()
  }
}

class OpenFakeWorker implements ProjectArchiveWorkerLike {
  static instances: OpenFakeWorker[] = []
  static mode: 'reply' | 'deferred' | 'error' = 'reply'
  terminated = 0
  requests: DecodeProjectArchiveRequest[] = []
  transfers: Array<readonly Transferable[]> = []
  private listeners = new Map<string, Set<(event: never) => void>>()
  private pending: DecodeProjectArchiveRequest | null = null

  constructor(
    readonly url: URL | string,
    readonly options?: { type?: string },
  ) {
    OpenFakeWorker.instances.push(this)
  }

  addEventListener(type: 'message' | 'error', listener: (event: never) => void): void {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }

  removeEventListener(type: 'message' | 'error', listener: (event: never) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  terminate(): void {
    this.terminated += 1
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      ;(listener as (value: unknown) => void)(event)
    }
  }

  private reply(request: DecodeProjectArchiveRequest): void {
    const { response, transfer } = decodeProjectArchiveMessage(request)
    const data = structuredClone(response, {
      transfer: transfer as unknown as Transferable[],
    })
    this.emit('message', { data })
  }

  postMessage(message: unknown, transfer: readonly Transferable[] = []): void {
    const request = message as DecodeProjectArchiveRequest
    this.requests.push(request)
    this.transfers.push([...(transfer ?? [])])
    if (OpenFakeWorker.mode === 'error') {
      queueMicrotask(() =>
        this.emit('error', { message: 'synthetic open worker failure' }),
      )
      return
    }
    if (OpenFakeWorker.mode === 'deferred') {
      this.pending = request
      return
    }
    queueMicrotask(() => this.reply(request))
  }

  release(): boolean {
    const request = this.pending
    this.pending = null
    if (request === null) return false
    queueMicrotask(() => this.reply(request))
    return true
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  OpenFakeWorker.instances = []
  OpenFakeWorker.mode = 'reply'
})

describe('openProject start guards', () => {
  it('rejects malformed arguments without launching the picker', async () => {
    const { api, session, host } = setup()
    const before = session.committedDocument
    for (const value of [
      {},
      { requestId: 'open-1' },
      { baseRevision: 0, path: '/tmp/x.lowpoly' },
      { baseRevision: 0, requestId: 42 },
      { baseRevision: -1 },
      { baseRevision: 0.5 },
      null,
    ]) {
      const result = await api.openProject(value)
      expect(result).toEqual({
        ok: false,
        code: 'invalid-arguments',
        message: 'open_project arguments are invalid.',
      })
    }
    expect(session.committedDocument).toBe(before)
    expect(host.pickCalls).toBe(0)
  })

  it('rejects a stale baseRevision without launching the picker', async () => {
    const { api, host } = setup()
    const result = await api.openProject({ baseRevision: 99 })
    expect(result).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(host.pickCalls).toBe(0)
  })

  it('returns busy while an edit gesture is active', async () => {
    const { api, session, host } = setup()
    session.begin()
    try {
      const result = await api.openProject({ baseRevision: 0 })
      expect(result).toMatchObject({ ok: true, outcome: 'busy' })
      expect(host.pickCalls).toBe(0)
    } finally {
      session.cancel()
    }
  })

  it('returns busy while a save is pending', async () => {
    const { api, lifecycle, host } = setup()
    let release!: (name: string | null) => void
    const gate = new Promise<string | null>((resolve) => {
      release = resolve
    })
    const saving = lifecycle.saveProject(() => gate)
    try {
      const result = await api.openProject({ baseRevision: 0 })
      expect(result).toMatchObject({ ok: true, outcome: 'busy' })
      expect(host.pickCalls).toBe(0)
    } finally {
      release('Saved.lowpoly')
      await saving
    }
  })

  it('reports confirmation-required immediately on a dirty project, no picker', async () => {
    const { api, session, host } = setup()
    const partId = session.committedDocument.parts[0].id
    session.apply(() => renamed(session.committedDocument, partId, 'Edited'))
    const result = await api.openProject({ baseRevision: session.revision })
    expect(result).toMatchObject({ ok: true, outcome: 'confirmation-required' })
    expect(host.pickCalls).toBe(0)
    expect(host.restoreCalls).toBe(0)
  })

  it('reports unsupported-host when no picker hook is installed', async () => {
    const session = new EditorSession(createSampleDocument())
    const api = createLiveEditorApi({ session })
    const result = await api.openProject({ baseRevision: 0 })
    expect(result).toMatchObject({ ok: true, outcome: 'unsupported-host' })
  })

  it('rejects polls for unknown request ids', async () => {
    const { api } = setup()
    const result = await api.openProject({ baseRevision: 0, requestId: 'open-99' })
    expect(result).toMatchObject({ ok: false, code: 'invalid-arguments' })
  })
})

describe('openProject pending/poll state machine', () => {
  it('starts pending, polls pending, then delivers cancel exactly once', async () => {
    const { api, session, host } = setup()
    const started = await api.openProject({ baseRevision: 0 })
    expect(started).toMatchObject({ ok: true, outcome: 'pending', requestId: 'open-1' })
    expect(host.pickCalls).toBe(1)

    const pending = await api.openProject({ baseRevision: 0, requestId: 'open-1' })
    expect(pending).toMatchObject({ ok: true, outcome: 'pending', requestId: 'open-1' })

    host.picker.resolve(null)
    await flush()
    const terminal = await api.openProject({ baseRevision: 12345, requestId: 'open-1' })
    expect(terminal).toMatchObject({ ok: true, outcome: 'canceled', requestId: 'open-1' })
    expect(session.revision).toBe(0)
    expect(host.restoreCalls).toBe(0)

    // Delivered once: the next poll is an unknown id, and a fresh start works.
    const again = await api.openProject({ baseRevision: 0, requestId: 'open-1' })
    expect(again).toMatchObject({ ok: false, code: 'invalid-arguments' })
    host.picker = deferred()
    const restarted = await api.openProject({ baseRevision: 0 })
    expect(restarted).toMatchObject({ outcome: 'pending', requestId: 'open-2' })
    host.picker.resolve(null)
    await flush()
  })

  it('reports busy for a second start while pending or terminal-undelivered', async () => {
    const { api, host } = setup()
    const started = await api.openProject({ baseRevision: 0 })
    expect(started).toMatchObject({ outcome: 'pending', requestId: 'open-1' })

    const busyPending = await api.openProject({ baseRevision: 77 })
    expect(busyPending).toMatchObject({
      ok: true,
      outcome: 'busy',
      requestId: 'open-1',
    })
    expect(host.pickCalls).toBe(1)

    host.picker.resolve(null)
    await flush()
    // Terminal retained but undelivered: still busy, no new dialog.
    const busyTerminal = await api.openProject({ baseRevision: 0 })
    expect(busyTerminal).toMatchObject({ outcome: 'busy', requestId: 'open-1' })
    expect(host.pickCalls).toBe(1)

    await api.openProject({ baseRevision: 0, requestId: 'open-1' })
    host.picker = deferred()
    const fresh = await api.openProject({ baseRevision: 0 })
    expect(fresh).toMatchObject({ outcome: 'pending', requestId: 'open-2' })
    host.picker.resolve(null)
    await flush()
  })
})

describe('openProject picker resolution races', () => {
  it('opens the picked project: new generation, clean baseline, history reset', async () => {
    const { api, session, lifecycle, host } = setup()
    const started = await api.openProject({ baseRevision: 0 })
    expect(started).toMatchObject({ outcome: 'pending' })
    const before = api.inspectDetails({ kind: 'changes', sinceRevision: 0 }) as {
      generation: string
    }

    host.picker.resolve({ bytes: encodeProjectArchive(chairDocument()) })
    await flush()
    const opened = await api.openProject({ baseRevision: 0, requestId: 'open-1' })
    expect(opened).toMatchObject({ ok: true, outcome: 'opened', dirty: false })
    if (opened.ok) {
      expect(opened.generation).not.toBe(before.generation)
      expect(opened.revision).toBe(session.revision)
      expect(opened.savedRevision).toBe(session.revision)
      expect(JSON.stringify(opened)).not.toContain('/')
    }
    expect(session.committedDocument.name).toBe('Chair')
    expect(decodeProjectArchive(encodeProjectArchive(session.committedDocument)).name).toBe(
      'Chair',
    )
    expect(session.canUndo).toBe(false)
    expect(session.canRedo).toBe(false)
    expect(host.selection).toEqual([])
    expect(lifecycle.isDirty).toBe(false)
    // Open never clears the destination and never needs a restore.
    expect(host.clearCalls).toBe(0)
    expect(host.restoreCalls).toBe(0)

    // Old changes token resyncs as project-replaced instead of leaking ids.
    const replaced = api.inspectDetails({
      kind: 'changes',
      sinceRevision: 0,
      generation: before.generation,
    }) as { resyncRequired: boolean; reason?: string }
    expect(replaced.resyncRequired).toBe(true)
    expect(replaced.reason).toBe('project-replaced')
  })

  it('returns confirmation-required when an edit lands while the picker is open', async () => {
    const { api, session, host } = setup()
    await api.openProject({ baseRevision: 0 })
    const partId = session.committedDocument.parts[0].id
    session.apply(() => renamed(session.committedDocument, partId, 'Edited during pick'))
    const editedDoc = session.committedDocument
    const editedRevision = session.revision

    host.picker.resolve({ bytes: encodeProjectArchive(chairDocument()) })
    await flush()
    const terminal = await api.openProject({
      baseRevision: editedRevision,
      requestId: 'open-1',
    })
    expect(terminal).toMatchObject({ ok: true, outcome: 'confirmation-required' })
    // The edited document is intact; the picked bytes were discarded and
    // the previous destination was restored.
    expect(session.committedDocument).toBe(editedDoc)
    expect(session.revision).toBe(editedRevision)
    expect(host.restoreCalls).toBe(1)
  })

  it('returns stale when the project was replaced while the picker was open', async () => {
    const { api, session, lifecycle, host } = setup()
    await api.openProject({ baseRevision: 0 })
    lifecycle.newProject()
    expect(lifecycle.isDirty).toBe(false)

    host.picker.resolve({ bytes: encodeProjectArchive(chairDocument()) })
    await flush()
    const terminal = await api.openProject({ baseRevision: 0, requestId: 'open-1' })
    expect(terminal).toMatchObject({ ok: true, outcome: 'stale' })
    expect(session.committedDocument.name).toBe('Untitled project')
    expect(host.restoreCalls).toBe(1)
  })

  it('returns failed for corrupt bytes, restores destination, leaks no path', async () => {
    const { api, session, host } = setup()
    const before = session.committedDocument
    await api.openProject({ baseRevision: 0 })
    host.picker.resolve({ bytes: new Uint8Array([1, 2, 3, 4]) })
    await flush()
    const terminal = await api.openProject({ baseRevision: 0, requestId: 'open-1' })
    expect(terminal).toMatchObject({
      ok: true,
      outcome: 'failed',
      error: 'The project could not be opened.',
    })
    expect(session.committedDocument).toBe(before)
    expect(session.revision).toBe(0)
    expect(host.restoreCalls).toBe(1)
    expect(JSON.stringify(terminal)).not.toContain('/tmp')
    expect(JSON.stringify(terminal)).not.toContain('lowpoly')
  })
})

describe('openProject async archive worker decode', () => {
  it('stays pending while the worker decodes, then opens the validated document', async () => {
    OpenFakeWorker.mode = 'deferred'
    vi.stubGlobal('Worker', OpenFakeWorker)
    const { api, session, host } = setup()
    const started = await api.openProject({ baseRevision: 0 })
    expect(started).toMatchObject({ ok: true, outcome: 'pending', requestId: 'open-1' })

    host.picker.resolve({ bytes: encodeProjectArchive(chairDocument()) })
    await flushAsync()
    expect(OpenFakeWorker.instances).toHaveLength(1)
    const worker = OpenFakeWorker.instances[0]!
    expect(worker.requests).toHaveLength(1)
    expect(worker.transfers[0]).toEqual([worker.requests[0]!.bytes.buffer])
    expect(worker.terminated).toBe(0)

    const pending = await api.openProject({ baseRevision: 99, requestId: 'open-1' })
    expect(pending).toMatchObject({ outcome: 'pending', requestId: 'open-1' })
    expect(worker.release()).toBe(true)
    await flushAsync()
    const terminal = await api.openProject({ baseRevision: 0, requestId: 'open-1' })
    expect(terminal).toMatchObject({ ok: true, outcome: 'opened', dirty: false })
    expect(session.committedDocument.name).toBe('Chair')
    expect(host.restoreCalls).toBe(0)
    expect(worker.terminated).toBe(1)
  })

  it('rechecks dirty state after an edit lands during decode', async () => {
    OpenFakeWorker.mode = 'deferred'
    vi.stubGlobal('Worker', OpenFakeWorker)
    const { api, session, host } = setup()
    await api.openProject({ baseRevision: 0 })
    host.picker.resolve({ bytes: encodeProjectArchive(chairDocument()) })
    await flushAsync()
    const worker = OpenFakeWorker.instances[0]!
    expect(worker.requests).toHaveLength(1)

    const partId = session.committedDocument.parts[0].id
    session.apply(() => renamed(session.committedDocument, partId, 'Edited during decode'))
    const edited = session.committedDocument
    const revision = session.revision

    worker.release()
    await flushAsync()
    const terminal = await api.openProject({ baseRevision: revision, requestId: 'open-1' })
    expect(terminal).toMatchObject({
      ok: true,
      outcome: 'confirmation-required',
    })
    expect(session.committedDocument).toBe(edited)
    expect(session.revision).toBe(revision)
    expect(host.restoreCalls).toBe(1)
    expect(worker.terminated).toBe(1)
  })

  it('returns stale and preserves the new project when a replacement lands during decode', async () => {
    OpenFakeWorker.mode = 'deferred'
    vi.stubGlobal('Worker', OpenFakeWorker)
    const { api, session, lifecycle, host } = setup()
    await api.openProject({ baseRevision: 0 })
    host.picker.resolve({ bytes: encodeProjectArchive(chairDocument()) })
    await flushAsync()
    const worker = OpenFakeWorker.instances[0]!

    lifecycle.newProject()
    const fresh = session.committedDocument
    worker.release()
    await flushAsync()
    const terminal = await api.openProject({ baseRevision: 0, requestId: 'open-1' })
    expect(terminal).toMatchObject({ ok: true, outcome: 'stale' })
    expect(session.committedDocument).toBe(fresh)
    expect(lifecycle.generation).toBe(1)
    expect(host.restoreCalls).toBe(1)
    expect(worker.terminated).toBe(1)
  })

  it('reports failed and preserves the active project on worker or codec errors', async () => {
    OpenFakeWorker.mode = 'error'
    vi.stubGlobal('Worker', OpenFakeWorker)
    const { api, session, host } = setup()
    const before = session.committedDocument
    await api.openProject({ baseRevision: 0 })
    host.picker.resolve({ bytes: encodeProjectArchive(chairDocument()) })
    await flushAsync()
    const terminal = await api.openProject({ baseRevision: 0, requestId: 'open-1' })
    expect(terminal).toMatchObject({
      ok: true,
      outcome: 'failed',
      error: 'The project could not be opened.',
    })
    expect(session.committedDocument).toBe(before)
    expect(host.restoreCalls).toBe(1)
    expect(OpenFakeWorker.instances[0]!.terminated).toBe(1)

    // Codec rejection travels through the worker error payload.
    OpenFakeWorker.mode = 'reply'
    const second = setup()
    await second.api.openProject({ baseRevision: 0 })
    second.host.picker.resolve({ bytes: new Uint8Array([1, 2, 3, 4]) })
    await flushAsync()
    const codecFailure = await second.api.openProject({
      baseRevision: 0,
      requestId: 'open-1',
    })
    expect(codecFailure).toMatchObject({ ok: true, outcome: 'failed' })
    expect(second.session.committedDocument).toBe(second.session.document)
    expect(second.host.restoreCalls).toBe(1)
    expect(OpenFakeWorker.instances[1]!.terminated).toBe(1)
  })
})

describe('demo: an old edit batch cannot touch the opened project', () => {
  it('opens a saved chair and rejects the pre-open batch as stale', async () => {
    const { api, session, host } = setup()
    const started = await api.openProject({ baseRevision: 0 })
    expect(started).toMatchObject({ outcome: 'pending', requestId: 'open-1' })
    const preOpenRevision = session.revision

    host.picker.resolve({ bytes: encodeProjectArchive(chairDocument()) })
    await flush()
    const opened = await api.openProject({ baseRevision: 0, requestId: 'open-1' })
    expect(opened).toMatchObject({ outcome: 'opened' })
    const openedDoc = session.committedDocument
    const openedJson = JSON.stringify(openedDoc)

    const stale = api.execute({
      dslVersion: 1,
      baseRevision: preOpenRevision,
      commands: [
        { type: 'resize-part', partId: 'part-prop-seat', axis: 'y', factor: 2 },
      ],
    })
    expect(stale).toMatchObject({ ok: false, code: 'stale-revision' })
    // Deep-equal untouched, including identity of the committed snapshot.
    expect(session.committedDocument).toBe(openedDoc)
    expect(JSON.stringify(session.committedDocument)).toBe(openedJson)
  })
})
