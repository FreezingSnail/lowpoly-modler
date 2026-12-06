import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SNAP_SETTINGS,
  defaultSnapSettings,
  gestureSnapSteps,
  isValidSnapIncrement,
  snapIncrement,
  updateSnapSetting,
} from './snapSettings'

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
})
