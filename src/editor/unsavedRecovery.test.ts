import { describe, expect, it } from 'vitest'
import { createSampleDocument } from './document.fixtures'
import { EditorSession } from './session'
import { ProjectLifecycle } from './projectLifecycle'
import { encodeProjectArchive } from '../storage/projectArchive'
import {
  UNSAVED_RECOVERY_STORAGE_KEY,
  base64ToBytes,
  bytesToBase64,
  clearUnsavedRecovery,
  loadUnsavedRecovery,
  sanitizeUnsavedRecoverySelection,
  shouldBlockUnloadWhileDirty,
  writeUnsavedRecovery,
  type UnsavedRecoveryInput,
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

function translatePartX(document = createSampleDocument()) {
  const partId = document.parts[0].id
  return {
    ...document,
    parts: document.parts.map((part) =>
      part.id === partId
        ? { ...part, position: { ...part.position, x: part.position.x + 3 } }
        : part,
    ),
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
})
