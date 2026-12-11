/**
 * Deterministic coordinator for the Aseprite texture link.
 *
 * Transport (Tauri) accepts and coalesces binary frames; this module owns the
 * renderer-side decision to commit one of them. It is deliberately free of
 * React, DOM and Rust dependencies so the conflict rules can be tested as pure
 * state transitions:
 *
 * - one pending snapshot, newest sequence wins while a Modler gesture runs;
 * - identity, dimensions, UV layout and part protections are rechecked at the
 *   moment of commit, not only when pairing started;
 * - local edits that changed the linked pixels pause the link instead of being
 *   silently overwritten, including a local undo of our own applied frame;
 * - identical composites and stale/duplicate sequences never touch pixels or
 *   history;
 * - exactly one commit callback, so one applied or coalesced group is one undo
 *   step in `EditorSession`.
 */

import type { ProjectDocument } from '../editor/document'
import type { PartViewState } from '../editor/editability'
import { texturePageLockedBlock } from '../editor/editPolicy'
import {
  applyAsepriteFrame,
  textureUvSignature,
  type AsepriteFrame,
  type AsepriteLinkTarget,
} from './asepriteLink'

/** Why the link can no longer accept frames. */
export type AsepriteCoordinatorPauseReason =
  | 'wrong-size'
  | 'protected-part'
  | 'local-edit'

export type AsepriteCoordinatorOutcome =
  | {
      status: 'applied'
      document: ProjectDocument
      seq: number
      sessionId?: string
      changedBytes: number
      coalesced: boolean
    }
  | { status: 'unchanged'; seq: number; sessionId?: string; coalesced: boolean }
  | { status: 'deferred'; seq: number; sessionId?: string }
  | { status: 'stale'; seq: number; sessionId?: string }
  | {
      status: 'paused'
      seq?: number
      sessionId?: string
      reason: AsepriteCoordinatorPauseReason
    }
  | { status: 'disconnected'; seq?: number; sessionId?: string; reason: string }

export interface AsepriteCoordinatorOptions {
  /** Committed snapshot at the current revision. */
  getDocument: () => ProjectDocument
  /** Replacement generation owned by the desktop shell. */
  getGeneration: () => number
  /** Apply one immutable document snapshot. Returns whether undo advanced. */
  commit: (document: ProjectDocument) => boolean
  /** Hidden or locked parts that must not be bypassed by a full-page link. */
  getProtectedPartIds?: () => ReadonlySet<string>
  /**
   * Session-only view state for the shared lock policy. A whole-page
   * replacement is checked against every part mapped into the pinned
   * page, so any locked mapped part pauses the link. Hidden parts
   * alone never block through this seam; presentation protection for
   * hidden parts stays with `getProtectedPartIds`.
   */
  getPartViewState?: () => PartViewState | null
  getIsEditing?: () => boolean
}

export interface AsepriteCoordinator {
  /** Pin a validated target. The current texture bytes become the baseline. */
  link(target: AsepriteLinkTarget): void
  /** Stop accepting frames until an explicit new link. */
  disconnect(): void
  /** Stop accepting frames and keep the last valid pixels visible. */
  pause(reason: AsepriteCoordinatorPauseReason): void
  /** Accept one coalesced transport frame. */
  accept(frame: AsepriteFrame): AsepriteCoordinatorOutcome
  /** Revalidate the newest pending frame once a gesture is idle. */
  settle(): AsepriteCoordinatorOutcome | null
  /**
   * Notice a committed document change made outside the coordinator. Returns
   * `paused` with `local-edit` when the linked pixels drifted from the accepted
   * baseline; an own apply updates the baseline before notification.
   */
  observe(): AsepriteCoordinatorOutcome | null
  readonly target: AsepriteLinkTarget | null
  readonly lastAcceptedSeq: number
  readonly pausedReason: AsepriteCoordinatorPauseReason | null
  hasPending(): boolean
}

function clonePixels(pixels: Uint8Array): Uint8Array {
  return new Uint8Array(pixels)
}

