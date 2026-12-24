/**
 * Scripting-facing motion analysis entry points (A2).
 *
 * The heavy pure evaluation lives in `editor/animatedClearanceReview`
 * (shared sampled palettes/bounds, bounded exact pair tests, explicit
 * coverage). This module is the stable scripting surface: it re-exports
 * the review + types and adds the worker-backed runner from
 * `runMotionReview` (stale/cancelled structured errors preserved).
 */
export {
  AnimatedClearanceError,
  assertAnimatedClearanceFresh,
  reviewAnimatedClearance,
  type AnimatedClearanceErrorCode,
  type AnimatedClearanceFinding,
  type AnimatedClearanceOptions,
  type AnimatedClearancePairRow,
  type AnimatedClearancePairStatus,
  type AnimatedClearanceReview,
  type AnimatedClearanceSampleKind,
  type AnimatedClearanceSpec,
} from '../editor/animatedClearanceReview'
export {
  runAnimatedClearanceInWorker,
  runAnimatedClearanceReview,
} from './runMotionReview'
