/**
 * Socket docking controls for modular construction (2qk.2).
 *
 * The panel picks the moving assembly, its authored socket and the target
 * socket, then asks the editor for a transient `socket-fit` preview. Preview
 * poses come from the same planner as the MCP query, Apply commits the
 * revision-pinned `snap-sockets` command as one undo step, and Cancel restores
 * the committed snapshot. Escape cancels.
 */

import { useEffect, useMemo, useState } from 'react'
import type { ProjectDocument } from '../editor/document'
import { propSocketAttachAvailability } from '../viewport/propPlacementSockets'
import type { PartViewState } from '../editor/editability'
import {
  draftFromSocketDock,
  formatSocketDockAngle,
  formatSocketDockDistance,
  formatSocketDockSpan,
  optionsFromSocketDockDraft,
  resolveSocketDockSelection,
  socketDockOffset,
  socketDockOptionsForRoot,
  socketDockTargetForRoot,
  type SocketDockDraft,
  type SocketDockFeedback,
  type SocketDockOptions,
  type SocketDockResolution,
  type SocketDockSelection,
} from './socketDocking'

export interface SocketDockingPanelProps {
  document: ProjectDocument
  viewState: PartViewState
  /** Committed selection used to seed the moving assembly and socket. */
  selection: SocketDockSelection
  /** Shared revision-pinned fit; opens a transient preview on success. */
  preview: (options: SocketDockOptions) => SocketDockFeedback
  /** Commit through snap-sockets (one undo step) and close the preview. */
  apply: (options: SocketDockOptions) => SocketDockFeedback
  /**
   * X10 trial: solve the same fit and rigid-reparent under the target
   * socket group so the assembly follows its posing (one undo step).
   * Optional; when omitted the Attach button stays disabled with a reason.
   */
  attach?: (options: SocketDockOptions) => SocketDockFeedback
  /** Restore the committed snapshot and clear the transient pose. */
  cancel: () => void
  /** Initial status (tests and restored panels); defaults to empty. */
  initialFeedback?: SocketDockFeedback | null
}

function resolutionKey(
  resolution: SocketDockResolution,
  selection: SocketDockSelection,
): string {
  return [
    selection.groupId ?? '',
    selection.partId ?? '',
    resolution.status,
    resolution.inventory.roots
      .map(
        (root) =>
          `${root.id}:${root.hiddenPartCount}:${root.lockedPartCount}:${root.socketIds.join('|')}`,
      )
      .join(','),
    resolution.inventory.sockets
      .map((socket) => `${socket.id}:${socket.role}:${socket.spanM ?? ''}`)
      .join(','),
  ].join('\u0000')
}

function Feedback({ feedback }: { feedback: SocketDockFeedback | null }) {
  if (feedback === null) return null
  const span = formatSocketDockSpan(feedback.span)
  return (
    <>
      <p
        className={
          feedback.ok
            ? 'panel-hint socket-dock-feedback'
            : 'panel-hint socket-dock-feedback socket-dock-feedback--error'
        }
        role="status"
        aria-live="polite"
        data-socket-fit={feedback.ok ? 'ok' : 'error'}
        data-socket-code={feedback.code ?? ''}
        data-socket-field={feedback.field ?? ''}
      >
        {feedback.message}
      </p>
      {feedback.ok && (
        <dl className="socket-dock-metrics">
          {feedback.distanceM !== undefined && (
            <div>
              <dt>Move</dt>
              <dd data-socket-distance="">
                {formatSocketDockDistance(feedback.distanceM)}
              </dd>
            </div>
          )}
          {feedback.angleDegrees !== undefined && (
            <div>
              <dt>Rotate</dt>
              <dd data-socket-angle="">
                {formatSocketDockAngle(feedback.angleDegrees)}
              </dd>
            </div>
          )}
          {span !== null && (
            <div>
              <dt>Clearance</dt>
              <dd data-socket-span="">{span}</dd>
            </div>
          )}
          {feedback.residual !== undefined && (
            <div>
              <dt>Residual</dt>
              <dd data-socket-residual="">
                {formatSocketDockDistance(feedback.residual.distanceM)} ·{' '}
                {formatSocketDockAngle(feedback.residual.angleDegrees)}
              </dd>
            </div>
          )}
        </dl>
      )}
    </>
  )
}

