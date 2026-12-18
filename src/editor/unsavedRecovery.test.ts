import { describe, expect, it } from 'vitest'
import { createProject } from './document'
import { createSampleDocument } from './document.fixtures'
import { EditorSession } from './session'
import { ProjectLifecycle } from './projectLifecycle'
import { encodeProjectArchive } from '../storage/projectArchive'
import { encodeProjectArchiveBase64Async } from '../storage/projectArchiveWorker'
import { FakeIncrementalArchiveWorker } from '../storage/projectArchiveIncremental.testSupport'
import {
  UnsavedRecoveryArchiveCache,
  UnsavedRecoveryCoordinator,
  UNSAVED_RECOVERY_STORAGE_KEY,
  base64ToBytes,
  bytesToBase64,
  captureUnsavedRecoveryState,
  clearUnsavedRecovery,
  loadUnsavedRecovery,
  sanitizeUnsavedRecoverySelection,
  shouldBlockUnloadWhileDirty,
  writeUnsavedRecovery,
  type UnsavedRecoveryAsyncEncoder,
  type UnsavedRecoveryInput,
  type UnsavedRecoverySelection,
  type UnsavedRecoveryStorage,
  type UnsavedRecoveryWriteTiming,
} from './unsavedRecovery'

function memoryStorage(): UnsavedRecoveryStorage & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  }
}

function translatePartX(document = createSampleDocument(), delta = 3) {
  const partId = document.parts[0].id
  return {
    ...document,
    parts: document.parts.map((part) =>
      part.id === partId
        ? { ...part, position: { ...part.position, x: part.position.x + delta } }
        : part,
    ),
  }
}

function recoveryHarness() {
  const savedDocument = createSampleDocument()
  const session = new EditorSession(savedDocument)
  const lifecycle = new ProjectLifecycle(session)
  const cache = new UnsavedRecoveryArchiveCache()
  const storage = memoryStorage()
  let selection: UnsavedRecoverySelection = {
    partIds: [savedDocument.parts[0].id],
    groupIds: [],
    faceIds: [savedDocument.parts[0].mesh.faces[0].id],
  }
  const persist = (savedAt?: number, maxPayloadChars?: number) => {
    const capture = captureUnsavedRecoveryState(session, lifecycle, selection)
    if (capture.status === 'editing') return null
    if (capture.status === 'clean') {
      clearUnsavedRecovery(storage, cache)
      return true
    }
    return writeUnsavedRecovery(storage, capture.input, {
      cache,
      savedAt,
      maxPayloadChars,
    })
  }
  const edit = (delta = 1): boolean =>
    session.apply((document) => translatePartX(document, delta))
  return {
    savedDocument,
    session,
    lifecycle,
    cache,
    storage,
    persist,
    edit,
    get selection() {
      return selection
    },
    set selection(next: UnsavedRecoverySelection) {
      selection = next
    },
  }
}

function dirtyInput(overrides: Partial<UnsavedRecoveryInput> = {}): UnsavedRecoveryInput {
  const savedDocument = createSampleDocument()
  return {
    document: translatePartX(savedDocument),
    savedDocument,
    revision: 4,
    generation: 2,
    lifecycleGeneration: 3,
    savedRevision: 1,
    selection: {
      partIds: [savedDocument.parts[0].id],
      groupIds: [savedDocument.groups[0].id],
      faceIds: [savedDocument.parts[0].mesh.faces[0].id],
    },
    ...overrides,
  }
}

