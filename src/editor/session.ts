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
  private readonly history: ProjectDocument[] = []
  /** Snapshots undone from the tip, newest last, until a new edit branches. */
  private readonly redoHistory: ProjectDocument[] = []
  private active: ActiveTransaction | null = null
  private editGuard: SessionEditGuard | null = null
  private beforePublishHook: SessionBeforePublishHook | null = null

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
  apply(edit: DocumentEdit): boolean {
    if (this.active !== null) {
      throw new Error('Cannot apply an edit while a transaction is active')
    }

    let next = this.runEdit(edit, this.current)
    if (this.beforePublishHook !== null) {
      next = this.beforePublishHook(this.current, next)
    }
    if (documentsEqual(next, this.current)) {
      return false
    }
    this.assertGuardAllows(this.current, next)

    this.history.push(this.current)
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
  begin(): void {
    if (this.active !== null) {
      throw new Error('An edit transaction is already active')
    }

    this.active = { baseline: this.current }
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
  commit(): boolean {
    const active = this.requireActive()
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

    this.history.push(active.baseline)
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

    this.redoHistory.push(this.current)
    this.current = previous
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

    this.history.push(this.current)
    this.current = next
    this.revisionCounter += 1
    this.emit()
    return true
  }

  /**
   * Replace the open document with a validated snapshot and start a fresh
   * history. Used when opening a project; invalid documents leave the current
   * session untouched.
   */
  replaceDocument(document: unknown): void {
    assertValidProjectDocument(document)

    this.active = null
    this.history.length = 0
    this.redoHistory.length = 0
    this.current = document
    this.revisionCounter += 1
    this.generationCounter += 1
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
