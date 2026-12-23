/**
 * Versioned local persistence for workspace panel layout (X3 trial).
 *
 * Stores ONLY panel requested sizes + collapsed flags per workspace
 * (model/paint/animate/render) plus the lighting-dial disclosure choice.
 * Never part of the project document: no scene, selection or history data,
 * so restoring layout cannot dirty or alter a project. Follows the
 * gifExportPresets storage pattern (try/catch adapter, versioned envelope,
 * unavailable/corrupt storage falls back to defaults without throwing).
 *
 * Restore re-clamping and temporary focus masking are pre-existing shell
 * behavior, not this module: `resolveWorkspacePanelLayout` clamps live
 * sizes per render (requested sizes are preserved), and App derives an
 * effective panel state in memory (dock masked outside Animate) without
 * writing through here. Clean View masks overlays, not panels.
 *
 * A newer unsupported envelope version sets `canPersist: false`; save and
 * clear are gated on it so a future format is never clobbered (same rule
 * as gifExportPresets). `shouldPersistWorkspaceLayoutPrefs` is the pure
 * StrictMode-safe write gate: callers track the last written serialized
 * string and persist only when it changes.
 */

import {
  DOCK_DEFAULT_HEIGHT,
  DOCK_MAX_HEIGHT,
  INSPECTOR_DEFAULT_WIDTH,
  INSPECTOR_MAX_WIDTH,
  LEFT_TOOLS_MAX_WIDTH,
  WORKSPACE_PANEL_IDS,
  createWorkspacePanelState,
  type WorkspacePanelId,
  type WorkspacePanelState,
} from './workspaceLayout'
import type { Workspace } from './workspaceState'

export const WORKSPACE_LAYOUT_STORAGE_KEY =
  'lowpoly-modler:workspace-layout:v1'
export const WORKSPACE_LAYOUT_PREFS_VERSION = 1

export const WORKSPACE_LAYOUT_WORKSPACES: readonly Workspace[] = [
  'model',
  'paint',
  'animate',
  'render',
]

export interface WorkspaceLayoutPrefs {
  readonly workspaces: Readonly<Record<Workspace, WorkspacePanelState>>
  /** Lighting (sun dial) disclosure; default expanded preserves prior look. */
  readonly lightingDialOpen: boolean
}

export interface WorkspaceLayoutLoad {
  readonly prefs: WorkspaceLayoutPrefs
  readonly storageAvailable: boolean
  /** False for a newer unsupported version, which is never overwritten. */
  readonly canPersist: boolean
  readonly warning: string | null
  readonly restored: boolean
}

/** Minimal synchronous storage contract (localStorage). */
export interface WorkspaceLayoutStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** Browser localStorage adapter; null when storage is unavailable. */
export function browserWorkspaceLayoutStorage(): WorkspaceLayoutStorage | null {
  try {
    const storage = globalThis.localStorage
    if (storage === undefined) {
      return null
    }
    return {
      getItem: (key) => storage.getItem(key),
      setItem: (key, value) => storage.setItem(key, value),
      removeItem: (key) => storage.removeItem(key),
    }
  } catch {
    return null
  }
}

const ABSOLUTE_MAX: Record<WorkspacePanelId, number> = {
  leftTools: LEFT_TOOLS_MAX_WIDTH,
  inspector: INSPECTOR_MAX_WIDTH,
  dock: DOCK_MAX_HEIGHT,
}

/** The pre-X3 App defaults, unchanged. */
export function defaultWorkspacePanelStateFor(
  workspace: Workspace,
): WorkspacePanelState {
  return workspace === 'model'
    ? createWorkspacePanelState({ leftTools: 64, inspector: 280 })
    : createWorkspacePanelState({
        leftTools: 176,
        inspector: INSPECTOR_DEFAULT_WIDTH,
        dock: DOCK_DEFAULT_HEIGHT,
      })
}