describe('unsavedRecovery (fpi)', () => {
  it('round-trips dirty document, saved baseline, counters and selection', () => {
    const storage = memoryStorage()
    const input = dirtyInput()
    expect(writeUnsavedRecovery(storage, input, { savedAt: 1_000 })).toBe(true)

    const loaded = loadUnsavedRecovery(storage, { now: 2_000 })
    expect(loaded).not.toBeNull()
    expect(loaded?.revision).toBe(4)
    expect(loaded?.generation).toBe(2)
    expect(loaded?.lifecycleGeneration).toBe(3)
    expect(loaded?.savedRevision).toBe(1)
    expect(loaded?.selection).toEqual(input.selection)
    // Byte-identical archives prove both documents survive exactly.
    expect(encodeProjectArchive(loaded!.document)).toEqual(
      encodeProjectArchive(input.document),
    )
    expect(encodeProjectArchive(loaded!.savedDocument)).toEqual(
      encodeProjectArchive(input.savedDocument),
    )
    expect(loaded!.document).not.toBe(loaded!.savedDocument)
  })

  it('restores into a fresh session+lifecycle as dirty at the same revision', async () => {
    const storage = memoryStorage()
    const savedDocument = createSampleDocument()
    const session = new EditorSession(savedDocument)
    const lifecycle = new ProjectLifecycle(session)
    session.apply((doc) => translatePartX(doc))
    expect(lifecycle.isDirty).toBe(true)

    expect(
      writeUnsavedRecovery(storage, {
        document: session.committedDocument,
        savedDocument: lifecycle.savedDocument,
        revision: session.revision,
        generation: session.generation,
        lifecycleGeneration: lifecycle.generation,
        savedRevision: lifecycle.savedRevision,
        selection: { partIds: [savedDocument.parts[0].id], groupIds: [], faceIds: [] },
      }),
    ).toBe(true)

    // Simulate the forced reload: brand-new session/lifecycle objects.
    const loaded = loadUnsavedRecovery(storage)
    expect(loaded).not.toBeNull()
    const freshSession = new EditorSession(loaded!.document)
    freshSession.restoreRecoveredDocument(loaded!.document, {
      revision: loaded!.revision,
      generation: loaded!.generation,
    })
    const freshLifecycle = new ProjectLifecycle(freshSession)
    freshLifecycle.restoreRecoveredProject({
      savedDocument: loaded!.savedDocument,
      savedRevision: loaded!.savedRevision,
      generation: loaded!.lifecycleGeneration,
    })
    expect(freshSession.revision).toBe(session.revision)
    expect(freshSession.generation).toBe(session.generation)
    expect(freshLifecycle.generation).toBe(lifecycle.generation)
    expect(freshLifecycle.isDirty).toBe(true)
    expect(freshLifecycle.savedRevision).toBe(lifecycle.savedRevision)
    // History intentionally starts empty after recovery.
    expect(freshSession.canUndo).toBe(false)

    // A successful save advances the baseline: clean again.
    const outcome = await freshLifecycle.saveProject(async () => 'saved.lowpoly')
    expect(outcome.status).toBe('saved')
    expect(freshLifecycle.isDirty).toBe(false)
  })

  it('rejects and clears corrupt, tampered and expired snapshots', () => {
    const storage = memoryStorage()
    storage.setItem(UNSAVED_RECOVERY_STORAGE_KEY, 'not json')
    expect(loadUnsavedRecovery(storage)).toBeNull()
    expect(storage.getItem(UNSAVED_RECOVERY_STORAGE_KEY)).toBeNull()

    writeUnsavedRecovery(storage, dirtyInput(), { savedAt: 1_000 })
    const raw = storage.getItem(UNSAVED_RECOVERY_STORAGE_KEY)!
    const tampered = JSON.parse(raw) as Record<string, unknown>
    tampered.projectName = 'Other project'
    storage.setItem(UNSAVED_RECOVERY_STORAGE_KEY, JSON.stringify(tampered))
    expect(loadUnsavedRecovery(storage, { now: 2_000 })).toBeNull()
    expect(storage.getItem(UNSAVED_RECOVERY_STORAGE_KEY)).toBeNull()

    writeUnsavedRecovery(storage, dirtyInput(), { savedAt: 0 })
    expect(
      loadUnsavedRecovery(storage, { now: 8 * 24 * 60 * 60 * 1000 }),
    ).toBeNull()
    expect(storage.getItem(UNSAVED_RECOVERY_STORAGE_KEY)).toBeNull()
  })

  it('bounds payload size and never writes past the cap', () => {
    const storage = memoryStorage()
    expect(
      writeUnsavedRecovery(storage, dirtyInput(), { maxPayloadChars: 64 }),
    ).toBe(false)
    expect(storage.map.size).toBe(0)
  })

  it('clears on save/discard and sanitizes selection to existing ids', () => {
    const storage = memoryStorage()
    const input = dirtyInput()
    writeUnsavedRecovery(storage, input)
    clearUnsavedRecovery(storage)
    expect(loadUnsavedRecovery(storage)).toBeNull()

    const sanitized = sanitizeUnsavedRecoverySelection(
      {
        partIds: [input.document.parts[0].id, 'missing-part'],
        groupIds: ['missing-group'],
        faceIds: [input.document.parts[0].mesh.faces[0].id],
      },
      input.document,
    )
    expect(sanitized.partIds).toEqual([input.document.parts[0].id])
    expect(sanitized.groupIds).toEqual([])
    expect(sanitized.faceIds).toEqual([input.document.parts[0].mesh.faces[0].id])
  })

  it('blocks unload only while dirty without a persisted snapshot', () => {
    expect(shouldBlockUnloadWhileDirty(true, false)).toBe(true)
    expect(shouldBlockUnloadWhileDirty(true, true)).toBe(false)
    expect(shouldBlockUnloadWhileDirty(false, false)).toBe(false)
  })

  it('base64 codec round-trips binary bytes', () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => 255 - i)
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes)
    expect(base64ToBytes('!!!=')).toBeNull()
    expect(base64ToBytes('abc')).toBeNull()
  })

  it('reuses warmed slots across two dirty gestures and selection-only changes', () => {
    const h = recoveryHarness()
    expect(h.edit(1)).toBe(true)
    expect(h.persist(1_000)).toBe(true)
    // Cold dirty state encodes the saved baseline and the current edit.
    expect(h.cache.encodeCount).toBe(2)
    expect(h.cache.size).toBe(2)

    expect(h.edit(2)).toBe(true)
    expect(h.persist(2_000)).toBe(true)
    // Second mutation reuses the saved slot and encodes only the new current.
    expect(h.cache.encodeCount).toBe(3)
    expect(h.cache.size).toBe(2)

    const reuseBeforeSelection = h.cache.reuseCount
    h.selection = {
      partIds: [],
      groupIds: [h.savedDocument.groups[0].id],
      faceIds: [],
    }
    expect(h.persist(3_000)).toBe(true)
    // Selection-only changes rebuild metadata/payload with zero archive encodes.
    expect(h.cache.encodeCount).toBe(3)
    expect(h.cache.reuseCount).toBe(reuseBeforeSelection + 2)
    const loaded = loadUnsavedRecovery(h.storage, { now: 3_500 })
    expect(loaded).not.toBeNull()
    expect(loaded?.selection).toEqual(h.selection)
    expect(loaded?.savedAt).toBe(3_000)
    expect(loaded?.revision).toBe(h.session.revision)
    expect(loaded?.savedRevision).toBe(h.lifecycle.savedRevision)
    expect(encodeProjectArchive(loaded!.document)).toEqual(
      encodeProjectArchive(h.session.committedDocument),
    )
    expect(encodeProjectArchive(loaded!.savedDocument)).toEqual(
      encodeProjectArchive(h.lifecycle.savedDocument),
    )
  })

  it('never captures previews and records the commit revision independently', () => {
    const h = recoveryHarness()
    expect(h.edit(1)).toBe(true)
    expect(h.persist(1_000)).toBe(true)
    const beforePreview = h.storage.getItem(UNSAVED_RECOVERY_STORAGE_KEY)
    expect(beforePreview).not.toBeNull()

    h.session.begin()
    h.session.preview((document) => translatePartX(document, 9))
    expect(
      captureUnsavedRecoveryState(h.session, h.lifecycle, h.selection).status,
    ).toBe('editing')
    expect(h.persist(2_000)).toBeNull()
    expect(h.storage.getItem(UNSAVED_RECOVERY_STORAGE_KEY)).toBe(beforePreview)

    const previewed = h.session.document
    const revisionBeforeCommit = h.session.revision
    expect(h.session.commit()).toBe(true)
    // Session commit may republish the preview object under a new revision.
    expect(h.session.document).toBe(previewed)
    expect(h.session.revision).toBe(revisionBeforeCommit + 1)
    const capture = captureUnsavedRecoveryState(
      h.session,
      h.lifecycle,
      h.selection,
    )
    expect(capture.status).toBe('dirty')
    if (capture.status !== 'dirty') throw new Error('expected dirty')
    expect(capture.input.document).toBe(previewed)
    expect(capture.input.revision).toBe(revisionBeforeCommit + 1)

    expect(h.persist(3_000)).toBe(true)
    expect(h.cache.encodeCount).toBe(3)
    const loaded = loadUnsavedRecovery(h.storage, { now: 3_500 })
    expect(loaded?.revision).toBe(revisionBeforeCommit + 1)
    expect(encodeProjectArchive(loaded!.document)).toEqual(
      encodeProjectArchive(previewed),
    )
  })

  it('counts undo encodings and invalidates the cache on clean clear', () => {
    const h = recoveryHarness()
    expect(h.edit(1)).toBe(true)
    expect(h.persist(1_000)).toBe(true)
    expect(h.edit(2)).toBe(true)
    expect(h.persist(2_000)).toBe(true)
    expect(h.cache.encodeCount).toBe(3)

    expect(h.session.undo()).toBe(true)
    expect(h.persist(3_000)).toBe(true)
    // The evicted intermediate state is encoded again; the saved slot is reused.
    expect(h.cache.encodeCount).toBe(4)
    const loadedDirty = loadUnsavedRecovery(h.storage, { now: 3_500 })
    expect(encodeProjectArchive(loadedDirty!.document)).toEqual(
      encodeProjectArchive(h.session.committedDocument),
    )

    expect(h.session.undo()).toBe(true)
    expect(h.lifecycle.isDirty).toBe(false)
    expect(h.persist(4_000)).toBe(true)
    expect(h.storage.getItem(UNSAVED_RECOVERY_STORAGE_KEY)).toBeNull()
    expect(h.cache.size).toBe(0)

    expect(h.edit(3)).toBe(true)
    expect(h.persist(5_000)).toBe(true)
    // After clear invalidation both slots are cold again.
    expect(h.cache.encodeCount).toBe(6)
  })

  it('keys slots by immutable identity and generation across replacement', () => {
    const h = recoveryHarness()
    expect(h.edit(1)).toBe(true)
    expect(h.persist(1_000)).toBe(true)
    expect(h.cache.encodeCount).toBe(2)

    const outcome = h.lifecycle.newProject(() =>
      createProject({ id: 'replacement', name: 'Replacement project' }),
    )
    expect(outcome.status).toBe('replaced')
    // App replacement adapter clears recovery and invalidates the cache.
    clearUnsavedRecovery(h.storage, h.cache)
    expect(h.cache.size).toBe(0)
    expect(h.storage.getItem(UNSAVED_RECOVERY_STORAGE_KEY)).toBeNull()

    expect(
      h.session.apply((document) => ({
        ...document,
        name: 'Replacement edited',
      })),
    ).toBe(true)
    expect(h.persist(2_000)).toBe(true)
    expect(h.cache.encodeCount).toBe(4)
    const loaded = loadUnsavedRecovery(h.storage, { now: 2_500 })
    expect(loaded?.projectName).toBe('Replacement edited')
    expect(loaded?.lifecycleGeneration).toBe(h.lifecycle.generation)
    expect(encodeProjectArchive(loaded!.document)).toEqual(
      encodeProjectArchive(h.session.committedDocument),
    )

    // A generation change alone cannot hit stale entries (same objects).
    const current = createSampleDocument()
    const baseline = translatePartX(current, -2)
    const generationCache = new UnsavedRecoveryArchiveCache()
    generationCache.archivesFor(
      { document: current, generation: 0, lifecycleGeneration: 0 },
      { document: baseline, generation: 0, lifecycleGeneration: 0 },
    )
    expect(generationCache.encodeCount).toBe(2)
    generationCache.archivesFor(
      { document: current, generation: 1, lifecycleGeneration: 1 },
      { document: baseline, generation: 1, lifecycleGeneration: 1 },
    )
    expect(generationCache.encodeCount).toBe(4)
    expect(generationCache.size).toBe(2)
  })

  it('reuses the new saved archive when a save has an intervening edit', async () => {
    const h = recoveryHarness()
    expect(h.edit(1)).toBe(true)
    expect(h.persist(1_000)).toBe(true)
    expect(h.cache.encodeCount).toBe(2)

    let finishWrite!: (filename: string | null) => void
    const pendingSave = h.lifecycle.saveProject(
      () =>
        new Promise<string | null>((resolve) => {
          finishWrite = resolve
        }),
    )
    // Commit a newer edit while the save writes the captured snapshot.
    expect(h.edit(2)).toBe(true)
    finishWrite('saved.lowpoly')
    const outcome = await pendingSave
    expect(outcome.status).toBe('saved')
    if (outcome.status !== 'saved') throw new Error('expected saved')
    expect(outcome.isDirty).toBe(true)
    expect(h.lifecycle.savedDocument).not.toBe(h.session.committedDocument)

    const encodeBefore = h.cache.encodeCount
    expect(h.persist(2_000)).toBe(true)
    // Saved baseline (previous current) hits the old current slot; only the
    // intervening edit is encoded once.
    expect(h.cache.encodeCount).toBe(encodeBefore + 1)
    const loaded = loadUnsavedRecovery(h.storage, { now: 2_500 })
    expect(loaded?.savedRevision).toBe(h.lifecycle.savedRevision)
    expect(encodeProjectArchive(loaded!.savedDocument)).toEqual(
      encodeProjectArchive(h.lifecycle.savedDocument),
    )
    expect(encodeProjectArchive(loaded!.document)).toEqual(
      encodeProjectArchive(h.session.committedDocument),
    )
  })

  it('handles oversized and quota-refused payloads without breaking reuse', () => {
    let refuseWrites = true
    const map = new Map<string, string>()
    const quotaStorage: UnsavedRecoveryStorage = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        if (refuseWrites) throw new Error('QuotaExceededError')
        map.set(key, value)
      },
      removeItem: (key) => void map.delete(key),
    }
    const input = dirtyInput()
    const cache = new UnsavedRecoveryArchiveCache()
    expect(writeUnsavedRecovery(quotaStorage, input, { cache })).toBe(false)
    expect(map.size).toBe(0)
    expect(cache.encodeCount).toBe(2)

    refuseWrites = false
    expect(writeUnsavedRecovery(quotaStorage, input, { cache })).toBe(true)
    expect(cache.encodeCount).toBe(2)
    const storedRaw = quotaStorage.getItem(UNSAVED_RECOVERY_STORAGE_KEY)
    expect(storedRaw).not.toBeNull()

    // Over-cap payload refuses without overwriting the previous snapshot.
    expect(
      writeUnsavedRecovery(
        quotaStorage,
        { ...input, selection: { partIds: [], groupIds: [], faceIds: [] } },
        {
          cache,
          maxPayloadChars: 64,
          savedAt: 9_000,
        },
      ),
    ).toBe(false)
    expect(quotaStorage.getItem(UNSAVED_RECOVERY_STORAGE_KEY)).toBe(storedRaw)
    expect(cache.encodeCount).toBe(2)

    // Corrupt stored payload still rejects and clears despite a warm cache.
    quotaStorage.setItem(UNSAVED_RECOVERY_STORAGE_KEY, '{"version":1}')
    expect(loadUnsavedRecovery(quotaStorage, { cache })).toBeNull()
    expect(quotaStorage.getItem(UNSAVED_RECOVERY_STORAGE_KEY)).toBeNull()
    expect(cache.size).toBe(0)
  })
})

