/**
 * Project replacement lifecycle for Open and New.
 *
 * This React-independent owner is the single boundary through which a
 * successful project replacement reaches the `EditorSession`. Candidates are
 * prepared and validated before anything is touched, so a cancelled picker,
 * an invalid candidate, or a failed New factory preserves the current
 * document, history, selection, grant and pending import. At commit the
 * generation advances *before* the session publishes the new document, so a
 * subscriber can never observe the replacement document under the old
 * generation. Old-project work is cancelled first, generation-pinned
 * integrations (the external texture link, lowpoly-modler-61z) are
 * invalidated synchronously, and project-scoped view state is reset by the
 * host app through adapters before the new document is published.
 *
 * The lifecycle also owns the saved snapshot: the committed document last
 * loaded or successfully saved for the current generation. Dirty state is
 * identity against that snapshot, so Undo returning to the exact saved
 * snapshot is clean again (and Redo away from it is dirty), while a fresh
 * edit that happens to reproduce the saved content stays dirty. One save is
 * pending per window: it captures the committed snapshot and generation up
 * front, and only a successful outcome for that capture advances the
 * baseline to it — edits committed during the save therefore stay dirty, and
 * a stale outcome can never update a replacement project. A dirty
 * replacement is gated by a confirmation scoped to the generation and the
 * committed snapshot at consent time; any newer edit makes that
 * confirmation stale and requires a fresh decision.
 *
 * Operation-specific identity checks stay with their owners: the session
 * revision, selection snapshots and dialog operation ids are re-verified by
 * their existing guards, which read `generation` from here.
 */

import {
  assertValidProjectDocument,
  ProjectDocumentValidationError,
  type ProjectDocument,
} from './document'
import {
  advanceProjectGeneration,
  isProjectGenerationCurrent,
} from '../desktop/projectGeneration'
import { createNewSessionDocument, type EditorSession } from './session'

/** A picked or freshly created project, not yet validated for replacement. */
export interface ProjectReplacementCandidate {
  filename: string
  document: unknown
}

/** A candidate that passed document validation and is ready to commit. */
export interface PreparedProjectReplacement {
  filename: string
  document: ProjectDocument
}

/**
 * Host-app hooks fired by the lifecycle at commit time, in declaration order.
 * They must be synchronous: cancellation and invalidation have to take
 * effect before the new document is published. Bridge notification is the
 * one exception — it is best-effort and may return a promise.
 */
export interface ProjectReplacementAdapters {
  /** Cancel gestures, workers, dialogs and paint strokes of the old project. */
  cancelActiveWork?: () => void
  /**
   * Synchronously invalidate work pinned to the previous generation (for
   * example the external texture link's target) so a late callback can
   * neither commit into nor report status over the replacement project.
   */
  invalidatePinnedWork?: (
    generation: number,
    previousGeneration: number,
  ) => void
  /**
   * Deliver the new identity (generation and project name) to integration
   * adapters such as the desktop scene bridge. A failure here never rolls
   * back a replacement; the lifecycle swallows it.
   */
  notifyProjectChanged?: (
    generation: number,
    projectName: string,
  ) => void | Promise<void>
  /** Reset selection, visibility, pending import and other viewed state. */
  resetProjectScopedState?: (generation: number) => void
}

export type ProjectReplacementOutcome = {
  status: 'replaced'
  generation: number
  filename: string
  document: ProjectDocument
}

export type ProjectOpenOutcome =
  | ProjectReplacementOutcome
  | { status: 'cancelled' }
  | { status: 'stale' }
  | { status: 'failed'; error: unknown }

/** A picked project that passed validation but has not committed yet. */
export type PreparedOpenOutcome =
  | { status: 'prepared'; prepared: PreparedProjectReplacement }
  | { status: 'cancelled' }
  | { status: 'stale' }
  | { status: 'failed'; error: unknown }

