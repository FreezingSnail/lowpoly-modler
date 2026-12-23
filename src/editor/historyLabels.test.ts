import { describe, expect, it } from 'vitest'
import { createSampleDocument } from './document.fixtures'
import type { ProjectDocument } from './document'
import {
  DEFAULT_HISTORY_LABEL,
  EditorSession,
  MAX_HISTORY_LABEL_LENGTH,
  sanitizeHistoryLabel,
} from './session'
import {
  UnsavedRecoveryCoordinator,
  describeRecoveryHealth,
  type UnsavedRecoveryInput,
  type UnsavedRecoveryStorage,
} from './unsavedRecovery'

function rename(document: ProjectDocument, suffix: string): ProjectDocument {
  return { ...document, name: `${document.name}${suffix}` }
}

function labeledSession() {
  const session = new EditorSession(createSampleDocument())
  session.apply((d) => rename(d, ' A'), 'Move ring')
  session.apply((d) => rename(d, ' B'), 'Paint wall')
  return session
}

describe('X13 named history labels', () => {
  it('shows labeled ops in order; undo moves position, redo restores it', () => {
    const session = labeledSession()
    expect(session.listHistoryEntries()).toEqual([
      { label: 'Move ring', position: 'applied' },
      { label: 'Paint wall', position: 'applied' },
    ])
    expect(session.historyPosition).toBe(2)

    expect(session.undo()).toBe(true)
    expect(session.historyPosition).toBe(1)
    expect(session.listHistoryEntries()).toEqual([
      { label: 'Move ring', position: 'applied' },
      { label: 'Paint wall', position: 'future' },
    ])

    expect(session.redo()).toBe(true)
    expect(session.historyPosition).toBe(2)
    expect(session.listHistoryEntries().map((e) => e.label)).toEqual([
      'Move ring',
      'Paint wall',
    ])
    expect(session.listHistoryEntries().every((e) => e.position === 'applied')).toBe(true)
  })

  it('branching after undo drops redo labels and puts the new label at the tip', () => {
    const session = labeledSession()
    session.undo()
    expect(session.apply((d) => rename(d, ' C'), 'Branch edit')).toBe(true)
    expect(session.listHistoryEntries()).toEqual([
      { label: 'Move ring', position: 'applied' },
      { label: 'Branch edit', position: 'applied' },
    ])
    expect(session.canRedo).toBe(false)
    expect(session.redo()).toBe(false)
  })

  it('no-op, failed and cancelled actions add no label or entry', () => {
    const session = labeledSession()
    expect(session.apply((d) => d, 'No-op edit')).toBe(false)
    expect(() =>
      session.apply(() => {
        throw new Error('boom')
      }, 'Failed edit'),
    ).toThrow('boom')
    session.begin('Dragging')
    session.preview((d) => rename(d, ' X'))
    expect(session.cancel()).toBe(true)
    expect(session.listHistoryEntries().map((e) => e.label)).toEqual([
      'Move ring',
      'Paint wall',
    ])
    expect(session.undoDepth).toBe(2)
  })

  it('an armed label is consumed by a no-op attempt, not leaked to the next edit', () => {
    const session = new EditorSession(createSampleDocument())
    session.labelNextEdit('Armed but wasted')
    expect(session.apply((d) => d)).toBe(false)
    session.apply((d) => rename(d, ' A'))
    expect(session.listHistoryEntries().map((e) => e.label)).toEqual([
      DEFAULT_HISTORY_LABEL,
    ])
  })

  it('gesture commit carries the begin label as one entry', () => {
    const session = new EditorSession(createSampleDocument())
    session.begin('Drag part')
    session.preview((d) => rename(d, ' G'))
    expect(session.commit()).toBe(true)
    expect(session.listHistoryEntries().map((e) => e.label)).toEqual(['Drag part'])
  })

  it('checkpoint restore is a labeled undoable edit', () => {
    const session = new EditorSession(createSampleDocument())
    const checkpoint = session.createCheckpoint('Before detail')
    session.apply((d) => rename(d, ' A'), 'Move ring')
    const restored = session.restoreCheckpoint(checkpoint.id, session.revision)
    expect(restored.applied).toBe(true)
    expect(session.listHistoryEntries().map((e) => e.label)).toEqual([
      'Move ring',
      'Restore checkpoint Before detail',
    ])
  })

  it('replacement and recovery restore clear stale labels', () => {
    const session = labeledSession()
    session.replaceDocument(createSampleDocument())
    expect(session.listHistoryEntries()).toEqual([])
    session.apply((d) => rename(d, ' A'), 'Move ring')
    session.restoreRecoveredDocument(createSampleDocument(), {
      revision: 7,
      generation: 3,
    })
    expect(session.listHistoryEntries()).toEqual([])
    expect(session.historyPosition).toBe(0)
  })

  it('multi-level futures keep chronological redo order [B, C]', () => {
    const session = new EditorSession(createSampleDocument())
    session.apply((d) => rename(d, ' A'), 'A')
    session.apply((d) => rename(d, ' B'), 'B')
    session.apply((d) => rename(d, ' C'), 'C')
    session.undo()
    session.undo()
    expect(session.listHistoryEntries()).toEqual([
      { label: 'A', position: 'applied' },
      { label: 'B', position: 'future' },
      { label: 'C', position: 'future' },
    ])
    expect(session.historyPosition).toBe(1)
    session.redo()
    expect(session.listHistoryEntries()).toEqual([
      { label: 'A', position: 'applied' },
      { label: 'B', position: 'applied' },
      { label: 'C', position: 'future' },
    ])
  })

  it('armed label is consumed on apply-throw and on a no-op commit', () => {
    const session = new EditorSession(createSampleDocument())
    session.labelNextEdit('Armed before throw')
    expect(() =>
      session.apply(() => {
        throw new Error('boom')
      }),
    ).toThrow('boom')
    session.apply((d) => rename(d, ' A'))
    expect(session.listHistoryEntries().map((e) => e.label)).toEqual([
      DEFAULT_HISTORY_LABEL,
    ])

    session.labelNextEdit('Armed before no-op commit')
    session.begin()
    expect(session.commit()).toBe(false)
    session.apply((d) => rename(d, ' B'))
    expect(session.listHistoryEntries().map((e) => e.label)).toEqual([
      DEFAULT_HISTORY_LABEL,
      DEFAULT_HISTORY_LABEL,
    ])
  })

  it('emoji labels truncate by code point without splitting surrogates', () => {
    const label = sanitizeHistoryLabel('🚀'.repeat(100))
    expect([...label]).toHaveLength(MAX_HISTORY_LABEL_LENGTH)
    expect(label).toBe('🚀'.repeat(MAX_HISTORY_LABEL_LENGTH))
  })

  describe('replaceHistoryTip labels (F4/F6)', () => {
    function tippedSession() {
      const session = new EditorSession(createSampleDocument())
      const baseName = session.document.name
      session.apply((d) => rename(d, ' A'), 'Original tip')
      return { session, baseName }
    }

    it('explicit label overwrites the tip label; undo returns to baseline', () => {
      const { session, baseName } = tippedSession()
      const proof = session.captureHistoryTip()
      const result = session.replaceHistoryTip(
        proof,
        (d) => rename(d, ' B'),
        'Adjusted tip',
      )
      expect(result.replaced).toBe(true)
      expect(session.document.name).toBe(`${baseName} B`)
      expect(session.listHistoryEntries().map((e) => e.label)).toEqual(['Adjusted tip'])
      expect(session.undo()).toBe(true)
      expect(session.document.name).toBe(baseName)
      expect(session.listHistoryEntries()).toEqual([
        { label: 'Adjusted tip', position: 'future' },
      ])
    })

    it('without a label the original tip label is preserved', () => {
      const { session } = tippedSession()
      const result = session.replaceHistoryTip(
        session.captureHistoryTip(),
        (d) => rename(d, ' B'),
      )
      expect(result.replaced).toBe(true)
      expect(session.listHistoryEntries().map((e) => e.label)).toEqual(['Original tip'])
    })

    it('armed label applies when no explicit label, and is consumed', () => {
      const { session } = tippedSession()
      session.labelNextEdit('Armed tip')
      const result = session.replaceHistoryTip(
        session.captureHistoryTip(),
        (d) => rename(d, ' B'),
      )
      expect(result.replaced).toBe(true)
      expect(session.listHistoryEntries().map((e) => e.label)).toEqual(['Armed tip'])
      session.apply((d) => rename(d, ' C'))
      expect(session.listHistoryEntries().map((e) => e.label)).toEqual([
        'Armed tip',
        DEFAULT_HISTORY_LABEL,
      ])
    })

    it('explicit label wins over an armed label', () => {
      const { session } = tippedSession()
      session.labelNextEdit('Armed tip')
      session.replaceHistoryTip(
        session.captureHistoryTip(),
        (d) => rename(d, ' B'),
        'Explicit tip',
      )
      expect(session.listHistoryEntries().map((e) => e.label)).toEqual(['Explicit tip'])
    })

    it('refused replacement relabels nothing but still consumes the armed label', () => {
      const { session } = tippedSession()
      const staleProof = session.captureHistoryTip()
      session.apply((d) => rename(d, ' C'), 'Later edit')
      session.labelNextEdit('Armed tip')
      const refused = session.replaceHistoryTip(
        staleProof,
        (d) => rename(d, ' B'),
        'Should not stick',
      )
      expect(refused.replaced).toBe(false)
      expect(session.listHistoryEntries().map((e) => e.label)).toEqual([
        'Original tip',
        'Later edit',
      ])
      session.apply((d) => rename(d, ' D'))
      expect(session.listHistoryEntries().map((e) => e.label)).toEqual([
        'Original tip',
        'Later edit',
        DEFAULT_HISTORY_LABEL,
      ])
    })
  })

  it('oversize and control-character labels are sanitized to one bounded line', () => {
    expect(sanitizeHistoryLabel('x'.repeat(200))).toHaveLength(MAX_HISTORY_LABEL_LENGTH)
    expect(sanitizeHistoryLabel('a\nb\tc\u0000d')).toBe('a b c d')
    expect(sanitizeHistoryLabel('   ')).toBe(DEFAULT_HISTORY_LABEL)
    expect(sanitizeHistoryLabel(undefined)).toBe(DEFAULT_HISTORY_LABEL)
    const session = new EditorSession(createSampleDocument())
    session.apply((d) => rename(d, ' A'), 'y'.repeat(200))
    const label = session.listHistoryEntries()[0].label
    expect([...label].length).toBeLessThanOrEqual(MAX_HISTORY_LABEL_LENGTH)
    expect(label).not.toContain('\n')
  })
})

