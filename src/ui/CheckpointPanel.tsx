/**
 * Minimal in-editor surface for session-only named checkpoints.
 *
 * The panel deliberately owns no document state: `EditorSession` retains
 * committed snapshots, and restoring goes through its ordinary one-step
 * undoable edit. The session lifetime note makes the loss boundary visible:
 * checkpoints never enter the saved project and are cleared on replacement.
 */

import { useEffect, useReducer, useState } from 'react'
import type { EditorSession } from '../editor/session'
import { SessionCheckpointError } from '../editor/session'

export interface CheckpointPanelProps {
  session: EditorSession
}

export default function CheckpointPanel({ session }: CheckpointPanelProps) {
  const [, refresh] = useReducer((value: number) => value + 1, 0)
  const [name, setName] = useState('')
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    return session.subscribe(() => refresh())
  }, [session])

  const checkpoints = session.listCheckpoints()
  const capacity = session.checkpointCapacity
  const atCapacity = checkpoints.length >= capacity
  // X13 trial: last 8 chronological history labels with the current
  // position marked (tip = historyPosition - 1; later entries are redo).
  const historyEntries = session.listHistoryEntries()
  const historyPosition = session.historyPosition
  const recentHistory = historyEntries
    .map((entry, index) => ({ ...entry, index }))
    .slice(-8)

  const report = (error: unknown): void => {
    setMessage(
      error instanceof SessionCheckpointError ||
        error instanceof Error
        ? error.message
        : 'The checkpoint request failed.',
    )
  }

  const handleCreate = (): void => {
    setMessage(null)
    try {
      session.createCheckpoint(name)
      setName('')
      refresh()
    } catch (error) {
      report(error)
    }
  }

  const handleRestore = (checkpointId: string): void => {
    setMessage(null)
    try {
      session.restoreCheckpoint(checkpointId, session.revision)
      refresh()
    } catch (error) {
      report(error)
    }
  }

  const handleRemove = (checkpointId: string): void => {
    setMessage(null)
    try {
      session.removeCheckpoint(checkpointId)
      refresh()
    } catch (error) {
      report(error)
    }
  }

  return (
    <div
      className="panel-section"
      data-session-checkpoints=""
      aria-label="Session checkpoints"
    >
      <h2>Checkpoints</h2>
      <p className="panel-hint" data-checkpoint-lifetime="">
        Session only — cleared when another project opens. Restoring adds one
        undo step.
      </p>
      <form
        className="checkpoint-create"
        onSubmit={(event) => {
          event.preventDefault()
          handleCreate()
        }}
      >
        <input
          type="text"
          value={name}
          maxLength={120}
          placeholder="Stage name"
          aria-label="Checkpoint name"
          data-checkpoint-name-input=""
          onChange={(event) => setName(event.target.value)}
        />
        <button
          type="submit"
          disabled={name.trim().length === 0 || atCapacity}
          data-checkpoint-create=""
        >
          Create
        </button>
      </form>
      <p className="panel-hint" data-checkpoint-capacity="">
        {checkpoints.length} of {capacity} used
        {atCapacity ? ' — remove one to create another' : ''}
      </p>
      {message !== null && (
        <p className="panel-status panel-status--error" role="status">
          {message}
        </p>
      )}
      <h3>Recent history</h3>
      {recentHistory.length === 0 ? (
        <p className="panel-hint" data-history-empty="">
          No edits yet.
        </p>
      ) : (
        <ul className="history-list" aria-label="Recent history" data-history-labels="">
          {recentHistory.map((entry) => {
            const isCurrent = entry.index === historyPosition - 1
            return (
              <li
                key={entry.index}
                data-history-label=""
                data-history-position={entry.position}
                {...(isCurrent ? { 'data-history-current': '' } : {})}
              >
                <span className="history-label">{entry.label}</span>
                {isCurrent && <span className="history-current"> · current</span>}
                {entry.position === 'future' && (
                  <span className="history-future"> · redo</span>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {checkpoints.length === 0 ? (
        <p className="panel-hint">No checkpoints in this session yet.</p>
      ) : (
        <ul className="checkpoint-list" aria-label="Named checkpoints">
          {checkpoints.map((checkpoint) => (
            <li
              key={checkpoint.id}
              data-checkpoint-id={checkpoint.id}
              data-checkpoint-name={checkpoint.name}
            >
              <span className="checkpoint-name">{checkpoint.name}</span>
              <span className="checkpoint-revision">
                revision {checkpoint.revision}
              </span>
              <button
                type="button"
                data-checkpoint-restore=""
                onClick={() => handleRestore(checkpoint.id)}
              >
                Restore
              </button>
              <button
                type="button"
                data-checkpoint-remove=""
                onClick={() => handleRemove(checkpoint.id)}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
