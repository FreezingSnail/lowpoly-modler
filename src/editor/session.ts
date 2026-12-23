/**
 * Editor session and undo history for the plain project document.
 *
 * This module owns committed document snapshots and the short-lived previews
 * produced by continuous gestures. It deliberately has no React, DOM or
 * Three.js dependency: the UI observes the document through `subscribe`, and
 * renderers derive their state from each published snapshot.
 *
 * Documents are treated as immutable. An edit receives a snapshot and returns
 * either that same snapshot or a new one; committed snapshots are never
 * mutated in place. Texture edits therefore replace the affected texture
 * record and its `pixels` buffer, leaving earlier snapshots with their exact
 * original bytes.
 */

import {
  assertValidProjectDocument,
  createProject,
  type GrainRecord,
  type ProjectDocument,
  type ProjectPresentation,
} from './document'

/** Apply an immutable edit to a document snapshot. */
export type DocumentEdit = (document: ProjectDocument) => ProjectDocument

/** Called with the current snapshot after every published change. */
export type SessionListener = (document: ProjectDocument) => void

/**
 * Proof that the undo-history tip is unchanged since capture (X7 trial).
 * Holds exact snapshot references: a valid proof requires the same project
 * generation, the same revision, the identical current document object, the
 * same undo depth, and the identical pre-tip document on top of the stack.
 * Undo/redo, any later edit, document replacement and recovery restore all
 * break at least one of those equalities, so a stale proof can never rewind
 * past intervening edits.
 */
export interface HistoryTipProof {
  readonly generation: number
  readonly revision: number
  readonly document: ProjectDocument
  readonly previousDocument: ProjectDocument
  readonly undoDepth: number
}

/** Maximum history-label length in Unicode code points (X13 trial). */
export const MAX_HISTORY_LABEL_LENGTH = 48

/** Default label for an unlabeled committed edit. */
export const DEFAULT_HISTORY_LABEL = 'Edit'

/** One chronological history entry as shown by the X13 trial UI. */
export interface SessionHistoryEntryView {
  label: string
  position: 'applied' | 'future'
}

/**
 * Sanitize a history label to one bounded single line (X13): control and
 * newline characters become spaces, whitespace collapses, the result is
 * truncated to {@link MAX_HISTORY_LABEL_LENGTH} code points, and an empty
 * label falls back to {@link DEFAULT_HISTORY_LABEL}. Never throws.
 */
export function sanitizeHistoryLabel(label: unknown): string {
  if (typeof label !== 'string') return DEFAULT_HISTORY_LABEL
  const cleaned = label
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length === 0) return DEFAULT_HISTORY_LABEL
  return [...cleaned].slice(0, MAX_HISTORY_LABEL_LENGTH).join('').trim() || DEFAULT_HISTORY_LABEL
}

interface HistoryEntry {
  readonly document: ProjectDocument
  /** Label of the edit that produced the document after this one. */
  readonly label: string
}

/** Outcome of {@link EditorSession.replaceHistoryTip}. */
export interface ReplaceHistoryTipResult {
  replaced: boolean
  /** True when the recomputed result already equals the current tip document. */
  unchanged: boolean
  /** Human-readable refusal reason when `replaced`/`unchanged` are false. */
  reason: string | null
  revision: number
}

/**
 * Bounded number of named checkpoints retained per project generation. The
 * cap is explicit: creating past it reports {@link SessionCheckpointError}
 * with code `capacity` instead of silently evicting an older snapshot.
 */
export const MAX_SESSION_CHECKPOINTS = 16

/** Maximum checkpoint display name length in Unicode code points. */
export const MAX_SESSION_CHECKPOINT_NAME_LENGTH = 120

/** Stable, generation-scoped identity of one named session checkpoint. */
export interface SessionCheckpoint {
  /** Generation-scoped id; rejected after a project replacement. */
  id: string
  /** Trimmed display name, unique within the generation. */
  name: string
  /** Session project generation that captured the snapshot. */
  generation: number
  /** Committed session revision of the captured snapshot. */
  revision: number
}