export default function SocketDockingPanel({
  document,
  viewState,
  selection,
  preview,
  apply,
  attach,
  cancel,
  initialFeedback = null,
}: SocketDockingPanelProps) {
  const resolution = resolveSocketDockSelection(document, selection, viewState)
  const [draft, setDraft] = useState<SocketDockDraft>(() =>
    draftFromSocketDock(resolution),
  )
  const [feedback, setFeedback] = useState<SocketDockFeedback | null>(
    initialFeedback,
  )
  const key = resolutionKey(resolution, selection)

  useEffect(() => {
    setDraft(draftFromSocketDock(resolution))
    setFeedback(null)
    // Reset only when the committed selection or socket inventory changes; a
    // preview keeps the same committed document, so its feedback survives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  const applyDraft = (next: SocketDockDraft): void => {
    setDraft(next)
    if (feedback === null) return
    const parsed = optionsFromSocketDockDraft(next)
    setFeedback(
      parsed.ok
        ? preview(parsed.options)
        : {
            ok: false,
            code: 'invalid-input',
            field: parsed.field,
            message: parsed.message,
          },
    )
  }

  const handlePreview = (): void => {
    const parsed = optionsFromSocketDockDraft(draft)
    setFeedback(
      parsed.ok
        ? preview(parsed.options)
        : {
            ok: false,
            code: 'invalid-input',
            field: parsed.field,
            message: parsed.message,
          },
    )
  }

  const handleApply = (): void => {
    const parsed = optionsFromSocketDockDraft(draft)
    setFeedback(
      parsed.ok
        ? apply(parsed.options)
        : {
            ok: false,
            code: 'invalid-input',
            field: parsed.field,
            message: parsed.message,
          },
    )
  }

  const handleCancel = (): void => {
    cancel()
    setFeedback(null)
  }

  // Attach solves the fit at rest itself, so it does not need a previewed
  // (keyed-refusing) fit first; availability is the shared planner's verdict.
  const attachAvailability = useMemo(() => {
    const parsed = optionsFromSocketDockDraft(draft)
    if (!parsed.ok) {
      return { available: false, owningGroupId: null, reason: parsed.message }
    }
    return propSocketAttachAvailability(document, {
      ...parsed.options,
      offset: socketDockOffset(parsed.options.clearanceM),
      lockedNodeIds: viewState.lockedPartIds,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    document,
    draft.movingRootId,
    draft.movingSocketId,
    draft.targetSocketId,
    draft.rollDegrees,
    draft.clearance,
    viewState.lockedPartIds,
  ])

  const handleAttach = (): void => {
    if (attach === undefined) return
    const parsed = optionsFromSocketDockDraft(draft)
    setFeedback(
      parsed.ok
        ? attach(parsed.options)
        : {
            ok: false,
            code: 'invalid-input',
            field: parsed.field,
            message: parsed.message,
          },
    )
  }

  const handleRootChange = (rootId: string): void => {
    const options = socketDockOptionsForRoot(
      document,
      resolution.inventory,
      rootId,
    )
    applyDraft({
      ...draft,
      movingRootId: rootId,
      movingSocketId: options?.movingSocketId ?? '',
      targetSocketId: options?.targetSocketId ?? '',
    })
  }

  if (resolution.status === 'no-sockets') {
    return (
      <section
        className="panel-section socket-dock-panel"
        aria-label="Socket docking"
        data-socket-dock-panel=""
        data-socket-dock-status="no-sockets"
      >
        <div className="panel-section-heading">
          <h3>Socket docking</h3>
        </div>
        <p className="panel-hint" data-socket-empty="">
          No sockets in this project · author a socket group to dock assemblies.
        </p>
      </section>
    )
  }

  const movingRoot = resolution.inventory.roots.find(
    (root) => root.id === draft.movingRootId,
  )
  const movingSockets =
    movingRoot === undefined
      ? []
      : resolution.inventory.sockets.filter((socket) =>
          movingRoot.socketIds.includes(socket.id),
        )
  const targetSocket =
    movingRoot === undefined
      ? null
      : socketDockTargetForRoot(
          document,
          resolution.inventory,
          movingRoot.id,
          draft.targetSocketId,
        )
  const targetSockets =
    movingRoot === undefined
      ? []
      : resolution.inventory.sockets.filter(
          (socket) => !movingRoot.socketIds.includes(socket.id),
        )
  const canApply = feedback?.ok === true && feedback.changed !== false
  const canAttach = attach !== undefined && attachAvailability.available
  const attachReason =
    attach === undefined
      ? 'Attach is not available for this panel.'
      : attachAvailability.available
        ? null
        : attachAvailability.reason
  const staleMessage =
    resolution.status === 'stale' ? resolution.message : null
  const noTargetMessage =
    resolution.status === 'no-target'
      ? 'This assembly has no target socket outside its own subtree'
      : null

  return (
    <section
      className="panel-section socket-dock-panel"
      aria-label="Socket docking"
      data-socket-dock-panel=""
      data-socket-dock-status={resolution.status}
      data-socket-moving-root={draft.movingRootId}
      data-socket-moving-socket={draft.movingSocketId}
      data-socket-target-socket={draft.targetSocketId}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          handleCancel()
        }
      }}
    >
      <div className="panel-section-heading">
        <h3>Socket docking</h3>
        <span className="socket-dock-badge" data-socket-badge="">
          Socket
        </span>
      </div>
      {staleMessage !== null && (
        <p className="panel-hint socket-dock-stale" data-socket-stale="">
          {staleMessage}
        </p>
      )}
      {noTargetMessage !== null && (
        <p className="panel-hint socket-dock-stale" data-socket-no-target="">
          {noTargetMessage}
        </p>
      )}
      <div className="socket-dock-form">
        <label className="socket-dock-field">
          <span>Moving assembly</span>
          <select
            data-socket-moving-root=""
            value={draft.movingRootId}
            onChange={(event) => handleRootChange(event.target.value)}
          >
            {draft.movingRootId === '' && (
              <option value="">Select an assembly</option>
            )}
            {resolution.inventory.roots.map((root) => (
              <option key={root.id} value={root.id}>
                {root.name} · {root.socketIds.length} socket
                {root.socketIds.length === 1 ? '' : 's'}
              </option>
            ))}
          </select>
        </label>
        <label className="socket-dock-field">
          <span>Moving socket</span>
          <select
            data-socket-moving-socket=""
            value={draft.movingSocketId}
            onChange={(event) =>
              applyDraft({ ...draft, movingSocketId: event.target.value })
            }
          >
            {movingSockets.length === 0 && (
              <option value="">Select a socket</option>
            )}
            {movingSockets.map((socket) => (
              <option key={socket.id} value={socket.id}>
                {socket.name} · {socket.role}
              </option>
            ))}
          </select>
        </label>
        <label className="socket-dock-field">
          <span>Target socket</span>
          <select
            data-socket-target-socket=""
            value={draft.targetSocketId}
            onChange={(event) =>
              applyDraft({ ...draft, targetSocketId: event.target.value })
            }
          >
            {targetSockets.length === 0 && (
              <option value="">No target outside assembly</option>
            )}
            {targetSockets.map((socket) => (
              <option key={socket.id} value={socket.id}>
                {socket.name} · {socket.role}
              </option>
            ))}
          </select>
        </label>
        <div className="socket-dock-field-grid">
          <label htmlFor="socket-dock-roll">
            <span>Roll°</span>
            <input
              id="socket-dock-roll"
              type="number"
              step={1}
              inputMode="decimal"
              data-socket-roll=""
              value={draft.rollDegrees}
              onChange={(event) =>
                applyDraft({ ...draft, rollDegrees: event.target.value })
              }
            />
          </label>
          <label htmlFor="socket-dock-clearance">
            <span>Clearance m</span>
            <input
              id="socket-dock-clearance"
              type="number"
              step={0.01}
              inputMode="decimal"
              data-socket-clearance=""
              value={draft.clearance}
              onChange={(event) =>
                applyDraft({ ...draft, clearance: event.target.value })
              }
            />
          </label>
        </div>
        {movingRoot !== undefined &&
          (movingRoot.hiddenPartCount > 0 ||
            movingRoot.lockedPartCount > 0) && (
            <p className="panel-hint" data-socket-view-state="">
              {movingRoot.hiddenPartCount > 0
                ? `${movingRoot.hiddenPartCount} hidden part${
                    movingRoot.hiddenPartCount === 1 ? '' : 's'
                  } still ${
                    movingRoot.hiddenPartCount === 1 ? 'moves' : 'move'
                  } with this assembly · `
                : ''}
              {movingRoot.lockedPartCount > 0
                ? `${movingRoot.lockedPartCount} locked part${
                    movingRoot.lockedPartCount === 1 ? '' : 's'
                  } ${
                    movingRoot.lockedPartCount === 1 ? 'blocks' : 'block'
                  } the fit · unlock to dock`
                : ''}
            </p>
          )}
        <p className="panel-hint" data-socket-target-hint="">
          Target: {targetSocket?.name ?? 'none'} · mate axes face each other,
          roll turns about the moving socket +Y, clearance offsets along the
          target socket +Y.
        </p>
        <Feedback feedback={feedback} />
        <div
          className="socket-dock-actions"
          role="group"
          aria-label="Socket docking actions"
        >
          <button
            type="button"
            data-socket-preview=""
            aria-keyshortcuts="Enter"
            disabled={
              draft.movingRootId === '' ||
              draft.movingSocketId === '' ||
              draft.targetSocketId === ''
            }
            onClick={handlePreview}
          >
            Preview
          </button>
          <button
            type="button"
            data-socket-apply=""
            disabled={!canApply}
            onClick={handleApply}
          >
            Align (one-time)
          </button>
          <button
            type="button"
            data-socket-attach=""
            disabled={!canAttach}
            title={attachReason ?? undefined}
            aria-describedby={
              attachReason !== null ? 'socket-dock-attach-reason' : undefined
            }
            onClick={handleAttach}
          >
            Attach · follow
          </button>
          <button
            type="button"
            data-socket-cancel=""
            aria-keyshortcuts="Escape"
            onClick={handleCancel}
          >
            Cancel
          </button>
        </div>
        {attachReason !== null && (
          <p
            className="panel-hint"
            id="socket-dock-attach-reason"
            data-socket-attach-reason=""
          >
            Attach unavailable: {attachReason}
          </p>
        )}
        <p className="panel-hint socket-dock-hint">
          Preview moves only the transient snapshot · Align places once and
          does not follow later poses · Attach follows the target socket
          group · either adds one undo step · Attach refuses locked parts
          in the moving assembly or target socket · Escape cancels.
        </p>
      </div>
    </section>
  )
}
