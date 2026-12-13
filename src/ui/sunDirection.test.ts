import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import {
  cloneProjectPresentation,
  createProject,
  patchProjectPresentation,
  type ProjectPresentation,
  type Vec3,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import {
  resolveLightingRig,
  resolveViewLightDirection,
  type ResolvedLightingRig,
} from '../viewport/ditheredLighting'
import LightingPanel from './LightingPanel'
import SunControl from './SunControl'
import { LightGestureController } from './lightGesture'
import {
  directionalLightPatch,
  resolveLightingControlValues,
} from './lightingControls'
import {
  DEFAULT_SUN_ANGLES,
  DEFAULT_SUN_DIRECTION,
  SUN_DIRECTION_RESET_PATCH,
  directionCameraToWorld,
  directionFromSunAngles,
  directionWorldToCamera,
  isValidSunDirection,
  normalizeSunDirection,
  sunAnglesFromDirection,
  sunAnglesFromDrag,
  sunAnglesFromKey,
  sunDirectionSpaceTogglePatch,
  wrapAzimuthDegrees,
  type SunAngles,
  type SunCameraQuaternion,
} from './sunDirection'

function expectVecClose(actual: Vec3 | null, expected: Vec3): void {
  expect(actual).not.toBeNull()
  expect(actual!.x).toBeCloseTo(expected.x, 9)
  expect(actual!.y).toBeCloseTo(expected.y, 9)
  expect(actual!.z).toBeCloseTo(expected.z, 9)
}

describe('sun spherical direction (L03)', () => {
  it('cardinal azimuths aim correctly at elevation 0', () => {
    // +Z front (0°), +X right (90°), −X left (−90°), −Z back (180°→−180°).
    expectVecClose(directionFromSunAngles(0, 0), { x: 0, y: 0, z: 1 })
    expectVecClose(directionFromSunAngles(90, 0), { x: 1, y: 0, z: 0 })
    expectVecClose(directionFromSunAngles(-90, 0), { x: -1, y: 0, z: 0 })
    expectVecClose(directionFromSunAngles(180, 0), { x: 0, y: 0, z: -1 })
    expectVecClose(directionFromSunAngles(-180, 0), { x: 0, y: 0, z: -1 })
  })

  it('elevation poles collapse to ±Y and round-trip', () => {
    expectVecClose(directionFromSunAngles(37, 90), { x: 0, y: 1, z: 0 })
    expectVecClose(directionFromSunAngles(-120, -90), { x: 0, y: -1, z: 0 })
    expect(sunAnglesFromDirection({ x: 0, y: 1, z: 0 })).toEqual({
      azimuthDegrees: 0,
      elevationDegrees: 90,
    })
    expect(sunAnglesFromDirection({ x: 0, y: -3, z: 0 })).toEqual({
      azimuthDegrees: 0,
      elevationDegrees: -90,
    })
  })

  it('pole angles keep the previous azimuth', () => {
    // Dragging away from a pole must not lose the azimuth held at the pole.
    expect(sunAnglesFromDirection({ x: 0, y: 1, z: 0 }, 37)).toEqual({
      azimuthDegrees: 37,
      elevationDegrees: 90,
    })
    expect(sunAnglesFromDirection({ x: 0, y: -1, z: 0 }, -222)).toEqual({
      azimuthDegrees: 138,
      elevationDegrees: -90,
    })
  })

  it('azimuth wraps to [-180, 180) and angles round-trip', () => {
    expect(wrapAzimuthDegrees(180)).toBe(-180)
    expect(wrapAzimuthDegrees(-180)).toBe(-180)
    expect(wrapAzimuthDegrees(190)).toBe(-170)
    expect(wrapAzimuthDegrees(-190)).toBe(170)
    expect(wrapAzimuthDegrees(540)).toBe(-180)
    expect(wrapAzimuthDegrees(0)).toBe(0)

    const cases: SunAngles[] = [
      { azimuthDegrees: 0, elevationDegrees: 0 },
      { azimuthDegrees: 90, elevationDegrees: 30 },
      { azimuthDegrees: -90, elevationDegrees: -45 },
      { azimuthDegrees: -180, elevationDegrees: 10 },
      { azimuthDegrees: 179, elevationDegrees: 89 },
      { azimuthDegrees: -179, elevationDegrees: -89 },
      { azimuthDegrees: 37, elevationDegrees: 45 },
    ]
    for (const angles of cases) {
      const direction = directionFromSunAngles(
        angles.azimuthDegrees,
        angles.elevationDegrees,
      )
      const back = sunAnglesFromDirection(direction!, angles.azimuthDegrees)
      expect(back!.azimuthDegrees).toBeCloseTo(angles.azimuthDegrees, 6)
      expect(back!.elevationDegrees).toBeCloseTo(angles.elevationDegrees, 6)
      // Unit length.
      expect(Math.hypot(direction!.x, direction!.y, direction!.z)).toBeCloseTo(1, 9)
    }
  })

  it('rejects zero and nonfinite vectors/angles', () => {
    expect(sunAnglesFromDirection({ x: 0, y: 0, z: 0 })).toBeNull()
    expect(sunAnglesFromDirection({ x: NaN, y: 1, z: 0 })).toBeNull()
    expect(sunAnglesFromDirection({ x: Infinity, y: 0, z: 0 })).toBeNull()
    expect(normalizeSunDirection({ x: 0, y: 0, z: 0 })).toBeNull()
    expect(isValidSunDirection({ x: 0, y: 0, z: 1 })).toBe(true)
    expect(isValidSunDirection({ x: 0, y: 0, z: 0 })).toBe(false)
    expect(isValidSunDirection({ x: NaN, y: 0, z: 0 })).toBe(false)
    expect(directionFromSunAngles(NaN, 0)).toBeNull()
    expect(directionFromSunAngles(0, Infinity)).toBeNull()
  })

  it('normalizes scaled directions and reads angles back', () => {
    expectVecClose(normalizeSunDirection({ x: 0, y: 0, z: 5 }), {
      x: 0, y: 0, z: 1,
    })
    const angles = sunAnglesFromDirection({ x: 6, y: 10, z: 8 })
    expect(angles!.azimuthDegrees).toBeCloseTo(36.86989764584402, 6)
    expect(angles!.elevationDegrees).toBeCloseTo(45, 6)
  })

  it('drag deltas: right increases azimuth, up increases elevation, 0.5°/px', () => {
    const start: SunAngles = { azimuthDegrees: 0, elevationDegrees: 0 }
    expect(sunAnglesFromDrag(start, 180, 0)).toEqual({
      azimuthDegrees: 90,
      elevationDegrees: 0,
    })
    // Drag up (negative dy) raises elevation.
    expect(sunAnglesFromDrag(start, 0, -100)).toEqual({
      azimuthDegrees: 0,
      elevationDegrees: 50,
    })
    // Sweep across the bow: front (0°) to side (90°) while rising.
    expectVecClose(
      directionFromSunAngles(
        ...(() => {
          const a = sunAnglesFromDrag(start, 180, -60)
          return [a.azimuthDegrees, a.elevationDegrees] as const
        })(),
      ),
      directionFromSunAngles(90, 30)!,
    )
  })

  it('drag at a pole preserves azimuth; elevation clamps at ±90', () => {
    const pole: SunAngles = { azimuthDegrees: 37, elevationDegrees: 90 }
    // Pure vertical drag away from the pole keeps azimuth.
    expect(sunAnglesFromDrag(pole, 0, 40)).toEqual({
      azimuthDegrees: 37,
      elevationDegrees: 70,
    })
    // Dragging further up stays clamped at the pole, azimuth intact.
    expect(sunAnglesFromDrag(pole, 0, -500)).toEqual({
      azimuthDegrees: 37,
      elevationDegrees: 90,
    })
    expect(sunAnglesFromDrag(
      { azimuthDegrees: 170, elevationDegrees: 0 },
      100,
      0,
    )).toEqual({ azimuthDegrees: -140, elevationDegrees: 0 })
  })

  it('keyboard steps: arrows 1°, Shift 10°, clamped and wrapped', () => {
    const start: SunAngles = { azimuthDegrees: 10, elevationDegrees: 20 }
    expect(sunAnglesFromKey(start, 'ArrowRight', false)).toEqual({
      azimuthDegrees: 11, elevationDegrees: 20,
    })
    expect(sunAnglesFromKey(start, 'ArrowRight', true)).toEqual({
      azimuthDegrees: 20, elevationDegrees: 20,
    })
    expect(sunAnglesFromKey(start, 'ArrowUp', false)).toEqual({
      azimuthDegrees: 10, elevationDegrees: 21,
    })
    expect(sunAnglesFromKey(start, 'ArrowDown', true)).toEqual({
      azimuthDegrees: 10, elevationDegrees: 10,
    })
    expect(sunAnglesFromKey(
      { azimuthDegrees: 179, elevationDegrees: 90 },
      'ArrowRight',
      true,
    )).toEqual({ azimuthDegrees: -171, elevationDegrees: 90 })
    expect(sunAnglesFromKey(start, 'a', false)).toBeNull()
    expect(sunAnglesFromKey(start, 'Enter', false)).toBeNull()
  })

  it('reset restores the legacy default direction/angles', () => {
    expect(DEFAULT_SUN_ANGLES.azimuthDegrees).toBeCloseTo(36.86989764584402, 6)
    expect(DEFAULT_SUN_ANGLES.elevationDegrees).toBeCloseTo(45, 6)
    expectVecClose(DEFAULT_SUN_DIRECTION, {
      x: 6 / Math.sqrt(200),
      y: 10 / Math.sqrt(200),
      z: 8 / Math.sqrt(200),
    })
    // Clearing the authored directional (the panel reset patch) resolves
    // back to the same default angles.
    const presentation: ProjectPresentation = {
      directional: {
        color: [255, 255, 255],
        intensity: 1,
        direction: directionFromSunAngles(90, 0)!,
      },
    }
    const cleared = patchProjectPresentation(
      { presentation } as never,
      { directional: null },
    ).presentation
    const values = resolveLightingControlValues(cleared)
    expect(values.directional.customized).toBe(false)
    expect(values.directional.direction).toEqual({ x: 6, y: 10, z: 8 })
    expect(sunAnglesFromDirection(values.directional.direction))
      .toEqual(DEFAULT_SUN_ANGLES)
  })
})

/* ------------------------------------------------------------------ */
/* Gesture integration (P03 + L03): drag/keyboard samples preview     */
/* through the controller and commit as exactly one undo step.        */
/* ------------------------------------------------------------------ */

class ManualFrames {
  private readonly queue = new Map<object, () => void>()
  readonly request = (callback: () => void): unknown => {
    const handle = {}
    this.queue.set(handle, callback)
    return handle
  }
  readonly cancel = (handle: unknown): void => {
    this.queue.delete(handle as object)
  }
  runFrame(): void {
    const callbacks = [...this.queue.values()]
    this.queue.clear()
    for (const callback of callbacks) callback()
  }
}

function makeSunRig() {
  const session = new EditorSession(
    createProject({
      presentation: {
        directional: {
          color: [255, 255, 255],
          intensity: 1,
          direction: directionFromSunAngles(0, 0)!,
        },
      },
    }),
  )
  const frames = new ManualFrames()
  const previews: Array<ProjectPresentation | undefined> = []
  const controller = new LightGestureController({
    getState: () => ({
      revision: session.revision,
      generation: session.generation,
      isEditing: session.isEditing,
    }),
    getCommittedPresentation: () => session.committedDocument.presentation,
    onPreview: (next) => previews.push(
      next === undefined ? undefined : JSON.parse(JSON.stringify(next)),
    ),
    onCommit: (patch) => {
      try {
        return session.apply((current) =>
          patchProjectPresentation(current, patch),
        )
          ? 'applied'
          : 'no-op'
      } catch {
        return 'rejected'
      }
    },
    requestFrame: frames.request,
    cancelFrame: frames.cancel,
  })
  return { session, frames, controller, previews }
}

function sunPatchForAngles(angles: SunAngles): ProjectPresentation {
  return directionalLightPatch({
    color: [255, 255, 255],
    intensity: 1,
    direction: directionFromSunAngles(
      angles.azimuthDegrees,
      angles.elevationDegrees,
    )!,
  }) as unknown as ProjectPresentation
}

describe('sun drag through the P03 gesture controller (L03)', () => {
  it('sweep across the bow previews per frame and commits one undo step', () => {
    const rig = makeSunRig()
    const token = rig.controller.begin('sun-direction')!
    const start: SunAngles = { azimuthDegrees: 0, elevationDegrees: 0 }
    rig.controller.stage(token, sunPatchForAngles(sunAnglesFromDrag(start, 90, -30)))
    rig.frames.runFrame()
    rig.controller.stage(token, sunPatchForAngles(sunAnglesFromDrag(start, 180, -60)))
    rig.frames.runFrame()

    // Previews only: committed document untouched until release.
    expect(rig.session.revision).toBe(0)
    expect(rig.session.canUndo).toBe(false)
    expect(rig.previews.at(-1)?.directional?.direction).toEqual(
      directionFromSunAngles(90, 30),
    )

    expect(rig.controller.commit(token)).toEqual({
      outcome: 'committed',
      applied: true,
    })
    expect(rig.session.document.presentation?.directional?.direction)
      .toEqual(directionFromSunAngles(90, 30))

    // One undo returns to the front (+Z) sun; no second undo step exists.
    expect(rig.session.undo()).toBe(true)
    expect(rig.session.document.presentation?.directional?.direction)
      .toEqual({ x: 0, y: 0, z: 1 })
    expect(rig.session.canUndo).toBe(false)
  })

  it('keyboard elevation step commits once and undoes cleanly', () => {
    const rig = makeSunRig()
    const start: SunAngles = { azimuthDegrees: 0, elevationDegrees: 0 }
    const stepped = sunAnglesFromKey(start, 'ArrowUp', true)!
    expect(stepped).toEqual({ azimuthDegrees: 0, elevationDegrees: 10 })

    // One-shot keyboard step through the controller (begin/stage/commit).
    const token = rig.controller.begin('sun-direction')!
    rig.controller.stage(token, sunPatchForAngles(stepped))
    expect(rig.controller.commit(token).outcome).toBe('committed')
    const committedAngles = sunAnglesFromDirection(
      rig.session.document.presentation!.directional!.direction,
    )
    expect(committedAngles!.azimuthDegrees).toBeCloseTo(0, 9)
    expect(committedAngles!.elevationDegrees).toBeCloseTo(10, 9)

    expect(rig.session.undo()).toBe(true)
    expect(rig.session.document.presentation?.directional?.direction)
      .toEqual({ x: 0, y: 0, z: 1 })
    expect(rig.session.canUndo).toBe(false)
  })

  it('cancel restores the committed sun and records no history', () => {
    const rig = makeSunRig()
    const token = rig.controller.begin('sun-direction')!
    rig.controller.stage(
      token,
      sunPatchForAngles(sunAnglesFromDrag(
        { azimuthDegrees: 0, elevationDegrees: 0 },
        180,
        0,
      )),
    )
    rig.frames.runFrame()
    expect(rig.previews.at(-1)?.directional?.direction).toEqual(
      directionFromSunAngles(90, 0),
    )
    expect(rig.controller.cancel(token).outcome).toBe('cancelled')
    expect(rig.previews.at(-1)?.directional?.direction).toEqual({
      x: 0, y: 0, z: 1,
    })
    expect(rig.session.revision).toBe(0)
    expect(rig.session.canUndo).toBe(false)
  })
})

/* ------------------------------------------------------------------ */
/* SunControl component (SSR): panel editor + viewport overlay.       */
/* Pointer routing itself needs the desktop DOM harness (not in       */
/* Vitest); the stop-propagation handlers are wired in the component  */
/* and the drag math above covers the routed deltas.                  */
/* ------------------------------------------------------------------ */

function renderSun(overrides: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(createElement(SunControl, {
    direction: { x: 6, y: 10, z: 8 },
    color: [255, 255, 255],
    intensity: 1,
    customized: true,
    onPatch: vi.fn(),
    onReset: vi.fn(),
    ...overrides,
  }))
}

describe('SunControl', () => {
  it('panel variant shows the active direction with azimuth/elevation inputs', () => {
    const markup = renderSun({ variant: 'panel' })
    expect(markup).toContain('data-sun-control=""')
    expect(markup).toContain('data-sun-azimuth=""')
    expect(markup).toContain('data-sun-elevation=""')
    expect(markup).toContain('aria-label="Sun azimuth"')
    expect(markup).toContain('aria-label="Sun elevation"')
    expect(markup).toContain('Azimuth 36.9°')
    expect(markup).toContain('Elevation 45°')
    const azimuthInput = markup.split('<input').find((t) => t.includes('data-sun-azimuth'))!
    expect(azimuthInput).toContain('value="36.9"')
    const elevationInput = markup.split('<input').find((t) => t.includes('data-sun-elevation'))!
    expect(elevationInput).toContain('value="45"')
    expect(elevationInput).toContain('max="90"')
    expect(elevationInput).toContain('min="-90"')
  })

  it('overlay variant renders a draggable, keyboard-focusable sun handle', () => {
    const markup = renderSun({ variant: 'overlay' })
    expect(markup).toContain('data-sun-overlay=""')
    expect(markup).toContain('data-sun-handle=""')
    expect(markup).toContain('aria-label="Sun direction')
    expect(markup).toContain('Azimuth 36.9°')
    // Native <button>: focusable (keyboard arrows) without tabindex.
    const handleTag = markup.split('<button').find((t) => t.includes('data-sun-handle'))!
    expect(handleTag).toContain('type="button"')
  })

  it('helpers off renders nothing (overlay) and reset only when customized', () => {
    expect(renderSun({ variant: 'overlay', helpersVisible: false })).toBe('')
    expect(renderSun({ variant: 'overlay' })).toContain('data-sun-reset=""')
    expect(renderSun({ variant: 'overlay', customized: false }))
      .not.toContain('data-sun-reset')
    expect(renderSun({ variant: 'panel', onReset: undefined }))
      .not.toContain('data-sun-reset')
  })

  it('disabled state disables inputs, handle and reset', () => {
    const markup = renderSun({ variant: 'panel', disabled: true })
    const azimuthInput = markup.split('<input').find((t) => t.includes('data-sun-azimuth'))!
    expect(azimuthInput).toContain('disabled')
    const overlay = renderSun({ variant: 'overlay', disabled: true })
    expect(overlay.split('<button').find((t) => t.includes('data-sun-handle'))!)
      .toContain('disabled')
  })
})

/* ------------------------------------------------------------------ */
/* Camera-relative sun space (L05): conversion ONLY on toggle,        */
/* atomic vector+space patch, no brightness jump, orbit follows       */
/* with zero document writes. Real THREE cameras supply the pose     */
/* (both projections, default and non-default up).                    */
/* ------------------------------------------------------------------ */

interface PoseCamera {
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera
  quaternion: SunCameraQuaternion
  viewMatrix: THREE.Matrix4
}

function poseCamera(
  position: readonly [number, number, number],
  target: readonly [number, number, number] = [0, 0, 0],
  up: readonly [number, number, number] = [0, 1, 0],
  orthographic = false,
): PoseCamera {
  const camera = orthographic
    ? new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 1000)
    : new THREE.PerspectiveCamera(45, 1, 0.1, 1000)
  camera.up.set(up[0], up[1], up[2])
  camera.position.set(position[0], position[1], position[2])
  camera.lookAt(target[0], target[1], target[2])
  camera.updateMatrixWorld()
  const q = camera.quaternion
  return {
    camera,
    quaternion: { x: q.x, y: q.y, z: q.z, w: q.w },
    viewMatrix: camera.matrixWorldInverse.clone(),
  }
}