export type SessionCheckpointErrorCode =
  | 'invalid-name'
  | 'duplicate-name'
  | 'capacity'
  | 'busy'
  | 'stale-revision'
  | 'stale-checkpoint'
  | 'unknown-checkpoint'

/** Structured checkpoint failure; callers map `code` directly. */
export class SessionCheckpointError extends Error {
  readonly code: SessionCheckpointErrorCode

  constructor(code: SessionCheckpointErrorCode, message: string) {
    super(message)
    this.name = 'SessionCheckpointError'
    this.code = code
  }
}

/** Outcome of restoring one checkpoint as a normal undoable edit. */
export interface SessionCheckpointRestore {
  checkpoint: SessionCheckpoint
  /** False when the checkpoint snapshot already matched the open document. */
  applied: boolean
  revision: number
  generation: number
}

interface StoredSessionCheckpoint extends SessionCheckpoint {
  readonly document: ProjectDocument
}

/**
 * Optional commit-boundary guard (locked paint layouts): receives the
 * before/after snapshots of a discrete edit or a finished gesture and
 * returns an error message to reject the commit, or null to allow it.
 * Undo/redo and document replacement are exempt — trusted history
 * states. Gesture previews are never guarded (only the commit is), so
 * pixel strokes never hash per-sample; guards should stay cheap when
 * nothing relevant changed.
 */
export type SessionEditGuard = (
  before: ProjectDocument,
  after: ProjectDocument,
) => string | null

/**
 * Transform hook run at the publish boundary of `apply`/gesture
 * `commit` (I07 propagation): receives the pre-edit snapshot and the
 * edited candidate and returns the document to publish instead. Runs
 * after the edit produces its candidate and before equality/history
 * bookkeeping; undo/redo, previews and document replacement bypass
 * it. A throw aborts the commit leaving snapshot/history untouched.
 */
export type SessionBeforePublishHook = (
  before: ProjectDocument,
  after: ProjectDocument,
) => ProjectDocument

interface ActiveTransaction {
  /**
   * Snapshot captured at `begin`. Every preview starts from this baseline so
   * pointer jitter or repeated previews never accumulate transform drift.
   */
  readonly baseline: ProjectDocument
  /** Sanitized label for the gesture commit (X13); set at `begin`/`commit`. */
  label?: string
}

/**
 * A single open editing session. Committed snapshots form the undo history,
 * undone snapshots form the redo history, and previews replace the current
 * view without adding a history step.
 */
export class EditorSession {
  private current: ProjectDocument
  private revisionCounter = 0
  private generationCounter = 0
  private readonly listeners = new Set<SessionListener>()
  private readonly history: HistoryEntry[] = []
  /** Snapshots undone from the tip, newest last, until a new edit branches. */
  private readonly redoHistory: HistoryEntry[] = []
  private active: ActiveTransaction | null = null
  /** One-shot label for the next successful apply/commit (X13, via App). */
  private pendingHistoryLabel: string | null = null
  private editGuard: SessionEditGuard | null = null
  private beforePublishHook: SessionBeforePublishHook | null = null
  /** Named snapshots for the current generation, in creation order. */
  private readonly checkpoints = new Map<string, StoredSessionCheckpoint>()
  /** Monotonic id suffix; reset with the checkpoint set on replacement. */
  private checkpointCounter = 0

  constructor(document: ProjectDocument) {
    assertValidProjectDocument(document)
    this.current = document
  }

  /** The snapshot the editor should currently render. */
  get document(): ProjectDocument {
    return this.current
  }

  /**
   * The committed snapshot at the current revision. During an active gesture
   * this is the transaction baseline, so reads stay paired with the revision
   * even while the editor renders and previews a newer document.
   */
  get committedDocument(): ProjectDocument {
    return this.active?.baseline ?? this.current
  }

