import { describe, expect, it } from 'vitest'
import { createProject } from './document'
import { createSampleDocument } from './document.fixtures'
import { EditorSession } from './session'
import { ProjectLifecycle } from './projectLifecycle'
import { encodeProjectArchive } from '../storage/projectArchive'
import {
  UnsavedRecoveryArchiveCache,
  UNSAVED_RECOVERY_STORAGE_KEY,
  base64ToBytes,
  bytesToBase64,
  captureUnsavedRecoveryState,
  clearUnsavedRecovery,
  loadUnsavedRecovery,
  sanitizeUnsavedRecoverySelection,
  shouldBlockUnloadWhileDirty,
  writeUnsavedRecovery,
  type UnsavedRecoveryInput,
  type UnsavedRecoverySelection,
  type UnsavedRecoveryStorage,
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
