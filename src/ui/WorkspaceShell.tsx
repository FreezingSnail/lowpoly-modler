/**
 * Reusable workspace shell and panel separators (vxdf.14).
 *
 * Slots: header, left tools, viewport strip, stage, right inspector, lower
 * dock and status. Sizing math lives in `workspaceLayout.ts`; this component
 * owns only DOM wiring: measurement, pointer/keyboard separators, collapse,
 * restore and focus return. The stage slot stays mounted at one fixed tree
 * position so collapsing or resizing panels never remounts the viewport.
 */

import {
  forwardRef,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import {
  DOCK_SEPARATOR_HEIGHT,
  INSPECTOR_SEPARATOR_WIDTH,
  LEFT_TOOLS_SEPARATOR_WIDTH,
  WORKSPACE_KEYBOARD_STEP,
  WORKSPACE_PANEL_IDS,
  applyPanelDrag,
  applyPanelSeparatorKey,
  createWorkspacePanelState,
  resolveWorkspacePanelLayout,
  setPanelCollapsed,
  togglePanelCollapsed,
  type WorkspacePanelChange,
  type WorkspacePanelId,
  type WorkspacePanelLayout,
  type WorkspacePanelSizeDefaults,
  type WorkspacePanelState,
  type WorkspaceViewportSize,
} from './workspaceLayout'
import './WorkspaceShell.css'

export interface WorkspaceShellLabels {
  readonly header: string
  readonly leftTools: string
  readonly viewportStrip: string
  readonly stage: string
  readonly inspector: string
  readonly dock: string
  readonly status: string
  readonly leftToolsSeparator: string
  readonly inspectorSeparator: string
  readonly dockSeparator: string
}

export const DEFAULT_WORKSPACE_SHELL_LABELS: WorkspaceShellLabels = {
  header: 'Workspace header',
  leftTools: 'Tool rail',
  viewportStrip: 'Viewport display strip',
  stage: '3D viewport',
  inspector: 'Inspector',
  dock: 'Lower dock',
  status: 'Status',
  leftToolsSeparator: 'Resize tool rail',
  inspectorSeparator: 'Resize inspector',
  dockSeparator: 'Resize lower dock',
}

export interface WorkspaceShellProps {
  readonly header?: ReactNode
  readonly leftTools?: ReactNode
  readonly viewportStrip?: ReactNode
  /** Persistent viewport content; kept mounted at one stable tree position. */
  readonly stage: ReactNode
  readonly inspector?: ReactNode
  readonly dock?: ReactNode
  readonly status?: ReactNode
  readonly labels?: Partial<WorkspaceShellLabels>
  /** Controlled panel state; omit to let the shell own its panel state. */
  readonly panelState?: WorkspacePanelState
  readonly defaultPanelSizes?: WorkspacePanelSizeDefaults
  readonly onPanelStateChange?: (
    state: WorkspacePanelState,
    change: WorkspacePanelChange,
  ) => void
  /**
   * Fixed viewport measurement (deterministic tests/SSR). Omit in the app so
   * the shell observes its own shell width and body height.
   */
  readonly viewportSize?: WorkspaceViewportSize
  readonly className?: string
  /** Legacy DOM id for the stable stage (for example `workspace-viewport`). */
  readonly stageElementId?: string
}

export interface WorkspaceShellHandle {
  getPanelState: () => WorkspacePanelState
  getPanelLayout: () => WorkspacePanelLayout
  setPanelCollapsed: (panel: WorkspacePanelId, collapsed: boolean) => void
  togglePanelCollapsed: (panel: WorkspacePanelId) => void
  focusSeparator: (panel: WorkspacePanelId) => void
}

interface SeparatorDrag {
  readonly panel: WorkspacePanelId
  readonly pointerId: number
  readonly startCoordinate: number
  readonly startSize: number
  readonly startState: WorkspacePanelState
}

const EMPTY_VIEWPORT: WorkspaceViewportSize = { width: 0, height: 0 }

function sameViewport(
  a: WorkspaceViewportSize,
  b: WorkspaceViewportSize,
): boolean {
  return a.width === b.width && a.height === b.height
}

export const WorkspaceShell = forwardRef<
  WorkspaceShellHandle,
  WorkspaceShellProps
>(function WorkspaceShell(
  {
    header,
    leftTools,
    viewportStrip,
    stage,
    inspector,
    dock,
    status,
    labels: labelOverrides,
    panelState: controlledPanelState,
    defaultPanelSizes,
    onPanelStateChange,
    viewportSize,
    className,
    stageElementId,
  },
  ref,
) {
  const labels: WorkspaceShellLabels = {
    ...DEFAULT_WORKSPACE_SHELL_LABELS,
    ...labelOverrides,
  }
  const baseId = useId()
  const leftToolsId = `${baseId}-left-tools`
  const stageId = `${baseId}-stage`
  const stageElementDomId = stageElementId ?? stageId
  const inspectorId = `${baseId}-inspector`
  const dockId = `${baseId}-dock`

  const rootRef = useRef<HTMLDivElement | null>(null)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const panelRefs = useRef<Record<WorkspacePanelId, HTMLElement | null>>({
    leftTools: null,
    inspector: null,
    dock: null,
  })
  const separatorRefs = useRef<Record<WorkspacePanelId, HTMLDivElement | null>>(
    {
      leftTools: null,
      inspector: null,
      dock: null,
    },
  )

  const isControlled = controlledPanelState !== undefined
  const [internalState, setInternalState] = useState<WorkspacePanelState>(() =>
    createWorkspacePanelState(defaultPanelSizes),
  )
  const state = controlledPanelState ?? internalState
  const stateRef = useRef(state)
  stateRef.current = state
  const controlledRef = useRef(isControlled)
  controlledRef.current = isControlled
  const changeRef = useRef(onPanelStateChange)
  changeRef.current = onPanelStateChange

  const [measured, setMeasured] =
    useState<WorkspaceViewportSize>(EMPTY_VIEWPORT)
  const overrideWidth = viewportSize?.width
  const overrideHeight = viewportSize?.height
  const hasOverride = viewportSize !== undefined
  const viewport: WorkspaceViewportSize =
    hasOverride && overrideWidth !== undefined && overrideHeight !== undefined
      ? { width: overrideWidth, height: overrideHeight }
      : measured
  const viewportRef = useRef(viewport)
  viewportRef.current = viewport

  const layout = resolveWorkspacePanelLayout(state, viewport)
  const layoutRef = useRef(layout)
  layoutRef.current = layout

  const [resizingPanel, setResizingPanel] =
    useState<WorkspacePanelId | null>(null)
  const dragRef = useRef<SeparatorDrag | null>(null)

  useEffect(() => {
    if (hasOverride || typeof window === 'undefined') {
      return
    }
    const root = rootRef.current
    const body = bodyRef.current
    if (root === null || body === null) {
      return
    }
    const measure = (): void => {
      const next = { width: root.clientWidth, height: body.clientHeight }
      setMeasured((previous) =>
        sameViewport(previous, next) ? previous : next,
      )
    }
    measure()
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure)
      observer.observe(root)
      observer.observe(body)
    } else {
      window.addEventListener('resize', measure)
    }
    return () => {
      if (observer !== null) {
        observer.disconnect()
      } else {
        window.removeEventListener('resize', measure)
      }
    }
  }, [hasOverride, overrideWidth, overrideHeight])

  // Return focus to the separator if a controlled collapse hides the panel
  // while focus is still inside it.
  const previousStateRef = useRef(state)
  useEffect(() => {
    const previous = previousStateRef.current
    previousStateRef.current = state
    if (typeof document === 'undefined') {
      return
    }
    for (const panel of WORKSPACE_PANEL_IDS) {
      if (previous[panel].collapsed || !state[panel].collapsed) {
        continue
      }
      const panelNode = panelRefs.current[panel]
      const active = document.activeElement
      if (
        panelNode !== null &&
        active !== null &&
        panelNode.contains(active)
      ) {
        separatorRefs.current[panel]?.focus()
      }
    }
  }, [state])

  const returnFocusIfInsidePanel = (panel: WorkspacePanelId): void => {
    if (typeof document === 'undefined') {
      return
    }
    const panelNode = panelRefs.current[panel]
    const active = document.activeElement
    if (
      panelNode !== null &&
      active !== null &&
      panelNode.contains(active)
    ) {
      separatorRefs.current[panel]?.focus()
    }
  }

  const commit = (
    nextState: WorkspacePanelState,
    panel: WorkspacePanelId,
    kind: WorkspacePanelChange['kind'],
    force = false,
  ): void => {
    const previous = stateRef.current
    if (!force && nextState === previous) {
      return
    }
    if (kind === 'collapse') {
      returnFocusIfInsidePanel(panel)
    }
    stateRef.current = nextState
    if (!controlledRef.current) {
      setInternalState(nextState)
    }
    changeRef.current?.(nextState, { panel, kind, state: nextState })
  }

  const changeCollapsed = (
    panel: WorkspacePanelId,
    collapsed: boolean,
  ): void => {
    const current = stateRef.current
    const next = setPanelCollapsed(current, panel, collapsed)
    if (next === current) {
      return
    }
    commit(next, panel, collapsed ? 'collapse' : 'restore')
  }

  const toggleCollapsed = (panel: WorkspacePanelId): void => {
    const current = stateRef.current
    const next = togglePanelCollapsed(current, panel)
    if (next === current) {
      return
    }
    commit(next, panel, current[panel].collapsed ? 'restore' : 'collapse')
  }

  useImperativeHandle(ref, () => ({
    getPanelState: () => stateRef.current,
    getPanelLayout: () => layoutRef.current,
    setPanelCollapsed: (panel, collapsed) => {
      changeCollapsed(panel, collapsed)
    },
    togglePanelCollapsed: (panel) => {
      toggleCollapsed(panel)
    },
    focusSeparator: (panel) => {
      separatorRefs.current[panel]?.focus()
    },
  }))

  const separatorCoordinate = (
    panel: WorkspacePanelId,
    event: ReactPointerEvent<HTMLDivElement>,
  ): number => (panel === 'dock' ? event.clientY : event.clientX)

  const finishDrag = (
    panel: WorkspacePanelId,
    event: ReactPointerEvent<HTMLDivElement>,
    releaseCapture: boolean,
  ): void => {
    const drag = dragRef.current
    if (
      drag === null ||
      drag.panel !== panel ||
      drag.pointerId !== event.pointerId
    ) {
      return
    }
    if (
      releaseCapture &&
      event.currentTarget.hasPointerCapture(event.pointerId)
    ) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    dragRef.current = null
    setResizingPanel(null)
  }

  const handlePointerDown =
    (panel: WorkspacePanelId) =>
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      if (event.pointerType === 'mouse' && event.button !== 0) {
        return
      }
      if (stateRef.current[panel].collapsed) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      event.currentTarget.focus({ preventScroll: true })
      event.currentTarget.setPointerCapture(event.pointerId)
      const coordinate = separatorCoordinate(panel, event)
      dragRef.current = {
        panel,
        pointerId: event.pointerId,
        startCoordinate: coordinate,
        startSize: layoutRef.current.sizes[panel],
        startState: stateRef.current,
      }
      setResizingPanel(panel)
    }

  const handlePointerMove =
    (panel: WorkspacePanelId) =>
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      const drag = dragRef.current
      if (
        drag === null ||
        drag.panel !== panel ||
        drag.pointerId !== event.pointerId
      ) {
        return
      }
      event.preventDefault()
      const coordinate = separatorCoordinate(panel, event)
      const next = applyPanelDrag(
        stateRef.current,
        panel,
        drag.startCoordinate,
        coordinate,
        drag.startSize,
        viewportRef.current,
      )
      commit(next, panel, 'resize')
    }

  const handlePointerEnd =
    (panel: WorkspacePanelId, releaseCapture: boolean) =>
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      finishDrag(panel, event, releaseCapture)
    }

  const handleDoubleClick =
    (panel: WorkspacePanelId) =>
    (event: ReactMouseEvent<HTMLDivElement>): void => {
      event.preventDefault()
      event.stopPropagation()
      toggleCollapsed(panel)
    }

  const handleKeyDown =
    (panel: WorkspacePanelId) =>
    (event: ReactKeyboardEvent<HTMLDivElement>): void => {
      const drag = dragRef.current
      if (event.key === 'Escape' && drag !== null && drag.panel === panel) {
        event.preventDefault()
        event.stopPropagation()
        if (event.currentTarget.hasPointerCapture(drag.pointerId)) {
          event.currentTarget.releasePointerCapture(drag.pointerId)
        }
        dragRef.current = null
        setResizingPanel(null)
        commit(drag.startState, panel, 'cancel', true)
        event.currentTarget.focus({ preventScroll: true })
        return
      }
      const step = event.shiftKey
        ? WORKSPACE_KEYBOARD_STEP * 4
        : WORKSPACE_KEYBOARD_STEP
      const result = applyPanelSeparatorKey(
        panel,
        event.key,
        stateRef.current,
        viewportRef.current,
        { step },
      )
      if (result === null) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      if (result.state !== stateRef.current) {
        commit(result.state, panel, result.kind)
      }
    }

  const separator = (
    panel: WorkspacePanelId,
    orientation: 'vertical' | 'horizontal',
  ): ReactNode => {
    const collapsed = state[panel].collapsed
    const bounds = layout.bounds[panel]
    const size = layout.sizes[panel]
    const label =
      panel === 'leftTools'
        ? labels.leftToolsSeparator
        : panel === 'inspector'
          ? labels.inspectorSeparator
          : labels.dockSeparator
    const panelId =
      panel === 'leftTools'
        ? leftToolsId
        : panel === 'inspector'
          ? inspectorId
          : dockId
    return (
      <div
        ref={(node) => {
          separatorRefs.current[panel] = node
        }}
        className={`workspace-shell__separator workspace-shell__separator--${orientation}`}
        role="separator"
        aria-orientation={orientation}
        aria-label={label}
        aria-controls={`${stageElementDomId} ${panelId}`}
        aria-valuemin={collapsed ? 0 : bounds.min}
        aria-valuemax={bounds.max}
        aria-valuenow={size}
        aria-valuetext={collapsed ? 'Collapsed' : `${size} pixels`}
        aria-expanded={!collapsed}
        tabIndex={0}
        title={`${label} · drag, double-click or Enter to ${
          collapsed ? 'restore' : 'collapse'
        }`}
        data-workspace-separator={panel}
        data-sidebar-separator={panel === 'inspector' ? '' : undefined}
        data-collapsed={collapsed ? 'true' : undefined}
        data-resizing={resizingPanel === panel ? 'true' : undefined}
        onPointerDown={handlePointerDown(panel)}
        onPointerMove={handlePointerMove(panel)}
        onPointerUp={handlePointerEnd(panel, true)}
        onPointerCancel={handlePointerEnd(panel, true)}
        onLostPointerCapture={handlePointerEnd(panel, false)}
        onDoubleClick={handleDoubleClick(panel)}
        onKeyDown={handleKeyDown(panel)}
      />
    )
  }

  const shellStyle = {
    '--workspace-left-width': `${layout.sizes.leftTools}px`,
    '--workspace-left-separator-width': `${LEFT_TOOLS_SEPARATOR_WIDTH}px`,
    '--workspace-inspector-width': `${layout.sizes.inspector}px`,
    '--workspace-inspector-separator-width': `${INSPECTOR_SEPARATOR_WIDTH}px`,
    '--workspace-dock-height': `${layout.sizes.dock}px`,
    '--workspace-dock-separator-height': `${DOCK_SEPARATOR_HEIGHT}px`,
  } as CSSProperties

  // `workspace` is the legacy compatibility alias for desktop probes; shell
  // layout remains owned by `.workspace-shell` and scoped App.css rules.
  const classes =
    className === undefined
      ? 'workspace-shell workspace'
      : `workspace-shell workspace ${className}`

  return (
    <div
      ref={rootRef}
      className={classes}
      style={shellStyle}
      data-workspace-shell=""
      data-workspace-width={viewport.width > 0 ? viewport.width : undefined}
      data-workspace-height={viewport.height > 0 ? viewport.height : undefined}
      data-left-tools-width={layout.sizes.leftTools}
      data-left-tools-requested={state.leftTools.requested}
      data-left-tools-collapsed={state.leftTools.collapsed ? 'true' : 'false'}
      data-inspector-width={layout.sizes.inspector}
      data-inspector-requested={state.inspector.requested}
      data-inspector-collapsed={state.inspector.collapsed ? 'true' : 'false'}
      data-dock-height={layout.sizes.dock}
      data-dock-requested={state.dock.requested}
      data-dock-collapsed={state.dock.collapsed ? 'true' : 'false'}
      data-workspace-resizing={resizingPanel ?? undefined}
      data-sidebar-width={layout.sizes.inspector}
      data-sidebar-requested-width={state.inspector.requested}
      data-sidebar-min={layout.bounds.inspector.min}
      data-sidebar-max={layout.bounds.inspector.max}
      data-sidebar-resizing={resizingPanel === 'inspector' ? 'true' : undefined}
    >
      <header
        className="workspace-shell__header"
        data-workspace-slot="header"
        aria-label={labels.header}
      >
        {header}
      </header>
      <div className="workspace-shell__body" ref={bodyRef}>
        <aside
          id={leftToolsId}
          ref={(node) => {
            panelRefs.current.leftTools = node
          }}
          className="workspace-shell__panel workspace-shell__left-tools"
          data-workspace-slot="leftTools"
          data-workspace-panel="leftTools"
          data-collapsed={state.leftTools.collapsed ? 'true' : 'false'}
          aria-label={labels.leftTools}
          hidden={state.leftTools.collapsed}
        >
          {leftTools}
        </aside>
        {separator('leftTools', 'vertical')}
        <div className="workspace-shell__main">
          <div
            className="workspace-shell__viewport-strip"
            data-workspace-slot="viewportStrip"
            role="group"
            aria-label={labels.viewportStrip}
          >
            {viewportStrip}
          </div>
          <div className="workspace-shell__stage-row">
            <section
              id={stageElementDomId}
              className="workspace-shell__stage viewport"
              data-workspace-slot="stage"
              data-workspace-stage=""
              aria-label={labels.stage}
            >
              {stage}
            </section>
            {separator('inspector', 'vertical')}
            <aside
              id={inspectorId}
              ref={(node) => {
                panelRefs.current.inspector = node
              }}
              className="workspace-shell__panel workspace-shell__inspector"
              data-workspace-slot="inspector"
              data-workspace-panel="inspector"
              data-collapsed={state.inspector.collapsed ? 'true' : 'false'}
              aria-label={labels.inspector}
              hidden={state.inspector.collapsed}
            >
              {inspector}
            </aside>
          </div>
          {separator('dock', 'horizontal')}
          <section
            id={dockId}
            ref={(node) => {
              panelRefs.current.dock = node
            }}
            className="workspace-shell__panel workspace-shell__dock"
            data-workspace-slot="dock"
            data-workspace-panel="dock"
            data-collapsed={state.dock.collapsed ? 'true' : 'false'}
            aria-label={labels.dock}
            hidden={state.dock.collapsed}
          >
            {dock}
          </section>
        </div>
      </div>
      {/* X1: not a live region itself — WorkspaceStatusHints owns the single
          operation live region inside this footer, so tool/selection meta
          changes are not announced as operation results. */}
      <footer
        className="workspace-shell__status"
        data-workspace-slot="status"
        aria-label={labels.status}
      >
        {status}
      </footer>
    </div>
  )
})

export default WorkspaceShell
