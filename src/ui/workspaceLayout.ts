/**
 * Pure panel sizing and separator state for the reusable workspace shell
 * (vxdf.14).
 *
 * The right inspector reuses the existing sidebar width clamping from
 * `sidebarLayout.ts`. The left tool rail and the lower dock follow the same
 * requested-vs-actual contract: `requested` is the user's preference and
 * survives a temporary window shrink or panel collapse, while `sizes` is the
 * clamped live size used by the shell grid so the stage is never pushed out
 * of the window.
 */

import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_KEYBOARD_STEP,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_SEPARATOR_WIDTH,
  clampSidebarWidth,
  sidebarWidthBounds,
  sidebarWidthForKey,
} from './sidebarLayout'

export type WorkspacePanelId = 'leftTools' | 'inspector' | 'dock'

export const WORKSPACE_PANEL_IDS: readonly WorkspacePanelId[] = [
  'leftTools',
  'inspector',
  'dock',
]

/** Right inspector: same bounds and reserve as the legacy sidebar. */
export const INSPECTOR_MIN_WIDTH = SIDEBAR_MIN_WIDTH
export const INSPECTOR_MAX_WIDTH = SIDEBAR_MAX_WIDTH
export const INSPECTOR_DEFAULT_WIDTH = SIDEBAR_DEFAULT_WIDTH
export const INSPECTOR_SEPARATOR_WIDTH = SIDEBAR_SEPARATOR_WIDTH
export const INSPECTOR_KEYBOARD_STEP = SIDEBAR_KEYBOARD_STEP

/** Left labeled tool rail. */
export const LEFT_TOOLS_MIN_WIDTH = 56
export const LEFT_TOOLS_MAX_WIDTH = 220
export const LEFT_TOOLS_DEFAULT_WIDTH = 128
export const LEFT_TOOLS_SEPARATOR_WIDTH = SIDEBAR_SEPARATOR_WIDTH

/** Lower dock: playback/track dock in Animate, keeps a stage reserve. */
export const DOCK_MIN_HEIGHT = 96
export const DOCK_MAX_HEIGHT = 420
export const DOCK_DEFAULT_HEIGHT = 220
export const DOCK_SEPARATOR_HEIGHT = SIDEBAR_SEPARATOR_WIDTH
export const DOCK_VIEWPORT_RESERVE = 240

export const WORKSPACE_KEYBOARD_STEP = SIDEBAR_KEYBOARD_STEP

export interface PanelSizeBounds {
  readonly min: number
  readonly max: number
}

export interface PanelSizeState {
  /** User preference in pixels; preserved across shrink and collapse. */
  readonly requested: number
  readonly collapsed: boolean
}

export interface WorkspacePanelState {
  readonly leftTools: PanelSizeState
  readonly inspector: PanelSizeState
  readonly dock: PanelSizeState
}

export interface WorkspaceViewportSize {
  readonly width: number
  readonly height: number
}

export interface WorkspacePanelSizes {
  readonly leftTools: number
  readonly inspector: number
  readonly dock: number
}

export interface WorkspacePanelBounds {
  readonly leftTools: PanelSizeBounds
  readonly inspector: PanelSizeBounds
  readonly dock: PanelSizeBounds
}

export interface WorkspacePanelLayout {
  readonly state: WorkspacePanelState
  readonly viewport: WorkspaceViewportSize
  readonly sizes: WorkspacePanelSizes
  readonly bounds: WorkspacePanelBounds
}

export interface WorkspacePanelSizeDefaults {
  readonly leftTools?: number
  readonly inspector?: number
  readonly dock?: number
}

export type WorkspacePanelChangeKind =
  | 'resize'
  | 'collapse'
  | 'restore'
  | 'cancel'

export interface WorkspacePanelChange {
  readonly panel: WorkspacePanelId
  readonly kind: WorkspacePanelChangeKind
  readonly state: WorkspacePanelState
}

/** Non-finite extents (for example before measurement) mean unbounded. */
function finiteExtent(total: number): number {
  return Number.isFinite(total) ? total : Number.POSITIVE_INFINITY
}

/** Resolve treats a zero-sized mount as not measured yet. */
function unmeasuredExtent(total: number): number {
  return Number.isFinite(total) && total > 0
    ? total
    : Number.POSITIVE_INFINITY
}

function safeNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0
}

function sanitizeRequested(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return fallback
  }
  return Math.round(value)
}