  /**
   * Monotonically increasing identity of the open project revision. It starts
   * at zero, advances once per committed change, and also advances when the
   * project is replaced so a reopened project cannot reuse an old revision.
   */
  get revision(): number {
    return this.revisionCounter
  }

  /**
   * Project-incarnation counter for this session. It starts at zero and
   * advances only when the open document is replaced
   * ({@link EditorSession.replaceDocument}), never on ordinary edits, Undo
   * or Redo. Revision numbers alone cannot distinguish two incarnations
   * (a fresh session reuses them), so journal-style caches key their
   * identity on `(generation, revision)` instead of revision alone.
   */
  get generation(): number {
    return this.generationCounter
  }

  /** Whether at least one committed edit can be undone. */
  get canUndo(): boolean {
    return this.history.length > 0
  }

  /** Whether an undo can be reapplied without a branching edit. */
  get canRedo(): boolean {
    return this.redoHistory.length > 0
  }

  /** Whether a continuous gesture is in progress. */
  get isEditing(): boolean {
    return this.active !== null
  }

  /** Number of committed undo steps currently retained. */
  get undoDepth(): number {
    return this.history.length
  }

  /** Number of redo steps currently retained (X13). */
  get redoDepth(): number {
    return this.redoHistory.length
  }

  /**
   * Chronological history labels (X13 trial, in-memory only — never written
   * into the document): applied edits in order, then undone edits in the
   * order Redo would reapply them. Position `historyPosition` is the count
   * of applied edits; entry `historyPosition - 1` is the current tip.
   */
  listHistoryEntries(): SessionHistoryEntryView[] {
    const applied = this.history.map((entry) => entry.label)
    const future = [...this.redoHistory].reverse().map((entry) => entry.label)
    return [
      ...applied.map(
        (label): SessionHistoryEntryView => ({ label, position: 'applied' }),
      ),
      ...future.map(
        (label): SessionHistoryEntryView => ({ label, position: 'future' }),
      ),
    ]
  }

  /** Count of applied edits on the history timeline (X13). */
  get historyPosition(): number {
    return this.history.length
  }

  /**
   * Arm a one-shot label for the next successful `apply`/`commit` (X13).
   * Consumed on the next edit attempt: a no-op or failed edit consumes and
   * discards it without adding a history entry.
   */
  labelNextEdit(label: string): void {
    this.pendingHistoryLabel = sanitizeHistoryLabel(label)
  }

  /** Discard an armed one-shot label without recording history (X13). */
  clearNextEditLabel(): void {
    this.pendingHistoryLabel = null
  }

  /**
   * Run `action` with `label` scoped to its first successful
   * `apply`/`commit` attempt (X13 nested semantics, used by App's
   * `applyAction`): the outer pending label (if any) is shielded for the
   * whole inner action — an inner labeled call never inherits or leaks
   * it, and the outer label is restored intact when the inner action
   * exits, whether it consumed its own label, never attempted an edit,
   * no-opped, or threw. An inner label that is never consumed is
   * discarded with the scope, never leaked to the next edit. Passing
   * `undefined` runs an unlabeled scope that shields the outer label
   * (inner edits record the default label unless explicitly labeled).
   * Gesture pairs fully inside the scope keep their own begin/commit
   * labels (explicit commit label > begin label > scoped label).
   */
  withHistoryLabel<T>(label: string | undefined, action: () => T): T {
    const outerLabel = this.pendingHistoryLabel
    this.pendingHistoryLabel =
      label !== undefined ? sanitizeHistoryLabel(label) : null
    try {
      return action()
    } finally {
      this.pendingHistoryLabel = outerLabel
    }
  }

  private takePendingLabel(): string | null {
    const label = this.pendingHistoryLabel
    this.pendingHistoryLabel = null
    return label
  }

