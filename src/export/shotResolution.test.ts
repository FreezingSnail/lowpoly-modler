/**
 * 3.30 (F-I3-2): clip-plane derivation for subject-relative camera rigs.
 *
 * Covers the full-scene-bounds near-plane overestimate fix in
 * `deriveSceneClipRange`, explicit saved-camera near/far preservation,
 * perspective/orthographic parity, and legacy outside-bounds behavior.
 */
import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import {
  SUBJECT_RELATIVE_NEAR_DISTANCE_FRACTION,
  deriveSceneClipRange,
  normalizeFixedCameraPose,
  resolveNamedCameraPose,
  resolveShotCameraPose,
} from './shotResolution'

const SCENE_BOUNDS = new THREE.Box3(
  new THREE.Vector3(-62, 2, -205),
  new THREE.Vector3(64, 56, 199),
)

function cornerDepths(
  position: { x: number; y: number; z: number },
  target: { x: number; y: number; z: number },
  bounds: THREE.Box3,
): number[] {
  const from = new THREE.Vector3(position.x, position.y, position.z)
  const forward = new THREE.Vector3(target.x, target.y, target.z)
    .sub(from).normalize()
  const depths: number[] = []
  for (const x of [bounds.min.x, bounds.max.x]) {
    for (const y of [bounds.min.y, bounds.max.y]) {
      for (const z of [bounds.min.z, bounds.max.z]) {
        depths.push(new THREE.Vector3(x, y, z).sub(from).dot(forward))
      }
    }
  }
  return depths
}

describe('deriveSceneClipRange (3.30)', () => {
  it('preserves exact legacy near/far when all bounds corners are in front', () => {
    const position = { x: 85, y: 55, z: 285 }
    const target = { x: 0, y: 28, z: 40 }
    const depths = cornerDepths(position, target, SCENE_BOUNDS)
    expect(depths.every((depth) => depth > 0)).toBe(true)
    const range = deriveSceneClipRange(position, target, SCENE_BOUNDS)
    expect(range.near).toBe(Math.min(...depths) / 2)
    expect(range.far).toBe(Math.max(...depths) * 2)
    expect(range.distance).toBe(
      new THREE.Vector3(85, 55, 285).distanceTo(new THREE.Vector3(0, 28, 40)),
    )
    expect(range.near).toBeLessThan(range.far)
  })

  it('caps near to the aim distance when coarse bounds straddle a subject-relative rig', () => {
    // Pullback rig from the I2/I3 fixtures: inside the full scene bounds,
    // closest positive box corner is ~300 m while the subject is 19.39 m away.
    const position = { x: -3, y: 38, z: 142 }
    const target = { x: 1.2, y: 30.2, z: 123.1 }
    const depths = cornerDepths(position, target, SCENE_BOUNDS)
    expect(depths.some((depth) => depth <= 0)).toBe(true)
    const range = deriveSceneClipRange(position, target, SCENE_BOUNDS)
    expect(range.near).toBeCloseTo(
      range.distance * SUBJECT_RELATIVE_NEAR_DISTANCE_FRACTION, 12,
    )
    expect(range.near).toBeLessThan(range.distance)
    expect(range.far).toBe(Math.max(...depths) * 2)
    expect(range.far).toBeGreaterThan(range.distance)
    // Subject vertices placed around the aim point remain inside [near, far].
    const subjectDepth = range.distance - 3
    expect(subjectDepth).toBeGreaterThan(range.near)
    expect(subjectDepth + 6).toBeLessThan(range.far)
  })

  it('takes the smaller of aim-distance cap and closest corner when straddling', () => {
    // Camera just inside a far corner of the bounds looking diagonally across
    // the scene: the closest positive box corner is closer than 2% of the aim
    // distance, so the legacy half-corner depth stays the safe near bound.
    const position = { x: 63.9, y: 55.9, z: 198.9 }
    const target = { x: -62, y: 2, z: -205 }
    const depths = cornerDepths(position, target, SCENE_BOUNDS)
    const range = deriveSceneClipRange(position, target, SCENE_BOUNDS)
    expect(depths.some((depth) => depth <= 0)).toBe(true)
    expect(range.near).toBe(Math.min(...depths.filter((d) => d > 0)) / 2)
    expect(range.near).toBeLessThan(
      range.distance * SUBJECT_RELATIVE_NEAR_DISTANCE_FRACTION,
    )
    expect(range.far).toBe(Math.max(...depths) * 2)
  })

  it('rejects degenerate poses and bounds facing away from the camera', () => {
    const target = { x: 0, y: 28, z: 40 }
    expect(() => deriveSceneClipRange(target, target, SCENE_BOUNDS))
      .toThrow(RangeError)
    expect(() => deriveSceneClipRange(
      { x: 0, y: 28, z: 300 }, { x: 0, y: 28, z: 400 }, SCENE_BOUNDS,
    )).toThrow(/no corner is in front/)
  })

  it('resolves identical near/far for perspective and orthographic lenses', () => {
    const position = { x: -3, y: 38, z: 142 }
    const target = { x: 1.2, y: 30.2, z: 123.1 }
    const expected = deriveSceneClipRange(position, target, SCENE_BOUNDS)
    const perspective = resolveShotCameraPose({
      position, target, projection: 'perspective', fovDegrees: 42,
    }, { width: 256, height: 256, clipBounds: SCENE_BOUNDS })
    const orthographic = resolveShotCameraPose({
      position, target, projection: 'orthographic', orthoHeight: 20,
    }, { width: 256, height: 256, clipBounds: SCENE_BOUNDS })
    expect(perspective.near).toBe(expected.near)
    expect(perspective.far).toBe(expected.far)
    expect(orthographic.near).toBe(expected.near)
    expect(orthographic.far).toBe(expected.far)
    const fixed = normalizeFixedCameraPose(
      { position, target, aspect: 1 }, 256, 256, SCENE_BOUNDS, 'Fixed camera',
    )
    expect(fixed.near).toBe(expected.near)
    expect(fixed.far).toBe(expected.far)
  })

  it('honors explicit saved-camera near/far metadata verbatim', () => {
    const pose = resolveNamedCameraPose({
      id: 'shot-close', name: 'Close',
      position: { x: 0, y: 10, z: 30 },
      target: { x: 0, y: 10, z: 0 },
      near: 0.25, far: 120,
    })
    const resolved = resolveShotCameraPose(pose, {
      width: 256, height: 256, clipBounds: SCENE_BOUNDS,
    })
    expect(resolved.near).toBe(0.25)
    expect(resolved.far).toBe(120)
    expect(resolved.camera.near).toBe(0.25)
    expect(resolved.camera.far).toBe(120)
  })
})
