/**
 * App-side bind-space editing wiring (S3 integration).
 * Pure helpers + one session commit used by App.tsx host state;
 * no document mutation except inside `session.apply` on commit.
 */
import type { ProjectDocument } from '../editor/document'
import type { EditorSession } from '../editor/session'
import { skinRecordFor } from '../editor/partSkin'
import {
  bindSpaceEdit,
  planBindSpaceVertexEdit,
  type BindSpaceEditPlan,
  type BindSpaceVertexEdit,
  type SkinEditSpaceMode,
} from '../editor/bindSpaceEdit'

export interface BindSpaceVertexOption {
  readonly id: string
  readonly position: { readonly x: number; readonly y: number; readonly z: number }
}

export interface BindSpaceTarget {
  readonly partId: string | null
  readonly vertices: readonly BindSpaceVertexOption[]
  readonly reason: string | null
}

const NO_SKINNED = 'Bind-space editing unavailable: select a skinned part (no native skin in this project).'

/** Selected skinned part wins; else first skinned part; else reason. */
export function resolveBindSpaceTarget(
  document: ProjectDocument,
  selectedNodeId: string | null,
): BindSpaceTarget {
  const skinned = (partId: string) => skinRecordFor(document, partId) !== undefined
  let part = selectedNodeId !== null
    ? document.parts.find((p) => p.id === selectedNodeId && skinned(p.id))
    : undefined
  part ??= document.parts.find((p) => skinned(p.id))
  if (part === undefined) return { partId: null, vertices: [], reason: NO_SKINNED }
  return {
    partId: part.id,
    vertices: part.mesh.vertices.map((v) => ({ id: v.id, position: { ...v.position } })),
    reason: null,
  }
}

/** Switching to posed preview drops any pending plan. */
export function bindSpaceModeTransition(next: SkinEditSpaceMode): {
  mode: SkinEditSpaceMode; dropPlan: boolean
} {
  return { mode: next, dropPlan: next === 'posed-preview' }
}

/** Build plan from one authored draft; planner owns all refusals. */
export function buildBindSpaceDraftPlan(
  document: ProjectDocument,
  partId: string,
  edit: BindSpaceVertexEdit,
  mode: SkinEditSpaceMode,
): BindSpaceEditPlan {
  return planBindSpaceVertexEdit(document, partId, [edit], { mode })
}

export function allFinitePosition(p: { x: number; y: number; z: number }): boolean {
  return [p.x, p.y, p.z].every(Number.isFinite)
}

function fmt(p: { x: number; y: number; z: number }): string {
  return `(${p.x}, ${p.y}, ${p.z})`
}

function boundsOf(part: ProjectDocument['parts'][number] | undefined): string {
  if (part === undefined || part.mesh.vertices.length === 0) return 'no vertices'
  const axis = (k: 'x' | 'y' | 'z') => {
    const vals = part.mesh.vertices.map((v) => v.position[k])
    return `[${Math.min(...vals)}, ${Math.max(...vals)}]`
  }
  return `x ${axis('x')} · y ${axis('y')} · z ${axis('z')}`
}

/** Human preview text from plan.previewDocument; null when no preview. */
export function bindSpacePreviewSummary(
  document: ProjectDocument,
  plan: BindSpaceEditPlan | null,
): string | null {
  if (plan === null || !plan.ok || plan.previewDocument === null) return null
  const before = document.parts.find((p) => p.id === plan.partId)
  const after = plan.previewDocument.parts.find((p) => p.id === plan.partId)
  const moves = plan.edits.map((e) => {
    const old = before?.mesh.vertices.find((v) => v.id === e.vertexId)?.position
    return old === undefined ? `${e.vertexId} → ${fmt(e.position)}` : `${e.vertexId} ${fmt(old)} → ${fmt(e.position)}`
  })
  return `Preview (not applied): ${moves.join('; ')} · vertex bounds ${boundsOf(before)} → ${boundsOf(after)}`
}

export interface BindSpaceCommitResult {
  readonly applied: boolean
  readonly error: string | null
  readonly status: string
}

/**
 * One session.apply of bindSpaceEdit(plan) = one undo step.
 * Catches stale/refused throws: session.apply mutates nothing on throw,
 * caller drops the plan and surfaces `error` (App via applyAction status).
 */
export function commitBindSpacePlan(
  session: Pick<EditorSession, 'apply'>,
  plan: BindSpaceEditPlan,
): BindSpaceCommitResult {
  try {
    const applied = session.apply(
      bindSpaceEdit(plan),
      `Bind-space edit ${plan.edits.map((e) => e.vertexId).join(', ')}`.slice(0, 48),
    )
    return applied
      ? { applied: true, error: null, status: `Bind-space edits applied to "${plan.partId}" (${plan.edits.length} vertex(es)) · Cmd/Ctrl+Z to undo` }
      : { applied: false, error: null, status: 'Bind-space edits unchanged' }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Bind-space edit failed'
    return { applied: false, error: message, status: message }
  }
}