describe('X13 recovery health', () => {
  const base = {
    hasPersistedState: false,
    pendingCount: 0,
    inFlight: false,
    storageFailureCount: 0,
  }

  it('distinguishes clean save from unsaved-but-recovered', () => {
    expect(describeRecoveryHealth({ ...base, isDirty: false })).toEqual({
      state: 'clean',
      label: 'Saved · no recovery snapshot needed',
    })
    const current = describeRecoveryHealth({
      ...base,
      isDirty: true,
      hasPersistedState: true,
      lastPersistedAt: 1_700_000_000_000,
    })
    expect(current.state).toBe('current')
    expect(current.label).toContain('Recovery current')
    expect(current.label).toContain('recovery saved 2023-11-14T22:13:20.000Z')
    expect(current.label).toContain('unsaved')
    expect(current.label.startsWith('Saved')).toBe(false)
  })

  it('reports pending writes as pending, never saved', () => {
    expect(
      describeRecoveryHealth({ ...base, isDirty: true, pendingCount: 1 }).state,
    ).toBe('pending')
    expect(
      describeRecoveryHealth({ ...base, isDirty: true, inFlight: true }).label,
    ).toBe('Recovery pending…')
    // Dirty with nothing persisted yet (debounce window) is also pending.
    expect(describeRecoveryHealth({ ...base, isDirty: true }).state).toBe('pending')
  })

  it('reports unavailable storage honestly without throwing', () => {
    expect(
      describeRecoveryHealth({
        ...base,
        isDirty: true,
        storageAvailable: false,
      }),
    ).toEqual({ state: 'unavailable', label: 'Recovery unavailable (storage)' })
    expect(
      describeRecoveryHealth({ ...base, isDirty: true, storageFailureCount: 2 }).state,
    ).toBe('unavailable')
  })

  it('reads real coordinator state: markPersisted is current, refused storage is unavailable', () => {
    const savedDocument = createSampleDocument()
    const input: UnsavedRecoveryInput = {
      document: rename(savedDocument, ' dirty'),
      savedDocument,
      revision: 4,
      generation: 2,
      lifecycleGeneration: 3,
      savedRevision: 1,
      selection: { partIds: [], groupIds: [], faceIds: [] },
    }
    const coordinator = new UnsavedRecoveryCoordinator({
      supportsWorker: false,
      timestamp: () => 1_700_000_000_000,
    })
    coordinator.markPersisted(input)
    const health = describeRecoveryHealth({
      isDirty: true,
      hasPersistedState: coordinator.hasPersistedState,
      pendingCount: coordinator.pendingCount,
      inFlight: coordinator.inFlight,
      storageFailureCount: coordinator.storageFailureCount,
      lastPersistedAt: coordinator.lastPersistedAt,
    })
    expect(health.state).toBe('current')
    expect(health.label).toContain('recovery saved 2023-11-14T22:13:20.000Z')

    const refusing: UnsavedRecoveryStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota')
      },
      removeItem: () => {},
    }
    const failed = new UnsavedRecoveryCoordinator({
      supportsWorker: false,
      storage: refusing,
    })
    expect(failed.flushSync(input)).toBe(false)
    expect(failed.storageFailureCount).toBeGreaterThan(0)
    expect(
      describeRecoveryHealth({
        isDirty: true,
        hasPersistedState: failed.hasPersistedState,
        pendingCount: failed.pendingCount,
        inFlight: failed.inFlight,
        storageFailureCount: failed.storageFailureCount,
        storageAvailable: true,
      }).state,
    ).toBe('unavailable')
  })

  it('F3 pin: dirty + pending wins over unavailable storage (transient)', () => {
    expect(
      describeRecoveryHealth({
        ...base,
        isDirty: true,
        pendingCount: 1,
        storageAvailable: false,
      }).state,
    ).toBe('pending')
    expect(
      describeRecoveryHealth({
        ...base,
        isDirty: true,
        inFlight: true,
        storageAvailable: false,
        lastFailureAt: 5_000,
        lastPersistedAt: 1_000,
      }).state,
    ).toBe('pending')
  })

  it('F1: latest settled failure hides an older persisted snapshot; later success restores current', () => {
    let now = 1_700_000_000_000
    let failing = false
    const store = new Map<string, string>()
    const switchable: UnsavedRecoveryStorage = {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => {
        if (failing) throw new Error('quota')
        store.set(key, value)
      },
      removeItem: (key) => {
        store.delete(key)
      },
    }
    const coordinator = new UnsavedRecoveryCoordinator({
      supportsWorker: false,
      storage: switchable,
      timestamp: () => now,
    })
    const savedDocument = createSampleDocument()
    const inputAt = (suffix: string, revision: number): UnsavedRecoveryInput => ({
      document: rename(savedDocument, suffix),
      savedDocument,
      revision,
      generation: 2,
      lifecycleGeneration: 3,
      savedRevision: 1,
      selection: { partIds: [], groupIds: [], faceIds: [] },
    })
    const healthOf = () =>
      describeRecoveryHealth({
        isDirty: true,
        hasPersistedState: coordinator.hasPersistedState,
        pendingCount: coordinator.pendingCount,
        inFlight: coordinator.inFlight,
        storageFailureCount: coordinator.storageFailureCount,
        lastPersistedAt: coordinator.lastPersistedAt,
        lastFailureAt: coordinator.lastFailureAt,
      })

    // v1 persists OK → current.
    expect(coordinator.flushSync(inputAt(' v1', 1))).toBe(true)
    expect(healthOf().state).toBe('current')
    expect(healthOf().label).toContain('recovery saved 2023-11-14T22:13:20.000Z')

    // Next write fails (storage now refusing) → unavailable, NOT current,
    // even though the older persisted snapshot still exists.
    now = 1_700_000_060_000
    failing = true
    expect(coordinator.flushSync(inputAt(' v2', 2))).toBe(false)
    expect(coordinator.hasPersistedState).toBe(true)
    expect(coordinator.lastFailureAt).toBe(now)
    expect(healthOf().state).toBe('unavailable')

    // A later success → current again with the new timestamp.
    now = 1_700_000_120_000
    failing = false
    expect(coordinator.flushSync(inputAt(' v3', 3))).toBe(true)
    const recovered = healthOf()
    expect(recovered.state).toBe('current')
    expect(recovered.label).toContain('recovery saved 2023-11-14T22:15:20.000Z')

    // clear() resets both outcome stamps.
    coordinator.clear(switchable)
    expect(coordinator.lastPersistedAt).toBeNull()
    expect(coordinator.lastFailureAt).toBeNull()
  })

  it('F1: encode-failure finish settles as unavailable, not stuck pending', async () => {
    const savedDocument = createSampleDocument()
    const input: UnsavedRecoveryInput = {
      document: rename(savedDocument, ' dirty'),
      savedDocument,
      revision: 4,
      generation: 2,
      lifecycleGeneration: 3,
      savedRevision: 1,
      selection: { partIds: [], groupIds: [], faceIds: [] },
    }
    const store = new Map<string, string>()
    const storage: UnsavedRecoveryStorage = {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => {
        store.set(key, value)
      },
      removeItem: (key) => {
        store.delete(key)
      },
    }
    const coordinator = new UnsavedRecoveryCoordinator({
      storage,
      timestamp: () => 1_700_000_000_000,
      encode: () => ({
        promise: Promise.reject(new Error('encode boom')),
        cancel: () => {},
      }),
    })
    const result = await coordinator.schedule(input)
    expect(result.status).toBe('failed')
    expect(result.reason).toBe('encode-failed')
    expect(coordinator.inFlight).toBe(false)
    expect(coordinator.pendingCount).toBe(0)
    expect(coordinator.storageFailureCount).toBe(1)
    expect(coordinator.lastFailureAt).toBe(1_700_000_000_000)
    expect(
      describeRecoveryHealth({
        isDirty: true,
        hasPersistedState: coordinator.hasPersistedState,
        pendingCount: coordinator.pendingCount,
        inFlight: coordinator.inFlight,
        storageFailureCount: coordinator.storageFailureCount,
        lastPersistedAt: coordinator.lastPersistedAt,
        lastFailureAt: coordinator.lastFailureAt,
      }).state,
    ).toBe('unavailable')
  })

  it('X13 nested: inner labeled scope wins, outer armed label survives and applies next', () => {
    const session = new EditorSession(createSampleDocument())
    session.labelNextEdit('Outer action')
    session.withHistoryLabel('Inner action', () => {
      session.apply((d) => rename(d, ' I'))
    })
    session.apply((d) => rename(d, ' O'))
    expect(session.listHistoryEntries().map((e) => e.label)).toEqual([
      'Inner action',
      'Outer action',
    ])
  })

  it('X13 nested: unlabeled inner scope shields the outer label (inner edits default)', () => {
    const session = new EditorSession(createSampleDocument())
    session.labelNextEdit('Outer action')
    session.withHistoryLabel(undefined, () => {
      session.apply((d) => rename(d, ' I'))
    })
    session.apply((d) => rename(d, ' O'))
    expect(session.listHistoryEntries().map((e) => e.label)).toEqual([
      DEFAULT_HISTORY_LABEL,
      'Outer action',
    ])
  })

  it('X13 nested: no-op, throw and never-attempted inner scopes discard inner label, keep outer', () => {
    const session = new EditorSession(createSampleDocument())
    session.labelNextEdit('Outer action')
    session.withHistoryLabel('Inner no-op', () => {
      expect(session.apply((d) => d)).toBe(false)
    })
    expect(() =>
      session.withHistoryLabel('Inner throw', () => {
        session.apply(() => {
          throw new Error('boom')
        })
      }),
    ).toThrow('boom')
    session.withHistoryLabel('Inner never', () => undefined)
    session.apply((d) => rename(d, ' O'))
    expect(session.listHistoryEntries().map((e) => e.label)).toEqual([
      'Outer action',
    ])
  })

  it('X13 nested: three levels restore in order; consumed scope labels do not leak to siblings', () => {
    const session = new EditorSession(createSampleDocument())
    session.labelNextEdit('Level 0')
    session.withHistoryLabel('Level 1', () => {
      session.apply((d) => rename(d, ' A'))
      session.withHistoryLabel('Level 2', () => {
        session.apply((d) => rename(d, ' B'))
      })
      // Level 1 already consumed by A: sibling edit is default, not Level 1/2.
      session.apply((d) => rename(d, ' C'))
    })
    session.apply((d) => rename(d, ' D'))
    expect(session.listHistoryEntries().map((e) => e.label)).toEqual([
      'Level 1',
      'Level 2',
      DEFAULT_HISTORY_LABEL,
      'Level 0',
    ])
  })

  it('X13 nested: gesture begin label beats scoped label; explicit commit beats begin; cancel restores outer', () => {
    const session = new EditorSession(createSampleDocument())
    session.labelNextEdit('Outer action')
    session.withHistoryLabel('Scoped action', () => {
      session.begin('Drag part')
      session.preview((d) => rename(d, ' G'))
      expect(session.commit()).toBe(true)
      session.begin('Drag part')
      session.preview((d) => rename(d, ' H'))
      expect(session.commit('Dropped part')).toBe(true)
      session.begin('Abandoned drag')
      session.preview((d) => rename(d, ' X'))
      session.cancel()
      // No-op gesture records nothing and its begin label never sticks.
      session.begin('No-op drag')
      expect(session.commit()).toBe(false)
    })
    session.apply((d) => rename(d, ' O'))
    expect(session.listHistoryEntries().map((e) => e.label)).toEqual([
      'Drag part',
      'Dropped part',
      'Outer action',
    ])
  })

  it('X13 ordering: outcome sequences decide same-millisecond success/failure both ways', () => {
    const stamp = 1_700_000_000_000
    const baseInput = {
      ...base,
      isDirty: true,
      hasPersistedState: true,
      lastPersistedAt: stamp,
      lastFailureAt: stamp,
    }
    // Success completed last (higher sequence) at the same ms → current.
    expect(
      describeRecoveryHealth({
        ...baseInput,
        lastPersistedSequence: 2,
        lastFailureSequence: 1,
      }).state,
    ).toBe('current')
    // Failure completed last at the same ms → unavailable.
    expect(
      describeRecoveryHealth({
        ...baseInput,
        lastPersistedSequence: 1,
        lastFailureSequence: 2,
      }).state,
    ).toBe('unavailable')
    // Pending/in-flight still dominates a latest-failure sequence, and a
    // clean (explicitly saved) state dominates every outcome.
    expect(
      describeRecoveryHealth({
        ...baseInput,
        pendingCount: 1,
        lastPersistedSequence: 1,
        lastFailureSequence: 2,
      }).state,
    ).toBe('pending')
    expect(
      describeRecoveryHealth({
        ...baseInput,
        isDirty: false,
        lastPersistedSequence: 1,
        lastFailureSequence: 2,
      }).state,
    ).toBe('clean')
  })

  it('X13 ordering+counts via coordinator: same-ms outcomes, consecutive vs lifetime failures, reset rules', () => {
    let failing = false
    const store = new Map<string, string>()
    const switchable: UnsavedRecoveryStorage = {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => {
        if (failing) throw new Error('quota')
        store.set(key, value)
      },
      removeItem: (key) => {
        store.delete(key)
      },
    }
    // Constant timestamp: every outcome lands in the same millisecond.
    const coordinator = new UnsavedRecoveryCoordinator({
      supportsWorker: false,
      storage: switchable,
      timestamp: () => 1_700_000_000_000,
    })
    const savedDocument = createSampleDocument()
    const inputAt = (suffix: string, revision: number): UnsavedRecoveryInput => ({
      document: rename(savedDocument, suffix),
      savedDocument,
      revision,
      generation: 2,
      lifecycleGeneration: 3,
      savedRevision: 1,
      selection: { partIds: [], groupIds: [], faceIds: [] },
    })
    const healthOf = () =>
      describeRecoveryHealth({
        isDirty: true,
        hasPersistedState: coordinator.hasPersistedState,
        pendingCount: coordinator.pendingCount,
        inFlight: coordinator.inFlight,
        storageFailureCount: coordinator.storageFailureCount,
        lastPersistedAt: coordinator.lastPersistedAt,
        lastFailureAt: coordinator.lastFailureAt,
        lastPersistedSequence: coordinator.lastPersistedSequence,
        lastFailureSequence: coordinator.lastFailureSequence,
      })

    // Success first (seq 1) → current despite the equal failure stamp-to-be.
    expect(coordinator.flushSync(inputAt(' v1', 1))).toBe(true)
    expect(healthOf().state).toBe('current')
    expect(coordinator.storageFailureCount).toBe(0)
    expect(coordinator.lifetimeStorageFailureCount).toBe(0)

    // Failure at the same ms (seq 2) → unavailable; consecutive=1, lifetime=1.
    failing = true
    expect(coordinator.flushSync(inputAt(' v2', 2))).toBe(false)
    expect(healthOf().state).toBe('unavailable')
    expect(coordinator.storageFailureCount).toBe(1)
    expect(coordinator.lifetimeStorageFailureCount).toBe(1)
    expect(coordinator.flushSync(inputAt(' v3', 3))).toBe(false)
    expect(coordinator.storageFailureCount).toBe(2)
    expect(coordinator.lifetimeStorageFailureCount).toBe(2)

    // Yielding to an explicit save preserves counts, stamps and sequences.
    coordinator.yieldToExplicitSave()
    expect(coordinator.storageFailureCount).toBe(2)
    expect(coordinator.lifetimeStorageFailureCount).toBe(2)
    expect(coordinator.lastFailureSequence).toBe(3)
    expect(healthOf().state).toBe('unavailable')

    // Later success at the same ms (seq 4) → current; consecutive resets,
    // lifetime diagnostic keeps the history.
    failing = false
    expect(coordinator.flushSync(inputAt(' v4', 4))).toBe(true)
    expect(healthOf().state).toBe('current')
    expect(coordinator.lastPersistedSequence).toBe(4)
    expect(coordinator.storageFailureCount).toBe(0)
    expect(coordinator.lifetimeStorageFailureCount).toBe(2)

    // Clear-persisted invalidation resets everything; next success is seq 1.
    coordinator.invalidate({ clearPersisted: true })
    expect(coordinator.storageFailureCount).toBe(0)
    expect(coordinator.lifetimeStorageFailureCount).toBe(0)
    expect(coordinator.lastPersistedSequence).toBeNull()
    expect(coordinator.lastFailureSequence).toBeNull()
    expect(coordinator.lastPersistedAt).toBeNull()
    expect(coordinator.lastFailureAt).toBeNull()
    expect(coordinator.flushSync(inputAt(' v5', 5))).toBe(true)
    expect(coordinator.lastPersistedSequence).toBe(1)
    expect(healthOf().state).toBe('current')

    // clear() also resets both counters.
    failing = true
    expect(coordinator.flushSync(inputAt(' v6', 6))).toBe(false)
    expect(coordinator.storageFailureCount).toBe(1)
    coordinator.clear(switchable)
    expect(coordinator.storageFailureCount).toBe(0)
    expect(coordinator.lifetimeStorageFailureCount).toBe(0)
    expect(coordinator.hasPersistedState).toBe(false)
  })

  it('F7: invalid timestamps format safely without throwing; wording is "recovery saved"', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 1e20, -5, 0]) {
      const health = describeRecoveryHealth({
        ...base,
        isDirty: true,
        hasPersistedState: true,
        lastPersistedAt: bad,
      })
      expect(health.state).toBe('current')
      expect(health.label).toBe('Recovery current · unsaved')
    }
    expect(
      describeRecoveryHealth({
        ...base,
        isDirty: true,
        hasPersistedState: true,
        // Equal stamps: latest outcome is the success → current (F1 rule).
        lastPersistedAt: 1_700_000_000_000,
        lastFailureAt: 1_700_000_000_000,
      }).label,
    ).toContain('recovery saved 2023-11-14T22:13:20.000Z')
  })
})
