/**
 * Shared top workspace navigation bar (vxdf.4).
 *
 * Presentation only: it never receives a document/session and cannot dirty
 * a project. Model owns the Object/Shape submodes; Paint, Animate and Render
 * are sibling workspaces. Render keeps an explicit return path and exit
 * control. Existing 1–6 shortcut semantics stay in App; the matching shortcut
 * hints, labels and tooltips stay visible here.
 */

import type {
  ModelSubmode,
  WorkspaceAction,
  WorkspaceState,
} from './workspaceState'
import type { WorkspacePanelId, WorkspacePanelState } from './workspaceLayout'

export interface WorkspaceBarProps {
  readonly workspace: WorkspaceState
  readonly panelState: WorkspacePanelState
  readonly onSelectModelObject: () => void
  readonly onSelectModelShape: () => void
  readonly onTogglePaint: () => void
  readonly onToggleAnimate: () => void
  readonly onSelectRender: () => void
  readonly onReturnFromRender: () => void
  readonly onTogglePanel: (panel: WorkspacePanelId) => void
}

/** Accessible labels for the shell's panel regions and separators. */
export const EDITOR_WORKSPACE_SHELL_LABELS = {
  header: 'Workspace and project header',
  leftTools: 'Workspace tool rail',
  viewportStrip: 'Viewport display strip',
  stage: '3D viewport stage',
  inspector: 'Hierarchy and inspector',
  dock: 'Timeline dock',
  status: 'Status hints',
  leftToolsSeparator: 'Resize tool rail',
  inspectorSeparator: 'Resize hierarchy and inspector',
  dockSeparator: 'Resize timeline dock',
} as const

export function workspaceSubmodeLabel(submode: ModelSubmode): string {
  return submode === 'shape' ? 'Shape' : 'Object'
}

/** `Model (Object)` / `Paint` / `Animate` used by return and status copy. */
export function workspaceDestinationLabel(state: WorkspaceState): string {
  switch (state.workspace) {
    case 'model':
      return `Model (${workspaceSubmodeLabel(state.modelSubmode)})`
    case 'paint':
      return 'Paint'
    case 'animate':
      return 'Animate'
    case 'render':
      return `Render (from ${renderReturnDestinationLabel(state)})`
  }
}

export function renderReturnDestinationLabel(state: WorkspaceState): string {
  const destination = state.renderReturn ?? 'model'
  switch (destination) {
    case 'model':
      return `Model (${workspaceSubmodeLabel(state.modelSubmode)})`
    case 'paint':
      return 'Paint'
    case 'animate':
      return 'Animate'
  }
}

/** Workspace action for each top-bar destination (exposed for tests). */
export function workspaceBarActionForDestination(
  destination: 'object' | 'shape' | 'paint' | 'animate' | 'render',
): WorkspaceAction {
  switch (destination) {
    case 'object':
      return { type: 'select-model-submode', submode: 'object' }
    case 'shape':
      return { type: 'select-model-submode', submode: 'shape' }
    case 'paint':
      return { type: 'select-workspace', workspace: 'paint' }
    case 'animate':
      return { type: 'select-workspace', workspace: 'animate' }
    case 'render':
      return { type: 'select-workspace', workspace: 'render' }
  }
}