function samePixels(left: Uint8Array, right: Uint8Array): boolean {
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

export function createAsepriteCoordinator(
  options: AsepriteCoordinatorOptions,
): AsepriteCoordinator {
  const {
    getDocument,
    getGeneration,
    commit,
    getProtectedPartIds = () => new Set<string>(),
    getPartViewState,
    getIsEditing = () => false,
  } = options

  let target: AsepriteLinkTarget | null = null
  let lastAcceptedSeq = 0
  let baselinePixels: Uint8Array | null = null
  let pending: AsepriteFrame | null = null
  let pausedReason: AsepriteCoordinatorPauseReason | null = null
  let applying = false

  function textureFor(document: ProjectDocument) {
    const currentTarget = target
    if (currentTarget === null) {
      return undefined
    }
    return document.textures.find(
      (candidate) => candidate.id === currentTarget.textureId,
    )
  }

  function reset(): void {
    target = null
    lastAcceptedSeq = 0
    baselinePixels = null
    pending = null
    pausedReason = null
    applying = false
  }

  function invalidate(
    reason: string,
    seq?: number,
    sessionId?: string,
  ): AsepriteCoordinatorOutcome {
    reset()
    return seq === undefined
      ? { status: 'disconnected', reason, sessionId }
      : { status: 'disconnected', reason, seq, sessionId }
  }

  function pause(
    reason: AsepriteCoordinatorPauseReason,
    seq?: number,
    sessionId?: string,
  ): AsepriteCoordinatorOutcome {
    pausedReason = reason
    pending = null
    return seq === undefined
      ? { status: 'paused', reason, sessionId }
      : { status: 'paused', reason, seq, sessionId }
  }

  function identityFailure(): string | null {
    if (target === null) {
      return 'unlinked'
    }
    const document = getDocument()
    if (document.id !== target.projectId) {
      return 'project-replaced'
    }
    if (getGeneration() !== target.projectGeneration) {
      return 'project-replaced'
    }
    const texture = textureFor(document)
    if (texture === undefined) {
      return 'texture-missing'
    }
    if (
      texture.width !== target.width ||
      texture.height !== target.height
    ) {
      return 'texture-resized'
    }
    if (textureUvSignature(document, target.textureId) !== target.uvSignature) {
      return 'uv-changed'
    }
    return null
  }

  function frameSizeFailure(frame: AsepriteFrame): boolean {
    if (target === null) {
      return true
    }
    const texture = textureFor(getDocument())
    if (texture === undefined) {
      return true
    }
    return (
      frame.width !== target.width ||
      frame.height !== target.height ||
      frame.width !== texture.width ||
      frame.height !== texture.height ||
      frame.pixels.length !== texture.width * texture.height * 4
    )
  }

  function baselineDrifted(): boolean {
    if (baselinePixels === null) {
      return false
    }
    const texture = textureFor(getDocument())
    if (texture === undefined) {
      return false
    }
    return !samePixels(texture.pixels, baselinePixels)
  }

  function evaluate(
    frame: AsepriteFrame,
    coalesced: boolean,
  ): AsepriteCoordinatorOutcome {
    if (target === null) {
      return { status: 'disconnected', reason: 'unlinked', seq: frame.seq, sessionId: frame.sessionId }
    }

    const failure = identityFailure()
    if (failure !== null) {
      return invalidate(failure, frame.seq, frame.sessionId)
    }

    if (frame.seq <= lastAcceptedSeq) {
      return { status: 'stale', seq: frame.seq, sessionId: frame.sessionId }
    }

    if (frameSizeFailure(frame)) {
      return pause('wrong-size', frame.seq, frame.sessionId)
    }

    if (baselineDrifted()) {
      // A local paint, shape, resize or undo changed the linked pixels. Keep
      // the project bytes and undo history untouched and require a new link.
      return pause('local-edit', frame.seq, frame.sessionId)
    }

    for (const partId of target.referencingPartIds) {
      if (getProtectedPartIds().has(partId)) {
        return pause('protected-part', frame.seq, frame.sessionId)
      }
    }

    // Shared lock policy: a whole-page replacement can touch every
    // mapped region of the pinned page, so any locked mapped part
    // blocks it. The pinned identity above already proved the page
    // mapping is unchanged, so this is the same part set the link
    // pinned at pairing time, rechecked at commit time.
    const viewState = getPartViewState?.() ?? null
    if (
      viewState !== null &&
      texturePageLockedBlock(getDocument(), target.textureId, viewState) !==
        null
    ) {
      return pause('protected-part', frame.seq, frame.sessionId)
    }

    const result = applyAsepriteFrame(getDocument(), target, frame, {
      projectGeneration: getGeneration(),
      protectedPartIds: getProtectedPartIds(),
      lastAcceptedSeq,
    })

    if (result.status === 'reject') {
      switch (result.code) {
        case 'stale-sequence':
          return { status: 'stale', seq: frame.seq, sessionId: frame.sessionId }
        case 'wrong-dimensions':
        case 'wrong-byte-length':
          return pause('wrong-size', frame.seq, frame.sessionId)
        case 'protected-part':
          return pause('protected-part', frame.seq, frame.sessionId)
        case 'project-replaced':
        case 'texture-missing':
        case 'uv-changed':
          return invalidate(result.code, frame.seq, frame.sessionId)
      }
    }

    if (result.status === 'unchanged') {
      lastAcceptedSeq = frame.seq
      pending = null
      return { status: 'unchanged', seq: frame.seq, sessionId: frame.sessionId, coalesced }
    }

    const nextPixels = result.document.textures.find(
      (texture) => texture.id === target?.textureId,
    )?.pixels
    if (nextPixels === undefined) {
      return invalidate('texture-missing', frame.seq, frame.sessionId)
    }

    // Update the baseline before the commit callback publishes the document, so
    // the coordinator's own session change cannot look like a local edit.
    baselinePixels = clonePixels(nextPixels)
    lastAcceptedSeq = frame.seq
    pending = null
    applying = true
    let committed = false
    try {
      committed = commit(result.document)
    } finally {
      applying = false
    }

    if (!committed) {
      return { status: 'unchanged', seq: frame.seq, sessionId: frame.sessionId, coalesced }
    }
    return {
      status: 'applied',
      document: result.document,
      seq: frame.seq,
      sessionId: frame.sessionId,
      changedBytes: result.changedBytes,
      coalesced,
    }
  }

  return {
    link(nextTarget) {
      reset()
      target = nextTarget
      const texture = textureFor(getDocument())
      baselinePixels =
        texture === undefined ? null : clonePixels(texture.pixels)
    },
    disconnect() {
      reset()
    },
    pause(reason) {
      pausedReason = reason
      pending = null
    },
    accept(frame) {
      if (target === null) {
        return { status: 'disconnected', reason: 'unlinked', seq: frame.seq, sessionId: frame.sessionId }
      }
      if (pausedReason !== null) {
        return { status: 'paused', reason: pausedReason, seq: frame.seq, sessionId: frame.sessionId }
      }

      const failure = identityFailure()
      if (failure !== null) {
        return invalidate(failure, frame.seq, frame.sessionId)
      }
      if (frame.seq <= lastAcceptedSeq) {
        return { status: 'stale', seq: frame.seq, sessionId: frame.sessionId }
      }
      if (frameSizeFailure(frame)) {
        return pause('wrong-size', frame.seq, frame.sessionId)
      }

      if (getIsEditing()) {
        // Keep only the newest frame; a lower sequence must not replace it.
        if (pending === null || frame.seq > pending.seq) {
          pending = frame
        }
        return { status: 'deferred', seq: frame.seq, sessionId: frame.sessionId }
      }

      return evaluate(frame, false)
    },
    settle() {
      if (target === null || pausedReason !== null) {
        pending = null
        return null
      }
      if (getIsEditing() || pending === null) {
        return null
      }
      const frame = pending
      pending = null
      return evaluate(frame, true)
    },
    observe() {
      if (target === null || pausedReason !== null || applying) {
        return null
      }
      const failure = identityFailure()
      if (failure !== null) {
        return invalidate(failure)
      }
      if (baselineDrifted()) {
        return pause('local-edit')
      }
      return null
    },
    get target() {
      return target
    },
    get lastAcceptedSeq() {
      return lastAcceptedSeq
    },
    get pausedReason() {
      return pausedReason
    },
    hasPending() {
      return pending !== null
    },
  }
}

/** Generic aliases for the shared external-texture boundary (protocol v1). */
export type ExternalTextureFrame = AsepriteFrame
export type ExternalTextureTarget = AsepriteLinkTarget
export type ExternalTextureCoordinatorOutcome = AsepriteCoordinatorOutcome
export type ExternalTextureCoordinatorPauseReason =
  AsepriteCoordinatorPauseReason
export type ExternalTextureCoordinator = AsepriteCoordinator
export const createExternalTextureCoordinator: typeof createAsepriteCoordinator =
  createAsepriteCoordinator