/**
 * The one pending project save for the window. It pins the committed
 * snapshot and generation captured when the save started, so its outcome can
 * only ever mark that snapshot saved — never a newer edit, and never a
 * replacement project.
 */
export interface PendingProjectSave {
  readonly id: number
  readonly generation: number
  /** The committed snapshot captured at save start. */
  readonly document: ProjectDocument
  /** The session revision at which `document` was committed. */
  readonly revision: number
}

/** A caller-pinned snapshot for {@link ProjectLifecycle.saveProject}. */
export interface PinnedProjectSave {
  readonly document: ProjectDocument
  readonly revision: number
}

/** Generation/revision pin handed to a save writer for dispatch guards. */
export interface ProjectSaveContext {
  readonly id: number
  readonly generation: number
  readonly revision: number
  /**
   * Whether this save is still the window's pending save for the current
   * generation. A project replacement flips this false before the new
   * project publishes, so a writer can guard its dispatch atomically.
   */
  isCurrent: () => boolean
}

/**
 * Writes a captured project snapshot and reports the destination filename.
 * Returning `null` means the user cancelled the native save dialog (or the
 * writer skipped dispatch because `context.isCurrent()` was false); a
 * rejection is a save failure. The browser writer returns after the download
 * has started, which is the browser's success outcome.
 */
export type ProjectSaveWriter = (
  document: ProjectDocument,
  context: ProjectSaveContext,
) => Promise<string | null> | string | null

export type ProjectSaveOutcome =
  | {
      status: 'saved'
      filename: string
      generation: number
      /** The snapshot this save marked saved. */
      document: ProjectDocument
      /** Whether the *current* committed snapshot still differs from the baseline. */
      isDirty: boolean
    }
  | {
      status: 'cancelled'
      generation: number
      document: ProjectDocument
      isDirty: boolean
    }
  | {
      status: 'failed'
      error: unknown
      generation: number
      document: ProjectDocument
      isDirty: boolean
    }
  | { status: 'already-pending'; generation: number; document: ProjectDocument; isDirty: boolean }
  | { status: 'stale'; generation: number }

/**
 * Consent to replace a dirty project, scoped to exactly the generation and
 * committed snapshot that were current when consent was requested. Any
 * newer committed edit makes it stale.
 */
export interface DirtyReplacementConfirmation {
  readonly id: number
  readonly generation: number
  /** The committed snapshot consent was requested for. */
  readonly document: ProjectDocument
}

export type DirtyReplacementGate =
  | { status: 'clean' }
  | {
      status: 'confirmation-required'
      confirmation: DirtyReplacementConfirmation
    }

/**
 * Outcome of the guarded template replacement used by MCP `new_project`.
 * Guard order is fixed: a pending save reports `busy` first, then an
 * active edit gesture, then the dirty gate. Every non-`replaced` outcome
 * leaves the document, history, selection and destination untouched (the
 * dirty confirmation issued for the gate check is withdrawn immediately —
 * unlike the UI dialog flow, an MCP caller cannot answer it).
 */
export type GuardedTemplateReplacementOutcome =
  | {
      status: 'replaced'
      generation: number
      revision: number
      document: ProjectDocument
    }
  | {
      status: 'busy'
      reason: 'save-pending' | 'editing'
      generation: number
      revision: number
    }
  | { status: 'confirmation-required'; generation: number; revision: number }
  | { status: 'failed'; error: unknown }

export { ProjectDocumentValidationError }

/**
 * Owns the open-project generation and the shared file-request identity used
 * to supersede pending Open and Import work, and commits replacements into
 * the session in the order described above.
 */
export class ProjectLifecycle {
  private generationCounter = 0
  private fileRequestCounter = 0
  /**
   * Committed snapshot last loaded or saved for the current generation.
   * The session document at construction is the initial clean baseline.
   */
  private savedDocumentValue: ProjectDocument
  /** Session revision of {@link savedDocumentValue} for this generation. */
  private savedRevisionValue: number
  private pendingSaveValue: PendingProjectSave | null = null
  private saveCounter = 0
  private pendingConfirmationValue: DirtyReplacementConfirmation | null = null
  private confirmationCounter = 0

