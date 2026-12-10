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

export { ProjectDocumentValidationError }

/**
 * Owns the open-project generation and the shared file-request identity used
 * to supersede pending Open and Import work, and commits replacements into
 * the session in the order described above.
 */
export class ProjectLifecycle {
  private generationCounter = 0
  private fileRequestCounter = 0

  constructor(
    private readonly session: EditorSession,
    private adapters: ProjectReplacementAdapters = {},
  ) {}

  /** Identity of the currently open project instance. */
  get generation(): number {
    return this.generationCounter
  }

  /** Whether an async outcome still belongs to the open project. */
  isGenerationCurrent(generation: number): boolean {
    return isProjectGenerationCurrent(this.generationCounter, generation)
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
   * Start a fresh empty project through the same boundary as Open. The
   * factory runs and its document is validated before any old-project work
   * is cancelled, so a factory failure preserves the current project.
   */
  newProject(
    createDocument: () => ProjectDocument = createNewSessionDocument,
  ): ProjectReplacementOutcome {
    return this.commitReplacement(
      this.prepareReplacement({ filename: '', document: createDocument() }),
    )
  }

  /**
   * Run a project picker and commit its candidate through this boundary.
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
  async openFromPicker(
    open: () => Promise<ProjectReplacementCandidate | null>,
  ): Promise<ProjectOpenOutcome> {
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
      return this.commitReplacement(this.prepareReplacement(candidate))
    } catch (error) {
      return { status: 'failed', error }
    }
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

    adapters.invalidatePinnedWork?.(generation, previousGeneration)
    this.notifyBridges(generation, prepared.document.name)
    adapters.resetProjectScopedState?.(generation)

    // Publishing last guarantees subscribers see the new document together
    // with the new generation, and with project-scoped state already reset.
    this.session.replaceDocument(prepared.document)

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
