/**
 * Animate-mode Timeline pane.
 *
 * The pane is a thin stable composition over three extracted surfaces:
 * persistent clip/transport, scrollable tracks and inspector content. All
 * drafts, key/cut selection, pointer drag state and callback dispatch live on
 * one `AnimationTimelineController` owned by `useAnimationTimelineController`,
 * so reordering or remounting a surface never loses an edit or selection.
 */

import {
  useEffect,
  useId,
  useRef,
  type CSSProperties,
  type MouseEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
  type RefObject,
  type ReactNode,
} from 'react'
import AnimationTimelineTransport from './AnimationTimelineTransport'
import AnimationTimelineTracks from './AnimationTimelineTracks'
import AnimationTimelineInspector from './AnimationTimelineInspector'
import {
  formatScale,
  frameLabel,
  type AnimationTimelineController,
} from './animationTimelineController'
import { useAnimationTimelineController } from './useAnimationTimelineController'
import { useLiveAnimationWorkspace } from './useLiveAnimationWorkspace'
import type { AnimationTimelineProps } from './animationTimelineTypes'
import type {
  AnimationEditDecision,
  AnimationEditIntent,
  AnimationEditTargetState,
} from './animationEditPolicy'

export type { AnimationTimelineProps } from './animationTimelineTypes'
export {
  submitCameraCutInsert,
  submitCameraCutRemove,
  submitCameraCutRetime,
  type CameraCutSubmitResult,
} from './animationTimelineCuts'
export {
  AnimationTimelineController,
  type SelectedKey,
} from './animationTimelineController'
export { useAnimationTimelineController } from './useAnimationTimelineController'
export { default as AnimationTimelineTransport } from './AnimationTimelineTransport'
export type { AnimationTimelineTransportProps } from './AnimationTimelineTransport'
export { default as AnimationTimelineTracks } from './AnimationTimelineTracks'
export type { AnimationTimelineTracksProps } from './AnimationTimelineTracks'
export { default as AnimationTimelineInspector } from './AnimationTimelineInspector'
export type {
  AnimationTimelineInspectorProps,
  AnimationTimelineInspectorSlots,
} from './AnimationTimelineInspector'

function panelStateAttributes(
  controller: AnimationTimelineController,
): Record<string, string | number> {
  const props = controller.timelineProps
  const selectedKey = controller.selectedKey
  const selectedCut = controller.selectedCut
  const clipCuts = controller.clipCuts
  return {
    'data-active-clip-id': props.activeClip?.id ?? '',
    'data-animation-frame': frameLabel(props.frame),
    'data-animation-playing': props.playing ? 'true' : 'false',
    'data-animation-staged': props.staged ? 'true' : 'false',
    'data-animation-auto-key-state': props.autoKey ? 'true' : 'false',
    'data-animation-target-id': props.selectedNodeId ?? '',
    'data-animation-target-scale':
      props.selectedScale === null ? '' : formatScale(props.selectedScale),
    'data-animation-scale-key-state': controller.scaleState,
    'data-animation-key-count': controller.keys.length,
    'data-animation-loop-state': controller.loopState,
    'data-animation-loop-mismatch-count':
      controller.loopClosure?.mismatches.length ?? 0,
    'data-animation-vertex-snap-state': props.vertexSnapEnabled
      ? 'true'
      : 'false',
    'data-animation-row-count': controller.rows.length,
    'data-animation-selected-key-frame': selectedKey?.frame ?? '',
    'data-animation-selected-key-node-id':
      selectedKey?.targetKind === 'node' ? selectedKey.nodeId : '',
    'data-animation-selected-key-camera-id':
      selectedKey?.targetKind === 'camera' ? selectedKey.nodeId : '',
    'data-animation-selected-key-kind': selectedKey?.targetKind ?? '',
    'data-animation-camera-target-id': controller.selectedCameraId ?? '',
    'data-animation-cut-count': clipCuts.length,
    'data-animation-cut-frames': clipCuts.map((cut) => cut.frame).join(','),
    'data-animation-cut-camera-ids': clipCuts
      .map((cut) => cut.cameraId)
      .join(','),
    'data-animation-selected-cut-frame': selectedCut?.frame ?? '',
    'data-animation-selected-cut-camera-id': selectedCut?.cameraId ?? '',
    // M05 grouped-editing session state (never persisted).
    'data-animation-shot-count': controller.shotRegions.length,
    'data-animation-selected-shot-id':
      controller.selectedShot?.derivedId ?? controller.selectedShotId ?? '',
    'data-animation-playback-speed': controller.playbackSpeed,
    'data-animation-selected-key-set-count': controller.selectedKeys.length,
    'data-animation-collapsed-folder-count': controller.collapsedGroupIds.size,
    'data-animation-locked-row-count': controller.lockedRowKeys.size,
    // M08 session-local rail/path disclosure and deterministic station readback.
    'data-animation-route-row-count': controller.routeRows.length,
    'data-animation-collapsed-route-count': controller.collapsedRouteIds.size,
    'data-animation-selected-route-id': controller.selectedRouteId ?? '',
    'data-animation-selected-route-station':
      controller.selectedRouteStationIndex ?? '',
    'data-animation-selected-route-station-frame':
      controller.selectedRouteStation?.frame ?? '',
  }
}