  constructor(
    private readonly session: EditorSession,
    private adapters: ProjectReplacementAdapters = {},
  ) {
    this.savedDocumentValue = session.committedDocument
    this.savedRevisionValue = session.revision
  }

  /** Identity of the currently open project instance. */
  get generation(): number {
    return this.generationCounter
  }

  /** Whether an async outcome still belongs to the open project. */
  isGenerationCurrent(generation: number): boolean {
    return isProjectGenerationCurrent(this.generationCounter, generation)
  }

  /**
   * Restore the saved baseline and generation of a recovered unsaved
   * project (fpi, fresh renderer load). The recovered saved document
   * becomes the clean baseline at its recovered saved revision, so the
   * recovered current document keeps its exact dirty identity; counters
   * continue from the pre-reload values instead of restarting at zero.
   */
  restoreRecoveredProject(recovered: {
    savedDocument: ProjectDocument
    savedRevision: number
    generation: number
  }): void {
    assertValidProjectDocument(recovered.savedDocument)
    if (
      !Number.isSafeInteger(recovered.savedRevision) ||
      recovered.savedRevision < 0 ||
      !Number.isSafeInteger(recovered.generation) ||
      recovered.generation < 0
    ) {
      throw new Error('Recovered saved revision/generation must be nonnegative integers')
    }
    this.savedDocumentValue = recovered.savedDocument
    this.savedRevisionValue = recovered.savedRevision
    this.generationCounter = recovered.generation
    this.pendingSaveValue = null
    this.pendingConfirmationValue = null
  }

  /**
   * Start a file request (Open picker or model import), superseding any
   * pending one. Returns the request identity to recheck on completion.
   */
  beginFileRequest(): number {
    this.fileRequestCounter += 1
    return this.fileRequestCounter
  }

  /** The latest begun file request; older requests are stale. */
  get currentFileRequestId(): number {
    return this.fileRequestCounter
  }

  /** Whether a begun file request still owns the UI and scene. */
  isFileRequestCurrent(requestId: number): boolean {
    return requestId === this.fileRequestCounter
  }

  /** Committed snapshot last loaded or successfully saved for this generation. */
  get savedDocument(): ProjectDocument {
    return this.savedDocumentValue
  }

  /**
   * Session revision of {@link savedDocument}: the revision a successful
   * save or load last baselined. An edit committed during a pending save
   * advances the session revision past this value and stays dirty.
   */
  get savedRevision(): number {
    return this.savedRevisionValue
  }

  /**
   * Whether the current committed snapshot differs from the saved snapshot.
   * Identity, not revision or content: Undo back to the saved snapshot
   * object is clean, Redo away from it is dirty again, and an active
   * gesture's previews do not count (the committed snapshot is its
   * baseline until it commits).
   */
  get isDirty(): boolean {
    return this.session.committedDocument !== this.savedDocumentValue
  }

  /** The in-flight save, if any. At most one runs per window. */
  get pendingSave(): PendingProjectSave | null {
    return this.pendingSaveValue
  }

  /** Whether a project save is currently pending. */
  get isSavePending(): boolean {
    return this.pendingSaveValue !== null
  }

  /** The replacement confirmation currently on offer, if any. */
  get pendingDirtyConfirmation(): DirtyReplacementConfirmation | null {
    return this.pendingConfirmationValue
  }

