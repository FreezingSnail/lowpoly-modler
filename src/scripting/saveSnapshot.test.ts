import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createGroup,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import { ProjectLifecycle } from '../editor/projectLifecycle'
import {
  decodeProjectArchive,
  encodeProjectArchive,
} from '../storage/projectArchive'
import {
  encodeProjectArchiveAsync,
  type ProjectArchiveWorkerLike,
} from '../storage/projectArchiveWorker'
import {
  encodeProjectArchiveMessage,
  type EncodeProjectArchiveRequest,
  type EncodeProjectArchiveResponse,
} from '../storage/projectArchive.worker'
import { createSampleDocument } from '../editor/document.fixtures'
import {
  createLiveEditorApi,
  type SaveActiveProjectPin,
  type SaveHostOutcome,
} from './liveEditorApi'

const instrumentedCalls = vi.hoisted(() => ({
  archive: 0,
  png: 0,
  zip: 0,
}))

vi.mock('../storage/projectArchive', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../storage/projectArchive')>()
  return {
    ...actual,
    encodeProjectArchive: (
      ...args: Parameters<typeof actual.encodeProjectArchive>
    ) => {
      instrumentedCalls.archive += 1
      return actual.encodeProjectArchive(...args)
    },
  }
})

vi.mock('fast-png', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fast-png')>()
  return {
    ...actual,
    encode: (...args: Parameters<typeof actual.encode>) => {
      instrumentedCalls.png += 1
      return actual.encode(...args)
    },
  }
})

vi.mock('fflate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fflate')>()
  return {
    ...actual,
    zipSync: (...args: Parameters<typeof actual.zipSync>) => {
      instrumentedCalls.zip += 1
      return actual.zipSync(...args)
    },
  }
})

class SnapshotFakeWorker implements ProjectArchiveWorkerLike {
  static instances: SnapshotFakeWorker[] = []
  static mode: 'reply' | 'precompute' | 'deferred' | 'error' | 'silent' =
    'reply'
  static encodeBytes: Uint8Array | null = null
  terminated = 0
  encodeRequests: EncodeProjectArchiveRequest[] = []
  encodeTransfers: Array<readonly Transferable[]> = []
  pending: EncodeProjectArchiveRequest[] = []
  private listeners = new Map<string, Set<(event: never) => void>>()

  constructor(
    readonly url: URL | string,
    readonly options?: { type?: string },
  ) {
    SnapshotFakeWorker.instances.push(this)
  }

  addEventListener(
    type: 'message' | 'error',
    listener: (event: never) => void,
  ): void {
    const set = this.listeners.get(type) ?? new Set()
    set.add(listener)
    this.listeners.set(type, set)
  }

