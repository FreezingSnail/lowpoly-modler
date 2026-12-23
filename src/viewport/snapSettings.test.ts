import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  applySuggestedPrecisionStep,
  captureGestureSnapSteps,
  resolveActiveSnapTool,
  DEFAULT_SNAP_SETTINGS,
  defaultSnapSettings,
  gestureSnapSteps,
  isValidSnapIncrement,
  snapIncrement,
  suggestPrecisionStep,
  toolSnapStep,
  unionSnapExtents,
  updateSnapSetting,
  type SnapBounds,
} from './snapSettings'

const box = (size: number): SnapBounds => ({
  min: { x: 0, y: 0, z: 0 },
  max: { x: size, y: size, z: size },
})

describe('snap settings', () => {
  it('keeps the previous default increments', () => {
    expect(DEFAULT_SNAP_SETTINGS).toEqual({
      distance: 0.25,
      angleDegrees: 15,
      scale: 0.1,
    })
  })

  it('returns a fresh mutable copy of the defaults', () => {
    const first = defaultSnapSettings()
    const second = defaultSnapSettings()
    expect(first).not.toBe(second)
    expect(first).not.toBe(DEFAULT_SNAP_SETTINGS)
    expect(first).toEqual(DEFAULT_SNAP_SETTINGS)
  })

  it('accepts only positive finite increments', () => {
    expect(isValidSnapIncrement(0.25)).toBe(true)
    expect(isValidSnapIncrement(1)).toBe(true)
    expect(isValidSnapIncrement(0)).toBe(false)
    expect(isValidSnapIncrement(-1)).toBe(false)
    expect(isValidSnapIncrement(Number.NaN)).toBe(false)
    expect(isValidSnapIncrement(Number.POSITIVE_INFINITY)).toBe(false)
    expect(isValidSnapIncrement('1')).toBe(false)
  })

  it('updates one increment without touching the others', () => {
    const current = defaultSnapSettings()
    const next = updateSnapSetting(current, 'distance', 0.5)
    expect(next).toEqual({ distance: 0.5, angleDegrees: 15, scale: 0.1 })
    expect(current.distance).toBe(0.25)

    expect(updateSnapSetting(next, 'angleDegrees', 30).angleDegrees).toBe(30)
    expect(updateSnapSetting(next, 'scale', 0.25).scale).toBe(0.25)
  })

  it('retains the last valid settings for invalid input', () => {
    const current = updateSnapSetting(
      defaultSnapSettings(),
      'distance',
      0.5,
    )
    expect(updateSnapSetting(current, 'distance', 0)).toBe(current)
    expect(updateSnapSetting(current, 'distance', -2)).toBe(current)
    expect(updateSnapSetting(current, 'distance', Number.NaN)).toBe(current)
    expect(updateSnapSetting(current, 'scale', Number.POSITIVE_INFINITY)).toBe(
      current,
    )
  })

  it('returns no step when Snap is off and the increment when it is on', () => {
    expect(snapIncrement(false, 0.5)).toBeNull()
    expect(snapIncrement(true, 0.5)).toBe(0.5)
    expect(snapIncrement(true, 0)).toBeNull()
    expect(snapIncrement(true, Number.NaN)).toBeNull()
  })

  it('maps the defaults onto translation, rotation and scale handles', () => {
    const steps = gestureSnapSteps(true, DEFAULT_SNAP_SETTINGS)
    expect(steps.translation).toBe(0.25)
    expect(steps.rotation).toBeCloseTo(Math.PI / 12, 12)
    expect(steps.scale).toBe(0.1)
  })

  it('maps custom increments and disables all handles together', () => {
    const custom = updateSnapSetting(
      updateSnapSetting(
        updateSnapSetting(defaultSnapSettings(), 'distance', 0.5),
        'angleDegrees',
        30,
      ),
      'scale',
      0.25,
    )
    expect(gestureSnapSteps(true, custom)).toEqual({
      translation: 0.5,
      rotation: Math.PI / 6,
      scale: 0.25,
    })
    expect(gestureSnapSteps(false, custom)).toEqual({
      translation: null,
      rotation: null,
      scale: null,
    })
  })

  it('X4 demo: tiny fingertip gets a small finite step, angle preference intact', () => {
    const finger: SnapBounds = {
      min: { x: 0, y: 0, z: 0 },
      max: { x: 0.02, y: 0.09, z: 0.015 },
    }
    const step = suggestPrecisionStep('move', [finger])
    expect(step).not.toBeNull()
    expect(step!).toBeGreaterThan(0)
    expect(step!).toBeLessThan(0.001)
    expect(Number.isFinite(step!)).toBe(true)

    const before = updateSnapSetting(defaultSnapSettings(), 'angleDegrees', 7)
    const after = applySuggestedPrecisionStep(before, 'move', [finger])
    expect(after.distance).toBe(step)
    expect(after.angleDegrees).toBe(7)
    expect(after.scale).toBe(before.scale)
    // Rotating the whole prop afterwards uses the previous angle preference.
    expect(toolSnapStep(true, after, 'rotate')).toEqual({
      key: 'angleDegrees',
      value: 7,
      label: '7°',
    })
  })

  it('X4: large scene suggestion scales up but is clamped', () => {
    expect(suggestPrecisionStep('move', [box(1000)])).toBe(1)
    expect(suggestPrecisionStep('move', [box(10)])).toBeCloseTo(0.1, 12)
    // Rotate effective range is [0.5°, ~0.573°]: raw arc degrees max out at
    // 0.01·(180/π) when radius = smallest, so the 15° clamp ceiling is unreachable.
    const rotateLarge = suggestPrecisionStep('rotate', [box(1000)])!
    expect(rotateLarge).toBeGreaterThanOrEqual(0.5)
    expect(rotateLarge).toBeLessThanOrEqual(0.01 * (180 / Math.PI) + 1e-12)
    expect(rotateLarge).toBeCloseTo(0.01 * (180 / Math.PI), 9)
    expect(suggestPrecisionStep('resize', [box(1000)])).toBe(0.01)
  })

  it('X4: zero/NaN/negative bounds are rejected and settings keep identity', () => {
    const current = defaultSnapSettings()
    const zero: SnapBounds = {
      min: { x: 1, y: 1, z: 1 },
      max: { x: 1, y: 1, z: 1 },
    }
    const nan: SnapBounds = {
      min: { x: Number.NaN, y: 0, z: 0 },
      max: { x: 1, y: 1, z: 1 },
    }
    const inverted: SnapBounds = {
      min: { x: 2, y: 0, z: 0 },
      max: { x: 1, y: 1, z: 1 },
    }
    for (const bad of [[], [null], [zero], [nan], [inverted]]) {
      expect(suggestPrecisionStep('move', bad)).toBeNull()
      expect(applySuggestedPrecisionStep(current, 'move', bad)).toBe(current)
    }
    expect(unionSnapExtents([zero])).toBeNull()
  })

  it('X4: multiple selection uses union extents', () => {
    const a: SnapBounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 0.1, y: 0.1, z: 0.1 } }
    const b: SnapBounds = { min: { x: 0.9, y: 0, z: 0 }, max: { x: 1, y: 0.04, z: 0.1 } }
    expect(unionSnapExtents([a, b])).toEqual({ x: 1, y: 0.1, z: 0.1 })
    // 1% of smallest union extent (0.1), not of either part alone broadly.
    expect(suggestPrecisionStep('move', [a, b])).toBeCloseTo(0.001, 12)
  })

  it('X4: captured gesture steps stay frozen when settings change mid-drag', () => {
    const atStart = defaultSnapSettings()
    const frozen = captureGestureSnapSteps(true, atStart)
    const later = updateSnapSetting(atStart, 'distance', 0.001)
    expect(frozen.translation).toBe(0.25)
    expect(Object.isFrozen(frozen)).toBe(true)
    expect(gestureSnapSteps(true, later).translation).toBe(0.001)
    // Target change mid-drag does not retarget the frozen copy either:
    // it is a plain snapshot with no live reference to settings.
    expect(frozen).toEqual({ translation: 0.25, rotation: Math.PI / 12, scale: 0.1 })
  })

  it('X4: suggestion stores value but Off stays explicit and untouched', () => {
    const suggested = applySuggestedPrecisionStep(
      defaultSnapSettings(),
      'move',
      [box(0.02)],
    )
    expect(suggested.distance).toBe(0.0002)
    // Off: no step is handed to a gesture, label is explicit.
    expect(toolSnapStep(false, suggested, 'move')).toEqual({
      key: 'distance',
      value: null,
      label: 'Snap Off',
    })
    expect(toolSnapStep(true, suggested, 'resize').label).toBe('10%')
    expect(captureGestureSnapSteps(false, suggested).translation).toBeNull()
  })

  it('MOD-1: shared derivation picks animateTool in Animate, so suggestion touches only angle', () => {
    // animateTool=rotate while model transformTool=move (the review case).
    expect(resolveActiveSnapTool('animate', 'rotate', 'move')).toBe('rotate')
    expect(resolveActiveSnapTool('object', 'rotate', 'move')).toBe('move')
    expect(resolveActiveSnapTool('animate', null, 'resize')).toBe('move')
    expect(resolveActiveSnapTool('object', 'rotate', null)).toBe('move')

    const tool = resolveActiveSnapTool('animate', 'rotate', 'move')
    const current = defaultSnapSettings()
    const next = applySuggestedPrecisionStep(current, tool, [box(0.02)])
    expect(next.angleDegrees).not.toBe(current.angleDegrees)
    expect(next.angleDegrees).toBeGreaterThanOrEqual(0.5)
    expect(next.distance).toBe(current.distance)
    expect(next.scale).toBe(current.scale)
  })

  it('MOD-2 wiring: point-light drag captures snap at drag start, before begin', () => {
    // No fake-controls viewport harness exists; pin the wiring structurally
    // (capture unit behavior is covered above) and disclose that here.
    const source = readFileSync(new URL('./Viewport.tsx', import.meta.url), 'utf8')
    const handlerStart = source.indexOf('const onPointDraggingChanged')
    expect(handlerStart).toBeGreaterThanOrEqual(0)
    const handler = source.slice(handlerStart, handlerStart + 3000)
    const captureAt = handler.indexOf('pointControls.setTranslationSnap(')
    const beginAt = handler.indexOf('pointDrag.begin(selectedId)')
    expect(captureAt).toBeGreaterThanOrEqual(0)
    expect(captureAt).toBeLessThan(beginAt)
    expect(handler).toContain('captureGestureSnapSteps(')
  })

  it('X4: settings-only edits never mutate the input settings (no document/undo surface)', () => {
    const current = defaultSnapSettings()
    const snapshot = { ...current }
    applySuggestedPrecisionStep(current, 'rotate', [box(0.5)])
    updateSnapSetting(current, 'distance', 0.001)
    expect(current).toEqual(snapshot)
  })
})
