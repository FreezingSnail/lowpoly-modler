import { useEffect, useReducer, useRef } from 'react'
import type { AnimationTimelineProps } from './animationTimelineTypes'
import { AnimationTimelineController } from './animationTimelineController'

/**
 * Bind one persistent timeline controller to a stable owner component.
 *
 * Call this once in the owner (the sidebar AnimationTimeline today, the
 * Animate workspace shell from .5) and pass the controller to any subset of
 * transport/tracks/inspector surfaces. Reordering or remounting those
 * surfaces keeps drafts, key selection and callback dispatch in one place.
 */
export function useAnimationTimelineController(
  props: AnimationTimelineProps,
): AnimationTimelineController {
  const ref = useRef<AnimationTimelineController | null>(null)
  if (ref.current === null) {
    ref.current = new AnimationTimelineController(props)
  }
  const controller = ref.current
  controller.syncProps(props)
  const [, forceRender] = useReducer((count: number) => count + 1, 0)
  useEffect(() => {
    const unsubscribe = controller.subscribe(forceRender)
    return unsubscribe
  }, [controller])
  useEffect(() => {
    controller.mount()
  }, [controller])
  return controller
}
