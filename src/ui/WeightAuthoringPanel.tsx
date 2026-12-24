/**
 * W1 weight-authoring panel (App wiring deferred; props contract below).
 *
 * Host contract:
 * - `document` + `revision`: pinned committed document; previews are built
 *   from it and apply is refused by the editor layer when stale.
 * - `partId`, `selectedVertexIds`: current skinned part + vertex selection.
 * - `lockedVertexIds` / `lockedChannels`: authoring locks (reserved first).
 * - `focusJoint`: joint shown in the influence heatmap.
 * - `posedPreview`: informational — when a posed preview is active, edits
 *   still target bind-space weights (poses are never baked); show this so
 *   the artist knows the viewport pose is a preview, not rest geometry.
 * - `segments`, `mirrorPairs`, `mirrorBindingMap`: host-supplied geometry /
 *   explicit mirror maps (auto-mirror is refused without them).
 * - `onApplyEdit(edit, label)`: forward to `EditorSession.apply` — one
 *   stroke/operation = one undo step. `onCancel()`: clear host preview state.
 * The panel itself never mutates the document; previewing is pure.
 */
import { useMemo, useState } from 'react'
import type { ProjectDocument } from '../editor/document'
import type { DocumentEdit } from '../editor/session'
import {
  buildWeightAuthoringViewModel,
  formatNumericAssignment,
  runWeightAction,
  weightActionDisabledReason,
  type WeightActionKind,
  type WeightActionSpec,
} from './weightAuthoringModel'
import type { JointSegment, MirrorPair, WeightEditPreview, WeightLocks } from '../editor/weightAuthoring'
import {
  formatLockedChannelsText,
  parseLockedChannelsText,
  parseLockedVertexIds,
  type LockedChannel,
} from './appWeightClearanceIntegration'

export interface WeightAuthoringPanelProps {
  readonly document: ProjectDocument
  readonly revision?: number | string
  readonly partId: string | null
  readonly selectedVertexIds?: readonly string[]
  readonly lockedVertexIds?: readonly string[]
  readonly lockedChannels?: WeightLocks['lockedChannels']
  readonly focusJoint?: string
  readonly posedPreview?: { readonly clipId?: string; readonly frame?: number } | null
  readonly segments?: readonly JointSegment[]
  readonly mirrorPairs?: readonly MirrorPair[]
  readonly mirrorBindingMap?: Readonly<Record<string, string>>
  readonly disabledReason?: string | null
  readonly maxLossPerVertex?: number
  /** Additive Animate-reachable selection/lock hosts. When callbacks are
   *  supplied the panel renders select-all/clear + lock controls and reports
   *  changes upward; without them props remain the sole source. */
  readonly availableVertexIds?: readonly string[]
  readonly onSelectedVertexIdsChange?: (vertexIds: readonly string[]) => void
  readonly onLockedVertexIdsChange?: (vertexIds: readonly string[]) => void
  readonly onLockedChannelsChange?: (channels: readonly LockedChannel[]) => void
  readonly onApplyEdit: (edit: DocumentEdit, label: string) => void
  readonly onCancel: () => void
}

const ACTIONS: readonly { kind: WeightActionKind; label: string }[] = [
  { kind: 'rigid', label: 'Rigid assign' },
  { kind: 'blend', label: 'Two-joint blend' },
  { kind: 'nearest', label: 'Nearest segment' },
  { kind: 'envelope', label: 'Envelope' },
  { kind: 'numeric', label: 'Numeric assign' },
  { kind: 'brush', label: 'Brush' },
  { kind: 'normalize', label: 'Normalize' },
  { kind: 'smooth', label: 'Smooth' },
  { kind: 'mirror', label: 'Mirror weights' },
]

