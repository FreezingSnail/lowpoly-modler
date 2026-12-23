import { useSyncExternalStore } from 'react'
import type {
  AnimationWorkspaceController,
  AnimationWorkspaceSnapshot,
} from './animationWorkspace'

const NOOP_SUBSCRIBE = (): (() => void) => () => {}
const FALLBACK_SNAPSHOT: AnimationWorkspaceSnapshot = {
  active: false,
  activeClipId: null,
  frame: 0,
  playing: false,
  autoKey: false,
  stagedNodeIds: [],
  poseOverrides: new Map(),
  publishSequence: 0,
  advanceCount: 0,
  publishKind: 'change',
}

/**
 * F2 live-display subscription for the smallest frame-sensitive leaves
 * (transport frame input/scale, track playhead/scrub, panel attributes).
 * Returns null when no workspace is wired (static/test usage), so callers
 * fall back to their structural `frame` prop. The editor shell subscribes
 * only to the structural snapshot; these leaves re-render per publish.
 */
export function useLiveAnimationWorkspace(
  workspace: AnimationWorkspaceController | null | undefined,
): AnimationWorkspaceSnapshot | null {
  const snapshot = useSyncExternalStore(
    workspace?.subscribe ?? NOOP_SUBSCRIBE,
    workspace?.getSnapshot ?? (() => FALLBACK_SNAPSHOT),
    workspace?.getSnapshot ?? (() => FALLBACK_SNAPSHOT),
  )
  return workspace === null || workspace === undefined ? null : snapshot
}