/**
 * M05 keyboard transport at the timeline root: frame stepping and speed
 * keys delegate to the shared controller. Events from form fields (the
 * scrub range, drafts) and from key buttons (whose arrows nudge that key)
 * keep their existing behavior — the controller refuses those targets.
 */
function timelineTransportKeyDown(
  controller: AnimationTimelineController,
  event: KeyboardEvent<HTMLElement>,
): void {
  const target = event.target
  const formField =
    target instanceof Element &&
    target.closest('input, select, textarea, [contenteditable="true"]') !== null
  const keyTarget =
    target instanceof Element &&
    (target.closest('[data-animation-key-frame]') !== null ||
      target.closest('[data-animation-route-station]') !== null)
  const handled = controller.handleTransportKeyDown({
    key: event.key,
    shiftKey: event.shiftKey,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    altKey: event.altKey,
    formField,
    keyTarget,
  })
  if (handled) {
    event.preventDefault()
  }
}

/**
 * F2: keeps the panel section's live `data-animation-*` attributes current
 * per publish without re-rendering the dock/sidebar (imperative dataset
 * write from a null leaf). Structural renders still paint the same
 * attributes via `panelStateAttributes`; while paused they agree.
 */
function LiveTimelinePanelAttributes({
  controller,
  sectionRef,
}: {
  readonly controller: AnimationTimelineController
  readonly sectionRef: RefObject<HTMLElement | null>
}): ReactElement | null {
  const live = useLiveAnimationWorkspace(controller.animationWorkspace)
  useEffect(() => {
    const element = sectionRef.current
    if (element === null || live === null) {
      return
    }
    const props = controller.timelineProps
    element.dataset.animationFrame = frameLabel(live.frame)
    element.dataset.animationPlaying = live.playing ? 'true' : 'false'
    element.dataset.animationStaged =
      live.stagedNodeIds.length > 0 ? 'true' : 'false'
    element.dataset.animationAutoKeyState = live.autoKey ? 'true' : 'false'
    const scale = props.selectedNodeId === null
      ? props.selectedScale
      : (live.poseOverrides.get(props.selectedNodeId)?.scale ??
        props.selectedScale)
    element.dataset.animationTargetScale =
      scale === null ? '' : formatScale(scale)
  }, [controller, live, sectionRef])
  return null
}

export interface AnimationTimelineEditReasons {
  /** Auto Key on/off action block reason, or null when allowed. */
  readonly autoKey?: string | null
  /** Add Keyframe action block reason, or null when allowed. */
  readonly setKey?: string | null
  /** Delete key action block reason, or null when allowed. */
  readonly deleteKey?: string | null
  /** Move key action block reason, or null when allowed. */
  readonly moveKey?: string | null
}

export interface AnimationTimelineKeyTarget {
  readonly kind: 'node' | 'camera'
  readonly id: string
}

export type AnimationTimelineKeyAction = 'move' | 'delete'

export type AnimationTimelineKeyActionReasonResolver = (
  action: AnimationTimelineKeyAction,
  target: AnimationTimelineKeyTarget | null,
) => string | null

export interface AnimationTimelineKeyActionReasonResolverOptions {
  readonly evaluate: (
    intent: AnimationEditIntent,
    target: AnimationEditTargetState,
  ) => AnimationEditDecision
  readonly targetForNode: (nodeId: string) => AnimationEditTargetState
  readonly isCameraLocked: (cameraId: string) => boolean
}

