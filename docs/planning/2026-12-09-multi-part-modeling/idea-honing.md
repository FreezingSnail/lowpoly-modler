# Requirements clarification

## User-reported behavior and intent

- Shift-selecting multiple items should allow moving and rotating them together.
- Selected items should be groupable.
- Selected items should be weldable for face simplification.

## Research checkpoint

The user chose to research the current editor behavior before clarifying requirements. [Selection, transforms, and grouping](research/selection-and-transforms.md) · [Joining, welding, and simplification](research/joining-and-simplification.md)

## Weld result

Should Weld fuse overlapping pieces such as **Saddle** and **Seat back** into one solid, or is stitching vertices along matching edges sufficient?

The user confirmed that overlapping parts should fuse into one solid to reduce the face count. The camper seat pair is the reference case.

## Paint and face count

If keeping the existing paint exactly requires extra faces at a seam, should Weld keep those faces or simplify further even if the paint changes?

The user chose simplification and expects paint on removed surface areas to disappear. Preserve the appearance on the exterior areas that survive, including when several painted faces become one.

## Shared transform pivot

When rotating or resizing a temporary multi-selection, should the gizmo use the center of the selection or the pivot of the last-selected part?

The user chose the center of the selection. Use the center of the selected geometry's combined bounds as the shared pivot for temporary rotation and resize.

## Design checkpoint

The proposed scope is to support Shift-selection in the Object viewport and Parts list, transform the temporary selection together with one undo step per drag, and keep Group available to save a selection as an assembly. Weld should fuse overlapping parts, remove interior faces, and simplify the exterior. Retain the appearance of surviving surfaces. Use the camper seat for the first end-to-end acceptance case.

The user approved proceeding to detailed design. [Detailed design](design/detailed-design.md)