  /**
   * Run the window's one pending save against the committed snapshot
   * captured now. Success advances the saved baseline to that captured
   * snapshot only, so an edit committed while the write is pending stays
   * dirty. Cancellation and failure keep the previous baseline. A save
   * whose capture was superseded by a replacement reports `stale` and
   * touches nothing in the new project. A second call while one is pending
   * reports `already-pending` and never invokes its writer.
   */
  async saveProject(
    write: ProjectSaveWriter,
    pinned?: PinnedProjectSave,
  ): Promise<ProjectSaveOutcome> {
    const generation = this.generationCounter
    const inFlight = this.pendingSaveValue
    if (inFlight !== null) {
      return {
        status: 'already-pending',
        generation,
        document: inFlight.document,
        isDirty: this.isDirty,
      }
    }

    this.saveCounter += 1
    const pending: PendingProjectSave = {
      id: this.saveCounter,
      generation,
      // A pinned save (the MCP host hook) writes exactly the caller's
      // captured snapshot and revision; the default captures the committed
      // snapshot now. Either way the baseline can only advance to the
      // captured pair, never to a newer edit or a replacement project.
      document: pinned?.document ?? this.session.committedDocument,
      revision: pinned?.revision ?? this.session.revision,
    }
    this.pendingSaveValue = pending
    const context: ProjectSaveContext = {
      id: pending.id,
      generation: pending.generation,
      revision: pending.revision,
      isCurrent: () => this.isPendingSaveCurrent(pending),
    }

    let filename: string | null
    try {
      filename = await write(pending.document, context)
    } catch (error) {
      if (!this.isPendingSaveCurrent(pending)) {
        return { status: 'stale', generation }
      }
      this.pendingSaveValue = null
      return {
        status: 'failed',
        error,
        generation,
        document: pending.document,
        isDirty: this.isDirty,
      }
    }

    if (!this.isPendingSaveCurrent(pending)) {
      return { status: 'stale', generation }
    }
    this.pendingSaveValue = null
    if (filename === null) {
      return {
        status: 'cancelled',
        generation,
        document: pending.document,
        isDirty: this.isDirty,
      }
    }

    this.savedDocumentValue = pending.document
    this.savedRevisionValue = pending.revision
    return {
      status: 'saved',
      filename,
      generation,
      document: pending.document,
      isDirty: this.isDirty,
    }
  }

  private isPendingSaveCurrent(pending: PendingProjectSave): boolean {
    return (
      this.pendingSaveValue?.id === pending.id &&
      this.generationCounter === pending.generation
    )
  }

  /**
   * Decide whether a replacement may proceed immediately. A clean project
   * proceeds (and any earlier confirmation is dropped); a dirty project
   * requires confirmation scoped to the current generation and committed
   * snapshot. Calling this again supersedes the previous confirmation.
   */
  gateReplacement(): DirtyReplacementGate {
    if (!this.isDirty) {
      this.pendingConfirmationValue = null
      return { status: 'clean' }
    }
    this.confirmationCounter += 1
    const confirmation: DirtyReplacementConfirmation = {
      id: this.confirmationCounter,
      generation: this.generationCounter,
      document: this.session.committedDocument,
    }
    this.pendingConfirmationValue = confirmation
    return { status: 'confirmation-required', confirmation }
  }

  /**
   * Whether a confirmation still scopes the consent decision: it is the
   * pending confirmation, for the current generation, and the committed
   * snapshot has not changed since it was issued (and is still dirty).
   */
  isDirtyConfirmationCurrent(
    confirmation: DirtyReplacementConfirmation,
  ): boolean {
    return (
      this.pendingConfirmationValue?.id === confirmation.id &&
      confirmation.generation === this.generationCounter &&
      confirmation.document === this.session.committedDocument &&
      this.isDirty
    )
  }

  /**
   * Accept a Discard decision. Returns true only when the confirmation is
   * still current; the caller rechecks and requests fresh confirmation
   * otherwise (for example after an edit arrived while the dialog or a
   * dependent Save was pending).
   */
  discardDirtyConfirmation(
    confirmation: DirtyReplacementConfirmation,
  ): boolean {
    if (!this.isDirtyConfirmationCurrent(confirmation)) {
      return false
    }
    this.pendingConfirmationValue = null
    return true
  }

