/**
 * Animate-mode Rig pane.
 *
 * The parts tree stays visible beside this panel so a beginner can select a
 * part or shared pivot group, then add, move, attach, or detach it. Every
 * action is routed through App so document edits share the existing session,
 * undo history, and status area.
 */

import type { NodeRecord, ProjectDocument } from '../editor/document'
import { useState, type ReactNode } from 'react'
import {
  evaluateSharedRigCompatibility,
  sharedRigBindingNameForLabel,
} from '../editor/sharedRig'

export interface AnimationRigPanelProps {
  document: ProjectDocument
  selectedNodeId: string | null
  setPivotEnabled: boolean
  attachPending: boolean
  preserveMotionOnReparent: boolean
  onPreserveMotionOnReparentChange: (value: boolean) => void
  onToggleSetPivot: () => void
  onAddPivot: () => void
  onBeginAttach: () => void
  onCancelAttach: () => void
  onDetach: () => void
  sharedRigNamespace: string
  onSharedRigNamespaceChange: (value: string) => void
  onCreateSharedRig: () => void
  onReviseSharedRig: () => void
  onClearSharedRig: () => void
  reusablePoseNames?: readonly { id: string; name: string }[]
  onCapturePose?: (name: string, subset: string) => void
  onRemovePose?: (id: string) => void
  onPreviewPose?: (id: string) => void
  onApplyPose?: (id: string) => void
  onMirrorPose?: (id: string, mapping: string) => void
  targetPreview?: ReactNode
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
  preserveMotionOnReparent,
  onPreserveMotionOnReparentChange,
  onToggleSetPivot,
  onAddPivot,
  onBeginAttach,
  onCancelAttach,
  onDetach,
  sharedRigNamespace,
  onSharedRigNamespaceChange,
  onCreateSharedRig,
  onReviseSharedRig,
  onClearSharedRig,
  targetPreview,
  reusablePoseNames = [],
  onCapturePose,
  onRemovePose,
  onPreviewPose,
  onApplyPose,
  onMirrorPose,
}: AnimationRigPanelProps) {
  const [subset, setSubset] = useState('')
  const [poseName, setPoseName] = useState('')
  const [poseId, setPoseId] = useState('')
  const [counterpartMap, setCounterpartMap] = useState('left_arm:right_arm')
  const node = selectedNode(document, selectedNodeId)
  const isPart = node !== null && 'mesh' in node
  const sharedRig = document.sharedRig
  const sharedRigCompatibility = evaluateSharedRigCompatibility(document)
  const selectedIsTopLevelGroup =
    node !== null && !isPart && node.parentGroupId === null
  const sharedRigRootExists =
    sharedRig !== undefined &&
    document.groups.some((group) => group.id === sharedRig.rootGroupId)
  const namespaceSuggestion =
    node !== null && !isPart
      ? sharedRigBindingNameForLabel(node.name)
      : 'rig'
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

      {targetPreview}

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

      <label className="rig-preserve-motion">
        <input
          type="checkbox"
          data-preserve-motion-on-reparent=""
          checked={preserveMotionOnReparent}
          onChange={(event) =>
            onPreserveMotionOnReparentChange(event.target.checked)
          }
        />
        <span>Preserve motion on attach/detach</span>
      </label>

      <div
        className="rig-shared"
        data-shared-rig=""
        data-shared-rig-status={sharedRigCompatibility?.status ?? 'none'}
      >
        <div className="rig-readout">
          <span>Shared Rig</span>
          <code data-shared-rig-readout="">
            {sharedRig === undefined
              ? 'none declared'
              : `${sharedRig.exportNamespace} · ${sharedRigCompatibility?.status ?? ''}`}
          </code>
        </div>
        <label className="rig-shared-namespace">
          <span>Namespace</span>
          <input
            type="text"
            aria-label="Shared rig namespace"
            data-shared-rig-namespace=""
            value={sharedRigNamespace}
            placeholder={
              sharedRig === undefined
                ? namespaceSuggestion
                : 'distinct name to revise'
            }
            onChange={(event) => onSharedRigNamespaceChange(event.target.value)}
          />
        </label>
        {sharedRig === undefined ? (
          <button
            type="button"
            data-create-shared-rig=""
            disabled={!selectedIsTopLevelGroup}
            onClick={onCreateSharedRig}
          >
            Create Shared Rig
          </button>
        ) : (
          <div className="rig-shared-actions">
            <button
              type="button"
              data-revise-shared-rig=""
              disabled={!sharedRigRootExists}
              onClick={onReviseSharedRig}
            >
              Revise Shared Rig
            </button>
            <button
              type="button"
              data-clear-shared-rig=""
              onClick={onClearSharedRig}
            >
              Remove Shared Rig
            </button>
          </div>
        )}
        {sharedRig !== undefined && (
          <p className="rig-shared-bindings" data-shared-rig-bindings="">
            {sharedRig.controls.map((control) => control.bindingName).join(', ')}
          </p>
        )}
        {sharedRigCompatibility !== null &&
          sharedRigCompatibility.status === 'changed' && (
            <ul className="rig-shared-diagnostics" data-shared-rig-diagnostics="">
              {sharedRigCompatibility.diagnostics.map((diagnostic) => (
                <li key={`${diagnostic.groupId}-${diagnostic.kind}-${diagnostic.field ?? ''}`}>
                  {diagnostic.message}
                </li>
              ))}
            </ul>
          )}
      </div>

      {onCapturePose && onPreviewPose && onApplyPose && onMirrorPose && (
        <div className="panel-section" aria-label="Reusable poses">
          <h4>Reusable poses</h4>
          <label>Name<input aria-label="Reusable pose name" value={poseName} onChange={(event) => setPoseName(event.target.value)} /></label>
          <label>Bindings (empty for all)<input value={subset} placeholder="left_arm, right_arm" onChange={(event) => setSubset(event.target.value)} /></label>
          <button type="button" onClick={() => onCapturePose(poseName, subset)} disabled={!sharedRig}>Capture current pose</button>
          <label>Saved pose
            <select aria-label="Saved reusable pose" value={poseId} onChange={(event) => setPoseId(event.target.value)}>
              <option value="">Choose a pose</option>
              {reusablePoseNames.map((pose) => <option key={pose.id} value={pose.id}>{pose.name}</option>)}
            </select>
          </label>
          <label>Mirror pairs (binding:left_binding, ...)
            <input aria-label="Pose mirror binding pairs" value={counterpartMap} onChange={(event) => setCounterpartMap(event.target.value)} />
          </label>
          <div className="panel-button-row">
            <button type="button" disabled={!poseId} onClick={() => onPreviewPose(poseId)}>Preview</button>
            <button type="button" disabled={!poseId} onClick={() => onApplyPose(poseId)}>Apply</button>
            {onRemovePose && <button type="button" disabled={!poseId} onClick={() => {
              onRemovePose(poseId)
              setPoseId('')
            }}>Remove pose</button>}
            <button type="button" disabled={!poseId} onClick={() => onMirrorPose(poseId, counterpartMap)}>Mirror preview</button>
          </div>
        </div>
      )}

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
