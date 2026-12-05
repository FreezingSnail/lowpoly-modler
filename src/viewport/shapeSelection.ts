/**
 * Pure rules for the two Shape tool submodes.
 *
 * Shape starts in Faces: the rendered surface is the target, so no corner
 * markers or point handles are shown. Edit Points reveals the existing corner
 * controls without changing face picking, selection or camera behaviour.
 */

export interface ShapeOverlayVisibility {
  /** Center markers are never part of the direct-face workflow. */
  faceMarkers: boolean
  /** Corner buttons that can be clicked to build a point selection. */
  cornerTargets: boolean
  /** Axis handles that move the selected corners. */
  cornerHandles: boolean
  /** Pointer hover may project a whole-face highlight. */
  faceHover: boolean
  /** The selected face exposes its whole-face Pull affordance. */
  facePull: boolean
}

export function shapeOverlayVisibility(
  pointEditing: boolean,
): ShapeOverlayVisibility {
  return {
    faceMarkers: false,
    cornerTargets: pointEditing,
    cornerHandles: pointEditing,
    faceHover: !pointEditing,
    facePull: !pointEditing,
  }
}

export interface ShapeFaceAction {
  id: 'shrink' | 'grow'
  label: string
  factor: number
}

/**
 * Visible sizing steps for the selected end face. Both use the existing cap
 * resize operation and therefore record one undo step per press.
 */
export const SHAPE_FACE_ACTIONS: ReadonlyArray<ShapeFaceAction> = [
  { id: 'shrink', label: 'Shrink Face', factor: 0.85 },
  { id: 'grow', label: 'Grow Face', factor: 1.18 },
]

export interface ShapeHoverConditions {
  shapeMode: boolean
  pointEditing: boolean
  dragging: boolean
}

/** Hover is transient UI state and never runs during any pointer drag. */
export function canHoverShapeFace(
  conditions: ShapeHoverConditions,
): boolean {
  return (
    conditions.shapeMode && !conditions.pointEditing && !conditions.dragging
  )
}

/**
 * Axis move handles stay available only while every selected corner is
 * visible. One occluded corner disables the handles so a drag can never move a
 * hidden point through the part.
 */
export function selectedCornersMovable(
  selectedCornerIds: readonly string[],
  occludedCornerIds: ReadonlySet<string>,
): boolean {
  return selectedCornerIds.every((vertexId) => !occludedCornerIds.has(vertexId))
}