export function createWorkspacePanelState(
  defaults: WorkspacePanelSizeDefaults = {},
): WorkspacePanelState {
  return {
    leftTools: {
      requested: sanitizeRequested(
        defaults.leftTools,
        LEFT_TOOLS_DEFAULT_WIDTH,
      ),
      collapsed: false,
    },
    inspector: {
      requested: sanitizeRequested(
        defaults.inspector,
        INSPECTOR_DEFAULT_WIDTH,
      ),
      collapsed: false,
    },
    dock: {
      requested: sanitizeRequested(defaults.dock, DOCK_DEFAULT_HEIGHT),
      collapsed: false,
    },
  }
}

/** Keep a small stage slice when the window is too narrow for both panels. */
const NARROW_STAGE_RESERVE = 32

export function leftToolsWidthBounds(
  workspaceWidth: number,
  separatorWidth: number = LEFT_TOOLS_SEPARATOR_WIDTH,
): PanelSizeBounds {
  const available = Math.max(
    0,
    Math.floor(finiteExtent(workspaceWidth) - safeNonNegative(separatorWidth)),
  )
  // Yield to the inspector minimum, its separator and a narrow stage slice so
  // a tiny window keeps a live viewport instead of collapsing to zero width.
  const inspectorReserve =
    INSPECTOR_SEPARATOR_WIDTH + SIDEBAR_MIN_WIDTH + NARROW_STAGE_RESERVE
  const leftRoom = Math.max(0, available - inspectorReserve)
  const min = Math.min(LEFT_TOOLS_MIN_WIDTH, leftRoom)
  const max = Math.max(min, Math.min(LEFT_TOOLS_MAX_WIDTH, leftRoom))
  return { min, max }
}

export function clampLeftToolsWidth(
  requested: number,
  workspaceWidth: number,
  separatorWidth: number = LEFT_TOOLS_SEPARATOR_WIDTH,
): number {
  const { min, max } = leftToolsWidthBounds(workspaceWidth, separatorWidth)
  if (!Number.isFinite(requested)) {
    return min
  }
  return Math.min(max, Math.max(min, Math.round(requested)))
}

/** Reuse the existing sidebar width clamping for the right inspector. */
export function inspectorWidthBounds(
  workspaceWidth: number,
  separatorWidth: number = INSPECTOR_SEPARATOR_WIDTH,
): PanelSizeBounds {
  return sidebarWidthBounds(finiteExtent(workspaceWidth), separatorWidth)
}

export function clampInspectorWidth(
  requested: number,
  workspaceWidth: number,
  separatorWidth: number = INSPECTOR_SEPARATOR_WIDTH,
): number {
  return clampSidebarWidth(
    requested,
    finiteExtent(workspaceWidth),
    separatorWidth,
  )
}

export function inspectorWidthForKey(
  key: string,
  current: number,
  workspaceWidth: number,
  step: number = INSPECTOR_KEYBOARD_STEP,
): number | null {
  return sidebarWidthForKey(
    key,
    current,
    finiteExtent(workspaceWidth),
    step,
  )
}

export function dockHeightBounds(
  availableHeight: number,
  separatorHeight: number = DOCK_SEPARATOR_HEIGHT,
): PanelSizeBounds {
  const available = Math.max(
    0,
    Math.floor(
      finiteExtent(availableHeight) - safeNonNegative(separatorHeight),
    ),
  )
  const min = Math.min(DOCK_MIN_HEIGHT, available)
  const reserve = Math.min(
    DOCK_VIEWPORT_RESERVE,
    Math.max(0, available - min),
  )
  const max = Math.max(min, Math.min(DOCK_MAX_HEIGHT, available - reserve))
  return { min, max }
}

export function clampDockHeight(
  requested: number,
  availableHeight: number,
  separatorHeight: number = DOCK_SEPARATOR_HEIGHT,
): number {
  const { min, max } = dockHeightBounds(availableHeight, separatorHeight)
  if (!Number.isFinite(requested)) {
    return min
  }
  return Math.min(max, Math.max(min, Math.round(requested)))
}

/** Width left for the inspector once the left tool rail and its handle sit. */
export function remainingWidthAfterLeftTools(
  workspaceWidth: number,
  leftToolsWidth: number,
  separatorWidth: number = LEFT_TOOLS_SEPARATOR_WIDTH,
): number {
  return Math.max(
    0,
    Math.floor(
      finiteExtent(workspaceWidth) -
        safeNonNegative(leftToolsWidth) -
        safeNonNegative(separatorWidth),
    ),
  )
}

/**
 * Resolve requested preferences into live sizes and current limits.
 *
 * Collapsed panels have a live size of 0 but keep their requested size, so a
 * restore returns to the user's preferred width (itself clamped to the
 * current window). The inspector is clamped inside the width left after the
 * left tool rail, preserving the existing 480 px desktop viewport reserve.
 */