  /**
   * Capture a {@link HistoryTipProof} for the current tip, or null when there
   * is no undo step to replace yet or a gesture is active.
   */
  captureHistoryTip(): HistoryTipProof | null {
    if (this.active !== null || this.history.length === 0) {
      return null
    }
    return {
      generation: this.generationCounter,
      revision: this.revisionCounter,
      document: this.current,
      previousDocument: this.history[this.history.length - 1].document,
      undoDepth: this.history.length,
    }
  }

  /**
   * Replace the tip result by recomputing from the proof's pre-tip document.
   * The edit always receives `proof.previousDocument` (the original
   * baseline), never the current tip document, so results cannot stack.
   * Success keeps the same history stack (one undo returns to the pre-tip
   * document), clears redo, and advances the revision by one. Any proof
   * mismatch — later edit, undo/redo, external change, project replacement
   * or recovery — refuses without touching snapshot, revision or history.
   * X13/F4: an armed one-shot label is consumed by the attempt (explicit
   * `label` wins); success relabels the tip entry, refusal never relabels.
   */
  replaceHistoryTip(
    proof: unknown,
    editFromBaseline: DocumentEdit,
    label?: string,
  ): ReplaceHistoryTipResult {
    const refusal = (reason: string): ReplaceHistoryTipResult => ({
      replaced: false,
      unchanged: false,
      reason,
      revision: this.revisionCounter,
    })
    if (this.active !== null) {
      return refusal('Finish the current edit before adjusting the last operation')
    }
    // F4 parity with apply/commit: an armed one-shot label is consumed by
    // this attempt (after the active-transaction check, before the proof
    // check) — a refused replacement still consumes it, and an explicit
    // `label` argument wins over the armed one.
    const armedLabel = this.takePendingLabel()
    if (!isHistoryTipProof(proof)) {
      return refusal('Adjustment proof is unavailable · open a fresh preview instead')
    }
    if (
      proof.generation !== this.generationCounter ||
      proof.revision !== this.revisionCounter ||
      proof.document !== this.current ||
      proof.undoDepth !== this.history.length ||
      proof.previousDocument !==
        this.history[this.history.length - 1]?.document
    ) {
      return refusal(
        'The project changed since that operation · adjustment refused · open a fresh preview instead',
      )
    }

    let next = this.runEdit(editFromBaseline, proof.previousDocument)
    if (this.beforePublishHook !== null) {
      next = this.beforePublishHook(proof.previousDocument, next)
    }
    if (documentsEqual(next, this.current)) {
      return {
        replaced: false,
        unchanged: true,
        reason: null,
        revision: this.revisionCounter,
      }
    }
    this.assertGuardAllows(proof.previousDocument, next)

    // History is deliberately untouched except an optional X13 relabel: the
    // existing top entry (the pre-tip document) stays the single undo step.
    const effectiveLabel = label ?? armedLabel
    if (effectiveLabel !== undefined && effectiveLabel !== null && this.history.length > 0) {
      const top = this.history[this.history.length - 1]
      this.history[this.history.length - 1] = {
        document: top.document,
        label: sanitizeHistoryLabel(effectiveLabel),
      }
    }
    this.current = next
    this.revisionCounter += 1
    this.redoHistory.length = 0
    this.emit()
    return {
      replaced: true,
      unchanged: false,
      reason: null,
      revision: this.revisionCounter,
    }
  }

  /**
   * Install (or clear, with null) the commit-boundary edit guard. The
   * guard runs in {@link EditorSession.apply} and at gesture
   * {@link EditorSession.commit}; a rejection throws and leaves the
   * session snapshot, revision and history untouched. Undo, redo,
   * previews and document replacement bypass it by design.
   */
  setEditGuard(guard: SessionEditGuard | null): void {
    this.editGuard = guard
  }

