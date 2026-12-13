import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  createProject,
  patchProjectPresentation,
  type ProjectPresentation,
  type Vec3,
} from '../editor/document'
import { EditorSession } from '../editor/session'
import SunControl from './SunControl'
import { LightGestureController } from './lightGesture'
import {
  directionalLightPatch,
  resolveLightingControlValues,
} from './lightingControls'
import {
  DEFAULT_SUN_ANGLES,
  DEFAULT_SUN_DIRECTION,
  directionFromSunAngles,
  isValidSunDirection,
  normalizeSunDirection,
  sunAnglesFromDirection,
  sunAnglesFromDrag,
  sunAnglesFromKey,
  wrapAzimuthDegrees,
  type SunAngles,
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
