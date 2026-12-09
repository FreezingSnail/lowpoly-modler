/**
 * Right-sidebar width math shared by the pointer and keyboard resizers.
 *
 * The requested width is the user's preference for the current editor window.
 * The live width is clamped against the measured workspace so a temporary
 * window shrink cannot push the 3D viewport out of the window. The requested
 * width survives that clamp and returns when the window grows again.
 */

export const SIDEBAR_MIN_WIDTH = 280
export const SIDEBAR_MAX_WIDTH = 560
export const SIDEBAR_DEFAULT_WIDTH = 400
/** Minimum usable viewport width, measured inside the viewport chrome. */
export const SIDEBAR_VIEWPORT_RESERVE = 480
/** Left margin on `.viewport`; the grid column must be this much wider. */
export const SIDEBAR_VIEWPORT_CHROME = 4
export const SIDEBAR_SEPARATOR_WIDTH = 7
export const SIDEBAR_KEYBOARD_STEP = 16

export interface SidebarWidthBounds {
  min: number
  max: number
}

/**
 * Bounds for the sidebar inside a measured workspace.
 *
 * The 480 px viewport reserve applies at desktop sizes. In a narrower browser
 * window the reserve shrinks so the sidebar can keep its 280 px minimum while
 * the workspace still fits the window. At the very narrowest widths the
 * sidebar itself is allowed to shrink below the nominal minimum rather than
 * overflow the workspace.
 */
export function sidebarWidthBounds(
  workspaceWidth: number,
  separatorWidth: number = SIDEBAR_SEPARATOR_WIDTH,
): SidebarWidthBounds {
  const available = Math.max(0, Math.floor(workspaceWidth - separatorWidth))
  const min = Math.min(SIDEBAR_MIN_WIDTH, available)
  const reserve = Math.min(
    SIDEBAR_VIEWPORT_RESERVE + SIDEBAR_VIEWPORT_CHROME,
    Math.max(0, available - min),
  )
  const max = Math.max(min, Math.min(SIDEBAR_MAX_WIDTH, available - reserve))
  return { min, max }
}

/** Clamp a requested width into the current workspace bounds. */
export function clampSidebarWidth(
  requested: number,
  workspaceWidth: number,
  separatorWidth: number = SIDEBAR_SEPARATOR_WIDTH,
): number {
  const { min, max } = sidebarWidthBounds(workspaceWidth, separatorWidth)
  if (!Number.isFinite(requested)) {
    return min
  }
  return Math.min(max, Math.max(min, Math.round(requested)))
}

/**
 * Width after a separator key press, or null when the key is not ours.
 * Left widens the right sidebar and Right narrows it. Home/End jump to the
 * current limits; PageUp/PageDown move by four steps.
 */
export function sidebarWidthForKey(
  key: string,
  current: number,
  workspaceWidth: number,
  step: number = SIDEBAR_KEYBOARD_STEP,
): number | null {
  const { min, max } = sidebarWidthBounds(workspaceWidth)
  switch (key) {
    case 'ArrowLeft':
      return clampSidebarWidth(current + step, workspaceWidth)
    case 'ArrowRight':
      return clampSidebarWidth(current - step, workspaceWidth)
    case 'Home':
      return min
    case 'End':
      return max
    case 'PageUp':
      return clampSidebarWidth(current + step * 4, workspaceWidth)
    case 'PageDown':
      return clampSidebarWidth(current - step * 4, workspaceWidth)
    default:
      return null
  }
}
