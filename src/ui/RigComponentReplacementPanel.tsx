/**
 * R5 UI surface: swap a rigid component on an animated host.
 *
 * App wiring: mount this panel with
 *  - `document` + `revision`/`generation` from the session snapshot,
 *  - `slots` derived from `document.sharedRig.slots`,
 *  - `sources` from My Props / the native picker (each entry carries the
 *    decoded source `ProjectDocument` plus stable `id`/`revision`),
 *  - `onApply(edit, plan)` -> App rebuilds the edit from the live session
 *    (`componentReplacementEdit(plan, { revision, generation, sourceDocument,
 *    sourceRevision, expectedSourceRevision })`) and applies it,
 *  - `onCancel()` -> clear local preview state (document untouched).
 * The panel owns selection + preview planning only; it never mutates the
 * document. A preview is bound to the host revision/generation, document
 * identity and source revision it was taken at; any change clears it, so a
 * stale preview can never be applied.
 */
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import type { ProjectDocument } from '../editor/document'
import type { SharedRigSlot } from '../editor/sharedRig'
import {
  cancelComponentReplacement,
  componentReplacementEdit,
  planComponentReplacement,
  type ComponentReplacementOptions,
  type ComponentReplacementPlan,
} from '../editor/componentReplacement'
import type { DocumentEdit } from '../editor/session'

export interface RigComponentReplacementSource {
  id: string
  name: string
  revision?: number
  kind?: 'project' | 'prop'
  document: ProjectDocument
}

export interface RigComponentReplacementPanelProps {
  document: ProjectDocument
  revision?: number
  generation?: number
  slots?: readonly SharedRigSlot[]
  sources: readonly RigComponentReplacementSource[]
  onApply: (edit: DocumentEdit, plan: ComponentReplacementPlan) => void
  onCancel?: () => void
}

export interface RigComponentReplacementUiState {
  canPreview: boolean
  canApply: boolean
  disabledReason: string | null
  diagnostics: readonly { code: string; message: string }[]
}

/** Pure UI state helper (testable without rendering). */
export function rigComponentReplacementUiState(
  plan: ComponentReplacementPlan | null,
  selectedSlotId: string | null,
  selectedSourceId: string | null,
): RigComponentReplacementUiState {
  if (!selectedSlotId) return { canPreview: false, canApply: false, disabledReason: 'Select a rig slot first', diagnostics: [] }
  if (!selectedSourceId) return { canPreview: false, canApply: false, disabledReason: 'Select a source component (My Props or a picked project)', diagnostics: [] }
  if (plan === null) return { canPreview: true, canApply: false, disabledReason: 'Preview the replacement before applying', diagnostics: [] }
  if (plan.status === 'cancelled') return { canPreview: true, canApply: false, disabledReason: 'Preview was cancelled; preview again to apply', diagnostics: [] }
  return { canPreview: true, canApply: true, disabledReason: null, diagnostics: [] }
}

/**
 * Identity a preview is bound to: host revision + generation + document
 * id + every source id/revision/document id. Any change makes a stored
 * preview stale (the panel clears it and refuses to apply).
 */
export function rigComponentReplacementPreviewKey(input: {
  document: ProjectDocument
  revision?: number
  generation?: number
  sources: readonly RigComponentReplacementSource[]
}): string {
  return [
    input.document.id,
    input.revision ?? '',
    input.generation ?? '',
    input.sources.map((s) => `${s.id}@${s.revision ?? ''}:${s.document.id}`).join('|'),
  ].join(':')
}

