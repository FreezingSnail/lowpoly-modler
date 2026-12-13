import { describe, expect, it } from 'vitest'
import {
  editorRendererCreationOptions,
  resolveEditorAntialias,
  shouldRecreateEditorRenderer,
} from './editorRenderer'

/**
 * R13 drift repair (lowpoly-modler-xmg.3.16): the editor toggle writes the
 * presentation record, but WebGLRenderer antialias is a context-creation
 * attribute — it only takes effect when the editor surface creates a fresh
 * renderer. These tests pin the creation-attribute resolution the Viewport
 * effect is keyed on, so toggling AA (or reopening a project whose saved AA
 * differs, in the same session) recreates the renderer with the new value
 * instead of silently keeping the startup/previous project's context, while
 * legacy omitted ≡ explicit true never spuriously recreates.
 */
describe('editor renderer antialias creation attribute', () => {
  it('resolves omitted antialias to the legacy default (true)', () => {
    expect(resolveEditorAntialias(undefined)).toBe(true)
    expect(resolveEditorAntialias(true)).toBe(true)
    expect(resolveEditorAntialias(false)).toBe(false)
    expect(editorRendererCreationOptions(undefined)).toEqual({
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    })
  })

  it('toggling AA changes the effective creation attribute', () => {
    const before = editorRendererCreationOptions(true)
    const after = editorRendererCreationOptions(false)

    expect(before.antialias).toBe(true)
    expect(after.antialias).toBe(false)
    // Only the creation attribute flips; the rest of the legacy
    // construction is unchanged.
    expect(after.alpha).toBe(before.alpha)
    expect(after.powerPreference).toBe(before.powerPreference)
    expect(shouldRecreateEditorRenderer(true, false)).toBe(true)
    expect(shouldRecreateEditorRenderer(false, true)).toBe(true)
  })

  it('reopening a project with a different saved AA (same session) recreates', () => {
    // Previous project saved antialias:false; reopened project saves true.
    expect(shouldRecreateEditorRenderer(false, true)).toBe(true)
    expect(editorRendererCreationOptions(true).antialias).toBe(true)
    // Legacy reopen: omitted field defaults true, so a previous explicit
    // true keeps its context and a previous false gains AA on reopen.
    expect(shouldRecreateEditorRenderer(true, undefined)).toBe(false)
    expect(shouldRecreateEditorRenderer(false, undefined)).toBe(true)
    expect(editorRendererCreationOptions(undefined).antialias).toBe(true)
  })

  it('same-value renders do not recreate the renderer', () => {
    expect(shouldRecreateEditorRenderer(undefined, true)).toBe(false)
    expect(shouldRecreateEditorRenderer(true, true)).toBe(false)
    expect(shouldRecreateEditorRenderer(false, false)).toBe(false)
    expect(shouldRecreateEditorRenderer(undefined, undefined)).toBe(false)
  })
})
