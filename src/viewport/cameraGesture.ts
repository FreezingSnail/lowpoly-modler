/**
 * Pure pointer-gesture decisions for moving the editor viewport camera
 * (lowpoly-modler-8kv). DOM-free so the precedence matrix is unit-testable
 * without WebGL: the viewport component feeds it the pointer event facts
 * plus pick/tool state and starts the drag kind it returns.
 *
 * Precedence (first match wins):
 * 1. Non-primary pointer, an active drag, or an active gizmo drag -> none.
 * 2. Mouse middle button -> orbit; mouse right button -> pan;
 *    Alt+left button (mouse) -> pan. Camera buttons win over a paint /
 *    eyedropper / fill sample under the pointer, but never over a drag
 *    that is already in progress (rule 1).
 * 3. Left button (or touch/pen contact, which reports button 0) with a
 *    tool sample claimed -> none here; the caller runs the tool drag.
 * 4. Pan interaction toggle -> pan.
 * 5. No part under the pointer -> orbit.
 * 6. Otherwise -> select. In object mode the component converts a select
 *    drag to orbit once the pointer passes the drag threshold
 *    (`selectDragConvertsToOrbit`), so grabbing a part moves the camera
 *    while a plain click still selects it.
 */

import { ZOOM_SPEED } from './cameraControls'

export type CameraDragKind = 'orbit' | 'pan' | 'select'

/** Mirrors the viewport EditorMode union without a circular import. */
export type CameraGestureEditorMode = 'object' | 'shape' | 'paint' | 'animate'

export interface CameraGestureInput {
  button: number
  altKey: boolean
  pointerType: string
  interactionMode: 'orbit' | 'pan'
  editorMode: CameraGestureEditorMode
  partHit: boolean
  /** Paint/eyedropper/fill sample under the pointer (left button only). */
  toolClaimed: boolean
  gizmoDragging: boolean
  dragActive: boolean
  isPrimary: boolean
}

export function resolveCameraDrag(
  input: CameraGestureInput,
): CameraDragKind | null {
  if (!input.isPrimary || input.dragActive || input.gizmoDragging) {
    return null
  }

  // Dedicated camera buttons are mouse-only: touch and pen contacts report
  // button 0 and follow the left-button rules below.
  if (input.pointerType === 'mouse') {
    if (input.button === 1) {
      return 'orbit'
    }
    if (input.button === 2) {
      return 'pan'
    }
    if (input.button === 0 && input.altKey) {
      return 'pan'
    }
  }

  if (input.button !== 0) {
    return null
  }

  if (input.toolClaimed) {
    return null
  }
  if (input.interactionMode === 'pan') {
    return 'pan'
  }
  if (!input.partHit) {
    return 'orbit'
  }
  return 'select'
}

/**
 * An object-mode select drag becomes an orbit once it passes the drag
 * threshold. Shape mode keeps its pick semantics (handles claim their own
 * drags on separate elements) and paint/animate keep existing behaviour;
 * middle/right/Alt camera drags work in every mode via the resolver.
 */
export function selectDragConvertsToOrbit(
  editorMode: CameraGestureEditorMode,
): boolean {
  return editorMode === 'object'
}

export interface PinchPose {
  distance: number
  midpointX: number
  midpointY: number
}

export interface PinchStep {
  /** Wheel-delta units for `ViewportCamera.zoom` (negative zooms in). */
  zoomDeltaY: number
  /** Midpoint movement, in the same deltas `ViewportCamera.pan` takes. */
  panDeltaX: number
  panDeltaY: number
}

/**
 * One pinch step between two poses: finger spread zooms in log space at
 * the rig's wheel speed (fingers apart -> negative delta -> zoom in),
 * midpoint drift pans. Degenerate/non-finite poses contribute nothing.
 */
export function pinchStep(previous: PinchPose, next: PinchPose): PinchStep {
  const zoomDeltaY =
    Number.isFinite(previous.distance) &&
    Number.isFinite(next.distance) &&
    previous.distance > 0 &&
    next.distance > 0
      ? -Math.log(next.distance / previous.distance) / ZOOM_SPEED
      : 0
  const panDeltaX = Number.isFinite(next.midpointX - previous.midpointX)
    ? next.midpointX - previous.midpointX
    : 0
  const panDeltaY = Number.isFinite(next.midpointY - previous.midpointY)
    ? next.midpointY - previous.midpointY
    : 0
  return {
    zoomDeltaY: Number.isFinite(zoomDeltaY)
      ? zoomDeltaY === 0
        ? 0
        : zoomDeltaY
      : 0,
    panDeltaX,
    panDeltaY,
  }
}
