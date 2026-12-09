/**
 * Availability rules for the global Simplify Model control.
 *
 * The control is deliberately mode-independent: Object, Shape, Paint and
 * Animate all expose the same button. Only a busy editor or an empty visible,
 * unlocked scope disables it.
 */

export type SimplifyModelControlMode = 'object' | 'shape' | 'paint' | 'animate'

export interface SimplifyModelControlInput {
  mode: SimplifyModelControlMode
  /** A gesture, brush stroke or transform transaction is active. */
  isEditing: boolean
  /** At least one visible, unlocked part exists. */
  hasEditableParts: boolean
  /** Import, export or another whole-document plan is in flight. */
  busy?: boolean
}

export interface SimplifyModelControlState {
  /** The action is exposed in every editor mode. */
  visible: boolean
  disabled: boolean
}

/** Resolve whether the global Simplify Model action can run right now. */
export function simplifyModelControlState(
  input: SimplifyModelControlInput,
): SimplifyModelControlState {
  return {
    visible: true,
    disabled:
      input.isEditing || !input.hasEditableParts || (input.busy ?? false),
  }
}