/** Angle in radians between two vectors (either may be unnormalized). */
function angleBetween(
  a: { x: number; y: number; z: number },
  b: { x: number; y: number; z: number },
): number {
  const dot = (a.x * b.x + a.y * b.y + a.z * b.z) /
    (Math.hypot(a.x, a.y, a.z) * Math.hypot(b.x, b.y, b.z))
  return Math.acos(Math.min(1, Math.max(-1, dot)))
}

function viewDirection(
  rig: ResolvedLightingRig,
  viewMatrix: THREE.Matrix4,
): Vec3 {
  const [x, y, z] = resolveViewLightDirection(rig, viewMatrix)
  return { x, y, z }
}

/** Oblique editor pose used by most cases below (yaw + tilt, off-axis). */
const OBLIQUE = poseCamera([8, 5, 9])
const WORLD_DIR: Vec3 = normalizeSunDirection({ x: 6, y: 10, z: 8 })!
const SUN_COLOR: [number, number, number] = [255, 244, 230]

function worldPresentation(): ProjectPresentation {
  return {
    directional: {
      color: SUN_COLOR,
      intensity: 1.25,
      direction: { ...WORLD_DIR },
    },
    pointLights: [
      {
        id: 'point-1',
        color: [255, 180, 90],
        position: { x: 3, y: 1, z: -2 },
        intensity: 2,
        range: 12,
      },
    ],
  }
}

