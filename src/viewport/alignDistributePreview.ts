/**
 * X8 trial: preview plans for align-to-anchor and equal-center distribute.
 *
 * Pure planning layer over the existing `alignPartsToAnchor` kernel semantics:
 * parts are measured by world-vertex bounds, the anchor is the LAST selected
 * part (`resolveAlignAnchorId`), and world deltas are pulled through each
 * part's inverse parent matrix by `translateNodesInWorld`, so rotated or
 * non-uniformly scaled parents translate exactly. Only the centre mode exists
 * in the kernel today, so this trial deliberately offers centre alignment
 * only (no invented min/max edge modes).
 *
 * Guards mirror the editor align action (`handleAlign`) and the scripting
 * `align-parts` planner: a locked or hidden selected part (anchor included)
 * refuses the WHOLE operation, and a part that would MOVE under a singular
 * parent transform refuses AT PLAN TIME with a reason naming the part,
 * instead of producing NaN local deltas at apply. Fixed parts never move,
 * so a singular align anchor / distribute endpoint does not refuse, and a
 * singular would-be mover whose delta is already below epsilon (already
 * placed) plans fine. `applyPlan` rechecks singular movers as
 * defense-in-depth in case a plan is applied against a changed document.
 * Vertex-less parts have no measurable bounds and refuse the preview with a
 * reason (the kernel silently skips them when applying; preview must not
 * hide that). Locked/hidden checks need session view state, which is not in
 * the document: callers pass it in, and omitting it skips only that check
 * (the App always passes it, matching `handleAlign`).
 *
 * Plans are read-only values; applying a plan is one `session.apply`, hence
 * one undo step. Cancel is simply never applying. Already-aligned /
 * already-distributed plans apply as a no-op (same document reference, so
 * the session records no history and the revision is unchanged).
 */

import type { DocumentEdit } from '../editor/session'
import type { ProjectDocument } from '../editor/document'
import {
  editableBlockReason,
  isPartEditable,
  type PartViewState,
} from '../editor/editability'
import { createParentWorldMatrix } from '../scene/sceneMath'
import { computeWorldVertexBounds, translateNodesInWorld } from './dropToGround'
import {
  orderedSelectedPartIds,
  resolveAlignAnchorId,
  type AlignAxis,
} from './alignParts'

/** Exact enough to treat an already-placed part as a no-op move. */
const EPSILON = 1e-9

export type AlignDistributeKind = 'align' | 'distribute'

export interface AlignPreviewRow {
  readonly partId: string
  readonly partName: string
  /** World-bounds centre coordinate on the chosen axis, before the move. */
  readonly currentCenter: number
  /** Where that centre coordinate will sit after the move. */
  readonly targetCenter: number
  /** Signed world delta on the axis that apply will move this part by. */
  readonly delta: number
  /** True for the align anchor (never moves) / distribute endpoints. */
  readonly fixed: boolean
}

export interface AlignDistributePlan {
  readonly kind: AlignDistributeKind
  readonly axis: AlignAxis
  /** Align anchor id (last selected); null for distribute. */
  readonly anchorId: string | null
  readonly anchorName: string | null
  /** Anchor centre on the axis for align; equal spacing for distribute. */
  readonly targetCenter: number | null
  readonly spacing: number | null
  /** True when every centre already sits on its target (apply is a no-op). */
  readonly alreadyPlaced: boolean
  /** Distribute only: all centres equal, so spacing is 0 and apply is a no-op. */
  readonly degenerateZeroSpacing: boolean
  /**
   * Distribute only: name of the fixed start endpoint when another part
   * shares its centre (tie broken by selection order), else null.
   */
  readonly startEndpointTieName: string | null
  /** Distribute only: same for the fixed end endpoint, else null. */
  readonly endEndpointTieName: string | null
  readonly rows: readonly AlignPreviewRow[]
}

export type AlignDistributePlanResult =
  | { readonly ok: true; readonly plan: AlignDistributePlan }
  | { readonly ok: false; readonly reason: string }

function partName(document: ProjectDocument, partId: string): string {
  return document.parts.find((part) => part.id === partId)?.name ?? partId
}

function finiteCenter(
  document: ProjectDocument,
  partId: string,
  axis: AlignAxis,
): number | null {
  const bounds = computeWorldVertexBounds(document, [partId])
  if (bounds === null) {
    return null
  }
  const center = bounds.center[axis]
  return Number.isFinite(center) ? center : null
}

/**
 * Shared refusals, in kernel order: participation count, view-state
 * editability (whole-op, anchor included — the editor align guard), then
 * measurable finite bounds for every selected part.
 */
