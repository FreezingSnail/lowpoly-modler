import { describe, expect, it } from 'vitest'
import {
  animateControlsMode,
  animateControlsSpace,
  animateToolLabel,
} from './animateTool'

describe('animate tool mapping', () => {
  it('maps Resize to a scale handle like Object mode', () => {
    expect(animateControlsMode('resize')).toBe('scale')
    expect(animateControlsMode('move')).toBe('translate')
    expect(animateControlsMode('rotate')).toBe('rotate')
  })

  it('keeps rotation local and move/resize in world space', () => {
    expect(animateControlsSpace('rotate')).toBe('local')
    expect(animateControlsSpace('move')).toBe('world')
    expect(animateControlsSpace('resize')).toBe('world')
  })

  it('labels the Animate toolbar for every tool', () => {
    expect(animateToolLabel('move')).toBe('Animate Move')
    expect(animateToolLabel('rotate')).toBe('Animate Rotate')
    expect(animateToolLabel('resize')).toBe('Animate Resize')
  })
})