export function resolveWorkspacePanelLayout(
  state: WorkspacePanelState,
  viewport: WorkspaceViewportSize,
): WorkspacePanelLayout {
  const boundsWidth = unmeasuredExtent(viewport.width)
  const boundsHeight = unmeasuredExtent(viewport.height)
  // Keep room for the inspector's own separator even before it is sized, so
  // narrow windows never make the two separator tracks overflow the shell.
  const leftWorkspaceWidth = Math.max(
    0,
    boundsWidth - INSPECTOR_SEPARATOR_WIDTH,
  )
  const leftBounds = leftToolsWidthBounds(leftWorkspaceWidth)
  const leftTools = state.leftTools.collapsed
    ? 0
    : clampLeftToolsWidth(state.leftTools.requested, leftWorkspaceWidth)
  const inspectorWorkspaceWidth = remainingWidthAfterLeftTools(
    boundsWidth,
    leftTools,
  )
  const inspBounds = inspectorWidthBounds(inspectorWorkspaceWidth)
  const inspector = state.inspector.collapsed
    ? 0
    : clampInspectorWidth(state.inspector.requested, inspectorWorkspaceWidth)
  const dockBounds = dockHeightBounds(boundsHeight)
  const dock = state.dock.collapsed
    ? 0
    : clampDockHeight(state.dock.requested, boundsHeight)
  return {
    state,
    viewport: { width: viewport.width, height: viewport.height },
    sizes: { leftTools, inspector, dock },
    bounds: {
      leftTools: leftBounds,
      inspector: inspBounds,
      dock: dockBounds,
    },
  }
}

export function setPanelCollapsed(
  state: WorkspacePanelState,
  panel: WorkspacePanelId,
  collapsed: boolean,
): WorkspacePanelState {
  if (state[panel].collapsed === collapsed) {
    return state
  }
  return {
    ...state,
    [panel]: { ...state[panel], collapsed },
  }
}

export function togglePanelCollapsed(
  state: WorkspacePanelState,
  panel: WorkspacePanelId,
): WorkspacePanelState {
  return setPanelCollapsed(state, panel, !state[panel].collapsed)
}

export function collapsePanel(
  state: WorkspacePanelState,
  panel: WorkspacePanelId,
): WorkspacePanelState {
  return setPanelCollapsed(state, panel, true)
}

export function restorePanel(
  state: WorkspacePanelState,
  panel: WorkspacePanelId,
): WorkspacePanelState {
  return setPanelCollapsed(state, panel, false)
}

/**
 * Update one requested size, clamped into the panel's current bounds.
 * The panel's collapsed flag is untouched: a hidden panel remembers a fresh
 * preference for its next restore.
 */
export function setPanelRequestedSize(
  state: WorkspacePanelState,
  panel: WorkspacePanelId,
  requested: number,
  viewport: WorkspaceViewportSize,
): WorkspacePanelState {
  const layout = resolveWorkspacePanelLayout(state, viewport)
  const bounds = layout.bounds[panel]
  const rounded = Number.isFinite(requested)
    ? Math.round(requested)
    : bounds.min
  const clamped = Math.min(bounds.max, Math.max(bounds.min, rounded))
  if (state[panel].requested === clamped) {
    return state
  }
  return {
    ...state,
    [panel]: { ...state[panel], requested: clamped },
  }
}

/** Pointer delta that grows each panel from its separator's start point. */
export function panelDragDelta(
  panel: WorkspacePanelId,
  startCoordinate: number,
  currentCoordinate: number,
): number {
  switch (panel) {
    case 'leftTools':
      // Separator sits on the right edge of the left rail.
      return currentCoordinate - startCoordinate
    case 'inspector':
      // Separator sits on the left edge of the right inspector.
      return startCoordinate - currentCoordinate
    case 'dock':
      // Separator sits on the top edge of the lower dock.
      return startCoordinate - currentCoordinate
  }
}

/** Apply one pointer-move step from a drag that began at `startSize`. */
export function applyPanelDrag(
  state: WorkspacePanelState,
  panel: WorkspacePanelId,
  startCoordinate: number,
  currentCoordinate: number,
  startSize: number,
  viewport: WorkspaceViewportSize,
): WorkspacePanelState {
  const desired =
    startSize + panelDragDelta(panel, startCoordinate, currentCoordinate)
  return setPanelRequestedSize(state, panel, desired, viewport)
}

