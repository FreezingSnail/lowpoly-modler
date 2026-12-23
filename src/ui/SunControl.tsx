/**
 * Draggable sun control (L03): panel angle editor + viewport overlay.
 *
 * One component backs both surfaces so they can never disagree:
 *  - `panel` variant: azimuth/elevation number inputs in the Lighting
 *    panel's Sun section (the keyboard-accessible angle editor);
 *  - `overlay` variant: a DOM-only sun handle floated over the viewport
 *    (never a scene object, so it cannot enter scene bounds, canvas
 *    screenshots or exports).
 *
 * Pointer drag deltas and arrow-key steps route through
 * `sunDirection` math (0.5°/px drag, 1°/10° keys) and stage patches
 * through the shared P03 `LightGestureController` when supplied:
 * samples preview via uniforms only, release commits exactly one undo
 * step, and Escape / pointercancel / lost capture / window blur /
 * unmount cancel back to the committed sun. Without a controller the
 * control patches per sample (legacy panel behaviour). Pointer events
 * are captured on the handle and stop propagation, so the viewport's
 * orbit/paint/select/transform gestures never see sun drags and the
 * model selection is preserved.
 */

import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import type { ProjectPresentationPatch, Vec3 } from '../editor/document'
import { directionalLightPatch } from './lightingControls'
import {
  parseLightGestureNumber,
  type LightGestureController,
  type LightGestureToken,
} from './lightGesture'
import {
  DEFAULT_SUN_ANGLES,
  directionFromSunAngles,
  formatSunAngleDegrees,
  sunAnglesFromDirection,
  sunAnglesFromDrag,
  sunAnglesFromKey,
  wrapAzimuthDegrees,
  clampElevationDegrees,
  type SunAngles,
} from './sunDirection'

/** Gesture owner for every sun sample (competes fairly with panel fields). */
export const SUN_GESTURE_OWNER = 'sun-direction'

export interface SunControlProps {
  /** Committed direction toward the sun (any nonzero scale). */
  direction: Vec3
  /** Directional colour bytes, carried into every staged patch. */
  color: readonly [number, number, number]
  /** Directional intensity, carried into every staged patch. */
  intensity: number
  /** True when an authored directional record exists (enables reset). */
  customized?: boolean
  /** Session editing lock; disables every control when true. */
  disabled?: boolean
  variant?: 'panel' | 'overlay'
  /**
   * Session-only helper visibility (overlay variant): `false` renders
   * nothing. Omitted = visible. Never persisted.
   */
  helpersVisible?: boolean
  /** Shared P03 gesture controller; omitted = patch per sample. */
  lightGesture?: LightGestureController
  /** Legacy immediate patch sink used when no controller is supplied. */
  onPatch: (patch: ProjectPresentationPatch) => void
  /** Reset-to-default action (`{ directional: null }` at the caller). */
  onReset?: () => void
}

interface DragSession {
  pointerId: number
  handle: HTMLButtonElement
  startX: number
  startY: number
  grabOffsetX: number
  grabOffsetY: number
  lastX: number
  lastY: number
  startAngles: SunAngles
}

/** Overlay dial radius in CSS pixels (handle offset at elevation 0). */
const SUN_DIAL_RADIUS_PX = 30
/** Dial width in px; mirrors `.sun-dial { width: 84px }` in App.css (X3 usable-area accounting). */
export const SUN_DIAL_WIDTH_PX = 84