  /** Drop a pending confirmation (Cancel), optionally only if it is this one. */
  cancelDirtyConfirmation(
    confirmation?: DirtyReplacementConfirmation,
  ): void {
    if (
      confirmation === undefined ||
      this.pendingConfirmationValue?.id === confirmation.id
    ) {
      this.pendingConfirmationValue = null
    }
  }

  /** Replace adapter hooks (the host app refreshes them every render). */
  updateAdapters(adapters: ProjectReplacementAdapters): void {
    this.adapters = { ...this.adapters, ...adapters }
  }

  /**
   * Validate a candidate without touching the session, adapters or
   * generation. Throws `ProjectDocumentValidationError` for an invalid
   * candidate, leaving the current project exactly as it was.
   */
  prepareReplacement(
    candidate: ProjectReplacementCandidate,
  ): PreparedProjectReplacement {
    assertValidProjectDocument(candidate.document)
    return {
      filename: candidate.filename,
      document: candidate.document as ProjectDocument,
    }
  }

  /** Prepare and commit a picked project in one step. */
  replaceProject(
    candidate: ProjectReplacementCandidate,
  ): ProjectReplacementOutcome {
    return this.commitReplacement(this.prepareReplacement(candidate))
  }

  /**
   * Validate a fresh empty project without committing it, so the caller can
   * gate a dirty replacement on confirmation before anything is cancelled.
   * The factory runs and its document is validated up front, so a factory
   * failure preserves the current project.
   */
  prepareNewProject(
    createDocument: () => ProjectDocument = createNewSessionDocument,
  ): PreparedProjectReplacement {
    return this.prepareReplacement({
      filename: '',
      document: createDocument(),
    })
  }

  /** Start a fresh empty project through the same boundary as Open. */
  newProject(
    createDocument: () => ProjectDocument = createNewSessionDocument,
  ): ProjectReplacementOutcome {
    return this.commitReplacement(this.prepareNewProject(createDocument))
  }

  /**
   * Guarded replacement for a built-in template document (MCP
   * `new_project`). Mirrors the UI New flow — validate the candidate
   * first, gate on the dirty baseline, then commit through the same
   * boundary — with the MCP guard order in front of it: pending save →
   * `busy`, active edit gesture → `busy`, dirty → `confirmation-required`
   * (no mutation; the caller resolves locally, there is no force path).
   * On success the replacement becomes the new saved baseline exactly
   * like a UI New: generation advances, history and project-scoped state
   * reset through the adapters, and the session publishes last.
   */
  replaceWithTemplate(
    createDocument: () => ProjectDocument,
  ): GuardedTemplateReplacementOutcome {
    if (this.pendingSaveValue !== null) {
      return {
        status: 'busy',
        reason: 'save-pending',
        generation: this.generationCounter,
        revision: this.session.revision,
      }
    }
    if (this.session.isEditing) {
      return {
        status: 'busy',
        reason: 'editing',
        generation: this.generationCounter,
        revision: this.session.revision,
      }
    }
    let prepared: PreparedProjectReplacement
    try {
      prepared = this.prepareReplacement({
        filename: '',
        document: createDocument(),
      })
    } catch (error) {
      return { status: 'failed', error }
    }
    const gate = this.gateReplacement()
    if (gate.status === 'confirmation-required') {
      // An MCP caller cannot answer the UI confirmation, so withdraw it:
      // the attempt leaves no pending confirmation behind.
      this.cancelDirtyConfirmation(gate.confirmation)
      return {
        status: 'confirmation-required',
        generation: this.generationCounter,
        revision: this.session.revision,
      }
    }
    const outcome = this.commitReplacement(prepared)
    return {
      status: 'replaced',
      generation: outcome.generation,
      revision: this.session.revision,
      document: outcome.document,
    }
  }

  /**
   * Commit a previously prepared replacement through this boundary. The
   * caller is responsible for the dirty gate: prepare first, gate on the
   * saved snapshot, then commit the prepared candidate unchanged.
   */
  commitPreparedReplacement(
    prepared: PreparedProjectReplacement,
  ): ProjectReplacementOutcome {
    return this.commitReplacement(prepared)
  }

