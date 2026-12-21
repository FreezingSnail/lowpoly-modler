import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { previewTwoBoneTarget, solveTwoBoneTarget } from './twoBoneSolver'

const v = (x: number, y: number, z = 0) => ({ x, y, z })
const identity = new THREE.Matrix4().toArray()
const input = (overrides: Partial<Parameters<typeof solveTwoBoneTarget>[0]> = {}) => ({ root: v(0, 0), joint: v(1, 0), tip: v(2, 0), target: v(1, 1), pole: v(0, 1), parentWorld: identity, ...overrides })

describe('pure two-bone target preview', () => {
  it('reaches a supported target while preserving both segment lengths and inputs', () => {
    const source = input()
    const before = structuredClone(source)
    const result = previewTwoBoneTarget(source)
    expect(result.status).toBe('reachable')
    expect(result.achieved.x).toBeCloseTo(1, 8)
    expect(result.achieved.y).toBeCloseTo(1, 8)
    expect(result.error).toBeLessThan(1e-8)
    expect(result.lengths).toEqual([1, 1])
    expect(source).toEqual(before)
  })
  it('handles translated, rotated and uniformly scaled parents in world space', () => {
    const parent = new THREE.Matrix4().compose(new THREE.Vector3(5, -2, 1), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 0.7), new THREE.Vector3(2, 2, 2))
    const result = solveTwoBoneTarget(input({ root: v(5, -2, 1), joint: v(6, -2, 1), tip: v(7, -2, 1), target: v(6, -1, 1), pole: v(5, -1, 1), parentWorld: parent.toArray() }))
    expect(result.status).toBe('reachable')
    expect(result.error).toBeLessThan(1e-8)
  })
  it('reports zero length, singular and sheared parent cases without NaN', () => {
    const cases = [
      solveTwoBoneTarget(input({ joint: v(0, 0) })),
      solveTwoBoneTarget(input({ parentWorld: new THREE.Matrix4().makeScale(0, 1, 1).toArray() })),
      solveTwoBoneTarget(input({ parentWorld: new THREE.Matrix4().makeShear(1, 0, 0, 0, 0, 0).toArray() })),
    ]
    expect(cases.map((r) => r.status)).toEqual(['zero-length', 'singular-transform', 'unsupported-shear'])
    expect(cases.every((r) => [r.error, ...Object.values(r.achieved), ...Object.values(r.rootRotation), ...Object.values(r.jointRotation)].every(Number.isFinite))).toBe(true)
  })
  it('clamps unreachable goals without stretching and keeps the bend on the requested pole side', () => {
    const result = solveTwoBoneTarget(input({ target: v(9, 0), pole: v(0, 2) }))
    expect(result.status).toBe('unreachable')
    expect(result.error).toBeGreaterThan(0)
    expect(Math.hypot(result.achieved.x, result.achieved.y)).toBeCloseTo(2, 6)
    const bend = solveTwoBoneTarget(input({ pole: v(0, -1) }))
    expect(bend.status).toBe('reachable')
    expect(bend.achieved.y).toBeGreaterThan(0)
  })
})

it('recomposes the actual new local rotations under rotated, nonuniform ancestors', () => {
  const matrix = new THREE.Matrix4().makeRotationZ(0.52).scale(new THREE.Vector3(2, 1, 3)).setPosition(3, 1, 4)
  const world = (x: number, y: number) => new THREE.Vector3(x, y, 0).applyMatrix4(matrix)
  const target = world(1, 1)
  const result = solveTwoBoneTarget(input({
    root: world(0, 0), joint: world(1, 0), tip: world(2, 0), target, pole: world(0, 1), parentWorld: matrix.toArray(),
  }))
  const q = (r: typeof result.rootRotation) => new THREE.Quaternion(r.x, r.y, r.z, r.w)
  const actual = new THREE.Vector3(1, 0, 0).applyQuaternion(q(result.jointRotation))
    .add(new THREE.Vector3(1, 0, 0)).applyQuaternion(q(result.rootRotation)).applyMatrix4(matrix)
  expect(actual.distanceTo(target)).toBeLessThan(1e-8)
  expect(solveTwoBoneTarget(input({ target: v(2, 0) })).status).toBe('reachable')
  expect(solveTwoBoneTarget(input({ target: v(1, 0), pole: v(2, 0) })).status).toBe('ambiguous-pole')
  expect(solveTwoBoneTarget(input({ target: v(1, 0), pole: v(2, 0), previousBend: v(0, 1) })).status).toBe('reachable')
})
