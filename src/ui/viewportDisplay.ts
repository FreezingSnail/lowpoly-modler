/**
 * Session-only viewport display preferences (vxdf.1/.2/.3/.19).
 *
 * The reducer keeps the user's desired preferences separate from the
 * effective values applied to the viewport. Clean View masks editor overlays
 * and shading overrides without overwriting the desired choices, so toggling
 * it back restores every earlier setting. Nothing here touches the project
 * document, export materials or the undo stack.
 */

export type MeshDisplayMode = 'solid' | 'solid-wireframe' | 'wireframe'
export type WireDisplayMode = Exclude<MeshDisplayMode, 'solid'>

export type ViewportOverlay =
  | 'helpers'
  | 'references'
  | 'selection'
  | 'rig'
  | 'motion'

export const VIEWPORT_OVERLAYS: readonly ViewportOverlay[] = [
  'helpers',
  'references',
  'selection',
  'rig',
  'motion',
]

export type EdgeScope = 'all' | 'selection'
export type OccludedEdgeMode = 'hidden' | 'dimmed' | 'visible'

export interface EdgeDisplayStyle {
  readonly color: string
  /** 0..1 line opacity. */
  readonly opacity: number
  /** Supported line thickness multiplier; clamped into [EDGE_WIDTH_MIN, EDGE_WIDTH_MAX]. */
  readonly width: number
  readonly scope: EdgeScope
  readonly occluded: OccludedEdgeMode
}

export const EDGE_WIDTH_MIN = 0.25
export const EDGE_WIDTH_MAX = 8

export const DEFAULT_EDGE_DISPLAY_STYLE: EdgeDisplayStyle = {
  color: '#1f2933',
  opacity: 1,
  width: 1,
  scope: 'all',
  occluded: 'hidden',
}

export interface ViewportDisplayState {
  readonly meshMode: MeshDisplayMode
  /** Last non-Solid mode, used by the one-click Wireframe toggle. */
  readonly lastWireMode: WireDisplayMode
  readonly xray: boolean
  readonly grid: boolean
  readonly bones: boolean
  readonly overlays: Readonly<Record<ViewportOverlay, boolean>>
  readonly editorOverrides: boolean
  readonly edge: EdgeDisplayStyle
  readonly cleanView: boolean
}

/** Desired preferences before Clean View masking. */
export interface DesiredViewportDisplay {
  readonly meshMode: MeshDisplayMode
  readonly xray: boolean
  readonly grid: boolean
  readonly bones: boolean
  readonly overlays: Readonly<Record<ViewportOverlay, boolean>>
  readonly editorOverrides: boolean
  readonly edge: EdgeDisplayStyle
}

/** Effective values the viewport should render right now. */
export interface EffectiveViewportDisplay extends DesiredViewportDisplay {
  readonly cleanView: boolean
}

function allOverlaysOff(): Readonly<Record<ViewportOverlay, boolean>> {
  return {
    helpers: false,
    references: false,
    selection: false,
    rig: false,
    motion: false,
  }
}

export function createViewportDisplayState(): ViewportDisplayState {
  return {
    meshMode: 'solid',
    lastWireMode: 'solid-wireframe',
    xray: false,
    grid: true,
    bones: false,
    overlays: allOverlaysOff(),
    editorOverrides: false,
    edge: { ...DEFAULT_EDGE_DISPLAY_STYLE },
    cleanView: false,
  }
}

export type ViewportDisplayAction =
  | { readonly type: 'set-mesh-mode'; readonly mode: MeshDisplayMode }
  | { readonly type: 'toggle-wireframe' }
  | { readonly type: 'set-xray'; readonly enabled: boolean }
  | { readonly type: 'toggle-xray' }
  | { readonly type: 'set-grid'; readonly enabled: boolean }
  | { readonly type: 'toggle-grid' }
  | { readonly type: 'set-bones'; readonly enabled: boolean }
  | { readonly type: 'toggle-bones' }
  /** Reveal pivot-derived rig display without changing other preferences. */
  | { readonly type: 'reveal-rig' }
  | { readonly type: 'set-overlay'; readonly overlay: ViewportOverlay; readonly enabled: boolean }
  | { readonly type: 'toggle-overlay'; readonly overlay: ViewportOverlay }
  | { readonly type: 'set-editor-overrides'; readonly enabled: boolean }
  | { readonly type: 'toggle-editor-overrides' }
  | { readonly type: 'set-edge-style'; readonly patch: Partial<EdgeDisplayStyle> }
  | { readonly type: 'set-clean-view'; readonly enabled: boolean }
  | { readonly type: 'toggle-clean-view' }
  | { readonly type: 'reset-display' }

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function applyEdgePatch(
  edge: EdgeDisplayStyle,
  patch: Partial<EdgeDisplayStyle>,
): EdgeDisplayStyle {
  const color =
    typeof patch.color === 'string' && patch.color.trim() !== ''
      ? patch.color
      : edge.color
  const opacity =
    typeof patch.opacity === 'number' && Number.isFinite(patch.opacity)
      ? clamp(patch.opacity, 0, 1)
      : edge.opacity
  const width =
    typeof patch.width === 'number' && Number.isFinite(patch.width)
      ? clamp(patch.width, EDGE_WIDTH_MIN, EDGE_WIDTH_MAX)
      : edge.width
  const scope =
    patch.scope === 'all' || patch.scope === 'selection'
      ? patch.scope
      : edge.scope
  const occluded =
    patch.occluded === 'hidden' ||
    patch.occluded === 'dimmed' ||
    patch.occluded === 'visible'
      ? patch.occluded
      : edge.occluded
  if (
    color === edge.color &&
    opacity === edge.opacity &&
    width === edge.width &&
    scope === edge.scope &&
    occluded === edge.occluded
  ) {
    return edge
  }
  return { color, opacity, width, scope, occluded }
}