  /**
   * Install (or clear, with null) the publish-boundary transform hook
   * (I07). It runs in {@link EditorSession.apply} and at gesture
   * {@link EditorSession.commit} after the candidate is produced and
   * before equality/history bookkeeping; undo, redo, previews and
   * document replacement bypass it by design.
   */
  setBeforePublishHook(hook: SessionBeforePublishHook | null): void {
    this.beforePublishHook = hook
  }

  /** Observe published snapshots. Returns an unsubscribe function. */
  subscribe(listener: SessionListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Apply a discrete edit and add one undo step when the document changes.
   * Returns whether a history step was recorded.
   */
  apply(edit: DocumentEdit, label?: string): boolean {
    if (this.active !== null) {
      throw new Error('Cannot apply an edit while a transaction is active')
    }
    const armedLabel = this.takePendingLabel()

    let next = this.runEdit(edit, this.current)
    if (this.beforePublishHook !== null) {
      next = this.beforePublishHook(this.current, next)
    }
    if (documentsEqual(next, this.current)) {
      return false
    }
    this.assertGuardAllows(this.current, next)

    this.history.push({
      document: this.current,
      label: sanitizeHistoryLabel(label ?? armedLabel),
    })
    this.current = next
    this.revisionCounter += 1
    this.redoHistory.length = 0
    this.emit()
    return true
  }

  /**
   * Start a continuous edit such as a drag or brush stroke. The current
   * snapshot becomes the gesture baseline.
   */
  begin(label?: string): void {
    if (this.active !== null) {
      throw new Error('An edit transaction is already active')
    }

    this.active = {
      baseline: this.current,
      ...(label !== undefined ? { label: sanitizeHistoryLabel(label) } : {}),
    }
  }

  /**
   * Publish an intermediate result of the active gesture. The edit always
   * receives the gesture baseline, not the previous preview.
   */
  preview(edit: DocumentEdit): void {
    const active = this.requireActive()
    const next = this.runEdit(edit, active.baseline)

    if (next !== this.current) {
      this.current = next
      this.emit()
    }
  }

  /**
   * Finish the active gesture. A change compared with the baseline records
   * exactly one undo step; a no-op gesture records none. Returns whether a
   * step was recorded.
   */
  commit(label?: string): boolean {
    const active = this.requireActive()
    const armedLabel = this.takePendingLabel()
    let next = this.current
    this.active = null
    if (this.beforePublishHook !== null) {
      try {
        next = this.beforePublishHook(active.baseline, next)
      } catch (error) {
        this.current = active.baseline
        this.emit()
        throw error
      }
    }

    if (documentsEqual(next, active.baseline)) {
      if (next !== active.baseline) {
        this.current = active.baseline
        this.emit()
      }
      return false
    }

    try {
      this.assertGuardAllows(active.baseline, next)
    } catch (error) {
      this.current = active.baseline
      this.emit()
      throw error
    }

    this.history.push({
      document: active.baseline,
      // Precedence: explicit commit label > gesture begin label > armed
      // one-shot label, so a direct begin/commit gesture label is never
      // overwritten by an outer armed/scoped label (X13 nested rules).
      label: sanitizeHistoryLabel(label ?? active.label ?? armedLabel),
    })
    this.current = next
    this.revisionCounter += 1
    this.redoHistory.length = 0
    this.emit()
    return true
  }

  /**
   * Abandon the active gesture and restore its exact starting snapshot.
   * Returns whether the visible document changed as a result.
   */
  cancel(): boolean {
    const active = this.requireActive()
    this.active = null
    this.pendingHistoryLabel = null

    if (this.current === active.baseline) {
      return false
    }

    this.current = active.baseline
    this.emit()
    return true
  }

  /**
   * Undo the last committed edit, or cancel an in-progress gesture. Returns
   * false when there is nothing to undo.
   */
  undo(): boolean {
    if (this.active !== null) {
      return this.cancel()
    }

    const previous = this.history.pop()
    if (previous === undefined) {
      return false
    }

    this.redoHistory.push({ document: this.current, label: previous.label })
    this.current = previous.document
    this.revisionCounter += 1
    this.emit()
    return true
  }

  /**
   * Reapply the most recently undone committed edit. Returns false when there
   * is no redo step or a gesture is still active.
   */
  redo(): boolean {
    if (this.active !== null) {
      return false
    }

    const next = this.redoHistory.pop()
    if (next === undefined) {
      return false
    }

    this.history.push({ document: this.current, label: next.label })
    this.current = next.document
    this.revisionCounter += 1
    this.emit()
    return true
  }

  /**
   * Capture the current committed snapshot under a unique, generation-scoped
   * name. Checkpoints are session-only and bounded by
   * {@link MAX_SESSION_CHECKPOINTS}; duplicate names and a full ring report
   * explicit errors. Active gestures report `busy` so the captured revision
   * and document always pair.
   */
  createCheckpoint(name: unknown): SessionCheckpoint {
    if (this.active !== null) {
      throw new SessionCheckpointError(
        'busy',
        'Cannot create a checkpoint while an edit transaction is active',
      )
    }

    const normalized = normalizeCheckpointName(name)
    for (const checkpoint of this.checkpoints.values()) {
      if (checkpoint.name === normalized) {
        throw new SessionCheckpointError(
          'duplicate-name',
          `A checkpoint named "${normalized}" already exists in this session`,
        )
      }
    }
    if (this.checkpoints.size >= MAX_SESSION_CHECKPOINTS) {
      throw new SessionCheckpointError(
        'capacity',
        `This session already holds ${MAX_SESSION_CHECKPOINTS} checkpoints; remove one first`,
      )
    }

    this.checkpointCounter += 1
    const checkpoint: StoredSessionCheckpoint = {
      id: `checkpoint-g${this.generationCounter}-${this.checkpointCounter}`,
      name: normalized,
      generation: this.generationCounter,
      revision: this.revisionCounter,
      document: this.current,
    }
    this.checkpoints.set(checkpoint.id, checkpoint)
    return checkpointSummary(checkpoint)
  }

  /** Current-generation checkpoints in creation order. */
  listCheckpoints(): SessionCheckpoint[] {
    return [...this.checkpoints.values()].map(checkpointSummary)
  }

  /** Maximum retained checkpoints for the current generation. */
  get checkpointCapacity(): number {
    return MAX_SESSION_CHECKPOINTS
  }

  /** Retained checkpoint count for the current generation. */
  get checkpointCount(): number {
    return this.checkpoints.size
  }

  /**
   * Restore a checkpoint snapshot as exactly one ordinary edit: the current
   * document becomes one Undo step, Redo is invalidated, revision advances,
   * and the usual guard/publish hooks run. `baseRevision` must match the open
   * revision, and an id from an earlier project generation reports
   * `stale-checkpoint`.
   */
  restoreCheckpoint(
    id: unknown,
    baseRevision: number,
  ): SessionCheckpointRestore {
    if (this.active !== null) {
      throw new SessionCheckpointError(
        'busy',
        'Cannot restore a checkpoint while an edit transaction is active',
      )
    }
    const checkpointId = requireCheckpointId(id)
    if (baseRevision !== this.revisionCounter) {
      throw new SessionCheckpointError(
        'stale-revision',
        `Checkpoint restore is pinned to revision ${baseRevision}, but the open revision is ${this.revisionCounter}`,
      )
    }
    const checkpoint = this.requireCheckpoint(checkpointId)
    const applied = this.apply(
      () => checkpoint.document,
      `Restore checkpoint ${checkpoint.name}`,
    )
    return {
      checkpoint: checkpointSummary(checkpoint),
      applied,
      revision: this.revisionCounter,
      generation: this.generationCounter,
    }
  }

  /**
   * Remove one current-generation checkpoint. The stored snapshot alone is
   * dropped; document history, revision and the saved baseline are untouched.
   * Repeating a removal or naming an id from an earlier generation reports a
   * structured error.
   */
  removeCheckpoint(id: unknown): SessionCheckpoint {
    const checkpoint = this.requireCheckpoint(requireCheckpointId(id))
    this.checkpoints.delete(checkpoint.id)
    return checkpointSummary(checkpoint)
  }

  private requireCheckpoint(id: string): StoredSessionCheckpoint {
    const checkpoint = this.checkpoints.get(id)
    if (checkpoint !== undefined) {
      return checkpoint
    }
    const prefix = `checkpoint-g${this.generationCounter}-`
    if (id.startsWith('checkpoint-g') && !id.startsWith(prefix)) {
      throw new SessionCheckpointError(
        'stale-checkpoint',
        'The checkpoint belongs to a project that is no longer open',
      )
    }
    throw new SessionCheckpointError(
      'unknown-checkpoint',
      'No checkpoint with that id exists in this session',
    )
  }

  /**
   * Replace the open document with a validated snapshot and start a fresh
   * history. Used when opening a project; invalid documents leave the current
   * session untouched. Named checkpoints are scoped to the old project
   * generation and are dropped here; their ids report `stale-checkpoint`.
   */
  replaceDocument(document: unknown): void {
    assertValidProjectDocument(document)

    this.active = null
    this.pendingHistoryLabel = null
    this.history.length = 0
    this.redoHistory.length = 0
    this.checkpoints.clear()
    this.checkpointCounter = 0
    this.current = document
    this.revisionCounter += 1
    this.generationCounter += 1
    this.emit()
  }

  /**
   * Restore a recovered unsaved document with its pre-reload counters
   * (fpi). The snapshot was validated before it was stored; counters must
   * be nonnegative safe integers. History, redo and checkpoints start
   * empty: recovery preserves the committed document, revision and
   * generation, not the undo stacks (each history step is a full document).
   */
  restoreRecoveredDocument(
    document: ProjectDocument,
    counters: { revision: number; generation: number },
  ): void {
    assertValidProjectDocument(document)
    if (
      !Number.isSafeInteger(counters.revision) ||
      counters.revision < 0 ||
      !Number.isSafeInteger(counters.generation) ||
      counters.generation < 0
    ) {
      throw new Error('Recovered revision/generation must be nonnegative integers')
    }
    this.active = null
    this.pendingHistoryLabel = null
    this.history.length = 0
    this.redoHistory.length = 0
    this.checkpoints.clear()
    this.checkpointCounter = 0
    this.current = document
    this.revisionCounter = counters.revision
    this.generationCounter = counters.generation
    this.emit()
  }

  private assertGuardAllows(
    before: ProjectDocument,
    after: ProjectDocument,
  ): void {
    if (this.editGuard === null) {
      return
    }
    const message = this.editGuard(before, after)
    if (message !== null) {
      throw new Error(message)
    }
  }

  private runEdit(edit: DocumentEdit, baseline: ProjectDocument): ProjectDocument {
    const next = edit(baseline)
    assertValidProjectDocument(next)
    return next
  }

  private requireActive(): ActiveTransaction {
    if (this.active === null) {
      throw new Error('No edit transaction is active')
    }
    return this.active
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      listener(this.current)
    }
  }
}

