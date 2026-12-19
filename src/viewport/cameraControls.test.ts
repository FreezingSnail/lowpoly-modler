import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  ViewportCamera,
  flyStepDistance,
} from './cameraControls'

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

  it('reports the scene heading and tilt used by turntable capture', () => {
    const rig = createRig()

    rig.setNamedView('front')
    expect(rig.captureHeadingDegrees).toBeCloseTo(0)
    expect(rig.captureTiltDegrees).toBeCloseTo(0)

    rig.setNamedView('side')
    expect(rig.captureHeadingDegrees).toBeCloseTo(-90)
    expect(rig.captureTiltDegrees).toBeCloseTo(0)

    rig.setNamedView('top')
    expect(rig.captureHeadingDegrees).toBeCloseTo(0)
    expect(rig.captureTiltDegrees).toBeCloseTo(-90)
  })

  it('restores the saved perspective pose after named views', () => {    const rig = createRig()
    rig.orbit(35, -18)
    rig.pan(24, -10)
    rig.zoom(-80)

    const savedPosition = rig.perspective.position.clone()
    const savedTarget = rig.target.clone()
    expect(rig.view).toBe('perspective')

    rig.setNamedView('front')
    rig.setNamedView('side')
    rig.setNamedView('top')
    rig.setPerspective()

    expect(rig.isOrthographic).toBe(false)
    expect(rig.view).toBe('perspective')
    expect(rig.camera).toBe(rig.perspective)
    expect(rig.perspective.position.distanceTo(savedPosition)).toBeCloseTo(0)
    expect(rig.target.distanceTo(savedTarget)).toBeCloseTo(0)
  })

  it('does not overwrite the saved perspective pose while switching named views', () => {
    const rig = createRig()
    rig.orbit(28, 12)
    const savedPosition = rig.perspective.position.clone()

    rig.setNamedView('front')
    rig.setNamedView('top')
    rig.setNamedView('side')
    rig.setPerspective()

    expect(rig.perspective.position.distanceTo(savedPosition)).toBeCloseTo(0)
  })

  it('indicates the active named view and clears it when orbiting away', () => {
    const rig = createRig()

    rig.setNamedView('front')
    expect(rig.view).toBe('front')
    rig.pan(20, 8)
    rig.zoom(-40)
    expect(rig.view).toBe('front')

    rig.orbit(24, 0)
    expect(rig.view).toBeNull()
    expect(rig.isOrthographic).toBe(true)
  })

  it('starts in the perspective 3D view', () => {
    const rig = createRig()
    rig.orbit(12, 4)

    expect(rig.view).toBe('perspective')
    expect(rig.isOrthographic).toBe(false)
  })

  it('keeps the current 3D orbit when 3D is already active', () => {
    const rig = createRig()
    rig.setNamedView('front')
    rig.setPerspective()
    rig.orbit(40, 16)
    const currentPosition = rig.perspective.position.clone()

    rig.setPerspective()

    expect(rig.perspective.position.distanceTo(currentPosition)).toBeCloseTo(0)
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

  it('keeps depth precision when a large box is framed far away', () => {
    // lowpoly-modler-035: framing a 40x40x0.1 ground puts the camera ~92
    // units out. With the old fixed 0.01..1000 range, a plane 0.06 below
    // the y=0 grid separates by ~0.5 of a 24-bit depth LSB and z-fights.
    const rig = createRig()
    rig.frame(
      new THREE.Box3(
        new THREE.Vector3(-20, -0.16, -20),
        new THREE.Vector3(20, -0.06, 20),
      ),
    )

    const distance = rig.perspective.position.distanceTo(rig.target)
    expect(distance).toBeGreaterThan(90)
    expect(rig.perspective.far / rig.perspective.near).toBeLessThan(3000)
    // The near plane stays well inside the focus point and inside the
    // nearest framed corner, and far still covers the farthest corner.
    expect(rig.perspective.near).toBeLessThan(distance / 10)
    const gridPoint = new THREE.Vector3(19, 0, -19).project(rig.perspective)
    const planePoint = new THREE.Vector3(19, -0.06, -19).project(rig.perspective)
    const separationLsb = Math.abs(gridPoint.z - planePoint.z) * 0.5 * 2 ** 24
    expect(separationLsb).toBeGreaterThan(10)
  })

  it('keeps the old near/far floors at close zoom', () => {
    const rig = createRig()
    rig.zoom(-100000)

    expect(rig.perspective.position.distanceTo(rig.target)).toBeCloseTo(0.2)
    expect(rig.perspective.near).toBeCloseTo(0.01)
    expect(rig.perspective.far).toBeGreaterThanOrEqual(1000)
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

describe('ViewportCamera large-scene fit, wheel and clipping (4yi.1)', () => {
  const WIDE = new THREE.Box3(
    new THREE.Vector3(-5000, -5, -5),
    new THREE.Vector3(5000, 5, 5),
  )

  function cornersFit(rig: ViewportCamera, box: THREE.Box3): void {
    const corners = [
      new THREE.Vector3(box.min.x, box.min.y, box.min.z),
      new THREE.Vector3(box.min.x, box.min.y, box.max.z),
      new THREE.Vector3(box.min.x, box.max.y, box.min.z),
      new THREE.Vector3(box.min.x, box.max.y, box.max.z),
      new THREE.Vector3(box.max.x, box.min.y, box.min.z),
      new THREE.Vector3(box.max.x, box.min.y, box.max.z),
      new THREE.Vector3(box.max.x, box.max.y, box.min.z),
      new THREE.Vector3(box.max.x, box.max.y, box.max.z),
    ]
    const direction = new THREE.Vector3()
    rig.camera.getWorldDirection(direction)
    const camera = rig.camera as THREE.PerspectiveCamera | THREE.OrthographicCamera
    for (const corner of corners) {
      const depth = corner.clone().sub(camera.position).dot(direction)
      expect(depth).toBeGreaterThan(camera.near)
      expect(depth).toBeLessThan(camera.far)
      const projected = corner.clone().project(camera)
      expect(Math.abs(projected.x)).toBeLessThanOrEqual(1)
      expect(Math.abs(projected.y)).toBeLessThanOrEqual(1)
      expect(projected.z).toBeGreaterThanOrEqual(-1)
      expect(projected.z).toBeLessThanOrEqual(1)
    }
  }

  it('fits a 10,000-unit-wide scene in perspective at landscape and portrait', () => {
    for (const [width, height] of [[1280, 800], [320, 800]] as const) {
      const rig = new ViewportCamera()
      rig.setViewportSize(width, height)
      rig.frame(WIDE.clone())
      cornersFit(rig, WIDE)
    }
  })

  it('fits the wide scene in Front, Side and Top at landscape and portrait', () => {
    for (const view of ['front', 'side', 'top'] as const) {
      for (const [width, height] of [[1280, 800], [320, 800]] as const) {
        const rig = new ViewportCamera()
        rig.setViewportSize(width, height)
        rig.setNamedView(view)
        rig.frame(WIDE.clone())
        cornersFit(rig, WIDE)
      }
    }
  })

  it('after fitting, outward wheel steps increase scale monotonically to at least 2x, inward reverses', () => {
    const rig = createRig()
    rig.frame(WIDE.clone())
    const fitted = rig.perspective.position.distanceTo(rig.target)
    expect(fitted).toBeGreaterThan(200)
    let previous = fitted
    for (let step = 0; step < 12; step += 1) {
      rig.zoom(120)
      const current = rig.perspective.position.distanceTo(rig.target)
      expect(current).toBeGreaterThanOrEqual(previous)
      previous = current
    }
    expect(previous).toBeGreaterThanOrEqual(fitted * 2)
    // Saturated at the adaptive ceiling: further outward steps hold.
    rig.zoom(120)
    expect(rig.perspective.position.distanceTo(rig.target)).toBeCloseTo(previous)
    rig.zoom(-120)
    expect(rig.perspective.position.distanceTo(rig.target)).toBeLessThan(previous)

    const ortho = createRig()
    ortho.setNamedView('front')
    ortho.frame(WIDE.clone())
    const fittedOrtho = ortho.orthographic.top
    let previousOrtho = fittedOrtho
    for (let step = 0; step < 12; step += 1) {
      ortho.zoom(120)
      const current = ortho.orthographic.top
      expect(current).toBeGreaterThanOrEqual(previousOrtho)
      previousOrtho = current
    }
    expect(previousOrtho).toBeGreaterThanOrEqual(fittedOrtho * 2)
  })

  it('fits translated, shallow and deep boxes; invalid wheel input leaves scale intact', () => {
    const translated = new THREE.Box3(
      new THREE.Vector3(45000, -5, -5),
      new THREE.Vector3(55000, 5, 5),
    )
    const shallow = new THREE.Box3(
      new THREE.Vector3(-5000, -0.5, -0.5),
      new THREE.Vector3(5000, 0.5, 0.5),
    )
    const deep = new THREE.Box3(
      new THREE.Vector3(-5, -5, -5000),
      new THREE.Vector3(5, 5, 5000),
    )
    for (const box of [translated, shallow, deep]) {
      const rig = new ViewportCamera()
      rig.setViewportSize(320, 800)
      rig.frame(box.clone())
      cornersFit(rig, box)
    }

    const rig = createRig()
    const before = rig.perspective.position.distanceTo(rig.target)
    rig.zoom(Number.NaN)
    rig.zoom(Number.POSITIVE_INFINITY)
    expect(rig.perspective.position.distanceTo(rig.target)).toBeCloseTo(before)
    // Extreme finite deltas saturate in log space at the legacy ceiling
    // when no scene bounds were ever published.
    rig.zoom(1e9)
    expect(rig.perspective.position.distanceTo(rig.target)).toBeLessThanOrEqual(200)
    expect(Number.isFinite(rig.perspective.position.distanceTo(rig.target))).toBe(true)
  })

  it('published scene bounds raise the ceiling; clearing them never shrinks below the active scale', () => {
    const rig = createRig()
    rig.setSceneBounds(WIDE.clone())
    rig.frame(WIDE.clone())
    const fitted = rig.perspective.position.distanceTo(rig.target)
    rig.zoom(240)
    const zoomed = rig.perspective.position.distanceTo(rig.target)
    expect(zoomed).toBeGreaterThan(fitted)
    rig.setSceneBounds(null)
    rig.zoom(120)
    expect(rig.perspective.position.distanceTo(rig.target)).toBeGreaterThan(zoomed)
  })

  it('camera state round-trips fov and orthographic projection (R05)', () => {
    const rig = createRig()
    rig.setCameraState({
      position: { x: 6, y: 4, z: 8 },
      target: { x: 0, y: 0.5, z: 0 },
      fovDegrees: 60,
    })
    const captured = rig.getCameraState()
    expect(captured).toMatchObject({
      position: { x: 6, y: 4, z: 8 },
      target: { x: 0, y: 0.5, z: 0 },
      fovDegrees: 60,
      projection: 'perspective',
    })
    expect(rig.perspective.fov).toBe(60)

    rig.setNamedView('front')
    const orthoState = rig.getCameraState()
    expect(orthoState.projection).toBe('orthographic')
    expect(orthoState.orthoHeight).toBeCloseTo(7, 9)

    const restored = createRig()
    restored.setCameraState(orthoState)
    expect(restored.isOrthographic).toBe(true)
    expect(restored.orthographic.top).toBeCloseTo(3.5, 9)

    // Perspective -> orthographic restore remembers the perspective pose,
    // so setPerspective returns to it instead of a stale default (R05).
    const switching = createRig()
    switching.setCameraState({
      position: { x: 6, y: 4, z: 8 },
      target: { x: 0, y: 0.5, z: 0 },
      fovDegrees: 60,
    })
    switching.setCameraState(orthoState)
    expect(switching.isOrthographic).toBe(true)
    switching.setPerspective()
    const back = switching.getCameraState()
    expect(back.projection).toBe('perspective')
    expect(back.position.x).toBeCloseTo(6, 6)
    expect(back.position.y).toBeCloseTo(4, 6)
    expect(back.position.z).toBeCloseTo(8, 6)
    expect(back.target).toEqual({ x: 0, y: 0.5, z: 0 })
  })

  it('non-finite camera state leaves the rig untouched', () => {
    const rig = createRig()
    const position = rig.perspective.position.clone()
    const targetBefore = rig.target.clone()
    rig.setCameraState({
      position: { x: Number.NaN, y: 0, z: 0 },
      target: { x: 0, y: 0, z: 0 },
    })
    expect(rig.perspective.position.distanceTo(position)).toBeCloseTo(0)
    expect(rig.target.distanceTo(targetBefore)).toBeCloseTo(0)
  })
})

describe('ViewportCamera up and roll preservation (FL8.4)', () => {
  it('returns the effective up vector and rolls to a recalled up basis', () => {
    const rig = createRig()
    rig.setCameraState({
      position: { x: 0, y: 0, z: 10 },
      target: { x: 0, y: 0, z: 0 },
    })
    const unrolled = rig.getCameraState()
    expect(unrolled.up!.x).toBeCloseTo(0, 9)
    expect(unrolled.up!.y).toBeCloseTo(1, 9)
    expect(unrolled.up!.z).toBeCloseTo(0, 9)

    const rolledUp = {
      x: Math.sin(Math.PI / 6),
      y: Math.cos(Math.PI / 6),
      z: 0,
    }
    rig.setCameraState({
      position: { x: 0, y: 0, z: 10 },
      target: { x: 0, y: 0, z: 0 },
      up: rolledUp,
    })
    const captured = rig.getCameraState()
    expect(captured.up!.x).toBeCloseTo(rolledUp.x, 9)
    expect(captured.up!.y).toBeCloseTo(rolledUp.y, 9)
    expect(captured.up!.z).toBeCloseTo(rolledUp.z, 9)
    const shot = rig.getShotCameraState()
    expect(shot.up!.x).toBeCloseTo(rolledUp.x, 9)
    expect(shot.up!.y).toBeCloseTo(rolledUp.y, 9)
    expect(shot.up!.z).toBeCloseTo(rolledUp.z, 9)

    // Recall into a fresh rig preserves the rolled orientation both ways.
    const recalled = createRig()
    recalled.setCameraState(captured)
    const recalledUp = recalled.getCameraState().up!
    expect(recalledUp.x).toBeCloseTo(rolledUp.x, 9)
    expect(recalledUp.y).toBeCloseTo(rolledUp.y, 9)
    expect(recalledUp.z).toBeCloseTo(rolledUp.z, 9)

    // A later unrolled pose clears the roll.
    recalled.setCameraState({
      position: { x: 0, y: 0, z: 10 },
      target: { x: 0, y: 0, z: 0 },
    })
    expect(recalled.getCameraState().up!.y).toBeCloseTo(1, 9)
    expect(recalled.getCameraState().up!.x).toBeCloseTo(0, 9)
  })

  it('preserves roll through orthographic recall and reports effective axial up', () => {
    const rig = createRig()
    rig.setNamedView('top')
    const top = rig.getCameraState()
    expect(top.projection).toBe('orthographic')
    expect(top.up!.x).toBeCloseTo(0, 9)
    expect(top.up!.y).toBeCloseTo(0, 9)
    expect(top.up!.z).toBeCloseTo(-1, 9)

    const rolledOrtho = createRig()
    const rolledUp = { x: 0.5, y: Math.sqrt(0.75), z: 0 }
    // Looking down +Z from z=10 toward origin with a rolled up basis.
    rolledOrtho.setCameraState({
      position: { x: 0, y: 0, z: 10 },
      target: { x: 0, y: 0, z: 0 },
      up: rolledUp,
      projection: 'orthographic',
      orthoHeight: 4,
    })
    expect(rolledOrtho.isOrthographic).toBe(true)
    expect(rolledOrtho.getCameraState().up!.x).toBeCloseTo(rolledUp.x, 9)
    expect(rolledOrtho.getCameraState().up!.y).toBeCloseTo(rolledUp.y, 9)
    expect(rolledOrtho.getCameraState().up!.z).toBeCloseTo(0, 9)
  })

  it('ignores degenerate or parallel up hints when recalling a pose', () => {
    const rig = createRig()
    rig.setCameraState({
      position: { x: 0, y: 0, z: 10 },
      target: { x: 0, y: 0, z: 0 },
      up: { x: 0, y: 0, z: 1 },
    })
    expect(rig.getCameraState().up!.y).toBeCloseTo(1, 9)
    rig.setCameraState({
      position: { x: 0, y: 0, z: 10 },
      target: { x: 0, y: 0, z: 0 },
      up: { x: 0, y: 0, z: 0 },
    })
    expect(rig.getCameraState().up!.y).toBeCloseTo(1, 9)
  })
})

describe('ViewportCamera free look, fly movement and picked pivots (FL8.5)', () => {
  it('free look keeps the eye fixed and clamps at the poles without a singularity', () => {
    const rig = createRig()
    rig.orbit(35, -18)
    rig.pan(40, -15)
    const eye = rig.perspective.position.clone()
    const oldTarget = rig.target.clone()
    const distance = eye.distanceTo(oldTarget)
    const oldDirection = new THREE.Vector3()
    rig.perspective.getWorldDirection(oldDirection)

    rig.look(90, -40)
    expect(rig.perspective.position.distanceTo(eye)).toBeCloseTo(0, 9)
    expect(rig.target.distanceTo(oldTarget)).toBeGreaterThan(0.1)
    expect(rig.perspective.position.distanceTo(rig.target)).toBeCloseTo(
      distance,
      9,
    )
    const newDirection = new THREE.Vector3()
    rig.perspective.getWorldDirection(newDirection)
    expect(newDirection.distanceTo(oldDirection)).toBeGreaterThan(0.1)
    expect(
      newDirection.dot(
        rig.target.clone().sub(rig.perspective.position).normalize(),
      ),
    ).toBeCloseTo(1, 9)

    // Extreme vertical look clamps just inside both poles; the eye stays fixed
    // and every derived pose remains finite.
    for (const deltaY of [1e6, -1e6]) {
      rig.look(0, deltaY)
      expect(rig.perspective.position.distanceTo(eye)).toBeCloseTo(0, 6)
      const direction = new THREE.Vector3()
      rig.perspective.getWorldDirection(direction)
      expect(Math.abs(direction.y)).toBeGreaterThan(0.999)
      expect([direction.x, direction.y, direction.z].every(Number.isFinite)).toBe(true)
      expect(
        [rig.target.x, rig.target.y, rig.target.z].every(Number.isFinite),
      ).toBe(true)
    }
    rig.orbit(0, 1e6)
    expect([rig.perspective.position.x, rig.perspective.position.y, rig.perspective.position.z]
      .every(Number.isFinite)).toBe(true)
  })

  it('orbits around panned targets and explicit picked pivots, then returns to target', () => {
    const rig = createRig()
    rig.orbit(30, 10)
    rig.pan(80, -40)
    const pannedTarget = rig.target.clone()
    const distance = rig.perspective.position.distanceTo(pannedTarget)
    rig.orbit(60, -25)
    expect(rig.target.distanceTo(pannedTarget)).toBeCloseTo(0, 9)
    expect(rig.perspective.position.distanceTo(rig.target)).toBeCloseTo(
      distance,
      9,
    )
    expect(rig.getOrbitPivot().point).toEqual({
      x: pannedTarget.x,
      y: pannedTarget.y,
      z: pannedTarget.z,
    })
    expect(rig.getOrbitPivot().picked).toBe(false)

    rig.orbit(20, 15)
    rig.pan(15, 8)
    const pivot = { x: 5, y: 2, z: -3 }
    rig.setOrbitPivot(pivot)
    const info = rig.getOrbitPivot()
    expect(info).toEqual({ point: pivot, picked: true })
    const eyeBefore = rig.perspective.position.clone()
    const targetBefore = rig.target.clone()
    const eyeDistance = eyeBefore.distanceTo(new THREE.Vector3(pivot.x, pivot.y, pivot.z))
    const targetDistance = targetBefore.distanceTo(new THREE.Vector3(pivot.x, pivot.y, pivot.z))
    const viewDistance = eyeBefore.distanceTo(targetBefore)

    rig.orbit(120, -60)
    const pivotVec = new THREE.Vector3(pivot.x, pivot.y, pivot.z)
    expect(rig.perspective.position.distanceTo(pivotVec)).toBeCloseTo(
      eyeDistance,
      6,
    )
    expect(rig.target.distanceTo(pivotVec)).toBeCloseTo(targetDistance, 6)
    expect(rig.perspective.position.distanceTo(rig.target)).toBeCloseTo(
      viewDistance,
      6,
    )
    expect(rig.perspective.position.distanceTo(eyeBefore)).toBeGreaterThan(0.1)
    expect(rig.target.distanceTo(targetBefore)).toBeGreaterThan(0.1)
    const pickedDirection = new THREE.Vector3()
    rig.perspective.getWorldDirection(pickedDirection)
    expect(
      pickedDirection.dot(
        rig.target.clone().sub(rig.perspective.position).normalize(),
      ),
    ).toBeCloseTo(1, 9)
    // The picked pivot itself stays fixed while its world point remains
    // unchanged by orbit.
    expect(rig.getOrbitPivot()).toEqual({ point: pivot, picked: true })

    // Pan translates the look target without moving the picked world pivot.
    const pickedBeforePan = rig.getOrbitPivot().point
    rig.pan(20, 10)
    expect(rig.getOrbitPivot()).toEqual({
      point: pickedBeforePan,
      picked: true,
    })

    rig.clearOrbitPivot()
    expect(rig.getOrbitPivot().picked).toBe(false)
    expect(rig.getOrbitPivot().point).toEqual({
      x: rig.target.x,
      y: rig.target.y,
      z: rig.target.z,
    })
    const targetAfterClear = rig.target.clone()
    rig.orbit(40, 10)
    expect(rig.target.distanceTo(targetAfterClear)).toBeCloseTo(0, 9)
  })

  it('translates eye and target together along local axes, including rolled cameras', () => {
    const rig = createRig()
    rig.setCameraState({
      position: { x: 6, y: 4, z: 8 },
      target: { x: 0, y: 0.5, z: 0 },
      up: { x: 0.5, y: Math.sqrt(0.75), z: 0 },
    })
    const before = rig.getCameraState()
    const orientation = rig.perspective.quaternion.clone()
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(orientation)
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(orientation)
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(orientation)
    const expected =
      forward.clone().multiplyScalar(2)
        .addScaledVector(right, -1)
        .addScaledVector(up, 0.5)
    const eyeBefore = new THREE.Vector3().copy(before.position)

    rig.translateLocal(2, -1, 0.5)
    const after = rig.getCameraState()
    const eyeAfter = new THREE.Vector3(
      after.position.x,
      after.position.y,
      after.position.z,
    )
    const targetBefore = new THREE.Vector3(
      before.target.x,
      before.target.y,
      before.target.z,
    )
    const targetAfter = new THREE.Vector3(
      after.target.x,
      after.target.y,
      after.target.z,
    )
    expect(eyeAfter.clone().sub(eyeBefore).distanceTo(expected)).toBeCloseTo(0, 9)
    expect(targetAfter.clone().sub(targetBefore).distanceTo(expected)).toBeCloseTo(
      0,
      9,
    )
    expect(
      new THREE.Vector3(after.up!.x, after.up!.y, after.up!.z).distanceTo(
        new THREE.Vector3(before.up!.x, before.up!.y, before.up!.z),
      ),
    ).toBeCloseTo(0, 9)
    expect(
      eyeAfter.distanceTo(targetAfter),
    ).toBeCloseTo(eyeBefore.distanceTo(targetBefore), 9)
  })

  it('scales fly steps by distance, delta time and clamped speed adjustment', () => {
    const rig = createRig()
    const distance = rig.perspective.position.distanceTo(rig.target)
    expect(
      flyStepDistance(
        { distance, orthoSize: 3.5, orthographic: false, speed: 1 },
        0.5,
      ),
    ).toBeCloseTo(distance * 0.75 * 0.5, 9)
    expect(
      flyStepDistance(
        { distance, orthoSize: 3.5, orthographic: false, speed: -1 },
        0.5,
      ),
    ).toBe(0)
    expect(
      flyStepDistance(
        { distance, orthoSize: 3.5, orthographic: false, speed: 1 },
        Number.NaN,
      ),
    ).toBe(0)

    const eye = rig.perspective.position.clone()
    const target = rig.target.clone()
    const forward = new THREE.Vector3()
    rig.perspective.getWorldDirection(forward)
    rig.setMoveSpeed(1)
    rig.fly(1, 0, 0, 0.5)
    const expectedStep = distance * 0.75 * 0.5
    expect(rig.perspective.position.distanceTo(eye)).toBeCloseTo(
      expectedStep,
      9,
    )
    expect(rig.target.distanceTo(target)).toBeCloseTo(expectedStep, 9)
    expect(
      rig.perspective.position.clone().sub(eye).normalize().dot(forward),
    ).toBeCloseTo(1, 9)

    expect(rig.adjustMoveSpeed(1)).toBeCloseTo(1.5, 9)
    expect(rig.setMoveSpeed(99)).toBe(10)
    expect(rig.setMoveSpeed(-4)).toBe(0.1)
    expect(rig.setMoveSpeed(Number.NaN)).toBe(0.1)
    expect(rig.setMoveSpeed(2.5)).toBe(2.5)
    expect(rig.moveSpeed).toBe(2.5)
  })

  it('keeps translate, fly and focus finite for panned targets in a large scene', () => {
    const wide = new THREE.Box3(
      new THREE.Vector3(45000, -5, -5),
      new THREE.Vector3(55000, 5, 5),
    )
    const rig = new ViewportCamera()
    rig.setViewportSize(1280, 800)
    rig.setSceneBounds(wide.clone())
    rig.frame(wide.clone())
    expect(Number.isFinite(rig.target.x)).toBe(true)
    const distance = rig.perspective.position.distanceTo(rig.target)
    expect(distance).toBeGreaterThan(200)

    rig.setOrbitPivot({ x: 50000, y: 2, z: 3 })
    const targetBefore = rig.target.clone()
    rig.translateLocal(0, 0, 1)
    expect(Number.isFinite(rig.target.x)).toBe(true)
    expect(rig.target.distanceTo(targetBefore)).toBeGreaterThan(0)
    rig.fly(1, 0, 0, 0.25)
    rig.orbit(45, -20)
    for (const value of [
      rig.perspective.position.x,
      rig.perspective.position.y,
      rig.perspective.position.z,
      rig.target.x,
      rig.target.y,
      rig.target.z,
    ]) {
      expect(Number.isFinite(value)).toBe(true)
    }
    rig.frame(wide.clone())
    expect(rig.getOrbitPivot().picked).toBe(false)
    expect(rig.target.x).toBeCloseTo(50000, 6)
  })

  it('captures and restores the complete rig state, including view, roll, pivot and speed', () => {
    const rig = createRig()
    rig.setCameraState({
      position: { x: 6, y: 4, z: 8 },
      target: { x: 0, y: 0.5, z: 0 },
      up: { x: 0.5, y: Math.sqrt(0.75), z: 0 },
    })
    rig.setOrbitPivot({ x: 2, y: 1, z: -1 })
    rig.setMoveSpeed(2.25)
    rig.setNamedView('front')
    rig.setPerspective()
    rig.pan(12, -3)
    const snapshot = rig.captureRigSnapshot()
    const beforeState = rig.getCameraState()
    const beforeShot = rig.getShotCameraState()
    const beforeView = rig.view
    const beforePivot = rig.getOrbitPivot()
    const beforeSpeed = rig.moveSpeed

    rig.orbit(90, -45)
    rig.look(30, 20)
    rig.fly(1, 0, 0, 1)
    rig.setOrbitPivot(null)
    rig.setMoveSpeed(0.25)
    rig.setNamedView('top')
    rig.setPerspective()

    rig.restoreRigSnapshot(snapshot)
    expect(rig.getCameraState()).toEqual(beforeState)
    expect(rig.getShotCameraState()).toEqual(beforeShot)
    expect(rig.view).toBe(beforeView)
    expect(rig.getOrbitPivot()).toEqual(beforePivot)
    expect(rig.moveSpeed).toBe(beforeSpeed)

    const invalid = {
      ...snapshot,
      yaw: Number.NaN,
    }
    const currentState = rig.getCameraState()
    rig.restoreRigSnapshot(invalid)
    expect(rig.getCameraState()).toEqual(currentState)
  })
})
