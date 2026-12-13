/**
 * Editor renderer creation options (R13).
 *
 * WebGL `antialias` is fixed when the GL context is created, so the editor
 * surface cannot honour a changed presentation value in place: the Viewport
 * keys its renderer/scene effect on the resolved value, recreating a fresh
 * canvas/context (and rebuilding the scene from props) whenever it flips —
 * on toggle and on project reopen in the same session alike. Omitted means
 * the legacy default (`true`), so omitted ≡ explicit true never recreates.
 */

/** Resolve the saved presentation value to the legacy-inclusive boolean. */
export function resolveEditorAntialias(
  antialias: boolean | undefined,
): boolean {
  return antialias ?? true
}

/** Options handed to `THREE.WebGLRenderer` at creation; AA is the only variable part. */
export function editorRendererCreationOptions(antialias: boolean | undefined): {
  antialias: boolean
  alpha: true
  powerPreference: 'high-performance'
} {
  return {
    antialias: resolveEditorAntialias(antialias),
    alpha: true,
    powerPreference: 'high-performance',
  }
}

/**
 * Whether the resolved creation attribute changed between renders — the
 * condition under which the Viewport's keyed effect tears the old renderer
 * down and creates a fresh one with the new attribute.
 */
export function shouldRecreateEditorRenderer(
  previous: boolean | undefined,
  next: boolean | undefined,
): boolean {
  return resolveEditorAntialias(previous) !== resolveEditorAntialias(next)
}