/**
 * Balanced grain written explicitly into every fresh project (P05, design
 * P preset table): 2 logical-px cells, 0.65 Bayer strength, 4 bands.
 * Mirrors the P04 panel preset `BALANCED_GRAIN` in
 * `src/ui/lightingControls.ts`; kept here so the editor layer does not
 * import UI code. {@link createProject} clones the record, so callers
 * never share this object.
 */
export const BALANCED_NEW_PROJECT_GRAIN: GrainRecord = {
  cellPx: 2,
  strength: 0.65,
  bands: 4,
}

/**
 * Presentation for a brand-new project: dithered lighting explicitly on
 * with the Balanced grain profile (P05). Only fresh-editor / template
 * construction paths use this; generic `createProject`, imported
 * documents and the decoder stay free of default injection, so legacy
 * projects (absent grain) and saved-Off projects keep their exact
 * appearance and never gain fields or become dirty on open.
 */
export function balancedNewProjectPresentation(): ProjectPresentation {
  return {
    ditheredLighting: true,
    grain: { ...BALANCED_NEW_PROJECT_GRAIN },
  }
}

/** The empty project a fresh session starts from (Balanced shading, P05). */
export function createNewSessionDocument(): ProjectDocument {
  return createProject({
    name: 'Untitled project',
    presentation: balancedNewProjectPresentation(),
  })
}