export default function WorkspaceBar({
  workspace,
  panelState,
  onSelectModelObject,
  onSelectModelShape,
  onTogglePaint,
  onToggleAnimate,
  onSelectRender,
  onReturnFromRender,
  onTogglePanel,
}: WorkspaceBarProps) {
  const objectActive =
    workspace.workspace === 'model' && workspace.modelSubmode === 'object'
  const shapeActive =
    workspace.workspace === 'model' && workspace.modelSubmode === 'shape'
  const paintActive = workspace.workspace === 'paint'
  const animateActive = workspace.workspace === 'animate'
  const renderActive = workspace.workspace === 'render'
  const returnLabel = renderReturnDestinationLabel(workspace)
  const renderHint = renderActive
    ? `Presentation view from ${returnLabel}`
    : 'Render: lights, cameras, output, export and presentation view'

  return (
    <nav
      className="workspace-bar"
      aria-label="Workspaces"
      data-workspace-bar=""
      data-active-workspace={workspace.workspace}
      data-active-model-submode={workspace.modelSubmode}
      data-render-return={workspace.renderReturn ?? ''}
    >
      <div className="workspace-bar__tabs" role="group" aria-label="Workspace selection">
        <div
          className="workspace-bar__model"
          role="group"
          aria-label="Model workspace"
          data-workspace-group="model"
          data-active={workspace.workspace === 'model' ? 'true' : 'false'}
        >
          <span className="mode-control">
            <button
              type="button"
              data-workspace-tab="model"
              data-model-submode="object"
              data-mode="object"
              data-tool="object"
              aria-pressed={objectActive}
              title="Object mode · part actions and transform (Model)"
              onClick={onSelectModelObject}
            >
              Build
            </button>
          </span>
          <span className="mode-control">
            <button
              type="button"
              data-workspace-tab="model"
              data-model-submode="shape"
              data-mode="shape"
              data-tool="shape"
              aria-keyshortcuts="4"
              aria-pressed={shapeActive}
              title="Shape (4) · face, edge and shape actions (Model)"
              onClick={onSelectModelShape}
            >
              Edit shape
            </button>
            <kbd className="mode-shortcut" aria-hidden="true">
              4
            </kbd>
          </span>
          {shapeActive && (
            <button
              type="button"
              className="workspace-bar__done"
              data-shape-done=""
              title="Done editing this shape and return to Build"
              onClick={onSelectModelObject}
            >
              Done
            </button>
          )}
        </div>

        <span className="mode-control">
          <button
            type="button"
            data-workspace-tab="paint"
            data-mode="paint"
            data-tool="paint"
            aria-keyshortcuts="5"
            aria-pressed={paintActive}
            title="Paint (5) · brushes, UVs and baking"
            onClick={onTogglePaint}
          >
            Paint
          </button>
          <kbd className="mode-shortcut" aria-hidden="true">
            5
          </kbd>
        </span>

        <span className="mode-control">
          <button
            type="button"
            data-workspace-tab="animate"
            data-mode="animate"
            data-tool="animate"
            aria-keyshortcuts="6"
            aria-pressed={animateActive}
            title="Animate (6) · animation timeline and rig"
            onClick={onToggleAnimate}
          >
            Animate
          </button>
          <kbd className="mode-shortcut" aria-hidden="true">
            6
          </kbd>
        </span>

        <button
          type="button"
          className="workspace-bar__render-tab"
          data-workspace-tab="render"
          data-tool="render"
          aria-pressed={renderActive}
          aria-label="Render workspace"
          title={renderHint}
          onClick={onSelectRender}
        >
          Render
        </button>
      </div>

      {renderActive && (
        <div
          className="workspace-bar__render-return"
          role="group"
          aria-label="Render return path"
          data-workspace-render-controls=""
        >
          <span
            className="workspace-bar__render-source"
            data-workspace-render-source=""
          >
            Presentation · from {returnLabel}
          </span>
          <button
            type="button"
            data-workspace-render-return=""
            data-workspace-exit-render=""
            aria-label={`Exit Render and return to ${returnLabel}`}
            title={`Exit Render and return to ${returnLabel}`}
            onClick={onReturnFromRender}
          >
            Exit Render → {returnLabel}
          </button>
        </div>
      )}

      <div
        className="workspace-bar__panels"
        role="group"
        aria-label="Workspace panels"
        data-workspace-panel-toggles=""
      >
        <button
          type="button"
          data-workspace-panel-toggle="leftTools"
          aria-expanded={!panelState.leftTools.collapsed}
          aria-label={
            panelState.leftTools.collapsed
              ? 'Show tool rail'
              : 'Hide tool rail'
          }
          title={
            panelState.leftTools.collapsed
              ? 'Show tool rail (keeps its width)'
              : 'Hide tool rail (double-click or Enter on its separator also toggles)'
          }
          onClick={() => onTogglePanel('leftTools')}
        >
          Tools
        </button>
        <button
          type="button"
          data-workspace-panel-toggle="inspector"
          aria-expanded={!panelState.inspector.collapsed}
          aria-label={
            panelState.inspector.collapsed
              ? 'Show hierarchy and inspector'
              : 'Hide hierarchy and inspector'
          }
          title={
            panelState.inspector.collapsed
              ? 'Show hierarchy and inspector (keeps its width)'
              : 'Hide hierarchy and inspector (double-click or Enter on its separator also toggles)'
          }
          onClick={() => onTogglePanel('inspector')}
        >
          Inspector
        </button>
      </div>
    </nav>
  )
}