  /**
   * Run a project picker and validate its candidate without committing.
   * A cancelled picker or a superseded request changes nothing; an invalid
   * candidate reports `failed` and preserves the current project, including
   * pending import state, which is only reset by a successful commit.
   *
   * The attempt deliberately does not supersede a pending file request up
   * front: supersession happens at commit, so cancelling the picker leaves
   * an in-flight import's request identity (and its busy state) intact.
   * A New or import begun while the picker is pending bumps the counter and
   * makes this request stale instead.
   */
  async prepareOpenFromPicker(
    open: () => Promise<ProjectReplacementCandidate | null>,
  ): Promise<PreparedOpenOutcome> {
    const requestId = this.currentFileRequestId
    let candidate: ProjectReplacementCandidate | null
    try {
      candidate = await open()
    } catch (error) {
      return this.isFileRequestCurrent(requestId)
        ? { status: 'failed', error }
        : { status: 'stale' }
    }
    if (!this.isFileRequestCurrent(requestId)) {
      return { status: 'stale' }
    }
    if (candidate === null) {
      return { status: 'cancelled' }
    }
    try {
      return { status: 'prepared', prepared: this.prepareReplacement(candidate) }
    } catch (error) {
      return { status: 'failed', error }
    }
  }

  /** Run a project picker and commit its candidate through this boundary. */
  async openFromPicker(
    open: () => Promise<ProjectReplacementCandidate | null>,
  ): Promise<ProjectOpenOutcome> {
    const outcome = await this.prepareOpenFromPicker(open)
    if (outcome.status !== 'prepared') {
      return outcome
    }
    return this.commitReplacement(outcome.prepared)
  }

  private commitReplacement(
    prepared: PreparedProjectReplacement,
  ): ProjectReplacementOutcome {
    const { adapters } = this
    // Old-project work ends while its generation is still current, so any
    // snapshot it publishes on the way out is coherently old-generation.
    adapters.cancelActiveWork?.()

    // Any pending Open or Import request is superseded by the replacement.
    this.beginFileRequest()

    // Advance the identity before publishing the document or notifying
    // adapters: from here on, old-generation callbacks are stale and the
    // new generation is the only one a subscriber can observe.
    const previousGeneration = this.generationCounter
    this.generationCounter = advanceProjectGeneration(
      previousGeneration,
      prepared,
    )
    const generation = this.generationCounter

    // The replacement is the new saved baseline, clean by definition, and
    // any save or dirty confirmation scoped to the old project is over.
    // Settling this before the document publishes means a subscriber
    // reading `isDirty` during the publish already sees the new project
    // as clean, and a late save outcome reports `stale` instead of
    // rewriting the new project's baseline.
    this.savedDocumentValue = prepared.document
    this.pendingSaveValue = null
    this.pendingConfirmationValue = null

    adapters.invalidatePinnedWork?.(generation, previousGeneration)
    this.notifyBridges(generation, prepared.document.name)
    adapters.resetProjectScopedState?.(generation)

    // Publishing last guarantees subscribers see the new document together
    // with the new generation, and with project-scoped state already reset.
    this.session.replaceDocument(prepared.document)
    this.savedRevisionValue = this.session.revision

    return {
      status: 'replaced',
      generation,
      filename: prepared.filename,
      document: prepared.document,
    }
  }

  private notifyBridges(generation: number, projectName: string): void {
    try {
      const notified = this.adapters.notifyProjectChanged?.(
        generation,
        projectName,
      )
      if (notified !== undefined) {
        // The editor stays usable when a bridge is offline; a failed
        // notification must never roll back or surface over the replacement.
        void Promise.resolve(notified).catch(() => undefined)
      }
    } catch {
      // Best-effort delivery, as above.
    }
  }
}
