/**
 * App-level Simplify Model action.
 *
 * The action owns the user-facing rules around the pure simplifier: it refuses
 * to run during a gesture, skips hidden and locked parts, commits the whole
 * model as exactly one `EditorSession` undo step, and reports a useful status
 * when there is nothing to merge.
 */

import { isPartEditable, type PartViewState } from './editability'
import type { EditorSession } from './session'
import { simplifyModel, type SimplifyModelResult } from './simplifyModel'

/** Inputs required to run Simplify Model from the editor. */
export interface SimplifyModelActionInput {
  session: EditorSession
  viewState: PartViewState
}

/** User-facing outcome of one Simplify Model attempt. */
export interface SimplifyModelActionResult {
  applied: boolean
  result: SimplifyModelResult | null
  status: string
}

/** Simplify every visible, unlocked part as one committed edit. */
export function runSimplifyModelAction(
  input: SimplifyModelActionInput,
): SimplifyModelActionResult {
  const { session, viewState } = input

  if (session.isEditing) {
    return {
      applied: false,
      result: null,
      status: 'Finish the current edit before simplifying the model',
    }
  }

  if (!session.document.parts.some((part) => isPartEditable(part.id, viewState))) {
    return {
      applied: false,
      result: null,
      status: 'No visible unlocked parts to simplify',
    }
  }

  const result = simplifyModel(session.document, viewState)
  if (!result.changed) {
    return {
      applied: false,
      result,
      status: 'No redundant seams to simplify',
    }
  }

  const applied = session.apply(() => result.document)
  if (!applied) {
    return {
      applied: false,
      result,
      status: 'No redundant seams to simplify',
    }
  }

  const regions = result.mergedRegions
  const faces = result.removedFaces
  return {
    applied: true,
    result,
    status: `Simplified ${regions} region${
      regions === 1 ? '' : 's'
    } · removed ${faces} face${faces === 1 ? '' : 's'} · Cmd/Ctrl+Z to undo`,
  }
}
