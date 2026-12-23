import { describe, expect, it } from 'vitest'
import {
  flyMovementFromKeys,
  isSocketPickEligible,
  isShiftOrbitTarget,
  pinchStep,
  resolveCameraDrag,
  resolveCameraKeyCommand,
  selectDragConvertsToOrbit,
  shiftOrbitThresholdReached,
  type CameraGestureInput,
} from './cameraGesture'
import { ZOOM_SPEED } from './cameraControls'

function input(overrides: Partial<CameraGestureInput> = {}): CameraGestureInput {
  return {
    button: 0,
    altKey: false,
    pointerType: 'mouse',
    interactionMode: 'orbit',
    editorMode: 'object',
    partHit: true,
    toolClaimed: false,
    gizmoDragging: false,
    dragActive: false,
    isPrimary: true,
    ...overrides,
  }
}

describe('resolveCameraDrag (8kv precedence matrix)', () => {
  it('left-drag on a part starts select; on empty space orbits', () => {
    expect(resolveCameraDrag(input())).toBe('select')
    expect(resolveCameraDrag(input({ partHit: false }))).toBe('orbit')
  })

  it('middle button orbits and right button pans anywhere, even over a part in paint mode with a tool sample', () => {
    for (const editorMode of ['object', 'shape', 'paint', 'animate'] as const) {
      expect(
        resolveCameraDrag(
          input({ button: 1, editorMode, toolClaimed: true }),
        ),
      ).toBe('orbit')
      expect(
        resolveCameraDrag(
          input({ button: 2, editorMode, toolClaimed: true }),
        ),
      ).toBe('pan')
    }
  })

  it('Alt+left pans in every mode, ahead of a paint sample', () => {
    expect(resolveCameraDrag(input({ altKey: true }))).toBe('pan')
    expect(
      resolveCameraDrag(input({ altKey: true, editorMode: 'paint', toolClaimed: true })),
    ).toBe('pan')
    expect(
      resolveCameraDrag(input({ altKey: true, editorMode: 'shape' })),
    ).toBe('pan')
  })

  it('plain left button defers to a claimed tool sample', () => {
    expect(resolveCameraDrag(input({ toolClaimed: true }))).toBeNull()
    expect(
      resolveCameraDrag(
        input({ editorMode: 'paint', toolClaimed: true, partHit: false }),
      ),
    ).toBeNull()
  })

  it('pan interaction toggle pans on left-drag (part hit or not)', () => {
    expect(resolveCameraDrag(input({ interactionMode: 'pan' }))).toBe('pan')
    expect(
      resolveCameraDrag(input({ interactionMode: 'pan', partHit: false })),
    ).toBe('pan')
  })

  it('guards win over every button: gizmo drag, active drag, non-primary pointer', () => {
    expect(resolveCameraDrag(input({ gizmoDragging: true }))).toBeNull()
    expect(resolveCameraDrag(input({ dragActive: true, button: 1 }))).toBeNull()
    expect(resolveCameraDrag(input({ isPrimary: false, button: 2 }))).toBeNull()
  })

  it('unsupported buttons (back/forward, pen barrel) start no drag', () => {
    expect(resolveCameraDrag(input({ button: 3 }))).toBeNull()
    expect(resolveCameraDrag(input({ button: 4 }))).toBeNull()
    expect(resolveCameraDrag(input({ button: 2, pointerType: 'pen' }))).toBeNull()
    expect(resolveCameraDrag(input({ button: 1, pointerType: 'touch' }))).toBeNull()
  })

  it('touch and pen left contact follow left-button rules', () => {
    expect(resolveCameraDrag(input({ pointerType: 'touch' }))).toBe('select')
    expect(
      resolveCameraDrag(input({ pointerType: 'touch', partHit: false })),
    ).toBe('orbit')
    expect(resolveCameraDrag(input({ pointerType: 'pen' }))).toBe('select')
    // Alt is a keyboard modifier; touch has none and must not misfire pan.
    expect(
      resolveCameraDrag(input({ pointerType: 'touch', altKey: true })),
    ).toBe('select')
  })

  it('shape-mode left-drag on a part stays select (no orbit conversion)', () => {
    expect(
      resolveCameraDrag(input({ editorMode: 'shape', partHit: true })),
    ).toBe('select')
    expect(
      resolveCameraDrag(input({ editorMode: 'shape', partHit: false })),
    ).toBe('orbit')
  })
})