  removeEventListener(
    type: 'message' | 'error',
    listener: (event: never) => void,
  ): void {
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

  private reply(request: EncodeProjectArchiveRequest): void {
    let response: EncodeProjectArchiveResponse
    let transfer: ArrayBuffer[]
    if (SnapshotFakeWorker.encodeBytes !== null) {
      const bytes = SnapshotFakeWorker.encodeBytes.slice()
      response = {
        type: 'encode-project-archive-result',
        requestId: request.requestId,
        ok: true,
        bytes,
        encodeMs: 0,
      }
      transfer = [bytes.buffer as ArrayBuffer]
    } else {
      const built = encodeProjectArchiveMessage(request)
      response = built.response
      transfer = built.transfer
    }
    const data = structuredClone(response, {
      transfer: transfer as unknown as Transferable[],
    })
    this.emit('message', { data })
  }

  release(): boolean {
    const request = this.pending.shift()
    if (request === undefined) return false
    queueMicrotask(() => this.reply(request))
    return true
  }

  postMessage(
    message: unknown,
    transfer: readonly Transferable[] = [],
  ): void {
    const request = message as EncodeProjectArchiveRequest
    if (request?.type !== 'encode-project-archive') {
      throw new Error('unexpected non-encode request in snapshot test worker')
    }
    this.encodeRequests.push(request)
    this.encodeTransfers.push([...(transfer ?? [])])
    if (SnapshotFakeWorker.mode === 'silent') return
    if (SnapshotFakeWorker.mode === 'error') {
      queueMicrotask(() =>
        this.emit('error', { message: 'synthetic worker failure' }),
      )
      return
    }
    if (SnapshotFakeWorker.mode === 'deferred') {
      this.pending.push(request)
      return
    }
    queueMicrotask(() => this.reply(request))
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  SnapshotFakeWorker.instances = []
  SnapshotFakeWorker.mode = 'reply'
  SnapshotFakeWorker.encodeBytes = null
})

const SECRET_PATH = '/Users/fake/secret/model.lowpoly'

interface Deferred {
  promise: Promise<void>
  release: () => void
}

function deferred(): Deferred {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

/** Painted, keyed, materialed document reopened byte-for-byte by snapshots. */
function fixtureDocument(): ProjectDocument {
  const base = createSampleDocument()
  return {
    ...base,
    name: 'Save Snapshot Fixture',
    materials: [{ id: 'material-red', name: 'Red', color: [220, 30, 30, 255] }],
    clips: [
      {
        id: 'clip-wave',
        name: 'Wave',
        endFrame: 24,
        loop: false,
        tracks: [
          {
            nodeId: 'part-sign',
            keys: [
              {
                frame: 0,
                position: { x: 0, y: 1.2, z: 0.1 },
                rotation: { x: 0, y: 0, z: 0, w: 1 },
              },
              {
                frame: 24,
                position: { x: 0, y: 1.6, z: 0.1 },
                rotation: { x: 0, y: 0.5, z: 0, w: 0.8660254 },
              },
            ],
          },
        ],
      },
    ],
  }
}

function renamed(document: ProjectDocument, partId: string, name: string): ProjectDocument {
  return {
    ...document,
    parts: document.parts.map((part) =>
      part.id === partId ? { ...part, name } : part,
    ),
  }
}

/**
 * Host fake wired exactly like the desktop app: an authorized destination
 * flag, the real project lifecycle's pinned save, and the archive encoder.
 * The write can be gated, cancelled, or made to fail with a path-bearing
 * error that must never reach the MCP caller.
 */
class FakeSaveHost {
  hasDestination = true
  canceled = false
  failNextWrite = false
  gate: Deferred | null = null
  written: Uint8Array[] = []
  pins: SaveActiveProjectPin[] = []

  constructor(readonly lifecycle: ProjectLifecycle) {}

  saveActiveProject = async (
    pinned: SaveActiveProjectPin,
  ): Promise<SaveHostOutcome> => {
    this.pins.push(pinned)
    if (!this.hasDestination) {
      return { outcome: 'unsaved' }
    }
    if (this.canceled) {
      return { outcome: 'canceled' }
    }
    const outcome = await this.lifecycle.saveProject(
      async (document, context) => {
        const bytes = await encodeProjectArchiveAsync(document)
        if (this.gate !== null) {
          await this.gate.promise
        }
        // Mirror the host writers: recheck the pinned dispatch guard right
        // before starting the write so a replaced project never receives the
        // old archive bytes.
        if (!context.isCurrent()) {
          return null
        }
        if (this.failNextWrite) {
          this.failNextWrite = false
          throw new Error(`Could not write the selected file: ${SECRET_PATH}`)
        }
        this.written.push(bytes)
        return 'model.lowpoly'
      },
      { document: pinned.document, revision: pinned.revision },
    )
    switch (outcome.status) {
      case 'saved':
        return { outcome: 'saved' }
      case 'cancelled':
        return { outcome: 'canceled' }
      case 'already-pending':
        return { outcome: 'busy' }
      case 'stale':
        return { outcome: 'stale' }
      case 'failed':
        return { outcome: 'failed' }
    }
  }

  getSaveBaseline = () => ({
    savedRevision: this.lifecycle.savedRevision,
    dirty: this.lifecycle.isDirty,
  })
}

function setup(document: ProjectDocument = fixtureDocument()) {
  const session = new EditorSession(document)
  const lifecycle = new ProjectLifecycle(session)
  const host = new FakeSaveHost(lifecycle)
  const api = createLiveEditorApi({
    session,
    getProjectGeneration: () => lifecycle.generation,
    saveActiveProject: host.saveActiveProject,
    getSaveBaseline: host.getSaveBaseline,
  })
  return { session, lifecycle, host, api }
}

function editPartName(session: EditorSession, partId: string, name: string): void {
  session.apply((document) => renamed(document, partId, name))
}

function reopen(bytes: Uint8Array): ProjectDocument {
  return decodeProjectArchive(bytes)
}

function snapshotBytes(
  result: Awaited<ReturnType<ReturnType<typeof setup>['api']['snapshotProject']>>,
): Uint8Array {
  if (!result.ok) {
    throw new Error(`snapshot failed: ${result.code}`)
  }
  return Uint8Array.from(atob(result.bytes), (char) => char.charCodeAt(0))
}

describe('save_project outcomes', () => {
  it('saves clean and writes exactly the pinned document bytes', async () => {
    const { session, lifecycle, host, api } = setup()
    const pinned = session.committedDocument

    const result = await api.saveProject({ baseRevision: session.revision })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.outcome).toBe('saved')
    expect(result.savedRevision).toBe(0)
    expect(result.revision).toBe(0)
    expect(result.dirty).toBe(false)
    expect(result.generation).toContain(pinned.id)
    expect(JSON.stringify(result)).not.toContain(SECRET_PATH)
    expect(host.pins).toHaveLength(1)
    expect(host.pins[0].document).toBe(pinned)
    expect(host.written).toHaveLength(1)
    expect(reopen(host.written[0])).toEqual(reopen(encodeProjectArchive(pinned)))
    expect(lifecycle.isDirty).toBe(false)
    expect(lifecycle.savedRevision).toBe(0)
  })

  it('reports unsaved without a destination and leaves the baseline untouched', async () => {
    const { lifecycle, host, api } = setup()
    host.hasDestination = false

    const result = await api.saveProject({ baseRevision: 0 })

    expect(result).toMatchObject({ ok: true, outcome: 'unsaved', dirty: false })
    expect(host.written).toHaveLength(0)
    expect(lifecycle.savedRevision).toBe(0)
    expect(lifecycle.isSavePending).toBe(false)
  })

  it('reports unsupported-host when no save hook is configured', async () => {
    const session = new EditorSession(fixtureDocument())
    const api = createLiveEditorApi({ session })

    const result = await api.saveProject({ baseRevision: 0 })

    expect(result).toMatchObject({ ok: true, outcome: 'unsupported-host' })
    expect(session.revision).toBe(0)
  })

  it('reports canceled and keeps the previous baseline', async () => {
    const { session, lifecycle, host, api } = setup()
    editPartName(session, 'part-sign', 'Edited before cancel')
    host.canceled = true

    const result = await api.saveProject({ baseRevision: session.revision })

    expect(result).toMatchObject({ ok: true, outcome: 'canceled', dirty: true })
    if (!result.ok) return
    expect(result.savedRevision).toBe(0)
    expect(lifecycle.isDirty).toBe(true)
    expect(host.written).toHaveLength(0)
  })

  it('returns busy immediately for a concurrent save and never queues it', async () => {
    const { host, api } = setup()
    const gate = deferred()
    host.gate = gate

    const first = api.saveProject({ baseRevision: 0 })
    const second = await api.saveProject({ baseRevision: 0 })
    expect(second).toMatchObject({ ok: true, outcome: 'busy' })
    expect(host.pins).toHaveLength(1)

    gate.release()
    host.gate = null
    const firstResult = await first
    expect(firstResult).toMatchObject({ ok: true, outcome: 'saved', dirty: false })
    expect(host.written).toHaveLength(1)
  })

  it('keeps an edit committed during the write dirty at the pinned revision', async () => {
    const { session, lifecycle, host, api } = setup()
    const gate = deferred()
    host.gate = gate

    const pending = api.saveProject({ baseRevision: 0 })
    editPartName(session, 'part-sign', 'Newer edit')
    expect(session.revision).toBe(1)
    gate.release()
    host.gate = null

    const result = await pending
    expect(result).toMatchObject({
      ok: true,
      outcome: 'saved',
      savedRevision: 0,
      revision: 1,
      dirty: true,
    })
    expect(session.committedDocument.parts.find((p) => p.id === 'part-sign')?.name)
      .toBe('Newer edit')
    expect(lifecycle.isDirty).toBe(true)
    expect(lifecycle.savedRevision).toBe(0)
    expect(reopen(host.written[0]).parts.find((p) => p.id === 'part-sign')?.name)
      .toBe('Sign')
  })

  it('reports stale when the project is replaced during the write', async () => {
    const { session, lifecycle, host, api } = setup()
    const gate = deferred()
    host.gate = gate
    const replacement = createProject({
      id: 'project-replacement',
      name: 'Replacement',
      groups: [createGroup({ id: 'group-new', name: 'New group' })],
      parts: [
        createPart({
          id: 'part-new',
          name: 'Replacement part',
          parentGroupId: 'group-new',
        }),
      ],
    })

    const pending = api.saveProject({ baseRevision: 0 })
    lifecycle.replaceProject({ filename: 'replacement.lowpoly', document: replacement })
    gate.release()
    host.gate = null

    const result = await pending
    expect(result).toMatchObject({ ok: true, outcome: 'stale' })
    if (!result.ok) return
    expect(result.generation).toContain('project-replacement')
    // The replacement project's own baseline is its freshly loaded document.
    expect(lifecycle.savedDocument).toBe(replacement)
    expect(lifecycle.isDirty).toBe(false)
    expect(session.committedDocument).toBe(replacement)
  })

  it('sanitizes a failed write, keeps the baseline, and allows a retry', async () => {
    const { session, lifecycle, host, api } = setup()
    editPartName(session, 'part-sign', 'Unsaved edit')
    host.failNextWrite = true

    const failed = await api.saveProject({ baseRevision: session.revision })

    expect(failed).toMatchObject({ ok: true, outcome: 'failed', dirty: true })
    if (!failed.ok) return
    expect(failed.error ?? '').not.toContain(SECRET_PATH)
    expect(JSON.stringify(failed)).not.toContain('/Users/fake')
    expect(lifecycle.isDirty).toBe(true)
    expect(lifecycle.savedRevision).toBe(0)

    const retried = await api.saveProject({ baseRevision: session.revision })
    expect(retried).toMatchObject({ ok: true, outcome: 'saved', dirty: false })
    if (!retried.ok) return
    expect(retried.savedRevision).toBe(1)
    expect(lifecycle.isDirty).toBe(false)
  })

  it('rejects stale and invalid arguments before calling the host hook', async () => {
    const { host, api } = setup()

    await expect(api.saveProject({ baseRevision: 7 })).resolves.toMatchObject({
      ok: false,
      code: 'stale-revision',
    })
    for (const value of [
      {},
      null,
      [],
      { baseRevision: -1 },
      { baseRevision: 1.5 },
      { baseRevision: '0' },
      { baseRevision: 0, path: SECRET_PATH },
    ]) {
      await expect(api.saveProject(value)).resolves.toMatchObject({
        ok: false,
        code: 'invalid-arguments',
      })
    }
    expect(host.pins).toHaveLength(0)
  })
})

describe('snapshot_project', () => {
  it('returns a standalone archive reopening to the pinned painted document', async () => {
    const { session, api } = setup()
    const pinned = session.committedDocument

    const result = await api.snapshotProject({ baseRevision: 0 })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision).toBe(0)
    expect(result.mediaType).toBe('application/zip')
    expect(result.filename).toBe('Save Snapshot Fixture.lowpoly')
    const bytes = snapshotBytes(result)
    expect(result.byteLength).toBe(bytes.length)
    expect(JSON.stringify(result)).not.toContain(SECRET_PATH)

    const reopened = reopen(bytes)
    expect(reopened.groups).toEqual(pinned.groups)
    expect(reopened.parts).toEqual(pinned.parts)
    expect(reopened.clips).toEqual(pinned.clips)
    expect(reopened.materials).toEqual(pinned.materials)
    expect(reopened.textures.map((t) => t.id)).toEqual(pinned.textures.map((t) => t.id))
    expect(reopened.textures.map((t) => Array.from(t.pixels))).toEqual(
      pinned.textures.map((t) => Array.from(t.pixels)),
    )
  })

  it('does not change dirty state, revision, history or selection', async () => {
    const { session, lifecycle, api } = setup()
    editPartName(session, 'part-sign', 'Dirty edit')
    const revisionBefore = session.revision
    const canUndoBefore = session.canUndo
    const canRedoBefore = session.canRedo

    const result = await api.snapshotProject({ baseRevision: revisionBefore })

    expect(result.ok).toBe(true)
    expect(session.revision).toBe(revisionBefore)
    expect(session.canUndo).toBe(canUndoBefore)
    expect(session.canRedo).toBe(canRedoBefore)
    expect(lifecycle.isDirty).toBe(true)
    expect(lifecycle.savedRevision).toBe(0)
  })

  it('snapshots an unsaved new project and reflects later edits only in later snapshots', async () => {
    const session = new EditorSession(createProject({ id: 'fresh', name: 'Fresh' }))
    const api = createLiveEditorApi({ session })

    const first = await api.snapshotProject({ baseRevision: 0 })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.filename).toBe('Fresh.lowpoly')
    expect(reopen(snapshotBytes(first)).id).toBe('fresh')

    editPartName(session, 'part-sign', 'No-op on empty') // no such part: still a new snapshot source below
    const doc = fixtureDocument()
    session.replaceDocument(doc)
    editPartName(session, 'part-sign', 'After snapshot')
    const second = await api.snapshotProject({ baseRevision: session.revision })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(reopen(snapshotBytes(second)).parts.find((p) => p.id === 'part-sign')?.name)
      .toBe('After snapshot')
    expect(reopen(snapshotBytes(first)).parts.find((p) => p.id === 'part-sign'))
      .toBeUndefined()
  })

