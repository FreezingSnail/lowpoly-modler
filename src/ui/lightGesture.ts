/**
 * Continuous-light gesture controller (P03).
 *
 * One active gesture owns a baseline snapshot: the committed presentation
 * cloned at gesture start, plus the session revision/generation tokens.
 * Pointer/keyboard samples stage presentation patches outside the document;
 * only the latest staged patch per requested frame reaches the viewport as
 * a uniform-only preview (≤1 application per frame, zero document commits
 * and zero scene syncs per move). Release flushes the latest sample and
 * commits exactly one `session.apply` patch; cancelling (Escape, window
 * blur, pointercancel, lost capture, stale revision/generation, project
 * replacement, unmount — all funnel into {@link LightGestureController.cancel}
 * or the stale checks) restores the current committed rig preview and
 * records no history. Returning to the baseline value is a no-op commit.
 *
 * A competing gesture, or any gesture while the session already has an
 * editing transaction (`isEditing`), is rejected at `begin`.
 */

import {
  cloneProjectPresentation,
  patchProjectPresentation,
  type ProjectDocument,
  type ProjectPresentation,
  type ProjectPresentationPatch,
} from '../editor/document'

/** Session tokens a gesture snapshots and revalidates against. */
export interface LightGestureSessionState {
  revision: number
  generation: number
  isEditing: boolean
}

/** Result the commit callback reports back to the controller. */
export type LightGestureCommitResult = 'applied' | 'no-op' | 'rejected'

export type LightGestureOutcome =
  | 'committed'
  | 'no-op'
  | 'cancelled'
  | 'stale'
  | 'conflict'
  | 'rejected'
  | 'inactive'

export interface LightGestureResult {
  outcome: LightGestureOutcome
  applied: boolean
}

export interface LightGestureDeps {
  getState(): LightGestureSessionState
  /** Committed presentation as of call time (restores read it fresh). */
  getCommittedPresentation(): ProjectPresentation | undefined
  /** Uniform-only preview sink; never writes the document. */
  onPreview(presentation: ProjectPresentation | undefined): void
  /** Commit one staged patch through the session; one undo step max. */
  onCommit(patch: ProjectPresentationPatch): LightGestureCommitResult
  /** Frame scheduler; defaults to requestAnimationFrame/timeout. */
  requestFrame?(callback: () => void): unknown
  cancelFrame?(handle: unknown): void
}

export interface LightGestureToken {
  readonly owner: string
  readonly generation: number
  readonly revision: number
}

interface ActiveGesture {
  readonly token: LightGestureToken
  /** Cloned committed presentation captured at `begin`. */
  readonly baseline: ProjectPresentation | undefined
  stagedPatch: ProjectPresentationPatch | null
  /** Monotonic sample counter; compared against `flushedVersion`. */
  stagedVersion: number
  flushedVersion: number
  frameHandle: unknown
  frameScheduled: boolean
}

function clonePresentation(
  presentation: ProjectPresentation | undefined,
): ProjectPresentation | undefined {
  return presentation === undefined
    ? undefined
    : cloneProjectPresentation(presentation)
}

/**
 * Apply a staged patch to a presentation snapshot without a document.
 * `patchProjectPresentation` only reads `document.presentation`, so a
 * minimal carrier object suffices; it returns the carrier unchanged
 * (same reference) when the patch equals the baseline presentation.
 */
function candidatePresentation(
  baseline: ProjectPresentation | undefined,
  patch: ProjectPresentationPatch,
): { presentation: ProjectPresentation | undefined; changed: boolean } {
  const carrier = { presentation: baseline } as unknown as ProjectDocument
  const next = patchProjectPresentation(carrier, patch)
  return { presentation: next.presentation, changed: next !== carrier }
}

/** Parse numeric draft text: finite numbers only, blank is invalid. */
export function parseLightGestureNumber(text: string): number | null {
  const trimmed = text.trim()
  if (trimmed === '') return null
  const value = Number(trimmed)
  return Number.isFinite(value) ? value : null
}

function defaultRequestFrame(callback: () => void): unknown {
  const host = globalThis as {
    requestAnimationFrame?: (cb: () => void) => unknown
    setTimeout?: (cb: () => void, ms: number) => unknown
  }
  if (typeof host.requestAnimationFrame === 'function') {
    return host.requestAnimationFrame(callback)
  }
  return host.setTimeout?.(callback, 16)
}

function defaultCancelFrame(handle: unknown): void {
  const host = globalThis as {
    cancelAnimationFrame?: (handle: unknown) => void
    clearTimeout?: (handle: unknown) => void
  }
  host.cancelAnimationFrame?.(handle)
  host.clearTimeout?.(handle as ReturnType<typeof setTimeout>)
}

export class LightGestureController {
  private readonly deps: LightGestureDeps
  private readonly requestFrame: (callback: () => void) => unknown
  private readonly cancelFrame: (handle: unknown) => void
  private active: ActiveGesture | null = null

  constructor(deps: LightGestureDeps) {
    this.deps = deps
    this.requestFrame = deps.requestFrame ?? defaultRequestFrame
    this.cancelFrame = deps.cancelFrame ?? defaultCancelFrame
  }

  /** Owner of the active gesture, or null when idle. */
  get activeOwner(): string | null {
    return this.active?.token.owner ?? null
  }

  isActive(token?: LightGestureToken): boolean {
    return (
      this.active !== null &&
      (token === undefined || this.active.token === token)
    )
  }