export type WorkspacePanelKeyKind = 'resize' | 'collapse' | 'restore'

export interface WorkspacePanelKeyResult {
  readonly state: WorkspacePanelState
  readonly panel: WorkspacePanelId
  readonly kind: WorkspacePanelKeyKind
  readonly requested: number
  readonly size: number
}

export interface PanelSeparatorKeyOptions {
  readonly step?: number
}

const EXPAND_KEY: Readonly<Record<WorkspacePanelId, string>> = {
  leftTools: 'ArrowRight',
  inspector: 'ArrowLeft',
  dock: 'ArrowUp',
}

function clampToBounds(value: number, bounds: PanelSizeBounds): number {
  return Math.min(bounds.max, Math.max(bounds.min, Math.round(value)))
}

function panelSizeForKey(
  panel: WorkspacePanelId,
  key: string,
  current: number,
  layout: WorkspacePanelLayout,
  step: number,
): number | null {
  if (panel === 'inspector') {
    const sourceWidth = unmeasuredExtent(layout.viewport.width)
    const remaining = remainingWidthAfterLeftTools(
      sourceWidth,
      layout.sizes.leftTools,
    )
    return inspectorWidthForKey(key, current, remaining, step)
  }
  const bounds = layout.bounds[panel]
  const largerKey = panel === 'leftTools' ? 'ArrowRight' : 'ArrowUp'
  const smallerKey = panel === 'leftTools' ? 'ArrowLeft' : 'ArrowDown'
  let next: number
  switch (key) {
    case largerKey:
      next = current + step
      break
    case smallerKey:
      next = current - step
      break
    case 'PageUp':
      next = current + step * 4
      break
    case 'PageDown':
      next = current - step * 4
      break
    case 'Home':
      next = bounds.min
      break
    case 'End':
      next = bounds.max
      break
    default:
      return null
  }
  return clampToBounds(next, bounds)
}

function keyResult(
  state: WorkspacePanelState,
  panel: WorkspacePanelId,
  kind: WorkspacePanelKeyKind,
  viewport: WorkspaceViewportSize,
): WorkspacePanelKeyResult {
  const layout = resolveWorkspacePanelLayout(state, viewport)
  return {
    state,
    panel,
    kind,
    requested: state[panel].requested,
    size: layout.sizes[panel],
  }
}

/**
 * Resolve one separator key press.
 *
 * Enter/Space toggle collapse. While expanded, Home/End jump to the current
 * limits, arrows move by one step, and PageUp/PageDown move by four steps
 * (left/up grows the right/bottom panel, matching sidebarWidthForKey).
 * While collapsed, Enter/Space, the expanding arrow, Home or End restore the
 * panel; the other keys are ignored so a hidden panel cannot eat input.
 */
export function applyPanelSeparatorKey(
  panel: WorkspacePanelId,
  key: string,
  state: WorkspacePanelState,
  viewport: WorkspaceViewportSize,
  options: PanelSeparatorKeyOptions = {},
): WorkspacePanelKeyResult | null {
  const step =
    options.step !== undefined &&
    Number.isFinite(options.step) &&
    options.step > 0
      ? options.step
      : WORKSPACE_KEYBOARD_STEP
  const panelState = state[panel]

  if (key === 'Enter' || key === ' ') {
    const nextState = setPanelCollapsed(
      state,
      panel,
      !panelState.collapsed,
    )
    return keyResult(
      nextState,
      panel,
      panelState.collapsed ? 'restore' : 'collapse',
      viewport,
    )
  }

  if (panelState.collapsed) {
    if (key === EXPAND_KEY[panel]) {
      const nextState = setPanelCollapsed(state, panel, false)
      return keyResult(nextState, panel, 'restore', viewport)
    }
    if (key === 'Home' || key === 'End') {
      const restored = setPanelCollapsed(state, panel, false)
      const layout = resolveWorkspacePanelLayout(restored, viewport)
      const target =
        key === 'Home' ? layout.bounds[panel].min : layout.bounds[panel].max
      const nextState = setPanelRequestedSize(
        restored,
        panel,
        target,
        viewport,
      )
      return keyResult(nextState, panel, 'restore', viewport)
    }
    return null
  }

  const layout = resolveWorkspacePanelLayout(state, viewport)
  const nextSize = panelSizeForKey(
    panel,
    key,
    layout.sizes[panel],
    layout,
    step,
  )
  if (nextSize === null) {
    return null
  }
  const nextState = setPanelRequestedSize(state, panel, nextSize, viewport)
  return keyResult(nextState, panel, 'resize', viewport)
}
