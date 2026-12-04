import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { ViewportCamera } from './cameraControls'

function createRig(): ViewportCamera {
  const rig = new ViewportCamera()
  rig.setViewportSize(1280, 800)
  return rig
}

describe('ViewportCamera', () => {
  it('starts perspective and orbits around a fixed target', () => {
    const rig = createRig()
    const target = rig.target.clone()
    const before = rig.camera.position.clone()

    expect(rig.isOrthographic).toBe(false)
    rig.orbit(40, -20)

    expect(rig.target.distanceTo(target)).toBeCloseTo(0)
    expect(rig.camera.position.distanceTo(before)).toBeGreaterThan(0.1)
  })

  it('zooms perspective without moving the target', () => {
    const rig = createRig()
    const target = rig.target.clone()
    const before = rig.camera.position.distanceTo(rig.target)

    rig.zoom(-120)

    expect(rig.target.distanceTo(target)).toBeCloseTo(0)
    expect(rig.camera.position.distanceTo(rig.target)).toBeLessThan(before)
  })

  it('looks down the document axes with the orthographic camera', () => {
    const rig = createRig()
    const direction = new THREE.Vector3()
    const worldUp = new THREE.Vector3()

    rig.setNamedView('front')
    expect(rig.isOrthographic).toBe(true)
    rig.camera.getWorldDirection(direction)
    expect(direction.x).toBeCloseTo(0)
    expect(direction.y).toBeCloseTo(0)
    expect(direction.z).toBeCloseTo(-1)
    expect(rig.camera.position.z).toBeGreaterThan(0)

    rig.setNamedView('side')
    rig.camera.getWorldDirection(direction)
    expect(direction.x).toBeCloseTo(-1)
    expect(direction.y).toBeCloseTo(0)
    expect(direction.z).toBeCloseTo(0)
    expect(rig.camera.position.x).toBeGreaterThan(0)

    rig.setNamedView('top')
    rig.camera.getWorldDirection(direction)
    expect(direction.x).toBeCloseTo(0)
    expect(direction.y).toBeCloseTo(-1)
    expect(direction.z).toBeCloseTo(0)
    expect(rig.camera.position.y).toBeGreaterThan(0)

    worldUp.set(0, 1, 0).applyQuaternion(rig.camera.quaternion)
    expect(worldUp.x).toBeCloseTo(0)
    expect(worldUp.y).toBeCloseTo(0)
    expect(worldUp.z).toBeCloseTo(-1)
  })

  it('pans the target in the camera screen plane', () => {
    const rig = createRig()
    const before = rig.target.clone()
    rig.pan(30, -12)

    expect(rig.target.distanceTo(before)).toBeGreaterThan(0)
  })

  it('frames a world box and fits it in the orthographic height', () => {
    const rig = createRig()
    rig.setNamedView('front')
    rig.frame(
      new THREE.Box3(
        new THREE.Vector3(-1, -1, -1),
        new THREE.Vector3(1, 1, 1),
      ),
    )

    const height =
      rig.orthographic.top - rig.orthographic.bottom
    expect(rig.target.x).toBeCloseTo(0)
    expect(rig.target.y).toBeCloseTo(0)
    expect(rig.target.z).toBeCloseTo(0)
    expect(height).toBeGreaterThan(Math.sqrt(12))
    expect(height).toBeLessThan(Math.sqrt(12) * 2)
  })

  it('zooms the orthographic frustum on wheel input', () => {
    const rig = createRig()
    rig.setNamedView('front')
    const before = rig.orthographic.top - rig.orthographic.bottom

    rig.zoom(-120)

    const after = rig.orthographic.top - rig.orthographic.bottom
    expect(after).toBeLessThan(before)
  })
})