function collectCenters(
  document: ProjectDocument,
  partIds: readonly string[],
  axis: AlignAxis,
  kind: AlignDistributeKind,
  viewState: PartViewState | undefined,
): AlignDistributePlanResult | { readonly centers: Map<string, number>; readonly ordered: string[] } {
  const ordered = orderedSelectedPartIds(document, partIds)
  const minimum = kind === 'align' ? 2 : 3
  if (ordered.length < minimum) {
    return {
      ok: false,
      reason:
        kind === 'align'
          ? 'Select two or more parts to align'
          : 'Distribute needs three or more parts',
    }
  }
  if (viewState !== undefined) {
    const blocked = ordered.find((partId) => !isPartEditable(partId, viewState))
    if (blocked !== undefined) {
      return {
        ok: false,
        reason:
          editableBlockReason(blocked, viewState) ??
          `Part "${partName(document, blocked)}" cannot be edited`,
      }
    }
  }
  const centers = new Map<string, number>()
  for (const partId of ordered) {
    const center = finiteCenter(document, partId, axis)
    if (center === null) {
      return {
        ok: false,
        reason: `Part "${partName(document, partId)}" has no measurable bounds`,
      }
    }
    centers.set(partId, center)
  }
  return { centers, ordered }
}

/**
 * Refuse when a part that must move sits under a singular parent transform.
 * Only would-be movers are checked: fixed rows (align anchor, distribute
 * endpoints) and already-placed rows (|delta| < EPSILON) never move.
 */
function singularMoverReasonForRows(
  document: ProjectDocument,
  rows: readonly AlignPreviewRow[],
): string | null {
  const movers = rows
    .filter((row) => !row.fixed && Math.abs(row.delta) >= EPSILON)
    .map((row) => row.partId)
  return singularMoverReason(document, movers)
}

/** Refuse when a part that must move sits under a singular parent transform. */
function singularMoverReason(
  document: ProjectDocument,
  partIds: readonly string[],
): string | null {
  for (const partId of partIds) {
    const part = document.parts.find((candidate) => candidate.id === partId)
    if (part === undefined) {
      continue
    }
    const determinant = createParentWorldMatrix(part, document).determinant()
    if (!Number.isFinite(determinant) || determinant === 0) {
      return `Part "${part.name}" has a singular parent transform`
    }
  }
  return null
}

/**
 * Plan aligning every selected part's world-bounds centre on `axis` to the
 * anchor (last selected part, per `resolveAlignAnchorId`). Row order follows
 * selection order; the anchor row is present, fixed, with delta 0.
 */
export function planAlignPreview(
  document: ProjectDocument,
  partIds: readonly string[],
  axis: AlignAxis,
  viewState?: PartViewState,
): AlignDistributePlanResult {
  const gathered = collectCenters(document, partIds, axis, 'align', viewState)
  if ('ok' in gathered) {
    return gathered
  }
  const anchorId = resolveAlignAnchorId(document, partIds)
  if (anchorId === null) {
    return { ok: false, reason: 'Select two or more parts to align' }
  }
  const target = gathered.centers.get(anchorId)!
  const rows: AlignPreviewRow[] = gathered.ordered.map((partId) => {
    const current = gathered.centers.get(partId)!
    return {
      partId,
      partName: partName(document, partId),
      currentCenter: current,
      targetCenter: target,
      delta: partId === anchorId ? 0 : target - current,
      fixed: partId === anchorId,
    }
  })
  const singular = singularMoverReasonForRows(document, rows)
  if (singular !== null) {
    return { ok: false, reason: singular }
  }
  return {
    ok: true,
    plan: {
      kind: 'align',
      axis,
      anchorId,
      anchorName: partName(document, anchorId),
      targetCenter: target,
      spacing: null,
      alreadyPlaced: rows.every((row) => Math.abs(row.delta) < EPSILON),
      degenerateZeroSpacing: false,
      startEndpointTieName: null,
      endEndpointTieName: null,
      rows,
    },
  }
}

/**
 * Plan equal CENTER spacing on `axis` with endpoints fixed. Ordering is by
 * current centre coordinate along the axis; ties are broken by selection
 * order (stable sort), so for DISTINCT centres shuffled selection input
 * yields the same plan, but when centres tie the part fixed as an endpoint
 * is whichever tied part was selected first — selection order decides tied
 * endpoints (documented choice, disclosed via `start/endEndpointTieName`
 * and the summary line). The first/last parts in that ordering never move.
 */