interface DeferredEncode {
  document: Parameters<UnsavedRecoveryAsyncEncoder>[0]
  resolve: (bytes: Uint8Array) => void
  reject: (error: unknown) => void
  canceled: number
  settled: boolean
}

function deferredEncoder() {
  const requests: DeferredEncode[] = []
  let outstanding = 0
  let maxOutstanding = 0
  const encode: UnsavedRecoveryAsyncEncoder = (document) => {
    let resolvePromise!: (bytes: Uint8Array) => void
    let rejectPromise!: (error: unknown) => void
    const promise = new Promise<Uint8Array>((resolve, reject) => {
      resolvePromise = resolve
      rejectPromise = reject
    })
    promise.catch(() => undefined)
    const entry: DeferredEncode = {
      document,
      resolve: (bytes) => {
        if (entry.settled) return
        entry.settled = true
        outstanding -= 1
        resolvePromise(bytes)
      },
      reject: (error) => {
        if (entry.settled) return
        entry.settled = true
        outstanding -= 1
        rejectPromise(error)
      },
      canceled: 0,
      settled: false,
    }
    outstanding += 1
    maxOutstanding = Math.max(maxOutstanding, outstanding)
    requests.push(entry)
    return {
      promise,
      cancel: () => {
        entry.canceled += 1
      },
    }
  }
  const release = (
    document: DeferredEncode['document'],
    bytes?: Uint8Array,
  ): DeferredEncode => {
    let entry: DeferredEncode | undefined
    for (let index = requests.length - 1; index >= 0; index -= 1) {
      const candidate = requests[index]!
      if (candidate.document === document && !candidate.settled) {
        entry = candidate
        break
      }
    }
    if (entry === undefined) {
      throw new Error('No pending fake encode for document')
    }
    entry.resolve(bytes ?? encodeProjectArchive(document))
    return entry
  }
  return {
    encode,
    requests,
    release,
    get maxOutstanding() {
      return maxOutstanding
    },
  }
}

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0))

