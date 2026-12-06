/**
 * Animate-mode Rig pane.
 *
 * The parts tree stays visible beside this panel so a beginner can select a
 * part or shared pivot group, then add, move, attach, or detach it. Every
 * action is routed through App so document edits share the existing session,
 * undo history, and status area.
 */

import type { NodeRecord, ProjectDocument } from '../editor/document'

export interface AnimationRigPanelProps {
  document: ProjectDocument
  selectedNodeId: string | null
  setPivotEnabled: boolean
  attachPending: boolean
  onToggleSetPivot: () => void
  onAddPivot: () => void
  onBeginAttach: () => void
  onCancelAttach: () => void
  onDetach: () => void
}

function selectedNode(
  document: ProjectDocument,
  nodeId: string | null,
): NodeRecord | null {
  if (nodeId === null) {
    return null
  }
  return (
    document.parts.find((part) => part.id === nodeId) ??
    document.groups.find((group) => group.id === nodeId) ??
    null
  )
}

function round(value: number): string {
  return String(Math.round(value * 1000) / 1000)
}

export default function AnimationRigPanel({
  document,
  selectedNodeId,
  setPivotEnabled,
  attachPending,
  onToggleSetPivot,
  onAddPivot,
  onBeginAttach,
  onCancelAttach,
  onDetach,
}: AnimationRigPanelProps) {
  const node = selectedNode(document, selectedNodeId)
  const isPart = node !== null && 'mesh' in node
  const parentName =
    node?.parentGroupId === null || node === null
      ? null
      : document.groups.find((group) => group.id === node.parentGroupId)?.name ??
        null
  const hint =
    node === null
      ? 'Select a part or pivot group in Parts to start rigging.'
      : attachPending
        ? 'Click a group row in Parts to attach the selected node there.'
        : setPivotEnabled
          ? 'Drag the amber pivot handle. Snap applies to the same axes as Move.'
          : 'Set Pivot moves the hinge without moving the mesh. Add Pivot starts an empty shared group.'

  return (
    <section
      className="rig-panel"
      aria-label="Rig controls"
      data-rig-panel=""
      data-rig-node-id={node?.id ?? ''}
      data-rig-node-kind={node === null ? '' : isPart ? 'part' : 'group'}
      data-rig-node-empty={
        node !== null && !isPart
          ? document.parts.some((part) => part.parentGroupId === node.id) ||
            document.groups.some((group) => group.parentGroupId === node.id)
            ? 'false'
            : 'true'
          : ''
      }
      data-set-pivot-enabled={setPivotEnabled ? 'true' : 'false'}
      data-attach-pending={attachPending ? 'true' : 'false'}
    >
      <div className="panel-section-heading">
        <h3>Rig</h3>
        <span className="tool-readout" data-rig-selection>
          {node === null
            ? 'No target'
            : `${isPart ? 'Part' : 'Pivot'} · ${node.name}`}
        </span>
      </div>

      <div className="rig-readout" data-rig-pivot-readout="">
        <span>Pivot</span>
        <code>
          {node === null
            ? '—'
            : `${round(node.pivot.x)}, ${round(node.pivot.y)}, ${round(node.pivot.z)}`}
        </code>
      </div>

      <div className="rig-actions" role="group" aria-label="Rig actions">
        <button type="button" data-add-pivot="" onClick={onAddPivot}>
          Add Pivot
        </button>
        <button
          type="button"
          data-set-pivot-toggle=""
          aria-pressed={setPivotEnabled}
          disabled={node === null}
          onClick={onToggleSetPivot}
        >
          Set Pivot
        </button>
        <button
          type="button"
          data-attach-pivot=""
          aria-pressed={attachPending}
          disabled={node === null}
          onClick={attachPending ? onCancelAttach : onBeginAttach}
        >
          {attachPending ? 'Cancel Attach' : 'Attach to Pivot'}
        </button>
        <button
          type="button"
          data-detach-pivot=""
          disabled={node === null || node.parentGroupId === null}
          onClick={onDetach}
        >
          Detach
        </button>
      </div>

      <p className="rig-hint" data-rig-hint="">
        {hint}
      </p>
      {node !== null && (
        <p className="rig-parent" data-rig-parent="">
          {parentName === null ? 'At scene root' : `Attached to ${parentName}`}
        </p>
      )}
    </section>
  )
}
