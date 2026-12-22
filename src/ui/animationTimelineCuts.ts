/**
 * Pure validation and submission for the timeline's camera cut lane (FL8.19).
 * Each accepted submission invokes one callback so App owns the session edit.
 */
import type { AnimationClip, CameraCut } from '../editor/animationTypes'

/** Result of one camera-cut control submission (FL8.19). */
export interface CameraCutSubmitResult {
  readonly frame: number | null
  readonly error: string | null
}

/** Validate and invoke the timeline's insert-cut callback. */
export function submitCameraCutInsert(input: {
  readonly clip: AnimationClip | null
  readonly playing: boolean
  readonly frameDraft: string
  readonly cameraId: string
  readonly cuts: readonly CameraCut[]
  readonly onInsert?: (frame: number, cameraId: string) => void
}): CameraCutSubmitResult {
  if (input.clip === null || input.playing) {
    return { frame: null, error: null }
  }
  const nextFrame = Number.parseInt(input.frameDraft, 10)
  if (!Number.isSafeInteger(nextFrame) || nextFrame < 0) {
    return { frame: null, error: 'Cut frame must be a non-negative integer' }
  }
  if (nextFrame > input.clip.endFrame) {
    return {
      frame: null,
      error: `Cut frame ${nextFrame} is outside the clip (0–${input.clip.endFrame})`,
    }
  }
  if (input.cameraId.length === 0) {
    return { frame: null, error: 'Select a saved camera for the cut' }
  }
  if (input.onInsert === undefined) {
    return { frame: null, error: null }
  }
  if (input.cuts.some((cut) => cut.frame === nextFrame)) {
    return {
      frame: null,
      error: `Frame ${nextFrame} already has a camera cut`,
    }
  }
  if (input.cuts.length === 0 && nextFrame !== 0) {
    return { frame: null, error: 'The first camera cut must be at frame 0' }
  }
  try {
    input.onInsert(nextFrame, input.cameraId)
    return { frame: nextFrame, error: null }
  } catch (error) {
    return {
      frame: null,
      error: error instanceof Error ? error.message : 'Could not insert camera cut',
    }
  }
}

/** Validate and invoke the timeline's retime-cut callback. */
export function submitCameraCutRetime(input: {
  readonly clip: AnimationClip | null
  readonly playing: boolean
  readonly selectedCut: CameraCut | undefined
  readonly frameDraft: string
  readonly cuts: readonly CameraCut[]
  readonly onRetime?: (fromFrame: number, toFrame: number) => void
}): CameraCutSubmitResult {
  if (
    input.clip === null ||
    input.selectedCut === undefined ||
    input.playing
  ) {
    return { frame: null, error: null }
  }
  const nextFrame = Number.parseInt(input.frameDraft, 10)
  if (!Number.isSafeInteger(nextFrame) || nextFrame < 0) {
    return { frame: null, error: 'Retime frame must be a non-negative integer' }
  }
  if (nextFrame > input.clip.endFrame) {
    return {
      frame: null,
      error: `Retime frame ${nextFrame} is outside the clip (0–${input.clip.endFrame})`,
    }
  }
  if (input.selectedCut.frame === 0 && nextFrame !== 0) {
    return {
      frame: null,
      error: 'The frame-0 camera cut must stay at frame 0',
    }
  }
  if (
    nextFrame !== input.selectedCut.frame &&
    input.cuts.some((cut) => cut.frame === nextFrame)
  ) {
    return {
      frame: null,
      error: `Frame ${nextFrame} already has a camera cut`,
    }
  }
  if (input.onRetime === undefined) {
    return { frame: null, error: null }
  }
  try {
    input.onRetime(input.selectedCut.frame, nextFrame)
    return { frame: nextFrame, error: null }
  } catch (error) {
    return {
      frame: null,
      error: error instanceof Error ? error.message : 'Could not retime camera cut',
    }
  }
}

/** Validate and invoke the timeline's remove-cut callback. */
export function submitCameraCutRemove(input: {
  readonly clip: AnimationClip | null
  readonly playing: boolean
  readonly selectedCut: CameraCut | undefined
  readonly cuts: readonly CameraCut[]
  readonly onRemove?: (frame: number) => void
}): CameraCutSubmitResult {
  if (
    input.clip === null ||
    input.selectedCut === undefined ||
    input.playing
  ) {
    return { frame: null, error: null }
  }
  if (input.selectedCut.frame === 0 && input.cuts.length > 1) {
    return {
      frame: null,
      error: 'Remove later cuts before removing the frame-0 camera cut',
    }
  }
  if (input.onRemove === undefined) {
    return { frame: null, error: null }
  }
  try {
    input.onRemove(input.selectedCut.frame)
    return { frame: input.selectedCut.frame, error: null }
  } catch (error) {
    return {
      frame: null,
      error: error instanceof Error ? error.message : 'Could not remove camera cut',
    }
  }
}