function coordinatorHarness(options: {
  storage?: UnsavedRecoveryStorage | null
  supportsWorker?: boolean
  encode?: UnsavedRecoveryAsyncEncoder
  now?: () => number
  maxPayloadChars?: number
} = {}) {
  const savedDocument = createSampleDocument()
  const session = new EditorSession(savedDocument)
  const lifecycle = new ProjectLifecycle(session)
  const storage =
    options.storage !== undefined ? options.storage : memoryStorage()
  const cache = new UnsavedRecoveryArchiveCache()
  const fake = deferredEncoder()
  const coordinator = new UnsavedRecoveryCoordinator({
    cache,
    encode: options.encode ?? fake.encode,
    supportsWorker: options.supportsWorker ?? true,
    storage,
    ...(options.now !== undefined ? { now: options.now } : {}),
  })
  let selection: UnsavedRecoverySelection = {
    partIds: [savedDocument.parts[0].id],
    groupIds: [],
    faceIds: [savedDocument.parts[0].mesh.faces[0].id],
  }
  const capture = (
    overrides: { committedWhileEditing?: boolean } = {},
  ) => captureUnsavedRecoveryState(session, lifecycle, selection, overrides)
  const input = (): UnsavedRecoveryInput => {
    const captured = capture()
    if (captured.status !== 'dirty') {
      throw new Error(`Expected dirty capture, got ${captured.status}`)
    }
    return captured.input
  }
  const schedule = (scheduleOptions: Record<string, unknown> = {}) =>
    coordinator.schedule(input(), {
      storage: storage ?? null,
      ...scheduleOptions,
    })
  const edit = (delta = 1): boolean =>
    session.apply((document) => translatePartX(document, delta))
  const releaseRun = async (
    document: Parameters<typeof fake.release>[0],
    savedDocument: Parameters<typeof fake.release>[0],
  ) => {
    fake.release(document)
    await flushMicrotasks()
    fake.release(savedDocument)
    await flushMicrotasks()
  }
  return {
    savedDocument,
    session,
    lifecycle,
    storage,
    cache,
    fake,
    coordinator,
    capture,
    input,
    schedule,
    edit,
    releaseRun,
    get selection() {
      return selection
    },
    set selection(next: UnsavedRecoverySelection) {
      selection = next
    },
  }
}

