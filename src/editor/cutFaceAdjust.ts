/**
 * X7 usability trial: tune a Cut Face before committing it, then adjust the
 * committed cut without stacking geometry.
 *
 * Pre-commit: a preview state pins the ORIGINAL baseline document. Every
 * numeric adjustment re-probes that baseline (never a previous preview), so
 * changing the percentage twice yields exactly the direct cut at the second
 * percentage. The preview is staging-only — cancelling discards the state
 * and cannot touch the session. Apply delegates to `runCutFaceAction`, which
 * revalidates lock/hidden/revision against the live session and commits as
 * one undo step.
 *
 * Post-commit: the committed record keeps the pre-cut baseline document plus
 * a `HistoryTipProof` captured right after the commit. Adjustment recomputes
 * the cut from the baseline and asks the session to replace the tip ONLY when
 * the proof still matches (same generation, revision, document identity,
 * undo depth and stack-top baseline). Replacement keeps the recursion to one
 * history entry: one undo returns to the pre-cut face. Any later edit,
 * undo/redo, external change, project replacement or recovery restore breaks
 * the proof; adjustment then refuses and returns a fresh-preview proposal
 * against the CURRENT document instead — it never rewinds past later edits.
 *
 * Join preview reuses the same staging shape for the destructive Join Parts
 * operation: probe on the committed document, report affected parts, and let
 * the caller Apply (existing action) or Cancel (discard, zero change).
 */

import type { ProjectDocument } from './document'
import { cutFace, probeCutFace, type CutFaceDirection, type CutFacePreview } from './cutFace'
import { runCutFaceAction, type CutFaceActionResult } from './cutFaceAction'
import type { PartViewState } from './editability'
import { isPartHidden } from './editability'
import { partLockedBlock } from './editPolicy'
import { joinPartsEdit } from './joinParts'
import { describeJoinPartsSelection } from './joinPartsAction'
import type { EditorSession, HistoryTipProof } from './session'

/** Faces a probed cut touches: the source face plus conforming neighbours. */
export function cutFaceAffectedCount(preview: CutFacePreview): number {
  return preview.affectedFaceIds.length + 1
}

function viewBlockReason(
  document: ProjectDocument,
  partId: string,
  viewState: PartViewState,
): string | null {
  if (partLockedBlock(document, partId, viewState) !== null) {
    return 'Locked part · unlock it to cut a face'
  }
  if (isPartHidden(partId, viewState)) {
    return 'Hidden part · show it to edit'
  }
  return null
}

// --- Pre-commit preview ----------------------------------------------------

export interface CutFaceAdjustPreviewState {
  readonly baselineDocument: ProjectDocument
  readonly baselineRevision: number
  readonly partId: string
  readonly faceId: string
  readonly direction: CutFaceDirection
  readonly fraction: number
  readonly probe: CutFacePreview | null
  /** Refusal reason when the preview was blocked before commit. */
  readonly blockedReason: string | null
}

export type CutFaceAdjustOpen =
  | { readonly ok: true; readonly state: CutFaceAdjustPreviewState }
  | { readonly ok: false; readonly reason: string }

/** Open a staging-only cut preview pinned to `document` as its baseline. */
export function openCutFaceAdjustPreview(input: {
  document: ProjectDocument
  revision: number
  partId: string
  faceId: string
  direction: CutFaceDirection
  fraction: number
  viewState: PartViewState
}): CutFaceAdjustOpen {
  const block = viewBlockReason(input.document, input.partId, input.viewState)
  if (block !== null) {
    return { ok: false, reason: block }
  }
  const probe = probeCutFace(
    input.document,
    input.partId,
    input.faceId,
    input.direction,
    input.fraction,
  )
  if (!probe.ok) {
    return { ok: false, reason: probe.reason }
  }
  return {
    ok: true,
    state: {
      baselineDocument: input.document,
      baselineRevision: input.revision,
      partId: input.partId,
      faceId: input.faceId,
      direction: input.direction,
      fraction: input.fraction,
      probe: probe.preview,
      blockedReason: null,
    },
  }
}

/**
 * Re-preview from the ORIGINAL baseline document, ignoring any previous
 * preview result. A blocked adjustment (bad fraction, ineligible face)
 * returns a state with `probe: null` and the reason, still pinned to the
 * baseline so correcting the parameter re-previews cleanly.
 */
