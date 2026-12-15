/**
 * Persistent operation/project chrome model (lowpoly-modler-15i).
 *
 * Pure derivations for the chrome that stays visible outside the scrolling
 * Parts list and across the Parts/Agent tabs: the open project name with its
 * save state, the currently active job, and a short classification of the
 * latest status/error so busy, failure and cancellation read from the
 * titlebar and sidebar footer instead of only from the end of the Parts
 * scroll area. Also derives the shared Join/Weld panel copy: scope,
 * destination and geometry/paint effects shown before either action runs.
 */

export type OperationTone = 'idle' | 'busy' | 'success' | 'error' | 'cancelled'

/** Short footer/titlebar label plus the full message behind it. */
export interface OperationFeedback {
  tone: OperationTone
  /** Compact state word for the footer (Ready / Working / Error / …). */
  shortLabel: string
  /** Full user-facing message to show beside the state, or null when idle. */
  message: string | null
}

export type ProjectSaveTone = 'saved' | 'unsaved' | 'saving'

/** Project name + save state for the persistent titlebar chip. */
export interface ProjectChrome {
  name: string
  tone: ProjectSaveTone
  /** Visible save-state text: Saved / Unsaved changes / Saving…. */
  stateLabel: string
  /** Combined `name · state` label for tooltips and probes. */
  label: string
}

export function describeProjectChrome(input: {
  projectName: string
  isDirty: boolean
  savingProject: boolean
}): ProjectChrome {
  const name = input.projectName.trim() || 'Untitled project'
  const tone: ProjectSaveTone = input.savingProject
    ? 'saving'
    : input.isDirty
      ? 'unsaved'
      : 'saved'
  const stateLabel =
    tone === 'saving'
      ? 'Saving…'
      : tone === 'unsaved'
        ? 'Unsaved changes'
        : 'Saved'
  return { name, tone, stateLabel, label: `${name} · ${stateLabel}` }
}

/** Busy flags for every long-running App operation the chrome can surface. */
export interface ActiveOperationInput {
  savingProject: boolean
  importing: boolean
  exporting: boolean
  weldBusy: boolean
}

/**
 * Label of the operation currently running, or null when idle. Priority
 * follows the order the operator can act on the results: a save in flight
 * owns the project file, then import/export, then the cancellable Weld.
 */
export function activeOperationLabel(input: ActiveOperationInput): string | null {
  if (input.savingProject) return 'Saving project…'
  if (input.importing) return 'Importing model…'
  if (input.exporting) return 'Exporting…'
  if (input.weldBusy) return 'Welding parts…'
  return null
}

const CANCELLED = /cancel/i
const FAILED = /fail|could not|discarded|unable|error/i
const RUNNING = /welding|saving|importing|exporting|checking files/i

/**
 * Classify one App status string for the persistent chrome. Cancellation is
 * checked before failure so `Weld cancelled · nothing changed` reads as
 * cancelled, and a discarded (stale) Weld reads as an error the operator
 * must notice rather than a success.
 */
export function classifyOperationStatus(
  status: string | null,
): OperationFeedback {
  if (status === null || status.trim() === '') {
    return { tone: 'idle', shortLabel: 'Ready', message: null }
  }
  if (CANCELLED.test(status)) {
    return { tone: 'cancelled', shortLabel: 'Cancelled', message: status }
  }
  if (FAILED.test(status)) {
    return { tone: 'error', shortLabel: 'Error', message: status }
  }
  if (RUNNING.test(status)) {
    return { tone: 'busy', shortLabel: 'Working', message: status }
  }
  return { tone: 'success', shortLabel: 'Ready', message: status }
}

/**
 * The single operation feedback line for the persistent chrome. Recoverable
 * file/export/import errors outrank a running job, which outranks the last
 * status text; any of them stays visible with Parts scrolled or Agent open.
 */
export function operationFeedback(input: {
  status: string | null
  fileError: string | null
  exportError: string | null
  importError: string | null
  savingProject: boolean
  importing: boolean
  exporting: boolean
  weldBusy: boolean
}): OperationFeedback {
  if (input.fileError !== null) {
    return { tone: 'error', shortLabel: 'Error', message: input.fileError }
  }
  if (input.exportError !== null) {
    return { tone: 'error', shortLabel: 'Error', message: input.exportError }
  }
  if (input.importError !== null) {
    return { tone: 'error', shortLabel: 'Error', message: input.importError }
  }
  const active = activeOperationLabel(input)
  if (active !== null) {
    // A Weld in flight already published a richer status line; prefer it.
    const classified = classifyOperationStatus(input.status)
    return {
      tone: 'busy',
      shortLabel: 'Working',
      message: classified.tone === 'busy' ? classified.message : active,
    }
  }
  return classifyOperationStatus(input.status)
}

/** Inputs for the combined Join/Weld panel copy. */
export interface JoinWeldPanelInput {
  selectedCount: number
  joinDestinationName: string | null
  weldDestinationName: string | null
}

/** Scope, destination and effects copy shown beside Join and Weld. */
export interface JoinWeldPanelCopy {
  /** `3 parts selected` (or a prompt when fewer than two are selected). */
  scopeLabel: string
  /** `into ArmBase` or `no destination chosen` for Join. */
  joinDestinationLabel: string
  /** `into ArmBase` or `no destination chosen` for Weld. */
  weldDestinationLabel: string
  /** What Join does to geometry and paint, naming its destination. */
  joinEffects: string
  /** What Weld does to geometry and paint, naming its destination. */
  weldEffects: string
}

/**
 * Explain the shared scope and the differing effects of Join and Weld before
 * either runs: Join concatenates the selected meshes into the destination
 * (paint rides along on its faces), Weld computes the fused solid exterior
 * and transfers or bakes paint onto the destination.
 */
export function describeJoinWeldPanel(
  input: JoinWeldPanelInput,
): JoinWeldPanelCopy {
  const count = input.selectedCount
  const scopeLabel =
    count >= 2
      ? `${count} parts selected`
      : count === 1
        ? '1 part selected · select two or more sibling parts'
        : 'No parts selected · select two or more sibling parts'
  const joinDest = input.joinDestinationName
  const weldDest = input.weldDestinationName
  const joinTarget = joinDest === null ? 'the destination' : joinDest
  const weldTarget = weldDest === null ? 'the destination' : weldDest
  return {
    scopeLabel,
    joinDestinationLabel:
      joinDest === null ? 'no destination chosen' : `into ${joinDest}`,
    weldDestinationLabel:
      weldDest === null ? 'no destination chosen' : `into ${weldDest}`,
    joinEffects:
      `Join merges the selected meshes into ${joinTarget}; the other parts ` +
      `are removed and their paint stays on their faces. ${joinTarget} keeps ` +
      `its name and placement.`,
    weldEffects:
      `Weld fuses the selected solids into one exterior on ${weldTarget}; ` +
      `the other parts are removed, paint transfers or bakes onto a new ` +
      `sheet, and hidden interior faces are dropped.`,
  }
}
