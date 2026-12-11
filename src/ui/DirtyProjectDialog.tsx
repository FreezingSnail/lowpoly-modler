/**
 * Save / Discard / Cancel confirmation for replacing a dirty project.
 *
 * Shown when Open or New would replace unsaved work. Save runs the
 * lifecycle's one pending save (desktop writer, or a browser download that
 * counts at initiation); Discard consents to losing the scoped snapshot;
 * Cancel keeps editing. While a dependent save is pending every action is
 * disabled, and once it settles the host app rechecks the saved baseline
 * and either proceeds, re-scopes this dialog to the newer snapshot, or
 * keeps it open with the outcome message. Escape routes through Cancel.
 * The consent scope itself lives in the project lifecycle, not here.
 */

import { useEffect, useRef } from 'react'

export interface DirtyProjectDialogProps {
  /** Display name of the project holding unsaved changes. */
  projectName: string
  /** Verb phrase for the pending replacement, e.g. "opening X.lowpoly". */
  replacementLabel: string
  /** A dependent save is pending; all actions are disabled. */
  busy: boolean
  /** Outcome of the last dependent save attempt, when there is one. */
  message: string | null
  onSave: () => void
  onDiscard: () => void
  onCancel: () => void
}

export default function DirtyProjectDialog({
  projectName,
  replacementLabel,
  busy,
  message,
  onSave,
  onDiscard,
  onCancel,
}: DirtyProjectDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const cancelButtonRef = useRef<HTMLButtonElement>(null)

  // Native modal dialog, matching the turntable dialog: background focus is
  // blocked while open and Escape routes through the same cancel path.
  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog === null) {
      return
    }
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') {
        dialog.showModal()
      } else {
        dialog.setAttribute('open', '')
      }
    }
    // Cancel is the safe default focus: it is the only action that can
    // never lose work.
    cancelButtonRef.current?.focus()
    return () => {
      if (dialog.open) {
        dialog.close()
      }
    }
  }, [])

  return (
    <dialog
      ref={dialogRef}
      className="dirty-project-dialog"
      aria-labelledby="dirty-project-dialog-title"
      aria-describedby="dirty-project-dialog-description"
      data-dirty-project-dialog=""
      data-dirty-project-busy={busy ? 'true' : 'false'}
      onCancel={(event) => {
        event.preventDefault()
        onCancel()
      }}
    >
      <div className="dirty-project-dialog-body">
        <header className="dirty-project-dialog-header">
          <h2 id="dirty-project-dialog-title">Unsaved changes</h2>
        </header>
        <p
          id="dirty-project-dialog-description"
          className="dirty-project-dialog-text"
        >
          &ldquo;{projectName}&rdquo; has changes that have not been saved.
          Save them before {replacementLabel}, discard them, or cancel and
          keep editing.
        </p>
        {message !== null && (
          <p
            className="dirty-project-dialog-message"
            data-dirty-project-message=""
            role="status"
            aria-live="polite"
          >
            {message}
          </p>
        )}
        <div className="dirty-project-dialog-actions">
          <button
            type="button"
            data-dirty-project-save=""
            disabled={busy}
            aria-busy={busy}
            onClick={onSave}
          >
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button
            type="button"
            data-dirty-project-discard=""
            disabled={busy}
            onClick={onDiscard}
          >
            Discard changes
          </button>
          <button
            ref={cancelButtonRef}
            type="button"
            data-dirty-project-cancel=""
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </button>
        </div>
      </div>
    </dialog>
  )
}
