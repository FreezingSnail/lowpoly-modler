import { describe, expect, it } from 'vitest'
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_KEYBOARD_STEP,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_SEPARATOR_WIDTH,
  SIDEBAR_VIEWPORT_CHROME,
  SIDEBAR_VIEWPORT_RESERVE,
  clampSidebarWidth,
  sidebarWidthBounds,
  sidebarWidthForKey,
} from './sidebarLayout'

describe('sidebar layout width', () => {
  it('keeps the desktop reserve and the configured max at large sizes', () => {
    const bounds = sidebarWidthBounds(1440)
    expect(bounds.min).toBe(SIDEBAR_MIN_WIDTH)
    expect(bounds.max).toBe(SIDEBAR_MAX_WIDTH)
    expect(1440 - SIDEBAR_SEPARATOR_WIDTH - bounds.max).toBeGreaterThanOrEqual(
      SIDEBAR_VIEWPORT_RESERVE,
    )
  })

  it('leaves the 480 px viewport reserve at 1024 px', () => {
    const bounds = sidebarWidthBounds(1024)
    expect(bounds.min).toBe(SIDEBAR_MIN_WIDTH)
    expect(bounds.max).toBe(
      1024 -
        SIDEBAR_SEPARATOR_WIDTH -
        SIDEBAR_VIEWPORT_RESERVE -
        SIDEBAR_VIEWPORT_CHROME,
    )
    expect(
      1024 -
        SIDEBAR_SEPARATOR_WIDTH -
        bounds.max -
        SIDEBAR_VIEWPORT_CHROME,
    ).toBe(SIDEBAR_VIEWPORT_RESERVE)
  })

  it('scales the reserve down in a narrow browser window without overflow', () => {
    const bounds = sidebarWidthBounds(600)
    expect(bounds.min).toBe(SIDEBAR_MIN_WIDTH)
    expect(bounds.max).toBe(SIDEBAR_MIN_WIDTH)
    expect(600 - SIDEBAR_SEPARATOR_WIDTH - bounds.max).toBeGreaterThanOrEqual(
      0,
    )
    expect(600 - SIDEBAR_SEPARATOR_WIDTH - bounds.max).toBeLessThan(
      SIDEBAR_VIEWPORT_RESERVE,
    )
  })

  it('never lets the sidebar exceed an extremely narrow workspace', () => {
    const bounds = sidebarWidthBounds(240)
    expect(bounds.max).toBeLessThanOrEqual(240 - SIDEBAR_SEPARATOR_WIDTH)
    expect(bounds.min).toBe(bounds.max)
  })

  it('clamps requests to the current bounds and keeps integer widths', () => {
    expect(clampSidebarWidth(SIDEBAR_DEFAULT_WIDTH, 1440)).toBe(
      SIDEBAR_DEFAULT_WIDTH,
    )
    expect(clampSidebarWidth(10, 1440)).toBe(SIDEBAR_MIN_WIDTH)
    expect(clampSidebarWidth(900, 1440)).toBe(SIDEBAR_MAX_WIDTH)
    expect(clampSidebarWidth(900, 1024)).toBe(
      1024 -
        SIDEBAR_SEPARATOR_WIDTH -
        SIDEBAR_VIEWPORT_RESERVE -
        SIDEBAR_VIEWPORT_CHROME,
    )
    expect(clampSidebarWidth(400.6, 1440)).toBe(401)
    expect(clampSidebarWidth(Number.NaN, 1440)).toBe(SIDEBAR_MIN_WIDTH)
  })

  it('widens with Left and narrows with Right, clamped at both limits', () => {
    expect(
      sidebarWidthForKey('ArrowLeft', SIDEBAR_DEFAULT_WIDTH, 1440),
    ).toBe(SIDEBAR_DEFAULT_WIDTH + SIDEBAR_KEYBOARD_STEP)
    expect(
      sidebarWidthForKey('ArrowRight', SIDEBAR_DEFAULT_WIDTH, 1440),
    ).toBe(SIDEBAR_DEFAULT_WIDTH - SIDEBAR_KEYBOARD_STEP)
    expect(
      sidebarWidthForKey('ArrowLeft', SIDEBAR_MAX_WIDTH, 1440),
    ).toBe(SIDEBAR_MAX_WIDTH)
    expect(
      sidebarWidthForKey('ArrowRight', SIDEBAR_MIN_WIDTH, 1440),
    ).toBe(SIDEBAR_MIN_WIDTH)
  })

  it('jumps to the current limits and ignores unrelated keys', () => {
    expect(sidebarWidthForKey('Home', SIDEBAR_DEFAULT_WIDTH, 1440)).toBe(
      SIDEBAR_MIN_WIDTH,
    )
    expect(sidebarWidthForKey('End', SIDEBAR_DEFAULT_WIDTH, 1440)).toBe(
      SIDEBAR_MAX_WIDTH,
    )
    expect(
      sidebarWidthForKey('PageUp', SIDEBAR_DEFAULT_WIDTH, 1440),
    ).toBe(SIDEBAR_DEFAULT_WIDTH + SIDEBAR_KEYBOARD_STEP * 4)
    expect(
      sidebarWidthForKey('PageDown', SIDEBAR_DEFAULT_WIDTH, 1440),
    ).toBe(SIDEBAR_DEFAULT_WIDTH - SIDEBAR_KEYBOARD_STEP * 4)
    expect(sidebarWidthForKey('Enter', SIDEBAR_DEFAULT_WIDTH, 1440)).toBeNull()
    expect(sidebarWidthForKey(' ', SIDEBAR_DEFAULT_WIDTH, 1440)).toBeNull()
  })

  it('keeps the requested width when a temporary shrink clamps it', () => {
    const requested = 500
    const shrunk = clampSidebarWidth(requested, 800)
    const grown = clampSidebarWidth(requested, 1440)
    expect(shrunk).toBeLessThan(requested)
    expect(grown).toBe(requested)
  })
})