export function adjustCutFaceAdjustPreview(
  state: CutFaceAdjustPreviewState,
  change: { fraction?: number; direction?: CutFaceDirection },
): CutFaceAdjustPreviewState {
  const fraction = change.fraction ?? state.fraction
  const direction = change.direction ?? state.direction
  const probe = probeCutFace(
    state.baselineDocument,
    state.partId,
    state.faceId,
    direction,
    fraction,
  )
  return {
    ...state,
    direction,
    fraction,
    probe: probe.ok ? probe.preview : null,
    blockedReason: probe.ok ? null : probe.reason,
  }
}

export interface ApplyCutFaceAdjustResult extends CutFaceActionResult {
  /** Captured committed-adjustment record when the apply succeeded. */
  committed: CommittedCutAdjustment | null
}

/** Commit a preview as one undo step; refuses when the baseline went stale. */
export function applyCutFaceAdjustPreview(
  session: EditorSession,
  state: CutFaceAdjustPreviewState,
  viewState: PartViewState,
): ApplyCutFaceAdjustResult {
  if (state.probe === null) {
    return {
      applied: false,
      retainedFaceId: null,
      newFaceId: null,
      status: state.blockedReason ?? 'Cut Face preview is blocked',
      committed: null,
    }
  }
  if (state.baselineDocument !== session.document) {
    return {
      applied: false,
      retainedFaceId: null,
      newFaceId: null,
      status:
        'Cut preview cancelled · the project changed · reselect the face to cut again',
      committed: null,
    }
  }
  const result = runCutFaceAction({
    session,
    partId: state.partId,
    faceId: state.faceId,
    direction: state.direction,
    fraction: state.fraction,
    viewState,
    expectedRevision: state.baselineRevision,
  })
  return {
    ...result,
    committed: result.applied
      ? captureCommittedCutAdjustment(session, {
          baselineDocument: state.baselineDocument,
          partId: state.partId,
          faceId: state.faceId,
          direction: state.direction,
          fraction: state.fraction,
        })
      : null,
  }
}

// --- Post-commit adjustment --------------------------------------------------

export interface CommittedCutAdjustment {
  readonly partId: string
  /** Original face id; the cut retains this id on one child. */
  readonly faceId: string
  readonly direction: CutFaceDirection
  readonly fraction: number
  /** Pre-cut document the replacement is recomputed from. */
  readonly baselineDocument: ProjectDocument
  readonly proof: HistoryTipProof
}

/**
 * Capture adjustment state immediately after a cut commits. Returns null
 * when the commit is not the provable history tip over the baseline (for
 * example a no-op apply, or hooks that rewrote the result).
 */
export function captureCommittedCutAdjustment(
  session: EditorSession,
  input: {
    baselineDocument: ProjectDocument
    partId: string
    faceId: string
    direction: CutFaceDirection
    fraction: number
  },
): CommittedCutAdjustment | null {
  const proof = session.captureHistoryTip()
  if (proof === null || proof.previousDocument !== input.baselineDocument) {
    return null
  }
  return { ...input, proof }
}

/** Whether the committed cut is still the untouched history tip. */
export function describeCommittedCutAdjustment(
  session: EditorSession,
  committed: CommittedCutAdjustment,
): { available: boolean; reason: string | null } {
  const { proof } = committed
  if (session.isEditing) {
    return {
      available: false,
      reason: 'Finish the current edit before adjusting the last cut',
    }
  }
  // Compare against a FRESH tip capture on all five fields. Checking only
  // generation/revision/document identity would wrongly report available
  // after a coincident-counter recovery restore (counters and even the
  // document object can match while history was cleared); the fresh capture
  // is null then, and its undoDepth/stack-top must match the record's proof.
  const fresh = session.captureHistoryTip()
  if (
    fresh === null ||
    proof.generation !== fresh.generation ||
    proof.revision !== fresh.revision ||
    proof.document !== fresh.document ||
    proof.undoDepth !== fresh.undoDepth ||
    proof.previousDocument !== fresh.previousDocument ||
    committed.baselineDocument !== proof.previousDocument
  ) {
    return {
      available: false,
      reason:
        'The project changed since that cut · adjustment refused · a fresh cut preview is available instead',
    }
  }
  return { available: true, reason: null }
}