  it('rejects a stale revision and invalid arguments', async () => {
    const { api } = setup()
    await expect(api.snapshotProject({ baseRevision: 3 })).resolves.toMatchObject({
      ok: false,
      code: 'stale-revision',
    })
    await expect(api.snapshotProject({})).resolves.toMatchObject({
      ok: false,
      code: 'invalid-arguments',
    })
    await expect(api.snapshotProject({ baseRevision: 0, path: 'x' })).resolves.toMatchObject({
      ok: false,
      code: 'invalid-arguments',
    })
  })

  it('allows a snapshot consistent with its pinned revision during an in-flight save', async () => {
    const { session, host, api } = setup()
    const gate = deferred()
    host.gate = gate

    const saving = api.saveProject({ baseRevision: 0 })
    const snapshot = await api.snapshotProject({ baseRevision: 0 })
    expect(snapshot.ok).toBe(true)
    if (snapshot.ok) {
      expect(reopen(snapshotBytes(snapshot)).parts.find((p) => p.id === 'part-sign')?.name)
        .toBe('Sign')
    }
    editPartName(session, 'part-sign', 'After snapshot during save')
    gate.release()
    host.gate = null
    await expect(saving).resolves.toMatchObject({ ok: true, outcome: 'saved' })
  })
})

describe('save → edit → snapshot → edit → save demo', () => {
  it('keeps the snapshot at its own revision while the live project moves on', async () => {
    const { session, lifecycle, api } = setup()

    const saved = await api.saveProject({ baseRevision: 0 })
    expect(saved).toMatchObject({ ok: true, outcome: 'saved', dirty: false })

    editPartName(session, 'part-sign', 'First edit')
    const snapshot = await api.snapshotProject({ baseRevision: session.revision })
    expect(snapshot.ok).toBe(true)
    if (!snapshot.ok) return

    editPartName(session, 'part-sign', 'Second edit')
    expect(session.revision).toBe(2)
    expect(reopen(snapshotBytes(snapshot)).parts.find((p) => p.id === 'part-sign')?.name)
      .toBe('First edit')
    expect(session.committedDocument.parts.find((p) => p.id === 'part-sign')?.name)
      .toBe('Second edit')

    const dirtyState = await api.saveProject({ baseRevision: 1 }).catch(() => null)
    expect(dirtyState).toMatchObject({ ok: false, code: 'stale-revision' })
    expect(lifecycle.isDirty).toBe(true)
    expect(lifecycle.savedRevision).toBe(0)

    const savedAgain = await api.saveProject({ baseRevision: session.revision })
    expect(savedAgain).toMatchObject({
      ok: true,
      outcome: 'saved',
      savedRevision: 2,
      dirty: false,
    })
    expect(lifecycle.isDirty).toBe(false)
  })
})

