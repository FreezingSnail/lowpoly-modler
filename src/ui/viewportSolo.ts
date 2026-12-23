/**
 * X2 trial: transient Solo visibility layer for the viewport.
 *
 * Solo is session UI state only — it never touches the document, undo
 * history, explicit hide masks or captures. Semantics (defined for X2):
 * - Allowlist = the solo target's subtree parts (a part solos itself; a
 *   group solos every descendant part, including nested groups).
 * - Ancestor groups contribute no geometry, so they are neither shown nor
 *   hidden as geometry; siblings and parts outside the subtree are masked
 *   by the solo layer only.
 * - Explicit hides and rig-mesh hides always win inside the subtree
 *   (visible = explicit-visible ∩ rig-visible ∩ solo-allowed). Exiting
 *   solo drops only the solo layer, restoring the exact prior visible set.
 * - Captures (Clean View / Output Monitor / Render presentation) ignore
 *   solo entirely: editor-only state must not leak into capture visibility.
 */
import type { ProjectDocument } from '../editor/document'
import { collectGroupPartIds, findNode } from '../editor/groupNodes'

export type SoloTarget =
  | { readonly kind: 'part'; readonly partId: string }
  | { readonly kind: 'group'; readonly groupId: string }

export function soloTargetId(target: SoloTarget): string {
  return target.kind === 'part' ? target.partId : target.groupId
}

/** Build a solo target for a part or group node id, or null if unknown. */
export function soloTargetForNode(
  document: ProjectDocument,
  nodeId: string | null,
): SoloTarget | null {
  if (nodeId === null) return null
  const node = findNode(document, nodeId)
  if (node === undefined) return null
  return 'mesh' in node
    ? { kind: 'part', partId: node.id }
    : { kind: 'group', groupId: node.id }
}

/** Parts the solo layer allows to show (target subtree only). */
export function soloAllowlistPartIds(
  document: ProjectDocument,
  target: SoloTarget,
): ReadonlySet<string> {
  if (target.kind === 'part') {
    return document.parts.some((part) => part.id === target.partId)
      ? new Set([target.partId])
      : new Set()
  }
  return new Set(collectGroupPartIds(document, target.groupId))
}

/**
 * Reconcile a stored solo target against the current document: a deleted
 * target (or a group whose subtree became empty) auto-clears solo.
 */
export function reconcileSoloTarget(
  document: ProjectDocument,
  target: SoloTarget | null,
): SoloTarget | null {
  if (target === null) return null
  return soloAllowlistPartIds(document, target).size > 0 ? target : null
}

export interface ComposeViewportHiddenInput {
  readonly document: ProjectDocument
  /** Explicit hide mask (Parts panel eye toggles). Never mutated. */
  readonly explicitHiddenPartIds: ReadonlySet<string>
  /** Rig mesh mask hides; unioned like explicit hides (intersection of visibles). */
  readonly rigMeshHiddenPartIds?: ReadonlySet<string>
  readonly soloTarget?: SoloTarget | null
}

/**
 * Effective viewport hidden set: explicit ∪ rig-mesh ∪ (all parts − solo
 * allowlist). Returns the explicit set itself when nothing else hides, so
 * callers keep referential stability on the common path.
 */
export function composeViewportHiddenPartIds(
  input: ComposeViewportHiddenInput,
): ReadonlySet<string> {
  const { document, explicitHiddenPartIds } = input
  const rigHidden = input.rigMeshHiddenPartIds ?? EMPTY_SET
  const solo = reconcileSoloTarget(document, input.soloTarget ?? null)
  const allowlist = solo === null ? null : soloAllowlistPartIds(document, solo)
  let next: Set<string> | null = null
  const ensure = (): Set<string> => (next ??= new Set(explicitHiddenPartIds))
  for (const part of document.parts) {
    const hidden =
      rigHidden.has(part.id) ||
      (allowlist !== null && !allowlist.has(part.id))
    if (hidden && !explicitHiddenPartIds.has(part.id)) {
      ensure().add(part.id)
    }
  }
  return next ?? explicitHiddenPartIds
}

/** Visible parts after all layers (convenience for tests/diagnostics). */
export function soloVisiblePartIds(
  input: ComposeViewportHiddenInput,
): string[] {
  const hidden = composeViewportHiddenPartIds(input)
  return input.document.parts
    .filter((part) => !hidden.has(part.id))
    .map((part) => part.id)
}

/**
 * Capture visibility ignores solo by construction (existing Clean View /
 * Output Monitor semantics: captures use the explicit mask only). The solo
 * argument is accepted to prove at the call site that it cannot leak in.
 */
export function composeCaptureHiddenPartIds(
  explicitHiddenPartIds: ReadonlySet<string>,
  _soloTarget?: SoloTarget | null,
): ReadonlySet<string> {
  void _soloTarget
  return explicitHiddenPartIds
}

export type StripFrameAction = 'selection' | 'scene'

/**
 * Frame-button fallback for the display strip (single source for the App
 * strip handler): frame the selection only when it has bounds (a hidden or
 * empty selection reports none), otherwise frame the scene. Null when
 * neither has geometry.
 */
export function resolveStripFrameAction(input: {
  readonly hasSelectionBounds: boolean
  readonly hasSceneGeometry: boolean
}): StripFrameAction | null {
  if (input.hasSelectionBounds) return 'selection'
  if (input.hasSceneGeometry) return 'scene'
  return null
}

/** F1: solo is an editing-viewport layer; Render presentation never solos. */
export function workspaceAllowsSolo(workspace: string): boolean {
  return workspace !== 'render'
}

/** Display name for a solo target (node name, falling back to its id). */
export function soloDisplayName(
  document: ProjectDocument,
  target: SoloTarget,
): string {
  const node = findNode(document, soloTargetId(target))
  return node?.name?.trim() ? node.name : soloTargetId(target)
}

export type SoloBlockReason = 'render' | 'no-target' | 'empty' | 'hidden'

export type SoloCandidate =
  | { readonly ok: true; readonly target: SoloTarget; readonly allowlist: ReadonlySet<string> }
  | { readonly ok: false; readonly reason: SoloBlockReason }

export const SOLO_BLOCK_REASONS: Readonly<Record<SoloBlockReason, string>> = {
  render: 'Solo is unavailable in Render',
  'no-target': 'Select a part or group to solo',
  empty: 'Selected group has no parts to solo',
  hidden: 'Target is hidden — unhide to solo',
}

/**
 * F5 guard: a node may solo only outside Render, when it exists, its subtree
 * has parts, and at least one allowlisted part is currently visible
 * (soloing a fully-hidden target would blank the stage misleadingly).
 */
export function evaluateSoloCandidate(input: {
  readonly document: ProjectDocument
  readonly nodeId: string | null
  readonly workspace: string
  readonly visiblePartIds: ReadonlySet<string>
}): SoloCandidate {
  if (!workspaceAllowsSolo(input.workspace)) {
    return { ok: false, reason: 'render' }
  }
  const target = soloTargetForNode(input.document, input.nodeId)
  if (target === null) return { ok: false, reason: 'no-target' }
  const allowlist = soloAllowlistPartIds(input.document, target)
  if (allowlist.size === 0) return { ok: false, reason: 'empty' }
  const anyVisible = [...allowlist].some((id) => input.visiblePartIds.has(id))
  if (!anyVisible) return { ok: false, reason: 'hidden' }
  return { ok: true, target, allowlist }
}

const EMPTY_SET: ReadonlySet<string> = new Set()