function lockedPresentation(from: PoseCamera = OBLIQUE): ProjectPresentation {
  const cameraDir = directionWorldToCamera(WORLD_DIR, from.quaternion)!
  return {
    directional: {
      color: SUN_COLOR,
      intensity: 1.25,
      direction: cameraDir,
    },
    directionSpace: 'camera',
    pointLights: worldPresentation().pointLights,
  }
}

describe('camera-relative sun space (L05)', () => {
  it('enabling lock at an oblique camera preserves the first frame', () => {
    // Failing case: world rig before, locked rig after — the resolved
    // VIEW direction (what the shader dots with the view normal) must
    // be identical at the toggle instant, so no brightness jump.
    const before = resolveLightingRig(worldPresentation())
    const cameraDir = directionWorldToCamera(WORLD_DIR, OBLIQUE.quaternion)!
    const after = resolveLightingRig({
      directional: { color: SUN_COLOR, intensity: 1.25, direction: cameraDir },
      directionSpace: 'camera',
    })
    expect(after.directionSpace).toBe('camera')
    const angle = angleBetween(
      viewDirection(before, OBLIQUE.viewMatrix),
      viewDirection(after, OBLIQUE.viewMatrix),
    )
    expect(angle).toBeLessThanOrEqual(1e-5)
    // Locked view direction is the saved vector itself.
    expectVecClose(viewDirection(after, OBLIQUE.viewMatrix), cameraDir)
  })

  it('round-trip space switches preserve the resolved angle within 1e-5', () => {
    const poses = [
      poseCamera([0, 0, 10]), // front, identity-ish
      poseCamera([10, 0, 0]), // side
      poseCamera([-6, -4, -8]), // below/behind
      poseCamera([8, 5, 9]), // oblique
      poseCamera([8, 5, 9], [0, 0, 0], [1, 0, 0]), // rolled up
      poseCamera([8, 5, 9], [0, 0, 0], [0, 1, 0], true), // orthographic
    ]
    for (const pose of poses) {
      const toCamera = directionWorldToCamera(WORLD_DIR, pose.quaternion)!
      const backToWorld = directionCameraToWorld(toCamera, pose.quaternion)!
      expect(angleBetween(WORLD_DIR, backToWorld)).toBeLessThanOrEqual(1e-5)

      const toWorld = directionCameraToWorld(WORLD_DIR, pose.quaternion)!
      const backToCamera = directionWorldToCamera(toWorld, pose.quaternion)!
      expect(angleBetween(WORLD_DIR, backToCamera)).toBeLessThanOrEqual(1e-5)

      // Resolved view direction is preserved at the switch instant.
      const worldRig = resolveLightingRig(worldPresentation())
      const cameraRig = resolveLightingRig({
        directional: {
          color: SUN_COLOR,
          intensity: 1.25,
          direction: toCamera,
        },
        directionSpace: 'camera',
      })
      expect(angleBetween(
        viewDirection(worldRig, pose.viewMatrix),
        viewDirection(cameraRig, pose.viewMatrix),
      )).toBeLessThanOrEqual(1e-5)
    }
  })

  it('toggle stores converted vector and space atomically (one patch, one undo)', () => {
    const session = new EditorSession(
      createProject({ presentation: worldPresentation() }),
    )
    const patch = sunDirectionSpaceTogglePatch(
      { direction: WORLD_DIR, color: SUN_COLOR, intensity: 1.25 },
      'world',
      OBLIQUE.quaternion,
    )
    expect(patch).not.toBeNull()
    // Atomic: the SAME patch carries both halves.
    expect(patch!.directionSpace).toBe('camera')
    expect(patch!.directional).toEqual({
      color: SUN_COLOR,
      intensity: 1.25,
      direction: directionWorldToCamera(WORLD_DIR, OBLIQUE.quaternion),
    })

    expect(session.apply((current) =>
      patchProjectPresentation(current, patch!),
    )).toBe(true)
    expect(session.revision).toBe(1)
    const locked = session.document.presentation!
    expect(locked.directionSpace).toBe('camera')
    expect(locked.directional?.direction).toEqual(patch!.directional!.direction)
    // Points untouched by the toggle.
    expect(locked.pointLights).toEqual(worldPresentation().pointLights)

    // One undo restores the world basis and vector together.
    expect(session.undo()).toBe(true)
    expect(session.document.presentation?.directionSpace).toBeUndefined()
    expect(session.document.presentation?.directional?.direction)
      .toEqual(WORLD_DIR)

    // Unlock from a locked state at a differently orbited camera:
    // space canonicalizes to absent and the resolved angle at that
    // camera is preserved.
    const orbited = poseCamera([-9, 3, 4])
    const cameraDir = lockedPresentation().directional!.direction
    const unlock = sunDirectionSpaceTogglePatch(
      { direction: cameraDir, color: SUN_COLOR, intensity: 1.25 },
      'camera',
      orbited.quaternion,
    )
    expect(unlock!.directionSpace).toBe('world')
    const unlockedDoc = patchProjectPresentation(
      createProject({ presentation: lockedPresentation() }),
      unlock!,
    )
    expect(unlockedDoc.presentation?.directionSpace).toBeUndefined()
    const worldRig = resolveLightingRig(unlockedDoc.presentation)
    const cameraRig = resolveLightingRig({
      directional: { color: SUN_COLOR, intensity: 1.25, direction: cameraDir },
      directionSpace: 'camera',
    })
    expect(angleBetween(
      viewDirection(worldRig, orbited.viewMatrix),
      viewDirection(cameraRig, orbited.viewMatrix),
    )).toBeLessThanOrEqual(1e-5)
  })

  it('orbit after lock follows the camera with no document writes; unlock stops it', () => {
    const session = new EditorSession(
      createProject({ presentation: lockedPresentation() }),
    )
    const revisionBefore = session.revision
    const snapshot = JSON.stringify(session.document.presentation)
    const lockedRig = resolveLightingRig(session.document.presentation)
    const saved = lockedRig.lightDirection

    // Orbit: only the view matrix changes. The locked key stays glued
    // to the camera (same view-space vector) and nothing is written.
    for (const pose of [poseCamera([-9, 3, 4]), poseCamera([2, -7, 6])]) {
      const view = viewDirection(lockedRig, pose.viewMatrix)
      expect(angleBetween(view, { x: saved[0], y: saved[1], z: saved[2] }))
        .toBeLessThanOrEqual(1e-5)
    }
    expect(session.revision).toBe(revisionBefore)
    expect(JSON.stringify(session.document.presentation)).toBe(snapshot)
    expect(session.document.presentation?.pointLights)
      .toEqual(worldPresentation().pointLights)

    // Contrast: a world key visibly rotates in view space under orbit.
    const worldRig = resolveLightingRig(worldPresentation())
    const a = viewDirection(worldRig, OBLIQUE.viewMatrix)
    const b = viewDirection(worldRig, poseCamera([-9, 3, 4]).viewMatrix)
    expect(angleBetween(a, b)).toBeGreaterThan(0.1)

    // Unlock at the orbited camera, orbit again: the world key no
    // longer follows (its view direction moves), points stay fixed.
    const orbited = poseCamera([-9, 3, 4])
    const unlock = sunDirectionSpaceTogglePatch(
      {
        direction: session.document.presentation!.directional!.direction,
        color: SUN_COLOR,
        intensity: 1.25,
      },
      'camera',
      orbited.quaternion,
    )!
    expect(session.apply((current) =>
      patchProjectPresentation(current, unlock),
    )).toBe(true)
    const unlockedRig = resolveLightingRig(session.document.presentation)
    const atUnlock = viewDirection(unlockedRig, orbited.viewMatrix)
    const afterOrbit = viewDirection(
      unlockedRig,
      poseCamera([2, -7, 6]).viewMatrix,
    )
    expect(angleBetween(atUnlock, afterOrbit)).toBeGreaterThan(0.1)
    expect(session.document.presentation?.pointLights)
      .toEqual(worldPresentation().pointLights)
  })

  it('translation and zoom do not rotate the light in either basis', () => {
    // Same orientation, shifted position/target (pan) and a dolly
    // along the view axis (zoom): view-matrix rotation is identical,
    // so neither basis may rotate.
    const base = poseCamera([8, 5, 9])
    const panned = poseCamera([11, 9, 13], [3, 4, 4])
    const dollied = poseCamera([4, 2.5, 4.5])
    const orthoZoomed = poseCamera([8, 5, 9], [0, 0, 0], [0, 1, 0], true)
    ;(orthoZoomed.camera as THREE.OrthographicCamera).zoom = 3
    orthoZoomed.camera.updateProjectionMatrix()

    const rigs = [
      resolveLightingRig(worldPresentation()),
      resolveLightingRig(lockedPresentation()),
    ]
    for (const rig of rigs) {
      const reference = viewDirection(rig, base.viewMatrix)
      for (const pose of [panned, dollied, orthoZoomed]) {
        expect(angleBetween(reference, viewDirection(rig, pose.viewMatrix)))
          .toBeLessThanOrEqual(1e-5)
      }
    }
    // Pan/dolly quaternions match the base pose (rotation only changed
    // via translation): conversion itself ignores translation.
    expect(angleBetween(
      directionWorldToCamera(WORLD_DIR, panned.quaternion)!,
      directionWorldToCamera(WORLD_DIR, base.quaternion)!,
    )).toBeLessThanOrEqual(1e-5)
  })

  it('non-default up and both projections convert identically', () => {
    const perspRolled = poseCamera([8, 5, 9], [0, 0, 0], [1, 0, 0])
    const orthoRolled = poseCamera([8, 5, 9], [0, 0, 0], [1, 0, 0], true)
    const perspZUp = poseCamera([8, 5, 9], [0, 0, 0], [0, 0, 1])

    // Same pose ⇒ same quaternion ⇒ same conversion, either projection.
    const fromPersp = directionWorldToCamera(WORLD_DIR, perspRolled.quaternion)!
    const fromOrtho = directionWorldToCamera(WORLD_DIR, orthoRolled.quaternion)!
    expect(angleBetween(fromPersp, fromOrtho)).toBeLessThanOrEqual(1e-5)
    expect(angleBetween(
      viewDirection(resolveLightingRig(worldPresentation()), perspRolled.viewMatrix),
      viewDirection(resolveLightingRig(worldPresentation()), orthoRolled.viewMatrix),
    )).toBeLessThanOrEqual(1e-5)

    // Rolled / Z-up poses really are different orientations, yet the
    // round trip still preserves the resolved angle.
    expect(angleBetween(fromPersp, directionWorldToCamera(WORLD_DIR, OBLIQUE.quaternion)!))
      .toBeGreaterThan(0.01)
    const zUpCamera = directionWorldToCamera(WORLD_DIR, perspZUp.quaternion)!
    expect(angleBetween(
      WORLD_DIR,
      directionCameraToWorld(zUpCamera, perspZUp.quaternion)!,
    )).toBeLessThanOrEqual(1e-5)
  })

  it('dragging maintains the direction in its saved (camera) basis', () => {
    // SunControl/panel XYZ samples stage direction-only patches; the
    // presentation inherits the space (P02), so angles always read
    // the saved-basis vector directly.
    const session = new EditorSession(
      createProject({ presentation: lockedPresentation() }),
    )
    const savedDir = session.document.presentation!.directional!.direction
    const angles = sunAnglesFromDirection(savedDir)!
    const dragged = directionFromSunAngles(
      angles.azimuthDegrees + 30,
      angles.elevationDegrees + 10,
    )!
    const patch = directionalLightPatch({
      color: SUN_COLOR,
      intensity: 1.25,
      direction: dragged,
    })
    // Direction-only patch: no space key, basis inherited.
    expect('directionSpace' in patch).toBe(false)
    expect(session.apply((current) =>
      patchProjectPresentation(current, patch),
    )).toBe(true)
    const after = session.document.presentation!
    expect(after.directionSpace).toBe('camera')
    expect(after.directional?.direction).toEqual(dragged)
    // And the dragged angles read back in the same saved basis.
    const back = sunAnglesFromDirection(after.directional!.direction)
    expect(back!.azimuthDegrees).toBeCloseTo(angles.azimuthDegrees + 30, 6)
    expect(back!.elevationDegrees).toBeCloseTo(angles.elevationDegrees + 10, 6)
  })

  it('reset clears lock and vector together', () => {
    const session = new EditorSession(
      createProject({ presentation: lockedPresentation() }),
    )
    expect(session.apply((current) =>
      patchProjectPresentation(current, SUN_DIRECTION_RESET_PATCH),
    )).toBe(true)
    const cleared = session.document.presentation
    expect(cleared?.directional).toBeUndefined()
    expect(cleared?.directionSpace).toBeUndefined()
    // Resolved rig falls back to the legacy world default.
    expect(resolveLightingRig(cleared).directionSpace).toBe('world')

    // Clearing the directional alone also drops the space (P02 rule
    // the explicit reset patch relies on).
    const doc = createProject({ presentation: lockedPresentation() })
    const clearedDoc = patchProjectPresentation(doc, { directional: null })
    expect(clearedDoc.presentation?.directionSpace).toBeUndefined()
  })

  it('locked basis survives reopen (clone + resolve)', () => {
    const stored = lockedPresentation()
    const reopened = cloneProjectPresentation(stored)
    expect(reopened.directionSpace).toBe('camera')
    const rig = resolveLightingRig(reopened)
    expect(rig.directionSpace).toBe('camera')
    expect(rig.lightDirection[0]).toBeCloseTo(stored.directional!.direction.x, 12)
    expect(rig.lightDirection[1]).toBeCloseTo(stored.directional!.direction.y, 12)
    expect(rig.lightDirection[2]).toBeCloseTo(stored.directional!.direction.z, 12)
  })

  it('invalid toggle inputs patch nothing', () => {
    const input = { direction: WORLD_DIR, color: SUN_COLOR, intensity: 1 }
    expect(sunDirectionSpaceTogglePatch(input, 'world', null)).toBeNull()
    expect(sunDirectionSpaceTogglePatch(input, 'world', undefined)).toBeNull()
    expect(sunDirectionSpaceTogglePatch(
      input, 'world', { x: 0, y: 0, z: 0, w: 0 },
    )).toBeNull()
    expect(sunDirectionSpaceTogglePatch(
      input, 'world', { x: NaN, y: 0, z: 0, w: 1 },
    )).toBeNull()
    expect(sunDirectionSpaceTogglePatch(
      { direction: { x: 0, y: 0, z: 0 }, color: SUN_COLOR, intensity: 1 },
      'world',
      OBLIQUE.quaternion,
    )).toBeNull()
    expect(directionWorldToCamera(WORLD_DIR, { x: 0, y: 0, z: 0, w: 0 })).toBeNull()
    expect(directionCameraToWorld({ x: NaN, y: 0, z: 0 }, OBLIQUE.quaternion)).toBeNull()
  })

  it('panel shows the lock toggle pressed only in camera space', () => {
    const values = resolveLightingControlValues(lockedPresentation())
    const render = (space: 'world' | 'camera' | undefined): string =>
      renderToStaticMarkup(createElement(LightingPanel, {
        values,
        ditheredLighting: true,
        disabled: false,
        onPatch: vi.fn(),
        initiallyOpen: true,
        ...(space === undefined ? {} : { directionSpace: space }),
      }))
    const locked = render('camera')
    const lockButton = locked.split('<button').find((t) => t.includes('data-sun-camera-lock'))!
    expect(lockButton).toContain('aria-pressed="true"')
    expect(lockButton).toContain('Sun locked to camera')
    const world = render('world')
    expect(world.split('<button').find((t) => t.includes('data-sun-camera-lock'))!)
      .toContain('aria-pressed="false"')
    // Omitted prop defaults to the legacy world basis.
    expect(render(undefined))
      .toContain('aria-pressed="false"')
  })
})