export function defaultWorkspaceLayoutPrefs(): WorkspaceLayoutPrefs {
  return {
    workspaces: {
      model: defaultWorkspacePanelStateFor('model'),
      paint: defaultWorkspacePanelStateFor('paint'),
      animate: defaultWorkspacePanelStateFor('animate'),
      render: defaultWorkspacePanelStateFor('render'),
    },
    lightingDialOpen: true,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sanitizePanel(
  raw: unknown,
  fallback: WorkspacePanelState[WorkspacePanelId],
  panel: WorkspacePanelId,
): WorkspacePanelState[WorkspacePanelId] {
  if (!isRecord(raw)) return fallback
  const requested = raw.requested
  const collapsed = raw.collapsed
  if (
    typeof requested !== 'number' ||
    !Number.isFinite(requested) ||
    requested < 0 ||
    typeof collapsed !== 'boolean'
  ) {
    return fallback
  }
  return {
    requested: Math.min(ABSOLUTE_MAX[panel], Math.round(requested)),
    collapsed,
  }
}

function sanitizeWorkspace(
  raw: unknown,
  fallback: WorkspacePanelState,
): WorkspacePanelState {
  if (!isRecord(raw)) return fallback
  const out = {} as Record<WorkspacePanelId, WorkspacePanelState[WorkspacePanelId]>
  for (const panel of WORKSPACE_PANEL_IDS) {
    out[panel] = sanitizePanel(raw[panel], fallback[panel], panel)
  }
  return out
}

/** Validate/normalize an unknown envelope; wrong shape falls back per field. */
export function normalizeWorkspaceLayoutPrefs(raw: unknown): WorkspaceLayoutPrefs {
  const defaults = defaultWorkspaceLayoutPrefs()
  if (!isRecord(raw)) return defaults
  const workspaces = {} as Record<Workspace, WorkspacePanelState>
  for (const ws of WORKSPACE_LAYOUT_WORKSPACES) {
    workspaces[ws] = sanitizeWorkspace(
      isRecord(raw.workspaces) ? raw.workspaces[ws] : undefined,
      defaults.workspaces[ws],
    )
  }
  return {
    workspaces,
    lightingDialOpen:
      typeof raw.lightingDialOpen === 'boolean'
        ? raw.lightingDialOpen
        : defaults.lightingDialOpen,
  }
}

export function serializeWorkspaceLayoutPrefs(prefs: WorkspaceLayoutPrefs): string {
  const normalized = normalizeWorkspaceLayoutPrefs({
    workspaces: prefs.workspaces,
    lightingDialOpen: prefs.lightingDialOpen,
  })
  return JSON.stringify({ version: WORKSPACE_LAYOUT_PREFS_VERSION, ...normalized })
}

/** Load prefs; unavailable/corrupt storage yields defaults, never throws. */
export function loadWorkspaceLayoutPrefs(
  storage: WorkspaceLayoutStorage | null,
): WorkspaceLayoutLoad {
  const defaults = defaultWorkspaceLayoutPrefs()
  if (storage === null) {
    return { prefs: defaults, storageAvailable: false, canPersist: false, warning: 'Workspace layout storage is unavailable; using default layout.', restored: false }
  }
  let raw: string | null
  try {
    raw = storage.getItem(WORKSPACE_LAYOUT_STORAGE_KEY)
  } catch {
    return { prefs: defaults, storageAvailable: false, canPersist: false, warning: 'Workspace layout storage is unavailable; using default layout.', restored: false }
  }
  if (raw === null) {
    return { prefs: defaults, storageAvailable: true, canPersist: true, warning: null, restored: false }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { prefs: defaults, storageAvailable: true, canPersist: true, warning: 'Saved workspace layout is malformed and was ignored.', restored: false }
  }
  if (!isRecord(parsed) || parsed.version !== WORKSPACE_LAYOUT_PREFS_VERSION) {
    const future =
      isRecord(parsed) && typeof parsed.version === 'number' && parsed.version > WORKSPACE_LAYOUT_PREFS_VERSION
    return {
      prefs: defaults,
      storageAvailable: true,
      canPersist: !future,
      warning: future
        ? 'Saved workspace layout uses a newer format and was not overwritten.'
        : 'Saved workspace layout has an unsupported format and was ignored.',
      restored: false,
    }
  }
  return {
    prefs: normalizeWorkspaceLayoutPrefs(parsed),
    storageAvailable: true,
    canPersist: true,
    warning: null,
    restored: true,
  }
}

export const WORKSPACE_LAYOUT_FUTURE_VERSION_WARNING =
  'Layout prefs are from a newer version — not modified.'

/**
 * Persist prefs; storage failures are reported, never thrown. When
 * `canPersist` is false (the stored envelope is a newer unsupported
 * version) this is a no-op: storage bytes are left exactly as found.
 */
export function saveWorkspaceLayoutPrefs(
  storage: WorkspaceLayoutStorage | null,
  prefs: WorkspaceLayoutPrefs,
  canPersist = true,
): { ok: boolean; warning: string | null } {
  if (!canPersist) return { ok: false, warning: WORKSPACE_LAYOUT_FUTURE_VERSION_WARNING }
  if (storage === null) return { ok: false, warning: 'Workspace layout storage is unavailable.' }
  try {
    storage.setItem(WORKSPACE_LAYOUT_STORAGE_KEY, serializeWorkspaceLayoutPrefs(prefs))
    return { ok: true, warning: null }
  } catch {
    return { ok: false, warning: 'Workspace layout could not be saved.' }
  }
}

/** Clear stored prefs (Reset workspace layout); never throws. Gated like save. */
export function clearWorkspaceLayoutPrefs(
  storage: WorkspaceLayoutStorage | null,
  canPersist = true,
): { ok: boolean; warning: string | null } {
  if (!canPersist) return { ok: false, warning: WORKSPACE_LAYOUT_FUTURE_VERSION_WARNING }
  if (storage === null) return { ok: false, warning: 'Workspace layout storage is unavailable.' }
  try {
    storage.removeItem(WORKSPACE_LAYOUT_STORAGE_KEY)
    return { ok: true, warning: null }
  } catch {
    return { ok: false, warning: 'Workspace layout could not be cleared.' }
  }
}

/**
 * Pure write gate: persist only when the serialized prefs differ from the
 * last string actually written (or, at mount, from the loaded prefs).
 * StrictMode's effect replay therefore writes at most once per change,
 * and a Reset that installs defaults after clearing storage pre-records
 * `serialize(defaults)` as last-written so the defaults effect is a skip.
 */
export function shouldPersistWorkspaceLayoutPrefs(
  lastWrittenSerialized: string | null,
  serialized: string,
): boolean {
  return serialized !== lastWrittenSerialized
}

