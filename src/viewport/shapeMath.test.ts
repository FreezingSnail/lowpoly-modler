import { describe, expect, it } from 'vitest'
import {
  axisDragAmount,
  faceNormal,
  normalizedScreenDirection,
  pointCentroid,
  PULL_FACE_FACING_HINT,
  PULL_FACE_HINT,
  PULL_FACE_LABEL,
  pullDragDistance,
  pullHandlePlacement,
  screenDirectionAngle,
} from './shapeMath'

describe('faceNormal', () => {
  it('returns the outward unit normal of a counter-clockwise loop', () => {
    const normal = faceNormal([
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 1 },
      { x: 1, y: 0, z: 1 },
      { x: 1, y: 0, z: 0 },
    ])

    expect(normal).not.toBeNull()
    expect(normal!.x).toBeCloseTo(0, 12)
    expect(normal!.y).toBeCloseTo(1, 12)
    expect(normal!.z).toBeCloseTo(0, 12)
  })

  it('returns null for fewer than three corners or a degenerate loop', () => {
    expect(faceNormal([])).toBeNull()
    expect(
      faceNormal([
        { x: 0, y: 0, z: 0 },
        { x: 1, y: 0, z: 0 },
        { x: 2, y: 0, z: 0 },
      ]),
    ).toBeNull()
  })
})

describe('pointCentroid', () => {
  it('averages positions and uses the origin for an empty loop', () => {
    expect(
      pointCentroid([
        { x: -1, y: 2, z: 0 },
        { x: 1, y: 4, z: 6 },
      ]),
    ).toEqual({ x: 0, y: 3, z: 3 })
    expect(pointCentroid([])).toEqual({ x: 0, y: 0, z: 0 })
  })
})

describe('axis drag mapping', () => {
  it('projects pointer movement onto the axis and snaps to the step', () => {
    expect(
      axisDragAmount(50, 0, { x: 1, y: 0 }, 100, null),
    ).toBeCloseTo(0.5, 12)
    expect(
      axisDragAmount(37, 0, { x: 1, y: 0 }, 100, 0.25),
    ).toBeCloseTo(0.25, 12)
    expect(
      axisDragAmount(-50, 0, { x: 1, y: 0 }, 100, 0.25),
    ).toBeCloseTo(-0.5, 12)
  })

  it('normalizes a projected direction and falls back when degenerate', () => {
    expect(normalizedScreenDirection({ x: 3, y: 4 })).toEqual({
      x: 0.6,
      y: 0.8,
    })
    expect(normalizedScreenDirection({ x: 0, y: 0 })).toEqual({
      x: 0,
      y: -1,
    })
  })
})

describe('pull handle placement', () => {
  it('aligns the large labelled arrow with the outward face direction', () => {
    const placement = pullHandlePlacement({ x: 0, y: -120 }, 120)

    expect(placement.facingCamera).toBe(false)
    expect(placement.direction).toEqual({ x: 0, y: -1 })
    expect(placement.arrowAngleDeg).toBeCloseTo(-90, 12)
    expect(placement.pixelsPerUnit).toBe(120)
    expect(placement.label).toBe(PULL_FACE_LABEL)
    expect(placement.hint).toBe(PULL_FACE_HINT)
  })

  it('uses an upward handle and explicit hint when the normal faces the camera', () => {
    const placement = pullHandlePlacement({ x: 2, y: -3 }, 3.6)

    expect(placement.facingCamera).toBe(true)
    expect(placement.direction).toEqual({ x: 0, y: -1 })
    expect(placement.arrowAngleDeg).toBeCloseTo(-90, 12)
    expect(placement.pixelsPerUnit).toBeGreaterThan(3.6)
    expect(placement.hint).toBe(PULL_FACE_FACING_HINT)
  })

  it('computes CSS-space angles with +Y pointing down', () => {
    expect(screenDirectionAngle({ x: 1, y: 0 })).toBeCloseTo(0, 12)
    expect(screenDirectionAngle({ x: 0, y: 1 })).toBeCloseTo(90, 12)
    expect(screenDirectionAngle({ x: -1, y: 0 })).toBeCloseTo(180, 12)
  })
})

describe('pullDragDistance', () => {
  it('returns zero for backward drags and enforces the minimum positive pull', () => {
    expect(
      pullDragDistance(-20, 0, { x: 1, y: 0 }, 100, null),
    ).toBe(0)
    expect(
      pullDragDistance(0.01, 0, { x: 1, y: 0 }, 100, null),
    ).toBeCloseTo(0.001, 12)
    expect(
      pullDragDistance(60, 0, { x: 1, y: 0 }, 100, 0.25),
    ).toBeCloseTo(0.5, 12)
  })
})
