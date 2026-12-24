/**
 * S3 bind-space editing mode: an explicit editor mode in which rest-space
 * (bind-space) vertex positions of a skinned part may be edited, as opposed
 * to the ordinary posed preview where the skinned mesh is deformed by the
 * current pose and rest edits would be ambiguous.
 *
 * The mode is a planned, revision/token-pinned transaction like skin binds:
 * {@link planBindSpaceVertexEdit} validates the edits against the live
 * document (mode must be bind-space — posed preview refuses), produces a
 * preview document, and stamps a stale-plan token over the skin record and
 * the parts' current vertex positions. {@link applyBindSpaceEditPlan}
 * rechecks the token and applies atomically or throws with no mutation.
 * Weight rows are carried untouched: bind-space vertex moves preserve
 * vertex ids, so rows keep following their vertices (the same guarantee as
 * `moveSkinBoundVertex`, here batched through the mode planner).
 *
 * App wiring contract (see `BindSpaceEditPanelProps` in
 * `src/ui/BindSpaceEditPanel.tsx`): the host owns the mode state
 * (`'bind-space' | 'posed-preview'`), plans edits with this module, shows
 * `plan.previewDocument` while planning, and commits via
 * `session.apply(bindSpaceEdit(plan), label)` — one undo step. Cancel is
 * simply dropping the plan.
 */
import type { ProjectDocument } from './document'
import type { DocumentEdit } from './session'
import {
  clonePartSkins, moveSkinBoundVertex, skinRecordFor, validatePartSkinRecords,
} from './partSkin'

export type SkinEditSpaceMode = 'bind-space' | 'posed-preview'

export interface BindSpaceVertexEdit {
  readonly vertexId: string
  readonly position: { readonly x: number; readonly y: number; readonly z: number }
}

export interface BindSpaceEditPlan {
  readonly ok: boolean
  readonly partId: string
  readonly mode: 'bind-space'
  readonly edits: readonly BindSpaceVertexEdit[]
  /** Preview document with the edits applied; null when the plan refuses. */
  readonly previewDocument: ProjectDocument | null
  readonly errors: readonly string[]
  /** Stale-plan token over the skin record + current vertex positions. */
  readonly planToken: string
}

export interface BindSpaceEditPlanOptions {
  /** Active editing mode. Anything but explicit bind-space refuses. */
  mode?: SkinEditSpaceMode
  /** Host convenience: true while a posed preview is on screen. */
  posed?: boolean
}

function bindSpaceToken(
  document: ProjectDocument,
  partId: string,
  edits: readonly BindSpaceVertexEdit[],
): string {
  const part = document.parts.find((p) => p.id === partId)
  const editedIds = edits.map((e) => e.vertexId).sort()
  const state = JSON.stringify({
    record: skinRecordFor(document, partId) ?? null,
    positions: part === undefined
      ? null
      : part.mesh.vertices
          .filter((v) => editedIds.includes(v.id))
          .map((v) => ({ id: v.id, position: v.position })),
  })
  let h = 0xcbf29ce484222325n
  for (let i = 0; i < state.length; i += 1) {
    h ^= BigInt(state.charCodeAt(i))
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return h.toString(16).padStart(16, '0')
}

/**
 * Plan a batch of bind-space vertex edits for one skinned part. Refuses
 * (ok:false, naming the reason) when the part is unskinned/unknown, an edit
 * names an unknown vertex or a non-finite position, or the active mode is
 * not explicit bind-space (posed preview never authors rest geometry).
 */
export function planBindSpaceVertexEdit(
  document: ProjectDocument,
  partId: string,
  edits: readonly BindSpaceVertexEdit[],
  options: BindSpaceEditPlanOptions = {},
): BindSpaceEditPlan {
  const mode = options.mode ?? 'bind-space'
  const token = bindSpaceToken(document, partId, edits)
  const refused = (errors: string[]): BindSpaceEditPlan => ({
    ok: false, partId, mode: 'bind-space', edits: [...edits],
    previewDocument: null, errors, planToken: token,
  })

  if (options.posed === true || mode !== 'bind-space') {
    return refused([
      `bind-space edit on part "${partId}" refused: rest-space vertex edits require the explicit bind-space editing mode; ` +
      'return from posed preview before editing bind geometry',
    ])
  }
  const part = document.parts.find((p) => p.id === partId)
  if (part === undefined) return refused([`unknown part "${partId}"`])
  if (skinRecordFor(document, partId) === undefined) {
    return refused([`part "${partId}" has no native skin; bind-space editing applies to skinned parts only`])
  }
  if (edits.length === 0) return refused([`bind-space edit on part "${partId}" carries no vertex edits`])

  const errors: string[] = []
  const seen = new Set<string>()
  for (const edit of edits) {
    if (seen.has(edit.vertexId)) {
      errors.push(`bind-space edit lists vertex "${edit.vertexId}" on part "${partId}" twice`)
    }
    seen.add(edit.vertexId)
    if (!part.mesh.vertices.some((v) => v.id === edit.vertexId)) {
      errors.push(`part "${partId}" has no vertex "${edit.vertexId}"`)
    }
    if (![edit.position.x, edit.position.y, edit.position.z].every(Number.isFinite)) {
      errors.push(`bind-space edit for vertex "${edit.vertexId}" on part "${partId}" needs a finite position`)
    }
  }
  if (errors.length > 0) return refused(errors)

  let preview = document
  for (const edit of edits) {
    preview = moveSkinBoundVertex(preview, partId, edit.vertexId, edit.position)
  }
  return {
    ok: true, partId, mode: 'bind-space', edits: [...edits],
    previewDocument: preview, errors: [], planToken: token,
  }
}

/** Apply a bind-space plan atomically. Throws (no mutation) on a stale plan. */
export function applyBindSpaceEditPlan(
  document: ProjectDocument,
  plan: BindSpaceEditPlan,
): ProjectDocument {
  if (!plan.ok || plan.previewDocument === null) {
    throw new Error(
      `cannot apply bind-space edit plan for part "${plan.partId}": ${plan.errors.join('; ') || 'plan is not applicable'}`,
    )
  }
  const current = bindSpaceToken(document, plan.partId, plan.edits)
  if (current !== plan.planToken) {
    throw new Error(
      `stale bind-space edit plan for part "${plan.partId}": the skin record or edited vertices changed since planning (token ${current} != ${plan.planToken}); re-plan before applying`,
    )
  }
  let next = document
  for (const edit of plan.edits) {
    next = moveSkinBoundVertex(next, plan.partId, edit.vertexId, edit.position)
  }
  // Rows are carried by value, untouched — the record must still validate.
  if (next.skins !== undefined) next = { ...next, skins: clonePartSkins(next.skins) }
  const issues = validatePartSkinRecords(next).filter((i) => i.path.startsWith('skins'))
  if (issues.length > 0) {
    throw new Error(`bind-space edit for part "${plan.partId}" failed validation: ${issues.map((i) => i.message).join('; ')}`)
  }
  return next
}

/** Session-compatible edit for a bind-space plan (one undo step). */
export function bindSpaceEdit(plan: BindSpaceEditPlan): DocumentEdit {
  return (document) => applyBindSpaceEditPlan(document, plan)
}

/** True when the record exists and the host is in explicit bind-space mode. */
export function canEditBindSpace(
  document: ProjectDocument,
  partId: string,
  mode: SkinEditSpaceMode,
): boolean {
  return mode === 'bind-space' && skinRecordFor(document, partId) !== undefined
}
