/**
 * W3 panel (props contract only; App wiring deferred to integration).
 * Pure model: `weightTransferPanelModel` derives highlight/disabled state
 * from a WeightTransferPlan; the component renders it and forwards
 * resolve/apply/cancel callbacks. No document access, no mutation.
 */
import type { WeightTransferPlan, WeightTransferResolution } from '../editor/weightTransfer'

export interface WeightTransferPanelProps {
  readonly plan: WeightTransferPlan | null
  readonly onResolve: (vertexId: string, resolution: WeightTransferResolution) => void
  readonly onApply: () => void
  readonly onCancel: () => void
  readonly busy?: boolean
}

export interface WeightTransferPanelModel {
  readonly highlightedVertexIds: readonly string[]
  readonly canApply: boolean
  readonly disabledReasons: readonly string[]
  readonly summaryLine: string | null
}

export function weightTransferPanelModel(
  plan: WeightTransferPlan | null,
  busy = false,
): WeightTransferPanelModel {
  if (plan === null) {
    return { highlightedVertexIds: [], canApply: false, disabledReasons: ['no transfer preview'], summaryLine: null }
  }
  const reasons: string[] = []
  if (busy) reasons.push('busy')
  if (!plan.ok) reasons.push(...plan.errors.slice(0, 3))
  const s = plan.summary
  return {
    highlightedVertexIds: s.ambiguousVertexIds,
    canApply: plan.ok && !busy,
    disabledReasons: reasons,
    summaryLine: `${s.totalVertices} vertices, discarded mass ${s.discardedMass.toFixed(4)}` +
      (s.ambiguousVertexIds.length ? `, ${s.ambiguousVertexIds.length} ambiguous` : ''),
  }
}

export function WeightTransferPanel({ plan, onResolve, onApply, onCancel, busy = false }: WeightTransferPanelProps) {
  const model = weightTransferPanelModel(plan, busy)
  return (
    <section data-testid="weight-transfer-panel">
      <h3>Weight transfer</h3>
      {model.summaryLine ? <p>{model.summaryLine}</p> : <p>No preview.</p>}
      {plan && model.highlightedVertexIds.length > 0 ? (
        <ul>
          {model.highlightedVertexIds.map((vertexId) => (
            <li key={vertexId} data-ambiguous={vertexId}>
              <span>{vertexId} ambiguous</span>
              {plan.perVertex.find((r) => r.vertexId === vertexId)?.candidates.map((c) => (
                <button
                  key={`${c.faceId}-${c.vertexIds.join('/')}`}
                  type="button"
                  onClick={() => onResolve(vertexId, { kind: 'triangle', sourceFaceId: c.faceId, sourceVertexIds: c.vertexIds })}
                >
                  {c.faceId}
                </button>
              ))}
            </li>
          ))}
        </ul>
      ) : null}
      <button type="button" disabled={!model.canApply} title={model.disabledReasons.join('; ')} onClick={onApply}>
        Apply transfer
      </button>
      <button type="button" disabled={plan === null} onClick={onCancel}>
        Cancel preview
      </button>
    </section>
  )
}