/**
 * Start a fresh session in an existing {@link EditorSession}: replace the open
 * document with a new empty one through the standard validated replacement, so
 * history starts empty. Returns the new document. Throws when the replacement
 * is invalid, leaving the current session untouched.
 */
export function startNewSession(
  session: EditorSession,
  createDocument: () => ProjectDocument = createNewSessionDocument,
): ProjectDocument {
  const document = createDocument()
  session.replaceDocument(document)
  return document
}

function normalizeCheckpointName(name: unknown): string {
  if (typeof name !== 'string') {
    throw new SessionCheckpointError(
      'invalid-name',
      'A checkpoint name must be a nonblank string',
    )
  }
  const trimmed = name.trim()
  const length = [...trimmed].length
  if (length === 0) {
    throw new SessionCheckpointError(
      'invalid-name',
      'A checkpoint name must contain a nonblank character',
    )
  }
  if (length > MAX_SESSION_CHECKPOINT_NAME_LENGTH) {
    throw new SessionCheckpointError(
      'invalid-name',
      `A checkpoint name must be at most ${MAX_SESSION_CHECKPOINT_NAME_LENGTH} characters`,
    )
  }
  return trimmed
}

function requireCheckpointId(id: unknown): string {
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw new SessionCheckpointError(
      'unknown-checkpoint',
      'A checkpoint id must be a nonblank string',
    )
  }
  return id
}