describe('Shift orbit reservation policy', () => {
  const target = (...selectors: string[]) => ({
    matches: (selector: string) => selectors.includes(selector),
  })
  it('reserves only shifted primary presses whose composed path is in the viewport', () => {
    const viewport = target('.viewport-host')
    const handle = target('.model-handle')
    expect(isShiftOrbitTarget([handle, viewport], true, 0)).toBe(true)
    expect(isShiftOrbitTarget([handle, viewport], false, 0)).toBe(false)
    expect(isShiftOrbitTarget([handle, viewport], true, 2)).toBe(false)
  })

  it('excludes text controls and non-viewport canvases', () => {
    const viewport = target('.viewport-host')
    const field = target('input, textarea, select, [contenteditable="true"], [role="dialog"], [data-viewport-exclude-shift-orbit]')
    expect(isShiftOrbitTarget([field, viewport], true, 0)).toBe(false)
    const paint = target('canvas')
    expect(isShiftOrbitTarget([paint, viewport], true, 0)).toBe(false)
  })

  it('uses the inclusive four CSS pixel threshold', () => {
    expect(shiftOrbitThresholdReached(3.99)).toBe(false)
    expect(shiftOrbitThresholdReached(4)).toBe(true)
  })
})

describe('socket pick arbitration', () => {
  it('reserves direct socket picks only during an enabled empty-space attachment click', () => {
    expect(isSocketPickEligible({ enabled: true, button: 0, altKey: false, partHit: false, rigHit: false })).toBe(true)
    expect(isSocketPickEligible({ enabled: false, button: 0, altKey: false, partHit: false, rigHit: false })).toBe(false)
    expect(isSocketPickEligible({ enabled: true, button: 0, altKey: false, partHit: true, rigHit: false })).toBe(false)
    expect(isSocketPickEligible({ enabled: true, button: 0, altKey: true, partHit: false, rigHit: false })).toBe(false)
  })

  it('keeps ordinary orbit available over socket guides outside attachment mode', () => {
    expect(isSocketPickEligible({ enabled: false, button: 0, altKey: false, partHit: false, rigHit: false })).toBe(false)
    expect(resolveCameraDrag(input({ partHit: false }))).toBe('orbit')
  })
})

describe('selectDragConvertsToOrbit', () => {
  it('converts only in object mode', () => {
    expect(selectDragConvertsToOrbit('object')).toBe(true)
    expect(selectDragConvertsToOrbit('shape')).toBe(false)
    expect(selectDragConvertsToOrbit('paint')).toBe(false)
    expect(selectDragConvertsToOrbit('animate')).toBe(false)
  })
})

describe('pinchStep', () => {
  it('fingers apart zoom in at the rig wheel speed; together zoom out', () => {
    const apart = pinchStep(
      { distance: 100, midpointX: 0, midpointY: 0 },
      { distance: 200, midpointX: 0, midpointY: 0 },
    )
    expect(apart.zoomDeltaY).toBeCloseTo(-Math.log(2) / ZOOM_SPEED)
    expect(apart.zoomDeltaY).toBeLessThan(0)

    const together = pinchStep(
      { distance: 200, midpointX: 0, midpointY: 0 },
      { distance: 100, midpointX: 0, midpointY: 0 },
    )
    expect(together.zoomDeltaY).toBeCloseTo(Math.log(2) / ZOOM_SPEED)
  })

  it('midpoint drift pans and a still pose is a no-op', () => {
    const step = pinchStep(
      { distance: 150, midpointX: 10, midpointY: 20 },
      { distance: 150, midpointX: 25, midpointY: 5 },
    )
    expect(step).toEqual({ zoomDeltaY: 0, panDeltaX: 15, panDeltaY: -15 })
  })

  it('degenerate or non-finite poses contribute no zoom', () => {
    const zero = pinchStep(
      { distance: 0, midpointX: 0, midpointY: 0 },
      { distance: 100, midpointX: 3, midpointY: 4 },
    )
    expect(zero.zoomDeltaY).toBe(0)
    expect(zero.panDeltaX).toBe(3)

    const nan = pinchStep(
      { distance: Number.NaN, midpointX: 0, midpointY: 0 },
      { distance: 100, midpointX: 0, midpointY: 0 },
    )
    expect(nan.zoomDeltaY).toBe(0)
  })
})

