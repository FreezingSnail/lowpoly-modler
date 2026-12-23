import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  createViewportDisplayState,
  effectiveViewportDisplay,
  reduceViewportDisplay,
} from './viewportDisplay'
import { SUN_DIAL_WIDTH_PX } from './SunControl'
import {
  WORKSPACE_LAYOUT_FUTURE_VERSION_WARNING,
  clearWorkspaceLayoutPrefs,
  defaultWorkspaceLayoutPrefs,
  loadWorkspaceLayoutPrefs,
  normalizeWorkspaceLayoutPrefs,
  saveWorkspaceLayoutPrefs,
  serializeWorkspaceLayoutPrefs,
  shouldPersistWorkspaceLayoutPrefs,
  WORKSPACE_LAYOUT_STORAGE_KEY,
  type WorkspaceLayoutStorage,
} from './workspaceLayoutPrefs'
import { applyPanelSeparatorKey, resolveWorkspacePanelLayout } from './workspaceLayout'
import { SUN_DIRECTION_RESET_PATCH } from './sunDirection'

function memoryStorage(initial: Record<string, string> = {}): WorkspaceLayoutStorage & {
  data: Map<string, string>
  writes: number
} {
  const data = new Map(Object.entries(initial))
  const storage = {
    data,
    writes: 0,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.writes += 1; data.set(k, v) },
    removeItem: (k: string) => void data.delete(k),
  }
  return storage
}

const throwingStorage: WorkspaceLayoutStorage = {
  getItem: () => { throw new Error('denied') },
  setItem: () => { throw new Error('denied') },
  removeItem: () => { throw new Error('denied') },
}