function checkpointSummary(
  checkpoint: StoredSessionCheckpoint,
): SessionCheckpoint {
  return {
    id: checkpoint.id,
    name: checkpoint.name,
    generation: checkpoint.generation,
    revision: checkpoint.revision,
  }
}

function isHistoryTipProof(value: unknown): value is HistoryTipProof {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  const proof = value as Record<string, unknown>
  return (
    Number.isSafeInteger(proof.generation) &&
    Number.isSafeInteger(proof.revision) &&
    Number.isSafeInteger(proof.undoDepth) &&
    typeof proof.document === 'object' &&
    proof.document !== null &&
    typeof proof.previousDocument === 'object' &&
    proof.previousDocument !== null
  )
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Structural equality for the document types used by this milestone. This
 * lets a gesture that produces a fresh but unchanged snapshot avoid adding a
 * history step. Texture bytes are compared by value instead of by reference.
 */
function documentsEqual(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true
  }

  if (left instanceof Uint8Array || right instanceof Uint8Array) {
    if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array)) {
      return false
    }
    if (left.length !== right.length) {
      return false
    }
    for (let index = 0; index < left.length; index += 1) {
      if (left[index] !== right[index]) {
        return false
      }
    }
    return true
  }

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) {
      return false
    }
    if (left.length !== right.length) {
      return false
    }
    for (let index = 0; index < left.length; index += 1) {
      if (!documentsEqual(left[index], right[index])) {
        return false
      }
    }
    return true
  }

  if (!isRecord(left) || !isRecord(right)) {
    return false
  }

  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) {
    return false
  }

  for (const key of leftKeys) {
    if (
      !Object.prototype.hasOwnProperty.call(right, key) ||
      !documentsEqual(left[key], right[key])
    ) {
      return false
    }
  }

  return true
}