export function reduceViewportDisplay(
  state: ViewportDisplayState,
  action: ViewportDisplayAction,
): ViewportDisplayState {
  switch (action.type) {
    case 'set-mesh-mode':
      if (action.mode === 'solid') {
        return state.meshMode === 'solid' ? state : { ...state, meshMode: 'solid' }
      }
      if (
        state.meshMode === action.mode &&
        state.lastWireMode === action.mode
      ) {
        return state
      }
      return { ...state, meshMode: action.mode, lastWireMode: action.mode }
    case 'toggle-wireframe':
      if (state.meshMode === 'solid') {
        return {
          ...state,
          meshMode: state.lastWireMode,
          lastWireMode: state.lastWireMode,
        }
      }
      return { ...state, meshMode: 'solid' }
    case 'set-xray':
      return state.xray === action.enabled
        ? state
        : { ...state, xray: action.enabled }
    case 'toggle-xray':
      return { ...state, xray: !state.xray }
    case 'set-grid':
      return state.grid === action.enabled
        ? state
        : { ...state, grid: action.enabled }
    case 'toggle-grid':
      return { ...state, grid: !state.grid }
    case 'set-bones':
      return state.bones === action.enabled
        ? state
        : { ...state, bones: action.enabled }
    case 'toggle-bones':
      return { ...state, bones: !state.bones }
    case 'reveal-rig':
      if (state.bones && state.overlays.rig) return state
      return {
        ...state,
        bones: true,
        overlays: state.overlays.rig
          ? state.overlays
          : { ...state.overlays, rig: true },
      }
    case 'set-overlay':
      if (!VIEWPORT_OVERLAYS.includes(action.overlay)) {
        return state
      }
      if (state.overlays[action.overlay] === action.enabled) {
        return state
      }
      return {
        ...state,
        overlays: { ...state.overlays, [action.overlay]: action.enabled },
      }
    case 'toggle-overlay':
      if (!VIEWPORT_OVERLAYS.includes(action.overlay)) {
        return state
      }
      return {
        ...state,
        overlays: {
          ...state.overlays,
          [action.overlay]: !state.overlays[action.overlay],
        },
      }
    case 'set-editor-overrides':
      return state.editorOverrides === action.enabled
        ? state
        : { ...state, editorOverrides: action.enabled }
    case 'toggle-editor-overrides':
      return { ...state, editorOverrides: !state.editorOverrides }
    case 'set-edge-style': {
      const edge = applyEdgePatch(state.edge, action.patch)
      return edge === state.edge ? state : { ...state, edge }
    }
    case 'set-clean-view':
      return state.cleanView === action.enabled
        ? state
        : { ...state, cleanView: action.enabled }
    case 'toggle-clean-view':
      return { ...state, cleanView: !state.cleanView }
    case 'reset-display':
      return createViewportDisplayState()
  }
}

/** The user's desired preferences, independent of Clean View. */
export function desiredViewportDisplay(
  state: ViewportDisplayState,
): DesiredViewportDisplay {
  return {
    meshMode: state.meshMode,
    xray: state.xray,
    grid: state.grid,
    bones: state.bones,
    overlays: state.overlays,
    editorOverrides: state.editorOverrides,
    edge: state.edge,
  }
}

/**
 * Effective values after Clean View masking. Wireframe mesh display and edge
 * style stay effective; grid, X-Ray, bones, overlays and editor shading
 * overrides are masked until Clean View exits, without changing desired.
 */
export function effectiveViewportDisplay(
  state: ViewportDisplayState,
): EffectiveViewportDisplay {
  const desired = desiredViewportDisplay(state)
  if (!state.cleanView) {
    return { ...desired, cleanView: false }
  }
  return {
    ...desired,
    cleanView: true,
    xray: false,
    grid: false,
    bones: false,
    overlays: allOverlaysOff(),
    editorOverrides: false,
  }
}