export function planDistributePreview(
  document: ProjectDocument,
  partIds: readonly string[],
  axis: AlignAxis,
  viewState?: PartViewState,
): AlignDistributePlanResult {
  const gathered = collectCenters(document, partIds, axis, 'distribute', viewState)
  if ('ok' in gathered) {
    return gathered
  }
  const selectionIndex = new Map(gathered.ordered.map((id, i) => [id, i]))
  const sorted = [...gathered.ordered].sort((a, b) => {
    const byCenter =
      gathered.centers.get(a)! - gathered.centers.get(b)!
    return byCenter !== 0
      ? byCenter
      : selectionIndex.get(a)! - selectionIndex.get(b)!
  })
  const first = gathered.centers.get(sorted[0])!
  const last = gathered.centers.get(sorted[sorted.length - 1])!
  const spacing = (last - first) / (sorted.length - 1)
  const rows: AlignPreviewRow[] = sorted.map((partId, index) => {
    const current = gathered.centers.get(partId)!
    const targetCenter = first + index * spacing
    return {
      partId,
      partName: partName(document, partId),
      currentCenter: current,
      targetCenter,
      delta: index === 0 || index === sorted.length - 1 ? 0 : targetCenter - current,
      fixed: index === 0 || index === sorted.length - 1,
    }
  })
  const singular = singularMoverReasonForRows(document, rows)
  if (singular !== null) {
    return { ok: false, reason: singular }
  }
  const startEndpointTieName =
    gathered.centers.get(sorted[0]) === gathered.centers.get(sorted[1])
      ? partName(document, sorted[0])
      : null
  const endEndpointTieName =
    gathered.centers.get(sorted[sorted.length - 1]) ===
    gathered.centers.get(sorted[sorted.length - 2])
      ? partName(document, sorted[sorted.length - 1])
      : null
  return {
    ok: true,
    plan: {
      kind: 'distribute',
      axis,
      anchorId: null,
      anchorName: null,
      targetCenter: null,
      spacing,
      alreadyPlaced: rows.every((row) => Math.abs(row.delta) < EPSILON),
      degenerateZeroSpacing: Math.abs(spacing) < EPSILON,
      startEndpointTieName,
      endEndpointTieName,
      rows,
    },
  }
}

/**
 * Apply the non-fixed rows of a plan as one document rewrite. Returns the
 * same document (session no-op) when nothing moves or a mover's parent has
 * become singular since planning.
 */
function applyPlan(document: ProjectDocument, plan: AlignDistributePlan): ProjectDocument {
  const movers = plan.rows.filter((row) => !row.fixed && Math.abs(row.delta) >= EPSILON)
  if (movers.length === 0) {
    return document
  }
  if (singularMoverReason(document, movers.map((row) => row.partId)) !== null) {
    return document
  }
  return movers.reduce(
    (current, row) =>
      translateNodesInWorld(current, [row.partId], {
        x: plan.axis === 'x' ? row.delta : 0,
        y: plan.axis === 'y' ? row.delta : 0,
        z: plan.axis === 'z' ? row.delta : 0,
      }),
    document,
  )
}

/** Apply an align preview plan (re-planned from the given document). */
export function applyAlignPlan(
  document: ProjectDocument,
  partIds: readonly string[],
  axis: AlignAxis,
  viewState?: PartViewState,
): ProjectDocument {
  const result = planAlignPreview(document, partIds, axis, viewState)
  if (!result.ok) {
    return document
  }
  return applyPlan(document, result.plan)
}

/** Apply a distribute plan (re-planned from the given document). */
export function distributeParts(
  document: ProjectDocument,
  partIds: readonly string[],
  axis: AlignAxis,
  viewState?: PartViewState,
): ProjectDocument {
  const result = planDistributePreview(document, partIds, axis, viewState)
  if (!result.ok) {
    return document
  }
  return applyPlan(document, result.plan)
}

/** Session edit: preview-apply align as one undo step. */
export function alignPreviewEdit(
  partIds: readonly string[],
  axis: AlignAxis,
  viewState?: PartViewState,
): DocumentEdit {
  return (document) => applyAlignPlan(document, partIds, axis, viewState)
}

/** Session edit: distribute as one undo step. */
export function distributePartsEdit(
  partIds: readonly string[],
  axis: AlignAxis,
  viewState?: PartViewState,
): DocumentEdit {
  return (document) => distributeParts(document, partIds, axis, viewState)
}

/** Human-readable one-line summary of a plan for the preview readout. */
export function describeAlignDistributePlan(plan: AlignDistributePlan): string {
  const axis = plan.axis.toUpperCase()
  if (plan.kind === 'align') {
    return `Anchor ${plan.anchorName ?? ''} (last selected) · centre ${formatCoord(plan.targetCenter ?? 0)} on ${axis}`
  }
  if (plan.degenerateZeroSpacing) {
    return `All centres equal on ${axis} · spacing 0 · nothing moves`
  }
  const ties: string[] = []
  if (plan.startEndpointTieName !== null) {
    ties.push(
      `Endpoint tie: ${plan.startEndpointTieName} fixed (first in selection among tied)`,
    )
  }
  if (plan.endEndpointTieName !== null) {
    ties.push(
      `Endpoint tie: ${plan.endEndpointTieName} fixed (tie broken by selection order)`,
    )
  }
  const base = `Equal centre spacing ${formatCoord(plan.spacing ?? 0)} on ${axis} · endpoints fixed`
  return ties.length > 0 ? `${base} · ${ties.join(' · ')}` : base
}

function formatCoord(value: number): string {
  return Number.isFinite(value) ? value.toFixed(3) : '—'
}