describe('async archive worker encoding for saves and snapshots', () => {
  it('snapshots the pinned document in the worker with zero main-thread ZIP/PNG encodes', async () => {
    const { session, api } = setup()
    const pinned = session.committedDocument
    const expected = encodeProjectArchive(pinned)
    instrumentedCalls.archive = 0
    instrumentedCalls.png = 0
    instrumentedCalls.zip = 0
    vi.stubGlobal('Worker', SnapshotFakeWorker)
    SnapshotFakeWorker.mode = 'deferred'
    SnapshotFakeWorker.encodeBytes = expected

    const pending = api.snapshotProject({ baseRevision: 0 })
    const worker = SnapshotFakeWorker.instances[0]!
    expect(worker.encodeRequests).toHaveLength(1)
    const sent = worker.encodeRequests[0]!.document
    expect(sent).not.toBe(pinned)
    expect(sent.name).toBe(pinned.name)
    expect(sent.textures[0]!.pixels).not.toBe(pinned.textures[0]!.pixels)
    for (const buffer of [pinned.textures[0]!.pixels.buffer]) {
      expect(worker.encodeTransfers[0]).not.toContain(buffer)
    }

    editPartName(session, 'part-sign', 'Edited during snapshot')
    expect(session.revision).toBe(1)
    expect(worker.release()).toBe(true)
    const result = await pending

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision).toBe(0)
    expect(result.filename).toBe('Save Snapshot Fixture.lowpoly')
    expect(result.generation).toContain(pinned.id)
    expect(result.byteLength).toBe(expected.length)
    const bytes = snapshotBytes(result)
    expect(bytes).toEqual(expected)
    const reopened = reopen(bytes)
    expect(reopened.name).toBe('Save Snapshot Fixture')
    expect(reopened.parts.find((p) => p.id === 'part-sign')?.name).toBe('Sign')
    expect(session.revision).toBe(1)
    expect(instrumentedCalls).toEqual({ archive: 0, png: 0, zip: 0 })
    expect(worker.terminated).toBe(1)
  })

  it('returns the originally captured snapshot metadata when the project is replaced mid-encode', async () => {
    const { session, lifecycle, api } = setup()
    const pinned = session.committedDocument
    const expected = encodeProjectArchive(pinned)
    vi.stubGlobal('Worker', SnapshotFakeWorker)
    SnapshotFakeWorker.mode = 'deferred'
    SnapshotFakeWorker.encodeBytes = expected

    const pending = api.snapshotProject({ baseRevision: 0 })
    const worker = SnapshotFakeWorker.instances[0]!
    const replacement = createProject({ id: 'replacement-new', name: 'Replacement' })
    lifecycle.replaceProject({ filename: 'Replacement.lowpoly', document: replacement })
    expect(session.committedDocument).toBe(replacement)
    expect(worker.release()).toBe(true)
    const result = await pending

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.revision).toBe(0)
    expect(result.filename).toBe('Save Snapshot Fixture.lowpoly')
    expect(result.generation).toContain(pinned.id)
    expect(reopen(snapshotBytes(result)).id).toBe(pinned.id)
    expect(lifecycle.savedDocument).toBe(replacement)
    expect(lifecycle.isDirty).toBe(false)
    expect(worker.terminated).toBe(1)
  })

  it('saves the captured baseline off-thread while an edit committed during encoding stays dirty', async () => {
    const { session, lifecycle, host, api } = setup()
    const pinned = session.committedDocument
    const expected = encodeProjectArchive(pinned)
    instrumentedCalls.archive = 0
    instrumentedCalls.png = 0
    instrumentedCalls.zip = 0
    vi.stubGlobal('Worker', SnapshotFakeWorker)
    SnapshotFakeWorker.mode = 'deferred'
    SnapshotFakeWorker.encodeBytes = expected

    const pending = api.saveProject({ baseRevision: 0 })
    const worker = SnapshotFakeWorker.instances[0]!
    expect(worker.encodeRequests).toHaveLength(1)
    expect(worker.encodeRequests[0]!.document.name).toBe(pinned.name)
    for (const buffer of [pinned.textures[0]!.pixels.buffer]) {
      expect(worker.encodeTransfers[0]).not.toContain(buffer)
    }

    editPartName(session, 'part-sign', 'Edited during encode')
    expect(session.revision).toBe(1)
    expect(worker.release()).toBe(true)
    const result = await pending

    expect(result).toMatchObject({
      ok: true,
      outcome: 'saved',
      savedRevision: 0,
      revision: 1,
      dirty: true,
    })
    expect(lifecycle.savedRevision).toBe(0)
    expect(lifecycle.isDirty).toBe(true)
    expect(host.written).toHaveLength(1)
    expect(reopen(host.written[0]).parts.find((p) => p.id === 'part-sign')?.name)
      .toBe('Sign')
    expect(instrumentedCalls).toEqual({ archive: 0, png: 0, zip: 0 })
    expect(worker.terminated).toBe(1)
  })

  it('writes nothing and reports stale when the project is replaced during async encoding', async () => {
    const { session, lifecycle, host, api } = setup()
    const expected = encodeProjectArchive(session.committedDocument)
    vi.stubGlobal('Worker', SnapshotFakeWorker)
    SnapshotFakeWorker.mode = 'deferred'
    SnapshotFakeWorker.encodeBytes = expected

    const pending = api.saveProject({ baseRevision: 0 })
    const worker = SnapshotFakeWorker.instances[0]!
    expect(worker.encodeRequests).toHaveLength(1)
    const replacement = createProject({ id: 'replacement-new', name: 'Replacement' })
    lifecycle.replaceProject({ filename: 'Replacement.lowpoly', document: replacement })
    expect(worker.release()).toBe(true)
    const result = await pending

    expect(result).toMatchObject({ ok: true, outcome: 'stale' })
    expect(host.written).toHaveLength(0)
    expect(lifecycle.savedDocument).toBe(replacement)
    expect(lifecycle.isDirty).toBe(false)
    expect(worker.terminated).toBe(1)
  })

  it('keeps the baseline and reports failed when worker encoding fails', async () => {
    const { session, lifecycle, host, api } = setup()
    editPartName(session, 'part-sign', 'Unsaved edit')
    vi.stubGlobal('Worker', SnapshotFakeWorker)
    SnapshotFakeWorker.mode = 'error'

    const result = await api.saveProject({ baseRevision: session.revision })

    expect(result).toMatchObject({ ok: true, outcome: 'failed', dirty: true })
    if (result.ok) {
      expect(result.error).toBe('The project could not be written.')
      expect(JSON.stringify(result)).not.toContain(SECRET_PATH)
    }
    expect(lifecycle.savedRevision).toBe(0)
    expect(lifecycle.isDirty).toBe(true)
    expect(host.written).toHaveLength(0)
    expect(SnapshotFakeWorker.instances[0]!.terminated).toBe(1)
  })

  it('maps snapshot worker failure and timeout to snapshot-failed', async () => {
    const { session, api } = setup()
    vi.stubGlobal('Worker', SnapshotFakeWorker)
    SnapshotFakeWorker.mode = 'error'
    await expect(api.snapshotProject({ baseRevision: 0 })).resolves.toMatchObject({
      ok: false,
      code: 'snapshot-failed',
    })
    expect(SnapshotFakeWorker.instances[0]!.terminated).toBe(1)

    SnapshotFakeWorker.mode = 'silent'
    const timeoutApi = createLiveEditorApi({
      session,
      projectArchiveEncode: {
        workerFactory: () => {
          const worker = new SnapshotFakeWorker('test-worker', { type: 'module' })
          return worker
        },
        timeoutMs: 5,
      },
    })
    await expect(timeoutApi.snapshotProject({ baseRevision: 0 })).resolves.toMatchObject({
      ok: false,
      code: 'snapshot-failed',
    })
    expect(SnapshotFakeWorker.instances[1]!.terminated).toBe(1)
  })
})
