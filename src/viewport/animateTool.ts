/**
 * Animate-mode transform tool mapping.
 *
 * Animate mode reuses the same Three.js transform handles as Object mode but
 * exposes Resize alongside Move and Rotate. Keeping the mapping pure lets the
 * editor and viewport agree without pulling Three.js into tests.
 */

export type AnimateTool = 'move' | 'rotate' | 'resize'

export type AnimateControlsMode = 'translate' | 'rotate' | 'scale'

/** The Three.js transform mode for an Animate tool. */
export function animateControlsMode(tool: AnimateTool): AnimateControlsMode {
  switch (tool) {
    case 'rotate':
      return 'rotate'
    case 'resize':
      return 'scale'
    case 'move':
      return 'translate'
  }
}

/**
 * The transform space for an Animate tool. Rotation follows the local axes;
 * Move and Resize follow world axes like their Object-mode counterparts.
 */
export function animateControlsSpace(tool: AnimateTool): 'world' | 'local' {
  return tool === 'rotate' ? 'local' : 'world'
}

/** Toolbar label while a clip is active. */
export function animateToolLabel(tool: AnimateTool): string {
  switch (tool) {
    case 'rotate':
      return 'Animate Rotate'
    case 'resize':
      return 'Animate Resize'
    case 'move':
      return 'Animate Move'
  }
}
