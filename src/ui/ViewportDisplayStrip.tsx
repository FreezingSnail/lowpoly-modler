import {
  useId,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import {
  EDGE_WIDTH_MAX,
  EDGE_WIDTH_MIN,
  VIEWPORT_OVERLAYS,
  type EdgeDisplayStyle,
  type EdgeScope,
  type MeshDisplayMode,
  type OccludedEdgeMode,
  type ViewportDisplayAction,
  type ViewportDisplayState,
  type ViewportOverlay,
} from './viewportDisplay'
import {
  DEFAULT_RIG_VIEWPORT_PREFERENCES,
  RIG_BONE_STYLES,
  RIG_BONE_STYLE_LABELS,
  isRigBoneStyle,
  type RigViewportPreferences,
  type RigViewportPreferencesPatch,
  type RigDisplayScope,
} from '../viewport/rigViewport'
import './ViewportDisplayStrip.css'

/** Minimum viewport width where the strip must stay fully usable. */
export const VIEWPORT_DISPLAY_MIN_WIDTH_PX = 480

export const MESH_DISPLAY_MODES: readonly MeshDisplayMode[] = [
  'solid',
  'solid-wireframe',
  'wireframe',
]

export const MESH_DISPLAY_MODE_LABELS: Readonly<Record<MeshDisplayMode, string>> = {
  solid: 'Solid',
  'solid-wireframe': 'Solid + Wireframe',
  wireframe: 'Wireframe Only',
}

export const VIEWPORT_OVERLAY_LABELS: Readonly<Record<ViewportOverlay, string>> = {
  helpers: 'Helpers',
  references: 'References',
  selection: 'Selection',
  rig: 'Rig',
  motion: 'Motion',
}

export const EDGE_SCOPE_LABELS: Readonly<Record<EdgeScope, string>> = {
  all: 'All edges',
  selection: 'Selection only',
}

export const OCCLUDED_EDGE_LABELS: Readonly<Record<OccludedEdgeMode, string>> = {
  hidden: 'Hidden',
  dimmed: 'Dimmed',
  visible: 'Visible',
}

export interface ViewportDisplayCapabilities {
  readonly xray: boolean
  readonly grid: boolean
  readonly edges: boolean
  readonly bones: boolean
  readonly overlays: boolean
  readonly cleanView: boolean
}

/**
 * Controls are offered by default; callers pass capability overrides while
 * the corresponding viewport handlers are not connected yet.
 */
export const DEFAULT_VIEWPORT_DISPLAY_CAPABILITIES: ViewportDisplayCapabilities = {
  xray: true,
  grid: true,
  edges: true,
  bones: true,
  overlays: true,
  cleanView: true,
}

export type ViewportDisplayMenuId = 'mode' | 'options'

export type ViewportDisplayMenuEvent =
  | { readonly type: 'toggle'; readonly menu: ViewportDisplayMenuId }
  | { readonly type: 'close'; readonly menu?: ViewportDisplayMenuId }
  | { readonly type: 'escape' }

export interface ViewportDisplayMenuState {
  readonly open: ViewportDisplayMenuId | null
  /** Trigger that must receive focus after this transition, if any. */
  readonly returnFocus: ViewportDisplayMenuId | null
}

export function nextViewportDisplayMenu(
  current: ViewportDisplayMenuId | null,
  event: ViewportDisplayMenuEvent,
): ViewportDisplayMenuState {
  switch (event.type) {
    case 'toggle':
      return current === event.menu
        ? { open: null, returnFocus: null }
        : { open: event.menu, returnFocus: null }
    case 'close':
      return { open: null, returnFocus: event.menu ?? null }
    case 'escape':
      return current === null
        ? { open: null, returnFocus: null }
        : { open: null, returnFocus: current }
  }
}

export function isViewportDisplayEscapeKey(key: string): boolean {
  return key === 'Escape'
}

export interface ViewportDisplayStripProps {
  readonly state: ViewportDisplayState
  readonly onAction: (action: ViewportDisplayAction) => void
  readonly capabilities?: Partial<ViewportDisplayCapabilities>
  readonly initiallyOpenMenu?: ViewportDisplayMenuId | null
  /** vxdf.7 session-only rig overlay preferences (style/X-Ray/toggles). */
  readonly rigPreferences?: RigViewportPreferences
  readonly onRigPreferencesChange?: (
    patch: RigViewportPreferencesPatch,
  ) => void
  readonly rigDisplayScope?: RigDisplayScope
  readonly selectedRigScope?: Extract<RigDisplayScope, { kind: 'hierarchy' }> | null
  readonly onRigDisplayScopeChange?: (scope: RigDisplayScope) => void
  /** X2: existing viewport frame paths; rendered only when handlers given. */
  readonly onFrameSelection?: () => void
  readonly onFrameScene?: () => void
  readonly canFrameSelection?: boolean
  readonly canFrameScene?: boolean
  /** X2: transient solo layer; rendered only when handler given. */
  readonly soloActive?: boolean
  readonly canSolo?: boolean
  /** Why Solo is disabled (Render / no target / empty / hidden), if known. */
  readonly soloDisabledReason?: string | null
  readonly soloTargetLabel?: string | null
  readonly onToggleSolo?: () => void
  /** X3: sun-dial disclosure in the View strip; handler-gated like X2. */
  readonly lightingDialOpen?: boolean
  readonly onToggleLightingDial?: () => void
  /** X3: clears stored workspace layout prefs; rendered in Options only. */
  readonly onResetWorkspaceLayout?: () => void
  /** X3: why Reset is disabled (e.g. newer-version prefs), if known. */
  readonly resetWorkspaceLayoutDisabledReason?: string | null
}

export default function ViewportDisplayStrip({
  state,
  onAction,
  capabilities,
  initiallyOpenMenu = null,
  rigPreferences,
  onRigPreferencesChange,
  rigDisplayScope = { kind: 'all' },
  selectedRigScope = null,
  onRigDisplayScopeChange,
  onFrameSelection,
  onFrameScene,
  canFrameSelection = false,
  canFrameScene = false,
  soloActive = false,
  canSolo = false,
  soloDisabledReason = null,
  soloTargetLabel = null,
  onToggleSolo,
  lightingDialOpen = true,
  onToggleLightingDial,
  onResetWorkspaceLayout,
  resetWorkspaceLayoutDisabledReason = null,
}: ViewportDisplayStripProps) {
  const caps: ViewportDisplayCapabilities = {
    ...DEFAULT_VIEWPORT_DISPLAY_CAPABILITIES,
    ...capabilities,
  }
  const [openMenu, setOpenMenu] = useState<ViewportDisplayMenuId | null>(
    initiallyOpenMenu,
  )
  const modeTriggerRef = useRef<HTMLButtonElement | null>(null)
  const optionsTriggerRef = useRef<HTMLButtonElement | null>(null)
  const id = useId()
  const modeMenuId = `${id}-mode-menu`
  const optionsPanelId = `${id}-options`

  const focusMenuTrigger = (menu: ViewportDisplayMenuId) => {
    if (menu === 'mode') {
      modeTriggerRef.current?.focus()
    } else {
      optionsTriggerRef.current?.focus()
    }
  }

  const applyMenuEvent = (event: ViewportDisplayMenuEvent) => {
    const next = nextViewportDisplayMenu(openMenu, event)
    setOpenMenu(next.open)
    if (next.returnFocus !== null) {
      focusMenuTrigger(next.returnFocus)
    }
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isViewportDisplayEscapeKey(event.key) || openMenu === null) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    applyMenuEvent({ type: 'escape' })
  }

  const setEdgeStyle = (patch: Partial<EdgeDisplayStyle>) => {
    onAction({ type: 'set-edge-style', patch })
  }

  const rig = rigPreferences ?? DEFAULT_RIG_VIEWPORT_PREFERENCES
  const setRigPreferences = (patch: RigViewportPreferencesPatch) => {
    onRigPreferencesChange?.(patch)
  }

  return (
    <div
      className="viewport-display-strip"
      role="group"
      aria-label="Viewport display controls"
      data-viewport-display-strip=""
      data-mesh-mode={state.meshMode}
      data-wire-mode={state.lastWireMode}
      data-clean-view={state.cleanView ? 'true' : 'false'}
      data-solo={soloActive ? 'true' : 'false'}
      data-lighting-dial-open={
        onToggleLightingDial !== undefined
          ? lightingDialOpen
            ? 'true'
            : 'false'
          : undefined
      }
      data-capability-xray={caps.xray ? 'true' : 'false'}
      data-capability-grid={caps.grid ? 'true' : 'false'}
      data-capability-edges={caps.edges ? 'true' : 'false'}
      data-capability-bones={caps.bones ? 'true' : 'false'}
      data-capability-overlays={caps.overlays ? 'true' : 'false'}
      data-capability-clean-view={caps.cleanView ? 'true' : 'false'}
      onKeyDown={handleKeyDown}
    >
      <button
        type="button"
        className="viewport-display-strip__button viewport-display-strip__button--wireframe"
        data-viewport-display-wireframe=""
        aria-pressed={state.meshMode !== 'solid'}
        title={
          state.meshMode === 'solid'
            ? `Turn wireframe on (${MESH_DISPLAY_MODE_LABELS[state.lastWireMode]})`
            : 'Return to Solid display'
        }
        onClick={() => onAction({ type: 'toggle-wireframe' })}
      >
        Wireframe
      </button>

      <span className="viewport-display-strip__anchor viewport-display-strip__anchor--mode">
        <button
          ref={modeTriggerRef}
          type="button"
          className="viewport-display-strip__button viewport-display-strip__mode-trigger"
          data-viewport-display-mode-trigger=""
          aria-haspopup="menu"
          aria-expanded={openMenu === 'mode'}
          aria-controls={modeMenuId}
          aria-label={`Mesh display mode: ${MESH_DISPLAY_MODE_LABELS[state.meshMode]}`}
          onClick={() => applyMenuEvent({ type: 'toggle', menu: 'mode' })}
        >
          <span>{MESH_DISPLAY_MODE_LABELS[state.meshMode]}</span>
          <span aria-hidden="true"> ▾</span>
        </button>
        {openMenu === 'mode' && (
          <div
            id={modeMenuId}
            className="viewport-display-strip__menu viewport-display-strip__menu--mode"
            role="menu"
            aria-label="Mesh display mode"
            data-viewport-display-mode-menu=""
          >
            {MESH_DISPLAY_MODES.map((mode) => (
              <button
                key={mode}
                type="button"
                role="menuitemradio"
                aria-checked={state.meshMode === mode}
                className="viewport-display-strip__menu-item"
                data-viewport-display-mode-option={mode}
                onClick={() => {
                  onAction({ type: 'set-mesh-mode', mode })
                  applyMenuEvent({ type: 'close', menu: 'mode' })
                }}
              >
                {MESH_DISPLAY_MODE_LABELS[mode]}
              </button>
            ))}
          </div>
        )}
      </span>

      <button
        type="button"
        className="viewport-display-strip__button viewport-display-strip__button--clean"
        data-viewport-display-clean-view=""
        aria-pressed={state.cleanView}
        disabled={!caps.cleanView}
        title={
          caps.cleanView
            ? state.cleanView
              ? 'Return to the editing view'
              : 'Hide editor overlays'
            : 'Clean View is not available yet'
        }
        onClick={() => onAction({ type: 'toggle-clean-view' })}
      >
        {state.cleanView ? 'Exit Clean View' : 'Clean View'}
      </button>

      {onToggleLightingDial !== undefined && (
        <button
          type="button"
          className="viewport-display-strip__button viewport-display-strip__button--lighting"
          data-viewport-display-lighting=""
          aria-expanded={lightingDialOpen}
          title={
            lightingDialOpen
              ? 'Hide the sun dial in the viewport corner (monitor stays available)'
              : 'Show the sun dial in the viewport corner'
          }
          onClick={onToggleLightingDial}
        >
          <span>Lighting</span>
          <span aria-hidden="true">{lightingDialOpen ? ' ▾' : ' ▸'}</span>
        </button>
      )}

      {onFrameSelection !== undefined && (
        <button
          type="button"
          className="viewport-display-strip__button viewport-display-strip__button--frame-selection"
          data-viewport-display-frame-selection=""
          disabled={!canFrameSelection && !canFrameScene}
          title={
            canFrameSelection
              ? 'Center the selected part or group in the viewport'
              : 'No selection — frames the scene instead'
          }
          onClick={onFrameSelection}
        >
          Frame selection
        </button>
      )}
      {onFrameScene !== undefined && (
        <button
          type="button"
          className="viewport-display-strip__button viewport-display-strip__button--frame-scene"
          data-viewport-display-frame-scene=""
          disabled={!canFrameScene}
          title="Center visible geometry in the viewport"
          onClick={onFrameScene}
        >
          Frame scene
        </button>
      )}
      {onToggleSolo !== undefined && (
        <button
          type="button"
          className="viewport-display-strip__button viewport-display-strip__button--solo"
          data-viewport-display-solo=""
          aria-pressed={soloActive}
          disabled={!soloActive && !canSolo}
          title={
            soloActive
              ? `Exit Solo${soloTargetLabel ? ` (${soloTargetLabel})` : ''} — restore the previous visible set`
              : canSolo
                ? 'Show only the selected part or group temporarily'
                : (soloDisabledReason ?? 'Select a part or group to solo')
          }
          onClick={onToggleSolo}
        >
          {soloActive ? 'Exit Solo' : 'Solo'}
        </button>
      )}
      {soloActive && onToggleSolo !== undefined && (
        <span
          className="viewport-display-strip__solo-hint"
          role="status"
          data-viewport-display-solo-hint=""
        >
          Solo masks the viewport only — masked parts can still be edited
          from the tree/fields
        </span>
      )}

      <span className="viewport-display-strip__anchor viewport-display-strip__anchor--options">
        <button
          ref={optionsTriggerRef}
          type="button"
          className="viewport-display-strip__button viewport-display-strip__options-trigger"
          data-viewport-display-options-trigger=""
          aria-haspopup="dialog"
          aria-expanded={openMenu === 'options'}
          aria-controls={optionsPanelId}
          aria-label="Display options"
          onClick={() => applyMenuEvent({ type: 'toggle', menu: 'options' })}
        >
          <span>Options</span>
          <span aria-hidden="true"> ▾</span>
        </button>
        {openMenu === 'options' && (
          <div
            id={optionsPanelId}
            className="viewport-display-strip__menu viewport-display-strip__menu--options"
            role="dialog"
            aria-label="Display options"
            data-viewport-display-options=""
          >
            <div className="viewport-display-strip__toggles">
              <button
                type="button"
                aria-pressed={state.xray}
                disabled={!caps.xray}
                className="viewport-display-strip__toggle"
                data-viewport-display-xray=""
                title={
                  caps.xray
                    ? 'Show surfaces transparently'
                    : 'X-Ray is not available yet'
                }
                onClick={() => onAction({ type: 'toggle-xray' })}
              >
                X-Ray
              </button>
              <button
                type="button"
                aria-pressed={state.grid}
                disabled={!caps.grid}
                className="viewport-display-strip__toggle"
                data-viewport-display-grid=""
                title={
                  caps.grid
                    ? 'Toggle the viewport grid'
                    : 'Grid toggle is not available yet'
                }
                onClick={() => onAction({ type: 'toggle-grid' })}
              >
                Grid
              </button>
              <button
                type="button"
                aria-pressed={state.bones}
                disabled={!caps.bones}
                className="viewport-display-strip__toggle"
                data-viewport-display-bones=""
                title={
                  caps.bones
                    ? 'Show rig bones in the viewport'
                    : 'Bone controls are not available yet'
                }
                onClick={() => onAction({ type: 'toggle-bones' })}
              >
                Bones
              </button>
            </div>

            <fieldset
              className="viewport-display-strip__section"
              disabled={!caps.edges}
            >
              <legend>Edge controls</legend>
              <label className="viewport-display-strip__field">
                <span>Color</span>
                <input
                  type="color"
                  aria-label="Edge color"
                  data-viewport-display-edge-color=""
                  disabled={!caps.edges}
                  value={state.edge.color}
                  onChange={(event) =>
                    setEdgeStyle({ color: event.target.value })
                  }
                />
              </label>
              <label className="viewport-display-strip__field">
                <span>Opacity</span>
                <input
                  type="range"
                  aria-label="Edge opacity"
                  data-viewport-display-edge-opacity=""
                  min={0}
                  max={1}
                  step={0.05}
                  disabled={!caps.edges}
                  value={state.edge.opacity}
                  onChange={(event) => {
                    const opacity = Number(event.target.value)
                    if (Number.isFinite(opacity)) {
                      setEdgeStyle({ opacity })
                    }
                  }}
                />
                <output>{Math.round(state.edge.opacity * 100)}%</output>
              </label>
              <label className="viewport-display-strip__field">
                <span>Width</span>
                <input
                  type="range"
                  aria-label="Edge width"
                  data-viewport-display-edge-width=""
                  min={EDGE_WIDTH_MIN}
                  max={EDGE_WIDTH_MAX}
                  step={0.25}
                  disabled={!caps.edges}
                  value={state.edge.width}
                  onChange={(event) => {
                    const width = Number(event.target.value)
                    if (Number.isFinite(width)) {
                      setEdgeStyle({ width })
                    }
                  }}
                />
                <output>{state.edge.width.toFixed(2)}×</output>
              </label>
              <label className="viewport-display-strip__field">
                <span>Scope</span>
                <select
                  aria-label="Edge scope"
                  data-viewport-display-edge-scope=""
                  disabled={!caps.edges}
                  value={state.edge.scope}
                  onChange={(event) => {
                    const scope: EdgeScope =
                      event.target.value === 'selection' ? 'selection' : 'all'
                    setEdgeStyle({ scope })
                  }}
                >
                  <option value="all">{EDGE_SCOPE_LABELS.all}</option>
                  <option value="selection">
                    {EDGE_SCOPE_LABELS.selection}
                  </option>
                </select>
              </label>
              <label className="viewport-display-strip__field">
                <span>Occluded</span>
                <select
                  aria-label="Occluded edges"
                  data-viewport-display-edge-occluded=""
                  disabled={!caps.edges}
                  value={state.edge.occluded}
                  onChange={(event) => {
                    const occluded: OccludedEdgeMode =
                      event.target.value === 'dimmed' ||
                      event.target.value === 'visible'
                        ? event.target.value
                        : 'hidden'
                    setEdgeStyle({ occluded })
                  }}
                >
                  <option value="hidden">{OCCLUDED_EDGE_LABELS.hidden}</option>
                  <option value="dimmed">{OCCLUDED_EDGE_LABELS.dimmed}</option>
                  <option value="visible">
                    {OCCLUDED_EDGE_LABELS.visible}
                  </option>
                </select>
              </label>
            </fieldset>

            <fieldset
              className="viewport-display-strip__section"
              disabled={!caps.bones}
              data-viewport-display-rig-section=""
            >
              <legend>Rig display</legend>
              <p className="viewport-display-strip__help" data-viewport-display-rig-help="">
                Animated part and group pivots (all animated targets). This is
                separate from Shared Rig controls.
              </p>
              {state.cleanView ? (
                <p role="status" data-viewport-display-rig-masked="clean-view">
                  Clean View is hiding the rig. Use Exit Clean View to see it.
                </p>
              ) : !state.bones || !state.overlays.rig ? (
                <div className="viewport-display-strip__rig-reveal">
                  <p role="status" data-viewport-display-rig-masked="flags">
                    Rig needs both Bones and the Rig overlay.
                  </p>
                  <button
                    type="button"
                    className="viewport-display-strip__toggle"
                    data-viewport-display-reveal-rig=""
                    disabled={!caps.bones || !caps.overlays}
                    title="Enable Bones and the Rig overlay together"
                    onClick={() => onAction({ type: 'reveal-rig' })}
                  >
                    Show animated pivots
                  </button>
                </div>
              ) : (
                <p role="status" data-viewport-display-rig-visible="">
                  {rigDisplayScope.kind === 'all'
                    ? 'Animated pivots are enabled for all animated targets.'
                    : `Animated pivots are limited to hierarchy ${rigDisplayScope.rootJointId}.`}
                </p>
              )}
              <div className="viewport-display-strip__rig-scope" data-viewport-display-rig-scope="">
                <button
                  type="button"
                  className="viewport-display-strip__toggle"
                  data-viewport-display-rig-scope-all=""
                  aria-pressed={rigDisplayScope.kind === 'all'}
                  disabled={rigDisplayScope.kind === 'all'}
                  onClick={() => onRigDisplayScopeChange?.({ kind: 'all' })}
                >
                  All animated targets
                </button>
                <button
                  type="button"
                  className="viewport-display-strip__toggle"
                  data-viewport-display-rig-scope-selected=""
                  aria-pressed={rigDisplayScope.kind === 'hierarchy'}
                  disabled={selectedRigScope === null}
                  title={selectedRigScope === null
                    ? 'Select an animated pivot in the hierarchy first'
                    : `Pin selected hierarchy ${selectedRigScope.rootJointId}`}
                  onClick={() => {
                    if (selectedRigScope !== null) {
                      onRigDisplayScopeChange?.(selectedRigScope)
                    }
                  }}
                >
                  Selected hierarchy
                </button>
                {rigDisplayScope.kind === 'hierarchy' && (
                  <label className="viewport-display-strip__rig-exclude-root">
                    <input
                      type="checkbox"
                      data-viewport-display-rig-exclude-root=""
                      checked={rigDisplayScope.excludeRootPivot}
                      onChange={(event) => onRigDisplayScopeChange?.({
                        ...rigDisplayScope,
                        excludeRootPivot: event.target.checked,
                      })}
                    />
                    Exclude root pivot and its links
                  </label>
                )}
              </div>
              <label className="viewport-display-strip__field">
                <span>Bone style</span>
                <select
                  aria-label="Bone style"
                  data-viewport-display-bone-style=""
                  disabled={!caps.bones}
                  value={rig.style}
                  onChange={(event) => {
                    const value = event.target.value
                    if (isRigBoneStyle(value)) {
                      setRigPreferences({ style: value })
                    }
                  }}
                >
                  {RIG_BONE_STYLES.map((style) => (
                    <option key={style} value={style}>
                      {RIG_BONE_STYLE_LABELS[style]}
                    </option>
                  ))}
                </select>
              </label>
              <div className="viewport-display-strip__toggles">
                <button
                  type="button"
                  aria-pressed={rig.boneXray}
                  disabled={!caps.bones}
                  className="viewport-display-strip__toggle"
                  data-viewport-display-bone-xray=""
                  title="Show rig bones through surfaces"
                  onClick={() =>
                    setRigPreferences({ boneXray: !rig.boneXray })
                  }
                >
                  Bone X-Ray
                </button>
                <button
                  type="button"
                  aria-pressed={rig.showJoints}
                  disabled={!caps.bones}
                  className="viewport-display-strip__toggle"
                  data-viewport-display-bone-joints=""
                  title="Show rig joint markers"
                  onClick={() =>
                    setRigPreferences({ showJoints: !rig.showJoints })
                  }
                >
                  Joints
                </button>
                <button
                  type="button"
                  aria-pressed={rig.showLabels}
                  disabled={!caps.bones}
                  className="viewport-display-strip__toggle"
                  data-viewport-display-bone-names=""
                  title="Show rig joint names"
                  onClick={() =>
                    setRigPreferences({ showLabels: !rig.showLabels })
                  }
                >
                  Names
                </button>
                <button
                  type="button"
                  aria-pressed={rig.showAxes}
                  disabled={!caps.bones}
                  className="viewport-display-strip__toggle"
                  data-viewport-display-bone-axes=""
                  title="Show rig local axes"
                  onClick={() =>
                    setRigPreferences({ showAxes: !rig.showAxes })
                  }
                >
                  Axes
                </button>
              </div>
            </fieldset>

            <fieldset
              className="viewport-display-strip__section"
              disabled={!caps.overlays}
            >
              <legend>Overlays</legend>
              <div className="viewport-display-strip__overlays">
                {VIEWPORT_OVERLAYS.map((overlay) => (
                  <button
                    key={overlay}
                    type="button"
                    aria-pressed={state.overlays[overlay]}
                    disabled={!caps.overlays}
                    className="viewport-display-strip__toggle"
                    data-viewport-display-overlay={overlay}
                    title={
                      caps.overlays
                        ? `Toggle the ${VIEWPORT_OVERLAY_LABELS[overlay]} overlay`
                        : 'Overlay controls are not available yet'
                    }
                    onClick={() =>
                      onAction({ type: 'toggle-overlay', overlay })
                    }
                  >
                    {VIEWPORT_OVERLAY_LABELS[overlay]}
                  </button>
                ))}
              </div>
            </fieldset>

            {onResetWorkspaceLayout !== undefined && (
              <fieldset className="viewport-display-strip__section">
                <legend>Workspace layout</legend>
                <button
                  type="button"
                  className="viewport-display-strip__toggle"
                  data-viewport-display-reset-layout=""
                  disabled={resetWorkspaceLayoutDisabledReason !== null}
                  title={
                    resetWorkspaceLayoutDisabledReason ??
                    'Clear saved panel sizes and collapse states, then restore the default layout'
                  }
                  onClick={() => {
                    onResetWorkspaceLayout()
                    applyMenuEvent({ type: 'close', menu: 'options' })
                  }}
                >
                  Reset workspace layout
                </button>
                <p className="viewport-display-strip__help">
                  {resetWorkspaceLayoutDisabledReason ??
                    'Saved panel sizes are local to this browser, never in the project.'}
                </p>
              </fieldset>
            )}
          </div>
        )}
      </span>
    </div>
  )
}