/**
 * Scope key move/delete permission to the key row actually being edited.
 * Node keys evaluate the shared .18 key policy against that node (so Pose
 * edits work even when another or no node is selected, while Rig blocks node
 * keys); camera keys evaluate the camera policy and stay available in both
 * submodes per .18 unless the camera is locked or playback is running.
 */
export function createAnimationTimelineKeyActionReasonResolver({
  evaluate,
  targetForNode,
  isCameraLocked,
}: AnimationTimelineKeyActionReasonResolverOptions): AnimationTimelineKeyActionReasonResolver {
  return (action, target) => {
    if (target === null) {
      return null
    }
    if (target.kind === 'camera') {
      const decision = evaluate('camera-key', {
        kind: 'camera',
        id: target.id,
        locked: isCameraLocked(target.id),
      })
      return decision.allowed ? null : decision.reason
    }
    const decision = evaluate(
      action === 'move' ? 'key-move' : 'key-delete',
      targetForNode(target.id),
    )
    return decision.allowed ? null : decision.reason
  }
}

export function animationTimelineKeyTargetFromAttributes(
  kind: string | null,
  nodeId: string | null,
  cameraId: string | null,
): AnimationTimelineKeyTarget | null {
  if (kind === 'camera') {
    return cameraId !== null && cameraId.length > 0
      ? { kind: 'camera', id: cameraId }
      : null
  }
  if (kind === 'node') {
    return nodeId !== null && nodeId.length > 0
      ? { kind: 'node', id: nodeId }
      : null
  }
  return null
}

function animationTimelineKeyTargetFromElement(
  element: Element,
): AnimationTimelineKeyTarget | null {
  return animationTimelineKeyTargetFromAttributes(
    element.getAttribute('data-animation-key-target-kind'),
    element.getAttribute('data-animation-key-node-id'),
    element.getAttribute('data-animation-key-camera-id'),
  )
}

export function resolveAnimationTimelineKeyActionReason(
  action: AnimationTimelineKeyAction,
  target: AnimationTimelineKeyTarget | null,
  options: {
    readonly reasons: AnimationTimelineEditReasons
    readonly keyActionReason?: AnimationTimelineKeyActionReasonResolver
  },
): string | null {
  if (options.keyActionReason !== undefined) {
    return options.keyActionReason(action, target)
  }
  return action === 'move'
    ? options.reasons.moveKey ?? null
    : options.reasons.deleteKey ?? null
}

export const ANIMATION_TIMELINE_EDIT_SELECTORS = {
  autoKey: '[data-animation-auto-key]',
  setKey: '[data-animation-set-key], [data-transport-key]',
  deleteKey: '[data-animation-delete-key]',
  moveKey: '[data-animation-move-key], [data-animation-move-target]',
} as const satisfies Record<keyof AnimationTimelineEditReasons, string>

const BLOCKED_CONTROL_SELECTOR = [
  ...Object.values(ANIMATION_TIMELINE_EDIT_SELECTORS),
  '[data-animation-key-frame]',
].join(', ')

function blockedReasonForTarget(
  target: EventTarget | null,
  reasons: AnimationTimelineEditReasons,
  keyActionReason: AnimationTimelineKeyActionReasonResolver | undefined,
  selectedKeyTarget: AnimationTimelineKeyTarget | null,
): string | null {
  if (!(target instanceof Element)) {
    return null
  }
  const control = target.closest(BLOCKED_CONTROL_SELECTOR)
  if (control === null) {
    return null
  }
  if (control.matches(ANIMATION_TIMELINE_EDIT_SELECTORS.autoKey)) {
    return reasons.autoKey ?? null
  }
  if (control.matches(ANIMATION_TIMELINE_EDIT_SELECTORS.setKey)) {
    return reasons.setKey ?? null
  }
  if (control.matches(ANIMATION_TIMELINE_EDIT_SELECTORS.deleteKey)) {
    return resolveAnimationTimelineKeyActionReason(
      'delete',
      selectedKeyTarget,
      { reasons, keyActionReason },
    )
  }
  if (control.matches(ANIMATION_TIMELINE_EDIT_SELECTORS.moveKey)) {
    return resolveAnimationTimelineKeyActionReason(
      'move',
      selectedKeyTarget,
      { reasons, keyActionReason },
    )
  }
  return null
}

