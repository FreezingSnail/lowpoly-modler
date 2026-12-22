# Built-in object production brief

The following is a proposed inventory. Numbers count distinct usable objects, excluding primitives, recolors, mirrored variants and complete starter scenes.

| Release | Set | Objects | Added |
| --- | --- | --- | --- |
| B2 | First insertions | Stool, crate, wheel | 3 |
| B3 | Posed hands | Right grip hand, left support hand, open hand | 3 |
| B3 | Assembly | Handle, cart chassis, axle, seat, bolt, headlamp | 6 |
| C4 | Radio | Radio case, tuning knob, antenna, speaker grille, push button, dial | 6 |
| C4 | Storefront | Shop wall, window, door, awning, hanging sign, planter | 6 |
| D3 | Character | Helmet, boot, backpack, torso, forearm, fist | 6 |
| D3 | Mechanical | Gear, pipe elbow, vent, thruster, hinge, control lever | 6 |
| D3 | Environment | Rock, low-poly tree, barrel, fence segment | 4 |

## Art direction

Use crisp low-poly silhouettes, broad readable planes, restrained edge highlights, limited colors and consistent scale. Favor a small number of named editable parts. Use real contact points, avoid hidden support geometry and keep fine detail readable at card size. Compare the kit as an assembly before accepting individual entries.

- **Hands.** Confirm the actual Medusa source and redistribution rights. Check individual fingers, wrist position, grip opening and pose under transformation. The Manta study is only a reference until confirmed. When needed, author original substitutes with accurate naming. Keep left and right distinct. Test with the same handle diameter and a wrist mount. A pose should read clearly without a gun in the thumbnail.
- **Cart.** Define common axle span, hub bore and wheel radius in meters in the pilot fixture. Verify the tires rest on the same ground plane, axles meet hubs and seats clear the chassis. Wheels rotate around the axle. Record the agreed dimensions with the manifest before authoring the rest.
- **Radio and storefront.** Make knobs and buttons sit flush against the case. Use one architectural module width so the opening, door, window and awning align. Test the display with both light and dark palettes.
- **Character and machinery.** Align wrist and helmet mounts to the pilot. Include a useful rotation pivot for the hinge and gear. Keep visible attachment orientation consistent in thumbnails.

## Production and review

Define one manifest entry per item with stable ID, revision, name, search terms, category, source and permission, dimensions, origin, orientation, optional socket compatibility, available color roles and thumbnail key. Keep the manifest lightweight. Resolve asset URLs against the application base path. Never use absolute developer paths.

Each item passes a native document validation, bounds and pivot check, two-copy isolation check, round trip and a human silhouette review. Record preview size, payload bytes, parts, faces and texture bytes. Investigate outliers against the first three items before expanding. Load only visible thumbnails and the selected payload. A missing preview uses a named placeholder.

Example recipes are a cart with repeated wheels, a handheld radio with duplicate controls, and a storefront with a recolored awning. Pilot the hand and handle separately so a cart success cannot conceal bad hand placement.