describe('Fly mode drag and keyboard camera commands (FL8.5)', () => {
  it('Fly mode left-drag free-looks except when a tool claims the press', () => {
    const fly = { interactionMode: 'fly' as const }
    expect(resolveCameraDrag(input(fly))).toBe('look')
    expect(resolveCameraDrag(input({ ...fly, partHit: false }))).toBe('look')
    expect(
      resolveCameraDrag(input({ ...fly, editorMode: 'paint', toolClaimed: true })),
    ).toBeNull()
    // Middle/right/Alt dedicated camera buttons still keep their meanings.
    expect(resolveCameraDrag(input({ ...fly, button: 1, toolClaimed: true }))).toBe('orbit')
    expect(resolveCameraDrag(input({ ...fly, button: 2 }))).toBe('pan')
    expect(resolveCameraDrag(input({ ...fly, altKey: true }))).toBe('pan')
    expect(resolveCameraDrag(input({ ...fly, dragActive: true }))).toBeNull()
    expect(resolveCameraDrag(input({ ...fly, gizmoDragging: true }))).toBeNull()
    expect(
      resolveCameraDrag(input({ ...fly, pointerType: 'touch' })),
    ).toBe('look')
  })

  function keyInput(
    overrides: Partial<Parameters<typeof resolveCameraKeyCommand>[0]> = {},
  ): Parameters<typeof resolveCameraKeyCommand>[0] {
    return {
      code: 'KeyW',
      key: 'w',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      textFocused: false,
      dialogOpen: false,
      activeDrag: false,
      editing: false,
      editorMode: 'object',
      interactionMode: 'fly',
      ...overrides,
    }
  }

  it('maps local fly keys and bracket speed keys only in explicit Fly mode', () => {
    expect(resolveCameraKeyCommand(keyInput())).toEqual({
      kind: 'move',
      code: 'KeyW',
      forward: 1,
      right: 0,
      up: 0,
    })
    expect(resolveCameraKeyCommand(keyInput({ code: 'KeyS', key: 's' }))).toMatchObject({
      kind: 'move', forward: -1, right: 0, up: 0,
    })
    expect(resolveCameraKeyCommand(keyInput({ code: 'KeyA', key: 'a' }))).toMatchObject({
      kind: 'move', forward: 0, right: -1, up: 0,
    })
    expect(resolveCameraKeyCommand(keyInput({ code: 'KeyD', key: 'd' }))).toMatchObject({
      kind: 'move', forward: 0, right: 1, up: 0,
    })
    expect(resolveCameraKeyCommand(keyInput({ code: 'KeyQ', key: 'q' }))).toMatchObject({
      kind: 'move', forward: 0, right: 0, up: -1,
    })
    expect(resolveCameraKeyCommand(keyInput({ code: 'KeyE', key: 'e' }))).toMatchObject({
      kind: 'move', forward: 0, right: 0, up: 1,
    })
    expect(
      resolveCameraKeyCommand(keyInput({ code: 'BracketRight', key: ']' })),
    ).toEqual({ kind: 'speed', direction: 1 })
    expect(
      resolveCameraKeyCommand(keyInput({ code: 'BracketLeft', key: '[' })),
    ).toEqual({ kind: 'speed', direction: -1 })
    expect(
      resolveCameraKeyCommand(keyInput({ code: 'NumpadAdd', key: '+' })),
    ).toEqual({ kind: 'speed', direction: 1 })
    expect(
      resolveCameraKeyCommand(keyInput({ code: 'NumpadSubtract', key: '-' })),
    ).toEqual({ kind: 'speed', direction: -1 })
    expect(resolveCameraKeyCommand(keyInput({ interactionMode: 'orbit' }))).toBeNull()
    expect(resolveCameraKeyCommand(keyInput({ interactionMode: 'pan' }))).toBeNull()
  })

  it('gates keyboard commands on text focus, active tool, drag/edit/dialog state and modifiers', () => {
    expect(resolveCameraKeyCommand(keyInput({ textFocused: true }))).toBeNull()
    expect(resolveCameraKeyCommand(keyInput({ dialogOpen: true }))).toBeNull()
    expect(resolveCameraKeyCommand(keyInput({ activeDrag: true }))).toBeNull()
    expect(resolveCameraKeyCommand(keyInput({ editing: true }))).toBeNull()
    for (const editorMode of ['shape', 'paint', 'animate'] as const) {
      expect(resolveCameraKeyCommand(keyInput({ editorMode }))).toBeNull()
      expect(
        resolveCameraKeyCommand(keyInput({ code: 'KeyF', key: 'f', editorMode })),
      ).toBeNull()
    }
    // Every modifier conflict leaves the browser/editor shortcut alone.
    for (const modifiers of [
      { metaKey: true },
      { ctrlKey: true },
      { altKey: true },
      { shiftKey: true },
    ]) {
      expect(resolveCameraKeyCommand(keyInput(modifiers))).toBeNull()
      expect(
        resolveCameraKeyCommand(keyInput({ code: 'KeyF', key: 'f', ...modifiers })),
      ).toBeNull()
    }
    expect(
      resolveCameraKeyCommand(keyInput({ code: 'KeyW', key: 'W', shiftKey: true })),
    ).toBeNull()
    expect(
      resolveCameraKeyCommand(keyInput({ code: 'KeyZ', key: 'z' })),
    ).toBeNull()
  })

  it('focuses selection with F in any camera mode and ignores it in text fields', () => {
    expect(
      resolveCameraKeyCommand(keyInput({ code: 'KeyF', key: 'f', interactionMode: 'orbit' })),
    ).toEqual({ kind: 'focus' })
    expect(
      resolveCameraKeyCommand(keyInput({ code: 'KeyF', key: 'f', interactionMode: 'pan' })),
    ).toEqual({ kind: 'focus' })
    expect(
      resolveCameraKeyCommand(keyInput({ code: 'KeyF', key: 'f', textFocused: true })),
    ).toBeNull()
  })

  it('sums held fly axes and normalizes diagonal motion', () => {
    expect(flyMovementFromKeys(['KeyW'])).toEqual({ forward: 1, right: 0, up: 0 })
    expect(flyMovementFromKeys([])).toEqual({ forward: 0, right: 0, up: 0 })
    expect(flyMovementFromKeys(['KeyW', 'KeyS'])).toEqual({
      forward: 0,
      right: 0,
      up: 0,
    })
    const diagonal = flyMovementFromKeys(['KeyW', 'KeyD'])
    expect(Math.hypot(diagonal.forward, diagonal.right, diagonal.up)).toBeCloseTo(1, 9)
    expect(diagonal.forward).toBeCloseTo(Math.SQRT1_2, 9)
    expect(diagonal.right).toBeCloseTo(Math.SQRT1_2, 9)
    const threeAxis = flyMovementFromKeys(['KeyW', 'KeyD', 'KeyE'])
    expect(Math.hypot(threeAxis.forward, threeAxis.right, threeAxis.up)).toBeCloseTo(1, 9)
    expect(threeAxis.up).toBeCloseTo(1 / Math.sqrt(3), 9)
  })
})