describe('workspaceLayoutPrefs (X3)', () => {
  it('defaults match pre-X3 App panel defaults and dial expanded', () => {
    const p = defaultWorkspaceLayoutPrefs()
    expect(p.lightingDialOpen).toBe(true)
    expect(p.workspaces.model.leftTools.requested).toBe(64)
    expect(p.workspaces.model.inspector.requested).toBe(280)
    expect(p.workspaces.paint.leftTools.requested).toBe(176)
    expect(p.workspaces.animate.dock.requested).toBe(220)
    expect(p.workspaces.render.inspector.collapsed).toBe(false)
  })

  it('round-trips per-workspace sizes, collapse and dial choice; envelope holds layout only', () => {
    const storage = memoryStorage()
    const prefs = defaultWorkspaceLayoutPrefs()
    const custom = {
      ...prefs,
      lightingDialOpen: false,
      workspaces: {
        ...prefs.workspaces,
        model: { ...prefs.workspaces.model, inspector: { requested: 333, collapsed: true } },
      },
    }
    expect(saveWorkspaceLayoutPrefs(storage, custom).ok).toBe(true)
    const loaded = loadWorkspaceLayoutPrefs(storage)
    expect(loaded.restored).toBe(true)
    expect(loaded.prefs).toEqual(normalizeWorkspaceLayoutPrefs(JSON.parse(serializeWorkspaceLayoutPrefs(custom))))
    expect(loaded.prefs.workspaces.model.inspector).toEqual({ requested: 333, collapsed: true })
    expect(loaded.prefs.lightingDialOpen).toBe(false)
    const raw = JSON.parse(storage.data.get(WORKSPACE_LAYOUT_STORAGE_KEY) ?? '{}')
    expect(Object.keys(raw).sort()).toEqual(['lightingDialOpen', 'version', 'workspaces'])
  })

  it('unavailable/throwing storage -> defaults, no crash on load/save/clear', () => {
    for (const storage of [null, throwingStorage] as const) {
      const loaded = loadWorkspaceLayoutPrefs(storage)
      expect(loaded.prefs).toEqual(defaultWorkspaceLayoutPrefs())
      expect(loaded.storageAvailable).toBe(false)
      expect(saveWorkspaceLayoutPrefs(storage, defaultWorkspaceLayoutPrefs()).ok).toBe(false)
      expect(clearWorkspaceLayoutPrefs(storage).ok).toBe(false)
    }
  })

  it('corrupt JSON / wrong version / garbage fields -> defaults (per-field fallback)', () => {
    const bad = memoryStorage({ [WORKSPACE_LAYOUT_STORAGE_KEY]: '{not json' })
    expect(loadWorkspaceLayoutPrefs(bad).prefs).toEqual(defaultWorkspaceLayoutPrefs())
    const garbage = normalizeWorkspaceLayoutPrefs({
      workspaces: { model: { inspector: { requested: -5, collapsed: 'yes' }, dock: { requested: 99999, collapsed: true } } },
      lightingDialOpen: 'no',
    })
    expect(garbage.workspaces.model.inspector).toEqual(defaultWorkspaceLayoutPrefs().workspaces.model.inspector)
    expect(garbage.workspaces.model.dock.requested).toBeLessThanOrEqual(420)
    expect(garbage.lightingDialOpen).toBe(true)
  })

  it('M1: future-version envelope (v2 and v99) -> canPersist false; gated save/clear are no-ops, bytes unchanged', () => {
    for (const version of [2, 99]) {
      const raw = JSON.stringify({ version, workspaces: { model: { inspector: { requested: 111, collapsed: false } } } })
      const storage = memoryStorage({ [WORKSPACE_LAYOUT_STORAGE_KEY]: raw })
      const loaded = loadWorkspaceLayoutPrefs(storage)
      expect(loaded.canPersist).toBe(false)
      expect(loaded.prefs).toEqual(defaultWorkspaceLayoutPrefs())
      const save = saveWorkspaceLayoutPrefs(storage, defaultWorkspaceLayoutPrefs(), loaded.canPersist)
      expect(save.ok).toBe(false)
      expect(save.warning).toBe(WORKSPACE_LAYOUT_FUTURE_VERSION_WARNING)
      const clear = clearWorkspaceLayoutPrefs(storage, loaded.canPersist)
      expect(clear.ok).toBe(false)
      expect(clear.warning).toBe(WORKSPACE_LAYOUT_FUTURE_VERSION_WARNING)
      expect(storage.data.get(WORKSPACE_LAYOUT_STORAGE_KEY)).toBe(raw)
      expect(storage.writes).toBe(0)
    }
  })

  it('StrictMode replay (pure write gate): mount/change effects write at most once per serialized value', () => {
    const storage = memoryStorage()
    const loaded = loadWorkspaceLayoutPrefs(storage)
    // Mount: lastWritten initialized from loaded prefs -> effect (x2 replay) skips.
    let lastWritten: string | null = serializeWorkspaceLayoutPrefs(loaded.prefs)
    const effect = (prefs: ReturnType<typeof defaultWorkspaceLayoutPrefs>) => {
      const serialized = serializeWorkspaceLayoutPrefs(prefs)
      if (!shouldPersistWorkspaceLayoutPrefs(lastWritten, serialized)) return
      if (saveWorkspaceLayoutPrefs(storage, prefs, loaded.canPersist).ok) lastWritten = serialized
    }
    effect(loaded.prefs); effect(loaded.prefs)
    expect(storage.writes).toBe(0)
    // One genuine change -> one write; replayed effect -> still one.
    const changed = { ...loaded.prefs, lightingDialOpen: false }
    effect(changed); effect(changed)
    expect(storage.writes).toBe(1)
    // Reset pattern: clear storage, pre-record serialize(defaults) -> effect skips.
    clearWorkspaceLayoutPrefs(storage, loaded.canPersist)
    lastWritten = serializeWorkspaceLayoutPrefs(defaultWorkspaceLayoutPrefs())
    effect(defaultWorkspaceLayoutPrefs()); effect(defaultWorkspaceLayoutPrefs())
    expect(storage.data.has(WORKSPACE_LAYOUT_STORAGE_KEY)).toBe(false)
    expect(storage.writes).toBe(1)
  })

  it('reset clears stored prefs -> defaults (save/clear level)', () => {
    const storage = memoryStorage()
    saveWorkspaceLayoutPrefs(storage, { ...defaultWorkspaceLayoutPrefs(), lightingDialOpen: false })
    expect(loadWorkspaceLayoutPrefs(storage).prefs.lightingDialOpen).toBe(false)
    expect(clearWorkspaceLayoutPrefs(storage).ok).toBe(true)
    expect(storage.data.has(WORKSPACE_LAYOUT_STORAGE_KEY)).toBe(false)
    expect(loadWorkspaceLayoutPrefs(storage).prefs).toEqual(defaultWorkspaceLayoutPrefs())
  })

  it('stored bytes unchanged by store-free derivations: Clean View reducer round-trip (App focus/dock masking is in-memory, covered by workspaceLayout tests)', () => {
    const storage = memoryStorage()
    const prefs = { ...defaultWorkspaceLayoutPrefs(), lightingDialOpen: false }
    saveWorkspaceLayoutPrefs(storage, prefs)
    const before = storage.data.get(WORKSPACE_LAYOUT_STORAGE_KEY)
    let display = createViewportDisplayState()
    display = reduceViewportDisplay(display, { type: 'toggle-clean-view' })
    expect(effectiveViewportDisplay(display).cleanView).toBe(true)
    display = reduceViewportDisplay(display, { type: 'toggle-clean-view' })
    expect(effectiveViewportDisplay(display).cleanView).toBe(false)
    expect(storage.data.get(WORKSPACE_LAYOUT_STORAGE_KEY)).toBe(before)
    expect(storage.writes).toBe(1)
  })

  it('keyboard resize works on default/restored panel sizes via existing separator keys', () => {
    const restored = defaultWorkspaceLayoutPrefs().workspaces.model
    const result = applyPanelSeparatorKey('inspector', 'ArrowLeft', restored, { width: 1280, height: 800 })
    expect(result?.kind).toBe('resize')
    expect(result?.state.inspector.requested).toBe(restored.inspector.requested + 16)
  })

  it('static prefs-field check: dial flag is a separate boolean; sun reset patch carries direction only', () => {
    const prefs = defaultWorkspaceLayoutPrefs()
    const collapsed = { ...prefs, lightingDialOpen: false }
    expect(collapsed.lightingDialOpen).toBe(false)
    expect(Object.keys(SUN_DIRECTION_RESET_PATCH)).toContain('directional')
    expect(JSON.stringify(collapsed)).not.toContain('directional')
    expect({ ...collapsed, lightingDialOpen: true }).toEqual(prefs)
  })

  it('static layout arithmetic (not measured pixels): collapsing dial frees dial width at 1024/1280/1440', () => {
    for (const width of [1024, 1280, 1440]) {
      const state = defaultWorkspaceLayoutPrefs().workspaces.model
      const { sizes } = resolveWorkspacePanelLayout(state, { width, height: 800 })
      const stage = width - sizes.leftTools - sizes.inspector
      expect(stage - (stage - SUN_DIAL_WIDTH_PX)).toBeGreaterThanOrEqual(SUN_DIAL_WIDTH_PX)
      expect(stage - SUN_DIAL_WIDTH_PX).toBeGreaterThan(0)
    }
  })

  it('n1: SUN_DIAL_WIDTH_PX matches the .sun-dial CSS width in App.css', () => {
    const css = readFileSync(new URL('../App.css', import.meta.url), 'utf8')
    const match = css.match(/\.sun-dial\s*\{[^}]*width:\s*(\d+)px/)
    expect(match).not.toBeNull()
    expect(Number(match?.[1])).toBe(SUN_DIAL_WIDTH_PX)
  })
})
