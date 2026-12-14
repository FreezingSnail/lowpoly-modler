import { describe, expect, it } from 'vitest'
import {
  pinchStep,
  resolveCameraDrag,
  selectDragConvertsToOrbit,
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