export default function SunControl({
  direction,
  color,
  intensity,
  customized = false,
  disabled = false,
  variant = 'panel',
  helpersVisible,
  lightGesture,
  onPatch,
  onReset,
}: SunControlProps) {
  const [draftAngles, setDraftAngles] = useState<SunAngles | null>(null)
  const [textDrafts, setTextDrafts] = useState<
    Readonly<{ azimuth?: string; elevation?: string }>
  >({})
  const gestureTokenRef = useRef<LightGestureToken | null>(null)
  const dragRef = useRef<DragSession | null>(null)
  const [dragPosition, setDragPosition] = useState<{
    x: number
    y: number
  } | null>(null)
  // Azimuth held at the poles: updated whenever the sun is off-pole so a
  // direction straight up/down still displays (and drags from) it.
  const lastAzimuthRef = useRef<number>(
    sunAnglesFromDirection(direction)?.azimuthDegrees ??
      DEFAULT_SUN_ANGLES.azimuthDegrees,
  )

  const committedAngles =
    sunAnglesFromDirection(direction, lastAzimuthRef.current) ??
    DEFAULT_SUN_ANGLES
  if (Math.abs(committedAngles.elevationDegrees) < 90) {
    lastAzimuthRef.current = committedAngles.azimuthDegrees
  }
  const angles = draftAngles ?? committedAngles

  const endDrag = (): void => {
    const drag = dragRef.current
    dragRef.current = null
    setDragPosition(null)
    if (drag?.handle.hasPointerCapture(drag.pointerId)) {
      drag.handle.releasePointerCapture(drag.pointerId)
    }
  }

  const cancelGesture = (): void => {
    const token = gestureTokenRef.current
    gestureTokenRef.current = null
    endDrag()
    setDraftAngles(null)
    if (token !== null) lightGesture?.cancel(token)
  }

  const commitGesture = (): void => {
    const token = gestureTokenRef.current
    gestureTokenRef.current = null
    setDraftAngles(null)
    if (token !== null) lightGesture?.commit(token)
  }
  // Stable cancel for window/unmount listeners (latest closure wins).
  const cancelRef = useRef(cancelGesture)
  cancelRef.current = cancelGesture

  // Window blur / pointercancel / unmount abort any in-flight preview.
  useEffect(() => {
    const onBlur = (): void => cancelRef.current()
    const onPointerCancel = (event: PointerEvent): void => {
      if (dragRef.current?.pointerId === event.pointerId) cancelRef.current()
    }
    window.addEventListener('blur', onBlur)
    window.addEventListener('pointercancel', onPointerCancel)
    return () => {
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('pointercancel', onPointerCancel)
      cancelRef.current()
    }
  }, [])

  useEffect(() => {
    if (dragRef.current !== null && (disabled || helpersVisible === false)) {
      cancelRef.current()
    }
  }, [disabled, helpersVisible])

  /**
   * Stage one sampled sun position. Returns false when the gesture
   * controller rejects the sample (competing gesture / session editing).
   */
  const sampleAngles = (next: SunAngles): boolean => {
    const nextDirection = directionFromSunAngles(
      next.azimuthDegrees,
      next.elevationDegrees,
    )
    if (nextDirection === null) return false
    const patch = directionalLightPatch({
      color,
      intensity,
      direction: nextDirection,
    })
    if (!lightGesture) {
      onPatch(patch)
      setDraftAngles(null)
      return true
    }
    let token = gestureTokenRef.current
    if (token === null) {
      token = lightGesture.begin(SUN_GESTURE_OWNER)
      if (token === null) return false
      gestureTokenRef.current = token
    }
    if (!lightGesture.stage(token, patch)) {
      gestureTokenRef.current = null
      setDraftAngles(null)
      return false
    }
    if (Math.abs(next.elevationDegrees) < 90) {
      lastAzimuthRef.current = next.azimuthDegrees
    }
    setDraftAngles(next)
    return true
  }

  /** One keyboard step: sample, then commit unless a drag owns the gesture. */
  const stepAngles = (next: SunAngles): void => {
    if (!sampleAngles(next)) return
    if (dragRef.current === null && gestureTokenRef.current !== null) {
      commitGesture()
    }
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.key === 'Escape') {
      if (dragRef.current !== null || gestureTokenRef.current !== null) {
        event.preventDefault()
        event.stopPropagation()
        cancelGesture()
      }
      return
    }
    const next = sunAnglesFromKey(angles, event.key, event.shiftKey)
    if (next === null) return
    event.preventDefault()
    event.stopPropagation()
    if (dragRef.current !== null) return
    setTextDrafts({})
    stepAngles(next)
  }

  /* ---------------- overlay handle drag ---------------- */

  const onHandlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    event.preventDefault()
    if (disabled || event.button !== 0 || dragRef.current !== null) return
    const handle = event.currentTarget
    handle.focus()
    if (lightGesture) {
      const token = lightGesture.begin(SUN_GESTURE_OWNER)
      if (token === null) return
      gestureTokenRef.current = token
    }
    const rect = handle.getBoundingClientRect()
    const centerX = rect.left + rect.width / 2
    const centerY = rect.top + rect.height / 2
    try {
      handle.setPointerCapture(event.pointerId)
    } catch {
      // Capture unavailable (synthetic events): drag still tracks moves.
    }
    dragRef.current = {
      pointerId: event.pointerId,
      handle,
      startX: event.clientX,
      startY: event.clientY,
      grabOffsetX: centerX - event.clientX,
      grabOffsetY: centerY - event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      startAngles: angles,
    }
    setDragPosition({ x: centerX, y: centerY })
  }

  const sampleDrag = (drag: DragSession, x: number, y: number): boolean => {
    if (x === drag.lastX && y === drag.lastY) return true
    const accepted = sampleAngles(
      sunAnglesFromDrag(
        drag.startAngles,
        x - drag.startX,
        y - drag.startY,
      ),
    )
    if (!accepted) {
      cancelGesture()
      return false
    }
    drag.lastX = x
    drag.lastY = y
    return true
  }

  const onHandlePointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    event.stopPropagation()
    event.preventDefault()
    if (sampleDrag(drag, event.clientX, event.clientY)) {
      setDragPosition({
        x: event.clientX + drag.grabOffsetX,
        y: event.clientY + drag.grabOffsetY,
      })
    }
  }

  const onHandlePointerUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (drag === null || drag.pointerId !== event.pointerId) return
    event.stopPropagation()
    event.preventDefault()
    if (
      lightGesture &&
      event.clientX === drag.startX &&
      event.clientY === drag.startY
    ) {
      cancelGesture()
      return
    }
    if (!sampleDrag(drag, event.clientX, event.clientY)) return
    endDrag()
    commitGesture()
  }

  const onHandlePointerCancel = (
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    if (dragRef.current?.pointerId !== event.pointerId) return
    event.stopPropagation()
    cancelGesture()
  }

  const onHandleLostCapture = (
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    // After a pointerup commit the drag is already cleared; a capture
    // loss with the drag still active means the gesture was torn down.
    if (dragRef.current?.pointerId === event.pointerId) {
      cancelGesture()
    }
  }

  /* ---------------- panel number fields ---------------- */

  const anglesForField = (
    field: 'azimuth' | 'elevation',
    value: number,
  ): SunAngles =>
    field === 'azimuth'
      ? {
          azimuthDegrees: wrapAzimuthDegrees(value),
          elevationDegrees: angles.elevationDegrees,
        }
      : {
          azimuthDegrees: angles.azimuthDegrees,
          elevationDegrees: clampElevationDegrees(value),
        }

  const onFieldChange =
    (field: 'azimuth' | 'elevation') =>
    (event: ChangeEvent<HTMLInputElement>) => {
      const text = event.target.value
      setTextDrafts((current) => ({ ...current, [field]: text }))
      const parsed = parseLightGestureNumber(text)
      if (parsed !== null) sampleAngles(anglesForField(field, parsed))
    }

  const finishField = (field: 'azimuth' | 'elevation', text: string): void => {
    setTextDrafts((current) => {
      const next = { ...current }
      delete next[field]
      return next
    })
    if (!lightGesture) {
      setDraftAngles(null)
      return
    }
    const parsed = parseLightGestureNumber(text)
    if (parsed === null) {
      cancelGesture()
      return
    }
    if (sampleAngles(anglesForField(field, parsed))) {
      commitGesture()
    }
  }

  const onFieldKeyDown =
    (field: 'azimuth' | 'elevation') =>
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (sunAnglesFromKey(angles, event.key, event.shiftKey) !== null) {
        handleKeyDown(event)
        return
      }
      if (event.key === 'Enter') {
        event.preventDefault()
        finishField(field, event.currentTarget.value)
      }
    }

  if (variant === 'overlay' && helpersVisible === false) return null

  const azimuthText = formatSunAngleDegrees(angles.azimuthDegrees)
  const elevationText = formatSunAngleDegrees(angles.elevationDegrees)
  const readout = `Azimuth ${azimuthText}° · Elevation ${elevationText}°`

  const handleOffsetX =
    Math.sin(angles.azimuthDegrees * (Math.PI / 180)) *
    Math.cos(angles.elevationDegrees * (Math.PI / 180)) *
    SUN_DIAL_RADIUS_PX
  const handleOffsetY =
    -Math.sin(angles.elevationDegrees * (Math.PI / 180)) * SUN_DIAL_RADIUS_PX

  return (
    <div
      className={
        variant === 'overlay' ? 'sun-control sun-control-overlay' : 'sun-control'
      }
      data-sun-control=""
      data-sun-variant={variant}
      {...(variant === 'overlay' ? { 'data-sun-overlay': '' } : {})}
    >
      {variant === 'overlay' && (
        <div className="sun-dial" data-sun-dial="">
          <button
            type="button"
            className="sun-handle"
            data-sun-handle=""
            aria-label={`Sun direction: azimuth ${azimuthText} degrees, elevation ${elevationText} degrees. Drag to orbit the sun, or use arrow keys.`}
            title="Drag to orbit the sun · Arrow keys adjust (Shift = 10°)"
            disabled={disabled}
            style={
              dragPosition === null
                ? {
                    left: `calc(50% + ${handleOffsetX}px)`,
                    top: `calc(50% + ${handleOffsetY}px)`,
                  }
                : {
                    position: 'fixed',
                    left: dragPosition.x,
                    top: dragPosition.y,
                  }
            }
            onPointerDown={onHandlePointerDown}
            onPointerMove={onHandlePointerMove}
            onPointerUp={onHandlePointerUp}
            onPointerCancel={onHandlePointerCancel}
            onLostPointerCapture={onHandleLostCapture}
            onKeyDown={handleKeyDown}
            onClick={(event) => {
              event.stopPropagation()
              event.preventDefault()
            }}
          >
            <span aria-hidden="true">☀</span>
          </button>
        </div>
      )}
      {variant === 'panel' && (
        <>
          <input
            type="number"
            aria-label="Sun azimuth"
            data-sun-azimuth=""
            step={1}
            disabled={disabled}
            value={textDrafts.azimuth ?? azimuthText}
            onChange={onFieldChange('azimuth')}
            onBlur={(event) => finishField('azimuth', event.currentTarget.value)}
            onKeyDown={onFieldKeyDown('azimuth')}
          />
          <input
            type="number"
            aria-label="Sun elevation"
            data-sun-elevation=""
            min={-90}
            max={90}
            step={1}
            disabled={disabled}
            value={textDrafts.elevation ?? elevationText}
            onChange={onFieldChange('elevation')}
            onBlur={(event) =>
              finishField('elevation', event.currentTarget.value)
            }
            onKeyDown={onFieldKeyDown('elevation')}
          />
        </>
      )}
      <span className="sun-direction-readout" data-sun-direction="">
        {readout}
      </span>
      {customized && onReset !== undefined && (
        <button
          type="button"
          data-sun-reset=""
          aria-label="Reset sun direction"
          disabled={disabled}
          onClick={(event) => {
            event.stopPropagation()
            cancelGesture()
            onReset()
          }}
        >
          Reset sun
        </button>
      )}
    </div>
  )
}