export type AdjustCommittedCutResult =
  | {
      readonly mode: 'replaced'
      readonly committed: CommittedCutAdjustment
      readonly status: string
    }
  | {
      readonly mode: 'unchanged'
      readonly committed: CommittedCutAdjustment
      readonly status: string
    }
  | {
      readonly mode: 'blocked'
      readonly reason: string
    }
  | {
      /** Tip moved on: never rewind — offer a fresh cut on the current doc. */
      readonly mode: 'fresh-preview'
      readonly reason: string
      readonly partId: string
      readonly faceId: string
      readonly direction: CutFaceDirection
      readonly fraction: number
    }

/**
 * Replace the just-committed cut with a new parameter value recomputed from
 * the original baseline face. Succeeds only at a proven unchanged tip; the
 * session replacement keeps exactly one history entry for the operation.
 */
export function adjustCommittedCut(
  session: EditorSession,
  committed: CommittedCutAdjustment,
  change: { fraction: number; direction?: CutFaceDirection },
  viewState: PartViewState,
): AdjustCommittedCutResult {
  const direction = change.direction ?? committed.direction
  const fraction = change.fraction
  const probe = probeCutFace(
    committed.baselineDocument,
    committed.partId,
    committed.faceId,
    direction,
    fraction,
  )
  if (!probe.ok) {
    return { mode: 'blocked', reason: probe.reason }
  }
  const block = viewBlockReason(session.document, committed.partId, viewState)
  if (block !== null) {
    return { mode: 'blocked', reason: block }
  }
  const tip = describeCommittedCutAdjustment(session, committed)
  if (!tip.available) {
    return {
      mode: 'fresh-preview',
      reason: tip.reason ?? 'Adjustment refused',
      partId: committed.partId,
      faceId: committed.faceId,
      direction,
      fraction,
    }
  }
  let outcome
  try {
    outcome = session.replaceHistoryTip(committed.proof, (document) =>
      cutFace(document, committed.partId, committed.faceId, direction, fraction)
        .document,
    )
  } catch (error) {
    return {
      mode: 'blocked',
      reason: `Adjustment failed · ${
        error instanceof Error ? error.message : 'unknown cut error'
      }`,
    }
  }
  if (outcome.unchanged) {
    return {
      mode: 'unchanged',
      committed,
      status: 'Cut unchanged · same position as the last cut',
    }
  }
  if (!outcome.replaced) {
    return {
      mode: 'fresh-preview',
      reason: outcome.reason ?? 'Adjustment refused',
      partId: committed.partId,
      faceId: committed.faceId,
      direction,
      fraction,
    }
  }
  const next = captureCommittedCutAdjustment(session, {
    baselineDocument: committed.baselineDocument,
    partId: committed.partId,
    faceId: committed.faceId,
    direction,
    fraction,
  })
  return {
    mode: 'replaced',
    committed: next ?? committed,
    status: 'Cut adjusted · Cmd/Ctrl+Z once returns to the original face',
  }
}

// --- Destructive Join preview ------------------------------------------------

export interface JoinPartsPreview {
  readonly partIds: readonly string[]
  readonly destinationId: string
  readonly affectedPartCount: number
  /** Parts the join removes (every selected part except the destination). */
  readonly removedPartCount: number
  readonly resultingPartCount: number
  readonly destinationFaceCount: number
}

export type JoinPartsProbe =
  | { readonly ok: true; readonly preview: JoinPartsPreview }
  | { readonly ok: false; readonly reason: string }

/**
 * Non-mutating Join Parts preview: validates exactly like the real action
 * and builds the joined document once, discarding it. Cancelling simply
 * drops this result — the session is never touched by probing.
 */
export function probeJoinParts(
  document: ProjectDocument,
  input: {
    partIds: readonly string[]
    destinationId: string | null
    viewState: PartViewState
  },
): JoinPartsProbe {
  const block = describeJoinPartsSelection({
    document,
    partIds: input.partIds,
    destinationId: input.destinationId,
    viewState: input.viewState,
  })
  if (block !== null) {
    return { ok: false, reason: block }
  }
  const destinationId = input.destinationId as string
  try {
    const joined = joinPartsEdit(input.partIds, destinationId)(document)
    const destination = joined.parts.find((part) => part.id === destinationId)
    return {
      ok: true,
      preview: {
        partIds: [...input.partIds],
        destinationId,
        affectedPartCount: input.partIds.length,
        removedPartCount: input.partIds.length - 1,
        resultingPartCount: joined.parts.length,
        destinationFaceCount: destination?.mesh.faces.length ?? 0,
      },
    }
  } catch (error) {
    return {
      ok: false,
      reason: `Join Parts failed · ${
        error instanceof Error ? error.message : 'unknown join error'
      }`,
    }
  }
}