export interface AnimationTimelineEditGuardProps {
  readonly reasons?: AnimationTimelineEditReasons
  /** Target-scoped key move/delete reason resolver; overrides static reasons. */
  readonly keyActionReason?: AnimationTimelineKeyActionReasonResolver
  /** Target of the currently selected key for shared key action controls. */
  readonly selectedKeyTarget?: AnimationTimelineKeyTarget | null
  /** Visible user-facing summary, e.g. Rig mode keying unavailable. */
  readonly notice?: string | null
  readonly showNotice?: boolean
  readonly onBlockedAction?: (reason: string) => void
  readonly children: ReactNode
}

/**
 * Applies the shared .18 Rig/Pose key-action reasons to the existing timeline
 * surfaces: disabled/aria/title state, a visible reason notice and capture
 * guards so blocked clicks/keys explain the block instead of writing keys.
 * Navigation, scrubbing, playback and clip/camera actions stay available.
 */
export function AnimationTimelineEditGuard({
  reasons = {},
  keyActionReason,
  selectedKeyTarget = null,
  notice = null,
  showNotice = true,
  onBlockedAction,
  children,
}: AnimationTimelineEditGuardProps): ReactElement {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const noticeId = useId()
  const firstReason =
    reasons.autoKey ??
    reasons.setKey ??
    reasons.deleteKey ??
    reasons.moveKey ??
    null
  const visibleNotice = showNotice ? notice ?? firstReason : null
  const blocked = firstReason !== null
  const selectedKeyKind = selectedKeyTarget?.kind ?? null
  const selectedKeyId = selectedKeyTarget?.id ?? null

  useEffect(() => {
    const root = rootRef.current
    if (root === null) {
      return
    }
    const applied: Array<{
      element: HTMLElement
      title: string | null
      ariaDisabled: string | null
      blockReason: string | null
      opacity: string
    }> = []
    for (const [key, selector] of Object.entries(
      ANIMATION_TIMELINE_EDIT_SELECTORS,
    ) as Array<[keyof AnimationTimelineEditReasons, string]>) {
      const isKeyAction = key === 'deleteKey' || key === 'moveKey'
      for (const element of root.querySelectorAll<HTMLElement>(selector)) {
        const reason = isKeyAction
          ? resolveAnimationTimelineKeyActionReason(
              key === 'moveKey' ? 'move' : 'delete',
              selectedKeyTarget,
              { reasons, keyActionReason },
            )
          : reasons[key] ?? null
        if (reason === null) {
          continue
        }
        applied.push({
          element,
          title: element.getAttribute('title'),
          ariaDisabled: element.getAttribute('aria-disabled'),
          blockReason: element.getAttribute('data-animation-block-reason'),
          opacity: element.style.opacity,
        })
        element.setAttribute('aria-disabled', 'true')
        element.setAttribute('data-animation-block-reason', reason)
        if (reason.length > 0) {
          element.setAttribute('title', reason)
        }
        element.style.opacity = '0.55'
      }
    }
    return () => {
      for (const entry of applied) {
        const { element } = entry
        if (entry.title === null) {
          element.removeAttribute('title')
        } else {
          element.setAttribute('title', entry.title)
        }
        if (entry.ariaDisabled === null) {
          element.removeAttribute('aria-disabled')
        } else {
          element.setAttribute('aria-disabled', entry.ariaDisabled)
        }
        if (entry.blockReason === null) {
          element.removeAttribute('data-animation-block-reason')
        } else {
          element.setAttribute('data-animation-block-reason', entry.blockReason)
        }
        element.style.opacity = entry.opacity
      }
    }
  }, [
    reasons.autoKey,
    reasons.setKey,
    reasons.deleteKey,
    reasons.moveKey,
    keyActionReason,
    selectedKeyKind,
    selectedKeyId,
  ])

  const block = (
    event: MouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>,
    reason: string,
  ): void => {
    event.preventDefault()
    event.stopPropagation()
    onBlockedAction?.(reason)
  }

  return (
    <div
      ref={rootRef}
      data-animation-edit-guard=""
      data-animation-edit-guard-state={blocked ? 'blocked' : 'ready'}
      onClickCapture={(event) => {
        const reason = blockedReasonForTarget(
          event.target,
          reasons,
          keyActionReason,
          selectedKeyTarget,
        )
        if (reason !== null) {
          block(event, reason)
        }
      }}
      onPointerMoveCapture={(event: PointerEvent<HTMLDivElement>) => {
        if (!(event.target instanceof Element)) {
          return
        }
        const keyControl = event.target.closest('[data-animation-key-frame]')
        if (keyControl === null) {
          return
        }
        const keyTarget =
          animationTimelineKeyTargetFromElement(keyControl) ?? selectedKeyTarget
        const moveReason = resolveAnimationTimelineKeyActionReason(
          'move',
          keyTarget,
          { reasons, keyActionReason },
        )
        if (moveReason !== null) {
          event.preventDefault()
          event.stopPropagation()
          onBlockedAction?.(moveReason)
        }
      }}
      onKeyDownCapture={(event) => {
        const reason = blockedReasonForTarget(
          event.target,
          reasons,
          keyActionReason,
          selectedKeyTarget,
        )
        if (reason !== null) {
          if (event.key === 'Enter' || event.key === ' ') {
            block(event, reason)
          }
          return
        }
        if (!(event.target instanceof Element)) {
          return
        }
        const keyControl = event.target.closest('[data-animation-key-frame]')
        if (keyControl === null) {
          return
        }
        const keyTarget =
          animationTimelineKeyTargetFromElement(keyControl) ?? selectedKeyTarget
        if (event.key === 'Delete' || event.key === 'Backspace') {
          const deleteReason = resolveAnimationTimelineKeyActionReason(
            'delete',
            keyTarget,
            { reasons, keyActionReason },
          )
          if (deleteReason !== null) {
            block(event, deleteReason)
          }
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          const moveReason = resolveAnimationTimelineKeyActionReason(
            'move',
            keyTarget,
            { reasons, keyActionReason },
          )
          if (moveReason !== null) {
            block(event, moveReason)
          }
        }
      }}
    >
      {visibleNotice !== null && (
        <p
          id={noticeId}
          className="animation-edit-guard-notice"
          role="status"
          data-animation-edit-guard-notice=""
        >
          {visibleNotice}
        </p>
      )}
      {children}
    </div>
  )
}