  /**
   * Begin the one active gesture for `owner`, snapshotting the committed
   * presentation + revision/generation. Returns null when another gesture
   * owns the controller or the session is already editing. Re-beginning
   * with the same owner returns the existing token.
   */
  begin(owner: string): LightGestureToken | null {
    if (this.active !== null) {
      return this.active.token.owner === owner ? this.active.token : null
    }
    const state = this.deps.getState()
    if (state.isEditing) return null
    const token: LightGestureToken = Object.freeze({
      owner,
      generation: state.generation,
      revision: state.revision,
    })
    this.active = {
      token,
      baseline: clonePresentation(this.deps.getCommittedPresentation()),
      stagedPatch: null,
      stagedVersion: 0,
      flushedVersion: 0,
      frameHandle: null,
      frameScheduled: false,
    }
    return token
  }

  /**
   * Stage the latest sample. At most one preview is queued per frame;
   * samples inside the same frame collapse to the newest patch. Returns
   * false when the token is not the active gesture or the gesture went
   * stale (which aborts it and restores the committed preview).
   */
  stage(token: LightGestureToken, patch: ProjectPresentationPatch): boolean {
    const active = this.match(token)
    if (active === null) return false
    if (this.staleOutcome(active) !== null) {
      this.abort(active)
      return false
    }
    active.stagedPatch = { ...active.stagedPatch, ...patch }
    active.stagedVersion += 1
    if (!active.frameScheduled) {
      active.frameScheduled = true
      active.frameHandle = this.requestFrame(() => {
        active.frameScheduled = false
        active.frameHandle = null
        if (this.active === active) this.flushPreview()
      })
    }
    return true
  }

  /** Push the latest staged sample to the preview sink now, if unflushed. */
  flushPreview(token?: LightGestureToken): boolean {
    const active =
      token === undefined ? this.active : this.match(token)
    if (active === null || active.stagedPatch === null) return false
    if (this.staleOutcome(active) !== null) {
      this.abort(active)
      return false
    }
    if (active.flushedVersion === active.stagedVersion) return false
    const candidate = candidatePresentation(active.baseline, active.stagedPatch)
    this.deps.onPreview(candidate.presentation)
    active.flushedVersion = active.stagedVersion
    return true
  }

  /**
   * Release: flush the latest sample, then commit one patch. A candidate
   * equal to the baseline (return-to-start, or no samples) records no
   * history. Stale/conflicting gestures restore and commit nothing.
   */
  commit(token?: LightGestureToken): LightGestureResult {
    const active =
      token === undefined ? this.active : this.match(token)
    if (active === null) return { outcome: 'inactive', applied: false }
    this.cancelQueuedFrame(active)

    const stale = this.staleOutcome(active)
    if (stale !== null) {
      this.abort(active)
      return { outcome: stale, applied: false }
    }

    if (active.stagedPatch === null) {
      this.active = null
      return { outcome: 'no-op', applied: false }
    }

    const patch = active.stagedPatch
    const candidate = candidatePresentation(active.baseline, patch)
    if (!candidate.changed) {
      const wasFlushed = active.flushedVersion > 0
      this.active = null
      if (wasFlushed) this.restoreCommittedPreview()
      return { outcome: 'no-op', applied: false }
    }

    // Flush latest synchronously before the single session commit.
    if (active.flushedVersion !== active.stagedVersion) {
      this.deps.onPreview(candidate.presentation)
      active.flushedVersion = active.stagedVersion
    }
    const wasFlushed = active.flushedVersion > 0
    this.active = null

    let result: LightGestureCommitResult
    try {
      result = this.deps.onCommit(patch)
    } catch {
      result = 'rejected'
    }
    if (result === 'applied') return { outcome: 'committed', applied: true }
    if (wasFlushed) this.restoreCommittedPreview()
    return {
      outcome: result === 'rejected' ? 'rejected' : 'no-op',
      applied: false,
    }
  }

  /** Cancel: drop queued previews and restore the committed rig. */
  cancel(token?: LightGestureToken): LightGestureResult {
    const active =
      token === undefined ? this.active : this.match(token)
    if (active === null) return { outcome: 'inactive', applied: false }
    this.abort(active)
    return { outcome: 'cancelled', applied: false }
  }

  /**
   * Abort when the session moved on under the gesture (revision bump from
   * undo/other edits, project replacement, or a foreign editing
   * transaction). Returns whether a gesture was aborted.
   */
  invalidateIfStale(): boolean {
    const active = this.active
    if (active === null || this.staleOutcome(active) === null) return false
    this.abort(active)
    return true
  }

  /** Unmount cleanup: identical to cancel. */
  dispose(): void {
    if (this.active !== null) this.abort(this.active)
  }

  private match(token: LightGestureToken): ActiveGesture | null {
    return this.active !== null && this.active.token === token
      ? this.active
      : null
  }

  private staleOutcome(active: ActiveGesture): 'stale' | 'conflict' | null {
    const state = this.deps.getState()
    if (state.isEditing) return 'conflict'
    if (
      state.revision !== active.token.revision ||
      state.generation !== active.token.generation
    ) {
      return 'stale'
    }
    return null
  }

  private cancelQueuedFrame(active: ActiveGesture): void {
    if (active.frameScheduled) {
      this.cancelFrame(active.frameHandle)
      active.frameScheduled = false
      active.frameHandle = null
    }
  }

  private restoreCommittedPreview(): void {
    this.deps.onPreview(this.deps.getCommittedPresentation())
  }

  private abort(active: ActiveGesture): void {
    this.cancelQueuedFrame(active)
    const wasFlushed = active.flushedVersion > 0
    if (this.active === active) this.active = null
    if (wasFlushed) this.restoreCommittedPreview()
  }
}
