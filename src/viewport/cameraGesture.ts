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
 * 4. Explicit Fly mode -> free look (keeps the eye fixed; FL8.5).
 * 5. Pan interaction toggle -> pan.
 * 6. No part under the pointer -> orbit.
 * 7. Otherwise -> select. In object mode the component converts a select
 *    drag to orbit once the pointer passes the drag threshold
 *    (`selectDragConvertsToOrbit`), so grabbing a part moves the camera
 *    while a plain click still selects it.
 */

import { ZOOM_SPEED, type CameraInteractionMode } from './cameraControls'

export type CameraDragKind = 'orbit' | 'pan' | 'look' | 'select'

/** Shift navigation owns primary presses only inside the 3D stage. */
export function isShiftOrbitTarget(
  path: readonly unknown[],
  shiftKey: boolean,
  button: number,
): boolean {
  if (!shiftKey || button !== 0) return false
  let inStage = false
  for (const target of path) {
    if (typeof target !== 'object' || target === null || !('matches' in target)) continue
    const matches = (selector: string): boolean =>
      typeof (target as { matches?: unknown }).matches === 'function' &&
      (target as { matches: (value: string) => boolean }).matches(selector)
    if (matches('input, textarea, select, [contenteditable="true"], [role="dialog"], [data-viewport-exclude-shift-orbit]')) return false
    if (matches('canvas') && !matches('.viewport-host canvas')) return false
    if (matches('.viewport-host')) inStage = true
  }
  return inStage
}

export function shiftOrbitThresholdReached(distance: number): boolean {
  return Number.isFinite(distance) && distance >= 4
}

export function isSocketPickEligible(input: {
  enabled: boolean
  button: number
  altKey: boolean
  partHit: boolean
  rigHit: boolean
}): boolean {
  return input.enabled && input.button === 0 && !input.altKey && !input.partHit && !input.rigHit
}

/** Mirrors the viewport EditorMode union without a circular import. */
export type CameraGestureEditorMode = 'object' | 'shape' | 'paint' | 'animate'

export interface CameraGestureInput {
  button: number
  altKey: boolean
  pointerType: string
  interactionMode: CameraInteractionMode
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

  // A claimed paint/eyedropper/fill sample owns the plain left press in
  // every interaction mode, including Fly (FL8.5 active-tool gate).
  if (input.toolClaimed) {
    return null
  }
  if (input.interactionMode === 'fly') {
    return 'look'
  }
  if (input.interactionMode === 'pan') {
    return 'pan'
  }
  if (!input.partHit) {
    return 'orbit'
  }
  return 'select'
}

/** Local fly axes from one keyboard code: forward, right, up. */
export const CAMERA_FLY_KEY_AXES: Readonly<
  Record<string, { forward: number; right: number; up: number }>
> = {
  KeyW: { forward: 1, right: 0, up: 0 },
  KeyS: { forward: -1, right: 0, up: 0 },
  KeyD: { forward: 0, right: 1, up: 0 },
  KeyA: { forward: 0, right: -1, up: 0 },
  KeyE: { forward: 0, right: 0, up: 1 },
  KeyQ: { forward: 0, right: 0, up: -1 },
}

export interface CameraKeyInput {
  code: string
  key: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  textFocused: boolean
  dialogOpen: boolean
  activeDrag: boolean
  editing: boolean
  editorMode: CameraGestureEditorMode
  interactionMode: CameraInteractionMode
}

export type CameraKeyCommand =
  | { kind: 'move'; code: string; forward: number; right: number; up: number }
  | { kind: 'speed'; direction: -1 | 1 }
  | { kind: 'focus' }
  | null

/**
 * Resolve one camera navigation key (FL8.5). Keyboard fly/focus commands are
 * gated on: no text/select focus, no open dialog, no active drag/edit, Object
 * mode as the active modeling tool, and no modifier conflict. Movement and
 * speed require explicit Fly mode; F focuses the selection in any camera mode.
 */
export function resolveCameraKeyCommand(
  input: CameraKeyInput,
): CameraKeyCommand {
  if (
    input.textFocused ||
    input.dialogOpen ||
    input.activeDrag ||
    input.editing ||
    input.metaKey ||
    input.ctrlKey ||
    input.altKey ||
    input.shiftKey ||
    input.editorMode !== 'object'
  ) {
    return null
  }
  if (input.code === 'KeyF' && input.key.toLowerCase() === 'f') {
    return { kind: 'focus' }
  }
  if (input.interactionMode !== 'fly') {
    return null
  }
  const axis = CAMERA_FLY_KEY_AXES[input.code]
  if (axis !== undefined) {
    return { kind: 'move', code: input.code, ...axis }
  }
  if (input.code === 'BracketRight' || input.code === 'NumpadAdd') {
    return { kind: 'speed', direction: 1 }
  }
  if (input.code === 'BracketLeft' || input.code === 'NumpadSubtract') {
    return { kind: 'speed', direction: -1 }
  }
  return null
}

/** Sum held fly-key axes; diagonal input is normalized to unit length. */
export function flyMovementFromKeys(
  codes: Iterable<string>,
): { forward: number; right: number; up: number } {
  let forward = 0
  let right = 0
  let up = 0
  for (const code of codes) {
    const axis = CAMERA_FLY_KEY_AXES[code]
    if (axis === undefined) continue
    forward += axis.forward
    right += axis.right
    up += axis.up
  }
  const length = Math.hypot(forward, right, up)
  if (length > 1) {
    forward /= length
    right /= length
    up /= length
  }
  return { forward, right, up }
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