describe('unsavedRecovery background coordinator (A6)', () => {
  it('schedules worker-backed archives with zero UI-thread canonical encodes', async () => {
    const h = coordinatorHarness()
    const storage = h.storage as ReturnType<typeof memoryStorage>
    expect(h.edit(1)).toBe(true)
    const current = h.session.committedDocument
    const pending = h.schedule()

    // One in-flight archive encode at a time (current document first).
    expect(h.fake.requests).toHaveLength(1)
    expect(h.fake.requests[0]!.document).toBe(current)
    expect(h.cache.encodeCount).toBe(0)
    expect(h.coordinator.inFlight).toBe(true)

    h.fake.release(current)
    await flushMicrotasks()
    expect(h.fake.requests).toHaveLength(2)
    expect(h.fake.requests[1]!.document).toBe(h.lifecycle.savedDocument)
    expect(h.cache.encodeCount).toBe(0)

    h.fake.release(h.lifecycle.savedDocument)
    const result = await pending
    expect(result.status).toBe('persisted')
    expect(result.persisted).toBe(true)
    expect(h.fake.maxOutstanding).toBe(1)
    expect(h.cache.encodeCount).toBe(0)
    expect(h.coordinator.asyncEncodeCount).toBe(2)
    expect(h.cache.size).toBe(2)
    expect(h.coordinator.isPersistedFor(h.input())).toBe(true)

    const loaded = loadUnsavedRecovery(storage)
    expect(loaded).not.toBeNull()
    expect(encodeProjectArchive(loaded!.document)).toEqual(
      encodeProjectArchive(current),
    )
    expect(encodeProjectArchive(loaded!.savedDocument)).toEqual(
      encodeProjectArchive(h.lifecycle.savedDocument),
    )

    // A warmed selection-only change refreshes metadata with zero encodes.
    const selectionBefore = h.selection
    h.selection = { partIds: [], groupIds: [], faceIds: [] }
    const requestsBefore = h.fake.requests.length
    const reusesBefore = h.cache.reuseCount
    const selectionResult = await h.schedule()
    expect(selectionResult.status).toBe('persisted')
    expect(h.fake.requests).toHaveLength(requestsBefore)
    expect(h.cache.encodeCount).toBe(0)
    expect(h.cache.reuseCount).toBeGreaterThanOrEqual(reusesBefore + 2)
    const reloaded = loadUnsavedRecovery(storage)
    expect(reloaded?.selection).toEqual(h.selection)
    expect(reloaded?.selection).not.toEqual(selectionBefore)
  })

  it('refreshes selection metadata during an in-flight encode without re-encoding', async () => {
    const h = coordinatorHarness()
    const storage = h.storage as ReturnType<typeof memoryStorage>
    expect(h.edit(1)).toBe(true)
    const current = h.session.committedDocument
    const first = h.schedule()
    const nextSelection: UnsavedRecoverySelection = {
      partIds: [],
      groupIds: [h.savedDocument.groups[0].id],
      faceIds: [],
    }
    h.selection = nextSelection
    const second = h.schedule()
    expect(h.fake.requests).toHaveLength(1)

    h.fake.release(current)
    await flushMicrotasks()
    h.fake.release(h.lifecycle.savedDocument)
    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(firstResult.status).toBe('persisted')
    expect(secondResult.status).toBe('persisted')
    expect(h.fake.requests).toHaveLength(2)
    expect(h.coordinator.asyncEncodeCount).toBe(2)
    expect(h.cache.encodeCount).toBe(0)
    const loaded = loadUnsavedRecovery(storage)
    expect(loaded?.selection).toEqual(nextSelection)
  })

  it('keeps one latest pending recovery and ignores superseded completions', async () => {
    const h = coordinatorHarness()
    const storage = h.storage as ReturnType<typeof memoryStorage>
    expect(h.edit(1)).toBe(true)
    const revision1 = h.input()
    const first = h.schedule()
    const current1 = revision1.document
    expect(h.fake.requests).toHaveLength(1)

    expect(h.edit(2)).toBe(true)
    const second = h.schedule()
    expect(h.coordinator.pendingCount).toBe(1)

    expect(h.edit(3)).toBe(true)
    const revision3 = h.input()
    const third = h.schedule()
    // The newer pending replaces revision 2 instead of queueing another job.
    expect(h.coordinator.pendingCount).toBe(1)
    expect(h.fake.requests).toHaveLength(1)
    const secondResult = await second
    expect(secondResult.status).toBe('stale')

    h.fake.release(current1)
    await flushMicrotasks()
    // The active run completes its saved slot before draining the pending run.
    expect(h.fake.requests).toHaveLength(2)
    expect(h.fake.requests[1]!.document).toBe(h.lifecycle.savedDocument)
    h.fake.release(h.lifecycle.savedDocument)
    await flushMicrotasks()
    expect(h.fake.requests).toHaveLength(3)
    expect(h.fake.requests[2]!.document).toBe(revision3.document)
    const firstResult = await first
    expect(firstResult.status).toBe('persisted')

    h.fake.release(revision3.document)
    await flushMicrotasks()
    const thirdResult = await third
    expect(thirdResult.status).toBe('persisted')
    expect(h.fake.maxOutstanding).toBe(1)
    expect(h.fake.requests).toHaveLength(3)
    expect(h.coordinator.asyncEncodeCount).toBe(3)
    expect(h.cache.encodeCount).toBe(0)
    const loaded = loadUnsavedRecovery(storage)
    expect(loaded?.revision).toBe(revision3.revision)
    expect(encodeProjectArchive(loaded!.document)).toEqual(
      encodeProjectArchive(revision3.document),
    )
  })

  it('old completions cannot resurrect cleared recovery or cache entries', async () => {
    const h = coordinatorHarness()
    const storage = h.storage as ReturnType<typeof memoryStorage>
    expect(h.edit(1)).toBe(true)
    const current = h.session.committedDocument
    const pending = h.schedule()
    expect(h.fake.requests).toHaveLength(1)

    h.coordinator.clear(storage)
    const cleared = await pending
    expect(cleared.status).toBe('stale')
    expect(storage.getItem(UNSAVED_RECOVERY_STORAGE_KEY)).toBeNull()
    expect(h.cache.size).toBe(0)

    // A delayed reply from the cleared worker arrives after the clear.
    h.fake.release(current)
    await flushMicrotasks()
    expect(storage.getItem(UNSAVED_RECOVERY_STORAGE_KEY)).toBeNull()
    expect(h.cache.size).toBe(0)
    expect(h.coordinator.asyncEncodeCount).toBe(0)
    expect(h.coordinator.hasPersistedState).toBe(false)
  })

  it('explicit save yields the worker and keeps newer edits recoverable', async () => {
    const h = coordinatorHarness()
    const storage = h.storage as ReturnType<typeof memoryStorage>
    expect(h.edit(1)).toBe(true)
    const captured = h.session.committedDocument
    let finishSave!: (filename: string | null) => void
    const savePromise = h.lifecycle.saveProject(
      () =>
        new Promise<string | null>((resolve) => {
          finishSave = resolve
        }),
    )
    // A newer edit commits while the save is in flight.
    expect(h.edit(2)).toBe(true)
    finishSave('saved.lowpoly')
    const outcome = await savePromise
    expect(outcome.status).toBe('saved')
    if (outcome.status !== 'saved') throw new Error('expected saved')
    expect(outcome.isDirty).toBe(true)

    // Start recovery for the newer edit, then yield it to an explicit save.
    h.coordinator.yieldToExplicitSave()
    const pending = h.schedule()
    const newer = h.session.committedDocument
    expect(h.fake.requests).toHaveLength(1)
    h.coordinator.yieldToExplicitSave()
    expect(h.fake.requests[0]!.canceled).toBe(1)
    expect((await pending).status).toBe('stale')
    expect(storage.getItem(UNSAVED_RECOVERY_STORAGE_KEY)).toBeNull()
    // Cache stays intact across yielding so the completed save's baseline is
    // reusable when recovery resumes.
    expect(h.cache.size).toBe(0)

    const resumed = h.schedule()
    const savedBaseline = h.lifecycle.savedDocument
    expect(savedBaseline).toBe(captured)
    // Both archives are uncached because the yielded run never completed;
    // the resumed run encodes the current edit and the new saved baseline.
    expect(h.fake.requests).toHaveLength(2)
    h.fake.release(newer)
    await flushMicrotasks()
    h.fake.release(savedBaseline)
    await flushMicrotasks()
    const result = await resumed
    expect(result.status).toBe('persisted')
    const loaded = loadUnsavedRecovery(storage)
    expect(loaded?.savedRevision).toBe(h.lifecycle.savedRevision)
    expect(encodeProjectArchive(loaded!.document)).toEqual(
      encodeProjectArchive(newer),
    )
    expect(encodeProjectArchive(loaded!.savedDocument)).toEqual(
      encodeProjectArchive(savedBaseline),
    )
  })

  it('never reuses an earlier persisted flag for a newer pending revision', async () => {
    const h = coordinatorHarness()
    const storage = h.storage as ReturnType<typeof memoryStorage>
    expect(h.edit(1)).toBe(true)
    const input1 = h.input()
    const first = h.schedule()
    h.fake.release(input1.document)
    await flushMicrotasks()
    h.fake.release(input1.savedDocument)
    await flushMicrotasks()
    expect((await first).status).toBe('persisted')
    expect(h.coordinator.isPersistedFor(input1)).toBe(true)

    expect(h.edit(2)).toBe(true)
    const input2 = h.input()
    const second = h.schedule()
    // A pending newer revision is not covered by the earlier success flag.
    expect(h.coordinator.isPersistedFor(input2)).toBe(false)
    const loadedBefore = loadUnsavedRecovery(storage)
    expect(loadedBefore?.revision).toBe(input1.revision)

    // Dirty unload flushes the latest committed snapshot synchronously,
    // cancels the pending async job and never lets its late reply overwrite.
    const flushed = h.coordinator.flushSync(input2, { storage })
    expect(flushed).toBe(true)
    expect((await second).status).toBe('stale')
    expect(h.coordinator.isPersistedFor(input2)).toBe(true)
    const loadedAfter = loadUnsavedRecovery(storage)
    expect(loadedAfter?.revision).toBe(input2.revision)
    h.fake.release(input2.document)
    await flushMicrotasks()
    expect(loadUnsavedRecovery(storage)?.revision).toBe(input2.revision)
  })

  it('clears on undo to baseline and never persists active previews', async () => {
    const h = coordinatorHarness()
    const storage = h.storage as ReturnType<typeof memoryStorage>
    expect(h.edit(1)).toBe(true)
    const previewInput = h.input()
    const pending = h.schedule()
    h.session.begin()
    h.session.preview((document) => translatePartX(document, 7))
    expect(h.capture().status).toBe('editing')
    const committedCapture = h.capture({ committedWhileEditing: true })
    expect(committedCapture.status).toBe('dirty')
    if (committedCapture.status !== 'dirty') throw new Error('expected dirty')
    expect(committedCapture.input.document).toBe(previewInput.document)
    expect(committedCapture.input.document).toBe(
      h.session.committedDocument,
    )
    expect(committedCapture.input.document).not.toBe(h.session.document)
    h.session.cancel()

    // Release the in-flight snapshot captured at the committed baseline.
    expect(h.fake.requests[0]!.document).toBe(previewInput.document)
    h.fake.release(previewInput.document)
    await flushMicrotasks()
    h.fake.release(previewInput.savedDocument)
    await flushMicrotasks()
    const result = await pending
    expect(result.status).toBe('persisted')
    const loaded = loadUnsavedRecovery(storage)
    expect(encodeProjectArchive(loaded!.document)).toEqual(
      encodeProjectArchive(previewInput.document),
    )

    // Undo returns to the saved snapshot: clean clears recovery and epoch.
    expect(h.session.undo()).toBe(true)
    expect(h.lifecycle.isDirty).toBe(false)
    expect(h.capture().status).toBe('clean')
    h.coordinator.clear(storage)
    expect(storage.getItem(UNSAVED_RECOVERY_STORAGE_KEY)).toBeNull()
    expect(h.cache.size).toBe(0)
    expect(h.coordinator.hasPersistedState).toBe(false)
  })

  it('ignores a late old-project completion after replacement and new work', async () => {
    const h = coordinatorHarness()
    const storage = h.storage as ReturnType<typeof memoryStorage>
    expect(h.edit(1)).toBe(true)
    const oldInput = h.input()
    const oldPending = h.schedule()
    expect(h.fake.requests[0]!.document).toBe(oldInput.document)

    const replacement = createProject({
      id: 'replacement',
      name: 'Replacement project',
    })
    const outcome = h.lifecycle.newProject(() => replacement)
    expect(outcome.status).toBe('replaced')
    h.coordinator.clear(storage)
    expect((await oldPending).status).toBe('stale')

    expect(
      h.session.apply((document) => ({
        ...document,
        name: 'Replacement edited',
      })),
    ).toBe(true)
    const newInput = h.input()
    const newPending = h.schedule()
    expect(h.fake.requests).toHaveLength(2)
    expect(h.fake.requests[1]!.document).toBe(newInput.document)
    expect(newInput.document).not.toBe(oldInput.document)

    // Late completion from the replaced project cannot affect the new one.
    h.fake.release(oldInput.document)
    await flushMicrotasks()
    h.fake.release(newInput.document)
    await flushMicrotasks()
    h.fake.release(newInput.savedDocument)
    await flushMicrotasks()
    const result = await newPending
    expect(result.status).toBe('persisted')
    expect(h.coordinator.asyncEncodeCount).toBe(2)
    const loaded = loadUnsavedRecovery(storage)
    expect(loaded?.projectName).toBe('Replacement edited')
    expect(loaded?.lifecycleGeneration).toBe(h.lifecycle.generation)
    expect(encodeProjectArchive(loaded!.document)).toEqual(
      encodeProjectArchive(h.session.committedDocument),
    )
  })

  it('handles storage refusal, oversized payloads and missing storage', async () => {
    let refuseWrites = true
    const map = new Map<string, string>()
    const refusingStorage: UnsavedRecoveryStorage = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        if (refuseWrites) throw new Error('QuotaExceededError')
        map.set(key, value)
      },
      removeItem: (key) => void map.delete(key),
    }
    const h = coordinatorHarness({ storage: refusingStorage })
    expect(h.edit(1)).toBe(true)
    const input = h.input()
    const pending = h.schedule()
    expect(h.fake.requests).toHaveLength(1)
    h.fake.release(input.document)
    await flushMicrotasks()
    h.fake.release(input.savedDocument)
    await flushMicrotasks()
    const refused = await pending
    expect(refused.status).toBe('failed')
    expect(refused.persisted).toBe(false)
    expect(refused.reason).toBe('storage-refused')
    expect(map.size).toBe(0)
    expect(h.coordinator.isPersistedFor(input)).toBe(false)
    expect(h.coordinator.storageFailureCount).toBe(1)
    expect(h.cache.size).toBe(2)

    // Once storage accepts writes, the retained slots persist metadata with
    // zero additional archive encodes.
    refuseWrites = false
    const writesBefore = h.fake.requests.length
    const recovered = await h.schedule()
    expect(recovered.status).toBe('persisted')
    expect(h.fake.requests).toHaveLength(writesBefore)
    expect(h.coordinator.storageWriteCount).toBe(1)
    expect(loadUnsavedRecovery(refusingStorage)?.revision).toBe(input.revision)

    // Over-limit payload refuses without overwriting; cached archives remain
    // reusable for the next valid schedule.
    const selectionBefore = h.selection
    h.selection = { partIds: [], groupIds: [], faceIds: [] }
    const oversized = await h.schedule({ maxPayloadChars: 64 })
    expect(oversized.status).toBe('failed')
    expect(oversized.reason).toBe('oversized')
    expect(loadUnsavedRecovery(refusingStorage)?.selection).toEqual(
      selectionBefore,
    )
    const normal = await h.schedule()
    expect(normal.status).toBe('persisted')
    expect(h.fake.requests).toHaveLength(writesBefore)
    expect(loadUnsavedRecovery(refusingStorage)?.selection).toEqual(
      h.selection,
    )

    // Missing storage fails fast without dispatching a worker encode.
    const noStorage = coordinatorHarness({ storage: null })
    expect(noStorage.edit(1)).toBe(true)
    const noStorageResult = await noStorage.schedule()
    expect(noStorageResult.status).toBe('failed')
    expect(noStorageResult.reason).toBe('storage-unavailable')
    expect(noStorage.fake.requests).toHaveLength(0)
  })

  it('accepts worker-returned base64 text without UI-thread byte conversion', async () => {
    const base64Encoder: UnsavedRecoveryAsyncEncoder = (document) => ({
      promise: Promise.resolve(
        bytesToBase64(encodeProjectArchive(document)),
      ),
      cancel: () => {},
    })
    const h = coordinatorHarness({ encode: base64Encoder })
    const storage = h.storage as ReturnType<typeof memoryStorage>
    expect(h.edit(1)).toBe(true)
    const result = await h.schedule()
    expect(result.status).toBe('persisted')
    expect(h.cache.encodeCount).toBe(0)
    expect(h.coordinator.asyncEncodeCount).toBe(2)
    expect(h.cache.size).toBe(2)
    const loaded = loadUnsavedRecovery(storage)
    expect(encodeProjectArchive(loaded!.document)).toEqual(
      encodeProjectArchive(h.session.committedDocument),
    )

    // The worker client's base64 output contract also round-trips.
    const direct = await encodeProjectArchiveBase64Async(
      createSampleDocument(),
    )
    expect(direct).toBe(
      bytesToBase64(encodeProjectArchive(createSampleDocument())),
    )
  })

  it('uses synchronous canonical fallback only for unsupported worker hosts', async () => {
    const h = coordinatorHarness({ supportsWorker: false })
    const storage = h.storage as ReturnType<typeof memoryStorage>
    expect(h.edit(1)).toBe(true)
    const result = await h.schedule()
    expect(result.status).toBe('persisted')
    expect(result.persisted).toBe(true)
    expect(result.encodes).toBe(2)
    expect(h.fake.requests).toHaveLength(0)
    expect(h.cache.encodeCount).toBe(2)
    expect(h.coordinator.asyncEncodeCount).toBe(0)
    const loaded = loadUnsavedRecovery(storage)
    expect(loaded?.revision).toBe(h.session.revision)
    expect(loaded?.savedRevision).toBe(h.lifecycle.savedRevision)
  })

  it('reuses default incremental worker texture entries across background saves and resets on clear', async () => {
    const savedDocument = createSampleDocument()
    const session = new EditorSession(savedDocument)
    const lifecycle = new ProjectLifecycle(session)
    const storage = memoryStorage()
    const workers: FakeIncrementalArchiveWorker[] = []
    const coordinator = new UnsavedRecoveryCoordinator({
      cache: new UnsavedRecoveryArchiveCache(),
      workerFactory: () => {
        const worker = new FakeIncrementalArchiveWorker()
        workers.push(worker)
        return worker
      },
    })
    const timings: UnsavedRecoveryWriteTiming[] = []
    coordinator.setListeners({
      onTiming: (timing) => timings.push({ ...timing }),
    })
    const selection: UnsavedRecoverySelection = {
      partIds: [],
      groupIds: [],
      faceIds: [],
    }
    const schedule = async () => {
      const capture = captureUnsavedRecoveryState(
        session,
        lifecycle,
        selection,
      )
      if (capture.status !== 'dirty') {
        throw new Error(`expected dirty capture, got ${capture.status}`)
      }
      return coordinator.schedule(capture.input, { storage })
    }

    expect(session.apply((doc) => translatePartX(doc, 1))).toBe(true)
    const first = await schedule()
    expect(first.status).toBe('persisted')
    expect(coordinator.asyncEncodeCount).toBe(2)
    expect(workers).toHaveLength(1)
    const worker = workers[0]!
    expect(worker.requests).toHaveLength(2)
    // Seed request sends the texture buffer; the saved baseline encode in the
    // same run reuses it with no buffer transfer and no extra PNG encode.
    expect(worker.transfers[0]).toHaveLength(1)
    expect(worker.transfers[1]).toEqual([])
    const seedTiming = timings.at(-1)!
    expect(seedTiming.pngEncodes).toBe(1)
    expect(seedTiming.reusedEntries).toBe(1)
    expect(seedTiming.cacheBudgetBytes).toBe(8 * 1024 * 1024)
    expect(seedTiming.retainedBytes).toBeGreaterThan(0)
    expect(seedTiming.reseeded).toBeUndefined()

    session.apply((doc) => ({ ...doc, name: 'Warm renamed recovery' }))
    const warm = await schedule()
    expect(warm.status).toBe('persisted')
    expect(coordinator.asyncEncodeCount).toBe(3)
    expect(workers).toHaveLength(1)
    expect(worker.requests).toHaveLength(3)
    expect(worker.transfers[2]).toEqual([])
    for (const reference of worker.requests[2]!.textures) {
      expect(reference.color.bytes).toBeUndefined()
      if (reference.normal !== undefined) {
        expect(reference.normal.bytes).toBeUndefined()
      }
    }
    const warmTiming = timings.at(-1)!
    expect(warmTiming.pngEncodes).toBe(0)
    expect(warmTiming.reusedEntries).toBe(1)
    const loadedWarm = loadUnsavedRecovery(storage)
    expect(loadedWarm).not.toBeNull()
    expect(encodeProjectArchive(loadedWarm!.document)).toEqual(
      encodeProjectArchive(session.committedDocument),
    )
    expect(encodeProjectArchive(loadedWarm!.savedDocument)).toEqual(
      encodeProjectArchive(lifecycle.savedDocument),
    )

    // Clear resets tokens and terminates the persistent worker.
    coordinator.clear(storage)
    expect(worker.terminated).toBe(1)
    expect(coordinator.cache.size).toBe(0)
    expect(session.apply((doc) => translatePartX(doc, 1))).toBe(true)
    const restarted = await schedule()
    expect(restarted.status).toBe('persisted')
    expect(workers).toHaveLength(2)
    expect(workers[1]!.requests).toHaveLength(2)
    expect(workers[1]!.transfers[0]).toHaveLength(1)
    expect(workers[1]!.transfers[1]).toEqual([])
    expect(timings.at(-1)!.pngEncodes).toBe(1)
    const loadedRestart = loadUnsavedRecovery(storage)
    expect(encodeProjectArchive(loadedRestart!.document)).toEqual(
      encodeProjectArchive(session.committedDocument),
    )
  })

  it('reseed default incremental worker cache loss and preserves A6 fallback semantics', async () => {
    const savedDocument = createSampleDocument()
    const session = new EditorSession(savedDocument)
    const lifecycle = new ProjectLifecycle(session)
    const storage = memoryStorage()
    const workers: FakeIncrementalArchiveWorker[] = []
    const coordinator = new UnsavedRecoveryCoordinator({
      cache: new UnsavedRecoveryArchiveCache(),
      workerFactory: () => {
        const worker = new FakeIncrementalArchiveWorker()
        workers.push(worker)
        return worker
      },
      cacheBudgetBytes: 1024 * 1024,
    })
    const timings: UnsavedRecoveryWriteTiming[] = []
    coordinator.setListeners({
      onTiming: (timing) => timings.push({ ...timing }),
    })
    const selection: UnsavedRecoverySelection = {
      partIds: [],
      groupIds: [],
      faceIds: [],
    }
    const schedule = async () => {
      const capture = captureUnsavedRecoveryState(
        session,
        lifecycle,
        selection,
      )
      if (capture.status !== 'dirty') {
        throw new Error(`expected dirty capture, got ${capture.status}`)
      }
      return coordinator.schedule(capture.input, { storage })
    }

    expect(session.apply((doc) => translatePartX(doc, 1))).toBe(true)
    expect((await schedule()).status).toBe('persisted')
    const worker = workers[0]!
    expect(timings.at(-1)!.cacheBudgetBytes).toBe(1024 * 1024)

    // Explicit-save yield keeps tokens; worker cache loss triggers a reseed.
    coordinator.yieldToExplicitSave()
    worker.loseCache()
    session.apply((doc) => ({ ...doc, name: 'After worker loss' }))
    const afterLoss = await schedule()
    expect(afterLoss.status).toBe('persisted')
    expect(afterLoss.encodes).toBe(1)
    const workerRequests = worker.requests.length
    expect(workerRequests).toBeGreaterThanOrEqual(4)
    const lastRequest = worker.requests[workerRequests - 1]!
    expect(
      lastRequest.textures.every(
        (texture) => texture.color.bytes instanceof Uint8Array,
      ),
    ).toBe(true)
    expect(timings.at(-1)!.reseeded).toBe(true)
    expect(timings.at(-1)!.pngEncodes).toBe(1)
    const loaded = loadUnsavedRecovery(storage)
    expect(encodeProjectArchive(loaded!.document)).toEqual(
      encodeProjectArchive(session.committedDocument),
    )

    // Unsupported worker host (Node, no factory) uses A5 canonical fallback.
    const fallbackStorage = memoryStorage()
    const fallbackCoordinator = new UnsavedRecoveryCoordinator({
      cache: new UnsavedRecoveryArchiveCache(),
      supportsWorker: true,
      storage: fallbackStorage,
    })
    const fallbackSession = new EditorSession(createSampleDocument())
    const fallbackLifecycle = new ProjectLifecycle(fallbackSession)
    let fallbackTiming: UnsavedRecoveryWriteTiming | null = null
    fallbackCoordinator.setListeners({
      onTiming: (timing) => {
        fallbackTiming = { ...timing }
      },
    })
    expect(fallbackSession.apply((doc) => translatePartX(doc, 2))).toBe(true)
    const capture = captureUnsavedRecoveryState(
      fallbackSession,
      fallbackLifecycle,
      { partIds: [], groupIds: [], faceIds: [] },
    )
    if (capture.status !== 'dirty') throw new Error('expected dirty')
    const fallbackResult = await fallbackCoordinator.schedule(capture.input)
    expect(fallbackResult.status).toBe('persisted')
    expect(fallbackCoordinator.asyncEncodeCount).toBe(2)
    expect(fallbackTiming!.incrementalFallback).toBe(true)
    const fallbackLoaded = loadUnsavedRecovery(fallbackStorage)
    expect(encodeProjectArchive(fallbackLoaded!.document)).toEqual(
      encodeProjectArchive(fallbackSession.committedDocument),
    )
  })

  it('measures dispatch, encode and storage separately', async () => {
    let clock = 0
    const now = () => clock
    const map = new Map<string, string>()
    const slowStorage: UnsavedRecoveryStorage = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        clock += 3
        map.set(key, value)
      },
      removeItem: (key) => void map.delete(key),
    }
    const pending: Array<() => void> = []
    const encode: UnsavedRecoveryAsyncEncoder = (document) => {
      clock += 5
      return {
        promise: new Promise<Uint8Array>((resolve) => {
          pending.push(() => {
            clock += 20
            resolve(encodeProjectArchive(document))
          })
        }),
        cancel: () => {},
      }
    }
    const h = coordinatorHarness({
      storage: slowStorage,
      encode,
      now,
    })
    const timings: UnsavedRecoveryWriteTiming[] = []
    h.coordinator.setListeners({
      onTiming: (timing) => timings.push(timing),
    })
    expect(h.edit(1)).toBe(true)
    const input = h.input()
    const promise = h.schedule()
    expect(pending).toHaveLength(1)
    pending.shift()!()
    await flushMicrotasks()
    expect(pending).toHaveLength(1)
    pending.shift()!()
    await flushMicrotasks()
    const result = await promise
    expect(result.status).toBe('persisted')
    const timing = timings.at(-1)!
    expect(timing.encodes).toBe(2)
    expect(timing.dispatchMs).toBe(10)
    expect(timing.encodeMs).toBe(40)
    expect(timing.storageMs).toBe(3)
    expect(timing.totalMs).toBeGreaterThanOrEqual(
      timing.dispatchMs + timing.encodeMs + timing.storageMs,
    )
    expect(loadUnsavedRecovery(slowStorage)?.revision).toBe(input.revision)
  })
})
