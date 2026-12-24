/**
 * Bind-space editing-mode panel (S3).
 *
 * App wiring contract (App mounts this in the Animate→Rig surface via
 * `appBindSpaceEdit` helpers; authoring props are optional for back-compat):
 * - Host state: `mode: SkinEditSpaceMode` ('bind-space' | 'posed-preview')
 *   plus the host's posed-preview flag. Toggling to posed preview must
 *   drop any uncommitted plan (cancel).
 * - Planning: `planBindSpaceVertexEdit(document, partId, edits, { mode, posed })`
 *   from `../editor/bindSpaceEdit`. While a plan exists, render
 *   `plan.previewDocument` as the preview.
 * - Commit: `onApplyPlan(plan)` → host runs
 *   `session.apply(bindSpaceEdit(plan), 'Bind-space edit …')` (one undo step).
 * - Cancel: `onCancelPlan()` → host drops the plan (preview discarded).
 * In posed-preview mode the panel refuses edits with an explicit notice;
 * the planner enforces the same refusal even if a caller bypasses the UI.
 */
import { useEffect, useState } from 'react'
import type {
  BindSpaceEditPlan, BindSpaceVertexEdit, SkinEditSpaceMode,
} from '../editor/bindSpaceEdit'
import { allFinitePosition, type BindSpaceVertexOption } from './appBindSpaceEdit'

export interface BindSpaceEditPanelProps {
  /** Skinned part being edited, for labels. */
  partId: string
  /** Active editing mode owned by the host. */
  mode: SkinEditSpaceMode
  /** Switch modes; switching to posed-preview cancels any pending plan. */
  onModeChange(mode: SkinEditSpaceMode): void
  /** Current uncommitted plan (preview shown by the host), or null. */
  plan: BindSpaceEditPlan | null
  /** Commit the plan as one undoable session edit. */
  onApplyPlan(plan: BindSpaceEditPlan): void
  /** Discard the plan and its preview. */
  onCancelPlan(): void
  /** Optional authoring: vertices of the target part the host can plan edits for. */
  vertices?: readonly BindSpaceVertexOption[]
  /** Host builds/plans from one authored draft edit (host owns plan state). */
  onAuthorEdit?: (edit: BindSpaceVertexEdit) => void
  /** Host refusal reason when no skinned part is targetable. */
  disabledReason?: string | null
  /** Host preview summary derived from plan.previewDocument. */
  previewSummary?: string | null
}

export function BindSpaceEditPanel({
  partId,
  mode,
  onModeChange,
  plan,
  onApplyPlan,
  onCancelPlan,
  vertices,
  onAuthorEdit,
  disabledReason,
  previewSummary,
}: BindSpaceEditPanelProps) {
  const posed = mode === 'posed-preview'
  const [vertexId, setVertexId] = useState(vertices?.[0]?.id ?? '')
  const [draft, setDraft] = useState<{ x: string; y: string; z: string }>(() => {
    const p = vertices?.[0]?.position ?? { x: 0, y: 0, z: 0 }
    return { x: String(p.x), y: String(p.y), z: String(p.z) }
  })
  useEffect(() => {
    const first = vertices?.find((v) => v.id === vertexId) ?? vertices?.[0]
    if (first !== undefined) {
      setVertexId(first.id)
      setDraft({ x: String(first.position.x), y: String(first.position.y), z: String(first.position.z) })
    }
    // vertices identity changes per host render; re-sync only on target/part change via id list
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vertices?.map((v) => v.id).join('\u0000')])
  const position = { x: Number(draft.x), y: Number(draft.y), z: Number(draft.z) }
  const draftFinite = draft.x.trim() !== '' && draft.y.trim() !== '' && draft.z.trim() !== '' && allFinitePosition(position)
  const canAuthor = onAuthorEdit !== undefined && !posed && vertexId !== '' && draftFinite
  return (
    <section aria-label="Bind-space editing">
      <h2>Bind-space editing</h2>
      <p>
        Part <code>{partId}</code>
      </p>
      <div role="group" aria-label="Editing mode">
        <button
          type="button"
          aria-pressed={!posed}
          disabled={!posed}
          onClick={() => onModeChange('bind-space')}
        >
          Bind space
        </button>
        <button
          type="button"
          aria-pressed={posed}
          disabled={posed}
          onClick={() => onModeChange('posed-preview')}
        >
          Posed preview
        </button>
      </div>
      {posed ? (
        <p>Posed preview is active: rest-space (bind-space) vertex edits are refused until you return to bind space.</p>
      ) : null}
      {disabledReason ? <p role="status">{disabledReason}</p> : null}
      {onAuthorEdit !== undefined ? (
        <fieldset>
          <legend>Rest vertex position (bind space)</legend>
          <label>
            Vertex{' '}
            <select
              aria-label="Bind-space vertex"
              value={vertexId}
              disabled={posed || vertices === undefined || vertices.length === 0}
              onChange={(event) => {
                const next = vertices?.find((v) => v.id === event.target.value)
                setVertexId(event.target.value)
                if (next !== undefined) {
                  setDraft({
                    x: String(next.position.x), y: String(next.position.y), z: String(next.position.z),
                  })
                }
              }}
            >
              {(vertices ?? []).map((v) => (
                <option key={v.id} value={v.id}>{v.id}</option>
              ))}
            </select>
          </label>
          {(['x', 'y', 'z'] as const).map((axis) => (
            <label key={axis}>
              {axis.toUpperCase()}{' '}
              <input
                type="number" step="0.1"
                aria-label={`Bind-space rest ${axis.toUpperCase()}`}
                value={draft[axis]}
                disabled={posed}
                onChange={(event) => setDraft((d) => ({ ...d, [axis]: event.target.value }))}
              />
            </label>
          ))}
          {!draftFinite ? (
            <p role="status">Enter a finite rest position (x, y, z) for the selected vertex.</p>
          ) : null}
          <button
            type="button"
            disabled={!canAuthor}
            onClick={() => onAuthorEdit?.({ vertexId, position })}
          >
            Preview bind-space edit
          </button>
        </fieldset>
      ) : null}
      {previewSummary ? <p role="status">{previewSummary}</p> : null}
      {plan === null ? (
        <p>No pending bind-space edits.</p>
      ) : (
        <div>
          <ul>
            {plan.edits.map((edit) => (
              <li key={edit.vertexId}>
                {edit.vertexId}: ({edit.position.x}, {edit.position.y}, {edit.position.z})
              </li>
            ))}
          </ul>
          {plan.errors.map((error) => (
            <p key={error} role="alert">{error}</p>
          ))}
          <button
            type="button"
            disabled={!plan.ok || posed}
            onClick={() => onApplyPlan(plan)}
          >
            Apply bind-space edits
          </button>
          <button type="button" onClick={onCancelPlan}>
            Cancel
          </button>
        </div>
      )}
    </section>
  )
}