export interface AnimationTimelineDockProps {
  readonly controller: AnimationTimelineController
}

/** Horizontal scale for long clips; the dock scrolls beyond this width. */
export const ANIMATION_TIMELINE_PX_PER_FRAME = 12
export const ANIMATION_TIMELINE_MAX_LANE_WIDTH = 12000

export function animationTimelineLaneWidth(endFrame: number): number {
  if (!Number.isFinite(endFrame) || endFrame <= 0) {
    return 0
  }
  return Math.min(
    ANIMATION_TIMELINE_MAX_LANE_WIDTH,
    Math.round(endFrame * ANIMATION_TIMELINE_PX_PER_FRAME),
  )
}

/**
 * Lower-dock composition (vxdf.5): pinned clip/transport above a scrollable
 * track editor. Takes the single controller owned by the Animate shell so
 * resizing or collapsing the dock never creates a second state owner.
 */
export function AnimationTimelineDock({
  controller,
}: AnimationTimelineDockProps): ReactElement {
  const laneWidth = animationTimelineLaneWidth(controller.endFrame)
  const sectionRef = useRef<HTMLElement | null>(null)
  const style = {
    '--timeline-lane-width': `${laneWidth}px`,
  } as CSSProperties
  return (
    <section
      ref={sectionRef}
      className="timeline-panel timeline-dock-panel"
      aria-label="Animation timeline"
      data-animation-timeline=""
      {...panelStateAttributes(controller)}
      style={style}
      onKeyDown={(event) => timelineTransportKeyDown(controller, event)}
    >
      <LiveTimelinePanelAttributes controller={controller} sectionRef={sectionRef} />
      <div
        className="timeline-dock-transport"
        data-animation-dock-transport=""
      >
        <AnimationTimelineTransport controller={controller} />
      </div>
      <div className="timeline-dock-tracks" data-animation-dock-tracks="">
        <AnimationTimelineTracks controller={controller} />
      </div>
    </section>
  )
}

export default function AnimationTimeline(
  props: AnimationTimelineProps,
): ReactElement {
  const controller = useAnimationTimelineController(props)
  const sectionRef = useRef<HTMLElement | null>(null)
  return (
    <section
      ref={sectionRef}
      className="timeline-panel"
      aria-label="Animation timeline"
      data-animation-timeline=""
      {...panelStateAttributes(controller)}
      onKeyDown={(event) => timelineTransportKeyDown(controller, event)}
    >
      <LiveTimelinePanelAttributes controller={controller} sectionRef={sectionRef} />
      <AnimationTimelineTransport controller={controller} />
      <AnimationTimelineTracks controller={controller} />
      <AnimationTimelineInspector controller={controller} />
    </section>
  )
}
