import { describe, expect, it } from 'vitest'
import { previewPointConstraint } from './pointConstraint'

describe('attached point constraints', () => {
  it('reaches the same point goal for any attached offset and aligns an optional axis', () => {
    const result = previewPointConstraint({ origin: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, localPoint: { x: 1, y: 0, z: 0 }, localAxis: { x: 1, y: 0, z: 0 }, desiredWorldDirection: { x: 0, y: 1, z: 0 }, worldTarget: { x: 2, y: 3, z: 0 } })
    expect(result.status).toBe('reachable')
    expect(result.achievedPoint.x).toBeCloseTo(2)
    expect(result.achievedPoint.y).toBeCloseTo(3)
    expect(result.position.x).toBeCloseTo(2)
    expect(result.position.y).toBeCloseTo(2)
    expect(result.pointError).toBeLessThan(1e-9)
    expect(result.angleErrorDegrees).toBeLessThan(1e-6)
  })
  it('rejects incomplete or zero directions without producing NaN', () => {
    const result = previewPointConstraint({ origin: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, localPoint: { x: 0, y: 0, z: 0 }, localAxis: { x: 0, y: 0, z: 0 }, worldTarget: { x: 1, y: 0, z: 0 } })
    expect(result.status).toBe('invalid-direction')
    expect(Number.isNaN(result.pointError)).toBe(false)
  })
})
