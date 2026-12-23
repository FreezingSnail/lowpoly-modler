/**
 * Contextual status hints for the workspace shell footer (vxdf.4).
 *
 * Always visible regardless of inspector or tool-rail collapse. Pure copy
 * derived from workspace state; no handlers and no document writes.
 */

import {
  workspaceEditorMode,
  type WorkspaceState,
} from './workspaceState'
import {
  renderReturnDestinationLabel,
  workspaceDestinationLabel,
} from './WorkspaceBar'

export interface WorkspaceStatusHintsProps {
  readonly workspace: WorkspaceState
  readonly toolLabel: string
  readonly selectionLabel: string
  readonly statusMessage: string | null
}

export function workspaceHintText(workspace: WorkspaceState): string {
  if (workspace.workspace === 'render') {
    const destination = renderReturnDestinationLabel(workspace)
    return `Presentation view from ${destination}. Isolate display with Clean View; Exit Render returns to ${destination}.`
  }
  switch (workspace.workspace) {
    case 'model':
      return workspace.modelSubmode === 'shape'
        ? 'Click faces to select; Shift-click toggles faces on the same part. Edit shape actions are in the inspector; 1–3 return to Build transforms.'
        : 'Select parts in the viewport or Parts; Move/Rotate/Resize are in the tool rail (1–3). Edit shape (4) edits faces; Part actions are in the inspector.'
    case 'paint':
      return 'Brushes are in the tool rail; UV/material controls and the 2D canvas are in the viewport; normal baking is in the inspector. 5 stays in Paint.'
    case 'animate':
      return 'Playback and tracks are in the lower timeline dock; rig and key controls are in the inspector beside the viewport. 1–3 pick Move/Rotate/Resize; 6 stays in Animate.'
  }
}

export default function WorkspaceStatusHints({
  workspace,
  toolLabel,
  selectionLabel,
  statusMessage,
}: WorkspaceStatusHintsProps) {
  const editorMode = workspaceEditorMode(workspace)
  return (
    <div
      className="workspace-status-hints"
      data-workspace-status-hints=""
      data-workspace-status-workspace={workspace.workspace}
      data-workspace-status-mode={editorMode}
    >
      <span
        className="workspace-status-hints__workspace"
        data-workspace-status-label=""
      >
        {workspaceDestinationLabel(workspace)}
      </span>
      <span
        className="workspace-status-hints__hint"
        data-workspace-status-hint=""
      >
        {workspaceHintText(workspace)}
      </span>
      <span
        className="workspace-status-hints__meta"
        data-workspace-status-meta=""
      >
        {toolLabel} · {selectionLabel}
      </span>
      <span
        className="workspace-status-hints__shortcuts"
        data-workspace-status-shortcuts=""
        title="1 Move, 2 Rotate, 3 Resize, 4 Edit shape, 5 Paint, 6 Animate"
      >
        1–3 Tool rail · 4 Edit shape · 5 Paint · 6 Animate
      </span>
      {/* X1: the single operation live region. Always mounted (empty when
          idle) so rapid successive operations replace the text and announce
          once with the latest message instead of stacking regions. */}
      <span
        className="workspace-status-hints__status"
        role="status"
        aria-live="polite"
        data-operation-live-region=""
        {...(statusMessage !== null
          ? { 'data-workspace-status-current': '' }
          : {})}
        title={statusMessage ?? undefined}
      >
        {statusMessage ?? ''}
      </span>
    </div>
  )
}
