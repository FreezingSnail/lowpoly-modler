/**
 * Screen-space vertex snapping preview for animated models.
 *
 * After the sampled pose and parent transforms place a vertex in clip space,
 * the model vertex shader rounds projected XY to a viewport-aligned virtual
 * grid. The original W is kept, so depth stays intact and the grid result is
 * identical whether a frame came from playback or a scrub. The grid has a
 * fixed number of vertical lines and derives its width from the viewport
 * aspect; it never reads device pixel ratio.
 */

/** Marker kept in the vertex source so browser checks can identify the program. */
export const VERTEX_SNAP_SHADER_MARKER = 'LOWPOLY_VERTEX_SNAP_ACTIVE'

/** Virtual grid lines from top to bottom. */
export const VERTEX_SNAP_GRID_LINES = 240

/** Shared uniforms consumed by every solid and textured model material. */
export interface VertexSnapState {
  readonly uVertexSnapEnabled: { value: number }
  readonly uVertexSnapAspect: { value: number }
  readonly uVertexSnapGridLines: { value: number }
  setEnabled(enabled: boolean): void
  /** Ignore non-finite or non-positive sizes instead of breaking the grid. */
  setAspect(aspect: number): void
}

export function isValidVertexSnapAspect(aspect: number): boolean {
  return Number.isFinite(aspect) && aspect > 0
}

export function createVertexSnapState(
  enabled = false,
  aspect = 16 / 9,
): VertexSnapState {
  const safeAspect = isValidVertexSnapAspect(aspect) ? aspect : 16 / 9

  return {
    uVertexSnapEnabled: { value: enabled ? 1 : 0 },
    uVertexSnapAspect: { value: safeAspect },
    uVertexSnapGridLines: { value: VERTEX_SNAP_GRID_LINES },
    setEnabled(next: boolean): void {
      this.uVertexSnapEnabled.value = next ? 1 : 0
    },
    setAspect(next: number): void {
      if (isValidVertexSnapAspect(next)) {
        this.uVertexSnapAspect.value = next
      }
    },
  }
}

/** Vertical and horizontal virtual grid line counts for one aspect. */
export function vertexSnapGrid(
  aspect: number,
  gridLines = VERTEX_SNAP_GRID_LINES,
): { width: number; height: number } {
  const height =
    Number.isFinite(gridLines) && gridLines >= 1
      ? Math.max(1, Math.round(gridLines))
      : VERTEX_SNAP_GRID_LINES
  const safeAspect = isValidVertexSnapAspect(aspect) ? aspect : 1
  // `Math.round` mirrors the GLSL `floor(value + 0.5)` expression.
  return {
    width: Math.max(1, Math.round(height * safeAspect)),
    height,
  }
}

/**
 * Round one projected NDC point to the nearest virtual-grid cell centre.
 * Returns null for a behind-camera or invalid projection, matching the shader
 * guard that leaves such vertices untouched.
 */
export function snapNdcToVirtualGrid(
  ndcX: number,
  ndcY: number,
  aspect: number,
  gridLines = VERTEX_SNAP_GRID_LINES,
): { x: number; y: number } | null {
  if (
    !Number.isFinite(ndcX) ||
    !Number.isFinite(ndcY) ||
    Math.abs(ndcX) > 1e6 ||
    Math.abs(ndcY) > 1e6
  ) {
    return null
  }

  const grid = vertexSnapGrid(aspect, gridLines)
  const cellX = (ndcX * 0.5 + 0.5) * grid.width
  const cellY = (ndcY * 0.5 + 0.5) * grid.height
  const clampedX = Math.min(grid.width - 1, Math.max(0, cellX))
  const clampedY = Math.min(grid.height - 1, Math.max(0, cellY))

  return {
    x: ((Math.floor(clampedX) + 0.5) / grid.width) * 2 - 1,
    y: ((Math.floor(clampedY) + 0.5) / grid.height) * 2 - 1,
  }
}

/**
 * GLSL applied after `projectionMatrix * modelViewMatrix * position`.
 * Clip Z and W are untouched; only XY moves to the snapped cell centre.
 */
export const VERTEX_SNAP_GLSL = /* glsl */ `
  if (uVertexSnapEnabled > 0.5 && clipPosition.w > 0.0001) {
    vec2 ndc = clipPosition.xy / clipPosition.w;
    float gridHeight = max(uVertexSnapGridLines, 1.0);
    float gridWidth = max(floor(gridHeight * uVertexSnapAspect + 0.5), 1.0);
    vec2 cell = (ndc * 0.5 + 0.5) * vec2(gridWidth, gridHeight);

    if (
      cell.x == cell.x &&
      cell.y == cell.y &&
      abs(cell.x) < 1000000.0 &&
      abs(cell.y) < 1000000.0
    ) {
      vec2 clampedCell = clamp(
        cell,
        vec2(0.0),
        vec2(gridWidth - 1.0, gridHeight - 1.0)
      );
      vec2 snappedNdc =
        ((floor(clampedCell) + 0.5) / vec2(gridWidth, gridHeight)) * 2.0 - 1.0;
      clipPosition.xy = snappedNdc * clipPosition.w;
    }
  }
`