export default function RigComponentReplacementPanel(props: RigComponentReplacementPanelProps): ReactElement {
  const slots = props.slots ?? props.document.sharedRig?.slots ?? []
  const [slotId, setSlotId] = useState<string>(slots[0]?.id ?? '')
  const [sourceId, setSourceId] = useState<string>(props.sources[0]?.id ?? '')
  const [preview, setPreview] = useState<ComponentReplacementPlan | null>(null)
  const [previewKey, setPreviewKey] = useState<string | null>(null)
  const [diagnostics, setDiagnostics] = useState<{ code: string; message: string }[]>([])
  const source = useMemo(() => props.sources.find((s) => s.id === sourceId) ?? null, [props.sources, sourceId])
  const currentKey = rigComponentReplacementPreviewKey(props)
  const propsRef = useRef(props)
  propsRef.current = props
  const previewDocRef = useRef<ProjectDocument | null>(null)
  const previewSourcesRef = useRef<readonly RigComponentReplacementSource[] | null>(null)
  const previewStale = preview !== null && (
    previewKey !== currentKey
    || previewDocRef.current !== props.document
    || previewSourcesRef.current !== props.sources
  )
  // Clear any preview taken against an older host/source snapshot.
  useEffect(() => {
    if (preview !== null && (previewKey !== currentKey || previewDocRef.current !== props.document || previewSourcesRef.current !== props.sources)) {
      setPreview(null)
      setPreviewKey(null)
      setDiagnostics([])
    }
  }, [preview, previewKey, currentKey, props.document, props.sources])
  const state = rigComponentReplacementUiState(previewStale ? null : preview, slotId || null, sourceId || null)
  const disabledReason = diagnostics[0]
    ? `${diagnostics[0].code}: ${diagnostics[0].message}`
    : previewStale
      ? 'Preview is stale — host or source changed; preview again'
      : state.disabledReason

  const doPreview = () => {
    if (!source) return
    const live = propsRef.current
    const keyAtPreview = rigComponentReplacementPreviewKey(live)
    const options: ComponentReplacementOptions = {
      slotId, sourceDocument: source.document, sourceKind: source.kind ?? 'project',
      sourceId: source.id, ...(source.revision !== undefined ? { sourceRevision: source.revision, expectedSourceRevision: source.revision } : {}),
      ...(live.revision !== undefined ? { hostRevision: live.revision, previewRevision: live.revision } : {}),
      ...(live.generation !== undefined ? { generation: live.generation, expectedGeneration: live.generation } : {}),
    }
    const result = planComponentReplacement(live.document, options)
    setDiagnostics(result.diagnostics)
    setPreview(result.plan)
    setPreviewKey(result.plan ? keyAtPreview : null)
    previewDocRef.current = result.plan ? live.document : null
    previewSourcesRef.current = result.plan ? live.sources : null
  }
  const doApply = () => {
    if (!preview || previewStale) return
    const live = propsRef.current
    if (rigComponentReplacementPreviewKey(live) !== previewKey || previewDocRef.current !== live.document || previewSourcesRef.current !== live.sources) {
      setPreview(null); setPreviewKey(null); setDiagnostics([])
      return
    }
    const liveSource = live.sources.find((s) => s.id === preview.sourceIdentity.sourceId)
      ?? live.sources.find((s) => s.document.id === preview.sourceIdentity.sourceId)
    props.onApply(componentReplacementEdit(preview, {
      ...(live.revision !== undefined ? { revision: live.revision } : {}),
      ...(live.generation !== undefined ? { generation: live.generation } : {}),
      ...(liveSource !== undefined ? { sourceDocument: liveSource.document } : {}),
      ...(liveSource?.revision !== undefined ? { sourceRevision: liveSource.revision } : {}),
      ...(preview.sourceIdentity.sourceRevision !== undefined ? { expectedSourceRevision: preview.sourceIdentity.sourceRevision } : {}),
    }), preview)
  }
  const doCancel = () => {
    if (preview) cancelComponentReplacement(preview)
    setPreview(null); setPreviewKey(null); setDiagnostics([])
    previewDocRef.current = null; previewSourcesRef.current = null
    props.onCancel?.()
  }
  return (
    <section data-rig-component-replacement>
      <h3>Rigid component replacement</h3>
      <label>Slot{' '}
        <select data-r5-slot value={slotId} onChange={(e) => { setSlotId(e.target.value); setPreview(null); setPreviewKey(null); setDiagnostics([]) }}>
          {slots.map((s) => <option key={s.id} value={s.id}>{s.id} ({s.kinds.join(', ')})</option>)}
        </select>
      </label>
      <label>Source component{' '}
        <select data-r5-source value={sourceId} onChange={(e) => { setSourceId(e.target.value); setPreview(null); setPreviewKey(null); setDiagnostics([]) }}>
          {props.sources.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.id})</option>)}
        </select>
      </label>
      <button type="button" data-r5-preview disabled={!state.canPreview} onClick={doPreview}>Preview swap</button>
      <button type="button" data-r5-apply disabled={!state.canApply} onClick={doApply}>Apply swap</button>
      <button type="button" data-r5-cancel onClick={doCancel}>Cancel</button>
      {disabledReason ? <p data-r5-disabled-reason>{disabledReason}</p> : null}
      {preview && !previewStale ? (
        <p data-r5-preview-summary>
          Slot {preview.slotId} on {preview.anchorBinding}: removes {preview.removedPartIds.length} part(s), adds {preview.addedPartIds.length} part(s); {preview.coverage.hostKeyCount} host key(s) preserved.
        </p>
      ) : null}
      {diagnostics.length ? (
        <ul data-r5-diagnostics>{diagnostics.map((d, i) => <li key={i}>{d.code}: {d.message}</li>)}</ul>
      ) : null}
    </section>
  )
}
