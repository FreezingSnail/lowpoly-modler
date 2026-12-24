/**
 * W2 panel model (App wiring deferred): pure summary of a procedural
 * chain plan for a future preview panel. Component contract: pass
 * `{ plan, partPlan }` from `proceduralChainBinding.ts`; render
 * `rows` as a bounded table (frames + first/last ring weights), show
 * `canPersist` as the commit gate, and surface `issues` verbatim.
 * No document mutation happens in this layer.
 */
import type { ProceduralChainPartPlan, ProceduralChainPlan } from '../editor/proceduralChainBinding'

export interface ProceduralChainPanelRow {
  label: string
  detail: string
}

export interface ProceduralChainPanelModel {
  canPersist: boolean
  mode: string
  rows: ProceduralChainPanelRow[]
  /** Max influences on any ring (plans use ≤2 by construction). */
  maxInfluences: number
  /** Highest frame curvature (degrees) — rapid-bend indicator. */
  maxCurvatureDegrees: number
  issues: string[]
}

export function proceduralChainPanelModel(
  chain: ProceduralChainPlan,
  partPlan?: ProceduralChainPartPlan,
): ProceduralChainPanelModel {
  const issues = [...chain.issues.map((i) => i.message), ...(partPlan?.issues.map((i) => i.message) ?? [])]
  const frames = chain.core?.frames ?? []
  const rings = chain.core?.ringWeights ?? []
  const rows: ProceduralChainPanelRow[] = frames.map((f) => ({
    label: f.bindingName,
    detail: `s=${f.longitudinal.toFixed(3)} · bend ${f.curvatureDegrees.toFixed(1)}°`,
  }))
  if (rings.length) {
    const first = rings[0]
    const last = rings[rings.length - 1]
    const fmt = (r: (typeof rings)[number]) =>
      r.influences.map((i) => `${i.bindingName} ${i.weight.toFixed(2)}`).join(' + ')
    rows.push({ label: `ring 0 (cap)`, detail: fmt(first) })
    rows.push({ label: `ring ${last.ringIndex} (cap)`, detail: fmt(last) })
  }
  if (partPlan?.remapReport) {
    const r = partPlan.remapReport
    rows.push({
      label: 'reviewed remap',
      detail: `${r.previousVertexCount ?? '?'}→${r.currentVertexCount} verts · ${r.mapping.length} mapped · loss ${(r.lossFraction * 100).toFixed(1)}% (${r.droppedSourceVertexIds.length} dropped sources) · +${r.addedVertexIds.length}/-${r.droppedVertexIds.length} ids`,
    })
  }
  return {
    canPersist: partPlan?.ok === true && (partPlan.mode === 'verified' || partPlan.mode === 'reviewed-remap' || partPlan.mode === 'rigid-attachment'),
    mode: partPlan?.mode ?? (chain.ok ? 'transient' : 'invalid'),
    rows,
    maxInfluences: rings.reduce((m, r) => Math.max(m, r.influences.length), 0),
    maxCurvatureDegrees: frames.reduce((m, f) => Math.max(m, f.curvatureDegrees), 0),
    issues,
  }
}
