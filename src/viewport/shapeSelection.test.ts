import { describe, expect, it } from 'vitest'
import {
  canHoverShapeFace,
  selectedCornersMovable,
  SHAPE_FACE_ACTIONS,
  shapeOverlayVisibility,
} from './shapeSelection'

describe('shape overlay visibility', () => {
  it('starts Faces with direct surface targets and the whole-face pull', () => {
    expect(shapeOverlayVisibility(false)).toEqual({
      faceMarkers: false,
      cornerTargets: false,
      cornerHandles: false,
      faceHover: true,
      facePull: true,
    })
  })

  it('reveals the existing point controls in Edit Points', () => {
    expect(shapeOverlayVisibility(true)).toEqual({
      faceMarkers: false,
      cornerTargets: true,
      cornerHandles: true,
      faceHover: false,
      facePull: false,
    })
  })
})

describe('face sizing actions', () => {
  it('names the visible sizing steps and keeps their existing factors', () => {
    expect(SHAPE_FACE_ACTIONS).toEqual([
      { id: 'shrink', label: 'Shrink Face', factor: 0.85 },
      { id: 'grow', label: 'Grow Face', factor: 1.18 },
    ])
  })
})

describe('shape hover gating', () => {
  it('tracks hover only in Faces while no drag is active', () => {
    expect(
      canHoverShapeFace({
        shapeMode: true,
        pointEditing: false,
        dragging: false,
      }),
    ).toBe(true)
    expect(
      canHoverShapeFace({
        shapeMode: true,
        pointEditing: true,
        dragging: false,
      }),
    ).toBe(false)
    expect(
      canHoverShapeFace({
        shapeMode: true,
        pointEditing: false,
        dragging: true,
      }),
    ).toBe(false)
    expect(
      canHoverShapeFace({
        shapeMode: false,
        pointEditing: false,
        dragging: false,
      }),
    ).toBe(false)
  })
})

describe('selected corner movability', () => {
  it('keeps handles while every selected corner is visible', () => {
    expect(selectedCornersMovable([], new Set())).toBe(true)
    expect(selectedCornersMovable(['a', 'b'], new Set(['c']))).toBe(true)
  })

  it('disables handles when any selected corner is occluded', () => {
    expect(selectedCornersMovable(['a', 'b'], new Set(['b']))).toBe(false)
  })
})