export function WeightAuthoringPanel(props: WeightAuthoringPanelProps) {
  const { document, partId, onApplyEdit, onCancel } = props
  const selected = props.selectedVertexIds ?? []
  const [focusJoint, setFocusJoint] = useState<string | undefined>(props.focusJoint)
  const [binding, setBinding] = useState('')
  const [bindingB, setBindingB] = useState('')
  const [weightA, setWeightA] = useState(0.5)
  const [radius, setRadius] = useState(0.5)
  const [strength, setStrength] = useState(0.5)
  const [factor, setFactor] = useState(0.5)
  const [numericText, setNumericText] = useState('')
  const [preview, setPreview] = useState<WeightEditPreview | null>(null)
  const [lockedText, setLockedText] = useState(() => (props.lockedVertexIds ?? []).join(', '))
  const [lockedChannelText, setLockedChannelText] = useState(
    () => formatLockedChannelsText(props.lockedChannels ?? []),
  )
  const parsedLockedChannels = useMemo(() => parseLockedChannelsText(lockedChannelText), [lockedChannelText])
  // Lock drafts are subordinate to host props, never an override that can
  // outlive them. Render-phase sync (no effect lag): a scope change
  // (project document / part) resets drafts+preview synchronously, and a
  // host-side lock clear (props diverge from what this panel last emitted)
  // clears drafts in the same render — so stale locks from a previous
  // part/project cannot survive a remount, part change, or host reset.
  const scopeKey = `${document.id}:${partId ?? ''}`
  const propsLockedText = (props.lockedVertexIds ?? []).join(', ')
  const propsChannelText = formatLockedChannelsText(props.lockedChannels ?? [])
  const [panelScope, setPanelScope] = useState(scopeKey)
  const [prevPropsLockedText, setPrevPropsLockedText] = useState(propsLockedText)
  const [prevPropsChannelText, setPrevPropsChannelText] = useState(propsChannelText)
  const [lastEmittedLockedText, setLastEmittedLockedText] = useState(propsLockedText)
  const [lastEmittedChannelText, setLastEmittedChannelText] = useState(propsChannelText)
  if (panelScope !== scopeKey) {
    setPanelScope(scopeKey)
    setLockedText(propsLockedText)
    setLockedChannelText(propsChannelText)
    setPrevPropsLockedText(propsLockedText)
    setPrevPropsChannelText(propsChannelText)
    setLastEmittedLockedText(propsLockedText)
    setLastEmittedChannelText(propsChannelText)
    setPreview(null)
    setNumericText('')
    setBinding('')
    setBindingB('')
    setFocusJoint(props.focusJoint)
  } else {
    if (propsLockedText !== prevPropsLockedText) {
      setPrevPropsLockedText(propsLockedText)
      if (propsLockedText !== lastEmittedLockedText) setLockedText(propsLockedText)
    }
    if (propsChannelText !== prevPropsChannelText) {
      setPrevPropsChannelText(propsChannelText)
      if (propsChannelText !== lastEmittedChannelText) setLockedChannelText(propsChannelText)
    }
  }
  const hasLockControls = props.onLockedVertexIdsChange !== undefined || props.onLockedChannelsChange !== undefined
  const effectiveLockedVertexIds = hasLockControls ? parseLockedVertexIds(lockedText) : (props.lockedVertexIds ?? [])
  const effectiveLockedChannels = hasLockControls
    ? (parsedLockedChannels.error === null ? parsedLockedChannels.channels : [])
    : (props.lockedChannels ?? [])
  const vm = useMemo(() => buildWeightAuthoringViewModel({
    document, partId, selectedVertexIds: selected,
    lockedVertexIds: props.lockedVertexIds, lockedChannels: props.lockedChannels,
    focusJoint: focusJoint ?? props.focusJoint,
    ...(props.segments ? { segments: props.segments } : {}),
    disabledReason: props.disabledReason ?? null,
  }), [document, partId, selected, props.lockedVertexIds, props.lockedChannels, focusJoint, props.focusJoint, props.segments, props.disabledReason])
  const availableVertexIds = props.availableVertexIds ?? vm.heatmap.map((h) => h.vertexId)

  const effectiveBinding = binding || vm.bindings[0] || ''
  const effectiveBindingB = bindingB || vm.bindings[1] || ''
  const specFor = (kind: WeightActionKind): WeightActionSpec => ({
    kind, binding: effectiveBinding, bindingB: effectiveBindingB, weightA,
    radius, strength, factor, numericText,
    ...(props.mirrorPairs ? { mirrorPairs: props.mirrorPairs } : {}),
    ...(props.mirrorBindingMap ? { mirrorBindingMap: props.mirrorBindingMap } : {}),
  })

  const runPreview = (kind: WeightActionKind) => {
    if (!partId) return
    const locks: WeightLocks = {
      ...(effectiveLockedVertexIds.length > 0 ? { lockedVertexIds: effectiveLockedVertexIds } : {}),
      ...(effectiveLockedChannels.length > 0 ? { lockedChannels: effectiveLockedChannels } : {}),
    }
    setPreview(runWeightAction(document, partId, selected, specFor(kind), {
      locks, operationId: `weight-${kind}-${String(props.revision ?? 0)}`,
      ...(props.maxLossPerVertex !== undefined ? { maxLossPerVertex: props.maxLossPerVertex } : {}),
    }))
  }

  const handleLockedText = (text: string) => {
    setLockedText(text)
    setLastEmittedLockedText(parseLockedVertexIds(text).join(', '))
    props.onLockedVertexIdsChange?.(parseLockedVertexIds(text))
  }
  const handleLockedChannelText = (text: string) => {
    setLockedChannelText(text)
    const parsed = parseLockedChannelsText(text)
    if (parsed.error === null) {
      setLastEmittedChannelText(formatLockedChannelsText(parsed.channels))
      props.onLockedChannelsChange?.(parsed.channels)
    }
  }
  const lockSelectedVertices = () => {
    const text = [...new Set([...parseLockedVertexIds(lockedText), ...selected])].join(', ')
    setLockedText(text)
    setLastEmittedLockedText(parseLockedVertexIds(text).join(', '))
    props.onLockedVertexIdsChange?.(parseLockedVertexIds(text))
  }

  const apply = () => {
    if (preview?.ok && preview.edit) {
      onApplyEdit(preview.edit, `Weight edit (${preview.operation})`)
      setPreview(null)
    }
  }
  const cancel = () => { setPreview(null); onCancel() }

  return (
    <section aria-label="Weight authoring" data-part-id={partId ?? ''}>
      <h2>Weight authoring</h2>
      {props.posedPreview ? (
        <p>Posed preview active{props.posedPreview.clipId ? ` (${props.posedPreview.clipId} @ frame ${props.posedPreview.frame ?? '?'})` : ''} — edits target bind-space weights; the pose is not baked.</p>
      ) : null}
      {vm.disabledReason ? <p role="alert">{vm.disabledReason}</p> : null}
      <p data-weight-selected-count="">{`${selected.length} vertex(es) selected`}</p>
      {props.onSelectedVertexIdsChange ? (
        <div>
          <button type="button" data-weight-select-all="" disabled={availableVertexIds.length === 0}
            onClick={() => props.onSelectedVertexIdsChange?.(availableVertexIds)}>
            Select all vertices
          </button>
          <button type="button" data-weight-clear-selection="" disabled={selected.length === 0}
            onClick={() => props.onSelectedVertexIdsChange?.([])}>
            Clear vertex selection
          </button>
        </div>
      ) : null}
      {hasLockControls ? (
        <fieldset>
          <legend>Weight locks</legend>
          <label>
            Locked vertices (comma-separated)
            <input type="text" aria-label="Locked vertices" data-weight-panel-locked-vertices=""
              value={lockedText} onChange={(e) => handleLockedText(e.target.value)} placeholder="v-elbow" />
          </label>
          <button type="button" data-weight-lock-selected="" disabled={selected.length === 0} onClick={lockSelectedVertices}>
            Lock selected vertices
          </button>
          <label>
            Locked channels (vertex:binding:weight, …)
            <input type="text" aria-label="Locked channels" data-weight-panel-locked-channels=""
              value={lockedChannelText} onChange={(e) => handleLockedChannelText(e.target.value)} placeholder="v-elbow:elbow:0.6" />
          </label>
          {parsedLockedChannels.error !== null
            ? <p role="alert">{parsedLockedChannels.error}</p> : null}
          <p data-weight-lock-summary="">
            {`Locked vertices: ${effectiveLockedVertexIds.length} · Locked channels: ${effectiveLockedChannels.length}`}
          </p>
        </fieldset>
      ) : null}

      <label>
        Heatmap joint
        <select aria-label="Heatmap joint" value={vm.focusJoint ?? ''} onChange={(e) => setFocusJoint(e.target.value)}>
          {vm.bindings.map((b) => <option key={b} value={b}>{b}</option>)}
        </select>
      </label>
      <ul aria-label="Influence heatmap">
        {vm.heatmap.map((h) => (
          <li key={h.vertexId} data-vertex-id={h.vertexId} data-selected={h.selected ? 'true' : 'false'}>
            <span aria-hidden="true" style={{ background: `rgb(${h.color[0]},${h.color[1]},${h.color[2]})` }}>■</span>
            {` ${h.vertexId}: ${h.value.toFixed(3)}`}
          </li>
        ))}
      </ul>

      {vm.selectedRows.map((row) => (
        <p key={row.vertexId}>{`${row.vertexId} = ${formatNumericAssignment(row.influences)}`}</p>
      ))}

      <label>
        Binding
        <select aria-label="Binding" value={effectiveBinding} onChange={(e) => setBinding(e.target.value)}>
          {vm.bindings.map((b) => <option key={b} value={b}>{b}</option>)}
        </select>
      </label>
      <label>
        Second binding
        <select aria-label="Second binding" value={effectiveBindingB} onChange={(e) => setBindingB(e.target.value)}>
          {vm.bindings.map((b) => <option key={b} value={b}>{b}</option>)}
        </select>
      </label>
      <label>Blend weight A <input type="number" aria-label="Blend weight A" value={weightA} min={0} max={1} step={0.05} onChange={(e) => setWeightA(Number(e.target.value))} /></label>
      <label>Envelope / brush radius <input type="number" aria-label="Radius" value={radius} min={0} step={0.1} onChange={(e) => setRadius(Number(e.target.value))} /></label>
      <label>Brush strength <input type="number" aria-label="Brush strength" value={strength} min={0} max={1} step={0.05} onChange={(e) => setStrength(Number(e.target.value))} /></label>
      <label>Smooth factor <input type="number" aria-label="Smooth factor" value={factor} min={0} max={1} step={0.05} onChange={(e) => setFactor(Number(e.target.value))} /></label>
      <label>
        Numeric assignment (binding:weight, …)
        <input type="text" aria-label="Numeric assignment" value={numericText} placeholder="shoulder:0.5, elbow:0.5" onChange={(e) => setNumericText(e.target.value)} />
      </label>

      <div>
        {ACTIONS.map(({ kind, label }) => {
          const reason = weightActionDisabledReason(vm, specFor(kind))
          return (
            <button key={kind} type="button" disabled={reason !== null} title={reason ?? label} onClick={() => runPreview(kind)}>
              {reason ? `${label} — ${reason}` : label}
            </button>
          )
        })}
      </div>

      {preview ? (
        <div aria-live="polite">
          <p>{preview.ok
            ? `Preview (${preview.operation}): ${preview.report.changedVertexIds.length} vertex(es) changed, discarded ${preview.report.discardedMass.toFixed(4)}`
            : `Preview refused: ${preview.errors.join('; ')}`}</p>
          {preview.report.unbound.total > 0 ? <p role="alert">{`Unbound vertices (${preview.report.unbound.total}): ${preview.report.unbound.vertexIds.join(', ')}`}</p> : null}
          {preview.report.ambiguous.total > 0 ? <p role="alert">{`Ambiguous vertices (${preview.report.ambiguous.total}): ${preview.report.ambiguous.vertexIds.join(', ')}`}</p> : null}
          {preview.report.excessiveLoss.total > 0 ? <p role="alert">{`Excessive-loss vertices: ${preview.report.excessiveLoss.vertexIds.join(', ')}`}</p> : null}
          <button type="button" disabled={!preview.ok || preview.edit === null} onClick={apply}>Apply weight edit (one undo)</button>
          <button type="button" onClick={cancel}>Cancel preview</button>
        </div>
      ) : null}
    </section>
  )
}
